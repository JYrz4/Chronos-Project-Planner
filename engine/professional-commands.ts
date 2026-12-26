import { cutsConflictWithDuration, effectiveTaskDuration } from './professional-splits.js';
export {
  joinAllCutsCommand,
  previewSplitConsequences,
  removeTaskCutCommand,
  resizeTaskBlockCommand,
  splitTaskCommand,
  updateTaskCutCommand,
  type SplitConsequences,
} from './professional-split-commands.js';
import { seriesIndex } from './recurrence-model.js';
import { topologicalSort } from './graph.js';
import { readDuration } from './professional-input.js';
import { editTaskQuantity } from './professional-resources.js';
import { scheduleProfessional, type MinuteSchedule, type MinuteTiming } from './professional-scheduler.js';
import {
  createTemporalEditContext,
  evaluateTemporalIntent,
  type TemporalEditContext,
  type TemporalEditIntent,
  type TemporalEvaluation,
} from './professional-temporal-edit.js';
import {
  emptyMinuteTask,
  engineForPlan,
  type MinuteAssignment,
  type MinuteDependency,
  type MinuteResource,
  type MinuteTask,
  type ProfessionalPlan,
  type TimeBasis,
} from './professional-types.js';
import { validateProfessionalPlan } from './professional-validation.js';
import { registerTrustedPlan } from './validation.js';
import type { DependencyType } from './types.js';

export type { TemporalEditContext, TemporalEditIntent, TemporalEvaluation } from './professional-temporal-edit.js';
export { createTemporalEditContext, evaluateTemporalIntent, snapLocalInstant, shiftByDelta, civilToUtcSafe } from './professional-temporal-edit.js';

import { sameTask } from './professional-history-stack.js';
export {
  HISTORY_MAX_BYTES,
  HISTORY_MAX_STEPS,
  PlanHistoryStack,
  applyPlanPatch,
  createPlanPatch,
  isPatchEmpty,
  type PlanPatch,
  type TaskDelta,
} from './professional-history-stack.js';

export type CommandResult =
  | { ok: true; plan: ProfessionalPlan; label: string; affectedTaskIds: string[]; selectedTaskId?: string | null; warnings: string[] }
  | { ok: false; error: string };

function finalize(
  plan: ProfessionalPlan,
  label: string,
  affectedTaskIds: string[],
  warnings: string[] = [],
  selectedTaskId?: string | null,
): CommandResult {
  const checked = validateProfessionalPlan(plan);
  if ('error' in checked) return { ok: false, error: checked.error };
  // Also reject dependency cycles atomically at command time.
  const depCheck = topologicalSort(
    checked.plan.tasks.map((t) => t.id),
    checked.plan.dependencies,
  );
  if (depCheck.hasCycles) {
    return { ok: false, error: 'La operación introduce una dependencia circular y no se aplicó.' };
  }
  registerTrustedPlan(checked.plan);
  return { ok: true, plan: checked.plan, label, affectedTaskIds, selectedTaskId, warnings };
}

function parentSet(plan: ProfessionalPlan): Set<string> {
  return new Set(plan.tasks.flatMap((t) => (t.parentId ? [t.parentId] : [])));
}

function uniqueCode(existing: Set<string>, base: string): string {
  for (let i = 1; ; i++) {
    const suffix = i === 1 ? '-C' : `-C${i}`;
    const candidate = base.slice(0, 80 - suffix.length) + suffix;
    const key = candidate.toLowerCase();
    if (existing.has(key)) continue;
    existing.add(key);
    return candidate;
  }
}

/** 1. Insert task at end, after an anchor task, or as child of a parent. */
export function addTaskCommand(
  plan: ProfessionalPlan,
  task: MinuteTask,
  options: { afterId?: string | null; parentId?: string | null } = {},
): CommandResult {
  if (!task.title.trim()) return { ok: false, error: 'Indique un nombre para la tarea.' };
  const targetParent = options.parentId !== undefined ? options.parentId : task.parentId;
  const warnings: string[] = [];
  let tasks = plan.tasks;
  let nextTask: MinuteTask = { ...task, title: task.title.trim(), parentId: targetParent };

  // If inserting under an existing leaf task, strip summary-disallowed fields explicitly (or refuse if it has links).
  if (targetParent) {
    const parent = tasks.find((t) => t.id === targetParent);
    if (!parent) return { ok: false, error: 'La tarea superior indicada no existe.' };
    if (plan.dependencies.some((d) => d.predecessorId === targetParent || d.successorId === targetParent)) {
      return { ok: false, error: `«${parent.title}» tiene dependencias y no puede convertirse en resumen. Retire sus enlaces primero.` };
    }
    const hadFields = parent.manual || parent.assignments.length || parent.constraint.kind !== 'ASAP' ||
      parent.deadline !== null || parent.leveledStart !== undefined || parent.work !== null || parent.calendarId !== null;
    if (parent.cuts?.length) {
      return { ok: false, error: `«${parent.title}» tiene pausas explícitas y no puede convertirse en resumen. Una sus tramos primero.` };
    }
    if (hadFields) {
      tasks = tasks.map((t) => t.id === targetParent ? cleanSummaryFields(t) : t);
      warnings.push(`«${parent.title}» pasó a tarea resumen; sus restricciones, asignaciones o fechas manuales se retiraron.`);
    }
  }

  const afterIdx = options.afterId ? tasks.findIndex((t) => t.id === options.afterId) : -1;
  const nextTasks = afterIdx >= 0
    ? [...tasks.slice(0, afterIdx + 1), nextTask, ...tasks.slice(afterIdx + 1)]
    : [...tasks, nextTask];
  return finalize({ ...plan, tasks: nextTasks }, `Añadir «${nextTask.title}»`, [nextTask.id], warnings, nextTask.id);
}

function cleanSummaryFields(task: MinuteTask): MinuteTask {
  const cleaned: MinuteTask = {
    ...task,
    manual: null,
    assignments: [],
    constraint: { kind: 'ASAP', at: null },
    deadline: null,
    work: null,
    calendarId: null,
    type: task.type === 'fixed-work' ? 'fixed-duration' : task.type,
  };
  delete cleaned.leveledStart;
  return cleaned;
}

// Explicit, reversible migration. Date constraints, manual intervals, history
// and previously approved leveling floors are not preferences.
export function directionCommand(plan: ProfessionalPlan, backward: ProfessionalPlan['backward'],
  start: number, adaptPreferences: boolean): CommandResult {
  const summaries = new Set(plan.tasks.map(t => t.parentId));
  const affected: string[] = [];
  const recurring=seriesIndex(plan);
  const tasks = plan.tasks.map(task => {
    if (recurring.has(task.id) || !adaptPreferences || !!plan.backward === !!backward || task.manual || summaries.has(task.id) ||
        task.constraint.kind !== (backward ? 'ASAP' : 'ALAP')) return task;
    affected.push(task.id);
    return { ...task, constraint: { kind: backward ? 'ALAP' as const : 'ASAP' as const, at: null } };
  });
  const next: ProfessionalPlan = { ...plan, start, tasks, engine: engineForPlan({ backward, series: plan.series, tasks, leveling: plan.leveling, resourceGroups: plan.resourceGroups, resources: plan.resources }) };
  if (backward) next.backward = backward;
  else delete next.backward;
  return finalize(next, backward ? 'Programar desde el fin' : 'Programar desde el inicio', affected);
}

/** 2. Update single task atomically. */
export function updateTaskCommand(
  plan: ProfessionalPlan,
  taskId: string,
  transform: (task: MinuteTask) => MinuteTask,
  label?: string,
): CommandResult {
  const current = plan.tasks.find((t) => t.id === taskId);
  if (!current) return { ok: false, error: 'La tarea seleccionada no existe.' };
  try {
    const updated = transform(current);
    const warnings: string[] = [];
    if (updated.cuts?.length) {
      const resMap = new Map(plan.resources.map((r) => [r.id, { kind: r.kind }]));
      const eff = effectiveTaskDuration(updated, resMap);
      if (eff === null || eff <= 1 || cutsConflictWithDuration(updated.cuts, eff).length) {
        return { ok: false, error: 'La nueva duración o trabajo deja una pausa fuera de la tarea. Ajusta o une las divisiones primero.' };
      }
    }
    let tasks = plan.tasks.map((t) => (t.id === taskId ? updated : t));
    if (updated.parentId && updated.parentId !== current.parentId) {
      const parent = plan.tasks.find((t) => t.id === updated.parentId);
      if (parent?.cuts?.length) {
        return { ok: false, error: `«${parent.title}» tiene pausas explícitas y no puede convertirse en resumen. Una sus tramos primero.` };
      }
      if (parent && plan.dependencies.some((d) => d.predecessorId === parent.id || d.successorId === parent.id)) {
        return { ok: false, error: `«${parent.title}» tiene dependencias y no puede convertirse en resumen.` };
      }
      if (parent && (parent.manual || parent.assignments.length || parent.constraint.kind !== 'ASAP' ||
        parent.deadline !== null || parent.leveledStart !== undefined || parent.work !== null || parent.calendarId !== null)) {
        tasks = tasks.map((t) => (t.id === parent.id ? cleanSummaryFields(t) : t));
        warnings.push(`«${parent.title}» pasó a tarea resumen y se limpiaron sus atributos de hoja.`);
      }
    }
    return finalize(
      { ...plan, tasks },
      label ?? `Editar «${updated.title}»`,
      [taskId],
      warnings,
      taskId,
    );
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'No se pudo actualizar la tarea.' };
  }
}

export interface BulkTaskPatch {
  owner?: string;
  priority?: number;
  basis?: TimeBasis;
  type?: MinuteTask['type'];
  duration?: number;
  calendarId?: string | null;
  constraintKind?: 'ASAP' | 'ALAP';
  clearLeveledStart?: boolean;
  addAssignment?: MinuteAssignment;
  removeResourceId?: string;
}

/** 3. Atomic bulk edit across multiple selected tasks as ONE transaction. */
export function updateTasksBatchCommand(
  plan: ProfessionalPlan,
  taskIds: string[],
  patch: BulkTaskPatch,
  resourceById: ReadonlyMap<string, MinuteResource>,
): CommandResult {
  const idSet = new Set(taskIds);
  if (idSet.size === 0) return { ok: false, error: 'Selecciona al menos una tarea para editar en bloque.' };
  const parents = parentSet(plan);
  const warnings: string[] = [];
  let edited = 0;
  let skippedSummaries = 0;

  try {
    const nextTasks = plan.tasks.map((task) => {
      if (!idSet.has(task.id)) return task;
      const isSummary = parents.has(task.id);
      let next: MinuteTask = { ...task };
      if (patch.owner !== undefined) next.owner = patch.owner.trim();
      if (patch.priority !== undefined) next.priority = patch.priority;
      if (patch.clearLeveledStart && next.leveledStart !== undefined) {
        delete next.leveledStart;
      }

      if (isSummary) {
        const wantedLeafField = patch.basis !== undefined || patch.type !== undefined || patch.duration !== undefined ||
          patch.calendarId !== undefined || patch.constraintKind !== undefined || patch.addAssignment || patch.removeResourceId;
        if (wantedLeafField) skippedSummaries++;
      } else {
        if (patch.basis !== undefined) next.basis = patch.basis;
        if (patch.type !== undefined) {
          next.type = patch.type;
          if (patch.type === 'fixed-duration') next.work = null;
          else if (next.work === null) next.work = next.duration;
        }
        if (patch.calendarId !== undefined) next.calendarId = patch.calendarId;
        if (patch.constraintKind !== undefined) next.constraint = { kind: patch.constraintKind, at: null };
        if (patch.duration !== undefined) {
          next = editTaskQuantity(next, 'duration', patch.duration, resourceById);
        }
        if (patch.addAssignment) {
          next.assignments = [
            ...next.assignments.filter((a) => a.resourceId !== patch.addAssignment!.resourceId),
            patch.addAssignment,
          ];
        }
        if (patch.removeResourceId) {
          next.assignments = next.assignments.filter((a) => a.resourceId !== patch.removeResourceId);
        }
      }
      if (!sameTask(task, next)) edited++;
      return next;
    });

    if (skippedSummaries > 0) {
      warnings.push(`${skippedSummaries} tarea(s) resumen conservaron solo responsable/prioridad (los campos de hoja no aplican a resúmenes).`);
    }
    if (edited === 0) return { ok: false, error: 'Ninguna tarea cambió con los valores indicados.' };
    return finalize(
      { ...plan, tasks: nextTasks },
      `Editar ${edited} tarea(s) en bloque`,
      [...idSet],
      warnings,
    );
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'La edición en bloque no es válida.' };
  }
}

/** Returns all descendant IDs of the given task IDs (excluding already-included parents unless passed). */
export function expandWithDescendants(plan: ProfessionalPlan, taskIds: string[]): string[] {
  const byParent = new Map<string, string[]>();
  for (const t of plan.tasks) {
    if (!t.parentId) continue;
    const arr = byParent.get(t.parentId) ?? [];
    arr.push(t.id);
    byParent.set(t.parentId, arr);
  }
  const included = new Set(taskIds);
  const stack = [...taskIds];
  while (stack.length) {
    const id = stack.pop()!;
    for (const childId of byParent.get(id) ?? []) {
      if (!included.has(childId)) {
        included.add(childId);
        stack.push(childId);
      }
    }
  }
  return plan.tasks.filter((t) => included.has(t.id)).map((t) => t.id);
}

/** 4. Duplicate selected tasks (expands subtrees by default when summaries are selected without children). */
export function duplicateTasksCommand(
  plan: ProfessionalPlan,
  taskIds: string[],
  idFactoryOrOptions: (() => string) | { idFactory?: () => string; includeDescendants?: boolean } = () => crypto.randomUUID(),
): CommandResult {
  const opts = typeof idFactoryOrOptions === 'function'
    ? { idFactory: idFactoryOrOptions, includeDescendants: true }
    : { idFactory: idFactoryOrOptions.idFactory ?? (() => crypto.randomUUID()), includeDescendants: idFactoryOrOptions.includeDescendants ?? true };
  const initialSet = new Set(taskIds);
  if (!initialSet.size) return { ok: false, error: 'Selecciona al menos una tarea para duplicar.' };

  const parents = parentSet(plan);
  const expanded = opts.includeDescendants ? expandWithDescendants(plan, taskIds) : taskIds;
  const idSet = new Set(expanded);
  const selected = plan.tasks.filter((t) => idSet.has(t.id));
  if (!selected.length) return { ok: false, error: 'No se encontraron las tareas seleccionadas.' };
  const existingCodes = new Set(plan.tasks.flatMap((t) => (t.code ? [t.code.trim().toLowerCase()] : [])));
  const idMap = new Map<string, string>();
  for (const t of selected) idMap.set(t.id, opts.idFactory());

  const warnings: string[] = [];
  const childSelected = new Set(selected.flatMap((t) => (t.parentId ? [t.parentId] : [])));
  const recurring=seriesIndex(plan);
  if(selected.some(t=>recurring.has(t.id))) warnings.push('La copia contiene tareas independientes, sin regla de recurrencia ni historial.');
  if(selected.some(t=>t.cuts?.some(c=>c.gap.basis==='resumeNotBefore'))) warnings.push('Algunas pausas copiadas conservan fechas de reanudación absolutas: revísalas.');
  const clones: MinuteTask[] = selected.map((t) => {
    const slot=recurring.get(t.id)?.slot;
    const bareSummary = parents.has(t.id) && !childSelected.has(t.id);
    if (bareSummary) {
      warnings.push(`«${t.title}» se duplicó sin subtareas como tarea independiente de ${Math.round(Math.max(plan.minutesPerDay, t.duration) / 60)} h (evita convertirla en hito).`);
    }
    return {
      ...t,
      id: idMap.get(t.id)!,
      duration: bareSummary ? Math.max(plan.minutesPerDay, t.duration) : t.duration,
      code: t.code ? uniqueCode(existingCodes, t.code) : undefined,
      title: `${t.title} (copia)`.slice(0, 500),
      parentId: t.parentId && idMap.has(t.parentId) ? idMap.get(t.parentId)! : slot ? null : t.parentId,
      assignments: t.assignments.map((a) => ({ ...a })),
      constraint: slot && (t.constraint.kind==='ASAP'||t.constraint.kind==='ALAP')
        ? {kind:'SNET',at:slot.instant} : { ...t.constraint },
      manual: t.manual ? { ...t.manual } : null,
      ...(t.cuts?.length ? { cuts: t.cuts.map((c) => ({ ...c, id: `cut-${opts.idFactory()}`, gap: { ...c.gap } })) } : {}),
    };
  });

  if (opts.includeDescendants && selected.length > initialSet.size) {
    warnings.push(`Se incluyeron ${selected.length - initialSet.size} subtarea(s) para conservar la estructura de resumen.`);
  }

  const cloneByOrig = new Map(selected.map((t, i) => [t.id, clones[i]!]));
  const nextTasks: MinuteTask[] = [];
  for (const task of plan.tasks) {
    nextTasks.push(task);
    const clone = cloneByOrig.get(task.id);
    if (clone) nextTasks.push(clone);
  }
  const clonedDeps: MinuteDependency[] = plan.dependencies
    .filter((d) => idMap.has(d.predecessorId) && idMap.has(d.successorId))
    .map((d) => ({ ...d, id: opts.idFactory(), predecessorId: idMap.get(d.predecessorId)!, successorId: idMap.get(d.successorId)! }));

  return finalize(
    { ...plan, tasks: nextTasks, dependencies: [...plan.dependencies, ...clonedDeps] },
    `Duplicar ${clones.length} tarea(s)`,
    clones.map((c) => c.id),
    warnings,
    clones[0]!.id,
  );
}

/** 5. Delete selected tasks safely; surviving children climb to nearest surviving ancestor. */
export function deleteTasksCommand(plan: ProfessionalPlan, taskIds: string[]): CommandResult {
  const remove = new Set(taskIds);
  if (!remove.size) return { ok: false, error: 'Selecciona al menos una tarea para retirar.' };
  const byId = new Map(plan.tasks.map((t) => [t.id, t]));
  const survivingParent = (id: string | null): string | null => {
    let cur = id;
    const seen = new Set<string>();
    while (cur && remove.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      cur = byId.get(cur)?.parentId ?? null;
    }
    return cur && !remove.has(cur) ? cur : null;
  };
  const nextTasks = plan.tasks
    .filter((t) => !remove.has(t.id))
    .map((t) => (t.parentId && remove.has(t.parentId) ? { ...t, parentId: survivingParent(t.parentId) } : t));
  const nextDeps = plan.dependencies.filter((d) => !remove.has(d.predecessorId) && !remove.has(d.successorId));
  return finalize(
    { ...plan, engine: engineForPlan({ backward: plan.backward, series: plan.series, tasks: nextTasks, leveling: plan.leveling, resourceGroups: plan.resourceGroups, resources: plan.resources }), tasks: nextTasks, dependencies: nextDeps },
    remove.size === 1 ? `Retirar «${byId.get([...remove][0]!)?.title ?? 'tarea'}»` : `Retirar ${remove.size} tareas`,
    [...remove],
    [],
    null,
  );
}

/** 6. Move a single task up or down among its siblings (preserving hierarchy order). */
export function moveTaskOrderCommand(plan: ProfessionalPlan, taskId: string, direction: 'up' | 'down'): CommandResult {
  const task = plan.tasks.find((t) => t.id === taskId);
  if (!task) return { ok: false, error: 'Tarea no encontrada.' };
  const siblingIndices = plan.tasks
    .map((t, idx) => (t.parentId === task.parentId ? idx : -1))
    .filter((idx) => idx >= 0);
  const pos = siblingIndices.findIndex((idx) => plan.tasks[idx]!.id === taskId);
  const swapPos = direction === 'up' ? pos - 1 : pos + 1;
  if (swapPos < 0 || swapPos >= siblingIndices.length) {
    return { ok: false, error: direction === 'up' ? 'La tarea ya está al principio de su grupo.' : 'La tarea ya está al final de su grupo.' };
  }
  const nextTasks = [...plan.tasks];
  const a = siblingIndices[pos]!;
  const b = siblingIndices[swapPos]!;
  [nextTasks[a], nextTasks[b]] = [nextTasks[b]!, nextTasks[a]!];
  return finalize({ ...plan, tasks: nextTasks }, `Reordenar «${task.title}»`, [taskId], [], taskId);
}

/** 7. Indent task(s) under their immediate preceding sibling in the visible plan order. */
export function indentTasksCommand(plan: ProfessionalPlan, taskIds: string[]): CommandResult {
  const idSet = new Set(taskIds);
  if (!idSet.size) return { ok: false, error: 'Selecciona al menos una tarea.' };
  const warnings: string[] = [];
  let tasks = [...plan.tasks];
  const changed: string[] = [];
  for (const task of plan.tasks) {
    if (!idSet.has(task.id)) continue;
    const cur = tasks.find((t) => t.id === task.id);
    if (!cur) continue;
    const siblings = tasks.filter((t) => t.parentId === cur.parentId);
    const pos = siblings.findIndex((t) => t.id === cur.id);
    const newParent = pos > 0 ? siblings[pos - 1] : null;
    if (!newParent || idSet.has(newParent.id)) continue;
    if (plan.dependencies.some((d) => d.predecessorId === newParent.id || d.successorId === newParent.id)) {
      return { ok: false, error: `«${newParent.title}» tiene dependencias y no puede convertirse en resumen. Retira sus enlaces primero.` };
    }
    if (newParent.cuts?.length) {
      return { ok: false, error: `«${newParent.title}» tiene pausas explícitas y no puede convertirse en resumen. Una sus tramos primero.` };
    }
    const needsClean = newParent.manual || newParent.assignments.length || newParent.constraint.kind !== 'ASAP' ||
      newParent.deadline !== null || newParent.leveledStart !== undefined || newParent.work !== null || newParent.calendarId !== null;
    tasks = tasks.map((t) => {
      if (t.id === cur.id) return { ...t, parentId: newParent.id };
      if (t.id === newParent.id && needsClean) return cleanSummaryFields(t);
      return t;
    });
    if (needsClean) {
      warnings.push(`«${newParent.title}» se convirtió en tarea resumen; sus restricciones, asignaciones o fechas manuales se retiraron.`);
    }
    changed.push(cur.id);
  }
  if (!changed.length) return { ok: false, error: 'No hay una tarea hermana anterior válida bajo la que sangrar.' };
  return finalize({ ...plan, tasks }, `Aumentar sangría (${changed.length})`, changed, warnings);
}

/** 8. Outdent task(s) one hierarchy level up. */
export function outdentTasksCommand(plan: ProfessionalPlan, taskIds: string[]): CommandResult {
  const idSet = new Set(taskIds);
  if (!idSet.size) return { ok: false, error: 'Selecciona al menos una tarea.' };
  const byId = new Map(plan.tasks.map((t) => [t.id, t]));
  const changed: string[] = [];
  const nextTasks = plan.tasks.map((t) => {
    if (!idSet.has(t.id) || t.parentId === null) return t;
    const parent = byId.get(t.parentId);
    if (!parent) return t;
    changed.push(t.id);
    return { ...t, parentId: parent.parentId };
  });
  if (!changed.length) return { ok: false, error: 'Las tareas seleccionadas ya están en el nivel raíz.' };
  return finalize({ ...plan, tasks: nextTasks }, `Reducir sangría (${changed.length})`, changed);
}

/** 9. Add dependency with explicit self, summary, duplicate, and cycle checks. */
export function addDependencyCommand(
  plan: ProfessionalPlan,
  spec: { id?: string; predecessorId: string; successorId: string; type: DependencyType; lag: number; basis: TimeBasis },
): CommandResult {
  if (spec.predecessorId === spec.successorId) {
    return { ok: false, error: 'Una tarea no puede depender de sí misma.' };
  }
  const parents = parentSet(plan);
  if (parents.has(spec.predecessorId) || parents.has(spec.successorId)) {
    return { ok: false, error: 'Las dependencias solo pueden vincular tareas hoja (no resúmenes).' };
  }
  const pred = plan.tasks.find((t) => t.id === spec.predecessorId);
  const succ = plan.tasks.find((t) => t.id === spec.successorId);
  if (!pred || !succ) return { ok: false, error: 'Predecesora o sucesora no encontrada.' };
  if (plan.dependencies.some((e) => e.predecessorId === spec.predecessorId && e.successorId === spec.successorId && e.type === spec.type)) {
    return { ok: false, error: `Ya existe un vínculo ${spec.type} entre «${pred.title}» y «${succ.title}».` };
  }
  const edge: MinuteDependency = {
    id: spec.id ?? crypto.randomUUID(),
    predecessorId: spec.predecessorId,
    successorId: spec.successorId,
    type: spec.type,
    lag: spec.lag,
    basis: spec.basis,
  };
  return finalize(
    { ...plan, dependencies: [...plan.dependencies, edge] },
    `Vincular «${pred.title}» → «${succ.title}» (${spec.type})`,
    [spec.predecessorId, spec.successorId],
    [],
    spec.successorId,
  );
}

/** 10. Update dependency type/lag/basis cleanly. */
export function updateDependencyCommand(
  plan: ProfessionalPlan,
  edgeId: string,
  patch: Partial<Pick<MinuteDependency, 'type' | 'lag' | 'basis'>>,
): CommandResult {
  const existing = plan.dependencies.find((e) => e.id === edgeId);
  if (!existing) return { ok: false, error: 'El enlace no existe.' };
  const updated: MinuteDependency = { ...existing, ...patch };
  if (plan.dependencies.some((e) => e.id !== edgeId && e.predecessorId === updated.predecessorId && e.successorId === updated.successorId && e.type === updated.type)) {
    return { ok: false, error: `Ya existe otra relación ${updated.type} entre esas dos tareas.` };
  }
  return finalize(
    { ...plan, dependencies: plan.dependencies.map((e) => (e.id === edgeId ? updated : e)) },
    `Editar enlace ${updated.type}`,
    [updated.predecessorId, updated.successorId],
  );
}

/** 11. Remove dependency. */
export function removeDependencyCommand(plan: ProfessionalPlan, edgeId: string): CommandResult {
  const existing = plan.dependencies.find((e) => e.id === edgeId);
  if (!existing) return { ok: false, error: 'El enlace no existe.' };
  return finalize(
    { ...plan, dependencies: plan.dependencies.filter((e) => e.id !== edgeId) },
    `Quitar enlace ${existing.type}`,
    [existing.predecessorId, existing.successorId],
  );
}

/** 12. Direct Gantt bar drag/resize delegated to the unified temporal-edit evaluator. */
export type GanttDragMode = 'move' | 'resize-start' | 'resize-end';

export function snapMinute(minute: number, snapMinutes: number): number {
  if (!Number.isFinite(snapMinutes) || snapMinutes <= 1) return Math.round(minute);
  return Math.round(minute / snapMinutes) * snapMinutes;
}

export function dragModeToIntent(task: MinuteTask, mode: GanttDragMode, deltaMinutes: number, snapMinutes: number): TemporalEditIntent {
  if (mode === 'move') {
    return task.duration === 0 && task.manual === null
      ? { kind: 'move-milestone', taskId: task.id, deltaMinutes, snapMinutes }
      : { kind: 'move', taskId: task.id, deltaMinutes, snapMinutes };
  }
  return mode === 'resize-start'
    ? { kind: 'change-start', taskId: task.id, deltaMinutes, snapMinutes }
    : { kind: 'change-finish', taskId: task.id, deltaMinutes, snapMinutes };
}

export function previewGanttDrag(
  plan: ProfessionalPlan,
  task: MinuteTask,
  timing: MinuteTiming,
  mode: GanttDragMode,
  deltaMinutes: number,
  snapMinutes: number,
  ctx?: TemporalEditContext,
): {
  start: number;
  end: number;
  durationMinutes: number;
  requestedStart: number;
  requestedEnd: number;
  hasMismatch: boolean;
  blockedReason: string | null;
  requiresConfirmation: boolean;
  confirmationReasons: string[];
  warnings: string[];
} {
  const effectiveCtx = ctx ?? createTemporalEditContext(
    plan,
    { byTask: new Map([[task.id, timing]]), start: plan.start, finish: Math.max(plan.start, timing.end), valid: true, conflicts: [], order: [] } as MinuteSchedule,
  );
  const intent = dragModeToIntent(task, mode, deltaMinutes, snapMinutes);
  const ev = evaluateTemporalIntent(effectiveCtx, intent, { mode: 'preview' });
  const shown = ev.feasible ?? ev.requested;
  return {
    start: shown.start,
    end: shown.end,
    durationMinutes: shown.durationMinutes,
    requestedStart: ev.requested.start,
    requestedEnd: ev.requested.end,
    hasMismatch: ev.hasPreviewMismatch,
    blockedReason: ev.blockedReason,
    requiresConfirmation: ev.requiresConfirmation,
    confirmationReasons: ev.confirmationReasons,
    warnings: ev.warnings,
  };
}

export type DragCommandResult = CommandResult & { evaluation?: TemporalEvaluation };

export function dragTaskBarCommand(
  plan: ProfessionalPlan,
  taskId: string,
  _timing: MinuteTiming,
  mode: GanttDragMode,
  deltaMinutes: number,
  snapMinutes: number,
  resourceById: ReadonlyMap<string, MinuteResource>,
  options: { confirmSemanticChange?: boolean; schedule?: MinuteSchedule } = {},
): DragCommandResult {
  const task = plan.tasks.find((t) => t.id === taskId);
  if (!task) return { ok: false, error: 'Tarea no encontrada.' };
  const sched = options.schedule ?? scheduleProfessional(plan);
  const ctx = createTemporalEditContext(plan, sched, resourceById);
  const intent = dragModeToIntent(task, mode, deltaMinutes, snapMinutes);
  const ev = evaluateTemporalIntent(ctx, intent, { mode: 'exact' });
  if (!ev.ok || !ev.plan) {
    return { ok: false, error: ev.blockedReason ?? 'No se pudo aplicar el cambio temporal.', evaluation: ev };
  }
  if (ev.requiresConfirmation && !options.confirmSemanticChange) {
    return {
      ok: false,
      error: ev.confirmationReasons.join(' '),
      evaluation: ev,
    };
  }
  const result = finalize(ev.plan, ev.label, [taskId], ev.warnings, taskId);
  return { ...result, evaluation: ev };
}

/** 13. RFC-4180-compatible TSV/semicolon parser distinguishing absent, empty, invalid, and explicit fields. */
export type PasteFieldState = 'absent' | 'empty' | 'explicit' | 'invalid';

export interface ParsedPasteRow {
  rowNum: number;
  code: string;
  title: string;
  duration: number | null;
  basis: TimeBasis;
  predecessorsRaw: string;
  depType: DependencyType;
  owner: string;
  fieldStates: {
    duration: PasteFieldState;
    depType: PasteFieldState;
    basis: PasteFieldState;
  };
  errors: string[];
  notes: string[];
}

interface ParsedRecord {
  rowNum: number;
  fields: Array<{ value: string; quoted: boolean }>;
  unclosedQuote: boolean;
}

function parseDelimitedRecords(rawText: string): { records: ParsedRecord[]; sep: '\t' | ';' } {
  const normalized = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  // Detect delimiter outside quotes on the first non-empty line.
  let hasTabOutsideQuote = false;
  let inQ = false;
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i]!;
    if (ch === '"') {
      if (inQ && normalized[i + 1] === '"') i++;
      else inQ = !inQ;
    } else if (!inQ && ch === '\n') break;
    else if (!inQ && ch === '\t') { hasTabOutsideQuote = true; break; }
  }
  const sep: '\t' | ';' = hasTabOutsideQuote ? '\t' : ';';

  const records: ParsedRecord[] = [];
  let fields: Array<{ value: string; quoted: boolean }> = [];
  let value = '';
  let quoted = false;
  let inQuote = false;
  let atFieldStart = true;
  let recordStartLine = 1;
  let currentLine = 1;

  const pushField = () => {
    fields.push({ value: quoted ? value : value.trim(), quoted });
    value = '';
    quoted = false;
    atFieldStart = true;
  };
  const pushRecord = (unclosedQuote = false) => {
    pushField();
    if (fields.length > 1 || fields[0]!.value !== '' || unclosedQuote) {
      records.push({ rowNum: recordStartLine, fields, unclosedQuote });
    }
    fields = [];
    recordStartLine = currentLine + 1;
  };

  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i]!;
    if (inQuote) {
      if (ch === '"') {
        if (normalized[i + 1] === '"') {
          value += '"';
          i++;
        } else {
          inQuote = false;
        }
      } else {
        if (ch === '\n') currentLine++;
        value += ch;
      }
      continue;
    }
    if (atFieldStart && ch === '"') {
      inQuote = true;
      quoted = true;
      atFieldStart = false;
      continue;
    }
    if (ch === sep) {
      pushField();
      continue;
    }
    if (ch === '\n') {
      pushRecord(false);
      currentLine++;
      continue;
    }
    value += ch;
    atFieldStart = false;
  }
  if (fields.length || value.length || quoted || inQuote) {
    pushRecord(inQuote);
  }
  return { records, sep };
}

export function previewPasteTabularRows(plan: ProfessionalPlan, rawText: string): { rows: ParsedPasteRow[]; hasErrors: boolean } {
  const { records } = parseDelimitedRecords(rawText);
  if (!records.length) return { rows: [], hasErrors: true };
  const hdr0 = (records[0]!.fields[0]?.value ?? '').trim().toLowerCase();
  const hdr1 = (records[0]!.fields[1]?.value ?? '').trim().toLowerCase();
  const hdr2 = (records[0]!.fields[2]?.value ?? '').trim().toLowerCase();
  const durLooksHeader = !hdr2 || hdr2.includes('duraci');
  const startIdx = durLooksHeader && (/^(c[oó]digo|code|id|edt|wbs)$/.test(hdr0) || /^(nombre|tarea|t[ií]tulo|actividad)/.test(hdr0) || /^(nombre|tarea|t[ií]tulo|actividad)/.test(hdr1)) ? 1 : 0;

  const existingCodes = new Set(plan.tasks.flatMap((t) => (t.code ? [t.code.trim().toLowerCase()] : [])));
  const seenCodes = new Set<string>();
  const rows: ParsedPasteRow[] = [];

  for (let i = startIdx; i < records.length; i++) {
    const rec = records[i]!;
    const cols = rec.fields;
    const rowNum = rec.rowNum;
    const code = (cols[0]?.value ?? '').trim();
    const rawTitleField = cols[1];
    // Preserve significant spaces inside quoted titles.
    const title = rawTitleField ? (rawTitleField.quoted ? rawTitleField.value : rawTitleField.value.trim()) : '';
    const durColPresent = cols.length > 2;
    const durRaw = durColPresent ? cols[2]!.value.trim() : '';
    const predecessorsRaw = (cols[3]?.value ?? '').trim();
    const depColPresent = cols.length > 4;
    const depTypeRaw = depColPresent ? cols[4]!.value.trim().toUpperCase() : '';
    const basisColPresent = cols.length > 5;
    const basisRaw = basisColPresent ? cols[5]!.value.trim().toLowerCase() : '';
    const owner = cols[6] ? (cols[6].quoted ? cols[6].value : cols[6].value.trim()) : '';

    const errors: string[] = [];
    const notes: string[] = [];
    if (rec.unclosedQuote) errors.push('Comilla doble sin cerrar en esta fila.');
    if (!title.trim()) errors.push('Falta el nombre de la tarea.');
    if (code) {
      const lc = code.toLowerCase();
      if (existingCodes.has(lc) || seenCodes.has(lc)) errors.push(`Código duplicado «${code}».`);
      seenCodes.add(lc);
    }

    let durState: PasteFieldState = durColPresent ? (durRaw ? 'explicit' : 'empty') : 'absent';
    let duration: number | null = null;
    if (!durRaw) {
      errors.push(durColPresent ? 'Duración vacía: indica p. ej. 2 h, 1 d o 0 min.' : 'Falta la columna de duración.');
      durState = durColPresent ? 'empty' : 'absent';
    }

    let basisState: PasteFieldState = basisColPresent ? (basisRaw ? 'explicit' : 'empty') : 'absent';
    let basis: TimeBasis = 'working';
    if (basisRaw) {
      if (['working', 'laborable', 'lab', 'lab.', 'laborables'].includes(basisRaw)) basis = 'working';
      else if (['elapsed', 'transcurrida', 'trans', 'trans.', 'transcurridas', 'natural', 'naturales'].includes(basisRaw)) basis = 'elapsed';
      else {
        basisState = 'invalid';
        errors.push(`Base temporal inválida «${cols[5]!.value}» (use working/laborable o elapsed/transcurrida).`);
      }
    } else {
      notes.push('Base por defecto: laborable.');
    }

    if (durRaw) {
      try {
        duration = readDuration(durRaw, basis, plan, 'h');
      } catch (e) {
        durState = 'invalid';
        errors.push(e instanceof Error ? e.message : 'Duración inválida.');
      }
    }

    let depTypeState: PasteFieldState = depColPresent ? (depTypeRaw ? 'explicit' : 'empty') : 'absent';
    let depType: DependencyType = 'FS';
    if (depTypeRaw) {
      if (['FS', 'SS', 'FF', 'SF'].includes(depTypeRaw)) depType = depTypeRaw as DependencyType;
      else {
        depTypeState = 'invalid';
        errors.push(`Tipo de relación inválido «${depTypeRaw}» (use FS, SS, FF o SF).`);
      }
    } else if (predecessorsRaw) {
      notes.push('Tipo de relación por defecto: FS.');
    }

    rows.push({
      rowNum,
      code,
      title,
      duration,
      basis,
      predecessorsRaw,
      depType,
      owner,
      fieldStates: { duration: durState, depType: depTypeState, basis: basisState },
      errors,
      notes,
    });
  }
  return { rows, hasErrors: rows.length === 0 || rows.some((r) => r.errors.length > 0) };
}

export function pasteTabularTasksCommand(
  plan: ProfessionalPlan,
  rawText: string,
  options: { parentId?: string | null; idFactory?: () => string } = {},
): CommandResult {
  const preview = previewPasteTabularRows(plan, rawText);
  if (!preview.rows.length) return { ok: false, error: 'No hay filas para pegar.' };
  if (preview.hasErrors) {
    const first = preview.rows.find((r) => r.errors.length > 0)!;
    return { ok: false, error: `Fila ${first.rowNum}: ${first.errors.join(' ')}` };
  }
  const makeId = options.idFactory ?? (() => crypto.randomUUID());
  const codeToId = new Map<string, string>();
  for (const t of plan.tasks) if (t.code) codeToId.set(t.code.trim().toLowerCase(), t.id);

  const newTasks: MinuteTask[] = [];
  for (const r of preview.rows) {
    const id = makeId();
    newTasks.push({
      ...emptyMinuteTask(id, r.title, r.duration ?? 60),
      ...(plan.backward ? { constraint: { kind: 'ALAP' as const, at: null } } : {}),
      ...(r.code ? { code: r.code } : {}),
      basis: r.basis,
      owner: r.owner,
      parentId: options.parentId ?? null,
    });
    if (r.code) codeToId.set(r.code.trim().toLowerCase(), id);
  }

  const newDeps: MinuteDependency[] = [];
  for (let i = 0; i < preview.rows.length; i++) {
    const r = preview.rows[i]!;
    if (!r.predecessorsRaw) continue;
    const succId = newTasks[i]!.id;
    const tokens = r.predecessorsRaw.split(/[,;\s]+/).filter(Boolean);
    for (const tok of tokens) {
      const m = /^([^:+-]+?)(?:\s*(FS|SS|FF|SF))?(?:\s*([+-]\d+(?:[.,]\d+)?\s*(?:min|h|d|w)?))?$/i.exec(tok);
      const predKey = (m?.[1] ?? tok).trim().toLowerCase();
      const predId = codeToId.get(predKey);
      if (!predId) return { ok: false, error: `Fila ${r.rowNum}: no se encuentra la predecesora «${tok}».` };
      const type = ((m?.[2]?.toUpperCase()) ?? r.depType) as DependencyType;
      let lag = 0;
      if (m?.[3]) {
        try { lag = readDuration(m[3], r.basis, plan, 'min'); }
        catch { return { ok: false, error: `Fila ${r.rowNum}: desfase inválido en «${tok}».` }; }
      }
      newDeps.push({ id: makeId(), predecessorId: predId, successorId: succId, type, lag, basis: r.basis });
    }
  }

  const warnings: string[] = [];
  let baseTasks = plan.tasks;
  if (options.parentId) {
    const parent = baseTasks.find((t) => t.id === options.parentId);
    if (!parent) return { ok: false, error: 'La tarea superior indicada no existe.' };
    if (plan.dependencies.some((d) => d.predecessorId === parent.id || d.successorId === parent.id)) {
      return { ok: false, error: `«${parent.title}» tiene dependencias y no puede convertirse en resumen.` };
    }
    if (parent.manual || parent.assignments.length || parent.constraint.kind !== 'ASAP' ||
      parent.deadline !== null || parent.leveledStart !== undefined || parent.work !== null || parent.calendarId !== null) {
      baseTasks = baseTasks.map((t) => (t.id === parent.id ? cleanSummaryFields(t) : t));
      warnings.push(`«${parent.title}» pasó a tarea resumen y se limpiaron sus atributos de hoja.`);
    }
  }

  return finalize(
    { ...plan, tasks: [...baseTasks, ...newTasks], dependencies: [...plan.dependencies, ...newDeps] },
    `Pegar ${newTasks.length} fila(s)`,
    newTasks.map((t) => t.id),
    warnings,
    newTasks[0]!.id,
  );
}
