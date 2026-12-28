// What this device can export. Answers come from the browser, not from guesses.
export const RESOLUTIONS = { '1080p': [1080, 1920], '1440p': [1440, 2560], '4K': [2160, 3840], '8K': [4320, 7680] };
export const FRAME_RATES = [30, 60, 90, 120];
export const CODECS = { h264: 'H.264', hevc: 'HEVC', av1: 'AV1' };
export const QUALITIES = { standard: 1, high: 2, max: 4 };

export function dimensions(resolution, shape) {
  const [short, long] = RESOLUTIONS[resolution];
  return shape === 'portrait' ? [short, long] : shape === 'landscape' ? [long, short] : [short, short];
}

// [max picture, max rate per second, max Mbit/s, codec string]
const LEVELS = {
  // H.264 High, in macroblocks
  h264: [[8192, 245760, 25, 'avc1.640028'], [8704, 522240, 62, 'avc1.64002a'], [22080, 589824, 168, 'avc1.640032'],
    [36864, 983040, 300, 'avc1.640033'], [36864, 2073600, 300, 'avc1.640034'],
    [139264, 4177920, 300, 'avc1.64003c'], [139264, 8355840, 600, 'avc1.64003d'], [139264, 16711680, 1000, 'avc1.64003e']],
  // HEVC Main, in luma samples; main tier where it fits, otherwise high tier
  hevc: [[2228224, 133693440, 20, 'hvc1.1.6.L123.B0'], [2228224, 133693440, 50, 'hvc1.1.6.H123.B0'],
    [8912896, 267386880, 25, 'hvc1.1.6.L150.B0'], [8912896, 534773760, 40, 'hvc1.1.6.L153.B0'], [8912896, 534773760, 160, 'hvc1.1.6.H153.B0'],
    [8912896, 1069547520, 240, 'hvc1.1.6.H156.B0'], [35651584, 1069547520, 240, 'hvc1.1.6.H180.B0'],
    [35651584, 2139095040, 480, 'hvc1.1.6.H183.B0'], [35651584, 4278190080, 800, 'hvc1.1.6.H186.B0']],
  // AV1 Main, in luma samples
  av1: [[2359296, 133693440, 20, 'av01.0.09M.08'], [2359296, 133693440, 50, 'av01.0.09H.08'],
    [8912896, 267386880, 30, 'av01.0.12M.08'], [8912896, 534773760, 40, 'av01.0.13M.08'], [8912896, 534773760, 160, 'av01.0.13H.08'],
    [8912896, 1069547520, 240, 'av01.0.14H.08'], [35651584, 1069547520, 240, 'av01.0.16H.08'],
    [35651584, 2139095040, 480, 'av01.0.17H.08'], [35651584, 4278190080, 800, 'av01.0.18H.08']],
};

export function bitrateFor(codec, width, height, fps, quality) {
  // Thousands of tiny moving letters compress far worse than camera footage, so
  // this is several times the usual rate. Below it, letters smear and lose color.
  const base = 37.5e6 * ((width * height) / (1080 * 1920)) ** 0.7 * (fps / 60) ** 0.6;
  const wanted = base * QUALITIES[quality] * (codec === 'h264' ? 1 : 0.8);
  return Math.round(Math.min(wanted, 6e8) / 1e5) * 1e5;
}

export function encoderConfig(codec, width, height, fps, quality) {
  const unit = codec === 'h264' ? 256 : 1;
  const picture = codec === 'h264' ? Math.ceil(width / 16) * Math.ceil(height / 16) : width * height;
  let bitrate = bitrateFor(codec, width, height, fps, quality);
  const fits = LEVELS[codec].filter(([size, rate]) => picture <= size && picture * fps <= rate);
  if (!fits.length) return null;
  const level = fits.find(([, , mbit]) => bitrate <= mbit * 1e6) ?? fits[fits.length - 1];
  bitrate = Math.min(bitrate, level[2] * 1e6);
  const config = {
    codec: level[3], width, height, bitrate, framerate: fps,
    bitrateMode: 'variable', latencyMode: 'quality', hardwareAcceleration: 'prefer-hardware',
  };
  if (codec === 'h264') config.avc = { format: 'avc' };
  if (codec === 'hevc') config.hevc = { format: 'hevc' };
  return config;
}

const cache = new Map();

// Resolves to a list of { config, hardware }, best first; empty means unsupported.
export function supportedConfigs(codec, width, height, fps, quality) {
  const key = [codec, width, height, fps, quality].join();
  if (!cache.has(key)) {
    cache.set(key, (async () => {
      const config = encoderConfig(codec, width, height, fps, quality);
      if (!config) return [];
      const attempts = [config];
      // Browsers often claim hardware stops at 30 fps in 4K when it doesn't, so also
      // try 30. Real timing comes from the timestamps, and so does the bitrate:
      // don't scale it down here, or the video gets only a fraction of it.
      if (fps > 30) attempts.push({ ...config, framerate: 30 });
      // Software encoders hold dozens of frames back in quality mode. At 8K that is
      // gigabytes, enough to crash the tab, so large frames use the low-delay mode.
      const software = { ...config, latencyMode: width * height > 9e6 ? 'realtime' : 'quality' };
      attempts.push({ ...software, hardwareAcceleration: 'no-preference' }, { ...software, hardwareAcceleration: 'prefer-software' });
      const answers = await Promise.all(attempts.map((c) => VideoEncoder.isConfigSupported(c).then((r) => r.supported, () => false)));
      return attempts.map((c) => ({ config: c, hardware: c.hardwareAcceleration === 'prefer-hardware' })).filter((_, i) => answers[i]);
    })());
  }
  return cache.get(key);
}

export const hasWebCodecs = () => typeof VideoEncoder === 'function' && typeof VideoFrame === 'function';

let limit;
export function maxRenderSize() {
  if (limit === undefined) {
    const gl = document.createElement('canvas').getContext('webgl2');
    limit = gl ? Math.min(gl.getParameter(gl.MAX_TEXTURE_SIZE), gl.getParameter(gl.MAX_RENDERBUFFER_SIZE), ...gl.getParameter(gl.MAX_VIEWPORT_DIMS)) : 0;
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
  }
  return limit;
}
