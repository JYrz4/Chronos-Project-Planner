import { parseIsoDate, workingDaysBetween } from './calendar.js';
import type {
  ChronosProject,
  SCurvePoint,
  ScheduleResult,
  TaskDeviationRow,
  TrackingSummary,
} from './types.js';

function computePlannedPctForRange(
  startStr: string,
  endStr: string,
  refStr: string,
  project: ChronosProject,
): number {
  if (refStr < startStr) return 0;
  if (refStr >= endStr) return 100;
  const totalWork = Math.max(1, workingDaysBetween(startStr, endStr, project.calendar));
  const elapsedWork = workingDaysBetween(startStr, refStr, project.calendar);
  return Math.min(100, Math.max(0, Math.round((elapsedWork / totalWork) * 100)));
}

export function computeTrackingSummary(
  project: ChronosProject,
  schedule: ScheduleResult,
  referenceDate: string,
  overrideBaselineId?: string | null,
): TrackingSummary {
  const baselineId =
    overrideBaselineId !== undefined ? overrideBaselineId : project.activeBaselineId;
  const baseline = project.baselines.find((b) => b.id === baselineId) ?? null;
  const baseMap = new Map(baseline?.entries.map((e) => [e.taskId, e]) ?? []);

  const childrenIds = new Set(
    project.tasks.map((t) => t.parentId).filter((id): id is string => Boolean(id)),
  );
  const leafTasks = project.tasks.filter((t) => !childrenIds.has(t.id));

  let totalWeight = 0;
  let plannedWeighted = 0;
  let actualWeighted = 0;
  let delayedTasksCount = 0;
  let completedTasksCount = 0;
  let milestonesTotal = 0;
  let milestonesReached = 0;
  let milestonesDelayed = 0;

  const deviations: TaskDeviationRow[] = [];

  for (const task of leafTasks) {
    const sched = schedule.scheduledById[task.id];
    if (!sched) continue;

    const base = baseMap.get(task.id) ?? null;
    const refStart = base?.startDate ?? sched.startDate;
    const refEnd = base?.endDate ?? sched.endDate;
    const plannedPct = computePlannedPctForRange(refStart, refEnd, referenceDate, project);
    const actualPct = task.progress;

    const weight = Math.max(1, sched.durationDays);
    totalWeight += weight;
    plannedWeighted += plannedPct * weight;
    actualWeighted += actualPct * weight;

    let finishDeviationDays = 0;
    if (base) {
      if (sched.endDate > base.endDate) {
        finishDeviationDays = workingDaysBetween(base.endDate, sched.endDate, project.calendar) - 1;
        if (finishDeviationDays < 1) finishDeviationDays = 1;
      } else if (sched.endDate < base.endDate) {
        finishDeviationDays = -(workingDaysBetween(sched.endDate, base.endDate, project.calendar) - 1);
        if (finishDeviationDays > -1) finishDeviationDays = -1;
      }
    }

    // Progress is authoritative: a "completed" status with less than 100 % does not count as done (A-28).
    const isDelayed =
      actualPct < 100 &&
      ((referenceDate > sched.endDate && actualPct < 100) ||
        finishDeviationDays > 0 ||
        actualPct + 10 < plannedPct);

    if (isDelayed) delayedTasksCount++;
    if (actualPct >= 100) completedTasksCount++;

    if (task.isMilestone) {
      milestonesTotal++;
      if (actualPct >= 100) milestonesReached++;
      else if (referenceDate > sched.endDate || finishDeviationDays > 0) milestonesDelayed++;
    }

    deviations.push({
      taskId: task.id,
      code: task.code,
      title: task.title,
      baselineStart: base?.startDate ?? null,
      baselineEnd: base?.endDate ?? null,
      currentStart: sched.startDate,
      currentEnd: sched.endDate,
      finishDeviationDays,
      plannedProgressPct: plannedPct,
      actualProgressPct: actualPct,
      isDelayed,
    });
  }

  const overallPlannedPct =
    totalWeight > 0 ? Number((plannedWeighted / totalWeight).toFixed(1)) : 0;
  const overallActualPct =
    totalWeight > 0 ? Number((actualWeighted / totalWeight).toFixed(1)) : 0;
  const scheduleVariancePct = Number((overallActualPct - overallPlannedPct).toFixed(1));

  // S-curve (A-39): planned from the baseline, observed only from real records, projected after today.
  const startDay = parseIsoDate(schedule.projectStartDate);
  const endDay = Math.max(startDay, parseIsoDate(schedule.projectEndDate));
  const spanDays = Math.max(1, endDay - startDay);
  const pointCount = Math.min(12, Math.max(4, spanDays + 1));
  const dates = new Set<string>();
  for (let i = 0; i < pointCount; i++) {
    dates.add(new Date((startDay + Math.round((spanDays * i) / (pointCount - 1))) * 86_400_000).toISOString().slice(0, 10));
  }
  const observed = new Map<string, { pct: number; from: 'baseline' | 'current' }>();
  const weightOf = (taskId: string) => Math.max(1, schedule.scheduledById[taskId]?.durationDays ?? 1);
  for (const snapshot of project.baselines) {
    const day = snapshot.createdAt.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day > referenceDate) continue;
    const entries = snapshot.entries.filter((entry) => !childrenIds.has(entry.taskId) && schedule.scheduledById[entry.taskId]);
    const weight = entries.reduce((sum, entry) => sum + weightOf(entry.taskId), 0);
    if (!weight) continue;
    const pct = entries.reduce((sum, entry) => sum + entry.progress * weightOf(entry.taskId), 0) / weight;
    observed.set(day, { pct: Number(pct.toFixed(1)), from: 'baseline' });
  }
  observed.set(referenceDate, { pct: overallActualPct, from: 'current' });
  for (const day of observed.keys()) dates.add(day);

  const sCurve: SCurvePoint[] = [...dates].sort().map((pointDate) => {
    let pW = 0;
    let projected = 0;
    for (const task of leafTasks) {
      const sched = schedule.scheduledById[task.id];
      if (!sched) continue;
      const base = baseMap.get(task.id);
      const w = Math.max(1, sched.durationDays);
      pW += computePlannedPctForRange(base?.startDate ?? sched.startDate, base?.endDate ?? sched.endDate, pointDate, project) * w;
      // Projection: the remaining work of each task spread over its current scheduled dates.
      const scheduledPct = computePlannedPctForRange(sched.startDate, sched.endDate, pointDate, project);
      projected += Math.max(task.progress, scheduledPct) * w;
    }
    const record = observed.get(pointDate);
    return {
      date: pointDate,
      plannedPct: totalWeight > 0 ? Number((pW / totalWeight).toFixed(1)) : 0,
      actualPct: record?.pct ?? null,
      observedFrom: record?.from ?? null,
      projectedPct: pointDate > referenceDate && totalWeight > 0 ? Number((projected / totalWeight).toFixed(1)) : null,
    };
  });

  return {
    referenceDate,
    baselineId: baseline?.id ?? null,
    baselineName: baseline?.name ?? null,
    overallPlannedPct,
    overallActualPct,
    scheduleVariancePct,
    delayedTasksCount,
    completedTasksCount,
    totalTasksCount: leafTasks.length,
    milestonesTotal,
    milestonesReached,
    milestonesDelayed,
    deviations,
    sCurve,
  };
}
