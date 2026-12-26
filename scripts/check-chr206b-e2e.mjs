// CHR-206-B E2E: real Chrome flow for persistent external dependencies and multi-project planning.
// Seeds three professional (v6) projects (one with recurrences, split task, contour, RBS, rates,
// baselines and recorded execution), drives the /cartera "Plan multiproyecto" UI through
// link creation, cycle rejection, global scheduling (virtualized table, timeline, shifts, economics),
// non-mutating proposal, stale detection, ambiguous apply (aborted request) with recoverable
// IndexedDB drafts, coordinated apply, coordinated undo, link suspension/reactivation, lineage
// stale reconciliation and broken-link removal.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { once } from 'node:events';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { createChronosApp } from '../dist-server/server/app.js';
import { createMinuteProject } from '../dist-server/engine/professional-conversion.js';
import { scheduleProfessional } from '../dist-server/engine/professional-scheduler.js';
import { emptyMinuteTask, engineForPlan } from '../dist-server/engine/professional-types.js';
import { newManagement } from '../dist-server/engine/management-types.js';
import { captureEconomicBaseline } from '../dist-server/engine/management-economics.js';
import { ProjectClock } from '../dist-server/engine/professional-calendar.js';

const output = process.env.CHRONOS_E2E_OUTPUT;
assert.ok(output && path.isAbsolute(output) && process.env.CHRONOS_E2E_BROWSER);
const shotDir = path.join(output, 'shots-206b');
fs.mkdirSync(shotDir, { recursive: true });

const apps = [];
const passed = [];
const errors = [];

/** Console noise that is expected: the intentional cycle rejection (HTTP 400) and the aborted apply. */
const EXPECTED_CONSOLE = /Failed to load resource: the server responded with a status of (400|409)\b|Failed to load resource: net::ERR_FAILED|Failed to fetch/;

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

function buildA() {
  const clockMad = new ProjectClock('Europe/Madrid');
  const p = createMinuteProject('Nave Industrial A', '2026-06-01T08:00', 'Europe/Madrid');
  p.id = 'proj-a-e2e';
  p.modelVersion = 4;
  const plan = p.professionalPlan;
  plan.tasks = [
    emptyMinuteTask('a1', 'Cimentación', 960),
    { ...emptyMinuteTask('a2', 'Estructura', 480), assignments: [{ resourceId: 'res-a', amount: 100, contour: { kind: 'ramp-up' } }] },
    { ...emptyMinuteTask('a3', 'Acabados', 480), cuts: [{ id: 'cut-a3', after: 240, gap: { basis: 'working', minutes: 480 }, reason: 'Vaciado de cimentación' }] },
    emptyMinuteTask('series-rev', 'Revisión semanal (serie)', 120),
    { ...emptyMinuteTask('a-rev-1', 'Revisión semanal', 120), parentId: 'series-rev' },
  ];
  plan.dependencies = [
    { id: 'd-a1-a2', predecessorId: 'a1', successorId: 'a2', type: 'FS', lag: 0, basis: 'working' },
    { id: 'd-a2-a3', predecessorId: 'a2', successorId: 'a3', type: 'FS', lag: 0, basis: 'working' },
  ];
  plan.resources = [{
    id: 'res-a', name: 'Capataz', kind: 'person', calendarId: null, capacityPct: 100, rate: 45, unit: 'h',
    availability: [], code: 'CAP-01', groupId: 'g-obra', category: 'labor', active: true,
  }];
  plan.resourceGroups = [{ id: 'g-obra', name: 'Obra civil', parentId: null, order: 0 }];
  plan.series = [{
    id: 'series-rev', zone: 'Europe/Madrid', ended: false,
    revisions: [{
      rule: {
        start: '2026-06-03T08:00', frequency: 'weekly', interval: 1, weekdays: [3], ordinal: null, day: 3,
        count: 1, until: null, exclude: [], add: [], fold: 'earlier', policy: 'fixed',
      },
      template: { title: 'Revisión semanal', duration: 120, basis: 'working', calendarId: null, owner: '', assignments: [] },
      from: null,
    }],
    slots: [{ id: 'a-rev-1', nominal: '2026-06-03T08:00', instant: clockMad.parseLocal('2026-06-03T08:00'), revision: 0, state: 'active' }],
  }];
  plan.engine = engineForPlan(plan);
  const statusAt = plan.start + 60;
  const mgmt = newManagement(statusAt, 'EUR');
  mgmt.budgets = plan.tasks.map((t) => ({ taskId: t.id, total: 25000, fixed: 25000, source: '' }));
  mgmt.execution = [{
    id: 'cost-a1', taskId: 'a1', kind: 'cost', at: statusAt, recordedAt: '2026-06-01T08:00:00.000Z',
    replaces: null, source: '', costType: 'fixed', amount: 100, resourceId: null, commitmentId: null,
  }];
  p.management = mgmt;
  const timeline = scheduleProfessional(plan);
  assert.equal(timeline.valid, true, 'El proyecto A debe ser válido antes de capturar la línea base');
  const base = captureEconomicBaseline(plan, mgmt, timeline, 'base-a', 'Base aprobada A', '2026-06-01T08:00:00.000Z');
  mgmt.baselines.push(base);
  mgmt.activeBaselineId = base.id;
  return p;
}

function buildB() {
  const p = createMinuteProject('Instalaciones B', '2026-06-01T08:00', 'America/New_York');
  p.id = 'proj-b-e2e';
  const plan = p.professionalPlan;
  plan.tasks = [emptyMinuteTask('b1', 'Montaje eléctrico', 480), emptyMinuteTask('b2', 'Pruebas de tensión', 240)];
  plan.dependencies = [{ id: 'd-b1-b2', predecessorId: 'b1', successorId: 'b2', type: 'FS', lag: 0, basis: 'working' }];
  return p;
}

function buildC() {
  const p = createMinuteProject('Puesta en marcha C', '2026-06-01T08:00', 'Europe/Madrid');
  p.id = 'proj-c-e2e';
  const plan = p.professionalPlan;
  plan.tasks = [
    emptyMinuteTask('c1', 'Arranque', 480),
    ...Array.from({ length: 8 }, (_, i) => emptyMinuteTask(`c${i + 2}`, `Tarea auxiliar ${i + 2}`, 240)),
  ];
  return p;
}

/** Visible virtualized rows (excluding the header), each as normalized cell texts. */
async function visibleRows(page) {
  return page.evaluate(() => Array.from(document.querySelectorAll('.pf-vtable .pf-vrow:not(.pf-vhead)'))
    .map((row) => Array.from(row.querySelectorAll('[role="cell"]')).map((c) => (c.innerText || '').replace(/\s+/g, ' ').trim())));
}

function rowByTask(rows, projectName, taskTitle) {
  const row = rows.find((r) => r[0].includes(projectName) && r[0].includes(taskTitle));
  assert.ok(row, `No se encontró la fila visible de ${projectName} · ${taskTitle}. Visibles: ${rows.map((r) => r[0]).join(' | ')}`);
  return row;
}

async function draftsFor(page, projectId) {
  return page.evaluate(async (id) => {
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
    return rows.filter((row) => row.projectId === id).map((row) => ({
      storageKey: row.storageKey,
      b1: row.project?.professionalPlan?.tasks?.find((t) => t.id === 'b1')?.constraint ?? null,
      c1: row.project?.professionalPlan?.tasks?.find((t) => t.id === 'c1')?.constraint ?? null,
    }));
  }, projectId);
}

const browser = await chromium.launch({
  executablePath: process.env.CHRONOS_E2E_BROWSER,
  headless: true,
  args: ['--disable-gpu', '--disable-background-networking', '--disable-sync', '--no-first-run'],
});
const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
page.setDefaultTimeout(20000);
page.on('pageerror', (e) => { console.error('[pageerror]', e.message); errors.push(e.message); });
page.on('console', (m) => {
  if (m.type() !== 'error') return;
  if (EXPECTED_CONSOLE.test(m.text())) return;
  console.error('[console.error]', m.text());
  errors.push(m.text());
});

const clockMad = new ProjectClock('Europe/Madrid');
const clockNY = new ProjectClock('America/New_York');
const button = (name) => page.getByRole('button', { name, exact: true });
const tab = (name) => page.getByRole('tab', { name, exact: true });

try {
  const [db, baseUrl] = await open('chr206b-ui');
  const savedA = db.insertProject(buildA());
  const savedB = db.insertProject(buildB());
  const savedC = db.insertProject(buildC());
  assert.equal(savedA.revision, 1);
  const bLineage = savedB.lineage;
  const cLineage = savedC.lineage;
  const bPayloadBefore = JSON.stringify(savedB.professionalPlan);

  await page.goto(`${baseUrl}/cartera`, { waitUntil: 'networkidle' });
  await page.waitForSelector('h1:has-text("Carteras y programas")');
  passed.push('render-cartera-1366x768');

  // Keyboard access to the new tab.
  await tab('Plan multiproyecto').focus();
  await page.keyboard.press('Enter');
  await page.waitForSelector('section[aria-label="Dependencias externas persistentes"]');
  assert.equal(await page.evaluate(() => document.activeElement?.matches('button[role="tab"]')), true, 'El foco debe permanecer en la pestaña activada');
  await page.waitForSelector('select[aria-label="Proyecto origen"] option[value="proj-a-e2e"]', { state: 'attached' });
  passed.push('keyboard-tab-multi');

  const srcProject = page.locator('select[aria-label="Proyecto origen"]');
  const srcTask = page.locator('select[aria-label="Tarea origen"]');
  const dstProject = page.locator('select[aria-label="Proyecto destino"]');
  const dstTask = page.locator('select[aria-label="Tarea destino"]');
  const depType = page.locator('select[aria-label="Tipo de dependencia"]');
  const lagInput = page.locator('input[aria-label="Desfase en minutos"]');
  const lagBasis = page.locator('select[aria-label="Base del desfase"]');
  const lagCalendar = page.locator('select[aria-label="Calendario del desfase"]');
  const notes = page.locator('input[aria-label="Notas de la dependencia"]');

  // 1) Link A.a1 -> B.b1 FS lag 0 working (source calendar).
  await srcProject.selectOption('proj-a-e2e');
  await srcTask.selectOption('a1');
  await dstProject.selectOption('proj-b-e2e');
  await dstTask.selectOption('b1');
  await depType.selectOption('FS');
  await lagInput.fill('0');
  await lagBasis.selectOption('working');
  await lagCalendar.selectOption('source');
  await notes.fill('Fin cimentación → inicio montaje');
  await button('Crear dependencia').click();
  await page.waitForSelector('.pf-ext-table tbody tr[data-dep-id]');
  await page.waitForSelector('.pf-banner-ok:has-text("Dependencia externa creada")');
  let deps = db.portfolio.listExternalDependencies();
  assert.equal(deps.length, 1);
  const link1 = deps[0];
  assert.equal(link1.sourceProjectId, 'proj-a-e2e');
  assert.equal(link1.sourceTaskId, 'a1');
  assert.equal(link1.targetProjectId, 'proj-b-e2e');
  assert.equal(link1.targetTaskId, 'b1');
  assert.equal(link1.type, 'FS');
  assert.equal(link1.lagMinutes, 0);
  assert.equal(link1.lagBasis, 'working');
  assert.equal(link1.lagCalendar, 'source');
  assert.equal(link1.status, 'valid');
  assert.equal(link1.sourceProjectLineage, savedA.lineage);
  assert.equal(link1.targetProjectLineage, bLineage);
  passed.push('create-external-link-fs-working');

  // 2) Link B.b2 -> C.c1 SS +120 elapsed.
  await srcProject.selectOption('proj-b-e2e');
  await srcTask.selectOption('b2');
  await dstProject.selectOption('proj-c-e2e');
  await dstTask.selectOption('c1');
  await depType.selectOption('SS');
  await lagInput.fill('120');
  await lagBasis.selectOption('elapsed');
  assert.equal(await lagCalendar.isDisabled(), true, 'Con desfase transcurrido el calendario no aplica');
  await notes.fill('Pruebas → arranque');
  await button('Crear dependencia').click();
  await page.waitForFunction(() => document.querySelectorAll('.pf-ext-table tbody tr[data-dep-id]').length === 2);
  deps = db.portfolio.listExternalDependencies();
  assert.equal(deps.length, 2);
  const link2 = deps.find((d) => d.id !== link1.id);
  assert.equal(link2.sourceProjectId, 'proj-b-e2e');
  assert.equal(link2.sourceTaskId, 'b2');
  assert.equal(link2.targetProjectId, 'proj-c-e2e');
  assert.equal(link2.targetTaskId, 'c1');
  assert.equal(link2.type, 'SS');
  assert.equal(link2.lagMinutes, 120);
  assert.equal(link2.lagBasis, 'elapsed');
  assert.equal(link2.status, 'valid');
  passed.push('create-external-link-ss-elapsed');

  // 3) Closing the loop C.c1 -> A.a1 must be rejected immediately with a readable global cycle trace.
  await srcProject.selectOption('proj-c-e2e');
  await srcTask.selectOption('c1');
  await dstProject.selectOption('proj-a-e2e');
  await dstTask.selectOption('a1');
  await depType.selectOption('FS');
  await lagInput.fill('0');
  await lagBasis.selectOption('working');
  await button('Crear dependencia').click();
  await page.waitForSelector('.pf-banner-error:has-text("Ciclo global detectado")');
  const cycleText = await page.locator('.pf-banner-error').first().innerText();
  assert.ok(cycleText.includes('Ciclo global detectado'), cycleText);
  assert.ok(/Nave Industrial A|cimentación|Cimentación|Montaje|Pruebas|Arranque/i.test(cycleText), cycleText);
  assert.equal(db.portfolio.listExternalDependencies().length, 2, 'El enlace cíclico no debe persistirse');
  passed.push('reject-global-cycle-with-trace');

  // 4) Compute the multi-project plan.
  await button('Calcular plan multiproyecto').click();
  await page.waitForSelector('.pf-multi-summary');
  const summaryText = (await page.locator('.pf-multi-summary').innerText()).replace(/\s+/g, ' ');
  assert.ok(summaryText.includes('Factible'), summaryText);
  assert.ok(summaryText.includes('3 proyecto(s) · 15 tarea(s) · 2 enlace(s) activo(s) · 0 suspendido(s) · 0 obsoleto(s)/roto(s)'), summaryText);
  assert.equal(await page.locator('svg[aria-label="Línea temporal multiproyecto con ruta crítica"]').count(), 1);
  const chainTexts = await page.locator('.pf-chain-list li').allInnerTexts();
  assert.equal(chainTexts.length, 3, chainTexts.join(' | '));
  assert.ok(chainTexts.includes('Nave Industrial A · Cimentación → Instalaciones B · Montaje eléctrico → Instalaciones B · Pruebas de tensión'), chainTexts.join(' | '));
  assert.ok(chainTexts.includes('Nave Industrial A · Cimentación → Nave Industrial A · Estructura → Nave Industrial A · Acabados'), chainTexts.join(' | '));
  assert.ok(chainTexts.includes('Puesta en marcha C · Arranque'), chainTexts.join(' | '));
  passed.push('schedule-feasible-summary-chains');

  // Virtualized table: 12-row window, offset 0.
  let rows = await visibleRows(page);
  assert.equal(rows.length, 12, 'La ventana virtualizada debe mostrar 12 filas');
  assert.equal(await page.locator('.pf-vhead').count(), 1);
  const vtableFooter = page.locator('.pf-multi-block', { has: page.locator('.pf-vtable') }).locator('p.pf-small');
  assert.ok((await vtableFooter.innerText()).includes('Filas 1–12 de 15'), await vtableFooter.innerText());

  const rowA1 = rowByTask(rows, 'Nave Industrial A', 'Cimentación');
  assert.equal(rowA1[1], '2026-06-01 08:00 → 2026-06-02 17:00');
  assert.ok(rowA1[5].includes('Crítica'), rowA1[5]);
  assert.equal(rowA1[6], '2 enlace(s) Planificación directa', 'a1 conduce a a2 (interna) y a b1 (externa), sin enlaces entrantes');

  const rowRev = rowByTask(rows, 'Nave Industrial A', 'Revisión semanal');
  assert.equal(rowRev[1], '2026-06-03 08:00 → 2026-06-03 10:00', 'La recurrencia materializada conserva su identidad nominal');
  assert.equal(rowRev[5], '', 'La recurrencia no es crítica');
  assert.ok(rowRev[4].includes('22 h'), rowRev[4]);
  assert.ok(rowRev[6].startsWith('0 enlace(s)'), rowRev[6]);

  const rowA2 = rowByTask(rows, 'Nave Industrial A', 'Estructura');
  assert.equal(rowA2[1], '2026-06-03 08:00 → 2026-06-03 17:00');
  assert.ok(rowA2[6].includes('FS desde Nave Industrial A · Cimentación'), rowA2[6]);

  const rowB1 = rowByTask(rows, 'Instalaciones B', 'Montaje eléctrico');
  assert.equal(rowB1[1], '2026-06-02 11:00 → 2026-06-03 11:00', 'Huso America/New_York respetado');
  assert.ok(rowB1[5].includes('Crítica'), rowB1[5]);
  assert.ok(rowB1[6].includes('Externa FS desde Nave Industrial A · Cimentación'), rowB1[6]);

  const rowC2 = rowByTask(rows, 'Puesta en marcha C', 'Tarea auxiliar 2');
  assert.equal(rowC2[1], '2026-06-01 08:00 → 2026-06-01 12:00');
  assert.ok(rowC2[4].includes('1 d 4 h'), rowC2[4]);
  passed.push('virtual-table-first-window-and-cells');

  // Keyboard focus + scroll virtualization (offset 3 -> rows 4..15).
  const vscroll = page.locator('.pf-vscroll');
  await vscroll.focus();
  assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('pf-vscroll')), true, 'La tabla virtualizada debe ser enfocable');
  assert.equal(await page.locator('.pf-vscroll').getAttribute('tabindex'), '0');
  assert.equal(await page.locator('.pf-vscroll').getAttribute('aria-label'), 'Desplazar tabla de tareas (12 de 15 visibles)');
  await page.evaluate(() => {
    const el = document.querySelector('.pf-vscroll');
    el.scrollTop = 102;
    el.dispatchEvent(new Event('scroll'));
  });
  await page.waitForFunction(() => {
    const blocks = Array.from(document.querySelectorAll('.pf-multi-block'));
    const block = blocks.find((b) => b.querySelector('.pf-vtable'));
    return Boolean(block && /Filas 4–15 de 15/.test(block.textContent || ''));
  });
  rows = await visibleRows(page);
  assert.equal(rows.length, 12);
  assert.equal(rows.some((r) => r[0].includes('Nave Industrial A') && r[0].includes('Cimentación')), false, 'La primera fila debe salir de la ventana tras el desplazamiento');
  const rowA3 = rowByTask(rows, 'Nave Industrial A', 'Acabados');
  assert.equal(rowA3[1], '2026-06-04 08:00 → 2026-06-05 17:00', 'Tarea dividida: pausa laborable de 480 min entre el 3.er y 4.º tramo');
  assert.ok(rowA3[5].includes('Crítica'), rowA3[5]);
  assert.ok(rowA3[6].includes('FS desde Nave Industrial A · Estructura'), rowA3[6]);
  const rowB2 = rowByTask(rows, 'Instalaciones B', 'Pruebas de tensión');
  assert.equal(rowB2[1], '2026-06-03 11:00 → 2026-06-03 16:00');
  assert.ok(rowB2[5].includes('Crítica'), rowB2[5]);
  const rowC1 = rowByTask(rows, 'Puesta en marcha C', 'Arranque');
  assert.equal(rowC1[1], '2026-06-04 08:00 → 2026-06-04 17:00');
  assert.ok(rowC1[6].includes('Externa SS desde Instalaciones B · Pruebas de tensión'), rowC1[6]);
  passed.push('virtual-table-scroll-keyboard-focus');

  // Shifts.
  const shiftRows = await page.locator('.pf-shift-table tbody tr').evaluateAll((trs) => trs.map((tr) => Array.from(tr.querySelectorAll('td')).map((td) => (td.innerText || '').replace(/\s+/g, ' ').trim())));
  assert.equal(shiftRows.length, 3, JSON.stringify(shiftRows));
  const shiftC1 = shiftRows.find((r) => r[0] === 'Puesta en marcha C' && r[1] === 'Arranque');
  assert.ok(shiftC1, JSON.stringify(shiftRows));
  assert.equal(shiftC1[2], '2026-06-01 08:00');
  assert.equal(shiftC1[3], '2026-06-04 08:00');
  assert.equal(shiftC1[4], '+3 d');
  assert.equal(shiftC1[5], '+3 d');
  assert.ok(shiftC1[6].includes('Crítica'));
  const shiftB1 = shiftRows.find((r) => r[0] === 'Instalaciones B' && r[1] === 'Montaje eléctrico');
  assert.ok(shiftB1, JSON.stringify(shiftRows));
  assert.equal(shiftB1[2], '2026-06-01 08:00');
  assert.equal(shiftB1[3], '2026-06-02 11:00');
  assert.equal(shiftB1[4], '+1 d 3 h');
  assert.equal(shiftB1[5], '+1 d 18 h');
  const shiftB2 = shiftRows.find((r) => r[0] === 'Instalaciones B' && r[1] === 'Pruebas de tensión');
  assert.ok(shiftB2, JSON.stringify(shiftRows));
  assert.equal(shiftB2[2], '2026-06-02 08:00');
  assert.equal(shiftB2[3], '2026-06-03 11:00');
  assert.equal(shiftB2[4], '+1 d 3 h');
  assert.equal(shiftB2[5], '+1 d 4 h');
  passed.push('shifts-vs-standalone');

  // Economics chips (EUR only, exact minor units, no FX conversion).
  const moneyChips = await page.locator('.pf-money-chip').allInnerTexts();
  assert.equal(moneyChips.length, 1, moneyChips.join(' | '));
  assert.ok(moneyChips[0].includes('EUR'), moneyChips[0]);
  assert.ok(/1,00\s?€/.test(moneyChips[0]), moneyChips[0]);
  assert.ok(/1250,00\s?€/.test(moneyChips[0]), moneyChips[0]);
  passed.push('economics-eur-exact');

  // Server-side reference must agree with the rendered plan.
  const serverSchedule = db.portfolio.computeMultiProjectSchedule();
  assert.equal(serverSchedule.status, 'feasible');
  assert.equal(serverSchedule.timings.length, 15);
  assert.equal(serverSchedule.criticalChains.length, 3);
  assert.equal(serverSchedule.shifts.length, 3);

  // 5) Proposal #1: non-mutating.
  await button('Generar propuesta').click();
  await page.waitForSelector('.pf-proposal');
  let propTitle = await page.locator('.pf-proposal .pf-section-subtitle').innerText();
  const id1 = /\((prop-[0-9a-f-]{12})\)/.exec(propTitle)?.[1];
  assert.ok(id1, propTitle);
  let propText = (await page.locator('.pf-proposal').innerText()).replace(/\s+/g, ' ');
  assert.ok(propText.includes('Aplicable: sí'), propText);
  assert.ok(propText.includes('Actualizaciones propuestas: 2 proyecto(s)'), propText);
  assert.equal(await button('Aplicar coordinadamente').isEnabled(), true);
  assert.equal(db.getProjectState('proj-b-e2e').revision, 1, 'La propuesta no debe mutar ningún proyecto');
  assert.equal(db.getProjectState('proj-c-e2e').revision, 1);
  assert.equal(JSON.stringify(db.getProject('proj-b-e2e').professionalPlan), bPayloadBefore);
  passed.push('proposal-non-mutating');

  // 6) Structure change invalidates the proposal (stale banner, apply disabled).
  await tab('Proyectos').click();
  await page.waitForSelector('input[aria-label="Nombre de nueva cartera"]');
  await page.fill('input[aria-label="Nombre de nueva cartera"]', 'Cartera E2E 206B');
  await button('Crear cartera').click();
  await page.waitForSelector('.pf-tree-btn:has-text("Cartera E2E 206B")');
  assert.equal(db.portfolio.getStructureRevision(), 2);
  await tab('Plan multiproyecto').click();
  await page.waitForSelector('.pf-proposal .pf-banner-warn');
  assert.ok((await page.locator('.pf-proposal .pf-banner-warn').innerText()).includes('desactualizada'));
  assert.equal(await button('Aplicar coordinadamente').isDisabled(), true, 'Una propuesta obsoleta no debe poder aplicarse');
  await button('Generar propuesta').click();
  await page.waitForFunction((oldId) => {
    const h = document.querySelector('.pf-proposal .pf-section-subtitle');
    return Boolean(h && !(h.textContent || '').includes(oldId));
  }, id1);
  propTitle = await page.locator('.pf-proposal .pf-section-subtitle').innerText();
  const proposalId = /\((prop-[0-9a-f-]{12})\)/.exec(propTitle)?.[1];
  assert.ok(proposalId && proposalId !== id1, propTitle);
  assert.equal(await page.locator('.pf-proposal .pf-banner-warn').count(), 0);
  assert.equal(await button('Aplicar coordinadamente').isEnabled(), true);
  passed.push('stale-proposal-detected-and-regenerated');

  // 7) Ambiguous outcome: abort the first apply request; drafts must be recoverable in IndexedDB.
  let aborted = false;
  await page.route('**/api/portfolio/coordinated-transaction', async (route) => {
    if (route.request().method() === 'POST' && !aborted) {
      aborted = true;
      await route.abort();
      return;
    }
    await route.fallback();
  });
  await button('Aplicar coordinadamente').click();
  await page.waitForSelector('.pf-banner-error:has-text("No se pudo confirmar la aplicación coordinada")');
  assert.equal(aborted, true);
  assert.equal(db.getProjectState('proj-b-e2e').revision, 1, 'La petición abortada no debe haber mutado el proyecto');
  assert.equal(db.getProjectState('proj-c-e2e').revision, 1);
  assert.equal(db.portfolio.hasPendingCoordinatedUndo(), null);
  const draftsB = await draftsFor(page, 'proj-b-e2e');
  assert.equal(draftsB.length, 1, JSON.stringify(draftsB));
  assert.equal(draftsB[0].b1?.kind, 'SNET');
  assert.equal(draftsB[0].b1?.at, clockNY.parseLocal('2026-06-02T11:00'));
  const draftsC = await draftsFor(page, 'proj-c-e2e');
  assert.equal(draftsC.length, 1, JSON.stringify(draftsC));
  assert.equal(draftsC[0].c1?.kind, 'SNET');
  assert.equal(draftsC[0].c1?.at, clockMad.parseLocal('2026-06-04T08:00'));
  assert.equal(await button('Aplicar coordinadamente').isEnabled(), true, 'La propuesta debe seguir disponible para reintentar');
  passed.push('ambiguous-apply-keeps-recoverable-drafts');

  // 8) Retry the same coordinated operation: succeeds, clears drafts, keeps A untouched.
  await page.unroute('**/api/portfolio/coordinated-transaction');
  await button('Aplicar coordinadamente').click();
  await page.waitForSelector('.pf-banner-ok:has-text("Plan aplicado coordinadamente")');
  const stateB = db.getProjectState('proj-b-e2e');
  assert.equal(stateB.revision, 2, 'Un solo incremento de revisión tras el reintento');
  assert.equal(stateB.lineage, bLineage);
  const projB = db.getProject('proj-b-e2e');
  const b1 = projB.professionalPlan.tasks.find((t) => t.id === 'b1');
  const b2 = projB.professionalPlan.tasks.find((t) => t.id === 'b2');
  assert.equal(b1.constraint.kind, 'SNET');
  assert.equal(b1.constraint.at, clockNY.parseLocal('2026-06-02T11:00'));
  assert.equal(b2.constraint.kind, 'ASAP', 'La tarea sin enlace externo entrante no recibe restricción artificial');
  const stateC = db.getProjectState('proj-c-e2e');
  assert.equal(stateC.revision, 2);
  assert.equal(stateC.lineage, cLineage);
  const projC = db.getProject('proj-c-e2e');
  const c1 = projC.professionalPlan.tasks.find((t) => t.id === 'c1');
  assert.equal(c1.constraint.kind, 'SNET');
  assert.equal(c1.constraint.at, clockMad.parseLocal('2026-06-04T08:00'));
  const stateA = db.getProjectState('proj-a-e2e');
  assert.equal(stateA.revision, 1, 'El proyecto origen sin enlaces entrantes permanece intacto');
  const projA = db.getProject('proj-a-e2e');
  assert.deepEqual(projA.professionalPlan, savedA.professionalPlan, 'Las características v6 del proyecto A siguen intactas');
  assert.deepEqual(projA.management, savedA.management, 'La gestión económica y las líneas base permanecen intactas');
  assert.equal(projA.professionalPlan.series.length, 1);
  assert.equal(projA.professionalPlan.tasks.find((t) => t.id === 'a3').cuts.length, 1);
  assert.equal(projA.professionalPlan.tasks.find((t) => t.id === 'a2').assignments[0].contour.kind, 'ramp-up');
  assert.equal(projA.professionalPlan.resourceGroups.length, 1);
  assert.equal(projA.professionalPlan.resources[0].rate, 45);
  assert.equal((await draftsFor(page, 'proj-b-e2e')).length, 0, 'Los borradores deben limpiarse tras confirmar');
  assert.equal((await draftsFor(page, 'proj-c-e2e')).length, 0);
  const pending = db.portfolio.hasPendingCoordinatedUndo();
  assert.ok(pending, 'Debe quedar una operación coordinada reversible');
  assert.equal(pending.operationId, proposalId);
  assert.equal(pending.label, 'Planificación multiproyecto');
  const undoButton = page.locator('[aria-label="Deshacer plan coordinado"] button:has-text("Deshacer plan coordinado")');
  await undoButton.waitFor();
  passed.push('coordinated-apply-atomic-and-drafts-cleared');

  // 9) Coordinated undo restores both projects with a new revision.
  await undoButton.click();
  await page.waitForSelector('.pf-banner-ok:has-text("Plan coordinado deshecho")');
  const afterUndoB = db.getProjectState('proj-b-e2e');
  assert.equal(afterUndoB.revision, 3);
  assert.equal(afterUndoB.lastOperation, `undo:${proposalId}`);
  assert.equal(afterUndoB.lineage, bLineage);
  const undoneB = db.getProject('proj-b-e2e');
  assert.equal(undoneB.professionalPlan.tasks.find((t) => t.id === 'b1').constraint.kind, 'ASAP');
  assert.equal(JSON.stringify(undoneB.professionalPlan), bPayloadBefore, 'El plan de B debe volver exactamente al estado previo');
  const afterUndoC = db.getProjectState('proj-c-e2e');
  assert.equal(afterUndoC.revision, 3);
  assert.equal(afterUndoC.lineage, cLineage);
  assert.equal(db.getProject('proj-c-e2e').professionalPlan.tasks.find((t) => t.id === 'c1').constraint.kind, 'ASAP');
  assert.equal(db.getProjectState('proj-a-e2e').revision, 1);
  assert.equal(db.portfolio.hasPendingCoordinatedUndo(), null);
  await page.waitForFunction(() => {
    const group = document.querySelector('[aria-label="Deshacer plan coordinado"]');
    return Boolean(group && !group.querySelector('button') && /No hay operaciones coordinadas pendientes de deshacer/.test(group.textContent || ''));
  });
  passed.push('coordinated-undo-restores-and-audits');

  // 10) Recompute for the screenshots (light 1366x768, dark 1280x720).
  await button('Calcular plan multiproyecto').click();
  await page.waitForSelector('.pf-multi-summary');
  assert.ok((await page.locator('.pf-multi-summary').innerText()).includes('Factible'));
  await page.locator('.pf-multi-summary').scrollIntoViewIfNeeded();
  await page.waitForTimeout(150);
  await page.screenshot({ path: path.join(shotDir, 'multi-plan-light-1366.png'), fullPage: false });
  const lightOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(lightOverflow <= 2, `Desbordamiento horizontal en 1366×768: ${lightOverflow}px`);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  await page.waitForTimeout(200);
  await page.evaluate(() => { const s = document.querySelector('.pf-multi-summary'); if (s) s.scrollIntoView({ block: 'start' }); });
  await page.waitForTimeout(100);
  const darkOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(darkOverflow <= 2, `Desbordamiento horizontal en 1280×720: ${darkOverflow}px`);
  await page.screenshot({ path: path.join(shotDir, 'multi-plan-dark-1280.png'), fullPage: false });
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.evaluate(() => { delete document.documentElement.dataset.theme; });
  passed.push('screenshots-light-dark-responsive');

  // 11) Suspend / reactivate the persistent link through the UI.
  const depRow = (id) => page.locator(`.pf-ext-table tbody tr[data-dep-id="${id}"]`);
  await depRow(link1.id).locator(`button[aria-label="Suspender ${link1.id}"]`).click();
  await page.waitForSelector(`.pf-ext-table tbody tr[data-dep-id="${link1.id}"][data-dep-status="suspended"]`);
  assert.equal(db.portfolio.listExternalDependencies().find((d) => d.id === link1.id).status, 'suspended');
  assert.ok((await page.locator('.pf-multi-summary').count()) === 0 || (await page.locator('.pf-multi-summary').innerText()).includes('1 suspendido(s)'), 'Al suspender debe invalidarse el plan o reflejar el estado');
  await depRow(link1.id).locator(`button[aria-label="Reactivar ${link1.id}"]`).click();
  await page.waitForSelector(`.pf-ext-table tbody tr[data-dep-id="${link1.id}"][data-dep-status="valid"]`);
  assert.equal(db.portfolio.listExternalDependencies().find((d) => d.id === link1.id).status, 'valid');
  passed.push('suspend-reactivate-link');

  // 12) Replacing project C gives it a fresh lineage: reconcile -> stale -> reconfirm & reactivate.
  const cBefore = db.getProject('proj-c-e2e');
  assert.equal(db.deleteProject('proj-c-e2e'), true);
  const cReinserted = db.insertProject(cBefore);
  assert.notEqual(cReinserted.lineage, cLineage);
  // Without an explicit reconcile, the persisted status is still whatever the deletion left ('broken').
  await button('Reconciliar enlaces').click();
  await page.waitForSelector(`.pf-ext-table tbody tr[data-dep-id="${link2.id}"][data-dep-status="stale"]`);
  assert.ok((await page.locator('.pf-banner-warn').first().innerText()).includes('requieren atención'));
  const staleRowText = await depRow(link2.id).innerText();
  assert.ok(staleRowText.includes('Obsoleto'), staleRowText);
  const reconfirmBtn = depRow(link2.id).locator(`button[aria-label="Reactivar ${link2.id}"]`);
  assert.ok((await reconfirmBtn.innerText()).includes('Reconfirmar y reactivar'), await reconfirmBtn.innerText());
  await reconfirmBtn.click();
  await page.waitForSelector(`.pf-ext-table tbody tr[data-dep-id="${link2.id}"][data-dep-status="valid"]`);
  const reconciled = db.portfolio.listExternalDependencies().find((d) => d.id === link2.id);
  assert.equal(reconciled.status, 'valid');
  assert.equal(reconciled.targetProjectLineage, cReinserted.lineage, 'Al reconfirmar se adopta el linaje nuevo');
  assert.equal(reconciled.sourceProjectLineage, bLineage);
  assert.equal(db.portfolio.listExternalDependencies().find((d) => d.id === link1.id).status, 'valid');
  passed.push('stale-lineage-reconcile-and-reconfirm');

  // 13) Deleting project C again -> broken link, no reactivate action, delete with confirmation.
  assert.equal(db.deleteProject('proj-c-e2e'), true);
  await button('Reconciliar enlaces').click();
  await page.waitForSelector(`.pf-ext-table tbody tr[data-dep-id="${link2.id}"][data-dep-status="broken"]`);
  assert.equal(await depRow(link2.id).locator(`button[aria-label="Reactivar ${link2.id}"]`).count(), 0, 'Un enlace roto no se reactiva sin restaurar el proyecto');
  assert.ok((await depRow(link2.id).innerText()).includes('Roto'));
  page.once('dialog', (d) => d.accept());
  await depRow(link2.id).locator(`button[aria-label="Eliminar ${link2.id}"]`).click();
  await page.waitForFunction((id) => !document.querySelector(`.pf-ext-table tbody tr[data-dep-id="${id}"]`), link2.id);
  deps = db.portfolio.listExternalDependencies();
  assert.equal(deps.length, 1);
  assert.equal(deps[0].id, link1.id);
  passed.push('broken-link-visible-and-removable');

  assert.equal(errors.length, 0, `Errores de consola/página no esperados: ${errors.join(' | ')}`);
  console.log('E2E206B PASSED:', passed.length, 'checks', passed);
  console.log('SHOTS:', shotDir);
} finally {
  await browser.close();
  for (const app of apps) {
    app.server.close();
    try { app.db.close(); } catch { /* ignore */ }
  }
}
