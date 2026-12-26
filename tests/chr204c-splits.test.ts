import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { strFromU8, unzipSync } from 'fflate';
import {
  calculatePlanCosts,
  captureEconomicBaseline,
  plannedAt,
} from '../engine/management-economics.js';
import { newManagement } from '../engine/management-types.js';
import { exportMspdiXml } from '../engine/mspdi.js';
import { WorkAxis, CalendarIndex } from '../engine/professional-calendar.js';
import { classifyPlanDelta } from '../engine/professional-cache.js';
import {
  addTaskCommand,
  deleteTasksCommand,
  duplicateTasksCommand,
  indentTasksCommand,
  updateTaskCommand,
} from '../engine/professional-commands.js';
import { createMinuteProject } from '../engine/professional-conversion.js';
import { exportProfessionalCsv } from '../engine/professional-csv.js';
import { applyPlanPatch, createPlanPatch } from '../engine/professional-history-stack.js';
import { isSeriesException, previewSeries } from '../engine/professional-recurrence.js';
import { buildProfessionalReport } from '../engine/professional-reports.js';
import { analyzeMinuteLoad, editTaskQuantity } from '../engine/professional-resources.js';
import { scheduleProfessional } from '../engine/professional-scheduler.js';
import {
  joinAllCutsCommand,
  previewSplitConsequences,
  removeTaskCutCommand,
  resizeTaskBlockCommand,
  splitTaskCommand,
  updateTaskCutCommand,
} from '../engine/professional-split-commands.js';
import {
  earliestWithCuts,
  latestWithCuts,
  placeWithCuts,
  splitSummary,
  type SplitAxis,
} from '../engine/professional-splits.js';
import {
  emptyMinuteTask,
  HORIZON_MINUTES,
  MAX_CUTS_PER_TASK,
  newProfessionalPlan,
  type Interval,
  type MinuteCalendar,
  type ProfessionalPlan,
  type TaskCut,
} from '../engine/professional-types.js';
import { validateProfessionalPlan } from '../engine/professional-validation.js';
import { exportProfessionalXlsx } from '../engine/professional-xlsx.js';
import type { RecurrenceRule, SeriesTemplate } from '../engine/recurrence-model.js';
import { validateProjectPayload } from '../engine/validation.js';
import {
  AsyncDraftJournal,
  LOCAL_STORAGE_FALLBACK_MAX_CHARS,
  MemoryDraftBackend,
} from '../src/app/services/async-drafts.js';
import fs from 'node:fs';
import path from 'node:path';

const DAY_0 = Date.UTC(2026, 0, 5, 0, 0) / 60000; // Mon 2026-01-05 00:00 UTC
const at = (hour: number, min = 0) => DAY_0 + hour * 60 + min;

function splitShiftCalendar(id: string, name: string, shifts: Array<{ start: number; end: number }>): MinuteCalendar {
  return {
    id,
    name,
    week: Array.from({ length: 7 }, (_, d) => (d >= 1 && d <= 5 ? shifts : [])),
    exceptions: [],
  };
}

function makeRefPlan(): ProfessionalPlan {
  const calProj = splitShiftCalendar('proj', 'Proyecto 08-12/13-17', [
    { start: 480, end: 720 },
    { start: 780, end: 1020 },
  ]);
  const calB = splitShiftCalendar('calB', 'B 09-12/14-16', [
    { start: 540, end: 720 },
    { start: 840, end: 960 },
  ]);
  return {
    engine: 'working-minutes/v2',
    backward: { finishBy: at(17), useStart: false },
    timeZone: 'UTC',
    start: at(8),
    minutesPerDay: 480,
    minutesPerWeek: 2400,
    calendarId: 'proj',
    calendars: [calProj, calB],
    tasks: [],
    dependencies: [],
    resources: [],
  };
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Completely independent minute-by-minute oracle (does NOT invoke placeWithCuts,
 * earliestWithCuts, or latestWithCuts) to cross-check split monotonicity and exactness.
 */
function oraclePlaceSplit(
  workingSet: ReadonlySet<number>,
  first: number,
  last: number,
  bound: number,
  duration: number,
  cuts: readonly TaskCut[],
  continuousWithoutCalendar: boolean,
): { start: number; end: number; segments: Interval[] } | null {
  const consume = (from: number, need: number): { start: number; end: number; segs: Interval[] } | null => {
    if (continuousWithoutCalendar) {
      if (from < first || from + need > last) return null;
      return { start: from, end: from + need, segs: [{ start: from, end: from + need }] };
    }
    let rem = need;
    const segs: Interval[] = [];
    for (let m = from; m < last; m++) {
      if (!workingSet.has(m)) continue;
      const prev = segs.at(-1);
      if (prev && prev.end === m) prev.end = m + 1;
      else segs.push({ start: m, end: m + 1 });
      rem--;
      if (rem === 0) return { start: segs[0]!.start, end: segs.at(-1)!.end, segs };
    }
    return null;
  };

  let cursor = bound;
  let done = 0;
  const allSegs: Interval[] = [];
  for (let i = 0; i <= cuts.length; i++) {
    const cut = cuts[i];
    const target = cut ? cut.after : duration;
    const placed = consume(cursor, target - done);
    if (!placed) return null;
    for (const s of placed.segs) {
      const prev = allSegs.at(-1);
      if (prev && prev.end === s.start) prev.end = s.end;
      else allSegs.push({ ...s });
    }
    done = target;
    if (!cut) break;
    const gapStart = placed.end;
    if (cut.gap.basis === 'elapsed') {
      cursor = gapStart + cut.gap.minutes;
    } else if (cut.gap.basis === 'resumeNotBefore') {
      cursor = Math.max(gapStart, cut.gap.at);
    } else {
      let skip = cut.gap.minutes;
      let m = gapStart;
      while (skip > 0 && m <= last) {
        if (workingSet.has(m)) skip--;
        m++;
      }
      if (skip > 0) return null;
      cursor = m;
    }
    if (cursor > last) return null;
  }
  return allSegs.length ? { start: allSegs[0]!.start, end: allSegs.at(-1)!.end, segments: allSegs } : null;
}

describe('CHR-204-C — División temporal, interrupciones y reanudaciones', () => {
  it('verifica las 10 referencias exactas de CHR-204-D (incluyendo #6 salto discontinuo en pausa)', () => {
    const checkAB = (
      type: 'FS' | 'SS' | 'FF' | 'SF',
      basis: 'working' | 'elapsed',
      lag: number,
      extra?: (p: ProfessionalPlan) => void,
    ) => {
      const p = makeRefPlan();
      p.tasks = [
        { ...emptyMinuteTask('A', 'A', 120), constraint: { kind: 'ALAP', at: null } },
        { ...emptyMinuteTask('B', 'B', 60), calendarId: 'calB', constraint: { kind: 'ALAP', at: null } },
      ];
      p.dependencies = [{ id: 'e', predecessorId: 'A', successorId: 'B', type, lag, basis }];
      extra?.(p);
      return scheduleProfessional(p);
    };

    // #1 FS +60 laborable -> A 11-14
    const r1 = checkAB('FS', 'working', 60);
    assert.equal(r1.valid, true);
    assert.deepEqual([r1.byTask.get('A')!.start, r1.byTask.get('A')!.end], [at(11), at(14)]);

    // #2 FS +60 transcurrido -> A 11-14
    const r2 = checkAB('FS', 'elapsed', 60);
    assert.equal(r2.valid, true);
    assert.deepEqual([r2.byTask.get('A')!.start, r2.byTask.get('A')!.end], [at(11), at(14)]);

    // #3 SS -60 laborable -> A 15-17
    const r3 = checkAB('SS', 'working', -60);
    assert.equal(r3.valid, true);
    assert.deepEqual([r3.byTask.get('A')!.start, r3.byTask.get('A')!.end], [at(15), at(17)]);

    // #4 FF +60 laborable -> A 13-15
    const r4 = checkAB('FF', 'working', 60);
    assert.equal(r4.valid, true);
    assert.deepEqual([r4.byTask.get('A')!.start, r4.byTask.get('A')!.end], [at(13), at(15)]);

    // #5 SF +120 laborable -> A 14-16
    const r5 = checkAB('SF', 'working', 120);
    assert.equal(r5.valid, true);
    assert.deepEqual([r5.byTask.get('A')!.start, r5.byTask.get('A')!.end], [at(14), at(16)]);

    // #6 Corte en tarea única D=180, tras 60, pausa elapsed 120, 08-12/13-17, finishBy 17:00
    //    Debe dar EXACTAMENTE 11:00–12:00 y 14:00–16:00 (11:01 -> 17:01 > 17:00 es inviable).
    const p6 = makeRefPlan();
    p6.engine = 'working-minutes/v4';
    p6.tasks = [{
      ...emptyMinuteTask('A', 'Única dividida', 180),
      constraint: { kind: 'ALAP', at: null },
      cuts: [{ id: 'c1', after: 60, gap: { basis: 'elapsed', minutes: 120 }, reason: 'Espera de secado' }],
    }];
    assert.equal('error' in validateProfessionalPlan(p6), false);
    const r6 = scheduleProfessional(p6);
    assert.equal(r6.valid, true);
    const t6 = r6.byTask.get('A')!;
    assert.deepEqual([t6.start, t6.end], [at(11), at(16)]);
    assert.deepEqual(t6.segments, [
      { start: at(11), end: at(12) },
      { start: at(14), end: at(16) },
    ]);
    assert.equal(t6.pauses?.length, 1);
    assert.equal(t6.pauses![0]!.overlapNonWorkingMinutes, 60); // 12:00–13:00 inside pause [12:00, 14:00)
    assert.equal(t6.pauses![0]!.calendarWaitMinutes, 0);
    const s6 = splitSummary(t6);
    assert.equal(s6.activeMinutes, 180);
    assert.equal(s6.elapsedMinutes, 300);
    assert.equal(s6.explicitPauseMinutes, 120);
    assert.equal(s6.nonWorkingInsidePausesMinutes, 60);
    assert.equal(s6.totalIdleMinutes, 120);

    // Verify 11:01 indeed overflows Mon 17:00 into Tue 08:01
    const cal6 = new CalendarIndex('UTC', p6.calendars).calendar('proj');
    const axis6: SplitAxis = {
      work: new WorkAxis(at(0), at(48), cal6, () => {}),
      duration: 180,
      continuous: false,
      continuousWithoutCalendar: false,
    };
    const at1101 = placeWithCuts(axis6, at(11, 1), p6.tasks[0]!.cuts!, axis6.work);
    assert.equal(at1101?.end, at(32, 1)); // Tue 08:01 > Mon 17:00

    // #7 A fijada 13-15 y FS +60 laborable -> imposible
    const r7 = checkAB('FS', 'working', 60, (p) => {
      p.tasks[0]!.manual = { start: at(13), end: at(15) };
    });
    assert.equal(r7.valid, false);

    // #8 Hito aislado objetivo 12:30 -> 12:30-12:30
    const p8 = makeRefPlan();
    p8.backward = { finishBy: at(12, 30), useStart: false };
    p8.tasks = [{ ...emptyMinuteTask('M', 'Hito', 0), constraint: { kind: 'ALAP', at: null } }];
    const r8 = scheduleProfessional(p8);
    assert.equal(r8.valid, true);
    assert.deepEqual([r8.byTask.get('M')!.start, r8.byTask.get('M')!.end], [at(12, 30), at(12, 30)]);

    // #9 Sucesora fija 13-14 en eje de A, FS +60 laborable -> A 09-11
    const r9 = checkAB('FS', 'working', 60, (p) => {
      p.tasks[1]!.calendarId = 'proj';
      p.tasks[1]!.manual = { start: at(13), end: at(14) };
    });
    assert.equal(r9.valid, true);
    assert.deepEqual([r9.byTask.get('A')!.start, r9.byTask.get('A')!.end], [at(9), at(11)]);

    // #10 Misma sucesora, FS +60 transcurrido -> A 10-12
    const r10 = checkAB('FS', 'elapsed', 60, (p) => {
      p.tasks[1]!.calendarId = 'proj';
      p.tasks[1]!.manual = { start: at(13), end: at(14) };
    });
    assert.equal(r10.valid, true);
    assert.deepEqual([r10.byTask.get('A')!.start, r10.byTask.get('A')!.end], [at(10), at(12)]);
  });

  it('oráculo exhaustivo minuto a minuto (600 casos sembrados con 1-2 cortes, working/elapsed/resumeNotBefore)', () => {
    const rng = mulberry32(20403);
    const W = 18;
    for (let trial = 0; trial < 600; trial++) {
      const workInts: Interval[] = [];
      const workSet = new Set<number>();
      let cur = 0;
      while (cur < W) {
        if (rng() > 0.3) {
          const prev = workInts.at(-1);
          if (prev && prev.end === cur) prev.end = cur + 1;
          else workInts.push({ start: cur, end: cur + 1 });
          workSet.add(cur);
        }
        cur++;
      }
      if (workSet.size < 3) continue;
      const workAxis = new WorkAxis(0, W, (day) => (day === 0 ? workInts : []), () => {});
      const continuousWithoutCalendar = rng() < 0.12;
      const maxDur = continuousWithoutCalendar ? Math.min(8, W - 2) : Math.min(workSet.size, 6);
      const duration = Math.max(2, Math.floor(rng() * (maxDur - 1)) + 2);

      // Generate 1 or 2 strictly increasing cuts.
      const cutCount = duration >= 3 && rng() < 0.45 ? 2 : 1;
      const positions = new Set<number>();
      while (positions.size < cutCount) positions.add(1 + Math.floor(rng() * (duration - 1)));
      const sortedPos = [...positions].sort((a, b) => a - b);
      const cuts: TaskCut[] = sortedPos.map((after, idx) => {
        const pick = rng();
        if (pick < 0.34) return { id: `c${idx}`, after, gap: { basis: 'elapsed', minutes: 1 + Math.floor(rng() * 4) } };
        if (pick < 0.67) return { id: `c${idx}`, after, gap: { basis: 'working', minutes: 1 + Math.floor(rng() * 3) } };
        return { id: `c${idx}`, after, gap: { basis: 'resumeNotBefore', at: Math.floor(rng() * (W - 1)) } };
      });

      const axis: SplitAxis = {
        work: workAxis,
        duration,
        continuous: false,
        continuousWithoutCalendar,
      };

      // Exhaustive feasible placements from every start minute 0..W-1
      const all: Array<{ s: number; e: number; segs: Interval[] }> = [];
      for (let bound = 0; bound <= W; bound++) {
        const oracle = oraclePlaceSplit(workSet, 0, W, bound, duration, cuts, continuousWithoutCalendar);
        const fast = placeWithCuts(axis, bound, cuts, workAxis);
        if (oracle === null) {
          assert.equal(fast, null, `trial=${trial} bound=${bound} expected null`);
        } else {
          assert.ok(fast !== null, `trial=${trial} bound=${bound} expected placement`);
          assert.equal(fast.start, oracle.start, `trial=${trial} bound=${bound} start`);
          assert.equal(fast.end, oracle.end, `trial=${trial} bound=${bound} end`);
          assert.deepEqual(fast.segments, oracle.segments, `trial=${trial} bound=${bound} segments`);
          all.push({ s: oracle.start, e: oracle.end, segs: oracle.segments });
        }
      }

      // Check earliestWithCuts & latestWithCuts against brute-force feasible set
      const lbS = Math.floor(rng() * W);
      const lbE = lbS + Math.floor(rng() * (W - lbS));
      const ubS = Math.floor(rng() * W);
      const ubE = ubS + Math.floor(rng() * (W - ubS));

      const expectedEarliest = all.find((x) => x.s >= lbS && x.e >= lbE) ?? null;
      const gotEarliest = earliestWithCuts(axis, cuts, { start: lbS, end: lbE }, workAxis);
      assert.equal(gotEarliest?.start ?? null, expectedEarliest?.s ?? null, `earliest start trial=${trial}`);
      assert.equal(gotEarliest?.end ?? null, expectedEarliest?.e ?? null, `earliest end trial=${trial}`);

      const expectedLatest = [...all].reverse().find((x) => x.s <= ubS && x.e <= ubE) ?? null;
      const gotLatest = latestWithCuts(axis, cuts, { start: ubS, end: ubE }, workAxis);
      assert.equal(gotLatest?.start ?? null, expectedLatest?.s ?? null, `latest start trial=${trial}`);
      assert.equal(gotLatest?.end ?? null, expectedLatest?.e ?? null, `latest end trial=${trial}`);
    }
  });

  it('soporta DST (Europe/Madrid), turno nocturno con festivo, múltiples cortes y resumeNotBefore vencida', () => {
    // 1. DST spring forward (2026-03-29) & fall back (2026-10-25)
    const dstPlan: ProfessionalPlan = {
      engine: 'working-minutes/v4',
      timeZone: 'Europe/Madrid',
      start: Date.UTC(2026, 2, 29, 0, 0) / 60000, // 01:00 CET
      minutesPerDay: 480,
      minutesPerWeek: 2400,
      calendarId: 'full',
      calendars: [{
        id: 'full',
        name: '24h',
        week: Array.from({ length: 7 }, () => [{ start: 0, end: 1440 }]),
        exceptions: [],
      }],
      tasks: [{
        ...emptyMinuteTask('dst', 'Cruce DST', 120),
        cuts: [{ id: 'c1', after: 60, gap: { basis: 'elapsed', minutes: 60 } }],
      }],
      dependencies: [],
      resources: [],
    };
    const rDst = scheduleProfessional(dstPlan);
    assert.equal(rDst.valid, true);
    assert.equal(rDst.byTask.get('dst')!.end - rDst.byTask.get('dst')!.start, 180); // 60 + 60 + 60 UTC minutes

    // 2. Night shift (22:00-06:00) crossing holiday + mixed cuts + expired resumeNotBefore
    const nightPlan: ProfessionalPlan = {
      engine: 'working-minutes/v4',
      timeZone: 'UTC',
      start: Date.UTC(2026, 0, 5, 22, 0) / 60000, // Mon 22:00
      minutesPerDay: 480,
      minutesPerWeek: 2400,
      calendarId: 'night',
      calendars: [{
        id: 'night',
        name: 'Nocturno',
        week: Array.from({ length: 7 }, (_, d) => (d >= 1 && d <= 5 ? [{ start: 22 * 60, end: 30 * 60 }] : [])),
        exceptions: [{ date: '2026-01-06', shifts: [], label: 'Reyes' }],
      }],
      tasks: [{
        ...emptyMinuteTask('n1', 'Mantenimiento nocturno', 240),
        cuts: [
          { id: 'c1', after: 60, gap: { basis: 'resumeNotBefore', at: Date.UTC(2026, 0, 5, 22, 30) / 60000 }, reason: 'Fecha vencida' },
          { id: 'c2', after: 120, gap: { basis: 'working', minutes: 120 }, reason: 'Enfriamiento' },
          { id: 'c3', after: 180, gap: { basis: 'elapsed', minutes: 60 }, reason: 'Inspección' },
        ],
      }],
      dependencies: [],
      resources: [],
    };
    const rNight = scheduleProfessional(nightPlan);
    assert.equal(rNight.valid, true);
    assert.ok(rNight.conflicts.some((c) => c.severity === 'warning' && c.message.includes('ya había sido alcanzada')));
    const tNight = rNight.byTask.get('n1')!;
    assert.equal(tNight.pauses![0]!.expired, true);
    assert.equal(tNight.segments.reduce((s, x) => s + (x.end - x.start), 0), 240);

    // 3. Manual task valid exact vs invalid mismatch
    const mPlan = makeRefPlan();
    mPlan.backward = undefined;
    mPlan.engine = 'working-minutes/v4';
    mPlan.tasks = [{
      ...emptyMinuteTask('m1', 'Manual split', 120),
      manual: { start: at(8), end: at(11) }, // 08-09 + pause 09-10 + 10-11
      cuts: [{ id: 'cm', after: 60, gap: { basis: 'elapsed', minutes: 60 } }],
    }];
    assert.equal(scheduleProfessional(mPlan).valid, true);
    mPlan.tasks[0]!.manual = { start: at(8), end: at(10) }; // incompatible with pause
    assert.equal(scheduleProfessional(mPlan).valid, false);
  });

  it('valida fixed-duration/fixed-work/fixed-units, resizeTaskBlockCommand, hitos y tareas resumen', () => {
    const p = newProfessionalPlan('UTC', at(8));
    p.resources = [{ id: 'r1', name: 'Dev', kind: 'person', calendarId: null, capacityPct: 100, rate: 50, unit: '', availability: [] }];
    p.tasks = [
      { ...emptyMinuteTask('fd', 'Duración fija', 180), type: 'fixed-duration' },
      { ...emptyMinuteTask('sib', 'Hermana', 60) },
      { ...emptyMinuteTask('fw', 'Trabajo fijo', 122), type: 'fixed-work', work: 61, assignments: [{ resourceId: 'r1', amount: 50 }] },
      { ...emptyMinuteTask('mile', 'Hito', 0) },
    ];

    // Fixed-work: 61 min-persona al 50% = 122 effective minutes, split at 60 -> blocks [60, 62]
    const splitFw = splitTaskCommand(p, 'fw', { after: 60, gap: { basis: 'elapsed', minutes: 30 } });
    assert.equal(splitFw.ok, true);
    assert.equal(splitFw.plan.engine, 'working-minutes/v4');
    // resizeTaskBlockCommand MUST refuse silent allocation change on fixed-work!
    const badResizeFw = resizeTaskBlockCommand(splitFw.plan, 'fw', 0, 90);
    assert.equal(badResizeFw.ok, false);

    // Fixed-duration: resizing block 0 shifts downstream cut offset and duration
    const splitFd = splitTaskCommand(splitFw.plan, 'fd', { after: 60, gap: { basis: 'working', minutes: 60 } });
    assert.equal(splitFd.ok, true);
    const resizedFd = resizeTaskBlockCommand(splitFd.plan, 'fd', 0, 90);
    assert.equal(resizedFd.ok, true);
    assert.equal(resizedFd.plan.tasks.find((t) => t.id === 'fd')!.duration, 210);
    assert.equal(resizedFd.plan.tasks.find((t) => t.id === 'fd')!.cuts![0]!.after, 90);

    // Shrinking duration past cut via updateTaskCommand MUST be rejected
    const shrinkErr = updateTaskCommand(splitFd.plan, 'fd', (t) => editTaskQuantity(t, 'duration', 60, new Map()));
    assert.equal(shrinkErr.ok, false);

    // Milestones rejected
    assert.equal(splitTaskCommand(p, 'mile', { after: 1, gap: { basis: 'elapsed', minutes: 10 } }).ok, false);

    // Converting split task to summary rejected by indent, addTask, and updateTask
    assert.equal(indentTasksCommand(splitFd.plan, ['sib']).ok, false);
    assert.equal(addTaskCommand(splitFd.plan, { ...emptyMinuteTask('child', 'Hija', 30), parentId: 'fd' }).ok, false);
    assert.equal(updateTaskCommand(splitFd.plan, 'sib', (t) => ({ ...t, parentId: 'fd' })).ok, false);
  });

  it('aceptación económica CHR-204-D: 85 EUR exactos y PV estable en 3.000 céntimos durante la pausa', () => {
    const p: ProfessionalPlan = {
      engine: 'working-minutes/v4',
      timeZone: 'UTC',
      start: at(8),
      minutesPerDay: 480,
      minutesPerWeek: 2400,
      calendarId: 'c',
      calendars: [{ id: 'c', name: 'Continuo', week: Array.from({ length: 7 }, () => [{ start: 0, end: 1440 }]), exceptions: [] }],
      resources: [{ id: 'r1', name: 'Consultora', kind: 'person', calendarId: null, capacityPct: 100, rate: 20, unit: '', availability: [] }],
      tasks: [{
        ...emptyMinuteTask('t1', 'Implementación', 180), // 60 min @ 20 €/h + pause 60 min + 120 min @ 30 €/h = 20 + 60 = 80 € + 5 € fijo = 85 €
        assignments: [{ resourceId: 'r1', amount: 100 }],
        cuts: [{ id: 'c1', after: 60, gap: { basis: 'elapsed', minutes: 60 }, reason: 'Pausa contractual' }],
      }],
      dependencies: [],
    };
    const mgmt = newManagement(at(8), 'EUR');
    mgmt.rates = [
      { resourceId: 'r1', from: at(0), amount: 2000, source: 'Tarifa 1' },
      { resourceId: 'r1', from: at(10), amount: 3000, source: 'Tarifa 2' },
    ];
    mgmt.budgets = [{ taskId: 't1', fixed: 500, total: 9000, source: 'Presupuesto' }];
    const sched = scheduleProfessional(p);
    assert.equal(sched.valid, true);
    const costs = calculatePlanCosts(p, mgmt, sched);
    assert.equal(costs[0]!.plannedCost, 8500); // 85.00 EUR exact!
    assert.equal(costs[0]!.budget, 9000);

    // Economic baseline frozen: PV MUST stay strictly 3000 cents across the whole pause [09:00, 10:00]!
    const econBase = captureEconomicBaseline(p, mgmt, sched, 'eb1', 'Base v1', '2026-01-05T08:00:00.000Z');
    const entry = econBase.entries[0]!;
    assert.equal(plannedAt(entry, at(9, 0)), 3000);
    assert.equal(plannedAt(entry, at(9, 30)), 3000);
    assert.equal(plannedAt(entry, at(10, 0)), 3000);
    assert.equal(plannedAt(entry, at(11, 0)), 6000);
    assert.equal(plannedAt(entry, at(12, 0)), 9000);

    // Mutate live plan — baseline MUST remain completely unaffected!
    const liveEdited = joinAllCutsCommand(p, 't1');
    assert.equal(liveEdited.ok, true);
    assert.equal(plannedAt(econBase.entries[0]!, at(9, 30)), 3000);

    // Legacy economic baseline entry (single interval) remains valid
    const legacyEntry = { ...entry, segments: [{ start: entry.start, end: entry.end }] };
    assert.ok(plannedAt(legacyEntry, at(9, 30))! > 3000);
  });

  it('recursos y materiales: la pausa libera capacidad renovable y el material se consume una sola vez', () => {
    const p: ProfessionalPlan = {
      engine: 'working-minutes/v4',
      timeZone: 'UTC',
      start: at(8),
      minutesPerDay: 480,
      minutesPerWeek: 2400,
      calendarId: 'c',
      calendars: [{ id: 'c', name: 'Continuo', week: Array.from({ length: 7 }, () => [{ start: 0, end: 1440 }]), exceptions: [] }],
      resources: [
        { id: 'dev', name: 'Dev', kind: 'person', calendarId: null, capacityPct: 100, rate: 50, unit: '', availability: [] },
        { id: 'mat', name: 'Licencia', kind: 'material', calendarId: null, capacityPct: null, rate: 100, unit: 'ud', availability: [] },
      ],
      tasks: [
        {
          ...emptyMinuteTask('a', 'Dividida', 120),
          assignments: [{ resourceId: 'dev', amount: 100 }, { resourceId: 'mat', amount: 2 }],
          cuts: [{ id: 'c1', after: 60, gap: { basis: 'elapsed', minutes: 60 } }],
        },
        {
          ...emptyMinuteTask('b', 'Hueco', 60),
          constraint: { kind: 'SNET', at: at(9) }, // sits strictly inside a's pause [09:00, 10:00)
          assignments: [{ resourceId: 'dev', amount: 100 }],
        },
      ],
      dependencies: [],
    };
    const sched = scheduleProfessional(p);
    const load = analyzeMinuteLoad(p, sched);
    const devLoad = load.resources.find((r) => r.resourceId === 'dev')!;
    assert.equal(devLoad.excessMinutes, 0);
    assert.equal(devLoad.allocatedMinutes, 180);
    const matLoad = load.resources.find((r) => r.resourceId === 'mat')!;
    assert.equal(matLoad.quantity, 2); // counted ONCE, not 2 × 2 = 4!
  });

  it('recurrencia + división + inversa + deshacer/rehacer + duplicar + degradación automática', () => {
    const base = newProfessionalPlan('UTC', at(8));
    base.engine = 'working-minutes/v2';
    base.backward = { finishBy: at(8) + 10 * 1440, useStart: false };
    const template: SeriesTemplate = { title: 'Sesión', duration: 120, owner: '', assignments: [], basis: 'working', calendarId: null };
    const rule: RecurrenceRule = {
      start: '2026-01-05T09:00', frequency: 'daily', interval: 1, weekdays: [],
      ordinal: null, day: 5, count: 3, until: null, add: [], exclude: [], fold: 'earlier', policy: 'next',
    };
    const created = previewSeries(base, { scope: 'create', template, rule, reset: false });
    assert.equal(created.errors.length, 0);
    assert.equal(created.plan.engine, 'working-minutes/v3');
    const slot0 = created.series.slots[0]!;
    const nominalBefore = slot0.nominal;

    // Split occurrence -> auto-promotes v3 -> v4, keeps task ID & nominal, marks exception!
    const splitRes = splitTaskCommand(created.plan, slot0.id, {
      after: 60,
      gap: { basis: 'resumeNotBefore', at: at(13) },
      reason: 'Pausa comida',
    });
    assert.equal(splitRes.ok, true);
    assert.equal(splitRes.plan.engine, 'working-minutes/v4');
    const splitTask = splitRes.plan.tasks.find((t) => t.id === slot0.id)!;
    assert.equal(isSeriesException(splitTask, splitRes.plan.series![0]!, splitRes.plan.series![0]!.slots[0]!), true);
    assert.equal(splitRes.plan.series![0]!.slots[0]!.nominal, nominalBefore);

    // Editing series to shrink duration past cut MUST fail cleanly
    assert.throws(() => previewSeries(splitRes.plan, {
      scope: 'single', seriesId: created.series.id, slotId: slot0.id, title: 'Corta', duration: 40, at: slot0.instant,
    }), /pausa/);

    // Duplicate clones relative cuts with fresh cut IDs and warns about resumeNotBefore
    const dup = duplicateTasksCommand(splitRes.plan, [slot0.id]);
    assert.equal(dup.ok, true);
    const cloned = dup.plan.tasks.find((t) => !splitRes.plan.tasks.some((o) => o.id === t.id))!;
    assert.ok(cloned.cuts?.length === 1);
    assert.notEqual(cloned.cuts![0]!.id, splitTask.cuts![0]!.id);
    assert.ok(dup.warnings.some((w) => w.includes('reanudación')));

    // Undo/redo patch restores exact prior engine (v3 -> v4 -> v3)
    const patch = createPlanPatch(created.plan, splitRes.plan, 'Dividir ocurrencia');
    assert.deepEqual(applyPlanPatch(splitRes.plan, patch, 'undo'), created.plan);
    assert.deepEqual(applyPlanPatch(created.plan, patch, 'redo'), splitRes.plan);

    // Delete cloned + join original cleanly demotes v4 back to v3
    const delClone = deleteTasksCommand(dup.plan, [cloned.id]);
    assert.equal(delClone.ok, true);
    assert.equal(delClone.plan.engine, 'working-minutes/v4');
    const joined = joinAllCutsCommand(delClone.plan, slot0.id);
    assert.equal(joined.ok, true);
    assert.equal(joined.plan.engine, 'working-minutes/v3');
  });

  it('límites de validación, deepFreeze trustedPlan, cache, MSPDI warning, CSV/XLSX/reportes sin duplicar filas', () => {
    const p = newProfessionalPlan('UTC', at(8));
    p.tasks = [emptyMinuteTask('t1', 'Tarea', 200)];
    // v1 MUST reject cuts
    const badV1 = { ...structuredClone(p), tasks: [{ ...p.tasks[0]!, cuts: [{ id: 'c1', after: 50, gap: { basis: 'elapsed' as const, minutes: 30 } }] }] };
    assert.ok('error' in validateProfessionalPlan(badV1));
    // v4 without cuts rejected
    assert.ok('error' in validateProfessionalPlan({ ...p, engine: 'working-minutes/v4' }));
    // MAX_CUTS_PER_TASK exceeded
    const manyCuts = Array.from({ length: MAX_CUTS_PER_TASK + 1 }, (_, i) => ({
      id: `c${i}`, after: i + 1, gap: { basis: 'elapsed' as const, minutes: 1 },
    }));
    assert.ok('error' in validateProfessionalPlan({ ...p, engine: 'working-minutes/v4', tasks: [{ ...p.tasks[0]!, cuts: manyCuts }] }));
    assert.ok(HORIZON_MINUTES > 0);

    // Deep-freeze on registerTrustedPlan (via splitTaskCommand)
    const cmd = splitTaskCommand(p, 't1', { after: 60, gap: { basis: 'working', minutes: 60 }, reason: 'Espera' });
    assert.equal(cmd.ok, true);
    assert.throws(() => {
      (cmd.plan.tasks[0]!.cuts![0]!.gap as { minutes: number }).minutes = 999;
    }, TypeError);
    // Single-use WeakSet consumption
    const proj = createMinuteProject('Split Export', '2026-01-05T08:00', 'UTC');
    proj.professionalPlan = cmd.plan;
    assert.equal(validateProjectPayload(proj, { trustedPlan: cmd.plan }).ok, true);
    assert.equal(validateProjectPayload(proj, { trustedPlan: cmd.plan }).ok, true); // second call safely re-validates

    // Cache invalidation flags cuts & engine
    const delta = classifyPlanDelta(p, cmd.plan);
    assert.equal(delta.temporal, true);
    assert.equal(delta.resources, true);

    // previewSplitConsequences returns breakdown without mutating original
    // (08:00-09:00 active, 09:00-10:00 working pause, 10:00-12:00 + 13:00-13:20 active across lunch = 3 segments)
    const prev = previewSplitConsequences(p, scheduleProfessional(p), 't1', cmd);
    assert.equal(prev.ok, true);
    assert.equal(prev.afterSummary?.segmentCount, 3);
    assert.equal(p.engine, 'working-minutes/v1');

    // Export checks: MSPDI explicit unrepresentable warning, CSV/XLSX/report only show split cols when hasCuts
    const mspdiRes = exportMspdiXml(proj);
    assert.ok(mspdiRes.compatibility.warnings.some((w) => w.includes('dividida')));
    assert.ok(mspdiRes.compatibility.items.some((i) => i.status === 'unrepresentable' && i.field.includes('Divisiones')));

    const baseProj = createMinuteProject('No Split', '2026-01-05T08:00', 'UTC');
    baseProj.professionalPlan = p;
    const csvBase = exportProfessionalCsv(baseProj, { dataset: 'tasks' });
    const csvSplit = exportProfessionalCsv(proj, { dataset: 'tasks' });
    assert.equal(csvBase.content.includes('Cortes'), false);
    assert.equal(csvSplit.content.includes('Cortes'), true);
    assert.equal(csvSplit.rowCount, 1); // ZERO row duplication!

    const xlsxBytes = exportProfessionalXlsx(proj, { sheets: ['Tareas'] });
    const zip = unzipSync(xlsxBytes);
    const sheetXml = strFromU8(zip['xl/worksheets/sheet1.xml']!);
    assert.ok(sheetXml.includes('Cortes') && sheetXml.includes('TramosActivos') && sheetXml.includes('PausasExplicitasMin'));

    const reportBase = buildProfessionalReport(baseProj, { kind: 'schedule' });
    const reportSplit = buildProfessionalReport(proj, { kind: 'schedule' });
    assert.equal(reportBase.columns.some((c) => c.label.includes('pausas')), false);
    assert.equal(reportSplit.columns.some((c) => c.label.includes('pausas')), true);

    // Update & remove single cut preserve validity
    const edited = updateTaskCutCommand(cmd.plan, 't1', cmd.plan.tasks[0]!.cuts![0]!.id, {
      after: 100, gap: { basis: 'elapsed', minutes: 90 }, reason: 'Ajustada',
    });
    assert.equal(edited.ok, true);
    assert.equal(edited.plan.tasks[0]!.cuts![0]!.after, 100);
    const removed = removeTaskCutCommand(edited.plan, 't1', edited.plan.tasks[0]!.cuts![0]!.id);
    assert.equal(removed.ok, true);
    assert.equal(removed.plan.engine, 'working-minutes/v1');
  });

  it('regresiones permanentes CHR-204-V (1e equal savedAt, 1f remote ACK vs local write, 1h restart, 1i db.onclose)', async () => {
    const makeStorage = () => {
      const map = new Map<string, string>();
      return {
        get length() { return map.size; },
        clear() { map.clear(); },
        getItem(k: string) { return map.get(k) ?? null; },
        key(i: number) { return [...map.keys()][i] ?? null; },
        removeItem(k: string) { map.delete(k); },
        setItem(k: string, v: string) { map.set(k, v); },
      };
    };
    const mkProj = (id: string, name: string, rev: number, lineage = 'lin-1') => ({
      ...createMinuteProject(name, '2026-01-05T08:00', 'UTC'),
      id,
      revision: rev,
      lineage,
    });

    // 1e: Migration with equal savedAt and different token preserves both without silent loss
    {
      const ls = makeStorage();
      const p = mkProj('eq-1', 'Legacy', 4);
      const key = `chronos-draft-v2:tab:${p.id}`;
      ls.setItem(key, JSON.stringify({ storageKey: key, token: 'tok-legacy', savedAt: '2026-12-01T10:00:00.000Z', project: p }));
      const inner = new MemoryDraftBackend();
      await inner.putDraft({
        storageKey: key, token: 'tok-idb', savedAt: '2026-12-01T10:00:00.000Z',
        project: { ...p, name: 'IDB-newer' }, writer: 'tab', projectId: p.id, revision: 4, lineage: 'lin-1',
      });
      const j = new AsyncDraftJournal(inner, ls, LOCAL_STORAGE_FALLBACK_MAX_CHARS, 't-eq');
      const rep = await j.migrateLegacy();
      assert.ok(rep.keptLegacyDraftKeys.includes(key));
      assert.ok(ls.getItem(key) !== null);
      assert.equal((await inner.getDraft(key))?.token, 'tok-idb');
    }

    // 1f: Remote ACK clear() before slow local write completes leaves zero stale draft
    {
      let releaseWrite!: () => void;
      let markEntered!: () => void;
      const gate = new Promise<void>((r) => { releaseWrite = r; });
      const entered = new Promise<void>((r) => { markEntered = r; });
      const inner = new MemoryDraftBackend();
      const j = new AsyncDraftJournal({
        putDraft: async (rec) => { markEntered(); await gate; await inner.putDraft(rec); },
        getDraft: (k) => inner.getDraft(k),
        deleteDraft: (k) => inner.deleteDraft(k),
        listDrafts: () => inner.listDrafts(),
        putOfflineCache: (x) => inner.putOfflineCache(x),
        getOfflineCache: () => inner.getOfflineCache(),
      }, makeStorage(), LOCAL_STORAGE_FALLBACK_MAX_CHARS, 't-fast');
      const s1 = j.stage(mkProj('fast-1', 'Fast', 1));
      await entered;
      const clearP = j.clear(s1.entry);
      releaseWrite();
      const [out1, cleared] = await Promise.all([s1.persisted, clearP]);
      assert.equal(out1.ok, true);
      assert.equal(cleared, true);
      assert.equal(await j.read(s1.entry.storageKey), null);
    }

    // 1h: Restart recovery preserves v4 splits & lineage across sessions
    {
      const shared = new MemoryDraftBackend();
      const s1Proj = mkProj('rst-1', 'Split Restart', 7, 'lin-7');
      const splitCmd = splitTaskCommand(
        { ...s1Proj.professionalPlan!, tasks: [emptyMinuteTask('t1', 'T1', 120)] },
        't1',
        { after: 60, gap: { basis: 'elapsed', minutes: 30 } },
      );
      assert.equal(splitCmd.ok, true);
      s1Proj.professionalPlan = splitCmd.plan;
      const session1 = new AsyncDraftJournal(shared, makeStorage(), LOCAL_STORAGE_FALLBACK_MAX_CHARS, 's1');
      await session1.stage(s1Proj).persisted;
      const session2 = new AsyncDraftJournal(shared, makeStorage(), LOCAL_STORAGE_FALLBACK_MAX_CHARS, 's2');
      const rec = await session2.list();
      assert.equal(rec.length, 1);
      assert.equal(rec[0]!.project.professionalPlan?.engine, 'working-minutes/v4');
      assert.equal(rec[0]!.project.lineage, 'lin-7');
    }

    // 1i: IndexedDbDraftBackend handles db.onclose
    const asyncSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'app', 'services', 'async-drafts.ts'), 'utf8');
    assert.ok(asyncSrc.includes('onclose'), 'IndexedDbDraftBackend must register db.onclose handler');
  });
});
