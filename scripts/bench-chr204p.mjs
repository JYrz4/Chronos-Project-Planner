#!/usr/bin/env node
// Reproducible multi-scale benchmark for CHR-204-P:
//   - 1,000 sparse / 1,000 dense / 5,000 sparse / 5,000 dense (forward + backward)
//   - Active management economics, baselines & renewable resources
//   - Node micro-benchmarks (median / p95 / max)
//   - Real headless Chromium (--disable-gpu) CPU 1x and 4x:
//     edit handlerMs, twoFramesMs, persistenceMs, longTasks (PerformanceObserver),
//     draft write latency, synthetic pointermove vs Playwright IPC mouse.move
// Usage:
//   node scripts/bench-chr204p.mjs [output-json-path]
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { chromium } from 'playwright-core';
import { createChronosApp } from '../dist-server/server/app.js';
import { createMinuteProject } from '../dist-server/engine/professional-conversion.js';
import { emptyMinuteTask } from '../dist-server/engine/professional-types.js';
import { scheduleProfessional } from '../dist-server/engine/professional-scheduler.js';
import { analyzeMinuteLoad } from '../dist-server/engine/professional-resources.js';
import { validateProfessionalPlan } from '../dist-server/engine/professional-validation.js';
import { validateProjectPayload } from '../dist-server/engine/validation.js';
import { createPlanPatch, updateTaskCommand, createTemporalEditContext, previewGanttDrag } from '../dist-server/engine/professional-commands.js';
import { newManagement } from '../dist-server/engine/management-types.js';
import { captureEconomicBaseline, projectEconomics } from '../dist-server/engine/management-economics.js';

const outFile = process.argv[2] ?? '';
const browserExe = process.env.CHRONOS_E2E_BROWSER
  ?? (fs.existsSync('C:/Program Files/Google/Chrome/Application/chrome.exe')
    ? 'C:/Program Files/Google/Chrome/Application/chrome.exe'
    : '');
assert.ok(browserExe, 'Set CHRONOS_E2E_BROWSER to a local Chromium executable.');

function stats(values) {
  const s = [...values].sort((a, b) => a - b);
  const pick = (p) => +s[Math.min(s.length - 1, Math.floor((s.length - 1) * p))].toFixed(2);
  return {
    n: s.length,
    medianMs: pick(0.5),
    p95Ms: pick(0.95),
    maxMs: +s[s.length - 1].toFixed(2),
  };
}

function bench(fn, iters = 7) {
  fn(); // warmup
  const times = [];
  for (let i = 0; i < iters; i++) {
    const t0 = performance.now();
    fn(i);
    times.push(performance.now() - t0);
  }
  return stats(times);
}

export function makeScenario({ n, dense, mode, withManagement }) {
  const label = `${n}-${dense ? 'dense' : 'sparse'}-${mode}${withManagement ? '-mgmt' : ''}`;
  const project = createMinuteProject(`Bench ${label}`, '2026-01-05T08:00', 'Europe/Madrid');
  const p = project.professionalPlan;
  if (mode === 'backward') {
    p.engine = 'working-minutes/v2';
    p.backward = { finishBy: p.start + 1440 * 1500, useStart: true };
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
    const t = emptyMinuteTask(`t${i}`, `Actividad ${i}`, 60);
    t.constraint.kind = mode === 'backward' ? 'ALAP' : 'ASAP';
    t.calendarId = p.calendars[i % 7].id;
    t.assignments = [{ resourceId: i % 2 === 0 ? 'r1' : 'r2', amount: 50 }];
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
  assert.ok(sched.valid, `Invalid scenario ${label}: ${JSON.stringify(sched.conflicts.slice(0, 2))}`);
  p.baseline = {
    name: 'Línea base',
    capturedAt: '2026-01-05T08:00:00.000Z',
    entries: [...sched.byTask.values()].map(({ taskId, start, end }) => ({ taskId, start, end })),
  };
  if (withManagement) {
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
  }
  return { label, project, sched };
}

const nodeResults = [];
const matrix = [
  { n: 1000, dense: false, mode: 'forward', withManagement: false },
  { n: 1000, dense: true, mode: 'forward', withManagement: false },
  { n: 1000, dense: false, mode: 'backward', withManagement: true },
  { n: 1000, dense: true, mode: 'backward', withManagement: true },
  { n: 5000, dense: false, mode: 'forward', withManagement: false },
  { n: 5000, dense: true, mode: 'forward', withManagement: false },
  { n: 5000, dense: false, mode: 'backward', withManagement: true },
  { n: 5000, dense: true, mode: 'backward', withManagement: true },
];

for (const cfg of matrix) {
  const { label, project, sched } = makeScenario(cfg);
  const p = project.professionalPlan;
  const after = { ...p, tasks: p.tasks.map((t, i) => (i === p.tasks.length - 1 ? { ...t, title: `${t.title} editada` } : t)) };
  const payloadBytes = Buffer.byteLength(JSON.stringify(project), 'utf8');
  const resMap = new Map(p.resources.map((r) => [r.id, r]));
  const ctx = createTemporalEditContext(p, sched, resMap);
  nodeResults.push({
    label,
    n: cfg.n,
    edges: p.dependencies.length,
    payloadMiB: +(payloadBytes / 1048576).toFixed(2),
    validateProfessionalPlan: bench(() => validateProfessionalPlan(p), 5),
    validateProjectPayload: bench(() => validateProjectPayload(project), 5),
    updateTaskCommandTitle: bench((i) => updateTaskCommand(p, `t${cfg.n - 1}`, (t) => ({ ...t, title: `Editada ${i}` })), 5),
    createPlanPatchTitle: bench(() => createPlanPatch(p, after, 'Renombrar'), 5),
    scheduleProfessional: bench(() => scheduleProfessional(p), 5),
    analyzeMinuteLoad: bench(() => analyzeMinuteLoad(p, sched), 5),
    economics: cfg.withManagement ? bench(() => projectEconomics(p, project.management, sched, project.management.statusAt), 5) : null,
    previewDrag60Frames: bench(() => {
      for (let f = 0; f < 60; f++) previewGanttDrag(p, p.tasks[0], sched.byTask.get('t0'), 'move', f * 15, 60, ctx);
    }, 5),
  });
}

// Browser measurements on 4 representative scenarios at CPU 1x and 4x
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'chronos-bench-204p-'));
const dbPath = path.join(tmpRoot, 'bench.sqlite');
const backupDir = path.join(tmpRoot, 'backups');
fs.mkdirSync(backupDir, { recursive: true });
const browserResults = [];
let app;
let browser;
try {
  app = createChronosApp({ dbPath, backupDir });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const url = `http://127.0.0.1:${app.server.address().port}`;
  browser = await chromium.launch({
    executablePath: browserExe,
    headless: true,
    args: ['--disable-gpu', '--disable-background-networking', '--disable-sync', '--no-first-run'],
  });
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 } });
  await context.route('**/*', (r) => new URL(r.request().url()).origin === url ? r.continue() : r.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(25_000);
  let putCount = 0;
  page.on('response', (res) => { if (res.request().method() === 'PUT') putCount++; });
  page.on('pageerror', (err) => console.error('[PAGEERR]', err.message));
  page.on('console', (msg) => { if (msg.type() === 'error') console.error('[CONSOLE]', msg.text()); });
  const cdp = await context.newCDPSession(page);

  const browserScenarios = [
    { n: 1000, dense: true, mode: 'backward', withManagement: true },
    { n: 5000, dense: false, mode: 'forward', withManagement: false },
    { n: 5000, dense: false, mode: 'backward', withManagement: true },
    { n: 5000, dense: true, mode: 'backward', withManagement: false },
  ];

  for (const cfg of browserScenarios) {
    const { label, project } = makeScenario(cfg);
    const saved = app.db.insertProject(project);
    for (const rate of [1, 4]) {
      await cdp.send('Emulation.setCPUThrottlingRate', { rate });
      await page.goto(url);
      await page.getByLabel(/^Proyecto activo/).selectOption(saved.id);
      const tOpen = performance.now();
      await page.goto(url + '/plan');
      await page.getByRole('button', { name: 'Profesional', exact: true }).click().catch(() => {});
      await page.getByRole('button', { name: 'Seleccionar Actividad 0', exact: true }).waitFor();
      const openMs = +(performance.now() - tOpen).toFixed(2);

      // Install PerformanceObserver for long tasks (>50ms)
      await page.evaluate(() => {
        window.__longTasks = [];
        try {
          new PerformanceObserver((list) => {
            for (const entry of list.getEntries()) window.__longTasks.push(+entry.duration.toFixed(2));
          }).observe({ entryTypes: ['longtask'] });
        } catch { /* unsupported */ }
      });

      const grid = page.getByLabel('Cronograma desplazable');
      await grid.evaluate((el) => { el.scrollTop = el.scrollHeight; });
      const last = page.locator(`[data-task-id="t${cfg.n - 1}"] .inline-title`);
      await last.waitFor();
      await page.waitForTimeout(100);

      const edits = [];
      const resizes = [];
      for (let rep = 0; rep < 3; rep++) {
        const beforePut = putCount;
        const res = await last.evaluate((input, suffix) => {
          window.__longTasks = [];
          const start = performance.now();
          const status = document.querySelector('#save-status-indicator');
          const persistence = new Promise((resolve, reject) => {
            let started = false;
            const seen = [status?.dataset?.state ?? null];
            const obs = new MutationObserver(() => {
              const st = status?.dataset?.state ?? null;
              seen.push(st);
              if (st === 'saving') started = true;
              if (started && st === 'saved') {
                obs.disconnect();
                clearTimeout(timer);
                resolve(+(performance.now() - start).toFixed(2));
              }
            });
            const timer = setTimeout(() => {
              obs.disconnect();
              reject(new Error(`save-timeout seen=${seen.join('>')} final=${status?.dataset?.state} title=${status?.title} connected=${input.isConnected} disabled=${input.disabled} val=${input.value}`));
            }, 8_000);
            obs.observe(status, { attributes: true, attributeFilter: ['data-state'] });
          });
          input.value = `Actividad ${suffix}`;
          input.dispatchEvent(new Event('change', { bubbles: true }));
          const handlerMs = +(performance.now() - start).toFixed(2);
          const visual = new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(+(performance.now() - start).toFixed(2)))));
          return Promise.all([visual, persistence]).then(([twoFramesMs, persistenceMs]) => ({
            handlerMs, twoFramesMs, persistenceMs, longTasks: [...window.__longTasks],
          }));
        }, `${cfg.n - 1} r${rate}-${rep}`).catch(async (err) => {
          const errs = await page.locator('.notice-error, .toast-banner, [role="alert"]').allTextContents().catch(() => []);
          throw new Error(`[${label} cpu=${rate}x rep=${rep} putDelta=${putCount - beforePut} alerts=${JSON.stringify(errs)}] ${err.message}`);
        });
        edits.push(res);
      }

      // Measure drag on first bar (scroll back to top): synthetic JS vs Playwright IPC
      await grid.evaluate((el) => { el.scrollTop = 0; });
      await page.locator('[data-task-id="t0"] .bar').waitFor();
      const synth = await page.evaluate(async () => {
        window.__longTasks = [];
        const gridEl = document.querySelector('.plan-grid');
        const bar = document.querySelector('[data-task-id="t0"] .bar');
        const rect = bar.getBoundingClientRect();
        bar.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 }));
        const t0 = performance.now();
        for (let i = 1; i <= 20; i++) {
          window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: rect.left + rect.width / 2 + i * 6, clientY: rect.top + rect.height / 2 }));
        }
        const dispatchMs = +(performance.now() - t0).toFixed(2);
        const twoRafMs = await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(+(performance.now() - t0).toFixed(2)))));
        gridEl?.focus();
        gridEl?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
        return { dispatchMs, twoRafMs, longTasks: [...window.__longTasks], ghostLeft: document.querySelectorAll('.bar-ghost').length };
      });
      const revBeforePwDrag = app.db.getProject(saved.id).revision;
      const box = await page.locator('[data-task-id="t0"] .bar').boundingBox();
      const tIpc = performance.now();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      for (let i = 1; i <= 20; i++) await page.mouse.move(box.x + box.width / 2 + i * 6, box.y + box.height / 2);
      const ipc20Ms = +(performance.now() - tIpc).toFixed(2);
      await page.locator('.plan-grid').focus();
      await page.keyboard.press('Escape');
      await page.mouse.up();
      await page.waitForTimeout(100);
      const revAfterPwDrag = app.db.getProject(saved.id).revision;
      assert.equal(revAfterPwDrag, revBeforePwDrag, `Cancelar arrastre con Escape no debe cambiar la revisión (${label} cpu=${rate}x)`);
      assert.equal(synth.ghostLeft, 0, 'Escape debe retirar el fantasma DOM');

      // Capture draft save error state if quota exceeded
      const saveState = await page.locator('#save-status-indicator').getAttribute('data-state');
      const hasFallback = await page.locator('#download-unsaved-fallback-btn').count();

      browserResults.push({
        label,
        cpuRate: rate,
        openMs,
        saveState,
        hasFallback,
        handler: stats(edits.map((e) => e.handlerMs)),
        twoFrames: stats(edits.map((e) => e.twoFramesMs)),
        persistence: stats(edits.map((e) => e.persistenceMs)),
        editLongTasksMax: Math.max(0, ...edits.flatMap((e) => e.longTasks)),
        syntheticDrag20: synth,
        playwrightDrag20Ms: ipc20Ms,
        playwrightDragAvgMs: +(ipc20Ms / 20).toFixed(2),
      });
      void resizes;
    }
  }
} finally {
  await browser?.close();
  if (app?.server?.listening) await new Promise((r) => app.server.close(r));
  app?.backups?.stop();
  app?.db?.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}

const report = {
  capturedAt: new Date().toISOString(),
  nodeVersion: process.version,
  nodeResults,
  browserResults,
};
if (outFile) {
  fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2));
}
console.log(JSON.stringify(report, null, 2));
