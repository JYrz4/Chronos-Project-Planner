import { CalendarIndex } from './professional-calendar.js';
import { expandAssignmentDemandSegments } from './professional-contours.js';
import { scheduleProfessional, type MinuteSchedule } from './professional-scheduler.js';
import { HORIZON_MINUTES, MINUTES_PER_DAY, type Interval, type MinuteResource, type MinuteTask, type ProfessionalPlan, type ResourceContour } from './professional-types.js';

/** Recalculating units uses the existing renewable allocation proportions. */
export function editTaskQuantity(
  task: MinuteTask, field: 'duration' | 'work', value: number, resources: ReadonlyMap<string, MinuteResource>,
): MinuteTask {
  if (!Number.isFinite(value) || value < 0 ||
      (field === 'duration' && (!Number.isInteger(value) || value > HORIZON_MINUTES))) throw new Error('Magnitud de tarea no válida.');
  if (field === 'work' && task.type !== 'fixed-duration') return { ...task, work: value };
  if (field === 'duration' && task.type !== 'fixed-work') return { ...task, duration: value, work: null };
  const duration = field === 'duration' ? value : task.duration;
  const work = field === 'work' ? value : task.work;
  if (work === null) throw new Error('Indique primero el trabajo fijo.');
  if (work === 0 && duration === 0) return { ...task, duration };
  const renewable = task.assignments.filter((entry) => resources.get(entry.resourceId)?.kind !== 'material');
  const existing = renewable.reduce((sum, entry) => sum + entry.amount, 0);
  if (!existing || !duration || !work) throw new Error('Para recalcular la dedicación se necesitan asignaciones, duración y trabajo positivos.');
  const factor = (work / duration) * 100 / existing;
  const assignments = task.assignments.map((entry) => renewable.includes(entry) ? { ...entry, amount: entry.amount * factor } : entry);
  if (assignments.some((entry) => resources.get(entry.resourceId)?.kind !== 'material' && (entry.amount < 0.000001 || entry.amount > 10_000))) {
    throw new Error('La dedicación resultante queda fuera del intervalo admitido.');
  }
  return { ...task, duration, assignments };
}

export interface LoadInterval extends Interval {
  loadPct: number;
  capacityPct: number;
  taskIds: string[];
}
export interface ResourceLoad {
  resourceId: string;
  /** null means the plan has no allocation data for this resource. */
  allocatedMinutes: number | null;
  /** Integral of capacity across the analyzed span, including idle intervals. */
  capacityMinutes: number | null;
  quantity: number | null;
  byTask: Map<string, number>;
  intervals: LoadInterval[];
  excessMinutes: number;
}
export interface MinuteLoadAnalysis { resources: ResourceLoad[]; complete: boolean }
const EPSILON = 1e-8;
export const isOverload = (interval: LoadInterval) => interval.loadPct - interval.capacityPct > EPSILON;
interface Event { at: number; capacity?: number; task?: string; amount?: number }

export function analyzeMinuteLoad(
  plan: ProfessionalPlan, schedule: MinuteSchedule, options: { resourceId?: string; window?: Interval } = {},
): MinuteLoadAnalysis {
  const calendar = new CalendarIndex(plan.timeZone, plan.calendars);
  let start = schedule.start;
  for (const timing of schedule.byTask.values()) start = Math.min(start, timing.start);
  const window = options.window ?? { start, end: schedule.finish };
  const resources = plan.resources.filter(({ id }) => !options.resourceId || id === options.resourceId);
  const assignments = new Map(resources.map(({ id }) => [id, [] as Array<{ task: MinuteTask; amount: number; contour?: ResourceContour }>] ));
  for (const task of plan.tasks) for (const entry of task.assignments) assignments.get(entry.resourceId)?.push({ task, amount: entry.amount, contour: entry.contour });
  let complete = true;
  let operations = 0;
  const result: ResourceLoad[] = [];
  for (const resource of resources) {
    const assigned = assignments.get(resource.id)!;
    const load: ResourceLoad = {
      resourceId: resource.id, allocatedMinutes: null, capacityMinutes: null, quantity: null, byTask: new Map(),
      intervals: [], excessMinutes: 0,
    };
    const points: Event[] = [];
    for (const { task, amount, contour } of assigned) {
      const timing = schedule.byTask.get(task.id);
      if (!timing || timing.summary) continue;
      if (resource.kind === 'material') {
        if (timing.start >= window.start && (timing.start < window.end || (!options.window && timing.start === window.end))) {
          load.quantity = (load.quantity ?? 0) + amount;
          load.byTask.set(task.id, amount);
        }
        continue;
      }
      let total = 0;
      const demandSegs = contour
        ? expandAssignmentDemandSegments(timing.segments, amount, contour, { omitZero: true })
        : timing.segments.map((s) => ({ start: s.start, end: s.end, amountPct: amount, bandIndex: 0 }));
      for (const segment of demandSegs) {
        if (++operations > 300_000) break;
        const from = Math.max(window.start, segment.start);
        const to = Math.min(window.end, segment.end);
        if (from >= to) continue;
        total += (to - from) * segment.amountPct / 100;
        points.push({ at: from, task: task.id, amount: segment.amountPct }, { at: to, task: task.id, amount: -segment.amountPct });
      }
      load.byTask.set(task.id, total);
      load.allocatedMinutes = (load.allocatedMinutes ?? 0) + total;
      if (operations > 300_000) break;
    }
    if (resource.kind !== 'material') {
      load.capacityMinutes = 0;
      const capDayRanges: Interval[] = [];
      if (options.window) {
        capDayRanges.push(options.window);
      } else {
        // Demand-scoped sparse day ranges: avoid scanning thousands of empty days across wide horizons.
        const segStarts: Interval[] = [];
        for (const { task } of assigned) {
          const timing = schedule.byTask.get(task.id);
          if (!timing || timing.summary) continue;
          for (const seg of timing.segments) {
            if (seg.end > seg.start) {
              segStarts.push({
                start: Math.floor(seg.start / MINUTES_PER_DAY) * MINUTES_PER_DAY,
                end: (Math.floor((seg.end - 1) / MINUTES_PER_DAY) + 1) * MINUTES_PER_DAY,
              });
            }
          }
        }
        segStarts.sort((a, b) => a.start - b.start || a.end - b.end);
        for (const r of segStarts) {
          const prev = capDayRanges.at(-1);
          if (prev && prev.end >= r.start) prev.end = Math.max(prev.end, r.end);
          else capDayRanges.push({ ...r });
        }
      }
      for (const range of capDayRanges) {
        if (range.end <= range.start) continue;
        for (let day = Math.floor(range.start / MINUTES_PER_DAY); day <= Math.floor((range.end - 1) / MINUTES_PER_DAY); day++) {
          if (++operations > 300_000) break;
          for (const part of calendar.capacity(resource, plan.calendarId, day)) {
            const from = Math.max(window.start, part.start);
            const to = Math.min(window.end, part.end);
            if (from >= to || !part.capacityPct) continue;
            load.capacityMinutes += (to - from) * part.capacityPct / 100;
            points.push({ at: from, capacity: part.capacityPct }, { at: to, capacity: -part.capacityPct });
          }
        }
        if (operations > 300_000) break;
      }
      points.sort((a, b) => a.at - b.at);
      const active = new Set<string>();
      let capacity = 0;
      let units = 0;
      for (let i = 0; i < points.length;) {
        const at = points[i].at;
        do {
          const event = points[i++];
          capacity += event.capacity ?? 0;
          units += event.amount ?? 0;
          if (event.task) {
            if (event.amount! > 0) active.add(event.task);
            else active.delete(event.task);
          }
        } while (points[i]?.at === at);
        if (Math.abs(capacity) < EPSILON) capacity = 0;
        if (!active.size) units = 0;
        const end = points[i]?.at;
        if (end === undefined || (!capacity && !units)) continue;
        const previous = load.intervals.at(-1);
        operations += active.size;
        if (operations > 300_000) break;
        const taskIds = [...active].sort();
        if (previous?.end === at && previous.loadPct === units && previous.capacityPct === capacity &&
            previous.taskIds.length === taskIds.length && taskIds.every((id, index) => id === previous.taskIds[index])) previous.end = end;
        else load.intervals.push({ start: at, end, loadPct: units, capacityPct: capacity, taskIds });
        if (units - capacity > EPSILON) load.excessMinutes += (end - at) * (units - capacity) / 100;
      }
    }
    if (operations > 300_000) { complete = false; break; }
    result.push(load);
  }
  return { resources: result, complete };
}

export interface LevelingPreview {
  plan: ProfessionalPlan;
  original: MinuteSchedule;
  proposed: MinuteSchedule;
  before: MinuteLoadAnalysis;
  after: MinuteLoadAnalysis;
  changes: Array<{ taskId: string; from: Interval; to: Interval; milestone: boolean }>;
  resolvedIntervals: number;
  limited: boolean;
}

/** Delay lower-priority tasks first. Each step must reduce integrated excess and preserve feasibility. */
export function previewLeveling(plan: ProfessionalPlan): LevelingPreview {
  const original = scheduleProfessional(plan);
  const before = analyzeMinuteLoad(plan, original);
  let candidate = plan;
  let proposed = original;
  let after = before;
  let attempts = 0;
  const maxAttempts = Math.max(4, Math.min(64, Math.floor(12_000 / Math.max(1, plan.tasks.length))));
  const excess = (analysis: MinuteLoadAnalysis) => analysis.resources.reduce((sum, item) => sum + item.excessMinutes, 0);
  const indices = new Map(plan.tasks.map((task, index) => [task.id, index]));
  if (plan.backward) return { plan, original, proposed, before, after, changes: [], resolvedIntervals: 0, limited: true };
  while (original.valid && after.complete && attempts < maxAttempts) {
    const conflicts = after.resources.flatMap((item) => item.intervals.filter(isOverload))
      .sort((a, b) => a.start - b.start || b.end - a.end);
    if (!conflicts.length) break;
    const currentExcess = excess(after);
    let accepted = false;
    const visited = new Set<string>();
    for (const conflict of conflicts) {
      const movable = conflict.taskIds.map((id) => indices.get(id)!)
        .filter((index) => {
          const task = candidate.tasks[index];
          return !task.manual && !['MSO', 'MFO'].includes(task.constraint.kind);
        })
        .sort((a, b) => candidate.tasks[a].priority - candidate.tasks[b].priority ||
          (proposed.byTask.get(candidate.tasks[b].id)?.floatMinutes ?? 0) -
          (proposed.byTask.get(candidate.tasks[a].id)?.floatMinutes ?? 0) || a - b);
      for (const index of movable) {
        const key = `${index}/${conflict.end}`;
        if (visited.has(key)) continue;
        visited.add(key);
        const delayed = [...candidate.tasks];
        const task = delayed[index];
        delayed[index] = { ...task, leveledStart: Math.max(task.leveledStart ?? plan.start, conflict.end) };
        const next = { ...candidate, tasks: delayed };
        const schedule = scheduleProfessional(next);
        attempts++;
        if (schedule.valid) {
          const analysis = analyzeMinuteLoad(next, schedule);
          if (analysis.complete && excess(analysis) < currentExcess - EPSILON) {
            candidate = next;
            proposed = schedule;
            after = analysis;
            accepted = true;
            break;
          }
        }
        if (attempts >= maxAttempts) break;
      }
      if (accepted || attempts >= maxAttempts) break;
    }
    if (!accepted) break;
  }
  const changes = plan.tasks.flatMap((task) => {
    const from = original.byTask.get(task.id);
    const to = proposed.byTask.get(task.id);
    if (!from || !to || (from.start === to.start && from.end === to.end)) return [];
    return [{ taskId: task.id, from: { start: from.start, end: from.end }, to: { start: to.start, end: to.end }, milestone: !to.summary && to.start === to.end }];
  });
  const residualByResource = new Map(after.resources.map((item) => [item.resourceId, item.intervals.filter(isOverload)]));
  let resolvedIntervals = 0;
  for (const resource of before.resources) {
    const residual = residualByResource.get(resource.resourceId);
    if (!residual) continue;
    let index = 0;
    for (const old of resource.intervals) {
      if (!isOverload(old)) continue;
      while (residual[index]?.end <= old.start) index++;
      if (!residual[index] || residual[index].start >= old.end) resolvedIntervals++;
    }
  }
  return { plan: candidate, original, proposed, before, after, changes, resolvedIntervals,
    limited: attempts >= maxAttempts && excess(after) > EPSILON };
}
