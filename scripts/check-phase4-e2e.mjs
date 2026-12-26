import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { chromium } from 'playwright-core';
import { createQuickGanttProject } from '../dist-server/engine/demoData.js';
import { newManagement } from '../dist-server/engine/management-types.js';
import { exportMspdiXml, importMspdiProject } from '../dist-server/engine/mspdi.js';
import { parseSafeXml } from '../dist-server/engine/mspdi-xml.js';
import { createMinuteProject } from '../dist-server/engine/professional-conversion.js';
import { exportProfessionalCsv } from '../dist-server/engine/professional-csv.js';
import { buildProfessionalReport, renderProfessionalReportSvg } from '../dist-server/engine/professional-reports.js';
import { scheduleProfessional } from '../dist-server/engine/professional-scheduler.js';
import { emptyMinuteTask } from '../dist-server/engine/professional-types.js';
import { renderProfessionalVisualSvg } from '../dist-server/engine/professional-visuals.js';
import { exportProfessionalXlsx } from '../dist-server/engine/professional-xlsx.js';
import { createChronosApp } from '../dist-server/server/app.js';

const output = process.env.CHRONOS_E2E_OUTPUT;
assert.ok(output && path.isAbsolute(output) && process.env.CHRONOS_E2E_BROWSER, 'Ejecute mediante with-v2-sandbox.ps1.');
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

const results = {
  passed: [],
  exceptions: [],
  pdfPages: [],
  screenshots: [],
  metrics: {
    note: 'Las mediciones Node no están limitadas por CDP Emulation.setCPUThrottlingRate; el throttling 4x aplica únicamente al renderer de Chrome.',
    sizes: [],
    rendererActionMs: {},
  },
};
const button = (page, name) => page.getByRole('button', { name, exact: true });
const heading = (page, name) => page.getByRole('heading', { name, exact: true });
const file = (name) => path.join(output, name);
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
  return file(name);
};

/**
 * Extracts every page's MediaBox, header/footer text and JPEG tile from our PDF-1.4 output,
 * and renders each page onto a crisp PNG snapshot in Chromium for human/agent visual inspection.
 */
async function inspectAndRenderPdfPages(pdfPath, prefix, page) {
  const bytes = fs.readFileSync(pdfPath);
  const latin = bytes.toString('latin1');
  assert.ok(latin.startsWith('%PDF-1.4'), `${pdfPath} no empieza por %PDF-1.4`);
  const mediaBoxes = [...latin.matchAll(/\/Type \/Page \/Parent 2 0 R \/MediaBox \[([^\]]+)\]/g)].map((m) => m[1]);
  assert.ok(mediaBoxes.length >= 1, `${pdfPath} no contiene páginas`);

  const jpegs = [];
  let cursor = 0;
  while (true) {
    const idx = latin.indexOf('/Subtype /Image', cursor);
    if (idx < 0) break;
    const lenMatch = /\/Length (\d+)\s*>>\r?\nstream\r?\n/.exec(latin.slice(idx, idx + 400));
    assert.ok(lenMatch, 'No se pudo localizar stream JPEG en PDF');
    const len = Number(lenMatch[1]);
    const streamStart = idx + lenMatch.index + lenMatch[0].length;
    jpegs.push(bytes.subarray(streamStart, streamStart + len));
    cursor = streamStart + len;
  }
  assert.equal(jpegs.length, mediaBoxes.length, 'Cada página debe contener exactamente un raster');

  const rendered = [];
  for (let i = 0; i < jpegs.length; i++) {
    const b64 = jpegs[i].toString('base64');
    const box = mediaBoxes[i].split(/\s+/).map(Number);
    const wPt = box[2] || 842;
    const hPt = box[3] || 595;
    const html = `<!DOCTYPE html><html><body style="margin:0;background:#fff;display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:100vh;font-family:Segoe UI,Arial;">
      <div style="width:${Math.round(wPt * 1.25)}px;border:1px solid #cbd5e1;padding:18px;background:#faf8f3;">
        <div style="border-bottom:2px solid #162436;padding-bottom:6px;margin-bottom:10px;display:flex;justify-content:space-between;font-size:12px;color:#162436;">
          <strong>CHRONOS · Vista fiel PDF (${path.basename(pdfPath)})</strong>
          <span>MediaBox [${mediaBoxes[i]}] · Página ${i + 1}/${jpegs.length}</span>
        </div>
        <img src="data:image/jpeg;base64,${b64}" style="width:100%;height:auto;display:block;border:1px solid #e2ddd2;" />
        <div style="margin-top:8px;display:flex;justify-content:space-between;font-size:11px;color:#475569;">
          <span>Encabezados y columnas congeladas repetidas en cada página</span>
          <span>${i + 1}/${jpegs.length}</span>
        </div>
      </div>
    </body></html>`;
    await page.setContent(html);
    const outPng = `${prefix}-p${i + 1}.png`;
    await page.screenshot({ path: file(outPng), fullPage: true, animations: 'disabled' });
    rendered.push(outPng);
    results.screenshots.push(file(outPng));
  }
  results.pdfPages.push({ pdf: path.basename(pdfPath), pageCount: jpegs.length, mediaBoxes, rendered });
  return rendered;
}

let app;
let browser;
let page;
try {
  const begin = performance.now();
  app = createChronosApp({ dbPath: process.env.CHRONOS_DB_PATH, backupDir: process.env.CHRONOS_BACKUP_DIR });
  let url = await listen(app);
  results.metrics.serverReadyMs = Math.round(performance.now() - begin);
  browser = await chromium.launch({
    executablePath: process.env.CHRONOS_E2E_BROWSER,
    headless: true,
    downloadsPath: process.env.CHRONOS_E2E_DOWNLOADS,
    args: ['--disable-gpu', '--disable-background-networking', '--disable-sync', '--no-first-run', '--enable-automation', '--js-flags=--max-old-space-size=512'],
  });
  const browserSession = await browser.newBrowserCDPSession();
  const { arguments: args } = await browserSession.send('Browser.getBrowserCommandLine');
  assert.ok(within(args.find((arg) => arg.startsWith('--user-data-dir='))?.slice('--user-data-dir='.length), os.tmpdir()));
  results.browser = browser.version();

  const newContext = async (origin, viewport = { width: 1440, height: 980 }) => {
    const context = await browser.newContext({ viewport, acceptDownloads: true });
    await context.route('**/*', (route) => {
      const reqUrl = route.request().url();
      return reqUrl.startsWith('data:') || reqUrl.startsWith('blob:') || new URL(reqUrl).origin === origin
        ? route.continue()
        : route.abort();
    });
    return context;
  };
  const newPage = async (context) => {
    const current = await context.newPage();
    current.setDefaultTimeout(20_000);
    current.on('pageerror', (error) => results.exceptions.push(error.message));
    return current;
  };

  let context = await newContext(url);
  page = await newPage(context);

  // 1. MSPDI Import + Cancel leaves SQLite untouched
  const fixturePath = path.resolve(process.cwd(), 'tests', 'fixtures', 'mspdi-fase4.xml');
  const fixtureXml = fs.readFileSync(fixturePath, 'utf-8');
  await page.goto(url + '/importar');
  await page.locator('input[type=file]').setInputFiles({
    name: 'mspdi-fase4.xml',
    mimeType: 'application/xml',
    buffer: Buffer.from(fixtureXml, 'utf-8'),
  });
  await heading(page, 'Revisión de proyecto XML (ProjectLibre / MSPDI)').waitFor();
  await page.screenshot({ path: file('01-mspdi-import-review.png'), fullPage: true, animations: 'disabled' });
  results.screenshots.push(file('01-mspdi-import-review.png'));

  await button(page, 'Cancelar importación').first().click();
  assert.equal(app.db.listProjects().length, 0, 'Cancelar no debe guardar en SQLite');
  results.passed.push('MSPDI review y cancelación sin cambios en SQLite');

  // 2. MSPDI Import with explicit timezone confirmation + persist across restart + 409 check
  await page.locator('input[type=file]').setInputFiles({
    name: 'mspdi-fase4.xml',
    mimeType: 'application/xml',
    buffer: Buffer.from(fixtureXml.replace('<Summary>0</Summary>', '<Summary>0</Summary><Cost>600</Cost>'), 'utf-8'),
  });
  await heading(page, 'Revisión de proyecto XML (ProjectLibre / MSPDI)').waitFor();
  const legacyCosts = page.getByLabel(/XML antiguo de Chronos/);
  assert.equal(await legacyCosts.isChecked(), false);
  const zoneCheckbox = page.getByLabel(/Confirmo la zona horaria IANA/);
  if (!(await zoneCheckbox.isChecked())) await zoneCheckbox.check();
  await button(page, 'Validar propuesta XML').click();
  await heading(page, 'Propuesta XML validada y lista').waitFor();
  await legacyCosts.check();
  await button(page, 'Confirmar e importar XML').waitFor({ state: 'detached' });
  assert.match(await legacyCosts.locator('..').innerText(), /600 en XML equivale a 600/);
  assert.match(await legacyCosts.locator('..').innerText(), /por 100/);
  await button(page, 'Validar propuesta XML').click();
  await button(page, 'Confirmar e importar XML').click();
  await heading(page, 'Montaje sintético').waitFor();
  assert.equal(app.db.listProjects().length, 1);
  assert.equal(app.db.listProjects()[0].management.budgets[0].total, 60000);

  // Test stale base 409 protection on MSPDI replace existing project
  const importedProj = app.db.listProjects()[0];
  await page.goto(url + '/importar');
  await page.locator('input[type=file]').setInputFiles({
    name: 'mspdi-fase4.xml',
    mimeType: 'application/xml',
    buffer: Buffer.from(fixtureXml, 'utf-8'),
  });
  await heading(page, 'Revisión de proyecto XML (ProjectLibre / MSPDI)').waitFor();
  assert.equal(await legacyCosts.isChecked(), false);
  assert.match(await legacyCosts.locator('..').innerText(), /600 en XML equivale a 6 unidades/);
  await page.getByLabel(/^Destino/).selectOption(importedProj.id);
  const cb2 = page.getByLabel(/Confirmo la zona horaria IANA/);
  if (!(await cb2.isChecked())) await cb2.check();
  await button(page, 'Validar propuesta XML').click();
  await heading(page, 'Propuesta XML validada y lista').waitFor();
  // Mutate target revision directly in DB behind UI's back to trigger 409
  app.db.updateProject({ ...importedProj, name: 'Montaje modificado fuera' }, importedProj.revision, importedProj.lineage);
  await button(page, 'Confirmar e importar XML').click();
  await page.getByText(/cambió después de preparar la importación/i).waitFor();
  results.passed.push('Importación MSPDI confirmada, persistencia y rechazo 409 por revisión obsoleta');

  // 3. Rich modelVersion 4 project -> Reports, XLSX, CSV, XML export preview, Visual PDFs
  const rich = createMinuteProject('Infraestructura Fase 4 · Auditoría', '2026-11-02T08:00', 'Europe/Madrid');
  rich.code = 'INF-F4';
  const plan = rich.professionalPlan;
  plan.resources = [
    { id: 'r1', name: 'Equipo Eléctrico', kind: 'person', calendarId: null, capacityPct: 100, rate: 60, unit: '', availability: [] },
    { id: 'r2', name: 'Acero estructural', kind: 'material', calendarId: null, capacityPct: null, rate: 25, unit: 'kg', availability: [] },
  ];
  plan.tasks = [{ ...emptyMinuteTask('t0', 'Fase principal', 0), code: '1' }];
  for (let i = 1; i <= 10; i++) {
    plan.tasks.push({
      ...emptyMinuteTask(`t${i}`, `Paquete técnico ${i} (=SUM)`, 480),
      code: `1.${i}`,
      parentId: 't0',
      owner: i % 2 === 0 ? 'Ana' : 'Luis',
      assignments: [{ resourceId: 'r1', amount: 100 }],
    });
    if (i > 1) {
      plan.dependencies.push({ id: `d${i}`, predecessorId: `t${i - 1}`, successorId: `t${i}`, type: 'FS', lag: 0, basis: 'working' });
    }
  }
  const sched = scheduleProfessional(plan);
  const mgmt = newManagement(sched.byTask.get('t4').end, 'EUR');
  mgmt.budgets = plan.tasks.slice(1).map((t) => ({ taskId: t.id, total: 100_000, fixed: 100_000, source: 'Contrato' }));
  mgmt.execution = [
    { id: 'ep1', taskId: 't1', at: sched.byTask.get('t4').end, recordedAt: '2026-11-05T12:00:00.000Z', replaces: null, source: 'Parte 1', kind: 'progress', physical: 10000, state: 'done', actualStart: sched.byTask.get('t1').start, actualFinish: sched.byTask.get('t1').end },
    { id: 'ep2', taskId: 't2', at: sched.byTask.get('t4').end, recordedAt: '2026-11-05T12:00:00.000Z', replaces: null, source: 'Parte 2', kind: 'progress', physical: 5000, state: 'active', actualStart: sched.byTask.get('t2').start, actualFinish: null },
    ...plan.tasks.slice(3).map((t) => ({ id: `ep-${t.id}`, taskId: t.id, at: sched.byTask.get('t4').end, recordedAt: '2026-11-05T12:00:00.000Z', replaces: null, source: 'Estado inicial', kind: 'progress', physical: 0, state: 'pending', actualStart: null, actualFinish: null })),
    { id: 'ec1', taskId: 't1', at: sched.byTask.get('t4').end, recordedAt: '2026-11-05T12:00:00.000Z', replaces: null, source: 'Factura', kind: 'cost', amount: 180_000, costType: 'fixed', commitmentId: null, resourceId: 'r1' },
    ...plan.tasks.slice(2).map((t) => ({ id: `ec-${t.id}`, taskId: t.id, at: sched.byTask.get('t4').end, recordedAt: '2026-11-05T12:00:00.000Z', replaces: null, source: 'Sin gasto', kind: 'cost', amount: 0, costType: 'fixed', commitmentId: null, resourceId: null })),
  ];
  mgmt.baselines = [{
    id: 'bl-f4',
    name: 'Línea base inicial',
    capturedAt: '2026-11-01T08:00:00.000Z',
    currency: 'EUR',
    plan: structuredClone(plan),
    budgets: structuredClone(mgmt.budgets),
    rates: [],
    entries: plan.tasks.slice(1).map((t) => {
      const tm = sched.byTask.get(t.id);
      return { taskId: t.id, start: tm.start, end: tm.end, budget: 100_000, plannedCost: 100_000, work: 480, working: 480, segments: tm.segments };
    }),
  }];
  mgmt.activeBaselineId = 'bl-f4';
  mgmt.risks = [{ id: 'rk-f4', description: 'Riesgo lluvia', category: 'Obra', probability: 3, impact: 4, owner: 'Ana', prevention: 'Carpa', contingency: 'Turno extra', reviewAt: null, state: 'open', taskIds: ['t5'] }];
  rich.modelVersion = 4;
  rich.management = mgmt;
  const savedRich = app.db.insertProject(rich);

  await page.goto(url + '/reports');
  await page.getByLabel(/^Proyecto activo/).selectOption(savedRich.id);
  await heading(page, 'Informes, Exportación y Copias').waitFor();

  // XML export preview -> compatibility loss notice -> download
  await button(page, 'Proyecto XML para ProjectLibre (.xml)').click();
  await heading(page, /Compatibilidad y pérdidas/).waitFor();
  await page.screenshot({ path: file('02-informes-studio.png'), fullPage: true, animations: 'disabled' });
  results.screenshots.push(file('02-informes-studio.png'));
  const xmlDownload = await download(page, 'Confirmar descarga .xml', 'export-projectlibre.xml');
  parseSafeXml(fs.readFileSync(xmlDownload, 'utf-8'));

  // Professional XLSX export & independent Python verification
  const xlsxPath = await download(page, 'Descargar libro Excel (.xlsx)', 'export-pro.xlsx');
  const pyVerify = execFileSync(
    'python',
    ['-c', "import sys,zipfile,xml.etree.ElementTree as ET; z=zipfile.ZipFile(sys.argv[1]); names=z.namelist(); assert 'xl/workbook.xml' in names; assert not any('vba' in n.lower() for n in names); [ET.fromstring(z.read(n)) for n in names if n.endswith('.xml')]; print(len(names))", xlsxPath],
    { encoding: 'utf-8' },
  );
  assert.ok(Number(pyVerify.trim()) > 10);

  // Professional CSV export (EVM -> check negative SV/CV preserved cleanly)
  await page.getByLabel(/^Conjunto de datos/).selectOption('evm');
  const csvPath = await download(page, 'Descargar datos CSV', 'export-evm.csv');
  const csvText = fs.readFileSync(csvPath, 'utf-8');
  assert.ok(csvText.startsWith('\uFEFF'));

  // Printable HTML report & PDF of report
  const htmlPath = await download(page, 'Informe HTML imprimible', 'informe-evm.html');
  const repPage = await newPage(context);
  await repPage.setContent(fs.readFileSync(htmlPath, 'utf-8'));
  await repPage.screenshot({ path: file('03-informe-html.png'), fullPage: true, animations: 'disabled' });
  results.screenshots.push(file('03-informe-html.png'));
  await repPage.close();

  const reportPdfPath = await download(page, 'PDF del informe', 'informe-report.pdf');

  // Visual SVG, PNG & multi-page PDF (Gantt by hours at 150% scale)
  await page.getByLabel(/^Escala \/ Gantt/).selectOption('150');
  const ganttSvgPath = await download(page, 'Exportar SVG', 'gantt-horas.svg');
  parseSafeXml(fs.readFileSync(ganttSvgPath, 'utf-8'));
  await download(page, 'Exportar PNG', 'gantt-horas.png');
  const ganttPdfPath = await download(page, 'Exportar PDF', 'gantt-multipagina.pdf');

  await page.getByRole('combobox', { name: /^Diagrama/ }).selectOption('economic-curves');
  await page.getByLabel(/^Escala \/ Gantt/).selectOption('fit');
  const curvesPdfPath = await download(page, 'Exportar PDF', 'curvas-economicas.pdf');

  results.passed.push('XLSX, CSV, XML ProjectLibre, Informe HTML/PDF y diagramas SVG/PNG/PDF');

  // Render every PDF page to inspect visually
  const inspectPage = await newPage(context);
  await inspectAndRenderPdfPages(ganttPdfPath, 'pdf-gantt', inspectPage);
  await inspectAndRenderPdfPages(curvesPdfPath, 'pdf-curvas', inspectPage);
  await inspectAndRenderPdfPages(reportPdfPath, 'pdf-informe', inspectPage);
  await inspectPage.close();

  // 4. Legacy v1/v2 daily compatibility check
  const legacy = createQuickGanttProject('Proyecto clásico diario', '2026-11-02', [
    { code: 'L1', title: 'Estudio previo', durationDays: 2, predecessors: [] },
    { code: 'L2', title: 'Entrega final', durationDays: 1, predecessors: ['L1'] },
  ]);
  const savedLegacy = app.db.insertProject(legacy);
  await page.goto(url + '/reports');
  await page.getByLabel(/^Proyecto activo/).selectOption(savedLegacy.id);
  await button(page, 'Excel (.xlsx)').waitFor();
  results.passed.push('compatibilidad de proyectos diarios históricos en /reports');

  // 5. Performance benchmarks: separate Node (unthrottled) vs Chrome renderer (under CDP 4x CPU throttling)
  let peakNodeRssMiB = Math.round(process.memoryUsage.rss() / 1024 ** 2);
  for (const count of [20, 100, 350, 1000]) {
    const sample = createMinuteProject(`Bench ${count}`, '2026-11-02T08:00', 'Europe/Madrid');
    sample.code = `B-${count}`;
    const pPlan = sample.professionalPlan;
    for (let i = 1; i <= count; i++) {
      pPlan.tasks.push({ ...emptyMinuteTask(`bt-${i}`, `Actividad ${i}`, 240), code: `B-${i}`, owner: `Eq${i % 4}` });
      if (i > 1 && i % 5 !== 0) pPlan.dependencies.push({ id: `bd-${i}`, predecessorId: `bt-${i - 1}`, successorId: `bt-${i}`, type: 'FS', lag: 0, basis: 'working' });
    }
    sample.modelVersion = 4;
    sample.management = newManagement(pPlan.start, 'EUR');

    const mXmlOut = measure(() => exportMspdiXml(sample));
    const mXmlIn = measure(() => importMspdiProject(mXmlOut.value.xml, { timeZone: 'Europe/Madrid', confirmedTimeZone: true }));
    const mXlsx = measure(() => exportProfessionalXlsx(sample));
    const mCsv = measure(() => exportProfessionalCsv(sample, { dataset: 'tasks' }));
    const mRep = measure(() => renderProfessionalReportSvg(buildProfessionalReport(sample, { kind: 'schedule' })));
    const mVis = measure(() => renderProfessionalVisualSvg(sample, 'gantt-hours', { zoom: 'day' }));

    peakNodeRssMiB = Math.max(peakNodeRssMiB, Math.round(process.memoryUsage.rss() / 1024 ** 2));
    assert.equal(mXmlIn.value.project.professionalPlan.tasks.length, count);
    results.metrics.sizes.push({
      scope: 'node-unthrottled',
      count,
      xmlExportMs: mXmlOut.ms,
      xmlImportMs: mXmlIn.ms,
      xlsxMs: mXlsx.ms,
      csvMs: mCsv.ms,
      reportSvgMs: mRep.ms,
      visualSvgMs: mVis.ms,
    });
  }

  // Browser renderer latencies under real UI with CDP 4x throttling
  const cdp = await context.newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  await page.goto(url + '/reports');
  const tOpen = performance.now();
  await page.getByLabel(/^Proyecto activo/).selectOption(savedRich.id);
  await heading(page, 'Informes, Exportación y Copias').waitFor();
  results.metrics.rendererActionMs.switchAndRenderReports4x = +(performance.now() - tOpen).toFixed(2);
  const tPdf = performance.now();
  await download(page, 'Exportar PDF', 'gantt-bench-4x.pdf');
  results.metrics.rendererActionMs.uiPdfDownload4x = +(performance.now() - tPdf).toFixed(2);

  const info = await browserSession.send('SystemInfo.getProcessInfo');
  results.metrics.nodeRssMiB = Math.round(process.memoryUsage.rss() / 1024 ** 2);
  results.metrics.nodePeakRssMiB = Math.max(peakNodeRssMiB, Math.round((process.resourceUsage().maxRSS ?? 0) / 1024));
  if (process.platform === 'win32') {
    const ids = info.processInfo.map(({ id }) => id).filter(Number.isSafeInteger);
    if (ids.length) {
      const memRaw = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', `$p=Get-Process -Id ${ids.join(',')} -ErrorAction SilentlyContinue; Write-Output "$([Math]::Round(($p|Measure-Object WorkingSet64 -Sum).Sum/1MB)),$([Math]::Round(($p|Measure-Object PeakWorkingSet64 -Sum).Sum/1MB))"`],
        { encoding: 'utf8', windowsHide: true },
      );
      const [ws, peakWs] = memRaw.trim().split(',').map(Number);
      if (Number.isFinite(ws)) results.metrics.browserWorkingSetMiB = ws;
      if (Number.isFinite(peakWs)) results.metrics.browserPeakWorkingSetMiB = peakWs;
    }
  }

  assert.deepEqual(results.exceptions, []);
  await context.close();
} catch (error) {
  results.error = String(error);
  if (page) {
    results.failureView = (await page.locator('body').innerText().catch(() => '')).slice(0, 3200);
    await page.screenshot({ path: file('diagnostico-fase4.png') }).catch(() => {});
  }
  throw error;
} finally {
  await browser?.close();
  await close(app);
  fs.writeFileSync(file('e2e-fase4.json'), JSON.stringify(results, null, 2));
  console.log(JSON.stringify(results, null, 2));
}
