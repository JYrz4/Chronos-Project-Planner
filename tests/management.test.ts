import assert from 'node:assert/strict';
import { test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { captureEconomicBaseline, earnedValue, observations, projectEconomics, readMoney } from '../engine/management-economics.js';
import { newManagement, type ExecutionEntry } from '../engine/management-types.js';
import { blankScenario, comparisonSnapshot, makeScenario, previewIssueEffect, previewRemaining, simulateEvent, totalsByCurrency } from '../engine/management-planning.js';
import { buildManagedDocumentProject } from '../engine/management-import.js';
import { combineEvidence, extractDocument, mapDocumentTable, suggestMapping } from '../engine/document-import.js';
import { managementTransition } from '../engine/management-validation.js';
import { createMinuteProject } from '../engine/professional-conversion.js';
import { scheduleProfessional } from '../engine/professional-scheduler.js';
import { emptyMinuteTask } from '../engine/professional-types.js';
import { validateProjectPayload } from '../engine/validation.js';

const start = Date.UTC(2026, 2, 2, 8) / 60000;
const timestamp = '2026-03-02T10:00:00.000Z';
const row = (id: string, taskId = 'a', at = start + 120) => ({ id, taskId, at, recordedAt: timestamp, replaces: null, source: '' });
function fixture() {
  const project = createMinuteProject('Prueba', '2026-03-02T08:00', 'UTC');
  const plan = project.professionalPlan!;
  const management = newManagement(start + 120, 'EUR');
  project.management = management;
  project.modelVersion = 4;
  plan.tasks = [emptyMinuteTask('a', 'Montaje', 240)];
  management.budgets = [{ taskId: 'a', fixed: null, total: 1_000_000, source: 'Estimación' }];
  return { project, plan, management };
}
test('Gestión A · EVM 10.000/5.000/4.000/5.500 euros con oráculo aritmético', () => {
  const { plan, management } = fixture();
  const baseline = captureEconomicBaseline(plan, management, scheduleProfessional(plan), 'original', 'Original', timestamp);
  const execution: ExecutionEntry[] = [
    { ...row('p'), kind: 'progress', physical: 4000, actualStart: start, actualFinish: null, state: 'active' },
    { ...row('c'), kind: 'cost', amount: 550_000, commitmentId: null, resourceId: null, costType: 'work' },
  ];
  const { rows, ...evm } = earnedValue(baseline, observations(execution, start + 120), start + 120);
  assert.equal(rows.length, 1);
  assert.deepEqual(evm, {
    bac: 1_000_000, pv: 500_000, ev: 400_000, ac: 550_000, sv: -100_000, cv: -150_000,
    spi: .8, cpi: 4000 / 5500, eac: 1_375_000, etc: 825_000, vac: -375_000,
  });
  assert.equal(earnedValue(baseline, observations(execution, start), start).ac, null);
});

test('Gestión B/C · peso económico por tarea, cero informado, hitos y partidas ausentes', () => {
  const { plan, management } = fixture();
  plan.tasks.push(emptyMinuteTask('b', 'Entrega', 0));
  plan.dependencies.push({ id: 'fs', predecessorId: 'a', successorId: 'b', type: 'FS', lag: 0, basis: 'working' });
  management.budgets = [{ taskId: 'a', total: 900_000, fixed: null, source: '' }, { taskId: 'b', total: 100_000, fixed: null, source: '' }];
  const baseline = captureEconomicBaseline(plan, management, scheduleProfessional(plan), 'base', 'Base', timestamp);
  const at = start + 240;
  const execution: ExecutionEntry[] = [
    { ...row('p', 'a', at), kind: 'progress', physical: 10000, actualStart: start, actualFinish: at, state: 'done' },
    { ...row('q', 'b', at), kind: 'progress', physical: 0, actualStart: null, actualFinish: null, state: 'pending' },
    { ...row('c', 'a', at), kind: 'cost', amount: 0, commitmentId: null, resourceId: null, costType: 'fixed' },
  ];
  assert.equal(earnedValue(baseline, observations(execution, at), at).ev, 900_000);
  assert.equal(earnedValue(baseline, observations(execution, at), at).ac, null);
  assert.equal(earnedValue(baseline, observations(execution, at - 1), at - 1).rows[1].pv, 0);
  execution.push({ ...row('d', 'b', at), kind: 'cost', amount: 0, commitmentId: null, resourceId: null, costType: 'fixed' });
  assert.equal(earnedValue(baseline, observations(execution, at), at).ac, 0);
  assert.equal(earnedValue(baseline, observations(execution, at), at).cpi, null);
});

test('Gestión D · tarifas por periodo, materiales, redondeo e instantáneas inmutables', () => {
  const { project, plan, management } = fixture();
  plan.tasks[0].duration = 3;
  plan.resources = [
    { id: 'p', name: 'Persona', kind: 'person', calendarId: null, capacityPct: 100, rate: 1, unit: '', availability: [] },
    { id: 'm', name: 'Material', kind: 'material', calendarId: null, capacityPct: null, rate: 0.03, unit: 'm', availability: [] },
  ];
  plan.tasks[0].assignments = [{ resourceId: 'p', amount: 50 }, { resourceId: 'm', amount: 0.5 }];
  management.budgets = [];
  management.rates = [{ resourceId: 'p', from: start + 1, amount: 200, source: 'Tarifa futura' }];
  const baseline = captureEconomicBaseline(plan, management, scheduleProfessional(plan), 'id', 'Primera', timestamp);
  assert.equal(baseline.entries[0].plannedCost, 6); // 5.666... céntimos
  const serialized = JSON.stringify(baseline);
  plan.tasks[0].duration = 120;
  plan.resources[0].rate = 3;
  management.baselines.push(baseline, captureEconomicBaseline(plan, management, scheduleProfessional(plan), 'id2', 'Segunda', timestamp));
  management.activeBaselineId = baseline.id;
  assert.equal(JSON.stringify(management.baselines[0]), serialized);
  assert.equal(validateProjectPayload(project).ok, true);
  assert.equal(readMoney('12,30', 'EUR'), 1230);
  assert.equal(readMoney('12', 'JPY'), 12);
  assert.throws(() => readMoney('12,01', 'JPY'), /decimales/);
  assert.equal(projectEconomics(plan, management, scheduleProfessional(plan), start).modified[0], 'a');
  const corrupt = structuredClone(management);
  corrupt.baselines[0].entries[0].budget = 7;
  assert.match(managementTransition(management, corrupt, plan) ?? '', /historial/);
});

test('Gestión E · correcciones, rectificaciones y compromisos sin contabilización doble', () => {
  const { project, plan, management } = fixture();
  management.commitments.push({ id: 'c', description: 'Pedido', taskId: 'a', amount: 150_000, at: start });
  const observation = { ...row('g'), kind: 'cost' as const, amount: 100_000, costType: 'service' as const, resourceId: null, commitmentId: 'c' };
  management.execution.push(observation, { ...observation, id: 'g2', replaces: 'g', amount: 90_000 },
    { ...observation, id: 'g3', amount: -10_000, at: start + 121, source: 'Abono confirmado' },
    { ...row('w'), kind: 'work', minutes: 60, resourceId: null });
  assert.equal(validateProjectPayload(project).ok, true);
  const schedule = scheduleProfessional(plan);
  assert.equal(projectEconomics(plan, management, schedule, start + 120).actual, 90_000);
  const report = projectEconomics(plan, management, schedule, start + 121);
  assert.equal(report.actual, 80_000);
  assert.equal(report.outstanding, 70_000);
  assert.equal(report.observed.get('a')?.work, 60);
  management.execution.push({ ...observation, id: 'invalid', replaces: 'g' });
  assert.equal(validateProjectPayload(project).ok, false);
});

test('Gestión F/G · ausencia simulada, referencia inmutable y totales por moneda', () => {
  const { project, plan, management } = fixture();
  project.revision = 3;
  project.lineage = 'seed-lineage';
  management.statusAt = start;
  plan.resources = [{ id: 'p', name: 'Persona', kind: 'person', calendarId: null, capacityPct: 100, rate: 10, unit: '', availability: [] }];
  plan.tasks[0].assignments = [{ resourceId: 'p', amount: 100 }];
  plan.tasks.push(emptyMinuteTask('h', 'Entrega', 0));
  plan.dependencies.push({ id: 'fs', predecessorId: 'a', successorId: 'h', type: 'FS', lag: 0, basis: 'working' });
  const saved = JSON.stringify(project);
  const scenario = makeScenario(project, 'Alternativa');
  const next = simulateEvent(scenario, { kind: 'absence', resourceId: 'p', window: { start, end: start + 240 } },
    { id: 'absence', description: 'Falta una persona' }, timestamp);
  assert.equal(next.management?.scenario?.origin?.revision, 3);
  assert.equal(next.management?.scenario?.origin?.summary.finish, start + 240);
  assert.equal(comparisonSnapshot(next.professionalPlan!, next.management!).finish, start + 540);
  assert.equal(JSON.stringify(project), saved);
  assert.equal(simulateEvent(next, { kind: 'absence', resourceId: 'p', window: { start, end: start + 240 } },
    { id: 'absence', description: 'Falta una persona' }, timestamp), next);
  assert.deepEqual([...totalsByCurrency([{ currency: 'EUR', actual: 10 }, { currency: 'USD', actual: 100 },
    { currency: 'EUR', actual: 20 }, { currency: 'JPY', actual: null }])], [['EUR', 30], ['USD', 100], ['JPY', null]]);
});

test('Gestión · el trabajo pendiente conserva el inicio real en vínculos SS y expone conflictos', () => {
  const { plan, management } = fixture();
  plan.tasks.push(emptyMinuteTask('b', 'Verificación', 30));
  plan.dependencies.push({ id: 'ss', predecessorId: 'a', successorId: 'b', type: 'SS', lag: 180, basis: 'elapsed' });
  management.execution.push(
    { ...row('advance'), kind: 'progress', state: 'active', physical: 4000, actualStart: start, actualFinish: null },
    { ...row('rest'), kind: 'remaining', work: 60, duration: 60 },
  );
  const old = JSON.stringify(plan);
  const proposal = previewRemaining(plan, management, timestamp);
  assert.deepEqual(proposal.issues, []);
  assert.equal(proposal.forecast?.entries.find((item) => item.taskId === 'a')?.start, start + 120);
  assert.equal(proposal.forecast?.entries.find((item) => item.taskId === 'b')?.start, start + 180);
  assert.equal(JSON.stringify(plan), old);
  plan.tasks[1].constraint = { kind: 'MSO', at: start + 100 };
  assert.equal(previewRemaining(plan, management, timestamp).forecast, null);
});

test('Gestión · escenarios de línea base, plan vacío y ejemplo ficticio', () => {
  const { project, plan, management } = fixture();
  project.revision = 8;
  project.lineage = 'linea-capturada';
  const captured = captureEconomicBaseline(plan, management, scheduleProfessional(plan), 'original', 'Original', timestamp);
  management.baselines.push(captured);
  plan.tasks[0].duration = 480;
  const scenario = makeScenario(project, 'Copia de la línea base', captured.id);
  assert.equal(scenario.management?.scenario?.origin?.baselineId, captured.id);
  assert.equal(scenario.professionalPlan?.tasks[0].duration, 240);
  assert.equal(plan.tasks[0].duration, 480);
  const empty = blankScenario('Solo simulación', '2026-03-02T08:00', 'UTC', 'USD', false);
  const sample = blankScenario('Ficticio', '2026-03-02T08:00', 'UTC', 'JPY', true);
  assert.equal(empty.professionalPlan?.tasks.length, 0);
  assert.equal(sample.professionalPlan?.tasks.length, 2);
  assert.equal(validateProjectPayload(scenario).ok, true);
  assert.equal(validateProjectPayload(empty).ok, true);
  assert.equal(validateProjectPayload(sample).ok, true);
});

test('Gestión · una incidencia solo afecta al plan tras preparar una propuesta explícita', () => {
  const { project, plan, management } = fixture();
  management.issues.push({ id: 'issue', description: 'Interrupción', state: 'open', severity: 3, at: start,
    taskIds: ['a'], owner: '', delay: 60, cost: 1500, action: 'Reprogramar comprobación' });
  const initial = scheduleProfessional(plan).finish;
  const saved = JSON.stringify(project);
  const next = previewIssueEffect(project, 'issue', timestamp);
  assert.equal(initial, start + 240);
  assert.equal(JSON.stringify(project), saved);
  assert.equal(next.management?.budgets[0].fixed, 1500);
  assert.equal(next.management?.execution.length, 0);
  assert.equal(scheduleProfessional(next.professionalPlan!).byTask.get('a')?.start, start + 180);
  assert.throws(() => previewIssueEffect(next, 'issue', timestamp), /ya se aplicó/);
});

test('Gestión · revisión documental explícita y reimportación de horas sin duplicación', () => {
  const { project, management } = fixture();
  const doc = extractDocument(new TextEncoder().encode(
    'ID de registro;Tipo de registro;Código;Fecha del registro;Horas trabajadas\nH-1;Horas;Montaje;2026-03-02T10:00;2',
  ), 'Parte sintético.csv');
  assert.equal(doc.kind, 'document');
  const table = doc.document.tables[0];
  const mapped = mapDocumentTable(table, 0, suggestMapping(table, 0), true);
  assert.deepEqual(mapped.errors, []);
  const rows = combineEvidence([mapped.evidence], project);
  const result = buildManagedDocumentProject(project, rows, {});
  assert.ok('project' in result, JSON.stringify(result));
  assert.equal(result.project.management?.execution.length, 1);
  assert.match(result.project.management?.execution[0].source ?? '', /E2/);
  const repeat = buildManagedDocumentProject(result.project, rows, {});
  assert.ok('project' in repeat, JSON.stringify(repeat));
  assert.equal(repeat.project.management?.execution.length, 1);
  assert.equal(management.execution.length, 0);
  const key = rows[0].id;
  const inconsistent = buildManagedDocumentProject(result.project, rows, { [key]: { include: true, values: { hoursWorked: '3' } } });
  assert.ok('errors' in inconsistent);
});

test('Gestión · un DOCX conserva el coste, la fecha y la celda original del gasto', () => {
  const { project } = fixture();
  const rows = [
    ['ID de registro', 'Tipo de registro', 'Código', 'Fecha del registro', 'Coste real', 'Clase de gasto'],
    ['G-1', 'Gasto', 'Montaje', '2026-03-02T10:00', '35,90', 'material'],
  ];
  const bytes = zipSync({
    '[Content_Types].xml': strToU8('<Types><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
    'word/document.xml': strToU8('<w:document xmlns:w="x"><w:body><w:tbl>' +
      rows.map((row) => '<w:tr>' + row.map((item) => `<w:tc><w:p><w:r><w:t>${item}</w:t></w:r></w:p></w:tc>`).join('') + '</w:tr>').join('') +
      '</w:tbl></w:body></w:document>'),
  });
  const extracted = extractDocument(bytes, 'Gastos.docx');
  assert.equal(extracted.kind, 'document');
  const table = extracted.document.tables[0];
  const evidence = mapDocumentTable(table, 0, suggestMapping(table, 0), true);
  assert.deepEqual(evidence.errors, []);
  const built = buildManagedDocumentProject(project, combineEvidence([evidence.evidence], project), {});
  assert.ok('project' in built, JSON.stringify(built));
  const actual = built.project.management?.execution[0];
  assert.ok(actual?.kind === 'cost');
  assert.equal(actual.amount, 3590);
  assert.equal(actual.at, start + 120);
  assert.match(actual.source, /Gastos.docx, tabla 1, E2/);
});
