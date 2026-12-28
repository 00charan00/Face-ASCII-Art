// Turns the prepared portrait into characters: where each one sits, which
// character it is, and its color.
import { STRIDE } from './renderer.js';
import { TILE_W, TILE_H } from './atlas.js';

const toLinear = Float32Array.from({ length: 256 }, (_, i) => {
  const c = i / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
});
const toByte = (c) => Math.round(255 * Math.min(1, c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055));

function random(seed) { // mulberry32: the same photo always gives the same video
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FINE = 90;     // importance above which cells are split in 4 (features)
const FINEST = 215;  // and again (eyes)
const EXPOSURE = 1.5;
const SHAPE = TILE_W / TILE_H;

export function buildParticles(portrait, atlas, density) {
  const { width, height, rgb, mask, detail, depth, meta } = portrait;
  const { coverage } = atlas;
  const maxCover = coverage[coverage.length - 1];
  const rand = random(1337);

  // Cell size that spends the requested number of characters on this face.
  let area = 0;
  for (let i = 0; i < mask.length; i += 3) {
    if (mask[i] > 10) area += 3 * (detail[i] > FINEST ? 16 : detail[i] > FINE ? 4 : 1);
  }
  const cellH = Math.max(1.2, Math.sqrt(area / density / SHAPE));
  const cellW = cellH * SHAPE;

  const words = new Float32Array(Math.ceil(density * 1.35) * STRIDE);
  const bytes = new Uint8Array(words.buffer);
  const capacity = words.length / STRIDE;
  let count = 0;

  const emit = (x, y, w, h) => {
    const x0 = Math.max(0, Math.floor(x)), x1 = Math.min(width, Math.max(x0 + 1, Math.round(x + w)));
    const y0 = Math.max(0, Math.floor(y)), y1 = Math.min(height, Math.max(y0 + 1, Math.round(y + h)));
    let r = 0, g = 0, b = 0, m = 0, n = 0;
    for (let j = y0; j < y1; j++) {
      for (let i = j * width + x0, end = j * width + x1; i < end; i++) {
        r += toLinear[rgb[i * 3]]; g += toLinear[rgb[i * 3 + 1]]; b += toLinear[rgb[i * 3 + 2]];
        m += mask[i]; n++;
      }
    }
    if (!n || count >= capacity) return;
    const scale = (EXPOSURE * m) / (255 * n * n);
    r *= scale; g *= scale; b *= scale;
    let light = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    if (light < 0.0009) return;
    const shoulder = 1 / (1 + 0.35 * light); // soft highlight roll-off
    r *= shoulder; g *= shoulder; b *= shoulder; light *= shoulder;

    // Character by brightness, a little variety among equals.
    const want = maxCover * Math.min(1, light) ** 0.4;
    let lo = 0, hi = coverage.length - 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (coverage[mid] < want) lo = mid + 1; else hi = mid; }
    const glyph = Math.min(coverage.length - 1, Math.max(0, lo + Math.round((rand() - 0.5) * 7)));

    // The color makes up the difference, so characters average out to the photo.
    const gain = maxCover / coverage[glyph];
    r *= gain; g *= gain; b *= gain;
    const over = Math.max(r, g, b);
    if (over > 1) { r /= over; g /= over; b /= over; }

    const o = count * STRIDE;
    const cx = x + w / 2, cy = y + h / 2;
    words[o] = (cx - meta.originX) * meta.scale;
    words[o + 1] = (meta.originY - cy) * meta.scale;
    words[o + 2] = depth(cx, cy) * meta.scale;
    words[o + 3] = h * meta.scale;
    words[o + 4] = glyph;
    words[o + 5] = rand(); words[o + 6] = rand(); words[o + 7] = rand(); words[o + 8] = rand();
    const c = (o + 9) * 4;
    bytes[c] = toByte(r); bytes[c + 1] = toByte(g); bytes[c + 2] = toByte(b); bytes[c + 3] = 255;
    count++;
  };

  const visit = (x, y, w, h, level) => {
    const px = Math.min(width - 1, Math.max(0, Math.round(x + w / 2)));
    const py = Math.min(height - 1, Math.max(0, Math.round(y + h / 2)));
    if (level === 0 && mask[py * width + px] < 5) return;
    const need = detail[py * width + px] + (rand() - 0.5) * 50; // ragged, not a hard border
    if (level < 2 && h > 1.6 && need > (level ? FINEST : FINE)) {
      for (let k = 0; k < 4; k++) visit(x + (k & 1) * w / 2, y + (k >> 1) * h / 2, w / 2, h / 2, level + 1);
    } else emit(x, y, w, h);
  };
  for (let y = 0; y < height; y += cellH) for (let x = 0; x < width; x += cellW) visit(x, y, cellW, cellH, 0);

  return { buffer: words.slice(0, count * STRIDE), count, meta: { halfWidth: meta.halfWidth, eye: meta.eye, eyeSpan: meta.eyeSpan } };
}

// A cloud with no face, shown behind the start screen.
export function idleParticles(atlas, count) {
  const rand = random(7);
  const buffer = new Float32Array(count * STRIDE);
  const bytes = new Uint8Array(buffer.buffer);
  for (let i = 0; i < count; i++) {
    const o = i * STRIDE;
    for (let k = 5; k < 9; k++) buffer[o + k] = rand();
    const warm = rand();
    bytes.set([200 + 40 * warm, 140 + 50 * warm, 90 + 50 * warm, 255], (o + 9) * 4);
  }
  return { buffer, count, meta: { halfWidth: 1, eye: [0, 0], eyeSpan: 1 } };
}
