// Pinned versions of every third-party file the site loads at run time.
const CDN = 'https://cdn.jsdelivr.net/npm';
const MODELS = 'https://storage.googleapis.com/mediapipe-models';

export const LIBS = {
  vision: `${CDN}/@mediapipe/tasks-vision@1.5.0/vision_bundle.mjs`,
  visionWasm: `${CDN}/@mediapipe/tasks-vision@1.5.0/wasm`,
  faceModel: `${MODELS}/face_landmarker/face_landmarker/float16/1/face_landmarker.task`,
  segmentModel: `${MODELS}/image_segmenter/selfie_multiclass_256x256/float32/1/selfie_multiclass_256x256.tflite`,
  heic: `${CDN}/heic-to@1.6.7/dist/csp/heic-to.min.js`,
  muxer: `${CDN}/mediabunny@1.66.8/dist/bundles/mediabunny.min.mjs`,
  wasmEncoder: `${CDN}/h264-mp4-encoder@2.0.0/dist/index.mjs`,
};
