import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { stripInvalidXmlChars } from './mspdi-xml.js';
import type { ChronosProject, ScheduleResult } from './types.js';
import { validateProjectPayload } from './validation.js';

export const MAX_XLSX_BYTES = 8 * 1024 * 1024;
const MAX_EXPANDED_BYTES = 24 * 1024 * 1024;
const MAX_ENTRIES = 256;
const MAX_ROWS = 15_000;
const MAX_COLUMNS = 256;
const MAX_TOKENS = 4_000_000;
const DEFAULT_BUDGET_MS = 8_000;

function xmlEsc(value: string | number): string {
  return stripInvalidXmlChars(String(value))
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function colLetter(idx: number): string {
  let n = idx + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function buildWorksheetXml(rows: Array<Array<string | number | null | undefined>>): string {
  const rowXml = rows
    .map((cells, rIdx) => {
      const rNum = rIdx + 1;
      const cellXml = cells
        .map((val, cIdx) => {
          if (val === null || val === undefined || val === '') return '';
          const ref = `${colLetter(cIdx)}${rNum}`;
          if (typeof val === 'number' && Number.isFinite(val)) {
            return `<c r="${ref}"><v>${val}</v></c>`;
          }
          return `<c r="${ref}" t="inlineStr"><is><t>${xmlEsc(String(val))}</t></is></c>`;
        })
        .filter(Boolean)
        .join('');
      return `<row r="${rNum}">${cellXml}</row>`;
    })
    .join('');

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>${rowXml}</sheetData>
</worksheet>`;
}

export function exportProjectXlsx(
  project: ChronosProject,
  schedule: ScheduleResult,
): Uint8Array {
  if (project.professionalPlan) throw new Error('El XLSX histórico usa días. Exporte el JSON del plan por minutos.');
  const phaseMap = new Map(project.phases.map((p) => [p.id, p.name]));
  const subjectMap = new Map(project.subjects.map((s) => [s.id, s.name]));

  const taskRows: Array<Array<string | number | null>> = [
    [
      'ID',
      'Codigo',
      'Titulo',
      'Fase',
      'PadreID',
      'DuracionDias',
      'EsfuerzoHoras',
      'ProgresoPct',
      'Estado',
      'Prioridad',
      'Hito',
      'InicioRestriccion',
      'FechaLimite',
      'Responsable',
      'RolRACI',
      'ColumnaKanban',
      'TipoAcademico',
      'Asignatura',
      'PERT_O',
      'PERT_M',
      'PERT_P',
      'InicioCPM',
      'FinCPM',
      'HolguraTotal',
      'Critica',
      'FaseID',
      'AsignaturaID',
    ],
    ...project.tasks.map((t) => {
      const s = schedule.scheduledById[t.id];
      return [
        t.id,
        t.code,
        t.title,
        phaseMap.get(t.phaseId) ?? t.phaseId,
        t.parentId ?? '',
        t.durationDays,
        t.effortHours,
        t.progress,
        t.status,
        t.priority,
        t.isMilestone ? 'SI' : 'NO',
        t.constraintStartDate ?? '',
        t.deadlineDate ?? '',
        t.ownerName,
        t.responsibilityRole,
        t.kanbanColumn,
        t.academicType,
        t.subjectId ? subjectMap.get(t.subjectId) ?? t.subjectId : '',
        t.pert?.optimisticDays ?? null,
        t.pert?.likelyDays ?? null,
        t.pert?.pessimisticDays ?? null,
        s?.startDate ?? '',
        s?.endDate ?? '',
        s?.totalFloatDays ?? 0,
        s?.isCritical ? 'SI' : 'NO',
        t.phaseId,
        t.subjectId ?? '',
      ];
    }),
  ];

  const depRows: Array<Array<string | number>> = [
    ['ID', 'PredecesoraID', 'SucesoraID', 'Tipo', 'AdelantoRetrasoDias'],
    ...project.dependencies.map((d) => [d.id, d.predecessorId, d.successorId, d.type, d.lagDays]),
  ];

  const resRows: Array<Array<string | number | null>> = [
    ['ID', 'Nombre', 'Rol', 'Tipo', 'CapacidadDiariaHoras', 'CosteHorarioUsuario', 'Color', 'NoDisponibilidad'],
    ...project.resources.map((r) => [
      r.id,
      r.name,
      r.role,
      r.kind,
      r.dailyCapacityHours,
      r.userHourlyCost,
      r.colorTag,
      r.unavailableDates.join(','),
    ]),
  ];

  const projectRows = [
    ['chronos-xlsx/v1', JSON.stringify({
      name: project.name, code: project.code, category: project.category, status: project.status, modelVersion: project.modelVersion,
      objective: project.objective, description: project.description, startDate: project.startDate,
      dayMode: project.calendar.dayMode, workingDays: project.calendar.workingDays, hoursPerDay: project.calendar.hoursPerDay,
    })],
    ...project.calendar.holidays.map((item) => ['festivo', JSON.stringify(item)]),
    ...project.phases.map((item) => ['fase', JSON.stringify(item)]),
    ...project.subjects.map((item) => ['asignatura', JSON.stringify(item)]),
    ...project.assignments.map((item) => ['asignación', JSON.stringify(item)]),
  ];

  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet3.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet4.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>`,
    ),
    '_rels/.rels': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`,
    ),
    'xl/workbook.xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Tareas" sheetId="1" r:id="rId1"/>
    <sheet name="Dependencias" sheetId="2" r:id="rId2"/>
    <sheet name="Recursos" sheetId="3" r:id="rId3"/>
    <sheet name="Proyecto" sheetId="4" r:id="rId4"/>
  </sheets>
</workbook>`,
    ),
    'xl/_rels/workbook.xml.rels': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet3.xml"/>
  <Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet4.xml"/>
</Relationships>`,
    ),
    'xl/worksheets/sheet1.xml': strToU8(buildWorksheetXml(taskRows)),
    'xl/worksheets/sheet2.xml': strToU8(buildWorksheetXml(depRows)),
    'xl/worksheets/sheet3.xml': strToU8(buildWorksheetXml(resRows)),
    'xl/worksheets/sheet4.xml': strToU8(buildWorksheetXml(projectRows)),
  };

  return zipSync(files, { level: 6 });
}

// ---------------------------------------------------------------- reading (A-19, A-20, A-44, B-01)

/** Thrown when an import exceeds its token or time budget; the caller reports it instead of freezing. */
export class XlsxBudgetError extends Error {}

interface Budget { tokens: number; deadline: number }

function spend(budget: Budget, amount = 1): void {
  budget.tokens -= amount;
  if (budget.tokens < 0) throw new XlsxBudgetError('El libro es demasiado complejo para importarlo de forma segura.');
  if ((budget.tokens & 0x3fff) === 0 && Date.now() > budget.deadline) {
    throw new XlsxBudgetError('La importación del libro superó el tiempo máximo y se canceló.');
  }
}

/** Decodes the five named XML entities plus decimal (&#241;) and hexadecimal (&#xF1;) references. */
export function decodeXmlText(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|lt|gt|amp|quot|apos);/g, (whole, entity: string) => {
    if (entity[0] === '#') {
      const code = entity[1] === 'x' || entity[1] === 'X' ? Number.parseInt(entity.slice(2), 16) : Number.parseInt(entity.slice(1), 10);
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : whole;
    }
    return { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }[entity] ?? whole;
  });
}

export interface XmlElement { name: string; attrs: Record<string, string>; children: XmlNode[] }
export type XmlNode = XmlElement | string;

/**
 * Small, linear XML reader (one pass, no backtracking) sufficient for OOXML parts: elements, attributes,
 * self-closing tags, text, CDATA, comments and processing instructions. DTDs are rejected (no entity expansion).
 */
export function parseXml(xml: string, budget: Budget = { tokens: MAX_TOKENS, deadline: Date.now() + DEFAULT_BUDGET_MS }): XmlElement {
  if (Date.now() > budget.deadline) throw new XlsxBudgetError('La importación del libro superó el tiempo máximo y se canceló.');
  const root: XmlElement = { name: '#document', attrs: {}, children: [] };
  const stack: XmlElement[] = [root];
  let i = 0;
  const n = xml.length;
  const fail = (message: string): never => { throw new Error(`XML no válido: ${message}.`); };
  while (i < n) {
    spend(budget);
    const lt = xml.indexOf('<', i);
    if (lt < 0) { if (xml.slice(i).trim()) stack[stack.length - 1]!.children.push(decodeXmlText(xml.slice(i))); break; }
    if (lt > i) stack[stack.length - 1]!.children.push(decodeXmlText(xml.slice(i, lt)));
    if (xml.startsWith('<?', lt)) { const end = xml.indexOf('?>', lt + 2); if (end < 0) fail('instrucción sin cerrar'); i = end + 2; continue; }
    if (xml.startsWith('<!--', lt)) { const end = xml.indexOf('-->', lt + 4); if (end < 0) fail('comentario sin cerrar'); i = end + 3; continue; }
    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      if (end < 0) fail('CDATA sin cerrar');
      stack[stack.length - 1]!.children.push(xml.slice(lt + 9, end));
      i = end + 3;
      continue;
    }
    if (xml.startsWith('<!', lt)) fail('las declaraciones DOCTYPE no se admiten');
    if (xml[lt + 1] === '/') {
      const end = xml.indexOf('>', lt + 2);
      if (end < 0) fail('etiqueta de cierre sin terminar');
      const name = xml.slice(lt + 2, end).trim();
      const open = stack.pop();
      if (!open || open === root || open.name !== name) fail(`cierre inesperado </${name}>`);
      i = end + 1;
      continue;
    }
    // Start tag: name, then attributes with quoted values; '>' inside quotes is allowed.
    let j = lt + 1;
    while (j < n && !/[\s/>]/.test(xml[j]!)) j++;
    const name = xml.slice(lt + 1, j);
    if (!name) fail('etiqueta sin nombre');
    const attrs: Record<string, string> = Object.create(null) as Record<string, string>;
    let selfClosing = false;
    for (;;) {
      while (j < n && /\s/.test(xml[j]!)) j++;
      if (j >= n) fail(`etiqueta <${name}> sin cerrar`);
      if (xml[j] === '>') { j++; break; }
      if (xml[j] === '/' && xml[j + 1] === '>') { selfClosing = true; j += 2; break; }
      const eq = xml.indexOf('=', j);
      if (eq < 0) fail(`atributo sin valor en <${name}>`);
      const key = xml.slice(j, eq).trim();
      let k = eq + 1;
      while (k < n && /\s/.test(xml[k]!)) k++;
      const quote = xml[k];
      if (quote !== '"' && quote !== "'") fail(`atributo sin comillas en <${name}>`);
      const close = xml.indexOf(quote!, k + 1);
      if (close < 0) fail(`atributo sin cerrar en <${name}>`);
      attrs[key] = decodeXmlText(xml.slice(k + 1, close));
      spend(budget);
      j = close + 1;
    }
    const element: XmlElement = { name, attrs, children: [] };
    stack[stack.length - 1]!.children.push(element);
    if (!selfClosing) {
      if (stack.length > 64) fail('anidamiento excesivo');
      stack.push(element);
    }
    i = j;
  }
  if (stack.length !== 1) fail(`etiqueta <${stack[stack.length - 1]!.name}> sin cerrar`);
  return root;
}

export const local = (name: string) => name.slice(name.indexOf(':') + 1);
export function childElements(element: XmlElement, name?: string): XmlElement[] {
  return element.children.filter((child): child is XmlElement => typeof child !== 'string' && (!name || local(child.name) === name));
}
export function firstElement(element: XmlElement | undefined, name: string): XmlElement | undefined {
  return element ? childElements(element, name)[0] : undefined;
}
export function textOf(element: XmlElement | undefined): string {
  if (!element) return '';
  return element.children.map((child) => typeof child === 'string' ? child : textOf(child)).join('');
}
/** Text of a shared or inline string: only <t> runs count (phonetic <rPh> hints are excluded). */
function richText(element: XmlElement | undefined): string {
  if (!element) return '';
  return childElements(element).map((child) => local(child.name) === 't' ? textOf(child)
    : local(child.name) === 'r' ? textOf(firstElement(child, 't')) : '').join('');
}

function colRefToIndex(ref: string): number {
  const letters = /^[A-Za-z]{1,3}/.exec(ref)?.[0]?.toUpperCase() ?? '';
  let col = 0;
  for (let i = 0; i < letters.length; i++) col = col * 26 + (letters.charCodeAt(i) - 64);
  return col - 1;
}

const BUILTIN_DATE_FORMATS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 30, 36, 45, 46, 47, 50, 57]);
export interface SheetCell { value: string; numeric: boolean; date: boolean; percent?: boolean; ref?: string; notice?: string }
type SheetRow = SheetCell[] & { number?: number };

function numberStyles(stylesXml: string | undefined, budget: Budget): Map<number, 'date' | 'percent'> {
  const styles = new Map<number, 'date' | 'percent'>();
  if (!stylesXml) return styles;
  const doc = parseXml(stylesXml, budget);
  const sheet = firstElement(doc, 'styleSheet');
  const custom = new Map(childElements(firstElement(sheet, 'numFmts') ?? { name: '', attrs: {}, children: [] }, 'numFmt')
    .map((fmt) => [Number(fmt.attrs.numFmtId), fmt.attrs.formatCode ?? '']));
  childElements(firstElement(sheet, 'cellXfs') ?? { name: '', attrs: {}, children: [] }, 'xf').forEach((xf, index) => {
    const id = Number(xf.attrs.numFmtId ?? 0);
    const code = (custom.get(id) ?? '').replace(/"[^"]*"|\[[^\]]*\]|\\./g, '').toLowerCase();
    if (BUILTIN_DATE_FORMATS.has(id) || (/[dy]/.test(code) && !/h|s/.test(code.replace(/mm/g, '')))) styles.set(index, 'date');
    else if (id === 9 || id === 10 || code.includes('%')) styles.set(index, 'percent');
  });
  return styles;
}

function readSheet(xml: string, shared: string[], styles: Map<number, 'date' | 'percent'>, budget: Budget, review = false): SheetRow[] {
  const doc = parseXml(xml, budget);
  const data = firstElement(firstElement(doc, 'worksheet'), 'sheetData');
  if (!data) throw new Error('La hoja de Excel no tiene una estructura válida.');
  const rows: SheetRow[] = [];
  let number = 0;
  let cellsRead = 0;
  let characters = 0;
  for (const row of data ? childElements(data, 'row') : []) {
    if (rows.length >= MAX_ROWS) throw new Error('La hoja supera el límite de filas.');
    number = row.attrs.r ? Number(row.attrs.r) : number + 1;
    if (!Number.isInteger(number) || number < 1 || number > 1_048_576) throw new Error('Número de fila XLSX inválido.');
    const cells: SheetCell[] = [];
    let next = 0;
    for (const cell of childElements(row, 'c')) {
      spend(budget);
      const index = cell.attrs.r ? colRefToIndex(cell.attrs.r) : next;
      if (!Number.isInteger(index) || index < 0 || index >= MAX_COLUMNS) throw new Error('La hoja supera el límite de columnas.');
      next = index + 1;
      if (++cellsRead > 150_000) throw new Error('La hoja supera el límite de celdas.');
      const formula = Boolean(firstElement(cell, 'f'));
      if (formula && !review) throw new Error('Importe valores de celda en lugar de fórmulas.');
      const type = cell.attrs.t ?? 'n';
      const v = textOf(firstElement(cell, 'v'));
      let value = '';
      let numeric = false;
      if (type === 'inlineStr') value = richText(firstElement(cell, 'is'));
      else if (type === 's' && v !== '') {
        const idx = Number(v);
        if (!Number.isInteger(idx) || idx < 0 || idx >= shared.length) throw new Error('Referencia a un texto compartido inexistente.');
        value = shared[idx]!;
      } else if (type === 'e') {
        if (!review) throw new Error(`La celda ${cell.attrs.r ?? ''} contiene un error de Excel (${v}).`);
      }
      else { value = v; numeric = type === 'n' && v !== ''; }
      const notice = type === 'e' ? 'Error de Excel; introduzca un valor revisado.'
        : formula ? (value ? 'Resultado almacenado de una fórmula; compruebe su vigencia.' : 'Fórmula sin resultado almacenado.') : undefined;
      characters += value.length;
      if (characters > MAX_EXPANDED_BYTES) throw new Error('Los valores de la hoja superan el límite de texto.');
      const style = styles.get(Number(cell.attrs.s ?? -1));
      cells[index] = { value, numeric, date: numeric && style === 'date', percent: numeric && style === 'percent',
        ref: `${colLetter(index)}${number}`, notice };
    }
    if (cells.some((cell) => cell && (cell.value !== '' || cell.notice))) {
      const rowCells = Array.from({ length: cells.length }, (_, k) => cells[k] ?? { value: '', numeric: false, date: false }) as SheetRow;
      rowCells.number = number;
      rows.push(rowCells);
    }
  }
  return rows;
}

/** Excel serial → ISO date in the 1900 (with the historical 29-Feb-1900 slot) or 1904 system. */
export function excelSerialToIso(serial: number, date1904 = false): string | null {
  if (!Number.isFinite(serial) || serial < (date1904 ? 0 : 1) || serial > (date1904 ? 2_957_003 : 2_958_465)) return null;
  const day = Math.floor(serial);
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : day >= 61 ? Date.UTC(1899, 11, 30) : Date.UTC(1899, 11, 31);
  if (!date1904 && day === 60) return null;              // 1900-02-29 does not exist
  return new Date(epoch + day * 86_400_000).toISOString().slice(0, 10);
}

const norm = (text: string) => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[\s_-]+/g, '');

type XlsxImport = { ok: true; project: ChronosProject } | { ok: false; errors: string[] };

export function importProjectXlsx(bytes: Uint8Array, projectName = 'Proyecto importado desde Excel', options: { budgetMs?: number } = {}): XlsxImport {
  try { return readProjectXlsx(bytes, projectName, { tokens: MAX_TOKENS, deadline: Date.now() + (options.budgetMs ?? DEFAULT_BUDGET_MS) }); }
  catch (error) { return { ok: false, errors: [error instanceof Error ? error.message : 'El libro no es válido.'] }; }
}

const workbookPart = (name: string) => name === 'xl/workbook.xml' || name === 'xl/_rels/workbook.xml.rels' ||
  name === 'xl/sharedStrings.xml' || name === 'xl/styles.xml' || /^xl\/worksheets\/[^/]+\.xml$/.test(name);
const tablePart = (name: string) => /^xl\/(?:tables\/[^/]+\.xml|worksheets\/_rels\/[^/]+\.xml\.rels)$/.test(name);

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value;
});

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ byte) & 0xff]!;
  return (crc ^ 0xffffffff) >>> 0;
}

function zipChecks(bytes: Uint8Array): { crc: number; size: number }[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u32 = (offset: number) => view.getUint32(offset, true);
  const u16 = (offset: number) => view.getUint16(offset, true);
  let end = bytes.length - 22;
  const invalid = () => { throw new Error('El directorio ZIP de Office está dañado o usa una extensión no admitida.'); };
  while (end >= Math.max(0, bytes.length - 65_557) && u32(end) !== 0x06054b50) end--;
  if (end < Math.max(0, bytes.length - 65_557) || end + 22 + u16(end + 20) !== bytes.length) return invalid();
  const count = u16(end + 10);
  if (count > MAX_ENTRIES) throw new Error('El libro contiene demasiadas entradas ZIP.');
  if (u16(end + 4) || u16(end + 6) || u16(end + 8) !== count) return invalid();
  let cursor = u32(end + 16);
  if (cursor + u32(end + 12) !== end) return invalid();
  const records = [];
  for (let index = 0; index < count; index++) {
    if (cursor + 46 > end || u32(cursor) !== 0x02014b50 || u16(cursor + 8) & 1 || u16(cursor + 34)) return invalid();
    const offset = u32(cursor + 42);
    const compressed = u32(cursor + 20);
    if (offset + 30 > cursor || u32(offset) !== 0x04034b50) return invalid();
    const start = offset + 30 + u16(offset + 26) + u16(offset + 28);
    if (start + compressed > cursor) return invalid();
    records.push({ crc: u32(cursor + 16), size: u32(cursor + 24) });
    cursor += 46 + u16(cursor + 28) + u16(cursor + 30) + u16(cursor + 32);
  }
  if (cursor !== end) return invalid();
  return records;
}

function readOfficeArchive(bytes: Uint8Array, wanted: (name: string) => boolean): Record<string, Uint8Array> {
  if (bytes.byteLength < 22 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) throw new Error('El archivo no contiene un ZIP de Office válido.');
  if (bytes.byteLength > MAX_XLSX_BYTES) throw new Error('El archivo supera 8 MiB en formato comprimido.');
  let expanded = 0;
  const records = zipChecks(bytes);
  const extracted = new Map<string, { crc: number; size: number }>();
  const seen = new Set<string>();
  const archive = unzipSync(bytes, { filter: (entry) => {
    if (seen.has(entry.name)) throw new Error('El libro contiene entradas ZIP duplicadas.');
    const record = records[seen.size];
    if (!record) throw new Error('El número de entradas ZIP no coincide con su directorio.');
    seen.add(entry.name);
    if (seen.size > MAX_ENTRIES) throw new Error('El libro contiene demasiadas entradas ZIP.');
    if (/vbaProject\.bin$/i.test(entry.name)) throw new Error('El archivo contiene macros. Guárdelo sin macros y vuelva a intentarlo.');
    if (entry.name.startsWith('xl/externalLinks/')) throw new Error('El libro enlaza con libros externos; guárdelo sin vínculos externos e impórtelo de nuevo.');
    if (!wanted(entry.name) && entry.name !== '[Content_Types].xml') return false;
    expanded += Math.max(entry.originalSize, entry.compression === 0 ? entry.size : 0);
    if (expanded > MAX_EXPANDED_BYTES) throw new Error('El contenido de Office supera 24 MiB descomprimidos.');
    extracted.set(entry.name, record);
    return true;
  } });
  for (const [name, record] of extracted) {
    const contents = archive[name];
    if (!contents || contents.length !== record.size || crc32(contents) !== record.crc) throw new Error(`La parte de Office «${name}» está dañada.`);
  }
  return archive;
}

function openWorkbook(archive: Record<string, Uint8Array>, budget: Budget) {

  const part = (name: string) => archive[name] ? strFromU8(archive[name]!) : undefined;
  const workbookXml = part('xl/workbook.xml');
  if (!workbookXml) throw new Error('El archivo no contiene un libro de Excel (xl/workbook.xml).');
  const workbook = firstElement(parseXml(workbookXml, budget), 'workbook');
  const date1904 = ['1', 'true'].includes(firstElement(workbook, 'workbookPr')?.attrs.date1904 ?? '');
  const rels = new Map<string, string>();
  const relsXml = part('xl/_rels/workbook.xml.rels');
  if (relsXml) {
    for (const rel of childElements(firstElement(parseXml(relsXml, budget), 'Relationships') ?? { name: '', attrs: {}, children: [] }, 'Relationship')) {
      if (rel.attrs.TargetMode === 'External') continue;
      const target = (rel.attrs.Target ?? '').replace(/^\//, '');
      rels.set(rel.attrs.Id ?? '', target.startsWith('xl/') ? target : `xl/${target}`);
    }
  }
  const sheets = childElements(firstElement(workbook, 'sheets') ?? { name: '', attrs: {}, children: [] }, 'sheet').map((sheet) => ({
    name: sheet.attrs.name ?? '',
    file: rels.get(Object.entries(sheet.attrs).find(([key]) => local(key) === 'id')?.[1] ?? '') ?? '',
  })).filter((sheet) => archive[sheet.file]);
  if (!sheets.length) throw new Error('El libro no contiene hojas legibles.');
  const shared = (() => {
    const xml = part('xl/sharedStrings.xml');
    if (!xml) return [] as string[];
    const sst = firstElement(parseXml(xml, budget), 'sst');
    return childElements(sst ?? { name: '', attrs: {}, children: [] }, 'si').map(richText);
  })();
  const styles = numberStyles(part('xl/styles.xml'), budget);
  const load = (sheet: { file: string } | undefined, review = false) => sheet ? readSheet(part(sheet.file)!, shared, styles, budget, review) : [];
  const tables = (sheet: { file: string }) => {
    const sheetFile = sheet.file.slice('xl/worksheets/'.length);
    const relationshipsXml = part(`xl/worksheets/_rels/${sheetFile}.rels`);
    if (!relationshipsXml) return [];
    const relationships = firstElement(parseXml(relationshipsXml, budget), 'Relationships');
    const definitions = relationships ? childElements(relationships, 'Relationship') : [];
    return definitions.flatMap((rel) => {
      if (rel.attrs.TargetMode === 'External' || !rel.attrs.Type?.endsWith('/table')) return [];
      const target = /^(?:\.\.\/|\/xl\/)tables\/([^/]+\.xml)$/.exec(rel.attrs.Target ?? '');
      const xml = target ? part(`xl/tables/${target[1]}`) : undefined;
      if (!xml) throw new Error('Falta una tabla declarada en la hoja.');
      const table = firstElement(parseXml(xml, budget), 'table');
      const range = /^([A-Z]{1,3})(\d+):([A-Z]{1,3})(\d+)$/.exec(table?.attrs.ref ?? '');
      if (!table || !range) throw new Error('Una tabla de Excel tiene un rango no válido.');
      const firstCol = colRefToIndex(range[1]!);
      const lastCol = colRefToIndex(range[3]!);
      const firstRow = Number(range[2]);
      const lastRow = Number(range[4]) - (table.attrs.totalsRowCount === '1' ? 1 : 0);
      if (firstCol < 0 || lastCol < firstCol || lastCol >= MAX_COLUMNS || firstRow < 1 || lastRow < firstRow || lastRow > 1_048_576) {
        throw new Error('Una tabla de Excel está fuera del rango admitido.');
      }
      return [{ name: table.attrs.displayName || table.attrs.name || table.attrs.ref!, firstCol, lastCol, firstRow, lastRow }];
    });
  };
  return { sheets, load, date1904, tables };
}

export function reviewOffice(bytes: Uint8Array, name: string) {
  const budget = { tokens: MAX_TOKENS, deadline: Date.now() + DEFAULT_BUDGET_MS };
  const archive = readOfficeArchive(bytes, (part) => workbookPart(part) || tablePart(part) || part === 'word/document.xml' || part === 'word/styles.xml');
  const manifest = archive['[Content_Types].xml'];
  const types = manifest ? firstElement(parseXml(strFromU8(manifest), budget), 'Types') : undefined;
  const parts = types ? childElements(types, 'Override') : [];
  const has = (part: string, type: string) => Boolean(archive[part]) && parts.some(
    (o) => o.attrs.PartName === '/' + part && o.attrs.ContentType === `application/vnd.openxmlformats-officedocument.${type}`);
  const excel = has('xl/workbook.xml', 'spreadsheetml.sheet.main+xml');
  const word = has('word/document.xml', 'wordprocessingml.document.main+xml');
  if (excel === word) throw new Error('El ZIP no identifica inequívocamente un libro XLSX o un documento DOCX sin macros.');
  if (word) {
    const read = (part: string) => archive[part] ? parseXml(strFromU8(archive[part]), budget) : undefined;
    const document = firstElement(read('word/document.xml'), 'document');
    const body = firstElement(document, 'body');
    if (!body) throw new Error('El documento Word no contiene un cuerpo válido.');
    return { kind: 'docx' as const, body, styles: firstElement(read('word/styles.xml'), 'styles') };
  }
  const workbook = openWorkbook(archive, budget);
  const metadata = workbook.sheets.find((s) => ['proyecto', 'project'].includes(norm(s.name)));
  if (workbook.load(metadata, true)[0]?.[0]?.value === 'chronos-xlsx/v1') {
    const result = readProjectXlsx(bytes, name, budget, workbook);
    if (!result.ok) throw new Error(result.errors.slice(0, 6).join(' '));
    return { kind: 'chronos-xlsx' as const, project: result.project };
  }
  let cells = 0;
  let characters = 0;
  const sheets = workbook.sheets.flatMap((sheet) => {
    const track = (row: SheetCell[], number: number) => {
      cells += row.length;
      if (cells > 170_000) throw new Error('El libro supera el límite de celdas para revisión.');
      for (const cell of row) characters += cell.value.length;
      if (characters > MAX_EXPANDED_BYTES) throw new Error('Los valores del libro superan el límite de texto.');
      return { number, cells: row };
    };
    const rows = workbook.load(sheet, true).map((row) => track(row, row.number!));
    const named = workbook.tables(sheet).map((table) => ({
      name: `${sheet.name} / ${table.name}`,
      defaultEnabled: true,
      rows: rows.filter((row) => row.number >= table.firstRow && row.number <= table.lastRow).map(({ number, cells }) => track(
        Array.from({ length: table.lastCol - table.firstCol + 1 }, (_, index) => {
          const col = index + table.firstCol;
          const cell = cells[col];
          return cell?.ref ? cell : { value: '', date: false, numeric: false, ref: `${colLetter(col)}${number}` };
        }), number)),
    }));
    return [{ name: sheet.name, rows, defaultEnabled: named.length === 0 }, ...named];
  });
  return { kind: 'xlsx' as const, sheets, date1904: workbook.date1904 };
}

function readProjectXlsx(bytes: Uint8Array, projectName: string, budget: Budget, opened?: ReturnType<typeof openWorkbook>): XlsxImport {
  const { sheets, load, date1904 } = opened ?? openWorkbook(readOfficeArchive(bytes, workbookPart), budget);
  const byName = (...names: string[]) => sheets.find((sheet) => names.some((name) => norm(sheet.name) === norm(name)));
  const taskSheet = byName('Tareas', 'Tasks', 'Actividades') ?? sheets[0]!;
  const taskTable = load(taskSheet);
  if (!taskTable.length) return { ok: false, errors: [`La hoja «${taskSheet.name}» debe incluir su cabecera.`] };
  const metaRows = load(byName('Proyecto', 'Project'));
  const errors: string[] = [];
  let metadata: Record<string, unknown> | null = null;
  if (metaRows[0]?.[0]?.value === 'chronos-xlsx/v1') {
    try { metadata = JSON.parse(metaRows[0][1]?.value ?? '{}') as Record<string, unknown>; }
    catch { throw new Error('Los metadatos de la hoja Proyecto no son válidos.'); }
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) throw new Error('Los metadatos de proyecto no son válidos.');
  }
  const metaItems = (key: string) => metadata ? metaRows.slice(1).filter((row) => row[0]?.value === key).map((row) => {
    try { return JSON.parse(row[1]?.value ?? 'null') as unknown; }
    catch { errors.push(`Hoja Proyecto: entrada «${key}» no válida.`); return null; }
  }) : [];

  const columns = (table: SheetCell[][], aliases: Record<string, string[]>) => {
    const header = table[0]!.map((cell) => norm(cell.value));
    return Object.fromEntries(Object.entries(aliases).map(([key, names]) => [key, header.findIndex((h) => names.some((name) => norm(name) === h))]));
  };
  const reader = (sheetName: string, table: SheetCell[][], aliases: Record<string, string[]>) => {
    const index = columns(table, aliases);
    return (row: SheetCell[], line: number) => {
      const raw = (key: string) => index[key]! >= 0 ? row[index[key]!] : undefined;
      const text = (key: string) => (raw(key)?.value ?? '').trim();
      const num = (key: string): number | undefined => {
        const value = text(key);
        if (value === '') return undefined;
        const parsed = Number(value.replace(',', '.'));
        if (!Number.isFinite(parsed)) errors.push(`Hoja ${sheetName}, fila ${line}: «${value}» no es un número (${key}).`);
        return parsed;
      };
      const date = (key: string): string | null => {
        const cell = raw(key);
        const value = (cell?.value ?? '').trim();
        if (!value) return null;
        if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
        if (cell?.numeric && /^\d+(\.\d+)?$/.test(value)) {
          const iso = excelSerialToIso(Number(value), date1904);
          if (iso) return iso;
        }
        const es = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(value);
        if (es) return `${es[3]}-${es[2]!.padStart(2, '0')}-${es[1]!.padStart(2, '0')}`;
        errors.push(`Hoja ${sheetName}, fila ${line}: fecha no reconocida «${value}» (${key}). Use AAAA-MM-DD, DD/MM/AAAA o una fecha de Excel.`);
        return null;
      };
      return { text, num, date, has: (key: string) => index[key]! >= 0 };
    };
  };

  const taskCol = reader(taskSheet.name, taskTable, {
    id: ['ID'], code: ['Codigo', 'Código', 'Code'], title: ['Titulo', 'Título', 'Tarea', 'Nombre', 'Task'], phase: ['Fase'],
    parent: ['PadreID'], duration: ['DuracionDias', 'Duración', 'Duracion'], effort: ['EsfuerzoHoras'], progress: ['ProgresoPct', 'Progreso'],
    status: ['Estado'], priority: ['Prioridad'], milestone: ['Hito'], constraint: ['InicioRestriccion', 'Inicio mínimo'],
    deadline: ['FechaLimite', 'Fecha límite'], owner: ['Responsable'], raci: ['RolRACI'], kanban: ['ColumnaKanban'],
    academic: ['TipoAcademico'], o: ['PERT_O'], m: ['PERT_M'], p: ['PERT_P'], phaseId: ['FaseID'], subjectId: ['AsignaturaID'],
  });
  if (columns(taskTable, { title: ['Titulo', 'Título', 'Tarea', 'Nombre', 'Task'] }).title! < 0) {
    throw new Error(`La hoja «${taskSheet.name}» necesita la columna Titulo o Tarea.`);
  }
  const phaseSet = new Map<string, string>();
  const tasks: Record<string, unknown>[] = [];
  const optional = (value: string) => value === '' ? undefined : value;
  for (let i = 1; i < taskTable.length; i++) {
    const r = taskCol(taskTable[i]!, i + 1);
    const title = r.text('title');
    if (!title) { errors.push(`Hoja ${taskSheet.name}, fila ${i + 1}: falta el título.`); continue; }
    const phaseName = r.text('phase') || 'Planificación';
    if (!phaseSet.has(phaseName)) phaseSet.set(phaseName, `ph-xlsx-${phaseSet.size + 1}`);
    const milestoneText = r.text('milestone').toUpperCase();
    if (milestoneText && !['SI', 'SÍ', 'NO', 'TRUE', 'FALSE', '1', '0'].includes(milestoneText)) {
      errors.push(`Hoja ${taskSheet.name}, fila ${i + 1}: «Hito» debe ser SI o NO.`);
    }
    const isMilestone = ['SI', 'SÍ', 'TRUE', '1'].includes(milestoneText);
    const o = r.num('o'), m = r.num('m'), p = r.num('p');
    const pertParts = [o, m, p].filter((value) => value !== undefined).length;
    if (pertParts > 0 && pertParts < 3) errors.push(`Hoja ${taskSheet.name}, fila ${i + 1}: la estimación PERT necesita O, M y P.`);
    tasks.push({
      id: r.text('id') || `t-xlsx-${i}`,
      code: optional(r.text('code')),
      title,
      phaseId: metadata ? r.text('phaseId') || phaseSet.get(phaseName) : phaseSet.get(phaseName),
      parentId: r.text('parent') || null,
      durationDays: r.has('duration') ? r.num('duration') ?? (isMilestone ? 0 : undefined) : undefined,
      effortHours: r.num('effort'),
      progress: r.num('progress'),
      status: optional(r.text('status')),
      priority: optional(r.text('priority')),
      isMilestone,
      constraintStartDate: r.date('constraint'),
      deadlineDate: r.date('deadline'),
      ownerName: r.has('owner') ? r.text('owner') : undefined,
      order: i,
      pert: pertParts === 3 ? { optimisticDays: o, likelyDays: m, pessimisticDays: p } : null,
      academicType: optional(r.text('academic')),
      subjectId: metadata ? r.text('subjectId') || null : null,
      kanbanColumn: optional(r.text('kanban')),
      responsibilityRole: optional(r.text('raci')),
    });
  }

  const dependencies: Record<string, unknown>[] = [];
  const depTable = load(byName('Dependencias', 'Dependencies'));
  if (depTable.length) {
    const d = reader('Dependencias', depTable, { id: ['ID'], pred: ['PredecesoraID'], succ: ['SucesoraID'], type: ['Tipo'], lag: ['AdelantoRetrasoDias', 'Lag'] });
    for (let i = 1; i < depTable.length; i++) {
      const r = d(depTable[i]!, i + 1);
      if (!r.text('pred') && !r.text('succ')) continue;
      dependencies.push({ id: r.text('id') || `dep-xlsx-${i}`, predecessorId: r.text('pred'), successorId: r.text('succ'),
        type: r.text('type') || 'FS', lagDays: r.num('lag') ?? 0 });
    }
  }

  const resources: Record<string, unknown>[] = [];
  const resTable = load(byName('Recursos', 'Resources'));
  if (resTable.length) {
    const c = reader('Recursos', resTable, { id: ['ID'], name: ['Nombre'], role: ['Rol'], kind: ['Tipo'], capacity: ['CapacidadDiariaHoras'],
      cost: ['CosteHorarioUsuario'], color: ['Color'], unavailable: ['NoDisponibilidad'] });
    for (let i = 1; i < resTable.length; i++) {
      const r = c(resTable[i]!, i + 1);
      if (!r.text('name')) { errors.push(`Hoja Recursos, fila ${i + 1}: falta el nombre.`); continue; }
      resources.push({ id: r.text('id') || `res-xlsx-${i}`, name: r.text('name'), role: r.text('role'), kind: optional(r.text('kind')),
        dailyCapacityHours: r.num('capacity'), userHourlyCost: r.num('cost') ?? null, colorTag: optional(r.text('color')),
        unavailableDates: r.text('unavailable').split(',').map((date) => date.trim()).filter(Boolean) });
    }
  }
  if (errors.length) return { ok: false, errors: errors.slice(0, 50) };

  const now = new Date().toISOString();
  const startDate = (metadata?.startDate as string | undefined) ??
    tasks.find((t) => t.constraintStartDate)?.constraintStartDate as string | undefined ?? new Date().toISOString().slice(0, 10);

  return validateProjectPayload({
    ...(metadata ?? {}),
    id: `proj-xlsx-${globalThis.crypto.randomUUID()}`,
    name: metadata?.name ?? projectName.replace(/\.xlsx$/i, ''),
    code: metadata?.code ?? 'XLSX-IMP',
    startDate,
    calendar: { dayMode: metadata?.dayMode ?? 'working', workingDays: metadata?.workingDays ?? [1, 2, 3, 4, 5],
      holidays: metaItems('festivo'), hoursPerDay: metadata?.hoursPerDay ?? 8 },
    phases: metadata ? metaItems('fase') : Array.from(phaseSet.entries()).map(([name, id], idx) => ({
      id,
      name,
      order: idx + 1,
      colorTag: idx % 2 === 0 ? '#162436' : '#B86A35',
    })),
    subjects: metaItems('asignatura'),
    tasks,
    dependencies,
    resources,
    assignments: metaItems('asignación'),
    baselines: [],
    activeBaselineId: null,
    changeLog: [{ id: 'chg-imp', timestamp: now, action: 'Importación Excel', summary: `Importadas ${tasks.length} tareas.` }],
    createdAt: now,
    updatedAt: now,
  });
}
