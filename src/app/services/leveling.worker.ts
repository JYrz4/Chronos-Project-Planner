import { compareLevelingAlternatives, generateLevelingProposal, type LevelingAlternativesComparison, type LevelingProgress, type LevelingProposal } from '../../../engine/professional-leveling.js';
import type { LevelingPolicy } from '../../../engine/professional-capacity.js';
import type { Management } from '../../../engine/management-types.js';
import type { ProfessionalPlan } from '../../../engine/professional-types.js';

export interface LevelingWorkerRequest {
  runId: string;
  mode?: 'level' | 'compare';
  sourceRevision: number;
  sourceLineage?: string;
  plan: ProfessionalPlan;
  management?: Management;
  policy: Partial<LevelingPolicy>;
}

export type LevelingWorkerMessage =
  | { type: 'progress'; runId: string; progress: LevelingProgress }
  | { type: 'result'; runId: string; sourceRevision: number; sourceLineage?: string; proposal: LevelingProposal }
  | { type: 'compare-result'; runId: string; sourceRevision: number; sourceLineage?: string; comparison: LevelingAlternativesComparison }
  | { type: 'error'; runId: string; error: string };

addEventListener('message', ({ data }: MessageEvent<LevelingWorkerRequest>) => {
  try {
    if (data.mode === 'compare') {
      const comparison = compareLevelingAlternatives(data.plan, data.policy, {
        sourceRevision: data.sourceRevision,
        management: data.management,
      });
      postMessage({
        type: 'compare-result',
        runId: data.runId,
        sourceRevision: data.sourceRevision,
        sourceLineage: data.sourceLineage,
        comparison,
      } satisfies LevelingWorkerMessage);
      return;
    }
    const proposal = generateLevelingProposal(data.plan, data.policy, {
      runId: data.runId,
      sourceRevision: data.sourceRevision,
      management: data.management,
      onProgress: (progress) => {
        postMessage({ type: 'progress', runId: data.runId, progress } satisfies LevelingWorkerMessage);
      },
    });
    postMessage({
      type: 'result',
      runId: data.runId,
      sourceRevision: data.sourceRevision,
      sourceLineage: data.sourceLineage,
      proposal,
    } satisfies LevelingWorkerMessage);
  } catch (err) {
    postMessage({
      type: 'error',
      runId: data.runId,
      error: err instanceof Error ? err.message : 'No se pudo completar la nivelación.',
    } satisfies LevelingWorkerMessage);
  }
});
