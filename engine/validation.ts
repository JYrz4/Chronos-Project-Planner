import { isValidIsoDate, parseIsoDate } from './calendar.js';
import { topologicalSort } from './graph.js';
import { scheduleProject } from './scheduler.js';
import { validateProfessionalPlan } from './professional-validation.js';
import { validateManagement } from './management-validation.js';
import type {
  AcademicSubject,
  BaselineSnapshot,
  ChangeLogEntry,
  ChronosProject,
  DependencyEdge,
  HolidayDef,
  Phase,
  ResourceDef,
  TaskAssignment,
  TaskItem,
} from './types.js';

/**
 * One contract for creation, edits (PUT/POST), import, restore, backups and migration.
 * - An absent field (undefined) takes its documented default.
 * - A present but invalid value is an error naming the field: nothing is replaced or dropped.
 * - An explicitly empty value ("" or null where allowed) is kept as empty.
 */
export const LIMITS = {
  /** Every accepted project must also be saveable: the same byte limit applies to import, PUT and POST. */
  projectBytes: 8 * 1024 * 1024,
  tasks: 5000,
  dependencies: 25_000,
  resources: 500,
  assignments: 25_000,
  baselines: 100,
  phases: 500,
  subjects: 200,
  holidays: 5000,
  unavailableDates: 5000,
  tags: 50,
  changeLog: 500,
  durationDays: 1825,
  lagDays: 3650,
  /** Calendar days from the project start to its last date. 100 years keep every view computable. */
  horizonDays: 36_600,
  minDate: '1900-01-01',
  maxDate: '2399-12-31',
} as const;
/** Kept for compatibility: the per-project byte limit. */
export const MAX_IMPORT_BYTES = LIMITS.projectBytes;

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MIN_DAY = parseIsoDate(LIMITS.minDate);
const MAX_DAY = parseIsoDate(LIMITS.maxDate);

import type { ProfessionalPlan } from './professional-types.js';

const TRUSTED_PLANS = new WeakSet<ProfessionalPlan>();
const DEEP_FROZEN = new WeakSet<object>();

function deepFreeze(root: unknown): void {
  const seen = new WeakSet<object>();
  const frozenBatch: object[] = [];
  const stack: unknown[] = [root];
  while (stack.length) {
    const current = stack.pop();
    if (current === null || typeof current !== 'object') continue;
    if (DEEP_FROZEN.has(current) || seen.has(current)) continue;
    seen.add(current);
    // Freeze even if shallowly pre-frozen, and always descend into children because
    // Object.isFrozen(parent) does NOT guarantee nested objects are immutable.
    if (!Object.isFrozen(current)) Object.freeze(current);
    frozenBatch.push(current);
    if (Array.isArray(current)) {
      for (let i = 0; i < current.length; i++) stack.push(current[i]);
    } else {
      const record = current as Record<string, unknown>;
      for (const key in record) {
        if (Object.hasOwn(record, key)) stack.push(record[key]);
      }
    }
  }
  for (let i = 0; i < frozenBatch.length; i++) DEEP_FROZEN.add(frozenBatch[i]!);
}

/**
 * Marks a freshly validated ProfessionalPlan for single-use reuse on the client inside
 * validateProjectPayload(). Iteratively deep-freezes all nested structures (`cuts`, `gap`,
 * `constraint`, `assignments`, `series`, `baseline`, `calendars`, `resources`, etc.), skipping
 * already-frozen subtrees in O(1). The server never calls or passes trustedPlan and always runs
 * full validation.
 */
export function isDeepFrozen(value: unknown): boolean {
  return value !== null && typeof value === 'object' && DEEP_FROZEN.has(value);
}

export function deepFreezeValue<T>(value: T): T {
  deepFreeze(value);
  return value;
}

export function registerTrustedPlan(plan: ProfessionalPlan): ProfessionalPlan {
  deepFreeze(plan);
  TRUSTED_PLANS.add(plan);
  return plan;
}

function hasDangerousKeys(obj: unknown, depth = 0, skipRef?: unknown): boolean {
  if (obj === null || typeof obj !== 'object') return false;
  if (skipRef !== undefined && obj === skipRef) return false;
  if (depth > 25) return true;
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) {
      if (hasDangerousKeys(obj[i], depth + 1, skipRef)) return true;
    }
    return false;
  }
  const record = obj as Record<string, unknown>;
  const keys = Object.keys(record);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    if (DANGEROUS_KEYS.has(key)) return true;
    if (hasDangerousKeys(record[key], depth + 1, skipRef)) return true;
  }
  return false;
}

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function isNum(val: unknown): val is number {
  return typeof val === 'number' && Number.isFinite(val);
}

export function isDateInRange(value: string): boolean {
  // Exact YYYY-MM-DD: dates are compared as strings, so " 2026-11-30" must not be accepted.
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !isValidIsoDate(value)) return false;
  const day = parseIsoDate(value);
  return day >= MIN_DAY && day <= MAX_DAY;
}

/** Collects field errors and reads values without ever substituting a present value. */
class Reader {
  readonly errors: string[] = [];
  error(message: string): void {
    if (this.errors.length < 200) this.errors.push(message);
  }
  /** Required non-empty string. */
  id(label: string, value: unknown, max = 100): string | null {
    if (typeof value !== 'string' || !value.trim() || value.length > max || DANGEROUS_KEYS.has(value)) {
      this.error(`${label}: identificador obligatorio de hasta ${max} caracteres.`);
      return null;
    }
    return value;
  }
  text(label: string, value: unknown, max: number, fallback: string, required = false): string {
    if (value === undefined) {
      if (required) this.error(`${label}: campo obligatorio.`);
      return fallback;
    }
    if (typeof value !== 'string') { this.error(`${label}: debe ser texto.`); return fallback; }
    if (value.length > max) { this.error(`${label}: supera ${max} caracteres (${value.length}).`); return value; }
    if (required && !value.trim()) this.error(`${label}: no puede estar vacío.`);
    return value;
  }
  choice<T extends string>(label: string, value: unknown, allowed: readonly T[], fallback: T): T {
    if (value === undefined) return fallback;
    if (typeof value === 'string' && (allowed as readonly string[]).includes(value)) return value as T;
    this.error(`${label}: valor no admitido "${String(value)}".`);
    return fallback;
  }
  number(label: string, value: unknown, fallback: number, min: number, max: number, integer = false): number {
    if (value === undefined) return fallback;
    if (!isNum(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
      this.error(`${label}: debe ser ${integer ? 'un entero' : 'un número'} entre ${min} y ${max} (recibido ${JSON.stringify(value)}).`);
      return fallback;
    }
    return value;
  }
  /** Optional date: absent, null and "" mean no date. */
  date(label: string, value: unknown): string | null {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'string' || !isDateInRange(value)) {
      this.error(`${label}: fecha no válida o fuera de ${LIMITS.minDate}…${LIMITS.maxDate} (${String(value).slice(0, 40)}).`);
      return null;
    }
    return value;
  }
  list(label: string, value: unknown, max: number): unknown[] {
    if (value === undefined) return [];
    if (!Array.isArray(value)) { this.error(`${label}: debe ser una lista.`); return []; }
    if (value.length > max) this.error(`${label}: supera el máximo de ${max} elementos (${value.length}).`);
    return value;
  }
}

const STATUSES = ['not-started', 'in-progress', 'completed', 'blocked'] as const;
const PRIORITIES = ['low', 'medium', 'high', 'critical'] as const;
const ACADEMIC = ['general', 'exam', 'practice', 'delivery', 'study', 'group-session'] as const;
const KANBAN = ['backlog', 'todo', 'in-progress', 'review', 'done'] as const;
const RACI = ['R', 'A', 'C', 'I'] as const;
const DEP_TYPES = ['FS', 'SS', 'FF', 'SF'] as const;

export function validateProjectPayload(
  raw: unknown,
  options?: { trustedPlan?: ProfessionalPlan },
): { ok: true; project: ChronosProject } | { ok: false; errors: string[] } {
  if (typeof raw === 'string') {
    if (raw.length > LIMITS.projectBytes) {
      return { ok: false, errors: [`El archivo supera el tamaño máximo de ${LIMITS.projectBytes / 1024 / 1024} MiB por proyecto.`] };
    }
    try {
      raw = JSON.parse(raw) as unknown;
    } catch {
      return { ok: false, errors: ['El texto no es JSON sintácticamente válido.'] };
    }
  }

  const candidateTrusted = options?.trustedPlan;
  const trustedPlan = candidateTrusted && TRUSTED_PLANS.has(candidateTrusted) ? candidateTrusted : undefined;
  if (trustedPlan) TRUSTED_PLANS.delete(trustedPlan);
  if (hasDangerousKeys(raw, 0, trustedPlan)) {
    return { ok: false, errors: ['Se detectaron claves prohibidas o un anidamiento excesivo en el JSON.'] };
  }

  let candidate: unknown = raw;
  if (isRecord(raw) && 'schema' in raw && 'project' in raw) {
    if (raw.schema !== 'chronos-project/v1') {
      return {
        ok: false,
        errors: [`Esquema no compatible: "${String(raw.schema)}". Se esperaba "chronos-project/v1".`],
      };
    }
    candidate = raw.project;
  }

  if (!isRecord(candidate)) {
    return { ok: false, errors: ['El proyecto debe ser un objeto JSON válido.'] };
  }
  const r = new Reader();
  const c = candidate;
  if (c.modelVersion !== undefined && c.modelVersion !== 2 && c.modelVersion !== 3 && c.modelVersion !== 4) r.error('Proyecto: versión de modelo no compatible.');
  const minuteModel = c.modelVersion === 3 || c.modelVersion === 4;
  if (minuteModel !== (c.professionalPlan !== undefined)) r.error('Proyecto: este modelo requiere un plan profesional.');
  if ((c.modelVersion === 4) !== (c.management !== undefined)) r.error('Proyecto: el modelo 4 requiere datos de gestión.');
  const professional = minuteModel
    ? (trustedPlan && c.professionalPlan === trustedPlan ? { plan: trustedPlan } : validateProfessionalPlan(c.professionalPlan))
    : undefined;
  const management = c.modelVersion === 4 ? validateManagement(c.management) : undefined;
  if (professional && 'error' in professional) r.error(professional.error);
  if (management && 'error' in management) r.error(management.error);
  if (management && 'management' in management && management.management.scenario && c.category !== 'simulation') {
    r.error('El escenario requiere la categoría Simulación.');
  }

  const projectId = r.id('Proyecto: id', c.id);
  const name = r.text('Proyecto: nombre', c.name, 200, '', true);
  let startDate = '';
  if (typeof c.startDate !== 'string' || !isDateInRange(c.startDate)) {
    r.error(`Proyecto: fecha de inicio no válida o fuera de ${LIMITS.minDate}…${LIMITS.maxDate} (${String(c.startDate).slice(0, 40)}).`);
  } else startDate = c.startDate;

  // Calendar
  let calendar: ChronosProject['calendar'] = { dayMode: 'working', workingDays: [1, 2, 3, 4, 5], holidays: [], hoursPerDay: 8 };
  if (c.calendar !== undefined) {
    if (!isRecord(c.calendar)) r.error('Calendario: debe ser un objeto.');
    else {
      const cal = c.calendar;
      const dayMode = r.choice('Calendario: modo', cal.dayMode, ['working', 'calendar'] as const, 'working');
      let workingDays = [1, 2, 3, 4, 5];
      if (dayMode === 'calendar') workingDays = [0, 1, 2, 3, 4, 5, 6];
      else if (cal.workingDays !== undefined) {
        const list = r.list('Calendario: días hábiles', cal.workingDays, 7);
        if (!list.every((d) => isNum(d) && Number.isInteger(d) && d >= 0 && d <= 6) || new Set(list).size !== list.length) {
          r.error('Calendario: los días hábiles deben ser enteros distintos entre 0 (domingo) y 6 (sábado).');
        } else if (list.length === 0) {
          r.error('Calendario: el calendario laborable necesita al menos un día hábil.');
        } else workingDays = list as number[];
      }
      const holidays: HolidayDef[] = [];
      r.list('Calendario: festivos', cal.holidays, LIMITS.holidays).forEach((h, index) => {
        if (!isRecord(h)) { r.error(`Festivo #${index + 1}: debe ser un objeto.`); return; }
        const date = r.date(`Festivo #${index + 1}: fecha`, h.date);
        if (!date) { if (h.date === undefined || h.date === '' || h.date === null) r.error(`Festivo #${index + 1}: falta la fecha.`); return; }
        holidays.push({ date, name: r.text(`Festivo #${index + 1}: nombre`, h.name, 120, '') });
      });
      const hoursPerDay = r.number('Calendario: horas por día', cal.hoursPerDay, 8, 0.25, 24);
      calendar = { dayMode, workingDays, holidays, hoursPerDay };
    }
  }

  const phases: Phase[] = [];
  r.list('Fases', c.phases, LIMITS.phases).forEach((p, index) => {
    if (!isRecord(p)) { r.error(`Fase #${index + 1}: debe ser un objeto.`); return; }
    const id = r.id(`Fase #${index + 1}: id`, p.id);
    const phaseName = r.text(`Fase #${index + 1}: nombre`, p.name, 200, '', true);
    if (id) phases.push({ id, name: phaseName, order: r.number(`Fase #${index + 1}: orden`, p.order, index + 1, -1e9, 1e9),
      colorTag: r.text(`Fase #${index + 1}: color`, p.colorTag, 32, '#162436') });
  });
  if (c.phases === undefined || (Array.isArray(c.phases) && c.phases.length === 0)) {
    phases.push({ id: 'ph-1', name: 'Planificación general', order: 1, colorTag: '#162436' });
  }
  const phaseIds = new Set(phases.map((phase) => phase.id));
  if (phaseIds.size !== phases.length) r.error('Fases: los identificadores deben ser únicos.');

  const subjects: AcademicSubject[] = [];
  r.list('Asignaturas', c.subjects, LIMITS.subjects).forEach((s, index) => {
    const label = `Asignatura #${index + 1}`;
    if (!isRecord(s)) { r.error(`${label}: debe ser un objeto.`); return; }
    const id = r.id(`${label}: id`, s.id);
    const subjectName = r.text(`${label}: nombre`, s.name, 200, '', true);
    if (id) subjects.push({
      id, name: subjectName,
      code: r.text(`${label}: código`, s.code, 30, 'ASIG'),
      credits: r.number(`${label}: créditos`, s.credits, 6, 0, 1000),
      term: r.text(`${label}: periodo`, s.term, 60, 'Curso actual'),
      colorTag: r.text(`${label}: color`, s.colorTag, 32, '#B86A35'),
      tutorName: r.text(`${label}: tutor`, s.tutorName, 120, ''),
    });
  });
  if (new Set(subjects.map((s) => s.id)).size !== subjects.length) r.error('Asignaturas: los identificadores deben ser únicos.');

  const tasks: TaskItem[] = [];
  if (!Array.isArray(c.tasks)) r.error('Las tareas del proyecto deben estar en una lista.');
  else if (c.tasks.length > LIMITS.tasks) r.error(`El proyecto supera el máximo de ${LIMITS.tasks} tareas (${c.tasks.length}).`);
  else {
    c.tasks.forEach((t, i) => {
      if (!isRecord(t)) { r.error(`Tarea #${i + 1}: debe ser un objeto.`); return; }
      const id = r.id(`Tarea #${i + 1}: id`, t.id);
      const title = r.text(`Tarea #${i + 1}: título`, t.title, 200, '', true);
      const label = `Tarea "${String(t.title ?? t.id ?? i + 1).slice(0, 60)}"`;
      const isMilestone = t.isMilestone === undefined ? false : t.isMilestone;
      if (typeof isMilestone !== 'boolean') r.error(`${label}: isMilestone debe ser verdadero o falso.`);
      const durationDays = r.number(`${label}: duración`, t.durationDays, isMilestone ? 0 : 1, 0, LIMITS.durationDays, true);
      if (isMilestone === true && durationDays !== 0) r.error(`${label}: un hito tiene duración 0 (recibido ${durationDays}).`);
      if (isMilestone === false && durationDays === 0) r.error(`${label}: una tarea que no es hito dura al menos 1 día.`);
      let pert: TaskItem['pert'] = null;
      if (t.pert !== undefined && t.pert !== null) {
        const e = isRecord(t.pert) ? t.pert : {};
        const o = e.optimisticDays, m = e.likelyDays, p = e.pessimisticDays;
        if (!isNum(o) || !isNum(m) || !isNum(p) || o <= 0 || o > m || m > p || p > LIMITS.durationDays) {
          r.error(`${label}: estimación PERT inválida (debe cumplir 0 < O ≤ M ≤ P ≤ ${LIMITS.durationDays}).`);
        } else pert = { optimisticDays: o, likelyDays: m, pessimisticDays: p };
      }
      let parentId: string | null = null;
      if (t.parentId !== undefined && t.parentId !== null && t.parentId !== '') parentId = r.id(`${label}: tarea padre`, t.parentId);
      let subjectId: string | null = null;
      if (t.subjectId !== undefined && t.subjectId !== null && t.subjectId !== '') subjectId = r.id(`${label}: asignatura`, t.subjectId);
      const tags: string[] = [];
      r.list(`${label}: etiquetas`, t.tags, LIMITS.tags).forEach((tag) => {
        if (typeof tag !== 'string' || !tag.trim() || tag.length > 40) r.error(`${label}: cada etiqueta debe tener entre 1 y 40 caracteres.`);
        else tags.push(tag);
      });
      if (!id) return;
      tasks.push({
        id,
        code: t.code === undefined ? `T-${i + 1}` : r.text(`${label}: código`, t.code, 40, '', true),
        title,
        phaseId: t.phaseId === undefined ? phases[0]?.id ?? 'ph-1' : r.text(`${label}: fase`, t.phaseId, 100, ''),
        parentId,
        durationDays,
        effortHours: r.number(`${label}: esfuerzo`, t.effortHours, isMilestone ? 0 : durationDays * calendar.hoursPerDay, 0, 1_000_000),
        progress: r.number(`${label}: progreso`, t.progress, 0, 0, 100),
        status: r.choice(`${label}: estado`, t.status, STATUSES, 'not-started'),
        priority: r.choice(`${label}: prioridad`, t.priority, PRIORITIES, 'medium'),
        isMilestone: isMilestone === true,
        constraintStartDate: r.date(`${label}: inicio mínimo`, t.constraintStartDate),
        deadlineDate: r.date(`${label}: fecha límite`, t.deadlineDate),
        ownerName: r.text(`${label}: responsable`, t.ownerName, 120, ''),
        tags,
        notes: r.text(`${label}: notas`, t.notes, 10_000, ''),
        order: r.number(`${label}: orden`, t.order, i + 1, -1e9, 1e9),
        pert,
        academicType: r.choice(`${label}: tipo académico`, t.academicType, ACADEMIC, 'general'),
        subjectId,
        kanbanColumn: r.choice(`${label}: columna Kanban`, t.kanbanColumn, KANBAN, 'todo'),
        responsibilityRole: r.choice(`${label}: rol RACI`, t.responsibilityRole, RACI, 'R'),
      });
    });
  }

  const taskIdSet = new Set(tasks.map((t) => t.id));
  if (taskIdSet.size !== tasks.length) r.error('Los identificadores de tarea deben ser únicos.');
  const hierarchy: DependencyEdge[] = [];
  for (const task of tasks) {
    if (task.parentId) {
      if (!taskIdSet.has(task.parentId)) r.error(`La tarea "${task.title}" referencia una tarea padre inexistente.`);
      else if (task.parentId === task.id) r.error(`La tarea "${task.title}" no puede ser su propia tarea padre.`);
      else hierarchy.push({ id: task.id, predecessorId: task.parentId, successorId: task.id, type: 'FS', lagDays: 0 });
    }
    if (!phaseIds.has(task.phaseId)) r.error(`La tarea "${task.title}" ${task.phaseId ? 'referencia una fase inexistente' : 'no tiene fase'}.`);
  }
  if (topologicalSort([...taskIdSet], hierarchy).hasCycles) r.error('La jerarquía EDT contiene un ciclo.');

  const dependencies: DependencyEdge[] = [];
  r.list('Dependencias', c.dependencies, LIMITS.dependencies).forEach((d, i) => {
    const label = `Dependencia #${i + 1}`;
    if (!isRecord(d)) { r.error(`${label}: debe ser un objeto.`); return; }
    const pred = r.id(`${label}: predecesora`, d.predecessorId);
    const succ = r.id(`${label}: sucesora`, d.successorId);
    const type = r.choice(`${label}: tipo`, d.type === undefined ? 'FS' : d.type, DEP_TYPES, 'FS');
    const lagDays = r.number(`${label}: adelanto/retraso`, d.lagDays, 0, -LIMITS.lagDays, LIMITS.lagDays, true);
    const id = d.id === undefined ? `dep-${i + 1}` : r.id(`${label}: id`, d.id);
    if (!pred || !succ || !id) return;
    if (!taskIdSet.has(pred) || !taskIdSet.has(succ)) { r.error(`${label}: referencia una tarea inexistente.`); return; }
    if (pred === succ) { r.error(`${label}: una tarea no puede depender de sí misma.`); return; }
    dependencies.push({ id, predecessorId: pred, successorId: succ, type, lagDays });
  });
  if (new Set(dependencies.map((edge) => edge.id)).size !== dependencies.length) r.error('Hay identificadores de dependencia duplicados.');
  if (topologicalSort(tasks.map((t) => t.id), dependencies).hasCycles) {
    r.error('El proyecto contiene dependencias cíclicas.');
  }

  const resources: ResourceDef[] = [];
  r.list('Recursos', c.resources, LIMITS.resources).forEach((res, index) => {
    const label = `Recurso #${index + 1}`;
    if (!isRecord(res)) { r.error(`${label}: debe ser un objeto.`); return; }
    const id = r.id(`${label}: id`, res.id);
    const resourceName = r.text(`${label}: nombre`, res.name, 120, '', true);
    const unavailableDates: string[] = [];
    r.list(`${label}: indisponibilidades`, res.unavailableDates, LIMITS.unavailableDates).forEach((date) => {
      const value = r.date(`${label}: indisponibilidad`, date);
      if (value) unavailableDates.push(value);
      else r.error(`${label}: indisponibilidad sin fecha.`);
    });
    let userHourlyCost: number | null = null;
    if (res.userHourlyCost !== undefined && res.userHourlyCost !== null) userHourlyCost = r.number(`${label}: coste por hora`, res.userHourlyCost, 0, 0, 1e7);
    if (id) resources.push({
      id, name: resourceName,
      role: r.text(`${label}: rol`, res.role, 120, ''),
      kind: r.choice(`${label}: tipo`, res.kind, ['human', 'material'] as const, 'human'),
      dailyCapacityHours: r.number(`${label}: capacidad diaria`, res.dailyCapacityHours, 8, 0, 24),
      unavailableDates,
      userHourlyCost,
      colorTag: r.text(`${label}: color`, res.colorTag, 32, '#B86A35'),
    });
  });
  const resIdSet = new Set(resources.map((res) => res.id));
  if (resIdSet.size !== resources.length) r.error('Los recursos deben tener identificadores únicos.');

  const assignments: TaskAssignment[] = [];
  r.list('Asignaciones', c.assignments, LIMITS.assignments).forEach((a, index) => {
    const label = `Asignación #${index + 1}`;
    if (!isRecord(a)) { r.error(`${label}: debe ser un objeto.`); return; }
    const taskId = r.id(`${label}: tarea`, a.taskId);
    const resourceId = r.id(`${label}: recurso`, a.resourceId);
    const id = a.id === undefined ? `asg-${index + 1}` : r.id(`${label}: id`, a.id);
    const allocationPct = r.number(`${label}: dedicación %`, a.allocationPct, 100, 0, 300);
    if (!taskId || !resourceId || !id) return;
    if (!taskIdSet.has(taskId) || !resIdSet.has(resourceId)) { r.error(`${label}: referencia una tarea o recurso inexistente.`); return; }
    assignments.push({ id, taskId, resourceId, allocationPct });
  });
  if (new Set(assignments.map((entry) => entry.id)).size !== assignments.length) r.error('Hay identificadores de asignación duplicados.');

  const baselines: BaselineSnapshot[] = [];
  r.list('Líneas base', c.baselines, LIMITS.baselines).forEach((b, index) => {
    const label = `Línea base #${index + 1}`;
    if (!isRecord(b)) { r.error(`${label}: debe ser un objeto.`); return; }
    const id = r.id(`${label}: id`, b.id);
    const baselineName = r.text(`${label}: nombre`, b.name, 200, '', true);
    const createdAt = r.text(`${label}: fecha de creación`, b.createdAt, 60, '', true);
    const entries = r.list(`${label}: entradas`, b.entries, LIMITS.tasks);
    const valid = entries.every((entry) => isRecord(entry) && typeof entry.taskId === 'string' && entry.taskId.length > 0 &&
      entry.taskId.length <= 100 && typeof entry.startDate === 'string' && isDateInRange(entry.startDate) &&
      typeof entry.endDate === 'string' && isDateInRange(entry.endDate) && isNum(entry.durationDays) && entry.durationDays >= 0 &&
      isNum(entry.progress) && entry.progress >= 0 && entry.progress <= 100);
    if (!valid) r.error(`${label}: contiene entradas no válidas.`);
    if (id && valid) baselines.push({ id, name: baselineName, createdAt, entries: entries.map((entry) => {
      const e = entry as Record<string, unknown>;
      return { taskId: String(e.taskId), startDate: String(e.startDate), endDate: String(e.endDate),
        durationDays: Number(e.durationDays), progress: Number(e.progress) };
    }) });
  });
  if (new Set(baselines.map((b) => b.id)).size !== baselines.length) r.error('Hay identificadores de línea base duplicados.');
  let activeBaselineId: string | null = baselines[0]?.id ?? null;
  if (c.activeBaselineId !== undefined) {
    activeBaselineId = c.activeBaselineId === null || c.activeBaselineId === '' ? null : r.id('Línea base activa', c.activeBaselineId);
    if (activeBaselineId && !baselines.some((b) => b.id === activeBaselineId)) r.error('La línea base activa no existe en el proyecto.');
  }

  const changeLog: ChangeLogEntry[] = [];
  r.list('Historial de cambios', c.changeLog, LIMITS.changeLog).forEach((entry, index) => {
    if (!isRecord(entry) || [entry.id, entry.timestamp, entry.action].some((v) => typeof v !== 'string' || v.length > 200) ||
        typeof entry.summary !== 'string' || entry.summary.length > 2000) {
      r.error(`Historial de cambios #${index + 1}: entrada no válida.`);
      return;
    }
    changeLog.push({ id: entry.id as string, timestamp: entry.timestamp as string, action: entry.action as string, summary: entry.summary });
  });

  let revision: number | undefined;
  if (c.revision !== undefined && c.revision !== null) {
    if (!isNum(c.revision) || !Number.isSafeInteger(c.revision) || c.revision < 1) r.error('Revisión no válida.');
    else revision = c.revision;
  }
  let lineage: string | undefined;
  if (c.lineage !== undefined && c.lineage !== null) lineage = r.id('Linaje', c.lineage, 100) ?? undefined;
  const isDemo = c.isDemo === undefined ? false : c.isDemo;
  if (typeof isDemo !== 'boolean') r.error('isDemo debe ser verdadero o falso.');

  if (r.errors.length > 0 || !projectId) {
    return { ok: false, errors: r.errors.length ? r.errors : ['El proyecto no es válido.'] };
  }

  const now = new Date().toISOString();
  const project: ChronosProject = {
    id: projectId,
    ...(c.modelVersion === 2 ? { modelVersion: 2 as const } : {}),
    ...(professional && 'plan' in professional ? { modelVersion: c.modelVersion === 4 ? 4 as const : 3 as const, professionalPlan: professional.plan } : {}),
    ...(management && 'management' in management ? { management: management.management } : {}),
    ...(revision !== undefined ? { revision } : {}),
    ...(lineage !== undefined ? { lineage } : {}),
    name,
    code: c.code === undefined ? 'CHR-01' : r.text('Proyecto: código', c.code, 40, '', true),
    category: r.choice('Proyecto: categoría', c.category, ['professional', 'academic', 'quick-gantt', 'simulation'] as const, 'professional'),
    isDemo: isDemo === true,
    objective: r.text('Proyecto: objetivo', c.objective, 2000, ''),
    description: r.text('Proyecto: descripción', c.description, 10_000, ''),
    status: r.choice('Proyecto: estado', c.status, ['active', 'on-hold', 'completed', 'archived'] as const, 'active'),
    startDate,
    calendar,
    phases,
    subjects,
    tasks,
    dependencies,
    resources,
    assignments,
    baselines,
    activeBaselineId,
    changeLog,
    createdAt: c.createdAt === undefined ? now : r.text('Proyecto: creado', c.createdAt, 60, now),
    updatedAt: c.updatedAt === undefined ? now : r.text('Proyecto: actualizado', c.updatedAt, 60, now),
  };
  if (project.professionalPlan && (tasks.length || dependencies.length || resources.length || assignments.length || baselines.length)) {
    r.error('Proyecto: el plan por minutos requiere un único conjunto de tareas, recursos, dependencias y líneas base.');
  }
  const bound = checkProjectBounds(project);
  if (bound) r.error(bound);
  if (r.errors.length > 0) return { ok: false, errors: r.errors };
  return { ok: true, project };
}

/**
 * Size and horizon of the complete result: the schedule must be computable and end within the horizon,
 * and the stored JSON must fit the per-project limit. Returns an error message, or null.
 */
export function checkProjectBounds(project: ChronosProject, calculated?: ReturnType<typeof scheduleProject>): string | null {
  const bytes = new TextEncoder().encode(JSON.stringify(project)).length;
  if (bytes > LIMITS.projectBytes) {
    return `El proyecto ocupa ${(bytes / 1024 / 1024).toFixed(1)} MiB y supera el máximo de ${LIMITS.projectBytes / 1024 / 1024} MiB que se puede guardar.`;
  }
  if (project.professionalPlan) return null;
  try {
    const schedule = calculated ?? scheduleProject(project, { skipPert: true });
    const start = parseIsoDate(project.startDate);
    let last = parseIsoDate(schedule.projectEndDate);
    let first = start;
    for (const entry of Object.values(schedule.scheduledById)) {
      last = Math.max(last, parseIsoDate(entry.endDate));
      first = Math.min(first, parseIsoDate(entry.startDate));
    }
    for (const task of project.tasks) {
      if (task.deadlineDate) last = Math.max(last, parseIsoDate(task.deadlineDate));
    }
    if (last - first > LIMITS.horizonDays) {
      return `El cronograma abarca ${last - first} días naturales y supera el horizonte admitido de ${LIMITS.horizonDays}. Revise años, inicios mínimos, fechas límite y retrasos.`;
    }
  } catch (error) {
    return `El cronograma no se puede calcular: ${error instanceof Error ? error.message : 'error'}`;
  }
  return null;
}
