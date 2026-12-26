import { mergeIntervals, type WorkAxis } from './professional-calendar.js';
import type { Interval, MinuteResource, MinuteTask, PauseSpan, TaskCut } from './professional-types.js';

export interface SplitAxis {
  work: WorkAxis;
  duration: number;
  continuous: boolean;
  continuousWithoutCalendar: boolean;
}

export interface SplitPlacement extends Interval {
  segments: Interval[];
  pauses: PauseSpan[];
}

export interface TaskSplitSummary {
  activeMinutes: number;
  elapsedMinutes: number;
  explicitPauseMinutes: number;
  nonWorkingInsidePausesMinutes: number;
  calendarWaitMinutes: number;
  totalIdleMinutes: number;
  segmentCount: number;
  cutCount: number;
}

/** Computes a task's effective duration in minutes using the same formula as the scheduler. */
export function effectiveTaskDuration(
  task: Pick<MinuteTask, 'duration' | 'type' | 'work' | 'assignments'>,
  resources: ReadonlyMap<string, Pick<MinuteResource, 'kind'>>,
): number | null {
  const driven = task.type === 'fixed-work' || (task.type === 'fixed-units' && task.work !== null);
  if (!driven) return task.duration;
  if (task.work === null) return null;
  if (task.work === 0) return 0;
  let workRate = 0;
  for (const alloc of task.assignments) {
    const res = resources.get(alloc.resourceId);
    if (res && res.kind !== 'material') workRate += alloc.amount / 100;
  }
  if (workRate <= 0) return null;
  return Math.ceil(task.work / workRate - 1e-10);
}

/** Returns cuts that are no longer strictly inside (0, effectiveDuration). */
export function cutsConflictWithDuration(cuts: readonly TaskCut[] | undefined, effectiveDuration: number): TaskCut[] {
  if (!cuts?.length) return [];
  return cuts.filter((cut) => cut.after <= 0 || cut.after >= effectiveDuration);
}

function placeSingleBlock(axis: SplitAxis, bound: number, length: number): { start: number; end: number; segments: Interval[] } | null {
  if (bound < axis.work.first || bound > axis.work.last) return null;
  if (length <= 0) return { start: bound, end: bound, segments: [] };
  if (axis.continuousWithoutCalendar) {
    const end = bound + length;
    return end <= axis.work.last ? { start: bound, end, segments: [{ start: bound, end }] } : null;
  }
  let remaining = length;
  let segments: Interval[] = [];
  for (const interval of axis.work.intervals(bound, axis.work.last, false)) {
    const previous = segments.at(-1);
    if (axis.continuous && previous && previous.end !== interval.start) {
      segments = [];
      remaining = length;
    }
    const take = Math.min(remaining, interval.end - interval.start);
    segments.push({ start: interval.start, end: interval.start + take });
    remaining -= take;
    if (!remaining) {
      const merged = mergeIntervals(segments);
      return { start: merged[0]!.start, end: merged.at(-1)!.end, segments: merged };
    }
  }
  return null;
}

/**
 * Places a split task starting at or after `bound` while respecting all cuts monotonically.
 *
 * Monotonicity theorem (CHR-204-C):
 * Each block placement and each gap function (`f + m`, `shift(f, m)`, `max(f, at)`) is
 * non-decreasing in its input minute. Therefore both `start(bound)` and `end(bound)` are
 * non-decreasing, enabling exact exponential+binary search for `earliestWithCuts` and
 * `latestWithCuts` without subtracting durations backward across discontinuous gaps.
 */
export function placeWithCuts(
  axis: SplitAxis,
  bound: number,
  cuts: readonly TaskCut[],
  projectAxis?: WorkAxis,
): SplitPlacement | null {
  if (!cuts.length) {
    const single = placeSingleBlock(axis, bound, axis.duration);
    return single ? { ...single, pauses: [] } : null;
  }
  if (bound < axis.work.first || bound > axis.work.last || axis.duration <= 0) return null;

  const allSegments: Interval[] = [];
  const pauses: PauseSpan[] = [];
  let cursor = bound;
  let consumed = 0;

  for (let i = 0; i <= cuts.length; i++) {
    const nextCut = cuts[i];
    const targetAfter = nextCut ? nextCut.after : axis.duration;
    const blockLength = targetAfter - consumed;
    if (blockLength <= 0) return null;

    const placed = placeSingleBlock(axis, cursor, blockLength);
    if (!placed) return null;

    if (i > 0) {
      const prevPause = pauses[i - 1]!;
      prevPause.end = placed.start;
      prevPause.calendarWaitMinutes = Math.max(0, placed.start - cursor);
    }

    for (const seg of placed.segments) allSegments.push(seg);
    consumed = targetAfter;

    if (!nextCut) break;

    const gapStart = placed.end;
    let resumeMin: number | null;
    let requestedMinutes: number | null = null;
    let expired = false;

    const gap = nextCut.gap;
    if (gap.basis === 'resumeNotBefore') {
      resumeMin = Math.max(gapStart, gap.at);
      expired = gap.at <= gapStart;
    } else if (gap.basis === 'elapsed') {
      requestedMinutes = gap.minutes;
      resumeMin = gapStart + gap.minutes;
    } else {
      requestedMinutes = gap.minutes;
      resumeMin = axis.work.shift(gapStart, gap.minutes);
    }

    if (resumeMin === null || resumeMin > axis.work.last) return null;

    // Count non-working overlap strictly inside [gapStart, resumeMin) using the calendar axis
    // without double counting calendar waiting that happens AFTER resumeMin.
    let overlapNonWorkingMinutes = 0;
    if (resumeMin > gapStart) {
      const refAxis = projectAxis ?? axis.work;
      const workingInside = refAxis.between(gapStart, resumeMin);
      overlapNonWorkingMinutes = Math.max(0, (resumeMin - gapStart) - workingInside);
    }

    pauses.push({
      cutId: nextCut.id,
      start: gapStart,
      end: resumeMin,
      basis: nextCut.gap.basis,
      requestedMinutes,
      ...(nextCut.reason ? { reason: nextCut.reason } : {}),
      ...(expired ? { expired: true } : {}),
      overlapNonWorkingMinutes,
      calendarWaitMinutes: 0,
    });

    cursor = resumeMin;
  }

  const segments = mergeIntervals(allSegments);
  if (!segments.length) return null;
  return { start: segments[0]!.start, end: segments.at(-1)!.end, segments, pauses };
}

/** Finds the earliest valid placement of a split task satisfying `start >= lower.start && end >= lower.end`. */
export function earliestWithCuts(
  axis: SplitAxis,
  cuts: readonly TaskCut[],
  lower: { start: number; end: number },
  projectAxis?: WorkAxis,
): SplitPlacement | null {
  const first = placeWithCuts(axis, lower.start, cuts, projectAxis);
  if (!first || first.end >= lower.end) return first;

  // Monotone exponential + binary search for smallest x >= lower.start with end(x) >= lower.end.
  let lo = lower.start;
  let step = Math.max(1, lower.end - first.end);
  let hi = Math.min(axis.work.last, lo + step);
  let found: SplitPlacement | null = null;
  while (true) {
    const probe = placeWithCuts(axis, hi, cuts, projectAxis);
    if (!probe) break;
    if (probe.end >= lower.end) {
      found = probe;
      break;
    }
    if (hi >= axis.work.last) return null;
    lo = hi;
    step *= 2;
    hi = Math.min(axis.work.last, lo + step);
  }
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const probe = placeWithCuts(axis, mid, cuts, projectAxis);
    if (!probe) {
      hi = mid;
    } else if (probe.end >= lower.end) {
      hi = mid;
      found = probe;
    } else {
      lo = mid;
    }
  }
  return found;
}

/**
 * Finds the latest valid placement of a split task satisfying `start <= upper.start && end <= upper.end`.
 * Uses exact monotone exponential+binary search backward so discontinuous jumps across lunch/breaks
 * (e.g. CHR-204-D Reference #6: 11:00 -> 16:00 while 11:01 -> 17:01 > 17:00) are exact.
 */
export function latestWithCuts(
  axis: SplitAxis,
  cuts: readonly TaskCut[],
  upper: { start: number; end: number },
  projectAxis?: WorkAxis,
): SplitPlacement | null {
  const fits = (p: SplitPlacement | null): p is SplitPlacement =>
    p !== null && p.start <= upper.start && p.end <= upper.end;

  const firstPossible = axis.work.first;
  let hi = Math.min(axis.work.last, upper.start, upper.end);
  if (hi < firstPossible) return null;

  const atHi = placeWithCuts(axis, hi, cuts, projectAxis);
  if (fits(atHi)) return atHi;

  // Exponential search backward from `hi` to bracket the feasible boundary quickly.
  let lo = hi;
  let best: SplitPlacement | null = null;
  let step = Math.max(1, axis.duration);
  while (lo > firstPossible) {
    const next = Math.max(firstPossible, lo - step);
    const probe = placeWithCuts(axis, next, cuts, projectAxis);
    if (fits(probe)) {
      best = probe;
      lo = next;
      break;
    }
    hi = next;
    lo = next;
    step *= 2;
  }
  if (!best) return null;

  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const probe = placeWithCuts(axis, mid, cuts, projectAxis);
    if (fits(probe)) {
      lo = mid;
      best = probe;
    } else {
      hi = mid;
    }
  }
  return best;
}

/** Computes idle vs active breakdown without double counting non-working minutes inside explicit pauses. */
export function splitSummary(timing: { start: number; end: number; segments: readonly Interval[]; pauses?: readonly PauseSpan[] }): TaskSplitSummary {
  const activeMinutes = timing.segments.reduce((sum, seg) => sum + (seg.end - seg.start), 0);
  const elapsedMinutes = Math.max(0, timing.end - timing.start);
  const pauses = timing.pauses ?? [];
  let explicitPauseMinutes = 0;
  let nonWorkingInsidePausesMinutes = 0;
  let calendarWaitMinutes = 0;
  for (const p of pauses) {
    const minWindow = Math.max(0, (p.end - p.start) - p.calendarWaitMinutes);
    explicitPauseMinutes += minWindow;
    nonWorkingInsidePausesMinutes += p.overlapNonWorkingMinutes;
    calendarWaitMinutes += p.calendarWaitMinutes;
  }
  return {
    activeMinutes,
    elapsedMinutes,
    explicitPauseMinutes,
    nonWorkingInsidePausesMinutes,
    calendarWaitMinutes,
    totalIdleMinutes: Math.max(0, elapsedMinutes - activeMinutes),
    segmentCount: timing.segments.length,
    cutCount: pauses.length,
  };
}
