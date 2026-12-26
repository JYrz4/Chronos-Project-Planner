import assert from 'node:assert/strict';
import { test } from 'node:test';
import { captureEconomicBaseline, projectEconomics } from '../engine/management-economics.js';
import { newManagement } from '../engine/management-types.js';
import { taskTransition } from '../engine/management-validation.js';
import { exportMspdiXml, importMspdiProject } from '../engine/mspdi.js';
import {
  applyPlanPatch, createPlanPatch, deleteTasksCommand, duplicateTasksCommand,
  indentTasksCommand, pasteTabularTasksCommand, type CommandResult,
} from '../engine/professional-commands.js';
import { createMinuteProject } from '../engine/professional-conversion.js';
import { scheduleProfessional } from '../engine/professional-scheduler.js';
import { emptyMinuteTask } from '../engine/professional-types.js';
import { validateProjectPayload } from '../engine/validation.js';

function ok(result: CommandResult) {
  if (!result.ok) assert.fail(result.error);
  return result.plan;
}
function sample() {
  const project = createMinuteProject('Integración', '2026-11-02T08:00', 'UTC');
  const plan = project.professionalPlan!;
  plan.tasks = [emptyMinuteTask('a', 'Primera', 480), emptyMinuteTask('b', 'Segunda', 60)];
  const data = newManagement(plan.start + 60, 'EUR');
  data.budgets.push({ taskId: 'a', total: 34567, fixed: 10000, source: 'Oferta' });
  data.baselines.push(captureEconomicBaseline(plan, data, scheduleProfessional(plan), 'original', 'Histórica', '2026-11-02T08:00:00Z'));
  data.activeBaselineId = 'original';
  project.modelVersion = 4;
  project.management = data;
  return { project, plan, data };
}

const read = (xml: string) => importMspdiProject(xml, { timeZone: 'UTC', confirmedTimeZone: true }).project;

test('203-I · retirar, convertir en resumen y deshacer una alta no dejan vínculos huérfanos', () => {
  const { plan, data } = sample();
  const next = ok(deleteTasksCommand(plan, ['a', 'b']));
  assert.match(taskTransition(plan, next, data)!, /registros/);
  assert.match(taskTransition(plan, ok(indentTasksCommand(plan, ['b'])), data)!, /registros/);
  const added = ok(pasteTabularTasksCommand(plan, 'C\tPosterior\t1 h'));
  const patch = createPlanPatch(plan, added, 'Alta');
  const restored = applyPlanPatch(added, patch, 'undo');
  assert.equal(taskTransition(added, restored, data), null);
  data.details.push({ taskId: added.tasks.at(-1)!.id, notes: 'Acta', checklist: [], deliverables: [] });
  assert.match(taskTransition(added, restored, data)!, /registros/);
});

test('203-I · vinculación temporal y asignación del padre se protegen sin gestión económica', () => {
  const { plan } = sample();
  plan.resources.push({ id: 'r', name: 'Equipo', rate: null, capacityPct: 100, availability: [], calendarId: null, unit: '', kind: 'person' });
  plan.tasks[0]!.assignments.push({ resourceId: 'r', amount: 50 });
  const indented = ok(indentTasksCommand(plan, ['b']));
  assert.match(taskTransition(plan, indented)!, /recursos asignados/);
  plan.baseline = { name: 'Temporal', capturedAt: '2026-11-02T08:00:00Z', entries: [{ taskId: 'b', start: plan.start, end: plan.start + 60 }] };
  assert.match(taskTransition(plan, ok(deleteTasksCommand(plan, ['b'])))!, /línea base/);
});

test('203-I · copias con código máximo siguen siendo únicas y no heredan ejecución ni base', () => {
  const { plan, data } = sample();
  plan.tasks[0]!.code = 'a'.repeat(80);
  const copy = ok(duplicateTasksCommand(plan, ['a']));
  const second = ok(duplicateTasksCommand(copy, ['a']));
  assert.equal(new Set(second.tasks.map(t => t.code)).size, 4);
  const stats = projectEconomics(second, data, scheduleProfessional(second), data.statusAt);
  assert.equal(stats.added.length, 2);
  assert.equal(stats.baseline!.entries.length, 2);
  assert.equal(stats.observed.size, 0);
});

test('203-I · base parcial conserva presupuesto, trabajo y duración en dos vueltas sin crear EVM', () => {
  const { plan, project } = sample();
  project.professionalPlan = ok(duplicateTasksCommand(plan, ['a']));
  const output = exportMspdiXml(project);
  assert.ok(output.compatibility.warnings.some(w => w.includes('valor ganado')));
  const first = read(output.xml);
  const second = read(exportMspdiXml(first).xml);
  assert.equal(second.management!.baselines.length, 0);
  assert.equal(second.professionalPlan!.baseline!.entries.length, 2);
  const entry = second.professionalPlan!.baseline!.entries[0]!;
  assert.equal(entry.imported!.budget, 34567);
  assert.equal(entry.imported!.duration, 480);
  assert.deepEqual(entry.imported, first.professionalPlan!.baseline!.entries[0]!.imported);
  assert.ok(validateProjectPayload(second).ok);
  entry.imported!.budget = -1;
  assert.equal(validateProjectPayload(second).ok, false);
});

test('203-I · la base transcurrida no cambia al editar la tarea a laborable', () => {
  const { plan, project, data } = sample();
  plan.tasks[0]!.basis = 'elapsed';
  plan.tasks[0]!.duration = 1440;
  data.baselines[0] = captureEconomicBaseline(plan, data, scheduleProfessional(plan), 'original', 'Histórica', '2026-11-02T08:00:00Z');
  plan.tasks[0]!.basis = 'working';
  plan.tasks[0]!.duration = 240;
  const restored = read(exportMspdiXml(project).xml);
  assert.equal(restored.professionalPlan!.tasks[0]!.basis, 'working');
  assert.equal(restored.management!.baselines[0]!.plan.tasks[0]!.basis, 'elapsed');
  assert.match(exportMspdiXml(restored).xml, /<Duration>PT24H0M0S<\/Duration><DurationFormat>8<\/DurationFormat>/);
});

test('203-I · hito histórico con duración omitida y fechas idénticas conserva cero', () => {
  const { project } = sample();
  const entry = project.management!.baselines[0]!.entries[0]!;
  entry.end = entry.start;
  entry.working = 0;
  entry.segments = [];
  const xml = exportMspdiXml(project).xml.replace('<Duration>PT0H0M0S</Duration><DurationFormat>7</DurationFormat>', '');
  assert.equal(read(xml).management!.baselines[0]!.entries[0]!.working, 0);
});
