import { topologicalSort } from './graph.js';
import { isFlatContour, validateContour } from './professional-contours.js';
import { effectiveTaskDuration, splitSummary, type TaskSplitSummary } from './professional-splits.js';
import { scheduleProfessional, type MinuteSchedule } from './professional-scheduler.js';
import {
  engineForPlan,
  HORIZON_MINUTES,
  MAX_CUTS_PER_PLAN,
  MAX_CUTS_PER_TASK,
  type CutGap,
  type MinuteTask,
  type ProfessionalPlan,
  type ResourceContour,
  type TaskCut,
} from './professional-types.js';
import { validateProfessionalPlan } from './professional-validation.js';
import { registerTrustedPlan } from './validation.js';
import type { CommandResult } from './professional-commands.js';

export interface SplitConsequences {
  ok: true;
  plan: ProfessionalPlan;
  beforeSummary: TaskSplitSummary | null;
  afterSummary: TaskSplitSummary | null;
  beforeRange: { start: number; end: number } | null;
  afterRange: { start: number; end: number } | null;
  scheduleValid: boolean;
  warnings: string[];
  errors: string[];
}

function finalizeSplit(
  plan: ProfessionalPlan,
  label: string,
  affectedTaskIds: string[],
  warnings: string[] = [],
  selectedTaskId?: string | null,
): CommandResult {
  const withEngine: ProfessionalPlan = { ...plan, engine: engineForPlan(plan) };
  const checked = validateProfessionalPlan(withEngine);
  if ('error' in checked) return { ok: false, error: checked.error };
  const depCheck = topologicalSort(checked.plan.tasks.map((t) => t.id), checked.plan.dependencies);
  if (depCheck.hasCycles) return { ok: false, error: 'La operación introduce un ciclo de dependencias.' };
  registerTrustedPlan(checked.plan);
  return { ok: true, plan: checked.plan, label, affectedTaskIds, selectedTaskId, warnings };
}

function resourceKindMap(plan: ProfessionalPlan) {
  return new Map(plan.resources.map((r) => [r.id, { kind: r.kind }]));
}

function isSummary(plan: ProfessionalPlan, taskId: string): boolean {
  return plan.tasks.some((t) => t.parentId === taskId);
}

function countOtherCuts(plan: ProfessionalPlan, excludeTaskId: string): number {
  let total = 0;
  for (const t of plan.tasks) if (t.id !== excludeTaskId && t.cuts) total += t.cuts.length;
  return total;
}

function validateGap(gap: CutGap): string | null {
  if (gap.basis === 'working' || gap.basis === 'elapsed') {
    if (!Number.isInteger(gap.minutes) || gap.minutes < 1 || gap.minutes > HORIZON_MINUTES) {
      return 'La pausa debe durar un número entero de minutos mayor que cero.';
    }
  } else if (gap.basis === 'resumeNotBefore') {
    if (!Number.isInteger(gap.at) || !Number.isFinite(gap.at)) {
      return 'Indique una fecha y hora de reanudación válidas.';
    }
  } else {
    return 'Tipo de pausa no reconocido.';
  }
  return null;
}

function applyCuts(task: MinuteTask, cuts: TaskCut[]): MinuteTask {
  if (!cuts.length) {
    const { cuts: _removed, ...rest } = task;
    return rest;
  }
  const sorted = [...cuts].sort((a, b) => a.after - b.after);
  return { ...task, cuts: sorted };
}

/** Atomically splits a task at effective minute `after` with an explicit interruption gap. */
export function splitTaskCommand(
  plan: ProfessionalPlan,
  taskId: string,
  input: { after: number; gap: CutGap; reason?: string; id?: string },
): CommandResult {
  const task = plan.tasks.find((t) => t.id === taskId);
  if (!task) return { ok: false, error: 'La tarea indicada no existe.' };
  if (isSummary(plan, taskId)) return { ok: false, error: 'Las tareas resumen no se pueden dividir directamente.' };
  const eff = effectiveTaskDuration(task, resourceKindMap(plan));
  if (eff === null || eff <= 1) {
    return { ok: false, error: 'Solo se pueden dividir tareas con duración efectiva mayor que 1 minuto (los hitos no admiten cortes).' };
  }
  if (!Number.isInteger(input.after) || input.after <= 0 || input.after >= eff) {
    return { ok: false, error: `El punto de corte debe ser un entero entre 1 y ${eff - 1} minutos efectivos.` };
  }
  const gapErr = validateGap(input.gap);
  if (gapErr) return { ok: false, error: gapErr };
  const existing = task.cuts ?? [];
  if (existing.some((c) => c.after === input.after)) {
    return { ok: false, error: `Ya existe una pausa tras ${input.after} minutos efectivos.` };
  }
  if (existing.length >= MAX_CUTS_PER_TASK) {
    return { ok: false, error: `Se alcanzó el límite de ${MAX_CUTS_PER_TASK} cortes por tarea.` };
  }
  if (countOtherCuts(plan, taskId) + existing.length + 1 > MAX_CUTS_PER_PLAN) {
    return { ok: false, error: `Se alcanzó el límite global de ${MAX_CUTS_PER_PLAN} cortes en el plan.` };
  }
  const reason = input.reason?.trim() ? input.reason.trim().slice(0, 300) : undefined;
  const cut: TaskCut = {
    id: input.id ?? `cut-${crypto.randomUUID()}`,
    after: input.after,
    gap: { ...input.gap },
    ...(reason ? { reason } : {}),
  };
  const nextTask = applyCuts(task, [...existing, cut]);
  const nextTasks = plan.tasks.map((t) => (t.id === taskId ? nextTask : t));
  const warnings: string[] = [];
  if (task.manual) {
    warnings.push('Esta tarea tiene fechas manuales: revise si el fin manual coincide con los tramos y pausas resultantes.');
  }
  if (input.gap.basis === 'resumeNotBefore') {
    warnings.push('Pausa con fecha de reanudación absoluta: si ya quedó superada, el siguiente tramo arrancará sin demora.');
  }
  return finalizeSplit({ ...plan, tasks: nextTasks }, `Dividir «${task.title}»`, [taskId], warnings, taskId);
}

/** Atomically modifies an existing interruption's offset, gap, or reason. */
export function updateTaskCutCommand(
  plan: ProfessionalPlan,
  taskId: string,
  cutId: string,
  patch: { after?: number; gap?: CutGap; reason?: string },
): CommandResult {
  const task = plan.tasks.find((t) => t.id === taskId);
  if (!task?.cuts?.length) return { ok: false, error: 'La tarea no tiene divisiones activas.' };
  const target = task.cuts.find((c) => c.id === cutId);
  if (!target) return { ok: false, error: 'La pausa indicada no existe.' };
  const eff = effectiveTaskDuration(task, resourceKindMap(plan));
  if (eff === null || eff <= 1) return { ok: false, error: 'La duración efectiva de la tarea no admite divisiones.' };
  const nextAfter = patch.after ?? target.after;
  if (!Number.isInteger(nextAfter) || nextAfter <= 0 || nextAfter >= eff) {
    return { ok: false, error: `El punto de corte debe estar entre 1 y ${eff - 1} minutos efectivos.` };
  }
  if (task.cuts.some((c) => c.id !== cutId && c.after === nextAfter)) {
    return { ok: false, error: `Ya existe otra pausa tras ${nextAfter} minutos efectivos.` };
  }
  const nextGap = patch.gap ?? target.gap;
  const gapErr = validateGap(nextGap);
  if (gapErr) return { ok: false, error: gapErr };
  const rawReason = patch.reason !== undefined ? patch.reason.trim() : target.reason;
  const nextOrigin = target.origin?.kind === 'leveling'
    ? { ...target.origin, modifiedByUser: true }
    : target.origin;
  const nextCut: TaskCut = {
    id: target.id,
    after: nextAfter,
    gap: { ...nextGap },
    ...(rawReason ? { reason: rawReason.slice(0, 300) } : {}),
    ...(nextOrigin ? { origin: nextOrigin } : {}),
  };
  const nextTask = applyCuts(task, task.cuts.map((c) => (c.id === cutId ? nextCut : c)));
  const nextTasks = plan.tasks.map((t) => (t.id === taskId ? nextTask : t));
  const warnings = target.origin?.kind === 'leveling'
    ? ['Este corte fue creado por nivelación; al editarlo quedará protegido ante «Quitar nivelación».']
    : [];
  return finalizeSplit({ ...plan, tasks: nextTasks }, `Editar pausa en «${task.title}»`, [taskId], warnings, taskId);
}

/** Converts a leveling-generated cut into a user-owned cut so it is never removed automatically. */
export function convertCutToUserCommand(plan: ProfessionalPlan, taskId: string, cutId: string): CommandResult {
  const task = plan.tasks.find((t) => t.id === taskId);
  if (!task?.cuts?.length) return { ok: false, error: 'La tarea no tiene divisiones activas.' };
  const target = task.cuts.find((c) => c.id === cutId);
  if (!target) return { ok: false, error: 'La pausa indicada no existe.' };
  if (!target.origin || target.origin.kind === 'user') {
    return { ok: false, error: 'Esta pausa ya pertenece al usuario.' };
  }
  const { origin: _old, ...rest } = target;
  const nextCut: TaskCut = { ...rest, origin: { kind: 'user' } };
  const nextTask = applyCuts(task, task.cuts.map((c) => (c.id === cutId ? nextCut : c)));
  const nextTasks = plan.tasks.map((t) => (t.id === taskId ? nextTask : t));
  return finalizeSplit({ ...plan, tasks: nextTasks }, `Convertir pausa a manual en «${task.title}»`, [taskId], [], taskId);
}

/**
 * Sets or clears a variable dedication profile (`ResourceContour`) on a renewable assignment.
 * Automatically promotes the plan to `working-minutes/v5` when non-flat, and demotes back
 * to the minimal engine version when all assignments return to flat/uniform.
 */
export function setAssignmentContourCommand(
  plan: ProfessionalPlan,
  taskId: string,
  resourceId: string,
  contour: ResourceContour | undefined,
): CommandResult {
  const task = plan.tasks.find((t) => t.id === taskId);
  if (!task) return { ok: false, error: 'La tarea indicada no existe.' };
  if (isSummary(plan, taskId)) return { ok: false, error: 'Las tareas resumen no admiten perfiles de dedicación.' };
  const res = plan.resources.find((r) => r.id === resourceId);
  if (!res) return { ok: false, error: 'El recurso indicado no existe.' };
  const asg = task.assignments.find((a) => a.resourceId === resourceId);
  if (!asg) return { ok: false, error: 'El recurso no está asignado a esta tarea.' };
  const err = validateContour(contour, res.kind === 'material');
  if (err) return { ok: false, error: `Perfil no válido: ${err}.` };

  const cleanContour = contour && !isFlatContour(contour) ? structuredClone(contour) : undefined;
  const nextAssignments = task.assignments.map((a) => {
    if (a.resourceId !== resourceId) return a;
    if (!cleanContour) {
      const { contour: _c, ...rest } = a;
      return rest;
    }
    return { ...a, contour: cleanContour };
  });
  const nextTasks = plan.tasks.map((t) => (t.id === taskId ? { ...t, assignments: nextAssignments } : t));
  const warnings: string[] = [];
  if (cleanContour?.normalized === false) {
    warnings.push('Perfil no normalizado: el trabajo acumulado puede variar respecto a la dedicación media.');
  }
  const label = cleanContour
    ? `Aplicar perfil «${cleanContour.kind}» a ${res.name} en «${task.title}»`
    : `Restablecer perfil uniforme de ${res.name} en «${task.title}»`;
  return finalizeSplit({ ...plan, tasks: nextTasks }, label, [taskId], warnings, taskId);
}

/** Removes one explicit interruption, merging its two adjacent execution blocks. */
export function removeTaskCutCommand(plan: ProfessionalPlan, taskId: string, cutId: string): CommandResult {
  const task = plan.tasks.find((t) => t.id === taskId);
  if (!task?.cuts?.length) return { ok: false, error: 'La tarea no tiene pausas que unir.' };
  if (!task.cuts.some((c) => c.id === cutId)) return { ok: false, error: 'La pausa indicada no existe.' };
  const remaining = task.cuts.filter((c) => c.id !== cutId);
  const nextTask = applyCuts(task, remaining);
  const nextTasks = plan.tasks.map((t) => (t.id === taskId ? nextTask : t));
  return finalizeSplit({ ...plan, tasks: nextTasks }, `Unir tramos en «${task.title}»`, [taskId], [], taskId);
}

/** Removes all interruptions from a task and demotes engine version if no other split task remains. */
export function joinAllCutsCommand(plan: ProfessionalPlan, taskId: string): CommandResult {
  const task = plan.tasks.find((t) => t.id === taskId);
  if (!task?.cuts?.length) return { ok: false, error: 'La tarea no tiene pausas que eliminar.' };
  const nextTasks = plan.tasks.map((t) => (t.id === taskId ? applyCuts(t, []) : t));
  return finalizeSplit({ ...plan, tasks: nextTasks }, `Eliminar todas las pausas de «${task.title}»`, [taskId], [], taskId);
}

/**
 * Resizes one active execution block (`0 .. cuts.length`) while keeping every other block's
 * effective length constant. Shifts downstream `after` offsets by `delta` and adjusts task
 * duration (or refuses if fixed-work / fixed-units would silently change resource allocation).
 */
export function resizeTaskBlockCommand(
  plan: ProfessionalPlan,
  taskId: string,
  blockIndex: number,
  newBlockMinutes: number,
): CommandResult {
  const task = plan.tasks.find((t) => t.id === taskId);
  if (!task?.cuts?.length) return { ok: false, error: 'La tarea no está dividida en tramos.' };
  if (task.type !== 'fixed-duration') {
    return {
      ok: false,
      error: 'En tareas de trabajo o unidades fijas, ajusta el trabajo o la duración desde el inspector para evitar cambiar la dedicación en silencio.',
    };
  }
  const cuts = task.cuts;
  if (!Number.isInteger(blockIndex) || blockIndex < 0 || blockIndex > cuts.length) {
    return { ok: false, error: 'Índice de tramo no válido.' };
  }
  if (!Number.isInteger(newBlockMinutes) || newBlockMinutes < 1) {
    return { ok: false, error: 'La duración del tramo debe ser un entero positivo de minutos.' };
  }
  const prevEnd = blockIndex === 0 ? 0 : cuts[blockIndex - 1]!.after;
  const curEnd = blockIndex < cuts.length ? cuts[blockIndex]!.after : task.duration;
  const oldLen = curEnd - prevEnd;
  const delta = newBlockMinutes - oldLen;
  const nextDuration = task.duration + delta;
  if (nextDuration <= 0 || nextDuration > HORIZON_MINUTES) {
    return { ok: false, error: 'La duración total resultante queda fuera del horizonte admitido.' };
  }
  const nextCuts = cuts.map((c, idx) => (idx >= blockIndex ? { ...c, after: c.after + delta } : c));
  const nextTask: MinuteTask = { ...task, duration: nextDuration, cuts: nextCuts };
  const nextTasks = plan.tasks.map((t) => (t.id === taskId ? nextTask : t));
  return finalizeSplit({ ...plan, tasks: nextTasks }, `Ajustar tramo ${blockIndex + 1} de «${task.title}»`, [taskId], [], taskId);
}

/** Evaluates schedule consequences of a split command without persisting anything. */
export function previewSplitConsequences(
  _beforePlan: ProfessionalPlan,
  beforeSchedule: MinuteSchedule,
  taskId: string,
  command: CommandResult,
): SplitConsequences | { ok: false; error: string } {
  if (!command.ok) return { ok: false, error: command.error };
  const afterSchedule = scheduleProfessional(command.plan);
  const bt = beforeSchedule.byTask.get(taskId);
  const at = afterSchedule.byTask.get(taskId);
  const errors = afterSchedule.conflicts.filter((c) => c.severity === 'error').map((c) => c.message);
  const warnings = [
    ...command.warnings,
    ...afterSchedule.conflicts.filter((c) => c.severity === 'warning').map((c) => c.message),
  ];
  return {
    ok: true,
    plan: command.plan,
    beforeSummary: bt ? splitSummary(bt) : null,
    afterSummary: at ? splitSummary(at) : null,
    beforeRange: bt ? { start: bt.start, end: bt.end } : null,
    afterRange: at ? { start: at.start, end: at.end } : null,
    scheduleValid: afterSchedule.valid,
    warnings,
    errors,
  };
}
