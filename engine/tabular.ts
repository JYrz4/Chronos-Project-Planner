import { getCalendarDayMode } from './calendar.js';
import { findCycles, topologicalSort } from './graph.js';
import { scheduleProject } from './scheduler.js';
import type {
  ChronosProject,
  DependencyEdge,
  DependencyType,
  ScheduleResult,
  TaskItem,
} from './types.js';

/** Fields a row can carry. A field missing from a paste is "not provided", which is different from empty. */
export type ActivityField = 'code' | 'title' | 'duration' | 'predecessors' | 'type' | 'lag' | 'owner' | 'pertO' | 'pertM' | 'pertP';

export interface ActivityTableRow {
  /** Stable key of the row in the editor (never rewritten, so the focused input is kept). */
  rowId: string;
  /** Task this row edits, once known; rows of new activities receive it after the first save (A-09). */
  taskId?: string;
  code: string;
  title: string;
  durationText: string;
  predecessorsText: string;
  depType: DependencyType;
  lagText: string;
  ownerName: string;
  pertO: string;
  pertM: string;
  pertP: string;
  /** Present only for pasted rows: which columns the paste really contained (A-50). */
  provided?: Partial<Record<ActivityField, boolean>>;
  /**
   * Set when the paste could not be read unambiguously (unknown dependency type, unassigned column…).
   * Such a row is rejected by validateAndBuildProjectFromRows even if a caller ignores the parse issues.
   */
  unresolved?: string;
}

export interface TableValidationIssue {
  rowIndex: number | null;
  code?: string;
  field?: string;
  message: string;
  severity: 'error' | 'warning';
}

export interface ParsedPredecessorSpec {
  code: string;
  type: DependencyType;
  lagDays: number;
}

/** Spellings that mean "no predecessors" when no activity has that code. An empty cell is the preferred form. */
export const NONE_TOKENS = new Set(['-', '—', '–', '--', 'ninguna', 'ninguno', 'none', 'n/a', 'na', '0']);
const LAG_LIMIT = 3650;

const TYPE_ALIASES: Record<string, DependencyType> = {
  FS: 'FS', FC: 'FS', FI: 'FS', 'F-S': 'FS', 'F-C': 'FS', 'F-I': 'FS', 'FIN-COMIENZO': 'FS', 'FIN-INICIO': 'FS',
  'FINISH-TO-START': 'FS', 'FIN A COMIENZO': 'FS', 'FIN A INICIO': 'FS',
  SS: 'SS', CC: 'SS', II: 'SS', 'S-S': 'SS', 'C-C': 'SS', 'I-I': 'SS', 'COMIENZO-COMIENZO': 'SS', 'INICIO-INICIO': 'SS',
  'START-TO-START': 'SS', 'COMIENZO A COMIENZO': 'SS', 'INICIO A INICIO': 'SS',
  FF: 'FF', 'F-F': 'FF', 'FIN-FIN': 'FF', 'FINISH-TO-FINISH': 'FF', 'FIN A FIN': 'FF',
  SF: 'SF', CF: 'SF', IF: 'SF', 'S-F': 'SF', 'C-F': 'SF', 'I-F': 'SF', 'COMIENZO-FIN': 'SF', 'INICIO-FIN': 'SF',
  'START-TO-FINISH': 'SF', 'COMIENZO A FIN': 'SF', 'INICIO A FIN': 'SF',
};

/** Recognised dependency type, or null when the text is not empty and not a known spelling (A-15). */
export function parseDepType(raw: string | undefined): DependencyType | null | undefined {
  const s = (raw ?? '').trim().toUpperCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s*-\s*/g, '-').replace(/\s+/g, ' ');
  if (!s) return undefined;
  return TYPE_ALIASES[s] ?? null;
}

/** Kept for callers that need a total function: an empty value takes the fallback, an unknown one too. */
export function normalizeDepType(raw: string | undefined, fallback: DependencyType = 'FS'): DependencyType {
  return parseDepType(raw) ?? fallback;
}

/** Characters reserved by the predecessor notation; a code cannot contain them. */
const RESERVED_IN_CODE = /[,;():]/;
export function isValidActivityCode(code: string): boolean {
  return code.length > 0 && code.length <= 40 && code === code.trim() && !RESERVED_IN_CODE.test(code) && !/[\r\n\t]/.test(code);
}

/**
 * Parses predecessor strings such as "A, B", "A; B", "A(SS+2)", "A:FS-1", "A(CC)".
 * Existing activity codes take priority over the reserved "none" spellings (0, NA, none…), so an
 * activity coded "0" or "NA" is always resolved (A-03).
 */
export function parsePredecessorTokens(
  text: string,
  defaultType: DependencyType = 'FS',
  defaultLag = 0,
  knownCodes?: ReadonlySet<string>,
): { specs: ParsedPredecessorSpec[]; errors: string[]; warnings: string[] } {
  const specs: ParsedPredecessorSpec[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];
  const trimmed = text.replace(/[\r\n]+/g, ' ').trim();
  if (!trimmed) return { specs, errors, warnings };
  const known = (code: string) => knownCodes?.has(code.toLowerCase()) ?? false;

  let parts: string[];
  if (/[,;]/.test(trimmed)) parts = trimmed.split(/[,;]+/);
  else if (known(trimmed)) parts = [trimmed];
  else {
    // Whitespace separates codes only when every piece is a code ("A B"); otherwise "T 1" stays one code.
    const pieces = trimmed.split(/\s+/);
    parts = pieces.length > 1 && pieces.every((piece) => known(piece.replace(/[(:].*$/, ''))) ? pieces : [trimmed];
  }

  for (const partRaw of parts) {
    const part = partRaw.trim();
    if (!part) continue;
    if (known(part)) {
      if (NONE_TOKENS.has(part.toLowerCase())) {
        warnings.push(`«${part}» se ha interpretado como la actividad ${part}. Para indicar que no hay predecesoras deje la celda vacía.`);
      }
      specs.push({ code: part, type: defaultType, lagDays: defaultLag });
      continue;
    }
    const inline = /^(.+?)\s*(?:\(([^()]*)\)|:([^:()]+))$/.exec(part);
    if (inline && (known(inline[1]!.trim()) || !knownCodes)) {
      const code = inline[1]!.trim();
      const specRaw = (inline[2] ?? inline[3] ?? '').trim();
      const specMatch = /^([A-Za-z-]+)?\s*([+-]\s*\d+)?$/.exec(specRaw);
      const type = specMatch?.[1] ? parseDepType(specMatch[1]) : defaultType;
      if (!specMatch || (!specMatch[1] && !specMatch[2]) || type === null || type === undefined) {
        errors.push(`Formato de dependencia inválido en "${part}". Usa p.ej. A, A(SS+2), A(CC) o A:FS-1.`);
        continue;
      }
      const lagDays = specMatch[2] ? Number.parseInt(specMatch[2].replace(/\s+/g, ''), 10) : defaultLag;
      if (Math.abs(lagDays) > LAG_LIMIT) { errors.push(`El adelanto/retraso de "${part}" supera ±${LAG_LIMIT} días.`); continue; }
      specs.push({ code, type, lagDays });
      continue;
    }
    if (NONE_TOKENS.has(part.toLowerCase())) {
      if (parts.length > 1) errors.push(`"${part}" (sin predecesoras) no se puede combinar con otras predecesoras.`);
      continue;
    }
    if (!knownCodes && isValidActivityCode(part)) {
      specs.push({ code: part, type: defaultType, lagDays: defaultLag });
      continue;
    }
    errors.push(knownCodes
      ? `la predecesora "${part}" no existe en la tabla.`
      : `Predecesora no reconocida "${part}". Usa códigos separados por coma (ej. A, B).`);
  }

  return { specs, errors, warnings };
}

export function createEmptyActivityRow(index: number): ActivityTableRow {
  return {
    rowId: `row-${Date.now().toString(36)}-${index}-${Math.random().toString(36).slice(2, 7)}`,
    code: '',
    title: '',
    durationText: '',
    predecessorsText: '',
    depType: 'FS',
    lagText: '0',
    ownerName: '',
    pertO: '',
    pertM: '',
    pertP: '',
  };
}

export function isBlankActivityRow(row: ActivityTableRow): boolean {
  return !(row.code.trim() || row.title.trim() || row.durationText.trim() || row.predecessorsText.trim() ||
    row.ownerName.trim() || (row.lagText.trim() !== '' && row.lagText.trim() !== '0') ||
    row.pertO.trim() || row.pertM.trim() || row.pertP.trim());
}

// ---------------------------------------------------------------- paste parsing (A-02, A-43)

/** Normalised header text: lower case, no accents, no parenthesised units, single spaces. */
export function normalizeHeader(cell: string): string {
  return cell.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ').replace(/[º°ª]/g, '').replace(/[._:#*/\\-]+/g, ' ').replace(/\s+/g, ' ').trim();
}

const HEADER_SYNONYMS: Record<ActivityField, string[]> = {
  code: ['codigo', 'cod', 'id', 'clave', 'code', 'activity id', 'ref', 'referencia', 'n', 'no', 'num', 'numero',
    'codigo actividad', 'codigo de actividad', 'actividad', 'act', 'id actividad', 'wbs', 'edt'],
  title: ['tarea', 'nombre', 'titulo', 'descripcion', 'task', 'task name', 'name', 'nombre de tarea', 'nombre de la tarea',
    'nombre tarea', 'descripcion de la actividad', 'descripcion actividad', 'denominacion', 'nombre actividad', 'nombre de la actividad', 'concepto'],
  duration: ['duracion', 'dur', 'dias', 'duracion dias', 'duration', 'plazo', 'tiempo', 'duracion en dias'],
  predecessors: ['predecesoras', 'predecesora', 'predecesores', 'predecesor', 'precedentes', 'precedente', 'antecesoras',
    'antecesora', 'antecesores', 'antecesor', 'precedencias', 'precedencia', 'anteriores', 'anterior', 'actividad anterior',
    'actividades anteriores', 'actividad precedente', 'actividades precedentes', 'dependencias', 'dependencia', 'depende de',
    'requisitos', 'prerrequisitos', 'predecessors', 'predecessor', 'depends on', 'dependencies', 'pred', 'prec'],
  type: ['tipo', 'tipo de vinculo', 'tipo vinculo', 'tipo de dependencia', 'tipo dependencia', 'tipo de relacion', 'relacion',
    'rel', 'vinculo', 'link type', 'type', 'dependency type'],
  lag: ['lag', 'retraso', 'adelanto', 'adelanto retraso', 'retraso adelanto', 'demora', 'desfase', 'lag dias', 'lead lag', 'lag lead'],
  owner: ['responsable', 'responsables', 'encargado', 'encargada', 'asignado a', 'asignada a', 'owner', 'persona', 'resp'],
  pertO: ['o', 'optimista', 'tiempo optimista', 'to', 'a', 'optimistic', 'pert o'],
  pertM: ['m', 'mas probable', 'probable', 'tiempo mas probable', 'tm', 'likely', 'most likely', 'pert m'],
  pertP: ['p', 'pesimista', 'tiempo pesimista', 'tp', 'b', 'pessimistic', 'pert p'],
};
const HEADER_LOOKUP = new Map<string, ActivityField>(
  (Object.entries(HEADER_SYNONYMS) as [ActivityField, string[]][]).flatMap(([field, names]) => names.map((name) => [name, field] as const)),
);
export const ACTIVITY_FIELD_LABELS: Record<ActivityField, string> = {
  code: 'Código', title: 'Tarea', duration: 'Duración', predecessors: 'Predecesoras', type: 'Tipo', lag: 'Lag',
  owner: 'Responsable', pertO: 'PERT O', pertM: 'PERT M', pertP: 'PERT P',
};

export function headerField(cell: string): ActivityField | null {
  return HEADER_LOOKUP.get(normalizeHeader(cell)) ?? null;
}

/** RFC 4180 style splitter: quotes, doubled quotes and line breaks inside quoted cells. */
export function parseDelimited(text: string, delimiter: string, options: { strict?: boolean } = {}): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  let atCellStart = true;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; }
        else quoted = false;
      } else cell += ch;
      continue;
    }
    if (ch === '"' && atCellStart) { quoted = true; atCellStart = false; continue; }
    if (ch === delimiter) { row.push(cell); cell = ''; atCellStart = true; continue; }
    if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = ''; atCellStart = true;
      continue;
    }
    if (atCellStart && (ch === ' ' || ch === '\t') && ch !== delimiter) { cell += ch; continue; }
    atCellStart = false;
    cell += ch;
  }
  if (options.strict && quoted) throw new Error('Hay una celda de texto entre comillas sin cerrar.');
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

export function detectDelimiter(text: string): string {
  const counts = new Map<string, number>([['\t', 0], [';', 0], ['|', 0], [',', 0]]);
  let quoted = false;
  for (const ch of text) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && counts.has(ch)) counts.set(ch, counts.get(ch)! + 1);
  }
  for (const delimiter of ['\t', ';', '|']) if (counts.get(delimiter)! > 0) return delimiter;
  return counts.get(',')! > 0 ? ',' : '\t';
}

export interface PasteColumn {
  index: number;
  header: string | null;
  field: ActivityField | null;
  sample: string[];
}

export interface PasteParseResult {
  rows: ActivityTableRow[];
  skippedHeader: boolean;
  detectedFormat: string;
  delimiter: string;
  columns: PasteColumn[];
  /** Errors block consolidating the paste; warnings are shown in the preview. */
  issues: TableValidationIssue[];
  /** True when a column must be assigned (or ignored) manually before the rows can be used. */
  needsMapping: boolean;
}

export type ColumnMapping = Record<number, ActivityField | 'ignore'>;

/**
 * Parses clipboard text pasted from Excel, LibreOffice Calc, Google Sheets, or CSV/TSV lines.
 * A header row is recognised by exact cell names (never substrings of data). A column with data
 * that is not recognised requires a manual assignment; nothing is discarded silently.
 */
export function parsePastedActivityGrid(rawText: string, options: { mapping?: ColumnMapping } = {}): PasteParseResult {
  const text = rawText.replace(/^﻿/, '');
  const delimiter = detectDelimiter(text);
  const matrix = parseDelimited(text, delimiter)
    .map((cells) => cells.map((cell) => cell.replace(/[\r\n]+/g, ' ').trim()))
    .filter((cells) => cells.some((cell) => cell.length > 0));
  const issues: TableValidationIssue[] = [];
  const empty: PasteParseResult = { rows: [], skippedHeader: false, detectedFormat: 'Vacío', delimiter, columns: [], issues, needsMapping: false };
  if (matrix.length === 0) return empty;

  const width = Math.max(...matrix.map((cells) => cells.length));
  const first = matrix[0]!;
  const firstFields = first.map(headerField);
  const recognised = firstFields.filter(Boolean);
  const isHeader = recognised.length >= 2 && recognised.some((field) => field === 'code' || field === 'title' || field === 'duration') &&
    !first.some((cell) => /^\d+([.,]\d+)?$/.test(cell));          // a header row has no numeric cells
  const dataRows = isHeader ? matrix.slice(1) : matrix;
  const columnValues = (index: number) => dataRows.map((cells) => cells[index] ?? '');

  let fields: (ActivityField | null)[] = [];
  let detectedFormat: string;
  if (isHeader) {
    fields = Array.from({ length: width }, (_, index) => firstFields[index] ?? null);
    // "Actividad" names the code, unless the table has no other name column: then it is the title.
    const activity = first.findIndex((cell) => ['actividad', 'act'].includes(normalizeHeader(cell)));
    if (activity >= 0 && !fields.includes('title')) fields[activity] = 'title';
    detectedFormat = 'Cabecera reconocida';
  } else if (width === 6 && dataRows.every((cells) => [3, 4, 5].every((k) => /^\d+([.,]\d+)?$/.test(cells[k] ?? '')))) {
    fields = ['code', 'title', 'predecessors', 'pertO', 'pertM', 'pertP'];
    detectedFormat = 'Tabla académica PERT (Código, Tarea, Predecesoras, O, M, P)';
  } else if (width === 2 && dataRows.every((cells) => /^\d+$/.test(cells[1] ?? ''))) {
    fields = ['title', 'duration'];
    detectedFormat = 'Tabla 2 columnas (Tarea, Duración)';
  } else {
    fields = (['code', 'title', 'duration', 'predecessors', 'type', 'lag', 'owner', 'pertO', 'pertM', 'pertP'] as ActivityField[]).slice(0, width);
    detectedFormat = 'Columnas en orden estándar (Código, Tarea, Duración, Predecesoras…)';
    // Without a header the positional reading is only accepted when the data fit it unambiguously (A-43).
    const titles = columnValues(1);
    const durations = columnValues(2);
    const plausible = width >= 3 && width <= 10 &&
      titles.every((title) => title !== '' && !NONE_TOKENS.has(title.toLowerCase()) && !/^\d+([.,]\d+)?$/.test(title)) &&
      durations.every((value) => /^\d+$/.test(value));
    if (!plausible) {
      issues.push({ rowIndex: null, message: 'No hay cabecera y las columnas no encajan con el orden estándar: asigne cada columna en la vista previa.', severity: 'error' });
    }
  }
  if (width > fields.length) fields = [...fields, ...Array<null>(width - fields.length).fill(null)];

  if (options.mapping) {
    for (const [key, value] of Object.entries(options.mapping)) {
      const index = Number(key);
      if (Number.isInteger(index) && index >= 0 && index < width) fields[index] = value === 'ignore' ? null : value;
    }
    // A manual assignment replaces the automatic doubts about the positional order.
    for (let i = issues.length - 1; i >= 0; i--) if (issues[i]!.rowIndex === null) issues.splice(i, 1);
  }
  const ignored = new Set(Object.entries(options.mapping ?? {}).filter(([, value]) => value === 'ignore').map(([key]) => Number(key)));

  const columns: PasteColumn[] = Array.from({ length: width }, (_, index) => ({
    index, header: isHeader ? first[index] ?? '' : null, field: fields[index] ?? null,
    sample: columnValues(index).filter(Boolean).slice(0, 3),
  }));
  for (const column of columns) {
    if (column.field || ignored.has(column.index) || !columnValues(column.index).some(Boolean)) continue;
    issues.push({ rowIndex: null, field: 'column',
      message: `La columna ${column.header ? `«${column.header}»` : column.index + 1} contiene datos y no se reconoce: asígnela a un campo o márquela como ignorada.`,
      severity: 'error' });
  }
  const seen = new Map<ActivityField, number>();
  for (const column of columns) {
    if (!column.field) continue;
    if (seen.has(column.field)) {
      issues.push({ rowIndex: null, field: 'column', severity: 'error',
        message: `Dos columnas se asignan a «${ACTIVITY_FIELD_LABELS[column.field]}»: elija una.` });
    } else seen.set(column.field, column.index);
  }
  if (!seen.has('code') && !seen.has('title')) {
    issues.push({ rowIndex: null, message: 'Falta una columna de código o de nombre de tarea.', severity: 'error' });
  }

  const provided = Object.fromEntries([...seen.keys()].map((field) => [field, true])) as Partial<Record<ActivityField, boolean>>;
  const rows: ActivityTableRow[] = dataRows.map((cells, i) => {
    const cell = (field: ActivityField) => seen.has(field) ? cells[seen.get(field)!] ?? '' : '';
    const typeText = cell('type');
    const parsedType = parseDepType(typeText);
    if (parsedType === null) {
      issues.push({ rowIndex: i, field: 'type', severity: 'error',
        message: `Fila ${i + 1}: tipo de dependencia desconocido «${typeText}». Use FS/FC, SS/CC, FF o SF/CF.` });
    }
    let code = cell('code');
    if (!seen.has('code')) code = i < 26 ? String.fromCharCode(65 + i) : `T${i + 1}`;
    const pertM = cell('pertM');
    const durationText = cell('duration') || (cell('pertO') && pertM && cell('pertP') ? pertM : '');
    return {
      rowId: `paste-${Date.now().toString(36)}-${i}-${Math.random().toString(36).slice(2, 7)}`,
      code,
      title: cell('title'),
      durationText,
      predecessorsText: cell('predecessors'),
      depType: parsedType ?? 'FS',
      lagText: cell('lag') || '0',
      ownerName: cell('owner'),
      pertO: cell('pertO'),
      pertM,
      pertP: cell('pertP'),
      provided: { ...provided, code: true, duration: provided.duration || Boolean(durationText) },
    };
  });

  const needsMapping = issues.some((issue) => issue.field === 'column' || issue.rowIndex === null);
  const blocking = issues.filter((issue) => issue.rowIndex === null).map((issue) => issue.message).join(' ');
  for (const [index, row] of rows.entries()) {
    const own = issues.filter((issue) => issue.rowIndex === index && issue.severity === 'error').map((issue) => issue.message).join(' ');
    if (blocking || own) row.unresolved = [own, blocking].filter(Boolean).join(' ');
  }
  return { rows, skippedHeader: isHeader, detectedFormat, delimiter, columns, issues, needsMapping };
}

// ---------------------------------------------------------------- project <-> rows

export function projectToActivityRows(project: ChronosProject): ActivityTableRow[] {
  const childParents = new Set(project.tasks.map((t) => t.parentId).filter(Boolean));
  const codeById = new Map(project.tasks.map((t) => [t.id, t.code]));
  const leafTasks = project.tasks.filter((t) => !childParents.has(t.id));

  return leafTasks.map((t) => {
    const incoming = project.dependencies.filter((d) => d.successorId === t.id);
    const first = incoming[0];
    const defaultType: DependencyType = first ? first.type : 'FS';
    const defaultLag = first ? first.lagDays : 0;

    const predTokens = incoming
      .map((dep) => {
        const pCode = codeById.get(dep.predecessorId) ?? dep.predecessorId;
        if (dep.type === defaultType && dep.lagDays === defaultLag) {
          return pCode;
        }
        const lagSuffix = dep.lagDays === 0 ? '' : dep.lagDays > 0 ? `+${dep.lagDays}` : `${dep.lagDays}`;
        return `${pCode}(${dep.type}${lagSuffix})`;
      })
      .filter(Boolean);

    return {
      rowId: t.id,
      taskId: t.id,
      code: t.code,
      title: t.title,
      durationText: String(t.isMilestone ? 0 : t.durationDays),
      predecessorsText: predTokens.join(', '),
      depType: defaultType,
      lagText: String(defaultLag),
      ownerName: t.ownerName,
      pertO: t.pert ? String(t.pert.optimisticDays) : '',
      pertM: t.pert ? String(t.pert.likelyDays) : '',
      pertP: t.pert ? String(t.pert.pessimisticDays) : '',
    };
  });
}

function parseIntStrict(raw: string): number | null {
  const s = raw.trim().replace(/^\+/, '');
  if (!/^-?\d+$/.test(s)) return null;
  return Number.parseInt(s, 10);
}

function parseNumStrict(raw: string): number | null {
  const s = raw.trim().replace(',', '.');
  if (!s || !/^\d+(?:\.\d+)?$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/** Leaf tasks (and the summaries left empty) that a real "replace all activities" would remove (A-14). */
export function planTableReplacement(base: ChronosProject, rows: ActivityTableRow[]): {
  removedTaskIds: string[];
  removedTasks: Array<{ id: string; code: string; title: string; isSummary: boolean }>;
  removedDependencies: number;
} {
  const parents = new Set(base.tasks.map((t) => t.parentId).filter(Boolean) as string[]);
  const active = rows.filter((row) => !isBlankActivityRow(row));
  const ids = new Set(active.map((row) => row.taskId ?? row.rowId));
  const codes = new Set(active.map((row) => row.code.trim().toLowerCase()).filter(Boolean));
  const removed = new Set(base.tasks.filter((task) => !parents.has(task.id) && !ids.has(task.id) && !codes.has(task.code.trim().toLowerCase()))
    .map((task) => task.id));
  // Summaries whose children all disappear would turn back into leaves with an old duration: remove them too.
  let changed = true;
  while (changed) {
    changed = false;
    for (const task of base.tasks) {
      if (removed.has(task.id) || !parents.has(task.id)) continue;
      const children = base.tasks.filter((child) => child.parentId === task.id);
      if (children.every((child) => removed.has(child.id))) { removed.add(task.id); changed = true; }
    }
  }
  const removedTasks = base.tasks.filter((task) => removed.has(task.id))
    .map((task) => ({ id: task.id, code: task.code, title: task.title, isSummary: parents.has(task.id) }));
  const removedDependencies = base.dependencies.filter((edge) => removed.has(edge.predecessorId) || removed.has(edge.successorId)).length;
  return { removedTaskIds: [...removed], removedTasks, removedDependencies };
}

export function validateAndBuildProjectFromRows(
  baseProject: ChronosProject,
  rawRows: ActivityTableRow[],
  removedTaskIds: readonly string[] = [],
  options: { skipPert?: boolean; skipSimulation?: boolean } = {},
):
  | { ok: true; project: ChronosProject; schedule: ScheduleResult; warnings: TableValidationIssue[] }
  | { ok: false; issues: TableValidationIssue[] } {
  const issues: TableValidationIssue[] = [];
  const warnings: TableValidationIssue[] = [];

  // Completely blank rows are entry rows, not activities.
  const activeRows = rawRows
    .map((r, idx) => ({ row: r, originalIndex: idx }))
    .filter(({ row }) => !isBlankActivityRow(row));

  const removed = new Set(removedTaskIds);
  const parents = new Set(baseProject.tasks.map((t) => t.parentId).filter(Boolean));
  const existingById = new Map(baseProject.tasks.map((t) => [t.id, t]));
  const existingByCode = new Map(baseProject.tasks
    .filter((t) => !parents.has(t.id) && !removed.has(t.id))
    .map((t) => [t.code.trim().toLowerCase(), t]));
  const codeToRowInfo = new Map<string, { taskId: string; code: string; originalIndex: number }>();

  const defaultPhaseId = baseProject.phases[0]?.id ?? 'ph-ej-1';
  const builtTasks: TaskItem[] = [];
  const editedIds = new Set<string>();
  const keepDepsOf = new Set<string>();
  const reservedIds = new Set(existingById.keys());
  let newOrder = baseProject.tasks.reduce((highest, task) => Math.max(highest, task.order), 0);

  for (let i = 0; i < activeRows.length; i++) {
    const { row, originalIndex } = activeRows[i]!;
    const has = (field: ActivityField) => row.provided?.[field] !== false && (row.provided === undefined || row.provided[field] === true);
    const code = row.code.trim();
    const title = row.title.trim();
    if (row.unresolved) {
      issues.push({ rowIndex: originalIndex, code, field: 'paste', severity: 'error',
        message: `Fila ${originalIndex + 1}: el pegado no se pudo interpretar sin ambigüedad. ${row.unresolved}` });
    }

    if (!code) {
      issues.push({
        rowIndex: originalIndex,
        field: 'code',
        message: `Fila ${originalIndex + 1}: falta el código de actividad.`,
        severity: 'error',
      });
    } else {
      const key = code.toLowerCase();
      if (!isValidActivityCode(code)) {
        issues.push({ rowIndex: originalIndex, code, field: 'code', severity: 'error',
          message: `Fila ${originalIndex + 1}: el código "${code}" no puede contener , ; ( ) : ni superar 40 caracteres.` });
      }
      if (codeToRowInfo.has(key)) {
        issues.push({
          rowIndex: originalIndex,
          code,
          field: 'code',
          message: `Fila ${originalIndex + 1}: código duplicado "${code}". Cada actividad debe tener un código único.`,
          severity: 'error',
        });
      }
    }

    if (!title) {
      issues.push({
        rowIndex: originalIndex,
        code,
        field: 'title',
        message: `Fila ${originalIndex + 1}${code ? ` (${code})` : ''}: falta el nombre de la tarea.`,
        severity: 'error',
      });
    }

    const identity = existingById.get(row.taskId ?? row.rowId);
    const matched = identity ?? (code ? existingByCode.get(code.toLowerCase()) : undefined);
    const existing = matched && !parents.has(matched.id) && !removed.has(matched.id) && !editedIds.has(matched.id)
      ? matched : undefined;

    const pertProvided = has('pertO') || has('pertM') || has('pertP');
    const hasAnyPert = Boolean(row.pertO.trim() || row.pertM.trim() || row.pertP.trim());
    let pert: TaskItem['pert'] = pertProvided ? null : existing?.pert ?? null;
    if (pertProvided && hasAnyPert) {
      const o = parseNumStrict(row.pertO);
      const m = parseNumStrict(row.pertM);
      const p = parseNumStrict(row.pertP);
      if (o === null || m === null || p === null || o <= 0 || o > m || m > p || p > 1825) {
        issues.push({
          rowIndex: originalIndex,
          code,
          field: 'pert',
          message: `Fila ${originalIndex + 1} (${code || '?'}): la estimación PERT requiere O, M y P válidos cumpliendo 0 < O <= M <= P.`,
          severity: 'error',
        });
      } else {
        pert = { optimisticDays: o, likelyDays: m, pessimisticDays: p };
      }
    }

    let durNum: number | null;
    if (!has('duration') && existing) durNum = existing.isMilestone ? 0 : existing.durationDays;
    else durNum = row.durationText.trim()
      ? parseIntStrict(row.durationText)
      : pert
        ? Math.max(1, Math.round(pert.likelyDays))
        : null;

    if (durNum === null || durNum < 0 || durNum > 1825) {
      issues.push({
        rowIndex: originalIndex,
        code,
        field: 'duration',
        message: `Fila ${originalIndex + 1} (${code || '?'}): la duración debe ser un entero entre 0 (hito) y 1825.`,
        severity: 'error',
      });
      durNum = 1;
    }

    const lagNum = parseIntStrict(row.lagText.trim() || '0');
    if (lagNum === null || Math.abs(lagNum) > LAG_LIMIT) {
      issues.push({
        rowIndex: originalIndex,
        code,
        field: 'lag',
        message: `Fila ${originalIndex + 1} (${code || '?'}): el adelanto/retraso debe ser un entero entre -${LAG_LIMIT} y +${LAG_LIMIT} (ej. 0, +2, -1).`,
        severity: 'error',
      });
    }

    let taskId = existing?.id ?? `tbl-${i + 1}-${code.toLowerCase().replace(/[^\p{L}\p{N}_-]/gu, '') || 'x'}`;
    while (!existing && reservedIds.has(taskId)) taskId = `${taskId}-n`;
    reservedIds.add(taskId);
    editedIds.add(taskId);
    if (existing && !has('predecessors')) keepDepsOf.add(taskId);
    if (code && !codeToRowInfo.has(code.toLowerCase())) {
      codeToRowInfo.set(code.toLowerCase(), { taskId, code, originalIndex });
    }

    const isMilestone = durNum === 0 && !pert;
    const hoursPerDay = baseProject.calendar.hoursPerDay || 8;
    const effectiveDur = isMilestone ? 0 : Math.max(1, durNum);

    builtTasks.push({
      id: taskId,
      code: code || `T-${i + 1}`,
      title: title || `Actividad ${code || i + 1}`,
      phaseId: existing?.phaseId ?? defaultPhaseId,
      parentId: existing?.parentId ?? null,
      durationDays: effectiveDur,
      effortHours: isMilestone ? 0 : existing?.effortHours ?? effectiveDur * hoursPerDay,
      progress: existing?.progress ?? 0,
      status: existing?.status ?? 'not-started',
      priority: existing?.priority ?? 'medium',
      isMilestone,
      constraintStartDate: existing?.constraintStartDate ?? null,
      deadlineDate: existing?.deadlineDate ?? null,
      // An explicitly emptied owner stays empty; a paste without an owner column keeps the current one (A-50).
      ownerName: has('owner') ? row.ownerName.trim() : existing?.ownerName ?? '',
      tags: existing?.tags ?? [],
      notes: existing?.notes ?? '',
      order: existing?.order ?? ++newOrder,
      pert,
      academicType: existing?.academicType ?? 'general',
      subjectId: existing?.subjectId ?? null,
      kanbanColumn: existing?.kanbanColumn ?? 'todo',
      responsibilityRole: existing?.responsibilityRole ?? 'R',
    });
  }

  const unedited = baseProject.tasks.filter((task) => !editedIds.has(task.id) && !removed.has(task.id));
  for (const task of unedited) {
    if (!codeToRowInfo.has(task.code.toLowerCase())) {
      codeToRowInfo.set(task.code.toLowerCase(), { taskId: task.id, code: task.code, originalIndex: -1 });
    }
  }
  const knownCodes = new Set(codeToRowInfo.keys());
  const oldDeps = new Map(baseProject.dependencies.map((edge) => [
    JSON.stringify([edge.predecessorId, edge.successorId, edge.type, edge.lagDays]), edge,
  ]));
  const builtDeps: DependencyEdge[] = baseProject.dependencies.filter((edge) =>
    (!editedIds.has(edge.successorId) || keepDepsOf.has(edge.successorId)) && !removed.has(edge.predecessorId) && !removed.has(edge.successorId),
  );
  const edgeKeys = new Set<string>();

  for (let i = 0; i < activeRows.length; i++) {
    const { row, originalIndex } = activeRows[i]!;
    const code = row.code.trim();
    const succInfo = codeToRowInfo.get(code.toLowerCase());
    if (!succInfo || keepDepsOf.has(succInfo.taskId)) continue;

    const lagNum = parseIntStrict(row.lagText.trim() || '0') ?? 0;
    const parsed = parsePredecessorTokens(row.predecessorsText, row.depType, lagNum, knownCodes);
    for (const err of parsed.errors) {
      issues.push({
        rowIndex: originalIndex,
        code,
        field: 'predecessors',
        message: `Fila ${originalIndex + 1} (${code}): ${err}`,
        severity: 'error',
      });
    }
    for (const warning of parsed.warnings) {
      warnings.push({ rowIndex: originalIndex, code, field: 'predecessors', message: `Fila ${originalIndex + 1} (${code}): ${warning}`, severity: 'warning' });
    }

    for (const spec of parsed.specs) {
      const predInfo = codeToRowInfo.get(spec.code.toLowerCase());
      if (!predInfo) {
        issues.push({
          rowIndex: originalIndex,
          code,
          field: 'predecessors',
          message: `Fila ${originalIndex + 1} (${code}): la predecesora "${spec.code}" no existe en la tabla.`,
          severity: 'error',
        });
        continue;
      }
      if (predInfo.taskId === succInfo.taskId) {
        issues.push({
          rowIndex: originalIndex,
          code,
          field: 'predecessors',
          message: `Fila ${originalIndex + 1} (${code}): una actividad no puede depender de sí misma.`,
          severity: 'error',
        });
        continue;
      }
      if (parents.has(predInfo.taskId)) {
        issues.push({ rowIndex: originalIndex, code, field: 'predecessors', severity: 'error',
          message: `Fila ${originalIndex + 1} (${code}): "${spec.code}" es una tarea resumen; enlace sus subtareas.` });
        continue;
      }
      const key = `${predInfo.taskId}->${succInfo.taskId}:${spec.type}:${spec.lagDays}`;
      if (edgeKeys.has(key)) continue;
      edgeKeys.add(key);

      const old = oldDeps.get(JSON.stringify([predInfo.taskId, succInfo.taskId, spec.type, spec.lagDays]));
      builtDeps.push(old ?? {
        id: `tdep-${predInfo.taskId}-${succInfo.taskId}-${spec.type}-${spec.lagDays}`,
        predecessorId: predInfo.taskId,
        successorId: succInfo.taskId,
        type: spec.type,
        lagDays: spec.lagDays,
      });
    }
  }
  if (new Set(builtDeps.map((edge) => edge.id)).size !== builtDeps.length) {
    const seenIds = new Set<string>();
    for (const edge of builtDeps) {
      while (seenIds.has(edge.id)) edge.id = `${edge.id}-n`;
      seenIds.add(edge.id);
    }
  }

  // A summary whose children are all removed keeps the duration it had as a summary, not its old leaf
  // duration (A-34): the change is visible as a warning instead of silently rescheduling the project.
  const orphanDurations = new Map<string, number>();
  if (removed.size) {
    let before: ScheduleResult | null = null;
    for (const parentId of parents) {
      if (!parentId || removed.has(parentId)) continue;
      const children = baseProject.tasks.filter((task) => task.parentId === parentId);
      if (children.length && children.every((child) => removed.has(child.id))) {
        before ??= scheduleProject(baseProject);
        const kept = Math.max(1, before.scheduledById[parentId]?.durationDays ?? 1);
        orphanDurations.set(parentId, kept);
        const parent = existingById.get(parentId)!;
        warnings.push({ rowIndex: null, code: parent.code, severity: 'warning',
          message: `"${parent.title}" se queda sin subtareas: pasa a ser una actividad de ${kept} días (la duración que tenía como resumen).` });
      }
    }
  }

  // Cycle check even before returning
  const replacements = new Map(builtTasks.map((task) => [task.id, task]));
  for (const [parentId, duration] of orphanDurations) {
    const parent = existingById.get(parentId)!;
    if (!replacements.has(parentId)) replacements.set(parentId, { ...parent, durationDays: duration, isMilestone: false });
  }
  const tasks = [
    ...baseProject.tasks.filter((task) => !removed.has(task.id)).map((task) => replacements.get(task.id) ?? task),
    ...builtTasks.filter((task) => !existingById.has(task.id)),
  ];
  const taskIds = tasks.map((t) => t.id);
  const topo = topologicalSort(taskIds, builtDeps);
  if (topo.hasCycles) {
    const cycles = findCycles(taskIds, builtDeps);
    const codeById = new Map(tasks.map((t) => [t.id, t.code]));
    for (const cycle of cycles) {
      const chain = cycle.map((id) => codeById.get(id) ?? id).join(' → ');
      issues.push({
        rowIndex: null,
        field: 'predecessors',
        message: `Dependencia circular detectada: ${chain}. Elimina una predecesora para romper el ciclo.`,
        severity: 'error',
      });
    }
  }

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  const now = new Date().toISOString();
  const taskIdSet = new Set(taskIds);
  const unitLabel = getCalendarDayMode(baseProject.calendar) === 'calendar' ? 'días naturales' : 'días laborables';

  const nextProject: ChronosProject = {
    ...structuredClone(baseProject),
    phases:
      baseProject.phases.length > 0
        ? baseProject.phases
        : [{ id: defaultPhaseId, name: 'Actividades', order: 1, colorTag: '#162436' }],
    tasks,
    dependencies: builtDeps,
    assignments: baseProject.assignments.filter((a) => taskIdSet.has(a.taskId)),
    changeLog: [
      {
        id: `chg-tbl-${Date.now().toString(36)}`,
        timestamp: now,
        action: 'Edición tabular',
        summary: `Actualizadas ${builtTasks.length} actividades (${builtDeps.length} dependencias, calendario en ${unitLabel}).`,
      },
      ...baseProject.changeLog,
    ].slice(0, 60),
    updatedAt: now,
  };

  const schedule = scheduleProject(nextProject, options);
  for (const c of schedule.conflicts) {
    warnings.push({
      rowIndex: null,
      message: c.message,
      severity: c.severity === 'error' ? 'error' : 'warning',
    });
  }

  return { ok: true, project: nextProject, schedule, warnings };
}
