#!/usr/bin/env node
// Split-aware scale benchmark for CHR-204-C:
// Measures validate, schedule, analyzeMinuteLoad, economics, and SQLite round-trip
// on 1,000 and 5,000 task networks (sparse & dense, forward & backward) where 20%
// of tasks are split with 1..3 cuts (working / elapsed / resumeNotBefore).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createMinuteProject } from '../dist-server/engine/professional-conversion.js';
import { emptyMinuteTask } from '../dist-server/engine/professional-types.js';
import { scheduleProfessional } from '../dist-server/engine/professional-scheduler.js';
import { analyzeMinuteLoad } from '../dist-server/engine/professional-resources.js';
import { validateProfessionalPlan } from '../dist-server/engine/professional-validation.js';
import { newManagement } from '../dist-server/engine/management-types.js';
import { captureEconomicBaseline, projectEconomics } from '../dist-server/engine/management-economics.js';
import { ChronosDatabase } from '../dist-server/server/db.js';

const outFile = process.argv[2] ?? '';

function stats(values) {
  const s = [...values].sort((a, b) => a - b);
  const pick = (p) => +s[Math.min(s.length - 1, Math.floor((s.length - 1) * p))].toFixed(2);
  return { n: s.length, medianMs: pick(0.5), p95Ms: pick(0.95), maxMs: +s[s.length - 1].toFixed(2) };
}

function bench(fn, iters = 7) {
  fn();
  const times = [];
  for (let i = 0; i < iters; i++) {
    const t0 = performance.now();
    fn();
    times.push(performance.now() - t0);
  }
  return stats(times);
}

function makeSplitScenario({ n, dense, mode, cutsPerSplit }) {
  const label = `${n}-${dense ? 'dense' : 'sparse'}-${mode}-split${cutsPerSplit}`;
  const project = createMinuteProject(`Bench ${label}`, '2026-01-05T08:00', 'Europe/Madrid');
  const p = project.professionalPlan;
  p.engine = 'working-minutes/v4';
  if (mode === 'backward') {
    p.backward = { finishBy: p.start + 1440 * 2400, useStart: true };
  }
  p.resources = [
    { id: 'r1', name: 'Ana', kind: 'person', calendarId: null, capacityPct: 100, rate: 50, unit: '', availability: [] },
    { id: 'r2', name: 'Luis', kind: 'person', calendarId: null, capacityPct: 100, rate: 60, unit: '', availability: [] },
  ];
  for (let offset = 10; offset <= 60; offset += 10) {
    const c = structuredClone(p.calendars[0]);
    c.id = `cal${offset}`;
    for (const day of c.week) for (const shift of day) { shift.start += offset; shift.end += offset; }
    p.calendars.push(c);
  }
  for (let i = 0; i < n; i++) {
    const isSplit = i % 5 === 0;
    const t = emptyMinuteTask(`t${i}`, `Actividad ${i}`, isSplit ? 120 : 60);
    t.constraint.kind = mode === 'backward' ? 'ALAP' : 'ASAP';
    t.calendarId = p.calendars[i % 7].id;
    t.assignments = [{ resourceId: i % 2 === 0 ? 'r1' : 'r2', amount: 50 }];
    if (isSplit) {
      t.cuts = Array.from({ length: cutsPerSplit }, (_, ci) => ({
        id: `c-${i}-${ci}`,
        after: Math.round(((ci + 1) * 120) / (cutsPerSplit + 1)),
        gap: ci % 2 === 0
          ? { basis: 'elapsed', minutes: 45 }
          : { basis: 'working', minutes: 30 },
        reason: 'Pausa técnica',
      }));
    }
    p.tasks.push(t);
    for (let k = 1; k <= Math.min(i, dense ? 5 : 1); k++) {
      p.dependencies.push({
        id: `e${i}-${k}`,
        predecessorId: `t${i - k}`,
        successorId: t.id,
        lag: dense ? 5 * k - 15 : 0,
        basis: k % 2 ? 'working' : 'elapsed',
        type: dense ? ['', 'FS', 'SS', 'FF', 'SF', 'FS'][k] : 'FS',
      });
    }
  }
  const sched = scheduleProfessional(p);
  assert.ok(sched.valid, `Invalid split scenario ${label}: ${JSON.stringify(sched.conflicts.slice(0, 2))}`);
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
  return { label, project, sched };
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chronos-bench-204c-'));
const db = new ChronosDatabase(path.join(tmpDir, 'bench.sqlite'));
const results = [];
try {
  const matrix = [
    { n: 1000, dense: false, mode: 'forward', cutsPerSplit: 1 },
    { n: 1000, dense: true, mode: 'forward', cutsPerSplit: 2 },
    { n: 1000, dense: false, mode: 'backward', cutsPerSplit: 1 },
    { n: 1000, dense: true, mode: 'backward', cutsPerSplit: 3 },
    { n: 5000, dense: false, mode: 'forward', cutsPerSplit: 1 },
    { n: 5000, dense: true, mode: 'forward', cutsPerSplit: 1 },
    { n: 5000, dense: false, mode: 'backward', cutsPerSplit: 1 },
    { n: 5000, dense: true, mode: 'backward', cutsPerSplit: 2 },
  ];
  for (const spec of matrix) {
    const { label, project, sched } = makeSplitScenario(spec);
    const p = project.professionalPlan;
    const splitTasks = p.tasks.filter((t) => (t.cuts?.length ?? 0) > 0).length;
    const totalCuts = p.tasks.reduce((s, t) => s + (t.cuts?.length ?? 0), 0);
    const row = {
      label,
      tasks: p.tasks.length,
      deps: p.dependencies.length,
      splitTasks,
      totalCuts,
      validate: bench(() => { assert.ok(!('error' in validateProfessionalPlan(p))); }, 5),
      schedule: bench(() => { assert.ok(scheduleProfessional(p).valid); }, 7),
      load: bench(() => { analyzeMinuteLoad(p, sched); }, 5),
      economics: bench(() => { projectEconomics(p, project.management, sched, project.management.statusAt); }, 5),
      sqliteRoundTrip: bench(() => {
        const rec = db.insertProject({ ...project, id: `p-${Math.random().toString(36).slice(2)}` });
        const loaded = db.getProject(rec.id);
        assert.equal(loaded.professionalPlan.engine, 'working-minutes/v4');
      }, 3),
      rssMiB: +(process.memoryUsage().rss / 1048576).toFixed(1),
    };
    results.push(row);
    console.log(JSON.stringify(row));
  }
} finally {
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

const payload = { capturedAt: new Date().toISOString(), nodeVersion: process.version, results };
if (outFile) fs.writeFileSync(outFile, JSON.stringify(payload, null, 2));
