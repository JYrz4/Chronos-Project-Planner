import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { computeTaskPert } from '../engine/pert.js';
import { rescheduleTask, scheduleProject } from '../engine/scheduler.js';
import type { ChronosProject, TaskItem } from '../engine/types.js';

function task(
  id: string,
  durationDays: number,
  extra: Partial<TaskItem> = {},
): TaskItem {
  return {
    id,
    code: id.toUpperCase(),
    title: `Tarea ${id}`,
    phaseId: 'ph-1',
    parentId: null,
    durationDays,
    effortHours: durationDays * 8,
    progress: 0,
    status: 'not-started',
    priority: 'medium',
    isMilestone: false,
    constraintStartDate: null,
    deadlineDate: null,
    ownerName: 'Ana',
    tags: [],
    notes: '',
    order: 1,
    pert: null,
    academicType: 'general',
    subjectId: null,
    kanbanColumn: 'todo',
    responsibilityRole: 'R',
    ...extra,
  };
}

function baseProject(tasks: TaskItem[], deps: ChronosProject['dependencies']): ChronosProject {
  return {
    id: 'p-cpm',
    name: 'Reproducible CPM/PERT',
    code: 'CPM-1',
    category: 'professional',
    objective: 'Test',
    description: '',
    status: 'active',
    startDate: '2026-11-02', // Monday
    calendar: { workingDays: [1, 2, 3, 4, 5], holidays: [], hoursPerDay: 8 },
    phases: [{ id: 'ph-1', name: 'Fase 1', order: 1, colorTag: '#162436' }],
    subjects: [],
    tasks,
    dependencies: deps,
    resources: [],
    assignments: [],
    baselines: [],
    activeBaselineId: null,
    changeLog: [],
    createdAt: '2026-11-01T00:00:00Z',
    updatedAt: '2026-11-01T00:00:00Z',
  };
}

describe('CPM and PERT deterministic planning engine', () => {
  it('computes exact CPM ES/EF/LS/LF, floats, and critical path across FS, SS, FF, SF with lag/lead', () => {
    /**
     * Reproducible network example:
     * A (4d) -> FS(0) -> B (6d) -> FS(0) -> D (3d) : critical path = 4 + 6 + 3 = 13 working days
     * A (4d) -> SS(+1) -> C (5d) -> FF(+2) -> D (3d)
     *   C: ES = 0 + 1 = 1, EF = 6.
     *   D via B: ES_D >= 10; via C FF+2: ES_D >= 6 + 2 - 3 = 5. So ES_D = 10, EF_D = 13.
     *   Backward from 13: D(LS=10,LF=13), B(LS=4,LF=10), C(LF <= 13 - 2 = 11, LS=6, TF=5), A(LF=min(4, 6-1+4)=4, LS=0).
     *   Critical path: A, B, D (TF=0); C has TF=5 and FF = min(13-2-6) = 5.
     */
    const proj = baseProject(
      [task('A', 4), task('B', 6), task('C', 5), task('D', 3)],
      [
        { id: 'd1', predecessorId: 'A', successorId: 'B', type: 'FS', lagDays: 0 },
        { id: 'd2', predecessorId: 'B', successorId: 'D', type: 'FS', lagDays: 0 },
        { id: 'd3', predecessorId: 'A', successorId: 'C', type: 'SS', lagDays: 1 },
        { id: 'd4', predecessorId: 'C', successorId: 'D', type: 'FF', lagDays: 2 },
      ],
    );

    const res = scheduleProject(proj);
    assert.equal(res.totalWorkingDays, 13);
    assert.deepEqual(res.criticalTaskIds, ['A', 'B', 'D']);

    assert.equal(res.scheduledById['C']!.earlyStartWork, 1);
    assert.equal(res.scheduledById['C']!.earlyFinishWork, 6);
    assert.equal(res.scheduledById['C']!.totalFloatDays, 5);
    assert.equal(res.scheduledById['C']!.freeFloatDays, 5);
    assert.equal(res.scheduledById['C']!.isCritical, false);

    // Verify SF dependency: E (2d) SF(+4) -> F (3d) => ES_F >= ES_E + 4 - 3 = 1
    const sfProj = baseProject(
      [task('E', 2), task('F', 3)],
      [{ id: 'dsf', predecessorId: 'E', successorId: 'F', type: 'SF', lagDays: 4 }],
    );
    const sfRes = scheduleProject(sfProj);
    assert.equal(sfRes.scheduledById['F']!.earlyStartWork, 1);
    assert.equal(sfRes.scheduledById['F']!.earlyFinishWork, 4);
  });

  it('computes PERT expected duration, variance, stdDev, and critical path intervals', () => {
    // O=2, M=5, P=14 => Te = (2 + 20 + 14)/6 = 6.000, stdDev = (14-2)/6 = 2.000, var = 4.000
    const m = computeTaskPert({ optimisticDays: 2, likelyDays: 5, pessimisticDays: 14 });
    assert.equal(m.expectedDays, 6);
    assert.equal(m.stdDev, 2);
    assert.equal(m.variance, 4);
    assert.equal(m.effectiveDurationDays, 6);

    const proj = baseProject(
      [
        task('P1', 1, { pert: { optimisticDays: 2, likelyDays: 5, pessimisticDays: 14 } }), // Te=6, var=4
        task('P2', 1, { pert: { optimisticDays: 1, likelyDays: 4, pessimisticDays: 7 } }), // Te=4, var=1
      ],
      [{ id: 'dp', predecessorId: 'P1', successorId: 'P2', type: 'FS', lagDays: 0 }],
    );
    const res = scheduleProject(proj);
    assert.equal(res.totalWorkingDays, 10);
    assert.equal(res.pertSummary.criticalMeanDays, 10);
    assert.equal(res.pertSummary.criticalVariance, 5);
    assert.ok(Math.abs((res.pertSummary.criticalStdDev)! - (Math.sqrt(5))) < 0.5 * 10 ** -2);
  });

  it('performs hierarchical WBS rollup and controlled rescheduling', () => {
    const proj = baseProject(
      [
        task('SUM', 1, { progress: 0 }),
        task('S1', 3, { parentId: 'SUM', progress: 100 }),
        task('S2', 5, { parentId: 'SUM', progress: 20 }),
      ],
      [{ id: 'd1', predecessorId: 'S1', successorId: 'S2', type: 'FS', lagDays: 0 }],
    );

    const res = scheduleProject(proj);
    const sum = res.scheduledById['SUM']!;
    assert.equal(sum.isSummary, true);
    assert.equal(sum.durationDays, 8);
    assert.equal(sum.progress, Math.round((100 * 3 + 20 * 5) / 8));

    const moved = rescheduleTask(proj, 'S1', { newStartDate: '2026-11-04' });
    assert.ok((moved.shiftedTaskIds).includes('S1'));
    assert.ok((moved.shiftedTaskIds).includes('S2'));
    assert.ok((moved.shiftedTaskIds).includes('SUM'));
  });
});
