import fs from 'node:fs';
import path from 'node:path';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { ChronosProject } from '../engine/types.js';
import { LIMITS, validateProjectPayload } from '../engine/validation.js';
import { projectFingerprint, type ChronosDatabase, type TrashSnapshot } from './db.js';

type Location = 'local' | 'external';

export interface DestinationStatus {
  status: 'ok' | 'error';
  filename?: string;
  error?: string;
  /** 'complete' = every row restorable; 'partial' = damaged rows travel in the package quarantine. */
  verification?: 'complete' | 'partial';
}

/** Tiered retention for automatic copies. Manual and pre-restore copies are never pruned automatically. */
export interface RetentionPolicy {
  recent: number;
  hourly: number;
  daily: number;
  weekly: number;
}
export const DEFAULT_RETENTION: RetentionPolicy = { recent: 10, hourly: 24, daily: 7, weekly: 4 };

export interface BackupSettings {
  autoBackupEnabled: boolean;
  retention: RetentionPolicy;
  /** v1.2 compatibility: the number of recent automatic copies (= retention.recent). */
  retentionCount: number;
  externalBackupDir: string | null;
  lastBackupAt: string | null;
  lastBackupStatus: 'ok' | 'error' | null;
  lastBackupError: string | null;
  lastBackupWarning: string | null;
  destinations: Partial<Record<Location, DestinationStatus>>;
}

export type BackupKind = 'auto' | 'manual' | 'pre-restore';

export interface BackupFileEntry {
  filename: string;
  location: Location;
  fullPath: string;
  createdAt: string;
  sizeBytes: number;
  projectCount: number;
  managed: boolean;
  kind: BackupKind;
  reason: string;
  complete: boolean;
}

export interface QuarantinePackageEntry {
  sourceTable: string;
  sourceId: string;
  projectId: string;
  revision: number | null;
  reason: string;
  /** Original text, kept verbatim. It is never executed or interpreted as instructions. */
  payloadText: string;
}

export interface ChronosBackupPackage {
  schema: 'chronos-backup/v2';
  version: string;
  createdAt: string;
  reason: string;
  kind: BackupKind;
  /** False when some stored rows could not be restored and travel only in `quarantine`. */
  complete: boolean;
  projects: ChronosProject[];
  trash: TrashSnapshot[];
  quarantine: QuarantinePackageEntry[];
  /** Informative only: restoring or importing never applies these local settings. */
  settings: { autoBackupEnabled: boolean; retentionCount: number; retention: RetentionPolicy };
  part?: { setId: string; index: number; count: number };
}

export interface PackageReport {
  schema: string;
  createdAt: string | null;
  complete: boolean;
  projects: Array<{ index: number; id: string; name: string; tasks: number; status: 'new' | 'identical' | 'conflict' }>;
  invalidProjects: Array<{ index: number; id: string; name: string; errors: string[] }>;
  trash: { valid: number; invalid: number };
  quarantine: number;
  settings: Record<string, unknown> | null;
  part: { index: number; count: number } | null;
}

export type ConflictStrategy = 'keep-both' | 'skip' | 'replace';
type BackupResult = { created: boolean; filename?: string; settings: BackupSettings };
export type RestoreResult =
  | { ok: true; restoredCount: number; projects: ChronosProject[]; imported: ChronosProject[]; skipped: number;
      conflicts: number; quarantined: number; report: PackageReport }
  | { ok: false; error: string; report?: PackageReport; needsConfirmation?: boolean };

export const MAX_BACKUP_BYTES = 64 * 1024 * 1024;
const NAME = /^chronos-backup-[A-Za-z0-9_-]+\.json$/;
const CADENCE = 12_000;
const RETRY = 60_000;

function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function safeDirectory(directory: string, create = false): string {
  if (!path.isAbsolute(directory)) throw new Error('Seleccione una carpeta local con ruta absoluta.');
  const resolved = path.resolve(directory);
  const root = path.parse(resolved).root;
  if (resolved === root || (process.platform === 'win32' && root.startsWith('\\\\'))) {
    throw new Error('Seleccione una subcarpeta de una unidad local.');
  }
  let current = root;
  for (const component of resolved.slice(root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    if (!fs.existsSync(current) && create) fs.mkdirSync(current);
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink() || !stat.isDirectory() || !samePath(fs.realpathSync.native(current), current)) {
      throw new Error('La carpeta de copias no puede contener enlaces ni redirecciones.');
    }
  }
  return resolved;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isCount(value: unknown, max = 500): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max;
}

export function kindOf(reason: string): BackupKind {
  if (reason === 'manual' || reason === 'descarga-manual') return 'manual';
  if (reason.startsWith('pre-')) return 'pre-restore';
  return 'auto';
}

function readBackup(directory: string, filename: string): { raw: Record<string, unknown>; bytes: number; modified: number; file: string } {
  if (!NAME.test(filename)) throw new Error('Nombre de copia de seguridad no válido.');
  const file = path.join(directory, filename);
  const initial = fs.lstatSync(file);
  if (!initial.isFile() || initial.nlink !== 1 || initial.size > MAX_BACKUP_BYTES ||
      !samePath(fs.realpathSync.native(file), file)) throw new Error('La copia no es un archivo regular admitido.');
  const fd = fs.openSync(file, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.ino !== initial.ino || stat.dev !== initial.dev || stat.size > MAX_BACKUP_BYTES) {
      throw new Error('La copia cambió mientras se abría.');
    }
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const count = fs.readSync(fd, buffer, offset, stat.size - offset, offset);
      if (!count) throw new Error('La copia está incompleta.');
      offset += count;
    }
    const raw: unknown = JSON.parse(buffer.toString('utf8'));
    if (!isObject(raw) || !Array.isArray(raw.projects) ||
      (raw.schema !== 'chronos-backup/v1' && raw.schema !== 'chronos-backup/v2')) {
      throw new Error('Formato de respaldo incompatible.');
    }
    return { raw, bytes: stat.size, modified: stat.mtimeMs, file };
  } finally { fs.closeSync(fd); }
}

interface AnalyzedPackage {
  report: PackageReport;
  projects: ChronosProject[];
  invalid: QuarantinePackageEntry[];
  trash: TrashSnapshot[];
  quarantine: QuarantinePackageEntry[];
}

/** Reads a package with the import contract. Nothing is written. */
function analyzePackage(raw: unknown): AnalyzedPackage {
  if (!isObject(raw) || !Array.isArray(raw.projects) ||
    (raw.schema !== 'chronos-backup/v1' && raw.schema !== 'chronos-backup/v2')) {
    throw new Error('Formato de respaldo incompatible.');
  }
  const report: PackageReport = {
    schema: String(raw.schema), createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : null, complete: true,
    projects: [], invalidProjects: [], trash: { valid: 0, invalid: 0 }, quarantine: 0,
    settings: isObject(raw.settings) ? raw.settings : null,
    part: isObject(raw.part) && isCount(raw.part.index, 10_000) && isCount(raw.part.count, 10_000) ? { index: raw.part.index, count: raw.part.count } : null,
  };
  const projects: ChronosProject[] = [];
  const invalid: QuarantinePackageEntry[] = [];
  raw.projects.forEach((value, index) => {
    const validated = validateProjectPayload(value);
    const record = isObject(value) ? value : {};
    const id = typeof record.id === 'string' ? record.id.slice(0, 100) : `#${index + 1}`;
    if (validated.ok) {
      projects.push(validated.project);
      report.projects.push({ index, id: validated.project.id, name: validated.project.name,
        tasks: (validated.project.professionalPlan?.tasks ?? validated.project.tasks).length, status: 'new' });
    } else {
      report.invalidProjects.push({ index, id, name: typeof record.name === 'string' ? record.name.slice(0, 200) : id, errors: validated.errors.slice(0, 8) });
      invalid.push({ sourceTable: 'backup-projects', sourceId: id, projectId: id, revision: null,
        reason: `No restaurable: ${validated.errors.slice(0, 5).join(' ')}`, payloadText: JSON.stringify(value) ?? 'null' });
    }
  });
  if (new Set(projects.map((project) => project.id)).size !== projects.length) throw new Error('La copia contiene proyectos con ID duplicado.');
  const trash: TrashSnapshot[] = [];
  const quarantine: QuarantinePackageEntry[] = [];
  if (raw.schema === 'chronos-backup/v2') {
    if (!Array.isArray(raw.trash)) throw new Error('La papelera de la copia no es una lista.');
    for (const item of raw.trash) {
      const valid = isObject(item) && typeof item.id === 'string' && item.id.length > 0 && item.id.length <= 200 &&
        typeof item.deletedAt === 'string' && Number.isFinite(Date.parse(item.deletedAt)) &&
        typeof item.reason === 'string' && item.reason.length <= 120;
      const validated = valid ? validateProjectPayload(item.project) : null;
      if (valid && validated?.ok) {
        trash.push({ id: item.id as string, deletedAt: item.deletedAt as string, reason: item.reason as string, project: validated.project });
        report.trash.valid++;
      } else {
        report.trash.invalid++;
        quarantine.push({ sourceTable: 'backup-trash', sourceId: isObject(item) && typeof item.id === 'string' ? item.id.slice(0, 200) : 'papelera',
          projectId: '', revision: null, reason: 'Elemento de papelera no restaurable.', payloadText: JSON.stringify(item) ?? 'null' });
      }
    }
    if (new Set(trash.map((item) => item.id)).size !== trash.length) throw new Error('La copia contiene entradas de papelera duplicadas.');
    if (raw.quarantine !== undefined) {
      if (!Array.isArray(raw.quarantine)) throw new Error('La cuarentena de la copia no es una lista.');
      for (const entry of raw.quarantine) {
        if (!isObject(entry) || typeof entry.payloadText !== 'string' || typeof entry.sourceId !== 'string') {
          throw new Error('La cuarentena de la copia no es válida.');
        }
        quarantine.push({ sourceTable: String(entry.sourceTable ?? 'backup').slice(0, 60), sourceId: entry.sourceId.slice(0, 200),
          projectId: String(entry.projectId ?? '').slice(0, 200), revision: Number.isSafeInteger(entry.revision) ? entry.revision as number : null,
          reason: String(entry.reason ?? '').slice(0, 2000), payloadText: entry.payloadText });
      }
    }
  }
  report.quarantine = quarantine.length + invalid.length;
  report.complete = invalid.length === 0 && report.trash.invalid === 0 && raw.complete !== false;
  return { report, projects, invalid, trash, quarantine };
}

/** Grandfather-father-son selection of automatic copies (newest first) to keep. */
export function selectRetained(entries: Array<{ filename: string; createdAt: string }>, policy: RetentionPolicy): Set<string> {
  const sorted = [...entries].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.filename.localeCompare(a.filename));
  const keep = new Set(sorted.slice(0, policy.recent).map((entry) => entry.filename));
  const bucket = (limit: number, key: (date: Date) => string) => {
    const seen = new Set<string>();
    for (const entry of sorted) {
      if (seen.size >= limit) break;
      const k = key(new Date(entry.createdAt));
      if (!seen.has(k)) { seen.add(k); keep.add(entry.filename); }
    }
  };
  const day = (date: Date) => `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
  bucket(policy.hourly, (date) => `${day(date)}T${date.getHours()}`);
  bucket(policy.daily, day);
  bucket(policy.weekly, (date) => {
    const monday = new Date(date.getFullYear(), date.getMonth(), date.getDate() - ((date.getDay() + 6) % 7));
    return day(monday);
  });
  return keep;
}

export class BackupManager {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastAttempt = Number.NEGATIVE_INFINITY;
  private dirty = false;
  private generation = 0;
  private completed = new Map<Location, { generation: number; directory: string; filename: string }>();
  private signingKey: string | undefined;
  private readonly now: () => number;

  constructor(private db: ChronosDatabase, private localBackupDir: string | null, private version = '1.3.0',
    options: { now?: () => number } = {}) {
    this.now = options.now ?? Date.now;
    this.dirty = this.db.getSetting('backup_pending', false);
    if (this.dirty) this.schedule(0);
  }

  private key(): string {
    this.signingKey ??= this.db.transaction(() => {
      const existing = this.db.getSetting<string>('backup_signing_key', '');
      if (existing) return existing;
      const key = randomBytes(32).toString('hex');
      this.db.setSetting('backup_signing_key', key);
      return key;
    });
    return this.signingKey;
  }

  private schedule(delay: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.dirty) this.createBackup();
    }, delay);
    this.timer.unref();
  }

  public stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  public markDirty(): void {
    this.dirty = true;
    this.generation++;
    try { this.db.setSetting('backup_pending', true); }
    catch { /* An already committed project remains saved if the marker cannot be written. */ }
    if (!this.timer) this.schedule(Math.max(0, CADENCE - (this.now() - this.lastAttempt)));
  }

  public getLocalBackupDir(): string | null { return this.localBackupDir; }

  public getSettings(): BackupSettings {
    const saved = this.db.getSetting<Partial<BackupSettings>>('backup_settings', {});
    const legacyRecent = isCount(saved.retentionCount, 200) && saved.retentionCount >= 1 ? saved.retentionCount : DEFAULT_RETENTION.recent;
    const r = isObject(saved.retention) ? saved.retention as Partial<RetentionPolicy> : {};
    const retention: RetentionPolicy = {
      recent: isCount(r.recent, 200) && r.recent >= 1 ? r.recent : legacyRecent,
      hourly: isCount(r.hourly) ? r.hourly : DEFAULT_RETENTION.hourly,
      daily: isCount(r.daily) ? r.daily : DEFAULT_RETENTION.daily,
      weekly: isCount(r.weekly) ? r.weekly : DEFAULT_RETENTION.weekly,
    };
    return {
      autoBackupEnabled: saved.autoBackupEnabled ?? true,
      retention,
      retentionCount: retention.recent,
      externalBackupDir: typeof saved.externalBackupDir === 'string' ? saved.externalBackupDir : null,
      lastBackupAt: saved.lastBackupAt ?? null,
      lastBackupStatus: saved.lastBackupStatus ?? null,
      lastBackupError: saved.lastBackupError ?? null,
      lastBackupWarning: saved.lastBackupWarning ?? null,
      destinations: saved.destinations ?? {},
    };
  }

  private configuredDirectories(settings = this.getSettings()): Array<readonly [Location, string]> {
    const external = settings.externalBackupDir;
    return ([['local', this.localBackupDir], ['external', external && external !== this.localBackupDir ? external : null]] as const)
      .filter((entry): entry is readonly [Location, string] => !!entry[1]);
  }

  /** Copies an automatic policy would delete now. Manual and pre-restore copies are never counted. */
  private pruneCandidates(policy: RetentionPolicy, settings = this.getSettings()): Array<BackupFileEntry & { modified: number }> {
    return this.configuredDirectories(settings).flatMap(([location, directory]) => {
      const auto = this.scan(directory, location).filter((entry) => entry.managed && entry.kind === 'auto');
      const keep = selectRetained(auto, policy);
      return auto.filter((entry) => !keep.has(entry.filename));
    });
  }

  public updateSettings(patch: { autoBackupEnabled?: boolean; retentionCount?: number; retention?: Partial<RetentionPolicy>;
    externalBackupDir?: string | null; confirmPrune?: boolean }):
    { ok: true; settings: BackupSettings; pruned: number } | { ok: false; error: string; wouldRemove?: number } {
    const settings = this.getSettings();
    if (patch.autoBackupEnabled !== undefined && typeof patch.autoBackupEnabled !== 'boolean') {
      return { ok: false, error: 'La configuración de copia automática no es válida.' };
    }
    const retention: RetentionPolicy = { ...settings.retention };
    if (patch.retentionCount !== undefined) {
      if (!isCount(patch.retentionCount, 200) || patch.retentionCount < 1) return { ok: false, error: 'Las copias recientes deben estar entre 1 y 200.' };
      retention.recent = patch.retentionCount;
    }
    if (patch.retention !== undefined) {
      if (!isObject(patch.retention)) return { ok: false, error: 'La política de retención no es válida.' };
      for (const key of ['recent', 'hourly', 'daily', 'weekly'] as const) {
        const value = patch.retention[key];
        if (value === undefined) continue;
        if (!isCount(value, key === 'recent' ? 200 : 500) || (key === 'recent' && value < 1)) {
          return { ok: false, error: `Valor de retención no válido (${key}).` };
        }
        retention[key] = value;
      }
    }
    // Shrinking the policy may delete existing copies: it needs an explicit confirmation.
    const wouldRemove = this.pruneCandidates(retention, settings).length - this.pruneCandidates(settings.retention, settings).length;
    if (wouldRemove > 0 && patch.confirmPrune !== true) {
      return { ok: false, error: `La nueva política eliminaría ${wouldRemove} copias automáticas existentes. Confírmelo para aplicarla.`, wouldRemove };
    }
    try {
      if (patch.externalBackupDir !== undefined) {
        if (patch.externalBackupDir !== null && typeof patch.externalBackupDir !== 'string') {
          return { ok: false, error: 'La carpeta externa no es válida.' };
        }
        const requested = patch.externalBackupDir?.trim() || null;
        const external = requested ? safeDirectory(requested, true) : null;
        if (external) fs.accessSync(external, fs.constants.W_OK);
        if (external !== settings.externalBackupDir) {
          this.completed.delete('external');
          delete settings.destinations.external;
          settings.externalBackupDir = external;
        }
      }
      settings.autoBackupEnabled = patch.autoBackupEnabled ?? settings.autoBackupEnabled;
      settings.retention = retention;
      settings.retentionCount = retention.recent;
      this.db.setSetting('backup_settings', settings);
      let pruned = 0;
      if (wouldRemove > 0) {
        for (const entry of this.pruneCandidates(retention, settings)) { fs.unlinkSync(entry.fullPath); pruned++; }
      }
      if (settings.autoBackupEnabled) this.markDirty();
      return { ok: true, settings, pruned };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'La carpeta externa no es accesible.' };
    }
  }

  public buildFullBackupPackage(reason = 'manual'): ChronosBackupPackage {
    const { autoBackupEnabled, retention } = this.getSettings();
    return this.db.transaction(() => {
      const { projects, trash, damaged } = this.db.inspect();
      const quarantine: QuarantinePackageEntry[] = [
        ...damaged.map((row) => ({ sourceTable: row.table, sourceId: row.id, projectId: row.projectId, revision: row.revision,
          reason: `${row.level}: ${row.reason}`, payloadText: row.payloadText })),
        ...this.db.quarantineRows().map((row) => ({ sourceTable: row.sourceTable, sourceId: row.sourceId, projectId: row.projectId,
          revision: row.revision, reason: row.reason, payloadText: row.payloadText })),
      ];
      return {
        schema: 'chronos-backup/v2', version: this.version, createdAt: new Date(this.now()).toISOString(), reason,
        kind: kindOf(reason), complete: damaged.length === 0, projects, trash, quarantine,
        settings: { autoBackupEnabled, retentionCount: retention.recent, retention },
      };
    });
  }

  /**
   * Compact package(s) for download. When the library exceeds the import limit it is split in parts,
   * each one a complete, independently restorable v2 package. Never produces an unrestorable file.
   */
  public buildDownloadParts(limit = MAX_BACKUP_BYTES): { parts: string[]; omitted: number } {
    const full = this.buildFullBackupPackage('descarga-manual');
    const single = JSON.stringify(full);
    if (Buffer.byteLength(single) <= limit) return { parts: [single], omitted: 0 };
    const setId = randomUUID();
    const room = limit - Math.min(64 * 1024, Math.floor(limit / 4));
    type Item = { key: 'projects' | 'trash' | 'quarantine'; value: unknown; bytes: number };
    const items: Item[] = [
      ...full.projects.map((value) => ({ key: 'projects' as const, value, bytes: Buffer.byteLength(JSON.stringify(value)) + 1 })),
      ...full.trash.map((value) => ({ key: 'trash' as const, value, bytes: Buffer.byteLength(JSON.stringify(value)) + 1 })),
      ...full.quarantine.map((value) => ({ key: 'quarantine' as const, value, bytes: Buffer.byteLength(JSON.stringify(value)) + 1 })),
    ];
    const groups: Item[][] = [];
    let current: Item[] = [];
    let size = 0;
    let omitted = 0;
    for (const item of items) {
      if (item.bytes > room) { omitted++; continue; }
      if (size + item.bytes > room && current.length) { groups.push(current); current = []; size = 0; }
      current.push(item);
      size += item.bytes;
    }
    if (current.length) groups.push(current);
    const parts = groups.map((group, index) => JSON.stringify({
      ...full, complete: full.complete && omitted === 0,
      projects: group.filter((item) => item.key === 'projects').map((item) => item.value),
      trash: group.filter((item) => item.key === 'trash').map((item) => item.value),
      quarantine: group.filter((item) => item.key === 'quarantine').map((item) => item.value),
      part: { setId, index: index + 1, count: groups.length },
    }));
    return { parts, omitted };
  }

  private signature(payload: Record<string, unknown> | ChronosBackupPackage): string {
    return createHmac('sha256', this.key()).update(JSON.stringify(payload)).digest('hex');
  }

  private isManaged(raw: Record<string, unknown>): boolean {
    const { signature, ...payload } = raw;
    return typeof signature === 'string' && /^[a-f0-9]{64}$/.test(signature) &&
      timingSafeEqual(Buffer.from(signature), Buffer.from(this.signature(payload)));
  }

  private scan(directory: string | null, location: Location): (BackupFileEntry & { modified: number })[] {
    if (!directory) return [];
    try {
      const safe = safeDirectory(directory);
      return fs.readdirSync(safe).filter((filename) => NAME.test(filename)).flatMap((filename) => {
        try {
          const { raw, bytes, modified, file } = readBackup(safe, filename);
          const reason = typeof raw.reason === 'string' ? raw.reason : 'auto';
          return [{ filename, location, fullPath: file, createdAt: typeof raw.createdAt === 'string'
            ? raw.createdAt : new Date(modified).toISOString(),
          modified, sizeBytes: bytes, projectCount: (raw.projects as unknown[]).length, managed: this.isManaged(raw),
          kind: kindOf(reason), reason, complete: raw.complete !== false }];
        } catch { return []; }
      });
    } catch { return []; }
  }

  private prune(directory: string, location: Location, policy: RetentionPolicy, current: string): void {
    const auto = this.scan(directory, location).filter((entry) => entry.managed && entry.kind === 'auto');
    const keep = selectRetained(auto, policy);
    keep.add(current);
    for (const entry of auto) if (!keep.has(entry.filename)) fs.unlinkSync(entry.fullPath);
  }

  public listBackups(): BackupFileEntry[] {
    return this.configuredDirectories().flatMap(([location, directory]) => this.scan(directory, location))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.modified - a.modified || b.filename.localeCompare(a.filename))
      .map(({ modified: _modified, ...entry }) => entry);
  }

  /** Space used by managed copies and free space on each destination, with a warning when it runs short. */
  public spaceReport(): Array<{ location: Location; usedBytes: number; freeBytes: number | null; warning: string | null }> {
    return this.configuredDirectories().map(([location, directory]) => {
      const files = this.scan(directory, location).filter((entry) => entry.managed);
      const usedBytes = files.reduce((sum, entry) => sum + entry.sizeBytes, 0);
      let freeBytes: number | null = null;
      try { const stat = fs.statfsSync(directory); freeBytes = Number(stat.bavail) * Number(stat.bsize); } catch { /* unavailable */ }
      const largest = files.reduce((max, entry) => Math.max(max, entry.sizeBytes), 0);
      const warning = freeBytes !== null && freeBytes < Math.max(200 * 1024 * 1024, largest * 20)
        ? `Queda poco espacio en la carpeta ${location === 'local' ? 'local' : 'externa'} de copias.` : null;
      return { location, usedBytes, freeBytes, warning };
    });
  }

  /** Explicit deletion of one managed copy (manual, pre-restore or automatic), never of a foreign file. */
  public deleteBackup(filename: string, location: Location): { ok: true } | { ok: false; error: string } {
    try {
      const directory = this.configuredDirectories().find(([loc]) => loc === location)?.[1];
      if (!directory) throw new Error('No hay carpeta de copia configurada.');
      const safe = safeDirectory(directory);
      const { raw, file } = readBackup(safe, filename);
      if (!this.isManaged(raw)) throw new Error('Solo se eliminan copias creadas por esta instalación.');
      fs.unlinkSync(file);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'No se pudo eliminar la copia.' };
    }
  }

  public createBackup(reason = 'auto', force = false): BackupResult {
    const settings = this.getSettings();
    if (!force && !settings.autoBackupEnabled) return { created: false, settings };
    const now = this.now();
    if (!force && now - this.lastAttempt < CADENCE) {
      if (this.dirty) this.schedule(CADENCE - (now - this.lastAttempt));
      return { created: false, settings };
    }
    this.lastAttempt = now;
    const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
    const filename = `chronos-backup-${stamp}-${reason.replace(/[^\w-]/g, '').slice(0, 24) || 'auto'}-${randomUUID()}.json`;
    const destinations: BackupSettings['destinations'] = {};
    let json: string | undefined;
    let complete = true;
    let created = false;
    for (const [location, directory] of this.configuredDirectories(settings)) {
      const done = this.completed.get(location);
      if (!force && done?.generation === this.generation && done.directory === directory) {
        destinations[location] = { status: 'ok', filename: done.filename };
        continue;
      }
      try {
        if (json === undefined) {
          const payload = this.buildFullBackupPackage(reason);
          if (!force && payload.projects.length + payload.trash.length + payload.quarantine.length === 0) break;
          complete = payload.complete;
          json = JSON.stringify({ ...payload, signature: this.signature(payload) });
        }
        if (Buffer.byteLength(json) > MAX_BACKUP_BYTES) {
          throw new Error(`La copia supera ${MAX_BACKUP_BYTES / 1024 / 1024} MiB. Use la descarga dividida desde Informes.`);
        }
        const safe = safeDirectory(directory, location === 'local');
        const target = path.join(safe, filename);
        const temporary = `${target}.${randomUUID()}.tmp`;
        try {
          fs.writeFileSync(temporary, json, { flag: 'wx', flush: true });
          fs.renameSync(temporary, target);
        } finally {
          fs.rmSync(temporary, { force: true });
        }
        // Verification uses the same contract as restoring: signature, then every project restorable.
        const written = readBackup(safe, filename);
        if (!this.isManaged(written.raw)) throw new Error('La verificación de la copia escrita falló.');
        const analyzed = analyzePackage(written.raw);
        this.completed.set(location, { generation: this.generation, directory, filename });
        destinations[location] = { status: 'ok', filename, verification: analyzed.report.complete && complete ? 'complete' : 'partial' };
        created = true;
        try { this.prune(safe, location, settings.retention, filename); }
        catch (error) { destinations[location].error = `Retención pendiente: ${error instanceof Error ? error.message : 'error'}`; }
      } catch (error) {
        destinations[location] = { status: 'error', error: error instanceof Error ? error.message : 'No se pudo escribir la copia.' };
      }
    }
    const results = Object.values(destinations);
    const failed = results.some((result) => result.status === 'error');
    const details = Object.entries(destinations).flatMap(([location, result]) => result.error ? [`${location}: ${result.error}`] : []);
    const partial = results.some((result) => result.verification === 'partial');
    const updated: BackupSettings = {
      ...settings, destinations,
      lastBackupAt: created ? new Date(now).toISOString() : settings.lastBackupAt,
      lastBackupStatus: results.length ? failed ? 'error' : 'ok' : settings.lastBackupStatus,
      lastBackupError: details.join(' · ') || null,
      lastBackupWarning: partial
        ? 'La copia contiene filas dañadas que solo se conservan en cuarentena: no es una copia completamente restaurable. Revise Informes › Integridad.'
        : results.length ? null : settings.lastBackupWarning,
    };
    this.dirty = failed;
    try {
      this.db.transaction(() => {
        this.db.setSetting('backup_settings', updated);
        this.db.setSetting('backup_pending', failed);
      });
    } catch { this.dirty = true; }
    if (this.dirty && updated.autoBackupEnabled) this.schedule(RETRY);
    else this.stop();
    return { created, ...(created ? { filename } : {}), settings: updated };
  }

  public createBackupIfDirty(reason = 'shutdown'): BackupResult | null {
    if (!this.dirty || !this.getSettings().autoBackupEnabled) return null;
    const result = this.createBackup(reason, true);
    this.stop();
    return result;
  }

  /** What a restore would do, without writing anything. */
  public previewPackage(raw: unknown): { ok: true; report: PackageReport } | { ok: false; error: string } {
    try {
      const analyzed = analyzePackage(raw);
      this.classify(analyzed);
      return { ok: true, report: analyzed.report };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'No se pudo leer la copia.' };
    }
  }

  private classify(analyzed: AnalyzedPackage): void {
    for (const entry of analyzed.report.projects) {
      const project = analyzed.projects.find((candidate) => candidate.id === entry.id)!;
      let existing: ChronosProject | null = null;
      try { existing = this.db.getProject(project.id); } catch { existing = null; }
      entry.status = !existing ? (this.db.getProjectState(project.id) ? 'conflict' : 'new')
        : projectFingerprint(existing) === projectFingerprint(project) ? 'identical' : 'conflict';
    }
  }

  /**
   * Restores a package. Local settings are never changed. A package with unrestorable projects is refused
   * unless `partial` is confirmed: then the valid projects are restored and the others kept in quarantine.
   */
  public restorePackage(raw: unknown, options: { partial?: boolean; conflict?: ConflictStrategy } = {}): RestoreResult {
    try {
      const analyzed = analyzePackage(raw);
      this.classify(analyzed);
      const { report } = analyzed;
      const conflict = options.conflict ?? 'keep-both';
      if (!['keep-both', 'skip', 'replace'].includes(conflict)) throw new Error('Estrategia de conflicto no válida.');
      if (analyzed.invalid.length && options.partial !== true) {
        return { ok: false, needsConfirmation: true, report,
          error: `La copia contiene ${analyzed.invalid.length} proyecto(s) no restaurable(s). Revise la previsualización y confirme una restauración parcial: se recuperarían ${analyzed.projects.length} y los demás quedarían en cuarentena.` };
      }
      const newTrash = analyzed.trash.filter((item) => !this.db.hasEquivalentTrash(item));
      const changes = report.projects.some((entry) => entry.status !== 'identical' && !(entry.status === 'conflict' && conflict === 'skip')) ||
        newTrash.length > 0 || [...analyzed.invalid, ...analyzed.quarantine].some((entry) => !this.db.hasQuarantine(entry));
      const hasData = this.db.listProjects(true, () => undefined).length > 0 || this.db.listTrash().length > 0;
      if (changes && hasData && this.configuredDirectories().length) {
        const preRestore = this.createBackup('pre-restore', true);
        if (!preRestore.created) throw new Error('No se pudo crear la copia previa a la restauración.');
      }
      let skipped = 0;
      let conflicts = 0;
      let quarantined = 0;
      const imported = this.db.transaction(() => {
        const saved: ChronosProject[] = [];
        for (const project of analyzed.projects) {
          const status = report.projects.find((entry) => entry.id === project.id)!.status;
          if (status === 'identical') { skipped++; continue; }
          if (status === 'new') { saved.push(this.db.importProject(project)); continue; }
          conflicts++;
          if (conflict === 'skip') { skipped++; continue; }
          if (conflict === 'replace') {
            // The replaced version goes to the trash (or quarantine if unreadable): nothing is lost.
            this.db.deleteProject(project.id, 'replaced-by-restore');
            saved.push(this.db.insertProject(project)!);
            continue;
          }
          const fingerprint = createHash('sha256').update(projectFingerprint(project)).digest('hex');
          const fork = { ...project, id: `restored-${fingerprint}`, name: `${project.name} (copia restaurada)`.slice(0, 200) };
          const prior = this.db.getProjectState(fork.id) ? this.db.getProject(fork.id) : null;
          if (prior && projectFingerprint(prior) === projectFingerprint(fork)) { skipped++; continue; }
          saved.push(this.db.importProject(fork));
        }
        for (const item of newTrash) this.db.importTrashSnapshot(item);
        for (const entry of [...analyzed.invalid, ...analyzed.quarantine]) if (this.db.addQuarantine(entry)) quarantined++;
        return saved;
      });
      if (changes) this.markDirty();
      return { ok: true, restoredCount: imported.length, imported, skipped, conflicts, quarantined, report,
        projects: this.db.listProjects(true, () => undefined) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'No se pudo restaurar la copia.' };
    }
  }

  public readStoredBackup(filename: string, location: Location): Record<string, unknown> {
    const directory = this.configuredDirectories().find(([loc]) => loc === location)?.[1];
    if (!directory) throw new Error('No hay carpeta de copia configurada.');
    return readBackup(safeDirectory(directory), filename).raw;
  }

  public restoreBackup(filename: string, location: Location, options: { partial?: boolean; conflict?: ConflictStrategy } = {}): RestoreResult {
    try {
      return this.restorePackage(this.readStoredBackup(filename, location), options);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'No se pudo leer la copia.' };
    }
  }
}

/** Per-project byte limit shared with the import contract (exported for the server and the docs). */
export const MAX_PROJECT_BYTES = LIMITS.projectBytes;
