import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { buildWindowsDist, verifyWindowsDist } from '../scripts/build-dist-windows.mjs';
import { stopChronosInstance } from '../scripts/stop-chronos.mjs';
import { DraftJournal } from '../src/app/services/drafts.js';
import { createQuickGanttProject } from '../engine/demoData.js';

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

describe('Fase 5A · Distribución ligera Windows, cierre limpio y cuota de borradores', () => {
  it('DraftJournal ante QuotaExceededError falla explícitamente sin corromper entradas previas', () => {
    const backing = new Map<string, string>();
    let failWrites = false;
    const mockStorage: Storage = {
      get length() { return backing.size; },
      clear() { backing.clear(); },
      getItem(k: string) { return backing.get(k) ?? null; },
      key(i: number) { return [...backing.keys()][i] ?? null; },
      removeItem(k: string) { backing.delete(k); },
      setItem(k: string, v: string) {
        if (failWrites) throw new DOMException('Cuota excedida simulada', 'QuotaExceededError');
        backing.set(k, v);
      },
    };
    const journal = new DraftJournal(mockStorage);
    const p1 = createQuickGanttProject('Proyecto A', '2026-11-02', [{ title: 'Inicio', durationDays: 2 }]);
    const first = journal.write(p1);
    assert.equal(journal.list().length, 1);

    failWrites = true;
    const p2 = createQuickGanttProject('Proyecto B grande', '2026-11-02', [{ title: 'Edición sin cuota', durationDays: 3 }]);
    assert.throws(() => journal.write(p2), (err: unknown) => err instanceof DOMException && err.name === 'QuotaExceededError');
    assert.equal(journal.read(first.storageKey)?.project.name, 'Proyecto A');
  });

  it('Empaqueta Modalidad A, verifica SHA-256, detecta alteración, arranca en carpeta aislada y cierra con stopChronosInstance', { timeout: 45_000 }, async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'chronos-dist-test-'));
    const distDir = path.join(tmpRoot, 'Chronos-Win64');
    const profileDir = path.join(tmpRoot, 'perfil-aislado');
    let child: ReturnType<typeof spawn> | undefined;

    try {
      const built = buildWindowsDist({ outDir: distDir, zipPath: path.join(tmpRoot, 'chronos-win64.zip') });
      assert.equal(built.modality, 'A-sistema-node24');
      assert.ok(fs.existsSync(built.zipPath!) && built.zipBytes! > 50_000);
      assert.equal(fs.existsSync(path.join(distDir, 'src')), false, 'No debe incluir src/');
      assert.equal(fs.existsSync(path.join(distDir, 'tests')), false, 'No debe incluir tests/');
      assert.equal(fs.existsSync(path.join(distDir, 'INICIAR_CHRONOS.cmd')), true);
      assert.equal(fs.existsSync(path.join(distDir, 'VERIFICAR_CHRONOS.cmd')), true);
      assert.equal(fs.existsSync(path.join(distDir, 'CERRAR_CHRONOS.cmd')), true);
      assert.equal(fs.existsSync(path.join(distDir, 'node_modules', 'fflate', 'package.json')), true);

      const verified = verifyWindowsDist(distDir);
      assert.equal(verified.ok, true, `Mismatches: ${verified.mismatches.join(', ')}`);

      // Tamper test: modifying a file breaks SHA-256 verification cleanly
      const launcherCopy = path.join(distDir, 'CERRAR_CHRONOS.cmd');
      const origCmd = fs.readFileSync(launcherCopy, 'utf8');
      fs.writeFileSync(launcherCopy, origCmd + 'rem altered\n', 'utf8');
      const tampered = verifyWindowsDist(distDir);
      assert.equal(tampered.ok, false);
      assert.ok(tampered.mismatches.some((m) => m.includes('CERRAR_CHRONOS.cmd')));
      fs.writeFileSync(launcherCopy, origCmd, 'utf8');
      assert.equal(verifyWindowsDist(distDir).ok, true);

      // Boot prepared distribution with --prepared --no-browser against isolated profile
      const port = await getFreePort();
      const runtimeFile = path.join(profileDir, 'runtime', 'chronos.runtime.json');
      const env = {
        ...process.env,
        PORT: String(port),
        CHRONOS_DATA_DIR: path.join(profileDir, 'datos'),
        CHRONOS_DB_PATH: path.join(profileDir, 'sqlite', 'chronos.sqlite'),
        CHRONOS_BACKUP_DIR: path.join(profileDir, 'backups'),
        CHRONOS_RUNTIME_FILE: runtimeFile,
        CHRONOS_NO_BROWSER: '1',
      };

      child = spawn(process.execPath, ['scripts/launch-chronos.mjs', '--prepared', '--no-browser'], {
        cwd: distDir,
        env,
        stdio: 'pipe',
        windowsHide: true,
      });

      const baseUrl = `http://127.0.0.1:${port}`;
      let ready = false;
      for (let i = 0; i < 80; i++) {
        try {
          const r = await fetch(`${baseUrl}/api/health`);
          if (r.ok) {
            const h = (await r.json()) as { app?: string; version?: string };
            if (h.app === 'chronos') {
              ready = true;
              break;
            }
          }
        } catch {
          // retry
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.equal(ready, true, 'La distribución preparada debe arrancar correctamente sin src/ ni npm');
      assert.equal(fs.existsSync(runtimeFile), true);
      const runtimeData = JSON.parse(fs.readFileSync(runtimeFile, 'utf8')) as { shutdownToken?: string };
      assert.equal(typeof runtimeData.shutdownToken, 'string');

      // Refusal check: stopping a DIFFERENT profile MUST refuse even if pointing to the same runtimeFile path
      await assert.rejects(
        () => stopChronosInstance({ runtimeFile, profile: 'otro-perfil-ajeno' }),
        /otro perfil/i,
      );

      // Clean shutdown via stopChronosInstance (using real /api/shutdown + shutdownToken)
      const stopped = await stopChronosInstance({ runtimeFile, profile: JSON.parse(fs.readFileSync(runtimeFile, 'utf8')).profile });
      assert.equal(stopped.status, 'stopped');

      await new Promise<void>((resolve) => {
        if (!child || child.exitCode !== null) return resolve();
        child.once('exit', () => resolve());
        setTimeout(() => resolve(), 5000);
      });
    } finally {
      if (child && child.exitCode === null) child.kill('SIGKILL');
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  });
});
