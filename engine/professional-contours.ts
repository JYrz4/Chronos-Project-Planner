import type { ContourKind, Interval, MinuteAssignment, MinuteResource, MinuteTask, ResourceContour } from './professional-types.js';
import { HORIZON_MINUTES } from './professional-types.js';

export const MAX_CONTOUR_BANDS = 64;
export const CONTOUR_EPSILON = 1e-9;

export interface ContourPresetMeta {
  kind: ContourKind;
  label: string;
  description: string;
  weights: readonly number[];
}

/**
 * Explicit, reproducible preset dedication profiles.
 * All presets are normalized (mean = 1.0) so total work = amount * effectiveDuration / 100
 * unless the user explicitly sets `normalized: false` on a custom profile.
 */
export const CONTOUR_PRESETS: Record<ContourKind, ContourPresetMeta> = {
  flat: {
    kind: 'flat',
    label: 'Uniforme',
    description: 'Dedicación constante en todo el tiempo activo (w = [1]).',
    weights: [1],
  },
  'ramp-up': {
    kind: 'ramp-up',
    label: 'Creciente',
    description: 'Incremento lineal en 5 tramos (w = [0.4, 0.7, 1.0, 1.3, 1.6], media = 1.0).',
    weights: [0.4, 0.7, 1.0, 1.3, 1.6],
  },
  'ramp-down': {
    kind: 'ramp-down',
    label: 'Decreciente',
    description: 'Descenso lineal en 5 tramos (w = [1.6, 1.3, 1.0, 0.7, 0.4], media = 1.0).',
    weights: [1.6, 1.3, 1.0, 0.7, 0.4],
  },
  'front-loaded': {
    kind: 'front-loaded',
    label: 'Carga inicial',
    description: 'Mayor intensidad al inicio en 4 tramos (w = [1.6, 1.2, 0.8, 0.4], media = 1.0).',
    weights: [1.6, 1.2, 0.8, 0.4],
  },
  'back-loaded': {
    kind: 'back-loaded',
    label: 'Carga final',
    description: 'Mayor intensidad al final en 4 tramos (w = [0.4, 0.8, 1.2, 1.6], media = 1.0).',
    weights: [0.4, 0.8, 1.2, 1.6],
  },
  bell: {
    kind: 'bell',
    label: 'Campana',
    description: 'Pico central en 4 tramos (w = [0.5, 1.5, 1.5, 0.5], media = 1.0).',
    weights: [0.5, 1.5, 1.5, 0.5],
  },
  custom: {
    kind: 'custom',
    label: 'Personalizado',
    description: 'Intensidad definida manualmente por tramos iguales o duraciones explícitas.',
    weights: [1, 1, 1, 1],
  },
};

export interface WeightedInterval extends Interval {
  amountPct: number;
  bandIndex: number;
}

export interface ContourBandSummary {
  index: number;
  offsetStart: number;
  offsetEnd: number;
  durationMinutes: number;
  weight: number;
  effectivePct: number;
  workMinutes: number;
}

export interface ContourSummary {
  kind: ContourKind;
  isNormalized: boolean;
  /** Weighted average dedication % across effective active duration. */
  meanAmountPct: number;
  /** True instantaneous peak dedication % (detects overloads hidden by flat average). */
  peakAmountPct: number;
  minAmountPct: number;
  /** Total work in unit-minutes across the active duration. */
  totalWorkMinutes: number;
  /** Average multiplier relative to `assignment.amount` (1.0 when normalized). */
  workMultiplier: number;
  bands: ContourBandSummary[];
}

export function isFlatContour(contour: ResourceContour | undefined): boolean {
  if (!contour || contour.kind === 'flat') return true;
  if (contour.kind === 'custom') {
    if (contour.bands?.length) {
      const first = contour.bands[0]!.weight;
      return contour.normalized !== false
        ? contour.bands.every((b) => Math.abs(b.weight - first) < CONTOUR_EPSILON)
        : contour.bands.every((b) => Math.abs(b.weight - 1) < CONTOUR_EPSILON);
    }
    if (contour.weights?.length) {
      const first = contour.weights[0]!;
      return contour.normalized !== false
        ? contour.weights.every((w) => Math.abs(w - first) < CONTOUR_EPSILON)
        : contour.weights.every((w) => Math.abs(w - 1) < CONTOUR_EPSILON);
    }
  }
  return false;
}

/** Validates a ResourceContour contract. Returns null if valid, or a Spanish error message. */
export function validateContour(contour: unknown, isMaterial: boolean): string | null {
  if (contour === undefined) return null;
  if (isMaterial) return 'los recursos de material no admiten perfiles variables de dedicación';
  if (typeof contour !== 'object' || contour === null || Array.isArray(contour)) return 'perfil de dedicación no válido';
  const c = contour as Record<string, unknown>;
  const kind = c.kind;
  if (typeof kind !== 'string' || !(kind in CONTOUR_PRESETS)) return 'tipo de perfil de dedicación no válido';
  if (c.normalized !== undefined && typeof c.normalized !== 'boolean') return 'indicador de normalización de perfil no válido';
  if (c.weights !== undefined && c.bands !== undefined) return 'no combine weights y bands en el mismo perfil';

  if (c.weights !== undefined) {
    if (!Array.isArray(c.weights) || c.weights.length < 1 || c.weights.length > MAX_CONTOUR_BANDS) {
      return `número de tramos de perfil no válido (1..${MAX_CONTOUR_BANDS})`;
    }
    let sum = 0;
    for (const w of c.weights) {
      if (typeof w !== 'number' || !Number.isFinite(w) || w < 0 || w > 100) {
        return 'peso de perfil fuera de rango (0..100)';
      }
      sum += w;
    }
    if (sum <= CONTOUR_EPSILON) return 'la suma de pesos del perfil debe ser positiva';
  }

  if (c.bands !== undefined) {
    if (!Array.isArray(c.bands) || c.bands.length < 1 || c.bands.length > MAX_CONTOUR_BANDS) {
      return `número de intervalos de perfil no válido (1..${MAX_CONTOUR_BANDS})`;
    }
    let weightedSum = 0;
    let durSum = 0;
    for (const band of c.bands) {
      if (typeof band !== 'object' || band === null || Array.isArray(band)) return 'intervalo de perfil no válido';
      const b = band as Record<string, unknown>;
      if (typeof b.durationMinutes !== 'number' || !Number.isInteger(b.durationMinutes) || b.durationMinutes < 1 || b.durationMinutes > HORIZON_MINUTES) {
        return 'duración de intervalo de perfil no válida';
      }
      if (typeof b.weight !== 'number' || !Number.isFinite(b.weight) || b.weight < 0 || b.weight > 100) {
        return 'peso de intervalo de perfil fuera de rango (0..100)';
      }
      durSum += b.durationMinutes;
      weightedSum += b.durationMinutes * b.weight;
    }
    if (durSum <= 0 || weightedSum <= CONTOUR_EPSILON) return 'los intervalos del perfil deben tener trabajo positivo';
  }

  if (kind === 'custom' && c.weights === undefined && c.bands === undefined) {
    return 'el perfil personalizado requiere weights o bands';
  }
  return null;
}

/**
 * Resolves exact effective bands (offsetStart, offsetEnd, durationMinutes, effectiveWeight)
 * across `totalEffectiveMinutes` without losing or inventing a single minute.
 */
export function resolveContourBands(
  totalEffectiveMinutes: number,
  contour: ResourceContour | undefined,
): Array<{ index: number; offsetStart: number; offsetEnd: number; durationMinutes: number; weight: number }> {
  if (totalEffectiveMinutes <= 0) return [];
  if (!contour || isFlatContour(contour)) {
    return [{ index: 0, offsetStart: 0, offsetEnd: totalEffectiveMinutes, durationMinutes: totalEffectiveMinutes, weight: 1 }];
  }

  const normalized = contour.normalized !== false;

  if (contour.bands && contour.bands.length > 0) {
    const rawTotal = contour.bands.reduce((s, b) => s + b.durationMinutes, 0);
    const rawWeighted = contour.bands.reduce((s, b) => s + b.durationMinutes * b.weight, 0);
    const scaleFactor = normalized && rawWeighted > CONTOUR_EPSILON ? rawTotal / rawWeighted : 1;

    const out: Array<{ index: number; offsetStart: number; offsetEnd: number; durationMinutes: number; weight: number }> = [];
    let cumRaw = 0;
    let prevOff = 0;
    for (let i = 0; i < contour.bands.length; i++) {
      const b = contour.bands[i]!;
      cumRaw += b.durationMinutes;
      const nextOff = i === contour.bands.length - 1
        ? totalEffectiveMinutes
        : Math.round((cumRaw * totalEffectiveMinutes) / rawTotal);
      const clampedNext = Math.max(prevOff, Math.min(totalEffectiveMinutes, nextOff));
      if (clampedNext > prevOff) {
        out.push({
          index: i,
          offsetStart: prevOff,
          offsetEnd: clampedNext,
          durationMinutes: clampedNext - prevOff,
          weight: b.weight * scaleFactor,
        });
      }
      prevOff = clampedNext;
    }
    return out;
  }

  const rawWeights = contour.weights?.length
    ? contour.weights
    : CONTOUR_PRESETS[contour.kind].weights;
  const k = rawWeights.length;
  const sumW = rawWeights.reduce((s, w) => s + w, 0);
  const meanW = sumW / k;
  const normScale = normalized && meanW > CONTOUR_EPSILON ? 1 / meanW : 1;

  // Divide totalEffectiveMinutes across k bands with integer boundaries; if a band shrinks
  // to 0 minutes (e.g. task duration < band count), distribute cleanly across non-empty bands.
  const out: Array<{ index: number; offsetStart: number; offsetEnd: number; durationMinutes: number; weight: number }> = [];
  let prevOff = 0;
  for (let i = 0; i < k; i++) {
    const nextOff = i === k - 1 ? totalEffectiveMinutes : Math.round(((i + 1) * totalEffectiveMinutes) / k);
    const clampedNext = Math.max(prevOff, Math.min(totalEffectiveMinutes, nextOff));
    if (clampedNext > prevOff) {
      out.push({
        index: i,
        offsetStart: prevOff,
        offsetEnd: clampedNext,
        durationMinutes: clampedNext - prevOff,
        weight: rawWeights[i]! * normScale,
      });
    }
    prevOff = clampedNext;
  }
  return out;
}

/**
 * Returns the exact work multiplier (ratio of contoured work to flat work) over `totalEffectiveMinutes`.
 * Always equals 1.0 when `normalized !== false` and all bands have positive duration.
 */
export function contourWorkMultiplier(totalEffectiveMinutes: number, contour: ResourceContour | undefined): number {
  if (!contour || isFlatContour(contour) || totalEffectiveMinutes <= 0) return 1;
  const bands = resolveContourBands(totalEffectiveMinutes, contour);
  if (!bands.length) return 1;
  const weightedSum = bands.reduce((s, b) => s + b.durationMinutes * b.weight, 0);
  return weightedSum / totalEffectiveMinutes;
}

/** Computes summary metrics for an assignment contour (used by editor preview & validation). */
export function summarizeContour(
  amountPct: number,
  effectiveDurationMinutes: number,
  contour: ResourceContour | undefined,
): ContourSummary {
  const kind: ContourKind = contour?.kind ?? 'flat';
  const isNormalized = contour?.normalized !== false;
  const bandsRaw = resolveContourBands(Math.max(0, effectiveDurationMinutes), contour);
  const bands: ContourBandSummary[] = bandsRaw.map((b) => {
    const effectivePct = amountPct * b.weight;
    return {
      index: b.index,
      offsetStart: b.offsetStart,
      offsetEnd: b.offsetEnd,
      durationMinutes: b.durationMinutes,
      weight: +b.weight.toFixed(6),
      effectivePct: +effectivePct.toFixed(4),
      workMinutes: +((b.durationMinutes * effectivePct) / 100).toFixed(4),
    };
  });
  const totalWorkMinutes = bands.reduce((s, b) => s + b.workMinutes, 0);
  const meanAmountPct = effectiveDurationMinutes > 0
    ? (totalWorkMinutes * 100) / effectiveDurationMinutes
    : amountPct;
  const peakAmountPct = bands.length ? Math.max(...bands.map((b) => b.effectivePct)) : 0;
  const minAmountPct = bands.length ? Math.min(...bands.map((b) => b.effectivePct)) : 0;
  return {
    kind,
    isNormalized,
    meanAmountPct: +meanAmountPct.toFixed(4),
    peakAmountPct: +peakAmountPct.toFixed(4),
    minAmountPct: +minAmountPct.toFixed(4),
    totalWorkMinutes: +totalWorkMinutes.toFixed(4),
    workMultiplier: amountPct > 0 ? +(meanAmountPct / amountPct).toFixed(6) : 1,
    bands,
  };
}

/**
 * Projects an assignment's variable dedication profile onto its scheduled UTC active segments.
 *
 * Invariant: Profile progress advances STRICTLY along effective active minutes (`seg.end - seg.start`).
 * Explicit TaskCut pauses and non-working calendar gaps NEVER consume productive contour progress.
 * Zero-weight bands are preserved as 0% demand intervals (or omitted when `omitZero` is true).
 */
export function expandAssignmentDemandSegments(
  segments: readonly Interval[],
  amountPct: number,
  contour: ResourceContour | undefined,
  options: { omitZero?: boolean } = {},
): WeightedInterval[] {
  if (!segments.length || amountPct <= 0) return [];
  const validSegs = segments.filter((s) => s.end > s.start);
  if (!validSegs.length) return [];

  if (!contour || isFlatContour(contour)) {
    return validSegs.map((s) => ({ start: s.start, end: s.end, amountPct, bandIndex: 0 }));
  }

  const totalEffective = validSegs.reduce((s, seg) => s + (seg.end - seg.start), 0);
  const bands = resolveContourBands(totalEffective, contour);
  if (!bands.length) return [];

  const result: WeightedInterval[] = [];
  let bandIdx = 0;
  let activeOffset = 0;

  for (const seg of validSegs) {
    let segCursor = seg.start;
    while (segCursor < seg.end && bandIdx < bands.length) {
      const band = bands[bandIdx]!;
      const segRemaining = seg.end - segCursor;
      const bandRemaining = band.offsetEnd - activeOffset;
      const take = Math.min(segRemaining, bandRemaining);
      if (take > 0) {
        const effAmt = amountPct * band.weight;
        if (!options.omitZero || effAmt > CONTOUR_EPSILON) {
          const prev = result.at(-1);
          if (
            prev &&
            prev.end === segCursor &&
            Math.abs(prev.amountPct - effAmt) < CONTOUR_EPSILON &&
            prev.bandIndex === band.index
          ) {
            prev.end = segCursor + take;
          } else {
            result.push({
              start: segCursor,
              end: segCursor + take,
              amountPct: effAmt,
              bandIndex: band.index,
            });
          }
        }
        segCursor += take;
        activeOffset += take;
      }
      if (activeOffset >= band.offsetEnd) bandIdx++;
    }
  }
  return result;
}

/**
 * Computes effective task work in unit-minutes across all renewable assignments,
 * accurately respecting each assignment's contour multiplier (mean = 1.0 when normalized).
 */
export function computeContouredTaskWork(
  task: Pick<MinuteTask, 'duration' | 'assignments'>,
  effectiveDuration: number,
  resources: ReadonlyMap<string, Pick<MinuteResource, 'kind'>>,
): number {
  let total = 0;
  for (const a of task.assignments) {
    const res = resources.get(a.resourceId);
    if (!res || res.kind === 'material') continue;
    const mult = contourWorkMultiplier(effectiveDuration, a.contour);
    total += (effectiveDuration * a.amount * mult) / 100;
  }
  return total;
}

/**
 * Checks whether a renewable assignment's instantaneous peak exceeds a target capacity
 * even when its average dedication looks safe.
 */
export function contourHidesOverload(
  assignment: Pick<MinuteAssignment, 'amount' | 'contour'>,
  effectiveDuration: number,
  capacityPct: number,
): boolean {
  const stats = summarizeContour(assignment.amount, effectiveDuration, assignment.contour);
  return stats.meanAmountPct <= capacityPct + CONTOUR_EPSILON && stats.peakAmountPct > capacityPct + CONTOUR_EPSILON;
}
