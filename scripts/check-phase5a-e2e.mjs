import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { chromium } from 'playwright-core';
import { createQuickGanttProject } from '../dist-server/engine/demoData.js';
import { exportProjectJson } from '../dist-server/engine/exporters.js';
import { projectEconomics } from '../dist-server/engine/management-economics.js';
import { newManagement } from '../dist-server/engine/management-types.js';
import { exportMspdiXml, importMspdiProject } from '../dist-server/engine/mspdi.js';
import { parseSafeXml } from '../dist-server/engine/mspdi-xml.js';
import { ProjectClock } from '../dist-server/engine/professional-calendar.js';
import { createMinuteProject } from '../dist-server/engine/professional-conversion.js';
import { exportProfessionalCsv } from '../dist-server/engine/professional-csv.js';
import { buildProfessionalReport, renderProfessionalReportSvg } from '../dist-server/engine/professional-reports.js';
import { scheduleProfessional } from '../dist-server/engine/professional-scheduler.js';
import { emptyMinuteTask } from '../dist-server/engine/professional-types.js';
import { renderProfessionalVisualSvg } from '../dist-server/engine/professional-visuals.js';
import { exportProfessionalXlsx } from '../dist-server/engine/professional-xlsx.js';
import { scheduleProject } from '../dist-server/engine/scheduler.js';
import { createChronosApp } from '../dist-server/server/app.js';
import { buildWindowsDist } from './build-dist-windows.mjs';
import { stopChronosInstance } from './stop-chronos.mjs';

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
  screenshots: [],
  pdfPages: [],
  viewports: [],
  benchmarks: {
    note: 'Tiempos de motor Node (sin throttling CDP) separados estrictamente de acciones en navegador Chromium y E2E real.',
    nodeSizes: [],
    browserActions: {},
    preparedLauncher: {},
  },
};

const file = (name) => path.join(output, name);
const button = (page, name) => page.getByRole('button', { name, exact: true });
const measure = (fn) => {
  const t0 = performance.now();
  const value = fn();
  return { value, ms: +(performance.now() - t0).toFixed(2) };
};
const download = async (page, label, name) => {
  const [dl] = await Promise.all([page.waitForEvent('download'), button(page, label).click()]);
  await dl.saveAs(file(name));
  return file(name);
};

async function listen(app) {
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  return `http://127.0.0.1:${app.server.address().port}`;
}
async function closeApp(app) {
  if (!app) return;
  if (app.server.listening) await new Promise((r) => app.server.close(r));
  app.backups.stop();
  app.db.close();
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      s.close(() => resolve(port));
    });
  });
}

function makeScaledDaily(count) {
  const rows = [];
  for (let i = 1; i <= count; i++) {
    rows.push({ title: `Actividad diaria ${i}`, durationDays: (i % 5) + 1, sequential: i % 5 !== 0 });
  }
  return createQuickGanttProject(`Bench Diario ${count}`, '2026-11-02', rows);
}

function makeScaledProMgmt(count) {
  const proj = createMinuteProject(`Bench Pro ${count}`, '2026-11-02T08:00', 'Europe/Madrid');
  proj.code = `BP-${count}`;
  const plan = proj.professionalPlan;
  plan.resources = [
    { id: 'r1', name: 'Equipo A', kind: 'person', calendarId: null, capacityPct: 100, rate: 50, unit: '', availability: [] },
    { id: 'r2', name: 'Equipo B', kind: 'person', calendarId: null, capacityPct: 100, rate: 60, unit: '', availability: [] },
  ];
  for (let i = 1; i <= count; i++) {
    plan.tasks.push({
      ...emptyMinuteTask(`t-${i}`, `Actividad pro ${i}`, 240),
      code: `P-${i}`,
      owner: `Eq ${(i % 4) + 1}`,
      assignments: [{ resourceId: i % 2 === 0 ? 'r1' : 'r2', amount: 50 }],
    });
    if (i > 1 && i % 5 !== 0) {
      plan.dependencies.push({ id: `d-${i}`, predecessorId: `t-${i - 1}`, successorId: `t-${i}`, type: 'FS', lag: 0, basis: 'working' });
    }
  }
  const sched = scheduleProfessional(plan);
  const mgmt = newManagement(plan.start + 480, 'EUR');
  mgmt.budgets = plan.tasks.map((t) => ({ taskId: t.id, total: 20_000, fixed: 20_000, source: 'Presupuesto' }));
  mgmt.baselines = [{
    id: 'bl-bench',
    name: 'Línea base',
    capturedAt: '2026-11-01T08:00:00.000Z',
    currency: 'EUR',
    plan: structuredClone(plan),
    budgets: structuredClone(mgmt.budgets),
    rates: [],
    entries: plan.tasks.map((t) => {
      const tm = sched.byTask.get(t.id);
      return { taskId: t.id, start: tm.start, end: tm.end, budget: 20_000, plannedCost: 20_000, work: 120, working: 240, segments: tm.segments };
    }),
  }];
  mgmt.activeBaselineId = 'bl-bench';
  proj.modelVersion = 4;
  proj.management = mgmt;
  return proj;
}

async function inspectAndRenderPdfPages(pdfPath, prefix, page) {
  const bytes = fs.readFileSync(pdfPath);
  const latin = bytes.toString('latin1');
  assert.ok(latin.startsWith('%PDF-1.4'));
  const mediaBoxes = [...latin.matchAll(/\/Type \/Page \/Parent 2 0 R \/MediaBox \[([^\]]+)\]/g)].map((m) => m[1]);
  assert.ok(mediaBoxes.length >= 1);

  const jpegs = [];
  let cursor = 0;
  while (true) {
    const idx = latin.indexOf('/Subtype /Image', cursor);
    if (idx < 0) break;
    const lenMatch = /\/Length (\d+)\s*>>\r?\nstream\r?\n/.exec(latin.slice(idx, idx + 400));
    assert.ok(lenMatch);
    const len = Number(lenMatch[1]);
    const streamStart = idx + lenMatch.index + lenMatch[0].length;
    jpegs.push(bytes.subarray(streamStart, streamStart + len));
    cursor = streamStart + len;
  }
  assert.equal(jpegs.length, mediaBoxes.length);

  const rendered = [];
  for (let i = 0; i < jpegs.length; i++) {
    const b64 = jpegs[i].toString('base64');
    const box = mediaBoxes[i].split(/\s+/).map(Number);
    const wPt = box[2] || 842;
    const html = `<!DOCTYPE html><html><body style="margin:0;background:#fff;display:flex;justify-content:center;font-family:Segoe UI,Arial;">
      <div style="width:${Math.round(wPt * 1.15)}px;border:1px solid #cbd5e1;padding:16px;background:#faf8f3;">
        <div style="border-bottom:2px solid #162436;padding-bottom:6px;margin-bottom:8px;display:flex;justify-content:space-between;font-size:12px;">
          <strong>CHRONOS · PDF ${path.basename(pdfPath)}</strong><span>Pág ${i + 1}/${jpegs.length} · [${mediaBoxes[i]}]</span>
        </div>
        <img src="data:image/jpeg;base64,${b64}" style="width:100%;height:auto;display:block;border:1px solid #e2ddd2;" />
      </div></body></html>`;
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
let appTransfer;
let browser;
let page;
let preparedChild;

try {
  // 1. Prepared distribution launcher cold start & idle CPU (Modality A isolated folder)
  const distDir = path.join(root, 'prepared-dist-a');
  const profLauncher = path.join(root, 'launcher-profile');
  buildWindowsDist({ outDir: distDir });
  const lPort = await getFreePort();
  const lRuntime = path.join(profLauncher, 'runtime', 'chronos.runtime.json');
  const lEnv = {
    ...process.env,
    PORT: String(lPort),
    CHRONOS_DATA_DIR: path.join(profLauncher, 'data'),
    CHRONOS_DB_PATH: path.join(profLauncher, 'data', 'chronos.sqlite'),
    CHRONOS_BACKUP_DIR: path.join(profLauncher, 'backups'),
    CHRONOS_RUNTIME_FILE: lRuntime,
    CHRONOS_NO_BROWSER: '1',
  };
  const tStart = performance.now();
  preparedChild = spawn(process.execPath, ['scripts/launch-chronos.mjs', '--prepared', '--no-browser'], {
    cwd: distDir,
    env: lEnv,
    stdio: 'pipe',
    windowsHide: true,
  });
  let launcherUrl = '';
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${lPort}/api/health`);
      if (r.ok && (await r.json()).app === 'chronos') {
        launcherUrl = `http://127.0.0.1:${lPort}`;
        break;
      }
    } catch { /* wait */ }
    await new Promise((r) => setTimeout(r, 80));
  }
  assert.ok(launcherUrl, 'El lanzador preparado debe arrancar HTTP /api/health');
  results.benchmarks.preparedLauncher.readyMs = +(performance.now() - tStart).toFixed(1);

  // Measure idle CPU of the server process over 2 seconds on Windows
  const rtMeta = JSON.parse(fs.readFileSync(lRuntime, 'utf8'));
  const cpuRaw = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', `$p=Get-Process -Id ${rtMeta.pid}; $c1=$p.TotalProcessorTime.TotalMilliseconds; Start-Sleep -Milliseconds 2000; $p.Refresh(); $c2=$p.TotalProcessorTime.TotalMilliseconds; $wss=[Math]::Round($p.WorkingSet64/1MB,1); Write-Output "$([Math]::Round(($c2-$c1)/20,2)),$wss"`],
    { encoding: 'utf8', windowsHide: true },
  );
  const [idleCpuPct, serverWssMiB] = cpuRaw.trim().split(',').map(Number);
  results.benchmarks.preparedLauncher.idleCpuPct = idleCpuPct;
  results.benchmarks.preparedLauncher.serverWorkingSetMiB = serverWssMiB;

  const stopRes = await stopChronosInstance({ runtimeFile: lRuntime, profile: rtMeta.profile });
  assert.equal(stopRes.status, 'stopped');
  results.passed.push('Arranque preparado en frío, medición de CPU en reposo y cierre limpio');

  // 2. Comparable Node Engine Benchmarks (unthrottled: 20, 100, 350, 1000, 5000 tasks)
  let peakNodeRssMiB = Math.round(process.memoryUsage.rss() / 1024 ** 2);
  for (const count of [20, 100, 350, 1000, 5000]) {
    const daily = makeScaledDaily(count);
    const mDaily = measure(() => scheduleProject(daily));

    const proMgmt = makeScaledProMgmt(count);
    const mProSched = measure(() => scheduleProfessional(proMgmt.professionalPlan));
    const mEcon = measure(() => projectEconomics(proMgmt.professionalPlan, proMgmt.management, mProSched.value, proMgmt.management.statusAt));
    const mXmlOut = measure(() => exportMspdiXml(proMgmt));
    const mXmlIn = measure(() => importMspdiProject(mXmlOut.value.xml, { timeZone: 'Europe/Madrid', confirmedTimeZone: true }));
    const mCsv = measure(() => exportProfessionalCsv(proMgmt, { dataset: 'tasks' }));
    const mXlsx = count <= 1000 ? measure(() => exportProfessionalXlsx(proMgmt)) : { ms: null };
    const mGanttSvg = count <= 1000 ? measure(() => renderProfessionalVisualSvg(proMgmt, 'gantt-hours', { zoom: 'day' })) : { ms: null };
    const mRepSvg = count <= 1000 ? measure(() => renderProfessionalReportSvg(buildProfessionalReport(proMgmt, { kind: 'schedule' }))) : { ms: null };

    assert.equal(mXmlIn.value.project.professionalPlan.tasks.length, count);
    assert.ok(mEcon.value.evm.bac > 0);
    peakNodeRssMiB = Math.max(peakNodeRssMiB, Math.round(process.memoryUsage.rss() / 1024 ** 2));
    results.benchmarks.nodeSizes.push({
      count,
      scope: 'node-unthrottled',
      dailySchedMs: mDaily.ms,
      proSchedMs: mProSched.ms,
      econMs: mEcon.ms,
      xmlExportMs: mXmlOut.ms,
      xmlImportMs: mXmlIn.ms,
      csvMs: mCsv.ms,
      xlsxMs: mXlsx.ms,
      ganttSvgMs: mGanttSvg.ms,
      reportSvgMs: mRepSvg.ms,
      rssMiB: Math.round(process.memoryUsage.rss() / 1024 ** 2),
    });
  }
  results.benchmarks.nodePeakRssMiB = Math.max(peakNodeRssMiB, Math.round((process.resourceUsage().maxRSS ?? 0) / 1024));
  results.passed.push('Benchmarks Node desacoplados 20/100/350/1000/5000 tareas');

  // 3. Real Chromium App Boot + Cross-Profile Transfer (App A -> App B)
  app = createChronosApp({ dbPath: process.env.CHRONOS_DB_PATH, backupDir: process.env.CHRONOS_BACKUP_DIR });
  const urlA = await listen(app);
  const transferDirB = path.join(root, 'transfer-profile-b');
  appTransfer = createChronosApp({
    dbPath: path.join(transferDirB, 'chronos.sqlite'),
    backupDir: path.join(transferDirB, 'backups'),
  });
  const urlB = await listen(appTransfer);

  // Build rich project with AvailabilityPeriods, temporal rates, baseline, budgets, execution, risk, issue + H04 long Gantt project
  const clock = new ProjectClock('Europe/Madrid');
  const richOrigin = createMinuteProject('Traslado PC Completo', '2026-11-02T08:00', 'Europe/Madrid');
  richOrigin.code = 'TR-PC';
  const rPlan = richOrigin.professionalPlan;
  rPlan.resources = [{
    id: 'r1', name: 'Especialista', kind: 'person', calendarId: null, capacityPct: 100, rate: 50, unit: '',
    availability: [{ start: clock.parseLocal('2026-11-02T08:00'), end: clock.parseLocal('2026-11-06T17:00'), capacityPct: 80 }],
  }];
  rPlan.tasks = [
    { ...emptyMinuteTask('t1', 'Diseño base', 480), code: 'T1', owner: 'Ana', assignments: [{ resourceId: 'r1', amount: 100 }] },
    { ...emptyMinuteTask('t2', 'Ejecución campo', 960), code: 'T2', owner: 'Luis', assignments: [{ resourceId: 'r1', amount: 100 }] },
  ];
  rPlan.dependencies = [{ id: 'd1', predecessorId: 't1', successorId: 't2', type: 'FS', lag: 0, basis: 'working' }];
  const rSched = scheduleProfessional(rPlan);
  const rm = newManagement(rSched.byTask.get('t1').end, 'EUR');
  rm.rates = [{ resourceId: 'r1', from: rPlan.start, amount: 5500, source: 'Tarifa 2026' }];
  rm.budgets = [{ taskId: 't1', total: 44_000, fixed: null, source: 'Calculado' }, { taskId: 't2', total: 88_000, fixed: null, source: 'Calculado' }];
  rm.execution = [{ id: 'ex1', taskId: 't1', at: rm.statusAt, recordedAt: '2026-11-03T08:00:00.000Z', replaces: null, source: 'Parte', kind: 'progress', physical: 10000, state: 'done', actualStart: rSched.byTask.get('t1').start, actualFinish: rSched.byTask.get('t1').end }];
  rm.risks = [{ id: 'rk1', description: 'Riesgo lluvia', category: 'Clima', probability: 3, impact: 4, owner: 'Ana', prevention: 'Carpa', contingency: 'Turno', reviewAt: null, state: 'open', taskIds: ['t2'] }];
  rm.issues = [{ id: 'is1', description: 'Retraso material', at: rm.statusAt, owner: 'Luis', severity: 3, delay: 60, cost: 5000, action: 'Reponer', state: 'open', taskIds: ['t1'] }];
  rm.baselines = [{
    id: 'bl1', name: 'Base A', capturedAt: '2026-11-01T08:00:00.000Z', currency: 'EUR',
    plan: structuredClone(rPlan), budgets: structuredClone(rm.budgets), rates: structuredClone(rm.rates),
    entries: rPlan.tasks.map((t) => {
      const tm = rSched.byTask.get(t.id);
      return { taskId: t.id, start: tm.start, end: tm.end, budget: 44_000, plannedCost: 44_000, work: 480, working: tm.workingMinutes, segments: tm.segments };
    }),
  }];
  rm.activeBaselineId = 'bl1';
  richOrigin.modelVersion = 4;
  richOrigin.management = rm;
  const savedTransferSource = app.db.insertProject(richOrigin);
  app.backups.createBackup('manual');

  // Also add H04 > 1000h project for multipage PDF visual verification + 1000-task UI benchmark project
  const h04Proj = createMinuteProject('H04 Gantt Largo >1000h', '2026-11-02T08:00', 'Europe/Madrid');
  h04Proj.code = 'H04-PDF';
  h04Proj.professionalPlan.tasks = [
    { ...emptyMinuteTask('h1', 'Arranque', 480), code: 'H01' },
    { ...emptyMinuteTask('h2', 'Fase intermedia', 960), code: 'H02' },
    { ...emptyMinuteTask('h3', 'Tramo tardío >1200h', 960), code: 'H03', constraint: { kind: 'SNET', at: clock.parseLocal('2027-01-11T08:00') } },
    { ...emptyMinuteTask('hm', 'Hito de cierre completo', 0), code: 'H04' },
  ];
  h04Proj.professionalPlan.dependencies = [
    { id: 'hd1', predecessorId: 'h1', successorId: 'h2', type: 'FS', lag: 0, basis: 'working' },
    { id: 'hd2', predecessorId: 'h2', successorId: 'h3', type: 'FS', lag: 0, basis: 'working' },
    { id: 'hd3', predecessorId: 'h3', successorId: 'hm', type: 'FS', lag: 0, basis: 'working' },
  ];
  h04Proj.professionalPlan.baseline = {
    name: 'Base previa',
    capturedAt: '2026-10-15T08:00:00.000Z',
    entries: [{ taskId: 'h1', start: clock.parseLocal('2026-10-20T08:00'), end: clock.parseLocal('2026-10-24T17:00') }],
  };
  h04Proj.modelVersion = 4;
  h04Proj.management = newManagement(h04Proj.professionalPlan.start, 'EUR');
  const savedH04 = app.db.insertProject(h04Proj);
  const saved1000 = app.db.insertProject(makeScaledProMgmt(1000));
  const saved5000 = app.db.insertProject(makeScaledProMgmt(5000));

  browser = await chromium.launch({
    executablePath: process.env.CHRONOS_E2E_BROWSER,
    headless: true,
    downloadsPath: process.env.CHRONOS_E2E_DOWNLOADS,
    args: ['--disable-gpu', '--disable-background-networking', '--disable-sync', '--no-first-run', '--enable-automation', '--js-flags=--max-old-space-size=512'],
  });
  const browserSession = await browser.newBrowserCDPSession();

  // Context A: Laptop viewports + UI latencies + PDF + QuotaExceededError
  const contextA = await browser.newContext({ viewport: { width: 1366, height: 768 }, acceptDownloads: true });
  await contextA.route('**/*', (route) => {
    const reqUrl = route.request().url();
    return reqUrl.startsWith('data:') || reqUrl.startsWith('blob:') || new URL(reqUrl).origin === urlA ? route.continue() : route.abort();
  });
  page = await contextA.newPage();
  page.setDefaultTimeout(25_000);
  page.on('pageerror', (e) => results.exceptions.push(e.message));

  // Browser latencies unthrottled on 1000 and 5000 tasks
  await page.goto(urlA + '/plan');
  const tOpen1000 = performance.now();
  await page.getByLabel(/^Proyecto activo/).selectOption(saved1000.id);
  await page.locator('.plan-row').first().waitFor();
  results.benchmarks.browserActions.open1000PlanMs = +(performance.now() - tOpen1000).toFixed(1);

  const tOpen5000 = performance.now();
  await page.getByLabel(/^Proyecto activo/).selectOption(saved5000.id);
  await page.locator('.plan-row').first().waitFor();
  results.benchmarks.browserActions.open5000PlanMs = +(performance.now() - tOpen5000).toFixed(1);

  // Measure UI JSON & PDF download + statusAt update on 1000-task project
  await page.getByLabel(/^Proyecto activo/).selectOption(saved1000.id);
  await page.goto(urlA + '/reports');
  const tJsonDl = performance.now();
  const transferJsonPath = await download(page, 'Proyecto de Chronos (.json)', 'bench-1000.json');
  results.benchmarks.browserActions.uiJsonDownload1000Ms = +(performance.now() - tJsonDl).toFixed(1);
  assert.ok(fs.statSync(transferJsonPath).size > 10_000);

  // Export H04 long Gantt PDF & measure UI PDF download + render ALL pages for visual inspection
  await page.getByLabel(/^Proyecto activo/).selectOption(savedH04.id);
  await page.getByLabel(/^Escala \/ Gantt/).selectOption('150');
  const tH04Pdf = performance.now();
  const h04Pdf = await download(page, 'Exportar PDF', 'gantt-h04.pdf');
  results.benchmarks.browserActions.uiH04PdfMs = +(performance.now() - tH04Pdf).toFixed(1);
  const tRepPdf = performance.now();
  const repPdf = await download(page, 'PDF del informe', 'informe-h04.pdf');
  results.benchmarks.browserActions.uiReportPdfMs = +(performance.now() - tRepPdf).toFixed(1);
  const inspectPage = await contextA.newPage();
  inspectPage.on('pageerror', (e) => results.exceptions.push(e.message));
  await inspectAndRenderPdfPages(h04Pdf, 'pdf-h04-gantt', inspectPage);
  await inspectAndRenderPdfPages(repPdf, 'pdf-h04-informe', inspectPage);
  await inspectPage.close();

  // Measure UI edit -> SQLite confirmation and statusDate update latency on /gestion
  await page.goto(urlA + '/gestion');
  await page.getByLabel(/^Proyecto activo/).selectOption(savedTransferSource.id);
  const statusInput = page.locator('input[type="datetime-local"]').first();
  if (await statusInput.isVisible()) {
    const tStatus = performance.now();
    await statusInput.fill('2026-11-04T12:00');
    await button(page, 'Guardar fecha de estado').click();
    await page.locator('#save-status-indicator[data-state="saved"]').waitFor({ timeout: 10_000 });
    results.benchmarks.browserActions.uiStatusChangeAndSaveMs = +(performance.now() - tStatus).toFixed(1);
  }
  await page.goto(urlA + '/reports');

  // Cross-profile transfer: export savedTransferSource JSON + full backup from Profile A and restore into Profile B
  await page.getByLabel(/^Proyecto activo/).selectOption(savedTransferSource.id);
  const richJsonPath = await download(page, 'Proyecto de Chronos (.json)', 'transfer-source.json');
  const backupJsonPath = await download(page, 'Descargar copia completa (.json)', 'transfer-backup.json');

  const contextB = await browser.newContext({ viewport: { width: 1366, height: 768 }, acceptDownloads: true });
  await contextB.route('**/*', (route) => {
    const reqUrl = route.request().url();
    return reqUrl.startsWith('data:') || reqUrl.startsWith('blob:') || new URL(reqUrl).origin === urlB ? route.continue() : route.abort();
  });
  const pageB = await contextB.newPage();
  pageB.on('pageerror', (e) => results.exceptions.push(e.message));
  pageB.on('dialog', (d) => d.accept());
  await pageB.goto(urlB + '/reports');
  await pageB.locator('#backups input[type=file]').setInputFiles(backupJsonPath);
  await pageB.getByLabel(/^Proyecto activo/).locator('option', { hasText: 'Traslado PC Completo' }).waitFor({ state: 'attached' });
  const projectsInB = appTransfer.db.listProjects(true);
  const restoredRich = projectsInB.find((p) => p.name === 'Traslado PC Completo');
  assert.ok(restoredRich, 'El proyecto transferido debe existir en Perfil B');
  assert.equal(restoredRich.professionalPlan.resources[0].availability.length, 1);
  assert.equal(restoredRich.management.rates.length, 1);
  assert.equal(restoredRich.management.risks.length, 1);
  assert.equal(restoredRich.management.issues.length, 1);
  assert.equal(restoredRich.management.baselines.length, 1);
  assert.equal(restoredRich.management.execution.length, 1);
  // Also import individual JSON file via /importar into B
  await pageB.goto(urlB + '/importar');
  await pageB.locator('input[type=file]').setInputFiles(richJsonPath);
  await button(pageB, 'Confirmar apertura').click();
  await pageB.waitForURL(/\/(plan|gestion|gantt)/, { timeout: 15_000 }).catch(async () => {
    await pageB.getByText(/importad[oa]|abierto/i).first().waitFor({ timeout: 5_000 });
  });
  await pageB.waitForTimeout(300);
  await contextB.close();
  results.passed.push('Transferencia completa entre dos perfiles independientes (JSON + copia completa)');

  // Laptop responsive checks (1280x720, 1366x768, 1920x1080) & keyboard skip-link check
  await page.goto(urlA + '/plan');
  await page.getByLabel(/^Proyecto activo/).selectOption(savedTransferSource.id);
  for (const vp of [
    { width: 1280, height: 720 },
    { width: 1366, height: 768 },
    { width: 1920, height: 1080 },
  ]) {
    await page.setViewportSize(vp);
    for (const routePath of ['/workspaces', '/plan', '/gestion', '/reports']) {
      await page.goto(urlA + routePath);
      await page.waitForTimeout(150);
      const dims = await page.evaluate(() => ({
        scrollW: document.documentElement.scrollWidth,
        innerW: window.innerWidth,
      }));
      assert.ok(dims.scrollW <= dims.innerW + 2, `Desbordamiento horizontal en ${routePath} a ${vp.width}x${vp.height}: ${dims.scrollW} > ${dims.innerW}`);
      results.viewports.push({ ...vp, routePath, ...dims });
    }
    if (vp.width === 1280 || vp.width === 1366) {
      await page.goto(urlA + '/plan');
      await page.waitForTimeout(150);
      const shot = file(`laptop-${vp.width}x${vp.height}-plan.png`);
      await page.screenshot({ path: shot, fullPage: false, animations: 'disabled' });
      results.screenshots.push(shot);
    }
  }
  // Keyboard focus skip-link test
  await page.keyboard.press('Tab');
  const activeClass = await page.evaluate(() => document.activeElement?.className ?? '');
  assert.ok(activeClass.includes('skip-link'), `Primer Tab debe enfocar skip-link (actual: ${activeClass})`);
  results.passed.push('Pantallas de portátil 1280x720 / 1366x768 / 1920x1080 y skip-link accesible');

  // QuotaExceededError simulation in browser (/table?new=1 rapid edit with full IndexedDB + full localStorage)
  await page.goto(urlA + '/table?new=1');
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.locator('.excel-table input').first().waitFor();
  await page.evaluate(() => {
    const origSet = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k, v) {
      if (String(k).startsWith('chronos-draft-v2:')) {
        throw new DOMException('Cuota excedida en prueba E2E (localStorage)', 'QuotaExceededError');
      }
      return origSet.call(this, k, v);
    };
    if (typeof IDBObjectStore !== 'undefined') {
      const origPut = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (value, key) {
        if (this.name === 'drafts') {
          throw new DOMException('Cuota excedida en prueba E2E (IndexedDB)', 'QuotaExceededError');
        }
        return origPut.call(this, value, key);
      };
    }
  });
  const titleInputs = page.locator('.excel-table input').nth(1);
  await titleInputs.fill('Cambio con almacenamiento lleno');
  await titleInputs.dispatchEvent('input');
  const dlFallbackBtn = page.locator('#download-unsaved-fallback-btn');
  await dlFallbackBtn.waitFor({ timeout: 5000 });
  const savePillText = await page.locator('#save-status-indicator').innerText();
  assert.equal(savePillText.includes('Guardado en SQLite'), false, 'Ante QuotaExceededError no debe mostrar Guardado en SQLite');
  await page.screenshot({ path: file('quota-exceeded-alert.png'), fullPage: false, animations: 'disabled' });
  results.screenshots.push(file('quota-exceeded-alert.png'));
  const fbJsonPath = await download(page, 'Descargar copia JSON ahora', 'fallback-quota.json');
  assert.ok(fs.existsSync(fbJsonPath) && fs.statSync(fbJsonPath).size > 100);
  results.passed.push('Simulación real QuotaExceededError en navegador con alerta y descarga JSON');

  // Measure browser WorkingSet + PeakWorkingSet on Windows
  const info = await browserSession.send('SystemInfo.getProcessInfo');
  results.benchmarks.nodeRssMiB = Math.round(process.memoryUsage.rss() / 1024 ** 2);
  if (process.platform === 'win32') {
    const ids = info.processInfo.map(({ id }) => id).filter(Number.isSafeInteger);
    if (ids.length) {
      const memRaw = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', `$p=Get-Process -Id ${ids.join(',')} -ErrorAction SilentlyContinue; Write-Output "$([Math]::Round(($p|Measure-Object WorkingSet64 -Sum).Sum/1MB)),$([Math]::Round(($p|Measure-Object PeakWorkingSet64 -Sum).Sum/1MB))"`],
        { encoding: 'utf8', windowsHide: true },
      );
      const [ws, peakWs] = memRaw.trim().split(',').map(Number);
      if (Number.isFinite(ws)) results.benchmarks.browserWorkingSetMiB = ws;
      if (Number.isFinite(peakWs)) results.benchmarks.browserPeakWorkingSetMiB = peakWs;
    }
  }

  assert.deepEqual(results.exceptions, []);
  await contextA.close();
} finally {
  if (preparedChild && preparedChild.exitCode === null) preparedChild.kill('SIGKILL');
  await browser?.close();
  await closeApp(app);
  await closeApp(appTransfer);
  fs.writeFileSync(file('e2e-fase5a.json'), JSON.stringify(results, null, 2));
  console.log(JSON.stringify(results, null, 2));
}
