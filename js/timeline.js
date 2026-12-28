// The animation is a pure function of time in seconds. The preview passes clock
// time, the exporter passes frameNumber / fps, and both get the same picture.
export const DURATION = 25;
export const FORM_START = 5.6;   // first characters leave the cloud
export const FORMED = 13;        // every character is in place
const ZOOM_START = 13.6;
const ZOOM_END = 23.2;
const FADE_OUT = 22.4;
const BLACK = 24.7;

const clamp01 = (x) => Math.min(1, Math.max(0, x));
const smoother = (x) => { x = clamp01(x); return x * x * x * (x * (x * 6 - 15) + 10); };
const smooth = (x) => { x = clamp01(x); return x * x * (3 - 2 * x); };

export function cameraAt(t, { aspect, meta, zoom }) {
  const fit = Math.min(0.92, (0.95 * aspect) / meta.halfWidth);
  const z = zoom ? smoother((t - ZOOM_START) / (ZOOM_END - ZOOM_START)) : 0;
  const span = meta.eyeSpan * fit;
  const closest = Math.min(3.4, Math.max(1.5, Math.min((1.75 * aspect) / span, 1.5 / span)));
  return {
    fit,
    zoom: Math.exp(Math.log(closest) * z),     // constant perceived speed
    focus: [meta.eye[0] * z, meta.eye[1] * z],
    roll: 0.085 * z,
    yaw: -0.16 * z,
    pitch: 0.05 * z,
    fade: smooth(t / 1.4) * (1 - smooth((t - FADE_OUT) / (BLACK - FADE_OUT))),
  };
}
