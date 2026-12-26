import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createQuickGanttProject } from '../engine/demoData.js';
import { exportProjectCsv, exportProjectJson } from '../engine/exporters.js';
import { createMinuteProject } from '../engine/professional-conversion.js';
import { previewLeveling } from '../engine/professional-resources.js';
import { emptyMinuteTask } from '../engine/professional-types.js';
import { scheduleProject } from '../engine/scheduler.js';
import type { ChronosProject } from '../engine/types.js';
import { validateProjectPayload } from '../engine/validation.js';
import { exportProjectXlsx } from '../engine/xlsx.js';
import { createChronosApp } from '../server/app.js';
import { sessionHeaders } from './http-fixture.js';

test('Minutos · SQLite conserva el motor y comprueba la revisión de nivelación y sus reintentos', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chronos-minutes-'));
  const app = createChronosApp({ dbPath: path.join(root, 'test.sqlite'), backupDir: path.join(root, 'copies') });
  try {
    app.server.listen(0, '127.0.0.1');
    await once(app.server, 'listening');
    const url = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
    const headers = { 'Content-Type': 'application/json', ...await sessionHeaders(url) };
    const project = createMinuteProject('Plan sintético', '2026-03-02T08:00', 'UTC');
    const plan = project.professionalPlan!;
    plan.resources = [{ id: 'human', name: 'Persona', kind: 'person', calendarId: null, capacityPct: 100, availability: [], rate: null, unit: '' }];
    plan.tasks = ['a', 'b'].map((id) => ({ ...emptyMinuteTask(id, id, 480), assignments: [{ resourceId: 'human', amount: 100 }] }));
    const created = await fetch(url + '/api/projects', { method: 'POST', headers, body: JSON.stringify(project) });
    assert.equal(created.status, 201);
    const { project: first } = await created.json() as { project: ChronosProject };
    const route = url + '/api/projects/' + project.id;
    const write = (value: ChronosProject, operation: string) => fetch(route, {
      method: 'PUT', headers: { ...headers, 'X-Chronos-Operation': operation }, body: JSON.stringify(value),
    });
    const preview = previewLeveling(first.professionalPlan!);
    assert.ok(preview.changes.length);
    const stale = { ...first, professionalPlan: preview.plan };
    const intervening = await write({ ...first, name: 'Otra revisión' }, 'minutes-concurrent-change');
    assert.equal(intervening.status, 200);
    const { project: current } = await intervening.json() as { project: ChronosProject };
    assert.equal((await write(stale, 'minutes-stale-leveling')).status, 409);
    assert.deepEqual(app.db.getProject(project.id)?.professionalPlan, first.professionalPlan);
    const reviewed = { ...current, professionalPlan: previewLeveling(current.professionalPlan!).plan };
    assert.equal((await write(reviewed, 'minutes-leveling-reviewed')).status, 200);
    const replay = await write(reviewed, 'minutes-leveling-reviewed');
    assert.equal(replay.status, 200);
    assert.equal((await replay.json() as { replayed: boolean }).replayed, true);
    const saved = app.db.getProject(project.id)!;
    assert.equal(saved.revision, current.revision! + 1);
    assert.equal(validateProjectPayload(JSON.parse(exportProjectJson(saved))).ok, true);
    const legacy = createQuickGanttProject('Plan antiguo', '2026-03-02', []);
    const schedule = scheduleProject(legacy);
    assert.throws(() => exportProjectXlsx(saved, schedule), /JSON/);
    assert.throws(() => exportProjectCsv(saved, schedule), /JSON/);
    assert.equal((await write({ ...legacy, revision: saved.revision, lineage: saved.lineage }, 'minutes-legacy-overwrite')).status, 409);
    assert.deepEqual(app.db.getProject(project.id), saved);
  } finally {
    if (app.server.listening) await new Promise<void>((resolve) => app.server.close(() => resolve()));
    app.backups.stop();
    app.db.close();
    // root was created by mkdtemp in the isolated TEMP set by the test runner.
    fs.rmSync(root, { recursive: true, force: true });
  }
});
