// CHR-206-B: Multi-project scheduling engine — unified global graph, persistent external
// dependencies (FS/SS/FF/SF with signed working/elapsed lag), heterogeneous IANA timezones,
// DST, split shifts, holidays, night shifts, per-resource local calendars, split tasks,
// materialized recurrences, ES/EF/LS/LF floats, driving links, critical chains, mixed
// forward/backward directions and explicit feasibility diagnostics.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  scheduleMultiProject,
  taskNodeKey,
  type MultiProjectInputProject,
  type MultiProjectScheduleOptions,
} from '../engine/portfolio-scheduler.js';
import type {
  ExternalDependencyRecord,
  ExternalDependencyStatus,
  ExternalDependencyType,
  ExternalLagBasis,
  ExternalLagCalendar,
  MultiProjectScheduleResult,
} from '../engine/portfolio-types.js';
import { ProjectClock } from '../engine/professional-calendar.js';
import { createMinuteProject } from '../engine/professional-conversion.js';
import {
  emptyMinuteTask,
  HORIZON_MINUTES,
  newProfessionalPlan,
  type MinuteCalendar,
  type MinuteDependency,
  type MinuteResource,
  type MinuteTask,
  type ProfessionalPlan,
} from '../engine/professional-types.js';
import type { TaskSeries } from '../engine/recurrence-model.js';
import type { ChronosProject } from '../engine/types.js';

/** Monday 2026-01-05 08:00 UTC. */
const START = Date.UTC(2026, 0, 5, 8, 0, 0) / 60_000;
const at = (day: number, hour: number, minute = 0): number => START + day * 1440 + (hour - 8) * 60 + minute;

function cal8(id = 'cal8'): MinuteCalendar {
  return {
    id,
    name: 'Jornada 8h',
    week: [
      [],
      [{ start: 480, end: 960 }],
      [{ start: 480, end: 960 }],
      [{ start: 480, end: 960 }],
      [{ start: 480, end: 960 }],
      [{ start: 480, end: 960 }],
      [],
    ],
    exceptions: [],
  };
}
function calAM(id = 'calAM'): MinuteCalendar {
  return {
    id,
    name: 'Solo mañanas',
    week: [
      [],
      [{ start: 480, end: 720 }],
      [{ start: 480, end: 720 }],
      [{ start: 480, end: 720 }],
      [{ start: 480, end: 720 }],
      [{ start: 480, end: 720 }],
      [],
    ],
    exceptions: [],
  };
}
function cal24(id = 'cal24'): MinuteCalendar {
  return {
    id,
    name: '24/7',
    week: Array.from({ length: 7 }, () => [{ start: 0, end: 1440 }]),
    exceptions: [],
  };
}
function nightCal(id = 'night'): MinuteCalendar {
  return {
    id,
    name: 'Turno nocturno',
    week: [
      [],
      [{ start: 1320, end: 1860 }],
      [{ start: 1320, end: 1860 }],
      [{ start: 1320, end: 1860 }],
      [{ start: 1320, end: 1860 }],
      [{ start: 1320, end: 1860 }],
      [],
    ],
    exceptions: [],
  };
}
function stdCal(): MinuteCalendar {
  return newProfessionalPlan('UTC', START).calendars[0]!;
}
const ALL_CALENDARS = (): MinuteCalendar[] => [cal8(), calAM(), cal24(), nightCal(), stdCal()];

function mt(id: string, duration: number, extra: Partial<MinuteTask> = {}): MinuteTask {
  return { ...emptyMinuteTask(id, id, duration), ...extra };
}

interface ProjectOpts {
  links?: MinuteDependency[];
  tz?: string;
  civilStart?: string;
  calendarId?: string;
  calendars?: MinuteCalendar[];
  resources?: MinuteResource[];
  backward?: ProfessionalPlan['backward'];
  series?: TaskSeries[];
}

function project(id: string, name: string, tasks: MinuteTask[], opts: ProjectOpts = {}): MultiProjectInputProject {
  const tz = opts.tz ?? 'UTC';
  const civil = opts.civilStart ?? '2026-01-05T08:00';
  const shell = createMinuteProject(name, civil, tz);
  const plan: ProfessionalPlan = {
    ...shell.professionalPlan!,
    timeZone: tz,
    start: new ProjectClock(tz).parseLocal(civil),
    calendars: opts.calendars ?? ALL_CALENDARS(),
    calendarId: opts.calendarId ?? 'cal8',
    tasks,
    dependencies: opts.links ?? [],
    resources: opts.resources ?? [],
  };
  if (opts.backward) plan.backward = opts.backward;
  if (opts.series) plan.series = opts.series;
  const proj: ChronosProject = { ...shell, id, code: id.toUpperCase(), name, professionalPlan: plan };
  return { projectId: id, revision: 1, lineage: `lin-${id}`, project: proj };
}

interface LinkOpts {
  type?: ExternalDependencyType;
  lagMinutes?: number;
  lagBasis?: ExternalLagBasis;
  lagCalendar?: ExternalLagCalendar;
  status?: ExternalDependencyStatus;
  statusReason?: string | null;
}

function link(
  id: string,
  sourceProjectId: string,
  sourceTaskId: string,
  targetProjectId: string,
  targetTaskId: string,
  extra: LinkOpts = {},
): ExternalDependencyRecord {
  const now = '2026-01-05T00:00:00.000Z';
  return {
    id,
    sourceProjectId,
    sourceProjectLineage: `lin-${sourceProjectId}`,
    sourceTaskId,
    targetProjectId,
    targetProjectLineage: `lin-${targetProjectId}`,
    targetTaskId,
    type: extra.type ?? 'FS',
    lagMinutes: extra.lagMinutes ?? 0,
    lagBasis: extra.lagBasis ?? 'working',
    lagCalendar: extra.lagCalendar ?? 'source',
    status: extra.status ?? 'valid',
    statusReason: extra.statusReason ?? null,
    notes: '',
    createdAt: now,
    updatedAt: now,
    revision: 1,
  };
}

function findTiming(res: MultiProjectScheduleResult, projectId: string, taskId: string) {
  const found = res.timings.find((t) => t.projectId === projectId && t.taskId === taskId);
  assert.ok(found, `Sin fechas calculadas para ${projectId}/${taskId}`);
  return found;
}

function spanOf(res: MultiProjectScheduleResult, projectId: string, taskId: string): [number, number] {
  const t = findTiming(res, projectId, taskId);
  return [t.start, t.end];
}

describe('CHR-206-B · Vínculos externos: tipos FS/SS/FF/SF y desfases con signo', () => {
  it('coloca el destino según FS, SS, FF y SF con desfase laborable positivo, cero y negativo', () => {
    const src = () => project('src', 'Origen', [mt('s', 240)]);
    const tgt = () => project('tgt', 'Destino', [mt('t', 120)]);
    const cases: Array<{
      label: string;
      type: ExternalDependencyType;
      lagMinutes: number;
      expected: [number, number];
    }> = [
      { label: 'FS 0', type: 'FS', lagMinutes: 0, expected: [at(0, 12), at(0, 14)] },
      { label: 'FS +60 laborable', type: 'FS', lagMinutes: 60, expected: [at(0, 13), at(0, 15)] },
      { label: 'FS -60 (adelanto)', type: 'FS', lagMinutes: -60, expected: [at(0, 11), at(0, 13)] },
      { label: 'SS 0', type: 'SS', lagMinutes: 0, expected: [at(0, 8), at(0, 10)] },
      { label: 'SS +90', type: 'SS', lagMinutes: 90, expected: [at(0, 9, 30), at(0, 11, 30)] },
      { label: 'FF 0', type: 'FF', lagMinutes: 0, expected: [at(0, 10), at(0, 12)] },
      { label: 'FF +120 laborable', type: 'FF', lagMinutes: 120, expected: [at(0, 12), at(0, 14)] },
      { label: 'SF +240 laborable', type: 'SF', lagMinutes: 240, expected: [at(0, 10), at(0, 12)] },
      { label: 'SS -60 recortado por el suelo del proyecto', type: 'SS', lagMinutes: -60, expected: [at(0, 8), at(0, 10)] },
    ];
    for (const c of cases) {
      const res = scheduleMultiProject(
        [src(), tgt()],
        [link('xd', 'src', 's', 'tgt', 't', { type: c.type, lagMinutes: c.lagMinutes })],
      );
      assert.equal(res.status, 'feasible', `${c.label}: ${res.conflicts.map((x) => x.message).join(' | ')}`);
      assert.deepEqual(spanOf(res, 'src', 's'), [at(0, 8), at(0, 12)], `${c.label}: origen estable`);
      assert.deepEqual(spanOf(res, 'tgt', 't'), c.expected, c.label);
    }
  });

  it('FS 0 convierte el vínculo en conductor de la cadena crítica y registra el desplazamiento', () => {
    const res = scheduleMultiProject(
      [project('src', 'Origen', [mt('s', 240)]), project('tgt', 'Destino', [mt('t', 120)])],
      [link('xd-fs0', 'src', 's', 'tgt', 't', { type: 'FS' })],
    );
    assert.equal(res.status, 'feasible');
    const s = findTiming(res, 'src', 's');
    const t = findTiming(res, 'tgt', 't');
    assert.equal(s.critical, true);
    assert.equal(t.critical, true);
    assert.ok(s.drivingLinkIds.includes('xd-fs0'));
    assert.ok(res.criticalLinkIds.includes('xd-fs0'));
    assert.deepEqual(res.criticalChains, [[taskNodeKey('src', 's'), taskNodeKey('tgt', 't')]]);
    assert.equal(s.totalFloatMinutes, 0);
    assert.equal(t.totalFloatMinutes, 0);
    const shift = res.shifts.find((x) => x.projectId === 'tgt' && x.taskId === 't');
    assert.ok(shift, 'Debe registrarse el desplazamiento de la tarea destino influida');
    assert.equal(shift!.beforeStart, at(0, 8));
    assert.equal(shift!.afterStart, at(0, 12));
    assert.equal(shift!.deltaStartMinutes, 240);
  });
});

describe('CHR-206-B · Desfase laborable frente a transcurrido y calendario de referencia', () => {
  it('distingue lag laborable (calendario de origen) de lag transcurrido en fin de semana', () => {
    const src = () => project('src', 'Origen', [mt('s', 2400)]); // Mon 08:00 → Fri 16:00
    const tgt = () => project('tgt', 'Destino', [mt('t', 120)]);

    const base = scheduleMultiProject([src(), tgt()], []);
    assert.equal(base.status, 'feasible');
    assert.deepEqual(spanOf(base, 'src', 's'), [at(0, 8), at(4, 16)]);

    const working = scheduleMultiProject(
      [src(), tgt()],
      [link('xd-w', 'src', 's', 'tgt', 't', { type: 'FS', lagMinutes: 1440, lagBasis: 'working' })],
    );
    assert.equal(working.status, 'feasible');
    // +3 jornadas laborables desde el viernes 16:00 → miércoles 16:00; la tarea destino cae el jueves.
    assert.deepEqual(spanOf(working, 'tgt', 't'), [at(10, 8), at(10, 10)]);

    const elapsed = scheduleMultiProject(
      [src(), tgt()],
      [link('xd-e', 'src', 's', 'tgt', 't', { type: 'FS', lagMinutes: 1440, lagBasis: 'elapsed' })],
    );
    assert.equal(elapsed.status, 'feasible');
    // +24 h naturales desde el viernes 16:00 → sábado 16:00; primera ventana laborable: lunes 08:00.
    assert.deepEqual(spanOf(elapsed, 'tgt', 't'), [at(7, 8), at(7, 10)]);
  });

  it('elige explícitamente el calendario de origen o de destino para el desfase laborable', () => {
    const src = () => project('src', 'Origen', [mt('s', 240)]); // Mon 08:00-12:00
    const tgt = () => project('tgt', 'Destino', [mt('t', 120)], { calendarId: 'calAM' }); // Mon-Fri 08:00-12:00

    const onSource = scheduleMultiProject(
      [src(), tgt()],
      [link('xd-s', 'src', 's', 'tgt', 't', { type: 'FS', lagMinutes: 60, lagCalendar: 'source' })],
    );
    assert.equal(onSource.status, 'feasible');
    // Origen 12:00 + 60 min laborables (calendario 08-16) = 13:00 → destino: martes 08:00-10:00.
    assert.deepEqual(spanOf(onSource, 'tgt', 't'), [at(1, 8), at(1, 10)]);

    const onTarget = scheduleMultiProject(
      [src(), tgt()],
      [link('xd-t', 'src', 's', 'tgt', 't', { type: 'FS', lagMinutes: 60, lagCalendar: 'target' })],
    );
    assert.equal(onTarget.status, 'feasible');
    // Destino 12:00 + 60 min laborables (solo mañanas) = martes 09:00 → martes 09:00-11:00.
    assert.deepEqual(spanOf(onTarget, 'tgt', 't'), [at(1, 9), at(1, 11)]);
  });
});

describe('CHR-206-B · Husos IANA heterogéneos y DST', () => {
  it('coordina proyectos en Europe/Madrid y America/New_York sin desfase implícito', () => {
    const madrid = () => project('mad', 'Madrid', [mt('s', 240)], { tz: 'Europe/Madrid' });
    const ny = () => project('ny', 'Nueva York', [mt('t', 240)], { tz: 'America/New_York' });
    const madridStart = Date.UTC(2026, 0, 5, 7, 0) / 60_000; // 08:00 CET
    const nyStart = Date.UTC(2026, 0, 5, 13, 0) / 60_000; // 08:00 EST

    const solo = scheduleMultiProject([madrid(), ny()], []);
    assert.equal(solo.status, 'feasible');
    assert.deepEqual(spanOf(solo, 'mad', 's'), [madridStart, madridStart + 240]);
    assert.deepEqual(spanOf(solo, 'ny', 't'), [nyStart, nyStart + 240]);

    // Madrid (termina 11:00 UTC) → NY (empieza 13:00 UTC): NY no se mueve.
    const madToNy = scheduleMultiProject(
      [madrid(), ny()],
      [link('xd-mn', 'mad', 's', 'ny', 't', { type: 'FS' })],
    );
    assert.equal(madToNy.status, 'feasible');
    assert.deepEqual(spanOf(madToNy, 'ny', 't'), [nyStart, nyStart + 240]);
    assert.equal(findTiming(madToNy, 'ny', 't').startLocal, '2026-01-05T08:00');

    // NY (termina 17:00 UTC) → Madrid (suelo 07:00 UTC): se desplaza al martes 08:00 local.
    const nyToMad = scheduleMultiProject(
      [madrid(), ny()],
      [link('xd-nm', 'ny', 't', 'mad', 's', { type: 'FS' })],
    );
    assert.equal(nyToMad.status, 'feasible');
    assert.deepEqual(spanOf(nyToMad, 'ny', 't'), [nyStart, nyStart + 240]);
    const moved = findTiming(nyToMad, 'mad', 's');
    assert.equal(moved.start, madridStart + 1440);
    assert.equal(moved.end, madridStart + 1440 + 240);
    assert.equal(moved.startLocal, '2026-01-06T08:00');
  });

  it('atraviesa el cambio de hora de Europe/Madrid (29-03-2026) con fechas locales exactas', () => {
    const madrid = Date.UTC(2026, 2, 27, 7, 0) / 60_000; // viernes 08:00 CET
    const res = scheduleMultiProject(
      [
        project('a', 'Origen Madrid', [mt('s', 480)], { tz: 'Europe/Madrid', civilStart: '2026-03-27T08:00' }),
        project('b', 'Destino Madrid', [mt('t', 240)], { tz: 'Europe/Madrid', civilStart: '2026-03-27T08:00' }),
      ],
      [link('xd-dst', 'a', 's', 'b', 't', { type: 'FS' })],
    );
    assert.equal(res.status, 'feasible', res.conflicts.map((x) => x.message).join(' | '));
    const s = findTiming(res, 'a', 's');
    assert.equal(s.start, madrid);
    assert.equal(s.end, madrid + 480);
    assert.equal(s.startLocal, '2026-03-27T08:00');
    const t = findTiming(res, 'b', 't');
    const expectedStart = Date.UTC(2026, 2, 30, 6, 0) / 60_000; // lunes 08:00 CEST (UTC+2)
    assert.equal(t.start, expectedStart);
    assert.equal(t.startLocal, '2026-03-30T08:00');
    assert.equal(t.end, expectedStart + 240);
    assert.equal(t.endLocal, '2026-03-30T12:00');
    // Entre el fin del origen y el inicio del destino hay 63 h naturales (fin de semana + cambio de hora).
    assert.equal(t.start - s.end, 63 * 60);
  });
});

describe('CHR-206-B · Calendarios complejos: partidos, festivos, turnos nocturnos y recursos locales', () => {
  it('respeta jornada partida y festivo intermedio', () => {
    const standard = stdCal();
    standard.exceptions = [{ date: '2026-01-06', shifts: [], label: 'Festivo' }];
    const res = scheduleMultiProject(
      [project('std', 'Partida', [mt('a', 600)], { calendarId: 'standard', calendars: [standard] })],
      [],
    );
    assert.equal(res.status, 'feasible');
    const a = findTiming(res, 'std', 'a');
    assert.equal(a.start, at(0, 8));
    assert.equal(a.end, at(2, 10));
    assert.deepEqual(a.segments, [
      { start: at(0, 8), end: at(0, 12) },
      { start: at(0, 13), end: at(0, 17) },
      { start: at(2, 8), end: at(2, 10) },
    ]);
  });

  it('atraviesa un turno nocturno que cruza la medianoche', () => {
    const res = scheduleMultiProject(
      [project('n', 'Turno nocturno', [mt('t', 600)], { calendarId: 'night', calendars: [nightCal()] })],
      [],
    );
    assert.equal(res.status, 'feasible');
    const t = findTiming(res, 'n', 't');
    assert.equal(t.start, at(0, 22));
    assert.equal(t.end, at(1, 23));
    assert.deepEqual(t.segments, [
      { start: at(0, 22), end: at(1, 7) },
      { start: at(1, 22), end: at(1, 23) },
    ]);
  });

  it('intersecta el calendario por recurso solo dentro de su proyecto (recursos locales independientes)', () => {
    const restricted: MinuteResource = {
      id: 'r', name: 'Persona restringida', kind: 'person', calendarId: 'calAM', capacityPct: 100, rate: null, unit: '', availability: [],
    };
    const free: MinuteResource = {
      id: 'r', name: 'Persona libre', kind: 'person', calendarId: null, capacityPct: 100, rate: null, unit: '', availability: [],
    };
    const pa = project('pa', 'Proyecto A', [mt('a', 480, { assignments: [{ resourceId: 'r', amount: 100 }] })], {
      calendars: [cal8(), calAM()], resources: [restricted],
    });
    const pb = project('pb', 'Proyecto B', [mt('b', 480, { assignments: [{ resourceId: 'r', amount: 100 }] })], {
      calendars: [cal8()], resources: [free],
    });
    const res = scheduleMultiProject([pa, pb], []);
    assert.equal(res.status, 'feasible');
    // Proyecto A: solo mañanas (08:00-12:00) → lunes y martes.
    assert.deepEqual(spanOf(res, 'pa', 'a'), [at(0, 8), at(1, 12)]);
    // Proyecto B: usa su propio recurso 'r' sin restricción → lunes completo 08:00-16:00.
    assert.deepEqual(spanOf(res, 'pb', 'b'), [at(0, 8), at(0, 16)]);
  });
});

describe('CHR-206-B · Tareas divididas y recurrencias materializadas', () => {
  it('coloca una tarea dividida hacia delante con pausa transcurrida exacta', () => {
    const res = scheduleMultiProject(
      [
        project('sp', 'Dividida', [
          mt('a', 480, { cuts: [{ id: 'c1', after: 240, gap: { basis: 'elapsed', minutes: 1440 } }] }),
        ]),
      ],
      [],
    );
    assert.equal(res.status, 'feasible');
    const a = findTiming(res, 'sp', 'a');
    assert.equal(a.start, at(0, 8));
    assert.equal(a.end, at(1, 16));
    assert.deepEqual(a.segments, [
      { start: at(0, 8), end: at(0, 12) },
      { start: at(1, 12), end: at(1, 16) },
    ]);
    assert.equal(a.pauses.length, 1);
    assert.equal(a.pauses[0]!.cutId, 'c1');
    assert.equal(a.pauses[0]!.start, at(0, 12));
    assert.equal(a.pauses[0]!.end, at(1, 12));
    assert.equal(a.pauses[0]!.basis, 'elapsed');
  });

  it('coloca una tarea dividida hacia atrás contra finishBy con pausa exacta', () => {
    const res = scheduleMultiProject(
      [
        project('bs', 'Inversa dividida', [
          mt('a', 180, {
            constraint: { kind: 'ALAP', at: null },
            cuts: [{ id: 'c1', after: 60, gap: { basis: 'elapsed', minutes: 120 } }],
          }),
        ], { calendarId: 'standard', calendars: [stdCal()], backward: { finishBy: at(1, 16), useStart: false } }),
      ],
      [],
    );
    assert.equal(res.status, 'feasible', res.conflicts.map((x) => x.message).join(' | '));
    const a = findTiming(res, 'bs', 'a');
    assert.equal(a.start, at(1, 11));
    assert.equal(a.end, at(1, 16));
    assert.deepEqual(a.segments, [
      { start: at(1, 11), end: at(1, 12) },
      { start: at(1, 14), end: at(1, 16) },
    ]);
    assert.equal(a.pauses.length, 1);
    assert.equal(a.pauses[0]!.cutId, 'c1');
    assert.equal(a.pauses[0]!.start, at(1, 12));
    assert.equal(a.pauses[0]!.end, at(1, 14));
  });

  function recurrenceProject(slotBState: 'active' | 'cancelled', includeSlotB: boolean): MultiProjectInputProject {
    const series: TaskSeries = {
      id: 'series-1',
      zone: 'UTC',
      revisions: [],
      ended: false,
      slots: [
        { id: 'slot-a', nominal: '2026-01-05T08:00', instant: at(0, 8), revision: 1, state: 'active' },
        { id: 'slot-b', nominal: '2026-01-07T08:00', instant: at(2, 8), revision: 1, state: slotBState },
      ],
    };
    const tasks = [mt('slot-a', 120), ...(includeSlotB ? [mt('slot-b', 120)] : [])];
    return project('rec', 'Recurrente', tasks, { series: [series] });
  }

  it('mantiene la identidad nominal de recurrencias materializadas sin redirigir entre ranuras', () => {
    const src = project('src', 'Origen', [mt('s', 240)]); // lunes 08:00-12:00
    const res = scheduleMultiProject(
      [src, recurrenceProject('active', true)],
      [link('xd-rec', 'src', 's', 'rec', 'slot-b', { type: 'FS' })],
    );
    assert.equal(res.status, 'feasible', res.conflicts.map((x) => x.message).join(' | '));
    assert.deepEqual(spanOf(res, 'rec', 'slot-a'), [at(0, 8), at(0, 10)]);
    // La ranura B conserva su instante nominal (miércoles 08:00) aunque el vínculo externo
    // solo imponga un inicio mínimo el lunes 12:00.
    assert.deepEqual(spanOf(res, 'rec', 'slot-b'), [at(2, 8), at(2, 10)]);
    assert.notEqual(taskNodeKey('rec', 'slot-a'), taskNodeKey('rec', 'slot-b'));
    assert.equal(res.timings.length, 3);

    // Ranura cancelada con tarea aún presente: sigue en su fecha nominal, no se redirige a la ranura A.
    const cancelled = scheduleMultiProject(
      [project('src', 'Origen', [mt('s', 240)]), recurrenceProject('cancelled', true)],
      [link('xd-rec', 'src', 's', 'rec', 'slot-b', { type: 'FS' })],
    );
    assert.equal(cancelled.status, 'feasible');
    assert.deepEqual(spanOf(cancelled, 'rec', 'slot-a'), [at(0, 8), at(0, 10)]);
    assert.deepEqual(spanOf(cancelled, 'rec', 'slot-b'), [at(2, 8), at(2, 10)]);

    // Tarea eliminada: no se sintetiza ninguna fecha y el vínculo se diagnostica como roto.
    const deleted = scheduleMultiProject(
      [project('src', 'Origen', [mt('s', 240)]), recurrenceProject('cancelled', false)],
      [link('xd-rec', 'src', 's', 'rec', 'slot-b', { type: 'FS' })],
    );
    assert.equal(deleted.status, 'feasible');
    assert.equal(deleted.timings.some((t) => t.taskId === 'slot-b'), false);
    assert.deepEqual(spanOf(deleted, 'rec', 'slot-a'), [at(0, 8), at(0, 10)]);
    assert.equal(deleted.staleOrBrokenLinks, 1);
    assert.ok(deleted.conflicts.some((c) => c.kind === 'broken-link' && c.severity === 'warning'));
  });
});

describe('CHR-206-B · Holguras, vínculos conductores y cadenas críticas', () => {
  it('calcula ES/EF/LS/LF, holgura total y libre, vínculo conductor y cadena crítica inter-proyecto', () => {
    const pa = project('proj-a', 'Proyecto A', [mt('a1', 240), mt('a2', 240)], {
      links: [{ id: 'da', predecessorId: 'a1', successorId: 'a2', type: 'FS', lag: 0, basis: 'working' }],
    });
    const pb = project('proj-b', 'Proyecto B', [mt('b1', 480), mt('b2', 240)]);
    const res = scheduleMultiProject([pa, pb], [link('xd-chain', 'proj-a', 'a2', 'proj-b', 'b2', { type: 'FS' })]);
    assert.equal(res.status, 'feasible', res.conflicts.map((x) => x.message).join(' | '));

    assert.deepEqual(spanOf(res, 'proj-a', 'a1'), [at(0, 8), at(0, 12)]);
    assert.deepEqual(spanOf(res, 'proj-a', 'a2'), [at(0, 12), at(0, 16)]);
    assert.deepEqual(spanOf(res, 'proj-b', 'b1'), [at(0, 8), at(0, 16)]);
    assert.deepEqual(spanOf(res, 'proj-b', 'b2'), [at(1, 8), at(1, 12)]);

    const a1 = findTiming(res, 'proj-a', 'a1');
    const a2 = findTiming(res, 'proj-a', 'a2');
    const b1 = findTiming(res, 'proj-b', 'b1');
    const b2 = findTiming(res, 'proj-b', 'b2');
    assert.equal(a1.critical, true);
    assert.equal(a2.critical, true);
    assert.equal(b2.critical, true);
    assert.equal(a1.totalFloatMinutes, 0);
    assert.equal(a2.totalFloatMinutes, 0);
    assert.equal(b2.totalFloatMinutes, 0);
    assert.deepEqual(a1.drivingLinkIds, ['proj-a:da']);
    assert.deepEqual(a2.drivingLinkIds, ['xd-chain']);
    assert.deepEqual(a2.earlyStart < a2.lateStart!, false);
    assert.equal(b1.critical, false);
    assert.equal(b1.totalFloatMinutes, 240);
    assert.equal(b1.freeFloatMinutes, 240);
    assert.equal(b1.negativeFloat, false);

    assert.deepEqual(res.criticalChains, [[taskNodeKey('proj-a', 'a1'), taskNodeKey('proj-a', 'a2'), taskNodeKey('proj-b', 'b2')]]);
    assert.ok(res.criticalLinkIds.includes('proj-a:da'));
    assert.ok(res.criticalLinkIds.includes('xd-chain'));
  });

  it('respeta la preferencia ALAP en proyectos directos sin convertirla en restricción dura', () => {
    const pa = project('pa', 'Preferencia A', [mt('a1', 240), mt('a2', 720, { constraint: { kind: 'ALAP', at: null } })], {
      links: [{ id: 'da', predecessorId: 'a1', successorId: 'a2', type: 'FS', lag: 0, basis: 'working' }],
    });
    const pb = project('pb', 'Preferencia B', [mt('anchor', 960), mt('flex', 240, { constraint: { kind: 'ALAP', at: null } })]);
    const res = scheduleMultiProject([pa, pb], []);
    assert.equal(res.status, 'feasible');

    assert.deepEqual(spanOf(res, 'pa', 'a1'), [at(0, 8), at(0, 12)]);
    assert.deepEqual(spanOf(res, 'pa', 'a2'), [at(0, 12), at(1, 16)]);

    const anchor = findTiming(res, 'pb', 'anchor');
    const flex = findTiming(res, 'pb', 'flex');
    assert.deepEqual([anchor.start, anchor.end], [at(0, 8), at(1, 16)]);
    assert.equal(anchor.critical, true);
    assert.deepEqual([flex.start, flex.end], [at(1, 12), at(1, 16)]);
    assert.equal(flex.critical, false);
    assert.equal(flex.totalFloatMinutes, 720);
    assert.ok(flex.reasons.includes('Preferencia ALAP'));
  });
});

describe('CHR-206-B · Direcciones mixtas directo/inverso entre proyectos', () => {
  it('directo → inverso no liberado: la tarea ALAP se coloca contra finishBy', () => {
    const res = scheduleMultiProject(
      [
        project('proj-a', 'Directo', [mt('a1', 240)]),
        project('proj-b', 'Inverso', [mt('b1', 480, { constraint: { kind: 'ALAP', at: null } })], {
          backward: { finishBy: at(4, 16), useStart: false },
        }),
      ],
      [link('xd-fb', 'proj-a', 'a1', 'proj-b', 'b1', { type: 'FS' })],
    );
    assert.equal(res.status, 'feasible', res.conflicts.map((x) => x.message).join(' | '));
    assert.deepEqual(spanOf(res, 'proj-a', 'a1'), [at(0, 8), at(0, 12)]);
    assert.deepEqual(spanOf(res, 'proj-b', 'b1'), [at(4, 8), at(4, 16)]);
    assert.equal(res.byProject.find((p) => p.projectId === 'proj-b')!.direction, 'backward');
    assert.equal(res.byProject.find((p) => p.projectId === 'proj-a')!.direction, 'forward');
  });

  it('inverso no liberado → directo: el proyecto directo se ancla tras la posición inversa', () => {
    const res = scheduleMultiProject(
      [
        project('proj-b', 'Inverso', [mt('b1', 480, { constraint: { kind: 'ALAP', at: null } })], {
          backward: { finishBy: at(4, 16), useStart: false },
        }),
        project('proj-c', 'Directo', [mt('c1', 480)]),
      ],
      [link('xd-bf', 'proj-b', 'b1', 'proj-c', 'c1', { type: 'FS' })],
    );
    assert.equal(res.status, 'feasible', res.conflicts.map((x) => x.message).join(' | '));
    assert.deepEqual(spanOf(res, 'proj-b', 'b1'), [at(4, 8), at(4, 16)]);
    assert.deepEqual(spanOf(res, 'proj-c', 'c1'), [at(7, 8), at(7, 16)]);
    const c1 = findTiming(res, 'proj-c', 'c1');
    assert.equal(c1.critical, true);
    assert.equal(res.byProject.find((p) => p.projectId === 'proj-b')!.direction, 'backward');
    assert.equal(res.byProject.find((p) => p.projectId === 'proj-c')!.direction, 'forward');
  });

  it('detecta conflicto cuando el destino inverso no cabe antes de finishBy', () => {
    const res = scheduleMultiProject(
      [
        project('proj-a', 'Directo tardío', [mt('a1', 480, { constraint: { kind: 'SNET', at: at(1, 8) } })]),
        project('proj-b', 'Inverso acotado', [mt('b1', 480)], {
          backward: { finishBy: at(0, 16), useStart: false },
        }),
      ],
      [link('xd-conflict', 'proj-a', 'a1', 'proj-b', 'b1', { type: 'FS' })],
    );
    assert.equal(res.status, 'infeasible');
    assert.ok(res.conflicts.some((c) => c.severity === 'error' && c.kind === 'constraint' && c.message.includes('holgura negativa')));
    assert.equal(res.byProject.find((p) => p.projectId === 'proj-b')!.deadlineMissed, true);
    assert.deepEqual(spanOf(res, 'proj-a', 'a1'), [at(1, 8), at(1, 16)]);
    // La tarea destino conserva sus primeras fechas calculadas honestas: miércoles 08:00-16:00.
    assert.deepEqual(spanOf(res, 'proj-b', 'b1'), [at(2, 8), at(2, 16)]);
  });

  it('inverso liberado (useStart): ASAP queda en sus primeras fechas y ALAP se aparta contra finishBy', () => {
    const res = scheduleMultiProject(
      [
        project('proj-x', 'Inverso liberado', [mt('e', 240), mt('l', 240, { constraint: { kind: 'ALAP', at: null } })], {
          links: [{ id: 'de', predecessorId: 'e', successorId: 'l', type: 'FS', lag: 0, basis: 'working' }],
          backward: { finishBy: at(4, 16), useStart: true },
        }),
      ],
      [],
    );
    assert.equal(res.status, 'feasible', res.conflicts.map((x) => x.message).join(' | '));
    const e = findTiming(res, 'proj-x', 'e');
    const l = findTiming(res, 'proj-x', 'l');
    assert.deepEqual([e.start, e.end], [at(0, 8), at(0, 12)]);
    assert.deepEqual([l.start, l.end], [at(4, 12), at(4, 16)]);
    assert.equal(e.critical, false);
    assert.equal(l.critical, false);
    assert.equal(e.totalFloatMinutes, 1920);
    assert.equal(l.totalFloatMinutes, 1920);
    assert.equal(res.byProject.find((p) => p.projectId === 'proj-x')!.direction, 'backward');
  });

  it('rechaza ASAP sin inicio mínimo en un proyecto inverso no liberado con diagnóstico explícito', () => {
    const res = scheduleMultiProject(
      [
        project('proj-r', 'Inverso sin ancla', [mt('r', 480)], {
          backward: { finishBy: at(4, 16), useStart: false },
        }),
      ],
      [],
    );
    assert.equal(res.status, 'infeasible');
    assert.ok(res.conflicts.some((c) => c.kind === 'preference' && c.severity === 'error' && c.message.includes('ASAP')));
    assert.equal(res.timings.length, 0);
  });
});

describe('CHR-206-B · Diagnósticos de factibilidad, progreso y cancelación', () => {
  it('informa un ciclo global con traza legible y sin fechas', () => {
    const pa = project('proj-a', 'Proyecto A', [mt('a1', 240), mt('a2', 240)], {
      links: [{ id: 'da', predecessorId: 'a1', successorId: 'a2', type: 'FS', lag: 0, basis: 'working' }],
    });
    const pb = project('proj-b', 'Proyecto B', [mt('b1', 240), mt('b2', 240)], {
      links: [{ id: 'db', predecessorId: 'b1', successorId: 'b2', type: 'FS', lag: 0, basis: 'working' }],
    });
    const res = scheduleMultiProject([pa, pb], [
      link('xd-1', 'proj-a', 'a2', 'proj-b', 'b1', { type: 'FS' }),
      link('xd-2', 'proj-b', 'b2', 'proj-a', 'a1', { type: 'FS' }),
    ]);
    assert.equal(res.status, 'cycle');
    assert.ok(res.cycle);
    assert.equal(res.cycle!.hasCycle, true);
    assert.equal(res.cycle!.steps.length, 4);
    assert.ok(res.cycle!.steps.some((s) => s.linkScope === 'internal') && res.cycle!.steps.some((s) => s.linkScope === 'external'));
    assert.equal(res.cycle!.message.includes('→'), true);
    assert.ok(res.conflicts.some((c) => c.kind === 'cycle' && c.severity === 'error'));
    assert.equal(res.timings.length, 0);
    assert.equal(res.activeExternalLinks, 2);
  });

  it('emite fases de progreso ordenadas con porcentajes crecientes', () => {
    const phases: Array<[string, number]> = [];
    const options: MultiProjectScheduleOptions = { onProgress: (phase, percent) => phases.push([phase, percent]) };
    const res = scheduleMultiProject(
      [project('src', 'Origen', [mt('s', 240)]), project('tgt', 'Destino', [mt('t', 120)])],
      [link('xd', 'src', 's', 'tgt', 't', { type: 'FS' })],
      options,
    );
    assert.equal(res.status, 'feasible');
    assert.deepEqual(phases, [
      ['graph', 10],
      ['calendars', 25],
      ['early', 45],
      ['late', 70],
      ['critical', 88],
      ['done', 100],
    ]);
  });

  it('cancela de inmediato y entre claves sin producir fechas parciales', () => {
    const projects = [project('pa', 'Proyecto', [mt('a1', 240), mt('a2', 240)])];
    const immediate = scheduleMultiProject(projects, [], { shouldCancel: () => true });
    assert.equal(immediate.status, 'canceled');
    assert.equal(immediate.timings.length, 0);

    let calls = 0;
    const between = scheduleMultiProject(projects, [], { shouldCancel: () => ++calls > 1 });
    assert.equal(between.status, 'canceled');
    assert.equal(between.timings.length, 0);
    assert.equal(calls, 2);
  });

  it('notifica limit-exceeded cuando se agota el presupuesto de días de calendario', () => {
    const tasks = Array.from({ length: 14 }, (_, i) => mt(`t${String(i).padStart(2, '0')}`, HORIZON_MINUTES - 1440));
    const res = scheduleMultiProject(
      [project('huge', 'Horizonte', tasks, { calendarId: 'cal24', calendars: [cal24()] })],
      [],
      { budgetLimit: 50_000 },
    );
    assert.equal(res.status, 'limit-exceeded');
    assert.ok(res.conflicts.some((c) => c.kind === 'budget' && c.severity === 'error'));
    assert.equal(res.diagnostics.budgetLimit, 50_000);
    assert.equal(res.timings.length, 0);
  });

  it('avisa de fecha límite superada sin declarar infactible el plan', () => {
    const res = scheduleMultiProject([project('dl', 'Plazo', [mt('d', 480, { deadline: at(0, 12) })])], []);
    assert.equal(res.status, 'feasible');
    const d = findTiming(res, 'dl', 'd');
    assert.equal(d.deadlineMissed, true);
    const warning = res.conflicts.find((c) => c.kind === 'deadline');
    assert.ok(warning);
    assert.equal(warning!.severity, 'warning');
    assert.match(warning!.message, /fecha límite/);
  });

  it('cuenta y advierte vínculos suspendidos, obsoletos y rotos sin aplicarlos', () => {
    const pa = project('proj-a', 'Proyecto A', [mt('a1', 240)]);
    const pb = project('proj-b', 'Proyecto B', [mt('b1', 120), mt('b2', 120)]);
    const links = [
      link('xd-ok', 'proj-a', 'a1', 'proj-b', 'b1', { type: 'FS' }),
      link('xd-sus', 'proj-a', 'a1', 'proj-b', 'b2', { type: 'SS', status: 'suspended' }),
      link('xd-stale', 'proj-a', 'a1', 'proj-b', 'b2', { type: 'FS', status: 'stale', statusReason: 'Linaje restaurado' }),
      link('xd-broken', 'proj-a', 'a1', 'proj-b', 'ghost', { type: 'FS', status: 'broken', statusReason: 'Tarea destino eliminada' }),
      link('xd-ghost', 'proj-a', 'ghost-src', 'proj-b', 'b2', { type: 'FS', status: 'valid' }),
    ];
    const res = scheduleMultiProject([pa, pb], links);
    assert.equal(res.status, 'feasible');
    assert.equal(res.activeExternalLinks, 1);
    assert.equal(res.suspendedExternalLinks, 1);
    assert.equal(res.staleOrBrokenLinks, 3);
    assert.deepEqual(spanOf(res, 'proj-b', 'b1'), [at(0, 12), at(0, 14)]);
    assert.deepEqual(spanOf(res, 'proj-b', 'b2'), [at(0, 8), at(0, 10)]);
    const kinds = res.conflicts.map((c) => `${c.kind}:${c.severity}:${c.linkIds.join(',')}`).sort();
    assert.deepEqual(kinds, [
      'broken-link:warning:xd-broken',
      'broken-link:warning:xd-ghost',
      'stale-link:warning:xd-stale',
    ]);
    assert.equal(res.conflicts.some((c) => c.severity === 'error'), false);
  });
});

describe('GP-QA-001 · ventanas de cartera', () => {
  for (const gap of [0, 120]) {
    it('MFO fija el fin, no el inicio, con pausa de ' + gap, () => {
      const res = scheduleMultiProject([
        project('p', 'Origen', [mt('a', 120, {
          constraint: { kind: 'MFO', at: at(0, 14) },
          cuts: gap ? [{ id: 'pause', after: 60, gap: { basis: 'elapsed', minutes: gap } }] : [],
        })]),
        project('q', 'Entrega', [mt('b', 60)]),
      ], [link('fs', 'p', 'a', 'q', 'b', { type: 'FS' })]);
      assert.equal(res.status, 'feasible', res.conflicts.map(c => c.message).join(' | '));
      assert.deepEqual(spanOf(res, 'p', 'a'), [at(0, 12) - gap, at(0, 14)]);
      assert.deepEqual(spanOf(res, 'q', 'b'), [at(0, 14), at(0, 15)]);
    });
  }

  it('ALAP inversa respeta la sucesora directa aunque otra rama tenga holgura', () => {
    const res = scheduleMultiProject([
      project('p', 'Origen', [mt('a', 120, { constraint: { kind: 'ALAP', at: null } })], {
        backward: { finishBy: at(4, 16), useStart: true },
      }),
      project('q', 'Entrega', [mt('b', 60), mt('long', 480)]),
    ], [link('fs', 'p', 'a', 'q', 'b', { type: 'FS' })]);
    assert.equal(res.status, 'feasible', res.conflicts.map(c => c.message).join(' | '));
    assert.deepEqual(spanOf(res, 'p', 'a'), [at(0, 8), at(0, 10)]);
    assert.deepEqual(spanOf(res, 'q', 'b'), [at(0, 10), at(0, 11)]);
  });
});

it('GP-QA-001 · oráculo minuto a minuto de enlaces mixtos con desfase', () => {
  // One 08:00–16:00 shift. Enumerate legal starts independently of the engine:
  // minimize the forward start, then maximize the reverse start at that instant.
  for (const type of ['FS', 'SS', 'FF', 'SF'] as const) {
    for (const lagMinutes of [-30, 0, 90]) {
      const pairs = [];
      for (let b = 0; b <= 420 && !pairs.length; b++) {
        for (let a = 360; a >= 0; a--) {
          if (a + (type[0] === 'F' ? 120 : 0) + lagMinutes <= b + (type[1] === 'F' ? 60 : 0)) {
            pairs.push([a, b]);
            break;
          }
        }
      }
      const result = scheduleMultiProject([
        project('p', 'Origen', [mt('a', 120, { constraint: { kind: 'ALAP', at: null } })], {
          backward: { finishBy: at(0, 16), useStart: true },
        }),
        project('q', 'Entrega', [mt('b', 60), mt('long', 480)]),
      ], [link('edge', 'p', 'a', 'q', 'b', { type, lagMinutes, lagBasis: 'elapsed' })]);
      assert.equal(result.status, 'feasible', type + ' ' + lagMinutes);
      assert.deepEqual([findTiming(result, 'p', 'a').start - at(0, 8),
        findTiming(result, 'q', 'b').start - at(0, 8)], pairs[0], type + ' ' + lagMinutes);
    }
  }
});
