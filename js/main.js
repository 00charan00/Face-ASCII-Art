import { buildAtlas } from './atlas.js';
import { Renderer } from './renderer.js';
import { buildParticles, idleParticles } from './particles.js';
import { loadPhoto, UserError } from './input.js';
import { makePortrait, loadModels } from './portrait.js';
import { DURATION, FORMED } from './timeline.js';
import {
  RESOLUTIONS, FRAME_RATES, CODECS, dimensions, supportedConfigs, encoderConfig, hasWebCodecs, maxRenderSize,
} from './capabilities.js';
import { startExport, chooseTarget, download, probe, cleanUp, Cancelled } from './exporter.js';

const $ = (id) => document.getElementById(id);
const stage = $('stage'), sheet = $('sheet'), form = $('options');

const mobile = matchMedia('(pointer: coarse)').matches;
const weak = (navigator.deviceMemory ?? 8) <= 3 || (navigator.hardwareConcurrency ?? 8) <= 3;
const DENSITY_MIN = 12000, DENSITY_MAX = mobile ? 110000 : 200000;
const toDensity = (v) => Math.round((DENSITY_MIN * (DENSITY_MAX / DENSITY_MIN) ** (v / 100)) / 500) * 500;
const fromDensity = (n) => (100 * Math.log(n / DENSITY_MIN)) / Math.log(DENSITY_MAX / DENSITY_MIN);

let atlas, renderer, portrait, particles;
let density = weak ? 22000 : mobile ? 36000 : 80000;
let densityChosen = false;                 // never overrule a manual choice
let time = 0, playing = true, busy = false, exporting = null;
const look = { zoom: true, charSize: 1 };

/* ---------- messages ---------- */

let toastTimer;
function showError(message) {
  $('toast').textContent = message;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 8000);
}
function setStatus(text) {
  $('status').hidden = !text;
  $('status-text').textContent = text ?? '';
}

/* ---------- preview ---------- */

let pixelRatio = Math.min(devicePixelRatio || 1, mobile ? 2 : 2.5);
function fitStage() {
  renderer?.resize(Math.max(1, Math.round(stage.clientWidth * pixelRatio)), Math.max(1, Math.round(stage.clientHeight * pixelRatio)));
}

// Lowers preview cost when frames come late: pixels first, then characters.
const pace = { sum: 0, n: 0, rest: 0 };
function watchPace(delta) {
  if (delta > 250 || exporting || busy) { pace.sum = pace.n = 0; pace.rest = 30; return; }
  if (pace.rest-- > 0) return;
  pace.sum += delta;
  if (++pace.n < 75) return;
  const average = pace.sum / pace.n;
  pace.sum = pace.n = 0;
  if (average < 20.5) return;
  if (pixelRatio > 1) {
    pixelRatio = Math.max(1, pixelRatio * 0.8);
    fitStage();
  } else if (portrait && !densityChosen && density > 20000) {
    density = Math.max(20000, Math.round((density * 0.7) / 500) * 500);
    rebuild();
  }
  pace.rest = 30;
}

// On upright phones the panel sits over the face, so the art moves above it.
let covered = 0;
function coverage() {
  const panel = $('panel');
  const target = panel.hidden || innerWidth > 600 || innerWidth > innerHeight ? 0 : 1 - panel.offsetTop / innerHeight;
  covered += (target - covered) * 0.18;
  if (Math.abs(target - covered) < 0.002) covered = target;
  return covered;
}

let last = 0;
function tick(now) {
  requestAnimationFrame(tick);
  const delta = now - last;
  last = now;
  if (!renderer?.count) return;
  watchPace(delta);
  if (portrait && !busy) {
    if (playing && !exporting && !scrubbing) time = (time + Math.min(delta, 100) / 1000) % DURATION;
    renderer.draw(time, { ...look, covered: coverage() });
    showTime();
  } else {
    renderer.draw(now / 1000, { form: false });
  }
}

const fill = (input) => input.style.setProperty('--fill', `${(100 * (input.value - input.min)) / (input.max - input.min)}%`);
function showTime() {
  if (!scrubbing) $('seek').value = time;
  $('seek').setAttribute('aria-valuetext', `${Math.round(time)} of ${DURATION} seconds`);
  fill($('seek'));
}

function setPlaying(on) {
  playing = on;
  document.body.classList.toggle('paused', !on);
  $('pause').setAttribute('aria-label', on ? 'Pause' : 'Play');
  wake();
}

function rebuild() {
  particles = buildParticles(portrait, atlas, density);
  renderer.setParticles(particles);
  showSettings();
}

function showSettings() {
  $('size-out').textContent = `${Math.round(look.charSize * 100)}%`;
  $('density').value = fromDensity(density);
  $('density-out').textContent = (particles?.count ?? density).toLocaleString();
  fill($('size'));
  fill($('density'));
}

/* ---------- photo in ---------- */

async function usePhoto(file) {
  if (busy || exporting || !renderer) return;
  if (sheet.open) sheet.close();
  busy = true;
  $('toast').hidden = true;
  document.body.dataset.state = 'busy';
  $('bar').hidden = $('panel').hidden = true;
  $('adjust').setAttribute('aria-expanded', 'false');
  renderer.setParticles(idleParticles(atlas, weak ? 9000 : 18000));
  setStatus('Opening the photo');
  try {
    const photo = await loadPhoto(file, mobile ? 3072 : 4096, setStatus);
    portrait = await makePortrait(photo, weak ? 960 : mobile ? 1152 : 1440, setStatus);
    setStatus('Placing characters');
    await new Promise((resolve) => setTimeout(resolve));
    rebuild();
    const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
    time = calm ? FORMED + 0.4 : 0;
    setPlaying(!calm);
  } catch (error) {
    console.error(error);
    showError(error instanceof UserError ? error.message : 'Something went wrong with this photo. Try another one.');
    if (particles) renderer.setParticles(particles); // back to the previous portrait
  }
  setStatus(null);
  busy = false;
  document.body.dataset.state = portrait ? 'ready' : 'start';
  $('bar').hidden = !portrait;
  wake();
}

const choose = () => { $('file').value = ''; $('file').click(); };
$('choose').onclick = $('another').onclick = choose;
$('file').onchange = () => $('file').files[0] && usePhoto($('file').files[0]);

addEventListener('paste', (event) => {
  const file = [...(event.clipboardData?.files ?? [])][0];
  if (file) usePhoto(file);
  else if (document.body.dataset.state === 'start') showError('There’s no photo on the clipboard.');
});
const hasFiles = (event) => event.dataTransfer?.types.includes('Files');
let dragDepth = 0;
addEventListener('dragenter', (event) => { if (hasFiles(event)) { dragDepth++; document.body.classList.add('dropping'); } });
addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) document.body.classList.remove('dropping'); });
addEventListener('dragover', (event) => event.preventDefault());
addEventListener('drop', (event) => {
  event.preventDefault();
  dragDepth = 0;
  document.body.classList.remove('dropping');
  const file = event.dataTransfer?.files[0];
  if (file) usePhoto(file);
  else showError('Drop a photo file. Pictures dragged from another page may need to be saved first.');
});

/* ---------- controls ---------- */

let scrubbing = false;
$('seek').oninput = () => { scrubbing = true; time = Math.min(+$('seek').value, DURATION - 0.01); };
$('seek').onchange = () => { scrubbing = false; };
$('replay').onclick = () => { time = 0; setPlaying(true); };
$('pause').onclick = () => setPlaying(!playing);
$('adjust').onclick = () => {
  $('panel').hidden = !$('panel').hidden;
  $('adjust').setAttribute('aria-expanded', String(!$('panel').hidden));
};
$('size').oninput = () => { look.charSize = +$('size').value; showSettings(); };
$('density').oninput = () => { $('density-out').textContent = toDensity(+$('density').value).toLocaleString(); fill($('density')); };
$('density').onchange = () => { densityChosen = true; density = toDensity(+$('density').value); rebuild(); };
stage.onclick = () => { if (!$('panel').hidden) $('adjust').click(); };
$('zoom').onchange = () => { look.zoom = $('zoom').checked; };

addEventListener('keydown', (event) => {
  if (!portrait || busy || sheet.open || event.ctrlKey || event.metaKey || event.altKey) return;
  if (event.key === 'Escape' && !$('panel').hidden) { $('adjust').click(); $('adjust').focus(); }
  if (event.target.matches('button, input')) return;
  if (event.key === ' ') { event.preventDefault(); setPlaying(!playing); }
  if (event.key.toLowerCase() === 'r') $('replay').click();
});

let idleTimer;
function wake() {
  document.body.classList.remove('idle');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (portrait && !busy && playing && $('panel').hidden && !sheet.open) document.body.classList.add('idle');
  }, 3000);
}
for (const type of ['pointermove', 'pointerdown', 'keydown', 'focusin']) addEventListener(type, wake, { passive: true });

/* ---------- export options ---------- */

const pick = { kind: 'video', shape: 'portrait', resolution: mobile ? '1080p' : '1440p', fps: mobile ? 30 : 60, codec: 'h264', quality: 'high', moment: 'finished' };
const CHOICES = {
  kind: { video: 'Video (MP4)', image: 'Image (PNG)' },
  shape: { portrait: 'Portrait', landscape: 'Landscape', square: 'Square' },
  resolution: Object.fromEntries(Object.keys(RESOLUTIONS).map((r) => [r, r])),
  fps: Object.fromEntries(FRAME_RATES.map((f) => [f, String(f)])),
  codec: CODECS,
  quality: { standard: 'Standard', high: 'High', max: 'Maximum' },
  moment: { finished: 'Finished portrait', current: 'Current moment' },
};
for (const [name, options] of Object.entries(CHOICES)) {
  const group = form.querySelector(`[data-name=${name}]`);
  for (const [value, label] of Object.entries(options)) {
    const choice = document.createElement('label');
    choice.className = 'choice';
    const input = Object.assign(document.createElement('input'), { type: 'radio', name, value });
    choice.append(input, Object.assign(document.createElement('span'), { textContent: label }));
    group.append(choice);
    input.onchange = () => { pick[name] = name === 'fps' ? +value : value; refresh(); };
  }
}
const inputFor = (name, value) => form.querySelector(`input[name=${name}][value="${value}"]`);
function allow(name, value, ok) { inputFor(name, value).disabled = !ok; }

const broken = new Set(); // accepted by the browser, but a trial encode failed
let plan = null, refreshId = 0;

async function optionsFor(shape, resolution, fps) {
  const [w, h] = dimensions(resolution, shape);
  if (Math.max(w, h) > maxRenderSize()) return {};
  if (!hasWebCodecs()) {
    // The software encoder is practical only at modest sizes.
    return w * h <= 2560 * 1440 && fps <= 60 && typeof WebAssembly === 'object'
      ? { h264: { config: encoderConfig('h264', w, h, fps, pick.quality), hardware: false, engine: 'wasm' } } : {};
  }
  const found = {};
  await Promise.all(Object.keys(CODECS).map(async (codec) => {
    const support = (await supportedConfigs(codec, w, h, fps, pick.quality)).find((s) => !broken.has(JSON.stringify(s.config)));
    if (support) found[codec] = { ...support, engine: 'webcodecs' };
  }));
  return found;
}

const nearest = (list, ok, current) => {
  const at = list.indexOf(current);
  return ok(current) ? current : list.slice(0, at).reverse().find(ok) ?? list.find(ok);
};

async function refresh() {
  const id = ++refreshId;
  form.dataset.kind = pick.kind;
  $('go').disabled = true;
  const reasons = [];
  plan = null;

  if (pick.kind === 'image') {
    const fits = (r) => Math.max(...dimensions(r, pick.shape)) <= maxRenderSize();
    const sizes = Object.keys(RESOLUTIONS);
    for (const r of sizes) {
      allow('resolution', r, fits(r));
      if (!fits(r)) reasons.push(`${r} is larger than this device’s graphics can draw.`);
    }
    pick.resolution = nearest(sizes, fits, pick.resolution);
    const [w, h] = dimensions(pick.resolution, pick.shape);
    plan = { kind: 'image', width: w, height: h };
    $('summary').textContent = `${w} × ${h} pixels`;
    $('go').textContent = 'Download PNG';
    $('go').disabled = false;
  } else {
    const sizes = Object.keys(RESOLUTIONS);
    const table = {};
    await Promise.all(sizes.flatMap((r) => FRAME_RATES.map(async (f) => { table[r + f] = await optionsFor(pick.shape, r, f); })));
    if (id !== refreshId) return;
    const works = (r, f) => Object.keys(table[r + f]).length > 0;
    const software = !hasWebCodecs();
    const cause = software ? 'needs a browser with WebCodecs' : 'isn’t supported by this device’s video encoder';

    const sizeOk = (r) => FRAME_RATES.some((f) => works(r, f));
    for (const r of sizes) {
      allow('resolution', r, sizeOk(r));
      if (!sizeOk(r)) {
        const tooBig = Math.max(...dimensions(r, pick.shape)) > maxRenderSize();
        reasons.push(tooBig ? `${r} is larger than this device’s graphics can draw.` : `${r} video ${cause}.`);
      }
    }
    const resolution = nearest(sizes, sizeOk, pick.resolution);
    if (!resolution) {
      $('reasons').replaceChildren();
      $('summary').textContent = 'This browser can’t create video. You can still download a PNG, or open this page in a current version of Chrome, Edge, Safari or Firefox.';
      $('go').textContent = 'Export video';
      sync();
      return;
    }
    pick.resolution = resolution;
    const rateOk = (f) => works(resolution, f);
    const blockedRates = FRAME_RATES.filter((f) => !rateOk(f));
    FRAME_RATES.forEach((f) => allow('fps', f, rateOk(f)));
    if (blockedRates.length) reasons.push(`${blockedRates.join(' and ')} fps at ${resolution} ${cause}.`);
    pick.fps = nearest(FRAME_RATES, rateOk, pick.fps);
    const codecs = table[resolution + pick.fps];
    const blockedCodecs = Object.keys(CODECS).filter((c) => !codecs[c]);
    Object.keys(CODECS).forEach((c) => allow('codec', c, !!codecs[c]));
    if (blockedCodecs.length) reasons.push(`${blockedCodecs.map((c) => CODECS[c]).join(' and ')} at ${resolution}, ${pick.fps} fps ${cause}.`);
    if (!codecs[pick.codec]) pick.codec = Object.keys(CODECS).find((c) => codecs[c]);

    const chosen = codecs[pick.codec];
    const { width, height } = chosen.config;
    const { bitrate } = encoderConfig(pick.codec, width, height, pick.fps, pick.quality);
    const bytes = (bitrate / 8) * DURATION;
    const speed = chosen.engine === 'wasm' ? ' This browser lacks WebCodecs, so a slower built-in encoder will be used.'
      : chosen.hardware ? '' : ' No hardware encoder for this choice, so it will be slow.';
    $('summary').textContent = `${width} × ${height}, ${(DURATION * pick.fps).toLocaleString()} frames, about ${size(bytes)}.${speed}`;
    $('go').textContent = 'Export video';
    plan = { kind: 'video', ...chosen, fps: pick.fps, bytes };
    if (chosen.engine === 'webcodecs') {
      sync(reasons);
      const ok = await probe(chosen.config);
      if (id !== refreshId) return;
      if (!ok) {
        broken.add(JSON.stringify(chosen.config));
        return refresh();
      }
    }
    $('go').disabled = false;
  }
  sync(reasons);
}

function sync(reasons = []) {
  for (const name of Object.keys(CHOICES)) inputFor(name, pick[name]).checked = true;
  $('reasons').replaceChildren(...reasons.map((text) => Object.assign(document.createElement('li'), { textContent: text })));
}

const size = (bytes) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`);
const duration = (s) => {
  s = Math.max(1, Math.round(s));
  if (s < 60) return `${s} s`;
  return s < 3600 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min`;
};

$('export').onclick = () => {
  $('panel').hidden = true;
  $('adjust').setAttribute('aria-expanded', 'false');
  sheet.showModal();
  refresh();
};
$('close').onclick = () => sheet.close();
sheet.onclick = (event) => { if (event.target === sheet && !exporting) sheet.close(); };
sheet.oncancel = (event) => { if (exporting) event.preventDefault(); }; // Escape must not hide a running export
form.onsubmit = (event) => event.preventDefault();

/* ---------- export run ---------- */

// Phones can only reach the photo library through the share sheet, and only from
// a tap, so they get buttons. Everywhere else the download starts by itself.
let ready = null;
function deliver(blob, fileName, title, text) {
  const file = new File([blob], fileName, { type: fileName.endsWith('.png') ? 'image/png' : 'video/mp4' });
  if (!mobile || !navigator.canShare?.({ files: [file] })) {
    download(file, fileName);
    if (title !== 'Image ready') finish(title, text);
    return;
  }
  ready = file;
  form.hidden = true;
  $('progress').hidden = false;
  $('meter').hidden = true;
  $('share').hidden = $('download').hidden = false;
  finish(title.replace('saved', 'ready'), text);
}
$('download').onclick = () => download(ready, ready.name);
$('share').onclick = async () => {
  try {
    await navigator.share({ files: [ready] });
  } catch (error) {
    if (error.name !== 'AbortError') download(ready, ready.name); // too large to share
  }
};

async function savePng({ width, height }) {
  const canvas = document.createElement('canvas');
  const big = new Renderer(canvas, atlas);
  try {
    if (!big.resize(width, height)) throw new Error('size');
    big.setParticles(particles);
    big.draw(pick.moment === 'current' ? time : FORMED + 0.4, look);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('encode');
    deliver(blob, `ascii-portrait-${width}x${height}.png`, 'Image ready', `${width} × ${height} pixels, ${size(blob.size)}.`);
  } finally {
    big.dispose();
  }
}

async function saveVideo({ config, engine, fps, bytes }) {
  const { width, height } = config;
  const fileName = `ascii-portrait-${width}x${height}-${fps}fps.mp4`;
  const target = await chooseTarget(fileName, bytes);
  if (!target) return; // the save dialog was dismissed

  form.hidden = true;
  $('progress').hidden = false;
  $('progress-title').textContent = 'Exporting video';
  $('meter').value = 0;
  $('progress-text').textContent = 'Starting';
  $('progress-note').textContent = target.kind === 'memory'
    ? 'This browser can’t write to disk while encoding, so the video is kept in memory. Choose a smaller size if it fails.'
    : target.kind === 'file' ? 'Writing straight to your file. Keep this page open.' : 'Keep this page open and the screen on until it finishes.';
  $('cancel').disabled = false;
  $('progress-title').focus();
  const lock = await navigator.wakeLock?.request('screen').catch(() => null);
  const guard = (event) => event.preventDefault();
  addEventListener('beforeunload', guard);

  exporting = startExport({
    width, height, fps, duration: DURATION, config, engine, muxCodec: { h264: 'avc', hevc: 'hevc', av1: 'av1' }[pick.codec],
    atlas, particles, options: { ...look }, target,
  }, fileName, ({ frame, total, seconds, bytes: written, finishing }) => {
    $('meter').value = frame / total;
    time = Math.min(frame / fps, DURATION - 0.01);
    const left = (seconds / frame) * (total - frame);
    $('progress-text').textContent = finishing ? 'Finishing the file'
      : `Frame ${frame.toLocaleString()} of ${total.toLocaleString()}, ${seconds > 1.5 ? `about ${duration(left)} left` : 'estimating time'}, ${size(written)}`;
  });
  try {
    const result = await exporting.done;
    const text = `${width} × ${height} at ${fps} fps, ${size(result.bytes)}, made in ${duration(result.seconds)}.`;
    if (result.blob) deliver(result.blob, fileName, 'Video saved', text);
    else finish('Video saved', text);
  } catch (error) {
    if (error instanceof Cancelled) { backToOptions(); } else {
      console.error(error);
      finish('The export failed', `${error.message} Try a lower resolution, frame rate or another encoding.`);
    }
  } finally {
    exporting = null;
    lock?.release();
    removeEventListener('beforeunload', guard);
  }
}
function finish(title, text) {
  $('progress-title').textContent = title;
  $('progress-text').textContent = text;
  $('progress-note').textContent = '';
  $('cancel').textContent = 'Done';
  $('cancel').disabled = false;
}
function backToOptions() {
  ready = null;
  $('share').hidden = $('download').hidden = true;
  $('meter').hidden = false;
  form.hidden = false;
  $('progress').hidden = true;
  $('cancel').textContent = 'Cancel';
}
$('cancel').onclick = () => {
  if (exporting) { exporting.cancel(); $('cancel').disabled = true; $('progress-text').textContent = 'Cancelling'; } else { backToOptions(); sheet.close(); }
};
sheet.onclose = () => { backToOptions(); wake(); };

$('go').onclick = async () => {
  if (!plan) return;
  $('go').disabled = true;
  try {
    if (plan.kind === 'image') await savePng(plan);
    else await saveVideo(plan);
  } catch (error) {
    console.error(error);
    showError(plan.kind === 'image' ? 'The PNG couldn’t be created at this size. Try a lower resolution.' : 'The export couldn’t start. Try a lower resolution.');
  }
  $('go').disabled = false;
};

/* ---------- start ---------- */

stage.addEventListener('webglcontextlost', (event) => event.preventDefault());
stage.addEventListener('webglcontextrestored', () => {
  renderer.init();
  renderer.setParticles(particles ?? idleParticles(atlas, 18000));
});
addEventListener('resize', fitStage);

try {
  atlas = await buildAtlas();
  renderer = new Renderer(stage, atlas);
  fitStage();
  renderer.setParticles(idleParticles(atlas, weak ? 9000 : 18000));
  showSettings();
  requestAnimationFrame(tick);
  cleanUp();
  loadModels().catch(() => {}); // warm up; a failure is reported when a photo is used
} catch (error) {
  console.error(error);
  $('choose').disabled = true;
  showError('This page needs WebGL 2, which isn’t available here. Update the browser or turn on graphics acceleration.');
}
