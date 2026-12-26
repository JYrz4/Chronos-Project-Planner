import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyzeMinuteLoad, editTaskQuantity, isOverload, previewLeveling } from '../engine/professional-resources.js';
import { scheduleProfessional } from '../engine/professional-scheduler.js';
import { emptyMinuteTask, newProfessionalPlan, type MinuteResource } from '../engine/professional-types.js';

const start = Date.UTC(2026, 2, 2, 8) / 60000;
const resource = (id: string, calendarId: string | null = null): MinuteResource => ({
  id, name: id, calendarId, kind: 'person', capacityPct: 100, availability: [], rate: null, unit: '',
});
const hourly = () => newProfessionalPlan('UTC', start);

test('Minutos B · 8 h de trabajo al 50 % ocupan 16 h laborables', () => {
  const plan = hourly();
  plan.resources = [resource('Técnico')];
  const task = { ...emptyMinuteTask('a', 'Montaje', 0), type: 'fixed-work' as const, work: 480,
    assignments: [{ resourceId: 'Técnico', amount: 50 }] };
  plan.tasks = [task];
  const result = scheduleProfessional(plan);
  assert.equal(result.byTask.get('a')?.workingMinutes, 960);
  assert.equal(result.byTask.get('a')?.workMinutes, 480);
  assert.equal(result.finish, Date.UTC(2026, 2, 3, 17) / 60000);
  const edited = editTaskQuantity(task, 'duration', 480, new Map([['Técnico', plan.resources[0]]]));
  assert.equal(edited.assignments[0].amount, 100);
  assert.equal(edited.work, 480);
});

test('Minutos C · 16 horas frente a 8 y nivelación determinista de técnico y equipo', () => {
  const plan = hourly();
  plan.resources = [resource('Técnico'), { ...resource('Equipo'), kind: 'equipment' }];
  for (const [id, priority] of [['a', 100], ['b', 25]] as const) {
    plan.tasks.push({ ...emptyMinuteTask(id, id, 480), priority,
      assignments: [{ resourceId: 'Técnico', amount: 100 }, { resourceId: 'Equipo', amount: 100 }] });
  }
  const before = JSON.stringify(plan);
  const preview = previewLeveling(plan);
  const tech = preview.before.resources[0];
  assert.equal(tech.allocatedMinutes, 960);
  assert.equal(tech.capacityMinutes, 480);
  assert.equal(tech.excessMinutes, 480);
  assert.equal(tech.intervals.filter(isOverload).length, 2);
  assert.equal(preview.after.resources[0].excessMinutes, 0);
  assert.equal(preview.resolvedIntervals, 4);
  assert.equal(preview.after.resources[0].capacityMinutes, 960);
  assert.deepEqual(preview.changes.map(({ taskId }) => taskId), ['b']);
  assert.equal(preview.proposed.finish, Date.UTC(2026, 2, 3, 17) / 60000);
  assert.deepEqual(previewLeveling(plan).changes, preview.changes);
  assert.equal(JSON.stringify(plan), before);
  plan.tasks[1].constraint = { kind: 'MSO', at: start };
  plan.tasks[0].constraint = { kind: 'MSO', at: start };
  assert.equal(previewLeveling(plan).after.resources[0].excessMinutes, 480);
});

test('Minutos · calendario de tarea y dos recursos, ausencias y carga manual', () => {
  const plan = hourly();
  const weekdays = (begin: number, end: number) => plan.calendars[0].week.map((day) => day.length ? [{ start: begin, end }] : []);
  plan.calendars.push(
    { id: 'early', name: 'Parcial', week: weekdays(480, 720), exceptions: [{ date: '2026-03-02', label: 'Vacaciones', shifts: [] }] },
    { id: 'late', name: 'Parcial', week: weekdays(600, 900), exceptions: [] },
    { id: 'task', name: 'Franja de inspección', week: weekdays(660, 840), exceptions: [] },
  );
  plan.resources = [resource('Ana', 'early'), resource('Luis', 'late')];
  plan.tasks = [{ ...emptyMinuteTask('a', 'Inspección', 60), calendarId: 'task',
    assignments: [{ resourceId: 'Ana', amount: 50 }, { resourceId: 'Luis', amount: 25 }] }];
  const normal = scheduleProfessional(plan);
  assert.equal(normal.byTask.get('a')?.start, Date.UTC(2026, 2, 3, 11) / 60000);
  assert.equal(normal.byTask.get('a')?.workMinutes, 45);
  assert.equal(scheduleProfessional(plan, { precedenceOnly: true }).byTask.get('a')?.start, start + 180);
  plan.tasks[0].manual = { start: start + 180, end: start + 240 };
  const manual = scheduleProfessional(plan);
  assert.ok(manual.conflicts.some(({ kind }) => kind === 'manual'));
  assert.equal(manual.byTask.get('a')?.start, start + 180);
  assert.equal(analyzeMinuteLoad(plan, manual).resources[0].excessMinutes, 30);
  plan.tasks[0].manual = null;
  plan.calendars[1].week = weekdays(480, 660);
  assert.equal(scheduleProfessional(plan).valid, false);
  plan.tasks[0].assignments[0].ignoreCalendar = true;
  assert.equal(scheduleProfessional(plan).valid, true);
});

test('Minutos · unidades fijas, duración fija, materiales y capacidad por intervalo', () => {
  const plan = hourly();
  plan.resources = [
    { ...resource('Ana'), availability: [{ start: start + 30, end: start + 60, capacityPct: 25 }] },
    { ...resource('Piezas'), kind: 'material', unit: 'pieza', capacityPct: null },
    resource('Sin datos'),
  ];
  const resources = new Map(plan.resources.map((item) => [item.id, item]));
  const task = { ...emptyMinuteTask('b', 'Montaje', 120), assignments: [{ resourceId: 'Ana', amount: 50 }, { resourceId: 'Piezas', amount: 3 }] };
  const edited = editTaskQuantity(task, 'work', 120, resources);
  assert.equal(edited.duration, 120);
  assert.deepEqual(edited.assignments.map(({ amount }) => amount), [100, 3]);
  const fixed = editTaskQuantity({ ...task, type: 'fixed-units' }, 'work', 120, resources);
  plan.tasks = [fixed];
  const schedule = scheduleProfessional(plan);
  assert.equal(schedule.byTask.get('b')?.workingMinutes, 240);
  const loads = analyzeMinuteLoad(plan, schedule).resources;
  assert.deepEqual(loads[0].intervals.filter(isOverload), [{ start: start + 30, end: start + 60, loadPct: 50, capacityPct: 25, taskIds: ['b'] }]);
  assert.equal(loads[1].quantity, 3);
  assert.equal(loads[1].allocatedMinutes, null);
  assert.equal(loads[2].allocatedMinutes, null);
  plan.tasks = [editTaskQuantity(fixed, 'duration', 60, resources)];
  assert.equal(scheduleProfessional(plan).byTask.get('b')?.workMinutes, 30);
});
