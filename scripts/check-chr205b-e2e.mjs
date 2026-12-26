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
  // 1. Forward project: auto-split OFF vs ON, cancel, apply, SQLite rev,
  //    provenance badge, "Fijar como manual", selective revert, Undo/Redo
  // ---------------------------------------------------------------------------
  const fwd = createMinuteProject('CHR-205-B División y contornos', '2026-01-05T08:00', 'UTC');
  const p1 = fwd.professionalPlan;
  p1.resources = [
    { id: 'r1', name: 'Ana', kind: 'person', calendarId: null, capacityPct: 100, rate: 50, unit: '', availability: [] },
    { id: 'r2', name: 'Luis', kind: 'person', calendarId: null, capacityPct: 100, rate: 40, unit: '', availability: [] },
  ];
  p1.tasks = [
    {
      ...emptyMinuteTask('fixed', 'Bloqueo manual', 60),
      manual: { start: at(0, 10), end: at(0, 11) },
      priority: 100,
      assignments: [{ resourceId: 'r1', amount: 100 }],
    },
    {
      ...emptyMinuteTask('flex', 'Tarea larga divisible', 240),
      priority: 60,
      assignments: [{ resourceId: 'r1', amount: 100 }],
    },
    {
      ...emptyMinuteTask('contourTask', 'Tarea con perfil', 240),
      priority: 40,
      assignments: [{ resourceId: 'r2', amount: 100 }],
    },
  ];
  fwd.management = newManagement(at(0, 8), 'EUR');
  fwd.management.rates = [
    { resourceId: 'r1', from: at(0, 8), amount: 5000, source: 'manual' },
    { resourceId: 'r2', from: at(0, 8), amount: 4000, source: 'manual' },
  ];
  fwd.modelVersion = 4;
  const baseSched = scheduleProfessional(p1);
  fwd.management.baselines = [captureEconomicBaseline(p1, fwd.management, baseSched, 'base-init', 'Base inicial', '2026-01-05T08:00:00.000Z')];
  const savedFwd = db.insertProject(fwd);
  const rev0 = db.getProject(savedFwd.id).revision;

  await page.goto(`${url}/plan`);
  try {
    await page.getByRole('heading', { name: 'CHR-205-B División y contornos' }).waitFor();
  } catch (err) {
    console.error('[diag]', { url: page.url(), errors, body: (await page.locator('body').innerText()).slice(0, 600) });
    throw err;
  }
  await click('Profesional');

  // Open load & leveling panel
  await click('Ver carga');
  await page.locator('summary', { hasText: 'Políticas y alcance de nivelación' }).click();

  // (a) allowSplits OFF -> zero new cuts
  const allowSplitsCb = page.getByLabel('Permitir división automática', { exact: true });
  assert.equal(await allowSplitsCb.isChecked(), false);
  await click('Previsualizar nivelación');
  const review = page.getByRole('region', { name: 'Vista previa de nivelación' });
  await review.waitFor();
  const textOff = await review.innerText();
  assert.doesNotMatch(textOff, /pausa\(s\) automática\(s\)/i);
  await click('Cancelar nivelación');
  assert.equal(db.getProject(fwd.id).revision, rev0);
  passed.push('allowSplits desactivado no genera cortes y cancelar no muta SQLite');

  // (b) allowSplits ON + split-first -> proposes auto-split with provenance
  await allowSplitsCb.check();
  const splitPanel = page.locator('[aria-label="Política de división automática"]');
  await splitPanel.waitFor();
  await splitPanel.locator('select').selectOption('split-first');
  await splitPanel.getByLabel('Máx. pausas/tarea', { exact: true }).fill('2');
  await splitPanel.getByLabel('Tramo mínimo (min)', { exact: true }).fill('60');
  await splitPanel.getByLabel('Pausa mínima (min)', { exact: true }).fill('15');
  await click('Previsualizar nivelación');
  await review.waitFor();
  const textOn = await review.innerText();
  assert.match(textOn, /factible|heurística/i);
  await shot('chr205b-1366x768-split-preview.png');

  await click('Aplicar nivelación');
  await review.waitFor({ state: 'hidden' });
  await waitRev(() => db.getProject(fwd.id), rev0 + 1);
  const afterApply = db.getProject(fwd.id);
  const flexAfter = afterApply.professionalPlan.tasks.find((t) => t.id === 'flex');
  assert.equal(afterApply.professionalPlan.engine, 'working-minutes/v5');
  assert.ok(flexAfter.cuts && flexAfter.cuts.length >= 1, 'Debe haber al menos 1 corte automático');
  assert.equal(flexAfter.cuts[0].origin?.kind, 'leveling');
  assert.ok(flexAfter.cuts[0].origin?.reason?.length > 0);
  passed.push('allowSplits activado crea corte automático con procedencia leveling y motor working-minutes/v5 en SQLite');

  // Verify no overflow at 1366x768
  const ov1366 = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(ov1366 <= 1, `Desborde horizontal en 1366x768: ${ov1366}px`);

  // (c) Open flex task inspector, check "Fijar como manual" button, undo/redo
  await button('Seleccionar Tarea larga divisible').click();
  await page.getByRole('heading', { name: 'Tarea larga divisible' }).waitFor();
  await button('Fijar como manual').waitFor();
  await shot('chr205b-1366x768-cut-origin.png');

  const revBeforeFix = db.getProject(fwd.id).revision;
  await button('Fijar como manual').click();
  await waitRev(() => db.getProject(fwd.id), revBeforeFix + 1);
  const afterFix = db.getProject(fwd.id);
  assert.equal(afterFix.professionalPlan.tasks.find((t) => t.id === 'flex').cuts[0].origin?.kind, 'user');

  // Undo reverts "Fijar como manual" back to leveling origin
  await click('↶ Deshacer');
  await waitRev(() => db.getProject(fwd.id), revBeforeFix + 2);
  assert.equal(db.getProject(fwd.id).professionalPlan.tasks.find((t) => t.id === 'flex').cuts[0].origin?.kind, 'leveling');

  // Redo restores user origin
  await click('↷ Rehacer');
  await waitRev(() => db.getProject(fwd.id), revBeforeFix + 3);
  assert.equal(db.getProject(fwd.id).professionalPlan.tasks.find((t) => t.id === 'flex').cuts[0].origin?.kind, 'user');

  // Selective clear keeps manualized cut!
  page.once('dialog', (d) => d.accept());
  await click('Quitar nivelación');
  await waitRev(() => db.getProject(fwd.id), revBeforeFix + 4);
  assert.equal(db.getProject(fwd.id).professionalPlan.tasks.find((t) => t.id === 'flex').cuts?.length, 1);
  passed.push('Fijar como manual, Deshacer/Rehacer y Quitar nivelación selectivo persisten en SQLite');

  // ---------------------------------------------------------------------------
  // 2. ResourceContour editor: front-loaded hidden overload, custom weights,
  //    dark theme, 1280x720 viewport, Escape/focus
  // ---------------------------------------------------------------------------
  await button('Seleccionar Tarea con perfil').click();
  await page.getByRole('heading', { name: 'Tarea con perfil' }).waitFor();
  await button('Perfil').click();
  const contourEditor = page.getByLabel('Editor de perfil de dedicación');
  await contourEditor.waitFor();

  // Select front-loaded and apply
  await contourEditor.locator('select').selectOption('front-loaded');
  await button('Aplicar perfil').click();
  await waitRev(() => db.getProject(fwd.id), db.getProject(fwd.id).revision + 1);
  const afterFront = db.getProject(fwd.id);
  const cTask = afterFront.professionalPlan.tasks.find((t) => t.id === 'contourTask');
  assert.equal(cTask.assignments[0].contour?.kind, 'front-loaded');
  assert.equal(afterFront.professionalPlan.engine, 'working-minutes/v5');
  // Re-open editor to verify hidden overload warning, selected dropdown value & metrics
  await button('Perfil').click();
  await contourEditor.waitFor();
  assert.equal(await contourEditor.locator('select').inputValue(), 'front-loaded');
  const editorText = await contourEditor.innerText();
  assert.match(editorText, /Media actual:\s*100%/);
  assert.match(editorText, /Pico:\s*160%/);
  assert.match(editorText, /supera la capacidad/);
  // Baseline must NOT have been mutated retrospectively!
  const baselineContour = afterFront.management.baselines[0].plan.tasks.find((t) => t.id === 'contourTask').assignments[0].contour;
  assert.equal(baselineContour, undefined);

  // Switch to dark theme and 1280x720 viewport
  await page.setViewportSize({ width: 1280, height: 720 });
  const themeBtn = page.locator('#theme-toggle-btn');
  await themeBtn.waitFor();
  const currentTheme = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
  if (currentTheme !== 'dark') await themeBtn.click();
  await page.waitForFunction(() => document.documentElement.getAttribute('data-theme') === 'dark');
  await page.waitForTimeout(150);
  const ov1280 = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(ov1280 <= 1, `Desborde horizontal en 1280x720 oscuro: ${ov1280}px`);
  await shot('chr205b-1280x720-contour-dark.png');

  // Test custom weights
  await contourEditor.locator('select').selectOption('custom');
  await contourEditor.locator('input[type="text"]').fill('0.5, 1.5, 1.5, 0.5');
  const revBeforeCustom = db.getProject(fwd.id).revision;
  await button('Aplicar perfil').click();
  await waitRev(() => db.getProject(fwd.id), revBeforeCustom + 1);
  assert.deepEqual(
    db.getProject(fwd.id).professionalPlan.tasks.find((t) => t.id === 'contourTask').assignments[0].contour.weights,
    [0.5, 1.5, 1.5, 0.5],
  );
  passed.push('Editor ResourceContour (front-loaded con sobrecarga oculta, custom weights, baseline inmutable, 1280x720 oscuro)');

  assert.equal(errors.length, 0, `Excepciones de página: ${errors.join('; ')}`);
  console.log(JSON.stringify({ ok: true, passed, output }, null, 2));
} finally {
  await browser.close();
  for (const a of apps) {
    a.server.close();
    a.db.close();
  }
}
