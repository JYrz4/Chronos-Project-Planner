// CHR-206-C: Shared resource pools, permanent shared-resource identities, explicit
// local-to-shared links, and data-authority contracts.
//
// Data authority policy (single source of truth):
// - POOL / SHARED RESOURCE owns: name, code, kind, calendarId, capacityPct, availability,
//   rate, rateTable, costPerUnit, currency, unit, category, RBS groupId, owner, skills,
//   active flag, notes, status and revision.
// - LOCAL PROJECT owns: the local resource identity (id used by assignments and history),
//   assignment amount/contour/ignoreCalendar, and an optional cosmetic localLabel/notes.
// - Local projects NEVER override shared calendar, capacity, availability or rates.
//   The local resource's own calendar/capacity are ignored for shared demand while linked.
// - Shared capacity is counted ONCE per shared resource across every linked project.
import type { MinuteCalendar, MinuteResource, ResourceType } from './professional-types.js';
import { MAX_INSTANT, MIN_INSTANT, MINUTES_PER_DAY } from './professional-types.js';

export const VALID_LINK_STATUSES = new Set(['valid', 'suspended', 'stale', 'broken'] as const);
export type ResourceLinkStatus = 'valid' | 'suspended' | 'stale' | 'broken';

export const VALID_SHARED_STATUSES = new Set(['active', 'suspended', 'archived'] as const);
export type SharedResourceStatus = 'active' | 'suspended' | 'archived';

export const VALID_RATE_BASES = new Set(['hour', 'day', 'unit'] as const);
export type SharedRateBasis = 'hour' | 'day' | 'unit';

export interface SharedRateBand {
  /** Half-open UTC epoch minute interval. */
  start: number;
  end: number;
  rate: number;
}

export interface ResourcePoolRecord {
  id: string;
  portfolioId: string;
  name: string;
  description: string;
  /** IANA zone of the pool clock. */
  timeZone: string;
  /** Main calendar of the pool (used by shared resources whose calendarId is null). */
  calendarId: string;
  /** Main calendar plus any resource-specific calendars. */
  calendars: MinuteCalendar[];
  archived: boolean;
  createdAt: string;
  updatedAt: string;
  revision: number;
}

export interface SharedResourceRecord {
  id: string;
  poolId: string;
  name: string;
  code: string;
  kind: ResourceType;
  /** Null means the pool main calendar; otherwise must reference a pool calendar. */
  calendarId: string | null;
  /** Renewable resources: percentage 0..10000 (null only for material). */
  capacityPct: number | null;
  /** Default rate (minor-agnostic numeric rate per unit). Null when unknown. */
  rate: number | null;
  rateTable: SharedRateBand[];
  costPerUnit: number | null;
  currency: string | null;
  unit: string;
  availability: Array<{ start: number; end: number; capacityPct: number }>;
  groupId: string | null;
  category: string;
  owner: string;
  skills: string[];
  active: boolean;
  notes: string;
  status: SharedResourceStatus;
  origin: 'created' | 'promoted' | 'imported';
  originRef: string | null;
  createdAt: string;
  updatedAt: string;
  revision: number;
}

export interface PoolResourceGroupRecord {
  id: string;
  poolId: string;
  parentId: string | null;
  name: string;
  code: string;
  category: string;
  order: number;
  notes: string;
}

export interface ResourceLinkRecord {
  id: string;
  projectId: string;
  /** Project lineage captured at link time; mismatch => stale (never silently redirected). */
  projectLineage: string | null;
  localResourceId: string;
  poolId: string;
  sharedResourceId: string;
  status: ResourceLinkStatus;
  statusReason: string | null;
  /** Cosmetic local label override (never overrides shared name/capacity). */
  localLabel: string | null;
  notes: string;
  createdAt: string;
  updatedAt: string;
  revision: number;
}

export interface ResourcePoolTree {
  generatedAt: string;
  pools: ResourcePoolRecord[];
  resources: SharedResourceRecord[];
  groups: PoolResourceGroupRecord[];
  links: ResourceLinkRecord[];
  poolsRevision: number;
  resourceLinksRevision: number;
}

/** Converts a shared resource into the MinuteResource shape consumed by SparseResourceProfile/CalendarIndex. */
export function sharedResourceAsMinuteResource(resource: SharedResourceRecord): MinuteResource {
  return {
    id: resource.id,
    name: resource.name,
    kind: resource.kind,
    calendarId: resource.calendarId,
    capacityPct: resource.capacityPct,
    rate: resource.rate,
    unit: resource.unit,
    availability: resource.availability,
    code: resource.code,
    groupId: resource.groupId,
    category: resource.category,
    active: resource.active && resource.status === 'active',
    owner: resource.owner,
    skills: resource.skills,
    notes: resource.notes,
    costPerUnit: resource.costPerUnit,
    scope: 'shared-candidate',
  };
}

/** Pseudo RBS group tree row for pool resources (group has no fictitious capacity). */
export interface PoolRbsNode {
  kind: 'group' | 'resource';
  id: string;
  parentId: string | null;
  depth: number;
  name: string;
  resourceCount: number;
}

/** Builds an acyclic pool RBS tree; groups are organisational containers only. */
export function flattenPoolRbs(
  groups: readonly PoolResourceGroupRecord[],
  resources: readonly SharedResourceRecord[],
): PoolRbsNode[] {
  const byId = new Map(groups.map((g) => [g.id, g]));
  const children = new Map<string | null, PoolResourceGroupRecord[]>();
  for (const g of groups) {
    const parent = g.parentId && byId.has(g.parentId) ? g.parentId : null;
    const list = children.get(parent) ?? [];
    list.push(g);
    children.set(parent, list);
  }
  for (const list of children.values()) list.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  const out: PoolRbsNode[] = [];
  const countCache = new Map<string | null, number>();
  const countResources = (groupId: string | null): number => {
    const cached = countCache.get(groupId);
    if (cached !== undefined) return cached;
    const direct = resources.filter((r) => (r.groupId && byId.has(r.groupId) ? r.groupId : null) === groupId).length;
    let total = direct;
    for (const child of children.get(groupId) ?? []) total += countResources(child.id);
    countCache.set(groupId, total);
    return total;
  };
  const visited = new Set<string>();
  const walk = (parentId: string | null, depth: number) => {
    for (const g of children.get(parentId) ?? []) {
      if (visited.has(g.id)) continue; // defensive: cycles rejected on write
      visited.add(g.id);
      out.push({ kind: 'group', id: g.id, parentId, depth, name: g.name, resourceCount: countResources(g.id) });
      walk(g.id, depth + 1);
    }
  };
  walk(null, 0);
  for (const g of groups) {
    if (!visited.has(g.id)) out.push({ kind: 'group', id: g.id, parentId: null, depth: 0, name: g.name, resourceCount: 0 });
  }
  const directResources = (groupId: string | null) =>
    resources
      .filter((r) => (r.groupId && byId.has(r.groupId) ? r.groupId : null) === groupId)
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  // Insert each resource immediately after its group (or at root end).
  const withResources: PoolRbsNode[] = [];
  const emitted = new Set<string>();
  const emitGroup = (parentId: string | null) => {
    for (const g of out.filter((n) => n.kind === 'group' && n.parentId === parentId)) {
      if (emitted.has(g.id)) continue;
      emitted.add(g.id);
      withResources.push(g);
      for (const r of directResources(g.id)) {
        withResources.push({ kind: 'resource', id: r.id, parentId: g.id, depth: g.depth + 1, name: r.name, resourceCount: 0 });
      }
      emitGroup(g.id);
    }
  };
  emitGroup(null);
  for (const r of directResources(null)) {
    withResources.push({ kind: 'resource', id: r.id, parentId: null, depth: 0, name: r.name, resourceCount: 0 });
  }
  // Resources grouped under unknown/duplicate groups are still shown at root level.
  for (const r of resources) {
    if (!withResources.some((n) => n.kind === 'resource' && n.id === r.id)) {
      withResources.push({ kind: 'resource', id: r.id, parentId: null, depth: 0, name: r.name, resourceCount: 0 });
    }
  }
  return withResources;
}

/** True if moving `groupId` under `candidateParentId` would create a cycle. */
export function wouldCreatePoolGroupCycle(
  groups: readonly PoolResourceGroupRecord[],
  groupId: string,
  candidateParentId: string | null,
): boolean {
  if (candidateParentId === null) return false;
  const byId = new Map(groups.map((g) => [g.id, g]));
  let cursor: string | null = candidateParentId;
  const seen = new Set<string>();
  while (cursor !== null) {
    if (cursor === groupId) return true;
    if (seen.has(cursor)) return true;
    seen.add(cursor);
    cursor = byId.get(cursor)?.parentId ?? null;
  }
  return false;
}

export function collectDescendantPoolGroupIds(groups: readonly PoolResourceGroupRecord[], rootId: string): Set<string> {
  const children = new Map<string, string[]>();
  for (const g of groups) {
    if (!g.parentId) continue;
    const arr = children.get(g.parentId) ?? [];
    arr.push(g.id);
    children.set(g.parentId, arr);
  }
  const out = new Set<string>();
  const stack = [rootId];
  while (stack.length) {
    const id = stack.pop()!;
    if (out.has(id)) continue;
    out.add(id);
    for (const c of children.get(id) ?? []) stack.push(c);
  }
  return out;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const IANA_RE = /^[A-Za-z_]+(?:\/[A-Za-z0-9_+\-]+)*$/;

export function isValidTimeZone(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.length > 80 || !IANA_RE.test(value)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value }).format(0);
    return true;
  } catch {
    return false;
  }
}

/** Structural validation for a pool/project minute calendar (same shape as working-minutes calendars). */
export function validateMinuteCalendar(calendar: unknown): string | null {
  if (!calendar || typeof calendar !== 'object') return 'Calendario no válido.';
  const c = calendar as Partial<MinuteCalendar>;
  if (typeof c.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(c.id)) return 'Identificador de calendario no válido.';
  if (typeof c.name !== 'string' || !c.name.trim() || c.name.length > 120) return 'Nombre de calendario no válido.';
  if (!Array.isArray(c.week) || c.week.length !== 7) return 'La semana del calendario debe tener 7 días.';
  const checkShifts = (shifts: unknown): boolean => {
    if (!Array.isArray(shifts) || shifts.length > 24) return false;
    let prevEnd = -1;
    for (const s of shifts) {
      if (!s || typeof s !== 'object') return false;
      const start = (s as { start?: unknown }).start;
      const end = (s as { end?: unknown }).end;
      if (typeof start !== 'number' || typeof end !== 'number' || !Number.isInteger(start) || !Number.isInteger(end)) return false;
      if (start < 0 || end > MINUTES_PER_DAY * 2 || start >= end || start < prevEnd) return false;
      prevEnd = end;
    }
    return true;
  };
  for (const day of c.week) if (!checkShifts(day)) return 'Turnos semanales del calendario no válidos.';
  if (!Array.isArray(c.exceptions)) return 'Excepciones de calendario no válidas.';
  const seenDates = new Set<string>();
  for (const ex of c.exceptions) {
    if (!ex || typeof ex !== 'object') return 'Excepción de calendario no válida.';
    const e = ex as { date?: unknown; shifts?: unknown; label?: unknown };
    if (typeof e.date !== 'string' || !DATE_RE.test(e.date) || seenDates.has(e.date)) return 'Fecha de excepción no válida o duplicada.';
    seenDates.add(e.date);
    if (!checkShifts(e.shifts)) return `Turnos de excepción no válidos (${e.date}).`;
    if (typeof e.label !== 'string' || e.label.length > 120) return 'Etiqueta de excepción no válida.';
  }
  return null;
}

function isValidRate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1e9;
}

export function validateSharedResourceFields(input: {
  kind: ResourceType;
  calendarId: string | null;
  capacityPct: number | null;
  rate: number | null;
  costPerUnit: number | null;
  rateTable: SharedRateBand[];
  availability: Array<{ start: number; end: number; capacityPct: number }>;
  unit: string;
  status: SharedResourceStatus;
}): string | null {
  const isMaterial = input.kind === 'material';
  if (!input.unit.trim() || input.unit.length > 30) return 'La unidad del recurso es obligatoria (máx. 30 caracteres).';
  if (isMaterial) {
    if (input.calendarId !== null) return 'Un recurso material no puede tener calendario.';
    if (input.capacityPct !== null) return 'Un recurso material no puede tener capacidad porcentual.';
    if (input.availability.length > 0) return 'Un recurso material no puede tener disponibilidad por intervalos.';
    if (input.rateTable.length > 0) return 'Un recurso material no admite tarifas temporales por intervalo.';
  } else {
    if (input.capacityPct === null || !Number.isFinite(input.capacityPct) || input.capacityPct < 0 || input.capacityPct > 10_000) {
      return 'La capacidad debe estar entre 0 y 10000 %.';
    }
  }
  if (input.rate !== null && !isValidRate(input.rate)) return 'Tarifa no válida.';
  if (input.costPerUnit !== null && !isValidRate(input.costPerUnit)) return 'Coste unitario no válido.';
  if (!VALID_SHARED_STATUSES.has(input.status)) return 'Estado de recurso compartido no válido.';
  if (!Array.isArray(input.availability) || input.availability.length > 5000) return 'Disponibilidad no válida.';
  let prevEnd = MIN_INSTANT;
  for (const w of input.availability) {
    if (!Number.isInteger(w.start) || !Number.isInteger(w.end) || w.start < prevEnd || w.end <= w.start) {
      return 'Los intervalos de disponibilidad deben ser enteros, ordenados, contiguos no solapados y con inicio < fin.';
    }
    if (w.start < MIN_INSTANT || w.end > MAX_INSTANT) return 'Disponibilidad fuera del horizonte permitido.';
    if (!Number.isFinite(w.capacityPct) || w.capacityPct < 0 || w.capacityPct > 10_000) return 'Capacidad de disponibilidad fuera de rango.';
    prevEnd = w.end;
  }
  let prevRateEnd = MIN_INSTANT;
  for (const band of input.rateTable) {
    if (!Number.isInteger(band.start) || !Number.isInteger(band.end) || band.end <= band.start || band.start < prevRateEnd) {
      return 'Las tarifas temporales deben ser intervalos ordenados sin solape con inicio < fin.';
    }
    if (!isValidRate(band.rate)) return 'Tarifa temporal no válida.';
    prevRateEnd = band.end;
  }
  return null;
}
