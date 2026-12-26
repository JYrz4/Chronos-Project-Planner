import assert from 'node:assert/strict';
import { after as afterAll, before as beforeAll, describe, it } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type http from 'node:http';
import { createChronosApp } from '../server/app.js';
import { sessionHeaders } from './http-fixture.js';
import { scheduleProject } from '../engine/scheduler.js';
import type { ChronosProject } from '../engine/types.js';

describe('Node HTTP + SQLite API: empty initial DB, optional demos, and local security', () => {
  let server: http.Server;
  let dbClose: () => void;
  let baseUrl = '';
  let tmpDir = '';
  let dbFile = '';

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chronos-api-test-'));
    dbFile = path.join(tmpDir, 'chronos.sqlite');
    const app = createChronosApp({ dbPath: dbFile, backupDir: path.join(tmpDir, 'backups') });
    server = app.server;
    dbClose = () => app.db.close();
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    dbClose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('starts completely empty (0 demos), blocks unauthorized mutations, loads & safely removes optional demos', async () => {
    const session = await sessionHeaders(baseUrl);
    // 1. Fresh DB must have 0 projects
    const listRes = await fetch(`${baseUrl}/api/projects`);
    assert.equal(listRes.status, 200);
    const initialList = (await listRes.json()) as Array<{ project: { id: string } }>;
    assert.equal(initialList.length, 0);

    // 2. Reject missing session
    const noHeader = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'quick-gantt', name: 'Blocked', startDate: '2026-12-01', rows: [] }),
    });
    assert.equal(noHeader.status, 403);

    // 3. Reject external Origin
    const badOrigin = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...session,
        Origin: 'https://example.invalid',
      },
      body: JSON.stringify({ mode: 'quick-gantt', name: 'Blocked', startDate: '2026-12-01', rows: [] }),
    });
    assert.equal(badOrigin.status, 403);

    // 4. Create real user project in SQLite
    const createRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...session,
      },
      body: JSON.stringify({
        mode: 'quick-gantt',
        name: 'Proyecto Real de Clase',
        startDate: '2026-12-01',
        rows: [
          { title: 'Paso 1', durationDays: 2, sequential: false },
          { title: 'Paso 2', durationDays: 3, sequential: true },
        ],
      }),
    });
    assert.equal(createRes.status, 201);
    // v1.3 (A-49): responses carry the project only; the client computes the schedule.
    const created = (await createRes.json()) as { project: ChronosProject };
    assert.equal(scheduleProject(created.project).totalWorkingDays, 5);

    // 5. Load optional demos -> 1 real + 5 demos = 6
    const demoLoadRes = await fetch(`${baseUrl}/api/projects/load-demos`, {
      method: 'POST',
      headers: session,
    });
    assert.equal(demoLoadRes.status, 200);
    const afterLoad = (await demoLoadRes.json()) as Array<{ project: { id: string } }>;
    assert.equal(afterLoad.length, 6);

    // 6. Safely remove demos -> real project MUST remain untouched
    const removeRes = await fetch(`${baseUrl}/api/projects/remove-demos`, {
      method: 'POST',
      headers: session,
    });
    assert.equal(removeRes.status, 200);
    const removeData = (await removeRes.json()) as {
      removedIds: string[];
      projects: Array<{ project: { id: string; name: string } }>;
    };
    assert.equal(removeData.removedIds.length, 5);
    assert.equal(removeData.projects.length, 1);
    assert.equal(removeData.projects[0]!.project.id, created.project.id);
    assert.equal(removeData.projects[0]!.project.name, 'Proyecto Real de Clase');
  });
});
