// File -> upright canvas. Recognises formats by content, not by file name.
import { LIBS } from './config.js';

export class UserError extends Error {}

const ascii = (b, from, to) => String.fromCharCode(...b.subarray(from, to));

export function sniff(b) {
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  if (b[0] === 0x89 && ascii(b, 1, 4) === 'PNG') return 'png';
  if (ascii(b, 0, 4) === 'GIF8') return 'gif';
  if (ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 12) === 'WEBP') return 'webp';
  if (ascii(b, 0, 2) === 'BM') return 'bmp';
  if (ascii(b, 4, 8) === 'ftyp') {
    const size = Math.min(b.length, (b[2] << 8) | b[3]);
    const brands = ascii(b, 8, size);
    if (/avif|avis/.test(brands)) return 'avif';
    if (/hei[cxms]|hev[cxms]|mif1|msf1/.test(brands)) return 'heic';
  }
  return null;
}

async function decode(blob) {
  try {
    return await createImageBitmap(blob, { imageOrientation: 'from-image' });
  } catch {
    // Some browsers decode a format in <img> but not in createImageBitmap.
    const url = URL.createObjectURL(blob);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      return img;
    } finally {
      URL.revokeObjectURL(url);
    }
  }
}

export async function loadPhoto(file, maxSide, onStatus) {
  const type = sniff(new Uint8Array(await file.slice(0, 256).arrayBuffer()));
  if (!type) {
    throw new UserError('That file isn’t a supported photo. Use JPG, PNG, WebP, GIF, BMP, AVIF or HEIC.');
  }
  const blob = new Blob([file], { type: `image/${type}` });
  let image;
  try {
    image = await decode(blob);
  } catch {
    if (type !== 'heic') {
      throw new UserError(type === 'avif'
        ? 'This browser can’t open AVIF photos. Try a JPG or PNG copy.'
        : 'This photo couldn’t be opened. The file may be damaged.');
    }
    onStatus('Converting HEIC');
    let heic;
    try {
      heic = await import(LIBS.heic);
    } catch {
      throw new UserError('The HEIC converter couldn’t be downloaded. Check your connection and try again.');
    }
    try {
      image = await heic.heicTo({ blob, type: 'bitmap' });
    } catch {
      throw new UserError('This HEIC photo couldn’t be converted. Try a JPG copy.');
    }
  }
  const w = image.naturalWidth || image.width, h = image.naturalHeight || image.height;
  if (!w || !h) throw new UserError('This photo couldn’t be opened. The file may be damaged.');
  const scale = Math.min(1, maxSide / Math.max(w, h));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  image.close?.();
  return canvas;
}
