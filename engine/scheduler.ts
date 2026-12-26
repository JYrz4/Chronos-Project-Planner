import {
  buildHolidaySet,
  buildWorkingDaySet,
  dateToWorkIndex,
  formatIsoDate,
  nextWorkingDay,
  parseIsoDate,
  workIndexToDate,
} from './calendar.js';
import { topologicalSort } from './graph.js';
import { summarizePertNetwork, computeTaskPert } from './pert.js';
import type {
  ChronosProject,
  DependencyEdge,
  PertNetwork,
  PertTaskTiming,
  ScheduleConflict,
  ScheduleResult,
  ScheduledTask,
  TaskItem,
} from './types.js';

export function getEffectiveLeafDuration(task: TaskItem): {
  durationDays: number;
  pertExpectedDays: number | null;
  pertVariance: number | null;
  pertStdDev: number | null;
} {
  if (task.isMilestone) {
    return {
      durationDays: 0,
      pertExpectedDays: null,
      pertVariance: null,
      pertStdDev: null,
    };
  }
  if (task.pert) {
    const p = computeTaskPert(task.pert);
    return {
      durationDays: p.effectiveDurationDays,
      pertExpectedDays: p.expectedDays,
      pertVariance: p.variance,
      pertStdDev: p.stdDev,
    };
  }
  return {
    durationDays: Math.max(1, Math.round(task.durationDays)),
    pertExpectedDays: null,
    pertVariance: null,
    pertStdDev: null,
  };
}

/** True when the link drives its successor's early start in a given set of times (any model). */
export function isDrivingEdge(edge: DependencyEdge, predES: number, predEF: number, succES: number, succDur: number): boolean {
  return Math.abs(succES - forwardConstraintES(edge, predES, predEF, succDur)) <= 1e-8 * Math.max(1, Math.abs(succES));
}

function forwardConstraintES(
  edge: DependencyEdge,
  predES: number,
  predEF: number,
  succDur: number,
): number {
  const L = Math.round(edge.lagDays);
  switch (edge.type) {
    case 'FS':
      return predEF + L;
    case 'SS':
      return predES + L;
    case 'FF':
      return predEF + L - succDur;
    case 'SF':
      return predES + L - succDur;
  }
}

function backwardConstraintLF(
  edge: DependencyEdge,
  succLS: number,
  succLF: number,
  predDur: number,
): number {
  const L = Math.round(edge.lagDays);
  switch (edge.type) {
    case 'FS':
      return succLS - L;
    case 'SS':
      return succLS - L + predDur;
    case 'FF':
      return succLF - L;
    case 'SF':
      return succLF - L + predDur;
  }
}

function drivingPaths(
  order: string[],
  start: Map<string, number>,
  finish: Map<string, number>,
  release: Map<string, number>,
  incoming: Map<string, DependencyEdge[]>,
  durations: Map<string, number>,
  end: number,
  limit: number,
  constrained: Set<string>,
): { paths: string[][]; truncated: boolean } {
  const close = (a: number, b: number) => Math.abs(a - b) <= 1e-8;
  type Node = { id: string; next?: Node };
  const canContinue = new Set<string>();
  const binding = new Map<string, Set<string>>();
  const pending: Node[] = [];
  for (const id of [...order].reverse()) {
    const tight = new Set((incoming.get(id) ?? []).filter((edge) =>
      close(start.get(id)!, forwardConstraintES(edge, start.get(edge.predecessorId)!, finish.get(edge.predecessorId)!, durations.get(id)!)),
    ).map((edge) => edge.predecessorId));
    binding.set(id, tight);
    const atFinish = close(finish.get(id)!, end);
    if (atFinish && !canContinue.has(id)) pending.push({ id });
    if (atFinish || canContinue.has(id)) for (const predecessor of tight) canContinue.add(predecessor);
  }
  const paths: string[][] = [];
  while (pending.length && paths.length <= limit) {
    const node = pending.pop()!;
    // Virtual source: it links to activities without a driving predecessor, and to explicit start
    // constraints. An activity that merely starts at day 0 behind a start milestone is not a path origin.
    const tight = binding.get(node.id)!;
    if (tight.size === 0 || (constrained.has(node.id) && close(start.get(node.id)!, release.get(node.id)!))) {
      const path: string[] = [];
      for (let cursor: Node | undefined = node; cursor; cursor = cursor.next) path.push(cursor.id);
      paths.push(path);
    }
    for (const id of tight) pending.push({ id, next: node });
  }
  return { paths: paths.slice(0, limit), truncated: paths.length > limit };
}

export function scheduleProject(project: ChronosProject, options: { pertSeed?: number; skipPert?: boolean; skipSimulation?: boolean } = {}): ScheduleResult {
  const conflicts: ScheduleConflict[] = [];
  const taskMap = new Map(project.tasks.map((t) => [t.id, t]));
  const childrenByParent = new Map<string, TaskItem[]>();

  for (const t of project.tasks) {
    if (t.parentId && taskMap.has(t.parentId)) {
      const list = childrenByParent.get(t.parentId) ?? [];
      list.push(t);
      childrenByParent.set(t.parentId, list);
    }
  }
  const hierarchy = topologicalSort([...taskMap.keys()], project.tasks.flatMap((task): DependencyEdge[] =>
    task.parentId && taskMap.has(task.parentId)
      ? [{ id: task.id, predecessorId: task.parentId, successorId: task.id, type: 'FS', lagDays: 0 }]
      : [],
  ));
  if (hierarchy.hasCycles) throw new Error('La jerarquía EDT contiene dependencias circulares.');

  const leafTasks = project.tasks.filter((t) => (childrenByParent.get(t.id)?.length ?? 0) === 0);
  const leafIdSet = new Set(leafTasks.map((t) => t.id));
  const leafIds = leafTasks.map((t) => t.id);

  // Filter valid dependencies between distinct leaf tasks (report summary/missing refs as conflicts)
  const validEdges: DependencyEdge[] = [];
  for (const edge of project.dependencies) {
    if (edge.predecessorId === edge.successorId) {
      conflicts.push({
        id: `inv-self:${edge.id}`,
        kind: 'cycle',
        severity: 'error',
        taskIds: [edge.predecessorId],
        message: 'Una tarea no puede depender de sí misma.',
      });
      continue;
    }
    if (!taskMap.has(edge.predecessorId) || !taskMap.has(edge.successorId)) {
      conflicts.push({
        id: `inv-missing:${edge.id}`,
        kind: 'invalid-dependency',
        severity: 'warning',
        taskIds: [edge.predecessorId, edge.successorId],
        message: 'Dependencia apunta a una tarea inexistente.',
      });
      continue;
    }
    if (!leafIdSet.has(edge.predecessorId) || !leafIdSet.has(edge.successorId)) {
      conflicts.push({
        id: `inv-summary:${edge.id}`,
        kind: 'invalid-dependency',
        severity: 'warning',
        taskIds: [edge.predecessorId, edge.successorId],
        message: 'Las dependencias CPM deben enlazar tareas hoja (no fases resumen).',
      });
      continue;
    }
    validEdges.push(edge);
  }

  const topo = topologicalSort(leafIds, validEdges);
  if (topo.hasCycles) {
    for (let i = 0; i < topo.cycles.length; i++) {
      const cyc = topo.cycles[i]!;
      conflicts.push({
        id: `cycle:${i}`,
        kind: 'cycle',
        severity: 'error',
        taskIds: cyc,
        message: `Ciclo de dependencias detectado: ${cyc.map((id) => taskMap.get(id)?.code ?? id).join(' → ')}.`,
      });
    }
  }

  // Use acyclic order when possible, fallback to leafIds for remaining nodes so UI never crashes
  const topoSet = new Set(topo.order);
  const processOrder = [...topo.order, ...leafIds.filter((id) => !topoSet.has(id))];

  const outgoing = new Map<string, DependencyEdge[]>();
  const incoming = new Map<string, DependencyEdge[]>();
  for (const id of leafIds) {
    outgoing.set(id, []);
    incoming.set(id, []);
  }
  for (const edge of validEdges) {
    outgoing.get(edge.predecessorId)!.push(edge);
    incoming.get(edge.successorId)!.push(edge);
  }

  const durInfo = new Map<string, ReturnType<typeof getEffectiveLeafDuration>>();
  for (const t of leafTasks) {
    durInfo.set(t.id, getEffectiveLeafDuration(t));
  }

  const releaseDates = new Map(leafTasks.map((task) => {
    if (!task.constraintStartDate) return [task.id, 0] as const;
    try {
      return [task.id, Math.max(0, dateToWorkIndex(task.constraintStartDate, project.startDate, project.calendar))] as const;
    } catch {
      // An unreadable start constraint (e.g. a 5-digit year typed in a date field) is reported, not thrown.
      conflicts.push({ id: `bad-constraint:${task.id}`, kind: 'unapplied-constraint', severity: 'error', taskIds: [task.id],
        message: `"${task.title}" tiene un inicio mínimo no válido (${task.constraintStartDate}); no se aplica.` });
      return [task.id, 0] as const;
    }
  }));
  const deterministicDurations = new Map(leafIds.map((id) => [id, durInfo.get(id)!.durationDays]));
  const constrained = new Set(leafTasks.filter((task) => task.constraintStartDate).map((task) => task.id));
  function solveBackward(durations: Map<string, number>, end: number) {
    const ls = new Map<string, number>();
    const lf = new Map<string, number>();
    for (let i = processOrder.length - 1; i >= 0; i--) {
      const id = processOrder[i]!;
      const d = durations.get(id)!;
      let latest = end;
      for (const edge of outgoing.get(id) ?? []) {
        const sLS = ls.get(edge.successorId);
        const sLF = lf.get(edge.successorId);
        if (sLS === undefined || sLF === undefined) continue;
        latest = Math.min(latest, backwardConstraintLF(edge, sLS, sLF, d));
      }
      lf.set(id, latest);
      ls.set(id, latest - d);
    }
    return { ls, lf };
  }
  function freeFloatOf(id: string, durations: Map<string, number>, start: Map<string, number>,
    finish: Map<string, number>, end: number): number {
    const d = durations.get(id)!;
    const ef = finish.get(id)!;
    let minSuccReq = end;
    for (const edge of outgoing.get(id) ?? []) {
      const sES = start.get(edge.successorId) ?? 0;
      const sEF = finish.get(edge.successorId) ?? 0;
      const L = Math.round(edge.lagDays);
      let reqEF = ef;
      if (edge.type === 'FS') reqEF = sES - L;
      else if (edge.type === 'SS') reqEF = sES - L + d;
      else if (edge.type === 'FF') reqEF = sEF - L;
      else if (edge.type === 'SF') reqEF = sEF - L + d;
      minSuccReq = Math.min(minSuccReq, reqEF);
    }
    return Math.max(0, minSuccReq - ef);
  }
  function solveForward(durations: Map<string, number>, warn = false) {
    const start = new Map<string, number>();
    const finish = new Map<string, number>();
    let end = 0;
    for (const id of processOrder) {
      const d = durations.get(id)!;
      let es = releaseDates.get(id)!;
      for (const edge of incoming.get(id) ?? []) {
        const pES = start.get(edge.predecessorId);
        const pEF = finish.get(edge.predecessorId);
        if (pES === undefined || pEF === undefined) continue;
        const candidate = forwardConstraintES(edge, pES, pEF, d);
        if (warn && candidate < 0 && edge.lagDays < 0) {
          conflicts.push({
            id: `before-start:${edge.id}`,
            kind: 'before-project-start',
            severity: 'warning',
            taskIds: [edge.predecessorId, id],
            message: `El adelanto en "${taskMap.get(id)!.title}" queda limitado por el inicio del proyecto.`,
          });
        }
        es = Math.max(es, candidate);
      }
      start.set(id, es);
      finish.set(id, es + d);
      end = Math.max(end, es + d);
    }
    return { start, finish, end };
  }

  const { start: ES, finish: EF, end: projectEndWork } = solveForward(deterministicDurations, true);

  const { ls: LS, lf: LF } = solveBackward(deterministicDurations, projectEndWork);

  const hSet = buildHolidaySet(project.calendar);
  const wSet = buildWorkingDaySet(project.calendar);
  const projectStartDay = nextWorkingDay(
    parseIsoDate(project.startDate),
    project.calendar,
    hSet,
    wSet,
  );
  const canonicalProjectStart = formatIsoDate(projectStartDay);

  const scheduledById: Record<string, ScheduledTask> = Object.create(null) as Record<string, ScheduledTask>;
  const criticalTaskIds: string[] = [];
  let lastOccupiedDate: string | null = null;
  let projectEndDate = canonicalProjectStart;

  for (const id of leafIds) {
    const task = taskMap.get(id)!;
    const info = durInfo.get(id)!;
    const d = info.durationDays;
    const es = ES.get(id) ?? 0;
    const ef = EF.get(id) ?? d;
    const ls = LS.get(id) ?? es;
    const lf = LF.get(id) ?? ef;
    const totalFloat = topo.hasCycles ? 0 : ls - es;

    const freeFloat = topo.hasCycles ? 0 : freeFloatOf(id, deterministicDurations, ES, EF, projectEndWork);

    // Milestone convention (documented in ALGORITHMS.md): an instant on boundary k. When a finish (FS/FF)
    // drives it, it is dated at the close of the previous working day; otherwise at the opening of day k.
    let milestoneAnchor: ScheduledTask['milestoneAnchor'] = 'start';
    if (d === 0 && es > 0 && !(constrained.has(id) && es === releaseDates.get(id))) {
      const finishDriven = (incoming.get(id) ?? []).some((edge) => (edge.type === 'FS' || edge.type === 'FF') &&
        ES.has(edge.predecessorId) && es === forwardConstraintES(edge, ES.get(edge.predecessorId)!, EF.get(edge.predecessorId)!, 0));
      if (finishDriven) milestoneAnchor = 'finish';
    }
    const startDate = workIndexToDate(milestoneAnchor === 'finish' ? es - 1 : es, canonicalProjectStart, project.calendar);
    const endDate =
      d === 0
        ? startDate
        : workIndexToDate(Math.max(es, ef - 1), canonicalProjectStart, project.calendar);
    if (d > 0 && (!lastOccupiedDate || endDate > lastOccupiedDate)) lastOccupiedDate = endDate;
    if (endDate > projectEndDate) projectEndDate = endDate;

    const isCritical = !topo.hasCycles && totalFloat <= 0;
    if (isCritical) criticalTaskIds.push(id);

    const deadlineMissed = Boolean(
      task.deadlineDate && endDate > task.deadlineDate,
    );
    if (deadlineMissed) {
      conflicts.push({
        id: `deadline:${id}`,
        kind: 'deadline-missed',
        severity: 'error',
        taskIds: [id],
        message: `"${task.title}" finaliza el ${endDate}, superando la fecha límite (${task.deadlineDate}).`,
      });
    }

    scheduledById[id] = {
      taskId: id,
      isSummary: false,
      earlyStartWork: es,
      earlyFinishWork: ef,
      lateStartWork: ls,
      lateFinishWork: lf,
      totalFloatDays: totalFloat,
      freeFloatDays: freeFloat,
      isCritical,
      startDate,
      endDate,
      durationDays: d,
      progress: task.progress,
      effortHours: task.effortHours,
      deadlineMissed,
      pertExpectedDays: info.pertExpectedDays,
      pertVariance: info.pertVariance,
      pertStdDev: info.pertStdDev,
      milestoneAnchor,
    };
  }

  // Hierarchical WBS/EDT bottom-up summary rollup
  function computeSummary(taskId: string): ScheduledTask {
    const existing = scheduledById[taskId];
    if (existing) return existing;

    const task = taskMap.get(taskId)!;
    const children = childrenByParent.get(taskId) ?? [];
    if (children.length === 0) {
      return {
        taskId,
        isSummary: false,
        earlyStartWork: 0,
        earlyFinishWork: 0,
        lateStartWork: 0,
        lateFinishWork: 0,
        totalFloatDays: 0,
        freeFloatDays: 0,
        isCritical: false,
        startDate: canonicalProjectStart,
        endDate: canonicalProjectStart,
        durationDays: 0,
        progress: task.progress,
        effortHours: task.effortHours,
        deadlineMissed: false,
        pertExpectedDays: null,
        pertVariance: null,
        pertStdDev: null,
        milestoneAnchor: 'start',
      };
    }

    const childScheds = children.map((c) => scheduledById[c.id]!);
    const minES = Math.min(...childScheds.map((c) => c.earlyStartWork));
    const maxEF = Math.max(...childScheds.map((c) => c.earlyFinishWork));
    const minLS = Math.min(...childScheds.map((c) => c.lateStartWork));
    const maxLF = Math.max(...childScheds.map((c) => c.lateFinishWork));
    // A summary is as flexible as its least flexible child; minLS - minES would mix different children.
    const totalFloat = Math.min(...childScheds.map((c) => c.totalFloatDays));
    const isCritical = childScheds.some((c) => c.isCritical);

    const totalEffort = childScheds.reduce((acc, c) => acc + c.effortHours, 0);
    const totalWeight = childScheds.reduce((acc, c) => acc + Math.max(1, c.durationDays), 0);
    const weightedProgress =
      totalWeight > 0
        ? Math.round(
            childScheds.reduce(
              (acc, c) => acc + c.progress * Math.max(1, c.durationDays),
              0,
            ) / totalWeight,
          )
        : 0;

    const startDate = childScheds.reduce((first, child) => child.startDate < first ? child.startDate : first, childScheds[0]!.startDate);
    const endDate = childScheds.reduce((last, child) => child.endDate > last ? child.endDate : last, startDate);
    if (task.constraintStartDate) {
      conflicts.push({ id: `summary-constraint:${taskId}`, kind: 'unapplied-constraint', severity: 'warning', taskIds: [taskId],
        message: `"${task.title}" es una tarea resumen: su inicio mínimo (${task.constraintStartDate}) no se aplica. Colóquelo en sus subtareas.` });
    }
    const missedOwnDeadline = Boolean(task.deadlineDate && endDate > task.deadlineDate);
    const deadlineMissed = missedOwnDeadline || childScheds.some((c) => c.deadlineMissed);
    if (missedOwnDeadline) {
      conflicts.push({ id: `deadline:${taskId}`, kind: 'deadline-missed', severity: 'error',
        taskIds: [taskId], message: `"${task.title}" finaliza el ${endDate}, superando su fecha límite (${task.deadlineDate}).` });
    }

    const rolled: ScheduledTask = {
      taskId,
      isSummary: true,
      earlyStartWork: minES,
      earlyFinishWork: maxEF,
      lateStartWork: minLS,
      lateFinishWork: maxLF,
      totalFloatDays: totalFloat,
      freeFloatDays: 0,
      isCritical,
      startDate,
      endDate,
      durationDays: Math.max(0, maxEF - minES),
      progress: weightedProgress,
      effortHours: Number(totalEffort.toFixed(1)),
      deadlineMissed,
      pertExpectedDays: null,
      pertVariance: null,
      pertStdDev: null,
      milestoneAnchor: 'start',
    };
    scheduledById[taskId] = rolled;
    return rolled;
  }

  for (const id of [...hierarchy.order].reverse()) {
    if (!scheduledById[id]) computeSummary(id);
  }

  const critical = new Set(criticalTaskIds);
  const criticalEdgeIds = validEdges.filter((edge) =>
    critical.has(edge.predecessorId) && critical.has(edge.successorId) &&
    ES.get(edge.successorId) === forwardConstraintES(edge, ES.get(edge.predecessorId)!, EF.get(edge.predecessorId)!, deterministicDurations.get(edge.successorId)!),
  ).map((edge) => edge.id);
  const network = topo.hasCycles
    ? { paths: [], truncated: false }
    : drivingPaths(processOrder, ES, EF, releaseDates, incoming, deterministicDurations, projectEndWork, 32, constrained);
  const estimates = new Map(leafTasks.flatMap((task) => task.pert && !task.isMilestone ? [[task.id, task.pert] as const] : []));
  const meanDurations = new Map(leafIds.map((id) => [id, durInfo.get(id)!.pertExpectedDays ?? deterministicDurations.get(id)!]));
  const mean = solveForward(meanDurations);
  let pertNetwork: PertNetwork | null = null;
  let fsPaths: { paths: string[][]; truncated: boolean } | null = null;
  if (!topo.hasCycles && !options.skipPert) {
    // Decimal PERT network: the same CPM equations evaluated with Te, without premature rounding.
    const late = solveBackward(meanDurations, mean.end);
    const tolerance = 1e-9 * Math.max(1, mean.end);
    const byTask: Record<string, PertTaskTiming> = Object.create(null) as Record<string, PertTaskTiming>;
    const meanCritical: string[] = [];
    for (const id of leafIds) {
      const es = mean.start.get(id)!;
      const ls = late.ls.get(id)!;
      const totalFloat = Math.abs(ls - es) <= tolerance ? 0 : ls - es;
      const isCritical = totalFloat <= tolerance;
      if (isCritical) meanCritical.push(id);
      const info = durInfo.get(id)!;
      byTask[id] = { expectedDays: meanDurations.get(id)!, variance: info.pertVariance ?? 0, es, ef: mean.finish.get(id)!,
        ls, lf: late.lf.get(id)!, totalFloat, freeFloat: freeFloatOf(id, meanDurations, mean.start, mean.finish, mean.end), isCritical };
    }
    const meanNetworkPaths = drivingPaths(processOrder, mean.start, mean.finish, releaseDates, incoming, meanDurations, mean.end, 32, constrained);
    pertNetwork = { durationDays: mean.end, byTask, criticalTaskIds: meanCritical,
      criticalPaths: meanNetworkPaths.paths, criticalPathsTruncated: meanNetworkPaths.truncated };
    if (!validEdges.some((edge) => edge.type !== 'FS')) fsPaths = meanNetworkPaths;
  }
  const pertSummary = summarizePertNetwork({
    deterministicDays: projectEndWork, order: processOrder, meanDurations, estimates: options.skipPert ? new Map() : estimates, network: pertNetwork, fsPaths,
    durationOf: (durations) => solveForward(durations).end, hasCycles: topo.hasCycles, seed: options.pertSeed, skipSimulation: options.skipSimulation,
  });

  return {
    projectId: project.id,
    projectStartDate: canonicalProjectStart,
    projectEndDate,
    lastOccupiedDate,
    totalWorkingDays: projectEndWork,
    criticalTaskIds,
    criticalEdgeIds,
    criticalPaths: network.paths,
    criticalPathsTruncated: network.truncated,
    topologicalOrder: processOrder,
    hasCycles: topo.hasCycles,
    cycles: topo.cycles,
    scheduledById,
    conflicts,
    pertSummary,
  };
}

export interface RescheduleOutcome {
  project: ChronosProject;
  schedule: ScheduleResult;
  shiftedTaskIds: string[];
}

export function rescheduleTask(
  project: ChronosProject,
  taskId: string,
  changes: { newStartDate?: string | null; newDurationDays?: number },
): RescheduleOutcome {
  const before = scheduleProject(project);
  const next = structuredClone(project);
  const target = next.tasks.find((t) => t.id === taskId);
  if (!target) {
    return { project: next, schedule: before, shiftedTaskIds: [] };
  }

  if (changes.newStartDate !== undefined) {
    target.constraintStartDate = changes.newStartDate;
  }
  if (changes.newDurationDays !== undefined && !target.isMilestone) {
    target.durationDays = Math.max(1, Math.round(changes.newDurationDays));
    target.pert = null; // manual duration overrides PERT estimate cleanly
  }

  const after = scheduleProject(next);
  const shiftedTaskIds: string[] = [];
  for (const t of next.tasks) {
    const prevS = before.scheduledById[t.id];
    const nextS = after.scheduledById[t.id];
    if (prevS && nextS && (prevS.startDate !== nextS.startDate || prevS.endDate !== nextS.endDate)) {
      shiftedTaskIds.push(t.id);
    }
  }

  next.updatedAt = new Date().toISOString();
  next.changeLog.unshift({
    id: `chg-${Date.now().toString(36)}`,
    timestamp: next.updatedAt,
    action: 'Replanificación',
    summary: `Actualizada "${target.title}" (${shiftedTaskIds.length} tareas afectadas).`,
  });
  next.changeLog = next.changeLog.slice(0, 60);

  return { project: next, schedule: after, shiftedTaskIds };
}
