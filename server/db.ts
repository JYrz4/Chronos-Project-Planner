import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { buildDemoProjects, isDemoProject } from '../engine/demoData.js';
import type { ChronosProject } from '../engine/types.js';
import { validateProjectPayload } from '../engine/validation.js';
import { PortfolioStore } from './portfolio-store.js';

export interface TrashItem {
  trashId: string;
  projectId: string;
  name: string;
  code: string;
  deletedAt: string;
  reason: string;
  taskCount: number;
  damaged: boolean;
}

export interface TrashSnapshot {
  id: string;
  deletedAt: string;
  reason: string;
  project: ChronosProject;
}

/** A row that could not be read or validated. Its original text is kept verbatim and never interpreted. */
export interface DamagedRow {
  table: 'projects' | 'deleted_backups';
  id: string;
  projectId: string;
  revision: number | null;
  /** 'logical' = the JSON cannot be read; 'restorability' = it reads but fails the import contract. */
  level: 'logical' | 'restorability';
  reason: string;
  payloadText: string;
}

export interface QuarantineEntry {
  id: string;
  sourceTable: string;
  sourceId: string;
  projectId: string;
  revision: number | null;
  reason: string;
  quarantinedAt: string;
  bytes: number;
}

type ProjectRow = { id: string; revision: number; payload_json: string; lineage: string | null; last_operation: string | null };

/** Canonical JSON with sorted keys, used for semantic comparisons (A-22, A-23). */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).filter((key) => record[key] !== undefined).sort()
      .map((key) => JSON.stringify(key) + ':' + canonical(record[key])).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** Content identity of a project: ignores storage metadata (revision, lineage, updatedAt). */
export function projectFingerprint(project: ChronosProject): string {
  const normalized = validateProjectPayload(project);
  const value = normalized.ok ? normalized.project : project;
  return canonical({ ...value, revision: undefined, lineage: undefined, updatedAt: undefined });
}

export class ChronosDatabase {
  private db: DatabaseSync;
  public readonly portfolio: PortfolioStore;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath, { timeout: 5000 });
    this.portfolio = new PortfolioStore(this.db, <T>(action: () => T) => this.transaction(action));
    try {
      this.initialize();
    } catch (error) {
      // A damaged file must not stay locked by this process (it is set aside or inspected afterwards).
      try { this.db.close(); } catch { /* already closed */ }
      throw error;
    }
  }

  private initialize(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        name TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS deleted_backups (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        deleted_at TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT 'user-delete'
      );
      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS deleted_project_revisions (
        id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS quarantine (
        id TEXT PRIMARY KEY,
        source_table TEXT NOT NULL,
        source_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        revision INTEGER,
        reason TEXT NOT NULL,
        payload_text TEXT NOT NULL,
        quarantined_at TEXT NOT NULL
      );
    `);

    this.ensureSchemaCompatibility();
    // Fresh databases intentionally start completely empty (0 projects).
    // Demos are only loaded on explicit user request and never repopulated automatically.
  }

  private ensureSchemaCompatibility(): void {
    this.transaction(() => {
      const trashColumns = this.db.prepare('PRAGMA table_info(deleted_backups)').all();
      if (!trashColumns.some((c) => c.name === 'reason')) {
        this.db.exec("ALTER TABLE deleted_backups ADD COLUMN reason TEXT NOT NULL DEFAULT 'user-delete'");
      }
      const projectColumns = this.db.prepare('PRAGMA table_info(projects)').all();
      if (!projectColumns.some((c) => c.name === 'revision')) {
        this.db.exec('ALTER TABLE projects ADD COLUMN revision INTEGER NOT NULL DEFAULT 1');
      }
      // Lineage: an opaque identity of the stored base. A restored or re-created project receives a new one,
      // so a tab holding an older base gets a conflict even if the revision number repeats (ABA, A-21).
      if (!projectColumns.some((c) => c.name === 'lineage')) this.db.exec('ALTER TABLE projects ADD COLUMN lineage TEXT');
      if (!projectColumns.some((c) => c.name === 'last_operation')) this.db.exec('ALTER TABLE projects ADD COLUMN last_operation TEXT');
      this.db.exec("UPDATE projects SET lineage = lower(hex(randomblob(16))) WHERE lineage IS NULL OR lineage = ''");
    });
    this.portfolio.ensureSchema();
  }

  public transaction<T>(action: () => T): T {
    if (this.db.isTransaction) return action();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Physical integrity of the SQLite file ('ok' or the first problems SQLite reports). */
  public physicalIntegrity(): string[] {
    return this.db.prepare('PRAGMA quick_check(20)').all().map((row) => String(Object.values(row)[0]));
  }

  public getSetting<T>(key: string, fallback: T): T {
    const row = this.db
      .prepare('SELECT value_json FROM app_settings WHERE key = ?')
      .get(key) as { value_json: string } | undefined;
    if (!row) return fallback;
    try {
      return JSON.parse(row.value_json) as T;
    } catch {
      return fallback;
    }
  }

  public setSetting<T>(key: string, value: T): void {
    this.db
      .prepare(
        `INSERT INTO app_settings (key, value_json)
         VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
      )
      .run(key, JSON.stringify(value));
  }

  public listProjects(includeArchived = true, onInvalid?: (id: string) => void): ChronosProject[] {
    const sql = includeArchived
      ? 'SELECT id, revision, payload_json, lineage, last_operation FROM projects ORDER BY updated_at DESC'
      : "SELECT id, revision, payload_json, lineage, last_operation FROM projects WHERE status != 'archived' ORDER BY updated_at DESC";
    const projects: ChronosProject[] = [];
    for (const row of this.db.prepare(sql).iterate() as Iterable<ProjectRow>) {
      try { projects.push(this.parseProject(row)); }
      catch (error) {
        if (!onInvalid) throw error;
        onInvalid(row.id);
      }
    }
    return projects;
  }

  private parseProject(row: ProjectRow): ChronosProject {
    const project = JSON.parse(row.payload_json) as ChronosProject;
    if (!project || typeof project !== 'object' || project.id !== row.id) throw new Error('El identificador de proyecto en SQLite no coincide.');
    return { ...project, revision: row.revision, lineage: row.lineage ?? undefined };
  }

  /**
   * Reads every project and trash row and separates the restorable ones from the damaged ones.
   * Damaged rows keep their original text; nothing in them is executed or interpreted beyond JSON parsing.
   */
  public inspect(): { projects: ChronosProject[]; trash: TrashSnapshot[]; damaged: DamagedRow[] } {
    const projects: ChronosProject[] = [];
    const trash: TrashSnapshot[] = [];
    const damaged: DamagedRow[] = [];
    const check = (text: string, expectedId: string | null): { project?: ChronosProject; level?: DamagedRow['level']; reason?: string } => {
      let parsed: unknown;
      try { parsed = JSON.parse(text); }
      catch { return { level: 'logical', reason: 'El contenido JSON no se puede leer (posiblemente truncado).' }; }
      if (!parsed || typeof parsed !== 'object' || (expectedId !== null && (parsed as ChronosProject).id !== expectedId)) {
        return { level: 'logical', reason: 'El identificador interno no coincide con la fila.' };
      }
      const validated = validateProjectPayload(parsed);
      if (!validated.ok) return { level: 'restorability', reason: validated.errors.slice(0, 5).join(' ') };
      return { project: validated.project };
    };
    for (const row of this.db.prepare('SELECT id, revision, payload_json, lineage, last_operation FROM projects ORDER BY id').iterate() as Iterable<ProjectRow>) {
      const result = check(row.payload_json, row.id);
      if (result.project) projects.push({ ...result.project, revision: row.revision, lineage: row.lineage ?? undefined });
      else damaged.push({ table: 'projects', id: row.id, projectId: row.id, revision: row.revision, level: result.level!, reason: result.reason!, payloadText: row.payload_json });
    }
    for (const row of this.db.prepare('SELECT id, project_id, deleted_at, payload_json, reason FROM deleted_backups ORDER BY id').all()) {
      const result = check(String(row.payload_json), null);
      if (result.project) {
        trash.push({ id: String(row.id), deletedAt: String(row.deleted_at), reason: String(row.reason), project: result.project });
      } else {
        damaged.push({ table: 'deleted_backups', id: String(row.id), projectId: String(row.project_id), revision: null,
          level: result.level!, reason: result.reason!, payloadText: String(row.payload_json) });
      }
    }
    return { projects, trash, damaged };
  }

  public getProject(id: string): ChronosProject | null {
    const row = this.db
      .prepare('SELECT id, revision, payload_json, lineage, last_operation FROM projects WHERE id = ?')
      .get(id) as ProjectRow | undefined;
    return row ? this.parseProject(row) : null;
  }

  /** Revision, lineage and last operation of a stored project without parsing its JSON. */
  public getProjectState(id: string): { revision: number; lineage: string; lastOperation: string | null } | null {
    const row = this.db.prepare('SELECT revision, lineage, last_operation FROM projects WHERE id = ?').get(id);
    return row ? { revision: Number(row.revision), lineage: String(row.lineage), lastOperation: row.last_operation === null ? null : String(row.last_operation) } : null;
  }

  /**
   * Inserts a project with a fresh lineage. Its revision continues after any revision this id had before
   * (deleted or carried by the package), so revision numbers never go backwards for the same id.
   */
  public insertProject(project: ChronosProject, operationId: string | null = null): ChronosProject | null {
    return this.transaction(() => {
      const deleted = this.db.prepare('SELECT revision FROM deleted_project_revisions WHERE id = ?').get(project.id);
      const floor = Math.max(Number(deleted?.revision ?? 0), Number.isSafeInteger(project.revision) ? project.revision! : 0);
      const updated: ChronosProject = { ...project, updatedAt: new Date().toISOString(), revision: floor + 1, lineage: randomUUID() };
      const result = this.db.prepare(`INSERT INTO projects (id, status, name, updated_at, payload_json, revision, lineage, last_operation)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`)
        .run(updated.id, updated.status, updated.name, updated.updatedAt, JSON.stringify(updated), updated.revision!, updated.lineage!, operationId);
      return result.changes ? updated : null;
    });
  }

  /**
   * Optimistic update: succeeds only when both the revision and the lineage match the stored base.
   * A missing lineage (an older client or draft) never matches.
   */
  public updateProject(project: ChronosProject, expectedRevision: number, expectedLineage: string | undefined, operationId: string | null = null): ChronosProject | null {
    if (!expectedLineage) return null;
    const updated: ChronosProject = { ...project, updatedAt: new Date().toISOString(), revision: expectedRevision + 1, lineage: expectedLineage };
    const result = this.db.prepare(`UPDATE projects SET status = ?, name = ?, updated_at = ?,
      payload_json = ?, revision = revision + 1, last_operation = ? WHERE id = ? AND revision = ? AND lineage = ?`)
      .run(updated.status, updated.name, updated.updatedAt, JSON.stringify(updated), operationId, updated.id, expectedRevision, expectedLineage);
    return result.changes ? updated : null;
  }

  public upsertProject(project: ChronosProject): ChronosProject {
    return this.transaction(() => {
      const existing = this.getProjectState(project.id);
      return existing
        ? this.updateProject(project, existing.revision, existing.lineage)!
        : this.insertProject(project)!;
    });
  }

  public importProject(project: ChronosProject): ChronosProject {
    const copy = this.insertProject(project);
    return copy ?? this.insertProject({ ...project, id: `proj-${randomUUID()}`, revision: undefined })!;
  }

  /**
   * Moves a project to the trash. A row whose JSON cannot be read is moved to the quarantine instead,
   * with its original text, so even a damaged row can be removed from the list without losing it.
   */
  public deleteProject(id: string, reason = 'user-delete'): boolean {
    return this.transaction(() => {
      const row = this.db.prepare('SELECT id, revision, payload_json, lineage, last_operation FROM projects WHERE id = ?').get(id) as ProjectRow | undefined;
      if (!row) return false;
      this.db.prepare(`INSERT INTO deleted_project_revisions (id, revision) VALUES (?, ?)
        ON CONFLICT(id) DO UPDATE SET revision = MAX(deleted_project_revisions.revision, excluded.revision)`).run(id, row.revision);
      let existing: ChronosProject | null = null;
      try { existing = this.parseProject(row); } catch { existing = null; }
      if (existing) {
        this.db.prepare('INSERT INTO deleted_backups (id, project_id, deleted_at, payload_json, reason) VALUES (?, ?, ?, ?, ?)')
          .run(`del-${randomUUID()}`, id, new Date().toISOString(), JSON.stringify(existing), reason);
      } else {
        this.insertQuarantine('projects', id, id, row.revision, `${reason}: fila ilegible apartada al eliminar`, row.payload_json);
      }
      this.db.prepare('DELETE FROM projects WHERE id = ?').run(id);
      this.portfolio.markExternalDependenciesBrokenForProject(id, 'Proyecto eliminado (movido a papelera).');
      this.portfolio.markResourceLinksBrokenForProject(id, 'Proyecto eliminado (movido a papelera).');
      return true;
    });
  }

  private insertQuarantine(table: string, sourceId: string, projectId: string, revision: number | null, reason: string, text: string): string {
    const id = `qua-${randomUUID()}`;
    this.db.prepare(`INSERT INTO quarantine (id, source_table, source_id, project_id, revision, reason, payload_text, quarantined_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(id, table, sourceId, projectId, revision, reason.slice(0, 2000), text, new Date().toISOString());
    return id;
  }

  /** Moves one damaged row (project or trash) to the quarantine. Requires the row to be really unrestorable. */
  public quarantineRow(table: 'projects' | 'deleted_backups', id: string): { ok: true; quarantineId: string } | { ok: false; error: string } {
    return this.transaction(() => {
      const damaged = this.inspect().damaged.find((row) => row.table === table && row.id === id);
      if (!damaged) return { ok: false as const, error: 'La fila no existe o se puede restaurar: no se aparta.' };
      if (table === 'projects' && damaged.revision !== null) {
        this.db.prepare(`INSERT INTO deleted_project_revisions (id, revision) VALUES (?, ?)
          ON CONFLICT(id) DO UPDATE SET revision = MAX(deleted_project_revisions.revision, excluded.revision)`).run(id, damaged.revision);
      }
      const quarantineId = this.insertQuarantine(table, id, damaged.projectId, damaged.revision, `${damaged.level}: ${damaged.reason}`, damaged.payloadText);
      this.db.prepare(`DELETE FROM ${table === 'projects' ? 'projects' : 'deleted_backups'} WHERE id = ?`).run(id);
      return { ok: true as const, quarantineId };
    });
  }

  /** Stores rows carried by a backup package or excluded from a partial restore. Idempotent by content. */
  public hasQuarantine(entry: { sourceTable: string; sourceId: string; payloadText: string }): boolean {
    return !!this.db.prepare('SELECT 1 FROM quarantine WHERE source_table = ? AND source_id = ? AND payload_text = ?')
      .get(entry.sourceTable, entry.sourceId, entry.payloadText);
  }

  public addQuarantine(entry: { sourceTable: string; sourceId: string; projectId: string; revision: number | null; reason: string; payloadText: string }): boolean {
    if (this.hasQuarantine(entry)) return false;
    this.insertQuarantine(entry.sourceTable, entry.sourceId, entry.projectId, entry.revision, entry.reason, entry.payloadText);
    return true;
  }

  public listQuarantine(): QuarantineEntry[] {
    return this.db.prepare(`SELECT id, source_table, source_id, project_id, revision, reason, quarantined_at, length(payload_text) AS bytes
      FROM quarantine ORDER BY quarantined_at DESC`).all().map((row) => ({
      id: String(row.id), sourceTable: String(row.source_table), sourceId: String(row.source_id), projectId: String(row.project_id),
      revision: row.revision === null ? null : Number(row.revision), reason: String(row.reason), quarantinedAt: String(row.quarantined_at),
      bytes: Number(row.bytes),
    }));
  }

  public getQuarantineText(id: string): string | null {
    const row = this.db.prepare('SELECT payload_text FROM quarantine WHERE id = ?').get(id);
    return row ? String(row.payload_text) : null;
  }

  public quarantineRows(): Array<QuarantineEntry & { payloadText: string }> {
    return this.listQuarantine().map((entry) => ({ ...entry, payloadText: this.getQuarantineText(entry.id) ?? '' }));
  }

  public listTrash(): TrashItem[] {
    const rows = this.db
      .prepare(
        'SELECT id, project_id, deleted_at, payload_json, reason FROM deleted_backups ORDER BY deleted_at DESC',
      )
      .all() as Array<{
      id: string;
      project_id: string;
      deleted_at: string;
      payload_json: string;
      reason: string;
    }>;

    return rows.map((r) => {
      let name = r.project_id;
      let code = 'PRJ';
      let taskCount = 0;
      let damaged = false;
      try {
        const parsed = JSON.parse(r.payload_json) as ChronosProject;
        name = parsed.name || r.project_id;
        code = parsed.code || 'PRJ';
        const tasks = parsed.professionalPlan?.tasks ?? parsed.tasks;
        taskCount = Array.isArray(tasks) ? tasks.length : 0;
      } catch {
        damaged = true;
      }
      return {
        trashId: r.id,
        projectId: r.project_id,
        name,
        code,
        deletedAt: r.deleted_at,
        reason: r.reason || 'user-delete',
        taskCount,
        damaged,
      };
    });
  }

  /** Imports a trash entry unless an equivalent one (same project content and deletion time) exists. */
  public hasEquivalentTrash(entry: TrashSnapshot): boolean {
    const fingerprint = projectFingerprint(entry.project);
    for (const row of this.db.prepare('SELECT id, project_id, deleted_at, payload_json FROM deleted_backups WHERE project_id = ?').all(entry.project.id)) {
      if (String(row.deleted_at) !== entry.deletedAt) continue;
      try {
        if (projectFingerprint(JSON.parse(String(row.payload_json)) as ChronosProject) === fingerprint) return true;
      } catch { /* A damaged row is never considered equivalent. */ }
    }
    return false;
  }

  public importTrashSnapshot(entry: TrashSnapshot): boolean {
    if (this.hasEquivalentTrash(entry)) return false;
    const taken = this.db.prepare('SELECT 1 FROM deleted_backups WHERE id = ?').get(entry.id);
    this.db.prepare('INSERT INTO deleted_backups (id, project_id, deleted_at, payload_json, reason) VALUES (?, ?, ?, ?, ?)')
      .run(taken ? `del-${randomUUID()}` : entry.id, entry.project.id, entry.deletedAt, JSON.stringify(entry.project), entry.reason);
    if (entry.project.revision) {
      this.db.prepare(`INSERT INTO deleted_project_revisions (id, revision) VALUES (?, ?)
        ON CONFLICT(id) DO UPDATE SET revision = MAX(deleted_project_revisions.revision, excluded.revision)`)
        .run(entry.project.id, entry.project.revision);
    }
    return true;
  }

  public restoreFromTrash(trashId: string): ChronosProject | null {
    return this.transaction(() => {
      const row = this.db.prepare('SELECT payload_json FROM deleted_backups WHERE id = ?')
        .get(trashId) as { payload_json: string } | undefined;
      if (!row) return null;
      const validated = validateProjectPayload(row.payload_json);
      if (!validated.ok) throw new Error(`El elemento de la papelera no se puede recuperar: ${validated.errors.slice(0, 3).join(' ')}`);
      const project = validated.project;
      const restored = this.insertProject(project) ?? this.importProject({ ...project, name: `${project.name} (recuperado)`.slice(0, 200) });
      this.db.prepare('DELETE FROM deleted_backups WHERE id = ?').run(trashId);
      return restored;
    });
  }

  public purgeTrashItem(trashId: string): boolean {
    const res = this.db.prepare('DELETE FROM deleted_backups WHERE id = ?').run(trashId);
    return res.changes > 0;
  }

  public emptyTrash(): number {
    const res = this.db.prepare('DELETE FROM deleted_backups').run();
    return Number(res.changes ?? 0);
  }

  public loadDemos(): ChronosProject[] {
    return this.transaction(() => {
      for (const project of buildDemoProjects()) {
        const validated = validateProjectPayload(project);
        if (!validated.ok) throw new Error(`Ejemplo no válido: ${validated.errors.join(' ')}`);
        this.insertProject(validated.project);
      }
      return this.listProjects(true, () => undefined);
    });
  }

  public resetDemos(): ChronosProject[] {
    return this.loadDemos();
  }

  /**
   * Removes ONLY recognized demo projects after archiving each copy in deleted_backups.
   * User-created projects are never modified or deleted.
   */
  public removeDemos(): { removedIds: string[]; remaining: ChronosProject[] } {
    return this.transaction(() => {
      const all = this.listProjects(true, () => undefined);
      const removedIds: string[] = [];
      for (const proj of all) {
        if (isDemoProject(proj) && this.deleteProject(proj.id, 'demo-removed')) {
          removedIds.push(proj.id);
        }
      }
      return { removedIds, remaining: all.filter((project) => !removedIds.includes(project.id)) };
    });
  }

  public checkpoint(): void {
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
      // Ignore checkpoint errors on closed or in-memory DBs
    }
  }

  public close(): void {
    this.checkpoint();
    this.db.close();
  }
}
