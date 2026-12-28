// WebGL2 renderer. One instanced quad per character. Runs on the page (preview,
// PNG) and inside the export worker, so it must not touch the DOM.
import { TILE_W, TILE_H } from './atlas.js';
import { cameraAt, FORM_START } from './timeline.js';

export const STRIDE = 10; // 32-bit words per particle: xyz, height, glyph, 4 seeds, rgba8

const VERTEX = `#version 300 es
precision highp float;
layout(location=0) in vec2 a_corner;
layout(location=1) in vec4 a_target;
layout(location=2) in float a_glyph;
layout(location=3) in vec4 a_seed;
layout(location=4) in vec4 a_color;
uniform float u_time, u_aspect, u_fit, u_zoom, u_char, u_cloudH, u_form, u_fade, u_glyphs;
uniform vec3 u_tilt;   // roll, yaw, pitch
uniform vec2 u_focus;
uniform vec2 u_place;  // scale and upward shift, to clear an open panel
out vec2 v_uv;
flat out float v_glyph;
flat out vec3 v_color;

const float CAMERA = 4.0;
const float TAU = 6.2831853;
float hash(float x) { return fract(sin(x * 12.9898) * 43758.5453); }
mat2 rot(float a) { float c = cos(a), s = sin(a); return mat2(c, s, -s, c); }
float smoother(float x) { x = clamp(x, 0.0, 1.0); return x*x*x*(x*(x*6.0-15.0)+10.0); }

vec3 cloud(float t) {
  float r = 0.06 + 1.3 * pow(a_seed.x, 0.62);
  float lane = a_seed.y * 3.0;                                // three spiral arms
  float spread = fract(lane) * 2.0 - 1.0;
  spread *= mix(abs(spread), 1.0, step(0.62, a_seed.w));      // most gather, some drift between
  float a = TAU * floor(lane) / 3.0 + spread * 1.05 - 2.1 * log(r + 0.14) + t * (0.11 + 0.13 / (0.3 + r));
  vec3 p = vec3(cos(a) * r * u_aspect, sin(a) * r, (a_seed.z - 0.5) * (1.3 + 0.8 * r));
  p.x += 0.07 * sin(p.y * 4.0 + t * 0.7 + a_seed.w * 3.0);
  p.y += 0.07 * sin(p.x * 3.5 - t * 0.6 + a_seed.z * 5.0);
  p.z += 0.30 * sin(a * 2.0 + r * 3.0 - t * 0.5);
  return p;
}

void main() {
  vec3 target = a_target.xyz * u_fit;
  // Undo perspective for the straight-on view: the grid stays even, and depth
  // only shows once the camera tilts. The jitter breaks up moire patterns.
  float flatten = (CAMERA - target.z) / CAMERA;
  target.xy += (a_seed.yz - 0.5) * vec2(0.2, 0.18) * a_target.w * u_fit;
  target.xy *= flatten;
  float start = ${FORM_START.toFixed(2)} + a_seed.w * 2.6 + 0.8 * clamp(length(a_target.xy), 0.0, 1.0);
  float x = (u_time - start) / (2.7 + a_seed.x * 1.0);
  float e = smoother(x) * u_form;

  vec3 off = (cloud(u_time) - target) * (1.0 - e);
  off.xy = rot(2.1 * e * (0.6 + a_seed.z)) * off.xy;          // curved flight path
  vec3 p = target + off;

  float settled = step(0.985, e);
  float cycle = floor(u_time * (4.0 + 6.0 * a_seed.y) + a_seed.z * 17.0);
  v_glyph = settled > 0.5 ? a_glyph : floor(hash(a_seed.x * 91.7 + cycle) * u_glyphs);

  // camera: move to the focus point, tilt, zoom, project
  p.xy -= u_focus * u_fit;
  p.xy = rot(u_tilt.x) * p.xy;
  p.xz = rot(u_tilt.y) * p.xz;
  p.yz = rot(u_tilt.z) * p.yz;
  p *= u_zoom;
  float w = max(CAMERA - p.z, 0.4);
  float persp = CAMERA / w;
  vec2 center = p.xy * persp;

  float height = mix(u_cloudH * (0.65 + 0.8 * a_seed.y), a_target.w * u_fit * u_char * flatten, e);
  vec2 corner = a_corner * vec2(${(TILE_W / TILE_H).toFixed(4)}, 1.0) * height * u_zoom * persp;
  float spin = (a_seed.z - 0.5) * 2.4 * (1.0 - e) * sin(u_time * 0.8 + a_seed.x * TAU);
  corner = rot(u_tilt.x + spin) * corner;
  vec2 ndc = (center + corner) / vec2(u_aspect, 1.0);
  gl_Position = vec4(ndc * u_place.x + vec2(0.0, u_place.y), 0.0, 1.0);
  v_uv = vec2(a_corner.x + 0.5, 0.5 - a_corner.y);

  float depth = smoothstep(-1.4, 1.3, p.z);
  float cloudLight = (0.16 + 0.75 * depth * depth) * (0.7 + 0.3 * sin(u_time * 1.7 + a_seed.w * TAU));
  float glint = 0.5 * exp(-pow((x - 0.97) * 7.0, 2.0)) * u_form;
  float breathe = 1.0 + 0.035 * sin(u_time * 1.3 + a_target.y * 5.0 + a_target.x * 3.0);
  // vignette, measured at the character's center so characters keep one color
  vec2 q = center / vec2(max(u_aspect, 0.8), 1.0);
  float vignette = 1.0 - 0.62 * smoothstep(0.35, 1.45, length(q));
  vec3 cloudColor = mix(a_color.rgb, vec3(0.93, 0.70, 0.46), 0.35) * cloudLight;
  v_color = mix(cloudColor, a_color.rgb * breathe, e) * (1.0 + glint) * vignette * u_fade
    * pow(max(u_char, 1.0), -0.8);                            // larger characters overlap; keep the exposure
}`;

const FRAGMENT = `#version 300 es
precision highp float;
precision mediump sampler2DArray;
uniform sampler2DArray u_atlas;
in vec2 v_uv;
flat in float v_glyph;
flat in vec3 v_color;
out vec4 outColor;
void main() {
  float a = texture(u_atlas, vec3(v_uv, v_glyph), -0.15).r;
  outColor = vec4(v_color * pow(a, 0.4545), 1.0);             // coverage is linear light
}`;

const UNIFORMS = ['time', 'aspect', 'fit', 'zoom', 'char', 'cloudH', 'form', 'fade', 'glyphs', 'tilt', 'focus', 'place', 'atlas'];

export class Renderer {
  constructor(canvas, atlas) {
    const gl = canvas.getContext('webgl2', {
      alpha: false, antialias: false, depth: false, stencil: false, powerPreference: 'high-performance',
    });
    if (!gl) throw new Error('WebGL 2 is not available in this browser.');
    this.canvas = canvas;
    this.gl = gl;
    this.atlas = atlas;
    this.count = 0;
    this.init();
  }

  init() {
    const { gl, atlas } = this;
    const program = gl.createProgram();
    for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]]) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS) && !gl.isContextLost()) {
      const logs = gl.getAttachedShaders(program).map((s) => gl.getShaderInfoLog(s)).join('\n');
      throw new Error(`Shader error: ${logs || gl.getProgramInfoLog(program)}`);
    }
    gl.useProgram(program);
    this.u = Object.fromEntries(UNIFORMS.map((n) => [n, gl.getUniformLocation(program, `u_${n}`)]));

    gl.bindTexture(gl.TEXTURE_2D_ARRAY, gl.createTexture());
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.R8, TILE_W, TILE_H, atlas.count, 0, gl.RED, gl.UNSIGNED_BYTE, atlas.data);
    gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.uniform1i(this.u.atlas, 0);
    gl.uniform1f(this.u.glyphs, atlas.count);

    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-0.5, -0.5, 0.5, -0.5, -0.5, 0.5, 0.5, 0.5]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    this.instances = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instances);
    const attribute = (index, size, type, normalized, word) => {
      gl.enableVertexAttribArray(index);
      gl.vertexAttribPointer(index, size, type, normalized, STRIDE * 4, word * 4);
      gl.vertexAttribDivisor(index, 1);
    };
    attribute(1, 4, gl.FLOAT, false, 0);
    attribute(2, 1, gl.FLOAT, false, 4);
    attribute(3, 4, gl.FLOAT, false, 5);
    attribute(4, 4, gl.UNSIGNED_BYTE, true, 9);

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE); // additive: like light, and independent of draw order
    gl.clearColor(0, 0, 0, 1);
  }

  setParticles({ buffer, count, meta }) {
    const { gl } = this;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instances);
    gl.bufferData(gl.ARRAY_BUFFER, buffer, gl.STATIC_DRAW);
    this.count = count;
    this.meta = meta;
  }

  resize(width, height) {
    const { canvas, gl } = this;
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    return gl.drawingBufferWidth === width && gl.drawingBufferHeight === height;
  }

  // form: false keeps the cloud swirling for ever (used behind the start screen)
  // covered: share of the canvas height hidden at the bottom (preview only)
  draw(time, { zoom = true, charSize = 1, form = true, covered = 0 } = {}) {
    const { gl, u, canvas } = this;
    const aspect = canvas.width / canvas.height;
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if (!this.count) return;
    const cam = cameraAt(form ? time : Math.min(time, 5), { aspect, meta: this.meta, zoom });
    gl.uniform1f(u.time, time);
    gl.uniform1f(u.aspect, aspect);
    gl.uniform1f(u.fit, cam.fit);
    gl.uniform1f(u.zoom, cam.zoom);
    gl.uniform1f(u.char, charSize);
    gl.uniform1f(u.cloudH, charSize * Math.sqrt((3.6 * aspect) / (0.7 * this.count)));
    gl.uniform1f(u.form, form ? 1 : 0);
    gl.uniform1f(u.fade, cam.fade);
    gl.uniform3f(u.tilt, cam.roll, cam.yaw, cam.pitch);
    gl.uniform2f(u.focus, cam.focus[0], cam.focus[1]);
    gl.uniform2f(u.place, covered ? Math.min(1, (0.97 * (1 - covered)) / cam.fit) : 1, covered);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.count);
  }

  dispose() {
    this.gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
}
