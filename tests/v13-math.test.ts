import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createQuickGanttProject } from '../engine/demoData.js';
import { scheduleProject } from '../engine/scheduler.js';
import { completionProbability, normalCdf } from '../engine/pert.js';
import { findCycles, topologicalSort } from '../engine/graph.js';
import type { ChronosProject, DependencyType, PertEstimate, WorkCalendar } from '../engine/types.js';

const natural: WorkCalendar = { dayMode: 'calendar', workingDays: [0, 1, 2, 3, 4, 5, 6], holidays: [], hoursPerDay: 8 };
const weekdays: WorkCalendar = { dayMode: 'working', workingDays: [1, 2, 3, 4, 5], holidays: [], hoursPerDay: 8 };
type Spec = [id: string, days: number, pert?: [number, number, number]];

function net(tasks: Spec[], edges: [string, string, DependencyType?, number?][] = [], calendar = natural): ChronosProject {
  const project = createQuickGanttProject('Red sintética', '2026-11-02',
    tasks.map(([title, durationDays]) => ({ title, durationDays: Math.max(1, durationDays), sequential: false })), calendar);
  project.tasks.forEach((task, index) => {
    const [id, days, pert] = tasks[index]!;
    task.id = task.code = task.title = id;
    task.isMilestone = days === 0;
    task.durationDays = days;
    task.pert = pert ? { optimisticDays: pert[0], likelyDays: pert[1], pessimisticDays: pert[2] } : null;
  });
  project.dependencies = edges.map(([predecessorId, successorId, type = 'FS', lagDays = 0], index) =>
    ({ id: `d${index}`, predecessorId, successorId, type, lagDays }));
  return project;
}
const te73: [number, number, number] = [1, 2, 5];       // (1 + 8 + 5) / 6 = 7/3
const close = (a: number, b: number, eps = 1e-9) => Math.abs(a - b) <= eps;

it('A-11: la red PERT usa Te decimales: 3×7/3 = 7 es crítica frente a 20/3, y 6×7/3 = 14', () => {
  const project = net([['A1', 2, te73], ['A2', 2, te73], ['A3', 2, te73], ['B', 7, [6, 6.6, 7.6]]],
    [['A1', 'A2'], ['A2', 'A3']]);
  const result = scheduleProject(project);
  const network = result.pertSummary.network!;
  assert.ok(close(network.durationDays, 7));
  assert.ok(close(network.byTask.B!.expectedDays, 20 / 3));
  assert.deepEqual(network.criticalTaskIds, ['A1', 'A2', 'A3']);
  assert.ok(close(network.byTask.B!.totalFloat, 7 - 20 / 3));
  assert.deepEqual(result.pertSummary.classicalPath, ['A1', 'A2', 'A3']);
  // The integer calendar model is kept for the Gantt and stays distinguishable: round(7/3) = 2 per activity.
  assert.equal(result.totalWorkingDays, 7);
  assert.deepEqual(result.criticalTaskIds, ['B']);

  const chain = net('ABCDEF'.split('').map((id) => [id, 2, te73] as Spec),
    'ABCDE'.split('').map((id, index) => [id, 'BCDEF'[index]!] as [string, string]));
  const six = scheduleProject(chain);
  assert.ok(close(six.pertSummary.network!.durationDays, 14));
  assert.ok(close(six.pertSummary.criticalMeanDays, 14));
  assert.equal(six.totalWorkingDays, 12, 'Gantt entero: 6 × round(7/3)');
});

it('A-12: un hito de inicio no crea caminos espurios y conserva σ clásica ≈ 0,745', () => {
  const project = net([['INI', 0], ['A', 4, [2, 4, 6]], ['B', 2, [1, 2, 3]]], [['INI', 'A'], ['A', 'B']]);
  const result = scheduleProject(project);
  assert.deepEqual(result.criticalPaths, [['INI', 'A', 'B']]);
  assert.deepEqual(result.pertSummary.network!.criticalPaths, [['INI', 'A', 'B']]);
  assert.deepEqual(result.pertSummary.classicalPath, ['INI', 'A', 'B']);
  assert.equal(result.pertSummary.classicalPathRule, 'unique');
  assert.ok(close(result.pertSummary.criticalStdDev!, Math.sqrt(4 / 9 + 1 / 9), 1e-12));
  assert.equal(result.pertSummary.criticalStdDev!.toFixed(3), '0.745');
  const withEnd = net([['INI', 0], ['A', 4, [2, 4, 6]], ['B', 2, [1, 2, 3]], ['FIN', 0]], [['INI', 'A'], ['A', 'B'], ['B', 'FIN']]);
  assert.deepEqual(scheduleProject(withEnd).criticalPaths, [['INI', 'A', 'B', 'FIN']]);
});

it('A-12: varios caminos realmente críticos y una restricción de inicio siguen apareciendo', () => {
  const two = scheduleProject(net([['A', 3], ['B', 3], ['C', 2]], [['A', 'C'], ['B', 'C']]));
  assert.deepEqual(two.criticalPaths.map((path) => path.join('')).sort(), ['AC', 'BC']);
  const constrained = net([['A', 3], ['B', 2], ['C', 2]], [['A', 'C'], ['B', 'C']]);
  constrained.tasks[1]!.constraintStartDate = '2026-11-03';            // B starts at index 1, finishes at 3 = A
  const result = scheduleProject(constrained);
  assert.deepEqual(result.criticalPaths.map((path) => path.join('')).sort(), ['AC', 'BC']);
});

it('A-13: el hito de entrega FS+0 se fecha al cierre del viernes, sin incumplimiento falso', () => {
  const project = net([['T', 5], ['E', 0]], [['T', 'E']], weekdays);
  project.tasks[1]!.deadlineDate = '2026-11-06';
  const result = scheduleProject(project);
  assert.equal(result.scheduledById.T!.endDate, '2026-11-06');
  assert.equal(result.scheduledById.E!.startDate, '2026-11-06');
  assert.equal(result.scheduledById.E!.milestoneAnchor, 'finish');
  assert.equal(result.scheduledById.E!.deadlineMissed, false);
  assert.ok(!result.conflicts.some((conflict) => conflict.kind === 'deadline-missed'));
  assert.equal(result.projectEndDate, '2026-11-06');
  assert.equal(result.totalWorkingDays, 5, 'la duración CPM no cambia');
});

it('A-13: convención de hitos en FS/FF/SS/SF, inicio, aislados, festivos, retrasos y restricciones', () => {
  const when = (type: DependencyType, lag = 0, calendar = weekdays) =>
    scheduleProject(net([['T', 5], ['M', 0]], [['T', 'M', type, lag]], calendar)).scheduledById.M!;
  assert.deepEqual([when('FS').startDate, when('FS').milestoneAnchor], ['2026-11-06', 'finish']);
  assert.deepEqual([when('FF').startDate, when('FF').milestoneAnchor], ['2026-11-06', 'finish']);
  assert.deepEqual([when('SS').startDate, when('SS').milestoneAnchor], ['2026-11-02', 'start']);
  assert.deepEqual([when('SS', 2).startDate, when('SS', 2).milestoneAnchor], ['2026-11-04', 'start']);
  assert.deepEqual([when('SF', 3).startDate, when('SF', 3).milestoneAnchor], ['2026-11-05', 'start']);
  assert.equal(when('FS', 2).startDate, '2026-11-10', 'FS+2: cierre del segundo día hábil tras el viernes');
  assert.equal(when('FS', -1).startDate, '2026-11-05', 'adelanto de un día');
  assert.equal(when('FS', 0, natural).startDate, '2026-11-06');
  const holiday = { ...weekdays, holidays: [{ date: '2026-11-04', name: 'Festivo' }] };
  assert.equal(when('FS', 0, holiday).startDate, '2026-11-09');
  const start = scheduleProject(net([['INI', 0], ['A', 2], ['SOLO', 0]], [['INI', 'A']], weekdays));
  assert.equal(start.scheduledById.INI!.startDate, '2026-11-02');
  assert.equal(start.scheduledById.SOLO!.startDate, '2026-11-02');
  assert.equal(start.scheduledById.A!.startDate, '2026-11-02');
  const pinned = net([['T', 5], ['M', 0]], [['T', 'M']], weekdays);
  pinned.tasks[1]!.constraintStartDate = '2026-11-09';
  const pinnedResult = scheduleProject(pinned).scheduledById.M!;
  assert.deepEqual([pinnedResult.startDate, pinnedResult.milestoneAnchor], ['2026-11-09', 'start']);
  const after = scheduleProject(net([['T', 5], ['M', 0], ['N', 2]], [['T', 'M'], ['M', 'N']], weekdays));
  assert.equal(after.scheduledById.N!.startDate, '2026-11-09', 'la sucesora empieza el día hábil siguiente');
});

it('A-52: probabilidad de finalización normal y simulada, con casos deterministas', () => {
  const project = net([['A', 4, [2, 4, 9]], ['B', 3, [1, 3, 8]]], [['A', 'B']]);
  const summary = scheduleProject(project).pertSummary;
  const mu = summary.criticalMeanDays;
  const atMean = completionProbability(summary, mu);
  assert.ok(close(atMean.normal!.probability, 0.5, 1e-7));
  assert.ok(atMean.simulated && atMean.simulated.samples === summary.simulationSamples);
  const later = completionProbability(summary, mu + 2 * summary.criticalStdDev!);
  assert.ok(close(later.normal!.probability, normalCdf(2), 1e-12) && close(normalCdf(2), 0.97725, 1e-4));
  // The simulated beta-PERT distribution is skewed: its probability at mu is not required to be 50 %.
  assert.ok(atMean.simulated!.probability > 0 && atMean.simulated!.probability < 1);
  const fixed = scheduleProject(net([['A', 4, [4, 4, 4]]])).pertSummary;
  assert.equal(fixed.criticalStdDev, 0);
  assert.equal(completionProbability(fixed, 4).normal!.probability, 1);
  assert.equal(completionProbability(fixed, 3.9).normal!.probability, 0);
  assert.equal(completionProbability(fixed, 4).simulated, null);
  const nonFs = scheduleProject(net([['A', 4, [2, 4, 9]], ['B', 3, [1, 3, 8]]], [['A', 'B', 'SS', 1]])).pertSummary;
  assert.equal(completionProbability(nonFs, 10).normal, null);
  assert.ok(completionProbability(nonFs, 10).normalUnavailable);
});

it('PERT: la semilla cambia las muestras pero no la media clásica', () => {
  const spec: PertEstimate = { optimisticDays: 1, likelyDays: 3, pessimisticDays: 11 };
  const project = net([['A', 3], ['B', 3], ['C', 3]], [['A', 'C'], ['B', 'C']]);
  project.tasks.forEach((task) => { task.pert = spec; });
  const one = scheduleProject(project, { pertSeed: 1 }).pertSummary;
  const two = scheduleProject(project, { pertSeed: 2 }).pertSummary;
  assert.equal(one.criticalMeanDays, two.criticalMeanDays);
  assert.notEqual(one.expectedNetworkDays, two.expectedNetworkDays);
  assert.ok(Math.abs(one.expectedNetworkDays! - two.expectedNetworkDays!) < 6 * Math.hypot(one.samplingErrorDays!, two.samplingErrorDays!));
});

it('A-34: holgura de resumen = mínima de sus hijos y aviso del inicio mínimo no aplicable', () => {
  const project = net([['R', 1], ['A', 1], ['X', 2], ['B', 3]], [['X', 'B']]);
  project.tasks[1]!.parentId = 'R';
  project.tasks[3]!.parentId = 'R';
  project.tasks[0]!.constraintStartDate = '2026-11-20';
  const result = scheduleProject(project);
  assert.equal(result.scheduledById.A!.totalFloatDays, 4);
  assert.equal(result.scheduledById.B!.totalFloatDays, 0);
  assert.equal(result.scheduledById.R!.totalFloatDays, 0, 'v1.2 daba minLS − minES = 2');
  assert.equal(result.scheduledById.R!.isCritical, true);
  assert.ok(result.conflicts.some((conflict) => conflict.kind === 'unapplied-constraint' && conflict.taskIds[0] === 'R'));
});

it('A-49: ciclo de 12.000 nodos sin agotar la pila y orden estable con montículo', () => {
  const ids = Array.from({ length: 12_000 }, (_, index) => `n${index}`);
  const edges = ids.map((id, index) => ({ id: `e${index}`, predecessorId: id, successorId: ids[(index + 1) % ids.length]!, type: 'FS' as const, lagDays: 0 }));
  const cycles = findCycles(ids, edges);
  assert.equal(cycles.length, 1);
  assert.equal(cycles[0]!.length, 12_001);
  const order = topologicalSort(['c', 'a', 'b', 'd'], [{ id: 'x', predecessorId: 'd', successorId: 'a', type: 'FS', lagDays: 0 }]).order;
  assert.deepEqual(order, ['c', 'b', 'd', 'a']);
});
