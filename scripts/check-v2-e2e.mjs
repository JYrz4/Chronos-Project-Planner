import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { strToU8, zipSync } from 'fflate';
import { chromium } from 'playwright-core';
import { createChronosApp } from '../dist-server/server/app.js';
import { createQuickGanttProject } from '../dist-server/engine/demoData.js';

const output = process.env.CHRONOS_E2E_OUTPUT;
const browserPath = process.env.CHRONOS_E2E_BROWSER;
assert.ok(output && browserPath && path.isAbsolute(output), 'Ejecute mediante with-v2-sandbox.ps1.');
const root = path.dirname(output);
const within = (value) => {
  if (!value || !path.isAbsolute(value)) return false;
  const rel = path.relative(root, value);
  return Boolean(rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
};
for (const key of ['CHRONOS_DATA_DIR', 'CHRONOS_DB_PATH', 'CHRONOS_BACKUP_DIR', 'CHRONOS_RUNTIME_FILE',
  'CHRONOS_E2E_PROFILES', 'CHRONOS_E2E_DOWNLOADS', 'TEMP', 'TMP', 'TMPDIR', 'npm_config_cache', 'NODE_COMPILE_CACHE']) {
  assert.ok(within(process.env[key]), `${key} fuera del sandbox`);
}
assert.ok(within(os.tmpdir()));
fs.mkdirSync(output, { recursive: true });

const manifest = (part, type) => strToU8(`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Override PartName="/${part}" ContentType="application/vnd.openxmlformats-officedocument.${type}"/></Types>`);
const cell = (text, ref) => `<c r="${ref}" t="inlineStr"><is><t>${text}</t></is></c>`;
const sheet = (rows) => strToU8('<worksheet><sheetData>' + rows.map(([index, values]) =>
  `<row r="${index}">${values.map((text, col) => cell(text, String.fromCharCode(65 + col) + index)).join('')}</row>`).join('') + '</sheetData></worksheet>');
const excel = zipSync({
  '[Content_Types].xml': manifest('xl/workbook.xml', 'spreadsheetml.sheet.main+xml'),
  'xl/workbook.xml': strToU8('<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Actividades" r:id="r1"/><sheet name="Equipo" r:id="r2"/></sheets></workbook>'),
  'xl/_rels/workbook.xml.rels': strToU8('<Relationships><Relationship Id="r1" Target="worksheets/plan.xml"/><Relationship Id="r2" Target="worksheets/equipo.xml"/></Relationships>'),
  'xl/worksheets/plan.xml': sheet([
    [2, ['Plan de montaje']], [4, ['Código', 'Tarea', 'Días previstos', 'Predecesoras', 'Responsable', 'Recurso asignado', 'Asignación']],
    [7, ['A', 'Montaje', '3', '', 'Equipo de planta', 'Banco de pruebas', '50%']],
    [8, ['Q', 'Inspección', '', 'A']],
  ]),
  'xl/worksheets/equipo.xml': sheet([[1, ['Recurso', 'Capacidad diaria', 'Coste horario']], [2, ['Banco de pruebas', '8', '']]]),
});
const p = (text, props = '') => `<w:p>${props}<w:r><w:t>${text}</w:t></w:r></w:p>`;
const wordRows = [['Código', 'Tarea', 'Duración', 'Predecesoras'], ['A', 'Montaje', '4 días', ''], ['W', 'Validación', '2 días', 'A']];
const word = zipSync({
  '[Content_Types].xml': manifest('word/document.xml', 'wordprocessingml.document.main+xml'),
  'word/document.xml': strToU8(`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
    ${p('Criterios de aceptación', '<w:pPr><w:pStyle w:val="Heading1"/></w:pPr>')}
    ${p('Registrar el resultado de la comprobación.', '<w:pPr><w:numPr/></w:pPr>')}
    ${p('El análisis durará dos días. Después se realizará el diseño durante tres días.')}
    <w:tbl>${wordRows.map((row) => '<w:tr>' + row.map((text) => '<w:tc>' + p(text) + '</w:tc>').join('') + '</w:tr>').join('')}</w:tbl>
    </w:body></w:document>`),
});

const initial = performance.now();
const main = createChronosApp({ dbPath: process.env.CHRONOS_DB_PATH, backupDir: process.env.CHRONOS_BACKUP_DIR });
let secondary;
let browser;
let page;
const results = { passed: [], exceptions: [], metrics: { scale: [] } };

async function listen(app) {
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  return `http://127.0.0.1:${app.server.address().port}`;
}

async function close(app) {
  if (!app) return;
  if (app.server.listening) await new Promise((resolve) => app.server.close(resolve));
  app.db.close();
}

async function newPage(origin, viewport = { width: 1360, height: 900 }) {
  const context = await browser.newContext({ viewport, acceptDownloads: true });
  await context.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(9_000);
  page.on('pageerror', (error) => results.exceptions.push(error.message));
  return page;
}

const screenshot = (page, name) => page.screenshot({ path: path.join(output, name), animations: 'disabled' });
const buffer = (name, bytes) => ({ name, mimeType: 'application/octet-stream', buffer: Buffer.from(bytes) });
const fileInput = (page) => page.getByLabel('Documentos de origen');
const button = (page, name) => page.getByRole('button', { name, exact: true });
const heading = (page, name) => page.getByRole('heading', { name, exact: true });
const selectBase = async (page, project) => {
  await page.getByRole('combobox', { name: /^Destino/ }).selectOption(project.id);
  await button(page, 'Revisar propuesta').click();
  await button(page, 'Validar propuesta').click();
  await heading(page, 'Confirmar importación').waitFor();
};

try {
  const url = await listen(main);
  results.metrics.serverReadyMs = Math.round(performance.now() - initial);
  const browserStart = performance.now();
  browser = await chromium.launch({ executablePath: browserPath, headless: true,
    downloadsPath: process.env.CHRONOS_E2E_DOWNLOADS,
    args: ['--disable-gpu', '--disable-background-networking', '--disable-sync', '--no-first-run', '--enable-automation',
      '--js-flags=--max-old-space-size=512'] });
  const browserSession = await browser.newBrowserCDPSession();
  const { arguments: args } = await browserSession.send('Browser.getBrowserCommandLine');
  const profile = args.find((entry) => entry.startsWith('--user-data-dir='))?.split('=').slice(1).join('=');
  assert.ok(within(profile) && args.includes('--disable-gpu') && args.includes('--js-flags=--max-old-space-size=512'),
    'Perfil Chrome, heap V8 y ejecución sin GPU verificados por CDP.');
  results.browser = browser.version();
  results.metrics.browserLaunchMs = Math.round(performance.now() - browserStart);
  page = await newPage(url);
  await page.goto(url);
  await heading(page, 'Tus proyectos').waitFor();
  results.metrics.readyFromServerStartMs = Math.round(performance.now() - initial);
  assert.equal(main.db.listProjects().length, 0);
  await screenshot(page, '01-inicio.png');
  await button(page, 'Nuevo proyecto').click();
  await heading(page, 'Tabla rápida de actividades').waitFor();
  await page.locator('#table-project-name').fill('Proyecto manual');
  await page.keyboard.press('Control+s');
  await page.locator('#save-status-indicator[data-state="saved"]').waitFor();
  const manual = main.db.listProjects()[0];
  assert.equal(manual.category, 'professional');
  const revision = manual.revision;
  await button(page, 'Profesional').click();
  await page.getByRole('link', { name: 'Recursos', exact: true }).waitFor();
  await button(page, 'Sencillo').click();
  assert.equal(main.db.getProject(manual.id).revision, revision);
  await page.goto(url);
  await button(page, 'Simular proyecto').click();
  await page.getByText('Simulación sin guardar todavía', { exact: true }).waitFor();
  await page.locator('#table-project-name').fill('Simulación sintética');
  await button(page, 'Guardar y generar Gantt / PERT').click();
  await page.locator('.simulation-marker').waitFor();
  assert.equal(main.db.listProjects().find((item) => item.category === 'simulation').name, 'Simulación sintética');
  results.passed.push('inicio vacío, creación profesional y simulación, nivel de interfaz sin escritura');

  await page.goto(url);
  await page.getByRole('link', { name: 'Importar documentos' }).click();
  const readingStart = performance.now();
  await fileInput(page).setInputFiles([buffer('Montaje.xlsx', excel), buffer('Requisitos.docx', word)]);
  await heading(page, 'Elegir hojas y asignar columnas').waitFor();
  results.metrics.readTwoDocumentsMs = Math.round(performance.now() - readingStart);
  await button(page, 'Cancelar importación').click();
  assert.equal(main.db.listProjects().length, 2);
  await fileInput(page).setInputFiles(buffer('dañado.docx', [0x50, 0x4b, 3, 4]));
  await heading(page, 'Datos por revisar (1)').waitFor();
  assert.match(await page.getByRole('alert').innerText(), /ZIP/);
  await fileInput(page).setInputFiles(buffer('grande.docx', new Uint8Array(8 * 1024 * 1024 + 1)));
  await heading(page, 'Datos por revisar (1)').waitFor();
  assert.match(await page.getByRole('alert').innerText(), /8 MiB/);
  results.passed.push('cancelación y límites de archivo sin cambios en SQLite');

  await fileInput(page).setInputFiles([buffer('Montaje.xlsx', excel), buffer('Requisitos.docx', word)]);
  const taskSheet = page.locator('details').filter({ has: page.locator('summary').getByText('Montaje.xlsx · Actividades', { exact: false }) });
  await taskSheet.locator('summary').click();
  assert.equal(await taskSheet.getByLabel('B · Tarea', { exact: true }).inputValue(), 'title');
  await taskSheet.getByLabel('C · Días previstos').selectOption('duration');
  await page.getByText('Requisitos.docx · 3 fragmentos', { exact: false }).click();
  await page.getByRole('checkbox', { name: /Registrar el resultado/ }).check();
  await page.getByLabel('Nombre del proyecto').fill('Montaje de un banco de pruebas');
  await page.getByLabel('Fecha de inicio', { exact: true }).fill('2026-11-02');
  await heading(page, 'Elegir hojas y asignar columnas').scrollIntoViewIfNeeded();
  await screenshot(page, '02-asignacion.png');
  await button(page, 'Revisar propuesta').click();
  await button(page, 'Validar propuesta').click();
  assert.match(await page.getByRole('alert').innerText(), /revise el campo «Duración»/);
  assert.match(await page.getByRole('alert').innerText(), /duración debe ser un entero/);
  const conflict = page.locator('details').filter({ has: page.locator('summary').getByText('A · Montaje', { exact: false }) });
  await conflict.locator('summary').click();
  await conflict.getByText('Montaje.xlsx · Actividades, C7', { exact: false }).waitFor();
  await screenshot(page, '03-contradiccion.png');
  await button(page, 'Usar 3').click();
  const incomplete = page.locator('details').filter({ has: page.locator('summary').getByText('Q · Inspección', { exact: false }) });
  await incomplete.locator('summary').click();
  await incomplete.getByLabel('Duración', { exact: true }).fill('1');
  await button(page, 'Validar propuesta').click();
  await heading(page, 'Confirmar importación').waitFor();
  assert.equal(main.db.listProjects().length, 2);
  const saveStart = performance.now();
  await button(page, 'Guardar y abrir cronograma').click();
  await page.getByRole('toolbar', { name: 'Controles del cronograma' }).waitFor();
  results.metrics.commitAndOpenGanttMs = Math.round(performance.now() - saveStart);
  const imported = main.db.listProjects().find((item) => item.name === 'Montaje de un banco de pruebas');
  assert.equal(imported.tasks.length, 5);
  assert.equal(imported.dependencies.length, 3);
  assert.equal(imported.assignments[0].allocationPct, 50);
  assert.equal(imported.resources[0].userHourlyCost, null);
  assert.match(imported.description, /Registrar el resultado/);
  for (const task of imported.tasks) await page.locator('.gantt-row').getByText(task.code, { exact: false }).first().waitFor();
  await screenshot(page, '04-cronograma.png');
  results.passed.push('XLSX convencional, Word con tabla y texto, combinación, valores ausentes y contradictorios, Gantt desde SQLite');

  const append = buffer('ampliacion.csv', strToU8('Código;Tarea;Duración;Predecesoras\nZ;Entrega final;1;W'));
  await page.goto(url + '/importar');
  await fileInput(page).setInputFiles(append);
  await selectBase(page, imported);
  assert.equal(main.db.getProject(imported.id).tasks.length, 5);
  const second = await newPage(url);
  await second.goto(url + '/table');
  await second.getByLabel('Proyecto activo').selectOption(imported.id);
  await second.locator('#table-project-name').fill('Montaje revisado en otra pestaña');
  await second.keyboard.press('Control+s');
  await second.locator('#save-status-indicator[data-state="saved"]').waitFor();
  assert.equal(main.db.getProject(imported.id).name, 'Montaje revisado en otra pestaña');
  await button(page, 'Guardar y abrir cronograma').click();
  await button(page, 'Revisar con última revisión').waitFor();
  assert.equal(main.db.getProject(imported.id).tasks.length, 5);
  await second.context().close();
  await button(page, 'Revisar con última revisión').click();
  await button(page, 'Validar propuesta').click();
  await button(page, 'Guardar y abrir cronograma').click();
  await page.getByRole('toolbar', { name: 'Controles del cronograma' }).waitFor();
  assert.equal(main.db.getProject(imported.id).tasks.length, 6);
  assert.equal(main.db.getProject(imported.id).name, 'Montaje revisado en otra pestaña');
  results.passed.push('incorporación atómica a proyecto existente y conflicto de revisión entre pestañas');

  await page.getByLabel('Proyecto activo').selectOption(imported.id);
  await page.goto(url + '/reports');
  const [download] = await Promise.all([page.waitForEvent('download'), button(page, 'JSON proyecto').click()]);
  const portablePath = path.join(output, 'portatil-sintetico.json');
  await download.saveAs(portablePath);
  secondary = createChronosApp({ dbPath: path.join(output, 'secondary', 'secondary.sqlite'), backupDir: path.join(output, 'secondary', 'backups') });
  const secondaryUrl = await listen(secondary);
  const otherProfile = await newPage(secondaryUrl, { width: 390, height: 844 });
  await otherProfile.goto(secondaryUrl + '/importar');
  await fileInput(otherProfile).setInputFiles(portablePath);
  await button(otherProfile, 'Confirmar apertura').click();
  await otherProfile.getByRole('toolbar', { name: 'Controles del cronograma' }).waitFor();
  assert.deepEqual(secondary.db.listProjects()[0].tasks, main.db.getProject(imported.id).tasks);
  await button(otherProfile, 'Herramientas').focus();
  await otherProfile.keyboard.press('Enter');
  await otherProfile.getByRole('navigation', { name: 'Herramientas y preferencias' }).getByLabel('Nivel de interfaz').waitFor();
  await screenshot(otherProfile, '05-navegacion-movil.png');
  await otherProfile.context().close();
  results.passed.push('proyecto portátil a otro perfil SQLite y navegación móvil por teclado');

  const session = await page.context().newCDPSession(page);
  await session.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  for (const count of [1_000, 5_000]) {
    const project = createQuickGanttProject(`Carga sintética ${count}`, '2026-11-02',
      Array.from({ length: count }, (_, index) => ({ title: `Actividad ${index + 1}`, durationDays: 2 })));
    main.db.insertProject(project);
    await page.goto(url + '/table');
    const start = performance.now();
    await page.getByLabel('Proyecto activo').selectOption(project.id);
    const viewport = page.locator('.activity-viewport.windowed');
    await viewport.locator('[aria-rowindex="2"]').waitFor();
    const openMs = Math.round(performance.now() - start);
    const mounted = await viewport.locator('tbody tr[aria-rowindex]').count();
    assert.ok(mounted <= 46);
    await viewport.evaluate((el) => { el.scrollTop = el.scrollHeight; });
    await viewport.locator(`[aria-rowindex="${count + 1}"]`).waitFor();
    assert.ok(await viewport.locator('tbody tr[aria-rowindex]').count() <= 46);
    await viewport.evaluate((el) => { el.scrollTop = 0; });
    const edit = await viewport.locator('[aria-rowindex="2"]').getByRole('textbox', { name: 'Nombre de tarea' }).evaluate((input) => {
      const start = performance.now();
      input.value += ' revisada';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      const handlerMs = performance.now() - start;
      return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve({
        handlerMs: +handlerMs.toFixed(2), twoFramesMs: +(performance.now() - start).toFixed(2),
      }))));
    });
    const save = performance.now();
    await page.locator('#save-status-indicator[data-state="saved"]').waitFor({ timeout: 25_000 });
    assert.match(main.db.getProject(project.id).tasks[0].title, /revisada/);
    assert.equal(main.db.getProject(project.id).revision, 2, 'Una edición de tabla debe producir una sola revisión.');
    results.metrics.scale.push({ count, openMs, mounted, edit, autoSaveMs: Math.round(performance.now() - save) });
    if (count === 1_000) {
      await viewport.scrollIntoViewIfNeeded();
      await screenshot(page, '06-tabla-1000.png');
    }
  }
  const cpu = await browserSession.send('SystemInfo.getProcessInfo');
  const cpuNode = process.cpuUsage();
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  const later = await browserSession.send('SystemInfo.getProcessInfo');
  const nodeIdle = process.cpuUsage(cpuNode);
  const cpuMap = new Map(cpu.processInfo.map((entry) => [entry.id, entry.cpuTime]));
  results.metrics.idleCpuMsOver2s = Math.round(later.processInfo.reduce((sum, entry) =>
    sum + Math.max(0, entry.cpuTime - (cpuMap.get(entry.id) ?? entry.cpuTime)), 0) * 1_000 + (nodeIdle.user + nodeIdle.system) / 1_000);
  results.metrics.nodeRssMiB = Math.round(process.memoryUsage.rss() / 1024 ** 2);
  const project5000 = main.db.listProjects().find((item) => item.name === 'Carga sintética 5000');
  assert.equal(project5000.revision, 2, 'La revisión debe mantenerse estable después del guardado de 5.000 tareas.');
  if (process.platform === 'win32') {
    const ids = later.processInfo.map(({ id }) => id).filter(Number.isSafeInteger);
    const bytes = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `(Get-Process -Id ${ids.join(',')} -ErrorAction SilentlyContinue | Measure-Object WorkingSet64 -Sum).Sum`],
    { encoding: 'utf8', windowsHide: true });
    results.metrics.browserWorkingSetMiB = Math.round(Number(bytes.trim()) / 1024 ** 2);
  }
  results.passed.push('edición de 1.000 y 5.000 tareas, última fila alcanzable, 46 filas montadas y CPU del renderizador a 4×');
  assert.deepEqual(results.exceptions, []);
} catch (error) {
  if (page) {
    results.failureView = (await page.locator('main').innerText().catch(() => '')).slice(0, 3_000);
    await page.screenshot({ path: path.join(output, 'diagnostico.png') }).catch(() => {});
  }
  throw error;
} finally {
  await browser?.close();
  await close(secondary);
  await close(main);
  fs.writeFileSync(path.join(output, 'e2e-v2.json'), JSON.stringify(results, null, 2));
  console.log(JSON.stringify(results, null, 2));
}
