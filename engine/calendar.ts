import type { WorkCalendar } from './types.js';

const MS_PER_DAY = 86_400_000;

export function parseIsoDate(dateStr: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  if (!m) {
    throw new Error(`Fecha ISO inválida: "${dateStr}". Formato esperado YYYY-MM-DD.`);
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const check = new Date(0);
  const utc = check.setUTCFullYear(year, month - 1, day);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    throw new Error(`Fecha de calendario inexistente: "${dateStr}".`);
  }
  return Math.floor(utc / MS_PER_DAY);
}

export function isValidIsoDate(dateStr: string): boolean {
  try {
    parseIsoDate(dateStr);
    return true;
  } catch {
    return false;
  }
}

export function formatIsoDate(dayIdx: number): string {
  const d = new Date(dayIdx * MS_PER_DAY);
  const y = d.getUTCFullYear();
  if (!Number.isInteger(y) || y < 0 || y > 9999) throw new RangeError('Fecha fuera del calendario de Chronos.');
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${String(y).padStart(4, '0')}-${m}-${day}`;
}

export function getDayOfWeek(dayIdx: number): number {
  return new Date(dayIdx * MS_PER_DAY).getUTCDay(); // 0=Sun..6=Sat
}

export function getCalendarDayMode(calendar: WorkCalendar): 'working' | 'calendar' {
  if (calendar.dayMode === 'calendar') return 'calendar';
  if (calendar.dayMode === 'working') return 'working';
  if (calendar.workingDays.length === 7 && calendar.holidays.length === 0) {
    return 'calendar';
  }
  return 'working';
}

export function getDayUnitLabel(calendar: WorkCalendar, short = false): string {
  if (getCalendarDayMode(calendar) === 'calendar') {
    return short ? 'd nat.' : 'días naturales';
  }
  return short ? 'd lab.' : 'días laborables';
}

export function buildHolidaySet(calendar: WorkCalendar): Set<number> {
  if (getCalendarDayMode(calendar) === 'calendar') {
    return new Set<number>();
  }
  const set = new Set<number>();
  for (const h of calendar.holidays) {
    if (isValidIsoDate(h.date)) {
      set.add(parseIsoDate(h.date));
    }
  }
  return set;
}

export function buildWorkingDaySet(calendar: WorkCalendar): Set<number> {
  if (getCalendarDayMode(calendar) === 'calendar') {
    return new Set([0, 1, 2, 3, 4, 5, 6]);
  }
  const valid = calendar.workingDays.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6);
  return new Set(valid.length > 0 ? valid : [1, 2, 3, 4, 5]);
}

export function isWorkingDay(
  dayIdx: number,
  calendar: WorkCalendar,
  holidaySet?: Set<number>,
  workingSet?: Set<number>,
): boolean {
  const wSet = workingSet ?? buildWorkingDaySet(calendar);
  const hSet = holidaySet ?? buildHolidaySet(calendar);
  return wSet.has(getDayOfWeek(dayIdx)) && !hSet.has(dayIdx);
}

export function nextWorkingDay(
  dayIdx: number,
  calendar: WorkCalendar,
  holidaySet?: Set<number>,
  workingSet?: Set<number>,
): number {
  const wSet = workingSet ?? buildWorkingDaySet(calendar);
  const hSet = holidaySet ?? buildHolidaySet(calendar);
  let cur = dayIdx;
  while (!isWorkingDay(cur, calendar, hSet, wSet)) cur++;
  return cur;
}

export function prevWorkingDay(
  dayIdx: number,
  calendar: WorkCalendar,
  holidaySet?: Set<number>,
  workingSet?: Set<number>,
): number {
  const wSet = workingSet ?? buildWorkingDaySet(calendar);
  const hSet = holidaySet ?? buildHolidaySet(calendar);
  let cur = dayIdx;
  while (!isWorkingDay(cur, calendar, hSet, wSet)) cur--;
  return cur;
}

function countWorkingDays(start: number, end: number, working: Set<number>, holidays: Set<number>): number {
  const length = end - start;
  if (length <= 0) return 0;
  let count = Math.floor(length / 7) * working.size;
  for (let d = end - length % 7; d < end; d++) {
    if (working.has(getDayOfWeek(d))) count++;
  }
  for (const day of holidays) {
    if (day >= start && day < end && working.has(getDayOfWeek(day))) count--;
  }
  return count;
}

export function addWorkingDays(
  dayIdx: number,
  deltaWorkDays: number,
  calendar: WorkCalendar,
  holidaySet?: Set<number>,
  workingSet?: Set<number>,
): number {
  const wSet = workingSet ?? buildWorkingDaySet(calendar);
  const hSet = holidaySet ?? buildHolidaySet(calendar);
  let cur = isWorkingDay(dayIdx, calendar, hSet, wSet)
    ? dayIdx
    : deltaWorkDays >= 0
      ? nextWorkingDay(dayIdx, calendar, hSet, wSet)
      : prevWorkingDay(dayIdx, calendar, hSet, wSet);

  const remaining = Math.abs(Math.trunc(deltaWorkDays));
  if (!Number.isSafeInteger(remaining) || remaining > 3_660_000) {
    throw new RangeError('El cronograma excede el calendario representable.');
  }
  if (remaining === 0) return cur;
  const step = deltaWorkDays >= 0 ? 1 : -1;
  if (wSet.size === 7 && hSet.size === 0) return cur + step * remaining;
  let lo = remaining;
  let hi = Math.ceil((remaining + hSet.size) * 7 / wSet.size) + 7;
  while (lo < hi) {
    const distance = Math.floor((lo + hi) / 2);
    const work = step > 0
      ? countWorkingDays(cur + 1, cur + distance + 1, wSet, hSet)
      : countWorkingDays(cur - distance, cur, wSet, hSet);
    if (work < remaining) lo = distance + 1;
    else hi = distance;
  }
  return cur + lo * step;
}

/**
 * Maps an ISO date string to an ordinal working-day index relative to projectStartDate (0 = first working day >= start).
 */
export function dateToWorkIndex(
  dateStr: string,
  projectStartDate: string,
  calendar: WorkCalendar,
): number {
  const hSet = buildHolidaySet(calendar);
  const wSet = buildWorkingDaySet(calendar);
  const startDay = nextWorkingDay(parseIsoDate(projectStartDate), calendar, hSet, wSet);
  const targetRaw = parseIsoDate(dateStr);
  const targetDay = nextWorkingDay(targetRaw, calendar, hSet, wSet);

  return targetDay >= startDay
    ? countWorkingDays(startDay, targetDay, wSet, hSet)
    : -countWorkingDays(targetDay, startDay, wSet, hSet);
}

/**
 * Converts a working-day index (0-based from project start) back to a canonical ISO date string.
 */
export function workIndexToDate(
  workIndex: number,
  projectStartDate: string,
  calendar: WorkCalendar,
): string {
  const hSet = buildHolidaySet(calendar);
  const wSet = buildWorkingDaySet(calendar);
  const startDay = nextWorkingDay(parseIsoDate(projectStartDate), calendar, hSet, wSet);
  return formatIsoDate(addWorkingDays(startDay, Math.round(workIndex), calendar, hSet, wSet));
}

export function workingDaysBetween(
  startStr: string,
  endStr: string,
  calendar: WorkCalendar,
): number {
  const hSet = buildHolidaySet(calendar);
  const wSet = buildWorkingDaySet(calendar);
  const s = parseIsoDate(startStr);
  const e = parseIsoDate(endStr);
  return countWorkingDays(s, e + 1, wSet, hSet);
}

export function listCalendarDaysInRange(startStr: string, endStr: string): string[] {
  const s = parseIsoDate(startStr);
  const e = parseIsoDate(endStr);
  const out: string[] = [];
  for (let d = s; d <= e; d++) {
    out.push(formatIsoDate(d));
  }
  return out;
}
