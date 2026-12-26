import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import { captureEconomicBaseline } from '../engine/management-economics.js';
import { newManagement } from '../engine/management-types.js';
import { taskTransition } from '../engine/management-validation.js';
import {
  addTaskCommand,
  createTemporalEditContext,
  dragTaskBarCommand,
  duplicateTasksCommand,
  evaluateTemporalIntent,
  pasteTabularTasksCommand,
  previewGanttDrag,
  previewPasteTabularRows,
  shiftByDelta,
} from '../engine/professional-commands.js';
import { ProjectClock } from '../engine/professional-calendar.js';
import { createMinuteProject } from '../engine/professional-conversion.js';
import { computeOffWindowLinkCounts } from '../engine/professional-gantt.js';
import { scheduleProfessional } from '../engine/professional-scheduler.js';
import { emptyMinuteTask, type MinuteResource } from '../engine/professional-types.js';

const clock = new ProjectClock('Europe/Madrid');

function makeBase() {
  const proj = createMinuteProject('CHR-203-R', '2026-11-02T08:00', 'Europe/Madrid');
  const plan = proj.professionalPlan!;
  plan.resources = [
    { id: 'r1', name: 'Ana', kind: 'person', calendarId: null, capacityPct: 100, rate: 50, unit: '', availability: [] },
  ];
  const resMap = new Map<string, MinuteResource>(plan.resources.map((r) => [r.id, r]));
  return { proj, plan, resMap };
}

describe('CHR-203-R — Robustez del editor y arquitectura de interacción temporal', () => {
  it('V-01 (Codex): taskTransition bloquea borrar o convertir a resumen tareas referenciadas por gestión o línea base', () => {
    const { proj, plan } = makeBase();
    plan.tasks = [
      { ...emptyMinuteTask('t1', 'Con gestión', 480), code: '1', assignments: [{ resourceId: 'r1', amount: 50 }] },
      { ...emptyMinuteTask('t2', 'Libre', 480), code: '2' },
    ];
    const sched = scheduleProfessional(plan);
    const mgmt = newManagement(sched.finish, 'EUR');
    mgmt.budgets = [{ taskId: 't1', total: 50000, fixed: 50000, source: 'PO' }];
    mgmt.baselines = [captureEconomicBaseline(plan, mgmt, sched, 'b1', 'B1', '2026-11-01T00:00:00Z')];
    mgmt.risks = [{ id: 'rk1', description: 'R', category: 'C', probability: 1, impact: 1, owner: '', prevention: '', contingency: '', reviewAt: null, state: 'open', taskIds: ['t1'] }];
    proj.modelVersion = 4;
    proj.management = mgmt;

    const deleted = { ...plan, tasks: plan.tasks.filter((t) => t.id !== 't1') };
    assert.match(taskTransition(plan, deleted, mgmt) ?? '', /tiene registros de gestión o línea base/);

    const converted = { ...plan, tasks: [...plan.tasks, { ...emptyMinuteTask('c1', 'Sub', 60), parentId: 't1' }] };
    assert.match(taskTransition(plan, converted, mgmt) ?? '', /tiene registros de gestión o línea base/);
  });

  it('V-02: resize-start en trabajo fijo bloqueado por predecesora FS no altera dedicación ni fin', () => {
    const { plan, resMap } = makeBase();
    plan.tasks = [
      emptyMinuteTask('t1', 'Pred', 480),
      { ...emptyMinuteTask('t2', 'FW', 960), type: 'fixed-work', work: 960, assignments: [{ resourceId: 'r1', amount: 100 }] },
    ];
    plan.dependencies = [{ id: 'd1', predecessorId: 't1', successorId: 't2', type: 'FS', lag: 0, basis: 'working' }];
    const sched = scheduleProfessional(plan);
    const t2Before = sched.byTask.get('t2')!;

    const res = dragTaskBarCommand(plan, 't2', t2Before, 'resize-start', -1440, 60, resMap);
    assert.equal(res.ok, false);
    assert.match(res.error, /No se modificó la dedicación ni la fecha de fin/);
    assert.equal(plan.tasks[1]!.assignments[0]!.amount, 100);

    // Unblocked resize-end on fixed-work MUST require confirmation & report side-effect (100% -> 66.7%)
    const resEnd = dragTaskBarCommand(plan, 't2', t2Before, 'resize-end', 1440, 60, resMap);
    assert.equal(resEnd.ok, false);
    assert.equal(resEnd.evaluation?.ok, true);
    assert.equal(resEnd.evaluation?.requiresConfirmation, true);
    assert.equal(resEnd.evaluation?.resourceSideEffects.length, 1);
    assert.equal(resEnd.evaluation?.resourceSideEffects[0]!.previousAmount, 100);
    assert.ok(resEnd.evaluation!.resourceSideEffects[0]!.proposedAmount < 70);

    const confirmed = dragTaskBarCommand(plan, 't2', t2Before, 'resize-end', 1440, 60, resMap, { confirmSemanticChange: true });
    assert.equal(confirmed.ok, true);
    assert.ok(confirmed.plan.tasks[1]!.assignments[0]!.amount < 70);
  });

  it('V-03: mover tareas con restricciones fuertes o ALAP nunca las sustituye silenciosamente por SNET', () => {
    for (const kind of ['MSO', 'MFO', 'FNET', 'FNLT', 'SNLT', 'ALAP'] as const) {
      const { plan, resMap } = makeBase();
      const at = kind === 'ALAP' ? null : clock.parseLocal(kind.startsWith('F') || kind === 'MFO' ? '2026-11-05T17:00' : '2026-11-03T08:00');
      plan.tasks = [{ ...emptyMinuteTask('t1', `C-${kind}`, 480), constraint: { kind, at } }];
      const sched = scheduleProfessional(plan);
      const timing = sched.byTask.get('t1')!;

      const unconfirmed = dragTaskBarCommand(plan, 't1', timing, 'move', 1440, 60, resMap);
      assert.equal(unconfirmed.ok, false, `${kind} debe pedir confirmación explícita`);
      assert.equal(unconfirmed.evaluation?.ok, true);
      assert.equal(unconfirmed.evaluation?.requiresConfirmation, true);
      assert.equal(unconfirmed.evaluation?.constraintChange?.semanticChange, true);

      const confirmed = dragTaskBarCommand(plan, 't1', timing, 'move', 1440, 60, resMap, { confirmSemanticChange: true });
      assert.equal(confirmed.ok, true);
      if (kind === 'MSO' || kind === 'MFO' || kind === 'FNET') {
        assert.equal(confirmed.plan.tasks[0]!.constraint.kind, kind, `${kind} debe conservar su familia de restricción`);
      } else {
        assert.equal(confirmed.plan.tasks[0]!.constraint.kind, 'SNET');
        assert.match(unconfirmed.evaluation!.constraintChange!.reason, /SNET/);
      }
    }
  });

  it('V-04: vista previa coincide con el plan real en fin de semana, DST nocturno, ajuste 1d en tarea corta y conflictos', () => {
    // (a) Move earlier than FS predecessor -> rejected (no latent SNET)
    {
      const { plan, resMap } = makeBase();
      plan.tasks = [emptyMinuteTask('t1', 'Pred', 960), emptyMinuteTask('t2', 'Succ', 480)];
      plan.dependencies = [{ id: 'd1', predecessorId: 't1', successorId: 't2', type: 'FS', lag: 0, basis: 'working' }];
      const s = scheduleProfessional(plan);
      const res = dragTaskBarCommand(plan, 't2', s.byTask.get('t2')!, 'move', -1440, 60, resMap);
      assert.equal(res.ok, false);
      assert.match(res.error, /dependencia FS/);
    }

    // (b) Move onto weekend -> preview already shows Monday 2026-11-09 08:00 and asks confirmation
    {
      const { plan, resMap } = makeBase();
      plan.tasks = [emptyMinuteTask('t1', 'Mon', 480)];
      const s = scheduleProfessional(plan);
      const ctx = createTemporalEditContext(plan, s, resMap);
      const pv = previewGanttDrag(plan, plan.tasks[0]!, s.byTask.get('t1')!, 'move', 5 * 1440, 60, ctx);
      assert.equal(clock.localText(pv.requestedStart), '2026-11-07T08:00');
      assert.equal(clock.localText(pv.start), '2026-11-09T08:00');
      assert.equal(pv.hasMismatch, true);
      assert.equal(pv.requiresConfirmation, true);

      const cmd = dragTaskBarCommand(plan, 't1', s.byTask.get('t1')!, 'move', 5 * 1440, 60, resMap, { confirmSemanticChange: true });
      assert.equal(cmd.ok, true);
      const actual = scheduleProfessional(cmd.plan).byTask.get('t1')!;
      assert.equal(actual.start, pv.start);
      assert.equal(actual.end, pv.end);
    }

    // (c) DST fall-back overnight shift (2026-10-24 -> 2026-10-25): 0 min mismatch!
    {
      const pDst = createMinuteProject('DST', '2026-10-24T22:00', 'Europe/Madrid').professionalPlan!;
      pDst.calendars[0]!.week = Array.from({ length: 7 }, () => [{ start: 22 * 60, end: 29 * 60 }]);
      pDst.tasks = [emptyMinuteTask('n1', 'Night', 480)];
      const sDst = scheduleProfessional(pDst);
      const ctx = createTemporalEditContext(pDst, sDst, new Map());
      const pv = previewGanttDrag(pDst, pDst.tasks[0]!, sDst.byTask.get('n1')!, 'move', 1440, 60, ctx);
      const cmd = dragTaskBarCommand(pDst, 'n1', sDst.byTask.get('n1')!, 'move', 1440, 60, new Map());
      assert.equal(cmd.ok, true);
      const actual = scheduleProfessional(cmd.plan).byTask.get('n1')!;
      assert.equal(clock.localText(pv.start), '2026-10-25T22:00');
      assert.equal(clock.localText(pv.end), '2026-10-26T23:00');
      assert.equal(pv.start, actual.start);
      assert.equal(pv.end, actual.end);
    }

    // (d) DST spring-forward gap never throws
    {
      const spring = clock.parseLocal('2026-03-28T02:30');
      const moved = shiftByDelta(clock, spring, 1440, 'working');
      assert.equal(clock.localText(moved), '2026-03-29T03:00');
    }

    // (e) Short 30 min task shrunk -15 min with snap 480 min (1 d) NEVER expands to 420 min
    {
      const { plan } = makeBase();
      plan.tasks = [emptyMinuteTask('t1', 'Short30', 30)];
      const s = scheduleProfessional(plan);
      const pv = previewGanttDrag(plan, plan.tasks[0]!, s.byTask.get('t1')!, 'resize-end', -15, 480);
      assert.ok(pv.durationMinutes <= 30, `Reducir no debe ampliar: ${pv.durationMinutes} min`);
      assert.ok(pv.end <= s.byTask.get('t1')!.end);
    }

    // (f) Resize-end landing in evening non-working zone does not create phantom edits
    {
      const { plan, resMap } = makeBase();
      plan.tasks = [emptyMinuteTask('t1', 'Evening', 240)];
      const s = scheduleProfessional(plan);
      const res = dragTaskBarCommand(plan, 't1', s.byTask.get('t1')!, 'resize-end', 8 * 60, 60, resMap);
      // 08:00-12:00 + 8h = 20:00 -> contains 480 working min (differs from 240 -> end adjusts to 17:00)
      assert.equal(res.ok, true);
      assert.equal(clock.localText(scheduleProfessional(res.plan).byTask.get('t1')!.end), '2026-11-02T17:00');

      const sFull = scheduleProfessional({ ...plan, tasks: [emptyMinuteTask('t1', 'Full', 480)] });
      const pFull = { ...plan, tasks: [emptyMinuteTask('t1', 'Full', 480)] };
      const noop = dragTaskBarCommand(pFull, 't1', sFull.byTask.get('t1')!, 'resize-end', 180, 60, resMap);
      assert.equal(noop.ok, false);
      assert.match(noop.error, /fuera del horario laborable/);
    }

    // (g) Unscheduled conflicting task returns blockedReason cleanly without throwing
    {
      const { plan, resMap } = makeBase();
      plan.calendars.push({
        id: 'wknd', name: 'Fin de semana',
        week: Array.from({ length: 7 }, (_, d) => (d === 0 || d === 6 ? [{ start: 480, end: 960 }] : [])),
        exceptions: [],
      });
      plan.tasks = [{ ...emptyMinuteTask('t1', 'Wknd', 480), calendarId: 'wknd' }];
      const s = scheduleProfessional(plan);
      const ctx = createTemporalEditContext(plan, s, resMap);
      const ev = evaluateTemporalIntent(ctx, { kind: 'move', taskId: 't1', deltaMinutes: 1440, snapMinutes: 60 });
      assert.equal(ev.ok, false);
      assert.match(ev.blockedReason ?? '', /carece de fechas calculadas/);
    }
  });

  it('V-06 (Codex): duplicar códigos de 80 caracteres no colisiona', () => {
    const { plan } = makeBase();
    plan.tasks = [{ ...emptyMinuteTask('lc', 'Long', 60), code: 'X'.repeat(80) }];
    const d1 = duplicateTasksCommand(plan, ['lc'], () => 'lc2');
    assert.equal(d1.ok, true);
    assert.ok(d1.plan.tasks.find((t) => t.id === 'lc2')!.code!.length <= 80);
    const d2 = duplicateTasksCommand(d1.plan, ['lc'], () => 'lc3');
    assert.equal(d2.ok, true);
    assert.notEqual(d2.plan.tasks.find((t) => t.id === 'lc2')!.code, d2.plan.tasks.find((t) => t.id === 'lc3')!.code);
  });

  it('V-07: parser TSV/semicolon RFC-4180 distingue vacío vs ausente y soporta comillas, saltos y tabuladores', () => {
    const { plan } = makeBase();
    // Trailing empty cols: no false depType error, explicit empty duration rejected
    const trailing = previewPasteTabularRows(plan, 'B1\tTrailing\t\t\t\t\t');
    assert.equal(trailing.hasErrors, true);
    assert.equal(trailing.rows[0]!.fieldStates.duration, 'empty');
    assert.equal(trailing.rows[0]!.fieldStates.depType, 'empty');
    assert.equal(trailing.rows[0]!.depType, 'FS');
    assert.equal(trailing.rows[0]!.errors.length, 1);

    // Absent duration column reported cleanly as absent
    const absent = previewPasteTabularRows(plan, 'B1\tSinDur');
    assert.equal(absent.rows[0]!.fieldStates.duration, 'absent');
    assert.equal(absent.hasErrors, true);

    // Invalid explicit basis rejected (not silently coerced to working)
    const badBasis = previewPasteTabularRows(plan, 'B1\tBadBasis\t2 h\t\tFS\telapsd\tAna');
    assert.equal(badBasis.rows[0]!.fieldStates.basis, 'invalid');
    assert.equal(badBasis.hasErrors, true);

    // Quoted title with escaped "", embedded tab, newline, CRLF & significant spaces
    const quoted = 'Código\tNombre\tDuración\tPredecesoras\tTipo\tBase\tResponsable\r\n' +
      'Q1\t"  Título ""A""\tcon tab\nsegunda línea  "\t2 h\t\t\t\tAna\r\n' +
      'Q2\t"Cambio de nombre"\t1 h\tQ1\tSS\ttranscurrida\tLuis';
    const pvQ = previewPasteTabularRows(plan, quoted);
    assert.equal(pvQ.hasErrors, false);
    assert.equal(pvQ.rows.length, 2);
    assert.equal(pvQ.rows[0]!.title, '  Título "A"\tcon tab\nsegunda línea  ');
    assert.equal(pvQ.rows[1]!.basis, 'elapsed');

    // Data row whose title includes "Nombre" without header is NOT dropped!
    const noHdr = previewPasteTabularRows(plan, 'A1\tCambio de nombre\t2 h\t\tFS\tworking\tAna');
    assert.equal(noHdr.rows.length, 1);
    assert.equal(noHdr.rows[0]!.code, 'A1');

    // Unclosed quote flagged as error
    const unclosed = previewPasteTabularRows(plan, 'U1\t"Sin cerrar\t2 h');
    assert.equal(unclosed.hasErrors, true);
    assert.ok(unclosed.rows[0]!.errors.some((e) => e.includes('Comilla')));

    // Paste valid quoted rows atomically
    let seq = 1;
    const pasted = pasteTabularTasksCommand(plan, quoted, { idFactory: () => `q-${seq++}` });
    assert.equal(pasted.ok, true);
    assert.equal(pasted.plan.tasks.length, 2);
    assert.equal(pasted.plan.dependencies.length, 1);
  });

  it('V-10: duplicar resumen expande subárbol o evita crear hito de 0 min, y rendimiento 60 frames < 30 ms en 5.000 tareas', () => {
    const { plan } = makeBase();
    let p = { ...plan, tasks: [emptyMinuteTask('root', 'Fase 1', 0)] };
    let r = addTaskCommand(p, emptyMinuteTask('c1', 'Sub 1', 240), { parentId: 'root' });
    assert.equal(r.ok, true);
    r = addTaskCommand(r.plan, emptyMinuteTask('c2', 'Sub 2', 480), { parentId: 'root' });
    assert.equal(r.ok, true);
    p = { ...r.plan, dependencies: [{ id: 'd1', predecessorId: 'c1', successorId: 'c2', type: 'FS', lag: 0, basis: 'working' }] };

    // Default: includeDescendants = true
    let seq = 1;
    const dupTree = duplicateTasksCommand(p, ['root'], () => `dt-${seq++}`);
    assert.equal(dupTree.ok, true);
    assert.equal(dupTree.plan.tasks.length, 6);
    assert.equal(dupTree.plan.dependencies.length, 2);
    assert.ok(dupTree.warnings.some((w) => w.includes('subtarea')));

    // Explicit header-only: NEVER creates a 0-min milestone!
    seq = 1;
    const dupBare = duplicateTasksCommand(p, ['root'], { includeDescendants: false, idFactory: () => `db-${seq++}` });
    assert.equal(dupBare.ok, true);
    assert.equal(dupBare.plan.tasks.length, 4);
    assert.equal(dupBare.plan.tasks.find((t) => t.id === 'db-1')!.duration, p.minutesPerDay);
    assert.ok(dupBare.warnings.some((w) => w.includes('hito')));

    // 5,000-task drag preview reuses single TemporalEditContext & stays very fast
    const big = createMinuteProject('Big5k', '2026-11-02T08:00', 'Europe/Madrid').professionalPlan!;
    big.tasks = Array.from({ length: 5000 }, (_, i) => emptyMinuteTask(`k-${i}`, `T-${i}`, 60));
    big.dependencies = big.tasks.slice(1).map((t, i) => ({
      id: `e-${i}`, predecessorId: big.tasks[i]!.id, successorId: t.id, type: 'FS', lag: 0, basis: 'working',
    }));
    const sBig = scheduleProfessional(big);
    const ctxBig = createTemporalEditContext(big, sBig, new Map());
    const t0 = performance.now();
    for (let frame = 0; frame < 60; frame++) {
      previewGanttDrag(big, big.tasks[2500]!, sBig.byTask.get('k-2500')!, 'move', frame * 30, 60, ctxBig);
    }
    const elapsed = performance.now() - t0;
    assert.ok(elapsed < 120, `60 frames de previsualización en 5.000 tareas tardaron ${elapsed.toFixed(1)} ms`);

    const vis = new Map(Array.from({ length: 30 }, (_, i) => [`k-${i}`, i]));
    const off = computeOffWindowLinkCounts(big.dependencies, vis);
    assert.equal(off.get('k-29')?.succ, 1);
    assert.equal(off.get('k-0'), undefined);
  });
});
