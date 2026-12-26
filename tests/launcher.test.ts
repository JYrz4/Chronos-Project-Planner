import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { stopChronosInstance } from '../scripts/stop-chronos.mjs';

function livePid(pid: number | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

async function waitForPidExit(pid: number | undefined, timeoutMs = 8000): Promise<boolean> {
  if (!pid) return true;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!livePid(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return !livePid(pid);
}

async function waitForHealthStopped(url: string, timeoutMs = 10000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(300) });
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function stopLauncherAndServer(
  launcher: ReturnType<typeof spawn>,
  runtimeFile: string,
  fallbackUrl?: string,
): Promise<number | undefined> {
  let serverPid: number | undefined;
  let runtimeUrl = fallbackUrl;
  try {
    const marker = JSON.parse(fs.readFileSync(runtimeFile, 'utf8')) as { pid?: number; url?: string; shutdownToken?: string };
    if (Number.isInteger(marker.pid) && (marker.pid ?? 0) > 0) serverPid = marker.pid;
    if (typeof marker.url === 'string') runtimeUrl = marker.url;
    if (marker.shutdownToken && marker.shutdownToken.length >= 32) {
      await stopChronosInstance({ runtimeFile });
    }
  } catch {
    // Fall back to terminating the launcher and waiting for IPC disconnect shutdown.
  }
  if (launcher.exitCode === null && launcher.signalCode === null) {
    launcher.kill();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (launcher.exitCode === null && launcher.signalCode === null) launcher.kill('SIGKILL');
        resolve();
      }, 4000);
      launcher.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
  if (runtimeUrl) await waitForHealthStopped(runtimeUrl, 10000);
  const exited = await waitForPidExit(serverPid, 8000);
  if (!exited && serverPid && livePid(serverPid)) {
    // Last-resort cleanup scoped strictly to the exact server PID recorded by this test's runtime marker.
    try { process.kill(serverPid, 'SIGKILL'); } catch { /* already gone */ }
    await waitForPidExit(serverPid, 4000);
  }
  return serverPid;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      s.close(() => resolve(port));
    });
  });
}

async function waitForHealth(url: string, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${url}/api/health`);
      if (res.ok) return (await res.json()) as { app?: string; version?: string; pid?: number };
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timeout waiting for ${url}`);
}

describe('Double-click launcher (scripts/launch-chronos.mjs & INICIAR_CHRONOS.cmd)', () => {
  it('starts server on real port, prevents duplicate instances, and verifies compiled artifacts', { timeout: 40_000 }, async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chronos-launcher-'));
    const port = await getFreePort();
    const runtimeFile = path.join(tmpDir, 'runtime', 'chronos.runtime.json');
    const env = {
      ...process.env,
      PORT: String(port),
      CHRONOS_DATA_DIR: path.join(tmpDir, 'datos'),
      CHRONOS_DB_PATH: path.join(tmpDir, 'sqlite', 'chronos.sqlite'),
      CHRONOS_BACKUP_DIR: path.join(tmpDir, 'backups'),
      CHRONOS_RUNTIME_FILE: runtimeFile,
      CHRONOS_NO_BROWSER: '1',
    };

    const launcherPath = path.resolve(process.cwd(), 'scripts', 'launch-chronos.mjs');

    // First compile check (must ensure dist-server & dist/chronos exist cleanly)
    const serverBuilt = fs.existsSync(path.resolve(process.cwd(), 'dist-server', 'server', 'index.js'));
    if (!serverBuilt) {
      const buildRes = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build'], {
        cwd: process.cwd(),
        shell: process.platform === 'win32',
        stdio: 'pipe',
      });
      assert.equal(buildRes.status, 0);
    }

    const child = spawn(process.execPath, [launcherPath, '--no-browser'], {
      cwd: process.cwd(),
      env,
      stdio: 'pipe',
    });

    let serverPid: number | undefined;
    try {
      const health = await waitForHealth(`http://127.0.0.1:${port}`);
      serverPid = health.pid;
      assert.equal(health.app, 'chronos');
      assert.equal(health.version, JSON.parse(fs.readFileSync('package.json', 'utf8')).version);
      assert.equal(fs.existsSync(runtimeFile), true);

      // Second invocation must detect active instance, avoid duplicating server, and exit 0
      const dupRun = spawnSync(process.execPath, [launcherPath, '--no-browser'], {
        cwd: process.cwd(),
        env,
        encoding: 'utf-8',
        timeout: 15000,
      });
      assert.equal(dupRun.status, 0);
      assert.ok((dupRun.stdout).includes('Evitando instancia duplicada'));
    } finally {
      const recordedPid = await stopLauncherAndServer(child, runtimeFile, `http://127.0.0.1:${port}`);
      const targetPid = serverPid ?? recordedPid;
      assert.equal(livePid(targetPid), false, `No debe quedar ningún servidor huérfano (PID ${targetPid})`);
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
    }
  });

  it('serializa arranques simultáneos, falla fuera del perfil y usa el puerto realmente libre', { timeout: 30_000 }, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chronos-launch-race-'));
    const occupied = net.createServer();
    await new Promise<void>((resolve) => occupied.listen(0, '127.0.0.1', resolve));
    const port = (occupied.address() as { port: number }).port;
    const launches: ReturnType<typeof spawn>[] = [];
    function profile(name: string) {
      const base = path.join(root, name);
      return {
        ...process.env, PORT: String(port), CHRONOS_NO_BROWSER: '1',
        CHRONOS_DATA_DIR: path.join(base, 'datos'), CHRONOS_DB_PATH: path.join(base, 'sqlite', 'db.sqlite'),
        CHRONOS_BACKUP_DIR: path.join(base, 'copias'), CHRONOS_RUNTIME_FILE: path.join(base, 'runtime', 'chronos.json'),
      };
    }
    function launch(env: ReturnType<typeof profile>) {
      const child = spawn(process.execPath, ['scripts/launch-chronos.mjs', '--no-browser'], { env, stdio: 'pipe', windowsHide: true });
      launches.push(child);
      const info = { child, output: '' };
      child.stdout!.on('data', (data) => { info.output += data.toString(); });
      child.stderr!.on('data', (data) => { info.output += data.toString(); });
      return info;
    }
    async function until<T>(probe: () => T | undefined): Promise<T> {
      for (let i = 0; i < 360; i++) {
        try { const result = probe(); if (result !== undefined) return result; } catch { /* Wait for marker. */ }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error('Tiempo agotado esperando a los lanzadores de prueba.');
    }
    const marker = (env: ReturnType<typeof profile>) => JSON.parse(fs.readFileSync(env.CHRONOS_RUNTIME_FILE, 'utf8')) as
      { url: string; pid: number; port: number; profile: string; dbPath: string; shutdownToken?: string };
    try {
      const a = profile('a');
      fs.mkdirSync(path.dirname(a.CHRONOS_RUNTIME_FILE), { recursive: true });
      fs.writeFileSync(a.CHRONOS_RUNTIME_FILE, JSON.stringify({ port, url: `http://127.0.0.1:${port}`, pid: 0 }));
      const first = launch(a);
      const concurrent = launch(a);
      const active = await until(() => marker(a).pid > 0 ? marker(a) : undefined);
      assert.equal((await waitForHealth(active.url)).pid, active.pid);
      assert.notEqual(active.port, port);
      await until(() => [first, concurrent].some((item) => item.output.includes('Evitando instancia duplicada')) ? true : undefined);
      const b = profile('b');
      launch(b);
      const other = await until(() => marker(b));
      assert.equal((await waitForHealth(other.url)).pid, other.pid);
      assert.notEqual(other.profile, active.profile);
      assert.notEqual(other.pid, active.pid);
      assert.equal(other.dbPath, b.CHRONOS_DB_PATH);
    } finally {
      const markers = ['a', 'b'].flatMap((name) => {
        const env = profile(name);
        try { return [{ env, info: marker(env) }]; } catch { return []; }
      });
      for (const { env, info } of markers) {
        if (info.shutdownToken && info.shutdownToken.length >= 32) {
          try { await stopChronosInstance({ runtimeFile: env.CHRONOS_RUNTIME_FILE }); } catch { /* fall through */ }
        }
      }
      for (const child of launches) if (child.exitCode === null && child.signalCode === null) child.kill();
      await Promise.all(launches.map((child) => child.exitCode !== null || child.signalCode !== null
        ? Promise.resolve() : new Promise((resolve) => child.once('exit', resolve))));
      for (const { info } of markers) {
        await waitForHealthStopped(info.url, 10000);
        const exited = await waitForPidExit(info.pid, 8000);
        if (!exited && livePid(info.pid)) {
          try { process.kill(info.pid, 'SIGKILL'); } catch { /* already gone */ }
          await waitForPidExit(info.pid, 4000);
        }
        assert.equal(livePid(info.pid), false, `El servidor PID ${info.pid} debe cerrar antes de limpiar`);
      }
      await new Promise<void>((resolve) => occupied.close(() => resolve()));
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
    }
  });
});
