import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ProjectClock } from '../engine/professional-calendar.js';
import { createMinuteProject, previewMinuteConversion } from '../engine/professional-conversion.js';
import { createQuickGanttProject } from '../engine/demoData.js';
import { scheduleProject } from '../engine/scheduler.js';
import { scheduleProfessional } from '../engine/professional-scheduler.js';
import { emptyMinuteTask, newProfessionalPlan, timeMinutes, type MinuteDependency, type ProfessionalPlan } from '../engine/professional-types.js';
import { validateProjectPayload } from '../engine/validation.js';

const utc = (date: string) => Date.parse(date + ':00Z') / 60000;
const monday = utc('2026-03-02T08:00');
const planAt = (start = monday): ProfessionalPlan => newProfessionalPlan('UTC', start);
const link = (type: MinuteDependency['type'], lag = 0, basis: MinuteDependency['basis'] = 'working'): MinuteDependency => ({
  id: 'a-b', predecessorId: 'a', successorId: 'b', type, lag, basis,
});

test('Minutos A y D · jornada partida, festivo y unidades nominales', () => {
  const plan = planAt(utc('2026-03-02T10:00'));
  plan.calendars[0].exceptions.push({ date: '2026-03-03', label: 'Festivo', shifts: [] });
  plan.tasks.push(emptyMinuteTask('a', 'Montaje', timeMinutes(6, 'h', 'working', plan)), emptyMinuteTask('b', 'Revisión', 120));
  plan.dependencies.push(link('FS'));
  const schedule = scheduleProfessional(plan);
  assert.equal(schedule.valid, true);
  assert.equal(schedule.byTask.get('a')?.end, utc('2026-03-02T17:00'));
  assert.equal(schedule.byTask.get('a')?.workingMinutes, 360);
  assert.equal(schedule.byTask.get('a')?.elapsedMinutes, 420);
  assert.deepEqual(schedule.byTask.get('a')?.segments, [
    { start: utc('2026-03-02T10:00'), end: utc('2026-03-02T12:00') },
    { start: utc('2026-03-02T13:00'), end: utc('2026-03-02T17:00') },
  ]);
  assert.equal(schedule.byTask.get('b')?.start, utc('2026-03-04T08:00'));
  assert.equal(timeMinutes(1, 'w', 'working', plan), 2400);
  assert.equal(timeMinutes(1, 'd', 'elapsed', plan), 1440);
  assert.throws(() => timeMinutes(.1, 'min', 'working', plan), /entero/);
});

test('Minutos · dependencias, adelantos, retrasos y borde de descanso', () => {
  const results = [
    ['FS', 60, 'working', '13:00', '15:00'],
    ['SS', 60, 'working', '09:00', '11:00'],
    ['FF', 120, 'elapsed', '10:01', '13:01'],
    ['SF', 240, 'working', '10:00', '12:00'],
    ['FS', -60, 'working', '10:00', '12:00'],
  ] as const;
  for (const [type, lag, basis, start, end] of results) {
    const plan = planAt();
    plan.tasks.push(emptyMinuteTask('a', 'A', 180), emptyMinuteTask('b', 'B', 120));
    plan.dependencies.push(link(type, lag, basis));
    const calculated = scheduleProfessional(plan);
    assert.equal(calculated.valid, true, type);
    assert.equal(calculated.byTask.get('b')?.start, utc('2026-03-02T' + start), type);
    assert.equal(calculated.byTask.get('b')?.end, utc('2026-03-02T' + end), type);
  }
});

test('Minutos E · restricción imposible, fecha límite informativa, y fechas manuales', () => {
  const plan = planAt();
  const a = emptyMinuteTask('a', 'A', 180);
  const b = emptyMinuteTask('b', 'B', 120);
  plan.tasks = [a, b];
  plan.dependencies.push(link('FS'));
  b.constraint = { kind: 'MSO', at: monday + 120 };
  assert.equal(scheduleProfessional(plan).valid, false);
  assert.equal(scheduleProfessional(plan).byTask.has('b'), false);
  b.manual = { start: monday + 120, end: monday + 240 };
  assert.equal(scheduleProfessional(plan).byTask.get('b')?.start, monday + 120);
  assert.equal(scheduleProfessional(plan).conflicts[0]?.kind, 'constraint');
  b.manual = null;
  b.constraint = { kind: 'ASAP', at: null };
  b.deadline = monday + 240;
  assert.equal(scheduleProfessional(plan).valid, true);
  assert.equal(scheduleProfessional(plan).conflicts[0]?.kind, 'deadline');
  plan.dependencies.push({ ...link('FS'), id: 'b-a', predecessorId: 'b', successorId: 'a' });
  assert.equal(scheduleProfessional(plan).conflicts[0]?.kind, 'cycle');
});

test('Minutos · holgura, ALAP, hito y resumen', () => {
  const plan = planAt();
  const a = emptyMinuteTask('a', 'A', 480);
  const b = emptyMinuteTask('b', 'B', 60);
  const m = emptyMinuteTask('m', 'Hito', 0);
  b.constraint = { kind: 'ALAP', at: null };
  a.parentId = b.parentId = 's';
  plan.tasks = [a, b, m, emptyMinuteTask('s', 'Resumen', 0)];
  plan.dependencies.push({ ...link('FS'), successorId: 'm' });
  const result = scheduleProfessional(plan);
  assert.equal(result.byTask.get('b')?.floatMinutes, 420);
  assert.equal(result.byTask.get('b')?.start, utc('2026-03-02T16:00'));
  assert.equal(result.byTask.get('m')?.start, utc('2026-03-02T17:00'));
  assert.equal(result.byTask.get('s')?.end, utc('2026-03-02T17:00'));
  assert.equal(result.byTask.get('a')?.critical, true);
});

test('Minutos · cotas de inicio y fin y acabados exactos en pausas', () => {
  const plan = planAt();
  const cases = [
    ['SNET', '10:00', '10:00', '11:00'],
    ['SNLT', '08:00', '08:00', '09:00'],
    ['FNET', '12:30', '11:01', '13:01'],
    ['FNLT', '09:00', '08:00', '09:00'],
    ['MSO', '13:00', '13:00', '14:00'],
    ['MFO', '12:00', '11:00', '12:00'],
  ] as const;
  for (const [kind, at, start, end] of cases) {
    plan.tasks = [{ ...emptyMinuteTask('a', 'Trabajo', 60), constraint: { kind, at: utc('2026-03-02T' + at) } }];
    const result = scheduleProfessional(plan);
    assert.equal(result.valid, true, kind);
    assert.equal(result.byTask.get('a')?.start, utc('2026-03-02T' + start), kind);
    assert.equal(result.byTask.get('a')?.end, utc('2026-03-02T' + end), kind);
  }
  plan.tasks[0].constraint.at = utc('2026-03-02T12:30');
  assert.equal(scheduleProfessional(plan).valid, false);
});

test('Minutos · turnos nocturnos, hueco y repetición en Europe/Madrid', () => {
  const clock = new ProjectClock('Europe/Madrid');
  assert.throws(() => clock.parseLocal('2026-03-29T02:15'), /no existe/);
  assert.equal(clock.parseLocal('2026-10-25T02:15', 'later') - clock.parseLocal('2026-10-25T02:15'), 60);
  for (const [date, minutes] of [['2026-03-28', 300], ['2026-10-24', 420]] as const) {
    const plan = newProfessionalPlan('Europe/Madrid', clock.parseLocal(date + 'T22:00'));
    plan.calendars[0].week = [[], [], [], [], [], [], [{ start: 1320, end: 1680 }]];
    plan.tasks = [emptyMinuteTask('night', 'Turno', minutes)];
    const result = scheduleProfessional(plan);
    const nextDay = date === '2026-03-28' ? '2026-03-29' : '2026-10-25';
    assert.equal(result.finish, clock.parseLocal(nextDay + 'T04:00'));
    assert.equal(result.byTask.get('night')?.workingMinutes, minutes);
  }
});

test('Minutos · conversión voluntaria y versión persistente para v1.3 y dev.1', () => {
  for (const modelVersion of [undefined, 2] as const) {
    const source = createQuickGanttProject('Original', '2026-03-02', [{ title: 'A', durationDays: 2 }, { title: 'B', durationDays: 1 }]);
    source.modelVersion = modelVersion;
    const historical = scheduleProject(source);
    const saved = JSON.stringify(source);
    const proposal = previewMinuteConversion(source, 'UTC');
    assert.notEqual(proposal.project.id, source.id);
    assert.equal(JSON.stringify(source), saved);
    assert.deepEqual(scheduleProject(source), historical);
    const validated = validateProjectPayload(proposal.project);
    assert.equal(validated.ok, true, JSON.stringify(validated));
    assert.equal(scheduleProfessional(proposal.project.professionalPlan!).finish, utc('2026-03-04T16:00'));
  }
  const original = createMinuteProject('Plan', '2026-03-02T08:00', 'UTC');
  assert.equal(validateProjectPayload(original).ok, true);
  assert.equal(validateProjectPayload({ ...original, modelVersion: 2 }).ok, false);
  assert.equal(validateProjectPayload({ ...original, professionalPlan: { ...original.professionalPlan, engine: 'future' } }).ok, false);
});

test('Minutos · redes sembradas contrastadas con un oráculo por minuto', () => {
  for (const seed of [13, 61, 781, 3109, 7177]) {
    let state = seed;
    const pick = (max: number) => {
      state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
      return (state >>> 12) % max;
    };
    const plan = planAt();
    const limit = monday + 10 * 1440;
    const works = (instant: number) => {
      const local = new Date(instant * 60000);
      const day = local.getUTCDay();
      const minute = local.getUTCHours() * 60 + local.getUTCMinutes();
      return day > 0 && day < 6 && ((minute >= 480 && minute < 720) || (minute >= 780 && minute < 1020));
    };
    const offset = (at: number, lag: number, basis: MinuteDependency['basis']) => {
      if (basis === 'elapsed') return at + lag;
      while (lag) {
        if (lag > 0) { if (works(at++)) lag--; }
        else if (works(--at)) lag++;
      }
      return at;
    };
    const expected = new Map<string, { start: number; end: number }>();
    for (let i = 0; i < 32; i++) {
      const id = String(i);
      const duration = pick(125);
      const task = { ...emptyMinuteTask(id, `Tarea ${id}`, duration), basis: pick(4) ? 'working' as const : 'elapsed' as const };
      plan.tasks.push(task);
      const edges: MinuteDependency[] = [];
      for (let j = 0; i && j < 1 + pick(2); j++) {
        const type = (['FS', 'SS', 'FF', 'SF'] as const)[pick(4)];
        const edge: MinuteDependency = { id: `${i}-${j}`, predecessorId: String(pick(i)), successorId: id,
          type, lag: pick(121) - 60, basis: pick(2) ? 'working' : 'elapsed' };
        edges.push(edge);
        plan.dependencies.push(edge);
      }
      let startFloor = monday;
      let finishFloor = monday;
      for (const edge of edges) {
        const parent = expected.get(edge.predecessorId)!;
        const amount = offset(edge.type[0] === 'S' ? parent.start : parent.end, edge.lag, edge.basis);
        if (edge.type[1] === 'S') startFloor = Math.max(startFloor, amount);
        else finishFloor = Math.max(finishFloor, amount);
      }
      for (let at = startFloor; at < limit; at++) {
        if (duration && task.basis === 'working' && !works(at)) continue;
        const end = offset(at, duration, task.basis);
        if (end < finishFloor) continue;
        expected.set(id, { start: at, end });
        break;
      }
      assert.ok(expected.has(id), `el oráculo agotó su horizonte, semilla ${seed}`);
    }
    const actual = scheduleProfessional(plan);
    assert.equal(actual.valid, true);
    for (const [id, timing] of expected) {
      const actualTiming = actual.byTask.get(id)!;
      assert.deepEqual({ start: actualTiming.start, end: actualTiming.end }, timing, `semilla ${seed}, tarea ${id}`);
    }
  }
});
