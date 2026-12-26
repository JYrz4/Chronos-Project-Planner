#!/usr/bin/env node
// Runs the unit suite inside an exclusive sandbox. Every writable path (CHRONOS_*, TEMP, TMP, TMPDIR and the
// compiled test output) is placed under CHRONOS_TEST_SANDBOX and verified with normalised absolute paths before
// any test starts. Child processes are spawned without a shell, so no quoting can redirect a path.
//   CHRONOS_TEST_SANDBOX=<absolute folder> node scripts/run-tests.mjs [test-name-pattern]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fail = (message) => { console.error(`[run-tests] ${message}`); process.exit(2); };
const sandboxRaw = process.env.CHRONOS_TEST_SANDBOX?.trim();
if (!sandboxRaw) fail('Defina CHRONOS_TEST_SANDBOX con una carpeta absoluta exclusiva para las pruebas.');
if (!path.isAbsolute(sandboxRaw)) fail(`CHRONOS_TEST_SANDBOX debe ser absoluta: ${sandboxRaw}`);
const sandbox = path.resolve(sandboxRaw);
if (sandbox === path.parse(sandbox).root) fail('El sandbox no puede ser la raíz de una unidad.');
const norm = (value) => {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};
export function inside(root, target) {
  const relative = path.relative(norm(root), norm(target));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}
if (inside(sandbox, repo) || inside(repo, sandbox)) fail('El sandbox debe estar fuera del repositorio y no contenerlo.');

fs.mkdirSync(sandbox, { recursive: true });
const real = fs.realpathSync.native(sandbox);
if (norm(real) !== norm(sandbox)) fail(`El sandbox no puede ser un enlace o redirección: ${sandbox} -> ${real}`);
const run = fs.mkdtempSync(path.join(sandbox, `run-${new Date().toISOString().replace(/[:.]/g, '-')}-`));
const tmp = path.join(run, 'tmp');
fs.mkdirSync(tmp);
const out = path.join(run, 'dist-test');
const env = {
  ...process.env,
  TEMP: tmp, TMP: tmp, TMPDIR: tmp,
  CHRONOS_DATA_DIR: path.join(run, 'data'),
  CHRONOS_DB_PATH: path.join(run, 'data', 'chronos.sqlite'),
  CHRONOS_BACKUP_DIR: path.join(run, 'backups'),
  CHRONOS_RUNTIME_FILE: path.join(run, 'runtime', 'chronos.runtime.json'),
  NODE_COMPILE_CACHE: path.join(run, 'node-compile-cache'),
  npm_config_cache: path.join(run, 'npm-cache'),
  CHRONOS_TEST_SANDBOX: sandbox,
  CHRONOS_TEST_RUN: run,
};
const guarded = ['TEMP', 'TMP', 'TMPDIR', 'CHRONOS_DATA_DIR', 'CHRONOS_DB_PATH', 'CHRONOS_BACKUP_DIR', 'CHRONOS_RUNTIME_FILE', 'NODE_COMPILE_CACHE', 'npm_config_cache'];
for (const key of guarded) {
  if (!path.isAbsolute(env[key]) || !inside(run, env[key])) fail(`${key} fuera del sandbox: ${env[key]}`);
}
if (!inside(run, out)) fail(`Salida de compilación fuera del sandbox: ${out}`);

// The paths a child process really sees, not only what this process set.
const probe = spawnSync(process.execPath, ['-e',
  "const os=require('os');process.stdout.write(JSON.stringify({tmp:os.tmpdir(),env:Object.fromEntries(" +
  JSON.stringify(guarded) + ".map(k=>[k,process.env[k]]))}))"], { env, encoding: 'utf8', shell: false });
if (probe.status !== 0) fail(`La sonda de rutas falló: ${probe.stderr}`);
const seen = JSON.parse(probe.stdout);
if (!inside(run, seen.tmp)) fail(`os.tmpdir() del proceso hijo fuera del sandbox: ${seen.tmp}`);
for (const key of guarded) if (!seen.env[key] || !inside(run, seen.env[key])) fail(`${key} efectivo fuera del sandbox: ${seen.env[key]}`);
console.log(`[run-tests] sandbox verificado: ${run}`);

const step = (label, args) => {
  const result = spawnSync(process.execPath, args, { cwd: repo, env, stdio: 'inherit', shell: false });
  if (result.status !== 0) { console.error(`[run-tests] ${label} terminó con código ${result.status}`); process.exit(result.status ?? 1); }
};
step('tsc', [path.join(repo, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.test.json', '--outDir', out]);
const tests = fs.readdirSync(path.join(out, 'tests')).filter((file) => file.endsWith('.test.js')).sort()
  .map((file) => path.join(out, 'tests', file));
const pattern = process.argv[2];
step('node --test', ['--import', pathToFileURL(path.join(repo, 'scripts', 'test-resolve.mjs')).href, '--test', '--test-concurrency=1', '--test-timeout=180000', ...(pattern ? ['--test-name-pattern', pattern] : []), ...tests]);

// Tests must clean their own folders: anything left in tmp is reported (and kept for inspection).
const leftovers = fs.readdirSync(tmp);
if (leftovers.length) {
  console.error(`[run-tests] restos en ${tmp}: ${leftovers.join(', ')}`);
  process.exit(3);
}
console.log('[run-tests] sin restos temporales.');
