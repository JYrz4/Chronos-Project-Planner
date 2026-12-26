import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { captureEconomicBaseline } from '../engine/management-economics.js';
import { newManagement } from '../engine/management-types.js';
import { makeScenario } from '../engine/management-planning.js';
import { createMinuteProject } from '../engine/professional-conversion.js';
import { scheduleProfessional } from '../engine/professional-scheduler.js';
import { emptyMinuteTask } from '../engine/professional-types.js';
import type { ChronosProject } from '../engine/types.js';
import { createChronosApp } from '../server/app.js';
import { sessionHeaders } from './http-fixture.js';

test('Gestión · el servidor conserva el historial, revierte conflictos y reintenta una sola vez', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chronos-management-'));
  const app = createChronosApp({ dbPath: path.join(root, 'test.sqlite'), backupDir: path.join(root, 'copies') });
  try {
    app.server.listen(0, '127.0.0.1');
    await once(app.server, 'listening');
    const url = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
    const headers = { 'Content-Type': 'application/json', ...await sessionHeaders(url) };
    const shell = createMinuteProject('Plan sintético', '2026-03-02T08:00', 'UTC');
    const plan = shell.professionalPlan!;
    plan.tasks.push(emptyMinuteTask('a', 'Montaje', 240));
    const first = app.db.insertProject(shell)!;
    const route = url + '/api/projects/' + first.id;
    const put = (project: ChronosProject, operation: string) => fetch(route, {
      method: 'PUT', headers: { ...headers, 'X-Chronos-Operation': operation }, body: JSON.stringify(project),
    });
    const management = newManagement(plan.start + 120, 'EUR');
    management.budgets = [{ taskId: 'a', total: 7000, fixed: 3000, source: 'Estimado' }];
    const stamp = '2026-03-02T10:00:00.000Z';
    const baseline = captureEconomicBaseline(plan, management, scheduleProfessional(plan), 'econ', 'Base', stamp);
    management.baselines.push(baseline);
    management.activeBaselineId = baseline.id;
    const activation = await put({ ...first, modelVersion: 4, management }, 'gestiona-activacion');
    assert.equal(activation.status, 200);
    const { project: active } = await activation.json() as { project: ChronosProject };
    const next = structuredClone(active);
    next.management!.execution.push({ id: 'horas-a', taskId: 'a', at: management.statusAt, kind: 'work',
      minutes: 120, resourceId: null, replaces: null, recordedAt: stamp, source: 'Parte 1' });
    assert.equal((await put(next, 'gestiona-horas')).status, 200);
    const replay = await put(next, 'gestiona-horas');
    assert.equal(replay.status, 200);
    assert.equal((await replay.json() as { replayed: boolean }).replayed, true);
    assert.equal((await put(next, 'gestiona-conflicto')).status, 409);
    const current = app.db.getProject(first.id)!;
    assert.equal(current.revision, active.revision! + 1);
    assert.equal(current.management?.execution.length, 1);
    const orphan = structuredClone(current);
    orphan.professionalPlan!.tasks = [];
    const blocked = await put(orphan, 'gestiona-tarea-huerfana');
    assert.equal(blocked.status, 400);
    assert.match(await blocked.text(), /registros de gestión/);
    assert.deepEqual(app.db.getProject(first.id), current);
    const overwrite = structuredClone(current);
    overwrite.management!.baselines[0].entries[0].budget = 1;
    assert.equal((await put(overwrite, 'gestiona-reescritura')).status, 400);
    assert.equal((await put({ ...current, modelVersion: 3, management: undefined }, 'gestiona-retirada')).status, 400);
    assert.deepEqual(app.db.getProject(first.id), current);
    const scenario = app.db.insertProject(makeScenario(current, 'Escenario sintético'))!;
    const archive = await put({ ...current, status: 'archived' }, 'gestiona-archivado');
    assert.equal(archive.status, 200);
    assert.ok(app.db.deleteProject(current.id, 'user-delete'));
    assert.equal(app.db.getProject(current.id), null);
    assert.deepEqual(app.db.getProject(scenario.id)?.management?.scenario?.origin, scenario.management?.scenario?.origin);
  } finally {
    if (app.server.listening) await new Promise<void>((resolve) => app.server.close(() => resolve()));
    app.backups.stop();
    app.db.close();
    const relative = path.relative(os.tmpdir(), root);
    if (relative.startsWith('chronos-management-') && !path.isAbsolute(relative) && !relative.includes(path.sep)) fs.rmSync(root, { recursive: true, force: true });
  }
});
