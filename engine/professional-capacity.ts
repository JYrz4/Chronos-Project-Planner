import { CalendarIndex, mergeIntervals, WorkAxis } from './professional-calendar.js';
import { expandAssignmentDemandSegments } from './professional-contours.js';
import { seriesIndex } from './recurrence-model.js';
import { effectiveTaskDuration, placeWithCuts, type SplitAxis } from './professional-splits.js';
import type { MinuteSchedule } from './professional-scheduler.js';
import {
  HORIZON_MINUTES,
  MAX_INSTANT,
  MIN_INSTANT,
  MINUTES_PER_DAY,
  planningFloor,
  planningOrigin,
  type Interval,
  type MinuteDependency,
  type MinuteResource,
  type ProfessionalPlan,
  type ResourceContour,
} from './professional-types.js';

export const CAPACITY_EPSILON = 1e-8;

export type LevelingStatus =
  | 'optimal-proven'
  | 'feasible-heuristic'
  | 'partial-residual'
  | 'infeasible-under-policy'
  | 'no-solution-found'
  | 'budget-exhausted'
  | 'cancelled';

export interface LevelingPolicy {
  direction: 'auto' | 'forward' | 'backward';
  withinSlackOnly: boolean;
  allowDelayFinish: boolean;
  allowAdvanceStart: boolean;
  allowSplits: boolean;
  maxSplitsPerTask: number;
  minSegmentMinutes: number;
  minGapMinutes: number;
  protectExistingCuts: boolean;
  splitVsDelay: 'delay-first' | 'split-first';
  respectPriority: boolean;
  protectManual: boolean;
  protectHardConstraints: boolean;
  protectedTaskIds: string[];
  selectedResourceIds: string[] | null;
  window: Interval | null;
  order: 'priority-standard' | 'standard' | 'id-only';
  timeBudgetMs: number;
  maxAttempts: number;
  seed: number;
}

export const DEFAULT_LEVELING_POLICY: LevelingPolicy = {
  direction: 'auto',
  withinSlackOnly: false,
  allowDelayFinish: true,
  allowAdvanceStart: true,
  allowSplits: false,
  maxSplitsPerTask: 2,
  minSegmentMinutes: 60,
  minGapMinutes: 15,
  protectExistingCuts: true,
  splitVsDelay: 'delay-first',
  respectPriority: true,
  protectManual: true,
  protectHardConstraints: true,
  protectedTaskIds: [],
  selectedResourceIds: null,
  window: null,
  order: 'priority-standard',
  timeBudgetMs: 2500,
  maxAttempts: 64,
  seed: 0,
};

export interface ProfileInterval extends Interval {
  capacityPct: number;
  loadPct: number;
  taskIds: string[];
}

export interface DemandSpan {
  taskId: string;
  segments: readonly Interval[];
  amountPct: number;
}

const dayOf = (minute: number) => Math.floor(minute / MINUTES_PER_DAY);

/**
 * Sparse sorted half-open interval profile for renewable capacity and demand.
 * Loads day capacity lazily strictly for queried days (no per-minute Float64Array,
 * safe across 3,660-day horizons without scanning empty years).
 */
export class SparseResourceProfile {
  private readonly loadedDays = new Set<number>();
  private intervals: Array<{ start: number; end: number; loadPct: number; taskIds: string[] }> = [];
  private readonly dayCapCache = new Map<number, Array<Interval & { capacityPct: number }>>();
  readonly resource: MinuteResource;
  private readonly calendar: CalendarIndex;
  private readonly projectCalendarId: string;
  private readonly defaultStart: number;
  private readonly defaultEnd: number;

  constructor(
    resource: MinuteResource,
    calendar: CalendarIndex,
    projectCalendarId: string,
    defaultStart = MIN_INSTANT,
    defaultEnd = MAX_INSTANT,
  ) {
    this.resource = resource;
    this.calendar = calendar;
    this.projectCalendarId = projectCalendarId;
    this.defaultStart = defaultStart;
    this.defaultEnd = defaultEnd;
  }

  /** Computes capacity windows strictly on the given UTC epoch day (cached per day). */
  capacityOnDay(day: number): Array<Interval & { capacityPct: number }> {
    const cached = this.dayCapCache.get(day);
    if (cached) return cached;
    const raw = this.calendar.capacity(this.resource, this.projectCalendarId, day)
      .filter((w) => w.end > w.start && w.capacityPct > 0);
    this.loadedDays.add(day);
    this.dayCapCache.set(day, raw);
    return raw;
  }

  /** Checks whether `segments` fit within remaining capacity for `amountPct` (with optional contour) without modifying state. */
  fits(segments: readonly Interval[], amountPct: number, contour?: ResourceContour): { ok: true } | { ok: false; blockerStart: number; blockerEnd: number; blockerTaskIds: string[]; segStart: number; segEnd: number } {
    if (amountPct <= CAPACITY_EPSILON || !segments.length) return { ok: true };
    const expanded = contour ? expandAssignmentDemandSegments(segments, amountPct, contour, { omitZero: true }) : null;
    const checks: ReadonlyArray<{ start: number; end: number; amountPct: number }> = expanded ?? segments.map((s) => ({ start: s.start, end: s.end, amountPct }));
    for (const seg of checks) {
      if (seg.end <= seg.start || seg.amountPct <= CAPACITY_EPSILON) continue;
      // 1. Check resource capacity across [seg.start, seg.end) day by day.
      const firstDay = dayOf(seg.start);
      const lastDay = dayOf(seg.end - 1);
      for (let d = firstDay; d <= lastDay; d++) {
        const capSegs = this.capacityOnDay(d);
        let cursor = Math.max(seg.start, d * MINUTES_PER_DAY);
        const dayEnd = Math.min(seg.end, (d + 1) * MINUTES_PER_DAY);
        for (const w of capSegs) {
          if (w.end <= cursor) continue;
          if (w.start > cursor) {
            return { ok: false, blockerStart: cursor, blockerEnd: Math.min(dayEnd, w.start), blockerTaskIds: [], segStart: seg.start, segEnd: seg.end };
          }
          const overlapEnd = Math.min(dayEnd, w.end);
          if (seg.amountPct > w.capacityPct + CAPACITY_EPSILON) {
            return { ok: false, blockerStart: cursor, blockerEnd: overlapEnd, blockerTaskIds: [], segStart: seg.start, segEnd: seg.end };
          }
          // 2. Check existing load intervals overlapping [cursor, overlapEnd).
          let idx = this.lowerBound(cursor);
          while (idx < this.intervals.length && this.intervals[idx]!.start < overlapEnd) {
            const cur = this.intervals[idx]!;
            const oStart = Math.max(cursor, cur.start);
            const oEnd = Math.min(overlapEnd, cur.end);
            if (oStart < oEnd && cur.loadPct + seg.amountPct > w.capacityPct + CAPACITY_EPSILON) {
              return { ok: false, blockerStart: oStart, blockerEnd: oEnd, blockerTaskIds: [...cur.taskIds], segStart: seg.start, segEnd: seg.end };
            }
            idx++;
          }
          cursor = overlapEnd;
          if (cursor >= dayEnd) break;
        }
        if (cursor < dayEnd) {
          return { ok: false, blockerStart: cursor, blockerEnd: dayEnd, blockerTaskIds: [], segStart: seg.start, segEnd: seg.end };
        }
      }
    }
    return { ok: true };
  }

  /** Reserves `amountPct` (or variable contour) across half-open `segments` for `taskId`. */
  reserve(taskId: string, segments: readonly Interval[], amountPct: number, contour?: ResourceContour): void {
    if (amountPct <= CAPACITY_EPSILON || !segments.length) return;
    if (contour) {
      for (const seg of expandAssignmentDemandSegments(segments, amountPct, contour, { omitZero: true })) {
        if (seg.end > seg.start && seg.amountPct > CAPACITY_EPSILON) {
          this.applyDelta(taskId, seg.start, seg.end, seg.amountPct);
        }
      }
      return;
    }
    for (const seg of segments) {
      if (seg.end <= seg.start) continue;
      this.applyDelta(taskId, seg.start, seg.end, amountPct);
    }
  }

  /** Releases a previously reserved `taskId` across `segments` (with optional contour). */
  release(taskId: string, segments: readonly Interval[], amountPct: number, contour?: ResourceContour): void {
    if (amountPct <= CAPACITY_EPSILON || !segments.length) return;
    if (contour) {
      for (const seg of expandAssignmentDemandSegments(segments, amountPct, contour, { omitZero: true })) {
        if (seg.end > seg.start && seg.amountPct > CAPACITY_EPSILON) {
          this.applyDelta(taskId, seg.start, seg.end, -seg.amountPct);
        }
      }
      return;
    }
    for (const seg of segments) {
      if (seg.end <= seg.start) continue;
      this.applyDelta(taskId, seg.start, seg.end, -amountPct);
    }
  }

  private lowerBound(minute: number): number {
    let lo = 0;
    let hi = this.intervals.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.intervals[mid]!.end <= minute) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  private applyDelta(taskId: string, start: number, end: number, delta: number): void {
    const startIdx = this.lowerBound(start);
    let endIdx = startIdx;
    while (endIdx < this.intervals.length && this.intervals[endIdx]!.start < end) endIdx++;

    const replacement: Array<{ start: number; end: number; loadPct: number; taskIds: string[] }> = [];
    let cursor = start;
    for (let i = startIdx; i < endIdx; i++) {
      const cur = this.intervals[i]!;
      if (cur.start < cursor) {
        replacement.push({ start: cur.start, end: cursor, loadPct: cur.loadPct, taskIds: cur.taskIds });
      }
      if (cur.start > cursor) {
        if (delta > 0) replacement.push({ start: cursor, end: cur.start, loadPct: delta, taskIds: [taskId] });
      }
      const midStart = Math.max(cur.start, cursor);
      const midEnd = Math.min(cur.end, end);
      if (midStart < midEnd) {
        const nextLoad = Math.abs(cur.loadPct + delta) < CAPACITY_EPSILON ? 0 : cur.loadPct + delta;
        const nextIds = delta > 0
          ? (cur.taskIds.includes(taskId) ? cur.taskIds : [...cur.taskIds, taskId].sort())
          : cur.taskIds.filter((id) => id !== taskId);
        if (nextLoad > CAPACITY_EPSILON && nextIds.length > 0) {
          replacement.push({ start: midStart, end: midEnd, loadPct: nextLoad, taskIds: nextIds });
        }
      }
      if (cur.end > end) {
        replacement.push({ start: end, end: cur.end, loadPct: cur.loadPct, taskIds: cur.taskIds });
      }
      cursor = Math.max(cursor, cur.end);
    }
    if (cursor < end && delta > 0) {
      replacement.push({ start: cursor, end, loadPct: delta, taskIds: [taskId] });
    }
    // Coalesce adjacent identical intervals strictly inside the mutated range.
    const merged: typeof replacement = [];
    for (const seg of replacement) {
      const prev = merged.at(-1);
      if (
        prev && prev.end === seg.start &&
        Math.abs(prev.loadPct - seg.loadPct) < CAPACITY_EPSILON &&
        prev.taskIds.length === seg.taskIds.length &&
        prev.taskIds.every((id, k) => id === seg.taskIds[k])
      ) {
        prev.end = seg.end;
      } else {
        merged.push(seg);
      }
    }
    this.intervals.splice(startIdx, endIdx - startIdx, ...merged);
  }

  /** Returns all currently loaded overload intervals without scanning empty horizon days. */
  detectOverloads(window?: Interval): ProfileInterval[] {
    const out: ProfileInterval[] = [];
    for (const seg of this.intervals) {
      const from = window ? Math.max(window.start, seg.start) : seg.start;
      const to = window ? Math.min(window.end, seg.end) : seg.end;
      if (from >= to) continue;
      for (let d = dayOf(from); d <= dayOf(to - 1); d++) {
        const capSegs = this.capacityOnDay(d);
        let cursor = Math.max(from, d * MINUTES_PER_DAY);
        const dayEnd = Math.min(to, (d + 1) * MINUTES_PER_DAY);
        for (const w of capSegs) {
          if (w.end <= cursor) continue;
          if (w.start > cursor) {
            const gapEnd = Math.min(dayEnd, w.start);
            if (seg.loadPct > CAPACITY_EPSILON) {
              out.push({ start: cursor, end: gapEnd, capacityPct: 0, loadPct: seg.loadPct, taskIds: [...seg.taskIds] });
            }
            cursor = gapEnd;
          }
          const oEnd = Math.min(dayEnd, w.end);
          if (cursor < oEnd && seg.loadPct - w.capacityPct > CAPACITY_EPSILON) {
            out.push({ start: cursor, end: oEnd, capacityPct: w.capacityPct, loadPct: seg.loadPct, taskIds: [...seg.taskIds] });
          }
          cursor = Math.max(cursor, oEnd);
          if (cursor >= dayEnd) break;
        }
        if (cursor < dayEnd && seg.loadPct > CAPACITY_EPSILON) {
          out.push({ start: cursor, end: dayEnd, capacityPct: 0, loadPct: seg.loadPct, taskIds: [...seg.taskIds] });
        }
      }
    }
    return out;
  }

  /** Returns peak load % overlapping [start, end). */
  maxLoadIn(start: number, end: number): number {
    let peak = 0;
    let idx = this.lowerBound(start);
    while (idx < this.intervals.length && this.intervals[idx]!.start < end) {
      if (this.intervals[idx]!.loadPct > peak) peak = this.intervals[idx]!.loadPct;
      idx++;
    }
    return peak;
  }

  /** Computes total integrated excess person-minutes across active demand intervals. */
  totalExcessMinutes(window?: Interval): number {
    return this.detectOverloads(window).reduce((sum, slot) => sum + ((slot.end - slot.start) * (slot.loadPct - slot.capacityPct)) / 100, 0);
  }

  get demandIntervals(): ReadonlyArray<{ start: number; end: number; loadPct: number; taskIds: string[] }> {
    return this.intervals;
  }

  get loadedRange(): Interval {
    if (!this.intervals.length) return { start: this.defaultStart, end: this.defaultEnd };
    return { start: this.intervals[0]!.start, end: this.intervals.at(-1)!.end };
  }

  /** Fast structural copy with zero demand intervals while reusing cached day capacities. */
  cloneEmpty(): SparseResourceProfile {
    const copy = new SparseResourceProfile(this.resource, this.calendar, this.projectCalendarId, this.defaultStart, this.defaultEnd);
    for (const [d, val] of this.dayCapCache) copy.dayCapCache.set(d, val);
    return copy;
  }

  /** Fast structural copy for speculative candidate attempts without rebuilding day caches. */
  clone(): SparseResourceProfile {
    const copy = new SparseResourceProfile(this.resource, this.calendar, this.projectCalendarId, this.defaultStart, this.defaultEnd);
    copy.intervals = this.intervals.map((s) => ({ start: s.start, end: s.end, loadPct: s.loadPct, taskIds: [...s.taskIds] }));
    for (const [d, val] of this.dayCapCache) copy.dayCapCache.set(d, val);
    return copy;
  }
}

export interface VerificationIssue {
  kind:
    | 'schedule-invalid'
    | 'dependency'
    | 'constraint'
    | 'manual'
    | 'capacity'
    | 'series-identity'
    | 'cuts-changed'
    | 'quantities-changed'
    | 'protected-moved'
    | 'deadline-exceeded'
    | 'horizon';
  taskIds: string[];
  resourceId?: string;
  message: string;
}

export interface IndependentVerificationResult {
  feasible: boolean;
  capacityFeasible: boolean;
  temporalFeasible: boolean;
  invariantsIntact: boolean;
  excessMinutes: number;
  issues: VerificationIssue[];
  propagatedOutsideWindowIds: string[];
}

/**
 * Independent feasibility verifier that validates a candidate leveled plan solely from
 * canonical inputs and `candidateSchedule`, never trusting generator internal state.
 */
export function verifyLeveledPlan(
  originalPlan: ProfessionalPlan,
  candidatePlan: ProfessionalPlan,
  candidateSchedule: MinuteSchedule,
  policy: LevelingPolicy,
  options: { originalSchedule?: MinuteSchedule } = {},
): IndependentVerificationResult {
  const issues: VerificationIssue[] = [];
  const propagatedOutsideWindowIds: string[] = [];

  if (!candidateSchedule.valid) {
    issues.push({
      kind: 'schedule-invalid',
      taskIds: candidateSchedule.conflicts.flatMap((c) => c.taskIds),
      message: 'El plan candidato presenta conflictos temporales o de calendario.',
    });
  }

  const origById = new Map(originalPlan.tasks.map((t) => [t.id, t]));
  const candById = new Map(candidatePlan.tasks.map((t) => [t.id, t]));
  const resById = new Map(candidatePlan.resources.map((r) => [r.id, r]));
  const parents = new Set(candidatePlan.tasks.flatMap((t) => (t.parentId ? [t.parentId] : [])));
  const protectedSet = new Set(policy.protectedTaskIds);
  const selectedResSet = policy.selectedResourceIds ? new Set(policy.selectedResourceIds) : null;
  const hardConstraints = new Set(['MSO', 'MFO', 'SNLT', 'FNLT']);

  // 1. Identity, quantities, assignments, existing cuts, constraints, and protected tasks
  if (origById.size !== candById.size) {
    issues.push({ kind: 'quantities-changed', taskIds: [], message: 'La nivelación no puede añadir ni eliminar tareas.' });
  }
  const origSeries = seriesIndex(originalPlan);
  const candSeries = seriesIndex(candidatePlan);
  for (const [id, orig] of origById) {
    const cand = candById.get(id);
    if (!cand) continue;
    const os = origSeries.get(id);
    const cs = candSeries.get(id);
    if (os?.series.id !== cs?.series.id || os?.slot?.nominal !== cs?.slot?.nominal) {
      issues.push({ kind: 'series-identity', taskIds: [id], message: `Se alteró la identidad de serie de «${orig.title}».` });
    }
    if (
      cand.duration !== orig.duration ||
      cand.work !== orig.work ||
      cand.type !== orig.type ||
      cand.basis !== orig.basis ||
      JSON.stringify(cand.assignments) !== JSON.stringify(orig.assignments)
    ) {
      issues.push({ kind: 'quantities-changed', taskIds: [id], message: `Se alteró duración, trabajo o asignaciones en «${orig.title}».` });
    }
    const origCuts = orig.cuts ?? [];
    const candCuts = cand.cuts ?? [];
    if (!policy.allowSplits) {
      if (JSON.stringify(candCuts) !== JSON.stringify(origCuts)) {
        issues.push({ kind: 'cuts-changed', taskIds: [id], message: `Se modificaron los cortes existentes de «${orig.title}».` });
      }
    } else {
      // Every original cut must be preserved identically (same id, after, gap, origin, reason).
      const candByCutId = new Map(candCuts.map((c) => [c.id, c]));
      const missingOrChanged = origCuts.some((oc) => {
        const cc = candByCutId.get(oc.id);
        return !cc || JSON.stringify(cc) !== JSON.stringify(oc);
      });
      const origCutIds = new Set(origCuts.map((c) => c.id));
      const newCuts = candCuts.filter((c) => !origCutIds.has(c.id));
      const invalidNewCut = newCuts.some((nc) => nc.origin?.kind !== 'leveling');
      if (missingOrChanged || invalidNewCut) {
        issues.push({ kind: 'cuts-changed', taskIds: [id], message: `Los cortes de «${orig.title}» no preservan las pausas previas o carecen de procedencia válida.` });
      } else if (newCuts.length > policy.maxSplitsPerTask) {
        issues.push({ kind: 'cuts-changed', taskIds: [id], message: `«${orig.title}» supera el máximo de nuevas pausas (${policy.maxSplitsPerTask}).` });
      }
    }
    if (JSON.stringify(cand.constraint) !== JSON.stringify(orig.constraint)) {
      issues.push({ kind: 'constraint', taskIds: [id], message: `Se modificó la restricción original de «${orig.title}».` });
    }
    const origT = options.originalSchedule?.byTask.get(id);
    const candT = candidateSchedule.byTask.get(id);
    if (origT && candT && !parents.has(id)) {
      const moved = origT.start !== candT.start || origT.end !== candT.end;
      if (moved) {
        if (protectedSet.has(id)) {
          issues.push({ kind: 'protected-moved', taskIds: [id], message: `La tarea protegida «${orig.title}» fue desplazada.` });
        } else if (policy.protectManual && orig.manual !== null) {
          issues.push({ kind: 'manual', taskIds: [id], message: `La tarea manual «${orig.title}» fue desplazada.` });
        } else if (policy.protectHardConstraints && hardConstraints.has(orig.constraint.kind)) {
          issues.push({ kind: 'constraint', taskIds: [id], message: `La tarea con restricción fuerte ${orig.constraint.kind} («${orig.title}») fue desplazada.` });
        }
        if (policy.window && (origT.end <= policy.window.start || origT.start >= policy.window.end)) {
          propagatedOutsideWindowIds.push(id);
        }
      }
      if (policy.withinSlackOnly && options.originalSchedule?.valid && origT.late && candT.end > origT.late.end) {
        issues.push({ kind: 'deadline-exceeded', taskIds: [id], message: `«${orig.title}» superó su holgura tardía disponible.` });
      }
    }
  }

  // 2. Hard finish/release boundary checks
  const dir = policy.direction === 'auto' ? (candidatePlan.backward ? 'backward' : 'forward') : policy.direction;
  if (candidateSchedule.valid && options.originalSchedule?.valid) {
    if (!policy.allowDelayFinish && candidateSchedule.finish > options.originalSchedule.finish) {
      issues.push({ kind: 'deadline-exceeded', taskIds: [], message: 'La propuesta retrasa la fecha final del proyecto pese a estar prohibido por la política.' });
    }
    if (!policy.allowAdvanceStart && candidateSchedule.start < options.originalSchedule.start) {
      issues.push({ kind: 'deadline-exceeded', taskIds: [], message: 'La propuesta adelanta el inicio del proyecto pese a estar prohibido por la política.' });
    }
  }
  if (candidatePlan.backward && candidateSchedule.valid && candidateSchedule.finish > candidatePlan.backward.finishBy) {
    issues.push({ kind: 'deadline-exceeded', taskIds: [], message: 'La propuesta supera el objetivo obligatorio de finalización.' });
  }

  // 3. Independent dependency, hard constraint & split-placement verification
  const origin = planningOrigin(candidatePlan);
  const lower = Math.max(MIN_INSTANT, origin - HORIZON_MINUTES);
  const upper = Math.min(MAX_INSTANT, origin + HORIZON_MINUTES);
  const calendars = new CalendarIndex(candidatePlan.timeZone, candidatePlan.calendars);
  const projectAxis = new WorkAxis(lower, upper, calendars.calendar(candidatePlan.calendarId), () => {});
  const floor = planningFloor(candidatePlan);
  const resKindMap = new Map(candidatePlan.resources.map((r) => [r.id, { kind: r.kind }]));

  const shiftDep = (edge: MinuteDependency, v: number): number =>
    edge.basis === 'elapsed' ? v + edge.lag : (projectAxis.shift(v, edge.lag) ?? (edge.lag < 0 ? -Infinity : Infinity));

  for (const edge of candidatePlan.dependencies) {
    const a = candidateSchedule.byTask.get(edge.predecessorId);
    const b = candidateSchedule.byTask.get(edge.successorId);
    if (!a || !b) continue;
    const fromVal = edge.type[0] === 'S' ? a.start : a.end;
    const toVal = edge.type[1] === 'S' ? b.start : b.end;
    const req = shiftDep(edge, fromVal);
    if (!Number.isFinite(req) || req > toVal) {
      issues.push({
        kind: 'dependency',
        taskIds: [edge.predecessorId, edge.successorId],
        message: `Dependencia ${edge.type} incumplida entre ${edge.predecessorId} y ${edge.successorId}.`,
      });
    }
  }

  for (const task of candidatePlan.tasks) {
    if (parents.has(task.id)) continue;
    const timing = candidateSchedule.byTask.get(task.id);
    if (!timing) continue;
    if (timing.start < lower || timing.end > upper || timing.start < floor) {
      issues.push({ kind: 'horizon', taskIds: [task.id], message: `«${task.title}» queda fuera de horizonte o antes del inicio mínimo.` });
    }
    const c = task.constraint;
    if (c.kind === 'SNET' && timing.start < c.at!) issues.push({ kind: 'constraint', taskIds: [task.id], message: `SNET incumplida en «${task.title}».` });
    if (c.kind === 'SNLT' && timing.start > c.at!) issues.push({ kind: 'constraint', taskIds: [task.id], message: `SNLT incumplida en «${task.title}».` });
    if (c.kind === 'FNET' && timing.end < c.at!) issues.push({ kind: 'constraint', taskIds: [task.id], message: `FNET incumplida en «${task.title}».` });
    if (c.kind === 'FNLT' && timing.end > c.at!) issues.push({ kind: 'constraint', taskIds: [task.id], message: `FNLT incumplida en «${task.title}».` });
    if (c.kind === 'MSO' && timing.start !== c.at!) issues.push({ kind: 'constraint', taskIds: [task.id], message: `MSO incumplida en «${task.title}».` });
    if (c.kind === 'MFO' && timing.end !== c.at!) issues.push({ kind: 'constraint', taskIds: [task.id], message: `MFO incumplida en «${task.title}».` });
    if (task.manual && (timing.start !== task.manual.start || timing.end !== task.manual.end)) {
      issues.push({ kind: 'manual', taskIds: [task.id], message: `Fechas manuales incumplidas en «${task.title}».` });
    }
    if (task.cuts?.length) {
      const effDur = effectiveTaskDuration(task, resKindMap);
      if (effDur === null) continue;
      const activeSum = timing.segments.reduce((s, x) => s + (x.end - x.start), 0);
      if (activeSum !== effDur) {
        issues.push({ kind: 'cuts-changed', taskIds: [task.id], message: `La suma activa (${activeSum}) no coincide con la duración efectiva (${effDur}) en «${task.title}».` });
      }
      // Verify cuts placement consistency via pure placeWithCuts on BOTH forward and backward non-manual tasks,
      // checking exact start, end, every active segment interval, and pause spans.
      if (!task.manual && timing.segments.length > 0) {
        const resCalIds = task.assignments
          .filter((a) => !a.ignoreCalendar && resById.get(a.resourceId)?.kind !== 'material')
          .map((a) => resById.get(a.resourceId)!);
        const taskCal = calendars.calendar(task.calendarId ?? candidatePlan.calendarId);
        const projCal = calendars.calendar(candidatePlan.calendarId);
        const axis: SplitAxis = {
          work: new WorkAxis(lower, upper, (day) => {
            let ints = task.basis === 'elapsed' && !resCalIds.length
              ? [{ start: day * MINUTES_PER_DAY, end: (day + 1) * MINUTES_PER_DAY }]
              : mergeIntervals(projCal(day));
            if (task.calendarId && task.calendarId !== candidatePlan.calendarId) {
              const tInts = taskCal(day);
              ints = ints.flatMap((a) => tInts.flatMap((b) => {
                const s = Math.max(a.start, b.start);
                const e = Math.min(a.end, b.end);
                return s < e ? [{ start: s, end: e }] : [];
              }));
            }
            for (const res of resCalIds) {
              const cap = calendars.capacity(res, candidatePlan.calendarId, day).filter((x) => x.capacityPct > 0);
              ints = ints.flatMap((a) => cap.flatMap((b) => {
                const s = Math.max(a.start, b.start);
                const e = Math.min(a.end, b.end);
                return s < e ? [{ start: s, end: e }] : [];
              }));
            }
            return ints;
          }, () => {}),
          duration: effDur,
          continuous: task.basis === 'elapsed',
          continuousWithoutCalendar: task.basis === 'elapsed' && !resCalIds.length,
        };
        const placed = placeWithCuts(axis, timing.start, task.cuts, projectAxis);
        const sameSegments = placed !== null
          && placed.segments.length === timing.segments.length
          && placed.segments.every((seg, k) => seg.start === timing.segments[k]!.start && seg.end === timing.segments[k]!.end);
        const samePauses = placed !== null
          && (!timing.pauses || (
            placed.pauses.length === timing.pauses.length
            && placed.pauses.every((p, k) =>
              p.cutId === timing.pauses![k]!.cutId
              && p.start === timing.pauses![k]!.start
              && p.end === timing.pauses![k]!.end,
            )
          ));
        if (!placed || placed.start !== timing.start || placed.end !== timing.end || !sameSegments || !samePauses) {
          issues.push({ kind: 'cuts-changed', taskIds: [task.id], message: `Los segmentos o pausas calculados de «${task.title}» no coinciden con sus cortes (${dir}).` });
        }
      }
    }
  }

  // 4. Independent renewable capacity check via SparseResourceProfile (strictly inside scope)
  let excessMinutes = 0;
  for (const res of candidatePlan.resources) {
    if (res.kind === 'material') continue;
    if (selectedResSet && !selectedResSet.has(res.id)) continue;
    const profile = new SparseResourceProfile(res, calendars, candidatePlan.calendarId, lower, upper);
    for (const task of candidatePlan.tasks) {
      if (parents.has(task.id)) continue;
      const asg = task.assignments.find((a) => a.resourceId === res.id);
      if (!asg) continue;
      const timing = candidateSchedule.byTask.get(task.id);
      if (!timing || !timing.segments.length) continue;
      profile.reserve(task.id, timing.segments, asg.amount, asg.contour);
    }
    const overloads = profile.detectOverloads(policy.window ?? undefined);
    for (const ov of overloads) {
      const ovMin = ((ov.end - ov.start) * (ov.loadPct - ov.capacityPct)) / 100;
      excessMinutes += ovMin;
      issues.push({
        kind: 'capacity',
        taskIds: ov.taskIds,
        resourceId: res.id,
        message: `Sobreasignación residual en ${res.name} (${ov.loadPct.toFixed(1)} % / ${ov.capacityPct.toFixed(1)} %).`,
      });
    }
  }

  const capacityFeasible = excessMinutes <= CAPACITY_EPSILON;
  const temporalFeasible = !issues.some((i) =>
    ['schedule-invalid', 'dependency', 'constraint', 'manual', 'deadline-exceeded', 'horizon'].includes(i.kind),
  );
  const invariantsIntact = !issues.some((i) =>
    ['series-identity', 'cuts-changed', 'quantities-changed', 'protected-moved'].includes(i.kind),
  );
  return {
    feasible: capacityFeasible && temporalFeasible && invariantsIntact,
    capacityFeasible,
    temporalFeasible,
    invariantsIntact,
    excessMinutes: +excessMinutes.toFixed(4),
    issues,
    propagatedOutsideWindowIds,
  };
}
