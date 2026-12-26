// CHR-206-C C3: Shared-authority projection of linked local resources into project plans.
//
// Data authority reminder:
// - The shared resource (inside its pool) owns kind, calendar, capacity, availability,
//   rate, unit, cost and lifecycle status.
// - The local project only owns the local resource id (referenced by assignments),
//   assignment amounts/contours/ignoreCalendar and cosmetic labels.
//
// `scheduleMultiProject` builds each task axis from the project's own calendars and from
// the *local* resource records of the plan. When a local resource is explicitly linked to
// a shared resource, those local calendar/capacity fields are stale copies. This module
// derives an EFFECTIVE plan view where each validly linked renewable local resource is
// projected from the shared record using the POOL clock (pool.timeZone + pool.calendars).
//
// The projection only affects internal temporal derivation (task working windows). It is
// never persisted into the stored project payload; the shared record stays the only source
// of truth. Resources whose shared calendar cannot be resolved are reported honestly as
// incompatible references and left untouched (their capacity is never invented).

import {
  sharedResourceAsMinuteResource,
  type ResourceLinkRecord,
  type ResourcePoolRecord,
  type SharedResourceRecord,
} from './pool-types.js';
import type { PoolAnalyticsLink, PoolAnalyticsProject, PoolIncompatibleRef } from './pool-capacity.js';
import type { MultiProjectInputProject } from './portfolio-scheduler.js';
import type { MultiProjectScheduleResult } from './portfolio-types.js';
import type { MinuteSchedule, MinuteTiming } from './professional-scheduler.js';
import { CalendarIndex } from './professional-calendar.js';
import {
  HORIZON_MINUTES,
  MAX_INSTANT,
  MIN_INSTANT,
  MINUTES_PER_DAY,
  planningOrigin,
  type Interval,
  type MinuteResource,
  type ProfessionalPlan,
} from './professional-types.js';

export interface EffectiveProjectView {
  /** Effective inputs ready for `scheduleMultiProject` / capacity profiles. */
  projects: MultiProjectInputProject[];
  /** Valid links whose shared calendar/pool cannot be resolved (never guessed). */
  incompatible: PoolIncompatibleRef[];
  /** Number of absolute shared-capacity windows synthesized (diagnostics). */
  windowCount: number;
}

interface PoolCalendarView {
  calendar: CalendarIndex;
  calendarId: string;
  zero: boolean;
}

function poolCalendarFor(resource: SharedResourceRecord, pool: ResourcePoolRecord): PoolCalendarView | null {
  const calendarId = resource.calendarId ?? pool.calendarId;
  if (!pool.calendars.some((c) => c.id === calendarId)) return null;
  if (!pool.calendars.some((c) => c.id === pool.calendarId)) return null;
  try {
    return { calendar: new CalendarIndex(pool.timeZone, pool.calendars), calendarId: pool.calendarId, zero: false };
  } catch {
    return null;
  }
}

/** Public calendar resolution for the pool clock; null means the calendar cannot be resolved. */
export function poolCalendarView(resource: SharedResourceRecord, pool: ResourcePoolRecord): { calendar: CalendarIndex; calendarId: string } | null {
  const view = poolCalendarFor(resource, pool);
  return view ? { calendar: view.calendar, calendarId: view.calendarId } : null;
}

/** A calendar index that never yields working windows (used for zero-capacity / unresolved resources). */
export function emptyCalendarView(zone: string): { calendar: CalendarIndex; calendarId: string } {
  return {
    calendar: new CalendarIndex(zone, [{
      id: '__unavailable__', name: 'No disponible', week: [[], [], [], [], [], [], []], exceptions: [],
    }]),
    calendarId: '__unavailable__',
  };
}

export function isSharedResourceActive(resource: SharedResourceRecord): boolean {
  return resource.status === 'active' && resource.active;
}

/**
 * Absolute [start, end) windows (UTC epoch minutes) where the shared renewable resource has
 * positive capacity under the POOL clock: pool calendar ∩ resource calendar ∩ availability.
 * The list is independent of project timezones, so it can be shared across projects.
 */
export function sharedWorkingWindows(
  resource: SharedResourceRecord,
  pool: ResourcePoolRecord,
  from: number,
  to: number,
): Interval[] | null {
  if (resource.kind === 'material') return [];
  const view = poolCalendarFor(resource, pool);
  if (!view) return null;
  const minuteResource = sharedResourceAsMinuteResource(resource);
  const firstDay = Math.floor(Math.max(from, MIN_INSTANT) / MINUTES_PER_DAY);
  const lastDay = Math.floor((Math.min(to, MAX_INSTANT) - 1) / MINUTES_PER_DAY);
  const out: Interval[] = [];
  for (let day = firstDay; day <= lastDay; day++) {
    for (const part of view.calendar.capacity(minuteResource, view.calendarId, day)) {
      if (part.end <= part.start || part.capacityPct <= 0) continue;
      const start = Math.max(part.start, from);
      const end = Math.min(part.end, to);
      if (start < end) out.push({ start, end });
    }
  }
  return out;
}

/**
 * Builds the effective plan view for every project:
 * - Validly linked renewable local resources are replaced by a projection whose working
 *   windows come exclusively from the shared record (pool clock). The local id is kept so
 *   assignments and identities stay stable.
 * - Linked shared resources with an unresolvable pool/resource calendar are reported as
 *   incompatible (code `invalid-calendar`) and projected as non-working; no stale local
 *   calendar is silently reused.
 * - Material and unlinked resources are untouched.
 */
export function buildEffectiveProjects(
  projects: readonly MultiProjectInputProject[],
  pools: readonly ResourcePoolRecord[],
  sharedResources: readonly SharedResourceRecord[],
  resourceLinks: readonly ResourceLinkRecord[],
): EffectiveProjectView {
  const poolById = new Map(pools.map((p) => [p.id, p]));
  const sharedById = new Map(sharedResources.map((r) => [r.id, r]));
  const projectById = new Map(projects.map((p) => [p.projectId, p]));

  // Resolve valid links and detect calendar incompatibilities up front.
  const incompatible: PoolIncompatibleRef[] = [];
  const validByProject = new Map<string, ResourceLinkRecord[]>();
  for (const link of resourceLinks) {
    if (link.status !== 'valid') continue;
    if (!projectById.has(link.projectId)) continue;
    const shared = sharedById.get(link.sharedResourceId);
    if (!shared) continue;
    const pool = poolById.get(shared.poolId);
    if (!pool || !poolById.has(link.poolId)) continue;
    if (shared.kind === 'material') {
      const list = validByProject.get(link.projectId) ?? [];
      list.push(link);
      validByProject.set(link.projectId, list);
      continue;
    }
    if (!poolCalendarFor(shared, pool)) {
      incompatible.push({
        linkId: link.id,
        projectId: link.projectId,
        localResourceId: link.localResourceId,
        poolId: link.poolId,
        sharedResourceId: link.sharedResourceId,
        declaredStatus: link.status,
        code: 'invalid-calendar',
        detail: 'El calendario del pool o del recurso compartido no existe: la capacidad no se puede determinar.',
      });
      continue;
    }
    const list = validByProject.get(link.projectId) ?? [];
    list.push(link);
    validByProject.set(link.projectId, list);
  }

  // Union of horizons per shared resource (only for projects that actually link it).
  const horizonByShared = new Map<string, { from: number; to: number }>();
  for (const project of projects) {
    const plan = project.project.professionalPlan;
    if (!plan) continue;
    const origin = planningOrigin(plan);
    const lower = Math.max(MIN_INSTANT, origin - HORIZON_MINUTES);
    const upper = Math.min(MAX_INSTANT, origin + HORIZON_MINUTES);
    for (const link of validByProject.get(project.projectId) ?? []) {
      const shared = sharedById.get(link.sharedResourceId);
      if (!shared || shared.kind === 'material') continue;
      if (!plan.resources.some((r) => r.id === link.localResourceId)) continue;
      const current = horizonByShared.get(shared.id);
      if (!current) horizonByShared.set(shared.id, { from: lower, to: upper });
      else {
        current.from = Math.min(current.from, lower);
        current.to = Math.max(current.to, upper);
      }
    }
  }

  const windowsByShared = new Map<string, Interval[]>();
  let windowCount = 0;
  for (const [sharedId, range] of horizonByShared) {
    const shared = sharedById.get(sharedId)!;
    const pool = poolById.get(shared.poolId)!;
    const windows = sharedWorkingWindows(shared, pool, range.from, range.to);
    windowsByShared.set(sharedId, windows ?? []);
    windowCount += windows?.length ?? 0;
  }

  const effectiveProjects: MultiProjectInputProject[] = [];
  for (const project of projects) {
    const plan = project.project.professionalPlan;
    if (!plan) {
      effectiveProjects.push(project);
      continue;
    }
    const links = (validByProject.get(project.projectId) ?? []).slice().sort((a, b) => a.id.localeCompare(b.id));
    const linkByLocal = new Map<string, ResourceLinkRecord>();
    const seenLocal = new Set<string>();
    const seenShared = new Set<string>();
    for (const link of links) {
      // Duplicate links are resolved by C2 analytics; the projection uses the first one by id.
      if (seenLocal.has(link.localResourceId) || seenShared.has(link.sharedResourceId)) continue;
      seenLocal.add(link.localResourceId);
      seenShared.add(link.sharedResourceId);
      linkByLocal.set(link.localResourceId, link);
    }
    if (!linkByLocal.size) {
      effectiveProjects.push(project);
      continue;
    }
    let resourcesChanged = false;
    const resources: MinuteResource[] = plan.resources.map((local) => {
      const link = linkByLocal.get(local.id);
      if (!link) return local;
      const shared = sharedById.get(link.sharedResourceId);
      const pool = shared ? poolById.get(shared.poolId) : undefined;
      if (!shared || !pool) return local;
      if (shared.kind === 'material' || local.kind !== shared.kind) {
        // Materials carry no interval capacity and kind mismatches are rejected as
        // incompatible references by the analytics/verifier: leave the local record as-is
        // (never force capacity to 0, which would turn a reference error into a fake overload).
        return local;
      }
      const calendarOk = poolCalendarFor(shared, pool) !== null;
      const windows = calendarOk ? (windowsByShared.get(shared.id) ?? []) : [];
      resourcesChanged = true;
      return {
        ...local,
        kind: shared.kind,
        calendarId: null,
        // Working windows come from the shared record; the percentage itself is enforced by
        // capacity profiles/analytics, so here we only need positive working windows.
        capacityPct: 100,
        availability: windows.map((w) => ({ start: w.start, end: w.end, capacityPct: 100 })),
        rate: shared.rate,
        unit: shared.unit,
        code: shared.code,
        category: shared.category,
        owner: shared.owner,
        skills: shared.skills,
      };
    });
    if (!resourcesChanged) {
      effectiveProjects.push(project);
      continue;
    }
    const effectivePlan: ProfessionalPlan = { ...plan, resources };
    effectiveProjects.push({
      ...project,
      project: { ...project.project, professionalPlan: effectivePlan },
    });
  }

  return { projects: effectiveProjects, incompatible, windowCount };
}

/**
 * Adapts a global schedule + effective project views into the C2 analytics input shape.
 * Only timings belonging to each project are kept; no timing is invented.
 */
export function buildAnalyticsProjects(
  effectiveProjects: readonly MultiProjectInputProject[],
  schedule: MultiProjectScheduleResult,
): PoolAnalyticsProject[] {
  const out: PoolAnalyticsProject[] = [];
  for (const project of effectiveProjects) {
    const plan = project.project.professionalPlan;
    if (!plan) continue;
    const byTask = new Map<string, MinuteTiming>();
    for (const timing of schedule.timings) {
      if (timing.projectId !== project.projectId) continue;
      byTask.set(timing.taskId, {
        start: timing.start,
        end: timing.end,
        segments: timing.segments.map((s) => ({ start: s.start, end: s.end })),
        pauses: [],
      } as unknown as MinuteTiming);
    }
    const info = schedule.byProject.find((b) => b.projectId === project.projectId);
    const minuteSchedule: MinuteSchedule = {
      valid: true,
      start: info?.start ?? 0,
      finish: info?.finish ?? 0,
      byTask,
      conflicts: [],
      order: [...byTask.keys()],
    };
    out.push({
      projectId: project.projectId,
      projectName: project.project.name,
      projectLineage: project.lineage,
      plan,
      schedule: minuteSchedule,
    });
  }
  return out;
}

/** Link list adapted to C2 analytics input (declared status is preserved verbatim). */
export function analyticsLinksFor(resourceLinks: readonly ResourceLinkRecord[]): PoolAnalyticsLink[] {
  return resourceLinks.map((link) => ({
    id: link.id,
    projectId: link.projectId,
    localResourceId: link.localResourceId,
    poolId: link.poolId,
    sharedResourceId: link.sharedResourceId,
    status: link.status,
    statusReason: link.statusReason,
    localLabel: link.localLabel,
  }));
}
