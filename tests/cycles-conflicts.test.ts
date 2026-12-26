import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { findCycles, topologicalSort } from '../engine/graph.js';
import { scheduleProject } from '../engine/scheduler.js';
import type { ChronosProject } from '../engine/types.js';

describe('cycles and schedule conflicts detection', () => {
  it('detects 2-node, 3-node, and self cycles cleanly', () => {
    const topo = topologicalSort(
      ['A', 'B', 'C', 'D'],
      [
        { id: '1', predecessorId: 'A', successorId: 'B', type: 'FS', lagDays: 0 },
        { id: '2', predecessorId: 'B', successorId: 'C', type: 'FS', lagDays: 0 },
        { id: '3', predecessorId: 'C', successorId: 'A', type: 'FS', lagDays: 0 },
      ],
    );
    assert.equal(topo.hasCycles, true);
    assert.ok((topo.cycles.length)! >= 1);
    assert.equal(findCycles(['X', 'Y'], [
      { id: 'e1', predecessorId: 'X', successorId: 'Y', type: 'FS', lagDays: 0 },
      { id: 'e2', predecessorId: 'Y', successorId: 'X', type: 'FS', lagDays: 0 },
    ]).length, 1);
  });

  it('flags deadline-missed, before-project-start lead, and self-cycle conflicts in scheduler', () => {
    const proj: ChronosProject = {
      id: 'p-conf',
      name: 'Conflicts',
      code: 'CNF',
      category: 'professional',
      objective: '',
      description: '',
      status: 'active',
      startDate: '2026-11-02',
      calendar: { workingDays: [1, 2, 3, 4, 5], holidays: [], hoursPerDay: 8 },
      phases: [{ id: 'ph', name: 'P1', order: 1, colorTag: '#162436' }],
      subjects: [],
      tasks: [
        {
          id: 'T1',
          code: 'T1',
          title: 'Larga con deadline imposible',
          phaseId: 'ph',
          parentId: null,
          durationDays: 10,
          effortHours: 80,
          progress: 0,
          status: 'not-started',
          priority: 'high',
          isMilestone: false,
          constraintStartDate: null,
          deadlineDate: '2026-11-05',
          ownerName: 'Ana',
          tags: [],
          notes: '',
          order: 1,
          pert: null,
          academicType: 'general',
          subjectId: null,
          kanbanColumn: 'todo',
          responsibilityRole: 'R',
        },
        {
          id: 'T2',
          code: 'T2',
          title: 'Adelanto negativo extremo',
          phaseId: 'ph',
          parentId: null,
          durationDays: 2,
          effortHours: 16,
          progress: 0,
          status: 'not-started',
          priority: 'low',
          isMilestone: false,
          constraintStartDate: null,
          deadlineDate: null,
          ownerName: 'Ana',
          tags: [],
          notes: '',
          order: 2,
          pert: null,
          academicType: 'general',
          subjectId: null,
          kanbanColumn: 'todo',
          responsibilityRole: 'R',
        },
      ],
      dependencies: [
        { id: 'd-lead', predecessorId: 'T1', successorId: 'T2', type: 'SS', lagDays: -4 },
        { id: 'd-self', predecessorId: 'T1', successorId: 'T1', type: 'FS', lagDays: 0 },
      ],
      resources: [],
      assignments: [],
      baselines: [],
      activeBaselineId: null,
      changeLog: [],
      createdAt: '2026-11-01T00:00:00Z',
      updatedAt: '2026-11-01T00:00:00Z',
    };

    const res = scheduleProject(proj);
    const kinds = new Set(res.conflicts.map((c) => c.kind));
    assert.equal(kinds.has('deadline-missed'), true);
    assert.equal(kinds.has('before-project-start'), true);
    assert.equal(kinds.has('cycle'), true);
  });
});
