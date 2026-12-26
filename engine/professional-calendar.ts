import { MINUTES_PER_DAY as DAY, type Interval, type MinuteCalendar, type MinuteResource } from './professional-types.js';

const dateText = (day: number) => new Date(day * DAY * 60000).toISOString().slice(0, 10);
const dayOf = (minute: number) => Math.floor(minute / DAY);
const weekday = (day: number) => ((day + 4) % 7 + 7) % 7;

export function mergeIntervals(intervals: Interval[]): Interval[] {
  const result: Interval[] = [];
  for (const interval of [...intervals].sort((a, b) => a.start - b.start || a.end - b.end)) {
    const last = result.at(-1);
    if (last && last.end >= interval.start) last.end = Math.max(last.end, interval.end);
    else result.push({ ...interval });
  }
  return result;
}

export function intersectIntervals(a: Interval[], b: Interval[]): Interval[] {
  const common: Interval[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const start = Math.max(a[i].start, b[j].start);
    const end = Math.min(a[i].end, b[j].end);
    if (start < end) common.push({ start, end });
    if (a[i].end <= b[j].end) i++;
    else j++;
  }
  return common;
}

/** Project timezone rules are independent of the host's default timezone. */
export class ProjectClock {
  private readonly formatter: Intl.DateTimeFormat;
  private readonly offsets = new Map<number, number>();
  private readonly days = new Map<number, Array<Interval & { offset: number }>>();

  constructor(readonly timeZone: string) {
    this.formatter = new Intl.DateTimeFormat('en', { timeZone, timeZoneName: 'longOffset' });
  }

  private offset(minute: number): number {
    const previous = this.offsets.get(minute);
    if (previous !== undefined) return previous;
    const label = this.formatter.formatToParts(minute * 60000).find((part) => part.type === 'timeZoneName')!.value;
    const parts = /^GMT([+-])(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(label);
    const offset = parts ? (parts[1] === '-' ? -1 : 1) * (Number(parts[2]) * 60 + Number(parts[3]) + Math.round(Number(parts[4] ?? 0) / 60)) : 0;
    this.offsets.set(minute, offset);
    return offset;
  }

  utcSegments(day: number): Array<Interval & { offset: number }> {
    const cached = this.days.get(day);
    if (cached) return cached;
    const result: Array<Interval & { offset: number }> = [];
    const end = (day + 1) * DAY;
    let start = day * DAY;
    let offset = this.offset(start);
    // Locate changes at minute resolution. IANA transitions are separated by well over six hours.
    for (let probe = start + 360; probe <= end; probe += 360) {
      const after = this.offset(probe);
      if (after === offset) continue;
      let first = probe - 360 + 1;
      let last = probe;
      while (first < last) {
        const mid = Math.floor((first + last) / 2);
        if (this.offset(mid) === offset) first = mid + 1;
        else last = mid;
      }
      result.push({ start, end: first, offset });
      start = first;
      offset = after;
    }
    if (start < end) result.push({ start, end, offset });
    this.days.set(day, result);
    return result;
  }

  localText(instant: number): string {
    return new Date((instant + this.offset(instant)) * 60000).toISOString().slice(0, 16);
  }

  startOfCivilDay(date: string): number {
    const start = Date.parse(date + 'T00:00:00Z') / 60000;
    // At a midnight transition, use the first available instant after the date boundary.
    for (let day = dayOf(start) - 1; day <= dayOf(start) + 2; day++) {
      for (const segment of this.utcSegments(day)) {
        const candidate = Math.max(start - segment.offset, segment.start);
        if (candidate < segment.end) return candidate;
      }
    }
    return start;
  }

  parseLocal(value: string, repeated: 'earlier' | 'later' = 'earlier'): number {
    const civil = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value) ? Date.parse(value + ':00Z') / 60000 : NaN;
    if (!Number.isFinite(civil) || new Date(civil * 60000).toISOString().slice(0, 16) !== value) {
      throw new Error('Introduzca una fecha y hora válidas, con precisión de minutos.');
    }
    const options: number[] = [];
    for (let day = dayOf(civil) - 1; day <= dayOf(civil) + 1; day++) {
      for (const segment of this.utcSegments(day)) {
        const instant = civil - segment.offset;
        if (instant >= segment.start && instant < segment.end) options.push(instant);
      }
    }
    const chosen = repeated === 'earlier' ? options[0] : options.at(-1);
    if (chosen === undefined) throw new Error('Esa hora local no existe por un cambio de hora en la zona del proyecto.');
    return chosen;
  }
}

type DayIntervals = (day: number) => Interval[];

export class CalendarIndex {
  readonly clock: ProjectClock;
  private readonly definitions: Map<string, MinuteCalendar>;
  private readonly cached = new Map<string, DayIntervals>();

  constructor(zone: string, calendars: MinuteCalendar[]) {
    this.clock = new ProjectClock(zone);
    this.definitions = new Map(calendars.map((calendar) => [calendar.id, calendar]));
  }

  calendar(id: string): DayIntervals {
    const existing = this.cached.get(id);
    if (existing) return existing;
    const calendar = this.definitions.get(id)!;
    const exceptions = new Map(calendar.exceptions.map((item) => [item.date, item.shifts]));
    const localDays = new Map<number, Interval[]>();
    const utcDays = new Map<number, Interval[]>();
    const local = (day: number) => {
      const cached = localDays.get(day);
      if (cached) return cached;
      const override = exceptions.get(dateText(day));
      const shifts = override ?? calendar.week[weekday(day)];
      const parts = shifts.map(({ start, end }) => ({ start, end: Math.min(end, DAY) }));
      if (!override) {
        const carry = exceptions.get(dateText(day - 1)) ?? calendar.week[weekday(day - 1)];
        for (const shift of carry) if (shift.end > DAY) parts.push({ start: 0, end: shift.end - DAY });
      }
      const value = mergeIntervals(parts);
      localDays.set(day, value);
      return value;
    };
    const intervals: DayIntervals = (day) => {
      const cached = utcDays.get(day);
      if (cached) return cached;
      const parts: Interval[] = [];
      for (const segment of this.clock.utcSegments(day)) {
        const first = dayOf(segment.start + segment.offset);
        const last = dayOf(segment.end - 1 + segment.offset);
        for (let civilDay = first; civilDay <= last; civilDay++) {
          const base = civilDay * DAY - segment.offset;
          for (const shift of local(civilDay)) {
            const start = Math.max(segment.start, shift.start + base);
            const end = Math.min(segment.end, shift.end + base);
            if (start < end) parts.push({ start, end });
          }
        }
      }
      const value = mergeIntervals(parts);
      utcDays.set(day, value);
      return value;
    };
    this.cached.set(id, intervals);
    return intervals;
  }

  capacity(resource: MinuteResource, calendarId: string, day: number): Array<Interval & { capacityPct: number }> {
    const start = day * DAY;
    const end = start + DAY;
    const windows = resource.availability;
    const result: Array<Interval & { capacityPct: number }> = [];
    let lo = 0;
    let hi = windows.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (windows[mid].end <= start) lo = mid + 1;
      else hi = mid;
    }
    for (let cursor = start; cursor < end;) {
      const window = windows[lo];
      if (window && window.start <= cursor) {
        const next = Math.min(end, window.end);
        result.push({ start: cursor, end: next, capacityPct: window.capacityPct });
        cursor = next;
        lo++;
      } else {
        const next = Math.min(end, window?.start ?? end);
        result.push({ start: cursor, end: next, capacityPct: resource.capacityPct ?? 0 });
        cursor = next;
      }
    }
    const working = this.calendar(resource.calendarId ?? calendarId)(day);
    return result.flatMap(({ start, end, capacityPct }) =>
      intersectIntervals([{ start, end }], working).map((part) => ({ ...part, capacityPct })));
  }
}

export class WorkAxis {
  constructor(readonly first: number, readonly last: number, readonly getDay: DayIntervals, private readonly visit: () => void) {}

  *intervals(from: number, to: number, reverse = false): Generator<Interval> {
    from = Math.max(this.first, from);
    to = Math.min(this.last, to);
    if (from >= to) return;
    const first = dayOf(from);
    const last = dayOf(to - 1);
    for (let day = reverse ? last : first; day >= first && day <= last; day += reverse ? -1 : 1) {
      this.visit();
      const intervals = this.getDay(day);
      for (let i = reverse ? intervals.length - 1 : 0; i >= 0 && i < intervals.length; i += reverse ? -1 : 1) {
        const start = Math.max(from, intervals[i].start);
        const end = Math.min(to, intervals[i].end);
        if (start < end) yield { start, end };
      }
    }
  }

  shift(instant: number, by: number): number | null {
    if (!by) return instant;
    let remaining = Math.abs(by);
    const forward = by > 0;
    for (const { start, end } of this.intervals(forward ? instant : this.first, forward ? this.last : instant, !forward)) {
      if (end - start >= remaining) return forward ? start + remaining : end - remaining;
      remaining -= end - start;
    }
    return null;
  }

  // Repeated floats over long ranges share daily totals, scoped to this axis/run.
  private prefix?: Map<number, number>;
  private cumulative(day: number): number {
    const data = this.prefix!;
    if (data.has(day)) return data.get(day)!;
    const step = day < this.firstDay ? -1 : 1;
    let i = step < 0 ? this.firstDay : this.lastDay;
    let sum = data.get(i)!;
    while (i !== day) {
      this.visit();
      for (const part of this.getDay(step > 0 ? i : i - 1)) sum += step * (part.end - part.start);
      i += step;
      data.set(i, sum);
    }
    if (step < 0) this.firstDay = day;
    else this.lastDay = day;
    return sum;
  }
  private firstDay = 0;
  private lastDay = 0;
  between(from: number, to: number): number {
    if (from > to) return -this.between(to, from);
    if (to - from > DAY * 8 && from >= this.first && to <= this.last) {
      const a = dayOf(from) + 1, b = dayOf(to);
      if (!this.prefix) {
        this.firstDay = this.lastDay = a;
        this.prefix = new Map([[a, 0]]);
      }
      return this.between(from, a * DAY) + this.cumulative(b) - this.cumulative(a) + this.between(b * DAY, to);
    }
    let total = 0;
    for (const interval of this.intervals(Math.min(from, to), Math.max(from, to))) total += interval.end - interval.start;
    return from <= to ? total : -total;
  }
}
