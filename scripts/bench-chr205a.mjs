#!/usr/bin/env node
// Separate-phase benchmark for CHR-205-A resource leveling on 1,000 and 5,000 tasks.
// Measures profileMs, generationMs, doubleJustifyMs, verifyMs, totalMs, cloneMs,
// payload size, and RSS memory independently across sparse/dense & forward/backward.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { createMinuteProject } from '../dist-server/engine/professional-conversion.js';
import { emptyMinuteTask, MINUTES_PER_DAY } from '../dist-server/engine/professional-types.js';
import { scheduleProfessional } from '../dist-server/engine/professional-scheduler.js';
import { generateLevelingProposal } from '../dist-server/engine/professional-leveling.js';
import { newManagement } from '../dist-server/engine/management-types.js';
import { captureEconomicBaseline } from '../dist-server/engine/management-economics.js';

const outFile = process.argv[2] ?? '';

function makeScenario({ n, dense, mode, resCount, contentionPct, withEconomics, withSplits }) {
  const label = `${n}-${dense ? 'dense' : 'sparse'}-${mode}-r${resCount}-c${contentionPct}`;
  const project = createMinuteProject(`Bench ${label}`, '2026-01-05T08:00', 'Europe/Madrid');
  const p = project.professionalPlan;
  p.engine = withSplits ? 'working-minutes/v4' : mode === 'backward' ? 'working-minutes/v2' : 'working-minutes/v1';
  if (mode === 'backward') {
    p.backward = { finishBy: p.start + MINUTES_PER_DAY * 300, useStart: true };
  }
  p.resources = Array.from({ length: resCount }, (_, i) => ({
    id: `r${i}`, name: `Recurso ${i}`, kind: 'person', calendarId: null, capacityPct: 100, rate: 50, unit: '', availability: [],
  }));
  // Add 3 heterogeneous calendars
  for (let offset = 15; offset <= 45; offset += 15) {
    const c = structuredClone(p.calendars[0]);
    c.id = `cal${offset}`;
    for (const day of c.week) for (const shift of day) { shift.start += offset; shift.end += offset; }
    p.calendars.push(c);
  }
  for (let i = 0; i < n; i++) {
    const t = emptyMinuteTask(`t${i}`, `Act ${i}`, withSplits && i % 20 === 0 ? 120 : 60);
    t.constraint.kind = mode === 'backward' ? 'ALAP' : 'ASAP';
    t.calendarId = p.calendars[i % p.calendars.length].id;
    // Assign shared resources inside parallel waves of 16 so every scenario has genuine contention
    const wave = Math.floor(i / 16);
    const slot = i % 16;
    const rIdx = slot % Math.max(1, Math.min(resCount, 4));
    t.assignments = [{ resourceId: `r${rIdx}`, amount: contentionPct }];
    if (withSplits && i % 20 === 0) {
      t.cuts = [{ id: `c-${i}`, after: 60, gap: { basis: 'elapsed', minutes: 30 }, reason: 'Pausa' }];
    }
    p.tasks.push(t);
    // Connect each task in wave W to wave W-1 so waves overlap 16-wide with real multi-branch contention
    if (wave > 0) {
      const kMax = dense ? 3 : 1;
      for (let k = 0; k < kMax; k++) {
        const predIdx = (wave - 1) * 16 + ((slot + k) % 16);
        p.dependencies.push({
          id: `e${i}-${k}`,
          predecessorId: `t${predIdx}`,
          successorId: t.id,
          type: 'FS',
          lag: 0,
          basis: 'working',
        });
      }
    }
  }
  const origSched = scheduleProfessional(p);
  assert.ok(origSched.valid, `invalid bench scenario ${label}`);
  let mgmt;
  if (withEconomics) {
    mgmt = newManagement(origSched.finish, 'EUR');
    mgmt.rates = p.resources.map((r) => ({ resourceId: r.id, from: p.start, amount: 5000, source: 'Tarifa' }));
    mgmt.budgets = p.tasks.map((t) => ({ taskId: t.id, total: 10000, fixed: 2000, source: 'PO' }));
    mgmt.baselines.push(captureEconomicBaseline(p, mgmt, origSched, 'b1', 'Base', '2026-01-05T08:00:00.000Z'));
    mgmt.activeBaselineId = 'b1';
  }
  return { label, p, origSched, mgmt };
}

const matrix = [
  { n: 1000, dense: false, mode: 'forward', resCount: 4, contentionPct: 60, withEconomics: true, withSplits: true },
  { n: 1000, dense: true, mode: 'forward', resCount: 8, contentionPct: 80, withEconomics: true, withSplits: true },
  { n: 1000, dense: false, mode: 'backward', resCount: 4, contentionPct: 60, withEconomics: false, withSplits: false },
  { n: 1000, dense: true, mode: 'backward', resCount: 20, contentionPct: 100, withEconomics: true, withSplits: false },
  { n: 5000, dense: false, mode: 'forward', resCount: 10, contentionPct: 60, withEconomics: true, withSplits: true },
  { n: 5000, dense: true, mode: 'forward', resCount: 20, contentionPct: 80, withEconomics: false, withSplits: false },
  { n: 5000, dense: false, mode: 'backward', resCount: 20, contentionPct: 60, withEconomics: false, withSplits: false },
  { n: 5000, dense: true, mode: 'backward', resCount: 40, contentionPct: 60, withEconomics: true, withSplits: false },
];

const rows = [];
for (const spec of matrix) {
  const { label, p, origSched, mgmt } = makeScenario(spec);
  if (global.gc) global.gc();
  const tClone0 = performance.now();
  const cloned = structuredClone(p);
  const cloneMs = +(performance.now() - tClone0).toFixed(2);
  const payloadKB = +(Buffer.byteLength(JSON.stringify(p)) / 1024).toFixed(1);

  const prop = generateLevelingProposal(
    cloned,
    { timeBudgetMs: 4000, maxAttempts: 4 },
    { originalSchedule: origSched, management: mgmt },
  );
  const rssMiB = +(process.memoryUsage().rss / (1024 * 1024)).toFixed(1);
  rows.push({
    label,
    tasks: spec.n,
    resources: spec.resCount,
    status: prop.status,
    attempts: prop.attempts,
    excessBefore: prop.metricsBefore.excessMinutes,
    excessAfter: prop.metricsAfter.excessMinutes,
    movedTasks: prop.metricsAfter.movedTasksCount,
    verified: prop.verification.feasible,
    invariantsIntact: prop.verification.invariantsIntact,
    timings: prop.timings,
    workerEstimate: { cloneMs, payloadKB },
    rssMiB,
  });
}

const report = {
  capturedAt: new Date().toISOString(),
  nodeVersion: process.version,
  rows,
};
if (outFile) fs.writeFileSync(outFile, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
