// CHR-206-C C3: Global leveler over the joint multi-project graph (CHR-206-B) and shared pools.
//
// Design:
// - Heuristic Serial Schedule Generation Scheme (Serial SGS) over the UNION of every included
//   project's leaf tasks, honouring internal + active external dependencies (FS/SS/FF/SF with
//   working/elapsed lag bases and source/target calendars), task/project calendars and the
//   authoritative SHARED resource calendars (pool clock, never the stale local copy).
// - Capacity is counted ONCE per shared resource; demand comes from every validly linked
//   project's local assignments (amounts, contours, ignoreCalendar). Local unlinked renewable
//   resources keep their own per-project profile. Materials are not interval capacity.
// - Fixed blockers (protected projects/tasks, manual dates, hard constraints, ALAP, recurring
//   slots, tasks outside the window) are placed first from the reference schedule and cannot
//   be moved by this run.
// - Decisions are expressed as `leveledStart` bounds and optional leveling-authored TaskCuts
//   on a copy of each affected plan. After every round the candidate is re-scheduled with
//   `scheduleMultiProject` and verified by the INDEPENDENT verifier (`pool-verifier.ts`).
// - Statuses are honest: heuristic failure is never reported as proven infeasibility, and no
//   optimality is claimed (only evaluations of the candidates actually tried).
// - Forward direction only: backward/mixed plans, inverse bounds (leveledEnd) and legacy day
//   engines are blocked as `technical-limit`; invalid resource links block as `incompatible-refs`.
// - Never mutates its inputs; deterministic for fixed inputs (no randomness).

import type { ExternalDependencyRecord } from './portfolio-types.js';
import { scheduleMultiProject, taskNodeKey, type MultiProjectInputProject } from './portfolio-scheduler.js';
import {
  buildAnalyticsProjects,
  buildEffectiveProjects,
  emptyCalendarView,
  poolCalendarView,
} from './pool-projection.js';
import {
  computeSharedPoolAnalytics,
  type PoolIncompatibleRef,
  type SharedPoolAnalyticsResult,
} from './pool-capacity.js';
import {
  sharedResourceAsMinuteResource,
  type PoolResourceGroupRecord,
  type ResourceLinkRecord,
  type ResourcePoolRecord,
  type SharedResourceRecord,
} from './pool-types.js';
import { CalendarIndex, intersectIntervals, WorkAxis } from './professional-calendar.js';
import { CAPACITY_EPSILON, SparseResourceProfile } from './professional-capacity.js';
import { earliestWithCuts, placeWithCuts, type SplitAxis, type SplitPlacement } from './professional-splits.js';
import { seriesIndex } from './recurrence-model.js';
import {
  verifyGlobalLeveling,
  type GlobalVerificationIssue,
  type GlobalVerificationPolicy,
  type GlobalVerificationStatus,
} from './pool-verifier.js';
import type { ChronosProject } from './types.js';
import {
  HORIZON_MINUTES,
  MAX_CUTS_PER_TASK,
  MAX_INSTANT,
  MIN_INSTANT,
  MINUTES_PER_DAY,
  engineForPlan,
  planningFloor,
  planningOrigin,
  type Interval,
  type LevelingDecision,
  type LevelingRecord,
  type MinuteResource,
  type MinuteTask,
  type ProfessionalPlan,
  type ResourceContour,
  type TaskCut,
} from './professional-types.js';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface ProjectPriorityContext {
  /** Portfolio organizational priority (0..1000, higher = more important). */
  portfolioPriority?: number;
  /** Program organizational priority (0..1000, higher = more important). */
  programPriority?: number;
  /** Project membership organizational priority (0..1000, higher = more important). */
  projectPriority?: number;
}

export interface GlobalLevelingPolicy {
  /** 'auto' behaves as 'forward'; backward is rejected as technical-limit. */
  direction: 'auto' | 'forward';
  respectPriority: boolean;
  allowSplits: boolean;
  maxSplitsPerTask: number;
  minSegmentMinutes: number;
  minGapMinutes: number;
  splitVsDelay: 'delay-first' | 'split-first';
  protectManual: boolean;
  protectHardConstraints: boolean;
  protectedProjectIds: string[];
  /** Qualified task keys (encodeRefKey kind 'task'). */
  protectedTaskKeys: string[];
  /** Tasks entirely outside this window are fixed blockers (null = no window). */
  window: Interval | null;
  timeBudgetMs: number;
  /** Optional deterministic work budget (candidate-placement steps). null = derived from graph size. */
  maxSteps: number | null;
  maxRounds: number;
  /** Maximum candidate alternatives to evaluate (primary included). */
  maxAttempts: number;
  evaluateAlternatives: boolean;
}

export const DEFAULT_GLOBAL_LEVELING_POLICY: GlobalLevelingPolicy = {
  direction: 'auto',
  respectPriority: true,
  allowSplits: false,
  maxSplitsPerTask: 2,
  minSegmentMinutes: 60,
  minGapMinutes: 15,
  splitVsDelay: 'delay-first',
  protectManual: true,
  protectHardConstraints: true,
  protectedProjectIds: [],
  protectedTaskKeys: [],
  window: null,
  timeBudgetMs: 6000,
  maxSteps: null,
  maxRounds: 6,
  maxAttempts: 4,
  evaluateAlternatives: true,
};

export interface GlobalLevelingInput {
  projects: readonly MultiProjectInputProject[];
  externalLinks: readonly ExternalDependencyRecord[];
  pools: readonly ResourcePoolRecord[];
  sharedResources: readonly SharedResourceRecord[];
  poolGroups?: readonly PoolResourceGroupRecord[];
  resourceLinks: readonly ResourceLinkRecord[];
  policy?: Partial<GlobalLevelingPolicy>;
  priorityContexts?: Readonly<Record<string, ProjectPriorityContext>>;
  sourceRevisions?: Readonly<Record<string, number>>;
  runId?: string;
  /** Deterministic timestamp override for reproducible proposals/tests. */
  nowIso?: string;
  shouldCancel?: () => boolean;
  onProgress?: (phase: string, pct: number, detail?: Record<string, unknown>) => void;
}

export interface GlobalLevelingDecision {
  taskId: string;
  projectId: string;
  taskKey: string;
  boundKind: 'startNotBefore';
  boundAt: number;
  previousLeveledStart?: number;
  createdCutIds?: string[];
  reason: string;
  blockerResourceIds: string[];
  blockerTaskKeys: string[];
}

export interface GlobalLevelingProposedUpdate {
  projectId: string;
  expectedRevision: number;
  expectedLineage: string | null;
  project: ChronosProject;
}

export interface GlobalLevelingMetrics {
  sharedExcessUnitMinutes: number;
  localExcessUnitMinutes: number;
  sharedOverloadedClockMinutes: number;
  localOverloadedClockMinutes: number;
  sharedPeakExcessPct: number;
  localPeakExcessPct: number;
  sharedConflictCount: number;
  localConflictCount: number;
}

export type GlobalLevelingAlternativeId = 'policy' | 'with-splits' | 'without-splits' | 'no-priority';

export interface GlobalLevelingAlternative {
  id: GlobalLevelingAlternativeId;
  label: string;
  respectPriority: boolean;
  allowSplits: boolean;
  splitVsDelay: 'delay-first' | 'split-first';
  status: GlobalVerificationStatus;
  feasible: boolean;
  proposedUpdates: GlobalLevelingProposedUpdate[];
  decisions: GlobalLevelingDecision[];
  splitCount: number;
  movedTaskCount: number;
  rounds: number;
  metrics: GlobalLevelingMetrics;
  blockingReasons: string[];
  issues: GlobalVerificationIssue[];
  durationMs: number;
}

export interface GlobalLevelingResult {
  status: GlobalVerificationStatus;
  /** Heuristic method: never an optimality proof. */
  heuristic: true;
  optimalityClaim: false;
  algorithm: 'global-serial-sgs/v1';
  runId: string;
  generatedAt: string;
  projectVector: Array<{ projectId: string; revision: number; lineage: string | null }>;
  alternatives: GlobalLevelingAlternative[];
  paretoFrontIds: GlobalLevelingAlternativeId[];
  selectedAlternativeId: GlobalLevelingAlternativeId | null;
  proposedUpdates: GlobalLevelingProposedUpdate[];
  decisions: GlobalLevelingDecision[];
  before: GlobalLevelingMetrics;
  after: GlobalLevelingMetrics | null;
  verificationStatus: GlobalVerificationStatus | null;
  verificationIssues: GlobalVerificationIssue[];
  verificationBlockingReasons: string[];
  incompatibleRefs: PoolIncompatibleRef[];
  unsupportedReasons: string[];
  protectedTasks: string[];
  warnings: string[];
  notes: string[];
  diagnostics: {
    durationMs: number;
    evaluatedAlternatives: number;
    projects: number;
    tasks: number;
    profiles: number;
    daysVisited: number;
  };
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

const HARD_CONSTRAINTS = new Set(['MSO', 'MFO', 'SNLT', 'FNLT']);
const nowMs = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());
const MAX_TRIES_PER_TASK = 400;

function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

function effectiveDurationIndependent(task: MinuteTask, resources: ReadonlyMap<string, MinuteResource>): number | null {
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

interface ProjectRuntime {
  projectId: string;
  input: MultiProjectInputProject;
  effectivePlan: ProfessionalPlan;
  calendars: CalendarIndex;
  projectAxis: WorkAxis;
  lower: number;
  upper: number;
  floor: number;
  origin: number;
  resourcesById: Map<string, MinuteResource>;
  axisByKey: Map<string, WorkAxis>;
  axesCache: Map<string, SplitAxis | null>;
  summaries: Set<string>;
  recurring: ReturnType<typeof seriesIndex>;
}

interface GEdge {
  id: string;
  scope: 'internal' | 'external';
  fromKey: string;
  toKey: string;
  fromStart: boolean;
  toStart: boolean;
  basis: 'working' | 'elapsed';
  lagMinutes: number;
  lagProjectId: string;
}

interface NodeInfo {
  key: string;
  projectId: string;
  taskId: string;
  rt: ProjectRuntime;
  immovable: boolean;
  immovableReason: string;
}

interface CapacityAlloc {
  profileKey: string;
  amount: number;
  contour?: ResourceContour;
}

interface ProfileSpec {
  key: string;
  scope: 'shared' | 'local';
  projectId: string | null;
  resourceId: string;
  base: SparseResourceProfile;
}

interface BlockerInfo {
  resourceIds: string[];
  taskKeys: string[];
  resourceName: string;
  taskTitle: string;
}

interface DecisionState {
  boundAt: number;
  reason: string;
  blockerResourceIds: string[];
  blockerTaskKeys: string[];
}

interface VariantSpec {
  id: GlobalLevelingAlternativeId;
  label: string;
  respectPriority: boolean;
  allowSplits: boolean;
  splitVsDelay: 'delay-first' | 'split-first';
}

const EMPTY_METRICS: GlobalLevelingMetrics = {
  sharedExcessUnitMinutes: 0,
  localExcessUnitMinutes: 0,
  sharedOverloadedClockMinutes: 0,
  localOverloadedClockMinutes: 0,
  sharedPeakExcessPct: 0,
  localPeakExcessPct: 0,
  sharedConflictCount: 0,
  localConflictCount: 0,
};

function metricsFromAnalytics(analytics: SharedPoolAnalyticsResult): GlobalLevelingMetrics {
  return {
    sharedExcessUnitMinutes: +analytics.totals.excessUnitMinutes.toFixed(4),
    localExcessUnitMinutes: 0,
    sharedOverloadedClockMinutes: analytics.totals.overloadedClockMinutes,
    localOverloadedClockMinutes: 0,
    sharedPeakExcessPct: +analytics.totals.peakExcessPct.toFixed(4),
    localPeakExcessPct: 0,
    sharedConflictCount: analytics.resources.reduce((n, r) => n + r.conflicts.length, 0),
    localConflictCount: 0,
  };
}

/**
 * Leveler-independent link resolution for capacity mapping (mirrors C2 `resolveLinks` for
 * valid links only). Invalid/stale/suspended links never redirect demand to another resource.
 */
interface ResolvedLink {
  link: ResourceLinkRecord;
  shared: SharedResourceRecord;
  pool: ResourcePoolRecord;
}

function resolveValidLinks(
  input: GlobalLevelingInput,
  projectIds: ReadonlySet<string>,
): Map<string, ResolvedLink> {
  const sharedById = new Map(input.sharedResources.map((r) => [r.id, r]));
  const poolById = new Map(input.pools.map((p) => [p.id, p]));
  const projectById = new Map(input.projects.map((p) => [p.projectId, p]));
  const out = new Map<string, ResolvedLink>();
  const seenLocal = new Set<string>();
  const seenShared = new Set<string>();
  const sorted = [...input.resourceLinks].sort((a, b) => a.id.localeCompare(b.id));
  for (const link of sorted) {
    if (link.status !== 'valid') continue;
    if (!projectIds.has(link.projectId)) continue;
    const shared = sharedById.get(link.sharedResourceId);
    if (!shared) continue;
    const pool = poolById.get(shared.poolId);
    if (!pool || !poolById.has(link.poolId)) continue;
    const project = projectById.get(link.projectId);
    const local = project?.project.professionalPlan?.resources.find((r) => r.id === link.localResourceId);
    if (!local || local.kind !== shared.kind) continue;
    const localKey = `${link.projectId}\u0000${link.localResourceId}`;
    const sharedKey = `${link.projectId}\u0000${link.sharedResourceId}`;
    if (seenLocal.has(localKey) || seenShared.has(sharedKey)) continue;
    seenLocal.add(localKey);
    seenShared.add(sharedKey);
    out.set(localKey, { link, shared, pool });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Main entry
// ---------------------------------------------------------------------------

/**
 * Runs the global Serial SGS leveler. Pure: never mutates `input` or any record inside it.
 */
export function levelGlobalSharedResources(input: GlobalLevelingInput): GlobalLevelingResult {
  const tStart = nowMs();
  const policy: GlobalLevelingPolicy = { ...DEFAULT_GLOBAL_LEVELING_POLICY, ...(input.policy ?? {}) };
  const runId = input.runId && input.runId.trim() ? input.runId.trim().slice(0, 80) : `glev-${input.projects.length}p-${Date.now().toString(36)}`;
  const isCancelled = input.shouldCancel ?? (() => false);
  const generatedAt = input.nowIso ?? new Date().toISOString();
  const deadline = tStart + Math.max(1, policy.timeBudgetMs);
  const warnings: string[] = [];
  const notes: string[] = [];
  const unsupportedReasons: string[] = [];
  const projectVector = input.projects.map((p) => ({ projectId: p.projectId, revision: p.revision, lineage: p.lineage }));
  const projectsById = new Map(input.projects.map((p) => [p.projectId, p]));

  const earlyExit = (
    status: GlobalVerificationStatus,
    extra: Partial<GlobalLevelingResult> = {},
  ): GlobalLevelingResult => ({
    status,
    heuristic: true,
    optimalityClaim: false,
    algorithm: 'global-serial-sgs/v1',
    runId,
    generatedAt,
    projectVector,
    alternatives: [],
    paretoFrontIds: [],
    selectedAlternativeId: null,
    proposedUpdates: [],
    decisions: [],
    before: EMPTY_METRICS,
    after: null,
    verificationStatus: null,
    verificationIssues: [],
    verificationBlockingReasons: [],
    incompatibleRefs: [],
    unsupportedReasons,
    protectedTasks: [],
    warnings,
    notes,
    diagnostics: {
      durationMs: Number((nowMs() - tStart).toFixed(2)),
      evaluatedAlternatives: 0,
      projects: input.projects.length,
      tasks: 0,
      profiles: 0,
      daysVisited: 0,
    },
    ...extra,
  });

  if (isCancelled()) {
    return earlyExit('cancelled', { notes: ['Ejecución cancelada antes de comenzar.'] });
  }

  // -------------------------------------------------------------------------
  // 1. Unsupported combinations & baseline sanity
  // -------------------------------------------------------------------------
  let unsupportedFound = false;
  for (const p of input.projects) {
    const plan = p.project.professionalPlan;
    if (!plan) {
      unsupportedReasons.push(`El proyecto '${p.project.name}' no usa el motor de minutos (working-minutes): no se puede nivelar globalmente.`);
      unsupportedFound = true;
      continue;
    }
    if (plan.backward) {
      unsupportedReasons.push(`El proyecto '${p.project.name}' usa planificación inversa; la nivelación global solo admite dirección directa.`);
      unsupportedFound = true;
    }
    if (plan.tasks.some((t) => t.leveledEnd !== undefined)) {
      unsupportedReasons.push(`El proyecto '${p.project.name}' contiene topes inversos de nivelación (leveledEnd), fuera del alcance de la nivelación global.`);
      unsupportedFound = true;
    }
  }
  if (unsupportedFound) {
    return earlyExit('technical-limit', {
      notes: ['Combinación no soportada por la nivelación global; no se ha aproximado ni modificado ningún plan.'],
    });
  }
  const supportedProjects = input.projects.filter((p) => p.project.professionalPlan !== undefined);
  if (supportedProjects.length === 0) {
    unsupportedReasons.push('No hay proyectos con motor de minutos para nivelar.');
    return earlyExit('technical-limit');
  }

  // -------------------------------------------------------------------------
  // 2. Effective projection (shared authority) + incompatible references
  // -------------------------------------------------------------------------
  const projection = buildEffectiveProjects(input.projects, input.pools, input.sharedResources, input.resourceLinks);
  const effectiveProjects = projection.projects;

  // Baseline schedule on the effective views (shared clock is authoritative for linked resources).
  let baselineSchedule;
  try {
    baselineSchedule = scheduleMultiProject(effectiveProjects, input.externalLinks, {
      strictLinks: true,
      shouldCancel: isCancelled,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return earlyExit(/cancel/i.test(msg) ? 'cancelled' : 'technical-limit', {
      notes: [`La planificación conjunta de referencia falló: ${msg}`],
    });
  }

  if (baselineSchedule.status === 'canceled') {
    return earlyExit('cancelled', { notes: ['Ejecución cancelada durante la planificación conjunta de referencia.'] });
  }
  if (baselineSchedule.status === 'cycle') {
    return earlyExit('infeasible-under-policy', {
      verificationBlockingReasons: [baselineSchedule.cycle?.message ?? 'El grafo conjunto contiene un ciclo de dependencias.'],
      notes: ['Existe un ciclo de dependencias entre proyectos; resuélvalo antes de nivelar.'],
    });
  }
  if (baselineSchedule.status !== 'feasible') {
    const errorConflicts = baselineSchedule.conflicts.filter((c) => c.severity === 'error').map((c) => c.message);
    const limit = baselineSchedule.status === 'limit-exceeded' || baselineSchedule.conflicts.some((c) => c.kind === 'unsupported' || c.kind === 'broken-link');
    return earlyExit(limit ? 'technical-limit' : 'infeasible-under-policy', {
      verificationBlockingReasons: errorConflicts.slice(0, 16),
      notes: ['La planificación conjunta de referencia no es factible; corrija primero los conflictos temporales.'],
    });
  }

  // Baseline analytics on effective views.
  let baselineAnalytics: SharedPoolAnalyticsResult;
  try {
    baselineAnalytics = computeSharedPoolAnalytics({
      pools: input.pools,
      resources: input.sharedResources,
      groups: input.poolGroups ?? [],
      links: input.resourceLinks.map((l) => ({
        id: l.id, projectId: l.projectId, localResourceId: l.localResourceId, poolId: l.poolId,
        sharedResourceId: l.sharedResourceId, status: l.status, statusReason: l.statusReason, localLabel: l.localLabel,
      })),
      projects: buildAnalyticsProjects(effectiveProjects, baselineSchedule),
      scale: 'day',
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return earlyExit('technical-limit', { notes: [`No se pudo analizar la capacidad compartida de referencia: ${msg}`] });
  }

  const incompatibleRefs: PoolIncompatibleRef[] = [...baselineAnalytics.incompatibleRefs, ...projection.incompatible];
  // De-duplicate by link+code.
  const seenIncompat = new Set<string>();
  const incompatibleUnique = incompatibleRefs.filter((inc) => {
    const k = `${inc.linkId}\u0000${inc.code}`;
    if (seenIncompat.has(k)) return false;
    seenIncompat.add(k);
    return true;
  }).sort((a, b) => a.linkId.localeCompare(b.linkId) || a.code.localeCompare(b.code));

  if (incompatibleUnique.length > 0) {
    return earlyExit('incompatible-refs', {
      incompatibleRefs: incompatibleUnique,
      notes: ['Existen referencias de recurso inválidas (enlaces suspendidos, obsoletos, rotos o sin calendario). Resuélvalas explícitamente antes de nivelar; no se reutiliza capacidad antigua.'],
    });
  }

  const beforeMetrics = metricsFromAnalytics(baselineAnalytics);
  // Local (unlinked) renewable capacity is not part of the shared-pool analytics; measure the
  // baseline local excess with the same independent verifier so 'before' never hides it.
  if (baselineSchedule.status === 'feasible') {
    try {
      const baselineVerification = verifyGlobalLeveling({
        baselineProjects: input.projects,
        proposedProjects: input.projects,
        externalLinks: input.externalLinks,
        pools: input.pools,
        sharedResources: input.sharedResources,
        poolGroups: input.poolGroups ?? [],
        resourceLinks: input.resourceLinks,
        policy: {
          protectedProjectIds: policy.protectedProjectIds,
          protectedTaskKeys: policy.protectedTaskKeys,
          protectManual: true,
          protectHardConstraints: policy.protectHardConstraints,
          requireZeroSharedExcess: true,
          requireZeroLocalExcess: true,
        },
      });
      if (baselineVerification.schedule?.status === 'feasible') {
        beforeMetrics.localExcessUnitMinutes = baselineVerification.metrics.localExcessUnitMinutes;
        beforeMetrics.localOverloadedClockMinutes = baselineVerification.metrics.localOverloadedClockMinutes;
        beforeMetrics.localPeakExcessPct = baselineVerification.metrics.localPeakExcessPct;
        beforeMetrics.localConflictCount = baselineVerification.metrics.localConflictCount;
      }
    } catch {
      // Keep shared analytics metrics; local excess stays 0 when it cannot be measured.
    }
  }

  // -------------------------------------------------------------------------
  // 3. Runtime contexts (axes, calendars, graphs)
  // -------------------------------------------------------------------------
  let daysVisited = 0;
  const visit = () => { daysVisited++; };

  const runtimesById = new Map<string, ProjectRuntime>();
  let gLower = Infinity;
  let gUpper = -Infinity;
  for (const p of effectiveProjects) {
    const plan = p.project.professionalPlan!;
    const origin = planningOrigin(plan);
    const lower = Math.max(MIN_INSTANT, origin - HORIZON_MINUTES);
    const upper = Math.min(MAX_INSTANT, origin + HORIZON_MINUTES);
    gLower = Math.min(gLower, lower);
    gUpper = Math.max(gUpper, upper);
  }
  if (!Number.isFinite(gLower) || !Number.isFinite(gUpper)) {
    gLower = MIN_INSTANT; gUpper = MAX_INSTANT;
  }

  for (const p of effectiveProjects) {
    const plan = p.project.professionalPlan!;
    const origin = planningOrigin(plan);
    const lower = Math.max(MIN_INSTANT, origin - HORIZON_MINUTES);
    const upper = Math.min(MAX_INSTANT, origin + HORIZON_MINUTES);
    const calendars = new CalendarIndex(plan.timeZone, plan.calendars);
    const projectAxis = new WorkAxis(lower, upper, calendars.calendar(plan.calendarId), visit);
    runtimesById.set(p.projectId, {
      projectId: p.projectId,
      input: p,
      effectivePlan: plan,
      calendars,
      projectAxis,
      lower,
      upper,
      floor: planningFloor(plan),
      origin: plan.start,
      resourcesById: new Map(plan.resources.map((r) => [r.id, r])),
      axisByKey: new Map(),
      axesCache: new Map(),
      summaries: new Set(plan.tasks.flatMap((t) => (t.parentId ? [t.parentId] : []))),
      recurring: seriesIndex(plan),
    });
  }

  const axisForTask = (rt: ProjectRuntime, task: MinuteTask): SplitAxis | null => {
    const cached = rt.axesCache.get(task.id);
    if (cached !== undefined) return cached;
    const renewable = task.assignments
      .map((a) => ({ a, r: rt.resourcesById.get(a.resourceId) }))
      .filter((x): x is { a: MinuteTask['assignments'][number]; r: MinuteResource } => Boolean(x.r && x.r.kind !== 'material'));
    const participants = renewable.filter(({ a }) => !a.ignoreCalendar);
    const ids = [...new Set([rt.effectivePlan.calendarId, ...(task.calendarId ? [task.calendarId] : [])])].sort();
    const cacheKey = JSON.stringify([ids, participants.map((x) => x.r.id).sort(), task.basis]);
    let work = rt.axisByKey.get(cacheKey);
    if (!work) {
      const dayCache = new Map<number, Interval[]>();
      work = new WorkAxis(rt.lower, rt.upper, (day) => {
        const c = dayCache.get(day);
        if (c) return c;
        let ints: Interval[] = [{ start: day * MINUTES_PER_DAY, end: (day + 1) * MINUTES_PER_DAY }];
        if (task.basis === 'working' || participants.length) {
          for (const id of ids) ints = intersectIntervals(ints, rt.calendars.calendar(id)(day));
          for (const { r } of participants) {
            if (!ints.length) break;
            ints = intersectIntervals(ints, rt.calendars.capacity(r, rt.effectivePlan.calendarId, day).filter((x) => x.capacityPct > 0));
          }
        }
        dayCache.set(day, ints);
        return ints;
      }, visit);
      rt.axisByKey.set(cacheKey, work);
    }
    const duration = effectiveDurationIndependent(task, rt.resourcesById);
    const axis: SplitAxis | null = duration === null
      ? null
      : {
          work,
          duration,
          continuous: task.basis === 'elapsed',
          continuousWithoutCalendar: task.basis === 'elapsed' && !participants.length,
        };
    rt.axesCache.set(task.id, axis);
    return axis;
  };

  // Nodes (leaf tasks) and nodes metadata.
  const nodes = new Map<string, NodeInfo>();
  const incoming = new Map<string, GEdge[]>();
  const outgoing = new Map<string, GEdge[]>();
  const protectedProjects = new Set(policy.protectedProjectIds);
  const protectedTaskKeys = new Set(policy.protectedTaskKeys);

  for (const p of supportedProjects) {
    const rt = runtimesById.get(p.projectId)!;
    for (const task of rt.effectivePlan.tasks) {
      if (rt.summaries.has(task.id)) continue;
      const key = taskNodeKey(p.projectId, task.id);
      const recurringSlot = Boolean(rt.recurring.get(task.id)?.slot);
      let immovable = false;
      let immovableReason = '';
      if (protectedProjects.has(p.projectId)) { immovable = true; immovableReason = 'proyecto protegido'; }
      else if (protectedTaskKeys.has(key)) { immovable = true; immovableReason = 'tarea protegida'; }
      else if (task.manual !== null) { immovable = true; immovableReason = 'fechas manuales'; }
      else if (policy.protectHardConstraints && HARD_CONSTRAINTS.has(task.constraint.kind)) { immovable = true; immovableReason = `restricción fuerte ${task.constraint.kind}`; }
      else if (task.constraint.kind === 'ALAP') { immovable = true; immovableReason = 'preferencia ALAP'; }
      else if (recurringSlot) { immovable = true; immovableReason = 'serie recurrente materializada'; }
      else if (policy.window) {
        const t = baselineSchedule.timings.find((x) => x.key === key);
        if (t && (t.end <= policy.window.start || t.start >= policy.window.end)) {
          immovable = true; immovableReason = 'fuera de la ventana de nivelación';
        }
      }
      nodes.set(key, { key, projectId: p.projectId, taskId: task.id, rt, immovable, immovableReason });
      incoming.set(key, []);
      outgoing.set(key, []);
    }
  }

  const addEdge = (edge: GEdge) => {
    if (!incoming.has(edge.toKey) || !outgoing.has(edge.fromKey)) return;
    incoming.get(edge.toKey)!.push(edge);
    outgoing.get(edge.fromKey)!.push(edge);
  };
  for (const p of supportedProjects) {
    const rt = runtimesById.get(p.projectId)!;
    for (const dep of rt.effectivePlan.dependencies) {
      addEdge({
        id: `${p.projectId}:${dep.id}`,
        scope: 'internal',
        fromKey: taskNodeKey(p.projectId, dep.predecessorId),
        toKey: taskNodeKey(p.projectId, dep.successorId),
        fromStart: dep.type[0] === 'S',
        toStart: dep.type[1] === 'S',
        basis: dep.basis,
        lagMinutes: dep.lag,
        lagProjectId: p.projectId,
      });
    }
  }
  for (const link of input.externalLinks) {
    if (link.status !== 'valid') continue;
    const src = supportedProjects.find((p) => p.projectId === link.sourceProjectId);
    const dst = supportedProjects.find((p) => p.projectId === link.targetProjectId);
    if (!src || !dst) continue;
    addEdge({
      id: `ext:${link.id}`,
      scope: 'external',
      fromKey: taskNodeKey(link.sourceProjectId, link.sourceTaskId),
      toKey: taskNodeKey(link.targetProjectId, link.targetTaskId),
      fromStart: link.type[0] === 'S',
      toStart: link.type[1] === 'S',
      basis: link.lagBasis,
      lagMinutes: link.lagMinutes,
      lagProjectId: link.lagCalendar === 'target' ? link.targetProjectId : link.sourceProjectId,
    });
  }

  // -------------------------------------------------------------------------
  // 4. Capacity profiles & allocations
  // -------------------------------------------------------------------------
  const projectIdSet = new Set(supportedProjects.map((p) => p.projectId));
  const resolvedLinks = resolveValidLinks(input, projectIdSet);
  const poolById = new Map(input.pools.map((p) => [p.id, p]));
  const profileSpecs = new Map<string, ProfileSpec>();

  const sharedProfileFor = (shared: SharedResourceRecord): ProfileSpec => {
    const key = `shared#${shared.id}`;
    const existing = profileSpecs.get(key);
    if (existing) return existing;
    const pool = poolById.get(shared.poolId);
    let spec: ProfileSpec;
    if (!pool) {
      const empty = emptyCalendarView('UTC');
      const zeroRes: MinuteResource = { ...sharedResourceAsMinuteResource(shared), capacityPct: 0, availability: [], calendarId: null };
      spec = { key, scope: 'shared', projectId: null, resourceId: shared.id, base: new SparseResourceProfile(zeroRes, empty.calendar, empty.calendarId, gLower, gUpper) };
    } else {
      const active = shared.status === 'active' && shared.active;
      const view = active ? poolCalendarView(shared, pool) : null;
      if (active && view) {
        const minuteResource = sharedResourceAsMinuteResource(shared);
        spec = { key, scope: 'shared', projectId: null, resourceId: shared.id, base: new SparseResourceProfile(minuteResource, view.calendar, view.calendarId, gLower, gUpper) };
      } else {
        // Never leak stale capacity: inactive/suspended/archived or unresolvable calendar => zero capacity.
        const empty = pool ? emptyCalendarView(pool.timeZone) : emptyCalendarView('UTC');
        const zeroRes: MinuteResource = { ...sharedResourceAsMinuteResource(shared), capacityPct: 0, availability: [], calendarId: null };
        spec = { key, scope: 'shared', projectId: null, resourceId: shared.id, base: new SparseResourceProfile(zeroRes, empty.calendar, empty.calendarId, gLower, gUpper) };
      }
    }
    profileSpecs.set(key, spec);
    return spec;
  };

  const localProfileFor = (projectId: string, rt: ProjectRuntime, resource: MinuteResource): ProfileSpec => {
    const key = `local#${projectId}#${resource.id}`;
    const existing = profileSpecs.get(key);
    if (existing) return existing;
    const spec: ProfileSpec = {
      key, scope: 'local', projectId, resourceId: resource.id,
      base: new SparseResourceProfile(resource, rt.calendars, rt.effectivePlan.calendarId, gLower, gUpper),
    };
    profileSpecs.set(key, spec);
    return spec;
  };

  const allocCache = new Map<string, CapacityAlloc[]>();
  const allocsForTask = (node: NodeInfo, task: MinuteTask): CapacityAlloc[] => {
    const cached = allocCache.get(node.key);
    if (cached) return cached;
    const rt = node.rt;
    const result: CapacityAlloc[] = [];
    for (const asg of task.assignments) {
      if (!(asg.amount > 0)) continue;
      const local = rt.resourcesById.get(asg.resourceId);
      if (!local || local.kind === 'material') continue;
      const link = resolvedLinks.get(`${node.projectId}\u0000${asg.resourceId}`);
      let profileKey: string;
      if (link) {
        if (link.shared.kind === 'material' || link.shared.kind !== local.kind) continue;
        profileKey = sharedProfileFor(link.shared).key;
      } else {
        profileKey = localProfileFor(node.projectId, rt, local).key;
      }
      result.push({ profileKey, amount: asg.amount, ...(asg.contour ? { contour: asg.contour } : {}) });
    }
    allocCache.set(node.key, result);
    return result;
  };

  const titleByKey = new Map<string, string>();
  for (const node of nodes.values()) {
    titleByKey.set(node.key, node.rt.effectivePlan.tasks.find((t) => t.id === node.taskId)?.title ?? node.taskId);
  }

  // Original tasks lookup (by qualified key) for previous values and original cuts.
  const originalTaskByKey = new Map<string, MinuteTask>();
  for (const node of nodes.values()) {
    const orig = projectsById.get(node.projectId)?.project.professionalPlan?.tasks.find((t) => t.id === node.taskId);
    if (orig) originalTaskByKey.set(node.key, orig);
  }

  const shiftEdge = (edge: GEdge, value: number): number => {
    if (edge.basis === 'elapsed' || edge.lagMinutes === 0) return value + edge.lagMinutes;
    const rt = runtimesById.get(edge.lagProjectId);
    if (!rt) return Number.NaN;
    return rt.projectAxis.shift(value, edge.lagMinutes) ?? (edge.lagMinutes < 0 ? -Infinity : Infinity);
  };

  // -------------------------------------------------------------------------
  // 5. Priority ordering (Kahn with deterministic priority selection)
  // -------------------------------------------------------------------------
  const baselineTimingByKey = new Map(baselineSchedule.timings.map((t) => [t.key, t]));

  const buildOrder = (respectPriority: boolean): string[] | null => {
    const priorityContext = input.priorityContexts ?? {};
    const ctxOf = (projectId: string): ProjectPriorityContext => priorityContext[projectId] ?? {};
    const taskPriorityOf = (node: NodeInfo): number => {
      const t = originalTaskByKey.get(node.key);
      return t ? t.priority : 50;
    };
    const deadlineOf = (node: NodeInfo): number => {
      const t = originalTaskByKey.get(node.key);
      return t && t.deadline !== null ? t.deadline : Number.POSITIVE_INFINITY;
    };
    const slackOf = (key: string): number => {
      const t = baselineTimingByKey.get(key);
      return t && t.totalFloatMinutes !== null ? t.totalFloatMinutes : Number.POSITIVE_INFINITY;
    };
    const keys = [...nodes.keys()];
    keys.sort((a, b) => {
      const na = nodes.get(a)!;
      const nb = nodes.get(b)!;
      if (respectPriority) {
        const ca = ctxOf(na.projectId);
        const cb = ctxOf(nb.projectId);
        const byPortfolio = (cb.portfolioPriority ?? 0) - (ca.portfolioPriority ?? 0);
        if (byPortfolio !== 0) return byPortfolio;
        const byProgram = (cb.programPriority ?? 0) - (ca.programPriority ?? 0);
        if (byProgram !== 0) return byProgram;
        const byProject = (cb.projectPriority ?? 0) - (ca.projectPriority ?? 0);
        if (byProject !== 0) return byProject;
        const byTask = taskPriorityOf(nb) - taskPriorityOf(na);
        if (byTask !== 0) return byTask;
      }
      const sa = slackOf(a);
      const sb = slackOf(b);
      if (sa !== sb) return sa - sb;
      const da = deadlineOf(na);
      const db = deadlineOf(nb);
      if (da !== db) return da - db;
      return a.localeCompare(b);
    });
    const rank = new Map<string, number>();
    keys.forEach((k, i) => rank.set(k, i));
    const indeg = new Map<string, number>();
    for (const key of keys) indeg.set(key, incoming.get(key)!.length);
    const ready: string[] = keys.filter((k) => indeg.get(k) === 0);
    const order: string[] = [];
    while (ready.length) {
      let best = 0;
      for (let i = 1; i < ready.length; i++) {
        if (rank.get(ready[i]!)! < rank.get(ready[best]!)!) best = i;
      }
      const key = ready.splice(best, 1)[0]!;
      order.push(key);
      for (const e of outgoing.get(key)!) {
        const nd = (indeg.get(e.toKey) ?? 0) - 1;
        indeg.set(e.toKey, nd);
        if (nd === 0) ready.push(e.toKey);
      }
    }
    return order.length === keys.length ? order : null;
  };

  const protectedTasksList: string[] = [...nodes.values()]
    .filter((n) => n.immovable)
    .map((n) => n.key)
    .sort();

  // -------------------------------------------------------------------------
  // 6. Applying decisions to a copy of the plans
  // -------------------------------------------------------------------------
  const applyAttempt = (
    decisionByKey: ReadonlyMap<string, DecisionState>,
    newCutsByKey: ReadonlyMap<string, TaskCut[]>,
  ): MultiProjectInputProject[] => {
    return input.projects.map((proj) => {
      const plan = proj.project.professionalPlan;
      if (!plan) return proj;
      const entries: LevelingDecision[] = [];
      let changed = false;
      const tasks = plan.tasks.map((task) => {
        const key = taskNodeKey(proj.projectId, task.id);
        const dec = decisionByKey.get(key);
        const added = newCutsByKey.get(key) ?? [];
        if (!dec && added.length === 0) return task;
        changed = true;
        const baseCuts = task.cuts ?? [];
        const cuts = added.length > 0 ? [...baseCuts, ...added].sort((a, b) => a.after - b.after) : baseCuts;
        const newStart = dec ? Math.max(planningFloor(plan), dec.boundAt) : task.leveledStart;
        entries.push({
          taskId: task.id,
          boundKind: 'startNotBefore',
          boundAt: newStart ?? task.leveledStart ?? planningFloor(plan),
          ...(task.leveledStart !== undefined ? { previousLeveledStart: task.leveledStart } : {}),
          ...(added.length > 0 ? { createdCutIds: added.map((c) => c.id) } : {}),
          reason: dec
            ? dec.reason
            : 'División automática por contención en recursos compartidos.',
        });
        return {
          ...task,
          ...(newStart !== undefined ? { leveledStart: newStart } : {}),
          ...(cuts.length > 0 ? { cuts } : {}),
        };
      });
      if (!changed) return proj;
      const revision = input.sourceRevisions?.[proj.projectId] ?? proj.revision;
      const leveling: LevelingRecord = {
        runId,
        direction: 'forward',
        appliedAt: generatedAt,
        ...(Number.isFinite(revision) ? { sourceRevision: revision } : {}),
        entries,
      };
      const nextPlan: ProfessionalPlan = { ...plan, tasks, leveling };
      nextPlan.engine = engineForPlan(nextPlan);
      return { ...proj, project: { ...proj.project, professionalPlan: nextPlan } };
    });
  };

  const decisionsToList = (decisionByKey: ReadonlyMap<string, DecisionState>, newCutsByKey: ReadonlyMap<string, TaskCut[]>): GlobalLevelingDecision[] => {
    const out: GlobalLevelingDecision[] = [];
    for (const node of nodes.values()) {
      const dec = decisionByKey.get(node.key);
      const added = newCutsByKey.get(node.key) ?? [];
      if (!dec && added.length === 0) continue;
      const orig = originalTaskByKey.get(node.key);
      out.push({
        taskId: node.taskId,
        projectId: node.projectId,
        taskKey: node.key,
        boundKind: 'startNotBefore',
        boundAt: dec?.boundAt ?? orig?.leveledStart ?? 0,
        ...(orig?.leveledStart !== undefined ? { previousLeveledStart: orig.leveledStart } : {}),
        ...(added.length > 0 ? { createdCutIds: added.map((c) => c.id) } : {}),
        reason: dec?.reason ?? 'División automática por contención en recursos compartidos.',
        blockerResourceIds: dec?.blockerResourceIds ?? [],
        blockerTaskKeys: dec?.blockerTaskKeys ?? [],
      });
    }
    return out;
  };

  const signatureOf = (decisionByKey: ReadonlyMap<string, DecisionState>, newCutsByKey: ReadonlyMap<string, TaskCut[]>): string => {
    const parts: unknown[] = [];
    for (const key of [...nodes.keys()].sort()) {
      const dec = decisionByKey.get(key);
      const cuts = newCutsByKey.get(key) ?? [];
      if (!dec && cuts.length === 0) continue;
      parts.push([key, dec?.boundAt ?? null, cuts.map((c) => [c.id, c.after, c.gap])]);
    }
    return JSON.stringify(parts);
  };

  // -------------------------------------------------------------------------
  // 7. One alternative attempt (SGS rounds + independent verification)
  // -------------------------------------------------------------------------
  /** Progress band [start, start + width] assigned to the variant currently being evaluated. */
  let progressBand = { start: 10, width: 80 };
  const evaluateVariant = (variant: VariantSpec): GlobalLevelingAlternative => {
    const variantStart = nowMs();
    const order = buildOrder(variant.respectPriority);
    if (!order) {
      return {
        id: variant.id, label: variant.label, respectPriority: variant.respectPriority, allowSplits: variant.allowSplits,
        splitVsDelay: variant.splitVsDelay, status: 'infeasible-under-policy', feasible: false, proposedUpdates: [],
        decisions: [], splitCount: 0, movedTaskCount: 0, rounds: 0, metrics: { ...EMPTY_METRICS },
        blockingReasons: ['El grafo conjunto contiene un ciclo de dependencias.'], issues: [], durationMs: 0,
      };
    }

    const verificationPolicy: GlobalVerificationPolicy = {
      protectedProjectIds: policy.protectedProjectIds,
      protectedTaskKeys: policy.protectedTaskKeys,
      protectManual: true,
      protectHardConstraints: policy.protectHardConstraints,
      allowNewSplits: variant.allowSplits,
      maxNewSplitsPerTask: variant.allowSplits ? policy.maxSplitsPerTask : 0,
      minSegmentMinutes: variant.allowSplits ? policy.minSegmentMinutes : null,
      minGapMinutes: variant.allowSplits ? policy.minGapMinutes : null,
      window: policy.window,
      requireZeroSharedExcess: true,
      requireZeroLocalExcess: true,
    };

    let currentSchedule = baselineSchedule;
    const decisionByKey = new Map<string, DecisionState>();
    const newCutsByKey = new Map<string, TaskCut[]>();
    const existingNewCutCount = new Map<string, number>();
    let prevSignature = '';
    let cancelled = false;
    let budgetHit = false;
    let rounds = 0;
    let lastVerification: ReturnType<typeof verifyGlobalLeveling> | null = null;
    let lastCandidate: MultiProjectInputProject[] | null = null;
    let bestVerification: ReturnType<typeof verifyGlobalLeveling> | null = null;
    let bestCandidate: MultiProjectInputProject[] | null = null;
    let bestDecisionByKey: Map<string, DecisionState> | null = null;
    let bestNewCutsByKey: Map<string, TaskCut[]> | null = null;
    let bestScore: [number, number, number, number] | null = null; // [ok, -sharedExcess, -localExcess, -errors]

    const runIdShort = runId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 16);
    const stepCap = policy.maxSteps !== null && Number.isFinite(policy.maxSteps)
      ? Math.max(1, Math.floor(policy.maxSteps))
      : Math.max(4000, nodes.size * 10);

    /** Checks whether segments fit in all capacity profiles; returns worst forward conflict. */
    const checkFit = (
      allocs: readonly CapacityAlloc[],
      profiles: ReadonlyMap<string, SparseResourceProfile>,
      segments: readonly Interval[],
    ): { resourceId: string; resourceName: string; blockerStart: number; blockerEnd: number; blockerTaskIds: string[] } | null => {
      let worst: { resourceId: string; resourceName: string; blockerStart: number; blockerEnd: number; blockerTaskIds: string[] } | null = null;
      for (const alloc of allocs) {
        const prof = profiles.get(alloc.profileKey);
        if (!prof) continue;
        const fit = prof.fits(segments, alloc.amount, alloc.contour);
        if (!fit.ok) {
          if (!worst || fit.blockerEnd > worst.blockerEnd) {
            worst = { resourceId: prof.resource.id, resourceName: prof.resource.name, ...fit };
          }
        }
      }
      return worst;
    };

    const makeBlocker = (conflict: NonNullable<ReturnType<typeof checkFit>>): BlockerInfo => ({
      resourceIds: [conflict.resourceId],
      taskKeys: conflict.blockerTaskIds.slice().sort(),
      resourceName: conflict.resourceName,
      taskTitle: conflict.blockerTaskIds.map((k) => titleByKey.get(k) ?? k).join(', ') || 'capacidad del recurso',
    });

    const axisWorkBefore = (axis: SplitAxis, segs: readonly Interval[], instant: number): number => {
      let acc = 0;
      for (const s of segs) {
        if (s.end <= instant) acc += axis.continuous ? (s.end - s.start) : axis.work.between(s.start, s.end);
        else if (s.start < instant) { acc += axis.continuous ? (instant - s.start) : axis.work.between(s.start, instant); break; }
        else break;
      }
      return Math.round(acc);
    };
    const countWorkingGap = (axis: SplitAxis, start: number, end: number): number => {
      if (end <= start) return 0;
      return Math.round(axis.continuous ? (end - start) : axis.work.between(start, end));
    };

    const makeCutId = (key: string, taskId: string, seq: number, baseCuts: readonly TaskCut[]): string => {
      let n = seq;
      let id = `ac_${runIdShort}_${fnv1a(key)}_${n}`;
      while (baseCuts.some((c) => c.id === id)) { n++; id = `ac_${runIdShort}_${fnv1a(key)}_${n}`; }
      void taskId;
      return id;
    };

    const tryAutoSplit = (
      node: NodeInfo,
      task: MinuteTask,
      axis: SplitAxis,
      allocs: readonly CapacityAlloc[],
      profiles: ReadonlyMap<string, SparseResourceProfile>,
      baseCuts: readonly TaskCut[],
      anchorStart: number,
      bounds: { lowStart: number; lowEnd: number; highStart: number; highEnd: number },
    ): { placement: SplitPlacement; createdCuts: TaskCut[]; blocker: BlockerInfo } | null => {
      if (!variant.allowSplits || policy.maxSplitsPerTask <= 0) return null;
      const minSeg = Math.max(1, Math.round(policy.minSegmentMinutes));
      const minGap = Math.max(1, Math.round(policy.minGapMinutes));
      if (axis.duration < minSeg * 2) return null;
      const alreadyNew = existingNewCutCount.get(node.key) ?? 0;
      const remainingBudget = Math.min(policy.maxSplitsPerTask - alreadyNew, MAX_CUTS_PER_TASK - baseCuts.length);
      if (remainingBudget <= 0) return null;

      const added: TaskCut[] = [];
      let currentCuts = [...baseCuts].sort((a, b) => a.after - b.after);
      let lastBlocker: BlockerInfo | null = null;

      for (let iter = 0; iter < remainingBudget; iter++) {
        const probe = currentCuts.length
          ? earliestWithCuts(axis, currentCuts, { start: anchorStart, end: bounds.lowEnd }, node.rt.projectAxis)
          : placeWithCuts(axis, anchorStart, [], node.rt.projectAxis);
        if (!probe || probe.start < bounds.lowStart || probe.end > bounds.highEnd || probe.start > bounds.highStart || probe.end < bounds.lowEnd) {
          return null;
        }
        const conflict = checkFit(allocs, profiles, probe.segments);
        if (!conflict) {
          return added.length > 0 && lastBlocker
            ? { placement: probe, createdCuts: added, blocker: lastBlocker }
            : null;
        }
        lastBlocker = makeBlocker(conflict);
        const after = axisWorkBefore(axis, probe.segments, conflict.blockerStart);
        const allBounds = [0, ...currentCuts.map((c) => c.after), axis.duration];
        if (allBounds.includes(after)) return null;
        let prevBound = 0;
        let nextBound = axis.duration;
        for (const b of allBounds) {
          if (b < after) prevBound = b;
          else if (b > after) { nextBound = b; break; }
        }
        if (after - prevBound < minSeg || nextBound - after < minSeg) return null;
        const rawGapWorking = countWorkingGap(axis, conflict.blockerStart, conflict.blockerEnd);
        const gapMinutes = Math.max(minGap, rawGapWorking);
        if (gapMinutes > HORIZON_MINUTES) return null;
        const reason = `Pausa automática por contención en ${conflict.resourceName} con «${lastBlocker.taskTitle}».`.slice(0, 300);
        const newCut: TaskCut = {
          id: makeCutId(node.key, task.id, alreadyNew + added.length + 1, [...baseCuts, ...added]),
          after,
          gap: { basis: 'working', minutes: gapMinutes },
          reason,
          origin: {
            kind: 'leveling',
            runId,
            reason,
            createdAfter: after,
            createdGap: { basis: 'working', minutes: gapMinutes },
            taskId: task.id,
          },
        };
        added.push(newCut);
        currentCuts = [...currentCuts, newCut].sort((a, b) => a.after - b.after);
      }

      const finalProbe = currentCuts.length
        ? earliestWithCuts(axis, currentCuts, { start: anchorStart, end: bounds.lowEnd }, node.rt.projectAxis)
        : placeWithCuts(axis, anchorStart, [], node.rt.projectAxis);
      if (!finalProbe || finalProbe.start < bounds.lowStart || finalProbe.end > bounds.highEnd || finalProbe.start > bounds.highStart || finalProbe.end < bounds.lowEnd) {
        return null;
      }
      if (checkFit(allocs, profiles, finalProbe.segments)) return null;
      return added.length > 0 && lastBlocker
        ? { placement: finalProbe, createdCuts: added, blocker: lastBlocker }
        : null;
    };

    const maxRounds = Math.max(1, policy.maxRounds);
    while (rounds < maxRounds) {
      if (isCancelled()) { cancelled = true; break; }
      if (nowMs() > deadline) { budgetHit = true; break; }
      rounds++;
      input.onProgress?.(
        'global-sgs',
        Math.min(95, Math.round(progressBand.start + (Math.min(rounds - 1, maxRounds) / maxRounds) * progressBand.width)),
        { variant: variant.id, round: rounds },
      );

      // Current tasks (original + cumulative decisions of this attempt).
      const candidatePlans = applyAttempt(decisionByKey, newCutsByKey);
      const candidateById = new Map(candidatePlans.map((p) => [p.projectId, p]));
      const timingByKey = new Map(currentSchedule.timings.map((t) => [t.key, t]));

      const profiles = new Map<string, SparseResourceProfile>();
      for (const [key, spec] of profileSpecs) profiles.set(key, spec.base.cloneEmpty());

      const placed = new Map<string, { start: number; end: number; segments: Interval[] }>();
      for (const node of nodes.values()) {
        if (!node.immovable) continue;
        const t = timingByKey.get(node.key);
        if (!t) continue;
        placed.set(node.key, { start: t.start, end: t.end, segments: t.segments });
        const task = candidateById.get(node.projectId)?.project.professionalPlan?.tasks.find((x) => x.id === node.taskId);
        if (!task) continue;
        for (const alloc of allocsForTask(node, task)) {
          const prof = profiles.get(alloc.profileKey);
          if (prof && t.segments.length) prof.reserve(node.key, t.segments, alloc.amount, alloc.contour);
        }
      }

      let passCancelled = false;
      let passBudget = false;
      let steps = 0;

      for (const key of order) {
        if (passCancelled || passBudget) break;
        if (isCancelled()) { passCancelled = true; break; }
        if (nowMs() > deadline) { passBudget = true; break; }
        const node = nodes.get(key)!;
        if (node.immovable) continue;
        const candidateTask = candidateById.get(node.projectId)?.project.professionalPlan?.tasks.find((x) => x.id === node.taskId);
        const baselineTiming = timingByKey.get(key);
        if (!candidateTask || !baselineTiming) continue;
        const axis = axisForTask(node.rt, candidateTask);
        if (!axis) continue;
        const allocs = allocsForTask(node, candidateTask);
        const cuts = candidateTask.cuts ?? [];
        const c = candidateTask.constraint;

        const lowStartBase = Math.max(node.rt.origin, c.kind === 'SNET' || c.kind === 'MSO' || c.kind === 'MFO' ? c.at! : node.rt.origin);
        const lowEndBase = c.kind === 'FNET' || c.kind === 'MFO' ? c.at! : node.rt.origin;
        const highStartBase = c.kind === 'SNLT' || c.kind === 'MSO' ? c.at! : node.rt.upper;
        const highEndBase = Math.min(node.rt.upper, c.kind === 'FNLT' || c.kind === 'MFO' ? c.at! : node.rt.upper);

        let lbStart = lowStartBase;
        let lbEnd = lowEndBase;
        for (const e of incoming.get(key)!) {
          const p = placed.get(e.fromKey) ?? timingByKey.get(e.fromKey);
          if (!p) continue;
          const req = shiftEdge(e, e.fromStart ? p.start : p.end);
          if (!Number.isFinite(req)) continue;
          if (e.toStart) lbStart = Math.max(lbStart, req);
          else lbEnd = Math.max(lbEnd, req);
        }

        let chosen: { start: number; end: number; segments: Interval[] } | null = null;
        let createdCutsThisRound: TaskCut[] | undefined;
        let blockerInfo: BlockerInfo | null = null;

        const bounds = { lowStart: lowStartBase, lowEnd: lowEndBase, highStart: highStartBase, highEnd: highEndBase };

        if (variant.allowSplits && variant.splitVsDelay === 'split-first') {
          const splitRes = tryAutoSplit(node, candidateTask, axis, allocs, profiles, cuts, lbStart, bounds);
          if (splitRes) {
            chosen = { start: splitRes.placement.start, end: splitRes.placement.end, segments: splitRes.placement.segments };
            createdCutsThisRound = splitRes.createdCuts;
            blockerInfo = splitRes.blocker;
          }
        }

        let cursor = lbStart;
        let tries = 0;
        while (!chosen && cursor <= highStartBase && tries++ < MAX_TRIES_PER_TASK && ++steps <= stepCap) {
          if (isCancelled()) { passCancelled = true; break; }
          if (nowMs() > deadline) { passBudget = true; break; }
          const probe = cuts.length
            ? earliestWithCuts(axis, cuts, { start: cursor, end: lbEnd }, node.rt.projectAxis)
            : placeWithCuts(axis, cursor, [], node.rt.projectAxis);
          if (!probe || probe.end > highEndBase || probe.start > highStartBase) break;
          if (probe.end < lbEnd) {
            cursor = probe.start + Math.max(1, lbEnd - probe.end);
            continue;
          }
          const conflict = checkFit(allocs, profiles, probe.segments);
          if (!conflict) {
            chosen = { start: probe.start, end: probe.end, segments: probe.segments };
            break;
          }
          blockerInfo ??= makeBlocker(conflict);
          const stepRight = !cuts.length && probe.segments.length === 1
            ? Math.max(cursor + 1, conflict.blockerEnd)
            : Math.max(cursor + 1, probe.start + Math.max(1, conflict.blockerEnd - conflict.blockerStart));
          cursor = stepRight;
        }
        // Exhausting the deterministic step budget is an honest budget stop, not a silent fallback.
        if (!chosen && !passCancelled && steps > stepCap) passBudget = true;

        if (!chosen && !passCancelled && !passBudget && variant.allowSplits && variant.splitVsDelay === 'delay-first') {
          const splitRes = tryAutoSplit(node, candidateTask, axis, allocs, profiles, cuts, lbStart, bounds);
          if (splitRes) {
            chosen = { start: splitRes.placement.start, end: splitRes.placement.end, segments: splitRes.placement.segments };
            createdCutsThisRound = splitRes.createdCuts;
            blockerInfo = splitRes.blocker;
          }
        }

        if (!chosen && (passCancelled || passBudget)) break;

        if (!chosen) {
          // Keep the reference placement for this round; residual capacity may remain.
          chosen = { start: baselineTiming.start, end: baselineTiming.end, segments: baselineTiming.segments };
        } else {
          const newBound = Math.max(node.rt.floor, chosen.start);
          const orig = originalTaskByKey.get(key);
          const originalBound = orig?.leveledStart;
          // A decision is only real when it differs from the reference placement: the baseline
          // schedule start of the task (which already accounts for the original leveledStart and
          // precedences). Comparing against an undefined original bound created phantom decisions.
          const referenceBound = baselineTimingByKey.get(key)?.start;
          const isNewDecision = referenceBound === undefined ? newBound !== originalBound : newBound !== referenceBound;
          if (createdCutsThisRound && createdCutsThisRound.length > 0) {
            const existing = newCutsByKey.get(key) ?? [];
            newCutsByKey.set(key, [...existing, ...createdCutsThisRound]);
            existingNewCutCount.set(key, (existingNewCutCount.get(key) ?? 0) + createdCutsThisRound.length);
            const totalCuts = (existingNewCutCount.get(key) ?? 0);
            decisionByKey.set(key, {
              boundAt: newBound,
              reason: `Dividida automáticamente (${totalCuts} pausa${totalCuts > 1 ? 's' : ''}) por contención en ${blockerInfo?.resourceName ?? 'recurso'} con «${blockerInfo?.taskTitle ?? 'otra tarea'}».`.slice(0, 300),
              blockerResourceIds: blockerInfo?.resourceIds ?? [],
              blockerTaskKeys: blockerInfo?.taskKeys ?? [],
            });
          } else if (isNewDecision) {
            decisionByKey.set(key, {
              boundAt: newBound,
              reason: blockerInfo
                ? `Desplazada por contención en ${blockerInfo.resourceName} con «${blockerInfo.taskTitle}».`.slice(0, 300)
                : 'Desplazada para respetar capacidad disponible y precedencias.',
              blockerResourceIds: blockerInfo?.resourceIds ?? [],
              blockerTaskKeys: blockerInfo?.taskKeys ?? [],
            });
          } else if (decisionByKey.has(key) && !(newCutsByKey.get(key)?.length)) {
            // Bound is back to the original leveledStart and there are no cuts of our own: no decision needed.
            decisionByKey.delete(key);
          }
        }

        placed.set(key, chosen);
        for (const alloc of allocs) {
          const prof = profiles.get(alloc.profileKey);
          if (prof && chosen.segments.length) prof.reserve(key, chosen.segments, alloc.amount, alloc.contour);
        }
      }

      if (passCancelled || isCancelled()) { cancelled = true; break; }
      if (passBudget || nowMs() > deadline) { budgetHit = true; break; }

      // Verify the candidate with the independent verifier.
      const verification = verifyGlobalLeveling({
        baselineProjects: input.projects,
        proposedProjects: candidatePlans,
        externalLinks: input.externalLinks,
        pools: input.pools,
        sharedResources: input.sharedResources,
        poolGroups: input.poolGroups ?? [],
        resourceLinks: input.resourceLinks,
        policy: verificationPolicy,
        ...(input.shouldCancel ? { shouldCancel: input.shouldCancel } : {}),
      });
      lastVerification = verification;
      lastCandidate = candidatePlans;

      const errors = verification.issues.filter((i) => i.severity === 'error').length;
      const score: [number, number, number, number] = [
        verification.ok ? 1 : 0,
        -verification.metrics.sharedExcessUnitMinutes,
        -verification.metrics.localExcessUnitMinutes,
        -errors,
      ];
      if (!bestScore || score[0] > bestScore[0]
        || (score[0] === bestScore[0] && score[1] > bestScore[1])
        || (score[0] === bestScore[0] && score[1] === bestScore[1] && score[2] > bestScore[2])
        || (score[0] === bestScore[0] && score[1] === bestScore[1] && score[2] === bestScore[2] && score[3] > bestScore[3])) {
        bestScore = score;
        bestVerification = verification;
        bestCandidate = candidatePlans;
        bestDecisionByKey = new Map([...decisionByKey].map(([k, v]) => [k, {
          boundAt: v.boundAt, reason: v.reason,
          blockerResourceIds: [...v.blockerResourceIds], blockerTaskKeys: [...v.blockerTaskKeys],
        }]));
        bestNewCutsByKey = new Map([...newCutsByKey].map(([k, cuts]) => [k, [...cuts]]));
      }

      if (verification.status === 'cancelled') { cancelled = true; break; }
      if (verification.ok) break;

      const signature = signatureOf(decisionByKey, newCutsByKey);
      if (signature === prevSignature) break; // fixed point without improvement
      prevSignature = signature;
      if (!verification.schedule || verification.schedule.status !== 'feasible') break;
      currentSchedule = verification.schedule;

      // No point continuing when the residual conflicts are structurally blocked.
      if (verification.status === 'infeasible-under-policy' && instructionsImpossible(verification)) break;
    }

    const finalVerification = bestVerification ?? lastVerification;
    const finalCandidate = bestCandidate ?? lastCandidate;
    // Decisions must describe the SAME snapshot as the selected candidate.
    const finalDecisionByKey = bestDecisionByKey ?? decisionByKey;
    const finalNewCutsByKey = bestNewCutsByKey ?? newCutsByKey;
    const decisionList = decisionsToList(finalDecisionByKey, finalNewCutsByKey);
    const splitCount = [...finalNewCutsByKey.values()].reduce((n, cuts) => n + cuts.length, 0);
    const movedTaskCount = decisionList.filter((d) => {
      const t = baselineTimingByKey.get(d.taskKey);
      return t ? d.boundAt > t.start : false;
    }).length;

    let status: GlobalVerificationStatus;
    let proposedUpdates: GlobalLevelingProposedUpdate[] = [];
    let metrics: GlobalLevelingMetrics = { ...beforeMetrics };
    let blockingReasons: string[] = [];
    let issues: GlobalVerificationIssue[] = [];

    if (cancelled) {
      status = 'cancelled';
      blockingReasons = ['Ejecución cancelada.'];
    } else if (budgetHit && !finalVerification) {
      status = 'budget-exhausted';
      blockingReasons = ['Presupuesto de tiempo agotado antes de obtener una propuesta verificable.'];
    } else if (!finalVerification || !finalCandidate) {
      status = 'no-solution-found';
      blockingReasons = ['No se obtuvo una propuesta verificable en las rondas disponibles.'];
    } else {
      status = budgetHit && !finalVerification.ok ? 'budget-exhausted' : finalVerification.status;
      metrics = {
        ...metricsFromAnalytics(finalVerification.analytics ?? baselineAnalytics),
        localExcessUnitMinutes: finalVerification.metrics.localExcessUnitMinutes,
        localOverloadedClockMinutes: finalVerification.metrics.localOverloadedClockMinutes,
        localPeakExcessPct: finalVerification.metrics.localPeakExcessPct,
        localConflictCount: finalVerification.metrics.localConflictCount,
        sharedExcessUnitMinutes: finalVerification.metrics.sharedExcessUnitMinutes,
        sharedOverloadedClockMinutes: finalVerification.metrics.sharedOverloadedClockMinutes,
        sharedPeakExcessPct: finalVerification.metrics.sharedPeakExcessPct,
        sharedConflictCount: finalVerification.metrics.sharedConflictCount,
      };
      blockingReasons = finalVerification.blockingReasons.slice(0, 16);
      issues = finalVerification.issues.slice(0, 60);
      if (finalVerification.ok || finalVerification.status === 'partial') {
        for (const proj of finalCandidate) {
          const base = projectsById.get(proj.projectId)!;
          const plan = proj.project.professionalPlan;
          const basePlan = base.project.professionalPlan;
          if (!plan || !basePlan) continue;
          if (JSON.stringify(plan.tasks) === JSON.stringify(basePlan.tasks) && JSON.stringify(plan.leveling ?? null) === JSON.stringify(basePlan.leveling ?? null)) continue;
          proposedUpdates.push({
            projectId: proj.projectId,
            expectedRevision: base.revision,
            expectedLineage: base.lineage,
            project: proj.project,
          });
        }
        // Only a verified-feasible candidate can be applied; partial candidates are informative.
        if (!finalVerification.ok) proposedUpdates = finalVerification.status === 'partial' ? proposedUpdates : [];
      }
    }

    const result: GlobalLevelingAlternative = {
      id: variant.id,
      label: variant.label,
      respectPriority: variant.respectPriority,
      allowSplits: variant.allowSplits,
      splitVsDelay: variant.splitVsDelay,
      status,
      feasible: status === 'verified-feasible',
      proposedUpdates,
      decisions: decisionList,
      splitCount,
      movedTaskCount,
      rounds,
      metrics,
      blockingReasons,
      issues,
      durationMs: Number((nowMs() - variantStart).toFixed(2)),
    };
    return result;
  };

  /** True when every residual conflict is structurally blocked (immovable contributors or no capacity at all). */
  const instructionsImpossible = (verification: ReturnType<typeof verifyGlobalLeveling>): boolean => {
    if (verification.status !== 'infeasible-under-policy') return false;
    return verification.issues.every((i) => i.code === 'shared-overload' || i.code === 'shared-conflict' || i.code === 'local-overload' || i.code === 'incompatible-refs' || i.code === 'unsupported-combination');
  };

  const variants: VariantSpec[] = [];
  const primary: VariantSpec = {
    id: 'policy',
    label: 'Política solicitada',
    respectPriority: policy.respectPriority,
    allowSplits: policy.allowSplits,
    splitVsDelay: policy.splitVsDelay,
  };
  variants.push(primary);
  if (policy.evaluateAlternatives && policy.maxAttempts > 1) {
    if (policy.allowSplits) {
      variants.push({ id: 'without-splits', label: 'Sin divisiones automáticas', respectPriority: policy.respectPriority, allowSplits: false, splitVsDelay: policy.splitVsDelay });
    } else {
      variants.push({ id: 'with-splits', label: 'Con divisiones automáticas', respectPriority: policy.respectPriority, allowSplits: true, splitVsDelay: policy.splitVsDelay });
    }
    if (policy.respectPriority && policy.maxAttempts > 2) {
      variants.push({ id: 'no-priority', label: 'Sin prioridades (solo holgura y clave)', respectPriority: false, allowSplits: policy.allowSplits, splitVsDelay: policy.splitVsDelay });
    }
  }
  const selectedVariants = variants.slice(0, Math.max(1, policy.maxAttempts));

  const alternatives: GlobalLevelingAlternative[] = [];
  let cancelledOverall = false;
  for (let i = 0; i < selectedVariants.length; i++) {
    if (isCancelled()) { cancelledOverall = true; break; }
    const variant = selectedVariants[i]!;
    if (i > 0 && nowMs() > deadline) {
      warnings.push(`Presupuesto de tiempo agotado antes de evaluar la alternativa '${variant.id}'.`);
      break;
    }
    const bandWidth = 80 / selectedVariants.length;
    progressBand = { start: 10 + i * bandWidth, width: bandWidth };
    input.onProgress?.('global-sgs', Math.min(95, Math.round(progressBand.start)), { variant: variant.id });
    const alt = evaluateVariant(variant);
    alternatives.push(alt);
    if (alt.status === 'cancelled') { cancelledOverall = true; break; }
  }

  if (alternatives.length === 0) {
    return earlyExit(cancelledOverall ? 'cancelled' : 'budget-exhausted', {
      before: beforeMetrics,
      protectedTasks: protectedTasksList,
      notes: ['Presupuesto de tiempo agotado antes de evaluar alternativas.'],
    });
  }

  // Ranking over evaluated candidates only (deterministic, no optimality claim).
  const ranked = [...alternatives].sort((a, b) => {
    if (a.feasible !== b.feasible) return a.feasible ? -1 : 1;
    if (a.feasible) {
      const ap = a.id === 'policy' ? 0 : 1;
      const bp = b.id === 'policy' ? 0 : 1;
      if (ap !== bp) return ap - bp;
      const ar = a.respectPriority ? 0 : 1;
      const br = b.respectPriority ? 0 : 1;
      if (ar !== br) return ar - br;
      if (a.splitCount !== b.splitCount) return a.splitCount - b.splitCount;
      if (a.movedTaskCount !== b.movedTaskCount) return a.movedTaskCount - b.movedTaskCount;
      if (a.metrics.sharedExcessUnitMinutes !== b.metrics.sharedExcessUnitMinutes) return a.metrics.sharedExcessUnitMinutes - b.metrics.sharedExcessUnitMinutes;
      return a.id.localeCompare(b.id);
    }
    if (a.metrics.sharedExcessUnitMinutes !== b.metrics.sharedExcessUnitMinutes) return a.metrics.sharedExcessUnitMinutes - b.metrics.sharedExcessUnitMinutes;
    if (a.metrics.localExcessUnitMinutes !== b.metrics.localExcessUnitMinutes) return a.metrics.localExcessUnitMinutes - b.metrics.localExcessUnitMinutes;
    if (a.splitCount !== b.splitCount) return a.splitCount - b.splitCount;
    return a.id.localeCompare(b.id);
  });
  const selected = ranked[0]!;

  // Pareto front over evaluated feasible candidates only (dominance on splits/moved/excess).
  const feasibleAlts = alternatives.filter((a) => a.feasible);
  const paretoFrontIds: GlobalLevelingAlternativeId[] = feasibleAlts.filter((a) => !feasibleAlts.some((b) => {
    if (b.id === a.id) return false;
    const noWorse = b.splitCount <= a.splitCount && b.movedTaskCount <= a.movedTaskCount
      && b.metrics.sharedExcessUnitMinutes <= a.metrics.sharedExcessUnitMinutes
      && b.metrics.localExcessUnitMinutes <= a.metrics.localExcessUnitMinutes;
    const strictlyBetter = b.splitCount < a.splitCount || b.movedTaskCount < a.movedTaskCount
      || b.metrics.sharedExcessUnitMinutes < a.metrics.sharedExcessUnitMinutes
      || b.metrics.localExcessUnitMinutes < a.metrics.localExcessUnitMinutes;
    return noWorse && strictlyBetter;
  })).map((a) => a.id);

  const overallStatus: GlobalVerificationStatus = cancelledOverall ? 'cancelled' : selected.status;
  const notesFinal = [...notes];
  if (overallStatus === 'verified-feasible' && selected.decisions.length === 0 && beforeMetrics.sharedExcessUnitMinutes <= CAPACITY_EPSILON && beforeMetrics.localExcessUnitMinutes <= CAPACITY_EPSILON) {
    notesFinal.push('No había contención de recursos que requiriera nivelación; no se modificó ningún plan.');
  }
  if (selected.id !== 'policy' && selected.feasible) {
    notesFinal.push(`La política solicitada no logró una solución factible; se propone la alternativa '${selected.id}' entre las evaluadas (sin garantía de optimalidad).`);
  }
  if (overallStatus === 'verified-feasible' || (overallStatus === 'partial' && selected.proposedUpdates.length > 0)) {
    notesFinal.push('Resultado heurístico: la factibilidad se ha verificado de forma independiente, pero no se afirma que sea óptima.');
  }

  return {
    status: overallStatus,
    heuristic: true,
    optimalityClaim: false,
    algorithm: 'global-serial-sgs/v1',
    runId,
    generatedAt,
    projectVector,
    alternatives,
    paretoFrontIds,
    selectedAlternativeId: selected.feasible || selected.status === 'partial' ? selected.id : null,
    proposedUpdates: selected.proposedUpdates,
    decisions: selected.decisions,
    before: beforeMetrics,
    after: selected.metrics,
    verificationStatus: selected.status,
    verificationIssues: selected.issues,
    verificationBlockingReasons: selected.blockingReasons,
    incompatibleRefs: [],
    unsupportedReasons: [],
    protectedTasks: protectedTasksList,
    warnings,
    notes: notesFinal,
    diagnostics: {
      durationMs: Number((nowMs() - tStart).toFixed(2)),
      evaluatedAlternatives: alternatives.length,
      projects: supportedProjects.length,
      tasks: nodes.size,
      profiles: profileSpecs.size,
      daysVisited,
    },
  };
}
