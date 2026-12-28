// Finds the face, cuts it out and grades it. Everything runs on this device.
import { LIBS } from './config.js';
import { UserError } from './input.js';

let modelsPromise;
export function loadModels() {
  modelsPromise ??= (async () => {
    const { FilesetResolver, FaceLandmarker, ImageSegmenter } = await import(LIBS.vision);
    const wasm = await FilesetResolver.forVisionTasks(LIBS.visionWasm);
    const [face, segment] = await Promise.all([
      FaceLandmarker.createFromOptions(wasm, {
        baseOptions: { modelAssetPath: LIBS.faceModel, delegate: 'CPU' },
        runningMode: 'IMAGE', numFaces: 6, minFaceDetectionConfidence: 0.4,
      }),
      ImageSegmenter.createFromOptions(wasm, {
        baseOptions: { modelAssetPath: LIBS.segmentModel, delegate: 'CPU' },
        runningMode: 'IMAGE', outputConfidenceMasks: true, outputCategoryMask: false,
      }),
    ]);
    return { face, segment };
  })().catch((error) => {
    modelsPromise = undefined; // allow another try
    console.error(error);
    throw new UserError('The face models couldn’t be downloaded. Check your connection and try again.');
  });
  return modelsPromise;
}

const makeCanvas = (w, h) => Object.assign(document.createElement('canvas'), { width: Math.round(w), height: Math.round(h) });
const context = (canvas) => {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  return ctx;
};
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const smoothstep = (a, b, x) => { x = clamp((x - a) / (b - a), 0, 1); return x * x * (3 - 2 * x); };
const nextTask = () => new Promise((r) => setTimeout(r));

// Draws a region of the source (it may reach outside) into a new canvas.
function region(source, x, y, w, h, outW, outH) {
  const canvas = makeCanvas(outW, outH);
  context(canvas).drawImage(source, (-x * outW) / w, (-y * outH) / h, (source.width * outW) / w, (source.height * outH) / h);
  return canvas;
}

function bounds(points) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of points) {
    x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x); y0 = Math.min(y0, p.y); y1 = Math.max(y1, p.y);
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

function detectIn(model, source, x, y, w, h) {
  const scale = Math.min(1, 1024 / Math.max(w, h));
  const canvas = region(source, x, y, w, h, Math.max(1, w * scale), Math.max(1, h * scale));
  return model.detect(canvas).faceLandmarks
    .map((marks) => marks.map((p) => ({ x: x + p.x * w, y: y + p.y * h, z: p.z * w })));
}

// The detector misses faces that are small in the frame, so look closer in steps.
function findFace(model, source, parts) {
  const { width: W, height: H } = source;
  const score = (marks) => {
    const b = bounds(marks);
    const off = Math.hypot((b.x + b.w / 2) / W - 0.5, (b.y + b.h / 2) / H - 0.5);
    return b.w * b.h * (1.2 - off); // the largest, preferring the middle
  };
  const best = (faces) => faces.sort((a, b) => score(b) - score(a))[0];
  let face;
  for (const part of parts) {
    if (face) break;
    if (part === 1) { face = best(detectIn(model, source, 0, 0, W, H)); continue; }
    const size = Math.max(Math.min(W, H) * part, Math.min(W, H, 200));
    const nx = Math.ceil((W - size) / (size * 0.6)) + 1, ny = Math.ceil((H - size) / (size * 0.6)) + 1;
    const found = [];
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        found.push(...detectIn(model, source,
          nx > 1 ? (i * (W - size)) / (nx - 1) : (W - size) / 2, ny > 1 ? (j * (H - size)) / (ny - 1) : (H - size) / 2, size, size));
      }
    }
    face = best(found);
  }
  return face;
}

function rotated(source, quarterTurns) {
  const odd = quarterTurns % 2;
  const canvas = makeCanvas(odd ? source.height : source.width, odd ? source.width : source.height);
  const ctx = context(canvas);
  ctx.translate(canvas.width / 2, canvas.height / 2);
  ctx.rotate((quarterTurns * Math.PI) / 2);
  ctx.drawImage(source, -source.width / 2, -source.height / 2);
  return canvas;
}

// Running-sum box blur, repeated twice for a smooth falloff.
function blur(src, w, h, radius, passes = 2) {
  const r = Math.max(1, Math.round(radius));
  let a = src, b = new Float32Array(src.length);
  const line = (from, to, start, step, n) => {
    let sum = 0;
    const last = start + (n - 1) * step;
    for (let k = -r; k <= r; k++) sum += from[start + clamp(k, 0, n - 1) * step];
    for (let i = 0, p = start; i < n; i++, p += step) {
      to[p] = sum / (2 * r + 1);
      const add = p + (r + 1) * step, drop = p - r * step;
      sum += from[add > last ? last : add] - from[drop < start ? start : drop];
    }
  };
  const c = new Float32Array(src.length);
  for (let n = 0; n < passes; n++) {
    for (let y = 0; y < h; y++) line(a, b, y * w, 1, w);
    for (let x = 0; x < w; x++) line(b, c, x, w, h);
    a = c;
  }
  return c;
}

// Edge-aware refinement: the coarse mask snaps to hair and skin edges in the photo.
function guidedFilter(guide, mask, w, h, radius, eps) {
  const mul = (a, b) => a.map((v, i) => v * b[i]);
  const mean = (a) => blur(a, w, h, radius, 1);
  const mg = mean(guide), mm = mean(mask), gg = mean(mul(guide, guide)), gm = mean(mul(guide, mask));
  const a = new Float32Array(guide.length), b = new Float32Array(guide.length);
  for (let i = 0; i < a.length; i++) {
    a[i] = (gm[i] - mg[i] * mm[i]) / (gg[i] - mg[i] * mg[i] + eps);
    b[i] = mm[i] - a[i] * mg[i];
  }
  const ma = mean(a), mb = mean(b);
  return guide.map((g, i) => clamp(ma[i] * g + mb[i], 0, 1));
}

// Keeps only the region connected to the face; other people drop out.
function keepConnected(mask, w, h, sx, sy) {
  const seen = new Uint8Array(w * h), stack = [];
  const push = (i) => { if (!seen[i] && mask[i] > 0.3) { seen[i] = 1; stack.push(i); } };
  const r = Math.round(w * 0.05);
  for (let y = sy - r; y <= sy + r; y++) for (let x = sx - r; x <= sx + r; x++) if (x >= 0 && y >= 0 && x < w && y < h) push(y * w + x);
  while (stack.length) {
    const i = stack.pop(), x = i % w;
    if (x) push(i - 1);
    if (x < w - 1) push(i + 1);
    if (i >= w) push(i - w);
    if (i < w * (h - 1)) push(i + w);
  }
  const soft = blur(Float32Array.from(seen), w, h, w * 0.008);
  return mask.map((m, i) => m * Math.min(1, soft[i] * 2));
}

const EYES = [
  [33, 7, 163, 144, 145, 153, 154, 155, 133, 173, 157, 158, 159, 160, 161, 246],
  [263, 249, 390, 373, 374, 380, 381, 382, 362, 398, 384, 385, 386, 387, 388, 466],
];
const BROWS = [[70, 63, 105, 66, 107, 55, 65, 52, 53, 46], [300, 293, 334, 296, 336, 285, 295, 282, 283, 276]];
const LIPS = [61, 146, 91, 181, 84, 17, 314, 405, 321, 375, 291, 409, 270, 269, 267, 0, 37, 39, 40, 185];
const NOSE = [168, 193, 122, 196, 174, 198, 129, 98, 97, 2, 326, 327, 358, 420, 399, 419, 351, 417];

function detailMap(marks, w, h, faceH) {
  const canvas = makeCanvas(w, h), ctx = context(canvas);
  ctx.fillRect(0, 0, w, h);
  ctx.lineJoin = 'round';
  const shape = (ids, level, grow) => {
    ctx.fillStyle = ctx.strokeStyle = `rgb(${level} ${level} ${level})`;
    ctx.lineWidth = grow * faceH;
    ctx.beginPath();
    ids.forEach((id, k) => ctx[k ? 'lineTo' : 'moveTo'](marks[id].x, marks[id].y));
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  };
  shape(NOSE, 130, 0.02);
  BROWS.forEach((ids) => shape(ids, 170, 0.035));
  shape(LIPS, 170, 0.04);
  EYES.forEach((ids) => shape(ids, 190, 0.12));
  EYES.forEach((ids) => shape(ids, 255, 0.035));
  const rgba = ctx.getImageData(0, 0, w, h).data;
  return blur(Float32Array.from({ length: w * h }, (_, i) => rgba[i * 4]), w, h, faceH * 0.008);
}

// Gentle relief from the landmark depths, so the closing tilt has parallax.
function depthMap(marks, w, h, faceH) {
  const GW = 40, GH = 48, grid = new Float32Array(GW * GH);
  const sigma = 2 * (faceH * 0.07) ** 2;
  for (let j = 0; j < GH; j++) {
    for (let i = 0; i < GW; i++) {
      const x = (i / (GW - 1)) * w, y = (j / (GH - 1)) * h;
      let sum = 0, weight = 0;
      for (const p of marks) {
        const d = (p.x - x) ** 2 + (p.y - y) ** 2;
        const k = Math.exp(-d / sigma) + 1e-4 / (1 + d / sigma) ** 2;
        sum -= p.z * k; weight += k;
      }
      grid[j * GW + i] = (sum / weight) * 0.7;
    }
  }
  const smooth = blur(grid, GW, GH, 1);
  return (x, y) => {
    const u = clamp((x / w) * (GW - 1), 0, GW - 1.001), v = clamp((y / h) * (GH - 1), 0, GH - 1.001);
    const i = u | 0, j = v | 0, fx = u - i, fy = v - j, o = j * GW + i;
    return (smooth[o] * (1 - fx) + smooth[o + 1] * fx) * (1 - fy) + (smooth[o + GW] * (1 - fx) + smooth[o + GW + 1] * fx) * fy;
  };
}

function cutOut(segmenter, crop, marks, face, inside) {
  // The model works at 256 px; do the refinement at half the working size.
  const w = crop.width >> 1, h = crop.height >> 1, s = 0.5;
  const small = region(crop, 0, 0, crop.width, crop.height, w, h);
  const result = segmenter.segment(small);
  const [, hair, body, skin, clothes, other] = result.confidenceMasks.map((m) => ({ d: m.getAsFloat32Array().slice(), w: m.width, h: m.height }));
  result.close();
  const cx = face.cx * s, chin = face.chin * s, fh = face.h * s, fw = face.w * s;

  // Clothing stays only when it covers the head: hats, hoods, headscarves, turbans.
  let covered = 0, checked = 0;
  for (let j = 0; j < clothes.h; j++) {
    for (let i = 0; i < clothes.w; i++) {
      const x = (i / clothes.w) * w, y = (j / clothes.h) * h;
      if (Math.abs(x - cx) > 0.4 * fw || y > face.top * s + 0.05 * fh || y < face.top * s - 0.3 * fh) continue;
      covered += clothes.d[j * clothes.w + i] + other.d[j * clothes.w + i]; checked++;
    }
  }
  const headwear = smoothstep(0.12, 0.3, covered / Math.max(1, checked));

  let mask = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const worn = 1 - smoothstep(chin - 0.05 * fh, chin + 0.08 * fh, y);   // hats and scarves stay, shirts go
    const below = 1 - smoothstep(chin + 0.16 * fh, chin + 0.5 * fh, y);   // neck fades to black
    const brow = smoothstep(face.top * s + 0.2 * fh, face.top * s + 0.5 * fh, y);
    for (let x = 0; x < w; x++) {
      const j = Math.min(hair.h - 1, ((y + 0.5) * hair.h / h) | 0) * hair.w + Math.min(hair.w - 1, ((x + 0.5) * hair.w / w) | 0);
      const side = 1 - smoothstep(0.45 * fw, 0.8 * fw, Math.abs(x - cx)) * brow; // no shoulders
      mask[y * w + x] = Math.min(1, hair.d[j] + skin.d[j] + body.d[j] * side + (clothes.d[j] * headwear + other.d[j]) * worn * (1 - brow * smoothstep(0.58 * fw, 0.85 * fw, Math.abs(x - cx)))) * below;
    }
  }
  mask = keepConnected(mask, w, h, Math.round(cx), Math.round(face.cy * s));

  const rgba = context(small).getImageData(0, 0, w, h).data;
  const luma = Float32Array.from({ length: w * h }, (_, i) => (rgba[i * 4] * 0.299 + rgba[i * 4 + 1] * 0.587 + rgba[i * 4 + 2] * 0.114) / 255);
  const fine = guidedFilter(luma, mask, w, h, fh * 0.03, 0.0008);
  const edge = blur(mask, w, h, fh * 0.012);
  const soft = new Float32Array(w * h);
  const feather = 0.07 * fh;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      // Photo borders fade instead of cutting off hard.
      const border = Math.min(x - inside.x0 * s, inside.x1 * s - x, y - inside.y0 * s, inside.y1 * s - y);
      soft[i] = smoothstep(0.22, 0.88, 0.65 * fine[i] + 0.35 * edge[i]) * smoothstep(0, feather, border);
    }
  }
  return { soft: blur(soft, w, h, Math.max(1, fh * 0.005)), rgba, w, h };
}

const upsample = (src, sw, sh, w, h) => {
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const v = clamp((y + 0.5) * sh / h - 0.5, 0, sh - 1.001), j = v | 0, fy = v - j;
    for (let x = 0; x < w; x++) {
      const u = clamp((x + 0.5) * sw / w - 0.5, 0, sw - 1.001), i = u | 0, fx = u - i, o = j * sw + i;
      out[y * w + x] = (src[o] * (1 - fx) + src[o + 1] * fx) * (1 - fy) + (src[o + sw] * (1 - fx) + src[o + sw + 1] * fx) * fy;
    }
  }
  return out;
};

function grade(crop, cut, detail, face) {
  const w = crop.width, h = crop.height, n = w * h;
  const src = context(crop).getImageData(0, 0, w, h).data;
  const mask = upsample(cut.soft, cut.w, cut.h, w, h);

  // Colors just inside the outline, used to replace background that shines through hair.
  const spill = blur(cut.soft.map((m) => m ** 3 + 1e-5), cut.w, cut.h, face.h * 0.02);
  const inner = [0, 1, 2].map((c) => {
    const sum = blur(cut.soft.map((m, i) => (m ** 3 + 1e-5) * cut.rgba[i * 4 + c]), cut.w, cut.h, face.h * 0.02);
    return upsample(sum.map((v, i) => v / spill[i]), cut.w, cut.h, w, h);
  });
  const color = new Float32Array(n * 3), luma = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const k = smoothstep(0.35, 0.98, mask[i]);
    for (let c = 0; c < 3; c++) color[i * 3 + c] = (src[i * 4 + c] * k + inner[c][i] * (1 - k)) / 255;
    luma[i] = 0.299 * color[i * 3] + 0.587 * color[i * 3 + 1] + 0.114 * color[i * 3 + 2];
  }

  // Exposure: stretch to the usable range, then ease the face toward mid-tone
  // without erasing how light or dark the skin is.
  const histogram = (test) => {
    const bins = new Uint32Array(256);
    let total = 0;
    for (let i = 0; i < n; i += 2) if (test(i)) { bins[(luma[i] * 255) | 0]++; total++; }
    return (q) => { let sum = 0; for (let b = 0; b < 256; b++) { sum += bins[b]; if (sum >= q * total) return b / 255; } return 1; };
  };
  const all = histogram((i) => mask[i] > 0.6);
  const skin = histogram((i) => {
    const x = (i % w - face.cx) / (face.w * 0.4), y = (((i / w) | 0) - face.cy) / (face.h * 0.42);
    return x * x + y * y < 1;
  });
  const black = all(0.01) * 0.85;
  const gain = Math.min(2.6, 1 / Math.max(0.2, all(0.992) - black));
  const middle = clamp((skin(0.5) - black) * gain, 0.05, 0.95);
  const gamma = clamp(Math.log(middle + (0.5 - middle) * 0.5) / Math.log(middle), 0.6, 1.35);
  const tone = new Float32Array(n);
  for (let i = 0; i < n; i++) tone[i] = clamp((luma[i] - black) * gain, 0, 1.1) ** gamma;

  const wide = blur(tone, w, h, face.h * 0.055);
  const close = blur(tone, w, h, Math.max(1, face.h * 0.006));
  const rgb = new Uint8ClampedArray(n * 3), bytes = new Uint8ClampedArray(n);
  for (let i = 0; i < n; i++) {
    const d = Math.min(1, detail[i] / 170);
    let y = tone[i] + 0.3 * (tone[i] - wide[i]) + (0.5 + 1.1 * d) * (tone[i] - close[i]);
    y = clamp(y, 0, 1);
    y = y + 0.35 * (y * y * (3 - 2 * y) - y);            // cinematic contrast
    const old = Math.max(luma[i], 0.02);
    const out = [0, 0, 0];
    for (let c = 0; c < 3; c++) {
      const chroma = clamp(color[i * 3 + c] / old, 0, 2.2);
      const muted = 1 + (chroma - 1) * 0.68;
      const warm = [1.1, 0.95, 0.77][c] + [0.02, 0.015, 0.06][c] * y;
      out[c] = y * muted * warm;
    }
    const full = 255 / Math.max(1, out[0], out[1], out[2]); // keep the hue when a channel would clip
    for (let c = 0; c < 3; c++) rgb[i * 3 + c] = out[c] * full;
    bytes[i] = 255 * mask[i];
  }
  return { rgb, mask: bytes };
}

export async function makePortrait(photo, workHeight, onStatus) {
  onStatus('Loading face models');
  const models = await loadModels();
  onStatus('Finding the face');
  await nextTask();

  let source = photo, face;
  // The whole photo in every orientation first (sideways scans have no EXIF data),
  // then closer. Close-ups come last because small tiles can match by mistake.
  for (const [turn, ...parts] of [[0, 1], [1, 1], [3, 1], [2, 1], [0, 0.6, 0.36, 0.2], [1, 0.6], [3, 0.6]]) {
    source = turn ? rotated(photo, turn) : photo;
    face = findFace(models.face, source, parts);
    if (face) break;
  }
  if (face) { // found, but lying on its side or upside down
    const lean = Math.atan2(face[263].y - face[33].y, face[263].x - face[33].x);
    const turns = (4 - Math.round(lean / (Math.PI / 2))) % 4;
    if (turns) {
      const upright = rotated(source, turns), found = findFace(models.face, upright, [1, 0.6]);
      if (found) { source = upright; face = found; }
    }
  }
  if (!face) throw new UserError('No face found. Use a photo where the face is clear and turned toward the camera.');

  // Look again up close: landmarks get more precise.
  const rough = bounds(face), pad = 0.45 * Math.max(rough.w, rough.h);
  const again = detectIn(models.face, source, rough.x - pad, rough.y - pad, rough.w + 2 * pad, rough.h + 2 * pad)
    .sort((a, b) => bounds(b).h - bounds(a).h)[0];
  if (again) face = again;

  onStatus('Removing the background');
  await nextTask();
  const b = bounds(face);
  const size = Math.max(b.h, b.w * 1.15);
  const top = b.y + b.h - size;
  const cropH = 2.45 * size, cropW = 2.3 * size;
  const x = b.x + b.w / 2 - cropW / 2, y = top - 0.85 * size;
  const k = workHeight / cropH, w = Math.round(cropW * k), h = workHeight;
  const crop = region(source, x, y, cropW, cropH, w, h);
  const marks = face.map((p) => ({ x: (p.x - x) * k, y: (p.y - y) * k, z: p.z * k }));
  const box = { cx: w / 2, cy: (b.y + b.h / 2 - y) * k, chin: (b.y + b.h - y) * k, top: (top - y) * k, w: b.w * k, h: size * k };
  const inside = { x0: -x * k, y0: -y * k, x1: (source.width - x) * k, y1: (source.height - y) * k };
  const cut = cutOut(models.segment, crop, marks, box, inside);

  onStatus('Grading');
  await nextTask();
  const detail = detailMap(marks, w, h, box.h);
  const { rgb, mask } = grade(crop, cut, detail, box);

  // Frame the visible head, measured where the cut-out is mostly solid.
  let x0 = w, x1 = 0, y0 = h, y1 = 0;
  for (let j = 0; j < h; j += 2) for (let i = 0; i < w; i += 2) if (mask[j * w + i] > 90) {
    if (i < x0) x0 = i; if (i > x1) x1 = i; if (j < y0) y0 = j; if (j > y1) y1 = j;
  }
  if (x1 - x0 < box.w * 0.4 || y1 - y0 < box.h * 0.4) throw new UserError('The face couldn’t be separated from the background. Try another photo.');
  const scale = 2 / (y1 - y0);
  const originX = 0.5 * (x0 + x1) * 0.5 + box.cx * 0.5, originY = (y0 + y1) / 2;
  const mid = (a, c) => ({ x: (marks[a].x + marks[c].x) / 2, y: (marks[a].y + marks[c].y) / 2 });
  const eyes = mid(33, 263);
  const nose = depthMap(marks, w, h, box.h);
  const base = nose(eyes.x, eyes.y);
  return {
    width: w, height: h, rgb, mask, detail, depth: (px, py) => nose(px, py) - base,
    meta: {
      originX, originY, scale,
      halfWidth: Math.max(x1 - originX, originX - x0) * scale,
      eye: [(eyes.x - originX) * scale, (originY - eyes.y) * scale],
      eyeSpan: Math.hypot(marks[33].x - marks[263].x, marks[33].y - marks[263].y) * scale,
    },
  };
}
