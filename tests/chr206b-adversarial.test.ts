// CHR-206-B — Adversarial integrity tests for persistent external dependencies,
// coordinated transactions, coordinated undo, and schema constraints.
//
// Each test tries to corrupt state through the public store API (or simulates crash/restore
// tampering with direct SQL) and verifies that nothing partial or inconsistent is committed.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { createQuickGanttProject } from '../engine/demoData.js';
import type { ExternalDependencyRecord } from '../engine/portfolio-types.js';
import { PORTFOLIO_SCHEMA_VERSION } from '../engine/portfolio-validation.js';
import { ProjectClock } from '../engine/professional-calendar.js';
import { createMinuteProject } from '../engine/professional-conversion.js';
import {
  emptyMinuteTask,
  type MinuteCalendar,
  type MinuteTask,
  type ProfessionalPlan,
} from '../engine/professional-types.js';
import type { ChronosProject } from '../engine/types.js';
import { validateProjectPayload } from '../engine/validation.js';
import { ChronosDatabase } from '../server/db.js';

function makeTempDbPath(name: string): { dir: string; dbPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `chr206b-adv-${name}-`));
  return { dir, dbPath: path.join(dir, 'chronos.sqlite') };
}

function cal8(id = 'cal8'): MinuteCalendar {
  return {
    id, name: 'Jornada 8h',
    week: [[], [{ start: 480, end: 1020 }], [{ start: 480, end: 1020 }], [{ start: 480, end: 1020 }], [{ start: 480, end: 1020 }], [{ start: 480, end: 1020 }], []],
    exceptions: [],
  };
}

function mt(id: string, duration: number, extra: Partial<MinuteTask> = {}): MinuteTask {
  return { ...emptyMinuteTask(id, id, duration), ...extra };
}

function seedProject(db: ChronosDatabase, id: string, name: string, tasks: MinuteTask[]): ChronosProject {
  const base = createMinuteProject(name, '2026-01-05T08:00', 'UTC');
  const plan: ProfessionalPlan = {
    ...base.professionalPlan!,
    timeZone: 'UTC',
    start: new ProjectClock('UTC').parseLocal('2026-01-05T08:00'),
    calendars: [cal8()],
    calendarId: 'cal8',
    tasks,
    dependencies: [],
    resources: [],
  };
  const project: ChronosProject = { ...base, id, code: id.toUpperCase(), name, professionalPlan: plan };
  assert.equal(validateProjectPayload(project).ok, true);
  return db.upsertProject(project);
}

function seedLegacyProject(db: ChronosDatabase, id: string): ChronosProject {
  const legacy: ChronosProject = { ...createQuickGanttProject('Proyecto legado', '2026-01-05', [{ title: 'Tarea', durationDays: 3 }]), id, code: id.toUpperCase() };
  delete (legacy as { professionalPlan?: unknown }).professionalPlan;
  delete (legacy as { management?: unknown }).management;
  assert.equal(validateProjectPayload(legacy).ok, true);
  return db.upsertProject(legacy);
}

interface Snapshot {
  projects: string;
  links: string;
  structureRevision: number;
  externalLinksRevision: number;
  pendingUndo: unknown;
}

function snapshot(db: ChronosDatabase): Snapshot {
  const projects = db.listProjects(true).map((p) => ({
    id: p.id,
    revision: db.getProjectState(p.id)?.revision,
    lineage: db.getProjectState(p.id)?.lineage,
    name: p.name,
    payload: p,
  }));
  return {
    projects: JSON.stringify(projects),
    links: JSON.stringify(db.portfolio.listExternalDependencies()),
    structureRevision: db.portfolio.getStructureRevision(),
    externalLinksRevision: db.portfolio.getExternalLinksRevision(),
    pendingUndo: db.portfolio.hasPendingCoordinatedUndo(),
  };
}

function withDb<T>(name: string, fn: (db: ChronosDatabase, raw: DatabaseSync) => T): T {
  const { dir, dbPath } = makeTempDbPath(name);
  const db = new ChronosDatabase(dbPath);
  // Separate raw connection used only for tampering with persisted rows behind the store's back.
  const raw = new DatabaseSync(dbPath, { timeout: 5000 });
  try {
    return fn(db, raw);
  } finally {
    try { raw.close(); } catch { /* ya cerrada */ }
    try { db.close(); } catch { /* ya cerrada */ }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

function seedPair(db: ChronosDatabase) {
  const a = seedProject(db, 'proj-a', 'Proyecto Alfa', [mt('a1', 240), mt('a2', 240)]);
  const b = seedProject(db, 'proj-b', 'Proyecto Beta', [mt('b1', 240), mt('b2', 240)]);
  const c = seedProject(db, 'proj-c', 'Proyecto Gamma', [mt('c1', 240)]);
  return { a, b, c };
}

function mustLink(db: ChronosDatabase, input: Record<string, unknown>): ExternalDependencyRecord {
  const res = db.portfolio.createExternalDependency({ type: 'FS', lagMinutes: 0, lagBasis: 'working', lagCalendar: 'source', ...input });
  assert.equal(res.ok, true, res.ok ? '' : res.error);
  return (res as { ok: true; data: { dependency: ExternalDependencyRecord } }).data.dependency;
}

function expectNoChange(db: ChronosDatabase, before: Snapshot, label: string) {
  const after = snapshot(db);
  assert.equal(after.projects, before.projects, `${label}: los proyectos no deben cambiar`);
  assert.equal(after.links, before.links, `${label}: los enlaces no deben cambiar`);
  assert.equal(after.structureRevision, before.structureRevision, `${label}: structureRevision`);
  assert.equal(after.externalLinksRevision, before.externalLinksRevision, `${label}: externalLinksRevision`);
  assert.deepEqual(after.pendingUndo, before.pendingUndo, `${label}: pendingUndo`);
}

describe('CHR-206-B · Adversarial: creación y edición hostil de dependencias externas', () => {
  it('rechaza identificadores, tipos, desfases y estados inválidos sin escribir ni alterar revisiones', () => {
    withDb('create', (db) => {
      seedPair(db);
      const before = snapshot(db);
      const base = { sourceProjectId: 'proj-a', sourceTaskId: 'a1', targetProjectId: 'proj-b', targetTaskId: 'b1' };

      const hostileIds = ["x' OR 1=1 --", 'id con espacios', '-empieza-por-guion', 'x'.repeat(97), '../escape', '<script>', 'ñandú', 'id:colon', '']; // un solo carácter sí es válido por contrato (p. ej. 'a')
      for (const id of hostileIds) {
        const res = db.portfolio.createExternalDependency({ ...base, id });
        assert.equal(res.ok, false, `id hostil aceptado: ${JSON.stringify(id)}`);
        if (!res.ok) assert.equal(res.status, 400);
      }
      // Missing endpoints / same project / unknown type / lag out of range / non-integer / bad basis / bad status
      const invalidInputs: Array<[string, Record<string, unknown>]> = [
        ['sin origen', { ...base, sourceProjectId: '' }],
        ['sin tarea destino', { ...base, targetTaskId: '   ' }],
        ['mismo proyecto', { ...base, targetProjectId: 'proj-a', targetTaskId: 'a2' }],
        ['tipo X', { ...base, type: 'XX' }],
        ['lag NaN', { ...base, lagMinutes: Number.NaN }],
        ['lag Infinity', { ...base, lagMinutes: Number.POSITIVE_INFINITY }],
        ['lag fraccionario', { ...base, lagMinutes: 30.5 }],
        ['lag fuera de ±10 años', { ...base, lagMinutes: 3660 * 1440 + 1 }],
        ['lag texto', { ...base, lagMinutes: '60; DROP TABLE projects' }],
        ['base inválida', { ...base, lagBasis: 'calendar' }],
        ['calendario inválido', { ...base, lagCalendar: 'both' }],
        ['estado stale al crear', { ...base, status: 'stale' }],
        ['estado broken al crear', { ...base, status: 'broken' }],
        ['estado desconocido', { ...base, status: 'active' }],
      ];
      for (const [label, input] of invalidInputs) {
        const res = db.portfolio.createExternalDependency({ ...input, id: 'xd-invalid' });
        assert.equal(res.ok, false, `${label}: debía rechazarse`);
        if (!res.ok) assert.equal(res.status, 400, `${label}: ${res.error}`);
      }
      expectNoChange(db, before, 'entradas inválidas');

      // Hostile task / project references
      const missing = [
        [{ ...base, sourceProjectId: 'no-existe' }, 404],
        [{ ...base, targetProjectId: 'no-existe' }, 404],
        [{ ...base, sourceTaskId: 'a1' + "' OR '1'='1" }, 400],
        [{ ...base, targetTaskId: 'no-existe' }, 400],
      ] as const;
      for (const [input, status] of missing) {
        const res = db.portfolio.createExternalDependency({ ...input, id: 'xd-missing' });
        assert.equal(res.ok, false);
        if (!res.ok) assert.equal(res.status, status);
      }

      // Summary task as endpoint is rejected
      seedProject(db, 'proj-s', 'Proyecto Resumen', [mt('s1', 120), { ...mt('s2', 120), parentId: 's1' }]);
      const summary = db.portfolio.createExternalDependency({ ...base, targetProjectId: 'proj-s', targetTaskId: 's1', id: 'xd-summary' });
      assert.equal(summary.ok, false);
      if (!summary.ok) assert.equal(summary.status, 400);
      const summarySource = db.portfolio.createExternalDependency({ ...base, sourceProjectId: 'proj-s', sourceTaskId: 's1', targetProjectId: 'proj-b', targetTaskId: 'b1', id: 'xd-summary-src' });
      assert.equal(summarySource.ok, false);

      // Legacy day-engine project cannot be linked
      seedLegacyProject(db, 'proj-legacy');
      const legacy = db.portfolio.createExternalDependency({ ...base, targetProjectId: 'proj-legacy', targetTaskId: 't1', id: 'xd-legacy' });
      assert.equal(legacy.ok, false);
      if (!legacy.ok) assert.equal(legacy.status, 400);

      // SQL injection attempt left tables intact and no stray row
      assert.equal(db.portfolio.listExternalDependencies().length, 0);
      assert.equal(db.listProjects(true).length, 5);
      assert.deepEqual(db.physicalIntegrity(), ['ok']);

      // Type is normalised to upper-case; duplicate detection is exact (tuple + type)
      mustLink(db, { id: 'xd-ok', ...base, type: 'fs' });
      const dupRes = db.portfolio.createExternalDependency({ id: 'xd-dup', ...base, type: 'FS' });
      assert.equal(dupRes.ok, false);
      if (!dupRes.ok) {
        assert.equal(dupRes.status, 409);
        assert.equal(dupRes.code, 'DUPLICATE_LINK');
      }
      const dupId = db.portfolio.createExternalDependency({ id: 'xd-ok', ...base, type: 'SS' });
      assert.equal(dupId.ok, false);
      if (!dupId.ok) assert.equal(dupId.status, 409);
      // Same pair with a different type is a distinct legal link
      mustLink(db, { id: 'xd-ok-ss', ...base, type: 'SS' });
      assert.equal(db.portfolio.listExternalDependencies().length, 2);
      // Each mutation advanced externalLinksRevision exactly once
      assert.equal(db.portfolio.getExternalLinksRevision(), before.externalLinksRevision + 2);
    });
  });

  it('protege contra actualizaciones concurrentes, reactivaciones hostiles y ciclos globales', () => {
    withDb('update', (db) => {
      seedPair(db);
      const link = mustLink(db, { id: 'xd-1', sourceProjectId: 'proj-a', sourceTaskId: 'a2', targetProjectId: 'proj-b', targetTaskId: 'b1' });
      const before = snapshot(db);

      // Reject invalid edits and stale expectedRevision without touching the row
      for (const [label, input] of [
        ['tipo inválido', { type: 'ZZ' }],
        ['lag no entero', { lagMinutes: 1.5 }],
        ['lag fuera de rango', { lagMinutes: -3660 * 1440 - 1 }],
        ['base inválida', { lagBasis: 'hours' }],
        ['calendario inválido', { lagCalendar: 'none' }],
        ['estado inválido', { status: 'deleted' }],
      ] as const) {
        const res = db.portfolio.updateExternalDependency('xd-1', input as Record<string, unknown>);
        assert.equal(res.ok, false, label);
        if (!res.ok) assert.equal(res.status, 400, `${label}: ${res.error}`);
      }
      const stale = db.portfolio.updateExternalDependency('xd-1', { expectedRevision: link.revision + 3, lagMinutes: 60 });
      assert.equal(stale.ok, false);
      if (!stale.ok) {
        assert.equal(stale.status, 409);
        assert.equal(stale.code, 'STALE_REVISION');
      }
      const missing = db.portfolio.updateExternalDependency('xd-no-existe', { lagMinutes: 60 });
      assert.equal(missing.ok, false);
      if (!missing.ok) assert.equal(missing.status, 404);
      expectNoChange(db, before, 'ediciones inválidas');

      // Legal update bumps revision; old expectedRevision no longer accepted
      const updated = db.portfolio.updateExternalDependency('xd-1', { expectedRevision: link.revision, lagMinutes: 60, notes: 'ajuste' });
      assert.equal(updated.ok, true, updated.ok ? '' : updated.error);
      const afterUpdate = (updated as { ok: true; data: { dependency: ExternalDependencyRecord } }).data.dependency;
      assert.equal(afterUpdate.revision, link.revision + 1);
      assert.equal(afterUpdate.lagMinutes, 60);
      const lostUpdate = db.portfolio.updateExternalDependency('xd-1', { expectedRevision: link.revision, lagMinutes: 120 });
      assert.equal(lostUpdate.ok, false);
      if (!lostUpdate.ok) assert.equal(lostUpdate.code, 'STALE_REVISION');
      assert.equal(db.portfolio.getExternalDependency('xd-1')!.lagMinutes, 60);

      // Suspend link, add a reverse link that would only be legal while xd-1 is suspended, then
      // attempt to reactivate xd-1: must reject with GLOBAL_CYCLE trace and keep it suspended.
      assert.equal(db.portfolio.updateExternalDependency('xd-1', { status: 'suspended' }).ok, true);
      // proj-b.b2 -> proj-a.a1 closes a cycle a2 -> b1 ... b2 -> a1 (a1,a2 and b1,b2 connected internally? seed has no internal deps, so create them)
      const withInternal = (id: string, tasks: MinuteTask[]) => {
        const cur = db.getProject(id)!;
        cur.professionalPlan!.tasks = tasks;
        cur.professionalPlan!.dependencies = [
          { id: 'd1', predecessorId: tasks[0]!.id, successorId: tasks[1]!.id, type: 'FS', lag: 0, basis: 'working' },
        ];
        const saved = db.upsertProject(cur);
        return saved;
      };
      withInternal('proj-a', [mt('a1', 240), mt('a2', 240)]);
      withInternal('proj-b', [mt('b1', 240), mt('b2', 240)]);
      const reverse = db.portfolio.createExternalDependency({
        id: 'xd-rev', sourceProjectId: 'proj-b', sourceTaskId: 'b2', targetProjectId: 'proj-a', targetTaskId: 'a1', type: 'FS',
      });
      assert.equal(reverse.ok, true, reverse.ok ? '' : reverse.error);
      const reactivate = db.portfolio.updateExternalDependency('xd-1', { status: 'valid' });
      assert.equal(reactivate.ok, false);
      if (!reactivate.ok) {
        assert.equal(reactivate.status, 400);
        assert.equal(reactivate.code, 'GLOBAL_CYCLE');
        assert.match(reactivate.error, /Ciclo global detectado/);
        assert.match(reactivate.error, /proj-a|Proyecto Alfa/);
      }
      const stillSuspended = db.portfolio.getExternalDependency('xd-1')!;
      assert.equal(stillSuspended.status, 'suspended');
      assert.equal(stillSuspended.revision, afterUpdate.revision + 1);

      // Reactivation that also changes type to something cycle-free is accepted after the check
      assert.equal(db.portfolio.deleteExternalDependency('xd-rev').ok, true);
      const reactivated = db.portfolio.updateExternalDependency('xd-1', { status: 'valid' });
      assert.equal(reactivated.ok, true, reactivated.ok ? '' : reactivated.error);
      assert.equal(db.portfolio.getExternalDependency('xd-1')!.status, 'valid');
    });
  });

  it('rechaza reactivar enlaces obsoletos sin reconfirmación y enlaces rotos; conserva el estado honesto', () => {
    withDb('stale', (db, raw) => {
      seedPair(db);
      mustLink(db, { id: 'xd-c', sourceProjectId: 'proj-a', sourceTaskId: 'a1', targetProjectId: 'proj-c', targetTaskId: 'c1' });
      const origLineage = db.getProjectState('proj-c')!.lineage;
      // Simulate a restore/replacement of proj-c with a different lineage
      raw.prepare("UPDATE projects SET lineage = 'lin-restaurado' WHERE id = 'proj-c'").run();
      const rec = db.portfolio.reconcileExternalDependencies();
      assert.equal(rec.updated, 1);
      const stale = db.portfolio.getExternalDependency('xd-c')!;
      assert.equal(stale.status, 'stale');
      assert.notEqual(stale.targetProjectLineage, 'lin-restaurado');
      assert.equal(stale.targetProjectLineage, origLineage);

      const withoutReconfirm = db.portfolio.updateExternalDependency('xd-c', { status: 'valid' });
      assert.equal(withoutReconfirm.ok, false);
      if (!withoutReconfirm.ok) {
        assert.equal(withoutReconfirm.status, 409);
        assert.equal(withoutReconfirm.code, 'LINEAGE_MISMATCH');
      }
      const reconfirmed = db.portfolio.updateExternalDependency('xd-c', { status: 'valid', reconfirmLineage: true });
      assert.equal(reconfirmed.ok, true, reconfirmed.ok ? '' : reconfirmed.error);
      const fixed = db.portfolio.getExternalDependency('xd-c')!;
      assert.equal(fixed.status, 'valid');
      assert.equal(fixed.targetProjectLineage, 'lin-restaurado');
      assert.equal(fixed.statusReason, null);

      // Suspended links are immune to reconciliation
      assert.equal(db.portfolio.updateExternalDependency('xd-c', { status: 'suspended' }).ok, true);
      raw.prepare("UPDATE projects SET lineage = 'lin-otro' WHERE id = 'proj-a'").run();
      assert.equal(db.portfolio.reconcileExternalDependencies().updated, 0);
      assert.equal(db.portfolio.getExternalDependency('xd-c')!.status, 'suspended');

      // Broken: delete source task from stored project → reactivation rejected with BROKEN_LINK
      assert.equal(db.portfolio.updateExternalDependency('xd-c', { status: 'valid', reconfirmLineage: true }).ok, true);
      const c = db.getProject('proj-c')!;
      c.professionalPlan!.tasks = [];
      db.upsertProject(c);
      const recBroken = db.portfolio.reconcileExternalDependencies();
      assert.equal(recBroken.updated, 1);
      assert.equal(db.portfolio.getExternalDependency('xd-c')!.status, 'broken');
      const revive = db.portfolio.updateExternalDependency('xd-c', { status: 'valid' });
      assert.equal(revive.ok, false);
      if (!revive.ok) {
        assert.equal(revive.status, 400);
        assert.equal(revive.code, 'BROKEN_LINK');
      }
      assert.equal(db.portfolio.getExternalDependency('xd-c')!.status, 'broken');
    });
  });
});

describe('CHR-206-B · Adversarial: transacción coordinada atómica', () => {
  function prepared(db: ChronosDatabase) {
    seedPair(db);
    mustLink(db, { id: 'xd-atom', sourceProjectId: 'proj-a', sourceTaskId: 'a2', targetProjectId: 'proj-b', targetTaskId: 'b1' });
    const proposal = db.portfolio.computeMultiProjectProposal();
    assert.equal(proposal.canApply, true, proposal.blockingReasons.join(' | '));
    return proposal;
  }

  function requestFrom(proposal: ReturnType<ChronosDatabase['portfolio']['computeMultiProjectProposal']>, operationId: string) {
    return {
      operationId,
      expectedStructureRevision: proposal.structureRevision,
      expectedExternalLinksRevision: proposal.externalLinksRevision,
      updates: proposal.proposedUpdates,
      recordUndo: true,
      label: 'Prueba adversarial',
    };
  }

  const projectPayload = (u: { project: unknown }): ChronosProject => u.project as ChronosProject;

  it('valida forma, identificadores, revisiones y linaje antes de escribir una sola fila', () => {
    withDb('txn-shape', (db, raw) => {
      const proposal = prepared(db);
      const before = snapshot(db);
      const valid = requestFrom(proposal, 'op-adv-0001');

      const malformed: Array<[string, Record<string, unknown>, number]> = [
        ['operationId corto', { ...valid, operationId: 'op-1' }, 400],
        ['operationId con espacios', { ...valid, operationId: 'op con espacios' }, 400],
        ['operationId con barra', { ...valid, operationId: 'op/../../x' }, 400],
        ['operationId demasiado largo', { ...valid, operationId: 'o'.repeat(121) }, 400],
        ['updates vacío', { ...valid, updates: [] }, 400],
        ['updates no es array', { ...valid, updates: 'x' }, 400],
        ['updates duplicado', { ...valid, updates: [proposal.proposedUpdates[0], proposal.proposedUpdates[0]] }, 400],
        ['más de 50 proyectos', {
          ...valid,
          updates: Array.from({ length: 51 }, (_, i) => ({ ...proposal.proposedUpdates[0]!, projectId: `fake-${i}` })),
        }, 400],
        ['proyecto inexistente', { ...valid, updates: [{ ...proposal.proposedUpdates[0]!, projectId: 'no-existe' }] }, 404],
        ['payload con id distinto', {
          ...valid,
          updates: [{ ...proposal.proposedUpdates[0]!, project: { ...projectPayload(proposal.proposedUpdates[0]!), id: 'proj-a' } }],
        }, 400],
        ['revisión obsoleta', {
          ...valid,
          updates: proposal.proposedUpdates.map((u, i) => (i === 0 ? { ...u, expectedRevision: u.expectedRevision + 4 } : u)),
        }, 409],
        ['linaje manipulado', {
          ...valid,
          updates: proposal.proposedUpdates.map((u, i) => (i === 0 ? { ...u, expectedLineage: 'lin-falso' } : u)),
        }, 409],
        ['payload inválido (modelo 4 sin gestión)', {
          ...valid,
          updates: proposal.proposedUpdates.map((u) => ({ ...u, project: { ...projectPayload(u), modelVersion: 4 } })),
        }, 400],
        ['plan profesional corrupto', {
          ...valid,
          updates: proposal.proposedUpdates.map((u) => ({
            ...u,
            project: { ...projectPayload(u), professionalPlan: { ...projectPayload(u).professionalPlan!, tasks: 'roto' } },
          })),
        }, 400],
      ];
      for (const [label, req, status] of malformed) {
        const res = db.portfolio.applyCoordinatedTransaction(req as never);
        assert.equal(res.ok, false, label);
        if (!res.ok) assert.equal(res.status, status, `${label}: ${res.error}`);
      }
      // Null request / non-object
      assert.equal((db.portfolio.applyCoordinatedTransaction(null as never) as { ok: false }).ok, false);
      expectNoChange(db, before, 'transacciones malformadas');

      // Stale structure / external-links revisions
      const staleStructure = db.portfolio.applyCoordinatedTransaction({ ...valid, operationId: 'op-adv-0002', expectedStructureRevision: before.structureRevision + 1 });
      assert.equal(staleStructure.ok, false);
      if (!staleStructure.ok) assert.equal(staleStructure.code, 'STALE_STRUCTURE_REVISION');
      const staleLinks = db.portfolio.applyCoordinatedTransaction({ ...valid, operationId: 'op-adv-0003', expectedExternalLinksRevision: before.externalLinksRevision + 1 });
      assert.equal(staleLinks.ok, false);
      if (!staleLinks.ok) assert.equal(staleLinks.code, 'STALE_EXTERNAL_LINKS_REVISION');
      expectNoChange(db, before, 'revisiones obsoletas');

      // A batch where the first update is valid and the second is stale writes NOTHING (atomicity)
      const c = db.getProject('proj-c')!;
      const mixed = db.portfolio.applyCoordinatedTransaction({
        operationId: 'op-adv-mixed',
        expectedStructureRevision: before.structureRevision,
        expectedExternalLinksRevision: before.externalLinksRevision,
        updates: [
          { ...proposal.proposedUpdates[0]!, expectedRevision: db.getProjectState('proj-b')!.revision },
          { projectId: 'proj-c', expectedRevision: 999, expectedLineage: db.getProjectState('proj-c')!.lineage, project: c },
        ],
        recordUndo: true,
      });
      assert.equal(mixed.ok, false);
      if (!mixed.ok) assert.equal(mixed.code, 'STALE_REVISION');
      expectNoChange(db, before, 'lote parcialmente inválido');

      // Top-level injected fields do not survive validation
      const b = db.getProject('proj-b')!;
      const tainted = { ...b, hacked: true, __proto__: { polluted: true } } as unknown as ChronosProject;
      const applied = db.portfolio.applyCoordinatedTransaction({
        operationId: 'op-adv-taint',
        expectedRevision: 1,
        updates: [{}],
      } as never);
      assert.equal(applied.ok, false);
      const taintedApply = db.portfolio.applyCoordinatedTransaction({
        operationId: 'op-adv-taint-2',
        expectedStructureRevision: db.portfolio.getStructureRevision(),
        expectedExternalLinksRevision: db.portfolio.getExternalLinksRevision(),
        updates: [{
          projectId: 'proj-b',
          expectedRevision: db.getProjectState('proj-b')!.revision,
          expectedLineage: db.getProjectState('proj-b')!.lineage,
          project: tainted,
        }],
        recordUndo: false,
      });
      assert.equal(taintedApply.ok, true, taintedApply.ok ? '' : taintedApply.error);
      const storedRaw = raw.prepare('SELECT payload_json FROM projects WHERE id = ?').get('proj-b') as { payload_json: string };
      assert.equal(storedRaw.payload_json.includes('"hacked"'), false);
      assert.equal(storedRaw.payload_json.includes('polluted'), false);
    });
  });

  it('idempotencia estricta: replay no reaplica ni muta; mismo operationId con otro contenido es conflicto', () => {
    withDb('txn-idem', (db) => {
      const proposal = prepared(db);
      const req = requestFrom(proposal, 'op-adv-idem-1');
      const applied = db.portfolio.applyCoordinatedTransaction(req);
      assert.equal(applied.ok, true, applied.ok ? '' : applied.error);
      const afterApply = snapshot(db);
      const revB = db.getProjectState('proj-b')!.revision;

      // Replay returns the stored result with replayed=true and touches nothing
      const replay = db.portfolio.applyCoordinatedTransaction(req);
      assert.equal(replay.ok, true);
      if (replay.ok) {
        assert.equal(replay.data.replayed, true);
        assert.equal(replay.data.results[0]!.revision, revB);
      }
      expectNoChange(db, afterApply, 'replay');

      // Same operationId, any hash-relevant difference → OPERATION_CONFLICT
      const variants: Array<[string, Record<string, unknown>]> = [
        ['label distinto', { ...req, label: 'Otro texto' }],
        ['recordUndo distinto', { ...req, recordUndo: false }],
        ['updates distintos (forma válida, mismo proyecto)', {
          ...req,
          updates: req.updates.map((u, i) => (i === 0 ? { ...u, project: { ...projectPayload(u), name: 'Nombre distinto' } } : u)),
        }],
        ['revisión esperada distinta', { ...req, expectedStructureRevision: req.expectedStructureRevision! + 1 }],
        ['externalLinks esperada distinta', { ...req, expectedExternalLinksRevision: req.expectedExternalLinksRevision! + 1 }],
      ];
      for (const [label, variant] of variants) {
        const res = db.portfolio.applyCoordinatedTransaction(variant as never);
        assert.equal(res.ok, false, label);
        if (!res.ok) {
          assert.equal(res.status, 409, label);
          assert.equal(res.code, 'OPERATION_CONFLICT', label);
        }
      }
      // Shape errors are rejected before the idempotency lookup (400, not 409)
      const dupUpdates = db.portfolio.applyCoordinatedTransaction({ ...req, updates: [req.updates[0]!, req.updates[0]!] } as never);
      assert.equal(dupUpdates.ok, false);
      if (!dupUpdates.ok) assert.equal(dupUpdates.status, 400);
      expectNoChange(db, afterApply, 'conflictos de idempotencia');
      // A different operationId that now applies stale updates must fail on revision, not silently overwrite
      const fresh = db.portfolio.applyCoordinatedTransaction({ ...req, operationId: 'op-adv-idem-2' });
      assert.equal(fresh.ok, false);
      if (!fresh.ok) assert.equal(fresh.code, 'STALE_REVISION');
      expectNoChange(db, afterApply, 'revisión obsoleta tras idempotencia');
    });
  });

  it('deshacer coordinado: cadena de operaciones, atomicidad ante ediciones posteriores y linaje alterado', () => {
    withDb('txn-undo', (db) => {
      seedPair(db);
      mustLink(db, { id: 'xd-m1', sourceProjectId: 'proj-a', sourceTaskId: 'a2', targetProjectId: 'proj-b', targetTaskId: 'b1' });
      mustLink(db, { id: 'xd-m2', sourceProjectId: 'proj-b', sourceTaskId: 'b2', targetProjectId: 'proj-c', targetTaskId: 'c1' });
      const p1 = db.portfolio.computeMultiProjectProposal();
      assert.equal(p1.canApply, true, p1.blockingReasons.join(' | '));
      assert.ok(p1.proposedUpdates.length >= 2, 'la propuesta debe tocar B y C');
      const contentOf = (id: string): string => {
        const p = db.getProject(id)!;
        const { revision: _rev, updatedAt: _upd, ...rest } = p as ChronosProject & { revision?: number; updatedAt?: string };
        return JSON.stringify(rest);
      };
      const preApply = new Map(['proj-b', 'proj-c'].map((id) => [id, contentOf(id)]));
      const apply1 = db.portfolio.applyCoordinatedTransaction(requestFrom(p1, 'op-adv-chain-1'));
      assert.equal(apply1.ok, true, apply1.ok ? '' : apply1.error);
      assert.equal(db.portfolio.applyCoordinatedTransaction(requestFrom(p1, 'op-adv-chain-1')).ok, true); // replay harmless

      // A second coordinated operation (re-scheduling now yields no changes, so build one manually)
      const b = db.getProject('proj-b')!;
      const c = db.getProject('proj-c')!;
      b.professionalPlan!.tasks[0]!.notes = 'op2-b';
      c.professionalPlan!.tasks[0]!.notes = 'op2-c';
      const afterApply1 = {
        b: { rev: db.getProjectState('proj-b')!.revision, lin: db.getProjectState('proj-b')!.lineage! },
        c: { rev: db.getProjectState('proj-c')!.revision, lin: db.getProjectState('proj-c')!.lineage! },
      };
      const apply2 = db.portfolio.applyCoordinatedTransaction({
        operationId: 'op-adv-chain-2',
        expectedStructureRevision: db.portfolio.getStructureRevision(),
        expectedExternalLinksRevision: db.portfolio.getExternalLinksRevision(),
        updates: [
          { projectId: 'proj-b', expectedRevision: afterApply1.b.rev, expectedLineage: afterApply1.b.lin, project: b },
          { projectId: 'proj-c', expectedRevision: afterApply1.c.rev, expectedLineage: afterApply1.c.lin, project: c },
        ],
        recordUndo: true,
        label: 'Segunda operación',
      });
      assert.equal(apply2.ok, true, apply2.ok ? '' : apply2.error);
      assert.equal(db.portfolio.hasPendingCoordinatedUndo()!.operationId, 'op-adv-chain-2');
      const revAfterApply2 = {
        b: db.getProjectState('proj-b')!.revision,
        c: db.getProjectState('proj-c')!.revision,
      };
      assert.equal(revAfterApply2.b, afterApply1.b.rev + 1);
      assert.equal(revAfterApply2.c, afterApply1.c.rev + 1);

      // First undo reverts only op2; second undo reverts op1
      const undo1 = db.portfolio.undoLastCoordinatedOperation();
      assert.equal(undo1.ok, true, undo1.ok ? '' : undo1.error);
      if (undo1.ok) assert.equal(undo1.data.undoneOperationId, 'op-adv-chain-2');
      assert.equal(db.portfolio.hasPendingCoordinatedUndo()!.operationId, 'op-adv-chain-1');
      assert.equal(db.getProject('proj-b')!.professionalPlan!.tasks[0]!.notes, undefined);
      assert.equal(db.getProject('proj-b')!.revision, revAfterApply2.b + 1);
      assert.equal(db.getProject('proj-c')!.revision, revAfterApply2.c + 1);
      const undo2 = db.portfolio.undoLastCoordinatedOperation();
      assert.equal(undo2.ok, true, undo2.ok ? '' : undo2.error);
      if (undo2.ok) assert.equal(undo2.data.undoneOperationId, 'op-adv-chain-1');
      for (const id of ['proj-b', 'proj-c']) {
        assert.equal(contentOf(id), preApply.get(id), `${id} debe volver exactamente al contenido previo a op1`);
        assert.equal(db.getProjectState(id)!.lastOperation, 'undo:op-adv-chain-1');
        assert.equal(db.getProjectState(id)!.lineage, afterApply1[id === 'proj-b' ? 'b' : 'c'].lin);
      }
      // Two undos after two applies: rev2 -> undo op2 (+1) -> undo op1 (+1)
      assert.equal(db.getProjectState('proj-b')!.revision, revAfterApply2.b + 2);
      assert.equal(db.getProjectState('proj-c')!.revision, revAfterApply2.c + 2);
      assert.equal(db.portfolio.hasPendingCoordinatedUndo(), null);
      const third = db.portfolio.undoLastCoordinatedOperation();
      assert.equal(third.ok, false);
      if (!third.ok) assert.equal(third.status, 404);

      // Undo audit entry is recorded and not reversible
      const history = db.portfolio.listHistory(30);
      const audit = history.find((h) => h.action === 'undo-coordinated-apply' && h.entityId === 'op-adv-chain-1');
      assert.ok(audit, 'debe existir auditoría de la reversión coordinada');
      assert.equal(audit!.reversible, false);
    });
  });

  it('deshacer se niega atómicamente si un solo proyecto fue editado después, eliminado o tiene otro linaje', () => {
    const setup = (db: ChronosDatabase) => {
      seedPair(db);
      mustLink(db, { id: 'xd-m1', sourceProjectId: 'proj-a', sourceTaskId: 'a2', targetProjectId: 'proj-b', targetTaskId: 'b1' });
      mustLink(db, { id: 'xd-m2', sourceProjectId: 'proj-b', sourceTaskId: 'b2', targetProjectId: 'proj-c', targetTaskId: 'c1' });
      const p = db.portfolio.computeMultiProjectProposal();
      const res = db.portfolio.applyCoordinatedTransaction(requestFrom(p, 'op-adv-guard'));
      assert.equal(res.ok, true, res.ok ? '' : res.error);
    };
    const capture = (db: ChronosDatabase) => ['proj-a', 'proj-b', 'proj-c'].map((id) => ({
      project: db.getProject(id),
      state: db.getProjectState(id),
    }));
    const assertBlocked = (db: ChronosDatabase, code: string) => {
      const before = capture(db);
      const blocked = db.portfolio.undoLastCoordinatedOperation();
      assert.equal(blocked.ok, false);
      if (!blocked.ok) {
        assert.equal(blocked.status, 409);
        assert.equal(blocked.code, code);
      }
      assert.deepEqual(capture(db), before, 'ningún proyecto ni revisión/linaje puede cambiar parcialmente');
      assert.ok(db.portfolio.hasPendingCoordinatedUndo(), 'el pendiente debe seguir disponible');
    };

    // Independent databases: each case contains only the incompatible precondition it is asserting.
    // 1) Later edit on ONE project blocks the whole undo.
    withDb('txn-undo-guard-stale', (db) => {
      setup(db);
      const b0 = db.getProject('proj-b')!;
      db.upsertProject({ ...b0, name: 'Beta editado por el usuario' });
      assertBlocked(db, 'STALE_REVISION');
      const cTask = db.getProject('proj-c')!.professionalPlan!.tasks.find((t) => t.id === 'c1')!;
      assert.equal(cTask.constraint.kind, 'SNET');
    });

    // 2) Deleted project blocks undo even when every other participating project is unchanged.
    withDb('txn-undo-guard-missing', (db) => {
      setup(db);
      db.deleteProject('proj-c');
      assert.equal(db.getProject('proj-c'), null);
      assertBlocked(db, 'PROJECT_NOT_FOUND');
    });

    // 3) Restore the same ID with a different lineage; align the synthetic revision to isolate lineage only.
    withDb('txn-undo-guard-lineage', (db, raw) => {
      setup(db);
      const cLineage = db.getProjectState('proj-c')!.lineage;
      db.deleteProject('proj-c');
      const restored = createMinuteProject('Gamma restaurado', '2026-01-05T08:00', 'UTC');
      restored.id = 'proj-c';
      restored.professionalPlan!.calendars = [cal8()];
      restored.professionalPlan!.calendarId = 'cal8';
      restored.professionalPlan!.tasks = [mt('c1', 240)];
      db.upsertProject(restored);
      assert.notEqual(db.getProjectState('proj-c')!.lineage, cLineage);
      const undoLog = raw.prepare("SELECT snapshots_json FROM coordinated_undo_log WHERE undone_at IS NULL ORDER BY rowid DESC LIMIT 1").get() as { snapshots_json: string };
      const snaps = JSON.parse(undoLog.snapshots_json) as Array<{ id: string; expectedAfterRevision: number }>;
      const cSnap = snaps.find((snapshot) => snapshot.id === 'proj-c');
      assert.ok(cSnap, 'el registro contiene el proyecto restaurado');
      raw.prepare('UPDATE projects SET revision = ? WHERE id = ?').run(cSnap.expectedAfterRevision, 'proj-c');
      assertBlocked(db, 'LINEAGE_MISMATCH');
      // Direct tampering is also detected even with all revisions matching.
      raw.prepare("UPDATE projects SET lineage = 'lin-intruso' WHERE id = 'proj-c'").run();
      assertBlocked(db, 'LINEAGE_MISMATCH');
    });
  });
});

describe('CHR-206-B · Adversarial: restricciones de esquema e integridad de la base', () => {
  it('las restricciones CHECK/UNIQUE impiden filas inválidas aunque se salten las capas de aplicación', () => {
    withDb('schema', (db, raw) => {
      seedPair(db);
      // Same endpoint tuple + type as the raw inserts below, so inserting it again must hit the UNIQUE index
      mustLink(db, { id: 'xd-check', sourceProjectId: 'proj-a', sourceTaskId: 'a1', targetProjectId: 'proj-c', targetTaskId: 'c1' });
      const insertRaw = (id: string, type: string, status: string, lagBasis = 'working', lagCalendar = 'source', lagMinutes = 0) => raw.prepare(
        `INSERT INTO external_dependencies (
          id, source_project_id, source_project_lineage, source_task_id,
          target_project_id, target_project_lineage, target_task_id,
          type, lag_minutes, lag_basis, lag_calendar, status, status_reason,
          notes, created_at, updated_at, revision
        ) VALUES (?, 'proj-a', NULL, 'a1', 'proj-c', NULL, 'c1', ?, ?, ?, ?, ?, NULL, '', '2026-01-05T00:00:00.000Z', '2026-01-05T00:00:00.000Z', 1)`,
      ).run(id, type, lagMinutes, lagBasis, lagCalendar, status);

      assert.throws(() => insertRaw('xd-bad-type', 'XX', 'valid'), /CHECK|constraint/i);
      assert.throws(() => insertRaw('xd-bad-status', 'FS', 'deleted'), /CHECK|constraint/i);
      assert.throws(() => insertRaw('xd-bad-basis', 'FS', 'valid', 'hours'), /CHECK|constraint/i);
      assert.throws(() => insertRaw('xd-bad-cal', 'FS', 'valid', 'working', 'both'), /CHECK|constraint/i);
      // Exact duplicate tuple + type violates the UNIQUE index even with a different id
      assert.throws(() => insertRaw('xd-dup-raw', 'FS', 'valid'), /UNIQUE/i);
      // A different type for the same tuple is legal at the SQL level
      insertRaw('xd-other-type', 'SS', 'suspended');
      assert.equal(db.portfolio.listExternalDependencies().length, 2);

      // Schema version stays at 3 and the schema itself still declares/enforces foreign keys
      assert.equal(db.portfolio.getTree().schemaVersion, PORTFOLIO_SCHEMA_VERSION);
      raw.exec('PRAGMA foreign_keys = ON');
      const fkList = raw.prepare('PRAGMA foreign_key_list(portfolio_memberships)').all() as unknown[];
      assert.ok(fkList.length >= 2, 'portfolio_memberships debe declarar claves foráneas');
      assert.throws(
        () => raw.prepare(
          `INSERT INTO portfolio_memberships (id, project_id, portfolio_id, linked_at, updated_at)
           VALUES ('m-fk-bad', 'proj-a', 'cartera-inexistente', 'x', 'x')`,
        ).run(),
        /FOREIGN KEY/i,
      );
      assert.equal((raw.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check, 'ok');

      // Delete project marks its links broken and bumps externalLinksRevision once
      const revBeforeDelete = db.portfolio.getExternalLinksRevision();
      db.deleteProject('proj-c');
      const links = db.portfolio.listExternalDependencies();
      assert.equal(links.length, 2, 'los enlaces no se borran en silencio');
      for (const link of links) {
        assert.equal(link.targetProjectId, 'proj-c');
        assert.equal(link.status, 'broken');
        assert.ok(link.statusReason && link.statusReason.length > 0);
      }
      assert.equal(db.portfolio.getExternalLinksRevision(), revBeforeDelete + 1);
      // Reconciliation after deletion is stable (no repeated revision bumps)
      const rec = db.portfolio.reconcileExternalDependencies();
      assert.equal(rec.updated, 0);
      assert.equal(db.portfolio.getExternalLinksRevision(), revBeforeDelete + 1);
    });
  });
});
