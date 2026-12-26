import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { exportMspdiXml } from '../engine/mspdi.js';
import { calculatePlanCosts } from '../engine/management-economics.js';
import { newManagement } from '../engine/management-types.js';
import { registerImmutableBaseline } from '../engine/management-validation.js';
import {
  contourHidesOverload,
  expandAssignmentDemandSegments,
  isFlatContour,
  resolveContourBands,
  summarizeContour,
  validateContour,
} from '../engine/professional-contours.js';
import { SparseResourceProfile, verifyLeveledPlan, DEFAULT_LEVELING_POLICY } from '../engine/professional-capacity.js';
import { CalendarIndex } from '../engine/professional-calendar.js';
import { applyLevelingCommand, clearLevelingCommand, generateLevelingProposal } from '../engine/professional-leveling.js';
import { analyzeMinuteLoad } from '../engine/professional-resources.js';
import { scheduleProfessional } from '../engine/professional-scheduler.js';
import {
  convertCutToUserCommand,
  setAssignmentContourCommand,
  updateTaskCutCommand,
} from '../engine/professional-split-commands.js';
import {
  CONTOUR_KINDS,
  engineForPlan,
  emptyMinuteTask,
  type MinuteCalendar,
  type ProfessionalPlan,
  type ResourceContour,
} from '../engine/professional-types.js';
import { validateProfessionalPlan } from '../engine/professional-validation.js';
import { deepFreezeValue, isDeepFrozen } from '../engine/validation.js';

const START = Date.UTC(2026, 0, 5, 8, 0, 0) / 60_000; // Monday 2026-01-05 08:00 UTC

function at(dayOffset: number, hour: number, minute = 0): number {
  return START + dayOffset * 1440 + (hour - 8) * 60 + minute;
}

const STANDARD_CAL: MinuteCalendar = {
  id: 'cal-std',
  name: 'Estándar',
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

function makePlan(): ProfessionalPlan {
  return {
    engine: 'working-minutes/v1',
    timeZone: 'UTC',
    start: START,
    minutesPerDay: 480,
    minutesPerWeek: 2400,
    calendarId: 'cal-std',
    calendars: [STANDARD_CAL],
    resources: [
      { id: 'r1', name: 'Ana', kind: 'person', calendarId: null, capacityPct: 100, rate: null, unit: '', availability: [] },
    ],
    tasks: [],
    dependencies: [],
  };
}

describe('CHR-205-B · ResourceContour matemático y oráculo minuto a minuto', () => {
  it('valida todos los presets, rechaza materiales y contornos inválidos', () => {
    for (const kind of CONTOUR_KINDS) {
      if (kind === 'custom') {
        assert.equal(validateContour({ kind: 'custom', weights: [0.5, 1.5, 1.5, 0.5] }, false), null);
        assert.ok(validateContour({ kind: 'custom', weights: [] }, false) !== null);
        assert.ok(validateContour({ kind: 'custom', weights: [-1, 2] }, false) !== null);
        assert.ok(validateContour({ kind: 'custom', weights: [0.5, 1.5] }, true) !== null);
      } else {
        assert.equal(validateContour({ kind }, false), null);
        assert.equal(isFlatContour({ kind }), kind === 'flat');
      }
    }
    assert.equal(validateContour({ kind: 'bell' }, true), 'los recursos de material no admiten perfiles variables de dedicación');
  });

  it('expande segmentos exactamente sin consumir dedicación durante pausas (TaskCut)', () => {
    const segs = [
      { start: at(0, 8), end: at(0, 10) }, // 120 min
      { start: at(0, 12), end: at(0, 14) }, // 120 min (pause 10:00..12:00)
    ];
    const contour: ResourceContour = { kind: 'front-loaded', normalized: true };
    const expanded = expandAssignmentDemandSegments(segs, 100, contour, { omitZero: true });

    // Verify NO minute falls inside the pause [10:00, 12:00)
    for (const s of expanded) {
      assert.ok(s.end <= at(0, 10) || s.start >= at(0, 12), `Se coló demanda en la pausa: [${s.start}, ${s.end})`);
    }
    // Verify total work equals 240 * 100 / 100 = 240 person-minutes (normalized)
    const oracleWork = expanded.reduce((acc, s) => acc + ((s.end - s.start) * s.amountPct) / 100, 0);
    assert.ok(Math.abs(oracleWork - 240) < 1e-6, `Trabajo esperado 240, obtenido ${oracleWork}`);

    // Verify peak exceeds nominal 100% -> hides overload on 100% capacity resource
    const sum = summarizeContour(100, 240, contour);
    assert.ok(Math.abs(sum.meanAmountPct - 100) < 1e-6);
    assert.ok(Math.abs(sum.peakAmountPct - 160) < 1e-6);
    assert.equal(contourHidesOverload({ amount: 100, contour }, 240, 100), true);
    assert.equal(contourHidesOverload({ amount: 100, contour }, 240, 160), false);

    // Custom unnormalized contour scales total work
    const rawCustom: ResourceContour = { kind: 'custom', weights: [0.5, 0.5], normalized: false };
    const rawExpanded = expandAssignmentDemandSegments(segs, 100, rawCustom, { omitZero: true });
    const rawWork = rawExpanded.reduce((acc, s) => acc + ((s.end - s.start) * s.amountPct) / 100, 0);
    assert.ok(Math.abs(rawWork - 120) < 1e-6, `Trabajo no normalizado esperado 120, obtenido ${rawWork}`);

    const bands = resolveContourBands(240, contour);
    assert.equal(bands.length, 4);
    assert.ok(bands.every((b) => b.offsetEnd > b.offsetStart));
  });

  it('SparseResourceProfile y analyzeMinuteLoad coinciden exactamente con el oráculo minuto a minuto', () => {
    const p = makePlan();
    p.tasks = [
      {
        ...emptyMinuteTask('t1', 'Diseño con pico inicial', 240),
        assignments: [{ resourceId: 'r1', amount: 100, contour: { kind: 'front-loaded', normalized: true } }],
      },
    ];
    p.engine = engineForPlan(p);
    assert.equal(p.engine, 'working-minutes/v5');
    const validated = validateProfessionalPlan(p);
    assert.ok(!('error' in validated), 'error' in validated ? validated.error : '');

    const sched = scheduleProfessional(p);
    assert.equal(sched.valid, true);
    const load = analyzeMinuteLoad(p, sched);
    assert.equal(load.complete, true);
    const rLoad = load.resources[0]!;
    assert.ok(Math.abs((rLoad.allocatedMinutes ?? 0) - 240) < 1e-6);
    // Front-loaded [1.6, 1.2, 0.8, 0.4] on 240m -> first 120m (160% and 120%) exceed 100% capacity
    // Excess = 60*(0.6) + 60*(0.2) = 36 + 12 = 48 person-minutes
    assert.ok(Math.abs(rLoad.excessMinutes - 48) < 1e-4, `Exceso esperado 48, obtenido ${rLoad.excessMinutes}`);

    // SparseResourceProfile agrees exactly
    const cals = new CalendarIndex(p.timeZone, p.calendars);
    const prof = new SparseResourceProfile(p.resources[0]!, cals, p.calendarId);
    const timing = sched.byTask.get('t1')!;
    prof.reserve('t1', timing.segments, 100, p.tasks[0]!.assignments[0]!.contour);
    assert.ok(Math.abs(prof.totalExcessMinutes() - 48) < 1e-4);
    prof.release('t1', timing.segments, 100, p.tasks[0]!.assignments[0]!.contour);
    assert.equal(prof.totalExcessMinutes(), 0);
  });

  it('calculatePlanCosts integra bandas de contorno con tarifas temporales en BigInt exacto sin duplicar fijos/materiales', () => {
    const p = makePlan();
    p.resources = [
      { id: 'r1', name: 'Ana', kind: 'person', calendarId: null, capacityPct: 100, rate: null, unit: '', availability: [] },
      { id: 'm1', name: 'Licencia', kind: 'material', calendarId: null, capacityPct: null, rate: null, unit: 'ud', availability: [] },
    ];
    p.tasks = [
      {
        ...emptyMinuteTask('t1', 'Trabajo variable', 240), // 08:00..12:00
        assignments: [
          { resourceId: 'r1', amount: 100, contour: { kind: 'front-loaded', normalized: true } }, // 160%, 120%, 80%, 40%
          { resourceId: 'm1', amount: 2 },
        ],
      },
    ];
    p.engine = engineForPlan(p);
    const sched = scheduleProfessional(p);
    const mgmt = newManagement(START, 'EUR');
    mgmt.rates = [
      { resourceId: 'r1', from: at(0, 8), amount: 10000, source: 'manual' }, // 100 EUR/h first 2h (08..10)
      { resourceId: 'r1', from: at(0, 10), amount: 5000, source: 'manual' }, // 50 EUR/h last 2h (10..12)
      { resourceId: 'm1', from: at(0, 8), amount: 2500, source: 'manual' }, // 25 EUR/ud * 2 = 50 EUR
    ];
    // Expected person cost:
    // Band 1 (1h @ 160% * 100 EUR/h) = 160 EUR
    // Band 2 (1h @ 120% * 100 EUR/h) = 120 EUR
    // Band 3 (1h @ 80%  *  50 EUR/h) =  40 EUR
    // Band 4 (1h @ 40%  *  50 EUR/h) =  20 EUR
    // Person total = 340 EUR (34000 cents), Material total = 50 EUR (5000 cents), Grand total = 390 EUR (39000 cents)
    const costs = calculatePlanCosts(p, mgmt, sched);
    assert.equal(costs.find((c) => c.taskId === 't1')?.plannedCost, 39000);
  });
});

describe('CHR-205-B · División automática, procedencia, reversión selectiva y working-minutes/v5', () => {
  it('promueve y degrada el motor entre v1 y v5 con setAssignmentContourCommand', () => {
    const p = makePlan();
    p.tasks = [{ ...emptyMinuteTask('t1', 'T1', 240), assignments: [{ resourceId: 'r1', amount: 100 }] }];
    assert.equal(engineForPlan(p), 'working-minutes/v1');

    const applied = setAssignmentContourCommand(p, 't1', 'r1', { kind: 'bell', normalized: true });
    assert.equal(applied.ok, true);
    if (!applied.ok) return;
    assert.equal(applied.plan.engine, 'working-minutes/v5');
    // Older v1 reader must reject non-flat contour
    assert.ok('error' in validateProfessionalPlan({ ...applied.plan, engine: 'working-minutes/v1' }));

    const reset = setAssignmentContourCommand(applied.plan, 't1', 'r1', undefined);
    assert.equal(reset.ok, true);
    if (!reset.ok) return;
    assert.equal(reset.plan.engine, 'working-minutes/v1');
  });

  it('divide automáticamente en avance e inversa solo si allowSplits:true y conserva procedencia', () => {
    const p = makePlan();
    p.tasks = [
      {
        ...emptyMinuteTask('fixed', 'Bloqueo manual', 60),
        manual: { start: at(0, 10), end: at(0, 11) },
        assignments: [{ resourceId: 'r1', amount: 100 }],
      },
      {
        ...emptyMinuteTask('flex', 'Tarea larga divisible', 240),
        assignments: [{ resourceId: 'r1', amount: 100 }],
      },
    ];

    // Default policy has allowSplits = false -> NO cuts created
    assert.equal(DEFAULT_LEVELING_POLICY.allowSplits, false);
    const noSplit = generateLevelingProposal(p, { direction: 'forward', allowSplits: false });
    assert.equal(noSplit.metricsAfter.newSplitsCount, 0);
    assert.equal(noSplit.plan.tasks.find((t) => t.id === 'flex')?.cuts, undefined);

    // Explicit allowSplits + split-first -> splits flex around fixed 10:00..11:00
    const splitProp = generateLevelingProposal(p, {
      direction: 'forward',
      allowSplits: true,
      splitVsDelay: 'split-first',
      maxSplitsPerTask: 2,
      minSegmentMinutes: 60,
      minGapMinutes: 15,
    });
    assert.equal(splitProp.verification.temporalFeasible, true);
    assert.equal(splitProp.verification.invariantsIntact, true);
    assert.ok(splitProp.metricsAfter.newSplitsCount >= 1, 'Debe proponer al menos 1 pausa automática');
    assert.equal(splitProp.plan.engine, 'working-minutes/v5');

    const flexTask = splitProp.plan.tasks.find((t) => t.id === 'flex')!;
    assert.ok(flexTask.cuts && flexTask.cuts.length >= 1);
    const autoCut = flexTask.cuts[0]!;
    assert.equal(autoCut.origin?.kind, 'leveling');
    if (autoCut.origin?.kind === 'leveling') {
      assert.equal(autoCut.origin.runId, splitProp.runId);
      assert.ok(autoCut.origin.reason.length > 0);
    }

    // Apply proposal
    const applied = applyLevelingCommand(p, splitProp);
    assert.equal(applied.ok, true);
    if (!applied.ok) return;

    // Selective clear removes unmodified automatic cut and demotes engine back to v1
    const cleared = clearLevelingCommand(applied.plan);
    assert.equal(cleared.ok, true);
    if (!cleared.ok) return;
    assert.equal(cleared.plan.tasks.find((t) => t.id === 'flex')?.cuts, undefined);
    assert.equal(cleared.plan.engine, 'working-minutes/v1');

    // If user edits an automatic cut, clearLevelingCommand preserves it!
    const edited = updateTaskCutCommand(applied.plan, 'flex', autoCut.id, { reason: 'Ajuste manual del usuario' });
    assert.equal(edited.ok, true);
    if (!edited.ok) return;
    const editedCut = edited.plan.tasks.find((t) => t.id === 'flex')!.cuts![0]!;
    assert.equal(editedCut.origin?.kind === 'leveling' && editedCut.origin.modifiedByUser, true);
    const clearedEdited = clearLevelingCommand(edited.plan);
    assert.equal(clearedEdited.ok, true);
    if (!clearedEdited.ok) return;
    assert.equal(clearedEdited.plan.tasks.find((t) => t.id === 'flex')!.cuts?.length, 1);

    // Converting cut to user protects it even more explicitly
    const converted = convertCutToUserCommand(applied.plan, 'flex', autoCut.id);
    assert.equal(converted.ok, true);
    if (!converted.ok) return;
    const clearedConv = clearLevelingCommand(converted.plan);
    assert.equal(clearedConv.ok, true);
    if (!clearedConv.ok) return;
    assert.equal(clearedConv.plan.tasks.find((t) => t.id === 'flex')!.cuts?.length, 1);
    assert.equal(clearedConv.plan.tasks.find((t) => t.id === 'flex')!.cuts![0]!.origin?.kind, 'user');
  });

  it('división automática en modo inverso y verificación exacta de segmentos/pausas', () => {
    const p = makePlan();
    p.backward = { finishBy: at(0, 14), useStart: false };
    p.tasks = [
      {
        ...emptyMinuteTask('fixed', 'Bloqueo manual', 60),
        manual: { start: at(0, 11), end: at(0, 12) },
        assignments: [{ resourceId: 'r1', amount: 100 }],
      },
      {
        ...emptyMinuteTask('flex', 'Tarea inversa divisible', 240),
        constraint: { kind: 'ALAP', at: null },
        assignments: [{ resourceId: 'r1', amount: 100 }],
      },
    ];
    const prop = generateLevelingProposal(p, {
      direction: 'backward',
      allowSplits: true,
      splitVsDelay: 'split-first',
      maxSplitsPerTask: 2,
      minSegmentMinutes: 60,
      minGapMinutes: 15,
    });
    assert.equal(prop.verification.temporalFeasible, true);
    assert.equal(prop.verification.invariantsIntact, true);
    assert.ok(prop.metricsAfter.newSplitsCount >= 1);
    const ver = verifyLeveledPlan(p, prop.plan, prop.proposedSchedule, prop.policy);
    assert.equal(ver.invariantsIntact, true);
  });
});

describe('CHR-205-B · Reconciliación CHR-205-A e interoperabilidad MSPDI honesta', () => {
  it('registerImmutableBaseline exige inmutabilidad profunda acreditada y cuerpo válido', () => {
    const validBody = () => ({
      id: 'b2',
      name: 'Base profunda',
      capturedAt: '2026-01-05T08:00:00.000Z',
      currency: 'EUR',
      plan: makePlan(),
      entries: [],
      rates: [],
      budgets: [],
    });
    const shallow = Object.freeze({ ...validBody() });
    assert.equal(isDeepFrozen(shallow), false);
    assert.equal(registerImmutableBaseline(shallow as never, 'EUR'), false);

    // Invalid body even if deep-frozen must be rejected
    const deepInvalid = deepFreezeValue({ id: 'b-bad', name: 'Bad', plan: makePlan(), entries: 'nope' });
    assert.equal(isDeepFrozen(deepInvalid), true);
    assert.equal(registerImmutableBaseline(deepInvalid as never, 'EUR'), false);

    // Valid body AND deep-frozen is accepted
    const deepValid = deepFreezeValue(validBody());
    assert.equal(isDeepFrozen(deepValid), true);
    assert.equal(registerImmutableBaseline(deepValid as never, 'EUR'), true);
  });

  it('distingue búsqueda fallida (no-solution-found) de infactibilidad demostrable (infeasible-under-policy)', () => {
    const p = makePlan();
    p.tasks = [
      {
        ...emptyMinuteTask('m1', 'Manual 1', 120),
        manual: { start: at(0, 8), end: at(0, 10) },
        assignments: [{ resourceId: 'r1', amount: 100 }],
      },
      {
        ...emptyMinuteTask('m2', 'Manual 2', 120),
        manual: { start: at(0, 8), end: at(0, 10) },
        assignments: [{ resourceId: 'r1', amount: 100 }],
      },
    ];
    const prop = generateLevelingProposal(p, { protectManual: true });
    assert.equal(prop.status, 'infeasible-under-policy');
    assert.equal(prop.verification.capacityFeasible, false);
  });

  it('exportMspdi advierte honestamente sobre contornos y cortes automáticos sin inventar etiquetas XML', () => {
    const p = makePlan();
    p.tasks = [
      {
        ...emptyMinuteTask('t1', 'Con perfil', 240),
        assignments: [{ resourceId: 'r1', amount: 100, contour: { kind: 'ramp-up', normalized: true } }],
        cuts: [{
          id: 'ac_1',
          after: 120,
          gap: { basis: 'working', minutes: 60 },
          origin: { kind: 'leveling', runId: 'r-1', reason: 'Contención de prueba', createdAfter: 120, createdGap: { basis: 'working', minutes: 60 }, taskId: 't1' },
        }],
      },
    ];
    p.engine = engineForPlan(p);
    const out = exportMspdiXml({ id: 'p1', name: 'Test MSPDI', professionalPlan: p } as never);
    assert.ok(out.compatibility.warnings.some((w: string) => w.includes('ResourceContour')));
    assert.ok(out.compatibility.warnings.some((w: string) => w.includes('pausa(s) automática(s) de nivelación')));
    assert.ok(!out.xml.includes('<Contour'));
    assert.ok(!out.xml.includes('<CutOrigin'));
  });

  it('regresión E2EPro: respectPriority no permite que un empate de fin mueva la tarea de mayor prioridad', () => {
    const p = makePlan();
    p.tasks = [
      { ...emptyMinuteTask('hi', 'Alta prioridad', 480), priority: 100, assignments: [{ resourceId: 'r1', amount: 100 }] },
      { ...emptyMinuteTask('lo', 'Baja prioridad', 480), priority: 50, assignments: [{ resourceId: 'r1', amount: 100 }] },
      emptyMinuteTask('ms', 'Hito entrega', 0),
    ];
    p.dependencies = [{ id: 'e1', predecessorId: 'lo', successorId: 'ms', type: 'FS', basis: 'working', lag: 0 }];
    const prop = generateLevelingProposal(p, { direction: 'forward', respectPriority: true });
    assert.equal(prop.status, 'feasible-heuristic');
    assert.equal(prop.plan.tasks.find((t) => t.id === 'hi')?.leveledStart, undefined);
    assert.ok(prop.plan.tasks.find((t) => t.id === 'lo')?.leveledStart !== undefined);
    assert.ok(prop.changes.some((c) => c.taskId === 'ms'));
  });

  it('dividir mejora la finalización frente a desplazar toda la tarea cuando hay un bloqueo intermedio', () => {
    const p = makePlan();
    p.tasks = [
      { ...emptyMinuteTask('blk', 'Bloqueo', 60), manual: { start: at(0, 10), end: at(0, 11) }, priority: 100, assignments: [{ resourceId: 'r1', amount: 100 }] },
      { ...emptyMinuteTask('lng', 'Tarea larga', 240), priority: 50, assignments: [{ resourceId: 'r1', amount: 100 }] },
    ];
    const delayed = generateLevelingProposal(p, { direction: 'forward', allowSplits: false });
    const split = generateLevelingProposal(p, { direction: 'forward', allowSplits: true, splitVsDelay: 'split-first', maxSplitsPerTask: 2, minSegmentMinutes: 60, minGapMinutes: 15 });
    assert.equal(delayed.status, 'feasible-heuristic');
    assert.equal(split.status, 'feasible-heuristic');
    assert.ok(split.metricsAfter.finish < delayed.metricsAfter.finish, 'Dividir debe terminar antes que desplazar toda la tarea');
    assert.ok(split.metricsAfter.newSplitsCount >= 1);
    assert.equal(delayed.metricsAfter.newSplitsCount, 0);
  });
});
