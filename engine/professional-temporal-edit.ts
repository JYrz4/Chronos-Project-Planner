import { planningOrigin, planningFloor } from './professional-types.js';
import { CalendarIndex, intersectIntervals, WorkAxis } from './professional-calendar.js';
import { editTaskQuantity } from './professional-resources.js';
import { cutsConflictWithDuration, earliestWithCuts } from './professional-splits.js';
import { earliest, scheduleProfessional, type Limits, type MinuteSchedule, type PlanConflict, type Placement, type TaskAxis } from './professional-scheduler.js';
import {
  HORIZON_MINUTES,
  MAX_INSTANT,
  MIN_INSTANT,
  MINUTES_PER_DAY,
  type ConstraintKind,
  type Interval,
  type MinuteDependency,
  type MinuteResource,
  type MinuteTask,
  type ProfessionalPlan,
  type TimeBasis,
} from './professional-types.js';
import { validateProfessionalPlan } from './professional-validation.js';
import { ProjectClock } from './professional-calendar.js';

export type TemporalEditIntent =
  | { kind: 'move'; taskId: string; deltaMinutes: number; snapMinutes: number }
  | { kind: 'change-start'; taskId: string; deltaMinutes: number; snapMinutes: number }
  | { kind: 'change-finish'; taskId: string; deltaMinutes: number; snapMinutes: number }
  | { kind: 'move-milestone'; taskId: string; deltaMinutes: number; snapMinutes: number }
  | { kind: 'change-duration'; taskId: string; durationMinutes: number }
  | { kind: 'change-work'; taskId: string; workMinutes: number }
  | { kind: 'change-units'; taskId: string; resourceId: string; amount: number }
  | { kind: 'edit-manual'; taskId: string; start: number; end: number; durationMinutes?: number }
  | { kind: 'change-constraint'; taskId: string; constraint: MinuteTask['constraint'] };

export interface TemporalSnapshot {
  start: number;
  end: number;
  durationMinutes: number;
  workMinutes: number | null;
}

export interface TemporalConstraintChange {
  previous: MinuteTask['constraint'];
  proposed: MinuteTask['constraint'];
  semanticChange: boolean;
  reason: string;
}

export interface ResourceSideEffect {
  resourceId: string;
  resourceName: string;
  previousAmount: number;
  proposedAmount: number;
  kind: MinuteResource['kind'];
}

export interface TemporalEvaluation {
  ok: boolean;
  blockedReason: string | null;
  intent: TemporalEditIntent;
  requested: TemporalSnapshot;
  feasible: TemporalSnapshot | null;
  plan: ProfessionalPlan | null;
  schedule: MinuteSchedule | null;
  constraintChange: TemporalConstraintChange | null;
  resourceSideEffects: ResourceSideEffect[];
  removedLeveledStart: boolean;
  hasPreviewMismatch: boolean;
  requiresConfirmation: boolean;
  confirmationReasons: string[];
  warnings: string[];
  conflicts: PlanConflict[];
  label: string;
}

export interface TemporalEditContext {
  readonly plan: ProfessionalPlan;
  readonly schedule: MinuteSchedule;
  readonly resourceById: ReadonlyMap<string, MinuteResource>;
  readonly calendars: CalendarIndex;
  readonly clock: ProjectClock;
  readonly projectAxis: WorkAxis;
  readonly lowerHorizon: number;
  readonly upperHorizon: number;
  readonly parents: Set<string>;
  readonly taskById: Map<string, MinuteTask>;
  readonly incomingByTask: Map<string, MinuteDependency[]>;
  readonly axesCache: Map<string, TaskAxis>;
}

const STRONG_CONSTRAINTS = new Set<ConstraintKind>(['MSO', 'MFO', 'SNLT', 'FNLT', 'FNET', 'ALAP']);

const CONSTRAINT_LABELS: Record<ConstraintKind, string> = {
  ASAP: 'Lo antes posible (ASAP)',
  ALAP: 'Lo más tarde posible (ALAP)',
  SNET: 'Inicio no anterior a (SNET)',
  SNLT: 'Inicio no posterior a (SNLT)',
  FNET: 'Fin no anterior a (FNET)',
  FNLT: 'Fin no posterior a (FNLT)',
  MSO: 'Debe comenzar el (MSO)',
  MFO: 'Debe finalizar el (MFO)',
};

const dayOf = (minute: number) => Math.floor(minute / MINUTES_PER_DAY);
const fmtLocal = (clock: ProjectClock, m: number) => clock.localText(m).replace('T', ' ');
const fmtDur = (m: number) => {
  const abs = Math.abs(m);
  if (abs >= 60) return `${new Intl.NumberFormat('es', { maximumFractionDigits: 2 }).format(m / 60)} h`;
  return `${Math.round(m)} min`;
};

/** Converts a civil epoch minute to UTC minute without throwing on DST gaps or repeated hours. */
export function civilToUtcSafe(clock: ProjectClock, civilMinute: number, repeated: 'earlier' | 'later' = 'earlier'): number {
  const rounded = Math.round(civilMinute);
  const options: number[] = [];
  for (let day = dayOf(rounded) - 1; day <= dayOf(rounded) + 1; day++) {
    for (const seg of clock.utcSegments(day)) {
      const instant = rounded - seg.offset;
      if (instant >= seg.start && instant < seg.end) options.push(instant);
    }
  }
  if (options.length) return repeated === 'earlier' ? options[0]! : options.at(-1)!;
  // Spring-forward gap: move to the first valid UTC instant after the skipped civil time.
  for (let day = dayOf(rounded) - 1; day <= dayOf(rounded) + 2; day++) {
    for (const seg of clock.utcSegments(day)) {
      if (seg.start + seg.offset > rounded) return seg.start;
    }
  }
  return rounded;
}

/** Shifts an instant by deltaMinutes using civil wall-clock time for working tasks and UTC for elapsed tasks. */
export function shiftByDelta(clock: ProjectClock, instant: number, deltaMinutes: number, basis: TimeBasis): number {
  if (!deltaMinutes) return Math.round(instant);
  if (basis === 'elapsed') return Math.round(instant + deltaMinutes);
  const seg = clock.utcSegments(dayOf(instant)).find((s) => instant >= s.start && instant < s.end);
  const offset = seg?.offset ?? 0;
  return civilToUtcSafe(clock, instant + offset + deltaMinutes, 'earlier');
}

function localOffsetAt(clock: ProjectClock, instant: number): number {
  const seg = clock.utcSegments(dayOf(instant)).find((s) => instant >= s.start && instant < s.end);
  return seg?.offset ?? 0;
}

/** Creates a reusable context so pointermove frames never recreate Intl.DateTimeFormat or dependency maps. */
export function createTemporalEditContext(
  plan: ProfessionalPlan,
  schedule: MinuteSchedule,
  resourceById: ReadonlyMap<string, MinuteResource> = new Map(plan.resources.map((r) => [r.id, r])),
): TemporalEditContext {
  const lowerHorizon = Math.max(MIN_INSTANT, planningOrigin(plan) - HORIZON_MINUTES);
  const upperHorizon = Math.min(MAX_INSTANT, planningOrigin(plan) + HORIZON_MINUTES);
  const calendars = new CalendarIndex(plan.timeZone, plan.calendars);
  const visit = () => {};
  const projectAxis = new WorkAxis(lowerHorizon, upperHorizon, calendars.calendar(plan.calendarId), visit);
  const parents = new Set(plan.tasks.flatMap((t) => (t.parentId ? [t.parentId] : [])));
  const taskById = new Map(plan.tasks.map((t) => [t.id, t]));
  const incomingByTask = new Map<string, MinuteDependency[]>();
  for (const dep of plan.dependencies) {
    const arr = incomingByTask.get(dep.successorId) ?? [];
    arr.push(dep);
    incomingByTask.set(dep.successorId, arr);
  }
  return {
    plan,
    schedule,
    resourceById,
    calendars,
    clock: calendars.clock,
    projectAxis,
    lowerHorizon,
    upperHorizon,
    parents,
    taskById,
    incomingByTask,
    axesCache: new Map(),
  };
}

function buildAxis(ctx: TemporalEditContext, task: MinuteTask, ignoreResources = false): TaskAxis | null {
  const resources = task.assignments
    .map((allocation) => ({ allocation, resource: ctx.resourceById.get(allocation.resourceId) }))
    .filter((entry): entry is { allocation: MinuteTask['assignments'][number]; resource: MinuteResource } => Boolean(entry.resource));
  const renewable = resources.filter(({ resource }) => resource.kind !== 'material');
  const participants = ignoreResources ? [] : renewable.filter(({ allocation }) => !allocation.ignoreCalendar);
  const ids = [...new Set([ctx.plan.calendarId, ...(task.calendarId ? [task.calendarId] : [])])].sort();
  const key = JSON.stringify([ids, participants.map(({ resource }) => resource.id).sort(), task.basis]);
  let work = ctx.axesCache.get(key)?.work;
  if (!work) {
    const cachedDays = new Map<number, Interval[]>();
    work = new WorkAxis(ctx.lowerHorizon, ctx.upperHorizon, (day) => {
      const cached = cachedDays.get(day);
      if (cached) return cached;
      let intervals = [{ start: day * MINUTES_PER_DAY, end: (day + 1) * MINUTES_PER_DAY }];
      if (task.basis === 'working' || participants.length) {
        for (const id of ids) intervals = intersectIntervals(intervals, ctx.calendars.calendar(id)(day));
        for (const { resource } of participants) {
          if (!intervals.length) break;
          intervals = intersectIntervals(
            intervals,
            ctx.calendars.capacity(resource, ctx.plan.calendarId, day).filter((item) => item.capacityPct > 0),
          );
        }
      }
      cachedDays.set(day, intervals);
      return intervals;
    }, () => {});
  }
  const workRate = renewable.length ? renewable.reduce((sum, { allocation }) => sum + allocation.amount / 100, 0) : null;
  const driven = task.type === 'fixed-work' || (task.type === 'fixed-units' && task.work !== null);
  if (driven && !ignoreResources && (task.work === null || (task.work > 0 && !workRate))) return null;
  const duration = driven && !ignoreResources ? (task.work === 0 ? 0 : Math.ceil(task.work! / workRate! - 1e-10)) : task.duration;
  return {
    work,
    duration,
    workRate,
    continuous: task.basis === 'elapsed',
    continuousWithoutCalendar: task.basis === 'elapsed' && !participants.length,
  };
}

function shiftEdge(ctx: TemporalEditContext, edge: MinuteDependency, value: number): number {
  return edge.basis === 'elapsed'
    ? value + edge.lag
    : ctx.projectAxis.shift(value, edge.lag) ?? (edge.lag < 0 ? -Infinity : Infinity);
}

/** Computes incoming dependency lower bounds strictly separate from leveledStart/constraints. */
function computePredecessorFloor(ctx: TemporalEditContext, taskId: string): {
  start: number;
  end: number;
  startReason: string | null;
  endReason: string | null;
} {
  let start = planningFloor(ctx.plan);
  let end = planningFloor(ctx.plan);
  let startReason: string | null = null;
  let endReason: string | null = null;
  for (const edge of ctx.incomingByTask.get(taskId) ?? []) {
    const pred = ctx.schedule.byTask.get(edge.predecessorId);
    if (!pred) continue;
    const fromVal = edge.type[0] === 'S' ? pred.start : pred.end;
    const target = edge.type[1] === 'S' ? 'start' : 'end';
    const bound = shiftEdge(ctx, edge, fromVal);
    const predTitle = ctx.taskById.get(edge.predecessorId)?.title ?? edge.predecessorId;
    const reason = `dependencia ${edge.type} con «${predTitle}»`;
    if (target === 'start' && bound > start) {
      start = bound;
      startReason = reason;
    } else if (target === 'end' && bound > end) {
      end = bound;
      endReason = reason;
    }
  }
  return { start, end, startReason, endReason };
}

/**
 * Local-calendar-aware snapping:
 * - 15/30/60 min snap relative to local civil time (DST-safe).
 * - >= 480 min (1 día) snap to effective calendar shift start/end boundaries, NEVER raw UTC multiples of 480.
 * - Anti-inversion guarantees shrinking gestures never expand a short task!
 */
export function snapLocalInstant(
  instant: number,
  snapMinutes: number,
  ctx: TemporalEditContext,
  task: MinuteTask,
  edge: 'start' | 'end',
  axis: TaskAxis | null,
  resize?: { anchorStart: number; anchorEnd: number; deltaSign: number },
): number {
  const raw = Math.round(instant);
  let candidate = raw;

  if (Number.isFinite(snapMinutes) && snapMinutes > 1) {
    if (snapMinutes >= 480 && task.basis === 'working' && axis && !axis.continuousWithoutCalendar) {
      const centerDay = dayOf(raw);
      const boundaries: number[] = [];
      for (let d = centerDay - 3; d <= centerDay + 3; d++) {
        for (const seg of axis.work.getDay(d)) {
          boundaries.push(edge === 'start' ? seg.start : seg.end);
        }
      }
      if (boundaries.length) {
        let pool = boundaries;
        if (resize) {
          if (edge === 'end' && resize.deltaSign < 0) pool = boundaries.filter((b) => b <= resize.anchorEnd && b >= resize.anchorStart + 1);
          else if (edge === 'end' && resize.deltaSign > 0) pool = boundaries.filter((b) => b >= resize.anchorEnd);
          else if (edge === 'start' && resize.deltaSign > 0) pool = boundaries.filter((b) => b >= resize.anchorStart && b <= resize.anchorEnd - 1);
          else if (edge === 'start' && resize.deltaSign < 0) pool = boundaries.filter((b) => b <= resize.anchorStart);
        }
        if (pool.length) {
          candidate = pool.reduce((best, b) => (Math.abs(b - raw) < Math.abs(best - raw) ? b : best), pool[0]!);
        } else {
          // Task is shorter than a full shift: smoothly clamp without ever inverting/expanding.
          candidate = raw;
        }
      } else {
        const offset = localOffsetAt(ctx.clock, raw);
        const civil = raw + offset;
        candidate = civilToUtcSafe(ctx.clock, Math.round(civil / 60) * 60);
      }
    } else if (snapMinutes >= 480 && task.basis === 'elapsed') {
      const offset = localOffsetAt(ctx.clock, raw);
      const civil = raw + offset;
      candidate = civilToUtcSafe(ctx.clock, Math.round(civil / MINUTES_PER_DAY) * MINUTES_PER_DAY);
    } else {
      const offset = localOffsetAt(ctx.clock, raw);
      const civil = raw + offset;
      candidate = civilToUtcSafe(ctx.clock, Math.round(civil / snapMinutes) * snapMinutes);
    }
  }

  // Enforce strict anti-inversion / anti-expansion invariant on resize gestures.
  if (resize) {
    if (edge === 'end') {
      const minEnd = resize.anchorStart + 1;
      if (resize.deltaSign < 0) candidate = Math.min(resize.anchorEnd, Math.max(minEnd, candidate));
      else if (resize.deltaSign > 0) candidate = Math.max(resize.anchorEnd, candidate);
      else candidate = Math.max(minEnd, candidate);
    } else {
      const maxStart = resize.anchorEnd - 1;
      if (resize.deltaSign > 0) candidate = Math.max(resize.anchorStart, Math.min(maxStart, candidate));
      else if (resize.deltaSign < 0) candidate = Math.min(resize.anchorStart, candidate);
      else candidate = Math.min(maxStart, candidate);
    }
  }
  return candidate;
}

function buildResourceDiffs(
  before: MinuteTask,
  after: MinuteTask,
  resourceById: ReadonlyMap<string, MinuteResource>,
): ResourceSideEffect[] {
  const prevMap = new Map(before.assignments.map((a) => [a.resourceId, a.amount]));
  const diffs: ResourceSideEffect[] = [];
  for (const asg of after.assignments) {
    const prev = prevMap.get(asg.resourceId) ?? 0;
    if (Math.abs(asg.amount - prev) > 0.005) {
      const res = resourceById.get(asg.resourceId);
      diffs.push({
        resourceId: asg.resourceId,
        resourceName: res?.name ?? asg.resourceId,
        previousAmount: prev,
        proposedAmount: asg.amount,
        kind: res?.kind ?? 'person',
      });
    }
  }
  return diffs;
}

function resolveMovedConstraint(
  previous: MinuteTask['constraint'],
  targetStart: number,
  targetEnd: number,
  clock: ProjectClock,
  backward = false,
): TemporalConstraintChange {
  if (backward && previous.kind !== 'MSO' && previous.kind !== 'MFO') {
    return { previous, proposed: { kind: 'SNLT', at: targetStart },
      semanticChange: previous.kind !== 'SNLT',
      reason: `En programación inversa se fijará el inicio máximo SNLT en ${fmtLocal(clock, targetStart)}.` };
  }
  if (previous.kind === 'ASAP') {
    return {
      previous,
      proposed: { kind: 'SNET', at: targetStart },
      semanticChange: false,
      reason: `Se establecerá inicio mínimo SNET en ${fmtLocal(clock, targetStart)}.`,
    };
  }
  if (previous.kind === 'SNET') {
    return {
      previous,
      proposed: { kind: 'SNET', at: targetStart },
      semanticChange: false,
      reason: `Se actualiza el inicio mínimo SNET a ${fmtLocal(clock, targetStart)}.`,
    };
  }
  if (previous.kind === 'ALAP') {
    return {
      previous,
      proposed: { kind: 'SNET', at: targetStart },
      semanticChange: true,
      reason: `La tarea tenía restricción «${CONSTRAINT_LABELS.ALAP}». Moverla la cambiará a «${CONSTRAINT_LABELS.SNET}» el ${fmtLocal(clock, targetStart)}.`,
    };
  }
  if (previous.kind === 'MSO') {
    return {
      previous,
      proposed: { kind: 'MSO', at: targetStart },
      semanticChange: true,
      reason: `Se actualizará la restricción «${CONSTRAINT_LABELS.MSO}» de ${fmtLocal(clock, previous.at!)} a ${fmtLocal(clock, targetStart)}.`,
    };
  }
  if (previous.kind === 'SNLT' || previous.kind === 'FNLT') {
    return {
      previous,
      proposed: { kind: 'SNET', at: targetStart },
      semanticChange: true,
      reason: `«${CONSTRAINT_LABELS[previous.kind]}» es un límite superior y no puede fijar por sí solo un desplazamiento. Confirmar cambiará la restricción a «${CONSTRAINT_LABELS.SNET}» el ${fmtLocal(clock, targetStart)}.`,
    };
  }
  // MFO / FNET preserve their constraint family using finish date.
  return {
    previous,
    proposed: { kind: previous.kind, at: targetEnd },
    semanticChange: true,
    reason: `Se actualizará la restricción «${CONSTRAINT_LABELS[previous.kind]}» de ${fmtLocal(clock, previous.at!)} a ${fmtLocal(clock, targetEnd)}.`,
  };
}

function makeBlocked(intent: TemporalEditIntent, requested: TemporalSnapshot, feasible: TemporalSnapshot | null, reason: string, label: string): TemporalEvaluation {
  return {
    ok: false,
    blockedReason: reason,
    intent,
    requested,
    feasible,
    plan: null,
    schedule: null,
    constraintChange: null,
    resourceSideEffects: [],
    removedLeveledStart: false,
    hasPreviewMismatch: Boolean(feasible && (feasible.start !== requested.start || feasible.end !== requested.end)),
    requiresConfirmation: false,
    confirmationReasons: [],
    warnings: [],
    conflicts: [],
    label,
  };
}

/**
 * Evaluates a TemporalEditIntent using the exact scheduler calendar/axis rules.
 * - `mode: 'preview'` computes single-task feasible placement in < 0.2 ms for smooth 5,000-task dragging.
 * - `mode: 'exact'` runs validateProfessionalPlan + scheduleProfessional to verify full downstream integrity.
 */
export function evaluateTemporalIntent(
  ctx: TemporalEditContext,
  intent: TemporalEditIntent,
  options: { mode?: 'preview' | 'exact' } = {},
): TemporalEvaluation {
  const mode = options.mode ?? 'exact';
  const task = ctx.taskById.get(intent.taskId);
  if (!task) {
    return makeBlocked(intent, { start: 0, end: 0, durationMinutes: 0, workMinutes: null }, null, 'Tarea no encontrada.', 'Editar tarea');
  }
  if (ctx.parents.has(task.id)) {
    return makeBlocked(
      intent,
      { start: 0, end: 0, durationMinutes: 0, workMinutes: null },
      null,
      'Las tareas resumen calculan sus fechas desde sus subtareas y no se editan temporalmente de forma directa.',
      `Editar «${task.title}»`,
    );
  }
  const timing = ctx.schedule.byTask.get(task.id);
  if (!timing) {
    return makeBlocked(
      intent,
      { start: planningFloor(ctx.plan), end: planningFloor(ctx.plan), durationMinutes: task.duration, workMinutes: task.work },
      null,
      'La tarea carece de fechas calculadas por un conflicto previo de calendario, dependencias o trabajo. Resuelve el conflicto antes de arrastrarla.',
      `Editar «${task.title}»`,
    );
  }
  const baseSnap: TemporalSnapshot = {
    start: timing.start,
    end: timing.end,
    durationMinutes: task.basis === 'elapsed' ? timing.elapsedMinutes : (timing.workingMinutes ?? task.duration),
    workMinutes: timing.workMinutes,
  };
  const axis = buildAxis(ctx, task, task.manual !== null);
  if (!axis && task.manual === null) {
    return makeBlocked(
      intent,
      baseSnap,
      baseSnap,
      'Esta tarea requiere trabajo y al menos un recurso renovable asignado para calcular sus fechas.',
      `Editar «${task.title}»`,
    );
  }

  const predFloor = computePredecessorFloor(ctx, task.id);
  const warnings: string[] = [];
  const confirmationReasons: string[] = [];
  let constraintChange: TemporalConstraintChange | null = null;
  let resourceSideEffects: ResourceSideEffect[] = [];
  let removedLeveledStart = false;
  let label = `Editar «${task.title}»`;
  let requested: TemporalSnapshot = { ...baseSnap };
  let candidateTask: MinuteTask = task;
  let feasibleSnap: TemporalSnapshot = { ...baseSnap };
  const isMilestone = task.duration === 0 && task.manual === null;

  try {
    if (intent.kind === 'move' || intent.kind === 'move-milestone') {
      label = `Mover «${task.title}»`;
      const effectiveDelta = intent.deltaMinutes;
      const rawStart = shiftByDelta(ctx.clock, timing.start, effectiveDelta, task.basis);
      const snappedStart = snapLocalInstant(rawStart, intent.snapMinutes, ctx, task, 'start', axis);
      const rawDeltaApplied = task.basis === 'elapsed'
        ? snappedStart - timing.start
        : (snappedStart + localOffsetAt(ctx.clock, snappedStart)) - (timing.start + localOffsetAt(ctx.clock, timing.start));

      const rawEnd = isMilestone ? snappedStart : shiftByDelta(ctx.clock, timing.end, rawDeltaApplied, task.basis);
      requested = {
        start: snappedStart,
        end: isMilestone ? snappedStart : rawEnd,
        durationMinutes: task.duration,
        workMinutes: timing.workMinutes,
      };
      if (Math.abs(requested.start - planningOrigin(ctx.plan)) > HORIZON_MINUTES || Math.abs(requested.end - planningOrigin(ctx.plan)) > HORIZON_MINUTES) {
        return makeBlocked(intent, requested, baseSnap, 'Las fechas propuestas exceden el horizonte permitido.', label);
      }

      if (task.manual !== null) {
        const nextManual = { start: requested.start, end: isMilestone ? requested.start : requested.end };
        candidateTask = { ...task, manual: nextManual };
        feasibleSnap = { ...requested };
        if (nextManual.start === timing.start && nextManual.end === timing.end) {
          return makeBlocked(intent, requested, baseSnap, 'Sin cambio de fechas.', label);
        }
      } else {
        const lower: Limits = {
          start: Math.max(planningFloor(ctx.plan), predFloor.start, requested.start),
          end: predFloor.end,
        };
        const placed: Placement | null = axis
          ? (task.cuts?.length ? earliestWithCuts(axis, task.cuts, lower, ctx.projectAxis) : earliest(axis, lower))
          : null;
        if (!placed) {
          return makeBlocked(intent, requested, baseSnap, 'No hay un intervalo factible en el calendario efectivo para las fechas solicitadas.', label);
        }
        feasibleSnap = {
          start: placed.start,
          end: placed.end,
          durationMinutes: task.duration,
          workMinutes: timing.workMinutes,
        };

        // Never plant a latent SNET/MSO behind a predecessor when the feasible dates did not move!
        if (placed.start === timing.start && placed.end === timing.end) {
          if (requested.start < predFloor.start && predFloor.startReason) {
            return makeBlocked(
              intent,
              requested,
              feasibleSnap,
              `No es posible iniciar antes del ${fmtLocal(ctx.clock, predFloor.start)} por ${predFloor.startReason}.`,
              label,
            );
          }
          return makeBlocked(intent, requested, feasibleSnap, 'Sin cambio de fechas.', label);
        }

        constraintChange = resolveMovedConstraint(task.constraint, placed.start, placed.end, ctx.clock, !!ctx.plan.backward);
        candidateTask = { ...task, constraint: constraintChange.proposed };
        if (candidateTask.leveledStart !== undefined) {
          delete candidateTask.leveledStart;
          removedLeveledStart = true;
          warnings.push(`Se retirará la demora de nivelación previa en «${task.title}».`);
        }
        if (constraintChange.semanticChange) {
          confirmationReasons.push(constraintChange.reason);
        }
        if (requested.start < predFloor.start && predFloor.startReason) {
          confirmationReasons.push(`El inicio solicitado (${fmtLocal(ctx.clock, requested.start)}) queda antes del límite permitido por ${predFloor.startReason}; se coloca el ${fmtLocal(ctx.clock, placed.start)}.`);
        } else if (placed.start !== requested.start) {
          confirmationReasons.push(`La fecha solicitada (${fmtLocal(ctx.clock, requested.start)}) no es laborable; el motor la sitúa en ${fmtLocal(ctx.clock, placed.start)} → ${fmtLocal(ctx.clock, placed.end)}.`);
        } else if (placed.end !== requested.end && !isMilestone) {
          warnings.push(`Por el calendario efectivo o cambio de hora, el fin real será ${fmtLocal(ctx.clock, placed.end)}.`);
        }
      }
    } else if (intent.kind === 'change-start') {
      label = `Ajustar inicio de «${task.title}»`;
      if (isMilestone) {
        return evaluateTemporalIntent(ctx, { kind: 'move-milestone', taskId: task.id, deltaMinutes: intent.deltaMinutes, snapMinutes: intent.snapMinutes }, options);
      }
      const deltaSign = Math.sign(intent.deltaMinutes);
      const rawStart = shiftByDelta(ctx.clock, timing.start, intent.deltaMinutes, task.basis);
      const snappedStart = snapLocalInstant(rawStart, intent.snapMinutes, ctx, task, 'start', axis, {
        anchorStart: timing.start,
        anchorEnd: timing.end,
        deltaSign,
      });
      const reqDur = task.basis === 'elapsed'
        ? Math.max(1, timing.end - snappedStart)
        : Math.max(1, axis!.work.between(snappedStart, timing.end));
      requested = { start: snappedStart, end: timing.end, durationMinutes: reqDur, workMinutes: timing.workMinutes };

      if (task.manual !== null) {
        const nextManual = { start: snappedStart, end: timing.end };
        candidateTask = { ...task, manual: nextManual, duration: reqDur };
        feasibleSnap = { ...requested };
        if (snappedStart === timing.start) {
          return makeBlocked(intent, requested, baseSnap, 'Sin cambio de fechas.', label);
        }
      } else {
        // V-02: NEVER alter fixed-work allocations using an unreachable start behind a predecessor!
        const rawFloorStart = Math.max(planningFloor(ctx.plan), predFloor.start);
        // Resolve non-working floor boundaries (e.g. 17:00 Mon end-of-shift -> 08:00 Tue start-of-shift).
        const effectiveFloorStart = axis && !axis.continuousWithoutCalendar
          ? (axis.work.intervals(rawFloorStart, ctx.upperHorizon).next().value?.start ?? rawFloorStart)
          : rawFloorStart;
        const clampedStart = Math.max(snappedStart, effectiveFloorStart);
        if (clampedStart >= timing.end) {
          return makeBlocked(
            intent,
            requested,
            baseSnap,
            `El inicio no puede igualar ni superar el fin (${fmtLocal(ctx.clock, timing.end)}).`,
            label,
          );
        }
        if (clampedStart === timing.start) {
          if (snappedStart < effectiveFloorStart) {
            const blocker = predFloor.startReason ?? 'el inicio del proyecto';
            return makeBlocked(
              intent,
              requested,
              baseSnap,
              `No se puede adelantar el inicio antes del ${fmtLocal(ctx.clock, effectiveFloorStart)} por ${blocker}. No se modificó la dedicación ni la fecha de fin.`,
              label,
            );
          }
          return makeBlocked(intent, requested, baseSnap, 'Sin cambio de fechas.', label);
        }

        const effectiveDur = task.basis === 'elapsed'
          ? Math.max(1, timing.end - clampedStart)
          : Math.max(1, axis!.work.between(clampedStart, timing.end));

        if (cutsConflictWithDuration(task.cuts, effectiveDur).length) {
          return makeBlocked(intent, requested, baseSnap, 'La nueva duración deja una pausa fuera de la tarea. Ajusta o une las divisiones primero.', label);
        }
        let nextTask: MinuteTask = editTaskQuantity(task, 'duration', effectiveDur, ctx.resourceById);
        // Apply constraint policy for start-related constraints without silently replacing strong ones.
        if (task.constraint.kind === 'FNET' || task.constraint.kind === 'FNLT' || task.constraint.kind === 'MFO') {
          confirmationReasons.push(`Se mantiene la restricción «${CONSTRAINT_LABELS[task.constraint.kind]}» y se ajusta la duración a ${fmtDur(effectiveDur)}.`);
        } else {
          constraintChange = resolveMovedConstraint(task.constraint, clampedStart, timing.end, ctx.clock, !!ctx.plan.backward);
          nextTask = { ...nextTask, constraint: constraintChange.proposed };
          if (constraintChange.semanticChange) confirmationReasons.push(constraintChange.reason);
        }

        if (nextTask.leveledStart !== undefined) {
          delete nextTask.leveledStart;
          removedLeveledStart = true;
          warnings.push(`Se retirará la demora de nivelación previa en «${task.title}».`);
        }

        const nextAxis = buildAxis(ctx, nextTask, false);
        const placed = nextAxis
          ? (nextTask.cuts?.length
            ? earliestWithCuts(nextAxis, nextTask.cuts, { start: Math.max(planningFloor(ctx.plan), predFloor.start, clampedStart), end: predFloor.end }, ctx.projectAxis)
            : earliest(nextAxis, { start: Math.max(planningFloor(ctx.plan), predFloor.start, clampedStart), end: predFloor.end }))
          : null;
        if (!placed) {
          return makeBlocked(intent, requested, baseSnap, 'No existe un intervalo factible con la nueva duración y calendario.', label);
        }
        feasibleSnap = {
          start: placed.start,
          end: placed.end,
          durationMinutes: effectiveDur,
          workMinutes: nextTask.work ?? timing.workMinutes,
        };
        candidateTask = nextTask;

        resourceSideEffects = buildResourceDiffs(task, nextTask, ctx.resourceById);
        if (task.type === 'fixed-work' && resourceSideEffects.length) {
          const summary = resourceSideEffects.map((d) => `${d.resourceName}: ${d.previousAmount.toFixed(1)} % → ${d.proposedAmount.toFixed(1)} %`).join(', ');
          confirmationReasons.push(`Trabajo fijo (${fmtDur(task.work ?? 0)}): ajustar la duración a ${fmtDur(effectiveDur)} cambiará la dedicación (${summary}).`);
        }
        if (task.type === 'fixed-units' && task.work !== null && nextTask.work === null) {
          confirmationReasons.push('Unidades fijas: modificar la duración restablecerá el trabajo almacenado para calcularlo desde la dedicación.');
        }
        if (snappedStart < effectiveFloorStart && predFloor.startReason) {
          confirmationReasons.push(`El inicio se limitó a ${fmtLocal(ctx.clock, effectiveFloorStart)} por ${predFloor.startReason}.`);
        }
      }
    } else if (intent.kind === 'change-finish') {
      label = `Redimensionar «${task.title}»`;
      if (isMilestone) {
        return makeBlocked(intent, baseSnap, baseSnap, 'Los hitos tienen duración cero y no se redimensionan.', label);
      }
      const deltaSign = Math.sign(intent.deltaMinutes);
      const rawEnd = shiftByDelta(ctx.clock, timing.end, intent.deltaMinutes, task.basis);
      const snappedEnd = snapLocalInstant(rawEnd, intent.snapMinutes, ctx, task, 'end', axis, {
        anchorStart: timing.start,
        anchorEnd: timing.end,
        deltaSign,
      });
      const reqDur = task.basis === 'elapsed'
        ? Math.max(1, snappedEnd - timing.start)
        : Math.max(1, axis!.work.between(timing.start, snappedEnd));
      requested = { start: timing.start, end: snappedEnd, durationMinutes: reqDur, workMinutes: timing.workMinutes };

      if (task.manual !== null) {
        const nextManual = { start: timing.start, end: snappedEnd };
        candidateTask = { ...task, manual: nextManual, duration: reqDur };
        feasibleSnap = { ...requested };
        if (snappedEnd === timing.end) {
          return makeBlocked(intent, requested, baseSnap, 'Sin cambio de fechas.', label);
        }
      } else {
        if (reqDur === task.duration) {
          return makeBlocked(
            intent,
            requested,
            baseSnap,
            `El ajuste cae fuera del horario laborable; la duración sigue siendo ${fmtDur(task.duration)} y el fin permanece en ${fmtLocal(ctx.clock, timing.end)}.`,
            label,
          );
        }
        if (cutsConflictWithDuration(task.cuts, reqDur).length) {
          return makeBlocked(intent, requested, baseSnap, 'La nueva duración deja una pausa fuera de la tarea. Ajusta o une las divisiones primero.', label);
        }
        let nextTask: MinuteTask = editTaskQuantity(task, 'duration', reqDur, ctx.resourceById);
        const nextAxis = buildAxis(ctx, nextTask, false);
        const placed = nextAxis
          ? (nextTask.cuts?.length
            ? earliestWithCuts(nextAxis, nextTask.cuts, { start: timing.start, end: predFloor.end }, ctx.projectAxis)
            : earliest(nextAxis, { start: timing.start, end: predFloor.end }))
          : null;
        if (!placed) {
          return makeBlocked(intent, requested, baseSnap, 'No existe un intervalo factible con la nueva duración y calendario.', label);
        }
        // Preserve strong finish constraints honestly when resizing changes finish!
        if (task.constraint.kind === 'MFO' && placed.end !== task.constraint.at) {
          constraintChange = {
            previous: task.constraint,
            proposed: { kind: 'MFO', at: placed.end },
            semanticChange: true,
            reason: `Se actualizará «${CONSTRAINT_LABELS.MFO}» de ${fmtLocal(ctx.clock, task.constraint.at!)} a ${fmtLocal(ctx.clock, placed.end)}.`,
          };
          nextTask = { ...nextTask, constraint: constraintChange.proposed };
          confirmationReasons.push(constraintChange.reason);
        } else if (task.constraint.kind === 'FNLT' && placed.end > task.constraint.at!) {
          constraintChange = {
            previous: task.constraint,
            proposed: { kind: 'FNLT', at: placed.end },
            semanticChange: true,
            reason: `La nueva duración supera «${CONSTRAINT_LABELS.FNLT}» (${fmtLocal(ctx.clock, task.constraint.at!)}); se moverá a ${fmtLocal(ctx.clock, placed.end)}.`,
          };
          nextTask = { ...nextTask, constraint: constraintChange.proposed };
          confirmationReasons.push(constraintChange.reason);
        } else if (task.constraint.kind === 'FNET' && placed.end < task.constraint.at!) {
          constraintChange = {
            previous: task.constraint,
            proposed: { kind: 'FNET', at: placed.end },
            semanticChange: true,
            reason: `La nueva duración adelanta el fin antes de «${CONSTRAINT_LABELS.FNET}» (${fmtLocal(ctx.clock, task.constraint.at!)}); se moverá a ${fmtLocal(ctx.clock, placed.end)}.`,
          };
          nextTask = { ...nextTask, constraint: constraintChange.proposed };
          confirmationReasons.push(constraintChange.reason);
        }

        feasibleSnap = {
          start: placed.start,
          end: placed.end,
          durationMinutes: reqDur,
          workMinutes: nextTask.work ?? timing.workMinutes,
        };
        candidateTask = nextTask;

        resourceSideEffects = buildResourceDiffs(task, nextTask, ctx.resourceById);
        if (task.type === 'fixed-work' && resourceSideEffects.length) {
          const summary = resourceSideEffects.map((d) => `${d.resourceName}: ${d.previousAmount.toFixed(1)} % → ${d.proposedAmount.toFixed(1)} %`).join(', ');
          confirmationReasons.push(`Trabajo fijo (${fmtDur(task.work ?? 0)}): cambiar la duración a ${fmtDur(reqDur)} ajustará la dedicación (${summary}).`);
        }
        if (task.type === 'fixed-units' && task.work !== null && nextTask.work === null) {
          confirmationReasons.push('Unidades fijas: modificar la duración restablecerá el trabajo almacenado.');
        }
        if (placed.end !== requested.end) {
          warnings.push(`Por el calendario efectivo, el fin calculado será ${fmtLocal(ctx.clock, placed.end)} (${fmtDur(reqDur)}).`);
        }
      }
    } else if (intent.kind === 'change-duration') {
      label = `Cambiar duración de «${task.title}»`;
      const nextTask = editTaskQuantity(task, 'duration', intent.durationMinutes, ctx.resourceById);
      resourceSideEffects = buildResourceDiffs(task, nextTask, ctx.resourceById);
      if (task.type === 'fixed-work' && resourceSideEffects.length) {
        confirmationReasons.push(`Trabajo fijo: la dedicación se ajustará automáticamente.`);
      }
      candidateTask = nextTask;
      requested = { ...baseSnap, durationMinutes: intent.durationMinutes };
      feasibleSnap = { ...requested };
    } else if (intent.kind === 'change-work') {
      label = `Cambiar trabajo de «${task.title}»`;
      candidateTask = editTaskQuantity(task, 'work', intent.workMinutes, ctx.resourceById);
      requested = { ...baseSnap, workMinutes: intent.workMinutes };
      feasibleSnap = { ...requested };
    } else if (intent.kind === 'change-units') {
      label = `Ajustar dedicación en «${task.title}»`;
      const asg = task.assignments.map((a) => (a.resourceId === intent.resourceId ? { ...a, amount: intent.amount } : a));
      if (!asg.some((a) => a.resourceId === intent.resourceId)) asg.push({ resourceId: intent.resourceId, amount: intent.amount });
      candidateTask = { ...task, assignments: asg };
      resourceSideEffects = buildResourceDiffs(task, candidateTask, ctx.resourceById);
      requested = { ...baseSnap };
      feasibleSnap = { ...requested };
    } else if (intent.kind === 'edit-manual') {
      label = `Editar fechas manuales de «${task.title}»`;
      const dur = intent.durationMinutes ?? (task.basis === 'elapsed'
        ? Math.max(0, intent.end - intent.start)
        : Math.max(0, ctx.projectAxis.between(intent.start, intent.end)));
      candidateTask = { ...task, manual: { start: intent.start, end: intent.end }, duration: dur };
      requested = { start: intent.start, end: intent.end, durationMinutes: dur, workMinutes: timing.workMinutes };
      feasibleSnap = { ...requested };
    } else if (intent.kind === 'change-constraint') {
      label = `Cambiar restricción de «${task.title}»`;
      constraintChange = {
        previous: task.constraint,
        proposed: intent.constraint,
        semanticChange: task.constraint.kind !== intent.constraint.kind && (STRONG_CONSTRAINTS.has(task.constraint.kind) || STRONG_CONSTRAINTS.has(intent.constraint.kind)),
        reason: `Restricción: ${CONSTRAINT_LABELS[task.constraint.kind]} → ${CONSTRAINT_LABELS[intent.constraint.kind]}.`,
      };
      candidateTask = { ...task, constraint: intent.constraint };
      requested = { ...baseSnap };
      feasibleSnap = { ...requested };
    }
  } catch (err) {
    return makeBlocked(intent, requested, baseSnap, err instanceof Error ? err.message : 'La operación temporal no es válida.', label);
  }

  if (candidateTask.deadline !== null && feasibleSnap.end > candidateTask.deadline) {
    warnings.push(`El fin previsto (${fmtLocal(ctx.clock, feasibleSnap.end)}) supera la fecha límite (${fmtLocal(ctx.clock, candidateTask.deadline)}).`);
  }

  const nextPlan: ProfessionalPlan = {
    ...ctx.plan,
    tasks: ctx.plan.tasks.map((t) => (t.id === task.id ? candidateTask : t)),
  };

  let exactSchedule: MinuteSchedule | null = null;
  let conflicts: PlanConflict[] = [];
  if (mode === 'exact') {
    const checked = validateProfessionalPlan(nextPlan);
    if ('error' in checked) {
      return makeBlocked(intent, requested, baseSnap, checked.error, label);
    }
    exactSchedule = scheduleProfessional(checked.plan);
    conflicts = exactSchedule.conflicts;
    const actualTiming = exactSchedule.byTask.get(task.id);
    if (actualTiming) {
      feasibleSnap = {
        start: actualTiming.start,
        end: actualTiming.end,
        durationMinutes: task.basis === 'elapsed' ? actualTiming.elapsedMinutes : (actualTiming.workingMinutes ?? candidateTask.duration),
        workMinutes: actualTiming.workMinutes,
      };
    }
    const manualWarnings = conflicts.filter((c) => task.manual !== null && c.kind === 'manual' && c.taskIds.includes(task.id));
    for (const mw of manualWarnings) warnings.push(mw.message);
    const blockingErrors = conflicts.filter((c) => c.severity === 'error' && c.taskIds.includes(task.id) && !(task.manual !== null && c.kind === 'manual'));
    if (blockingErrors.length) {
      return {
        ok: false,
        blockedReason: blockingErrors.map((e) => e.message).join(' '),
        intent,
        requested,
        feasible: feasibleSnap,
        plan: null,
        schedule: exactSchedule,
        constraintChange,
        resourceSideEffects,
        removedLeveledStart,
        hasPreviewMismatch: feasibleSnap.start !== requested.start || feasibleSnap.end !== requested.end,
        requiresConfirmation: false,
        confirmationReasons,
        warnings,
        conflicts,
        label,
      };
    }
  }

  const hasPreviewMismatch = feasibleSnap.start !== requested.start || feasibleSnap.end !== requested.end;
  if (hasPreviewMismatch && !confirmationReasons.length && (intent.kind === 'move' || intent.kind === 'move-milestone')) {
    warnings.push(`Posición ajustada al calendario: ${fmtLocal(ctx.clock, feasibleSnap.start)} → ${fmtLocal(ctx.clock, feasibleSnap.end)}.`);
  }

  return {
    ok: true,
    blockedReason: null,
    intent,
    requested,
    feasible: feasibleSnap,
    plan: nextPlan,
    schedule: exactSchedule,
    constraintChange,
    resourceSideEffects,
    removedLeveledStart,
    hasPreviewMismatch,
    requiresConfirmation: confirmationReasons.length > 0,
    confirmationReasons,
    warnings,
    conflicts,
    label,
  };
}
