import { seriesIndex } from './recurrence-model.js';
import { readMspdiMoney, writeMspdiMoney, type CostEncoding } from './mspdi-money.js';
import { formatIsoDate, getDayOfWeek, isValidIsoDate, parseIsoDate } from './calendar.js';
import { createQuickGanttProject } from './demoData.js';
import { topologicalSort } from './graph.js';
import { decimalPlaces, isCurrency, projectEconomics } from './management-economics.js';
import {
  MAX_MINOR,
  newManagement,
  type Budget,
  type EconomicBaseline,
  type ExecutionEntry,
  type ExecutionState,
  type Management,
  type Rate,
} from './management-types.js';
import {
  child,
  children,
  childText,
  parseSafeXml,
  xmlEscape,
  type MspdiXmlNode,
} from './mspdi-xml.js';
import { CalendarIndex, ProjectClock, WorkAxis } from './professional-calendar.js';
import { previewMinuteConversion } from './professional-conversion.js';
import { resolveBaselineDuration, resolveTaskDurations, scheduleProfessional, type MinuteSchedule } from './professional-scheduler.js';
import {
  HORIZON_MINUTES,
  MAX_INSTANT,
  MIN_INSTANT,
  MINUTES_PER_DAY,
  PROFESSIONAL_ENGINE,
  emptyMinuteTask,
  type ConstraintKind,
  type MinuteCalendar,
  type TemporalBaselineEntry,
  type MinuteDependency,
  type MinuteResource,
  type MinuteTask,
  type ProfessionalPlan,
  type ResourceType,
  type Shift,
  type TaskType,
  type TimeBasis,
} from './professional-types.js';
import type { ChronosProject, DependencyType } from './types.js';
import { validateProjectPayload } from './validation.js';

export type MspdiCompatibilityStatus =
  | 'exact'
  | 'converted'
  | 'partial'
  | 'unrepresentable'
  | 'pending-external';

export interface MspdiCompatibilityItem {
  category: string;
  field: string;
  status: MspdiCompatibilityStatus;
  count?: number;
  detail: string;
}

export interface MspdiCompatibilityReport {
  direction: 'import' | 'export';
  summary: {
    exact: number;
    converted: number;
    partial: number;
    unrepresentable: number;
    pendingExternal: number;
  };
  items: MspdiCompatibilityItem[];
  warnings: string[];
  nonRepresentableChronosData: string[];
  jsonRecommendation: string;
}

export interface MspdiImportPreview {
  fileName: string;
  projectName: string;
  startDateRaw: string;
  finishDateRaw: string | null;
  statusDateRaw: string | null;
  currencyCode: string;
  proposedTimeZone: string;
  timezoneAmbiguous: boolean;
  counts: {
    tasks: number;
    summaries: number;
    milestones: number;
    dependencies: number;
    calendars: number;
    resources: number;
    assignments: number;
    baselines: number;
    trackingEntries: number;
  };
  compatibility: MspdiCompatibilityReport;
  warnings: string[];
  rawXml: string;
}

export interface MspdiImportOptions {
  costEncoding?: CostEncoding;
  timeZone: string;
  confirmedTimeZone: boolean;
  projectName?: string;
  targetProject?: ChronosProject;
  includeManagement?: boolean;
  recordedAt?: string;
}

export interface MspdiImportResult {
  project: ChronosProject;
  schedule: MinuteSchedule;
  compatibility: MspdiCompatibilityReport;
  warnings: string[];
}

export interface MspdiExportResult {
  xml: string;
  fileName: string;
  compatibility: MspdiCompatibilityReport;
  counts: {
    tasks: number;
    summaries: number;
    milestones: number;
    dependencies: number;
    calendars: number;
    resources: number;
    assignments: number;
    baselines: number;
  };
}

const ELAPSED_FORMATS = new Set([4, 6, 8, 10, 12, 36, 38, 40, 42, 44]);
const CONSTRAINT_FROM_CODE: Record<number, ConstraintKind> = {
  0: 'ASAP',
  1: 'ALAP',
  2: 'MSO',
  3: 'MFO',
  4: 'SNET',
  5: 'SNLT',
  6: 'FNET',
  7: 'FNLT',
};
const CONSTRAINT_TO_CODE: Record<ConstraintKind, number> = {
  ASAP: 0,
  ALAP: 1,
  MSO: 2,
  MFO: 3,
  SNET: 4,
  SNLT: 5,
  FNET: 6,
  FNLT: 7,
};
const DEP_FROM_CODE: Record<number, DependencyType> = {
  0: 'FF',
  1: 'FS',
  2: 'SF',
  3: 'SS',
};
const DEP_TO_CODE: Record<DependencyType, number> = {
  FF: 0,
  FS: 1,
  SF: 2,
  SS: 3,
};
const TASK_TYPE_FROM_CODE: Record<number, TaskType> = {
  0: 'fixed-units',
  1: 'fixed-duration',
  2: 'fixed-work',
};
const TASK_TYPE_TO_CODE: Record<TaskType, number> = {
  'fixed-units': 0,
  'fixed-duration': 1,
  'fixed-work': 2,
};

function slugifyCode(name: string): string {
  const letters = name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 18);
  return letters || 'MSPDI-01';
}

function buildCompatibilitySummary(items: MspdiCompatibilityItem[]): MspdiCompatibilityReport['summary'] {
  return {
    exact: items.filter((item) => item.status === 'exact').length,
    converted: items.filter((item) => item.status === 'converted').length,
    partial: items.filter((item) => item.status === 'partial').length,
    unrepresentable: items.filter((item) => item.status === 'unrepresentable').length,
    pendingExternal: items.filter((item) => item.status === 'pending-external').length,
  };
}

function assertValidTimeZone(zone: string): ProjectClock {
  const clean = zone.trim();
  if (!clean || /^[+-]/.test(clean) || clean.length > 100) {
    throw new Error('Indique una zona horaria IANA válida (por ejemplo, "Europe/Madrid").');
  }
  try {
    return new ProjectClock(clean);
  } catch {
    throw new Error(`La zona horaria "${zone}" no es un identificador IANA válido.`);
  }
}

function parseIntStrict(raw: string, label: string): number {
  if (!/^[+-]?\d+$/.test(raw.trim())) {
    throw new Error(`Valor entero inválido en ${label}: "${raw}".`);
  }
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n)) {
    throw new Error(`Valor fuera de rango seguro en ${label}: "${raw}".`);
  }
  return n;
}

function parseFloatStrict(raw: string, label: string): number {
  const normalized = raw.trim().replace(',', '.');
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(normalized)) {
    throw new Error(`Valor numérico inválido en ${label}: "${raw}".`);
  }
  const n = Number(normalized);
  if (!Number.isFinite(n)) {
    throw new Error(`Número no finito en ${label}: "${raw}".`);
  }
  return n;
}

function parseMspdiDateTime(raw: string, label: string, clock: ProjectClock): { minute: number; hadExplicitOffset: boolean } {
  const clean = raw.trim();
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})?$/i.exec(clean);
  if (!match) {
    throw new Error(`Fecha/hora MSPDI inválida en ${label}: "${raw}".`);
  }
  const datePart = match[1]!;
  if (datePart < '1900-01-01' || datePart > '2399-12-31' || !isValidIsoDate(datePart)) {
    throw new Error(`Fecha fuera de rango válido (1900-2399) en ${label}: "${raw}".`);
  }
  const hh = Number(match[2]!);
  const mm = Number(match[3]!);
  const ss = Number(match[4] ?? '0');
  if (hh > 23 || mm > 59 || ss > 59) {
    throw new Error(`Hora inválida en ${label}: "${raw}".`);
  }
  const offset = match[5];
  let minute: number;
  if (offset) {
    const parsed = Date.parse(clean);
    if (!Number.isFinite(parsed)) {
      throw new Error(`Fecha con desplazamiento inválida en ${label}: "${raw}".`);
    }
    minute = Math.round(parsed / 60000);
  } else {
    minute = clock.parseLocal(`${datePart}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`);
    if (ss >= 30) minute += 1;
  }
  if (minute < MIN_INSTANT || minute > MAX_INSTANT) {
    throw new Error(`Instante fuera de rango permitido en ${label}: "${raw}".`);
  }
  return { minute, hadExplicitOffset: Boolean(offset) };
}

function formatMspdiLocalDateTime(minute: number, clock: ProjectClock): string {
  return `${clock.localText(minute)}:00`;
}

function parseTimeOfDayMinutes(raw: string, label: string): number {
  const match = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(raw.trim());
  if (!match) {
    throw new Error(`Hora de turno inválida en ${label}: "${raw}".`);
  }
  const hh = Number(match[1]!);
  const mm = Number(match[2]!);
  const ss = Number(match[3] ?? '0');
  if (hh > 24 || mm > 59 || ss > 59 || (hh === 24 && (mm > 0 || ss > 0))) {
    throw new Error(`Hora de turno fuera de rango en ${label}: "${raw}".`);
  }
  return hh * 60 + mm + (ss >= 30 ? 1 : 0);
}

function formatTimeOfDay(minute: number, isEnd = false): string {
  const clamped = Math.max(0, Math.min(1440, minute));
  if (clamped === 1440) return isEnd ? '00:00:00' : '23:59:00';
  const hh = Math.floor(clamped / 60);
  const mm = clamped % 60;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00`;
}

function parseIsoDurationMinutes(
  raw: string,
  label: string,
  minutesPerDay: number,
  minutesPerWeek: number,
  daysPerMonth: number,
  isElapsed: boolean,
): { minutes: number; rounded: boolean } {
  const clean = raw.trim();
  if (!clean) return { minutes: 0, rounded: false };
  const match = /^([+-])?P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)W)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(clean);
  if (!match) {
    throw new Error(`Duración ISO 8601 inválida en ${label}: "${raw}".`);
  }
  const hasAny = match.slice(2).some(Boolean);
  if (!hasAny) {
    throw new Error(`Duración ISO 8601 vacía en ${label}: "${raw}".`);
  }
  const sign = match[1] === '-' ? -1 : 1;
  const years = Number(match[2] ?? 0);
  const months = Number(match[3] ?? 0);
  const weeks = Number(match[4] ?? 0);
  const days = Number(match[5] ?? 0);
  const hours = Number(match[6] ?? 0);
  const mins = Number(match[7] ?? 0);
  const secs = Number(match[8] ?? 0);

  const dayMin = isElapsed ? MINUTES_PER_DAY : minutesPerDay;
  const weekMin = isElapsed ? 7 * MINUTES_PER_DAY : minutesPerWeek;
  const monthMin = (isElapsed ? 30 : daysPerMonth) * dayMin;

  const exactMinutes =
    sign *
    (years * 12 * monthMin +
      months * monthMin +
      weeks * weekMin +
      days * dayMin +
      hours * 60 +
      mins +
      secs / 60);

  if (!Number.isFinite(exactMinutes) || Math.abs(exactMinutes) > HORIZON_MINUTES) {
    throw new Error(`Duración fuera de horizonte permitido en ${label}: "${raw}".`);
  }
  const rounded = Math.round(exactMinutes);
  return { minutes: rounded, rounded: Math.abs(exactMinutes - rounded) > 1e-6 };
}

function formatIsoDurationFromMinutes(minutes: number): string {
  const clean = Math.max(0, Math.round(minutes));
  const hours = Math.floor(clean / 60);
  const remMin = clean % 60;
  return `PT${hours}H${remMin}M0S`;
}

function parseWorkingTimes(weekDayNode: MspdiXmlNode, label: string): { shifts: Shift[]; overnightConverted: boolean } {
  const workingFlag = childText(weekDayNode, 'DayWorking');
  if (workingFlag === '0') return { shifts: [], overnightConverted: false };
  const wtContainer = child(weekDayNode, 'WorkingTimes');
  const entries = children(wtContainer, 'WorkingTime');
  if (!entries.length) {
    return workingFlag === '1' ? { shifts: [{ start: 480, end: 720 }, { start: 780, end: 1020 }], overnightConverted: false } : { shifts: [], overnightConverted: false };
  }
  const shifts: Shift[] = [];
  let overnightConverted = false;
  for (const wt of entries) {
    const fromRaw = childText(wt, 'FromTime');
    const toRaw = childText(wt, 'ToTime');
    if (!fromRaw || !toRaw) continue;
    const start = parseTimeOfDayMinutes(fromRaw, `${label}.FromTime`);
    let end = parseTimeOfDayMinutes(toRaw, `${label}.ToTime`);
    if (end === 0) {
      end = 1440;
    } else if (end <= start && start > 0) {
      end += 1440;
      overnightConverted = true;
    }
    if (start >= 1440 || end <= start || end > start + 1440) {
      throw new Error(`Franja horaria inválida en ${label}: ${fromRaw}-${toRaw}.`);
    }
    shifts.push({ start, end });
  }
  shifts.sort((a, b) => a.start - b.start);
  return { shifts, overnightConverted };
}

function expandDateRange(fromIso: string, toIso: string, maxDays = 730): string[] {
  const startDay = parseIsoDate(fromIso);
  const endDay = parseIsoDate(toIso);
  if (endDay < startDay) {
    throw new Error(`Rango de fechas invertido en excepción de calendario: ${fromIso} > ${toIso}.`);
  }
  const count = endDay - startDay + 1;
  if (count > maxDays) {
    throw new Error(`Excepción de calendario demasiado extensa (${count} días; máximo ${maxDays}).`);
  }
  const dates: string[] = [];
  for (let i = 0; i < count; i++) {
    dates.push(formatIsoDate(startDay + i));
  }
  return dates;
}

function minorToDecimalNumber(minor: number, currency: string): number {
  const places = decimalPlaces(currency);
  return Number((minor / 10 ** places).toFixed(places));
}

function hasAnyOffset(projectNode: MspdiXmlNode): boolean {
  const dateCandidates = [
    childText(projectNode, 'StartDate'),
    childText(projectNode, 'FinishDate'),
    childText(projectNode, 'StatusDate'),
  ];
  for (const t of children(child(projectNode, 'Tasks'), 'Task').slice(0, 10)) {
    dateCandidates.push(childText(t, 'Start'), childText(t, 'Finish'), childText(t, 'ConstraintDate'));
  }
  return dateCandidates.some((val) => /(?:Z|[+-]\d{2}:\d{2})$/i.test(val.trim()));
}

function buildNonRepresentableChronosSummary(): string[] {
  return [
    'Escenarios de simulación y su historial de eventos/comparativa de origen.',
    'Registro detallado de riesgos (probabilidad, impacto, prevención, contingencia y revisión).',
    'Incidencias con demora/coste asociado y solicitudes de cambio aprobadas o rechazadas.',
    'Listas de verificación (checklists) y entregables con criterios de aceptación por tarea.',
    'Compromisos de gasto y cadena inmutable de correcciones de ejecución (replaces).',
    'Cartera multi-proyecto (programa, agrupación, prioridad de cartera) y múltiples líneas base económicas.',
    'Estimaciones PERT probabilísticas (O/M/P) y configuración histórica en días enteros.',
  ];
}

function parseMspdiInternal(xmlText: string, fileName: string, options: MspdiImportOptions): MspdiImportResult {
  const root = parseSafeXml(xmlText);
  if (root.localName !== 'Project') {
    throw new Error('XML rechazado: el elemento raíz debe ser <Project> según el esquema MSPDI.');
  }
  if (root.namespaceUri && root.namespaceUri !== 'http://schemas.microsoft.com/project') {
    throw new Error(`XML rechazado: espacio de nombres MSPDI no reconocido ("${root.namespaceUri}").`);
  }

  const compatibilityItems: MspdiCompatibilityItem[] = [];
  const warnings: string[] = [];
  const addCompat = (
    category: string,
    field: string,
    status: MspdiCompatibilityStatus,
    detail: string,
    count?: number,
  ) => {
    compatibilityItems.push({ category, field, status, ...(count !== undefined ? { count } : {}), detail });
  };

  const clock = assertValidTimeZone(options.timeZone);
  const timezoneAmbiguous = !hasAnyOffset(root);
  if (timezoneAmbiguous && !options.confirmedTimeZone) {
    throw new Error('Confirma explícitamente la zona horaria IANA antes de importar fechas MSPDI sin desplazamiento UTC.');
  }
  addCompat(
    'Proyecto y reloj',
    'Zona horaria IANA',
    timezoneAmbiguous ? 'converted' : 'exact',
    timezoneAmbiguous
      ? `MSPDI no incluye zona horaria IANA; fechas locales interpretadas en "${clock.timeZone}" tras confirmación.`
      : `Fechas interpretadas con desplazamiento explícito y zona "${clock.timeZone}".`,
  );

  const minutesPerDayRaw = childText(root, 'MinutesPerDay');
  const minutesPerWeekRaw = childText(root, 'MinutesPerWeek');
  const daysPerMonthRaw = childText(root, 'DaysPerMonth');
  const minutesPerDay = minutesPerDayRaw ? parseIntStrict(minutesPerDayRaw, 'MinutesPerDay') : 480;
  const minutesPerWeek = minutesPerWeekRaw ? parseIntStrict(minutesPerWeekRaw, 'MinutesPerWeek') : minutesPerDay * 5;
  const daysPerMonth = daysPerMonthRaw ? parseIntStrict(daysPerMonthRaw, 'DaysPerMonth') : 20;
  if (minutesPerDay < 1 || minutesPerDay > 1440 || minutesPerWeek < 1 || minutesPerWeek > 10080) {
    throw new Error('Equivalencias MinutesPerDay / MinutesPerWeek fuera de rango válido.');
  }

  if (options.costEncoding === 'chronos-legacy') warnings.push('Escala antigua de Chronos: costes en unidades principales, sin dividir por 100.');
  const currency = (childText(root, 'CurrencyCode') || 'EUR').toUpperCase();
  if (!isCurrency(currency)) throw new Error(`Moneda MSPDI desconocida: ${currency}.`);
  addCompat('Economía', 'Moneda', childText(root, 'CurrencyCode') ? 'exact' : 'converted', `Moneda del proyecto: ${currency}.`);

  const scheduleFromStartRaw = childText(root, 'ScheduleFromStart');
  const startRaw = childText(root, 'StartDate');
  const finishDateRaw = childText(root, 'FinishDate');
  if (scheduleFromStartRaw && !['0','1','true','false'].includes(scheduleFromStartRaw)) {
    throw new Error('ScheduleFromStart debe ser un booleano MSPDI.');
  }
  const backward = scheduleFromStartRaw === '0' || scheduleFromStartRaw === 'false';
  if (backward) {
    if (!finishDateRaw || (!startRaw && !children(child(root, 'Tasks'), 'Task').length)) {
      throw new Error('Para programación inversa se requiere FinishDate y tareas o StartDate.');
    }
    const msg = 'ScheduleFromStart=0. Se programa desde FinishDate. StartDate es informativo, no un inicio mínimo. Revisa preferencias ASAP y fechas al recalcular.';
    warnings.push(msg);
    addCompat('Proyecto y reloj', 'Programación inversa', 'partial', msg);
  } else if (!startRaw) throw new Error('MSPDI inválido: falta <StartDate> del proyecto.');
  const projectStart = parseMspdiDateTime(startRaw || finishDateRaw, 'Project.StartDate', clock).minute;
  const origin = backward ? parseMspdiDateTime(finishDateRaw, 'Project.FinishDate', clock).minute : projectStart;
  const statusRaw = childText(root, 'StatusDate');
  const parsedStatusAt = statusRaw ? parseMspdiDateTime(statusRaw, 'Project.StatusDate', clock).minute : null;

  // --- Calendars ---
  const calNodes = children(child(root, 'Calendars'), 'Calendar');
  const seenCalendarUids = new Set<number>();
  interface RawCal {
    uid: number;
    name: string;
    isBase: boolean;
    baseUid: number | null;
    weekOverrides: Map<number, Shift[]>;
    exceptions: Array<{ date: string; shifts: Shift[]; label: string }>;
    overnightCount: number;
  }
  const rawCalendars = new Map<number, RawCal>();
  let totalExceptions = 0;
  let totalOvernightShifts = 0;

  for (const calNode of calNodes) {
    const uidText = childText(calNode, 'UID');
    if (!uidText) throw new Error('Calendario MSPDI sin <UID>.');
    const uid = parseIntStrict(uidText, 'Calendar.UID');
    if (seenCalendarUids.has(uid)) {
      throw new Error(`Calendario MSPDI duplicado con UID ${uid}.`);
    }
    seenCalendarUids.add(uid);
    const name = childText(calNode, 'Name') || `Calendario ${uid}`;
    const isBase = childText(calNode, 'IsBaseCalendar') !== '0';
    const baseUidText = childText(calNode, 'BaseCalendarUID');
    const baseUid = baseUidText && parseIntStrict(baseUidText, 'BaseCalendarUID') > 0
      ? parseIntStrict(baseUidText, 'BaseCalendarUID')
      : null;

    const weekOverrides = new Map<number, Shift[]>();
    const exceptionsMap = new Map<string, { date: string; shifts: Shift[]; label: string }>();
    let overnightCount = 0;

    for (const wd of children(child(calNode, 'WeekDays'), 'WeekDay')) {
      const dayTypeText = childText(wd, 'DayType');
      const dayType = dayTypeText ? parseIntStrict(dayTypeText, `Calendar(${uid}).DayType`) : -1;
      const period = child(wd, 'TimePeriod');
      if (dayType === 0 && period) {
        const fromDate = childText(period, 'FromDate').slice(0, 10);
        const toDate = (childText(period, 'ToDate') || fromDate).slice(0, 10);
        if (!isValidIsoDate(fromDate) || !isValidIsoDate(toDate)) {
          throw new Error(`Fecha de excepción inválida en calendario ${name}.`);
        }
        const { shifts, overnightConverted } = parseWorkingTimes(wd, `Calendar(${uid}).Exception`);
        if (overnightConverted) overnightCount++;
        const exLabel = childText(wd, 'Name') || 'Excepción de calendario';
        for (const iso of expandDateRange(fromDate, toDate)) {
          exceptionsMap.set(iso, { date: iso, shifts, label: exLabel.slice(0, 200) });
        }
      } else if (dayType >= 1 && dayType <= 7) {
        if (baseUid !== null && !childText(wd, 'DayWorking') && !child(wd, 'WorkingTimes')) continue;
        const { shifts, overnightConverted } = parseWorkingTimes(wd, `Calendar(${uid}).Day(${dayType})`);
        if (overnightConverted) overnightCount++;
        weekOverrides.set(dayType - 1, shifts);
      }
    }

    for (const ex of children(child(calNode, 'Exceptions'), 'Exception')) {
      const period = child(ex, 'TimePeriod');
      if (!period) continue;
      const fromDate = childText(period, 'FromDate').slice(0, 10);
      const toDate = (childText(period, 'ToDate') || fromDate).slice(0, 10);
      if (!isValidIsoDate(fromDate) || !isValidIsoDate(toDate)) {
        throw new Error(`Fecha de excepción inválida en calendario ${name}.`);
      }
      const { shifts, overnightConverted } = parseWorkingTimes(ex, `Calendar(${uid}).Exceptions`);
      if (overnightConverted) overnightCount++;
      const exLabel = childText(ex, 'Name') || 'Festivo / excepción';
      for (const iso of expandDateRange(fromDate, toDate)) {
        exceptionsMap.set(iso, { date: iso, shifts, label: exLabel.slice(0, 200) });
      }
    }

    totalExceptions += exceptionsMap.size;
    totalOvernightShifts += overnightCount;
    rawCalendars.set(uid, {
      uid,
      name,
      isBase,
      baseUid,
      weekOverrides,
      exceptions: [...exceptionsMap.values()].sort((a, b) => a.date.localeCompare(b.date)),
      overnightCount,
    });
  }

  const defaultWeek = (): Shift[][] =>
    Array.from({ length: 7 }, (_, day) => (day >= 1 && day <= 5 ? [{ start: 480, end: 720 }, { start: 780, end: 1020 }] : []));

  const resolvedCalendars = new Map<number, MinuteCalendar>();
  const resolveCalendar = (uid: number, visiting = new Set<number>()): MinuteCalendar => {
    const cached = resolvedCalendars.get(uid);
    if (cached) return cached;
    const raw = rawCalendars.get(uid);
    if (!raw) throw new Error(`Referencia a calendario inexistente (CalendarUID=${uid}).`);
    if (visiting.has(uid)) throw new Error(`Herencia circular en calendarios (CalendarUID=${uid}).`);
    visiting.add(uid);

    const parent = raw.baseUid !== null ? resolveCalendar(raw.baseUid, visiting) : null;
    const baseWeek = parent ? parent.week.map((day) => day.map((s) => ({ ...s }))) : defaultWeek();
    for (const [dayIdx, shifts] of raw.weekOverrides) {
      baseWeek[dayIdx] = shifts.map((s) => ({ ...s }));
    }
    const mergedExceptions = new Map<string, { date: string; shifts: Shift[]; label: string }>();
    for (const ex of parent?.exceptions ?? []) mergedExceptions.set(ex.date, ex);
    for (const ex of raw.exceptions) mergedExceptions.set(ex.date, ex);

    const cal: MinuteCalendar = {
      id: `mspdi-cal-${uid}`,
      name: raw.name.slice(0, 200) || `Calendario ${uid}`,
      week: baseWeek,
      exceptions: [...mergedExceptions.values()],
    };
    resolvedCalendars.set(uid, cal);
    return cal;
  };

  for (const uid of rawCalendars.keys()) resolveCalendar(uid);

  let projectCalendarUid = childText(root, 'CalendarUID')
    ? parseIntStrict(childText(root, 'CalendarUID'), 'Project.CalendarUID')
    : (rawCalendars.keys().next().value ?? 1);

  if (!resolvedCalendars.has(projectCalendarUid)) {
    if (resolvedCalendars.size === 0) {
      resolvedCalendars.set(1, {
        id: 'standard',
        name: 'Calendario estándar importado',
        week: defaultWeek(),
        exceptions: [],
      });
      projectCalendarUid = 1;
      warnings.push('El archivo XML no declaraba calendarios; se creó el calendario laboral estándar de 8 h.');
    } else if (!childText(root, 'CalendarUID')) {
      projectCalendarUid = rawCalendars.keys().next().value!;
    } else {
      throw new Error(`El calendario del proyecto CalendarUID=${projectCalendarUid} no existe en <Calendars>.`);
    }
  }

  addCompat(
    'Calendarios',
    'Calendarios base, jornadas partidas y excepciones',
    totalOvernightShifts ? 'converted' : 'exact',
    `Importados ${resolvedCalendars.size} calendario(s) y ${totalExceptions} excepción(es) de fecha.${totalOvernightShifts ? ` Se adaptaron ${totalOvernightShifts} franja(s) nocturna(s).` : ''}`,
    resolvedCalendars.size,
  );

  // --- Resources ---
  const resNodes = children(child(root, 'Resources'), 'Resource');
  const seenResUids = new Set<number>();
  const resourceByUid = new Map<number, MinuteResource>();
  const resourceRateByUid = new Map<number, number>();
  const resourceDatedRatesByUid = new Map<number, Array<{ from: number; amount: number }>>();
  let availabilityCount = 0;
  let datedRatePeriodCount = 0;
  let unknownRateCount = 0;

  const sentinelValues = new Map<string, string[]>([
    ['UID', ['-65535']], ['Name', ['']], ['Type', ['1']], ['IsNull', ['0', '1']],
    ['MaxUnits', ['1']], ['PeakUnits', ['1']], ['OverAllocated', ['0']], ['CanLevel', ['0']],
    ['StandardRateFormat', ['3']], ['OvertimeRateFormat', ['3']], ['IsGeneric', ['0']],
    ['IsInactive', ['0']], ['IsEnterprise', ['0']], ['IsBudget', ['0']], ['AvailabilityPeriods', ['']],
  ]);
  for (const resNode of resNodes) {
    if (childText(resNode, 'IsNull') === '1' && !childText(resNode, 'UID').startsWith('-')) continue;
    const uidText = childText(resNode, 'UID');
    if (!uidText) throw new Error('Recurso MSPDI sin <UID>.');
    const uid = parseIntStrict(uidText, 'Resource.UID');
    if (seenResUids.has(uid)) {
      throw new Error(`Recurso MSPDI duplicado con UID ${uid}.`);
    }
    seenResUids.add(uid);
    const name = childText(resNode, 'Name');
    if (uid === -65535 && !name &&
        new Set(resNode.children.map(n => n.localName)).size === resNode.children.length &&
        resNode.children.every(node => !node.children.length && sentinelValues.get(node.localName)?.includes(node.text.trim()))) {
      continue;
    }
    if (uid < 0) throw new Error(`Recurso MSPDI inválido UID=${uid}.`);
    if (uid === 0 && !name) continue;
    if (!name) throw new Error(`Recurso MSPDI UID=${uid} sin nombre.`);

    const typeCode = childText(resNode, 'Type') ? parseIntStrict(childText(resNode, 'Type'), `Resource(${uid}).Type`) : 1;
    let kind: ResourceType = 'person';
    if (typeCode === 0) kind = 'material';
    else if (typeCode === 2) kind = 'service';

    const maxUnitsRaw = childText(resNode, 'MaxUnits');
    const maxUnits = maxUnitsRaw ? parseFloatStrict(maxUnitsRaw, `Resource(${uid}).MaxUnits`) : 1;
    if (maxUnits < 0 || maxUnits > 100) {
      throw new Error(`MaxUnits fuera de rango en recurso "${name}": ${maxUnits}.`);
    }

    const calUidRaw = childText(resNode, 'CalendarUID');
    let resCalId: string | null = null;
    if (kind !== 'material' && calUidRaw) {
      const calUid = parseIntStrict(calUidRaw, `Resource(${uid}).CalendarUID`);
      if (calUid > 0) {
        if (!resolvedCalendars.has(calUid)) {
          throw new Error(`Recurso "${name}" referencia un calendario inexistente (CalendarUID=${calUid}).`);
        }
        const raw = rawCalendars.get(calUid);
        const inherited = raw?.baseUid != null && !raw.weekOverrides.size && !raw.exceptions.length;
        resCalId = resolvedCalendars.get(inherited ? raw.baseUid! : calUid)!.id;
      }
    }

    const materialLabel = childText(resNode, 'MaterialLabel') || (kind === 'material' ? 'ud' : '');
    const rateRaw = childText(resNode, 'StandardRate');
    let hourlyRate: number | null = null;
    if (rateRaw !== '') {
      const num = parseFloatStrict(rateRaw, `Resource(${uid}).StandardRate`);
      if (num < 0 || num > 1e9) throw new Error(`Tarifa inválida en recurso "${name}".`);
      hourlyRate = num;
      const minorRate = readMspdiMoney(rateRaw, currency, 'StandardRate');
      resourceRateByUid.set(uid, minorRate);
      if (Math.abs(minorToDecimalNumber(minorRate, currency) - num) > 1e-9) {
        warnings.push(`Recurso "${name}" (UID ${uid}): tarifa ${num} redondeada a ${minorToDecimalNumber(minorRate, currency)} ${currency} para el motor económico.`);
      }
    }

    const periodMap = new Map<number, number>();
    const rateNodes = children(child(resNode, 'Rates'), 'Rate')
      .filter(node => ['', '0'].includes(childText(node, 'RateTable')));
    // Both bundled writers repeat the inclusive end at the next start
    // and replace the first start with the calendar epoch. Keep that
    // explicit date, but do not bill the shared minute twice.
    const sharedBoundary = rateNodes.length > 1 &&
      childText(rateNodes[0]!, 'RatesFrom') === '1984-01-01T00:00:00' &&
      rateNodes.slice(1).every((node, i) => childText(node, 'RatesFrom') !== '' &&
        childText(node, 'RatesFrom') === childText(rateNodes[i]!, 'RatesTo'));
    if (sharedBoundary) {
      warnings.push(`Recurso ${uid}: tabla con origen en 1984 y límites compartidos. Se conserva esa fecha inicial y cada nueva tarifa comienza tras el último minuto de la anterior. Comprueba los tramos.`);
    }
    for (const [index, rateNode] of rateNodes.entries()) {
      const pStdRaw = childText(rateNode, 'StandardRate');
      if (pStdRaw === '') continue;
      const pNum = parseFloatStrict(pStdRaw, `Resource(${uid}).Rates.Rate.StandardRate`);
      if (pNum < 0 || pNum > 1e9) throw new Error(`Tarifa temporal inválida en recurso "${name}".`);
      const fromText = childText(rateNode, 'RatesFrom');
      const fromMin = fromText ? parseMspdiDateTime(fromText, `Resource(${uid}).RatesFrom`, clock).minute : projectStart;
      const rounded = readMspdiMoney(pStdRaw, currency, 'StandardRate');
      if (minorToDecimalNumber(rounded, currency) !== pNum) {
        warnings.push(`Recurso ${uid}: tarifa temporal ${pNum} redondeada a la precisión de ${currency}.`);
      }
      periodMap.set(fromMin + (sharedBoundary && index > 0 ? 1 : 0), rounded);
    }
    if (periodMap.size > 0) {
      const periods = [...periodMap.entries()]
        .map(([from, amount]) => ({ from, amount }))
        .sort((a, b) => a.from - b.from);
      resourceDatedRatesByUid.set(uid, periods);
      datedRatePeriodCount += periods.length;
      const refMin = parsedStatusAt ?? projectStart;
      const effective = periods.filter((p) => p.from <= refMin).at(-1);
      if (effective && effective.amount !== resourceRateByUid.get(uid)) {
        if (hourlyRate !== null) warnings.push(`Recurso ${uid}: se aplica la tarifa vigente en la fecha de seguimiento en lugar de StandardRate.`);
        hourlyRate = minorToDecimalNumber(effective.amount, currency);
      }
    }
    if (hourlyRate === null && !periodMap.size) {
      unknownRateCount++;
    }

    const availability: Array<{ start: number; end: number; capacityPct: number }> = [];
    for (const period of children(child(resNode, 'AvailabilityPeriods'), 'AvailabilityPeriod')) {
      const fromText = childText(period, 'AvailableFrom');
      const toText = childText(period, 'AvailableTo');
      const unitsText = childText(period, 'AvailableUnits');
      if (!fromText || !toText) continue;
      const start = parseMspdiDateTime(fromText, `Resource(${uid}).AvailableFrom`, clock).minute;
      const end = parseMspdiDateTime(toText, `Resource(${uid}).AvailableTo`, clock).minute;
      const cap = unitsText ? parseFloatStrict(unitsText, `Resource(${uid}).AvailableUnits`) * 100 : 100;
      if (end > start && cap >= 0 && cap <= 10_000) {
        availability.push({ start, end, capacityPct: cap });
        availabilityCount++;
      }
    }
    availability.sort((a, b) => a.start - b.start);

    const resource: MinuteResource = {
      id: `mspdi-res-${uid}`,
      name: name.slice(0, 200),
      kind,
      calendarId: kind === 'material' ? null : resCalId,
      capacityPct: kind === 'material' ? null : Number((maxUnits * 100).toFixed(4)),
      rate: hourlyRate,
      unit: materialLabel.slice(0, 30),
      availability: kind === 'material' ? [] : availability,
      source: `MSPDI Resource UID ${uid}`,
    };
    resourceByUid.set(uid, resource);
  }

  if (resourceByUid.size > 0) {
    addCompat(
      'Recursos',
      'Trabajo, material, coste, capacidad y disponibilidad',
      availabilityCount || datedRatePeriodCount || unknownRateCount ? 'converted' : 'exact',
      `Importados ${resourceByUid.size} recurso(s)${availabilityCount ? ` (${availabilityCount} franja(s) de disponibilidad)` : ''}${datedRatePeriodCount ? ` (${datedRatePeriodCount} tramo(s) de tarifa)` : ''}${unknownRateCount ? ` (${unknownRateCount} sin tarifa definida -> null)` : ''}.`,
      resourceByUid.size,
    );
  }

  // --- Tasks ---
  const taskNodes = children(child(root, 'Tasks'), 'Task');
  if (taskNodes.some(node=>['1','true'].includes(childText(node,'Recurring')))) {
    warnings.push('Recurring indica recurrencia. Sólo se importan las tareas presentes, sin reconstruir reglas ni excepciones.');
  }
  const seenTaskUids = new Set<number>();
  let rootProjectSummaryName = '';

  interface ParsedTaskMeta {
    uid: number;
    id: number;
    outlineLevel: number;
    isSummaryXml: boolean;
    isMilestoneXml: boolean;
    task: MinuteTask;
    fixedCostRaw: string;
    costRaw: string;
    remainingCostRaw: string;
    actualCostRaw: string;
    baselineStartRaw: string;
    baselineFinishRaw: string;
    baselineBasis: TimeBasis;
    baselineDurationRaw: string;
    baselineWorkRaw: string;
    baselineCostRaw: string;
    percentCompleteRaw: string;
    percentWorkRaw: string;
    actualStartRaw: string;
    actualFinishRaw: string;
    actualWorkRaw: string;
    remainingWorkRaw: string;
    remainingDurationRaw: string;
    rawPredecessors: MspdiXmlNode[];
    plannedStartMin: number | null;
    plannedFinishMin: number | null;
    hadElapsedDuration: boolean;
  }

  const parsedTasks: ParsedTaskMeta[] = [];
  let elapsedDurationCount = 0;

  for (const tNode of taskNodes) {
    if (childText(tNode, 'IsNull') === '1') continue;
    const uidText = childText(tNode, 'UID');
    if (!uidText) throw new Error('Tarea MSPDI sin <UID>.');
    const uid = parseIntStrict(uidText, 'Task.UID');
    if (seenTaskUids.has(uid)) {
      throw new Error(`Tarea MSPDI duplicada con UID ${uid}.`);
    }
    seenTaskUids.add(uid);

    const name = childText(tNode, 'Name');
    if (uid === 0) {
      rootProjectSummaryName = name;
      continue;
    }
    if (!name) {
      throw new Error(`Tarea MSPDI UID=${uid} sin <Name>.`);
    }

    const idText = childText(tNode, 'ID');
    const displayId = idText ? parseIntStrict(idText, `Task(${uid}).ID`) : parsedTasks.length + 1;
    const outlineLevel = childText(tNode, 'OutlineLevel')
      ? parseIntStrict(childText(tNode, 'OutlineLevel'), `Task(${uid}).OutlineLevel`)
      : 1;
    const isSummaryXml = childText(tNode, 'Summary') === '1';
    const isMilestoneXml = childText(tNode, 'Milestone') === '1';

    const durFormat = childText(tNode, 'DurationFormat')
      ? parseIntStrict(childText(tNode, 'DurationFormat'), `Task(${uid}).DurationFormat`)
      : 7;
    const basis: TimeBasis = ELAPSED_FORMATS.has(durFormat) ? 'elapsed' : 'working';
    if (basis === 'elapsed') elapsedDurationCount++;

    const durText = childText(tNode, 'Duration');
    const durParsed = isMilestoneXml
      ? { minutes: 0, rounded: false }
      : durText
        ? parseIsoDurationMinutes(durText, `Task(${uid}).Duration`, minutesPerDay, minutesPerWeek, daysPerMonth, basis === 'elapsed')
        : null;

    const plannedStartMin = childText(tNode, 'Start')
      ? parseMspdiDateTime(childText(tNode, 'Start'), `Task(${uid}).Start`, clock).minute
      : null;
    const plannedFinishMin = childText(tNode, 'Finish')
      ? parseMspdiDateTime(childText(tNode, 'Finish'), `Task(${uid}).Finish`, clock).minute
      : null;

    let duration = durParsed?.minutes ?? (plannedStartMin !== null && plannedFinishMin !== null ? Math.max(0, plannedFinishMin - plannedStartMin) : 0);
    if (durParsed?.rounded) {
      warnings.push(`Tarea "${name}" (UID ${uid}): duración redondeada al minuto entero más cercano.`);
    }

    const calUidText = childText(tNode, 'CalendarUID');
    let taskCalId: string | null = null;
    if (calUidText) {
      const cUid = parseIntStrict(calUidText, `Task(${uid}).CalendarUID`);
      if (cUid > 0) {
        if (!resolvedCalendars.has(cUid)) {
          throw new Error(`Tarea "${name}" (UID ${uid}) referencia calendario inexistente CalendarUID=${cUid}.`);
        }
        if (cUid !== projectCalendarUid) {
          taskCalId = resolvedCalendars.get(cUid)!.id;
        }
      }
    }

    const typeCode = childText(tNode, 'Type') ? parseIntStrict(childText(tNode, 'Type'), `Task(${uid}).Type`) : 1;
    const taskType: TaskType = TASK_TYPE_FROM_CODE[typeCode] ?? 'fixed-duration';
    const workText = childText(tNode, 'Work');
    const workMinutes = workText
      ? parseIsoDurationMinutes(workText, `Task(${uid}).Work`, minutesPerDay, minutesPerWeek, daysPerMonth, false).minutes
      : null;

    const prioRaw = childText(tNode, 'Priority') ? parseIntStrict(childText(tNode, 'Priority'), `Task(${uid}).Priority`) : 500;
    const priority = Math.max(0, Math.min(100, Math.round(prioRaw / 10)));

    const cTypeCode = childText(tNode, 'ConstraintType')
      ? parseIntStrict(childText(tNode, 'ConstraintType'), `Task(${uid}).ConstraintType`)
      : backward ? 1 : 0;
    const constraintKind = CONSTRAINT_FROM_CODE[cTypeCode];
    if (!constraintKind) {
      throw new Error(`Tipo de restricción no reconocido (${cTypeCode}) en tarea "${name}" (UID ${uid}).`);
    }
    const cDateRaw = childText(tNode, 'ConstraintDate');
    let constraintAt: number | null = null;
    if (constraintKind !== 'ASAP' && constraintKind !== 'ALAP') {
      if (!cDateRaw) {
        throw new Error(`La tarea "${name}" (UID ${uid}) tiene restricción ${constraintKind} sin <ConstraintDate>.`);
      }
      constraintAt = parseMspdiDateTime(cDateRaw, `Task(${uid}).ConstraintDate`, clock).minute;
      if (Math.abs(constraintAt - origin) > HORIZON_MINUTES) {
        throw new Error(`Fecha de restricción fuera del horizonte en tarea "${name}" (UID ${uid}).`);
      }
    }

    const deadlineRaw = childText(tNode, 'Deadline');
    let deadline: number | null = null;
    if (deadlineRaw) {
      deadline = parseMspdiDateTime(deadlineRaw, `Task(${uid}).Deadline`, clock).minute;
      if (Math.abs(deadline - origin) > HORIZON_MINUTES) {
        throw new Error(`Fecha límite fuera del horizonte en tarea "${name}" (UID ${uid}).`);
      }
    }

    const isManual = childText(tNode, 'Manual') === '1';
    let manual: { start: number; end: number } | null = null;
    if (isManual && plannedStartMin !== null && plannedFinishMin !== null && plannedFinishMin >= plannedStartMin) {
      if (Math.abs(plannedStartMin - origin) <= HORIZON_MINUTES && Math.abs(plannedFinishMin - origin) <= HORIZON_MINUTES) {
        manual = { start: plannedStartMin, end: plannedFinishMin };
      }
    }

    const code = (childText(tNode, 'OutlineNumber') || `UID-${uid}`).slice(0, 80);
    const notes = childText(tNode, 'Notes').slice(0, 10_000);
    const task: MinuteTask = {
      ...emptyMinuteTask(`mspdi-task-${uid}`, name.slice(0, 500), duration),
      code,
      parentId: null,
      owner: '',
      calendarId: taskCalId,
      basis,
      type: taskType,
      work: taskType === 'fixed-duration' ? null : workMinutes,
      assignments: [],
      constraint: { kind: constraintKind, at: constraintAt },
      deadline,
      manual,
      priority,
      source: `MSPDI UID ${uid} (ID ${displayId})`,
      ...(notes ? { notes } : {}),
    };

    parsedTasks.push({
      uid,
      id: displayId,
      outlineLevel: Math.max(1, outlineLevel),
      isSummaryXml,
      isMilestoneXml,
      task,
      fixedCostRaw: childText(tNode, 'FixedCost'),
      costRaw: childText(tNode, 'Cost'),
      remainingCostRaw: childText(tNode, 'RemainingCost'),
      actualCostRaw: childText(tNode, 'ActualCost'),
      baselineStartRaw: '',
      baselineFinishRaw: '',
      baselineBasis: basis,
      baselineDurationRaw: '',
      baselineWorkRaw: '',
      baselineCostRaw: '',
      percentCompleteRaw: childText(tNode, 'PercentComplete'),
      percentWorkRaw: childText(tNode, 'PercentWorkComplete'),
      actualStartRaw: childText(tNode, 'ActualStart'),
      actualFinishRaw: childText(tNode, 'ActualFinish'),
      actualWorkRaw: childText(tNode, 'ActualWork'),
      remainingWorkRaw: childText(tNode, 'RemainingWork'),
      remainingDurationRaw: childText(tNode, 'RemainingDuration'),
      rawPredecessors: children(tNode, 'PredecessorLink'),
      plannedStartMin,
      plannedFinishMin,
      hadElapsedDuration: basis === 'elapsed',
    });

    const bl0 = children(tNode, 'Baseline').find((b) => childText(b, 'Number') === '0' || !childText(b, 'Number'));
    if (bl0) {
      const meta = parsedTasks[parsedTasks.length - 1]!;
      meta.baselineStartRaw = childText(bl0, 'Start');
      meta.baselineFinishRaw = childText(bl0, 'Finish');
      const format = childText(bl0, 'DurationFormat');
      if (format) meta.baselineBasis = ELAPSED_FORMATS.has(parseIntStrict(format, 'Baseline.DurationFormat')) ? 'elapsed' : 'working';
      meta.baselineDurationRaw = childText(bl0, 'Duration');
      meta.baselineWorkRaw = childText(bl0, 'Work');
      meta.baselineCostRaw = childText(bl0, 'Cost');
    }
  }

  // Reconstruct WBS parentId from OutlineLevel stack
  const levelStack: Array<{ level: number; id: string }> = [];
  let outlineJumpWarned = false;
  for (const meta of parsedTasks) {
    while (levelStack.length && levelStack[levelStack.length - 1]!.level >= meta.outlineLevel) {
      levelStack.pop();
    }
    const parent = levelStack.at(-1);
    if (parent && meta.outlineLevel > parent.level + 1 && !outlineJumpWarned) {
      outlineJumpWarned = true;
      warnings.push('Alguna tarea salta más de un nivel en <OutlineLevel>; se vinculó al ancestro inmediato superior.');
    }
    meta.task.parentId = parent?.id ?? null;
    levelStack.push({ level: meta.outlineLevel, id: meta.task.id });
  }

  // Deduplicate codes cleanly while preserving traceability
  const usedCodes = new Set<string>();
  for (const meta of parsedTasks) {
    let code = (meta.task.code ?? `UID-${meta.uid}`).trim();
    if (usedCodes.has(code.toLowerCase())) {
      code = `UID-${meta.uid}`;
      let suffix = 2;
      while (usedCodes.has(code.toLowerCase())) code = `UID-${meta.uid}-${suffix++}`;
    }
    meta.task.code = code.slice(0, 80);
    usedCodes.add(code.toLowerCase());
  }

  const metaByUid = new Map(parsedTasks.map((m) => [m.uid, m]));
  const parentIds = new Set(parsedTasks.flatMap((m) => (m.task.parentId ? [m.task.parentId] : [])));

  // --- Assignments (before task type check so fixed-work knows if renewable resources exist) ---
  const assignNodes = children(child(root, 'Assignments'), 'Assignment');
  let validAssignments = 0;
  let droppedSummaryAssignments = 0;
  const taskMaterialExtraCost = new Map<string, number>();

  const unassigned = new Set<number>();
  const syntheticFields = new Set(['UID', 'TaskUID', 'ResourceUID', 'PercentWorkComplete', 'ActualWork',
    'Start', 'Finish', 'HasFixedRateUnits', 'FixedMaterial', 'LevelingDelayFormat', 'RemainingWork', 'Units', 'Work']);
  for (const aNode of assignNodes) {
    const taskUidText = childText(aNode, 'TaskUID');
    const resUidText = childText(aNode, 'ResourceUID');
    if (!taskUidText || !resUidText) throw new Error('Asignación sin TaskUID o ResourceUID.');
    const taskUid = parseIntStrict(taskUidText, 'Assignment.TaskUID');
    const resUid = parseIntStrict(resUidText, 'Assignment.ResourceUID');
    if (resUid === -65535) {
      // Both writers can synthesize work for an unstaffed task. MPXJ can
      // omit the resource row. Require corroborating task-level evidence.
      const meta = metaByUid.get(taskUid);
      const minutes = (tag: string) => parseIsoDurationMinutes(childText(aNode, tag), tag,
        minutesPerDay, minutesPerWeek, daysPerMonth, false).minutes;
      const matchesDate = (tag: string, expected: number | null) => {
        const value = childText(aNode, tag);
        return !value || parseMspdiDateTime(value, tag, clock).minute === expected;
      };
      if (!meta || parentIds.has(meta.task.id) || meta.task.assignments.length || unassigned.has(taskUid) ||
          !matchesDate('Start', meta.plannedStartMin) || !matchesDate('Finish', meta.plannedFinishMin) ||
          !meta.actualWorkRaw || meta.actualWorkRaw !== childText(aNode, 'ActualWork') ||
          (meta.remainingWorkRaw && meta.remainingWorkRaw !== childText(aNode, 'RemainingWork')) ||
          childText(aNode, 'Units') !== '1' || childText(aNode, 'FixedMaterial') !== '0' ||
          childText(aNode, 'HasFixedRateUnits') !== '1' ||
          new Set(aNode.children.map(n => n.localName)).size !== aNode.children.length ||
          aNode.children.some(n => !syntheticFields.has(n.localName) || n.children.length) ||
          minutes('ActualWork') + minutes('RemainingWork') !== minutes('Work')) {
        throw new Error('Asignación incoherente al recurso centinela ResourceUID=-65535.');
      }
      meta.remainingWorkRaw = childText(aNode, 'RemainingWork');
      unassigned.add(taskUid);
      warnings.push(`Tarea ${taskUid}: trabajo sin recurso, conservado sin asignación ficticia.`);
      continue;
    }
    if (unassigned.has(taskUid)) throw new Error('Asignación real incompatible con el recurso centinela.');
    if (resUid < 0) throw new Error(`Asignación con ResourceUID inválido: ${resUid}.`);
    if (taskUid === 0 || resUid === 0) {
      if ((taskUid && !metaByUid.has(taskUid)) || (resUid && !resourceByUid.has(resUid))) {
        throw new Error('Asignación con referencia inexistente.');
      }
      continue;
    }
    const tMeta = metaByUid.get(taskUid);
    if (!tMeta) {
      throw new Error(`Asignación referencia una tarea inexistente (TaskUID=${taskUid}).`);
    }
    const res = resourceByUid.get(resUid);
    if (!res) {
      throw new Error(`Asignación referencia un recurso inexistente (ResourceUID=${resUid}).`);
    }
    if (parentIds.has(tMeta.task.id)) {
      droppedSummaryAssignments++;
      continue;
    }
    const unitsText = childText(aNode, 'Units');
    const unitsVal = unitsText ? parseFloatStrict(unitsText, 'Assignment.Units') : 1;
    const amount = res.kind === 'material' ? Math.max(0.0001, unitsVal) : Math.max(0.0001, unitsVal * 100);
    const existing = tMeta.task.assignments.find((a) => a.resourceId === res.id);
    if (existing) {
      existing.amount += amount;
    } else {
      tMeta.task.assignments.push({ resourceId: res.id, amount });
      if (!tMeta.task.owner) tMeta.task.owner = res.name;
    }
    const aCostText = options.includeManagement === false ? '' : childText(aNode, 'Cost');
    if (aCostText) {
      const aCost = readMspdiMoney(aCostText, currency, 'Assignment.Cost', options.costEncoding);
      taskMaterialExtraCost.set(tMeta.task.id, (taskMaterialExtraCost.get(tMeta.task.id) ?? 0) + aCost);
    }
    validAssignments++;
  }

  // Enforce validateProfessionalPlan invariants on summary tasks + fixed-work without renewable resources
  let summaryStripped = 0;
  let fixedWorkConverted = 0;
  for (const meta of parsedTasks) {
    if (parentIds.has(meta.task.id)) {
      const hadSummaryExtra =
        meta.task.manual !== null ||
        meta.task.constraint.kind !== 'ASAP' ||
        meta.task.deadline !== null ||
        meta.task.work !== null ||
        meta.task.calendarId !== null;
      if (hadSummaryExtra) summaryStripped++;
      meta.task.duration = 0;
      meta.task.type = 'fixed-duration';
      meta.task.work = null;
      meta.task.manual = null;
      meta.task.assignments = [];
      meta.task.constraint = { kind: 'ASAP', at: null };
      meta.task.deadline = null;
      meta.task.calendarId = null;
      continue;
    }

    const hasRenewable = meta.task.assignments.some((a) => {
      const r = [...resourceByUid.values()].find((item) => item.id === a.resourceId);
      return r && r.kind !== 'material';
    });
    if ((meta.task.type === 'fixed-work' || meta.task.type === 'fixed-units') && meta.task.work !== null && !hasRenewable) {
      meta.task.type = 'fixed-duration';
      meta.task.work = null;
      fixedWorkConverted++;
    }
  }

  if (droppedSummaryAssignments > 0 || summaryStripped > 0) {
    const msg = `En Chronos las tareas resumen calculan su intervalo desde sus subtareas; se omitieron ${droppedSummaryAssignments} asignaciones y ${summaryStripped} restricciones/campos directos sobre resúmenes.`;
    warnings.push(msg);
    addCompat('Tareas resumen', 'Restricciones o asignaciones en resumen', 'partial', msg, droppedSummaryAssignments + summaryStripped);
  }
  if (fixedWorkConverted > 0) {
    const msg = `${fixedWorkConverted} tarea(s) de trabajo fijo sin asignaciones renovables se convirtieron a duración fija.`;
    warnings.push(msg);
    addCompat('Tareas', 'Tipo de tarea sin asignación renovable', 'converted', msg, fixedWorkConverted);
  }

  // --- PredecessorLinks (strictly by PredecessorUID) ---
  const dependencies: MinuteDependency[] = [];
  let droppedSummaryDeps = 0;
  let crossProjectDeps = 0;
  let elapsedLagCount = 0;
  let leadCount = 0;
  let percentLagCount = 0;

  for (const meta of parsedTasks) {
    for (const link of meta.rawPredecessors) {
      if (childText(link, 'CrossProject') === '1') {
        crossProjectDeps++;
        continue;
      }
      const predUidRaw = childText(link, 'PredecessorUID');
      if (!predUidRaw) {
        throw new Error(`Enlace PredecessorLink sin <PredecessorUID> en tarea "${meta.task.title}".`);
      }
      const predUid = parseIntStrict(predUidRaw, `Task(${meta.uid}).PredecessorUID`);
      const predMeta = metaByUid.get(predUid);
      if (!predMeta) {
        throw new Error(`Dependencia rota: la tarea "${meta.task.title}" (UID ${meta.uid}) referencia PredecessorUID=${predUid}, que no existe.`);
      }
      if (predUid === meta.uid) {
        throw new Error(`Dependencia circular sobre sí misma en tarea "${meta.task.title}" (UID ${meta.uid}).`);
      }
      if (parentIds.has(meta.task.id) || parentIds.has(predMeta.task.id)) {
        droppedSummaryDeps++;
        continue;
      }

      const depCode = childText(link, 'Type') ? parseIntStrict(childText(link, 'Type'), `Link.Type`) : 1;
      const depType = DEP_FROM_CODE[depCode];
      if (!depType) {
        throw new Error(`Tipo de dependencia MSPDI no reconocido (${depCode}) hacia "${meta.task.title}".`);
      }

      const lagFormat = childText(link, 'LagFormat') ? parseIntStrict(childText(link, 'LagFormat'), `Link.LagFormat`) : 7;
      const linkLagRaw = childText(link, 'LinkLag') ? parseIntStrict(childText(link, 'LinkLag'), `Link.LinkLag`) : 0;
      const lagBasis: TimeBasis = ELAPSED_FORMATS.has(lagFormat) ? 'elapsed' : 'working';

      let lagMinutes: number;
      if (lagFormat === 19 || lagFormat === 20) {
        percentLagCount++;
        lagMinutes = Math.round((predMeta.task.duration * (linkLagRaw / 10)) / 100);
      } else {
        lagMinutes = Math.round(linkLagRaw / 10);
      }
      if (Math.abs(lagMinutes) > HORIZON_MINUTES) {
        throw new Error(`Desfase de dependencia fuera de horizonte en tarea "${meta.task.title}".`);
      }
      if (lagBasis === 'elapsed') elapsedLagCount++;
      if (lagMinutes < 0) leadCount++;

      dependencies.push({
        id: `mspdi-dep-${predUid}-${meta.uid}-${dependencies.length + 1}`,
        predecessorId: predMeta.task.id,
        successorId: meta.task.id,
        type: depType,
        lag: lagMinutes,
        basis: lagBasis,
      });
    }
  }

  const leafIds = parsedTasks.filter((m) => !parentIds.has(m.task.id)).map((m) => m.task.id);
  const topo = topologicalSort(leafIds, dependencies);
  if (topo.hasCycles) {
    throw new Error('Dependencias MSPDI rechazadas: la red contiene ciclos entre predecesoras y sucesoras.');
  }

  if (crossProjectDeps > 0) {
    const msg = `Se omitieron ${crossProjectDeps} dependencia(s) externa(s) entre proyectos (<CrossProject>1</CrossProject>), no soportadas en un proyecto autónomo.`;
    warnings.push(msg);
    addCompat('Dependencias', 'Enlaces externos entre proyectos (CrossProject=1)', 'unrepresentable', msg, crossProjectDeps);
  }
  if (droppedSummaryDeps > 0) {
    const msg = `Se omitieron ${droppedSummaryDeps} dependencia(s) que apuntaban a tareas resumen (en Chronos las dependencias enlazan subtareas).`;
    warnings.push(msg);
    addCompat('Dependencias', 'Enlaces sobre tareas resumen', 'partial', msg, droppedSummaryDeps);
  }
  addCompat(
    'Dependencias',
    'FS / SS / FF / SF, adelantos y retrasos por UID',
    percentLagCount ? 'converted' : 'exact',
    `${dependencies.length} dependencia(s) enlazadas por PredecessorUID (${leadCount} con adelanto, ${elapsedLagCount} en tiempo transcurrido${percentLagCount ? `, ${percentLagCount} convertidas desde %` : ''}).`,
    dependencies.length,
  );

  // Build base ProfessionalPlan
  const projectName = (options.projectName?.trim() || childText(root, 'Name') || childText(root, 'Title') || rootProjectSummaryName || fileName.replace(/\.[^.]+$/, '') || 'Proyecto MSPDI').slice(0, 200);
  const referencedCalendars = new Set([
    ...parsedTasks.map(m => m.task.calendarId),
    ...[...resourceByUid.values()].map(r => r.calendarId),
  ]);
  const plan: ProfessionalPlan = {
    engine: backward ? 'working-minutes/v2' : PROFESSIONAL_ENGINE,
    ...(backward ? { backward: { finishBy: origin, useStart: false } } : {}),
    timeZone: clock.timeZone,
    start: projectStart,
    minutesPerDay,
    minutesPerWeek,
    calendarId: resolvedCalendars.get(projectCalendarUid)!.id,
    calendars: [...resolvedCalendars].filter(([uid, cal]) => {
      const raw = rawCalendars.get(uid);
      return uid === projectCalendarUid || !raw?.baseUid || raw.weekOverrides.size || raw.exceptions.length ||
        referencedCalendars.has(cal.id);
    }).map(([, cal]) => cal),
    tasks: parsedTasks.map((m) => m.task),
    dependencies,
    resources: [...resourceByUid.values()],
  };

  // Schedule plan first to verify feasibility & derive baseline/execution entries
  const schedule = scheduleProfessional(plan);
  if (schedule.conflicts.some((c) => c.severity === 'error')) {
    warnings.push(...schedule.conflicts.map((c) => c.message));
  }

  // Baseline 0
  const baselineEntries: TemporalBaselineEntry[] = [];
  for (const meta of parsedTasks) {
    if (meta.baselineStartRaw && meta.baselineFinishRaw) {
      const bStart = parseMspdiDateTime(meta.baselineStartRaw, `Task(${meta.uid}).Baseline.Start`, clock).minute;
      const bFinish = parseMspdiDateTime(meta.baselineFinishRaw, `Task(${meta.uid}).Baseline.Finish`, clock).minute;
      if (bFinish >= bStart && Math.abs(bStart - origin) <= HORIZON_MINUTES && Math.abs(bFinish - origin) <= HORIZON_MINUTES) {
        baselineEntries.push({ taskId: meta.task.id, start: bStart, end: bFinish });
      }
    }
  }
  if (baselineEntries.length) {
    plan.baseline = {
      name: 'Línea base MSPDI (Baseline 0)',
      capturedAt: new Date().toISOString(),
      entries: baselineEntries,
    };
    addCompat('Líneas base', 'Baseline 0', 'exact', `Línea base temporal importada para ${baselineEntries.length} tarea(s).`, baselineEntries.length);
  }

  // Management (economics + execution progress + economic baseline)
  const includeManagement = options.includeManagement !== false;
  let management: Management | undefined;
  let trackingEntriesCount = 0;

  if (includeManagement) {
    const initialStatusAt = parsedStatusAt;
    let statusAt = parsedStatusAt ?? projectStart;
    const budgets: Budget[] = [];
    const rates: Rate[] = [];
    const execution: ExecutionEntry[] = [];
    const recordedAt = options.recordedAt ?? new Date().toISOString();

    for (const [uid, res] of resourceByUid) {
      const dated = resourceDatedRatesByUid.get(uid);
      if (dated && dated.length > 0) {
        for (const p of dated) {
          rates.push({ resourceId: res.id, from: p.from, amount: p.amount, source: `MSPDI Resource UID ${uid}` });
        }
      } else if (resourceRateByUid.has(uid)) {
        rates.push({
          resourceId: res.id,
          from: projectStart,
          amount: resourceRateByUid.get(uid)!,
          source: `MSPDI Resource UID ${uid}`,
        });
      }
    }

    const hasAnyTracking =
      parsedStatusAt !== null ||
      parsedTasks.some((m) =>
        Boolean(
          m.actualStartRaw ||
            m.actualFinishRaw ||
            m.actualCostRaw ||
            m.actualWorkRaw ||
            (m.percentCompleteRaw && Number(m.percentCompleteRaw) > 0),
        ),
      );

    for (const meta of parsedTasks) {
      if (parentIds.has(meta.task.id)) continue;
      const fixedMinor = meta.fixedCostRaw !== '' ? readMspdiMoney(meta.fixedCostRaw, currency, 'FixedCost', options.costEncoding) : null;
      const costMinor = meta.costRaw !== '' ? readMspdiMoney(meta.costRaw, currency, 'Cost', options.costEncoding) : null;
      const remaining = meta.remainingCostRaw ? readMspdiMoney(meta.remainingCostRaw, currency, 'RemainingCost', options.costEncoding) : null;
      let actual = meta.actualCostRaw ? readMspdiMoney(meta.actualCostRaw, currency, 'ActualCost', options.costEncoding) : null;
      // MPXJ omits zero ActualCost. Recover it only from the MSPDI
      // accounting identity when both independent operands were supplied.
      if (actual === null && remaining !== null && costMinor !== null) {
        actual = costMinor - remaining;
        if (Math.abs(actual) > MAX_MINOR) throw new Error('Coste real calculado fuera de límites.');
        warnings.push(`UID ${meta.uid}: coste real calculado como Cost menos RemainingCost.`);
      }
      const forecast = remaining !== null && actual !== null ? actual + remaining : null;
      if (remaining !== null && (forecast === null || (costMinor !== null && costMinor !== forecast))) {
        warnings.push(`UID ${meta.uid}: RemainingCost no conciliable con ActualCost y Cost. No se guarda por separado.`);
      }
      const totalMinor = costMinor ?? forecast ?? (fixedMinor !== null || taskMaterialExtraCost.has(meta.task.id)
        ? (fixedMinor ?? 0) + (taskMaterialExtraCost.get(meta.task.id) ?? 0)
        : null);
      if ((fixedMinor ?? 0) < 0 || (totalMinor ?? 0) < 0) throw new Error('Chronos no admite presupuestos negativos.');
      if (totalMinor !== null && totalMinor > MAX_MINOR) throw new Error('Presupuesto calculado fuera de límites.');
      if (fixedMinor !== null || totalMinor !== null) {
        budgets.push({
          taskId: meta.task.id,
          total: totalMinor,
          fixed: fixedMinor,
          source: `MSPDI Task UID ${meta.uid}`,
        });
      }

      const pct = meta.percentCompleteRaw ? parseFloatStrict(meta.percentCompleteRaw, `Task(${meta.uid}).PercentComplete`) : null;
      const actualStartMin = meta.actualStartRaw ? parseMspdiDateTime(meta.actualStartRaw, `Task(${meta.uid}).ActualStart`, clock).minute : null;
      const actualFinishMin = meta.actualFinishRaw ? parseMspdiDateTime(meta.actualFinishRaw, `Task(${meta.uid}).ActualFinish`, clock).minute : null;
      const actualWorkMin = meta.actualWorkRaw
        ? parseIsoDurationMinutes(meta.actualWorkRaw, `Task(${meta.uid}).ActualWork`, minutesPerDay, minutesPerWeek, daysPerMonth, false).minutes
        : 0;
      const remWorkMin = meta.remainingWorkRaw
        ? parseIsoDurationMinutes(meta.remainingWorkRaw, `Task(${meta.uid}).RemainingWork`, minutesPerDay, minutesPerWeek, daysPerMonth, false).minutes
        : null;
      const remDurMin = meta.remainingDurationRaw
        ? parseIsoDurationMinutes(meta.remainingDurationRaw, `Task(${meta.uid}).RemainingDuration`, minutesPerDay, minutesPerWeek, daysPerMonth, meta.task.basis === 'elapsed').minutes
        : null;

      if (actualStartMin !== null && actualStartMin > statusAt) statusAt = actualStartMin;
      if (actualFinishMin !== null && actualFinishMin > statusAt) statusAt = actualFinishMin;

      const scheduledTiming = schedule.byTask.get(meta.task.id);
      if (pct !== null && (pct > 0 || actualStartMin !== null || actualFinishMin !== null || (pct === 0 && hasAnyTracking))) {
        const physical = Math.max(0, Math.min(10000, Math.round(pct * 100)));
        const state: ExecutionState = physical === 10000 ? 'done' : physical > 0 || actualStartMin !== null ? 'active' : 'pending';
        let aStart = state === 'pending' && actualStartMin === null ? null : (actualStartMin ?? scheduledTiming?.start ?? projectStart);
        if (aStart !== null && aStart > statusAt) statusAt = aStart;
        let aFinish: number | null = null;
        if (state === 'done') {
          const baseStart = aStart ?? scheduledTiming?.start ?? projectStart;
          aStart = baseStart;
          aFinish = actualFinishMin ?? Math.max(baseStart, scheduledTiming?.end ?? baseStart);
          if (aFinish < baseStart) aFinish = baseStart;
          if (aFinish > statusAt) statusAt = aFinish;
        }
        execution.push({
          id: `mspdi-prog-${meta.uid}`,
          taskId: meta.task.id,
          at: statusAt,
          recordedAt,
          replaces: null,
          source: `MSPDI Task UID ${meta.uid}`,
          kind: 'progress',
          physical,
          state,
          actualStart: aStart,
          actualFinish: aFinish,
        });
        trackingEntriesCount++;
      }

      if (actual !== null) {
        execution.push({
          id: `mspdi-cost-${meta.uid}`,
          taskId: meta.task.id,
          at: statusAt,
          recordedAt,
          replaces: null,
          source: `MSPDI Task UID ${meta.uid}${meta.actualCostRaw ? '' : ' (Cost - RemainingCost)'}`,
          kind: 'cost',
          amount: actual,
          costType: meta.fixedCostRaw && !meta.task.assignments.length ? 'fixed' : 'work',
          commitmentId: null,
          resourceId: meta.task.assignments[0]?.resourceId ?? null,
        });
        trackingEntriesCount++;
      }

      if (actualWorkMin > 0) {
        execution.push({
          id: `mspdi-work-${meta.uid}`,
          taskId: meta.task.id,
          at: statusAt,
          recordedAt,
          replaces: null,
          source: `MSPDI Task UID ${meta.uid}`,
          kind: 'work',
          minutes: actualWorkMin,
          resourceId: meta.task.assignments[0]?.resourceId ?? null,
        });
        trackingEntriesCount++;
      }

      if ((remWorkMin !== null || remDurMin !== null) && pct !== 100) {
        execution.push({
          id: `mspdi-rem-${meta.uid}`,
          taskId: meta.task.id,
          at: statusAt,
          recordedAt,
          replaces: null,
          source: `MSPDI Task UID ${meta.uid}`,
          kind: 'remaining',
          work: remWorkMin,
          duration: remDurMin,
        });
        trackingEntriesCount++;
      }
    }

    // Normalize all execution entry timestamps <= final statusAt so observations(execution, statusAt) sees all imported tracking
    if (initialStatusAt !== null && statusAt > initialStatusAt) {
      warnings.push(
        `<StatusDate> (${formatMspdiLocalDateTime(initialStatusAt, clock)}) era anterior a fechas reales registradas; se ajustó la fecha de estado a ${formatMspdiLocalDateTime(statusAt, clock)}.`,
      );
    }
    for (const entry of execution) {
      entry.at = statusAt;
    }

    management = newManagement(statusAt, currency);
    management.budgets = budgets;
    management.rates = rates;
    management.execution = execution;

    if (baselineEntries.length) {
      const blMap = new Map(baselineEntries.map((b) => [b.taskId, b]));
      const leafTasks = parsedTasks.filter((m) => !parentIds.has(m.task.id));
      const missingLeaves = leafTasks.filter((m) => !blMap.has(m.task.id));
      const importedValues = (meta: ParsedTaskMeta) => {
        const budget = meta.baselineCostRaw ? readMspdiMoney(meta.baselineCostRaw, currency, 'Baseline.Cost', options.costEncoding) : null;
        if (budget !== null && budget < 0) throw new Error('Presupuesto de línea base negativo no admitido.');
        const interval = blMap.get(meta.task.id)!;
        const duration = meta.baselineDurationRaw ? parseIsoDurationMinutes(meta.baselineDurationRaw,
          `Task(${meta.uid}).Baseline.Duration`, minutesPerDay, minutesPerWeek, daysPerMonth, meta.baselineBasis === 'elapsed').minutes
          : interval.start === interval.end ? 0 : null;
        const work = meta.baselineWorkRaw ? parseIsoDurationMinutes(meta.baselineWorkRaw,
          `Task(${meta.uid}).Baseline.Work`, minutesPerDay, minutesPerWeek, daysPerMonth, false).minutes : null;
        return { currency, budget, duration, basis: meta.baselineBasis, work };
      };
      if (missingLeaves.length > 0) {
        for (const meta of leafTasks) {
          const entry = blMap.get(meta.task.id);
          if (entry) entry.imported = importedValues(meta);
        }
        const msg = `La línea base 0 del XML está incompleta (${missingLeaves.length} tarea(s) hoja sin fechas de línea base); se conservó la línea base temporal parcial sin fabricar valores desde el plan actual.`;
        warnings.push(msg);
        addCompat('Líneas base', 'Línea base económica incompleta', 'partial', msg, missingLeaves.length);
      } else if (leafTasks.length > 0) {
        const calIndex = new CalendarIndex(plan.timeZone, plan.calendars);
        const { baseline: _temporal, ...planSnapshot } = plan;
        const baselineBudgets: Budget[] = [];
        const entries = leafTasks.map((meta) => {
          const b = blMap.get(meta.task.id)!;
          const { budget: blCost, work, duration } = importedValues(meta);
          if (blCost !== null) {
            baselineBudgets.push({ taskId: meta.task.id, total: blCost, fixed: null, source: `MSPDI Baseline 0 (UID ${meta.uid})` });
          }
          const calId = meta.task.calendarId ?? plan.calendarId;
          const segments =
            b.end > b.start
              ? meta.baselineBasis === 'elapsed'
                ? [{ start: b.start, end: b.end }]
                : Array.from(new WorkAxis(b.start, b.end, calIndex.calendar(calId), () => {}).intervals(b.start, b.end))
              : [];
          return {
            taskId: meta.task.id,
            start: b.start,
            end: b.end,
            budget: blCost,
            plannedCost: blCost,
            work,
            working: duration,
            segments,
          };
        });
        const snapshot = structuredClone(planSnapshot);
        const historical = new Map(leafTasks.map(m => [m.task.id, m]));
        for (const task of snapshot.tasks) {
          const meta = historical.get(task.id);
          if (meta) task.basis = meta.baselineBasis;
        }
        const econBaseline: EconomicBaseline = {
          id: 'mspdi-baseline-0',
          name: 'Línea base MSPDI (Baseline 0)',
          capturedAt: recordedAt,
          currency,
          plan: snapshot,
          budgets: baselineBudgets,
          rates: structuredClone(rates),
          entries,
        };
        management.baselines = [econBaseline];
        management.activeBaselineId = econBaseline.id;
      }
    }

    if (budgets.length || trackingEntriesCount > 0) {
      addCompat(
        'Economía y seguimiento',
        'Costes, avance físico, trabajo real y pendiente',
        'converted',
        `Importados ${budgets.length} presupuesto(s), ${rates.length} tarifa(s) y ${trackingEntriesCount} registro(s) de seguimiento (StatusDate=${formatMspdiLocalDateTime(statusAt, clock)}).`,
        budgets.length + trackingEntriesCount,
      );
    }
  }

  const milestoneCount = parsedTasks.filter((m) => m.isMilestoneXml).length;
  addCompat(
    'Tareas',
    'Jerarquía, hitos, duración y prioridad',
    elapsedDurationCount ? 'converted' : 'exact',
    `Importadas ${parsedTasks.length} ${parsedTasks.length === 1 ? 'tarea' : 'tareas'} (${parentIds.size} ${parentIds.size === 1 ? 'resumen' : 'resúmenes'}, ${milestoneCount} ${milestoneCount === 1 ? 'hito' : 'hitos'}, ${elapsedDurationCount} ${elapsedDurationCount === 1 ? 'duración transcurrida' : 'duraciones transcurridas'}; prioridad MSPDI 0–1000 escalada a 0–100).`,
    parsedTasks.length,
  );
  addCompat(
    'Validación externa',
    'Apertura real en ProjectLibre Desktop',
    'pending-external',
    'El intercambio XML se valida contra la especificación MSPDI y pruebas internas; la verificación directa en ProjectLibre Desktop requiere ejecutar la prueba manual en esa aplicación.',
  );

  // Construct ChronosProject (either fresh or updating targetProject safely)
  const startDateIso = clock.localText(projectStart).slice(0, 10);
  const baseShell = createQuickGanttProject(projectName, startDateIso, []);
  const target = options.targetProject;
  const assembled: ChronosProject = target
    ? {
        ...structuredClone(target),
        modelVersion: management ? 4 : 3,
        name: projectName,
        startDate: startDateIso,
        professionalPlan: plan,
        ...(management ? { management } : {}),
      }
    : {
        ...baseShell,
        modelVersion: management ? 4 : 3,
        code: slugifyCode(projectName),
        name: projectName,
        category: 'professional',
        objective: '',
        description: `Importado desde XML MSPDI (${fileName})`,
        startDate: startDateIso,
        phases: [],
        subjects: [],
        tasks: [],
        dependencies: [],
        resources: [],
        assignments: [],
        baselines: [],
        activeBaselineId: null,
        changeLog: [
          {
            id: 'cl-mspdi-import',
            timestamp: new Date().toISOString(),
            action: 'Importación MSPDI XML',
            summary: `${parsedTasks.length} tareas, ${dependencies.length} dependencias y ${resolvedCalendars.size} calendario(s) importados desde ${fileName}.`,
          },
        ],
        professionalPlan: plan,
        ...(management ? { management } : {}),
      };

  const validated = validateProjectPayload(assembled);
  if (!validated.ok) {
    throw new Error(`El proyecto MSPDI importado no supera la validación de Chronos: ${validated.errors.join(' ')}`);
  }

  return {
    project: validated.project,
    schedule,
    compatibility: {
      direction: 'import',
      summary: buildCompatibilitySummary(compatibilityItems),
      items: compatibilityItems,
      warnings: [...new Set(warnings)],
      nonRepresentableChronosData: [],
      jsonRecommendation: 'Conserva una copia en JSON de Chronos para respaldos completos con trazabilidad íntegra.',
    },
    warnings: [...new Set(warnings)],
  };
}

export function inspectMspdiXml(xmlText: string, fileName = 'proyecto.xml', defaultTimeZone = 'Europe/Madrid'): MspdiImportPreview {
  const root = parseSafeXml(xmlText);
  if (root.localName !== 'Project') {
    throw new Error('El archivo XML no corresponde a un proyecto MSPDI válido (falta raíz <Project>).');
  }
  if (root.namespaceUri && root.namespaceUri !== 'http://schemas.microsoft.com/project') {
    throw new Error(`Espacio de nombres XML no válido para MSPDI ("${root.namespaceUri}").`);
  }

  const clock = assertValidTimeZone(defaultTimeZone);
  const timezoneAmbiguous = !hasAnyOffset(root);
  // The user selects the cost encoding after this structural preview.
  // Never guess a legacy scale from the magnitude of the input.
  const preview = (includeManagement: boolean) => parseMspdiInternal(xmlText, fileName, {
    includeManagement,
    timeZone: clock.timeZone,
    confirmedTimeZone: true,
    recordedAt: '2026-01-01T00:00:00.000Z',
  });

  let rawResult: MspdiImportResult;
  try {
    rawResult = preview(true);
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes('Revise la escala')) throw error;
    rawResult = preview(false);
    rawResult.warnings.push(error.message);
  }
  const plan = rawResult.project.professionalPlan!;
  const parents = new Set(plan.tasks.flatMap((t) => (t.parentId ? [t.parentId] : [])));
  const milestones = plan.tasks.filter((t) => !parents.has(t.id) && t.duration === 0).length;
  const assignmentsCount = plan.tasks.reduce((acc, t) => acc + t.assignments.length, 0);

  return {
    fileName,
    projectName: rawResult.project.name,
    startDateRaw: childText(root, 'StartDate'),
    finishDateRaw: childText(root, 'FinishDate') || null,
    statusDateRaw: childText(root, 'StatusDate') || null,
    currencyCode: childText(root, 'CurrencyCode') || 'EUR',
    proposedTimeZone: clock.timeZone,
    timezoneAmbiguous,
    counts: {
      tasks: plan.tasks.length,
      summaries: parents.size,
      milestones,
      dependencies: plan.dependencies.length,
      calendars: plan.calendars.length,
      resources: plan.resources.length,
      assignments: assignmentsCount,
      baselines: plan.baseline ? 1 : 0,
      trackingEntries: rawResult.project.management?.execution.length ?? 0,
    },
    compatibility: rawResult.compatibility,
    warnings: rawResult.warnings,
    rawXml: xmlText,
  };
}

export function importMspdiProject(xmlText: string, options: MspdiImportOptions, fileName = 'proyecto.xml'): MspdiImportResult {
  return parseMspdiInternal(xmlText, fileName, options);
}

function buildExportCompatibility(
  project: ChronosProject,
  plan: ProfessionalPlan,
  fromDailyConversion: boolean,
  overnightSplitCount: number,
  extra: {
    unknownRates: number;
    datedRateResources: number;
    availabilityPeriods: number;
    dstRateCollisions: number;
    truncatedRatePrecision: number;
    manualBeforeStart: boolean;
  } = {
    unknownRates: 0,
    datedRateResources: 0,
    availabilityPeriods: 0,
    dstRateCollisions: 0,
    truncatedRatePrecision: 0,
    manualBeforeStart: false,
  },
): MspdiCompatibilityReport {
  const items: MspdiCompatibilityItem[] = [];
  const warnings: string[] = [];

  items.push({
    category: 'Proyecto y reloj',
    field: 'Zona horaria IANA',
    status: 'converted',
    detail: `MSPDI no guarda zona horaria IANA; los instantes de "${plan.timeZone}" se emiten como fecha/hora local civil en formato ISO.`,
  });

  if (plan.series) {
    const detail='Las recurrencias se exportan como tareas independientes con inicio fijo. Se pierden reglas, excepciones, cancelaciones e identidad de serie. Guarda el JSON.';
    warnings.push(detail);
    items.push({category:'Tareas',field:'Series recurrentes',status:'partial',detail});
  }
  const splitTasks = plan.tasks.filter((t) => (t.cuts?.length ?? 0) > 0);
  if (splitTasks.length > 0) {
    const autoCutCount = splitTasks.reduce((acc, t) => acc + (t.cuts?.filter((c) => c.origin?.kind === 'leveling').length ?? 0), 0);
    const detail = `Hay ${splitTasks.length} tarea(s) dividida(s) con pausas explícitas${autoCutCount ? ` (incluye ${autoCutCount} pausa(s) automática(s) de nivelación cuya procedencia no se conserva en XML)` : ''}. MSPDI/ProjectLibre no garantiza conservar las interrupciones ni su motivo al exportar una sola barra continua. No se inventan etiquetas XML ni se fragmentan identidades. Guarda el JSON nativo.`;
    warnings.push(detail);
    items.push({ category: 'Tareas', field: 'Divisiones temporales y pausas', status: 'unrepresentable', count: splitTasks.length, detail });
  }
  const contourCount = plan.tasks.reduce((acc, t) => acc + t.assignments.filter((a) => a.contour && a.contour.kind !== 'flat').length, 0);
  if (contourCount > 0) {
    const detail = `Hay ${contourCount} asignación(es) con perfil de dedicación variable (ResourceContour). MSPDI solo recibe la dedicación nominal media (<Units>), no la curva ni las bandas personalizadas. No se inventan etiquetas XML. Guarda el JSON nativo.`;
    warnings.push(detail);
    items.push({ category: 'Asignaciones', field: 'Perfiles de dedicación variable', status: 'unrepresentable', count: contourCount, detail });
  }
  const rbsGroupCount = plan.resourceGroups?.length ?? 0;
  if (rbsGroupCount > 0) {
    const detail = `Hay ${rbsGroupCount} grupo(s) en la jerarquía RBS. MSPDI (<Group> plano) no equivale a una RBS multinivel con agregaciones y metadatos extendidos. No se inventan etiquetas XML. Guarda el JSON nativo.`;
    warnings.push(detail);
    items.push({ category: 'Recursos', field: 'Jerarquía RBS (resourceGroups)', status: 'unrepresentable', count: rbsGroupCount, detail });
  }
  if (plan.backward) {
    const detail = 'ScheduleFromStart=0 exporta el fin objetivo. El receptor puede recalcular otras fechas. El inicio mínimo opcional y la segunda hora repetida no se conservan. Guarda el JSON.';
    warnings.push(detail);
    items.push({ category: 'Proyecto y reloj', field: 'Programación inversa', status: 'partial', detail });
  }
  if (fromDailyConversion) {
    const msg = 'Proyecto diario clásico convertido temporalmente en memoria a plan por minutos para exportación MSPDI sin modificar el original.';
    warnings.push(msg);
    items.push({ category: 'Modelo origen', field: 'Conversión días -> minutos', status: 'converted', detail: msg });
  }

  items.push({
    category: 'Calendarios',
    field: 'Jornadas semanales, turnos partidos y excepciones',
    status: overnightSplitCount ? 'partial' : 'exact',
    count: plan.calendars.length,
    detail: overnightSplitCount
      ? `${plan.calendars.length} calendario(s). ${overnightSplitCount} turno(s) nocturno(s) (>24:00) se dividieron en el límite de medianoche para cumplir con MSPDI.`
      : `${plan.calendars.length} calendario(s) exportado(s) con franjas partidas y excepciones exactas.`,
  });
  if (overnightSplitCount) warnings.push('Los turnos nocturnos que cruzan medianoche se dividieron en franjas intra-día en XML.');

  const leveledCount = plan.tasks.filter((t) => t.leveledStart !== undefined || t.leveledEnd !== undefined).length;
  const leveledBackwardCount = plan.tasks.filter((t) => t.leveledEnd !== undefined).length;
  const ownerCount = plan.tasks.filter((t) => t.owner.trim().length > 0).length;
  if (leveledCount > 0) {
    warnings.push(`${leveledCount} ${leveledCount === 1 ? 'tarea tiene ajuste de nivelación' : 'tareas tienen ajustes de nivelación'} (leveledStart/leveledEnd${leveledBackwardCount ? `, ${leveledBackwardCount} tope(s) inverso(s)` : ''}); MSPDI solo refleja las fechas resultantes, no las decisiones revocables ni su motivo en Chronos.`);
  }
  if (ownerCount > 0) {
    warnings.push(`${ownerCount} ${ownerCount === 1 ? 'tarea tiene responsable' : 'tareas tienen responsables'} (campo interno «owner»); MSPDI no dispone de un campo equivalente al responsable libre de Chronos (solo asignaciones de recursos).`);
  }
  if (extra.manualBeforeStart) {
    warnings.push('Existen tareas manuales anteriores al inicio del proyecto (<StartDate>); la tarea resumen raíz UID=0 se amplió para abarcar su inicio real.');
  }
  items.push({
    category: 'Tareas y dependencias',
    field: 'Jerarquía, tipos, restricciones, holguras, UID y desfases',
    status: leveledCount > 0 || ownerCount > 0 || extra.manualBeforeStart ? 'partial' : 'exact',
    count: plan.tasks.length,
    detail: `${plan.tasks.length} tareas y ${plan.dependencies.length} enlaces emitidos con PredecessorUID estable y LinkLag en décimas de minuto (laborable/transcurrido). Prioridad 0–100 escalada a 0–1000.${leveledCount > 0 ? ` ${leveledCount} tarea(s) con demora de nivelación reflejada en fechas.` : ''}${ownerCount > 0 ? ` ${ownerCount} responsable(s) de texto libre no representables en MSPDI.` : ''}`,
  });

  const nonRenewableSpecials = plan.resources.filter((r) => r.kind === 'equipment' || r.kind === 'facility').length;
  const servicesWithoutCap = plan.resources.filter((r) => r.kind === 'service' && r.capacityPct === null).length;
  const resourceDetails: string[] = [];
  if (nonRenewableSpecials) resourceDetails.push(`${nonRenewableSpecials} equipo(s)/instalación(es) exportados como Tipo Trabajo`);
  if (servicesWithoutCap) resourceDetails.push(`${servicesWithoutCap} servicio(s) sin capacidad explícita (se reimportarán con 100% por defecto MSPDI)`);
  if (extra.unknownRates) resourceDetails.push(`${extra.unknownRates} recurso(s) sin tarifa conocida (<StandardRate> omitido)`);
  if (extra.datedRateResources) resourceDetails.push(`${extra.datedRateResources} recurso(s) con tramos de tarifa <Rates>`);
  if (extra.availabilityPeriods) resourceDetails.push(`${extra.availabilityPeriods} franja(s) <AvailabilityPeriods>`);
  if (extra.dstRateCollisions) resourceDetails.push(`${extra.dstRateCollisions} colisión(es) DST en <Rates>`);
  if (extra.truncatedRatePrecision) resourceDetails.push(`${extra.truncatedRatePrecision} tarifa(s) con más decimales que la moneda`);
  items.push({
    category: 'Recursos y asignaciones',
    field: 'Personas, equipos, instalaciones, materiales, tarifas y disponibilidad',
    status:
      nonRenewableSpecials || servicesWithoutCap || extra.unknownRates || extra.datedRateResources || extra.availabilityPeriods || extra.dstRateCollisions || extra.truncatedRatePrecision
        ? 'converted'
        : 'exact',
    count: plan.resources.length,
    detail: resourceDetails.length
      ? `${plan.resources.length} recursos (${resourceDetails.join('; ')}).`
      : `${plan.resources.length} recursos exportados fielmente.`,
  });
  if (nonRenewableSpecials) {
    warnings.push(`${nonRenewableSpecials} recurso(s) de tipo equipo/instalación se exportan como Tipo Trabajo (1) en MSPDI y se reimportarán como persona.`);
  }
  if (servicesWithoutCap) {
    warnings.push(`${servicesWithoutCap} recurso(s) de tipo servicio no tienen capacidad explícita (null); MSPDI exige MaxUnits y al reimportar quedará en 100 %.`);
  }
  if (extra.unknownRates) {
    warnings.push(`${extra.unknownRates} recurso(s) tienen tarifa desconocida (null); se omitió <StandardRate> para no inventar 0.`);
  }
  if (extra.dstRateCollisions) {
    warnings.push(`${extra.dstRateCollisions} cambio(s) de tarifa coinciden en la misma hora local repetida por cambio horario (DST); MSPDI no guarda desplazamiento UTC.`);
  }
  if (extra.truncatedRatePrecision) {
    warnings.push(`${extra.truncatedRatePrecision} recurso(s) tienen tarifa con más decimales que la moneda configurada; se conserva el valor en <StandardRate>, pero los cálculos económicos requieren precisión de moneda.`);
  }
  if (extra.datedRateResources || extra.availabilityPeriods) {
    warnings.push('Los tramos temporales de tarifa (<Rates>) y de disponibilidad (<AvailabilityPeriods>) se emiten según esquema MSPDI; comprueba la tarifa vigente y la disponibilidad en la aplicación receptora.');
  }

  const mgmt = project.management;
  if (plan.baseline || mgmt?.baselines.length) {
    const active = mgmt?.baselines.find(b => b.id === mgmt.activeBaselineId);
    const extraBaselines = (mgmt?.baselines.length ?? 0) - Number(Boolean(active));
    const parents = new Set(plan.tasks.map(t => t.parentId));
    const captured = new Set(active?.entries.map(e => e.taskId));
    const partial = active ? plan.tasks.some(t => !parents.has(t.id) && !captured.has(t.id))
      : plan.baseline?.entries.some(e => e.imported);
    if (partial) warnings.push('La línea base no cubre todas las tareas. El XML conserva los valores parciales sin activar el valor ganado al reimportar. Guarda también el JSON.');
    items.push({
      category: 'Líneas base',
      field: 'Línea base principal / múltiples líneas base',
      status: extraBaselines || partial ? 'partial' : 'exact',
      detail: extraBaselines
        ? `${extraBaselines} línea(s) base económica(s) no activas solo se conservan en JSON.`
        : 'Línea base temporal/económica exportada en <Baseline><Number>0</Number>.',
    });
  }

  const nonRepresentable: string[] = [];
  if (mgmt) {
    if (mgmt.scenario) nonRepresentable.push(`Escenario de simulación activo (${mgmt.scenario.events.length} eventos y comparativa de origen).`);
    if (mgmt.risks.length) nonRepresentable.push(`${mgmt.risks.length} riesgo(s) registrados (matriz probabilidad/impacto y planes de respuesta).`);
    if (mgmt.issues.length) nonRepresentable.push(`${mgmt.issues.length} incidencia(s) con fecha, gravedad e impacto.`);
    if (mgmt.changes.length) nonRepresentable.push(`${mgmt.changes.length} solicitud(es) de cambio con decisión e historial.`);
    const checklistCount = mgmt.details.reduce((acc, d) => acc + d.checklist.length, 0);
    const delivCount = mgmt.details.reduce((acc, d) => acc + d.deliverables.length, 0);
    if (checklistCount || delivCount) {
      nonRepresentable.push(`${delivCount} entregable(s) y ${checklistCount} elemento(s) de checklist.`);
    }
    if (mgmt.commitments.length) nonRepresentable.push(`${mgmt.commitments.length} compromiso(s) económicos.`);
    if (mgmt.execution.some((e) => e.replaces !== null)) {
      nonRepresentable.push('Cadena de rectificaciones inmutables (replaces) en el historial de ejecución.');
    }
    if (mgmt.portfolio.program || mgmt.portfolio.group || mgmt.portfolio.deadline !== null) {
      nonRepresentable.push('Metadatos de cartera (programa, grupo y plazo de cartera).');
    }
  } else {
    nonRepresentable.push(...buildNonRepresentableChronosSummary().slice(0, 2));
  }
  if (!project.professionalPlan && project.tasks.some((t) => t.pert !== null)) {
    nonRepresentable.push('Estimaciones PERT optimista/probable/pesimista originales del modelo diario.');
  }

  if (nonRepresentable.length) {
    items.push({
      category: 'Datos propios de Chronos',
      field: 'Gestión avanzada, riesgos, escenarios, entregas y trazabilidad',
      status: 'unrepresentable',
      count: nonRepresentable.length,
      detail: 'ProjectLibre / MSPDI XML no dispone de campos estándar para estos elementos. Exporta también JSON de Chronos si necesitas fidelidad completa.',
    });
  }

  items.push({
    category: 'Validación externa',
    field: 'Comprobación en ProjectLibre Desktop',
    status: 'pending-external',
    detail: 'Comprueba la programación y los costes al abrir este archivo en ProjectLibre Desktop.',
  });

  return {
    direction: 'export',
    summary: buildCompatibilitySummary(items),
    items,
    warnings: [...new Set(warnings)],
    nonRepresentableChronosData: nonRepresentable,
    jsonRecommendation: 'XML para ProjectLibre intercambia estructura, calendarios, enlaces y costes base; para copia completa de Chronos utiliza «Proyecto de Chronos (.json)».',
  };
}

// Reserve imported identifiers before allocating any new ones, even after
// insertion or sorting. ID is display order, UID is reference identity.
function allocateUids(ids: string[], prefix: string): Map<string, number> {
  const values = new Map<string, number>();
  const used = new Set<number>();
  for (const id of ids) {
    const uid = Number(id.slice(prefix.length));
    if (id === prefix + uid && Number.isSafeInteger(uid) && uid > 0 && uid <= 2147483647) {
      values.set(id, uid);
      used.add(uid);
    }
  }
  let next = 1;
  for (const id of ids) {
    if (values.has(id)) continue;
    while (used.has(next)) next++;
    values.set(id, next++);
  }
  return values;
}

export function exportMspdiXml(
  project: ChronosProject,
  options: { timeZone?: string; nowIso?: string } = {},
): MspdiExportResult {
  // Never mutate source project
  let plan: ProfessionalPlan;
  let fromDailyConversion = false;
  if (project.professionalPlan) {
    plan = project.professionalPlan;
  } else {
    fromDailyConversion = true;
    const converted = previewMinuteConversion(project, options.timeZone ?? 'Europe/Madrid').project;
    plan = converted.professionalPlan!;
  }

  const clock = new ProjectClock(plan.timeZone);
  const schedule = scheduleProfessional(plan);
  const mgmt = project.management;
  const currency = mgmt?.currency ?? 'EUR';
  const digits = decimalPlaces(currency);

  const calUidById = allocateUids(plan.calendars.map(c => c.id), 'mspdi-cal-');
  const projectCalUid = calUidById.get(plan.calendarId);
  if (!projectCalUid) throw new Error('Calendario base del proyecto inexistente.');

  // Build Calendar XML
  let overnightSplitCount = 0;
  // The domain stores fully resolved calendars. Export each independently,
  // then give every work resource its own inheriting calendar (MPXJ renames it).
  const resourceCalendars = new Map<string, number>();
  const reserved = new Set(calUidById.values());
  let candidate = 1;
  const derived = plan.resources.filter(r => r.kind !== 'material').map(r => {
    while (reserved.has(candidate)) candidate++;
    const uid = candidate++;
    resourceCalendars.set(r.id, uid);
    const parent = r.calendarId ? calUidById.get(r.calendarId) : projectCalUid;
    if (!parent) throw new Error(`Calendario inexistente para ${r.name}.`);
    return `<Calendar><UID>${uid}</UID><Name>${xmlEscape(r.name)}</Name><IsBaseCalendar>0</IsBaseCalendar><BaseCalendarUID>${parent}</BaseCalendarUID></Calendar>`;
  }).join('');
  const calendarsXml = plan.calendars
    .map((cal) => {
      const uid = calUidById.get(cal.id)!;

      const splitWeek: Shift[][] = cal.week.map((dayShifts) => dayShifts.map((s) => ({ ...s })));
      for (let dayIdx = 0; dayIdx < 7; dayIdx++) {
        const nextIdx = (dayIdx + 1) % 7;
        const nextDayAdded: Shift[] = [];
        const kept: Shift[] = [];
        for (const s of splitWeek[dayIdx]!) {
          if (s.end > 1440) {
            overnightSplitCount++;
            kept.push({ start: s.start, end: 1440 });
            if (s.end - 1440 > 0) nextDayAdded.push({ start: 0, end: Math.min(1440, s.end - 1440) });
          } else {
            kept.push(s);
          }
        }
        splitWeek[dayIdx] = kept;
        if (nextDayAdded.length) {
          splitWeek[nextIdx] = [...nextDayAdded, ...splitWeek[nextIdx]!].sort((a, b) => a.start - b.start);
        }
      }
      const weekDaysXml = splitWeek
        .map((shifts, dayIdx) => {
          const dayType = dayIdx + 1;
          if (!shifts.length) {
            return `<WeekDay><DayType>${dayType}</DayType><DayWorking>0</DayWorking></WeekDay>`;
          }
          const wtXml = shifts
            .map((s) => `<WorkingTime><FromTime>${formatTimeOfDay(s.start)}</FromTime><ToTime>${formatTimeOfDay(s.end, true)}</ToTime></WorkingTime>`)
            .join('');
          return `<WeekDay><DayType>${dayType}</DayType><DayWorking>1</DayWorking><WorkingTimes>${wtXml}</WorkingTimes></WeekDay>`;
        })
        .join('');

      // An exception replaces its entire civil day, including overnight
      // carry. The following day must also reflect the changed carry.
      const exceptions = new Map(cal.exceptions.map(ex => [ex.date, ex]));
      for (const ex of cal.exceptions) {
        const day = parseIsoDate(ex.date);
        const weekday = getDayOfWeek(day);
        const next = formatIsoDate(day + 1);
        if (exceptions.has(next) || ![...cal.week[weekday]!, ...ex.shifts].some(s => s.end > 1440)) continue;
        const shifts = ex.shifts.filter(s => s.end > 1440).map(s => ({ start: 0, end: s.end - 1440 }));
        for (const shift of cal.week[(weekday + 1) % 7]!) {
          const last = shifts.at(-1);
          if (last && last.end >= shift.start) last.end = Math.max(last.end, shift.end);
          else shifts.push({ ...shift });
        }
        exceptions.set(next, { date: next, shifts, label: ex.label });
      }
      const exceptionsXml = exceptions.size
        ? `<Exceptions>${[...exceptions.values()]
            .map((ex) => {
              const working = ex.shifts.length > 0 ? 1 : 0;
              const wt = working
                ? `<WorkingTimes>${ex.shifts
                    .map((s) => `<WorkingTime><FromTime>${formatTimeOfDay(s.start)}</FromTime><ToTime>${formatTimeOfDay(Math.min(1440, s.end), true)}</ToTime></WorkingTime>`)
                    .join('')}</WorkingTimes>`
                : '';
              return `<Exception><EnteredByOccurrences>0</EnteredByOccurrences><TimePeriod><FromDate>${ex.date}T00:00:00</FromDate><ToDate>${ex.date}T23:59:00</ToDate></TimePeriod><Occurrences>1</Occurrences><Name>${xmlEscape(ex.label || 'Excepción')}</Name><Type>1</Type><DayWorking>${working}</DayWorking>${wt}</Exception>`;
            })
            .join('')}</Exceptions>`
        : '';

      return `<Calendar><UID>${uid}</UID><Name>${xmlEscape(cal.name)}</Name><IsBaseCalendar>1</IsBaseCalendar><BaseCalendarUID>-1</BaseCalendarUID><WeekDays>${weekDaysXml}</WeekDays>${exceptionsXml}</Calendar>`;
    })
    .join('');

  // Tree ordering & outline levels / numbers
  const parents = new Set(plan.tasks.flatMap((t) => (t.parentId ? [t.parentId] : [])));
  const childrenByParent = new Map<string | null, MinuteTask[]>();
  for (const t of plan.tasks) {
    const key = t.parentId ?? null;
    const list = childrenByParent.get(key) ?? [];
    list.push(t);
    childrenByParent.set(key, list);
  }
  const ordered: Array<{ task: MinuteTask; level: number; outlineNumber: string }> = [];
  const walk = (parentId: string | null, level: number, prefix: string) => {
    const list = childrenByParent.get(parentId) ?? [];
    list.forEach((task, idx) => {
      const outlineNumber = prefix ? `${prefix}.${idx + 1}` : String(idx + 1);
      ordered.push({ task, level, outlineNumber });
      walk(task.id, level + 1, outlineNumber);
    });
  };
  walk(null, 1, '');

  const taskUidById = allocateUids(ordered.map(({ task }) => task.id), 'mspdi-task-');

  const incomingByTask = new Map<string, MinuteDependency[]>();
  for (const dep of plan.dependencies) {
    const list = incomingByTask.get(dep.successorId) ?? [];
    list.push(dep);
    incomingByTask.set(dep.successorId, list);
  }

  const econ = mgmt ? projectEconomics(plan, mgmt, schedule, mgmt.statusAt) : null;
  const costRowByTask = new Map(econ?.rows.map((r) => [r.taskId, r]));
  const budgetByTask = new Map(mgmt?.budgets.map((b) => [b.taskId, b]));
  const econBaseline = mgmt?.baselines.find((b) => b.id === mgmt.activeBaselineId);
  const econBaselineByTask = new Map(econBaseline?.entries.map((e) => [e.taskId, e]));
  const econBaselineTaskById = new Map(econBaseline?.plan.tasks.map((t) => [t.id, t]));
  const temporalBaselineByTask = new Map(plan.baseline?.entries.map((e) => [e.taskId, e]));

  const exportCalIndex = new CalendarIndex(plan.timeZone, plan.calendars);
  const projectCalIntervals = exportCalIndex.calendar(plan.calendarId);
  const summaryWorkCache = new Map<string, number>();
  const workingMinutesBetween = (start: number, end: number): number => {
    if (end <= start) return 0;
    const key = `${start}:${end}`;
    const cached = summaryWorkCache.get(key);
    if (cached !== undefined) return cached;
    const total = new WorkAxis(start, end, projectCalIntervals, () => {}).between(start, end);
    summaryWorkCache.set(key, total);
    return total;
  };

  if (plan.backward && !schedule.valid) throw new Error('Resuelve los conflictos del plan inverso antes de exportar MSPDI.');
  let rootStart = schedule.start;
  let rootFinish = schedule.finish;
  for (const timing of schedule.byTask.values()) {
    rootStart = Math.min(rootStart, timing.start);
    rootFinish = Math.max(rootFinish, timing.end);
  }
  const manualBeforeStart = rootStart < schedule.start;
  const rootDurationMin = workingMinutesBetween(rootStart, rootFinish);
  const summaryTaskXml = `<Task><UID>0</UID><ID>0</ID><Name>${xmlEscape(project.name)}</Name><Type>1</Type><IsNull>0</IsNull><OutlineNumber>0</OutlineNumber><OutlineLevel>0</OutlineLevel><Start>${formatMspdiLocalDateTime(rootStart, clock)}</Start><Finish>${formatMspdiLocalDateTime(rootFinish, clock)}</Finish><Duration>${formatIsoDurationFromMinutes(rootDurationMin)}</Duration><DurationFormat>7</DurationFormat><Milestone>0</Milestone><Summary>1</Summary></Task>`;

  const occurrences=seriesIndex(plan);
  if(plan.series && !schedule.valid) throw Error('Resuelve los conflictos de recurrencia antes de exportar XML.');
  const tasksXml = ordered
    .map(({ task, level, outlineNumber }, idx) => {
      const uid = taskUidById.get(task.id)!;
      const displayId = idx + 1;
      const isSummary = parents.has(task.id);
      const timing = schedule.byTask.get(task.id);
      const tStart = timing?.start ?? plan.start;
      const tEnd = timing?.end ?? tStart;
      const isMilestone = !isSummary && task.duration === 0 && (timing?.workingMinutes ?? 0) === 0;
      const durations = resolveTaskDurations(task, timing, isSummary, workingMinutesBetween);
      const durMin = durations.scheduledMinutes ?? task.duration;
      const durFormat = !isSummary && task.basis === 'elapsed' ? 8 : 7;
      const workMin = isSummary ? 0 : (task.work ?? timing?.workMinutes ?? 0);
      const priority = Math.round(task.priority * 10);
      const constraint = occurrences.get(task.id)?.slot ? {kind:'MSO' as const,at:tStart} : task.constraint;
      const cCode = CONSTRAINT_TO_CODE[constraint.kind];
      const constraintDateXml =
        constraint.at !== null ? `<ConstraintDate>${formatMspdiLocalDateTime(constraint.at, clock)}</ConstraintDate>` : '';
      const deadlineXml = task.deadline !== null ? `<Deadline>${formatMspdiLocalDateTime(task.deadline, clock)}</Deadline>` : '';
      const calUid = task.calendarId ? calUidById.get(task.calendarId) ?? -1 : -1;

      const obs = econ?.observed.get(task.id);
      const costRow = costRowByTask.get(task.id);
      const budget = budgetByTask.get(task.id);
      const fixedCostXml = budget?.fixed != null ? `<FixedCost>${writeMspdiMoney(budget.fixed, currency, 'FixedCost')}</FixedCost>` : '';
      const costXml = costRow?.budget != null ? `<Cost>${writeMspdiMoney(costRow.budget, currency, 'Cost')}</Cost>` : '';
      const actualCostXml = obs?.actual != null ? `<ActualCost>${writeMspdiMoney(obs.actual, currency, 'ActualCost')}</ActualCost>` : '';
      const remainingCostXml = costRow?.budget != null && obs?.actual != null
        ? `<RemainingCost>${writeMspdiMoney(costRow.budget - obs.actual, currency, 'RemainingCost')}</RemainingCost>` : '';
      const pctCompleteXml = obs?.progress ? `<PercentComplete>${Math.round(obs.progress.physical / 100)}</PercentComplete>` : '';
      const actualStartXml = obs?.progress?.actualStart != null ? `<ActualStart>${formatMspdiLocalDateTime(obs.progress.actualStart, clock)}</ActualStart>` : '';
      const actualFinishXml = obs?.progress?.actualFinish != null ? `<ActualFinish>${formatMspdiLocalDateTime(obs.progress.actualFinish, clock)}</ActualFinish>` : '';
      const actualWorkXml = obs?.work != null ? `<ActualWork>${formatIsoDurationFromMinutes(obs.work)}</ActualWork>` : '';
      const remWorkXml = obs?.remaining?.work != null ? `<RemainingWork>${formatIsoDurationFromMinutes(obs.remaining.work)}</RemainingWork>` : '';
      const remDurXml = obs?.remaining?.duration != null ? `<RemainingDuration>${formatIsoDurationFromMinutes(obs.remaining.duration)}</RemainingDuration>` : '';

      const predLinksXml = (incomingByTask.get(task.id) ?? [])
        .map((dep) => {
          const predUid = taskUidById.get(dep.predecessorId);
          if (!predUid) return '';
          const lagFormat = dep.basis === 'elapsed' ? 8 : 7;
          return `<PredecessorLink><PredecessorUID>${predUid}</PredecessorUID><Type>${DEP_TO_CODE[dep.type]}</Type><CrossProject>0</CrossProject><LinkLag>${Math.round(dep.lag * 10)}</LinkLag><LagFormat>${lagFormat}</LagFormat></PredecessorLink>`;
        })
        .join('');

      const tBase = econBaseline ? undefined : temporalBaselineByTask.get(task.id);
      const eBase = econBaselineByTask.get(task.id);
      const historicalBasis = econBaselineTaskById.get(task.id)?.basis ?? tBase?.imported?.basis ?? task.basis;
      const blDurFmt = historicalBasis === 'elapsed' ? 8 : 7;
      const blDurationMin = eBase ? resolveBaselineDuration(eBase, historicalBasis) : tBase?.imported?.duration;
      const blWork = eBase?.work ?? tBase?.imported?.work;
      const blBudget = eBase?.budget ?? tBase?.imported?.budget;
      if (tBase?.imported && blBudget != null && tBase.imported.currency !== currency) {
        throw new Error('La moneda de la línea base importada difiere de la actual. Conserva una copia JSON.');
      }
      const baselineXml =
        tBase || eBase
          ? `<Baseline><Number>0</Number><Start>${formatMspdiLocalDateTime(eBase?.start ?? tBase!.start, clock)}</Start><Finish>${formatMspdiLocalDateTime(eBase?.end ?? tBase!.end, clock)}</Finish>${blDurationMin != null ? `<Duration>${formatIsoDurationFromMinutes(blDurationMin)}</Duration><DurationFormat>${blDurFmt}</DurationFormat>` : ''}${blWork != null ? `<Work>${formatIsoDurationFromMinutes(blWork)}</Work>` : ''}${blBudget != null ? `<Cost>${writeMspdiMoney(blBudget, currency, 'Baseline.Cost')}</Cost>` : ''}</Baseline>`
          : '';

      const notesText = task.notes ? `<Notes>${xmlEscape(task.notes)}</Notes>` : '';

      // Project 2010 (SaveVersion 14): Manual precedes Type.
      return `<Task><UID>${uid}</UID><ID>${displayId}</ID><Name>${xmlEscape(task.title)}</Name><Manual>${task.manual ? 1 : 0}</Manual><Type>${TASK_TYPE_TO_CODE[task.type]}</Type><IsNull>0</IsNull><OutlineNumber>${outlineNumber}</OutlineNumber><OutlineLevel>${level}</OutlineLevel><Priority>${priority}</Priority><Start>${formatMspdiLocalDateTime(tStart, clock)}</Start><Finish>${formatMspdiLocalDateTime(tEnd, clock)}</Finish><Duration>${formatIsoDurationFromMinutes(durMin)}</Duration><DurationFormat>${durFormat}</DurationFormat><Work>${formatIsoDurationFromMinutes(workMin)}</Work><Milestone>${isMilestone ? 1 : 0}</Milestone><Summary>${isSummary ? 1 : 0}</Summary>${fixedCostXml}${pctCompleteXml}${costXml}${actualStartXml}${actualFinishXml}${actualCostXml}${actualWorkXml}${remDurXml}${remainingCostXml}${remWorkXml}<ConstraintType>${cCode}</ConstraintType><CalendarUID>${calUid}</CalendarUID>${constraintDateXml}${deadlineXml}${notesText}${predLinksXml}${baselineXml}</Task>`;
    })
    .join('');

  // Resources XML
  const resUidById = allocateUids(plan.resources.map(r => r.id), 'mspdi-res-');
  const refRateInstant = mgmt?.statusAt ?? schedule.start;
  const ratesByResId = new Map<string, Rate[]>();
  for (const r of mgmt?.rates ?? []) {
    const list = ratesByResId.get(r.resourceId) ?? [];
    list.push(r);
    ratesByResId.set(r.resourceId, list);
  }
  for (const list of ratesByResId.values()) {
    list.sort((a, b) => a.from - b.from);
  }
  let unknownRatesCount = 0;
  let datedRateResourcesCount = 0;
  let exportedAvailabilityCount = 0;
  let dstRateCollisionsCount = 0;
  let truncatedRatePrecisionCount = 0;

  const zeroResourceXml = '<Resource><UID>0</UID><ID>0</ID><Name/><Type>1</Type><IsNull>1</IsNull></Resource>';
  const resourcesXml = plan.resources
    .map((r, idx) => {
      const uid = resUidById.get(r.id)!;
      const typeCode = r.kind === 'material' ? 0 : r.kind === 'service' ? 2 : 1;
      const maxUnits = r.kind === 'material' ? 1 : Number(((r.capacityPct ?? 100) / 100).toFixed(4));
      const calUid = resourceCalendars.get(r.id);
      const periods = ratesByResId.get(r.id) ?? [];
      if (r.rate !== null) {
        const rounded = Number(r.rate.toFixed(digits));
        if (Math.abs(rounded - r.rate) > 1e-9) truncatedRatePrecisionCount++;
      }
      let stdRate: number | null = r.rate;
      if (periods.length) {
        datedRateResourcesCount++;
        let effective: Rate | null = null;
        for (const p of periods) {
          if (p.from <= refRateInstant) effective = p;
          else break;
        }
        if (effective) {
          stdRate = minorToDecimalNumber(effective.amount, currency);
        }
      }
      if (stdRate === null) unknownRatesCount++;
      const stdRateXml =
        stdRate !== null ? `<StandardRate>${stdRate}</StandardRate><StandardRateFormat>2</StandardRateFormat>` : '';
      const matXml = r.unit ? `<MaterialLabel>${xmlEscape(r.unit)}</MaterialLabel>` : '';
      const calXml = r.kind === 'material' ? '' : `<CalendarUID>${calUid}</CalendarUID>`;
      const availXml =
        r.kind !== 'material' && r.availability.length
          ? `<AvailabilityPeriods>${r.availability
              .map((av) => {
                exportedAvailabilityCount++;
                const units = Number((av.capacityPct / 100).toFixed(4));
                return `<AvailabilityPeriod><AvailableFrom>${formatMspdiLocalDateTime(av.start, clock)}</AvailableFrom><AvailableTo>${formatMspdiLocalDateTime(av.end, clock)}</AvailableTo><AvailableUnits>${units}</AvailableUnits></AvailabilityPeriod>`;
              })
              .join('')}</AvailabilityPeriods>`
          : '';
      const ratesXml = periods.length
        ? `<Rates>${periods
            .map((p, pIdx) => {
              const fromStr = formatMspdiLocalDateTime(p.from, clock);
              const next = periods[pIdx + 1];
              let toStr = '2049-12-31T23:59:00';
              if (next) {
                const candidateTo = formatMspdiLocalDateTime(Math.max(p.from, next.from - 1), clock);
                if (candidateTo < fromStr || formatMspdiLocalDateTime(next.from, clock) === fromStr) {
                  dstRateCollisionsCount++;
                  toStr = fromStr;
                } else {
                  toStr = candidateTo;
                }
              }
              return `<Rate><RatesFrom>${fromStr}</RatesFrom><RatesTo>${toStr}</RatesTo><RateTable>0</RateTable><StandardRate>${writeMspdiMoney(p.amount, currency, 'StandardRate')}</StandardRate><StandardRateFormat>2</StandardRateFormat></Rate>`;
            })
            .join('')}</Rates>`
        : '';
      // Resource sequence aligned with Microsoft Learn MSPDI schema:
      // MaterialLabel -> MaxUnits -> StandardRate -> StandardRateFormat -> CalendarUID -> AvailabilityPeriods -> Rates
      return `<Resource><UID>${uid}</UID><ID>${idx + 1}</ID><Name>${xmlEscape(r.name)}</Name><Type>${typeCode}</Type><IsNull>0</IsNull>${matXml}<MaxUnits>${maxUnits}</MaxUnits>${stdRateXml}${calXml}${availXml}${ratesXml}</Resource>`;
    })
    .join('');

  // Assignments XML
  let assignmentUid = 1;
  const assignmentsList: string[] = [];
  for (const { task } of ordered) {
    if (parents.has(task.id)) continue;
    const tUid = taskUidById.get(task.id)!;
    const timing = schedule.byTask.get(task.id);
    for (const alloc of task.assignments) {
      const rUid = resUidById.get(alloc.resourceId);
      const res = plan.resources.find((item) => item.id === alloc.resourceId);
      if (!rUid || !res) continue;
      const units = res.kind === 'material' ? Number(alloc.amount.toFixed(4)) : Number((alloc.amount / 100).toFixed(4));
      const workMin = res.kind === 'material' ? 0 : Math.round(((timing?.workingMinutes ?? task.duration) * alloc.amount) / 100);
      assignmentsList.push(
        `<Assignment><UID>${assignmentUid++}</UID><TaskUID>${tUid}</TaskUID><ResourceUID>${rUid}</ResourceUID><Units>${units}</Units><Work>${formatIsoDurationFromMinutes(workMin)}</Work></Assignment>`,
      );
    }
  }

  const nowIso = (options.nowIso ?? new Date().toISOString()).slice(0, 19);
  const statusDateXml = mgmt ? `<StatusDate>${formatMspdiLocalDateTime(mgmt.statusAt, clock)}</StatusDate>` : '';

  const xml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Project xmlns="http://schemas.microsoft.com/project">',
    `  <SaveVersion>14</SaveVersion>`,
    `  <Name>${xmlEscape(project.name)}</Name>`,
    `  <CreationDate>${nowIso}</CreationDate>`,
    `  <LastSaved>${nowIso}</LastSaved>`,
    `  <ScheduleFromStart>${plan.backward ? 0 : 1}</ScheduleFromStart>`,
    `  <StartDate>${formatMspdiLocalDateTime(schedule.start, clock)}</StartDate>`,
    `  <FinishDate>${formatMspdiLocalDateTime(plan.backward?.finishBy ?? schedule.finish, clock)}</FinishDate>`,
    `  <CurrencyDigits>${digits}</CurrencyDigits>`,
    `  <CurrencyCode>${xmlEscape(currency)}</CurrencyCode>`,
    `  <CalendarUID>${projectCalUid}</CalendarUID>`,
    `  <MinutesPerDay>${plan.minutesPerDay}</MinutesPerDay>`,
    `  <MinutesPerWeek>${plan.minutesPerWeek}</MinutesPerWeek>`,
    `  <DaysPerMonth>20</DaysPerMonth>`,
    ...(statusDateXml ? [`  ${statusDateXml}`] : []),
    `  <Calendars>${calendarsXml}${derived}</Calendars>`,
    `  <Tasks>${summaryTaskXml}${tasksXml}</Tasks>`,
    `  <Resources>${zeroResourceXml}${resourcesXml}</Resources>`,
    `  <Assignments>${assignmentsList.join('')}</Assignments>`,
    '</Project>',
  ].join('\n');

  // Self-verify XML well-formedness via our secure parser before returning
  parseSafeXml(xml);

  const compatibility = buildExportCompatibility(project, plan, fromDailyConversion, overnightSplitCount, {
    unknownRates: unknownRatesCount,
    datedRateResources: datedRateResourcesCount,
    availabilityPeriods: exportedAvailabilityCount,
    dstRateCollisions: dstRateCollisionsCount,
    truncatedRatePrecision: truncatedRatePrecisionCount,
    manualBeforeStart,
  });
  const milestones = ordered.filter(({ task }) => !parents.has(task.id) && task.duration === 0).length;

  return {
    xml,
    fileName: `chronos-${(project.code || 'proyecto').toLowerCase().replace(/[^a-z0-9-_]+/g, '-')}.xml`,
    compatibility,
    counts: {
      tasks: ordered.length,
      summaries: parents.size,
      milestones,
      dependencies: plan.dependencies.length,
      calendars: plan.calendars.length,
      resources: plan.resources.length,
      assignments: assignmentsList.length,
      baselines: plan.baseline || mgmt?.baselines.length ? 1 : 0,
    },
  };
}
