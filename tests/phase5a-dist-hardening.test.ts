import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  buildWindowsDist,
  inspectAuthorizedNodeExe,
  validateNodeLicenseFile,
  validateOutputDir,
  validateZipPath,
  verifyWindowsDist,
} from '../scripts/build-dist-windows.mjs';
import { stopChronosInstance } from '../scripts/stop-chronos.mjs';

const SYSTEM_NODE_EXE = 'C:\\Program Files\\nodejs\\node.exe';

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

async function waitForServerHealth(baseUrl: string, timeoutMs = 20_000): Promise<{ app?: string; version?: string; pid?: number; profile?: string }> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return (await res.json()) as { app?: string; version?: string; pid?: number; profile?: string };
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timeout esperando a ${baseUrl}/api/health`);
}

function makeTestFullNodeLicenseFixture(targetPath: string): string {
  const padding = 'Permission details for test fixture bundle.\n'.repeat(120);
  const content = [
    'Node.js is licensed for use as follows:',
    '',
    '"""',
    'Copyright Node.js contributors. All rights reserved.',
    '',
    'Permission is hereby granted, free of charge, to any person obtaining a copy',
    'of this software and associated documentation files (the "Software"), to',
    'deal in the Software without restriction, including without limitation the',
    'rights to use, copy, modify, merge, publish, distribute, sublicense, and/or',
    'sell copies of the Software, and to permit persons to whom the Software is',
    'furnished to do so, subject to the following conditions:',
    'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND.',
    '"""',
    '',
    'This license applies to parts of Node.js originating from the',
    'https://github.com/joyent/node repository:',
    'V8 engine license notice.',
    'OpenSSL cryptographic toolkit license notice.',
    'libuv asynchronous I/O license notice.',
    '',
    padding,
  ].join('\n');
  fs.writeFileSync(targetPath, content, 'utf8');
  return targetPath;
}

describe('Fase 5A · Correcciones focalizadas de distribución (2.0.0-dev.6)', () => {
  it('Empaquetador no destructivo: rechaza destinos existentes, peligrosos, ZIP previo, junctions y errores sin tocar archivos testigo', { skip: process.platform !== 'win32' ? 'Requiere Windows nativo; se ejecuta en CI Windows' : false }, () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'chronos-nondestructive-'));
    const repoRoot = process.cwd();
    const witnessContent = 'ARCHIVO_TESTIGO_INTOCABLE_2026\n';

    try {
      // 1. Existing non-empty outDir with witness file -> rejected & witness untouched
      const existingOut = path.join(tmpRoot, 'existing-dist');
      fs.mkdirSync(existingOut, { recursive: true });
      const witnessFile = path.join(existingOut, 'testigo.txt');
      fs.writeFileSync(witnessFile, witnessContent, 'utf8');
      assert.throws(() => buildWindowsDist({ outDir: existingOut }), /ya existe/i);
      assert.equal(fs.readFileSync(witnessFile, 'utf8'), witnessContent);

      // 2. Existing empty outDir -> rejected (must be new & exclusive)
      const emptyOut = path.join(tmpRoot, 'empty-existing');
      fs.mkdirSync(emptyOut, { recursive: true });
      assert.throws(() => validateOutputDir(emptyOut, repoRoot), /ya existe/i);

      // 3. Existing ZIP destination with witness -> rejected, no silent overwrite
      const freshOut = path.join(tmpRoot, 'fresh-a');
      const existingZip = path.join(tmpRoot, 'existing.zip');
      fs.writeFileSync(existingZip, 'ZIP_TESTIGO_INTOCABLE', 'utf8');
      assert.throws(
        () => buildWindowsDist({ outDir: freshOut, zipPath: existingZip, createZip: true }),
        /ZIP ya existe/i,
      );
      assert.equal(fs.readFileSync(existingZip, 'utf8'), 'ZIP_TESTIGO_INTOCABLE');
      assert.equal(fs.existsSync(freshOut), false, 'Un fallo de validacion no debe crear outDir');

      // 4. Preparation error (--node-exe invalid) -> fails before touching sibling witness or creating outDir
      const siblingWitnessDir = path.join(tmpRoot, 'distribucion-previa');
      fs.mkdirSync(siblingWitnessDir, { recursive: true });
      const siblingWitness = path.join(siblingWitnessDir, 'previa.txt');
      fs.writeFileSync(siblingWitness, witnessContent, 'utf8');
      const prepFailOut = path.join(tmpRoot, 'prep-fail-out');
      assert.throws(
        () => buildWindowsDist({ outDir: prepFailOut, nodeExe: path.join(tmpRoot, 'inexistente-node.exe') }),
        /No existe un archivo regular node\.exe/i,
      );
      assert.equal(fs.existsSync(prepFailOut), false);
      assert.equal(fs.readFileSync(siblingWitness, 'utf8'), witnessContent);

      // 5. Protected paths, roots, repo inside/ancestor, and data profile rejections
      assert.throws(() => validateOutputDir('C:\\', repoRoot), /raiz/i);
      const home = os.homedir();
      const relativeRepo = path.relative(home.toLowerCase(), repoRoot.toLowerCase());
      const homeContainsRepo = relativeRepo === '' || (relativeRepo !== '..' && !relativeRepo.startsWith('..' + path.sep) && !path.isAbsolute(relativeRepo));
      // A regular Windows checkout can live inside USERPROFILE: the ancestor guard then correctly takes precedence.
      assert.throws(() => validateOutputDir(home, repoRoot), homeContainsRepo ? /ancestro del repositorio/i : /protegida/i);
      // Exercise the protected-directory guard independently: this is a validation-only hypothetical checkout,
      // outside USERPROFILE. No directory is created, opened for writing, or removed.
      const independentRepo = path.join(path.parse(home).root, '__chronos_guard_validation_only_repo__');
      assert.throws(() => validateOutputDir(home, independentRepo), /carpeta protegida/i);
      assert.throws(() => validateOutputDir('C:\\Windows\\ChronosTestDist', repoRoot), /sistema/i);
      assert.throws(() => validateOutputDir(path.join(repoRoot, 'tmp-forbidden-dist'), repoRoot), /repositorio/i);
      assert.throws(() => validateOutputDir(path.dirname(repoRoot), repoRoot), /ancestro del repositorio/i);

      // Synthetic data profile protection
      const syntheticProfile = path.join(tmpRoot, 'perfil-usuario-testigo');
      fs.mkdirSync(syntheticProfile, { recursive: true });
      const profileWitness = path.join(syntheticProfile, 'chronos.sqlite');
      fs.writeFileSync(profileWitness, 'SQLITE_TESTIGO', 'utf8');
      const prevDataDir = process.env.CHRONOS_DATA_DIR;
      try {
        process.env.CHRONOS_DATA_DIR = syntheticProfile;
        assert.throws(() => validateOutputDir(path.join(syntheticProfile, 'subdist'), repoRoot), /perfil de datos/i);
        assert.throws(() => validateZipPath(path.join(syntheticProfile, 'out.zip'), freshOut, repoRoot), /perfil de datos/i);
      } finally {
        if (prevDataDir === undefined) delete process.env.CHRONOS_DATA_DIR;
        else process.env.CHRONOS_DATA_DIR = prevDataDir;
      }
      assert.equal(fs.readFileSync(profileWitness, 'utf8'), 'SQLITE_TESTIGO');

      // 6. Junction/symlink target and parent rejection without touching target witness
      const realProtected = path.join(tmpRoot, 'target-real-testigo');
      fs.mkdirSync(realProtected, { recursive: true });
      const junctionWitness = path.join(realProtected, 'conservar.txt');
      fs.writeFileSync(junctionWitness, witnessContent, 'utf8');
      const junctionPath = path.join(tmpRoot, 'junction-out');
      fs.symlinkSync(realProtected, junctionPath, 'junction');
      assert.throws(() => validateOutputDir(junctionPath, repoRoot), /enlace|junction|ya existe/i);
      assert.throws(() => validateOutputDir(path.join(junctionPath, 'nested-new'), repoRoot), /enlace simbolico o junction/i);
      assert.equal(fs.readFileSync(junctionWitness, 'utf8'), witnessContent);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  });

  it('VERIFICAR_CHRONOS.cmd real devuelve codigo != 0 ante alteracion y verifyWindowsDist rechaza manifiestos o rutas manipuladas', { skip: process.platform !== 'win32' ? 'Requiere Windows nativo; se ejecuta en CI Windows' : false }, () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'chronos-verify-cmd-'));
    try {
      const distDir = path.join(tmpRoot, 'Dist-A');
      buildWindowsDist({ outDir: distDir });

      // Real CMD execution on untampered package -> exit 0 + integrity vs authenticity notice
      const okCmd = spawnSync('cmd.exe', ['/d', '/c', 'VERIFICAR_CHRONOS.cmd', '--no-pause'], {
        cwd: distDir,
        encoding: 'utf8',
        windowsHide: true,
      });
      assert.equal(okCmd.status, 0, `VERIFICAR_CHRONOS.cmd fallo en paquete valido: ${okCmd.stdout}\n${okCmd.stderr}`);
      assert.match(okCmd.stdout, /Integridad verificada respecto a dist-manifest\.json/i);
      assert.match(okCmd.stdout, /autenticidad/i);

      // Tamper a file -> real CMD MUST exit != 0 and MUST NOT emit success banner!
      const targetFile = path.join(distDir, 'CERRAR_CHRONOS.cmd');
      const origContent = fs.readFileSync(targetFile, 'utf8');
      fs.writeFileSync(targetFile, origContent + 'rem tampered\r\n', 'utf8');

      const badCmd = spawnSync('cmd.exe', ['/d', '/c', 'VERIFICAR_CHRONOS.cmd', '--no-pause'], {
        cwd: distDir,
        encoding: 'utf8',
        windowsHide: true,
      });
      assert.notEqual(badCmd.status, 0, 'Un paquete alterado debe devolver codigo distinto de cero en VERIFICAR_CHRONOS.cmd');
      assert.equal(
        badCmd.stdout.includes('completada sin errores'),
        false,
        `No puede anunciar exito tras un fallo: ${badCmd.stdout}`,
      );
      assert.match(badCmd.stdout + badCmd.stderr, /Verificacion fallida/i);

      // Restore clean file
      fs.writeFileSync(targetFile, origContent, 'utf8');
      assert.equal(verifyWindowsDist(distDir).ok, true);

      // Verify manifest schema and path hardening negative cases
      const manifestPath = path.join(distDir, 'dist-manifest.json');
      const origManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

      // Bad schema
      fs.writeFileSync(manifestPath, JSON.stringify({ ...origManifest, schema: 'wrong/v0' }), 'utf8');
      assert.equal(verifyWindowsDist(distDir).ok, false);

      // Manipulated fileCount / totalBytes
      fs.writeFileSync(manifestPath, JSON.stringify({ ...origManifest, totalBytes: origManifest.totalBytes + 1 }), 'utf8');
      assert.equal(verifyWindowsDist(distDir).ok, false);

      // Path traversal ../ and absolute path
      fs.writeFileSync(
        manifestPath,
        JSON.stringify({
          ...origManifest,
          fileCount: origManifest.files.length + 1,
          files: [...origManifest.files, { path: '../outside.txt', bytes: 0, sha256: '0'.repeat(64) }],
        }),
        'utf8',
      );
      const travRes = verifyWindowsDist(distDir);
      assert.equal(travRes.ok, false);
      assert.ok(travRes.mismatches.some((m: string) => m.includes('traversal') || m.includes('invalida')));

      // Duplicate entry (case-insensitive on Windows)
      fs.writeFileSync(
        manifestPath,
        JSON.stringify({
          ...origManifest,
          fileCount: origManifest.files.length + 1,
          files: [...origManifest.files, { ...origManifest.files[0], path: origManifest.files[0].path.toLowerCase() === 'license' ? 'license' : origManifest.files[0].path.toUpperCase() }],
        }),
        'utf8',
      );
      assert.equal(verifyWindowsDist(distDir).ok, false);

      // Restore valid manifest, then add undeclared extra file
      fs.writeFileSync(manifestPath, JSON.stringify(origManifest, null, 2) + '\n', 'utf8');
      const extraFile = path.join(distDir, 'unexpected.txt');
      fs.writeFileSync(extraFile, 'extra', 'utf8');
      const extraRes = verifyWindowsDist(distDir);
      assert.equal(extraRes.ok, false);
      assert.ok(extraRes.mismatches.some((m: string) => m.includes('unexpected.txt')));
      fs.unlinkSync(extraFile);

      // Add synthetic junction inside dist pointing outside -> rejected
      const outsideTarget = path.join(tmpRoot, 'outside-dir');
      fs.mkdirSync(outsideTarget, { recursive: true });
      const innerJunction = path.join(distDir, 'escape-junction');
      fs.symlinkSync(outsideTarget, innerJunction, 'junction');
      const juncRes = verifyWindowsDist(distDir);
      assert.equal(juncRes.ok, false);
      assert.ok(juncRes.mismatches.some((m: string) => /junction|enlace/i.test(m)));
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  });

  it('Runtime autocontenido: rechaza ejecutables falsos/no firmados antes de ejecutarlos y exige licencia completa (nunca solo URL)', { skip: process.platform !== 'win32' || process.env.CHRONOS_TEST_MOD_B !== '1' ? 'Modalidad B fuera de la beta; requiere fixture de runtime oficial firmado y ejecución opt-in en Windows' : false }, () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'chronos-node-auth-'));
    try {
      // 1. Fake non-PE files masquerading as node.exe -> rejected BEFORE any execution
      const fakeDir = path.join(tmpRoot, 'fake-node');
      fs.mkdirSync(fakeDir, { recursive: true });
      const fakeNode = path.join(fakeDir, 'node.exe');
      fs.writeFileSync(fakeNode, '@echo v24.16.0\r\n', 'utf8');
      makeTestFullNodeLicenseFixture(path.join(fakeDir, 'LICENSE'));
      assert.throws(() => inspectAuthorizedNodeExe(fakeNode), /invalido o demasiado pequeno/i);

      // Padded > 4096 bytes non-PE masquerading as node.exe -> rejected on missing MZ signature before execution
      fs.writeFileSync(fakeNode, '@echo v24.16.0\r\n' + 'rem padding\r\n'.repeat(400), 'utf8');
      assert.throws(() => inspectAuthorizedNodeExe(fakeNode), /PE de Windows|falta firma MZ/i);

      // 2. Real signed Windows x64 PE that is NOT Node.js (cmd.exe copied and renamed to node.exe) -> rejected by Authenticode/VersionInfo
      const spoofDir = path.join(tmpRoot, 'spoof-cmd');
      fs.mkdirSync(spoofDir, { recursive: true });
      const spoofExe = path.join(spoofDir, 'node.exe');
      fs.copyFileSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe'), spoofExe);
      makeTestFullNodeLicenseFixture(path.join(spoofDir, 'LICENSE'));
      assert.throws(() => inspectAuthorizedNodeExe(spoofExe), /OpenJS Foundation|Node\.js|VersionInfo|Authenticode/i);

      // 3. Official local node.exe WITHOUT complete LICENSE -> rejected without creating outDir or NODE-LICENSE-NOTICE.txt
      assert.equal(fs.existsSync(SYSTEM_NODE_EXE), true, 'Se esperaba node.exe local en Program Files para comprobar la validacion');
      assert.equal(
        fs.existsSync(path.join(path.dirname(SYSTEM_NODE_EXE), 'LICENSE')),
        false,
        'La instalacion MSI local no tiene LICENSE propio',
      );
      const rejectedOut = path.join(tmpRoot, 'rejected-b-no-license');
      assert.throws(
        () => buildWindowsDist({ outDir: rejectedOut, nodeExe: SYSTEM_NODE_EXE }),
        /Falta el archivo LICENSE completo oficial/i,
      );
      assert.equal(fs.existsSync(rejectedOut), false);

      // 4. URL-only tiny notice passed via --node-license -> rejected
      const urlOnlyLicense = path.join(tmpRoot, 'url-only-license.txt');
      fs.writeFileSync(urlOnlyLicense, 'Node.js v24.16.0 MIT (https://raw.githubusercontent.com/nodejs/node/main/LICENSE)\n', 'utf8');
      assert.throws(() => validateNodeLicenseFile(urlOnlyLicense), /demasiado pequeno|enlace/i);

      // 5. Verified package A must contain full third-party & Chronos license texts
      const distA = path.join(tmpRoot, 'verified-a-licenses');
      buildWindowsDist({ outDir: distA });
      for (const reqRel of [
        'LICENSE',
        'THIRD-PARTY-NOTICES.md',
        'dist/chronos/3rdpartylicenses.txt',
        'node_modules/fflate/LICENSE',
        'RECUPERAR_CHRONOS.cmd',
      ]) {
        const abs = path.join(distA, ...reqRel.split('/'));
        assert.equal(fs.existsSync(abs), true, `Falta archivo obligatorio en paquete: ${reqRel}`);
      }
      assert.ok(fs.statSync(path.join(distA, 'dist', 'chronos', '3rdpartylicenses.txt')).size > 10_000);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  });

  it('Cierre seguro: rechaza terminar proceso sin shutdownToken valido y verifica copia final de cierre', { timeout: 45_000 }, async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'chronos-stop-guard-'));
    const profileDir = path.join(tmpRoot, 'perfil');
    const runtimeFile = path.join(profileDir, 'chronos.runtime.json');
    const port = await getFreePort();
    const env = {
      ...process.env,
      PORT: String(port),
      CHRONOS_DATA_DIR: path.join(profileDir, 'data'),
      CHRONOS_DB_PATH: path.join(profileDir, 'data', 'chronos.sqlite'),
      CHRONOS_BACKUP_DIR: path.join(profileDir, 'backups'),
      CHRONOS_RUNTIME_FILE: runtimeFile,
      CHRONOS_NO_BROWSER: '1',
    };
    const child = spawn(process.execPath, ['scripts/launch-chronos.mjs', '--prepared', '--no-browser'], {
      cwd: process.cwd(),
      env,
      stdio: 'pipe',
      windowsHide: true,
    });

    try {
      const baseUrl = `http://127.0.0.1:${port}`;
      const health = await waitForServerHealth(baseUrl);
      assert.equal(health.app, 'chronos');

      const originalRtText = fs.readFileSync(runtimeFile, 'utf8');
      const rt = JSON.parse(originalRtText) as { shutdownToken: string; profile: string; instance: string; pid: number };

      // 1. Missing shutdownToken -> refuses AND server remains alive (no SIGTERM fallback!)
      const noTokenRt = { ...rt };
      delete (noTokenRt as Record<string, unknown>).shutdownToken;
      fs.writeFileSync(runtimeFile, JSON.stringify(noTokenRt), 'utf8');
      await assert.rejects(
        () => stopChronosInstance({ runtimeFile, profile: rt.profile }),
        /shutdownToken autorizado/i,
      );
      const stillAliveAfterMissing = await fetch(`${baseUrl}/api/health`);
      assert.equal(stillAliveAfterMissing.ok, true);

      // 2. Wrong shutdownToken -> refuses with HTTP 403 AND server remains alive
      fs.writeFileSync(runtimeFile, JSON.stringify({ ...rt, shutdownToken: 'f'.repeat(48) }), 'utf8');
      await assert.rejects(
        () => stopChronosInstance({ runtimeFile, profile: rt.profile }),
        /HTTP 403|no se forzara SIGTERM/i,
      );
      const stillAliveAfterBadToken = await fetch(`${baseUrl}/api/health`);
      assert.equal(stillAliveAfterBadToken.ok, true);

      // 3. Mismatched instance -> refuses
      fs.writeFileSync(runtimeFile, JSON.stringify({ ...rt, instance: '00000000-0000-4000-8000-000000000000' }), 'utf8');
      await assert.rejects(
        () => stopChronosInstance({ runtimeFile, profile: rt.profile }),
        /no coincide con esta instancia verificada/i,
      );

      // 4. Restore real token, save a synthetic project, then stop cleanly -> creates shutdown backup
      fs.writeFileSync(runtimeFile, originalRtText, 'utf8');
      const sess = (await (await fetch(`${baseUrl}/api/session`)).json()) as { token: string };
      const saveRes = await fetch(`${baseUrl}/api/projects`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-chronos-session': sess.token },
        body: JSON.stringify({
          mode: 'quick-gantt',
          name: 'Proyecto Respaldo Cierre',
          startDate: '2026-12-07',
          rows: [{ title: 'Tarea Unica', durationDays: 2, ownerName: 'Ana', sequential: true }],
        }),
      });
      assert.equal(saveRes.status, 201);

      const stopped = await stopChronosInstance({ runtimeFile, profile: rt.profile });
      assert.equal(stopped.status, 'stopped');
      assert.match(stopped.message, /no guarda cambios aún pendientes/i);

      await new Promise<void>((resolve) => {
        if (child.exitCode !== null) return resolve();
        child.once('exit', () => resolve());
        setTimeout(() => resolve(), 5000);
      });

      const backupFiles = fs.readdirSync(path.join(profileDir, 'backups')).filter((f) => f.endsWith('.json'));
      assert.ok(backupFiles.length >= 1, 'El cierre limpio tras guardar un proyecto debe producir una copia de cierre');
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  });

  it(
    'Prueba real Modalidad B sin Node ni npm en PATH mediante .cmd reales: verificar, iniciar, offline, guardar, exportar, recuperar, cerrar, reabrir y mover a ruta Unicode con espacios',
    { timeout: 120_000, skip: process.platform !== 'win32' || process.env.CHRONOS_TEST_MOD_B !== '1' ? 'Modalidad B fuera de la beta; requiere fixture de runtime oficial firmado y ejecución opt-in en Windows' : false },
    async () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'chronos-mod-b-e2e-'));
      const nodeLicenseFixture = makeTestFullNodeLicenseFixture(path.join(tmpRoot, 'LICENSE.fixture'));
      const distB = path.join(tmpRoot, 'Chronos-Win64-B');
      const profileB = path.join(tmpRoot, 'perfil-b');
      const recoverProfile = path.join(tmpRoot, 'perfil-recuperacion');

      const winRoot = process.env.SystemRoot || 'C:\\Windows';
      const strippedPath = `${path.join(winRoot, 'System32')};${winRoot}`;

      let activeCmdChild: ReturnType<typeof spawn> | undefined;

      const makeStrippedEnv = (port: number, profDir: string) => ({
        ...process.env,
        PATH: strippedPath,
        Path: strippedPath,
        PORT: String(port),
        CHRONOS_DATA_DIR: path.join(profDir, 'data'),
        CHRONOS_DB_PATH: path.join(profDir, 'data', 'chronos.sqlite'),
        CHRONOS_BACKUP_DIR: path.join(profDir, 'backups'),
        CHRONOS_RUNTIME_FILE: path.join(profDir, 'runtime', 'chronos.runtime.json'),
        CHRONOS_NO_BROWSER: '1',
      });

      async function waitExit(proc: ReturnType<typeof spawn>, ms = 12_000): Promise<number | null> {
        if (proc.exitCode !== null) return proc.exitCode;
        return new Promise((resolve) => {
          const timer = setTimeout(() => resolve(proc.exitCode), ms);
          proc.once('exit', (code) => {
            clearTimeout(timer);
            resolve(code);
          });
        });
      }

      try {
        // Confirm stripped PATH truly hides global node and npm
        const checkNoNode = spawnSync('where.exe', ['node'], {
          env: { ...process.env, PATH: strippedPath, Path: strippedPath },
          encoding: 'utf8',
          windowsHide: true,
        });
        assert.notEqual(checkNoNode.status, 0, 'El entorno de prueba debe ejecutarse sin node en PATH');

        const built = buildWindowsDist({
          outDir: distB,
          nodeExe: SYSTEM_NODE_EXE,
          nodeLicense: nodeLicenseFixture,
        });
        assert.equal(built.modality, 'B-autocontenida');
        assert.equal(fs.existsSync(path.join(distB, 'runtime', 'node', 'node.exe')), true);
        assert.equal(fs.existsSync(path.join(distB, 'runtime', 'node', 'LICENSE')), true);

        // 1. Real VERIFICAR_CHRONOS.cmd without node/npm in PATH
        const port1 = await getFreePort();
        const env1 = makeStrippedEnv(port1, profileB);
        const verify1 = spawnSync('cmd.exe', ['/d', '/c', 'VERIFICAR_CHRONOS.cmd', '--no-pause'], {
          cwd: distB,
          env: env1,
          encoding: 'utf8',
          windowsHide: true,
        });
        assert.equal(verify1.status, 0, `VERIFICAR_CHRONOS.cmd fallo en Modalidad B: ${verify1.stdout}\n${verify1.stderr}`);
        assert.match(verify1.stdout, /B-autocontenida/);

        // 2. Real INICIAR_CHRONOS.cmd without node/npm in PATH
        activeCmdChild = spawn('cmd.exe', ['/d', '/c', 'INICIAR_CHRONOS.cmd', '--no-browser'], {
          cwd: distB,
          env: env1,
          stdio: 'pipe',
          windowsHide: true,
        });
        let startLog = '';
        activeCmdChild.stdout?.on('data', (d) => { startLog += d.toString(); });
        activeCmdChild.stderr?.on('data', (d) => { startLog += d.toString(); });

        const url1 = `http://127.0.0.1:${port1}`;
        const h1 = await waitForServerHealth(url1, 25_000);
        assert.equal(h1.app, 'chronos', `No arranco INICIAR_CHRONOS.cmd: ${startLog}`);

        // Offline HTML + local font/assets verification
        const htmlRes = await fetch(`${url1}/`);
        assert.equal(htmlRes.status, 200);
        const html = await htmlRes.text();
        assert.match(html, /<app-root/i);

        // 3. Create & save synthetic project + export backup JSON
        const sess1 = (await (await fetch(`${url1}/api/session`)).json()) as { token: string };
        const createRes = await fetch(`${url1}/api/projects`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-chronos-session': sess1.token },
          body: JSON.stringify({
            mode: 'quick-gantt',
            name: 'Proyecto ModB Persistencia',
            startDate: '2026-12-08',
            rows: [
              { title: 'Analisis inicial', durationDays: 3, ownerName: 'Lucia', sequential: true },
              { title: 'Entrega final', durationDays: 2, ownerName: 'Marco', sequential: true },
            ],
          }),
        });
        assert.equal(createRes.status, 201);
        const createdEnv = (await createRes.json()) as { project: { id: string; name: string } };
        const createdId = createdEnv.project.id;

        const exportRes = await fetch(`${url1}/api/backups/download`, {
          headers: { 'x-chronos-session': sess1.token },
        });
        assert.equal(exportRes.status, 200);
        const exportedBackupText = await exportRes.text();
        assert.match(exportedBackupText, /Proyecto ModB Persistencia/);

        // 4. Clean close via real CERRAR_CHRONOS.cmd without node/npm in PATH
        const close1 = spawnSync('cmd.exe', ['/d', '/c', 'CERRAR_CHRONOS.cmd', '--no-pause'], {
          cwd: distB,
          env: env1,
          encoding: 'utf8',
          windowsHide: true,
        });
        assert.equal(close1.status, 0, `CERRAR_CHRONOS.cmd fallo: ${close1.stdout}\n${close1.stderr}`);
        assert.equal(await waitExit(activeCmdChild), 0);
        activeCmdChild = undefined;

        const modBBackups = fs.readdirSync(path.join(profileB, 'backups')).filter((f) => f.endsWith('.json'));
        assert.ok(modBBackups.length >= 1, 'CERRAR_CHRONOS.cmd debe conservar copia de cierre en perfil B');

        // 5. Recovery verification without npm via real RECUPERAR_CHRONOS.cmd on synthetic damaged SQLite
        fs.mkdirSync(path.join(recoverProfile, 'data'), { recursive: true });
        fs.mkdirSync(path.join(recoverProfile, 'backups'), { recursive: true });
        fs.mkdirSync(path.join(recoverProfile, 'runtime'), { recursive: true });
        const damagedDbPath = path.join(recoverProfile, 'data', 'chronos.sqlite');
        fs.writeFileSync(damagedDbPath, 'SQLITE_CORRUPTO_DE_PRUEBA_NO_VALIDO', 'utf8');
        fs.writeFileSync(path.join(recoverProfile, 'backups', modBBackups[0]!), fs.readFileSync(path.join(profileB, 'backups', modBBackups[0]!)));

        const envRecover = makeStrippedEnv(await getFreePort(), recoverProfile);
        const recList = spawnSync('cmd.exe', ['/d', '/c', 'RECUPERAR_CHRONOS.cmd', '--list'], {
          cwd: distB,
          env: envRecover,
          encoding: 'utf8',
          windowsHide: true,
        });
        assert.equal(recList.status, 0, `RECUPERAR_CHRONOS.cmd --list fallo: ${recList.stdout}\n${recList.stderr}`);
        assert.match(recList.stdout, /Estado: damaged/i);
        assert.match(recList.stdout, /Copias en .*backups: 1/i);

        const recSetAside = spawnSync('cmd.exe', ['/d', '/c', 'RECUPERAR_CHRONOS.cmd', '--set-aside', '--confirm'], {
          cwd: distB,
          env: envRecover,
          encoding: 'utf8',
          windowsHide: true,
        });
        assert.equal(recSetAside.status, 0, `RECUPERAR_CHRONOS.cmd --set-aside --confirm fallo: ${recSetAside.stdout}\n${recSetAside.stderr}`);
        assert.match(recSetAside.stdout, /Apartado:/);
        const damagedPreserved = fs
          .readdirSync(path.join(recoverProfile, 'data'))
          .filter((f) => f.startsWith('chronos.sqlite.damaged-'));
        assert.equal(damagedPreserved.length, 1, 'El archivo dañado debe apartarse intacto sin borrarse');

        // 6. Reopen profileB and confirm persistence, then close cleanly
        const port2 = await getFreePort();
        const env2 = makeStrippedEnv(port2, profileB);
        activeCmdChild = spawn('cmd.exe', ['/d', '/c', 'INICIAR_CHRONOS.cmd', '--no-browser'], {
          cwd: distB,
          env: env2,
          stdio: 'pipe',
          windowsHide: true,
        });
        const url2 = `http://127.0.0.1:${port2}`;
        await waitForServerHealth(url2, 25_000);
        const listRes2 = await fetch(`${url2}/api/projects`);
        assert.equal(listRes2.status, 200);
        const listData2 = (await listRes2.json()) as Array<{ project: { id: string; name: string } }>;
        assert.ok(listData2.some((row) => row.project.id === createdId && row.project.name === 'Proyecto ModB Persistencia'));

        const close2 = spawnSync('cmd.exe', ['/d', '/c', 'CERRAR_CHRONOS.cmd', '--no-pause'], {
          cwd: distB,
          env: env2,
          encoding: 'utf8',
          windowsHide: true,
        });
        assert.equal(close2.status, 0);
        assert.equal(await waitExit(activeCmdChild), 0);
        activeCmdChild = undefined;

        // 7. Move distribution to folder with spaces & Unicode characters, re-verify, boot & persist check
        const unicodeDistDir = path.join(tmpRoot, 'Distribución Chronos — Prueba ñ áéíóú');
        fs.renameSync(distB, unicodeDistDir);

        const verifyUnicode = spawnSync('cmd.exe', ['/d', '/c', 'VERIFICAR_CHRONOS.cmd', '--no-pause'], {
          cwd: unicodeDistDir,
          env: env2,
          encoding: 'utf8',
          windowsHide: true,
        });
        assert.equal(
          verifyUnicode.status,
          0,
          `VERIFICAR_CHRONOS.cmd fallo en ruta Unicode con espacios: ${verifyUnicode.stdout}\n${verifyUnicode.stderr}`,
        );

        const port3 = await getFreePort();
        const env3 = makeStrippedEnv(port3, profileB);
        activeCmdChild = spawn('cmd.exe', ['/d', '/c', 'INICIAR_CHRONOS.cmd', '--no-browser'], {
          cwd: unicodeDistDir,
          env: env3,
          stdio: 'pipe',
          windowsHide: true,
        });
        const url3 = `http://127.0.0.1:${port3}`;
        await waitForServerHealth(url3, 25_000);
        const listRes3 = await fetch(`${url3}/api/projects`);
        assert.equal(listRes3.status, 200);
        const listData3 = (await listRes3.json()) as Array<{ project: { id: string; name: string } }>;
        assert.ok(listData3.some((row) => row.project.id === createdId && row.project.name === 'Proyecto ModB Persistencia'));

        const close3 = spawnSync('cmd.exe', ['/d', '/c', 'CERRAR_CHRONOS.cmd', '--no-pause'], {
          cwd: unicodeDistDir,
          env: env3,
          encoding: 'utf8',
          windowsHide: true,
        });
        assert.equal(close3.status, 0);
        assert.equal(await waitExit(activeCmdChild), 0);
        activeCmdChild = undefined;
      } finally {
        if (activeCmdChild && activeCmdChild.exitCode === null) {
          try {
            execFileSync('taskkill', ['/PID', String(activeCmdChild.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
          } catch {
            activeCmdChild.kill('SIGKILL');
          }
        }
        fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 25, retryDelay: 120 });
      }
    },
  );
});
