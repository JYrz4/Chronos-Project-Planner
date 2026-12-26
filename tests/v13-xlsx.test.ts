import assert from 'node:assert/strict';
import { it } from 'node:test';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { buildDemoProjects, createQuickGanttProject } from '../engine/demoData.js';
import { scheduleProject } from '../engine/scheduler.js';
import { decodeXmlText, excelSerialToIso, exportProjectXlsx, importProjectXlsx, parseXml } from '../engine/xlsx.js';
import type { ChronosProject } from '../engine/types.js';
import { validateProjectPayload } from '../engine/validation.js';

function sample(): ChronosProject {
  const project = createQuickGanttProject('Diseño de puentes', '2026-11-02', [
    { title: 'Diseño', durationDays: 5, ownerName: 'Ana' }, { title: 'Revisión', durationDays: 2, ownerName: 'Íñigo' },
  ]);
  project.tasks[0]!.deadlineDate = '2026-11-30';
  return project;
}
const files = (project = sample()) => unzipSync(exportProjectXlsx(project, scheduleProject(project)));
const reimport = (parts: Record<string, Uint8Array>) => importProjectXlsx(zipSync(parts), 'x.xlsx');
const edit = (parts: Record<string, Uint8Array>, name: string, change: (xml: string) => string) => {
  parts[name] = strToU8(change(strFromU8(parts[name]!)));
  return parts;
};

it('A-19: las celdas vacías autocerradas con formato no desplazan la columna siguiente', () => {
  const parts = edit(files(), 'xl/worksheets/sheet1.xml', (xml) => xml.replace('<c r="M2"', '<c r="L2" s="1"/><c r="M2"').replace('<row r="2">', '<row r="2" spans="1:27"><c r="E2" s="3"/>'));
  const result = reimport(parts);
  assert.ok(result.ok, result.ok ? '' : result.errors.join(' | '));
  assert.equal(result.project.tasks[0]!.durationDays, 5);
  assert.equal(result.project.tasks[0]!.parentId, null);
  assert.equal(result.project.tasks[0]!.deadlineDate, '2026-11-30');
  assert.equal(result.project.tasks[0]!.constraintStartDate, null);
  const emptyRow = edit(files(), 'xl/worksheets/sheet2.xml', (xml) => xml.replace('</sheetData>', '<row r="9"/></sheetData>'));
  assert.ok(reimport(emptyRow).ok, 'una fila autocerrada vacía se ignora');
});

it('A-20: entidades numéricas decimales y hexadecimales; tildes y ñ intactas', () => {
  assert.equal(decodeXmlText('Dise&#241;o &#xF1; &amp; &#x1F4C5; &lt;b&gt;'), 'Diseño ñ & 📅 <b>');
  const parts = edit(files(), 'xl/worksheets/sheet1.xml', (xml) => xml.replace(/Diseño/g, 'Dise&#241;o').replace('Íñigo', '&#xCD;&#241;igo'));
  const result = reimport(parts);
  assert.ok(result.ok);
  assert.equal(result.project.tasks[0]!.title, 'Diseño');
  assert.equal(result.project.tasks[1]!.ownerName, 'Íñigo');
  const shared = files();
  shared['xl/sharedStrings.xml'] = strToU8('<?xml version="1.0"?><sst xmlns="x" count="1"><si><r><t>Tare</t></r><r><t xml:space="preserve">a ñ</t></r><rPh><t>fonética</t></rPh></si></sst>');
  edit(shared, 'xl/worksheets/sheet1.xml', (xml) => xml.replace(/<c r="C2" t="inlineStr"><is><t>[^<]*<\/t><\/is><\/c>/, '<c r="C2" t="s"><v>0</v></c>'));
  const fromShared = reimport(shared);
  assert.ok(fromShared.ok && fromShared.project.tasks[0]!.title === 'Tarea ñ', 'texto compartido con varias series y sin la fonética');
});

it('A-44: valores inválidos se rechazan con mensaje y el vacío se conserva', () => {
  const blankOwner = sample();
  blankOwner.tasks[0]!.ownerName = '';
  const owner = reimport(files(blankOwner));
  assert.ok(owner.ok && owner.project.tasks[0]!.ownerName === '', 'responsable vacío no se convierte en «Equipo»');
  const lag = reimport(edit(files(), 'xl/worksheets/sheet2.xml', (xml) => xml.replace(/<v>0<\/v>/, '<v>abc</v>')));
  assert.ok(!lag.ok && lag.errors.some((error) => /no es un número/.test(error)));
  const status = reimport(edit(files(), 'xl/worksheets/sheet1.xml', (xml) => xml.replace('not-started', 'Completada')));
  assert.ok(!status.ok && status.errors.some((error) => /estado: valor no admitido "Completada"/.test(error)));
  const milestone = reimport(edit(files(), 'xl/worksheets/sheet1.xml', (xml) => xml.replace('<t>NO</t>', '<t>quizá</t>')));
  assert.ok(!milestone.ok && milestone.errors.some((error) => /Hito/.test(error)));
});

it('A-44: hojas por nombre y relaciones del libro, no por posición', () => {
  const parts = files();
  const [one, two] = [parts['xl/worksheets/sheet1.xml']!, parts['xl/worksheets/sheet2.xml']!];
  parts['xl/worksheets/sheet1.xml'] = two;
  parts['xl/worksheets/sheet2.xml'] = one;
  edit(parts, 'xl/_rels/workbook.xml.rels', (xml) => xml.replace('worksheets/sheet1.xml', 'worksheets/TMP').replace('worksheets/sheet2.xml', 'worksheets/sheet1.xml').replace('worksheets/TMP', 'worksheets/sheet2.xml'));
  edit(parts, 'xl/workbook.xml', (xml) => xml.replace('<sheet name="Tareas" sheetId="1" r:id="rId1"/>\n    <sheet name="Dependencias" sheetId="2" r:id="rId2"/>',
    '<sheet name="Dependencias" sheetId="2" r:id="rId2"/>\n    <sheet name="Tareas" sheetId="1" r:id="rId1"/>'));
  const result = reimport(parts);
  assert.ok(result.ok, result.ok ? '' : result.errors.join(' | '));
  assert.equal(result.project.tasks.length, 2);
  assert.equal(result.project.dependencies.length, 1);
});

it('A-44: fechas nativas de Excel (sistemas 1900 y 1904) y formatos DD/MM/AAAA', () => {
  assert.equal(excelSerialToIso(46_326), '2026-10-31');
  assert.equal(excelSerialToIso(1), '1900-01-01');
  assert.equal(excelSerialToIso(61), '1900-03-01');
  assert.equal(excelSerialToIso(60), null);
  assert.equal(excelSerialToIso(44_865, true), '2026-11-01');
  const parts = edit(files(), 'xl/worksheets/sheet1.xml', (xml) => xml.replace('<c r="M2" t="inlineStr"><is><t>2026-11-30</t></is></c>', '<c r="M2" s="1"><v>46356</v></c>'));
  parts['xl/styles.xml'] = strToU8('<?xml version="1.0"?><styleSheet xmlns="x"><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>');
  const result = reimport(parts);
  assert.ok(result.ok, result.ok ? '' : result.errors.join(' | '));
  assert.equal(result.project.tasks[0]!.deadlineDate, '2026-11-30');
  const es = reimport(edit(files(), 'xl/worksheets/sheet1.xml', (xml) => xml.replace('<t>2026-11-30</t>', '<t>30/11/2026</t>')));
  assert.ok(es.ok && es.project.tasks[0]!.deadlineDate === '2026-11-30');
  const bad = reimport(edit(files(), 'xl/worksheets/sheet1.xml', (xml) => xml.replace('<t>2026-11-30</t>', '<t>el lunes</t>')));
  assert.ok(!bad.ok && bad.errors.some((error) => /fecha no reconocida/.test(error)));
});

it('B-01: un libro malformado y muy comprimible se rechaza en tiempo lineal; libros externos y DTD se rechazan', () => {
  for (const size of [128 * 1024, 512 * 1024]) {
    const parts = files();
    parts['xl/worksheets/sheet1.xml'] = strToU8('<worksheet><sheetData>' + '<row><c r="A1"><v>1'.repeat(size / 20));
    const started = performance.now();
    const result = importProjectXlsx(zipSync(parts, { level: 9 }));
    const elapsed = performance.now() - started;
    assert.equal(result.ok, false);
    assert.ok(elapsed < 1500, `${size}: ${elapsed.toFixed(0)} ms`);
  }
  const unclosed = files();
  unclosed['xl/worksheets/sheet1.xml'] = strToU8('<worksheet><sheetData><row><c r="A1" t="inlineStr"><is><t>' + 'x'.repeat(400_000));
  assert.equal(importProjectXlsx(zipSync(unclosed, { level: 9 })).ok, false);
  const linked = files();
  linked['xl/externalLinks/externalLink1.xml'] = strToU8('<externalLink/>');
  const external = importProjectXlsx(zipSync(linked));
  assert.ok(!external.ok && /libros externos/.test(external.errors[0]!));
  assert.throws(() => parseXml('<!DOCTYPE x [<!ENTITY a "aaaa">]><x>&a;</x>'), /DOCTYPE/);
  const budget = importProjectXlsx(exportProjectXlsx(sample(), scheduleProject(sample())), 'x', { budgetMs: -1 });
  assert.equal(budget.ok, false, 'el presupuesto de tiempo cancela la importación');
});

it('ida y vuelta XLSX de los ejemplos conserva tareas, dependencias, fechas y textos', () => {
  for (const project of buildDemoProjects()) {
    const result = importProjectXlsx(exportProjectXlsx(project, scheduleProject(project)), project.name);
    assert.ok(result.ok, `${project.name}: ${result.ok ? '' : result.errors.join(' | ')}`);
    assert.deepEqual(result.project.tasks.map((task) => [task.id, task.title, task.ownerName, task.durationDays, task.deadlineDate, task.parentId]),
      project.tasks.map((task) => [task.id, task.title, task.ownerName, task.durationDays, task.deadlineDate, task.parentId]));
    assert.deepEqual(result.project.dependencies, project.dependencies);
    const expected = validateProjectPayload(project);
    assert.ok(expected.ok);
    assert.deepEqual(result.project.calendar, expected.project.calendar);
  }
});
