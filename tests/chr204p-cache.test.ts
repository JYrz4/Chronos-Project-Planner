import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { classifyPlanDelta, refreshScheduleTitles } from '../engine/professional-cache.js';
import { createMinuteProject } from '../engine/professional-conversion.js';
import { scheduleProfessional } from '../engine/professional-scheduler.js';
import { emptyMinuteTask } from '../engine/professional-types.js';

describe('CHR-204-P · Block A: invalidación selectiva y reutilización segura', () => {
  function base() {
    const proj = createMinuteProject('Cache', '2026-11-02T08:00', 'Europe/Madrid');
    const plan = proj.professionalPlan!;
    plan.resources = [{ id: 'r1', name: 'Ana', kind: 'person', calendarId: null, capacityPct: 100, rate: 50, unit: '', availability: [] }];
    plan.tasks = [
      { ...emptyMinuteTask('t1', 'Diseño inicial', 480), code: 'A1', owner: 'Ana' },
      { ...emptyMinuteTask('t2', 'Ejecución', 480), code: 'A2', owner: 'Ana' },
    ];
    plan.dependencies = [{ id: 'd1', predecessorId: 't1', successorId: 't2', type: 'FS', lag: 0, basis: 'working' }];
    return plan;
  }

  it('cambios puramente textuales (title/owner/notes/code/priority) y baseline no invalidan schedule ni load', () => {
    const p1 = base();
    const s1 = scheduleProfessional(p1);
    const p2 = {
      ...p1,
      tasks: p1.tasks.map((t, i) => (i === 0 ? { ...t, title: 'Diseño revisado', owner: 'Luis', notes: 'OK', code: 'A1R', priority: 90 } : t)),
    };
    const diff = classifyPlanDelta(p1, p2);
    assert.equal(diff.temporal, false);
    assert.equal(diff.resources, false);
    assert.equal(diff.changedMetadata, true);
    assert.deepEqual(diff.changedTitles.get('t1'), { oldTitle: 'Diseño inicial', newTitle: 'Diseño revisado' });

    const s2 = refreshScheduleTitles(p2, s1, diff.changedTitles);
    assert.ok(s2.byTask.get('t2')!.reasons.some((r) => r.includes('Diseño revisado')));
    assert.equal(s2.byTask.get('t2')!.start, s1.byTask.get('t2')!.start);
    assert.equal(s2.byTask.get('t2')!.end, s1.byTask.get('t2')!.end);

    // Baseline-only change
    const p3 = {
      ...p1,
      baseline: { name: 'LB', capturedAt: '2026-11-02T08:00:00Z', entries: [{ taskId: 't1', start: s1.start, end: s1.start + 480 }] },
    };
    const d3 = classifyPlanDelta(p1, p3);
    assert.equal(d3.temporal, false);
    assert.equal(d3.resources, false);
    assert.equal(d3.baselineOnly, true);
  });

  it('cambios temporales, jerárquicos, de dirección, calendario, recursos o campos desconocidos invalidan siempre', () => {
    const p1 = base();
    const cases = [
      { ...p1, tasks: p1.tasks.map((t, i) => (i === 0 ? { ...t, duration: 240 } : t)) },
      { ...p1, tasks: p1.tasks.map((t, i) => (i === 1 ? { ...t, parentId: 't1' } : t)) },
      { ...p1, tasks: [...p1.tasks].reverse() },
      { ...p1, dependencies: [] },
      { ...p1, resources: [...p1.resources, { id: 'r2', name: 'Luis', kind: 'person' as const, calendarId: null, capacityPct: 100, rate: 50, unit: '', availability: [] }] },
      { ...p1, calendars: p1.calendars.map((c) => ({ ...c, exceptions: [{ date: '2026-11-04', shifts: [], label: 'Festivo' }] })) },
      { ...p1, engine: 'working-minutes/v2' as const, backward: { finishBy: p1.start + 2000, useStart: true } },
      { ...p1, start: p1.start + 60 },
      { ...p1, timeZone: 'UTC' },
      // Unknown future field (e.g. CHR-204-B recurrence or CHR-204-C split pauses) MUST conservatively invalidate!
      { ...p1, tasks: p1.tasks.map((t, i) => (i === 0 ? ({ ...t, pauses: [{ after: 60, len: 30 }] } as typeof t) : t)) },
    ];
    for (const next of cases) {
      const d = classifyPlanDelta(p1, next);
      assert.equal(d.temporal, true);
      assert.equal(d.resources, true);
    }
    // Identical calendar clone (same contents) still returns false safely
    const sameCal = { ...p1, calendars: structuredClone(p1.calendars) };
    // Actually calendars changed reference AND content above; test exact equal clone:
    assert.equal(classifyPlanDelta(p1, sameCal).temporal, false);
  });
});
