import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createMinuteProject } from '../engine/professional-conversion.js';
import { directionCommand, deleteTasksCommand } from '../engine/professional-commands.js';
import { classifyPlanDelta } from '../engine/professional-cache.js';
import { applyPlanPatch, createPlanPatch } from '../engine/professional-history-stack.js';
import { emptyMinuteTask, engineForPlan, type MinuteResource, type ProfessionalPlan } from '../engine/professional-types.js';
import { addResourceGroup, deleteResourceGroup, moveResourceToGroup, qualifiedResourceRef, updateResourceGroup } from '../engine/resource-rbs.js';
import { computeAllGroupAggregations, computeRbsGroupHistogram, computeResourceHistogram } from '../engine/resource-analytics.js';
import { scheduleProfessional } from '../engine/professional-scheduler.js';
import { validateProfessionalPlan } from '../engine/professional-validation.js';
import { compareLevelingAlternatives } from '../engine/professional-leveling.js';
import { ProjectClock } from '../engine/professional-calendar.js';

function makeRes(id: string, name: string, overrides: Partial<MinuteResource> = {}): MinuteResource {
  return {
    id,
    name,
    kind: 'person',
    calendarId: null,
    capacityPct: 100,
    unit: 'h',
    rate: 50,
    availability: [],
    ...overrides,
  };
}

function makeV6Plan(): ProfessionalPlan {
  const proj = createMinuteProject('Plan v6 consolidación', '2026-03-27T08:00', 'Europe/Madrid');
  let plan = proj.professionalPlan!;
  plan.resources = [
    makeRes('r1', 'Ana', { code: 'ENG-01', scope: 'shared-candidate', projectId: proj.id }),
    makeRes('r2', 'Luis', { code: 'ENG-02', scope: 'local', projectId: proj.id }),
    makeRes('m1', 'Acero', { kind: 'material', unit: 'kg', rate: 10, capacityPct: null }),
  ];
  plan.tasks = [
    { ...emptyMinuteTask('t1', 'Diseño', 480), assignments: [{ resourceId: 'r1', amount: 100 }, { resourceId: 'm1', amount: 50 }] },
    { ...emptyMinuteTask('t2', 'Pruebas', 480), assignments: [{ resourceId: 'r1', amount: 100 }] },
    { ...emptyMinuteTask('t3', 'Soporte', 240), assignments: [{ resourceId: 'r3', amount: 50 }] },
  ];
  plan.resources.push(makeRes('r3', 'Marta', { code: 'ENG-03', scope: 'local', projectId: proj.id }));
  plan = addResourceGroup(plan, { id: 'g-root', name: 'Operaciones', parentId: null });
  plan = addResourceGroup(plan, { id: 'g-sub', name: 'Ingeniería', parentId: 'g-root' });
  plan = moveResourceToGroup(plan, 'r1', 'g-sub');
  plan = moveResourceToGroup(plan, 'r2', 'g-root');
  plan = moveResourceToGroup(plan, 'm1', 'g-sub');
  plan.engine = engineForPlan(plan);
  return plan;
}

describe('CHR-205-I · Consolidación v6, RBS, DST, cachés y nivelación', () => {
  it('directionCommand y deleteTasksCommand preservan working-minutes/v6 y resourceGroups', () => {
    const plan = makeV6Plan();
    assert.equal(plan.engine, 'working-minutes/v6');

    const clock = new ProjectClock('Europe/Madrid');
    const finishBy = clock.parseLocal('2026-04-06T17:00');
    const backRes = directionCommand(plan, { finishBy, useStart: false }, plan.start, true);
    assert.equal(backRes.ok, true, backRes.ok ? '' : backRes.error);
    assert.equal(backRes.plan.engine, 'working-minutes/v6');
    assert.equal(backRes.plan.resourceGroups?.length, 2);
    assert.equal('error' in validateProfessionalPlan(backRes.plan), false);

    const delRes = deleteTasksCommand(backRes.plan, ['t3']);
    assert.equal(delRes.ok, true, delRes.ok ? '' : delRes.error);
    assert.equal(delRes.plan.engine, 'working-minutes/v6');
    assert.equal(delRes.plan.resourceGroups?.length, 2);
    assert.equal('error' in validateProfessionalPlan(delRes.plan), false);
  });

  it('PlanPatch guarda y revierte resourceGroups en undo/redo sin dejar huérfanos', () => {
    const p0 = makeV6Plan();
    const p1 = addResourceGroup(p0, { id: 'g-qa', name: 'Calidad', parentId: 'g-root' });
    const p2 = updateResourceGroup(p1, 'g-qa', { name: 'Aseguramiento QA' });
    const patch = createPlanPatch(p0, p2, 'Alta y renombrado RBS');
    assert.ok(patch.resourceGroups, 'PlanPatch must track resourceGroups');

    const undone = applyPlanPatch(p2, patch, 'undo');
    assert.equal(undone.resourceGroups?.length, 2);
    assert.equal(undone.resourceGroups?.some((g) => g.id === 'g-qa'), false);

    const redone = applyPlanPatch(undone, patch, 'redo');
    assert.equal(redone.resourceGroups?.length, 3);
    assert.equal(redone.resourceGroups?.find((g) => g.id === 'g-qa')?.name, 'Aseguramiento QA');

    const removed = deleteResourceGroup(redone, 'g-sub', 'reparent');
    assert.equal(removed.resources.find((r) => r.id === 'r1')?.groupId, 'g-root');
    assert.equal(removed.resources.find((r) => r.id === 'r1')?.id, 'r1');
    assert.equal(qualifiedResourceRef(removed.resources.find((r) => r.id === 'r1')!, 'fallback'), `shared-candidate:${p0.resources[0]!.projectId}:r1`);
  });

  it('classifyPlanDelta no invalida schedule temporal si solo cambia resourceGroups', () => {
    const p0 = makeV6Plan();
    const p1 = updateResourceGroup(p0, 'g-sub', { name: 'Ingeniería Core' });
    const delta = classifyPlanDelta(p0, p1);
    assert.equal(delta.temporal, false);
    assert.equal(delta.resources, true);
    assert.equal(delta.baselineOnly, false);
    assert.equal(delta.changedMetadata, true);
  });

  it('conserva las magnitudes integrables entre escalas hour/day/week/month incluyendo cambio DST (Europe/Madrid)', () => {
    const plan = makeV6Plan();
    const clock = new ProjectClock('Europe/Madrid');
    // Weekend spanning spring DST transition (2026-03-29: 23h civil day in Europe/Madrid)
    const start = clock.parseLocal('2026-03-27T08:00');
    const end = clock.parseLocal('2026-03-31T20:00');
    const sched = scheduleProfessional(plan);

    const scales = ['hour', 'day', 'week', 'month'] as const;
    const totals = scales.map((scale) =>
      computeResourceHistogram(plan, sched, 'r1', { window: { start, end }, scale })!.totals,
    );
    const ref = totals[0]!;
    for (let i = 1; i < totals.length; i++) {
      assert.ok(Math.abs(totals[i]!.capacityUnitMinutes - ref.capacityUnitMinutes) < 1e-6, `capacity mismatch on ${scales[i]}`);
      assert.ok(Math.abs(totals[i]!.demandUnitMinutes - ref.demandUnitMinutes) < 1e-6, `demand mismatch on ${scales[i]}`);
      assert.ok(Math.abs(totals[i]!.coveredUnitMinutes - ref.coveredUnitMinutes) < 1e-6, `covered mismatch on ${scales[i]}`);
      assert.ok(Math.abs(totals[i]!.excessUnitMinutes - ref.excessUnitMinutes) < 1e-6, `excess mismatch on ${scales[i]}`);
    }
  });

  it('computeAllGroupAggregations coincide exactamente con computeRbsGroupHistogram individual sin doble conteo', () => {
    const plan = makeV6Plan();
    const sched = scheduleProfessional(plan);
    const allAggs = computeAllGroupAggregations(plan, sched, { scale: 'day' });
    assert.equal(allAggs.length, 2);
    for (const agg of allAggs) {
      const single = computeRbsGroupHistogram(plan, sched, agg.groupId, { scale: 'day' })!.aggregation;
      assert.deepEqual(agg, single);
    }
    const rootAgg = allAggs.find((a) => a.groupId === 'g-root')!;
    assert.equal(rootAgg.renewableCount, 2); // r1 + r2 counted once (r3 is ungrouped)
    assert.equal(rootAgg.materialCount, 1);
    assert.equal(rootAgg.hiddenIndividualConflicts, true);
  });

  it('compareLevelingAlternatives protege factibilidad y nunca afirma óptimo Pareto global', () => {
    const plan = makeV6Plan();
    const cmp = compareLevelingAlternatives(plan, { timeBudgetMs: 500, maxSplitsPerTask: 2 });
    assert.equal(cmp.alternatives.length, 2);
    assert.ok(cmp.recommendedKey === 'no-splits' || cmp.recommendedKey === 'with-splits');
    assert.equal(/Pareto global/i.test(cmp.summary), false);
    const rec = cmp.alternatives.find((a) => a.key === cmp.recommendedKey)!;
    assert.equal(rec.paretoOptimal, true);
  });
});
