// CHR-206-A: Additive, versioned SQLite persistence for Portfolios, Programs, Memberships,
// organizational history, lightweight summaries, native exports, and atomic multi-project transactions.
import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { observations } from '../engine/management-economics.js';
import {
  buildMultiProjectProposal,
  detectGlobalCycle,
  scheduleMultiProject,
  type MultiProjectInputProject,
  type MultiProjectScheduleOptions,
} from '../engine/portfolio-scheduler.js';
import {
  collectDescendantProgramIds,
  isValidCurrencyOrNull,
  isValidEntityId,
  isValidExternalLagMinutes,
  isValidIsoDateOrNull,
  isValidPriority,
  PORTFOLIO_SCHEMA_VERSION,
  sanitizeTags,
  VALID_ECONOMIC_STATUSES,
  VALID_EXTERNAL_DEP_STATUSES,
  VALID_EXTERNAL_DEP_TYPES,
  VALID_EXTERNAL_LAG_BASES,
  VALID_EXTERNAL_LAG_CALENDARS,
  VALID_OPERATIONAL_STATUSES,
  VALID_PLANNING_STATUSES,
  wouldCreateProgramCycle,
} from '../engine/portfolio-validation.js';
import type {
  CoordinatedTransactionRequest,
  CoordinatedTransactionResult,
  CoordinatedUndoResult,
  EconomicStatus,
  ExternalDependencyRecord,
  ExternalDependencyStatus,
  ExternalDependencyType,
  ExternalLagBasis,
  ExternalLagCalendar,
  MultiProjectProposal,
  MultiProjectScheduleResult,
  OperationalStatus,
  PlanningStatus,
  PortfolioExportPackage,
  PortfolioHistoryEntry,
  PortfolioMembershipRecord,
  PortfolioProjectSummary,
  PortfolioRecord,
  PortfolioTreeSnapshot,
  ProgramRecord,
} from '../engine/portfolio-types.js';
import {
  flattenPoolRbs,
  isValidTimeZone,
  validateMinuteCalendar,
  validateSharedResourceFields,
  VALID_LINK_STATUSES,
  wouldCreatePoolGroupCycle,
  type PoolResourceGroupRecord,
  type PoolRbsNode,
  type ResourceLinkRecord,
  type ResourceLinkStatus,
  type ResourcePoolRecord,
  type ResourcePoolTree,
  type SharedRateBand,
  type SharedResourceRecord,
  type SharedResourceStatus,
} from '../engine/pool-types.js';
import {
  computeSharedPoolAnalytics,
  type SharedPoolAnalyticsResult,
} from '../engine/pool-capacity.js';
import {
  analyticsLinksFor,
  buildAnalyticsProjects,
  buildEffectiveProjects,
} from '../engine/pool-projection.js';
import {
  levelGlobalSharedResources,
  type GlobalLevelingInput,
  type GlobalLevelingPolicy,
  type GlobalLevelingResult,
  type ProjectPriorityContext,
} from '../engine/pool-leveling.js';
import { verifyGlobalLeveling } from '../engine/pool-verifier.js';
import { ProjectClock } from '../engine/professional-calendar.js';
import { engineForPlan, RESOURCE_TYPES, type Interval, type MinuteCalendar, type MinuteResource, type ResourceType } from '../engine/professional-types.js';
import type { ChronosProject } from '../engine/types.js';
import { validateProjectPayload } from '../engine/validation.js';
import { canonical } from './db.js';
import type { LevelingRevisionSnapshot } from './leveling-jobs.js';

export type PortfolioResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; error: string; code?: string };

const STRUCTURE_REV_KEY = 'portfolio_structure_revision';
const EXT_LINKS_REV_KEY = 'external_links_revision';
const POOLS_REV_KEY = 'resource_pools_revision';
const RESOURCE_LINKS_REV_KEY = 'resource_links_revision';
const SCHEMA_VERSION_KEY = 'schema_version';

function mapPool(row: Record<string, unknown>): ResourcePoolRecord {
  let calendars: MinuteCalendar[] = [];
  try { calendars = JSON.parse(String(row.calendars_json ?? '[]')) as MinuteCalendar[]; } catch { calendars = []; }
  return {
    id: String(row.id),
    portfolioId: String(row.portfolio_id),
    name: String(row.name),
    description: String(row.description ?? ''),
    timeZone: String(row.time_zone),
    calendarId: String(row.calendar_id),
    calendars,
    archived: Number(row.archived ?? 0) === 1,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    revision: Number(row.revision ?? 1),
  };
}

function parseJsonArray<T>(raw: unknown): T[] {
  try {
    const parsed = JSON.parse(String(raw ?? '[]'));
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function mapSharedResource(row: Record<string, unknown>): SharedResourceRecord {
  return {
    id: String(row.id),
    poolId: String(row.pool_id),
    name: String(row.name),
    code: String(row.code ?? ''),
    kind: String(row.kind) as ResourceType,
    calendarId: row.calendar_id ? String(row.calendar_id) : null,
    capacityPct: row.capacity_pct === null || row.capacity_pct === undefined ? null : Number(row.capacity_pct),
    rate: row.rate === null || row.rate === undefined ? null : Number(row.rate),
    rateTable: parseJsonArray<SharedRateBand>(row.rate_table_json),
    costPerUnit: row.cost_per_unit === null || row.cost_per_unit === undefined ? null : Number(row.cost_per_unit),
    currency: row.currency ? String(row.currency) : null,
    unit: String(row.unit ?? ''),
    availability: parseJsonArray<{ start: number; end: number; capacityPct: number }>(row.availability_json),
    groupId: row.group_id ? String(row.group_id) : null,
    category: String(row.category ?? ''),
    owner: String(row.owner ?? ''),
    skills: parseJsonArray<string>(row.skills_json),
    active: Number(row.active ?? 1) === 1,
    notes: String(row.notes ?? ''),
    status: String(row.status ?? 'active') as SharedResourceStatus,
    origin: (String(row.origin ?? 'created') as SharedResourceRecord['origin']),
    originRef: row.origin_ref ? String(row.origin_ref) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    revision: Number(row.revision ?? 1),
  };
}

function mapPoolGroup(row: Record<string, unknown>): PoolResourceGroupRecord {
  return {
    id: String(row.id),
    poolId: String(row.pool_id),
    parentId: row.parent_id ? String(row.parent_id) : null,
    name: String(row.name),
    code: String(row.code ?? ''),
    category: String(row.category ?? ''),
    order: Number(row.sort_order ?? 0),
    notes: String(row.notes ?? ''),
  };
}

function mapResourceLink(row: Record<string, unknown>): ResourceLinkRecord {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    projectLineage: row.project_lineage ? String(row.project_lineage) : null,
    localResourceId: String(row.local_resource_id),
    poolId: String(row.pool_id),
    sharedResourceId: String(row.shared_resource_id),
    status: String(row.status) as ResourceLinkStatus,
    statusReason: row.status_reason ? String(row.status_reason) : null,
    localLabel: row.local_label ? String(row.local_label) : null,
    notes: String(row.notes ?? ''),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    revision: Number(row.revision ?? 1),
  };
}

function defaultPoolCalendar(): MinuteCalendar {
  return {
    id: 'standard',
    name: 'Jornada partida',
    week: Array.from({ length: 7 }, (_, day) => day >= 1 && day <= 5
      ? [{ start: 480, end: 720 }, { start: 780, end: 1020 }]
      : []),
    exceptions: [],
  };
}

function mapExternalDep(row: Record<string, unknown>): ExternalDependencyRecord {
  return {
    id: String(row.id),
    sourceProjectId: String(row.source_project_id),
    sourceProjectLineage: row.source_project_lineage ? String(row.source_project_lineage) : null,
    sourceTaskId: String(row.source_task_id),
    targetProjectId: String(row.target_project_id),
    targetProjectLineage: row.target_project_lineage ? String(row.target_project_lineage) : null,
    targetTaskId: String(row.target_task_id),
    type: String(row.type) as ExternalDependencyType,
    lagMinutes: Number(row.lag_minutes ?? 0),
    lagBasis: String(row.lag_basis) as ExternalLagBasis,
    lagCalendar: String(row.lag_calendar) as ExternalLagCalendar,
    status: String(row.status) as ExternalDependencyStatus,
    statusReason: row.status_reason ? String(row.status_reason) : null,
    notes: String(row.notes ?? ''),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    revision: Number(row.revision ?? 1),
  };
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function nowIso(): string {
  return new Date().toISOString();
}

function parseTagsJson(raw: unknown): string[] {
  try {
    return sanitizeTags(JSON.parse(String(raw ?? '[]')));
  } catch {
    return [];
  }
}

function mapPortfolio(row: Record<string, unknown>): PortfolioRecord {
  return {
    id: String(row.id),
    name: String(row.name),
    description: String(row.description ?? ''),
    owner: String(row.owner ?? ''),
    priority: Number(row.priority ?? 0),
    levelingPriority: Number(row.leveling_priority ?? 0),
    operationalStatus: (row.operational_status as OperationalStatus) ?? 'active',
    archived: Number(row.archived ?? 0) === 1,
    sortOrder: Number(row.sort_order ?? 0),
    tags: parseTagsJson(row.tags_json),
    deadline: row.deadline ? String(row.deadline) : null,
    currency: row.currency ? String(row.currency) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    revision: Number(row.revision ?? 1),
  };
}

function mapProgram(row: Record<string, unknown>): ProgramRecord {
  return {
    id: String(row.id),
    portfolioId: String(row.portfolio_id),
    parentProgramId: row.parent_program_id ? String(row.parent_program_id) : null,
    name: String(row.name),
    description: String(row.description ?? ''),
    owner: String(row.owner ?? ''),
    priority: Number(row.priority ?? 0),
    levelingPriority: Number(row.leveling_priority ?? 0),
    operationalStatus: (row.operational_status as OperationalStatus) ?? 'active',
    archived: Number(row.archived ?? 0) === 1,
    sortOrder: Number(row.sort_order ?? 0),
    tags: parseTagsJson(row.tags_json),
    deadline: row.deadline ? String(row.deadline) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    revision: Number(row.revision ?? 1),
  };
}

function mapMembership(row: Record<string, unknown>): PortfolioMembershipRecord {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    projectLineage: row.project_lineage ? String(row.project_lineage) : null,
    portfolioId: String(row.portfolio_id),
    programId: row.program_id ? String(row.program_id) : null,
    sortOrder: Number(row.sort_order ?? 0),
    organizationalPriority: Number(row.organizational_priority ?? 0),
    levelingPriority: Number(row.leveling_priority ?? 0),
    operationalStatus: row.operational_status ? (String(row.operational_status) as OperationalStatus) : null,
    planningStatus: (row.planning_status as PlanningStatus) ?? 'planned',
    economicStatus: (row.economic_status as EconomicStatus) ?? 'unknown',
    deadline: row.deadline ? String(row.deadline) : null,
    notes: String(row.notes ?? ''),
    linkedAt: String(row.linked_at),
    updatedAt: String(row.updated_at),
  };
}

interface ProjectUndoSnapshot {
  id: string;
  status: string;
  name: string;
  updatedAt: string;
  payloadJson: string;
  expectedAfterRevision: number;
  lineage: string;
}

interface PoolUndoSnapshot {
  before: ResourcePoolRecord;
  expectedAfterRevision: number;
}

interface SharedUndoSnapshot {
  before: SharedResourceRecord;
  expectedAfterRevision: number;
}

interface CoordinatedUndoSnapshotSet {
  version: 2;
  projects: ProjectUndoSnapshot[];
  pools: PoolUndoSnapshot[];
  sharedResources: SharedUndoSnapshot[];
}

export class PortfolioStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly transaction: <T>(action: () => T) => T,
  ) {}

  /** Idempotent additive migration. Rejects incompatible future schema versions cleanly. */
  public ensureSchema(): void {
    this.transaction(() => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS schema_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
      `);
      const existingVer = this.db.prepare('SELECT value FROM schema_meta WHERE key = ?').get(SCHEMA_VERSION_KEY) as { value: string } | undefined;
      if (existingVer) {
        const parsed = Number(existingVer.value);
        if (!Number.isInteger(parsed) || parsed < 1) {
          throw new Error(`Versión de esquema SQLite no válida: '${existingVer.value}'.`);
        }
        if (parsed > PORTFOLIO_SCHEMA_VERSION) {
          throw new Error(
            `Esta base de datos requiere una versión más reciente de Chronos (esquema v${parsed} > soportado v${PORTFOLIO_SCHEMA_VERSION}).`,
          );
        }
      }

      this.db.exec(`
        CREATE TABLE IF NOT EXISTS portfolios (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          owner TEXT NOT NULL DEFAULT '',
          priority INTEGER NOT NULL DEFAULT 100,
          leveling_priority INTEGER NOT NULL DEFAULT 100,
          operational_status TEXT NOT NULL DEFAULT 'active',
          archived INTEGER NOT NULL DEFAULT 0,
          sort_order INTEGER NOT NULL DEFAULT 0,
          tags_json TEXT NOT NULL DEFAULT '[]',
          deadline TEXT,
          currency TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          revision INTEGER NOT NULL DEFAULT 1
        );

        CREATE TABLE IF NOT EXISTS programs (
          id TEXT PRIMARY KEY,
          portfolio_id TEXT NOT NULL REFERENCES portfolios(id) ON DELETE RESTRICT,
          parent_program_id TEXT REFERENCES programs(id) ON DELETE RESTRICT,
          name TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          owner TEXT NOT NULL DEFAULT '',
          priority INTEGER NOT NULL DEFAULT 100,
          leveling_priority INTEGER NOT NULL DEFAULT 100,
          operational_status TEXT NOT NULL DEFAULT 'active',
          archived INTEGER NOT NULL DEFAULT 0,
          sort_order INTEGER NOT NULL DEFAULT 0,
          tags_json TEXT NOT NULL DEFAULT '[]',
          deadline TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          revision INTEGER NOT NULL DEFAULT 1
        );

        CREATE TABLE IF NOT EXISTS portfolio_memberships (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL UNIQUE REFERENCES projects(id) ON DELETE CASCADE,
          project_lineage TEXT,
          portfolio_id TEXT NOT NULL REFERENCES portfolios(id) ON DELETE RESTRICT,
          program_id TEXT REFERENCES programs(id) ON DELETE RESTRICT,
          sort_order INTEGER NOT NULL DEFAULT 0,
          organizational_priority INTEGER NOT NULL DEFAULT 100,
          leveling_priority INTEGER NOT NULL DEFAULT 100,
          operational_status TEXT,
          planning_status TEXT NOT NULL DEFAULT 'planned',
          economic_status TEXT NOT NULL DEFAULT 'unknown',
          deadline TEXT,
          notes TEXT NOT NULL DEFAULT '',
          linked_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS coordinated_operations (
          operation_id TEXT PRIMARY KEY,
          request_hash TEXT NOT NULL,
          label TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL,
          status TEXT NOT NULL,
          result_json TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS portfolio_history (
          id TEXT PRIMARY KEY,
          at TEXT NOT NULL,
          action TEXT NOT NULL,
          entity_kind TEXT NOT NULL,
          entity_id TEXT NOT NULL,
          summary TEXT NOT NULL,
          before_json TEXT,
          after_json TEXT,
          reversible INTEGER NOT NULL DEFAULT 1
        );

        CREATE INDEX IF NOT EXISTS idx_programs_portfolio ON programs(portfolio_id, sort_order);
        CREATE INDEX IF NOT EXISTS idx_programs_parent ON programs(parent_program_id);
        CREATE INDEX IF NOT EXISTS idx_memberships_portfolio ON portfolio_memberships(portfolio_id, sort_order);
        CREATE INDEX IF NOT EXISTS idx_memberships_program ON portfolio_memberships(program_id, sort_order);
        CREATE INDEX IF NOT EXISTS idx_portfolio_history_at ON portfolio_history(at DESC);

        -- CHR-206-B (schema_version = 3): Persistent active cross-project dependencies
        CREATE TABLE IF NOT EXISTS external_dependencies (
          id TEXT PRIMARY KEY,
          source_project_id TEXT NOT NULL,
          source_project_lineage TEXT,
          source_task_id TEXT NOT NULL,
          target_project_id TEXT NOT NULL,
          target_project_lineage TEXT,
          target_task_id TEXT NOT NULL,
          type TEXT NOT NULL CHECK (type IN ('FS','SS','FF','SF')),
          lag_minutes INTEGER NOT NULL DEFAULT 0,
          lag_basis TEXT NOT NULL CHECK (lag_basis IN ('working','elapsed')),
          lag_calendar TEXT NOT NULL CHECK (lag_calendar IN ('source','target')),
          status TEXT NOT NULL CHECK (status IN ('valid','suspended','stale','broken')),
          status_reason TEXT,
          notes TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          revision INTEGER NOT NULL DEFAULT 1,
          UNIQUE(source_project_id, source_task_id, target_project_id, target_task_id, type)
        );

        CREATE INDEX IF NOT EXISTS idx_ext_deps_source ON external_dependencies(source_project_id, source_task_id);
        CREATE INDEX IF NOT EXISTS idx_ext_deps_target ON external_dependencies(target_project_id, target_task_id);
        CREATE INDEX IF NOT EXISTS idx_ext_deps_status ON external_dependencies(status);

        -- CHR-206-B: Reversible snapshots for coordinated multi-project apply/undo
        CREATE TABLE IF NOT EXISTS coordinated_undo_log (
          operation_id TEXT PRIMARY KEY,
          label TEXT NOT NULL DEFAULT '',
          committed_at TEXT NOT NULL,
          snapshots_json TEXT NOT NULL,
          undone_at TEXT
        );

        -- CHR-206-C (schema_version = 4): Shared resource pools, permanent shared resource
        -- identities, pool RBS groups and explicit local-to-shared links.
        CREATE TABLE IF NOT EXISTS resource_pools (
          id TEXT PRIMARY KEY,
          portfolio_id TEXT NOT NULL REFERENCES portfolios(id) ON DELETE RESTRICT,
          name TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          time_zone TEXT NOT NULL,
          calendar_id TEXT NOT NULL,
          calendars_json TEXT NOT NULL,
          archived INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          revision INTEGER NOT NULL DEFAULT 1
        );

        CREATE TABLE IF NOT EXISTS pool_resource_groups (
          id TEXT PRIMARY KEY,
          pool_id TEXT NOT NULL REFERENCES resource_pools(id) ON DELETE CASCADE,
          parent_id TEXT REFERENCES pool_resource_groups(id) ON DELETE RESTRICT,
          name TEXT NOT NULL,
          code TEXT NOT NULL DEFAULT '',
          category TEXT NOT NULL DEFAULT '',
          sort_order INTEGER NOT NULL DEFAULT 0,
          notes TEXT NOT NULL DEFAULT ''
        );

        CREATE TABLE IF NOT EXISTS pool_resources (
          id TEXT PRIMARY KEY,
          pool_id TEXT NOT NULL REFERENCES resource_pools(id) ON DELETE CASCADE,
          name TEXT NOT NULL,
          code TEXT NOT NULL DEFAULT '',
          kind TEXT NOT NULL CHECK (kind IN ('person','equipment','facility','material','service')),
          calendar_id TEXT,
          capacity_pct REAL,
          rate REAL,
          rate_table_json TEXT NOT NULL DEFAULT '[]',
          cost_per_unit REAL,
          currency TEXT,
          unit TEXT NOT NULL,
          availability_json TEXT NOT NULL DEFAULT '[]',
          group_id TEXT REFERENCES pool_resource_groups(id) ON DELETE SET NULL,
          category TEXT NOT NULL DEFAULT '',
          owner TEXT NOT NULL DEFAULT '',
          skills_json TEXT NOT NULL DEFAULT '[]',
          active INTEGER NOT NULL DEFAULT 1,
          notes TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','archived')),
          origin TEXT NOT NULL DEFAULT 'created' CHECK (origin IN ('created','promoted','imported')),
          origin_ref TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          revision INTEGER NOT NULL DEFAULT 1
        );

        CREATE TABLE IF NOT EXISTS resource_links (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          project_lineage TEXT,
          local_resource_id TEXT NOT NULL,
          pool_id TEXT NOT NULL REFERENCES resource_pools(id) ON DELETE RESTRICT,
          shared_resource_id TEXT NOT NULL REFERENCES pool_resources(id) ON DELETE RESTRICT,
          status TEXT NOT NULL DEFAULT 'valid' CHECK (status IN ('valid','suspended','stale','broken')),
          status_reason TEXT,
          local_label TEXT,
          notes TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          revision INTEGER NOT NULL DEFAULT 1,
          UNIQUE(project_id, local_resource_id),
          UNIQUE(project_id, shared_resource_id)
        );

        CREATE INDEX IF NOT EXISTS idx_pools_portfolio ON resource_pools(portfolio_id, name);
        CREATE INDEX IF NOT EXISTS idx_pool_groups_pool ON pool_resource_groups(pool_id, sort_order);
        CREATE INDEX IF NOT EXISTS idx_pool_resources_pool ON pool_resources(pool_id, name);
        CREATE INDEX IF NOT EXISTS idx_pool_resources_group ON pool_resources(group_id);
        CREATE INDEX IF NOT EXISTS idx_resource_links_project ON resource_links(project_id);
        CREATE INDEX IF NOT EXISTS idx_resource_links_shared ON resource_links(shared_resource_id);
        CREATE INDEX IF NOT EXISTS idx_resource_links_pool ON resource_links(pool_id);
        CREATE INDEX IF NOT EXISTS idx_resource_links_status ON resource_links(status);
      `);

      this.db.prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)')
        .run(SCHEMA_VERSION_KEY, String(PORTFOLIO_SCHEMA_VERSION));
      this.db.prepare('INSERT OR IGNORE INTO schema_meta (key, value) VALUES (?, ?)')
        .run(STRUCTURE_REV_KEY, '1');
      this.db.prepare('INSERT OR IGNORE INTO schema_meta (key, value) VALUES (?, ?)')
        .run(EXT_LINKS_REV_KEY, '1');
      this.db.prepare('INSERT OR IGNORE INTO schema_meta (key, value) VALUES (?, ?)')
        .run(POOLS_REV_KEY, '1');
      this.db.prepare('INSERT OR IGNORE INTO schema_meta (key, value) VALUES (?, ?)')
        .run(RESOURCE_LINKS_REV_KEY, '1');
    });
  }

  public getSchemaVersion(): number {
    const row = this.db.prepare('SELECT value FROM schema_meta WHERE key = ?').get(SCHEMA_VERSION_KEY) as { value: string } | undefined;
    return row ? Number(row.value) : 1;
  }

  public getStructureRevision(): number {
    const row = this.db.prepare('SELECT value FROM schema_meta WHERE key = ?').get(STRUCTURE_REV_KEY) as { value: string } | undefined;
    return row ? Number(row.value) : 1;
  }

  public getExternalLinksRevision(): number {
    const row = this.db.prepare('SELECT value FROM schema_meta WHERE key = ?').get(EXT_LINKS_REV_KEY) as { value: string } | undefined;
    return row ? Number(row.value) : 1;
  }

  private bumpStructureRevision(): number {
    const next = this.getStructureRevision() + 1;
    this.db.prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)').run(STRUCTURE_REV_KEY, String(next));
    return next;
  }

  private bumpExternalLinksRevision(): number {
    const next = this.getExternalLinksRevision() + 1;
    this.db.prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)').run(EXT_LINKS_REV_KEY, String(next));
    return next;
  }

  public getPoolsRevision(): number {
    const row = this.db.prepare('SELECT value FROM schema_meta WHERE key = ?').get(POOLS_REV_KEY) as { value: string } | undefined;
    return row ? Number(row.value) : 1;
  }

  public getResourceLinksRevision(): number {
    const row = this.db.prepare('SELECT value FROM schema_meta WHERE key = ?').get(RESOURCE_LINKS_REV_KEY) as { value: string } | undefined;
    return row ? Number(row.value) : 1;
  }

  private bumpPoolsRevision(): number {
    const next = this.getPoolsRevision() + 1;
    this.db.prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)').run(POOLS_REV_KEY, String(next));
    return next;
  }

  private bumpResourceLinksRevision(): number {
    const next = this.getResourceLinksRevision() + 1;
    this.db.prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)').run(RESOURCE_LINKS_REV_KEY, String(next));
    return next;
  }

  private recordHistory(
    action: string,
    entityKind: PortfolioHistoryEntry['entityKind'],
    entityId: string,
    summary: string,
    before: unknown,
    after: unknown,
    reversible = true,
  ): void {
    this.db.prepare(
      `INSERT INTO portfolio_history (id, at, action, entity_kind, entity_id, summary, before_json, after_json, reversible)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      `ph-${randomUUID()}`,
      nowIso(),
      action,
      entityKind,
      entityId,
      summary.slice(0, 240),
      before === null || before === undefined ? null : JSON.stringify(before),
      after === null || after === undefined ? null : JSON.stringify(after),
      reversible ? 1 : 0,
    );
  }

  public listHistory(limit = 30): PortfolioHistoryEntry[] {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = this.db.prepare(
      'SELECT id, at, action, entity_kind, entity_id, summary, reversible FROM portfolio_history ORDER BY rowid DESC LIMIT ?',
    ).all(safeLimit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      at: String(r.at),
      action: String(r.action),
      entityKind: r.entity_kind as PortfolioHistoryEntry['entityKind'],
      entityId: String(r.entity_id),
      summary: String(r.summary),
      reversible: Number(r.reversible) === 1,
    }));
  }

  /** Reverts the most recent reversible organizational history entry atomically. */
  public undoLastOrganizationalChange(): PortfolioResult<{ undone: PortfolioHistoryEntry; structureRevision: number }> {
    return this.transaction(() => {
      const row = this.db.prepare(
        'SELECT * FROM portfolio_history WHERE reversible = 1 ORDER BY rowid DESC LIMIT 1',
      ).get() as Record<string, unknown> | undefined;
      if (!row) return { ok: false, status: 404, error: 'No hay cambios organizativos recientes para deshacer.' };
      const kind = String(row.entity_kind);
      const before = row.before_json ? JSON.parse(String(row.before_json)) : null;
      const entityId = String(row.entity_id);

      if (kind === 'portfolio') {
        if (!before) {
          const hasPrograms = this.db.prepare('SELECT 1 FROM programs WHERE portfolio_id = ? LIMIT 1').get(entityId);
          const hasMembers = this.db.prepare('SELECT 1 FROM portfolio_memberships WHERE portfolio_id = ? LIMIT 1').get(entityId);
          if (hasPrograms || hasMembers) {
            return { ok: false, status: 409, error: 'No se puede deshacer la creación porque la cartera ya contiene programas o proyectos.' };
          }
          this.db.prepare('DELETE FROM portfolios WHERE id = ?').run(entityId);
        } else {
          const p = before as PortfolioRecord;
          this.db.prepare(
            `INSERT INTO portfolios (id, name, description, owner, priority, leveling_priority, operational_status, archived, sort_order, tags_json, deadline, currency, created_at, updated_at, revision)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               name = excluded.name, description = excluded.description, owner = excluded.owner,
               priority = excluded.priority, leveling_priority = excluded.leveling_priority,
               operational_status = excluded.operational_status, archived = excluded.archived,
               sort_order = excluded.sort_order, tags_json = excluded.tags_json, deadline = excluded.deadline,
               currency = excluded.currency, updated_at = excluded.updated_at, revision = excluded.revision`,
          ).run(
            p.id, p.name, p.description, p.owner, p.priority, p.levelingPriority, p.operationalStatus,
            p.archived ? 1 : 0, p.sortOrder, JSON.stringify(p.tags), p.deadline, p.currency, p.createdAt, nowIso(), p.revision + 1,
          );
        }
      } else if (kind === 'program') {
        if (!before) {
          const hasChildren = this.db.prepare('SELECT 1 FROM programs WHERE parent_program_id = ? LIMIT 1').get(entityId);
          const hasMembers = this.db.prepare('SELECT 1 FROM portfolio_memberships WHERE program_id = ? LIMIT 1').get(entityId);
          if (hasChildren || hasMembers) {
            return { ok: false, status: 409, error: 'No se puede deshacer la creación porque el programa ya contiene subprogramas o proyectos.' };
          }
          this.db.prepare('DELETE FROM programs WHERE id = ?').run(entityId);
        } else {
          const g = before as ProgramRecord;
          this.db.prepare(
            `INSERT INTO programs (id, portfolio_id, parent_program_id, name, description, owner, priority, leveling_priority, operational_status, archived, sort_order, tags_json, deadline, created_at, updated_at, revision)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               portfolio_id = excluded.portfolio_id, parent_program_id = excluded.parent_program_id,
               name = excluded.name, description = excluded.description, owner = excluded.owner,
               priority = excluded.priority, leveling_priority = excluded.leveling_priority,
               operational_status = excluded.operational_status, archived = excluded.archived,
               sort_order = excluded.sort_order, tags_json = excluded.tags_json, deadline = excluded.deadline,
               updated_at = excluded.updated_at, revision = excluded.revision`,
          ).run(
            g.id, g.portfolioId, g.parentProgramId, g.name, g.description, g.owner, g.priority, g.levelingPriority,
            g.operationalStatus, g.archived ? 1 : 0, g.sortOrder, JSON.stringify(g.tags), g.deadline, g.createdAt, nowIso(), g.revision + 1,
          );
        }
      } else if (kind === 'membership') {
        if (!before) {
          this.db.prepare('DELETE FROM portfolio_memberships WHERE project_id = ? OR id = ?').run(entityId, entityId);
        } else {
          const m = before as PortfolioMembershipRecord;
          const projectExists = this.db.prepare('SELECT 1 FROM projects WHERE id = ?').get(m.projectId);
          const portExists = this.db.prepare('SELECT 1 FROM portfolios WHERE id = ?').get(m.portfolioId);
          if (!projectExists || !portExists) {
            return { ok: false, status: 409, error: 'No se puede restaurar la vinculación porque falta el proyecto o la cartera de destino.' };
          }
          this.db.prepare(
            `INSERT OR REPLACE INTO portfolio_memberships (id, project_id, project_lineage, portfolio_id, program_id, sort_order, organizational_priority, leveling_priority, operational_status, planning_status, economic_status, deadline, notes, linked_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            m.id, m.projectId, m.projectLineage, m.portfolioId, m.programId, m.sortOrder, m.organizationalPriority,
            m.levelingPriority, m.operationalStatus, m.planningStatus, m.economicStatus, m.deadline, m.notes, m.linkedAt, nowIso(),
          );
        }
      } else {
        return { ok: false, status: 409, error: 'Esta entrada de historial requiere reversión explícita.' };
      }

      this.db.prepare('DELETE FROM portfolio_history WHERE id = ?').run(String(row.id));
      const structureRevision = this.bumpStructureRevision();
      return {
        ok: true,
        data: {
          undone: {
            id: String(row.id),
            at: String(row.at),
            action: String(row.action),
            entityKind: kind as PortfolioHistoryEntry['entityKind'],
            entityId,
            summary: String(row.summary),
            reversible: true,
          },
          structureRevision,
        },
      };
    });
  }

  public getTree(): PortfolioTreeSnapshot {
    const portfolios = (this.db.prepare('SELECT * FROM portfolios ORDER BY sort_order ASC, name COLLATE NOCASE ASC').all() as Array<Record<string, unknown>>).map(mapPortfolio);
    const programs = (this.db.prepare('SELECT * FROM programs ORDER BY sort_order ASC, name COLLATE NOCASE ASC').all() as Array<Record<string, unknown>>).map(mapProgram);
    const memberships = (this.db.prepare('SELECT * FROM portfolio_memberships ORDER BY sort_order ASC, linked_at ASC').all() as Array<Record<string, unknown>>).map(mapMembership);
    const totalRow = this.db.prepare('SELECT COUNT(*) as c FROM projects').get() as { c: number };
    const totalProjects = Number(totalRow.c ?? 0);
    const memberProjectIds = new Set(memberships.map((m) => m.projectId));
    const independentCount = Math.max(0, totalProjects - memberProjectIds.size);
    return {
      schemaVersion: this.getSchemaVersion(),
      structureRevision: this.getStructureRevision(),
      externalLinksRevision: this.getExternalLinksRevision(),
      generatedAt: nowIso(),
      portfolios,
      programs,
      memberships,
      independentCount,
      totalProjects,
    };
  }

  /** Lightweight summaries derived directly from stored project rows without scheduling all projects. */
  public getSummaries(): { structureRevision: number; generatedAt: string; summaries: PortfolioProjectSummary[] } {
    const memberships = (this.db.prepare('SELECT * FROM portfolio_memberships').all() as Array<Record<string, unknown>>).map(mapMembership);
    const membershipByProject = new Map(memberships.map((m) => [m.projectId, m]));
    const rows = this.db.prepare(
      'SELECT id, status, name, updated_at, revision, lineage, payload_json FROM projects ORDER BY updated_at DESC',
    ).all() as Array<Record<string, unknown>>;

    const summaries: PortfolioProjectSummary[] = rows.map((row) => {
      const id = String(row.id);
      const lineage = row.lineage ? String(row.lineage) : null;
      const revision = Number(row.revision ?? 1);
      const membership = membershipByProject.get(id) ?? null;
      const lineageMismatch = Boolean(membership && membership.projectLineage && lineage && membership.projectLineage !== lineage);

      let parsed: ChronosProject | null = null;
      try {
        parsed = JSON.parse(String(row.payload_json)) as ChronosProject;
      } catch {
        parsed = null;
      }
      const plan = parsed?.professionalPlan;
      const mgmt = parsed?.management;
      let startDate: string | null = parsed?.startDate ?? null;
      let endDate: string | null = null;
      let taskCount = parsed?.tasks?.length ?? 0;
      let milestoneCount = parsed?.tasks?.filter((t) => t.isMilestone).length ?? 0;
      let hasScheduleConflicts = false;

      if (plan) {
        taskCount = plan.tasks.length;
        milestoneCount = plan.tasks.filter((t) => t.duration === 0 && !plan.tasks.some((c) => c.parentId === t.id)).length;
        const clock = new ProjectClock(plan.timeZone);
        startDate = clock.localText(plan.start).slice(0, 10);
        if (plan.backward?.finishBy != null) {
          endDate = clock.localText(plan.backward.finishBy).slice(0, 10);
        } else if (mgmt?.forecast?.entries?.length) {
          const maxEnd = Math.max(...mgmt.forecast.entries.map((e) => e.end));
          endDate = clock.localText(maxEnd).slice(0, 10);
        } else {
          const activeBl = mgmt?.baselines.find((b) => b.id === mgmt.activeBaselineId);
          if (activeBl?.entries?.length) {
            const maxEnd = Math.max(...activeBl.entries.map((e) => e.end));
            endDate = clock.localText(maxEnd).slice(0, 10);
          }
        }
        hasScheduleConflicts = Boolean(
          plan.backward?.finishBy != null &&
          mgmt?.forecast?.finish != null &&
          mgmt.forecast.finish > plan.backward.finishBy,
        );
      } else if (parsed?.tasks?.length) {
        const ends = parsed.tasks
          .map((t) => (t as { finishDate?: string | null; endDate?: string | null }).finishDate ?? (t as { endDate?: string | null }).endDate ?? null)
          .filter((d): d is string => Boolean(d));
        if (ends.length) {
          endDate = ends.sort().at(-1) ?? null;
        } else if (startDate && /^\d{4}-\d{2}-\d{2}$/.test(startDate)) {
          const totalDays = parsed.tasks.reduce((acc, t) => {
            const d = Number((t as { mostLikely?: number; durationDays?: number; optimistic?: number }).durationDays ?? (t as { mostLikely?: number }).mostLikely ?? 0);
            return acc + (Number.isFinite(d) && d > 0 ? d : 0);
          }, 0);
          const spanDays = Math.max(1, Math.min(3650, Math.ceil(totalDays)));
          const baseMs = Date.parse(`${startDate}T00:00:00Z`);
          if (Number.isFinite(baseMs)) {
            endDate = new Date(baseMs + spanDays * 86_400_000).toISOString().slice(0, 10);
          }
        }
      }

      let actualMinor: string | null = null;
      if (mgmt) {
        const obs = observations(mgmt.execution, mgmt.statusAt);
        let sum: bigint | null = null;
        for (const entry of obs.values()) {
          if (entry.actual !== null) {
            sum = (sum ?? 0n) + BigInt(Math.round(entry.actual));
          }
        }
        actualMinor = sum !== null ? sum.toString() : null;
      }

      const openIssuesCount = mgmt
        ? mgmt.issues.filter((issue) => issue.state === 'open' && issue.at <= mgmt.statusAt).length
        : 0;

      const rawStatus = String(row.status);
      const status: OperationalStatus = VALID_OPERATIONAL_STATUSES.has(rawStatus as OperationalStatus)
        ? (rawStatus as OperationalStatus)
        : 'active';

      return {
        projectId: id,
        lineage,
        revision,
        name: String(row.name),
        code: String(parsed?.code ?? ''),
        status,
        category: String(parsed?.category ?? 'general'),
        updatedAt: String(row.updated_at),
        engine: plan?.engine ?? 'legacy-days',
        taskCount,
        milestoneCount,
        openIssuesCount,
        hasScheduleConflicts,
        startDate,
        endDate,
        targetDeadline: membership?.deadline ?? (mgmt?.portfolio.deadline != null && plan ? new ProjectClock(plan.timeZone).localText(mgmt.portfolio.deadline).slice(0, 10) : null),
        currency: mgmt?.currency ?? null,
        actualMinor,
        lineageMismatch,
        membership,
      };
    });

    return {
      structureRevision: this.getStructureRevision(),
      generatedAt: nowIso(),
      summaries,
    };
  }

  public createPortfolio(input: Record<string, unknown>): PortfolioResult<{ portfolio: PortfolioRecord; structureRevision: number }> {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name || name.length > 160) return { ok: false, status: 400, error: 'El nombre de la cartera es obligatorio (máx. 160 caracteres).' };
    const id = input.id !== undefined ? String(input.id) : `pf-${randomUUID().slice(0, 12)}`;
    if (!isValidEntityId(id)) return { ok: false, status: 400, error: 'Identificador de cartera no válido.' };
    const priority = input.priority !== undefined ? input.priority : 100;
    const levelingPriority = input.levelingPriority !== undefined ? input.levelingPriority : priority;
    if (!isValidPriority(priority) || !isValidPriority(levelingPriority)) {
      return { ok: false, status: 400, error: 'Las prioridades deben ser enteros entre 0 y 1000.' };
    }
    const status = (input.operationalStatus ?? 'active') as OperationalStatus;
    if (!VALID_OPERATIONAL_STATUSES.has(status)) return { ok: false, status: 400, error: 'Estado operativo no válido.' };
    if (!isValidIsoDateOrNull(input.deadline)) return { ok: false, status: 400, error: 'Fecha objetivo no válida.' };
    if (!isValidCurrencyOrNull(input.currency)) return { ok: false, status: 400, error: 'Código de moneda ISO 4217 no válido.' };

    return this.transaction(() => {
      if (this.db.prepare('SELECT 1 FROM portfolios WHERE id = ?').get(id)) {
        return { ok: false, status: 409, error: 'Ya existe una cartera con ese identificador.' };
      }
      const maxOrderRow = this.db.prepare('SELECT COALESCE(MAX(sort_order), -1) as m FROM portfolios').get() as { m: number };
      const sortOrder = typeof input.sortOrder === 'number' && Number.isInteger(input.sortOrder) ? input.sortOrder : Number(maxOrderRow.m) + 1;
      const now = nowIso();
      const rec: PortfolioRecord = {
        id,
        name,
        description: typeof input.description === 'string' ? input.description.slice(0, 1000) : '',
        owner: typeof input.owner === 'string' ? input.owner.trim().slice(0, 120) : '',
        priority,
        levelingPriority,
        operationalStatus: status,
        archived: input.archived === true || status === 'archived',
        sortOrder,
        tags: sanitizeTags(input.tags),
        deadline: typeof input.deadline === 'string' && input.deadline.trim() ? input.deadline.trim() : null,
        currency: typeof input.currency === 'string' && input.currency.trim() ? input.currency.trim().toUpperCase() : null,
        createdAt: now,
        updatedAt: now,
        revision: 1,
      };
      this.db.prepare(
        `INSERT INTO portfolios (id, name, description, owner, priority, leveling_priority, operational_status, archived, sort_order, tags_json, deadline, currency, created_at, updated_at, revision)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        rec.id, rec.name, rec.description, rec.owner, rec.priority, rec.levelingPriority,
        rec.operationalStatus, rec.archived ? 1 : 0, rec.sortOrder, JSON.stringify(rec.tags),
        rec.deadline, rec.currency, rec.createdAt, rec.updatedAt, rec.revision,
      );
      this.recordHistory('create-portfolio', 'portfolio', rec.id, `Cartera creada: ${rec.name}`, null, rec, true);
      const structureRevision = this.bumpStructureRevision();
      return { ok: true, data: { portfolio: rec, structureRevision } };
    });
  }

  public updatePortfolio(id: string, input: Record<string, unknown>): PortfolioResult<{ portfolio: PortfolioRecord; structureRevision: number }> {
    return this.transaction(() => {
      const row = this.db.prepare('SELECT * FROM portfolios WHERE id = ?').get(id) as Record<string, unknown> | undefined;
      if (!row) return { ok: false, status: 404, error: 'Cartera no encontrada.' };
      const before = mapPortfolio(row);
      if (input.expectedRevision !== undefined && Number(input.expectedRevision) !== before.revision) {
        return { ok: false, status: 409, code: 'STALE_REVISION', error: 'La cartera fue modificada por otra operación.' };
      }
      const name = input.name !== undefined ? String(input.name).trim() : before.name;
      if (!name || name.length > 160) return { ok: false, status: 400, error: 'Nombre de cartera no válido.' };
      const priority = input.priority !== undefined ? input.priority : before.priority;
      const levelingPriority = input.levelingPriority !== undefined ? input.levelingPriority : before.levelingPriority;
      if (!isValidPriority(priority) || !isValidPriority(levelingPriority)) {
        return { ok: false, status: 400, error: 'Prioridades fuera de rango (0..1000).' };
      }
      const status = (input.operationalStatus !== undefined ? input.operationalStatus : before.operationalStatus) as OperationalStatus;
      if (!VALID_OPERATIONAL_STATUSES.has(status)) return { ok: false, status: 400, error: 'Estado operativo no válido.' };
      if (!isValidIsoDateOrNull(input.deadline !== undefined ? input.deadline : before.deadline)) {
        return { ok: false, status: 400, error: 'Fecha objetivo no válida.' };
      }
      if (!isValidCurrencyOrNull(input.currency !== undefined ? input.currency : before.currency)) {
        return { ok: false, status: 400, error: 'Moneda no válida.' };
      }
      const after: PortfolioRecord = {
        ...before,
        name,
        description: input.description !== undefined ? String(input.description).slice(0, 1000) : before.description,
        owner: input.owner !== undefined ? String(input.owner).trim().slice(0, 120) : before.owner,
        priority,
        levelingPriority,
        operationalStatus: status,
        archived: input.archived !== undefined ? input.archived === true : before.archived,
        sortOrder: input.sortOrder !== undefined && Number.isInteger(input.sortOrder) ? Number(input.sortOrder) : before.sortOrder,
        tags: input.tags !== undefined ? sanitizeTags(input.tags) : before.tags,
        deadline: input.deadline !== undefined ? (typeof input.deadline === 'string' && input.deadline.trim() ? input.deadline.trim() : null) : before.deadline,
        currency: input.currency !== undefined ? (typeof input.currency === 'string' && input.currency.trim() ? input.currency.trim().toUpperCase() : null) : before.currency,
        updatedAt: nowIso(),
        revision: before.revision + 1,
      };
      this.db.prepare(
        `UPDATE portfolios SET name=?, description=?, owner=?, priority=?, leveling_priority=?, operational_status=?, archived=?, sort_order=?, tags_json=?, deadline=?, currency=?, updated_at=?, revision=? WHERE id=?`,
      ).run(
        after.name, after.description, after.owner, after.priority, after.levelingPriority,
        after.operationalStatus, after.archived ? 1 : 0, after.sortOrder, JSON.stringify(after.tags),
        after.deadline, after.currency, after.updatedAt, after.revision, after.id,
      );
      this.recordHistory('update-portfolio', 'portfolio', after.id, `Cartera actualizada: ${after.name}`, before, after, true);
      const structureRevision = this.bumpStructureRevision();
      return { ok: true, data: { portfolio: after, structureRevision } };
    });
  }

  /** Deleting a portfolio NEVER deletes its projects — memberships are safely unlinked. */
  public deletePortfolio(id: string, confirm: boolean): PortfolioResult<{ deletedId: string; unlinkedProjects: number; deletedPrograms: number; structureRevision: number }> {
    if (!confirm) return { ok: false, status: 400, error: 'Eliminar una cartera requiere confirmación explícita.' };
    return this.transaction(() => {
      const row = this.db.prepare('SELECT * FROM portfolios WHERE id = ?').get(id) as Record<string, unknown> | undefined;
      if (!row) return { ok: false, status: 404, error: 'Cartera no encontrada.' };
      const before = mapPortfolio(row);
      // CHR-206-C: pools belong to the portfolio; never cascade-delete shared resources or links.
      const poolCount = Number((this.db.prepare('SELECT COUNT(*) AS n FROM resource_pools WHERE portfolio_id = ?').get(id) as { n: number }).n);
      if (poolCount > 0) {
        return {
          ok: false, status: 409, code: 'PORTFOLIO_HAS_POOLS',
          error: `No se puede eliminar la cartera: contiene ${poolCount} pool(s) de recursos compartidos. Elimine o vacíe los pools primero para proteger las referencias entre proyectos.`,
        };
      }
      const unlinked = this.db.prepare('DELETE FROM portfolio_memberships WHERE portfolio_id = ?').run(id);
      this.db.prepare('UPDATE programs SET parent_program_id = NULL WHERE portfolio_id = ?').run(id);
      const delProgs = this.db.prepare('DELETE FROM programs WHERE portfolio_id = ?').run(id);
      this.db.prepare('DELETE FROM portfolios WHERE id = ?').run(id);
      this.recordHistory('delete-portfolio', 'portfolio', id, `Cartera eliminada: ${before.name} (proyectos conservados)`, before, null, false);
      const structureRevision = this.bumpStructureRevision();
      return {
        ok: true,
        data: {
          deletedId: id,
          unlinkedProjects: Number(unlinked.changes ?? 0),
          deletedPrograms: Number(delProgs.changes ?? 0),
          structureRevision,
        },
      };
    });
  }

  public createProgram(input: Record<string, unknown>): PortfolioResult<{ program: ProgramRecord; structureRevision: number }> {
    const portfolioId = String(input.portfolioId ?? '');
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name || name.length > 160) return { ok: false, status: 400, error: 'El nombre del programa es obligatorio.' };
    const id = input.id !== undefined ? String(input.id) : `pg-${randomUUID().slice(0, 12)}`;
    if (!isValidEntityId(id)) return { ok: false, status: 400, error: 'Identificador de programa no válido.' };
    const parentProgramId = input.parentProgramId ? String(input.parentProgramId) : null;
    const priority = input.priority !== undefined ? input.priority : 100;
    const levelingPriority = input.levelingPriority !== undefined ? input.levelingPriority : priority;
    if (!isValidPriority(priority) || !isValidPriority(levelingPriority)) {
      return { ok: false, status: 400, error: 'Prioridades fuera de rango (0..1000).' };
    }
    const status = (input.operationalStatus ?? 'active') as OperationalStatus;
    if (!VALID_OPERATIONAL_STATUSES.has(status)) return { ok: false, status: 400, error: 'Estado operativo no válido.' };
    if (!isValidIsoDateOrNull(input.deadline)) return { ok: false, status: 400, error: 'Fecha objetivo no válida.' };

    return this.transaction(() => {
      if (!this.db.prepare('SELECT 1 FROM portfolios WHERE id = ?').get(portfolioId)) {
        return { ok: false, status: 404, error: 'La cartera de destino no existe.' };
      }
      if (this.db.prepare('SELECT 1 FROM programs WHERE id = ?').get(id)) {
        return { ok: false, status: 409, error: 'Ya existe un programa con ese identificador.' };
      }
      const existingPrograms = (this.db.prepare('SELECT id, portfolio_id, parent_program_id FROM programs').all() as Array<Record<string, unknown>>).map((r) => ({
        id: String(r.id),
        portfolioId: String(r.portfolio_id),
        parentProgramId: r.parent_program_id ? String(r.parent_program_id) : null,
      }));
      const cycleCheck = wouldCreateProgramCycle(existingPrograms, id, portfolioId, parentProgramId);
      if (!cycleCheck.valid) return { ok: false, status: 400, error: cycleCheck.reason };

      const maxOrderRow = this.db.prepare('SELECT COALESCE(MAX(sort_order), -1) as m FROM programs WHERE portfolio_id = ?').get(portfolioId) as { m: number };
      const sortOrder = typeof input.sortOrder === 'number' && Number.isInteger(input.sortOrder) ? input.sortOrder : Number(maxOrderRow.m) + 1;
      const now = nowIso();
      const rec: ProgramRecord = {
        id,
        portfolioId,
        parentProgramId,
        name,
        description: typeof input.description === 'string' ? input.description.slice(0, 1000) : '',
        owner: typeof input.owner === 'string' ? input.owner.trim().slice(0, 120) : '',
        priority,
        levelingPriority,
        operationalStatus: status,
        archived: input.archived === true || status === 'archived',
        sortOrder,
        tags: sanitizeTags(input.tags),
        deadline: typeof input.deadline === 'string' && input.deadline.trim() ? input.deadline.trim() : null,
        createdAt: now,
        updatedAt: now,
        revision: 1,
      };
      this.db.prepare(
        `INSERT INTO programs (id, portfolio_id, parent_program_id, name, description, owner, priority, leveling_priority, operational_status, archived, sort_order, tags_json, deadline, created_at, updated_at, revision)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        rec.id, rec.portfolioId, rec.parentProgramId, rec.name, rec.description, rec.owner,
        rec.priority, rec.levelingPriority, rec.operationalStatus, rec.archived ? 1 : 0,
        rec.sortOrder, JSON.stringify(rec.tags), rec.deadline, rec.createdAt, rec.updatedAt, rec.revision,
      );
      this.recordHistory('create-program', 'program', rec.id, `Programa creado: ${rec.name}`, null, rec, true);
      const structureRevision = this.bumpStructureRevision();
      return { ok: true, data: { program: rec, structureRevision } };
    });
  }

  public updateProgram(id: string, input: Record<string, unknown>): PortfolioResult<{ program: ProgramRecord; structureRevision: number }> {
    return this.transaction(() => {
      const row = this.db.prepare('SELECT * FROM programs WHERE id = ?').get(id) as Record<string, unknown> | undefined;
      if (!row) return { ok: false, status: 404, error: 'Programa no encontrado.' };
      const before = mapProgram(row);
      if (input.expectedRevision !== undefined && Number(input.expectedRevision) !== before.revision) {
        return { ok: false, status: 409, code: 'STALE_REVISION', error: 'El programa fue modificado por otra operación.' };
      }
      const nextPortfolioId = input.portfolioId !== undefined ? String(input.portfolioId) : before.portfolioId;
      if (!this.db.prepare('SELECT 1 FROM portfolios WHERE id = ?').get(nextPortfolioId)) {
        return { ok: false, status: 404, error: 'La cartera de destino no existe.' };
      }
      const nextParentId = input.parentProgramId !== undefined ? (input.parentProgramId ? String(input.parentProgramId) : null) : before.parentProgramId;
      const existingPrograms = (this.db.prepare('SELECT id, portfolio_id, parent_program_id FROM programs').all() as Array<Record<string, unknown>>).map((r) => ({
        id: String(r.id),
        portfolioId: String(r.portfolio_id),
        parentProgramId: r.parent_program_id ? String(r.parent_program_id) : null,
      }));
      const cycleCheck = wouldCreateProgramCycle(existingPrograms, id, nextPortfolioId, nextParentId);
      if (!cycleCheck.valid) return { ok: false, status: 400, error: cycleCheck.reason };

      const name = input.name !== undefined ? String(input.name).trim() : before.name;
      if (!name || name.length > 160) return { ok: false, status: 400, error: 'Nombre de programa no válido.' };
      const priority = input.priority !== undefined ? input.priority : before.priority;
      const levelingPriority = input.levelingPriority !== undefined ? input.levelingPriority : before.levelingPriority;
      if (!isValidPriority(priority) || !isValidPriority(levelingPriority)) {
        return { ok: false, status: 400, error: 'Prioridades fuera de rango (0..1000).' };
      }
      const status = (input.operationalStatus !== undefined ? input.operationalStatus : before.operationalStatus) as OperationalStatus;
      if (!VALID_OPERATIONAL_STATUSES.has(status)) return { ok: false, status: 400, error: 'Estado operativo no válido.' };

      const after: ProgramRecord = {
        ...before,
        portfolioId: nextPortfolioId,
        parentProgramId: nextParentId,
        name,
        description: input.description !== undefined ? String(input.description).slice(0, 1000) : before.description,
        owner: input.owner !== undefined ? String(input.owner).trim().slice(0, 120) : before.owner,
        priority,
        levelingPriority,
        operationalStatus: status,
        archived: input.archived !== undefined ? input.archived === true : before.archived,
        sortOrder: input.sortOrder !== undefined && Number.isInteger(input.sortOrder) ? Number(input.sortOrder) : before.sortOrder,
        tags: input.tags !== undefined ? sanitizeTags(input.tags) : before.tags,
        deadline: input.deadline !== undefined ? (typeof input.deadline === 'string' && input.deadline.trim() ? input.deadline.trim() : null) : before.deadline,
        updatedAt: nowIso(),
        revision: before.revision + 1,
      };
      this.db.prepare(
        `UPDATE programs SET portfolio_id=?, parent_program_id=?, name=?, description=?, owner=?, priority=?, leveling_priority=?, operational_status=?, archived=?, sort_order=?, tags_json=?, deadline=?, updated_at=?, revision=? WHERE id=?`,
      ).run(
        after.portfolioId, after.parentProgramId, after.name, after.description, after.owner,
        after.priority, after.levelingPriority, after.operationalStatus, after.archived ? 1 : 0,
        after.sortOrder, JSON.stringify(after.tags), after.deadline, after.updatedAt, after.revision, after.id,
      );
      if (nextPortfolioId !== before.portfolioId) {
        const descendants = collectDescendantProgramIds(existingPrograms, id);
        for (const descId of descendants) {
          this.db.prepare('UPDATE programs SET portfolio_id = ? WHERE id = ?').run(nextPortfolioId, descId);
          this.db.prepare('UPDATE portfolio_memberships SET portfolio_id = ?, updated_at = ? WHERE program_id = ?').run(nextPortfolioId, nowIso(), descId);
        }
      }
      this.recordHistory('update-program', 'program', after.id, `Programa actualizado: ${after.name}`, before, after, true);
      const structureRevision = this.bumpStructureRevision();
      return { ok: true, data: { program: after, structureRevision } };
    });
  }

  /** Deleting a program NEVER deletes its projects — they are reparented to its parent program or portfolio root. */
  public deleteProgram(id: string, strategy: 'reparent' | 'unlink' = 'reparent', confirm = false): PortfolioResult<{ deletedId: string; affectedProjects: number; structureRevision: number }> {
    if (!confirm) return { ok: false, status: 400, error: 'Eliminar un programa requiere confirmación explícita.' };
    return this.transaction(() => {
      const row = this.db.prepare('SELECT * FROM programs WHERE id = ?').get(id) as Record<string, unknown> | undefined;
      if (!row) return { ok: false, status: 404, error: 'Programa no encontrado.' };
      const before = mapProgram(row);
      this.db.prepare('UPDATE programs SET parent_program_id = ? WHERE parent_program_id = ?').run(before.parentProgramId, id);
      let affected = 0;
      if (strategy === 'unlink') {
        const res = this.db.prepare('DELETE FROM portfolio_memberships WHERE program_id = ?').run(id);
        affected = Number(res.changes ?? 0);
      } else {
        const res = this.db.prepare('UPDATE portfolio_memberships SET program_id = ?, updated_at = ? WHERE program_id = ?').run(before.parentProgramId, nowIso(), id);
        affected = Number(res.changes ?? 0);
      }
      this.db.prepare('DELETE FROM programs WHERE id = ?').run(id);
      this.recordHistory('delete-program', 'program', id, `Programa eliminado: ${before.name} (proyectos conservados)`, before, null, false);
      const structureRevision = this.bumpStructureRevision();
      return { ok: true, data: { deletedId: id, affectedProjects: affected, structureRevision } };
    });
  }

  /** Links or moves an existing project into a portfolio/program WITHOUT modifying the project itself. */
  public upsertMembership(input: Record<string, unknown>): PortfolioResult<{ membership: PortfolioMembershipRecord; structureRevision: number }> {
    const projectId = String(input.projectId ?? '');
    const portfolioId = String(input.portfolioId ?? '');
    const programId = input.programId ? String(input.programId) : null;
    if (!projectId || !portfolioId) return { ok: false, status: 400, error: 'projectId y portfolioId son obligatorios.' };

    return this.transaction(() => {
      const proj = this.db.prepare('SELECT id, lineage FROM projects WHERE id = ?').get(projectId) as { id: string; lineage: string | null } | undefined;
      if (!proj) return { ok: false, status: 404, error: 'Proyecto no encontrado.' };
      if (!this.db.prepare('SELECT 1 FROM portfolios WHERE id = ?').get(portfolioId)) {
        return { ok: false, status: 404, error: 'Cartera no encontrada.' };
      }
      if (programId) {
        const pg = this.db.prepare('SELECT id, portfolio_id FROM programs WHERE id = ?').get(programId) as { id: string; portfolio_id: string } | undefined;
        if (!pg) return { ok: false, status: 404, error: 'Programa no encontrado.' };
        if (pg.portfolio_id !== portfolioId) {
          return { ok: false, status: 400, error: 'El programa no pertenece a la cartera indicada.' };
        }
      }

      const existingRow = this.db.prepare('SELECT * FROM portfolio_memberships WHERE project_id = ?').get(projectId) as Record<string, unknown> | undefined;
      const before = existingRow ? mapMembership(existingRow) : null;
      const orgPriority = input.organizationalPriority !== undefined ? input.organizationalPriority : (before?.organizationalPriority ?? 100);
      const lvlPriority = input.levelingPriority !== undefined ? input.levelingPriority : (before?.levelingPriority ?? 100);
      if (!isValidPriority(orgPriority) || !isValidPriority(lvlPriority)) {
        return { ok: false, status: 400, error: 'Prioridades fuera de rango (0..1000).' };
      }
      const opStatus = input.operationalStatus !== undefined
        ? (input.operationalStatus ? (String(input.operationalStatus) as OperationalStatus) : null)
        : (before?.operationalStatus ?? null);
      if (opStatus !== null && !VALID_OPERATIONAL_STATUSES.has(opStatus)) {
        return { ok: false, status: 400, error: 'Estado operativo no válido.' };
      }
      const planningStatus = (input.planningStatus ?? before?.planningStatus ?? 'planned') as PlanningStatus;
      if (!VALID_PLANNING_STATUSES.has(planningStatus)) return { ok: false, status: 400, error: 'Estado de planificación no válido.' };
      const economicStatus = (input.economicStatus ?? before?.economicStatus ?? 'unknown') as EconomicStatus;
      if (!VALID_ECONOMIC_STATUSES.has(economicStatus)) return { ok: false, status: 400, error: 'Estado económico no válido.' };
      if (!isValidIsoDateOrNull(input.deadline !== undefined ? input.deadline : before?.deadline)) {
        return { ok: false, status: 400, error: 'Fecha objetivo no válida.' };
      }

      const now = nowIso();
      const rec: PortfolioMembershipRecord = {
        id: before?.id ?? `pm-${randomUUID().slice(0, 12)}`,
        projectId,
        projectLineage: proj.lineage ?? null,
        portfolioId,
        programId,
        sortOrder: input.sortOrder !== undefined && Number.isInteger(input.sortOrder) ? Number(input.sortOrder) : (before?.sortOrder ?? 0),
        organizationalPriority: orgPriority,
        levelingPriority: lvlPriority,
        operationalStatus: opStatus,
        planningStatus,
        economicStatus,
        deadline: input.deadline !== undefined ? (typeof input.deadline === 'string' && input.deadline.trim() ? input.deadline.trim() : null) : (before?.deadline ?? null),
        notes: input.notes !== undefined ? String(input.notes).slice(0, 1000) : (before?.notes ?? ''),
        linkedAt: before?.linkedAt ?? now,
        updatedAt: now,
      };

      this.db.prepare(
        `INSERT OR REPLACE INTO portfolio_memberships (id, project_id, project_lineage, portfolio_id, program_id, sort_order, organizational_priority, leveling_priority, operational_status, planning_status, economic_status, deadline, notes, linked_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        rec.id, rec.projectId, rec.projectLineage, rec.portfolioId, rec.programId,
        rec.sortOrder, rec.organizationalPriority, rec.levelingPriority, rec.operationalStatus,
        rec.planningStatus, rec.economicStatus, rec.deadline, rec.notes, rec.linkedAt, rec.updatedAt,
      );
      this.recordHistory(before ? 'move-membership' : 'link-project', 'membership', projectId, before ? `Proyecto reubicado: ${projectId}` : `Proyecto vinculado: ${projectId}`, before, rec, true);
      const structureRevision = this.bumpStructureRevision();
      return { ok: true, data: { membership: rec, structureRevision } };
    });
  }

  /** Unlinks a project so it returns to Independent without touching any project data. */
  public unlinkProject(projectId: string): PortfolioResult<{ unlinked: boolean; structureRevision: number }> {
    return this.transaction(() => {
      const existingRow = this.db.prepare('SELECT * FROM portfolio_memberships WHERE project_id = ?').get(projectId) as Record<string, unknown> | undefined;
      if (!existingRow) return { ok: true, data: { unlinked: false, structureRevision: this.getStructureRevision() } };
      const before = mapMembership(existingRow);
      this.db.prepare('DELETE FROM portfolio_memberships WHERE project_id = ?').run(projectId);
      this.recordHistory('unlink-project', 'membership', projectId, `Proyecto desvinculado: ${projectId}`, before, null, true);
      const structureRevision = this.bumpStructureRevision();
      return { ok: true, data: { unlinked: true, structureRevision } };
    });
  }

  /**
   * Real atomic multi-project transaction (CHR-206-A A3).
   * - Persistent idempotency via coordinated_operations.
   * - Verifies expectedStructureRevision (if supplied), EVERY project's expectedRevision and expectedLineage.
   * - Validates EVERY resulting project before writing any row.
   * - Commits all or rolls back all inside a single SQLite BEGIN IMMEDIATE transaction.
   */
  /**
   * Real atomic multi-project transaction (CHR-206-A A3, extended in CHR-206-C C4).
   * - Persistent idempotency via coordinated_operations (legacy hashes preserved for A/B requests).
   * - Verifies expected structure, external-links, pools and resource-links revisions when supplied.
   * - Verifies EVERY project's expectedRevision and expectedLineage, EVERY pool / shared-resource
   *   expectedRevision, and validates all payloads before writing ANY row.
   * - Server-side global validation (never trusting a client-supplied "feasible" flag) when
   *   validateGlobal is requested or pools/shared resources are mutated.
   * - Commits projects, pools and shared resources (and the undo snapshot) inside a single
   *   SQLite BEGIN IMMEDIATE transaction; any failure rolls back everything.
   */
  public applyCoordinatedTransaction(
    req: CoordinatedTransactionRequest,
    options?: { beforeCommitHook?: () => void; nowIso?: string },
  ): PortfolioResult<CoordinatedTransactionResult> {
    if (!req || typeof req.operationId !== 'string' || !/^[A-Za-z0-9_.:-]{8,120}$/.test(req.operationId)) {
      return { ok: false, status: 400, error: 'operationId obligatorio (8–120 caracteres alfanuméricos).' };
    }
    if (req.updates !== undefined && !Array.isArray(req.updates)) {
      return { ok: false, status: 400, error: 'updates debe ser una lista de actualizaciones de proyecto.' };
    }
    if (req.poolUpdates !== undefined && !Array.isArray(req.poolUpdates)) {
      return { ok: false, status: 400, error: 'poolUpdates debe ser una lista de actualizaciones de pool.' };
    }
    if (req.sharedResourceUpdates !== undefined && !Array.isArray(req.sharedResourceUpdates)) {
      return { ok: false, status: 400, error: 'sharedResourceUpdates debe ser una lista de actualizaciones de recurso compartido.' };
    }
    const projectUpdates = req.updates ?? [];
    const poolUpdates = req.poolUpdates ?? [];
    const resourceUpdates = req.sharedResourceUpdates ?? [];
    if (projectUpdates.length === 0 && poolUpdates.length === 0 && resourceUpdates.length === 0) {
      return { ok: false, status: 400, error: 'La transacción coordinada requiere al menos una actualización de proyecto, pool o recurso compartido.' };
    }
    if (projectUpdates.length > 50) {
      return { ok: false, status: 400, error: 'Máximo 50 proyectos por transacción coordinada.' };
    }
    if (poolUpdates.length > 100) {
      return { ok: false, status: 400, error: 'Máximo 100 pools por transacción coordinada.' };
    }
    if (resourceUpdates.length > 200) {
      return { ok: false, status: 400, error: 'Máximo 200 recursos compartidos por transacción coordinada.' };
    }
    const seenIds = new Set<string>();
    for (const u of projectUpdates) {
      if (!u || !u.projectId || seenIds.has(u.projectId)) {
        return { ok: false, status: 400, error: `projectId duplicado o vacío en transacción: '${u?.projectId}'.` };
      }
      seenIds.add(u.projectId);
    }
    const seenPoolIds = new Set<string>();
    for (const u of poolUpdates) {
      if (!u || !u.poolId || seenPoolIds.has(u.poolId)) {
        return { ok: false, status: 400, error: `poolId duplicado o vacío en transacción: '${u?.poolId}'.` };
      }
      seenPoolIds.add(u.poolId);
    }
    const seenResourceIds = new Set<string>();
    for (const u of resourceUpdates) {
      if (!u || !u.resourceId || seenResourceIds.has(u.resourceId)) {
        return { ok: false, status: 400, error: `resourceId duplicado o vacío en transacción: '${u?.resourceId}'.` };
      }
      seenResourceIds.add(u.resourceId);
    }
    const revisionInputs: Array<[string, unknown]> = [
      ['expectedStructureRevision', req.expectedStructureRevision],
      ['expectedExternalLinksRevision', req.expectedExternalLinksRevision],
      ['expectedPoolsRevision', req.expectedPoolsRevision],
      ['expectedResourceLinksRevision', req.expectedResourceLinksRevision],
    ];
    for (const [label, value] of revisionInputs) {
      if (value !== undefined && (!Number.isInteger(value) || (value as number) < 0)) {
        return { ok: false, status: 400, error: `${label} debe ser un entero no negativo.` };
      }
    }
    const rawPolicy = req.policy && typeof req.policy === 'object' ? req.policy : undefined;
    const protectedProjectIds = Array.isArray(rawPolicy?.protectedProjectIds)
      ? [...new Set(rawPolicy!.protectedProjectIds.map((x) => String(x)))].sort()
      : [];
    const protectedTaskKeys = Array.isArray(rawPolicy?.protectedTaskKeys)
      ? [...new Set(rawPolicy!.protectedTaskKeys.map((x) => String(x)))].sort()
      : [];
    const hasProtectedPolicy = protectedProjectIds.length > 0 || protectedTaskKeys.length > 0;
    const hasGlobalExtensions = req.expectedPoolsRevision !== undefined
      || req.expectedResourceLinksRevision !== undefined
      || poolUpdates.length > 0 || resourceUpdates.length > 0
      || req.validateGlobal === true || req.requireZeroSharedExcess === true
      || hasProtectedPolicy;

    const hashBase: Record<string, unknown> = {
      expectedStructureRevision: req.expectedStructureRevision ?? null,
      expectedExternalLinksRevision: req.expectedExternalLinksRevision ?? null,
      recordUndo: Boolean(req.recordUndo),
      label: req.label ?? null,
      updates: projectUpdates,
    };
    if (hasGlobalExtensions) {
      // C4 fields only join the hash when present so operations stored by CHR-206-A/B replay unchanged.
      hashBase.expectedPoolsRevision = req.expectedPoolsRevision ?? null;
      hashBase.expectedResourceLinksRevision = req.expectedResourceLinksRevision ?? null;
      hashBase.poolUpdates = poolUpdates;
      hashBase.sharedResourceUpdates = resourceUpdates;
      hashBase.validateGlobal = req.validateGlobal === true;
      hashBase.requireZeroSharedExcess = req.requireZeroSharedExcess === true;
      hashBase.protectedProjectIds = protectedProjectIds;
      hashBase.protectedTaskKeys = protectedTaskKeys;
    }
    const requestHash = sha256(canonical(hashBase));

    return this.transaction(() => {
      // 1. Idempotency check
      const prevOp = this.db.prepare('SELECT request_hash, result_json FROM coordinated_operations WHERE operation_id = ?')
        .get(req.operationId) as { request_hash: string; result_json: string } | undefined;
      if (prevOp) {
        if (prevOp.request_hash !== requestHash) {
          return {
            ok: false,
            status: 409,
            code: 'OPERATION_CONFLICT',
            error: 'El operationId ya se utilizó con un contenido diferente.',
          };
        }
        const stored = JSON.parse(prevOp.result_json) as CoordinatedTransactionResult;
        return { ok: true, data: { ...stored, replayed: true } };
      }

      // 2. Structure, external-links, pools & resource-links revision checks
      if (req.expectedStructureRevision !== undefined && req.expectedStructureRevision !== this.getStructureRevision()) {
        return {
          ok: false,
          status: 409,
          code: 'STALE_STRUCTURE_REVISION',
          error: 'La estructura de cartera cambió antes de confirmar la transacción.',
        };
      }
      if (req.expectedExternalLinksRevision !== undefined && req.expectedExternalLinksRevision !== this.getExternalLinksRevision()) {
        return {
          ok: false,
          status: 409,
          code: 'STALE_EXTERNAL_LINKS_REVISION',
          error: 'Las dependencias externas cambiaron antes de confirmar la transacción.',
        };
      }
      if (req.expectedPoolsRevision !== undefined && req.expectedPoolsRevision !== this.getPoolsRevision()) {
        return {
          ok: false,
          status: 409,
          code: 'STALE_POOLS_REVISION',
          error: 'Los pools o recursos compartidos cambiaron antes de confirmar la transacción.',
        };
      }
      if (req.expectedResourceLinksRevision !== undefined && req.expectedResourceLinksRevision !== this.getResourceLinksRevision()) {
        return {
          ok: false,
          status: 409,
          code: 'STALE_RESOURCE_LINKS_REVISION',
          error: 'Los enlaces de recursos cambiaron antes de confirmar la transacción.',
        };
      }

      const now = options?.nowIso ?? nowIso();

      // 3. Validate ALL projects' revision, lineage, and full domain schema before ANY write
      const validatedUpdates: Array<{ project: ChronosProject; nextRevision: number; nextLineage: string; updatedAt: string }> = [];
      const undoSnapshots: ProjectUndoSnapshot[] = [];
      for (const u of projectUpdates) {
        const row = this.db.prepare('SELECT id, status, name, updated_at, payload_json, revision, lineage FROM projects WHERE id = ?')
          .get(u.projectId) as { id: string; status: string; name: string; updated_at: string; payload_json: string; revision: number; lineage: string | null } | undefined;
        if (!row) {
          return { ok: false, status: 404, code: 'PROJECT_NOT_FOUND', error: `Proyecto '${u.projectId}' no encontrado.` };
        }
        if (Number(row.revision) !== u.expectedRevision) {
          return {
            ok: false,
            status: 409,
            code: 'STALE_REVISION',
            error: `Revisión obsoleta en proyecto '${u.projectId}' (esperada ${u.expectedRevision}, actual ${row.revision}).`,
          };
        }
        if (!row.lineage || row.lineage !== u.expectedLineage) {
          return {
            ok: false,
            status: 409,
            code: 'LINEAGE_MISMATCH',
            error: `El linaje del proyecto '${u.projectId}' no coincide (proyecto restaurado o reemplazado).`,
          };
        }
        const val = validateProjectPayload(u.project);
        if (!val.ok) {
          return {
            ok: false,
            status: 400,
            code: 'VALIDATION_FAILED',
            error: `Validación fallida en '${u.projectId}': ${val.errors.slice(0, 3).join(' ')}`,
          };
        }
        if (val.project.id !== u.projectId) {
          return {
            ok: false,
            status: 400,
            code: 'PROJECT_ID_MISMATCH',
            error: `El payload no coincide con projectId '${u.projectId}'.`,
          };
        }
        if (req.recordUndo) {
          undoSnapshots.push({
            id: row.id,
            status: row.status,
            name: row.name,
            updatedAt: row.updated_at,
            payloadJson: row.payload_json,
            expectedAfterRevision: Number(row.revision) + 1,
            lineage: row.lineage,
          });
        }
        validatedUpdates.push({
          project: { ...val.project, revision: Number(row.revision) + 1, lineage: row.lineage, updatedAt: now },
          nextRevision: Number(row.revision) + 1,
          nextLineage: row.lineage,
          updatedAt: now,
        });
      }

      // 3b. Validate pool metadata updates (same rules as updatePool metadata fields).
      const validatedPoolUpdates: Array<{ before: ResourcePoolRecord; after: ResourcePoolRecord }> = [];
      const poolUndoSnapshots: PoolUndoSnapshot[] = [];
      for (const u of poolUpdates) {
        if (!Number.isInteger(u.expectedRevision)) {
          return { ok: false, status: 400, error: `expectedRevision obligatorio en pool '${u.poolId}'.` };
        }
        const before = this.getPool(u.poolId);
        if (!before) return { ok: false, status: 404, code: 'POOL_NOT_FOUND', error: `Pool '${u.poolId}' no encontrado.` };
        if (before.revision !== u.expectedRevision) {
          return {
            ok: false, status: 409, code: 'STALE_REVISION',
            error: `Revisión obsoleta en pool '${u.poolId}' (esperada ${u.expectedRevision}, actual ${before.revision}).`,
          };
        }
        const name = u.name !== undefined ? String(u.name).trim().slice(0, 200) : before.name;
        if (!name) return { ok: false, status: 400, error: `El nombre del pool '${u.poolId}' es obligatorio.` };
        if (u.description !== undefined && typeof u.description !== 'string') {
          return { ok: false, status: 400, error: `description del pool '${u.poolId}' debe ser texto.` };
        }
        if (u.archived !== undefined && typeof u.archived !== 'boolean') {
          return { ok: false, status: 400, error: `archived del pool '${u.poolId}' debe ser booleano.` };
        }
        const after: ResourcePoolRecord = {
          ...before,
          name,
          description: u.description !== undefined ? u.description.slice(0, 4000) : before.description,
          archived: u.archived !== undefined ? u.archived : before.archived,
          updatedAt: now,
          revision: before.revision + 1,
        };
        if (req.recordUndo) poolUndoSnapshots.push({ before, expectedAfterRevision: after.revision });
        validatedPoolUpdates.push({ before, after });
      }

      // 3c. Validate shared-resource updates with the exact same rules as updateSharedResource.
      const validatedResourceUpdates: Array<{ before: SharedResourceRecord; after: SharedResourceRecord }> = [];
      const resourceUndoSnapshots: SharedUndoSnapshot[] = [];
      const proposedProjectById = new Map(validatedUpdates.map((v) => [v.project.id, v.project]));
      const localLookup = (projectId: string, localResourceId: string): MinuteResource | null => {
        const proposed = proposedProjectById.get(projectId);
        if (proposed) return proposed.professionalPlan?.resources.find((r) => r.id === localResourceId) ?? null;
        return this.findLocalResource(projectId, localResourceId);
      };
      for (const u of resourceUpdates) {
        if (!Number.isInteger(u.expectedRevision)) {
          return { ok: false, status: 400, error: `expectedRevision obligatorio en recurso '${u.resourceId}'.` };
        }
        const before = this.getSharedResource(u.resourceId);
        if (!before) {
          return { ok: false, status: 404, code: 'RESOURCE_NOT_FOUND', error: `Recurso compartido '${u.resourceId}' no encontrado.` };
        }
        if (u.poolId && u.poolId !== before.poolId) {
          return { ok: false, status: 400, code: 'POOL_MISMATCH', error: `El recurso '${u.resourceId}' no pertenece al pool '${u.poolId}'.` };
        }
        if (before.revision !== u.expectedRevision) {
          return {
            ok: false, status: 409, code: 'STALE_REVISION',
            error: `Revisión obsoleta en recurso compartido '${u.resourceId}' (esperada ${u.expectedRevision}, actual ${before.revision}).`,
          };
        }
        const pool = validatedPoolUpdates.find((p) => p.after.id === before.poolId)?.after ?? this.getPool(before.poolId);
        if (!pool) return { ok: false, status: 404, error: `Pool del recurso '${u.resourceId}' no encontrado.` };
        const computed = this.computeSharedResourceAfter(before, u as unknown as Record<string, unknown>, pool, now, localLookup);
        if (!computed.ok) return computed;
        if (req.recordUndo) resourceUndoSnapshots.push({ before, expectedAfterRevision: computed.after.revision });
        validatedResourceUpdates.push({ before, after: computed.after });
      }

      // 3d. Server-side global validation (independent verifier). Never trusts client flags.
      const globalRequested = req.validateGlobal === true || req.requireZeroSharedExcess === true
        || hasProtectedPolicy || poolUpdates.length > 0 || resourceUpdates.length > 0;
      let verificationSummary: CoordinatedTransactionResult['verification'] = null;
      if (globalRequested) {
        const effectivePools = this.listPools().map((pool) => validatedPoolUpdates.find((u) => u.after.id === pool.id)?.after ?? pool);
        const effectiveResources = this.listSharedResources().map((r) => validatedResourceUpdates.find((u) => u.after.id === r.id)?.after ?? r);
        const baselineAll = this.loadMultiProjectInputs().filter((p) => p.project.professionalPlan !== undefined);
        const updatedById = new Map(validatedUpdates.map((u) => [u.project.id, u]));
        const proposedProjects: MultiProjectInputProject[] = baselineAll.map((base) => {
          const updated = updatedById.get(base.projectId);
          return updated ? { ...base, revision: updated.nextRevision, project: updated.project } : base;
        });
        let verification: ReturnType<typeof verifyGlobalLeveling>;
        try {
          verification = verifyGlobalLeveling({
            baselineProjects: baselineAll,
            proposedProjects,
            externalLinks: this.listExternalDependencies(),
            pools: effectivePools,
            sharedResources: effectiveResources,
            poolGroups: this.listPoolGroups(),
            resourceLinks: this.listResourceLinks(),
            policy: {
              protectedProjectIds,
              protectedTaskKeys,
              protectManual: true,
              protectHardConstraints: true,
              allowNewSplits: true,
              requireZeroSharedExcess: req.requireZeroSharedExcess === true,
              requireZeroLocalExcess: false,
            },
          });
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          return { ok: false, status: 422, code: 'GLOBAL_VALIDATION_FAILED', error: `No se pudo verificar globalmente la propuesta: ${msg}` };
        }
        const issues = verification.issues;
        const capacityCodes = new Set(['shared-overload', 'shared-conflict', 'local-overload']);
        const nonCapacityErrors = issues.filter((i) => i.severity === 'error' && !capacityCodes.has(i.code));
        if (verification.incompatibleRefs.length > 0 || verification.status === 'incompatible-refs' || issues.some((i) => i.code === 'incompatible-refs')) {
          const first = verification.incompatibleRefs[0];
          return {
            ok: false, status: 409, code: 'INCOMPATIBLE_REFS',
            error: `La propuesta usa referencias de recurso incompatibles${first ? `: enlace '${first.linkId}' (${first.code}) ${first.detail}` : ''}. Resuélvalas antes de aplicar; no se reutiliza capacidad antigua.`,
          };
        }
        if (verification.status === 'cancelled' || verification.status === 'budget-exhausted') {
          return {
            ok: false, status: 422, code: 'GLOBAL_VALIDATION_FAILED',
            error: 'La verificación global del servidor no pudo completarse (cancelada o sin presupuesto). No se aplicó ningún cambio.',
          };
        }
        const scheduleStatus = verification.schedule?.status;
        const scheduleCodes = new Set(['schedule-cycle', 'schedule-infeasible', 'schedule-limit']);
        if (scheduleStatus === 'cycle' || scheduleStatus === 'infeasible' || scheduleStatus === 'limit-exceeded'
          || nonCapacityErrors.some((i) => scheduleCodes.has(i.code))) {
          const reasons = nonCapacityErrors.length > 0
            ? nonCapacityErrors.map((i) => i.message)
            : verification.blockingReasons;
          return {
            ok: false, status: 422, code: 'GLOBAL_INFEASIBLE',
            error: `La propuesta no es viable en el grafo conjunto: ${reasons.slice(0, 3).join(' ')}`,
          };
        }
        if (verification.status === 'technical-limit' || nonCapacityErrors.length > 0) {
          const reasons = nonCapacityErrors.length > 0 ? nonCapacityErrors.map((i) => i.message) : verification.blockingReasons;
          return {
            ok: false, status: 422, code: 'GLOBAL_VALIDATION_FAILED',
            error: `La verificación global del servidor rechazó la propuesta: ${reasons.slice(0, 3).join(' ')}`,
          };
        }
        if (req.requireZeroSharedExcess === true && verification.metrics.sharedExcessUnitMinutes > 1e-6) {
          return {
            ok: false, status: 422, code: 'SHARED_EXCESS',
            error: `La propuesta conserva sobrecarga compartida residual (${verification.metrics.sharedExcessUnitMinutes.toFixed(2)} %·min, pico +${verification.metrics.sharedPeakExcessPct.toFixed(1)} %).`,
          };
        }
        verificationSummary = {
          status: verification.status,
          verifiedByServer: true,
          sharedExcessUnitMinutes: verification.metrics.sharedExcessUnitMinutes,
          sharedOverloadedClockMinutes: verification.metrics.sharedOverloadedClockMinutes,
          sharedPeakExcessPct: verification.metrics.sharedPeakExcessPct,
          localExcessUnitMinutes: verification.metrics.localExcessUnitMinutes,
          issues: nonCapacityErrors.length,
        };
      }

      // 4. Write all rows atomically
      const updateStmt = this.db.prepare(
        'UPDATE projects SET status = ?, name = ?, updated_at = ?, payload_json = ?, revision = ?, last_operation = ? WHERE id = ? AND revision = ? AND lineage = ?',
      );
      const results: CoordinatedTransactionResult['results'] = [];
      for (const item of validatedUpdates) {
        const res = updateStmt.run(
          item.project.status,
          item.project.name,
          item.updatedAt,
          JSON.stringify(item.project),
          item.nextRevision,
          req.operationId,
          item.project.id,
          item.nextRevision - 1,
          item.nextLineage,
        );
        if (Number(res.changes ?? 0) !== 1) {
          throw new Error(`Conflicto inesperado al confirmar '${item.project.id}'.`);
        }
        results.push({
          projectId: item.project.id,
          revision: item.nextRevision,
          lineage: item.nextLineage,
          updatedAt: item.updatedAt,
        });
      }

      const poolResults: NonNullable<CoordinatedTransactionResult['poolResults']> = [];
      const poolUpdateStmt = this.db.prepare(
        'UPDATE resource_pools SET name = ?, description = ?, time_zone = ?, calendar_id = ?, calendars_json = ?, archived = ?, updated_at = ?, revision = ? WHERE id = ? AND revision = ?',
      );
      for (const item of validatedPoolUpdates) {
        const res = poolUpdateStmt.run(
          item.after.name, item.after.description, item.after.timeZone, item.after.calendarId,
          JSON.stringify(item.after.calendars), item.after.archived ? 1 : 0, item.after.updatedAt, item.after.revision,
          item.after.id, item.before.revision,
        );
        if (Number(res.changes ?? 0) !== 1) {
          throw new Error(`Conflicto inesperado al confirmar el pool '${item.after.id}'.`);
        }
        this.recordHistory('update-resource-pool', 'batch', item.after.id, `Pool actualizado (transacción ${req.operationId}): ${item.after.name}`, item.before, item.after, false);
        poolResults.push({ poolId: item.after.id, revision: item.after.revision });
      }
      const resourceResults: NonNullable<CoordinatedTransactionResult['resourceResults']> = [];
      for (const item of validatedResourceUpdates) {
        const changes = this.writeSharedResourceRow(item.after);
        if (changes !== 1) {
          throw new Error(`Conflicto inesperado al confirmar el recurso compartido '${item.after.id}'.`);
        }
        this.recordHistory('update-shared-resource', 'batch', item.after.id, `Recurso compartido actualizado (transacción ${req.operationId}): ${item.after.name}`, item.before, item.after, false);
        resourceResults.push({ resourceId: item.after.id, revision: item.after.revision });
      }
      const poolsChanged = validatedPoolUpdates.length > 0 || validatedResourceUpdates.length > 0;
      const poolsRevision = poolsChanged ? this.bumpPoolsRevision() : undefined;

      options?.beforeCommitHook?.();

      const out: CoordinatedTransactionResult = {
        ok: true,
        operationId: req.operationId,
        replayed: false,
        committedAt: now,
        results,
        ...(poolResults.length > 0 ? { poolResults } : {}),
        ...(resourceResults.length > 0 ? { resourceResults } : {}),
        ...(poolsRevision !== undefined ? { poolsRevision } : {}),
        resourceLinksRevision: this.getResourceLinksRevision(),
        verification: verificationSummary,
      };
      this.db.prepare(
        'INSERT INTO coordinated_operations (operation_id, request_hash, label, created_at, status, result_json) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(req.operationId, requestHash, (req.label ?? 'coordinated-update').slice(0, 120), now, 'committed', JSON.stringify(out));
      if (req.recordUndo && (undoSnapshots.length > 0 || poolUndoSnapshots.length > 0 || resourceUndoSnapshots.length > 0)) {
        // Operations touching only projects keep the legacy array shape; pool/resource snapshots
        // use the extended v2 object so older readers keep working for legacy rows.
        const snapshotsPayload: unknown = poolUndoSnapshots.length > 0 || resourceUndoSnapshots.length > 0
          ? { version: 2, projects: undoSnapshots, pools: poolUndoSnapshots, sharedResources: resourceUndoSnapshots }
          : undoSnapshots;
        this.db.prepare(
          'INSERT INTO coordinated_undo_log (operation_id, label, committed_at, snapshots_json, undone_at) VALUES (?, ?, ?, ?, NULL)',
        ).run(req.operationId, (req.label ?? 'coordinated-update').slice(0, 120), now, JSON.stringify(snapshotsPayload));
      }
      return { ok: true, data: out };
    });
  }

  // -------------------------------------------------------------------------
  // CHR-206-B/C: Coordinated undo & persistent external dependencies CRUD
  // -------------------------------------------------------------------------

  public hasPendingCoordinatedUndo(): { operationId: string; label: string; committedAt: string } | null {
    const row = this.db.prepare(
      'SELECT operation_id, label, committed_at FROM coordinated_undo_log WHERE undone_at IS NULL ORDER BY rowid DESC LIMIT 1',
    ).get() as { operation_id: string; label: string; committed_at: string } | undefined;
    if (!row) return null;
    return { operationId: row.operation_id, label: row.label, committedAt: row.committed_at };
  }

  /**
   * Atomically reverts all projects, pools and shared resources modified by the most recent
   * coordinated operation. Accepts both the legacy array snapshot (CHR-206-A/B) and the
   * extended v2 object snapshot (CHR-206-C). Nothing is reverted if any check fails.
   */
  public undoLastCoordinatedOperation(): PortfolioResult<CoordinatedUndoResult> {
    return this.transaction(() => {
      const logRow = this.db.prepare(
        'SELECT operation_id, label, snapshots_json FROM coordinated_undo_log WHERE undone_at IS NULL ORDER BY rowid DESC LIMIT 1',
      ).get() as { operation_id: string; label: string; snapshots_json: string } | undefined;
      if (!logRow) {
        return { ok: false, status: 404, error: 'No hay operaciones coordinadas recientes para deshacer.' };
      }
      let rawParsed: unknown;
      try {
        rawParsed = JSON.parse(logRow.snapshots_json);
      } catch {
        return { ok: false, status: 409, code: 'UNDO_CORRUPT', error: 'El registro de reversión está dañado; no se ha modificado nada.' };
      }
      let snapshots: ProjectUndoSnapshot[] = [];
      let poolSnapshots: PoolUndoSnapshot[] = [];
      let resourceSnapshots: SharedUndoSnapshot[] = [];
      if (Array.isArray(rawParsed)) {
        snapshots = rawParsed as ProjectUndoSnapshot[];
      } else if (rawParsed && typeof rawParsed === 'object') {
        const obj = rawParsed as Partial<CoordinatedUndoSnapshotSet>;
        snapshots = Array.isArray(obj.projects) ? obj.projects : [];
        poolSnapshots = Array.isArray(obj.pools) ? obj.pools : [];
        resourceSnapshots = Array.isArray(obj.sharedResources) ? obj.sharedResources : [];
      } else {
        return { ok: false, status: 409, code: 'UNDO_CORRUPT', error: 'El registro de reversión tiene un formato desconocido; no se ha modificado nada.' };
      }
      const now = nowIso();
      // Validate all projects, pools and resources before reverting any row
      for (const snap of snapshots) {
        const cur = this.db.prepare('SELECT id, revision, lineage FROM projects WHERE id = ?')
          .get(snap.id) as { id: string; revision: number; lineage: string | null } | undefined;
        if (!cur) {
          return { ok: false, status: 409, code: 'PROJECT_NOT_FOUND', error: `No se puede deshacer: el proyecto '${snap.id}' ya no existe.` };
        }
        if (Number(cur.revision) !== snap.expectedAfterRevision) {
          return {
            ok: false,
            status: 409,
            code: 'STALE_REVISION',
            error: `No se puede deshacer: el proyecto '${snap.id}' recibió cambios posteriores (revisión actual ${cur.revision}).`,
          };
        }
        if (!cur.lineage || cur.lineage !== snap.lineage) {
          return { ok: false, status: 409, code: 'LINEAGE_MISMATCH', error: `No se puede deshacer: el linaje de '${snap.id}' cambió.` };
        }
      }
      for (const snap of poolSnapshots) {
        const cur = this.db.prepare('SELECT id, revision FROM resource_pools WHERE id = ?')
          .get(snap.before.id) as { id: string; revision: number } | undefined;
        if (!cur) {
          return { ok: false, status: 409, code: 'POOL_NOT_FOUND', error: `No se puede deshacer: el pool '${snap.before.id}' ya no existe.` };
        }
        if (Number(cur.revision) !== snap.expectedAfterRevision) {
          return {
            ok: false,
            status: 409,
            code: 'STALE_REVISION',
            error: `No se puede deshacer: el pool '${snap.before.id}' recibió cambios posteriores (revisión actual ${cur.revision}).`,
          };
        }
      }
      for (const snap of resourceSnapshots) {
        const cur = this.db.prepare('SELECT id, revision FROM pool_resources WHERE id = ?')
          .get(snap.before.id) as { id: string; revision: number } | undefined;
        if (!cur) {
          return { ok: false, status: 409, code: 'RESOURCE_NOT_FOUND', error: `No se puede deshacer: el recurso compartido '${snap.before.id}' ya no existe.` };
        }
        if (Number(cur.revision) !== snap.expectedAfterRevision) {
          return {
            ok: false,
            status: 409,
            code: 'STALE_REVISION',
            error: `No se puede deshacer: el recurso compartido '${snap.before.id}' recibió cambios posteriores (revisión actual ${cur.revision}).`,
          };
        }
      }
      const restoredProjects: CoordinatedUndoResult['restoredProjects'] = [];
      const stmt = this.db.prepare(
        'UPDATE projects SET status = ?, name = ?, updated_at = ?, payload_json = ?, revision = ?, last_operation = ? WHERE id = ? AND revision = ? AND lineage = ?',
      );
      for (const snap of snapshots) {
        const prevParsed = JSON.parse(snap.payloadJson) as ChronosProject;
        const nextRev = snap.expectedAfterRevision + 1;
        const restoredPayload = { ...prevParsed, revision: nextRev, lineage: snap.lineage, updatedAt: now };
        const res = stmt.run(
          snap.status,
          snap.name,
          now,
          JSON.stringify(restoredPayload),
          nextRev,
          `undo:${logRow.operation_id}`,
          snap.id,
          snap.expectedAfterRevision,
          snap.lineage,
        );
        if (Number(res.changes ?? 0) !== 1) {
          throw new Error(`Conflicto inesperado al revertir '${snap.id}'.`);
        }
        restoredProjects.push({ projectId: snap.id, revision: nextRev, lineage: snap.lineage });
      }
      const restoredPools: NonNullable<CoordinatedUndoResult['restoredPools']> = [];
      const poolStmt = this.db.prepare(
        'UPDATE resource_pools SET name = ?, description = ?, time_zone = ?, calendar_id = ?, calendars_json = ?, archived = ?, updated_at = ?, revision = ? WHERE id = ? AND revision = ?',
      );
      for (const snap of poolSnapshots) {
        const nextRev = snap.expectedAfterRevision + 1;
        const restored: ResourcePoolRecord = { ...snap.before, updatedAt: now, revision: nextRev };
        const res = poolStmt.run(
          restored.name, restored.description, restored.timeZone, restored.calendarId,
          JSON.stringify(restored.calendars), restored.archived ? 1 : 0, now, nextRev,
          restored.id, snap.expectedAfterRevision,
        );
        if (Number(res.changes ?? 0) !== 1) {
          throw new Error(`Conflicto inesperado al revertir el pool '${snap.before.id}'.`);
        }
        this.recordHistory('undo-update-resource-pool', 'batch', restored.id, `Pool revertido por deshacer coordinado: ${restored.name}`, null, restored, false);
        restoredPools.push({ poolId: restored.id, revision: nextRev });
      }
      const restoredResources: NonNullable<CoordinatedUndoResult['restoredResources']> = [];
      for (const snap of resourceSnapshots) {
        const nextRev = snap.expectedAfterRevision + 1;
        const restored: SharedResourceRecord = { ...snap.before, updatedAt: now, revision: nextRev };
        const changes = this.writeSharedResourceRow(restored);
        if (changes !== 1) {
          throw new Error(`Conflicto inesperado al revertir el recurso compartido '${snap.before.id}'.`);
        }
        this.recordHistory('undo-update-shared-resource', 'batch', restored.id, `Recurso compartido revertido por deshacer coordinado: ${restored.name}`, null, restored, false);
        restoredResources.push({ resourceId: restored.id, revision: nextRev });
      }
      const poolsRevision = poolSnapshots.length > 0 || resourceSnapshots.length > 0 ? this.bumpPoolsRevision() : undefined;
      this.db.prepare('UPDATE coordinated_undo_log SET undone_at = ? WHERE operation_id = ?').run(now, logRow.operation_id);
      // Rebind earlier pending undo snapshots so consecutive coordinated operations can be undone in chain:
      // only when the replaced revision is exactly the one the earlier log expected (no edits in between).
      const pendingRows = this.db.prepare(
        'SELECT operation_id, snapshots_json FROM coordinated_undo_log WHERE undone_at IS NULL AND operation_id != ?',
      ).all(logRow.operation_id) as Array<{ operation_id: string; snapshots_json: string }>;
      for (const pending of pendingRows) {
        const parsed = JSON.parse(pending.snapshots_json) as unknown;
        const legacyArray = Array.isArray(parsed);
        const pendingProjects = legacyArray
          ? parsed as ProjectUndoSnapshot[]
          : (Array.isArray((parsed as CoordinatedUndoSnapshotSet)?.projects) ? (parsed as CoordinatedUndoSnapshotSet).projects : []);
        const pendingPools = legacyArray ? [] : (Array.isArray((parsed as CoordinatedUndoSnapshotSet)?.pools) ? (parsed as CoordinatedUndoSnapshotSet).pools : []);
        const pendingResources = legacyArray ? [] : (Array.isArray((parsed as CoordinatedUndoSnapshotSet)?.sharedResources) ? (parsed as CoordinatedUndoSnapshotSet).sharedResources : []);
        let changed = false;
        for (const ps of pendingProjects) {
          const restored = snapshots.find((s) => s.id === ps.id);
          if (restored && ps.expectedAfterRevision === restored.expectedAfterRevision - 1) {
            ps.expectedAfterRevision = restored.expectedAfterRevision + 1;
            changed = true;
          }
        }
        for (const ps of pendingPools) {
          const restored = poolSnapshots.find((s) => s.before.id === ps.before.id);
          if (restored && ps.expectedAfterRevision === restored.expectedAfterRevision - 1) {
            ps.expectedAfterRevision = restored.expectedAfterRevision + 1;
            changed = true;
          }
        }
        for (const ps of pendingResources) {
          const restored = resourceSnapshots.find((s) => s.before.id === ps.before.id);
          if (restored && ps.expectedAfterRevision === restored.expectedAfterRevision - 1) {
            ps.expectedAfterRevision = restored.expectedAfterRevision + 1;
            changed = true;
          }
        }
        if (changed) {
          const nextPayload = legacyArray
            ? pendingProjects
            : { version: 2, projects: pendingProjects, pools: pendingPools, sharedResources: pendingResources };
          this.db.prepare('UPDATE coordinated_undo_log SET snapshots_json = ? WHERE operation_id = ?')
            .run(JSON.stringify(nextPayload), pending.operation_id);
        }
      }
      this.recordHistory(
        'undo-coordinated-apply',
        'batch',
        logRow.operation_id,
        `Reversión coordinada: ${logRow.label} (${restoredProjects.length} proyecto(s), ${restoredPools.length} pool(s), ${restoredResources.length} recurso(s))`,
        null,
        null,
        false,
      );
      return {
        ok: true,
        data: {
          ok: true,
          undoneOperationId: logRow.operation_id,
          restoredProjects,
          restoredPools,
          restoredResources,
          structureRevision: this.getStructureRevision(),
          externalLinksRevision: this.getExternalLinksRevision(),
          ...(poolsRevision !== undefined ? { poolsRevision } : {}),
          resourceLinksRevision: this.getResourceLinksRevision(),
        },
      };
    });
  }

  public listExternalDependencies(filters: { projectId?: string; status?: ExternalDependencyStatus } = {}): ExternalDependencyRecord[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filters.projectId) {
      clauses.push('(source_project_id = ? OR target_project_id = ?)');
      params.push(filters.projectId, filters.projectId);
    }
    if (filters.status) {
      clauses.push('status = ?');
      params.push(filters.status);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.prepare(
      `SELECT * FROM external_dependencies ${where} ORDER BY created_at ASC, id ASC`,
    ).all(...params) as Array<Record<string, unknown>>;
    return rows.map(mapExternalDep);
  }

  public getExternalDependency(id: string): ExternalDependencyRecord | null {
    const row = this.db.prepare('SELECT * FROM external_dependencies WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? mapExternalDep(row) : null;
  }

  /** Marks any external dependencies referencing a deleted project as 'broken' instead of silently deleting them. */
  public markExternalDependenciesBrokenForProject(projectId: string, reason = 'Proyecto eliminado.'): number {
    const res = this.db.prepare(
      `UPDATE external_dependencies
       SET status = 'broken', status_reason = ?, updated_at = ?, revision = revision + 1
       WHERE (source_project_id = ? OR target_project_id = ?) AND status != 'broken'`,
    ).run(reason, nowIso(), projectId, projectId);
    const changed = Number(res.changes ?? 0);
    if (changed > 0) this.bumpExternalLinksRevision();
    return changed;
  }

  /** Reconciles stored external dependency statuses against live project rows without deleting links. */
  public reconcileExternalDependencies(): { updated: number; externalLinksRevision: number } {
    return this.transaction(() => {
      const links = this.listExternalDependencies();
      const projCache = new Map<string, { lineage: string | null; taskIds: Set<string>; summaryIds: Set<string>; hasPro: boolean } | null>();
      const loadProj = (projectId: string) => {
        if (projCache.has(projectId)) return projCache.get(projectId)!;
        const row = this.db.prepare('SELECT lineage, payload_json FROM projects WHERE id = ?')
          .get(projectId) as { lineage: string | null; payload_json: string } | undefined;
        if (!row) {
          projCache.set(projectId, null);
          return null;
        }
        try {
          const parsed = JSON.parse(row.payload_json) as ChronosProject;
          const plan = parsed.professionalPlan;
          const taskIds = new Set((plan?.tasks ?? []).map((t) => t.id));
          const summaryIds = new Set((plan?.tasks ?? []).flatMap((t) => (t.parentId ? [t.parentId] : [])));
          const info = { lineage: row.lineage ?? null, taskIds, summaryIds, hasPro: Boolean(plan) };
          projCache.set(projectId, info);
          return info;
        } catch {
          projCache.set(projectId, null);
          return null;
        }
      };

      let updated = 0;
      const now = nowIso();
      for (const link of links) {
        if (link.status === 'suspended') continue;
        const src = loadProj(link.sourceProjectId);
        const dst = loadProj(link.targetProjectId);
        let nextStatus: ExternalDependencyStatus = 'valid';
        let reason: string | null = null;
        if (!src) {
          nextStatus = 'broken';
          reason = `Proyecto origen '${link.sourceProjectId}' no encontrado.`;
        } else if (!dst) {
          nextStatus = 'broken';
          reason = `Proyecto destino '${link.targetProjectId}' no encontrado.`;
        } else if (!src.hasPro || !dst.hasPro) {
          nextStatus = 'broken';
          reason = 'Ambos proyectos deben usar el motor de minutos (working-minutes).';
        } else if (!src.taskIds.has(link.sourceTaskId) || src.summaryIds.has(link.sourceTaskId)) {
          nextStatus = 'broken';
          reason = `Tarea origen '${link.sourceTaskId}' inexistente o convertida en resumen.`;
        } else if (!dst.taskIds.has(link.targetTaskId) || dst.summaryIds.has(link.targetTaskId)) {
          nextStatus = 'broken';
          reason = `Tarea destino '${link.targetTaskId}' inexistente o convertida en resumen.`;
        } else if (
          (link.sourceProjectLineage && src.lineage && link.sourceProjectLineage !== src.lineage) ||
          (link.targetProjectLineage && dst.lineage && link.targetProjectLineage !== dst.lineage)
        ) {
          nextStatus = 'stale';
          reason = 'El linaje del proyecto cambió tras una restauración o reemplazo.';
        }

        // A link already marked 'broken' keeps its original diagnostic reason until it changes state
        // (reactivated, or restored to valid/stale): repeated reconciles must not churn revisions.
        if (nextStatus !== link.status || (nextStatus !== 'broken' && reason !== link.statusReason)) {
          this.db.prepare(
            'UPDATE external_dependencies SET status = ?, status_reason = ?, updated_at = ?, revision = revision + 1 WHERE id = ?',
          ).run(nextStatus, reason, now, link.id);
          updated++;
        }
      }
      const externalLinksRevision = updated > 0 ? this.bumpExternalLinksRevision() : this.getExternalLinksRevision();
      return { updated, externalLinksRevision };
    });
  }

  private loadMultiProjectInputs(projectIds?: string[]): MultiProjectInputProject[] {
    let rows: Array<{ id: string; revision: number; lineage: string | null; payload_json: string }>;
    if (projectIds && projectIds.length > 0) {
      const uniq = [...new Set(projectIds)];
      const placeholders = uniq.map(() => '?').join(',');
      rows = this.db.prepare(
        `SELECT id, revision, lineage, payload_json FROM projects WHERE id IN (${placeholders})`,
      ).all(...uniq) as Array<{ id: string; revision: number; lineage: string | null; payload_json: string }>;
    } else {
      rows = this.db.prepare(
        'SELECT id, revision, lineage, payload_json FROM projects ORDER BY updated_at DESC',
      ).all() as Array<{ id: string; revision: number; lineage: string | null; payload_json: string }>;
    }
    const out: MultiProjectInputProject[] = [];
    for (const r of rows) {
      try {
        out.push({
          projectId: r.id,
          revision: Number(r.revision ?? 1),
          lineage: r.lineage ?? null,
          project: JSON.parse(r.payload_json) as ChronosProject,
        });
      } catch {
        // Ignore corrupted row here (handled by DB diagnostics)
      }
    }
    return out;
  }

  public createExternalDependency(input: Record<string, unknown>): PortfolioResult<{ dependency: ExternalDependencyRecord; externalLinksRevision: number }> {
    const sourceProjectId = String(input.sourceProjectId ?? '').trim();
    const sourceTaskId = String(input.sourceTaskId ?? '').trim();
    const targetProjectId = String(input.targetProjectId ?? '').trim();
    const targetTaskId = String(input.targetTaskId ?? '').trim();
    const type = String(input.type ?? 'FS').toUpperCase() as ExternalDependencyType;
    const lagMinutes = input.lagMinutes !== undefined ? Number(input.lagMinutes) : 0;
    const lagBasis = String(input.lagBasis ?? 'working') as ExternalLagBasis;
    const lagCalendar = String(input.lagCalendar ?? 'source') as ExternalLagCalendar;
    const status = String(input.status ?? 'valid') as ExternalDependencyStatus;
    const notes = typeof input.notes === 'string' ? input.notes.slice(0, 500) : '';
    const id = input.id !== undefined ? String(input.id) : `xd-${randomUUID().slice(0, 12)}`;

    if (!isValidEntityId(id)) return { ok: false, status: 400, error: 'Identificador de dependencia externa no válido.' };
    if (!sourceProjectId || !sourceTaskId || !targetProjectId || !targetTaskId) {
      return { ok: false, status: 400, error: 'Origen y destino (proyecto y tarea) son obligatorios.' };
    }
    if (sourceProjectId === targetProjectId) {
      return { ok: false, status: 400, error: 'Las dependencias dentro del mismo proyecto deben crearse en su propio plan.' };
    }
    if (!VALID_EXTERNAL_DEP_TYPES.has(type)) {
      return { ok: false, status: 400, error: `Tipo de dependencia no válido: '${type}'. Use FS, SS, FF o SF.` };
    }
    if (!isValidExternalLagMinutes(lagMinutes)) {
      return { ok: false, status: 400, error: 'El desfase (lagMinutes) debe ser un entero en minutos dentro de ±10 años.' };
    }
    if (!VALID_EXTERNAL_LAG_BASES.has(lagBasis)) {
      return { ok: false, status: 400, error: "lagBasis debe ser 'working' o 'elapsed'." };
    }
    if (!VALID_EXTERNAL_LAG_CALENDARS.has(lagCalendar)) {
      return { ok: false, status: 400, error: "lagCalendar debe ser 'source' o 'target'." };
    }
    if (status !== 'valid' && status !== 'suspended') {
      return { ok: false, status: 400, error: "Al crear, el estado solo puede ser 'valid' o 'suspended'." };
    }

    return this.transaction(() => {
      if (this.db.prepare('SELECT 1 FROM external_dependencies WHERE id = ?').get(id)) {
        return { ok: false, status: 409, error: 'Ya existe una dependencia externa con ese identificador.' };
      }
      const dup = this.db.prepare(
        'SELECT id FROM external_dependencies WHERE source_project_id = ? AND source_task_id = ? AND target_project_id = ? AND target_task_id = ? AND type = ?',
      ).get(sourceProjectId, sourceTaskId, targetProjectId, targetTaskId, type) as { id: string } | undefined;
      if (dup) {
        return { ok: false, status: 409, code: 'DUPLICATE_LINK', error: `Ya existe una dependencia externa idéntica (${dup.id}).` };
      }

      const srcRow = this.db.prepare('SELECT lineage, payload_json FROM projects WHERE id = ?')
        .get(sourceProjectId) as { lineage: string | null; payload_json: string } | undefined;
      const dstRow = this.db.prepare('SELECT lineage, payload_json FROM projects WHERE id = ?')
        .get(targetProjectId) as { lineage: string | null; payload_json: string } | undefined;
      if (!srcRow) return { ok: false, status: 404, error: `Proyecto origen '${sourceProjectId}' no encontrado.` };
      if (!dstRow) return { ok: false, status: 404, error: `Proyecto destino '${targetProjectId}' no encontrado.` };

      const srcProj = JSON.parse(srcRow.payload_json) as ChronosProject;
      const dstProj = JSON.parse(dstRow.payload_json) as ChronosProject;
      if (!srcProj.professionalPlan || !dstProj.professionalPlan) {
        return { ok: false, status: 400, code: 'UNSUPPORTED_ENGINE', error: 'Ambos proyectos deben usar el motor de minutos (working-minutes) para enlazar tareas externas.' };
      }
      const srcSummaries = new Set(srcProj.professionalPlan.tasks.flatMap((t) => (t.parentId ? [t.parentId] : [])));
      const dstSummaries = new Set(dstProj.professionalPlan.tasks.flatMap((t) => (t.parentId ? [t.parentId] : [])));
      if (!srcProj.professionalPlan.tasks.some((t) => t.id === sourceTaskId) || srcSummaries.has(sourceTaskId)) {
        return { ok: false, status: 400, error: 'La tarea origen no existe o es una tarea resumen.' };
      }
      if (!dstProj.professionalPlan.tasks.some((t) => t.id === targetTaskId) || dstSummaries.has(targetTaskId)) {
        return { ok: false, status: 400, error: 'La tarea destino no existe o es una tarea resumen.' };
      }

      // Global cycle check across ALL projects & active external links
      if (status === 'valid') {
        const allInputs = this.loadMultiProjectInputs();
        const existingLinks = this.listExternalDependencies();
        const cycle = detectGlobalCycle(allInputs, existingLinks, {
          id,
          sourceProjectId,
          sourceProjectLineage: srcRow.lineage ?? null,
          sourceTaskId,
          targetProjectId,
          targetProjectLineage: dstRow.lineage ?? null,
          targetTaskId,
          type,
          lagMinutes,
          lagBasis,
          lagCalendar,
          status,
          notes,
        });
        if (cycle) {
          return { ok: false, status: 400, code: 'GLOBAL_CYCLE', error: cycle.message };
        }
      }

      const now = nowIso();
      const rec: ExternalDependencyRecord = {
        id,
        sourceProjectId,
        sourceProjectLineage: srcRow.lineage ?? null,
        sourceTaskId,
        targetProjectId,
        targetProjectLineage: dstRow.lineage ?? null,
        targetTaskId,
        type,
        lagMinutes,
        lagBasis,
        lagCalendar,
        status,
        statusReason: null,
        notes,
        createdAt: now,
        updatedAt: now,
        revision: 1,
      };
      this.db.prepare(
        `INSERT INTO external_dependencies (
          id, source_project_id, source_project_lineage, source_task_id,
          target_project_id, target_project_lineage, target_task_id,
          type, lag_minutes, lag_basis, lag_calendar, status, status_reason,
          notes, created_at, updated_at, revision
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        rec.id, rec.sourceProjectId, rec.sourceProjectLineage, rec.sourceTaskId,
        rec.targetProjectId, rec.targetProjectLineage, rec.targetTaskId,
        rec.type, rec.lagMinutes, rec.lagBasis, rec.lagCalendar, rec.status, rec.statusReason,
        rec.notes, rec.createdAt, rec.updatedAt, rec.revision,
      );
      this.recordHistory(
        'create-external-dependency',
        'batch',
        rec.id,
        `Dependencia externa creada: ${rec.sourceProjectId}.${rec.sourceTaskId} ${rec.type} ${rec.targetProjectId}.${rec.targetTaskId}`,
        null,
        rec,
        false,
      );
      const externalLinksRevision = this.bumpExternalLinksRevision();
      return { ok: true, data: { dependency: rec, externalLinksRevision } };
    });
  }

  public updateExternalDependency(id: string, input: Record<string, unknown>): PortfolioResult<{ dependency: ExternalDependencyRecord; externalLinksRevision: number }> {
    return this.transaction(() => {
      const row = this.db.prepare('SELECT * FROM external_dependencies WHERE id = ?').get(id) as Record<string, unknown> | undefined;
      if (!row) return { ok: false, status: 404, error: 'Dependencia externa no encontrada.' };
      const before = mapExternalDep(row);
      if (input.expectedRevision !== undefined && Number(input.expectedRevision) !== before.revision) {
        return { ok: false, status: 409, code: 'STALE_REVISION', error: 'La dependencia externa fue modificada por otra operación.' };
      }

      const type = (input.type !== undefined ? String(input.type).toUpperCase() : before.type) as ExternalDependencyType;
      const lagMinutes = input.lagMinutes !== undefined ? Number(input.lagMinutes) : before.lagMinutes;
      const lagBasis = (input.lagBasis !== undefined ? String(input.lagBasis) : before.lagBasis) as ExternalLagBasis;
      const lagCalendar = (input.lagCalendar !== undefined ? String(input.lagCalendar) : before.lagCalendar) as ExternalLagCalendar;
      const status = (input.status !== undefined ? String(input.status) : before.status) as ExternalDependencyStatus;
      const notes = input.notes !== undefined ? String(input.notes).slice(0, 500) : before.notes;

      if (!VALID_EXTERNAL_DEP_TYPES.has(type)) return { ok: false, status: 400, error: 'Tipo de dependencia no válido.' };
      if (!isValidExternalLagMinutes(lagMinutes)) return { ok: false, status: 400, error: 'Desfase fuera de rango.' };
      if (!VALID_EXTERNAL_LAG_BASES.has(lagBasis)) return { ok: false, status: 400, error: 'lagBasis no válido.' };
      if (!VALID_EXTERNAL_LAG_CALENDARS.has(lagCalendar)) return { ok: false, status: 400, error: 'lagCalendar no válido.' };
      if (!VALID_EXTERNAL_DEP_STATUSES.has(status)) return { ok: false, status: 400, error: 'Estado de enlace no válido.' };

      // If reactivating a stale/valid link, re-check lineage match, task existence, and global cycles
      let srcLineage = before.sourceProjectLineage;
      let dstLineage = before.targetProjectLineage;
      let statusReason = input.status === 'valid' ? null : before.statusReason;
      if (status === 'valid') {
        const srcRow = this.db.prepare('SELECT lineage, payload_json FROM projects WHERE id = ?').get(before.sourceProjectId) as { lineage: string | null; payload_json: string } | undefined;
        const dstRow = this.db.prepare('SELECT lineage, payload_json FROM projects WHERE id = ?').get(before.targetProjectId) as { lineage: string | null; payload_json: string } | undefined;
        if (!srcRow || !dstRow) {
          return { ok: false, status: 400, error: 'No se puede activar: falta el proyecto de origen o destino.' };
        }
        if (input.reconfirmLineage === true) {
          srcLineage = srcRow.lineage ?? null;
          dstLineage = dstRow.lineage ?? null;
        } else {
          const srcMismatch = Boolean(before.sourceProjectLineage && srcRow.lineage && before.sourceProjectLineage !== srcRow.lineage);
          const dstMismatch = Boolean(before.targetProjectLineage && dstRow.lineage && before.targetProjectLineage !== dstRow.lineage);
          if (srcMismatch || dstMismatch) {
            return {
              ok: false,
              status: 409,
              code: 'LINEAGE_MISMATCH',
              error: 'El linaje de un proyecto cambió (restauración o reemplazo). Reactive el enlace con reconfirmLineage para confirmar el nuevo vínculo.',
            };
          }
        }
        const taskProblem = (payloadJson: string, taskId: string): string | null => {
          try {
            const parsed = JSON.parse(payloadJson) as ChronosProject;
            const plan = parsed.professionalPlan;
            if (!plan) return 'no usa el motor de minutos';
            const summaries = new Set(plan.tasks.flatMap((t) => (t.parentId ? [t.parentId] : [])));
            if (!plan.tasks.some((t) => t.id === taskId) || summaries.has(taskId)) return 'la tarea ya no existe o es una tarea resumen';
            return null;
          } catch {
            return 'el proyecto almacenado no se puede leer';
          }
        };
        const srcProblem = taskProblem(srcRow.payload_json, before.sourceTaskId);
        const dstProblem = taskProblem(dstRow.payload_json, before.targetTaskId);
        if (srcProblem || dstProblem) {
          return {
            ok: false,
            status: 400,
            code: 'BROKEN_LINK',
            error: `No se puede activar: origen ${srcProblem ?? 'correcto'}; destino ${dstProblem ?? 'correcto'}. Reasigne o elimine el enlace.`,
          };
        }
        const allInputs = this.loadMultiProjectInputs();
        const existingLinks = this.listExternalDependencies();
        const cycle = detectGlobalCycle(allInputs, existingLinks, {
          id: before.id,
          sourceProjectId: before.sourceProjectId,
          sourceProjectLineage: srcLineage,
          sourceTaskId: before.sourceTaskId,
          targetProjectId: before.targetProjectId,
          targetProjectLineage: dstLineage,
          targetTaskId: before.targetTaskId,
          type,
          lagMinutes,
          lagBasis,
          lagCalendar,
          status: 'valid',
          notes,
        });
        if (cycle) {
          return { ok: false, status: 400, code: 'GLOBAL_CYCLE', error: cycle.message };
        }
      }

      const after: ExternalDependencyRecord = {
        ...before,
        sourceProjectLineage: srcLineage,
        targetProjectLineage: dstLineage,
        type,
        lagMinutes,
        lagBasis,
        lagCalendar,
        status,
        statusReason,
        notes,
        updatedAt: nowIso(),
        revision: before.revision + 1,
      };
      this.db.prepare(
        `UPDATE external_dependencies
         SET source_project_lineage=?, target_project_lineage=?, type=?, lag_minutes=?, lag_basis=?, lag_calendar=?, status=?, status_reason=?, notes=?, updated_at=?, revision=?
         WHERE id=?`,
      ).run(
        after.sourceProjectLineage, after.targetProjectLineage, after.type, after.lagMinutes,
        after.lagBasis, after.lagCalendar, after.status, after.statusReason, after.notes,
        after.updatedAt, after.revision, after.id,
      );
      const externalLinksRevision = this.bumpExternalLinksRevision();
      return { ok: true, data: { dependency: after, externalLinksRevision } };
    });
  }

  public deleteExternalDependency(id: string): PortfolioResult<{ deletedId: string; externalLinksRevision: number }> {
    return this.transaction(() => {
      const existing = this.getExternalDependency(id);
      if (!existing) return { ok: false, status: 404, error: 'Dependencia externa no encontrada.' };
      this.db.prepare('DELETE FROM external_dependencies WHERE id = ?').run(id);
      this.recordHistory(
        'delete-external-dependency',
        'batch',
        id,
        `Dependencia externa eliminada: ${existing.sourceProjectId}.${existing.sourceTaskId} ${existing.type} ${existing.targetProjectId}.${existing.targetTaskId}`,
        existing,
        null,
        false,
      );
      const externalLinksRevision = this.bumpExternalLinksRevision();
      return { ok: true, data: { deletedId: id, externalLinksRevision } };
    });
  }

  public computeMultiProjectSchedule(
    projectIds?: string[],
    options: MultiProjectScheduleOptions = {},
  ): MultiProjectScheduleResult {
    this.reconcileExternalDependencies();
    const inputs = this.loadMultiProjectInputs(projectIds);
    const links = this.listExternalDependencies();
    return scheduleMultiProject(inputs, links, options);
  }

  public computeMultiProjectProposal(
    projectIds?: string[],
    options: MultiProjectScheduleOptions = {},
  ): MultiProjectProposal {
    this.reconcileExternalDependencies();
    const inputs = this.loadMultiProjectInputs(projectIds);
    const links = this.listExternalDependencies();
    return buildMultiProjectProposal(
      inputs,
      links,
      {
        proposalId: `prop-${randomUUID().slice(0, 12)}`,
        structureRevision: this.getStructureRevision(),
        externalLinksRevision: this.getExternalLinksRevision(),
      },
      options,
    );
  }

  // -------------------------------------------------------------------------
  // CHR-206-C C4: Global leveling snapshots, proposals & revisions
  // -------------------------------------------------------------------------

  /** Revision vector a global leveling proposal is computed against (stale proposals are discarded). */
  public getLevelingRevisions(): LevelingRevisionSnapshot {
    return {
      structureRevision: this.getStructureRevision(),
      externalLinksRevision: this.getExternalLinksRevision(),
      poolsRevision: this.getPoolsRevision(),
      resourceLinksRevision: this.getResourceLinksRevision(),
    };
  }

  /**
   * Deterministic organizational priority contexts for the global leveler:
   * portfolio levelingPriority -> portfolioPriority, program levelingPriority -> programPriority,
   * membership levelingPriority -> projectPriority. A project with several memberships keeps the
   * strongest context (portfolio, then program, then membership priority); ties keep the first seen.
   */
  public derivePriorityContexts(): Record<string, ProjectPriorityContext> {
    const tree = this.getTree();
    const portfolioById = new Map(tree.portfolios.map((p) => [p.id, p]));
    const programById = new Map(tree.programs.map((g) => [g.id, g]));
    const out: Record<string, ProjectPriorityContext> = {};
    for (const m of tree.memberships) {
      const portfolio = portfolioById.get(m.portfolioId);
      const program = m.programId ? programById.get(m.programId) : undefined;
      const ctx: ProjectPriorityContext = {
        portfolioPriority: portfolio ? portfolio.levelingPriority : 0,
        programPriority: program ? program.levelingPriority : 0,
        projectPriority: m.levelingPriority,
      };
      const prev = out[m.projectId];
      if (!prev) { out[m.projectId] = ctx; continue; }
      const better = ((ctx.portfolioPriority ?? 0) - (prev.portfolioPriority ?? 0))
        || ((ctx.programPriority ?? 0) - (prev.programPriority ?? 0))
        || ((ctx.projectPriority ?? 0) - (prev.projectPriority ?? 0));
      if (better > 0) out[m.projectId] = ctx;
    }
    return out;
  }

  /** Validates and bounds a client-supplied partial leveling policy. Unknown keys are ignored. */
  private sanitizeGlobalLevelingPolicy(raw: unknown): { ok: true; policy: Partial<GlobalLevelingPolicy> } | { ok: false; error: string } {
    if (raw === undefined || raw === null) return { ok: true, policy: {} };
    if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'policy debe ser un objeto.' };
    const r = raw as Record<string, unknown>;
    const policy: Partial<GlobalLevelingPolicy> = {};
    const bad = (error: string) => ({ ok: false as const, error });
    if (r.direction !== undefined) {
      if (r.direction !== 'auto' && r.direction !== 'forward') {
        return bad("policy.direction solo admite 'auto' o 'forward'; la dirección inversa o mixta no está soportada por la nivelación global.");
      }
      policy.direction = r.direction;
    }
    for (const key of ['respectPriority', 'allowSplits', 'protectManual', 'protectHardConstraints', 'evaluateAlternatives'] as const) {
      if (r[key] !== undefined) {
        if (typeof r[key] !== 'boolean') return bad(`policy.${key} debe ser booleano.`);
        policy[key] = r[key] as boolean;
      }
    }
    if (r.splitVsDelay !== undefined) {
      if (r.splitVsDelay !== 'delay-first' && r.splitVsDelay !== 'split-first') {
        return bad("policy.splitVsDelay solo admite 'delay-first' o 'split-first'.");
      }
      policy.splitVsDelay = r.splitVsDelay;
    }
    if (r.maxSplitsPerTask !== undefined) {
      if (!Number.isInteger(r.maxSplitsPerTask) || (r.maxSplitsPerTask as number) < 0 || (r.maxSplitsPerTask as number) > 10) {
        return bad('policy.maxSplitsPerTask debe ser un entero entre 0 y 10.');
      }
      policy.maxSplitsPerTask = r.maxSplitsPerTask as number;
    }
    if (r.minSegmentMinutes !== undefined) {
      if (!Number.isInteger(r.minSegmentMinutes) || (r.minSegmentMinutes as number) < 0 || (r.minSegmentMinutes as number) > 100000) {
        return bad('policy.minSegmentMinutes debe ser un entero no negativo.');
      }
      policy.minSegmentMinutes = r.minSegmentMinutes as number;
    }
    if (r.minGapMinutes !== undefined) {
      if (!Number.isInteger(r.minGapMinutes) || (r.minGapMinutes as number) < 0 || (r.minGapMinutes as number) > 100000) {
        return bad('policy.minGapMinutes debe ser un entero no negativo.');
      }
      policy.minGapMinutes = r.minGapMinutes as number;
    }
    if (r.timeBudgetMs !== undefined) {
      if (!Number.isInteger(r.timeBudgetMs) || (r.timeBudgetMs as number) < 1 || (r.timeBudgetMs as number) > 120000) {
        return bad('policy.timeBudgetMs debe ser un entero entre 1 y 120000 ms.');
      }
      policy.timeBudgetMs = r.timeBudgetMs as number;
    }
    if (r.maxSteps !== undefined) {
      if (r.maxSteps !== null && (!Number.isInteger(r.maxSteps) || (r.maxSteps as number) < 1 || (r.maxSteps as number) > 2000000)) {
        return bad('policy.maxSteps debe ser null o un entero entre 1 y 2000000.');
      }
      policy.maxSteps = r.maxSteps as number | null;
    }
    if (r.maxRounds !== undefined) {
      if (!Number.isInteger(r.maxRounds) || (r.maxRounds as number) < 1 || (r.maxRounds as number) > 20) {
        return bad('policy.maxRounds debe ser un entero entre 1 y 20.');
      }
      policy.maxRounds = r.maxRounds as number;
    }
    if (r.maxAttempts !== undefined) {
      if (!Number.isInteger(r.maxAttempts) || (r.maxAttempts as number) < 1 || (r.maxAttempts as number) > 10) {
        return bad('policy.maxAttempts debe ser un entero entre 1 y 10.');
      }
      policy.maxAttempts = r.maxAttempts as number;
    }
    if (r.protectedProjectIds !== undefined) {
      if (!Array.isArray(r.protectedProjectIds) || r.protectedProjectIds.length > 200 || r.protectedProjectIds.some((x) => typeof x !== 'string' || !x)) {
        return bad('policy.protectedProjectIds debe ser una lista de hasta 200 identificadores.');
      }
      policy.protectedProjectIds = [...new Set(r.protectedProjectIds as string[])];
    }
    if (r.protectedTaskKeys !== undefined) {
      if (!Array.isArray(r.protectedTaskKeys) || r.protectedTaskKeys.length > 1000 || r.protectedTaskKeys.some((x) => typeof x !== 'string' || !x)) {
        return bad('policy.protectedTaskKeys debe ser una lista de hasta 1000 claves cualificadas.');
      }
      policy.protectedTaskKeys = [...new Set(r.protectedTaskKeys as string[])];
    }
    if (r.window !== undefined) {
      if (r.window === null) {
        policy.window = null;
      } else {
        const w = r.window as Record<string, unknown> | null;
        if (typeof w !== 'object' || w === null || !Number.isFinite(w.start) || !Number.isFinite(w.end) || Number(w.end) <= Number(w.start)) {
          return bad('policy.window debe ser null o un intervalo { start, end } con end > start.');
        }
        policy.window = { start: Number(w.start), end: Number(w.end) } as Interval;
      }
    }
    return { ok: true, policy };
  }

  /**
   * Builds a plain (structured-cloneable) GlobalLevelingInput snapshot plus the revision vector it
   * was taken against. External dependencies and resource links are reconciled first so broken or
   * stale references are reported honestly instead of silently reusing old capacity.
   */
  public prepareGlobalLeveling(
    projectIds?: string[],
    options: { policy?: unknown; nowIso?: string } = {},
  ): PortfolioResult<{ input: GlobalLevelingInput; revisions: LevelingRevisionSnapshot }> {
    const policyCheck = this.sanitizeGlobalLevelingPolicy(options.policy);
    if (!policyCheck.ok) return { ok: false, status: 400, code: 'INVALID_POLICY', error: policyCheck.error };
    if (options.nowIso !== undefined && (typeof options.nowIso !== 'string' || !isValidIsoDateOrNull(options.nowIso))) {
      return { ok: false, status: 400, error: 'nowIso no es una fecha ISO válida.' };
    }
    if (projectIds !== undefined && (!Array.isArray(projectIds) || projectIds.length > 500 || projectIds.some((id) => typeof id !== 'string' || !id))) {
      return { ok: false, status: 400, error: 'projectIds debe ser una lista de hasta 500 identificadores.' };
    }
    this.reconcileExternalDependencies();
    this.reconcileResourceLinks();
    const inputs = this.loadMultiProjectInputs(projectIds && projectIds.length > 0 ? projectIds : undefined);
    const revisions = this.getLevelingRevisions();
    const input: GlobalLevelingInput = {
      projects: inputs,
      externalLinks: this.listExternalDependencies(),
      pools: this.listPools(),
      sharedResources: this.listSharedResources(),
      poolGroups: this.listPoolGroups(),
      resourceLinks: this.listResourceLinks(),
      policy: policyCheck.policy,
      priorityContexts: this.derivePriorityContexts(),
      nowIso: options.nowIso,
    };
    return { ok: true, data: { input, revisions } };
  }

  /** Synchronous global proposal (never mutates stored projects, pools or links). */
  public computeGlobalLevelingProposal(
    projectIds?: string[],
    options: { policy?: unknown; nowIso?: string; runId?: string } = {},
  ): PortfolioResult<{ result: GlobalLevelingResult; revisions: LevelingRevisionSnapshot }> {
    const prepared = this.prepareGlobalLeveling(projectIds, { policy: options.policy, nowIso: options.nowIso });
    if (!prepared.ok) return prepared;
    const result = levelGlobalSharedResources({ ...prepared.data.input, runId: options.runId });
    return { ok: true, data: { result, revisions: prepared.data.revisions } };
  }

  /**
   * Read-only global capacity analytics across every linked project using the authoritative
   * pool projection + C2 sparse interval sweep (never mutates state).
   */
  public computePoolAnalytics(options: {
    projectIds?: string[];
    poolIds?: string[];
    scale?: 'hour' | 'day' | 'week' | 'month';
    window?: Interval;
  } = {}): PortfolioResult<{ analytics: SharedPoolAnalyticsResult; revisions: LevelingRevisionSnapshot }> {
    const revisions = this.getLevelingRevisions();
    const allInputs = this.loadMultiProjectInputs(options.projectIds).filter((p) => p.project.professionalPlan !== undefined);
    const pools = this.listPools().filter((p) => !options.poolIds?.length || options.poolIds.includes(p.id));
    const allowedPoolIds = new Set(pools.map((p) => p.id));
    const sharedResources = this.listSharedResources().filter((r) => allowedPoolIds.has(r.poolId));
    const poolGroups = this.listPoolGroups().filter((g) => allowedPoolIds.has(g.poolId));
    const resourceLinks = this.listResourceLinks().filter((l) => allowedPoolIds.has(l.poolId));
    const externalLinks = this.listExternalDependencies();
    const effective = buildEffectiveProjects(allInputs, pools, sharedResources, resourceLinks);
    const schedule = scheduleMultiProject(effective.projects, externalLinks, { strictLinks: false });
    const analyticsProjects = buildAnalyticsProjects(effective.projects, schedule);
    const analytics = computeSharedPoolAnalytics({
      projects: analyticsProjects,
      pools,
      resources: sharedResources,
      groups: poolGroups,
      links: analyticsLinksFor(resourceLinks),
      scale: options.scale ?? 'day',
      window: options.window,
    });
    return { ok: true, data: { analytics, revisions } };
  }

  // -------------------------------------------------------------------------
  // CHR-206-C: Shared resource pools, permanent identities, pool RBS & links
  // -------------------------------------------------------------------------

  private validatedCalendars(input: unknown): { ok: true; calendars: MinuteCalendar[] } | { ok: false; error: string } {
    if (!Array.isArray(input) || input.length === 0 || input.length > 12) {
      return { ok: false, error: 'El pool requiere entre 1 y 12 calendarios válidos.' };
    }
    const calendars: MinuteCalendar[] = [];
    const seen = new Set<string>();
    for (const raw of input) {
      const problem = validateMinuteCalendar(raw);
      if (problem) return { ok: false, error: problem };
      const cal = raw as MinuteCalendar;
      if (seen.has(cal.id)) return { ok: false, error: `Calendario duplicado en el pool: '${cal.id}'.` };
      seen.add(cal.id);
      calendars.push({
        id: cal.id,
        name: cal.name,
        week: cal.week.map((day) => day.map((s) => ({ start: s.start, end: s.end }))),
        exceptions: cal.exceptions.map((ex) => ({ date: ex.date, shifts: ex.shifts.map((s) => ({ start: s.start, end: s.end })), label: ex.label })),
      });
    }
    return { ok: true, calendars };
  }

  public listPools(filters: { portfolioId?: string } = {}): ResourcePoolRecord[] {
    const rows = filters.portfolioId
      ? this.db.prepare('SELECT * FROM resource_pools WHERE portfolio_id = ? ORDER BY name COLLATE NOCASE, id').all(filters.portfolioId) as Array<Record<string, unknown>>
      : this.db.prepare('SELECT * FROM resource_pools ORDER BY portfolio_id, name COLLATE NOCASE, id').all() as Array<Record<string, unknown>>;
    return rows.map(mapPool);
  }

  public getPool(id: string): ResourcePoolRecord | null {
    const row = this.db.prepare('SELECT * FROM resource_pools WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? mapPool(row) : null;
  }

  public createPool(input: Record<string, unknown>): PortfolioResult<{ pool: ResourcePoolRecord; poolsRevision: number }> {
    const portfolioId = String(input.portfolioId ?? '').trim();
    const id = input.id !== undefined ? String(input.id) : `pool-${randomUUID().slice(0, 12)}`;
    const name = typeof input.name === 'string' ? input.name.trim().slice(0, 160) : '';
    const description = typeof input.description === 'string' ? input.description.slice(0, 2000) : '';
    if (!isValidEntityId(id)) return { ok: false, status: 400, error: 'Identificador de pool no válido.' };
    if (!portfolioId) return { ok: false, status: 400, error: 'portfolioId es obligatorio: un pool pertenece a una cartera.' };
    if (!name) return { ok: false, status: 400, error: 'El nombre del pool es obligatorio.' };
    const timeZone = input.timeZone !== undefined ? String(input.timeZone) : 'UTC';
    if (!isValidTimeZone(timeZone)) return { ok: false, status: 400, error: 'Zona horaria IANA del pool no válida.' };
    if (input.archived !== undefined && typeof input.archived !== 'boolean') return { ok: false, status: 400, error: 'archived debe ser booleano.' };
    const calCheck = input.calendars !== undefined
      ? this.validatedCalendars(input.calendars)
      : { ok: true as const, calendars: [defaultPoolCalendar()] };
    if (!calCheck.ok) return { ok: false, status: 400, error: calCheck.error };
    const calendarId = input.calendarId !== undefined ? String(input.calendarId) : calCheck.calendars[0]!.id;
    if (!calCheck.calendars.some((c) => c.id === calendarId)) {
      return { ok: false, status: 400, error: 'calendarId debe referenciar un calendario del pool.' };
    }
    return this.transaction(() => {
      if (!this.db.prepare('SELECT 1 FROM portfolios WHERE id = ?').get(portfolioId)) {
        return { ok: false, status: 404, error: 'Cartera no encontrada para el pool.' };
      }
      if (this.db.prepare('SELECT 1 FROM resource_pools WHERE id = ?').get(id)) {
        return { ok: false, status: 409, code: 'POOL_EXISTS', error: `Ya existe un pool con id '${id}'.` };
      }
      const now = nowIso();
      const rec: ResourcePoolRecord = {
        id, portfolioId, name, description, timeZone, calendarId, calendars: calCheck.calendars,
        archived: input.archived === true, createdAt: now, updatedAt: now, revision: 1,
      };
      this.db.prepare(
        `INSERT INTO resource_pools (id, portfolio_id, name, description, time_zone, calendar_id, calendars_json, archived, created_at, updated_at, revision)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(rec.id, rec.portfolioId, rec.name, rec.description, rec.timeZone, rec.calendarId, JSON.stringify(rec.calendars), rec.archived ? 1 : 0, rec.createdAt, rec.updatedAt, rec.revision);
      this.recordHistory('create-resource-pool', 'batch', rec.id, `Pool de recursos creado: ${rec.name}`, null, rec, false);
      const poolsRevision = this.bumpPoolsRevision();
      return { ok: true, data: { pool: rec, poolsRevision } };
    });
  }

  public updatePool(id: string, input: Record<string, unknown>): PortfolioResult<{ pool: ResourcePoolRecord; poolsRevision: number }> {
    return this.transaction(() => {
      const before = this.getPool(id);
      if (!before) return { ok: false, status: 404, error: 'Pool de recursos no encontrado.' };
      if (input.expectedRevision !== undefined && Number(input.expectedRevision) !== before.revision) {
        return { ok: false, status: 409, code: 'STALE_REVISION', error: 'El pool fue modificado por otra operación.' };
      }
      const name = input.name !== undefined ? String(input.name).trim().slice(0, 160) : before.name;
      if (!name) return { ok: false, status: 400, error: 'El nombre del pool es obligatorio.' };
      const description = input.description !== undefined ? String(input.description).slice(0, 2000) : before.description;
      const archived = input.archived !== undefined ? input.archived === true : before.archived;
      const timeZone = input.timeZone !== undefined ? String(input.timeZone) : before.timeZone;
      if (!isValidTimeZone(timeZone)) return { ok: false, status: 400, error: 'Zona horaria IANA no válida.' };
      let calendars = before.calendars;
      if (input.calendars !== undefined) {
        const check = this.validatedCalendars(input.calendars);
        if (!check.ok) return { ok: false, status: 400, error: check.error };
        calendars = check.calendars;
      }
      const calendarId = input.calendarId !== undefined ? String(input.calendarId) : before.calendarId;
      if (!calendars.some((c) => c.id === calendarId)) {
        return { ok: false, status: 400, error: 'calendarId debe referenciar un calendario del pool.' };
      }
      // Resources explicitly referencing a removed calendar must be reassigned first.
      const removedIds = before.calendars.map((c) => c.id).filter((cid) => !calendars.some((c) => c.id === cid));
      for (const cid of removedIds) {
        const used = this.db.prepare('SELECT id FROM pool_resources WHERE pool_id = ? AND calendar_id = ? LIMIT 1').get(id, cid) as { id: string } | undefined;
        if (used) return { ok: false, status: 409, code: 'CALENDAR_IN_USE', error: `El calendario '${cid}' está en uso por el recurso '${used.id}'.` };
      }
      const after: ResourcePoolRecord = {
        ...before, name, description, archived, timeZone, calendarId, calendars, updatedAt: nowIso(), revision: before.revision + 1,
      };
      this.db.prepare(
        `UPDATE resource_pools SET name=?, description=?, archived=?, time_zone=?, calendar_id=?, calendars_json=?, updated_at=?, revision=? WHERE id=?`,
      ).run(after.name, after.description, after.archived ? 1 : 0, after.timeZone, after.calendarId, JSON.stringify(after.calendars), after.updatedAt, after.revision, id);
      this.recordHistory('update-resource-pool', 'batch', id, `Pool actualizado: ${after.name}`, before, after, false);
      const poolsRevision = this.bumpPoolsRevision();
      return { ok: true, data: { pool: after, poolsRevision } };
    });
  }

  public deletePool(id: string, confirm = false): PortfolioResult<{ deletedId: string; poolsRevision: number }> {
    if (!confirm) return { ok: false, status: 400, error: 'Eliminar un pool requiere confirmación explícita.' };
    return this.transaction(() => {
      const before = this.getPool(id);
      if (!before) return { ok: false, status: 404, error: 'Pool de recursos no encontrado.' };
      const resCount = Number((this.db.prepare('SELECT COUNT(*) AS n FROM pool_resources WHERE pool_id = ?').get(id) as { n: number }).n);
      const groupCount = Number((this.db.prepare('SELECT COUNT(*) AS n FROM pool_resource_groups WHERE pool_id = ?').get(id) as { n: number }).n);
      const linkCount = Number((this.db.prepare('SELECT COUNT(*) AS n FROM resource_links WHERE pool_id = ?').get(id) as { n: number }).n);
      if (resCount > 0 || groupCount > 0 || linkCount > 0) {
        return {
          ok: false, status: 409, code: 'POOL_NOT_EMPTY',
          error: `No se puede eliminar el pool: contiene ${resCount} recurso(s), ${groupCount} grupo(s) y ${linkCount} enlace(s). Elimine o desvincule primero para proteger referencias.`,
        };
      }
      this.db.prepare('DELETE FROM resource_pools WHERE id = ?').run(id);
      this.recordHistory('delete-resource-pool', 'batch', id, `Pool eliminado: ${before.name}`, before, null, false);
      const poolsRevision = this.bumpPoolsRevision();
      return { ok: true, data: { deletedId: id, poolsRevision } };
    });
  }

  public listPoolGroups(poolId?: string): PoolResourceGroupRecord[] {
    const rows = poolId
      ? this.db.prepare('SELECT * FROM pool_resource_groups WHERE pool_id = ? ORDER BY sort_order, name COLLATE NOCASE, id').all(poolId) as Array<Record<string, unknown>>
      : this.db.prepare('SELECT * FROM pool_resource_groups ORDER BY pool_id, sort_order, name COLLATE NOCASE, id').all() as Array<Record<string, unknown>>;
    return rows.map(mapPoolGroup);
  }

  public createPoolGroup(input: Record<string, unknown>): PortfolioResult<{ group: PoolResourceGroupRecord; poolsRevision: number }> {
    const poolId = String(input.poolId ?? '').trim();
    const id = input.id !== undefined ? String(input.id) : `pg-${randomUUID().slice(0, 10)}`;
    const name = typeof input.name === 'string' ? input.name.trim().slice(0, 120) : '';
    const parentId = input.parentId !== undefined && input.parentId !== null && input.parentId !== '' ? String(input.parentId) : null;
    if (!isValidEntityId(id)) return { ok: false, status: 400, error: 'Identificador de grupo de pool no válido.' };
    if (!poolId) return { ok: false, status: 400, error: 'poolId es obligatorio.' };
    if (!name) return { ok: false, status: 400, error: 'El nombre del grupo es obligatorio.' };
    if (input.order !== undefined && (!Number.isFinite(Number(input.order)) || !Number.isInteger(Number(input.order)))) {
      return { ok: false, status: 400, error: 'order debe ser entero.' };
    }
    return this.transaction(() => {
      if (!this.getPool(poolId)) return { ok: false, status: 404, error: 'Pool no encontrado.' };
      if (this.db.prepare('SELECT 1 FROM pool_resource_groups WHERE id = ?').get(id)) {
        return { ok: false, status: 409, error: `Ya existe un grupo de pool con id '${id}'.` };
      }
      if (parentId) {
        const parent = this.db.prepare('SELECT id, pool_id FROM pool_resource_groups WHERE id = ?').get(parentId) as { id: string; pool_id: string } | undefined;
        if (!parent) return { ok: false, status: 404, error: 'Grupo padre no encontrado.' };
        if (parent.pool_id !== poolId) return { ok: false, status: 400, error: 'El grupo padre pertenece a otro pool.' };
      }
      const rec: PoolResourceGroupRecord = {
        id, poolId, parentId, name,
        code: typeof input.code === 'string' ? input.code.trim().slice(0, 80) : '',
        category: typeof input.category === 'string' ? input.category.trim().slice(0, 120) : '',
        order: input.order !== undefined ? Number(input.order) : 0,
        notes: typeof input.notes === 'string' ? input.notes.slice(0, 2000) : '',
      };
      this.db.prepare(
        'INSERT INTO pool_resource_groups (id, pool_id, parent_id, name, code, category, sort_order, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(rec.id, rec.poolId, rec.parentId, rec.name, rec.code, rec.category, rec.order, rec.notes);
      this.recordHistory('create-pool-group', 'batch', rec.id, `Grupo RBS de pool creado: ${rec.name}`, null, rec, false);
      const poolsRevision = this.bumpPoolsRevision();
      return { ok: true, data: { group: rec, poolsRevision } };
    });
  }

  public updatePoolGroup(id: string, input: Record<string, unknown>): PortfolioResult<{ group: PoolResourceGroupRecord; poolsRevision: number }> {
    return this.transaction(() => {
      const row = this.db.prepare('SELECT * FROM pool_resource_groups WHERE id = ?').get(id) as Record<string, unknown> | undefined;
      if (!row) return { ok: false, status: 404, error: 'Grupo de pool no encontrado.' };
      const before = mapPoolGroup(row);
      const parentProvided = input.parentId !== undefined;
      const parentId = parentProvided
        ? (input.parentId === null || input.parentId === '' ? null : String(input.parentId))
        : before.parentId;
      if (parentId) {
        const parent = this.db.prepare('SELECT id, pool_id FROM pool_resource_groups WHERE id = ?').get(parentId) as { id: string; pool_id: string } | undefined;
        if (!parent) return { ok: false, status: 404, error: 'Grupo padre no encontrado.' };
        if (parent.pool_id !== before.poolId) return { ok: false, status: 400, error: 'El grupo padre pertenece a otro pool.' };
        const groups = this.listPoolGroups(before.poolId);
        if (wouldCreatePoolGroupCycle(groups, id, parentId)) {
          return { ok: false, status: 400, code: 'GROUP_CYCLE', error: 'La reubicación crearía un ciclo en la jerarquía RBS del pool.' };
        }
      }
      if (input.order !== undefined && !Number.isInteger(Number(input.order))) return { ok: false, status: 400, error: 'order debe ser entero.' };
      const name = input.name !== undefined ? String(input.name).trim().slice(0, 120) : before.name;
      if (!name) return { ok: false, status: 400, error: 'El nombre del grupo es obligatorio.' };
      const after: PoolResourceGroupRecord = {
        ...before, parentId, name,
        code: input.code !== undefined ? String(input.code).trim().slice(0, 80) : before.code,
        category: input.category !== undefined ? String(input.category).trim().slice(0, 120) : before.category,
        order: input.order !== undefined ? Number(input.order) : before.order,
        notes: input.notes !== undefined ? String(input.notes).slice(0, 2000) : before.notes,
      };
      this.db.prepare('UPDATE pool_resource_groups SET parent_id=?, name=?, code=?, category=?, sort_order=?, notes=? WHERE id=?')
        .run(after.parentId, after.name, after.code, after.category, after.order, after.notes, id);
      this.recordHistory('update-pool-group', 'batch', id, `Grupo RBS de pool actualizado: ${after.name}`, before, after, false);
      const poolsRevision = this.bumpPoolsRevision();
      return { ok: true, data: { group: after, poolsRevision } };
    });
  }

  public deletePoolGroup(id: string, strategy: 'reparent' | 'ungroup' = 'reparent'): PortfolioResult<{ deletedId: string; affectedGroups: number; affectedResources: number; poolsRevision: number }> {
    return this.transaction(() => {
      const row = this.db.prepare('SELECT * FROM pool_resource_groups WHERE id = ?').get(id) as Record<string, unknown> | undefined;
      if (!row) return { ok: false, status: 404, error: 'Grupo de pool no encontrado.' };
      const before = mapPoolGroup(row);
      const nextParent = strategy === 'ungroup' ? null : before.parentId;
      const childRes = this.db.prepare('UPDATE pool_resource_groups SET parent_id = ? WHERE parent_id = ?').run(nextParent, id);
      const resRes = this.db.prepare('UPDATE pool_resources SET group_id = ? WHERE group_id = ? AND pool_id = ?').run(nextParent, id, before.poolId);
      this.db.prepare('DELETE FROM pool_resource_groups WHERE id = ?').run(id);
      this.recordHistory('delete-pool-group', 'batch', id, `Grupo RBS de pool eliminado: ${before.name}`, before, null, false);
      const poolsRevision = this.bumpPoolsRevision();
      return {
        ok: true,
        data: { deletedId: id, affectedGroups: Number(childRes.changes ?? 0), affectedResources: Number(resRes.changes ?? 0), poolsRevision },
      };
    });
  }

  public listSharedResources(filters: { poolId?: string; status?: SharedResourceStatus } = {}): SharedResourceRecord[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filters.poolId) { clauses.push('pool_id = ?'); params.push(filters.poolId); }
    if (filters.status) { clauses.push('status = ?'); params.push(filters.status); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.prepare(`SELECT * FROM pool_resources ${where} ORDER BY pool_id, name COLLATE NOCASE, id`).all(...params) as Array<Record<string, unknown>>;
    return rows.map(mapSharedResource);
  }

  public getSharedResource(id: string): SharedResourceRecord | null {
    const row = this.db.prepare('SELECT * FROM pool_resources WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? mapSharedResource(row) : null;
  }

  private insertSharedResourceInternal(
    pool: ResourcePoolRecord,
    input: Record<string, unknown>,
    origin: SharedResourceRecord['origin'],
    originRef: string | null,
  ): PortfolioResult<SharedResourceRecord> {
    const id = input.id !== undefined ? String(input.id) : `sr-${randomUUID().slice(0, 12)}`;
    if (!isValidEntityId(id)) return { ok: false, status: 400, error: 'Identificador de recurso compartido no válido.' };
    if (this.db.prepare('SELECT 1 FROM pool_resources WHERE id = ?').get(id)) {
      return { ok: false, status: 409, code: 'RESOURCE_EXISTS', error: `Ya existe un recurso compartido con id '${id}'.` };
    }
    const name = typeof input.name === 'string' ? input.name.trim().slice(0, 200) : '';
    if (!name) return { ok: false, status: 400, error: 'El nombre del recurso compartido es obligatorio.' };
    const kind = String(input.kind ?? 'person') as ResourceType;
    if (!RESOURCE_TYPES.includes(kind)) return { ok: false, status: 400, error: `Tipo de recurso no válido: '${kind}'.` };
    const calendarIdRaw = input.calendarId;
    const calendarId = calendarIdRaw === undefined || calendarIdRaw === null || calendarIdRaw === '' ? null : String(calendarIdRaw);
    if (calendarId && !pool.calendars.some((c) => c.id === calendarId)) {
      return { ok: false, status: 400, error: `calendarId '${calendarId}' no existe en el pool.` };
    }
    const capacityPct = kind === 'material'
      ? (input.capacityPct === undefined || input.capacityPct === null ? null : Number(input.capacityPct))
      : (input.capacityPct === undefined || input.capacityPct === null ? 100 : Number(input.capacityPct));
    const rate = input.rate === undefined || input.rate === null ? null : Number(input.rate);
    const costPerUnit = input.costPerUnit === undefined || input.costPerUnit === null ? null : Number(input.costPerUnit);
    const currencyRaw = input.currency === undefined || input.currency === null || input.currency === '' ? null : String(input.currency).trim().toUpperCase();
    if (currencyRaw !== null && !/^[A-Z]{3}$/.test(currencyRaw)) return { ok: false, status: 400, error: 'Divisa del recurso no válida (ISO 4217 de 3 letras).' };
    const unit = typeof input.unit === 'string' ? input.unit.trim().slice(0, 30) : (kind === 'material' ? '' : 'h');
    const availability = Array.isArray(input.availability)
      ? (input.availability as Array<{ start: number; end: number; capacityPct: number }>).map((w) => ({ start: Number(w?.start), end: Number(w?.end), capacityPct: Number(w?.capacityPct) }))
      : [];
    const rateTable = Array.isArray(input.rateTable)
      ? (input.rateTable as Array<{ start: number; end: number; rate: number }>).map((r) => ({ start: Number(r?.start), end: Number(r?.end), rate: Number(r?.rate) }))
      : [];
    const status = String(input.status ?? 'active') as SharedResourceStatus;
    const validation = validateSharedResourceFields({ kind, calendarId, capacityPct, rate, costPerUnit, rateTable, availability, unit, status });
    if (validation) return { ok: false, status: 400, error: validation };
    const groupIdRaw = input.groupId;
    const groupId = groupIdRaw === undefined || groupIdRaw === null || groupIdRaw === '' ? null : String(groupIdRaw);
    if (groupId) {
      const g = this.db.prepare('SELECT pool_id FROM pool_resource_groups WHERE id = ?').get(groupId) as { pool_id: string } | undefined;
      if (!g) return { ok: false, status: 404, error: 'Grupo RBS de pool no encontrado.' };
      if (g.pool_id !== pool.id) return { ok: false, status: 400, error: 'El grupo RBS pertenece a otro pool.' };
    }
    if (input.skills !== undefined && (!Array.isArray(input.skills) || input.skills.some((s) => typeof s !== 'string'))) {
      return { ok: false, status: 400, error: 'skills debe ser una lista de textos.' };
    }
    const skills = Array.isArray(input.skills)
      ? [...new Set((input.skills as string[]).map((s) => s.trim().slice(0, 80)).filter(Boolean))].slice(0, 50)
      : [];
    const now = nowIso();
    const rec: SharedResourceRecord = {
      id, poolId: pool.id, name,
      code: typeof input.code === 'string' ? input.code.trim().slice(0, 80) : '',
      kind, calendarId, capacityPct, rate, rateTable, costPerUnit, currency: currencyRaw, unit, availability,
      groupId,
      category: typeof input.category === 'string' ? input.category.trim().slice(0, 120) : '',
      owner: typeof input.owner === 'string' ? input.owner.trim().slice(0, 200) : '',
      skills,
      active: input.active !== false,
      notes: typeof input.notes === 'string' ? input.notes.slice(0, 4000) : '',
      status, origin, originRef, createdAt: now, updatedAt: now, revision: 1,
    };
    this.db.prepare(
      `INSERT INTO pool_resources (id, pool_id, name, code, kind, calendar_id, capacity_pct, rate, rate_table_json, cost_per_unit, currency, unit, availability_json, group_id, category, owner, skills_json, active, notes, status, origin, origin_ref, created_at, updated_at, revision)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      rec.id, rec.poolId, rec.name, rec.code, rec.kind, rec.calendarId, rec.capacityPct, rec.rate, JSON.stringify(rec.rateTable),
      rec.costPerUnit, rec.currency, rec.unit, JSON.stringify(rec.availability), rec.groupId, rec.category, rec.owner,
      JSON.stringify(rec.skills), rec.active ? 1 : 0, rec.notes, rec.status, rec.origin, rec.originRef, rec.createdAt, rec.updatedAt, rec.revision,
    );
    return { ok: true, data: rec };
  }

  public createSharedResource(input: Record<string, unknown>): PortfolioResult<{ resource: SharedResourceRecord; poolsRevision: number }> {
    const poolId = String(input.poolId ?? '').trim();
    if (!poolId) return { ok: false, status: 400, error: 'poolId es obligatorio.' };
    return this.transaction(() => {
      const pool = this.getPool(poolId);
      if (!pool) return { ok: false, status: 404, error: 'Pool no encontrado.' };
      const inserted = this.insertSharedResourceInternal(pool, input, 'created', null);
      if (!inserted.ok) return inserted;
      this.recordHistory('create-shared-resource', 'batch', inserted.data.id, `Recurso compartido creado: ${inserted.data.name} (${pool.name})`, null, inserted.data, false);
      const poolsRevision = this.bumpPoolsRevision();
      return { ok: true, data: { resource: inserted.data, poolsRevision } };
    });
  }

  /**
   * CHR-206-C: pure validation + next-record computation shared by the direct
   * endpoint and the atomic coordinated transaction (performs no DB writes).
   * `localResourceLookup` resolves a linked local resource so the coordinated
   * path can consider project payloads updated in the same transaction.
   */
  private computeSharedResourceAfter(
    before: SharedResourceRecord,
    input: Record<string, unknown>,
    pool: ResourcePoolRecord,
    now: string,
    localResourceLookup: (projectId: string, localResourceId: string) => MinuteResource | null,
  ): { ok: true; after: SharedResourceRecord } | { ok: false; status: number; code?: string; error: string } {
    const name = input.name !== undefined ? String(input.name).trim().slice(0, 200) : before.name;
    if (!name) return { ok: false, status: 400, error: 'El nombre del recurso compartido es obligatorio.' };
    const kind = input.kind !== undefined ? String(input.kind) as ResourceType : before.kind;
    if (!RESOURCE_TYPES.includes(kind)) return { ok: false, status: 400, error: 'Tipo de recurso no válido.' };
    const calendarId = input.calendarId !== undefined
      ? (input.calendarId === null || input.calendarId === '' ? null : String(input.calendarId))
      : before.calendarId;
    if (calendarId && !pool.calendars.some((c) => c.id === calendarId)) {
      return { ok: false, status: 400, error: `calendarId '${calendarId}' no existe en el pool.` };
    }
    const groupId = input.groupId !== undefined
      ? (input.groupId === null || input.groupId === '' ? null : String(input.groupId))
      : before.groupId;
    if (groupId) {
      const g = this.db.prepare('SELECT pool_id FROM pool_resource_groups WHERE id = ?').get(groupId) as { pool_id: string } | undefined;
      if (!g) return { ok: false, status: 404, error: 'Grupo RBS de pool no encontrado.' };
      if (g.pool_id !== before.poolId) return { ok: false, status: 400, error: 'El grupo RBS pertenece a otro pool.' };
    }
    const capacityPct = input.capacityPct !== undefined
      ? (input.capacityPct === null ? null : Number(input.capacityPct))
      : (kind === 'material' ? null : (before.capacityPct ?? 100));
    const rate = input.rate !== undefined ? (input.rate === null ? null : Number(input.rate)) : before.rate;
    const costPerUnit = input.costPerUnit !== undefined ? (input.costPerUnit === null ? null : Number(input.costPerUnit)) : before.costPerUnit;
    let currency = before.currency;
    if (input.currency !== undefined) {
      currency = input.currency === null || input.currency === '' ? null : String(input.currency).trim().toUpperCase();
      if (currency !== null && !/^[A-Z]{3}$/.test(currency)) return { ok: false, status: 400, error: 'Divisa no válida.' };
    }
    const unit = input.unit !== undefined ? String(input.unit).trim().slice(0, 30) : before.unit;
    const availability = input.availability !== undefined
      ? (Array.isArray(input.availability) ? (input.availability as Array<{ start: number; end: number; capacityPct: number }>).map((w) => ({ start: Number(w?.start), end: Number(w?.end), capacityPct: Number(w?.capacityPct) })) : [])
      : before.availability;
    const rateTable = input.rateTable !== undefined
      ? (Array.isArray(input.rateTable) ? (input.rateTable as Array<{ start: number; end: number; rate: number }>).map((r) => ({ start: Number(r?.start), end: Number(r?.end), rate: Number(r?.rate) })) : [])
      : before.rateTable;
    const status = input.status !== undefined ? String(input.status) as SharedResourceStatus : before.status;
    const validation = validateSharedResourceFields({ kind, calendarId, capacityPct, rate, costPerUnit, rateTable, availability, unit, status });
    if (validation) return { ok: false, status: 400, error: validation };
    if (kind !== before.kind) {
      const links = this.listResourceLinks({ sharedResourceId: before.id });
      for (const link of links) {
        const local = localResourceLookup(link.projectId, link.localResourceId);
        if (local && local.kind !== kind) {
          return {
            ok: false, status: 409, code: 'KIND_MISMATCH',
            error: `No se puede cambiar el tipo a '${kind}': el enlace '${link.id}' usa el recurso local '${local.id}' de tipo '${local.kind}'.`,
          };
        }
      }
    }
    if (input.skills !== undefined && (!Array.isArray(input.skills) || input.skills.some((s) => typeof s !== 'string'))) {
      return { ok: false, status: 400, error: 'skills debe ser una lista de textos.' };
    }
    const skills = input.skills !== undefined
      ? [...new Set((input.skills as string[]).map((s) => s.trim().slice(0, 80)).filter(Boolean))].slice(0, 50)
      : before.skills;
    const after: SharedResourceRecord = {
      ...before, name, kind, calendarId, capacityPct, rate, rateTable, costPerUnit, currency, unit, availability, groupId,
      code: input.code !== undefined ? String(input.code).trim().slice(0, 80) : before.code,
      category: input.category !== undefined ? String(input.category).trim().slice(0, 120) : before.category,
      owner: input.owner !== undefined ? String(input.owner).trim().slice(0, 200) : before.owner,
      skills,
      active: input.active !== undefined ? input.active === true : before.active,
      notes: input.notes !== undefined ? String(input.notes).slice(0, 4000) : before.notes,
      status, updatedAt: now, revision: before.revision + 1,
    };
    return { ok: true, after };
  }

  /** Writes a previously computed shared-resource record (shared by direct update and coordinated apply). */
  private writeSharedResourceRow(after: SharedResourceRecord): number {
    const res = this.db.prepare(
      `UPDATE pool_resources SET name=?, code=?, kind=?, calendar_id=?, capacity_pct=?, rate=?, rate_table_json=?, cost_per_unit=?, currency=?, unit=?, availability_json=?, group_id=?, category=?, owner=?, skills_json=?, active=?, notes=?, status=?, updated_at=?, revision=? WHERE id=? AND revision=?`,
    ).run(
      after.name, after.code, after.kind, after.calendarId, after.capacityPct, after.rate, JSON.stringify(after.rateTable),
      after.costPerUnit, after.currency, after.unit, JSON.stringify(after.availability), after.groupId, after.category,
      after.owner, JSON.stringify(after.skills), after.active ? 1 : 0, after.notes, after.status, after.updatedAt, after.revision, after.id, after.revision - 1,
    );
    return Number(res.changes ?? 0);
  }

  /** Writes a computed shared-resource record expecting the previous revision to still be current. */
  public updateSharedResource(id: string, input: Record<string, unknown>): PortfolioResult<{ resource: SharedResourceRecord; poolsRevision: number }> {
    return this.transaction(() => {
      const row = this.db.prepare('SELECT * FROM pool_resources WHERE id = ?').get(id) as Record<string, unknown> | undefined;
      if (!row) return { ok: false, status: 404, error: 'Recurso compartido no encontrado.' };
      const before = mapSharedResource(row);
      if (input.expectedRevision !== undefined && Number(input.expectedRevision) !== before.revision) {
        return { ok: false, status: 409, code: 'STALE_REVISION', error: 'El recurso compartido fue modificado por otra operación.' };
      }
      const pool = this.getPool(before.poolId);
      if (!pool) return { ok: false, status: 404, error: 'Pool del recurso no encontrado.' };
      const computed = this.computeSharedResourceAfter(before, input, pool, nowIso(), (pid, rid) => this.findLocalResource(pid, rid));
      if (!computed.ok) return computed;
      const after = computed.after;
      this.writeSharedResourceRow(after);
      this.recordHistory('update-shared-resource', 'batch', id, `Recurso compartido actualizado: ${after.name}`, before, after, false);
      const poolsRevision = this.bumpPoolsRevision();
      return { ok: true, data: { resource: after, poolsRevision } };
    });
  }

  public deleteSharedResource(id: string, confirm = false): PortfolioResult<{ deletedId: string; poolsRevision: number }> {
    if (!confirm) return { ok: false, status: 400, error: 'Eliminar un recurso compartido requiere confirmación explícita.' };
    return this.transaction(() => {
      const before = this.getSharedResource(id);
      if (!before) return { ok: false, status: 404, error: 'Recurso compartido no encontrado.' };
      const links = this.listResourceLinks({ sharedResourceId: id });
      if (links.length > 0) {
        return {
          ok: false, status: 409, code: 'REFERENTIAL_INTEGRITY',
          error: `No se puede eliminar '${before.name}': ${links.length} enlace(s) lo referencian. Desvincule o reasigne los enlaces primero.`,
        };
      }
      this.db.prepare('DELETE FROM pool_resources WHERE id = ?').run(id);
      this.recordHistory('delete-shared-resource', 'batch', id, `Recurso compartido eliminado: ${before.name}`, before, null, false);
      const poolsRevision = this.bumpPoolsRevision();
      return { ok: true, data: { deletedId: id, poolsRevision } };
    });
  }

  public getPoolRbs(poolId: string): PoolRbsNode[] | null {
    const pool = this.getPool(poolId);
    if (!pool) return null;
    return flattenPoolRbs(this.listPoolGroups(poolId), this.listSharedResources({ poolId }));
  }

  public listResourceLinks(filters: { projectId?: string; poolId?: string; sharedResourceId?: string; status?: ResourceLinkStatus } = {}): ResourceLinkRecord[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filters.projectId) { clauses.push('project_id = ?'); params.push(filters.projectId); }
    if (filters.poolId) { clauses.push('pool_id = ?'); params.push(filters.poolId); }
    if (filters.sharedResourceId) { clauses.push('shared_resource_id = ?'); params.push(filters.sharedResourceId); }
    if (filters.status) { clauses.push('status = ?'); params.push(filters.status); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.prepare(`SELECT * FROM resource_links ${where} ORDER BY created_at, id`).all(...params) as Array<Record<string, unknown>>;
    return rows.map(mapResourceLink);
  }

  public getResourceLink(id: string): ResourceLinkRecord | null {
    const row = this.db.prepare('SELECT * FROM resource_links WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? mapResourceLink(row) : null;
  }

  private findLocalResource(projectId: string, localResourceId: string): MinuteResource | null {
    const row = this.db.prepare('SELECT payload_json FROM projects WHERE id = ?').get(projectId) as { payload_json: string } | undefined;
    if (!row) return null;
    try {
      const project = JSON.parse(row.payload_json) as ChronosProject;
      return project.professionalPlan?.resources.find((r) => r.id === localResourceId) ?? null;
    } catch {
      return null;
    }
  }

  private projectMembershipPortfolio(projectId: string): string | null {
    const row = this.db.prepare('SELECT portfolio_id FROM portfolio_memberships WHERE project_id = ?').get(projectId) as { portfolio_id: string } | undefined;
    return row?.portfolio_id ?? null;
  }

  public linkLocalResource(input: Record<string, unknown>): PortfolioResult<{ link: ResourceLinkRecord; resourceLinksRevision: number }> {
    return this.transaction(() => this.linkLocalResourceInternal(input));
  }

  private linkLocalResourceInternal(input: Record<string, unknown>): PortfolioResult<{ link: ResourceLinkRecord; resourceLinksRevision: number }> {
    const projectId = String(input.projectId ?? '').trim();
    const localResourceId = String(input.localResourceId ?? '').trim();
    const sharedResourceId = String(input.sharedResourceId ?? '').trim();
    const poolId = input.poolId !== undefined ? String(input.poolId).trim() : '';
    const id = input.id !== undefined ? String(input.id) : `rl-${randomUUID().slice(0, 12)}`;
    if (!isValidEntityId(id)) return { ok: false, status: 400, error: 'Identificador de enlace no válido.' };
    if (!projectId || !localResourceId || !sharedResourceId) {
      return { ok: false, status: 400, error: 'projectId, localResourceId y sharedResourceId son obligatorios.' };
    }
    if (!this.db.prepare('SELECT 1 FROM resource_links WHERE id = ?').get(id)) { /* ok */ } else {
      return { ok: false, status: 409, error: `Ya existe un enlace con id '${id}'.` };
    }
    const shared = this.getSharedResource(sharedResourceId);
    if (!shared) return { ok: false, status: 404, code: 'SHARED_RESOURCE_NOT_FOUND', error: `Recurso compartido '${sharedResourceId}' no encontrado.` };
    if (poolId && poolId !== shared.poolId) {
      return { ok: false, status: 400, code: 'POOL_MISMATCH', error: 'El recurso compartido no pertenece al pool indicado.' };
    }
    const pool = this.getPool(shared.poolId);
    if (!pool) return { ok: false, status: 404, error: 'Pool del recurso compartido no encontrado.' };
    const projRow = this.db.prepare('SELECT id, lineage, payload_json FROM projects WHERE id = ?').get(projectId) as { id: string; lineage: string | null; payload_json: string } | undefined;
    if (!projRow) return { ok: false, status: 404, code: 'PROJECT_NOT_FOUND', error: `Proyecto '${projectId}' no encontrado.` };
    const memberPortfolio = this.projectMembershipPortfolio(projectId);
    if (memberPortfolio !== pool.portfolioId) {
      return {
        ok: false, status: 409, code: 'PROJECT_NOT_IN_PORTFOLIO',
        error: `El proyecto '${projectId}' debe pertenecer a la cartera del pool ('${pool.portfolioId}') para usar sus recursos compartidos.`,
      };
    }
    let plan: ChronosProject['professionalPlan'];
    try {
      plan = (JSON.parse(projRow.payload_json) as ChronosProject).professionalPlan;
    } catch {
      return { ok: false, status: 400, error: 'El proyecto almacenado no se puede leer.' };
    }
    if (!plan) return { ok: false, status: 400, code: 'UNSUPPORTED_ENGINE', error: 'El proyecto debe usar el motor de minutos (working-minutes).' };
    const local = plan.resources.find((r) => r.id === localResourceId);
    if (!local) return { ok: false, status: 404, code: 'LOCAL_RESOURCE_NOT_FOUND', error: `Recurso local '${localResourceId}' no encontrado en el proyecto.` };
    // Uniqueness first: neither a local resource nor a shared resource can appear twice in the same project,
    // whatever the kind or lifecycle state. Then compatibility by kind (a person is never interchangeable with
    // a material, archived or not) and finally the archived lifecycle block.
    const dupLocal = this.db.prepare('SELECT id FROM resource_links WHERE project_id = ? AND local_resource_id = ?').get(projectId, localResourceId) as { id: string } | undefined;
    if (dupLocal) return { ok: false, status: 409, code: 'DUPLICATE_LINK', error: `El recurso local '${localResourceId}' ya está enlazado (${dupLocal.id}).` };
    const dupShared = this.db.prepare('SELECT id FROM resource_links WHERE project_id = ? AND shared_resource_id = ?').get(projectId, sharedResourceId) as { id: string } | undefined;
    if (dupShared) return { ok: false, status: 409, code: 'DUPLICATE_LINK', error: `El proyecto ya usa el recurso compartido '${sharedResourceId}' en otro recurso local (${dupShared.id}).` };
    if (local.kind !== shared.kind) {
      return { ok: false, status: 400, code: 'KIND_MISMATCH', error: `El recurso local es '${local.kind}' y el compartido '${shared.kind}'; no son intercambiables.` };
    }
    if (shared.status === 'archived') {
      return { ok: false, status: 409, code: 'SHARED_ARCHIVED', error: 'No se puede enlazar un recurso compartido archivado.' };
    }
    const now = nowIso();
    const status: ResourceLinkStatus = shared.status === 'active' ? 'valid' : 'suspended';
    const rec: ResourceLinkRecord = {
      id, projectId, projectLineage: projRow.lineage ?? null, localResourceId, poolId: shared.poolId, sharedResourceId,
      status, statusReason: status === 'suspended' ? 'Recurso compartido suspendido.' : null,
      localLabel: input.localLabel !== undefined && input.localLabel !== null ? String(input.localLabel).slice(0, 160) : null,
      notes: typeof input.notes === 'string' ? input.notes.slice(0, 1000) : '',
      createdAt: now, updatedAt: now, revision: 1,
    };
    this.db.prepare(
      `INSERT INTO resource_links (id, project_id, project_lineage, local_resource_id, pool_id, shared_resource_id, status, status_reason, local_label, notes, created_at, updated_at, revision)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(rec.id, rec.projectId, rec.projectLineage, rec.localResourceId, rec.poolId, rec.sharedResourceId, rec.status, rec.statusReason, rec.localLabel, rec.notes, rec.createdAt, rec.updatedAt, rec.revision);
    this.recordHistory('link-local-resource', 'batch', rec.id, `Recurso local ${rec.projectId}.${rec.localResourceId} enlazado a ${rec.sharedResourceId}`, null, rec, false);
    const resourceLinksRevision = this.bumpResourceLinksRevision();
    return { ok: true, data: { link: rec, resourceLinksRevision } };
  }

  private static readonly TX_ROLLBACK = Symbol('pool-tx-rollback');

  /** Explicitly promotes a local resource into a pool shared resource and links it (atomic). */
  public promoteLocalResource(input: Record<string, unknown>): PortfolioResult<{ resource: SharedResourceRecord; link: ResourceLinkRecord; poolsRevision: number; resourceLinksRevision: number; warnings: string[] }> {
    const projectId = String(input.projectId ?? '').trim();
    const localResourceId = String(input.localResourceId ?? '').trim();
    const poolId = String(input.poolId ?? '').trim();
    if (!projectId || !localResourceId || !poolId) return { ok: false, status: 400, error: 'projectId, localResourceId y poolId son obligatorios.' };
    let failure: PortfolioResult<never> | null = null;
    try {
      return this.transaction(() => {
        const pool = this.getPool(poolId);
        if (!pool) { failure = { ok: false, status: 404, error: 'Pool no encontrado.' }; throw PortfolioStore.TX_ROLLBACK; }
        const projRow = this.db.prepare('SELECT id, lineage, payload_json FROM projects WHERE id = ?').get(projectId) as { id: string; lineage: string | null; payload_json: string } | undefined;
        if (!projRow) { failure = { ok: false, status: 404, error: 'Proyecto no encontrado.' }; throw PortfolioStore.TX_ROLLBACK; }
        const memberPortfolio = this.projectMembershipPortfolio(projectId);
        if (memberPortfolio !== pool.portfolioId) {
          failure = { ok: false, status: 409, code: 'PROJECT_NOT_IN_PORTFOLIO', error: 'El proyecto debe pertenecer a la cartera del pool.' };
          throw PortfolioStore.TX_ROLLBACK;
        }
        const project = JSON.parse(projRow.payload_json) as ChronosProject;
        const local = project.professionalPlan?.resources.find((r) => r.id === localResourceId);
        if (!local) { failure = { ok: false, status: 404, code: 'LOCAL_RESOURCE_NOT_FOUND', error: 'Recurso local no encontrado.' }; throw PortfolioStore.TX_ROLLBACK; }
        if (this.db.prepare('SELECT 1 FROM resource_links WHERE project_id = ? AND local_resource_id = ?').get(projectId, localResourceId)) {
          failure = { ok: false, status: 409, code: 'DUPLICATE_LINK', error: 'El recurso local ya está enlazado a un recurso compartido.' };
          throw PortfolioStore.TX_ROLLBACK;
        }
        const createInput: Record<string, unknown> = {
          ...input,
          poolId,
          name: input.name ?? local.name,
          code: input.code ?? local.code ?? '',
          kind: local.kind,
          // The project calendar is NOT transplanted across timezones: pool main calendar unless explicitly given.
          calendarId: input.calendarId ?? null,
          capacityPct: input.capacityPct !== undefined ? input.capacityPct : local.capacityPct,
          rate: input.rate !== undefined ? input.rate : local.rate,
          costPerUnit: input.costPerUnit !== undefined ? input.costPerUnit : (local.costPerUnit ?? null),
          currency: input.currency ?? null,
          unit: input.unit ?? local.unit,
          availability: input.availability !== undefined ? input.availability : [],
          groupId: input.groupId ?? null,
          category: input.category ?? local.category ?? '',
          owner: input.owner ?? local.owner ?? '',
          skills: input.skills ?? local.skills ?? [],
          notes: input.notes ?? local.notes ?? '',
          status: 'active',
          origin: 'promoted',
          originRef: JSON.stringify(['promoted', projectId, localResourceId]),
        };
        const inserted = this.insertSharedResourceInternal(pool, createInput, 'promoted', JSON.stringify(['promoted', projectId, localResourceId]));
        if (!inserted.ok) { failure = inserted; throw PortfolioStore.TX_ROLLBACK; }
        const linked = this.linkLocalResourceInternal({ projectId, localResourceId, poolId, sharedResourceId: inserted.data.id, id: input.linkId, localLabel: input.localLabel, notes: input.notes });
        if (!linked.ok) { failure = linked; throw PortfolioStore.TX_ROLLBACK; }
        this.recordHistory('promote-local-resource', 'batch', inserted.data.id, `Recurso local ${projectId}.${localResourceId} promovido a compartido ${inserted.data.id}`, null, { resource: inserted.data, link: linked.data.link }, false);
        const poolsRevision = this.bumpPoolsRevision();
        return {
          ok: true as const,
          data: {
            resource: inserted.data,
            link: linked.data.link,
            poolsRevision,
            resourceLinksRevision: linked.data.resourceLinksRevision,
            warnings: ['El calendario del proyecto no se copia al pool: el recurso compartido usa el calendario principal del pool (o el indicado). La capacidad y disponibilidad del recurso compartido son ahora la única fuente de verdad.'],
          },
        };
      });
    } catch (error) {
      if (error === PortfolioStore.TX_ROLLBACK && failure) return failure;
      throw error;
    }
  }

  /** Creates a local resource projection inside a project and links it to a shared resource atomically. */
  public createLocalResourceReference(input: Record<string, unknown>): PortfolioResult<{ project: ChronosProject; link: ResourceLinkRecord; revision: number; resourceLinksRevision: number }> {
    const projectId = String(input.projectId ?? '').trim();
    const sharedResourceId = String(input.sharedResourceId ?? '').trim();
    const expectedRevision = input.expectedRevision !== undefined ? Number(input.expectedRevision) : null;
    const localResourceId = input.localResourceId !== undefined ? String(input.localResourceId) : `res-${randomUUID().slice(0, 10)}`;
    if (!projectId || !sharedResourceId) return { ok: false, status: 400, error: 'projectId y sharedResourceId son obligatorios.' };
    if (!isValidEntityId(localResourceId)) return { ok: false, status: 400, error: 'localResourceId no válido.' };
    if (expectedRevision !== null && !Number.isInteger(expectedRevision)) return { ok: false, status: 400, error: 'expectedRevision debe ser entero.' };
    let failure: PortfolioResult<never> | null = null;
    try {
      return this.transaction(() => {
        const shared = this.getSharedResource(sharedResourceId);
        if (!shared) { failure = { ok: false, status: 404, code: 'SHARED_RESOURCE_NOT_FOUND', error: 'Recurso compartido no encontrado.' }; throw PortfolioStore.TX_ROLLBACK; }
        if (shared.status === 'archived') {
          failure = { ok: false, status: 409, code: 'SHARED_ARCHIVED', error: 'No se puede crear una referencia local a un recurso compartido archivado.' };
          throw PortfolioStore.TX_ROLLBACK;
        }
        const pool = this.getPool(shared.poolId);
        if (!pool) { failure = { ok: false, status: 404, error: 'Pool no encontrado.' }; throw PortfolioStore.TX_ROLLBACK; }
        if (this.projectMembershipPortfolio(projectId) !== pool.portfolioId) {
          failure = { ok: false, status: 409, code: 'PROJECT_NOT_IN_PORTFOLIO', error: 'El proyecto debe pertenecer a la cartera del pool.' };
          throw PortfolioStore.TX_ROLLBACK;
        }
        const row = this.db.prepare('SELECT id, lineage, revision, payload_json FROM projects WHERE id = ?').get(projectId) as { id: string; lineage: string | null; revision: number; payload_json: string } | undefined;
        if (!row) { failure = { ok: false, status: 404, code: 'PROJECT_NOT_FOUND', error: 'Proyecto no encontrado.' }; throw PortfolioStore.TX_ROLLBACK; }
        if (expectedRevision !== null && Number(row.revision) !== expectedRevision) {
          failure = { ok: false, status: 409, code: 'STALE_REVISION', error: `Revisión obsoleta del proyecto (esperada ${expectedRevision}, actual ${row.revision}).` };
          throw PortfolioStore.TX_ROLLBACK;
        }
        let parsed: ChronosProject;
        try { parsed = JSON.parse(row.payload_json) as ChronosProject; } catch { failure = { ok: false, status: 400, error: 'Proyecto ilegible.' }; throw PortfolioStore.TX_ROLLBACK; }
        if (!parsed.professionalPlan) { failure = { ok: false, status: 400, code: 'UNSUPPORTED_ENGINE', error: 'El proyecto debe usar el motor de minutos.' }; throw PortfolioStore.TX_ROLLBACK; }
        if (parsed.professionalPlan.resources.some((r) => r.id === localResourceId)) {
          failure = { ok: false, status: 409, code: 'DUPLICATE_LOCAL_RESOURCE', error: `Ya existe un recurso local '${localResourceId}' en el proyecto.` };
          throw PortfolioStore.TX_ROLLBACK;
        }
        const dupShared = this.db.prepare('SELECT id FROM resource_links WHERE project_id = ? AND shared_resource_id = ?').get(projectId, sharedResourceId) as { id: string } | undefined;
        if (dupShared) { failure = { ok: false, status: 409, code: 'DUPLICATE_LINK', error: `El proyecto ya usa el recurso compartido (${dupShared.id}).` }; throw PortfolioStore.TX_ROLLBACK; }
        const projection: MinuteResource = {
          id: localResourceId,
          name: typeof input.localLabel === 'string' && input.localLabel.trim() ? input.localLabel.trim().slice(0, 200) : shared.name,
          kind: shared.kind,
          calendarId: null,
          capacityPct: shared.kind === 'material' ? null : (shared.capacityPct ?? 100),
          rate: shared.rate,
          unit: shared.unit,
          availability: shared.kind === 'material' ? [] : shared.availability.map((w) => ({ ...w })),
          code: shared.code,
          groupId: null,
          category: shared.category,
          active: shared.active,
          owner: shared.owner,
          skills: [...shared.skills],
          notes: shared.notes,
          costPerUnit: shared.costPerUnit,
          projectId,
          scope: 'shared-candidate',
        };
        const plan = { ...parsed.professionalPlan, resources: [...parsed.professionalPlan.resources, projection] };
        plan.engine = engineForPlan(plan);
        const nextRevision = Number(row.revision) + 1;
        const nextProject: ChronosProject = { ...parsed, professionalPlan: plan, revision: nextRevision, lineage: row.lineage ?? undefined, updatedAt: nowIso() };
        const val = validateProjectPayload(nextProject);
        if (!val.ok) { failure = { ok: false, status: 400, code: 'VALIDATION_FAILED', error: `El proyecto resultante no es válido: ${val.errors.slice(0, 2).join(' ')}` }; throw PortfolioStore.TX_ROLLBACK; }
        const upd = this.db.prepare('UPDATE projects SET status = ?, name = ?, updated_at = ?, payload_json = ?, revision = ?, last_operation = ? WHERE id = ? AND revision = ?')
          .run(nextProject.status, nextProject.name, nextProject.updatedAt, JSON.stringify(nextProject), nextRevision, 'link-shared-resource', projectId, row.revision);
        if (Number(upd.changes ?? 0) !== 1) { failure = { ok: false, status: 409, code: 'STALE_REVISION', error: 'El proyecto cambió durante la operación.' }; throw PortfolioStore.TX_ROLLBACK; }
        const linked = this.linkLocalResourceInternal({
          projectId, localResourceId, poolId: shared.poolId, sharedResourceId, localLabel: input.localLabel, notes: input.notes,
          ...(input.linkId !== undefined ? { id: input.linkId } : {}),
        });
        if (!linked.ok) { failure = linked; throw PortfolioStore.TX_ROLLBACK; }
        return { ok: true as const, data: { project: nextProject, link: linked.data.link, revision: nextRevision, resourceLinksRevision: linked.data.resourceLinksRevision } };
      });
    } catch (error) {
      if (error === PortfolioStore.TX_ROLLBACK && failure) return failure;
      throw error;
    }
  }

  public updateResourceLink(id: string, input: Record<string, unknown>): PortfolioResult<{ link: ResourceLinkRecord; resourceLinksRevision: number }> {
    return this.transaction(() => {
      const before = this.getResourceLink(id);
      if (!before) return { ok: false, status: 404, error: 'Enlace de recurso no encontrado.' };
      if (input.expectedRevision !== undefined && Number(input.expectedRevision) !== before.revision) {
        return { ok: false, status: 409, code: 'STALE_REVISION', error: 'El enlace fue modificado por otra operación.' };
      }
      let sharedResourceId = before.sharedResourceId;
      let localResourceId = before.localResourceId;
      if (input.reassignSharedResourceId !== undefined && input.reassignSharedResourceId !== null) {
        sharedResourceId = String(input.reassignSharedResourceId).trim();
        const target = this.getSharedResource(sharedResourceId);
        if (!target) return { ok: false, status: 404, code: 'SHARED_RESOURCE_NOT_FOUND', error: 'Recurso compartido destino no encontrado.' };
        if (target.poolId !== before.poolId) return { ok: false, status: 400, code: 'POOL_MISMATCH', error: 'El recurso destino pertenece a otro pool.' };
        if (target.status === 'archived') return { ok: false, status: 409, code: 'SHARED_ARCHIVED', error: 'El recurso destino está archivado.' };
        const dup = this.db.prepare('SELECT id FROM resource_links WHERE project_id = ? AND shared_resource_id = ? AND id != ?').get(before.projectId, sharedResourceId, id) as { id: string } | undefined;
        if (dup) return { ok: false, status: 409, code: 'DUPLICATE_LINK', error: `El proyecto ya usa ese recurso compartido (${dup.id}).` };
      }
      if (input.reassignLocalResourceId !== undefined && input.reassignLocalResourceId !== null) {
        localResourceId = String(input.reassignLocalResourceId).trim();
        const dup = this.db.prepare('SELECT id FROM resource_links WHERE project_id = ? AND local_resource_id = ? AND id != ?').get(before.projectId, localResourceId, id) as { id: string } | undefined;
        if (dup) return { ok: false, status: 409, code: 'DUPLICATE_LINK', error: `El recurso local ya está enlazado (${dup.id}).` };
      }
      const shared = this.getSharedResource(sharedResourceId);
      if (!shared) return { ok: false, status: 404, code: 'SHARED_RESOURCE_NOT_FOUND', error: 'Recurso compartido no encontrado.' };
      const local = this.findLocalResource(before.projectId, localResourceId);
      const statusInput = input.status !== undefined ? String(input.status) as ResourceLinkStatus : before.status;
      if (!VALID_LINK_STATUSES.has(statusInput)) return { ok: false, status: 400, error: 'Estado de enlace no válido.' };
      if (statusInput === 'valid') {
        const proj = this.db.prepare('SELECT lineage FROM projects WHERE id = ?').get(before.projectId) as { lineage: string | null } | undefined;
        if (!proj) return { ok: false, status: 400, code: 'BROKEN_LINK', error: 'No se puede activar: el proyecto ya no existe.' };
        if (input.reconfirmLineage === true) {
          // lineage is re-captured below
        } else if (before.projectLineage && proj.lineage && before.projectLineage !== proj.lineage) {
          return {
            ok: false, status: 409, code: 'LINEAGE_MISMATCH',
            error: 'El linaje del proyecto cambió (restauración o reemplazo). Reactive el enlace con reconfirmLineage para confirmar el nuevo vínculo.',
          };
        }
        if (!local) return { ok: false, status: 400, code: 'BROKEN_LINK', error: 'No se puede activar: el recurso local ya no existe en el proyecto. Reasigne o desvincule.' };
        if (local.kind !== shared.kind) {
          return { ok: false, status: 409, code: 'KIND_MISMATCH', error: `El recurso local es '${local.kind}' y el compartido '${shared.kind}'.` };
        }
        if (shared.status !== 'active') {
          return { ok: false, status: 409, code: 'SHARED_INACTIVE', error: 'No se puede activar: el recurso compartido está suspendido o archivado.' };
        }
      }
      const now = nowIso();
      let projectLineage = before.projectLineage;
      if (input.reconfirmLineage === true) {
        const proj = this.db.prepare('SELECT lineage FROM projects WHERE id = ?').get(before.projectId) as { lineage: string | null } | undefined;
        projectLineage = proj?.lineage ?? null;
      }
      const after: ResourceLinkRecord = {
        ...before,
        sharedResourceId,
        localResourceId,
        projectLineage,
        status: statusInput,
        statusReason: statusInput === 'valid' || statusInput === 'suspended' ? null : before.statusReason,
        localLabel: input.localLabel !== undefined ? (input.localLabel === null || input.localLabel === '' ? null : String(input.localLabel).slice(0, 160)) : before.localLabel,
        notes: input.notes !== undefined ? String(input.notes).slice(0, 1000) : before.notes,
        updatedAt: now,
        revision: before.revision + 1,
      };
      this.db.prepare(
        `UPDATE resource_links SET project_lineage=?, local_resource_id=?, shared_resource_id=?, status=?, status_reason=?, local_label=?, notes=?, updated_at=?, revision=? WHERE id=?`,
      ).run(after.projectLineage, after.localResourceId, after.sharedResourceId, after.status, after.statusReason, after.localLabel, after.notes, after.updatedAt, after.revision, id);
      this.recordHistory('update-resource-link', 'batch', id, `Enlace de recurso actualizado: ${after.projectId}.${after.localResourceId} -> ${after.sharedResourceId} (${after.status})`, before, after, false);
      const resourceLinksRevision = this.bumpResourceLinksRevision();
      return { ok: true, data: { link: after, resourceLinksRevision } };
    });
  }

  public unlinkResource(id: string): PortfolioResult<{ deletedId: string; resourceLinksRevision: number }> {
    return this.transaction(() => {
      const before = this.getResourceLink(id);
      if (!before) return { ok: false, status: 404, error: 'Enlace de recurso no encontrado.' };
      this.db.prepare('DELETE FROM resource_links WHERE id = ?').run(id);
      this.recordHistory('unlink-resource', 'batch', id, `Enlace deshecho: ${before.projectId}.${before.localResourceId} (el recurso local y el proyecto se conservan)`, before, null, false);
      const resourceLinksRevision = this.bumpResourceLinksRevision();
      return { ok: true, data: { deletedId: id, resourceLinksRevision } };
    });
  }

  public markResourceLinksBrokenForProject(projectId: string, reason = 'Proyecto eliminado.'): number {
    const res = this.db.prepare(
      `UPDATE resource_links SET status = 'broken', status_reason = ?, updated_at = ?, revision = revision + 1 WHERE project_id = ? AND status != 'broken'`,
    ).run(reason, nowIso(), projectId);
    const updated = Number(res.changes ?? 0);
    if (updated > 0) this.bumpResourceLinksRevision();
    return updated;
  }

  public reconcileResourceLinks(): { updated: number; resourceLinksRevision: number } {
    return this.transaction(() => {
      const links = this.listResourceLinks();
      const projectCache = new Map<string, { lineage: string | null; resourceIds: Map<string, string> } | null>();
      const loadProject = (projectId: string) => {
        if (projectCache.has(projectId)) return projectCache.get(projectId)!;
        const row = this.db.prepare('SELECT lineage, payload_json FROM projects WHERE id = ?').get(projectId) as { lineage: string | null; payload_json: string } | undefined;
        if (!row) { projectCache.set(projectId, null); return null; }
        try {
          const p = JSON.parse(row.payload_json) as ChronosProject;
          const ids = new Map((p.professionalPlan?.resources ?? []).map((r) => [r.id, r.kind]));
          const info = { lineage: row.lineage ?? null, resourceIds: ids };
          projectCache.set(projectId, info);
          return info;
        } catch {
          projectCache.set(projectId, null);
          return null;
        }
      };
      const poolCache = new Map<string, boolean>();
      const sharedCache = new Map<string, SharedResourceRecord | null>();
      let updated = 0;
      const now = nowIso();
      for (const link of links) {
        if (link.status === 'suspended') continue;
        const project = loadProject(link.projectId);
        if (!poolCache.has(link.poolId)) poolCache.set(link.poolId, Boolean(this.getPool(link.poolId)));
        if (!sharedCache.has(link.sharedResourceId)) sharedCache.set(link.sharedResourceId, this.getSharedResource(link.sharedResourceId));
        const poolOk = poolCache.get(link.poolId);
        const shared = sharedCache.get(link.sharedResourceId) ?? null;
        let nextStatus: ResourceLinkStatus = 'valid';
        let reason: string | null = null;
        if (!poolOk) {
          nextStatus = 'broken'; reason = `Pool '${link.poolId}' no encontrado.`;
        } else if (!shared || shared.poolId !== link.poolId) {
          nextStatus = 'broken'; reason = `Recurso compartido '${link.sharedResourceId}' no encontrado en el pool.`;
        } else if (!project) {
          nextStatus = 'broken'; reason = `Proyecto '${link.projectId}' no encontrado.`;
        } else {
          const localKind = project.resourceIds.get(link.localResourceId);
          if (!localKind) {
            nextStatus = 'broken'; reason = `Recurso local '${link.localResourceId}' inexistente en el proyecto.`;
          } else if (localKind !== shared.kind) {
            nextStatus = 'broken'; reason = `Tipo incompatible: local '${localKind}' frente a compartido '${shared.kind}'.`;
          } else if (shared.status === 'archived') {
            nextStatus = 'broken'; reason = 'Recurso compartido archivado.';
          } else if (link.projectLineage && project.lineage && link.projectLineage !== project.lineage) {
            nextStatus = 'stale'; reason = 'El linaje del proyecto cambió tras una restauración o reemplazo.';
          } else if (shared.status === 'suspended') {
            nextStatus = 'valid'; reason = null; // shared suspension is not a broken reference
          }
        }
        if (nextStatus !== link.status || (nextStatus !== 'broken' && reason !== link.statusReason)) {
          this.db.prepare('UPDATE resource_links SET status = ?, status_reason = ?, updated_at = ?, revision = revision + 1 WHERE id = ?')
            .run(nextStatus, reason, now, link.id);
          updated++;
        }
      }
      const resourceLinksRevision = updated > 0 ? this.bumpResourceLinksRevision() : this.getResourceLinksRevision();
      return { updated, resourceLinksRevision };
    });
  }

  public getPoolTree(): ResourcePoolTree {
    return {
      generatedAt: nowIso(),
      pools: this.listPools(),
      resources: this.listSharedResources(),
      groups: this.listPoolGroups(),
      links: this.listResourceLinks(),
      poolsRevision: this.getPoolsRevision(),
      resourceLinksRevision: this.getResourceLinksRevision(),
    };
  }

  /** Versioned native portfolio export (`chronos-portfolio/v1`). */
  public exportPackage(options: { mode?: 'full' | 'structure-only'; portfolioIds?: string[] } = {}): PortfolioExportPackage {
    const mode: 'full' | 'structure-only' = options.mode === 'structure-only' ? 'structure-only' : 'full';
    const tree = this.getTree();
    const filterSet = options.portfolioIds?.length ? new Set(options.portfolioIds) : null;
    const portfolios = filterSet ? tree.portfolios.filter((p) => filterSet.has(p.id)) : tree.portfolios;
    const allowedPfIds = new Set(portfolios.map((p) => p.id));
    const programs = tree.programs.filter((g) => allowedPfIds.has(g.portfolioId));
    const memberships = tree.memberships.filter((m) => allowedPfIds.has(m.portfolioId));

    const allowedProjectIds = new Set(memberships.map((m) => m.projectId));
    const allExtDeps = this.listExternalDependencies();
    const externalDependencies = filterSet
      ? allExtDeps.filter((d) => allowedProjectIds.has(d.sourceProjectId) && allowedProjectIds.has(d.targetProjectId))
      : allExtDeps;

    const projectRefs = memberships.map((m) => ({
      kind: 'project' as const,
      projectId: m.projectId,
      lineage: m.projectLineage,
    }));

    const includedProjects: unknown[] = [];
    if (mode === 'full') {
      const stmt = this.db.prepare('SELECT payload_json FROM projects WHERE id = ?');
      for (const m of memberships) {
        const row = stmt.get(m.projectId) as { payload_json: string } | undefined;
        if (row) includedProjects.push(JSON.parse(row.payload_json));
      }
    }

    // CHR-206-C: shared pools, resources, pool RBS groups and links travel with the package.
    const resourcePools = this.listPools().filter((p) => allowedPfIds.has(p.portfolioId));
    const allowedPoolIds = new Set(resourcePools.map((p) => p.id));
    const poolResourceGroups = this.listPoolGroups().filter((g) => allowedPoolIds.has(g.poolId));
    const sharedResources = this.listSharedResources().filter((r) => allowedPoolIds.has(r.poolId));
    const resourceLinks = this.listResourceLinks().filter((l) =>
      allowedPoolIds.has(l.poolId) && (!filterSet || allowedProjectIds.has(l.projectId)));

    const body = {
      schema: 'chronos-portfolio/v1' as const,
      manifest: {
        createdAt: nowIso(),
        mode,
        portfolioCount: portfolios.length,
        programCount: programs.length,
        membershipCount: memberships.length,
        includedProjectCount: includedProjects.length,
        externalDependencyCount: externalDependencies.length,
        externalDependenciesReserved: false,
        // Legacy flag: true only when the package carries no shared pools/links at all.
        sharedPoolsReserved: resourcePools.length === 0 && resourceLinks.length === 0,
        sharedResourcePoolCount: resourcePools.length,
        sharedResourceCount: sharedResources.length,
        resourceLinkCount: resourceLinks.length,
      },
      portfolios,
      programs,
      memberships,
      externalDependencies,
      resourcePools,
      sharedResources,
      poolResourceGroups,
      resourceLinks,
      projectRefs,
      includedProjects,
    };
    return {
      ...body,
      integrity: {
        algorithm: 'sha256',
        digest: sha256(canonical(body)),
      },
    };
  }

  /** Imports a verified `chronos-portfolio/v1` package with explicit collision policy. */
  public importPackage(
    pkg: unknown,
    options: { conflict?: 'skip' | 'replace'; confirm?: boolean } = {},
  ): PortfolioResult<{ importedPortfolios: number; importedPrograms: number; importedMemberships: number; importedProjects: number; importedExternalDependencies: number; importedPools: number; importedPoolGroups: number; importedSharedResources: number; importedResourceLinks: number; warnings: string[]; structureRevision: number; externalLinksRevision: number; poolsRevision: number; resourceLinksRevision: number }> {
    if (!options.confirm) {
      return { ok: false, status: 400, error: 'Importar un paquete de cartera requiere confirmación explícita.' };
    }
    const candidate = pkg as Partial<PortfolioExportPackage> | null;
    if (!candidate || candidate.schema !== 'chronos-portfolio/v1' || !candidate.manifest || !candidate.integrity) {
      return { ok: false, status: 400, error: 'Formato de paquete de cartera no válido (se espera chronos-portfolio/v1).' };
    }
    const { integrity, ...body } = candidate as PortfolioExportPackage;
    if (integrity.algorithm !== 'sha256' || sha256(canonical(body)) !== integrity.digest) {
      return { ok: false, status: 400, error: 'La verificación de integridad SHA-256 del paquete de cartera ha fallado.' };
    }
    const conflict = options.conflict === 'replace' ? 'replace' : 'skip';

    return this.transaction(() => {
      let importedProjects = 0;
      let importedPortfolios = 0;
      let importedPrograms = 0;
      let importedMemberships = 0;

      // Exported project identities travel as references; used to keep links anchored on a clean restore.
      const exportedLineages = new Map<string, string>();
      for (const ref of body.projectRefs ?? []) {
        if (!ref || typeof ref !== 'object') continue;
        const r = ref as { projectId?: unknown; lineage?: unknown };
        if (typeof r.projectId === 'string' && r.projectId && typeof r.lineage === 'string' && r.lineage) {
          exportedLineages.set(r.projectId, r.lineage);
        }
      }
      for (const m of body.memberships ?? []) {
        if (!m || typeof m !== 'object') continue;
        if (typeof m.projectId === 'string' && m.projectId && typeof m.projectLineage === 'string' && m.projectLineage && !exportedLineages.has(m.projectId)) {
          exportedLineages.set(m.projectId, m.projectLineage);
        }
      }

      for (const rawProj of body.includedProjects ?? []) {
        const val = validateProjectPayload(rawProj);
        if (!val.ok) {
          return { ok: false, status: 400, error: `Proyecto incluido no válido: ${val.errors.slice(0, 2).join(' ')}` };
        }
        const exists = this.db.prepare('SELECT id, revision, lineage FROM projects WHERE id = ?').get(val.project.id) as { id: string; revision: number; lineage: string | null } | undefined;
        if (exists && conflict === 'skip') continue;
        const nextRev = exists ? Number(exists.revision) + 1 : 1;
        // Lineage is project identity: an existing destination project keeps its own lineage when replaced
        // (so links to a physically different copy become honestly stale). A fresh project adopts the
        // exported lineage when the package carries it, so a clean restore keeps its links valid.
        const lineage = (exists ? exists.lineage : null) ?? exportedLineages.get(val.project.id) ?? randomUUID();
        const now = nowIso();
        const proj = { ...val.project, revision: nextRev, lineage, updatedAt: now };
        // Upsert in place: INSERT OR REPLACE would delete the row and trigger
        // ON DELETE CASCADE on portfolio memberships (and RESTRICT on portfolios/programs).
        this.db.prepare(
          `INSERT INTO projects (id, status, name, updated_at, payload_json, revision, lineage)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET status = excluded.status, name = excluded.name,
             updated_at = excluded.updated_at, payload_json = excluded.payload_json,
             revision = excluded.revision, lineage = excluded.lineage`,
        ).run(proj.id, proj.status, proj.name, now, JSON.stringify(proj), nextRev, lineage);
        importedProjects++;
      }

      for (const p of body.portfolios ?? []) {
        const exists = this.db.prepare('SELECT 1 FROM portfolios WHERE id = ?').get(p.id);
        if (exists && conflict === 'skip') continue;
        this.db.prepare(
          `INSERT INTO portfolios (id, name, description, owner, priority, leveling_priority, operational_status, archived, sort_order, tags_json, deadline, currency, created_at, updated_at, revision)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET name = excluded.name, description = excluded.description,
             owner = excluded.owner, priority = excluded.priority, leveling_priority = excluded.leveling_priority,
             operational_status = excluded.operational_status, archived = excluded.archived,
             sort_order = excluded.sort_order, tags_json = excluded.tags_json, deadline = excluded.deadline,
             currency = excluded.currency, updated_at = excluded.updated_at, revision = excluded.revision`,
        ).run(
          p.id, p.name, p.description, p.owner, p.priority, p.levelingPriority, p.operationalStatus,
          p.archived ? 1 : 0, p.sortOrder, JSON.stringify(p.tags ?? []), p.deadline, p.currency, p.createdAt, nowIso(), p.revision,
        );
        importedPortfolios++;
      }

      for (const g of body.programs ?? []) {
        const exists = this.db.prepare('SELECT 1 FROM programs WHERE id = ?').get(g.id);
        if (exists && conflict === 'skip') continue;
        if (!this.db.prepare('SELECT 1 FROM portfolios WHERE id = ?').get(g.portfolioId)) continue;
        this.db.prepare(
          `INSERT INTO programs (id, portfolio_id, parent_program_id, name, description, owner, priority, leveling_priority, operational_status, archived, sort_order, tags_json, deadline, created_at, updated_at, revision)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET portfolio_id = excluded.portfolio_id,
             parent_program_id = excluded.parent_program_id, name = excluded.name,
             description = excluded.description, owner = excluded.owner, priority = excluded.priority,
             leveling_priority = excluded.leveling_priority, operational_status = excluded.operational_status,
             archived = excluded.archived, sort_order = excluded.sort_order, tags_json = excluded.tags_json,
             deadline = excluded.deadline, updated_at = excluded.updated_at, revision = excluded.revision`,
        ).run(
          g.id, g.portfolioId, g.parentProgramId, g.name, g.description, g.owner, g.priority, g.levelingPriority,
          g.operationalStatus, g.archived ? 1 : 0, g.sortOrder, JSON.stringify(g.tags ?? []), g.deadline, g.createdAt, nowIso(), g.revision,
        );
        importedPrograms++;
      }

      for (const m of body.memberships ?? []) {
        const proj = this.db.prepare('SELECT lineage FROM projects WHERE id = ?').get(m.projectId) as { lineage: string | null } | undefined;
        if (!proj) continue;
        if (!this.db.prepare('SELECT 1 FROM portfolios WHERE id = ?').get(m.portfolioId)) continue;
        const exists = this.db.prepare('SELECT 1 FROM portfolio_memberships WHERE project_id = ?').get(m.projectId);
        if (exists && conflict === 'skip') continue;
        const progOk = !m.programId || Boolean(this.db.prepare('SELECT 1 FROM programs WHERE id = ?').get(m.programId));
        this.db.prepare(
          `INSERT OR REPLACE INTO portfolio_memberships (id, project_id, project_lineage, portfolio_id, program_id, sort_order, organizational_priority, leveling_priority, operational_status, planning_status, economic_status, deadline, notes, linked_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          m.id, m.projectId, proj.lineage ?? m.projectLineage, m.portfolioId, progOk ? m.programId : null,
          m.sortOrder, m.organizationalPriority, m.levelingPriority, m.operationalStatus, m.planningStatus,
          m.economicStatus, m.deadline, m.notes, m.linkedAt, nowIso(),
        );
        importedMemberships++;
      }

      // CHR-206-B: Restore external dependencies with honest status remapping.
      // Links are never silently dropped: missing projects/tasks become 'broken',
      // lineage mismatches become 'stale', and cycle-producing links become 'suspended'.
      let importedExternalDependencies = 0;
      const currentLineage = (projectId: string): string | null => {
        const row = this.db.prepare('SELECT lineage FROM projects WHERE id = ?').get(projectId) as { lineage: string | null } | undefined;
        return row?.lineage ?? null;
      };
      const projectTaskInfo = (projectId: string): { taskIds: Set<string>; summaryIds: Set<string>; hasPro: boolean } | null => {
        const row = this.db.prepare('SELECT payload_json FROM projects WHERE id = ?').get(projectId) as { payload_json: string } | undefined;
        if (!row) return null;
        try {
          const p = JSON.parse(row.payload_json) as ChronosProject;
          if (!p.professionalPlan) return { taskIds: new Set(), summaryIds: new Set(), hasPro: false };
          return {
            hasPro: true,
            taskIds: new Set(p.professionalPlan.tasks.map((t) => t.id)),
            summaryIds: new Set(p.professionalPlan.tasks.flatMap((t) => (t.parentId ? [t.parentId] : []))),
          };
        } catch {
          return null;
        }
      };

      for (const raw of body.externalDependencies ?? []) {
        if (!raw || typeof raw !== 'object') continue;
        const srcId = String(raw.sourceProjectId ?? '').trim();
        const dstId = String(raw.targetProjectId ?? '').trim();
        const srcTaskId = String(raw.sourceTaskId ?? '').trim();
        const dstTaskId = String(raw.targetTaskId ?? '').trim();
        const type = String(raw.type ?? '').toUpperCase() as ExternalDependencyType;
        if (!srcId || !dstId || !srcTaskId || !dstTaskId || srcId === dstId) continue;
        if (!VALID_EXTERNAL_DEP_TYPES.has(type)) continue;
        const rawLag = Number(raw.lagMinutes ?? 0);
        const lagMinutes = Number.isFinite(rawLag) && isValidExternalLagMinutes(rawLag) ? Math.trunc(rawLag) : 0;
        const lagBasis: ExternalLagBasis = VALID_EXTERNAL_LAG_BASES.has(raw.lagBasis as ExternalLagBasis)
          ? (raw.lagBasis as ExternalLagBasis)
          : 'working';
        const lagCalendar: ExternalLagCalendar = VALID_EXTERNAL_LAG_CALENDARS.has(raw.lagCalendar as ExternalLagCalendar)
          ? (raw.lagCalendar as ExternalLagCalendar)
          : 'source';
        const notes = typeof raw.notes === 'string' ? raw.notes.slice(0, 500) : '';
        const desiredId = typeof raw.id === 'string' && isValidEntityId(raw.id) ? raw.id : `xd-${randomUUID().slice(0, 12)}`;

        const existingById = this.db.prepare('SELECT id FROM external_dependencies WHERE id = ?').get(desiredId) as { id: string } | undefined;
        if (existingById && conflict === 'skip') continue;
        if (existingById && conflict === 'replace') {
          this.db.prepare('DELETE FROM external_dependencies WHERE id = ?').run(desiredId);
        }
        const existingByTuple = this.db.prepare(
          'SELECT id FROM external_dependencies WHERE source_project_id = ? AND source_task_id = ? AND target_project_id = ? AND target_task_id = ? AND type = ?',
        ).get(srcId, srcTaskId, dstId, dstTaskId, type) as { id: string } | undefined;
        if (existingByTuple && conflict === 'skip') continue;
        if (existingByTuple && conflict === 'replace') {
          this.db.prepare('DELETE FROM external_dependencies WHERE id = ?').run(existingByTuple.id);
        }

        const srcInfo = projectTaskInfo(srcId);
        const dstInfo = projectTaskInfo(dstId);
        const srcLineage = currentLineage(srcId);
        const dstLineage = currentLineage(dstId);
        let status: ExternalDependencyStatus = 'valid';
        let statusReason: string | null = null;
        if (raw.status === 'suspended') {
          status = 'suspended';
          statusReason = typeof raw.statusReason === 'string' ? raw.statusReason.slice(0, 300) : null;
        } else if (!srcInfo || !srcInfo.hasPro) {
          status = 'broken';
          statusReason = `Proyecto origen '${srcId}' no disponible o sin motor de minutos.`;
        } else if (!dstInfo || !dstInfo.hasPro) {
          status = 'broken';
          statusReason = `Proyecto destino '${dstId}' no disponible o sin motor de minutos.`;
        } else if (!srcInfo.taskIds.has(srcTaskId) || srcInfo.summaryIds.has(srcTaskId)) {
          status = 'broken';
          statusReason = `Tarea origen '${srcTaskId}' inexistente o convertida en resumen.`;
        } else if (!dstInfo.taskIds.has(dstTaskId) || dstInfo.summaryIds.has(dstTaskId)) {
          status = 'broken';
          statusReason = `Tarea destino '${dstTaskId}' inexistente o convertida en resumen.`;
        } else if (
          (raw.sourceProjectLineage && srcLineage && raw.sourceProjectLineage !== srcLineage) ||
          (raw.targetProjectLineage && dstLineage && raw.targetProjectLineage !== dstLineage)
        ) {
          status = 'stale';
          statusReason = 'El linaje del proyecto no coincide con el enlace exportado.';
        }
        if (status === 'valid') {
          const cycle = detectGlobalCycle(this.loadMultiProjectInputs(), this.listExternalDependencies(), {
            id: desiredId,
            sourceProjectId: srcId,
            sourceProjectLineage: srcLineage,
            sourceTaskId: srcTaskId,
            targetProjectId: dstId,
            targetProjectLineage: dstLineage,
            targetTaskId: dstTaskId,
            type,
            lagMinutes,
            lagBasis,
            lagCalendar,
            status: 'valid',
            notes,
          });
          if (cycle) {
            status = 'suspended';
            statusReason = 'Ciclo global detectado al importar el paquete.';
          }
        }

        // Keep the exported lineage reference (when the package carried one) so a stale
        // remapping stays detectable until the user explicitly reconfirms it.
        const exportedSrcLineage = typeof raw.sourceProjectLineage === 'string' && raw.sourceProjectLineage.length > 0
          ? raw.sourceProjectLineage : srcLineage;
        const exportedDstLineage = typeof raw.targetProjectLineage === 'string' && raw.targetProjectLineage.length > 0
          ? raw.targetProjectLineage : dstLineage;
        const now = nowIso();
        this.db.prepare(
          `INSERT INTO external_dependencies (
            id, source_project_id, source_project_lineage, source_task_id,
            target_project_id, target_project_lineage, target_task_id,
            type, lag_minutes, lag_basis, lag_calendar, status, status_reason,
            notes, created_at, updated_at, revision
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          desiredId, srcId, exportedSrcLineage, srcTaskId,
          dstId, exportedDstLineage, dstTaskId,
          type, lagMinutes, lagBasis, lagCalendar, status, statusReason,
          notes, now, now, 1,
        );
        importedExternalDependencies++;
      }

      // CHR-206-C: restore shared pools, pool RBS groups, shared resources and links.
      // Identities are kept by id (never rebuilt by name/code); collisions follow the explicit
      // conflict policy, and refs that cannot be satisfied are skipped with a visible warning.
      const warnings: string[] = [];
      let importedPools = 0;
      let importedPoolGroups = 0;
      let importedSharedResources = 0;
      let importedResourceLinks = 0;
      const skippedPools = new Set<string>();

      for (const raw of body.resourcePools ?? []) {
        if (!raw || typeof raw !== 'object') continue;
        const r = raw as Record<string, unknown>;
        const poolId = String(r.id ?? '').trim();
        const portfolioId = String(r.portfolioId ?? '').trim();
        const name = typeof r.name === 'string' ? r.name.trim().slice(0, 160) : '';
        if (!isValidEntityId(poolId) || !name) { warnings.push(`Pool omitido: datos incompletos o id no válido ('${poolId || '?'}').`); continue; }
        if (!this.db.prepare('SELECT 1 FROM portfolios WHERE id = ?').get(portfolioId)) {
          warnings.push(`Pool '${poolId}' omitido: la cartera '${portfolioId}' no existe en este destino.`);
          continue;
        }
        const calCheck = this.validatedCalendars(r.calendars);
        if (!calCheck.ok) { warnings.push(`Pool '${poolId}' omitido: ${calCheck.error}`); continue; }
        const calendarId = typeof r.calendarId === 'string' && calCheck.calendars.some((c) => c.id === r.calendarId)
          ? r.calendarId : calCheck.calendars[0]!.id;
        const timeZone = typeof r.timeZone === 'string' && isValidTimeZone(r.timeZone) ? r.timeZone : 'UTC';
        const existing = this.getPool(poolId);
        if (existing && conflict === 'skip') {
          skippedPools.add(poolId);
          warnings.push(`Pool '${poolId}' ya existía: omitido junto con sus grupos, recursos y enlaces (política skip).`);
          continue;
        }
        const now = nowIso();
        const revision = existing ? existing.revision + 1 : (Number.isInteger(r.revision) && Number(r.revision) >= 1 ? Number(r.revision) : 1);
        const archived = r.archived === true;
        const description = typeof r.description === 'string' ? r.description.slice(0, 2000) : '';
        if (existing) {
          this.db.prepare(
            `UPDATE resource_pools SET portfolio_id=?, name=?, description=?, time_zone=?, calendar_id=?, calendars_json=?, archived=?, updated_at=?, revision=? WHERE id=?`,
          ).run(portfolioId, name, description, timeZone, calendarId, JSON.stringify(calCheck.calendars), archived ? 1 : 0, now, revision, poolId);
        } else {
          const createdAt = typeof r.createdAt === 'string' && r.createdAt ? r.createdAt : now;
          this.db.prepare(
            `INSERT INTO resource_pools (id, portfolio_id, name, description, time_zone, calendar_id, calendars_json, archived, created_at, updated_at, revision)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(poolId, portfolioId, name, description, timeZone, calendarId, JSON.stringify(calCheck.calendars), archived ? 1 : 0, createdAt, now, revision);
        }
        importedPools++;
      }

      // Pool groups may reference parents that appear later in the package: resolve iteratively.
      const pendingGroups = (body.poolResourceGroups ?? []).filter((raw): raw is Record<string, unknown> => Boolean(raw && typeof raw === 'object'));
      let progress = true;
      while (progress && pendingGroups.length > 0) {
        progress = false;
        for (let i = 0; i < pendingGroups.length; i++) {
          const g = pendingGroups[i]!;
          const groupId = String(g.id ?? '').trim();
          const poolId = String(g.poolId ?? '').trim();
          const name = typeof g.name === 'string' ? g.name.trim().slice(0, 120) : '';
          if (!isValidEntityId(groupId) || !name || !this.getPool(poolId)) {
            warnings.push(`Grupo de pool '${groupId || '?'}' omitido: pool '${poolId || '?'}' inexistente o datos no válidos.`);
            pendingGroups.splice(i, 1); i--; progress = true; continue;
          }
          const rawParent = g.parentId === null || g.parentId === undefined || g.parentId === '' ? null : String(g.parentId);
          if (rawParent && !this.db.prepare('SELECT 1 FROM pool_resource_groups WHERE id = ? AND pool_id = ?').get(rawParent, poolId)) {
            const parentStillPending = pendingGroups.some((p) => String(p.id ?? '') === rawParent);
            if (parentStillPending) continue; // wait for parent
          }
          const parentId = rawParent && this.db.prepare('SELECT 1 FROM pool_resource_groups WHERE id = ? AND pool_id = ?').get(rawParent, poolId) ? rawParent : null;
          if (rawParent && parentId === null) warnings.push(`Grupo '${groupId}': el padre '${rawParent}' no existe en el pool; se importa como grupo raíz.`);
          const exists = this.db.prepare('SELECT 1 FROM pool_resource_groups WHERE id = ?').get(groupId);
          pendingGroups.splice(i, 1); i--; progress = true;
          if (exists && conflict === 'skip') continue;
          const code = typeof g.code === 'string' ? g.code.trim().slice(0, 80) : '';
          const category = typeof g.category === 'string' ? g.category.trim().slice(0, 120) : '';
          const order = Number.isInteger(Number(g.order)) ? Number(g.order) : 0;
          const notes = typeof g.notes === 'string' ? g.notes.slice(0, 2000) : '';
          if (exists) {
            this.db.prepare('UPDATE pool_resource_groups SET pool_id=?, parent_id=?, name=?, code=?, category=?, sort_order=?, notes=? WHERE id=?')
              .run(poolId, parentId, name, code, category, order, notes, groupId);
          } else {
            this.db.prepare('INSERT INTO pool_resource_groups (id, pool_id, parent_id, name, code, category, sort_order, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
              .run(groupId, poolId, parentId, name, code, category, order, notes);
          }
          importedPoolGroups++;
        }
      }
      for (const leftover of pendingGroups) {
        const id = String(leftover?.id ?? '?');
        warnings.push(`Grupo de pool '${id}' omitido: no se pudo resolver su jerarquía.`);
      }

      for (const raw of body.sharedResources ?? []) {
        if (!raw || typeof raw !== 'object') continue;
        const r = raw as Record<string, unknown>;
        const resourceId = String(r.id ?? '').trim();
        const poolId = String(r.poolId ?? '').trim();
        if (!isValidEntityId(resourceId)) { warnings.push(`Recurso compartido omitido: id no válido ('${resourceId || '?'}').`); continue; }
        if (skippedPools.has(poolId) && !this.getPool(poolId)) continue; // already reported with its pool
        const pool = this.getPool(poolId);
        if (!pool) { warnings.push(`Recurso compartido '${resourceId}' omitido: pool '${poolId}' inexistente.`); continue; }
        const name = typeof r.name === 'string' ? r.name.trim().slice(0, 200) : '';
        if (!name) { warnings.push(`Recurso compartido '${resourceId}' omitido: nombre vacío.`); continue; }
        const kind = String(r.kind ?? '') as ResourceType;
        if (!RESOURCE_TYPES.includes(kind)) { warnings.push(`Recurso compartido '${resourceId}' omitido: tipo '${String(r.kind)}' no válido.`); continue; }
        const calendarId = r.calendarId === null || r.calendarId === undefined || r.calendarId === '' ? null : String(r.calendarId);
        if (calendarId && !pool.calendars.some((c) => c.id === calendarId)) {
          warnings.push(`Recurso compartido '${resourceId}' omitido: el calendario '${calendarId}' no existe en el pool '${poolId}'.`);
          continue;
        }
        const capacityPct = r.capacityPct === null || r.capacityPct === undefined ? null : Number(r.capacityPct);
        const rate = r.rate === null || r.rate === undefined ? null : Number(r.rate);
        const costPerUnit = r.costPerUnit === null || r.costPerUnit === undefined ? null : Number(r.costPerUnit);
        const currencyRaw = r.currency === null || r.currency === undefined || r.currency === '' ? null : String(r.currency).trim().toUpperCase();
        if (currencyRaw !== null && !/^[A-Z]{3}$/.test(currencyRaw)) { warnings.push(`Recurso compartido '${resourceId}' omitido: divisa no válida.`); continue; }
        const unit = typeof r.unit === 'string' ? r.unit.trim().slice(0, 30) : '';
        const availability = Array.isArray(r.availability)
          ? (r.availability as Array<Record<string, unknown>>).map((w) => ({ start: Number(w?.start), end: Number(w?.end), capacityPct: Number(w?.capacityPct) }))
          : [];
        const rateTable = Array.isArray(r.rateTable)
          ? (r.rateTable as Array<Record<string, unknown>>).map((band) => ({ start: Number(band?.start), end: Number(band?.end), rate: Number(band?.rate) }))
          : [];
        const status = String(r.status ?? 'active') as SharedResourceStatus;
        const validation = validateSharedResourceFields({ kind, calendarId, capacityPct, rate, costPerUnit, rateTable, availability, unit, status });
        if (validation) { warnings.push(`Recurso compartido '${resourceId}' omitido: ${validation}`); continue; }
        let groupId = r.groupId === null || r.groupId === undefined || r.groupId === '' ? null : String(r.groupId);
        if (groupId && !this.db.prepare('SELECT 1 FROM pool_resource_groups WHERE id = ? AND pool_id = ?').get(groupId, poolId)) {
          warnings.push(`Recurso '${resourceId}': su grupo RBS '${groupId}' no existe en el pool; se importa sin grupo.`);
          groupId = null;
        }
        const skills = Array.isArray(r.skills) ? [...new Set((r.skills as unknown[]).filter((s): s is string => typeof s === 'string').map((s) => s.trim().slice(0, 80)).filter(Boolean))].slice(0, 50) : [];
        const existing = this.getSharedResource(resourceId);
        const now = nowIso();
        const cols = [
          poolId, name,
          typeof r.code === 'string' ? r.code.trim().slice(0, 80) : '',
          kind, calendarId, capacityPct, rate, JSON.stringify(rateTable), costPerUnit, currencyRaw, unit,
          JSON.stringify(availability), groupId,
          typeof r.category === 'string' ? r.category.trim().slice(0, 120) : '',
          typeof r.owner === 'string' ? r.owner.trim().slice(0, 200) : '',
          JSON.stringify(skills), r.active !== false ? 1 : 0,
          typeof r.notes === 'string' ? r.notes.slice(0, 4000) : '',
          status,
        ] as const;
        if (existing) {
          if (conflict === 'skip') { warnings.push(`Recurso compartido '${resourceId}' ya existía: omitido (política skip).`); continue; }
          this.db.prepare(
            `UPDATE pool_resources SET pool_id=?, name=?, code=?, kind=?, calendar_id=?, capacity_pct=?, rate=?, rate_table_json=?, cost_per_unit=?, currency=?, unit=?, availability_json=?, group_id=?, category=?, owner=?, skills_json=?, active=?, notes=?, status=?, updated_at=?, revision=? WHERE id=?`,
          ).run(...cols, now, existing.revision + 1, resourceId);
        } else {
          const originRaw = String(r.origin ?? 'imported');
          const origin = originRaw === 'created' || originRaw === 'promoted' ? originRaw : 'imported';
          const originRef = typeof r.originRef === 'string' ? r.originRef.slice(0, 500) : null;
          const createdAt = typeof r.createdAt === 'string' && r.createdAt ? r.createdAt : now;
          const revision = Number.isInteger(r.revision) && Number(r.revision) >= 1 ? Number(r.revision) : 1;
          this.db.prepare(
            `INSERT INTO pool_resources (id, pool_id, name, code, kind, calendar_id, capacity_pct, rate, rate_table_json, cost_per_unit, currency, unit, availability_json, group_id, category, owner, skills_json, active, notes, status, origin, origin_ref, created_at, updated_at, revision)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(resourceId, ...cols, origin, originRef, createdAt, now, revision);
        }
        importedSharedResources++;
      }

      for (const raw of body.resourceLinks ?? []) {
        if (!raw || typeof raw !== 'object') continue;
        const k = raw as Record<string, unknown>;
        const projectId = String(k.projectId ?? '').trim();
        const localResourceId = String(k.localResourceId ?? '').trim();
        const poolId = String(k.poolId ?? '').trim();
        const sharedResourceId = String(k.sharedResourceId ?? '').trim();
        const desiredId = typeof k.id === 'string' && isValidEntityId(k.id) ? k.id : `rl-${randomUUID().slice(0, 12)}`;
        if (!projectId || !localResourceId || !poolId || !sharedResourceId) {
          warnings.push(`Enlace '${desiredId}' omitido: referencias incompletas.`);
          continue;
        }
        if (skippedPools.has(poolId) && !this.getPool(poolId)) continue;
        const pool = this.getPool(poolId);
        const shared = this.getSharedResource(sharedResourceId);
        if (!pool || !shared || shared.poolId !== poolId) {
          warnings.push(`Enlace '${desiredId}' omitido: el pool '${poolId}' o el recurso compartido '${sharedResourceId}' no existen en el destino.`);
          continue;
        }
        const existingById = this.getResourceLink(desiredId);
        if (existingById && conflict === 'skip') continue;
        const tupleLocal = this.db.prepare('SELECT id FROM resource_links WHERE project_id = ? AND local_resource_id = ? AND id != ?').get(projectId, localResourceId, desiredId) as { id: string } | undefined;
        const tupleShared = this.db.prepare('SELECT id FROM resource_links WHERE project_id = ? AND shared_resource_id = ? AND id != ?').get(projectId, sharedResourceId, desiredId) as { id: string } | undefined;
        if (tupleLocal || tupleShared) {
          if (conflict === 'skip') {
            warnings.push(`Enlace '${desiredId}' omitido: el proyecto '${projectId}' ya tiene un enlace para ese recurso local o compartido.`);
            continue;
          }
          if (tupleLocal) this.db.prepare('DELETE FROM resource_links WHERE id = ?').run(tupleLocal.id);
          if (tupleShared) this.db.prepare('DELETE FROM resource_links WHERE id = ?').run(tupleShared.id);
        }
        const projRow = this.db.prepare('SELECT lineage, payload_json FROM projects WHERE id = ?').get(projectId) as { lineage: string | null; payload_json: string } | undefined;
        let localKind: string | null = null;
        if (projRow) {
          try {
            const p = JSON.parse(projRow.payload_json) as ChronosProject;
            localKind = p.professionalPlan?.resources.find((res) => res.id === localResourceId)?.kind ?? null;
          } catch { localKind = null; }
        }
        const exportedLineage = typeof k.projectLineage === 'string' && k.projectLineage.length > 0 ? k.projectLineage : null;
        const currentLineage = projRow?.lineage ?? null;
        const exportedStatus = String(k.status ?? 'valid') as ResourceLinkStatus;
        let status: ResourceLinkStatus = 'valid';
        let statusReason: string | null = null;
        if (exportedStatus === 'suspended') {
          status = 'suspended';
          statusReason = typeof k.statusReason === 'string' ? k.statusReason.slice(0, 300) : null;
        } else if (exportedStatus === 'broken') {
          status = 'broken';
          statusReason = typeof k.statusReason === 'string' ? k.statusReason.slice(0, 300) : 'Referencia rota en el paquete importado.';
        } else if (!projRow) {
          status = 'broken'; statusReason = `Proyecto '${projectId}' no encontrado en el destino.`;
        } else if (!localKind) {
          status = 'broken'; statusReason = `Recurso local '${localResourceId}' inexistente en el proyecto.`;
        } else if (localKind !== shared.kind) {
          status = 'broken'; statusReason = `Tipo incompatible: local '${localKind}' frente a compartido '${shared.kind}'.`;
        } else if (shared.status === 'archived') {
          status = 'broken'; statusReason = 'Recurso compartido archivado.';
        } else if (exportedLineage && currentLineage && exportedLineage !== currentLineage) {
          status = 'stale'; statusReason = 'El linaje del proyecto no coincide con el enlace exportado.';
        }
        const now = nowIso();
        const localLabel = typeof k.localLabel === 'string' && k.localLabel ? k.localLabel.slice(0, 160) : null;
        const notes = typeof k.notes === 'string' ? k.notes.slice(0, 1000) : '';
        const projectLineage = exportedLineage ?? currentLineage;
        if (existingById) {
          this.db.prepare(
            `UPDATE resource_links SET project_id=?, project_lineage=?, local_resource_id=?, pool_id=?, shared_resource_id=?, status=?, status_reason=?, local_label=?, notes=?, updated_at=?, revision=? WHERE id=?`,
          ).run(projectId, projectLineage, localResourceId, poolId, sharedResourceId, status, statusReason, localLabel, notes, now, existingById.revision + 1, desiredId);
        } else {
          const createdAt = typeof k.createdAt === 'string' && k.createdAt ? k.createdAt : now;
          const revision = Number.isInteger(k.revision) && Number(k.revision) >= 1 ? Number(k.revision) : 1;
          this.db.prepare(
            `INSERT INTO resource_links (id, project_id, project_lineage, local_resource_id, pool_id, shared_resource_id, status, status_reason, local_label, notes, created_at, updated_at, revision)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(desiredId, projectId, projectLineage, localResourceId, poolId, sharedResourceId, status, statusReason, localLabel, notes, createdAt, now, revision);
        }
        importedResourceLinks++;
      }

      const structureRevision = this.bumpStructureRevision();
      const externalLinksRevision = importedExternalDependencies > 0
        ? this.bumpExternalLinksRevision()
        : this.getExternalLinksRevision();
      const poolsRevision = (importedPools + importedPoolGroups + importedSharedResources) > 0
        ? this.bumpPoolsRevision()
        : this.getPoolsRevision();
      const resourceLinksRevision = importedResourceLinks > 0
        ? this.bumpResourceLinksRevision()
        : this.getResourceLinksRevision();
      return {
        ok: true,
        data: {
          importedPortfolios,
          importedPrograms,
          importedMemberships,
          importedProjects,
          importedExternalDependencies,
          importedPools,
          importedPoolGroups,
          importedSharedResources,
          importedResourceLinks,
          warnings,
          structureRevision,
          externalLinksRevision,
          poolsRevision,
          resourceLinksRevision,
        },
      };
    });
  }
}
