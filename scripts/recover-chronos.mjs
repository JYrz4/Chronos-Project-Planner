#!/usr/bin/env node
// Recovery assistant for a damaged or missing chronos.sqlite. It never deletes anything:
//   --list                       diagnose the database and list the backups that can be restored
//   --set-aside --confirm        rename the damaged database (and its -wal/-shm) and create an empty one
//   --remigrate-v10 --confirm    allow the v1.0 data to be migrated again (only when the current base is missing)
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { acquireInstanceLock, resolveStoragePaths } from './profile.mjs';

const args = new Set(process.argv.slice(2));
const paths = resolveStoragePaths();
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const say = (line = '') => console.log(line);

function diagnose() {
  if (!fs.existsSync(paths.dbPath)) return { state: 'missing', detail: 'El archivo no existe.' };
  let db;
  try {
    db = new DatabaseSync(paths.dbPath, { readOnly: true, timeout: 2000 });
    const check = db.prepare('PRAGMA quick_check(5)').all().map((row) => String(Object.values(row)[0]));
    const projects = Number(db.prepare('SELECT count(*) AS n FROM projects').get().n);
    return check.length === 1 && check[0] === 'ok'
      ? { state: 'ok', detail: `Integridad física correcta; ${projects} filas de proyecto.` }
      : { state: 'damaged', detail: check.join('; ') };
  } catch (error) {
    return { state: 'damaged', detail: error instanceof Error ? error.message : String(error) };
  } finally {
    try { db?.close(); } catch { /* already closed */ }
  }
}

function backups(directory) {
  if (!directory || !fs.existsSync(directory)) return [];
  return fs.readdirSync(directory).filter((name) => /^chronos-backup-[A-Za-z0-9_-]+\.json$/.test(name)).map((name) => {
    const file = path.join(directory, name);
    const stat = fs.statSync(file);
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      const ok = raw && (raw.schema === 'chronos-backup/v1' || raw.schema === 'chronos-backup/v2') && Array.isArray(raw.projects);
      return { name, file, createdAt: String(raw?.createdAt ?? stat.mtime.toISOString()), reason: String(raw?.reason ?? '?'),
        projects: ok ? raw.projects.length : 0, complete: raw?.complete !== false, readable: ok, bytes: stat.size };
    } catch {
      return { name, file, createdAt: stat.mtime.toISOString(), reason: '?', projects: 0, complete: false, readable: false, bytes: stat.size };
    }
  }).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

const lock = acquireInstanceLock(paths, 'server');
if (!lock) { console.error('Chronos está abierto con esta base. Ciérrelo antes de usar la recuperación.'); process.exit(2); }
try {
  const status = diagnose();
  say(`Base de datos: ${paths.dbPath}`);
  say(`Estado: ${status.state} — ${status.detail}`);
  if (args.has('--list') || args.size === 0) {
    const list = backups(paths.defaultBackupDir);
    say(`\nCopias en ${paths.defaultBackupDir}: ${list.length}`);
    for (const entry of list.slice(0, 40)) {
      say(`  ${entry.createdAt}  ${entry.readable ? `${entry.projects} proyectos` : 'ILEGIBLE'}${entry.complete ? '' : ' (parcial)'}  ${entry.reason}  ${entry.name}`);
    }
    say('\nPara restaurar: aparte la base dañada (--set-aside --confirm), inicie Chronos y use Informes › Copias de seguridad.');
  }
  if (args.has('--set-aside')) {
    if (!args.has('--confirm')) throw new Error('Añada --confirm para apartar la base.');
    if (status.state === 'missing') throw new Error('No hay base que apartar.');
    if (status.state === 'ok' && !args.has('--force')) throw new Error('La base está íntegra: no se aparta (use --force si aun así lo desea).');
    for (const suffix of ['', '-wal', '-shm']) {
      const source = paths.dbPath + suffix;
      if (fs.existsSync(source)) {
        const target = `${paths.dbPath}.damaged-${stamp}${suffix}`;
        fs.renameSync(source, target);
        say(`Apartado: ${target}`);
      }
    }
    const fresh = new DatabaseSync(paths.dbPath);
    fresh.exec(`CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, status TEXT NOT NULL, name TEXT NOT NULL,
      updated_at TEXT NOT NULL, payload_json TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1)`);
    fresh.close();
    say(`Base vacía creada: ${paths.dbPath}. Inicie Chronos y restaure una copia.`);
  }
  if (args.has('--remigrate-v10')) {
    if (!args.has('--confirm')) throw new Error('Añada --confirm para permitir una nueva migración desde v1.0.');
    if (fs.existsSync(paths.dbPath)) throw new Error('La base actual existe: apártela primero; no se mezclan datos.');
    const state = `${paths.dbPath}.migration.json`;
    if (fs.existsSync(state)) {
      fs.renameSync(state, `${state}.reset-${stamp}`);
      say(`Estado de migración archivado: ${state}.reset-${stamp}. El próximo inicio migrará los datos de v1.0.`);
    } else say('No había estado de migración.');
  }
} catch (error) {
  console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  lock();
}
