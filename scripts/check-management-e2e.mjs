import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { chromium } from 'playwright-core';
import { createChronosApp } from '../dist-server/server/app.js';
import { exportProjectJson } from '../dist-server/engine/exporters.js';
import { calculatePlanCosts, captureEconomicBaseline, earnedValue, observations } from '../dist-server/engine/management-economics.js';
import { comparisonSnapshot } from '../dist-server/engine/management-planning.js';
import { newManagement } from '../dist-server/engine/management-types.js';
import { createMinuteProject } from '../dist-server/engine/professional-conversion.js';
import { scheduleProfessional } from '../dist-server/engine/professional-scheduler.js';
import { emptyMinuteTask } from '../dist-server/engine/professional-types.js';
import { validateProjectPayload } from '../dist-server/engine/validation.js';

const output = process.env.CHRONOS_E2E_OUTPUT;
assert.ok(output && path.isAbsolute(output) && process.env.CHRONOS_E2E_BROWSER, 'Use with-v2-sandbox.ps1.');
const root = path.dirname(output);
const within = (value, parent = root) => {
  if (!value || !path.isAbsolute(value)) return false;
  const rel = path.relative(parent, value);
  return Boolean(rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
};
for (const key of ['CHRONOS_DATA_DIR', 'CHRONOS_DB_PATH', 'CHRONOS_BACKUP_DIR', 'CHRONOS_RUNTIME_FILE',
  'CHRONOS_E2E_PROFILES', 'CHRONOS_E2E_DOWNLOADS', 'TEMP', 'TMP', 'TMPDIR', 'npm_config_cache', 'NODE_COMPILE_CACHE']) {
  assert.ok(within(process.env[key]), `${key} fuera del sandbox`);
}
assert.ok(within(os.tmpdir()));
fs.mkdirSync(output, { recursive: true });
const results = { passed: [], exceptions: [], metrics: { sizes: [] } };
const button = (page, name) => page.getByRole('button', { name, exact: true });
const heading = (page, name) => page.getByRole('heading', { name, exact: true });
const saved = (page) => page.locator('#save-status-indicator[data-state="saved"]').waitFor();
const file = (name) => path.join(output, name);
const save = async (page, name) => {
  const [response] = await Promise.all([
    page.waitForResponse((response) => response.request().method() === 'PUT' && /\/api\/projects\//.test(response.url())),
    button(page, name).click(),
  ]);
  assert.equal(response.status(), 200, await response.text());
  await saved(page);
};
const measure = (fn) => {
  const stamp = performance.now();
  const value = fn();
  return { value, ms: +(performance.now() - stamp).toFixed(2) };
};
async function listen(app) {
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  return `http://127.0.0.1:${app.server.address().port}`;
}
async function close(app) {
  if (!app) return;
  if (app.server.listening) await new Promise((resolve) => app.server.close(resolve));
  app.backups.stop();
  app.db.close();
}
const download = async (page, label, name) => {
  const [result] = await Promise.all([page.waitForEvent('download'), button(page, label).click()]);
  await result.saveAs(file(name));
};
let app;
let second;
let browser;
let page;
try {
  const begin = performance.now();
  app = createChronosApp({ dbPath: process.env.CHRONOS_DB_PATH, backupDir: process.env.CHRONOS_BACKUP_DIR });
  let url = await listen(app);
  results.metrics.serverReadyMs = Math.round(performance.now() - begin);
  browser = await chromium.launch({ executablePath: process.env.CHRONOS_E2E_BROWSER, headless: true,
    downloadsPath: process.env.CHRONOS_E2E_DOWNLOADS,
    args: ['--disable-gpu', '--disable-background-networking', '--disable-sync', '--no-first-run',
      '--enable-automation', '--js-flags=--max-old-space-size=512'] });
  const browserSession = await browser.newBrowserCDPSession();
  const { arguments: args } = await browserSession.send('Browser.getBrowserCommandLine');
  assert.ok(within(args.find((arg) => arg.startsWith('--user-data-dir='))?.slice('--user-data-dir='.length), os.tmpdir()));
  results.browser = browser.version();
  const newContext = async (origin, viewport = { width: 1440, height: 1000 }) => {
    const context = await browser.newContext({ viewport, acceptDownloads: true });
    await context.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    return context;
  };
  const newPage = async (context) => {
    const current = await context.newPage();
    current.setDefaultTimeout(18_000);
    current.on('pageerror', (error) => results.exceptions.push(error.message));
    return current;
  };
  const screen = (name) => page.screenshot({ path: file(name), animations: 'disabled' });
  let context = await newContext(url);
  page = await newPage(context);
  await page.goto(url);
  await heading(page, 'Tus proyectos').waitFor();
  results.metrics.readyFromServerStartMs = Math.round(performance.now() - begin);
  await page.getByRole('link', { name: 'Nuevo plan por horas', exact: true }).click();
  const name = 'Control de puesta en marcha';
  await page.getByLabel('Nombre del proyecto').fill(name);
  await page.getByLabel('Inicio del proyecto').fill('2026-03-02T08:00');
  await button(page, 'Crear plan por horas').click();
  await heading(page, name).waitFor();
  await saved(page);
  const id = app.db.listProjects()[0].id;
  await button(page, 'Calendarios y recursos').click();
  await page.getByLabel('Nombre del recurso').fill('Técnica de pruebas');
  await page.getByLabel('Tarifa', { exact: true }).fill('80');
  await save(page, 'Guardar recurso');
  const resource = app.db.getProject(id).professionalPlan.resources[0].id;
  await button(page, 'Cronograma').click();
  await page.getByLabel('Nueva tarea', { exact: true }).fill('Montaje controlado');
  await page.getByLabel('Duración', { exact: true }).fill('8');
  await save(page, 'Añadir tarea');
  await heading(page, 'Montaje controlado').waitFor();
  await page.getByLabel('Recurso', { exact: true }).selectOption(resource);
  await save(page, 'Guardar asignación');
  await page.getByRole('link', { name: 'Seguimiento del plan', exact: true }).click();
  await page.getByLabel('Fecha inicial de estado').fill('2026-03-02T12:00');
  await save(page, 'Activar gestión');
  await button(page, 'Profesional').click();
  await button(page, 'Economía').click();
  const taskId = app.db.getProject(id).professionalPlan.tasks[0].id;
  await page.getByLabel('Seleccionar tarea para presupuesto', { exact: true }).selectOption(taskId);
  await page.getByLabel(/Presupuesto de la tarea/).fill('10000');
  await save(page, 'Guardar presupuesto');
  await page.getByLabel('Nombre de la línea base').fill('Plan aprobado');
  await save(page, 'Capturar línea base económica');
  const baseline = app.db.getProject(id).management.baselines[0];
  assert.equal(baseline.entries[0].budget, 1_000_000);
  assert.equal(baseline.entries[0].plannedCost, 64_000);
  await button(page, 'Ejecución').click();
  await button(page, 'Montaje controlado').click();
  await page.getByLabel('Avance físico (%)', { exact: true }).fill('40');
  await page.getByLabel('Estado de ejecución', { exact: true }).selectOption('active');
  await page.getByLabel('Inicio real', { exact: true }).fill('2026-03-02T08:00');
  const startAdvance = performance.now();
  await save(page, 'Guardar avance');
  results.metrics.advanceToReceiptMs = +(performance.now() - startAdvance).toFixed(2);
  await page.getByText('Registrar horas', { exact: true }).click();
  await page.getByLabel('Horas trabajadas', { exact: true }).fill('2');
  await save(page, 'Guardar horas');
  await page.getByText('Registrar gasto', { exact: true }).click();
  await page.getByLabel(/Importe del gasto/).fill('5500');
  const startExpense = performance.now();
  await save(page, 'Guardar gasto');
  results.metrics.expenseToReceiptMs = +(performance.now() - startExpense).toFixed(2);
  await button(page, 'Economía').click();
  await page.getByText('13.750,00 €', { exact: true }).waitFor();
  await button(page, 'Serie acumulada').click();
  await page.getByRole('img', { name: /Serie temporal de valor planificado/ }).waitFor();
  await heading(page, 'Líneas base y valor ganado').scrollIntoViewIfNeeded();
  await screen('01-economia.png');
  await page.getByLabel('Fecha de estado', { exact: true }).fill('2026-03-02T08:00');
  const changeDate = performance.now();
  await save(page, 'Guardar fecha de estado');
  await page.getByText('13.750,00 €', { exact: true }).waitFor({ state: 'hidden' });
  results.metrics.historicalDateToReceiptMs = +(performance.now() - changeDate).toFixed(2);
  assert.equal(app.db.getProject(id).management.execution.length, 3);
  await page.getByLabel('Fecha de estado', { exact: true }).fill('2026-03-02T12:00');
  await save(page, 'Guardar fecha de estado');
  results.passed.push('creación, recurso, presupuesto, línea base, horas, avance físico, gasto y EVM histórico');

  await button(page, 'Registros del proyecto').click();
  await page.getByLabel('Descripción del riesgo', { exact: true }).fill('Retraso en suministro de pruebas');
  await save(page, 'Guardar riesgo');
  await page.getByLabel('Descripción de la incidencia', { exact: true }).fill('Fallo de la toma de pruebas');
  await save(page, 'Guardar incidencia');
  await page.getByLabel('Programa', { exact: true }).fill('Taller');
  await page.getByLabel('Agrupación', { exact: true }).fill('Verificación');
  await save(page, 'Guardar ficha de cartera');
  const original = app.db.getProject(id);
  await button(page, 'Escenarios').click();
  await page.getByLabel('Nombre del escenario', { exact: true }).fill('Ausencia de tarde');
  await button(page, 'Crear escenario').click();
  await heading(page, 'Seguimiento · Ausencia de tarde').waitFor();
  const scenario = app.db.listProjects().find((item) => item.name === 'Ausencia de tarde');
  assert.equal(scenario.management.scenario.origin.revision, original.revision);
  await page.getByLabel('Descripción del acontecimiento').fill('La técnica falta por la tarde');
  await page.getByLabel('Recurso afectado', { exact: true }).selectOption(resource);
  await page.getByLabel('Desde', { exact: true }).fill('2026-03-02T13:00');
  await page.getByLabel('Hasta', { exact: true }).fill('2026-03-02T17:00');
  const startCompare = performance.now();
  await button(page, 'Previsualizar acontecimiento').click();
  await button(page, 'Aplicar acontecimiento').waitFor();
  results.metrics.eventPreviewMs = +(performance.now() - startCompare).toFixed(2);
  await save(page, 'Aplicar acontecimiento');
  const after = app.db.getProject(scenario.id);
  assert.equal(after.management.scenario.events.length, 1);
  assert.deepEqual(app.db.getProject(id), original);
  assert.ok(comparisonSnapshot(after.professionalPlan, after.management).finish > after.management.scenario.origin.summary.finish);
  await heading(page, 'Comparar resultados').locator('..').screenshot({ path: file('02-escenario.png'), animations: 'disabled' });
  await page.goto(url + '/cartera');
  await page.getByLabel('Programa de cartera', { exact: true }).selectOption('Taller');
  await button(page, name).waitFor();
  results.passed.push('registro de riesgos e incidencias, cartera y simulación con origen independiente');

  await button(page, name).click();
  await heading(page, `Seguimiento · ${name}`).waitFor();
  await button(page, 'Montaje controlado').click();
  await page.getByText('Registrar gasto', { exact: true }).click();
  const etag = app.db.getProject(id).revision;
  await page.route('**/api/projects/**', (route) => route.request().method() === 'PUT' ? route.abort() : route.fallback());
  await page.getByLabel(/Importe del gasto/).fill('25');
  await button(page, 'Guardar gasto').click();
  await page.locator('#save-status-indicator[data-state="local"]').waitFor();
  const storedDraft = await page.evaluate(async (id) => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('chronos-drafts-v3', 1);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const rows = await new Promise((resolve, reject) => {
      const tx = db.transaction('drafts', 'readonly');
      const req = tx.objectStore('drafts').getAll();
      req.onsuccess = () => resolve(req.result);
      tx.onerror = () => reject(tx.error);
    });
    db.close();
    return rows.find((row) => String(row.storageKey).startsWith('chronos-draft-v2:') && String(row.storageKey).endsWith(':' + id)) ?? null;
  }, id);
  assert.ok(storedDraft, 'El borrador debe persistirse de forma duradera en IndexedDB');
  assert.equal(storedDraft.project.management.execution.at(-1).amount, 2500);
  const lsDraftKeys = await page.evaluate((id) => Object.keys(localStorage).filter((key) => key.startsWith('chronos-draft-v2:') && key.endsWith(':' + id)), id);
  assert.equal(lsDraftKeys.length, 0, 'Los borradores no deben saturar localStorage cuando IndexedDB está operativo');
  assert.equal(app.db.getProject(id).revision, etag);
  await page.close();
  page = await newPage(context);
  await page.goto(url + '/gestion');
  await save(page, 'Recuperar cambios');
  assert.equal(app.db.getProject(id).management.execution.at(-1).amount, 2500);
  assert.equal(app.db.getProject(id).revision, etag + 1);
  assert.deepEqual(app.db.getProject(id).management.baselines[0], baseline);
  results.passed.push('gasto interrumpido, contenido exacto del borrador y recuperación con una revisión');

  const upload = page.locator('input[type=file]');
  await page.goto(url + '/importar');
  const importStart = performance.now();
  const csv = Buffer.from('ID de registro;Tipo de registro;Código;Fecha del registro;Horas trabajadas\nH-1;Horas;Montaje controlado;2026-03-02T11:00;1', 'utf8');
  await upload.setInputFiles({ name: 'Parte de taller.csv', mimeType: 'text/csv', buffer: csv });
  await page.getByLabel('Destino', { exact: true }).selectOption(id);
  await button(page, 'Revisar propuesta').click();
  await button(page, 'Validar propuesta').click();
  await heading(page, 'Confirmar importación').waitFor();
  await button(page, 'Guardar y abrir cronograma').click();
  await heading(page, name).waitFor();
  assert.equal(app.db.getProject(id).management.execution.at(-1).minutes, 60);
  results.metrics.importReviewToReceiptMs = +(performance.now() - importStart).toFixed(2);
  const exportStart = performance.now();
  await download(page, 'Exportar JSON', 'plan-gestion.json');
  results.metrics.portableExportMs = +(performance.now() - exportStart).toFixed(2);
  assert.deepEqual(JSON.parse(fs.readFileSync(file('plan-gestion.json'))).project.management, app.db.getProject(id).management);
  await page.goto(url + '/reports');
  await download(page, 'Descargar copia completa (.json)', 'copia-gestion.json');
  const durable = app.db.getProject(id).management;
  await context.close();
  page = undefined;
  await close(app);
  app = createChronosApp({ dbPath: process.env.CHRONOS_DB_PATH, backupDir: process.env.CHRONOS_BACKUP_DIR });
  url = await listen(app);
  context = await newContext(url);
  page = await newPage(context);
  await page.goto(url + '/gestion');
  await page.getByLabel('Proyecto activo').selectOption(id);
  await heading(page, `Seguimiento · ${name}`).waitFor();
  assert.deepEqual(app.db.getProject(id).management, durable);
  const separate = process.env.CHRONOS_E2E_PROFILES;
  second = createChronosApp({ dbPath: path.join(separate, 'gestion-restaurada', 'banco.sqlite'), backupDir: path.join(separate, 'gestion-restaurada', 'copias') });
  const otherUrl = await listen(second);
  const otherContext = await newContext(otherUrl, { width: 420, height: 880 });
  const mobile = await newPage(otherContext);
  mobile.on('dialog', (dialog) => dialog.accept());
  await mobile.goto(otherUrl + '/importar');
  await mobile.locator('input[type=file]').setInputFiles(file('copia-gestion.json'));
  await button(mobile, 'Confirmar apertura').click();
  await mobile.getByRole('link', { name: 'Seguimiento del plan', exact: true }).waitFor();
  await mobile.goto(otherUrl + '/gestion');
  await mobile.getByLabel('Proyecto activo').selectOption(id);
  await heading(mobile, `Seguimiento · ${name}`).waitFor();
  assert.deepEqual(second.db.getProject(id).management, durable);
  assert.deepEqual(second.db.getProject(scenario.id).management, after.management);
  await mobile.keyboard.press('Tab');
  assert.ok(await mobile.evaluate(() => document.activeElement?.matches('button,a,input,select,summary,[tabindex]')));
  const width = await mobile.evaluate(() => ({ actual: document.documentElement.scrollWidth, viewport: innerWidth }));
  if (width.actual > width.viewport + 1) await mobile.screenshot({ path: file('diagnostico-movil.png') });
  assert.ok(width.actual <= width.viewport + 1, JSON.stringify(width));
  await mobile.screenshot({ path: file('03-seguimiento-movil.png'), animations: 'disabled' });
  await otherContext.close();
  results.passed.push('importación de horas, exportación JSON, reinicio y restauración en otro perfil, ventana móvil y teclado');

  const cdp = await context.newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  for (const count of [20, 100, 350, 1000, 5000]) {
    const sample = createMinuteProject(`Carga de gestión ${count}`, '2026-03-02T08:00', 'Europe/Madrid');
    const plan = sample.professionalPlan;
    sample.modelVersion = 4;
    const data = sample.management = newManagement(plan.start + 60, 'EUR');
    plan.tasks = Array.from({ length: count }, (_, i) => emptyMinuteTask(`task-${i}`, `Trabajo ${i + 1}`, 240));
    data.budgets = plan.tasks.map((task) => ({ taskId: task.id, total: 25000, fixed: 25000, source: '' }));
    data.execution = plan.tasks.map((task, i) => ({ id: `cost-${i}`, taskId: task.id, kind: 'cost',
      at: data.statusAt, recordedAt: '2026-03-02T08:00:00.000Z', replaces: null, source: '', costType: 'fixed', amount: 100,
      resourceId: null, commitmentId: null }));
    const timeline = scheduleProfessional(plan);
    const cost = measure(() => calculatePlanCosts(plan, data, timeline));
    const baseline = captureEconomicBaseline(plan, data, timeline, 'base', 'Base', '2026-03-02T08:00:00.000Z');
    data.baselines.push(baseline);
    data.activeBaselineId = baseline.id;
    const evm = measure(() => earnedValue(baseline, observations(data.execution, data.statusAt), data.statusAt));
    assert.equal(evm.value.bac, 25000 * count);
    const comparison = measure(() => comparisonSnapshot(plan, data, timeline));
    const encoded = measure(() => exportProjectJson(sample));
    const imported = measure(() => validateProjectPayload(JSON.parse(encoded.value)));
    assert.ok(imported.value.ok, JSON.stringify(imported.value.errors));
    const project = app.db.insertProject(sample);
    await page.goto(url + '/cartera');
    const portfolioStart = performance.now();
    await heading(page, 'Cartera local').waitFor();
    await button(page, sample.name).waitFor();
    const portfolioMs = +(performance.now() - portfolioStart).toFixed(2);
    await button(page, sample.name).click();
    await heading(page, `Seguimiento · ${sample.name}`).waitFor();
    const mounted = await page.getByRole('button', { name: /^Trabajo \d+/ }).count();
    assert.ok(mounted <= 24);
    const dateField = page.getByLabel('Fecha de estado', { exact: true });
    await dateField.fill('2026-03-02T11:00');
    const edit = await button(page, 'Guardar fecha de estado').evaluate((action) => {
      const start = performance.now();
      const indicator = document.querySelector('#save-status-indicator');
      const storage = new Promise((resolve, reject) => {
        let started = false;
        const observer = new MutationObserver(() => {
          if (indicator.dataset.state === 'saving') started = true;
          if (started && indicator.dataset.state === 'saved') {
            observer.disconnect(); clearTimeout(timer);
            resolve(+(performance.now() - start).toFixed(2));
          }
        });
        const timer = setTimeout(() => { observer.disconnect(); reject(new Error('Guardado sin confirmar.')); }, 20_000);
        observer.observe(indicator, { attributes: true, attributeFilter: ['data-state'] });
      });
      action.click();
      const handlerMs = +(performance.now() - start).toFixed(2);
      const visual = new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(+(performance.now() - start).toFixed(2)))));
      return Promise.all([visual, storage]).then(([twoFramesMs, persistenceMs]) => ({ handlerMs, twoFramesMs, persistenceMs }));
    });
    assert.equal(app.db.getProject(project.id).revision, 2);
    results.metrics.sizes.push({ count, mounted, plannedCostMs: cost.ms, evmMs: evm.ms, comparisonMs: comparison.ms,
      encodeMs: encoded.ms, validateImportMs: imported.ms, portfolioMs, edit });
  }
  const before = await browserSession.send('SystemInfo.getProcessInfo');
  const cpu = process.cpuUsage();
  await new Promise((resolve) => setTimeout(resolve, 2000));
  const afterQuiet = await browserSession.send('SystemInfo.getProcessInfo');
  const previous = new Map(before.processInfo.map(({ id, cpuTime }) => [id, cpuTime]));
  const usage = process.cpuUsage(cpu);
  results.metrics.cpuAfterSaveMsIn2s = Math.round(afterQuiet.processInfo.reduce((sum, item) =>
    sum + Math.max(0, item.cpuTime - (previous.get(item.id) ?? item.cpuTime)), 0) * 1000 + (usage.user + usage.system) / 1000);
  results.metrics.nodeRssMiB = Math.round(process.memoryUsage.rss() / 1024 ** 2);
  if (process.platform === 'win32') {
    const ids = afterQuiet.processInfo.map(({ id }) => id).filter(Number.isSafeInteger);
    const bytes = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `(Get-Process -Id ${ids.join(',')} -ErrorAction SilentlyContinue | Measure-Object WorkingSet64 -Sum).Sum`],
    { encoding: 'utf8', windowsHide: true });
    results.metrics.browserWorkingSetMiB = Math.round(Number(bytes.trim()) / 1024 ** 2);
  }
  results.passed.push('costes, EVM, comparación, JSON, cartera y edición de 20 a 5.000 tareas');
  assert.deepEqual(results.exceptions, []);
} catch (error) {
  results.error = String(error);
  if (page) {
    results.failureView = (await page.locator('body').innerText().catch(() => '')).slice(0, 3200);
    await page.screenshot({ path: file('diagnostico.png') }).catch(() => {});
  }
  throw error;
} finally {
  await browser?.close();
  await close(second);
  await close(app);
  fs.writeFileSync(file('e2e-gestion.json'), JSON.stringify(results, null, 2));
  console.log(JSON.stringify(results, null, 2));
}
