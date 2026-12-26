// CHR-206-C C2: Global analytics of shared pool capacity across every linked project.
//
// Semantics:
// - Shared capacity is counted ONCE per shared resource, using the POOL clock (pool.timeZone +
//   pool.calendars) with the resource's own calendar (or the pool main calendar) intersected
//   with the shared availability windows. Local project calendars never grant or remove shared capacity.
// - Only explicit links in status `valid` contribute demand, and demand is read from the LOCAL
//   resource assignments of each linked project (assignments, contours and scheduled segments).
//   Suspended and stale/broken links are listed as incompatible references and NEVER reuse old
//   capacity or redirect demand to another resource.
// - Renewable resources are analysed with a sparse half-open interval sweep (no per-minute arrays).
//   `*UnitMinutes` metrics are weighted integrals ∫ pct/100 dt; overload clock duration is tracked
//   separately in `overloadedClockMinutes` (chronological union).
// - Material resources are non-renewable inventory: they have NO interval capacity and only a
//   quantity summary by unit; they never add to interval capacity or excess.
// - Pool RBS groups are organizational containers with no capacity of their own; their aggregate is
//   computed strictly over unique descendant resources and exposes `hiddenIndividualConflicts`.

import { encodeRefKey, type TaskRef } from './portfolio-types.js';
import { CalendarIndex, mergeIntervals } from './professional-calendar.js';
import { expandAssignmentDemandSegments } from './professional-contours.js';
import {
  aggregateSegmentsIntoBuckets,
  buildBucketRanges,
  type BucketScale,
  type ResourceIntervalSegment,
  type ResourceMetrics,
  type TimeBucket,
} from './resource-analytics.js';
import { CAPACITY_EPSILON } from './professional-capacity.js';
import {
  collectDescendantPoolGroupIds,
  sharedResourceAsMinuteResource,
  type PoolResourceGroupRecord,
  type ResourceLinkStatus,
  type ResourcePoolRecord,
  type SharedResourceRecord,
} from './pool-types.js';
import {
  MINUTES_PER_DAY,
  type Interval,
  type MinuteResource,
  type ProfessionalPlan,
} from './professional-types.js';
import type { MinuteSchedule } from './professional-scheduler.js';

export interface PoolAnalyticsLink {
  id: string;
  projectId: string;
  localResourceId: string;
  poolId: string;
  sharedResourceId: string;
  status: ResourceLinkStatus;
  statusReason?: string | null;
  localLabel?: string | null;
}

export interface PoolAnalyticsProject {
  projectId: string;
  projectName?: string;
  projectLineage?: string | null;
  plan: ProfessionalPlan;
  schedule: MinuteSchedule;
}

export interface PoolAnalyticsInput {
  pools: readonly ResourcePoolRecord[];
  resources: readonly SharedResourceRecord[];
  groups: readonly PoolResourceGroupRecord[];
  links: readonly PoolAnalyticsLink[];
  projects: readonly PoolAnalyticsProject[];
  window?: Interval;
  scale?: BucketScale;
}

export type PoolCapacityStatus =
  | 'active'
  | 'suspended'
  | 'archived'
  | 'inactive'
  | 'invalid-calendar'
  | 'material';

export type PoolIncompatibleCode =
  | 'suspended-link'
  | 'stale-link'
  | 'broken-link'
  | 'missing-project'
  | 'missing-local-resource'
  | 'missing-shared-resource'
  | 'missing-pool'
  | 'kind-mismatch'
  | 'duplicate-link'
  | 'invalid-calendar';

export interface PoolIncompatibleRef {
  linkId: string;
  projectId: string;
  localResourceId: string;
  poolId: string;
  sharedResourceId: string;
  declaredStatus: ResourceLinkStatus;
  code: PoolIncompatibleCode;
  detail: string;
}

/** Per-project demand contribution at one [start, end) segment (never an exclusive allocation). */
export interface SharedDemandContributor {
  projectId: string;
  projectName: string;
  linkId: string;
  localResourceId: string;
  localResourceName: string;
  demandPct: number;
  taskRefs: Array<{
    taskKey: string;
    taskId: string;
    taskTitle: string;
    amountPct: number;
  }>;
}

export interface PoolResourceSegment extends Interval {
  capacityPct: number;
  demandPct: number;
  excessPct: number;
  /** Qualified task keys (`encodeRefKey` with kind 'task'), unique and sorted. */
  taskIds: string[];
  contributors: SharedDemandContributor[];
}

export interface PoolResourceConflict {
  id: string;
  kind: 'overallocated' | 'unavailable';
  poolId: string;
  resourceId: string;
  resourceName: string;
  start: number;
  end: number;
  capacityPct: number;
  demandPct: number;
  excessPct: number;
  /** Weighted excess ∫ excess/100 dt over this conflict span. */
  excessUnitMinutes: number;
  /** Chronological span length. */
  clockMinutes: number;
  projectIds: string[];
  taskRefs: TaskRef[];
  taskTitles: string[];
  /** Per-project demand inside the conflict, so responsibility is never invented. */
  contributors: SharedDemandContributor[];
  hasContour: boolean;
  hasManualOrHardConstraint: boolean;
  cause: string;
}

export interface SharedProjectResourceUsage {
  projectId: string;
  projectName: string;
  linkId: string;
  localResourceId: string;
  localResourceName: string;
  demandUnitMinutes: number;
  peakDemandPct: number;
  firstDemand: number | null;
  lastDemand: number | null;
  tasks: Array<{
    taskKey: string;
    taskId: string;
    taskTitle: string;
    demandUnitMinutes: number;
    peakPct: number;
  }>;
}

export interface PoolResourceHistogramResult {
  resourceId: string;
  resourceName: string;
  kind: MinuteResource['kind'];
  poolId: string;
  poolName: string;
  groupId: string | null;
  status: SharedResourceRecord['status'];
  capacityStatus: PoolCapacityStatus;
  capacityReason: string | null;
  unit: string;
  currency: string | null;
  rate: number | null;
  costPerUnit: number | null;
  window: Interval;
  scale: BucketScale;
  totals: ResourceMetrics;
  segments: PoolResourceSegment[];
  buckets: TimeBucket[];
  conflicts: PoolResourceConflict[];
  byProject: SharedProjectResourceUsage[];
  validLinkIds: string[];
}

export interface PoolMaterialInventoryResult {
  resourceId: string;
  poolId: string;
  resourceName: string;
  unit: string;
  status: SharedResourceRecord['status'];
  active: boolean;
  byProject: Array<{
    projectId: string;
    projectName: string;
    linkId: string;
    localResourceId: string;
    totalQuantity: number;
    entries: Array<{
      taskKey: string;
      taskId: string;
      taskTitle: string;
      amount: number;
      start: number;
      end: number;
    }>;
  }>;
  totalQuantity: number;
  /** Demand-bearing resources are never used as interval capacity. */
  intervalCapacity: null;
}

export interface PoolGroupAggregationResult extends ResourceMetrics {
  groupId: string;
  poolId: string;
  groupName: string;
  parentId: string | null;
  descendantGroupIds: string[];
  memberResourceIds: string[];
  renewableCount: number;
  activeRenewableCount: number;
  materialCount: number;
  serviceCount: number;
  conflictedResourceIds: string[];
  hiddenIndividualConflicts: boolean;
  materialByUnit: Record<string, number>;
  buckets: TimeBucket[];
}

export interface PoolAggregateResult extends ResourceMetrics {
  poolId: string;
  poolName: string;
  timeZone: string;
  renewableCount: number;
  activeRenewableCount: number;
  materialCount: number;
  serviceCount: number;
  conflictedResourceIds: string[];
  hiddenIndividualConflicts: boolean;
  materialByUnit: Record<string, number>;
  buckets: TimeBucket[];
}

export interface PoolProjectSummary {
  projectId: string;
  projectName: string;
  validLinkCount: number;
  demandUnitMinutes: number;
  tasksUsingShared: number;
}

export interface SharedPoolAnalyticsResult {
  generatedAt: string;
  window: Interval;
  scale: BucketScale;
  resources: PoolResourceHistogramResult[];
  materials: PoolMaterialInventoryResult[];
  pools: PoolAggregateResult[];
  groups: PoolGroupAggregationResult[];
  incompatibleRefs: PoolIncompatibleRef[];
  projectSummaries: PoolProjectSummary[];
  /** Aggregate over every renewable shared resource in the input window. */
  totals: ResourceMetrics;
}

interface ResolvedContribution {
  link: PoolAnalyticsLink;
  project: PoolAnalyticsProject;
  localResource: MinuteResource;
  resource: SharedResourceRecord;
  pool: ResourcePoolRecord;
}

interface ActiveDemand {
  pct: number;
  linkId: string;
  projectId: string;
  projectName: string;
  localResourceId: string;
  localResourceName: string;
  taskKey: string;
  taskId: string;
  taskTitle: string;
  manual: boolean;
  hard: boolean;
  contour: boolean;
}

interface SweepEvent {
  at: number;
  capDelta?: number;
  dem?: { key: string; delta: number; entry: Omit<ActiveDemand, 'pct'> };
}

const HARD_CONSTRAINTS = new Set(['MSO', 'MFO', 'SNLT', 'FNLT']);

function computeUtilization(demandUnitMinutes: number, capacityUnitMinutes: number): number | null {
  if (capacityUnitMinutes <= CAPACITY_EPSILON) return null;
  return (demandUnitMinutes / capacityUnitMinutes) * 100;
}

/** Window spanning every included project schedule (never fixed to a single project). */
export function poolAnalyticsWindow(projects: readonly PoolAnalyticsProject[]): Interval {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const p of projects) {
    const s = p.schedule;
    if (Number.isFinite(s.start)) min = Math.min(min, s.start);
    if (Number.isFinite(s.finish)) max = Math.max(max, s.finish);
    for (const timing of s.byTask.values()) {
      if (Number.isFinite(timing.start)) min = Math.min(min, timing.start);
      if (Number.isFinite(timing.end)) max = Math.max(max, timing.end);
    }
  }
  if (!Number.isFinite(min) || !Number.isFinite(max) || max < min) return { start: 0, end: 0 };
  return { start: min, end: max };
}

function capacityState(resource: SharedResourceRecord): { status: PoolCapacityStatus; reason: string | null } {
  if (resource.kind === 'material') return { status: 'material', reason: 'Recurso material no renovable: inventario sin capacidad por intervalo.' };
  if (resource.status === 'archived') return { status: 'archived', reason: 'Recurso compartido archivado: capacidad no disponible.' };
  if (resource.status === 'suspended') return { status: 'suspended', reason: 'Recurso compartido suspendido: capacidad no disponible.' };
  if (!resource.active) return { status: 'inactive', reason: 'Recurso compartido inactivo: capacidad no disponible.' };
  return { status: 'active', reason: null };
}

/** Classifies links and builds resolved contributions without inventing or redirecting anything. */
function resolveLinks(input: PoolAnalyticsInput): {
  contributions: ResolvedContribution[];
  incompatible: PoolIncompatibleRef[];
} {
  const projectById = new Map(input.projects.map((p) => [p.projectId, p]));
  const poolById = new Map(input.pools.map((p) => [p.id, p]));
  const resourceById = new Map(input.resources.map((r) => [r.id, r]));
  const incompatible: PoolIncompatibleRef[] = [];
  const contributions: ResolvedContribution[] = [];

  const base = (link: PoolAnalyticsLink) => ({
    linkId: link.id,
    projectId: link.projectId,
    localResourceId: link.localResourceId,
    poolId: link.poolId,
    sharedResourceId: link.sharedResourceId,
    declaredStatus: link.status,
  });

  const sorted = [...input.links].sort((a, b) => a.id.localeCompare(b.id));
  const seenLocal = new Set<string>();
  const seenShared = new Set<string>();

  for (const link of sorted) {
    if (link.status === 'suspended') {
      incompatible.push({
        ...base(link),
        code: 'suspended-link',
        detail: link.statusReason ?? 'Enlace suspendido: no aporta demanda ni usa capacidad compartida.',
      });
      continue;
    }
    if (link.status === 'stale') {
      incompatible.push({
        ...base(link),
        code: 'stale-link',
        detail: link.statusReason ?? 'Enlace obsoleto (linaje distinto): no se reutiliza capacidad antigua.',
      });
      continue;
    }
    if (link.status === 'broken') {
      incompatible.push({
        ...base(link),
        code: 'broken-link',
        detail: link.statusReason ?? 'Enlace roto: referencia local o compartida inválida.',
      });
      continue;
    }

    const project = projectById.get(link.projectId);
    const resource = resourceById.get(link.sharedResourceId);
    if (!resource) {
      incompatible.push({ ...base(link), code: 'missing-shared-resource', detail: 'El recurso compartido enlazado no existe.' });
      continue;
    }
    const pool = poolById.get(resource.poolId);
    if (!pool || !poolById.has(link.poolId)) {
      incompatible.push({ ...base(link), code: 'missing-pool', detail: 'El pool del recurso compartido no existe.' });
      continue;
    }
    if (!project) {
      incompatible.push({ ...base(link), code: 'missing-project', detail: 'El proyecto enlazado no está incluido en el análisis.' });
      continue;
    }
    const localResource = project.plan.resources.find((r) => r.id === link.localResourceId);
    if (!localResource) {
      incompatible.push({ ...base(link), code: 'missing-local-resource', detail: `El recurso local «${link.localResourceId}» no existe en el proyecto.` });
      continue;
    }
    if (localResource.kind !== resource.kind) {
      incompatible.push({
        ...base(link),
        code: 'kind-mismatch',
        detail: `Tipo incompatible: local «${localResource.kind}» frente a compartido «${resource.kind}».`,
      });
      continue;
    }
    const localKey = `${link.projectId}\u0000${link.localResourceId}`;
    const sharedKey = `${link.projectId}\u0000${link.sharedResourceId}`;
    if (seenLocal.has(localKey) || seenShared.has(sharedKey)) {
      incompatible.push({
        ...base(link),
        code: 'duplicate-link',
        detail: 'Enlace duplicado para el mismo recurso local/compartido en el proyecto; solo se cuenta una vez.',
      });
      continue;
    }
    seenLocal.add(localKey);
    seenShared.add(sharedKey);
    contributions.push({ link, project, localResource, resource, pool });
  }

  return { contributions, incompatible };
}

/** Checks the shared resource's calendar exists inside its pool; invalid calendar => capacity 0. */
function effectivePoolCalendar(resource: SharedResourceRecord, pool: ResourcePoolRecord): CalendarIndex | null {
  const calendarId = resource.calendarId ?? pool.calendarId;
  if (!pool.calendars.some((c) => c.id === calendarId)) return null;
  if (!pool.calendars.some((c) => c.id === pool.calendarId)) return null;
  try {
    return new CalendarIndex(pool.timeZone, pool.calendars);
  } catch {
    return null;
  }
}

interface ResourceSweepOutcome {
  histogram: PoolResourceHistogramResult;
  overloadIntervals: Interval[];
  materialQuantityByUnit?: Record<string, number>;
  materialByProject?: Array<{ projectId: string; quantity: number }>;
}

function analyzeRenewableResource(
  resource: SharedResourceRecord,
  pool: ResourcePoolRecord,
  contributions: readonly ResolvedContribution[],
  window: Interval,
  scale: BucketScale,
  options: { allProjects?: boolean } = {},
): ResourceSweepOutcome {
  const capState = capacityState(resource);
  let capacityStatus = capState.status;
  let capacityReason = capState.reason;

  const canUseCapacity = capacityStatus === 'active';
  const minuteResource: MinuteResource = sharedResourceAsMinuteResource(resource);
  let calendar: CalendarIndex | null = null;
  if (canUseCapacity) {
    calendar = effectivePoolCalendar(resource, pool);
    if (!calendar) {
      // Never leak stale/default capacity from a missing calendar.
      capacityStatus = 'invalid-calendar';
      capacityReason = 'Calendario del pool o del recurso inexistente: capacidad tratada como 0.';
    }
  }
  const zeroCapacity = capacityStatus !== 'active';
  const effectiveResource: MinuteResource = zeroCapacity
    ? { ...minuteResource, capacityPct: 0, availability: [], calendarId: null }
    : minuteResource;

  const events: SweepEvent[] = [];

  // Capacity events strictly from the pool clock (counted once per shared resource).
  if (!zeroCapacity && calendar && window.end > window.start) {
    const firstDay = Math.floor(window.start / MINUTES_PER_DAY);
    const lastDay = Math.floor((window.end - 1) / MINUTES_PER_DAY);
    for (let day = firstDay; day <= lastDay; day++) {
      for (const part of calendar.capacity(effectiveResource, pool.calendarId, day)) {
        const from = Math.max(window.start, part.start);
        const to = Math.min(window.end, part.end);
        if (from >= to || part.capacityPct <= CAPACITY_EPSILON) continue;
        events.push({ at: from, capDelta: part.capacityPct }, { at: to, capDelta: -part.capacityPct });
      }
    }
  }

  // Demand events from every linked project's local assignments.
  let hasDemand = false;
  for (const c of contributions) {
    const plan = c.project.plan;
    const schedule = c.project.schedule;
    for (const task of plan.tasks) {
      const timing = schedule.byTask.get(task.id);
      if (!timing || timing.summary) continue;
      const manual = task.manual !== null;
      const hard = HARD_CONSTRAINTS.has(task.constraint.kind);
      for (const asg of task.assignments) {
        if (asg.resourceId !== c.link.localResourceId) continue;
        const contour = asg.contour;
        const hasContour = Boolean(contour && contour.kind !== 'flat');
        const segs = contour
          ? expandAssignmentDemandSegments(timing.segments, asg.amount, contour, { omitZero: true })
          : timing.segments.map((s) => ({ start: s.start, end: s.end, amountPct: asg.amount }));
        const taskKey = encodeRefKey({ kind: 'task', projectId: c.project.projectId, lineage: null, taskId: task.id });
        const key = JSON.stringify([c.link.id, task.id]);
        for (const s of segs) {
          const from = Math.max(window.start, s.start);
          const to = Math.min(window.end, s.end);
          if (from >= to || s.amountPct <= CAPACITY_EPSILON) continue;
          hasDemand = true;
          const entry: Omit<ActiveDemand, 'pct'> = {
            linkId: c.link.id,
            projectId: c.project.projectId,
            projectName: c.project.projectName ?? c.project.projectId,
            localResourceId: c.link.localResourceId,
            localResourceName: c.localResource.name,
            taskKey,
            taskId: task.id,
            taskTitle: task.title,
            manual,
            hard,
            contour: hasContour,
          };
          events.push({ at: from, dem: { key, delta: s.amountPct, entry } }, { at: to, dem: { key, delta: -s.amountPct, entry } });
        }
      }
    }
  }

  events.sort((a, b) => a.at - b.at);

  const active = new Map<string, ActiveDemand>();
  const taskMeta = new Map<string, { taskId: string; taskTitle: string; manual: boolean; hard: boolean; contour: boolean }>();
  const usage = new Map<string, {
    projectId: string;
    projectName: string;
    linkId: string;
    localResourceId: string;
    localResourceName: string;
    demand: number;
    peak: number;
    first: number | null;
    last: number | null;
    tasks: Map<string, { taskId: string; taskTitle: string; demand: number; peak: number }>;
  }>();
  const segments: PoolResourceSegment[] = [];
  let cap = 0;
  let dem = 0;

  let capacityUnitMinutes = 0;
  let demandUnitMinutes = 0;
  let coveredUnitMinutes = 0;
  let excessUnitMinutes = 0;
  let idleUnitMinutes = 0;
  let overloadedClockMinutes = 0;
  let peakDemandPct = 0;
  let peakExcessPct = 0;

  for (let i = 0; i < events.length;) {
    const at = events[i]!.at;
    do {
      const ev = events[i++]!;
      if (ev.capDelta !== undefined) cap += ev.capDelta;
      if (ev.dem) {
        dem += ev.dem.delta;
        const prev = active.get(ev.dem.key);
        const nextPct = (prev?.pct ?? 0) + ev.dem.delta;
        if (nextPct <= CAPACITY_EPSILON) active.delete(ev.dem.key);
        else {
          active.set(ev.dem.key, { ...ev.dem.entry, pct: nextPct });
          if (!taskMeta.has(ev.dem.entry.taskKey)) {
            taskMeta.set(ev.dem.entry.taskKey, {
              taskId: ev.dem.entry.taskId,
              taskTitle: ev.dem.entry.taskTitle,
              manual: ev.dem.entry.manual,
              hard: ev.dem.entry.hard,
              contour: ev.dem.entry.contour,
            });
          }
        }
      }
    } while (events[i]?.at === at);
    if (Math.abs(cap) < CAPACITY_EPSILON) cap = 0;
    if (!active.size || Math.abs(dem) < CAPACITY_EPSILON) dem = 0;

    const end = events[i]?.at;
    if (end === undefined || end <= at || (cap <= 0 && dem <= 0)) continue;

    const dt = end - at;
    const covered = Math.min(dem, cap);
    const excess = Math.max(0, dem - cap);
    const idle = Math.max(0, cap - dem);

    capacityUnitMinutes += (dt * cap) / 100;
    demandUnitMinutes += (dt * dem) / 100;
    coveredUnitMinutes += (dt * covered) / 100;
    excessUnitMinutes += (dt * excess) / 100;
    idleUnitMinutes += (dt * idle) / 100;
    if (excess > CAPACITY_EPSILON) overloadedClockMinutes += dt;
    if (dem > peakDemandPct) peakDemandPct = dem;
    if (excess > peakExcessPct) peakExcessPct = excess;

    // Per-project / per-task demand integration over this exact segment.
    for (const entry of active.values()) {
      let u = usage.get(entry.linkId);
      if (!u) {
        u = {
          projectId: entry.projectId,
          projectName: entry.projectName,
          linkId: entry.linkId,
          localResourceId: entry.localResourceId,
          localResourceName: entry.localResourceName,
          demand: 0,
          peak: 0,
          first: null,
          last: null,
          tasks: new Map(),
        };
        usage.set(entry.linkId, u);
      }
      u.demand += (dt * entry.pct) / 100;
      if (entry.pct > u.peak) u.peak = entry.pct;
      if (u.first === null || at < u.first) u.first = at;
      if (u.last === null || end > u.last) u.last = end;
      let t = u.tasks.get(entry.taskKey);
      if (!t) {
        t = { taskId: entry.taskId, taskTitle: entry.taskTitle, demand: 0, peak: 0 };
        u.tasks.set(entry.taskKey, t);
      }
      t.demand += (dt * entry.pct) / 100;
      if (entry.pct > t.peak) t.peak = entry.pct;
    }

    // Build per-project contributors ordered deterministically.
    const byProject = new Map<string, SharedDemandContributor>();
    for (const entry of active.values()) {
      let contrib = byProject.get(entry.projectId);
      if (!contrib) {
        contrib = {
          projectId: entry.projectId,
          projectName: entry.projectName,
          linkId: entry.linkId,
          localResourceId: entry.localResourceId,
          localResourceName: entry.localResourceName,
          demandPct: 0,
          taskRefs: [],
        };
        byProject.set(entry.projectId, contrib);
      }
      contrib.demandPct += entry.pct;
      contrib.taskRefs.push({
        taskKey: entry.taskKey,
        taskId: entry.taskId,
        taskTitle: entry.taskTitle,
        amountPct: entry.pct,
      });
    }
    const contributors = [...byProject.values()]
      .sort((a, b) => a.projectId.localeCompare(b.projectId) || a.linkId.localeCompare(b.linkId))
      .map((c) => ({ ...c, taskRefs: c.taskRefs.sort((a, b) => a.taskKey.localeCompare(b.taskKey)) }));
    const taskKeys = [...new Set([...active.values()].map((e) => e.taskKey))].sort();

    const prev = segments.at(-1);
    const sameContributors =
      prev &&
      prev.contributors.length === contributors.length &&
      prev.contributors.every((pc, ci) => {
        const nc = contributors[ci]!;
        if (pc.projectId !== nc.projectId || pc.linkId !== nc.linkId || Math.abs(pc.demandPct - nc.demandPct) > CAPACITY_EPSILON) return false;
        if (pc.taskRefs.length !== nc.taskRefs.length) return false;
        return pc.taskRefs.every((pt, ti) => {
          const nt = nc.taskRefs[ti]!;
          return pt.taskKey === nt.taskKey && Math.abs(pt.amountPct - nt.amountPct) <= CAPACITY_EPSILON;
        });
      });
    if (
      prev &&
      prev.end === at &&
      Math.abs(prev.capacityPct - cap) < CAPACITY_EPSILON &&
      Math.abs(prev.demandPct - dem) < CAPACITY_EPSILON &&
      sameContributors
    ) {
      prev.end = end;
      prev.excessPct = Math.max(0, dem - cap);
    } else {
      segments.push({ start: at, end, capacityPct: cap, demandPct: dem, excessPct: Math.max(0, dem - cap), taskIds: taskKeys, contributors });
    }
  }

  // Conflicts: contiguous overloaded spans with equal capacity and identical contributors are merged.
  interface RawConflict {
    poolId: string;
    resourceId: string;
    resourceName: string;
    start: number;
    end: number;
    capacityPct: number;
    demandPct: number;
    excessPct: number;
    contributors: SharedDemandContributor[];
    _sig?: string;
  }
  const rawConflicts: RawConflict[] = [];
  for (const seg of segments) {
    const excessPct = seg.demandPct - seg.capacityPct;
    if (excessPct <= CAPACITY_EPSILON) continue;
    const signature = JSON.stringify([
      seg.capacityPct,
      seg.excessPct,
      seg.contributors.map((c) => [c.projectId, c.linkId, c.demandPct, c.taskRefs.map((t) => [t.taskKey, t.amountPct])]),
    ]);
    const last = rawConflicts.at(-1);
    if (last && last.end === seg.start && last._sig === signature) {
      last.end = seg.end;
    } else {
      rawConflicts.push({
        poolId: pool.id,
        resourceId: resource.id,
        resourceName: resource.name,
        start: seg.start,
        end: seg.end,
        capacityPct: seg.capacityPct,
        demandPct: seg.demandPct,
        excessPct,
        contributors: seg.contributors,
        _sig: signature,
      });
    }
  }

  const conflicts: PoolResourceConflict[] = rawConflicts.map((raw) => {
    const rest: Omit<RawConflict, '_sig'> = {
      poolId: raw.poolId,
      resourceId: raw.resourceId,
      resourceName: raw.resourceName,
      start: raw.start,
      end: raw.end,
      capacityPct: raw.capacityPct,
      demandPct: raw.demandPct,
      excessPct: raw.excessPct,
      contributors: raw.contributors,
    };
    const taskKeys = rest.contributors.flatMap((c) => c.taskRefs.map((t) => t.taskKey));
    const uniqueTaskKeys = [...new Set(taskKeys)].sort();
    const metas = uniqueTaskKeys.map((k) => taskMeta.get(k));
    const taskRefs: TaskRef[] = uniqueTaskKeys.map((k) => {
      const parsed = JSON.parse(k) as [string, string, string, string];
      return { kind: 'task', projectId: parsed[1], lineage: null, taskId: parsed[3] };
    });
    const taskTitles = uniqueTaskKeys.map((k) => taskMeta.get(k)?.taskTitle ?? k);
    const hasContour = metas.some((m) => Boolean(m?.contour));
    const hasManualOrHardConstraint = metas.some((m) => Boolean(m?.manual || m?.hard));
    const projectIds = [...new Set(rest.contributors.map((c) => c.projectId))].sort();
    const kind: PoolResourceConflict['kind'] = rest.capacityPct <= CAPACITY_EPSILON ? 'unavailable' : 'overallocated';
    const cause = kind === 'unavailable'
      ? capacityStatus === 'active'
        ? 'Demanda programada fuera de la disponibilidad o en capacidad cero del recurso compartido.'
        : `Demanda programada sobre recurso compartido sin capacidad (${capacityStatus}).`
      : hasContour
        ? 'Pico de perfil variable (contorno) o solapamiento de proyectos sobre la capacidad compartida.'
        : hasManualOrHardConstraint
          ? 'Solapamiento con tarea manual o restricción temporal fuerte.'
          : 'Solapamiento simultáneo de proyectos sobre la capacidad compartida.';
    return {
      id: `${resource.id}:${rest.start}-${rest.end}`,
      kind,
      ...rest,
      excessUnitMinutes: ((rest.end - rest.start) * rest.excessPct) / 100,
      clockMinutes: rest.end - rest.start,
      taskRefs,
      taskTitles,
      projectIds,
      hasContour,
      hasManualOrHardConstraint,
      cause,
    };
  });

  // Sparse overloaded intervals clipped strictly to the reporting window. Chronological union for
  // aggregates uses this list, never raw demand that lies outside the selected window.
  const overloadIntervals = segments
    .filter((s) => s.start >= window.start && s.end <= window.end && s.demandPct - s.capacityPct > CAPACITY_EPSILON)
    .map((s) => ({ start: s.start, end: s.end }));

  const timeZone = pool.timeZone;
  const bucketDefs = buildBucketRanges(window, scale, timeZone);
  const buckets = aggregateSegmentsIntoBuckets(segments as ResourceIntervalSegment[], bucketDefs);

  const byProject: SharedProjectResourceUsage[] = [...usage.values()]
    .sort((a, b) => a.projectId.localeCompare(b.projectId) || a.linkId.localeCompare(b.linkId))
    .map((u) => ({
      projectId: u.projectId,
      projectName: u.projectName,
      linkId: u.linkId,
      localResourceId: u.localResourceId,
      localResourceName: u.localResourceName,
      demandUnitMinutes: u.demand,
      peakDemandPct: u.peak,
      firstDemand: u.first,
      lastDemand: u.last,
      tasks: [...u.tasks.entries()]
        .map(([taskKey, t]) => ({ taskKey, taskId: t.taskId, taskTitle: t.taskTitle, demandUnitMinutes: t.demand, peakPct: t.peak }))
        .sort((a, b) => a.taskKey.localeCompare(b.taskKey)),
    }));

  const histogram: PoolResourceHistogramResult = {
    resourceId: resource.id,
    resourceName: resource.name,
    kind: resource.kind,
    poolId: pool.id,
    poolName: pool.name,
    groupId: resource.groupId,
    status: resource.status,
    capacityStatus,
    capacityReason,
    unit: resource.unit,
    currency: resource.currency,
    rate: resource.rate,
    costPerUnit: resource.costPerUnit,
    window,
    scale,
    totals: {
      capacityUnitMinutes,
      demandUnitMinutes,
      coveredUnitMinutes,
      excessUnitMinutes,
      idleUnitMinutes,
      overloadedClockMinutes,
      peakDemandPct,
      peakExcessPct,
      utilizationPct: computeUtilization(demandUnitMinutes, capacityUnitMinutes),
    },
    segments,
    buckets,
    conflicts,
    byProject,
    validLinkIds: contributions.map((c) => c.link.id).sort(),
  };
  void hasDemand;
  void options;
  return { histogram, overloadIntervals };
}

/** Exact chronological union of overloaded clock intervals (sums only where overload truly overlaps). */
function unionClockMinutes(intervals: readonly Interval[]): number {
  if (!intervals.length) return 0;
  return mergeIntervals(intervals.map((i) => ({ start: i.start, end: i.end }))).reduce((sum, i) => sum + (i.end - i.start), 0);
}

function unionClockMinutesInWindow(intervals: readonly Interval[], start: number, end: number): number {
  const clipped: Interval[] = [];
  for (const i of intervals) {
    const from = Math.max(start, i.start);
    const to = Math.min(end, i.end);
    if (to > from) clipped.push({ start: from, end: to });
  }
  return unionClockMinutes(clipped);
}

function aggregateRenewableMembers(
  memberResults: readonly PoolResourceHistogramResult[],
  overloadIntervalsByResource: ReadonlyMap<string, Interval[]>,
  window: Interval,
  scale: BucketScale,
  timeZone: string,
): { metrics: ResourceMetrics; buckets: TimeBucket[]; conflictedResourceIds: string[]; hiddenIndividualConflicts: boolean } {
  let capU = 0;
  let demU = 0;
  let covU = 0;
  let excU = 0;
  let idleU = 0;
  let peakDem = 0;
  let peakExc = 0;
  const conflictedResourceIds: string[] = [];
  const allOverloads: Interval[] = [];

  for (const r of memberResults) {
    capU += r.totals.capacityUnitMinutes;
    demU += r.totals.demandUnitMinutes;
    covU += r.totals.coveredUnitMinutes;
    excU += r.totals.excessUnitMinutes;
    idleU += r.totals.idleUnitMinutes;
    peakDem += r.totals.peakDemandPct;
    peakExc += r.totals.peakExcessPct;
    if (r.totals.excessUnitMinutes > CAPACITY_EPSILON) conflictedResourceIds.push(r.resourceId);
    const ov = overloadIntervalsByResource.get(r.resourceId) ?? [];
    for (const i of ov) allOverloads.push(i);
  }
  conflictedResourceIds.sort();
  const overClock = unionClockMinutes(allOverloads);
  const utilizationPct = computeUtilization(demU, capU);
  const hiddenIndividualConflicts = conflictedResourceIds.length > 0 && (utilizationPct === null || utilizationPct <= 100 + CAPACITY_EPSILON);

  const bucketDefs = buildBucketRanges(window, scale, timeZone);
  const buckets: TimeBucket[] = bucketDefs.map((def, bi) => {
    let bCap = 0;
    let bDem = 0;
    let bCov = 0;
    let bExc = 0;
    let bIdle = 0;
    let bPeakDem = 0;
    let bPeakExc = 0;
    const bTasks = new Set<string>();
    const bOverloads: Interval[] = [];
    for (const mr of memberResults) {
      const mb = mr.buckets[bi];
      if (mb) {
        bCap += mb.capacityUnitMinutes;
        bDem += mb.demandUnitMinutes;
        bCov += mb.coveredUnitMinutes;
        bExc += mb.excessUnitMinutes;
        bIdle += mb.idleUnitMinutes;
        if (mb.peakDemandPct > bPeakDem) bPeakDem = mb.peakDemandPct;
        if (mb.peakExcessPct > bPeakExc) bPeakExc = mb.peakExcessPct;
        for (const tid of mb.taskIds) bTasks.add(tid);
      }
      const ov = overloadIntervalsByResource.get(mr.resourceId) ?? [];
      for (const i of ov) {
        const from = Math.max(def.start, i.start);
        const to = Math.min(def.end, i.end);
        if (to > from) bOverloads.push({ start: from, end: to });
      }
    }
    return {
      start: def.start,
      end: def.end,
      label: def.label,
      capacityUnitMinutes: bCap,
      demandUnitMinutes: bDem,
      coveredUnitMinutes: bCov,
      excessUnitMinutes: bExc,
      idleUnitMinutes: bIdle,
      overloadedClockMinutes: unionClockMinutes(bOverloads),
      peakDemandPct: bPeakDem,
      peakExcessPct: bPeakExc,
      utilizationPct: computeUtilization(bDem, bCap),
      hasIntraBucketOverload: bExc > CAPACITY_EPSILON,
      zeroCapacity: bCap <= CAPACITY_EPSILON,
      taskIds: [...bTasks].sort(),
    };
  });

  return {
    metrics: {
      capacityUnitMinutes: capU,
      demandUnitMinutes: demU,
      coveredUnitMinutes: covU,
      excessUnitMinutes: excU,
      idleUnitMinutes: idleU,
      overloadedClockMinutes: overClock,
      peakDemandPct: peakDem,
      peakExcessPct: peakExc,
      utilizationPct,
    },
    buckets,
    conflictedResourceIds,
    hiddenIndividualConflicts,
  };
}

/** Sums material quantities per unit without mixing incompatible units or counting a link twice. */
function computePoolMaterials(
  poolId: string,
  resources: readonly SharedResourceRecord[],
  resourceById: ReadonlyMap<string, SharedResourceRecord>,
  contributions: readonly ResolvedContribution[],
): { materials: PoolMaterialInventoryResult[]; materialByUnit: Record<string, number>; materialCount: number } {
  const materialResources = resources.filter((r) => r.poolId === poolId && r.kind === 'material');
  const materialByUnit: Record<string, number> = {};
  const materials: PoolMaterialInventoryResult[] = [];
  const seenResources = new Set<string>();

  for (const res of materialResources) {
    const byProjectMap = new Map<string, PoolMaterialInventoryResult['byProject'][number]>();
    let total = 0;
    for (const c of contributions) {
      if (c.resource.id !== res.id) continue;
      if (!resourceById.has(res.id)) continue;
      const plan = c.project.plan;
      const schedule = c.project.schedule;
      for (const task of plan.tasks) {
        const timing = schedule.byTask.get(task.id);
        if (!timing || timing.summary) continue;
        for (const asg of task.assignments) {
          if (asg.resourceId !== c.link.localResourceId) continue;
          if (!Number.isFinite(asg.amount) || asg.amount <= 0) continue;
          let entry = byProjectMap.get(c.project.projectId);
          if (!entry) {
            entry = {
              projectId: c.project.projectId,
              projectName: c.project.projectName ?? c.project.projectId,
              linkId: c.link.id,
              localResourceId: c.link.localResourceId,
              totalQuantity: 0,
              entries: [],
            };
            byProjectMap.set(c.project.projectId, entry);
          }
          entry.entries.push({
            taskKey: encodeRefKey({ kind: 'task', projectId: c.project.projectId, lineage: null, taskId: task.id }),
            taskId: task.id,
            taskTitle: task.title,
            amount: asg.amount,
            start: timing.start,
            end: timing.end,
          });
          entry.totalQuantity += asg.amount;
          total += asg.amount;
        }
      }
    }
    const byProject = [...byProjectMap.values()]
      .sort((a, b) => a.projectId.localeCompare(b.projectId))
      .map((p) => ({ ...p, entries: p.entries.sort((a, b) => a.taskKey.localeCompare(b.taskKey)) }));
    materials.push({
      resourceId: res.id,
      poolId: res.poolId,
      resourceName: res.name,
      unit: res.unit,
      status: res.status,
      active: res.active,
      byProject,
      totalQuantity: total,
      intervalCapacity: null,
    });
    const unitKey = res.unit || 'u';
    materialByUnit[unitKey] = (materialByUnit[unitKey] ?? 0) + total;
    seenResources.add(res.id);
  }
  return { materials, materialByUnit, materialCount: seenResources.size };
}

/**
 * Computes complete shared-pool analytics: per shared resource, per pool, per pool RBS group,
 * material inventories, incompatible references, and global totals.
 */
export function computeSharedPoolAnalytics(input: PoolAnalyticsInput): SharedPoolAnalyticsResult {
  const scale: BucketScale = input.scale ?? 'day';
  const window: Interval = input.window ?? poolAnalyticsWindow(input.projects);
  const { contributions, incompatible } = resolveLinks(input);

  const resourceById = new Map(input.resources.map((r) => [r.id, r]));
  const poolById = new Map(input.pools.map((p) => [p.id, p]));
  const contributionsByResource = new Map<string, ResolvedContribution[]>();
  for (const c of contributions) {
    const arr = contributionsByResource.get(c.resource.id) ?? [];
    arr.push(c);
    contributionsByResource.set(c.resource.id, arr);
  }

  const resources: PoolResourceHistogramResult[] = [];
  const overloadIntervalsByResource = new Map<string, Interval[]>();
  const materialsAll: PoolMaterialInventoryResult[] = [];

  const resourcesByPool = new Map<string, SharedResourceRecord[]>();
  for (const r of input.resources) {
    const arr = resourcesByPool.get(r.poolId) ?? [];
    arr.push(r);
    resourcesByPool.set(r.poolId, arr);
  }

  for (const pool of input.pools) {
    const poolResources = (resourcesByPool.get(pool.id) ?? []).slice().sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    for (const resource of poolResources) {
      if (resource.kind === 'material') continue;
      const contribs = contributionsByResource.get(resource.id) ?? [];
      const outcome = analyzeRenewableResource(resource, pool, contribs, window, scale);
      resources.push(outcome.histogram);
      overloadIntervalsByResource.set(resource.id, outcome.overloadIntervals);
    }
    const mats = computePoolMaterials(pool.id, poolResources, resourceById, contributions);
    materialsAll.push(...mats.materials);
  }

  // Pool-level aggregates over unique resources.
  const pools: PoolAggregateResult[] = [];
  const groupResults: PoolGroupAggregationResult[] = [];
  for (const pool of input.pools) {
    const poolResources = resourcesByPool.get(pool.id) ?? [];
    const renewableMembers = resources.filter((r) => r.poolId === pool.id);
    const mats = computePoolMaterials(pool.id, poolResources, resourceById, contributions);
    const agg = aggregateRenewableMembers(renewableMembers, overloadIntervalsByResource, window, scale, pool.timeZone);
    let serviceCount = 0;
    let activeRenewableCount = 0;
    for (const r of poolResources) {
      if (r.kind === 'service') serviceCount++;
      if (r.kind !== 'material' && r.active && r.status === 'active') activeRenewableCount++;
    }
    pools.push({
      poolId: pool.id,
      poolName: pool.name,
      timeZone: pool.timeZone,
      ...agg.metrics,
      buckets: agg.buckets,
      renewableCount: renewableMembers.length,
      activeRenewableCount,
      materialCount: mats.materialCount,
      serviceCount,
      conflictedResourceIds: agg.conflictedResourceIds,
      hiddenIndividualConflicts: agg.hiddenIndividualConflicts,
      materialByUnit: mats.materialByUnit,
    });

    // Pool RBS groups: unique descendants, no own capacity.
    const poolGroups = input.groups.filter((g) => g.poolId === pool.id);
    for (const group of poolGroups) {
      const descendants = collectDescendantPoolGroupIds(poolGroups, group.id);
      const members = renewableMembers.filter((r) => r.groupId !== null && descendants.has(r.groupId));
      // (resource.groupId mirrors the shared resource RBS group; groups never hold capacity)
      const memberResourceIds = members.map((m) => m.resourceId);
      const groupResources = poolResources.filter((r) => r.groupId !== null && descendants.has(r.groupId));
      const groupMats = computePoolMaterialsForGroups(groupResources, contributions, resourceById);
      const gAgg = aggregateRenewableMembers(members, overloadIntervalsByResource, window, scale, pool.timeZone);
      let gServiceCount = 0;
      let gActiveRenewable = 0;
      for (const r of groupResources) {
        if (r.kind === 'service') gServiceCount++;
        if (r.kind !== 'material' && r.active && r.status === 'active') gActiveRenewable++;
      }
      groupResults.push({
        groupId: group.id,
        poolId: pool.id,
        groupName: group.name,
        parentId: group.parentId,
        descendantGroupIds: [...descendants].sort(),
        memberResourceIds: memberResourceIds.slice().sort(),
        ...gAgg.metrics,
        buckets: gAgg.buckets,
        renewableCount: members.length,
        activeRenewableCount: gActiveRenewable,
        materialCount: groupMats.materialCount,
        serviceCount: gServiceCount,
        conflictedResourceIds: gAgg.conflictedResourceIds,
        hiddenIndividualConflicts: gAgg.hiddenIndividualConflicts,
        materialByUnit: groupMats.materialByUnit,
      });
    }
  }

  // Global totals over renewable resources.
  let capU = 0;
  let demU = 0;
  let covU = 0;
  let excU = 0;
  let idleU = 0;
  let peakDem = 0;
  let peakExc = 0;
  const allOverloads: Interval[] = [];
  for (const r of resources) {
    capU += r.totals.capacityUnitMinutes;
    demU += r.totals.demandUnitMinutes;
    covU += r.totals.coveredUnitMinutes;
    excU += r.totals.excessUnitMinutes;
    idleU += r.totals.idleUnitMinutes;
    peakDem += r.totals.peakDemandPct;
    peakExc += r.totals.peakExcessPct;
    for (const i of overloadIntervalsByResource.get(r.resourceId) ?? []) allOverloads.push(i);
  }
  const totals: ResourceMetrics = {
    capacityUnitMinutes: capU,
    demandUnitMinutes: demU,
    coveredUnitMinutes: covU,
    excessUnitMinutes: excU,
    idleUnitMinutes: idleU,
    overloadedClockMinutes: unionClockMinutes(allOverloads),
    peakDemandPct: peakDem,
    peakExcessPct: peakExc,
    utilizationPct: computeUtilization(demU, capU),
  };

  // Per-project compact summary (shared resources only, in weighted unit-minutes).
  const projectSummariesMap = new Map<string, PoolProjectSummary>();
  for (const p of input.projects) {
    projectSummariesMap.set(p.projectId, {
      projectId: p.projectId,
      projectName: p.projectName ?? p.projectId,
      validLinkCount: 0,
      demandUnitMinutes: 0,
      tasksUsingShared: 0,
    });
  }
  const projectTasks = new Map<string, Set<string>>();
  for (const r of resources) {
    for (const u of r.byProject) {
      const s = projectSummariesMap.get(u.projectId);
      if (!s) continue;
      s.validLinkCount++;
      s.demandUnitMinutes += u.demandUnitMinutes;
      const set = projectTasks.get(u.projectId) ?? new Set<string>();
      for (const t of u.tasks) set.add(t.taskKey);
      projectTasks.set(u.projectId, set);
    }
  }
  for (const [projectId, set] of projectTasks) {
    const s = projectSummariesMap.get(projectId);
    if (s) s.tasksUsingShared = set.size;
  }
  const projectSummaries = [...projectSummariesMap.values()].sort((a, b) => a.projectId.localeCompare(b.projectId));

  void poolById;
  return {
    generatedAt: new Date().toISOString(),
    window,
    scale,
    resources,
    materials: materialsAll.sort((a, b) => a.poolId.localeCompare(b.poolId) || a.resourceId.localeCompare(b.resourceId)),
    pools,
    groups: groupResults.sort((a, b) => a.poolId.localeCompare(b.poolId) || a.groupId.localeCompare(b.groupId)),
    incompatibleRefs: incompatible.sort((a, b) => a.linkId.localeCompare(b.linkId)),
    projectSummaries,
    totals,
  };
}

function computePoolMaterialsForGroups(
  groupResources: readonly SharedResourceRecord[],
  contributions: readonly ResolvedContribution[],
  resourceById: ReadonlyMap<string, SharedResourceRecord>,
): { materialByUnit: Record<string, number>; materialCount: number } {
  const materialByUnit: Record<string, number> = {};
  let materialCount = 0;
  for (const res of groupResources) {
    if (res.kind !== 'material') continue;
    materialCount++;
    let total = 0;
    for (const c of contributions) {
      if (c.resource.id !== res.id || !resourceById.has(res.id)) continue;
      const plan = c.project.plan;
      const schedule = c.project.schedule;
      for (const task of plan.tasks) {
        const timing = schedule.byTask.get(task.id);
        if (!timing || timing.summary) continue;
        for (const asg of task.assignments) {
          if (asg.resourceId !== c.link.localResourceId) continue;
          if (!Number.isFinite(asg.amount) || asg.amount <= 0) continue;
          total += asg.amount;
        }
      }
    }
    const unitKey = res.unit || 'u';
    materialByUnit[unitKey] = (materialByUnit[unitKey] ?? 0) + total;
  }
  return { materialByUnit, materialCount };
}


// Re-exported helpers used by the UI and tests.
export { computeUtilization as computePoolUtilization };
export { unionClockMinutes as unionOverloadedClockMinutes };
export { unionClockMinutesInWindow as unionOverloadedClockMinutesInWindow };

/** Convenience wrapper: histogram for a single shared resource (null when not found). */
export function computeSharedResourceHistogram(
  input: PoolAnalyticsInput,
  sharedResourceId: string,
): PoolResourceHistogramResult | null {
  const result = computeSharedPoolAnalytics(input);
  return result.resources.find((r) => r.resourceId === sharedResourceId) ?? null;
}
