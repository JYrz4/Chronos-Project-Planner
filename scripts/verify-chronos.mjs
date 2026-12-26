import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { chromium } from 'playwright-core';
import { scheduleProject } from '../dist-server/engine/scheduler.js';

const ROOT = process.cwd();
const OUTPUT = process.env.CHRONOS_VERIFY_OUTPUT ?? path.join(ROOT, 'auditoria-temporal', 'verificacion');
const SCREENSHOTS_DIR = path.join(OUTPUT, 'capturas');
const PERF_OUTPUT = path.join(OUTPUT, 'perf-results.json');
let BASE_URL;

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/chromium',
  '/usr/bin/google-chrome',
].filter(Boolean);

const ACADEMIC_EXCEL_SAMPLE = [
  'Codigo\tTarea\tDuracion\tPredecesoras\tTipo\tLag\tResponsable\tO\tM\tP',
  'A\tRevision bibliografica\t4\t-\tFS\t0\tGrupo A\t2\t4\t6',
  'B\tDiseno de experimentos\t6\tA\tFS\t0\tGrupo A\t4\t6\t8',
  'C\tAdquisicion de sensores\t3\tA\tFS\t0\tGrupo B\t2\t3\t4',
  'D\tMontaje de prototipo\t5\tB, C\tFS\t0\tGrupo A\t3\t5\t7',
  'E\tCalibracion y pruebas\t2\tC\tFS\t0\tGrupo B\t1\t2\t3',
  'F\tAnalisis de resultados\t4\tD, E\tFS\t0\tGrupo A\t2\t4\t6',
  'G\tMemoria y defensa\t2\tF\tFS\t0\tEquipo\t1\t2\t3',
].join('\n');

async function findBrowserPath() {
  for (const c of CHROME_CANDIDATES) {
    try {
      await fs.access(c);
      return c;
    } catch {
      // continue
    }
  }
  return undefined;
}

async function waitForServer(tmpRoot, child, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const runtime = JSON.parse(await fs.readFile(path.join(tmpRoot, 'runtime', 'chronos.runtime.json'), 'utf8'));
      if (runtime.pid === child.pid && runtime.url === `http://127.0.0.1:${runtime.port}`) {
        const res = await fetch(runtime.url + '/api/health');
        if (res.ok && (await res.json()).pid === child.pid) return runtime.url;
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('El servidor sintético no publicó un puerto verificable.');
}

function startIsolatedServer(tmpRoot) {
  const serverBin = path.join(ROOT, 'dist-server', 'server', 'index.js');
  return spawn(process.execPath, [serverBin], {
    cwd: ROOT,
    shell: false,
    stdio: 'ignore',
    env: {
      ...process.env,
      PORT: '0',
      CHRONOS_DATA_DIR: path.join(tmpRoot, 'datos'),
      CHRONOS_DB_PATH: path.join(tmpRoot, 'sqlite', 'chronos.sqlite'),
      CHRONOS_BACKUP_DIR: path.join(tmpRoot, 'backups'),
      CHRONOS_RUNTIME_FILE: path.join(tmpRoot, 'runtime', 'chronos.runtime.json'),
    },
  });
}

async function stopServer(srvProc) {
  if (!srvProc || srvProc.exitCode !== null) return;
  srvProc.kill('SIGTERM');
  await new Promise((resolve) => {
    srvProc.once('exit', () => resolve());
    setTimeout(() => {
      if (srvProc.exitCode === null) srvProc.kill('SIGKILL');
      resolve();
    }, 4000);
  });
}

function buildSyntheticProject(taskCount) {
  const tasks = [];
  const deps = [];
  for (let i = 0; i < taskCount; i++) {
    const id = `bench-t-${i}`;
    tasks.push({
      id,
      code: `B-${i + 1}`,
      title: `Actividad de benchmark #${i + 1}`,
      phaseId: `b-ph-${(i % 4) + 1}`,
      parentId: null,
      durationDays: (i % 5) + 1,
      effortHours: ((i % 5) + 1) * 6,
      progress: i % 100,
      status: 'in-progress',
      priority: i % 7 === 0 ? 'critical' : 'medium',
      isMilestone: i % 25 === 24,
      constraintStartDate: null,
      deadlineDate: null,
      ownerName: `Responsable ${(i % 5) + 1}`,
      tags: [],
      notes: '',
      order: i + 1,
      pert: i % 4 === 0 ? { optimisticDays: 2, likelyDays: 4, pessimisticDays: 7 } : null,
      academicType: 'general',
      subjectId: null,
      kanbanColumn: 'in-progress',
      responsibilityRole: 'R',
    });
    if (i > 0) {
      deps.push({
        id: `b-d-${i}`,
        predecessorId: `bench-t-${i - 1}`,
        successorId: id,
        type: i % 6 === 0 ? 'SS' : 'FS',
        lagDays: i % 6 === 0 ? 1 : 0,
      });
    }
  }
  return {
    id: `proj-bench-${taskCount}`,
    name: `Benchmark ${taskCount} tareas`,
    code: `BM-${taskCount}`,
    category: 'professional',
    objective: 'Medición de rendimiento multiescala.',
    description: '',
    status: 'active',
    startDate: '2026-11-02',
    calendar: { dayMode: 'working', workingDays: [1, 2, 3, 4, 5], holidays: [], hoursPerDay: 8 },
    phases: [
      { id: 'b-ph-1', name: 'Fase 1', order: 1, colorTag: '#162436' },
      { id: 'b-ph-2', name: 'Fase 2', order: 2, colorTag: '#2C4968' },
      { id: 'b-ph-3', name: 'Fase 3', order: 3, colorTag: '#B86A35' },
      { id: 'b-ph-4', name: 'Fase 4', order: 4, colorTag: '#7D2234' },
    ],
    subjects: [],
    tasks,
    dependencies: deps,
    resources: [],
    assignments: [],
    baselines: [],
    activeBaselineId: null,
    changeLog: [],
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
  };
}

function measureCpmBenchmark(taskCount) {
  const proj = buildSyntheticProject(taskCount);
  const runs = [];
  for (let r = 0; r < 10; r++) {
    const t0 = performance.now();
    scheduleProject(proj);
    runs.push(performance.now() - t0);
  }
  const avgMs = Number((runs.reduce((a, b) => a + b, 0) / runs.length).toFixed(2));
  return { proj, avgCpmMs: avgMs };
}

async function run() {
  await fs.mkdir(SCREENSHOTS_DIR, { recursive: true });
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'chronos-e2e-'));

  let srvProc = startIsolatedServer(tmpRoot);
  let browser;
  const errors = [];

  try {
    BASE_URL = await waitForServer(tmpRoot, srvProc);

    const executablePath = await findBrowserPath();
    browser = await chromium.launch({
      ...(executablePath ? { executablePath } : {}),
      headless: true,
      args: ['--disable-gpu', '--enable-precise-memory-info', '--no-sandbox'],
    });

    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        errors.push(`console.error on ${page.url()}: ${msg.text()}`);
      }
    });
    page.on('pageerror', (err) => {
      errors.push(`pageerror on ${page.url()}: ${err.message}`);
    });

    // =========================================================================
    // FASE A: Instalacion nueva completamente vacia (0 proyectos)
    // =========================================================================
    await page.goto(`${BASE_URL}/`, { waitUntil: 'networkidle' });
    await page.waitForSelector('.welcome-hero');
    const initialList = await (await fetch(`${BASE_URL}/api/projects`)).json();
    if (initialList.length !== 0) {
      throw new Error(`Se esperaba instalacion vacia con 0 proyectos y habia ${initialList.length}`);
    }
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'manual-01-bienvenida.png'), fullPage: false });

    // =========================================================================
    // FASE B: Tabla rapida para clase, Pegar desde Excel, PERT/CPM y Ctrl+S
    // =========================================================================
    await page.goto(`${BASE_URL}/table?new=1`, { waitUntil: 'networkidle' });
    await page.waitForSelector('.excel-table');
    await page.fill('#table-project-name', 'Practica 1 · Camino Critico y PERT');
    await page.fill('#table-project-start', '2026-11-02');
    await page.waitForTimeout(150);
    await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'manual-02-tabla-sencilla.png'), fullPage: false });

    // Abrir modal Pegar desde Excel y capturar
    await page.click('#table-paste-modal-btn');
    await page.waitForSelector('#excel-paste-textarea');
    await page.fill('#excel-paste-textarea', ACADEMIC_EXCEL_SAMPLE);
    await page.waitForTimeout(150);
    await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'manual-03-pegar-excel.png'), fullPage: false });
    await page.click('#excel-paste-replace-btn');
    await page.waitForTimeout(150);

    // Activar Modo completo + Días naturales (L-D) para ver las 7 actividades PERT/CPM y guardar con Ctrl+S
    await page.click('button:has-text("Modo completo")');
    await page.click('#cal-preset-natural');
    await page.waitForTimeout(150);
    await page.keyboard.press('Control+s');
    await page.waitForTimeout(500);
    const saveText = await page.locator('#save-status-indicator').textContent();
    if (!saveText || !saveText.includes('Guardado')) {
      throw new Error(`Indicador de guardado inesperado tras Ctrl+S: "${saveText}"`);
    }
    await page.waitForTimeout(3000);
    await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'manual-04-tabla-completa-pert.png'), fullPage: false });

    // Ver Gantt generado del ejercicio
    await page.goto(`${BASE_URL}/gantt`, { waitUntil: 'networkidle' });
    await page.waitForSelector('app-gantt-chart .task-bar');
    await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'manual-05-gantt-ejercicio.png'), fullPage: false });

    // Ver PERT/CPM y holguras calculadas del ejercicio
    await page.goto(`${BASE_URL}/network`, { waitUntil: 'networkidle' });
    await page.waitForSelector('svg');
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'manual-06-pert-cpm-holguras.png'), fullPage: false });

    // Ver Informes, Exportacion y Copias de seguridad + crear copia manual
    await page.goto(`${BASE_URL}/reports`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#backup-now-btn');
    await page.click('#backup-now-btn');
    await page.waitForTimeout(3400); // wait for toast dismissal so buttons stay unobstructed
    await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'manual-07-exportar-backups.png'), fullPage: true });

    // =========================================================================
    // FASE B2: Cierre y reapertura real del servidor -> el proyecto real sigue intacto!
    // =========================================================================
    await stopServer(srvProc);
    srvProc = startIsolatedServer(tmpRoot);
    BASE_URL = await waitForServer(tmpRoot, srvProc);

    await page.goto(`${BASE_URL}/workspaces`, { waitUntil: 'networkidle' });
    await page.waitForSelector('.card');
    const persistedText = await page.locator('body').textContent();
    if (!persistedText?.includes('Practica 1 · Camino Critico y PERT')) {
      throw new Error('El proyecto creado y guardado no persistio tras reiniciar el servidor!');
    }

    // =========================================================================
    // FASE C: Cargar ejemplos opcionales, capturar vistas y retirar ejemplos conservando el real
    // =========================================================================
    await page.click('#workspaces-load-demos-btn');
    await page.waitForTimeout(450);
    await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'desktop-workspaces.png'), fullPage: false });

    await page.selectOption('.header-select', 'proj-novagrid-app');
    await page.goto(`${BASE_URL}/gantt`, { waitUntil: 'networkidle' });
    await page.waitForSelector('app-gantt-chart .task-bar');
    await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'desktop-gantt-light.png'), fullPage: false });

    await page.click('#theme-toggle-btn');
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'desktop-gantt-dark.png'), fullPage: false });
    await page.click('#theme-toggle-btn');
    await page.waitForTimeout(150);

    await page.goto(`${BASE_URL}/network`, { waitUntil: 'networkidle' });
    await page.waitForSelector('svg');
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'desktop-pert.png'), fullPage: false });

    await page.click('button:has-text("Árbol EDT / WBS")');
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'desktop-wbs.png'), fullPage: false });

    await page.goto(`${BASE_URL}/kanban`, { waitUntil: 'networkidle' });
    await page.waitForSelector('.kanban-col');
    await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'desktop-kanban.png'), fullPage: false });

    await page.selectOption('.header-select', 'proj-academico-tfg');
    await page.waitForTimeout(200);

    await page.goto(`${BASE_URL}/academic`, { waitUntil: 'networkidle' });
    await page.waitForSelector('table.data-table');
    await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'desktop-academic.png'), fullPage: false });

    await page.goto(`${BASE_URL}/calendar`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'desktop-calendar.png'), fullPage: false });

    await page.selectOption('.header-select', 'proj-novagrid-app');
    await page.waitForTimeout(200);

    await page.goto(`${BASE_URL}/tracking`, { waitUntil: 'networkidle' });
    await page.waitForSelector('svg');
    await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'desktop-tracking.png'), fullPage: false });

    await page.goto(`${BASE_URL}/reports`, { waitUntil: 'networkidle' });
    await page.waitForSelector('table.data-table');
    await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'desktop-reports.png'), fullPage: false });

    // Tablet (834x1194) & Mobile (390x844)
    await page.setViewportSize({ width: 834, height: 1194 });
    await page.goto(`${BASE_URL}/gantt`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'tablet-gantt.png'), fullPage: false });

    await page.goto(`${BASE_URL}/calendar`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'tablet-calendar.png'), fullPage: false });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${BASE_URL}/workspaces`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'mobile-workspaces.png'), fullPage: false });

    await page.goto(`${BASE_URL}/gantt`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'mobile-gantt.png'), fullPage: false });

    // Retirar ejemplos con confirmacion y verificar que el proyecto real sigue intacto
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${BASE_URL}/workspaces`, { waitUntil: 'networkidle' });
    await page.click('#workspaces-remove-demos-btn');
    await page.waitForSelector('#confirm-remove-demos-btn');
    await page.click('#confirm-remove-demos-btn');
    await page.waitForTimeout(400);

    const afterRemove = await (await fetch(`${BASE_URL}/api/projects`)).json();
    if (
      afterRemove.length !== 1 ||
      !afterRemove[0].project.name.includes('Practica 1')
    ) {
      throw new Error(
        `Error retirando demos: quedaron ${afterRemove.length} proyectos.`,
      );
    }

    // Recargar demos brevemente para benchmark pequeño vs mediano vs grande
    await page.click('#workspaces-load-demos-btn');
    await page.waitForTimeout(350);

    // =========================================================================
    // FASE D: Benchmarks multiescala sin GPU
    // =========================================================================
    const bench18 = measureCpmBenchmark(18);
    const bench120 = measureCpmBenchmark(120);
    const bench350 = measureCpmBenchmark(350);

    const { token } = await (await fetch(`${BASE_URL}/api/session`)).json();
    for (const b of [bench120.proj, bench350.proj]) {
      const imported = await fetch(`${BASE_URL}/api/projects/import`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Chronos-Session': token,
        },
        body: JSON.stringify(b),
      });
      if (!imported.ok) throw new Error(`Importación sintética fallida (${imported.status}).`);
    }

    const sizeMetrics = {};
    for (const [label, id] of [
      ['small_11_to_18', 'proj-novagrid-app'],
      ['medium_120', 'proj-bench-120'],
      ['large_350_virtualized', 'proj-bench-350'],
    ]) {
      const t0 = performance.now();
      await page.goto(`${BASE_URL}/gantt`, { waitUntil: 'networkidle' });
      await page.selectOption('.header-select', id);
      await page.waitForSelector('app-gantt-chart .task-bar');
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const renderMs = Number((performance.now() - t0).toFixed(1));
      const domRows = await page.locator('app-gantt-chart .gantt-row').count();
      const heapMB = await page.evaluate(() =>
        performance.memory ? Number((performance.memory.usedJSHeapSize / (1024 * 1024)).toFixed(2)) : null,
      );
      sizeMetrics[label] = { renderAndSwitchMs: renderMs, renderedDomRows: domRows, usedJSHeapMB: heapMB };
    }

    await page.selectOption('.header-select', 'proj-novagrid-app');
    await page.keyboard.press('p');
    await page.waitForTimeout(150);
    const presentationVisible = await page.locator('.presentation-overlay').isVisible();
    await page.keyboard.press('Escape');

    await page.emulateMedia({ reducedMotion: 'reduce' });
    const reducedMotionSupported = await page.evaluate(
      () => window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    );

    const perfReport = {
      testedAt: new Date().toISOString(),
      version: JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8')).version,
      environment: {
        os: process.platform,
        node: process.version,
        browser: 'Google Chrome Headless (--disable-gpu)',
      },
      cpmEngineBenchmarks: {
        tasks_18_avgMs: bench18.avgCpmMs,
        tasks_120_avgMs: bench120.avgCpmMs,
        tasks_350_avgMs: bench350.avgCpmMs,
      },
      uiGanttBenchmarksNoGpu: sizeMetrics,
      e2eChecks: {
        emptyInitialDbVerified: true,
        serverRestartPersistenceVerified: true,
        safeDemoRemovalPreservedUserProject: true,
        ctrlSSaveIndicatorVerified: true,
        presentationModeWorks: presentationVisible,
        reducedMotionSupported,
        consoleAndPageErrors: errors.length,
      },
    };

    await fs.writeFile(PERF_OUTPUT, JSON.stringify(perfReport, null, 2), 'utf-8');
    console.log('PERF_REPORT:', JSON.stringify(perfReport, null, 2));

    if (errors.length > 0) {
      console.error('BROWSER_ERRORS:', errors);
      process.exitCode = 1;
    }
  } finally {
    if (browser) await browser.close();
    await stopServer(srvProc);
    await fs.rm(tmpRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }).catch(() => {});
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
