// CHR-206-A / CHR-206-E: Currency-safe, exact BigInt minor-unit portfolio economics,
// explicit dated authorized FX conversion (rational BigInt), EVM aggregation strictly over
// summed components (never averaging CPI/SPI), baselines, risks/issues/changes, time-phased
// cashflow, and pure-data CSV / XLSX exporters.
// Supports EUR (2), USD (2), JPY (0), KWD (3), etc. Never mixes currencies or invents FX rates.
import { strToU8, zipSync } from 'fflate';
import {
  calculatePlanCosts,
  effectiveExecution,
  plannedAt,
  projectEconomics,
} from './management-economics.js';
import type { Management } from './management-types.js';
import { scheduleProfessional } from './professional-scheduler.js';
import { formatSafeCsvCell } from './professional-csv.js';
import type {
  PortfolioMembershipRecord,
  PortfolioRecord,
  ProgramRecord,
} from './portfolio-types.js';
import type { ChronosProject } from './types.js';

const KNOWN_MINOR_DIGITS: Readonly<Record<string, number>> = {
  EUR: 2,
  USD: 2,
  GBP: 2,
  CHF: 2,
  CAD: 2,
  AUD: 2,
  MXN: 2,
  BRL: 2,
  JPY: 0,
  KRW: 0,
  CLP: 0,
  PYG: 0,
  VND: 0,
  KWD: 3,
  BHD: 3,
  OMR: 3,
  JOD: 3,
  TND: 3,
  IQD: 3,
};

export function currencyMinorDigits(currency: string): number {
  const code = currency.trim().toUpperCase();
  if (Object.prototype.hasOwnProperty.call(KNOWN_MINOR_DIGITS, code)) {
    return KNOWN_MINOR_DIGITS[code]!;
  }
  try {
    const resolved = new Intl.NumberFormat('en', { style: 'currency', currency: code }).resolvedOptions();
    return resolved.maximumFractionDigits ?? 2;
  } catch {
    return 2;
  }
}

export interface CurrencyAggregateInput {
  currency: string | null | undefined;
  /** Exact minor units as bigint, safe integer number, decimal string, or null (unknown). */
  amountMinor: bigint | number | string | null | undefined;
  simulated?: boolean;
}

export interface CurrencyAggregateRow {
  currency: string;
  minorDigits: number;
  /** Decimal string of exact BigInt sum over known non-simulated entries, or null if none known. */
  totalMinor: string | null;
  projectCount: number;
  knownCount: number;
  unknownCount: number;
}

function parseMinor(value: bigint | number | string | null | undefined): bigint | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) return null;
    return BigInt(value);
  }
  const trimmed = value.trim();
  if (!/^-?\d+$/.test(trimmed)) return null;
  return BigInt(trimmed);
}

/**
 * Aggregates monetary values strictly per ISO currency using exact BigInt minor units.
 * - Never mixes different currencies.
 * - Excludes simulated projects.
 * - Preserves distinction between zero ("0") and unknown (null).
 * - Never invents exchange rates or averages CPI/SPI.
 */
export function aggregatePortfolioByCurrency(entries: readonly CurrencyAggregateInput[]): CurrencyAggregateRow[] {
  const map = new Map<string, { total: bigint; projectCount: number; knownCount: number; unknownCount: number }>();
  for (const entry of entries) {
    if (entry.simulated) continue;
    const rawCode = entry.currency?.trim().toUpperCase();
    if (!rawCode) continue;
    const bucket = map.get(rawCode) ?? { total: 0n, projectCount: 0, knownCount: 0, unknownCount: 0 };
    bucket.projectCount++;
    const parsed = parseMinor(entry.amountMinor);
    if (parsed === null) {
      bucket.unknownCount++;
    } else {
      bucket.knownCount++;
      bucket.total += parsed;
    }
    map.set(rawCode, bucket);
  }
  return [...map.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([currency, b]) => ({
      currency,
      minorDigits: currencyMinorDigits(currency),
      totalMinor: b.knownCount > 0 ? b.total.toString() : null,
      projectCount: b.projectCount,
      knownCount: b.knownCount,
      unknownCount: b.unknownCount,
    }));
}

export function formatMinorCurrency(totalMinor: string | null, currency: string, locale = 'es-ES'): string {
  if (totalMinor === null) return 'No disponible';
  const digits = currencyMinorDigits(currency);
  const negative = totalMinor.startsWith('-');
  const absStr = negative ? totalMinor.slice(1) : totalMinor;
  const padded = digits > 0 ? absStr.padStart(digits + 1, '0') : absStr;
  const whole = digits > 0 ? padded.slice(0, -digits) : padded;
  const frac = digits > 0 ? padded.slice(-digits) : '';
  const decimalNum = Number(digits > 0 ? `${negative ? '-' : ''}${whole}.${frac}` : `${negative ? '-' : ''}${whole}`);
  if (Number.isFinite(decimalNum) && absStr.length <= 14) {
    return new Intl.NumberFormat(locale, {
      style: 'currency',
      currency: currency.toUpperCase(),
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    }).format(decimalNum);
  }
  // Exact fallback for arbitrarily large BigInt amounts without precision loss.
  return `${negative ? '-' : ''}${whole}${digits > 0 ? ',' + frac : ''} ${currency.toUpperCase()}`;
}

// ---------------------------------------------------------------------------
// CHR-206-E: Explicit, authorized, dated FX conversion (rational BigInt)
// ---------------------------------------------------------------------------

export interface PortfolioFxRate {
  id: string;
  fromCurrency: string;
  toCurrency: string;
  /** Exact positive rational factor: 1 major unit of fromCurrency = (num / den) major units of toCurrency. */
  rateNumerator: string;
  rateDenominator: string;
  /** ISO date YYYY-MM-DD (or full ISO timestamp). Only effective when effectiveAt <= asOf. */
  effectiveAt: string;
  source: string;
  authorizedBy: string;
  notes: string;
  createdAt: string;
}

/** Exact half-away-from-zero BigInt division: round(numerator / denominator). */
export function roundDivBigInt(numerator: bigint, denominator: bigint): bigint {
  if (denominator === 0n) throw new Error('División por cero en conversión monetaria.');
  const neg = (numerator < 0n) !== (denominator < 0n);
  const absN = numerator < 0n ? -numerator : numerator;
  const absD = denominator < 0n ? -denominator : denominator;
  const q = absN / absD;
  const r = absN % absD;
  const rounded = r * 2n >= absD ? q + 1n : q;
  return neg && rounded !== 0n ? -rounded : rounded;
}

/** Safely converts a BigInt numerator / denominator to a finite ratio number (or null if denominator <= 0). */
function safeRatio(num: bigint | null, den: bigint | null): number | null {
  if (num === null || den === null || den <= 0n) return null;
  // Scale to 6 decimal places via exact BigInt rounding before converting to Number
  const scaled = roundDivBigInt(num * 1_000_000n, den);
  const val = Number(scaled) / 1_000_000;
  return Number.isFinite(val) ? val : null;
}

function isoInstant(value: string): number | null {
  const v = value.trim();
  const day = /^\d{4}-\d{2}-\d{2}/.exec(v)?.[0];
  if (!day || !/^(?:\d{4}-\d{2}-\d{2})(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:[0-5]\d))?$/.test(v)) return null;
  const start = Date.parse(day + 'T00:00:00Z');
  if (!Number.isFinite(start) || new Date(start).toISOString().slice(0, 10) !== day) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

function normalizeDateKey(isoOrDate: string): string {
  const instant = isoInstant(isoOrDate);
  return instant === null ? '' : new Date(instant).toISOString().slice(0, 10);
}

/** An explicit rate is dated, positive, exact and accompanied by its provenance. */
export function validPortfolioFxRate(rate: PortfolioFxRate): boolean {
  return rate.id.trim().length > 0
    && /^[A-Z]{3}$/.test(rate.fromCurrency.toUpperCase())
    && /^[A-Z]{3}$/.test(rate.toCurrency.toUpperCase())
    && rate.fromCurrency.toUpperCase() !== rate.toCurrency.toUpperCase()
    && /^[1-9]\d{0,39}$/.test(rate.rateNumerator) && /^[1-9]\d{0,39}$/.test(rate.rateDenominator)
    && isoInstant(rate.effectiveAt) !== null && isoInstant(rate.createdAt) !== null
    && rate.source.trim().length > 0 && rate.authorizedBy.trim().length > 0;
}

export function pickFxRate(
  fromCurrency: string,
  toCurrency: string,
  fxRates: readonly PortfolioFxRate[],
  asOfIso: string,
): PortfolioFxRate | null {
  const from = fromCurrency.trim().toUpperCase();
  const to = toCurrency.trim().toUpperCase();
  if (from === to) return null;
  const cutoff = isoInstant(asOfIso);
  if (cutoff === null) return null;
  let best: PortfolioFxRate | null = null;
  for (const rate of fxRates) {
    if (rate.fromCurrency.toUpperCase() !== from || rate.toCurrency.toUpperCase() !== to || !validPortfolioFxRate(rate)) continue;
    const eff = isoInstant(rate.effectiveAt)!;
    if (eff > cutoff) continue;
    const previous = best ? isoInstant(best.effectiveAt)! : -Infinity;
    const created = isoInstant(rate.createdAt)!;
    const previousCreated = best ? isoInstant(best.createdAt)! : -Infinity;
    // Both dates compare normalized instants. Offset-equivalent times must
    // reach the same deterministic ID tie-break, irrespective of input order.
    if (!best || eff > previous || (eff === previous && (created > previousCreated || (created === previousCreated && rate.id < best.id)))) {
      best = rate;
    }
  }
  return best;
}

/**
 * Exact rational conversion of minor units using only explicitly authorized dated FX rates.
 * Never chains implicit cross-rates and never invents a rate.
 */
export function convertMinorExact(
  amountMinor: bigint,
  fromCurrency: string,
  toCurrency: string,
  fxRates: readonly PortfolioFxRate[],
  asOfIso: string,
): { amountMinor: bigint; rateUsed: PortfolioFxRate | null } | null {
  const from = fromCurrency.trim().toUpperCase();
  const to = toCurrency.trim().toUpperCase();
  if (from === to) return { amountMinor, rateUsed: null };
  const rate = pickFxRate(from, to, fxRates, asOfIso);
  if (!rate) return null;
  const num = BigInt(rate.rateNumerator);
  const den = BigInt(rate.rateDenominator);
  if (num <= 0n || den <= 0n) return null;
  const dFrom = currencyMinorDigits(from);
  const dTo = currencyMinorDigits(to);
  let fullNum = amountMinor * num;
  let fullDen = den;
  if (dTo > dFrom) fullNum *= 10n ** BigInt(dTo - dFrom);
  else if (dFrom > dTo) fullDen *= 10n ** BigInt(dFrom - dTo);
  return { amountMinor: roundDivBigInt(fullNum, fullDen), rateUsed: rate };
}

// ---------------------------------------------------------------------------
// CHR-206-E: Full hierarchical portfolio / program / project economics
// ---------------------------------------------------------------------------

export interface PortfolioProjectEconomicsRow {
  projectId: string;
  projectName: string;
  portfolioId: string | null;
  programId: string | null;
  currency: string | null;
  simulated: boolean;
  hasManagement: boolean;
  hasBaseline: boolean;
  baselineName: string | null;
  evmComplete: boolean;
  budgetMinor: string | null;
  plannedCostMinor: string | null;
  actualMinor: string | null;
  commitmentsOutstandingMinor: string | null;
  bacMinor: string | null;
  pvMinor: string | null;
  evMinor: string | null;
  acMinor: string | null;
  svMinor: string | null;
  cvMinor: string | null;
  eacMinor: string | null;
  etcMinor: string | null;
  baselineVarianceMinor: string | null;
  cpi: number | null;
  spi: number | null;
  openRisks: number;
  highRisks: number;
  openIssues: number;
  issueCostExposureMinor: string | null;
  pendingChanges: number;
  approvedChanges: number;
  rejectedChanges: number;
}

export interface PortfolioCurrencySummary {
  currency: string;
  minorDigits: number;
  projectCount: number;
  evmCoveredProjects: number;
  evmIncompleteProjects: number;
  budgetMinor: string | null;
  plannedCostMinor: string | null;
  actualMinor: string | null;
  commitmentsOutstandingMinor: string | null;
  bacMinor: string | null;
  pvMinor: string | null;
  evMinor: string | null;
  acMinor: string | null;
  svMinor: string | null;
  cvMinor: string | null;
  eacMinor: string | null;
  etcMinor: string | null;
  baselineVarianceMinor: string | null;
  /** Aggregated strictly as sum(EV) / sum(AC) across EVM-complete projects in this currency. */
  cpi: number | null;
  /** Aggregated strictly as sum(EV) / sum(PV) across EVM-complete projects in this currency. */
  spi: number | null;
  openRisks: number;
  highRisks: number;
  openIssues: number;
  issueCostExposureMinor: string | null;
  pendingChanges: number;
  approvedChanges: number;
  rejectedChanges: number;
}

export interface PortfolioScopeEconomics {
  scopeKind: 'portfolio' | 'program' | 'unassigned';
  scopeId: string;
  scopeName: string;
  portfolioId: string | null;
  byCurrency: PortfolioCurrencySummary[];
  projectIds: string[];
}

export interface CashflowPoint {
  period: string; // YYYY-MM or YYYY-Www
  currency: string;
  plannedMinor: string;
  actualMinor: string;
  commitmentMinor: string;
}

export interface PortfolioConvertedSummary {
  targetCurrency: string;
  asOfDate: string;
  summary: PortfolioCurrencySummary;
  appliedRates: PortfolioFxRate[];
  unconvertedCurrencies: string[];
  complete: boolean;
}

export interface PortfolioEconomicsReport {
  asOfIso: string;
  asOfMinute: number;
  bucket: 'month' | 'week';
  scope: { kind: 'all' | 'portfolio' | 'program' | 'unassigned'; id: string | null };
  projects: PortfolioProjectEconomicsRow[];
  simulatedProjects: PortfolioProjectEconomicsRow[];
  byCurrency: PortfolioCurrencySummary[];
  byPortfolio: PortfolioScopeEconomics[];
  byProgram: PortfolioScopeEconomics[];
  cashflow: CashflowPoint[];
  converted: PortfolioConvertedSummary | null;
  riskTotals: { openRisks: number; highRisks: number; openIssues: number; pendingChanges: number; approvedChanges: number; rejectedChanges: number };
  warnings: string[];
}

function periodKeyFromMinute(minute: number, bucket: 'month' | 'week'): string {
  const d = new Date(minute * 60_000);
  if (bucket === 'month') {
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  }
  // ISO week (YYYY-Www) in UTC
  const tmp = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dayNum = tmp.getUTCDay() || 7;
  tmp.setUTCDate(tmp.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(tmp.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((tmp.getTime() - yearStart.getTime()) / 86_400_000) + 1) / 7);
  return `${tmp.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

function nextPeriodBoundary(minute: number, bucket: 'month' | 'week'): number {
  const d = new Date(minute * 60_000);
  if (bucket === 'month') return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) / 60_000;
  const midnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) / 60_000;
  return midnight + (8 - (d.getUTCDay() || 7)) * 1440;
}

/** Ancestor roll-ups never rely on names and tolerate malformed cycles. */
function programSubtree(programId: string, programs: readonly ProgramRecord[]): Set<string> {
  const ids = new Set([programId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const p of programs) if (p.parentProgramId && ids.has(p.parentProgramId) && !ids.has(p.id)) {
      ids.add(p.id); changed = true;
    }
  }
  return ids;
}

function sumBigIntOpt(values: ReadonlyArray<bigint | null>): bigint | null {
  let has = false;
  let total = 0n;
  for (const v of values) {
    if (v === null) continue;
    has = true;
    total += v;
  }
  return has ? total : null;
}

function summarizeRowsForCurrency(currency: string, rows: readonly PortfolioProjectEconomicsRow[]): PortfolioCurrencySummary {
  const nonSim = rows.filter((r) => !r.simulated && r.currency === currency);
  const evmRows = nonSim.filter((r) => r.evmComplete && r.bacMinor !== null && r.pvMinor !== null && r.evMinor !== null && r.acMinor !== null);
  const budget = sumBigIntOpt(nonSim.map((r) => parseMinor(r.budgetMinor)));
  const planned = sumBigIntOpt(nonSim.map((r) => parseMinor(r.plannedCostMinor)));
  const actual = sumBigIntOpt(nonSim.map((r) => parseMinor(r.actualMinor)));
  const comm = sumBigIntOpt(nonSim.map((r) => parseMinor(r.commitmentsOutstandingMinor)));
  const exposure = sumBigIntOpt(nonSim.map((r) => parseMinor(r.issueCostExposureMinor)));
  const blVar = sumBigIntOpt(nonSim.map((r) => parseMinor(r.baselineVarianceMinor)));

  const bac = evmRows.length ? sumBigIntOpt(evmRows.map((r) => parseMinor(r.bacMinor))) : null;
  const pv = evmRows.length ? sumBigIntOpt(evmRows.map((r) => parseMinor(r.pvMinor))) : null;
  const ev = evmRows.length ? sumBigIntOpt(evmRows.map((r) => parseMinor(r.evMinor))) : null;
  const ac = evmRows.length ? sumBigIntOpt(evmRows.map((r) => parseMinor(r.acMinor))) : null;
  const sv = ev !== null && pv !== null ? ev - pv : null;
  const cv = ev !== null && ac !== null ? ev - ac : null;
  const cpi = safeRatio(ev, ac);
  const spi = safeRatio(ev, pv);
  // Aggregated EAC = BAC * AC / EV (never averaging project EAC or CPI!)
  const eac = bac !== null && ac !== null && ev !== null && ev > 0n ? roundDivBigInt(bac * ac, ev) : null;
  const etc = eac !== null && ac !== null ? eac - ac : null;

  return {
    currency,
    minorDigits: currencyMinorDigits(currency),
    projectCount: nonSim.length,
    evmCoveredProjects: evmRows.length,
    evmIncompleteProjects: nonSim.length - evmRows.length,
    budgetMinor: budget !== null ? budget.toString() : null,
    plannedCostMinor: planned !== null ? planned.toString() : null,
    actualMinor: actual !== null ? actual.toString() : null,
    commitmentsOutstandingMinor: comm !== null ? comm.toString() : null,
    bacMinor: bac !== null ? bac.toString() : null,
    pvMinor: pv !== null ? pv.toString() : null,
    evMinor: ev !== null ? ev.toString() : null,
    acMinor: ac !== null ? ac.toString() : null,
    svMinor: sv !== null ? sv.toString() : null,
    cvMinor: cv !== null ? cv.toString() : null,
    eacMinor: eac !== null ? eac.toString() : null,
    etcMinor: etc !== null ? etc.toString() : null,
    baselineVarianceMinor: blVar !== null ? blVar.toString() : null,
    cpi,
    spi,
    openRisks: nonSim.reduce((s, r) => s + r.openRisks, 0),
    highRisks: nonSim.reduce((s, r) => s + r.highRisks, 0),
    openIssues: nonSim.reduce((s, r) => s + r.openIssues, 0),
    issueCostExposureMinor: exposure !== null ? exposure.toString() : null,
    pendingChanges: nonSim.reduce((s, r) => s + r.pendingChanges, 0),
    approvedChanges: nonSim.reduce((s, r) => s + r.approvedChanges, 0),
    rejectedChanges: nonSim.reduce((s, r) => s + r.rejectedChanges, 0),
  };
}

function groupByCurrency(rows: readonly PortfolioProjectEconomicsRow[]): PortfolioCurrencySummary[] {
  const currencies = [...new Set(rows.filter((r) => !r.simulated && r.currency).map((r) => r.currency!))].sort();
  return currencies.map((c) => summarizeRowsForCurrency(c, rows));
}

function addCashflow(
  map: Map<string, { period: string; currency: string; planned: bigint; actual: bigint; commitment: bigint }>,
  period: string,
  currency: string,
  field: 'planned' | 'actual' | 'commitment',
  delta: bigint,
): void {
  if (delta === 0n) return;
  const key = `${period}|${currency}`;
  let entry = map.get(key);
  if (!entry) {
    entry = { period, currency, planned: 0n, actual: 0n, commitment: 0n };
    map.set(key, entry);
  }
  entry[field] += delta;
}

export interface ComputePortfolioEconomicsOptions {
  asOfIso?: string;
  bucket?: 'month' | 'week';
  scopeKind?: 'all' | 'portfolio' | 'program' | 'unassigned';
  scopeId?: string | null;
  fxRates?: readonly PortfolioFxRate[];
  targetCurrency?: string | null;
}

export function computePortfolioEconomics(
  projects: readonly ChronosProject[],
  memberships: readonly PortfolioMembershipRecord[],
  portfolios: readonly PortfolioRecord[],
  programs: readonly ProgramRecord[],
  options: ComputePortfolioEconomicsOptions = {},
): PortfolioEconomicsReport {
  const asOfIso = options.asOfIso ?? new Date().toISOString();
  const asOf = isoInstant(asOfIso);
  if (asOf === null) throw new Error('Fecha de corte inválida: use ISO con zona horaria o AAAA-MM-DD.');
  const asOfMinute = Math.floor(asOf / 60_000);
  const bucket = options.bucket === 'week' ? 'week' : 'month';
  const scopeKind = options.scopeKind ?? 'all';
  const scopeId = options.scopeId ?? null;
  const warnings: string[] = [];

  const projectById = new Map(projects.map((p) => [p.id, p]));
  const memberByProj = new Map(memberships.filter((m) => {
    const p = projectById.get(m.projectId);
    if (p?.lineage && m.projectLineage && p.lineage !== m.projectLineage) {
      warnings.push('Proyecto ' + p.id + ': linaje de pertenencia obsoleto; se excluye de la cartera vinculada.');
      return false;
    }
    return true;
  }).map((m) => [m.projectId, m]));
  const allowedPrograms = scopeKind === 'program' && scopeId ? programSubtree(scopeId, programs) : null;
  const scopedProjects = projects.filter((proj) => {
    const m = memberByProj.get(proj.id);
    if (scopeKind === 'all') return true;
    if (scopeKind === 'unassigned') return !m;
    if (scopeKind === 'portfolio') return m?.portfolioId === scopeId;
    if (scopeKind === 'program') return Boolean(m?.programId && allowedPrograms?.has(m.programId));
    return true;
  });

  const allRows: PortfolioProjectEconomicsRow[] = [];
  const cashMap = new Map<string, { period: string; currency: string; planned: bigint; actual: bigint; commitment: bigint }>();

  for (const proj of scopedProjects) {
    const m = memberByProj.get(proj.id) ?? null;
    const mgmt: Management | undefined = proj.management;
    const plan = proj.professionalPlan;
    const simulated = proj.category === 'simulation' || Boolean(mgmt?.scenario);
    const currency = mgmt?.currency?.trim().toUpperCase() || null;

    if (!mgmt || !plan || !currency) {
      allRows.push({
        projectId: proj.id,
        projectName: proj.name,
        portfolioId: m?.portfolioId ?? null,
        programId: m?.programId ?? null,
        currency,
        simulated,
        hasManagement: Boolean(mgmt),
        hasBaseline: false,
        baselineName: null,
        evmComplete: false,
        budgetMinor: null,
        plannedCostMinor: null,
        actualMinor: null,
        commitmentsOutstandingMinor: null,
        bacMinor: null,
        pvMinor: null,
        evMinor: null,
        acMinor: null,
        svMinor: null,
        cvMinor: null,
        eacMinor: null,
        etcMinor: null,
        baselineVarianceMinor: null,
        cpi: null,
        spi: null,
        openRisks: 0,
        highRisks: 0,
        openIssues: 0,
        issueCostExposureMinor: null,
        pendingChanges: 0,
        approvedChanges: 0,
        rejectedChanges: 0,
      });
      continue;
    }

    const sched = scheduleProfessional(plan);
    const costRows = calculatePlanCosts(plan, mgmt, sched);
    const econ = projectEconomics(plan, mgmt, sched, asOfMinute, costRows);
    const evm = econ.evm;
    const evmComplete = Boolean(evm && evm.bac !== null && evm.pv !== null && evm.ev !== null && evm.ac !== null);
    const baselineVariance = evm?.bac !== null && evm?.bac !== undefined && econ.estimate !== null
      ? BigInt(econ.estimate) - BigInt(evm.bac)
      : null;

    const openRisksList = mgmt.risks.filter((r) => r.state === 'open');
    const highThreshold = mgmt.riskThresholds?.high ?? 15;
    const highRisks = openRisksList.filter((r) => r.probability * r.impact >= highThreshold).length;
    const openIssuesList = mgmt.issues.filter((i) => i.state === 'open');
    const issueCostVals = openIssuesList.map((i) => i.cost).filter((c): c is number => typeof c === 'number' && Number.isFinite(c));
    const issueExposure = issueCostVals.length ? issueCostVals.reduce((s, c) => s + BigInt(Math.round(c)), 0n) : null;

    const pendingChanges = mgmt.changes.filter((c) => c.decision === 'pending').length;
    const approvedChanges = mgmt.changes.filter((c) => c.decision === 'approved').length;
    const rejectedChanges = mgmt.changes.filter((c) => c.decision === 'rejected').length;

    allRows.push({
      projectId: proj.id,
      projectName: proj.name,
      portfolioId: m?.portfolioId ?? null,
      programId: m?.programId ?? null,
      currency,
      simulated,
      hasManagement: true,
      hasBaseline: Boolean(econ.baseline),
      baselineName: econ.baseline?.name ?? null,
      evmComplete,
      budgetMinor: econ.budget !== null ? String(econ.budget) : null,
      plannedCostMinor: econ.estimate !== null ? String(econ.estimate) : null,
      actualMinor: econ.actual !== null ? String(econ.actual) : null,
      commitmentsOutstandingMinor: econ.outstanding !== null ? String(econ.outstanding) : null,
      bacMinor: evm?.bac !== null && evm?.bac !== undefined ? String(evm.bac) : null,
      pvMinor: evm?.pv !== null && evm?.pv !== undefined ? String(evm.pv) : null,
      evMinor: evm?.ev !== null && evm?.ev !== undefined ? String(evm.ev) : null,
      acMinor: evm?.ac !== null && evm?.ac !== undefined ? String(evm.ac) : null,
      svMinor: evm?.sv !== null && evm?.sv !== undefined ? String(evm.sv) : null,
      cvMinor: evm?.cv !== null && evm?.cv !== undefined ? String(evm.cv) : null,
      eacMinor: evm?.eac !== null && evm?.eac !== undefined ? String(evm.eac) : null,
      etcMinor: evm?.etc !== null && evm?.etc !== undefined ? String(evm.etc) : null,
      baselineVarianceMinor: baselineVariance !== null ? baselineVariance.toString() : null,
      cpi: evm?.cpi ?? null,
      spi: evm?.spi ?? null,
      openRisks: openRisksList.length,
      highRisks,
      openIssues: openIssuesList.length,
      issueCostExposureMinor: issueExposure !== null ? issueExposure.toString() : null,
      pendingChanges,
      approvedChanges,
      rejectedChanges,
    });

    // Exclude simulated projects from real cashflow totals
    if (!simulated) {
      // Actual effective costs up to asOf
      const activeEntries = effectiveExecution(mgmt.execution, asOfMinute);
      for (const entry of activeEntries) {
        if (entry.kind === 'cost') {
          addCashflow(cashMap, periodKeyFromMinute(entry.at, bucket), currency, 'actual', BigInt(entry.amount));
        }
      }
      // Commitments dated up to asOf (or future commitments visible in cashflow)
      for (const comm of mgmt.commitments) {
        addCashflow(cashMap, periodKeyFromMinute(comm.at, bucket), currency, 'commitment', BigInt(comm.amount));
      }
      // Planned baseline delta per period
      if (econ.baseline) {
        for (const blEntry of econ.baseline.entries) {
          if (blEntry.budget === null || blEntry.budget === 0) continue;
          const pStart = periodKeyFromMinute(blEntry.start, bucket);
          const pEnd = periodKeyFromMinute(blEntry.end, bucket);
          if (pStart === pEnd) {
            addCashflow(cashMap, pStart, currency, 'planned', BigInt(blEntry.budget));
          } else {
            // Compute exact cumulative plannedAt increments at period boundaries
            let prev = 0n;
            let cursor = blEntry.start;
            let guard = 0;
            const increments: Array<{period: string; delta: bigint}> = [];
            while (cursor < blEntry.end && guard++ < 5200) {
              const pKey = periodKeyFromMinute(cursor, bucket);
              const nextCursor = Math.min(blEntry.end, nextPeriodBoundary(cursor, bucket));
              const cum = BigInt(plannedAt(blEntry, nextCursor) ?? 0);
              const delta = cum - prev;
              if (delta !== 0n) increments.push({ period: pKey, delta });
              prev = cum;
              cursor = nextCursor;
            }
            if (cursor === blEntry.end && prev === BigInt(blEntry.budget)) {
              for (const item of increments) addCashflow(cashMap, item.period, currency, 'planned', item.delta);
            } else {
              warnings.push('Serie temporal de ' + proj.id + ': entrada ' + blEntry.taskId + ' fuera del límite o incoherente; importe conservado en resumen, no estimado en la serie.');
            }
          }
        }
      }
    }
  }

  const realRows = allRows.filter((r) => !r.simulated);
  const simulatedProjects = allRows.filter((r) => r.simulated);
  const byCurrency = groupByCurrency(realRows);

  const byPortfolio = portfolios.map<PortfolioScopeEconomics>((pf) => {
    const pRows = realRows.filter((r) => r.portfolioId === pf.id);
    return {
      scopeKind: 'portfolio',
      scopeId: pf.id,
      scopeName: pf.name,
      portfolioId: pf.id,
      byCurrency: groupByCurrency(pRows),
      projectIds: pRows.map((r) => r.projectId),
    };
  }).filter((p) => p.projectIds.length > 0 || scopeKind === 'all');

  const unassignedRows = realRows.filter((r) => !r.portfolioId);
  if (unassignedRows.length > 0) {
    byPortfolio.push({
      scopeKind: 'unassigned',
      scopeId: '__unassigned__',
      scopeName: 'Independientes (sin cartera)',
      portfolioId: null,
      byCurrency: groupByCurrency(unassignedRows),
      projectIds: unassignedRows.map((r) => r.projectId),
    });
  }

  const byProgram = programs.map<PortfolioScopeEconomics>((pg) => {
    const subtree = programSubtree(pg.id, programs);
    const gRows = realRows.filter((r) => r.programId !== null && subtree.has(r.programId));
    return {
      scopeKind: 'program',
      scopeId: pg.id,
      scopeName: pg.name,
      portfolioId: pg.portfolioId,
      byCurrency: groupByCurrency(gRows),
      projectIds: gRows.map((r) => r.projectId),
    };
  }).filter((g) => g.projectIds.length > 0);

  const cashflow: CashflowPoint[] = [...cashMap.values()]
    .sort((a, b) => a.period.localeCompare(b.period) || a.currency.localeCompare(b.currency))
    .map((x) => ({
      period: x.period,
      currency: x.currency,
      plannedMinor: x.planned.toString(),
      actualMinor: x.actual.toString(),
      commitmentMinor: x.commitment.toString(),
    }));

  // Optional explicitly authorized FX consolidation (never invents missing pairs!)
  let converted: PortfolioConvertedSummary | null = null;
  const target = options.targetCurrency?.trim().toUpperCase() || null;
  if (target) {
    const fxRates = options.fxRates ?? [];
    const appliedRatesMap = new Map<string, PortfolioFxRate>();
    const unconverted: string[] = [];
    const convRows: Array<PortfolioProjectEconomicsRow> = [];

    const convField = (val: string | null, from: string): string | null => {
      if (val === null) return null;
      const bi = parseMinor(val);
      if (bi === null) return null;
      const res = convertMinorExact(bi, from, target, fxRates, asOfIso);
      if (!res) return null;
      if (res.rateUsed) appliedRatesMap.set(res.rateUsed.id, res.rateUsed);
      return res.amountMinor.toString();
    };

    for (const row of realRows) {
      if (!row.currency) continue;
      if (row.currency !== target && !pickFxRate(row.currency, target, fxRates, asOfIso)) {
        if (!unconverted.includes(row.currency)) unconverted.push(row.currency);
        continue;
      }
      convRows.push({
        ...row,
        currency: target,
        budgetMinor: convField(row.budgetMinor, row.currency),
        plannedCostMinor: convField(row.plannedCostMinor, row.currency),
        actualMinor: convField(row.actualMinor, row.currency),
        commitmentsOutstandingMinor: convField(row.commitmentsOutstandingMinor, row.currency),
        bacMinor: convField(row.bacMinor, row.currency),
        pvMinor: convField(row.pvMinor, row.currency),
        evMinor: convField(row.evMinor, row.currency),
        acMinor: convField(row.acMinor, row.currency),
        svMinor: convField(row.svMinor, row.currency),
        cvMinor: convField(row.cvMinor, row.currency),
        eacMinor: convField(row.eacMinor, row.currency),
        etcMinor: convField(row.etcMinor, row.currency),
        baselineVarianceMinor: convField(row.baselineVarianceMinor, row.currency),
        issueCostExposureMinor: convField(row.issueCostExposureMinor, row.currency),
      });
    }

    if (unconverted.length > 0) {
      warnings.push(`Sin tipo de cambio autorizado vigente a ${normalizeDateKey(asOfIso)} hacia ${target} para: ${unconverted.join(', ')}. Esas divisas se excluyen del consolidado convertido.`);
    }
    converted = {
      targetCurrency: target,
      asOfDate: normalizeDateKey(asOfIso),
      summary: summarizeRowsForCurrency(target, convRows),
      appliedRates: [...appliedRatesMap.values()],
      unconvertedCurrencies: unconverted.sort(),
      complete: unconverted.length === 0 && realRows.every((row) => row.currency !== null),
    };
  }

  if (simulatedProjects.length > 0) {
    warnings.push(`${simulatedProjects.length} proyecto(s) en modo simulación excluidos de los agregados reales.`);
  }
  const incompleteCurrency = realRows.filter((r) => !r.currency).length;
  if (incompleteCurrency) warnings.push(incompleteCurrency + ' proyecto(s) carecen de moneda: se muestran en detalle, no se suman.');
  for (const c of byCurrency) {
    const rows = realRows.filter((r) => r.currency === c.currency);
    if (rows.some((r) => r.budgetMinor === null || r.plannedCostMinor === null || r.actualMinor === null)) {
      warnings.push(c.currency + ': totales monetarios parciales cuando faltan datos; no equivalen a importes cero.');
    }
  }
  const incompleteEvm = realRows.filter((r) => r.hasManagement && !r.evmComplete).length;
  if (incompleteEvm > 0) {
    warnings.push(`${incompleteEvm} proyecto(s) sin línea base o EVM completo; CPI/SPI agregados solo incluyen proyectos con datos EVM completos.`);
  }

  return {
    asOfIso,
    asOfMinute,
    bucket,
    scope: { kind: scopeKind, id: scopeId },
    projects: realRows,
    simulatedProjects,
    byCurrency,
    byPortfolio,
    byProgram,
    cashflow,
    converted,
    riskTotals: {
      openRisks: realRows.reduce((s, r) => s + r.openRisks, 0),
      highRisks: realRows.reduce((s, r) => s + r.highRisks, 0),
      openIssues: realRows.reduce((s, r) => s + r.openIssues, 0),
      pendingChanges: realRows.reduce((s, r) => s + r.pendingChanges, 0),
      approvedChanges: realRows.reduce((s, r) => s + r.approvedChanges, 0),
      rejectedChanges: realRows.reduce((s, r) => s + r.rejectedChanges, 0),
    },
    warnings,
  };
}

// ---------------------------------------------------------------------------
// CHR-206-E: Formula-safe CSV & pure-data multi-sheet XLSX exporters
// ---------------------------------------------------------------------------

function minorToDecimalText(minor: string | null, currency: string | null): string {
  if (minor === null || !currency) return '';
  const digits = currencyMinorDigits(currency);
  const neg = minor.startsWith('-');
  const abs = neg ? minor.slice(1) : minor;
  if (digits === 0) return `${neg ? '-' : ''}${abs}`;
  const padded = abs.padStart(digits + 1, '0');
  return `${neg ? '-' : ''}${padded.slice(0, -digits)}.${padded.slice(-digits)}`;
}

type ExportCell = string | number | null;
const summaryColumns = ['Divisa','Proyectos','EVM completos','Presupuesto','Planificado','Real','Compromisos pendientes','BAC','PV','EV','AC EVM','CV','SV','EAC','ETC','Variación base','CPI','SPI','Riesgos abiertos','Riesgos altos','Incidencias','Exposición incidencias','Cambios pendientes','Cambios aprobados','Cambios rechazados'];
function summaryCells(c: PortfolioCurrencySummary): ExportCell[] {
  return [c.currency,c.projectCount,c.evmCoveredProjects,
    ...[c.budgetMinor,c.plannedCostMinor,c.actualMinor,c.commitmentsOutstandingMinor,c.bacMinor,c.pvMinor,c.evMinor,c.acMinor,c.cvMinor,c.svMinor,c.eacMinor,c.etcMinor,c.baselineVarianceMinor].map((x) => minorToDecimalText(x,c.currency)),
    c.cpi,c.spi,c.openRisks,c.highRisks,c.openIssues,minorToDecimalText(c.issueCostExposureMinor,c.currency),c.pendingChanges,c.approvedChanges,c.rejectedChanges];
}
function exportSections(report: PortfolioEconomicsReport, fxRates: readonly PortfolioFxRate[]) {
  const sections: Array<{ name: string; rows: ExportCell[][] }> = [
    {name:'Metadatos', rows:[
      ['Corte','Ámbito','ID','Intervalo temporal UTC','Conversión completa'],
      [report.asOfIso,report.scope.kind,report.scope.id,report.bucket,report.converted ? (report.converted.complete ? 'Sí' : 'No') : 'No solicitada'],
      ['Advertencias'], ...report.warnings.map((w): ExportCell[] => [w]),
    ]},
    {name:'Resumen_Divisa', rows:[summaryColumns,...report.byCurrency.map(summaryCells)]},
    {name:'Carteras', rows:[['ID','Cartera',...summaryColumns],...report.byPortfolio.flatMap((s) => s.byCurrency.map((c)=>[s.scopeId,s.scopeName,...summaryCells(c)]))]},
    {name:'Programas', rows:[['ID','Programa','Cartera',...summaryColumns],...report.byProgram.flatMap((s) => s.byCurrency.map((c)=>[s.scopeId,s.scopeName,s.portfolioId,...summaryCells(c)]))]},
    {name:'Proyectos', rows:[
      ['ID','Proyecto','Cartera','Programa','Simulado (excluido)','Divisa','Línea base','EVM completo','Presupuesto','Planificado','Real','Compromisos pendientes','BAC','PV','EV','AC EVM','CV','SV','EAC','ETC','CPI','SPI','Riesgos','Incidencias','Cambios pendientes'],
      ...[...report.projects,...report.simulatedProjects].map((p): ExportCell[] => [p.projectId,p.projectName,p.portfolioId,p.programId,p.simulated?'Sí':'No',p.currency,p.baselineName,p.evmComplete?'Sí':'No',
        ...[p.budgetMinor,p.plannedCostMinor,p.actualMinor,p.commitmentsOutstandingMinor,p.bacMinor,p.pvMinor,p.evMinor,p.acMinor,p.cvMinor,p.svMinor,p.eacMinor,p.etcMinor].map((x) => minorToDecimalText(x,p.currency)),p.cpi,p.spi,p.openRisks,p.openIssues,p.pendingChanges]),
    ]},
    {name:'Flujo_Temporal', rows:[['Periodo UTC','Divisa','Planificado','Real hasta corte','Compromisos emitidos (incl. futuros)'],
      ...report.cashflow.map((p): ExportCell[]=>[p.period,p.currency,...[p.plannedMinor,p.actualMinor,p.commitmentMinor].map((x)=>minorToDecimalText(x,p.currency))])]},
    {name:'Tipos_Cambio', rows:[['ID','De','A','Numerador','Denominador','Vigente desde','Fuente','Declarado por','Utilizado'],
      ...fxRates.map((f): ExportCell[]=>[f.id,f.fromCurrency,f.toCurrency,f.rateNumerator,f.rateDenominator,f.effectiveAt,f.source,f.authorizedBy,report.converted?.appliedRates.some((r)=>r.id===f.id)?'Sí':'No'])]},
  ];
  if (report.converted) sections.push({name:'Conversion_FX', rows:[
    ['Estado','Divisas no convertidas',...summaryColumns],
    [report.converted.complete?'Completa':'Parcial',report.converted.unconvertedCurrencies.join(', '),...summaryCells(report.converted.summary)],
  ]});
  return sections;
}

export function exportPortfolioEconomicsCsv(
  report: PortfolioEconomicsReport,
  fxRates: readonly PortfolioFxRate[] = [],
  separator: ';' | ',' = ';',
): string {
  const rows = exportSections(report,fxRates).flatMap((section) => section.rows.map((row) => [section.name,...row]));
  return '\uFEFF' + rows.map((r) => r.map((v) => formatSafeCsvCell(v, separator)).join(separator)).join('\r\n');
}

function xmlEsc(text: string): string {
  return text
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function colLetters(colIdx: number): string {
  let n = colIdx + 1;
  let out = '';
  while (n > 0) {
    const r = (n - 1) % 26;
    out = String.fromCharCode(65 + r) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function buildWorksheetXml(rows: Array<Array<string | number | null | undefined>>): string {
  const body = rows.map((row, rIdx) => {
    const cells = row.map((val, cIdx) => {
      if (val === null || val === undefined || val === '') return '';
      const ref = `${colLetters(cIdx)}${rIdx + 1}`;
      if (typeof val === 'number' && Number.isFinite(val)) {
        return `<c r="${ref}"><v>${val}</v></c>`;
      }
      const s = String(val);
      return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xmlEsc(s)}</t></is></c>`;
    }).join('');
    return `<row r="${rIdx + 1}">${cells}</row>`;
  }).join('');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${body}</sheetData></worksheet>`;
}

/** Pure-data multi-sheet XLSX export (no formulas, no macros, zero external Excel deps). */
export function exportPortfolioEconomicsXlsx(
  report: PortfolioEconomicsReport,
  fxRates: readonly PortfolioFxRate[] = [],
): Uint8Array {
  const sheets = exportSections(report, fxRates);

  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
      `<Default Extension="xml" ContentType="application/xml"/>` +
      `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
      sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('') +
      `</Types>`,
    ),
    '_rels/.rels': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    ),
    'xl/workbook.xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>` +
      sheets.map((s, i) => `<sheet name="${xmlEsc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('') +
      `</sheets></workbook>`,
    ),
    'xl/_rels/workbook.xml.rels': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('') +
      `</Relationships>`,
    ),
  };
  sheets.forEach((s, i) => {
    files[`xl/worksheets/sheet${i + 1}.xml`] = strToU8(buildWorksheetXml(s.rows));
  });
  return zipSync(files, { level: 6 });
}
