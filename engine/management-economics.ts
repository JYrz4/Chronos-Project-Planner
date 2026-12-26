import { MAX_MINOR, type BaselineEntry, type EconomicBaseline, type ExecutionEntry, type Management } from './management-types.js';
import { expandAssignmentDemandSegments } from './professional-contours.js';
import type { Interval, MinuteTask, ProfessionalPlan } from './professional-types.js';
import type { MinuteSchedule } from './professional-scheduler.js';

const currencies = new Set(Intl.supportedValuesOf('currency'));
export function isCurrency(value: unknown): value is string { return typeof value === 'string' && currencies.has(value); }
export function decimalPlaces(currency: string): number {
  return new Intl.NumberFormat('es', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2;
}
export function readMoney(value: string, currency: string): number {
  const parsed = /^([+-]?)(\d{1,15})(?:[.,](\d{1,15}))?$/.exec(value.trim());
  if (!parsed) throw new Error('Introduzca un importe decimal sin separador de miles.');
  const places = decimalPlaces(currency);
  const fraction = (parsed[3] ?? '').replace(/0+$/, '');
  if (fraction.length > places) throw new Error(`La moneda admite hasta ${places} cifras decimales.`);
  const minor = Number(parsed[2]) * 10 ** places + Number(fraction.padEnd(places, '0'));
  if (minor > MAX_MINOR) throw new Error('El importe supera el límite admitido.');
  return (parsed[1] === '-' ? -1 : 1) * minor;
}
function divideRounded(numerator: bigint, denominator: bigint): bigint {
  const absolute = numerator < 0n ? -numerator : numerator;
  return ((2n * absolute + denominator) / (2n * denominator)) * (numerator < 0n ? -1n : 1n);
}
function safeNumber(value: bigint): number | null {
  const converted = Number(value);
  return Number.isSafeInteger(converted) ? converted : null;
}
/** Canonical JSON with sorted object keys (ignoring undefined) for order-insensitive comparisons. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

const ratioMoney = (amount: number, numerator: number, denominator: number) =>
  safeNumber(divideRounded(BigInt(amount) * BigInt(numerator), BigInt(denominator)));
export function divideRoundedRatio(amount: number, numerator: number, denominator: number): number | null {
  if (!Number.isSafeInteger(amount) || !Number.isSafeInteger(numerator) || !Number.isSafeInteger(denominator) || denominator <= 0) {
    return null;
  }
  return ratioMoney(amount, numerator, denominator);
}
const sum = (values: Array<number | null>): number | null => {
  if (values.some((value) => value === null)) return null;
  const amount = values.reduce<number>((total, value) => total + value!, 0);
  return Number.isSafeInteger(amount) ? amount : null;
};

/**
 * Effective execution records at cut-off `asOf`.
 * Dual-date semantics:
 * - `entry.at` is the effective business instant used for `asOf` cut-off.
 * - `entry.recordedAt` is the immutable audit registration timestamp.
 * Only replacements whose effective instant is `<= asOf` supersede prior records,
 * so future-dated corrections never erase valid historical observations.
 */
export function replacedExecutionIds(entries: ExecutionEntry[], asOf?: number): Set<string> {
  const scope = asOf === undefined ? entries : entries.filter((entry) => entry.at <= asOf);
  return new Set(scope.flatMap(({ replaces }) => (replaces ? [replaces] : [])));
}
export function effectiveExecution(entries: ExecutionEntry[], asOf: number): ExecutionEntry[] {
  const visible = entries.filter((entry) => entry.at <= asOf);
  const corrected = replacedExecutionIds(visible);
  return visible.filter((entry) => !corrected.has(entry.id));
}
type Progress = Extract<ExecutionEntry, { kind: 'progress' }>;
type Remaining = Extract<ExecutionEntry, { kind: 'remaining' }>;
export interface ObservedTask {
  progress: Progress | null;
  remaining: Remaining | null;
  work: number | null;
  actual: number | null;
}
export function observations(entries: ExecutionEntry[], at: number): Map<string, ObservedTask> {
  const tasks = new Map<string, ObservedTask>();
  for (const entry of effectiveExecution(entries, at)) {
    const row = tasks.get(entry.taskId) ?? { progress: null, remaining: null, work: null, actual: null };
    if (entry.kind === 'progress' && (!row.progress || row.progress.at <= entry.at)) row.progress = entry;
    if (entry.kind === 'remaining' && (!row.remaining || row.remaining.at <= entry.at)) row.remaining = entry;
    if (entry.kind === 'work') row.work = (row.work ?? 0) + entry.minutes;
    if (entry.kind === 'cost') row.actual = (row.actual ?? 0) + entry.amount;
    tasks.set(entry.taskId, row);
  }
  return tasks;
}

export function calculatePlanCosts(plan: ProfessionalPlan,
  management: Pick<Management, 'budgets' | 'rates' | 'currency'>, schedule: MinuteSchedule): BaselineEntry[] {
  const budgets = new Map(management.budgets.map((item) => [item.taskId, item]));
  const resources = new Map(plan.resources.map((item) => [item.id, item]));
  const rates = new Map<string, Management['rates']>();
  for (const rate of management.rates) {
    const periods = rates.get(rate.resourceId) ?? [];
    periods.push(rate);
    rates.set(rate.resourceId, periods);
  }
  for (const periods of rates.values()) periods.sort((a, b) => a.from - b.from);
  const defaults = new Map(plan.resources.map((resource) => {
    let amount = null;
    if (resource.rate !== null) {
      try { amount = readMoney(resource.rate.toString(), management.currency); }
      catch { /* A legacy rate with unsupported precision needs an explicit management rate. */ }
    }
    return [resource.id, amount];
  }));
  const divisor = 6_000_000_000n; // micro-percentage × 100 × minutes/hour
  const cost = (task: MinuteTask, start: number, segments: Interval[]): number | null => {
    const fixed = budgets.get(task.id)?.fixed;
    let total = BigInt(fixed ?? 0) * divisor;
    if (fixed == null && !task.assignments.length) return null;
    for (const allocation of task.assignments) {
      const resource = resources.get(allocation.resourceId)!;
      const micro = BigInt(Math.round(allocation.amount * 1_000_000));
      const periods = rates.get(resource.id) ?? [];
      const rateAt = (at: number) => {
        let low = 0;
        let high = periods.length;
        while (low < high) {
          const middle = (low + high) >>> 1;
          if (periods[middle].from <= at) low = middle + 1;
          else high = middle;
        }
        return { next: low, rate: low ? periods[low - 1].amount : defaults.get(resource.id) ?? null };
      };
      if (resource.kind === 'material') {
        const { rate } = rateAt(start);
        if (rate === null) return null;
        total += BigInt(rate) * micro * 6000n;
      } else {
        const weighted = allocation.contour
          ? expandAssignmentDemandSegments(segments, allocation.amount, allocation.contour, { omitZero: true })
          : segments.map((s) => ({ start: s.start, end: s.end, amountPct: allocation.amount, bandIndex: 0 }));
        for (const segment of weighted) {
          const segMicro = allocation.contour ? BigInt(Math.round(segment.amountPct * 1_000_000)) : micro;
          const initial = rateAt(segment.start);
          let rate = initial.rate;
          let index = initial.next;
          for (let cursor = segment.start; cursor < segment.end;) {
            if (rate === null) return null;
            const end = Math.min(segment.end, periods[index]?.from ?? segment.end);
            total += BigInt(rate) * segMicro * BigInt(end - cursor);
            cursor = end;
            rate = periods[index++]?.amount ?? rate;
          }
        }
      }
    }
    return safeNumber(divideRounded(total, divisor));
  };
  return plan.tasks.flatMap((task) => {
    const timing = schedule.byTask.get(task.id);
    if (!timing || timing.summary) return [];
    const plannedCost = cost(task, timing.start, timing.segments);
    return [{ taskId: task.id, start: timing.start, end: timing.end, segments: timing.segments,
      working: timing.workingMinutes, work: timing.workMinutes, plannedCost, budget: budgets.get(task.id)?.total ?? plannedCost }];
  });
}

export function captureEconomicBaseline(plan: ProfessionalPlan, management: Management, schedule: MinuteSchedule,
  id: string, name: string, capturedAt: string): EconomicBaseline {
  if (!schedule.valid || !plan.tasks.length) throw new Error('La línea base requiere un plan con tareas y sin conflictos obligatorios.');
  const { baseline: _temporal, ...snapshot } = plan;
  return structuredClone({ id, name, capturedAt, plan: snapshot, currency: management.currency,
    entries: calculatePlanCosts(plan, management, schedule), budgets: management.budgets, rates: management.rates });
}

export function plannedAt(entry: BaselineEntry, asOf: number): number | null {
  if (entry.budget === null) return null;
  if (asOf < entry.start) return 0;
  if (asOf >= entry.end) return entry.budget;
  let total = 0;
  let elapsed = 0;
  for (const segment of entry.segments) {
    total += segment.end - segment.start;
    elapsed += Math.max(0, Math.min(asOf, segment.end) - segment.start);
  }
  return total ? ratioMoney(entry.budget, elapsed, total) : 0;
}
export function earnedValue(baseline: EconomicBaseline, observed: ReadonlyMap<string, ObservedTask>, asOf: number) {
  const rows = baseline.entries.map((entry) => {
    const observation = observed.get(entry.taskId);
    const pv = plannedAt(entry, asOf);
    const earned = entry.budget === 0 ? 0 : entry.budget === null || !observation?.progress
      ? null : ratioMoney(entry.budget, observation.progress.physical, 10000);
    return { taskId: entry.taskId, bac: entry.budget, pv, ev: earned, ac: observation?.actual ?? null };
  });
  const bac = sum(rows.map((row) => row.bac));
  const pv = sum(rows.map((row) => row.pv));
  const ev = sum(rows.map((row) => row.ev));
  const ac = sum(rows.map((row) => row.ac));
  const sv = ev !== null && pv !== null ? sum([ev, -pv]) : null;
  const cv = ev !== null && ac !== null ? sum([ev, -ac]) : null;
  const spi = ev !== null && pv !== null && pv > 0 ? ev / pv : null;
  const cpi = ev !== null && ac !== null && ac > 0 ? ev / ac : null;
  const eac = bac !== null && cpi !== null && cpi > 0 ? ratioMoney(bac, ac!, ev!) : null;
  const etc = eac !== null && ac !== null ? sum([eac, -ac]) : null;
  const vac = eac !== null && bac !== null ? sum([bac, -eac]) : null;
  return { rows, bac, pv, ev, ac, sv, cv, spi, cpi, eac, etc, vac };
}
export type Evm = ReturnType<typeof earnedValue>;

export function projectEconomics(plan: ProfessionalPlan, management: Management, schedule: MinuteSchedule, asOf: number,
  rows = calculatePlanCosts(plan, management, schedule)) {
  const observed = observations(management.execution, asOf);
  const current = new Map(rows.map((row) => [row.taskId, row]));
  const baseline = management.baselines.find((item) => item.id === management.activeBaselineId);
  const evm = baseline ? earnedValue(baseline, observed, asOf) : null;
  const tasks = new Map(plan.tasks.map((task) => [task.id, task]));
  const old = new Map(baseline?.plan.tasks.map((task) => [task.id, task]));
  const fixed = new Map(baseline?.entries.map((row) => [row.taskId, row]));
  const active = effectiveExecution(management.execution, asOf);
  const actual = active.filter((entry) => entry.kind === 'cost').map((entry) => entry.amount);
  const applied = new Map<string, number>();
  for (const entry of active) {
    if (entry.kind === 'cost' && entry.commitmentId) applied.set(entry.commitmentId, (applied.get(entry.commitmentId) ?? 0) + entry.amount);
  }
  const commitmentBalance = management.commitments.filter((item) => item.at <= asOf).map((item) => ({
    ...item, outstanding: Math.max(0, item.amount - (applied.get(item.id) ?? 0)),
  }));
  const pending = rows.map(({ taskId }) => observed.get(taskId)?.progress?.state === 'done' ? 0 : observed.get(taskId)?.remaining?.work ?? null);
  const added = baseline ? [...tasks.keys()].filter((id) => !old.has(id)) : [];
  const removed = baseline ? [...old.keys()].filter((id) => !tasks.has(id)) : [];
  const modified = baseline ? [...tasks].filter(([id, task]) => {
    const original = old.get(id);
    const late = current.get(id);
    const previous = fixed.get(id);
    return original && (canonicalJson(original) !== canonicalJson(task) || late?.start !== previous?.start || late?.end !== previous?.end ||
      late?.budget !== previous?.budget || late?.plannedCost !== previous?.plannedCost);
  }).map(([id]) => id) : [];
  return { observed, rows, baseline, evm, added, removed, modified,
    estimate: schedule.valid && rows.length ? sum(rows.map((row) => row.plannedCost)) : null,
    budget: schedule.valid && rows.length ? sum(rows.map((row) => row.budget)) : null,
    actual: actual.length ? sum(actual) : null,
    pendingWork: rows.length ? sum(pending) : null,
    outstanding: commitmentBalance.length ? sum(commitmentBalance.map((item) => item.outstanding)) : null, commitmentBalance };
}
