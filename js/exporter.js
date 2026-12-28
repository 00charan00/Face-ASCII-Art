// Page side of the export: picks where the file goes and where the work runs.
import { runExport, probe as probeHere, Cancelled } from './export-core.js';

export { Cancelled };
const PREFIX = 'ascii-portrait-';

const workerUrl = new URL('./export-worker.js', import.meta.url);
let workerOk;
// A worker needs WebGL 2 on OffscreenCanvas (missing in Safari before 17).
function canUseWorker() {
  workerOk ??= (() => {
    try { return !!new OffscreenCanvas(1, 1).getContext('webgl2'); } catch { return false; }
  })();
  return workerOk;
}

function startWorker() {
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerUrl, { type: 'module' });
    worker.onerror = (event) => { worker.terminate(); reject(new Error(event.message || 'The export worker couldn’t start.')); };
    worker.onmessage = () => resolve(worker);
  });
}

const probes = new Map();
export function probe(config) {
  const key = JSON.stringify(config);
  if (!probes.has(key)) {
    probes.set(key, (async () => {
      if (!canUseWorker()) return typeof OffscreenCanvas === 'function' ? probeHere(config) : true;
      const worker = await startWorker();
      return new Promise((resolve) => {
        worker.onmessage = ({ data }) => { worker.terminate(); resolve(data.ok); };
        worker.onerror = () => { worker.terminate(); resolve(false); };
        worker.postMessage({ type: 'probe', config });
      });
    })().catch(() => false));
  }
  return probes.get(key);
}

export async function cleanUp() { // leftovers from earlier exports
  try {
    const root = await navigator.storage.getDirectory();
    for await (const name of root.keys()) if (name.startsWith(PREFIX)) await root.removeEntry(name).catch(() => {});
  } catch { /* no private storage here */ }
}

// Must be called directly from the click, or the browser refuses the save dialog.
export async function chooseTarget(fileName, expectedBytes) {
  if (window.showSaveFilePicker) {
    try {
      const handle = await showSaveFilePicker({ suggestedName: fileName, types: [{ description: 'MP4 video', accept: { 'video/mp4': ['.mp4'] } }] });
      return { kind: 'file', handle };
    } catch (error) {
      if (error.name === 'AbortError') return null;
    }
  }
  await cleanUp();
  try {
    await navigator.storage.getDirectory();
    const { quota = 0, usage = 0 } = await navigator.storage.estimate();
    if (quota - usage > expectedBytes * 1.5) return { kind: 'private', name: `${PREFIX}${Date.now()}.mp4` };
  } catch { /* private browsing */ }
  return { kind: 'memory' };
}

export function download(blob, fileName) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = fileName;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 600000);
}

export function startExport(job, fileName, onProgress) {
  let cancelled = false, worker;
  const run = async () => {
    let result;
    if (canUseWorker()) {
      worker = await startWorker();
      result = await new Promise((resolve, reject) => {
        worker.onmessage = ({ data }) => {
          if (data.type === 'progress') onProgress(data.progress);
          else if (data.type === 'done') resolve(data.result);
          else reject(data.type === 'cancelled' ? new Cancelled() : new Error(data.message));
        };
        worker.onerror = (event) => reject(new Error(event.message || 'The export stopped unexpectedly.'));
        worker.postMessage({ type: 'start', job });
        if (cancelled) worker.postMessage({ type: 'cancel' });
      }).finally(() => worker.terminate());
    } else {
      result = await runExport(job, document.createElement('canvas'), onProgress, () => cancelled);
    }
    if (job.target.kind === 'private') {
      const root = await navigator.storage.getDirectory();
      result.blob = await (await root.getFileHandle(job.target.name)).getFile();
    }
    return result; // blob is missing when the video went straight to the chosen file
  };
  const done = run().catch(async (error) => {
    // The save dialog creates an empty file; don't leave it behind. If the person
    // chose an existing file it still has its old content, so it must stay.
    if (job.target.kind === 'file') {
      const { handle } = job.target;
      const size = await handle.getFile().then((f) => f.size, () => -1);
      if (size === 0) await handle.remove?.().catch(() => {});
    }
    throw error;
  });
  return { done, cancel() { cancelled = true; worker?.postMessage({ type: 'cancel' }); } };
}
