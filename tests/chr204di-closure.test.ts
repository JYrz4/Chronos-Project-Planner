import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { calculatePlanCosts, captureEconomicBaseline, plannedAt } from '../engine/management-economics.js';
import { previewRemaining } from '../engine/management-planning.js';
import { newManagement } from '../engine/management-types.js';
import { createMinuteProject } from '../engine/professional-conversion.js';
import { previewSeries } from '../engine/professional-recurrence.js';
import { scheduleProfessional } from '../engine/professional-scheduler.js';
import { splitTaskCommand } from '../engine/professional-split-commands.js';
import { splitSummary } from '../engine/professional-splits.js';
import { createTemporalEditContext, evaluateTemporalIntent } from '../engine/professional-temporal-edit.js';
import { emptyMinuteTask, newProfessionalPlan } from '../engine/professional-types.js';
import { registerTrustedPlan, validateProjectPayload } from '../engine/validation.js';

const D0 = Date.UTC(2026, 0, 5, 0, 0) / 60000;
const at = (dayOff: number, h: number, m = 0) => D0 + dayOff * 1440 + h * 60 + m;

describe('CHR-204-DI — Cierre adversarial del motor temporal', () => {
  it('DI-01: deepFreeze desciende aunque el objeto exterior o un corte estén congelados superficialmente', () => {
    const p = newProfessionalPlan('UTC', at(0, 8));
    const sharedGap = { basis: 'elapsed' as const, minutes: 60 };
    const preFrozenCut = Object.freeze({ id: 'c1', after: 60, gap: sharedGap });
    p.engine = 'working-minutes/v4';
    p.tasks = [{ ...emptyMinuteTask('t1', 'PreFrozen', 180), cuts: [preFrozenCut] }];
    Object.freeze(p.tasks);

    registerTrustedPlan(p);
    assert.throws(() => {
      (p.tasks[0]!.cuts![0]!.gap as { minutes: number }).minutes = -999;
    }, TypeError);
    assert.throws(() => {
      (p.tasks[0] as { duration: number }).duration = -10;
    }, TypeError);

    // Second call skips already deep-frozen DAG safely in O(1)
    registerTrustedPlan(p);
    const proj = createMinuteProject('PF', '2026-01-05T08:00', 'UTC');
    proj.professionalPlan = p;
    assert.equal(validateProjectPayload(proj, { trustedPlan: p }).ok, true);
  });

  it('DI-02: evaluateTemporalIntent preview coincide exactamente con modo exact en tareas divididas', () => {
    const p = newProfessionalPlan('UTC', at(0, 8));
    p.engine = 'working-minutes/v4';
    p.tasks = [{
      ...emptyMinuteTask('t1', 'Split Drag', 180),
      cuts: [{ id: 'c1', after: 60, gap: { basis: 'elapsed', minutes: 120 }, reason: 'Secado' }],
    }];
    const sched = scheduleProfessional(p);
    const ctx = createTemporalEditContext(p, sched);
    const prevMove = evaluateTemporalIntent(ctx, { kind: 'move', taskId: 't1', deltaMinutes: 60, snapMinutes: 15 }, { mode: 'preview' });
    const exactMove = evaluateTemporalIntent(ctx, { kind: 'move', taskId: 't1', deltaMinutes: 60, snapMinutes: 15 }, { mode: 'exact' });
    assert.equal(prevMove.ok, true);
    assert.equal(exactMove.ok, true);
    assert.equal(prevMove.feasible?.start, exactMove.feasible?.start);
    assert.equal(prevMove.feasible?.end, exactMove.feasible?.end);

    // Shrinking duration past cut is rejected already in preview mode (-300 min -> 09:00, reqDur 60 <= cut.after 60)
    const prevShrink = evaluateTemporalIntent(ctx, { kind: 'change-finish', taskId: 't1', deltaMinutes: -300, snapMinutes: 15 }, { mode: 'preview' });
    assert.equal(prevShrink.ok, false);
    assert.match(prevShrink.blockedReason ?? '', /pausa/);
  });

  it('DI-03: previewRemaining no rompe tareas divididas en curso ni terminadas y avisa explícitamente', () => {
    const p = newProfessionalPlan('UTC', at(0, 8));
    p.engine = 'working-minutes/v4';
    p.tasks = [
      { ...emptyMinuteTask('t1', 'En curso dividida', 180), cuts: [{ id: 'c1', after: 120, gap: { basis: 'elapsed', minutes: 60 } }] },
      { ...emptyMinuteTask('t2', 'Terminada dividida', 120), cuts: [{ id: 'c2', after: 60, gap: { basis: 'elapsed', minutes: 30 } }] },
    ];
    const m = newManagement(at(0, 11), 'EUR');
    m.execution = [
      { id: 'ex1', taskId: 't1', at: at(0, 11), recordedAt: '2026-01-05T11:00:00.000Z', replaces: null, source: 'Parte', kind: 'progress', state: 'active', physical: 5000, actualStart: at(0, 8), actualFinish: null },
      { id: 'ex2', taskId: 't1', at: at(0, 11), recordedAt: '2026-01-05T11:00:00.000Z', replaces: null, source: 'Parte', kind: 'remaining', duration: 60, work: null },
      { id: 'ex3', taskId: 't2', at: at(0, 11), recordedAt: '2026-01-05T11:00:00.000Z', replaces: null, source: 'Parte', kind: 'progress', state: 'done', physical: 10000, actualStart: at(0, 8), actualFinish: at(0, 10) },
    ];
    const res = previewRemaining(p, m, '2026-01-05T11:00:00.000Z');
    assert.ok(res.forecast !== null);
    assert.ok(res.issues.some((i) => i.includes('tramo pendiente')));
  });

  it('escenario combinado: inversa + recurrencia + división + cierre 30 días + tarifas + PV plano', () => {
    const base = newProfessionalPlan('UTC', at(0, 8));
    for (let d = 7; d < 37; d++) {
      const iso = new Date((D0 + d * 1440) * 60000).toISOString().slice(0, 10);
      base.calendars[0]!.exceptions.push({ date: iso, shifts: [], label: `Cierre ${iso}` });
    }
    base.engine = 'working-minutes/v2';
    base.backward = { finishBy: at(45, 17), useStart: false };
    base.resources = [
      { id: 'r1', name: 'Consultora', kind: 'person', calendarId: null, capacityPct: 100, rate: 20, unit: '', availability: [] },
      { id: 'm1', name: 'Kit', kind: 'material', calendarId: null, capacityPct: null, rate: 10, unit: 'ud', availability: [] },
    ];
    const rec = previewSeries(base, {
      scope: 'create',
      template: { title: 'Inspección', duration: 180, owner: 'Ana', assignments: [{ resourceId: 'r1', amount: 100 }, { resourceId: 'm1', amount: 1 }], basis: 'working', calendarId: null },
      rule: { start: '2026-01-05T09:00', frequency: 'daily', interval: 1, weekdays: [], ordinal: null, day: 5, count: 2, until: null, add: [], exclude: [], fold: 'earlier', policy: 'next' },
      reset: false,
    });
    assert.equal(rec.errors.length, 0);
    const occ0 = rec.series.slots[0]!;
    const s1 = splitTaskCommand(rec.plan, occ0.id, { after: 60, gap: { basis: 'elapsed', minutes: 60 } });
    assert.equal(s1.ok, true);
    const s2 = splitTaskCommand(s1.plan, occ0.id, { after: 120, gap: { basis: 'working', minutes: 60 } });
    assert.equal(s2.ok, true);
    assert.equal(s2.plan.engine, 'working-minutes/v4');
    const sched = scheduleProfessional(s2.plan);
    assert.equal(sched.valid, true);
    const tOcc0 = sched.byTask.get(occ0.id)!;
    assert.deepEqual(tOcc0.segments, [
      { start: at(0, 9), end: at(0, 10) },
      { start: at(0, 11), end: at(0, 12) },
      { start: at(0, 14), end: at(0, 15) },
    ]);
    assert.equal(splitSummary(tOcc0).nonWorkingInsidePausesMinutes, 60);

    const mgmt = newManagement(at(0, 10, 30), 'EUR');
    mgmt.rates = [
      { resourceId: 'r1', from: at(0, 0), amount: 2000, source: 'R1' },
      { resourceId: 'r1', from: at(0, 11), amount: 3000, source: 'R2' },
      { resourceId: 'm1', from: at(0, 0), amount: 1000, source: 'M1' },
    ];
    mgmt.budgets = [{ taskId: occ0.id, fixed: 500, total: 9000, source: 'B1' }];
    assert.equal(calculatePlanCosts(s2.plan, mgmt, sched).find((c) => c.taskId === occ0.id)!.plannedCost, 9500);
    const bl = captureEconomicBaseline(s2.plan, mgmt, sched, 'eb', 'Base', '2026-01-05T08:00:00.000Z');
    const entry = bl.entries.find((e) => e.taskId === occ0.id)!;
    assert.equal(plannedAt(entry, at(0, 10, 30)), 3000);
    assert.equal(plannedAt(entry, at(0, 13, 30)), 6000);
  });
});
