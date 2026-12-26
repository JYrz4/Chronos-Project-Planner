import type { MinuteTask, ProfessionalPlan } from './professional-types.js';

export interface RecurrenceRule {
  start: string; // lower bound, local YYYY-MM-DDTHH:mm in the series zone
  frequency: 'daily' | 'weekly' | 'monthly' | 'yearly';
  interval: number;
  weekdays: number[]; // Sunday = 0. Week starts Monday.
  ordinal: number | null; // -1 or 1..5, with a single weekday
  day: number;
  count: number | null;
  until: string | null;
  exclude: string[];
  add: string[];
  fold: 'earlier' | 'later';
  policy: 'fixed' | 'next' | 'skip';
}
export type SeriesTemplate = Pick<MinuteTask,'title'|'duration'|'basis'|'calendarId'|'owner'|'assignments'>;
export interface SeriesRevision {
  rule: RecurrenceRule;
  template: SeriesTemplate;
  from: string | null;
}
export interface SeriesSlot {
  id: string; // also the permanent task ID, never a row index or a date
  nominal: string;
  instant: number;
  revision: number;
  state: 'active' | 'cancelled' | 'retired' | 'omitted';
}
export interface TaskSeries {
  id: string; // also the summary ID when at least one child is active
  zone: string;
  revisions: SeriesRevision[];
  slots: SeriesSlot[];
  ended: boolean;
}
export function seriesIndex(plan: ProfessionalPlan) {
  const index = new Map<string,{series:TaskSeries; slot?:SeriesSlot}>();
  for (const series of plan.series ?? []) {
    index.set(series.id,{series});
    for (const slot of series.slots) index.set(slot.id,{series,slot});
  }
  return index;
}
export function seriesCells(index: ReturnType<typeof seriesIndex>, id: string) {
  const item = index.get(id);
  return [item?.series.id ?? '', item?.slot?.nominal ?? '', item?.series.zone ?? ''];
}

const date = (x: unknown): x is string => typeof x === 'string' && /^\d{4}-\d\d-\d\d$/.test(x) &&
  x>='1900-01-01' && x<='2399-12-31' && Number.isFinite(Date.parse(x)) && new Date(x).toISOString().slice(0,10) === x;
const local = (x: unknown): x is string => typeof x === 'string' && date(x.slice(0,10)) &&
  /^T(?:[01]\d|2[0-3]):[0-5]\d$/.test(x.slice(10));
const integer = (x:number,min:number,max:number) => Number.isInteger(x) && x >= min && x <= max;
export function checkRule(rule:RecurrenceRule): void {
  if (!rule || !local(rule.start) || !integer(rule.interval,1,366) ||
      !['daily','weekly','monthly','yearly'].includes(rule.frequency) ||
      !['earlier','later'].includes(rule.fold) || !['fixed','next','skip'].includes(rule.policy) ||
      !Array.isArray(rule.weekdays) || rule.weekdays.length>7 ||
      !rule.weekdays.every(x=>integer(x,0,6)) || new Set(rule.weekdays).size !== rule.weekdays.length ||
      !integer(rule.day,1,31)) throw Error('Revisa la fecha, frecuencia, día e intervalo (1–366).');
  if (rule.frequency==='weekly' && !rule.weekdays.length) throw Error('Elige al menos un día semanal.');
  if (rule.ordinal !== null && (rule.frequency!=='monthly' || rule.weekdays.length!==1 ||
      !(rule.ordinal===-1 || integer(rule.ordinal,1,5)))) throw Error('El ordinal mensual necesita un solo día de semana.');
  if (rule.until===null ? rule.count===null || !integer(rule.count,1,4999)
    : rule.count!==null || !date(rule.until) || rule.until<rule.start.slice(0,10))
    throw Error('Indica un final inclusivo o entre 1 y 4.999 ocurrencias.');
  for (const dates of [rule.add,rule.exclude]) {
    if (!Array.isArray(dates) || dates.length>5000 || !dates.every(date)) throw Error('Usa fechas AAAA-MM-DD en las excepciones.');
  }
  if (rule.add.some(day=>day<rule.start.slice(0,10) || (rule.until!==null && day>rule.until)))
    throw Error('Las fechas adicionales deben estar dentro del período.');
}
