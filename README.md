# ASCII Portrait

A static website that turns a face photo into an animated portrait made of tens of thousands of ASCII characters. Plain HTML, CSS and JavaScript, with no build step and no backend. The photo is processed in the browser and never uploaded.

## Run it

Browsers don't load JavaScript modules from `file://`, so serve the folder:

```
python -m http.server 8000
```

Then open http://localhost:8000.

To publish on Vercel, import the repository with the framework preset **Other** and leave the build command and output directory empty. Every push to `main` then deploys. The site uses only relative paths, so GitHub Pages works too.

## How it works

| File | Job |
| --- | --- |
| `js/input.js` | Recognises the format by content, applies EXIF rotation, converts HEIC |
| `js/portrait.js` | Finds the face, removes the background, grades the picture |
| `js/particles.js` | Chooses each character, its color and its place; smaller characters around the features |
| `js/atlas.js`, `js/renderer.js` | Character textures and the WebGL 2 renderer |
| `js/timeline.js` | The 25-second animation as a function of time |
| `js/capabilities.js` | Asks the browser what it can encode |
| `js/export-core.js`, `js/export-worker.js`, `js/exporter.js` | Frame-by-frame video export |
| `js/main.js` | Page and controls |
| `js/config.js` | Pinned versions of all third-party files |

Exported frame *n* always shows the animation at *n* ÷ fps seconds, however long it takes to render. The export fails with an error if the encoder returns a missing or repeated frame.

## Browser support

- Needs WebGL 2. The first visit downloads about 35 MB of face models and code, which the browser then caches.
- Video sizes and frame rates depend on the device's encoder. Before an option can be used, the page encodes a few test frames with it.
- Chrome and Edge on desktop write the video straight to the chosen file. Other browsers use private browser storage and download the file at the end, or keep it in memory if there is no such storage.
- Without WebCodecs, a WebAssembly H.264 encoder is used, up to 1440p at 60 fps.

## Third-party software

Loaded from a CDN: [MediaPipe Tasks Vision](https://github.com/google-ai-edge/mediapipe) (Apache-2.0), [Mediabunny](https://github.com/Vanilagy/mediabunny) (MPL-2.0), [heic-to](https://github.com/hoppergee/heic-to) (LGPL-3.0), [h264-mp4-encoder](https://github.com/TrevorSundberg/h264-mp4-encoder) (MIT). Included: [JetBrains Mono](https://github.com/JetBrains/JetBrainsMono) (OFL-1.1).
