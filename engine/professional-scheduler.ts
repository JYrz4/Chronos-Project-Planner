import { earliestWithCuts, latestWithCuts, placeWithCuts } from './professional-splits.js';
import { seriesIndex } from './recurrence-model.js';
import { topologicalSort } from './graph.js';
import { CalendarIndex, intersectIntervals, mergeIntervals, WorkAxis } from './professional-calendar.js';
import { planningFloor, planningOrigin, HORIZON_MINUTES, MAX_INSTANT, MIN_INSTANT, MINUTES_PER_DAY, type Interval, type MinuteDependency, type MinuteTask, type PauseSpan, type ProfessionalPlan } from './professional-types.js';

export interface Placement extends Interval { segments: Interval[]; pauses?: PauseSpan[] }
export interface MinuteTiming extends Placement {
  taskId: string;
  summary: boolean;
  workingMinutes: number | null;
  elapsedMinutes: number;
  workMinutes: number | null;
  effortMinutes: number | null;
  floatMinutes: number | null;
  early?: Interval;
  late?: Interval;
  freeFloatMinutes?: number | null;
  critical: boolean;
  drivingEdges?: Set<string>;
  reasons: string[];
}
export interface PlanConflict {
  kind: 'horizon' | 'preference' | 'cycle' | 'predecessor' | 'calendar' | 'constraint' | 'manual' | 'deadline' | 'budget' | 'work';
  taskIds: string[];
  message: string;
  severity: 'error' | 'warning';
}
export interface MinuteSchedule {
  byTask: ReadonlyMap<string, MinuteTiming>;
  start: number;
  finish: number;
  valid: boolean;
  span?: Interval | null;
  targetVariance?: number | null;
  conflicts: PlanConflict[];
  order: string[];
}
export interface TaskDurationSummary {
  /** Raw duration entered by the user (null for summary tasks). */
  enteredMinutes: number | null;
  /** True motor-computed duration according to task basis (working or elapsed). */
  scheduledMinutes: number | null;
  /** Working minutes on the effective calendar (project calendar for summaries). */
  workingMinutes: number | null;
  /** Wall-clock UTC elapsed span (end - start). */
  elapsedMinutes: number | null;
  /** Planned or computed effort in unit-minutes. */
  workMinutes: number | null;
}
/** Unified projection separating user-entered, motor-scheduled, working, elapsed, and effort durations. */
export function resolveTaskDurations(
  task: MinuteTask,
  timing: MinuteTiming | undefined,
  isSummary: boolean,
  workingMinutesBetween: (start: number, end: number) => number,
): TaskDurationSummary {
  if (!timing) {
    return {
      enteredMinutes: isSummary ? null : task.duration,
      scheduledMinutes: isSummary ? null : task.duration,
      workingMinutes: null,
      elapsedMinutes: null,
      workMinutes: task.work,
    };
  }
  const workingMinutes = isSummary
    ? (timing.workingMinutes ?? workingMinutesBetween(timing.start, timing.end))
    : timing.workingMinutes;
  const elapsedMinutes = timing.elapsedMinutes;
  const scheduledMinutes = isSummary
    ? workingMinutes
    : task.basis === 'elapsed'
      ? elapsedMinutes
      : (workingMinutes ?? task.duration);
  return {
    enteredMinutes: isSummary ? null : task.duration,
    scheduledMinutes,
    workingMinutes,
    elapsedMinutes,
    workMinutes: timing.workMinutes ?? task.work,
  };
}
/** Historical baseline duration preserving the basis active when the baseline was captured. */
export function resolveBaselineDuration(
  entry: { start: number; end: number; working: number | null },
  historicalBasis: MinuteTask['basis'],
): number | null {
  if (historicalBasis === 'elapsed') return Math.max(0, entry.end - entry.start);
  return entry.working;
}
export interface Limits { start: number; end: number }
export interface TaskAxis {
  work: WorkAxis;
  duration: number;
  continuous: boolean;
  workRate: number | null;
  continuousWithoutCalendar: boolean;
}

export function place(axis: TaskAxis, bound: number, reverse = false): Placement | null {
  if (bound < axis.work.first || bound > axis.work.last) return null;
  if (!axis.duration) return { start: bound, end: bound, segments: [] };
  if (axis.continuousWithoutCalendar) {
    const start = reverse ? bound - axis.duration : bound;
    const end = start + axis.duration;
    return start >= axis.work.first && end <= axis.work.last ? { start, end, segments: [{ start, end }] } : null;
  }
  let remaining = axis.duration;
  let segments: Interval[] = [];
  for (const interval of axis.work.intervals(reverse ? axis.work.first : bound, reverse ? bound : axis.work.last, reverse)) {
    const previous = segments.at(-1);
    if (axis.continuous && previous && (reverse ? previous.start !== interval.end : previous.end !== interval.start)) {
      segments = [];
      remaining = axis.duration;
    }
    const length = Math.min(remaining, interval.end - interval.start);
    segments.push(reverse ? { start: interval.end - length, end: interval.end } : { start: interval.start, end: interval.start + length });
    remaining -= length;
    if (!remaining) {
      if (reverse) segments.reverse();
      return { start: segments[0].start, end: segments.at(-1)!.end, segments: mergeIntervals(segments) };
    }
  }
  return null;
}

export function earliest(axis: TaskAxis, lower: Limits): Placement | null {
  const first = place(axis, lower.start);
  if (!first || first.end >= lower.end) return first;
  // For a split working calendar, a finish floor in a gap may require advancing
  // one working minute beyond the last placement completing before that floor.
  const previous = place(axis, lower.end, true);
  if (!previous) return place(axis, Math.max(lower.start, lower.end - axis.duration));
  return place(axis, Math.max(lower.start, previous.start + Number(previous.end < lower.end)));
}

export function latest(axis: TaskAxis, upper: Limits): Placement | null {
  const last = place(axis, upper.end, true);
  if (!last || last.start <= upper.start) return last;
  if (!axis.duration || axis.continuousWithoutCalendar) return place(axis, upper.start);
  if (axis.continuous) {
    const at = place(axis, upper.start);
    if (at?.start === upper.start && at.end <= upper.end) return at;
    // The start must lie within a contiguous run long enough for the task.
    // A finish capped at start + duration excludes every run starting later.
    return place(axis, Math.min(upper.end, upper.start + axis.duration), true);
  }
  const preceding = axis.work.intervals(axis.work.first, upper.start + 1, true).next().value as Interval | undefined;
  return preceding ? place(axis, preceding.end - 1) : null;
}

const PLAN_BUDGET = Symbol('plan interval budget');
const startSource = (edge: MinuteDependency) => edge.type[0] === 'S';
const startTarget = (edge: MinuteDependency) => edge.type[1] === 'S';
const anchor = (placement: Interval, start: boolean) => start ? placement.start : placement.end;

export function scheduleProfessional(plan: ProfessionalPlan, options: {
  precedenceOnly?: boolean;
  onPhase?: (phase: 'calendar' | 'graph' | 'early' | 'late' | 'float' | 'rollup') => void;
} = {}): MinuteSchedule {
  const result = new Map<string, MinuteTiming>();
  const conflicts: PlanConflict[] = [];
  const report = (kind: PlanConflict['kind'], taskIds: string[], message: string, severity: PlanConflict['severity'] = 'error') => {
    conflicts.push({ kind, taskIds, message, severity });
  };
  const reverse = plan.backward;
  const floor = planningFloor(plan);
  const released = !reverse || reverse.useStart;
  const lowerHorizon = Math.max(MIN_INSTANT, planningOrigin(plan) - HORIZON_MINUTES);
  const upperHorizon = Math.min(MAX_INSTANT, planningOrigin(plan) + HORIZON_MINUTES);
  let daysVisited = 0;
  const visit = () => { if (++daysVisited > 650_000) throw PLAN_BUDGET; };
  const calendars = new CalendarIndex(plan.timeZone, plan.calendars);
  const projectAxis = new WorkAxis(lowerHorizon, upperHorizon, calendars.calendar(plan.calendarId), visit);
  const resourceById = new Map(plan.resources.map((resource) => [resource.id, resource]));
  options.onPhase?.('calendar');
  const tasks = new Map(plan.tasks.map((task) => [task.id, task]));
  const summaries = new Set(plan.tasks.flatMap((task) => task.parentId ? [task.parentId] : []));
  const leaves = plan.tasks.filter((task) => !summaries.has(task.id));
  const network = topologicalSort(leaves.map((task) => task.id), plan.dependencies);
  for (const cycle of network.cycles) report('cycle', cycle, 'Ciclo de dependencias.');
  const incoming = new Map(leaves.map(({ id }) => [id, [] as MinuteDependency[]]));
  const outgoing = new Map(leaves.map(({ id }) => [id, [] as MinuteDependency[]]));
  for (const edge of plan.dependencies) {
    incoming.get(edge.successorId)?.push(edge);
    outgoing.get(edge.predecessorId)?.push(edge);
  }
  options.onPhase?.('graph');
  const shift = (edge: MinuteDependency, value: number): number =>
    edge.basis === 'elapsed' ? value + edge.lag :
      projectAxis.shift(value, edge.lag) ?? (edge.lag < 0 ? -Infinity : Infinity);
  const inverse = (edge: MinuteDependency, limit: number): number => {
    if (edge.basis === 'elapsed' || !edge.lag) return limit - edge.lag;
    // Residual max{x: shift(x,lag) <= limit}, on discrete half-open intervals.
    // For -k, the admissible source can include the entire plateau after
    // the kth productive minute counted strictly AFTER the target minute.
    if (edge.lag > 0) return projectAxis.shift(limit, -edge.lag) ?? lowerHorizon - 1;
    const after = projectAxis.shift(limit + 1, -edge.lag);
    return after === null ? upperHorizon : after - 1;
  };
  const axes = new Map<string, TaskAxis>();
  const axesByCalendar = new Map<string, WorkAxis>();
  const axisFor = (task: MinuteTask, ignoreResources = false): TaskAxis | null => {
    const resources = task.assignments.map((allocation) => ({ allocation, resource: resourceById.get(allocation.resourceId)! }));
    const renewable = resources.filter(({ resource }) => resource.kind !== 'material');
    const participants = options.precedenceOnly || ignoreResources ? [] : renewable.filter(({ allocation }) => !allocation.ignoreCalendar);
    const ids = [...new Set([plan.calendarId, ...(task.calendarId ? [task.calendarId] : [])])].sort();
    const id = JSON.stringify([ids, participants.map(({ resource }) => resource.id).sort(), task.basis]);
    let work = axesByCalendar.get(id);
    if (!work) {
      const cachedDays = new Map<number, Interval[]>();
      work = new WorkAxis(lowerHorizon, upperHorizon, (day) => {
        const cached = cachedDays.get(day);
        if (cached) return cached;
        let intervals = [{ start: day * MINUTES_PER_DAY, end: (day + 1) * MINUTES_PER_DAY }];
        if (task.basis === 'working' || participants.length) {
          for (const calendar of ids) intervals = intersectIntervals(intervals, calendars.calendar(calendar)(day));
          for (const { resource } of participants) {
            if (!intervals.length) break;
            intervals = intersectIntervals(intervals, calendars.capacity(resource, plan.calendarId, day)
              .filter((item) => item.capacityPct > 0));
          }
        }
        cachedDays.set(day, intervals);
        return intervals;
      }, visit);
      axesByCalendar.set(id, work);
    }
    const workRate = renewable.length ? renewable.reduce((sum, { allocation }) => sum + allocation.amount / 100, 0) : null;
    const driven = task.type === 'fixed-work' || (task.type === 'fixed-units' && task.work !== null);
    if (driven && !ignoreResources && (task.work === null || (task.work > 0 && !workRate))) {
      report('work', [task.id], 'Para calcular la duración, indique un trabajo y una dedicación renovable mayor que cero.');
      return null;
    }
    const duration = driven && !ignoreResources ? (task.work === 0 ? 0 : Math.ceil(task.work! / workRate! - 1e-10)) : task.duration;
    return {
      work, duration, workRate, continuous: task.basis === 'elapsed',
      continuousWithoutCalendar: task.basis === 'elapsed' && !participants.length,
    };
  };
  const recurring=seriesIndex(plan);
  const constraintLimits = (task: MinuteTask) => {
    const { kind, at } = task.constraint;
    const nominal = !task.manual && !['MSO','MFO','SNET'].includes(kind) ? recurring.get(task.id)?.slot?.instant : undefined;
    return {
      low: {
        start: Math.max(floor, nominal ?? floor, options.precedenceOnly ? floor : task.leveledStart ?? floor,
          (kind === 'SNET' || kind === 'MSO') ? at! : floor),
        end: (kind === 'FNET' || kind === 'MFO') ? at! : floor,
      },
      high: {
        start: (kind === 'SNLT' || kind === 'MSO') ? at! : upperHorizon,
        end: Math.min((kind === 'FNLT' || kind === 'MFO') ? at! : upperHorizon, options.precedenceOnly ? upperHorizon : task.leveledEnd ?? upperHorizon),
      },
    };
  };
  const store = (task: MinuteTask, axis: TaskAxis, placement: Placement, reasons: string[]) => {
    const minutes = placement.segments.reduce((sum, part) => sum + part.end - part.start, 0);
    const workingMinutes = axis.continuousWithoutCalendar
      ? placement.segments.reduce((sum, part) => sum + projectAxis.between(part.start, part.end), 0)
      : minutes;
    result.set(task.id, {
      ...placement, taskId: task.id, summary: false, elapsedMinutes: placement.end - placement.start,
      workingMinutes,
      workMinutes: task.work !== null && task.type !== 'fixed-duration' && !task.manual
        ? task.work : axis.workRate === null ? null : minutes * axis.workRate,
      effortMinutes: axis.workRate === null ? null : minutes * axis.workRate,
      floatMinutes: null, critical: false, reasons,
    });
  };
  let finish = reverse?.finishBy ?? plan.start;
  let targetVariance: number | null = null;
  if (reverse && released && floor > finish) report('constraint', [], 'El inicio mínimo supera el objetivo de fin.');
  const measured = (axis: TaskAxis, a: number, b: number) =>
    axis.continuous || !axis.duration ? b - a : axis.work.between(a, b);
  const bounds = (p: Placement) => ({ start: p.start, end: p.end });
  try {
    const ordered = new Set(network.order);
    const fixedInCycles = leaves.filter((task) => task.manual && !ordered.has(task.id)).map((task) => task.id);
    for (const id of [...network.order, ...fixedInCycles]) {
      const task = tasks.get(id)!;
      const axis = axisFor(task);
      const { low, high } = constraintLimits(task);
      let anchored = released || task.manual !== null || low.start > floor || low.end > floor;
      const reasons = [task.manual ? 'Fechas manuales' : reverse ? 'Calendario efectivo y objetivo de fin' : 'Calendario efectivo e inicio del proyecto'];
      if (task.constraint.at !== null) reasons.push(`Restricción ${task.constraint.kind}`);
      if (task.leveledStart !== undefined && !options.precedenceOnly) reasons.push('Demora aprobada por nivelación');
      if (task.leveledEnd !== undefined && !options.precedenceOnly) reasons.push('Tope aprobado por nivelación');
      let blocked = false;
      for (const edge of incoming.get(id)!) {
        const predecessor = result.get(edge.predecessorId);
        if (!predecessor) {
          if (!released) continue;
          report('predecessor', [id, edge.predecessorId], 'La predecesora carece de fechas calculadas.');
          blocked = true;
          continue;
        }
        const target = startTarget(edge) ? 'start' : 'end';
        const bound = shift(edge, anchor(predecessor, startSource(edge)));
        if (reverse && !Number.isFinite(bound)) {
          report('horizon', [edge.predecessorId, id], 'El desfase sale del horizonte de calendario.');
          blocked = true;
        }
        anchored = true;
        if (bound >= low[target]) reasons.push(`${edge.type} con ${tasks.get(edge.predecessorId)!.title}`);
        low[target] = Math.max(low[target], bound);
      }
      if (!axis && !task.manual) continue;
      if (axis) axes.set(id, axis);
      if (blocked && !task.manual) continue;
      if (!anchored) {
        if (task.constraint.kind === 'ASAP') report('preference', [id],
          'ASAP necesita un inicio mínimo. Actívalo o elige ALAP para esta tarea.');
        continue;
      }
      let placement: Placement | null;
      if (task.manual) {
        const { start, end } = task.manual;
        if (task.cuts?.length) {
          const checkAxis = axis ?? axisFor(task, true)!;
          const computed = placeWithCuts(checkAxis, start, task.cuts, projectAxis);
          placement = computed ?? { start, end, segments: mergeIntervals([...checkAxis.work.intervals(start, end)]), pauses: [] };
          const active = placement.segments.reduce((sum, part) => sum + part.end - part.start, 0);
          if (!computed || computed.start !== start || computed.end !== end || active !== checkAxis.duration) {
            report('manual', [id], 'Las fechas manuales son incompatibles con la duración, las pausas o el calendario efectivo.');
          }
        } else {
          const requestedAxis = axisFor(task, true)!;
          const requested = [...requestedAxis.work.intervals(start, end)];
          placement = { start, end, segments: mergeIntervals(requested) };
          const possible = axis ? [...axis.work.intervals(start, end)] : [];
          const actual = possible.reduce((sum, part) => sum + part.end - part.start, 0);
          const requestedMinutes = requested.reduce((sum, part) => sum + part.end - part.start, 0);
          if (actual !== axis?.duration || actual !== requestedMinutes || (axis.continuous && actual !== end - start) ||
              (axis.duration > 0 && (possible[0]?.start !== start || possible.at(-1)?.end !== end))) {
            report('manual', [id], 'Las fechas manuales son incompatibles con la duración o el calendario efectivo.');
          }
        }
      } else {
        placement = task.cuts?.length ? earliestWithCuts(axis!, task.cuts, low, projectAxis) : earliest(axis!, low);
      }
      if (!placement || placement.end < low.end) {
        if (!task.manual) {
          report(reverse ? 'horizon' : 'calendar', [id], 'No hay un intervalo factible dentro del horizonte de planificación.');
          continue;
        }
      }
      if (placement!.start < low.start || placement!.end < low.end || placement!.start > high.start || placement!.end > high.end) {
        report('constraint', [id], 'Las fechas incumplen una restricción o dependencia obligatoria.');
        if (!task.manual) continue;
      }
      store(task, axis ?? axisFor(task, true)!, placement!, reasons);
      if (!reverse) finish = Math.max(finish, placement!.end);
      else targetVariance = Math.max(targetVariance ?? -Infinity, placement!.end - finish);
    }

    options.onPhase?.('early');
    const latestById = new Map<string, Placement>();
    const allowed = (task: MinuteTask, schedule: ReadonlyMap<string, Placement>, end: number) => {
      const { high } = constraintLimits(task);
      high.end = Math.min(high.end, end);
      for (const edge of outgoing.get(task.id)!) {
        const successor = schedule.get(edge.successorId);
        if (successor) {
          const target = startSource(edge) ? 'start' : 'end';
          high[target] = Math.min(high[target], inverse(edge, anchor(successor, startTarget(edge))));
        }
      }
      return high;
    };

    if (!conflicts.some((conflict) => conflict.severity === 'error')) {
      const reversed = [...network.order].reverse();
      const early = new Map(result);
      const projectEnd = finish;
      for (const id of reversed) {
        const task = tasks.get(id)!;
        const item = early.get(id);
        const axis = axes.get(id)!;
        const high = allowed(task, latestById, projectEnd);
        const last = task.manual ? item : (task.cuts?.length ? latestWithCuts(axis, task.cuts, high, projectAxis) : latest(axis, high));
        if (!last || last.start > high.start || last.end > high.end) {
          report(task.manual ? 'manual' : 'horizon', [id], task.manual
            ? 'La fecha manual incumple el objetivo o una relación saliente.'
            : 'No cabe la tarea antes del límite dentro del horizonte de cálculo.');
          continue;
        }
        latestById.set(id, last);
        if (reverse && item && (last.start < item.start || last.end < item.end)) {
          item.early = bounds(item);
          item.late = bounds(last);
          item.floatMinutes = measured(axis, item.start, last.start);
          report('constraint', [id], 'El objetivo o una sucesora exige empezar antes del primer inicio admisible.');
        }
      }
      options.onPhase?.('late');
      if (!conflicts.some(c => c.severity === 'error')) {
        // Fix opposite preferences at one common extreme. Recompute the other
        // placements against already selected successors, never mix blindly.
        const mixed = leaves.some(t => !t.manual && t.constraint.kind === (reverse ? 'ASAP' : 'ALAP'));
        for (const id of reversed) {
          const task = tasks.get(id)!;
          const item = early.get(id);
          const axis = axes.get(id)!;
          const last = latestById.get(id)!;
          const preferLate = !task.manual && (reverse ? task.constraint.kind !== 'ASAP' : task.constraint.kind === 'ALAP');
          const local = !task.manual && mixed
            ? (task.cuts?.length ? latestWithCuts(axis, task.cuts, allowed(task, result, projectEnd), projectAxis) : latest(axis, allowed(task, result, projectEnd)))
            : last;
          if (!local || (item && local.start < item.start)) {
            report('constraint', [id], 'No hay colocación compatible con las preferencias.');
            continue;
          }
          if (preferLate) store(task, axis, local, [...(item?.reasons ?? ['Objetivo de fin']), 'Lo más tarde posible']);
          const selected = result.get(id)!;
          if (!selected) continue;
          if (item) selected.early = bounds(item);
          selected.late = bounds(last);
          selected.floatMinutes = !item || task.manual ? null : measured(axis, item.start, last.start);
          selected.critical = !task.manual && item?.start === last.start;
          const freeLimit = task.manual ? null : reverse || mixed ? local : (task.cuts?.length ? latestWithCuts(axis, task.cuts, allowed(task, result, projectEnd), projectAxis) : latest(axis, allowed(task, result, projectEnd)));
          selected.freeFloatMinutes = freeLimit ? measured(axis, selected.start, freeLimit.start) : null;
          if (selected.critical && outgoing.get(id)!.length) {
            // A nonbinding cross-link between two critical branches is not itself critical.
            const next = task.cuts?.length ? placeWithCuts(axis, selected.start + 1, task.cuts, projectAxis) : place(axis, selected.start + 1);
            selected.drivingEdges = new Set();
            for (const edge of outgoing.get(id)!) {
              const successor = result.get(edge.successorId);
              if (!successor?.critical || !next) continue;
              if (shift(edge, anchor(next, startSource(edge))) > anchor(successor, startTarget(edge))) {
                selected.drivingEdges.add(edge.id);
              }
            }
          }
        }
        if (reverse) {
          for (const edge of plan.dependencies) {
            const a = result.get(edge.predecessorId), b = result.get(edge.successorId);
            if (!a || !b) continue;
            const required = shift(edge, anchor(a, startSource(edge)));
            if (!Number.isFinite(required) || required > anchor(b, startTarget(edge))) {
              report(Number.isFinite(required) ? 'predecessor' : 'horizon', [edge.predecessorId, edge.successorId],
                'Relación ' + edge.type + ' incumplida o desfase fuera del horizonte.');
            }
          }
        }
      }
    }
  } catch (error) {
    if (error !== PLAN_BUDGET) throw error;
    report('budget', [], 'El cálculo agotó su límite de exploración de calendarios. Reduzca el horizonte efectivo o revise calendarios incompatibles.');
    for (const timing of result.values()) {
      timing.floatMinutes = null;
      timing.critical = false;
    }
  }
  options.onPhase?.('float');
  for (const task of leaves) {
    const timing = result.get(task.id);
    if (timing && task.deadline !== null && timing.end > task.deadline) {
      report('deadline', [task.id], 'La tarea termina después de su fecha límite.', 'warning');
    }
    if (timing?.pauses?.some((pause) => pause.expired)) {
      report('constraint', [task.id], 'Una fecha de reanudación ya había sido alcanzada al terminar el tramo anterior.', 'warning');
    }
  }
  const children = new Map<string, string[]>();
  const hierarchy = topologicalSort(plan.tasks.map(({ id }) => id), plan.tasks.flatMap((task) =>
    task.parentId ? [{ predecessorId: task.parentId, successorId: task.id }] : []));
  for (const task of plan.tasks) {
    if (!task.parentId) continue;
    const siblings = children.get(task.parentId) ?? [];
    siblings.push(task.id);
    children.set(task.parentId, siblings);
  }
  for (const id of [...hierarchy.order].reverse()) {
    const childIds = children.get(id);
    if (!childIds) continue;
    const dates = childIds.map((child) => result.get(child));
    if (dates.some((entry) => !entry)) continue;
    const entries = dates as MinuteTiming[];
    const start = Math.min(...entries.map((entry) => entry.start));
    const end = Math.max(...entries.map((entry) => entry.end));
    const work = entries.map((entry) => entry.workMinutes);
    const effort = entries.map((entry) => entry.effortMinutes);
    result.set(id, {
      taskId: id, start, end, segments: [], summary: true, elapsedMinutes: end - start,
      workingMinutes: null,
      workMinutes: work.some((value) => value === null) ? null : work.reduce<number>((sum, value) => sum + value!, 0),
      effortMinutes: effort.some((value) => value === null) ? null : effort.reduce<number>((sum, value) => sum + value!, 0),
      floatMinutes: null, critical: false, reasons: ['Resumen de subtareas'],
    });
  }
  const valid = !conflicts.some(({ severity }) => severity === 'error');
  const rows = [...result.values()];
  const span = valid && rows.length ? { start: Math.min(...rows.map(t => t.start)), end: Math.max(...rows.map(t => t.end)) } : null;
  options.onPhase?.('rollup');
  return { byTask: result, span, targetVariance: released ? targetVariance : null,
    start: reverse ? span?.start ?? reverse.finishBy : plan.start,
    finish: reverse ? span?.end ?? reverse.finishBy : finish, valid, conflicts, order: network.order };
}
