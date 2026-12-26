// CHR-206-C E2E: real Chromium test of shared pools, RBS, explicit resource links,
// global shared capacity analytics, async leveling job, atomic coordinated apply,
// coordinated undo, and responsive screenshots (1366x768 light & 1280x720 dark).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { once } from 'node:events';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { createChronosApp } from '../dist-server/server/app.js';
import { createMinuteProject } from '../dist-server/engine/professional-conversion.js';
import { emptyMinuteTask } from '../dist-server/engine/professional-types.js';
import { validateProjectPayload } from '../dist-server/engine/validation.js';

const output = process.env.CHRONOS_E2E_OUTPUT;
assert.ok(output && path.isAbsolute(output) && process.env.CHRONOS_E2E_BROWSER);

const START = Date.UTC(2026, 0, 5, 8, 0, 0) / 60_000;
const cal8 = {
  id: 'cal8',
  name: 'Jornada 8h',
  week: [[], [{ start: 480, end: 960 }], [{ start: 480, end: 960 }], [{ start: 480, end: 960 }], [{ start: 480, end: 960 }], [{ start: 480, end: 960 }], []],
  exceptions: [],
};

function seedProject(id, name, resId, resName, taskId, taskTitle, priority) {
  const base = createMinuteProject(name, '2026-01-05T08:00', 'UTC');
  const candidate = {
    ...base,
    id,
    modelVersion: 3,
    professionalPlan: {
      ...base.professionalPlan,
      engine: 'working-minutes/v1',
      start: START,
      calendarId: 'cal8',
      calendars: [cal8],
      resources: [{ id: resId, name: resName, kind: 'person', calendarId: null, capacityPct: 100, rate: 50, unit: '', availability: [] }],
      tasks: [{ ...emptyMinuteTask(taskId, taskTitle, 480), priority, assignments: [{ resourceId: resId, amount: 100 }] }],
      dependencies: [],
    },
  };
  const checked = validateProjectPayload(candidate);
  assert.ok(checked.ok, checked.ok ? '' : checked.errors.join(' '));
  return checked.project;
}

const app = createChronosApp({
  dbPath: path.join(output, 'chr206c.sqlite'),
  backupDir: null,
});
app.server.listen(0, '127.0.0.1');
await once(app.server, 'listening');
const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

const browser = await chromium.launch({
  executablePath: process.env.CHRONOS_E2E_BROWSER,
  headless: true,
  args: ['--disable-gpu', '--disable-background-networking', '--disable-sync', '--no-first-run'],
});
const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
page.setDefaultTimeout(15000);
const errors = [];
const passed = [];
page.on('pageerror', (e) => errors.push(e.message));
const shot = (name) => page.screenshot({ path: path.join(output, name), animations: 'disabled' });

try {
  await page.route('**/*', (r) => new URL(r.request().url()).origin === baseUrl ? r.continue() : r.abort());

  // Seed portfolio + 2 contending projects
  const p1 = app.db.insertProject(seedProject('p1', 'Alfa Ingeniería', 'r1', 'Ana', 't1', 'Fase Alfa', 90));
  const p2 = app.db.insertProject(seedProject('p2', 'Beta Ingeniería', 'r2', 'Ana', 't2', 'Fase Beta', 20));
  const pf = app.db.portfolio.createPortfolio({ name: 'Cartera Ingeniería', currency: 'EUR', priority: 100 });
  assert.ok(pf.ok);
  app.db.portfolio.upsertMembership({ projectId: p1.id, portfolioId: pf.data.portfolio.id, organizationalPriority: 900, levelingPriority: 900 });
  app.db.portfolio.upsertMembership({ projectId: p2.id, portfolioId: pf.data.portfolio.id, organizationalPriority: 200, levelingPriority: 200 });

  await page.goto(`${baseUrl}/cartera`);
  await page.getByRole('heading', { name: 'Carteras y programas' }).waitFor();
  await page.getByRole('tab', { name: 'Recursos compartidos' }).click();
  await page.getByRole('heading', { name: 'Pools de recursos compartidos' }).waitFor();

  // 1. Create shared pool, RBS group, and shared resource
  await page.getByLabel('Nombre del pool').fill('Pool Global');
  await page.getByRole('button', { name: 'Crear pool', exact: true }).click();
  await page.getByRole('heading', { name: /Pool Global · Grupos RBS/ }).waitFor();

  await page.getByLabel('Nombre de grupo RBS').fill('Arquitectura');
  await page.getByRole('button', { name: 'Añadir grupo RBS', exact: true }).click();
  await page.getByText('Grupos RBS:').waitFor();

  await page.getByLabel('Nombre de recurso compartido').fill('Ana Principal');
  await page.getByRole('button', { name: 'Crear recurso compartido', exact: true }).click();
  try {
    await page.getByRole('cell', { name: /Ana Principal/ }).first().waitFor({ timeout: 5000 });
  } catch (err) {
    console.error('[diag]', await page.locator('.pf-pools').innerText());
    throw err;
  }
  passed.push('alta de pool, grupo RBS y recurso compartido desde UI');

  // 2. Explicitly link both project local resources to the shared resource
  await page.getByLabel('Proyecto a enlazar').selectOption('p1');
  await page.getByLabel('Recurso local', { exact: true }).selectOption('r1');
  await page.getByRole('button', { name: 'Enlazar', exact: true }).click();
  await page.getByRole('cell', { name: 'Alfa Ingeniería' }).waitFor();

  await page.getByLabel('Proyecto a enlazar').selectOption('p2');
  await page.getByLabel('Recurso local', { exact: true }).selectOption('r2');
  await page.getByRole('button', { name: 'Enlazar', exact: true }).click();
  await page.getByRole('cell', { name: 'Beta Ingeniería' }).waitFor();
  passed.push('enlaces explícitos de dos proyectos al mismo recurso compartido');

  // 3. Global capacity analytics detects overload
  await page.getByRole('button', { name: 'Calcular capacidad global', exact: true }).click();
  await page.getByText('Sobreasignación detectada').waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'no horizontal overflow at 1366x768');
  await shot('chr206c-1366x768-pool-overload.png');
  passed.push('analítica global muestra sobreasignación y conflictos por proyecto/tarea');

  // 4. Async global leveling job -> feasible proposal -> coordinated atomic apply
  await page.getByRole('button', { name: 'Nivelar recursos compartidos', exact: true }).click();
  const resultBox = page.getByRole('region', { name: 'Resultado de nivelación global' });
  await resultBox.waitFor({ timeout: 20000 });
  const resultText = await resultBox.textContent();
  assert.ok(resultText && resultText.includes('verified-feasible'), `unexpected result: ${resultText}`);
  await resultBox.scrollIntoViewIfNeeded();
  await shot('chr206c-1366x768-leveling-proposal.png');

  await page.getByRole('button', { name: 'Aplicar nivelación coordinadamente', exact: true }).click();
  await page.getByText(/Nivelación aplicada atómicamente/).waitFor();
  await page.getByText('Sin sobreasignación compartida').waitFor();
  passed.push('nivelación global en segundo plano y aplicación atómica verificada');

  // 5. Responsive check at 1280x720 + dark theme + coordinated undo
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.getByRole('button', { name: /Oscuro/i }).click().catch(() => {});
  await page.waitForTimeout(100);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'no horizontal overflow at 1280x720');
  await shot('chr206c-1280x720-applied.png');

  const undoRes = app.db.portfolio.undoLastCoordinatedOperation();
  assert.equal(undoRes.ok, true, 'coordinated undo should revert global leveling');
  await page.getByRole('button', { name: 'Calcular capacidad global', exact: true }).click();
  await page.getByText('Sobreasignación detectada').waitFor();
  passed.push('deshacer coordinado restaura estado original con sobreasignación');

  assert.deepEqual(errors, [], `pageerrors: ${errors.join(' | ')}`);
  console.log(JSON.stringify({ ok: true, passed }, null, 2));
} finally {
  await browser.close();
  app.server.closeAllConnections?.();
  await new Promise((r) => app.server.close(r));
  await app.levelingJobs.dispose();
  app.backups?.stop();
  app.db.close();
}
