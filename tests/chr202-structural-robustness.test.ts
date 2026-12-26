import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { strFromU8, unzipSync } from 'fflate';
import {
  captureEconomicBaseline,
  divideRoundedRatio,
  effectiveExecution,
  observations,
  projectEconomics,
  replacedExecutionIds,
} from '../engine/management-economics.js';
import { newManagement } from '../engine/management-types.js';
import { exportMspdiXml, importMspdiProject } from '../engine/mspdi.js';
import { parseSafeXml, stripInvalidXmlChars } from '../engine/mspdi-xml.js';
import { diagramPages, pdfTilingBounds } from '../engine/pdf.js';
import { ProjectClock } from '../engine/professional-calendar.js';
import { createMinuteProject } from '../engine/professional-conversion.js';
import { exportProfessionalCsv, formatSafeCsvCell } from '../engine/professional-csv.js';
import {
  REPORT_FILTER_SUPPORT,
  buildProfessionalReport,
  renderProfessionalReportSvg,
} from '../engine/professional-reports.js';
import { resolveBaselineDuration, resolveTaskDurations, scheduleProfessional } from '../engine/professional-scheduler.js';
import { emptyMinuteTask } from '../engine/professional-types.js';
import {
  renderBaselineComparisonSvg,
  renderProfessionalVisualSvg,
  renderResourceLoadSvg,
} from '../engine/professional-visuals.js';
import { PROFESSIONAL_XLSX_SHEETS, exportProfessionalXlsx } from '../engine/professional-xlsx.js';

describe('CHR-202 · Robustez estructural y regresiones de CHR-201', () => {
  it('AUD-ECON-01: effectiveExecution respeta fecha de corte en rectificaciones futuras y encadenadas', () => {
    const project = createMinuteProject('Cut-off histórico', '2026-11-02T08:00', 'Europe/Madrid');
    const clock = new ProjectClock('Europe/Madrid');
    project.professionalPlan!.tasks = [{ ...emptyMinuteTask('t1', 'Obra', 480), code: '1' }];
    const sched = scheduleProfessional(project.professionalPlan!);
    const d1 = clock.parseLocal('2026-11-02T09:00');
    const d3 = clock.parseLocal('2026-11-04T09:00');
    const d5 = clock.parseLocal('2026-11-06T09:00');
    const d6 = clock.parseLocal('2026-11-07T09:00');
    const mgmt = newManagement(d6, 'EUR');
    mgmt.execution = [
      { id: 'c1', taskId: 't1', at: d1, recordedAt: '2026-11-02T09:00:00.000Z', replaces: null, source: 'Orig', kind: 'cost', amount: 100_000, costType: 'fixed', commitmentId: null, resourceId: null },
      { id: 'c2', taskId: 't1', at: d3, recordedAt: '2026-11-04T09:00:00.000Z', replaces: 'c1', source: 'Rev1', kind: 'cost', amount: 80_000, costType: 'fixed', commitmentId: null, resourceId: null },
      { id: 'c3', taskId: 't1', at: d6, recordedAt: '2026-11-07T09:00:00.000Z', replaces: 'c2', source: 'Rev2', kind: 'cost', amount: 60_000, costType: 'fixed', commitmentId: null, resourceId: null },
      { id: 'p1', taskId: 't1', at: d1, recordedAt: '2026-11-02T09:00:00.000Z', replaces: null, source: 'P1', kind: 'progress', physical: 2500, state: 'active', actualStart: d1, actualFinish: null },
      { id: 'p2', taskId: 't1', at: d6, recordedAt: '2026-11-07T09:00:00.000Z', replaces: 'p1', source: 'P2', kind: 'progress', physical: 7500, state: 'active', actualStart: d1, actualFinish: null },
    ];
    project.modelVersion = 4;
    project.management = mgmt;

    assert.deepEqual(effectiveExecution(mgmt.execution, d1).map((e) => e.id), ['c1', 'p1']);
    assert.deepEqual(effectiveExecution(mgmt.execution, d3).map((e) => e.id), ['c2', 'p1']);
    assert.deepEqual(effectiveExecution(mgmt.execution, d5).map((e) => e.id), ['c2', 'p1']);
    assert.deepEqual(effectiveExecution(mgmt.execution, d6).map((e) => e.id), ['c3', 'p2']);

    assert.equal(projectEconomics(project.professionalPlan!, mgmt, sched, d1).actual, 100_000);
    assert.equal(projectEconomics(project.professionalPlan!, mgmt, sched, d5).actual, 80_000);
    assert.equal(observations(mgmt.execution, d5).get('t1')?.progress?.physical, 2500);
    assert.equal(projectEconomics(project.professionalPlan!, mgmt, sched, d6).actual, 60_000);
    assert.equal(observations(mgmt.execution, d6).get('t1')?.progress?.physical, 7500);

    assert.equal(buildProfessionalReport(project, { kind: 'expenses', statusAt: d5 }).groups[0]!.rows[0]!['importe'], 800);
    assert.equal(buildProfessionalReport(project, { kind: 'expenses', statusAt: d6 }).groups[0]!.rows[0]!['importe'], 600);
    assert.deepEqual([...replacedExecutionIds(mgmt.execution, d5)], ['c1']);
    assert.deepEqual([...replacedExecutionIds(mgmt.execution, d6)].sort(), ['c1', 'c2', 'p1']);

    // BigInt overflow & precision rounding oracle
    assert.equal(divideRoundedRatio(100_000_000_000, 90_000_000_000, 1), null);
    assert.equal(divideRoundedRatio(1, 1, 2), 1);
    assert.equal(divideRoundedRatio(-1, 1, 2), -1);
  });

  it('AUD-TEMP-01 y AUD-TEMP-02: fixed-work usa duración calculada y tareas elapsed de fin de semana no muestran 0 h', () => {
    const project = createMinuteProject('FixedWork + Elapsed', '2026-11-02T08:00', 'Europe/Madrid');
    const clock = new ProjectClock('Europe/Madrid');
    const plan = project.professionalPlan!;
    plan.resources = [{ id: 'r1', name: 'Dev', kind: 'person', calendarId: null, capacityPct: 100, rate: 50, unit: '', availability: [] }];
    plan.tasks = [
      { ...emptyMinuteTask('fw', 'Trabajo fijo 16h', 480), code: '1', type: 'fixed-work', work: 960, assignments: [{ resourceId: 'r1', amount: 100 }] },
      { ...emptyMinuteTask('p1', 'Fase finde', 0), code: '2' },
      { ...emptyMinuteTask('el', 'Curado 48h transcurridas', 48 * 60), code: '2.1', parentId: 'p1', basis: 'elapsed', constraint: { kind: 'SNET', at: clock.parseLocal('2026-11-07T08:00') } },
    ];
    const sched = scheduleProfessional(plan);

    const fwSummary = resolveTaskDurations(plan.tasks[0]!, sched.byTask.get('fw'), false, () => 0);
    assert.equal(fwSummary.enteredMinutes, 480);
    assert.equal(fwSummary.scheduledMinutes, 960);
    assert.equal(fwSummary.workMinutes, 960);

    const elSummary = resolveTaskDurations(plan.tasks[2]!, sched.byTask.get('el'), false, () => 0);
    assert.equal(elSummary.scheduledMinutes, 2880);
    assert.equal(elSummary.elapsedMinutes, 2880);
    assert.equal(elSummary.workingMinutes, 0);

    const exp = exportMspdiXml(project);
    assert.equal(exp.xml.match(/<Task><UID>1<\/UID>[\s\S]*?<Duration>([^<]+)<\/Duration>/)?.[1], 'PT16H0M0S');
    assert.equal(exp.xml.match(/<Task><UID>3<\/UID>[\s\S]*?<Duration>([^<]+)<\/Duration>/)?.[1], 'PT48H0M0S');

    const rep = buildProfessionalReport(project, { kind: 'tasks' });
    const rows = rep.groups[0]!.rows;
    assert.equal(rows.find((r) => r['tarea'] === 'Trabajo fijo 16h')?.['duracionH'], 16);
    assert.equal(rows.find((r) => r['tarea'] === 'Curado 48h transcurridas')?.['duracionH'], 48);
    assert.equal(rows.find((r) => r['tarea'] === 'Curado 48h transcurridas')?.['duracionTranscurridaH'], 48);
    assert.equal(rows.find((r) => r['tarea'] === 'Fase finde')?.['duracionTranscurridaH'], 48);

    const xlsx = unzipSync(exportProfessionalXlsx(project, { sheets: ['Tareas'] }));
    const taskXml = strFromU8(xlsx['xl/worksheets/sheet1.xml']!);
    assert.ok(taskXml.includes('<v>960</v>') && taskXml.includes('<v>2880</v>') && taskXml.includes('DuracionTranscurridaMin'));

    const csv = exportProfessionalCsv(project, { dataset: 'tasks', separator: ';' });
    assert.ok(csv.content.includes(';960;'));
    assert.ok(csv.content.includes(';2880;'));
  });

  it('AUD-MSPDI-02: Baseline preserva duración histórica transcurrida aunque cambie la tarea después', () => {
    const project = createMinuteProject('Baseline elapsed', '2026-11-07T08:00', 'Europe/Madrid');
    const plan = project.professionalPlan!;
    plan.tasks = [{ ...emptyMinuteTask('t1', 'Fraguado 24h', 24 * 60), code: '1', basis: 'elapsed' }];
    const sched = scheduleProfessional(plan);
    const mgmt = newManagement(sched.start, 'EUR');
    mgmt.budgets = [{ taskId: 't1', total: 50_000, fixed: 50_000, source: 'Base' }];
    mgmt.baselines = [captureEconomicBaseline(plan, mgmt, sched, 'bl1', 'Base finde', '2026-11-06T08:00:00.000Z')];
    mgmt.activeBaselineId = 'bl1';
    assert.equal(resolveBaselineDuration(mgmt.baselines[0]!.entries[0]!, 'elapsed'), 1440);

    // Mutate current task basis to 'working'; historical baseline MUST stay elapsed PT24H0M0S / format 8!
    plan.tasks[0]!.basis = 'working';
    project.modelVersion = 4;
    project.management = mgmt;
    const exp = exportMspdiXml(project);
    const blXml = exp.xml.match(/<Baseline>[\s\S]*?<\/Baseline>/)![0];
    assert.ok(blXml.includes('<Duration>PT24H0M0S</Duration><DurationFormat>8</DurationFormat>'), blXml);
  });

  it('AUD-MSPDI-01: orden de hijos <Task> y <Resource> conforme a secuencia documentada MSPDI (mspdi_pj12/pj14)', () => {
    const project = createMinuteProject('Orden XSD', '2026-11-02T08:00', 'Europe/Madrid');
    const clock = new ProjectClock('Europe/Madrid');
    const plan = project.professionalPlan!;
    plan.resources = [
      { id: 'r1', name: 'Ana', kind: 'person', calendarId: null, capacityPct: 100, rate: 50, unit: 'h', availability: [{ start: clock.parseLocal('2026-11-02T08:00'), end: clock.parseLocal('2026-11-04T17:00'), capacityPct: 50 }] },
    ];
    plan.tasks = [
      { ...emptyMinuteTask('t1', 'Pred', 480), code: '1', owner: 'Ana', assignments: [{ resourceId: 'r1', amount: 100 }] },
      { ...emptyMinuteTask('t2', 'Succ', 480), code: '2', owner: 'Luis', notes: 'Nota válida', constraint: { kind: 'SNET', at: clock.parseLocal('2026-11-03T08:00') }, deadline: clock.parseLocal('2026-11-10T17:00') },
    ];
    plan.dependencies = [{ id: 'd1', predecessorId: 't1', successorId: 't2', type: 'FS', lag: 60, basis: 'working' }];
    const sched = scheduleProfessional(plan);
    const mgmt = newManagement(sched.finish, 'EUR');
    mgmt.budgets = [{ taskId: 't2', total: 10_000, fixed: 10_000, source: 'PO' }];
    mgmt.rates = [{ resourceId: 'r1', from: plan.start, amount: 5000, source: 'Base' }];
    mgmt.execution = [
      { id: 'p1', taskId: 't2', at: sched.finish, recordedAt: '2026-11-04T17:00:00.000Z', replaces: null, source: 'Parte', kind: 'progress', physical: 5000, state: 'active', actualStart: sched.byTask.get('t2')!.start, actualFinish: null },
      { id: 'w1', taskId: 't2', at: sched.finish, recordedAt: '2026-11-04T17:00:00.000Z', replaces: null, source: 'Parte', kind: 'work', minutes: 240, resourceId: 'r1' },
      { id: 'c1', taskId: 't2', at: sched.finish, recordedAt: '2026-11-04T17:00:00.000Z', replaces: null, source: 'Fact', kind: 'cost', amount: 5000, costType: 'fixed', commitmentId: null, resourceId: null },
      { id: 'rm1', taskId: 't2', at: sched.finish, recordedAt: '2026-11-04T17:00:00.000Z', replaces: null, source: 'Parte', kind: 'remaining', work: 240, duration: 240 },
    ];
    mgmt.baselines = [captureEconomicBaseline(plan, mgmt, sched, 'bl1', 'Base', '2026-11-01T08:00:00.000Z')];
    mgmt.activeBaselineId = 'bl1';
    project.modelVersion = 4;
    project.management = mgmt;

    const exp = exportMspdiXml(project);
    const root = parseSafeXml(exp.xml);
    const t2Tags = root.children.find((c) => c.localName === 'Tasks')!.children[2]!.children.map((c) => c.localName);
    const expectedTaskOrder = [
      'UID', 'ID', 'Name', 'Manual', 'Type', 'IsNull', 'OutlineNumber', 'OutlineLevel', 'Priority',
      'Start', 'Finish', 'Duration', 'DurationFormat', 'Work', 'Milestone', 'Summary',
      'FixedCost', 'PercentComplete', 'Cost', 'ActualStart', 'ActualCost', 'ActualWork',
      'RemainingDuration', 'RemainingCost', 'RemainingWork', 'ConstraintType', 'CalendarUID', 'ConstraintDate',
      'Deadline', 'Notes', 'PredecessorLink', 'Baseline',
    ];
    assert.deepEqual(t2Tags, expectedTaskOrder);

    const r1Tags = root.children.find((c) => c.localName === 'Resources')!.children[1]!.children.map((c) => c.localName);
    const expectedResOrder = [
      'UID', 'ID', 'Name', 'Type', 'IsNull', 'MaterialLabel', 'MaxUnits',
      'StandardRate', 'StandardRateFormat', 'CalendarUID', 'AvailabilityPeriods', 'Rates',
    ];
    assert.deepEqual(r1Tags, expectedResOrder);
  });

  it('AUD-MSPDI-03: cero pérdidas silenciosas (owner, StatusDate, equipment/service, DST Rates, manual previa y decimales)', () => {
    const clock = new ProjectClock('Europe/Madrid');
    // 1. Export warnings & UID=0 range expansion for manual task before plan.start
    const p = createMinuteProject('Pérdidas explícitas', '2026-11-10T08:00', 'Europe/Madrid');
    const plan = p.professionalPlan!;
    plan.resources = [
      { id: 'r1', name: 'Grúa', kind: 'equipment', calendarId: null, capacityPct: 100, rate: 45.678, unit: '', availability: [] },
      { id: 'r2', name: 'Consultoría', kind: 'service', calendarId: null, capacityPct: null, rate: 100, unit: '', availability: [] },
    ];
    plan.tasks = [
      { ...emptyMinuteTask('t1', 'Manual previa', 480), code: '1', owner: 'Ana', manual: { start: clock.parseLocal('2026-11-05T08:00'), end: clock.parseLocal('2026-11-05T17:00') } },
    ];
    const mgmt = newManagement(clock.parseLocal('2026-10-25T00:00'), 'EUR');
    mgmt.rates = [
      { resourceId: 'r1', from: clock.parseLocal('2026-10-25T02:30', 'earlier'), amount: 4000, source: 'Antes DST' },
      { resourceId: 'r1', from: clock.parseLocal('2026-10-25T02:30', 'later'), amount: 6000, source: 'Después DST' },
    ];
    p.modelVersion = 4;
    p.management = mgmt;
    const exp = exportMspdiXml(p);
    assert.equal(exp.xml.match(/<Task><UID>0<\/UID>[\s\S]*?<Start>([^<]+)<\/Start>/)?.[1], '2026-11-05T08:00:00');
    assert.ok(exp.compatibility.warnings.some((w) => w.includes('owner')));
    assert.ok(exp.compatibility.warnings.some((w) => w.includes('equipo/instalación')));
    assert.ok(exp.compatibility.warnings.some((w) => w.includes('servicio')));
    assert.ok(exp.compatibility.warnings.some((w) => w.includes('DST')));
    assert.ok(exp.compatibility.warnings.some((w) => w.includes('decimales')));
    assert.ok(exp.compatibility.warnings.some((w) => w.includes('anteriores al inicio')));
    // RatesTo must never be earlier than RatesFrom
    assert.ok(exp.xml.includes('<RatesFrom>2026-10-25T02:30:00</RatesFrom><RatesTo>2026-10-25T02:30:00</RatesTo>'));

    // 2. Import StatusDate overwrite warning + fractional rate rounding warning
    const imp = importMspdiProject(
      `<?xml version="1.0"?><Project xmlns="http://schemas.microsoft.com/project">
        <StartDate>2026-11-02T08:00:00</StartDate><StatusDate>2026-11-04T12:00:00</StatusDate>
        <Resources><Resource><UID>1</UID><Name>Tec</Name><Type>1</Type><StandardRate>45.678</StandardRate></Resource></Resources>
        <Tasks><Task><UID>1</UID><ID>1</ID><Name>T1</Name><Duration>PT8H0M0S</Duration><PercentComplete>100</PercentComplete><ActualStart>2026-11-02T08:00:00</ActualStart><ActualFinish>2026-11-10T17:00:00</ActualFinish></Task></Tasks>
      </Project>`,
      { timeZone: 'Europe/Madrid', confirmedTimeZone: true },
    );
    assert.ok(imp.warnings.some((w) => w.includes('<StatusDate>')));
    assert.ok(imp.warnings.some((w) => w.includes('redondeada')));
  });

  it('AUD-REP-01: matriz de filtros coherente en expenses, evm (global + subconjunto), risks-issues y deliverables', () => {
    const project = createMinuteProject('Filtros completos', '2026-11-02T08:00', 'Europe/Madrid');
    const plan = project.professionalPlan!;
    plan.resources = [{ id: 'r1', name: 'Ana', kind: 'person', calendarId: null, capacityPct: 100, rate: 50, unit: '', availability: [] }];
    plan.tasks = [
      { ...emptyMinuteTask('t1', 'T1 Ana', 480), code: '1', owner: 'Ana', assignments: [{ resourceId: 'r1', amount: 100 }] },
      { ...emptyMinuteTask('t2', 'T2 Luis', 480), code: '2', owner: 'Luis' },
    ];
    const sched = scheduleProfessional(plan);
    const mgmt = newManagement(sched.finish, 'EUR');
    mgmt.budgets = [
      { taskId: 't1', total: 10_000, fixed: 10_000, source: 'B1' },
      { taskId: 't2', total: 20_000, fixed: 20_000, source: 'B2' },
    ];
    mgmt.execution = [
      { id: 'c1', taskId: 't1', at: sched.start, recordedAt: '2026-11-02T09:00:00.000Z', replaces: null, source: 'F1', kind: 'cost', amount: 10_000, costType: 'fixed', commitmentId: null, resourceId: null },
      { id: 'c2', taskId: 't2', at: sched.start, recordedAt: '2026-11-02T09:00:00.000Z', replaces: null, source: 'F2', kind: 'cost', amount: 20_000, costType: 'fixed', commitmentId: null, resourceId: null },
    ];
    mgmt.risks = [{ id: 'rk1', description: 'Riesgo Luis', category: 'C', probability: 2, impact: 2, owner: 'Luis', prevention: '', contingency: '', reviewAt: null, state: 'open', taskIds: ['t2'] }];
    mgmt.details = [
      { taskId: 't1', notes: '', checklist: [], deliverables: [{ id: 'd1', title: 'Entrega Ana', criteria: '', accepted: false }] },
      { taskId: 't2', notes: '', checklist: [], deliverables: [{ id: 'd2', title: 'Entrega Luis', criteria: '', accepted: false }] },
    ];
    mgmt.baselines = [captureEconomicBaseline(plan, mgmt, sched, 'bl1', 'B', '2026-11-01T00:00:00.000Z')];
    mgmt.activeBaselineId = 'bl1';
    project.modelVersion = 4;
    project.management = mgmt;

    assert.deepEqual(buildProfessionalReport(project, { kind: 'expenses', owner: 'Ana' }).groups[0]!.rows.map((r) => r['tarea']), ['T1 Ana']);
    assert.deepEqual(buildProfessionalReport(project, { kind: 'expenses', resourceId: 'r1' }).groups[0]!.rows.map((r) => r['tarea']), ['T1 Ana']);
    assert.equal(buildProfessionalReport(project, { kind: 'risks-issues', owner: 'Ana' }).groups.length, 0);
    assert.deepEqual(buildProfessionalReport(project, { kind: 'deliverables', owner: 'Ana' }).groups[0]!.rows.map((r) => r['elemento']), ['Entrega Ana']);

    const evmAna = buildProfessionalReport(project, { kind: 'evm', owner: 'Ana' }).groups[0]!.rows;
    assert.equal(evmAna[0]!['nivel'], 'Global (sin filtrar)');
    assert.equal(evmAna[0]!['bac'], 300);
    assert.equal(evmAna[1]!['nivel'], 'Subconjunto filtrado');
    assert.equal(evmAna[1]!['bac'], 100);
    assert.equal(evmAna[2]!['tarea'], 'T1 Ana');
    assert.equal(REPORT_FILTER_SUPPORT.calendars.owner, false);
    assert.equal(REPORT_FILTER_SUPPORT.portfolio.resourceId, false);
  });

  it('AUD-SEC-01, AUD-CSV-01 y AUD-XLSX-01: sanitización XML/SVG, CSV con espacios iniciales y hoja Gastos vigentes', () => {
    assert.equal(stripInvalidXmlChars('A\u0007B\u0001C\uD800D😀\t\n'), 'ABCD😀\t\n');

    const project = createMinuteProject('Ctrl\u0007Name', '2026-11-02T08:00', 'Europe/Madrid');
    project.professionalPlan!.tasks = [{ ...emptyMinuteTask('t1', 'Tarea\u0007\uD800😀', 480), code: '1' }];
    const repSvg = renderProfessionalReportSvg(buildProfessionalReport(project, { kind: 'tasks' }));
    parseSafeXml(repSvg);
    const ganttSvg = renderProfessionalVisualSvg(project, 'gantt-hours');
    parseSafeXml(ganttSvg);
    assert.ok(repSvg.includes('😀') && ganttSvg.includes('😀'));

    // CSV formula neutralization with leading spaces/NBSP while preserving negative numbers
    assert.equal(formatSafeCsvCell(' =1+1', ';'), "' =1+1");
    assert.equal(formatSafeCsvCell('\u00A0+cmd|calc', ';'), "'\u00A0+cmd|calc");
    assert.equal(formatSafeCsvCell(' -cmd', ';'), "' -cmd");
    assert.equal(formatSafeCsvCell('-123', ';'), '-123');
    assert.equal(formatSafeCsvCell('-123.45', ';'), '-123.45');

    // XLSX effective sheet + AutoFilter + CSV expenses-effective dataset
    const mgmt = newManagement(project.professionalPlan!.start + 240, 'EUR');
    mgmt.execution = [
      { id: 'c1', taskId: 't1', at: project.professionalPlan!.start, recordedAt: '2026-11-02T08:00:00.000Z', replaces: null, source: 'Error', kind: 'cost', amount: 500_000, costType: 'fixed', commitmentId: null, resourceId: null },
      { id: 'c2', taskId: 't1', at: project.professionalPlan!.start, recordedAt: '2026-11-02T09:00:00.000Z', replaces: 'c1', source: 'Corrección', kind: 'cost', amount: 50_000, costType: 'fixed', commitmentId: null, resourceId: null },
      { id: 'c3', taskId: 't1', at: project.professionalPlan!.start + 1440, recordedAt: '2026-11-03T08:00:00.000Z', replaces: null, source: 'Futuro', kind: 'cost', amount: 90_000, costType: 'fixed', commitmentId: null, resourceId: null },
    ];
    project.modelVersion = 4;
    project.management = mgmt;
    assert.ok(PROFESSIONAL_XLSX_SHEETS.includes('Gastos vigentes'));
    const parts = unzipSync(exportProfessionalXlsx(project, { sheets: ['Gastos vigentes', 'Costes', 'Ejecución'] }));
    const effXml = strFromU8(parts['xl/worksheets/sheet1.xml']!);
    const costXml = strFromU8(parts['xl/worksheets/sheet2.xml']!);
    assert.ok(effXml.includes('<autoFilter') && effXml.includes('<v>500</v>') && !effXml.includes('<v>5000</v>') && !effXml.includes('<v>900</v>'));
    assert.ok(costXml.includes('<autoFilter') && costXml.includes('>FUTURO<') && costXml.includes('ImporteEfectivo'));

    const csvEff = exportProfessionalCsv(project, { dataset: 'expenses-effective', separator: ';' });
    assert.ok(csvEff.content.includes(';500;') && !csvEff.content.includes('5000') && !csvEff.content.includes('900'));
    const csvExec = exportProfessionalCsv(project, { dataset: 'execution', separator: ';' });
    assert.ok(csvExec.warning.includes('ImporteVigente') && csvExec.content.includes(';FUTURO;'));
  });

  it('AUD-VIS-01 y AUD-PDF-01: ticks únicos en línea base, capacidad continua desde availability y titleBand PDF', () => {
    const clock = new ProjectClock('Europe/Madrid');
    const project = createMinuteProject('Visuales exactos', '2026-11-02T08:00', 'Europe/Madrid');
    const plan = project.professionalPlan!;
    plan.resources = [{
      id: 'r1', name: 'Especialista', kind: 'person', calendarId: null, capacityPct: 100, rate: 50, unit: '',
      availability: [{ start: clock.parseLocal('2026-11-02T08:00'), end: clock.parseLocal('2026-11-03T17:00'), capacityPct: 50 }],
    }];
    plan.tasks = [
      { ...emptyMinuteTask('t1', 'T1', 480), code: '1', owner: 'Departamento Ingeniería de Sistemas', assignments: [{ resourceId: 'r1', amount: 100 }] },
      { ...emptyMinuteTask('t2', 'T2', 480), code: '2', owner: 'Equipo B' },
    ];
    plan.dependencies = [{ id: 'd1', predecessorId: 't1', successorId: 't2', type: 'FS', lag: 0, basis: 'working' }];
    const sched = scheduleProfessional(plan);
    const mgmt = newManagement(sched.finish, 'EUR');
    mgmt.budgets = [{ taskId: 't1', total: 10_000, fixed: 10_000, source: 'B' }, { taskId: 't2', total: 10_000, fixed: 10_000, source: 'B' }];
    mgmt.baselines = [captureEconomicBaseline(plan, mgmt, sched, 'bl1', 'Base', '2026-11-01T08:00:00.000Z')];
    mgmt.activeBaselineId = 'bl1';
    project.modelVersion = 4;
    project.management = mgmt;

    // Baseline comparison ticks MUST have zero duplicates
    const blSvg = renderBaselineComparisonSvg(project);
    const blLabels = [...blSvg.matchAll(/font-size="9.5" fill="#475569">([^<]+)<\/text>/g)].map((m) => m[1]!);
    assert.equal(new Set(blLabels).size, blLabels.length, `Etiquetas duplicadas en línea base: ${blLabels.join(', ')}`);

    // Capacity polyline over full continuous 50% window MUST remain flat (single Y coordinate, never jumping to 100% during lunch!)
    const loadSvg = renderResourceLoadSvg(project);
    const polyPts = loadSvg.match(/<polyline fill="none" points="([^"]+)"/)![1]!.split(' ').map((pt) => Number(pt.split(',')[1]));
    assert.equal(new Set(polyPts).size, 1, `Capacidad no debe saltar en pausas: Y=${polyPts.join(',')}`);

    // Report SVG exposes full-width title band & clipped group header with <title>
    const repSvg = renderProfessionalReportSvg(buildProfessionalReport(project, { kind: 'tasks', groupBy: 'owner' }));
    assert.ok(repSvg.includes('data-chronos-title-band="36"'));
    assert.ok(repSvg.includes('<title>Departamento Ingeniería de Sistemas (1)</title>'));

    // Check diagramPages across Letter portrait 150%
    const bounds = pdfTilingBounds({ paperSize: 'Letter', orientation: 'portrait', scale: '150' });
    const tiled = diagramPages(960, 600, {
      frozenLeft: 300, frozenTop: 72, rowHeight: 30, colBoundaries: [20, 300, 580, 700, 820, 940],
      content: [{ x: 20, y: 72, width: 920, height: 60 }],
      maxWidth: bounds.maxWidth, maxHeight: bounds.maxHeight,
    });
    assert.ok(tiled.pages.every((pg) => pg.pageW <= bounds.maxWidth));
  });
});
