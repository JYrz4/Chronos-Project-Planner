// CHR-206-A: Pure validation helpers for portfolios, programs, memberships, and cycle detection.
import type {
  EconomicStatus,
  OperationalStatus,
  PlanningStatus,
  ProgramRecord,
} from './portfolio-types.js';

export const PORTFOLIO_SCHEMA_VERSION = 4;

export const VALID_EXTERNAL_DEP_TYPES = new Set(['FS', 'SS', 'FF', 'SF']);
export const VALID_EXTERNAL_LAG_BASES = new Set(['working', 'elapsed']);
export const VALID_EXTERNAL_LAG_CALENDARS = new Set(['source', 'target']);
export const VALID_EXTERNAL_DEP_STATUSES = new Set(['valid', 'suspended', 'stale', 'broken']);
export const MAX_EXTERNAL_LAG_MINUTES = 3660 * 1440; // ~10 years

export function isValidExternalLagMinutes(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && Math.abs(value) <= MAX_EXTERNAL_LAG_MINUTES;
}

export const VALID_OPERATIONAL_STATUSES = new Set<OperationalStatus>(['active', 'on-hold', 'completed', 'archived']);
export const VALID_PLANNING_STATUSES = new Set<PlanningStatus>(['draft', 'planned', 'in-progress', 'needs-review', 'done']);
export const VALID_ECONOMIC_STATUSES = new Set<EconomicStatus>(['unknown', 'on-budget', 'at-risk', 'over-budget']);

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?$/;
const CURRENCY_RE = /^[A-Z]{3}$/;

export function isValidEntityId(id: unknown): id is string {
  return typeof id === 'string' && ID_RE.test(id);
}

export function isValidIsoDateOrNull(value: unknown): value is string | null {
  if (value === null || value === undefined || value === '') return true;
  return typeof value === 'string' && ISO_DATE_RE.test(value);
}

export function isValidPriority(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 1000;
}

export function isValidCurrencyOrNull(value: unknown): value is string | null {
  if (value === null || value === undefined || value === '') return true;
  return typeof value === 'string' && CURRENCY_RE.test(value.trim().toUpperCase());
}

export function sanitizeTags(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim().slice(0, 40);
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= 24) break;
  }
  return out;
}

/**
 * Checks whether setting `programId`'s parent to `candidateParentId` would introduce
 * a self-link, a cross-portfolio parent reference, or a cycle in the program hierarchy.
 */
export function wouldCreateProgramCycle(
  programs: readonly Pick<ProgramRecord, 'id' | 'portfolioId' | 'parentProgramId'>[],
  programId: string,
  portfolioId: string,
  candidateParentId: string | null,
): { valid: true } | { valid: false; reason: string } {
  if (candidateParentId === null) return { valid: true };
  if (candidateParentId === programId) {
    return { valid: false, reason: 'Un programa no puede ser su propio padre.' };
  }
  const byId = new Map(programs.map((p) => [p.id, p]));
  let current: string | null = candidateParentId;
  const visited = new Set<string>();
  while (current !== null) {
    if (current === programId) {
      return { valid: false, reason: 'La reubicación crearía un ciclo en la jerarquía de programas.' };
    }
    if (visited.has(current)) {
      return { valid: false, reason: 'Se detectó un ciclo preexistente en la jerarquía de programas.' };
    }
    visited.add(current);
    const node = byId.get(current);
    if (!node) {
      return { valid: false, reason: `El programa padre '${current}' no existe.` };
    }
    if (node.portfolioId !== portfolioId) {
      return { valid: false, reason: 'Un programa no puede depender de un programa de otra cartera.' };
    }
    current = node.parentProgramId;
  }
  return { valid: true };
}

export function collectDescendantProgramIds(
  programs: readonly Pick<ProgramRecord, 'id' | 'parentProgramId'>[],
  rootProgramId: string,
): Set<string> {
  const children = new Map<string, string[]>();
  for (const p of programs) {
    if (!p.parentProgramId) continue;
    const arr = children.get(p.parentProgramId) ?? [];
    arr.push(p.id);
    children.set(p.parentProgramId, arr);
  }
  const result = new Set<string>();
  const stack = [rootProgramId];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (result.has(id)) continue;
    result.add(id);
    for (const childId of children.get(id) ?? []) stack.push(childId);
  }
  return result;
}
