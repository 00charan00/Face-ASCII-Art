// Offline video export. Frame i shows the animation at exactly i / fps seconds.
// Nothing here depends on how fast frames are rendered. Runs in a worker when
// possible and on the page otherwise.
import { LIBS } from './config.js';
import { Renderer } from './renderer.js';

export class Cancelled extends Error {}

async function openOutput(target) {
  if (target.kind === 'file') {
    const stream = await target.handle.createWritable();
    return {
      write: (data, position) => stream.write({ type: 'write', data, position }),
      close: () => stream.close(),
      abort: () => stream.abort().catch(() => {}),
    };
  }
  if (target.kind === 'private') { // browser-managed disk space, handed over as a download at the end
    const root = await navigator.storage.getDirectory();
    const handle = await root.getFileHandle(target.name, { create: true });
    const remove = () => root.removeEntry(target.name).catch(() => {});
    if (handle.createSyncAccessHandle && typeof document === 'undefined') {
      const access = await handle.createSyncAccessHandle();
      access.truncate(0);
      return {
        write(data, position) {
          if (access.write(data, { at: position }) !== data.byteLength) throw new Error('The browser ran out of storage space.');
        },
        close() { access.flush(); access.close(); },
        async abort() { access.close(); await remove(); },
      };
    }
    const stream = await handle.createWritable();
    return {
      write: (data, position) => stream.write({ type: 'write', data, position }),
      close: () => stream.close(),
      async abort() { await stream.abort().catch(() => {}); await remove(); },
    };
  }
  // Memory: keep separate pieces so no single huge allocation is needed.
  const parts = [];
  return {
    write(data, position) { parts.push({ data: data.slice(), position }); },
    close() {
      const size = parts.reduce((m, p) => Math.max(m, p.position + p.data.byteLength), 0);
      const sorted = parts.every((p, i) => !i || p.position === parts[i - 1].position + parts[i - 1].data.byteLength);
      if (sorted) return new Blob(parts.map((p) => p.data), { type: 'video/mp4' });
      const all = new Uint8Array(size);
      for (const p of parts) all.set(p.data, p.position);
      return new Blob([all], { type: 'video/mp4' });
    },
    abort() { parts.length = 0; },
  };
}

function track(output) { // counts bytes for the progress display
  const wrapped = { ...output, bytes: 0 };
  wrapped.write = async (data, position) => {
    await output.write(data, position);
    wrapped.bytes = Math.max(wrapped.bytes, position + data.byteLength);
  };
  return wrapped;
}

async function webcodecsSink(job, canvas, output, total) {
  const { Output, Mp4OutputFormat, StreamTarget, EncodedVideoPacketSource, EncodedPacket } = await import(LIBS.muxer);
  const { config, fps, muxCodec } = job;
  const mux = new Output({
    format: new Mp4OutputFormat({ fastStart: false }),
    target: new StreamTarget(new WritableStream({ write: ({ data, position }) => output.write(data, position) }), { chunked: true, chunkSize: 4 << 20 }),
  });
  const source = new EncodedVideoPacketSource(muxCodec);
  mux.addVideoTrack(source, { frameRate: fps });
  await mux.start();

  let failure, received = 0, wake = () => {};
  const seen = new Uint8Array(total);
  let writing = Promise.resolve(), pending = 0;
  const fail = (error) => { failure ??= error; wake(); };
  const encoder = new VideoEncoder({
    error: fail,
    output(chunk, meta) {
      const index = Math.round((chunk.timestamp * fps) / 1e6);
      if (seen[index]) fail(new Error(`The encoder returned frame ${index} twice.`));
      seen[index] = 1;
      received++;
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      const packet = new EncodedPacket(data, chunk.type, index / fps, 1 / fps);
      pending++;
      writing = writing.then(() => failure || source.add(packet, meta)).catch(fail).then(() => { pending--; wake(); });
      wake();
    },
  });
  encoder.configure(config);
  // Woken by encoder output and finished writes; the timer only guards against a missed event.
  const change = () => new Promise((resolve) => { const id = setTimeout(resolve, 250); wake = () => { clearTimeout(id); resolve(); }; });
  const queueLimit = config.width * config.height > 9e6 ? 2 : 6;

  return {
    async add(i) {
      if (failure) throw failure;
      const frame = new VideoFrame(canvas, { timestamp: Math.round((i * 1e6) / fps), duration: Math.round(1e6 / fps) });
      encoder.encode(frame, { keyFrame: i % (fps * 2) === 0 });
      frame.close();
      while (!failure && (encoder.encodeQueueSize > queueLimit || pending > 60)) await change();
      if (failure) throw failure;
    },
    async finish() {
      await encoder.flush();
      await writing;
      if (failure) throw failure;
      if (received !== total) throw new Error(`The encoder returned ${received} of ${total} frames.`);
      encoder.close();
      await mux.finalize();
    },
    abort() { try { encoder.close(); } catch { /* already closed */ } },
  };
}

// Software H.264 for browsers without WebCodecs. Slower, but the same exact frames.
async function wasmSink(job, canvas, output) {
  const { createH264MP4WorkerEncoder } = await import(LIBS.wasmEncoder);
  let position = 0, failure, writing = Promise.resolve();
  const encoder = await createH264MP4WorkerEncoder({
    width: job.width, height: job.height, frameRate: job.fps, kbps: Math.round(job.config.bitrate / 1000), speed: 4,
    onData(data) {
      const at = position, copy = data.slice();
      position += copy.byteLength;
      writing = writing.then(() => output.write(copy, at)).catch((error) => { failure ??= error; });
    },
  });
  return {
    async add() { await encoder.addFrame(canvas); await writing; if (failure) throw failure; },
    async finish() { await encoder.finalize(); await writing; encoder.delete(); if (failure) throw failure; },
    abort() { encoder.delete(); },
  };
}

export async function runExport(job, canvas, onProgress, isCancelled) {
  const total = Math.round(job.duration * job.fps);
  let output, sink, renderer;
  try {
    renderer = new Renderer(canvas, job.atlas);
    if (!renderer.resize(job.width, job.height)) throw new Error('This device can’t render at that resolution.');
    renderer.setParticles(job.particles);
    output = track(await openOutput(job.target));
    sink = job.engine === 'wasm' ? await wasmSink(job, canvas, output) : await webcodecsSink(job, canvas, output, total);
    const started = performance.now();
    let reported = 0;
    for (let i = 0; i < total; i++) {
      if (isCancelled()) throw new Cancelled();
      renderer.draw(i / job.fps, job.options);
      if (renderer.gl.isContextLost()) throw new Error('The graphics card reset during the export. Try a lower resolution.');
      await sink.add(i);
      const now = performance.now();
      if (now - reported > 250) {
        reported = now;
        onProgress({ frame: i + 1, total, seconds: (now - started) / 1000, bytes: output.bytes });
        await new Promise((resolve) => setTimeout(resolve)); // lets a cancel message in
      }
    }
    if (isCancelled()) throw new Cancelled();
    onProgress({ frame: total, total, seconds: (performance.now() - started) / 1000, bytes: output.bytes, finishing: true });
    await sink.finish();
    const blob = await output.close();
    return { blob: blob instanceof Blob ? blob : null, bytes: output.bytes, frames: total, seconds: (performance.now() - started) / 1000 };
  } catch (error) {
    sink?.abort();
    await output?.abort();
    throw error;
  } finally {
    renderer?.dispose();
  }
}

// Encodes three real frames, because some encoders accept a configuration and then fail.
export async function probe(config) {
  const canvas = new OffscreenCanvas(config.width, config.height);
  const gl = canvas.getContext('webgl2', { alpha: false, antialias: false });
  if (!gl || gl.drawingBufferWidth !== config.width || gl.drawingBufferHeight !== config.height) return false;
  let count = 0, encoder;
  try {
    await new Promise((resolve, reject) => {
      setTimeout(() => reject(new Error('timeout')), 15000);
      encoder = new VideoEncoder({ output: () => count++, error: reject });
      encoder.configure(config);
      for (let i = 0; i < 3; i++) {
        gl.clearColor(i / 3, 0.2, 0.1, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        const frame = new VideoFrame(canvas, { timestamp: Math.round((i * 1e6) / config.framerate), duration: Math.round(1e6 / config.framerate) });
        encoder.encode(frame, { keyFrame: i === 0 });
        frame.close();
      }
      encoder.flush().then(resolve, reject);
    });
    return count === 3;
  } catch {
    return false;
  } finally {
    try { encoder?.close(); } catch { /* closed by the error */ }
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
}
