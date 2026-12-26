import assert from 'node:assert/strict';
import fs from 'node:fs';
import { once } from 'node:events';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { createChronosApp } from '../dist-server/server/app.js';
import { createMinuteProject } from '../dist-server/engine/professional-conversion.js';
import { emptyMinuteTask } from '../dist-server/engine/professional-types.js';
import { scheduleProfessional } from '../dist-server/engine/professional-scheduler.js';
import { newManagement } from '../dist-server/engine/management-types.js';
import { captureEconomicBaseline, plannedAt } from '../dist-server/engine/management-economics.js';
import { exportMspdiXml } from '../dist-server/engine/mspdi.js';
import { previewSeries } from '../dist-server/engine/professional-recurrence.js';

const output = process.env.CHRONOS_E2E_OUTPUT;
assert.ok(output && path.isAbsolute(output) && process.env.CHRONOS_E2E_BROWSER);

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
page.on('pageerror', (e) => errors.push(e.message));
const button = (name) => page.getByRole('button', { name, exact: true });
const click = (name) => button(name).click();
const saved = () => page.locator('#save-status-indicator[data-state="saved"]').waitFor();
const waitRev = async (getFn, minRev) => {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (getFn().revision >= minRev) { await saved(); return; }
    await page.waitForTimeout(40);
  }
  throw new Error(`Timeout waiting for revision >= ${minRev} (got ${getFn().revision})`);
};
const shot = (name) => page.screenshot({ path: path.join(output, name), animations: 'disabled' });

const DAY = Date.UTC(2026, 0, 5, 0, 0) / 60000; // Mon 2026-01-05
const at = (h, m = 0) => DAY + h * 60 + m;

try {
  const [db, url] = await open('first');
  const [other, otherUrl] = await open('second');
  await page.route('**/*', (r) =>
    [url, otherUrl].includes(new URL(r.request().url()).origin) ? r.continue() : r.abort(),
  );

  // Seed a realistic project with split shift 08-12/13-17, economic rate change + fixed budget
  const project = createMinuteProject('Planificación con pausas', '2026-01-05T08:00', 'UTC');
  const p = project.professionalPlan;
  p.resources = [
    { id: 'r1', name: 'Consultora', kind: 'person', calendarId: null, capacityPct: 100, rate: 20, unit: '', availability: [] },
  ];
  p.tasks = [
    { ...emptyMinuteTask('t1', 'Implementación dividida', 180), assignments: [{ resourceId: 'r1', amount: 100 }] },
    emptyMinuteTask('t2', 'Revisión final', 60),
    emptyMinuteTask('mile', 'Hito entrega', 0),
  ];
  p.dependencies = [{ id: 'd1', predecessorId: 't1', successorId: 't2', type: 'FS', lag: 0, basis: 'working' }];
  const mgmt = newManagement(p.start, 'EUR');
  mgmt.rates = [
    { resourceId: 'r1', from: at(0), amount: 2000, source: 'Tarifa A' },
    { resourceId: 'r1', from: at(10), amount: 3000, source: 'Tarifa B' },
  ];
  mgmt.budgets = [{ taskId: 't1', fixed: 500, total: 9000, source: 'Presupuesto inicial' }];

  const original = db.insertProject({ ...project, modelVersion: 4, management: mgmt });
  const get = () => db.getProject(original.id);
  const plan = () => get().professionalPlan;

  await page.goto(url + '/plan');
  await page.getByRole('heading', { name: project.name }).waitFor();
  await click('Profesional');
  await page.locator('[data-task-id="t1"] .row-select').click();

  // 1. Preview split at 1280x720 without mutating DB
  await page.setViewportSize({ width: 1280, height: 720 });
  const splitPanel = page.getByRole('region', { name: 'División temporal y pausas' });
  await splitPanel.waitFor();
  await splitPanel.getByLabel('Cortar tras (min efectivos)').fill('60');
  await splitPanel.getByLabel('Base de pausa').selectOption('elapsed');
  await splitPanel.getByLabel('Duración de la pausa (min)').fill('60');
  await splitPanel.getByLabel('Motivo (opcional)').fill('Espera de aprobación');
  await splitPanel.getByRole('button', { name: 'Revisar división', exact: true }).click();
  await page.getByRole('region', { name: 'Vista previa de división' }).waitFor();
  assert.equal(get().revision, 1, 'preview must not mutate DB');
  assert.equal(plan().engine, 'working-minutes/v1', 'preview must not promote engine');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'no horizontal overflow at 1280x720');
  await page.getByRole('region', { name: 'Vista previa de división' }).scrollIntoViewIfNeeded();
  await shot('chr204c-1280x720-inspector-preview.png');

  // 2. Confirm split -> promotes to working-minutes/v4, renders .bar-seg & .bar-pause distinct from .nw-band
  const revBeforeConfirm = get().revision;
  await page.getByRole('button', { name: 'Confirmar división', exact: true }).click();
  await waitRev(get, revBeforeConfirm + 1);
  assert.equal(plan().engine, 'working-minutes/v4');
  assert.equal(plan().tasks.find((t) => t.id === 't1').cuts.length, 1);
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.locator('[data-task-id="t1"] .bar-split').waitFor();
  assert.equal(await page.locator('[data-task-id="t1"] .bar-seg').count(), 2);
  assert.equal(await page.locator('[data-task-id="t1"] .bar-pause').count(), 1);
  const pauseText = await page.locator('[data-task-id="t1"] .bar-pause').getAttribute('aria-label');
  assert.ok(pauseText.includes('Espera de aprobación'), 'pause aria-label must include reason');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'no horizontal overflow at 1366x768');
  await page.getByLabel('Escala', { exact: true }).selectOption('hour');
  await page.locator('.plan-grid').scrollIntoViewIfNeeded();
  await page.evaluate(() => window.scrollTo(0, 0));
  await shot('chr204c-1366x768-split-gantt.png');
  await page.getByLabel('Escala', { exact: true }).selectOption('day');
  passed.push('División temporal previsualizada, confirmada y renderizada con .bar-seg/.bar-pause distintos');

  // 3. Edit pause inline & test Escape cancellation on drag
  const revBeforeEdit1 = get().revision;
  await splitPanel.getByRole('button', { name: 'Editar', exact: true }).click();
  const editForm = splitPanel.locator('.split-edit-row');
  await editForm.getByLabel('Motivo').fill('Espera actualizada');
  await editForm.getByLabel('Duración (min)').fill('120');
  await editForm.getByRole('button', { name: 'Guardar pausa', exact: true }).click();
  await waitRev(get, revBeforeEdit1 + 1);
  assert.equal(plan().tasks.find((t) => t.id === 't1').cuts[0].gap.minutes, 120);

  // Switch to resumeNotBefore (expired) -> warning visible
  const revBeforeEdit2 = get().revision;
  await splitPanel.getByRole('button', { name: 'Editar', exact: true }).click();
  await editForm.getByLabel('Base').selectOption('resumeNotBefore');
  await editForm.locator('input[name="resumeAt"]').fill('2026-01-05T08:15');
  await editForm.getByRole('button', { name: 'Guardar pausa', exact: true }).click();
  await waitRev(get, revBeforeEdit2 + 1);
  await page.locator('[data-task-id="t1"] .bar-pause.pause-expired').waitFor();

  // Drag first segment & cancel with Escape -> revision unchanged
  const revBeforeDrag = get().revision;
  const segBox = await page.locator('[data-task-id="t1"] .bar-seg').first().boundingBox();
  await page.mouse.move(segBox.x + segBox.width / 2, segBox.y + segBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(segBox.x + segBox.width / 2 + 40, segBox.y + segBox.height / 2, { steps: 3 });
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await page.waitForTimeout(150);
  assert.equal(get().revision, revBeforeDrag, 'Escape must cancel split drag without saving');
  passed.push('Edición de pausa, resumeNotBefore vencida y cancelación de arrastre con Escape');

  // 4. Undo / Redo + save/reopen SQLite + JSON export/import + MSPDI explicit warning
  const revUndo1 = get().revision;
  await click('↶ Deshacer');
  await waitRev(get, revUndo1 + 1);
  assert.equal(plan().tasks.find((t) => t.id === 't1').cuts[0].gap.basis, 'elapsed');
  const revRedo1 = get().revision;
  await click('↷ Rehacer');
  await waitRev(get, revRedo1 + 1);
  assert.equal(plan().tasks.find((t) => t.id === 't1').cuts[0].gap.basis, 'resumeNotBefore');

  // Capture economic baseline & verify PV flat during pause (using elapsed 120 min)
  const revUndo2 = get().revision;
  await click('↶ Deshacer'); // back to elapsed 120
  await waitRev(get, revUndo2 + 1);
  const snapProject = get();
  const baseObj = captureEconomicBaseline(
    snapProject.professionalPlan,
    snapProject.management,
    scheduleProfessional(snapProject.professionalPlan),
    'eb-e2e',
    'Base pausa',
    new Date().toISOString(),
  );
  const t1Entry = baseObj.entries.find((e) => e.taskId === 't1');
  assert.equal(plannedAt(t1Entry, at(9, 0)), 3000);
  assert.equal(plannedAt(t1Entry, at(9, 45)), 3000);

  const xml = exportMspdiXml(snapProject);
  assert.ok(xml.compatibility.warnings.some((w) => w.includes('dividida')));
  fs.writeFileSync(path.join(output, '12-split.xml'), xml.xml);

  // Reload from SQLite
  await page.reload();
  await page.getByRole('heading', { name: project.name }).waitFor();
  await page.locator('[data-task-id="t1"] .bar-split').waitFor();
  passed.push('Deshacer/rehacer, PV plano en pausa, aviso MSPDI y recarga persistente SQLite');

  // 5. Recurrence + split on occurrence preserves ID & nominal
  const recBase = createMinuteProject('Serie dividida', '2026-01-05T08:00', 'UTC');
  const recCreated = previewSeries(recBase.professionalPlan, {
    scope: 'create',
    template: { title: 'Control', duration: 120, owner: '', assignments: [], basis: 'working', calendarId: null },
    rule: {
      start: '2026-01-05T09:00', frequency: 'daily', interval: 1, weekdays: [],
      ordinal: null, day: 5, count: 2, until: null, add: [], exclude: [], fold: 'earlier', policy: 'next',
    },
    reset: false,
  });
  const recProj = db.insertProject({ ...recBase, professionalPlan: recCreated.plan });
  const occId = recCreated.series.slots[0].id;
  const occNominal = recCreated.series.slots[0].nominal;
  await page.goto(url);
  await page.getByLabel(/^Proyecto activo/).selectOption(recProj.id);
  await page.goto(url + '/plan');
  await click('Expandir Control');
  await page.locator(`[data-task-id="${occId}"] .row-select`).click();
  await splitPanel.getByLabel('Cortar tras (min efectivos)').fill('60');
  await splitPanel.getByLabel('Base de pausa').selectOption('working');
  await splitPanel.getByLabel('Duración de la pausa (min)').fill('60');
  await splitPanel.getByRole('button', { name: 'Revisar división', exact: true }).click();
  const revRec = db.getProject(recProj.id).revision;
  await page.getByRole('button', { name: 'Confirmar división', exact: true }).click();
  await waitRev(() => db.getProject(recProj.id), revRec + 1);
  const afterRec = db.getProject(recProj.id).professionalPlan;
  assert.equal(afterRec.engine, 'working-minutes/v4');
  assert.equal(afterRec.series[0].slots[0].id, occId);
  assert.equal(afterRec.series[0].slots[0].nominal, occNominal);
  await shot('chr204c-1366x768-series-split.png');
  passed.push('Ocurrencia recurrente dividida conserva ID y fecha nominal');

  // 6. Export JSON -> Import into clean second server
  const [download] = await Promise.all([page.waitForEvent('download'), click('Exportar JSON')]);
  const jsonFile = path.join(output, 'split-series.json');
  await download.saveAs(jsonFile);
  await page.goto(otherUrl + '/importar');
  await page.locator('input[type=file]').setInputFiles(jsonFile);
  await click('Confirmar apertura');
  await page.getByRole('heading', { name: recProj.name }).waitFor();
  assert.deepEqual(other.getProject(other.listProjects()[0].id).professionalPlan, afterRec);

  // 7. Join all pauses demotes engine v4 -> v3
  await page.goto(otherUrl + '/plan');
  await click('Expandir Control');
  await page.locator(`[data-task-id="${occId}"] .row-select`).click();
  const otherProjId = other.listProjects()[0].id;
  const revJoin = other.getProject(otherProjId).revision;
  page.once('dialog', (d) => d.accept());
  await splitPanel.getByRole('button', { name: 'Eliminar todas las pausas', exact: true }).click();
  await waitRev(() => other.getProject(otherProjId), revJoin + 1);
  assert.equal(other.getProject(otherProjId).professionalPlan.engine, 'working-minutes/v3');
  passed.push('Exportación/importación JSON y degradación automática v4 -> v3 al unir pausas');

  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ passed, errors }));
} catch (err) {
  await shot('chr204c-failed.png');
  console.error({ passed, errors });
  throw err;
} finally {
  await browser.close();
  for (const app of apps) {
    await new Promise((r) => app.server.close(r));
    app.backups?.stop();
    app.db.close();
  }
}
