import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export function resolveStoragePaths() {
  const defaultData = process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA?.trim() || path.join(os.homedir(), 'AppData', 'Local'), 'Chronos-v2')
    : process.platform === 'darwin'
      ? path.join(os.homedir(), 'Library', 'Application Support', 'Chronos-v2')
      : path.join(process.env.XDG_DATA_HOME?.trim() || path.join(os.homedir(), '.local', 'share'), 'chronos-v2');
  const userDataDir = path.resolve(process.env.CHRONOS_DATA_DIR?.trim() || defaultData);
  const explicit = process.env.CHRONOS_DB_PATH?.trim();
  const dbPath = explicit === ':memory:' ? explicit : path.resolve(explicit || path.join(userDataDir, 'chronos.sqlite'));
  const defaultBackupDir = path.resolve(process.env.CHRONOS_BACKUP_DIR?.trim() ||
    path.join(dbPath === ':memory:' ? userDataDir : path.dirname(dbPath), 'backups'));
  const runtimeFile = path.resolve(process.env.CHRONOS_RUNTIME_FILE?.trim() || path.join(userDataDir, 'chronos.runtime.json'));
  return { userDataDir, dbPath, defaultBackupDir, runtimeFile, isExplicitCustomDb: Boolean(explicit) };
}

/** @param {string} target */
export function canonicalPath(target) {
  const missing = [];
  let base = target;
  while (!fs.existsSync(base) && path.dirname(base) !== base) {
    missing.unshift(path.basename(base));
    base = path.dirname(base);
  }
  const resolved = path.join(fs.existsSync(base) ? fs.realpathSync.native(base) : base, ...missing);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** @param {ReturnType<typeof resolveStoragePaths>} paths */
export function storageProfile(paths) {
  const values = [paths.userDataDir, paths.dbPath, paths.defaultBackupDir, paths.runtimeFile];
  return createHash('sha256').update(JSON.stringify(values.map((value) => value === ':memory:' ? value : canonicalPath(value)))).digest('hex');
}

/** @param {ReturnType<typeof resolveStoragePaths>} paths @param {'launch' | 'server'} kind */
export function acquireInstanceLock(paths, kind) {
  const base = paths.dbPath === ':memory:' ? paths.runtimeFile : canonicalPath(paths.dbPath);
  const file = `${base}.${kind}.lock.sqlite`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file, { timeout: 0 });
  try {
    db.exec('BEGIN IMMEDIATE');
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      db.close();
    };
  } catch (error) {
    db.close();
    if (error?.errcode === 5 || error?.errcode === 6) return null;
    throw error;
  }
}
