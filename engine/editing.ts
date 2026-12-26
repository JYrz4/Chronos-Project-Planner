import { scheduleProject } from './scheduler.js';
import { topologicalSort } from './graph.js';
import type {
  ChronosProject,
  DependencyType,
  KanbanColumnId,
  ResourceDef,
  TaskAssignment,
  TaskItem,
  TaskStatus,
} from './types.js';
import { checkProjectBounds, isDateInRange } from './validation.js';

/**
 * Editing rules shared by every view. Each function returns a new project (or an error) and never
 * invents data the user did not enter.
 */
export type EditResult = { ok: true; project: ChronosProject; note?: string } | { ok: false; error: string };

/** Next free "T-n" code: the highest existing number + 1, checked for existence (A-35). */
export function nextTaskCode(project: ChronosProject): string {
  const used = new Set(project.tasks.map((task) => task.code.trim().toLowerCase()));
  let n = project.tasks.reduce((max, task) => Math.max(max, Number(/^T-(\d+)$/i.exec(task.code.trim())?.[1] ?? 0)), 0) + 1;
  while (used.has(`t-${n}`)) n++;
  return `T-${n}`;
}

/** Status that corresponds to a progress value; "blocked" is kept while the task is not finished. */
export function statusForProgress(progress: number, current: TaskStatus): TaskStatus {
  if (progress >= 100) return 'completed';
  if (current === 'blocked') return 'blocked';
  return progress > 0 ? 'in-progress' : 'not-started';
}

/**
 * Applies a patch keeping progress, status and Kanban column coherent (A-28):
 * - progress is never invented: moving a card changes the column, not the progress;
 * - "done" and "completed" mean 100 %, so they require an explicit progress of 100;
 * - leaving "done" requires the new progress chosen by the user.
 */
export function reconcileTaskUpdate(task: TaskItem, patch: Partial<TaskItem>): { ok: true; task: TaskItem } | { ok: false; error: string; needs: 'progress-100' | 'progress-below-100' } {
  const next: TaskItem = { ...task, ...patch };
  if (patch.progress !== undefined && (!Number.isFinite(patch.progress) || patch.progress < 0 || patch.progress > 100)) {
    return { ok: false, error: 'El avance debe estar entre 0 y 100 %.', needs: 'progress-below-100' };
  }
  const wantsDone = patch.kanbanColumn === 'done' || patch.status === 'completed';
  if (wantsDone && next.progress < 100) {
    return { ok: false, needs: 'progress-100', error: 'Para completar la tarea confirme que su avance es 100 %.' };
  }
  const leavingDone = task.progress >= 100 && ((patch.kanbanColumn !== undefined && patch.kanbanColumn !== 'done') ||
    (patch.status !== undefined && patch.status !== 'completed'));
  if (leavingDone && patch.progress === undefined) {
    return { ok: false, needs: 'progress-below-100', error: 'Para reabrir la tarea indique su avance actual (menos de 100 %).' };
  }
  if (leavingDone && next.progress >= 100) {
    return { ok: false, needs: 'progress-below-100', error: 'Una tarea reabierta debe tener menos del 100 % de avance.' };
  }
  if (patch.status === undefined || (patch.status !== 'blocked' && patch.status !== 'completed')) {
    next.status = statusForProgress(next.progress, patch.status ?? task.status);
  }
  if (next.progress >= 100) next.kanbanColumn = 'done';
  else if (next.kanbanColumn === 'done') next.kanbanColumn = next.progress > 0 ? 'in-progress' : 'todo';
  if (next.isMilestone) next.durationDays = 0;
  return { ok: true, task: next };
}

export function kanbanMove(task: TaskItem, column: KanbanColumnId, progress?: number) {
  return reconcileTaskUpdate(task, { kanbanColumn: column, ...(progress !== undefined ? { progress } : {}) });
}

const isParent = (project: ChronosProject, id: string) => project.tasks.some((task) => task.parentId === id);

/** Rejects cycles, duplicates, self links, summaries and unknown tasks before touching the project (A-31). */
export function addDependency(project: ChronosProject, predecessorId: string, successorId: string, type: DependencyType, lagDays: number): EditResult {
  const pred = project.tasks.find((task) => task.id === predecessorId);
  const succ = project.tasks.find((task) => task.id === successorId);
  if (!pred || !succ) return { ok: false, error: 'La tarea seleccionada no existe.' };
  if (pred.id === succ.id) return { ok: false, error: 'Una tarea no puede depender de sí misma.' };
  if (isParent(project, pred.id) || isParent(project, succ.id)) {
    return { ok: false, error: 'Los vínculos se crean entre tareas hoja, no con tareas resumen.' };
  }
  if (!Number.isInteger(lagDays) || Math.abs(lagDays) > 3650) return { ok: false, error: 'El adelanto/retraso debe ser un entero entre -3650 y 3650.' };
  if (project.dependencies.some((edge) => edge.predecessorId === pred.id && edge.successorId === succ.id && edge.type === type)) {
    return { ok: false, error: 'Ese vínculo ya existe.' };
  }
  const dependencies = [...project.dependencies, { id: `dep-${globalThis.crypto.randomUUID()}`, predecessorId: pred.id, successorId: succ.id, type, lagDays }];
  if (topologicalSort(project.tasks.map((task) => task.id), dependencies).hasCycles) {
    return { ok: false, error: `El vínculo ${pred.code} → ${succ.code} cerraría un ciclo de dependencias.` };
  }
  const next = { ...structuredClone(project), dependencies };
  const bound = checkProjectBounds(next);
  return bound ? { ok: false, error: bound } : { ok: true, project: next };
}

/** What converting a leaf into a summary would change, for the confirmation dialog (A-34). */
export function summaryConversionImpact(project: ChronosProject, parentId: string) {
  const dependencies = project.dependencies.filter((edge) => edge.predecessorId === parentId || edge.successorId === parentId).length;
  const assignments = project.assignments.filter((entry) => entry.taskId === parentId).length;
  const parent = project.tasks.find((task) => task.id === parentId);
  return { becomesSummary: !!parent && !isParent(project, parentId), dependencies, assignments,
    constraint: parent?.constraintStartDate ?? null, duration: parent?.durationDays ?? 0 };
}

/**
 * Adds a subtask. When the parent was a leaf, its links, assignments and start constraint move to the new
 * child, so the plan keeps its logic instead of silently dropping them (A-34).
 */
export function addSubtask(project: ChronosProject, parentId: string | null, fields: Partial<TaskItem> & { title: string }): EditResult & { taskId?: string } {
  const next = structuredClone(project);
  const parent = parentId ? next.tasks.find((task) => task.id === parentId) : undefined;
  if (parentId && !parent) return { ok: false, error: 'La tarea padre no existe.' };
  if (parent?.isMilestone) return { ok: false, error: 'Un hito no puede tener subtareas.' };
  const id = `t-${globalThis.crypto.randomUUID()}`;
  const durationDays = fields.isMilestone ? 0 : Math.max(1, Math.round(fields.durationDays ?? 3));
  const child: TaskItem = {
    id, code: nextTaskCode(next), title: fields.title.trim() || 'Nueva tarea',
    phaseId: fields.phaseId ?? parent?.phaseId ?? next.phases[0]?.id ?? 'ph-1', parentId: parentId ?? null,
    durationDays, effortHours: fields.isMilestone ? 0 : durationDays * (next.calendar.hoursPerDay || 8), progress: 0,
    status: 'not-started', priority: 'medium', isMilestone: Boolean(fields.isMilestone),
    constraintStartDate: fields.constraintStartDate ?? null, deadlineDate: null, ownerName: fields.ownerName?.trim() ?? '',
    tags: [], notes: '', order: next.tasks.reduce((max, task) => Math.max(max, task.order), 0) + 1, pert: null,
    academicType: fields.academicType ?? 'general', subjectId: fields.subjectId ?? null,
    kanbanColumn: fields.kanbanColumn && fields.kanbanColumn !== 'done' ? fields.kanbanColumn : 'todo', responsibilityRole: 'R',
  };
  let note: string | undefined;
  if (parent && !isParent(next, parent.id)) {
    for (const edge of next.dependencies) {
      if (edge.predecessorId === parent.id) edge.predecessorId = id;
      if (edge.successorId === parent.id) edge.successorId = id;
    }
    for (const entry of next.assignments) if (entry.taskId === parent.id) entry.taskId = id;
    if (parent.constraintStartDate && !child.constraintStartDate) {
      child.constraintStartDate = parent.constraintStartDate;
      parent.constraintStartDate = null;
    }
    child.progress = parent.progress;
    child.status = parent.status;
    child.kanbanColumn = parent.kanbanColumn;
    note = `"${parent.title}" pasa a ser una tarea resumen: sus vínculos, asignaciones e inicio mínimo se trasladan a "${child.title}".`;
  }
  next.tasks.push(child);
  const bound = checkProjectBounds(next);
  if (bound) return { ok: false, error: bound };
  return { ok: true, project: next, note, taskId: id };
}

/**
 * Deletes tasks (and their descendants). A summary left without children keeps the duration it had as a
 * summary, so its old leaf duration does not reappear unexpectedly (A-34).
 */
export function removeTasks(project: ChronosProject, taskIds: string[]): EditResult {
  const next = structuredClone(project);
  const removed = new Set(taskIds);
  for (let changed = true; changed;) {
    changed = false;
    for (const task of next.tasks) if (task.parentId && removed.has(task.parentId) && !removed.has(task.id)) { removed.add(task.id); changed = true; }
  }
  let note: string | undefined;
  const before = scheduleProject(project);
  const orphans = next.tasks.filter((task) => !removed.has(task.id) && isParent(project, task.id) &&
    project.tasks.filter((child) => child.parentId === task.id).every((child) => removed.has(child.id)));
  for (const parent of orphans) {
    const rolled = before.scheduledById[parent.id];
    parent.durationDays = Math.max(1, rolled?.durationDays ?? parent.durationDays);
    parent.isMilestone = false;
    note = `"${parent.title}" vuelve a ser una tarea con la duración que tenía como resumen (${parent.durationDays} d).`;
  }
  next.tasks = next.tasks.filter((task) => !removed.has(task.id));
  next.dependencies = next.dependencies.filter((edge) => !removed.has(edge.predecessorId) && !removed.has(edge.successorId));
  next.assignments = next.assignments.filter((entry) => !removed.has(entry.taskId));
  return { ok: true, project: next, note };
}

// ---------------------------------------------------------------- resources (A-36)

export function upsertResource(project: ChronosProject, resource: ResourceDef): EditResult {
  if (!resource.name.trim() || resource.name.length > 120) return { ok: false, error: 'El recurso necesita un nombre de hasta 120 caracteres.' };
  if (!Number.isFinite(resource.dailyCapacityHours) || resource.dailyCapacityHours < 0 || resource.dailyCapacityHours > 24) {
    return { ok: false, error: 'La capacidad diaria debe estar entre 0 y 24 horas.' };
  }
  if (resource.userHourlyCost !== null && (!Number.isFinite(resource.userHourlyCost) || resource.userHourlyCost < 0)) {
    return { ok: false, error: 'El coste por hora debe ser un número no negativo, o quedar vacío.' };
  }
  if (resource.unavailableDates.some((date) => !isDateInRange(date))) return { ok: false, error: 'Hay una fecha de indisponibilidad no válida.' };
  const next = structuredClone(project);
  const unique = [...new Set(resource.unavailableDates)].sort();
  const index = next.resources.findIndex((entry) => entry.id === resource.id);
  if (index >= 0) next.resources[index] = { ...resource, unavailableDates: unique };
  else next.resources.push({ ...resource, unavailableDates: unique });
  return { ok: true, project: next };
}

export function removeResource(project: ChronosProject, resourceId: string): EditResult {
  if (!project.resources.some((entry) => entry.id === resourceId)) return { ok: false, error: 'El recurso no existe en este proyecto.' };
  const next = structuredClone(project);
  const assignments = next.assignments.filter((entry) => entry.resourceId === resourceId).length;
  next.resources = next.resources.filter((entry) => entry.id !== resourceId);
  next.assignments = next.assignments.filter((entry) => entry.resourceId !== resourceId);
  return { ok: true, project: next, note: assignments ? `Se retiraron también ${assignments} asignaciones.` : undefined };
}

export function assignResource(project: ChronosProject, taskId: string, resourceId: string, allocationPct: number): EditResult {
  const task = project.tasks.find((entry) => entry.id === taskId);
  if (!task) return { ok: false, error: 'Seleccione una tarea de este proyecto.' };
  if (!project.resources.some((entry) => entry.id === resourceId)) return { ok: false, error: 'Seleccione un recurso de este proyecto.' };
  if (isParent(project, taskId)) return { ok: false, error: 'Asigne recursos a las subtareas, no a la tarea resumen.' };
  if (task.isMilestone) return { ok: false, error: 'Un hito no tiene duración: no admite carga de recursos.' };
  if (!Number.isFinite(allocationPct) || allocationPct <= 0 || allocationPct > 300) return { ok: false, error: 'La dedicación debe estar entre 1 y 300 %.' };
  if (project.assignments.some((entry) => entry.taskId === taskId && entry.resourceId === resourceId)) {
    return { ok: false, error: 'Ese recurso ya está asignado a la tarea; edite su dedicación.' };
  }
  const next = structuredClone(project);
  const assignment: TaskAssignment = { id: `asg-${globalThis.crypto.randomUUID()}`, taskId, resourceId, allocationPct };
  next.assignments.push(assignment);
  return { ok: true, project: next };
}

export function updateAssignment(project: ChronosProject, assignmentId: string, allocationPct: number | null): EditResult {
  if (!project.assignments.some((entry) => entry.id === assignmentId)) return { ok: false, error: 'La asignación no existe.' };
  if (allocationPct !== null && (!Number.isFinite(allocationPct) || allocationPct <= 0 || allocationPct > 300)) {
    return { ok: false, error: 'La dedicación debe estar entre 1 y 300 %.' };
  }
  const next = structuredClone(project);
  next.assignments = allocationPct === null
    ? next.assignments.filter((entry) => entry.id !== assignmentId)
    : next.assignments.map((entry) => entry.id === assignmentId ? { ...entry, allocationPct } : entry);
  return { ok: true, project: next };
}

/** Local calendar date (the user's day), not the UTC date (A-49). */
export function localToday(now = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}
