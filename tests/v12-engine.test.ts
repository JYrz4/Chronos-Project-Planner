import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createQuickGanttProject, createBlankExerciseProject } from '../engine/demoData.js';
import { scheduleProject } from '../engine/scheduler.js';
import { computeTaskPert } from '../engine/pert.js';
import { exportProjectCsv, renderPertSvg, renderWbsSvg } from '../engine/exporters.js';
import { exportProjectXlsx, importProjectXlsx, MAX_XLSX_BYTES } from '../engine/xlsx.js';
import { validateProjectPayload } from '../engine/validation.js';
import { projectToActivityRows, validateAndBuildProjectFromRows } from '../engine/tabular.js';
import { diagramTiles } from '../engine/pdf.js';
import type { ChronosProject, DependencyType } from '../engine/types.js';
import { DraftJournal } from '../src/app/services/drafts.js';

const start = '2026-11-02';
function network(tasks: [string, number][], edges: [string, string, DependencyType, number][] = []): ChronosProject {
  const project = createQuickGanttProject('Plan sintético', start,
    tasks.map(([title, durationDays]) => ({ title, durationDays, sequential: false })),
    { dayMode: 'calendar', workingDays: [0, 1, 2, 3, 4, 5, 6], holidays: [], hoursPerDay: 8 });
  project.tasks.forEach((task) => { task.id = task.code = task.title; });
  project.dependencies = edges.map(([predecessorId, successorId, type, lagDays], index) =>
    ({ id: String(index), predecessorId, successorId, type, lagDays }));
  return project;
}

it('conserva 2 días y dos rutas críticas paralelas, con hito sin duración', () => {
  const project = network([['A', 2], ['B', 2], ['M', 1]], [['A', 'M', 'FS', 0], ['B', 'M', 'FS', 0]]);
  project.tasks[2]!.isMilestone = true;
  const schedule = scheduleProject(project);
  assert.equal(schedule.totalWorkingDays, 2);
  assert.equal(schedule.lastOccupiedDate, '2026-11-03');
  // v1.3 (A-13): a finish milestone is dated at the close of the last occupied day. v1.2 expected '2026-11-04'.
  assert.equal(schedule.projectEndDate, '2026-11-03');
  assert.equal(schedule.scheduledById.M!.milestoneAnchor, 'finish');
  assert.equal(schedule.scheduledById.M!.durationDays, 0);
  assert.deepEqual(schedule.criticalPaths.map((items) => items.join('')).sort(), ['AM', 'BM']);
  assert.equal(schedule.pertSummary.criticalMeanDays, 2);
  assert.equal(schedule.pertSummary.expectedNetworkDays, 2);
});

it('calcula las desigualdades temporales, los adelantos y la holgura del fin común', () => {
  const cases: [DependencyType, number, number, number][] = [
    ['FS', 2, 6, 9], ['FS', -2, 2, 5], ['SS', 2, 2, 5], ['SS', -2, 0, 4],
    ['FF', 2, 3, 6], ['FF', -2, 0, 4], ['SF', 5, 2, 5], ['SF', -1, 0, 4],
  ];
  for (const [type, lag, earlyB, end] of cases) {
    const result = scheduleProject(network([['A', 4], ['B', 3]], [['A', 'B', type, lag]]));
    assert.equal(result.scheduledById.B!.earlyStartWork, earlyB, type + ' inicio');
    assert.equal(result.pertSummary.criticalMeanDays, end, type + ' media');
    assert.equal(result.totalWorkingDays, end, type + ' CPM');
    assert.ok(result.scheduledById.A!.freeFloatDays <= result.scheduledById.A!.totalFloatDays);
  }
  const parallel = network([['A', 4], ['B', 4]], [['A', 'B', 'SS', -1]]);
  const result = scheduleProject(parallel);
  assert.deepEqual(result.criticalTaskIds, ['A', 'B']);
  assert.deepEqual(result.criticalEdgeIds, []);
  assert.ok(!renderPertSvg(parallel, result).includes('stroke="#7D2234" stroke-width="2.1"'));
});

it('PERT conserva precisión y etiqueta la simulación de convergencias aleatorias', () => {
  const decimal = computeTaskPert({ optimisticDays: 0.01, likelyDays: 0.05, pessimisticDays: 0.09 });
  assert.ok(Math.abs(decimal.expectedDays - 0.05) < 1e-12);
  const spread = { optimisticDays: 1, likelyDays: 4, pessimisticDays: 7 };
  const project = network([['A', 4], ['B', 4]]);
  project.tasks[0]!.pert = project.tasks[1]!.pert = spread;
  const summary = scheduleProject(project).pertSummary;
  // v1.3: two equally critical paths keep the classical statistic using the larger-variance path
  // (a textbook convention). v1.2 returned null and lost sigma.
  assert.deepEqual(summary.classicalPath, ['A']);
  assert.equal(summary.classicalPathRule, 'max-variance');
  assert.equal(summary.criticalMeanDays, 4);
  assert.ok(summary.simulationSamples >= 64);
  // For two identical continuous symmetric distributions, E[max] > each mean and < the support maximum.
  assert.ok(summary.expectedNetworkDays! > 4 && summary.expectedNetworkDays! < 7);
});

it('proyecta 18.000 días naturales y conserva calendarios festivos e hitos', () => {
  const tasks: [string, number][] = Array.from({ length: 10 }, (_, index) => [`T${index}`, 1800]);
  const edges: [string, string, DependencyType, number][] = tasks.slice(1).map(([id], index) => [`T${index}`, id, 'FS', 0]);
  const long = scheduleProject(network(tasks, edges));
  assert.equal(long.totalWorkingDays, 18000);
  assert.equal(long.projectEndDate, '2076-02-12');
  const project = network([['S', 1], ['N', 1], ['A', 4]]);
  project.tasks[1]!.parentId = 'S';
  project.tasks[2]!.parentId = 'N';
  project.tasks[2]!.constraintStartDate = '2026-11-07';
  project.tasks[0]!.deadlineDate = '2026-11-12';
  project.calendar = { dayMode: 'working', holidays: [{ date: '2026-11-09', name: 'Festivo' }], workingDays: [1, 2, 3, 4, 5], hoursPerDay: 8 };
  const result = scheduleProject(project);
  assert.equal(result.scheduledById.S!.startDate, '2026-11-10');
  assert.equal(result.scheduledById.S!.endDate, '2026-11-13');
  assert.ok(result.conflicts.some((conflict) => conflict.id === 'deadline:S'));
  const svg = renderWbsSvg(project, result);
  const indent = (id: string) => Number(new RegExp(`<text x="(\\d+)"[^>]*>${id} ·`).exec(svg)?.[1]);
  assert.ok(indent('A') > indent('N'));
  project.tasks[0]!.parentId = 'A';
  assert.equal(validateProjectPayload(project).ok, false);
  assert.throws(() => scheduleProject(project), /EDT/);
});

it('edita hojas de Tabla sin borrar EDT, fases ni campos no editados', () => {
  const project = network([['Resumen', 1], ['A', 4], ['B', 2]], [['A', 'B', 'FS', 0]]);
  project.tasks[1]!.parentId = project.tasks[2]!.parentId = 'Resumen';
  project.tasks[1]!.notes = 'Notas sintéticas conservadas';
  const rows = projectToActivityRows(project);
  rows[0]!.title = 'Actividad editada';
  const updated = validateAndBuildProjectFromRows(project, rows);
  assert.ok(updated.ok);
  assert.deepEqual(updated.project.tasks.map((task) => [task.id, task.parentId]),
    [['Resumen', null], ['A', 'Resumen'], ['B', 'Resumen']]);
  assert.equal(updated.project.tasks[1]!.notes, 'Notas sintéticas conservadas');
  assert.deepEqual(updated.project.dependencies, project.dependencies);
  assert.deepEqual(updated.project.phases, project.phases);
  const blank = createBlankExerciseProject({ startDate: start });
  const empty = validateAndBuildProjectFromRows(blank, []);
  assert.ok(empty.ok);
  assert.deepEqual(empty.project.tasks, []);
  assert.equal(validateProjectPayload(empty.project).ok, true);
});

it('conserva fecha y calendario XLSX, rechaza archivo corrupto y serializa literales CSV', () => {
  const project = network([['A', 4], ['B', 2]], [['A', 'B', 'SS', 2]]);
  project.tasks[0]!.title = '+Etiqueta española';
  project.calendar = { dayMode: 'working', holidays: [{ date: '2026-11-03', name: 'Festivo' }], workingDays: [1, 2, 3], hoursPerDay: 7 };
  const schedule = scheduleProject(project);
  const result = importProjectXlsx(exportProjectXlsx(project, schedule));
  assert.ok(result.ok);
  assert.equal(result.project.startDate, start);
  assert.deepEqual(result.project.calendar, project.calendar);
  assert.deepEqual(result.project.dependencies, project.dependencies);
  assert.equal(result.project.tasks[0]!.title, project.tasks[0]!.title);
  assert.equal(importProjectXlsx(new Uint8Array([0x50, 0x4b, 0x00])).ok, false);
  assert.equal(importProjectXlsx(new Uint8Array(MAX_XLSX_BYTES + 1)).ok, false);
  assert.ok(exportProjectCsv(project, schedule).includes("'+Etiqueta española"));
  assert.ok(diagramTiles(900, 42_100).length > 45);
});

it('solo elimina un borrador identificado, conserva otros proyectos y otras pestañas', () => {
  const map = new Map<string, string>();
  const storage: Storage = {
    get length() { return map.size; },
    getItem: (key) => map.get(key) ?? null,
    key: (index) => [...map.keys()][index] ?? null,
    setItem: (key, value) => { map.set(key, value); },
    removeItem: (key) => { map.delete(key); },
    clear: () => { map.clear(); },
  };
  const a = new DraftJournal(storage);
  const b = new DraftJournal(storage);
  const project = { ...createBlankExerciseProject({}), revision: 3 };
  const old = a.write(project);
  const other = b.write(project);
  const newer = a.write({ ...project, name: 'edición posterior' });
  a.write({ ...project, id: 'otro-proyecto' });
  assert.equal(a.clear(old), false);
  a.advance(old, 4);
  assert.equal(a.read(newer.storageKey)?.project.revision, 4);
  assert.equal(b.read(other.storageKey)?.project.revision, 3);
  assert.equal(a.list().length, 3);
});
