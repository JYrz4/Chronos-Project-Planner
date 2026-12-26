import assert from 'node:assert/strict';
import fs from 'node:fs';
import { once } from 'node:events';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { createChronosApp } from '../dist-server/server/app.js';
import { createQuickGanttProject } from '../dist-server/engine/demoData.js';
import { createMinuteProject } from '../dist-server/engine/professional-conversion.js';

const output = process.env.CHRONOS_E2E_OUTPUT;
assert.ok(output && path.isAbsolute(output) && process.env.CHRONOS_E2E_BROWSER);
const shotDir = path.join(output, 'shots-206a');
fs.mkdirSync(shotDir, { recursive: true });

const apps = [];
const passed = [];
const errors = [];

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

const browser = await chromium.launch({
  executablePath: process.env.CHRONOS_E2E_BROWSER,
  headless: true,
  args: ['--disable-gpu', '--disable-background-networking', '--disable-sync', '--no-first-run'],
});
const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
page.setDefaultTimeout(15000);
page.on('pageerror', (e) => { console.error('[pageerror]', e.message); errors.push(e.message); });
page.on('console', (m) => { if (m.type() === 'error') { console.error('[console.error]', m.text()); errors.push(m.text()); } });

try {
  const [db, baseUrl] = await open('chr206a-ui');

  const pV6 = createMinuteProject('Plan Profesional V6', '2026-06-01T08:00', 'Europe/Madrid');
  const savedV6 = db.upsertProject({ ...pV6, id: 'proj-v6-e2e' });
  const v6Before = JSON.stringify(db.getProject(savedV6.id));

  const pA = createQuickGanttProject('Proyecto Alfa', '2026-05-01', [
    { title: 'Diseño', durationDays: 5 },
    { title: 'Obra', durationDays: 12, sequential: true },
  ]);
  db.upsertProject({ ...pA, id: 'proj-alfa-e2e', name: 'Proyecto Alfa' });

  const pSim = createQuickGanttProject('Simulación Beta', '2026-05-15', [
    { title: 'Escenario', durationDays: 8 },
  ]);
  db.upsertProject({ ...pSim, id: 'proj-sim-e2e', name: 'Simulación Beta', category: 'simulation' });

  await page.goto(`${baseUrl}/cartera`, { waitUntil: 'networkidle' });
  await page.waitForSelector('h1:has-text("Carteras y programas")');
  passed.push('render-cartera-1366x768');

  // Create portfolio via UI
  await page.fill('input[aria-label="Nombre de nueva cartera"]', 'Transformación 2027');
  await page.click('button:has-text("Crear cartera")');
  await page.waitForSelector('.pf-tree-btn:has-text("Transformación 2027")');
  const tree1 = db.portfolio.getTree();
  assert.equal(tree1.portfolios.length, 1);
  assert.equal(tree1.portfolios[0].name, 'Transformación 2027');
  passed.push('create-portfolio-persisted');

  // Create program via UI
  await page.fill('input[aria-label="Nombre de nuevo programa"]', 'Infraestructura');
  await page.click('button:has-text("Crear programa")');
  await page.waitForSelector('.pf-tree-btn:has-text("Infraestructura")');
  const tree2 = db.portfolio.getTree();
  assert.equal(tree2.programs.length, 1);
  assert.equal(tree2.programs[0].name, 'Infraestructura');
  passed.push('create-program-persisted');

  // Assign the v6 project to the portfolio via UI select and verify v6 payload stays untouched
  const v6Row = page.locator('tbody tr', { hasText: 'Plan Profesional V6' });
  await v6Row.locator('select[aria-label="Asignar cartera"]').selectOption(tree1.portfolios[0].id);
  await page.waitForSelector('.pf-banner-ok');
  const v6After = JSON.stringify(db.getProject(savedV6.id));
  assert.equal(v6After, v6Before, 'Vincular un proyecto no debe mutar su plan, revisión ni linaje');
  passed.push('assign-project-preserves-v6');

  // Reload to prove SQLite persistence
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.pf-tree-btn:has-text("Transformación 2027")');
  await page.waitForSelector('.pf-tree-btn:has-text("Infraestructura")');
  passed.push('reload-persistence');

  // Timeline tab
  await page.click('button[role="tab"]:has-text("Línea temporal")');
  await page.waitForSelector('svg[aria-label="Línea temporal individual de proyectos"]');
  const timelineNote = await page.locator('.pf-timeline-note').textContent();
  assert.ok(timelineNote?.includes('sin ruta crítica inter-proyecto'));
  await page.screenshot({ path: path.join(shotDir, 'timeline-light-1366.png'), fullPage: false });
  passed.push('timeline-individual-svg');

  // History tab
  await page.click('button[role="tab"]:has-text("Historial")');
  await page.waitForSelector('.pf-history-item');
  passed.push('history-audit-visible');

  // Return to overview, test 1280x720 + dark mode
  await page.click('button[role="tab"]:has-text("Proyectos")');
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  await page.waitForTimeout(150);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(overflow <= 2, `Desbordamiento horizontal en 1280×720: ${overflow}px`);
  await page.screenshot({ path: path.join(shotDir, 'overview-dark-1280.png'), fullPage: false });
  passed.push('responsive-dark-1280x720');

  assert.equal(errors.length, 0, `Errores de consola/página: ${errors.join(' | ')}`);
  console.log('E2E206A PASSED:', passed.length, 'checks', passed);
} finally {
  await browser.close();
  for (const app of apps) {
    app.server.close();
    try { app.db.close(); } catch { /* ignore */ }
  }
}
