// CHR-206-C C3: Independent global verifier for leveled multi-project plans.
//
// This module is deliberately separate from the global leveler (`pool-leveling.ts`):
// it never consumes leveler decisions or its predicted placements. It re-derives the joint
// schedule from canonical project payloads + shared pool records and checks every invariant:
// - internal and external dependencies (FS/SS/FF/SF with working/elapsed lag bases),
// - task constraints, manual dates, leveled bounds, task/project calendars and shared
//   resource calendars (pool clock, never the stale local copy),
// - effective duration/work/units for fixed-work/fixed-units/fixed-duration tasks,
// - cuts/pauses provenance and fragmentation limits, contour preservation,
// - protected projects/tasks, identities, recurrence identity and historical immutability,
// - local resource capacity and shared pool capacity (through the independent C2 analytics),
// - referential validity of resource links (no redirect, no reuse of stale capacity).
//
// The verifier never mutates its inputs and never claims optimality.

import { encodeRefKey, decodeRefKey, type ExternalDependencyRecord, type MultiProjectConflict } from './portfolio-types.js';
import { scheduleMultiProject, taskNodeKey, type MultiProjectInputProject } from './portfolio-scheduler.js';
import {
  computeSharedPoolAnalytics,
  type PoolAnalyticsProject,
  type PoolIncompatibleRef,
  type SharedPoolAnalyticsResult,
} from './pool-capacity.js';
import {
  analyticsLinksFor,
  buildEffectiveProjects,
  sharedWorkingWindows,
} from './pool-projection.js';
import {
  sharedResourceAsMinuteResource,
  type PoolResourceGroupRecord,
  type ResourceLinkRecord,
  type ResourcePoolRecord,
  type SharedResourceRecord,
} from './pool-types.js';
import { CalendarIndex, intersectIntervals, WorkAxis } from './professional-calendar.js';
import { CAPACITY_EPSILON } from './professional-capacity.js';
import { expandAssignmentDemandSegments } from './professional-contours.js';
import { seriesIndex } from './recurrence-model.js';
import type { MultiProjectScheduleResult, MultiProjectTaskTiming } from './portfolio-types.js';
import type { MinuteSchedule, MinuteTiming } from './professional-scheduler.js';
import {
  HORIZON_MINUTES,
  MAX_CUTS_PER_TASK,
  MAX_INSTANT,
  MIN_INSTANT,
  MINUTES_PER_DAY,
  planningFloor,
  planningOrigin,
  type Interval,
  type MinuteResource,
  type MinuteTask,
  type ProfessionalPlan,
  type TaskCut,
} from './professional-types.js';

export type GlobalVerificationStatus =
  | 'verified-feasible'
  | 'partial'
  | 'infeasible-under-policy'
  | 'no-solution-found'
  | 'budget-exhausted'
  | 'cancelled'
  | 'incompatible-refs'
  | 'technical-limit';

export type GlobalVerificationIssueCode =
  | 'schedule-cycle'
  | 'schedule-infeasible'
  | 'schedule-limit'
  | 'schedule-canceled'
  | 'dependency-violation'
  | 'constraint-violation'
  | 'calendar-violation'
  | 'quantity-mismatch'
  | 'pause-mismatch'
  | 'cut-invalid'
  | 'cut-unauthorized'
  | 'protected-changed'
  | 'identity-changed'
  | 'recurrence-changed'
  | 'historical-changed'
  | 'incompatible-refs'
  | 'link-invalid'
  | 'shared-overload'
  | 'local-overload'
  | 'shared-conflict'
  | 'unsupported-combination';

export interface GlobalVerificationIssue {
  code: GlobalVerificationIssueCode;
  severity: 'error' | 'warning';
  message: string;
  projectId?: string;
  taskKey?: string;
  resourceId?: string;
  linkId?: string;
}

export interface GlobalVerificationPolicy {
  protectedProjectIds?: readonly string[];
  /** Qualified task keys (encodeRefKey kind 'task'). */
  protectedTaskKeys?: readonly string[];
  protectManual?: boolean;
  protectHardConstraints?: boolean;
  /** Whether cuts NOT present in the baseline may be accepted (default true). */
  allowNewSplits?: boolean;
  /** Maximum new leveling cuts accepted per task (null/undefined => only MAX_CUTS_PER_TASK). */
  maxNewSplitsPerTask?: number | null;
  minSegmentMinutes?: number | null;
  minGapMinutes?: number | null;
  window?: Interval | null;
  requireZeroSharedExcess?: boolean;
  requireZeroLocalExcess?: boolean;
}

export interface LocalCapacityConflict {
  projectId: string;
  resourceId: string;
  resourceName: string;
  start: number;
  end: number;
  capacityPct: number;
  demandPct: number;
  excessPct: number;
  excessUnitMinutes: number;
  taskKeys: string[];
  allImmovable: boolean;
  capacityZero: boolean;
}

export interface GlobalCapacityMetrics {
  sharedExcessUnitMinutes: number;
  sharedOverloadedClockMinutes: number;
  sharedPeakExcessPct: number;
  localExcessUnitMinutes: number;
  localOverloadedClockMinutes: number;
  localPeakExcessPct: number;
  sharedConflictCount: number;
  localConflictCount: number;
  sharedUnavailableCount: number;
  baselineSharedExcessUnitMinutes?: number;
}

export interface GlobalVerificationInput {
  baselineProjects: readonly MultiProjectInputProject[];
  proposedProjects: readonly MultiProjectInputProject[];
  externalLinks: readonly ExternalDependencyRecord[];
  pools: readonly ResourcePoolRecord[];
  sharedResources: readonly SharedResourceRecord[];
  poolGroups?: readonly PoolResourceGroupRecord[];
  resourceLinks: readonly ResourceLinkRecord[];
  policy?: GlobalVerificationPolicy;
  shouldCancel?: () => boolean;
  budgetLimit?: number;
}

export interface GlobalVerificationResult {
  ok: boolean;
  status: GlobalVerificationStatus;
  issues: GlobalVerificationIssue[];
  schedule: MultiProjectScheduleResult | null;
  analytics: SharedPoolAnalyticsResult | null;
  incompatibleRefs: PoolIncompatibleRef[];
  metrics: GlobalCapacityMetrics;
  blockingReasons: string[];
  checkedTasks: number;
  protectedTasksChecked: number;
  localConflicts: LocalCapacityConflict[];
  appliedChanges: boolean;
  diagnostics: {
    durationMs: number;
    effectiveWindowCount: number;
  };
}

const HARD_CONSTRAINTS = new Set(['MSO', 'MFO', 'SNLT', 'FNLT']);
const nowMs = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function isProtectedTask(
  project: MultiProjectInputProject,
  plan: ProfessionalPlan,
  task: MinuteTask,
  protectedProjects: ReadonlySet<string>,
  protectedTasks: ReadonlySet<string>,
  recurring: Map<string, unknown>,
  policy: GlobalVerificationPolicy,
): boolean {
  if (protectedProjects.has(project.projectId)) return true;
  const key = taskNodeKey(project.projectId, task.id);
  if (protectedTasks.has(key)) return true;
  if (policy.protectManual !== false && task.manual !== null) return true;
  if (policy.protectHardConstraints !== false && HARD_CONSTRAINTS.has(task.constraint.kind)) return true;
  if (plan.backward) return true;
  if (task.leveledEnd !== undefined) return true;
  if (recurring.has(task.id)) return true;
  return false;
}

function taskAxisPlan(plan: ProfessionalPlan, task: MinuteTask): { ids: string[] } {
  return { ids: [...new Set([plan.calendarId, ...(task.calendarId ? [task.calendarId] : [])])].sort() };
}

/** Independent effective-duration formula (fixed-work / fixed-units / fixed-duration). */
function verifierEffectiveDuration(task: MinuteTask, resources: ReadonlyMap<string, MinuteResource>): number | null {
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

interface TaskAxisIndependent {
  day(day: number): Interval[];
  continuousWithoutCalendar: boolean;
}

function buildProjectAxis(plan: ProfessionalPlan): WorkAxis {
  const calendars = new CalendarIndex(plan.timeZone, plan.calendars);
  const origin = planningOrigin(plan);
  const lower = Math.max(MIN_INSTANT, origin - HORIZON_MINUTES);
  const upper = Math.min(MAX_INSTANT, origin + HORIZON_MINUTES);
  const visit = () => {};
  return new WorkAxis(lower, upper, calendars.calendar(plan.calendarId), visit);
}

function shiftLagIndependent(
  axisByProject: ReadonlyMap<string, WorkAxis>,
  edge: { basis: 'working' | 'elapsed'; lag: number; lagProjectId: string },
  value: number,
): number {
  if (edge.basis === 'elapsed' || edge.lag === 0) return value + edge.lag;
  const axis = axisByProject.get(edge.lagProjectId);
  if (!axis) return Number.NaN;
  return axis.shift(value, edge.lag) ?? (edge.lag < 0 ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY);
}

/**
 * Re-schedules and verifies a proposed multi-project state. Pure: never mutates inputs.
 */
export function verifyGlobalLeveling(input: GlobalVerificationInput): GlobalVerificationResult {
  const startedAt = nowMs();
  const policy = input.policy ?? {};
  const issues: GlobalVerificationIssue[] = [];
  const blockingReasons: string[] = [];
  const push = (issue: GlobalVerificationIssue) => issues.push(issue);
  const protectedProjects = new Set(policy.protectedProjectIds ?? []);
  const protectedTasks = new Set(policy.protectedTaskKeys ?? []);

  const baselineById = new Map(input.baselineProjects.map((p) => [p.projectId, p]));
  const proposedById = new Map(input.proposedProjects.map((p) => [p.projectId, p]));

  // -------------------------------------------------------------------------
  // 1. Identity / structural immutability checks (baseline vs proposed)
  // -------------------------------------------------------------------------
  let appliedChanges = false;
  if (baselineById.size !== proposedById.size) {
    push({ code: 'identity-changed', severity: 'error', message: 'El conjunto de proyectos propuesto no coincide con la línea base.' });
  }
  for (const base of input.baselineProjects) {
    const prop = proposedById.get(base.projectId);
    if (!prop) {
      push({ code: 'identity-changed', severity: 'error', message: `Falta el proyecto '${base.projectId}' en la propuesta.`, projectId: base.projectId });
      continue;
    }
    if (prop.project.id !== base.project.id) {
      push({ code: 'identity-changed', severity: 'error', message: `El proyecto '${base.projectId}' cambió de identidad interna.`, projectId: base.projectId });
    }
    if (base.lineage && prop.lineage && base.lineage !== prop.lineage) {
      push({ code: 'identity-changed', severity: 'error', message: `El linaje del proyecto '${base.projectId}' cambió en la propuesta.`, projectId: base.projectId });
    }
    // Project-level fields other than the professional plan must stay untouched.
    const baseRest: Record<string, unknown> = { ...(base.project as unknown as Record<string, unknown>) };
    const propRest: Record<string, unknown> = { ...(prop.project as unknown as Record<string, unknown>) };
    for (const k of ['professionalPlan', 'revision', 'updatedAt', 'lineage']) {
      delete baseRest[k];
      delete propRest[k];
    }
    if (!sameJson(baseRest, propRest)) {
      push({
        code: 'historical-changed', severity: 'error',
        message: `La propuesta modificó datos ajenos a la nivelación (gestión, historial o metadatos) en '${base.projectId}'.`,
        projectId: base.projectId,
      });
    }
    const basePlan = base.project.professionalPlan;
    const propPlan = prop.project.professionalPlan;
    if (Boolean(basePlan) !== Boolean(propPlan)) {
      push({ code: 'identity-changed', severity: 'error', message: `El motor de planificación de '${base.projectId}' cambió en la propuesta.`, projectId: base.projectId });
      continue;
    }
    if (!basePlan || !propPlan) continue;
    for (const field of ['timeZone', 'start', 'minutesPerDay', 'minutesPerWeek', 'calendarId', 'calendars', 'dependencies', 'resources', 'baseline', 'backward', 'series', 'resourceGroups'] as const) {
      if (!sameJson(basePlan[field], propPlan[field])) {
        push({
          code: field === 'resources' || field === 'resourceGroups' ? 'identity-changed' : 'historical-changed',
          severity: 'error',
          message: `La propuesta modificó '${field}' del plan de '${base.projectId}', fuera del alcance de la nivelación.`,
          projectId: base.projectId,
        });
      }
    }
    if (basePlan.engine !== propPlan.engine) {
      const allowed = new Set(['working-minutes/v1', 'working-minutes/v2', 'working-minutes/v3', 'working-minutes/v4', 'working-minutes/v5', 'working-minutes/v6']);
      if (!allowed.has(propPlan.engine) || basePlan.engine === propPlan.engine) {
        push({ code: 'identity-changed', severity: 'error', message: `El motor del plan de '${base.projectId}' cambió de forma no permitida.`, projectId: base.projectId });
      }
    }
  }
  for (const prop of input.proposedProjects) {
    if (!baselineById.has(prop.projectId)) {
      push({ code: 'identity-changed', severity: 'error', message: `La propuesta añadió un proyecto no incluido en la línea base ('${prop.projectId}').`, projectId: prop.projectId });
    }
  }

  // -------------------------------------------------------------------------
  // 2. Incompatible references (link resolution + invalid shared calendars)
  // -------------------------------------------------------------------------
  const projection = buildEffectiveProjects(input.proposedProjects, input.pools, input.sharedResources, input.resourceLinks);
  const effectiveByProject = new Map(projection.projects.map((p) => [p.projectId, p]));

  // A valid link must reference an existing pool/resource, a matching local resource and a kind-compatible pair.
  const sharedById = new Map(input.sharedResources.map((r) => [r.id, r]));
  const poolById = new Map(input.pools.map((p) => [p.id, p]));
  const linkIncompatibilities: PoolIncompatibleRef[] = [...projection.incompatible];
  for (const link of input.resourceLinks) {
    if (link.status !== 'valid') continue;
    if (!proposedById.has(link.projectId)) continue;
    const shared = sharedById.get(link.sharedResourceId);
    const base: PoolIncompatibleRef = {
      linkId: link.id, projectId: link.projectId, localResourceId: link.localResourceId,
      poolId: link.poolId, sharedResourceId: link.sharedResourceId, declaredStatus: link.status,
      code: 'broken-link', detail: '',
    };
    if (!shared) { linkIncompatibilities.push({ ...base, detail: 'El recurso compartido no existe.' }); continue; }
    if (!poolById.has(shared.poolId) || !poolById.has(link.poolId)) {
      linkIncompatibilities.push({ ...base, detail: 'El pool del recurso compartido no existe.' });
      continue;
    }
    const propPlan = proposedById.get(link.projectId)!.project.professionalPlan;
    const local = propPlan?.resources.find((r) => r.id === link.localResourceId);
    if (!local) { linkIncompatibilities.push({ ...base, detail: 'El recurso local no existe en el proyecto.' }); continue; }
    if (local.kind !== shared.kind) {
      linkIncompatibilities.push({ ...base, code: 'kind-mismatch', detail: `Tipo incompatible (${local.kind} frente a ${shared.kind}).` });
    }
  }
  if (linkIncompatibilities.length > 0) {
    for (const inc of linkIncompatibilities.slice(0, 12)) {
      push({
        code: 'incompatible-refs', severity: 'error',
        message: `Enlace '${inc.linkId}' incompatible (${inc.code}): ${inc.detail}`,
        projectId: inc.projectId, linkId: inc.linkId, resourceId: inc.sharedResourceId,
      });
    }
    if (linkIncompatibilities.length > 12) {
      push({ code: 'incompatible-refs', severity: 'error', message: `${linkIncompatibilities.length - 12} enlaces incompatibles adicionales.` });
    }
  }

  // -------------------------------------------------------------------------
  // 3. Unsupported combinations (backward plans / backward bounds)
  // -------------------------------------------------------------------------
  for (const prop of input.proposedProjects) {
    const plan = prop.project.professionalPlan;
    if (!plan) {
      push({ code: 'unsupported-combination', severity: 'error', message: `El proyecto '${prop.project.name}' no usa el motor de minutos: no se puede nivelar globalmente.`, projectId: prop.projectId });
      continue;
    }
    if (plan.backward) {
      push({ code: 'unsupported-combination', severity: 'error', message: `El proyecto '${prop.project.name}' usa planificación inversa; la nivelación global CHR-206-C solo admite dirección directa.`, projectId: prop.projectId });
    }
    if (plan.tasks.some((t) => t.leveledEnd !== undefined)) {
      push({ code: 'unsupported-combination', severity: 'error', message: `El proyecto '${prop.project.name}' contiene topes inversos de nivelación (leveledEnd), no soportados por la nivelación global.`, projectId: prop.projectId });
    }
  }

  const unsupported = issues.some((i) => i.code === 'unsupported-combination');

  // If references are incompatible or the combination is unsupported, we still try to
  // produce a schedule only when possible (never pretending capacity is valid).
  const proposedForSchedule = projection.projects;
  let schedule: MultiProjectScheduleResult | null = null;
  let canceled = false;
  let budgetHit = false;
  try {
    schedule = scheduleMultiProject(proposedForSchedule, input.externalLinks, {
      strictLinks: true,
      ...(input.shouldCancel ? { shouldCancel: input.shouldCancel } : {}),
      ...(input.budgetLimit !== undefined ? { budgetLimit: input.budgetLimit } : {}),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/cancel/i.test(message)) canceled = true;
    else budgetHit = true;
    push({ code: budgetHit ? 'schedule-limit' : 'schedule-canceled', severity: 'error', message: `La replanificación conjunta falló: ${message}` });
  }

  const timingByKey = new Map<string, MultiProjectTaskTiming>();
  if (schedule) {
    for (const t of schedule.timings) timingByKey.set(t.key, t);
    if (schedule.status === 'cycle') {
      push({ code: 'schedule-cycle', severity: 'error', message: schedule.cycle?.message ?? 'El grafo conjunto contiene un ciclo de dependencias.', });
    } else if (schedule.status === 'infeasible') {
      for (const c of schedule.conflicts.filter((x) => x.severity === 'error').slice(0, 8)) {
        push({ code: 'schedule-infeasible', severity: 'error', message: c.message, projectId: c.projectIds[0], taskKey: c.taskKeys[0] });
      }
    } else if (schedule.status === 'limit-exceeded') {
      push({ code: 'schedule-limit', severity: 'error', message: 'La replanificación conjunta agotó el límite de días de calendario.' });
    } else if (schedule.status === 'canceled') {
      canceled = true;
    }
  }

  // -------------------------------------------------------------------------
  // 4. Per-task verification (only when a schedule exists)
  // -------------------------------------------------------------------------
  let checkedTasks = 0;
  let protectedTasksChecked = 0;
  const axisCache = new Map<string, TaskAxisIndependent>();

  const calendarsByProject = new Map<string, CalendarIndex>();
  const projectAxisByProject = new Map<string, WorkAxis>();

  const countError = (issue: GlobalVerificationIssue) => {
    if (issues.length < 400) push(issue);
  };

  for (const prop of input.proposedProjects) {
    const plan = prop.project.professionalPlan;
    const basePlan = baselineById.get(prop.projectId)?.project.professionalPlan;
    if (!plan || !basePlan) continue;
    const calendars = new CalendarIndex(plan.timeZone, plan.calendars);
    calendarsByProject.set(prop.projectId, calendars);
    const projectAxis = buildProjectAxis(plan);
    projectAxisByProject.set(prop.projectId, projectAxis);
    const origin = planningOrigin(plan);
    const lower = Math.max(MIN_INSTANT, origin - HORIZON_MINUTES);
    const upper = Math.min(MAX_INSTANT, origin + HORIZON_MINUTES);
    const floor = planningFloor(plan);

    const baseTaskById = new Map(basePlan.tasks.map((t) => [t.id, t]));
    const propTaskById = new Map(plan.tasks.map((t) => [t.id, t]));
    for (const id of baseTaskById.keys()) {
      if (!propTaskById.has(id)) {
        countError({ code: 'identity-changed', severity: 'error', message: `La tarea '${id}' desapareció del proyecto '${prop.projectId}'.`, projectId: prop.projectId, taskKey: taskNodeKey(prop.projectId, id) });
      }
    }
    for (const id of propTaskById.keys()) {
      if (!baseTaskById.has(id)) {
        countError({ code: 'identity-changed', severity: 'error', message: `La propuesta añadió la tarea '${id}' al proyecto '${prop.projectId}'.`, projectId: prop.projectId, taskKey: taskNodeKey(prop.projectId, id) });
      }
    }
    const summaries = new Set(plan.tasks.flatMap((t) => (t.parentId ? [t.parentId] : [])));
    const recurringBase = seriesIndex(basePlan);
    const recurringProp = seriesIndex(plan);
    if (!sameJson(basePlan.series ?? null, plan.series ?? null)) {
      countError({ code: 'recurrence-changed', severity: 'error', message: `La definición de series recurrentes cambió en '${prop.projectId}'.`, projectId: prop.projectId });
    }
    const resourcesById = new Map(plan.resources.map((r) => [r.id, r]));
    const baseResourcesById = new Map(basePlan.resources.map((r) => [r.id, r]));

    // Valid links of this project (authority for axis + shared projection), resolved by the leveler-neutral rules.
    const validLinks = new Map<string, { link: ResourceLinkRecord; shared: SharedResourceRecord; pool: ResourcePoolRecord; windows: Interval[] | null }>();
    for (const link of input.resourceLinks) {
      if (link.status !== 'valid' || link.projectId !== prop.projectId) continue;
      const shared = sharedById.get(link.sharedResourceId);
      const pool = shared ? poolById.get(shared.poolId) : undefined;
      if (!shared || !pool) continue;
      if (validLinks.has(link.localResourceId)) continue;
      const windows = shared.kind === 'material' ? [] : sharedWorkingWindows(shared, pool, lower, upper);
      validLinks.set(link.localResourceId, { link, shared, pool, windows });
    }
    const sharedCalendars = new Map<string, CalendarIndex>();
    const poolCalendarOf = (pool: ResourcePoolRecord): CalendarIndex => {
      let idx = sharedCalendars.get(pool.id);
      if (!idx) { idx = new CalendarIndex(pool.timeZone, pool.calendars); sharedCalendars.set(pool.id, idx); }
      return idx;
    };
    // Shared resource authoritative windows per (sharedId, day), cached.
    const sharedDayCache = new Map<string, Map<number, Interval[]>>();

    const sharedDayWindows = (shared: SharedResourceRecord, pool: ResourcePoolRecord, day: number): Interval[] => {
      const cacheKey = `${shared.id}#${pool.id}`;
      let byDay = sharedDayCache.get(cacheKey);
      if (!byDay) { byDay = new Map(); sharedDayCache.set(cacheKey, byDay); }
      const cached = byDay.get(day);
      if (cached) return cached;
      const poolCal = poolCalendarOf(pool);
      const calendarId = shared.calendarId ?? pool.calendarId;
      let result: Interval[] = [];
      if (pool.calendars.some((c) => c.id === calendarId) && pool.calendars.some((c) => c.id === pool.calendarId)) {
        const minuteResource = sharedResourceAsMinuteResource(shared);
        result = poolCal.capacity(minuteResource, pool.calendarId, day).filter((w) => w.capacityPct > 0).map((w) => ({ start: w.start, end: w.end }));
      }
      byDay.set(day, result);
      return result;
    };

    const axisForTask = (task: MinuteTask): TaskAxisIndependent => {
      const cacheKey = `${prop.projectId}#${task.id}`;
      const cached = axisCache.get(cacheKey);
      if (cached) return cached;
      const renewable = task.assignments
        .map((a) => ({ a, r: resourcesById.get(a.resourceId) }))
        .filter((x): x is { a: MinuteTask['assignments'][number]; r: MinuteResource } => Boolean(x.r && x.r.kind !== 'material'));
      const participants = renewable.filter(({ a }) => !a.ignoreCalendar);
      const { ids } = taskAxisPlan(plan, task);
      const dayCache = new Map<number, Interval[]>();
      const continuousWithoutCalendar = task.basis === 'elapsed' && participants.length === 0;
      const axis: TaskAxisIndependent = {
        continuousWithoutCalendar,
        day: (day: number) => {
          const c = dayCache.get(day);
          if (c) return c;
          let ints: Interval[] = [{ start: day * MINUTES_PER_DAY, end: (day + 1) * MINUTES_PER_DAY }];
          if (task.basis === 'working' || participants.length) {
            for (const id of ids) ints = intersectIntervals(ints, calendars.calendar(id)(day));
            for (const { r } of participants) {
              if (!ints.length) break;
              const vlink = validLinks.get(r.id);
              if (vlink) {
                if (vlink.shared.kind === 'material' || vlink.shared.kind !== r.kind) continue;
                const windows = vlink.windows;
                if (windows === null) { ints = []; break; }
                if (windows.length === 0) continue; // no positive working windows => projection imposes no extra restriction
                ints = intersectIntervals(ints, sharedDayWindows(vlink.shared, vlink.pool, day));
              } else {
                ints = intersectIntervals(ints, calendars.capacity(r, plan.calendarId, day).filter((x) => x.capacityPct > 0));
              }
            }
          }
          dayCache.set(day, ints);
          return ints;
        },
      };
      axisCache.set(cacheKey, axis);
      return axis;
    };

    for (const task of plan.tasks) {
      if (task.parentId !== null && summaries.has(task.parentId) && summaries.has(task.id)) continue; // pure structural summary
      if (summaries.has(task.id)) continue; // summary container: nothing to schedule
      const baseTask = baseTaskById.get(task.id);
      if (!baseTask) continue;
      checkedTasks++;
      const key = taskNodeKey(prop.projectId, task.id);
      const timing = timingByKey.get(key);
      if (!sameJson(baseTask.leveledStart ?? null, task.leveledStart ?? null)
        || !sameJson(baseTask.cuts ?? null, task.cuts ?? null)
        || !sameJson(basePlan.leveling ?? null, plan.leveling ?? null)) {
        appliedChanges = true;
      }

      // Structural fields that leveling must never alter.
      for (const f of ['title', 'code', 'parentId', 'owner', 'calendarId', 'duration', 'basis', 'type', 'work', 'constraint', 'deadline', 'manual', 'priority', 'assignments', 'source', 'notes'] as const) {
        if (!sameJson(baseTask[f], task[f])) {
          const contourChanged = f === 'assignments';
          countError({
            code: contourChanged ? 'quantity-mismatch' : 'protected-changed',
            severity: 'error',
            message: contourChanged
              ? `Las asignaciones (cantidad, contorno o recurso) de '${key}' cambiaron durante la nivelación.`
              : `El campo '${f}' de '${key}' cambió durante la nivelación y está fuera de su alcance.`,
            projectId: prop.projectId, taskKey: key,
          });
        }
      }
      const isProtected = isProtectedTask(prop, plan, task, protectedProjects, protectedTasks, recurringBase, policy);
      if (isProtected) {
        protectedTasksChecked++;
        if (!sameJson(task.leveledStart ?? null, baseTask.leveledStart ?? null) || !sameJson(task.leveledEnd ?? null, baseTask.leveledEnd ?? null) || !sameJson(task.cuts ?? null, baseTask.cuts ?? null)) {
          countError({
            code: 'protected-changed', severity: 'error',
            message: `La tarea protegida o fija '${key}' recibió decisiones de nivelación.`,
            projectId: prop.projectId, taskKey: key,
          });
        }
        if (recurringBase.has(task.id) && schedule) {
          const baseRec = recurringBase.get(task.id) as { slot?: { instant?: number } } | undefined;
          if (baseRec?.slot?.instant !== undefined && timing && timing.start !== baseRec.slot.instant) {
            countError({ code: 'recurrence-changed', severity: 'error', message: `La tarea recurrente '${key}' cambió de instante nominal.`, projectId: prop.projectId, taskKey: key });
          }
        }
      }
      if (task.leveledEnd !== undefined && task.leveledEnd !== baseTask.leveledEnd) {
        countError({ code: 'protected-changed', severity: 'error', message: `La propuesta añadió un tope inverso (leveledEnd) en '${key}'.`, projectId: prop.projectId, taskKey: key });
      }

      // Cuts / pauses / provenance.
      const baseCuts = baseTask.cuts ?? [];
      const cuts = task.cuts ?? [];
      const effDuration = verifierEffectiveDuration(task, resourcesById);
      if (effDuration === null) {
        countError({ code: 'quantity-mismatch', severity: 'error', message: `La tarea '${key}' requiere trabajo con dedicación renovable > 0 y no se puede verificar.`, projectId: prop.projectId, taskKey: key });
      }
      const baseCutIds = new Set(baseCuts.map((c) => c.id));
      const newCuts: TaskCut[] = [];
      for (let i = 0; i < cuts.length; i++) {
        const cut = cuts[i]!;
        if (!baseCutIds.has(cut.id)) newCuts.push(cut);
      }
      // All baseline cuts must survive verbatim.
      for (const bc of baseCuts) {
        const found = cuts.find((c) => c.id === bc.id);
        if (!found || !sameJson(found, bc)) {
          countError({ code: 'cut-invalid', severity: 'error', message: `Se perdió o modificó el corte '${bc.id}' de '${key}'.`, projectId: prop.projectId, taskKey: key });
        }
      }
      if (newCuts.length > 0) {
        if (policy.allowNewSplits === false) {
          countError({ code: 'cut-unauthorized', severity: 'error', message: `La política no autoriza divisiones y '${key}' recibió ${newCuts.length}.`, projectId: prop.projectId, taskKey: key });
        } else {
          const limit = policy.maxNewSplitsPerTask ?? null;
          if (limit !== null && newCuts.length > limit) {
            countError({ code: 'cut-unauthorized', severity: 'error', message: `'${key}' recibió ${newCuts.length} cortes nuevos y el máximo permitido es ${limit}.`, projectId: prop.projectId, taskKey: key });
          }
        }
        if (cuts.length > MAX_CUTS_PER_TASK) {
          countError({ code: 'cut-unauthorized', severity: 'error', message: `'${key}' supera el máximo absoluto de ${MAX_CUTS_PER_TASK} cortes.`, projectId: prop.projectId, taskKey: key });
        }
        const levelingRun = plan.leveling?.runId;
        for (const cut of newCuts) {
          if (!cut.origin || cut.origin.kind !== 'leveling') {
            countError({ code: 'cut-unauthorized', severity: 'error', message: `El corte nuevo '${cut.id}' de '${key}' carece de provenance de nivelación.`, projectId: prop.projectId, taskKey: key });
            continue;
          }
          if (cut.origin.taskId !== task.id || (levelingRun && cut.origin.runId !== levelingRun)) {
            countError({ code: 'cut-unauthorized', severity: 'error', message: `El corte '${cut.id}' de '${key}' no identifica correctamente tarea/ejecución de nivelación.`, projectId: prop.projectId, taskKey: key });
          }
          if (cut.origin.createdAfter !== undefined && cut.origin.createdAfter !== cut.after) {
            countError({ code: 'cut-invalid', severity: 'error', message: `El corte '${cut.id}' de '${key}' no coincide con su geometría de origen.`, projectId: prop.projectId, taskKey: key });
          }
          if (policy.minGapMinutes !== null && policy.minGapMinutes !== undefined && cut.gap.basis !== 'resumeNotBefore' && cut.gap.minutes < policy.minGapMinutes) {
            countError({ code: 'cut-invalid', severity: 'error', message: `El corte '${cut.id}' de '${key}' usa una pausa menor que el mínimo de la política.`, projectId: prop.projectId, taskKey: key });
          }
        }
      }
      if (effDuration !== null) {
        let prev = 0;
        for (let i = 0; i < cuts.length; i++) {
          const cut = cuts[i]!;
          if (!(cut.after > prev) || cut.after >= effDuration) {
            countError({ code: 'cut-invalid', severity: 'error', message: `Los cortes de '${key}' no son estrictamente crecientes o exceden la duración efectiva.`, projectId: prop.projectId, taskKey: key });
            break;
          }
          if (policy.allowNewSplits !== false && newCuts.some((c) => c.id === cut.id) && policy.minSegmentMinutes !== null && policy.minSegmentMinutes !== undefined) {
            if (cut.after - prev < policy.minSegmentMinutes) {
              countError({ code: 'cut-invalid', severity: 'error', message: `El bloque previo al corte '${cut.id}' de '${key}' es menor que el segmento mínimo.`, projectId: prop.projectId, taskKey: key });
            }
          }
          prev = cut.after;
        }
        if (policy.allowNewSplits !== false && newCuts.length > 0 && policy.minSegmentMinutes !== null && policy.minSegmentMinutes !== undefined && effDuration - prev < policy.minSegmentMinutes) {
          countError({ code: 'cut-invalid', severity: 'error', message: `El último bloque de '${key}' es menor que el segmento mínimo.`, projectId: prop.projectId, taskKey: key });
        }
      }

      if (!schedule || !timing) continue;

      // Effective duration / work / pauses.
      const segMinutes = timing.segments.reduce((sum, s) => sum + (s.end - s.start), 0);
      const axis = axisForTask(task);
      const manual = task.manual !== null;
      if (!manual && effDuration !== null && segMinutes !== effDuration && segMinutes !== timing.workingMinutes) {
        countError({ code: 'quantity-mismatch', severity: 'error', message: `La tarea '${key}' ocupa ${segMinutes} min activos y su duración efectiva es ${effDuration}.`, projectId: prop.projectId, taskKey: key });
      }
      if (!manual && effDuration !== null && task.basis === 'working' && segMinutes !== effDuration) {
        countError({ code: 'quantity-mismatch', severity: 'error', message: `La tarea '${key}' no conserva su duración efectiva en minutos laborables.`, projectId: prop.projectId, taskKey: key });
      }
      // Pauses must match the task cuts in order (manual placements keep their own interval semantics).
      if (manual) {
        // Manual tasks are verified through the protected/manual rules, never re-split by the verifier.
      } else if (timing.pauses.length !== cuts.length) {
        countError({ code: 'pause-mismatch', severity: 'error', message: `La tarea '${key}' tiene ${cuts.length} cortes y ${timing.pauses.length} pausas materializadas.`, projectId: prop.projectId, taskKey: key });
      } else {
        for (let i = 0; i < cuts.length; i++) {
          const p = timing.pauses[i]!;
          if (p.cutId !== cuts[i]!.id || !(p.end >= p.start)) {
            countError({ code: 'pause-mismatch', severity: 'error', message: `La pausa ${i + 1} de '${key}' no corresponde a su corte.`, projectId: prop.projectId, taskKey: key });
            break;
          }
        }
      }

      // Segments must lie inside the admissible task axis (project ∩ task calendar ∩ resource calendars).
      for (const seg of timing.segments) {
        if (seg.end <= seg.start) continue;
        const firstDay = Math.floor(seg.start / MINUTES_PER_DAY);
        const lastDay = Math.floor((seg.end - 1) / MINUTES_PER_DAY);
        for (let day = firstDay; day <= lastDay; day++) {
          const from = Math.max(seg.start, day * MINUTES_PER_DAY);
          const to = Math.min(seg.end, (day + 1) * MINUTES_PER_DAY);
          if (from >= to) continue;
          const ints = axis.day(day);
          const covered = ints.some((iv) => iv.start <= from && iv.end >= to);
          if (!covered) {
            countError({ code: 'calendar-violation', severity: 'error', message: `La tarea '${key}' tiene ejecución fuera de su calendario o disponibilidad de recursos.`, projectId: prop.projectId, taskKey: key });
            day = lastDay;
            break;
          }
        }
      }

      // Constraints & bounds.
      if (!manual) {
        const c = task.constraint;
        const nominal = !['MSO', 'MFO', 'SNET'].includes(c.kind) ? (recurringProp.get(task.id) as { slot?: { instant?: number } } | undefined)?.slot?.instant : undefined;
        const lowStart = Math.max(floor, origin, nominal ?? floor, task.leveledStart ?? floor, c.kind === 'SNET' || c.kind === 'MSO' || c.kind === 'MFO' ? c.at! : floor);
        const lowEnd = c.kind === 'FNET' || c.kind === 'MFO' ? c.at! : floor;
        const highStart = c.kind === 'SNLT' || c.kind === 'MSO' ? c.at! : upper;
        const highEnd = Math.min(upper, c.kind === 'FNLT' || c.kind === 'MFO' ? c.at! : upper, task.leveledEnd ?? upper);
        if (timing.start < lowStart || timing.end < lowEnd || timing.start > highStart || timing.end > highEnd) {
          countError({ code: 'constraint-violation', severity: 'error', message: `La tarea '${key}' incumple sus restricciones, cotas de nivelación o límites del plan.`, projectId: prop.projectId, taskKey: key });
        }
      }
      void baseResourcesById;
    }
  }

  // -------------------------------------------------------------------------
  // 5. Dependency verification (internal + active external)
  // -------------------------------------------------------------------------
  const lagAxisByProject = new Map<string, WorkAxis>();
  for (const prop of input.proposedProjects) {
    const plan = prop.project.professionalPlan;
    if (!plan) continue;
    const axis = projectAxisByProject.get(prop.projectId) ?? buildProjectAxis(plan);
    lagAxisByProject.set(prop.projectId, axis);
  }
  if (schedule && schedule.status === 'feasible') {
    for (const prop of input.proposedProjects) {
      const plan = prop.project.professionalPlan;
      if (!plan) continue;
      for (const dep of plan.dependencies) {
        const fromKey = taskNodeKey(prop.projectId, dep.predecessorId);
        const toKey = taskNodeKey(prop.projectId, dep.successorId);
        const a = timingByKey.get(fromKey);
        const b = timingByKey.get(toKey);
        if (!a || !b) continue;
        const fromStart = dep.type[0] === 'S';
        const toStart = dep.type[1] === 'S';
        const value = fromStart ? a.start : a.end;
        const required = shiftLagIndependent(lagAxisByProject, { basis: dep.basis, lag: dep.lag, lagProjectId: prop.projectId }, value);
        const actual = toStart ? b.start : b.end;
        if (!Number.isFinite(required) || required > actual) {
          countError({ code: 'dependency-violation', severity: 'error', message: `La dependencia interna ${dep.type} '${dep.id}' de '${prop.projectId}' no se cumple tras la nivelación.`, projectId: prop.projectId, taskKey: toKey });
        }
      }
    }
  }
  // External active links between included projects.
  for (const link of input.externalLinks) {
    if (link.status !== 'valid') continue;
    const src = proposedById.get(link.sourceProjectId);
    const dst = proposedById.get(link.targetProjectId);
    if (!src?.project.professionalPlan || !dst?.project.professionalPlan) continue;
    const fromKey = taskNodeKey(link.sourceProjectId, link.sourceTaskId);
    const toKey = taskNodeKey(link.targetProjectId, link.targetTaskId);
    if (!timingByKey.has(fromKey) || !timingByKey.has(toKey)) continue; // schedule already reports broken/inactive links
    const a = timingByKey.get(fromKey)!;
    const b = timingByKey.get(toKey)!;
    const value = link.type[0] === 'S' ? a.start : a.end;
    const required = shiftLagIndependent(lagAxisByProject, {
      basis: link.lagBasis, lag: link.lagMinutes,
      lagProjectId: link.lagCalendar === 'target' ? link.targetProjectId : link.sourceProjectId,
    }, value);
    const actual = link.type[1] === 'S' ? b.start : b.end;
    if (!Number.isFinite(required) || required > actual) {
      countError({ code: 'dependency-violation', severity: 'error', message: `La dependencia externa '${link.id}' (${link.type}) no se cumple tras la nivelación.`, linkId: link.id, projectId: link.targetProjectId, taskKey: toKey });
    }
  }

  // -------------------------------------------------------------------------
  // 6. Shared + local capacity verification
  // -------------------------------------------------------------------------
  let analytics: SharedPoolAnalyticsResult | null = null;
  const sharedExcessByResource: Array<{ resourceId: string; resourceName: string; capacityStatus: string; excessUnitMinutes: number; overloadedClockMinutes: number; peakExcessPct: number; conflictCount: number; conflictTaskKeys: string[]; conflictProjectIds: string[]; unavailable: boolean; zeroCapacity: boolean; allImmovable: boolean }> = [];
  const sharedIncompat: PoolIncompatibleRef[] = [...linkIncompatibilities];
  let sharedExcess = 0;
  let sharedOverloadedClock = 0;
  let sharedPeakExcess = 0;
  let sharedConflictCount = 0;
  let sharedUnavailable = 0;

  if (schedule && schedule.status === 'feasible') {
    const analyticsProjects: PoolAnalyticsProject[] = [];
    for (const prop of input.proposedProjects) {
      const plan = prop.project.professionalPlan;
      if (!plan) continue;
      const effective = effectiveByProject.get(prop.projectId)?.project.professionalPlan ?? plan;
      const byTask = new Map<string, MinuteTiming>();
      for (const t of schedule.timings) {
        if (t.projectId !== prop.projectId) continue;
        byTask.set(t.taskId, {
          start: t.start,
          end: t.end,
          segments: t.segments.map((s) => ({ start: s.start, end: s.end })),
          pauses: [],
        } as unknown as MinuteTiming);
      }
      const projectInfo = schedule.byProject.find((b) => b.projectId === prop.projectId);
      const minuteSchedule: MinuteSchedule = {
        valid: true,
        start: projectInfo?.start ?? 0,
        finish: projectInfo?.finish ?? 0,
        byTask,
        conflicts: [],
        order: [...byTask.keys()],
      };
      analyticsProjects.push({
        projectId: prop.projectId,
        projectName: prop.project.name,
        projectLineage: prop.lineage,
        plan: effective,
        schedule: minuteSchedule,
      });
    }
    analytics = computeSharedPoolAnalytics({
      pools: input.pools,
      resources: input.sharedResources,
      groups: input.poolGroups ?? [],
      links: analyticsLinksFor(input.resourceLinks),
      projects: analyticsProjects,
      scale: 'day',
    });
    for (const inc of analytics.incompatibleRefs) {
      const already = sharedIncompat.some((x) => x.linkId === inc.linkId && x.code === inc.code);
      if (!already) sharedIncompat.push(inc);
    }
    // Build immovable lookup for contributors classification.
    const immovableByKey = new Map<string, boolean>();
    for (const prop of input.proposedProjects) {
      const plan = prop.project.professionalPlan;
      const basePlan = baselineById.get(prop.projectId)?.project.professionalPlan;
      if (!plan || !basePlan) continue;
      const recurring = seriesIndex(plan);
      const summaries = new Set(plan.tasks.flatMap((t) => (t.parentId ? [t.parentId] : [])));
      for (const task of plan.tasks) {
        if (summaries.has(task.id)) continue;
        immovableByKey.set(taskNodeKey(prop.projectId, task.id), isProtectedTask(prop, plan, task, protectedProjects, protectedTasks, recurring, policy));
      }
    }
    for (const res of analytics.resources) {
      const excess = res.totals.excessUnitMinutes;
      const conflicts = res.conflicts;
      if (excess > CAPACITY_EPSILON || conflicts.length > 0) {
        const conflictTaskKeys: string[] = [];
        const conflictProjectIds: string[] = [];
        let allImmovable = true;
        let unavailable = false;
        for (const c of conflicts) {
          if (c.kind === 'unavailable') unavailable = true;
          conflictProjectIds.push(...c.projectIds);
          for (const ref of c.taskRefs) {
            conflictTaskKeys.push(encodeRefKey(ref));
            const live = immovableByKey.get(encodeRefKey(ref));
            if (live !== true) allImmovable = false;
          }
        }
        if (res.totals.excessUnitMinutes > CAPACITY_EPSILON) {
          sharedExcess += excess;
          sharedOverloadedClock += res.totals.overloadedClockMinutes;
        }
        if (res.totals.peakExcessPct > sharedPeakExcess) sharedPeakExcess = res.totals.peakExcessPct;
        sharedConflictCount += conflicts.length;
        if (unavailable) sharedUnavailable++;
        sharedExcessByResource.push({
          resourceId: res.resourceId, resourceName: res.resourceName, capacityStatus: res.capacityStatus,
          excessUnitMinutes: excess, overloadedClockMinutes: res.totals.overloadedClockMinutes,
          peakExcessPct: res.totals.peakExcessPct, conflictCount: conflicts.length,
          conflictTaskKeys: [...new Set(conflictTaskKeys)], conflictProjectIds: [...new Set(conflictProjectIds)],
          unavailable, zeroCapacity: res.totals.capacityUnitMinutes <= CAPACITY_EPSILON,
          allImmovable: conflicts.length > 0 && conflictTaskKeys.length > 0 && allImmovable,
        });
      }
    }
    for (const r of sharedExcessByResource) {
      if (r.excessUnitMinutes > CAPACITY_EPSILON) {
        countError({
          code: 'shared-overload', severity: 'error',
          resourceId: r.resourceId,
          message: `Sobrecarga compartida residual en «${r.resourceName}»: ${r.excessUnitMinutes.toFixed(2)} %·min, pico +${r.peakExcessPct.toFixed(1)} % en ${r.conflictCount} tramo(s) (${r.conflictProjectIds.join(', ')}).`,
        });
      }
      if (r.unavailable || r.capacityStatus !== 'active') {
        countError({
          code: 'shared-conflict', severity: 'error',
          resourceId: r.resourceId,
          message: `El recurso compartido «${r.resourceName}» no tiene capacidad utilizable (estado: ${r.capacityStatus}) y recibe demanda.`,
        });
      }
    }
  }

  // Local capacity: independent sparse sweep per project for unlinked renewable local resources.
  const localConflicts: LocalCapacityConflict[] = [];
  let localExcess = 0;
  let localOverloadedClock = 0;
  let localPeakExcess = 0;
  if (schedule && schedule.status === 'feasible') {
    for (const prop of input.proposedProjects) {
      const plan = prop.project.professionalPlan;
      if (!plan) continue;
      const basePlan = baselineById.get(prop.projectId)?.project.professionalPlan;
      const recurring = seriesIndex(basePlan ?? plan);
      const effectivePlan = effectiveByProject.get(prop.projectId)?.project.professionalPlan ?? plan;
      const linkLocalIds = new Set(input.resourceLinks.filter((l) => l.status === 'valid' && l.projectId === prop.projectId).map((l) => l.localResourceId));
      const calendars = calendarsByProject.get(prop.projectId) ?? new CalendarIndex(plan.timeZone, plan.calendars);
      const summaries = new Set(plan.tasks.flatMap((t) => (t.parentId ? [t.parentId] : [])));
      const timings = schedule.timings.filter((t) => t.projectId === prop.projectId);
      for (const resource of effectivePlan.resources) {
        if (resource.kind === 'material') continue;
        if (linkLocalIds.has(resource.id)) continue; // linked resources are governed by shared authority
        // Collect demand events.
        type Ev = { at: number; cap?: number; dem?: number; taskKey?: string; immovable?: boolean };
        const events: Ev[] = [];
        for (const task of plan.tasks) {
          if (summaries.has(task.id)) continue;
          const timing = timings.find((t) => t.taskId === task.id);
          if (!timing) continue;
          for (const asg of task.assignments) {
            if (asg.resourceId !== resource.id) continue;
            const segments = asg.contour
              ? expandAssignmentDemandSegments(
                  timing.segments.map((s) => ({ start: s.start, end: s.end })),
                  asg.amount,
                  asg.contour,
                  { omitZero: true },
                )
              : timing.segments.map((s) => ({ start: s.start, end: s.end, amountPct: asg.amount }));
            const immovable = isProtectedTask(prop, plan, task, protectedProjects, protectedTasks, recurring, policy)
              || (policy.window ? (timing.end <= policy.window.start || timing.start >= policy.window.end) : false);
            const taskKey = taskNodeKey(prop.projectId, task.id);
            for (const s of segments) {
              if (s.end <= s.start || s.amountPct <= CAPACITY_EPSILON) continue;
              events.push({ at: s.start, dem: s.amountPct, taskKey, immovable }, { at: s.end, dem: -s.amountPct, taskKey, immovable });
            }
          }
        }
        if (!events.length) continue;
        let minAt = Infinity;
        let maxAt = -Infinity;
        for (const e of events) { if (e.at < minAt) minAt = e.at; if (e.at > maxAt) maxAt = e.at; }
        // Capacity events in [floorDay, ceilDay) of the demand span.
        const firstDay = Math.floor(minAt / MINUTES_PER_DAY);
        const lastDay = Math.floor((maxAt - 1) / MINUTES_PER_DAY);
        let capacityTotal = 0;
        for (let day = firstDay; day <= lastDay; day++) {
          for (const w of calendars.capacity(resource, plan.calendarId, day)) {
            if (w.end <= w.start || w.capacityPct <= CAPACITY_EPSILON) continue;
            capacityTotal += w.capacityPct;
            events.push({ at: w.start, cap: w.capacityPct }, { at: w.end, cap: -w.capacityPct });
          }
        }
        events.sort((a, b) => a.at - b.at);
        const active = new Map<string, { amt: number; immovable: boolean }>();
        let cap = 0;
        let dem = 0;
        let resExcess = 0;
        let resPeak = 0;
        let allImmovable = true;
        let hasConflict = false;
        for (let i = 0; i < events.length;) {
          const at = events[i]!.at;
          do {
            const e = events[i++]!;
            if (e.cap !== undefined) cap += e.cap;
            if (e.dem !== undefined && e.taskKey) {
              dem += e.dem;
              const cur = active.get(e.taskKey) ?? { amt: 0, immovable: e.immovable === true };
              cur.amt += e.dem;
              if (e.immovable) cur.immovable = true;
              if (cur.amt <= CAPACITY_EPSILON) active.delete(e.taskKey);
              else active.set(e.taskKey, cur);
            }
          } while (events[i]?.at === at);
          if (Math.abs(cap) < CAPACITY_EPSILON) cap = 0;
          if (!active.size || Math.abs(dem) < CAPACITY_EPSILON) dem = 0;
          const end = events[i]?.at;
          if (end === undefined || end <= at) continue;
          const excess = Math.max(0, dem - cap);
          if (excess > CAPACITY_EPSILON) {
            hasConflict = true;
            const dt = end - at;
            const ex = (dt * excess) / 100;
            resExcess += ex;
            if (excess > resPeak) resPeak = excess;
            const taskKeys = [...active.keys()].sort();
            if (taskKeys.some((k) => active.get(k)?.immovable !== true)) allImmovable = false;
            localConflicts.push({
              projectId: prop.projectId,
              resourceId: resource.id,
              resourceName: resource.name,
              start: at,
              end,
              capacityPct: cap,
              demandPct: dem,
              excessPct: excess,
              excessUnitMinutes: ex,
              taskKeys,
              allImmovable: taskKeys.length > 0 && taskKeys.every((k) => active.get(k)?.immovable === true),
              capacityZero: capacityTotal <= CAPACITY_EPSILON,
            });
          }
        }
        if (hasConflict) {
          localExcess += resExcess;
          if (resPeak > localPeakExcess) localPeakExcess = resPeak;
          const conflictSpan = localConflicts.filter((c) => c.projectId === prop.projectId && c.resourceId === resource.id);
          if (conflictSpan.length) {
            const minS = Math.min(...conflictSpan.map((c) => c.start));
            const maxE = Math.max(...conflictSpan.map((c) => c.end));
            void minS; void maxE;
          }
          countError({
            code: 'local-overload', severity: 'error', projectId: prop.projectId, resourceId: resource.id,
            message: `Sobrecarga residual en el recurso local «${resource.name}» de '${prop.project.name}': ${resExcess.toFixed(2)} %·min, pico +${resPeak.toFixed(1)} %.`,
          });
        }
        void allImmovable;
      }
    }
    // Overloaded clock minutes (chronological union per resource/project).
    const spanByKey = new Map<string, Interval[]>();
    for (const c of localConflicts) {
      const k = `${c.projectId}#${c.resourceId}`;
      const arr = spanByKey.get(k) ?? [];
      arr.push({ start: c.start, end: c.end });
      spanByKey.set(k, arr);
    }
    for (const arr of spanByKey.values()) {
      arr.sort((a, b) => a.start - b.start);
      let curStart = -Infinity;
      let curEnd = -Infinity;
      for (const iv of arr) {
        if (iv.start > curEnd) {
          if (curEnd > curStart) localOverloadedClock += curEnd - curStart;
          curStart = iv.start; curEnd = iv.end;
        } else if (iv.end > curEnd) curEnd = iv.end;
      }
      if (curEnd > curStart) localOverloadedClock += curEnd - curStart;
    }
  }

  if (sharedIncompat.length > 0 && !issues.some((i) => i.code === 'incompatible-refs')) {
    for (const inc of sharedIncompat.slice(0, 12)) {
      countError({ code: 'incompatible-refs', severity: 'error', message: `Enlace '${inc.linkId}' incompatible (${inc.code}): ${inc.detail}`, projectId: inc.projectId, linkId: inc.linkId, resourceId: inc.sharedResourceId });
    }
  }

  // -------------------------------------------------------------------------
  // 7. Status & blocking reasons
  // -------------------------------------------------------------------------
  const errors = issues.filter((i) => i.severity === 'error');
  const capacityCodes = new Set<GlobalVerificationIssueCode>(['shared-overload', 'shared-conflict', 'local-overload']);
  const onlyCapacity = errors.length > 0 && errors.every((e) => capacityCodes.has(e.code));

  let status: GlobalVerificationStatus;
  if (canceled) status = 'cancelled';
  else if (budgetHit) status = 'budget-exhausted';
  else if (sharedIncompat.length > 0 || issues.some((i) => i.code === 'incompatible-refs')) status = 'incompatible-refs';
  else if (unsupported) status = 'technical-limit';
  else if (schedule?.status === 'cycle' || schedule?.status === 'infeasible') status = 'infeasible-under-policy';
  else if (schedule?.status === 'limit-exceeded') status = 'technical-limit';
  else if (schedule?.status === 'canceled') status = 'cancelled';
  else if (!schedule) status = schedule ? 'infeasible-under-policy' : 'no-solution-found';
  else if (errors.length === 0) status = 'verified-feasible';
  else if (onlyCapacity) {
    // Capacity residual: decide policy-infeasible vs heuristic failure.
    const sharedBlocked = sharedExcessByResource.every((r) => r.allImmovable || r.zeroCapacity || r.unavailable || r.capacityStatus !== 'active');
    const localBlocked = localConflicts.every((c) => c.allImmovable || c.capacityZero);
    const allConflictsBlocked = sharedBlocked && localBlocked;
    if (allConflictsBlocked) status = 'infeasible-under-policy';
    else if (appliedChanges) status = 'partial';
    else status = 'no-solution-found';
  } else {
    status = 'infeasible-under-policy';
  }

  for (const e of errors) {
    if (blockingReasons.length >= 16) break;
    blockingReasons.push(e.message);
  }
  if (status === 'infeasible-under-policy' && blockingReasons.length === 0 && schedule?.conflicts.length) {
    for (const c of schedule.conflicts as MultiProjectConflict[]) {
      if (c.severity === 'error' && blockingReasons.length < 16) blockingReasons.push(c.message);
    }
  }

  return {
    ok: status === 'verified-feasible',
    status,
    issues,
    schedule,
    analytics,
    incompatibleRefs: sharedIncompat.sort((a, b) => a.linkId.localeCompare(b.linkId) || a.code.localeCompare(b.code)),
    metrics: {
      sharedExcessUnitMinutes: +sharedExcess.toFixed(4),
      sharedOverloadedClockMinutes: sharedOverloadedClock,
      sharedPeakExcessPct: +sharedPeakExcess.toFixed(4),
      localExcessUnitMinutes: +localExcess.toFixed(4),
      localOverloadedClockMinutes: localOverloadedClock,
      localPeakExcessPct: +localPeakExcess.toFixed(4),
      sharedConflictCount,
      localConflictCount: localConflicts.length,
      sharedUnavailableCount: sharedUnavailable,
    },
    blockingReasons,
    checkedTasks,
    protectedTasksChecked,
    localConflicts,
    appliedChanges,
    diagnostics: {
      durationMs: Number((nowMs() - startedAt).toFixed(2)),
      effectiveWindowCount: projection.windowCount,
    },
  };
}

/** Convenience: decodes a qualified task key to its project/task parts. */
export function taskKeyParts(key: string): { projectId: string; taskId: string } | null {
  const ref = decodeRefKey(key);
  if (!ref || ref.kind !== 'task') return null;
  return { projectId: ref.projectId, taskId: ref.taskId };
}

/** Encodes a task reference for protectedTaskKeys policies. */
export function qualifiedTaskKey(projectId: string, taskId: string): string {
  return encodeRefKey({ kind: 'task', projectId, lineage: null, taskId });
}
