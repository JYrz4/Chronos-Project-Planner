import type { MinuteCalendar, MinuteDependency, MinuteResource, MinuteTask, ProfessionalPlan } from './professional-types.js';

/** Minimal structural delta for undo/redo — shares untouched task/resource objects by reference. */
export interface TaskDelta {
  before: MinuteTask | null;
  after: MinuteTask | null;
}

export interface PlanPatch {
  label: string;
  at: string;
  affectedTaskIds: string[];
  reversible: boolean;
  /** Only changed tasks stored; null before = inserted, null after = deleted. */
  taskOrder?: { before: string[]; after: string[] };
  taskDeltas: Array<[string, TaskDelta]>;
  dependencies?: { before: MinuteDependency[]; after: MinuteDependency[] };
  resources?: { before: MinuteResource[]; after: MinuteResource[] };
  calendars?: { before: MinuteCalendar[]; after: MinuteCalendar[] };
  baseline?: { before: ProfessionalPlan['baseline']; after: ProfessionalPlan['baseline'] };
  series?: { before: ProfessionalPlan['series']; after: ProfessionalPlan['series'] };
  leveling?: { before: ProfessionalPlan['leveling']; after: ProfessionalPlan['leveling'] };
  resourceGroups?: { before: ProfessionalPlan['resourceGroups']; after: ProfessionalPlan['resourceGroups'] };
  scalars?: {
    before: Partial<Pick<ProfessionalPlan, 'engine' | 'backward' | 'start' | 'minutesPerDay' | 'minutesPerWeek' | 'calendarId' | 'timeZone'>>;
    after: Partial<Pick<ProfessionalPlan, 'engine' | 'backward' | 'start' | 'minutesPerDay' | 'minutesPerWeek' | 'calendarId' | 'timeZone'>>;
  };
  approxBytes: number;
}

export const HISTORY_MAX_STEPS = 80;
export const HISTORY_MAX_BYTES = 8 * 1024 * 1024;

function estimateBytes(patch: Omit<PlanPatch, 'approxBytes'>): number {
  let bytes = 128 + patch.label.length * 2;
  for (const [, delta] of patch.taskDeltas) {
    if (delta.before) bytes += 320 + (delta.before.title.length + delta.before.owner.length + (delta.before.notes?.length ?? 0)) * 2 + delta.before.assignments.length * 64 + (delta.before.cuts?.length ?? 0) * 128;
    if (delta.after) bytes += 320 + (delta.after.title.length + delta.after.owner.length + (delta.after.notes?.length ?? 0)) * 2 + delta.after.assignments.length * 64 + (delta.after.cuts?.length ?? 0) * 128;
  }
  if (patch.series) bytes += JSON.stringify(patch.series).length * 2;
  if (patch.leveling) bytes += JSON.stringify(patch.leveling).length * 2;
  if (patch.resourceGroups) bytes += JSON.stringify(patch.resourceGroups).length * 2;
  if (patch.taskOrder) bytes += (patch.taskOrder.before.length + patch.taskOrder.after.length) * 32;
  if (patch.dependencies) bytes += (patch.dependencies.before.length + patch.dependencies.after.length) * 96;
  if (patch.resources) bytes += (patch.resources.before.length + patch.resources.after.length) * 240;
  if (patch.calendars) bytes += (patch.calendars.before.length + patch.calendars.after.length) * 512;
  if (patch.baseline) bytes += ((patch.baseline.before?.entries.length ?? 0) + (patch.baseline.after?.entries.length ?? 0)) * 64;
  return bytes;
}

// Only used for pre-save feasibility. Rendered reasons still need fresh titles.
export function textOnlyPatch(patch: PlanPatch): boolean {
  if (patch.series || patch.leveling || patch.resourceGroups || patch.taskOrder || patch.scalars || patch.dependencies || patch.resources || patch.calendars || patch.baseline) return false;
  const temporal = ({ title, notes, owner, code, ...rest }: MinuteTask) => JSON.stringify(rest);
  return patch.taskDeltas.length > 0 && patch.taskDeltas.every(([, change]) =>
    change.before && change.after && temporal(change.before) === temporal(change.after));
}

export function sameTask(a: MinuteTask, b: MinuteTask): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

/** Builds a compact structural delta between two ProfessionalPlan states. */
export function createPlanPatch(before: ProfessionalPlan, after: ProfessionalPlan, label: string, reversible = true): PlanPatch {
  const beforeMap = new Map(before.tasks.map((t) => [t.id, t]));
  const afterMap = new Map(after.tasks.map((t) => [t.id, t]));
  const taskDeltas: Array<[string, TaskDelta]> = [];
  const affected = new Set<string>();

  for (const [id, bTask] of beforeMap) {
    const aTask = afterMap.get(id) ?? null;
    if (!aTask || !sameTask(bTask, aTask)) {
      taskDeltas.push([id, { before: bTask, after: aTask }]);
      affected.add(id);
    }
  }
  for (const [id, aTask] of afterMap) {
    if (!beforeMap.has(id)) {
      taskDeltas.push([id, { before: null, after: aTask }]);
      affected.add(id);
    }
  }

  const sameOrder =
    before.tasks.length === after.tasks.length &&
    before.tasks.every((t, idx) => t.id === after.tasks[idx]!.id);
  const taskOrder = sameOrder ? undefined : {
    before: before.tasks.map((t) => t.id),
    after: after.tasks.map((t) => t.id),
  };

  const sameDeps =
    before.dependencies === after.dependencies ||
    JSON.stringify(before.dependencies) === JSON.stringify(after.dependencies);
  const dependencies = sameDeps ? undefined : { before: before.dependencies, after: after.dependencies };

  const sameRes =
    before.resources === after.resources ||
    JSON.stringify(before.resources) === JSON.stringify(after.resources);
  const resources = sameRes ? undefined : { before: before.resources, after: after.resources };

  const sameCals =
    before.calendars === after.calendars ||
    JSON.stringify(before.calendars) === JSON.stringify(after.calendars);
  const calendars = sameCals ? undefined : { before: before.calendars, after: after.calendars };

  const sameBl =
    before.baseline === after.baseline ||
    JSON.stringify(before.baseline) === JSON.stringify(after.baseline);
  const baseline = sameBl ? undefined : { before: before.baseline, after: after.baseline };

  const scalarKeys = ['engine', 'backward', 'start', 'minutesPerDay', 'minutesPerWeek', 'calendarId', 'timeZone'] as const;
  const sBefore: NonNullable<PlanPatch['scalars']>['before'] = {};
  const sAfter: NonNullable<PlanPatch['scalars']>['after'] = {};
  let hasScalar = false;
  for (const k of scalarKeys) {
    if (before[k] !== after[k]) {
      (sBefore as Record<string, unknown>)[k] = before[k];
      (sAfter as Record<string, unknown>)[k] = after[k];
      hasScalar = true;
    }
  }
  const scalars = hasScalar ? { before: sBefore, after: sAfter } : undefined;

  const sameLvl =
    before.leveling === after.leveling ||
    JSON.stringify(before.leveling) === JSON.stringify(after.leveling);
  const leveling = sameLvl ? undefined : { before: before.leveling, after: after.leveling };

  const sameRbs =
    before.resourceGroups === after.resourceGroups ||
    JSON.stringify(before.resourceGroups) === JSON.stringify(after.resourceGroups);
  const resourceGroups = sameRbs ? undefined : { before: before.resourceGroups, after: after.resourceGroups };

  const base: Omit<PlanPatch, 'approxBytes'> = {
    label,
    at: new Date().toISOString(),
    affectedTaskIds: [...affected],
    reversible,
    ...(before.series!==after.series ? {series:{before:before.series,after:after.series}} : {}),
    ...(leveling ? { leveling } : {}),
    ...(resourceGroups ? { resourceGroups } : {}),
    ...(taskOrder ? { taskOrder } : {}),
    taskDeltas,
    ...(dependencies ? { dependencies } : {}),
    ...(resources ? { resources } : {}),
    ...(calendars ? { calendars } : {}),
    ...(baseline ? { baseline } : {}),
    ...(scalars ? { scalars } : {}),
  };
  return { ...base, approxBytes: estimateBytes(base) };
}

export function isPatchEmpty(patch: PlanPatch): boolean {
  return (
    patch.taskDeltas.length === 0 &&
    !patch.series &&
    !patch.leveling &&
    !patch.resourceGroups &&
    !patch.taskOrder &&
    !patch.dependencies &&
    !patch.resources &&
    !patch.calendars &&
    !patch.baseline &&
    !patch.scalars
  );
}

/** Applies a patch forward ('redo') or backward ('undo') immutably. */
export function applyPlanPatch(plan: ProfessionalPlan, patch: PlanPatch, direction: 'undo' | 'redo'): ProfessionalPlan {
  const byId = new Map(plan.tasks.map((t) => [t.id, t]));
  for (const [id, delta] of patch.taskDeltas) {
    const target = direction === 'undo' ? delta.before : delta.after;
    if (target === null) byId.delete(id);
    else byId.set(id, target);
  }
  let tasks: MinuteTask[];
  const targetOrder = direction === 'undo' ? patch.taskOrder?.before : patch.taskOrder?.after;
  if (targetOrder) {
    tasks = [];
    for (const id of targetOrder) {
      const t = byId.get(id);
      if (t) {
        tasks.push(t);
        byId.delete(id);
      }
    }
    for (const rest of byId.values()) tasks.push(rest);
  } else {
    tasks = plan.tasks.filter((t) => byId.has(t.id)).map((t) => byId.get(t.id)!);
    const placed = new Set(tasks.map((t) => t.id));
    for (const [id, t] of byId) {
      if (!placed.has(id)) tasks.push(t);
    }
  }

  const next: ProfessionalPlan = {
    ...plan,
    tasks,
    ...(patch.dependencies ? { dependencies: direction === 'undo' ? patch.dependencies.before : patch.dependencies.after } : {}),
    ...(patch.resources ? { resources: direction === 'undo' ? patch.resources.before : patch.resources.after } : {}),
    ...(patch.calendars ? { calendars: direction === 'undo' ? patch.calendars.before : patch.calendars.after } : {}),
    ...(patch.scalars ? (direction === 'undo' ? patch.scalars.before : patch.scalars.after) : {}),
  };
  if (patch.series) {
    const target = direction === 'undo' ? patch.series.before : patch.series.after;
    if (target) next.series=target;
    else delete next.series;
  }
  if (patch.leveling) {
    const targetLvl = direction === 'undo' ? patch.leveling.before : patch.leveling.after;
    if (targetLvl) next.leveling = targetLvl;
    else delete next.leveling;
  }
  if (patch.resourceGroups) {
    const targetRbs = direction === 'undo' ? patch.resourceGroups.before : patch.resourceGroups.after;
    if (targetRbs) next.resourceGroups = targetRbs;
    else delete next.resourceGroups;
  }
  if (!next.backward) delete next.backward;
  if (patch.baseline) {
    const targetBl = direction === 'undo' ? patch.baseline.before : patch.baseline.after;
    if (targetBl === undefined) delete next.baseline;
    else next.baseline = targetBl;
  }
  return next;
}

/** Bounded undo/redo stack tracking total estimated delta memory per project. */
export class PlanHistoryStack {
  private past: PlanPatch[] = [];
  private future: PlanPatch[] = [];

  constructor(private readonly maxSteps = HISTORY_MAX_STEPS, private readonly maxBytes = HISTORY_MAX_BYTES) {}

  get canUndo(): boolean { return this.past.length > 0 && this.past.at(-1)!.reversible; }
  get canRedo(): boolean { return this.future.length > 0 && this.future.at(-1)!.reversible; }
  get undoLabel(): string | null { return this.past.at(-1)?.label ?? null; }
  get redoLabel(): string | null { return this.future.at(-1)?.label ?? null; }
  get depth(): { undo: number; redo: number; bytes: number } {
    const bytes = this.past.reduce((s, p) => s + p.approxBytes, 0) + this.future.reduce((s, p) => s + p.approxBytes, 0);
    return { undo: this.past.length, redo: this.future.length, bytes };
  }

  clear(): void {
    this.past = [];
    this.future = [];
  }

  record(patch: PlanPatch): void {
    if (isPatchEmpty(patch)) return;
    if (!patch.reversible) {
      this.past = [];
      this.future = [];
      return;
    }
    this.past.push(patch);
    this.future = [];
    this.enforceLimits();
  }

  peekUndo(): PlanPatch | null { return this.past.at(-1) ?? null; }
  peekRedo(): PlanPatch | null { return this.future.at(-1) ?? null; }

  commitUndo(): PlanPatch | null {
    const patch = this.past.pop() ?? null;
    if (patch) this.future.push(patch);
    return patch;
  }

  commitRedo(): PlanPatch | null {
    const patch = this.future.pop() ?? null;
    if (patch) this.past.push(patch);
    return patch;
  }

  /** Restores stack cleanly if persisting an undo/redo fails on server (e.g. 409). */
  revertUndo(): void {
    const patch = this.future.pop();
    if (patch) this.past.push(patch);
  }

  revertRedo(): void {
    const patch = this.past.pop();
    if (patch) this.future.push(patch);
  }

  private enforceLimits(): void {
    while (this.past.length > this.maxSteps) this.past.shift();
    let total = this.past.reduce((s, p) => s + p.approxBytes, 0) + this.future.reduce((s, p) => s + p.approxBytes, 0);
    while (total > this.maxBytes && this.past.length > 1) {
      total -= this.past.shift()!.approxBytes;
    }
  }
}
