import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { resolveStoragePaths } from '../scripts/profile.mjs';

export interface ChronosStoragePaths {
  userDataDir: string;
  dbPath: string;
  defaultBackupDir: string;
  runtimeFile: string;
  isExplicitCustomDb: boolean;
}

export function resolveDefaultUserDataDir(): string {
  return resolveStoragePaths().userDataDir;
}

export function resolveChronosStoragePaths(): ChronosStoragePaths {
  return resolveStoragePaths();
}

interface MigrationState {
  stage: 'preparing' | 'verified' | 'published' | 'needs-review';
  source: string;
  pending?: string;
  digest?: string;
}

function digestDatabase(db: DatabaseSync): string {
  const hash = createHash('sha256');
  for (const [table, key] of [['projects', 'id'], ['deleted_backups', 'id'], ['app_settings', 'key']]) {
    const exists = db.prepare('SELECT 1 FROM sqlite_schema WHERE type = ? AND name = ?').get('table', table);
    if (!exists && table === 'app_settings') continue;
    if (!exists) throw new Error(`La base de Chronos no contiene la tabla ${table}.`);
    hash.update(table);
    for (const row of db.prepare(`SELECT * FROM ${table} ORDER BY ${key}`).iterate()) {
      if (table !== 'app_settings') JSON.parse(String(row.payload_json));
      hash.update(JSON.stringify(row) + '\n');
    }
  }
  return hash.digest('hex');
}

function verifiedDigest(file: string): string {
  const db = new DatabaseSync(file, { readOnly: true, timeout: 5000 });
  try {
    const check = db.prepare('PRAGMA integrity_check').all();
    if (check.length !== 1 || check[0]?.integrity_check !== 'ok') {
      throw new Error('La comprobación de integridad de SQLite falló.');
    }
    return digestDatabase(db);
  } finally {
    db.close();
  }
}

function loadMigration(file: string, source: string): MigrationState | null {
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8')) as MigrationState;
    if (state.source === source) return state;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return null;
}

function saveMigration(file: string, state: MigrationState): void {
  const temporary = `${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(state), { flag: 'wx', flush: true });
  fs.renameSync(temporary, file);
}

/** Publishes a single, self-contained SQLite snapshot without replacing an existing database. */
export function migrateLegacyDatabaseIfNeeded(
  paths: ChronosStoragePaths,
  repoRoot = process.cwd(),
  beforeSnapshot?: () => void,
): { migrated: boolean; sourcePath?: string; notice?: string; blocked?: boolean } {
  if (paths.isExplicitCustomDb || paths.dbPath === ':memory:') {
    return { migrated: false };
  }
  const legacyDb = path.resolve(repoRoot, 'data', 'chronos.sqlite');
  if (!fs.existsSync(legacyDb) || path.resolve(paths.dbPath) === legacyDb) return { migrated: false };
  fs.mkdirSync(path.dirname(paths.dbPath), { recursive: true });
  const stateFile = `${paths.dbPath}.migration.json`;
  const old = loadMigration(stateFile, legacyDb);
  const stagingPrefix = `${path.basename(paths.dbPath)}.migration-`;
  const previous = old?.pending && old.pending.startsWith(stagingPrefix) && path.basename(old.pending) === old.pending
    ? path.join(path.dirname(paths.dbPath), old.pending)
    : null;

  if (old?.stage === 'published' && !fs.existsSync(paths.dbPath)) {
    // The v1.0 data were already published once. A missing destination means the current base was moved or
    // lost: republishing the old v1.0 snapshot would silently replace newer work (B-02). Ask for a decision.
    return {
      migrated: false,
      blocked: true,
      sourcePath: legacyDb,
      notice: `La base actual (${paths.dbPath}) no existe, pero los datos de Chronos v1.0 ya se migraron antes. ` +
        'No se vuelven a publicar automáticamente. Restaure una copia con "npm run recover -- --list" o, si de verdad quiere ' +
        'volver a los datos de v1.0, ejecute "npm run recover -- --remigrate-v10 --confirm".',
    };
  }

  if (fs.existsSync(paths.dbPath)) {
    if (old?.stage === 'published') return { migrated: false };
    const digest = verifiedDigest(paths.dbPath);
    if (old?.stage === 'verified' && old.digest === digest) {
      saveMigration(stateFile, { stage: 'published', source: legacyDb, digest });
      if (previous) fs.rmSync(previous, { force: true });
      return { migrated: false };
    }
    if (verifiedDigest(legacyDb) === digest) {
      saveMigration(stateFile, { stage: 'published', source: legacyDb, digest });
      return { migrated: false };
    }
    saveMigration(stateFile, { stage: 'needs-review', source: legacyDb });
    return {
      migrated: false,
      sourcePath: legacyDb,
      notice: 'Hay una base anterior y un destino con contenido distinto. Se conservaron ambos. Revise las dos bases antes de archivar el origen.',
    };
  }

  if (previous) fs.rmSync(previous, { force: true });
  const pending = `${stagingPrefix}${randomUUID()}.tmp`;
  const temporary = path.join(path.dirname(paths.dbPath), pending);
  saveMigration(stateFile, { stage: 'preparing', source: legacyDb, pending });
  const source = new DatabaseSync(legacyDb, { readOnly: true, timeout: 5000 });
  try {
    const expected = digestDatabase(source);
    beforeSnapshot?.();
    // VACUUM INTO is SQLite's consistent snapshot operation, including committed WAL pages.
    source.prepare('VACUUM INTO ?').run(temporary);
    const actual = verifiedDigest(temporary);
    if (expected !== actual || digestDatabase(source) !== actual) {
      throw new Error('La base anterior cambió durante la migración. Cierre Chronos v1.0 y vuelva a intentarlo.');
    }
    const file = fs.openSync(temporary, 'r+');
    try { fs.fsyncSync(file); } finally { fs.closeSync(file); }
    saveMigration(stateFile, { stage: 'verified', source: legacyDb, pending, digest: actual });
    fs.linkSync(temporary, paths.dbPath);
    saveMigration(stateFile, { stage: 'published', source: legacyDb, digest: actual });
    fs.unlinkSync(temporary);
    return { migrated: true, sourcePath: legacyDb };
  } finally {
    source.close();
  }
}
