import assert from 'node:assert/strict';
import { it } from 'node:test';
import { PROJECT_TEMPLATES, buildDemoProjects, createQuickGanttProject } from '../engine/demoData.js';
import { LIMITS, checkProjectBounds, validateProjectPayload } from '../engine/validation.js';
import type { ChronosProject } from '../engine/types.js';

function base(): ChronosProject {
  const project = createQuickGanttProject('Validación', '2026-11-02', [
    { title: 'A', durationDays: 2 }, { title: 'B', durationDays: 3 },
  ]);
  project.tasks[0]!.id = 'a';
  project.tasks[1]!.id = 'b';
  project.dependencies = [{ id: 'd', predecessorId: 'a', successorId: 'b', type: 'FS', lagDays: 0 }];
  return project;
}
function vp(projectPatch: Record<string, unknown> = {}, taskPatch: Record<string, unknown> = {}) {
  const project = base() as unknown as Record<string, unknown>;
  const tasks = project.tasks as Record<string, unknown>[];
  tasks[0] = { ...tasks[0], ...taskPatch };
  return validateProjectPayload({ ...project, ...projectPatch });
}
const rejected = (result: ReturnType<typeof validateProjectPayload>, pattern: RegExp) => {
  assert.equal(result.ok, false);
  if (!result.ok) assert.ok(result.errors.some((error) => pattern.test(error)), result.errors.join(' | '));
};

it('A-18: VAL-1…VAL-15 rechazan con mensaje o conservan; nunca sustituyen en silencio', () => {
  rejected(vp({}, { notes: 'n'.repeat(10_001) }), /notas: supera/);
  const longNotes = vp({}, { notes: 'n'.repeat(2001) });
  assert.ok(longNotes.ok && longNotes.project.tasks[0]!.notes.length === 2001, 'VAL-1: 2001 caracteres se conservan');
  const text = vp({ description: 'd'.repeat(2001), objective: 'o'.repeat(601) });
  assert.ok(text.ok && text.project.description.length === 2001 && text.project.objective.length === 601, 'VAL-2');
  rejected(vp({}, { ownerName: 'r'.repeat(121) }), /responsable: supera 120/);
  const tags = vp({}, { tags: Array.from({ length: 11 }, (_, i) => 'e' + i) });
  assert.ok(tags.ok && tags.project.tasks[0]!.tags.length === 11, 'VAL-4');
  rejected(vp({}, { durationDays: 2.5 }), /duración: debe ser un entero/);
  rejected(vp({}, { code: 'K'.repeat(41) }), /código: supera 40/);
  rejected(vp({ subjects: [{ id: 's1', name: '' }] }), /Asignatura #1: nombre: no puede estar vacío/);
  rejected(vp({ calendar: { dayMode: 'working', workingDays: [], holidays: [], hoursPerDay: 8 } }), /al menos un día hábil/);
  rejected(vp({ activeBaselineId: 'no-existe' }), /línea base activa no existe/);
  rejected(vp({}, { pert: 'abc' }), /estimación PERT inválida/);
  const holiday = vp({ calendar: { dayMode: 'working', workingDays: [1, 2, 3, 4, 5], holidays: [{ date: '2026-11-03' }], hoursPerDay: 8 } });
  assert.ok(holiday.ok && holiday.project.calendar.holidays.length === 1, 'VAL-11 conserva el festivo sin nombre');
  rejected(vp({ dependencies: { a: 1 } }), /Dependencias: debe ser una lista/);
  rejected(vp({ phases: [{ id: 'f1', name: 'F' }] }, { phaseId: '' }), /no tiene fase/);
  rejected(vp({}, { deadlineDate: ' 2026-11-30' }), /fecha límite: fecha no válida/);
  rejected(validateProjectPayload({ ...base(), dependencies: [{ id: 'd', predecessorId: 'a', successorId: 'b', type: 'FS', lagDays: 5e6 }] }),
    /adelanto\/retraso: debe ser un entero entre -3650 y 3650/);
  rejected(vp({}, { status: 'terminada' }), /estado: valor no admitido/);
  rejected(vp({ assignments: [{ id: 'x', taskId: 'a', resourceId: 'r', allocationPct: 500 }],
    resources: [{ id: 'r', name: 'R' }] }), /dedicación %/);
  rejected(vp({ dependencies: [{ id: 'd', predecessorId: 'a', successorId: 'b', type: 'ZZ', lagDays: 0 }] }), /tipo: valor no admitido "ZZ"/);
});

it('A-50: el vacío explícito se conserva y el campo ausente toma su valor por defecto', () => {
  const empty = vp({}, { ownerName: '' });
  assert.ok(empty.ok && empty.project.tasks[0]!.ownerName === '');
  const project = base() as unknown as Record<string, unknown>;
  const task = { ...(project.tasks as Record<string, unknown>[])[0] };
  delete task.ownerName;
  delete task.status;
  const absent = validateProjectPayload({ ...project, tasks: [task, (project.tasks as unknown[])[1]] });
  assert.ok(absent.ok && absent.project.tasks[0]!.ownerName === '' && absent.project.tasks[0]!.status === 'not-started');
});

it('A-16 y A-26: años lejanos, horizontes y retrasos enormes se rechazan antes de escribir', () => {
  const far = base();
  far.tasks[0]!.constraintStartDate = '4026-11-02';
  rejected(validateProjectPayload(far), /fuera de 1900-01-01…2399-12-31/);
  const beyond = base();
  beyond.tasks[0]!.constraintStartDate = '2200-01-01';
  rejected(validateProjectPayload(beyond), /supera el horizonte admitido/);
  rejected(vp({ startDate: '+10000-01-01' }), /fecha de inicio no válida/);
  const long = base();
  long.calendar = { dayMode: 'calendar', workingDays: [0, 1, 2, 3, 4, 5, 6], holidays: [], hoursPerDay: 8 };
  long.tasks = Array.from({ length: 18 }, (_, index) => ({ ...base().tasks[0]!, id: `t${index}`, code: `T${index}`, durationDays: 1825 }));
  long.dependencies = long.tasks.slice(1).map((task, index) => ({ id: `d${index}`, predecessorId: `t${index}`, successorId: task.id, type: 'FS', lagDays: 0 }));
  assert.ok(validateProjectPayload(long).ok, 'un horizonte de 90 años sigue siendo válido (sin truncar)');
});

it('A-17: todo proyecto aceptado cabe en el límite de guardado', () => {
  const big = base();
  big.tasks[0]!.notes = 'x'.repeat(9_000);
  big.tasks = Array.from({ length: 1000 }, (_, index) => ({ ...big.tasks[0]!, id: `t${index}`, code: `T${index}` }));
  big.dependencies = [];
  rejected(validateProjectPayload(big), /supera el máximo de 8 MiB/);
  assert.equal(checkProjectBounds(base()), null);
  rejected(vp({ tasks: Array.from({ length: LIMITS.tasks + 1 }, (_, i) => ({ id: `t${i}`, title: `T${i}` })), dependencies: [] }), /máximo de 5000 tareas/);
});

it('ejemplos, plantillas y su revalidación son idempotentes', () => {
  const projects = [...buildDemoProjects(), ...PROJECT_TEMPLATES.map((template) => template.build('Plantilla', '2027-02-01'))];
  for (const project of projects) {
    const first = validateProjectPayload(project);
    assert.ok(first.ok, `${project.name}: ${first.ok ? '' : first.errors.join(' | ')}`);
    const second = validateProjectPayload(first.project);
    assert.ok(second.ok);
    assert.deepEqual(second.project, first.project);
  }
});
