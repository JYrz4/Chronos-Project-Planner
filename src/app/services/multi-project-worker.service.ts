import { Injectable } from '@angular/core';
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
import type {
  MultiProjectProposalMeta,
  MultiProjectWorkerMessage,
  MultiProjectWorkerMode,
  MultiProjectWorkerRequest,
} from './multi-project.worker';

export interface MultiProjectProgress {
  phase: string;
  percent: number;
}

export interface RunMultiProjectParams {
  runId: string;
  projects: MultiProjectInputProject[];
  externalLinks: ExternalDependencyRecord[];
  budgetLimit?: number;
  strictLinks?: boolean;
  onProgress?: (progress: MultiProjectProgress) => void;
}

export interface RunMultiProjectProposalParams extends RunMultiProjectParams {
  proposalMeta: MultiProjectProposalMeta;
}

export const MULTI_PROJECT_CANCELLED = 'MULTI_PROJECT_CANCELLED';

type WorkerOutcome =
  | { type: 'schedule-result'; schedule: MultiProjectScheduleResult }
  | { type: 'proposal-result'; proposal: MultiProjectProposal };

@Injectable({ providedIn: 'root' })
export class MultiProjectWorkerService {
  private activeWorker: Worker | null = null;
  private activeRunId: string | null = null;
  private activeReject: ((err: Error) => void) | null = null;

  /** Terminates the active worker; any in-flight promise rejects with MULTI_PROJECT_CANCELLED. */
  cancel(): void {
    if (this.activeWorker) {
      this.activeWorker.terminate();
      this.activeWorker = null;
    }
    this.activeRunId = null;
    const reject = this.activeReject;
    this.activeReject = null;
    if (reject) reject(new Error(MULTI_PROJECT_CANCELLED));
  }

  runSchedule(params: RunMultiProjectParams): Promise<MultiProjectScheduleResult> {
    return this.run('schedule', params).then((outcome) => {
      if (outcome.type !== 'schedule-result') throw new Error('Respuesta inesperada del hilo multiproyecto.');
      return outcome.schedule;
    });
  }

  runProposal(params: RunMultiProjectProposalParams): Promise<MultiProjectProposal> {
    return this.run('proposal', params, params.proposalMeta).then((outcome) => {
      if (outcome.type !== 'proposal-result') throw new Error('Respuesta inesperada del hilo multiproyecto.');
      return outcome.proposal;
    });
  }

  private run(
    mode: MultiProjectWorkerMode,
    params: RunMultiProjectParams,
    proposalMeta?: MultiProjectProposalMeta,
  ): Promise<WorkerOutcome> {
    this.cancel();
    const options = { budgetLimit: params.budgetLimit, strictLinks: params.strictLinks };
    const onProgress = (phase: string, percent: number) => {
      params.onProgress?.({ phase, percent });
    };
    if (typeof Worker === 'undefined') {
      // Fallback for non-worker environments (never used in modern Chromium).
      try {
        if (mode === 'proposal' && proposalMeta) {
          const proposal = buildMultiProjectProposal(params.projects, params.externalLinks, proposalMeta, {
            ...options,
            onProgress,
          });
          return Promise.resolve({ type: 'proposal-result', proposal });
        }
        const schedule = scheduleMultiProject(params.projects, params.externalLinks, { ...options, onProgress });
        return Promise.resolve({ type: 'schedule-result', schedule });
      } catch (err) {
        return Promise.reject(err instanceof Error ? err : new Error('No se pudo completar el cálculo multiproyecto.'));
      }
    }
    return new Promise<WorkerOutcome>((resolve, reject) => {
      const worker = new Worker(new URL('./multi-project.worker', import.meta.url), { type: 'module' });
      this.activeWorker = worker;
      this.activeRunId = params.runId;
      this.activeReject = reject;

      const cleanup = () => {
        if (this.activeWorker === worker) {
          this.activeWorker = null;
          this.activeRunId = null;
          this.activeReject = null;
        }
        worker.terminate();
      };

      worker.onmessage = ({ data }: MessageEvent<MultiProjectWorkerMessage>) => {
        // Results from a superseded run are discarded instead of overwriting newer state.
        if (data.runId !== this.activeRunId) return;
        if (data.type === 'progress') {
          params.onProgress?.({ phase: data.phase, percent: data.percent });
        } else if (data.type === 'schedule-result') {
          cleanup();
          resolve({ type: 'schedule-result', schedule: data.schedule });
        } else if (data.type === 'proposal-result') {
          cleanup();
          resolve({ type: 'proposal-result', proposal: data.proposal });
        } else if (data.type === 'error') {
          cleanup();
          reject(new Error(data.error));
        }
      };
      worker.onerror = (ev) => {
        cleanup();
        reject(new Error(ev.message || 'Error en el hilo secundario multiproyecto.'));
      };
      const request: MultiProjectWorkerRequest = {
        runId: params.runId,
        mode,
        projects: params.projects,
        externalLinks: params.externalLinks,
        options,
        proposalMeta,
      };
      worker.postMessage(request);
    });
  }
}
