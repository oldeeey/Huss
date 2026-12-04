// Draws the thumbnail template the way Photoshop composites it: layers bottom to top with their blend modes,
// masks, clipped adjustments (Hue/Saturation, Levels) and pass-through groups; text layers are drawn again from
// their words and font with their layer styles (drop shadow, outer glow, gradient overlay, inner shadow, inner
// glow, colour overlay, stroke), so the words can change. `edits` (per layer id) move, scale, fade, hide and
// recolour layers; nothing in the model itself changes.

const BLEND = {
  normal: 'source-over', 'pass through': 'source-over', multiply: 'multiply', screen: 'screen', overlay: 'overlay',
  'soft light': 'soft-light', 'hard light': 'hard-light', 'color dodge': 'color-dodge', 'color burn': 'color-burn',
  darken: 'darken', lighten: 'lighten', difference: 'difference', exclusion: 'exclusion', hue: 'hue',
  saturation: 'saturation', color: 'color', luminosity: 'luminosity', 'linear dodge': 'lighter',
};
export const blendOf = (b) => BLEND[b] || 'source-over';

const canvas = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };

/* ---------- colour helpers ---------- */
export function rgbToHsl([r, g, b]) {
  r /= 255; g /= 255; b /= 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2, d = mx - mn;
  if (!d) return [0, 0, l];
  const s = d / (1 - Math.abs(2 * l - 1));
  const h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [(h * 60 + 360) % 360, s, l];
}
export function hslToRgb([h, s, l]) {
  const c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = l - c / 2;
  const [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return [(r + m) * 255, (g + m) * 255, (b + m) * 255].map((v) => Math.round(Math.max(0, Math.min(255, v))));
}
export const hexToRgb = (hex) => { const n = parseInt(String(hex).slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; };
export const rgbToHex = (c) => '#' + c.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');
const css = (c, a = 1) => `rgba(${c[0]},${c[1]},${c[2]},${a})`;

/**
 * The colour change that turns the template's design colour into another: hue turned by the difference, saturation
 * moved by it, lightness kept (as the After Effects "Accent Hue" does). Returns colour -> colour.
 */
export function accentShift(design, accent) {
  if (!accent) return (c) => c;
  const d = rgbToHsl(design), a = rgbToHsl(accent);
  const dh = a[0] - d[0], ds = a[1] - d[1];
  // greys (white letters, black shadows) stay as they are: only colours turn
  return (c) => { const h = rgbToHsl(c); if (h[1] < 0.05) return c; return hslToRgb([(h[0] + dh + 360) % 360, Math.max(0, Math.min(1, h[1] + ds)), h[2]]); };
}

/* ---------- pixel adjustments (on a layer's own pixels) ---------- */
// Photoshop's Hue/Saturation (master): hue turned, then each channel pushed away from (or toward) the pixel's grey
// (max + min) / 2: by 1 / (1 - s) - 1 for more saturation, by s for less; then lightness toward white or black.
function hueSat(img, { hue = 0, saturation = 0, lightness = 0 }) {
  const d = img.data, v = saturation / 100, lt = lightness / 100;
  const k = v > 0 ? (v >= 0.99 ? 99 : 1 / (1 - v) - 1) : v;
  for (let i = 0; i < d.length; i += 4) {
    if (!d[i + 3]) continue;
    let c = [d[i], d[i + 1], d[i + 2]];
    if (hue) { const h = rgbToHsl(c); h[0] = (h[0] + hue + 360) % 360; c = hslToRgb(h); }
    if (k) { const g = (Math.max(c[0], c[1], c[2]) + Math.min(c[0], c[1], c[2])) / 2; c = c.map((x) => x + (x - g) * k); }
    if (lt > 0) c = c.map((x) => x + (255 - x) * lt); else if (lt < 0) c = c.map((x) => x * (1 + lt));
    d[i] = c[0]; d[i + 1] = c[1]; d[i + 2] = c[2];
  }
}
function levels(img, { inBlack = 0, inWhite = 255, gamma = 1, outBlack = 0, outWhite = 255 }) {
  const lut = new Uint8ClampedArray(256), g = 1 / Math.max(0.01, gamma);
  for (let v = 0; v < 256; v++) lut[v] = outBlack + (outWhite - outBlack) * Math.pow(Math.max(0, Math.min(1, (v - inBlack) / Math.max(1, inWhite - inBlack))), g);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) { d[i] = lut[d[i]]; d[i + 1] = lut[d[i + 1]]; d[i + 2] = lut[d[i + 2]]; }
}
// Curves: the red, green and blue tables first, then the composite one over all three (as Photoshop applies them)
function curves(img, { rgb, r, g, b }) {
  const id = (t) => t || null, tr = id(r), tg = id(g), tb = id(b), all = id(rgb);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    let R = d[i], G = d[i + 1], B = d[i + 2];
    if (tr) R = tr[R]; if (tg) G = tg[G]; if (tb) B = tb[B];
    if (all) { R = all[R]; G = all[G]; B = all[B]; }
    d[i] = R; d[i + 1] = G; d[i + 2] = B;
  }
}
// Color Balance, as GIMP rebuilt Photoshop's: each tone range weighted by the pixel's lightness, shifted along
// cyan-red, magenta-green and yellow-blue (-100..100), then (optionally) the pixel's own lightness put back
function balance(img, { shadows, midtones, highlights, keepLight }) {
  const a = 0.25, b = 0.333, scale = 0.7, cl = (v) => Math.max(0, Math.min(1, v));
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    if (!d[i + 3]) continue;
    const c = [d[i], d[i + 1], d[i + 2]];
    const l = (Math.max(...c) + Math.min(...c)) / 510;
    const ws = cl((l - b) / -a + 0.5) * scale, wm = cl((l - b) / a + 0.5) * cl((l + b - 1) / -a + 0.5) * scale, wh = cl((l + b - 1) / a + 0.5) * scale;
    let n = c.map((v, k) => cl(v / 255 + (shadows[k] * ws + midtones[k] * wm + highlights[k] * wh) / 100) * 255);
    if (keepLight) { const h = rgbToHsl(n); h[2] = l; n = hslToRgb(h); }
    d[i] = n[0]; d[i + 1] = n[1]; d[i + 2] = n[2];
  }
}
export const isAdjustment = (L) => L.kind === 'hue' || L.kind === 'levels' || L.kind === 'curves' || L.kind === 'balance';
// one adjustment on an ImageData, its own opacity mixed back over the pixels before it
function adjustImage(img, L, e) {
  const op = (e.opacity ?? L.opacity ?? 1);
  const before = op < 0.999 ? img.data.slice() : null;
  if (L.kind === 'hue') hueSat(img, { hue: e.hue ?? L.hue, saturation: e.saturation ?? L.saturation, lightness: e.lightness ?? L.lightness });
  else if (L.kind === 'levels') levels(img, { ...L, gamma: e.gamma ?? L.gamma });
  else if (L.kind === 'curves') curves(img, L);
  else if (L.kind === 'balance') balance(img, L);
  if (before) { const d = img.data; for (let i = 0; i < d.length; i++) if ((i & 3) !== 3) d[i] = before[i] + (d[i] - before[i]) * op; }
}
function adjust(cv, L, e) {
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  const img = ctx.getImageData(0, 0, cv.width, cv.height);
  adjustImage(img, L, e);
  ctx.putImageData(img, 0, 0);
}

/* ---------- adjustments over the whole picture, on the GPU ---------- */
// An adjustment that is not clipped changes everything under it, so it has to run again whenever anything below
// moves. Running it over 2 million pixels in JavaScript took ~110 ms each (a drag felt stuck). Instead, a run of
// such adjustments becomes one colour table (a 33×33×33 cube, the same functions run on every grid colour, made
// once), and WebGL looks every pixel up in it.
const LUT_N = 33;
function lutFor(run, edits) {
  const n = LUT_N, img = new ImageData(n * n, n);
  const d = img.data;
  for (let b = 0; b < n; b++) for (let g = 0; g < n; g++) for (let r = 0; r < n; r++) {
    const i = ((b * n + g) * n + r) * 4;
    d[i] = Math.round(r * 255 / (n - 1)); d[i + 1] = Math.round(g * 255 / (n - 1)); d[i + 2] = Math.round(b * 255 / (n - 1)); d[i + 3] = 255;
  }
  for (const L of run) adjustImage(img, L, edits[L.id] || {});
  return d;
}
let gpu; // { gl, canvas, prog, src, lut, w, h } or null where WebGL2 is missing
function gpuLut() {
  if (gpu !== undefined) return gpu;
  try {
    const cv = document.createElement('canvas');
    const gl = cv.getContext('webgl2', { premultipliedAlpha: false, preserveDrawingBuffer: true, antialias: false });
    if (!gl) return (gpu = null);
    const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; };
    const prog = gl.createProgram();
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, `#version 300 es
      in vec2 p; out vec2 uv;
      void main() { uv = vec2(p.x * .5 + .5, .5 - p.y * .5); gl_Position = vec4(p, 0., 1.); }`));
    gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, `#version 300 es
      precision highp float; precision highp sampler3D;
      uniform sampler2D src; uniform sampler3D lut; in vec2 uv; out vec4 o;
      void main() {
        vec4 c = texture(src, uv);
        float n = ${LUT_N}.;
        vec3 at = c.rgb * ((n - 1.) / n) + .5 / n; // grid colours sit in the middle of their cells
        o = vec4(texture(lut, at).rgb, c.a);
      }`));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
    gl.useProgram(prog);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, 'p');
    gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    const tex = (unit, target) => { const t = gl.createTexture(); gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(target, t);
      for (const k of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) gl.texParameteri(target, k, gl.CLAMP_TO_EDGE);
      gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, target === gl.TEXTURE_3D ? gl.LINEAR : gl.NEAREST);
      gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, target === gl.TEXTURE_3D ? gl.LINEAR : gl.NEAREST); return t; };
    const src = tex(0, gl.TEXTURE_2D), lut = tex(1, gl.TEXTURE_3D);
    gl.uniform1i(gl.getUniformLocation(prog, 'src'), 0);
    gl.uniform1i(gl.getUniformLocation(prog, 'lut'), 1);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    return (gpu = { gl, canvas: cv, src, lut, lutKey: '' });
  } catch (err) { console.warn('thumbnail adjustments stay on the CPU:', err.message); return (gpu = null); }
}
/** Applies a run of whole-picture adjustments to ctx's canvas; key says when the table must be made again. */
function adjustAll(ctx, run, edits, key) {
  const G = gpuLut(), cv = ctx.canvas;
  if (!G) { for (const L of run) adjust(cv, L, edits[L.id] || {}); return; }
  const { gl } = G, n = LUT_N;
  if (G.lutKey !== key) {
    gl.activeTexture(gl.TEXTURE1);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA8, n, n, n, 0, gl.RGBA, gl.UNSIGNED_BYTE, lutFor(run, edits));
    G.lutKey = key;
  }
  if (G.canvas.width !== cv.width || G.canvas.height !== cv.height) { G.canvas.width = cv.width; G.canvas.height = cv.height; }
  gl.viewport(0, 0, cv.width, cv.height);
  gl.activeTexture(gl.TEXTURE0);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, cv);
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'copy';
  ctx.drawImage(G.canvas, 0, 0);
  ctx.restore();
}

/* ---------- text with its layer styles ---------- */
// Photoshop's "size" of a soft effect reaches about this far; a Gaussian blur of size/k spreads about as far
// (k measured against the template's own picture; window.__thumbTune can override it while measuring)
const tune = (k, d) => (globalThis.__thumbTune && globalThis.__thumbTune[k] != null ? globalThis.__thumbTune[k] : d);
const sigmaOf = (size, kind = 'shadow') => Math.max(0, size) / tune(kind, 2.3);
// a glow's "range": its strength is stretched so the part nearest the shape stays full (50% = twice as strong)
function ranged(cv, range) {
  const r = Math.max(0.05, Math.min(1, range ?? 0.5));
  if (r >= 0.999) return cv;
  const g = cv.getContext('2d', { willReadFrequently: true }), d = g.getImageData(0, 0, cv.width, cv.height);
  for (let i = 3; i < d.data.length; i += 4) d.data[i] = Math.min(255, d.data[i] / r);
  g.putImageData(d, 0, 0);
  return cv;
}
function tinted(shape, color, alpha = 1) {
  const c = canvas(shape.width, shape.height), g = c.getContext('2d');
  g.drawImage(shape, 0, 0);
  g.globalCompositeOperation = 'source-in';
  g.fillStyle = css(color, alpha);
  g.fillRect(0, 0, c.width, c.height);
  return c;
}
function blurred(src, sigma, dx = 0, dy = 0) {
  const c = canvas(src.width, src.height), g = c.getContext('2d');
  if (sigma > 0.01) g.filter = `blur(${sigma}px)`;
  g.drawImage(src, dx, dy);
  return c;
}
function inverted(shape) {
  const c = canvas(shape.width, shape.height), g = c.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
  g.globalCompositeOperation = 'destination-out';
  g.drawImage(shape, 0, 0);
  return c;
}
const offsetOf = (angle, distance) => [-Math.cos((angle * Math.PI) / 180) * distance, Math.sin((angle * Math.PI) / 180) * distance];


/** The glyph box of drawn text on a canvas (alpha > 8). */
function alphaBox(cv) {
  const d = cv.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, cv.width, cv.height).data;
  let x0 = cv.width, y0 = cv.height, x1 = -1, y1 = -1;
  for (let y = 0; y < cv.height; y++) for (let x = 0, i = y * cv.width * 4 + 3; x < cv.width; x++, i += 4) if (d[i] > 8) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  return x1 < 0 ? null : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

/* ---------- text ---------- */
const textOf = (L, e) => { const t = e.text ?? L.text; return L.caps ? t.toUpperCase() : t; };
const fontOf = (L, family) => `${L.size}px "${family}"`;
// where the layer's words sit in the picture: Photoshop's text transform, then the layer's own size (not its move)
const textMatrix = (L, e) => new DOMMatrix(L.transform || [1, 0, 0, 1, 0, 0]).scale(e.scale ?? 1);
let measurer = null;
/** The box of a text layer's letters in the picture (before it is moved), from the font's own measurements. */
export function textBox(L, e, family) {
  measurer ||= canvas(1, 1).getContext('2d');
  measurer.font = fontOf(L, family);
  measurer.letterSpacing = L.tracking ? `${(L.tracking / 1000) * L.size}px` : '0px';
  const m = measurer.measureText(textOf(L, e)), M = textMatrix(L, e);
  const pts = [[-m.actualBoundingBoxLeft, -m.actualBoundingBoxAscent], [m.actualBoundingBoxRight, -m.actualBoundingBoxAscent],
    [-m.actualBoundingBoxLeft, m.actualBoundingBoxDescent], [m.actualBoundingBoxRight, m.actualBoundingBoxDescent]].map(([x, y]) => M.transformPoint(new DOMPoint(x, y)));
  const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
  return { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
}
/** A long name made to fit: the layer's size is lowered until its words are no wider than e.fitW (px). */
export function fitted(L, e, family) {
  if (!(e.fitW > 0)) return e;
  const b = textBox(L, { ...e, scale: e.scale ?? 1 }, family);
  return b.w > e.fitW ? { ...e, scale: (e.scale ?? 1) * (e.fitW / b.w) } : e;
}
/** The words as white shapes on a canvas covering `region` of the picture. */
export function textShape(L, e, family, region) {
  const c = canvas(region.w, region.h), g = c.getContext('2d');
  g.setTransform(new DOMMatrix().translate(-region.x, -region.y).multiply(textMatrix(L, e)));
  g.font = fontOf(L, family);
  g.textBaseline = 'alphabetic';
  if (L.tracking) g.letterSpacing = `${(L.tracking / 1000) * L.size}px`;
  g.fillStyle = '#fff';
  g.fillText(textOf(L, e), 0, 0);
  return c;
}

/**
 * A text layer with its styles. Only the area around the letters is worked on (the words plus how far the
 * shadows and glows reach), which keeps it quick. Returns { canvas, x, y, box }. shift turns colours to the accent.
 */
function drawText(L, e, family, shift) {
  // e.fx: a title style chosen in the editor in place of the PSD's own (same shape of settings)
  const fx = e.fx || L.effects || {}, sc = e.scale ?? 1;
  const box = textBox(L, e, family);
  let reach = 4;
  for (const k of ['dropShadow', 'outerGlow', 'stroke']) for (const f of fx[k] || []) reach = Math.max(reach, ((f.size || 0) * 1.25 + (f.distance || 0)) * sc);
  const region = { x: Math.floor(box.x - reach), y: Math.floor(box.y - reach), w: Math.ceil(box.w + reach * 2) + 2, h: Math.ceil(box.h + reach * 2) + 2 };
  const W = region.w, H = region.h;
  const shape = textShape(L, e, family, region);
  const out = canvas(W, H), o = out.getContext('2d');
  const put = (img, blend, opacity) => { o.globalCompositeOperation = blendOf(blend); o.globalAlpha = opacity ?? 1; o.drawImage(img, 0, 0); o.globalAlpha = 1; o.globalCompositeOperation = 'source-over'; };
  // below the letters: drop shadows, then outer glows
  for (const ds of fx.dropShadow || []) { const [dx, dy] = offsetOf(ds.angle, ds.distance * sc); put(tinted(blurred(shape, sigmaOf(ds.size * sc), dx, dy), shift(ds.color)), ds.blend, ds.opacity); }
  for (const og of fx.outerGlow || []) put(tinted(ranged(blurred(shape, sigmaOf(og.size * sc, 'glow')), og.range), shift(og.color)), og.blend, og.opacity);
  // the letters: their fill, then colour and gradient overlays, all inside the shape
  const body = canvas(W, H), bctx = body.getContext('2d');
  bctx.drawImage(tinted(shape, e.color ? hexToRgb(e.color) : shift(L.color)), 0, 0);
  const over = (img, blend, opacity) => { bctx.globalCompositeOperation = blendOf(blend); bctx.globalAlpha = opacity ?? 1; bctx.drawImage(img, 0, 0); bctx.globalAlpha = 1; bctx.globalCompositeOperation = 'source-over'; };
  for (const sf of fx.solidFill || []) over(tinted(shape, shift(sf.color)), sf.blend, sf.opacity);
  const gb = { x: box.x - region.x, y: box.y - region.y, w: box.w, h: box.h };
  for (const go of fx.gradientOverlay || []) {
    // the gradient runs along its angle across the letters' box, scaled and nudged as in the style
    const ang = (go.angle * Math.PI) / 180, ux = Math.cos(ang), uy = -Math.sin(ang);
    const half = ((Math.abs(ux) * gb.w + Math.abs(uy) * gb.h) / 2) * (go.scale || 1);
    const cx = gb.x + gb.w / 2 + (go.offset?.x || 0) * gb.w, cy = gb.y + gb.h / 2 + (go.offset?.y || 0) * gb.h;
    const gr = bctx.createLinearGradient(cx - ux * half, cy - uy * half, cx + ux * half, cy + uy * half);
    const stops = go.reverse ? go.stops.map((s) => ({ ...s, at: 1 - s.at })) : go.stops;
    for (const s of stops) gr.addColorStop(Math.max(0, Math.min(1, s.at)), css(shift(s.color)));
    const g = canvas(W, H), gc = g.getContext('2d');
    gc.fillStyle = gr; gc.fillRect(0, 0, W, H);
    gc.globalCompositeOperation = 'destination-in'; gc.drawImage(shape, 0, 0);
    over(g, go.blend, go.opacity);
  }
  // inside the edges: inner glows (from the edge) and inner shadows
  const inv = (fx.innerGlow || fx.innerShadow) ? inverted(shape) : null;
  for (const ig of fx.innerGlow || []) {
    const g = tinted(ranged(blurred(inv, sigmaOf(ig.size * sc, 'glow')), ig.range), shift(ig.color));
    const gc = g.getContext('2d'); gc.globalCompositeOperation = 'destination-in'; gc.drawImage(shape, 0, 0);
    over(g, ig.blend, ig.opacity);
  }
  for (const is of fx.innerShadow || []) {
    const [dx, dy] = offsetOf(is.angle, is.distance * sc);
    const g = tinted(blurred(inv, sigmaOf(is.size * sc), dx, dy), shift(is.color));
    const gc = g.getContext('2d'); gc.globalCompositeOperation = 'destination-in'; gc.drawImage(shape, 0, 0);
    over(g, is.blend, is.opacity);
  }
  put(body, 'normal', 1);
  for (const st of fx.stroke || []) {
    const ring = canvas(W, H), rc = ring.getContext('2d'), r = st.size * sc;
    for (let k = 0; k < 24; k++) { const t = (k / 24) * Math.PI * 2; rc.drawImage(shape, Math.cos(t) * r, Math.sin(t) * r); }
    if (st.position !== 'outside') { rc.globalCompositeOperation = 'destination-out'; rc.drawImage(shape, 0, 0); }
    put(tinted(ring, shift(st.color)), st.blend, st.opacity);
  }
  return { canvas: out, x: region.x, y: region.y, box };
}

/* ---------- pictures ---------- */
// where a picture layer sits: its own rectangle (a replaced one fills the frame), scaled about its middle
function pictureRect(L, res, e, W, H) {
  const own = res.replace?.get(L.id);
  const img = own ? { x: 0, y: 0, w: W, h: H } : L.image;
  if (!img) return null;
  const s = e.scale ?? 1, cx = img.x + img.w / 2, cy = img.y + img.h / 2;
  return { img, s, x: (e.x || 0) + cx - (img.w / 2) * s, y: (e.y || 0) + cy - (img.h / 2) * s, w: img.w * s, h: img.h * s, tx: (e.x || 0) + cx - cx * s, ty: (e.y || 0) + cy - cy * s };
}
// region: the part of the picture the canvas covers ({ x, y, w, h }; the whole frame when left out)
function pictureCanvas(L, res, e, W, H, region = { x: 0, y: 0, w: W, h: H }) {
  const c = canvas(region.w, region.h), g = c.getContext('2d');
  const own = res.replace?.get(L.id), r = pictureRect(L, res, e, W, H);
  const src = own || (L.image && res.images.get(L.image.file));
  if (!src || !r) return c;
  const at = new DOMMatrix().translate(-region.x, -region.y);
  // mirrored (e.flip) about its own middle; blurred (e.blur, px) as a lens would
  const M = e.flip ? new DOMMatrix([-r.s, 0, 0, r.s, (e.x || 0) + (r.img.x + r.img.w / 2) * (1 + r.s), r.ty]) : new DOMMatrix([r.s, 0, 0, r.s, r.tx, r.ty]);
  g.setTransform(at.multiply(M));
  if (e.blur > 0.05) g.filter = `blur(${e.blur}px)`;
  if (own && own.cover) {
    // a replaced picture fills the frame, centred (any size)
    const k = Math.max(W / own.width, H / own.height);
    g.drawImage(own, (W - own.width * k) / 2, (H - own.height * k) / 2, own.width * k, own.height * k);
  } else g.drawImage(src, r.img.x, r.img.y, r.img.w, r.img.h);
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.filter = 'none';
  // the layer's own mask moves with it; outside its rectangle the layer's default (white shows, black hides).
  // A mask made by the editor (res.maskFor) is put on later, over the kept picture (see Compositor.unit).
  if (L.mask && res.images.get(L.mask.file) && !e.noMask && !res.maskFor?.(L)) {
    const m = canvas(region.w, region.h), mc = m.getContext('2d');
    mc.setTransform(at.multiply(new DOMMatrix([r.s, 0, 0, r.s, r.tx, r.ty])));
    mc.fillStyle = L.mask.outside >= 128 ? '#fff' : 'rgba(0,0,0,0)';
    mc.fillRect(-W, -H, W * 3, H * 3);
    mc.clearRect(L.mask.x, L.mask.y, L.mask.w, L.mask.h);
    mc.drawImage(res.maskAlpha(L.mask.file), L.mask.x, L.mask.y, L.mask.w, L.mask.h);
    g.globalCompositeOperation = 'destination-in';
    g.drawImage(m, 0, 0);
  }
  return c;
}
/**
 * A picture's outline, glow and shadow, the "pop" thumbnails use around a character: e.shadow { amount, size, drop },
 * e.glow { amount, size, color }, e.outline { size, color } (colours as hex). Drawn around its shape, under it.
 */
function pictureFx(c, e) {
  const sh = e.shadow, gl = e.glow, ol = e.outline;
  if (!(sh?.amount > 0) && !(gl?.amount > 0) && !(ol?.size > 0)) return c;
  const out = canvas(c.width, c.height), g = out.getContext('2d');
  if (sh?.amount > 0) { g.globalAlpha = Math.min(1, sh.amount); g.drawImage(tinted(blurred(c, Math.max(0.5, sh.size ?? 30) / 2.3, 0, sh.drop ?? 12), [0, 0, 0]), 0, 0); }
  if (gl?.amount > 0) {
    const glow = tinted(blurred(c, Math.max(0.5, gl.size ?? 40) / 2.3), hexToRgb(gl.color || '#ffffff'));
    // more than 100 % is drawn twice: a glow that reads at thumbnail size
    for (let k = gl.amount; k > 0; k -= 1) { g.globalAlpha = Math.min(1, k); g.drawImage(glow, 0, 0); }
  }
  g.globalAlpha = 1;
  if (ol?.size > 0) {
    const ring = canvas(c.width, c.height), rc = ring.getContext('2d'), r = ol.size;
    for (let k = 0; k < 24; k++) { const t = (k / 24) * Math.PI * 2; rc.drawImage(c, Math.cos(t) * r, Math.sin(t) * r); }
    for (let k = 0; k < 12; k++) { const t = (k / 12) * Math.PI * 2 + 0.13; rc.drawImage(c, Math.cos(t) * r * 0.5, Math.sin(t) * r * 0.5); }
    g.drawImage(tinted(ring, hexToRgb(ol.color || '#ffffff')), 0, 0);
  }
  g.drawImage(c, 0, 0);
  return out;
}
// a canvas read back with getImageData lives in memory; a fresh copy goes back to the GPU, so drawing it every frame is cheap
function onGpu(c) { const d = canvas(c.width, c.height); d.getContext('2d').drawImage(c, 0, 0); return d; }
// a copy of a picture with a full-frame alpha mask put on it
function withMask(c, mask) {
  const d = canvas(c.width, c.height), g = d.getContext('2d');
  g.drawImage(c, 0, 0);
  g.globalCompositeOperation = 'destination-in';
  g.drawImage(mask, 0, 0, c.width, c.height);
  return d;
}

/* ---------- the compositor ---------- */
/**
 * Draws the template. Each layer (with the adjustments and layers clipped to it) is drawn once and kept until its
 * own settings change; moving a layer only moves its kept picture, so dragging and sliders stay quick.
 * res: { images, fontFamily(L), maskAlpha(file), replace: Map(id -> picture), maskFor(L) -> canvas|null, keyOf(L) }.
 */
export class Compositor {
  constructor(model, res) { this.model = model; this.res = res; this.units = new Map(); this.W = model.width; this.H = model.height; }
  /** Forget a layer's kept picture (its source changed), or all of them. */
  invalidate(id) { if (id) this.units.delete(id); else this.units.clear(); }

  unit(L, clipped, edits, shift, accentKey) {
    const e = edits[L.id] || {};
    // the move is left out of the kept picture, except where the mask belongs to the picture, not the layer
    const made = this.res.maskFor?.(L) || null, fixed = !!made;
    const e0 = fixed ? e : { ...e, x: 0, y: 0 };
    const sig = JSON.stringify([e0, clipped.map((C) => edits[C.id] || {}), (L.kind === 'text' && (L.effects || L.accent || e0.fx)) || L.kind === 'custom' ? accentKey : '', this.res.keyOf?.(L) || '']);
    const maskSig = made ? this.res.maskKeyOf?.(L) || '' : '';
    const old = this.units.get(L.id);
    if (old && old.sig === sig && old.maskSig === maskSig) return old;
    // the colour work is kept apart from the made mask: moving the character only puts a new mask on
    if (old && old.sig === sig && old.content) {
      const u = { ...old, canvas: withMask(old.content, made), maskSig };
      this.units.set(L.id, u);
      return u;
    }
    const W = this.W, H = this.H;
    let u;
    if (L.kind === 'text') {
      const fam = this.res.fontFamily(L), et = fitted(L, e0, fam);
      const t = drawText(L, et, fam, L.effects || L.accent || e0.fx ? shift : (x) => x);
      u = { canvas: t.canvas, ox: t.x, oy: t.y, bounds: t.box };
    } else if (L.kind === 'custom') {
      // a layer the editor adds (badge, icon, arrow...): it draws itself; { canvas, x, y, box }
      const t = L.draw(e0, shift);
      u = { canvas: t.canvas, ox: t.x, oy: t.y, bounds: t.box };
    } else {
      // Drawn over the picture's whole scaled area (plus room for its glow and outline), not just the frame: a part
      // outside the frame at home shows when the layer is moved (a zoomed character's head was cut off flat).
      // A layer whose mask belongs to the frame is drawn over the frame where it stands.
      const r = pictureRect(L, this.res, e0, W, H);
      const pad = Math.ceil(Math.max(e0.outline?.size || 0, (e0.glow?.amount > 0 ? e0.glow.size * 1.4 : 0), (e0.shadow?.amount > 0 ? e0.shadow.size * 1.4 + (e0.shadow.drop || 0) : 0)));
      let region = { x: 0, y: 0, w: W, h: H };
      if (!fixed && r) {
        const x0 = Math.max(-W, Math.floor(r.x - pad)), y0 = Math.max(-H, Math.floor(r.y - pad));
        const x1 = Math.min(2 * W, Math.ceil(r.x + r.w + pad)), y1 = Math.min(2 * H, Math.ceil(r.y + r.h + pad));
        if (x1 > x0 && y1 > y0) region = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
      }
      u = { canvas: pictureCanvas(L, this.res, e0, W, H, region), ox: region.x, oy: region.y, bounds: r && { x: r.x, y: r.y, w: r.w, h: r.h } };
    }
    let read = false;
    for (const C of clipped) {
      const ce = edits[C.id] || {};
      if (ce.hidden ?? C.hidden) continue;
      if (isAdjustment(C)) { adjust(u.canvas, C, ce); read = true; continue; }
      if (C.kind === 'adjust-unsupported' || C.kind === 'group') continue;
      const cc = C.kind === 'text' ? drawText(C, ce, this.res.fontFamily(C), (x) => x) : { canvas: pictureCanvas(C, this.res, ce, W, H), x: 0, y: 0 };
      const g = u.canvas.getContext('2d');
      g.globalAlpha = ce.opacity ?? C.opacity ?? 1;
      g.globalCompositeOperation = 'source-atop';
      g.drawImage(cc.canvas, cc.x - u.ox, cc.y - u.oy);
      g.globalAlpha = 1; g.globalCompositeOperation = 'source-over';
    }
    if (read) u.canvas = onGpu(u.canvas);
    if (L.kind !== 'text' && L.kind !== 'custom') u.canvas = pictureFx(u.canvas, e0);
    if (made) { u.content = u.canvas; u.canvas = withMask(u.content, made); }
    u.sig = sig; u.maskSig = maskSig; u.fixed = fixed;
    this.units.set(L.id, u);
    return u;
  }

  // extras: layers the editor adds, drawn over the template's own (top of the list last)
  render(ctx, edits = {}, { accent = null, design = [239, 131, 156], extras = [] } = {}) {
    const shift = accentShift(design, accent);
    ctx.save();
    ctx.clearRect(0, 0, this.W, this.H);
    this.drawList(ctx, this.model.layers, edits, shift, accent ? accent.join(',') : '');
    if (extras.length) this.drawList(ctx, extras, edits, shift, accent ? accent.join(',') : '');
    ctx.restore();
  }

  drawList(ctx, list, edits, shift, accentKey) {
    for (let i = 0; i < list.length; i++) {
      const L = list[i], e = edits[L.id] || {};
      const clipped = [];
      while (list[i + 1] && list[i + 1].clip) clipped.push(list[++i]);
      if (e.hidden ?? L.hidden) continue;
      const opacity = e.opacity ?? L.opacity ?? 1;
      if (L.kind === 'group') {
        if (opacity >= 0.999 && L.blend === 'pass through') { this.drawList(ctx, L.children, edits, shift, accentKey); continue; }
        const g = canvas(this.W, this.H);
        this.drawList(g.getContext('2d'), L.children, edits, shift, accentKey);
        ctx.globalAlpha = opacity; ctx.globalCompositeOperation = blendOf(L.blend); ctx.drawImage(g, 0, 0);
        ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
        continue;
      }
      if (isAdjustment(L)) {
        // not clipped: changes all below. The adjustments that follow one another go together as one colour table.
        const run = [L];
        while (list[i + 1] && isAdjustment(list[i + 1]) && !list[i + 1].clip) {
          const N = list[++i];
          if (!((edits[N.id] || {}).hidden ?? N.hidden)) run.push(N);
        }
        adjustAll(ctx, run, edits, JSON.stringify(run.map((A) => [A.id, edits[A.id] || {}])));
        continue;
      }
      if (L.kind === 'adjust-unsupported') continue;
      const u = this.unit(L, clipped, edits, shift, accentKey);
      ctx.globalAlpha = opacity;
      ctx.globalCompositeOperation = blendOf(L.blend);
      ctx.drawImage(u.canvas, u.ox + (u.fixed ? 0 : e.x || 0), u.oy + (u.fixed ? 0 : e.y || 0));
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
    }
  }

  /** Where a layer is on the picture (for picking it with the mouse and outlining it). */
  bounds(L, edits) {
    const e = edits[L.id] || {};
    const u = this.units.get(L.id);
    let b = u?.bounds;
    if (!b) b = L.kind === 'text' ? textBox(L, fitted(L, { ...e, x: 0, y: 0 }, this.res.fontFamily(L)), this.res.fontFamily(L)) : L.kind === 'custom' ? null : pictureRect(L, this.res, { ...e, x: 0, y: 0 }, this.W, this.H);
    if (!b) return null;
    const fixed = u?.fixed;
    return { x: b.x + (fixed ? 0 : e.x || 0), y: b.y + (fixed ? 0 : e.y || 0), w: b.w, h: b.h };
  }
}

/** One-off drawing of the template (no kept pictures). */
export function composite(ctx, model, res, edits = {}, opts = {}) { new Compositor(model, res).render(ctx, edits, opts); }
