import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createQuickGanttProject } from '../engine/demoData.js';
import { captureEconomicBaseline } from '../engine/management-economics.js';
import { newManagement } from '../engine/management-types.js';
import { exportMspdiXml } from '../engine/mspdi.js';
import { classifyPlanDelta, refreshScheduleTitles } from '../engine/professional-cache.js';
import { updateTaskCommand } from '../engine/professional-commands.js';
import { createMinuteProject } from '../engine/professional-conversion.js';
import { previewSeries } from '../engine/professional-recurrence.js';
import { analyzeMinuteLoad } from '../engine/professional-resources.js';
import { scheduleProfessional } from '../engine/professional-scheduler.js';
import { emptyMinuteTask } from '../engine/professional-types.js';
import type { ChronosProject } from '../engine/types.js';
import { registerTrustedPlan, validateProjectPayload } from '../engine/validation.js';
import { createChronosApp } from '../server/app.js';
import { AsyncDraftJournal, LOCAL_STORAGE_FALLBACK_MAX_CHARS, MemoryDraftBackend } from '../src/app/services/async-drafts.js';

function createMemoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() { return data.size; },
    clear() { data.clear(); },
    getItem(k: string) { return data.get(k) ?? null; },
    key(i: number) { return [...data.keys()][i] ?? null; },
    removeItem(k: string) { data.delete(k); },
    setItem(k: string, v: string) { data.set(k, v); },
  };
}

describe('CHR-204-I · Regresiones CHR-204-V e integración v3 (recurrencias + inversa + escalabilidad)', () => {
  it('V-204-01 y V-204-02: classifyPlanDelta invalida plan.series/claves desconocidas y refreshScheduleTitles evita colisiones', () => {
    const proj = createMinuteProject('Cache', '2026-01-05T08:00', 'Europe/Madrid');
    const p = proj.professionalPlan!;
    p.resources = [{ id: 'r1', name: 'Ana', kind: 'person', calendarId: null, capacityPct: 100, rate: 50, unit: '', availability: [] }];
    p.tasks = [
      { ...emptyMinuteTask('a', 'API', 60), assignments: [{ resourceId: 'r1', amount: 100 }] },
      { ...emptyMinuteTask('b', 'API Gateway', 60), assignments: [{ resourceId: 'r1', amount: 100 }] },
      emptyMinuteTask('c', 'Cierre', 60),
    ];
    p.dependencies = [
      { id: 'e1', predecessorId: 'a', successorId: 'c', type: 'FS', lag: 0, basis: 'working' },
      { id: 'e2', predecessorId: 'b', successorId: 'c', type: 'FS', lag: 0, basis: 'working' },
    ];
    const s0 = scheduleProfessional(p);
    const l0 = analyzeMinuteLoad(p, s0);

    // Rename "API" -> "Backend": "FS con API Gateway" MUST stay untouched!
    const renamed = { ...p, tasks: p.tasks.map((t) => (t.id === 'a' ? { ...t, title: 'Backend' } : t)) };
    const diff = classifyPlanDelta(p, renamed);
    assert.equal(diff.temporal, false);
    const refreshed = refreshScheduleTitles(renamed, s0, diff.changedTitles);
    const full = scheduleProfessional(renamed);
    assert.deepEqual(refreshed.byTask.get('c')?.reasons, full.byTask.get('c')?.reasons);

    // Series metadata/rule/state change MUST invalidate schedule & load
    const withSeries = {
      ...p,
      engine: 'working-minutes/v3' as const,
      series: [{ id: 's1', zone: p.timeZone, ended: false, revisions: [], slots: [] }],
    };
    assert.equal(classifyPlanDelta(p, withSeries).temporal, true);
    assert.equal(classifyPlanDelta(p, withSeries).resources, true);
    const endedSeries = { ...withSeries, series: [{ ...withSeries.series[0]!, ended: true }] };
    assert.equal(classifyPlanDelta(withSeries, endedSeries).temporal, true);
    assert.equal(classifyPlanDelta(withSeries, endedSeries).resources, true);

    // Unknown top-level key MUST invalidate safely
    const futurePlan = { ...p, futureSegments: [{ id: 'seg1' }] };
    assert.equal(classifyPlanDelta(p, futurePlan as typeof p).temporal, true);
    void l0;
  });

  it('V-204-03 y V-204-04: migración preserva caché heredada con IDB []/parcial y advance() respeta lineage', async () => {
    const ls = createMemoryStorage();
    const pOld = createQuickGanttProject('LegacyA', '2026-11-02', [{ title: 'T1', durationDays: 2 }]);
    const pNew = createQuickGanttProject('IdbB', '2026-11-02', [{ title: 'T2', durationDays: 3 }]);
    ls.setItem('chronos-offline-projects-v1', JSON.stringify([pOld]));

    // Empty array in IDB must NOT discard legacy offline projects
    const b1 = new MemoryDraftBackend();
    await b1.putOfflineCache([]);
    const j1 = new AsyncDraftJournal(b1, ls, LOCAL_STORAGE_FALLBACK_MAX_CHARS, 't-empty');
    const rep1 = await j1.migrateLegacy();
    assert.equal(rep1.migratedOfflineCache, true);
    assert.equal((await b1.getOfflineCache())?.some((p) => p.id === pOld.id), true);

    // Disjoint IDB cache must merge missing legacy projects before deleting legacy key
    ls.setItem('chronos-offline-projects-v1', JSON.stringify([pOld]));
    const b2 = new MemoryDraftBackend();
    await b2.putOfflineCache([pNew]);
    const j2 = new AsyncDraftJournal(b2, ls, LOCAL_STORAGE_FALLBACK_MAX_CHARS, 't-merge');
    const rep2 = await j2.migrateLegacy();
    assert.equal(rep2.migratedOfflineCache, true);
    const mergedIds = new Set((await b2.getOfflineCache())?.map((p) => p.id));
    assert.ok(mergedIds.has(pOld.id) && mergedIds.has(pNew.id));
    assert.equal(ls.getItem('chronos-offline-projects-v1'), null);

    // advance() MUST NOT clobber a draft carrying a different lineage
    const b3 = new MemoryDraftBackend();
    const j3 = new AsyncDraftJournal(b3, createMemoryStorage(), LOCAL_STORAGE_FALLBACK_MAX_CHARS, 't-lin');
    const oldDraft = j3.stage({ ...pOld, revision: 2, lineage: 'lin-old' });
    await oldDraft.persisted;
    const afterRestore = j3.stage({ ...pOld, name: 'Post-restore', revision: 2, lineage: 'lin-new' });
    await afterRestore.persisted;
    assert.equal(await j3.advance(oldDraft.entry, 3, 'lin-old'), false);
    const persisted = await j3.read(afterRestore.entry.storageKey);
    assert.equal(persisted?.project.lineage, 'lin-new');
    assert.equal(persisted?.project.revision, 2);
  });

  it('V-204-07: trustedPlan exige marca registerTrustedPlan, es de un solo uso y congela mutaciones en sitio', () => {
    const proj = createMinuteProject('Trust', '2026-01-05T08:00', 'Europe/Madrid');
    proj.professionalPlan!.tasks = [emptyMinuteTask('t1', 'Uno', 60)];
    const cmd = updateTaskCommand(proj.professionalPlan!, 't1', (t) => ({ ...t, title: 'Uno OK' }));
    assert.equal(cmd.ok, true);
    if (!cmd.ok) return;

    assert.equal(Object.isFrozen(cmd.plan), true);
    assert.equal(Object.isFrozen(cmd.plan.tasks[0]), true);
    assert.throws(() => { (cmd.plan.tasks[0] as { duration: number }).duration = -1; });

    // First use consumes the token
    const first = validateProjectPayload({ ...proj, professionalPlan: cmd.plan }, { trustedPlan: cmd.plan });
    assert.equal(first.ok, true);

    // Second use falls back to full validation (and rejects an unbranded/mutated plan!)
    const forged = structuredClone(cmd.plan);
    forged.tasks[0]!.duration = -999;
    assert.equal(validateProjectPayload({ ...proj, professionalPlan: forged }, { trustedPlan: forged }).ok, false);
    // Explicit registerTrustedPlan consumes cleanly on single call
    const rebranded = registerTrustedPlan(structuredClone(cmd.plan));
    assert.equal(validateProjectPayload({ ...proj, professionalPlan: rebranded }, { trustedPlan: rebranded }).ok, true);
  });

  it('Escenario combinado v3 + inversa + ACK compacto + recuperación IDB + MSPDI warning + JSON round-trip', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chronos-chr204i-'));
    const app = createChronosApp({ dbPath: path.join(tmp, 'i.sqlite'), backupDir: path.join(tmp, 'bk') });
    try {
      app.server.listen(0, '127.0.0.1');
      await once(app.server, 'listening');
      const url = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
      const { token } = (await (await fetch(`${url}/api/session`)).json()) as { token: string };
      const headers = (extra: Record<string, string> = {}) => ({
        'Content-Type': 'application/json',
        'X-Chronos-Session': token,
        Origin: url,
        ...extra,
      });

      const baseProj = createMinuteProject('Integración v3', '2026-11-02T08:00', 'Europe/Madrid');
      const p0 = baseProj.professionalPlan!;
      p0.engine = 'working-minutes/v2';
      p0.backward = { finishBy: p0.start + 1440 * 40, useStart: true };
      const altCal = structuredClone(p0.calendars[0]!);
      altCal.id = 'cal-alt';
      altCal.name = 'Turno tarde';
      altCal.exceptions = [{ date: '2026-11-06', label: 'Festivo local', shifts: [] }];
      p0.calendars.push(altCal);
      p0.resources = [
        { id: 'r1', name: 'Ana', kind: 'person', calendarId: null, capacityPct: 100, rate: 50, unit: '', availability: [] },
        { id: 'r2', name: 'Equipo', kind: 'equipment', calendarId: 'cal-alt', capacityPct: 100, rate: 30, unit: '', availability: [] },
      ];
      p0.tasks = [
        { ...emptyMinuteTask('t-init', 'Inicio', 60), constraint: { kind: 'ALAP', at: null }, assignments: [{ resourceId: 'r1', amount: 100 }] },
        { ...emptyMinuteTask('t-mid', 'Control', 120), calendarId: 'cal-alt', constraint: { kind: 'ALAP', at: null }, assignments: [{ resourceId: 'r2', amount: 100 }] },
        { ...emptyMinuteTask('t-man', 'Manual', 60), manual: { start: p0.start + 1440 * 2, end: p0.start + 1440 * 2 + 60 } },
        { ...emptyMinuteTask('t-mile', 'Hito entrega', 0), constraint: { kind: 'ALAP', at: null } },
      ];
      p0.dependencies = [
        { id: 'd1', predecessorId: 't-init', successorId: 't-mid', type: 'FS', lag: 0, basis: 'working' },
        { id: 'd2', predecessorId: 't-init', successorId: 't-mid', type: 'SS', lag: 15, basis: 'working' },
        { id: 'd3', predecessorId: 't-mid', successorId: 't-mile', type: 'FF', lag: 0, basis: 'elapsed' },
        { id: 'd4', predecessorId: 't-init', successorId: 't-mile', type: 'SF', lag: 0, basis: 'working' },
      ];

      // Create daily recurrence series on top of backward v2 -> promotes to v3 preserving backward!
      const sProp1 = previewSeries(p0, {
        scope: 'create',
        reset: false,
        rule: {
          start: '2026-11-02T09:00', frequency: 'daily', interval: 1,
          weekdays: [], ordinal: null, day: 2, count: 4, until: null,
          exclude: ['2026-11-04'], add: [], fold: 'earlier', policy: 'fixed',
        },
        template: { title: 'Reunión diaria', duration: 30, owner: 'Ana', calendarId: null, basis: 'working', assignments: [{ resourceId: 'r1', amount: 50 }] },
      });
      assert.equal(sProp1.errors.length, 0, sProp1.errors.join('; '));
      assert.equal(sProp1.plan.engine, 'working-minutes/v3');
      assert.ok(sProp1.plan.backward);

      // Add weekly series
      const sProp2 = previewSeries(sProp1.plan, {
        scope: 'create',
        reset: false,
        rule: {
          start: '2026-11-02T10:00', frequency: 'weekly', interval: 1,
          weekdays: [1, 3], ordinal: null, day: 2, count: 4, until: null,
          exclude: [], add: ['2026-11-06'], fold: 'earlier', policy: 'next',
        },
        template: { title: 'Seguimiento', duration: 60, owner: 'Equipo', calendarId: 'cal-alt', basis: 'working', assignments: [{ resourceId: 'r2', amount: 100 }] },
      });
      assert.equal(sProp2.errors.length, 0, sProp2.errors.join('; '));

      // Cancel one occurrence inside series 1
      const firstActive = sProp1.series.slots.find((s) => s.state === 'active')!;
      const sCancel = previewSeries(sProp2.plan, { scope: 'cancel', seriesId: sProp1.series.id, slotId: firstActive.id });
      assert.equal(sCancel.errors.length, 0);

      const sched = scheduleProfessional(sCancel.plan);
      assert.equal(sched.valid, true, JSON.stringify(sched.conflicts.slice(0, 3)));
      sCancel.plan.baseline = {
        name: 'BL v3',
        capturedAt: '2026-11-02T08:00:00.000Z',
        entries: [...sched.byTask.values()].map(({ taskId, start, end }) => ({ taskId, start, end })),
      };

      const mgmt = newManagement(sched.finish, 'EUR');
      mgmt.budgets = [{ taskId: 't-init', total: 20000, fixed: 5000, source: 'PO-1' }];
      mgmt.rates = [
        { resourceId: 'r1', from: p0.start, amount: 5000, source: 'Contrato' },
        { resourceId: 'r2', from: p0.start, amount: 3000, source: 'Alquiler' },
      ];
      mgmt.execution = [
        { id: 'ex1', kind: 'cost', taskId: 't-init', at: p0.start + 60, recordedAt: '2026-11-02T09:00:00.000Z', amount: 2500, costType: 'fixed', commitmentId: null, resourceId: null, source: 'ERP', replaces: null },
        { id: 'pr1', kind: 'progress', taskId: 't-init', at: p0.start + 60, recordedAt: '2026-11-02T09:00:00.000Z', physical: 50, state: 'active', actualStart: p0.start, actualFinish: null, source: 'Informe', replaces: null },
      ];
      mgmt.baselines.push(captureEconomicBaseline(sCancel.plan, mgmt, sched, 'ec-bl1', 'Base económica', '2026-11-02T08:00:00.000Z'));
      mgmt.activeBaselineId = 'ec-bl1';

      const fullProj: ChronosProject = { ...baseProj, modelVersion: 4, professionalPlan: sCancel.plan, management: mgmt };
      assert.equal(validateProjectPayload(fullProj).ok, true);

      // Save to SQLite, edit via PUT with X-Chronos-Ack: compact, verify exact equality!
      const inserted = app.db.insertProject(fullProj)!;
      const edited = structuredClone(inserted);
      edited.professionalPlan!.tasks.find((t) => t.id === 't-init')!.notes = 'Actualizado v3';
      const putRes = await fetch(`${url}/api/projects/${inserted.id}`, {
        method: 'PUT',
        headers: headers({ 'X-Chronos-Ack': 'compact', 'X-Chronos-Operation': 'op-v3-compact' }),
        body: JSON.stringify(edited),
      });
      assert.equal(putRes.status, 200);
      const ack = (await putRes.json()) as { ack: true; id: string; revision: number; lineage: string; updatedAt: string };
      assert.equal(ack.ack, true);
      const persisted = app.db.getProject(inserted.id)!;
      assert.equal(persisted.revision, ack.revision);
      assert.equal(persisted.lineage, ack.lineage);
      assert.equal(persisted.professionalPlan!.engine, 'working-minutes/v3');
      assert.equal(persisted.professionalPlan!.series?.length, 2);
      assert.deepEqual(persisted.professionalPlan, edited.professionalPlan);

      // V-204-06: outer field normalization (undefined vs false on isDemo) falls back cleanly, no divergence
      const withMissingIsDemo = { ...persisted } as Record<string, unknown>;
      delete withMissingIsDemo['isDemo'];
      const normRes = await fetch(`${url}/api/projects/${inserted.id}`, {
        method: 'PUT',
        headers: headers({ 'X-Chronos-Ack': 'compact', 'X-Chronos-Operation': 'op-v3-norm' }),
        body: JSON.stringify(withMissingIsDemo),
      });
      const normBody = (await normRes.json()) as { ack?: boolean; project?: ChronosProject };
      assert.notEqual(normBody.ack, true, 'Si el servidor completa campos ausentes (isDemo), no debe emitir ACK compacto');
      assert.ok(normBody.project);

      // AsyncDraftJournal round-trip preserving series, backward, baselines & management
      const backend = new MemoryDraftBackend();
      const j = new AsyncDraftJournal(backend, createMemoryStorage(), LOCAL_STORAGE_FALLBACK_MAX_CHARS, 'v3-tab');
      const staged = j.stage(persisted);
      const out = await staged.persisted;
      assert.equal(out.ok, true);
      const recovered = await j.read(staged.entry.storageKey);
      assert.deepEqual(recovered?.project.professionalPlan?.series, persisted.professionalPlan?.series);
      assert.deepEqual(recovered?.project.management, persisted.management);

      // MSPDI export warns about lost series semantics while preserving active tasks
      const xmlOut = exportMspdiXml(persisted);
      const warns = xmlOut.compatibility.warnings;
      assert.ok(warns.some((w) => /serie|recurren|regla/i.test(w)), `Se esperaba aviso de pérdida de serie en MSPDI: ${warns.join(' | ')}`);
      assert.ok(xmlOut.xml.includes('Seguimiento'));
      assert.ok(xmlOut.xml.includes('Reunión diaria'));

      // Native JSON round-trip preserves full v3 semantics
      const reparsed = validateProjectPayload(JSON.stringify(persisted));
      assert.equal(reparsed.ok, true);
      if (reparsed.ok) {
        assert.deepEqual(reparsed.project.professionalPlan?.series, persisted.professionalPlan?.series);
        assert.equal(reparsed.project.professionalPlan?.engine, 'working-minutes/v3');
      }
    } finally {
      if (app.server.listening) await new Promise((r) => app.server.close(r));
      app.backups.stop();
      app.db.close();
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  });
});
