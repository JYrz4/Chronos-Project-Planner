import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  PlanHistoryStack,
  addDependencyCommand,
  addTaskCommand,
  applyPlanPatch,
  createPlanPatch,
  deleteTasksCommand,
  dragTaskBarCommand,
  duplicateTasksCommand,
  indentTasksCommand,
  moveTaskOrderCommand,
  outdentTasksCommand,
  pasteTabularTasksCommand,
  previewGanttDrag,
  previewPasteTabularRows,
  removeDependencyCommand,
  updateDependencyCommand,
  updateTasksBatchCommand,
} from '../engine/professional-commands.js';
import { ProjectClock } from '../engine/professional-calendar.js';
import { createMinuteProject } from '../engine/professional-conversion.js';
import { scheduleProfessional } from '../engine/professional-scheduler.js';
import { emptyMinuteTask } from '../engine/professional-types.js';
import { computeNonWorkingBands, computeVisibleDependencyArrows } from '../engine/professional-gantt.js';

const clock = new ProjectClock('Europe/Madrid');
function mustOk(res: ReturnType<typeof addTaskCommand>) {
  if (!res.ok) assert.fail(res.error);
  return res.plan;
}

function basePlan() {
  const project = createMinuteProject('CHR-203 Test', '2026-11-02T08:00', 'Europe/Madrid');
  const plan = project.professionalPlan!;
  plan.resources = [
    { id: 'r1', name: 'Ana', kind: 'person', calendarId: null, capacityPct: 100, rate: 50, unit: '', availability: [] },
    { id: 'r2', name: 'Luis', kind: 'person', calendarId: null, capacityPct: 100, rate: 60, unit: '', availability: [] },
  ];
  plan.tasks = [
    { ...emptyMinuteTask('t1', 'Análisis', 480), code: 'A1', owner: 'Ana' },
    { ...emptyMinuteTask('t2', 'Diseño', 480), code: 'A2', owner: 'Luis' },
    { ...emptyMinuteTask('t3', 'Implementación', 960), code: 'A3', owner: 'Ana' },
    { ...emptyMinuteTask('t4', 'Hito entrega', 0), code: 'M1', owner: 'Ana' },
  ];
  return plan;
}

describe('CHR-203 · Comandos transaccionales, historial delta, Gantt y rejilla profesional', () => {
  it('PlanPatch y PlanHistoryStack comparten referencias en 5.000 tareas y revierten en fallo de guardado', () => {
    const project = createMinuteProject('Big 5000', '2026-11-02T08:00', 'Europe/Madrid');
    const plan = project.professionalPlan!;
    plan.tasks = Array.from({ length: 5000 }, (_, i) => ({
      ...emptyMinuteTask(`k-${i}`, `Tarea ${i}`, 60),
      owner: 'Equipo',
    }));
    const modified = {
      ...plan,
      tasks: plan.tasks.map((t, i) => (i === 42 ? { ...t, title: 'Editada 42' } : t)),
    };
    const patch = createPlanPatch(plan, modified, 'Renombrar Tarea 42');
    assert.equal(patch.taskDeltas.length, 1);
    assert.equal(patch.taskOrder, undefined);
    assert.ok(patch.approxBytes < 2048, `Delta demasiado grande: ${patch.approxBytes} B`);

    const stack = new PlanHistoryStack(5, 1024 * 1024);
    stack.record(patch);
    assert.equal(stack.canUndo, true);
    assert.equal(stack.undoLabel, 'Renombrar Tarea 42');

    // Simulate failed persistence rollback
    const popped = stack.commitUndo()!;
    assert.equal(stack.canUndo, false);
    assert.equal(stack.canRedo, true);
    stack.revertUndo();
    assert.equal(stack.canUndo, true);
    assert.equal(stack.canRedo, false);

    // Apply undo and redo cleanly
    const pUndone = applyPlanPatch(modified, popped, 'undo');
    assert.equal(pUndone.tasks[42]!.title, 'Tarea 42');
    assert.strictEqual(pUndone.tasks[100], plan.tasks[100]); // unchanged ref preserved!
    const pRedone = applyPlanPatch(pUndone, popped, 'redo');
    assert.equal(pRedone.tasks[42]!.title, 'Editada 42');

    // Bounded maxSteps eviction
    for (let i = 0; i < 8; i++) {
      const next = { ...plan, tasks: plan.tasks.map((t, idx) => (idx === i ? { ...t, title: `Edit ${i}` } : t)) };
      stack.record(createPlanPatch(plan, next, `Paso ${i}`));
    }
    assert.equal(stack.depth.undo, 5);
  });

  it('add/duplicate/delete/move/indent/outdent preservan integridad y rechazan jerarquías inválidas', () => {
    let plan = basePlan();
    // Insert child after t1
    const added = addTaskCommand(plan, emptyMinuteTask('t1b', 'Subanálisis', 120), { afterId: 't1', parentId: 't1' });
    assert.equal(added.ok, true);
    plan = added.plan;
    assert.equal(plan.tasks[1]!.id, 't1b');
    assert.equal(plan.tasks[1]!.parentId, 't1');

    // Link t2 -> t3 and ensure indenting t3 under t2 is refused because t2 has dependencies
    const linked = addDependencyCommand(plan, { predecessorId: 't2', successorId: 't3', type: 'FS', lag: 0, basis: 'working' });
    assert.equal(linked.ok, true);
    plan = linked.plan;
    const badIndent = indentTasksCommand(plan, ['t3']);
    assert.equal(badIndent.ok, false);
    assert.match(badIndent.error, /dependencias/);

    // Move t4 up among siblings
    const moved = moveTaskOrderCommand(plan, 't4', 'up');
    assert.equal(moved.ok, true);
    const rootOrder = moved.plan.tasks.filter((t) => t.parentId === null).map((t) => t.id);
    assert.deepEqual(rootOrder, ['t1', 't2', 't4', 't3']);

    // Indent t1b out to root
    const outd = outdentTasksCommand(moved.plan, ['t1b']);
    assert.equal(outd.ok, true);
    assert.equal(outd.plan.tasks.find((t) => t.id === 't1b')!.parentId, null);

    // Duplicate t2 + t3 preserves internal dependency & generates unique codes
    let seq = 1;
    const dup = duplicateTasksCommand(outd.plan, ['t2', 't3'], () => `dup-${seq++}`);
    assert.equal(dup.ok, true);
    assert.equal(dup.plan.tasks.length, outd.plan.tasks.length + 2);
    assert.equal(dup.plan.dependencies.length, outd.plan.dependencies.length + 1);
    const codes = dup.plan.tasks.map((t) => t.code).filter(Boolean);
    assert.equal(new Set(codes).size, codes.length);

    // Delete parent t1 promotes children (re-indent first)
    const ind = indentTasksCommand(outd.plan, ['t1b']);
    assert.equal(ind.ok, true);
    const del = deleteTasksCommand(ind.plan, ['t1']);
    assert.equal(del.ok, true);
    assert.equal(del.plan.tasks.find((t) => t.id === 't1b')!.parentId, null);
  });

  it('dependencias FS/SS/FF/SF rechazan ciclos, duplicados, autoenlaces y resúmenes', () => {
    let plan = basePlan();
    plan = mustOk(addDependencyCommand(plan, { id: 'e1', predecessorId: 't1', successorId: 't2', type: 'FS', lag: 60, basis: 'working' }));
    plan = mustOk(addDependencyCommand(plan, { id: 'e2', predecessorId: 't2', successorId: 't3', type: 'SS', lag: -30, basis: 'working' }));
    assert.equal(addDependencyCommand(plan, { predecessorId: 't1', successorId: 't1', type: 'FS', lag: 0, basis: 'working' }).ok, false);
    assert.equal(addDependencyCommand(plan, { predecessorId: 't1', successorId: 't2', type: 'FS', lag: 0, basis: 'working' }).ok, false);
    assert.equal(addDependencyCommand(plan, { predecessorId: 't3', successorId: 't1', type: 'FF', lag: 0, basis: 'working' }).ok, false);

    // Update lag/type cleanly
    const upd = updateDependencyCommand(plan, 'e1', { type: 'FF', lag: 120, basis: 'elapsed' });
    assert.equal(upd.ok, true);
    assert.equal(upd.plan.dependencies.find((e) => e.id === 'e1')!.lag, 120);
    const rem = removeDependencyCommand(upd.plan, 'e2');
    assert.equal(rem.ok, true);
    assert.equal(rem.plan.dependencies.length, 1);

    // Summary cannot be linked
    const sub = addTaskCommand(rem.plan, emptyMinuteTask('sub', 'Hijo', 60), { parentId: 't4' });
    assert.equal(sub.ok, true);
    assert.equal(addDependencyCommand(sub.plan, { predecessorId: 't4', successorId: 't2', type: 'FS', lag: 0, basis: 'working' }).ok, false);
  });

  it('dragTaskBarCommand respeta SNET, nivelación, manuales, working vs elapsed, fixed-work e hitos', () => {
    const plan = basePlan();
    plan.tasks[0]!.leveledStart = clock.parseLocal('2026-11-04T08:00');
    plan.tasks[1]!.manual = { start: clock.parseLocal('2026-11-03T08:00'), end: clock.parseLocal('2026-11-04T17:00') };
    plan.tasks[2]!.basis = 'elapsed';
    plan.tasks[2]!.duration = 24 * 60;
    const resMap = new Map(plan.resources.map((r) => [r.id, r]));
    const sched = scheduleProfessional(plan);

    // 1. Move automatic task across lunch break (08:00 + 240 = 12:00 -> 13:00): requires confirmation for adjustment, clears leveledStart & sets SNET
    const unconfirmedMove = dragTaskBarCommand(plan, 't1', sched.byTask.get('t1')!, 'move', 240, 60, resMap);
    assert.equal(unconfirmedMove.ok, false);
    assert.equal(unconfirmedMove.evaluation?.requiresConfirmation, true);
    const moved = dragTaskBarCommand(plan, 't1', sched.byTask.get('t1')!, 'move', 240, 60, resMap, { confirmSemanticChange: true });
    assert.equal(moved.ok, true);
    assert.equal(moved.plan.tasks[0]!.leveledStart, undefined);
    assert.equal(moved.plan.tasks[0]!.constraint.kind, 'SNET');
    assert.ok(moved.warnings.some((w) => w.includes('nivelación')));

    // 2. Resize-end working task across lunch break (08:00-12:00 / 13:00-17:00 -> +120m wall adds 60m working or 120m)
    const clean = { ...plan, tasks: plan.tasks.map((t, i) => i === 0 ? { ...t, duration: 240, leveledStart: undefined } : t) };
    const cleanSched = scheduleProfessional(clean);
    // t1: 08:00 -> 12:00 (240 working min). Drag end +180 min -> 15:00 -> 12:00-13:00 is lunch, so working duration = 360 min!
    const pv = previewGanttDrag(clean, clean.tasks[0]!, cleanSched.byTask.get('t1')!, 'resize-end', 180, 60);
    assert.equal(pv.durationMinutes, 360);
    const resized = dragTaskBarCommand(clean, 't1', cleanSched.byTask.get('t1')!, 'resize-end', 180, 60, resMap);
    assert.equal(resized.ok, true);
    assert.equal(resized.plan.tasks[0]!.duration, 360);

    // 3. Resize-end elapsed task counts full elapsed minutes
    const elResized = dragTaskBarCommand(plan, 't3', sched.byTask.get('t3')!, 'resize-end', 120, 60, resMap);
    assert.equal(elResized.ok, true);
    assert.equal(elResized.plan.tasks[2]!.duration, 24 * 60 + 120);

    // 4. Move manual task shifts manual interval directly
    const manMoved = dragTaskBarCommand(plan, 't2', sched.byTask.get('t2')!, 'move', 1440, 60, resMap);
    assert.equal(manMoved.ok, true);
    assert.equal(manMoved.plan.tasks[1]!.manual!.start, plan.tasks[1]!.manual!.start + 1440);
    assert.equal(manMoved.plan.tasks[1]!.manual!.end, plan.tasks[1]!.manual!.end + 1440);

    // 5. Move milestone shifts SNET
    const msMoved = dragTaskBarCommand(plan, 't4', sched.byTask.get('t4')!, 'move', 480, 60, resMap);
    assert.equal(msMoved.ok, true);
    assert.equal(msMoved.plan.tasks[3]!.constraint.kind, 'SNET');

    // 6. Dragging summary task is refused
    const withChild = mustOk(addTaskCommand(plan, emptyMinuteTask('c1', 'Sub', 60), { parentId: 't1' }));
    const s2 = scheduleProfessional(withChild);
    assert.equal(dragTaskBarCommand(withChild, 't1', s2.byTask.get('t1')!, 'move', 60, 60, resMap).ok, false);
  });

  it('edición en bloque atómica y pegado tabular TSV con validación y predecesoras por código', () => {
    const plan = basePlan();
    const resMap = new Map(plan.resources.map((r) => [r.id, r]));
    const withChild = mustOk(addTaskCommand(plan, emptyMinuteTask('c1', 'Sub', 60), { parentId: 't1' }));

    // Bulk edit updates leaves + skips leaf fields on summary t1 with warning
    const bulk = updateTasksBatchCommand(
      withChild,
      ['t1', 't2', 't3'],
      { owner: 'Equipo X', priority: 90, basis: 'elapsed', addAssignment: { resourceId: 'r1', amount: 50 } },
      resMap,
    );
    assert.equal(bulk.ok, true);
    assert.equal(bulk.plan.tasks.find((t) => t.id === 't1')!.owner, 'Equipo X');
    assert.equal(bulk.plan.tasks.find((t) => t.id === 't1')!.basis, 'working'); // summary untouched
    assert.equal(bulk.plan.tasks.find((t) => t.id === 't2')!.basis, 'elapsed');
    assert.equal(bulk.plan.tasks.find((t) => t.id === 't3')!.assignments[0]!.amount, 50);
    assert.ok(bulk.warnings.some((w) => w.includes('resumen')));

    // Invalid bulk edit leaves original untouched
    assert.equal(updateTasksBatchCommand(plan, ['t2', 't3'], { priority: 200 }, resMap).ok, false);

    // Valid TSV paste with header, code predecessor, and lag
    const tsv = 'Código\tNombre\tDuración\tPredecesoras\tTipo\tBase\tResponsable\nP1\tReplanteo\t4 h\tA1\tFS\tworking\tAna\nP2\tExcavación\t1 d\tP1+30min\tFS\tworking\tLuis';
    const pv = previewPasteTabularRows(plan, tsv);
    assert.equal(pv.hasErrors, false);
    assert.equal(pv.rows.length, 2);
    let seq = 1;
    const pasted = pasteTabularTasksCommand(plan, tsv, { idFactory: () => `p-${seq++}` });
    assert.equal(pasted.ok, true);
    assert.equal(pasted.plan.tasks.length, plan.tasks.length + 2);
    assert.equal(pasted.plan.dependencies.length, 2);
    assert.equal(pasted.plan.dependencies[1]!.lag, 30);

    // Invalid TSV (missing predecessor & duplicate code) rejected atomically
    assert.equal(pasteTabularTasksCommand(plan, 'A1\tDuplicada\t2 h\t\tFS\tworking\tAna').ok, false);
    assert.equal(pasteTabularTasksCommand(plan, 'Z1\tHuérfana\t2 h\tNOEXISTE\tFS\tworking\tAna').ok, false);
  });

  it('helpers de Gantt: franjas no laborables y flechas ortogonales solo sobre filas visibles', () => {
    const plan = basePlan();
    plan.dependencies = [{ id: 'd1', predecessorId: 't1', successorId: 't2', type: 'FS', lag: 0, basis: 'working' }];
    const sched = scheduleProfessional(plan);
    const xOf = (m: number) => ((m - plan.start) / 60) * 20;
    const bandsDay = computeNonWorkingBands(plan, 'day', plan.start, plan.start + 1440 * 3, xOf, 1440);
    assert.ok(bandsDay.length >= 2, 'Debe sombrear pausas y noches en escala diaria');
    const bandsWeek = computeNonWorkingBands(plan, 'week', plan.start, plan.start + 10080, xOf, 1000);
    assert.equal(bandsWeek.length, 0);

    const visibleMap = new Map([['t1', 0], ['t2', 1]]);
    const titles = new Map(plan.tasks.map((t) => [t.id, t.title]));
    const arrows = computeVisibleDependencyArrows(plan.dependencies, visibleMap, sched.byTask, 40, xOf, 1440, 't1', 'd1', titles);
    assert.equal(arrows.length, 1);
    assert.equal(arrows[0]!.selected, true);
    assert.equal(arrows[0]!.highlighted, true);
    assert.ok(arrows[0]!.path.startsWith('M '));

    // When t2 scrolls out of window, arrow is skipped cleanly
    const partial = computeVisibleDependencyArrows(plan.dependencies, new Map([['t1', 0]]), sched.byTask, 40, xOf, 1440, null, null, titles);
    assert.equal(partial.length, 0);
  });
});
