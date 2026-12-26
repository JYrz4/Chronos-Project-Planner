import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { chromium } from 'playwright-core';
import { createChronosApp } from '../dist-server/server/app.js';
import { createQuickGanttProject } from '../dist-server/engine/demoData.js';
import { exportProjectJson } from '../dist-server/engine/exporters.js';
import { createMinuteProject } from '../dist-server/engine/professional-conversion.js';
import { analyzeMinuteLoad, previewLeveling } from '../dist-server/engine/professional-resources.js';
import { scheduleProfessional } from '../dist-server/engine/professional-scheduler.js';
import { emptyMinuteTask } from '../dist-server/engine/professional-types.js';
import { scheduleProject } from '../dist-server/engine/scheduler.js';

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
const measure = (fn) => {
  const start = performance.now();
  const value = fn();
  return { value, ms: +(performance.now() - start).toFixed(2) };
};
const button = (page, name) => page.getByRole('button', { name, exact: true });
const heading = (page, name) => page.getByRole('heading', { name, exact: true });
const save = (page) => page.locator('#save-status-indicator[data-state="saved"]').waitFor();
const find = (app, name) => app.db.listProjects().find((item) => item.name === name);
const screenshot = (page, name) => page.screenshot({ path: path.join(output, name), fullPage: false, animations: 'disabled' });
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
  const newPage = async (origin, viewport = { width: 1440, height: 1000 }) => {
    const context = await browser.newContext({ viewport, acceptDownloads: true });
    await context.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const view = await context.newPage();
    view.setDefaultTimeout(12_000);
    view.on('pageerror', (error) => results.exceptions.push(error.message));
    return view;
  };
  page = await newPage(url);
  await page.goto(url);
  await heading(page, 'Tus proyectos').waitFor();
  results.metrics.readyFromServerStartMs = Math.round(performance.now() - begin);
  await page.getByRole('link', { name: 'Nuevo plan por horas', exact: true }).click();
  await page.getByLabel('Nombre del proyecto').fill('Montaje y control');
  await page.getByLabel('Inicio del proyecto').fill('2026-03-02T08:00');
  await button(page, 'Crear plan por horas').click();
  await heading(page, 'Montaje y control').waitFor();
  await save(page);
  const baseId = find(app, 'Montaje y control').id;
  await button(page, 'Calendarios y recursos').click();
  await page.getByLabel('Nombre del calendario').fill('Jornada del taller');
  await page.getByLabel('Lunes', { exact: true }).fill('08:00–12:00, 13:00–17:00');
  await button(page, 'Guardar horario').click();
  await save(page);
  await page.getByLabel('Nombre del recurso').fill('Técnico de taller');
  await button(page, 'Guardar recurso').click();
  await save(page);
  await button(page, 'Cronograma').click();
  for (const [title, length] of [['Montaje de panel', '8'], ['Ajuste de banco', '8'], ['Entrega', '0']]) {
    await page.getByLabel('Nueva tarea', { exact: true }).fill(title);
    await page.getByLabel('Duración', { exact: true }).fill(length);
    await button(page, 'Añadir tarea').click();
    await button(page, `Seleccionar ${title}`).waitFor();
    await save(page);
  }
  const created = app.db.getProject(baseId);
  const [a, b, delivery] = created.professionalPlan.tasks;
  const tech = created.professionalPlan.resources[0].id;
  await page.getByLabel('Predecesora').selectOption(b.id);
  await button(page, 'Añadir enlace').click();
  await save(page);
  for (const task of [a, b]) {
    await button(page, `Seleccionar ${task.title}`).click();
    await heading(page, task.title).waitFor();
    await page.getByLabel('Recurso', { exact: true }).selectOption(tech);
    await button(page, 'Guardar asignación').click();
    await button(page, 'Quitar asignación').waitFor();
    await save(page);
    assert.equal(app.db.getProject(baseId).professionalPlan.tasks.find((item) => item.id === task.id).assignments[0]?.resourceId, tech);
  }
  await button(page, 'Profesional').click();
  await button(page, 'Seleccionar Montaje de panel').click();
  await heading(page, 'Montaje de panel').waitFor();
  await page.getByText('Duración, trabajo y restricciones', { exact: true }).click();
  await page.getByLabel('Prioridad', { exact: true }).fill('100');
  await button(page, 'Guardar tarea').click();
  await save(page);
  await button(page, 'Cerrar detalles').click();
  await button(page, 'Capturar línea base').click();
  await save(page);
  const before = app.db.getProject(baseId);
  assert.equal(before.professionalPlan.baseline.entries.length, 3);
  await page.getByLabel('Escala', { exact: true }).selectOption('hour');
  await screenshot(page, '01-plan-por-horas.png');
  await button(page, 'Ver carga').click();
  await page.getByText('Carga 16 h · capacidad 8 h', { exact: true }).waitFor();
  const levellingStart = performance.now();
  await button(page, 'Previsualizar nivelación').click();
  const review = page.getByRole('region', { name: 'Vista previa de nivelación' });
  await review.waitFor();
  results.metrics.levelPreviewMs = +(performance.now() - levellingStart).toFixed(2);
  assert.match(await review.innerText(), /Entrega \(hito\)/);
  assert.equal(app.db.getProject(baseId).revision, before.revision);
  await button(page, 'Cancelar nivelación').click();
  assert.equal(app.db.getProject(baseId).revision, before.revision);
  await button(page, 'Previsualizar nivelación').click();
  await review.scrollIntoViewIfNeeded();
  await screenshot(page, '02-nivelacion.png');
  await button(page, 'Aplicar nivelación').click();
  await review.waitFor({ state: 'hidden' });
  const applied = app.db.getProject(baseId);
  assert.equal(applied.revision, before.revision + 1);
  assert.equal(applied.professionalPlan.tasks[0].leveledStart, undefined);
  assert.ok(applied.professionalPlan.tasks[1].leveledStart);
  assert.equal(scheduleProfessional(applied.professionalPlan).byTask.get(delivery.id).end - before.professionalPlan.baseline.entries.find((item) => item.taskId === delivery.id).end, 1440);
  await page.keyboard.press('Control+s');
  assert.equal(app.db.getProject(baseId).revision, applied.revision);
  results.passed.push('creación, jornada, dependencias, recursos, línea base y nivelación confirmada una vez');

  const initialEdit = app.db.getProject(baseId);
  await button(page, 'Previsualizar nivelación').click();
  await button(page, 'Cancelar nivelación').click();
  await page.getByLabel('Filtrar tareas').fill('Ajuste');
  const edit = page.getByLabel('Nombre de tarea: Ajuste de banco', { exact: true });
  await edit.fill('Ajuste de banco revisado');
  await edit.press('Tab');
  await save(page);
  assert.equal(app.db.getProject(baseId).revision, initialEdit.revision + 1);
  assert.equal(app.db.getProject(baseId).professionalPlan.tasks[0].title, a.title);
  assert.equal(app.db.getProject(baseId).professionalPlan.tasks[1].title, 'Ajuste de banco revisado');
  const portablePath = path.join(output, 'plan-sintetico.json');
  const downloadStart = performance.now();
  const [download] = await Promise.all([page.waitForEvent('download'), button(page, 'Exportar JSON').click()]);
  await download.saveAs(portablePath);
  results.metrics.jsonExportMs = +(performance.now() - downloadStart).toFixed(2);
  assert.equal(JSON.parse(fs.readFileSync(portablePath)).project.professionalPlan.engine, 'working-minutes/v1');
  await page.goto(url + '/reports');
  const [backup] = await Promise.all([page.waitForEvent('download'), button(page, 'Descargar copia completa (.json)').click()]);
  const backupPath = path.join(output, 'copia-sintetica.json');
  await backup.saveAs(backupPath);
  const savedPlan = app.db.getProject(baseId).professionalPlan;
  await page.context().close();
  page = undefined;
  await close(app);
  app = createChronosApp({ dbPath: process.env.CHRONOS_DB_PATH, backupDir: process.env.CHRONOS_BACKUP_DIR });
  url = await listen(app);
  page = await newPage(url);
  await page.goto(url + '/plan');
  await heading(page, 'Montaje y control').waitFor();
  assert.deepEqual(app.db.getProject(baseId).professionalPlan, savedPlan);
  const profiles = process.env.CHRONOS_E2E_PROFILES;
  second = createChronosApp({ dbPath: path.join(profiles, 'restaurado', 'banco.sqlite'), backupDir: path.join(profiles, 'restaurado', 'copias') });
  const secondOrigin = await listen(second);
  const restorePage = await newPage(secondOrigin, { width: 420, height: 850 });
  restorePage.on('dialog', (dialog) => dialog.accept());
  await restorePage.goto(secondOrigin + '/importar');
  await restorePage.locator('input[type=file]').setInputFiles(backupPath);
  await button(restorePage, 'Confirmar apertura').click();
  await heading(restorePage, 'Montaje y control').waitFor();
  assert.deepEqual(second.db.listProjects()[0].professionalPlan, savedPlan);
  await restorePage.keyboard.press('Tab');
  assert.ok(await restorePage.evaluate(() => document.activeElement?.matches('a,button,input,select,summary,[tabindex]')));
  const pageWidth = await restorePage.evaluate(() => ({ document: document.documentElement.scrollWidth, viewport: innerWidth }));
  assert.ok(pageWidth.document <= pageWidth.viewport + 1, JSON.stringify(pageWidth));
  await screenshot(restorePage, '03-plan-movil.png');
  await restorePage.goto(secondOrigin + '/importar');
  await restorePage.locator('input[type=file]').setInputFiles(portablePath);
  await button(restorePage, 'Confirmar apertura').click();
  await heading(restorePage, 'Montaje y control').waitFor();
  assert.equal(second.db.listProjects().length, 2);
  await restorePage.context().close();
  results.passed.push('edición por identificador con filtro, reinicio SQLite, restauración completa y JSON en perfil separado, teclado y ancho móvil');

  const csv = Buffer.from('Código;Tarea;Duración (horas);Predecesoras\nP1;Verificación de banco;2;\nP2;Registro;1;P1', 'utf8');
  await page.goto(url + '/importar');
  const importStart = performance.now();
  await page.locator('input[type=file]').setInputFiles({ name: 'Verificación.csv', mimeType: 'text/csv', buffer: csv });
  await page.getByLabel('Destino', { exact: true }).selectOption(baseId);
  await button(page, 'Revisar propuesta').click();
  await button(page, 'Validar propuesta').click();
  await heading(page, 'Confirmar importación').waitFor();
  results.metrics.documentReviewMs = +(performance.now() - importStart).toFixed(2);
  await button(page, 'Guardar y abrir cronograma').click();
  await heading(page, 'Montaje y control').waitFor();
  assert.deepEqual(app.db.getProject(baseId).professionalPlan.tasks.slice(-2).map((item) => item.duration), [120, 60]);
  const old = app.db.insertProject(createQuickGanttProject('Plan académico anterior', '2026-03-02', [{ title: 'Ejercicio', durationDays: 2 }]));
  const historical = scheduleProject(old);
  await page.reload();
  await page.getByLabel('Proyecto activo').selectOption(old.id);
  await page.goto(url + '/gantt');
  await page.locator('.gantt-row').first().waitFor();
  assert.deepEqual(scheduleProject(app.db.getProject(old.id)), historical);
  assert.equal(app.db.getProject(old.id).revision, old.revision);
  await page.goto(url + '/plan');
  await button(page, 'Previsualizar copia').click();
  await button(page, 'Crear copia profesional').click();
  await heading(page, 'Plan académico anterior · copia por minutos').waitFor();
  assert.equal(app.db.getProject(old.id).revision, old.revision);
  results.passed.push('importación documental en minutos y conversión voluntaria conservando el plan histórico');

  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  for (const count of [20, 100, 350, 1000, 5000]) {
    const synthetic = createMinuteProject(`Carga profesional ${count}`, '2026-03-02T08:00', 'Europe/Madrid');
    const plan = synthetic.professionalPlan;
    plan.resources = [{ id: 'tech', name: 'Técnico', kind: 'person', calendarId: null, capacityPct: 100, rate: null, unit: '', availability: [] }];
    plan.tasks = Array.from({ length: count }, (_, i) => ({
      ...emptyMinuteTask(`synthetic-${i}`, `Actividad ${i + 1}`, 15), assignments: [{ resourceId: 'tech', amount: 100 }],
    }));
    plan.dependencies = plan.tasks.slice(2).map((task, index) => ({
      id: `edge-${index}`, predecessorId: plan.tasks[index + 1].id, successorId: task.id, basis: 'working', lag: 0, type: 'FS',
    }));
    const calculated = measure(() => scheduleProfessional(plan));
    assert.equal(calculated.value.valid, true);
    const load = measure(() => analyzeMinuteLoad(plan, calculated.value));
    assert.equal(load.value.complete, true);
    const leveling = measure(() => previewLeveling(plan));
    assert.ok(leveling.value.after.resources[0].excessMinutes < leveling.value.before.resources[0].excessMinutes);
    const encoded = measure(() => exportProjectJson(synthetic));
    const inserted = measure(() => app.db.insertProject(synthetic));
    const project = inserted.value;
    await page.goto(url);
    await page.getByLabel('Proyecto activo').selectOption(project.id);
    const opened = performance.now();
    await page.goto(url + '/plan');
    await button(page, 'Seleccionar Actividad 1').waitFor();
    const renderMs = +(performance.now() - opened).toFixed(2);
    const grid = page.getByLabel('Cronograma desplazable');
    const mounted = await grid.locator('.task-row').count();
    assert.ok(mounted <= 30);
    await grid.evaluate((el) => { el.scrollTop = el.scrollHeight; });
    const last = page.getByLabel(`Nombre de tarea: Actividad ${count}`, { exact: true });
    await last.waitFor();
    const edit = await last.evaluate((input) => {
      const start = performance.now();
      const status = document.querySelector('#save-status-indicator');
      const persistence = new Promise((resolve, reject) => {
        let started = false;
        const observer = new MutationObserver(() => {
          if (status.dataset.state === 'saving') started = true;
          if (started && status.dataset.state === 'saved') {
            observer.disconnect();
            clearTimeout(timer);
            resolve(+(performance.now() - start).toFixed(2));
          }
        });
        const timer = setTimeout(() => { observer.disconnect(); reject(new Error('El guardado no se confirmó.')); }, 20_000);
        observer.observe(status, { attributes: true, attributeFilter: ['data-state'] });
      });
      input.value += ' verificada';
      input.dispatchEvent(new Event('change', { bubbles: true }));
      const handlerMs = +(performance.now() - start).toFixed(2);
      const visual = new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() =>
        resolve(+(performance.now() - start).toFixed(2)))));
      return Promise.all([visual, persistence]).then(([twoFramesMs, persistenceMs]) => ({ handlerMs, twoFramesMs, persistenceMs }));
    });
    await save(page);
    assert.equal(app.db.getProject(project.id).revision, 2);
    assert.equal(app.db.getProject(project.id).professionalPlan.tasks.at(-1).title, `Actividad ${count} verificada`);
    results.metrics.sizes.push({
      count, engineMs: calculated.ms, loadMs: load.ms, levelingMs: leveling.ms, encodeJsonMs: encoded.ms,
      sqliteInsertMs: inserted.ms, renderMs, mounted, edit,
    });
  }
  const beforeIdle = await browserSession.send('SystemInfo.getProcessInfo');
  const nodeCpu = process.cpuUsage();
  await new Promise((resolve) => setTimeout(resolve, 2000));
  const afterIdle = await browserSession.send('SystemInfo.getProcessInfo');
  const oldProc = new Map(beforeIdle.processInfo.map(({ id, cpuTime }) => [id, cpuTime]));
  const usage = process.cpuUsage(nodeCpu);
  results.metrics.idleCpuMsOver2s = Math.round(afterIdle.processInfo.reduce((sum, item) =>
    sum + Math.max(0, item.cpuTime - (oldProc.get(item.id) ?? item.cpuTime)), 0) * 1000 + (usage.user + usage.system) / 1000);
  results.metrics.nodeRssMiB = Math.round(process.memoryUsage.rss() / 1024 ** 2);
  if (process.platform === 'win32') {
    const ids = afterIdle.processInfo.map(({ id }) => id).filter(Number.isSafeInteger);
    const bytes = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `(Get-Process -Id ${ids.join(',')} -ErrorAction SilentlyContinue | Measure-Object WorkingSet64 -Sum).Sum`],
    { encoding: 'utf8', windowsHide: true });
    results.metrics.browserWorkingSetMiB = Math.round(Number(bytes.trim()) / 1024 ** 2);
  }
  results.passed.push('escala de 20 a 5.000 tareas, desplazamiento virtual y una revisión por edición');
  assert.deepEqual(results.exceptions, []);
} catch (error) {
  results.error = String(error);
  if (page) {
    results.failureView = (await page.locator('body').innerText().catch(() => '')).slice(0, 3500);
    await screenshot(page, 'diagnostico.png').catch(() => {});
  }
  throw error;
} finally {
  await browser?.close();
  await close(second);
  await close(app);
  fs.writeFileSync(path.join(output, 'e2e-profesional.json'), JSON.stringify(results, null, 2));
  console.log(JSON.stringify(results, null, 2));
}
