import { createBlankExerciseProject } from './demoData.js';
import { ACTIVITY_FIELD_LABELS, detectDelimiter, headerField, normalizeHeader, parseDelimited, parseDepType,
  validateAndBuildProjectFromRows, type ActivityTableRow } from './tabular.js';
import type { ChronosProject, ResourceDef, TaskItem } from './types.js';
import { LIMITS, validateProjectPayload } from './validation.js';
import { scheduleProject } from './scheduler.js';
import { childElements, colLetter, excelSerialToIso, firstElement, local, reviewOffice, textOf, type XmlElement } from './xlsx.js';
import { inspectMspdiXml, type MspdiImportPreview } from './mspdi.js';
import { isMspdiXml, looksLikeXml, MAX_MSPDI_BYTES } from './mspdi-xml.js';
import { DURATION_EXPRESSION } from './professional-input.js';

export const IMPORT_FIELDS = {
  ...ACTIVITY_FIELD_LABELS, phase: 'Fase', work: 'Esfuerzo (h)', start: 'Inicio mínimo',
  deadline: 'Fecha límite', progress: 'Avance (%)', notes: 'Notas', requirement: 'Requisito',
  deliverable: 'Entregable', acceptance: 'Criterio de aceptación',
  resource: 'Nombre del recurso', capacity: 'Capacidad (h/día)', rate: 'Tarifa por hora',
  role: 'Rol del recurso', unavailable: 'Ausencias (fechas)', assigned: 'Recurso asignado',
  allocation: 'Asignación (%)',
  hours: 'Franjas horarias', workdays: 'Días laborables (1=Lunes, 0=Domingo)', capacityPercent: 'Capacidad (%)',
  constraint: 'Restricción', constraintDate: 'Fecha y hora de restricción',
  recordKey: 'ID de registro', recordType: 'Tipo de registro', eventAt: 'Fecha del registro',
  budget: 'Presupuesto', fixedCost: 'Coste fijo', actualCost: 'Coste real', hoursWorked: 'Horas trabajadas',
  executionState: 'Estado de ejecución', actualStart: 'Inicio real', actualFinish: 'Fin real',
  probability: 'Probabilidad ordinal', impact: 'Impacto ordinal', severity: 'Gravedad ordinal', costType: 'Clase de gasto',
} as const;
export type ImportField = keyof typeof IMPORT_FIELDS;
export type Mapping = (ImportField | 'ignore' | '')[];
export interface SourceValue { value: string; source: string; notice?: string; inferred?: boolean; numeric?: string; numericMinute?: string }
export interface DocumentRow { source: string; cells: SourceValue[] }
export interface DocumentTable { name: string; rows: DocumentRow[]; defaultEnabled?: boolean }
type Evidence = Partial<Record<ImportField, SourceValue>>;
export interface DocumentEvidence { source: string; values: Evidence; resource?: boolean; key?: string; follows?: string; professionalOnly?: boolean; management?: boolean }
type FragmentTopic = 'Objetivo' | 'Fase' | 'Requisito' | 'Entregable' | 'Responsable' | 'Criterio de aceptación';
interface DocumentFragment {
  kind: 'heading' | 'paragraph' | 'list';
  source: string;
  text: string;
  topic?: FragmentTopic;
}
export interface ExtractedDocument {
  name: string;
  tables: DocumentTable[];
  proposals: DocumentEvidence[];
  fragments: DocumentFragment[];
}
export type DocumentResult = { kind: 'document'; document: ExtractedDocument } |
  { kind: 'chronos-xlsx'; project: ChronosProject } | { kind: 'json'; payload: unknown } |
  { kind: 'mspdi'; preview: MspdiImportPreview };

const EXTRA_HEADERS: Record<string, ImportField> = {
  fase: 'phase', 'inicio minimo': 'start', inicio: 'start', 'fecha de inicio': 'start', 'start date': 'start',
  'fecha limite': 'deadline', 'fecha de entrega': 'deadline', deadline: 'deadline', avance: 'progress',
  progreso: 'progress', 'porcentaje completado': 'progress', 'porcentaje de avance': 'progress',
  'percent complete': 'progress', esfuerzo: 'work', 'esfuerzo horas': 'work', 'trabajo horas': 'work',
  'horas de trabajo': 'work', notas: 'notes', observaciones: 'notes', requisito: 'requirement', requisitos: 'requirement',
  entregable: 'deliverable', entregables: 'deliverable', 'criterio de aceptacion': 'acceptance',
  'criterios de aceptacion': 'acceptance', 'nombre del recurso': 'resource', recurso: 'resource',
  'capacidad diaria': 'capacity', 'capacidad horas': 'capacity', 'capacidad diaria horas': 'capacity',
  'coste horario': 'rate', 'coste por hora': 'rate', 'costo por hora': 'rate', tarifa: 'rate', 'tarifa por hora': 'rate',
  rol: 'role', ausencias: 'unavailable', 'no disponibilidad': 'unavailable',
  'recurso asignado': 'assigned', 'asignacion porcentual': 'allocation', asignacion: 'allocation',
  horario: 'hours', turnos: 'hours', 'franjas horarias': 'hours', 'dias laborables': 'workdays',
  'capacidad porcentual': 'capacityPercent', 'capacidad %': 'capacityPercent',
  restriccion: 'constraint', 'fecha de restriccion': 'constraintDate', 'fecha y hora de restriccion': 'constraintDate',
  'id de registro': 'recordKey', 'tipo de registro': 'recordType', 'fecha del registro': 'eventAt', 'fecha de registro': 'eventAt',
  presupuesto: 'budget', 'coste fijo': 'fixedCost', 'coste real': 'actualCost', 'horas trabajadas': 'hoursWorked',
  'estado de ejecucion': 'executionState', 'inicio real': 'actualStart', 'fin real': 'actualFinish',
  probabilidad: 'probability', 'probabilidad ordinal': 'probability', impacto: 'impact', 'impacto ordinal': 'impact',
  gravedad: 'severity', 'gravedad ordinal': 'severity', 'clase de gasto': 'costType',
};

function guessField(value: string): ImportField | null {
  const heading = normalizeHeader(value.replace(/[()[\]]/g, ' '));
  return EXTRA_HEADERS[heading] ?? EXTRA_HEADERS[heading.replace(/%/g, '').trim()] ??
    (/^(?:duracion|duracion prevista) (?:horas?|h|hs|minutos?|min|semanas?|w)$/.test(heading) ? 'duration' : headerField(value));
}

export function suggestHeader(table: DocumentTable): number {
  return table.rows.slice(0, 25).findIndex(({ cells }) => {
    const fields = cells.map((cell) => guessField(cell.value));
    return fields.includes('resource') || fields.includes('title') || (fields.includes('recordKey') && fields.includes('recordType')) ||
      (cells.some((cell) => /^(actividad|act)$/i.test(cell.value.trim())) && fields.includes('duration'));
  });
}

export function suggestMapping(table: DocumentTable, header: number): Mapping {
  if (header < 0) return Array.from({ length: tableWidth(table) }, () => '');
  const cells = table.rows[header]?.cells ?? [];
  const fields = Array.from({ length: tableWidth(table) }, (_, index) => guessField(cells[index]?.value ?? '') ?? '');
  const activity = cells.findIndex((cell) => /^(actividad|act)$/i.test(cell.value.trim()));
  if (activity >= 0 && !fields.includes('title')) fields[activity] = 'title';
  return fields;
}

export function tableWidth(table: DocumentTable): number {
  return table.rows.reduce((max, row) => Math.max(max, row.cells.length), 0);
}

export function mapDocumentTable(table: DocumentTable, header: number, mapping: Mapping, minuteMode = false) {
  const evidence: DocumentEvidence[] = [];
  const errors: string[] = [];
  const fields = mapping.filter((field) => field && field !== 'ignore');
  if (new Set(fields).size !== fields.length) errors.push(`${table.name}: asigne cada campo a una sola columna.`);
  const management = fields.includes('recordKey') || fields.includes('recordType');
  if (management && (!minuteMode || !fields.includes('recordKey') || !fields.includes('recordType'))) {
    errors.push(`${table.name}: el registro requiere destino con gestión, ID de registro y Tipo de registro.`);
  }
  const resource = !management && fields.includes('resource');
  if (!management && resource === fields.includes('title')) errors.push(`${table.name}: asigne Tarea o Nombre del recurso según el contenido de la tabla.`);
  const resourceFields = new Set(['resource', 'capacity', 'rate', 'role', 'unavailable', 'hours', 'workdays', 'capacityPercent']);
  if (!management && fields.some((field) => resourceFields.has(field) !== resource)) errors.push(`${table.name}: separe las columnas de tareas y de recursos en tablas distintas.`);
  const recordFields = new Set(['eventAt', 'budget', 'fixedCost', 'actualCost', 'hoursWorked', 'executionState',
    'actualStart', 'actualFinish', 'probability', 'impact', 'severity', 'costType']);
  if (!management && fields.some((field) => recordFields.has(field))) errors.push(`${table.name}: use una tabla de gestión con ID de registro y Tipo de registro.`);
  const pending = new Set<number>();
  for (const row of table.rows.slice(header + 1)) {
    const values: Evidence = {};
    for (const [index, cell] of row.cells.entries()) {
      if (!cell.value.trim() && !cell.notice) continue;
      const field = mapping[index];
      if (field && field !== 'ignore') {
        const heading = normalizeHeader(table.rows[header]?.cells[index]?.value.replace(/[()[\]]/g, ' ') ?? '');
        const unit = /\b(horas?|semanas?|minutos?|h|hs|min|w)\b/.exec(heading)?.[0];
        values[field] = ['start','deadline','constraintDate','eventAt','actualStart','actualFinish'].includes(field)
          ? { ...cell, value: normalizeDate(cell.value, minuteMode ? cell.numericMinute : cell.numeric) }
          : (field === 'duration' || (minuteMode && field === 'lag')) && /^[+-]?\d+(?:[.,]\d+)?$/.test(cell.value.trim()) && unit
            ? minuteMode ? { ...cell, value: `${cell.value} ${unit}` }
              : { ...cell, value: '', notice: `«${cell.value}», con unidad en «${heading}». Introduzca el valor revisado en días enteros.` }
            : cell;
      }
      else if (!field) pending.add(index);
    }
    if (Object.keys(values).length) evidence.push({ source: row.source, values, resource, ...(management ? { management: true } : {}) });
  }
  if (pending.size) errors.push(`${table.name}: asigne u omita las columnas con datos (${[...pending].map(colLetter).join(', ')}).`);
  return { evidence, errors };
}

function normalizeDate(value: string, excel?: string): string {
  const date = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(value.trim());
  if (date) return `${date[3]}-${date[2]!.padStart(2, '0')}-${date[1]!.padStart(2, '0')}`;
  return excel ?? value.trim();
}

function excelMinute(serial: number, date1904: boolean): string | undefined {
  const civil = excelSerialToIso(serial, date1904);
  if (!civil) return undefined;
  const fraction = (serial - Math.floor(serial)) * 1440;
  const minute = Math.round(fraction);
  if (Math.abs(minute - fraction) > 0.00001 || minute >= 1440) return undefined;
  if (minute === 0) return civil;
  return `${civil}T${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
}

function makeTable(name: string, matrix: string[][]): DocumentTable {
  if (matrix.length > 15_000 || matrix.some((row) => row.length > 256)) throw new Error('La tabla supera el máximo de filas o columnas.');
  if (matrix.reduce((total, row) => total + row.length, 0) > 170_000) throw new Error('La tabla supera el límite de celdas.');
  return { name, rows: matrix.map((row, i) => ({
    source: `${name}, fila ${i + 1}`,
    cells: row.map((value, j) => ({ value, source: `${name}, ${colLetter(j)}${i + 1}` })),
  })).filter((row) => row.cells.some((cell) => cell.value.trim())) };
}

function paragraphText(element: XmlElement): string {
  if (local(element.name) === 't') return textOf(element);
  if (['tab', 'br', 'cr'].includes(local(element.name))) return ' ';
  if (!['p', 'r', 'hyperlink', 'smartTag', 'ins', 'sdt', 'sdtContent'].includes(local(element.name))) return '';
  return childElements(element).map(paragraphText).join('');
}

function classifyFragments(fragments: DocumentFragment[]): void {
  const rules: [RegExp, FragmentTopic][] = [
    [/^objetivos?(?:\s|$)/, 'Objetivo'], [/^fases?(?:\s|$)/, 'Fase'],
    [/^requisitos?(?:\s|$)/, 'Requisito'], [/^entregables?(?:\s|$)/, 'Entregable'],
    [/^responsables?(?:\s|$)/, 'Responsable'], [/^criterios? de aceptacion(?:\s|$)/, 'Criterio de aceptación'],
  ];
  let section: FragmentTopic | undefined;
  for (const fragment of fragments) {
    const head = normalizeHeader(fragment.text.split(':', 1)[0]!);
    const topic = rules.find(([pattern]) => pattern.test(head))?.[1];
    if (fragment.kind === 'heading') section = topic;
    fragment.topic = topic ?? section;
  }
}

const val = (element: XmlElement | undefined) => element && Object.entries(element.attrs).find(([key]) => local(key) === 'val')?.[1];
function wordDocument(name: string, body: XmlElement, styles?: XmlElement): ExtractedDocument {
  const styleTypes = new Map((styles ? childElements(styles, 'style') : []).map((style) => [
    Object.entries(style.attrs).find(([key]) => local(key) === 'styleId')?.[1],
    normalizeHeader(val(firstElement(style, 'name')) ?? ''),
  ]));
  const tables: DocumentTable[] = [];
  const fragments: ExtractedDocument['fragments'] = [];
  let paragraphs = 0;
  let characters = 0;
  for (const element of childElements(body)) {
    if (local(element.name) === 'p') {
      const text = paragraphText(element).trim();
      const source = `${name}, párrafo ${++paragraphs}`;
      if (!text) continue;
      characters += text.length;
      if (fragments.length >= 5_000 || characters > 500_000) throw new Error('El texto de Word supera el límite de revisión.');
      const props = firstElement(element, 'pPr');
      const style = val(firstElement(props, 'pStyle')) ?? '';
      const heading = /^(title|titulo|heading|encabezado)/.test(styleTypes.get(style) ?? normalizeHeader(style)) ||
        Boolean(firstElement(props, 'outlineLvl'));
      const list = Boolean(firstElement(props, 'numPr')) || /^(list|lista)/.test(styleTypes.get(style) ?? normalizeHeader(style));
      fragments.push({ kind: heading ? 'heading' : list ? 'list' : 'paragraph', source, text });
    } else if (local(element.name) === 'tbl') {
      tables.push(makeTable(`${name}, tabla ${tables.length + 1}`, childElements(element, 'tr').map(
        (row) => childElements(row, 'tc').map((cell) => childElements(cell, 'p').map(paragraphText).join(' ').trim()))));
    }
  }
  classifyFragments(fragments);
  return { name, tables, proposals: recognizeTasks(fragments), fragments };
}

const SPANISH_NUMBERS = ['cero', 'un', 'dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho', 'nueve', 'diez'];
function durationInDays(value: string): string {
  const days = /^(\d+|cero|un|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)\s*d[ií]as?$/i.exec(value.trim());
  if (!days) return value.trim();
  const number = days[1]!.toLowerCase();
  return /^\d+$/.test(number) ? String(Number(number)) : String(SPANISH_NUMBERS.indexOf(number === 'uno' ? 'un' : number));
}

function recognizeTasks(fragments: ExtractedDocument['fragments']): DocumentEvidence[] {
  const proposals: DocumentEvidence[] = [];
  let previous: string | undefined;
  const named = new Map<string, string | null>();
  const nameKey = (name: string) => normalizeHeader(name).replace(/^(?:el|la|los|las|del|de la)\s+/, '').trim();
  const typed = new RegExp(`^(.{1,180}?)\\s+(?:durar[áa]|dura|durante|requiere)\\s+(${DURATION_EXPRESSION})$`, 'iu');
  const sequence = new RegExp(`^(.{1,180}?)\\s+comienza despu[eé]s (?:de |del )(.{1,180}?)\\s+y dura\\s+(${DURATION_EXPRESSION})$`, 'iu');
  for (const fragment of fragments) {
    if (fragment.kind === 'heading') { previous = undefined; continue; }
    for (const part of fragment.text.split(/[.!?;](?:\s+|$)/u)) {
      const text = part.trim();
      if (!text) continue;
      const sequential = /^despu[eé]s\s*,?\s+/iu.test(text);
      const statement = text.replace(/^despu[eé]s\s*,?\s+/iu, '').replace(/^se realizar[áa]\s+/iu, '');
      const match = /^(.{1,180}?)\s+(?:durar[áa]|dura|durante)\s+((?:\d+|cero|un|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)\s+d[ií]as?)$/iu.exec(statement);
      const source = `${fragment.source} «${text}»`;
      const key = String(proposals.length + 1);
      if (!match) {
        const namedLink = sequence.exec(statement);
        const entry = namedLink ?? typed.exec(statement);
        const workingTime = /^(.{1,180}?)\s+trabaja de\s+(\d{2}:\d{2})\s+a\s+(\d{2}:\d{2})$/iu.exec(statement);
        if (entry) {
          const title = entry[1].trim();
          const follows = namedLink ? named.get(nameKey(namedLink[2])) : sequential ? previous : undefined;
          proposals.push({ key, source, follows: follows ?? undefined, professionalOnly: true, values: {
            title: { value: title, source, inferred: true },
            duration: { value: namedLink?.[3] ?? entry[2], source },
            ...((namedLink || sequential) && !follows ? { predecessors: { value: '', source, notice: 'Predecesora sin identificar. Indique el código o revise el texto.' } } : {}),
          } });
          const normalized = nameKey(title);
          named.set(normalized, named.has(normalized) ? null : key);
          previous = key;
        } else {
          if (workingTime) proposals.push({ key, source, professionalOnly: true, resource: true, values: {
            resource: { value: workingTime[1].trim(), source },
            hours: { value: `${workingTime[2]}–${workingTime[3]}`, source },
            workdays: { value: '', source, notice: 'El horario no indica qué días se trabaja. Indíquelos.' },
          } });
          previous = undefined;
        }
        continue;
      }
      proposals.push({
        key, follows: sequential ? previous : undefined, source,
        values: {
          title: { value: match[1]!.trim(), source, inferred: true },
          duration: { value: durationInDays(match[2]!), source },
          ...(sequential && !previous ? { predecessors: { value: '', source, notice: '«Después» sin una tarea anterior inequívoca. Indique la predecesora o confirme el campo vacío.' } } : {}),
        },
      });
      const normalized = nameKey(match[1]);
      named.set(normalized, named.has(normalized) ? null : key);
      previous = key;
    }
  }
  return proposals;
}

export function extractDocument(bytes: Uint8Array, name: string): DocumentResult {
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
    const office = reviewOffice(bytes, name.replace(/\.[^.]+$/, ''));
    if (office.kind === 'chronos-xlsx') return office;
    if (office.kind === 'docx') return { kind: 'document', document: wordDocument(name, office.body, office.styles) };
    const tables = office.sheets.map((sheet) => ({
      name: `${name} · ${sheet.name}`,
      defaultEnabled: sheet.defaultEnabled,
      rows: sheet.rows.map(({ number, cells }) => ({
        source: `${name} · ${sheet.name}, fila ${number}`,
        cells: cells.map((cell, index) => ({
          value: cell.date ? excelSerialToIso(Number(cell.value), office.date1904) ?? cell.value
            : cell.percent ? `${Number((Number(cell.value) * 100).toPrecision(15))}%` : cell.value,
          source: `${name} · ${sheet.name}, ${cell.ref ?? colLetter(index) + number}`, notice: cell.notice,
          numeric: cell.numeric ? excelSerialToIso(Number(cell.value), office.date1904) ?? undefined : undefined,
          numericMinute: cell.numeric ? excelMinute(Number(cell.value), office.date1904) : undefined,
        })),
      })),
    }));
    return { kind: 'document', document: { name, tables, fragments: [], proposals: [] } };
  }
  if (/\.(mpp|pod)$/i.test(name)) {
    throw new Error('Los archivos binarios .mpp y .pod no son compatibles. Exporte el proyecto desde ProjectLibre o Microsoft Project como XML (MSPDI).');
  }
  if (/\.(xlsx|docx|xls|doc|pdf)$/i.test(name)) throw new Error('El formato no se reconoce. Use XLSX, DOCX, XML (MSPDI), CSV, TSV, TXT, Markdown o un JSON portátil de Chronos.');
  const isXmlName = /\.xml$/i.test(name);
  if (isXmlName && bytes.byteLength > MAX_MSPDI_BYTES) {
    throw new Error('El archivo XML supera el límite máximo de 8 MiB.');
  }
  let decoded: string;
  try { decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new Error('No se pudo leer el texto. Guarde el archivo con codificación UTF-8.'); }
  const plain = decoded.trim();
  if (!plain) throw new Error('El archivo está vacío o contiene datos binarios.');
  if (isXmlName || isMspdiXml(plain) || looksLikeXml(plain)) {
    if (bytes.byteLength > MAX_MSPDI_BYTES) {
      throw new Error('El archivo XML supera el límite máximo de 8 MiB.');
    }
    return { kind: 'mspdi', preview: inspectMspdiXml(decoded, name) };
  }
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(plain)) throw new Error('El archivo está vacío o contiene datos binarios.');
  if (/^(?:\{|\[)/.test(plain) || /\.json$/i.test(name)) {
    let payload: unknown;
    try { payload = JSON.parse(plain) as unknown; }
    catch { throw new Error('El archivo JSON está dañado o tiene una sintaxis incorrecta.'); }
    checkJsonDepth(payload);
    return { kind: 'json', payload };
  }
  const tables: DocumentTable[] = [];
  const fragments: ExtractedDocument['fragments'] = [];
  if (/\.(csv|tsv)$/i.test(name)) {
    const rows = parseDelimited(decoded, /\.tsv$/i.test(name) ? '\t' : detectDelimiter(decoded), { strict: true });
    tables.push(makeTable(name, rows));
  } else if (/\.(txt|md|markdown)$/i.test(name)) {
    if (plain.length > 500_000) throw new Error('El texto supera el límite de revisión.');
    decoded.split(/\r?\n/).forEach((line, index) => {
      const text = line.trim();
      if (!text) return;
      const kind = /^#{1,6}\s/.test(text) ? 'heading' : /^([-*+] |\d+[.)] )/.test(text) ? 'list' : 'paragraph';
      fragments.push({ kind, source: `${name}, línea ${index + 1}`, text: text.replace(/^(#{1,6}\s+|[-*+] |\d+[.)] )/, '') });
    });
  } else throw new Error('Use la extensión CSV, TSV, TXT o MD para documentos de texto.');
  classifyFragments(fragments);
  return { kind: 'document', document: { name, tables, fragments, proposals: recognizeTasks(fragments) } };
}

function checkJsonDepth(value: unknown, depth = 0): void {
  if (!value || typeof value !== 'object') return;
  if (depth >= 64) throw new Error('El archivo JSON supera el límite de anidamiento.');
  if (Array.isArray(value)) {
    for (const item of value) checkJsonDepth(item, depth + 1);
  } else {
    for (const key of Object.keys(value)) checkJsonDepth((value as Record<string, unknown>)[key], depth + 1);
  }
}

export interface ReviewRow {
  id: string;
  resource: boolean;
  management?: boolean;
  sources: string[];
  options: Partial<Record<ImportField, SourceValue[]>>;
  initial: Partial<Record<ImportField, string>>;
  fields: ImportField[];
}

type Values = Partial<Record<ImportField, string>>;
export interface ReviewEdit { include: boolean; values: Values }

export function combineEvidence(input: readonly (readonly DocumentEvidence[])[], base?: ChronosProject): ReviewRow[] {
  const result = new Map<string, ReviewRow>();
  const minutePlan = base?.professionalPlan;
  const baseTasks = minutePlan ? minutePlan.tasks.filter((task) => task.code).map((task) => ({ title: task.title, code: task.code! })) : base?.tasks ?? [];
  const reserved = new Set([...baseTasks.map((task) => task.code.toLowerCase()),
    ...input.flatMap((entries) => entries.map((entry) => entry.values.code?.value.trim().toLowerCase() ?? ''))]);
  let count = 0;
  const newCode = () => {
    let code: string;
    do { code = `IMP-${++count}`; } while (reserved.has(code.toLowerCase()));
    return code;
  };
  const existing = new Map(baseTasks.map((task) => [task.code.toLowerCase(), task]));
  for (const list of input) {
    const entries = minutePlan ? list : list.filter((entry) => !entry.professionalOnly);
    const keys = new Map(entries.filter((entry) => entry.key).map((entry) => [entry.key, newCode()]));
    for (const entry of entries) {
      const resource = entry.resource === true;
      const values = { ...entry.values };
      if (!resource && !entry.management && !values.code?.value.trim()) values.code = {
        value: keys.get(entry.key) ?? newCode(), source: entry.source, inferred: true,
      };
      if (entry.follows && keys.has(entry.follows)) values.predecessors = {
        value: keys.get(entry.follows)!, source: entry.source, inferred: true,
      };
      const code = values.code?.value.trim().toLowerCase() ?? '';
      const id = entry.management ? `account-${values.recordKey?.value.trim().toLowerCase() || newCode()}`
        : resource ? `resource-${values.resource?.value.trim().toLowerCase() || newCode()}` : `task-${code}`;
      const previous = result.get(id);
      const row: ReviewRow = previous ?? { id, resource, ...(entry.management ? { management: true } : {}),
        sources: [], options: {}, initial: {}, fields: [] };
      if (!previous) result.set(id, row);
      if (code && existing.has(code) && !previous) row.sources.push(`Proyecto actual · ${existing.get(code)!.code} · ${existing.get(code)!.title}`);
      if (row.sources.length >= 100) throw new Error(`Hay más de 100 referencias para «${id}». Divide la importación o revisa los códigos repetidos.`);
      row.sources.push(entry.source);
      for (const [field, value] of Object.entries(values) as [ImportField, SourceValue][]) {
        const cleaned = value.value.trim();
        const candidate = { ...value, value: field === 'duration' ? durationInDays(cleaned) : cleaned };
        (row.options[field] ??= []).push(candidate);
      }
    }
  }
  for (const row of result.values()) {
    const fields: ImportField[] = row.management ? ['recordKey', 'recordType'] : row.resource ? minutePlan ? ['resource', 'capacityPercent', 'rate', 'unavailable'] :
      ['resource', 'capacity', 'rate', 'role', 'unavailable'] : ['code', 'title', 'duration', 'predecessors', 'owner'];
    row.fields = [...new Set([...fields, ...Object.keys(row.options) as ImportField[]])];
    for (const field of row.fields) {
      const variants = new Set(row.options[field]?.map((value) => value.value) ?? []);
      if (variants.size === 1 && !row.options[field]?.some((option) => option.notice && !option.value)) {
        row.initial[field] = [...variants][0];
      } else if (!variants.size) row.initial[field] = '';
    }
  }
  return [...result.values()];
}

export function buildDocumentProject(base: ChronosProject, rows: ReviewRow[], edits: Readonly<Record<string, ReviewEdit>>,
  fragments: readonly string[] = []): { project: ChronosProject; warnings: string[] } | { errors: string[] } {
  const errors: string[] = [];
  const rowsToAdd = rows.filter((row) => edits[row.id]?.include ?? true);
  if (!rowsToAdd.length) return { errors: ['Seleccione al menos una tarea o recurso.'] };
  const selected: { row: ReviewRow; values: Values }[] = rowsToAdd.map((row) => ({ row, values: { ...row.initial, ...edits[row.id]?.values } }));
  const activity: ActivityTableRow[] = [];
  const names = new Map<string, number | null>();
  base.resources.forEach((resource, index) => {
    const key = resource.name.toLowerCase();
    names.set(key, names.has(key) ? null : index);
  });
  const resources = [...base.resources];
  const existingCodes = new Set(base.tasks.map((task) => task.code.toLowerCase()));
  const existingIds = new Set(base.tasks.map((task) => task.id));
  const tasks = new Map<string, { row: ReviewRow; values: Values }>();
  const number = (raw: string) => /^\d+(?:[.,]\d+)?%?$/.test(raw) ? Number(raw.replace(',', '.').replace('%', '')) : NaN;
  for (const { row, values } of selected) {
    const source = row.sources.at(-1) ?? row.id;
    if (['hours', 'workdays', 'capacityPercent', 'constraint', 'constraintDate'].some((field) => values[field as ImportField])) {
      errors.push(`${source}: estos campos requieren elegir un proyecto por minutos o revisar su asignación.`);
    }
    for (const field of row.fields.filter((field) => values[field] === undefined)) {
      errors.push(`${source}: revise el campo «${IMPORT_FIELDS[field]}» y elija un valor.`);
    }
    if (row.resource) {
      const name = values.resource?.trim() ?? '';
      if (!name) { errors.push(`${source}: indique el nombre del recurso.`); continue; }
      if (names.has(name.toLowerCase())) { errors.push(`${source}: el recurso «${name}» ya existe; cambie el nombre u omita la fila.`); continue; }
      const capacity = number(values.capacity ?? '');
      const cost = values.rate ? number(values.rate) : null;
      if (!Number.isFinite(capacity) || (cost !== null && !Number.isFinite(cost))) {
        errors.push(`${source}: indique capacidad diaria y revise el coste horario si figura en el documento.`); continue;
      }
      const resource: ResourceDef = {
        id: `res-doc-${globalThis.crypto.randomUUID()}`, name, role: values.role ?? '',
        kind: 'human', dailyCapacityHours: capacity, userHourlyCost: cost, colorTag: '#162436',
        unavailableDates: (values.unavailable ?? '').split(/[,;\s]+/).filter(Boolean).map((date) => normalizeDate(date)),
      };
      names.set(name.toLowerCase(), resources.push(resource) - 1);
      continue;
    }
    const code = values.code?.trim() ?? '';
    const key = code.toLowerCase();
    if (existingCodes.has(key)) { errors.push(`${source}: el código «${code}» ya existe. Omita la fila o use un código nuevo y revise sus enlaces.`); continue; }
    if (!values.title?.trim()) errors.push(`${source}: indique el nombre de la tarea.`);
    if (values.duration === '' && !(values.pertO && values.pertM && values.pertP)) {
      errors.push(`${source}: la duración debe ser un entero en días, o debe indicar las tres estimaciones PERT.`);
    }
    const depType = parseDepType(values.type);
    if (depType === null) errors.push(`${source}: indique un tipo de dependencia válido (FS, SS, FF o SF).`);
    tasks.set(key, { row, values });
    let rowId = row.id;
    while (existingIds.has(rowId)) rowId += '-imp';
    activity.push({
      rowId, code, title: values.title ?? '', durationText: durationInDays(values.duration ?? ''),
      predecessorsText: values.predecessors ?? '', depType: depType ?? 'FS', lagText: values.lag ?? '0',
      ownerName: values.owner ?? '', pertO: values.pertO ?? '', pertM: values.pertM ?? '', pertP: values.pertP ?? '',
    });
  }
  if (base.tasks.length + activity.length > LIMITS.tasks || resources.length > LIMITS.resources) errors.push('La propuesta supera el límite de tareas o recursos de Chronos.');
  if (errors.length) return { errors };
  const built = validateAndBuildProjectFromRows(base, activity, [], { skipPert: true });
  if (!built.ok) return { errors: built.issues.map((issue) => issue.message) };
  const project = built.project;
  project.modelVersion = 2;
  project.resources = resources;
  const phases = new Map(project.phases.map((phase) => [phase.name.toLowerCase(), phase.id]));
  for (const task of project.tasks) {
    const entry = tasks.get(task.code.toLowerCase());
    if (!entry) continue;
    const { values, row } = entry;
    const phaseName = values.phase?.trim();
    if (phaseName) {
      const key = phaseName.toLowerCase();
      if (!phases.has(key)) {
        const phase = { id: `ph-doc-${globalThis.crypto.randomUUID()}`, name: phaseName, order: project.phases.length + 1, colorTag: '#162436' };
        project.phases.push(phase);
        phases.set(key, phase.id);
      }
      task.phaseId = phases.get(key)!;
    }
    if (values.work) task.effortHours = number(values.work);
    if (values.progress) {
      task.progress = number(values.progress);
      task.status = task.progress === 100 ? 'completed' : task.progress > 0 ? 'in-progress' : 'not-started';
      task.kanbanColumn = task.progress === 100 ? 'done' : task.progress > 0 ? 'in-progress' : 'todo';
    }
    task.constraintStartDate = values.start || null;
    task.deadlineDate = values.deadline || null;
    task.notes = taskNotes(values, row);
    if (values.assigned || values.allocation) {
      const index = names.get(values.assigned?.trim().toLowerCase() ?? '');
      const percent = number(values.allocation ?? '');
      if (index == null || !Number.isFinite(percent)) errors.push(`${task.code}: revise el nombre del recurso asignado y su porcentaje. El recurso debe existir con un nombre único.`);
      else project.assignments.push({ id: `as-doc-${globalThis.crypto.randomUUID()}`, taskId: task.id, resourceId: resources[index]!.id, allocationPct: percent });
    }
  }
  if (fragments.length) project.description = [project.description, ...fragments].filter(Boolean).join('\n\n');
  project.changeLog[0] = { ...project.changeLog[0]!, action: 'Importación documental',
    summary: `${activity.length} tareas y ${resources.length - base.resources.length} recursos incorporados tras revisión.` };
  if (errors.length) return { errors };
  const validated = validateProjectPayload(project);
  if (!validated.ok) return { errors: validated.errors };
  const finalized = scheduleProject(validated.project, { skipPert: true });
  return { project: validated.project, warnings: [...new Set([
    ...built.warnings.filter((issue) => issue.rowIndex !== null).map((issue) => issue.message),
    ...finalized.conflicts.map((issue) => issue.message),
  ])] };
}

function taskNotes(values: Values, row: ReviewRow): TaskItem['notes'] {
  const lines = Object.entries(values).flatMap(([key, value]) => {
    if (!value) return [];
    const field = key as ImportField;
    const matches = row.options[field]?.filter((option) => option.value === value) ?? [];
    const references = [...new Set(matches.map((option) => option.source))];
    return [`${IMPORT_FIELDS[field]} · ${references.length ? references.join(' / ') : 'Revisión manual'}`];
  });
  const details = (['requirement', 'deliverable', 'acceptance'] as const).flatMap(
    (field) => values[field] ? [`${IMPORT_FIELDS[field]} · ${values[field]}`] : []);
  return [values.notes, ...details, 'Procedencia documental', ...lines].filter(Boolean).join('\n');
}

export function blankImportProject(name: string, startDate: string, category: 'professional' | 'academic' | 'simulation'): ChronosProject {
  const base = createBlankExerciseProject({ name, startDate, code: category === 'simulation' ? 'SIM-01' : 'PR-01' });
  return { ...base, modelVersion: 2, category, objective: '', description: '', baselines: [], activeBaselineId: null, changeLog: [] };
}
