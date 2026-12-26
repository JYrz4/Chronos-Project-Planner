import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { captureEconomicBaseline } from '../dist-server/engine/management-economics.js';
import { newManagement } from '../dist-server/engine/management-types.js';
import { verifyEditedPlan } from './verify-chr203-xml.mjs';
import { chromium } from 'playwright-core';
import { createChronosApp } from '../dist-server/server/app.js';
import { createMinuteProject } from '../dist-server/engine/professional-conversion.js';
import { emptyMinuteTask } from '../dist-server/engine/professional-types.js';
import { scheduleProfessional } from '../dist-server/engine/professional-scheduler.js';

const output = process.env.CHRONOS_E2E_OUTPUT;
assert.ok(output && path.isAbsolute(output) && process.env.CHRONOS_E2E_BROWSER, 'Set CHRONOS_E2E_OUTPUT and CHRONOS_E2E_BROWSER.');
fs.mkdirSync(output, { recursive: true });
const root = path.dirname(output);
const dbPath = process.env.CHRONOS_DB_PATH ?? path.join(root, 'data', 'chr203.sqlite');
const backupDir = process.env.CHRONOS_BACKUP_DIR ?? path.join(root, 'backups');
fs.mkdirSync(path.dirname(dbPath), { recursive: true });
fs.mkdirSync(backupDir, { recursive: true });

const results = { passed: [], exceptions: [], screenshots: [], viewports: [] };
const btn = (page, name) => page.getByRole('button', { name, exact: true });
const waitSaved = (page) => page.locator('#save-status-indicator[data-state="saved"]').waitFor({ timeout: 12_000 });
const shot = async (page, name) => {
  const p = path.join(output, name);
  await page.screenshot({ path: p, fullPage: false, animations: 'disabled' });
  results.screenshots.push(p);
};

let app;
let browser;
try {
  app = createChronosApp({ dbPath, backupDir });
  const proj = createMinuteProject('Estudio CHR-203', '2026-11-02T08:00', 'Europe/Madrid');
  proj.code = 'C203';
  const plan = proj.professionalPlan;
  plan.resources = [
    { id: 'r1', name: 'Ana', kind: 'person', calendarId: null, capacityPct: 100, rate: 50, unit: '', availability: [] },
  ];
  plan.tasks = [
    { ...emptyMinuteTask('t1', 'Replanteo inicial', 480), code: 'A1', owner: 'Ana' },
    { ...emptyMinuteTask('t2', 'Cimentación base', 480), code: 'A2', owner: 'Luis' },
    { ...emptyMinuteTask('t3', 'Estructura', 960), code: 'A3', owner: 'Ana' },
    { ...emptyMinuteTask('t4', 'Hito inspección', 0), code: 'M1', owner: 'Ana' },
  ];
  plan.dependencies = [
    { id: 'd1', predecessorId: 't1', successorId: 't2', type: 'FS', lag: 0, basis: 'working' },
  ];
  plan.tasks[0].assignments = [{ resourceId: 'r1', amount: 50 }];
  plan.calendars[0].exceptions.push({ date: '2026-11-11', shifts: [], label: 'Festivo' });
  const control = newManagement(plan.start + 180, 'EUR');
  control.budgets = [{ taskId: 't1', total: 60000, fixed: 40000, source: 'Oferta' }];
  control.rates = [5000, 6500].map((amount, i) => ({
    resourceId: 'r1', from: plan.start + i * 2400, amount, source: 'Contrato',
  }));
  const recordedAt = '2026-11-02T10:00:00.000Z';
  control.execution = [10000, -2000].map((amount, i) => ({
    id: 'cost-' + i, taskId: 't1', at: control.statusAt, kind: 'cost', amount, costType: 'work',
    commitmentId: null, resourceId: 'r1', source: i ? 'Abono' : 'Factura', recordedAt, replaces: null,
  }));
  control.baselines.push(captureEconomicBaseline(plan, control, scheduleProfessional(plan), 'original', 'Histórica', recordedAt));
  control.activeBaselineId = 'original';
  proj.modelVersion = 4;
  proj.management = control;
  const saved = app.db.insertProject(proj);

  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const url = `http://127.0.0.1:${app.server.address().port}`;

  browser = await chromium.launch({
    executablePath: process.env.CHRONOS_E2E_BROWSER,
    headless: true,
    args: ['--disable-gpu', '--disable-background-networking', '--disable-sync', '--no-first-run'],
  });
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 } });
  await context.route('**/*', (r) => new URL(r.request().url()).origin === url ? r.continue() : r.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  page.on('pageerror', (e) => results.exceptions.push(e.message));

  await page.goto(url + '/plan');
  await page.getByLabel(/^Proyecto activo/).selectOption(saved.id);
  await btn(page, 'Profesional').click();
  await page.locator('.plan-row.task-row').first().waitFor();
  await page.getByLabel('Escala', { exact: true }).selectOption('day');
  await shot(page, 'chr203-1366x768-inicial.png');

  // Check overflow at 1366x768 & 1280x720
  for (const [w, h] of [[1366, 768], [1280, 720]]) {
    await page.setViewportSize({ width: w, height: h });
    const dims = await page.evaluate(() => ({ scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth }));
    results.viewports.push({ w, h, ...dims });
    assert.ok(dims.scrollW <= dims.innerW + 1, `Desborde en ${w}x${h}: ${JSON.stringify(dims)}`);
  }
  await page.setViewportSize({ width: 1366, height: 768 });
  results.passed.push('sin desborde horizontal en 1366x768 y 1280x720');

  // 1. Direct Gantt drag (Escape cancel + real move commit)
  const beforeMove = app.db.getProject(saved.id);
  const bar3 = page.locator('[data-task-id="t3"] .bar');
  const box3a = await bar3.boundingBox();
  assert.ok(box3a);
  await page.mouse.move(box3a.x + box3a.width / 2, box3a.y + box3a.height / 2);
  await page.mouse.down();
  await page.mouse.move(box3a.x + box3a.width / 2 + 110, box3a.y + box3a.height / 2, { steps: 6 });
  await page.locator('.bar-ghost').waitFor();
  await page.keyboard.press('Escape');
  await page.mouse.up();
  assert.equal(app.db.getProject(saved.id).revision, beforeMove.revision, 'Escape debe cancelar el arrastre sin guardar');

  await bar3.scrollIntoViewIfNeeded();
  const box3m = await bar3.boundingBox();
  await page.mouse.move(box3m.x + box3m.width / 2, box3m.y + box3m.height / 2);
  await page.mouse.down();
  await page.mouse.move(box3m.x + box3m.width / 2 + 110, box3m.y + box3m.height / 2, { steps: 6 });
  await page.locator('.bar-ghost').waitFor();
  await page.mouse.up();
  await waitSaved(page);
  const afterMove = app.db.getProject(saved.id);
  assert.equal(afterMove.professionalPlan.tasks.find((t) => t.id === 't3').constraint.kind, 'SNET');
  assert.ok(afterMove.professionalPlan.tasks.find((t) => t.id === 't3').constraint.at > proj.professionalPlan.start);
  results.passed.push('arrastre directo de barra con vista previa, cancelación Escape y persistencia SNET');

  // 2. Direct resize-end handle on t3
  await bar3.scrollIntoViewIfNeeded();
  const endHandle = page.locator('[data-task-id="t3"] .bar-handle-end');
  const hBox = await endHandle.boundingBox();
  await page.mouse.move(hBox.x + hBox.width / 2, hBox.y + hBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(hBox.x + hBox.width / 2 + 110, hBox.y + hBox.height / 2, { steps: 5 });
  await page.mouse.up();
  await waitSaved(page);
  const afterResize = app.db.getProject(saved.id);
  assert.ok(afterResize.professionalPlan.tasks.find((t) => t.id === 't3').duration > 960);
  results.passed.push('redimensionado directo desde extremo derecho respetando calendario');

  // 3. Direct Undo / Redo (buttons + Ctrl+Z/Y)
  const durAfterResize = afterResize.professionalPlan.tasks.find((t) => t.id === 't3').duration;
  await page.locator('button[title^="Deshacer"]').click();
  await waitSaved(page);
  assert.equal(app.db.getProject(saved.id).professionalPlan.tasks.find((t) => t.id === 't3').duration, 960);
  await page.locator('button[title^="Rehacer"]').click();
  await waitSaved(page);
  assert.equal(app.db.getProject(saved.id).professionalPlan.tasks.find((t) => t.id === 't3').duration, durAfterResize);
  results.passed.push('deshacer y rehacer delta persistidos correctamente en SQLite');

  // 4. Visual dependency drag-to-link (t2 end -> t3 start) + edit lag + cycle rejection
  const bar2 = page.locator('[data-task-id="t2"] .bar');
  await bar2.hover();
  const dot2 = page.locator('[data-task-id="t2"] .link-dot-end');
  const dot2Box = await dot2.boundingBox();
  const bar3c = await bar3.boundingBox();
  await page.mouse.move(dot2Box.x + dot2Box.width / 2, dot2Box.y + dot2Box.height / 2);
  await page.mouse.down();
  await page.mouse.move(bar3c.x + bar3c.width / 2, bar3c.y + bar3c.height / 2, { steps: 6 });
  await page.mouse.up();
  await waitSaved(page);
  assert.equal(app.db.getProject(saved.id).professionalPlan.dependencies.length, 2);

  // Attempt cycle t3 -> t1 via inspector form
  await btn(page, 'Seleccionar Replanteo inicial').click();
  await page.getByLabel('Predecesora', { exact: true }).selectOption('t3');
  await btn(page, 'Añadir enlace').click();
  await page.locator('[role="alert"]').waitFor();
  assert.match(await page.locator('[role="alert"]').innerText(), /circular|cícl/);
  assert.equal(app.db.getProject(saved.id).professionalPlan.dependencies.length, 2);

  // Edit existing link t1 -> t2 using inspector Edit button
  await btn(page, 'Seleccionar Cimentación base').click();
  await page.getByRole('button', { name: 'Editar', exact: true }).first().click();
  await page.getByLabel('Tipo de enlace').selectOption('SS');
  await page.getByLabel('Desfase del enlace').fill('60 min');
  await btn(page, 'Guardar enlace').click();
  await waitSaved(page);
  assert.equal(app.db.getProject(saved.id).professionalPlan.dependencies.find((d) => d.id === 'd1').type, 'SS');
  assert.equal(app.db.getProject(saved.id).professionalPlan.dependencies.find((d) => d.id === 'd1').lag, 60);
  await shot(page, 'chr203-1366x768-enlaces.png');
  results.passed.push('enlaces visuales drag-to-link, rechazo de ciclos y edición inline SS + desfase');

  // 5. Multi-select (Ctrl+Click) + Bulk edit (1 single revision!)
  const revBeforeBulk = app.db.getProject(saved.id).revision;
  await btn(page, 'Seleccionar Estructura').click();
  await btn(page, 'Seleccionar Hito inspección').click({ modifiers: ['Control'] });
  await btn(page, 'Editar lote (2)').click();
  const bulk = page.getByRole('form', { name: 'Edición en bloque' });
  await bulk.getByLabel('Cambiar responsable').check();
  await bulk.getByLabel('Responsable', { exact: true }).fill('Equipo Bulk');
  await bulk.getByLabel('Prioridad (0–100)').fill('85');
  await btn(page, 'Aplicar al lote').click();
  await waitSaved(page);
  const afterBulk = app.db.getProject(saved.id);
  assert.equal(afterBulk.revision, revBeforeBulk + 1);
  assert.equal(afterBulk.professionalPlan.tasks.find((t) => t.id === 't3').owner, 'Equipo Bulk');
  assert.equal(afterBulk.professionalPlan.tasks.find((t) => t.id === 't4').owner, 'Equipo Bulk');
  assert.equal(afterBulk.professionalPlan.tasks.find((t) => t.id === 't4').priority, 85);
  results.passed.push('selección múltiple y edición en bloque atómica en una única revisión');

  // 6. TSV Paste with predecessor code + lag
  await btn(page, 'Pegar TSV').click();
  await page.locator('.paste-area').fill('Código\tNombre\tDuración\tPredecesoras\tTipo\tBase\tResponsable\nP1\tPruebas\t4 h\tM1\tFS\tworking\tAna\nP2\tCierre\t2 h\tP1+30min\tFS\tworking\tLuis');
  await btn(page, 'Insertar filas (2)').click();
  await waitSaved(page);
  const afterPaste = app.db.getProject(saved.id);
  assert.equal(afterPaste.professionalPlan.tasks.length, 6);
  const p2Edge = afterPaste.professionalPlan.dependencies.find((d) => d.lag === 30);
  assert.ok(p2Edge, 'Debe persistirse el enlace P1+30min -> P2');
  assert.equal(scheduleProfessional(afterPaste.professionalPlan).valid, true);
  results.passed.push('pegado tabular TSV con predecesoras por código y desfase validado');

  // 7. Reopen / reload persistence check + laptop 1280x720 screenshot
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.reload();
  await page.getByLabel(/^Proyecto activo/).selectOption(saved.id);
  await page.locator('.plan-row.task-row').first().waitFor();
  await shot(page, 'chr203-1280x720-final.png');
  assert.equal(app.db.getProject(saved.id).professionalPlan.tasks.length, 6);
  assert.deepEqual(results.exceptions, []);
  results.passed.push('persistencia tras recarga completa y cero excepciones');

  const current = () => app.db.getProject(saved.id);
  const select = title => btn(page, 'Seleccionar ' + title).click();
  const toolbar = page.getByRole('group', { name: 'Acciones de jerarquía y lote' });
  const remove = async () => {
    page.once('dialog', dialog => dialog.accept());
    await btn(toolbar, 'Eliminar').click();
  };
  await select('Replanteo inicial');
  const beforeBlocked = current();
  await remove();
  await page.getByText(/tiene registros de gestión o línea base/).first().waitFor();
  assert.deepEqual(current(), beforeBlocked);
  // The saved indicator can still refer to the preceding revision when
  // Playwright returns from a click. Wait for this PUT before reading SQLite.
  const persist = async action => {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.request().method() === 'PUT' && r.url().endsWith('/projects/' + saved.id)),
      action(),
    ]);
    assert.ok(response.ok(), await response.text());
    await waitSaved(page);
  };
  await persist(() => btn(toolbar, 'Duplicar').click());
  const clone = current().professionalPlan.tasks.find(t => t.title === 'Replanteo inicial (copia)');
  assert.ok(clone, JSON.stringify({ errors: await page.locator('[role="alert"]').allTextContents(), exceptions: results.exceptions,
    titles: current().professionalPlan.tasks.map(t => t.title), revision: current().revision, before: beforeBlocked.revision }));
  assert.deepEqual(clone.assignments, plan.tasks[0].assignments);
  assert.deepEqual(current().management, control);
  await select(clone.title);
  await persist(() => remove());
  assert.ok(!current().professionalPlan.tasks.some(t => t.id === clone.id));
  await persist(() => page.locator('button[title^="Deshacer"]').click());
  assert.deepEqual(current().professionalPlan.tasks.find(t => t.id === clone.id), clone);
  await persist(() => page.locator('button[title^="Rehacer"]').click());
  assert.deepEqual(current().management, control);
  results.passed.push('borrado protegido, duplicación de asignaciones sin copiar costes, deshacer y rehacer');

  for (const title of ['Entrega final', 'Revisión']) {
    await page.getByLabel('Nueva tarea', { exact: true }).fill(title);
    await persist(() => btn(page, 'Añadir tarea').click());
  }
  await select('Revisión');
  await persist(() => btn(toolbar, '→| Sangrar').click());
  const parent = current().professionalPlan.tasks.find(t => t.title === 'Entrega final');
  assert.equal(current().professionalPlan.tasks.at(-1).parentId, parent.id);
  await btn(page, 'Pegar TSV').click();
  await page.locator('.paste-area').fill('P3\tInspección\t2 h\tP2+15min\tFF\tworking\nP4\tTraspaso\t1 h\tP3+90min\tSF\tworking');
  await persist(() => btn(page, 'Insertar filas (2)').click());
  const edited = current();
  assert.deepEqual(edited.management, control);
  assert.equal(edited.professionalPlan.tasks.length, 10);
  assert.equal(scheduleProfessional(edited.professionalPlan).valid, true);
  await page.goto(url + '/reports');
  await page.getByLabel(/^Proyecto activo/).selectOption(saved.id);
  await btn(page, 'Proyecto XML para ProjectLibre (.xml)').click();
  const [download] = await Promise.all([page.waitForEvent('download'), btn(page, 'Confirmar descarga .xml').click()]);
  const file = path.join(output, '09-edited.xml');
  await download.saveAs(file);
  verifyEditedPlan(fs.readFileSync(file, 'utf8'), edited);
  fs.writeFileSync(path.join(output, '09-edited.json'), JSON.stringify(edited));
  assert.deepEqual(results.exceptions, []);
  results.passed.push('alta, jerarquía, cuatro enlaces, exportación real y vuelta con línea base histórica');
  console.log(JSON.stringify(results, null, 2));
} finally {
  await browser?.close();
  if (app?.server?.listening) await new Promise((r) => app.server.close(r));
  app?.backups?.stop();
  app?.db?.close();
}
