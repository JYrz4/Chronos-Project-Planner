// CHR-206-C (C1): shared resource pools, permanent identities, explicit links,
// local references/promotion, lineage/broken reconciliation and package roundtrip.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { decodeRefKey, encodeRefKey, type PortfolioExportPackage, type QualifiedRef } from '../engine/portfolio-types.js';
import { PORTFOLIO_SCHEMA_VERSION } from '../engine/portfolio-validation.js';
import { ProjectClock } from '../engine/professional-calendar.js';
import { createMinuteProject } from '../engine/professional-conversion.js';
import {
  emptyMinuteTask,
  type MinuteCalendar,
  type MinuteDependency,
  type MinuteResource,
  type MinuteTask,
  type ProfessionalPlan,
} from '../engine/professional-types.js';
import type { ChronosProject } from '../engine/types.js';
import { validateProjectPayload } from '../engine/validation.js';
import { canonical, ChronosDatabase } from '../server/db.js';
import type { PortfolioResult } from '../server/portfolio-store.js';

/** Re-signs an edited package body so integrity checks pass (tests only). */
function resign(body: Record<string, unknown>): PortfolioExportPackage {
  const digest = createHash('sha256').update(canonical(body)).digest('hex');
  return { ...body, integrity: { algorithm: 'sha256', digest } } as unknown as PortfolioExportPackage;
}

function fail<T>(res: PortfolioResult<T>): { status: number; code?: string; error: string } {
  if (res.ok) assert.fail('Se esperaba un fallo pero la operación tuvo éxito.');
  return res;
}

function okData<T>(res: PortfolioResult<T>): T {
  if (!res.ok) assert.fail(res.error);
  return res.data;
}

function makeTempDbPath(name: string): { dir: string; dbPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `chr206c-${name}-`));
  return { dir, dbPath: path.join(dir, 'chronos.sqlite') };
}

/** Tracks every SQLite handle by directory so Windows can remove the temp folder in cleanup. */
const handlesByDir = new Map<string, Array<{ close(): void }>>();
function trackHandle<T extends { close(): void }>(fileOrDir: string, handle: T): T {
  const dir = path.dirname(fileOrDir);
  const list = handlesByDir.get(dir) ?? [];
  list.push(handle);
  handlesByDir.set(dir, list);
  return handle;
}
function openDb(file: string): ChronosDatabase {
  return trackHandle(file, new ChronosDatabase(file));
}
function openRaw(file: string): DatabaseSync {
  return trackHandle(file, new DatabaseSync(file));
}
function cleanupDir(dir: string): void {
  for (const handle of handlesByDir.get(dir) ?? []) {
    try { handle.close(); } catch { /* already closed */ }
  }
  handlesByDir.delete(dir);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

/** Monday 2026-01-05 08:00 UTC. */
const START = Date.UTC(2026, 0, 5, 8, 0, 0) / 60_000;
const at = (day: number, hour: number, minute = 0): number => START + day * 1440 + (hour - 8) * 60 + minute;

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

function mt(id: string, duration: number, extra: Partial<MinuteTask> = {}): MinuteTask {
  return { ...emptyMinuteTask(id, id, duration), ...extra };
}

interface SeedSpec {
  timeZone?: string;
  civilStart?: string;
  tasks: MinuteTask[];
  dependencies?: MinuteDependency[];
  resources?: MinuteResource[];
}

function seedProject(db: ChronosDatabase, id: string, name: string, spec: SeedSpec): ChronosProject {
  const tz = spec.timeZone ?? 'UTC';
  const civil = spec.civilStart ?? '2026-01-05T08:00';
  const base = createMinuteProject(name, civil, tz);
  const plan: ProfessionalPlan = {
    ...base.professionalPlan!,
    // Extended resource metadata (code/category/owner/skills/notes/costPerUnit) requires v6.
    engine: 'working-minutes/v6',
    timeZone: tz,
    start: new ProjectClock(tz).parseLocal(civil),
    calendars: [cal8()],
    calendarId: 'cal8',
    tasks: spec.tasks,
    dependencies: spec.dependencies ?? [],
    resources: spec.resources ?? [],
  };
  const project: ChronosProject = { ...base, id, code: id.toUpperCase(), name, professionalPlan: plan };
  const validation = validateProjectPayload(project);
  assert.equal(validation.ok, true, validation.ok ? '' : validation.errors.join(' | '));
  return db.upsertProject(project);
}

function localRes(id: string, extra: Partial<MinuteResource> = {}): MinuteResource {
  return {
    id,
    name: `Local ${id}`,
    kind: 'person',
    calendarId: null,
    capacityPct: 100,
    rate: 20,
    unit: 'h',
    availability: [],
    code: id.toUpperCase(),
    category: 'Oficina',
    owner: 'Ana',
    skills: ['ts'],
    notes: 'nota local',
    costPerUnit: 5,
    ...extra,
  };
}

/** Creates a portfolio with the given projects as members, plus one pool with two resources. */
function seedPortfolio(db: ChronosDatabase) {
  const a = seedProject(db, 'proj-a', 'Proyecto Alfa', {
    tasks: [mt('a1', 240), mt('a2', 240)],
    dependencies: [{ id: 'da', predecessorId: 'a1', successorId: 'a2', type: 'FS', lag: 0, basis: 'working' }],
    resources: [localRes('ra1'), localRes('ra-mat', { kind: 'material', unit: 'kg', capacityPct: null })],
  });
  const b = seedProject(db, 'proj-b', 'Proyecto Beta', {
    tasks: [mt('b1', 240)],
    resources: [localRes('rb1')],
  });
  const c = seedProject(db, 'proj-c', 'Proyecto Fuera', { tasks: [mt('c1', 60)], resources: [localRes('rc1')] });
  const pf = db.portfolio.createPortfolio({ id: 'pf-1', name: 'Cartera Uno' });
  assert.equal(pf.ok, true);
  for (const pid of ['proj-a', 'proj-b']) {
    const m = db.portfolio.upsertMembership({ projectId: pid, portfolioId: 'pf-1' });
    assert.equal(m.ok, true);
  }
  const pool = db.portfolio.createPool({
    id: 'pool-1',
    portfolioId: 'pf-1',
    name: 'Pool principal',
    timeZone: 'Europe/Madrid',
    calendars: [cal8('pool-main'), cal8('pool-alt')],
    calendarId: 'pool-main',
  });
  assert.equal(pool.ok, true, pool.ok ? '' : pool.error);
  const ana = db.portfolio.createSharedResource({
    id: 'sr-ana', poolId: 'pool-1', name: 'Ana Compartida', code: 'ANA', kind: 'person',
    capacityPct: 80, rate: 30, costPerUnit: 4, currency: 'EUR', unit: 'h', skills: ['angular'],
  });
  assert.equal(ana.ok, true, ana.ok ? '' : ana.error);
  const bob = db.portfolio.createSharedResource({
    id: 'sr-bob', poolId: 'pool-1', name: 'Beto Compartido', code: 'BOB', kind: 'person',
    calendarId: 'pool-alt', capacityPct: 100, rate: 25, unit: 'h',
  });
  assert.equal(bob.ok, true, bob.ok ? '' : bob.error);
  const steel = db.portfolio.createSharedResource({
    id: 'sr-steel', poolId: 'pool-1', name: 'Acero', kind: 'material', unit: 'kg', costPerUnit: 2.5, currency: 'EUR',
  });
  assert.equal(steel.ok, true, steel.ok ? '' : steel.error);
  return { a, b, c };
}

describe('CHR-206-C C1 · Esquema aditivo v3 a v4 y referencias JSON', () => {
  it('migra v3 a v4 de forma idempotente conservando pools y rechaza versiones futuras', () => {
    const { dir, dbPath } = makeTempDbPath('schema-v4');
    try {
      const db = openDb(dbPath);
      seedPortfolio(db);
      assert.equal(db.portfolio.getSchemaVersion(), 4);
      db.close();

      // Downgrade to a genuine v3 physical shape: remove v4 tables and keys.
      const raw = openRaw(dbPath);
      raw.exec('DROP TABLE resource_links; DROP TABLE pool_resources; DROP TABLE pool_resource_groups; DROP TABLE resource_pools;');
      raw.prepare("DELETE FROM schema_meta WHERE key IN ('resource_pools_revision','resource_links_revision')").run();
      raw.prepare("UPDATE schema_meta SET value = '3' WHERE key = 'schema_version'").run();
      raw.close();

      const migrated = openDb(dbPath);
      assert.equal(migrated.portfolio.getSchemaVersion(), PORTFOLIO_SCHEMA_VERSION);
      assert.equal(PORTFOLIO_SCHEMA_VERSION, 4);
      assert.equal(migrated.portfolio.getPoolsRevision(), 1);
      assert.equal(migrated.portfolio.getResourceLinksRevision(), 1);
      assert.equal(migrated.portfolio.listPools().length, 0);
      assert.equal(migrated.portfolio.getTree().portfolios.length, 1);
      assert.equal(migrated.listProjects().length, 3);
      // Idempotent re-run
      migrated.portfolio.ensureSchema();
      assert.equal(migrated.portfolio.getSchemaVersion(), 4);
      migrated.close();

      // Future incompatible schema versions are rejected cleanly.
      const check = openRaw(dbPath);
      check.prepare("UPDATE schema_meta SET value = '5' WHERE key = 'schema_version'").run();
      check.close();
      assert.throws(() => openDb(dbPath), /esquema v5/);

      // CHECK constraints enforced by SQLite itself.
      const db2 = openDb(dbPath.replace('chronos.sqlite', 'chronos2.sqlite'));
      seedPortfolio(db2);
      const raw2 = openRaw(dbPath.replace('chronos.sqlite', 'chronos2.sqlite'));
      assert.throws(
        () => raw2.prepare("INSERT INTO pool_resources (id, pool_id, name, kind, unit, created_at, updated_at) VALUES ('x','pool-1','X','alien','h','t','t')").run(),
        /CHECK|FOREIGN KEY/,
      );
      assert.throws(
        () => raw2.prepare("INSERT INTO resource_links (id, project_id, local_resource_id, pool_id, shared_resource_id, status, created_at, updated_at) VALUES ('x','proj-a','r1','pool-1','sr-ana','weird','t','t')").run(),
        /CHECK/,
      );
      // Duplicate project+shared and project+local are rejected by SQLite UNIQUE.
      raw2.prepare("INSERT INTO resource_links (id, project_id, local_resource_id, pool_id, shared_resource_id, status, created_at, updated_at, revision) VALUES ('l0','proj-a','ra1','pool-1','sr-ana','valid','t','t',1)").run();
      assert.throws(
        () => raw2.prepare("INSERT INTO resource_links (id, project_id, local_resource_id, pool_id, shared_resource_id, status, created_at, updated_at, revision) VALUES ('l1','proj-a','ra1','pool-1','sr-bob','valid','t','t',1)").run(),
        /UNIQUE/,
      );
      raw2.close();
      db2.close();
    } finally {
      cleanupDir(dir);
    }
  });

  it('codifica y decodifica referencias JSON de pool/recurso/enlace/revisión sin colisiones', () => {
    const refs: QualifiedRef[] = [
      { kind: 'pool', poolId: 'p' },
      { kind: 'shared-resource', poolId: 'p', resourceId: 'r|with|pipes' },
      { kind: 'resource-link', linkId: 'l1' },
      { kind: 'pool-revision', poolId: 'p', revision: 7 },
    ];
    const keys = new Set<string>();
    for (const ref of refs) {
      const key = encodeRefKey(ref);
      keys.add(key);
      assert.deepEqual(decodeRefKey(key), ref);
    }
    assert.equal(keys.size, refs.length);
    assert.equal(decodeRefKey(JSON.stringify(['pool-revision', 'p', -1])), null);
    assert.equal(decodeRefKey(JSON.stringify(['pool-revision', 'p', 1.5])), null);
    assert.equal(decodeRefKey(JSON.stringify(['shared-resource', 'p'])), null);
    assert.equal(decodeRefKey('not json'), null);
    // Tuple keys never collide with delimiter-joined strings.
    assert.notEqual(encodeRefKey({ kind: 'pool', poolId: 'a' }), JSON.stringify(['pool', 'a', 'b']));
  });
});

describe('CHR-206-C C1 · Pools, grupos RBS y recursos compartidos', () => {
  it('valida pools, revisiones optimistas, calendarios en uso y borrado protegido', () => {
    const { dir, dbPath } = makeTempDbPath('pools');
    try {
      const db = openDb(dbPath);
      seedPortfolio(db);
      assert.equal(db.portfolio.createPool({ name: 'sin cartera' }).ok, false);
      assert.equal(fail(db.portfolio.createPool({ portfolioId: 'no-existe', name: 'X' })).status, 404);
      assert.equal(fail(db.portfolio.createPool({ portfolioId: 'pf-1', name: '' })).status, 400);
      assert.equal(fail(db.portfolio.createPool({ portfolioId: 'pf-1', name: 'X', timeZone: 'Mars/Olympus' })).status, 400);
      assert.equal(fail(db.portfolio.createPool({ portfolioId: 'pf-1', name: 'X', calendars: [] })).status, 400);
      assert.equal(fail(db.portfolio.createPool({ portfolioId: 'pf-1', name: 'X', id: 'pool-1' })).code, 'POOL_EXISTS');
      const badCal = cal8('pool-main');
      badCal.week[0] = [{ start: 100, end: 50 }];
      assert.equal(fail(db.portfolio.createPool({ portfolioId: 'pf-1', name: 'X', calendars: [badCal] })).status, 400);
      assert.equal(fail(db.portfolio.createPool({ portfolioId: 'pf-1', name: 'Dup cal', calendars: [cal8('c'), cal8('c')] })).status, 400);
      assert.equal(fail(db.portfolio.createPool({ portfolioId: 'pf-1', name: 'Sin principal', calendars: [cal8('c')], calendarId: 'otro' })).status, 400);

      // Default calendar when omitted.
      const defPool = okData(db.portfolio.createPool({ id: 'pool-def', portfolioId: 'pf-1', name: 'Por defecto' })).pool;
      assert.equal(defPool.calendars.length, 1);
      assert.equal(defPool.calendarId, defPool.calendars[0]!.id);
      assert.equal(defPool.timeZone, 'UTC');

      // Optimistic revision.
      const poolBefore = db.portfolio.getPool('pool-1')!;
      const stale = db.portfolio.updatePool('pool-1', { name: 'Otro', expectedRevision: poolBefore.revision - 1 });
      assert.equal(stale.ok, false);
      if (!stale.ok) assert.equal(stale.code, 'STALE_REVISION');
      const ok = db.portfolio.updatePool('pool-1', { name: 'Pool renombrado', expectedRevision: poolBefore.revision });
      assert.equal(ok.ok, true);
      if (ok.ok) assert.equal(ok.data.pool.revision, poolBefore.revision + 1);

      // Calendar in use by a resource cannot be removed.
      const inUse = db.portfolio.updatePool('pool-1', { calendars: [cal8('pool-main')], calendarId: 'pool-main' });
      assert.equal(inUse.ok, false);
      if (!inUse.ok) assert.equal(inUse.code, 'CALENDAR_IN_USE');

      // Deleting a non-empty pool is blocked; empty pool requires confirmation.
      assert.equal(fail(db.portfolio.deletePool('pool-1', false)).status, 400);
      const notEmpty = db.portfolio.deletePool('pool-1', true);
      assert.equal(notEmpty.ok, false);
      if (!notEmpty.ok) assert.equal(notEmpty.code, 'POOL_NOT_EMPTY');
      assert.equal(fail(db.portfolio.deletePool('pool-def', false)).status, 400);
      const delDef = db.portfolio.deletePool('pool-def', true);
      assert.equal(delDef.ok, true);
      assert.equal(db.portfolio.getPool('pool-def'), null);

      // Portfolio with pools cannot be deleted (protects shared refs).
      const delPf = db.portfolio.deletePortfolio('pf-1', true);
      assert.equal(delPf.ok, false);
      if (!delPf.ok) assert.equal(delPf.code, 'PORTFOLIO_HAS_POOLS');

      // History was recorded.
      assert.ok(db.portfolio.listHistory(50).some((h) => h.action === 'create-resource-pool'));
      db.close();
    } finally {
      cleanupDir(dir);
    }
  });

  it('gestiona grupos RBS del pool sin ciclos, sin capacidad ficticia y con reparentado', () => {
    const { dir, dbPath } = makeTempDbPath('groups');
    try {
      const db = openDb(dbPath);
      seedPortfolio(db);
      const g1 = db.portfolio.createPoolGroup({ id: 'g1', poolId: 'pool-1', name: 'Ingeniería', order: 0 });
      assert.equal(g1.ok, true);
      const g2 = db.portfolio.createPoolGroup({ id: 'g2', poolId: 'pool-1', name: 'Frontend', parentId: 'g1', order: 1 });
      assert.equal(g2.ok, true);
      assert.equal(db.portfolio.createPoolGroup({ id: 'g4', poolId: 'pool-1', name: 'Otro pool', parentId: 'g1' }).ok, true);
      assert.equal(fail(db.portfolio.createPoolGroup({ id: 'g-missing', poolId: 'no-pool', name: 'X' })).status, 404);
      // Parent from another pool is rejected.
      const pool2 = db.portfolio.createPool({ id: 'pool-2', portfolioId: 'pf-1', name: 'Pool dos' });
      assert.equal(pool2.ok, true);
      assert.equal(fail(db.portfolio.createPoolGroup({ id: 'gx', poolId: 'pool-2', name: 'X', parentId: 'g1' })).status, 400);
      // Self-parenting and longer cycles are rejected.
      const self = db.portfolio.updatePoolGroup('g1', { parentId: 'g1' });
      assert.equal(self.ok, false);
      if (!self.ok) assert.equal(self.code, 'GROUP_CYCLE');
      const cycle = db.portfolio.updatePoolGroup('g1', { parentId: 'g2' });
      assert.equal(cycle.ok, false);
      if (!cycle.ok) assert.equal(cycle.code, 'GROUP_CYCLE');
      // Assigning a resource to a group from another pool is rejected; group capacity does not exist.
      const wrongGroup = db.portfolio.updateSharedResource('sr-ana', { groupId: 'nonexistent' });
      assert.equal(wrongGroup.ok, false);
      const assign = db.portfolio.updateSharedResource('sr-ana', { groupId: 'g2' });
      assert.equal(assign.ok, true);
      const rbs = db.portfolio.getPoolRbs('pool-1')!;
      const groupNode = rbs.find((n) => n.kind === 'group' && n.id === 'g1')!;
      assert.equal(groupNode.resourceCount, 1);
      assert.equal('capacityPct' in groupNode, false);
      // Deterministic pre-order: group, its direct resources, then its children sorted by order then id.
      // g4 (order 0) precedes g2 (order 1); root resources are sorted by name (Acero < Beto).
      const order = rbs.map((n) => `${n.kind}:${n.id}`).join(',');
      assert.equal(order, 'group:g1,group:g4,group:g2,resource:sr-ana,resource:sr-steel,resource:sr-bob');
      assert.equal(db.portfolio.getPoolRbs('pool-1')![1]!.depth, 1);

      // Deleting a group reparents children/resources to its parent by default.
      const delG1 = db.portfolio.deletePoolGroup('g1', 'reparent');
      assert.equal(delG1.ok, true);
      if (delG1.ok) {
        // Both direct children (g4, g2) are reparented to g1's parent; sr-ana stays inside g2.
        assert.equal(delG1.data.affectedGroups, 2);
        assert.equal(delG1.data.affectedResources, 0);
      }
      assert.equal(db.portfolio.listPoolGroups('pool-1').find((g) => g.id === 'g2')!.parentId, null);
      const delG2 = db.portfolio.deletePoolGroup('g2', 'reparent');
      assert.equal(delG2.ok, true);
      if (delG2.ok) assert.equal(delG2.data.affectedResources, 1);
      assert.equal(db.portfolio.getSharedResource('sr-ana')!.groupId, null);
      db.close();
    } finally {
      cleanupDir(dir);
    }
  });

  it('valida recursos compartidos, su autoridad de datos y protege el borrado referenciado', () => {
    const { dir, dbPath } = makeTempDbPath('shared');
    try {
      const db = openDb(dbPath);
      seedPortfolio(db);
      // Material restrictions
      assert.equal(fail(db.portfolio.createSharedResource({ poolId: 'pool-1', name: 'M', kind: 'material', unit: 'kg', calendarId: 'pool-main' })).status, 400);
      assert.equal(fail(db.portfolio.createSharedResource({ poolId: 'pool-1', name: 'M', kind: 'material', unit: 'kg', capacityPct: 50 })).status, 400);
      assert.equal(fail(db.portfolio.createSharedResource({ poolId: 'pool-1', name: 'M', kind: 'material', unit: 'kg', availability: [{ start: 0, end: 10, capacityPct: 50 }] })).status, 400);
      assert.equal(fail(db.portfolio.createSharedResource({ poolId: 'pool-1', name: 'M', kind: 'material', unit: 'kg', rateTable: [{ start: 0, end: 10, rate: 2 }] })).status, 400);
      assert.equal(fail(db.portfolio.createSharedResource({ poolId: 'pool-1', name: 'M', kind: 'material', unit: '' })).status, 400);
      // General validations
      assert.equal(fail(db.portfolio.createSharedResource({ poolId: 'pool-1', name: 'X', kind: 'alien', unit: 'h' })).status, 400);
      assert.equal(fail(db.portfolio.createSharedResource({ poolId: 'pool-1', name: 'X', kind: 'person', unit: 'h', capacityPct: 10001 })).status, 400);
      assert.equal(fail(db.portfolio.createSharedResource({ poolId: 'pool-1', name: 'X', kind: 'person', unit: 'h', capacityPct: -1 })).status, 400);
      assert.equal(fail(db.portfolio.createSharedResource({ poolId: 'pool-1', name: 'X', kind: 'person', unit: 'h', calendarId: 'nope' })).status, 400);
      assert.equal(fail(db.portfolio.createSharedResource({ poolId: 'pool-1', name: 'X', kind: 'person', unit: 'h', currency: 'EURO' })).status, 400);
      assert.equal(fail(db.portfolio.createSharedResource({ poolId: 'pool-1', name: 'X', kind: 'person', unit: 'h', availability: [{ start: 10, end: 5, capacityPct: 50 }] })).status, 400);
      assert.equal(fail(db.portfolio.createSharedResource({ poolId: 'pool-1', name: 'X', kind: 'person', unit: 'h', rateTable: [{ start: 0, end: 10, rate: 1 }, { start: 5, end: 20, rate: 2 }] })).status, 400);
      assert.equal(fail(db.portfolio.createSharedResource({ poolId: 'pool-1', name: 'X', kind: 'person', unit: 'h', rate: -2 })).status, 400);
      assert.equal(fail(db.portfolio.createSharedResource({ poolId: 'pool-1', name: 'X', kind: 'person', unit: 'h', skills: [1] })).status, 400);
      assert.equal(fail(db.portfolio.createSharedResource({ poolId: 'pool-1', name: 'X', kind: 'person', unit: 'h', status: 'weird' })).status, 400);
      assert.equal(fail(db.portfolio.createSharedResource({ poolId: 'no-pool', name: 'X', kind: 'person', unit: 'h' })).status, 404);
      assert.equal(fail(db.portfolio.createSharedResource({ poolId: 'pool-1', id: 'sr-ana', name: 'Dup', kind: 'person', unit: 'h' })).code, 'RESOURCE_EXISTS');
      // Default capacity for non-material resources is 100% and stored revision bumps on update.
      const created = db.portfolio.createSharedResource({ id: 'sr-new', poolId: 'pool-1', name: 'Nuevo', kind: 'equipment', unit: 'h' });
      assert.equal(created.ok, true);
      if (created.ok) assert.equal(created.data.resource.capacityPct, 100);
      const stale = db.portfolio.updateSharedResource('sr-ana', { name: 'Otro', expectedRevision: 99 });
      assert.equal(stale.ok, false);
      if (!stale.ok) assert.equal(stale.code, 'STALE_REVISION');
      const upd = db.portfolio.updateSharedResource('sr-ana', { capacityPct: 50, status: 'suspended', availability: [{ start: at(0, 8), end: at(0, 12), capacityPct: 50 }] });
      assert.equal(upd.ok, true);
      if (upd.ok) {
        assert.equal(upd.data.resource.revision, 2);
        assert.equal(upd.data.resource.status, 'suspended');
      }
      // Kind change with existing links of a different kind is rejected.
      const link = db.portfolio.linkLocalResource({ id: 'l-kind', projectId: 'proj-a', localResourceId: 'ra1', poolId: 'pool-1', sharedResourceId: 'sr-bob' });
      assert.equal(link.ok, true);
      const kindChange = db.portfolio.updateSharedResource('sr-bob', { kind: 'equipment' });
      assert.equal(kindChange.ok, false);
      if (!kindChange.ok) assert.equal(kindChange.code, 'KIND_MISMATCH');
      assert.equal(db.portfolio.unlinkResource('l-kind').ok, true);
      // Delete protection while a link references the shared resource.
      const link2 = db.portfolio.linkLocalResource({ id: 'l-prot', projectId: 'proj-a', localResourceId: 'ra1', poolId: 'pool-1', sharedResourceId: 'sr-ana' });
      assert.equal(link2.ok, true);
      assert.equal(fail(db.portfolio.deleteSharedResource('sr-ana', false)).status, 400);
      const del = db.portfolio.deleteSharedResource('sr-ana', true);
      assert.equal(del.ok, false);
      if (!del.ok) assert.equal(del.code, 'REFERENTIAL_INTEGRITY');
      assert.equal(db.portfolio.unlinkResource('l-prot').ok, true);
      // Without links, deletion works and bumps pools revision.
      const revBefore = db.portfolio.getPoolsRevision();
      const deleted = db.portfolio.deleteSharedResource('sr-ana', true);
      assert.equal(deleted.ok, true);
      if (deleted.ok) assert.equal(deleted.data.poolsRevision, revBefore + 1);
      assert.equal(db.portfolio.getSharedResource('sr-ana'), null);
      db.close();
    } finally {
      cleanupDir(dir);
    }
  });
});

describe('CHR-206-C C1 · Enlaces explícitos, linaje, reconciliación y borrado', () => {
  it('aplica autoridad de datos, unicidad, tipos y pertenencia a la cartera', () => {
    const { dir, dbPath } = makeTempDbPath('links');
    try {
      const db = openDb(dbPath);
      seedPortfolio(db);
      // Pool archived state blocks linking.
      db.portfolio.updateSharedResource('sr-steel', { status: 'archived' });
      const arch = db.portfolio.linkLocalResource({ id: 'l-arch', projectId: 'proj-a', localResourceId: 'ra-mat', sharedResourceId: 'sr-steel' });
      assert.equal(arch.ok, false);
      if (!arch.ok) assert.equal(arch.code, 'SHARED_ARCHIVED');
      // Kind mismatch: local person vs shared material.
      const mis = db.portfolio.linkLocalResource({ id: 'l-mis', projectId: 'proj-a', localResourceId: 'ra1', sharedResourceId: 'sr-steel' });
      assert.equal(mis.ok, false);
      if (!mis.ok) assert.equal(mis.code, 'KIND_MISMATCH');
      // Project outside the pool portfolio cannot link.
      const outside = db.portfolio.linkLocalResource({ id: 'l-out', projectId: 'proj-c', localResourceId: 'rc1', sharedResourceId: 'sr-bob' });
      assert.equal(outside.ok, false);
      if (!outside.ok) assert.equal(outside.code, 'PROJECT_NOT_IN_PORTFOLIO');
      // Missing local resource / shared resource / project.
      assert.equal(db.portfolio.linkLocalResource({ id: 'l-x', projectId: 'proj-a', localResourceId: 'nope', sharedResourceId: 'sr-bob' }).ok, false);
      assert.equal(fail(db.portfolio.linkLocalResource({ id: 'l-x2', projectId: 'proj-a', localResourceId: 'ra1', sharedResourceId: 'nope' })).status, 404);
      assert.equal(fail(db.portfolio.linkLocalResource({ id: 'l-x3', projectId: 'proj-z', localResourceId: 'ra1', sharedResourceId: 'sr-bob' })).status, 404);
      assert.equal(db.portfolio.linkLocalResource({ id: 'l-x4', projectId: 'proj-a', localResourceId: 'ra1', sharedResourceId: 'sr-bob', poolId: 'pool-2' }).ok, false);
      // Valid link.
      const ok = db.portfolio.linkLocalResource({ id: 'l1', projectId: 'proj-a', localResourceId: 'ra1', poolId: 'pool-1', sharedResourceId: 'sr-bob', localLabel: 'Beto (vista local)' });
      assert.equal(ok.ok, true);
      if (ok.ok) {
        assert.equal(ok.data.link.status, 'valid');
        assert.equal(ok.data.link.localLabel, 'Beto (vista local)');
        assert.ok(ok.data.link.projectLineage);
      }
      // Duplicate (same local or same shared in the same project) is rejected.
      const dupLocal = db.portfolio.linkLocalResource({ id: 'l2', projectId: 'proj-a', localResourceId: 'ra1', sharedResourceId: 'sr-steel' });
      assert.equal(dupLocal.ok, false);
      if (!dupLocal.ok) assert.equal(dupLocal.code, 'DUPLICATE_LINK');
      const dupShared = db.portfolio.linkLocalResource({ id: 'l3', projectId: 'proj-a', localResourceId: 'ra-mat', sharedResourceId: 'sr-bob' });
      assert.equal(dupShared.ok, false);
      if (!dupShared.ok) assert.equal(dupShared.code, 'DUPLICATE_LINK');
      // Another project may use the same shared resource: capacity is counted once globally.
      const other = db.portfolio.linkLocalResource({ id: 'l-b', projectId: 'proj-b', localResourceId: 'rb1', sharedResourceId: 'sr-bob' });
      assert.equal(other.ok, true);
      // Different projects are independent: they may reuse local ids and link the same shared resource.
      assert.equal(db.portfolio.listResourceLinks({ projectId: 'proj-a' }).length, 1);

      // Suspending and reactivating a link respects shared status.
      const susp = db.portfolio.updateResourceLink('l1', { status: 'suspended', expectedRevision: 1 });
      assert.equal(susp.ok, true);
      db.portfolio.updateSharedResource('sr-bob', { status: 'suspended' });
      const react = db.portfolio.updateResourceLink('l1', { status: 'valid' });
      assert.equal(react.ok, false);
      if (!react.ok) assert.equal(react.code, 'SHARED_INACTIVE');
      db.portfolio.updateSharedResource('sr-bob', { status: 'active' });
      // Reactivation with a shared resource of another kind is rejected.
      const steelActive = db.portfolio.updateSharedResource('sr-steel', { status: 'active' });
      assert.equal(steelActive.ok, true);
      // Reassignment to another shared in the same pool keeps local identity; to another pool is rejected.
      const otherPool = db.portfolio.createPool({ id: 'pool-x', portfolioId: 'pf-1', name: 'Otro pool' });
      assert.equal(otherPool.ok, true);
      const otherShared = db.portfolio.createSharedResource({ id: 'sr-x', poolId: 'pool-x', name: 'Persona X', kind: 'person', unit: 'h' });
      assert.equal(otherShared.ok, true);
      const crossPool = db.portfolio.updateResourceLink('l1', { reassignSharedResourceId: 'sr-x' });
      assert.equal(crossPool.ok, false);
      if (!crossPool.ok) assert.equal(crossPool.code, 'POOL_MISMATCH');
      const reassignKind = db.portfolio.updateResourceLink('l1', { status: 'valid', reassignSharedResourceId: 'sr-steel' });
      assert.equal(reassignKind.ok, false);
      if (!reassignKind.ok) assert.equal(reassignKind.code, 'KIND_MISMATCH');
      const reassign = db.portfolio.updateResourceLink('l1', { status: 'valid', reassignSharedResourceId: 'sr-ana' });
      assert.equal(reassign.ok, true);
      if (reassign.ok) assert.equal(reassign.data.link.localResourceId, 'ra1');
      // Assigning sr-bob to l1 again would collide with l-b? No: different project, so it is allowed.
      // Unlink only removes the link: local resource and project stay intact.
      const beforeProjectRevision = db.getProjectState('proj-a')!.revision;
      const unlinked = db.portfolio.unlinkResource('l1');
      assert.equal(unlinked.ok, true);
      assert.equal(db.getProjectState('proj-a')!.revision, beforeProjectRevision);
      assert.ok(db.getProject('proj-a')!.professionalPlan!.resources.some((r) => r.id === 'ra1'));
      assert.equal(db.portfolio.listResourceLinks({ projectId: 'proj-a' }).length, 0);
      // Deleting the project marks its links broken (and keeps them for history).
      const del = db.deleteProject('proj-b', 'test');
      assert.equal(del, true);
      const broken = db.portfolio.getResourceLink('l-b');
      assert.ok(broken);
      assert.equal(broken!.status, 'broken');
      assert.ok(broken!.statusReason);
      // Reconcile is idempotent and keeps the broken reason stable.
      const rec1 = db.portfolio.reconcileResourceLinks();
      assert.equal(rec1.updated, 0);
      db.close();
    } finally {
      cleanupDir(dir);
    }
  });

  it('detecta enlaces obsoletos por linaje, rotos por recurso local ausente y exige reconfirmación', () => {
    const { dir, dbPath } = makeTempDbPath('lineage');
    try {
      const db = openDb(dbPath);
      seedPortfolio(db);
      const linked = db.portfolio.linkLocalResource({ id: 'l1', projectId: 'proj-a', localResourceId: 'ra1', sharedResourceId: 'sr-bob' });
      assert.equal(linked.ok, true);

      // Simulate a restore/replace changing project lineage.
      const raw = openRaw(dbPath);
      raw.prepare("UPDATE projects SET lineage = 'restored-lineage' WHERE id = 'proj-a'").run();
      raw.close();
      const rec = db.portfolio.reconcileResourceLinks();
      assert.equal(rec.updated, 1);
      const stale = db.portfolio.getResourceLink('l1')!;
      assert.equal(stale.status, 'stale');
      // Reconcile again does not churn revisions.
      const revBefore = db.portfolio.getResourceLinksRevision();
      assert.equal(db.portfolio.reconcileResourceLinks().updated, 0);
      assert.equal(db.portfolio.getResourceLinksRevision(), revBefore);
      // Reactivating without explicit reconfirmation is blocked.
      const noConfirm = db.portfolio.updateResourceLink('l1', { status: 'valid' });
      assert.equal(noConfirm.ok, false);
      if (!noConfirm.ok) assert.equal(noConfirm.code, 'LINEAGE_MISMATCH');
      // Suspended links are not auto-touched by reconcile.
      const susp = db.portfolio.updateResourceLink('l1', { status: 'suspended' });
      assert.equal(susp.ok, true);
      assert.equal(db.portfolio.reconcileResourceLinks().updated, 0);
      // Manual reconfirmation with stale payload still blocked without reconfirmLineage; explicit reconfirm succeeds.
      const confirmed = db.portfolio.updateResourceLink('l1', { status: 'valid', reconfirmLineage: true });
      assert.equal(confirmed.ok, true);
      if (confirmed.ok) {
        assert.equal(confirmed.data.link.status, 'valid');
        assert.equal(confirmed.data.link.projectLineage, 'restored-lineage');
      }

      // Removing the local resource from the project breaks the link on reconcile.
      const proj = db.getProject('proj-a')!;
      const updated = db.upsertProject({
        ...proj,
        professionalPlan: {
          ...proj.professionalPlan!,
          resources: proj.professionalPlan!.resources.filter((r) => r.id !== 'ra1'),
        },
      });
      assert.ok(updated);
      assert.equal(db.portfolio.reconcileResourceLinks().updated, 1);
      const broken = db.portfolio.getResourceLink('l1')!;
      assert.equal(broken.status, 'broken');
      assert.match(broken.statusReason ?? '', /recurso local/i);
      const react = db.portfolio.updateResourceLink('l1', { status: 'valid', reconfirmLineage: true });
      assert.equal(react.ok, false);
      if (!react.ok) assert.equal(react.code, 'BROKEN_LINK');
      // A link cannot be reactivated after its project is deleted.
      db.deleteProject('proj-a', 'test');
      db.portfolio.reconcileResourceLinks();
      const reactDeleted = db.portfolio.updateResourceLink('l1', { status: 'valid', reconfirmLineage: true });
      assert.equal(reactDeleted.ok, false);
      if (!reactDeleted.ok) assert.equal(reactDeleted.code, 'BROKEN_LINK');
      db.close();
    } finally {
      cleanupDir(dir);
    }
  });

  it('promueve un recurso local al pool y crea referencias locales de forma atómica', () => {
    const { dir, dbPath } = makeTempDbPath('promote');
    try {
      const db = openDb(dbPath);
      seedPortfolio(db);
      const projRevisionBefore = db.getProjectState('proj-a')!.revision;
      const poolsRevBefore = db.portfolio.getPoolsRevision();
      const sharedCountBefore = db.portfolio.listSharedResources().length;
      const promoted = db.portfolio.promoteLocalResource({
        projectId: 'proj-a', localResourceId: 'ra1', poolId: 'pool-1', id: 'sr-promoted', linkId: 'l-promoted',
      });
      assert.equal(promoted.ok, true, promoted.ok ? '' : promoted.error);
      if (promoted.ok) {
        const sr = promoted.data.resource;
        assert.equal(sr.origin, 'promoted');
        assert.equal(sr.originRef, JSON.stringify(['promoted', 'proj-a', 'ra1']));
        assert.equal(sr.kind, 'person');
        assert.equal(sr.capacityPct, 100);
        assert.equal(sr.rate, 20);
        assert.equal(sr.costPerUnit, 5);
        assert.equal(sr.unit, 'h');
        assert.equal(sr.code, 'RA1');
        assert.equal(sr.category, 'Oficina');
        assert.equal(sr.owner, 'Ana');
        // The project calendar is NOT copied to the pool: explicit warning + pool main calendar (null).
        assert.equal(sr.calendarId, null);
        assert.deepEqual(sr.availability, []);
        assert.equal(sr.currency, null);
        assert.equal(promoted.data.warnings.length, 1);
        assert.match(promoted.data.warnings[0]!, /calendario/i);
        assert.equal(promoted.data.link.status, 'valid');
        assert.equal(promoted.data.poolsRevision, poolsRevBefore + 1);
      }
      // The local project payload (identity, assignments) is untouched by promotion.
      assert.equal(db.getProjectState('proj-a')!.revision, projRevisionBefore);
      assert.ok(db.getProject('proj-a')!.professionalPlan!.resources.some((r) => r.id === 'ra1'));

      // Re-promoting the same local resource fails and rolls back: no phantom shared resource is created.
      const poolsRevAfter = db.portfolio.getPoolsRevision();
      const again = db.portfolio.promoteLocalResource({ projectId: 'proj-a', localResourceId: 'ra1', poolId: 'pool-1', id: 'sr-ghost' });
      assert.equal(again.ok, false);
      if (!again.ok) assert.equal(again.code, 'DUPLICATE_LINK');
      assert.equal(db.portfolio.getSharedResource('sr-ghost'), null);
      assert.equal(db.portfolio.getPoolsRevision(), poolsRevAfter);
      assert.equal(db.portfolio.listSharedResources().length, sharedCountBefore + 1);
      // Promotion from a project outside the pool portfolio is rejected atomically.
      const outside = db.portfolio.promoteLocalResource({ projectId: 'proj-c', localResourceId: 'rc1', poolId: 'pool-1', id: 'sr-ghost2' });
      assert.equal(outside.ok, false);
      if (!outside.ok) assert.equal(outside.code, 'PROJECT_NOT_IN_PORTFOLIO');
      assert.equal(db.portfolio.getSharedResource('sr-ghost2'), null);

      // Create local reference to an existing shared resource.
      const projRev2 = db.getProjectState('proj-b')!.revision;
      const ref = db.portfolio.createLocalResourceReference({
        projectId: 'proj-b', sharedResourceId: 'sr-ana', localResourceId: 'rb-ana', expectedRevision: projRev2, linkId: 'l-ref',
      });
      assert.equal(ref.ok, true, ref.ok ? '' : ref.error);
      if (ref.ok) {
        assert.equal(ref.data.revision, projRev2 + 1);
        assert.equal(ref.data.link.status, 'valid');
        const projection = ref.data.project.professionalPlan!.resources.find((r) => r.id === 'rb-ana')!;
        assert.equal(projection.kind, 'person');
        assert.equal(projection.calendarId, null);
        assert.equal(projection.capacityPct, 80);
        assert.equal(projection.scope, 'shared-candidate');
        assert.equal(projection.rate, 30);
        assert.equal(projection.costPerUnit, 4);
        assert.deepEqual(projection.skills, ['angular']);
        // Extended metadata (code/category/owner/skills/costPerUnit) is projected as-is, so the plan moves to v6.
        assert.equal(ref.data.project.professionalPlan!.engine, 'working-minutes/v6');
      }
      // Stale revision is rejected without changes.
      const stale = db.portfolio.createLocalResourceReference({
        projectId: 'proj-b', sharedResourceId: 'sr-steel', localResourceId: 'rb-steel', expectedRevision: projRev2,
      });
      assert.equal(stale.ok, false);
      if (!stale.ok) assert.equal(stale.code, 'STALE_REVISION');
      assert.equal(db.getProjectState('proj-b')!.revision, projRev2 + 1);
      // Duplicate shared in the same project is rejected.
      const dupShared = db.portfolio.createLocalResourceReference({
        projectId: 'proj-b', sharedResourceId: 'sr-ana', localResourceId: 'rb-other',
      });
      assert.equal(dupShared.ok, false);
      if (!dupShared.ok) assert.equal(dupShared.code, 'DUPLICATE_LINK');
      // Archived shared cannot be referenced.
      db.portfolio.updateSharedResource('sr-steel', { status: 'archived' });
      const archived = db.portfolio.createLocalResourceReference({
        projectId: 'proj-b', sharedResourceId: 'sr-steel', localResourceId: 'rb-steel',
      });
      assert.equal(archived.ok, false);
      if (!archived.ok) assert.equal(archived.code, 'SHARED_ARCHIVED');
      // Atomic rollback: an invalid link id fails AFTER the project update; the project must be unchanged.
      const revBeforeFail = db.getProjectState('proj-b')!.revision;
      const fail = db.portfolio.createLocalResourceReference({
        projectId: 'proj-b', sharedResourceId: 'sr-bob', localResourceId: 'rb-bob', linkId: 'bad id!',
      });
      assert.equal(fail.ok, false);
      assert.equal(db.getProjectState('proj-b')!.revision, revBeforeFail);
      assert.equal(db.getProject('proj-b')!.professionalPlan!.resources.some((r) => r.id === 'rb-bob'), false);
      // Project outside portfolio rejected.
      const outsideRef = db.portfolio.createLocalResourceReference({
        projectId: 'proj-c', sharedResourceId: 'sr-bob', localResourceId: 'rc-bob',
      });
      assert.equal(outsideRef.ok, false);
      if (!outsideRef.ok) assert.equal(outsideRef.code, 'PROJECT_NOT_IN_PORTFOLIO');
      db.close();
    } finally {
      cleanupDir(dir);
    }
  });
});

describe('CHR-206-C C1 · Export/import de pools y enlaces', () => {
  it('exporta con integridad, reimporta identidades y aplica colisiones y referencias ausentes con honestidad', () => {
    const { dir, dbPath } = makeTempDbPath('interop');
    const { dir: dir2, dbPath: dbPath2 } = makeTempDbPath('interop2');
    try {
      const src = openDb(dbPath);
      seedPortfolio(src);
      const g = src.portfolio.createPoolGroup({ id: 'g1', poolId: 'pool-1', name: 'Equipo' });
      assert.equal(g.ok, true);
      const upd = src.portfolio.updateSharedResource('sr-ana', { groupId: 'g1', availability: [{ start: at(0, 8), end: at(0, 12), capacityPct: 50 }] });
      assert.equal(upd.ok, true);
      const l1 = src.portfolio.linkLocalResource({ id: 'l1', projectId: 'proj-a', localResourceId: 'ra1', sharedResourceId: 'sr-ana', localLabel: 'Ana local' });
      assert.equal(l1.ok, true);
      const l2 = src.portfolio.linkLocalResource({ id: 'l2', projectId: 'proj-b', localResourceId: 'rb1', sharedResourceId: 'sr-bob' });
      assert.equal(l2.ok, true);
      const lSusp = src.portfolio.linkLocalResource({ id: 'l-susp', projectId: 'proj-a', localResourceId: 'ra-mat', sharedResourceId: 'sr-steel' });
      assert.equal(lSusp.ok, true);
      src.portfolio.updateResourceLink('l-susp', { status: 'suspended', notes: 'en pausa' });

      const pkg = src.portfolio.exportPackage({ mode: 'full' });
      assert.equal(pkg.schema, 'chronos-portfolio/v1');
      assert.equal(pkg.manifest.sharedPoolsReserved, false);
      assert.equal(pkg.manifest.sharedResourcePoolCount, 1);
      assert.equal(pkg.manifest.sharedResourceCount, 3);
      assert.equal(pkg.manifest.resourceLinkCount, 3);
      assert.equal(pkg.resourcePools!.length, 1);
      assert.equal(pkg.sharedResources!.length, 3);
      assert.equal(pkg.poolResourceGroups!.length, 1);
      assert.equal(pkg.resourceLinks!.length, 3);

      // A package without pools keeps the legacy reserved flag for backward compatibility.
      const { dir: dirEmpty, dbPath: dbEmpty } = makeTempDbPath('interop-empty');
      const emptyDb = openDb(dbEmpty);
      emptyDb.portfolio.createPortfolio({ id: 'pf-e', name: 'Vacía' });
      const emptyPkg = emptyDb.portfolio.exportPackage({ mode: 'structure-only' });
      assert.equal(emptyPkg.manifest.sharedPoolsReserved, true);
      assert.equal(emptyPkg.resourcePools!.length, 0);
      emptyDb.close();
      cleanupDir(dirEmpty);

      // Tampered integrity is rejected.
      const tampered = JSON.parse(JSON.stringify(pkg)) as PortfolioExportPackage;
      tampered.sharedResources![0] = { ...(tampered.sharedResources![0] as Record<string, unknown>), capacityPct: 999 };
      const reject = src.portfolio.importPackage(tampered, { conflict: 'skip', confirm: true });
      assert.equal(reject.ok, false);
      // Confirmation is mandatory.
      assert.equal(fail(src.portfolio.importPackage(pkg, { conflict: 'skip', confirm: false })).status, 400);

      // Partial export (only pf-1 includes its pools; filtering excludes other portfolios' pools).
      const pf2 = src.portfolio.createPortfolio({ id: 'pf-2', name: 'Cartera Dos' });
      assert.equal(pf2.ok, true);
      const pool2 = src.portfolio.createPool({ id: 'pool-2', portfolioId: 'pf-2', name: 'Pool Dos' });
      assert.equal(pool2.ok, true);
      const sr2 = src.portfolio.createSharedResource({ id: 'sr-2', poolId: 'pool-2', name: 'Solo dos', kind: 'person', unit: 'h' });
      assert.equal(sr2.ok, true);
      const partial = src.portfolio.exportPackage({ mode: 'full', portfolioIds: ['pf-1'] });
      assert.equal(partial.resourcePools!.length, 1);
      assert.deepEqual((partial.resourcePools![0] as { id: string }).id, 'pool-1');

      // Import into a fresh DB.
      const dst = openDb(dbPath2);
      const res = dst.portfolio.importPackage(pkg, { conflict: 'skip', confirm: true });
      assert.equal(res.ok, true, res.ok ? '' : res.error);
      if (res.ok) {
        assert.equal(res.data.importedPortfolios, 1);
        // Only portfolio members travel in the package (proj-a, proj-b); proj-c stays outside.
        assert.equal(res.data.importedProjects, 2);
        assert.equal(res.data.importedPools, 1);
        assert.equal(res.data.importedPoolGroups, 1);
        assert.equal(res.data.importedSharedResources, 3);
        assert.equal(res.data.importedResourceLinks, 3);
        assert.deepEqual(res.data.warnings, []);
      }
      assert.equal(dst.portfolio.getPool('pool-1')!.calendars.length, 2);
      assert.equal(dst.portfolio.getPool('pool-1')!.timeZone, 'Europe/Madrid');
      const ana = dst.portfolio.getSharedResource('sr-ana')!;
      assert.equal(ana.groupId, 'g1');
      // Base capacity stays 80 %; the 50 % figure lives in the temporal availability band.
      assert.equal(ana.capacityPct, 80);
      assert.equal(ana.availability.length, 1);
      assert.equal(ana.availability[0]!.capacityPct, 50);
      assert.equal(ana.currency, 'EUR');
      const restoredL1 = dst.portfolio.getResourceLink('l1')!;
      assert.equal(restoredL1.status, 'valid');
      assert.equal(restoredL1.localLabel, 'Ana local');
      assert.equal(dst.portfolio.getResourceLink('l-susp')!.status, 'suspended');
      assert.equal(dst.portfolio.getResourceLink('l-susp')!.notes, 'en pausa');
      // Pool RBS was restored.
      assert.ok(dst.portfolio.getPoolRbs('pool-1')!.some((n) => n.kind === 'group' && n.id === 'g1' && n.resourceCount === 1));
      // Re-import with skip: everything is skipped with visible warnings and no duplicates.
      const skipped = dst.portfolio.importPackage(pkg, { conflict: 'skip', confirm: true });
      assert.equal(skipped.ok, true);
      if (skipped.ok) {
        assert.equal(skipped.data.importedPools, 0);
        assert.equal(skipped.data.importedSharedResources, 0);
        assert.equal(skipped.data.importedResourceLinks, 0);
        assert.ok(skipped.data.warnings.length >= 1);
      }
      assert.equal(dst.portfolio.listPools().length, 1);
      assert.equal(dst.portfolio.listSharedResources().length, 3);
      // Re-import with replace updates in place without duplicating.
      const replaced = dst.portfolio.importPackage(pkg, { conflict: 'replace', confirm: true });
      assert.equal(replaced.ok, true);
      if (replaced.ok) {
        assert.equal(replaced.data.importedSharedResources, 3);
        assert.equal(replaced.data.importedResourceLinks, 3);
      }
      assert.equal(dst.portfolio.listSharedResources().length, 3);
      assert.equal(dst.portfolio.listResourceLinks().length, 3);
      dst.close();

      // Honest remapping on a destination with a different physical shape:
      // - project lineage differs => link becomes stale
      const { dir: dir3, dbPath: dbPath3 } = makeTempDbPath('interop3');
      const dst3 = openDb(dbPath3);
      const r3 = dst3.portfolio.importPackage(pkg, { conflict: 'skip', confirm: true });
      assert.equal(r3.ok, true);
      const raw3 = openRaw(dbPath3);
      raw3.prepare("UPDATE projects SET lineage = 'otra-lineage' WHERE id = 'proj-b'").run();
      raw3.close();
      // Re-import (replace) with exported lineage => link l2 is remapped as stale, never redirected.
      const r4 = dst3.portfolio.importPackage(pkg, { conflict: 'replace', confirm: true });
      assert.equal(r4.ok, true);
      assert.equal(dst3.portfolio.getResourceLink('l2')!.status, 'stale');
      assert.equal(dst3.portfolio.getResourceLink('l1')!.status, 'valid');
      dst3.close();

      // Package that omits the pools but keeps resources/links (edited + re-signed):
      // nothing is invented; resources and links are skipped with explicit warnings.
      const { dir: dir4, dbPath: dbPath4 } = makeTempDbPath('interop4');
      const dst4 = openDb(dbPath4);
      const bodyWithoutPools = JSON.parse(JSON.stringify(pkg)) as Record<string, unknown>;
      delete bodyWithoutPools.integrity;
      bodyWithoutPools.resourcePools = [];
      bodyWithoutPools.poolResourceGroups = [];
      const r5 = dst4.portfolio.importPackage(resign(bodyWithoutPools), { conflict: 'skip', confirm: true });
      assert.equal(r5.ok, true, r5.ok ? '' : r5.error);
      if (r5.ok) {
        assert.equal(r5.data.importedPools, 0);
        assert.equal(r5.data.importedSharedResources, 0);
        assert.equal(r5.data.importedPoolGroups, 0);
        assert.equal(r5.data.importedResourceLinks, 0);
        assert.ok(r5.data.warnings.some((w) => /pool/i.test(w)));
      }
      assert.equal(dst4.portfolio.listPools().length, 0);
      assert.equal(dst4.portfolio.listSharedResources().length, 0);
      dst4.close();
      cleanupDir(dir4);
      cleanupDir(dir3);
      src.close();
    } finally {
      cleanupDir(dir);
      cleanupDir(dir2);
    }
  });
});
