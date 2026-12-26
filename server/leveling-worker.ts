// CHR-206-C C4: worker entry for asynchronous global leveling runs.
// Receives a plain (structured-cloneable) GlobalLevelingInput plus a SharedArrayBuffer
// cancel flag; emits progress messages and a single terminal 'done'/'error' message.
import { parentPort, workerData } from 'node:worker_threads';
import { levelGlobalSharedResources, type GlobalLevelingInput } from '../engine/pool-leveling.js';

interface LevelingWorkerPayload {
  input: Omit<GlobalLevelingInput, 'shouldCancel' | 'onProgress'>;
  cancelBuffer: SharedArrayBuffer;
}

const port = parentPort;
if (port) {
  try {
    const payload = workerData as LevelingWorkerPayload;
    const cancelFlag = new Int32Array(payload.cancelBuffer);
    port.postMessage({ type: 'progress', phase: 'starting', pct: 1, detail: null });
    const result = levelGlobalSharedResources({
      ...payload.input,
      shouldCancel: () => Atomics.load(cancelFlag, 0) !== 0,
      onProgress: (phase, pct, detail) => {
        port.postMessage({ type: 'progress', phase, pct, detail: detail ?? null });
      },
    });
    port.postMessage({ type: 'done', result });
  } catch (error) {
    port.postMessage({ type: 'error', message: error instanceof Error ? error.message : String(error) });
  }
}
