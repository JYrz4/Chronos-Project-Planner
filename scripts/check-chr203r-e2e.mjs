import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { chromium } from 'playwright-core';
import { createChronosApp } from '../dist-server/server/app.js';
import { createMinuteProject } from '../dist-server/engine/professional-conversion.js';
import { emptyMinuteTask } from '../dist-server/engine/professional-types.js';

const output = process.env.CHRONOS_E2E_OUTPUT;
assert.ok(output && path.isAbsolute(output) && process.env.CHRONOS_E2E_BROWSER, 'Set CHRONOS_E2E_OUTPUT and CHRONOS_E2E_BROWSER.');
fs.mkdirSync(output, { recursive: true });
const root = path.dirname(output);
const dbPath = process.env.CHRONOS_DB_PATH ?? path.join(root, 'data', 'chr203r.sqlite');
const backupDir = process.env.CHRONOS_BACKUP_DIR ?? path.join(root, 'backups');
fs.mkdirSync(path.dirname(dbPath), { recursive: true });
fs.mkdirSync(backupDir, { recursive: true });

const results = { passed: [], exceptions: [], screenshots: [], perf: {} };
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
  const proj = createMinuteProject('Estudio CHR-203-R', '2026-11-02T08:00', 'Europe/Madrid');
  proj.code = 'CR203';
  const plan = proj.professionalPlan;
  plan.resources = [
    { id: 'r1', name: 'Ana', kind: 'person', calendarId: null, capacityPct: 100, rate: 50, unit: '', availability: [] },
  ];
  plan.tasks = [
    { ...emptyMinuteTask('p1', 'Fase Principal', 0), code: 'F1', owner: 'Ana' },
    { ...emptyMinuteTask('c1', 'Pred FS', 480), parentId: 'p1', code: 'C1', owner: 'Ana' },
    { ...emptyMinuteTask('fw', 'Trabajo Fijo', 960), parentId: 'p1', code: 'FW1', type: 'fixed-work', work: 960, assignments: [{ resourceId: 'r1', amount: 100 }], owner: 'Ana' },
    { ...emptyMinuteTask('mso', 'Hito Contractual', 480), code: 'M1', constraint: { kind: 'MSO', at: plan.start + 1440 }, owner: 'Luis' },
    { ...emptyMinuteTask('gam', 'Gamma Visible', 480), code: 'G1', owner: 'Marta' },
  ];
  plan.dependencies = [
    { id: 'd1', predecessorId: 'c1', successorId: 'fw', type: 'FS', lag: 0, basis: 'working' },
  ];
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

  // 1. V-09 ARIA grid semantics check
  const aria = await page.evaluate(() => {
    const grid = document.querySelector('[role="grid"]');
    const rowgroups = grid ? grid.querySelectorAll('[role="rowgroup"]').length : 0;
    const rows = grid ? [...grid.querySelectorAll('.task-row')] : [];
    return {
      rowcount: grid?.getAttribute('aria-rowcount'),
      colcount: grid?.getAttribute('aria-colcount'),
      rowgroups,
      firstRowIndex: rows[0]?.getAttribute('aria-rowindex'),
      firstRowLevel: rows[0]?.getAttribute('aria-level'),
      childRowLevel: rows[1]?.getAttribute('aria-level'),
    };
  });
  assert.equal(aria.rowgroups, 2, `Se esperan 2 rowgroups (cabecera + cuerpo), obtenido: ${JSON.stringify(aria)}`);
  assert.equal(aria.rowcount, '6');
  assert.equal(aria.firstRowIndex, '2');
  assert.equal(aria.firstRowLevel, '1');
  assert.equal(aria.childRowLevel, '2');
  results.passed.push('V-09: estructura ARIA role=grid/rowgroup/aria-rowcount/aria-rowindex/aria-level verificada');

  // 2. V-02 resize-start blocked by FS predecessor on fixed-work task
  const fwStartHandle = page.locator('[data-task-id="fw"] .bar-handle-start');
  const fwBox = await fwStartHandle.boundingBox();
  assert.ok(fwBox);
  await page.mouse.move(fwBox.x + fwBox.width / 2, fwBox.y + fwBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(fwBox.x + fwBox.width / 2 - 110, fwBox.y + fwBox.height / 2, { steps: 6 });
  await page.locator('.bar-ghost.is-blocked').waitFor();
  await page.mouse.up();
  await page.locator('[role="alert"]').first().waitFor();
  assert.match(await page.locator('[role="alert"]').first().innerText(), /No se modificó la dedicación/);
  assert.equal(app.db.getProject(saved.id).professionalPlan.tasks.find((t) => t.id === 'fw').assignments[0].amount, 100);
  results.passed.push('V-02: resize-start bloqueado por predecesora FS mantiene 100 % sin desplazar fin');

  // 3. V-03 strong constraint (MSO) confirmation + Cancel + Confirm preserves MSO
  const revBeforeMso = app.db.getProject(saved.id).revision;
  const msoBar = page.locator('[data-task-id="mso"] .bar');
  const msoBox = await msoBar.boundingBox();
  await page.mouse.move(msoBox.x + msoBox.width / 2, msoBox.y + msoBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(msoBox.x + msoBox.width / 2 + 110, msoBox.y + msoBox.height / 2, { steps: 6 });
  await page.mouse.up();
  const confirmRegion = page.getByRole('region', { name: 'Confirmar cambio temporal' });
  await confirmRegion.waitFor();
  await shot(page, 'chr203r-1366x768-confirmacion-mso.png');
  await btn(confirmRegion, 'Cancelar').last().click();
  await confirmRegion.waitFor({ state: 'hidden' });
  assert.equal(app.db.getProject(saved.id).revision, revBeforeMso);
  assert.equal(app.db.getProject(saved.id).professionalPlan.tasks.find((t) => t.id === 'mso').constraint.kind, 'MSO');

  const msoBox2 = await msoBar.boundingBox();
  await page.mouse.move(msoBox2.x + msoBox2.width / 2, msoBox2.y + msoBox2.height / 2);
  await page.mouse.down();
  await page.mouse.move(msoBox2.x + msoBox2.width / 2 + 110, msoBox2.y + msoBox2.height / 2, { steps: 6 });
  await page.mouse.up();
  await confirmRegion.waitFor();
  await btn(confirmRegion, 'Confirmar cambio').click();
  await waitSaved(page);
  assert.equal(app.db.getProject(saved.id).professionalPlan.tasks.find((t) => t.id === 'mso').constraint.kind, 'MSO');
  results.passed.push('V-03: MSO pide confirmación, cancelar deja intacto y confirmar conserva familia MSO');

  // 4. V-04 drag onto weekend shows feasible Monday ghost + confirmation
  await btn(page, 'Ajustar').click();
  await page.getByLabel('Escala', { exact: true }).selectOption('day');
  const gamBar = page.locator('[data-task-id="gam"] .bar');
  await gamBar.scrollIntoViewIfNeeded();
  const gamBox = await gamBar.boundingBox();
  await page.mouse.move(gamBox.x + gamBox.width / 2, gamBox.y + gamBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(gamBox.x + gamBox.width / 2 + 5 * 110, gamBox.y + gamBox.height / 2, { steps: 10 });
  await page.locator('.bar-ghost').waitFor();
  const ghostClass = await page.locator('.bar-ghost').getAttribute('class');
  const tipText = await page.locator('.bar-ghost .drag-tip').innerText();
  assert.match(ghostClass ?? '', /is-adjusted/, `Esperaba is-adjusted, clase="${ghostClass}", tip="${tipText}", gamBox=${JSON.stringify(gamBox)}`);
  assert.match(tipText, /Factible: 2026-11-09 08:00/);
  await page.mouse.up();
  await confirmRegion.waitFor();
  await btn(confirmRegion, 'Cancelar').last().click();
  results.passed.push('V-04: arrastre a sábado muestra fantasma factible lunes 2026-11-09 08:00 y confirmación');

  // 5. V-05 hidden selection guard under filter
  await btn(page, 'Seleccionar Pred FS').click();
  await btn(page, 'Seleccionar Trabajo Fijo').click({ modifiers: ['Control'] });
  await page.getByLabel('Filtrar tareas').fill('Gamma');
  await page.waitForTimeout(100);
  await page.getByRole('button', { name: 'Editar lote (2)' }).click();
  const bulkForm = page.getByRole('form', { name: 'Edición en bloque' });
  await bulkForm.getByLabel('Cambiar responsable').check();
  await bulkForm.getByLabel('Responsable', { exact: true }).fill('NO_DEBE_CAMBIAR');
  await btn(bulkForm, 'Aplicar al lote').click();
  const scopeRegion = page.getByRole('region', { name: 'Alcance de la selección' });
  await scopeRegion.waitFor();
  assert.match(await scopeRegion.innerText(), /Total seleccionadas: 2/);
  assert.match(await scopeRegion.innerText(), /Ocultas por filtro: 2/);
  await shot(page, 'chr203r-1366x768-alcance-filtro.png');
  await btn(scopeRegion, 'Cancelar').last().click();
  assert.equal(app.db.getProject(saved.id).professionalPlan.tasks.find((t) => t.id === 'c1').owner, 'Ana');
  await page.getByLabel('Filtrar tareas').fill('');
  await page.getByRole('button', { name: 'Cerrar lote' }).click();
  results.passed.push('V-05: guardia de alcance bloquea edición masiva silenciosa sobre tareas ocultas por filtro');

  // 6. V-07 quoted TSV paste & trailing empty duration preview
  await btn(page, 'Pegar TSV').click();
  await page.locator('.paste-area').fill('B1\tSinDur\t\t\t\t\t');
  await page.locator('.paste-table').waitFor();
  assert.match(await page.locator('.paste-table').innerText(), /Duración vacía/);
  await page.locator('.paste-area').fill('Código\tNombre\tDuración\tPredecesoras\tTipo\tBase\tResponsable\nQ1\t"Tarea ""citada""\tcon tab"\t2 h\t\t\t\tAna');
  assert.match(await page.locator('.paste-table').innerText(), /OK/);
  await btn(page, 'Insertar filas (1)').click();
  await waitSaved(page);
  assert.equal(app.db.getProject(saved.id).professionalPlan.tasks.find((t) => t.code === 'Q1').title, 'Tarea "citada"\tcon tab');
  results.passed.push('V-07: pegado TSV RFC-4180 distingue duración vacía y preserva comillas/tabuladores');

  // 7. V-10 summary duplication choice ("Duplicar con subtareas")
  await btn(page, 'Seleccionar Fase Principal').click();
  await btn(page.getByRole('group', { name: 'Acciones de jerarquía y lote' }), 'Duplicar').click();
  const dupRegion = page.getByRole('region', { name: 'Duplicación de tarea resumen' });
  await dupRegion.waitFor();
  await btn(dupRegion, 'Duplicar con subtareas (3)').click();
  await waitSaved(page);
  assert.equal(app.db.getProject(saved.id).professionalPlan.tasks.length, 9);
  results.passed.push('V-10: duplicar tarea resumen ofrece subárbol completo y conserva jerarquía interna');

  // 8. V-08 route-persistent undo/redo via SPA navigation /plan -> /gestion -> /reports -> /plan
  await page.locator('nav.nav-strip a[href="/gestion"]').click();
  await page.waitForURL('**/gestion');
  await btn(page, 'Herramientas').click();
  await page.locator('#chronos-tools a[href="/reports"]').click();
  await page.waitForURL('**/reports');
  await page.locator('nav.nav-strip a[href="/plan"]').click();
  await page.waitForURL('**/plan');
  await page.locator('.plan-row.task-row').first().waitFor();
  const undoBtn = page.locator('button[title^="Deshacer"]');
  assert.equal(await undoBtn.isDisabled(), false, 'Deshacer debe seguir disponible al volver de /gestion y /reports');
  const [undoResp] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'PUT' && r.url().endsWith('/projects/' + saved.id)),
    undoBtn.click(),
  ]);
  assert.ok(undoResp.ok(), `Undo PUT failed: ${undoResp.status()}`);
  await waitSaved(page);
  await page.waitForTimeout(80);
  assert.equal(app.db.getProject(saved.id).professionalPlan.tasks.length, 6);
  results.passed.push('V-08: historial delta sobrevive navegación SPA /plan -> /gestion -> /reports -> /plan');

  // 9. V-08 + V-09 real 409 conflict invalidates history and renders ONLY ONE alert banner
  const latest = app.db.getProject(saved.id);
  app.db.updateProject(
    { ...latest, professionalPlan: { ...latest.professionalPlan, tasks: latest.professionalPlan.tasks.map((t) => t.id === 'gam' ? { ...t, owner: 'Externo' } : t) } },
    latest.revision,
    latest.lineage,
  );
  const editInput = page.getByLabel('Nombre de tarea: Gamma Visible', { exact: true });
  await editInput.fill('Gamma Local');
  await editInput.press('Tab');
  await page.locator('#save-status-indicator[data-state="conflict"]').waitFor({ timeout: 12_000 });
  await page.waitForTimeout(150);
  const alertTexts = await page.locator('[role="alert"]').allTextContents();
  assert.equal(alertTexts.length, 1, `Se esperaba 1 solo role=alert ante conflicto 409, obtenidos: ${JSON.stringify(alertTexts)}`);
  assert.equal(await page.getByRole('button', { name: /Deshacer/ }).isDisabled(), true, 'Tras 409 el historial obsoleto debe invalidarse');
  await page.setViewportSize({ width: 1280, height: 720 });
  await shot(page, 'chr203r-1280x720-conflicto-409.png');
  results.passed.push('V-08/V-09: conflicto 409 invalida historial obsoleto y muestra una única alerta');

  // 10. Real 5,000-task drag pointermove timing under CPU x4 throttle
  const big = createMinuteProject('Perf Drag 5k', '2026-11-02T08:00', 'Europe/Madrid');
  big.professionalPlan.tasks = Array.from({ length: 5000 }, (_, i) => emptyMinuteTask(`b-${i}`, `Act ${i + 1}`, 480));
  const savedBig = app.db.insertProject(big);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  await page.goto(url + '/plan');
  await page.getByLabel(/^Proyecto activo/).selectOption(savedBig.id);
  await page.locator('[data-task-id="b-0"] .bar').waitFor();
  const bar0 = await page.locator('[data-task-id="b-0"] .bar').boundingBox();
  const tStart = performance.now();
  await page.mouse.move(bar0.x + bar0.width / 2, bar0.y + bar0.height / 2);
  await page.mouse.down();
  for (let i = 1; i <= 20; i++) {
    await page.mouse.move(bar0.x + bar0.width / 2 + i * 8, bar0.y + bar0.height / 2);
  }
  const dragMoveTotalMs = +(performance.now() - tStart).toFixed(2);
  await page.keyboard.press('Escape');
  await page.mouse.up();
  results.perf.drag20MovesCpu4xMs = dragMoveTotalMs;
  results.perf.dragAvgPerMoveCpu4xMs = +(dragMoveTotalMs / 20).toFixed(2);
  results.passed.push(`V-10: 20 movimientos de arrastre en 5.000 tareas (CPU ×4) en ${dragMoveTotalMs} ms (${results.perf.dragAvgPerMoveCpu4xMs} ms/mov)`);

  assert.deepEqual(results.exceptions, []);
  console.log(JSON.stringify(results, null, 2));
} finally {
  await browser?.close();
  if (app?.server?.listening) await new Promise((r) => app.server.close(r));
  app?.backups?.stop();
  app?.db?.close();
}
