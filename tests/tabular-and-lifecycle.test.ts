import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildDemoProjects, createBlankExerciseProject, createQuickGanttProject } from '../engine/demoData.js';
import { sessionHeaders } from './http-fixture.js';
import { computeTaskPert } from '../engine/pert.js';
import { scheduleProject } from '../engine/scheduler.js';
import {
  parsePastedActivityGrid,
  validateAndBuildProjectFromRows,
} from '../engine/tabular.js';
import { createChronosApp } from '../server/app.js';
import { ChronosDatabase } from '../server/db.js';
import {
  migrateLegacyDatabaseIfNeeded,
  type ChronosStoragePaths,
} from '../server/storage.js';

describe('Tabular quick entry, Excel paste, working vs natural days, lifecycle & backup persistence', () => {
  it('verifies the reproducible 7-activity academic PERT/CPM example in both natural days and working days with holiday', () => {
    // Reproducible academic example included in MANUAL-DE-USUARIO.md (NOT preloaded in app)
    const excelTsv = [
      'Codigo\tTarea\tDuracion\tPredecesoras\tTipo\tLag\tResponsable\tO\tM\tP',
      'A\tRevision bibliografica\t4\t-\tFS\t0\tGrupo\t2\t4\t6',
      'B\tDiseno de experimentos\t6\tA\tFS\t0\tGrupo\t4\t6\t8',
      'C\tAdquisicion de sensores\t3\tA\tFS\t0\tGrupo\t2\t3\t4',
      'D\tMontaje de prototipo\t5\tB, C\tFS\t0\tGrupo\t3\t5\t7',
      'E\tCalibracion y pruebas\t2\tC\tFS\t0\tGrupo\t1\t2\t3',
      'F\tAnalisis de resultados\t4\tD, E\tFS\t0\tGrupo\t2\t4\t6',
      'G\tMemoria y defensa\t2\tF\tFS\t0\tGrupo\t1\t2\t3',
    ].join('\n');

    const parsed = parsePastedActivityGrid(excelTsv);
    assert.equal(parsed.skippedHeader, true);
    assert.equal(parsed.rows.length, 7);

    // 1) Natural days (Monday to Sunday, ignoring holidays) starting Monday 2026-11-02
    const blankNatural = createBlankExerciseProject({
      name: 'Ejemplo Academico Manual',
      startDate: '2026-11-02',
      dayMode: 'calendar',
    });
    const natRes = validateAndBuildProjectFromRows(blankNatural, parsed.rows);
    assert.equal(natRes.ok, true);
    if (!natRes.ok) return;

    // For this symmetric PERT example O+4M+P = 6*M => Te = M for every task!
    const byCode = new Map(
      natRes.project.tasks.map((t) => [t.code, natRes.schedule.scheduledById[t.id]!]),
    );
    assert.equal(byCode.get('A')!.totalFloatDays, 0);
    assert.equal(byCode.get('B')!.totalFloatDays, 0);
    assert.equal(byCode.get('C')!.totalFloatDays, 3); // B=6 vs C=3 => FF=3, TF=3
    assert.equal(byCode.get('D')!.totalFloatDays, 0);
    assert.equal(byCode.get('E')!.totalFloatDays, 6); // A(4)+C(3)+E(2)=9 vs EF(D)=15 => TF=6
    assert.equal(byCode.get('F')!.totalFloatDays, 0);
    assert.equal(byCode.get('G')!.totalFloatDays, 0);

    // Critical path A -> B -> D -> F -> G = 4 + 6 + 5 + 4 + 2 = 21 natural days
    assert.equal(natRes.schedule.totalWorkingDays, 21);
    assert.equal(natRes.schedule.projectStartDate, '2026-11-02');
    // 2026-11-02 + (21 - 1) calendar days = 2026-11-22 (inclusive finish)
    assert.equal(natRes.schedule.projectEndDate, '2026-11-22');

    // PERT stats along critical path A(O=2,P=6), B(4,8), D(3,7), F(2,6), G(1,3)
    const pA = computeTaskPert({ optimisticDays: 2, likelyDays: 4, pessimisticDays: 6 });
    assert.equal(pA.expectedDays, 4);
    assert.equal(natRes.schedule.pertSummary.criticalMeanDays, 21);
    assert.ok(Math.abs(natRes.schedule.pertSummary.criticalVariance! - 17 / 9) < 1e-12);
    assert.ok((natRes.schedule.pertSummary.criticalStdDev)! > 1);

    // 2) Working days (L-V) with holiday 2026-11-09 -> total working days stays 21, end date shifts forward past weekends & holiday
    const blankWorking = createBlankExerciseProject({
      name: 'Ejemplo Academico Laborables',
      startDate: '2026-11-02',
      dayMode: 'working',
      workingDays: [1, 2, 3, 4, 5],
      holidays: [{ date: '2026-11-09', name: 'Festivo local' }],
    });
    const workRes = validateAndBuildProjectFromRows(blankWorking, parsed.rows);
    assert.equal(workRes.ok, true);
    if (!workRes.ok) return;
    assert.equal(workRes.schedule.totalWorkingDays, 21);
    // 4 weeks L-V = 20 days - 1 holiday = 19 -> finishes Dec 1 (Tue)
    assert.equal(workRes.schedule.projectEndDate, '2026-12-01');
  });

  it('detects duplicate codes, missing predecessors, invalid PERT, and cycles in tabular entry', () => {
    const base = createBlankExerciseProject({ startDate: '2026-11-02' });
    const badRows = [
      { rowId: '1', code: 'A', title: 'T1', durationText: '3', predecessorsText: 'C', depType: 'FS' as const, lagText: '0', ownerName: '', pertO: '5', pertM: '3', pertP: '2' },
      { rowId: '2', code: 'A', title: '', durationText: '2', predecessorsText: 'NOEXISTE', depType: 'FS' as const, lagText: '0', ownerName: '', pertO: '', pertM: '', pertP: '' },
      { rowId: '3', code: 'C', title: 'T3', durationText: '2', predecessorsText: 'A', depType: 'FS' as const, lagText: '0', ownerName: '', pertO: '', pertM: '', pertP: '' },
    ];
    const check = validateAndBuildProjectFromRows(base, badRows);
    assert.equal(check.ok, false);
    if (check.ok) return;
    const msgs = check.issues.map((i) => i.message).join('\n');
    assert.ok((msgs).includes('duplicado'));
    assert.ok((msgs).includes('falta el nombre'));
    assert.ok((msgs).includes('estimación PERT requiere'));
    assert.ok((msgs).includes('no existe'));
    assert.ok((msgs).includes('circular'));
  });

  it('persists created and modified projects across server close & reopen, supports trash recovery, backups with retention/external dir, and v1.0 migration', async () => {
    const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chronos-lifecycle-'));
    const open: Array<ReturnType<typeof createChronosApp>> = [];
    try {
      // A) Non-destructive migration from v1.0 legacy DB (<repo>/data/chronos.sqlite)
      const legacyRepo = path.join(rootTmp, 'repo-v10');
      const legacyDbPath = path.join(legacyRepo, 'data', 'chronos.sqlite');
      fs.mkdirSync(path.dirname(legacyDbPath), { recursive: true });
      const legacyRaw = new DatabaseSync(legacyDbPath);
      legacyRaw.exec(`
        CREATE TABLE projects (id TEXT PRIMARY KEY, status TEXT NOT NULL, name TEXT NOT NULL, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL);
        CREATE TABLE deleted_backups (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, deleted_at TEXT NOT NULL, payload_json TEXT NOT NULL);
      `);
      const oldDemo = { ...buildDemoProjects()[0]! };
      delete (oldDemo as { isDemo?: boolean }).isDemo; // simulate v1.0 schema without isDemo
      const userRealV10 = createQuickGanttProject('TFG sintético v1.0', '2026-11-02', [{ title: 'Actividad de prueba', durationDays: 2 }]);
      legacyRaw
        .prepare('INSERT INTO projects VALUES (?, ?, ?, ?, ?)')
        .run(oldDemo.id, oldDemo.status, oldDemo.name, oldDemo.updatedAt, JSON.stringify(oldDemo));
      legacyRaw
        .prepare('INSERT INTO projects VALUES (?, ?, ?, ?, ?)')
        .run(userRealV10.id, userRealV10.status, userRealV10.name, userRealV10.updatedAt, JSON.stringify(userRealV10));
      legacyRaw.close();

      const targetDataDir = path.join(rootTmp, 'appdata-chronos');
      const paths: ChronosStoragePaths = {
        userDataDir: targetDataDir,
        dbPath: path.join(rootTmp, 'sqlite', 'chronos.sqlite'),
        defaultBackupDir: path.join(rootTmp, 'backups'),
        runtimeFile: path.join(rootTmp, 'runtime', 'chronos.runtime.json'),
        isExplicitCustomDb: false,
      };
      const mig = migrateLegacyDatabaseIfNeeded(paths, legacyRepo);
      assert.equal(mig.migrated, true);
      assert.equal(fs.existsSync(legacyDbPath), true); // legacy file kept untouched

      // Open in v1.1: both projects exist; removeDemos removes ONLY legacy demo and preserves user project
      const migDb = new ChronosDatabase(paths.dbPath);
      assert.equal(migDb.listProjects(true).length, 2);
      const removed = migDb.removeDemos();
      assert.deepEqual(removed.removedIds, [oldDemo.id]);
      assert.deepEqual(removed.remaining.map((p) => p.id), [userRealV10.id]);
      migDb.close();

      // B) Reopen over same DB via full HTTP app, create + edit project, close server, reopen & verify intact!
      const extBackupDir = path.join(rootTmp, 'external-usb');
      const app1 = createChronosApp({ dbPath: paths.dbPath, backupDir: paths.defaultBackupDir });
      open.push(app1);
      await new Promise<void>((r) => app1.server.listen(0, '127.0.0.1', r));
      const port1 = (app1.server.address() as { port: number }).port;
      const url1 = `http://127.0.0.1:${port1}`;
      const session1 = await sessionHeaders(url1);

      const created = createBlankExerciseProject({ name: 'Persistente Clase', startDate: '2026-11-05', dayMode: 'calendar' });
      const postRes = await fetch(`${url1}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...session1 },
        body: JSON.stringify(created),
      });
      assert.equal(postRes.status, 201);

      // Modify project
      const { project: persisted } = await postRes.json() as { project: typeof created };
      const modified = { ...persisted, name: 'Persistente Clase Modificado' };
      const putRes = await fetch(`${url1}/api/projects/${encodeURIComponent(created.id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', ...session1 },
        body: JSON.stringify(modified),
      });
      assert.equal(putRes.status, 200);

      // Configure retention = 2 and external backup dir, create 4 backups
      const cfgRes = await fetch(`${url1}/api/storage/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', ...session1 },
        body: JSON.stringify({ autoBackupEnabled: true, retentionCount: 2, externalBackupDir: extBackupDir }),
      });
      assert.equal(cfgRes.status, 200);

      for (let k = 0; k < 4; k++) {
        await new Promise((r) => setTimeout(r, 15));
        const bRes = await fetch(`${url1}/api/backups/now`, {
          method: 'POST',
          headers: session1,
        });
        assert.equal(bRes.status, 201);
      }

      // v1.3 (A-06): manual copies are never pruned automatically; v1.2 kept only 2 of the 4 manual copies.
      const localFiles = fs.readdirSync(paths.defaultBackupDir).filter((f) => f.endsWith('.json'));
      const extFiles = fs.readdirSync(extBackupDir).filter((f) => f.endsWith('.json'));
      assert.ok(localFiles.length >= 4);
      assert.ok(extFiles.length >= 4);

      // Simulate full close (like closing app or rebooting PC)
      await new Promise<void>((r) => app1.server.close(() => r()));
      app1.backups.stop();
      app1.db.close();
      open.pop();

      // Reopen second instance against same DB
      const app2 = createChronosApp({ dbPath: paths.dbPath, backupDir: paths.defaultBackupDir });
      open.push(app2);
      await new Promise<void>((r) => app2.server.listen(0, '127.0.0.1', r));
      const port2 = (app2.server.address() as { port: number }).port;
      const url2 = `http://127.0.0.1:${port2}`;
      const session2 = await sessionHeaders(url2);

      const listAfterRestart = (await (await fetch(`${url2}/api/projects`)).json()) as Array<{
        project: { id: string; name: string };
      }>;
      assert.equal(listAfterRestart.some((x) => x.project.name === 'Persistente Clase Modificado'), true);
      assert.equal(listAfterRestart.some((x) => x.project.id === userRealV10.id), true);
      // Fresh restart must NOT repopulate demos
      assert.equal(listAfterRestart.length, 2);

      // Trash & recovery test: delete project -> appears in trash -> restore recovers it
      const delRes = await fetch(`${url2}/api/projects/${encodeURIComponent(created.id)}`, {
        method: 'DELETE',
        headers: session2,
      });
      assert.equal(delRes.status, 200);
      const trashList = (await (await fetch(`${url2}/api/trash`)).json()) as Array<{
        trashId: string;
        projectId: string;
      }>;
      const entry = trashList.find((t) => t.projectId === created.id);
      assert.notEqual(entry, undefined);

      const restoreTrashRes = await fetch(
        `${url2}/api/trash/${encodeURIComponent(entry!.trashId)}/restore`,
        {
          method: 'POST',
          headers: session2,
        },
      );
      assert.equal(restoreTrashRes.status, 200);

      // Backup restore test: delete again, restore from current external backup list
      await fetch(`${url2}/api/projects/${encodeURIComponent(created.id)}`, {
        method: 'DELETE',
        headers: session2,
      });
      const currentExtFiles = fs.readdirSync(extBackupDir).filter((f) => f.endsWith('.json')).sort();
      assert.ok(currentExtFiles.length >= 4);
      const restoreBakRes = await fetch(`${url2}/api/backups/restore`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...session2 },
        body: JSON.stringify({ filename: currentExtFiles[0]!, location: 'external' }),
      });
      assert.equal(restoreBakRes.status, 200);
      const bakData = (await restoreBakRes.json()) as {
        projects: Array<{ project: { id: string } }>;
      };
      assert.equal(bakData.projects.some((x) => x.project.id === created.id), true);

      // Ensure schedule calculation stays deterministic
      assert.equal(scheduleProject(userRealV10).totalWorkingDays, 2);

    } finally {
      for (const app of open) {
        await new Promise<void>((r) => app.server.close(() => r()));
        app.backups.stop();
        app.db.close();
      }
      try {
        fs.rmSync(rootTmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
      } catch {
        // Best-effort temp cleanup on Windows file locks
      }
    }
  });
});
