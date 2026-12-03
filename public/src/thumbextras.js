// What the thumbnail editor adds to the template: title styles, extra lines of text, badges, the champion's icon,
// an arrow and a circle to point at things, layouts and the finishing grade. Colours given in the template's
// design pink (DESIGN) follow the accent colour like the champion title does.
import { hexToRgb } from './thumbcomp.js';

export const DESIGN = [239, 131, 156];
const canvas = (w, h) => Object.assign(document.createElement('canvas'), { width: Math.max(1, Math.ceil(w)), height: Math.max(1, Math.ceil(h)) });
const css = (c, a = 1) => `rgba(${c[0]},${c[1]},${c[2]},${a})`;

/* ---------- title styles (layer styles in the PSD's own shape, see thumbtemplate.js effectsOf) ---------- */
const shadow = (opacity, distance, size) => ({ color: [0, 0, 0], opacity, blend: 'normal', angle: 90, distance, size, choke: 0 });
const glow = (color, opacity, size) => ({ color, opacity, blend: 'linear dodge', size, choke: 0, range: 0.5 });
export const TITLE_STYLES = {
  template: { label: 'Template', desc: 'As designed in the PSD', fx: null },
  outline: { label: 'Outline', desc: 'White edge around the letters', fx: (L) => ({ ...(L.effects || {}), stroke: [{ color: [255, 255, 255], opacity: 1, size: 7, position: 'outside', blend: 'normal' }] }) },
  neon: { label: 'Neon', desc: 'Bright core, wide glow', fx: () => ({
    outerGlow: [glow(DESIGN, 0.95, 90), glow(DESIGN, 0.7, 26)],
    solidFill: [{ color: [255, 236, 242], opacity: 1, blend: 'normal' }],
    innerGlow: [{ color: DESIGN, opacity: 0.85, blend: 'normal', size: 12, choke: 0, source: 'edge', range: 0.5 }],
  }) },
  bold: { label: 'Bold shadow', desc: 'Hard drop and a soft one', fx: (L) => ({
    dropShadow: [shadow(1, 12, 0), shadow(0.8, 18, 50)],
    gradientOverlay: L.effects?.gradientOverlay || [{ opacity: 1, blend: 'normal', angle: 90, type: 'linear', reverse: false, scale: 1, offset: { x: 0, y: 0 }, stops: [{ at: 0, color: DESIGN }, { at: 1, color: [154, 62, 84] }] }],
  }) },
  clean: { label: 'Clean', desc: 'Flat colour, soft shadow', fx: () => ({ dropShadow: [shadow(0.6, 6, 26)], solidFill: [{ color: DESIGN, opacity: 1, blend: 'normal' }] }) },
  white: { label: 'White', desc: 'White letters, accent glow', fx: () => ({ dropShadow: [shadow(0.7, 6, 30)], outerGlow: [glow(DESIGN, 0.55, 60)], solidFill: [{ color: [255, 255, 255], opacity: 1, blend: 'normal' }] }) },
};
export function styleFx(L, name) { const s = TITLE_STYLES[name]; return s && s.fx ? s.fx(L) : null; }

/* ---------- the things that can be added ---------- */
export const FONTS = [['Goldich-Black', 'Goldich Black'], ['Goldich-Bold', 'Goldich Bold'], ['Goldich-SemiBoldItalic', 'Goldich Semibold Italic'], ['Goldich-BlackItalic', 'Goldich Black Italic'], ['Impact', 'Impact'], ['Segoe UI Black', 'Segoe UI Black']];
export const ADDS = {
  line: { label: 'Line of text', make: () => ({ type: 'text', text: 'SHOWCASE', font: 'Goldich-Black', size: 84, color: '#ffffff', style: 'white', x: 140, y: 560 }) },
  newSkin: { label: '"New skin" badge', make: () => ({ type: 'badge', text: 'NEW SKIN', color: 'accent', textColor: '#ffffff', x: 460, y: 160, rot: -4 }) },
  free: { label: '"Free" badge', make: () => ({ type: 'badge', text: 'FREE', color: '#29c46a', textColor: '#ffffff', x: 400, y: 160, rot: -4 }) },
  custom: { label: '"Custom skin" badge', make: () => ({ type: 'badge', text: 'CUSTOM SKIN', color: 'accent', textColor: '#ffffff', x: 500, y: 160, rot: 0 }) },
  showcase: { label: '"Showcase" badge', make: () => ({ type: 'badge', text: 'SHOWCASE', color: '#ffffff', textColor: '#16141c', x: 470, y: 160, rot: 0 }) },
  icon: { label: 'Champion icon', make: () => ({ type: 'icon', x: 150, y: 160, size: 190, ring: 'accent' }) },
  arrow: { label: 'Arrow', make: () => ({ type: 'arrow', x: 1120, y: 380, len: 300, angle: -30, color: 'accent' }) },
  circle: { label: 'Circle', make: () => ({ type: 'circle', x: 1400, y: 420, w: 360, h: 300, color: 'accent' }) },
};
const colourOf = (c, shift) => (c === 'accent' ? shift(DESIGN) : hexToRgb(c || '#ffffff'));

/**
 * The layer for something added: a text layer (drawn like the template's titles) or a layer that draws itself.
 * `env`: { fontFamily(name), iconFor() -> canvas|null }.
 */
export function makeLayer(def, env) {
  const base = { id: def.id, name: def.type, hidden: false, opacity: 1, blend: 'normal', clip: false, added: true };
  if (def.type === 'text') {
    return { ...base, kind: 'text', text: def.text, font: def.font, size: def.size, transform: [1, 0, 0, 1, def.x, def.y], caps: true, tracking: 0,
      color: hexToRgb(def.color || '#ffffff'), effects: null, accent: true, def };
  }
  return { ...base, kind: 'custom', def, draw: (e, shift) => draw(def, e, shift, env) };
}

function draw(def, e, shift, env) {
  const s = e.scale ?? 1;
  if (def.type === 'badge') return badge(def, e, s, shift, env);
  if (def.type === 'icon') return icon(def, s, shift, env);
  if (def.type === 'arrow') return arrow(def, s, shift);
  return ring(def, s, shift);
}
// a badge: rounded label, slightly tilted, with a soft shadow under it
function badge(def, e, s, shift, env) {
  const text = String(e.text ?? def.text).toUpperCase(), fs = 58 * s, padX = 30 * s, padY = 16 * s;
  const m = canvas(1, 1).getContext('2d');
  m.font = `${fs}px "${env.fontFamily('Goldich-Black')}"`;
  const tm = m.measureText(text), tw = tm.width, th = fs * 0.78;
  const w = tw + padX * 2, h = th + padY * 2, pad = 40 * s, rot = ((def.rot || 0) * Math.PI) / 180;
  const side = Math.hypot(w, h) + pad * 2, c = canvas(side, side), g = c.getContext('2d');
  g.translate(side / 2, side / 2); g.rotate(rot);
  g.shadowColor = 'rgba(0,0,0,.55)'; g.shadowBlur = 24 * s; g.shadowOffsetY = 8 * s;
  g.fillStyle = css(colourOf(def.color, shift));
  g.beginPath(); g.roundRect(-w / 2, -h / 2, w, h, h * 0.28); g.fill();
  g.shadowColor = 'transparent';
  g.fillStyle = css(colourOf(def.textColor, shift));
  g.font = m.font; g.textAlign = 'center'; g.textBaseline = 'alphabetic';
  g.fillText(text, 0, th / 2);
  return { canvas: c, x: def.x - side / 2, y: def.y - side / 2, box: { x: def.x - w / 2, y: def.y - h / 2, w, h } };
}
// the champion's icon in a round frame of the accent colour
function icon(def, s, shift, env) {
  const r = (def.size / 2) * s, ringW = 9 * s, pad = 30 * s, side = (r + ringW + pad) * 2, c = canvas(side, side), g = c.getContext('2d');
  const img = env.iconFor();
  g.translate(side / 2, side / 2);
  g.shadowColor = 'rgba(0,0,0,.6)'; g.shadowBlur = 26 * s; g.shadowOffsetY = 8 * s;
  g.fillStyle = css(colourOf(def.ring, shift));
  g.beginPath(); g.arc(0, 0, r + ringW, 0, Math.PI * 2); g.fill();
  g.shadowColor = 'transparent';
  g.save(); g.beginPath(); g.arc(0, 0, r, 0, Math.PI * 2); g.clip();
  if (img) { const k = (r * 2) / Math.min(img.width, img.height) * 1.12; g.drawImage(img, (-img.width * k) / 2, (-img.height * k) / 2, img.width * k, img.height * k); }
  else { g.fillStyle = '#222'; g.fillRect(-r, -r, r * 2, r * 2); }
  g.restore();
  return { canvas: c, x: def.x - side / 2, y: def.y - side / 2, box: { x: def.x - r - ringW, y: def.y - r - ringW, w: (r + ringW) * 2, h: (r + ringW) * 2 } };
}
// a thick arrow with a dark edge, pointing along `angle` (degrees, 0 = right)
function arrow(def, s, shift) {
  const len = def.len * s, wd = 30 * s, head = 80 * s, pad = 40 * s, side = len + head + pad * 2, c = canvas(side, side), g = c.getContext('2d');
  const a = ((def.angle || 0) * Math.PI) / 180;
  g.translate(side / 2, side / 2); g.rotate(a);
  const path = new Path2D();
  path.moveTo(-len / 2, -wd / 2); path.lineTo(len / 2 - head * 0.6, -wd / 2); path.lineTo(len / 2 - head * 0.6, -head / 2);
  path.lineTo(len / 2 + head * 0.4, 0); path.lineTo(len / 2 - head * 0.6, head / 2); path.lineTo(len / 2 - head * 0.6, wd / 2); path.lineTo(-len / 2, wd / 2); path.closePath();
  g.shadowColor = 'rgba(0,0,0,.6)'; g.shadowBlur = 20 * s; g.shadowOffsetY = 6 * s;
  g.lineJoin = 'round'; g.lineWidth = 10 * s; g.strokeStyle = 'rgba(10,8,14,.9)'; g.stroke(path);
  g.shadowColor = 'transparent';
  g.fillStyle = css(colourOf(def.color, shift)); g.fill(path);
  const ext = (len + head) / 2;
  return { canvas: c, x: def.x - side / 2, y: def.y - side / 2, box: { x: def.x - ext, y: def.y - ext, w: ext * 2, h: ext * 2 } };
}
// a hand-drawn looking ring to circle something
function ring(def, s, shift) {
  const w = def.w * s, h = def.h * s, lw = 14 * s, pad = 40 * s, c = canvas(w + pad * 2, h + pad * 2), g = c.getContext('2d');
  g.translate(c.width / 2, c.height / 2);
  g.shadowColor = 'rgba(0,0,0,.55)'; g.shadowBlur = 18 * s;
  g.strokeStyle = css(colourOf(def.color, shift)); g.lineWidth = lw; g.lineCap = 'round';
  g.beginPath(); g.ellipse(0, 0, w / 2, h / 2, -0.08, 0.15, Math.PI * 2 + 0.35); g.stroke();
  return { canvas: c, x: def.x - c.width / 2, y: def.y - c.height / 2, box: { x: def.x - w / 2, y: def.y - h / 2, w, h } };
}

/* ---------- the finishing grade over the whole thumbnail ---------- */
export const FINISHES = {
  none: { label: 'None', v: { contrast: 1, saturation: 1, brightness: 1, vignette: 0, warmth: 0 } },
  punchy: { label: 'Punchy', v: { contrast: 1.15, saturation: 1.25, brightness: 1.03, vignette: 0.25, warmth: 0 } },
  warm: { label: 'Warm', v: { contrast: 1.08, saturation: 1.1, brightness: 1.02, vignette: 0.2, warmth: 0.35 } },
  cool: { label: 'Cool', v: { contrast: 1.08, saturation: 1.05, brightness: 1, vignette: 0.2, warmth: -0.35 } },
  moody: { label: 'Moody', v: { contrast: 1.2, saturation: 0.9, brightness: 0.92, vignette: 0.5, warmth: 0 } },
};
/** The whole picture graded: contrast, saturation, brightness, warmth and darker corners. Returns a new canvas. */
export function finish(src, f) {
  if (!f || (f.contrast === 1 && f.saturation === 1 && f.brightness === 1 && !f.vignette && !f.warmth)) return src;
  const c = canvas(src.width, src.height), g = c.getContext('2d');
  g.filter = `contrast(${f.contrast ?? 1}) saturate(${f.saturation ?? 1}) brightness(${f.brightness ?? 1})`;
  g.drawImage(src, 0, 0);
  g.filter = 'none';
  if (f.warmth) {
    g.globalCompositeOperation = 'soft-light';
    g.fillStyle = f.warmth > 0 ? `rgba(255,150,60,${f.warmth * 0.5})` : `rgba(60,140,255,${-f.warmth * 0.5})`;
    g.fillRect(0, 0, c.width, c.height);
  }
  if (f.vignette) {
    g.globalCompositeOperation = 'multiply';
    const r = g.createRadialGradient(c.width / 2, c.height / 2, c.height * 0.35, c.width / 2, c.height / 2, c.width * 0.62);
    r.addColorStop(0, 'rgba(0,0,0,0)'); r.addColorStop(1, `rgba(0,0,0,${f.vignette * 0.85})`);
    g.fillStyle = r; g.fillRect(0, 0, c.width, c.height);
  }
  return c;
}

/* ---------- where YouTube puts things over a thumbnail (in the 1920 x 1080 picture) ---------- */
export const SAFE = [
  { label: 'Video length', x: 1920 - 36 - 222, y: 1080 - 36 - 80, w: 222, h: 80 },
  { label: 'Watch later', x: 1920 - 30 - 96, y: 30, w: 96, h: 96 },
  { label: 'Add to queue', x: 1920 - 30 - 96, y: 30 + 96 + 16, w: 96, h: 96 },
];
