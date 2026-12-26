import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createBlankExerciseProject } from '../engine/demoData.js';
import {
  parsePastedActivityGrid,
  planTableReplacement,
  projectToActivityRows,
  validateAndBuildProjectFromRows,
} from '../engine/tabular.js';
import type { ChronosProject } from '../engine/types.js';

const blank = () => createBlankExerciseProject({ name: 'Ejercicio', startDate: '2026-11-02', dayMode: 'calendar' });
function build(text: string, base: ChronosProject = blank()) {
  const parsed = parsePastedActivityGrid(text);
  assert.equal(parsed.needsMapping, false, parsed.issues.map((issue) => issue.message).join(' | '));
  const result = validateAndBuildProjectFromRows(base, parsed.rows);
  assert.ok(result.ok, result.ok ? '' : result.issues.map((issue) => issue.message).join(' | '));
  return result;
}

const SYNONYMS = ['Predecesoras', 'Precedentes', 'Antecesoras', 'Precedencias', 'Anteriores', 'Actividad anterior',
  'Dependencias', 'Predecessors', 'Predecesores', 'Actividades precedentes', 'Depende de'];

it('A-02: todas las cabeceras españolas admitidas dan T = 12 (A3 → B4 → C5)', () => {
  for (const header of SYNONYMS) {
    const result = build([`Código\tTarea\tDuración\t${header}`, 'A\tUno\t3\t', 'B\tDos\t4\tA', 'C\tTres\t5\tB'].join('\n'));
    assert.equal(result.schedule.totalWorkingDays, 12, header);
    assert.equal(result.project.dependencies.length, 2, header);
  }
  const accents = build(['CÓDIGO;NOMBRE DE LA TAREA;DURACIÓN (días);PRECEDENTES', 'A;Uno;3;', 'B;Dos;4;A', 'C;Tres;5;B'].join('\n'));
  assert.equal(accents.schedule.totalWorkingDays, 12);
});

it('A-02: una columna con datos y cabecera no reconocida bloquea hasta asignarla; nunca da 5 días en silencio', () => {
  const text = ['Código\tTarea\tDuración\tLo que va antes', 'A\tUno\t3\t', 'B\tDos\t4\tA', 'C\tTres\t5\tB'].join('\n');
  const parsed = parsePastedActivityGrid(text);
  assert.equal(parsed.needsMapping, true);
  assert.ok(parsed.issues.some((issue) => /«Lo que va antes» contiene datos y no se reconoce/.test(issue.message)));
  const mapped = parsePastedActivityGrid(text, { mapping: { 3: 'predecessors' } });
  assert.equal(mapped.needsMapping, false);
  const result = validateAndBuildProjectFromRows(blank(), mapped.rows);
  assert.ok(result.ok && result.schedule.totalWorkingDays === 12);
  const ignored = parsePastedActivityGrid(text, { mapping: { 3: 'ignore' } });
  assert.equal(ignored.needsMapping, false, 'ignorar es una decisión explícita');
});

it('A-03: los códigos 0, NA, N/A, none, Unicode y con espacio se resuelven y sobreviven a la ida y vuelta', () => {
  for (const [a, b] of [['0', '1'], ['NA', 'NB'], ['N/A', 'X'], ['none', 'some'], ['Año1', 'Ñu2'], ['T 1', 'T 2']] as const) {
    const result = build(['Código\tTarea\tDuración\tPredecesoras', `${a}\tUno\t3\t`, `${b}\tDos\t4\t${a}`, `C\tTres\t5\t${b}`].join('\n'));
    assert.equal(result.schedule.totalWorkingDays, 12, a);
    const rows = projectToActivityRows(result.project);
    const again = validateAndBuildProjectFromRows(result.project, rows);
    assert.ok(again.ok);
    assert.deepEqual(again.project.dependencies, result.project.dependencies, `ida y vuelta sin edición (${a})`);
    assert.equal(again.schedule.totalWorkingDays, 12);
  }
  const reserved = build(['Código\tTarea\tDuración\tPredecesoras', 'NA\tUno\t3\t', 'B\tDos\t4\tNA'].join('\n'));
  assert.ok(reserved.warnings.some((warning) => /se ha interpretado como la actividad NA/.test(warning.message)));
  const none = build(['Código\tTarea\tDuración\tPredecesoras', 'A\tUno\t3\t-', 'B\tDos\t4\tninguna'].join('\n'));
  assert.equal(none.project.dependencies.length, 0, 'sin actividad con ese código, «-» y «ninguna» siguen significando ninguna');
});

it('A-15: CC = SS, CF = SF, nombres completos, y un tipo desconocido es un error visible', () => {
  const run = (type: string) => build(['Código\tTarea\tDuración\tPredecesoras\tTipo', 'A\tUno\t4\t\t', `B\tDos\t3\tA\t${type}`].join('\n'));
  assert.equal(run('CC').project.dependencies[0]!.type, 'SS');
  assert.equal(run('CC').schedule.totalWorkingDays, 4);
  assert.equal(run('CF').project.dependencies[0]!.type, 'SF');
  assert.equal(run('FC').project.dependencies[0]!.type, 'FS');
  assert.equal(run('FC').schedule.totalWorkingDays, 7);
  assert.equal(run('Fin-Fin').project.dependencies[0]!.type, 'FF');
  assert.equal(run('comienzo-comienzo').project.dependencies[0]!.type, 'SS');
  assert.equal(run('start-to-finish').project.dependencies[0]!.type, 'SF');
  const unknown = parsePastedActivityGrid(['Código\tTarea\tDuración\tPredecesoras\tTipo', 'A\tUno\t4\t\t', 'B\tDos\t3\tA\tZZ'].join('\n'));
  assert.ok(unknown.issues.some((issue) => issue.severity === 'error' && /desconocido «ZZ»/.test(issue.message)));
  const inline = validateAndBuildProjectFromRows(blank(), parsePastedActivityGrid(['Código\tTarea\tDuración\tPredecesoras', 'A\tUno\t4\t', 'B\tDos\t3\tA(CC+1)', 'C\tTres\t1\tA(ZZ)'].join('\n')).rows);
  assert.ok(!inline.ok && inline.issues.some((issue) => /Formato de dependencia inválido en "A\(ZZ\)"/.test(issue.message)));
});

it('A-43: comillas, saltos de línea en celdas, CSV, coma decimal y filas de datos que no son cabecera', () => {
  const quoted = build(['"Código";"Tarea";"Duración";"Predecesoras";"O";"M";"P"', 'A;"Redactar\nla memoria";3;;"2,5";3;"4,5"',
    'B;"Revisar; corregir";4;"A";3;4;5', 'C;Tres;5;"A, B";4;5;6'].join('\r\n'));
  assert.equal(quoted.project.tasks[0]!.title, 'Redactar la memoria');
  assert.equal(quoted.project.tasks[1]!.title, 'Revisar; corregir');
  assert.deepEqual(quoted.project.tasks[0]!.pert, { optimisticDays: 2.5, likelyDays: 3, pessimisticDays: 4.5 });
  assert.equal(quoted.project.dependencies.length, 3);
  const csv = build(['Código,Tarea,Duración,Predecesoras', 'A,Uno,3,', 'B,Dos,4,A', 'C,Tres,5,"A,B"'].join('\n'));
  assert.equal(csv.schedule.totalWorkingDays, 12);
  const noHeader = parsePastedActivityGrid(['A\tRedactar actividad\t3', 'B\tDiseñar tarea\t4'].join('\n'));
  assert.equal(noHeader.skippedHeader, false, '«Redactar actividad» es un dato, no una cabecera');
  assert.equal(noHeader.rows.length, 2);
  const ambiguous = parsePastedActivityGrid(['A|-|3', 'B|A|4', 'C|B|5'].join('\n'));
  assert.equal(ambiguous.needsMapping, true, 'A|-|3 no se lee en silencio como título «-»');
  const excelBlank = build(['Código\tTarea\tDuración\tPredecesoras\t\t', 'A\tUno\t3\t\t\t', 'B\tDos\t4\tA\t\t'].join('\n'));
  assert.equal(excelBlank.project.tasks.length, 2, 'columnas vacías finales de Excel');
});

it('A-14: reemplazar todas las actividades retira las antiguas con vista previa y da T = 5', () => {
  const first = build(['Código\tTarea\tDuración\tPredecesoras', 'X\tAntigua 1\t30\t', 'Y\tAntigua 2\t30\tX'].join('\n'));
  const pasted = parsePastedActivityGrid(['Código\tTarea\tDuración\tPredecesoras', 'A\tNueva 1\t2\t', 'B\tNueva 2\t3\tA'].join('\n'));
  const update = validateAndBuildProjectFromRows(first.project, pasted.rows);
  assert.ok(update.ok && update.project.tasks.length === 4 && update.schedule.totalWorkingDays === 60, 'actualizar conserva X e Y (visibles en la Tabla)');
  const plan = planTableReplacement(first.project, pasted.rows);
  assert.deepEqual(plan.removedTasks.map((task) => task.code).sort(), ['X', 'Y']);
  assert.equal(plan.removedDependencies, 1);
  const replaced = validateAndBuildProjectFromRows(first.project, pasted.rows, plan.removedTaskIds);
  assert.ok(replaced.ok);
  assert.equal(replaced.project.tasks.length, 2);
  assert.equal(replaced.schedule.totalWorkingDays, 5);
});

it('A-50: vaciar el responsable se respeta; un pegado sin columna de responsable lo conserva', () => {
  const base = build(['Código\tTarea\tDuración\tResponsable', 'A\tUno\t3\tAna'].join('\n')).project;
  const rows = projectToActivityRows(base);
  rows[0]!.ownerName = '';
  const emptied = validateAndBuildProjectFromRows(base, rows);
  assert.ok(emptied.ok && emptied.project.tasks[0]!.ownerName === '');
  const pasted = parsePastedActivityGrid(['Código\tTarea\tDuración', 'A\tUno renombrada\t3'].join('\n'));
  const kept = validateAndBuildProjectFromRows(base, pasted.rows);
  assert.ok(kept.ok && kept.project.tasks[0]!.ownerName === 'Ana' && kept.project.tasks[0]!.title === 'Uno renombrada');
  const pertBase = build(['Código\tTarea\tDuración\tO\tM\tP', 'A\tUno\t3\t2\t3\t5'].join('\n')).project;
  const noPert = validateAndBuildProjectFromRows(pertBase, parsePastedActivityGrid(['Código\tTarea\tDuración', 'A\tUno\t3'].join('\n')).rows);
  assert.ok(noPert.ok && noPert.project.tasks[0]!.pert !== null, 'sin columnas PERT no se borra la estimación');
});

it('robustez: filas ambiguas, tipo desconocido, hijo único borrado desde Tabla y año de 5 dígitos', async () => {
  const unknownType = parsePastedActivityGrid(['Código\tTarea\tDuración\tPredecesoras\tTipo', 'A\tUno\t5\t\tFS', 'B\tDos\t4\tA\tZZ'].join('\n'));
  const direct = validateAndBuildProjectFromRows(blank(), unknownType.rows);
  assert.ok(!direct.ok && direct.issues.some((issue) => /ZZ/.test(issue.message)), 'aunque se ignoren los avisos del pegado, ZZ no se convierte en FS');
  const ambiguous = parsePastedActivityGrid(['A\t-\t3', 'B\tA\t4', 'C\tB\t5'].join('\n'));
  assert.equal(validateAndBuildProjectFromRows(blank(), ambiguous.rows).ok, false, 'A|-|3 no produce T=5 en silencio');
  const { scheduleProject } = await import('../engine/scheduler.js');
  const wbs = { ...blank(), tasks: [] as ChronosProject['tasks'], dependencies: [] as ChronosProject['dependencies'] };
  const base = build(['Código\tTarea\tDuración', 'P\tResumen\t40', 'H1\tHijo\t2', 'Z\tOtra\t3'].join('\n')).project;
  wbs.tasks = base.tasks.map((task) => task.code === 'H1' ? { ...task, parentId: base.tasks[0]!.id } : task);
  const rows = projectToActivityRows(wbs).filter((row) => row.code !== 'H1');
  const child = wbs.tasks.find((task) => task.code === 'H1')!;
  const result = validateAndBuildProjectFromRows(wbs, rows, [child.id]);
  assert.ok(result.ok);
  assert.equal(result.project.tasks.find((task) => task.code === 'P')!.durationDays, 2, 'conserva la duración de resumen (2), no los 40 antiguos');
  assert.ok(result.warnings.some((warning) => /se queda sin subtareas/.test(warning.message)));
  const bad = { ...base, tasks: base.tasks.map((task, index) => index === 0 ? { ...task, constraintStartDate: '20266-01-01' } : task) };
  const schedule = scheduleProject(bad);
  assert.ok(schedule.conflicts.some((conflict) => conflict.id.startsWith('bad-constraint')), 'no lanza: avisa');
});
