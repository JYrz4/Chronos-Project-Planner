import { extractDocument } from '../../../engine/document-import.js';

addEventListener('message', ({ data }: MessageEvent<{ buffer: ArrayBuffer; name: string }>) => {
  try { postMessage({ result: extractDocument(new Uint8Array(data.buffer), data.name) }); }
  catch (error) { postMessage({ error: error instanceof Error ? error.message : 'No se pudo leer el documento.' }); }
});
