import assert from 'node:assert/strict';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { importMspdiProject } from '../dist-server/engine/mspdi.js';
import { scheduleProfessional } from '../dist-server/engine/professional-scheduler.js';
import { validateProjectPayload } from '../dist-server/engine/validation.js';

// The synthetic editor fixture uses unique titles. Native IDs need not survive XML.
export function verifyEditedPlan(xml, original) {
  const plan = original.professionalPlan;
  const { project, schedule } = importMspdiProject(xml, { timeZone: plan.timeZone, confirmedTimeZone: true });
  const checked = validateProjectPayload(project);
  assert.ok(checked.ok, checked.errors?.join(' '));
  const result = project.professionalPlan;
  const expected = scheduleProfessional(plan);
  const title = (p, id) => p.tasks.find(t => t.id === id)?.title;
  const edges = p => p.dependencies.map(d =>
    [title(p, d.predecessorId), title(p, d.successorId), d.type, d.lag, d.basis]).sort();
  assert.deepEqual(new Set(plan.dependencies.map(d => d.type)), new Set(['FS','SS','FF','SF']));
  assert.deepEqual(edges(result), edges(plan));
  assert.equal(result.tasks.length, 10);
  assert.equal(schedule.valid, true);
  assert.equal(schedule.finish, expected.finish);
  for (const task of plan.tasks) {
    const restored = result.tasks.find(t => t.title === task.title);
    assert.ok(restored, task.title);
    assert.equal(title(result, restored.parentId), title(plan, task.parentId));
    const a = expected.byTask.get(task.id);
    const b = schedule.byTask.get(restored.id);
    assert.deepEqual([b.start, b.end, b.workingMinutes], [a.start, a.end, a.workingMinutes], task.title);
    const assignments = (p, t) => t.assignments.map(x => [p.resources.find(r => r.id === x.resourceId)?.name, x.amount]);
    assert.deepEqual(assignments(result, restored), assignments(plan, task));
    assert.deepEqual(restored.constraint, task.constraint);
    const historical = original.management.baselines[0].entries.find(e => e.taskId === task.id);
    const row = result.baseline.entries.find(e => e.taskId === restored.id);
    if (!historical) assert.equal(row, undefined);
    else {
      if (historical.work > 0) assert.equal(row.imported.work, historical.work);
      assert.deepEqual([row.start, row.end, row.imported.budget, row.imported.duration],
        [historical.start, historical.end, historical.budget, historical.working], task.title);
    }
  }
  assert.equal(project.management.baselines.length, 0);
  assert.equal(result.calendars[0].name, plan.calendars[0].name);
  assert.deepEqual(result.calendars[0].week, plan.calendars[0].week);
  assert.deepEqual(result.calendars[0].exceptions.map(e => e.date), ['2026-11-11']);
  assert.equal(result.resources[0].name, 'Ana');
  assert.equal(result.resources[0].calendarId, result.calendarId);
  assert.deepEqual(project.management.rates.map(r => [Math.max(r.from, plan.start), r.amount]),
    original.management.rates.map(r => [r.from, r.amount]));
  const first = result.tasks.find(t => t.title === 'Replanteo inicial');
  const budget = project.management.budgets.find(b => b.taskId === first.id);
  assert.equal(budget.total, 60000);
  assert.equal(budget.fixed, 40000);
  assert.equal(project.management.execution.find(e => e.taskId === first.id && e.kind === 'cost').amount, 8000);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const original = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  assert.ok(process.argv.length >= 4);
  for (const path of process.argv.slice(3)) {
    verifyEditedPlan(fs.readFileSync(path, 'utf8'), original);
    console.log('OK', path);
  }
}
