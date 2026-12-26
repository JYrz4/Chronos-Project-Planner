import type { ClassicalPathRule, PertEstimate, PertNetwork, PertSummary } from './types.js';

export interface TaskPertMetrics {
  expectedDays: number;
  variance: number;
  stdDev: number;
  /** Integer duration used by the calendar (Gantt) model: round(Te), at least 1. */
  effectiveDurationDays: number;
}

/** True when 0 < O <= M <= P <= 1825: the only estimates Chronos accepts. */
export function isValidPertEstimate(est: PertEstimate): boolean {
  const { optimisticDays: o, likelyDays: m, pessimisticDays: p } = est;
  return [o, m, p].every(Number.isFinite) && o > 0 && o <= m && m <= p && p <= 1825;
}

export function computeTaskPert(est: PertEstimate): TaskPertMetrics {
  const o = Number.isFinite(est.optimisticDays) && est.optimisticDays > 0 ? est.optimisticDays : 1;
  const m = Math.max(o, Number.isFinite(est.likelyDays) ? est.likelyDays : o);
  const p = Math.max(m, Number.isFinite(est.pessimisticDays) ? est.pessimisticDays : m);

  const expectedDays = (o + 4 * m + p) / 6;
  const stdDev = (p - o) / 6;
  const variance = stdDev ** 2;
  const effectiveDurationDays = Math.max(1, Math.round(expectedDays));

  return {
    expectedDays,
    variance,
    stdDev,
    effectiveDurationDays,
  };
}

export interface PertNetworkInput {
  deterministicDays: number;
  order: string[];
  meanDurations: Map<string, number>;
  estimates: Map<string, PertEstimate>;
  network: PertNetwork | null;
  /** Critical paths of the decimal network when every link is FS; null otherwise. */
  fsPaths: { paths: string[][]; truncated: boolean } | null;
  durationOf: (durations: Map<string, number>) => number;
  hasCycles: boolean;
  seed?: number;
  skipSimulation?: boolean;
}

export function summarizePertNetwork(input: PertNetworkInput): PertSummary {
  const { estimates, hasCycles, order } = input;
  const meanInputDays = input.network?.durationDays ?? input.deterministicDays;
  const hasPertTasks = estimates.size > 0;
  const pathVariance = (path: string[]) => path.reduce((sum, id) => {
    const estimate = estimates.get(id);
    return sum + (estimate ? computeTaskPert(estimate).variance : 0);
  }, 0);

  let classicalPath: string[] | null = null;
  let classicalPathRule: ClassicalPathRule = 'none';
  if (hasCycles) classicalPathRule = 'cycle';
  else if (!input.fsPaths) classicalPathRule = 'non-fs';
  else if (input.fsPaths.truncated) classicalPathRule = 'too-many';
  else if (input.fsPaths.paths.length === 1) {
    classicalPath = input.fsPaths.paths[0]!;
    classicalPathRule = 'unique';
  } else if (input.fsPaths.paths.length > 1) {
    // Textbook convention for ties: the critical path with the largest variance (the most uncertain one).
    classicalPath = input.fsPaths.paths.reduce((best, path) => pathVariance(path) > pathVariance(best) + 1e-12 ? path : best);
    classicalPathRule = 'max-variance';
  }
  const criticalVariance = classicalPath ? pathVariance(classicalPath) : null;
  const criticalStdDev = criticalVariance === null ? null : Math.sqrt(criticalVariance);
  const range = (sigma: number): [number, number] | null => criticalStdDev === null
    ? null
    : [Math.max(0, meanInputDays - sigma * criticalStdDev), meanInputDays + sigma * criticalStdDev];

  const variable = [...estimates].filter(([, e]) => e.pessimisticDays > e.optimisticDays);
  let expectedNetworkDays: number | null = hasCycles || (input.skipSimulation && variable.length > 0) ? null : meanInputDays;
  let simulationSamples = 0;
  let samplingErrorDays: number | null = null;
  let simulatedStdDevDays: number | null = null;
  const simulatedDurations: number[] = [];
  if (!hasCycles && variable.length > 0 && !input.skipSimulation) {
    // Fixed seed keeps the estimate stable while editing. Sample means are not exact network expectations.
    let seed = (input.seed ?? 0x9e3779b9) >>> 0;
    const uniform = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return (seed + 0.5) / 4294967296;
    };
    // Marsaglia-Tsang; every shape used here is >= 1.
    const gamma = (shape: number) => {
      const d = shape - 1 / 3;
      const c = 1 / Math.sqrt(9 * d);
      for (;;) {
        const x = Math.sqrt(-2 * Math.log(uniform())) * Math.cos(2 * Math.PI * uniform());
        const v = (1 + c * x) ** 3;
        if (v <= 0) continue;
        const u = uniform();
        if (u < 1 - 0.0331 * x ** 4 || Math.log(u) < 0.5 * x ** 2 + d * (1 - v + Math.log(v))) return d * v;
      }
    };
    const sample = new Map(input.meanDurations);
    const distributions = variable.map(([id, e]) => {
      const span = e.pessimisticDays - e.optimisticDays;
      const alpha = 1 + 4 * (e.likelyDays - e.optimisticDays) / span;
      return { id, base: e.optimisticDays, span, alpha, beta: 6 - alpha };
    });
    simulationSamples = Math.max(64, Math.min(1024, Math.floor(45_000 / Math.max(1, order.length))));
    let mean = 0;
    let sumOfSquares = 0;
    for (let i = 1; i <= simulationSamples; i++) {
      for (const d of distributions) {
        const a = gamma(d.alpha);
        sample.set(d.id, d.base + d.span * a / (a + gamma(d.beta)));
      }
      const value = input.durationOf(sample);
      simulatedDurations.push(value);
      const change = value - mean;
      mean += change / i;
      sumOfSquares += change * (value - mean);
    }
    simulatedDurations.sort((a, b) => a - b);
    expectedNetworkDays = mean;
    simulatedStdDevDays = Math.sqrt(Math.max(0, sumOfSquares) / (simulationSamples - 1));
    samplingErrorDays = simulatedStdDevDays / Math.sqrt(simulationSamples);
  }

  return {
    hasPertTasks,
    deterministicDays: input.deterministicDays,
    criticalMeanDays: meanInputDays,
    classicalPath,
    classicalPathRule,
    criticalVariance,
    criticalStdDev,
    range68Days: range(1),
    range95Days: range(2),
    expectedNetworkDays,
    simulationSamples,
    samplingErrorDays,
    simulatedStdDevDays,
    simulatedDurations,
    network: input.network,
  };
}

/** Standard normal CDF (Abramowitz-Stegun 7.1.26 on erf, absolute error below 1.5e-7). */
export function normalCdf(z: number): number {
  if (!Number.isFinite(z)) return z > 0 ? 1 : 0;
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const poly = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  const erf = 1 - poly * Math.exp(-x * x);
  return z >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}

export interface CompletionProbability {
  targetDays: number;
  /** Classical approximation: one fixed critical path, independent activities, normal distribution. */
  normal: { probability: number; z: number | null; meanDays: number; stdDev: number } | null;
  normalUnavailable: string | null;
  /** Fraction of simulated network durations <= target (beta-PERT, independent activities). */
  simulated: { probability: number; standardError: number; samples: number } | null;
}

export function completionProbability(summary: PertSummary, targetDays: number): CompletionProbability {
  let normal: CompletionProbability['normal'] = null;
  let normalUnavailable: string | null = null;
  if (summary.criticalStdDev === null) {
    normalUnavailable = summary.classicalPathRule === 'non-fs'
      ? 'La aproximación clásica solo se define para redes con vínculos FS.'
      : summary.classicalPathRule === 'cycle'
        ? 'La red contiene ciclos.'
        : summary.classicalPathRule === 'too-many'
          ? 'Hay demasiados caminos críticos para elegir uno.'
          : 'No hay un camino crítico definido.';
  } else if (summary.criticalStdDev === 0) {
    // Deterministic path: the duration is exactly the mean.
    normal = { probability: targetDays >= summary.criticalMeanDays - 1e-9 ? 1 : 0, z: null,
      meanDays: summary.criticalMeanDays, stdDev: 0 };
  } else {
    const z = (targetDays - summary.criticalMeanDays) / summary.criticalStdDev;
    normal = { probability: normalCdf(z), z, meanDays: summary.criticalMeanDays, stdDev: summary.criticalStdDev };
  }
  let simulated: CompletionProbability['simulated'] = null;
  const samples = summary.simulatedDurations;
  if (samples.length) {
    let lo = 0;
    let hi = samples.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (samples[mid]! <= targetDays + 1e-9) lo = mid + 1;
      else hi = mid;
    }
    const probability = lo / samples.length;
    simulated = { probability, standardError: Math.sqrt(probability * (1 - probability) / samples.length), samples: samples.length };
  }
  return { targetDays, normal, normalUnavailable, simulated };
}
