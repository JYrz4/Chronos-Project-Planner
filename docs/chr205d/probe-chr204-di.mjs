#!/usr/bin/env node
// CHR-204-DI — Adversarial verification probe across backward scheduling,
// recurrences, task splitting, deepFreeze, cache invalidation, previewRemaining,
// evaluateTemporalIntent, interval costs, segmented baselines, and 5k handler profiling.
// Runs read-only against <repo>\dist-server.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dir = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(process.argv[2] ?? path.resolve(__dir, '..', '..'));
const imp = (rel) => import(pathToFileURL(path.join(repo, 'dist-server', rel)).href);

const { emptyMinuteTask, newProfessionalPlan, engineForPlan } = await imp('engine/professional-types.js');
const { CalendarIndex, ProjectClock, WorkAxis } = await imp('engine/professional-calendar.js');
const { placeWithCuts, earliestWithCuts, latestWithCuts, splitSummary } = await imp('engine/professional-splits.js');
const { scheduleProfessional } = await imp('engine/professional-scheduler.js');
const { validateProfessionalPlan } = await imp('engine/professional-validation.js');
const { registerTrustedPlan, validateProjectPayload } = await imp('engine/validation.js');
const { createMinuteProject } = await imp('engine/professional-conversion.js');
const { classifyPlanDelta, refreshScheduleTitles } = await imp('engine/professional-cache.js');
const { previewSeries, isSeriesException } = await imp('engine/professional-recurrence.js');
const { splitTaskCommand, joinAllCutsCommand } = await imp('engine/professional-split-commands.js');
const { updateTaskCommand, createPlanPatch, applyPlanPatch } = await imp('engine/professional-commands.js');
const { createTemporalEditContext, evaluateTemporalIntent } = await imp('engine/professional-temporal-edit.js');
const { analyzeMinuteLoad, previewLeveling } = await imp('engine/professional-resources.js');
const { newManagement } = await imp('engine/management-types.js');
const { calculatePlanCosts, captureEconomicBaseline, plannedAt } = await imp('engine/management-economics.js');
const { previewRemaining } = await imp('engine/management-planning.js');
const { taskTransition } = await imp('engine/management-validation.js');
const { ChronosDatabase } = await imp('server/db.js');

const checks = [];
const defects = [];
const record = (id, severity, status, detail) => {
  checks.push({ id, severity, status, detail });
  if (status === 'DEFECT') defects.push({ id, severity, detail });
};

const D0 = Date.UTC(2026, 0, 5, 0, 0) / 60000; // Mon 2026-01-05 00:00 UTC
const at = (dayOff, h, m = 0) => D0 + dayOff * 1440 + h * 60 + m;

// -------------------------------------------------------------------
// DI-01: deepFreeze against shallowly pre-frozen outer object & shared DAG
// -------------------------------------------------------------------
{
  const p = newProfessionalPlan('UTC', at(0, 8));
  const sharedGap = { basis: 'elapsed', minutes: 60 };
  const preFrozenCut = Object.freeze({ id: 'c1', after: 60, gap: sharedGap }); // shallowly frozen!
  p.engine = 'working-minutes/v4';
  p.tasks = [{
    ...emptyMinuteTask('t1', 'PreFrozen', 180),
    cuts: [preFrozenCut],
  }];
  Object.freeze(p.tasks); // also shallowly frozen!
  registerTrustedPlan(p);
  let mutatedNestedGap = false;
  let mutatedTaskField = false;
  try { p.tasks[0].cuts[0].gap.minutes = -999; mutatedNestedGap = true; } catch {}
  try { p.tasks[0].duration = -10; mutatedTaskField = true; } catch {}
  const proj = createMinuteProject('PF', '2026-01-05T08:00', 'UTC');
  proj.professionalPlan = p;
  const acceptedCorrupted = mutatedNestedGap && mutatedTaskField && validateProjectPayload(proj, { trustedPlan: p }).ok;
  record('CHR-204-DI-01-deepFreeze-shallow-prefrozen', 'HIGH', acceptedCorrupted ? 'DEFECT' : 'PASS', {
    mutatedNestedGap,
    mutatedTaskField,
    gapAfterAttempt: p.tasks[0].cuts[0].gap.minutes,
    durationAfterAttempt: p.tasks[0].duration,
    acceptedCorrupted,
    rootCause: 'engine/validation.ts deepFreeze() returns early on Object.isFrozen(current), skipping mutable children of shallowly frozen objects.',
  });
}

// -------------------------------------------------------------------
// DI-02: evaluateTemporalIntent preview ignores task.cuts & cutsConflictWithDuration
// -------------------------------------------------------------------
{
  const p = newProfessionalPlan('UTC', at(0, 8));
  p.engine = 'working-minutes/v4';
  p.tasks = [{
    ...emptyMinuteTask('t1', 'Split Drag', 180),
    cuts: [{ id: 'c1', after: 60, gap: { basis: 'elapsed', minutes: 120 }, reason: 'Secado' }],
  }];
  const sched = scheduleProfessional(p);
  const ctx = createTemporalEditContext(p, sched);
  const prevMove = evaluateTemporalIntent(ctx, { kind: 'move', taskId: 't1', deltaMinutes: 60, snapMinutes: 15 }, { mode: 'preview' });
  const exactMove = evaluateTemporalIntent(ctx, { kind: 'move', taskId: 't1', deltaMinutes: 60, snapMinutes: 15 }, { mode: 'exact' });
  const previewMismatch = prevMove.feasible?.end !== exactMove.feasible?.end;
  // Also test shrinking duration past cut via preview vs exact
  const prevShrink = evaluateTemporalIntent(ctx, { kind: 'change-finish', taskId: 't1', deltaMinutes: -180, snapMinutes: 15 }, { mode: 'preview' });
  const exactShrink = evaluateTemporalIntent(ctx, { kind: 'change-finish', taskId: 't1', deltaMinutes: -180, snapMinutes: 15 }, { mode: 'exact' });
  record('CHR-204-DI-02-temporal-edit-ignores-cuts', 'HIGH', (previewMismatch || (prevShrink.ok && !exactShrink.ok)) ? 'DEFECT' : 'PASS', {
    previewMove: prevMove.feasible,
    exactMove: exactMove.feasible,
    previewMoveDivergesFromExact: previewMismatch,
    previewShrinkOk: prevShrink.ok,
    exactShrinkOk: exactShrink.ok,
    exactShrinkError: exactShrink.blockedReason,
  });
}

// -------------------------------------------------------------------
// DI-03: previewRemaining on in-progress split task with remaining.duration <= cut.after
// -------------------------------------------------------------------
{
  const p = newProfessionalPlan('UTC', at(0, 8));
  p.engine = 'working-minutes/v4';
  p.tasks = [{
    ...emptyMinuteTask('t1', 'En curso dividida', 180),
    cuts: [{ id: 'c1', after: 120, gap: { basis: 'elapsed', minutes: 60 } }],
  }];
  const m = newManagement(at(0, 11), 'EUR');
  m.execution = [
    { id: 'ex1', taskId: 't1', at: at(0, 11), recordedAt: '2026-01-05T11:00:00.000Z', replaces: null, source: 'Parte', kind: 'progress', state: 'active', physical: 5000, actualStart: at(0, 8), actualFinish: null },
    { id: 'ex2', taskId: 't1', at: at(0, 11), recordedAt: '2026-01-05T11:00:00.000Z', replaces: null, source: 'Parte', kind: 'remaining', duration: 60, work: null },
  ];
  const res = previewRemaining(p, m, '2026-01-05T11:00:00.000Z');
  record('CHR-204-DI-03-previewRemaining-split-task', 'HIGH', res.forecast === null ? 'DEFECT' : 'PASS', {
    forecast: res.forecast,
    issues: res.issues,
    note: res.forecast === null ? 'previewRemaining sustituyó duration por remaining.duration (60) conservando task.cuts (after=120), rompiendo la previsión.' : 'ok',
  });
}

// -------------------------------------------------------------------
// DI-04: previewLeveling silently drops backward plans & caps 5k tasks at 4 attempts
// -------------------------------------------------------------------
{
  const pBack = newProfessionalPlan('UTC', at(0, 8));
  pBack.engine = 'working-minutes/v2';
  pBack.backward = { finishBy: at(2, 17), useStart: false };
  pBack.resources = [{ id: 'r1', name: 'Ana', kind: 'person', calendarId: null, capacityPct: 100, rate: 50, unit: '', availability: [] }];
  pBack.tasks = [
    { ...emptyMinuteTask('a', 'A', 120), constraint: { kind: 'ALAP', at: null }, assignments: [{ resourceId: 'r1', amount: 100 }] },
    { ...emptyMinuteTask('b', 'B', 120), constraint: { kind: 'ALAP', at: null }, assignments: [{ resourceId: 'r1', amount: 100 }] },
  ];
  const lvlBack = previewLeveling(pBack);
  const backExcess = lvlBack.after.resources[0].excessMinutes;
  record('CHR-204-DI-04-leveling-backward-not-implemented', 'MEDIUM', backExcess > 0 ? 'LIMITATION' : 'PASS', {
    beforeExcess: lvlBack.before.resources[0].excessMinutes,
    afterExcess: backExcess,
    limited: lvlBack.limited,
    changes: lvlBack.changes.length,
  });

  // Check huge calendar span hitting 300,000 op cap in analyzeMinuteLoad
  const pSpan = newProfessionalPlan('UTC', at(0, 8));
  pSpan.resources = Array.from({ length: 120 }, (_, i) => ({ id: `r${i}`, name: `R${i}`, kind: 'person', calendarId: null, capacityPct: 100, rate: 10, unit: '', availability: [] }));
  pSpan.tasks = [
    emptyMinuteTask('s1', 'Inicio', 60),
    { ...emptyMinuteTask('s2', 'Fin lejano', 60), constraint: { kind: 'SNET', at: at(3000, 8) } },
  ];
  const schedSpan = scheduleProfessional(pSpan);
  const loadSpan = analyzeMinuteLoad(pSpan, schedSpan);
  record('CHR-204-DI-05-load-cap-wide-horizon', 'MEDIUM', !loadSpan.complete ? 'LIMITATION' : 'PASS', {
    resourcesAnalyzed: loadSpan.resources.length,
    totalResources: pSpan.resources.length,
    complete: loadSpan.complete,
  });
}

// -------------------------------------------------------------------
// DI-06: Combined professional scenario: backward + recurrence + split +
//        huge 30-day calendar gap + FS/SS/FF/SF + interval rates + flat PV +
//        segmented historical baseline + SQLite persistence + undo/redo
// -------------------------------------------------------------------
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chr204di-'));
  const db = new ChronosDatabase(path.join(tmpDir, 'test.sqlite'));
  try {
    const baseProj = createMinuteProject('Escenario Combinado CHR-204-DI', '2026-01-05T08:00', 'UTC');
    const p = baseProj.professionalPlan;
    // Huge 30-day closure gap (Jan 12 .. Feb 10)
    const closures = [];
    for (let d = 7; d < 37; d++) {
      const iso = new Date((D0 + d * 1440) * 60000).toISOString().slice(0, 10);
      closures.push({ date: iso, shifts: [], label: `Cierre ${iso}` });
    }
    p.calendars[0].exceptions = closures;
    p.engine = 'working-minutes/v2';
    p.backward = { finishBy: at(45, 17), useStart: false };
    p.resources = [
      { id: 'r1', name: 'Consultora', kind: 'person', calendarId: null, capacityPct: 100, rate: 20, unit: '', availability: [] },
      { id: 'm1', name: 'Kit', kind: 'material', calendarId: null, capacityPct: null, rate: 10, unit: 'ud', availability: [] },
    ];
    p.tasks = [
      { ...emptyMinuteTask('anchor', 'Entrega final', 0), constraint: { kind: 'ALAP', at: null } },
      { ...emptyMinuteTask('manualTask', 'Hito externo', 60), manual: { start: at(0, 8), end: at(0, 9) } },
      {
        ...emptyMinuteTask('fw', 'Trabajo fijo', 1),
        type: 'fixed-work', work: 120,
        assignments: [{ resourceId: 'r1', amount: 50 }],
        constraint: { kind: 'ALAP', at: null },
      },
    ];
    // Add recurring series (3 daily occurrences starting Jan 5 09:00, duration 180)
    const seriesRule = {
      start: '2026-01-05T09:00', frequency: 'daily', interval: 1, weekdays: [],
      ordinal: null, day: 5, count: 3, until: null, add: [], exclude: [], fold: 'earlier', policy: 'next',
    };
    const seriesTemplate = {
      title: 'Inspección', duration: 180, owner: 'Ana',
      assignments: [{ resourceId: 'r1', amount: 100 }, { resourceId: 'm1', amount: 1 }],
      basis: 'working', calendarId: null,
    };
    const rec = previewSeries(p, { scope: 'create', template: seriesTemplate, rule: seriesRule, reset: false });
    assert.deepEqual(rec.errors, []);
    assert.equal(rec.plan.engine, 'working-minutes/v3');

    // Link occurrence 0 (split below) -> fw -> anchor using SS/FS/FF
    const occ0 = rec.series.slots[0];
    const occ1 = rec.series.slots[1];
    const occ2 = rec.series.slots[2];
    const linked = {
      ...rec.plan,
      dependencies: [
        { id: 'd1', predecessorId: occ0.id, successorId: occ1.id, type: 'SS', lag: 60, basis: 'working' },
        { id: 'd2', predecessorId: occ1.id, successorId: occ2.id, type: 'FF', lag: 60, basis: 'working' },
        { id: 'd3', predecessorId: occ2.id, successorId: 'fw', type: 'FS', lag: 0, basis: 'working' },
        { id: 'd4', predecessorId: 'fw', successorId: 'anchor', type: 'FS', lag: 0, basis: 'working' },
      ],
    };

    // Split occ0: after 60 min, elapsed pause 60 min (crosses lunch 12-13 if shifted) AND add second cut after 120 with resumeNotBefore
    const splitCmd = splitTaskCommand(linked, occ0.id, {
      after: 60, gap: { basis: 'elapsed', minutes: 60 }, reason: 'Espera intermedia',
    });
    assert.equal(splitCmd.ok, true);
    assert.equal(splitCmd.plan.engine, 'working-minutes/v4');
    // Second cut across huge 30-day closure gap via working gap of 60 min
    const splitCmd2 = splitTaskCommand(splitCmd.plan, occ0.id, {
      after: 120, gap: { basis: 'working', minutes: 60 }, reason: 'Pausa larga',
    });
    assert.equal(splitCmd2.ok, true);

    // Verify independent calculation on occ0:
    // Fixed start at Jan 5 09:00 (series slot nominal -> MSO):
    //   Block 1 (60m): 09:00–10:00
    //   Pause 1 (elapsed 60m): 10:00–11:00
    //   Block 2 (60m): 11:00–12:00
    //   Pause 2 (working 60m): lunch 12–13 skipped -> 13:00–14:00 (overlapNonWorkingMinutes = 60? NO: gapStart=12:00, working shift(12:00, 60) = 14:00 -> overlapNonWorkingMinutes=60!)
    //   Block 3 (60m): 14:00–15:00
    const combinedPlan = splitCmd2.plan;
    const sched = scheduleProfessional(combinedPlan);
    assert.equal(sched.valid, true, JSON.stringify(sched.conflicts));
    const tOcc0 = sched.byTask.get(occ0.id);
    const expectedOcc0Segs = [
      { start: at(0, 9), end: at(0, 10) },
      { start: at(0, 11), end: at(0, 12) },
      { start: at(0, 14), end: at(0, 15) },
    ];
    assert.deepEqual(tOcc0.segments, expectedOcc0Segs);
    const sumOcc0 = splitSummary(tOcc0);
    assert.equal(sumOcc0.activeMinutes, 180);
    assert.equal(sumOcc0.elapsedMinutes, 360);
    assert.equal(sumOcc0.nonWorkingInsidePausesMinutes, 60);

    // Verify rule change preserves split exception when reset=false, and blocks shrinking past cut
    const editAll = previewSeries(combinedPlan, {
      scope: 'all', seriesId: rec.series.id, rule: { ...seriesRule, count: 4 }, template: { ...seriesTemplate, title: 'Inspección v2' }, reset: false,
    });
    assert.deepEqual(editAll.errors, []);
    assert.equal(editAll.plan.engine, 'working-minutes/v4');
    assert.equal(editAll.plan.tasks.find((t) => t.id === occ0.id).cuts.length, 2);
    assert.equal(isSeriesException(editAll.plan.tasks.find((t) => t.id === occ0.id), editAll.series, editAll.series.slots[0]), true);

    // Economics: rate changes from 20 EUR/h to 30 EUR/h at 11:00 + material 1 kit @ 10 EUR + fixed 5 EUR
    // Block 1 (09-10, 60m @ 20€/h) = 20€, Block 2 (11-12, 60m @ 30€/h) = 30€, Block 3 (14-15, 60m @ 30€/h) = 30€
    // Material 1 * 10€ = 10€, Fixed = 5€ => Total = 95€ (9500 cents)
    const mgmt = newManagement(at(0, 10, 30), 'EUR');
    mgmt.rates = [
      { resourceId: 'r1', from: at(0, 0), amount: 2000, source: 'R1' },
      { resourceId: 'r1', from: at(0, 11), amount: 3000, source: 'R2' },
      { resourceId: 'm1', from: at(0, 0), amount: 1000, source: 'M1' },
    ];
    mgmt.budgets = [{ taskId: occ0.id, fixed: 500, total: 9000, source: 'B1' }];
    const costs = calculatePlanCosts(combinedPlan, mgmt, sched);
    const cOcc0 = costs.find((c) => c.taskId === occ0.id);
    assert.equal(cOcc0.plannedCost, 9500);
    const econBase = captureEconomicBaseline(combinedPlan, mgmt, sched, 'eb-comb', 'Base combinada', '2026-01-05T08:00:00.000Z');
    const bOcc0 = econBase.entries.find((e) => e.taskId === occ0.id);
    assert.equal(plannedAt(bOcc0, at(0, 10, 0)), 3000);
    assert.equal(plannedAt(bOcc0, at(0, 10, 30)), 3000); // flat during pause 1!
    assert.equal(plannedAt(bOcc0, at(0, 12, 30)), 6000); // flat during lunch+pause 2!
    assert.equal(plannedAt(bOcc0, at(0, 13, 30)), 6000); // flat during pause 2!
    assert.equal(plannedAt(bOcc0, at(0, 15, 0)), 9000);

    // SQLite persist & reload + Undo/Redo patch exact round-trip + cache invalidation
    const fullProj = { ...baseProj, modelVersion: 4, professionalPlan: combinedPlan, management: mgmt };
    const stored = db.insertProject(fullProj);
    const reloaded = db.getProject(stored.id);
    assert.equal(reloaded.professionalPlan.engine, 'working-minutes/v4');
    assert.deepEqual(reloaded.professionalPlan.tasks.find((t) => t.id === occ0.id).cuts, combinedPlan.tasks.find((t) => t.id === occ0.id).cuts);

    // Undo / redo back to v3
    const patch = createPlanPatch(linked, combinedPlan, 'Dividir en serie inversa');
    assert.deepEqual(applyPlanPatch(combinedPlan, patch, 'undo'), linked);
    assert.deepEqual(applyPlanPatch(linked, patch, 'redo'), combinedPlan);

    // Cache invalidation check: joining cuts sets temporal: true, resources: true
    const joined = joinAllCutsCommand(combinedPlan, occ0.id);
    assert.equal(joined.ok, true);
    assert.equal(joined.plan.engine, 'working-minutes/v3');
    const delta = classifyPlanDelta(combinedPlan, joined.plan);
    assert.equal(delta.temporal, true);
    assert.equal(delta.resources, true);

    // Check taskTransition blocks deleting occ0 while it has budget/execution
    const transErr = taskTransition(combinedPlan, { ...linked, tasks: linked.tasks.filter((t) => t.id !== occ0.id), dependencies: [] }, mgmt);
    assert.ok(transErr !== null);

    // Also test huge 30-day gap for a split task whose working pause crosses the ENTIRE closure
    const pGap = structuredClone(p);
    pGap.engine = 'working-minutes/v4';
    pGap.backward = { finishBy: at(45, 17), useStart: false };
    pGap.dependencies = [];
    pGap.tasks = [{
      ...emptyMinuteTask('gapTask', 'Cruza cierre 30 días', 120),
      constraint: { kind: 'ALAP', at: null },
      cuts: [{ id: 'cg', after: 60, gap: { basis: 'elapsed', minutes: 60 } }],
    }];
    const rGap = scheduleProfessional(pGap);
    assert.equal(rGap.valid, true);
    // Placed right at Feb 19 (day 45): 14:00-15:00 + pause 15:00-16:00 + 16:00-17:00
    assert.deepEqual(rGap.byTask.get('gapTask').segments, [
      { start: at(45, 14), end: at(45, 15) },
      { start: at(45, 16), end: at(45, 17) },
    ]);

    record('CHR-204-DI-06-combined-scenario-independent-check', 'INFO', 'PASS', {
      occ0Segments: expectedOcc0Segs,
      occ0CostCents: cOcc0.plannedCost,
      pvDuringPause1: plannedAt(bOcc0, at(0, 10, 30)),
      pvDuringPause2: plannedAt(bOcc0, at(0, 13, 30)),
      enginePromotionCycle: 'v2 -> v3 -> v4 -> v3',
      hugeGapValid: rGap.valid,
      taskTransitionBlockedDelete: transErr,
    });
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

// -------------------------------------------------------------------
// DI-07: Check micro-breakdown of 5000-sparse-backward-mgmt handler latency
// -------------------------------------------------------------------
let profile5k = null;
{
  const project = createMinuteProject('Profile 5k', '2026-01-05T08:00', 'Europe/Madrid');
  const p = project.professionalPlan;
  p.engine = 'working-minutes/v2';
  p.backward = { finishBy: p.start + 1440 * 1500, useStart: true };
  p.resources = [
    { id: 'r1', name: 'Ana', kind: 'person', calendarId: null, capacityPct: 100, rate: 50, unit: '', availability: [] },
    { id: 'r2', name: 'Luis', kind: 'person', calendarId: null, capacityPct: 100, rate: 60, unit: '', availability: [] },
  ];
  for (let i = 0; i < 5000; i++) {
    const t = emptyMinuteTask(`t${i}`, `Actividad ${i}`, 60);
    t.constraint.kind = 'ALAP';
    t.assignments = [{ resourceId: i % 2 === 0 ? 'r1' : 'r2', amount: 50 }];
    p.tasks.push(t);
    if (i > 0) p.dependencies.push({ id: `e${i}`, predecessorId: `t${i - 1}`, successorId: t.id, lag: 0, basis: 'working', type: 'FS' });
  }
  const sched = scheduleProfessional(p);
  const m = newManagement(sched.finish, 'EUR');
  m.budgets = p.tasks.map((t, i) => ({ taskId: t.id, total: 10000 + (i % 5) * 1000, fixed: 5000, source: 'PO' }));
  m.rates = [
    { resourceId: 'r1', from: p.start, amount: 5000, source: 'Contrato' },
    { resourceId: 'r2', from: p.start, amount: 6000, source: 'Contrato' },
  ];
  m.baselines.push(captureEconomicBaseline(p, m, sched, 'bl1', 'Base económica', '2026-01-05T08:00:00.000Z'));
  m.activeBaselineId = 'bl1';
  project.modelVersion = 4;
  project.management = m;

  const measure = (fn, iters = 5) => {
    fn();
    const arr = [];
    for (let i = 0; i < iters; i++) { const t0 = performance.now(); fn(); arr.push(performance.now() - t0); }
    arr.sort((a, b) => a - b);
    return +arr[Math.floor(arr.length / 2)].toFixed(2);
  };
  // Use a fresh clone for deepFreeze measurement so subsequent iterations measure cold freeze cost.
  const freezeTimes = [];
  for (let i = 0; i < 3; i++) {
    const cloned = structuredClone(p);
    const t0 = performance.now();
    registerTrustedPlan(cloned);
    freezeTimes.push(+(performance.now() - t0).toFixed(2));
  }
  const freezeRevisitTimes = [];
  const frozenPlan = structuredClone(p);
  registerTrustedPlan(frozenPlan);
  for (let i = 0; i < 3; i++) {
    const t0 = performance.now();
    registerTrustedPlan(frozenPlan);
    freezeRevisitTimes.push(+(performance.now() - t0).toFixed(2));
  }
  const updated = updateTaskCommand(p, 't4999', (t) => ({ ...t, title: 'Actividad 4999 editada' }));
  const nextProj = { ...project, professionalPlan: updated.plan };

  profile5k = {
    payloadBytes: Buffer.byteLength(JSON.stringify(project), 'utf8'),
    updateTaskCommandMs: measure(() => updateTaskCommand(p, 't4999', (t) => ({ ...t, title: 'Editada' })), 5),
    createPlanPatchMs: measure(() => createPlanPatch(p, updated.plan, 'Rename'), 5),
    taskTransitionMs: measure(() => taskTransition(p, updated.plan, m), 5),
    deepFreezeColdMs: freezeTimes,
    deepFreezeRevisitMs: freezeRevisitTimes,
    validateProjectFullMs: measure(() => validateProjectPayload(nextProj), 5),
    validateProjectWithTrustedPlanMs: measure(() => {
      const fresh = structuredClone(updated.plan);
      registerTrustedPlan(fresh);
      return validateProjectPayload({ ...project, professionalPlan: fresh }, { trustedPlan: fresh });
    }, 3),
    structuredCloneProjectMs: measure(() => structuredClone(project), 3),
    jsonStringifyProjectMs: measure(() => JSON.stringify(project), 5),
    scheduleProfessionalMs: measure(() => scheduleProfessional(p), 5),
    classifyPlanDeltaMs: measure(() => classifyPlanDelta(p, updated.plan), 5),
    analyzeMinuteLoadMs: measure(() => analyzeMinuteLoad(p, sched), 5),
    note: 'CPU 1x en Node v24; bajo ralentización CPU 4x de Chromium multiplicar aprox. ×3.5–4.5 más GC/Angular.',
  };
}

const out = {
  repo,
  capturedAt: new Date().toISOString(),
  nodeVersion: process.version,
  totalChecks: checks.length,
  defectsFound: defects.length,
  defects,
  checks,
  profile5k,
};
const outPath = path.join(__dir, 'probe-chr204-di-results.json');
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
