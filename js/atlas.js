// Rasterises printable ASCII once into a stack of large tiles. The tiles are
// bigger than any character is ever drawn, so characters stay sharp at 8K.
export const TILE_W = 96;
export const TILE_H = 136;
const FONT_SIZE = 146;
const BASELINE = 109;
const CHARS = Array.from({ length: 94 }, (_, i) => String.fromCharCode(33 + i));

export async function buildAtlas() {
  const font = `700 ${FONT_SIZE}px "Portrait Mono"`;
  try { await document.fonts.load(font, 'A@'); } catch { /* falls back to the system monospace */ }
  const canvas = document.createElement('canvas');
  canvas.width = TILE_W;
  canvas.height = TILE_H;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.font = `${font}, ui-monospace, Menlo, Consolas, monospace`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#fff';

  const size = TILE_W * TILE_H;
  const glyphs = CHARS.map((char) => {
    ctx.clearRect(0, 0, TILE_W, TILE_H);
    // Rows sit close together, so nudge tall characters and descenders into the tile.
    const { actualBoundingBoxAscent: up, actualBoundingBoxDescent: down } = ctx.measureText(char);
    let y = Math.min(BASELINE, TILE_H - 1 - down);
    if (y - up < 1) y = (TILE_H + up - down) / 2;
    ctx.fillText(char, TILE_W / 2, y, TILE_W);
    const rgba = ctx.getImageData(0, 0, TILE_W, TILE_H).data;
    const alpha = new Uint8Array(size);
    let sum = 0;
    for (let i = 0; i < size; i++) sum += alpha[i] = rgba[i * 4 + 3];
    return { alpha, coverage: sum / (255 * size) };
  }).sort((a, b) => a.coverage - b.coverage);

  const data = new Uint8Array(size * glyphs.length);
  glyphs.forEach((g, i) => data.set(g.alpha, i * size));
  return { data, count: glyphs.length, coverage: glyphs.map((g) => g.coverage) };
}
