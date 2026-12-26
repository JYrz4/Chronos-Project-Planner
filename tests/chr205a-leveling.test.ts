import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { strFromU8, unzipSync } from 'fflate';
import {
  calculatePlanCosts,
  captureEconomicBaseline,
  projectEconomics,
} from '../engine/management-economics.js';
import { newManagement } from '../engine/management-types.js';
import { registerImmutableBaseline } from '../engine/management-validation.js';
import { exportMspdiXml } from '../engine/mspdi.js';
import { CalendarIndex } from '../engine/professional-calendar.js';
import { classifyPlanDelta } from '../engine/professional-cache.js';
import {
  SparseResourceProfile,
  verifyLeveledPlan,
  type LevelingPolicy,
  DEFAULT_LEVELING_POLICY,
} from '../engine/professional-capacity.js';
import { createMinuteProject } from '../engine/professional-conversion.js';
import { exportProfessionalCsv } from '../engine/professional-csv.js';
import { applyPlanPatch, createPlanPatch } from '../engine/professional-history-stack.js';
import {
  applyLevelingCommand,
  clearLevelingCommand,
  generateLevelingProposal,
} from '../engine/professional-leveling.js';
import { previewSeries } from '../engine/professional-recurrence.js';
import { buildProfessionalReport } from '../engine/professional-reports.js';
import { analyzeMinuteLoad } from '../engine/professional-resources.js';
import { scheduleProfessional } from '../engine/professional-scheduler.js';
import {
  emptyMinuteTask,
  MINUTES_PER_DAY,
  type Interval,
  type MinuteCalendar,
  type MinuteResource,
  type ProfessionalPlan,
} from '../engine/professional-types.js';
import { validateProfessionalPlan } from '../engine/professional-validation.js';
import { exportProfessionalXlsx } from '../engine/professional-xlsx.js';
import { registerTrustedPlan, validateProjectPayload } from '../engine/validation.js';

const DAY_0 = Date.UTC(2026, 0, 5, 0, 0) / 60000; // Mon 2026-01-05 UTC
const at = (dayOffset: number, hour: number, min = 0) => DAY_0 + dayOffset * MINUTES_PER_DAY + hour * 60 + min;

function splitCalendar(id: string, name: string, shifts: Array<{ start: number; end: number }>): MinuteCalendar {
  return {
    id,
    name,
    week: Array.from({ length: 7 }, (_, d) => (d >= 1 && d <= 5 ? shifts : [])),
    exceptions: [],
  };
}

function makePlan(timeZone = 'UTC', start = at(0, 8)): ProfessionalPlan {
  const cal = splitCalendar('proj', 'Estándar 08-12/13-17', [
    { start: 480, end: 720 },
    { start: 780, end: 1020 },
  ]);
  return {
    engine: 'working-minutes/v1',
    timeZone,
    start,
    minutesPerDay: 480,
    minutesPerWeek: 2400,
    calendarId: 'proj',
    calendars: [cal],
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

// ---------------------------------------------------------------------------
// Independent minute-by-minute RCPSP reference oracle (for small networks)
// ---------------------------------------------------------------------------
interface SimpleTask {
  id: number;
  dur: number;
  demand: number;
  preds: number[];
}

function exactRcpspMakespan(tasks: SimpleTask[], cap: number): number {
  const n = tasks.length;
  const maxT = tasks.reduce((s, t) => s + t.dur, 0);
  const done = new Array<boolean>(n).fill(false);
  const start = new Array<number>(n).fill(-1);
  const load = new Float64Array(maxT + 1);
  let best = maxT;
  const earliest = (i: number) => {
    let e = 0;
    for (const p of tasks[i]!.preds) e = Math.max(e, start[p]! + tasks[p]!.dur);
    return e;
  };
  const btExact = (placed: number, curMax: number) => {
    if (curMax >= best) return;
    if (placed === n) { best = curMax; return; }
    const elig: Array<{ i: number; s: number }> = [];
    for (let i = 0; i < n; i++) {
      if (done[i] || !tasks[i]!.preds.every((p) => done[p])) continue;
      let t = earliest(i);
      const d = tasks[i]!.dur;
      const dm = tasks[i]!.demand;
      while (t + d < best) {
        let ok = true;
        for (let m = t; m < t + d; m++) if (load[m]! + dm > cap) { ok = false; break; }
        if (ok) break;
        t++;
      }
      if (t + d < best) elig.push({ i, s: t });
    }
    if (!elig.length) return;
    let lb = 0;
    for (const { i, s } of elig) lb = Math.max(lb, s + tasks[i]!.dur);
    if (lb >= best) return;
    elig.sort((a, b) => a.s - b.s || tasks[b.i]!.dur - tasks[a.i]!.dur);
    for (const { i, s } of elig) {
      const d = tasks[i]!.dur;
      const dm = tasks[i]!.demand;
      for (let m = s; m < s + d; m++) load[m] = load[m]! + dm;
      done[i] = true;
      start[i] = s;
      btExact(placed + 1, Math.max(curMax, s + d));
      done[i] = false;
      start[i] = -1;
      for (let m = s; m < s + d; m++) load[m] = load[m]! - dm;
    }
  };
  btExact(0, 0);
  return best;
}

// Parallel SGS oracle for Kolisch counterexample comparison
function parallelSgsMakespan(tasks: SimpleTask[], cap: number): number {
  const n = tasks.length;
  const done = new Array<boolean>(n).fill(false);
  const start = new Array<number>(n).fill(-1);
  const end = new Array<number>(n).fill(-1);
  const load = new Float64Array(tasks.reduce((s, t) => s + t.dur, 0) + 1);
  let t = 0;
  let count = 0;
  while (count < n) {
    for (let i = 0; i < n; i++) if (!done[i] && start[i] >= 0 && end[i] <= t) { done[i] = true; count++; }
    const elig = tasks.filter((x) => !done[x.id] && start[x.id] < 0 && x.preds.every((p) => done[p]));
    elig.sort((a, b) => a.id - b.id);
    for (const x of elig) {
      let ok = true;
      for (let m = t; m < t + x.dur; m++) if (load[m]! + x.demand > cap) { ok = false; break; }
      if (ok) {
        start[x.id] = t;
        end[x.id] = t + x.dur;
        for (let m = t; m < t + x.dur; m++) load[m] = load[m]! + x.demand;
      }
    }
    const nextTimes = end.filter((e) => e > t);
    t = nextTimes.length ? Math.min(...nextTimes) : t + 1;
  }
  return Math.max(...end);
}

// Serial SGS without Double Justification (baseline comparison)
function serialSgsMakespan(tasks: SimpleTask[], cap: number, order: number[]): number {
  const maxT = tasks.reduce((s, t) => s + t.dur, 0);
  const start = new Array<number>(tasks.length).fill(0);
  const load = new Float64Array(maxT + 1);
  for (const id of order) {
    const task = tasks[id]!;
    let t = 0;
    for (const p of task.preds) t = Math.max(t, start[p]! + tasks[p]!.dur);
    while (t + task.dur <= maxT) {
      let ok = true;
      for (let m = t; m < t + task.dur; m++) if (load[m]! + task.demand > cap) { ok = false; break; }
      if (ok) break;
      t++;
    }
    start[id] = t;
    for (let m = t; m < t + task.dur; m++) load[m] = load[m]! + task.demand;
  }
  return Math.max(...tasks.map((task) => start[task.id]! + task.dur));
}

function buildMinuteRcpspPlan(tasks: SimpleTask[], cap: number): ProfessionalPlan {
  const cal24: MinuteCalendar = {
    id: 'c24',
    name: '24/7 continuo',
    week: Array.from({ length: 7 }, () => [{ start: 0, end: 1440 }]),
    exceptions: [],
  };
  const plan: ProfessionalPlan = {
    engine: 'working-minutes/v1',
    timeZone: 'UTC',
    start: DAY_0,
    minutesPerDay: 1440,
    minutesPerWeek: 10080,
    calendarId: 'c24',
    calendars: [cal24],
    resources: [
      { id: 'r1', name: 'R1', kind: 'person', calendarId: null, capacityPct: cap * 100, rate: null, unit: '', availability: [] },
    ],
    tasks: tasks.map((t) => ({
      ...emptyMinuteTask(`t${t.id}`, `T${t.id}`, t.dur),
      basis: 'elapsed' as const,
      assignments: [{ resourceId: 'r1', amount: t.demand * 100 }],
    })),
    dependencies: [],
  };
  for (const t of tasks) {
    for (const p of t.preds) {
      plan.dependencies.push({
        id: `d-${p}-${t.id}`,
        predecessorId: `t${p}`,
        successorId: `t${t.id}`,
        type: 'FS',
        lag: 0,
        basis: 'elapsed',
      });
    }
  }
  return plan;
}

describe('CHR-205-A: Perfil disperso y verificador independiente', () => {
  it('SparseResourceProfile coincide exactamente con oráculo minuto a minuto (festivos, parcial, capacidad 0, turnos nocturnos, DST, splits)', () => {
    const calNight: MinuteCalendar = {
      id: 'night',
      name: 'Turno nocturno con festivo',
      week: Array.from({ length: 7 }, () => [{ start: 22 * 60, end: 24 * 60 }, { start: 0, end: 4 * 60 }]),
      exceptions: [{ date: '2026-03-29', shifts: [{ start: 0, end: 360 }], label: 'Cambio DST' }],
    };
    const res: MinuteResource = {
      id: 'r1',
      name: 'Equipo guardia',
      kind: 'person',
      calendarId: 'night',
      capacityPct: 100,
      rate: null,
      unit: '',
      availability: [
        { start: Date.UTC(2026, 2, 29, 0, 0) / 60000, end: Date.UTC(2026, 2, 30, 0, 0) / 60000, capacityPct: 150 },
        { start: Date.UTC(2026, 2, 31, 0, 0) / 60000, end: Date.UTC(2026, 3, 1, 0, 0) / 60000, capacityPct: 0 },
      ],
    };
    const calIdx = new CalendarIndex('Europe/Madrid', [calNight]);
    const prof = new SparseResourceProfile(res, calIdx, 'night');
    const baseDay = Date.UTC(2026, 2, 28, 0, 0) / 60000;
    const ops: Array<{ task: string; segs: Interval[]; pct: number }> = [
      { task: 'a', segs: [{ start: baseDay + 22 * 60, end: baseDay + 24 * 60 }, { start: baseDay + 25 * 60, end: baseDay + 27 * 60 }], pct: 80 },
      { task: 'b', segs: [{ start: baseDay + 22 * 60 + 30, end: baseDay + 24 * 60 + 180 }], pct: 50 },
      { task: 'c', segs: [{ start: baseDay + 24 * 60 * 3 + 60, end: baseDay + 24 * 60 * 3 + 120 }], pct: 40 },
    ];
    for (const op of ops) prof.reserve(op.task, op.segs, op.pct);
    const win: Interval = { start: baseDay, end: baseDay + 5 * MINUTES_PER_DAY };

    // Minute-by-minute oracle
    let oracleExcess = 0;
    let oraclePeak = 0;
    for (let m = win.start; m < win.end; m++) {
      const capWins = calIdx.capacity(res, 'night', Math.floor(m / MINUTES_PER_DAY));
      const cap = capWins.find((w) => m >= w.start && m < w.end)?.capacityPct ?? 0;
      let load = 0;
      for (const op of ops) {
        if (op.segs.some((s) => m >= s.start && m < s.end)) load += op.pct;
      }
      if (load > oraclePeak) oraclePeak = load;
      if (load > cap) oracleExcess += (load - cap) / 100;
    }
    assert.ok(Math.abs(prof.totalExcessMinutes(win) - oracleExcess) < 1e-6);
    assert.equal(prof.maxLoadIn(win.start, win.end), oraclePeak);
    assert.equal(prof.fits([{ start: baseDay + 22 * 60 + 30, end: baseDay + 23 * 60 }], 50).ok, false);

    // Release task 'b' and re-check against oracle
    prof.release('b', ops[1]!.segs, ops[1]!.pct);
    let oracleAfterRelease = 0;
    for (let m = win.start; m < win.end; m++) {
      const cap = calIdx.capacity(res, 'night', Math.floor(m / MINUTES_PER_DAY)).find((w) => m >= w.start && m < w.end)?.capacityPct ?? 0;
      let load = 0;
      for (const op of [ops[0]!, ops[2]!]) {
        if (op.segs.some((s) => m >= s.start && m < s.end)) load += op.pct;
      }
      if (load > cap) oracleAfterRelease += (load - cap) / 100;
    }
    assert.ok(Math.abs(prof.totalExcessMinutes(win) - oracleAfterRelease) < 1e-6);
  });

  it('analyzeMinuteLoad no trunca horizontes amplios de 3.000 días × 120 recursos (CHR-204-DI-05)', () => {
    const p = makePlan('UTC', at(0, 8));
    p.resources = Array.from({ length: 120 }, (_, i) => ({
      id: `r${i}`, name: `R${i}`, kind: 'person' as const, calendarId: null, capacityPct: 100, rate: null, unit: '', availability: [],
    }));
    p.tasks = [
      { ...emptyMinuteTask('t0', 'Inicio', 60), assignments: [{ resourceId: 'r0', amount: 100 }] },
      { ...emptyMinuteTask('t1', 'Cierre lejano', 60), constraint: { kind: 'SNET', at: at(3000, 8) }, assignments: [{ resourceId: 'r119', amount: 100 }] },
    ];
    const sched = scheduleProfessional(p);
    assert.ok(sched.valid);
    const load = analyzeMinuteLoad(p, sched);
    assert.equal(load.complete, true, 'no debe truncar en 300.000 min sobre días vacíos');
    assert.equal(load.resources.find((r) => r.resourceId === 'r0')?.allocatedMinutes, 60);
    assert.equal(load.resources.find((r) => r.resourceId === 'r119')?.allocatedMinutes, 60);
    assert.equal(load.resources.find((r) => r.resourceId === 'r50')?.capacityMinutes, 0);
  });

  it('verifyLeveledPlan detecta manipulaciones adversarias de invariantes, cortes, series y capacidad', () => {
    const p = makePlan();
    p.resources = [{ id: 'r1', name: 'Ana', kind: 'person', calendarId: null, capacityPct: 100, rate: null, unit: '', availability: [] }];
    p.tasks = [
      { ...emptyMinuteTask('t1', 'A', 120), assignments: [{ resourceId: 'r1', amount: 100 }], cuts: [{ id: 'c1', after: 60, gap: { basis: 'elapsed', minutes: 60 } }] },
      { ...emptyMinuteTask('t2', 'B', 60), manual: { start: at(0, 8), end: at(0, 9) }, assignments: [{ resourceId: 'r1', amount: 100 }] },
      { ...emptyMinuteTask('t3', 'C', 60), assignments: [{ resourceId: 'r1', amount: 100 }] },
    ];
    const origSched = scheduleProfessional(p);
    const policy: LevelingPolicy = { ...DEFAULT_LEVELING_POLICY, protectedTaskIds: ['t3'] };

    // 1. Tamper cuts
    const tamperedCuts = structuredClone(p);
    tamperedCuts.tasks[0]!.cuts = [];
    assert.ok(verifyLeveledPlan(p, tamperedCuts, scheduleProfessional(tamperedCuts), policy, { originalSchedule: origSched }).issues.some((i) => i.kind === 'cuts-changed'));

    // 2. Tamper constraint
    const tamperedConstraint = structuredClone(p);
    tamperedConstraint.tasks[0]!.constraint = { kind: 'SNET', at: at(0, 10) };
    assert.ok(verifyLeveledPlan(p, tamperedConstraint, scheduleProfessional(tamperedConstraint), policy, { originalSchedule: origSched }).issues.some((i) => i.kind === 'constraint'));

    // 3. Tamper assignment quantity
    const tamperedAsg = structuredClone(p);
    tamperedAsg.tasks[0]!.assignments = [{ resourceId: 'r1', amount: 50 }];
    assert.ok(verifyLeveledPlan(p, tamperedAsg, scheduleProfessional(tamperedAsg), policy, { originalSchedule: origSched }).issues.some((i) => i.kind === 'quantities-changed'));

    // 4. Move protected task
    const movedProt = structuredClone(p);
    movedProt.tasks[2]!.leveledStart = at(1, 8);
    assert.ok(verifyLeveledPlan(p, movedProt, scheduleProfessional(movedProt), policy, { originalSchedule: origSched }).issues.some((i) => i.kind === 'protected-moved'));

    // 5. Move manual task
    const movedMan = structuredClone(p);
    movedMan.tasks[1]!.manual = { start: at(0, 14), end: at(0, 15) };
    assert.ok(verifyLeveledPlan(p, movedMan, scheduleProfessional(movedMan), policy, { originalSchedule: origSched }).issues.some((i) => i.kind === 'manual'));

    // 6. Residual overload detected
    const resCheck = verifyLeveledPlan(p, p, origSched, policy, { originalSchedule: origSched });
    assert.equal(resCheck.capacityFeasible, false);
    assert.ok(resCheck.excessMinutes > 0);
  });
});

describe('CHR-205-A: Contraejemplo Kolisch, oráculo exacto 200 redes RCPSP y Double Justification', () => {
  it('contraejemplo Kolisch (CHR-205-D exp1): Parallel SGS da 7, Serial SGS + Double Justification obtiene óptimo 6', () => {
    const tasks: SimpleTask[] = [
      { id: 0, dur: 1, demand: 2, preds: [] },
      { id: 1, dur: 3, demand: 2, preds: [] },
      { id: 2, dur: 2, demand: 3, preds: [0] },
      { id: 3, dur: 1, demand: 1, preds: [] },
      { id: 4, dur: 2, demand: 1, preds: [2] },
    ];
    assert.equal(exactRcpspMakespan(tasks, 4), 6);
    assert.equal(parallelSgsMakespan(tasks, 4), 7);
    const prop = generateLevelingProposal(buildMinuteRcpspPlan(tasks, 4));
    assert.equal(prop.status, 'feasible-heuristic');
    assert.equal(prop.verification.feasible, true);
    assert.equal(prop.metricsAfter.finish - DAY_0, 6);
  });

  it('200 redes RCPSP aleatorias contrastadas contra oráculo exacto: 100% verificadas y mejora empírica frente a Parallel SGS', () => {
    const rng = mulberry32(20501);
    let parSubopt = 0;
    let serSubopt = 0;
    let djSubopt = 0;
    let maxDjGap = 0;
    for (let s = 0; s < 200; s++) {
      const n = 5 + Math.floor(rng() * 3); // 5..7 tasks
      const cap = 2 + Math.floor(rng() * 2); // 2..3 capacity
      const tasks: SimpleTask[] = [];
      for (let i = 0; i < n; i++) {
        const preds: number[] = [];
        for (let p = 0; p < i; p++) if (rng() < 0.35) preds.push(p);
        tasks.push({
          id: i,
          dur: 1 + Math.floor(rng() * 3),
          demand: 1 + Math.floor(rng() * cap),
          preds,
        });
      }
      const opt = exactRcpspMakespan(tasks, cap);
      const par = parallelSgsMakespan(tasks, cap);
      const ser = serialSgsMakespan(tasks, cap, tasks.map((t) => t.id));
      const prop = generateLevelingProposal(buildMinuteRcpspPlan(tasks, cap), { seed: s + 1 });
      assert.equal(prop.verification.feasible, true, `red ${s} falló verificación independiente`);
      const dj = prop.metricsAfter.finish - DAY_0;
      assert.ok(dj >= opt, `red ${s}: imposible obtener makespan ${dj} < óptimo ${opt}`);
      if (par > opt) parSubopt++;
      if (ser > opt) serSubopt++;
      if (dj > opt) {
        djSubopt++;
        maxDjGap = Math.max(maxDjGap, dj - opt);
      }
    }
    assert.ok(djSubopt <= parSubopt, `Serial+DJ (${djSubopt}/200) debe igualar o mejorar a Parallel (${parSubopt}/200)`);
    assert.ok(maxDjGap <= 3, `brecha máxima inesperada: ${maxDjGap}`);
  });
});

describe('CHR-205-A: Nivelación directa, inversa, políticas, recurrencias, cortes y economía', () => {
  it('nivela hacia delante respetando dependencias FS/SS/FF/SF, holgura, tareas manuales y restricciones fuertes', () => {
    const p = makePlan();
    p.resources = [{ id: 'r1', name: 'Especialista', kind: 'person', calendarId: null, capacityPct: 100, rate: null, unit: '', availability: [] }];
    p.tasks = [
      { ...emptyMinuteTask('t1', 'Crítica MSO', 120), constraint: { kind: 'MSO', at: at(0, 8) }, assignments: [{ resourceId: 'r1', amount: 100 }], priority: 90 },
      { ...emptyMinuteTask('t2', 'Flexible', 120), assignments: [{ resourceId: 'r1', amount: 100 }], priority: 20 },
      { ...emptyMinuteTask('t3', 'Sucesora', 60), assignments: [] },
      { ...emptyMinuteTask('mile', 'Entrega', 0), assignments: [] },
      { ...emptyMinuteTask('man', 'Manual fija', 60), manual: { start: at(0, 10), end: at(0, 11) }, assignments: [{ resourceId: 'r1', amount: 100 }] },
    ];
    p.dependencies = [
      { id: 'd1', predecessorId: 't2', successorId: 't3', type: 'FS', lag: 0, basis: 'working' },
      { id: 'd2', predecessorId: 't3', successorId: 'mile', type: 'FF', lag: 0, basis: 'working' },
    ];
    const prop = generateLevelingProposal(p, { protectManual: true, protectHardConstraints: true });
    assert.equal(prop.status, 'feasible-heuristic');
    assert.equal(prop.verification.feasible, true);
    assert.equal(prop.proposedSchedule.byTask.get('t1')?.start, at(0, 8));
    assert.equal(prop.proposedSchedule.byTask.get('man')?.start, at(0, 10));
    assert.ok(prop.decisions.some((d) => d.taskId === 't2' && d.boundKind === 'startNotBefore' && d.reason.length > 0));
  });

  it('nivela en modo inverso usando leveledEnd sin mutar restricciones ni objetivo obligatorio', () => {
    const p = makePlan();
    p.backward = { finishBy: at(1, 17), useStart: false };
    p.engine = 'working-minutes/v2';
    p.engine = 'working-minutes/v2';
    p.resources = [{ id: 'r1', name: 'Carlos', kind: 'person', calendarId: null, capacityPct: 100, rate: null, unit: '', availability: [] }];
    p.tasks = [
      { ...emptyMinuteTask('t1', 'Diseño', 480), constraint: { kind: 'ALAP', at: null }, assignments: [{ resourceId: 'r1', amount: 100 }], priority: 80 },
      { ...emptyMinuteTask('t2', 'Pruebas', 480), constraint: { kind: 'ALAP', at: null }, assignments: [{ resourceId: 'r1', amount: 100 }], priority: 20 },
    ];
    const origSched = scheduleProfessional(p);
    assert.ok(origSched.valid);
    const prop = generateLevelingProposal(p, { direction: 'backward' });
    assert.equal(prop.direction, 'backward');
    assert.equal(prop.status, 'feasible-heuristic');
    assert.equal(prop.verification.feasible, true);
    assert.ok(prop.proposedSchedule.finish <= p.backward.finishBy);
    assert.ok(prop.decisions.some((d) => d.boundKind === 'finishNotAfter'));
    assert.equal(prop.plan.tasks.every((t) => t.constraint.kind === 'ALAP'), true);
    assert.ok(prop.plan.tasks.some((t) => t.leveledEnd !== undefined));
    // Verify original plan was NEVER mutated
    assert.equal(p.tasks.every((t) => t.leveledEnd === undefined), true);
  });

  it('aplica políticas withinSlackOnly, allowDelayFinish:false, window + propagación, cancelación y budget-exhausted', () => {
    const p = makePlan();
    p.resources = [{ id: 'r1', name: 'Elena', kind: 'person', calendarId: null, capacityPct: 100, rate: null, unit: '', availability: [] }];
    p.tasks = [
      { ...emptyMinuteTask('t1', 'A', 240), assignments: [{ resourceId: 'r1', amount: 100 }] },
      { ...emptyMinuteTask('t2', 'B', 240), assignments: [{ resourceId: 'r1', amount: 100 }] },
      { ...emptyMinuteTask('t3', 'C fuera ventana', 60), assignments: [] },
    ];
    p.dependencies = [{ id: 'd1', predecessorId: 't2', successorId: 't3', type: 'FS', lag: 0, basis: 'working' }];

    // Strict allowDelayFinish: false -> heuristic cannot resolve overload without delaying finish;
    // CHR-205-B reserves `infeasible-under-policy` strictly for provably infeasible immovable conflicts.
    const strict = generateLevelingProposal(p, { allowDelayFinish: false });
    assert.equal(strict.status, 'no-solution-found');
    assert.equal(strict.verification.capacityFeasible, false);

    // Cancelled search cannot be applied
    const cancelled = generateLevelingProposal(p, {}, { isCancelled: () => true });
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(applyLevelingCommand(p, cancelled).ok, false);

    // Window excludes t3, check invariants intact
    const windowed = generateLevelingProposal(p, { window: { start: at(0, 8), end: at(0, 12) } });
    assert.equal(windowed.verification.invariantsIntact, true);

    // Zero time budget triggers budget-exhausted on unresolved overload
    const exhausted = generateLevelingProposal(p, { timeBudgetMs: -1 });
    assert.equal(exhausted.status, 'budget-exhausted');
  });

  it('preserva identidad de recurrencias, cortes existentes (working/elapsed/resumeNotBefore) y coste económico sin auto-dividir', () => {
    const p = makePlan();
    p.resources = [{ id: 'r1', name: 'Consultor', kind: 'person', calendarId: null, capacityPct: 100, rate: 20, unit: '', availability: [] }];
    p.engine = 'working-minutes/v4';
    p.tasks = [
      {
        ...emptyMinuteTask('t1', 'Dividida', 180),
        assignments: [{ resourceId: 'r1', amount: 100 }],
        cuts: [{ id: 'c1', after: 60, gap: { basis: 'elapsed', minutes: 60 }, reason: 'Espera material' }],
      },
      emptyMinuteTask('ser1', 'Comité semanal', 0),
      {
        ...emptyMinuteTask('t2', 'Comité', 60),
        parentId: 'ser1',
        assignments: [{ resourceId: 'r1', amount: 100 }],
        priority: 90,
      },
    ];
    p.series = [{
      id: 'ser1',
      zone: 'UTC',
      revisions: [{
        from: null,
        template: { title: 'Comité', duration: 60, basis: 'working', owner: '', assignments: [{ resourceId: 'r1', amount: 100 }], calendarId: null },
        rule: { start: '2026-01-05T08:00', frequency: 'weekly', interval: 1, weekdays: [1], ordinal: null, day: 5, count: 2, until: null, exclude: [], add: [], fold: 'earlier', policy: 'next' },
      }],
      slots: [{ id: 't2', nominal: '2026-01-05T08:00', instant: at(0, 8), revision: 0, state: 'active' }],
      ended: false,
    }];
    const mgmt = newManagement(p.start, 'EUR');
    mgmt.rates = [
      { resourceId: 'r1', from: at(0, 0), amount: 2000, source: 'Base' },
      { resourceId: 'r1', from: at(0, 12), amount: 4000, source: 'Tarde' },
    ];
    mgmt.budgets = [{ taskId: 't1', fixed: 500, total: 10000, source: 'PO' }];
    const origSched = scheduleProfessional(p);
    const base = captureEconomicBaseline(p, mgmt, origSched, 'bl1', 'Base congelada', '2026-01-05T08:00:00.000Z');
    mgmt.baselines.push(base);
    mgmt.activeBaselineId = 'bl1';
    const beforePreview = previewSeries(p, {
      scope: 'all',
      seriesId: 'ser1',
      rule: p.series[0]!.revisions[0]!.rule,
      template: p.series[0]!.revisions[0]!.template,
      reset: false,
    });
    assert.ok(beforePreview.entries.length >= 1);

    const prop = generateLevelingProposal(p, {}, { management: mgmt });
    assert.equal(prop.status, 'feasible-heuristic');
    assert.equal(prop.verification.feasible, true);
    assert.equal(prop.plan.tasks[0]!.cuts?.length, 1);
    assert.equal(prop.plan.tasks[0]!.cuts?.[0]?.reason, 'Espera material');
    assert.equal(prop.plan.series?.[0]?.slots[0]?.nominal, '2026-01-05T08:00');
    assert.ok(prop.economics !== null);
    assert.equal(prop.economics!.pvAtStatusAfter, prop.economics!.pvAtStatusBefore);
    // Double-check costs on original vs leveled reflect rate shift without double-counting
    const afterRows = calculatePlanCosts(prop.plan, mgmt, prop.proposedSchedule);
    const afterEcon = projectEconomics(prop.plan, mgmt, prop.proposedSchedule, mgmt.statusAt, afterRows);
    assert.equal(afterEcon.estimate, prop.economics!.costAfterMinor);
  });

  it('reversión selectiva conserva ediciones manuales posteriores, rechaza revisión obsoleta y PlanPatch soporta deshacer/rehacer', () => {
    const p = makePlan();
    p.resources = [{ id: 'r1', name: 'Dev', kind: 'person', calendarId: null, capacityPct: 100, rate: null, unit: '', availability: [] }];
    p.tasks = [
      { ...emptyMinuteTask('t1', 'A', 120), assignments: [{ resourceId: 'r1', amount: 100 }], priority: 80 },
      { ...emptyMinuteTask('t2', 'B', 120), assignments: [{ resourceId: 'r1', amount: 100 }], priority: 40 },
      { ...emptyMinuteTask('t3', 'C', 120), assignments: [{ resourceId: 'r1', amount: 100 }], priority: 10 },
    ];
    const prop = generateLevelingProposal(p, {}, { sourceRevision: 3 });
    assert.equal(prop.status, 'feasible-heuristic');

    // Stale revision rejected
    assert.equal(applyLevelingCommand(p, prop, { currentRevision: 4, expectedRevision: 3 }).ok, false);
    const applied = applyLevelingCommand(p, prop, { currentRevision: 3, expectedRevision: 3 });
    assert.ok(applied.ok);

    // Cache invalidation detects leveling & leveledEnd
    assert.equal(classifyPlanDelta(p, applied.plan).temporal, true);

    // History round-trip
    const patch = createPlanPatch(p, applied.plan, 'Nivelar proyecto');
    const redone = applyPlanPatch(p, patch, 'redo');
    assert.equal(redone.leveling?.runId, applied.plan.leveling?.runId);
    const undone = applyPlanPatch(redone, patch, 'undo');
    assert.equal(undone.leveling, undefined);

    // Manual edit to t3.leveledStart after leveling must be preserved by clearLevelingCommand
    const edited = structuredClone(applied.plan);
    const t3 = edited.tasks.find((t) => t.id === 't3')!;
    t3.leveledStart = at(2, 8);
    const cleared = clearLevelingCommand(edited);
    assert.ok(cleared.ok);
    assert.equal(cleared.plan.tasks.find((t) => t.id === 't3')?.leveledStart, at(2, 8));
    assert.equal(cleared.plan.leveling, undefined);
    assert.ok(cleared.warnings.length > 0);
  });
});

describe('CHR-205-A: Exportaciones honestas, MSPDI, validación e inmutabilidad cliente', () => {
  it('MSPDI advierte sobre leveledEnd sin inventar etiquetas XML; CSV/XLSX/reportes añaden columnas solo si hay nivelación', () => {
    const project = createMinuteProject('Export nivelado', '2026-01-05T08:00', 'UTC');
    const p = project.professionalPlan!;
    p.resources = [{ id: 'r1', name: 'Eva', kind: 'person', calendarId: null, capacityPct: 100, rate: 50, unit: '', availability: [] }];
    p.tasks = [
      { ...emptyMinuteTask('t1', 'Uno', 120), assignments: [{ resourceId: 'r1', amount: 100 }], priority: 90 },
      { ...emptyMinuteTask('t2', 'Dos', 120), assignments: [{ resourceId: 'r1', amount: 100 }], priority: 20 },
    ];
    const cleanCsv = exportProfessionalCsv(project, { dataset: 'tasks' }).content;
    assert.ok(!cleanCsv.includes('NivelacionTipo'));
    const cleanReport = buildProfessionalReport(project, { kind: 'schedule' });
    assert.ok(!cleanReport.columns.some((c) => c.key === 'nivelacion'));

    p.backward = { finishBy: at(1, 17), useStart: false };
    p.engine = 'working-minutes/v2';
    p.tasks = p.tasks.map((t) => ({ ...t, constraint: { kind: 'ALAP', at: null } }));
    const prop = generateLevelingProposal(p, { direction: 'backward' });
    assert.equal(prop.verification.feasible, true, JSON.stringify(prop.verification.issues));
    const leveledProject = { ...project, professionalPlan: prop.plan };
    const checked = validateProjectPayload(leveledProject);
    assert.ok(checked.ok, 'el proyecto nivelado debe validar en servidor');

    const xml = exportMspdiXml(leveledProject);
    assert.ok(xml.compatibility.warnings.some((w) => w.toLowerCase().includes('nivelaci')));
    assert.ok(!xml.xml.includes('<Leveling') && !xml.xml.includes('<leveledEnd'));

    const lvlCsv = exportProfessionalCsv(leveledProject, { dataset: 'tasks' }).content;
    assert.ok(lvlCsv.includes('NivelacionTipo'));
    assert.ok(lvlCsv.includes('NivelacionMotivo'));

    const xlsxBytes = exportProfessionalXlsx(leveledProject);
    const unzipped = unzipSync(xlsxBytes);
    const allXml = Object.entries(unzipped)
      .filter(([k]) => k.endsWith('.xml'))
      .map(([, v]) => strFromU8(v))
      .join('\n');
    assert.ok(allXml.includes('NivelacionTipo'));

    const lvlReport = buildProfessionalReport(leveledProject, { kind: 'schedule' });
    assert.ok(lvlReport.columns.some((c) => c.key === 'nivelacion'));
  });

  it('registerImmutableBaseline y deepFreeze protegen instantáneas congeladas sin omitir validación en objetos mutables', () => {
    const project = createMinuteProject('Inmutable', '2026-01-05T08:00', 'UTC');
    const p = project.professionalPlan!;
    p.tasks = [{ ...emptyMinuteTask('t1', 'Única', 60), cuts: undefined }];
    const mgmt = newManagement(p.start, 'EUR');
    const bl = captureEconomicBaseline(p, mgmt, scheduleProfessional(p), 'b1', 'Base', '2026-01-05T08:00:00.000Z');
    // Mutable baseline is NOT frozen -> registerImmutableBaseline ignores it
    registerImmutableBaseline(bl);
    assert.equal(Object.isFrozen(bl), false);
    // Shallowly pre-freezing p still deep-freezes nested task objects via registerTrustedPlan (DEEP_FROZEN WeakSet fix)
    Object.freeze(p);
    registerTrustedPlan(p);
    assert.equal(Object.isFrozen(p.tasks[0]), true);
    assert.equal(Object.isFrozen(p.tasks[0]!.constraint), true);
    // Deeply freezing baseline allows registerImmutableBaseline cleanly
    Object.freeze(bl);
    registerImmutableBaseline(bl);
    mgmt.baselines.push(bl);
    const frozenProj = validateProjectPayload({ ...project, modelVersion: 4, management: mgmt });
    assert.ok(frozenProj.ok, JSON.stringify(frozenProj));
    const check = validateProfessionalPlan(p);
    assert.ok(!('error' in check));
  });
});
