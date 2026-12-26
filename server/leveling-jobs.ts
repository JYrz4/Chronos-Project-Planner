// CHR-206-C C4: background global leveling jobs.
// - Runs the pure leveler in a worker_threads worker (never blocks the HTTP loop).
// - Cooperative cancellation through a SharedArrayBuffer / Atomics flag read by the engine.
// - Real progress messages forwarded from the engine's onProgress hook.
// - Deterministic run identity (glv-<uuid>) shared by the job id and the engine runId.
// - Stale discard: a finished result computed on old revisions is never handed out.
import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import type { GlobalLevelingInput, GlobalLevelingResult } from '../engine/pool-leveling.js';

export interface LevelingRevisionSnapshot {
  structureRevision: number;
  externalLinksRevision: number;
  poolsRevision: number;
  resourceLinksRevision: number;
}

export type LevelingJobStatus = 'running' | 'completed' | 'failed' | 'cancelled';

export interface LevelingJobRecord {
  id: string;
  runId: string;
  status: LevelingJobStatus;
  phase: string;
  pct: number;
  detail: Record<string, unknown> | null;
  createdAt: string;
  startedAt: string;
  finishedAt: string | null;
  revisions: LevelingRevisionSnapshot;
  /** Null when the job is still running, failed, cancelled or the result was discarded as stale. */
  result: GlobalLevelingResult | null;
  error: string | null;
  cancelRequested: boolean;
  /** True when the stored revisions no longer match the current store at read time. */
  stale: boolean;
  staleReason: string | null;
}

interface InternalJob {
  record: LevelingJobRecord;
  worker: Worker;
  cancelFlag: Int32Array;
  done: Promise<void>;
}

export function sameRevisionSnapshot(a: LevelingRevisionSnapshot, b: LevelingRevisionSnapshot): boolean {
  return a.structureRevision === b.structureRevision
    && a.externalLinksRevision === b.externalLinksRevision
    && a.poolsRevision === b.poolsRevision
    && a.resourceLinksRevision === b.resourceLinksRevision;
}

function describeRevisionDiff(expected: LevelingRevisionSnapshot, current: LevelingRevisionSnapshot): string {
  const diffs: string[] = [];
  if (expected.structureRevision !== current.structureRevision) diffs.push(`estructura ${expected.structureRevision}→${current.structureRevision}`);
  if (expected.externalLinksRevision !== current.externalLinksRevision) diffs.push(`dependencias ${expected.externalLinksRevision}→${current.externalLinksRevision}`);
  if (expected.poolsRevision !== current.poolsRevision) diffs.push(`pools ${expected.poolsRevision}→${current.poolsRevision}`);
  if (expected.resourceLinksRevision !== current.resourceLinksRevision) diffs.push(`enlaces ${expected.resourceLinksRevision}→${current.resourceLinksRevision}`);
  return diffs.join(', ');
}

export class LevelingJobManager {
  private readonly jobs = new Map<string, InternalJob>();

  /** Starts a background leveling run. `input` must be structured-cloneable (no callbacks). */
  start(input: GlobalLevelingInput, revisions: LevelingRevisionSnapshot): LevelingJobRecord {
    const id = `glv-${randomUUID()}`;
    const now = new Date().toISOString();
    const cancelBuffer = new SharedArrayBuffer(4);
    const cancelFlag = new Int32Array(cancelBuffer);
    const record: LevelingJobRecord = {
      id,
      runId: id,
      status: 'running',
      phase: 'queued',
      pct: 0,
      detail: null,
      createdAt: now,
      startedAt: now,
      finishedAt: null,
      revisions: { ...revisions },
      result: null,
      error: null,
      cancelRequested: false,
      stale: false,
      staleReason: null,
    };
    const payloadInput: Record<string, unknown> = { ...input, runId: id };
    delete payloadInput.shouldCancel;
    delete payloadInput.onProgress;
    const worker = new Worker(new URL('./leveling-worker.js', import.meta.url), {
      workerData: { input: payloadInput, cancelBuffer },
      // Never inherit runner/test/eval process execArgv flags into a file worker thread.
      execArgv: [],
    });
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => { resolveDone = resolve; });
    const internal: InternalJob = { record, worker, cancelFlag, done };
    this.jobs.set(id, internal);

    worker.on('message', (message: unknown) => {
      const msg = message as {
        type?: string; phase?: string; pct?: number; detail?: Record<string, unknown> | null;
        result?: GlobalLevelingResult; message?: string;
      } | null;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'progress' && record.status === 'running') {
        record.phase = typeof msg.phase === 'string' ? msg.phase : record.phase;
        if (typeof msg.pct === 'number' && Number.isFinite(msg.pct)) record.pct = Math.max(0, Math.min(100, Math.round(msg.pct)));
        record.detail = msg.detail && typeof msg.detail === 'object' ? msg.detail : null;
      } else if (msg.type === 'done' && msg.result && record.status === 'running') {
        record.result = msg.result;
        record.status = msg.result.status === 'cancelled' ? 'cancelled' : 'completed';
        record.phase = record.status === 'cancelled' ? 'cancelled' : 'done';
        record.pct = 100;
        record.finishedAt = new Date().toISOString();
        record.detail = null;
      } else if (msg.type === 'error' && record.status === 'running') {
        record.status = 'failed';
        record.error = typeof msg.message === 'string' ? msg.message : 'Fallo desconocido del trabajador de nivelación.';
        record.phase = 'error';
        record.finishedAt = new Date().toISOString();
      }
    });
    worker.on('error', (error) => {
      if (record.status === 'running') {
        record.status = 'failed';
        record.error = error instanceof Error ? error.message : String(error);
        record.phase = 'error';
        record.finishedAt = new Date().toISOString();
      }
      resolveDone();
    });
    worker.on('exit', () => {
      if (record.status === 'running') {
        record.status = record.cancelRequested ? 'cancelled' : 'failed';
        record.error = record.cancelRequested ? null : 'El trabajador de nivelación finalizó sin entregar resultado.';
        record.phase = 'exit';
        record.finishedAt = new Date().toISOString();
      }
      resolveDone();
    });
    return this.view(internal, revisions);
  }

  private view(internal: InternalJob, currentRevisions?: LevelingRevisionSnapshot): LevelingJobRecord {
    const r = internal.record;
    const copy: LevelingJobRecord = {
      ...r,
      revisions: { ...r.revisions },
      detail: r.detail ? { ...r.detail } : null,
      result: r.result,
    };
    if (currentRevisions && (r.status === 'completed' || r.status === 'failed' || r.status === 'cancelled')
      && !sameRevisionSnapshot(r.revisions, currentRevisions)) {
      copy.stale = true;
      copy.staleReason = `El estado cambió mientras se calculaba la nivelación (${describeRevisionDiff(r.revisions, currentRevisions)}). La propuesta se descarta; vuelva a ejecutarla.`;
      copy.result = null;
    }
    return copy;
  }

  get(id: string, currentRevisions?: LevelingRevisionSnapshot): LevelingJobRecord | null {
    const internal = this.jobs.get(id);
    return internal ? this.view(internal, currentRevisions) : null;
  }

  list(currentRevisions?: LevelingRevisionSnapshot): LevelingJobRecord[] {
    return [...this.jobs.values()]
      .map((internal) => this.view(internal, currentRevisions))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  }

  /** Requests cooperative cancellation. Terminates as a fallback only if the worker does not react within the grace period. */
  cancel(id: string, currentRevisions?: LevelingRevisionSnapshot): LevelingJobRecord | null {
    const internal = this.jobs.get(id);
    if (!internal) return null;
    if (internal.record.status === 'running') {
      internal.record.cancelRequested = true;
      internal.record.phase = 'cancelling';
      Atomics.store(internal.cancelFlag, 0, 1);
      const timer = setTimeout(() => {
        if (internal.record.status === 'running') {
          internal.record.status = 'cancelled';
          internal.record.finishedAt = new Date().toISOString();
          internal.record.phase = 'cancelled';
          internal.record.error = null;
          internal.worker.terminate().catch(() => undefined);
        }
      }, 5000);
      timer.unref?.();
    }
    return this.view(internal, currentRevisions);
  }

  /** Resolves when the job reaches a terminal state (raw record, without the stale check). */
  async wait(id: string): Promise<LevelingJobRecord | null> {
    const internal = this.jobs.get(id);
    if (!internal) return null;
    await internal.done;
    // Give the worker's terminal message a tick to be processed before reading the record.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    return this.view(internal);
  }

  async waitFor(id: string, currentRevisions?: LevelingRevisionSnapshot): Promise<LevelingJobRecord | null> {
    await this.wait(id);
    return this.get(id, currentRevisions);
  }

  /** Terminates every worker (server shutdown / tests). */
  async dispose(): Promise<void> {
    const pending: Array<Promise<unknown>> = [];
    for (const internal of this.jobs.values()) {
      if (internal.record.status === 'running') {
        Atomics.store(internal.cancelFlag, 0, 1);
        internal.record.status = 'cancelled';
        internal.record.finishedAt = new Date().toISOString();
      }
      pending.push(internal.worker.terminate().catch(() => undefined));
    }
    await Promise.allSettled(pending);
    this.jobs.clear();
  }
}
