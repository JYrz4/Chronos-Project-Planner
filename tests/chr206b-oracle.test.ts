// CHR-206-B — Independent exact oracle for the unified multi-project scheduler.
//
// The reference solver below is deliberately naive: it materialises UTC work calendars
// minute by minute as boolean arrays and scans minute by minute for every placement,
// lag shift, float measurement, and cut pause. It NEVER calls the engine's scheduling
// helpers (WorkAxis, place, earliest, latest, placeWithCuts, earliestWithCuts,
// latestWithCuts, shiftLag, allowedHigh, detectGlobalCycle, …). Only fixture builders
// (createMinuteProject, emptyMinuteTask, ProjectClock) are shared with the main suite.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  scheduleMultiProject,
  type MultiProjectInputProject,
} from '../engine/portfolio-scheduler.js';
import type {
  ExternalDependencyRecord,
  ExternalDependencyType,
  MultiProjectScheduleResult,
} from '../engine/portfolio-types.js';
import { createMinuteProject } from '../engine/professional-conversion.js';
import {
  emptyMinuteTask,
  MINUTES_PER_DAY as DAY,
  type CutGap,
  type MinuteCalendar,
  type MinuteDependency,
  type ProfessionalPlan,
  type TaskCut,
  type TimeBasis,
} from '../engine/professional-types.js';
import type { ChronosProject, DependencyType } from '../engine/types.js';

/** Monday 2026-01-05 08:00 UTC. */
const START = Date.UTC(2026, 0, 5, 8, 0, 0) / 60_000;

// ---------------------------------------------------------------------------
// Oracle calendars (UTC only, week-shift definitions expanded minute by minute)
// ---------------------------------------------------------------------------

const sh = (start: number, end: number) => ({ start, end });
const WEEK_8H = [[], [sh(480, 1020)], [sh(480, 1020)], [sh(480, 1020)], [sh(480, 1020)], [sh(480, 1020)], []];
const WEEK_SPLIT = [[], [sh(480, 720), sh(780, 1020)], [sh(480, 720), sh(780, 1020)], [sh(480, 720), sh(780, 1020)], [sh(480, 720), sh(780, 1020)], [sh(480, 720), sh(780, 1020)], []];
const WEEK_AM = [[], [sh(480, 720)], [sh(480, 720)], [sh(480, 720)], [sh(480, 720)], [sh(480, 720)], []];
const WEEK_NIGHT = [[], [sh(1320, 1800)], [sh(1320, 1800)], [sh(1320, 1800)], [sh(1320, 1800)], [sh(1320, 1800)], []];
const WEEK_24 = Array.from({ length: 7 }, () => [sh(0, 1440)]);

function oracleCalendarList(): MinuteCalendar[] {
  return [
    { id: 'o8', name: 'Jornada 8h', week: WEEK_8H, exceptions: [] },
    { id: 'osplit', name: 'Jornada partida', week: WEEK_SPLIT, exceptions: [] },
    { id: 'oam', name: 'Solo mañanas', week: WEEK_AM, exceptions: [] },
    { id: 'onight', name: 'Turno nocturno', week: WEEK_NIGHT, exceptions: [] },
    { id: 'o24', name: '24/7', week: WEEK_24, exceptions: [] },
    {
      id: 'oholiday',
      name: '8h con festivos',
      week: WEEK_8H,
      exceptions: [
        { date: '2026-01-07', shifts: [], label: 'Festivo entre semana' },
        { date: '2026-01-08', shifts: [sh(600, 840)], label: 'Jornada reducida' },
        { date: '2026-01-10', shifts: [sh(540, 720)], label: 'Sábado laborable' },
      ],
    },
  ];
}

const ORACLE_W0 = START - 5 * DAY;
const ORACLE_W1 = START + 55 * DAY;

/** Boolean working-minute set built directly from the raw calendar definition in UTC. */
class OracleWork {
  readonly flags = new Uint8Array(ORACLE_W1 - ORACLE_W0);
  constructor(readonly calendar: MinuteCalendar) {
    const exceptions = new Map(calendar.exceptions.map((e) => [e.date, e.shifts]));
    const dateOf = (day: number) => new Date(day * DAY * 60_000).toISOString().slice(0, 10);
    const mark = (from: number, to: number) => {
      for (let m = Math.max(from, ORACLE_W0); m < Math.min(to, ORACLE_W1); m++) this.flags[m - ORACLE_W0] = 1;
    };
    const firstDay = Math.floor(ORACLE_W0 / DAY);
    const lastDay = Math.floor((ORACLE_W1 - 1) / DAY);
    for (let day = firstDay; day <= lastDay; day++) {
      const wd = new Date(day * DAY * 60_000).getUTCDay();
      const override = exceptions.get(dateOf(day));
      const shifts = override ?? calendar.week[wd]!;
      for (const s of shifts) mark(day * DAY + s.start, day * DAY + Math.min(s.end, DAY));
      if (!override) {
        const prevWd = new Date((day - 1) * DAY * 60_000).getUTCDay();
        const carry = exceptions.get(dateOf(day - 1)) ?? calendar.week[prevWd]!;
        for (const s of carry) if (s.end > DAY) mark(day * DAY, day * DAY + (s.end - DAY));
      }
    }
  }
  isWorking(m: number): boolean {
    return m >= ORACLE_W0 && m < ORACLE_W1 && this.flags[m - ORACLE_W0] === 1;
  }
  firstWorkingAtOrAfter(bound: number): number | null {
    for (let m = Math.max(bound, ORACLE_W0); m < ORACLE_W1; m++) if (this.flags[m - ORACLE_W0] === 1) return m;
    return null;
  }
  lastWorkingBefore(bound: number): number | null {
    for (let m = Math.min(bound, ORACLE_W1) - 1; m >= ORACLE_W0; m--) if (this.flags[m - ORACLE_W0] === 1) return m;
    return null;
  }
  /** Equivalent to WorkAxis.shift: consume `by` working minutes forward (by>0) or backward (by<0). */
  shift(instant: number, by: number): number | null {
    if (!by) return instant;
    if (by > 0) {
      let remaining = by;
      const first = this.firstWorkingAtOrAfter(instant);
      if (first === null) return null;
      for (let m = first; m < ORACLE_W1; m++) {
        if (!this.isWorking(m)) continue;
        remaining--;
        if (remaining === 0) return m + 1;
      }
      return null;
    }
    let remaining = -by;
    for (let m = Math.min(instant, ORACLE_W1) - 1; m >= ORACLE_W0; m--) {
      if (!this.isWorking(m)) continue;
      remaining--;
      if (remaining === 0) return m;
    }
    return null;
  }
  /** Signed count of working minutes in [from, to): negative when from > to. */
  between(from: number, to: number): number {
    if (from > to) return -this.between(to, from);
    let total = 0;
    for (let m = Math.max(from, ORACLE_W0); m < Math.min(to, ORACLE_W1); m++) if (this.flags[m - ORACLE_W0] === 1) total++;
    return total;
  }
}

interface Seg {
  start: number;
  end: number;
}
interface OPlace {
  start: number;
  end: number;
  segments: Seg[];
}
interface OAxis {
  work: OracleWork;
  projectWork: OracleWork;
  duration: number;
  continuousWithoutCalendar: boolean;
  cuts?: readonly TaskCut[];
}

function mergeSegs(list: Seg[]): Seg[] {
  const sorted = [...list].sort((a, b) => a.start - b.start || a.end - b.end);
  const out: Seg[] = [];
  for (const seg of sorted) {
    const last = out.at(-1);
    if (last && seg.start <= last.end) last.end = Math.max(last.end, seg.end);
    else out.push({ ...seg });
  }
  return out;
}

/** Scans forward from `bound`, occupying `duration` working minutes (or raw minutes when continuous). */
function placeFwdBlock(axis: OAxis, bound: number, duration: number): OPlace | null {
  if (bound < ORACLE_W0 || bound > ORACLE_W1) return null;
  if (duration <= 0) return { start: bound, end: bound, segments: [] };
  if (axis.continuousWithoutCalendar) {
    const end = bound + duration;
    return end <= ORACLE_W1 ? { start: bound, end, segments: [{ start: bound, end }] } : null;
  }
  const first = axis.work.firstWorkingAtOrAfter(bound);
  if (first === null) return null;
  const start: number = first;
  let m: number = first;
  let remaining = duration;
  const segments: Seg[] = [];
  while (remaining > 0) {
    if (m >= ORACLE_W1) return null;
    if (!axis.work.isWorking(m)) { m++; continue; }
    let end: number = m;
    while (remaining > 0 && end < ORACLE_W1 && axis.work.isWorking(end)) { end++; remaining--; }
    segments.push({ start: m, end });
    m = end;
  }
  return { start, end: segments.at(-1)!.end, segments: mergeSegs(segments) };
}

/** Scans backward from `bound`, occupying `duration` minutes ending at the last working minute before it. */
function placeRevBlock(axis: OAxis, bound: number, duration: number): OPlace | null {
  if (bound < ORACLE_W0 || bound > ORACLE_W1) return null;
  if (duration <= 0) return { start: bound, end: bound, segments: [] };
  if (axis.continuousWithoutCalendar) {
    const start = bound - duration;
    return start >= ORACLE_W0 ? { start, end: bound, segments: [{ start, end: bound }] } : null;
  }
  let m = axis.work.lastWorkingBefore(bound);
  if (m === null) return null;
  let remaining = duration;
  const minutes: number[] = [];
  while (remaining > 0) {
    if (m < ORACLE_W0) return null;
    if (axis.work.isWorking(m)) { minutes.push(m); remaining--; }
    m--;
  }
  minutes.reverse();
  const segments: Seg[] = [];
  for (const minute of minutes) {
    const last = segments.at(-1);
    if (last && minute === last.end) last.end = minute + 1;
    else segments.push({ start: minute, end: minute + 1 });
  }
  return { start: minutes[0]!, end: segments.at(-1)!.end, segments: mergeSegs(segments) };
}

function placeFwd(axis: OAxis, bound: number): OPlace | null {
  return placeFwdBlock(axis, bound, axis.duration);
}
function placeRev(axis: OAxis, bound: number): OPlace | null {
  return placeRevBlock(axis, bound, axis.duration);
}

/** Naive translation of earliest(axis, lower). */
function earliestOracle(axis: OAxis, lower: { start: number; end: number }): OPlace | null {
  const first = placeFwd(axis, lower.start);
  if (!first || first.end >= lower.end) return first;
  const previous = placeRev(axis, lower.end);
  if (!previous) return placeFwd(axis, Math.max(lower.start, lower.end - axis.duration));
  return placeFwd(axis, Math.max(lower.start, previous.start + (previous.end < lower.end ? 1 : 0)));
}

/** Naive translation of latest(axis, upper) for paths without resources. */
function latestOracle(axis: OAxis, upper: { start: number; end: number }): OPlace | null {
  const last = placeRev(axis, upper.end);
  if (!last || last.start <= upper.start) return last;
  if (!axis.duration || axis.continuousWithoutCalendar) return placeFwd(axis, upper.start);
  // Non-continuous working task: place starting at the last working minute <= upper.start.
  let m = upper.start;
  if (m > ORACLE_W1) m = ORACLE_W1;
  while (m >= ORACLE_W0 && !axis.work.isWorking(m)) m--;
  if (m < ORACLE_W0) return null;
  return placeFwd(axis, m);
}

/** Brute-force forward placement of a split task from every candidate bound, minute by minute. */
function placeWithCutsOracle(axis: OAxis, bound: number, cuts: readonly TaskCut[]): OPlace | null {
  if (!cuts.length) return placeFwdBlock(axis, bound, axis.duration);
  if (bound < ORACLE_W0 || bound > ORACLE_W1 || axis.duration <= 0) return null;
  const allSegments: Seg[] = [];
  let cursor = bound;
  let consumed = 0;
  for (let i = 0; i <= cuts.length; i++) {
    const nextCut = cuts[i];
    const targetAfter = nextCut ? nextCut.after : axis.duration;
    const blockLength = targetAfter - consumed;
    if (blockLength <= 0) return null;
    const placed = placeFwdBlock(axis, cursor, blockLength);
    if (!placed) return null;
    for (const seg of placed.segments) allSegments.push(seg);
    consumed = targetAfter;
    if (!nextCut) break;
    const gap: CutGap = nextCut.gap;
    const gapStart = placed.end;
    let resume: number | null;
    if (gap.basis === 'resumeNotBefore') resume = Math.max(gapStart, gap.at);
    else if (gap.basis === 'elapsed') resume = gapStart + gap.minutes;
    else resume = axis.work.shift(gapStart, gap.minutes);
    if (resume === null || resume > ORACLE_W1) return null;
    cursor = resume;
  }
  const segments = mergeSegs(allSegments);
  if (!segments.length) return null;
  return { start: segments[0]!.start, end: segments.at(-1)!.end, segments };
}

/** Smallest bound x >= lower.start whose split placement ends at/after lower.end. */
function earliestWithCutsOracle(axis: OAxis, cuts: readonly TaskCut[], lower: { start: number; end: number }): OPlace | null {
  const first = placeWithCutsOracle(axis, lower.start, cuts);
  if (!first || first.end >= lower.end) return first;
  const limit = Math.min(ORACLE_W1 - 1, lower.end + 20 * DAY);
  for (let x = lower.start + 1; x <= limit; x++) {
    const probe = placeWithCutsOracle(axis, x, cuts);
    if (probe && probe.end >= lower.end) return probe;
  }
  return null;
}

/** Largest bound x <= min(upper.start, upper.end) whose split placement fits start <= upper.start and end <= upper.end. */
function latestWithCutsOracle(axis: OAxis, cuts: readonly TaskCut[], upper: { start: number; end: number }): OPlace | null {
  const hi = Math.min(ORACLE_W1, upper.start, upper.end);
  if (hi < ORACLE_W0) return null;
  const fits = (p: OPlace | null): p is OPlace => p !== null && p.start <= upper.start && p.end <= upper.end;
  for (let x = hi; x >= ORACLE_W0; x--) {
    const probe = placeWithCutsOracle(axis, x, cuts);
    if (fits(probe)) return probe;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Oracle unified graph
// ---------------------------------------------------------------------------

interface OracleTaskSpec {
  id: string;
  duration: number;
  basis?: TimeBasis;
  cuts?: readonly TaskCut[];
}
interface OracleProjectSpec {
  id: string;
  calendarId: string;
  tasks: OracleTaskSpec[];
  deps: MinuteDependency[];
}
interface OracleLinkSpec {
  id: string;
  sourceProjectId: string;
  sourceTaskId: string;
  targetProjectId: string;
  targetTaskId: string;
  type: DependencyType;
  lagMinutes: number;
  lagBasis: TimeBasis;
  lagCalendar: 'source' | 'target';
}
interface OracleTiming {
  start: number;
  end: number;
  earlyStart: number;
  earlyEnd: number;
  lateStart: number;
  lateEnd: number;
  totalFloat: number;
  freeFloat: number;
  critical: boolean;
  driving: string[];
  segments: Seg[];
}
interface OracleResult {
  timings: Map<string, OracleTiming>;
  criticalChains: string[][];
}

const nodeKey = (projectId: string, taskId: string): string => JSON.stringify(['task', projectId, '', taskId]);

interface OEdge {
  id: string;
  type: DependencyType;
  lag: number;
  basis: TimeBasis;
  lagCalendar: 'source' | 'target';
  fromKey: string;
  toKey: string;
  fromProjectId: string;
  toProjectId: string;
}

const startSource = (e: { type: DependencyType }) => e.type[0] === 'S';
const startTarget = (e: { type: DependencyType }) => e.type[1] === 'S';
const anchor = (p: { start: number; end: number }, isStart: boolean) => (isStart ? p.start : p.end);

function oracleSchedule(input: {
  calendars: MinuteCalendar[];
  projects: OracleProjectSpec[];
  links: OracleLinkSpec[];
}): OracleResult {
  const workCache = new Map<string, OracleWork>();
  const workOf = (calendarId: string) => {
    let w = workCache.get(calendarId);
    if (!w) { w = new OracleWork(input.calendars.find((c) => c.id === calendarId)!); workCache.set(calendarId, w); }
    return w;
  };

  const taskInfo = new Map<string, { pid: string; spec: OracleTaskSpec; key: string; projectWork: OracleWork }>();
  const leafKeys: string[] = [];
  const edges: OEdge[] = [];
  for (const proj of input.projects) {
    const projectWork = workOf(proj.calendarId);
    for (const t of proj.tasks) {
      const key = nodeKey(proj.id, t.id);
      leafKeys.push(key);
      taskInfo.set(key, { pid: proj.id, spec: t, key, projectWork });
    }
    for (const d of proj.deps) {
      edges.push({
        id: `${proj.id}:${d.id}`,
        type: d.type,
        lag: d.lag,
        basis: d.basis,
        lagCalendar: 'source',
        fromKey: nodeKey(proj.id, d.predecessorId),
        toKey: nodeKey(proj.id, d.successorId),
        fromProjectId: proj.id,
        toProjectId: proj.id,
      });
    }
  }
  for (const link of input.links) {
    edges.push({
      id: link.id,
      type: link.type,
      lag: link.lagMinutes,
      basis: link.lagBasis,
      lagCalendar: link.lagCalendar,
      fromKey: nodeKey(link.sourceProjectId, link.sourceTaskId),
      toKey: nodeKey(link.targetProjectId, link.targetTaskId),
      fromProjectId: link.sourceProjectId,
      toProjectId: link.targetProjectId,
    });
  }
  const incoming = new Map<string, OEdge[]>();
  const outgoing = new Map<string, OEdge[]>();
  for (const k of leafKeys) { incoming.set(k, []); outgoing.set(k, []); }
  for (const e of edges) {
    assert.ok(incoming.has(e.toKey) && outgoing.has(e.fromKey), `arista fuera del grafo: ${e.id}`);
    incoming.get(e.toKey)!.push(e);
    outgoing.get(e.fromKey)!.push(e);
  }

  // Kahn topological order — same deterministic tie-breaking as the engine (sorted zero-in-degree queue).
  const inDeg = new Map<string, number>();
  for (const k of leafKeys) inDeg.set(k, incoming.get(k)!.length);
  const queue = leafKeys.filter((k) => inDeg.get(k) === 0).sort();
  const order: string[] = [];
  for (let qi = 0; qi < queue.length; qi++) {
    const k = queue[qi]!;
    order.push(k);
    for (const e of outgoing.get(k)!) {
      const next = inDeg.get(e.toKey)! - 1;
      inDeg.set(e.toKey, next);
      if (next === 0) queue.push(e.toKey);
    }
  }
  assert.equal(order.length, leafKeys.length, 'el grafo de prueba debe ser acíclico');

  const projectWorkOf = (pid: string) => workOf(input.projects.find((p) => p.id === pid)!.calendarId);
  const axisOf = (key: string): OAxis => {
    const info = taskInfo.get(key)!;
    const basis = info.spec.basis ?? 'working';
    return {
      work: info.projectWork,
      projectWork: info.projectWork,
      duration: info.spec.duration,
      continuousWithoutCalendar: basis === 'elapsed',
      cuts: info.spec.cuts,
    };
  };
  const hasCuts = (key: string) => Boolean(taskInfo.get(key)!.spec.cuts?.length);

  const shiftLag = (edge: OEdge, value: number): number => {
    if (edge.basis === 'elapsed' || edge.lag === 0) return value + edge.lag;
    const calWork = projectWorkOf(edge.lagCalendar === 'target' ? edge.toProjectId : edge.fromProjectId);
    const shifted = calWork.shift(value, edge.lag);
    if (shifted !== null) return shifted;
    return edge.lag < 0 ? -Infinity : Infinity;
  };
  const inverseLag = (edge: OEdge, limit: number): number => {
    if (edge.basis === 'elapsed' || edge.lag === 0) return limit - edge.lag;
    const calWork = projectWorkOf(edge.lagCalendar === 'target' ? edge.toProjectId : edge.fromProjectId);
    if (edge.lag > 0) return calWork.shift(limit, -edge.lag) ?? ORACLE_W0 - 1;
    const after = calWork.shift(limit + 1, -edge.lag);
    return after === null ? ORACLE_W1 : after - 1;
  };

  const earlyMap = new Map<string, OPlace>();
  const selectedMap = new Map<string, OPlace>();
  let globalFinish = -Infinity;
  for (const key of order) {
    const info = taskInfo.get(key)!;
    const axis = axisOf(key);
    const low = { start: START, end: START };
    for (const edge of incoming.get(key)!) {
      const pred = earlyMap.get(edge.fromKey);
      assert.ok(pred, `predecesora sin fechas: ${edge.fromKey}`);
      const target = startTarget(edge) ? 'start' : 'end';
      low[target] = Math.max(low[target], shiftLag(edge, anchor(pred, startSource(edge))));
    }
    const placed = hasCuts(key)
      ? earliestWithCutsOracle(axis, axis.cuts!, low)
      : earliestOracle(axis, low);
    assert.ok(placed, `oráculo sin colocación factible para ${info.pid}/${info.spec.id}`);
    earlyMap.set(key, placed);
    selectedMap.set(key, placed);
    globalFinish = Math.max(globalFinish, placed.end);
  }

  const projectEarlyFinish = new Map<string, number>();
  for (const [key, p] of earlyMap) {
    const pid = taskInfo.get(key)!.pid;
    const prev = projectEarlyFinish.get(pid);
    projectEarlyFinish.set(pid, prev === undefined ? p.end : Math.max(prev, p.end));
  }
  const lateHorizon = globalFinish;

  const allowedHigh = (key: string, refMap: ReadonlyMap<string, OPlace>) => {
    const info = taskInfo.get(key)!;
    const high = {
      start: ORACLE_W1,
      end: Math.min(ORACLE_W1, projectEarlyFinish.get(info.pid) ?? lateHorizon),
    };
    for (const edge of outgoing.get(key)!) {
      const succ = refMap.get(edge.toKey);
      if (!succ) continue;
      const target = startSource(edge) ? 'start' : 'end';
      high[target] = Math.min(high[target], inverseLag(edge, anchor(succ, startTarget(edge))));
    }
    return high;
  };

  const lateMap = new Map<string, OPlace>();
  for (const key of [...order].reverse()) {
    const axis = axisOf(key);
    const high = allowedHigh(key, lateMap);
    const last = hasCuts(key)
      ? latestWithCutsOracle(axis, axis.cuts!, high)
      : latestOracle(axis, high);
    assert.ok(last && last.start <= high.start && last.end <= high.end, `oráculo: no cabe en tardía ${key}`);
    lateMap.set(key, last);
  }

  const measured = (axis: OAxis, a: number, b: number): number => {
    if (b < a) return axis.continuousWithoutCalendar || !axis.duration ? a - b : axis.work.between(b, a);
    return axis.continuousWithoutCalendar || !axis.duration ? b - a : axis.work.between(a, b);
  };

  const timings = new Map<string, OracleTiming>();
  for (const key of order) {
    const axis = axisOf(key);
    const early = earlyMap.get(key)!;
    const late = lateMap.get(key)!;
    const selected = selectedMap.get(key)!;
    const totalFloat = measured(axis, early.start, late.start);
    const critical = early.start >= late.start;
    const freeHigh = allowedHigh(key, selectedMap);
    const freePlace = hasCuts(key)
      ? latestWithCutsOracle(axis, axis.cuts!, freeHigh)
      : latestOracle(axis, freeHigh);
    const freeFloat = freePlace ? measured(axis, selected.start, freePlace.start) : 0;
    const driving: string[] = [];
    if (critical && outgoing.get(key)!.length > 0) {
      const next = hasCuts(key)
        ? placeWithCutsOracle(axis, selected.start + 1, axis.cuts!)
        : placeFwd(axis, selected.start + 1);
      if (next) {
        for (const edge of outgoing.get(key)!) {
          const succ = selectedMap.get(edge.toKey);
          if (!succ) continue;
          const succEarly = earlyMap.get(edge.toKey)!;
          const succLate = lateMap.get(edge.toKey)!;
          if (!(succEarly.start >= succLate.start)) continue;
          if (shiftLag(edge, anchor(next, startSource(edge))) > anchor(succ, startTarget(edge))) driving.push(edge.id);
        }
      }
    }
    timings.set(key, {
      start: selected.start,
      end: selected.end,
      earlyStart: early.start,
      earlyEnd: early.end,
      lateStart: late.start,
      lateEnd: late.end,
      totalFloat,
      freeFloat,
      critical,
      driving,
      segments: selected.segments,
    });
  }

  // Critical chain reconstruction (same root→sink DFS over driving edges).
  const hasCriticalPred = new Set<string>();
  const drivingAdj = new Map<string, string[]>();
  for (const [key, t] of timings) {
    if (!t.critical) continue;
    for (const linkId of t.driving) {
      const edge = edges.find((e) => e.id === linkId);
      if (!edge) continue;
      hasCriticalPred.add(edge.toKey);
      const list = drivingAdj.get(key) ?? [];
      list.push(edge.toKey);
      drivingAdj.set(key, list);
    }
  }
  const criticalChains: string[][] = [];
  const roots = [...timings.entries()].filter(([key, t]) => t.critical && !hasCriticalPred.has(key)).map(([key]) => key);
  for (const root of roots) {
    const dfs = (cur: string, path: string[]) => {
      const nexts = drivingAdj.get(cur) ?? [];
      if (nexts.length === 0) { criticalChains.push([...path]); return; }
      for (const n of nexts) {
        if (path.includes(n)) continue;
        path.push(n);
        dfs(n, path);
        path.pop();
      }
    };
    dfs(root, [root]);
  }
  return { timings, criticalChains };
}

// ---------------------------------------------------------------------------
// Engine fixtures built from the same specs
// ---------------------------------------------------------------------------

function engineProject(spec: OracleProjectSpec, calendars: MinuteCalendar[]): MultiProjectInputProject {
  const shell = createMinuteProject(spec.id, '2026-01-05T08:00', 'UTC');
  const plan: ProfessionalPlan = {
    ...shell.professionalPlan!,
    timeZone: 'UTC',
    start: START,
    calendars,
    calendarId: spec.calendarId,
    tasks: spec.tasks.map((t) => ({
      ...emptyMinuteTask(t.id, t.id, t.duration),
      basis: t.basis ?? 'working',
      ...(t.cuts?.length ? { cuts: [...t.cuts] } : {}),
    })),
    dependencies: spec.deps.map((d) => ({ ...d })),
    resources: [],
  };
  const project: ChronosProject = { ...shell, id: spec.id, code: spec.id.toUpperCase(), name: spec.id, professionalPlan: plan };
  return { projectId: spec.id, revision: 1, lineage: `lin-${spec.id}`, project };
}

function engineLinks(links: OracleLinkSpec[]): ExternalDependencyRecord[] {
  const now = '2026-01-05T00:00:00.000Z';
  return links.map((l) => ({
    id: l.id,
    sourceProjectId: l.sourceProjectId,
    sourceProjectLineage: `lin-${l.sourceProjectId}`,
    sourceTaskId: l.sourceTaskId,
    targetProjectId: l.targetProjectId,
    targetProjectLineage: `lin-${l.targetProjectId}`,
    targetTaskId: l.targetTaskId,
    type: l.type as ExternalDependencyType,
    lagMinutes: l.lagMinutes,
    lagBasis: l.lagBasis,
    lagCalendar: l.lagCalendar,
    status: 'valid',
    statusReason: null,
    notes: '',
    createdAt: now,
    updatedAt: now,
    revision: 1,
  }));
}

function assertMatchesOracle(
  label: string,
  specs: OracleProjectSpec[],
  links: OracleLinkSpec[],
  calendars: MinuteCalendar[],
): MultiProjectScheduleResult {
  const result = scheduleMultiProject(specs.map((s) => engineProject(s, calendars)), engineLinks(links));
  assert.equal(result.status, 'feasible', `${label}: ${result.conflicts.map((c) => c.message).join(' | ')}`);
  const oracle = oracleSchedule({ calendars, projects: specs, links });
  assert.equal(result.timings.length, oracle.timings.size, `${label}: número de tareas`);
  for (const timing of result.timings) {
    const key = nodeKey(timing.projectId, timing.taskId);
    const expected = oracle.timings.get(key);
    assert.ok(expected, `${label}: el oráculo no conoce ${timing.projectId}/${timing.taskId}`);
    const ctx = `${label} · ${timing.projectId}/${timing.taskId}`;
    assert.equal(timing.start, expected.start, `${ctx} start`);
    assert.equal(timing.end, expected.end, `${ctx} end`);
    assert.equal(timing.earlyStart, expected.earlyStart, `${ctx} earlyStart`);
    assert.equal(timing.earlyEnd, expected.earlyEnd, `${ctx} earlyEnd`);
    assert.equal(timing.lateStart, expected.lateStart, `${ctx} lateStart`);
    assert.equal(timing.lateEnd, expected.lateEnd, `${ctx} lateEnd`);
    assert.equal(timing.totalFloatMinutes, expected.totalFloat, `${ctx} totalFloat`);
    assert.equal(timing.freeFloatMinutes, expected.freeFloat, `${ctx} freeFloat`);
    assert.equal(timing.critical, expected.critical, `${ctx} critical`);
    assert.deepEqual(timing.drivingLinkIds, expected.driving, `${ctx} driving`);
    assert.deepEqual(timing.segments, expected.segments, `${ctx} segments`);
    assert.equal(timing.negativeFloat, expected.totalFloat < 0, `${ctx} negativeFloat`);
  }
  const norm = (chains: string[][]) => chains.map((c) => c.join(' > ')).sort();
  assert.deepEqual(norm(result.criticalChains), norm(oracle.criticalChains), `${label}: cadenas críticas`);
  return result;
}

// ---------------------------------------------------------------------------
// Deterministic PRNG for reproducible seeded sweeps
// ---------------------------------------------------------------------------

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T,>(rand: () => number, list: readonly T[]): T => list[Math.floor(rand() * list.length)]!;

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('CHR-206-B · Oráculo independiente multiproyecto (exacto, sin reutilizar el motor)', () => {
  it('barrido exhaustivo de vínculos externos: 4 tipos × desfase × base × calendario × 16 pares de calendarios', () => {
    const calendars = oracleCalendarList();
    const sourceCalendars = ['o8', 'osplit', 'onight', 'oholiday'] as const;
    const targetCalendars = ['o8', 'o24', 'oam', 'osplit'] as const;
    const types: DependencyType[] = ['FS', 'SS', 'FF', 'SF'];
    const lags = [-120, -60, 0, 60, 120, 240];
    const bases: TimeBasis[] = ['working', 'elapsed'];
    const lagCalendars = ['source', 'target'] as const;
    let cases = 0;
    for (const type of types) {
      for (const lagMinutes of lags) {
        for (const lagBasis of bases) {
          for (const lagCalendar of lagCalendars) {
            for (const sourceCalendar of sourceCalendars) {
              for (const targetCalendar of targetCalendars) {
                const label = `${type} lag=${lagMinutes} ${lagBasis}/${lagCalendar} ${sourceCalendar}->${targetCalendar}`;
                const specs: OracleProjectSpec[] = [
                  { id: 'pa', calendarId: sourceCalendar, tasks: [{ id: 's', duration: 300 }], deps: [] },
                  { id: 'pb', calendarId: targetCalendar, tasks: [{ id: 't', duration: 180 }], deps: [] },
                ];
                const links: OracleLinkSpec[] = [{
                  id: 'xl', sourceProjectId: 'pa', sourceTaskId: 's', targetProjectId: 'pb', targetTaskId: 't',
                  type, lagMinutes, lagBasis, lagCalendar,
                }];
                assertMatchesOracle(label, specs, links, calendars);
                cases++;
              }
            }
          }
        }
      }
    }
    assert.equal(cases, 4 * 6 * 2 * 2 * 4 * 4);
  });

  it('300 casos sembrados con 2–4 proyectos, DAG interno/externo, calendarios heterogéneos, tareas transcurridas y divididas', () => {
    const calendars = oracleCalendarList();
    const calendarIds = ['o8', 'osplit', 'oam', 'onight', 'o24', 'oholiday'] as const;
    const types: DependencyType[] = ['FS', 'SS', 'FF', 'SF'];
    const lags = [-120, -60, 0, 30, 60, 120, 240];
    let cutCases = 0;
    let elapsedCases = 0;
    for (let trial = 0; trial < 300; trial++) {
      const rand = mulberry32(0x206b0000 + trial);
      const projectCount = 2 + Math.floor(rand() * 3);
      const specs: OracleProjectSpec[] = [];
      for (let p = 0; p < projectCount; p++) {
        const taskCount = 1 + Math.floor(rand() * 4);
        const tasks: OracleTaskSpec[] = [];
        for (let t = 0; t < taskCount; t++) {
          const duration = pick(rand, [0, 30, 60, 90, 120, 180, 240, 300, 420, 480]);
          const basis: TimeBasis = rand() < 0.15 ? 'elapsed' : 'working';
          if (basis === 'elapsed') elapsedCases++;
          let cuts: TaskCut[] | undefined;
          // A split task needs at least two strictly increasing effective blocks.
          if (basis === 'working' && duration >= 60 && rand() < 0.25) {
            const after = 30 + Math.floor(rand() * (duration / 2 - 15));
            if (after > 0 && after < duration) {
              const gap: CutGap = rand() < 0.5
                ? { basis: 'working', minutes: pick(rand, [30, 60, 120]) }
                : { basis: 'elapsed', minutes: pick(rand, [60, 180, 600, 1500]) };
              cuts = [{ id: `cut-${p}-${t}`, after, gap }];
              cutCases++;
            }
          }
          tasks.push({ id: `t${t}`, duration, basis, ...(cuts ? { cuts } : {}) });
        }
        const deps: MinuteDependency[] = [];
        for (let a = 0; a < taskCount; a++) {
          for (let b = a + 1; b < taskCount; b++) {
            if (rand() < 0.3) {
              deps.push({
                id: `d${a}-${b}`, predecessorId: `t${a}`, successorId: `t${b}`,
                type: pick(rand, types), lag: pick(rand, lags), basis: rand() < 0.2 ? 'elapsed' : 'working',
              });
            }
          }
        }
        specs.push({ id: `p${p}`, calendarId: pick(rand, calendarIds), tasks, deps });
      }
      // External links only go from lower-index to higher-index projects: the unified graph stays acyclic.
      const links: OracleLinkSpec[] = [];
      for (let a = 0; a < projectCount; a++) {
        for (let b = a + 1; b < projectCount; b++) {
          if (rand() < 0.65) {
            const from = specs[a]!;
            const to = specs[b]!;
            links.push({
              id: `x${a}-${b}`,
              sourceProjectId: from.id,
              sourceTaskId: pick(rand, from.tasks).id,
              targetProjectId: to.id,
              targetTaskId: pick(rand, to.tasks).id,
              type: pick(rand, types),
              lagMinutes: pick(rand, lags),
              lagBasis: rand() < 0.35 ? 'elapsed' : 'working',
              lagCalendar: rand() < 0.5 ? 'source' : 'target',
            });
          }
        }
      }
      assertMatchesOracle(`trial ${trial}`, specs, links, calendars);
    }
    assert.ok(cutCases >= 20, `se esperaban casos con tareas divididas (${cutCases})`);
    assert.ok(elapsedCases >= 20, `se esperaban casos con tareas transcurridas (${elapsedCases})`);
  });

  it('red de 3 proyectos con cadenas críticas múltiples, holgura libre, conductores y desfase negativo', () => {
    const calendars = oracleCalendarList();
    const specs: OracleProjectSpec[] = [
      {
        id: 'a', calendarId: 'oholiday',
        tasks: [{ id: 'a1', duration: 480 }, { id: 'a2', duration: 240, cuts: [{ id: 'c', after: 120, gap: { basis: 'working', minutes: 90 } }] }],
        deps: [{ id: 'da', predecessorId: 'a1', successorId: 'a2', type: 'FS', lag: 0, basis: 'working' }],
      },
      {
        id: 'b', calendarId: 'onight',
        tasks: [{ id: 'b1', duration: 360 }, { id: 'b2', duration: 120, basis: 'elapsed' }],
        deps: [{ id: 'db', predecessorId: 'b1', successorId: 'b2', type: 'SS', lag: 60, basis: 'working' }],
      },
      {
        id: 'c', calendarId: 'o8',
        tasks: [{ id: 'c1', duration: 300 }, { id: 'c2', duration: 180 }],
        deps: [{ id: 'dc', predecessorId: 'c1', successorId: 'c2', type: 'FF', lag: 30, basis: 'working' }],
      },
    ];
    const links: OracleLinkSpec[] = [
      { id: 'x1', sourceProjectId: 'a', sourceTaskId: 'a2', targetProjectId: 'b', targetTaskId: 'b1', type: 'FS', lagMinutes: 0, lagBasis: 'working', lagCalendar: 'target' },
      { id: 'x2', sourceProjectId: 'a', sourceTaskId: 'a1', targetProjectId: 'c', targetTaskId: 'c1', type: 'SS', lagMinutes: 120, lagBasis: 'elapsed', lagCalendar: 'source' },
      { id: 'x3', sourceProjectId: 'b', sourceTaskId: 'b2', targetProjectId: 'c', targetTaskId: 'c2', type: 'FS', lagMinutes: -60, lagBasis: 'working', lagCalendar: 'source' },
    ];
    const result = assertMatchesOracle('red compuesta', specs, links, calendars);
    assert.ok(result.criticalChains.length >= 1);
    assert.ok(result.timings.some((t) => t.pauses.length > 0));
  });
});
