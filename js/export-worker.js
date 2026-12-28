import { runExport, probe, Cancelled } from './export-core.js';

let cancelled = false;
self.onmessage = async ({ data }) => {
  if (data.type === 'cancel') { cancelled = true; return; }
  if (data.type === 'probe') { self.postMessage({ type: 'probe', ok: await probe(data.config) }); return; }
  try {
    const canvas = new OffscreenCanvas(data.job.width, data.job.height);
    const result = await runExport(data.job, canvas, (progress) => self.postMessage({ type: 'progress', progress }), () => cancelled);
    self.postMessage({ type: 'done', result });
  } catch (error) {
    self.postMessage(error instanceof Cancelled ? { type: 'cancelled' } : { type: 'error', message: error?.message || String(error) });
  }
};
self.postMessage({ type: 'ready' });
