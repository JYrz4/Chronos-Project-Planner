import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { createChronosApp } from './app.js';
import { migrateLegacyDatabaseIfNeeded, resolveChronosStoragePaths } from './storage.js';
import { acquireInstanceLock, storageProfile } from '../scripts/profile.mjs';

const root = process.cwd();
const preferred = Number(process.env.PORT ?? 4300);
const host = '127.0.0.1';
const paths = resolveChronosStoragePaths();
const version = (JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { version: string }).version;
const profile = storageProfile(paths);
const instance = randomUUID();
const shutdownToken = randomBytes(24).toString('hex');
if (!Number.isInteger(preferred) || preferred < 0 || preferred > 65535) throw new Error('Puerto no válido.');
const lock = acquireInstanceLock(paths, 'server');
if (!lock) throw new Error('Este SQLite ya está abierto por otra instancia de Chronos.');
const runtimeLock = paths.dbPath === ':memory:' ? lock : acquireInstanceLock({ ...paths, dbPath: ':memory:' }, 'server');
if (!runtimeLock) {
  lock();
  throw new Error('El archivo runtime está asociado a otro perfil en ejecución.');
}
const release = () => { runtimeLock(); lock(); };

async function checkLegacyServer(): Promise<void> {
  const legacyPort = Number(process.env.CHRONOS_LEGACY_PORT ?? (preferred || 4300));
  if (paths.isExplicitCustomDb || fs.existsSync(paths.dbPath) ||
      !fs.existsSync(path.join(root, 'data', 'chronos.sqlite')) ||
      !Number.isInteger(legacyPort) || legacyPort < 1 || legacyPort > 65535) return;
  let active = false;
  try {
    const response = await fetch(`http://${host}:${legacyPort}/api/health`, {
      signal: AbortSignal.timeout(420), redirect: 'error',
    });
    if (response.ok) {
      const health = await response.json() as { app?: string; engine?: string; sqlite?: boolean; status?: string };
      active = health.app === undefined && health.engine === 'chronos-cpm-pert/v1' && health.sqlite === true && health.status === 'ok';
    }
  } catch { /* No legacy instance is answering on the expected port. */ }
  if (active) throw new Error('Chronos v1.0 parece estar abierto. Ciérrelo antes de migrar sus datos.');
}

function stopWithDiagnosis(lines: string[]): never {
  console.error(['', '[Chronos] No se puede abrir la base de datos.', ...lines.map((line) => `  ${line}`), ''].join('\n'));
  release();
  process.exit(3);
}

try {
  await checkLegacyServer();
  const migration = migrateLegacyDatabaseIfNeeded(paths, root);
  if (migration.migrated) console.log('[Chronos] Snapshot de v1.0 verificado y publicado.');
  if (migration.blocked) stopWithDiagnosis([migration.notice ?? 'Migración pendiente de decisión.']);
  if (migration.notice) console.warn('[Chronos]', migration.notice);
} catch (error) {
  release();
  throw error;
}

let app: ReturnType<typeof createChronosApp>;
try {
  app = createChronosApp({
    dbPath: paths.dbPath, backupDir: paths.defaultBackupDir, profile, version, instance,
    devOrigin: process.env.CHRONOS_DEV_ORIGIN,
    shutdownToken,
    onShutdown: () => shutdown(0),
  });
} catch (error) {
  // A damaged chronos.sqlite: keep it untouched and explain how to recover (A-41).
  stopWithDiagnosis([
    `Archivo: ${paths.dbPath}`,
    `Motivo: ${error instanceof Error ? error.message : String(error)}`,
    'El archivo NO se ha modificado ni borrado.',
    'Pasos de recuperación (con Chronos cerrado):',
    '  1. RECUPERAR_CHRONOS.cmd --list                  (o: node scripts/recover-chronos.mjs --list / npm run recover -- --list)',
    '  2. RECUPERAR_CHRONOS.cmd --set-aside --confirm   (aparta el archivo dañado sin borrarlo)',
    '  3. Inicie Chronos y restaure la copia elegida en Informes › Copias de seguridad.',
    `Copias locales: ${paths.defaultBackupDir}`,
  ]);
}
const { server, db, backups } = app;

function cleanupRuntimeFile(): void {
  try {
    const contents = JSON.parse(fs.readFileSync(paths.runtimeFile, 'utf8')) as { instance?: string };
    if (contents.instance === instance) fs.unlinkSync(paths.runtimeFile);
  } catch { /* Missing marker is harmless. */ }
}

let stopping = false;
function shutdown(initialCode = 0): void {
  if (stopping) return;
  stopping = true;
  server.close(() => {
    let code = initialCode;
    try {
      const outcome = backups.createBackupIfDirty();
      if (outcome?.settings.lastBackupStatus === 'error') {
        console.error('[Chronos] La copia de cierre quedó pendiente:', outcome.settings.lastBackupError);
        code = 1;
      } else {
        console.log(outcome?.created ? '[Chronos] Copia de cierre verificada.' : '[Chronos] Cierre de SQLite.');
      }
      db.close();
    } catch (error) {
      console.error('[Chronos] Error durante el cierre:', error instanceof Error ? error.message : error);
      code = 1;
    } finally {
      backups.stop();
      cleanupRuntimeFile();
      release();
      process.exitCode = code;
      if (process.connected) process.disconnect?.();
    }
  });
}

process.on('SIGINT', () => shutdown());
process.on('SIGTERM', () => shutdown());
process.on('message', (message) => {
  if (message && typeof message === 'object' && 'chronos' in message && message.chronos === 'shutdown') shutdown();
});
process.on('disconnect', () => shutdown());

let port = preferred;
const finalPort = Math.min(65535, preferred + 25);
server.on('error', (error: NodeJS.ErrnoException) => {
  if (!stopping && error.code === 'EADDRINUSE' && process.env.CHRONOS_PORT_FALLBACK === '1' && port < finalPort) {
    server.listen(++port, host);
    return;
  }
  stopping = true;
  console.error('[Chronos]', error.message);
  backups.stop();
  db.close();
  release();
  process.exitCode = 1;
  if (process.connected) process.disconnect?.();
});

server.once('listening', () => {
  const bound = server.address();
  if (!bound || typeof bound === 'string') throw new Error('No se pudo identificar el puerto.');
  const runtime = {
    pid: process.pid, port: bound.port, url: `http://${host}:${bound.port}`,
    profile, instance, version, shutdownToken,
    dbPath: paths.dbPath, backupDir: paths.defaultBackupDir, startedAt: new Date().toISOString(),
  };
  try {
    fs.mkdirSync(path.dirname(paths.runtimeFile), { recursive: true });
    const temporary = `${paths.runtimeFile}.${instance}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(runtime, null, 2), { flag: 'wx', flush: true });
    fs.renameSync(temporary, paths.runtimeFile);
  } catch (error) {
    console.error('[Chronos] No se pudo publicar el archivo runtime:', error instanceof Error ? error.message : error);
    shutdown(1);
    return;
  }
  process.send?.({ chronos: 'ready', runtime });
  console.log(`Chronos escuchando en ${runtime.url}`);
});
server.listen(port, host);
