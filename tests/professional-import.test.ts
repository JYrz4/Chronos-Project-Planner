import assert from 'node:assert/strict';
import { test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { combineEvidence, extractDocument, mapDocumentTable, suggestMapping } from '../engine/document-import.js';
import { createMinuteProject } from '../engine/professional-conversion.js';
import { buildMinuteDocumentProject } from '../engine/professional-import.js';
import { scheduleProfessional } from '../engine/professional-scheduler.js';

const start = '2026-03-02T08:00';
test('Minutos · Word propone horas, enlace explícito y horario con días por revisar', () => {
  const file = zipSync({
    '[Content_Types].xml': strToU8('<Types><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
    'word/document.xml': strToU8('<w:document xmlns:w="x"><w:body>' +
      ['El montaje requiere cuatro horas.', 'La revisión comienza después del montaje y dura dos horas.', 'El técnico trabaja de 08:00 a 14:00.']
        .map((text) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`).join('') + '</w:body></w:document>'),
  });
  const read = extractDocument(file, 'Preparación.docx');
  assert.equal(read.kind, 'document');
  const base = createMinuteProject('Montaje', start, 'UTC');
  const rows = combineEvidence([read.document.proposals], base);
  assert.equal(rows.length, 3);
  assert.deepEqual(combineEvidence([read.document.proposals]), []);
  const resource = rows.find((row) => row.resource)!;
  assert.match(JSON.stringify(buildMinuteDocumentProject(base, rows, {})), /Días laborables/);
  const edits = { [resource.id]: { include: true, values: { workdays: '1,2,3,4,5' } } };
  const imported = buildMinuteDocumentProject(base, rows, edits);
  assert.ok('project' in imported, JSON.stringify(imported));
  const plan = imported.project.professionalPlan!;
  assert.deepEqual(plan.tasks.map((task) => task.duration), [240, 120]);
  assert.equal(plan.dependencies[0].predecessorId, plan.tasks[0].id);
  assert.match(plan.tasks[0].source!, /Preparación.docx, párrafo 1/);
  assert.equal(plan.resources[0].calendarId, plan.calendars[1].id);
  assert.deepEqual(plan.calendars[1].week[1], [{ start: 480, end: 840 }]);
  assert.equal(scheduleProfessional(plan).finish, Date.UTC(2026, 2, 2, 15) / 60000);
});

test('Minutos · XLSX conserva cabecera de horas, minutos, restricción y procedencia', () => {
  const cells = (row: number, values: string[]) => `<row r="${row}">${values.map((value, i) =>
    `<c r="${String.fromCharCode(65 + i)}${row}" t="inlineStr"><is><t>${value}</t></is></c>`).join('')}</row>`;
  const book = zipSync({
    '[Content_Types].xml': strToU8('<Types><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>'),
    'xl/workbook.xml': strToU8('<workbook xmlns:r="x"><sheets><sheet name="Actividades" r:id="r1"/></sheets></workbook>'),
    'xl/_rels/workbook.xml.rels': strToU8('<Relationships><Relationship Id="r1" Target="worksheets/sheet.xml"/></Relationships>'),
    'xl/worksheets/sheet.xml': strToU8('<worksheet><sheetData>' +
      cells(1, ['Código', 'Tarea', 'Duración (horas)', 'Predecesoras', 'Restricción', 'Fecha de restricción']) +
      cells(2, ['A', 'Montaje', '4', '', 'MSO', '2026-03-02T08:00']) + cells(3, ['B', 'Revisión', '90 min', 'A']) +
      '</sheetData></worksheet>'),
  });
  const read = extractDocument(book, 'Montaje.xlsx');
  assert.equal(read.kind, 'document');
  const base = createMinuteProject('Montaje', start, 'UTC');
  const table = read.document.tables[0];
  const mapping = suggestMapping(table, 0);
  const mapped = mapDocumentTable(table, 0, mapping, true);
  assert.deepEqual(mapped.errors, []);
  const rows = combineEvidence([mapped.evidence], base);
  const imported = buildMinuteDocumentProject(base, rows, {});
  assert.ok('project' in imported, JSON.stringify(imported));
  assert.deepEqual(imported.project.professionalPlan!.tasks.map((task) => task.duration), [240, 90]);
  assert.match(imported.project.professionalPlan!.tasks[0].source!, /Montaje.xlsx · Actividades, C2/);
  assert.equal(mapDocumentTable(table, 0, mapping).evidence[0].values.duration?.value, '');
});
