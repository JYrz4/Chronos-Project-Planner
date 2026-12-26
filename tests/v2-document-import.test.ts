import assert from 'node:assert/strict';
import { it } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import {
  blankImportProject, buildDocumentProject, combineEvidence, extractDocument, mapDocumentTable, suggestHeader,
  suggestMapping, type DocumentTable, type ReviewEdit,
} from '../engine/document-import.js';
import { scheduleProject } from '../engine/scheduler.js';

const officeTypes = (part: string, type: string) => strToU8(
  `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/${part}" ContentType="application/vnd.openxmlformats-officedocument.${type}"/></Types>`);
const word = (body: string) => zipSync({
  '[Content_Types].xml': officeTypes('word/document.xml', 'wordprocessingml.document.main+xml'),
  'word/document.xml': strToU8(`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`),
});
const paragraph = (value: string, props = '') => `<w:p>${props}<w:r><w:t>${value}</w:t></w:r></w:p>`;
const cell = (address: string, value: string) => `<c r="${address}" t="inlineStr"><is><t>${value}</t></is></c>`;
const excelParts = () => ({
  '[Content_Types].xml': officeTypes('xl/workbook.xml', 'spreadsheetml.sheet.main+xml'),
  'xl/workbook.xml': strToU8('<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Plan" r:id="r1"/></sheets></workbook>'),
  'xl/_rels/workbook.xml.rels': strToU8('<Relationships><Relationship Id="r1" Target="worksheets/plan.xml"/></Relationships>'),
  'xl/styles.xml': strToU8('<styleSheet><cellXfs><xf numFmtId="0"/><xf numFmtId="9"/></cellXfs></styleSheet>'),
  'xl/worksheets/plan.xml': strToU8(`<worksheet><sheetData>
    <row r="2">${cell('A2', 'Plan de trabajo')}</row>
    <row r="5">${cell('A5', 'Código')}${cell('B5', 'Nombre de tarea')}${cell('C5', 'Duración')}${cell('D5', 'Avance')}${cell('E5', 'Fecha límite')}</row>
    <row r="8">${cell('A8', 'A')}${cell('B8', 'Diseño')}<c r="C8"><f>1+2</f><v>3</v></c><c r="D8" s="1"><v>0.25</v></c>${cell('E8', '25/11/2026')}</row>
    <row r="9">${cell('A9', 'B')}${cell('B9', 'Entrega')}<c r="C9"><f>2+2</f></c></row>
    </sheetData></worksheet>`),
});
const base = () => blankImportProject('Proyecto de prueba', '2026-11-02', 'professional');

function document(bytes: Uint8Array, name: string) {
  const result = extractDocument(bytes, name);
  assert.equal(result.kind, 'document');
  return result.document;
}

function map(table: DocumentTable) {
  const header = suggestHeader(table);
  const result = mapDocumentTable(table, header, suggestMapping(table, header));
  assert.deepEqual(result.errors, []);
  return result.evidence;
}

it('reconoce el libro por sus partes, conserva la celda real y distingue fórmulas, fechas y porcentajes', () => {
  const parsed = document(zipSync(excelParts()), 'material.bin');
  const table = parsed.tables[0]!;
  assert.equal(suggestHeader(table), 1);
  assert.match(table.rows[2]!.cells[2]!.source, /Plan, C8$/);
  assert.match(table.rows[2]!.cells[2]!.notice!, /almacenado/);
  assert.equal(table.rows[2]!.cells[3]!.value, '25%');
  const review = combineEvidence([map(table)]);
  assert.equal(review[1]!.initial.duration, undefined);
  const invalid = buildDocumentProject(base(), review, {});
  assert.ok('errors' in invalid && invalid.errors.some((error) => /fila 9/.test(error)));
  const edits: Record<string, ReviewEdit> = { [review[1]!.id]: { include: true, values: { duration: '0' } } };
  const result = buildDocumentProject(base(), review, edits);
  assert.ok('project' in result, JSON.stringify(result));
  assert.equal(result.project.tasks[0]!.deadlineDate, '2026-11-25');
  assert.equal(result.project.tasks[0]!.progress, 25);
  assert.equal(result.project.tasks[1]!.isMilestone, true);
  assert.match(result.project.tasks[0]!.notes, /Plan, C8/);
});

it('extrae tablas, encabezados, listas y las dos tareas explícitas de un Word, con enlace FS comprobable', () => {
  const table = (rows: string[][]) => '<w:tbl>' + rows.map((row) =>
    '<w:tr>' + row.map((value) => '<w:tc>' + paragraph(value) + '</w:tc>').join('') + '</w:tr>').join('') + '</w:tbl>';
  const parsed = document(word(
    paragraph('Fase de planificación', '<w:pPr><w:pStyle w:val="Heading1"/></w:pPr>') +
    paragraph('El análisis durará dos días. Después se realizará el diseño durante tres días.') +
    paragraph('Comprobar el resultado', '<w:pPr><w:numPr/></w:pPr>') +
    table([['Código', 'Tarea', 'Duración'], ['W', 'Validación', '1 día']]),
  ), 'plan.xlsx');
  assert.deepEqual(parsed.fragments.map((item) => item.kind), ['heading', 'paragraph', 'list']);
  const review = combineEvidence([map(parsed.tables[0]!), parsed.proposals]);
  const result = buildDocumentProject(base(), review, {});
  assert.ok('project' in result, JSON.stringify(result));
  const { project } = result;
  assert.deepEqual(project.tasks.map((task) => task.durationDays), [1, 2, 3]);
  assert.equal(project.dependencies[0]!.type, 'FS');
  assert.equal(project.dependencies[0]!.predecessorId, project.tasks[1]!.id);
  assert.equal(scheduleProject(project).totalWorkingDays, 5);
  assert.equal(project.tasks[1]!.ownerName, '');
});

it('reconoce tablas de Excel con nombre y conserva la coordenada original de la hoja', () => {
  const parsed = document(zipSync({
    ...excelParts(),
    'xl/worksheets/_rels/plan.xml.rels': strToU8('<Relationships><Relationship Id="t1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/table" Target="../tables/t1.xml"/></Relationships>'),
    'xl/tables/t1.xml': strToU8('<table name="Trabajo" displayName="Trabajo" ref="B5:E8"/>'),
  }), 'plan.xlsx');
  assert.equal(parsed.tables[0]!.defaultEnabled, false);
  const named = parsed.tables[1]!;
  assert.match(named.name, /Plan \/ Trabajo/);
  assert.equal(named.rows[1]!.cells[0]!.value, 'Diseño');
  assert.match(named.rows[1]!.cells[0]!.source, /B8$/);
  assert.equal(map(named).length, 1);
});

it('combina orígenes por código, exige resolver discrepancias y protege tareas existentes', () => {
  const a = document(strToU8('Código;Tarea;Duración\nA;Analizar;2'), 'a.csv');
  const b = document(strToU8('Código\tTarea\tDuración\tResponsable\nA\tAnalizar\t3\tEquipo'), 'b.tsv');
  const reviews = combineEvidence([map(a.tables[0]!), map(b.tables[0]!)]);
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0]!.initial.duration, undefined);
  assert.deepEqual(reviews[0]!.options.duration!.map((option) => option.source), ['a.csv, C2', 'b.tsv, C2']);
  assert.ok('errors' in buildDocumentProject(base(), reviews, {}));
  const edit = { [reviews[0]!.id]: { include: true, values: { duration: '2' } } };
  const result = buildDocumentProject(base(), reviews, edit);
  assert.ok('project' in result);
  assert.equal(result.project.tasks[0]!.ownerName, 'Equipo');
  const before = structuredClone(result.project);
  const invalid = buildDocumentProject(result.project, reviews, edit);
  assert.ok('errors' in invalid && invalid.errors.some((error) => /ya existe/.test(error)));
  assert.deepEqual(result.project, before);
});

it('mantiene coste ausente, asigna recursos explícitos y no interpreta horas como días', () => {
  const tasks = document(strToU8('Código;Tarea;Duración (horas);Recurso asignado;Asignación\nA;Montaje;8;Operación;50%'), 'plan.csv');
  const resources = document(strToU8('Recurso;Capacidad diaria;Coste horario\nOperación;8;'), 'equipo.csv');
  const combined = combineEvidence([map(tasks.tables[0]!), map(resources.tables[0]!)]);
  assert.ok('errors' in buildDocumentProject(base(), combined, {}));
  const accepted = buildDocumentProject(base(), combined, { [combined[0]!.id]: { include: true, values: { duration: '1' } } });
  assert.ok('project' in accepted, JSON.stringify(accepted));
  assert.equal(accepted.project.resources[0]!.userHourlyCost, null);
  assert.equal(accepted.project.assignments[0]!.allocationPct, 50);
});

it('rechaza documentos dañados, XML con declaraciones, ZIP sin formato Office y exceso descomprimido', () => {
  assert.throws(() => extractDocument(new Uint8Array([0x50, 0x4b, 3, 4]), 'dañado.docx'), /ZIP/);
  assert.throws(() => extractDocument(zipSync({ 'datos.txt': strToU8('informe') }), 'libro.xlsx'), /identifica/);
  const parts = excelParts();
  parts['xl/worksheets/plan.xml'] = strToU8('<!DOCTYPE worksheet><worksheet><sheetData/></worksheet>');
  assert.throws(() => extractDocument(zipSync(parts), 'libro.xlsx'), /DOCTYPE/);
  parts['xl/worksheets/plan.xml'] = new Uint8Array(24 * 1024 * 1024 + 1);
  assert.throws(() => extractDocument(zipSync(parts), 'libro.xlsx'), /descomprimidos/);
  assert.throws(() => extractDocument(strToU8('Tarea;Duración\n"sin cierre'), 'libro.csv'), /comillas sin cerrar/);
});

it('omitir la simulación estadística mantiene el cálculo decimal PERT y el calendario', () => {
  const doc = document(strToU8('Código;Tarea;O;M;P\nA;Construir;1;2;6'), 'pert.csv');
  const result = buildDocumentProject(base(), combineEvidence([map(doc.tables[0]!)]), {});
  assert.ok('project' in result);
  const full = scheduleProject(result.project);
  const preview = scheduleProject(result.project, { skipSimulation: true });
  assert.equal(full.projectEndDate, preview.projectEndDate);
  assert.deepEqual(full.pertSummary.network, preview.pertSummary.network);
  assert.ok(full.pertSummary.simulationSamples > 0);
  assert.equal(preview.pertSummary.simulationSamples, 0);
});
