import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { extractDocument } from '../engine/document-import.js';
import { exportProjectJson } from '../engine/exporters.js';
import { projectEconomics } from '../engine/management-economics.js';
import { newManagement } from '../engine/management-types.js';
import { exportMspdiXml, importMspdiProject, inspectMspdiXml } from '../engine/mspdi.js';
import { MAX_MSPDI_BYTES, parseSafeXml } from '../engine/mspdi-xml.js';
import { ProjectClock } from '../engine/professional-calendar.js';
import { createMinuteProject } from '../engine/professional-conversion.js';
import { buildProfessionalReport } from '../engine/professional-reports.js';
import { scheduleProfessional } from '../engine/professional-scheduler.js';
import { emptyMinuteTask } from '../engine/professional-types.js';
import { validateProjectPayload } from '../engine/validation.js';

function makeProjectA() {
  const base = createMinuteProject('Proyecto A · Consecutivas e hito', '2026-11-02T08:00', 'Europe/Madrid');
  base.code = 'REF-A';
  const plan = base.professionalPlan!;
  const t1 = { ...emptyMinuteTask('t1', 'Diseño técnico', 2 * 480), code: 'A1' };
  const t2 = { ...emptyMinuteTask('t2', 'Desarrollo módulo', 3 * 480), code: 'A2' };
  const t3 = { ...emptyMinuteTask('t3', 'Pruebas de aceptación', 1 * 480), code: 'A3' };
  const m1 = { ...emptyMinuteTask('m1', 'Hito de cierre', 0), code: 'H1' };
  plan.tasks = [t1, t2, t3, m1];
  plan.dependencies = [
    { id: 'd1', predecessorId: 't1', successorId: 't2', type: 'FS', lag: 0, basis: 'working' },
    { id: 'd2', predecessorId: 't2', successorId: 't3', type: 'FS', lag: 0, basis: 'working' },
    { id: 'd3', predecessorId: 't3', successorId: 'm1', type: 'FS', lag: 0, basis: 'working' },
  ];
  return base;
}

describe('Fase 4 · Interoperabilidad MSPDI XML (ProjectLibre / MS Project)', () => {
  it('importa y exporta el fixture mspdi-fase4.xml manteniendo validez, enlaces por UID y calendario', () => {
    const fixturePath = path.resolve(process.cwd(), 'tests', 'fixtures', 'mspdi-fase4.xml');
    const xml = fs.readFileSync(fixturePath, 'utf-8');
    const preview = inspectMspdiXml(xml, 'mspdi-fase4.xml');
    assert.equal(preview.projectName, 'Montaje sintético');
    assert.equal(preview.timezoneAmbiguous, true);
    assert.equal(preview.counts.tasks, 3);
    assert.equal(preview.counts.summaries, 1);
    assert.equal(preview.counts.milestones, 1);
    assert.equal(preview.counts.dependencies, 1);

    assert.throws(
      () => importMspdiProject(xml, { timeZone: 'Europe/Madrid', confirmedTimeZone: false }, 'mspdi-fase4.xml'),
      /Confirma explícitamente la zona horaria IANA/,
    );

    const imported = importMspdiProject(xml, { timeZone: 'Europe/Madrid', confirmedTimeZone: true }, 'mspdi-fase4.xml');
    assert.equal(validateProjectPayload(imported.project).ok, true);
    const clock = new ProjectClock('Europe/Madrid');
    const delivery = imported.project.professionalPlan!.tasks.find((t) => t.title === 'Entrega')!;
    assert.equal(delivery.duration, 0);
    assert.equal(clock.localText(imported.schedule.finish), '2026-11-03T17:00');

    // Roundtrip export -> import without losing tasks, milestone or link by UID
    const snapshotBefore = JSON.stringify(imported.project);
    const exported = exportMspdiXml(imported.project);
    assert.equal(JSON.stringify(imported.project), snapshotBefore, 'Exportar no debe mutar el proyecto');
    const reimported = importMspdiProject(exported.xml, { timeZone: 'Europe/Madrid', confirmedTimeZone: true }, exported.fileName);
    assert.equal(reimported.project.professionalPlan!.tasks.length, 3);
    assert.equal(reimported.project.professionalPlan!.dependencies.length, 1);
    assert.equal(clock.localText(reimported.schedule.finish), '2026-11-03T17:00');
  });

  it('Caso A: 3 tareas consecutivas (2, 3, 1 días) + hito final y conservación XML/JSON', () => {
    const projectA = makeProjectA();
    const clock = new ProjectClock('Europe/Madrid');
    const origSched = scheduleProfessional(projectA.professionalPlan!);
    // Mon 02 -> Tue 03 (2d), Wed 04..Fri 06 (3d), Mon 09 (1d + H1 at 17:00)
    assert.equal(clock.localText(origSched.finish), '2026-11-09T17:00');

    const jsonCopy = JSON.parse(exportProjectJson(projectA));
    assert.equal(validateProjectPayload(jsonCopy).ok, true);

    const exp = exportMspdiXml(projectA);
    const imp = importMspdiProject(exp.xml, { timeZone: 'Europe/Madrid', confirmedTimeZone: true }, exp.fileName);
    assert.equal(clock.localText(imp.schedule.finish), '2026-11-09T17:00');
    const hito = imp.project.professionalPlan!.tasks.find((t) => t.title === 'Hito de cierre')!;
    assert.equal(hito.duration, 0);
  });

  it('Caso B: jornada partida 08:00-12:00 / 13:00-17:00 con tarea de 6 h iniciada a las 10:00 finaliza a las 17:00', () => {
    const base = createMinuteProject('Proyecto B · Jornada partida', '2026-11-02T10:00', 'Europe/Madrid');
    base.code = 'REF-B';
    base.professionalPlan!.tasks = [
      { ...emptyMinuteTask('b1', 'Montaje parcial (ñ/áéíóú)', 360), code: 'B1' },
    ];
    const clock = new ProjectClock('Europe/Madrid');
    assert.equal(clock.localText(scheduleProfessional(base.professionalPlan!).finish), '2026-11-02T17:00');

    const exp = exportMspdiXml(base);
    const imp = importMspdiProject(exp.xml, { timeZone: 'Europe/Madrid', confirmedTimeZone: true }, exp.fileName);
    assert.equal(clock.localText(imp.schedule.finish), '2026-11-02T17:00');
    assert.ok(imp.project.professionalPlan!.tasks.some((t) => t.title === 'Montaje parcial (ñ/áéíóú)'));
  });

  it('Caso C: dependencias FS, SS, FF, SF con adelantos y retrasos (laborables y transcurridos)', () => {
    const base = createMinuteProject('Proyecto C · Dependencias completas', '2026-11-02T08:00', 'Europe/Madrid');
    base.code = 'REF-C';
    const plan = base.professionalPlan!;
    plan.tasks = [
      { ...emptyMinuteTask('c1', 'Base', 480), code: 'C1' },
      { ...emptyMinuteTask('c2', 'Con retraso FS laborable', 480), code: 'C2' },
      { ...emptyMinuteTask('c3', 'Con adelanto SS', 480), code: 'C3' },
      { ...emptyMinuteTask('c4', 'Con FF transcurrido', 240), code: 'C4' },
      { ...emptyMinuteTask('c5', 'Con SF', 240), code: 'C5' },
    ];
    plan.dependencies = [
      { id: 'dc1', predecessorId: 'c1', successorId: 'c2', type: 'FS', lag: 120, basis: 'working' },
      { id: 'dc2', predecessorId: 'c2', successorId: 'c3', type: 'SS', lag: -60, basis: 'working' },
      { id: 'dc3', predecessorId: 'c3', successorId: 'c4', type: 'FF', lag: 60, basis: 'elapsed' },
      { id: 'dc4', predecessorId: 'c1', successorId: 'c5', type: 'SF', lag: 120, basis: 'working' },
    ];

    const exp = exportMspdiXml(base);
    assert.ok(exp.xml.includes('<LinkLag>1200</LinkLag>'));
    assert.ok(exp.xml.includes('<LinkLag>-600</LinkLag>'));
    assert.ok(exp.xml.includes('<LagFormat>8</LagFormat>'));

    const imp = importMspdiProject(exp.xml, { timeZone: 'Europe/Madrid', confirmedTimeZone: true }, exp.fileName);
    const deps = imp.project.professionalPlan!.dependencies;
    assert.equal(deps.length, 4);
    assert.deepEqual(
      deps.map((d) => ({ type: d.type, lag: d.lag, basis: d.basis })),
      [
        { type: 'FS', lag: 120, basis: 'working' },
        { type: 'SS', lag: -60, basis: 'working' },
        { type: 'FF', lag: 60, basis: 'elapsed' },
        { type: 'SF', lag: 120, basis: 'working' },
      ],
    );
  });

  it('Caso D: recursos parciales (50%), materiales y los 3 tipos de tarea (duración, trabajo y unidades fijas)', () => {
    const base = createMinuteProject('Proyecto D · Recursos y tipos', '2026-11-02T08:00', 'Europe/Madrid');
    base.code = 'REF-D';
    const plan = base.professionalPlan!;
    plan.resources = [
      { id: 'r1', name: 'Ana (50%)', kind: 'person', calendarId: null, capacityPct: 50, rate: 45, unit: '', availability: [] },
      { id: 'r2', name: 'Cableado', kind: 'material', calendarId: null, capacityPct: null, rate: 12, unit: 'm', availability: [] },
    ];
    plan.tasks = [
      { ...emptyMinuteTask('d1', 'Duración fija', 480), code: 'D1', type: 'fixed-duration', assignments: [{ resourceId: 'r1', amount: 50 }, { resourceId: 'r2', amount: 20 }] },
      { ...emptyMinuteTask('d2', 'Trabajo fijo', 480), code: 'D2', type: 'fixed-work', work: 480, assignments: [{ resourceId: 'r1', amount: 50 }] },
      { ...emptyMinuteTask('d3', 'Unidades fijas', 480), code: 'D3', type: 'fixed-units', work: 480, assignments: [{ resourceId: 'r1', amount: 100 }] },
    ];

    const exp = exportMspdiXml(base);
    const imp = importMspdiProject(exp.xml, { timeZone: 'Europe/Madrid', confirmedTimeZone: true }, exp.fileName);
    const impPlan = imp.project.professionalPlan!;
    const ana = impPlan.resources.find((r) => r.name === 'Ana (50%)')!;
    const mat = impPlan.resources.find((r) => r.name === 'Cableado')!;
    assert.equal(ana.kind, 'person');
    assert.equal(ana.capacityPct, 50);
    assert.equal(mat.kind, 'material');
    assert.equal(mat.unit, 'm');

    const t1 = impPlan.tasks.find((t) => t.title === 'Duración fija')!;
    const t2 = impPlan.tasks.find((t) => t.title === 'Trabajo fijo')!;
    const t3 = impPlan.tasks.find((t) => t.title === 'Unidades fijas')!;
    assert.equal(t1.type, 'fixed-duration');
    assert.equal(t2.type, 'fixed-work');
    assert.equal(t3.type, 'fixed-units');
  });

  it('Caso E: control económico EVM BAC=10.000 / PV=5.000 / EV=4.000 / AC=5.500 y ausencia sin inventar ceros', () => {
    const base = createMinuteProject('Proyecto E · Economía EVM', '2026-11-02T08:00', 'Europe/Madrid');
    base.code = 'REF-E';
    const plan = base.professionalPlan!;
    plan.tasks = [
      { ...emptyMinuteTask('e1', 'Paquete 1', 480), code: 'E1' },
      { ...emptyMinuteTask('e2', 'Paquete 2', 480), code: 'E2' },
    ];
    plan.dependencies = [{ id: 'ed1', predecessorId: 'e1', successorId: 'e2', type: 'FS', lag: 0, basis: 'working' }];
    const schedule = scheduleProfessional(plan);
    const t1End = schedule.byTask.get('e1')!.end;
    const t2 = schedule.byTask.get('e2')!;
    const mgmt = newManagement(t1End, 'EUR');
    mgmt.budgets = [
      { taskId: 'e1', total: 500_000, fixed: 500_000, source: 'Contrato 1' },
      { taskId: 'e2', total: 500_000, fixed: 500_000, source: 'Contrato 2' },
    ];
    mgmt.execution = [
      {
        id: 'exec-prog-1', taskId: 'e1', at: t1End, recordedAt: '2026-11-03T12:00:00.000Z',
        replaces: null, source: 'Parte diario', kind: 'progress',
        physical: 8000, state: 'active', actualStart: plan.start, actualFinish: null,
      },
      {
        id: 'exec-prog-2', taskId: 'e2', at: t1End, recordedAt: '2026-11-03T12:00:00.000Z',
        replaces: null, source: 'Parte diario', kind: 'progress',
        physical: 0, state: 'pending', actualStart: null, actualFinish: null,
      },
      {
        id: 'exec-cost-1', taskId: 'e1', at: t1End, recordedAt: '2026-11-03T12:00:00.000Z',
        replaces: null, source: 'Factura 1', kind: 'cost',
        amount: 550_000, costType: 'fixed', commitmentId: null, resourceId: null,
      },
      {
        id: 'exec-cost-2', taskId: 'e2', at: t1End, recordedAt: '2026-11-03T12:00:00.000Z',
        replaces: null, source: 'Sin gasto informado', kind: 'cost',
        amount: 0, costType: 'fixed', commitmentId: null, resourceId: null,
      },
    ];
    mgmt.baselines = [{
      id: 'bl-e',
      name: 'Base oficial',
      capturedAt: '2026-11-01T10:00:00.000Z',
      currency: 'EUR',
      plan: structuredClone(plan),
      budgets: structuredClone(mgmt.budgets),
      rates: [],
      entries: [
        { taskId: 'e1', start: plan.start, end: t1End, budget: 500_000, plannedCost: 500_000, work: null, working: 480, segments: [{ start: plan.start, end: t1End }] },
        { taskId: 'e2', start: t2.start, end: t2.end, budget: 500_000, plannedCost: 500_000, work: null, working: 480, segments: [{ start: t2.start, end: t2.end }] },
      ],
    }];
    mgmt.activeBaselineId = 'bl-e';
    base.modelVersion = 4;
    base.management = mgmt;

    const econ = projectEconomics(plan, mgmt, schedule, t1End);
    assert.equal(econ.evm?.bac, 1_000_000);
    assert.equal(econ.evm?.pv, 500_000);
    assert.equal(econ.evm?.ev, 400_000);
    assert.equal(econ.evm?.ac, 550_000);
    assert.equal(econ.evm?.sv, -100_000);
    assert.equal(econ.evm?.cv, -150_000);
    assert.ok(Math.abs(econ.evm!.spi! - 0.8) < 1e-6);
    assert.ok(Math.abs(econ.evm!.cpi! - 400_000 / 550_000) < 1e-6);
    assert.equal(econ.evm?.eac, 1_375_000);

    // Check report leaves unknown task 2 SPI/CPI null rather than 0
    const evmReport = buildProfessionalReport(base, { kind: 'evm' });
    const globalRow = evmReport.groups[0]!.rows[0]!;
    assert.equal(globalRow['bac'], 10000);
    assert.equal(globalRow['pv'], 5000);
    assert.equal(globalRow['ev'], 4000);
    assert.equal(globalRow['ac'], 5500);
    assert.equal(globalRow['sv'], -1000);
    assert.equal(globalRow['cv'], -1500);
    assert.equal(globalRow['eac'], 13750);
    const task2Row = evmReport.groups[0]!.rows[2]!;
    assert.equal(task2Row['spi'], null);
    assert.equal(task2Row['cpi'], null);

    // Roundtrip through MSPDI preserves Baseline 0, StatusDate, Budgets and Actuals
    const exp = exportMspdiXml(base);
    const imp = importMspdiProject(exp.xml, { timeZone: 'Europe/Madrid', confirmedTimeZone: true }, exp.fileName);
    const impEcon = projectEconomics(imp.project.professionalPlan!, imp.project.management!, imp.schedule, imp.project.management!.statusAt);
    assert.equal(impEcon.evm?.bac, 1_000_000);
    assert.equal(impEcon.evm?.ev, 400_000);
    assert.equal(impEcon.evm?.ac, 550_000);
  });

  it('Caso F: datos propios de Chronos no representables en XML se conservan en JSON y se advierten al exportar XML', () => {
    const project = makeProjectA();
    const sched = scheduleProfessional(project.professionalPlan!);
    const mgmt = newManagement(project.professionalPlan!.start, 'EUR');
    mgmt.portfolio = { program: 'Programa Académico', group: 'Grupo 1', priority: 90, deadline: null };
    mgmt.risks = [{
      id: 'risk-1', description: 'Falta de suministro', category: 'Logística',
      probability: 3, impact: 4, owner: 'Luis', prevention: 'Stock mínimo',
      contingency: 'Proveedor B', reviewAt: null, state: 'open', taskIds: ['t1'],
    }];
    mgmt.issues = [{
      id: 'issue-1', description: 'Avería en banco', at: project.professionalPlan!.start,
      owner: 'Ana', severity: 3, delay: 60, cost: 12000, action: 'Reparar', state: 'open', taskIds: ['t2'],
    }];
    mgmt.details = [{
      taskId: 't1', notes: '', checklist: [{ id: 'chk-1', title: 'Firma acta', done: true }],
      deliverables: [{ id: 'del-1', title: 'Plano aprobado', criteria: 'Visado', accepted: true }],
    }];
    mgmt.scenario = {
      clock: sched.finish,
      origin: null,
      events: [{ id: 'ev-1', at: project.professionalPlan!.start, description: 'Prueba', kind: 'delay', target: 't1' }],
    };
    project.modelVersion = 4;
    project.management = mgmt;

    const jsonRoundtrip = JSON.parse(exportProjectJson(project));
    assert.equal(jsonRoundtrip.project.management.risks.length, 1);
    assert.equal(jsonRoundtrip.project.management.details[0].deliverables.length, 1);
    assert.equal(jsonRoundtrip.project.management.scenario.events.length, 1);

    const xmlOut = exportMspdiXml(project);
    assert.ok(xmlOut.compatibility.summary.unrepresentable >= 1);
    assert.ok(xmlOut.compatibility.summary.pendingExternal >= 1);
    assert.ok(xmlOut.compatibility.nonRepresentableChronosData.some((m) => m.includes('riesgo')));
    assert.ok(xmlOut.compatibility.nonRepresentableChronosData.some((m) => m.includes('incidencia')));
    assert.ok(xmlOut.compatibility.nonRepresentableChronosData.some((m) => m.includes('entregable')));
    assert.ok(xmlOut.compatibility.nonRepresentableChronosData.some((m) => m.includes('Escenario')));
  });

  it('Caso G: rechaza XML mal formado, DTD/XXE, XSLT, referencias inexistentes, UIDs duplicados, ciclos y límites', () => {
    // 1. DTD / XXE
    assert.throws(
      () => parseSafeXml('<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///c:/windows/win.ini">]><Project/>'),
      /DOCTYPE|DTD|ENTIT/i,
    );
    // 2. Custom entity
    assert.throws(
      () => parseSafeXml('<Project><Name>&custom;</Name></Project>'),
      /entidades personalizadas/i,
    );
    // 3. XSLT stylesheet
    assert.throws(
      () => parseSafeXml('<?xml version="1.0"?><?xml-stylesheet type="text/xsl" href="evil.xsl"?><Project/>'),
      /XSLT|hojas de estilo/i,
    );
    // 4. Malformed unclosed tag
    assert.throws(
      () => parseSafeXml('<Project><Name>Sin cerrar</Project>'),
      /mal formado/i,
    );
    // 5. Missing PredecessorUID target
    const missingRefXml = `<?xml version="1.0"?><Project xmlns="http://schemas.microsoft.com/project"><StartDate>2026-11-02T08:00:00</StartDate><Tasks><Task><UID>1</UID><Name>T1</Name><Duration>PT8H0M0S</Duration><PredecessorLink><PredecessorUID>999</PredecessorUID><Type>1</Type></PredecessorLink></Task></Tasks></Project>`;
    assert.throws(
      () => importMspdiProject(missingRefXml, { timeZone: 'Europe/Madrid', confirmedTimeZone: true }),
      /PredecessorUID=999/,
    );
    // 6. Duplicate UID
    const dupUidXml = `<?xml version="1.0"?><Project xmlns="http://schemas.microsoft.com/project"><StartDate>2026-11-02T08:00:00</StartDate><Tasks><Task><UID>5</UID><Name>A</Name><Duration>PT8H0M0S</Duration></Task><Task><UID>5</UID><Name>B</Name><Duration>PT8H0M0S</Duration></Task></Tasks></Project>`;
    assert.throws(
      () => importMspdiProject(dupUidXml, { timeZone: 'Europe/Madrid', confirmedTimeZone: true }),
      /duplicad[oa]/i,
    );
    // 7. Invalid date
    const badDateXml = `<?xml version="1.0"?><Project xmlns="http://schemas.microsoft.com/project"><StartDate>2026-02-31T08:00:00</StartDate><Tasks/></Project>`;
    assert.throws(
      () => importMspdiProject(badDateXml, { timeZone: 'Europe/Madrid', confirmedTimeZone: true }),
      /Calendario|Fecha|inexistente/i,
    );
    // 8. Dependency cycle
    const cycleXml = `<?xml version="1.0"?><Project xmlns="http://schemas.microsoft.com/project"><StartDate>2026-11-02T08:00:00</StartDate><Tasks><Task><UID>1</UID><Name>A</Name><Duration>PT8H0M0S</Duration><PredecessorLink><PredecessorUID>2</PredecessorUID><Type>1</Type></PredecessorLink></Task><Task><UID>2</UID><Name>B</Name><Duration>PT8H0M0S</Duration><PredecessorLink><PredecessorUID>1</PredecessorUID><Type>1</Type></PredecessorLink></Task></Tasks></Project>`;
    assert.throws(
      () => importMspdiProject(cycleXml, { timeZone: 'Europe/Madrid', confirmedTimeZone: true }),
      /ciclos/i,
    );
    // 9. Depth limit > 64
    const deep = `${'<a>'.repeat(70)}x${'</a>'.repeat(70)}`;
    assert.throws(() => parseSafeXml(deep), /profundidad/i);
    // 10. Size limit > 8 MiB
    const huge = '<Project>' + ' '.repeat(MAX_MSPDI_BYTES + 1024) + '</Project>';
    assert.throws(() => parseSafeXml(huge), /tamaño/i);
    // 11. Explicit error for .mpp and .pod in Document Import Center
    assert.throws(() => extractDocument(new Uint8Array([1, 2, 3, 4]), 'cronograma.mpp'), /exporte.*XML/i);
    assert.throws(() => extractDocument(new Uint8Array([1, 2, 3, 4]), 'clase.pod'), /exporte.*XML/i);
  });

  it('importa festivos/excepciones y detecta XML MSPDI por contenido dentro de extractDocument', () => {
    const xmlWithHoliday = `<?xml version="1.0" encoding="UTF-8"?>
<Project xmlns="http://schemas.microsoft.com/project">
  <Name>Con festivo</Name>
  <StartDate>2026-11-02T08:00:00</StartDate>
  <CalendarUID>1</CalendarUID>
  <MinutesPerDay>480</MinutesPerDay>
  <Calendars>
    <Calendar>
      <UID>1</UID><Name>Calendario Madrid</Name><IsBaseCalendar>1</IsBaseCalendar>
      <WeekDays>
        <WeekDay><DayType>1</DayType><DayWorking>0</DayWorking></WeekDay>
        <WeekDay><DayType>2</DayType><DayWorking>1</DayWorking><WorkingTimes><WorkingTime><FromTime>08:00:00</FromTime><ToTime>16:00:00</ToTime></WorkingTime></WorkingTimes></WeekDay>
        <WeekDay><DayType>3</DayType><DayWorking>1</DayWorking><WorkingTimes><WorkingTime><FromTime>08:00:00</FromTime><ToTime>16:00:00</ToTime></WorkingTime></WorkingTimes></WeekDay>
        <WeekDay><DayType>4</DayType><DayWorking>1</DayWorking><WorkingTimes><WorkingTime><FromTime>08:00:00</FromTime><ToTime>16:00:00</ToTime></WorkingTime></WorkingTimes></WeekDay>
        <WeekDay><DayType>5</DayType><DayWorking>1</DayWorking><WorkingTimes><WorkingTime><FromTime>08:00:00</FromTime><ToTime>16:00:00</ToTime></WorkingTime></WorkingTimes></WeekDay>
        <WeekDay><DayType>6</DayType><DayWorking>1</DayWorking><WorkingTimes><WorkingTime><FromTime>08:00:00</FromTime><ToTime>16:00:00</ToTime></WorkingTime></WorkingTimes></WeekDay>
        <WeekDay><DayType>7</DayType><DayWorking>0</DayWorking></WeekDay>
      </WeekDays>
      <Exceptions>
        <Exception>
          <TimePeriod><FromDate>2026-11-03T00:00:00</FromDate><ToDate>2026-11-03T23:59:00</ToDate></TimePeriod>
          <Name>Festivo local</Name><DayWorking>0</DayWorking>
        </Exception>
      </Exceptions>
    </Calendar>
  </Calendars>
  <Tasks>
    <Task><UID>1</UID><Name>Actividad con salto de festivo</Name><Duration>PT16H0M0S</Duration><DurationFormat>7</DurationFormat></Task>
  </Tasks>
</Project>`;
    const doc = extractDocument(new TextEncoder().encode(xmlWithHoliday), 'plan-proyecto.txt');
    assert.equal(doc.kind, 'mspdi');
    const imp = importMspdiProject(xmlWithHoliday, { timeZone: 'Europe/Madrid', confirmedTimeZone: true });
    const clock = new ProjectClock('Europe/Madrid');
    // Nov 2 (8h), Nov 3 holiday skipped, Nov 4 (8h) -> finishes 2026-11-04T16:00
    assert.equal(clock.localText(imp.schedule.finish), '2026-11-04T16:00');
  });
});
