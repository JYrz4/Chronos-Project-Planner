import { fork, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { acquireInstanceLock, resolveStoragePaths, storageProfile } from './profile.mjs';
import { manifestMatches } from './build-manifest.mjs';

const root = process.cwd();
const paths = resolveStoragePaths();
const profile = storageProfile(paths);
const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
const args = new Set(process.argv.slice(2));
const noBrowser = args.has('--no-browser') || process.env.CHRONOS_NO_BROWSER === '1';
const preparedOnly = args.has('--prepared') || process.env.CHRONOS_PREPARED === '1' || !fs.existsSync(path.join(root, 'src'));
const forcePrepare = args.has('--prepare');

function npm(args) {
  const cmd = process.platform === 'win32' ? 'cmd.exe' : 'npm';
  const argv = process.platform === 'win32' ? ['/d', '/c', 'npm.cmd', ...args] : args;
  const result = spawnSync(cmd, argv, { stdio: 'inherit', cwd: root });
  if (result.status !== 0) throw new Error(`npm ${args[0]} falló (código ${result.status ?? 1}).`);
}

function dependenciesPresent() {
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8')).packages;
  const manifest = lock[''];
  for (const name of Object.keys({ ...manifest.dependencies, ...manifest.devDependencies })) {
    try {
      const installed = JSON.parse(fs.readFileSync(path.join(root, 'node_modules', name, 'package.json'), 'utf8'));
      if (installed.version !== lock[`node_modules/${name}`]?.version) return false;
    } catch { return false; }
  }
  return true;
}

function hasBuiltArtifacts() {
  return (
    fs.existsSync(path.join(root, 'dist-server', 'server', 'index.js')) &&
    fs.existsSync(path.join(root, 'dist', 'chronos', 'browser', 'index.html'))
  );
}

function prepareArtifacts() {
  if (preparedOnly && !forcePrepare) {
    if (!hasBuiltArtifacts()) {
      throw new Error(
        'Faltan los artefactos compilados de Chronos. Si estás en el código fuente, ejecuta PREPARAR_CHRONOS.cmd; si es una distribución, vuelve a extraer el paquete íntegro.',
      );
    }
    return path.join(root, 'dist-server', 'server', 'index.js');
  }
  if (!dependenciesPresent()) {
    console.log('[Chronos] Preparando dependencias locales del lockfile...');
    npm(['ci', '--no-audit', '--no-fund']);
    if (!dependenciesPresent()) throw new Error('Las dependencias instaladas no coinciden con el lockfile.');
  }
  if (forcePrepare || !manifestMatches(root)) {
    console.log('[Chronos] Compilando artefactos de Chronos...');
    npm(['run', 'build']);
    if (!manifestMatches(root)) throw new Error('La compilación resultante no coincide con el manifiesto.');
  }
  return path.join(root, 'dist-server', 'server', 'index.js');
}

function livePid(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error?.code === 'EPERM'; }
}

async function verifiedRuntime(value) {
  if (!value || value.profile !== profile || value.version !== version ||
      typeof value.instance !== 'string' || !Number.isInteger(value.pid) || value.pid <= 0 ||
      !Number.isInteger(value.port) || value.port < 1 || value.port > 65535 ||
      value.url !== `http://127.0.0.1:${value.port}` || !livePid(value.pid)) return null;
  try {
    const response = await fetch(value.url + '/api/health', { signal: AbortSignal.timeout(900), redirect: 'error' });
    if (!response.ok) return null;
    const api = await response.json();
    return api.status === 'ok' && api.app === 'chronos' && api.version === version &&
      api.pid === value.pid && api.profile === profile && api.instance === value.instance ? value : null;
  } catch { return null; }
}

function readRuntime() {
  try { return JSON.parse(fs.readFileSync(paths.runtimeFile, 'utf8')); }
  catch { return null; }
}

function showBrowser(url) {
  if (noBrowser) { console.log(`[Chronos] Abre manualmente: ${url}`); return; }
  const commands = process.platform === 'win32' ? ['cmd.exe', '/d', '/c', 'start', '', url]
    : process.platform === 'darwin' ? ['open', url] : ['xdg-open', url];
  const browser = spawn(commands[0], commands.slice(1), { detached: true, stdio: 'ignore' });
  browser.on('error', () => console.log(`[Chronos] Abre manualmente: ${url}`));
  browser.unref();
}

function reuse(active) {
  console.log(`[Chronos] Evitando instancia duplicada. Perfil activo en ${active.url} (PID ${active.pid}).`);
  showBrowser(active.url);
}

async function main() {
  if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('Se requiere Node.js 24 o superior.');
  console.log(`Chronos ${version} · Planificación temporal`);
  if (args.has('--check-only')) {
    prepareArtifacts();
    console.log('[Chronos] Verificación de dependencias y compilación completada.');
    return;
  }
  const preferred = Number(process.env.PORT ?? 4300);
  if (!Number.isInteger(preferred) || preferred < 0 || preferred > 65535) throw new Error('Puerto no válido.');

  let release = acquireInstanceLock(paths, 'launch');
  if (!release) {
    for (let i = 0; i < 80; i++) {
      const active = await verifiedRuntime(readRuntime());
      if (active) { reuse(active); return; }
      release = acquireInstanceLock(paths, 'launch');
      if (release) break;
      await new Promise((resolve) => setTimeout(resolve, 125));
    }
  }
  if (!release) throw new Error('Ya se está preparando este perfil. Vuelve a abrir Chronos cuando termine.');

  let child;
  let forceTimer;
  let startupTimer;
  let shuttingDown = false;
  function shutdown() {
    if (!child || shuttingDown) return;
    shuttingDown = true;
    if (child.connected) child.send({ chronos: 'shutdown' }, () => {});
    forceTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }, 10_000);
    forceTimer.unref();
  }

  try {
    const active = await verifiedRuntime(readRuntime());
    if (active) { reuse(active); return; }
    const serverEntry = prepareArtifacts();
    child = fork(serverEntry, [], {
      cwd: root, stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      env: { ...process.env, PORT: String(preferred), CHRONOS_PORT_FALLBACK: '1' },
    });
    const exited = new Promise((resolve) => {
      child.once('error', (error) => resolve({ code: 1, error }));
      child.once('exit', (code, signal) => resolve({ code: code ?? (signal ? 1 : 0) }));
    });
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    const ready = await Promise.race([
      new Promise((resolve) => child.on('message', (message) => {
        if (message?.chronos === 'ready') resolve(message.runtime);
      })),
      exited.then(() => null),
      new Promise((resolve) => { startupTimer = setTimeout(() => resolve(null), 30_000); }),
    ]);
    clearTimeout(startupTimer);
    if (!ready) {
      if (shuttingDown) return;
      shutdown();
      await exited;
      throw new Error('No se pudo iniciar el servidor de este perfil. Revisa el mensaje anterior.');
    }
    const confirmed = await verifiedRuntime(ready);
    if (!confirmed) {
      if (shuttingDown) return;
      shutdown();
      await exited;
      throw new Error('No se pudo verificar el servidor iniciado.');
    }
    release();
    if (preferred && confirmed.port !== preferred) {
      console.log(`[Chronos] Puerto ${preferred} ocupado. Se usa ${confirmed.port}.`);
    }
    if (!shuttingDown) {
      console.log(`[Chronos] Servidor preparado en: ${confirmed.url}`);
      console.log('[Chronos] Pulsa Ctrl+C y espera la confirmación de cierre.');
      showBrowser(confirmed.url);
    }
    const result = await exited;
    if (result.code !== 0) throw result.error ?? new Error(`El servidor cerró con código ${result.code}.`);
  } finally {
    clearTimeout(forceTimer);
    clearTimeout(startupTimer);
    process.off('SIGINT', shutdown);
    process.off('SIGTERM', shutdown);
    release();
  }
}

main().catch((error) => {
  console.error('[Chronos] ERROR:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
