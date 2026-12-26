import { CalendarIndex, ProjectClock } from './professional-calendar.js';
import { CAPACITY_EPSILON } from './professional-capacity.js';
import { expandAssignmentDemandSegments } from './professional-contours.js';
import type { MinuteSchedule } from './professional-scheduler.js';
import {
  MINUTES_PER_DAY,
  type Interval,
  type MinuteResource,
  type MinuteTask,
  type ProfessionalPlan,
  type ResourceContour,
} from './professional-types.js';
import { collectDescendantGroupIds, resourcesInGroup } from './resource-rbs.js';

export type BucketScale = 'hour' | 'day' | 'week' | 'month';

/**
 * Exact unit-time metrics over a half-open UTC epoch minute interval.
 * All `*UnitMinutes` values are weighted integrals ∫ (pct/100) dt — NOT wall-clock minutes when pct ≠ 100%.
 * Wall-clock duration of overload is reported separately in `overloadedClockMinutes`.
 */
export interface ResourceMetrics {
  capacityUnitMinutes: number;
  demandUnitMinutes: number;
  coveredUnitMinutes: number;
  excessUnitMinutes: number;
  idleUnitMinutes: number;
  overloadedClockMinutes: number;
  peakDemandPct: number;
  peakExcessPct: number;
  /** null when capacityUnitMinutes === 0 (never Infinity or NaN). */
  utilizationPct: number | null;
}

export interface TimeBucket extends ResourceMetrics {
  start: number;
  end: number;
  label: string;
  hasIntraBucketOverload: boolean;
  zeroCapacity: boolean;
  taskIds: string[];
}

export type ConflictKind =
  | 'overallocated'
  | 'unavailable'
  | 'constraint'
  | 'infeasible-proven'
  | 'unresolved'
  | 'budget-exhausted';

export interface ResourceConflictDetail {
  id: string;
  kind: ConflictKind;
  resourceId: string;
  resourceName: string;
  start: number;
  end: number;
  capacityPct: number;
  demandPct: number;
  excessPct: number;
  excessUnitMinutes: number;
  clockMinutes: number;
  taskIds: string[];
  taskTitles: string[];
  cause: string;
  hasContour: boolean;
  hasManualOrHardConstraint: boolean;
}

export interface AvailabilityIssue {
  resourceId: string;
  resourceName: string;
  kind: 'overlap' | 'contradictory-capacity' | 'zero-capacity';
  interval: Interval;
  detail: string;
}

export interface RbsGroupAggregation extends ResourceMetrics {
  groupId: string;
  groupName: string;
  /** Unique renewable descendant resources (no double counting across nested subgroups). */
  renewableCount: number;
  activeRenewableCount: number;
  materialCount: number;
  serviceCount: number;
  conflictedResourceIds: string[];
  /** True when the group aggregate looks feasible (excess === 0 or utilization <= 100%) yet individual resources conflict. */
  hiddenIndividualConflicts: boolean;
  /** Summed material quantities grouped by unit (never mixed across incompatible units). */
  materialByUnit: Record<string, number>;
}

export interface ResourceIntervalSegment extends Interval {
  capacityPct: number;
  demandPct: number;
  taskIds: string[];
}

export interface ResourceHistogramResult {
  resourceId: string;
  resourceName: string;
  kind: MinuteResource['kind'];
  window: Interval;
  scale: BucketScale;
  totals: ResourceMetrics;
  segments: ResourceIntervalSegment[];
  buckets: TimeBucket[];
  conflicts: ResourceConflictDetail[];
}

export interface GroupHistogramResult {
  groupId: string;
  groupName: string;
  window: Interval;
  scale: BucketScale;
  aggregation: RbsGroupAggregation;
  buckets: TimeBucket[];
  memberResults: ResourceHistogramResult[];
}

export const EMPTY_METRICS: ResourceMetrics = {
  capacityUnitMinutes: 0,
  demandUnitMinutes: 0,
  coveredUnitMinutes: 0,
  excessUnitMinutes: 0,
  idleUnitMinutes: 0,
  overloadedClockMinutes: 0,
  peakDemandPct: 0,
  peakExcessPct: 0,
  utilizationPct: null,
};

function computeUtilization(demandUnitMinutes: number, capacityUnitMinutes: number): number | null {
  if (capacityUnitMinutes <= CAPACITY_EPSILON) return null;
  return (demandUnitMinutes / capacityUnitMinutes) * 100;
}

/** Checks a resource's availability overrides for overlaps, contradictory capacities, or zero-capacity spans. */
export function detectAvailabilityIssues(resources: readonly MinuteResource[]): AvailabilityIssue[] {
  const issues: AvailabilityIssue[] = [];
  for (const r of resources) {
    if (r.kind === 'material' || !r.availability.length) continue;
    const sorted = [...r.availability].sort((a, b) => a.start - b.start || a.end - b.end);
    for (let i = 0; i < sorted.length; i++) {
      const cur = sorted[i]!;
      if (cur.capacityPct === 0) {
        issues.push({
          resourceId: r.id,
          resourceName: r.name,
          kind: 'zero-capacity',
          interval: { start: cur.start, end: cur.end },
          detail: 'Periodo de disponibilidad cero (ausencia o parada planificada).',
        });
      }
      for (let j = i + 1; j < sorted.length && sorted[j]!.start < cur.end; j++) {
        const next = sorted[j]!;
        const ov: Interval = { start: Math.max(cur.start, next.start), end: Math.min(cur.end, next.end) };
        if (ov.end <= ov.start) continue;
        const diff = Math.abs(cur.capacityPct - next.capacityPct) > CAPACITY_EPSILON;
        issues.push({
          resourceId: r.id,
          resourceName: r.name,
          kind: diff ? 'contradictory-capacity' : 'overlap',
          interval: ov,
          detail: diff
            ? `Intervalos solapados con capacidades distintas (${cur.capacityPct}% frente a ${next.capacityPct}%).`
            : `Intervalos de disponibilidad duplicados (${cur.capacityPct}%).`,
        });
      }
    }
  }
  return issues;
}

/** Computes the exact UTC-aligned bucket boundaries covering [window.start, window.end) in the plan time zone. */
export function buildBucketRanges(window: Interval, scale: BucketScale, timeZone: string): Array<Interval & { label: string }> {
  if (window.end <= window.start) return [];
  const clock = new ProjectClock(timeZone);
  const out: Array<Interval & { label: string }> = [];
  const MAX_BUCKETS = 400;

  if (scale === 'hour') {
    let cur = Math.floor(window.start / 60) * 60;
    while (cur < window.end && out.length < MAX_BUCKETS) {
      const end = cur + 60;
      const txt = clock.localText(cur); // YYYY-MM-DDTHH:MM
      out.push({ start: Math.max(cur, window.start), end: Math.min(end, window.end), label: `${txt.slice(8, 10)}/${txt.slice(5, 7)} ${txt.slice(11, 13)}:00` });
      cur = end;
    }
    return out;
  }

  if (scale === 'day') {
    let cur = Math.floor(window.start / MINUTES_PER_DAY) * MINUTES_PER_DAY;
    while (cur < window.end && out.length < MAX_BUCKETS) {
      const end = cur + MINUTES_PER_DAY;
      const txt = clock.localText(cur);
      out.push({ start: Math.max(cur, window.start), end: Math.min(end, window.end), label: txt.slice(0, 10) });
      cur = end;
    }
    return out;
  }

  if (scale === 'week') {
    const startDay = Math.floor(window.start / MINUTES_PER_DAY);
    const utcDow = ((startDay + 4) % 7 + 7) % 7; // 0=Mon..6=Sun
    let cur = (startDay - utcDow) * MINUTES_PER_DAY;
    while (cur < window.end && out.length < MAX_BUCKETS) {
      const end = cur + 7 * MINUTES_PER_DAY;
      const txt = clock.localText(Math.max(cur, window.start));
      out.push({ start: Math.max(cur, window.start), end: Math.min(end, window.end), label: `Sem ${txt.slice(8, 10)}/${txt.slice(5, 7)}` });
      cur = end;
    }
    return out;
  }

  // scale === 'month'
  const firstTxt = clock.localText(window.start);
  let y = Number(firstTxt.slice(0, 4));
  let m = Number(firstTxt.slice(5, 7));
  while (out.length < MAX_BUCKETS) {
    const nextY = m === 12 ? y + 1 : y;
    const nextM = m === 12 ? 1 : m + 1;
    const monthStart = Math.floor(Date.UTC(y, m - 1, 1, 0, 0) / 60000);
    const monthEnd = Math.floor(Date.UTC(nextY, nextM - 1, 1, 0, 0) / 60000);
    if (monthStart >= window.end) break;
    if (monthEnd > window.start) {
      out.push({
        start: Math.max(monthStart, window.start),
        end: Math.min(monthEnd, window.end),
        label: `${y}-${String(m).padStart(2, '0')}`,
      });
    }
    y = nextY;
    m = nextM;
  }
  return out;
}

interface SweepEvent { at: number; capDelta?: number; demDelta?: number; taskId?: string }

/** Computes exact sparse interval segments, totals, buckets, and conflict details for one renewable resource. */
export function computeResourceHistogram(
  plan: ProfessionalPlan,
  schedule: MinuteSchedule,
  resourceId: string,
  options: { window?: Interval; scale?: BucketScale; calendar?: CalendarIndex } = {},
): ResourceHistogramResult | null {
  const resource = plan.resources.find((r) => r.id === resourceId);
  if (!resource) return null;
  let minStart = schedule.start;
  for (const t of schedule.byTask.values()) if (t.start < minStart) minStart = t.start;
  const window: Interval = options.window ?? { start: minStart, end: Math.max(minStart, schedule.finish) };
  const scale: BucketScale = options.scale ?? 'day';

  if (resource.kind === 'material') {
    return {
      resourceId: resource.id,
      resourceName: resource.name,
      kind: resource.kind,
      window,
      scale,
      totals: { ...EMPTY_METRICS },
      segments: [],
      buckets: [],
      conflicts: [],
    };
  }

  const calendar = options.calendar ?? new CalendarIndex(plan.timeZone, plan.calendars);
  const taskById = new Map(plan.tasks.map((t) => [t.id, t]));
  const events: SweepEvent[] = [];

  for (const task of plan.tasks) {
    const timing = schedule.byTask.get(task.id);
    if (!timing || timing.summary) continue;
    for (const asg of task.assignments) {
      if (asg.resourceId !== resource.id) continue;
      const segs = asg.contour
        ? expandAssignmentDemandSegments(timing.segments, asg.amount, asg.contour as ResourceContour, { omitZero: true })
        : timing.segments.map((s) => ({ start: s.start, end: s.end, amountPct: asg.amount, bandIndex: 0 }));
      for (const s of segs) {
        const from = Math.max(window.start, s.start);
        const to = Math.min(window.end, s.end);
        if (from >= to || s.amountPct <= CAPACITY_EPSILON) continue;
        events.push({ at: from, demDelta: s.amountPct, taskId: task.id }, { at: to, demDelta: -s.amountPct, taskId: task.id });
      }
    }
  }

  if (window.end > window.start) {
    const firstDay = Math.floor(window.start / MINUTES_PER_DAY);
    const lastDay = Math.floor((window.end - 1) / MINUTES_PER_DAY);
    for (let day = firstDay; day <= lastDay; day++) {
      for (const part of calendar.capacity(resource, plan.calendarId, day)) {
        const from = Math.max(window.start, part.start);
        const to = Math.min(window.end, part.end);
        if (from >= to || part.capacityPct <= CAPACITY_EPSILON) continue;
        events.push({ at: from, capDelta: part.capacityPct }, { at: to, capDelta: -part.capacityPct });
      }
    }
  }

  events.sort((a, b) => a.at - b.at);
  const segments: ResourceIntervalSegment[] = [];
  const active = new Map<string, number>();
  let cap = 0;
  let dem = 0;

  let capacityUnitMinutes = 0;
  let demandUnitMinutes = 0;
  let coveredUnitMinutes = 0;
  let excessUnitMinutes = 0;
  let idleUnitMinutes = 0;
  let overloadedClockMinutes = 0;
  let peakDemandPct = 0;
  let peakExcessPct = 0;

  for (let i = 0; i < events.length;) {
    const at = events[i]!.at;
    do {
      const ev = events[i++]!;
      if (ev.capDelta !== undefined) cap += ev.capDelta;
      if (ev.demDelta !== undefined && ev.taskId) {
        dem += ev.demDelta;
        const nextVal = (active.get(ev.taskId) ?? 0) + ev.demDelta;
        if (nextVal <= CAPACITY_EPSILON) active.delete(ev.taskId);
        else active.set(ev.taskId, nextVal);
      }
    } while (events[i]?.at === at);
    if (Math.abs(cap) < CAPACITY_EPSILON) cap = 0;
    if (!active.size || Math.abs(dem) < CAPACITY_EPSILON) dem = 0;
    const end = events[i]?.at;
    if (end === undefined || end <= at || (cap <= 0 && dem <= 0)) continue;

    const dt = end - at;
    const covered = Math.min(dem, cap);
    const excess = Math.max(0, dem - cap);
    const idle = Math.max(0, cap - dem);

    capacityUnitMinutes += (dt * cap) / 100;
    demandUnitMinutes += (dt * dem) / 100;
    coveredUnitMinutes += (dt * covered) / 100;
    excessUnitMinutes += (dt * excess) / 100;
    idleUnitMinutes += (dt * idle) / 100;
    if (excess > CAPACITY_EPSILON) overloadedClockMinutes += dt;
    if (dem > peakDemandPct) peakDemandPct = dem;
    if (excess > peakExcessPct) peakExcessPct = excess;

    const taskIds = [...active.keys()].sort();
    const prev = segments.at(-1);
    if (
      prev &&
      prev.end === at &&
      Math.abs(prev.capacityPct - cap) < CAPACITY_EPSILON &&
      Math.abs(prev.demandPct - dem) < CAPACITY_EPSILON &&
      prev.taskIds.length === taskIds.length &&
      prev.taskIds.every((id, k) => id === taskIds[k])
    ) {
      prev.end = end;
    } else {
      segments.push({ start: at, end, capacityPct: cap, demandPct: dem, taskIds });
    }
  }

  const bucketDefs = buildBucketRanges(window, scale, plan.timeZone);
  const buckets = aggregateSegmentsIntoBuckets(segments, bucketDefs);

  const conflicts: ResourceConflictDetail[] = [];
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i]!;
    const excessPct = s.demandPct - s.capacityPct;
    if (excessPct <= CAPACITY_EPSILON) continue;
    const taskObjs = s.taskIds.map((id) => taskById.get(id)).filter((t): t is MinuteTask => Boolean(t));
    const hasContour = taskObjs.some((t) =>
      t.assignments.some((a) => a.resourceId === resource.id && a.contour && a.contour.kind !== 'flat'),
    );
    const hasManualOrHardConstraint = taskObjs.some(
      (t) => t.manual !== null || ['MSO', 'MFO', 'SNLT', 'FNLT'].includes(t.constraint.kind),
    );
    const kind: ConflictKind = s.capacityPct <= CAPACITY_EPSILON ? 'unavailable' : 'overallocated';
    conflicts.push({
      id: `${resource.id}:${s.start}-${s.end}`,
      kind,
      resourceId: resource.id,
      resourceName: resource.name,
      start: s.start,
      end: s.end,
      capacityPct: s.capacityPct,
      demandPct: s.demandPct,
      excessPct,
      excessUnitMinutes: ((s.end - s.start) * excessPct) / 100,
      clockMinutes: s.end - s.start,
      taskIds: s.taskIds,
      taskTitles: taskObjs.map((t) => t.title),
      cause: kind === 'unavailable'
        ? 'Demanda programada durante indisponibilidad o capacidad cero del recurso.'
        : hasContour
          ? 'Pico de perfil variable (ResourceContour) o solapamiento de tareas.'
          : hasManualOrHardConstraint
            ? 'Solapamiento con tarea manual o restricción temporal fuerte.'
            : 'Solapamiento simultáneo de tareas sobre capacidad limitada.',
      hasContour,
      hasManualOrHardConstraint,
    });
  }

  return {
    resourceId: resource.id,
    resourceName: resource.name,
    kind: resource.kind,
    window,
    scale,
    totals: {
      capacityUnitMinutes,
      demandUnitMinutes,
      coveredUnitMinutes,
      excessUnitMinutes,
      idleUnitMinutes,
      overloadedClockMinutes,
      peakDemandPct,
      peakExcessPct,
      utilizationPct: computeUtilization(demandUnitMinutes, capacityUnitMinutes),
    },
    segments,
    buckets,
    conflicts,
  };
}

/** Aggregates exact interval segments into non-overlapping buckets while preserving conservation invariants. */
export function aggregateSegmentsIntoBuckets(
  segments: readonly ResourceIntervalSegment[],
  bucketDefs: ReadonlyArray<Interval & { label: string }>,
): TimeBucket[] {
  let segIdx = 0;
  return bucketDefs.map((def) => {
    while (segIdx < segments.length && segments[segIdx]!.end <= def.start) segIdx++;
    let capU = 0;
    let demU = 0;
    let covU = 0;
    let excU = 0;
    let idleU = 0;
    let overClock = 0;
    let peakDem = 0;
    let peakExc = 0;
    const tasks = new Set<string>();
    for (let i = segIdx; i < segments.length && segments[i]!.start < def.end; i++) {
      const s = segments[i]!;
      const from = Math.max(def.start, s.start);
      const to = Math.min(def.end, s.end);
      if (to <= from) continue;
      const dt = to - from;
      const exc = Math.max(0, s.demandPct - s.capacityPct);
      capU += (dt * s.capacityPct) / 100;
      demU += (dt * s.demandPct) / 100;
      covU += (dt * Math.min(s.demandPct, s.capacityPct)) / 100;
      excU += (dt * exc) / 100;
      idleU += (dt * Math.max(0, s.capacityPct - s.demandPct)) / 100;
      if (exc > CAPACITY_EPSILON) overClock += dt;
      if (s.demandPct > peakDem) peakDem = s.demandPct;
      if (exc > peakExc) peakExc = exc;
      for (const id of s.taskIds) tasks.add(id);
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
      utilizationPct: computeUtilization(demU, capU),
      hasIntraBucketOverload: excU > CAPACITY_EPSILON,
      zeroCapacity: capU <= CAPACITY_EPSILON,
      taskIds: [...tasks].sort(),
    };
  });
}

/**
 * Aggregates an RBS group strictly over unique descendant resources (never double counts nested subgroups).
 * Explicitly flags `hiddenIndividualConflicts` when aggregate utilization <= 100% hides individual resource overload.
 */
export function computeRbsGroupHistogram(
  plan: ProfessionalPlan,
  schedule: MinuteSchedule,
  groupId: string,
  options: {
    window?: Interval;
    scale?: BucketScale;
    calendar?: CalendarIndex;
    _memberCache?: Map<string, ResourceHistogramResult | null>;
    _materialQtyCache?: Map<string, number>;
    _bucketDefs?: ReturnType<typeof buildBucketRanges>;
  } = {},
): GroupHistogramResult | null {
  const group = (plan.resourceGroups ?? []).find((g) => g.id === groupId);
  if (!group) return null;
  const calendar = options.calendar ?? new CalendarIndex(plan.timeZone, plan.calendars);
  const members = resourcesInGroup(plan, groupId);
  const uniqueMembers = [...new Map(members.map((m) => [m.id, m])).values()];
  const scale: BucketScale = options.scale ?? 'day';
  let window = options.window;
  if (!window) {
    let minStart = schedule.start;
    for (const t of schedule.byTask.values()) if (t.start < minStart) minStart = t.start;
    window = { start: minStart, end: Math.max(minStart, schedule.finish) };
  }

  const memberResults: ResourceHistogramResult[] = [];
  const materialByUnit: Record<string, number> = {};
  let renewableCount = 0;
  let activeRenewableCount = 0;
  let materialCount = 0;
  let serviceCount = 0;
  const conflictedResourceIds: string[] = [];

  for (const m of uniqueMembers) {
    if (m.kind === 'material') {
      materialCount++;
      let qty: number;
      if (options._materialQtyCache?.has(m.id)) {
        qty = options._materialQtyCache.get(m.id)!;
      } else {
        qty = 0;
        for (const task of plan.tasks) {
          const timing = schedule.byTask.get(task.id);
          if (!timing || timing.summary) continue;
          if (timing.start >= window.start && timing.start <= window.end) {
            for (const a of task.assignments) if (a.resourceId === m.id) qty += a.amount;
          }
        }
        options._materialQtyCache?.set(m.id, qty);
      }
      if (qty > 0) materialByUnit[m.unit || 'u'] = (materialByUnit[m.unit || 'u'] ?? 0) + qty;
      continue;
    }
    if (m.kind === 'service') serviceCount++;
    renewableCount++;
    if (m.active !== false) activeRenewableCount++;
    let res: ResourceHistogramResult | null;
    if (options._memberCache?.has(m.id)) {
      res = options._memberCache.get(m.id)!;
    } else {
      res = computeResourceHistogram(plan, schedule, m.id, { window, scale, calendar });
      options._memberCache?.set(m.id, res);
    }
    if (res) {
      memberResults.push(res);
      if (res.totals.excessUnitMinutes > CAPACITY_EPSILON) conflictedResourceIds.push(m.id);
    }
  }

  let capU = 0;
  let demU = 0;
  let covU = 0;
  let excU = 0;
  let idleU = 0;
  let overClock = 0;
  let peakDem = 0;
  let peakExc = 0;

  const bucketDefs = options._bucketDefs ?? buildBucketRanges(window, scale, plan.timeZone);
  const buckets: TimeBucket[] = bucketDefs.map((def, bi) => {
    let bCap = 0;
    let bDem = 0;
    let bCov = 0;
    let bExc = 0;
    let bIdle = 0;
    let bOver = 0;
    let bPeakDem = 0;
    let bPeakExc = 0;
    const bTasks = new Set<string>();
    for (const mr of memberResults) {
      const mb = mr.buckets[bi];
      if (!mb) continue;
      bCap += mb.capacityUnitMinutes;
      bDem += mb.demandUnitMinutes;
      bCov += mb.coveredUnitMinutes;
      bExc += mb.excessUnitMinutes;
      bIdle += mb.idleUnitMinutes;
      bOver = Math.max(bOver, mb.overloadedClockMinutes);
      bPeakDem += mb.peakDemandPct;
      bPeakExc += mb.peakExcessPct;
      for (const tid of mb.taskIds) bTasks.add(tid);
    }
    capU += bCap;
    demU += bDem;
    covU += bCov;
    excU += bExc;
    idleU += bIdle;
    overClock += bOver;
    if (bPeakDem > peakDem) peakDem = bPeakDem;
    if (bPeakExc > peakExc) peakExc = bPeakExc;
    return {
      start: def.start,
      end: def.end,
      label: def.label,
      capacityUnitMinutes: bCap,
      demandUnitMinutes: bDem,
      coveredUnitMinutes: bCov,
      excessUnitMinutes: bExc,
      idleUnitMinutes: bIdle,
      overloadedClockMinutes: bOver,
      peakDemandPct: bPeakDem,
      peakExcessPct: bPeakExc,
      utilizationPct: computeUtilization(bDem, bCap),
      hasIntraBucketOverload: bExc > CAPACITY_EPSILON,
      zeroCapacity: bCap <= CAPACITY_EPSILON,
      taskIds: [...bTasks].sort(),
    };
  });

  const utilizationPct = computeUtilization(demU, capU);
  const hiddenIndividualConflicts = conflictedResourceIds.length > 0 && (utilizationPct === null || utilizationPct <= 100 + CAPACITY_EPSILON);

  return {
    groupId: group.id,
    groupName: group.name,
    window,
    scale,
    aggregation: {
      groupId: group.id,
      groupName: group.name,
      capacityUnitMinutes: capU,
      demandUnitMinutes: demU,
      coveredUnitMinutes: covU,
      excessUnitMinutes: excU,
      idleUnitMinutes: idleU,
      overloadedClockMinutes: overClock,
      peakDemandPct: peakDem,
      peakExcessPct: peakExc,
      utilizationPct,
      renewableCount,
      activeRenewableCount,
      materialCount,
      serviceCount,
      conflictedResourceIds,
      hiddenIndividualConflicts,
      materialByUnit,
    },
    buckets,
    memberResults,
  };
}

/** Computes all RBS group aggregations (safe against nested double-counting, caching per-resource histograms once). */
export function computeAllGroupAggregations(
  plan: ProfessionalPlan,
  schedule: MinuteSchedule,
  options: { window?: Interval; scale?: BucketScale } = {},
): RbsGroupAggregation[] {
  const groups = plan.resourceGroups ?? [];
  if (!groups.length) return [];
  const calendar = new CalendarIndex(plan.timeZone, plan.calendars);
  const scale: BucketScale = options.scale ?? 'day';
  let window = options.window;
  if (!window) {
    let minStart = schedule.start;
    for (const t of schedule.byTask.values()) if (t.start < minStart) minStart = t.start;
    window = { start: minStart, end: Math.max(minStart, schedule.finish) };
  }
  const _memberCache = new Map<string, ResourceHistogramResult | null>();
  const _materialQtyCache = new Map<string, number>();
  const _bucketDefs = buildBucketRanges(window, scale, plan.timeZone);
  return groups
    .map((g) => computeRbsGroupHistogram(plan, schedule, g.id, { window, scale, calendar, _memberCache, _materialQtyCache, _bucketDefs })?.aggregation)
    .filter((a): a is RbsGroupAggregation => Boolean(a));
}

/** Utility: returns true if `groupA` is an ancestor of or equal to `groupB`. */
export function isGroupAncestor(plan: Pick<ProfessionalPlan, 'resourceGroups'>, groupA: string, groupB: string): boolean {
  return collectDescendantGroupIds(plan.resourceGroups ?? [], groupA).has(groupB);
}
