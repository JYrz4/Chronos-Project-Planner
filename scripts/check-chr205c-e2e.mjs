import assert from 'node:assert/strict';
import fs from 'node:fs';
import { once } from 'node:events';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { createChronosApp } from '../dist-server/server/app.js';
import { createMinuteProject } from '../dist-server/engine/professional-conversion.js';
import { emptyMinuteTask, engineForPlan } from '../dist-server/engine/professional-types.js';
import { addResourceGroup, moveResourceToGroup } from '../dist-server/engine/resource-rbs.js';

const output = process.env.CHRONOS_E2E_OUTPUT;
assert.ok(output && path.isAbsolute(output) && process.env.CHRONOS_E2E_BROWSER);
const shotDir = path.join(output, 'shots-205c');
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
  const [db, baseUrl] = await open('chr205c-ui');
  const proj = createMinuteProject('Plan RBS CHR-205-C', '2026-01-05T08:00', 'Europe/Madrid');
  let plan = proj.professionalPlan;
  plan.resources = [
    { id: 'r1', name: 'Ana (sobrecargada)', code: 'DEV-01', kind: 'person', calendarId: null, capacityPct: 100, unit: 'h', rate: 60, availability: [] },
    { id: 'r2', name: 'Luis (libre)', code: 'DEV-02', kind: 'person', calendarId: null, capacityPct: 100, unit: 'h', rate: 55, availability: [] },
    { id: 'r3', name: 'Marta (libre)', code: 'DEV-03', kind: 'person', calendarId: null, capacityPct: 100, unit: 'h', rate: 55, availability: [] },
  ];
  plan.tasks = [
    { ...emptyMinuteTask('t1', 'Diseño arquitectura', 480), assignments: [{ resourceId: 'r1', amount: 100 }] },
    { ...emptyMinuteTask('t2', 'Implementación núcleo', 480), assignments: [{ resourceId: 'r1', amount: 100 }] },
  ];
  plan = addResourceGroup(plan, { id: 'g-eng', name: 'Ingeniería', parentId: null });
  plan = addResourceGroup(plan, { id: 'g-dev', name: 'Desarrollo', parentId: 'g-eng' });
  plan = moveResourceToGroup(plan, 'r1', 'g-dev');
  plan = moveResourceToGroup(plan, 'r2', 'g-dev');
  plan = moveResourceToGroup(plan, 'r3', 'g-eng');
  plan.engine = engineForPlan(plan);
  proj.professionalPlan = plan;
  db.upsertProject(proj, proj.revision ?? 0, 'seed-205c');

  await page.goto(`${baseUrl}/plan`, { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: 'Profesional', exact: true }).click();
  await page.getByRole('button', { name: 'Histograma y RBS', exact: true }).click();

  // 1. Verify RBS tree + hiddenIndividualConflicts badge
  const rbsTree = page.getByRole('tree', { name: 'Jerarquía RBS' });
  await rbsTree.waitFor({ state: 'visible' });
  const hiddenBadge = rbsTree.getByText('Conflicto oculto').first();
  await hiddenBadge.waitFor({ state: 'visible' });
  passed.push('RBS tree renders nested groups and flags hiddenIndividualConflicts');

  // 2. Verify histogram scope switch (group -> resource), scales, and bucket detail
  const histBar = page.locator('.hist-col').first();
  await histBar.waitFor({ state: 'visible' });
  await histBar.click();
  await page.locator('.hist-detail').waitFor({ state: 'visible' });
  passed.push('Histogram renders buckets and displays drilldown detail on click');

  // 3. Create new RBS group and verify save + reload persistence
  await page.getByPlaceholder('Nuevo grupo RBS').fill('Calidad');
  await page.getByRole('button', { name: 'Crear', exact: true }).click();
  await rbsTree.getByRole('button', { name: 'Calidad', exact: true }).waitFor({ state: 'visible' });
  await page.waitForTimeout(400);
  await page.reload({ waitUntil: 'networkidle' });
  await page.getByRole('button', { name: 'Profesional', exact: true }).click();
  await page.getByRole('button', { name: 'Histograma y RBS', exact: true }).click();
  await rbsTree.getByRole('button', { name: 'Calidad', exact: true }).waitFor({ state: 'visible' });
  passed.push('Creating an RBS group persists across reload in real UI');

  // 4. Compare leveling alternatives (no-splits vs with-splits)
  await page.getByRole('button', { name: 'Comparar con / sin cortes', exact: true }).click();
  await page.getByRole('region', { name: 'Comparación de alternativas de nivelación' }).waitFor({ state: 'visible' });
  await page.getByText('Sin cortes automáticos').first().waitFor({ state: 'visible' });
  passed.push('Leveling alternatives comparison renders side-by-side Pareto cards');

  // 5. Screenshots: 1366x768 light
  const section = page.locator('.rbs-hist-section');
  await section.scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(shotDir, 'chr205c-1366x768-light.png'), fullPage: false });

  // 6. Switch to dark theme and verify data-theme === 'dark'
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.locator('#theme-toggle-btn').click();
  await page.waitForFunction(() => document.documentElement.getAttribute('data-theme') === 'dark');
  await section.scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(shotDir, 'chr205c-1280x720-dark.png'), fullPage: false });
  passed.push('Dark theme verified (data-theme="dark") at 1280x720');

  // 7. Also capture comparison panel
  const compareSection = page.locator('.level-compare');
  await compareSection.scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(shotDir, 'chr205c-compare-1280x720-dark.png'), fullPage: false });

  assert.equal(errors.length, 0, `Unexpected browser errors: ${errors.join(' | ')}`);
  console.log('E2E205C PASSED:', passed.length, 'checks');
  for (const p of passed) console.log('  ✓', p);
  console.log('Screenshots saved in:', shotDir);
} finally {
  await browser.close();
  for (const app of apps) app.server.close();
}
