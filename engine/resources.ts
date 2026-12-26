import {
  buildHolidaySet,
  buildWorkingDaySet,
  formatIsoDate,
  isWorkingDay,
  parseIsoDate,
  workingDaysBetween,
} from './calendar.js';
import type {
  ChronosProject,
  ResourceAnalysis,
  ResourceConflict,
  ResourceDayLoad,
  ResourceSummaryRow,
  ScheduleResult,
} from './types.js';

/** Days of per-day load materialised by default; totals are computed for the whole plan without it. */
export const RESOURCE_WINDOW_DAYS = 3660;

export function analyzeResources(
  project: ChronosProject,
  schedule: ScheduleResult,
  options: { windowDays?: number } = {},
): ResourceAnalysis {
  const hSet = buildHolidaySet(project.calendar);
  const wSet = buildWorkingDaySet(project.calendar);
  const windowDays = options.windowDays ?? RESOURCE_WINDOW_DAYS;

  const startDay = parseIsoDate(schedule.projectStartDate);
  const endDay = Math.max(startDay, parseIsoDate(schedule.projectEndDate));
  const windowEnd = Math.min(endDay, startDay + windowDays - 1);
  const projectWorkingDays = workingDaysBetween(schedule.projectStartDate, schedule.projectEndDate, project.calendar);

  const assignmentsByRes = new Map<string, typeof project.assignments>();
  for (const res of project.resources) assignmentsByRes.set(res.id, []);
  for (const a of project.assignments) assignmentsByRes.get(a.resourceId)?.push(a);

  const taskById = new Map(project.tasks.map((task) => [task.id, task]));
  const conflicts: ResourceConflict[] = [];
  const summaries: ResourceSummaryRow[] = [];
  const warnings: string[] = [];
  let totalUserCostAccum = 0;
  let hasAnyCost = false;

  for (const res of project.resources) {
    const unavailableSet = new Set(res.unavailableDates);
    const resAssignments = assignmentsByRes.get(res.id) ?? [];

    const taskIntervals = resAssignments
      .map((a) => {
        const sched = schedule.scheduledById[a.taskId];
        const task = taskById.get(a.taskId);
        if (!sched) return null;
        if (sched.isSummary || sched.durationDays <= 0) {
          warnings.push(`La asignación de ${res.name} a «${task?.title ?? a.taskId}» no suma carga: ${sched.isSummary
            ? 'es una tarea resumen (asígnela a sus subtareas)' : 'es un hito sin duración'}.`);
          return null;
        }
        return { startDay: parseIsoDate(sched.startDate), endDay: parseIsoDate(sched.endDate), allocationPct: Math.max(0, a.allocationPct) };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);

    const unavailableWorking = res.unavailableDates.filter((date) => {
      const day = parseIsoDate(date);
      return day >= startDay && day <= endDay && isWorkingDay(day, project.calendar, hSet, wSet);
    }).length;
    const totalCapacityHours = Math.max(0, projectWorkingDays - unavailableWorking) * res.dailyCapacityHours;

    const dailyLoad: ResourceDayLoad[] = [];
    let totalAllocatedHours = 0;
    let peakUtilizationPct = 0;
    let overallocatedDays = 0;

    // Per-day loads are only needed where some assignment is active.
    const busyFrom = Math.min(...taskIntervals.map((iv) => iv.startDay), Number.POSITIVE_INFINITY);
    const busyTo = Math.max(...taskIntervals.map((iv) => iv.endDay), Number.NEGATIVE_INFINITY);
    for (let dayIdx = Math.max(startDay, busyFrom); dayIdx <= Math.min(endDay, busyTo); dayIdx++) {
      if (!isWorkingDay(dayIdx, project.calendar, hSet, wSet)) continue;
      let allocated = 0;
      for (const iv of taskIntervals) {
        if (dayIdx >= iv.startDay && dayIdx <= iv.endDay) allocated += (res.dailyCapacityHours * iv.allocationPct) / 100;
      }
      if (allocated <= 0) continue;
      const dateStr = formatIsoDate(dayIdx);
      const unavailable = unavailableSet.has(dateStr);
      const cap = unavailable ? 0 : res.dailyCapacityHours;
      allocated = Number(allocated.toFixed(2));
      totalAllocatedHours += allocated;
      const utilPct = cap > 0 ? Number(((allocated / cap) * 100).toFixed(1)) : 999;
      if (utilPct > peakUtilizationPct) peakUtilizationPct = utilPct;
      const overallocated = allocated > cap + 1e-6;
      if (overallocated) {
        overallocatedDays++;
        conflicts.push({
          id: `res-conf:${res.id}:${dateStr}`,
          resourceId: res.id,
          resourceName: res.name,
          date: dateStr,
          kind: unavailable ? 'unavailable-day' : 'overallocation',
          allocatedHours: allocated,
          capacityHours: cap,
          message: unavailable
            ? `${res.name} tiene ${allocated} h asignadas en día no disponible (${dateStr}).`
            : `${res.name} supera su capacidad el ${dateStr}: ${allocated} h / ${cap} h.`,
        });
      }
      if (dayIdx <= windowEnd) {
        dailyLoad.push({ date: dateStr, allocatedHours: allocated, capacityHours: cap, utilizationPct: utilPct, overallocated, unavailable });
      }
    }
    // Idle working days inside the window are listed too (capacity without load), as before.
    if (windowEnd - startDay < 400) {
      const loaded = new Set(dailyLoad.map((day) => day.date));
      for (let dayIdx = startDay; dayIdx <= windowEnd; dayIdx++) {
        if (!isWorkingDay(dayIdx, project.calendar, hSet, wSet)) continue;
        const dateStr = formatIsoDate(dayIdx);
        if (loaded.has(dateStr)) continue;
        const unavailable = unavailableSet.has(dateStr);
        dailyLoad.push({ date: dateStr, allocatedHours: 0, capacityHours: unavailable ? 0 : res.dailyCapacityHours,
          utilizationPct: 0, overallocated: false, unavailable });
      }
      dailyLoad.sort((a, b) => a.date.localeCompare(b.date));
    }

    const avgUtilizationPct =
      totalCapacityHours > 0
        ? Number(((totalAllocatedHours / totalCapacityHours) * 100).toFixed(1))
        : 0;

    let userEstimatedCost: number | null = null;
    if (typeof res.userHourlyCost === 'number' && Number.isFinite(res.userHourlyCost) && res.userHourlyCost >= 0) {
      userEstimatedCost = Number((totalAllocatedHours * res.userHourlyCost).toFixed(2));
      totalUserCostAccum += userEstimatedCost;
      hasAnyCost = true;
    }

    summaries.push({
      resourceId: res.id,
      name: res.name,
      role: res.role,
      kind: res.kind,
      totalAllocatedHours: Number(totalAllocatedHours.toFixed(2)),
      totalCapacityHours: Number(totalCapacityHours.toFixed(2)),
      avgUtilizationPct,
      peakUtilizationPct: Number(peakUtilizationPct.toFixed(1)),
      overallocatedDays,
      userEstimatedCost,
      dailyLoad,
      dailyLoadTruncated: windowEnd < endDay,
    });
  }

  return {
    summaries,
    conflicts,
    totalUserCost: hasAnyCost ? Number(totalUserCostAccum.toFixed(2)) : null,
    warnings,
  };
}
