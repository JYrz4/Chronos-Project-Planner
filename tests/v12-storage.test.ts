import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { after, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createChronosApp } from '../server/app.js';
import { ChronosDatabase } from '../server/db.js';
import { BackupManager } from '../server/backups.js';
import { migrateLegacyDatabaseIfNeeded, type ChronosStoragePaths } from '../server/storage.js';
import { createQuickGanttProject } from '../engine/demoData.js';
import type { ChronosProject } from '../engine/types.js';
import { sessionHeaders } from './http-fixture.js';

function fixture(name = 'Prueba sintética'): ChronosProject {
  return createQuickGanttProject(name, '2026-11-02', [
    { title: 'A', durationDays: 2, sequential: false },
    { title: 'B', durationDays: 2, sequential: false },
  ]);
}

const roots: string[] = [];
after(() => { for (const root of roots) fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

function isolated(label: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chronos-v12-' + label + '-'));
  roots.push(root);
  return {
    root, userDataDir: path.join(root, 'datos'), dbPath: path.join(root, 'sqlite', 'chronos.sqlite'),
    defaultBackupDir: path.join(root, 'backups'), runtimeFile: path.join(root, 'runtime', 'chronos.runtime.json'),
    isExplicitCustomDb: false,
  };
}

it('devuelve 409 para escrituras concurrentes, aísla un legado inválido y valida Host y Origin', async () => {
  const paths = isolated('api');
  const app = createChronosApp({ dbPath: paths.dbPath, backupDir: paths.defaultBackupDir });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const url = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  const headers = { 'Content-Type': 'application/json', ...await sessionHeaders(url) };
  const send = (method: string, route: string, payload: unknown) =>
    fetch(url + route, { headers, method, body: JSON.stringify(payload) });
  try {
    const response = await send('POST', '/api/projects', fixture());
    assert.equal(response.status, 201);
    const { project } = await response.json() as { project: ChronosProject };
    const left = structuredClone(project);
    const right = structuredClone(project);
    left.tasks[0]!.title = 'Pestaña A';
    right.tasks[1]!.title = 'Pestaña B';
    const route = '/api/projects/' + project.id;
    const writes = await Promise.all([send('PUT', route, left), send('PUT', route, right)]);
    assert.deepEqual(writes.map((write) => write.status).sort(), [200, 409]);
    const revision = app.db.getProject(project.id)!.revision!;
    assert.equal(revision, project.revision! + 1);
    const request = await fetch(url + '/api/projects', { headers: { Origin: 'http://localhost:81' } });
    assert.equal(request.status, 403);
    const cycle = fixture('EDT inválida');
    cycle.tasks[0]!.parentId = cycle.tasks[1]!.id;
    cycle.tasks[1]!.parentId = cycle.tasks[0]!.id;
    assert.equal((await send('POST', '/api/projects', cycle)).status, 400);
    assert.equal(app.db.getProject(cycle.id), null);
    app.db.insertProject(cycle);
    const healthy = await fetch(url + '/api/projects');
    assert.equal(healthy.status, 200);
    const list = await healthy.json() as { project: ChronosProject }[];
    assert.deepEqual(list.map(({ project }) => project.id), [project.id]);
    app.db.deleteProject(project.id);
    const recovered = app.db.restoreFromTrash(app.db.listTrash()[0]!.trashId)!;
    assert.ok(recovered.revision! > revision);
    assert.equal((await send('PUT', route, left)).status, 409);
  } finally {
    await new Promise<void>((resolve) => app.server.close(() => resolve()));
    app.db.close();
  }
});

it('restaura en un solo lote y revierte papelera cuando falla la segunda sentencia', () => {
  const paths = isolated('transactions');
  const db = new ChronosDatabase(paths.dbPath);
  const backups = new BackupManager(db, paths.defaultBackupDir);
  try {
    const keep = db.insertProject(fixture())!;
    const candidate = fixture('Parte válida');
    const result = backups.restorePackage({ schema: 'chronos-backup/v1', projects: [candidate, { id: 'sin-campos' }] });
    assert.equal(result.ok, false);
    assert.equal(db.getProject(candidate.id), null);
    const fault = new DatabaseSync(paths.dbPath);
    try {
      fault.exec(`CREATE TRIGGER test_fail_delete BEFORE DELETE ON projects
        BEGIN SELECT RAISE(ABORT, 'fallo de escritura inyectado'); END;`);
      assert.throws(() => db.deleteProject(keep.id), /fallo de escritura/);
      assert.ok(db.getProject(keep.id));
      assert.equal(db.listTrash().length, 0);
    } finally { fault.close(); }
  } finally { backups.stop(); db.close(); }
});

it('conserva ejemplos editados y retira solo copias autenticadas', () => {
  const paths = isolated('retention');
  const db = new ChronosDatabase(paths.dbPath);
  const backups = new BackupManager(db, paths.defaultBackupDir);
  try {
    const [demo] = db.loadDemos();
    assert.ok(demo);
    db.updateProject({ ...demo, name: 'Ejemplo con edición sintética' }, demo.revision!, demo.lineage);
    db.loadDemos();
    assert.equal(db.getProject(demo.id)?.name, 'Ejemplo con edición sintética');
    const update = backups.updateSettings({ retentionCount: 1 });
    assert.ok(update.ok);
    fs.mkdirSync(paths.defaultBackupDir, { recursive: true });
    const foreign = 'chronos-backup-externo-no-gestionado.json';
    fs.writeFileSync(path.join(paths.defaultBackupDir, foreign), JSON.stringify({ schema: 'chronos-backup/v1', projects: [] }));
    assert.equal(backups.createBackup('primera', true).created, true);
    assert.equal(backups.createBackup('segunda', true).created, true);
    assert.equal(backups.listBackups().filter((file) => file.managed).length, 1);
    assert.ok(fs.existsSync(path.join(paths.defaultBackupDir, foreign)));
    const missing = path.join(paths.root, 'unidad no disponible');
    fs.writeFileSync(missing, 'obstáculo sintético');
    db.setSetting('backup_settings', { ...backups.getSettings(), externalBackupDir: missing });
    const partial = backups.createBackup('parcial', true);
    assert.equal(partial.settings.destinations.local?.status, 'ok');
    assert.equal(partial.settings.destinations.external?.status, 'error');
    const neither = new BackupManager(db, missing);
    assert.equal(neither.createBackup('fallo', true).created, false);
    neither.stop();
    db.deleteProject(demo.id);
    const full = backups.buildFullBackupPackage();
    assert.equal(full.trash[0]?.project.id, demo.id);
    assert.deepEqual(Object.keys(full.settings).sort(), ['autoBackupEnabled', 'retention', 'retentionCount']);
  } finally { backups.stop(); db.close(); }
});

it('migra filas solo en WAL e interrumpe de forma recuperable antes de publicar', () => {
  const paths = isolated('migration');
  const repo = path.join(paths.root, 'legacy');
  const legacy = path.join(repo, 'data', 'chronos.sqlite');
  fs.mkdirSync(path.dirname(legacy), { recursive: true });
  const old = new DatabaseSync(legacy);
  try {
    old.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE projects (id TEXT PRIMARY KEY, status TEXT, name TEXT, updated_at TEXT, payload_json TEXT);
      CREATE TABLE deleted_backups (id TEXT PRIMARY KEY, project_id TEXT, deleted_at TEXT, payload_json TEXT);
      PRAGMA wal_checkpoint(TRUNCATE);`);
    const project = fixture();
    old.prepare('INSERT INTO projects VALUES (?, ?, ?, ?, ?)').run(project.id, project.status, project.name, project.updatedAt, JSON.stringify(project));
    const migration: ChronosStoragePaths = paths;
    assert.throws(() => migrateLegacyDatabaseIfNeeded(migration, repo, () => { throw new Error('interrupción'); }), /interrupción/);
    assert.equal(fs.existsSync(paths.dbPath), false);
    const migrated = migrateLegacyDatabaseIfNeeded(migration, repo, () => { old.exec('PRAGMA wal_checkpoint(TRUNCATE)'); });
    assert.equal(migrated.migrated, true);
    const target = new ChronosDatabase(paths.dbPath);
    try { assert.equal(target.getProject(project.id)?.name, project.name); }
    finally { target.close(); }
    assert.equal(migrateLegacyDatabaseIfNeeded(migration, repo).migrated, false);
    assert.equal(old.prepare('SELECT count(*) AS total FROM projects').get()?.total, 1);
  } finally { old.close(); }
});
