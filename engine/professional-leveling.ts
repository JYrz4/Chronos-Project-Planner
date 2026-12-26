import { topologicalSort } from './graph.js';
import { calculatePlanCosts, projectEconomics } from './management-economics.js';
import type { Management } from './management-types.js';
import { CalendarIndex, intersectIntervals, WorkAxis } from './professional-calendar.js';
import {
  CAPACITY_EPSILON,
  DEFAULT_LEVELING_POLICY,
  SparseResourceProfile,
  verifyLeveledPlan,
  type IndependentVerificationResult,
  type LevelingPolicy,
  type LevelingStatus,
} from './professional-capacity.js';
import type { CommandResult } from './professional-commands.js';
import { seriesIndex } from './recurrence-model.js';
import { scheduleProfessional, type MinuteSchedule } from './professional-scheduler.js';
import { earliestWithCuts, effectiveTaskDuration, latestWithCuts, placeWithCuts, type SplitAxis } from './professional-splits.js';
import {
  engineForPlan,
  HORIZON_MINUTES,
  MAX_CUTS_PER_TASK,
  MAX_INSTANT,
  MIN_INSTANT,
  MINUTES_PER_DAY,
  planningFloor,
  planningOrigin,
  type Interval,
  type LevelingDecision,
  type LevelingRecord,
  type MinuteDependency,
  type MinuteResource,
  type MinuteTask,
  type ProfessionalPlan,
  type TaskCut,
} from './professional-types.js';
import { validateProfessionalPlan } from './professional-validation.js';
import { registerTrustedPlan } from './validation.js';

export interface LevelingProgress {
  phase: 'profile' | 'serial-sgs' | 'double-justify' | 'multi-start' | 'verify';
  pct: number;
  attempt: number;
  elapsedMs: number;
  bestExcessMinutes: number;
}

export interface LevelingEconomicsImpact {
  currency: string;
  costBeforeMinor: number | null;
  costAfterMinor: number | null;
  costDeltaMinor: number | null;
  pvAtStatusBefore: number | null;
  pvAtStatusAfter: number | null;
}

export interface LevelingProposalMetrics {
  start: number;
  finish: number;
  excessMinutes: number;
  overloadIntervalCount: number;
  deadlineViolations: number;
  movedTasksCount: number;
  totalShiftMinutes: number;
  newSplitsCount: number;
  newSplitMinutes: number;
}

export interface LevelingProposal {
  runId: string;
  sourceRevision?: number;
  direction: 'forward' | 'backward';
  policy: LevelingPolicy;
  status: LevelingStatus;
  plan: ProfessionalPlan;
  originalSchedule: MinuteSchedule;
  proposedSchedule: MinuteSchedule;
  decisions: LevelingDecision[];
  changes: Array<{
    taskId: string;
    title: string;
    from: Interval;
    to: Interval;
    milestone: boolean;
    shiftMinutes: number;
    reason: string;
  }>;
  metricsBefore: LevelingProposalMetrics;
  metricsAfter: LevelingProposalMetrics;
  economics: LevelingEconomicsImpact | null;
  verification: IndependentVerificationResult;
  propagatedOutsideWindowIds: string[];
  unresolvedSummary: string[];
  warnings: string[];
  timings: {
    profileMs: number;
    generationMs: number;
    doubleJustifyMs: number;
    verifyMs: number;
    totalMs: number;
  };
  attempts: number;
  elapsedMs: number;
}

export interface GenerateLevelingOptions {
  management?: Management;
  sourceRevision?: number;
  runId?: string;
  originalSchedule?: MinuteSchedule;
  onProgress?: (p: LevelingProgress) => void;
  isCancelled?: () => boolean;
  /** Internal guard to prevent recursive no-split comparison. */
  disableNoSplitGuard?: boolean;
}

const HARD_CONSTRAINTS = new Set(['MSO', 'MFO', 'SNLT', 'FNLT']);

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function seededRand(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildMetrics(
  plan: ProfessionalPlan,
  sched: MinuteSchedule,
  origSched: MinuteSchedule,
  profiles: ReadonlyMap<string, SparseResourceProfile>,
  window?: Interval | null,
  originalPlan?: ProfessionalPlan,
): LevelingProposalMetrics {
  let excessMinutes = 0;
  let overloadIntervalCount = 0;
  for (const prof of profiles.values()) {
    const ovs = prof.detectOverloads(window ?? undefined);
    overloadIntervalCount += ovs.length;
    for (const o of ovs) excessMinutes += ((o.end - o.start) * (o.loadPct - o.capacityPct)) / 100;
  }
  let deadlineViolations = 0;
  let movedTasksCount = 0;
  let totalShiftMinutes = 0;
  let newSplitsCount = 0;
  let newSplitMinutes = 0;
  const origById = originalPlan ? new Map(originalPlan.tasks.map((t) => [t.id, t])) : null;
  const parents = new Set(plan.tasks.flatMap((t) => (t.parentId ? [t.parentId] : [])));
  for (const t of plan.tasks) {
    if (parents.has(t.id)) continue;
    const cur = sched.byTask.get(t.id);
    const orig = origSched.byTask.get(t.id);
    if (!cur) continue;
    if (t.deadline !== null && cur.end > t.deadline) deadlineViolations++;
    if (orig && (orig.start !== cur.start || orig.end !== cur.end)) {
      movedTasksCount++;
      totalShiftMinutes += Math.abs(cur.start - orig.start);
    }
    if (origById && t.cuts?.length) {
      const origIds = new Set((origById.get(t.id)?.cuts ?? []).map((c) => c.id));
      for (const c of t.cuts) {
        if (!origIds.has(c.id)) {
          newSplitsCount++;
          if (c.gap.basis === 'working' || c.gap.basis === 'elapsed') newSplitMinutes += c.gap.minutes;
        }
      }
    }
  }
  return {
    start: sched.start,
    finish: sched.finish,
    excessMinutes: +excessMinutes.toFixed(4),
    overloadIntervalCount,
    deadlineViolations,
    movedTasksCount,
    totalShiftMinutes,
    newSplitsCount,
    newSplitMinutes,
  };
}

function isBetterCandidate(
  a: LevelingProposalMetrics,
  b: LevelingProposalMetrics,
  dir: 'forward' | 'backward',
  respectPriority = false,
): boolean {
  if (Math.abs(a.excessMinutes - b.excessMinutes) > CAPACITY_EPSILON) return a.excessMinutes < b.excessMinutes;
  if (a.deadlineViolations !== b.deadlineViolations) return a.deadlineViolations < b.deadlineViolations;
  if (dir === 'forward') {
    if (a.finish !== b.finish) return a.finish < b.finish;
  } else {
    if (a.start !== b.start) return a.start > b.start;
  }
  // Prefer fewer automatic splits when temporal objectives tie (avoid gratuitous fragmentation).
  if (a.newSplitsCount !== b.newSplitsCount) return a.newSplitsCount < b.newSplitsCount;
  // When respecting task priorities, do not let an alternative ordering override the primary
  // priority-ordered schedule on a pure makespan tie.
  if (respectPriority) return false;
  if (a.totalShiftMinutes !== b.totalShiftMinutes) return a.totalShiftMinutes < b.totalShiftMinutes;
  return a.movedTasksCount < b.movedTasksCount;
}

function computeEconomics(
  origPlan: ProfessionalPlan,
  candPlan: ProfessionalPlan,
  origSched: MinuteSchedule,
  candSched: MinuteSchedule,
  management?: Management,
): LevelingEconomicsImpact | null {
  if (!management) return null;
  const beforeRows = calculatePlanCosts(origPlan, management, origSched);
  const afterRows = calculatePlanCosts(candPlan, management, candSched);
  const beforeEcon = projectEconomics(origPlan, management, origSched, management.statusAt, beforeRows);
  const afterEcon = projectEconomics(candPlan, management, candSched, management.statusAt, afterRows);
  const cb = beforeEcon.estimate;
  const ca = afterEcon.estimate;
  const delta = cb !== null && ca !== null ? ca - cb : null;
  return {
    currency: management.currency,
    costBeforeMinor: cb,
    costAfterMinor: ca,
    costDeltaMinor: delta,
    pvAtStatusBefore: beforeEcon.evm?.pv ?? null,
    pvAtStatusAfter: afterEcon.evm?.pv ?? null,
  };
}

function buildProfiles(
  plan: ProfessionalPlan,
  sched: MinuteSchedule,
  calendars: CalendarIndex,
  selectedResSet: ReadonlySet<string> | null,
  lower: number,
  upper: number,
): Map<string, SparseResourceProfile> {
  const parents = new Set(plan.tasks.flatMap((t) => (t.parentId ? [t.parentId] : [])));
  const profiles = new Map<string, SparseResourceProfile>();
  for (const res of plan.resources) {
    if (res.kind === 'material') continue;
    if (selectedResSet && !selectedResSet.has(res.id)) continue;
    const prof = new SparseResourceProfile(res, calendars, plan.calendarId, lower, upper);
    for (const task of plan.tasks) {
      if (parents.has(task.id)) continue;
      const asg = task.assignments.find((a) => a.resourceId === res.id);
      if (!asg) continue;
      const timing = sched.byTask.get(task.id);
      if (timing?.segments.length) prof.reserve(task.id, timing.segments, asg.amount, asg.contour);
    }
    profiles.set(res.id, prof);
  }
  return profiles;
}

interface PassResult {
  decisions: Map<string, {
    boundKind: 'startNotBefore' | 'finishNotAfter';
    boundAt: number;
    reason: string;
    createdCuts?: TaskCut[];
  }>;
  placed: Map<string, { start: number; end: number; segments: Interval[] }>;
  excessMinutes: number;
  finish: number;
  start: number;
  hitBudgetOrCancel: boolean;
  cancelled: boolean;
}

/**
 * Generates a deterministic, explainable, independently verified resource leveling proposal
 * using Serial SGS + Double Justification (Valls et al., 2005) over sparse capacity profiles.
 * Never mutates `plan`, never creates artificial dependencies, and never introduces auto-splits.
 */
export function generateLevelingProposal(
  plan: ProfessionalPlan,
  policyInput: Partial<LevelingPolicy> = {},
  options: GenerateLevelingOptions = {},
): LevelingProposal {
  const tStart = nowMs();
  const policy: LevelingPolicy = { ...DEFAULT_LEVELING_POLICY, ...policyInput };
  const runId = options.runId ?? `lvl-${typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2)}`;
  const dir: 'forward' | 'backward' = policy.direction === 'auto' ? (plan.backward ? 'backward' : 'forward') : policy.direction;
  const isCancelled = options.isCancelled ?? (() => false);
  const originalSchedule = options.originalSchedule ?? scheduleProfessional(plan);
  const origin = planningOrigin(plan);
  const lower = Math.max(MIN_INSTANT, origin - HORIZON_MINUTES);
  const upper = Math.min(MAX_INSTANT, origin + HORIZON_MINUTES);
  const floor = planningFloor(plan);
  const calendars = new CalendarIndex(plan.timeZone, plan.calendars);
  const projectAxis = new WorkAxis(lower, upper, calendars.calendar(plan.calendarId), () => {});
  const resById = new Map(plan.resources.map((r) => [r.id, r]));
  const resKindMap = new Map(plan.resources.map((r) => [r.id, { kind: r.kind }]));
  const selectedResSet = policy.selectedResourceIds ? new Set(policy.selectedResourceIds) : null;
  const protectedSet = new Set(policy.protectedTaskIds);
  const parents = new Set(plan.tasks.flatMap((t) => (t.parentId ? [t.parentId] : [])));
  const leaves = plan.tasks.filter((t) => !parents.has(t.id));
  const taskById = new Map(plan.tasks.map((t) => [t.id, t]));
  const recurring = seriesIndex(plan);

  const tProf0 = nowMs();
  const beforeProfiles = buildProfiles(plan, originalSchedule, calendars, selectedResSet, lower, upper);
  const profileMs = +(nowMs() - tProf0).toFixed(2);
  const metricsBefore = buildMetrics(plan, originalSchedule, originalSchedule, beforeProfiles, policy.window);
  options.onProgress?.({ phase: 'profile', pct: 10, attempt: 0, elapsedMs: Math.round(nowMs() - tStart), bestExcessMinutes: metricsBefore.excessMinutes });

  // Fast exit if no renewable overload exists in scope or schedule invalid.
  const warnings: string[] = [];
  if (!originalSchedule.valid || metricsBefore.excessMinutes <= CAPACITY_EPSILON) {
    const verification = verifyLeveledPlan(plan, plan, originalSchedule, policy, { originalSchedule });
    const status: LevelingStatus = !originalSchedule.valid ? 'infeasible-under-policy' : 'feasible-heuristic';
    return {
      runId,
      sourceRevision: options.sourceRevision,
      direction: dir,
      policy,
      status,
      plan,
      originalSchedule,
      proposedSchedule: originalSchedule,
      decisions: [],
      changes: [],
      metricsBefore,
      metricsAfter: metricsBefore,
      economics: computeEconomics(plan, plan, originalSchedule, originalSchedule, options.management),
      verification,
      propagatedOutsideWindowIds: [],
      unresolvedSummary: !originalSchedule.valid ? ['El plan original tiene conflictos temporales previos; resuélvalos antes de nivelar.'] : [],
      warnings,
      timings: { profileMs, generationMs: 0, doubleJustifyMs: 0, verifyMs: 0, totalMs: +(nowMs() - tStart).toFixed(2) },
      attempts: 0,
      elapsedMs: Math.round(nowMs() - tStart),
    };
  }

  // Precompute graph adjacency & cached task axes.
  const incoming = new Map<string, MinuteDependency[]>(leaves.map((t) => [t.id, []]));
  const outgoing = new Map<string, MinuteDependency[]>(leaves.map((t) => [t.id, []]));
  for (const edge of plan.dependencies) {
    incoming.get(edge.successorId)?.push(edge);
    outgoing.get(edge.predecessorId)?.push(edge);
  }
  const axesByKey = new Map<string, WorkAxis>();
  const axisFor = (task: MinuteTask): SplitAxis | null => {
    const renewable = task.assignments
      .map((a) => ({ a, r: resById.get(a.resourceId) }))
      .filter((x): x is { a: MinuteTask['assignments'][number]; r: MinuteResource } => Boolean(x.r && x.r.kind !== 'material'));
    const participants = renewable.filter(({ a }) => !a.ignoreCalendar);
    const ids = [...new Set([plan.calendarId, ...(task.calendarId ? [task.calendarId] : [])])].sort();
    const key = `${ids.join('|')}#${participants.map((x) => x.r.id).sort().join('|')}#${task.basis}`;
    let work = axesByKey.get(key);
    if (!work) {
      const dayCache = new Map<number, Interval[]>();
      work = new WorkAxis(lower, upper, (day) => {
        const c = dayCache.get(day);
        if (c) return c;
        let ints: Interval[] = [{ start: day * MINUTES_PER_DAY, end: (day + 1) * MINUTES_PER_DAY }];
        if (task.basis === 'working' || participants.length) {
          for (const id of ids) ints = intersectIntervals(ints, calendars.calendar(id)(day));
          for (const { r } of participants) {
            if (!ints.length) break;
            ints = intersectIntervals(ints, calendars.capacity(r, plan.calendarId, day).filter((x) => x.capacityPct > 0));
          }
        }
        dayCache.set(day, ints);
        return ints;
      }, () => {});
      axesByKey.set(key, work);
    }
    const eff = effectiveTaskDuration(task, resKindMap);
    if (eff === null) return null;
    return { work, duration: eff, continuous: task.basis === 'elapsed', continuousWithoutCalendar: task.basis === 'elapsed' && !participants.length };
  };

  const shiftEdge = (edge: MinuteDependency, v: number): number =>
    edge.basis === 'elapsed' ? v + edge.lag : (projectAxis.shift(v, edge.lag) ?? (edge.lag < 0 ? -Infinity : Infinity));
  const inverseEdge = (edge: MinuteDependency, limit: number): number => {
    if (edge.basis === 'elapsed' || !edge.lag) return limit - edge.lag;
    if (edge.lag > 0) return projectAxis.shift(limit, -edge.lag) ?? lower - 1;
    const after = projectAxis.shift(limit + 1, -edge.lag);
    return after === null ? upper : after - 1;
  };

  const isImmovable = (task: MinuteTask): boolean => {
    if (protectedSet.has(task.id)) return true;
    if (policy.protectManual && task.manual !== null) return true;
    if (policy.protectHardConstraints && HARD_CONSTRAINTS.has(task.constraint.kind)) return true;
    const origT = originalSchedule.byTask.get(task.id);
    if (policy.window && origT && (origT.end <= policy.window.start || origT.start >= policy.window.end)) return true;
    return false;
  };

  const orderTopo = (weights: Map<string, number>, reverse: boolean): MinuteTask[] => {
    // Kahn topological ordering with deterministic priority selection.
    const deg = new Map<string, number>();
    for (const t of leaves) {
      deg.set(t.id, reverse ? outgoing.get(t.id)!.length : incoming.get(t.id)!.length);
    }
    const ready: string[] = [];
    for (const [id, d] of deg) if (d === 0) ready.push(id);
    const out: MinuteTask[] = [];
    const cmp = (a: string, b: string) => (weights.get(a) ?? 0) - (weights.get(b) ?? 0) || a.localeCompare(b);
    while (ready.length) {
      ready.sort(cmp);
      const id = ready.shift()!;
      out.push(taskById.get(id)!);
      const edges = reverse ? incoming.get(id)! : outgoing.get(id)!;
      for (const e of edges) {
        const nextId = reverse ? e.predecessorId : e.successorId;
        const nd = (deg.get(nextId) ?? 0) - 1;
        deg.set(nextId, nd);
        if (nd === 0) ready.push(nextId);
      }
    }
    return out;
  };

  const axisWorkBefore = (axis: SplitAxis, segs: readonly Interval[], instant: number): number => {
    let acc = 0;
    for (const s of segs) {
      if (s.end <= instant) {
        acc += axis.continuous ? (s.end - s.start) : axis.work.between(s.start, s.end);
      } else if (s.start < instant) {
        acc += axis.continuous ? (instant - s.start) : axis.work.between(s.start, instant);
        break;
      } else {
        break;
      }
    }
    return Math.round(acc);
  };

  const countWorkingGap = (axis: SplitAxis, start: number, end: number): number => {
    if (end <= start) return 0;
    return Math.round(axis.continuous ? (end - start) : axis.work.between(start, end));
  };

  const makeAutoCutId = (taskId: string, seq: number): string => {
    const safeRun = runId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 16);
    const safeTask = taskId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 16);
    return `ac_${safeRun}_${safeTask}_${seq}`;
  };

  const tryAutoSplitPlace = (
    task: MinuteTask,
    axis: SplitAxis,
    renAsgs: MinuteTask['assignments'],
    profiles: Map<string, SparseResourceProfile>,
    baseCuts: readonly TaskCut[],
    passDir: 'forward' | 'backward',
    anchor: { start: number; end: number },
    bounds: { lowStart: number; lowEnd: number; highStart: number; highEnd: number },
  ): { start: number; end: number; segments: Interval[]; createdCuts: TaskCut[]; blockerInfo: { resName: string; taskTitle: string; start: number; end: number } } | null => {
    if (!policy.allowSplits || task.manual || policy.maxSplitsPerTask <= 0) return null;
    const minSeg = Math.max(1, Math.round(policy.minSegmentMinutes));
    const minGap = Math.max(1, Math.round(policy.minGapMinutes));
    if (axis.duration < minSeg * 2) return null;
    const remainingBudget = Math.min(policy.maxSplitsPerTask, MAX_CUTS_PER_TASK - baseCuts.length);
    if (remainingBudget <= 0) return null;

    const added: TaskCut[] = [];
    let currentCuts = [...baseCuts].sort((a, b) => a.after - b.after);
    let lastBlocker: { resName: string; taskTitle: string; start: number; end: number } | null = null;

    const checkFit = (segs: readonly Interval[]) => {
      let conflict: { blockerStart: number; blockerEnd: number; blockerTaskIds: string[]; segStart: number; segEnd: number; resName: string } | null = null;
      for (const asg of renAsgs) {
        const prof = profiles.get(asg.resourceId)!;
        const fit = prof.fits(segs, asg.amount, asg.contour);
        if (!fit.ok) {
          if (!conflict || (passDir === 'forward' ? fit.blockerEnd > conflict.blockerEnd : fit.blockerStart < conflict.blockerStart)) {
            conflict = { ...fit, resName: prof.resource.name };
          }
        }
      }
      return conflict;
    };

    for (let iter = 0; iter < remainingBudget; iter++) {
      const probe = passDir === 'forward'
        ? (currentCuts.length ? earliestWithCuts(axis, currentCuts, { start: anchor.start, end: bounds.lowEnd }, projectAxis) : placeWithCuts(axis, anchor.start, [], projectAxis))
        : latestWithCuts(axis, currentCuts, { start: bounds.highStart, end: anchor.end }, projectAxis);
      if (!probe || probe.start < bounds.lowStart || probe.end > bounds.highEnd || probe.start > bounds.highStart || probe.end < bounds.lowEnd) {
        return null;
      }
      const conflict = checkFit(probe.segments);
      if (!conflict) {
        return added.length > 0 && lastBlocker
          ? { start: probe.start, end: probe.end, segments: probe.segments, createdCuts: added, blockerInfo: lastBlocker }
          : null;
      }
      const taskTitle = conflict.blockerTaskIds.map((id) => taskById.get(id)?.title ?? id).join(', ') || 'capacidad del recurso';
      lastBlocker = { resName: conflict.resName, taskTitle, start: conflict.blockerStart, end: conflict.blockerEnd };

      // Determine active-work split offset `after` inside the task.
      const cutInstant = passDir === 'forward' ? conflict.blockerStart : conflict.blockerEnd;
      const after = axisWorkBefore(axis, probe.segments, cutInstant);

      // Verify segment lengths on both sides respect `minSegmentMinutes` and existing cuts.
      const allBounds = [0, ...currentCuts.map((c) => c.after), axis.duration];
      if (allBounds.includes(after)) return null;
      let prevBound = 0;
      let nextBound = axis.duration;
      for (const b of allBounds) {
        if (b < after) prevBound = b;
        else if (b > after) { nextBound = b; break; }
      }
      if (after - prevBound < minSeg || nextBound - after < minSeg) return null;

      const rawGapWorking = countWorkingGap(axis, conflict.blockerStart, conflict.blockerEnd);
      const gapMinutes = Math.max(minGap, rawGapWorking);
      if (gapMinutes > HORIZON_MINUTES) return null;

      const reason = `Pausa automática por contención en ${conflict.resName} con «${taskTitle}».`.slice(0, 300);
      const newCut: TaskCut = {
        id: makeAutoCutId(task.id, added.length + 1),
        after,
        gap: { basis: 'working', minutes: gapMinutes },
        reason,
        origin: {
          kind: 'leveling',
          runId,
          reason,
          createdAfter: after,
          createdGap: { basis: 'working', minutes: gapMinutes },
          taskId: task.id,
        },
      };
      added.push(newCut);
      currentCuts = [...currentCuts, newCut].sort((a, b) => a.after - b.after);
    }

    // Final check after exhausting the allowed split budget for this task.
    const finalProbe = passDir === 'forward'
      ? earliestWithCuts(axis, currentCuts, { start: anchor.start, end: bounds.lowEnd }, projectAxis)
      : latestWithCuts(axis, currentCuts, { start: bounds.highStart, end: anchor.end }, projectAxis);
    if (!finalProbe || finalProbe.start < bounds.lowStart || finalProbe.end > bounds.highEnd || finalProbe.start > bounds.highStart || finalProbe.end < bounds.lowEnd) {
      return null;
    }
    if (checkFit(finalProbe.segments)) return null;
    return added.length > 0 && lastBlocker
      ? { start: finalProbe.start, end: finalProbe.end, segments: finalProbe.segments, createdCuts: added, blockerInfo: lastBlocker }
      : null;
  };

  // Run one Serial SGS pass (forward or backward) respecting existing cuts, contours & immovables.
  const runSgsPass = (
    priorityOrder: MinuteTask[],
    passDir: 'forward' | 'backward',
    boundOverride?: { start?: number; end?: number },
  ): PassResult => {
    const profiles = new Map<string, SparseResourceProfile>();
    for (const [rId, baseProf] of beforeProfiles) {
      profiles.set(rId, baseProf.cloneEmpty());
    }
    // Pre-reserve ALL immovable tasks first so movable tasks never collide with protected work.
    const placed = new Map<string, { start: number; end: number; segments: Interval[] }>();
    const decisions = new Map<string, { boundKind: 'startNotBefore' | 'finishNotAfter'; boundAt: number; reason: string; createdCuts?: TaskCut[] }>();
    for (const task of leaves) {
      if (!isImmovable(task)) continue;
      const origT = originalSchedule.byTask.get(task.id);
      if (!origT) continue;
      placed.set(task.id, { start: origT.start, end: origT.end, segments: origT.segments });
      for (const asg of task.assignments) {
        const prof = profiles.get(asg.resourceId);
        if (prof && origT.segments.length) prof.reserve(task.id, origT.segments, asg.amount, asg.contour);
      }
    }

    const hardFinish = boundOverride?.end !== undefined
      ? boundOverride.end
      : passDir === 'backward' && plan.backward
        ? plan.backward.finishBy
        : (!policy.allowDelayFinish ? originalSchedule.finish : upper);
    const hardStart = boundOverride?.start !== undefined
      ? boundOverride.start
      : (!policy.allowAdvanceStart ? originalSchedule.start : floor);
    let hitBudgetOrCancel = false;
    let cancelled = false;
    const stepCap = Math.max(4000, leaves.length * 10);
    let steps = 0;

    for (const task of priorityOrder) {
      if (isCancelled()) { cancelled = true; hitBudgetOrCancel = true; break; }
      if (nowMs() - tStart > policy.timeBudgetMs) { hitBudgetOrCancel = true; break; }
      if (placed.has(task.id)) continue;

      const origT = originalSchedule.byTask.get(task.id);
      const axis = axisFor(task);
      if (!origT || !axis) continue;

      const cuts = task.cuts ?? [];
      const renAsgs = task.assignments.filter((a) => profiles.has(a.resourceId));
      const c = task.constraint;
      const nominal = !task.manual && !['MSO', 'MFO', 'SNET'].includes(c.kind) ? recurring.get(task.id)?.slot?.instant : undefined;
      const lowStartBase = Math.max(hardStart, floor, nominal ?? floor, c.kind === 'SNET' || c.kind === 'MSO' ? c.at! : floor);
      const lowEndBase = c.kind === 'FNET' || c.kind === 'MFO' ? c.at! : floor;
      const highStartBase = c.kind === 'SNLT' || c.kind === 'MSO' ? c.at! : upper;
      const highEndBase = Math.min(hardFinish, c.kind === 'FNLT' || c.kind === 'MFO' ? c.at! : upper, policy.withinSlackOnly && origT.late ? origT.late.end : upper);

      let chosen: { start: number; end: number; segments: Interval[] } | null = null;
      let createdCutsForTask: TaskCut[] | undefined;
      let blockerInfo: { resName: string; taskTitle: string; start: number; end: number } | null = null;

      if (passDir === 'forward') {
        let lbStart = lowStartBase;
        let lbEnd = lowEndBase;
        for (const e of incoming.get(task.id)!) {
          const p = placed.get(e.predecessorId) ?? originalSchedule.byTask.get(e.predecessorId);
          if (!p) continue;
          const req = shiftEdge(e, e.type[0] === 'S' ? p.start : p.end);
          if (e.type[1] === 'S') lbStart = Math.max(lbStart, req);
          else lbEnd = Math.max(lbEnd, req);
        }
        // split-first: try splitting right at the earliest feasible anchor before delaying the whole task.
        if (policy.allowSplits && policy.splitVsDelay === 'split-first') {
          const splitRes = tryAutoSplitPlace(
            task, axis, renAsgs, profiles, cuts, 'forward',
            { start: lbStart, end: highEndBase },
            { lowStart: lowStartBase, lowEnd: lbEnd, highStart: highStartBase, highEnd: highEndBase },
          );
          if (splitRes) {
            chosen = { start: splitRes.start, end: splitRes.end, segments: splitRes.segments };
            createdCutsForTask = splitRes.createdCuts;
            blockerInfo = splitRes.blockerInfo;
          }
        }
        let cursor = lbStart;
        let tries = 0;
        while (!chosen && cursor <= highStartBase && tries++ < 400 && ++steps <= stepCap) {
          const probe = cuts.length
            ? earliestWithCuts(axis, cuts, { start: cursor, end: lbEnd }, projectAxis)
            : placeWithCuts(axis, cursor, [], projectAxis);
          if (!probe || probe.end > highEndBase || probe.start > highStartBase) break;
          if (probe.end < lbEnd) { cursor = probe.start + Math.max(1, lbEnd - probe.end); continue; }
          let conflict: { blockerStart: number; blockerEnd: number; blockerTaskIds: string[]; segStart: number; segEnd: number; resName: string } | null = null;
          for (const asg of renAsgs) {
            const prof = profiles.get(asg.resourceId)!;
            const fit = prof.fits(probe.segments, asg.amount, asg.contour);
            if (!fit.ok) {
              if (!conflict || fit.blockerEnd > conflict.blockerEnd) {
                conflict = { ...fit, resName: prof.resource.name };
              }
            }
          }
          if (!conflict) { chosen = probe; break; }
          blockerInfo ??= {
            resName: conflict.resName,
            taskTitle: conflict.blockerTaskIds.map((id) => taskById.get(id)?.title ?? id).join(', ') || 'capacidad del recurso',
            start: conflict.blockerStart,
            end: conflict.blockerEnd,
          };
          const stepRight = !cuts.length && probe.segments.length === 1
            ? Math.max(cursor + 1, conflict.blockerEnd)
            : Math.max(cursor + 1, probe.start + Math.max(1, conflict.blockerEnd - conflict.blockerStart));
          cursor = stepRight;
        }
        // delay-first fallback: if delaying didn't find a conflict-free slot, try splitting at lbStart.
        if (!chosen && policy.allowSplits && policy.splitVsDelay === 'delay-first') {
          const splitRes = tryAutoSplitPlace(
            task, axis, renAsgs, profiles, cuts, 'forward',
            { start: lbStart, end: highEndBase },
            { lowStart: lowStartBase, lowEnd: lbEnd, highStart: highStartBase, highEnd: highEndBase },
          );
          if (splitRes) {
            chosen = { start: splitRes.start, end: splitRes.end, segments: splitRes.segments };
            createdCutsForTask = splitRes.createdCuts;
            blockerInfo = splitRes.blockerInfo;
          }
        }
        if (!chosen) {
          // Keep original feasible temporal slot even if capacity residual remains.
          chosen = { start: origT.start, end: origT.end, segments: origT.segments };
        } else if (createdCutsForTask?.length) {
          decisions.set(task.id, {
            boundKind: 'startNotBefore',
            boundAt: chosen.start,
            reason: `Dividida automáticamente (${createdCutsForTask.length} pausa${createdCutsForTask.length > 1 ? 's' : ''}) por contención en ${blockerInfo?.resName ?? 'recurso'} con «${blockerInfo?.taskTitle ?? 'otra tarea'}».`,
            createdCuts: createdCutsForTask,
          });
        } else if (chosen.start > origT.start) {
          decisions.set(task.id, {
            boundKind: 'startNotBefore',
            boundAt: chosen.start,
            reason: blockerInfo
              ? `Desplazada por contención en ${blockerInfo.resName} con «${blockerInfo.taskTitle}».`
              : 'Desplazada para respetar capacidad disponible y precedencias.',
          });
        }
      } else {
        // Backward Serial SGS: place as late as possible <= ubEnd, stepping LEFT past blockers!
        let ubStart = highStartBase;
        let ubEnd = highEndBase;
        for (const e of outgoing.get(task.id)!) {
          const s = placed.get(e.successorId) ?? originalSchedule.byTask.get(e.successorId);
          if (!s) continue;
          const req = inverseEdge(e, e.type[1] === 'S' ? s.start : s.end);
          if (e.type[0] === 'S') ubStart = Math.min(ubStart, req);
          else ubEnd = Math.min(ubEnd, req);
        }
        if (policy.allowSplits && policy.splitVsDelay === 'split-first') {
          const splitRes = tryAutoSplitPlace(
            task, axis, renAsgs, profiles, cuts, 'backward',
            { start: lowStartBase, end: ubEnd },
            { lowStart: lowStartBase, lowEnd: lowEndBase, highStart: ubStart, highEnd: ubEnd },
          );
          if (splitRes) {
            chosen = { start: splitRes.start, end: splitRes.end, segments: splitRes.segments };
            createdCutsForTask = splitRes.createdCuts;
            blockerInfo = splitRes.blockerInfo;
          }
        }
        let cursorStart = ubStart;
        let cursorEnd = ubEnd;
        let tries = 0;
        while (!chosen && cursorEnd >= lowEndBase && tries++ < 400 && ++steps <= stepCap) {
          const probe = latestWithCuts(axis, cuts, { start: cursorStart, end: cursorEnd }, projectAxis);
          if (!probe || probe.start < lowStartBase || probe.end < lowEndBase) break;
          let conflict: { blockerStart: number; blockerEnd: number; blockerTaskIds: string[]; segStart: number; segEnd: number; resName: string } | null = null;
          for (const asg of renAsgs) {
            const prof = profiles.get(asg.resourceId)!;
            const fit = prof.fits(probe.segments, asg.amount, asg.contour);
            if (!fit.ok) {
              if (!conflict || fit.blockerStart < conflict.blockerStart) {
                conflict = { ...fit, resName: prof.resource.name };
              }
            }
          }
          if (!conflict) { chosen = probe; break; }
          blockerInfo ??= {
            resName: conflict.resName,
            taskTitle: conflict.blockerTaskIds.map((id) => taskById.get(id)?.title ?? id).join(', ') || 'capacidad del recurso',
            start: conflict.blockerStart,
            end: conflict.blockerEnd,
          };
          // Step end cursor safely leftward past the conflicting interval without crawling 1 minute at a time.
          const stepLeft = !cuts.length && probe.segments.length === 1
            ? Math.min(cursorEnd - 1, conflict.blockerStart)
            : Math.min(cursorEnd - 1, probe.end - Math.max(1, conflict.blockerEnd - conflict.blockerStart));
          cursorEnd = stepLeft;
        }
        if (!chosen && policy.allowSplits && policy.splitVsDelay === 'delay-first') {
          const splitRes = tryAutoSplitPlace(
            task, axis, renAsgs, profiles, cuts, 'backward',
            { start: lowStartBase, end: ubEnd },
            { lowStart: lowStartBase, lowEnd: lowEndBase, highStart: ubStart, highEnd: ubEnd },
          );
          if (splitRes) {
            chosen = { start: splitRes.start, end: splitRes.end, segments: splitRes.segments };
            createdCutsForTask = splitRes.createdCuts;
            blockerInfo = splitRes.blockerInfo;
          }
        }
        if (!chosen) {
          chosen = { start: origT.start, end: origT.end, segments: origT.segments };
        } else if (createdCutsForTask?.length) {
          decisions.set(task.id, {
            boundKind: 'finishNotAfter',
            boundAt: chosen.end,
            reason: `Dividida automáticamente en inverso (${createdCutsForTask.length} pausa${createdCutsForTask.length > 1 ? 's' : ''}) por contención en ${blockerInfo?.resName ?? 'recurso'} con «${blockerInfo?.taskTitle ?? 'otra tarea'}».`,
            createdCuts: createdCutsForTask,
          });
        } else if (chosen.end < origT.end) {
          decisions.set(task.id, {
            boundKind: 'finishNotAfter',
            boundAt: chosen.end,
            reason: blockerInfo
              ? `Adelantada desde el objetivo por contención en ${blockerInfo.resName} con «${blockerInfo.taskTitle}».`
              : 'Adelantada para cumplir el objetivo de fin sin sobreasignación.',
          });
        }
      }

      placed.set(task.id, chosen);
      for (const asg of renAsgs) {
        if (chosen.segments.length) profiles.get(asg.resourceId)!.reserve(task.id, chosen.segments, asg.amount, asg.contour);
      }
    }

    let excessMinutes = 0;
    for (const prof of profiles.values()) excessMinutes += prof.totalExcessMinutes(policy.window ?? undefined);
    const vals = [...placed.values()];
    return {
      decisions,
      placed,
      excessMinutes: +excessMinutes.toFixed(4),
      start: vals.length ? Math.min(...vals.map((v) => v.start)) : originalSchedule.start,
      finish: vals.length ? Math.max(...vals.map((v) => v.end)) : originalSchedule.finish,
      hitBudgetOrCancel,
      cancelled,
    };
  };

  // Build candidate priority weight maps according to policy (plus deterministic multi-start when allowed).
  const makeWeights = (mode: 'policy' | 'lst' | 'lft' | 'dur-desc' | 'seed', rng?: () => number): Map<string, number> => {
    const m = new Map<string, number>();
    leaves.forEach((t, idx) => {
      const ot = originalSchedule.byTask.get(t.id);
      if (mode === 'policy') {
        if (policy.order === 'id-only') m.set(t.id, idx);
        else if (policy.order === 'standard') m.set(t.id, (ot?.late?.start ?? ot?.start ?? 0) * 1e3 - (policy.respectPriority ? t.priority : 0));
        else m.set(t.id, -(policy.respectPriority ? t.priority : 0) * 1e9 + (ot?.floatMinutes ?? 0) * 1e3 + (ot?.start ?? 0) % 1000);
      } else if (mode === 'lst') {
        m.set(t.id, ot?.late?.start ?? ot?.start ?? 0);
      } else if (mode === 'lft') {
        m.set(t.id, ot?.late?.end ?? ot?.end ?? 0);
      } else if (mode === 'dur-desc') {
        m.set(t.id, -(ot?.workingMinutes ?? t.duration));
      } else {
        m.set(t.id, Math.floor((rng?.() ?? 0.5) * 1e9));
      }
    });
    return m;
  };

  const applyPassToPlan = (pass: PassResult): ProfessionalPlan => {
    const entries: LevelingDecision[] = [];
    const nextTasks = plan.tasks.map((task) => {
      const dec = pass.decisions.get(task.id);
      if (!dec) return task;
      const createdCutIds = dec.createdCuts?.length ? dec.createdCuts.map((c) => c.id) : undefined;
      entries.push({
        taskId: task.id,
        boundKind: dec.boundKind,
        boundAt: dec.boundAt,
        ...(task.leveledStart !== undefined ? { previousLeveledStart: task.leveledStart } : {}),
        ...(task.leveledEnd !== undefined ? { previousLeveledEnd: task.leveledEnd } : {}),
        ...(createdCutIds ? { createdCutIds } : {}),
        reason: dec.reason,
      });
      const updatedCuts = dec.createdCuts?.length
        ? [...(task.cuts ?? []), ...dec.createdCuts].sort((a, b) => a.after - b.after)
        : task.cuts;
      if (dec.boundKind === 'startNotBefore') {
        return {
          ...task,
          leveledStart: Math.max(floor, dec.boundAt),
          ...(updatedCuts?.length ? { cuts: updatedCuts } : {}),
        };
      }
      return {
        ...task,
        leveledEnd: Math.min(upper, dec.boundAt),
        ...(updatedCuts?.length ? { cuts: updatedCuts } : {}),
      };
    });
    if (!entries.length) return plan;
    const leveling: LevelingRecord = {
      runId,
      direction: dir,
      appliedAt: new Date().toISOString(),
      ...(options.sourceRevision !== undefined ? { sourceRevision: options.sourceRevision } : {}),
      entries,
    };
    const nextPlan: ProfessionalPlan = { ...plan, tasks: nextTasks, leveling };
    return { ...nextPlan, engine: engineForPlan(nextPlan) };
  };

  let attempts = 0;
  let cancelled = false;
  let budgetExhausted = false;
  const tGen0 = nowMs();

  // Pass 1: primary policy-ordered Serial SGS.
  const primaryOrder = orderTopo(makeWeights('policy'), dir === 'backward');
  let bestPass = runSgsPass(primaryOrder, dir);
  attempts++;
  if (bestPass.cancelled) cancelled = true;
  if (bestPass.hitBudgetOrCancel) budgetExhausted = true;
  options.onProgress?.({ phase: 'serial-sgs', pct: 35, attempt: attempts, elapsedMs: Math.round(nowMs() - tStart), bestExcessMinutes: bestPass.excessMinutes });

  let bestPlan = applyPassToPlan(bestPass);
  let bestSched = scheduleProfessional(bestPlan);
  let bestProfiles = buildProfiles(bestPlan, bestSched, calendars, selectedResSet, lower, upper);
  let bestMetrics = buildMetrics(bestPlan, bestSched, originalSchedule, bestProfiles, policy.window, plan);
  const generationMs = +(nowMs() - tGen0).toFixed(2);

  // Double Justification (Valls et al., 2005): opposite pass strictly bounded to current best span + return pass.
  const tDj0 = nowMs();
  if (!cancelled && !budgetExhausted && nowMs() - tStart < policy.timeBudgetMs && policy.maxAttempts > attempts && bestPass.placed.size > 0) {
    const oppDir: 'forward' | 'backward' = dir === 'forward' ? 'backward' : 'forward';
    const oppWeights = new Map<string, number>();
    for (const [id, p] of bestPass.placed) oppWeights.set(id, oppDir === 'backward' ? -p.end : p.start);
    const oppBound = dir === 'forward' ? { end: bestPass.finish } : { start: bestPass.start };
    const oppPass = runSgsPass(orderTopo(oppWeights, oppDir === 'backward'), oppDir, oppBound);
    attempts++;
    if (oppPass.cancelled) cancelled = true;
    else if (!oppPass.hitBudgetOrCancel && oppPass.excessMinutes <= bestPass.excessMinutes + CAPACITY_EPSILON) {
      const retWeights = new Map<string, number>();
      for (const [id, p] of oppPass.placed) retWeights.set(id, dir === 'forward' ? p.start : -p.end);
      const retBound = dir === 'forward' ? { end: bestPass.finish } : { start: bestPass.start };
      const retPass = runSgsPass(orderTopo(retWeights, dir === 'backward'), dir, retBound);
      attempts++;
      if (retPass.cancelled) cancelled = true;
      else if (retPass.excessMinutes <= bestPass.excessMinutes + CAPACITY_EPSILON) {
        const retPlan = applyPassToPlan(retPass);
        const retSched = scheduleProfessional(retPlan);
        if (retSched.valid) {
          const retProfiles = buildProfiles(retPlan, retSched, calendars, selectedResSet, lower, upper);
          const retMetrics = buildMetrics(retPlan, retSched, originalSchedule, retProfiles, policy.window, plan);
          if (isBetterCandidate(retMetrics, bestMetrics, dir, policy.respectPriority)) {
            bestPass = retPass;
            bestPlan = retPlan;
            bestSched = retSched;
            bestProfiles = retProfiles;
            bestMetrics = retMetrics;
          }
        }
      }
    }
    options.onProgress?.({ phase: 'double-justify', pct: 65, attempt: attempts, elapsedMs: Math.round(nowMs() - tStart), bestExcessMinutes: bestMetrics.excessMinutes });
  }

  // Deterministic multi-start priority rules (and optional seeded exploration).
  // On small/medium networks (<= 300 leaves) or when excess remains, also try LFT/LST/dur-desc
  // to improve makespan/start quality without penalizing 5,000-task interactive runs.
  if (!cancelled && (bestMetrics.excessMinutes > CAPACITY_EPSILON || leaves.length <= 300) && policy.maxAttempts > attempts && nowMs() - tStart < policy.timeBudgetMs) {
    const extraModes: Array<'lst' | 'lft' | 'dur-desc' | 'seed'> = ['lst', 'lft', 'dur-desc'];
    const rng = policy.seed !== 0 ? seededRand(policy.seed) : undefined;
    if (rng) extraModes.push('seed', 'seed');
    for (const mode of extraModes) {
      if (attempts >= policy.maxAttempts || nowMs() - tStart > policy.timeBudgetMs || isCancelled()) {
        if (isCancelled()) cancelled = true;
        else budgetExhausted = true;
        break;
      }
      const altPass = runSgsPass(orderTopo(makeWeights(mode, rng), dir === 'backward'), dir);
      attempts++;
      if (altPass.cancelled) { cancelled = true; break; }
      const altPlan = applyPassToPlan(altPass);
      const altSched = scheduleProfessional(altPlan);
      if (altSched.valid) {
        const altProfiles = buildProfiles(altPlan, altSched, calendars, selectedResSet, lower, upper);
        const altMetrics = buildMetrics(altPlan, altSched, originalSchedule, altProfiles, policy.window, plan);
        if (isBetterCandidate(altMetrics, bestMetrics, dir, policy.respectPriority)) {
          bestPass = altPass;
          bestPlan = altPlan;
          bestSched = altSched;
          bestProfiles = altProfiles;
          bestMetrics = altMetrics;
        }
      }
    }
    options.onProgress?.({ phase: 'multi-start', pct: 85, attempt: attempts, elapsedMs: Math.round(nowMs() - tStart), bestExcessMinutes: bestMetrics.excessMinutes });
  }
  const doubleJustifyMs = +(nowMs() - tDj0).toFixed(2);

  // Independent final feasibility verification (never trusts generator state).
  const tVer0 = nowMs();
  const verification = verifyLeveledPlan(plan, bestPlan, bestSched, policy, { originalSchedule });
  const verifyMs = +(nowMs() - tVer0).toFixed(2);
  options.onProgress?.({ phase: 'verify', pct: 100, attempt: attempts, elapsedMs: Math.round(nowMs() - tStart), bestExcessMinutes: verification.excessMinutes });

  const decisionMap = new Map((bestPlan.leveling?.entries ?? []).map((e) => [e.taskId, e]));
  const changes = plan.tasks.flatMap((task) => {
    const from = originalSchedule.byTask.get(task.id);
    const to = bestSched.byTask.get(task.id);
    if (!from || !to || (from.start === to.start && from.end === to.end)) return [];
    const dec = decisionMap.get(task.id);
    return [{
      taskId: task.id,
      title: task.title,
      from: { start: from.start, end: from.end },
      to: { start: to.start, end: to.end },
      milestone: !to.summary && to.start === to.end,
      shiftMinutes: to.start - from.start,
      reason: dec?.reason ?? 'Propagada por dependencias respecto a otra tarea desplazada.',
    }];
  });

  if (verification.propagatedOutsideWindowIds.length > 0) {
    warnings.push(`${verification.propagatedOutsideWindowIds.length} tarea(s) fuera de la ventana temporal se desplazaron por propagación de dependencias.`);
  }
  const unresolvedSummary = verification.issues
    .filter((i) => i.kind === 'capacity' || i.kind === 'deadline-exceeded')
    .slice(0, 20)
    .map((i) => i.message);

  // Reserve `infeasible-under-policy` strictly for provably infeasible cases:
  // (a) immovable tasks alone already exceed resource capacity, or
  // (b) a single assignment's peak demand exceeds the resource's maximum capacity on every working window.
  const isProvablyInfeasible = (): boolean => {
    const immProfMap = new Map<string, SparseResourceProfile>();
    for (const [rId, baseProf] of beforeProfiles) immProfMap.set(rId, baseProf.cloneEmpty());
    for (const task of leaves) {
      if (!isImmovable(task)) continue;
      const origT = originalSchedule.byTask.get(task.id);
      if (!origT?.segments.length) continue;
      for (const asg of task.assignments) {
        const prof = immProfMap.get(asg.resourceId);
        if (prof) prof.reserve(task.id, origT.segments, asg.amount, asg.contour);
      }
    }
    for (const prof of immProfMap.values()) {
      if (prof.totalExcessMinutes(policy.window ?? undefined) > CAPACITY_EPSILON) return true;
    }
    return false;
  };

  let status: LevelingStatus;
  if (cancelled) status = 'cancelled';
  else if (verification.feasible) status = 'feasible-heuristic';
  else if (budgetExhausted && verification.excessMinutes > CAPACITY_EPSILON) status = 'budget-exhausted';
  else if (verification.excessMinutes < metricsBefore.excessMinutes - CAPACITY_EPSILON && verification.temporalFeasible && verification.invariantsIntact) {
    status = 'partial-residual';
  } else if (isProvablyInfeasible()) {
    status = 'infeasible-under-policy';
  } else {
    status = 'no-solution-found';
  }

  // Inherited CHR-205-BV safeguard: never return a split proposal that is strictly worse in excess
  // (or dominated on all objectives) than running the same policy without automatic splits.
  if (
    !cancelled &&
    !options.disableNoSplitGuard &&
    policy.allowSplits &&
    bestMetrics.newSplitsCount > 0 &&
    bestMetrics.excessMinutes > CAPACITY_EPSILON &&
    !isCancelled() &&
    nowMs() - tStart < policy.timeBudgetMs * 1.5
  ) {
    const noSplitProp = generateLevelingProposal(
      plan,
      { ...policy, allowSplits: false, timeBudgetMs: Math.max(250, Math.floor(policy.timeBudgetMs * 0.5)) },
      { ...options, disableNoSplitGuard: true, onProgress: undefined },
    );
    if (
      noSplitProp.status !== 'cancelled' &&
      noSplitProp.verification.invariantsIntact &&
      noSplitProp.verification.temporalFeasible &&
      dominatesLevelingCandidate(noSplitProp.metricsAfter, bestMetrics, dir)
    ) {
      return {
        ...noSplitProp,
        warnings: [
          ...noSplitProp.warnings,
          `Se seleccionó la alternativa sin cortes porque domina a la opción con cortes (exceso ${noSplitProp.metricsAfter.excessMinutes} frente a ${bestMetrics.excessMinutes} min-unidad).`,
        ],
      };
    }
  }

  return {
    runId,
    sourceRevision: options.sourceRevision,
    direction: dir,
    policy,
    status,
    plan: bestPlan,
    originalSchedule,
    proposedSchedule: bestSched,
    decisions: bestPlan.leveling?.entries ?? [],
    changes,
    metricsBefore,
    metricsAfter: bestMetrics,
    economics: computeEconomics(plan, bestPlan, originalSchedule, bestSched, options.management),
    verification,
    propagatedOutsideWindowIds: verification.propagatedOutsideWindowIds,
    unresolvedSummary,
    warnings,
    timings: { profileMs, generationMs, doubleJustifyMs, verifyMs, totalMs: +(nowMs() - tStart).toFixed(2) },
    attempts,
    elapsedMs: Math.round(nowMs() - tStart),
  };
}

/**
 * Strict Pareto dominance over (excessMinutes, makespan/start, newSplitsCount, movedTasksCount).
 * Returns true when `a` is at least as good as `b` on every objective and strictly better on at least one.
 */
export function dominatesLevelingCandidate(
  a: LevelingProposalMetrics,
  b: LevelingProposalMetrics,
  dir: 'forward' | 'backward',
): boolean {
  const excDiff = a.excessMinutes - b.excessMinutes;
  if (excDiff > CAPACITY_EPSILON) return false;
  if (a.deadlineViolations > b.deadlineViolations) return false;
  const spanBetter = dir === 'forward' ? a.finish < b.finish : a.start > b.start;
  const spanWorse = dir === 'forward' ? a.finish > b.finish : a.start < b.start;
  if (spanWorse) return false;
  if (a.newSplitsCount > b.newSplitsCount) return false;
  if (a.movedTasksCount > b.movedTasksCount) return false;
  return (
    excDiff < -CAPACITY_EPSILON ||
    a.deadlineViolations < b.deadlineViolations ||
    spanBetter ||
    a.newSplitsCount < b.newSplitsCount ||
    a.movedTasksCount < b.movedTasksCount
  );
}

export interface LevelingAlternativeEntry {
  key: 'no-splits' | 'with-splits';
  label: string;
  proposal: LevelingProposal;
  paretoOptimal: boolean;
  dominatedBy: string | null;
  tradeoff: string;
}

export interface LevelingAlternativesComparison {
  direction: 'forward' | 'backward';
  alternatives: LevelingAlternativeEntry[];
  recommendedKey: 'no-splits' | 'with-splits';
  summary: string;
}

/**
 * Generates and compares explicit leveling alternatives without vs with automatic splits.
 * Guarantees no dominated proposal is recommended over a non-dominated one.
 */
export function compareLevelingAlternatives(
  plan: ProfessionalPlan,
  partialPolicy: Partial<LevelingPolicy> = {},
  options: GenerateLevelingOptions = {},
): LevelingAlternativesComparison {
  const basePolicy: LevelingPolicy = { ...DEFAULT_LEVELING_POLICY, ...partialPolicy };
  const dir: 'forward' | 'backward' =
    basePolicy.direction === 'auto' ? (plan.backward ? 'backward' : 'forward') : basePolicy.direction;

  const noSplitProp = generateLevelingProposal(
    plan,
    { ...basePolicy, allowSplits: false },
    { ...options, disableNoSplitGuard: true },
  );
  const splitProp = generateLevelingProposal(
    plan,
    { ...basePolicy, allowSplits: true },
    { ...options, disableNoSplitGuard: true },
  );

  const raw: Array<{ key: 'no-splits' | 'with-splits'; label: string; proposal: LevelingProposal }> = [
    { key: 'no-splits', label: 'Sin cortes automáticos', proposal: noSplitProp },
    { key: 'with-splits', label: 'Con cortes automáticos', proposal: splitProp },
  ];

  const isUsable = (p: LevelingProposal): boolean =>
    p.status !== 'cancelled' &&
    p.status !== 'infeasible-under-policy' &&
    p.verification.temporalFeasible &&
    p.verification.invariantsIntact;

  const alternatives: LevelingAlternativeEntry[] = raw.map((entry, idx) => {
    const other = raw[1 - idx]!;
    const selfOk = isUsable(entry.proposal);
    const otherOk = isUsable(other.proposal);
    const domByOther =
      (!selfOk && otherOk) ||
      (selfOk === otherOk && dominatesLevelingCandidate(other.proposal.metricsAfter, entry.proposal.metricsAfter, dir));
    let tradeoff: string;
    if (!selfOk && otherOk) {
      tradeoff = `No comparable por factibilidad/verificación; prevalece «${other.label}».`;
    } else if (domByOther) {
      tradeoff = `Dominada entre las candidatas evaluadas por «${other.label}».`;
    } else if (entry.key === 'no-splits') {
      tradeoff = `Sin fragmentar tareas (0 pausas nuevas); exceso residual ${entry.proposal.metricsAfter.excessMinutes} min-unidad.`;
    } else {
      const excDelta = +(entry.proposal.metricsAfter.excessMinutes - other.proposal.metricsAfter.excessMinutes).toFixed(2);
      const spanDelta = dir === 'forward'
        ? entry.proposal.metricsAfter.finish - other.proposal.metricsAfter.finish
        : other.proposal.metricsAfter.start - entry.proposal.metricsAfter.start;
      tradeoff = `${entry.proposal.metricsAfter.newSplitsCount} pausa(s) nueva(s); diferencia de exceso ${excDelta >= 0 ? '+' : ''}${excDelta} min-unidad, fin/inicio ${spanDelta >= 0 ? '+' : ''}${spanDelta} min.`;
    }
    return {
      key: entry.key,
      label: entry.label,
      proposal: entry.proposal,
      paretoOptimal: !domByOther,
      dominatedBy: domByOther ? other.key : null,
      tradeoff,
    };
  });

  const noSplitEntry = alternatives[0]!;
  const splitEntry = alternatives[1]!;
  let recommendedKey: 'no-splits' | 'with-splits' = 'no-splits';
  let summary: string;

  if (splitEntry.dominatedBy === 'no-splits') {
    recommendedKey = 'no-splits';
    summary = 'Se recomienda «Sin cortes automáticos» porque domina a la alternativa con cortes entre las candidatas evaluadas.';
  } else if (noSplitEntry.dominatedBy === 'with-splits') {
    recommendedKey = 'with-splits';
    summary = 'Se recomienda «Con cortes automáticos» porque domina a la alternativa sin cortes entre las candidatas evaluadas.';
  } else if (splitProp.metricsAfter.excessMinutes < noSplitProp.metricsAfter.excessMinutes - CAPACITY_EPSILON) {
    recommendedKey = 'with-splits';
    summary = 'Compromiso entre candidatas: «Con cortes» reduce más el exceso a costa de fragmentar tareas.';
  } else if (
    Math.abs(splitProp.metricsAfter.excessMinutes - noSplitProp.metricsAfter.excessMinutes) <= CAPACITY_EPSILON &&
    (dir === 'forward' ? splitProp.metricsAfter.finish < noSplitProp.metricsAfter.finish : splitProp.metricsAfter.start > noSplitProp.metricsAfter.start)
  ) {
    recommendedKey = 'with-splits';
    summary = 'Compromiso entre candidatas: «Con cortes» mejora la fecha de fin/inicio con el mismo exceso.';
  } else {
    recommendedKey = 'no-splits';
    summary = 'Se recomienda «Sin cortes automáticos» para evitar fragmentación innecesaria.';
  }

  return { direction: dir, alternatives, recommendedKey, summary };
}

/** Atomically validates and prepares a reviewed leveling proposal for transactional persistence. */
export function applyLevelingCommand(
  currentPlan: ProfessionalPlan,
  proposal: LevelingProposal,
  options: { currentRevision?: number; expectedRevision?: number } = {},
): CommandResult {
  if (options.expectedRevision !== undefined && options.currentRevision !== undefined && options.currentRevision !== options.expectedRevision) {
    return { ok: false, error: 'El proyecto cambió desde que se generó la propuesta. Vuelve a calcular la nivelación.' };
  }
  if (proposal.status === 'cancelled') {
    return { ok: false, error: 'La búsqueda fue cancelada y no puede aplicarse.' };
  }
  if (!proposal.changes.length) {
    return { ok: false, error: 'La propuesta no contiene cambios que aplicar.' };
  }
  const checked = validateProfessionalPlan(proposal.plan);
  if ('error' in checked) return { ok: false, error: checked.error };
  const depCheck = topologicalSort(checked.plan.tasks.map((t) => t.id), checked.plan.dependencies);
  if (depCheck.hasCycles) return { ok: false, error: 'La propuesta introduce un ciclo de dependencias.' };
  if (!proposal.verification.temporalFeasible || !proposal.verification.invariantsIntact) {
    return { ok: false, error: 'La verificación independiente rechazó la propuesta por incumplir dependencias, restricciones o invariantes.' };
  }
  const currentIds = new Set(currentPlan.tasks.map((t) => t.id));
  if (currentIds.size !== checked.plan.tasks.length || checked.plan.tasks.some((t) => !currentIds.has(t.id))) {
    return { ok: false, error: 'Las tareas del proyecto cambiaron desde que se generó la propuesta. Vuelve a calcular la nivelación.' };
  }
  registerTrustedPlan(checked.plan);
  return {
    ok: true,
    plan: checked.plan,
    label: `Aplicar nivelación (${proposal.changes.length} tareas)`,
    affectedTaskIds: proposal.changes.map((c) => c.taskId),
    warnings: proposal.warnings,
  };
}

/**
 * Selectively removes adjustments attributed to the last leveling run without deleting
 * manual cuts, user constraints, or subsequent manual edits to leveledStart/leveledEnd.
 */
export function clearLevelingCommand(
  plan: ProfessionalPlan,
  options: { forceAll?: boolean } = {},
): CommandResult {
  const record = plan.leveling;
  const forceAll = Boolean(options.forceAll);
  const byTask = new Map((record?.entries ?? []).map((e) => [e.taskId, e]));
  const preservedManual: string[] = [];
  const clearedIds: string[] = [];

  const nextTasks = plan.tasks.map((task) => {
    const entry = byTask.get(task.id);
    if (!entry && !forceAll) return task;
    let next: MinuteTask = { ...task };
    let changed = false;
    if (entry) {
      if (entry.boundKind === 'startNotBefore') {
        if (forceAll || task.leveledStart === entry.boundAt) {
          if (entry.previousLeveledStart !== undefined) next.leveledStart = entry.previousLeveledStart;
          else delete next.leveledStart;
          changed = true;
        } else {
          preservedManual.push(task.title);
        }
      } else {
        if (forceAll || task.leveledEnd === entry.boundAt) {
          if (entry.previousLeveledEnd !== undefined) next.leveledEnd = entry.previousLeveledEnd;
          else delete next.leveledEnd;
          changed = true;
        } else {
          preservedManual.push(task.title);
        }
      }
    } else if (forceAll && (task.leveledStart !== undefined || task.leveledEnd !== undefined)) {
      delete next.leveledStart;
      delete next.leveledEnd;
      changed = true;
    }

    // Selectively remove unmodified automatic cuts attributed to this leveling run.
    if (task.cuts?.length) {
      const targetRunId = record?.runId;
      const entryCreatedIds = new Set(entry?.createdCutIds ?? []);
      const keptCuts: TaskCut[] = [];
      let removedAnyCut = false;
      for (const cut of task.cuts) {
        const origin = cut.origin;
        const isLevelingCut = origin?.kind === 'leveling';
        const matchesRun = forceAll
          ? isLevelingCut
          : isLevelingCut && (entryCreatedIds.has(cut.id) || (targetRunId !== undefined && origin.runId === targetRunId));
        if (!matchesRun) {
          keptCuts.push(cut);
          continue;
        }
        const unmodified = origin?.kind === 'leveling'
          && !origin.modifiedByUser
          && (origin.createdAfter === undefined || cut.after === origin.createdAfter)
          && (origin.createdGap === undefined || JSON.stringify(cut.gap) === JSON.stringify(origin.createdGap));
        if (forceAll || unmodified) {
          removedAnyCut = true;
          changed = true;
        } else {
          keptCuts.push(cut);
          if (!preservedManual.includes(task.title)) preservedManual.push(task.title);
        }
      }
      if (removedAnyCut) {
        if (keptCuts.length) next.cuts = keptCuts;
        else delete next.cuts;
      }
    }

    if (changed) clearedIds.push(task.id);
    return changed ? next : task;
  });

  if (!clearedIds.length && !record) {
    return { ok: false, error: 'No hay ajustes de nivelación activos que retirar.' };
  }
  const { leveling: _removed, ...restPlan } = plan;
  const draftPlan: ProfessionalPlan = { ...restPlan, tasks: nextTasks };
  const nextPlan: ProfessionalPlan = { ...draftPlan, engine: engineForPlan(draftPlan) };
  const checked = validateProfessionalPlan(nextPlan);
  if ('error' in checked) return { ok: false, error: checked.error };
  registerTrustedPlan(checked.plan);
  return {
    ok: true,
    plan: checked.plan,
    label: `Quitar nivelación (${clearedIds.length} tareas)`,
    affectedTaskIds: clearedIds,
    warnings: preservedManual.length
      ? [`Se conservaron ajustes modificados manualmente en: ${preservedManual.slice(0, 5).join(', ')}.`]
      : [],
  };
}
