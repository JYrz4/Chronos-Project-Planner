import type { MinuteSchedule, MinuteTiming } from './professional-scheduler.js';
import type { MinuteTask, ProfessionalPlan } from './professional-types.js';

export interface PlanChangeKind {
  temporal: boolean;
  resources: boolean;
  baselineOnly: boolean;
  changedMetadata: boolean;
  changedTitles: Map<string, { oldTitle: string; newTitle: string }>;
}

const KNOWN_PLAN_KEYS = new Set([
  'engine', 'timeZone', 'start', 'minutesPerDay', 'minutesPerWeek', 'calendarId',
  'backward', 'dependencies', 'resources', 'resourceGroups', 'calendars', 'tasks', 'baseline', 'series', 'leveling',
]);

/**
 * Strictly allow-listed task keys that CANNOT affect CPM/backward scheduling or resource load.
 * ANY other key (including future fields from CHR-204-C splits) conservatively triggers
 * full temporal and resource invalidation.
 */
const NON_TEMPORAL_TASK_KEYS = new Set(['title', 'notes', 'owner', 'code', 'priority']);
const PRIORITY_ONLY_KEY = 'priority';

function sameBackward(a: ProfessionalPlan['backward'], b: ProfessionalPlan['backward']): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.finishBy === b.finishBy && a.useStart === b.useStart;
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

function taskHasTemporalDiff(a: MinuteTask, b: MinuteTask): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if (NON_TEMPORAL_TASK_KEYS.has(key)) continue;
    const va = (a as unknown as Record<string, unknown>)[key];
    const vb = (b as unknown as Record<string, unknown>)[key];
    if (!sameValue(va, vb)) return true;
  }
  return false;
}

/**
 * Classifies what derived results must be invalidated between two immutable ProfessionalPlan snapshots.
 * Fast path for 5,000-task single-task edits uses pointer equality (`O(N)` ~0.03 ms).
 */
export function classifyPlanDelta(prev: ProfessionalPlan | null, next: ProfessionalPlan): PlanChangeKind {
  const fullInvalidation = (): PlanChangeKind => ({
    temporal: true,
    resources: true,
    baselineOnly: false,
    changedMetadata: true,
    changedTitles: new Map(),
  });
  if (!prev) return fullInvalidation();
  if (prev === next) {
    return { temporal: false, resources: false, baselineOnly: false, changedMetadata: false, changedTitles: new Map() };
  }
  if (
    prev.engine !== next.engine ||
    prev.timeZone !== next.timeZone ||
    prev.start !== next.start ||
    prev.minutesPerDay !== next.minutesPerDay ||
    prev.minutesPerWeek !== next.minutesPerWeek ||
    prev.calendarId !== next.calendarId ||
    !sameBackward(prev.backward, next.backward)
  ) {
    return fullInvalidation();
  }
  if (prev.dependencies !== next.dependencies && JSON.stringify(prev.dependencies) !== JSON.stringify(next.dependencies)) {
    return fullInvalidation();
  }
  if (prev.resources !== next.resources && JSON.stringify(prev.resources) !== JSON.stringify(next.resources)) {
    return fullInvalidation();
  }
  if (prev.calendars !== next.calendars && JSON.stringify(prev.calendars) !== JSON.stringify(next.calendars)) {
    return fullInvalidation();
  }
  if (prev.series !== next.series && JSON.stringify(prev.series) !== JSON.stringify(next.series)) {
    return fullInvalidation();
  }
  if (prev.leveling !== next.leveling && JSON.stringify(prev.leveling) !== JSON.stringify(next.leveling)) {
    return fullInvalidation();
  }
  const topKeys = new Set([...Object.keys(prev), ...Object.keys(next)]);
  for (const key of topKeys) {
    if (KNOWN_PLAN_KEYS.has(key)) continue;
    if (!sameValue((prev as unknown as Record<string, unknown>)[key], (next as unknown as Record<string, unknown>)[key])) {
      return fullInvalidation();
    }
  }
  if (prev.tasks.length !== next.tasks.length) return fullInvalidation();

  const changedTitles = new Map<string, { oldTitle: string; newTitle: string }>();
  let changedMetadata = false;
  let hasTaskChange = false;
  for (let i = 0; i < prev.tasks.length; i++) {
    const a = prev.tasks[i]!;
    const b = next.tasks[i]!;
    if (a === b) continue;
    if (a.id !== b.id) return fullInvalidation();
    if (taskHasTemporalDiff(a, b)) return fullInvalidation();
    hasTaskChange = true;
    changedMetadata = true;
    if (a.title !== b.title) changedTitles.set(a.id, { oldTitle: a.title, newTitle: b.title });
    // Note: priority affects previewLeveling() only, never scheduleProfessional() or analyzeMinuteLoad().
    void PRIORITY_ONLY_KEY;
  }

  const rbsChanged = prev.resourceGroups !== next.resourceGroups &&
    JSON.stringify(prev.resourceGroups) !== JSON.stringify(next.resourceGroups);
  const baselineChanged = prev.baseline !== next.baseline;
  return {
    temporal: false,
    resources: rbsChanged,
    baselineOnly: baselineChanged && !hasTaskChange && !rbsChanged,
    changedMetadata: changedMetadata || baselineChanged || rbsChanged,
    changedTitles,
  };
}

/**
 * Updates cached schedule timing reasons in O(outDegree) when ONLY task titles changed,
 * keeping all dates, floats, conflicts, and critical flags mathematically identical.
 */
export function refreshScheduleTitles(
  plan: ProfessionalPlan,
  prevSchedule: MinuteSchedule,
  changedTitles: ReadonlyMap<string, { oldTitle: string; newTitle: string }>,
): MinuteSchedule {
  if (!changedTitles.size) return prevSchedule;
  // Exact-match replacement per dependency edge type to prevent substring corruption
  // (e.g. renaming "API" -> "Backend" must NEVER mutate "FS con API Gateway").
  const affected = new Map<string, Map<string, string>>();
  const record = (taskId: string, exactOld: string, exactNew: string) => {
    const map = affected.get(taskId) ?? new Map<string, string>();
    map.set(exactOld, exactNew);
    affected.set(taskId, map);
  };
  for (const edge of plan.dependencies) {
    const predChange = changedTitles.get(edge.predecessorId);
    if (predChange && predChange.oldTitle !== predChange.newTitle) {
      record(edge.successorId, `${edge.type} con ${predChange.oldTitle}`, `${edge.type} con ${predChange.newTitle}`);
    }
  }
  if (!affected.size) return prevSchedule;

  const nextMap = new Map<string, MinuteTiming>(prevSchedule.byTask);
  let mutated = false;
  for (const [taskId, exactMap] of affected) {
    const existing = nextMap.get(taskId);
    if (!existing) continue;
    let changedTask = false;
    const updated = existing.reasons.map((reason) => {
      const replacement = exactMap.get(reason);
      if (replacement !== undefined && replacement !== reason) {
        changedTask = true;
        return replacement;
      }
      return reason;
    });
    if (changedTask) {
      mutated = true;
      nextMap.set(taskId, { ...existing, reasons: updated });
    }
  }
  return mutated ? { ...prevSchedule, byTask: nextMap } : prevSchedule;
}
