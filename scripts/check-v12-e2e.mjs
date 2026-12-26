import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import { chromium } from 'playwright-core';
import { createChronosApp } from '../dist-server/server/app.js';
import { createQuickGanttProject } from '../dist-server/engine/demoData.js';

const root = process.cwd();
const output = process.env.CHRONOS_E2E_OUTPUT;
const chrome = process.env.CHRONOS_E2E_BROWSER;
const keys = ['CHRONOS_DATA_DIR', 'CHRONOS_DB_PATH', 'CHRONOS_BACKUP_DIR', 'CHRONOS_RUNTIME_FILE'];
assert.ok(output && chrome && keys.every((key) => process.env[key]), 'Defina las cuatro rutas de prueba, el navegador y la carpeta de evidencias.');
assert.equal(new Set(keys.map((key) => path.dirname(process.env[key]) + '|' + process.env[key])).size, 4);
const within = (value, parent = output) => {
  if (!value || !path.isAbsolute(value)) return false;
  const relative = path.relative(parent, value);
  return relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
};
assert.ok(keys.every((key) => within(process.env[key])), 'Todas las rutas de prueba deben estar dentro de CHRONOS_E2E_OUTPUT.');
assert.ok(within(process.env.CHRONOS_E2E_DOWNLOADS) && within(os.tmpdir(), path.dirname(output)));
fs.mkdirSync(output, { recursive: true });

const app = createChronosApp({ dbPath: process.env.CHRONOS_DB_PATH, backupDir: process.env.CHRONOS_BACKUP_DIR });
app.server.listen(0, '127.0.0.1');
await once(app.server, 'listening');
const url = `http://127.0.0.1:${app.server.address().port}`;
const results = { browser: null, sizes: [], passed: [], exceptions: [] };
let browser;
try {
  browser = await chromium.launch({ executablePath: chrome, headless: true,
    downloadsPath: process.env.CHRONOS_E2E_DOWNLOADS,
    args: ['--disable-gpu', '--disable-background-networking', '--no-first-run', '--enable-automation'] });
  const browserSession = await browser.newBrowserCDPSession();
  const command = await browserSession.send('Browser.getBrowserCommandLine');
  const profile = command.arguments.find((arg) => arg.startsWith('--user-data-dir='))?.slice('--user-data-dir='.length);
  assert.ok(within(profile, os.tmpdir()), 'El perfil del navegador debe estar dentro de TEMP.');
  results.browser = browser.version();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  await context.route('**/*', (route) => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
  const makePage = async () => {
    const page = await context.newPage();
    page.on('pageerror', (error) => results.exceptions.push(error.message));
    page.setDefaultTimeout(6500);
    return page;
  };
  const status = (page) => page.locator('#save-status-indicator');
  const byStatus = (page, state) => page.locator(`#save-status-indicator[data-state="${state}"]`).waitFor();
  const title = (page, index = 0) => page.getByRole('textbox', { name: 'Nombre de tarea', exact: true }).nth(index);
  const save = (page) => page.keyboard.press('Control+s');
  const openTable = async (page) => {
    await page.goto(url + '/table');
    await page.getByRole('heading', { name: 'Tabla rápida de actividades' }).waitFor();
  };
  const download = async (page, button, file) => {
    const [download] = await Promise.all([page.waitForEvent('download', { timeout: 45_000 }), page.getByRole('button', { name: button, exact: true }).click()]);
    await download.saveAs(path.join(output, file));
    return fs.statSync(path.join(output, file)).size;
  };

  let page = await makePage();
  await page.goto(url);
  await page.getByRole('button', { name: 'Abrir tabla vacía →' }).click();
  assert.equal(await title(page).inputValue(), '');
  await page.locator('#table-project-name').fill('Proyecto síntesis y diseño');
  await save(page);
  await byStatus(page, 'saved');
  const projectId = app.db.listProjects()[0].id;
  assert.equal(app.db.getProject(projectId).tasks.length, 0);
  results.passed.push('creación y guardado de proyecto vacío');

  const manual = fs.readFileSync(path.join(root, 'MANUAL-DE-USUARIO.md'), 'utf8').match(/```tsv\r?\n([\s\S]+?)```/)[1];
  await page.locator('#table-project-start').fill('2026-11-02');
  await page.locator('#cal-preset-natural').click();
  await page.locator('#table-paste-modal-btn').click();
  await page.locator('#excel-paste-textarea').fill(manual.replace('Revision bibliografica', 'Revisión bibliográfica & síntesis <ámbito>'));
  await page.locator('#excel-paste-replace-btn').click();
  await save(page);
  await byStatus(page, 'saved');
  assert.equal(app.db.getProject(projectId).tasks.length, 7);
  assert.equal(app.db.getProject(projectId).dependencies.length, 8);
  assert.match(await page.locator('body').innerText(), /A → B → D → F → G/);
  results.passed.push('TSV académico, predecesoras múltiples y ruta CPM');

  await title(page).fill('Edición recuperada después del cierre');
  // v1.3 distingue el borrador protegido en el navegador ('local') de 'dirty'; en v1.2 este paso esperaba 'dirty'.
  await byStatus(page, 'local');
  await page.close({ runBeforeUnload: false });
  page = await makePage();
  await openTable(page);
  await page.getByRole('button', { name: 'Recuperar cambios' }).click();
  await byStatus(page, 'local');
  assert.equal(await title(page).inputValue(), 'Edición recuperada después del cierre');
  await save(page);
  await byStatus(page, 'saved');
  assert.equal(app.db.getProject(projectId).tasks[0].title, 'Edición recuperada después del cierre');
  results.passed.push('borrador previo al debounce, cierre abrupto y recuperación');

  const other = await makePage();
  await openTable(other);
  await byStatus(other, 'saved');
  await title(page).fill('Edición confirmada en A');
  await save(page);
  await byStatus(page, 'saved');
  await title(other, 1).fill('Edición incompatible en B');
  await save(other);
  await byStatus(other, 'conflict');
  assert.equal(app.db.getProject(projectId).tasks[0].title, 'Edición confirmada en A');
  await other.getByRole('button', { name: 'Comparar con SQLite' }).click();
  await other.getByRole('region', { name: 'Comparación de versiones' }).waitFor();
  await other.getByRole('button', { name: 'Guardar como copia' }).click();
  await byStatus(other, 'saved');
  assert.ok(app.db.listProjects().some((project) => project.id !== projectId && project.tasks[1]?.title === 'Edición incompatible en B'));
  await other.close();
  results.passed.push('conflicto entre pestañas, comparación y copia sin sobrescritura');

  await openTable(page);
  await page.getByLabel('Proyecto activo').selectOption(projectId);
  await title(page).fill('Borrador por caída de red');
  const offline = (route) => route.request().method() === 'PUT' ? route.abort() : route.fallback();
  await page.route('**/api/projects/*', offline);
  await save(page);
  await byStatus(page, 'local');
  assert.equal(app.db.getProject(projectId).tasks[0].title, 'Edición confirmada en A');
  await page.unroute('**/api/projects/*', offline);
  await save(page);
  await byStatus(page, 'saved');
  results.passed.push('fallo de servidor, borrador y reintento sin falso éxito');

  const typed = createQuickGanttProject('EDT sintética', '2026-11-02', [
    { title: 'Resumen', durationDays: 1, sequential: false },
    { title: 'Hoja', durationDays: 2, sequential: false },
  ]);
  typed.tasks[1].parentId = typed.tasks[0].id;
  app.db.insertProject(typed);
  await openTable(page);
  await page.getByLabel('Proyecto activo').selectOption(typed.id);
  await title(page).fill('Hoja editada sin aplanar');
  await save(page);
  await byStatus(page, 'saved');
  assert.deepEqual(app.db.getProject(typed.id).tasks.map((task) => [task.id, task.parentId]),
    typed.tasks.map((task) => [task.id, task.parentId]));
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await status(page).isVisible());
  await page.screenshot({ path: path.join(output, 'tabla-movil.png') });
  await page.setViewportSize({ width: 1440, height: 900 });
  results.passed.push('EDT durable e indicador visible en móvil');

  await page.getByLabel('Proyecto activo').selectOption(projectId);
  await page.getByRole('button', { name: 'Ver Gantt →' }).click();
  await page.getByRole('toolbar', { name: 'Controles del cronograma' }).waitFor();
  await download(page, 'PDF', 'gantt.pdf');
  await page.goto(url + '/reports');
  await download(page, 'Excel (.xlsx)', 'proyecto.xlsx');
  await page.locator('input[accept=".json,.xlsx"]').setInputFiles(path.join(output, 'proyecto.xlsx'));
  // v1.3: importador común (A-07); en v1.2 el mensaje terminaba en 'importado en SQLite.'.
  await page.getByText('Libro importado como', { exact: false }).waitFor();
  assert.ok(app.db.listProjects().some((project) => project.id !== projectId &&
    project.tasks.length === 7 && project.startDate === '2026-11-02' && project.calendar.dayMode === 'calendar'));
  results.passed.push('PDF y XLSX de navegador, importación por worker');

  for (const n of [20, 100, 350, 1000]) {
    const p = createQuickGanttProject(`Carga sintética ${n}`, '2026-11-02',
      Array.from({ length: n }, (_, i) => ({ title: `Actividad ${i + 1} · emisión y revisión`, durationDays: 3, sequential: false })),
    );
    app.db.insertProject(p);
    await openTable(page);
    await page.getByLabel('Proyecto activo').selectOption(p.id);
    if (n > 100) {
      // Fase 1 virtualiza la Tabla. Se verifica la última fila en su posición lógica y se vuelve a la primera para editar.
      const viewport = page.locator('.activity-viewport.windowed');
      await viewport.evaluate((el) => { el.scrollTop = el.scrollHeight; });
      await page.locator(`[aria-rowindex="${n + 1}"]`).getByRole('textbox', { name: 'Nombre de tarea' }).waitFor();
      await viewport.evaluate((el) => { el.scrollTop = 0; });
      await page.locator('[aria-rowindex="2"]').getByRole('textbox', { name: 'Nombre de tarea' }).waitFor();
    } else await title(page, n - 1).waitFor();
    const edit = await page.evaluate(() => {
      const el = document.querySelector('[aria-label="Nombre de tarea"]');
      const start = performance.now();
      el.value += ' editada';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now() - start))));
    });
    const time = performance.now();
    await page.getByRole('button', { name: 'Ver Gantt →' }).click();
    await page.locator('.gantt-row').first().waitFor();
    results.sizes.push({ tasks: n, tableEditMs: Number(edit.toFixed(2)), ganttOpenMs: Number((performance.now() - time).toFixed(2)),
      ganttRows: await page.locator('.gantt-row').count() });
    if (n === 1000) await download(page, 'PDF', 'gantt-1000.pdf');
  }
  assert.deepEqual(results.exceptions, []);
} finally {
  await browser?.close();
  await new Promise((resolve) => app.server.close(resolve));
  app.db.close();
  fs.writeFileSync(path.join(output, 'e2e.json'), JSON.stringify(results, null, 2));
  console.log(JSON.stringify(results, null, 2));
}
