import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createChronosApp } from '../server/app.js';
import { ChronosDatabase } from '../server/db.js';
import { BackupManager, selectRetained } from '../server/backups.js';
import { migrateLegacyDatabaseIfNeeded } from '../server/storage.js';
import { createQuickGanttProject } from '../engine/demoData.js';
import type { ChronosProject } from '../engine/types.js';
import { sessionHeaders } from './http-fixture.js';

function fixture(name = 'Proyecto sintético', id?: string): ChronosProject {
  const project = createQuickGanttProject(name, '2026-11-02', [{ title: 'A', durationDays: 2 }, { title: 'B', durationDays: 3 }]);
  if (id) project.id = id;
  return project;
}

/** A private folder under the sandboxed TEMP, removed at the end of each test. */
function scratch(label: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `chronos-v13-${label}-`));
  return { root, db: path.join(root, 'sqlite', 'chronos.sqlite'), backups: path.join(root, 'backups'),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) };
}

function clock(start = Date.parse('2026-11-02T08:00:00Z')) {
  let now = start;
  return { now: () => now, advance: (ms: number) => { now += ms; } };
}

async function serve(dbPath: string, backupDir: string) {
  const app = createChronosApp({ dbPath, backupDir });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const url = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  const headers = { 'Content-Type': 'application/json', ...await sessionHeaders(url) };
  const send = (method: string, route: string, payload?: unknown, extra: Record<string, string> = {}) =>
    fetch(url + route, { method, headers: { ...headers, ...extra }, body: payload === undefined ? undefined : JSON.stringify(payload) });
  const close = async () => { await new Promise<void>((resolve) => app.server.close(() => resolve())); app.backups.stop(); app.db.close(); };
  return { app, url, send, close };
}

it('A-01: importar un respaldo ajeno no cambia retención, copias automáticas ni copias locales', () => {
  const dir = scratch('a01');
  const time = clock();
  const db = new ChronosDatabase(dir.db);
  const backups = new BackupManager(db, dir.backups, '1.3.0', { now: time.now });
  try {
    db.insertProject(fixture());
    assert.ok(backups.updateSettings({ retentionCount: 10, autoBackupEnabled: true }).ok);
    for (let i = 0; i < 7; i++) { time.advance(60_000); assert.ok(backups.createBackup('auto', true).created); }
    const before = backups.listBackups().map((entry) => entry.filename).sort();
    assert.equal(before.length, 7);
    const foreign = { schema: 'chronos-backup/v2', version: '1.2.0', createdAt: new Date().toISOString(), reason: 'manual',
      projects: [fixture('Compañero', 'proj-companero')], trash: [], settings: { autoBackupEnabled: false, retentionCount: 1 } };
    const restored = backups.restorePackage(foreign);
    assert.ok(restored.ok);
    const settings = backups.getSettings();
    assert.equal(settings.retentionCount, 10);
    assert.equal(settings.autoBackupEnabled, true);
    assert.equal(settings.externalBackupDir, null);
    time.advance(60_000);
    backups.createBackup('auto', true);
    const after = backups.listBackups().map((entry) => entry.filename);
    for (const name of before) assert.ok(after.includes(name), `se conserva ${name}`);
    assert.ok(after.length >= 9, 'las 7 copias, la previa a la restauración y la nueva');
  } finally { backups.stop(); db.close(); dir.cleanup(); }
});

it('A-06: retención escalonada con reloj simulado; manual y previa a restaurar no se podan', () => {
  const policy = { recent: 10, hourly: 24, daily: 7, weekly: 4 };
  const entries = Array.from({ length: 3 * 24 * 12 }, (_, i) => ({ filename: `f${i}`, createdAt: new Date(Date.parse('2026-11-01T00:00:00') + i * 300_000).toISOString() }));
  const keep = selectRetained(entries, policy);
  assert.ok(keep.size <= 10 + 24 + 7 + 4);
  const hours = new Set([...keep].map((name) => entries.find((entry) => entry.filename === name)!.createdAt.slice(0, 13)));
  assert.ok(hours.size >= 24, 'una copia por hora durante las últimas 24 h');

  const dir = scratch('a06');
  const time = clock();
  const db = new ChronosDatabase(dir.db);
  const backups = new BackupManager(db, dir.backups, '1.3.0', { now: time.now });
  try {
    const project = db.insertProject(fixture())!;
    assert.ok(backups.createBackup('manual', true).created);
    assert.ok(backups.createBackup('pre-restore', true).created);
    let current = project;
    for (let minute = 0; minute < 26 * 60; minute += 5) {          // 26 simulated hours of editing
      time.advance(5 * 60_000);
      current = db.updateProject({ ...current, name: `Edición ${minute}` }, current.revision!, current.lineage)!;
      backups.markDirty();
      backups.createBackup('auto');
    }
    const list = backups.listBackups();
    assert.equal(list.filter((entry) => entry.kind === 'manual').length, 1);
    assert.equal(list.filter((entry) => entry.kind === 'pre-restore').length, 1);
    const auto = list.filter((entry) => entry.kind === 'auto');
    assert.ok(auto.length <= 45);
    const oldest = auto.reduce((min, entry) => entry.createdAt < min ? entry.createdAt : min, auto[0]!.createdAt);
    // The newest copy of each of the last 24 hours is kept (GFS), so the history spans more than 22 h.
    assert.ok(Date.parse(list[0]!.createdAt) - Date.parse(oldest) >= 22 * 3_600_000, 'el historial cubre al menos 22 h');
    assert.ok(new Set(auto.map((entry) => entry.createdAt.slice(0, 13))).size >= 24, '24 franjas horarias distintas');
    const shrink = backups.updateSettings({ retention: { hourly: 2 } });
    assert.equal(shrink.ok, false);
    assert.ok(!shrink.ok && shrink.wouldRemove! > 0);
    assert.equal(backups.listBackups().length, list.length, 'sin confirmación no se borra nada');
    const confirmed = backups.updateSettings({ retention: { hourly: 2 }, confirmPrune: true });
    assert.ok(confirmed.ok && confirmed.pruned > 0);
    assert.equal(backups.listBackups().filter((entry) => entry.kind !== 'auto').length, 2);
  } finally { backups.stop(); db.close(); dir.cleanup(); }
});

it('A-04 y A-05: una fila dañada no bloquea copias ni restauración, y se aparta sin perder su texto', () => {
  const dir = scratch('a04');
  const db = new ChronosDatabase(dir.db);
  const backups = new BackupManager(db, dir.backups);
  const fresh = scratch('a04b');
  try {
    const healthy = db.insertProject(fixture('Sano'))!;
    db.insertProject(fixture('Dañado', 'proj-danado'));
    const trashed = db.insertProject(fixture('En papelera', 'proj-papelera'))!;
    db.deleteProject(trashed.id);
    const raw = new DatabaseSync(dir.db);
    raw.prepare('UPDATE projects SET payload_json = substr(payload_json, 1, 40) WHERE id = ?').run('proj-danado');
    raw.prepare('UPDATE deleted_backups SET payload_json = substr(payload_json, 1, 30)').run();
    raw.close();

    const created = backups.createBackup('manual', true);
    assert.ok(created.created);
    assert.equal(created.settings.destinations.local?.verification, 'partial');
    assert.ok(created.settings.lastBackupWarning);
    const pkg = backups.buildFullBackupPackage();
    assert.deepEqual(pkg.projects.map((project) => project.id), [healthy.id]);
    assert.equal(pkg.quarantine.length, 2);
    assert.equal(pkg.complete, false);
    assert.ok(pkg.quarantine.every((entry) => entry.payloadText.length >= 30), 'texto original conservado');

    const target = new ChronosDatabase(fresh.db);
    const restorer = new BackupManager(target, fresh.backups);
    try {
      const result = restorer.restorePackage(JSON.parse(JSON.stringify(pkg)));
      assert.ok(result.ok);
      assert.equal(target.getProject(healthy.id)?.name, 'Sano');
      assert.equal(target.listQuarantine().length, 2);
    } finally { restorer.stop(); target.close(); }

    assert.ok(db.deleteProject('proj-danado'), 'el borrado de una fila ilegible no falla');
    assert.equal(db.getProjectState('proj-danado'), null);
    const damagedTrash = db.inspect().damaged.find((row) => row.table === 'deleted_backups')!;
    const moved = db.quarantineRow('deleted_backups', damagedTrash.id);
    assert.ok(moved.ok);
    assert.equal(db.inspect().damaged.length, 0);
    assert.equal(db.listQuarantine().length, 2);
    assert.equal(db.quarantineRow('projects', healthy.id).ok, false, 'una fila sana no se aparta');
  } finally { backups.stop(); db.close(); dir.cleanup(); fresh.cleanup(); }
});

it('A-05: restauración con proyectos no conformes: rechazo con informe, o parcial confirmada', () => {
  const dir = scratch('a05');
  const db = new ChronosDatabase(dir.db);
  const backups = new BackupManager(db, dir.backups);
  try {
    const cycle = fixture('Con ciclo', 'proj-ciclo');
    cycle.dependencies.push({ id: 'vuelta', predecessorId: cycle.tasks[1]!.id, successorId: cycle.tasks[0]!.id, type: 'FS', lagDays: 0 });
    const phase = fixture('Fase inexistente', 'proj-fase');
    phase.tasks[0]!.phaseId = 'no-existe';
    const good = fixture('Válido', 'proj-valido');
    const pkg = { schema: 'chronos-backup/v1', projects: [good, cycle, phase] };
    const preview = backups.previewPackage(pkg);
    assert.ok(preview.ok && preview.report.invalidProjects.length === 2 && preview.report.projects.length === 1);
    const refused = backups.restorePackage(pkg);
    assert.ok(!refused.ok && refused.needsConfirmation);
    assert.equal(db.getProjectState(good.id), null, 'nada se escribe sin confirmar');
    const partial = backups.restorePackage(pkg, { partial: true });
    assert.ok(partial.ok);
    assert.equal(partial.restoredCount, 1);
    assert.equal(partial.quarantined, 2);
    assert.equal(db.listQuarantine().length, 2);
  } finally { backups.stop(); db.close(); dir.cleanup(); }
});

it('A-22 y A-23: restaurar dos veces la misma copia no duplica proyectos ni papelera', () => {
  const dir = scratch('a22');
  const db = new ChronosDatabase(dir.db);
  const backups = new BackupManager(db, dir.backups);
  try {
    db.loadDemos();
    const gone = db.insertProject(fixture('Borrado'))!;
    db.deleteProject(gone.id);
    const pkg = JSON.parse(JSON.stringify(backups.buildFullBackupPackage()));
    const projects = db.listProjects().length;
    for (let round = 0; round < 3; round++) {
      const result = backups.restorePackage(pkg);
      assert.ok(result.ok);
      assert.equal(result.restoredCount, 0);
    }
    assert.equal(db.listProjects().length, projects);
    assert.equal(db.listTrash().length, 1);
    const edited = db.listProjects()[0]!;
    db.updateProject({ ...edited, name: 'Versión local distinta' }, edited.revision!, edited.lineage);
    const first = backups.restorePackage(pkg);
    assert.ok(first.ok && first.restoredCount === 1 && first.conflicts === 1);
    const second = backups.restorePackage(pkg);
    assert.ok(second.ok && second.restoredCount === 0, 'la bifurcación restaurada tampoco se duplica');
    const skip = backups.restorePackage(pkg, { conflict: 'skip' });
    assert.ok(skip.ok && skip.restoredCount === 0);
  } finally { backups.stop(); db.close(); dir.cleanup(); }
});

it('A-21 (S10) y A-25: una pestaña anterior a la restauración recibe 409; una respuesta perdida se reconcilia', async () => {
  const first = scratch('s10a');
  const second = scratch('s10b');
  const a = await serve(first.db, first.backups);
  let b: Awaited<ReturnType<typeof serve>> | null = null;
  try {
    const created = await (await a.send('POST', '/api/projects', fixture('Base'))).json() as { project: ChronosProject };
    const pkg = JSON.parse(JSON.stringify(a.app.backups.buildFullBackupPackage()));
    const edit = { ...created.project, name: 'Edición tras la copia' };
    const edited = await (await a.send('PUT', `/api/projects/${created.project.id}`, edit)).json() as { project: ChronosProject };
    const staleTab = { ...edited.project, name: 'PESTAÑA OBSOLETA' };
    await a.close();
    b = await serve(second.db, second.backups);                       // the base is rebuilt from the copy
    assert.equal((await b.send('POST', '/api/projects/import', pkg)).status, 201);
    const restored = b.app.db.getProject(created.project.id)!;
    assert.equal(restored.revision, staleTab.revision, 'mismo número de revisión (caso ABA)');
    const stale = await b.send('PUT', `/api/projects/${created.project.id}`, staleTab);
    assert.equal(stale.status, 409);
    assert.equal(b.app.db.getProject(created.project.id)!.name, 'Base');

    const op = { 'X-Chronos-Operation': 'op-sintetica-12345678' };
    const put = { ...restored, name: 'Guardado con respuesta perdida' };
    assert.equal((await b.send('PUT', `/api/projects/${restored.id}`, put, op)).status, 200);
    const retry = await b.send('PUT', `/api/projects/${restored.id}`, put, op);
    assert.equal(retry.status, 200);
    assert.equal((await retry.json() as { replayed?: boolean }).replayed, true);
    const other = await b.send('PUT', `/api/projects/${restored.id}`, put, { 'X-Chronos-Operation': 'op-ajena-123456789' });
    assert.equal(other.status, 409, 'otra operación sí es un conflicto');
  } finally {
    if (b) await b.close();
    first.cleanup(); second.cleanup();
  }
});

it('A-16, A-17 y A-37: escrituras que dejarían el proyecto inválido se rechazan sin escribir', async () => {
  const dir = scratch('a16');
  const s = await serve(dir.db, dir.backups);
  try {
    const { project } = await (await s.send('POST', '/api/projects', fixture())).json() as { project: ChronosProject };
    const far = structuredClone(project);
    far.tasks[0]!.constraintStartDate = '4026-11-02';
    far.resources = Array.from({ length: 10 }, (_, i) => ({ id: `r${i}`, name: `R${i}`, role: '', kind: 'human' as const,
      dailyCapacityHours: 8, unavailableDates: [], userHourlyCost: null, colorTag: '#000' }));
    assert.equal((await s.send('PUT', `/api/projects/${project.id}`, far)).status, 400);
    assert.equal(s.app.db.getProject(project.id)!.revision, project.revision);
    assert.equal((await fetch(s.url + '/api/projects')).status, 200);
    const baselines = s.app.db.getProject(project.id)!.baselines.length;
    const name = await s.send('POST', `/api/projects/${project.id}/baselines`, { name: 'n'.repeat(201) });
    assert.equal(name.status, 400);
    assert.equal(s.app.db.getProject(project.id)!.baselines.length, baselines);
    const baseline = await s.send('POST', `/api/projects/${project.id}/baselines`, { name: 'Línea base válida' });
    assert.equal(baseline.status, 201);
    const big = fixture('Grande', 'proj-grande');
    big.tasks = Array.from({ length: 1000 }, (_, i) => ({ ...big.tasks[0]!, id: `t${i}`, code: `T${i}`, notes: 'x'.repeat(9000) }));
    big.dependencies = [];
    const tooBig = await s.send('POST', '/api/projects/import', big);
    assert.ok([400, 413].includes(tooBig.status));
    assert.match(JSON.stringify(await tooBig.json()), /8 MiB|supera/);
    assert.equal(s.app.db.getProjectState(big.id), null);
    const fits = fixture('Cabe', 'proj-cabe');
    fits.tasks = Array.from({ length: 400 }, (_, i) => ({ ...fits.tasks[0]!, id: `t${i}`, code: `T${i}`, notes: 'x'.repeat(9000) }));
    fits.dependencies = [];
    const imported = await s.send('POST', '/api/projects/import', fits);
    assert.equal(imported.status, 201);
    const saved = (await imported.json() as { project: ChronosProject }).project;
    assert.equal((await s.send('PUT', `/api/projects/${saved.id}`, saved)).status, 200, 'todo proyecto importado se puede guardar');
  } finally { await s.close(); dir.cleanup(); }
});

it('A-40: la descarga se divide en partes restaurables cuando supera el límite', () => {
  const dir = scratch('a40');
  const fresh = scratch('a40b');
  const db = new ChronosDatabase(dir.db);
  const backups = new BackupManager(db, dir.backups);
  const target = new ChronosDatabase(fresh.db);
  const restorer = new BackupManager(target, fresh.backups);
  try {
    for (let i = 0; i < 6; i++) {
      const project = fixture(`P${i}`, `proj-${i}`);
      project.tasks[0]!.notes = 'z'.repeat(9_000);
      db.insertProject(project);
    }
    const { parts, omitted } = backups.buildDownloadParts(40_000);
    assert.equal(omitted, 0);
    assert.ok(parts.length > 1);
    for (const part of parts) {
      assert.ok(Buffer.byteLength(part) <= 40_000);
      assert.ok(restorer.restorePackage(JSON.parse(part)).ok);
    }
    assert.equal(target.listProjects().length, 6);
    assert.equal(backups.buildDownloadParts().parts.length, 1);
  } finally { restorer.stop(); target.close(); backups.stop(); db.close(); dir.cleanup(); fresh.cleanup(); }
});

it('B-02 y A-41: no se republica v1.0 si falta la base migrada; la base dañada se diagnostica y se aparta', () => {
  const dir = scratch('b02');
  try {
    const repo = path.join(dir.root, 'repo');
    fs.mkdirSync(path.join(repo, 'data'), { recursive: true });
    const legacy = new DatabaseSync(path.join(repo, 'data', 'chronos.sqlite'));
    legacy.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY, status TEXT, name TEXT, updated_at TEXT, payload_json TEXT);
      CREATE TABLE deleted_backups (id TEXT PRIMARY KEY, project_id TEXT, deleted_at TEXT, payload_json TEXT);`);
    legacy.close();
    const paths = { userDataDir: dir.root, dbPath: dir.db, defaultBackupDir: dir.backups,
      runtimeFile: path.join(dir.root, 'runtime.json'), isExplicitCustomDb: false };
    assert.equal(migrateLegacyDatabaseIfNeeded(paths, repo).migrated, true);
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(dir.db + suffix, { force: true });
    const again = migrateLegacyDatabaseIfNeeded(paths, repo);
    assert.equal(again.migrated, false);
    assert.equal(again.blocked, true);
    assert.ok(again.notice && /no se vuelven a publicar/i.test(again.notice));
    assert.equal(fs.existsSync(dir.db), false);

    fs.writeFileSync(dir.db, 'esto no es una base SQLite '.repeat(200));
    assert.throws(() => new ChronosDatabase(dir.db), /not a database|file is not/i);
    const env = { ...process.env, CHRONOS_DATA_DIR: dir.root, CHRONOS_DB_PATH: dir.db, CHRONOS_BACKUP_DIR: dir.backups,
      CHRONOS_RUNTIME_FILE: path.join(dir.root, 'runtime', 'chronos.runtime.json') };
    const script = path.resolve(process.cwd(), 'scripts', 'recover-chronos.mjs');
    const list = spawnSync(process.execPath, [script, '--list'], { env, encoding: 'utf8', shell: false });
    assert.equal(list.status, 0, list.stderr);
    assert.match(list.stdout, /Estado: damaged/);
    const refused = spawnSync(process.execPath, [script, '--set-aside'], { env, encoding: 'utf8', shell: false });
    assert.equal(refused.status, 1);
    const aside = spawnSync(process.execPath, [script, '--set-aside', '--confirm'], { env, encoding: 'utf8', shell: false });
    assert.equal(aside.status, 0, aside.stderr);
    const kept = fs.readdirSync(path.dirname(dir.db)).filter((name) => name.includes('.damaged-'));
    assert.equal(kept.length, 1, 'el archivo dañado se conserva apartado');
    const reopened = new ChronosDatabase(dir.db);
    assert.equal(reopened.listProjects().length, 0);
    reopened.close();
  } finally { dir.cleanup(); }
});
