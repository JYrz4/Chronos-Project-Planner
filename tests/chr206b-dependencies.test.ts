// CHR-206-B: Persistent external dependencies, SQLite schema v3 migration, global cycle detection,
// non-mutating multi-project proposals, atomic coordinated apply/undo, and package import/export.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { createQuickGanttProject } from '../engine/demoData.js';
import { detectGlobalCycle, type MultiProjectInputProject } from '../engine/portfolio-scheduler.js';
import type { ExternalDependencyRecord, PortfolioExportPackage } from '../engine/portfolio-types.js';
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

function makeTempDbPath(name: string): { dir: string; dbPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `chr206b-${name}-`));
  return { dir, dbPath: path.join(dir, 'chronos.sqlite') };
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
  calendars?: MinuteCalendar[];
  calendarId?: string;
  resources?: MinuteResource[];
  backward?: ProfessionalPlan['backward'];
}

function seedProject(db: ChronosDatabase, id: string, name: string, spec: SeedSpec): ChronosProject {
  const tz = spec.timeZone ?? 'UTC';
  const civil = spec.civilStart ?? '2026-01-05T08:00';
  const base = createMinuteProject(name, civil, tz);
  const plan: ProfessionalPlan = {
    ...base.professionalPlan!,
    timeZone: tz,
    start: new ProjectClock(tz).parseLocal(civil),
    calendars: spec.calendars ?? [cal8()],
    calendarId: spec.calendarId ?? (spec.calendars?.[0]?.id ?? 'cal8'),
    tasks: spec.tasks,
    dependencies: spec.dependencies ?? [],
    resources: spec.resources ?? [],
  };
  if (spec.backward) plan.backward = spec.backward;
  const project: ChronosProject = { ...base, id, code: id.toUpperCase(), name, professionalPlan: plan };
  const validation = validateProjectPayload(project);
  assert.equal(validation.ok, true, validation.ok ? '' : validation.errors.join(' | '));
  return db.upsertProject(project);
}

function seedPair(db: ChronosDatabase) {
  const a = seedProject(db, 'proj-a', 'Proyecto Alfa', {
    tasks: [mt('a1', 240), mt('a2', 240)],
    dependencies: [{ id: 'da', predecessorId: 'a1', successorId: 'a2', type: 'FS', lag: 0, basis: 'working' }],
  });
  const b = seedProject(db, 'proj-b', 'Proyecto Beta', {
    tasks: [mt('b1', 240), mt('b2', 240)],
    dependencies: [{ id: 'db', predecessorId: 'b1', successorId: 'b2', type: 'FS', lag: 0, basis: 'working' }],
  });
  return { a, b };
}

function inputFromDb(db: ChronosDatabase): MultiProjectInputProject[] {
  return db.listProjects().map((project) => {
    const state = db.getProjectState(project.id)!;
    return { projectId: project.id, revision: state.revision, lineage: state.lineage, project };
  });
}

describe('CHR-206-B · Esquema SQLite aditivo v2 → v3', () => {
  it('migra una base v2 existente a v3 de forma idempotente, conserva datos y rechaza versiones futuras', () => {
    const { dir, dbPath } = makeTempDbPath('schema-v3');
    try {
      const db = new ChronosDatabase(dbPath);
      seedPair(db);
      assert.equal(db.portfolio.createPortfolio({ id: 'pf-mig', name: 'Cartera migrada' }).ok, true);
      db.close();

      // Downgrade the physical file to a genuine v2 shape: no external dependency or undo tables.
      const raw = new DatabaseSync(dbPath);
      raw.exec('DROP TABLE external_dependencies; DROP TABLE coordinated_undo_log;');
      raw.prepare("DELETE FROM schema_meta WHERE key = 'external_links_revision'").run();
      raw.prepare("UPDATE schema_meta SET value = '2' WHERE key = 'schema_version'").run();
      raw.close();

      const migrated = new ChronosDatabase(dbPath);
      assert.equal(migrated.portfolio.getSchemaVersion(), PORTFOLIO_SCHEMA_VERSION);
      assert.equal(PORTFOLIO_SCHEMA_VERSION, 4);
      assert.equal(migrated.portfolio.getTree().portfolios.length, 1);
      assert.equal(migrated.listProjects().length, 2);
      // Idempotent re-run
      migrated.portfolio.ensureSchema();
      assert.equal(migrated.portfolio.getSchemaVersion(), 4);
      assert.equal(migrated.portfolio.getExternalLinksRevision(), 1);
      migrated.close();

      const reopened = new ChronosDatabase(dbPath);
      assert.equal(reopened.portfolio.getSchemaVersion(), PORTFOLIO_SCHEMA_VERSION);
      reopened.close();

      const check = new DatabaseSync(dbPath);
      const tables = check.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => String(row.name));
      assert.ok(tables.includes('external_dependencies'));
      assert.ok(tables.includes('coordinated_undo_log'));
      const indexes = check.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'external_dependencies'").all().map((row) => String(row.name));
      for (const expected of ['idx_ext_deps_source', 'idx_ext_deps_target', 'idx_ext_deps_status']) {
        assert.ok(indexes.includes(expected), `falta índice ${expected}`);
      }
      // CHECK constraints enforced by SQLite itself
      const insert = check.prepare(
        `INSERT INTO external_dependencies (id, source_project_id, source_task_id, target_project_id, target_task_id, type, lag_minutes, lag_basis, lag_calendar, status, created_at, updated_at, revision)
         VALUES (?, 'proj-a', 'a1', 'proj-b', 'b1', ?, 0, ?, ?, ?, 't', 't', 1)`,
      );
      assert.throws(() => insert.run('bad-type', 'XX', 'working', 'source', 'valid'), /CHECK/);
      assert.throws(() => insert.run('bad-basis', 'FS', 'calendar', 'source', 'valid'), /CHECK/);
      assert.throws(() => insert.run('bad-cal', 'FS', 'working', 'both', 'valid'), /CHECK/);
      assert.throws(() => insert.run('bad-status', 'FS', 'working', 'source', 'paused'), /CHECK/);

      // Future incompatible schema versions are rejected cleanly
      check.prepare("UPDATE schema_meta SET value = ? WHERE key = 'schema_version'").run(String(PORTFOLIO_SCHEMA_VERSION + 1));
      check.close();
      assert.throws(() => new ChronosDatabase(dbPath), /esquema v5/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('CHR-206-B · Dependencias externas persistentes: CRUD, validación y ciclos globales', () => {
  it('valida origen, destino, tipo, desfase, base, calendario y duplicados; conserva revisión e historial', () => {
    const { dir, dbPath } = makeTempDbPath('crud');
    const db = new ChronosDatabase(dbPath);
    try {
      seedPair(db);
      seedProject(db, 'proj-sum', 'Proyecto Resumen', {
        tasks: [mt('sum', 0), mt('child', 240, { parentId: 'sum' })],
      });
      seedProject(db, 'proj-c', 'Proyecto Gamma', { tasks: [mt('c1', 120)] });
      const legacy = createQuickGanttProject('Legacy', '2026-06-01', [{ title: 'Día', durationDays: 2 }]);
      db.upsertProject({ ...legacy, id: 'proj-legacy', name: 'Legacy' });

      const base = { sourceProjectId: 'proj-a', sourceTaskId: 'a2', targetProjectId: 'proj-b', targetTaskId: 'b1' };
      const create = (extra: Record<string, unknown>) => db.portfolio.createExternalDependency({ ...base, ...extra });

      // Same-project links must live inside the project plan
      const sameProject = create({ sourceProjectId: 'proj-a', sourceTaskId: 'a1', targetProjectId: 'proj-a', targetTaskId: 'a2' });
      assert.equal(sameProject.ok, false);
      if (!sameProject.ok) assert.match(sameProject.error, /mismo proyecto/);
      const missingProject = create({ targetProjectId: 'ghost' });
      assert.equal(missingProject.ok, false);
      if (!missingProject.ok) assert.equal(missingProject.status, 404);
      assert.equal(create({ targetTaskId: 'nope' }).ok, false);
      assert.equal(create({ targetProjectId: 'proj-sum', targetTaskId: 'sum' }).ok, false);
      const legacyRes = create({ targetProjectId: 'proj-legacy', targetTaskId: 'x' });
      assert.equal(legacyRes.ok, false);
      if (!legacyRes.ok) assert.equal(legacyRes.code, 'UNSUPPORTED_ENGINE');
      assert.equal(create({ type: 'XX' }).ok, false);
      assert.equal(create({ lagMinutes: 1.5 }).ok, false);
      assert.equal(create({ lagMinutes: 9_999_999 }).ok, false);
      assert.equal(create({ lagBasis: 'calendar' }).ok, false);
      assert.equal(create({ lagCalendar: 'both' }).ok, false);
      assert.equal(create({ status: 'stale' }).ok, false);
      assert.equal(create({ status: 'broken' }).ok, false);
      assert.equal(db.portfolio.listExternalDependencies().length, 0);

      const rev0 = db.portfolio.getExternalLinksRevision();
      const first = db.portfolio.createExternalDependency({ ...base, id: 'xd-1', type: 'FS', lagMinutes: 120, lagBasis: 'working', lagCalendar: 'source', notes: 'Vínculo inicial' });
      assert.equal(first.ok, true, first.ok ? '' : first.error);
      if (!first.ok) return;
      assert.equal(first.data.dependency.revision, 1);
      assert.equal(first.data.dependency.status, 'valid');
      assert.equal(first.data.dependency.sourceProjectLineage, db.getProjectState('proj-a')!.lineage);
      assert.equal(first.data.dependency.targetProjectLineage, db.getProjectState('proj-b')!.lineage);
      assert.equal(first.data.externalLinksRevision, rev0 + 1);
      assert.equal(db.portfolio.getExternalDependency('xd-1')?.lagMinutes, 120);

      // Identical tuple rejected; same tuple with another type is a distinct link
      const duplicate = create({ id: 'xd-dup', type: 'FS' });
      assert.equal(duplicate.ok, false);
      if (!duplicate.ok) assert.equal(duplicate.code, 'DUPLICATE_LINK');
      const otherType = create({ id: 'xd-ss', type: 'SS' });
      assert.equal(otherType.ok, true, otherType.ok ? '' : otherType.error);
      assert.equal(db.portfolio.listExternalDependencies({ projectId: 'proj-b' }).length, 2);
      assert.equal(db.portfolio.listExternalDependencies({ status: 'valid' }).length, 2);
      assert.equal(db.portfolio.deleteExternalDependency('xd-ss').ok, true);

      // Optimistic revision check
      const stale = db.portfolio.updateExternalDependency('xd-1', { expectedRevision: 99, notes: 'no' });
      assert.equal(stale.ok, false);
      if (!stale.ok) assert.equal(stale.code, 'STALE_REVISION');
      const revBeforeUpdate = db.portfolio.getExternalLinksRevision();
      const updated = db.portfolio.updateExternalDependency('xd-1', { expectedRevision: 1, type: 'FF', lagMinutes: -60, lagBasis: 'elapsed', lagCalendar: 'target', notes: 'Ajuste' });
      assert.equal(updated.ok, true, updated.ok ? '' : updated.error);
      if (updated.ok) {
        assert.equal(updated.data.dependency.type, 'FF');
        assert.equal(updated.data.dependency.lagMinutes, -60);
        assert.equal(updated.data.dependency.revision, 2);
        assert.equal(updated.data.externalLinksRevision, revBeforeUpdate + 1);
      }

      assert.equal(db.portfolio.deleteExternalDependency('xd-missing').ok, false);
      const deleted = db.portfolio.deleteExternalDependency('xd-1');
      assert.equal(deleted.ok, true);
      assert.equal(db.portfolio.getExternalDependency('xd-1'), null);
      assert.equal(db.portfolio.listExternalDependencies().length, 0);

      const actions = db.portfolio.listHistory(50).map((entry) => entry.action);
      assert.ok(actions.includes('create-external-dependency'));
      assert.ok(actions.includes('delete-external-dependency'));
      db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rechaza ciclos globales (externos e internos) con traza legible y permite suspender enlaces', () => {
    const { dir, dbPath } = makeTempDbPath('cycles');
    const db = new ChronosDatabase(dbPath);
    try {
      seedPair(db);
      const l1 = db.portfolio.createExternalDependency({
        id: 'xd-a-b', sourceProjectId: 'proj-a', sourceTaskId: 'a2', targetProjectId: 'proj-b', targetTaskId: 'b1', type: 'FS',
      });
      assert.equal(l1.ok, true, l1.ok ? '' : l1.error);
      const revBefore = db.portfolio.getExternalLinksRevision();

      // Closing the loop through internal chains A.a1→A.a2→(ext)→B.b1→B.b2→(ext)→A.a1 must be rejected
      const closing = db.portfolio.createExternalDependency({
        id: 'xd-b-a', sourceProjectId: 'proj-b', sourceTaskId: 'b2', targetProjectId: 'proj-a', targetTaskId: 'a1', type: 'FS',
      });
      assert.equal(closing.ok, false);
      if (!closing.ok) {
        assert.equal(closing.code, 'GLOBAL_CYCLE');
        assert.match(closing.error, /Ciclo global/);
        assert.match(closing.error, /Proyecto Alfa/);
        assert.match(closing.error, /Proyecto Beta/);
        assert.match(closing.error, /EXT FS/);
        assert.match(closing.error, /INT FS/);
      }
      assert.equal(db.portfolio.listExternalDependencies().length, 1);
      assert.equal(db.portfolio.getExternalLinksRevision(), revBefore);

      // Direct engine trace: ordered steps with project, task, scope, type, direction
      // Equal updated_at timestamps can rotate the DFS trace. Fix the fixture's
      // traversal order so the exact four-step assertion is deterministic.
      const inputs = inputFromDb(db).sort((a, b) => b.projectId.localeCompare(a.projectId));
      const direct = detectGlobalCycle(inputs, db.portfolio.listExternalDependencies(), {
        id: 'candidate',
        sourceProjectId: 'proj-b', sourceProjectLineage: null, sourceTaskId: 'b2',
        targetProjectId: 'proj-a', targetProjectLineage: null, targetTaskId: 'a1',
        type: 'FS', lagMinutes: 0, lagBasis: 'working', lagCalendar: 'source', status: 'valid', notes: '',
      });
      assert.ok(direct);
      assert.equal(direct!.hasCycle, true);
      assert.equal(direct!.steps.length, 4);
      // The trace is the closed cycle of 4 links: internal B.b1→B.b2, external B.b2→A.a1 (candidate),
      // internal A.a1→A.a2 and external A.a2→B.b1.
      assert.deepEqual(direct!.steps.map((s) => [s.projectId, s.taskId, s.linkScope]), [
        ['proj-b', 'b1', 'internal'],
        ['proj-b', 'b2', 'external'],
        ['proj-a', 'a1', 'internal'],
        ['proj-a', 'a2', 'external'],
      ]);
      assert.ok(direct!.steps.every((s) => s.direction === 'forward' && s.type === 'FS' && s.taskTitle.length > 0));
      assert.match(direct!.message, /→/);

      // A suspended link may close a cycle provisionally without being active
      const suspended = db.portfolio.createExternalDependency({
        id: 'xd-b-a', sourceProjectId: 'proj-b', sourceTaskId: 'b2', targetProjectId: 'proj-a', targetTaskId: 'a1', type: 'FS', status: 'suspended', notes: 'Pendiente de decisión',
      });
      assert.equal(suspended.ok, true, suspended.ok ? '' : suspended.error);
      const schedule = db.portfolio.computeMultiProjectSchedule();
      assert.equal(schedule.status, 'feasible');
      assert.equal(schedule.activeExternalLinks, 1);
      assert.equal(schedule.suspendedExternalLinks, 1);
      // Reactivating it would create a cycle
      const activate = db.portfolio.updateExternalDependency('xd-b-a', { status: 'valid' });
      assert.equal(activate.ok, false);
      if (!activate.ok) assert.equal(activate.code, 'GLOBAL_CYCLE');
      assert.equal(db.portfolio.getExternalDependency('xd-b-a')?.status, 'suspended');

      // A pure internal cycle is also detected by the unified graph
      const cyclic = inputFromDb(db).map((entry) => entry.projectId === 'proj-a'
        ? {
            ...entry,
            project: {
              ...entry.project,
              professionalPlan: {
                ...entry.project.professionalPlan!,
                dependencies: [
                  ...entry.project.professionalPlan!.dependencies,
                  { id: 'back', predecessorId: 'a2', successorId: 'a1', type: 'FS' as const, lag: 0, basis: 'working' as const },
                ],
              },
            },
          }
        : entry);
      const internalCycle = detectGlobalCycle(cyclic, []);
      assert.ok(internalCycle);
      assert.ok(internalCycle!.steps.every((s) => s.linkScope === 'internal'));
      assert.equal(internalCycle!.steps.length, 2);
    } finally {
      try { db.close(); } catch { /* ya cerrada */ }
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('marca stale al cambiar el linaje y broken al perder proyecto o tarea; exige reconfirmación explícita', () => {
    const { dir, dbPath } = makeTempDbPath('status');
    const db = new ChronosDatabase(dbPath);
    try {
      seedPair(db);
      const created = db.portfolio.createExternalDependency({
        id: 'xd-life', sourceProjectId: 'proj-a', sourceTaskId: 'a1', targetProjectId: 'proj-b', targetTaskId: 'b1', type: 'FS',
      });
      assert.equal(created.ok, true);
      const raw = new DatabaseSync(dbPath);
      raw.prepare("UPDATE projects SET lineage = 'restored-lineage' WHERE id = 'proj-b'").run();
      raw.close();

      // computeMultiProjectSchedule reconciles before planning
      const schedule = db.portfolio.computeMultiProjectSchedule();
      assert.equal(schedule.staleOrBrokenLinks, 1);
      assert.equal(schedule.activeExternalLinks, 0);
      assert.ok(schedule.conflicts.some((c) => c.kind === 'stale-link' && c.severity === 'warning'));
      const staleLink = db.portfolio.getExternalDependency('xd-life')!;
      assert.equal(staleLink.status, 'stale');
      assert.match(staleLink.statusReason ?? '', /linaje/i);
      assert.equal(staleLink.revision, 2);

      // Reactivation without reconfirming the lineage is refused
      const blind = db.portfolio.updateExternalDependency('xd-life', { status: 'valid' });
      assert.equal(blind.ok, false);
      if (!blind.ok) assert.equal(blind.code, 'LINEAGE_MISMATCH');
      const reconfirmed = db.portfolio.updateExternalDependency('xd-life', { status: 'valid', reconfirmLineage: true });
      assert.equal(reconfirmed.ok, true, reconfirmed.ok ? '' : reconfirmed.error);
      if (reconfirmed.ok) {
        assert.equal(reconfirmed.data.dependency.status, 'valid');
        assert.equal(reconfirmed.data.dependency.targetProjectLineage, 'restored-lineage');
        assert.equal(reconfirmed.data.dependency.statusReason, null);
      }

      // Removing the target task breaks the link on reconciliation
      const projectB = db.getProject('proj-b')!;
      const stripped: ChronosProject = {
        ...projectB,
        professionalPlan: {
          ...projectB.professionalPlan!,
          tasks: projectB.professionalPlan!.tasks.filter((task) => task.id !== 'b1'),
          dependencies: [],
        },
      };
      db.upsertProject(stripped);
      const reconcile = db.portfolio.reconcileExternalDependencies();
      assert.equal(reconcile.updated, 1);
      const broken = db.portfolio.getExternalDependency('xd-life')!;
      assert.equal(broken.status, 'broken');
      assert.match(broken.statusReason ?? '', /Tarea destino/);
      const revive = db.portfolio.updateExternalDependency('xd-life', { status: 'valid', reconfirmLineage: true });
      assert.equal(revive.ok, false);
      if (!revive.ok) assert.equal(revive.code, 'BROKEN_LINK');

      // Restoring the task makes the link valid again without re-creating it; upsert preserves the lineage
      const restored = seedProject(db, 'proj-b', 'Proyecto Beta', {
        tasks: [mt('b1', 240), mt('b2', 240)],
        dependencies: [{ id: 'db', predecessorId: 'b1', successorId: 'b2', type: 'FS', lag: 0, basis: 'working' }],
      });
      assert.equal(restored.lineage, 'restored-lineage');
      const revalidated = db.portfolio.reconcileExternalDependencies();
      assert.equal(revalidated.updated, 1);
      const alive = db.portfolio.getExternalDependency('xd-life')!;
      assert.equal(alive.status, 'valid');
      assert.equal(alive.statusReason, null);
      assert.equal(alive.targetProjectLineage, 'restored-lineage');
      assert.equal(alive.sourceProjectLineage, db.getProjectState('proj-a')!.lineage);
      db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('marca broken al eliminar el proyecto y lo conserva en el historial del cálculo', () => {
    const { dir, dbPath } = makeTempDbPath('delete');
    const db = new ChronosDatabase(dbPath);
    try {
      seedPair(db);
      assert.equal(db.portfolio.createExternalDependency({
        id: 'xd-del', sourceProjectId: 'proj-a', sourceTaskId: 'a1', targetProjectId: 'proj-b', targetTaskId: 'b2', type: 'FS',
      }).ok, true);
      const revBefore = db.portfolio.getExternalLinksRevision();
      assert.equal(db.deleteProject('proj-a'), true);
      const link = db.portfolio.getExternalDependency('xd-del')!;
      assert.equal(link.status, 'broken');
      assert.match(link.statusReason ?? '', /eliminado/i);
      assert.equal(db.portfolio.getExternalLinksRevision(), revBefore + 1);

      const schedule = db.portfolio.computeMultiProjectSchedule();
      assert.equal(schedule.status, 'feasible');
      assert.equal(schedule.activeExternalLinks, 0);
      assert.equal(schedule.staleOrBrokenLinks, 1);
      assert.ok(schedule.conflicts.some((c) => c.kind === 'broken-link' && c.linkIds.includes('xd-del')));
      // Surviving project remains fully schedulable on its own
      const b = schedule.byProject.find((item) => item.projectId === 'proj-b')!;
      assert.equal(b.finish, at(0, 16));
      db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('CHR-206-B · Propuesta no mutante, aplicación atómica coordinada y deshacer', () => {
  function setupChain(db: ChronosDatabase) {
    const a = seedProject(db, 'proj-a', 'Proyecto Alfa', { tasks: [mt('a1', 240)] });
    const b = seedProject(db, 'proj-b', 'Proyecto Beta', { tasks: [mt('b1', 480)] });
    const link = db.portfolio.createExternalDependency({
      id: 'xd-chain', sourceProjectId: 'proj-a', sourceTaskId: 'a1', targetProjectId: 'proj-b', targetTaskId: 'b1', type: 'FS', lagMinutes: 0, lagBasis: 'working', lagCalendar: 'source',
    });
    assert.equal(link.ok, true, link.ok ? '' : link.error);
    return { a, b, link: (link as { ok: true; data: { dependency: ExternalDependencyRecord } }).data.dependency };
  }

  it('calcula la propuesta sin mutar la base, aplica con control de revisiones y deshace de forma coordinada', () => {
    const { dir, dbPath } = makeTempDbPath('proposal');
    const db = new ChronosDatabase(dbPath);
    try {
      setupChain(db);
      const beforeA = structuredClone(db.getProject('proj-a'));
      const beforeB = structuredClone(db.getProject('proj-b'))!;
      const stateB = db.getProjectState('proj-b')!;

      // Joint schedule: B.b1 is pushed by A.a1 (240 working min) from Mon 08:00 to Mon 12:00 → ends Tue 12:00
      const schedule = db.portfolio.computeMultiProjectSchedule();
      assert.equal(schedule.status, 'feasible');
      const bTiming = schedule.timings.find((t) => t.projectId === 'proj-b' && t.taskId === 'b1')!;
      assert.equal(bTiming.start, at(0, 12));
      assert.equal(bTiming.end, at(1, 12));
      assert.equal(bTiming.startLocal, '2026-01-05T12:00');
      const aTiming = schedule.timings.find((t) => t.projectId === 'proj-a' && t.taskId === 'a1')!;
      assert.equal(aTiming.start, at(0, 8));
      assert.equal(aTiming.critical, true);
      assert.equal(bTiming.critical, true);
      assert.deepEqual(aTiming.drivingLinkIds, ['xd-chain']);
      assert.ok(schedule.criticalChains.some((chain) => chain.length === 2));
      // The skip reports the real shift against the standalone schedule of B
      const shift = schedule.shifts.find((s) => s.projectId === 'proj-b' && s.taskId === 'b1');
      assert.ok(shift, 'la propuesta debe informar del desplazamiento de B.b1');
      assert.equal(shift!.beforeStart, at(0, 8));
      assert.equal(shift!.afterStart, at(0, 12));
      assert.equal(shift!.deltaStartMinutes, 240);

      // Proposal is non-mutating and carries everything needed for a transactional apply
      const proposal = db.portfolio.computeMultiProjectProposal();
      assert.equal(proposal.canApply, true, proposal.blockingReasons.join(' | '));
      assert.deepEqual(proposal.affectedProjectIds, ['proj-b']);
      assert.equal(proposal.proposedUpdates.length, 1);
      assert.equal(proposal.proposedUpdates[0]!.projectId, 'proj-b');
      assert.equal(proposal.proposedUpdates[0]!.expectedRevision, stateB.revision);
      assert.equal(proposal.proposedUpdates[0]!.expectedLineage, stateB.lineage);
      assert.equal(proposal.structureRevision, db.portfolio.getStructureRevision());
      assert.equal(proposal.externalLinksRevision, db.portfolio.getExternalLinksRevision());
      assert.deepEqual(db.getProject('proj-a'), beforeA);
      assert.deepEqual(db.getProject('proj-b'), beforeB);

      // Stale expected external-links revision blocks the apply atomically
      const wrongRev = db.portfolio.applyCoordinatedTransaction({
        operationId: 'op-chr206b-stale-1',
        expectedExternalLinksRevision: proposal.externalLinksRevision + 5,
        updates: proposal.proposedUpdates,
        recordUndo: true,
      });
      assert.equal(wrongRev.ok, false);
      if (!wrongRev.ok) assert.equal(wrongRev.code, 'STALE_EXTERNAL_LINKS_REVISION');
      assert.deepEqual(db.getProject('proj-b'), beforeB);
      assert.equal(db.portfolio.hasPendingCoordinatedUndo(), null);

      // Hook failure rolls back every written row and leaves no operation record
      assert.throws(() => db.portfolio.applyCoordinatedTransaction({
        operationId: 'op-chr206b-hook-1',
        expectedStructureRevision: proposal.structureRevision,
        expectedExternalLinksRevision: proposal.externalLinksRevision,
        updates: proposal.proposedUpdates,
        recordUndo: true,
      }, {
        beforeCommitHook: () => { throw new Error('fallo simulado antes de confirmar'); },
      }), /fallo simulado/);
      assert.deepEqual(db.getProject('proj-b'), beforeB);
      assert.equal(db.portfolio.hasPendingCoordinatedUndo(), null);

      // Real apply
      const applyReq = {
        operationId: 'op-chr206b-apply-1',
        expectedStructureRevision: proposal.structureRevision,
        expectedExternalLinksRevision: proposal.externalLinksRevision,
        updates: proposal.proposedUpdates,
        recordUndo: true,
        label: 'Aplicación multiproyecto CHR-206-B',
      };
      const applied = db.portfolio.applyCoordinatedTransaction(applyReq);
      assert.equal(applied.ok, true, applied.ok ? '' : applied.error);
      if (applied.ok) {
        assert.equal(applied.data.replayed, false);
        assert.equal(applied.data.results.length, 1);
        assert.equal(applied.data.results[0]!.revision, stateB.revision + 1);
      }
      const afterB = db.getProject('proj-b')!;
      assert.equal(afterB.revision, stateB.revision + 1);
      assert.equal(afterB.lineage, stateB.lineage);
      assert.deepEqual(afterB.professionalPlan!.tasks.find((t) => t.id === 'b1')!.constraint, { kind: 'SNET', at: at(0, 12) });
      assert.deepEqual(db.getProject('proj-a'), beforeA);

      // Idempotent replay and operation conflict
      const replay = db.portfolio.applyCoordinatedTransaction(applyReq);
      assert.equal(replay.ok, true);
      if (replay.ok) assert.equal(replay.data.replayed, true);
      assert.equal(db.getProject('proj-b')!.revision, stateB.revision + 1);
      const conflict = db.portfolio.applyCoordinatedTransaction({ ...applyReq, label: 'contenido distinto' });
      assert.equal(conflict.ok, false);
      if (!conflict.ok) assert.equal(conflict.code, 'OPERATION_CONFLICT');

      // Re-scheduling the stored projects now reproduces the same dates without further shifts
      const stable = db.portfolio.computeMultiProjectSchedule();
      assert.equal(stable.status, 'feasible');
      const stableB = stable.timings.find((t) => t.projectId === 'proj-b' && t.taskId === 'b1')!;
      assert.equal(stableB.start, at(0, 12));
      assert.equal(stableB.end, at(1, 12));
      assert.equal(stable.shifts.some((s) => s.projectId === 'proj-b' && s.taskId === 'b1'), false);

      // Pending undo metadata, then coordinated undo restores the exact previous plan
      const pending = db.portfolio.hasPendingCoordinatedUndo();
      assert.ok(pending);
      assert.equal(pending!.operationId, 'op-chr206b-apply-1');
      const undone = db.portfolio.undoLastCoordinatedOperation();
      assert.equal(undone.ok, true, undone.ok ? '' : undone.error);
      if (undone.ok) {
        assert.equal(undone.data.undoneOperationId, 'op-chr206b-apply-1');
        assert.equal(undone.data.restoredProjects.length, 1);
        assert.equal(undone.data.restoredProjects[0]!.revision, stateB.revision + 2);
      }
      const restoredB = db.getProject('proj-b')!;
      assert.equal(restoredB.revision, stateB.revision + 2);
      assert.equal(restoredB.lineage, stateB.lineage);
      assert.deepEqual(restoredB.professionalPlan, beforeB.professionalPlan);
      assert.deepEqual(db.getProject('proj-a'), beforeA);
      assert.equal(db.portfolio.hasPendingCoordinatedUndo(), null);
      const again = db.portfolio.undoLastCoordinatedOperation();
      assert.equal(again.ok, false);
      if (!again.ok) assert.equal(again.status, 404);

      // Undo refuses to overwrite later edits
      const proposal2 = db.portfolio.computeMultiProjectProposal();
      const apply2 = db.portfolio.applyCoordinatedTransaction({
        operationId: 'op-chr206b-apply-2',
        expectedExternalLinksRevision: proposal2.externalLinksRevision,
        updates: proposal2.proposedUpdates,
        recordUndo: true,
      });
      assert.equal(apply2.ok, true, apply2.ok ? '' : apply2.error);
      // Concurrent user edit on B after the coordinated apply
      const edited = db.getProject('proj-b')!;
      db.upsertProject({ ...edited, name: 'Proyecto Beta editado' });
      const revAfterEdit = db.getProject('proj-b')!.revision;
      const blockedUndo = db.portfolio.undoLastCoordinatedOperation();
      assert.equal(blockedUndo.ok, false);
      if (!blockedUndo.ok) assert.equal(blockedUndo.code, 'STALE_REVISION');
      assert.equal(db.getProject('proj-b')!.name, 'Proyecto Beta editado');
      assert.equal(db.getProject('proj-b')!.revision, revAfterEdit);
    } finally {
      try { db.close(); } catch { /* ya cerrada */ }
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('rechaza la propuesta cuando el enlace externo entra en conflicto con una restricción dura', () => {
    const { dir, dbPath } = makeTempDbPath('infeasible');
    const db = new ChronosDatabase(dbPath);
    try {
      seedProject(db, 'proj-a', 'Proyecto Alfa', { tasks: [mt('a1', 240)] });
      // b1 finishes no later than Mon 10:00 (FNLT) but the external link pushes it to Mon 12:00–Tue 12:00
      seedProject(db, 'proj-b', 'Proyecto Beta', { tasks: [mt('b1', 480, { constraint: { kind: 'FNLT', at: at(0, 10) } })] });
      assert.equal(db.portfolio.createExternalDependency({
        id: 'xd-impossible', sourceProjectId: 'proj-a', sourceTaskId: 'a1', targetProjectId: 'proj-b', targetTaskId: 'b1', type: 'FS',
      }).ok, true);
      const proposal = db.portfolio.computeMultiProjectProposal();
      assert.equal(proposal.canApply, false);
      assert.equal(proposal.schedule.status, 'infeasible');
      assert.ok(proposal.schedule.conflicts.some((c) => c.severity === 'error'));
      assert.ok(proposal.blockingReasons.length > 0);
      assert.equal(proposal.proposedUpdates.length, 0);
      db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('CHR-206-B · Paquete chronos-portfolio/v1 con dependencias externas', () => {
  function redigest(pkg: Omit<PortfolioExportPackage, 'integrity'>): PortfolioExportPackage {
    const digest = createHash('sha256').update(canonical(pkg), 'utf8').digest('hex');
    return { ...pkg, integrity: { algorithm: 'sha256', digest } };
  }

  it('exporta enlaces reales y al importar remapea con estado honesto (valid/suspended/stale/broken) sin descartarlos', () => {
    const src = makeTempDbPath('pkg-src');
    const dst = makeTempDbPath('pkg-dst');
    let dbSrc: ChronosDatabase | null = null;
    let dbSrc2: ChronosDatabase | null = null;
    let dbDst: ChronosDatabase | null = null;
    try {
      dbSrc = new ChronosDatabase(src.dbPath);
      seedPair(dbSrc);
      seedProject(dbSrc, 'proj-c', 'Proyecto Gamma', { tasks: [mt('c1', 120)] });
      assert.equal(dbSrc.portfolio.createPortfolio({ id: 'pf-pkg', name: 'Cartera Paquete' }).ok, true);
      for (const id of ['proj-a', 'proj-b', 'proj-c']) {
        assert.equal(dbSrc.portfolio.upsertMembership({ projectId: id, portfolioId: 'pf-pkg' }).ok, true);
      }
      const created = dbSrc.portfolio.createExternalDependency({
        id: 'xd-export', sourceProjectId: 'proj-a', sourceTaskId: 'a2', targetProjectId: 'proj-b', targetTaskId: 'b2', type: 'FS', lagMinutes: 30, lagBasis: 'working', lagCalendar: 'source', notes: 'Exportado',
      });
      assert.equal(created.ok, true);

      const pkg = dbSrc.portfolio.exportPackage({ mode: 'full' });
      assert.equal(pkg.schema, 'chronos-portfolio/v1');
      assert.equal(pkg.manifest.externalDependencyCount, 1);
      assert.equal(pkg.manifest.externalDependenciesReserved, false);
      assert.equal(pkg.manifest.sharedPoolsReserved, true);
      assert.equal(pkg.externalDependencies?.length, 1);
      assert.equal(pkg.externalDependencies![0]!.id, 'xd-export');
      assert.equal(pkg.externalDependencies![0]!.status, 'valid');
      // Filtering by portfolio keeps only links between included projects
      const onlyB = dbSrc.portfolio.exportPackage({ mode: 'full', portfolioIds: ['pf-otra'] });
      assert.equal(onlyB.externalDependencies?.length, 0);
      dbSrc.close();
      dbSrc = null;

      // Structure-only package carries references and links but no project payloads
      dbSrc2 = new ChronosDatabase(src.dbPath);
      const structure = dbSrc2.portfolio.exportPackage({ mode: 'structure-only' });
      assert.equal(structure.manifest.mode, 'structure-only');
      assert.equal(structure.includedProjects.length, 0);
      assert.equal(structure.externalDependencies?.length, 1);
      dbSrc2.close();
      dbSrc2 = null;

      dbDst = new ChronosDatabase(dst.dbPath);
      // Tampering with an external dependency invalidates the SHA-256 digest
      const tampered = structuredClone(pkg);
      tampered.externalDependencies![0]!.lagMinutes = 999;
      const bad = dbDst.portfolio.importPackage(tampered, { confirm: true });
      assert.equal(bad.ok, false);
      assert.match(bad.error, /SHA-256/);

      // Clean full import (since CHR-206-C 1d11ca1): fresh projects adopt exported lineages,
      // so the imported valid link remains anchored as 'valid' with its lag preserved.
      const imported = dbDst.portfolio.importPackage(pkg, { confirm: true, conflict: 'skip' });
      assert.equal(imported.ok, true, imported.ok ? '' : imported.error);
      if (imported.ok) {
        assert.equal(imported.data.importedProjects, 3);
        assert.equal(imported.data.importedExternalDependencies, 1);
      }
      const restored = dbDst.portfolio.getExternalDependency('xd-export')!;
      assert.equal(restored.status, 'valid');
      assert.equal(restored.lagMinutes, 30);

      // Honest remapping for suspended, missing-project, missing-task, lineage-mismatch and cycle links
      const { integrity: _ignored, ...pkgBody } = structure;
      const refA = structure.projectRefs.find((p) => p.projectId === 'proj-a')!;
      const refB = structure.projectRefs.find((p) => p.projectId === 'proj-b')!;
      const base = {
        sourceProjectId: 'proj-a', targetProjectId: 'proj-b',
        sourceProjectLineage: refA.lineage, targetProjectLineage: refB.lineage,
        type: 'FS' as const, lagMinutes: 0, lagBasis: 'working' as const, lagCalendar: 'source' as const,
        notes: '', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', revision: 1,
      };
      const craftedBody = {
        ...pkgBody,
        externalDependencies: [
          { ...base, id: 'xd-susp', sourceTaskId: 'a1', targetTaskId: 'b1', status: 'suspended' as const, statusReason: 'Pausa manual' },
          { ...base, id: 'xd-ghost', sourceTaskId: 'a1', targetTaskId: 'b1', sourceProjectId: 'ghost', sourceProjectLineage: null, status: 'valid' as const, statusReason: null },
          { ...base, id: 'xd-notask', sourceTaskId: 'zzz', targetTaskId: 'b1', status: 'valid' as const, statusReason: null },
          // Legacy package without lineage: passes the lineage check and is cycle-checked for real
          { ...base, id: 'xd-cyc-a', sourceTaskId: 'a2', targetTaskId: 'b1', sourceProjectLineage: null, targetProjectLineage: null, status: 'valid' as const, statusReason: null },
          { ...base, id: 'xd-cyc-b', sourceProjectId: 'proj-b', targetProjectId: 'proj-a', sourceTaskId: 'b2', targetTaskId: 'a1', sourceProjectLineage: null, targetProjectLineage: null, status: 'valid' as const, statusReason: null },
        ],
      };
      const crafted = redigest(craftedBody as Omit<PortfolioExportPackage, 'integrity'>);
      const second = dbDst.portfolio.importPackage(crafted, { confirm: true, conflict: 'replace' });
      assert.equal(second.ok, true, second.ok ? '' : second.error);
      if (second.ok) assert.equal(second.data.importedExternalDependencies, 5);
      const byId = new Map(dbDst.portfolio.listExternalDependencies().map((l) => [l.id, l]));
      assert.equal(byId.get('xd-susp')?.status, 'suspended');
      assert.equal(byId.get('xd-susp')?.statusReason, 'Pausa manual');
      assert.equal(byId.get('xd-ghost')?.status, 'broken');
      assert.match(byId.get('xd-ghost')?.statusReason ?? '', /Proyecto origen/);
      assert.equal(byId.get('xd-notask')?.status, 'broken');
      assert.match(byId.get('xd-notask')?.statusReason ?? '', /Tarea origen/);
      // Exactly one of the two cycle links stays active; the second is suspended with a cycle reason
      const statuses = [byId.get('xd-cyc-a')?.status, byId.get('xd-cyc-b')?.status].sort();
      assert.deepEqual(statuses, ['suspended', 'valid']);
      const suspendedCycle = byId.get('xd-cyc-a')!.status === 'suspended' ? byId.get('xd-cyc-a')! : byId.get('xd-cyc-b')!;
      assert.match(suspendedCycle.statusReason ?? '', /Ciclo global/);

      // Verify stale link reactivation guard: seed an explicit stale link whose captured lineage differs
      dbDst.portfolio.createExternalDependency({
        id: 'xd-stale-check', sourceProjectId: 'proj-a', sourceTaskId: 'a1', targetProjectId: 'proj-b', targetTaskId: 'b2', status: 'suspended',
      });
      const rawDst = new DatabaseSync(dst.dbPath);
      rawDst.prepare("UPDATE external_dependencies SET status = 'stale', source_project_lineage = 'lineage-anterior' WHERE id = 'xd-stale-check'").run();
      rawDst.close();
      const blind = dbDst.portfolio.updateExternalDependency('xd-stale-check', { status: 'valid' });
      assert.equal(blind.ok, false);
      if (!blind.ok) assert.equal(blind.code, 'LINEAGE_MISMATCH');
      const ok = dbDst.portfolio.updateExternalDependency('xd-stale-check', { status: 'valid', reconfirmLineage: true });
      assert.equal(ok.ok, true, ok.ok ? '' : ok.error);
      const activeCycleLink = byId.get('xd-cyc-a')!.status === 'valid' ? 'xd-cyc-a' : 'xd-cyc-b';
      const cycleAfter = dbDst.portfolio.updateExternalDependency(activeCycleLink === 'xd-cyc-a' ? 'xd-cyc-b' : 'xd-cyc-a', { status: 'valid', reconfirmLineage: true });
      assert.equal(cycleAfter.ok, false);
      if (!cycleAfter.ok) assert.equal(cycleAfter.code, 'GLOBAL_CYCLE');
      dbDst.close();
      dbDst = null;
    } finally {
      for (const handle of [dbSrc, dbSrc2, dbDst]) {
        try { handle?.close(); } catch { /* ya cerrada */ }
      }
      fs.rmSync(src.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      fs.rmSync(dst.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
