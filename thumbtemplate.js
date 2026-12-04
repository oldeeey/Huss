// The thumbnail template (Spotlight Template.psd), read with ag-psd and turned into what the editor draws:
// a list of layers (bottom first) with their settings, and each layer's pixels as a PNG in a cache folder.
// Text layers keep their words, font and effects so they can be drawn again with new text. Smart objects,
// the gradient fill and pixel layers come as Photoshop rendered them (filters included).
// The PSD is only read; the cache is made again whenever the PSD changes (size or date).
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

// One template per game. A League skin uses the Spotlight template, a Deadlock skin the Deadlock one.
const TEMPLATES_DIR = require('./localpaths').TEMPLATES;
const GAMES = {
  league: {
    psd: process.env.SKINSHOT_THUMB_PSD || path.join(TEMPLATES_DIR, 'Spotlight Template', 'Spotlight Template.psd'),
    bundled: path.join(__dirname, 'templates', 'thumbnail'),
  },
  deadlock: {
    psd: process.env.SKINSHOT_THUMB_PSD_DEADLOCK || path.join(TEMPLATES_DIR, 'Deadlock Template', 'Deadlock Thumbnail Template.psd'),
    bundled: path.join(__dirname, 'templates', 'thumbnail-deadlock'),
  },
};
const gameOf = (g) => (GAMES[g] ? g : 'league');
const PSD = GAMES.league.psd;
const CACHE_ROOT = path.join(process.env.LOCALAPPDATA || require('os').tmpdir(), 'SkinShot Studio', 'thumb');
// The template as the app ships it (GAMES[g].bundled): the layers already read out of the PSD (model.json and its
// pictures). PCs without the PSD use this. On a PC with the PSD, every new version of it is copied there, so the app
// folder always carries the latest template when it is shared. Font files put in templates/fonts are found too.
const FONTS = path.join(__dirname, 'templates', 'fonts');

/* ---------- a small PNG writer (RGBA, 8 bit) ---------- */
const CRC = (() => { const t = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; } return t; })();
function crc32(buf) { let c = -1; for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; }
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(width, height, rgba) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) { raw[y * (width * 4 + 1)] = 0; Buffer.from(rgba.buffer, rgba.byteOffset + y * width * 4, width * 4).copy(raw, y * (width * 4 + 1) + 1); }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 4 })), chunk('IEND', Buffer.alloc(0))]);
}

/** Cuts an image to the document (a placed layer can reach far outside it). Returns { x, y, w, h, data } or null. */
function cropToDoc(img, left, top, W, H) {
  if (!img || !img.width || !img.height) return null;
  const x0 = Math.max(0, left), y0 = Math.max(0, top), x1 = Math.min(W, left + img.width), y1 = Math.min(H, top + img.height);
  if (x1 <= x0 || y1 <= y0) return null;
  const w = x1 - x0, h = y1 - y0, out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const s = ((y + y0 - top) * img.width + (x0 - left)) * 4;
    out.set(img.data.subarray(s, s + w * 4), y * w * 4);
  }
  return { x: x0, y: y0, w, h, data: out };
}
// a mask as a grey image in the red channel of an RGBA PNG (alpha 255), plus the value outside it
function maskImage(m, W, H) {
  if (!m || !m.imageData || m.disabled) return null;
  const c = cropToDoc(m.imageData, m.left, m.top, W, H);
  if (!c) return null;
  for (let i = 0; i < c.data.length; i += 4) { const v = c.data[i]; c.data[i + 1] = v; c.data[i + 2] = v; c.data[i + 3] = 255; }
  return c;
}

const rgb = (c) => (c ? [Math.round(c.r), Math.round(c.g), Math.round(c.b)] : null);
const px = (v) => (v && typeof v === 'object' ? v.value : v) || 0;
// the layer styles the editor draws, in plain numbers (only the enabled ones)
function effectsOf(fx) {
  if (!fx || fx.disabled) return null;
  const on = (x) => (Array.isArray(x) ? x : x ? [x] : []).filter((e) => e && e.enabled);
  const out = {};
  const shadow = (e) => ({ color: rgb(e.color), opacity: e.opacity, blend: e.blendMode, angle: e.angle, distance: px(e.distance), size: px(e.size), choke: px(e.choke) });
  if (on(fx.dropShadow).length) out.dropShadow = on(fx.dropShadow).map(shadow);
  if (on(fx.innerShadow).length) out.innerShadow = on(fx.innerShadow).map(shadow);
  if (on(fx.outerGlow).length) out.outerGlow = on(fx.outerGlow).map((e) => ({ color: rgb(e.color), opacity: e.opacity, blend: e.blendMode, size: px(e.size), choke: px(e.choke), range: e.range ?? 0.5 }));
  if (on(fx.innerGlow).length) out.innerGlow = on(fx.innerGlow).map((e) => ({ color: rgb(e.color), opacity: e.opacity, blend: e.blendMode, size: px(e.size), choke: px(e.choke), source: e.source, range: e.range ?? 0.5 }));
  if (on(fx.solidFill).length) out.solidFill = on(fx.solidFill).map((e) => ({ color: rgb(e.color), opacity: e.opacity, blend: e.blendMode }));
  if (on(fx.gradientOverlay).length) out.gradientOverlay = on(fx.gradientOverlay).map((e) => ({
    opacity: e.opacity, blend: e.blendMode, angle: e.angle, type: e.type, reverse: e.reverse, scale: e.scale ?? 1, offset: e.offset || { x: 0, y: 0 },
    stops: (e.gradient?.colorStops || []).map((s) => ({ at: s.location, color: rgb(s.color) })),
    alpha: (e.gradient?.opacityStops || []).map((s) => ({ at: s.location, opacity: s.opacity })),
  }));
  if (on(fx.stroke).length) out.stroke = on(fx.stroke).map((e) => ({ color: rgb(e.color), opacity: e.opacity, size: px(e.size), position: e.position, blend: e.blendMode }));
  return Object.keys(out).length ? out : null;
}

// a Curves point list to a 256-entry table, through Photoshop's smooth (natural cubic) curve
function curveTable(points) {
  const p = (points || []).map((q) => [q.input, q.output]).sort((a, b) => a[0] - b[0]);
  if (p.length < 2) return null;
  const n = p.length, x = p.map((q) => q[0]), y = p.map((q) => q[1]), m = new Array(n).fill(0);
  // second derivatives of a natural spline (tridiagonal solve)
  const u = new Array(n).fill(0);
  for (let i = 1; i < n - 1; i++) {
    const s = (x[i] - x[i - 1]) / (x[i + 1] - x[i - 1]), q = s * m[i - 1] + 2;
    m[i] = (s - 1) / q;
    u[i] = (6 * ((y[i + 1] - y[i]) / (x[i + 1] - x[i]) - (y[i] - y[i - 1]) / (x[i] - x[i - 1])) / (x[i + 1] - x[i - 1]) - s * u[i - 1]) / q;
  }
  for (let i = n - 2; i >= 0; i--) m[i] = m[i] * m[i + 1] + u[i];
  const out = [];
  for (let v = 0; v < 256; v++) {
    if (v <= x[0]) { out.push(Math.round(y[0])); continue; }
    if (v >= x[n - 1]) { out.push(Math.round(y[n - 1])); continue; }
    let k = 0; while (x[k + 1] < v) k++;
    const h = x[k + 1] - x[k], a = (x[k + 1] - v) / h, b = (v - x[k]) / h;
    const val = a * y[k] + b * y[k + 1] + ((a * a * a - a) * m[k] + (b * b * b - b) * m[k + 1]) * h * h / 6;
    out.push(Math.max(0, Math.min(255, Math.round(val))));
  }
  return out;
}

/** Reads a game's template (or the cache of it). Returns { dir, model }. */
const loaded = {}; // game -> { key, dir, model }: read once per run unless the PSD changes
function load(game) {
  game = gameOf(game);
  const { psd: PSD, bundled: BUNDLED } = GAMES[game];
  const CACHE = path.join(CACHE_ROOT, game);
  if (!fs.existsSync(PSD)) {
    if (loaded[game]?.key === 'bundled') return loaded[game];
    const modelFile = path.join(BUNDLED, 'model.json');
    if (!fs.existsSync(modelFile)) throw new Error(`The ${game === 'deadlock' ? 'Deadlock' : 'League'} thumbnail template is missing from the app folder.`);
    return (loaded[game] = { key: 'bundled', dir: BUNDLED, model: JSON.parse(fs.readFileSync(modelFile, 'utf8')) });
  }
  const st = fs.statSync(PSD);
  const key = crypto.createHash('sha1').update(PSD + '|' + st.size + '|' + st.mtimeMs + '|2').digest('hex').slice(0, 12);
  if (loaded[game]?.key === key) return loaded[game];
  const dir = path.join(CACHE, key);
  const modelFile = path.join(dir, 'model.json');
  if (fs.existsSync(modelFile)) { loaded[game] = { key, dir, model: JSON.parse(fs.readFileSync(modelFile, 'utf8')) }; bundle(loaded[game], BUNDLED); return loaded[game]; }

  const { readPsd, initializeCanvas } = require('ag-psd');
  // plain pixel buffers instead of a canvas (there is none in Node, and none is needed)
  initializeCanvas(() => { throw new Error('no canvas here'); }, (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }));
  const psd = readPsd(fs.readFileSync(PSD), { useImageData: true, skipThumbnail: true, skipLinkedFilesData: true });
  const W = psd.width, H = psd.height;
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  let n = 0;
  const save = (img, name) => { fs.writeFileSync(path.join(dir, name), png(img.w, img.h, img.data)); return { file: name, x: img.x, y: img.y, w: img.w, h: img.h }; };
  const walk = (list) => (list || []).map((L) => {
    const id = 'L' + (++n);
    const base = { id, name: L.name, hidden: !!L.hidden, opacity: L.opacity ?? 1, blend: L.blendMode || 'normal', clip: !!L.clipping };
    const m = maskImage(L.mask, W, H);
    if (m) base.mask = { ...save(m, id + '_mask.png'), outside: L.mask.defaultColor ?? 255 };
    if (L.children) return { ...base, kind: 'group', children: walk(L.children) };
    if (L.adjustment) {
      const a = L.adjustment;
      if (a.type === 'hue/saturation') return { ...base, kind: 'hue', hue: a.master?.hue || 0, saturation: a.master?.saturation || 0, lightness: a.master?.lightness || 0, colorize: !!a.colorize };
      if (a.type === 'levels') { const c = a.channels?.[0] || {}; return { ...base, kind: 'levels', inBlack: c.shadowInput ?? 0, inWhite: c.highlightInput ?? 255, gamma: c.midtoneInput ?? 1, outBlack: c.shadowOutput ?? 0, outWhite: c.highlightOutput ?? 255 }; }
      // Curves: the composite (RGB) curve, then the red, green and blue ones when they were changed
      if (a.type === 'curves') { const t = (a.channels || []).slice(0, 4).map(curveTable); return { ...base, kind: 'curves', rgb: t[0] || null, r: t[1] || null, g: t[2] || null, b: t[3] || null }; }
      if (a.type === 'color balance') {
        const tone = (k) => [a[k]?.cyanRed || 0, a[k]?.magentaGreen || 0, a[k]?.yellowBlue || 0];
        return { ...base, kind: 'balance', shadows: tone('shadows'), midtones: tone('midtones'), highlights: tone('highlights'), keepLight: a.preserveLuminosity !== false };
      }
      return { ...base, kind: 'adjust-unsupported', type: a.type };
    }
    if (L.text) {
      const t = L.text, s = t.style || {};
      const out = { ...base, kind: 'text', text: t.text, transform: t.transform, font: s.font?.name, size: s.fontSize, caps: s.fontCaps === 2, tracking: s.tracking || 0,
        color: rgb(s.fillColor) || [255, 255, 255], justify: t.paragraphStyle?.justification || 'left', effects: effectsOf(L.effects) };
      const img = cropToDoc(L.imageData, L.left, L.top, W, H);
      if (img) out.ref = save(img, id + '_ref.png'); // how Photoshop drew it (to check the editor's own drawing against)
      return out;
    }
    const img = cropToDoc(L.imageData, L.left, L.top, W, H);
    const kind = L.placedLayer ? 'smart' : L.vectorFill ? 'fill' : 'pixel';
    return { ...base, kind, image: img ? save(img, id + '.png') : null, effects: effectsOf(L.effects) };
  });
  const model = { width: W, height: H, psd: path.basename(PSD), layers: walk(psd.children) };
  if (psd.imageData) save({ x: 0, y: 0, w: W, h: H, data: psd.imageData.data }, 'composite.png'); // Photoshop's own picture of the whole thing
  fs.writeFileSync(modelFile, JSON.stringify(model));
  // older caches go
  for (const d of fs.readdirSync(CACHE)) if (d !== key) fs.rmSync(path.join(CACHE, d), { recursive: true, force: true });
  loaded[game] = { key, dir, model };
  bundle(loaded[game], BUNDLED);
  return loaded[game];
}

/** Copies a newly read template into the app folder (without Photoshop's whole-picture check image). */
function bundle({ key, dir, model }, BUNDLED) {
  try {
    const old = path.join(BUNDLED, 'model.json');
    if (fs.existsSync(old) && JSON.parse(fs.readFileSync(old, 'utf8')).key === key) return;
    const tmp = BUNDLED + '.new';
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp, { recursive: true });
    for (const f of fs.readdirSync(dir)) if (f !== 'composite.png' && f !== 'model.json') fs.copyFileSync(path.join(dir, f), path.join(tmp, f));
    fs.writeFileSync(path.join(tmp, 'model.json'), JSON.stringify({ ...model, psd: path.basename(String(model.psd || '')), key }));
    fs.rmSync(BUNDLED, { recursive: true, force: true });
    fs.renameSync(tmp, BUNDLED);
  } catch (err) { console.warn('thumbnail template not copied into the app:', err.message); }
}

/* ---------- fonts: a PostScript name ("Goldich-SemiBoldItalic") to the installed file ---------- */
function fontFile(name) {
  const full = String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!full) return null;
  // "CoolveticaRg-Regular" is the file "coolvetica rg.ttf": the plain style is often left out of the file name
  return find(full) || (full.endsWith('regular') ? find(full.slice(0, -7)) : null);
}
function find(want) {
  const dirs = [FONTS, path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Windows', 'Fonts'), path.join(process.env.WINDIR || 'C:\\Windows', 'Fonts')];
  let best = null;
  for (const d of dirs) {
    let list = [];
    try { list = fs.readdirSync(d); } catch { continue; }
    for (const f of list) {
      if (!/\.(otf|ttf)$/i.test(f)) continue;
      const stem = f.replace(/\.(otf|ttf)$/i, '').toLowerCase().replace(/[^a-z0-9]/g, '');
      // "fonnts.com-Goldich_Bold.otf" ends with "goldichbold"; the shortest such name is the exact style
      if (stem === want || stem.endsWith(want)) { const p = path.join(d, f); if (!best || stem.length < best.len) best = { p, len: stem.length }; }
    }
  }
  return best?.p || null;
}

module.exports = { load, fontFile, PSD, GAMES };
