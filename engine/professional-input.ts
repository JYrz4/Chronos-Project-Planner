import { MINUTES_PER_DAY, timeMinutes, type ProfessionalPlan, type Shift, type TimeBasis, type TimeUnit } from './professional-types.js';

const words = ['cero', 'un', 'dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho', 'nueve', 'diez'];
export const DURATION_EXPRESSION = '(?:[+-]?\\d+(?:[.,]\\d+)?|cero|un|una|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)\\s*(?:minutos?|min|horas?|hs?|d[ií]as?|d|semanas?|w)';

export function readDuration(value: string, basis: TimeBasis, plan: ProfessionalPlan, defaultUnit?: TimeUnit): number {
  const raw = value.trim().toLowerCase();
  const match = /^([+-]?\d+(?:[.,]\d+)?|[a-z]+)\s*(minutos?|min|horas?|hs?|d[ií]as?|d|semanas?|w)?$/.exec(raw);
  if (!match || (!match[2] && !defaultUnit)) throw new Error('Indique duración y unidad, por ejemplo 90 min, 2 h, 1 d o 1 semana.');
  const number = /^[a-z]+$/.test(match[1]) ? words.indexOf(['una', 'uno'].includes(match[1]) ? 'un' : match[1]) : Number(match[1].replace(',', '.'));
  if (/^[a-z]+$/.test(match[1]) && number < 0) throw new Error('La cantidad de tiempo no está reconocida.');
  const unit = match[2] ? ({ m: 'min', h: 'h', d: 'd', s: 'w', w: 'w' } as const)[match[2][0] as 'm' | 'h' | 'd' | 's' | 'w'] : defaultUnit!;
  return timeMinutes(number, unit, basis, plan);
}

function civilMinute(value: string, midnightEnd = false): number {
  const [hours, minutes] = value.split(':').map(Number);
  if (midnightEnd && hours === 24 && minutes === 0) return MINUTES_PER_DAY;
  if (hours > 23 || minutes > 59) throw new Error('La hora debe estar entre 00:00 y 23:59. Puede cerrar un turno a las 24:00.');
  return hours * 60 + minutes;
}

export function readShifts(value: string): Shift[] {
  return value.trim().split(/[,;]+/).filter((part) => part.trim()).map((part) => {
    const match = /^\s*(\d{2}:\d{2})\s*(?:[-–—]|a)\s*(\d{2}:\d{2})\s*$/.exec(part);
    if (!match) throw new Error('Escriba franjas como 08:00–12:00, 13:00–17:00.');
    const start = civilMinute(match[1]);
    const end = civilMinute(match[2], true);
    if (start === end) throw new Error('La apertura y el cierre de un turno deben ser distintos. Indique 00:00–24:00 para el día completo.');
    return { start, end: end < start ? end + MINUTES_PER_DAY : end };
  });
}

export function displayShifts(value: Shift[]): string {
  const time = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
  return value.map(({ start, end }) => `${time(start)}–${time(end > MINUTES_PER_DAY ? end - MINUTES_PER_DAY : end)}`).join(', ');
}

/** Percent is an explicit conversion at entry, not a dynamic stored formula. */
export function readLag(text: string, basis: TimeBasis, plan: ProfessionalPlan, duration?: number): number {
  const match = /^([+-]?\d+(?:[.,]\d+)?)\s*%$/.exec(text.trim());
  if (!match) return readDuration(text, basis, plan, 'min');
  if (duration == null || !duration) throw new Error('El porcentaje requiere una predecesora con duración calculada positiva.');
  return timeMinutes(duration * Number(match[1].replace(',', '.')) / 100, 'min', basis, plan);
}
