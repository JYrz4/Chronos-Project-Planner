// CHR-206-B: Web Worker for multi-project scheduling and non-mutating joint proposals.
// Runs the unified cross-project graph off the UI thread so large portfolios never block
// interaction; progressive phase updates are posted back to the main thread.
import {
  buildMultiProjectProposal,
  scheduleMultiProject,
  type MultiProjectInputProject,
} from '../../../engine/portfolio-scheduler.js';
import type {
  ExternalDependencyRecord,
  MultiProjectProposal,
  MultiProjectScheduleResult,
} from '../../../engine/portfolio-types.js';

export type MultiProjectWorkerMode = 'schedule' | 'proposal';

export interface MultiProjectWorkerOptions {
  budgetLimit?: number;
  strictLinks?: boolean;
}

export interface MultiProjectProposalMeta {
  proposalId: string;
  structureRevision: number;
  externalLinksRevision: number;
}

export interface MultiProjectWorkerRequest {
  runId: string;
  mode: MultiProjectWorkerMode;
  projects: MultiProjectInputProject[];
  externalLinks: ExternalDependencyRecord[];
  options: MultiProjectWorkerOptions;
  proposalMeta?: MultiProjectProposalMeta;
}

export type MultiProjectWorkerMessage =
  | { type: 'progress'; runId: string; phase: string; percent: number }
  | { type: 'schedule-result'; runId: string; schedule: MultiProjectScheduleResult }
  | { type: 'proposal-result'; runId: string; proposal: MultiProjectProposal }
  | { type: 'error'; runId: string; error: string };

addEventListener('message', ({ data }: MessageEvent<MultiProjectWorkerRequest>) => {
  try {
    let lastPhase = '';
    let lastPercent = -1;
    const onProgress = (phase: string, percent: number) => {
      if (phase === lastPhase && percent === lastPercent) return;
      lastPhase = phase;
      lastPercent = percent;
      postMessage({ type: 'progress', runId: data.runId, phase, percent } satisfies MultiProjectWorkerMessage);
    };
    const options = {
      budgetLimit: data.options?.budgetLimit,
      strictLinks: data.options?.strictLinks,
      onProgress,
    };
    if (data.mode === 'proposal') {
      if (!data.proposalMeta) throw new Error('Falta la información de revisión para generar la propuesta multiproyecto.');
      const proposal = buildMultiProjectProposal(data.projects, data.externalLinks, data.proposalMeta, options);
      postMessage({ type: 'proposal-result', runId: data.runId, proposal } satisfies MultiProjectWorkerMessage);
      return;
    }
    const schedule = scheduleMultiProject(data.projects, data.externalLinks, options);
    postMessage({ type: 'schedule-result', runId: data.runId, schedule } satisfies MultiProjectWorkerMessage);
  } catch (err) {
    postMessage({
      type: 'error',
      runId: data.runId,
      error: err instanceof Error ? err.message : 'No se pudo completar el cálculo multiproyecto.',
    } satisfies MultiProjectWorkerMessage);
  }
});
