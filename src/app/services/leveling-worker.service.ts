import { Injectable } from '@angular/core';
import type { Management } from '../../../engine/management-types.js';
import type { LevelingPolicy } from '../../../engine/professional-capacity.js';
import { compareLevelingAlternatives, generateLevelingProposal, type LevelingAlternativesComparison, type LevelingProgress, type LevelingProposal } from '../../../engine/professional-leveling.js';
import type { ProfessionalPlan } from '../../../engine/professional-types.js';
import type { LevelingWorkerMessage, LevelingWorkerRequest } from './leveling.worker';

export interface RunLevelingParams {
  runId: string;
  sourceRevision: number;
  sourceLineage?: string;
  plan: ProfessionalPlan;
  management?: Management;
  policy: Partial<LevelingPolicy>;
  onProgress?: (progress: LevelingProgress) => void;
}

@Injectable({ providedIn: 'root' })
export class LevelingWorkerService {
  private activeWorker: Worker | null = null;
  private activeRunId: string | null = null;
  private activeReject: ((err: Error) => void) | null = null;

  cancel(): void {
    if (this.activeWorker) {
      this.activeWorker.terminate();
      this.activeWorker = null;
    }
    this.activeRunId = null;
    const rej = this.activeReject;
    this.activeReject = null;
    if (rej) rej(new Error('LEVELING_CANCELLED'));
  }

  compare(params: Omit<RunLevelingParams, 'onProgress'>): Promise<LevelingAlternativesComparison> {
    this.cancel();
    if (typeof Worker === 'undefined') {
      return Promise.resolve(
        compareLevelingAlternatives(params.plan, params.policy, {
          sourceRevision: params.sourceRevision,
          management: params.management,
        }),
      );
    }
    return new Promise<LevelingAlternativesComparison>((resolve, reject) => {
      const worker = new Worker(new URL('./leveling.worker', import.meta.url), { type: 'module' });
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

      worker.onmessage = ({ data }: MessageEvent<LevelingWorkerMessage>) => {
        if (data.runId !== this.activeRunId) return;
        if (data.type === 'compare-result') {
          cleanup();
          resolve(data.comparison);
        } else if (data.type === 'error') {
          cleanup();
          reject(new Error(data.error));
        }
      };
      worker.onerror = (ev) => {
        cleanup();
        reject(new Error(ev.message || 'Error en el hilo secundario de comparación.'));
      };
      const req: LevelingWorkerRequest = {
        runId: params.runId,
        mode: 'compare',
        sourceRevision: params.sourceRevision,
        sourceLineage: params.sourceLineage,
        plan: params.plan,
        management: params.management,
        policy: params.policy,
      };
      worker.postMessage(req);
    });
  }

  run(params: RunLevelingParams): Promise<LevelingProposal> {
    this.cancel();
    if (typeof Worker === 'undefined') {
      // Fallback for non-worker environments (never used in modern Chromium).
      return Promise.resolve(
        generateLevelingProposal(params.plan, params.policy, {
          runId: params.runId,
          sourceRevision: params.sourceRevision,
          management: params.management,
          onProgress: params.onProgress,
        }),
      );
    }
    return new Promise<LevelingProposal>((resolve, reject) => {
      const worker = new Worker(new URL('./leveling.worker', import.meta.url), { type: 'module' });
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

      worker.onmessage = ({ data }: MessageEvent<LevelingWorkerMessage>) => {
        if (data.runId !== this.activeRunId) return;
        if (data.type === 'progress') {
          params.onProgress?.(data.progress);
        } else if (data.type === 'result') {
          cleanup();
          resolve(data.proposal);
        } else if (data.type === 'error') {
          cleanup();
          reject(new Error(data.error));
        }
      };
      worker.onerror = (ev) => {
        cleanup();
        reject(new Error(ev.message || 'Error en el hilo secundario de nivelación.'));
      };
      const req: LevelingWorkerRequest = {
        runId: params.runId,
        sourceRevision: params.sourceRevision,
        sourceLineage: params.sourceLineage,
        plan: params.plan,
        management: params.management,
        policy: params.policy,
      };
      worker.postMessage(req);
    });
  }
}
