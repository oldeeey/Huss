// Thumbnail mode: the Spotlight thumbnail template (Spotlight Template.psd) with every layer, on top of the
// character as posed and framed in Picture mode. Layers can be shown or hidden, moved (drag on the picture),
// scaled and faded; the two titles take new words, the champion title follows the accent colour (its pink
// gradient and glows turn to it, as in After Effects); the background can be another picture. Exported as a
// 1920x1080 PNG into the skin's Footages folder. What is changed is kept per skin.
import * as ui from './ui.js';
import { Compositor, hexToRgb, rgbToHex } from './thumbcomp.js';
import { DESIGN, TITLE_STYLES, styleFx, FONTS, ADDS, makeLayer, finish, SAFE } from './thumbextras.js';


/** Loads the template: its layer list, every layer's picture, its masks (as alpha) and its fonts. */
export async function loadTemplate(game = 'league') {
  const g = 'game=' + encodeURIComponent(game);
  const r = await fetch('/api/thumb/template?' + g);
  const model = await r.json();
  if (!r.ok) throw new Error(model.error || 'The thumbnail template could not be read.');
  const images = new Map(), alpha = new Map(), fonts = new Map();
  const files = [];
  const walk = (list) => { for (const L of list) { if (L.image) files.push(L.image.file); if (L.mask) files.push(L.mask.file); if (L.children) walk(L.children); if (L.kind === 'text' && L.font) fonts.set(L.font, null); } };
  walk(model.layers);
  await Promise.all(files.map(async (f) => {
    const blob = await (await fetch('/api/thumb/file/' + encodeURIComponent(f) + '?' + g)).blob();
    images.set(f, await createImageBitmap(blob));
  }));
  // fonts by their PostScript name ("Goldich-Bold"), each its own family so the style is exact
  for (const name of fonts.keys()) {
    try {
      const face = new FontFace('psd-' + name, `url(/api/thumb/font?name=${encodeURIComponent(name)})`);
      await face.load();
      document.fonts.add(face);
      fonts.set(name, 'psd-' + name);
    } catch { fonts.set(name, 'Georgia'); } // not installed: a stand-in, said in the panel
  }
  const res = {
    images,
    fontFamily: (L) => fonts.get(L.font) || L.font || 'Georgia',
    familyOf: (name) => fonts.get(name) || name,
    missingFonts: () => [...fonts].filter(([, f]) => f === 'Georgia').map(([n]) => n),
    // a font the editor offers for added text: an installed file by its PostScript name, else a system font by name
    async loadFont(name) {
      if (fonts.has(name)) return;
      fonts.set(name, name);
      try {
        const face = new FontFace('psd-' + name, `url(/api/thumb/font?name=${encodeURIComponent(name)})`);
        await face.load(); document.fonts.add(face); fonts.set(name, 'psd-' + name);
      } catch { /* a system font such as Impact: used by its own name */ }
    },
    // a mask picture (grey in red) as an alpha mask
    maskAlpha(file) {
      if (alpha.has(file)) return alpha.get(file);
      const img = images.get(file), c = document.createElement('canvas');
      c.width = img.width; c.height = img.height;
      const g = c.getContext('2d', { willReadFrequently: true });
      g.drawImage(img, 0, 0);
      const d = g.getImageData(0, 0, c.width, c.height);
      for (let i = 0; i < d.data.length; i += 4) { d.data[i + 3] = d.data[i]; d.data[i] = d.data[i + 1] = d.data[i + 2] = 255; }
      g.putImageData(d, 0, 0);
      alpha.set(file, c);
      return c;
    },
    replace: new Map(),
  };
  return { model, res };
}

const flat = (list, out = [], depth = 0, parent = null) => { for (const L of list) { out.push({ L, depth, parent }); if (L.children) flat(L.children, out, depth + 1, L); } return out; };
const titleCase = (s) => String(s || '').toLowerCase().replace(/(^|[\s-])\S/g, (m) => m.toUpperCase()).trim();
const cv = (w, h) => Object.assign(document.createElement('canvas'), { width: w, height: h });

/**
 * The thumbnail editor. Left: the layer list (titles, character, the shape behind it); the right panel always
 * shows the picked layer's settings. env: renderCharacter(w, h), renderMapScene(w, h), loadIcon(champion),
 * skinColours(), busy(text), layout().
 */
export function createThumbnail({ state, native, frameEl, layout, renderCharacter, renderMapScene, loadIcon, skinColours, busy, onEnter }) {
  const T = { on: false, tpl: null, comp: null, edits: {}, accent: null, selected: null, render: null, renderFor: null, bg: null, dirty: true, renderVer: 0, bgVer: 0, icon: null, iconVer: 0 };
  const view = cv(1, 1);
  view.id = 'thumb-view';
  view.hidden = true;
  frameEl.append(view);
  const vctx = view.getContext('2d');
  // the small previews (as the thumbnail shows on YouTube's home page and beside a video), under the picture
  const mini = cv(1, 1);
  mini.id = 'thumb-mini';
  mini.hidden = true;
  frameEl.parentElement.append(mini);
  let work = null, final = null;   // the template drawn (kept between changes) and with the finishing grade on
  const viewOpts = { safe: false, mini: false };   // the YouTube marks and small previews are off (their switches went with the Layout tool)

  /* ---------- per-skin memory ---------- */
  const key = () => 'skinshot.thumb.' + (state.lib?.root || '').toLowerCase();
  function save() { try { localStorage.setItem(key(), JSON.stringify({ edits: T.edits, accent: T.accent })); } catch { /* not kept */ } }
  function restore() {
    let s = null;
    try { s = JSON.parse(localStorage.getItem(key()) || 'null'); } catch { /* none */ }
    T.edits = s?.edits || {};
    T.accent = s?.accent || null;
    // a new skin: its own names in the titles, and its accent from Send to After Effects when it has one
    if (!s) {
      const ae = (() => { try { return JSON.parse(localStorage.getItem('skinshot.ae.' + state.lib?.root) || 'null'); } catch { return null; } })();
      T.accent = ae?.accent || null;
      const skin = ae?.skin || document.getElementById('skin-name')?.textContent || '';
      const champ = ae?.hero || ae?.champion || document.getElementById('skin-champ')?.textContent || ''; // Deadlock keeps the hero as `hero`
      const [title, sub] = titles();
      if (title) T.edits[title.id] = { text: champ || title.text };
      if (sub) T.edits[sub.id] = { text: skin || sub.text };
    }
  }
  // the champion title (the text with styles) and the skin name (the plain one)
  function titles() {
    const texts = flat(T.tpl?.model.layers || []).map((x) => x.L).filter((L) => L.kind === 'text');
    const title = texts.find((L) => L.effects) || texts[0] || null;
    const sub = texts.find((L) => L !== title) || null;
    return [title, sub];
  }
  // (the panels are built before the template is read: then there are no layers yet)
  const templateLayers = () => (T.tpl ? flat(T.tpl.model.layers).map((x) => x.L) : []);
  const renderLayer = () => templateLayers().find((L) => /render/i.test(L.name)) || null;
  const bgLayer = () => templateLayers().find((L) => L.kind === 'smart' && /^bg$/i.test(L.name)) || null;

  /* ---------- what the editor adds: lines of text, badges, the icon, an arrow, a circle ---------- */
  const extraCache = new Map();
  const xenv = { fontFamily: (n) => T.tpl.res.familyOf(n), iconFor: () => T.icon };
  function extras() {
    return (T.edits.__extras || []).map((d) => {
      const j = JSON.stringify(d);
      let c = extraCache.get(d.id);
      if (!c || c.json !== j) { c = { json: j, L: makeLayer(d, xenv) }; extraCache.set(d.id, c); }
      return c.L;
    });
  }
  async function ensureIcon() {
    if (T.icon || !state.model?.champion) return;
    try { T.icon = await loadIcon(state.model.champion); T.iconVer++; } catch { /* a dark disc instead */ }
  }
  async function add(name) {
    const def = { ...ADDS[name].make(), id: 'x' + Date.now().toString(36) };
    if (def.type === 'text') await T.tpl.res.loadFont(def.font);
    if (def.type === 'icon') await ensureIcon();
    T.edits.__extras = [...(T.edits.__extras || []), def];
    T.selected = def.id;
    fillList(); fillProps(); changed();
  }
  function removeExtra(id) {
    T.edits.__extras = (T.edits.__extras || []).filter((d) => d.id !== id);
    delete T.edits[id];
    if (T.selected === id) T.selected = null;
    fillList(); fillProps(); changed();
  }
  const extraDef = (id) => (T.edits.__extras || []).find((d) => d.id === id) || null;
  function setDef(id, patch) { T.edits.__extras = (T.edits.__extras || []).map((d) => (d.id === id ? { ...d, ...patch } : d)); }

  /* ---------- the dark shape behind the character ---------- */
  // "Dark shape": its own entry in the layer list (it is the background's mask, not a layer of the PSD). It can be
  // hidden, made darker or lighter, moved and scaled, and be either the template's oval or the character's outline.
  const DARK = { id: '__dark', kind: 'dark', name: 'Dark shape' };
  const dark = () => (T.edits.__dark ||= {});
  let made = { key: '', canvas: null };
  function followKey() {
    const B = bgLayer(), R = renderLayer();
    if (!B) return '';
    const de = T.edits.__dark || {}, re = (R && T.edits[R.id]) || {};
    const mode = de.mode || (T.render ? 'follow' : 'oval');
    return [mode, de.hidden ? 1 : 0, de.amount ?? 1, de.soft ?? 0.85, de.spread ?? 0.7, de.x || 0, de.y || 0, de.scale ?? 1,
      mode === 'follow' ? [T.renderVer, re.x || 0, re.y || 0, re.scale ?? 1, re.flip ? 1 : 0, (R && (re.hidden ?? R.hidden)) ? 1 : 0].join(',') : ''].join('|');
  }
  /** A copy of a small picture with its edge pixels stretched outward by `p`: what is cut off at the frame
   *  edge carries on past it, so blurring does not fade it out there (that made a bright band along the edges). */
  function padded(src, p) {
    const w = src.width, h = src.height, c = cv(w + 2 * p, h + 2 * p), g = c.getContext('2d');
    g.imageSmoothingEnabled = false;
    g.drawImage(src, p, p);
    g.drawImage(src, 0, 0, w, 1, p, 0, w, p); g.drawImage(src, 0, h - 1, w, 1, p, p + h, w, p);       // top, bottom
    g.drawImage(src, 0, 0, 1, h, 0, p, p, h); g.drawImage(src, w - 1, 0, 1, h, p + w, p, p, h);       // left, right
    g.drawImage(src, 0, 0, 1, 1, 0, 0, p, p); g.drawImage(src, w - 1, 0, 1, 1, p + w, 0, p, p);       // corners
    g.drawImage(src, 0, h - 1, 1, 1, 0, p + h, p, p); g.drawImage(src, w - 1, h - 1, 1, 1, p + w, p + h, p, p);
    return c;
  }
  // the character's placement in the picture, as the Character layer's settings put it (moved, scaled, mirrored)
  function charMatrix(re, W, H, k = 1) {
    const s = re.scale ?? 1;
    return re.flip ? [-s * k, 0, 0, s * k, ((re.x || 0) + W / 2 + (W / 2) * s) * k, ((re.y || 0) + H / 2 - (H / 2) * s) * k]
      : [s * k, 0, 0, s * k, ((re.x || 0) + W / 2 - (W / 2) * s) * k, ((re.y || 0) + H / 2 - (H / 2) * s) * k];
  }
  // how dark each place is (alpha), from the character's outline: blurred wide, S-curved so the middle is fully
  // dark with no rim, softened again. Worked at 1/8 size with the edges carried on. Returns { canvas, pad }.
  function outlineDarkness(de, k, W, H) {
    const R = renderLayer(), re = (R && T.edits[R.id]) || {};
    const w = Math.round(W * k), h = Math.round(H * k), small = cv(w, h), g = small.getContext('2d');
    if (R && T.render && !(re.hidden ?? R.hidden)) { g.setTransform(...charMatrix(re, W, H, k)); g.drawImage(T.render, 0, 0, W, H); }
    const sigma = 6 + (de.soft ?? 0.85) * 24, p = Math.ceil(sigma * 3);
    const base = padded(small, p), soft = cv(base.width, base.height), sg = soft.getContext('2d', { willReadFrequently: true });
    sg.filter = `blur(${sigma}px)`;
    sg.drawImage(base, 0, 0);
    const d = sg.getImageData(0, 0, soft.width, soft.height), top = 0.62 - (de.spread ?? 0.7) * 0.46;
    for (let i = 3; i < d.data.length; i += 4) {
      const t = Math.min(1, d.data[i] / 255 / top);
      d.data[i - 3] = d.data[i - 2] = d.data[i - 1] = 0; d.data[i] = Math.round(255 * t * t * (3 - 2 * t));
    }
    sg.putImageData(d, 0, 0);
    const again = cv(soft.width, soft.height), ag = again.getContext('2d');
    ag.filter = 'blur(3px)';
    ag.drawImage(soft, 0, 0);
    return { canvas: again, pad: p };
  }
  // how dark each place is from the template's own oval (its mask, turned around: black there is dark here)
  let ovalDark = null;
  function templateDarkness() {
    if (ovalDark) return ovalDark;
    const B = bgLayer(), m = B?.mask;
    if (!m) return null;
    const src = T.tpl.res.maskAlpha(m.file), c = cv(src.width, src.height), g = c.getContext('2d');
    g.fillStyle = '#000'; g.fillRect(0, 0, c.width, c.height);
    g.globalCompositeOperation = 'destination-out';
    g.drawImage(src, 0, 0);
    ovalDark = { canvas: c, x: m.x, y: m.y, w: m.w, h: m.h };
    return ovalDark;
  }
  function followMask() {
    const key = followKey();
    if (!key) return null;
    if (made.key === key) return made.canvas;
    const { width: W, height: H } = T.tpl.model, de = T.edits.__dark || {};
    const mode = de.mode || (T.render ? 'follow' : 'oval');
    const full = cv(W, H), fg = full.getContext('2d');
    fg.fillStyle = '#fff'; fg.fillRect(0, 0, W, H);             // the mask: the background shows everywhere...
    if (!de.hidden) {
      // ...except where it is dark, moved and scaled about the middle of the frame as the shape's own settings say
      const s = de.scale ?? 1;
      fg.setTransform(s, 0, 0, s, (de.x || 0) + W / 2 - (W / 2) * s, (de.y || 0) + H / 2 - (H / 2) * s);
      fg.globalCompositeOperation = 'destination-out';
      fg.globalAlpha = Math.max(0, Math.min(1, de.amount ?? 1));
      fg.imageSmoothingQuality = 'high';
      if (mode === 'follow') {
        const k = 1 / 8, o = outlineDarkness(de, k, W, H);
        fg.filter = 'blur(6px)';
        fg.drawImage(o.canvas, -o.pad / k, -o.pad / k, o.canvas.width / k, o.canvas.height / k);
      } else {
        const o = templateDarkness();
        if (o) fg.drawImage(o.canvas, o.x, o.y, o.w, o.h);
      }
    }
    made = { key, canvas: full };
    return full;
  }

  /* ---------- the settings as drawn: title styles and long names fitted ---------- */
  function drawnEdits() {
    const out = { ...T.edits }, tx = T.edits.__text || {}, fit = tx.fit !== false, maxW = tx.maxW ?? 1150;
    for (const L of templateLayers().filter((x) => x.kind === 'text')) {
      const e = { ...(T.edits[L.id] || {}) };
      if (fit) e.fitW = maxW;
      if (e.style && e.style !== 'template') e.fx = styleFx(L, e.style);
      out[L.id] = e;
    }
    for (const L of extras()) if (L.kind === 'text') out[L.id] = { ...(T.edits[L.id] || {}), fx: styleFx(L, L.def.style || 'white') };
    return out;
  }

  /* ---------- drawing ---------- */
  function redraw() {
    if (!T.tpl) return;
    const { model, res } = T.tpl;
    if (T.dirty || !work) {
      work ||= cv(model.width, model.height);
      res.replace.clear();
      const R = renderLayer(), B = bgLayer();
      if (R && T.render) res.replace.set(R.id, T.render);
      if (B && T.bg) res.replace.set(B.id, T.bg);
      T.comp.render(work.getContext('2d'), drawnEdits(), { accent: T.accent ? hexToRgb(T.accent) : null, design: DESIGN, extras: extras() });
      final = finish(work, T.edits.__finish);
      T.dirty = false;
      paintThumbs();
    }
    const w = view.clientWidth, h = view.clientHeight, dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (view.width !== Math.round(w * dpr) || view.height !== Math.round(h * dpr)) { view.width = Math.round(w * dpr); view.height = Math.round(h * dpr); }
    vctx.setTransform(1, 0, 0, 1, 0, 0);
    vctx.clearRect(0, 0, view.width, view.height);
    vctx.imageSmoothingQuality = 'high';
    vctx.drawImage(final, 0, 0, view.width, view.height);
    const k = view.width / model.width;
    // where YouTube's own marks cover the thumbnail
    if (viewOpts.safe) {
      vctx.font = `${Math.round(12 * dpr)}px Inter, system-ui, sans-serif`; vctx.textBaseline = 'middle';
      for (const s of SAFE) {
        vctx.fillStyle = 'rgba(229,105,94,.28)'; vctx.fillRect(s.x * k, s.y * k, s.w * k, s.h * k);
        vctx.strokeStyle = 'rgba(229,105,94,.9)'; vctx.lineWidth = dpr; vctx.strokeRect(s.x * k + 0.5, s.y * k + 0.5, s.w * k - 1, s.h * k - 1);
        vctx.fillStyle = '#fff'; vctx.textAlign = 'center'; vctx.fillText(s.label, (s.x + s.w / 2) * k, (s.y + s.h / 2) * k);
      }
    }
    // the picked layer's outline
    const sel = T.selected && find(T.selected);
    if (sel && !['group', 'hue', 'levels', 'curves', 'balance', 'dark'].includes(sel.kind)) {
      const b = T.comp.bounds(sel, drawnEdits());
      if (b) {
        vctx.strokeStyle = 'rgba(106,166,255,.9)'; vctx.lineWidth = Math.max(1, dpr);
        vctx.setLineDash([6 * dpr, 4 * dpr]);
        vctx.strokeRect(Math.round(b.x * k) + 0.5, Math.round(b.y * k) + 0.5, Math.round(b.w * k), Math.round(b.h * k));
        vctx.setLineDash([]);
      }
    }
    drawMini();
  }
  // the thumbnail at the sizes people see it: YouTube's home grid (360 px) and the list beside a video (168 px)
  function drawMini() {
    mini.hidden = !viewOpts.mini || !T.on;
    if (mini.hidden || !final) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2), W1 = 360, H1 = 202, W2 = 168, H2 = 94, gap = 12;
    const cw = (W1 + gap + W2) * dpr, ch = H1 * dpr;
    if (mini.width !== cw || mini.height !== ch) { mini.width = cw; mini.height = ch; mini.style.width = (W1 + gap + W2) + 'px'; mini.style.height = H1 + 'px'; }
    const g = mini.getContext('2d');
    g.clearRect(0, 0, cw, ch);
    g.imageSmoothingQuality = 'high';
    const round = (x, y, w, h) => { g.save(); g.beginPath(); g.roundRect(x, y, w, h, 8 * dpr); g.clip(); g.drawImage(final, x, y, w, h); g.restore(); };
    round(0, 0, W1 * dpr, H1 * dpr);
    round((W1 + gap) * dpr, 0, W2 * dpr, H2 * dpr);
  }
  // One redraw per screen frame at most. The panels are refreshed only when asked (a layer shown or hidden,
  // another layer picked): refreshing every control of the app on each mouse move was most of the lag.
  let raf = 0, wantRefresh = false, saveTimer = 0;
  function changed({ picture = true, refresh = false } = {}) {
    if (picture) T.dirty = true;
    if (refresh) wantRefresh = true;
    if (!raf) raf = requestAnimationFrame(() => { raf = 0; redraw(); if (wantRefresh) { wantRefresh = false; ui.refreshAll(); } });
    if (picture) { clearTimeout(saveTimer); saveTimer = setTimeout(save, 400); scheduleStep(); }
  }

  /* ---------- undo (Ctrl Z / Ctrl Y): every layer setting, word and colour, per skin while the editor is open ---------- */
  // A step is kept once a change settles (a drag when the mouse lets go, a slider or typing after a short pause),
  // so one drag or one word is one undo.
  const hist = { list: [], at: -1, restoring: false };
  let stepTimer = 0;
  const snapshot = () => JSON.stringify({ edits: T.edits, accent: T.accent });
  function step() {
    clearTimeout(stepTimer);
    if (hist.restoring || !T.tpl) return;
    const s = snapshot();
    if (hist.list[hist.at] === s) return;
    hist.list.length = hist.at + 1;
    hist.list.push(s);
    if (hist.list.length > 100) hist.list.shift();
    hist.at = hist.list.length - 1;
  }
  function scheduleStep() { if (hist.restoring) return; clearTimeout(stepTimer); if (!drag) stepTimer = setTimeout(step, 350); }
  function resetHistory() { hist.list = []; hist.at = -1; step(); }
  function undo(dir) {
    step(); // whatever is still settling counts as a step first
    const i = hist.at + dir;
    if (i < 0 || i >= hist.list.length) return;
    hist.at = i;
    hist.restoring = true;
    const s = JSON.parse(hist.list[i]);
    T.edits = s.edits || {}; T.accent = s.accent || null;
    if (T.selected && !find(T.selected)) T.selected = null;
    fillList(); fillProps();
    absorbDefaults();
    T.dirty = true; redraw();
    ui.refreshAll();
    save();
    hist.restoring = false;
  }
  // The settings panel writes the values it shows (size 100 %, moved 0 px) into a layer's settings when it opens:
  // they change nothing, so they join the current step instead of becoming one (that cut off Redo)
  function absorbDefaults() { if (hist.at >= 0) hist.list[hist.at] = snapshot(); }
  new ResizeObserver(() => { if (T.on) redraw(); }).observe(view);

  const find = (id) => (id === DARK.id ? DARK : extras().find((L) => L.id === id) || flat(T.tpl?.model.layers || []).find((x) => x.L.id === id)?.L || null);
  const edit = (id) => (T.edits[id] ||= {});

  /* ---------- picking and dragging on the picture ---------- */
  function docPoint(ev) { const r = view.getBoundingClientRect(), m = T.tpl.model; return [((ev.clientX - r.left) / r.width) * m.width, ((ev.clientY - r.top) / r.height) * m.height]; }
  function pick(x, y) {
    const eff = drawnEdits();
    // top-most visible layer whose box holds the point: what was added first, then the template's titles and character
    const all = [...extras().reverse(), ...templateLayers().filter((L) => !['group', 'hue', 'levels', 'curves', 'balance', 'adjust-unsupported'].includes(L.kind)).reverse()];
    for (const L of all) {
      if (T.edits[L.id]?.hidden ?? L.hidden) continue;
      if (!L.added && !editable(L)) continue; // only the titles, the character and what was added move on the picture
      const b = T.comp.bounds(L, eff);
      if (b && x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h) return L;
    }
    return null;
  }
  let drag = null;
  view.addEventListener('pointerdown', (ev) => {
    if (!T.tpl || ev.button) return;
    const [x, y] = docPoint(ev);
    // with Dark shape picked in the list, dragging anywhere moves it (it sits behind everything you could click)
    const L = (T.selected === DARK.id ? DARK : null) || pick(x, y) || (T.selected && find(T.selected));
    if (!L) return;
    const e = edit(L.id);
    drag = { id: L.id, x, y, ox: e.x || 0, oy: e.y || 0 };
    view.setPointerCapture(ev.pointerId);
    select(L.id);
  });
  // another layer picked: its outline on the picture, its row in the list, its settings on the right
  function select(id) {
    if (T.selected === id) return;
    step(); // a change still settling is its own step, before the panel adds its defaults
    T.selected = id;
    fillList(); fillProps();
    absorbDefaults();
    changed({ picture: false });
  }
  view.addEventListener('pointermove', (ev) => {
    if (!drag) return;
    const [x, y] = docPoint(ev), e = edit(drag.id);
    e.x = Math.round(drag.ox + x - drag.x); e.y = Math.round(drag.oy + y - drag.y);
    changed();
  });
  // the Move sliders show where the drag ended
  const stop = () => { if (drag) { drag = null; step(); ui.refreshAll(); } };
  view.addEventListener('pointerup', stop);
  view.addEventListener('pointercancel', stop);
  view.addEventListener('wheel', (ev) => {
    if (!T.selected) return;
    ev.preventDefault();
    const e = edit(T.selected);
    e.scale = Math.max(0.1, Math.min(5, (e.scale ?? 1) * Math.exp(-ev.deltaY * 0.0012)));
    changed();
  }, { passive: false });

  /* ---------- Layers (left) ---------- */
  let listBox = null;
  function buildLayers(host) {
    ui.header(host, 'Layers');
    listBox = ui.el('div', { class: 'tlayers' });
    host.append(listBox);
    ui.onRefresh(fillList, listBox);
  }
  // The list shows only what people move and style: the titles, the character, the shape behind it (and what they
  // added themselves). The template's light, colour and backdrop layers stay as they are, reached from Glow and Background.
  const editable = (L) => L.kind === 'text' || /render/i.test(L.name);
  function fillList() {
    if (!listBox || !T.tpl) return;
    const tpl = templateLayers();
    const sections = [
      { cap: 'Added', icon: 't-sticker', rows: extras().reverse() },
      { cap: 'Text', icon: 't-text', rows: tpl.filter((L) => L.kind === 'text').reverse() },
      { cap: 'Character', icon: 't-pose', rows: tpl.filter((L) => /render/i.test(L.name) && L.kind !== 'text') },
      { cap: 'Shape', icon: 't-layout', rows: [DARK] },
    ].filter((s) => s.rows.length);
    thumbs.clear();
    const rowOf = (L) => {
      const e = T.edits[L.id] || {}, hidden = e.hidden ?? L.hidden;
      const eye = ui.el('button', { class: 'ib eye', type: 'button', 'data-tip': hidden ? 'Show' : 'Hide' }, [ui.icon(hidden ? 'eye-off' : 'eye')]);
      eye.addEventListener('click', (ev) => { ev.stopPropagation(); edit(L.id).hidden = !hidden; fillList(); changed(); });
      const th = ui.el('canvas', { class: 'lthumb', width: TW * 2, height: TH * 2 });
      thumbs.set(L.id, { L, canvas: th });
      const row = ui.el('div', { class: 'tlayer' + (T.selected === L.id ? ' on' : '') + (hidden ? ' off' : ''), role: 'button', tabindex: 0 }, [
        th, ui.el('span', { class: 'nm', text: layerLabel(L) }), eye,
      ]);
      row.addEventListener('click', () => select(L.id));
      row.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); select(L.id); } });
      return row;
    };
    listBox.replaceChildren(...sections.map((s) => ui.el('div', { class: 'tsect' }, [ui.el('span', { class: 'cap', text: s.cap }), ...s.rows.map(rowOf)])));
    paintThumbs();
  }

  // Each row's preview is the layer itself, as drawn: the title in its font and colours, the character, the shape.
  // Cut to what it actually covers (its see-through margins trimmed) and fitted into a 40x24 tile.
  const TW = 40, TH = 24, thumbs = new Map();
  const probe = cv(160, 90);
  function opaqueBox(src, sx, sy, sw, sh) {
    // where the picture has pixels, found on a small copy (cheap enough to do after every change)
    const k = Math.min(1, 160 / sw, 90 / sh), w = Math.max(1, Math.round(sw * k)), h = Math.max(1, Math.round(sh * k));
    const g = probe.getContext('2d', { willReadFrequently: true });
    g.clearRect(0, 0, 160, 90); g.drawImage(src, sx, sy, sw, sh, 0, 0, w, h);
    const d = g.getImageData(0, 0, w, h).data;
    // how much is drawn in each column and row; the box keeps the middle 98 % of it, so stray specks far from the
    // layer (bits of a model outside the frame, a lone glow pixel) do not shrink the preview
    const cols = new Float32Array(w), rows = new Float32Array(h);
    let total = 0;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const a = d[(y * w + x) * 4 + 3]; if (a > 24) { cols[x] += a; rows[y] += a; total += a; } }
    if (!total) return null;
    const span = (arr) => { let lo = 0, hi = arr.length - 1, acc = 0; while (lo < hi && (acc += arr[lo]) < total * 0.01) lo++; acc = 0; while (hi > lo && (acc += arr[hi]) < total * 0.01) hi--; return [lo, hi]; };
    const [x0, x1] = span(cols), [y0, y1] = span(rows);
    return { x: sx + x0 / k, y: sy + y0 / k, w: (x1 - x0 + 1) / k, h: (y1 - y0 + 1) / k };
  }
  function paintThumbs() {
    if (!T.tpl || !T.comp) return;
    const { width: W, height: H } = T.tpl.model;
    for (const { L, canvas } of thumbs.values()) {
      const g = canvas.getContext('2d'), cw = canvas.width, ch = canvas.height;
      g.clearRect(0, 0, cw, ch);
      g.imageSmoothingQuality = 'high';
      if (L === DARK) {
        // the whole frame, with the shape dark where it darkens the background
        const m = followMask();
        if (!m) continue;
        const k = Math.min(cw / W, ch / H), w = W * k, h = H * k, x = (cw - w) / 2, y = (ch - h) / 2;
        g.fillStyle = '#000'; g.fillRect(x, y, w, h);
        g.globalCompositeOperation = 'destination-out'; g.drawImage(m, x, y, w, h);
        g.globalCompositeOperation = 'source-over';
        continue;
      }
      const u = T.comp.units.get(L.id);
      if (!u?.canvas?.width) continue;
      const b = opaqueBox(u.canvas, 0, 0, u.canvas.width, u.canvas.height);
      if (!b) continue;
      const pad = 3, k = Math.min((cw - pad * 2) / b.w, (ch - pad * 2) / b.h), w = b.w * k, h = b.h * k;
      g.drawImage(u.canvas, b.x, b.y, b.w, b.h, (cw - w) / 2, (ch - h) / 2, w, h);
    }
  }
  // the names people read: the titles by what they say, Photoshop's Chinese adjustment names in English
  function layerLabel(L) {
    if (L.added) {
      const d = L.def;
      if (d.type === 'text') return (T.edits[L.id]?.text ?? d.text) || 'Text';
      return { badge: 'Badge: ' + (T.edits[L.id]?.text ?? d.text), icon: 'Champion icon', arrow: 'Arrow', circle: 'Circle' }[d.type] || d.type;
    }
    if (L.kind === 'text') return (T.edits[L.id]?.text ?? L.text) || L.name;
    if (L.kind === 'hue') return /^hue$/i.test(L.name) ? 'Background hue' : 'Light colour';
    if (L.kind === 'levels') return 'Light brightness';
    if (/lava/i.test(L.name)) return 'Light glow';
    if (L.kind === 'pixel' && /^bg$/i.test(L.name)) return 'Backdrop';
    if (L.kind === 'smart' && /^bg$/i.test(L.name)) return 'Background';
    if (/render/i.test(L.name)) return 'Character';
    if (L === DARK) return 'Shape behind the character';
    return L.name;
  }

  async function renderScene() {
    busy('Rendering the map scene');
    try {
      const c = await renderMapScene(1920, 1080);
      if (c) { c.cover = true; T.bg = c; T.bgVer++; changed(); }
    } catch (err) { ui.toast(err.message || String(err), 'error'); }
    finally { busy(null); ui.refreshAll(); } // Video mode was opened and closed for it: the mode switch shows Thumbnail again
  }

  /* ---------- the right panel: the picked layer's settings ---------- */
  let propsBox = null;
  function buildRight(host) {
    propsBox = ui.el('div', { class: 'tprops' });
    host.append(propsBox);
    let shown = undefined;
    ui.onRefresh(() => { if (shown !== T.selected) { shown = T.selected; fillProps(); } }, propsBox);
  }
  function fillProps() {
    if (!propsBox) return;
    propsBox.replaceChildren();
    const L = T.selected && find(T.selected);
    if (!L) {
      ui.header(propsBox, 'Thumbnail');
      ui.note(propsBox, 'Pick a layer in the list, or click a title or the character on the picture. Drag to move it, scroll to make it bigger or smaller.').classList.add('empty-note');
      accentGroup(propsBox);
      return;
    }
    const e = edit(L.id), on = { onChange: () => changed() };
    // what was added can be removed; the template's own layers go back to how the template has them
    ui.header(propsBox, layerLabel(L), { action: L.added ? ui.iconButton('trash', 'Remove it', () => removeExtra(L.id))
      : ui.iconButton('reset', 'Back to how it was', () => { const keep = L.kind === 'text' ? { text: e.text } : {}; T.edits[L.id] = keep; fillList(); fillProps(); changed(); }) });
    if (L === DARK) { darkProps(e, on); return; }
    if (L.added) addedProps(L, e, on);
    else if (L.kind === 'text') {
      const g = ui.group(propsBox, 'Text');
      g.append(textField('Words', e, L.text));
      if (L.effects || (e.style && e.style !== 'template')) accentGroup(propsBox);
      else { if (!e.color) e.color = rgbToHex(L.color); ui.color(g, 'Colour', e, 'color', on); }
    }
    if (L.kind === 'hue') {
      const g = ui.group(propsBox, 'Colour');
      if (e.hue == null) Object.assign(e, { hue: L.hue, saturation: L.saturation, lightness: L.lightness });
      ui.slider(g, 'Hue', e, 'hue', { min: -180, max: 180, step: 1, unit: '°', ...on });
      ui.slider(g, 'Saturation', e, 'saturation', { min: -100, max: 100, step: 1, ...on });
      ui.slider(g, 'Lightness', e, 'lightness', { min: -100, max: 100, step: 1, ...on });
    }
    if (L.kind === 'levels') {
      const g = ui.group(propsBox, 'Brightness');
      if (e.gamma == null) e.gamma = L.gamma;
      ui.slider(g, 'Midtones', e, 'gamma', { min: 0.1, max: 3, step: 0.01, ...on, title: 'Lower makes the light glow darker and tighter' });
    }
    const g = ui.group(propsBox, 'Layer');
    if (e.opacity == null) e.opacity = L.opacity ?? 1;
    ui.slider(g, 'Opacity', e, 'opacity', { min: 0, max: 1, step: 0.01, ...ui.pct, ...on });
    if (!['group', 'hue', 'levels', 'curves', 'balance'].includes(L.kind)) {
      if (e.scale == null) e.scale = 1;
      ui.slider(g, 'Size', e, 'scale', { min: 0.2, max: 3, step: 0.01, ...ui.pct, ...on });
      if (e.x == null) e.x = 0; if (e.y == null) e.y = 0;
      ui.slider(g, 'Move across', e, 'x', { min: -1920, max: 1920, step: 1, unit: ' px', ...on });
      ui.slider(g, 'Move up/down', e, 'y', { min: -1080, max: 1080, step: 1, unit: ' px', ...on });
    }
    if (renderLayer() === L) {
      ui.buttons(propsBox, [{ label: 'Render again from Picture', onClick: () => rerender(), title: 'Uses the pose, camera and look set up in Picture mode' }]);
      ui.note(propsBox, 'Outline, glow and shadow for the character are under Effects.');
    }
    if (bgLayer() === L) {
      if (e.blur == null) e.blur = 0;
      ui.slider(g, 'Blur', e, 'blur', { min: 0, max: 40, step: 0.5, unit: ' px', ...on });
      ui.buttons(propsBox, [
        { label: 'Render a map scene', onClick: renderScene, title: 'The scene, spot and camera move set up in Video mode, without the character' },
        { label: 'Use another picture…', onClick: pickBackground, title: 'A screenshot or any picture: it fills the frame' },
        ...(T.bg ? [{ label: 'Back to the template\'s', onClick: () => { T.bg = null; T.bgVer++; changed(); fillProps(); } }] : []),
      ]);
    }
  }
  // what was added: its own settings (words, font, colours, angle...)
  function addedProps(L, e, on) {
    const d = L.def, g = ui.group(propsBox, { text: 'Text', badge: 'Badge', icon: 'Icon', arrow: 'Arrow', circle: 'Circle' }[d.type] || 'Sticker');
    const dp = (p) => ({ get v() { return extraDef(L.id)?.[p]; }, set v(val) { setDef(L.id, { [p]: val }); } });
    const colourPick = (label, p) => {
      const isAccent = () => extraDef(L.id)?.[p] === 'accent';
      const holder = { get v() { const c = extraDef(L.id)?.[p]; return c === 'accent' ? (T.accent || rgbToHex(DESIGN)) : c || '#ffffff'; }, set v(val) { setDef(L.id, { [p]: val }); } };
      ui.color(g, label, holder, 'v', on);
      const t = ui.toggle(g, 'Follow the title colour', { get v() { return isAccent(); }, set v(val) { setDef(L.id, { [p]: val ? 'accent' : (T.accent || rgbToHex(DESIGN)) }); } }, 'v', { onChange: () => { changed(); ui.refreshAll(); } });
      t.title = 'Takes the accent colour, and changes with it';
    };
    if (d.type === 'text' || d.type === 'badge') g.append(textField('Words', e, d.text));
    if (d.type === 'text') {
      ui.select(g, 'Font', dp('font'), 'v', FONTS, { onChange: async (v) => { await T.tpl.res.loadFont(v); changed(); } });
      ui.color(g, 'Colour', dp('color'), 'v', on);
      ui.select(g, 'Style', dp('style'), 'v', Object.entries(TITLE_STYLES).filter(([k]) => k !== 'template' && k !== 'outline').map(([k, s]) => [k, s.label]), on);
    }
    if (d.type === 'badge') { colourPick('Colour', 'color'); ui.color(g, 'Letters', dp('textColor'), 'v', on); ui.slider(g, 'Tilt', dp('rot'), 'v', { min: -30, max: 30, step: 1, unit: '°', ...on }); }
    if (d.type === 'icon') colourPick('Ring', 'ring');
    if (d.type === 'arrow') { colourPick('Colour', 'color'); ui.slider(g, 'Angle', dp('angle'), 'v', { min: -180, max: 180, step: 1, unit: '°', ...on }); ui.slider(g, 'Length', dp('len'), 'v', { min: 80, max: 900, step: 5, unit: ' px', ...on }); }
    if (d.type === 'circle') { colourPick('Colour', 'color'); ui.slider(g, 'Width', dp('w'), 'v', { min: 60, max: 1400, step: 5, unit: ' px', ...on }); ui.slider(g, 'Height', dp('h'), 'v', { min: 60, max: 1000, step: 5, unit: ' px', ...on }); }
  }
  // Dark shape: which shape, how dark, how soft and wide, where and how big
  function darkProps(e, on) {
    if (!e.mode) e.mode = T.render ? 'follow' : 'oval';
    const g = ui.group(propsBox, 'Shape');
    ui.select(g, 'Shape', e, 'mode', [['oval', 'Template oval', 'As in the PSD'], ['follow', 'Character outline', 'Follows the character']], { onChange: () => { changed(); fillProps(); } });
    if (e.amount == null) e.amount = 1;
    ui.slider(g, 'Darkness', e, 'amount', { min: 0, max: 1, step: 0.01, ...ui.pct, ...on, title: 'How much of the background it darkens' });
    if (e.mode === 'follow') {
      if (e.soft == null) e.soft = 0.85;
      if (e.spread == null) e.spread = 0.7;
      ui.slider(g, 'Softness', e, 'soft', { min: 0, max: 1, step: 0.01, ...ui.pct, ...on, title: 'How gently the dark fades into the background' });
      ui.slider(g, 'Reach', e, 'spread', { min: 0, max: 1, step: 0.01, ...ui.pct, ...on, title: 'How far the dark reaches around the character' });
    }
    const p = ui.group(propsBox, 'Place');
    if (e.scale == null) e.scale = 1;
    if (e.x == null) e.x = 0; if (e.y == null) e.y = 0;
    ui.slider(p, 'Size', e, 'scale', { min: 0.3, max: 3, step: 0.01, ...ui.pct, ...on });
    ui.slider(p, 'Move across', e, 'x', { min: -1920, max: 1920, step: 1, unit: ' px', ...on });
    ui.slider(p, 'Move up/down', e, 'y', { min: -1080, max: 1080, step: 1, unit: ' px', ...on });
    ui.note(propsBox, 'While Dark shape is picked, drag on the picture to move it and scroll to resize it.').classList.add('empty-note');
  }
  function textField(label, e, fallback) {
    const input = ui.el('input', { type: 'text', spellcheck: 'false' });
    input.value = e.text ?? fallback;
    input.addEventListener('input', () => { e.text = input.value; fillList(); changed(); });
    input.addEventListener('keydown', (ev) => ev.stopPropagation());
    return ui.el('label', { class: 'tfield' }, [ui.el('span', { class: 'lab', text: label }), input]);
  }
  // the title colour: the champion title's pink (gradient, glows, inner light) and everything set to follow it
  function accentGroup(host) {
    const g = ui.group(host, 'Title colour');
    const holder = { get c() { return T.accent || rgbToHex(DESIGN); }, set c(v) { T.accent = v; } };
    ui.color(g, 'Accent', holder, 'c', { onChange: () => changed() });
    const sw = ui.el('div', { class: 'sugg' });
    const fill = (list) => sw.replaceChildren(ui.el('span', { class: 'sg-label', text: 'From the skin' }), ...list.map((c) => {
      const b = ui.el('button', { class: 'cs', type: 'button', title: c.toUpperCase(), style: `--c:${c}` });
      b.addEventListener('click', () => { T.accent = c; changed({ refresh: true }); });
      return b;
    }), ui.el('button', { class: 'cs', type: 'button', title: 'The template\'s pink', style: `--c:${rgbToHex(DESIGN)}`, onclick: () => { T.accent = null; changed({ refresh: true }); } }));
    try { fill(skinColours() || []); } catch { fill([]); }
    g.append(sw);
  }

  /* ---------- the character and the background ---------- */
  async function rerender() {
    if (!state.character) return;
    busy('Rendering the character');
    try { T.render = await renderCharacter(1920, 1080); T.renderFor = state.lib?.root; T.renderVer++; changed(); }
    catch (err) { ui.toast('The character could not be rendered: ' + (err.message || err), 'error'); }
    finally { busy(null); }
  }
  function pickBackground() {
    const input = ui.el('input', { type: 'file', accept: 'image/*' });
    input.addEventListener('change', async () => {
      const f = input.files?.[0];
      if (!f) return;
      try { const b = await createImageBitmap(f); b.cover = true; T.bg = b; T.bgVer++; changed(); fillProps(); }
      catch { ui.toast('That picture could not be opened.', 'error'); }
    });
    input.click();
  }

  /* ---------- in and out of the mode ---------- */
  let showLayers = () => {};
  async function enter() {
    T.on = true;
    view.hidden = false;
    frameEl.classList.add('thumb');
    if (!T.tpl) {
      busy('Reading the thumbnail template');
      try { T.tpl = await loadTemplate(state.lib?.game === 'deadlock' ? 'deadlock' : 'league'); }
      catch (err) { busy(null); ui.toast(err.message || String(err), 'error'); return; }
      busy(null);
      const miss = T.tpl.res.missingFonts();
      if (miss.length) ui.toast('Not installed, so shown in a stand-in font: ' + miss.join(', '), 'error');
      const res = T.tpl.res;
      T.comp = new Compositor(T.tpl.model, res);
      // the background's mask can come from the character's outline (see followMask); what each layer's own
      // picture depends on besides its settings: a new render, another background picture, an added thing's own
      res.maskFor = (L) => (L === bgLayer() ? followMask() : null);
      res.maskKeyOf = (L) => (L === bgLayer() ? followKey() : '');
      res.keyOf = (L) => (L.added ? JSON.stringify(L.def) + (L.def.type === 'icon' ? '|' + T.iconVer : '') : L === renderLayer() ? 'r' + T.renderVer : L === bgLayer() ? 'b' + T.bgVer : '');
    }
    if (T.skin !== state.lib?.root) { T.skin = state.lib?.root; restore(); T.render = null; T.bg = null; T.icon = null; T.selected = null; T.renderVer++; T.bgVer++; T.comp.invalidate(); extraCache.clear(); resetHistory(); }
    else if (!hist.list.length) resetHistory();
    // fonts and the icon the added things use
    for (const d of T.edits.__extras || []) { if (d.type === 'text') await T.tpl.res.loadFont(d.font); if (d.type === 'icon') await ensureIcon(); }
    layout();
    // the character as set up in Picture mode, rendered the first time for this skin
    if (state.character && (!T.render || T.renderFor !== state.lib?.root)) await rerender();
    T.dirty = true;
    redraw(); ui.refreshAll(); fillProps();
    onEnter?.();
  }
  // Leaving lets go of everything the editor drew with (the template's pictures, each layer's kept picture, the
  // finished frame): reading the template again takes a moment, keeping it cost ~150 MB while Picture or Video
  // was in use. The character's render, the picked background and every setting stay.
  function leave() {
    T.on = false; view.hidden = true; mini.hidden = true; frameEl.classList.remove('thumb');
    for (const img of T.tpl?.res.images.values() || []) img.close?.();
    T.tpl = null; T.comp = null; work = null; final = null;
    made = { key: '', canvas: null }; ovalDark = null; extraCache.clear();
    view.width = view.height = 1; mini.width = mini.height = 1;
  }

  /** The finished thumbnail as a PNG in Footages\<Skin Champion>\Thumbnail.png. */
  async function exportPng() {
    if (!T.tpl) return;
    T.dirty = true; redraw();
    const blob = await new Promise((r) => final.toBlob(r, 'image/png'));
    const [title, sub] = titles();
    const name = [titleCase(T.edits[sub?.id]?.text ?? sub?.text), titleCase(T.edits[title?.id]?.text ?? title?.text)].filter(Boolean).join(' ');
    if (!native?.ae?.saveThumbnail) { ui.toast('Saving the thumbnail needs the desktop app.', 'error'); return; }
    try {
      const file = await native.ae.saveThumbnail(name, state.lib?.game, new Uint8Array(await blob.arrayBuffer()));
      if (!file) return null; // the save dialog was closed
      ui.toast('Saved ' + file, '', { label: 'Show', run: () => native.showFile?.(file) });
      return file;
    } catch (err) { ui.toast('The thumbnail could not be saved: ' + (err.message || err), 'error'); }
  }

  // the left pane: the layer list (Thumbnail mode has no other tools)
  function buildPanes(L, goLayers) {
    showLayers = goLayers;
    buildLayers(L.thumb);
  }

  return {
    get on() { return T.on; }, enter, leave, exportPng, buildPanes, buildRight, rerender, redraw, undo, get state() { return T; },
    // room the small previews take under the picture (the picture is laid out above them)
    get reserve() { return T.on && viewOpts.mini ? 202 + 16 : 0; },
  };
}
