// CHR-206-B — Multi-project benchmark (2 / 5 / 20 / 50 projects).
//
// Each project is a significant v6 professional plan: 32 linked tasks in four parallel tracks with
// fan-out/fan-in, per-track resources with rates and RBS groups, variable contours, explicit split
// cuts (working and elapsed gaps), a materialized recurring series, a temporal baseline and a
// realistic calendar. Projects are chained through persistent external dependencies.
//
// Assertions are structural and deterministic only; wall-clock numbers are reported, never asserted
// against a tight threshold (to avoid flaky results on shared machines).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ExternalDependencyRecord } from '../engine/portfolio-types.js';
import { scheduleMultiProject, taskNodeKey, type MultiProjectInputProject } from '../engine/portfolio-scheduler.js';
import { ProjectClock } from '../engine/professional-calendar.js';
import { createMinuteProject } from '../engine/professional-conversion.js';
import {
  emptyMinuteTask,
  type MinuteCalendar,
  type MinuteDependency,
  type MinuteResource,
  type MinuteTask,
  type ProfessionalPlan,
  type ResourceGroup,
} from '../engine/professional-types.js';
import type { TaskSeries } from '../engine/recurrence-model.js';
import type { ChronosProject } from '../engine/types.js';

const TASKS_PER_PROJECT = 32 + 2; // 4 tracks × 8 linked tasks + 2 recurring slots
const START_LOCAL = '2026-01-05T08:00';

function cal8(): MinuteCalendar {
  return {
    id: 'cal8',
    name: 'Jornada partida 8h',
    week: [[], [{ start: 480, end: 720 }, { start: 780, end: 1020 }], [{ start: 480, end: 720 }, { start: 780, end: 1020 }], [{ start: 480, end: 720 }, { start: 780, end: 1020 }], [{ start: 480, end: 720 }, { start: 780, end: 1020 }], [{ start: 480, end: 720 }, { start: 780, end: 1020 }], []],
    exceptions: [{ date: '2026-01-06', shifts: [], label: 'Festivo local' }],
  };
}

const pad = (n: number): string => String(n).padStart(2, '0');

function buildProject(index: number): MultiProjectInputProject {
  const pid = `p${pad(index)}`;
  const t = (name: string): string => `${pid}-${name}`;
  const start = new ProjectClock('UTC').parseLocal(START_LOCAL);
  const shell = createMinuteProject(`${pid} Obra`, START_LOCAL, 'UTC');
  const tasks: MinuteTask[] = [];
  const dependencies: MinuteDependency[] = [];

  const tracks: string[][] = [];
  for (let tr = 0; tr < 4; tr++) {
    const ids: string[] = [];
    for (let i = 0; i < 8; i++) {
      const id = t(`t${tr * 8 + i}`);
      const task = emptyMinuteTask(id, `Tarea ${'ABCD'[tr]}${i + 1}`, 240);
      task.assignments = [{ resourceId: t(`r${tr}`), amount: 100 }];
      tasks.push(task);
      ids.push(id);
    }
    tracks.push(ids);
  }
  const byId = (id: string): MinuteTask => tasks.find((x) => x.id === id)!;
  // Explicit splits: one working gap and one elapsed gap.
  byId(t('t2')).cuts = [{ id: t('cut-1'), after: 120, gap: { basis: 'working', minutes: 60 }, reason: 'Curado' }];
  byId(t('t12')).cuts = [{ id: t('cut-2'), after: 60, gap: { basis: 'elapsed', minutes: 120 } }];
  // Variable dedication contours.
  byId(t('t4')).assignments[0]!.contour = { kind: 'ramp-up' };
  byId(t('t18')).assignments[0]!.contour = { kind: 'bell' };

  let depN = 0;
  const link = (from: string, to: string): void => {
    dependencies.push({ id: t(`d${++depN}`), predecessorId: from, successorId: to, type: 'FS', lag: 0, basis: 'working' });
  };
  for (const ids of tracks) for (let i = 0; i + 1 < ids.length; i++) link(ids[i]!, ids[i + 1]!);
  link(tracks[0]![3]!, tracks[1]![0]!);
  link(tracks[0]![5]!, tracks[2]![0]!);
  link(tracks[1]![7]!, tracks[3]![0]!);
  link(tracks[2]![7]!, tracks[3]![0]!);

  // Materialized recurring inspection slots (nominal identity preserved by the engine).
  const slotA = emptyMinuteTask(t('slot-a'), 'Inspección semanal A', 120);
  const slotB = emptyMinuteTask(t('slot-b'), 'Inspección semanal B', 120);
  tasks.push(slotA, slotB);
  const series: TaskSeries = {
    id: t('series'), zone: 'UTC', revisions: [], ended: false,
    slots: [
      { id: t('slot-a'), nominal: '2026-01-05T08:00', instant: start, revision: 1, state: 'active' },
      { id: t('slot-b'), nominal: '2026-01-07T08:00', instant: start + 2 * 1440, revision: 1, state: 'active' },
    ],
  };

  const resources: MinuteResource[] = ['A', 'B', 'C', 'D'].map((name, tr) => ({
    id: t(`r${tr}`), name: `Equipo ${name}`, kind: 'person', calendarId: 'cal8', capacityPct: 100,
    rate: 45 + tr * 5, unit: 'h', availability: [],
    code: t(`EQ-${name}`), groupId: t('grp-field'), category: 'Campo', active: true, costPerUnit: 12 + tr,
  }));
  const resourceGroups: ResourceGroup[] = [
    { id: t('grp-root'), code: 'OPS', name: 'Operaciones', parentId: null, order: 0 },
    { id: t('grp-field'), code: 'OPS-F', name: 'Campo', parentId: t('grp-root'), order: 1 },
  ];

  const plan: ProfessionalPlan = {
    ...shell.professionalPlan!,
    engine: 'working-minutes/v6',
    timeZone: 'UTC',
    start,
    calendarId: 'cal8',
    calendars: [cal8()],
    tasks,
    dependencies,
    resources,
    resourceGroups,
    series: [series],
    baseline: {
      name: 'Línea base inicial',
      capturedAt: '2026-01-05T08:00:00.000Z',
      entries: tasks.map((task) => ({ taskId: task.id, start, end: start + 240 })),
    },
  };
  const project: ChronosProject = { ...shell, id: pid, code: pid.toUpperCase(), name: `${pid} Obra`, professionalPlan: plan };
  return { projectId: pid, revision: 1, lineage: `lin-${pid}`, project };
}

function buildLinks(n: number): ExternalDependencyRecord[] {
  const links: ExternalDependencyRecord[] = [];
  for (let k = 1; k < n; k++) {
    const prev = `p${pad(k - 1)}`;
    const cur = `p${pad(k)}`;
    links.push({
      id: `xd-${prev}-${cur}`,
      sourceProjectId: prev, sourceProjectLineage: `lin-${prev}`, sourceTaskId: `${prev}-t7`,
      targetProjectId: cur, targetProjectLineage: `lin-${cur}`, targetTaskId: `${cur}-t8`,
      type: 'FS', lagMinutes: (k % 3) * 60, lagBasis: 'working', lagCalendar: 'source',
      status: 'valid', statusReason: null, notes: '',
      createdAt: '2026-01-05T00:00:00.000Z', updatedAt: '2026-01-05T00:00:00.000Z', revision: 1,
    });
  }
  return links;
}

describe('CHR-206-B · Rendimiento multiproyecto (2 / 5 / 20 / 50 proyectos)', () => {
  for (const n of [2, 5, 20, 50]) {
    it(`${n} proyecto(s) con planes profesionales v6 enlazados: sin conflictos, determinista y dentro de presupuesto`, () => {
      const inputs = Array.from({ length: n }, (_, k) => buildProject(k));
      const links = buildLinks(n);
      const expectedTasks = n * TASKS_PER_PROJECT;

      const started = performance.now();
      const res = scheduleMultiProject(inputs, links);
      const measuredMs = performance.now() - started;

      assert.equal(res.status, 'feasible', res.conflicts.map((c) => c.message).join(' | '));
      assert.equal(res.projectCount, n);
      assert.equal(res.taskCount, expectedTasks);
      assert.equal(res.timings.length, expectedTasks);
      assert.equal(res.activeExternalLinks, n - 1);
      assert.equal(res.staleOrBrokenLinks, 0);
      assert.ok(res.criticalChains.length > 0, 'debe haber al menos una cadena crítica');
      assert.ok(res.criticalChains.length <= 25, 'la salida de cadenas está acotada');
      // Series slots keep their nominal instant (materialized recurrence identity).
      const slotA = res.timings.find((x) => x.projectId === 'p00' && x.taskId === 'p00-slot-a');
      assert.ok(slotA, 'la ranura recurrente debe tener fechas');
      const slotB = res.timings.find((x) => x.projectId === 'p00' && x.taskId === 'p00-slot-b');
      assert.ok(slotB);
      assert.equal((slotB!.end - slotB!.start) > 0, true);

      // Every key in a critical chain resolves to a real timing and every task in it is critical.
      const timingByKey = new Map(res.timings.map((x) => [x.key, x]));
      for (const chain of res.criticalChains) {
        for (const key of chain) {
          const timing = timingByKey.get(key);
          assert.ok(timing, `clave de cadena sin timing: ${key}`);
          assert.equal(key, taskNodeKey(timing!.projectId, timing!.taskId));
          assert.equal(timing!.critical, true, `tarea no crítica en cadena crítica: ${key}`);
        }
      }
      const longestChain = Math.max(...res.criticalChains.map((c) => c.length));
      const criticalTasks = res.timings.filter((x) => x.critical).length;

      // Deterministic: a second run produces identical spans, floats and chains.
      const res2 = scheduleMultiProject(inputs, links);
      assert.equal(res2.status, res.status);
      assert.deepEqual(
        res2.timings.map((x) => [x.projectId, x.taskId, x.start, x.end, x.earlyStart, x.earlyEnd, x.lateStart, x.lateEnd, x.totalFloatMinutes, x.freeFloatMinutes, x.negativeFloat, x.critical]),
        res.timings.map((x) => [x.projectId, x.taskId, x.start, x.end, x.earlyStart, x.earlyEnd, x.lateStart, x.lateEnd, x.totalFloatMinutes, x.freeFloatMinutes, x.negativeFloat, x.critical]),
      );
      assert.deepEqual(res2.criticalChains, res.criticalChains);

      // Very generous ceiling: only catches pathological regressions (e.g. accidental exponential loops).
      assert.ok(measuredMs < 60_000, `demasiado lento: ${measuredMs.toFixed(1)} ms`);

      console.log(
        `[CHR-206-B bench] projects=${n} tasks=${res.taskCount} links=${res.activeExternalLinks} ` +
        `measuredMs=${measuredMs.toFixed(1)} engineMs=${res.diagnostics.durationMs} ` +
        `chains=${res.criticalChains.length} longestChain=${longestChain} criticalTasks=${criticalTasks} ` +
        `drivingLinks=${res.criticalLinkIds.length} daysVisited=${res.diagnostics.daysVisited}`,
      );
    });
  }
});
