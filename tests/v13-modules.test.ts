import assert from 'node:assert/strict';
import { it } from 'node:test';
import { PROJECT_TEMPLATES, buildDemoProjects, createQuickGanttProject } from '../engine/demoData.js';
import {
  addDependency, addSubtask, assignResource, kanbanMove, localToday, nextTaskCode, reconcileTaskUpdate, removeResource,
  removeTasks, summaryConversionImpact, updateAssignment, upsertResource,
} from '../engine/editing.js';
import { analyzeResources } from '../engine/resources.js';
import { scheduleProject } from '../engine/scheduler.js';
import { computeTrackingSummary } from '../engine/tracking.js';
import { validateProjectPayload } from '../engine/validation.js';
import type { ChronosProject } from '../engine/types.js';

const plan = (): ChronosProject => createQuickGanttProject('Módulos', '2026-11-02', [
  { title: 'A', durationDays: 4 }, { title: 'B', durationDays: 3 }, { title: 'C', durationDays: 2 },
]);

it('A-28: Kanban no inventa avance y el estado sigue al avance', () => {
  const task = plan().tasks[0]!;
  const moved = kanbanMove(task, 'in-progress');
  assert.ok(moved.ok && moved.task.progress === 0 && moved.task.kanbanColumn === 'in-progress' && moved.task.status === 'not-started');
  const review = kanbanMove(task, 'review');
  assert.ok(review.ok && review.task.progress === 0);
  const done = kanbanMove(task, 'done');
  assert.ok(!done.ok && done.needs === 'progress-100', 'completar exige confirmar el 100 %');
  const confirmed = kanbanMove(task, 'done', 100);
  assert.ok(confirmed.ok && confirmed.task.status === 'completed');
  const reopen = kanbanMove({ ...task, progress: 100, status: 'completed', kanbanColumn: 'done' }, 'review');
  assert.ok(!reopen.ok && reopen.needs === 'progress-below-100');
  const reopened = kanbanMove({ ...task, progress: 100, status: 'completed', kanbanColumn: 'done' }, 'review', 60);
  assert.ok(reopened.ok && reopened.task.status === 'in-progress' && reopened.task.progress === 60);
  const zero = reconcileTaskUpdate({ ...task, progress: 100, status: 'completed', kanbanColumn: 'done' }, { progress: 0 });
  assert.ok(zero.ok && zero.task.status === 'not-started' && zero.task.kanbanColumn === 'todo', 'bajar a 0 % no deja «completada»');
  const project = plan();
  project.tasks[0]!.status = 'completed';
  project.tasks[0]!.progress = 0;
  assert.equal(computeTrackingSummary(project, scheduleProject(project), '2026-11-03').completedTasksCount, 0);
});

it('A-35 y A-31: códigos únicos tras borrar, y vínculos que cierran ciclo o tocan resúmenes se rechazan', () => {
  const project = plan();
  const removed = removeTasks(project, [project.tasks[1]!.id]);
  assert.ok(removed.ok);
  assert.equal(nextTaskCode(removed.project), 'T-4');
  const cycle = addDependency(project, project.tasks[2]!.id, project.tasks[0]!.id, 'FS', 0);
  assert.ok(!cycle.ok && /cerraría un ciclo/.test(cycle.error));
  const duplicate = addDependency(project, project.tasks[0]!.id, project.tasks[1]!.id, 'FS', 0);
  assert.ok(!duplicate.ok && /ya existe/.test(duplicate.error));
  const ok = addDependency(project, project.tasks[0]!.id, project.tasks[2]!.id, 'SS', 1);
  assert.ok(ok.ok && validateProjectPayload(ok.project).ok);
});

it('A-34: convertir una hoja en resumen traslada vínculos y borrar sus hijos no recupera la duración antigua', () => {
  const project = plan();
  const b = project.tasks[1]!;
  b.constraintStartDate = '2026-11-09';
  const impact = summaryConversionImpact(project, b.id);
  assert.deepEqual([impact.becomesSummary, impact.dependencies], [true, 2]);
  const before = scheduleProject(project).totalWorkingDays;
  const added = addSubtask(project, b.id, { title: 'B.1', durationDays: 3 });
  assert.ok(added.ok && added.note);
  const after = scheduleProject(added.project);
  assert.equal(after.totalWorkingDays, before, 'la lógica del plan se conserva');
  assert.ok(!after.conflicts.some((conflict) => conflict.id.startsWith('inv-summary')));
  const child = added.project.tasks.find((task) => task.id === added.taskId)!;
  assert.equal(child.constraintStartDate, '2026-11-09');
  const long = addSubtask(added.project, b.id, { title: 'B.2', durationDays: 40 });
  assert.ok(long.ok);
  const rolled = scheduleProject(long.project).scheduledById[b.id]!.durationDays;
  const cleared = removeTasks(long.project, long.project.tasks.filter((task) => task.parentId === b.id).map((task) => task.id));
  assert.ok(cleared.ok && cleared.note);
  assert.equal(cleared.project.tasks.find((task) => task.id === b.id)!.durationDays, rolled);
});

it('A-36: recursos editables, retirables, con indisponibilidad y asignaciones validadas', () => {
  const project = plan();
  const resource = { id: 'r1', name: 'Ana', role: 'Analista', kind: 'human' as const, dailyCapacityHours: 8, unavailableDates: ['2026-11-03'], userHourlyCost: 20, colorTag: '#000' };
  const withRes = upsertResource(project, resource);
  assert.ok(withRes.ok);
  const edited = upsertResource(withRes.project, { ...resource, dailyCapacityHours: 6, unavailableDates: ['2026-11-04', '2026-11-03', '2026-11-04'] });
  assert.ok(edited.ok && edited.project.resources[0]!.dailyCapacityHours === 6);
  assert.deepEqual(edited.project.resources[0]!.unavailableDates, ['2026-11-03', '2026-11-04']);
  assert.equal(upsertResource(project, { ...resource, dailyCapacityHours: 30 }).ok, false);
  const assigned = assignResource(edited.project, project.tasks[0]!.id, 'r1', 100);
  assert.ok(assigned.ok);
  assert.equal(assignResource(assigned.project, project.tasks[0]!.id, 'r1', 50).ok, false, 'sin duplicados');
  assert.equal(assignResource(assigned.project, 'otra', 'r1', 50).ok, false, 'tarea de otro proyecto');
  const changed = updateAssignment(assigned.project, assigned.project.assignments[0]!.id, 50);
  assert.ok(changed.ok && changed.project.assignments[0]!.allocationPct === 50);
  const analysis = analyzeResources(changed.project, scheduleProject(changed.project));
  assert.equal(analysis.summaries[0]!.totalAllocatedHours, 4 * 3, '4 días de A al 50 % de 6 h');
  assert.equal(analysis.conflicts.filter((conflict) => conflict.kind === 'unavailable-day').length, 2);
  const dropped = updateAssignment(changed.project, changed.project.assignments[0]!.id, null);
  assert.ok(dropped.ok && dropped.project.assignments.length === 0);
  const gone = removeResource(assigned.project, 'r1');
  assert.ok(gone.ok && gone.project.assignments.length === 0 && gone.note);
  const summary = addSubtask(assigned.project, project.tasks[2]!.id, { title: 'C.1' });
  assert.ok(summary.ok);
  assert.equal(assignResource(summary.project, project.tasks[2]!.id, 'r1', 100).ok, false);
});

it('A-16 y A-49: el análisis de recursos no materializa siglos de días y respeta la fecha local', () => {
  const project = plan();
  project.calendar = { dayMode: 'calendar', workingDays: [0, 1, 2, 3, 4, 5, 6], holidays: [], hoursPerDay: 8 };
  project.tasks[2]!.durationDays = 1825;
  project.dependencies = [];
  project.resources = Array.from({ length: 10 }, (_, i) => ({ id: `r${i}`, name: `R${i}`, role: '', kind: 'human' as const,
    dailyCapacityHours: 8, unavailableDates: [], userHourlyCost: null, colorTag: '#000' }));
  project.assignments = project.resources.map((r, i) => ({ id: `a${i}`, taskId: project.tasks[0]!.id, resourceId: r.id, allocationPct: 100 }));
  const started = performance.now();
  const analysis = analyzeResources(project, scheduleProject(project), { windowDays: 365 });
  assert.ok(performance.now() - started < 500);
  assert.equal(analysis.summaries[0]!.totalCapacityHours, 1825 * 8);
  assert.ok(analysis.summaries[0]!.dailyLoadTruncated);
  assert.equal(localToday(new Date(2026, 11, 2, 23, 30)), '2026-12-02', 'a las 23:30 locales sigue siendo el mismo día');
});

it('A-38: las plantillas nacen sin avance, sin línea base antigua y con fechas relativas al inicio elegido', () => {
  for (const template of PROJECT_TEMPLATES) {
    const project = template.build('Nueva', '2027-03-01');
    assert.ok(validateProjectPayload(project).ok, template.id);
    assert.ok(project.tasks.every((task) => task.progress === 0), `${template.id}: sin avance`);
    assert.ok(project.baselines.every((baseline) => baseline.entries.every((entry) => entry.startDate >= '2027-03-01')), `${template.id}: línea base nueva`);
    assert.equal(project.startDate, '2027-03-01');
    const schedule = scheduleProject(project);
    assert.ok(!schedule.conflicts.some((conflict) => conflict.kind === 'deadline-missed'), `${template.id}: sin incumplimientos de partida`);
  }
});

it('A-39: la curva S solo muestra avance real registrado y separa la proyección', () => {
  const project = buildDemoProjects()[0]!;
  const tracking = computeTrackingSummary(project, scheduleProject(project), '2026-12-01');
  const observed = tracking.sCurve.filter((point) => point.actualPct !== null);
  assert.ok(observed.length >= 1);
  assert.ok(observed.every((point) => point.date <= '2026-12-01'));
  assert.ok(observed.some((point) => point.date === '2026-12-01' && point.observedFrom === 'current'));
  assert.ok(tracking.sCurve.filter((point) => point.date > '2026-12-01').every((point) => point.actualPct === null && point.projectedPct !== null));
  assert.ok(tracking.sCurve.filter((point) => point.date <= '2026-12-01').every((point) => point.projectedPct === null));
});
