import assert from 'node:assert/strict';
import fs from 'node:fs';
import { once } from 'node:events';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { createChronosApp } from '../dist-server/server/app.js';
import { createMinuteProject } from '../dist-server/engine/professional-conversion.js';
import { emptyMinuteTask, MINUTES_PER_DAY } from '../dist-server/engine/professional-types.js';
import { scheduleProfessional } from '../dist-server/engine/professional-scheduler.js';
import { newManagement } from '../dist-server/engine/management-types.js';
import { captureEconomicBaseline } from '../dist-server/engine/management-economics.js';

const output = process.env.CHRONOS_E2E_OUTPUT;
assert.ok(output && path.isAbsolute(output) && process.env.CHRONOS_E2E_BROWSER);

const apps = [];
const passed = [];
const errors = [];

async function open(name) {
  const app = createChronosApp({
    dbPath: path.join(output, name, 'test.sqlite'),
    backupDir: path.join(output, name, 'copies'),
  });
  apps.push(app);
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  return [app.db, 'http://127.0.0.1:' + app.server.address().port, app];
}

const browser = await chromium.launch({
  executablePath: process.env.CHRONOS_E2E_BROWSER,
  headless: true,
  args: ['--disable-gpu', '--disable-background-networking', '--disable-sync', '--no-first-run'],
});
const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
page.setDefaultTimeout(15000);
page.on('pageerror', (e) => { console.error('[pageerror]', e.message); errors.push(e.message); });
page.on('console', (m) => { if (m.type() === 'error') console.error('[console.error]', m.text()); });
const button = (name) => page.getByRole('button', { name, exact: true });
const click = (name) => button(name).click();
const saved = () => page.locator('#save-status-indicator[data-state="saved"]').waitFor();
const waitRev = async (getFn, minRev) => {
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    if (getFn().revision >= minRev) { await saved(); return; }
    await page.waitForTimeout(40);
  }
  throw new Error(`Timeout waiting for revision >= ${minRev} (got ${getFn().revision})`);
};
const shot = (name) => page.screenshot({ path: path.join(output, name), animations: 'disabled' });

const DAY_0 = Date.UTC(2026, 0, 5, 0, 0) / 60000; // Mon 2026-01-05 UTC
const at = (d, h, m = 0) => DAY_0 + d * MINUTES_PER_DAY + h * 60 + m;

try {
  const [db, url] = await open('main');
  await page.route('**/*', (r) =>
    new URL(r.request().url()).origin === url ? r.continue() : r.abort(),
  );

  // ---------------------------------------------------------------------------
  // 1. Forward project with split task, recurrence, rate shift, baseline & conflict
  // ---------------------------------------------------------------------------
  const fwd = createMinuteProject('Nivelación directa integrada', '2026-01-05T08:00', 'UTC');
  const p1 = fwd.professionalPlan;
  p1.engine = 'working-minutes/v4';
  p1.resources = [
    { id: 'r1', name: 'Consultora Senior', kind: 'person', calendarId: null, capacityPct: 100, rate: 30, unit: '', availability: [] },
    { id: 'r2', name: 'Analista', kind: 'person', calendarId: null, capacityPct: 100, rate: 20, unit: '', availability: [] },
  ];
  p1.tasks = [
    {
      ...emptyMinuteTask('t1', 'Diseño dividido', 180),
      priority: 90,
      assignments: [{ resourceId: 'r1', amount: 100 }],
      cuts: [{ id: 'c1', after: 60, gap: { basis: 'elapsed', minutes: 60 }, reason: 'Espera de firma' }],
    },
    emptyMinuteTask('ser1', 'Comité semanal', 0),
    {
      ...emptyMinuteTask('t2', 'Comité crítico', 120),
      parentId: 'ser1',
      priority: 60,
      assignments: [{ resourceId: 'r1', amount: 100 }],
    },
    {
      ...emptyMinuteTask('t3', 'Preparación soporte', 120),
      priority: 30,
      assignments: [{ resourceId: 'r1', amount: 100 }, { resourceId: 'r2', amount: 50 }],
    },
    {
      ...emptyMinuteTask('mile', 'Entrega hito', 0),
      priority: 50,
      assignments: [],
    },
  ];
  p1.dependencies = [
    { id: 'd1', predecessorId: 't3', successorId: 'mile', type: 'FS', lag: 0, basis: 'working' },
  ];
  p1.series = [{
    id: 'ser1',
    zone: 'UTC',
    revisions: [{
      from: null,
      template: { title: 'Comité crítico', duration: 120, basis: 'working', owner: '', assignments: [{ resourceId: 'r1', amount: 100 }], calendarId: null },
      rule: { start: '2026-01-05T08:00', frequency: 'weekly', interval: 1, weekdays: [1], ordinal: null, day: 5, count: 2, until: null, exclude: [], add: [], fold: 'earlier', policy: 'next' },
    }],
    slots: [{ id: 't2', nominal: '2026-01-05T08:00', instant: at(0, 8), revision: 0, state: 'active' }],
    ended: false,
  }];
  // Sanity-check plan before opening browser
  const preCheck = scheduleProfessional(p1);
  assert.ok(preCheck.valid, `invalid p1: ${JSON.stringify(preCheck.conflicts)}`);
  const mgmt = newManagement(p1.start, 'EUR');
  mgmt.rates = [
    { resourceId: 'r1', from: at(0, 0), amount: 3000, source: 'Tarifa mañana' },
    { resourceId: 'r1', from: at(0, 12), amount: 4500, source: 'Tarifa tarde' },
  ];
  mgmt.budgets = [{ taskId: 't1', fixed: 500, total: 15000, source: 'PO inicial' }];
  mgmt.baselines.push(captureEconomicBaseline(p1, mgmt, scheduleProfessional(p1), 'bl1', 'Base inicial', '2026-01-05T08:00:00.000Z'));
  mgmt.activeBaselineId = 'bl1';

  const savedFwd = db.insertProject({ ...fwd, modelVersion: 4, management: mgmt });
  const getFwd = () => db.getProject(savedFwd.id);

  await page.goto(url + '/plan');
  try {
    await page.getByRole('heading', { name: fwd.name }).waitFor();
  } catch (err) {
    console.error('[diag]', { url: page.url(), errors, body: (await page.locator('body').innerText()).slice(0, 600) });
    throw err;
  }
  await click('Profesional');
  await page.locator('[data-task-id="t1"] .row-select').click();
  await saved();

  // Preview via Web Worker without mutating DB
  await click('Previsualizar nivelación');
  const preview = page.getByRole('region', { name: 'Vista previa de nivelación' });
  await preview.waitFor();
  assert.equal(getFwd().revision, 1, 'preview must not mutate DB');
  const badgeText = await preview.locator('.level-badge').textContent();
  assert.ok(badgeText && badgeText.includes('Factible'), `unexpected badge: ${badgeText}`);
  const previewBody = await preview.textContent();
  assert.ok(previewBody.includes('Coste estimado:'), 'economics delta must appear');
  assert.ok(previewBody.includes('Heurística determinista'), 'must label solution heuristic');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'no overflow at 1366x768');
  await preview.scrollIntoViewIfNeeded();
  await shot('chr205a-1366x768-leveling-preview.png');
  passed.push('previsualización asíncrona con Web Worker, costes y etiqueta heurística');

  // Apply leveling & verify SQLite persistence + invariants (cuts & series nominal intact)
  const revBeforeApply = getFwd().revision;
  await button('Aplicar nivelación').click();
  await waitRev(getFwd, revBeforeApply + 1);
  const afterApply = getFwd().professionalPlan;
  assert.ok(afterApply.leveling?.entries?.length > 0, 'plan.leveling record persisted');
  assert.equal(afterApply.tasks.find((t) => t.id === 't1').cuts.length, 1, 'split cuts preserved');
  assert.equal(afterApply.series[0].slots[0].nominal, '2026-01-05T08:00', 'recurrence nominal preserved');
  await page.reload();
  await page.getByRole('heading', { name: fwd.name }).waitFor();
  await click('Profesional');
  await button('Quitar nivelación').waitFor();
  passed.push('aplicación transaccional, persistencia SQLite, cortes y recurrencias intactas');

  // Selective undo via «Quitar nivelación» (respects confirm dialog: dismiss keeps leveling, accept removes selectively)
  const revBeforeClear = getFwd().revision;
  page.once('dialog', (d) => d.dismiss());
  await button('Quitar nivelación').click();
  await page.waitForTimeout(150);
  assert.equal(getFwd().revision, revBeforeClear, 'dismissing confirm must keep leveling');
  page.once('dialog', (d) => d.accept());
  await button('Quitar nivelación').click();
  await waitRev(getFwd, revBeforeClear + 1);
  assert.equal(getFwd().professionalPlan.leveling, undefined, 'leveling record removed');
  assert.equal(getFwd().professionalPlan.tasks.find((t) => t.id === 't1').cuts.length, 1, 'cuts kept after clear');
  passed.push('reversión selectiva mediante «Quitar nivelación»');

  // ---------------------------------------------------------------------------
  // 2. Strict policy -> infeasible / warning at 1366x768
  // ---------------------------------------------------------------------------
  await page.locator('details.task-advanced summary', { hasText: 'Políticas y alcance de nivelación' }).click();
  await page.getByLabel('Permitir retrasar fin').uncheck();
  await click('Previsualizar nivelación');
  await preview.waitFor();
  const strictBadge = await preview.locator('.level-badge').textContent();
  assert.ok(strictBadge && !strictBadge.includes('Factible'), `strict policy must NOT report feasible: ${strictBadge}`);
  await preview.scrollIntoViewIfNeeded();
  await shot('chr205a-1366x768-partial-conflicts.png');
  await click('Cancelar nivelación');
  passed.push('política estricta muestra conflicto no resuelto sin éxito silencioso');

  // ---------------------------------------------------------------------------
  // 3. Stale 409 / revision mismatch guard
  // ---------------------------------------------------------------------------
  await page.getByLabel('Permitir retrasar fin').check();
  await click('Previsualizar nivelación');
  await preview.waitFor();
  // Mutate DB concurrently behind the client's back
  const cur = getFwd();
  const bumped = { ...cur, name: cur.name };
  db.updateProject({ ...bumped, professionalPlan: { ...cur.professionalPlan, tasks: cur.professionalPlan.tasks.map((t) => t.id === 't3' ? { ...t, notes: 'Cambio concurrente externo' } : t) } }, cur.revision, cur.lineage);
  await button('Aplicar nivelación').click();
  await page.waitForTimeout(300);
  const afterConflict = getFwd();
  assert.equal(afterConflict.professionalPlan.tasks.find((t) => t.id === 't3').notes, 'Cambio concurrente externo', 'concurrent edit must not be overwritten');
  passed.push('protección frente a conflicto de revisión obsoleta');

  // ---------------------------------------------------------------------------
  // 4. Backward leveling project at 1280x720
  // ---------------------------------------------------------------------------
  const bwd = createMinuteProject('Nivelación inversa calendario', '2026-01-05T08:00', 'UTC');
  const p2 = bwd.professionalPlan;
  p2.engine = 'working-minutes/v2';
  p2.backward = { finishBy: at(2, 17), useStart: false };
  const calAlt = {
    id: 'alt', name: 'Jornada corta 09-13',
    week: Array.from({ length: 7 }, (_, d) => (d >= 1 && d <= 5 ? [{ start: 540, end: 780 }] : [])),
    exceptions: [],
  };
  p2.calendars.push(calAlt);
  p2.resources = [
    { id: 'rb', name: 'Ingeniero Planta', kind: 'person', calendarId: null, capacityPct: 100, rate: null, unit: '', availability: [] },
  ];
  p2.tasks = [
    { ...emptyMinuteTask('b1', 'Fabricación lote', 480), constraint: { kind: 'ALAP', at: null }, priority: 90, assignments: [{ resourceId: 'rb', amount: 100 }] },
    { ...emptyMinuteTask('b2', 'Calibración externa', 240), constraint: { kind: 'ALAP', at: null }, priority: 40, calendarId: 'alt', assignments: [{ resourceId: 'rb', amount: 100 }] },
    { ...emptyMinuteTask('b3', 'Cierre proyecto', 0), constraint: { kind: 'ALAP', at: null }, assignments: [] },
  ];
  p2.dependencies = [
    { id: 'bd1', predecessorId: 'b1', successorId: 'b3', type: 'FS', lag: 0, basis: 'working' },
  ];
  const preBwd = scheduleProfessional(p2);
  assert.ok(preBwd.valid, `invalid p2: ${JSON.stringify(preBwd.conflicts)}`);
  const bwdPayload = { ...bwd, modelVersion: 3 };
  const [dbBwd, urlBwd] = await open('bwd');
  const savedBwd = dbBwd.insertProject(bwdPayload);
  assert.ok(savedBwd, 'dbBwd.insertProject must succeed');
  const getBwd = () => dbBwd.getProject(savedBwd.id);
  const { validateProjectPayload } = await import('../dist-server/engine/validation.js');
  const bwdCheck = validateProjectPayload(savedBwd);
  assert.ok(bwdCheck.ok, `invalid savedBwd: ${JSON.stringify(bwdCheck)}`);
  const page2 = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  page2.setDefaultTimeout(15000);
  page2.on('pageerror', (e) => errors.push(e.message));
  await page2.route('**/*', (r) =>
    new URL(r.request().url()).origin === urlBwd ? r.continue() : r.abort(),
  );
  await page2.goto(urlBwd + '/plan');
  try {
    await page2.getByRole('heading', { name: bwd.name }).waitFor();
  } catch (err) {
    console.error('[diag-bwd]', { url: page2.url(), body: (await page2.locator('body').innerText()).slice(0, 600) });
    throw err;
  }
  await page2.getByRole('button', { name: 'Profesional', exact: true }).click();
  await page2.locator('#save-status-indicator[data-state="saved"]').waitFor();
  await page2.getByRole('button', { name: 'Previsualizar nivelación', exact: true }).click();
  const preview2 = page2.getByRole('region', { name: 'Vista previa de nivelación' });
  await preview2.waitFor();
  const bwdText = await preview2.textContent();
  assert.ok(bwdText.includes('Dirección: Inversa'), `expected backward mode preview, got: ${bwdText}`);
  assert.ok(await page2.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'no overflow at 1280x720');
  await preview2.scrollIntoViewIfNeeded();
  await page2.screenshot({ path: path.join(output, 'chr205a-1280x720-policies-backward.png'), animations: 'disabled' });

  const revBwd = getBwd().revision;
  await page2.getByRole('button', { name: 'Aplicar nivelación', exact: true }).click();
  const dl2 = Date.now() + 12000;
  while (Date.now() < dl2 && getBwd().revision < revBwd + 1) await page2.waitForTimeout(40);
  assert.ok(getBwd().revision >= revBwd + 1, 'backward leveling must persist');
  await page2.locator('#save-status-indicator[data-state="saved"]').waitFor();
  await page2.close();
  const bwdPlanAfter = getBwd().professionalPlan;
  assert.equal(bwdPlanAfter.tasks.every((t) => t.constraint.kind === 'ALAP'), true, 'ALAP constraints preserved');
  assert.ok(bwdPlanAfter.tasks.some((t) => t.leveledEnd !== undefined), 'leveledEnd persisted');
  passed.push('nivelación inversa con calendarios heterogéneos y 1280×720 sin desbordamiento');

  assert.equal(errors.length, 0, `pageerrors: ${errors.join(' | ')}`);
  console.log(JSON.stringify({ ok: true, passed }, null, 2));
} finally {
  await browser.close();
  for (const app of apps) {
    app.server.closeAllConnections?.();
    await new Promise((r) => app.server.close(r));
    app.backups?.stop();
    app.db.close();
  }
}
