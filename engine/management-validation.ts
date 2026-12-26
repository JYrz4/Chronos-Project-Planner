import { seriesIndex } from './recurrence-model.js';
import { canonicalJson, isCurrency } from './management-economics.js';
import { COST_TYPES, EXECUTION_STATES, MAX_MINOR, type Management } from './management-types.js';
import { HORIZON_MINUTES, MAX_INSTANT, MIN_INSTANT, type ProfessionalPlan } from './professional-types.js';
import { validateProfessionalPlan } from './professional-validation.js';
import { isDeepFrozen } from './validation.js';

type Data = Record<string, unknown>;
const object = (input: unknown): input is Data => typeof input === 'object' && input !== null && !Array.isArray(input);
const integer = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
const text = (value: unknown, max: number, required = false): value is string =>
  typeof value === 'string' && value.length <= max && (!required || Boolean(value.trim()));
const id = (value: unknown): value is string => text(value, 100, true) && !['__proto__', 'constructor', 'prototype'].includes(value);
const time = (value: unknown): value is number => integer(value, MIN_INSTANT, MAX_INSTANT);
const option = (value: unknown, allowed: readonly string[]) => typeof value === 'string' && allowed.includes(value);
const optional = (value: unknown, rule: (item: unknown) => boolean) => value === null || rule(value);
const money = (value: unknown) => integer(value, 0, MAX_MINOR);
const amount = (value: unknown) => integer(value, -MAX_MINOR, MAX_MINOR);
const derived = (value: unknown) => integer(value, -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
const duration = (value: unknown) => integer(value, 0, HORIZON_MINUTES);
const work = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1e9;
const list = (value: unknown, max: number): value is unknown[] => Array.isArray(value) && value.length <= max;
const source = (value: unknown) => text(value, 2000);
const timestamp = (value: unknown): value is string => typeof value === 'string' &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString() === value;
const dates = (item: Data) => time(item.start) && time(item.end) && item.start <= item.end;
const ids = (value: unknown) => list(value, 5000) && value.every(id) && new Set(value).size === value.length;

function collection(value: unknown, max: number, key: (item: Data) => unknown, check: (item: Data) => boolean): value is Data[] {
  if (!list(value, max)) return false;
  const keys = new Set<unknown>();
  for (const item of value) {
    if (!object(item) || !check(item)) return false;
    const identity = key(item);
    if (keys.has(identity)) return false;
    keys.add(identity);
  }
  return true;
}
const named = (value: unknown, max: number, check: (item: Data) => boolean): value is Data[] =>
  collection(value, max, (item) => item.id, (item) => id(item.id) && check(item));
const budgets = (value: unknown) => collection(value, 5000, (item) => item.taskId,
  (item) => id(item.taskId) && optional(item.total, money) && optional(item.fixed, money) && source(item.source));
const rates = (value: unknown) => collection(value, 5000, (item) => JSON.stringify([item.resourceId, item.from]),
  (item) => id(item.resourceId) && time(item.from) && money(item.amount) && source(item.source));

const IMMUTABLE_BASELINES = new WeakSet<object>();

function validateBaselineBody(value: Data, _currency: string): boolean {
  const historical = validateProfessionalPlan(value.plan);
  if ('error' in historical) return false;
  const parents = new Set(historical.plan.tasks.map(({ parentId }) => parentId));
  const leaves = new Set(historical.plan.tasks.filter(({ id: key }) => !parents.has(key)).map(({ id: key }) => key));
  return collection(value.entries, 5000, (item) => item.taskId, (item) => {
    if (!id(item.taskId) || !leaves.has(item.taskId) || !dates(item) || !optional(item.budget, derived) ||
        !optional(item.plannedCost, derived) || !optional(item.work, work) || !optional(item.working, duration) ||
        !list(item.segments, 10000)) return false;
    let previous = item.start as number;
    for (const segment of item.segments) {
      if (!object(segment) || !time(segment.start) || !time(segment.end) || segment.start < previous ||
          segment.end <= segment.start || segment.end > (item.end as number)) return false;
      previous = segment.end;
    }
    return true;
  }) && value.entries.length === leaves.size;
}

/**
 * Marks an EconomicBaseline as deeply frozen & client-validated so repeated 5,000-task
 * edits skip re-validating its frozen plan snapshot on the client.
 * Requires true deep immutability (`isDeepFrozen`) and accredits validity once before caching.
 * The server never calls this.
 */
export function registerImmutableBaseline(base: object, currency?: string): boolean {
  if (!isDeepFrozen(base)) return false;
  if (IMMUTABLE_BASELINES.has(base)) return true;
  const data = base as Data;
  const cur = currency ?? (typeof data.currency === 'string' ? data.currency : '');
  if (!text(data.name, 200, true) || !timestamp(data.capturedAt) || !cur || data.currency !== cur || !budgets(data.budgets) || !rates(data.rates)) {
    return false;
  }
  if (!validateBaselineBody(data, cur)) return false;
  IMMUTABLE_BASELINES.add(base);
  return true;
}

function baseline(value: Data, currency: string): boolean {
  if (!text(value.name, 200, true) || !timestamp(value.capturedAt) || value.currency !== currency || !budgets(value.budgets) || !rates(value.rates)) return false;
  if (isDeepFrozen(value) && IMMUTABLE_BASELINES.has(value)) return true;
  const ok = validateBaselineBody(value, currency);
  if (ok && isDeepFrozen(value)) IMMUTABLE_BASELINES.add(value);
  return ok;
}

export function validateManagement(value: unknown): { management: Management } | { error: string } {
  const invalid = (field: string) => ({ error: `Gestión del proyecto · revise ${field}.` });
  if (!object(value) || value.version !== 1 || !isCurrency(value.currency) || !time(value.statusAt)) return invalid('versión, moneda o fecha de estado');
  const currency = value.currency;
  const portfolio = value.portfolio;
  if (!object(portfolio) || !text(portfolio.program, 200) || !text(portfolio.group, 200) ||
      !integer(portfolio.priority, 0, 100) || !optional(portfolio.deadline, time)) return invalid('cartera');
  if (!budgets(value.budgets) || !rates(value.rates)) return invalid('presupuestos o tarifas');
  if (!named(value.commitments, 5000, (item) => id(item.taskId) && time(item.at) && money(item.amount) && text(item.description, 1000, true))) {
    return invalid('compromisos');
  }
  const commitments = new Map(value.commitments.map((item) => [item.id, item]));
  const seen = new Map<string, Data>();
  const replacements = new Set<string>();
  if (!list(value.execution, 30_000)) return invalid('registros de ejecución');
  for (const entry of value.execution) {
    if (!object(entry) || !id(entry.id) || seen.has(entry.id) || !id(entry.taskId) ||
        !time(entry.at) || !timestamp(entry.recordedAt) || !source(entry.source)) return invalid('identidad o fecha de ejecución');
    if (entry.replaces !== null) {
      const old = id(entry.replaces) ? seen.get(entry.replaces) : undefined;
      if (!old || old.kind !== entry.kind || old.taskId !== entry.taskId || replacements.has(entry.replaces as string)) return invalid('cadena de correcciones');
      replacements.add(entry.replaces as string);
    }
    switch (entry.kind) {
      case 'progress':
        if (!integer(entry.physical, 0, 10000) || !option(entry.state, EXECUTION_STATES) ||
            !optional(entry.actualStart, time) || !optional(entry.actualFinish, time) ||
            ((entry.state === 'done') !== (entry.physical === 10000)) ||
            (entry.actualStart !== null && (entry.actualStart as number) > entry.at) ||
            (entry.state === 'done' ? entry.actualFinish === null || entry.actualStart === null ||
              (entry.actualFinish as number) > entry.at || (entry.actualFinish as number) < (entry.actualStart as number) : entry.actualFinish !== null)) return invalid('avance y fechas reales');
        break;
      case 'work':
        if (!duration(entry.minutes) || !optional(entry.resourceId, id)) return invalid('horas registradas');
        break;
      case 'cost': {
        const commitment = commitments.get(entry.commitmentId);
        if (!amount(entry.amount) || !option(entry.costType, COST_TYPES) || !optional(entry.resourceId, id) ||
            (entry.amount < 0 && !entry.source.trim()) ||
            (entry.commitmentId !== null && (!commitment || commitment.taskId !== entry.taskId || (commitment.at as number) > entry.at))) return invalid('gastos, rectificaciones o compromisos');
        break;
      }
      case 'remaining':
        if (!optional(entry.work, work) || !optional(entry.duration, duration) || (entry.work === null && entry.duration === null)) return invalid('trabajo pendiente');
        break;
      default: return invalid('tipo de registro');
    }
    seen.set(entry.id, entry);
  }
  if (!named(value.baselines, 12, (item) => baseline(item, currency)) ||
      (value.activeBaselineId !== null && !value.baselines.some((item) => item.id === value.activeBaselineId))) return invalid('líneas base');
  const thresholds = value.riskThresholds;
  if (!object(thresholds) || !integer(thresholds.medium, 2, 24) || !integer(thresholds.high, thresholds.medium + 1, 25)) return invalid('umbrales de riesgo');
  if (!collection(value.details, 5000, (item) => item.taskId, (item) => id(item.taskId) && text(item.notes, 10000) &&
      named(item.checklist, 100, (check) => text(check.title, 500, true) && typeof check.done === 'boolean') &&
      named(item.deliverables, 100, (entry) => text(entry.title, 500, true) && text(entry.criteria, 4000) && typeof entry.accepted === 'boolean' &&
        (entry.source === undefined || source(entry.source))))) return invalid('entregables o listas');
  if (!named(value.risks, 5000, (item) => text(item.description, 2000, true) && text(item.category, 200) &&
      integer(item.probability, 1, 5) && integer(item.impact, 1, 5) && text(item.owner, 200) && text(item.prevention, 4000) &&
      text(item.contingency, 4000) && optional(item.reviewAt, time) && option(item.state, ['open', 'mitigated', 'closed']) && ids(item.taskIds) &&
      (item.source === undefined || source(item.source)))) return invalid('riesgos');
  if (!named(value.issues, 5000, (item) => text(item.description, 2000, true) && time(item.at) && text(item.owner, 200) &&
      integer(item.severity, 1, 5) && optional(item.delay, duration) && optional(item.cost, amount) && text(item.action, 4000) &&
      option(item.state, ['open', 'closed']) && ids(item.taskIds) && (item.source === undefined || source(item.source)))) return invalid('incidencias');
  if (!named(value.changes, 5000, (item) => text(item.before, 4000) && text(item.proposal, 4000, true) &&
      text(item.reason, 4000) && text(item.impact, 4000) && time(item.at) && option(item.decision, ['pending', 'approved', 'rejected']) &&
      ids(item.taskIds) && (item.issueId === undefined || id(item.issueId)) &&
      (item.decisionAt === undefined || timestamp(item.decisionAt)))) return invalid('solicitudes de cambio');
  const forecast = value.forecast;
  if (forecast !== null && (!object(forecast) || !time(forecast.asOf) || !time(forecast.finish) || !timestamp(forecast.approvedAt) ||
      !collection(forecast.entries, 5000, (item) => item.taskId, (item) => id(item.taskId) && dates(item)))) return invalid('previsión pendiente');
  const scenario = value.scenario;
  if (scenario !== null) {
    if (!object(scenario) || !time(scenario.clock) || !named(scenario.events, 5000, (item) => time(item.at) &&
        text(item.description, 2000, true) && id(item.target) &&
        option(item.kind, ['absence', 'delay', 'breakdown', 'cost', 'scope', 'deadline', 'dependency', 'resource', 'duration', 'completion']))) {
      return invalid('reloj o acontecimientos de simulación');
    }
    const origin = scenario.origin;
    if (origin !== null) {
      if (!object(origin) || !id(origin.projectId) || !id(origin.lineage) || !text(origin.name, 200, true) ||
          !integer(origin.revision, 1, Number.MAX_SAFE_INTEGER) || !optional(origin.baselineId, id)) return invalid('origen del escenario');
      const summary = origin.summary;
      if (!object(summary) || !time(summary.start) || !optional(summary.finish, time) || !isCurrency(summary.currency) || !text(summary.timeZone, 100, true) ||
          !optional(summary.estimated, derived) || !optional(summary.actual, derived) || !optional(summary.pendingWork, work) ||
          !optional(summary.excessMinutes, work) || !duration(summary.risks) || !duration(summary.issues) ||
          !collection(summary.milestones, 5000, (item) => item.taskId, (item) =>
            id(item.taskId) && text(item.name, 500, true) && time(item.at))) return invalid('referencia del escenario');
      try { new Intl.DateTimeFormat('es', { timeZone: summary.timeZone }); }
      catch { return invalid('zona del origen del escenario'); }
    }
  }
  return { management: value as unknown as Management };
}

/**
 * Reject newly orphaned references, without invalidating older projects
 * that already contain retired tasks in their historical snapshots.
 */
export function taskTransition(before: ProfessionalPlan, after: ProfessionalPlan, data?: Management): string | null {
  if (before.series || after.series) {
    const prior=seriesIndex(before), next=seriesIndex(after);
    const union=new Set([...prior.keys(),...next.keys()]);
    const was=new Set(before.tasks.map(t=>t.id)), now=new Set(after.tasks.map(t=>t.id));
    const links=new Set(before.dependencies.flatMap(e=>[e.predecessorId,e.successorId]));
    const historical=new Set(before.baseline?.entries.map(e=>e.taskId));
    for (const id of union) {
      const a=prior.get(id), b=next.get(id);
      if (a && b && (a.series.id!==b.series.id || a.slot?.nominal!==b.slot?.nominal ||
          a.series.zone!==b.series.zone) || was.has(id) && now.has(id) && (!a || !b))
        return 'No se puede reasignar una identidad de serie u ocurrencia.';
      if (a?.slot?.state==='active' && !now.has(id) && (links.has(id)||historical.has(id)))
        return 'La ocurrencia conserva enlaces o una línea base. Revisa sus referencias.';
    }
  }
  if (before.tasks.length === after.tasks.length && before.tasks.every((t, i) =>
    t.id === after.tasks[i]!.id && t.parentId === after.tasks[i]!.parentId)) return null;
  const remaining = new Set(after.tasks.map(t => t.id));
  const parents = new Set(after.tasks.map(t => t.parentId));
  const previousParents = new Set(before.tasks.map(t => t.parentId));
  const affected = before.tasks.filter(t => !remaining.has(t.id) || (parents.has(t.id) && !previousParents.has(t.id)));
  if (!affected.length) return null;

  const linked = new Set(after.baseline?.entries.map(e => e.taskId));
  if (data) {
    for (const rows of [data.budgets, data.execution, data.commitments, data.details, data.forecast?.entries ?? []]) {
      for (const row of rows) linked.add(row.taskId);
    }
    for (const base of data.baselines) for (const row of base.entries) linked.add(row.taskId);
    for (const rows of [data.risks, data.issues, data.changes]) {
      for (const row of rows) for (const id of row.taskIds) linked.add(id);
    }
    for (const event of data.scenario?.events ?? []) linked.add(event.target);
  }
  for (const task of affected) {
    if (linked.has(task.id)) {
      return `«${task.title}» tiene registros de gestión o línea base. Conserva la tarea y usa otra para reorganizar el plan.`;
    }
    if (remaining.has(task.id) && task.assignments.length) {
      return `«${task.title}» tiene recursos asignados. Retira las asignaciones antes de convertirla en resumen.`;
    }
  }
  return null;
}

/** Storage-only invariants for an update of the same identity and lineage. */
export function managementTransition(before: Management | undefined, after: Management | undefined, plan: ProfessionalPlan): string | null {
  if (!before) return null;
  if (!after) return 'El proyecto conserva sus registros de gestión.';
  if (before.currency !== after.currency) return 'La moneda se conserva al editar un proyecto con gestión. Cree una copia para otra moneda.';
  const samePrefix = (old: unknown[], next: unknown[]) =>
    old.length <= next.length && old.every((item, index) => canonicalJson(item) === canonicalJson(next[index]));
  if (!samePrefix(before.baselines, after.baselines) || !samePrefix(before.execution, after.execution) ||
      !samePrefix(before.commitments, after.commitments)) return 'Las líneas base y el historial de ejecución se conservan. Registre una corrección.';
  if (before.scenario && (!after.scenario || canonicalJson(before.scenario.origin) !== canonicalJson(after.scenario.origin) ||
      !samePrefix(before.scenario.events, after.scenario.events))) return 'El escenario conserva su origen e historial.';
  const changes = new Map(after.changes.map((item) => [item.id, item]));
  if (before.changes.some((item) => item.issueId && canonicalJson(item) !== canonicalJson(changes.get(item.id)))) {
    return 'Las consecuencias aplicadas se conservan en el historial.';
  }
  const oldCount = before.execution.length;
  const currentTasks = new Set(plan.tasks.map((item) => item.id));
  if (after.execution.slice(oldCount).some((item) => !item.replaces && !currentTasks.has(item.taskId))) {
    return 'Los registros nuevos requieren una tarea presente en el proyecto.';
  }
  return null;
}
