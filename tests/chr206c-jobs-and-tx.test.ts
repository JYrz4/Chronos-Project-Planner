// CHR-206-C (C4): background global leveling jobs (progress, cancel, stale discard),
// synchronous proposal, atomic coordinated transactions across projects + pools + shared
// resources (server-side independent verification, 409 STALE_*, idempotency, atomic undo),
// pool analytics endpoint, and chronos-portfolio/v1 package integrity with pools/links.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createMinuteProject } from '../engine/professional-conversion.js';
import {
  emptyMinuteTask,
  type MinuteCalendar,
  type MinuteResource,
  type MinuteTask,
} from '../engine/professional-types.js';
import type { ChronosProject } from '../engine/types.js';
import { validateProjectPayload } from '../engine/validation.js';
import { createChronosApp } from '../server/app.js';

const START = Date.UTC(2026, 0, 5, 8, 0, 0) / 60_000; // Mon 2026-01-05 08:00 UTC

function cal8(id = 'cal8'): MinuteCalendar {
  return {
    id,
    name: 'Jornada 8h',
    week: [
      [],
      [{ start: 480, end: 960 }],
      [{ start: 480, end: 960 }],
      [{ start: 480, end: 960 }],
      [{ start: 480, end: 960 }],
      [{ start: 480, end: 960 }],
      [],
    ],
    exceptions: [],
  };
}

function makeProject(id: string, name: string, resId: string, resName: string, taskId: string, taskTitle: string, duration = 480, priority = 50): ChronosProject {
  const base = createMinuteProject(name, '2026-01-05T08:00', 'UTC');
  const res: MinuteResource = {
    id: resId,
    name: resName,
    kind: 'person',
    calendarId: null,
    capacityPct: 100,
    rate: 50,
    unit: '',
    availability: [],
  };
  const task: MinuteTask = {
    ...emptyMinuteTask(taskId, taskTitle, duration),
    priority,
    assignments: [{ resourceId: resId, amount: 100 }],
  };
  const candidate: ChronosProject = {
    ...base,
    id,
    modelVersion: 3,
    professionalPlan: {
      ...base.professionalPlan!,
      engine: 'working-minutes/v1',
      start: START,
      calendarId: 'cal8',
      calendars: [cal8('cal8')],
      resources: [res],
      tasks: [task],
      dependencies: [],
    },
  };
  const checked = validateProjectPayload(candidate);
  assert.ok(checked.ok, checked.ok ? '' : checked.errors.join(' '));
  return checked.project;
}

async function startTempServer(name: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `chr206c-c4-${name}-`));
  const app = createChronosApp({
    dbPath: path.join(dir, 'chronos.sqlite'),
    backupDir: null,
  });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const addr = app.server.address();
  const baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  const sessRes = await fetch(`${baseUrl}/api/session`);
  const sessBody = (await sessRes.json()) as { token: string };
  const token = sessBody.token;
  const close = async () => {
    app.server.closeAllConnections?.();
    await new Promise<void>((resolve) => app.server.close(() => resolve()));
    await app.levelingJobs.dispose();
    app.db.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  };
  return { app, db: app.db, baseUrl, token, close, dir };
}

async function jsonReq(baseUrl: string, pathname: string, init: RequestInit = {}, token?: string) {
  const headers: Record<string, string> = {
    Origin: baseUrl,
    ...(token ? { 'x-chronos-session': token } : {}),
    ...(init.body ? { 'Content-Type': 'application/json' } : {}),
    ...((init.headers as Record<string, string>) ?? {}),
  };
  const res = await fetch(`${baseUrl}${pathname}`, { ...init, headers });
  const body = await res.json();
  return { status: res.status, ok: res.ok, body };
}

async function seedTwoContendingProjects(baseUrl: string, db: ReturnType<typeof createChronosApp>['db'], token: string) {
  const p1 = db.insertProject(makeProject('p1', 'Proyecto Alpha', 'r-a', 'Ana', 't1', 'Diseño Alpha', 480, 90))!;
  const p2 = db.insertProject(makeProject('p2', 'Proyecto Beta', 'r-b', 'Ana', 't2', 'Diseño Beta', 480, 20))!;

  const pfRes = await jsonReq(baseUrl, '/api/portfolio/portfolios', {
    method: 'POST',
    body: JSON.stringify({ name: 'Cartera Central', currency: 'EUR', priority: 100 }),
  }, token);
  assert.equal(pfRes.status, 201);
  const pfId = pfRes.body.portfolio.id as string;

  await jsonReq(baseUrl, '/api/portfolio/memberships', {
    method: 'PUT',
    body: JSON.stringify({ projectId: p1.id, portfolioId: pfId, organizationalPriority: 900, levelingPriority: 900 }),
  }, token);
  await jsonReq(baseUrl, '/api/portfolio/memberships', {
    method: 'PUT',
    body: JSON.stringify({ projectId: p2.id, portfolioId: pfId, organizationalPriority: 200, levelingPriority: 200 }),
  }, token);

  const poolRes = await jsonReq(baseUrl, '/api/portfolio/pools', {
    method: 'POST',
    body: JSON.stringify({
      portfolioId: pfId,
      name: 'Pool Ingeniería',
      timeZone: 'UTC',
      calendarId: 'cal8',
      calendars: [cal8('cal8')],
    }),
  }, token);
  assert.equal(poolRes.status, 201);
  const pool = poolRes.body.pool;

  const grpRes = await jsonReq(baseUrl, '/api/portfolio/pool-groups', {
    method: 'POST',
    body: JSON.stringify({ poolId: pool.id, name: 'Arquitectura' }),
  }, token);
  assert.equal(grpRes.status, 201);
  const group = grpRes.body.group;

  const srRes = await jsonReq(baseUrl, '/api/portfolio/shared-resources', {
    method: 'POST',
    body: JSON.stringify({
      poolId: pool.id,
      groupId: group.id,
      name: 'Ana Arquitecta',
      kind: 'person',
      capacityPct: 100,
      rate: 60,
      currency: 'EUR',
      status: 'active',
    }),
  }, token);
  assert.equal(srRes.status, 201);
  const shared = srRes.body.resource;

  const link1 = await jsonReq(baseUrl, '/api/portfolio/resource-links', {
    method: 'POST',
    body: JSON.stringify({ projectId: p1.id, localResourceId: 'r-a', poolId: pool.id, sharedResourceId: shared.id }),
  }, token);
  assert.equal(link1.status, 201);
  const link2 = await jsonReq(baseUrl, '/api/portfolio/resource-links', {
    method: 'POST',
    body: JSON.stringify({ projectId: p2.id, localResourceId: 'r-b', poolId: pool.id, sharedResourceId: shared.id }),
  }, token);
  assert.equal(link2.status, 201);

  return { p1, p2, pfId, pool, group, shared };
}

describe('CHR-206-C (C4): jobs en segundo plano, transacciones atómicas y analítica global', () => {
  it('analítica global detecta sobreasignación compartida y el job en worker genera propuesta verificada', async () => {
    const srv = await startTempServer('job-ok');
    try {
      const { p1, p2, pool, shared } = await seedTwoContendingProjects(srv.baseUrl, srv.db, srv.token);

      // 1. Read-only global capacity analytics sees 200% / 100% overload
      const analyticsRes = await jsonReq(srv.baseUrl, `/api/portfolio/pool-analytics?poolIds=${encodeURIComponent(pool.id)}&scale=day`);
      assert.equal(analyticsRes.status, 200);
      assert.ok(analyticsRes.body.analytics.totals.excessUnitMinutes > 0);
      const srStats = analyticsRes.body.analytics.resources.find((r: { resourceId: string }) => r.resourceId === shared.id);
      assert.ok(srStats);
      assert.ok(srStats.conflicts.length >= 1);

      // 2. Async background job completes with verified feasible proposal
      const startRes = await jsonReq(srv.baseUrl, '/api/portfolio/leveling/jobs', {
        method: 'POST',
        body: JSON.stringify({
          projectIds: [p1.id, p2.id],
          policy: { evaluateAlternatives: false, allowSplits: false, maxRounds: 4 },
        }),
      }, srv.token);
      assert.equal(startRes.status, 202, JSON.stringify(startRes.body));
      const jobId = startRes.body.job.id as string;
      assert.ok(jobId.startsWith('glv-'));

      await srv.app.levelingJobs.wait(jobId);
      const pollRes = await jsonReq(srv.baseUrl, `/api/portfolio/leveling/jobs/${encodeURIComponent(jobId)}`);
      assert.equal(pollRes.status, 200);
      assert.equal(pollRes.body.job.status, 'completed', `job error: ${pollRes.body.job.error}`);
      assert.equal(pollRes.body.job.stale, false);
      assert.ok(pollRes.body.job.result !== null);
      assert.equal(pollRes.body.job.result.status, 'verified-feasible');
      assert.equal(pollRes.body.job.result.after.sharedExcessUnitMinutes, 0);

      // 3. Apply atomically with server-side global verification + idempotency + undo
      const result = pollRes.body.job.result;
      const revs = pollRes.body.revisions;
      const txPayload = {
        operationId: `chr206c-op-${jobId.slice(4, 16)}`,
        expectedStructureRevision: revs.structureRevision,
        expectedExternalLinksRevision: revs.externalLinksRevision,
        expectedPoolsRevision: revs.poolsRevision,
        expectedResourceLinksRevision: revs.resourceLinksRevision,
        validateGlobal: true,
        requireZeroSharedExcess: true,
        recordUndo: true,
        label: 'Nivelación compartida C4',
        updates: result.proposedUpdates.map((u: { projectId: string; expectedRevision: number; expectedLineage: string; project: unknown }) => ({
          projectId: u.projectId,
          expectedRevision: u.expectedRevision,
          expectedLineage: u.expectedLineage,
          project: u.project,
        })),
      };
      const applyRes = await jsonReq(srv.baseUrl, '/api/portfolio/coordinated-transaction', {
        method: 'POST',
        body: JSON.stringify(txPayload),
      }, srv.token);
      assert.equal(applyRes.status, 200, JSON.stringify(applyRes.body));
      assert.equal(applyRes.body.verification.verifiedByServer, true);
      assert.equal(applyRes.body.verification.sharedExcessUnitMinutes, 0);

      // Idempotent replay returns exact same result
      const replayRes = await jsonReq(srv.baseUrl, '/api/portfolio/coordinated-transaction', {
        method: 'POST',
        body: JSON.stringify(txPayload),
      }, srv.token);
      assert.equal(replayRes.status, 200);
      assert.equal(replayRes.body.replayed, true);

      // After applying, global overload is zero
      const afterAnalytics = await jsonReq(srv.baseUrl, `/api/portfolio/pool-analytics?poolIds=${encodeURIComponent(pool.id)}`);
      assert.equal(afterAnalytics.body.analytics.totals.excessUnitMinutes, 0);

      // Atomic undo restores original overlapping dates
      const undoRes = await jsonReq(srv.baseUrl, '/api/portfolio/coordinated-undo', { method: 'POST' }, srv.token);
      assert.equal(undoRes.status, 200);
      assert.equal(undoRes.body.ok, true);
      const restoredAnalytics = await jsonReq(srv.baseUrl, `/api/portfolio/pool-analytics?poolIds=${encodeURIComponent(pool.id)}`);
      assert.ok(restoredAnalytics.body.analytics.totals.excessUnitMinutes > 0);
    } finally {
      await srv.close();
    }
  });

  it('descarta resultados stale al cambiar pools/enlaces y soporta cancelación cooperativa', async () => {
    const srv = await startTempServer('stale-cancel');
    try {
      const { p1, p2, pool } = await seedTwoContendingProjects(srv.baseUrl, srv.db, srv.token);

      const startRes = await jsonReq(srv.baseUrl, '/api/portfolio/leveling/jobs', {
        method: 'POST',
        body: JSON.stringify({
          projectIds: [p1.id, p2.id],
          policy: { evaluateAlternatives: false, allowSplits: false },
        }),
      }, srv.token);
      assert.equal(startRes.status, 202, JSON.stringify(startRes.body));
      const jobId = startRes.body.job.id as string;
      await srv.app.levelingJobs.wait(jobId);

      // Mutate pool metadata -> revisions advance -> completed job must be reported stale with result=null
      const updPool = await jsonReq(srv.baseUrl, `/api/portfolio/pools/${encodeURIComponent(pool.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ expectedRevision: pool.revision, description: 'Cambio concurrente' }),
      }, srv.token);
      assert.equal(updPool.status, 200);

      const staleRes = await jsonReq(srv.baseUrl, `/api/portfolio/leveling/jobs/${encodeURIComponent(jobId)}`);
      assert.equal(staleRes.status, 200);
      assert.equal(staleRes.body.job.stale, true);
      assert.equal(staleRes.body.job.result, null);
      assert.ok(staleRes.body.job.staleReason.includes('pools'));

      // Cancellation path responds cleanly
      const start2 = await jsonReq(srv.baseUrl, '/api/portfolio/leveling/jobs', {
        method: 'POST',
        body: JSON.stringify({ projectIds: [p1.id, p2.id], policy: { maxRounds: 20, evaluateAlternatives: true } }),
      }, srv.token);
      assert.equal(start2.status, 202, JSON.stringify(start2.body));
      const cancelRes = await jsonReq(srv.baseUrl, `/api/portfolio/leveling/jobs/${encodeURIComponent(start2.body.job.id)}/cancel`, { method: 'POST' }, srv.token);
      assert.equal(cancelRes.status, 200);
      await srv.app.levelingJobs.wait(start2.body.job.id);
      const afterCancel = await jsonReq(srv.baseUrl, `/api/portfolio/leveling/jobs/${encodeURIComponent(start2.body.job.id)}`);
      assert.ok(['cancelled', 'completed'].includes(afterCancel.body.job.status));
    } finally {
      await srv.close();
    }
  });

  it('transacción coordinada rechaza STALE_POOLS_REVISION y revierte proyectos+recursos en undo atómico', async () => {
    const srv = await startTempServer('tx-rollback');
    try {
      const { p1, p2, pool, shared } = await seedTwoContendingProjects(srv.baseUrl, srv.db, srv.token);
      const propRes = await jsonReq(srv.baseUrl, '/api/portfolio/leveling/proposal', {
        method: 'POST',
        body: JSON.stringify({ projectIds: [p1.id, p2.id], policy: { evaluateAlternatives: false, allowSplits: false } }),
      }, srv.token);
      assert.equal(propRes.status, 200);
      const revs = propRes.body.revisions;
      const updates = propRes.body.result.proposedUpdates.map((u: { projectId: string; expectedRevision: number; expectedLineage: string; project: unknown }) => ({
        projectId: u.projectId, expectedRevision: u.expectedRevision, expectedLineage: u.expectedLineage, project: u.project,
      }));

      // Wrong expectedPoolsRevision -> 409 STALE_POOLS_REVISION, zero mutations
      const staleRes = await jsonReq(srv.baseUrl, '/api/portfolio/coordinated-transaction', {
        method: 'POST',
        body: JSON.stringify({
          operationId: 'chr206c-stale-pools-001',
          expectedPoolsRevision: revs.poolsRevision + 99,
          expectedResourceLinksRevision: revs.resourceLinksRevision,
          updates,
        }),
      }, srv.token);
      assert.equal(staleRes.status, 409);
      assert.equal(staleRes.body.code, 'STALE_POOLS_REVISION');
      assert.equal(srv.db.getProject(p2.id)!.revision, p2.revision);

      // Update shared resource capacity + project plan atomically, then undo both together
      const commitRes = await jsonReq(srv.baseUrl, '/api/portfolio/coordinated-transaction', {
        method: 'POST',
        body: JSON.stringify({
          operationId: 'chr206c-atomic-both-001',
          expectedPoolsRevision: revs.poolsRevision,
          expectedResourceLinksRevision: revs.resourceLinksRevision,
          validateGlobal: true,
          recordUndo: true,
          updates,
          poolUpdates: [{ poolId: pool.id, expectedRevision: pool.revision, description: 'Actualizado con nivelación' }],
          sharedResourceUpdates: [{ resourceId: shared.id, poolId: pool.id, expectedRevision: shared.revision, capacityPct: 120 }],
        }),
      }, srv.token);
      assert.equal(commitRes.status, 200, JSON.stringify(commitRes.body));
      assert.equal(commitRes.body.poolResults.length, 1);
      assert.equal(commitRes.body.resourceResults.length, 1);
      assert.equal(srv.db.portfolio.getSharedResource(shared.id)!.capacityPct, 120);

      const undoRes = await jsonReq(srv.baseUrl, '/api/portfolio/coordinated-undo', { method: 'POST' }, srv.token);
      assert.equal(undoRes.status, 200);
      assert.equal(undoRes.body.restoredPools.length, 1);
      assert.equal(undoRes.body.restoredResources.length, 1);
      assert.equal(srv.db.portfolio.getSharedResource(shared.id)!.capacityPct, 100);
      assert.equal(srv.db.portfolio.getPool(pool.id)!.description, '');
    } finally {
      await srv.close();
    }
  });
});
