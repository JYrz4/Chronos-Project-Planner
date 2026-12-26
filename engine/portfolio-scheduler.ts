// CHR-206-B: Unified multi-project temporal dependency graph, global cycle detection,
// mixed forward/backward scheduling across heterogeneous IANA calendars/timezones/DST,
// split tasks, materialized recurrences, ES/EF/LS/LF, floats, critical chains, and
// non-mutating joint schedule proposals.
//
// Strict scope boundaries:
// - Local resources stay strictly local to their owning project (NO shared resource pools / CHR-206-C).
// - Economic historical execution/baselines are NEVER rewritten and NEVER FX-converted.
// - All node keys use injective encodeRefKey() tuples (never delimiter-split strings).

import { observations } from './management-economics.js';
import {
  encodeRefKey,
  type ExternalDependencyCycleReport,
  type ExternalDependencyCycleStep,
  type ExternalDependencyRecord,
  type ExternalDependencyType,
  type MultiProjectConflict,
  type MultiProjectFeasibilityStatus,
  type MultiProjectProposal,
  type MultiProjectScheduleResult,
  type MultiProjectTaskShift,
  type MultiProjectTaskTiming,
} from './portfolio-types.js';
import { CalendarIndex, intersectIntervals, mergeIntervals, ProjectClock, WorkAxis } from './professional-calendar.js';
import { earliest, latest, place, scheduleProfessional, type Placement, type TaskAxis } from './professional-scheduler.js';
import { earliestWithCuts, latestWithCuts, placeWithCuts } from './professional-splits.js';
import {
  HORIZON_MINUTES,
  MAX_INSTANT,
  MIN_INSTANT,
  MINUTES_PER_DAY,
  planningFloor,
  planningOrigin,
  type Interval,
  type MinuteTask,
  type ProfessionalPlan,
} from './professional-types.js';
import { seriesIndex } from './recurrence-model.js';
import type { ChronosProject } from './types.js';

export interface MultiProjectInputProject {
  projectId: string;
  revision: number;
  lineage: string | null;
  project: ChronosProject;
}

export interface MultiProjectScheduleOptions {
  /** Maximum calendar day visits before reporting 'limit-exceeded'. */
  budgetLimit?: number;
  /** Optional cancellation check (used by Web Worker and tests). */
  shouldCancel?: () => boolean;
  /** Optional progress callback. */
  onProgress?: (phase: string, percent: number) => void;
  /** When true, only considers 'valid' links; suspended/stale/broken are counted and warned. */
  strictLinks?: boolean;
}

interface UnifiedEdge {
  id: string;
  scope: 'internal' | 'external';
  type: ExternalDependencyType;
  lagMinutes: number;
  lagBasis: 'working' | 'elapsed';
  lagCalendar: 'source' | 'target';
  fromKey: string;
  toKey: string;
  fromProjectId: string;
  toProjectId: string;
  fromTaskId: string;
  toTaskId: string;
}

interface UnifiedNode {
  key: string;
  projectId: string;
  projectName: string;
  projectLineage: string | null;
  timeZone: string;
  task: MinuteTask;
  summary: boolean;
  milestone: boolean;
  nominalInstant: number | undefined;
}

interface ProjectContext {
  input: MultiProjectInputProject;
  plan: ProfessionalPlan;
  clock: ProjectClock;
  calendars: CalendarIndex;
  projectAxis: WorkAxis;
  lowerHorizon: number;
  upperHorizon: number;
  floor: number;
  released: boolean;
  reverse: boolean;
  finishBy: number | null;
  resourceById: Map<string, ProfessionalPlan['resources'][number]>;
  summaries: Set<string>;
  recurring: ReturnType<typeof seriesIndex>;
  axesByCalendar: Map<string, WorkAxis>;
}

const PLAN_BUDGET = Symbol('multi-project-budget');
const CANCELED = Symbol('multi-project-canceled');

const startSource = (edge: UnifiedEdge) => edge.type[0] === 'S';
const startTarget = (edge: UnifiedEdge) => edge.type[1] === 'S';
const anchor = (placement: Interval, isStart: boolean) => (isStart ? placement.start : placement.end);

export function taskNodeKey(projectId: string, taskId: string): string {
  return encodeRefKey({ kind: 'task', projectId, lineage: null, taskId });
}

function nowIso(): string {
  return new Date().toISOString();
}

/**
 * Iterative DFS global cycle detection across internal and external dependencies.
 * Returns a readable ordered trace with project, task, link id, scope, and type.
 */
export function detectGlobalCycle(
  projects: readonly MultiProjectInputProject[],
  externalLinks: readonly ExternalDependencyRecord[],
  candidateLink?: Omit<ExternalDependencyRecord, 'id' | 'createdAt' | 'updatedAt' | 'revision' | 'statusReason'> & { id?: string },
): ExternalDependencyCycleReport | null {
  const projectNames = new Map<string, string>();
  const taskTitles = new Map<string, string>();
  const adj = new Map<string, UnifiedEdge[]>();
  const allNodes = new Set<string>();

  const pushEdge = (e: UnifiedEdge) => {
    allNodes.add(e.fromKey);
    allNodes.add(e.toKey);
    const list = adj.get(e.fromKey);
    if (list) list.push(e);
    else adj.set(e.fromKey, [e]);
  };

  for (const entry of projects) {
    projectNames.set(entry.projectId, entry.project.name);
    const plan = entry.project.professionalPlan;
    if (!plan) continue;
    const summaries = new Set(plan.tasks.flatMap((t) => (t.parentId ? [t.parentId] : [])));
    for (const t of plan.tasks) {
      const k = taskNodeKey(entry.projectId, t.id);
      taskTitles.set(k, t.title);
      if (!summaries.has(t.id)) allNodes.add(k);
    }
    for (const dep of plan.dependencies) {
      pushEdge({
        id: dep.id,
        scope: 'internal',
        type: dep.type,
        lagMinutes: dep.lag,
        lagBasis: dep.basis,
        lagCalendar: 'source',
        fromKey: taskNodeKey(entry.projectId, dep.predecessorId),
        toKey: taskNodeKey(entry.projectId, dep.successorId),
        fromProjectId: entry.projectId,
        toProjectId: entry.projectId,
        fromTaskId: dep.predecessorId,
        toTaskId: dep.successorId,
      });
    }
  }

  for (const link of externalLinks) {
    if (link.status !== 'valid') continue;
    if (candidateLink?.id && link.id === candidateLink.id) continue;
    pushEdge({
      id: link.id,
      scope: 'external',
      type: link.type,
      lagMinutes: link.lagMinutes,
      lagBasis: link.lagBasis,
      lagCalendar: link.lagCalendar,
      fromKey: taskNodeKey(link.sourceProjectId, link.sourceTaskId),
      toKey: taskNodeKey(link.targetProjectId, link.targetTaskId),
      fromProjectId: link.sourceProjectId,
      toProjectId: link.targetProjectId,
      fromTaskId: link.sourceTaskId,
      toTaskId: link.targetTaskId,
    });
  }

  if (candidateLink && candidateLink.status === 'valid') {
    pushEdge({
      id: candidateLink.id ?? 'candidate-link',
      scope: 'external',
      type: candidateLink.type,
      lagMinutes: candidateLink.lagMinutes,
      lagBasis: candidateLink.lagBasis,
      lagCalendar: candidateLink.lagCalendar,
      fromKey: taskNodeKey(candidateLink.sourceProjectId, candidateLink.sourceTaskId),
      toKey: taskNodeKey(candidateLink.targetProjectId, candidateLink.targetTaskId),
      fromProjectId: candidateLink.sourceProjectId,
      toProjectId: candidateLink.targetProjectId,
      fromTaskId: candidateLink.sourceTaskId,
      toTaskId: candidateLink.targetTaskId,
    });
  }

  // Color: 0 = unvisited, 1 = on stack, 2 = done
  const color = new Map<string, number>();
  const parentEdge = new Map<string, UnifiedEdge>();

  for (const startKey of allNodes) {
    if ((color.get(startKey) ?? 0) !== 0) continue;
    const stack: Array<{ key: string; idx: number }> = [{ key: startKey, idx: 0 }];
    color.set(startKey, 1);

    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      const edges = adj.get(top.key) ?? [];
      if (top.idx >= edges.length) {
        color.set(top.key, 2);
        stack.pop();
        continue;
      }
      const edge = edges[top.idx++];
      const nextColor = color.get(edge.toKey) ?? 0;
      if (nextColor === 0) {
        parentEdge.set(edge.toKey, edge);
        color.set(edge.toKey, 1);
        stack.push({ key: edge.toKey, idx: 0 });
      } else if (nextColor === 1) {
        // Reconstruct cycle from edge.toKey -> ... -> top.key -> edge.toKey
        const cycleEdges: UnifiedEdge[] = [edge];
        let cur = top.key;
        const guard = new Set<string>();
        while (cur !== edge.toKey && !guard.has(cur)) {
          guard.add(cur);
          const pe = parentEdge.get(cur);
          if (!pe) break;
          cycleEdges.push(pe);
          cur = pe.fromKey;
        }
        cycleEdges.reverse();
        const steps: ExternalDependencyCycleStep[] = cycleEdges.map((ce) => ({
          projectId: ce.fromProjectId,
          projectName: projectNames.get(ce.fromProjectId) ?? ce.fromProjectId,
          taskId: ce.fromTaskId,
          taskTitle: taskTitles.get(ce.fromKey) ?? ce.fromTaskId,
          linkId: ce.id,
          linkScope: ce.scope,
          type: ce.type,
          direction: 'forward',
        }));
        const trace = steps
          .map((s) => `${s.projectName} · ${s.taskTitle} [${s.linkScope === 'external' ? 'EXT' : 'INT'} ${s.type}]`)
          .join(' → ');
        const closing = cycleEdges[cycleEdges.length - 1];
        const closingLabel = `${projectNames.get(closing.toProjectId) ?? closing.toProjectId} · ${taskTitles.get(closing.toKey) ?? closing.toTaskId}`;
        return {
          hasCycle: true,
          message: `Ciclo global detectado: ${trace} → ${closingLabel}`,
          steps,
        };
      }
    }
  }

  return null;
}

function countConnectedComponents(keys: string[], adjUndirected: Map<string, string[]>): number {
  const seen = new Set<string>();
  let components = 0;
  for (const k of keys) {
    if (seen.has(k)) continue;
    components++;
    const stack = [k];
    seen.add(k);
    while (stack.length > 0) {
      const cur = stack.pop()!;
      for (const next of adjUndirected.get(cur) ?? []) {
        if (!seen.has(next)) {
          seen.add(next);
          stack.push(next);
        }
      }
    }
  }
  return components;
}

function computeProjectEconomics(project: ChronosProject): {
  currency: string | null;
  actualMinor: string | null;
  budgetMinor: string | null;
  economicStatus: 'unchanged' | 'unknown' | 'historical-preserved';
} {
  const mgmt = project.management;
  if (!mgmt) {
    return { currency: null, actualMinor: null, budgetMinor: null, economicStatus: 'unknown' };
  }
  const obs = observations(mgmt.execution, mgmt.statusAt);
  let actualSum: bigint | null = null;
  for (const entry of obs.values()) {
    if (entry.actual !== null) {
      actualSum = (actualSum ?? 0n) + BigInt(Math.round(entry.actual));
    }
  }
  let budgetSum: bigint | null = null;
  for (const item of mgmt.budgets ?? []) {
    const amount = item.total ?? item.fixed;
    if (typeof amount === 'number' && Number.isFinite(amount)) {
      budgetSum = (budgetSum ?? 0n) + BigInt(Math.round(amount));
    }
  }
  return {
    currency: mgmt.currency ?? null,
    actualMinor: actualSum !== null ? actualSum.toString() : null,
    budgetMinor: budgetSum !== null ? budgetSum.toString() : null,
    economicStatus: actualSum !== null || budgetSum !== null ? 'historical-preserved' : 'unchanged',
  };
}

function emptyResult(
  status: MultiProjectFeasibilityStatus,
  startedAtMs: number,
  budgetLimit: number,
  conflicts: MultiProjectConflict[],
  projectCount: number,
  cycle: ExternalDependencyCycleReport | null = null,
  extra: Partial<MultiProjectScheduleResult> = {},
): MultiProjectScheduleResult {
  return {
    status,
    generatedAt: nowIso(),
    horizonOrigin: 0,
    horizonFinish: 0,
    projectCount,
    taskCount: 0,
    activeExternalLinks: 0,
    suspendedExternalLinks: 0,
    staleOrBrokenLinks: 0,
    criticalChains: [],
    criticalLinkIds: [],
    cycle,
    conflicts,
    timings: [],
    shifts: [],
    byProject: [],
    diagnostics: {
      durationMs: Number((performance.now() - startedAtMs).toFixed(2)),
      daysVisited: 0,
      budgetLimit,
      componentsCount: 0,
      notes: [],
    },
    ...extra,
  };
}

/**
 * Schedules a set of projects jointly with active cross-project dependencies.
 * Never mutates the input projects or links.
 */
export function scheduleMultiProject(
  projects: readonly MultiProjectInputProject[],
  externalLinks: readonly ExternalDependencyRecord[],
  options: MultiProjectScheduleOptions = {},
): MultiProjectScheduleResult {
  const startedAtMs = performance.now();
  const budgetLimit = Math.max(50_000, Math.min(5_000_000, options.budgetLimit ?? 1_200_000));
  const shouldCancel = options.shouldCancel;
  const conflicts: MultiProjectConflict[] = [];
  const report = (
    kind: MultiProjectConflict['kind'],
    severity: MultiProjectConflict['severity'],
    message: string,
    projectIds: string[] = [],
    taskKeys: string[] = [],
    linkIds: string[] = [],
  ) => {
    conflicts.push({ kind, severity, message, projectIds, taskKeys, linkIds });
  };

  if (shouldCancel?.()) {
    return emptyResult('canceled', startedAtMs, budgetLimit, conflicts, projects.length);
  }

  options.onProgress?.('graph', 10);

  const projectById = new Map<string, MultiProjectInputProject>();
  for (const p of projects) projectById.set(p.projectId, p);

  // Classify external links
  const activeLinks: ExternalDependencyRecord[] = [];
  let suspendedCount = 0;
  let staleOrBrokenCount = 0;

  for (const link of externalLinks) {
    if (link.status === 'suspended') {
      suspendedCount++;
      continue;
    }
    const srcProj = projectById.get(link.sourceProjectId);
    const dstProj = projectById.get(link.targetProjectId);
    if (!srcProj || !dstProj) {
      staleOrBrokenCount++;
      report(
        'broken-link',
        'warning',
        `Dependencia externa '${link.id}' referencia un proyecto fuera de la vista actual o eliminado.`,
        [link.sourceProjectId, link.targetProjectId],
        [],
        [link.id],
      );
      continue;
    }
    if (link.status === 'broken') {
      staleOrBrokenCount++;
      report(
        'broken-link',
        'warning',
        `Dependencia externa rota '${link.id}': ${link.statusReason ?? 'origen o destino inexistente.'}`,
        [link.sourceProjectId, link.targetProjectId],
        [],
        [link.id],
      );
      continue;
    }
    if (link.status === 'stale') {
      staleOrBrokenCount++;
      report(
        'stale-link',
        'warning',
        `Dependencia externa obsoleta '${link.id}': ${link.statusReason ?? 'el linaje del proyecto cambió tras restauración.'}`,
        [link.sourceProjectId, link.targetProjectId],
        [],
        [link.id],
      );
      continue;
    }
    if (!srcProj.project.professionalPlan || !dstProj.project.professionalPlan) {
      staleOrBrokenCount++;
      report(
        'unsupported',
        'error',
        `La dependencia externa '${link.id}' involucra un proyecto legacy por días sin motor de minutos. Conviértelo antes de planificar conjuntamente.`,
        [link.sourceProjectId, link.targetProjectId],
        [],
        [link.id],
      );
      continue;
    }
    const srcTask = srcProj.project.professionalPlan.tasks.find((t) => t.id === link.sourceTaskId);
    const dstTask = dstProj.project.professionalPlan.tasks.find((t) => t.id === link.targetTaskId);
    if (!srcTask || !dstTask) {
      staleOrBrokenCount++;
      report(
        'broken-link',
        'warning',
        `Dependencia externa '${link.id}' apunta a una tarea inexistente o eliminada.`,
        [link.sourceProjectId, link.targetProjectId],
        [],
        [link.id],
      );
      continue;
    }
    activeLinks.push(link);
  }

  // Global cycle check (before spending calendar budget)
  const cycle = detectGlobalCycle(projects, activeLinks);
  if (cycle) {
    report(
      'cycle',
      'error',
      cycle.message,
      [...new Set(cycle.steps.map((s) => s.projectId))],
      cycle.steps.map((s) => taskNodeKey(s.projectId, s.taskId)),
      cycle.steps.map((s) => s.linkId),
    );
    return emptyResult('cycle', startedAtMs, budgetLimit, conflicts, projects.length, cycle, {
      activeExternalLinks: activeLinks.length,
      suspendedExternalLinks: suspendedCount,
      staleOrBrokenLinks: staleOrBrokenCount,
    });
  }

  options.onProgress?.('calendars', 25);

  let daysVisited = 0;
  const visit = () => {
    if (++daysVisited > budgetLimit) throw PLAN_BUDGET;
    if ((daysVisited & 0x3fff) === 0 && shouldCancel?.()) throw CANCELED;
  };

  // Build per-project calendar contexts
  const contexts = new Map<string, ProjectContext>();
  const nodes = new Map<string, UnifiedNode>();
  const allEdges: UnifiedEdge[] = [];
  const leafKeys: string[] = [];
  const incoming = new Map<string, UnifiedEdge[]>();
  const outgoing = new Map<string, UnifiedEdge[]>();
  const undirected = new Map<string, string[]>();

  let globalLower = Infinity;
  let globalUpper = -Infinity;

  try {
    for (const input of projects) {
      const plan = input.project.professionalPlan;
      if (!plan) {
        report(
          'unsupported',
          'warning',
          `El proyecto '${input.project.name}' usa el motor legacy por días; se excluye del grafo al minuto.`,
          [input.projectId],
        );
        continue;
      }
      const lowerHorizon = Math.max(MIN_INSTANT, planningOrigin(plan) - HORIZON_MINUTES);
      const upperHorizon = Math.min(MAX_INSTANT, planningOrigin(plan) + HORIZON_MINUTES);
      globalLower = Math.min(globalLower, lowerHorizon);
      globalUpper = Math.max(globalUpper, upperHorizon);

      const clock = new ProjectClock(plan.timeZone);
      const calendars = new CalendarIndex(plan.timeZone, plan.calendars);
      const projectAxis = new WorkAxis(lowerHorizon, upperHorizon, calendars.calendar(plan.calendarId), visit);
      const summaries = new Set(plan.tasks.flatMap((t) => (t.parentId ? [t.parentId] : [])));
      const recurring = seriesIndex(plan);
      const ctx: ProjectContext = {
        input,
        plan,
        clock,
        calendars,
        projectAxis,
        lowerHorizon,
        upperHorizon,
        floor: planningFloor(plan),
        released: !plan.backward || plan.backward.useStart,
        reverse: Boolean(plan.backward),
        finishBy: plan.backward?.finishBy ?? null,
        resourceById: new Map(plan.resources.map((r) => [r.id, r])),
        summaries,
        recurring,
        axesByCalendar: new Map(),
      };
      contexts.set(input.projectId, ctx);

      for (const task of plan.tasks) {
        const key = taskNodeKey(input.projectId, task.id);
        const isSummary = summaries.has(task.id);
        const nominal = !task.manual && !['MSO', 'MFO', 'SNET'].includes(task.constraint.kind)
          ? recurring.get(task.id)?.slot?.instant
          : undefined;
        nodes.set(key, {
          key,
          projectId: input.projectId,
          projectName: input.project.name,
          projectLineage: input.lineage,
          timeZone: plan.timeZone,
          task,
          summary: isSummary,
          milestone: !isSummary && task.duration === 0,
          nominalInstant: nominal,
        });
        if (!isSummary) {
          leafKeys.push(key);
          incoming.set(key, []);
          outgoing.set(key, []);
          undirected.set(key, []);
        }
      }

      for (const dep of plan.dependencies) {
        const fromKey = taskNodeKey(input.projectId, dep.predecessorId);
        const toKey = taskNodeKey(input.projectId, dep.successorId);
        if (!incoming.has(toKey) || !outgoing.has(fromKey)) continue;
        const edge: UnifiedEdge = {
          id: `${input.projectId}:${dep.id}`,
          scope: 'internal',
          type: dep.type,
          lagMinutes: dep.lag,
          lagBasis: dep.basis,
          lagCalendar: 'source',
          fromKey,
          toKey,
          fromProjectId: input.projectId,
          toProjectId: input.projectId,
          fromTaskId: dep.predecessorId,
          toTaskId: dep.successorId,
        };
        allEdges.push(edge);
        incoming.get(toKey)!.push(edge);
        outgoing.get(fromKey)!.push(edge);
        undirected.get(fromKey)!.push(toKey);
        undirected.get(toKey)!.push(fromKey);
      }
    }

    for (const link of activeLinks) {
      const fromKey = taskNodeKey(link.sourceProjectId, link.sourceTaskId);
      const toKey = taskNodeKey(link.targetProjectId, link.targetTaskId);
      if (!incoming.has(toKey) || !outgoing.has(fromKey)) {
        report(
          'broken-link',
          'warning',
          `Dependencia externa '${link.id}' conecta una tarea resumen o no planificable.`,
          [link.sourceProjectId, link.targetProjectId],
          [fromKey, toKey],
          [link.id],
        );
        continue;
      }
      const edge: UnifiedEdge = {
        id: link.id,
        scope: 'external',
        type: link.type,
        lagMinutes: link.lagMinutes,
        lagBasis: link.lagBasis,
        lagCalendar: link.lagCalendar,
        fromKey,
        toKey,
        fromProjectId: link.sourceProjectId,
        toProjectId: link.targetProjectId,
        fromTaskId: link.sourceTaskId,
        toTaskId: link.targetTaskId,
      };
      allEdges.push(edge);
      incoming.get(toKey)!.push(edge);
      outgoing.get(fromKey)!.push(edge);
      undirected.get(fromKey)!.push(toKey);
      undirected.get(toKey)!.push(fromKey);
    }

    // Topological order (Kahn's algorithm)
    const inDeg = new Map<string, number>();
    for (const k of leafKeys) inDeg.set(k, incoming.get(k)!.length);
    const queue = leafKeys.filter((k) => inDeg.get(k) === 0).sort();
    const order: string[] = [];
    let qi = 0;
    while (qi < queue.length) {
      const k = queue[qi++];
      order.push(k);
      for (const e of outgoing.get(k)!) {
        const nextDeg = inDeg.get(e.toKey)! - 1;
        inDeg.set(e.toKey, nextDeg);
        if (nextDeg === 0) queue.push(e.toKey);
      }
    }

    const componentsCount = countConnectedComponents(leafKeys, undirected);

    const shiftLag = (edge: UnifiedEdge, value: number): number => {
      if (edge.lagBasis === 'elapsed' || edge.lagMinutes === 0) return value + edge.lagMinutes;
      const calCtx = contexts.get(edge.lagCalendar === 'target' ? edge.toProjectId : edge.fromProjectId)!;
      return calCtx.projectAxis.shift(value, edge.lagMinutes) ?? (edge.lagMinutes < 0 ? -Infinity : Infinity);
    };

    const inverseLag = (edge: UnifiedEdge, limit: number): number => {
      if (edge.lagBasis === 'elapsed' || edge.lagMinutes === 0) return limit - edge.lagMinutes;
      const calCtx = contexts.get(edge.lagCalendar === 'target' ? edge.toProjectId : edge.fromProjectId)!;
      if (edge.lagMinutes > 0) return calCtx.projectAxis.shift(limit, -edge.lagMinutes) ?? calCtx.lowerHorizon - 1;
      const after = calCtx.projectAxis.shift(limit + 1, -edge.lagMinutes);
      return after === null ? calCtx.upperHorizon : after - 1;
    };

    const axisFor = (ctx: ProjectContext, task: MinuteTask, ignoreResources = false): TaskAxis | null => {
      const resources = task.assignments
        .map((allocation) => ({ allocation, resource: ctx.resourceById.get(allocation.resourceId) }))
        .filter((item): item is { allocation: typeof item.allocation; resource: NonNullable<typeof item.resource> } => Boolean(item.resource));
      const renewable = resources.filter(({ resource }) => resource.kind !== 'material');
      const participants = ignoreResources ? [] : renewable.filter(({ allocation }) => !allocation.ignoreCalendar);
      const ids = [...new Set([ctx.plan.calendarId, ...(task.calendarId ? [task.calendarId] : [])])].sort();
      const cacheKey = JSON.stringify([ids, participants.map(({ resource }) => resource.id).sort(), task.basis]);
      let work = ctx.axesByCalendar.get(cacheKey);
      if (!work) {
        const cachedDays = new Map<number, Interval[]>();
        work = new WorkAxis(ctx.lowerHorizon, ctx.upperHorizon, (day) => {
          const cached = cachedDays.get(day);
          if (cached) return cached;
          let intervals = [{ start: day * MINUTES_PER_DAY, end: (day + 1) * MINUTES_PER_DAY }];
          if (task.basis === 'working' || participants.length) {
            for (const calId of ids) intervals = intersectIntervals(intervals, ctx.calendars.calendar(calId)(day));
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
        }, visit);
        ctx.axesByCalendar.set(cacheKey, work);
      }
      const workRate = renewable.length ? renewable.reduce((sum, { allocation }) => sum + allocation.amount / 100, 0) : null;
      const driven = task.type === 'fixed-work' || (task.type === 'fixed-units' && task.work !== null);
      if (driven && !ignoreResources && (task.work === null || (task.work > 0 && !workRate))) {
        report(
          'constraint',
          'error',
          `La tarea '${task.title}' (${ctx.input.project.name}) requiere trabajo y dedicación renovable > 0.`,
          [ctx.input.projectId],
          [taskNodeKey(ctx.input.projectId, task.id)],
        );
        return null;
      }
      const duration = driven && !ignoreResources ? (task.work === 0 ? 0 : Math.ceil(task.work! / workRate! - 1e-10)) : task.duration;
      return {
        work,
        duration,
        workRate,
        continuous: task.basis === 'elapsed',
        continuousWithoutCalendar: task.basis === 'elapsed' && !participants.length,
      };
    };

    const constraintLimits = (ctx: ProjectContext, node: UnifiedNode) => {
      const { kind, at } = node.task.constraint;
      const nominal = node.nominalInstant;
      // A backward (reverse) project without an explicit start floor is not released
      // from the project origin: its roots have no lower bound other than the horizon floor.
      const baseStart = ctx.released || !ctx.reverse ? ctx.floor : ctx.lowerHorizon;
      return {
        low: {
          start: Math.max(
            baseStart,
            ctx.released || !ctx.reverse ? (nominal ?? ctx.floor) : (nominal ?? baseStart),
            node.task.leveledStart ?? baseStart,
            kind === 'SNET' || kind === 'MSO' ? at! : baseStart,
            kind === 'MFO' && at !== null ? at : baseStart,
          ),
          end: kind === 'FNET' || kind === 'MFO' ? at! : baseStart,
        },
        high: {
          start: kind === 'SNLT' || kind === 'MSO' ? at! : ctx.upperHorizon,
          end: Math.min(kind === 'FNLT' || kind === 'MFO' ? at! : ctx.upperHorizon, node.task.leveledEnd ?? ctx.upperHorizon),
        },
      };
    };

    // Latest admissible placement for a task given its own hard limits, its project cap
    // (finishBy or its early finish) and the already placed successors in refMap.
    const allowedHigh = (node: UnifiedNode, ctx: ProjectContext, refMap: ReadonlyMap<string, Placement>, defaultEnd: number) => {
      const { high } = constraintLimits(ctx, node);
      const projCap = ctx.finishBy !== null
        ? ctx.finishBy
        : (projectEarlyFinish.get(ctx.input.projectId) ?? defaultEnd);
      high.end = Math.min(high.end, projCap);
      for (const edge of outgoing.get(node.key)!) {
        const succ = refMap.get(edge.toKey);
        if (succ) {
          const target = startSource(edge) ? 'start' : 'end';
          high[target] = Math.min(high[target], inverseLag(edge, anchor(succ, startTarget(edge))));
        }
      }
      return high;
    };

    options.onProgress?.('early', 45);

    const earlyMap = new Map<string, Placement>();
    const selectedMap = new Map<string, Placement>();
    const axesMap = new Map<string, TaskAxis>();
    const reasonsMap = new Map<string, string[]>();
    let globalFinish = -Infinity;
    let globalOrigin = Infinity;

    // Preliminary backward placement for unreleased backward projects (finishBy anchor).
    // Forward projects that depend on these tasks can then be placed after their latest
    // position, instead of failing with "predecessor has no computed dates".
    const preLateMap = new Map<string, Placement>();
    for (const key of [...order].reverse()) {
      const node = nodes.get(key)!;
      const ctx = contexts.get(node.projectId)!;
      if (ctx.released || !ctx.reverse || node.task.manual) continue;
      const axis = axesMap.get(key) ?? axisFor(ctx, node.task);
      if (!axis) continue;
      axesMap.set(key, axis);
      const high = allowedHigh(node, ctx, preLateMap, ctx.finishBy ?? ctx.upperHorizon);
      const last = node.task.cuts?.length
        ? latestWithCuts(axis, node.task.cuts, high, ctx.projectAxis)
        : latest(axis, high);
      if (!last || last.start > high.start || last.end > high.end) continue;
      preLateMap.set(key, last);
    }

    for (const key of order) {
      if (shouldCancel?.()) throw CANCELED;
      const node = nodes.get(key)!;
      const ctx = contexts.get(node.projectId)!;
      const axis = axesMap.get(key) ?? axisFor(ctx, node.task);
      const { low, high } = constraintLimits(ctx, node);
      let anchored = ctx.released || node.task.manual !== null || low.start > ctx.floor || low.end > ctx.floor;
      const reasons: string[] = [
        node.task.manual ? 'Fechas manuales' : ctx.reverse ? 'Planificación inversa' : 'Planificación directa',
      ];
      if (node.task.constraint.at !== null) reasons.push(`Restricción ${node.task.constraint.kind}`);
      let blocked = false;

      for (const edge of incoming.get(key)!) {
        let pred = earlyMap.get(edge.fromKey);
        if (!pred) {
          if (!ctx.released) continue;
          // A forward task may depend on an unreleased backward task: use its preliminary
          // finishBy-driven placement as the predecessor anchor.
          const preliminary = preLateMap.get(edge.fromKey);
          if (preliminary) {
            pred = preliminary;
          } else {
            report(
              'constraint',
              'error',
              `La predecesora '${nodes.get(edge.fromKey)?.task.title ?? edge.fromTaskId}' carece de fechas calculadas.`,
              [edge.fromProjectId, edge.toProjectId],
              [edge.fromKey, key],
              [edge.id],
            );
            blocked = true;
            continue;
          }
        }
        const target = startTarget(edge) ? 'start' : 'end';
        const bound = shiftLag(edge, anchor(pred, startSource(edge)));
        if (!Number.isFinite(bound)) {
          report(
            'horizon',
            'error',
            `El desfase de la dependencia '${edge.id}' sale del horizonte de calendario.`,
            [edge.fromProjectId, edge.toProjectId],
            [edge.fromKey, key],
            [edge.id],
          );
          blocked = true;
          continue;
        }
        anchored = true;
        if (bound >= low[target]) {
          const predNode = nodes.get(edge.fromKey)!;
          reasons.push(`${edge.scope === 'external' ? 'Externa ' : ''}${edge.type} desde ${predNode.projectName} · ${predNode.task.title}`);
        }
        low[target] = Math.max(low[target], bound);
      }

      if (!axis && !node.task.manual) continue;
      if (axis) axesMap.set(key, axis);
      if (blocked && !node.task.manual) continue;
      if (!anchored) {
        if (node.task.constraint.kind === 'ASAP') {
          report(
            'preference',
            'error',
            `La tarea '${node.task.title}' (${node.projectName}) usa ASAP y necesita un inicio mínimo en planificación inversa. Actívalo o elige ALAP.`,
            [node.projectId],
            [key],
          );
        }
        continue;
      }

      let placement: Placement | null;
      if (node.task.manual) {
        const { start, end } = node.task.manual;
        if (node.task.cuts?.length) {
          const checkAxis = axis ?? axisFor(ctx, node.task, true)!;
          const computed = placeWithCuts(checkAxis, start, node.task.cuts, ctx.projectAxis);
          placement = computed ?? { start, end, segments: mergeIntervals([...checkAxis.work.intervals(start, end)]), pauses: [] };
        } else {
          const reqAxis = axisFor(ctx, node.task, true)!;
          placement = { start, end, segments: mergeIntervals([...reqAxis.work.intervals(start, end)]) };
        }
      } else {
        placement = node.task.cuts?.length
          ? earliestWithCuts(axis!, node.task.cuts, low, ctx.projectAxis)
          : earliest(axis!, low);
      }

      if (!placement || placement.end < low.end) {
        report(
          ctx.reverse ? 'horizon' : 'calendar',
          'error',
          `No existe un intervalo factible para '${node.task.title}' (${node.projectName}) dentro del horizonte.`,
          [node.projectId],
          [key],
        );
        continue;
      }
      if (placement.start < low.start || placement.end < low.end || placement.start > high.start || placement.end > high.end) {
        report(
          'constraint',
          'error',
          `La tarea '${node.task.title}' (${node.projectName}) incumple una restricción o dependencia obligatoria.`,
          [node.projectId],
          [key],
        );
        if (!node.task.manual) continue;
      }

      earlyMap.set(key, placement);
      selectedMap.set(key, placement);
      reasonsMap.set(key, reasons);
      globalOrigin = Math.min(globalOrigin, placement.start);
      globalFinish = Math.max(globalFinish, placement.end);
    }

    // Consider backward finishBy targets for the global late horizon
    let lateHorizon = globalFinish;
    for (const ctx of contexts.values()) {
      if (ctx.finishBy !== null) {
        if (globalFinish === -Infinity) lateHorizon = Math.max(lateHorizon, ctx.finishBy);
        else lateHorizon = Math.max(lateHorizon, ctx.finishBy);
      }
    }
    if (!Number.isFinite(globalOrigin)) globalOrigin = Number.isFinite(globalLower) ? globalLower : 0;
    if (!Number.isFinite(globalFinish)) globalFinish = globalOrigin;
    if (!Number.isFinite(lateHorizon)) lateHorizon = globalFinish;

    // Per-project early finish: late dates of unlinked tasks are bounded by their own
    // project finish (or finishBy target), never by unrelated projects' horizons.
    const projectEarlyFinish = new Map<string, number>();
    for (const [key, placement] of earlyMap) {
      const pid = nodes.get(key)!.projectId;
      const prev = projectEarlyFinish.get(pid);
      projectEarlyFinish.set(pid, prev === undefined ? placement.end : Math.max(prev, placement.end));
    }

    options.onProgress?.('late', 70);

    const lateMap = new Map<string, Placement>();
    const hasEarlyError = conflicts.some((c) => c.severity === 'error');
    const measured = (axis: TaskAxis, a: number, b: number) => {
      if (b < a) return -((axis.continuous || !axis.duration) ? a - b : axis.work.between(b, a));
      return (axis.continuous || !axis.duration) ? b - a : axis.work.between(a, b);
    };

    if (!hasEarlyError) {
      const reversed = [...order].reverse();
      for (const key of reversed) {
        if (shouldCancel?.()) throw CANCELED;
        const node = nodes.get(key)!;
        const ctx = contexts.get(node.projectId)!;
        const earlyItem = earlyMap.get(key);
        const axis = axesMap.get(key);
        if (!axis) continue;
        if (node.task.manual && !earlyItem) continue;

        const high = allowedHigh(node, ctx, lateMap, lateHorizon);
        const last = node.task.manual
          ? earlyItem!
          : node.task.cuts?.length
            ? latestWithCuts(axis, node.task.cuts, high, ctx.projectAxis)
            : latest(axis, high);

        if (!last || last.start > high.start || last.end > high.end) {
          report(
            'horizon',
            'error',
            `No cabe '${node.task.title}' (${node.projectName}) antes de su límite tardío.`,
            [node.projectId],
            [key],
          );
          continue;
        }
        lateMap.set(key, last);
        if (earlyItem && (last.start < earlyItem.start || last.end < earlyItem.end)) {
          report(
            'constraint',
            'error',
            `La tarea '${node.task.title}' (${node.projectName}) tiene holgura negativa frente al objetivo o una dependencia externa.`,
            [node.projectId],
            [key],
          );
        }
      }

      // Mixed preference placement:
      // - Forward projects: early by default, ALAP tasks move as late as allowed.
      // - Backward projects: late (against finishBy) by default, ASAP tasks stay early.
      // Tasks from unreleased backward projects without an early placement (roots) are
      // placed here at their latest admissible position before their successors/finishBy.
      const mixedReverse = [...nodes.values()].some(
        (n) => contexts.get(n.projectId)?.reverse && !n.task.manual && n.task.constraint.kind === 'ASAP',
      );
      for (const key of reversed) {
        const node = nodes.get(key)!;
        const ctx = contexts.get(node.projectId)!;
        const earlyItem = earlyMap.get(key);
        const last = lateMap.get(key);
        const axis = axesMap.get(key);
        if (!axis || node.task.manual) continue;

        if (ctx.reverse) {
          if (node.task.constraint.kind === 'ASAP') continue;
          const useLocal = mixedReverse || !earlyItem;
          if (!useLocal) {
            if (last) selectedMap.set(key, last);
            continue;
          }
          const localHigh = allowedHigh(node, ctx, selectedMap, lateHorizon);
          const local = node.task.cuts?.length
            ? latestWithCuts(axis, node.task.cuts, localHigh, ctx.projectAxis)
            : latest(axis, localHigh);
          if (!local || local.start > localHigh.start || local.end > localHigh.end || (earlyItem && local.start < earlyItem.start)) {
            report(
              'constraint',
              'error',
              `La tarea '${node.task.title}' (${node.projectName}) no admite una colocación compatible con sus preferencias y dependencias.`,
              [node.projectId],
              [key],
            );
            continue;
          }
          selectedMap.set(key, local);
          if (!reasonsMap.has(key)) reasonsMap.set(key, ['Planificación inversa']);
          reasonsMap.get(key)?.push('Lo más tarde posible');
        } else {
          if (node.task.constraint.kind !== 'ALAP' || !earlyItem || !last) continue;
          if (last.start < earlyItem.start) continue;
          const localHigh = allowedHigh(node, ctx, selectedMap, lateHorizon);
          const local = node.task.cuts?.length
            ? latestWithCuts(axis, node.task.cuts, localHigh, ctx.projectAxis)
            : latest(axis, localHigh);
          if (local && local.start >= earlyItem.start && local.end <= localHigh.end) {
            selectedMap.set(key, local);
            reasonsMap.get(key)?.push('Preferencia ALAP');
          }
        }
      }

      // Backward projects place work from the end: relationships must be verified explicitly
      // on the final selection (forward placement guarantees them by construction).
      for (const edge of allEdges) {
        const fromCtx = contexts.get(edge.fromProjectId);
        const toCtx = contexts.get(edge.toProjectId);
        if (!fromCtx?.reverse && !toCtx?.reverse) continue;
        const a = selectedMap.get(edge.fromKey);
        const b = selectedMap.get(edge.toKey);
        if (!a || !b) continue;
        const required = shiftLag(edge, anchor(a, startSource(edge)));
        if (!Number.isFinite(required) || required > anchor(b, startTarget(edge))) {
          report(
            'constraint',
            'error',
            `La relación ${edge.type} ${edge.scope === 'external' ? 'externa' : 'interna'} '${edge.id}' no se cumple en la colocación final.`,
            [edge.fromProjectId, edge.toProjectId],
            [edge.fromKey, edge.toKey],
            [edge.id],
          );
        }
      }
    }

    options.onProgress?.('critical', 88);

    // Build leaf timings, floats, driving edges, and deadlines
    const timingByKey = new Map<string, MultiProjectTaskTiming>();
    const criticalLinkIds = new Set<string>();

    for (const key of order) {
      const node = nodes.get(key)!;
      const ctx = contexts.get(node.projectId)!;
      const selected = selectedMap.get(key);
      const earlyItem = earlyMap.get(key);
      // Unreleased backward projects place their ALAP roots only in the late pass:
      // they have a selected placement but no early placement.
      if (!selected) continue;
      const lateItem = lateMap.get(key) ?? null;
      const axis = axesMap.get(key);

      const totalFloat = !node.task.manual && earlyItem && lateItem && axis
        ? measured(axis, earlyItem.start, lateItem.start)
        : null;
      const negativeFloat = totalFloat !== null && totalFloat < 0;
      const critical = !node.task.manual && earlyItem !== undefined && lateItem !== null && (earlyItem.start >= lateItem.start);

      let freeFloat: number | null = null;
      if (!node.task.manual && axis && lateItem && earlyItem) {
        const freeHigh = allowedHigh(node, ctx, selectedMap, lateHorizon);
        const freePlace = node.task.cuts?.length
          ? latestWithCuts(axis, node.task.cuts, freeHigh, ctx.projectAxis)
          : latest(axis, freeHigh);
        freeFloat = freePlace ? measured(axis, selected.start, freePlace.start) : null;
      }

      const drivingLinkIds: string[] = [];
      if (critical && axis && outgoing.get(key)!.length > 0) {
        const next = node.task.cuts?.length
          ? placeWithCuts(axis, selected.start + 1, node.task.cuts, ctx.projectAxis)
          : place(axis, selected.start + 1);
        if (next) {
          for (const edge of outgoing.get(key)!) {
            const succ = selectedMap.get(edge.toKey);
            const succLate = lateMap.get(edge.toKey);
            const succEarly = earlyMap.get(edge.toKey);
            const succCritical = succEarly && succLate ? succEarly.start >= succLate.start : false;
            if (!succ || !succCritical) continue;
            if (shiftLag(edge, anchor(next, startSource(edge))) > anchor(succ, startTarget(edge))) {
              drivingLinkIds.push(edge.id);
              criticalLinkIds.add(edge.id);
            }
          }
        }
      }

      const deadlineMissed = node.task.deadline !== null && selected.end > node.task.deadline;
      if (deadlineMissed) {
        report(
          'deadline',
          'warning',
          `La tarea '${node.task.title}' (${node.projectName}) supera su fecha límite.`,
          [node.projectId],
          [key],
        );
      }

      const activeMinutes = selected.segments.reduce((sum, seg) => sum + seg.end - seg.start, 0);
      const workingMinutes = axis?.continuousWithoutCalendar
        ? selected.segments.reduce((sum, seg) => sum + ctx.projectAxis.between(seg.start, seg.end), 0)
        : activeMinutes;

      timingByKey.set(key, {
        key,
        projectId: node.projectId,
        projectName: node.projectName,
        projectLineage: node.projectLineage,
        taskId: node.task.id,
        taskTitle: node.task.title,
        timeZone: node.timeZone,
        summary: false,
        milestone: node.milestone,
        manual: Boolean(node.task.manual),
        start: selected.start,
        end: selected.end,
        earlyStart: earlyItem?.start ?? selected.start,
        earlyEnd: earlyItem?.end ?? selected.end,
        lateStart: lateItem ? lateItem.start : (earlyItem ? earlyItem.start : null),
        lateEnd: lateItem ? lateItem.end : (earlyItem ? earlyItem.end : null),
        startLocal: ctx.clock.localText(selected.start),
        endLocal: ctx.clock.localText(selected.end),
        durationMinutes: node.task.duration,
        elapsedMinutes: selected.end - selected.start,
        workingMinutes,
        totalFloatMinutes: totalFloat,
        freeFloatMinutes: freeFloat,
        negativeFloat,
        critical,
        drivingLinkIds,
        segments: selected.segments,
        pauses: (selected.pauses ?? []).map((p) => ({
          cutId: p.cutId,
          start: p.start,
          end: p.end,
          basis: p.basis,
          expired: p.expired,
        })),
        reasons: reasonsMap.get(key) ?? [],
        deadlineMissed,
      });
    }

    // Reconstruct critical chains (roots with no critical incoming driving link -> sinks)
    const hasCriticalPred = new Set<string>();
    const drivingAdj = new Map<string, string[]>();
    for (const timing of timingByKey.values()) {
      if (!timing.critical) continue;
      for (const linkId of timing.drivingLinkIds) {
        const edge = allEdges.find((e) => e.id === linkId);
        if (!edge) continue;
        hasCriticalPred.add(edge.toKey);
        const list = drivingAdj.get(timing.key) ?? [];
        list.push(edge.toKey);
        drivingAdj.set(timing.key, list);
      }
    }
    const criticalChains: string[][] = [];
    const maxChains = 25;
    const criticalRoots = [...timingByKey.values()]
      .filter((t) => t.critical && !hasCriticalPred.has(t.key))
      .map((t) => t.key);
    for (const root of criticalRoots) {
      if (criticalChains.length >= maxChains) break;
      const dfs = (cur: string, path: string[]) => {
        if (criticalChains.length >= maxChains) return;
        const nexts = drivingAdj.get(cur) ?? [];
        if (nexts.length === 0) {
          criticalChains.push([...path]);
          return;
        }
        for (const n of nexts) {
          if (path.includes(n)) continue;
          path.push(n);
          dfs(n, path);
          path.pop();
        }
      };
      dfs(root, [root]);
    }

    // Projects that can be pushed by an active external link (directly or transitively).
    // Their standalone single-project schedule is the honest "before" baseline when the
    // project has no approved forecast or manual placement for a task.
    const influencedProjects = new Set<string>();
    for (const edge of allEdges) {
      if (edge.scope === 'external') influencedProjects.add(edge.toProjectId);
    }
    for (let changed = true; changed;) {
      changed = false;
      for (const edge of allEdges) {
        if (influencedProjects.has(edge.fromProjectId) && !influencedProjects.has(edge.toProjectId)) {
          influencedProjects.add(edge.toProjectId);
          changed = true;
        }
      }
    }
    const standaloneCache = new Map<string, ReturnType<typeof scheduleProfessional> | null>();
    const standaloneFor = (projectId: string, plan: ProfessionalPlan) => {
      if (!influencedProjects.has(projectId)) return null;
      if (standaloneCache.has(projectId)) return standaloneCache.get(projectId)!;
      let scheduled: ReturnType<typeof scheduleProfessional> | null = null;
      try {
        scheduled = scheduleProfessional(plan);
      } catch {
        scheduled = null;
      }
      standaloneCache.set(projectId, scheduled);
      return scheduled;
    };

    // Compute shifts vs previous forecast/manual/standalone baseline per task
    const shifts: MultiProjectTaskShift[] = [];
    for (const input of projects) {
      const ctx = contexts.get(input.projectId);
      if (!ctx) continue;
      const prevByTask = new Map<string, { start: number; end: number }>();
      for (const entry of input.project.management?.forecast?.entries ?? []) {
        prevByTask.set(entry.taskId, { start: entry.start, end: entry.end });
      }
      const standalone = standaloneFor(input.projectId, ctx.plan);
      for (const task of ctx.plan.tasks) {
        const key = taskNodeKey(input.projectId, task.id);
        const after = timingByKey.get(key);
        if (!after || after.summary) continue;
        const own = standalone?.byTask.get(task.id);
        const before = prevByTask.get(task.id) ?? task.manual
          ?? (own && !own.summary ? { start: own.start, end: own.end } : null);
        if (!before) continue;
        const ds = after.start - before.start;
        const de = after.end - before.end;
        if (ds !== 0 || de !== 0) {
          shifts.push({
            projectId: input.projectId,
            projectName: input.project.name,
            taskId: task.id,
            taskTitle: task.title,
            beforeStart: before.start,
            beforeEnd: before.end,
            afterStart: after.start,
            afterEnd: after.end,
            deltaStartMinutes: ds,
            deltaEndMinutes: de,
            beforeLocal: ctx.clock.localText(before.start),
            afterLocal: after.startLocal,
            critical: after.critical,
            deadlineMissed: after.deadlineMissed,
          });
        }
      }
    }

    // Build per-project summaries with isolated BigInt economics
    const byProject = projects.map((input) => {
      const ctx = contexts.get(input.projectId);
      const econ = computeProjectEconomics(input.project);
      if (!ctx) {
        return {
          projectId: input.projectId,
          projectName: input.project.name,
          lineage: input.lineage,
          revision: input.revision,
          timeZone: 'UTC',
          direction: 'forward' as const,
          start: null,
          finish: null,
          startLocal: null,
          finishLocal: null,
          deadlineMissed: false,
          criticalTaskCount: 0,
          ...econ,
        };
      }
      const pTimings = [...timingByKey.values()].filter((t) => t.projectId === input.projectId);
      const start = pTimings.length ? Math.min(...pTimings.map((t) => t.start)) : null;
      const finish = pTimings.length ? Math.max(...pTimings.map((t) => t.end)) : null;
      const deadlineMissed = Boolean(ctx.finishBy !== null && finish !== null && finish > ctx.finishBy);
      return {
        projectId: input.projectId,
        projectName: input.project.name,
        lineage: input.lineage,
        revision: input.revision,
        timeZone: ctx.plan.timeZone,
        direction: ctx.reverse ? ('backward' as const) : ('forward' as const),
        start,
        finish,
        startLocal: start !== null ? ctx.clock.localText(start) : null,
        finishLocal: finish !== null ? ctx.clock.localText(finish) : null,
        deadlineMissed,
        criticalTaskCount: pTimings.filter((t) => t.critical).length,
        ...econ,
      };
    });

    const hasBlockingError = conflicts.some((c) => c.severity === 'error');
    const status: MultiProjectFeasibilityStatus = hasBlockingError ? 'infeasible' : 'feasible';
    const finalTimings = [...timingByKey.values()];
    const horizonOrigin = finalTimings.length ? Math.min(...finalTimings.map((t) => t.start)) : globalOrigin;
    const horizonFinish = finalTimings.length ? Math.max(...finalTimings.map((t) => t.end)) : globalFinish;
    options.onProgress?.('done', 100);

    return {
      status,
      generatedAt: nowIso(),
      horizonOrigin,
      horizonFinish,
      projectCount: projects.length,
      taskCount: timingByKey.size,
      activeExternalLinks: activeLinks.length,
      suspendedExternalLinks: suspendedCount,
      staleOrBrokenLinks: staleOrBrokenCount,
      criticalChains,
      criticalLinkIds: [...criticalLinkIds],
      cycle: null,
      conflicts,
      timings: [...timingByKey.values()],
      shifts,
      byProject,
      diagnostics: {
        durationMs: Number((performance.now() - startedAtMs).toFixed(2)),
        daysVisited,
        budgetLimit,
        componentsCount,
        notes: [
          'Recursos locales estrictamente independientes por proyecto (sin nivelación compartida CHR-206-C).',
          'Economía histórica y líneas base preservadas intactas sin conversión de divisas.',
        ],
      },
    };
  } catch (error) {
    if (error === PLAN_BUDGET) {
      report(
        'budget',
        'error',
        `El cálculo multiproyecto agotó el límite de exploración (${budgetLimit} días de calendario).`,
        projects.map((p) => p.projectId),
      );
      return emptyResult('limit-exceeded', startedAtMs, budgetLimit, conflicts, projects.length, null, {
        activeExternalLinks: activeLinks.length,
        suspendedExternalLinks: suspendedCount,
        staleOrBrokenLinks: staleOrBrokenCount,
      });
    }
    if (error === CANCELED) {
      return emptyResult('canceled', startedAtMs, budgetLimit, conflicts, projects.length, null, {
        activeExternalLinks: activeLinks.length,
        suspendedExternalLinks: suspendedCount,
        staleOrBrokenLinks: staleOrBrokenCount,
      });
    }
    throw error;
  }
}

/**
 * Generates a non-mutating multi-project scheduling proposal.
 * If feasible, prepares updated project payloads (via SNET floor updates ONLY on tasks
 * shifted by incoming external dependencies) ready for applyCoordinatedTransaction().
 */
export function buildMultiProjectProposal(
  projects: readonly MultiProjectInputProject[],
  externalLinks: readonly ExternalDependencyRecord[],
  meta: {
    proposalId: string;
    structureRevision: number;
    externalLinksRevision: number;
  },
  options: MultiProjectScheduleOptions = {},
): MultiProjectProposal {
  const schedule = scheduleMultiProject(projects, externalLinks, options);
  const projectVector = projects.map((p) => ({
    projectId: p.projectId,
    revision: p.revision,
    lineage: p.lineage,
  }));

  const blockingReasons = schedule.conflicts
    .filter((c) => c.severity === 'error')
    .map((c) => c.message);

  // Identify tasks directly receiving an active external dependency and whose computed start
  // moved relative to their current stored constraint or project start.
  const externalIncomingByProject = new Map<string, Set<string>>();
  for (const link of externalLinks) {
    if (link.status !== 'valid') continue;
    const set = externalIncomingByProject.get(link.targetProjectId) ?? new Set<string>();
    set.add(link.targetTaskId);
    externalIncomingByProject.set(link.targetProjectId, set);
  }

  const timingByKey = new Map(schedule.timings.map((t) => [t.key, t]));
  const affectedIds = new Set<string>();
  const proposedUpdates: MultiProjectProposal['proposedUpdates'] = [];

  if (schedule.status === 'feasible') {
    for (const input of projects) {
      const plan = input.project.professionalPlan;
      if (!plan) continue;
      const targets = externalIncomingByProject.get(input.projectId);
      if (!targets || targets.size === 0) continue;

      // Standalone schedule is the honest reference: a target task that keeps exactly its
      // standalone dates does not need a new floor constraint.
      let standalone: ReturnType<typeof scheduleProfessional> | null = null;
      try {
        standalone = scheduleProfessional(plan);
      } catch {
        standalone = null;
      }
      let changed = false;
      const nextTasks = plan.tasks.map((task) => {
        if (!targets.has(task.id) || task.manual) return task;
        const t = timingByKey.get(taskNodeKey(input.projectId, task.id));
        if (!t) return task;
        if (task.constraint.kind === 'SNET' && task.constraint.at === t.start) return task;
        // Only apply SNET if the task doesn't already have an incompatible hard constraint
        if (task.constraint.kind === 'MSO' || task.constraint.kind === 'MFO') return task;
        const before = standalone?.valid ? standalone.byTask.get(task.id) : undefined;
        if (task.constraint.kind !== 'SNET' && before && before.start === t.start && before.end === t.end) return task;
        changed = true;
        return {
          ...task,
          constraint: { kind: 'SNET' as const, at: t.start },
        };
      });

      if (changed && input.lineage) {
        affectedIds.add(input.projectId);
        proposedUpdates.push({
          projectId: input.projectId,
          expectedRevision: input.revision,
          expectedLineage: input.lineage,
          project: {
            ...input.project,
            professionalPlan: {
              ...plan,
              tasks: nextTasks,
            },
          },
        });
      }
    }
  }

  for (const s of schedule.shifts) affectedIds.add(s.projectId);

  return {
    proposalId: meta.proposalId,
    createdAt: nowIso(),
    structureRevision: meta.structureRevision,
    externalLinksRevision: meta.externalLinksRevision,
    projectVector,
    schedule,
    affectedProjectIds: [...affectedIds],
    affectedTaskCount: schedule.shifts.length,
    canApply: schedule.status === 'feasible' && blockingReasons.length === 0,
    blockingReasons,
    proposedUpdates,
  };
}
