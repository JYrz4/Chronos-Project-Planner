import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PROJECT_TEMPLATES } from '../engine/demoData.js';
import { projectEconomics, plannedAt } from '../engine/management-economics.js';
import { validateProjectPayload } from '../engine/validation.js';
import { newManagement } from '../engine/management-types.js';
import { exportMspdiXml, importMspdiProject, inspectMspdiXml } from '../engine/mspdi.js';
import { MAX_MSPDI_BYTES, parseSafeXml } from '../engine/mspdi-xml.js';
import { buildDiagramPdf, diagramPages, pdfTilingBounds } from '../engine/pdf.js';
import { ProjectClock } from '../engine/professional-calendar.js';
import { createMinuteProject } from '../engine/professional-conversion.js';
import { emptyMinuteTask } from '../engine/professional-types.js';
import { renderProfessionalGanttSvg } from '../engine/professional-visuals.js';
import { CHRONOS_VERSION } from '../engine/version.js';

describe('Fase 5A · Correcciones H01–H06, MSPDI avanzado y seguridad XML', () => {
  it('H01: conserva tarifa desconocida (null) diferenciada de tarifa cero (0) y tarifa positiva al exportar e importar', () => {
    const project = createMinuteProject('H01 Tarifas', '2026-11-02T08:00', 'Europe/Madrid');
    const plan = project.professionalPlan!;
    plan.resources = [
      { id: 'r-null', name: 'Sin tarifa', kind: 'person', calendarId: null, capacityPct: 100, rate: null, unit: '', availability: [] },
      { id: 'r-zero', name: 'Tarifa cero', kind: 'person', calendarId: null, capacityPct: 100, rate: 0, unit: '', availability: [] },
      { id: 'r-pos', name: 'Tarifa real', kind: 'person', calendarId: null, capacityPct: 100, rate: 42.5, unit: '', availability: [] },
    ];
    plan.tasks = [{ ...emptyMinuteTask('t1', 'Trabajo', 480), code: 'T1' }];

    const exported = exportMspdiXml(project);
    const root = parseSafeXml(exported.xml);
    const resNodes = root.children.find((c) => c.localName === 'Resources')!.children.filter((r) => r.children.some((x) => x.localName === 'Name' && x.text));
    assert.equal(resNodes.length, 3);
    const xmlNull = resNodes.find((r) => r.children.some((c) => c.localName === 'Name' && c.text === 'Sin tarifa'))!;
    const xmlZero = resNodes.find((r) => r.children.some((c) => c.localName === 'Name' && c.text === 'Tarifa cero'))!;
    const xmlPos = resNodes.find((r) => r.children.some((c) => c.localName === 'Name' && c.text === 'Tarifa real'))!;
    assert.equal(xmlNull.children.some((c) => c.localName === 'StandardRate'), false, 'rate=null no debe emitir StandardRate');
    assert.equal(xmlZero.children.find((c) => c.localName === 'StandardRate')?.text, '0');
    assert.equal(xmlPos.children.find((c) => c.localName === 'StandardRate')?.text, '42.5');
    assert.ok(exported.compatibility.warnings.some((w) => w.includes('tarifa desconocida')));

    const reimported = importMspdiProject(exported.xml, { timeZone: 'Europe/Madrid', confirmedTimeZone: true });
    const impRes = reimported.project.professionalPlan!.resources;
    assert.equal(impRes.find((r) => r.name === 'Sin tarifa')?.rate, null);
    assert.equal(impRes.find((r) => r.name === 'Tarifa cero')?.rate, 0);
    assert.equal(impRes.find((r) => r.name === 'Tarifa real')?.rate, 42.5);
  });

  it('H02: selecciona la tarifa temporal vigente por fecha (sin sobrescribir con la última) y conserva <Rates> en ida y vuelta', () => {
    const project = createMinuteProject('H02 Tarifas temporales', '2026-11-02T08:00', 'Europe/Madrid');
    const clock = new ProjectClock('Europe/Madrid');
    const plan = project.professionalPlan!;
    plan.resources = [
      { id: 'r1', name: 'Especialista', kind: 'person', calendarId: null, capacityPct: 100, rate: 30, unit: '', availability: [] },
    ];
    plan.tasks = [{ ...emptyMinuteTask('t1', 'Montaje', 480), code: 'T1', assignments: [{ resourceId: 'r1', amount: 100 }] }];
    project.modelVersion = 4;
    const statusAt = clock.parseLocal('2026-11-10T08:00');
    const mgmt = newManagement(statusAt, 'EUR');
    // Intentionally push LATER rate first and EARLIER rate second, plus future rate after statusAt
    mgmt.rates = [
      { resourceId: 'r1', from: clock.parseLocal('2026-11-20T08:00'), amount: 9000, source: 'Subida futura' },
      { resourceId: 'r1', from: clock.parseLocal('2026-11-02T08:00'), amount: 4000, source: 'Tarifa inicial' },
      { resourceId: 'r1', from: clock.parseLocal('2026-11-09T08:00'), amount: 6500, source: 'Vigente en statusAt' },
    ];
    project.management = mgmt;

    const exported = exportMspdiXml(project);
    const root = parseSafeXml(exported.xml);
    const res = root.children.find((c) => c.localName === 'Resources')!.children.find((r) => r.children.some((c) => c.localName === 'Name' && c.text === 'Especialista'))!;
    // Effective at 2026-11-10 is 65 EUR (not 90 and not 40)
    assert.equal(res.children.find((c) => c.localName === 'StandardRate')?.text, '65');
    const rateNodes = res.children.find((c) => c.localName === 'Rates')?.children ?? [];
    assert.equal(rateNodes.length, 3);

    const reimported = importMspdiProject(exported.xml, { timeZone: 'Europe/Madrid', confirmedTimeZone: true });
    const impRates = reimported.project.management!.rates;
    assert.equal(impRates.length, 3);
    assert.deepEqual(
      impRates.map((r) => r.amount),
      [4000, 6500, 9000],
    );
  });

  it('H05: exporta e importa AvailabilityPeriods con conservación exacta de franjas de capacidad', () => {
    const project = createMinuteProject('H05 Disponibilidad', '2026-11-02T08:00', 'Europe/Madrid');
    const clock = new ProjectClock('Europe/Madrid');
    const plan = project.professionalPlan!;
    plan.resources = [
      {
        id: 'r1',
        name: 'Grúa',
        kind: 'equipment',
        calendarId: null,
        capacityPct: 100,
        rate: 120,
        unit: '',
        availability: [
          { start: clock.parseLocal('2026-11-02T08:00'), end: clock.parseLocal('2026-11-04T17:00'), capacityPct: 50 },
          { start: clock.parseLocal('2026-11-05T08:00'), end: clock.parseLocal('2026-11-06T17:00'), capacityPct: 150 },
        ],
      },
    ];
    plan.tasks = [{ ...emptyMinuteTask('t1', 'Izado', 480), code: 'T1' }];

    const exported = exportMspdiXml(project);
    assert.ok(exported.xml.includes('<AvailabilityPeriods>'));
    assert.ok(exported.xml.includes('<AvailableUnits>0.5</AvailableUnits>'));
    assert.ok(exported.xml.includes('<AvailableUnits>1.5</AvailableUnits>'));

    const reimported = importMspdiProject(exported.xml, { timeZone: 'Europe/Madrid', confirmedTimeZone: true });
    const r = reimported.project.professionalPlan!.resources[0]!;
    assert.equal(r.availability.length, 2);
    assert.equal(r.availability[0]!.capacityPct, 50);
    assert.equal(r.availability[1]!.capacityPct, 150);
    assert.equal(clock.localText(r.availability[0]!.start), '2026-11-02T08:00');
    assert.equal(clock.localText(r.availability[1]!.end), '2026-11-06T17:00');
  });

  it('H03: línea base importada con jornada partida respeta pausas en plannedAt y nunca fabrica importes desde el plan actual', () => {
    // 2 working days with split shift 08:00-12:00 / 13:00-17:00; baselineCost=1000 while current Cost=9999; statusAt during lunch break of day 1 (12:30 -> 4h of 16h = 25% = 250 EUR)
    const xmlWithCost = `<?xml version="1.0" encoding="UTF-8"?>
<Project xmlns="http://schemas.microsoft.com/project">
  <Name>H03 Baseline Jornada Partida</Name>
  <StartDate>2026-11-02T08:00:00</StartDate>
  <StatusDate>2026-11-02T12:30:00</StatusDate>
  <CalendarUID>1</CalendarUID>
  <MinutesPerDay>480</MinutesPerDay>
  <MinutesPerWeek>2400</MinutesPerWeek>
  <CurrencyCode>EUR</CurrencyCode>
  <Calendars>
    <Calendar>
      <UID>1</UID><Name>Partida</Name><IsBaseCalendar>1</IsBaseCalendar>
      <WeekDays>
        <WeekDay><DayType>1</DayType><DayWorking>0</DayWorking></WeekDay>
        <WeekDay><DayType>2</DayType><DayWorking>1</DayWorking><WorkingTimes><WorkingTime><FromTime>08:00:00</FromTime><ToTime>12:00:00</ToTime></WorkingTime><WorkingTime><FromTime>13:00:00</FromTime><ToTime>17:00:00</ToTime></WorkingTime></WorkingTimes></WeekDay>
        <WeekDay><DayType>3</DayType><DayWorking>1</DayWorking><WorkingTimes><WorkingTime><FromTime>08:00:00</FromTime><ToTime>12:00:00</ToTime></WorkingTime><WorkingTime><FromTime>13:00:00</FromTime><ToTime>17:00:00</ToTime></WorkingTime></WorkingTimes></WeekDay>
        <WeekDay><DayType>4</DayType><DayWorking>1</DayWorking><WorkingTimes><WorkingTime><FromTime>08:00:00</FromTime><ToTime>12:00:00</ToTime></WorkingTime><WorkingTime><FromTime>13:00:00</FromTime><ToTime>17:00:00</ToTime></WorkingTime></WorkingTimes></WeekDay>
        <WeekDay><DayType>5</DayType><DayWorking>1</DayWorking><WorkingTimes><WorkingTime><FromTime>08:00:00</FromTime><ToTime>12:00:00</ToTime></WorkingTime><WorkingTime><FromTime>13:00:00</FromTime><ToTime>17:00:00</ToTime></WorkingTime></WorkingTimes></WeekDay>
        <WeekDay><DayType>6</DayType><DayWorking>1</DayWorking><WorkingTimes><WorkingTime><FromTime>08:00:00</FromTime><ToTime>12:00:00</ToTime></WorkingTime><WorkingTime><FromTime>13:00:00</FromTime><ToTime>17:00:00</ToTime></WorkingTime></WorkingTimes></WeekDay>
        <WeekDay><DayType>7</DayType><DayWorking>0</DayWorking></WeekDay>
      </WeekDays>
    </Calendar>
  </Calendars>
  <Tasks>
    <Task>
      <UID>1</UID><ID>1</ID><Name>Instalación</Name><Duration>PT24H0M0S</Duration><DurationFormat>7</DurationFormat>
      <Cost>999900</Cost>
      <Baseline>
        <Number>0</Number>
        <Start>2026-11-02T08:00:00</Start>
        <Finish>2026-11-03T17:00:00</Finish>
        <Duration>PT16H0M0S</Duration>
        <Cost>100000</Cost>
      </Baseline>
    </Task>
  </Tasks>
</Project>`;
    const imp = importMspdiProject(xmlWithCost, { timeZone: 'Europe/Madrid', confirmedTimeZone: true });
    const entry = imp.project.management!.baselines[0]!.entries[0]!;
    // At 2026-11-02T12:30 (during lunch break): 4 working shifts in 2 days (8-12, 13-17, 8-12, 13-17) => 4h/16h = 25% of 1000 EUR = 25000 cents!
    // Old continuous bug produced (4.5h / 33h) = ~13.6% = 13636 cents!
    assert.equal(entry.segments.length, 4, 'Debe descomponerse en las 4 franjas laborables reales');
    const clock = new ProjectClock('Europe/Madrid');
    assert.equal(plannedAt(entry, clock.parseLocal('2026-11-02T12:30')), 25_000);
    const econ = projectEconomics(imp.project.professionalPlan!, imp.project.management!, imp.schedule, clock.parseLocal('2026-11-02T12:30'));
    assert.equal(econ.evm?.bac, 100_000);
    assert.equal(econ.evm?.pv, 25_000);

    // Without <Baseline><Cost>, budget/plannedCost/pv MUST stay null even though current <Cost> is 9999
    const xmlNoBaselineCost = xmlWithCost.replace('<Cost>100000</Cost>', '');
    const impNoCost = importMspdiProject(xmlNoBaselineCost, { timeZone: 'Europe/Madrid', confirmedTimeZone: true });
    const noCostEntry = impNoCost.project.management!.baselines[0]!.entries[0]!;
    assert.equal(noCostEntry.budget, null);
    assert.equal(noCostEntry.plannedCost, null);
    assert.equal(noCostEntry.work, null);
    const econNoCost = projectEconomics(impNoCost.project.professionalPlan!, impNoCost.project.management!, impNoCost.schedule, clock.parseLocal('2026-11-02T12:30'));
    assert.equal(econNoCost.evm?.pv, null);

    // Partial baseline (task 2 without Baseline) must NOT fabricate economic baseline from current dates
    const xmlPartialBaseline = xmlWithCost.replace(
      '</Tasks>',
      '<Task><UID>2</UID><ID>2</ID><Name>Extra sin línea base</Name><Duration>PT8H0M0S</Duration><Cost>500</Cost></Task></Tasks>',
    );
    const impPartial = importMspdiProject(xmlPartialBaseline, { timeZone: 'Europe/Madrid', confirmedTimeZone: true });
    assert.equal(impPartial.project.professionalPlan!.baseline?.entries.length, 1);
    assert.equal(impPartial.project.management!.baselines.length, 0);
    assert.ok(impPartial.warnings.some((w) => w.includes('incompleta')));
  });

  it('H04: Gantt por horas > 1.000 horas no trunca tareas tardías, hitos ni líneas base anteriores en SVG ni PDF', () => {
    const project = createMinuteProject('H04 Sin truncado', '2026-11-02T08:00', 'Europe/Madrid');
    const clock = new ProjectClock('Europe/Madrid');
    const plan = project.professionalPlan!;
    const earlyBaselineStart = clock.parseLocal('2026-10-20T08:00');
    const lateStart = clock.parseLocal('2027-01-15T08:00');
    plan.tasks = [
      { ...emptyMinuteTask('t1', 'Inicio temprano', 480), code: 'T1' },
      {
        ...emptyMinuteTask('t2', 'Fase tardía >1200h', 960),
        code: 'T2',
        constraint: { kind: 'SNET', at: lateStart },
      },
      { ...emptyMinuteTask('m1', 'Hito final completo', 0), code: 'H1' },
    ];
    plan.dependencies = [{ id: 'd1', predecessorId: 't2', successorId: 'm1', type: 'FS', lag: 0, basis: 'working' }];
    plan.baseline = {
      name: 'Base previa',
      capturedAt: '2026-10-15T08:00:00.000Z',
      entries: [
        { taskId: 't1', start: earlyBaselineStart, end: clock.parseLocal('2026-10-25T17:00') },
      ],
    };

    const svg = renderProfessionalGanttSvg(project, { zoom: 'hour' });
    const parsed = parseSafeXml(svg);
    const width = Number(parsed.attrs['width']);
    const effZoom = Number(parsed.attrs['data-chronos-effective-zoom-min']);
    assert.ok(effZoom > 60, 'Debe adaptar automáticamente el paso temporal para no superar la cuota de marcas');
    assert.ok(svg.includes('Escala adaptada automáticamente'), 'Debe anunciar la escala adaptada en la cabecera');
    assert.ok(svg.includes('2026-10-20'), 'Debe incluir la línea base anterior al inicio actual');
    assert.ok(svg.includes('H1 Hito final completo'));

    // Ensure late task rectangle and final milestone polygon are strictly inside SVG viewBox width
    const polyMatch = svg.match(/<polygon points="([^"]+)"/);
    assert.ok(polyMatch, 'Debe renderizar el rombo del hito final');
    const polyX = Number(polyMatch[1]!.split(',')[0]);
    assert.ok(polyX > 310 && polyX < width, `Hito final x=${polyX} debe caer dentro de width=${width}`);

    // PDF pagination covers full adapted Gantt without missing pages or clipping
    const height = Number(parsed.attrs['height']);
    const bounds = pdfTilingBounds({ paperSize: 'A4', orientation: 'landscape', scale: 'fit' });
    const tiled = diagramPages(width, height, {
      frozenLeft: 310, frozenTop: 76, rowHeight: 36,
      content: [{ x: polyX - 10, y: 80, width: 24, height: 28 }],
      maxWidth: bounds.maxWidth, maxHeight: bounds.maxHeight,
    });
    assert.ok(tiled.pages.length >= 1);
    const fakeJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);
    const pdf = buildDiagramPdf(
      tiled.pages.map((_, idx) => ({ bytes: fakeJpeg, width: 800, height: 500, label: `Página ${idx + 1}` })),
      { projectName: project.name, diagramTitle: 'Gantt largo', subtitle: 'Escala adaptada', footerNote: 'Chronos 2.0', paperSize: 'A4', orientation: 'landscape', scale: 'fit' },
    );
    assert.ok(pdf.length > 400);

    // Explicit date window shows windowed header
    const windowedSvg = renderProfessionalGanttSvg(project, { zoom: 'day', windowStart: clock.parseLocal('2026-11-01T00:00'), windowEnd: clock.parseLocal('2026-11-10T23:59') });
    assert.ok(windowedSvg.includes('Ventana '));
  });

  it('H06: mantiene sincronizada la versión entre engine/version.ts, package.json y package-lock.json', () => {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8')) as { version: string };
    const lock = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package-lock.json'), 'utf8')) as {
      version: string;
      packages: Record<string, { version?: string }>;
    };
    assert.equal(CHRONOS_VERSION, pkg.version);
    assert.equal(lock.version, pkg.version);
    assert.equal(lock.packages['']?.version, pkg.version);
  });

  it('MSPDI avanzado: conserva 0 minutos perdidos en turnos nocturnos, advierte ScheduleFromStart=0 y omite CrossProject=1', () => {
    // 1. Overnight shift 22:00 -> 06:00 (480 min) roundtrip preserves exact 480 min (not 479)
    const project = createMinuteProject('Turno nocturno', '2026-11-02T22:00', 'Europe/Madrid');
    const plan = project.professionalPlan!;
    plan.calendars[0]!.week = Array.from({ length: 7 }, (_, idx) =>
      idx === 1 ? [{ start: 22 * 60, end: 30 * 60 }] : [],
    );
    plan.tasks = [{ ...emptyMinuteTask('t1', 'Guardia noche', 480), code: 'N1' }];
    const exported = exportMspdiXml(project);
    assert.ok(exported.xml.includes('<FromTime>22:00:00</FromTime><ToTime>00:00:00</ToTime>'));
    assert.equal(exported.xml.includes('<ToTime>23:59:00</ToTime>'), false);
    const reimported = importMspdiProject(exported.xml, { timeZone: 'Europe/Madrid', confirmedTimeZone: true });
    const clock = new ProjectClock('Europe/Madrid');
    assert.equal(clock.localText(reimported.schedule.finish), '2026-11-03T06:00');

    // 2. ScheduleFromStart=0 with StartDate warns clearly; without StartDate throws explicit backward error
    const backwardXml = `<?xml version="1.0"?><Project xmlns="http://schemas.microsoft.com/project"><ScheduleFromStart>0</ScheduleFromStart><StartDate>2026-11-02T08:00:00</StartDate><FinishDate>2026-11-10T17:00:00</FinishDate><Tasks><Task><UID>1</UID><Name>T1</Name><Duration>PT8H0M0S</Duration></Task></Tasks></Project>`;
    const impBack = importMspdiProject(backwardXml, { timeZone: 'Europe/Madrid', confirmedTimeZone: true });
    assert.ok(impBack.warnings.some((w) => w.includes('ScheduleFromStart')));
    assert.throws(
      () => importMspdiProject('<Project><ScheduleFromStart>0</ScheduleFromStart><FinishDate>2026-11-10T17:00:00</FinishDate><Tasks/></Project>', { timeZone: 'Europe/Madrid', confirmedTimeZone: true }),
      /programación inversa/i,
    );

    // 3. CrossProject=1 link is skipped gracefully with warning rather than broken PredecessorUID throw
    const crossXml = `<?xml version="1.0"?><Project xmlns="http://schemas.microsoft.com/project"><StartDate>2026-11-02T08:00:00</StartDate><Tasks><Task><UID>1</UID><Name>Local</Name><Duration>PT8H0M0S</Duration><PredecessorLink><PredecessorUID>9999</PredecessorUID><Type>1</Type><CrossProject>1</CrossProject></PredecessorLink></Task></Tasks></Project>`;
    const impCross = importMspdiProject(crossXml, { timeZone: 'Europe/Madrid', confirmedTimeZone: true });
    assert.equal(impCross.project.professionalPlan!.dependencies.length, 0);
    assert.ok(impCross.warnings.some((w) => w.includes('<CrossProject>1</CrossProject>')));
  });

  it('Paquete manual ProjectLibre (6 casos): importa y valida resultados deterministas esperados en los 6 XML', () => {
    const dir = path.resolve(process.cwd(), 'tests', 'fixtures', 'projectlibre-manual');
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.xml')).sort();
    assert.equal(files.length, 6);
    const clock = new ProjectClock('Europe/Madrid');

    const load = (name: string) =>
      importMspdiProject(fs.readFileSync(path.join(dir, name), 'utf8'), { timeZone: 'Europe/Madrid', confirmedTimeZone: true }, name);

    // 01-basico: 2d + 2d + milestone = Mon 02 -> Thu 05 17:00
    const c1 = load('01-basico.xml');
    assert.equal(clock.localText(c1.schedule.finish), '2026-11-05T17:00');
    assert.equal(c1.project.professionalPlan!.tasks.length, 4);

    // 02-jornada-partida-festivo: Wed 04/11 is holiday => 10:00 Mon (6h)->Mon 17:00, Tue 03 (8h), Wed holiday, Thu 05 (8h)->17:00
    const c2 = load('02-jornada-partida-festivo.xml');
    assert.equal(clock.localText(c2.schedule.finish), '2026-11-05T17:00');

    // 03-dependencias-desfases: 4 dependencies preserved accurately
    const c3 = load('03-dependencias-desfases.xml');
    assert.equal(c3.project.professionalPlan!.dependencies.length, 4);
    assert.equal(c3.project.professionalPlan!.dependencies.filter((d) => d.lag < 0).length, 1);

    // 04-recursos-parciales-materiales: resource 3 unknown rate stays null, resource 1 has availability, resource 2 material
    const c4 = load('04-recursos-parciales-materiales.xml');
    const res4 = c4.project.professionalPlan!.resources;
    assert.equal(res4[0]!.availability.length, 1);
    assert.equal(res4[1]!.kind, 'material');
    assert.equal(res4[2]!.rate, null);

    // 05-seguimiento-linea-base: PV at lunch break 12:30 = 4h/8h of 500 EUR = 250 EUR (25000 minor)
    const c5 = load('05-seguimiento-linea-base.xml');
    const econ5 = projectEconomics(c5.project.professionalPlan!, c5.project.management!, c5.schedule, c5.project.management!.statusAt);
    assert.equal(econ5.evm?.bac, 100_000);
    assert.equal(econ5.evm?.pv, 25_000);
    assert.equal(econ5.evm?.ac, 35_000);

    // 06-parcialmente-representable: SNET 04/11 + 2 rate periods + pending-external flag + valid reference JSON
    const c6 = load('06-parcialmente-representable.xml');
    assert.equal(clock.localText(c6.schedule.finish), '2026-11-04T17:00');
    assert.equal(c6.project.management!.rates.length, 2);
    assert.ok(c6.compatibility.summary.pendingExternal >= 1);
    const refEnvelope = JSON.parse(fs.readFileSync(path.join(dir, '06-parcialmente-representable.json'), 'utf8')) as { schema: string; project: unknown };
    assert.equal(refEnvelope.schema, 'chronos-project/v1');
    const refValid = validateProjectPayload(refEnvelope.project);
    assert.equal(refValid.ok, true);
    assert.equal(refValid.ok && refValid.project.management!.risks.length, 1);
    assert.ok(PROJECT_TEMPLATES.length >= 1);
  });

  it('Seguridad XML (12 vectores): bloquea DTD, XXE, namespaces inválidos, prefijos no declarados, duplicados, nombres inválidos, control y límites', () => {
    // 1. DTD / DOCTYPE
    assert.throws(() => parseSafeXml('<?xml version="1.0"?><!DOCTYPE foo><Project/>'), /DOCTYPE|DTD/i);
    // 2. External entities / custom entities
    assert.throws(() => parseSafeXml('<!DOCTYPE p [<!ENTITY ext SYSTEM "file:///etc/passwd">]><Project/>'), /DOCTYPE|ENTIT/i);
    assert.throws(() => parseSafeXml('<Project>&ext;</Project>'), /entidades personalizadas/i);
    // 3. Invalid namespaces (empty prefix binding, xmlns:xml tamper, xmlns:xmlns, space in URI, bad MSPDI root NS)
    assert.throws(() => parseSafeXml('<Project xmlns:p=""><p:Task/></Project>'), /espacio de nombres inválido/i);
    assert.throws(() => parseSafeXml('<Project xmlns:xml="http://evil"/>'), /"xml"/);
    assert.throws(() => parseSafeXml('<Project xmlns:xmlns="http://evil"/>'), /"xmlns"/);
    assert.throws(() => inspectMspdiXml('<Project xmlns="http://otro.esquema.ejemplo/no-mspdi"><StartDate>2026-11-02T08:00:00</StartDate></Project>'), /Espacio de nombres XML no válido/i);
    // 4. Undeclared prefix on element and attribute
    assert.throws(() => parseSafeXml('<Project><foo:Task/></Project>'), /prefijo de espacio de nombres no declarado/i);
    assert.throws(() => parseSafeXml('<Project foo:attr="1"/>'), /prefijo de atributo no declarado/i);
    // 5. Duplicate attributes (exact and namespace-equivalent)
    assert.throws(() => parseSafeXml('<Project id="1" id="2"/>'), /atributo duplicado/i);
    assert.throws(() => parseSafeXml('<Project xmlns:a="urn:dup" xmlns:b="urn:dup" a:id="1" b:id="2"/>'), /atributo duplicado/i);
    // 6. Invalid XML names (multiple colons, leading colon, invalid symbol ×)
    assert.throws(() => parseSafeXml('<Project><a:b:c/></Project>'), /QName inválido/i);
    assert.throws(() => parseSafeXml('<Project><:bad/></Project>'), /mal formado/i);
    assert.throws(() => parseSafeXml('<Project><bad×tag/></Project>'), /mal formado|nombre/i);
    // 7. Control characters (literal and numeric character refs)
    assert.throws(() => parseSafeXml('<Project>\u0007</Project>'), /carácter de control/i);
    assert.throws(() => parseSafeXml('<Project>&#x1;</Project>'), /carácter XML no permitido/i);
    // 8. Unknown entities
    assert.throws(() => parseSafeXml('<Project>&desconocida;</Project>'), /entidades personalizadas/i);
    // 9. Depth limit
    assert.throws(() => parseSafeXml(`${'<a>'.repeat(10)}x${'</a>'.repeat(10)}`, { maxDepth: 8 }), /profundidad/i);
    // 10. Element limit
    assert.throws(() => parseSafeXml(`<Project>${'<T/>'.repeat(15)}</Project>`, { maxElements: 10 }), /límite máximo de elementos/i);
    // 11. Size limit
    assert.throws(() => parseSafeXml(`<Project>${'x'.repeat(2048)}</Project>`, { maxBytes: 512 }), /tamaño/i);
    assert.ok(MAX_MSPDI_BYTES >= 1024 * 1024);
    // 12. Processing budget limit (0 ms budget expires on element traversal)
    const many = `<Project>${'<T>x</T>'.repeat(2200)}</Project>`;
    assert.throws(() => parseSafeXml(many, { budgetMs: -1 }), /tiempo de análisis agotado/i);
  });
});
