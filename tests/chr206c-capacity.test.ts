import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { encodeRefKey } from '../engine/portfolio-types.js';
import {
  collectDescendantPoolGroupIds,
  type PoolResourceGroupRecord,
  type ResourceLinkStatus,
  type ResourcePoolRecord,
  type SharedResourceRecord,
} from '../engine/pool-types.js';
import {
  computeSharedPoolAnalytics,
  computeSharedResourceHistogram,
  type PoolAnalyticsLink,
  type PoolAnalyticsProject,
  type PoolGroupAggregationResult,
  type PoolResourceConflict,
  type PoolResourceHistogramResult,
  type SharedPoolAnalyticsResult,
} from '../engine/pool-capacity.js';
import { scheduleProfessional } from '../engine/professional-scheduler.js';
import {
  emptyMinuteTask,
  newProfessionalPlan,
  type Interval,
  type MinuteCalendar,
  type MinuteResource,
  type ProfessionalPlan,
  type ResourceContour,
  type ResourceType,
} from '../engine/professional-types.js';
import type { ResourceMetrics, TimeBucket } from '../engine/resource-analytics.js';

const at = (iso: string) => Date.parse(`${iso}Z`) / 60000;
const REF = at('2026-11-02T08:00');

const cal247 = (id = 'main', name = '24/7'): MinuteCalendar => ({
  id,
  name,
  week: Array.from({ length: 7 }, () => [{ start: 0, end: 1440 }]),
  exceptions: [],
});

function makePool(id: string, timeZone: string, calendars: MinuteCalendar[], calendarId?: string): ResourcePoolRecord {
  return {
    id,
    portfolioId: 'pf-1',
    name: `Pool ${id}`,
    description: '',
    timeZone,
    calendarId: calendarId ?? calendars[0]!.id,
    calendars,
    archived: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    revision: 1,
  };
}

function shared(
  input: Partial<SharedResourceRecord> & { id: string; poolId: string; name: string; kind: ResourceType },
): SharedResourceRecord {
  const isMaterial = input.kind === 'material';
  return {
    code: '',
    calendarId: null,
    capacityPct: isMaterial ? null : 100,
    rate: null,
    rateTable: [],
    costPerUnit: null,
    currency: null,
    unit: isMaterial ? 'u' : 'h',
    availability: [],
    groupId: null,
    category: '',
    owner: '',
    skills: [],
    active: true,
    notes: '',
    status: 'active',
    origin: 'created',
    originRef: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    revision: 1,
    ...input,
  };
}

function group(input: Partial<PoolResourceGroupRecord> & { id: string; poolId: string; name: string }): PoolResourceGroupRecord {
  return { parentId: null, code: '', category: '', order: 0, notes: '', ...input };
}

function plan247(start = REF, timeZone = 'UTC'): ProfessionalPlan {
  const plan = newProfessionalPlan(timeZone, start);
  plan.calendars[0]!.week = Array.from({ length: 7 }, () => [{ start: 0, end: 1440 }]);
  return plan;
}

function localRes(id: string, kind: ResourceType = 'person', name = id): MinuteResource {
  return { id, name, kind, calendarId: null, capacityPct: kind === 'material' ? null : 100, rate: null, unit: kind === 'material' ? 'kg' : 'h', availability: [] };
}

function addTask(
  plan: ProfessionalPlan,
  taskId: string,
  duration: number,
  resourceId: string,
  amount: number,
  extra: { startAt?: number; contour?: ResourceContour } = {},
): void {
  const task = emptyMinuteTask(taskId, `Tarea ${taskId}`, duration);
  task.assignments = [{ resourceId, amount, ...(extra.contour ? { contour: extra.contour } : {}) }];
  if (extra.startAt !== undefined) task.constraint = { kind: 'SNET', at: extra.startAt };
  plan.tasks.push(task);
}

function inputProject(projectId: string, plan: ProfessionalPlan): PoolAnalyticsProject {
  const schedule = scheduleProfessional(plan);
  return { projectId, projectName: `Proyecto ${projectId}`, plan, schedule };
}

function validLink(id: string, projectId: string, localResourceId: string, poolId: string, sharedResourceId: string): PoolAnalyticsLink {
  return { id, projectId, localResourceId, poolId, sharedResourceId, status: 'valid' };
}

const taskKeyOf = (projectId: string, taskId: string) => encodeRefKey({ kind: 'task', projectId, lineage: null, taskId });

// ---------------------------------------------------------------------------
// INDEPENDENT MINUTE-LEVEL ORACLE (never reuses CalendarIndex / pool-capacity)
// ---------------------------------------------------------------------------

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(zone: string): Intl.DateTimeFormat {
  let f = formatters.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    formatters.set(zone, f);
  }
  return f;
}

interface LocalCivil {
  date: string;
  weekday: number;
  minuteOfDay: number;
}

function civilAt(minute: number, zone: string): LocalCivil {
  const parts = formatter(zone).formatToParts(new Date(minute * 60000));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '00';
  const y = Number(get('year'));
  const mo = Number(get('month'));
  const d = Number(get('day'));
  const hh = Number(get('hour'));
  const mm = Number(get('minute'));
  const date = `${String(y).padStart(4, '0')}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const weekday = new Date(Date.UTC(y, mo - 1, d)).getUTCDay();
  return { date, weekday, minuteOfDay: hh * 60 + mm };
}

/** Independent evaluation of effective shift coverage on a local civil day (incl. overnight carry). */
function shiftCovers(cal: MinuteCalendar, civil: LocalCivil): boolean {
  const currentException = cal.exceptions.find((e) => e.date === civil.date);
  const currentShifts = currentException ? currentException.shifts : cal.week[civil.weekday]!;
  for (const s of currentShifts) {
    if (civil.minuteOfDay >= s.start && civil.minuteOfDay < Math.min(s.end, 1440)) return true;
  }
  if (currentException) return false; // engine: exception days do not inherit overnight carry
  const [y, mo, d] = civil.date.split('-').map(Number) as [number, number, number];
  const prev = new Date(Date.UTC(y, mo - 1, d - 1));
  const prevDate = prev.toISOString().slice(0, 10);
  const prevWeekday = prev.getUTCDay();
  const prevException = cal.exceptions.find((e) => e.date === prevDate);
  const prevShifts = prevException ? prevException.shifts : cal.week[prevWeekday]!;
  const carryMinute = civil.minuteOfDay + 1440;
  return prevShifts.some((s) => s.end > 1440 && carryMinute >= s.start && carryMinute < s.end);
}

function oracleMinuteCapacity(resource: SharedResourceRecord, pool: ResourcePoolRecord, minute: number): number {
  if (resource.kind === 'material') return 0;
  if (resource.status !== 'active' || !resource.active) return 0;
  const resCalId = resource.calendarId ?? pool.calendarId;
  const resCal = pool.calendars.find((c) => c.id === resCalId);
  if (!resCal) return 0;
  if (!pool.calendars.some((c) => c.id === pool.calendarId)) return 0;
  if (!shiftCovers(resCal, civilAt(minute, pool.timeZone))) return 0;
  let pct = resource.capacityPct ?? 0;
  for (const w of resource.availability) {
    if (minute >= w.start && minute < w.end) {
      pct = w.capacityPct;
      break;
    }
  }
  return pct;
}

interface OracleLinkSource {
  linkId: string;
  projectId: string;
  projectName: string;
  plan: ProfessionalPlan;
  schedule: MinuteScheduleLike;
  localResourceId: string;
}

type MinuteScheduleLike = ReturnType<typeof scheduleProfessional>;

interface OracleMinute {
  at: number;
  cap: number;
  dem: number;
  tasks: Array<[string, number]>;
}

interface OracleConflictExpectation {
  start: number;
  end: number;
  capacityPct: number;
  demandPct: number;
  excessPct: number;
}

interface OracleResult {
  minutes: OracleMinute[];
  capU: number;
  demU: number;
  covU: number;
  excU: number;
  idleU: number;
  overloadClock: number;
  peakDem: number;
  peakExc: number;
  utilization: number | null;
  segments: Array<{ start: number; end: number; capacityPct: number; demandPct: number; taskIds: string[] }>;
  conflicts: OracleConflictExpectation[];
}

function oracleScan(
  window: Interval,
  resource: SharedResourceRecord,
  pool: ResourcePoolRecord,
  sources: readonly OracleLinkSource[],
): OracleResult {
  // Per-minute demand map keyed by qualified task key (flat assignments only).
  const minuteTasks = new Map<number, Map<string, number>>();
  for (const src of sources) {
    for (const task of src.plan.tasks) {
      const timing = src.schedule.byTask.get(task.id);
      if (!timing || timing.summary) continue;
      for (const asg of task.assignments) {
        if (asg.resourceId !== src.localResourceId) continue;
        const key = taskKeyOf(src.projectId, task.id);
        for (const seg of timing.segments) {
          const from = Math.max(window.start, seg.start);
          const to = Math.min(window.end, seg.end);
          for (let m = from; m < to; m++) {
            const bucket = minuteTasks.get(m) ?? new Map<string, number>();
            bucket.set(key, (bucket.get(key) ?? 0) + asg.amount);
            minuteTasks.set(m, bucket);
          }
        }
      }
    }
  }

  const minutes: OracleMinute[] = [];
  let capU = 0;
  let demU = 0;
  let covU = 0;
  let excU = 0;
  let idleU = 0;
  let overloadClock = 0;
  let peakDem = 0;
  let peakExc = 0;

  const segments: OracleResult['segments'] = [];
  let lastSig: string | null = null;

  for (let m = window.start; m < window.end; m++) {
    const cap = oracleMinuteCapacity(resource, pool, m);
    const map = minuteTasks.get(m);
    let dem = 0;
    const tasks: Array<[string, number]> = [];
    if (map) {
      for (const [k, v] of [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        dem += v;
        if (v > 1e-12) tasks.push([k, v]);
      }
    }
    if (cap <= 0 && dem <= 0) {
      lastSig = null;
      continue;
    }
    const covered = Math.min(dem, cap);
    const excess = Math.max(0, dem - cap);
    const idle = Math.max(0, cap - dem);
    capU += cap / 100;
    demU += dem / 100;
    covU += covered / 100;
    excU += excess / 100;
    idleU += idle / 100;
    if (excess > 1e-8) overloadClock += 1;
    if (dem > peakDem) peakDem = dem;
    if (excess > peakExc) peakExc = excess;
    minutes.push({ at: m, cap, dem, tasks });

    const taskIds = tasks.map(([k]) => k);
    const sig = JSON.stringify([cap, dem, tasks]);
    const prev = segments.at(-1);
    if (prev && lastSig === sig && prev.end === m) {
      prev.end = m + 1;
    } else {
      segments.push({ start: m, end: m + 1, capacityPct: cap, demandPct: dem, taskIds });
    }
    lastSig = sig;
  }

  // Conflicts: contiguous overloaded minutes with identical cap/demand/task state.
  const conflicts: OracleConflictExpectation[] = [];
  let conflictSig: string | null = null;
  for (const seg of segments) {
    const excess = seg.demandPct - seg.capacityPct;
    if (excess <= 1e-8) {
      conflictSig = null;
      continue;
    }
    const sig = JSON.stringify([seg.capacityPct, seg.demandPct, seg.taskIds]);
    const last = conflicts.at(-1);
    if (last && conflictSig === sig && last.end === seg.start) {
      last.end = seg.end;
    } else {
      conflicts.push({
        start: seg.start,
        end: seg.end,
        capacityPct: seg.capacityPct,
        demandPct: seg.demandPct,
        excessPct: excess,
      });
    }
    conflictSig = sig;
  }

  return {
    minutes,
    capU,
    demU,
    covU,
    excU,
    idleU,
    overloadClock,
    peakDem,
    peakExc,
    utilization: capU > 1e-8 ? (demU / capU) * 100 : null,
    segments,
    conflicts,
  };
}

function close(actual: number | null, expected: number | null, label: string, eps = 1e-6): void {
  if (actual === null || expected === null) {
    assert.equal(actual, expected, `${label}: ${actual} != ${expected}`);
    return;
  }
  assert.ok(Math.abs(actual - expected) <= eps, `${label}: ${actual} != ${expected}`);
}

function assertMetricsMatchOracle(actual: ResourceMetrics, oracle: OracleResult, tag: string): void {
  close(actual.capacityUnitMinutes, oracle.capU, `${tag} capacityUnitMinutes`);
  close(actual.demandUnitMinutes, oracle.demU, `${tag} demandUnitMinutes`);
  close(actual.coveredUnitMinutes, oracle.covU, `${tag} coveredUnitMinutes`);
  close(actual.excessUnitMinutes, oracle.excU, `${tag} excessUnitMinutes`);
  close(actual.idleUnitMinutes, oracle.idleU, `${tag} idleUnitMinutes`);
  close(actual.overloadedClockMinutes, oracle.overloadClock, `${tag} overloadedClockMinutes`);
  close(actual.peakDemandPct, oracle.peakDem, `${tag} peakDemandPct`);
  close(actual.peakExcessPct, oracle.peakExc, `${tag} peakExcessPct`);
  close(actual.utilizationPct, oracle.utilization, `${tag} utilizationPct`, 1e-6);
}

function assertResourceMatchesOracle(result: PoolResourceHistogramResult, oracle: OracleResult, tag: string): void {
  assertMetricsMatchOracle(result.totals, oracle, tag);
  assert.equal(result.segments.length, oracle.segments.length, `${tag}: número de segmentos`);
  for (let i = 0; i < oracle.segments.length; i++) {
    const a = result.segments[i]!;
    const e = oracle.segments[i]!;
    assert.equal(a.start, e.start, `${tag} seg ${i} start`);
    assert.equal(a.end, e.end, `${tag} seg ${i} end`);
    close(a.capacityPct, e.capacityPct, `${tag} seg ${i} cap`);
    close(a.demandPct, e.demandPct, `${tag} seg ${i} dem`);
    assert.deepEqual(a.taskIds, e.taskIds, `${tag} seg ${i} taskIds`);
  }
  assert.equal(result.conflicts.length, oracle.conflicts.length, `${tag}: número de conflictos`);
  for (let i = 0; i < oracle.conflicts.length; i++) {
    const c = result.conflicts[i]!;
    const e = oracle.conflicts[i]!;
    assert.equal(c.start, e.start, `${tag} conf ${i} start`);
    assert.equal(c.end, e.end, `${tag} conf ${i} end`);
    close(c.capacityPct, e.capacityPct, `${tag} conf ${i} cap`);
    close(c.demandPct, e.demandPct, `${tag} conf ${i} dem`);
    close(c.excessPct, e.excessPct, `${tag} conf ${i} excess`);
    close(c.excessUnitMinutes, ((e.end - e.start) * e.excessPct) / 100, `${tag} conf ${i} excessUnitMinutes`);
    assert.equal(c.clockMinutes, e.end - e.start, `${tag} conf ${i} clockMinutes`);
  }
  assert.deepEqual(result.buckets.map((b) => [b.start, b.end]), oracleBuckets(windowOf(result), result.scale, oracle.minutes).map((b) => [b.start, b.end]), `${tag} límites de buckets`);
  for (let i = 0; i < result.buckets.length; i++) {
    const b = result.buckets[i]!;
    const e = oracleBuckets(windowOf(result), result.scale, oracle.minutes)[i]!;
    close(b.capacityUnitMinutes, e.capacityUnitMinutes, `${tag} bucket ${i} cap`);
    close(b.demandUnitMinutes, e.demandUnitMinutes, `${tag} bucket ${i} dem`);
    close(b.excessUnitMinutes, e.excessUnitMinutes, `${tag} bucket ${i} excess`);
    close(b.overloadedClockMinutes, e.overloadedClockMinutes, `${tag} bucket ${i} overload`);
    close(b.peakDemandPct, e.peakDemandPct, `${tag} bucket ${i} peakDem`);
    close(b.peakExcessPct, e.peakExcessPct, `${tag} bucket ${i} peakExc`);
    close(b.idleUnitMinutes, e.idleUnitMinutes, `${tag} bucket ${i} idle`);
    close(b.utilizationPct, e.utilizationPct, `${tag} bucket ${i} utilization`);
  }
}

function windowOf(result: PoolResourceHistogramResult): Interval {
  return result.window;
}

/** Oracle buckets for UTC pools with UTC-aligned windows (hour/day scales). */
function oracleBuckets(window: Interval, scale: 'hour' | 'day' | 'week' | 'month', minutes: readonly OracleMinute[]): TimeBucket[] {
  const defs: Array<Interval & { label: string }> = [];
  const step = scale === 'hour' ? 60 : scale === 'day' ? 1440 : scale === 'week' ? 7 * 1440 : 0;
  if (step > 0) {
    let cur = Math.floor(window.start / step) * step;
    while (cur < window.end) {
      defs.push({ start: Math.max(window.start, cur), end: Math.min(cur + step, window.end), label: '' });
      cur += step;
    }
  }
  return defs.map((def) => {
    let capU = 0;
    let demU = 0;
    let covU = 0;
    let excU = 0;
    let idleU = 0;
    let overClock = 0;
    let peakDem = 0;
    let peakExc = 0;
    const tasks = new Set<string>();
    for (const m of minutes) {
      if (m.at < def.start || m.at >= def.end) continue;
      const exc = Math.max(0, m.dem - m.cap);
      capU += m.cap / 100;
      demU += m.dem / 100;
      covU += Math.min(m.dem, m.cap) / 100;
      excU += exc / 100;
      idleU += Math.max(0, m.cap - m.dem) / 100;
      if (exc > 1e-8) overClock += 1;
      if (m.dem > peakDem) peakDem = m.dem;
      if (exc > peakExc) peakExc = exc;
      for (const [k] of m.tasks) tasks.add(k);
    }
    return {
      start: def.start,
      end: def.end,
      label: def.label,
      capacityUnitMinutes: capU,
      demandUnitMinutes: demU,
      coveredUnitMinutes: covU,
      excessUnitMinutes: excU,
      idleUnitMinutes: idleU,
      overloadedClockMinutes: overClock,
      peakDemandPct: peakDem,
      peakExcessPct: peakExc,
      utilizationPct: capU > 1e-8 ? (demU / capU) * 100 : null,
      hasIntraBucketOverload: excU > 1e-8,
      zeroCapacity: capU <= 1e-8,
      taskIds: [...tasks].sort(),
    };
  });
}

/** Oracle for group hidden-conflict flags: util <= 100% while an individual member is overloaded. */
function oracleHiddenConflict(memberConflictIds: string[], capU: number, demU: number): boolean {
  if (!memberConflictIds.length) return false;
  if (capU <= 1e-8) return true;
  return (demU / capU) * 100 <= 100 + 1e-8;
}

// ---------------------------------------------------------------------------
// TESTS
// ---------------------------------------------------------------------------

describe('CHR-206-C C2 · Capacidad compartida, demanda conjunta y oráculo por minuto', () => {
  it('cuenta la capacidad compartida una sola vez y suma la demanda de todos los proyectos enlazados', () => {
    const pool = makePool('pool-1', 'UTC', [cal247()]);
    const ana = shared({ id: 'sr-ana', poolId: 'pool-1', name: 'Ana compartida', kind: 'person', capacityPct: 100, unit: 'h' });
    const g1 = group({ id: 'g-ana', poolId: 'pool-1', name: 'Equipo Ana' });
    const anaGrouped = { ...ana, groupId: g1.id };

    const planA = plan247(REF);
    planA.resources = [localRes('ra', 'person', 'Ana local A')];
    addTask(planA, 'ta', 120, 'ra', 100);
    const planB = plan247(REF + 30);
    planB.resources = [localRes('rb-ana', 'person', 'Ana local B')];
    addTask(planB, 'tb', 60, 'rb-ana', 100);

    const projA = inputProject('A', planA);
    const projB = inputProject('B', planB);
    const links = [
      validLink('l1', 'A', 'ra', 'pool-1', 'sr-ana'),
      validLink('l2', 'B', 'rb-ana', 'pool-1', 'sr-ana'),
    ];

    const result = computeSharedPoolAnalytics({
      pools: [pool],
      resources: [anaGrouped],
      groups: [g1],
      links,
      projects: [projA, projB],
      scale: 'hour',
    });

    const oracle = oracleScan({ start: REF, end: REF + 120 }, anaGrouped, pool, [
      { linkId: 'l1', projectId: 'A', projectName: 'Proyecto A', plan: planA, schedule: projA.schedule, localResourceId: 'ra' },
      { linkId: 'l2', projectId: 'B', projectName: 'Proyecto B', plan: planB, schedule: projB.schedule, localResourceId: 'rb-ana' },
    ]);

    assert.equal(result.resources.length, 1);
    const res = result.resources[0]!;
    assert.deepEqual(result.window, { start: REF, end: REF + 120 });
    assert.equal(res.capacityStatus, 'active');
    assert.deepEqual(res.validLinkIds, ['l1', 'l2']);
    assertResourceMatchesOracle(res, oracle, 'ana');

    // Explicit values: capacity counted once (120 unit-min), demand joint (180 unit-min).
    // B runs REF+30..REF+90, so both projects overlap at 200 % for 60 min (REF+30..REF+90).
    close(res.totals.capacityUnitMinutes, 120, 'capacidad única');
    close(res.totals.demandUnitMinutes, 180, 'demanda conjunta');
    close(res.totals.excessUnitMinutes, 60, 'exceso ponderado');
    assert.equal(res.totals.overloadedClockMinutes, 60, 'duración cronológica de sobrecarga');
    close(res.totals.peakDemandPct, 200, 'pico de demanda');
    close(res.totals.peakExcessPct, 100, 'pico de exceso');
    close(res.totals.utilizationPct, 150, 'utilización');
    close(res.totals.idleUnitMinutes, 0, 'capacidad ociosa');

    assert.equal(res.conflicts.length, 1);
    const conflict = res.conflicts[0]!;
    assert.equal(conflict.start, REF + 30);
    assert.equal(conflict.end, REF + 90);
    close(conflict.excessUnitMinutes, 60, 'exceso del conflicto');
    assert.equal(conflict.clockMinutes, 60);
    assert.equal(conflict.kind, 'overallocated');
    assert.deepEqual(conflict.projectIds, ['A', 'B']);
    assert.deepEqual(conflict.taskRefs.map((t) => [t.projectId, t.taskId]), [['A', 'ta'], ['B', 'tb']]);
    assert.deepEqual(conflict.contributors.map((c) => [c.projectId, c.demandPct]), [['A', 100], ['B', 100]]);
    assert.equal(conflict.hasContour, false);

    assert.deepEqual(res.byProject.map((p) => [p.projectId, p.demandUnitMinutes, p.peakDemandPct]), [
      ['A', 120, 100],
      ['B', 60, 100],
    ]);
    assert.deepEqual(res.byProject[0]!.tasks.map((t) => [t.taskId, t.demandUnitMinutes]), [['ta', 120]]);
    assert.deepEqual(res.byProject[1]!.tasks.map((t) => [t.taskId, t.demandUnitMinutes]), [['tb', 60]]);

    assert.deepEqual(result.projectSummaries, [
      { projectId: 'A', projectName: 'Proyecto A', validLinkCount: 1, demandUnitMinutes: 120, tasksUsingShared: 1 },
      { projectId: 'B', projectName: 'Proyecto B', validLinkCount: 1, demandUnitMinutes: 60, tasksUsingShared: 1 },
    ]);

    // Pool aggregate: capacity added once, chronological overload is the union (60 min, not 2×60).
    assert.equal(result.pools.length, 1);
    const poolAgg = result.pools[0]!;
    close(poolAgg.capacityUnitMinutes, 120, 'pool capacidad');
    close(poolAgg.demandUnitMinutes, 180, 'pool demanda');
    close(poolAgg.excessUnitMinutes, 60, 'pool exceso');
    assert.equal(poolAgg.overloadedClockMinutes, 60);
    assert.equal(poolAgg.renewableCount, 1);
    assert.equal(poolAgg.hiddenIndividualConflicts, false);
    assert.deepEqual(poolAgg.conflictedResourceIds, ['sr-ana']);

    // Group has no own capacity; aggregates its unique descendant resource once.
    assert.equal(result.groups.length, 1);
    const grp = result.groups[0]!;
    close(grp.capacityUnitMinutes, 120, 'grupo capacidad');
    close(grp.demandUnitMinutes, 180, 'grupo demanda');
    assert.deepEqual(grp.memberResourceIds, ['sr-ana']);
    assert.equal(grp.hiddenIndividualConflicts, false);

    // Global totals over renewable resources.
    close(result.totals.capacityUnitMinutes, 120, 'totales globales capacidad');
    close(result.totals.demandUnitMinutes, 180, 'totales globales demanda');
    assert.equal(result.materials.length, 0);

    // Single-resource convenience wrapper returns the same histogram.
    const single = computeSharedResourceHistogram({ pools: [pool], resources: [anaGrouped], groups: [g1], links, projects: [projA, projB] }, 'sr-ana');
    assert.ok(single);
    close(single.totals.excessUnitMinutes, 60, 'wrapper');
    assert.equal(computeSharedResourceHistogram({ pools: [pool], resources: [anaGrouped], groups: [g1], links, projects: [projA, projB] }, 'nope'), null);
  });

  it('capacidad variable, ausencias (0 %) y recursos suspendidos/archivados/inactivos/sin calendario', () => {
    const pool = makePool('pool-1', 'UTC', [cal247()]);
    const vari = shared({
      id: 'sr-vari',
      poolId: 'pool-1',
      name: 'Variable',
      kind: 'person',
      capacityPct: 80,
      availability: [
        { start: REF + 60, end: REF + 90, capacityPct: 50 },
        { start: REF + 90, end: REF + 120, capacityPct: 0 },
        { start: REF + 120, end: REF + 150, capacityPct: 100 },
      ],
    });

    const planA = plan247(REF);
    planA.resources = [localRes('la', 'person')];
    addTask(planA, 'ta', 180, 'la', 100);
    const projA = inputProject('A', planA);
    const links = [validLink('l1', 'A', 'la', 'pool-1', 'sr-vari')];
    const window = { start: REF, end: REF + 180 };
    const source: OracleLinkSource = { linkId: 'l1', projectId: 'A', projectName: 'Proyecto A', plan: planA, schedule: projA.schedule, localResourceId: 'la' };

    const base = computeSharedPoolAnalytics({ pools: [pool], resources: [vari], groups: [], links, projects: [projA], scale: 'hour' });
    const res = base.resources[0]!;
    const oracle = oracleScan(window, vari, pool, [source]);
    assertResourceMatchesOracle(res, oracle, 'vari');
    close(res.totals.capacityUnitMinutes, 117, 'capacidad variable');
    close(res.totals.demandUnitMinutes, 180, 'demanda');
    close(res.totals.excessUnitMinutes, 63, 'exceso');
    assert.equal(res.totals.overloadedClockMinutes, 150);
    // The zero-capacity absence yields an 'unavailable' conflict; other overloads are 'overallocated'.
    assert.ok(res.conflicts.some((c) => c.kind === 'unavailable' && c.capacityPct === 0));
    assert.ok(res.conflicts.some((c) => c.kind === 'overallocated' && c.capacityPct === 80));
    // The 100 % availability window is fully covered (no excess there).
    assert.ok(res.segments.some((s) => s.start === REF + 120 && s.end === REF + 150 && s.capacityPct === 100 && s.demandPct === 100 && s.excessPct === 0));

    // Suspended resource: capacity 0 everywhere, demand remains visible as unavailable excess.
    const suspended = { ...vari, status: 'suspended' as const };
    const suspRes = computeSharedPoolAnalytics({ pools: [pool], resources: [suspended], groups: [], links, projects: [projA] }).resources[0]!;
    assert.equal(suspRes.capacityStatus, 'suspended');
    assert.ok(suspRes.capacityReason && /suspendido/i.test(suspRes.capacityReason));
    close(suspRes.totals.capacityUnitMinutes, 0, 'suspendido capacidad');
    close(suspRes.totals.demandUnitMinutes, 180, 'suspendido demanda');
    close(suspRes.totals.excessUnitMinutes, 180, 'suspendido exceso');
    assert.equal(suspRes.conflicts.length, 1);
    assert.equal(suspRes.conflicts[0]!.kind, 'unavailable');
    assert.equal(suspRes.conflicts[0]!.start, REF);
    assert.equal(suspRes.conflicts[0]!.end, REF + 180);
    assertResourceMatchesOracle(suspRes, oracleScan(window, suspended, pool, [source]), 'suspendido');

    // Archived and inactive resources: zero capacity + explicit reason.
    const archived = { ...vari, status: 'archived' as const };
    const archRes = computeSharedPoolAnalytics({ pools: [pool], resources: [archived], groups: [], links, projects: [projA] }).resources[0]!;
    assert.equal(archRes.capacityStatus, 'archived');
    assert.ok(archRes.capacityReason);
    close(archRes.totals.capacityUnitMinutes, 0, 'archivado capacidad');

    const inactive = { ...vari, active: false };
    const inactRes = computeSharedPoolAnalytics({ pools: [pool], resources: [inactive], groups: [], links, projects: [projA] }).resources[0]!;
    assert.equal(inactRes.capacityStatus, 'inactive');
    close(inactRes.totals.capacityUnitMinutes, 0, 'inactivo capacidad');

    // Missing resource calendar: invalid-calendar, never falls back to stale/default capacity.
    const missingCal = { ...vari, calendarId: 'no-existe' };
    const missRes = computeSharedPoolAnalytics({ pools: [pool], resources: [missingCal], groups: [], links, projects: [projA] }).resources[0]!;
    assert.equal(missRes.capacityStatus, 'invalid-calendar');
    close(missRes.totals.capacityUnitMinutes, 0, 'calendario inválido capacidad');

    // Explicit reporting window clips totals, buckets and overload clock.
    const clipped = computeSharedPoolAnalytics({ pools: [pool], resources: [vari], groups: [], links, projects: [projA], window: { start: REF + 90, end: REF + 120 }, scale: 'day' });
    assertMetricsMatchOracle(clipped.resources[0]!.totals, oracleScan({ start: REF + 90, end: REF + 120 }, vari, pool, [source]), 'ventana recortada');
    close(clipped.resources[0]!.totals.capacityUnitMinutes, 0, 'ventana cero');
    assert.equal(clipped.resources[0]!.totals.overloadedClockMinutes, 30);
  });

  it('turnos nocturnos partidos, festivos y DST (primavera/otoño) coinciden con el oráculo independiente', () => {
    // (a) Day split shift (Mon-Fri) + night shift crossing midnight + holiday exception.
    const dayCal: MinuteCalendar = {
      id: 'day',
      name: 'Jornada partida',
      week: Array.from({ length: 7 }, (_, d) => (d >= 1 && d <= 5 ? [{ start: 480, end: 720 }, { start: 780, end: 1020 }] : [])),
      exceptions: [{ date: '2026-11-03', shifts: [], label: 'Festivo' }],
    };
    const nightCal: MinuteCalendar = {
      id: 'night',
      name: 'Turno noche',
      week: Array.from({ length: 7 }, () => [{ start: 1320, end: 1800 }]),
      exceptions: [],
    };
    const pool = makePool('pool-shifts', 'UTC', [dayCal, nightCal], 'day');
    const rDay = shared({ id: 'sr-day', poolId: 'pool-shifts', name: 'Día', kind: 'person', capacityPct: 100, calendarId: null });
    const rNight = shared({ id: 'sr-night', poolId: 'pool-shifts', name: 'Noche', kind: 'person', capacityPct: 100, calendarId: 'night' });

    const start = at('2026-11-02T00:00');
    const plan = plan247(start);
    plan.resources = [localRes('l-day'), localRes('l-night')];
    addTask(plan, 't-day', 2880, 'l-day', 100);
    addTask(plan, 't-night', 2880, 'l-night', 100);
    const proj = inputProject('A', plan);
    const links = [
      validLink('l1', 'A', 'l-day', 'pool-shifts', 'sr-day'),
      validLink('l2', 'A', 'l-night', 'pool-shifts', 'sr-night'),
    ];
    const window = { start, end: start + 2880 };
    const result = computeSharedPoolAnalytics({ pools: [pool], resources: [rDay, rNight], groups: [], links, projects: [proj], scale: 'day' });

    const dayRes = result.resources.find((r) => r.resourceId === 'sr-day')!;
    const nightRes = result.resources.find((r) => r.resourceId === 'sr-night')!;
    assertResourceMatchesOracle(dayRes, oracleScan(window, rDay, pool, [{ linkId: 'l1', projectId: 'A', projectName: 'Proyecto A', plan, schedule: proj.schedule, localResourceId: 'l-day' }]), 'día');
    assertResourceMatchesOracle(nightRes, oracleScan(window, rNight, pool, [{ linkId: 'l2', projectId: 'A', projectName: 'Proyecto A', plan, schedule: proj.schedule, localResourceId: 'l-night' }]), 'noche');

    // Monday 8h; Tuesday is a holiday (0h) → 480 unit-min capacity for the day resource.
    close(dayRes.totals.capacityUnitMinutes, 480, 'día + festivo');
    // Tuesday holiday has zero capacity all day: covered by an unavailable conflict spanning it.
    assert.ok(
      dayRes.conflicts.some(
        (c) => c.kind === 'unavailable' && c.start <= at('2026-11-03T00:00') && c.end >= at('2026-11-04T00:00'),
      ),
    );
    // No capacity window exists at all on Tuesday for the day resource.
    assert.equal(dayRes.segments.some((s) => s.capacityPct > 0 && s.start < at('2026-11-04T00:00') && s.end > at('2026-11-03T00:00')), false);
    // Night shift: 8h per day across 2 days → 960 unit-min (22-06 crossing midnight).
    close(nightRes.totals.capacityUnitMinutes, 960, 'turno nocturno');
    close(nightRes.totals.demandUnitMinutes, 2880, 'demanda nocturna');
    // Night resource has zero capacity during daytime: first demand segment starts at midnight with cap 100.
    assert.equal(nightRes.segments[0]!.start, start);

    // Pool aggregate chronological overload = union of both resources' overload intervals (never double counted).
    const oracleDay = oracleScan(window, rDay, pool, [{ linkId: 'l1', projectId: 'A', projectName: 'Proyecto A', plan, schedule: proj.schedule, localResourceId: 'l-day' }]);
    const oracleNight = oracleScan(window, rNight, pool, [{ linkId: 'l2', projectId: 'A', projectName: 'Proyecto A', plan, schedule: proj.schedule, localResourceId: 'l-night' }]);
    const overloadedMinutes = new Set<number>();
    for (const m of [...oracleDay.minutes, ...oracleNight.minutes]) if (m.dem - m.cap > 1e-8) overloadedMinutes.add(m.at);
    close(result.pools[0]!.overloadedClockMinutes, overloadedMinutes.size, 'unión cronológica de sobrecarga');

    // (b) DST spring forward in Europe/Madrid: local day 2026-03-29 has 23h.
    const madridPool = makePool('pool-madrid', 'Europe/Madrid', [cal247()]);
    const madridRes = shared({ id: 'sr-madrid', poolId: 'pool-madrid', name: 'Madrid', kind: 'person', capacityPct: 100 });
    const springStart = at('2026-03-28T23:00'); // 2026-03-29T00:00 CET
    const springPlan = plan247(springStart);
    springPlan.resources = [localRes('l-m')];
    addTask(springPlan, 't-m', 1380, 'l-m', 100); // 23h continuous
    const springProj = inputProject('M', springPlan);
    const springLinks = [validLink('lm', 'M', 'l-m', 'pool-madrid', 'sr-madrid')];
    const spring = computeSharedPoolAnalytics({ pools: [madridPool], resources: [madridRes], groups: [], links: springLinks, projects: [springProj], scale: 'day' });
    const springOracle = oracleScan({ start: springStart, end: springStart + 1380 }, madridRes, madridPool, [{ linkId: 'lm', projectId: 'M', projectName: 'Proyecto M', plan: springPlan, schedule: springProj.schedule, localResourceId: 'l-m' }]);
    assertResourceMatchesOracle(spring.resources[0]!, springOracle, 'madrid-primavera');
    close(spring.resources[0]!.totals.capacityUnitMinutes, 1380, 'DST primavera 23h');
    close(spring.resources[0]!.totals.demandUnitMinutes, 1380, 'demanda DST primavera');
    close(spring.resources[0]!.totals.excessUnitMinutes, 0, 'sin exceso DST primavera');

    // (c) DST fall back in America/New_York: local day 2026-11-01 has 25h.
    const nyPool = makePool('pool-ny', 'America/New_York', [cal247()]);
    const nyRes = shared({ id: 'sr-ny', poolId: 'pool-ny', name: 'NY', kind: 'person', capacityPct: 100 });
    const fallStart = at('2026-11-01T04:00'); // 2026-11-01T00:00 EDT
    const fallPlan = plan247(fallStart);
    fallPlan.resources = [localRes('l-n')];
    addTask(fallPlan, 't-n', 1500, 'l-n', 100); // 25h continuous
    const fallProj = inputProject('N', fallPlan);
    const fall = computeSharedPoolAnalytics({
      pools: [nyPool],
      resources: [nyRes],
      groups: [],
      links: [validLink('ln', 'N', 'l-n', 'pool-ny', 'sr-ny')],
      projects: [fallProj],
      scale: 'day',
    });
    const fallOracle = oracleScan({ start: fallStart, end: fallStart + 1500 }, nyRes, nyPool, [{ linkId: 'ln', projectId: 'N', projectName: 'Proyecto N', plan: fallPlan, schedule: fallProj.schedule, localResourceId: 'l-n' }]);
    assertResourceMatchesOracle(fall.resources[0]!, fallOracle, 'ny-otoño');
    close(fall.resources[0]!.totals.capacityUnitMinutes, 1500, 'DST otoño 25h');
    close(fall.resources[0]!.totals.excessUnitMinutes, 0, 'sin exceso DST otoño');
  });

  it('enlaces suspendidos, obsoletos, rotos, ausentes, duplicados o con tipo incompatible se listan y no usan capacidad', () => {
    const pool = makePool('pool-1', 'UTC', [cal247()]);
    const good = shared({ id: 'sr-good', poolId: 'pool-1', name: 'Buena', kind: 'person', capacityPct: 100 });
    const other = shared({ id: 'sr-other', poolId: 'pool-1', name: 'Otra', kind: 'person', capacityPct: 100 });

    const planA = plan247(REF);
    planA.resources = [localRes('la', 'person'), localRes('la2', 'person'), localRes('lmat', 'material')];
    addTask(planA, 'ta', 60, 'la', 100);
    addTask(planA, 'ta2', 60, 'la2', 50);
    const planB = plan247(REF);
    planB.resources = [localRes('lb', 'person'), localRes('lb2', 'person')];
    addTask(planB, 'tb', 60, 'lb', 100);
    addTask(planB, 'tb2', 60, 'lb2', 100);
    const projA = inputProject('A', planA);
    const projB = inputProject('B', planB);

    const mk = (
      id: string,
      projectId: string,
      localResourceId: string,
      sharedResourceId: string,
      status: ResourceLinkStatus = 'valid',
      extra: Partial<PoolAnalyticsLink> = {},
    ): PoolAnalyticsLink => ({
      id,
      projectId,
      localResourceId,
      poolId: 'pool-1',
      sharedResourceId,
      status,
      ...extra,
    });

    const links: PoolAnalyticsLink[] = [
      mk('l01-valid', 'A', 'la', 'sr-good'),
      mk('l02-susp', 'B', 'lb', 'sr-good', 'suspended', { statusReason: 'Vacaciones' }),
      mk('l03-stale', 'B', 'lb2', 'sr-good', 'stale'),
      mk('l04-broken', 'A', 'no-local', 'sr-good', 'broken'),
      mk('l05-missing-local', 'A', 'fantasma', 'sr-good'),
      mk('l06-kind', 'A', 'lmat', 'sr-good'),
      mk('l07-missing-res', 'A', 'la', 'sr-no-existe'),
      mk('l08-missing-proj', 'Z', 'la', 'sr-good'),
      mk('l09-dup-shared', 'A', 'la2', 'sr-good'),
      mk('l10-dup-local', 'A', 'la', 'sr-other'),
    ];

    const result = computeSharedPoolAnalytics({
      pools: [pool],
      resources: [good, other],
      groups: [],
      links,
      projects: [projA, projB],
    });

    const codes = Object.fromEntries(result.incompatibleRefs.map((r) => [r.linkId, r.code]));
    assert.deepEqual(codes, {
      'l02-susp': 'suspended-link',
      'l03-stale': 'stale-link',
      'l04-broken': 'broken-link',
      'l05-missing-local': 'missing-local-resource',
      'l06-kind': 'kind-mismatch',
      'l07-missing-res': 'missing-shared-resource',
      'l08-missing-proj': 'missing-project',
      'l09-dup-shared': 'duplicate-link',
      'l10-dup-local': 'duplicate-link',
    });
    const susp = result.incompatibleRefs.find((r) => r.linkId === 'l02-susp')!;
    assert.equal(susp.declaredStatus, 'suspended');
    assert.match(susp.detail, /Vacaciones/);

    // Only l01 contributes demand; suspended/B, stale, missing and duplicate links add nothing.
    const goodRes = result.resources.find((r) => r.resourceId === 'sr-good')!;
    assert.deepEqual(goodRes.validLinkIds, ['l01-valid']);
    assert.deepEqual(goodRes.byProject.map((p) => p.projectId), ['A']);
    close(goodRes.totals.capacityUnitMinutes, 60, 'capacidad sr-good una vez');
    close(goodRes.totals.demandUnitMinutes, 60, 'demanda solo del enlace válido');
    close(goodRes.totals.excessUnitMinutes, 0, 'sin exceso');
    // Idle is 0 here because both are 100 %; B's suspended demand must not appear as conflict.
    assert.equal(goodRes.conflicts.length, 0);

    // sr-other has no demand (duplicate local link does not use its capacity): 100 % idle.
    const otherRes = result.resources.find((r) => r.resourceId === 'sr-other')!;
    close(otherRes.totals.demandUnitMinutes, 0, 'sr-other sin demanda');
    close(otherRes.totals.capacityUnitMinutes, 60, 'sr-other capacidad');
    close(otherRes.totals.idleUnitMinutes, 60, 'sr-other ociosa');

    // Project summary excludes incompatible references.
    assert.deepEqual(result.projectSummaries.find((p) => p.projectId === 'B'), {
      projectId: 'B',
      projectName: 'Proyecto B',
      validLinkCount: 0,
      demandUnitMinutes: 0,
      tasksUsingShared: 0,
    });

    // A valid link whose shared resource is missing from the pool list never invents capacity.
    const onlyGood = computeSharedPoolAnalytics({ pools: [pool], resources: [good], groups: [], links, projects: [projA, projB] });
    assert.equal(onlyGood.incompatibleRefs.find((r) => r.linkId === 'l07-missing-res')?.code, 'missing-shared-resource');
  });

  it('los materiales son inventario no renovable: sin capacidad por intervalo ni doble conteo en grupos RBS', () => {
    const pool = makePool('pool-1', 'UTC', [cal247()]);
    const ana = shared({ id: 'sr-ana', poolId: 'pool-1', name: 'Ana', kind: 'person', capacityPct: 100, groupId: 'g-root' });
    const steel = shared({ id: 'sr-steel', poolId: 'pool-1', name: 'Acero', kind: 'material', unit: 'kg', groupId: 'g-child' });
    const groups = [
      group({ id: 'g-root', poolId: 'pool-1', name: 'Raíz' }),
      group({ id: 'g-child', poolId: 'pool-1', name: 'Hijo', parentId: 'g-root' }),
    ];

    const planA = plan247(REF);
    planA.resources = [localRes('l-steel', 'material', 'Acero local'), localRes('l-ana', 'person')];
    addTask(planA, 't1', 60, 'l-steel', 5);
    addTask(planA, 't2', 60, 'l-steel', 3, { startAt: REF + 60 });
    addTask(planA, 't3', 60, 'l-ana', 100);
    const planB = plan247(REF);
    planB.resources = [localRes('l-steel-b', 'material', 'Acero local B')];
    addTask(planB, 'tb', 120, 'l-steel-b', 2);
    const projA = inputProject('A', planA);
    const projB = inputProject('B', planB);

    const links: PoolAnalyticsLink[] = [
      validLink('l1', 'A', 'l-steel', 'pool-1', 'sr-steel'),
      validLink('l2', 'A', 'l-ana', 'pool-1', 'sr-ana'),
      validLink('l3', 'B', 'l-steel-b', 'pool-1', 'sr-steel'),
    ];

    const result = computeSharedPoolAnalytics({ pools: [pool], resources: [ana, steel], groups, links, projects: [projA, projB] });

    // Materials are never interval-capacity resources.
    assert.deepEqual(result.resources.map((r) => r.resourceId), ['sr-ana']);
    assert.equal(result.materials.length, 1);
    const mat = result.materials[0]!;
    assert.equal(mat.resourceId, 'sr-steel');
    assert.equal(mat.unit, 'kg');
    assert.equal(mat.intervalCapacity, null);
    close(mat.totalQuantity, 10, 'inventario total');
    assert.deepEqual(mat.byProject.map((p) => [p.projectId, p.totalQuantity]), [['A', 8], ['B', 2]]);
    assert.deepEqual(mat.byProject[0]!.entries.map((e) => [e.taskId, e.amount]), [['t1', 5], ['t2', 3]]);

    const poolAgg = result.pools[0]!;
    assert.equal(poolAgg.materialCount, 1);
    assert.deepEqual(poolAgg.materialByUnit, { kg: 10 });
    // Window spans every project task (REF..REF+120), so Ana's 100 % capacity is 120 unit-min.
    close(poolAgg.capacityUnitMinutes, 120, 'pool capacidad solo renovable');

    // Nested group aggregation: unique descendants, material counted once per unit.
    const child = result.groups.find((g) => g.groupId === 'g-child')!;
    const root = result.groups.find((g) => g.groupId === 'g-root')!;
    assert.deepEqual(child.descendantGroupIds, ['g-child']);
    assert.deepEqual(root.descendantGroupIds, ['g-child', 'g-root']);
    assert.deepEqual(child.memberResourceIds, []);
    assert.deepEqual(root.memberResourceIds, ['sr-ana']);
    assert.equal(child.materialCount, 1);
    assert.equal(root.materialCount, 1);
    assert.deepEqual(child.materialByUnit, { kg: 10 });
    assert.deepEqual(root.materialByUnit, { kg: 10 });
    assert.equal(root.renewableCount, 1);
    // Group has no capacity of its own beyond its unique resources.
    close(root.capacityUnitMinutes, 120, 'grupo raíz capacidad');
    close(root.demandUnitMinutes, 60, 'grupo raíz demanda');
    assert.equal(result.groups.every((g) => g.memberResourceIds.length <= 1), true);
    void collectDescendantPoolGroupIds;
  });

  it('conflictos individuales ocultos en agregados RBS y en el pool (sin doble conteo de subgrupos)', () => {
    const pool = makePool('pool-1', 'UTC', [cal247()]);
    const r1 = shared({ id: 'sr-r1', poolId: 'pool-1', name: 'R1', kind: 'person', capacityPct: 100, groupId: 'g-child' });
    const r2 = shared({ id: 'sr-r2', poolId: 'pool-1', name: 'R2', kind: 'person', capacityPct: 100, groupId: 'g-root' });
    const groups = [
      group({ id: 'g-root', poolId: 'pool-1', name: 'Raíz' }),
      group({ id: 'g-child', poolId: 'pool-1', name: 'Hijo', parentId: 'g-root' }),
    ];

    const plan = plan247(REF);
    plan.resources = [localRes('l1'), localRes('l2')];
    addTask(plan, 't1', 60, 'l1', 150); // 150 % on r1 (100 %) => individual overload
    addTask(plan, 't2', 60, 'l2', 50); // 50 % on r2 (100 %) => feasible
    const proj = inputProject('A', plan);
    const links = [
      validLink('l1', 'A', 'l1', 'pool-1', 'sr-r1'),
      validLink('l2', 'A', 'l2', 'pool-1', 'sr-r2'),
    ];

    const result = computeSharedPoolAnalytics({ pools: [pool], resources: [r1, r2], groups, links, projects: [proj] });

    const res1 = result.resources.find((r) => r.resourceId === 'sr-r1')!;
    const res2 = result.resources.find((r) => r.resourceId === 'sr-r2')!;
    close(res1.totals.excessUnitMinutes, 30, 'r1 exceso');
    close(res2.totals.excessUnitMinutes, 0, 'r2 sin exceso');
    assert.equal(res1.conflicts.length, 1);
    assert.equal(res1.conflicts[0]!.kind, 'overallocated');
    assert.deepEqual(res1.conflicts[0]!.projectIds, ['A']);
    assert.equal(res1.conflicts[0]!.contributors[0]!.demandPct, 150);

    const child = result.groups.find((g) => g.groupId === 'g-child')!;
    const root = result.groups.find((g) => g.groupId === 'g-root')!;
    // Child: only r1 → utilization 150 % > 100 % → conflict is NOT hidden.
    close(child.capacityUnitMinutes, 60, 'hijo capacidad');
    close(child.demandUnitMinutes, 90, 'hijo demanda');
    close(child.utilizationPct, 150, 'hijo utilización');
    assert.deepEqual(child.conflictedResourceIds, ['sr-r1']);
    assert.equal(child.hiddenIndividualConflicts, false);

    // Root: r1 + r2 counted once each (capacity 120, demand 120, utilization 100 %) while r1 conflicts → hidden.
    close(root.capacityUnitMinutes, 120, 'raíz capacidad única');
    close(root.demandUnitMinutes, 120, 'raíz demanda única');
    close(root.utilizationPct, 100, 'raíz utilización');
    close(root.excessUnitMinutes, 30, 'raíz exceso');
    assert.deepEqual(root.memberResourceIds, ['sr-r1', 'sr-r2']);
    assert.deepEqual(root.conflictedResourceIds, ['sr-r1']);
    assert.equal(root.hiddenIndividualConflicts, true);
    assert.equal(root.hiddenIndividualConflicts, oracleHiddenConflict(['sr-r1'], 120, 120));

    // Pool aggregate mirrors root (both resources) and flags the hidden conflict.
    const poolAgg = result.pools[0]!;
    close(poolAgg.utilizationPct, 100, 'pool utilización');
    assert.equal(poolAgg.hiddenIndividualConflicts, true);
    assert.equal(poolAgg.overloadedClockMinutes, 60, 'pool sobrecarga cronológica');
    // Each resource contributes 30 unit-min excess; pool excess = 30 (sum of members is 30, not 60).
    close(poolAgg.excessUnitMinutes, 30, 'pool exceso único');
  });

  it('los contornos se aplican por bandas efectivas sin promediar y los buckets horarios/diarios conservan la conservación', () => {
    const pool = makePool('pool-1', 'UTC', [cal247()]);
    const ana = shared({ id: 'sr-ana', poolId: 'pool-1', name: 'Ana', kind: 'person', capacityPct: 100 });
    const plan = plan247(REF);
    plan.resources = [localRes('la')];
    const contour: ResourceContour = {
      kind: 'custom',
      normalized: false,
      bands: [
        { durationMinutes: 60, weight: 0.5 },
        { durationMinutes: 60, weight: 1.5 },
      ],
    };
    addTask(plan, 'ta', 120, 'la', 100, { contour });
    const proj = inputProject('A', plan);
    const links = [validLink('l1', 'A', 'la', 'pool-1', 'sr-ana')];

    const result = computeSharedPoolAnalytics({ pools: [pool], resources: [ana], groups: [], links, projects: [proj], scale: 'hour' });
    const res = result.resources[0]!;

    assert.deepEqual(res.segments.map((s) => [s.start, s.end, s.capacityPct, s.demandPct, s.excessPct]), [
      [REF, REF + 60, 100, 50, 0],
      [REF + 60, REF + 120, 100, 150, 50],
    ]);
    // Total demand preserved: amount * duration = 100 * 120 / 100 = 120 unit-min.
    close(res.totals.demandUnitMinutes, 120, 'demanda con contorno');
    close(res.totals.excessUnitMinutes, 30, 'exceso con contorno');
    close(res.totals.coveredUnitMinutes, 90, 'cubierto con contorno');
    close(res.totals.idleUnitMinutes, 30, 'ocioso con contorno');
    assert.equal(res.totals.overloadedClockMinutes, 60);
    assert.equal(res.conflicts.length, 1);
    const c = res.conflicts[0]!;
    assert.equal(c.start, REF + 60);
    assert.equal(c.end, REF + 120);
    assert.equal(c.hasContour, true);
    assert.equal(c.excessPct, 50);

    // Hour buckets: each hour has its own exact metrics (no averaging across bands).
    assert.equal(res.buckets.length, 2);
    close(res.buckets[0]!.demandUnitMinutes, 30, 'bucket 0 demanda');
    close(res.buckets[0]!.excessUnitMinutes, 0, 'bucket 0 exceso');
    close(res.buckets[1]!.demandUnitMinutes, 90, 'bucket 1 demanda');
    close(res.buckets[1]!.excessUnitMinutes, 30, 'bucket 1 exceso');
    assert.equal(res.buckets[1]!.hasIntraBucketOverload, true);
    assert.equal(res.byProject[0]!.demandUnitMinutes, 120);
    assert.equal(res.byProject[0]!.peakDemandPct, 150);

    // Day buckets over a multi-day window conserve totals exactly.
    const longPlan = plan247(REF);
    longPlan.resources = [localRes('la')];
    addTask(longPlan, 'long', 1500, 'la', 100);
    const longProj = inputProject('L', longPlan);
    const long = computeSharedPoolAnalytics({
      pools: [pool],
      resources: [ana],
      groups: [],
      links: [validLink('ll', 'L', 'la', 'pool-1', 'sr-ana')],
      projects: [longProj],
      scale: 'day',
    });
    const longRes = long.resources[0]!;
    const sumCap = longRes.buckets.reduce((s, b) => s + b.capacityUnitMinutes, 0);
    const sumDem = longRes.buckets.reduce((s, b) => s + b.demandUnitMinutes, 0);
    close(sumCap, longRes.totals.capacityUnitMinutes, 'conservación capacidad buckets');
    close(sumDem, longRes.totals.demandUnitMinutes, 'conservación demanda buckets');
    close(sumDem, 1500, 'demanda conservada');
    assert.ok(longRes.buckets.length >= 2);
    assert.equal(longRes.buckets.every((b) => b.zeroCapacity === false), true);
    // The bucket task ids are qualified JSON tuple keys, never bare local ids.
    assert.deepEqual(longRes.buckets[0]!.taskIds, [taskKeyOf('L', 'long')]);
  });

  it('la duración cronológica de sobrecarga difiere del exceso ponderado con capacidad reducida', () => {
    const pool = makePool('pool-1', 'UTC', [cal247()]);
    const half = shared({ id: 'sr-half', poolId: 'pool-1', name: 'Media jornada', kind: 'person', capacityPct: 50 });
    const plan = plan247(REF);
    plan.resources = [localRes('la')];
    addTask(plan, 'ta', 60, 'la', 25); // 25 % ≤ 50 % → feasible
    addTask(plan, 'tb', 60, 'la', 50, { startAt: REF + 60 }); // 50 % = 50 % → feasible
    addTask(plan, 'tc', 60, 'la', 100, { startAt: REF + 120 }); // 100 % vs 50 % → excess 50 % × 60 min = 30 weighted, 60 clock
    const proj = inputProject('A', plan);
    const result = computeSharedPoolAnalytics({
      pools: [pool],
      resources: [half],
      groups: [],
      links: [validLink('l1', 'A', 'la', 'pool-1', 'sr-half')],
      projects: [proj],
      scale: 'hour',
    });
    const res = result.resources[0]!;
    close(res.totals.excessUnitMinutes, 30, 'exceso ponderado');
    assert.equal(res.totals.overloadedClockMinutes, 60, 'minutos cronológicos sobrecargados');
    close(res.totals.demandUnitMinutes, 105, 'demanda total');
    close(res.totals.capacityUnitMinutes, 90, 'capacidad total');
    close(res.totals.coveredUnitMinutes, 75, 'cubierta total');
    close(res.totals.idleUnitMinutes, 15, 'ociosa (50 % libre en la primera hora)');
    close(res.totals.utilizationPct, (105 / 90) * 100, 'utilización');
    assert.equal(res.conflicts.length, 1);
    assert.equal(res.conflicts[0]!.start, REF + 120);
    assert.equal(res.conflicts[0]!.clockMinutes, 60);
    assert.equal(res.conflicts[0]!.excessUnitMinutes, 30);
    assert.equal(res.conflicts[0]!.kind, 'overallocated');
  });

  it('periodo sin demanda pero con capacidad muestra ociosidad y no inventa conflictos', () => {
    const pool = makePool('pool-1', 'UTC', [cal247()]);
    const idle = shared({ id: 'sr-idle', poolId: 'pool-1', name: 'Ocioso', kind: 'equipment', capacityPct: 100 });
    const plan = plan247(REF);
    plan.resources = [localRes('la', 'equipment')];
    addTask(plan, 'ta', 60, 'la', 100);
    const proj = inputProject('A', plan);
    const result = computeSharedPoolAnalytics({
      pools: [pool],
      resources: [idle],
      groups: [],
      links: [validLink('l1', 'A', 'la', 'pool-1', 'sr-idle')],
      projects: [proj],
      window: { start: REF - 120, end: REF + 180 },
      scale: 'hour',
    });
    const res = result.resources[0]!;
    close(res.totals.capacityUnitMinutes, 300, 'capacidad ventana');
    close(res.totals.demandUnitMinutes, 60, 'demanda');
    close(res.totals.idleUnitMinutes, 240, 'ociosa');
    close(res.totals.utilizationPct, 20, 'utilización');
    assert.equal(res.conflicts.length, 0);
    assert.equal(res.byProject[0]!.firstDemand, REF);
    assert.equal(res.byProject[0]!.lastDemand, REF + 60);
    assert.deepEqual(res.segments.map((s) => [s.start, s.end, s.capacityPct, s.demandPct]), [
      [REF - 120, REF, 100, 0],
      [REF, REF + 60, 100, 100],
      [REF + 60, REF + 180, 100, 0],
    ]);
    assert.equal(res.buckets.every((b) => b.zeroCapacity === false), true);
    assert.equal(res.buckets.some((b) => b.overloadedClockMinutes > 0), false);
  });

  it('pool sin recursos y proyecto sin enlaces no rompen la analítica ni duplican capacidad', () => {
    const pool = makePool('pool-empty', 'UTC', [cal247()]);
    const plan = plan247(REF);
    plan.resources = [localRes('la')];
    addTask(plan, 'ta', 60, 'la', 100);
    const proj = inputProject('A', plan);
    const result: SharedPoolAnalyticsResult = computeSharedPoolAnalytics({
      pools: [pool],
      resources: [],
      groups: [group({ id: 'g', poolId: 'pool-empty', name: 'Vacío' })],
      links: [],
      projects: [proj],
      window: { start: REF, end: REF + 60 },
      scale: 'hour',
    });
    assert.equal(result.resources.length, 0);
    assert.equal(result.materials.length, 0);
    assert.equal(result.pools.length, 1);
    close(result.pools[0]!.capacityUnitMinutes, 0, 'pool vacío capacidad');
    close(result.pools[0]!.demandUnitMinutes, 0, 'pool vacío demanda');
    assert.equal(result.pools[0]!.hiddenIndividualConflicts, false);
    assert.equal(result.groups.length, 1);
    assert.equal(result.groups.length === 1 && (result.groups[0] as PoolGroupAggregationResult).memberResourceIds.length === 0, true);
    assert.equal(result.incompatibleRefs.length, 0);
    close(result.totals.capacityUnitMinutes, 0, 'totales vacíos');
    assert.deepEqual(result.projectSummaries, [
      { projectId: 'A', projectName: 'Proyecto A', validLinkCount: 0, demandUnitMinutes: 0, tasksUsingShared: 0 },
    ]);
    // No conflicts and no NaN/Infinity utilization when capacity is zero.
    assert.equal(result.totals.utilizationPct, null);
    assert.equal(result.resources.every((r) => r.conflicts.length === 0), true);
    void (null as unknown as PoolResourceConflict);
  });
});
