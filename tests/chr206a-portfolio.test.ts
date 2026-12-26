import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { createQuickGanttProject } from '../engine/demoData.js';
import {
  aggregatePortfolioByCurrency,
  currencyMinorDigits,
  formatMinorCurrency,
} from '../engine/portfolio-economics.js';
import {
  decodeRefKey,
  encodeRefKey,
  type QualifiedRef,
} from '../engine/portfolio-types.js';
import { PORTFOLIO_SCHEMA_VERSION, wouldCreateProgramCycle } from '../engine/portfolio-validation.js';
import { ChronosDatabase } from '../server/db.js';

function makeTempDbPath(name: string): { dir: string; dbPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `chr206a-${name}-`));
  return { dir, dbPath: path.join(dir, 'chronos.sqlite') };
}

function createSampleProject(db: ChronosDatabase, id: string, name: string) {
  const base = createQuickGanttProject(name, '2026-06-01', [
    { title: 'Inicio', durationDays: 3 },
    { title: 'Ejecución', durationDays: 5, sequential: true },
  ]);
  return db.upsertProject({ ...base, id, name });
}

describe('CHR-206-A · Identidades cualificadas y validación', () => {
  it('codifica y decodifica referencias estructuradas sin colisión de delimitadores', () => {
    const refs: QualifiedRef[] = [
      { kind: 'project', projectId: 'p::1/2\\3', lineage: 'lin-"a"' },
      { kind: 'task', projectId: 'proj-α', lineage: 'l1', taskId: 't::1' },
      { kind: 'resource', scope: 'local', projectId: 'proj-β', poolId: null, resourceId: 'r/1' },
      { kind: 'portfolio', portfolioId: 'pf:root' },
      { kind: 'program', programId: 'pg:sub/1' },
      { kind: 'membership', membershipId: 'mem::1/2' },
    ];
    const encoded = refs.map(encodeRefKey);
    assert.equal(new Set(encoded).size, refs.length);
    for (let i = 0; i < refs.length; i++) {
      assert.deepEqual(decodeRefKey(encoded[i]), refs[i]);
    }
    // Delimiter collision guard: ("a::b", "c") vs ("a", "b::c")
    const k1 = encodeRefKey({ kind: 'task', projectId: 'a::b', lineage: null, taskId: 'c' });
    const k2 = encodeRefKey({ kind: 'task', projectId: 'a', lineage: null, taskId: 'b::c' });
    assert.notEqual(k1, k2);
    assert.equal(decodeRefKey('not-json'), null);
    assert.equal(decodeRefKey('["unknown","x"]'), null);
  });

  it('detecta ciclos en la jerarquía de programas', () => {
    const programs = [
      { id: 'pg-a', portfolioId: 'pf-1', parentProgramId: null },
      { id: 'pg-b', portfolioId: 'pf-1', parentProgramId: 'pg-a' },
      { id: 'pg-c', portfolioId: 'pf-1', parentProgramId: 'pg-b' },
    ];
    assert.equal(wouldCreateProgramCycle(programs, 'pg-a', 'pf-1', 'pg-a').valid, false);
    assert.equal(wouldCreateProgramCycle(programs, 'pg-a', 'pf-1', 'pg-c').valid, false);
    assert.equal(wouldCreateProgramCycle(programs, 'pg-b', 'pf-1', 'pg-c').valid, false);
    assert.equal(wouldCreateProgramCycle(programs, 'pg-c', 'pf-1', 'pg-a').valid, true);
    assert.equal(wouldCreateProgramCycle(programs, 'pg-c', 'pf-1', null).valid, true);
  });
});

describe('CHR-206-A · Agregación económica exacta por divisa', () => {
  it('mantiene EUR, USD, JPY y KWD aislados con precisión BigInt y sin FX implícito', () => {
    assert.equal(currencyMinorDigits('EUR'), 2);
    assert.equal(currencyMinorDigits('USD'), 2);
    assert.equal(currencyMinorDigits('JPY'), 0);
    assert.equal(currencyMinorDigits('KWD'), 3);

    const rows = aggregatePortfolioByCurrency([
      { currency: 'EUR', amountMinor: 125050n },
      { currency: 'EUR', amountMinor: 0n },
      { currency: 'EUR', amountMinor: null },
      { currency: 'EUR', amountMinor: 99999999n, simulated: true },
      { currency: 'USD', amountMinor: '300025' },
      { currency: 'JPY', amountMinor: 150000 },
      { currency: 'KWD', amountMinor: 42125n },
      { currency: 'GBP', amountMinor: null },
    ]);

    const byCode = new Map(rows.map((r) => [r.currency, r]));
    assert.equal(byCode.get('EUR')?.totalMinor, '125050');
    assert.equal(byCode.get('EUR')?.projectCount, 3);
    assert.equal(byCode.get('EUR')?.knownCount, 2);
    assert.equal(byCode.get('EUR')?.unknownCount, 1);

    assert.equal(byCode.get('USD')?.totalMinor, '300025');
    assert.equal(byCode.get('JPY')?.totalMinor, '150000');
    assert.equal(byCode.get('JPY')?.minorDigits, 0);
    assert.equal(byCode.get('KWD')?.totalMinor, '42125');
    assert.equal(byCode.get('KWD')?.minorDigits, 3);

    // Unknown must stay null, never collapse to 0
    assert.equal(byCode.get('GBP')?.totalMinor, null);
    assert.equal(formatMinorCurrency(null, 'GBP'), 'No disponible');
    assert.ok(formatMinorCurrency('0', 'EUR').includes('0'));
    assert.ok(formatMinorCurrency('42125', 'KWD').includes('42,125') || formatMinorCurrency('42125', 'KWD').includes('42.125'));
  });
});

describe('CHR-206-A · Esquema SQLite aditivo, independencia de proyectos e historial', () => {
  it('es idempotente y rechaza versiones futuras incompatibles de esquema', () => {
    const { dir, dbPath } = makeTempDbPath('schema');
    try {
      const db1 = new ChronosDatabase(dbPath);
      assert.equal(db1.portfolio.getSchemaVersion(), PORTFOLIO_SCHEMA_VERSION);
      db1.portfolio.ensureSchema();
      assert.equal(db1.portfolio.getSchemaVersion(), PORTFOLIO_SCHEMA_VERSION);
      db1.close();

      // Reopen existing DB
      const db2 = new ChronosDatabase(dbPath);
      assert.equal(db2.portfolio.getSchemaVersion(), PORTFOLIO_SCHEMA_VERSION);
      db2.close();

      // Simulate future incompatible schema version
      const raw = new DatabaseSync(dbPath);
      raw.prepare("UPDATE schema_meta SET value = '99' WHERE key = 'schema_version'").run();
      raw.close();

      assert.throws(() => new ChronosDatabase(dbPath), /esquema v99/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('vincular, mover y desvincular nunca muta payload, revisión ni linaje de un proyecto', () => {
    const { dir, dbPath } = makeTempDbPath('independence');
    const db = new ChronosDatabase(dbPath);
    try {
      const p1 = createSampleProject(db, 'proj-ind-1', 'Proyecto Independiente 1');
      const snapshotBefore = JSON.stringify(db.getProject(p1.id));

      const pf1 = db.portfolio.createPortfolio({ id: 'pf-1', name: 'Cartera Principal' });
      assert.equal(pf1.ok, true);
      const pf2 = db.portfolio.createPortfolio({ id: 'pf-2', name: 'Cartera Secundaria' });
      assert.equal(pf2.ok, true);
      const pg1 = db.portfolio.createProgram({ id: 'pg-1', portfolioId: 'pf-1', name: 'Programa A' });
      assert.equal(pg1.ok, true);
      const pg2 = db.portfolio.createProgram({ id: 'pg-2', portfolioId: 'pf-1', parentProgramId: 'pg-1', name: 'Subprograma A1' });
      assert.equal(pg2.ok, true);

      // Cycle rejected
      const cycle = db.portfolio.updateProgram('pg-1', { parentProgramId: 'pg-2' });
      assert.equal(cycle.ok, false);
      assert.equal(cycle.status, 400);

      // Link -> Move -> Unlink
      assert.equal(db.portfolio.upsertMembership({ projectId: p1.id, portfolioId: 'pf-1', programId: 'pg-2' }).ok, true);
      assert.equal(db.portfolio.upsertMembership({ projectId: p1.id, portfolioId: 'pf-2', programId: null }).ok, true);
      // Single-home guarantee: exactly 1 membership row
      assert.equal(db.portfolio.getTree().memberships.filter((m) => m.projectId === p1.id).length, 1);

      const snapshotAfterMove = JSON.stringify(db.getProject(p1.id));
      assert.equal(snapshotAfterMove, snapshotBefore);

      assert.equal(db.portfolio.unlinkProject(p1.id).ok, true);
      assert.equal(JSON.stringify(db.getProject(p1.id)), snapshotBefore);

      // Update program (reversible) and undo it
      const upd = db.portfolio.updateProgram('pg-1', { name: 'Programa A Renombrado' });
      assert.equal(upd.ok, true);
      assert.equal(db.portfolio.getTree().programs.find((g) => g.id === 'pg-1')?.name, 'Programa A Renombrado');
      const undo = db.portfolio.undoLastOrganizationalChange();
      assert.equal(undo.ok, true);
      assert.equal(db.portfolio.getTree().programs.find((g) => g.id === 'pg-1')?.name, 'Programa A');

      // Safe delete of portfolio & program preserves projects
      assert.equal(db.portfolio.upsertMembership({ projectId: p1.id, portfolioId: 'pf-1', programId: 'pg-1' }).ok, true);
      const delProgNoConfirm = db.portfolio.deleteProgram('pg-1', 'reparent', false);
      assert.equal(delProgNoConfirm.ok, false);
      const delProg = db.portfolio.deleteProgram('pg-1', 'reparent', true);
      assert.equal(delProg.ok, true);
      // Project still exists and stays in pf-1 with programId = null
      assert.equal(db.portfolio.getTree().memberships.find((m) => m.projectId === p1.id)?.programId, null);
      assert.equal(JSON.stringify(db.getProject(p1.id)), snapshotBefore);
      // delete-program is explicitly audited as non-reversible bulk op
      assert.equal(db.portfolio.listHistory(1)[0]?.action, 'delete-program');
      assert.equal(db.portfolio.listHistory(1)[0]?.reversible, false);

      const delPf = db.portfolio.deletePortfolio('pf-1', true);
      assert.equal(delPf.ok, true);
      assert.equal(db.getProject(p1.id)?.name, 'Proyecto Independiente 1');
      assert.equal(JSON.stringify(db.getProject(p1.id)), snapshotBefore);
    } finally {
      try { db.close(); } catch { /* already closed */ }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('CHR-206-A · Transacciones coordinadas atómicas y exportación/importación nativa', () => {
  it('garantiza atomicidad SQLite real, rollback ante fallo intermedio e idempotencia operationId', () => {
    const { dir, dbPath } = makeTempDbPath('atomic');
    try {
      const db = new ChronosDatabase(dbPath);
      const a = createSampleProject(db, 'proj-tx-a', 'Proyecto A');
      const b = createSampleProject(db, 'proj-tx-b', 'Proyecto B');
      const revStruct = db.portfolio.getStructureRevision();

      // 1. Stale revision on 2nd project rolls back entire tx
      const stale = db.portfolio.applyCoordinatedTransaction({
        operationId: 'op-stale-0001',
        expectedStructureRevision: revStruct,
        updates: [
          { projectId: a.id, expectedRevision: a.revision!, expectedLineage: a.lineage!, project: { ...a, name: 'A-mod' } },
          { projectId: b.id, expectedRevision: b.revision! + 99, expectedLineage: b.lineage!, project: { ...b, name: 'B-mod' } },
        ],
      });
      assert.equal(stale.ok, false);
      assert.equal(stale.code, 'STALE_REVISION');
      assert.equal(db.getProject(a.id)?.name, 'Proyecto A');

      // 2. Lineage mismatch rolls back
      const badLineage = db.portfolio.applyCoordinatedTransaction({
        operationId: 'op-lineage-0002',
        updates: [
          { projectId: a.id, expectedRevision: a.revision!, expectedLineage: a.lineage!, project: { ...a, name: 'A-mod' } },
          { projectId: b.id, expectedRevision: b.revision!, expectedLineage: 'wrong-lineage', project: { ...b, name: 'B-mod' } },
        ],
      });
      assert.equal(badLineage.ok, false);
      assert.equal(badLineage.code, 'LINEAGE_MISMATCH');
      assert.equal(db.getProject(a.id)?.name, 'Proyecto A');

      // 3. Stale structure revision rejects
      const badStruct = db.portfolio.applyCoordinatedTransaction({
        operationId: 'op-struct-0003',
        expectedStructureRevision: revStruct + 5,
        updates: [
          { projectId: a.id, expectedRevision: a.revision!, expectedLineage: a.lineage!, project: { ...a, name: 'A-mod' } },
        ],
      });
      assert.equal(badStruct.ok, false);
      assert.equal(badStruct.code, 'STALE_STRUCTURE_REVISION');

      // 4. Mid-transaction exception via beforeCommitHook forces full SQLite ROLLBACK
      assert.throws(() => {
        db.portfolio.applyCoordinatedTransaction(
          {
            operationId: 'op-crash-0004',
            updates: [
              { projectId: a.id, expectedRevision: a.revision!, expectedLineage: a.lineage!, project: { ...a, name: 'A-crash' } },
              { projectId: b.id, expectedRevision: b.revision!, expectedLineage: b.lineage!, project: { ...b, name: 'B-crash' } },
            ],
          },
          { beforeCommitHook: () => { throw new Error('DISK_FULL_SIMULATED'); } },
        );
      }, /DISK_FULL_SIMULATED/);
      assert.equal(db.getProject(a.id)?.name, 'Proyecto A');
      assert.equal(db.getProject(b.id)?.name, 'Proyecto B');
      assert.equal(db.getProject(a.id)?.revision, a.revision);
      assert.equal(db.getProject(b.id)?.revision, b.revision);

      // 5. Valid atomic commit updates both
      const commitPayload = {
        operationId: 'op-commit-0005',
        expectedStructureRevision: revStruct,
        updates: [
          { projectId: a.id, expectedRevision: a.revision!, expectedLineage: a.lineage!, project: { ...a, name: 'Proyecto A v2' } },
          { projectId: b.id, expectedRevision: b.revision!, expectedLineage: b.lineage!, project: { ...b, name: 'Proyecto B v2' } },
        ],
      };
      const ok = db.portfolio.applyCoordinatedTransaction(commitPayload);
      assert.equal(ok.ok, true);
      if (ok.ok) {
        assert.equal(ok.data.replayed, false);
        assert.equal(ok.data.results.length, 2);
      }
      assert.equal(db.getProject(a.id)?.name, 'Proyecto A v2');
      assert.equal(db.getProject(b.id)?.name, 'Proyecto B v2');
      assert.equal(db.getProject(a.id)?.revision, a.revision! + 1);
      assert.equal(db.getProject(b.id)?.revision, b.revision! + 1);

      // 6. Idempotent replay returns replayed: true without double increment
      const replay = db.portfolio.applyCoordinatedTransaction(commitPayload);
      assert.equal(replay.ok, true);
      if (replay.ok) assert.equal(replay.data.replayed, true);
      assert.equal(db.getProject(a.id)?.revision, a.revision! + 1);

      // 7. Reusing same operationId with different payload returns 409 OPERATION_CONFLICT
      const conflict = db.portfolio.applyCoordinatedTransaction({
        ...commitPayload,
        updates: [
          { projectId: a.id, expectedRevision: a.revision!, expectedLineage: a.lineage!, project: { ...a, name: 'OTRO' } },
        ],
      });
      assert.equal(conflict.ok, false);
      assert.equal(conflict.code, 'OPERATION_CONFLICT');

      db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exporta e importa paquetes chronos-portfolio/v1 verificando SHA-256 y política de colisión', () => {
    const src = makeTempDbPath('export-src');
    const dst = makeTempDbPath('export-dst');
    try {
      const dbSrc = new ChronosDatabase(src.dbPath);
      const p1 = createSampleProject(dbSrc, 'proj-exp-1', 'Exportado 1');
      assert.equal(dbSrc.portfolio.createPortfolio({ id: 'pf-exp', name: 'Cartera Export' }).ok, true);
      assert.equal(dbSrc.portfolio.createProgram({ id: 'pg-exp', portfolioId: 'pf-exp', name: 'Prog Export' }).ok, true);
      assert.equal(dbSrc.portfolio.upsertMembership({ projectId: p1.id, portfolioId: 'pf-exp', programId: 'pg-exp' }).ok, true);

      const pkg = dbSrc.portfolio.exportPackage({ mode: 'full' });
      assert.equal(pkg.schema, 'chronos-portfolio/v1');
      assert.equal(pkg.integrity.algorithm, 'sha256');
      assert.equal(pkg.manifest.includedProjectCount, 1);

      const dbDst = new ChronosDatabase(dst.dbPath);
      // Tampered digest rejected
      const tampered = structuredClone(pkg);
      tampered.portfolios[0].name = 'Modificado';
      const badImport = dbDst.portfolio.importPackage(tampered, { confirm: true });
      assert.equal(badImport.ok, false);
      assert.match(badImport.error, /SHA-256/);

      // Requires explicit confirm
      const noConfirm = dbDst.portfolio.importPackage(pkg, { confirm: false });
      assert.equal(noConfirm.ok, false);

      // Clean import succeeds
      const good = dbDst.portfolio.importPackage(pkg, { confirm: true, conflict: 'skip' });
      assert.equal(good.ok, true);
      if (good.ok) {
        assert.equal(good.data.importedPortfolios, 1);
        assert.equal(good.data.importedPrograms, 1);
        assert.equal(good.data.importedMemberships, 1);
        assert.equal(good.data.importedProjects, 1);
      }
      assert.equal(dbDst.getProject(p1.id)?.name, 'Exportado 1');

      dbSrc.close();
      dbDst.close();
    } finally {
      fs.rmSync(src.dir, { recursive: true, force: true });
      fs.rmSync(dst.dir, { recursive: true, force: true });
    }
  });
});
