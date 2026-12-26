import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createMinuteProject } from '../engine/professional-conversion.js';
import { CalendarIndex } from '../engine/professional-calendar.js';
import { expandAssignmentDemandSegments } from '../engine/professional-contours.js';
import { exportProfessionalCsv } from '../engine/professional-csv.js';
import { exportMspdiXml } from '../engine/mspdi.js';
import { buildProfessionalReport } from '../engine/professional-reports.js';
import {
  compareLevelingAlternatives,
  dominatesLevelingCandidate,
  generateLevelingProposal,
} from '../engine/professional-leveling.js';
import { scheduleProfessional } from '../engine/professional-scheduler.js';
import {
  emptyMinuteTask,
  engineForPlan,
  type MinuteCalendar,
  type MinuteResource,
  type ProfessionalPlan,
  type ResourceContour,
} from '../engine/professional-types.js';
import { validateProfessionalPlan } from '../engine/professional-validation.js';
import {
  computeAllGroupAggregations,
  computeRbsGroupHistogram,
  computeResourceHistogram,
  detectAvailabilityIssues,
} from '../engine/resource-analytics.js';
import {
  addResourceGroup,
  deleteResourceGroup,
  duplicateResourceGroupStructure,
  flattenRbsTree,
  moveResourceToGroup,
  qualifiedResourceRef,
  reorderResourceGroup,
  resourcesInGroup,
  updateResourceGroup,
  wouldCreateGroupCycle,
} from '../engine/resource-rbs.js';
import type { ChronosProject } from '../engine/types.js';

const BASE_CAL: MinuteCalendar = {
  id: 'cal-std',
  name: 'Estándar L-V 08-16',
  week: [
    [],
    [{ start: 8 * 60, end: 16 * 60 }],
    [{ start: 8 * 60, end: 16 * 60 }],
    [{ start: 8 * 60, end: 16 * 60 }],
    [{ start: 8 * 60, end: 16 * 60 }],
    [{ start: 8 * 60, end: 16 * 60 }],
    [],
  ],
  exceptions: [],
};

const MON_08 = Math.floor(Date.UTC(2026, 0, 5, 8, 0) / 60000);

function makeRes(overrides: Partial<MinuteResource> & Pick<MinuteResource, 'id' | 'name'>): MinuteResource {
  return {
    kind: 'person',
    calendarId: null,
    capacityPct: 100,
    unit: 'h',
    rate: 50,
    availability: [],
    ...overrides,
  };
}

function makeBasePlan(resources: MinuteResource[], tasks = [
  { ...emptyMinuteTask('t1', 'Tarea 1', 480), assignments: [{ resourceId: resources[0]!.id, amount: 100 }] },
]): ProfessionalPlan {
  return {
    engine: 'working-minutes/v4',
    timeZone: 'UTC',
    start: MON_08,
    minutesPerDay: 480,
    minutesPerWeek: 2400,
    calendarId: BASE_CAL.id,
    calendars: [BASE_CAL],
    resources,
    tasks,
    dependencies: [],
  };
}

function makeProject(plan: ProfessionalPlan): ChronosProject {
  const base = createMinuteProject('Proyecto CHR-205-C', '2026-01-05T08:00', 'UTC');
  return { ...base, id: 'p-205c', code: 'CHR205C', professionalPlan: plan };
}

/** Independent minute-by-minute oracle verifying resource-analytics sparse sweep. */
function minuteOracle(
  plan: ProfessionalPlan,
  resourceId: string,
  windowStart: number,
  windowEnd: number,
) {
  const sched = scheduleProfessional(plan);
  const cal = new CalendarIndex(plan.timeZone, plan.calendars);
  const res = plan.resources.find((r) => r.id === resourceId)!;
  const cap = new Float64Array(windowEnd - windowStart);
  const dem = new Float64Array(windowEnd - windowStart);

  const firstDay = Math.floor(windowStart / 1440);
  const lastDay = Math.floor((windowEnd - 1) / 1440);
  for (let d = firstDay; d <= lastDay; d++) {
    for (const part of cal.capacity(res, plan.calendarId, d)) {
      const from = Math.max(windowStart, part.start);
      const to = Math.min(windowEnd, part.end);
      for (let m = from; m < to; m++) cap[m - windowStart] += part.capacityPct;
    }
  }
  for (const t of plan.tasks) {
    const timing = sched.byTask.get(t.id);
    if (!timing || timing.summary) continue;
    for (const a of t.assignments) {
      if (a.resourceId !== resourceId) continue;
      const segs = a.contour
        ? expandAssignmentDemandSegments(timing.segments, a.amount, a.contour as ResourceContour, { omitZero: true })
        : timing.segments.map((s) => ({ start: s.start, end: s.end, amountPct: a.amount, bandIndex: 0 }));
      for (const s of segs) {
        const from = Math.max(windowStart, s.start);
        const to = Math.min(windowEnd, s.end);
        for (let m = from; m < to; m++) dem[m - windowStart] += s.amountPct;
      }
    }
  }

  let capU = 0;
  let demU = 0;
  let excU = 0;
  let overClock = 0;
  for (let i = 0; i < cap.length; i++) {
    const c = cap[i]!;
    const dm = dem[i]!;
    capU += c / 100;
    demU += dm / 100;
    if (dm > c + 1e-6) {
      excU += (dm - c) / 100;
      overClock++;
    }
  }
  return { capU, demU, excU, overClock };
}

describe('CHR-205-C RBS, Analytics & Comparison', () => {
  it('supports full RBS CRUD, cycle detection, safe delete, duplicate, reorder, and v6 validation', () => {
    const r1 = makeRes({ id: 'r1', name: 'Ana', groupId: null, code: 'DEV-01', scope: 'local', projectId: 'p-205c' });
    const r2 = makeRes({ id: 'r2', name: 'Luis', rate: 60 });
    let plan = makeBasePlan([r1, r2]);
    assert.equal(engineForPlan(plan), 'working-minutes/v6', 'extended resource metadata upgrades cleanly to v6');

    plan = addResourceGroup(plan, { id: 'g-eng', name: 'Ingeniería', parentId: null });
    plan = addResourceGroup(plan, { id: 'g-fe', name: 'Frontend', parentId: 'g-eng' });
    plan = addResourceGroup(plan, { id: 'g-be', name: 'Backend', parentId: 'g-eng' });
    plan = moveResourceToGroup(plan, 'r1', 'g-fe');
    plan = moveResourceToGroup(plan, 'r2', 'g-be');

    assert.equal(wouldCreateGroupCycle(plan.resourceGroups!, 'g-eng', 'g-fe'), true);
    assert.throws(() => updateResourceGroup(plan, 'g-eng', { parentId: 'g-fe' }), /ciclo/i);

    const reordered = reorderResourceGroup(plan, 'g-be', 'up');
    assert.equal(reordered.resourceGroups!.find((g) => g.id === 'g-be')!.order, 0);

    const dup = duplicateResourceGroupStructure(plan, 'g-fe', (_o, i) => `dup-${i}`);
    assert.ok(dup.plan.resourceGroups!.some((g) => g.id === dup.rootCopyId));
    assert.equal(dup.plan.resources.filter((r) => r.groupId === dup.rootCopyId).length, 0, 'duplicate structure does not clone resources');

    const rows = flattenRbsTree(plan, { query: 'Ana' });
    assert.ok(rows.some((row) => row.kind === 'group' && row.id === 'g-eng'));
    assert.ok(rows.some((row) => row.kind === 'resource' && row.id === 'r1'));

    // Safe delete reparents resources instead of deleting them
    const afterDel = deleteResourceGroup(plan, 'g-fe', 'reparent');
    assert.equal(afterDel.resources.find((r) => r.id === 'r1')!.groupId, 'g-eng');
    assert.equal(afterDel.resources.find((r) => r.id === 'r1')!.rate, 50);

    // Safe delete ungroup clears groupId
    const afterUngroup = deleteResourceGroup(afterDel, 'g-eng', 'ungroup');
    assert.equal(afterUngroup.resources.find((r) => r.id === 'r1')!.groupId, null);

    // Qualified ref contract for future CHR-206
    assert.equal(qualifiedResourceRef(r1, 'p-205c'), 'local:p-205c:r1');
    assert.equal(qualifiedResourceRef(r2, 'fallback'), 'local:fallback:r2');

    // Validation passes on valid v6 plan and rejects cycles
    assert.ok('plan' in validateProfessionalPlan(plan));
    const cyclic: ProfessionalPlan = {
      ...plan,
      resourceGroups: plan.resourceGroups!.map((g) => (g.id === 'g-eng' ? { ...g, parentId: 'g-fe' } : g)),
    };
    assert.ok('error' in validateProfessionalPlan(cyclic));
  });

  it('matches independent minute-by-minute oracle with contours, pauses, and zero capacity', () => {
    const r1 = makeRes({
      id: 'r1',
      name: 'Dev A',
      rate: 40,
      availability: [{ start: MON_08 + 4 * 60, end: MON_08 + 6 * 60, capacityPct: 0 }],
    });
    const t1 = {
      ...emptyMinuteTask('t1', 'Con perfil', 480),
      assignments: [{ resourceId: 'r1', amount: 100, contour: { kind: 'front-loaded', normalized: true } as ResourceContour }],
      cuts: [{ id: 'c1', after: 120, gap: { basis: 'working' as const, minutes: 60 }, origin: { kind: 'user' as const } }],
    };
    const t2 = {
      ...emptyMinuteTask('t2', 'Solapada', 240),
      assignments: [{ resourceId: 'r1', amount: 75 }],
    };
    const plan: ProfessionalPlan = {
      ...makeBasePlan([r1], [t1, t2]),
      engine: 'working-minutes/v5',
    };
    const sched = scheduleProfessional(plan);
    const winStart = MON_08;
    const winEnd = Math.max(sched.finish, MON_08 + 1440);
    const oracle = minuteOracle(plan, 'r1', winStart, winEnd);
    const hist = computeResourceHistogram(plan, sched, 'r1', { window: { start: winStart, end: winEnd }, scale: 'hour' })!;

    assert.ok(Math.abs(hist.totals.capacityUnitMinutes - oracle.capU) < 1e-4, 'capacity matches minute oracle');
    assert.ok(Math.abs(hist.totals.demandUnitMinutes - oracle.demU) < 1e-4, 'demand matches minute oracle');
    assert.ok(Math.abs(hist.totals.excessUnitMinutes - oracle.excU) < 1e-4, 'excess matches minute oracle');
    assert.equal(hist.totals.overloadedClockMinutes, oracle.overClock, 'overloaded clock minutes match oracle');

    // Bucket conservation across all 4 scales
    for (const scale of ['hour', 'day', 'week', 'month'] as const) {
      const h = computeResourceHistogram(plan, sched, 'r1', { window: { start: winStart, end: winEnd }, scale })!;
      const sumDem = h.buckets.reduce((s, b) => s + b.demandUnitMinutes, 0);
      const sumCap = h.buckets.reduce((s, b) => s + b.capacityUnitMinutes, 0);
      const sumExc = h.buckets.reduce((s, b) => s + b.excessUnitMinutes, 0);
      assert.ok(Math.abs(sumDem - hist.totals.demandUnitMinutes) < 1e-4, `demand conserved on ${scale}`);
      assert.ok(Math.abs(sumCap - hist.totals.capacityUnitMinutes) < 1e-4, `capacity conserved on ${scale}`);
      assert.ok(Math.abs(sumExc - hist.totals.excessUnitMinutes) < 1e-4, `excess conserved on ${scale}`);
    }

    // Zero capacity yields utilizationPct: null (never Infinity/NaN)
    const zeroPlan = makeBasePlan([makeRes({
      id: 'rz',
      name: 'Ausente',
      rate: 0,
      availability: [{ start: MON_08 - 1440, end: MON_08 + 7 * 1440, capacityPct: 0 }],
    })]);
    const zeroHist = computeResourceHistogram(zeroPlan, scheduleProfessional(zeroPlan), 'rz', {
      window: { start: MON_08, end: MON_08 + 480 },
      scale: 'day',
    })!;
    assert.equal(zeroHist.totals.capacityUnitMinutes, 0);
    assert.equal(zeroHist.totals.utilizationPct, null);
  });

  it('aggregates nested RBS without double counting and flags hiddenIndividualConflicts', () => {
    const rOver = makeRes({ id: 'r1', name: 'Sobrecargado', groupId: 'g-sub' });
    const rIdle = makeRes({ id: 'r2', name: 'Libre', groupId: 'g-sub' });
    const rIdle2 = makeRes({ id: 'r3', name: 'Libre 2', groupId: 'g-root' });
    const plan: ProfessionalPlan = {
      ...makeBasePlan([rOver, rIdle, rIdle2], [
        { ...emptyMinuteTask('t1', 'A', 480), assignments: [{ resourceId: 'r1', amount: 100 }] },
        { ...emptyMinuteTask('t2', 'B', 480), assignments: [{ resourceId: 'r1', amount: 100 }] },
      ]),
      engine: 'working-minutes/v6',
      resourceGroups: [
        { id: 'g-root', name: 'Raíz', parentId: null, order: 0 },
        { id: 'g-sub', name: 'Subequipo', parentId: 'g-root', order: 0 },
      ],
    };
    const sched = scheduleProfessional(plan);
    assert.equal(resourcesInGroup(plan, 'g-root').length, 3);
    const grpHist = computeRbsGroupHistogram(plan, sched, 'g-root', { scale: 'day' })!;
    assert.equal(grpHist.aggregation.renewableCount, 3, 'no double counting across nested subgroups');
    assert.equal(grpHist.aggregation.hiddenIndividualConflicts, true, '200% on 1 of 3 resources gives 66.7% avg but hides conflict');
    assert.deepEqual(grpHist.aggregation.conflictedResourceIds, ['r1']);

    const allAggs = computeAllGroupAggregations(plan, sched, { scale: 'day' });
    assert.equal(allAggs.length, 2);
  });

  it('detects overlapping and contradictory availability overrides', () => {
    const issues = detectAvailabilityIssues([makeRes({
      id: 'r1',
      name: 'Dev',
      rate: 0,
      availability: [
        { start: MON_08, end: MON_08 + 240, capacityPct: 50 },
        { start: MON_08 + 120, end: MON_08 + 360, capacityPct: 100 },
        { start: MON_08 + 400, end: MON_08 + 480, capacityPct: 0 },
      ],
    })]);
    assert.ok(issues.some((i) => i.kind === 'contradictory-capacity'));
    assert.ok(issues.some((i) => i.kind === 'zero-capacity'));
  });

  it('compares leveling alternatives with Pareto dominance and guards against dominated split proposals', () => {
    const r1 = makeRes({ id: 'r1', name: 'Dev' });
    const plan = makeBasePlan([r1], [
      { ...emptyMinuteTask('t1', 'T1', 240), assignments: [{ resourceId: 'r1', amount: 100 }] },
      { ...emptyMinuteTask('t2', 'T2', 240), assignments: [{ resourceId: 'r1', amount: 100 }] },
    ]);
    const cmp = compareLevelingAlternatives(plan, { timeBudgetMs: 1000 });
    assert.equal(cmp.alternatives.length, 2);
    assert.ok(cmp.recommendedKey === 'no-splits' || cmp.recommendedKey === 'with-splits');
    const rec = cmp.alternatives.find((a) => a.key === cmp.recommendedKey)!;
    assert.equal(rec.dominatedBy, null, 'recommended alternative must never be dominated');

    assert.equal(
      dominatesLevelingCandidate(
        { start: MON_08, finish: MON_08 + 480, overloadIntervalCount: 0, excessMinutes: 0, deadlineViolations: 0, movedTasksCount: 1, totalShiftMinutes: 240, newSplitsCount: 0, newSplitMinutes: 0 },
        { start: MON_08, finish: MON_08 + 480, overloadIntervalCount: 1, excessMinutes: 60, deadlineViolations: 0, movedTasksCount: 1, totalShiftMinutes: 240, newSplitsCount: 1, newSplitMinutes: 60 },
        'forward',
      ),
      true,
    );

    const direct = generateLevelingProposal(plan, { allowSplits: true, timeBudgetMs: 1000 });
    assert.equal(direct.verification.invariantsIntact, true);
  });

  it('emits honest MSPDI warning for RBS and exports RBS-enriched CSV and resource-load report', () => {
    const r1 = makeRes({ id: 'r1', name: 'Elena', rate: 75, groupId: 'g1', code: 'ARQ-01' });
    const plan: ProfessionalPlan = {
      ...makeBasePlan([r1]),
      engine: 'working-minutes/v6',
      resourceGroups: [{ id: 'g1', name: 'Arquitectura', parentId: null, order: 0 }],
    };
    const project = makeProject(plan);

    const mspdi = exportMspdiXml(project);
    assert.ok(mspdi.compatibility.warnings.some((w) => /RBS|resourceGroups/i.test(w)), 'honest MSPDI warning for RBS');

    const resCsv = exportProfessionalCsv(project, { dataset: 'resources' });
    assert.ok(resCsv.content.includes('GrupoRBS') && resCsv.content.includes('Arquitectura'));

    const rbsCsv = exportProfessionalCsv(project, { dataset: 'rbs-groups' });
    assert.ok(rbsCsv.content.includes('ConflictosOcultos') && rbsCsv.content.includes('Arquitectura'));

    const report = buildProfessionalReport(project, { kind: 'resource-load' });
    const allRows = report.groups.flatMap((g) => g.rows);
    assert.ok(allRows.some((r) => String(r['recurso']).includes('[Grupo RBS] Arquitectura')));
  });
});
