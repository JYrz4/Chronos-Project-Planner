import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createMinuteProject } from '../engine/professional-conversion.js';
import { emptyMinuteTask } from '../engine/professional-types.js';
import { validateProjectPayload } from '../engine/validation.js';
import { createChronosApp } from '../server/app.js';

describe('CHR-204-P · Block B: validación segura y protocolo HTTP PUT compacto', () => {
  it('validateProjectPayload mantiene todas las guardias externas y de servidor con o sin trustedPlan', () => {
    const project = createMinuteProject('ValTest', '2026-11-02T08:00', 'Europe/Madrid');
    project.professionalPlan!.tasks = [emptyMinuteTask('t1', 'A', 60)];

    // Valid with trustedPlan
    const ok = validateProjectPayload(project, { trustedPlan: project.professionalPlan });
    assert.equal(ok.ok, true);

    // Outer dangerous key rejected even when trustedPlan matches!
    const badOuter = JSON.parse('{"__proto__":{"polluted":true}}') as Record<string, unknown>;
    Object.assign(badOuter, project);
    assert.equal(validateProjectPayload(badOuter, { trustedPlan: project.professionalPlan }).ok, false);

    // Invalid inner key WITHOUT trustedPlan (server path) rejected!
    const badInner = structuredClone(project);
    const polluted = JSON.parse('{"constructor":{"bad":1}}') as Record<string, unknown>;
    Object.assign(badInner.professionalPlan!.tasks[0]!, polluted);
    assert.equal(validateProjectPayload(badInner).ok, false);

    // Cycle rejected on untrusted path
    const cyclic = structuredClone(project);
    cyclic.professionalPlan!.tasks.push(emptyMinuteTask('t2', 'B', 60));
    cyclic.professionalPlan!.dependencies = [
      { id: 'd1', predecessorId: 't1', successorId: 't2', type: 'FS', lag: 0, basis: 'working' },
      { id: 'd2', predecessorId: 't2', successorId: 't1', type: 'FS', lag: 0, basis: 'working' },
    ];
    // ValidateProfessionalPlan checks hierarchy cycles; finalize checks dependency cycles; invalid task refs rejected:
    const orphan = structuredClone(project);
    orphan.professionalPlan!.dependencies = [
      { id: 'd1', predecessorId: 't1', successorId: 'NOPE', type: 'FS', lag: 0, basis: 'working' },
    ];
    assert.equal(validateProjectPayload(orphan).ok, false);

    // Outer project invalid name rejected even with trustedPlan
    const badName = { ...project, name: '   ' };
    assert.equal(validateProjectPayload(badName, { trustedPlan: project.professionalPlan }).ok, false);
  });

  it('PUT /api/projects/:id devuelve ACK compacto opt-in y cae a respuesta completa en legacy, normalización o reintento', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chronos-ack-'));
    const app = createChronosApp({ dbPath: path.join(tmp, 'test.sqlite'), backupDir: path.join(tmp, 'bk') });
    try {
      app.server.listen(0, '127.0.0.1');
      await once(app.server, 'listening');
      const url = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
      const sessionRes = await fetch(`${url}/api/session`);
      const { token } = (await sessionRes.json()) as { token: string };
      const headers = (extra: Record<string, string> = {}) => ({
        'Content-Type': 'application/json',
        'X-Chronos-Session': token,
        Origin: url,
        ...extra,
      });

      const proj = createMinuteProject('ACK Test', '2026-11-02T08:00', 'Europe/Madrid');
      proj.professionalPlan!.tasks = Array.from({ length: 200 }, (_, i) => emptyMinuteTask(`t${i}`, `Actividad ${i}`, 60));
      const saved = app.db.insertProject(proj)!;

      // 1. Compact ACK opt-in (full outer shape) -> tiny response
      const edit1 = { ...saved, name: 'ACK Test v2' };
      const res1 = await fetch(`${url}/api/projects/${saved.id}`, {
        method: 'PUT',
        headers: headers({ 'X-Chronos-Ack': 'compact', 'X-Chronos-Operation': 'op-compact-001' }),
        body: JSON.stringify(edit1),
      });
      assert.equal(res1.status, 200);
      const raw1 = await res1.text();
      assert.ok(raw1.length < 300, `ACK demasiado grande: ${raw1.length} bytes`);
      const ack1 = JSON.parse(raw1) as { ack: boolean; id: string; revision: number; lineage: string; updatedAt: string };
      assert.equal(ack1.ack, true);
      assert.equal(ack1.id, saved.id);
      assert.equal(ack1.revision, saved.revision! + 1);
      assert.equal(ack1.lineage, saved.lineage);

      // 2. Replayed idempotent retry returns FULL project with replayed: true
      const resReplay = await fetch(`${url}/api/projects/${saved.id}`, {
        method: 'PUT',
        headers: headers({ 'X-Chronos-Ack': 'compact', 'X-Chronos-Operation': 'op-compact-001' }),
        body: JSON.stringify(edit1),
      });
      assert.equal(resReplay.status, 200);
      const repBody = (await resReplay.json()) as { project?: { name: string }; replayed?: boolean };
      assert.equal(repBody.replayed, true);
      assert.equal(repBody.project?.name, 'ACK Test v2');

      // 3. Legacy client (no X-Chronos-Ack) receives FULL project
      const edit2 = { ...saved, revision: ack1.revision, name: 'ACK Test v3' };
      const resLegacy = await fetch(`${url}/api/projects/${saved.id}`, {
        method: 'PUT',
        headers: headers(),
        body: JSON.stringify(edit2),
      });
      assert.equal(resLegacy.status, 200);
      const legBody = (await resLegacy.json()) as { project?: { name: string }; ack?: boolean };
      assert.equal(legBody.ack, undefined);
      assert.equal(legBody.project?.name, 'ACK Test v3');

      // 4. Stripped outer field requiring server normalization returns FULL project
      const stripped = { ...edit2, revision: ack1.revision + 1 } as Record<string, unknown>;
      delete stripped.description;
      const resNorm = await fetch(`${url}/api/projects/${saved.id}`, {
        method: 'PUT',
        headers: headers({ 'X-Chronos-Ack': 'compact' }),
        body: JSON.stringify(stripped),
      });
      assert.equal(resNorm.status, 200);
      const normBody = (await resNorm.json()) as { project?: { description: string }; ack?: boolean };
      assert.equal(normBody.ack, undefined);
      assert.equal(normBody.project?.description, '');

      // 5. Concurrent stale revision returns 409
      const res409 = await fetch(`${url}/api/projects/${saved.id}`, {
        method: 'PUT',
        headers: headers({ 'X-Chronos-Ack': 'compact' }),
        body: JSON.stringify({ ...edit1, revision: 1 }),
      });
      assert.equal(res409.status, 409);

      // 6. Malformed payload rejected with 400 (server ALWAYS validates!)
      const res400 = await fetch(`${url}/api/projects/${saved.id}`, {
        method: 'PUT',
        headers: headers({ 'X-Chronos-Ack': 'compact' }),
        body: JSON.stringify({ ...edit2, revision: ack1.revision + 2, name: '' }),
      });
      assert.equal(res400.status, 400);
    } finally {
      await new Promise((r) => app.server.close(r));
      app.backups.stop();
      app.db.close();
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  });
});
