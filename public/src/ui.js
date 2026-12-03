// The control kit for the side panels. Every control is bound to a key of an object and
// re-reads it on refreshAll(), so presets, resets and undo update the whole UI.
// Look and spacing come from system.css and ui.css (the design in /design).

// Each refresher may belong to a control's element: once that element has been on the page and is gone (its panel
// was rebuilt: parts list, model row, scene tiles, dialogs) the refresher is dropped, with its cleanup. Without this
// every rebuild added refreshers for good, keeping old characters alive and making every slider drag slower.
let refreshers = [];
export function refreshAll() {
  let gone = false;
  for (const r of refreshers) {
    if (r.node) {
      if (r.node.isConnected) r.seen = true;
      else if (r.seen) { r.dead = true; gone = true; r.cleanup?.(); continue; }
    }
    r.fn();
  }
  if (gone) refreshers = refreshers.filter((r) => !r.dead);
}
export function onRefresh(fn, node = null, cleanup = null) { refreshers.push({ fn, node, cleanup, seen: !!node?.isConnected }); fn(); }

export function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k === 'html') node.innerHTML = v;
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of [].concat(children)) if (c != null) node.append(c);
  return node;
}

/* ---------- icons ---------- */

/** An icon from the sprite in index.html. */
export function icon(id, cls = 'i') {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', cls);
  const use = document.createElementNS(ns, 'use');
  use.setAttribute('href', '#' + id);
  svg.append(use);
  return svg;
}
/** Outline icon that turns into its filled twin when the parent gets the "on" class. */
export const swapIcon = (id) => el('span', { class: 'swap' }, [icon(id), icon(id + '-fill')]);

export function iconButton(id, tip, onClick, { key, cls = '' } = {}) {
  const b = el('button', { class: 'ib ' + cls, 'data-tip': tip, 'data-key': key || null }, [icon(id)]);
  if (onClick) b.addEventListener('click', onClick);
  return b;
}

/* ---------- panel structure ---------- */

/** Panel title row: a title, an optional count and an optional icon button on the right. */
export function header(parent, title, { count, action } = {}) {
  const h2 = el('h2', {}, [title]);
  const small = el('small');
  if (count != null) { small.textContent = count; h2.append(small); }
  const row = el('div', { class: 'ph' }, [h2]);
  if (action) row.append(action);
  parent.append(row);
  row.setTitle = (t) => { h2.firstChild.textContent = t; };
  row.setCount = (c) => { small.textContent = c ?? ''; if (!small.parentNode) h2.append(small); };
  return row;
}

/** A titled section with rows inside. */
export function group(parent, title, hint, { action } = {}) {
  const rows = el('div', { class: 'rows' });
  const head = el('div', { class: 'sec-h' }, [el('h3', { text: title || '' })]);
  if (hint) head.append(el('span', { class: 'hint', text: hint }));
  if (action) head.append(action);
  const sec = el('div', { class: 'sec' }, title ? [head, rows] : [rows]);
  parent.append(sec);
  rows.section = sec; rows.head = head;
  return rows;
}

/** A section that opens and closes from its header, for the rarely used controls. */
export function more(parent, title = 'More') {
  const rows = el('div', { class: 'rows' });
  const sec = el('details', { class: 'sec more' }, [el('summary', { class: 'sec-h' }, [el('h3', { text: title }), icon('chevron', 'i chev')]), rows]);
  parent.append(sec);
  rows.section = sec;
  return rows;
}

export const note = (parent, text) => parent.appendChild(el('div', { class: 'note', text }));

/** Show `node` only while test() is true (re-checked on every refresh). */
export function showWhen(node, test) {
  onRefresh(() => { node.hidden = !test(); }, node);
  return node;
}

/* ---------- slider ---------- */

const decimals = (step) => Math.max(0, Math.min(4, Math.ceil(-Math.log10(step))));

/**
 * A fill bar: one rounded bar with the name on the left and the value on the right. Drag anywhere on it to set
 * the value; the fill shows how far it is from zero (from the middle when the range goes both ways).
 * Click the number to type one, double-click the name to go back to the default, arrow keys nudge it.
 * `show` turns the stored value into the number shown (for percentages); `parse` turns it back.
 */
export function slider(parent, label, obj, key, { min, max, step = 0.01, log = false, unit = '', onChange, title, show: fmt, parse } = {}) {
  const def = obj[key];
  const digits = decimals(step);
  const toPos = (v) => (log ? Math.log(v / min) / Math.log(max / min) : (v - min) / (max - min));
  const fromPos = (p) => (log ? min * Math.pow(max / min, p) : min + p * (max - min));
  const centred = !log && min < 0 && max > 0;
  const val = el('input', { class: 'val', type: 'text', spellcheck: 'false', tabindex: -1 });
  const lab = el('span', { class: 'lbl', text: label });
  const fill = el('span', { class: 'fill' });
  const row = el('div', { class: 'fbar', tabindex: 0, role: 'slider', 'aria-label': label, title: (title ? title + '. ' : '') + 'Drag to change, double-click the name to reset' },
    [centred ? el('span', { class: 'zero' }) : null, fill, lab, val]);
  const text = (v) => (fmt ? fmt(v) : v.toFixed(digits)) + unit;
  const draw = () => {
    const v = obj[key];
    const p = Math.min(1, Math.max(0, toPos(v))) * 100, z = centred ? toPos(0) * 100 : 0;
    fill.style.left = Math.min(p, z) + '%';
    fill.style.width = Math.abs(p - z) + '%';
    fill.classList.toggle('neg', p < z);
    row.setAttribute('aria-valuenow', v);
    if (document.activeElement !== val) val.value = text(v);
    val.style.width = `calc(${Math.max(2, val.value.length) + 1}ch + 16px)`; // room for the unit plus the field's own padding
  };
  const set = (v) => {
    v = Math.min(max, Math.max(min, v));
    v = Math.round(v / step) * step;
    obj[key] = Number(v.toFixed(6));
    draw();
    onChange?.(obj[key]);
  };
  const at = (e) => { const r = row.getBoundingClientRect(); set(fromPos(Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)))); };
  // a press that moves is a drag; a press on the number that doesn't move opens it for typing
  let down = null;
  row.addEventListener('pointerdown', (e) => {
    if (e.button || document.activeElement === val) return;
    down = { x: e.clientX, onValue: e.target === val, dragging: false };
    row.setPointerCapture(e.pointerId);
    e.preventDefault();
    row.focus({ preventScroll: true });
  });
  row.addEventListener('pointermove', (e) => {
    if (!down) return;
    if (!down.dragging && Math.abs(e.clientX - down.x) < 3) return;
    down.dragging = true;
    row.classList.add('drag');
    at(e);
  });
  const stop = (e) => {
    if (!down) return;
    const { dragging, onValue } = down;
    down = null;
    row.classList.remove('drag');
    if (dragging) row.dispatchEvent(new CustomEvent('commit', { bubbles: true }));
    else if (onValue) { val.focus(); val.select(); }
    else if (e.type === 'pointerup') at(e);
  };
  row.addEventListener('pointerup', stop);
  row.addEventListener('pointercancel', stop);
  row.addEventListener('keydown', (e) => {
    if (e.target === val) return;
    const k = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 }[e.key];
    if (!k) return;
    e.preventDefault(); e.stopPropagation();
    set(log ? obj[key] * Math.pow(max / min, k * (e.shiftKey ? 0.05 : 0.01)) : obj[key] + k * step * (e.shiftKey ? 10 : 1));
  });
  val.addEventListener('change', () => { const v = parseFloat(val.value); if (Number.isFinite(v)) set(parse ? parse(v) : v); val.blur(); draw(); });
  val.addEventListener('blur', draw);
  val.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === 'Escape') val.blur(); e.stopPropagation(); });
  lab.addEventListener('dblclick', () => set(def));
  onRefresh(draw, row);
  parent.append(row);
  return row;
}

/**
 * Two (or more) buttons side by side, as in the pose panel: either plain actions, or a choice where the
 * picked one is filled. items: [{ label, value?, icon?, onClick? }]; pass { get, set } to make it a choice.
 */
export function pair(parent, items, { get, set } = {}) {
  const row = el('div', { class: 'pairrow' });
  const all = items.map((it) => {
    const b = el('button', { type: 'button', class: 'pb', title: it.title || null }, [it.icon ? icon(it.icon) : null, it.label]);
    b.addEventListener('click', () => (set ? set(it.value) : it.onClick?.(b)));
    it.ref?.(b);
    row.append(b);
    return [it, b];
  });
  if (get) onRefresh(() => { for (const [it, b] of all) b.classList.toggle('on', get() === it.value); }, row);
  parent.append(row);
  return row;
}
/** Formatting for 0–1 amounts shown as percentages. */
export const pct = { show: (v) => String(Math.round(v * 100)), parse: (v) => v / 100, unit: ' %' };

/* ---------- small controls ---------- */

/** Label on the left, control on the right. */
export function prop(parent, label, control) {
  const row = el('div', { class: 'prop' }, [el('span', { class: 'pl', text: label }), control]);
  parent.append(row);
  return row;
}

export function color(parent, label, obj, key, { onChange } = {}) {
  const input = el('input', { type: 'color' });
  const hex = el('span', { class: 'hex' });
  // one bar like the sliders: name left, hex and swatch right; the whole row opens the picker
  const row = el('label', { class: 'cfield' }, [el('span', { class: 'lab', text: label }), hex, el('span', { class: 'chip' }, [input])]);
  input.addEventListener('input', () => { obj[key] = input.value; hex.textContent = input.value.slice(1).toUpperCase(); onChange?.(obj[key]); });
  onRefresh(() => { input.value = obj[key]; hex.textContent = String(obj[key]).slice(1).toUpperCase(); }, row);
  parent.append(row);
  return row;
}

/** A field that opens a menu. options: [[value, text, side note?], ...]; '-' draws a divider. */
export function select(parent, label, obj, key, options, { onChange, up = false, inline } = {}) {
  inline = inline || label; // the name sits inside the field, like the sliders
  const numeric = typeof obj[key] === 'number';
  const current = el('span', { class: 'cur' });
  const button = el('button', { class: 'sf', type: 'button' }, [inline ? el('span', { class: 'lab', text: inline }) : null, current, icon('chevron')]);
  const menu = el('div', { class: 'menu' + (up ? ' up' : '') });
  const wrap = el('div', { class: 'select' }, [button, menu]);
  const items = [];
  for (const o of options) {
    if (o === '-') { menu.append(el('hr')); continue; }
    const [value, text, side] = o;
    const b = el('button', { type: 'button' }, [icon('check'), el('span', { text }), side ? el('small', { text: side }) : null]);
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      obj[key] = numeric ? Number(value) : value;
      close();
      onChange?.(obj[key]);
      refreshAll();
    });
    items.push([String(value), text, b]);
    menu.append(b);
  }
  const close = () => wrap.classList.remove('open');
  button.addEventListener('click', (e) => {
    e.stopPropagation();
    const open = !wrap.classList.contains('open');
    document.querySelectorAll('.select.open').forEach((s) => s.classList.remove('open'));
    wrap.classList.toggle('open', open);
  });
  document.addEventListener('click', close);
  onRefresh(() => {
    const v = String(obj[key]);
    for (const [value, text, b] of items) { b.classList.toggle('on', value === v); if (value === v) current.textContent = text; }
  }, wrap, () => document.removeEventListener('click', close));
  parent.append(wrap);
  return wrap;
}

export function toggle(parent, label, obj, key, { onChange } = {}) {
  const row = el('button', { class: 'switch-row', type: 'button' }, [el('span', { text: label }), el('span', { class: 'sw' })]);
  row.addEventListener('click', () => { obj[key] = !obj[key]; row.classList.toggle('on', !!obj[key]); onChange?.(obj[key]); });
  onRefresh(() => { row.classList.toggle('on', !!obj[key]); }, row);
  parent.append(row);
  return row;
}

export function buttons(parent, items, cls = 'btn-row') {
  const row = el('div', { class: cls });
  for (const it of items) {
    const b = el('button', { class: 'btn ' + (it.cls || ''), title: it.title, type: 'button' }, [it.icon ? icon(it.icon) : null, it.label]);
    b.addEventListener('click', () => it.onClick(b));
    it.ref?.(b);
    row.append(b);
  }
  parent.append(row);
  return row;
}

/** Small one-click presets. `isActive(name)` marks the one that matches; `swatch(name)` adds colour dots. */
export function chips(parent, names, { onPick, isActive, swatch } = {}) {
  const row = el('div', { class: 'chips' });
  const all = names.map((name) => {
    const b = el('button', { class: 'chip', title: name, type: 'button' });
    for (const c of swatch?.(name) || []) b.append(el('i', { style: `background:${c}` }));
    b.append(name);
    b.addEventListener('click', () => onPick(name));
    row.append(b);
    return [name, b];
  });
  if (isActive) onRefresh(() => { for (const [name, b] of all) b.classList.toggle('on', !!isActive(name)); });
  parent.append(row);
  return row;
}

/** Two-colour swatches for edge-light presets. */
export function swatches(parent, names, { colors, onPick, isActive }) {
  const row = el('div', { class: 'swatches' });
  const all = names.map((name) => {
    const [a, b] = colors(name);
    const s = el('button', { class: 'swc' + (a ? '' : ' none'), 'data-tip': name, type: 'button', style: a ? `background:linear-gradient(135deg, ${a} 50%, ${b || a} 50%)` : null });
    s.addEventListener('click', () => onPick(name));
    row.append(s);
    return [name, s];
  });
  onRefresh(() => { for (const [name, s] of all) s.classList.toggle('on', !!isActive(name)); });
  parent.append(row);
  return row;
}

/**
 * List of presets with a small picture (canvas or image) and a one-line description.
 * items: [{ name, desc, thumb? }]. Returns { rows: Map(name -> row) }.
 */
export function list(parent, items, { onPick, isActive }) {
  // a list without previews drops the picture column instead of showing empty squares
  const plain = !items.some((it) => it.thumb);
  const box = el('div', { class: 'list' + (plain ? ' plain' : '') });
  const rows = new Map();
  for (const it of items) {
    const pic = plain ? null : it.thumb || el('span', { class: 'img' });
    const row = el('button', { class: 'lrow', type: 'button', title: it.desc ? `${it.name} · ${it.desc}` : it.name }, [pic, el('span', { class: 'tx' }, [el('b', { text: it.name }), it.desc ? el('small', { text: it.desc }) : null]), icon('check')]);
    row.addEventListener('click', () => onPick(it.name));
    rows.set(it.name, row);
    box.append(row);
  }
  if (isActive) onRefresh(() => { for (const [name, r] of rows) r.classList.toggle('on', !!isActive(name)); });
  parent.append(box);
  return { box, rows };
}

/**
 * Grid of picture tiles, two per row: a preview (canvas, image or drawing), the name, and an optional short line.
 * items: [{ name, desc?, media }]. shape: 'tall' (4:5) or 'wide' (16:10). Returns { grid, tiles: Map(name -> tile) }.
 */
export function tiles(parent, items, { onPick, isActive, shape = 'tall' }) {
  const grid = el('div', { class: 'tiles' + (shape === 'wide' ? ' wide' : '') });
  const all = new Map();
  for (const it of items) {
    const tile = el('button', { class: 'tile', type: 'button', title: it.desc ? `${it.name} · ${it.desc}` : it.name }, [
      el('span', { class: 'img' }, [it.media]),
      el('span', { class: 'n' }, [el('span', { text: it.name })]),
      it.desc ? el('span', { class: 'd', text: it.desc }) : null,
    ]);
    tile.addEventListener('click', () => onPick(it.name));
    all.set(it.name, tile);
    grid.append(tile);
  }
  if (isActive) onRefresh(() => { for (const [name, t] of all) t.classList.toggle('on', !!isActive(name)); });
  parent.append(el('div', { class: 'grid' }, [grid]));
  return { grid, tiles: all };
}

/* ---------- sliding selections ---------- */

/**
 * Segmented control or tab row whose highlight slides to the chosen item.
 * kind: 'seg' (pill thumb), 'tabs' (underline), 'tools' (gold square with filled icons).
 */
export function slideGroup(host, kind, items, { get, set }) {
  host.classList.add(kind === 'tabs' ? 'tabs' : kind === 'tools' ? 'tooltabs' : 'seg');
  const ind = el('span', { class: kind === 'tabs' ? 'line' : kind === 'tools' ? 'ind' : 'thumb' });
  host.replaceChildren(ind);
  const buttons = items.map((it) => {
    const b = el('button', { type: 'button', class: kind === 'tools' ? 'tb' : '', 'data-v': it.value, 'data-tip': kind === 'tools' ? it.label : null, 'data-key': it.key || null });
    if (kind === 'tools') { b.append(icon('t-' + it.icon), el('span', { class: 'tl', text: it.label })); if (it.badge) b.append(it.badge); }
    else { b.append(it.label); if (it.count != null) b.append(el('i', { text: it.count })); }
    b.addEventListener('click', () => set(it.value));
    host.append(b);
    return b;
  });
  let first = true;
  // Tool switch: every slot gets an exact pixel width, so the old tool shrinking, the new one widening
  // and its name opening all run on one curve instead of jumping to a new layout.
  const sizeTools = (on) => {
    const inner = host.clientWidth - 6;
    const label = on.querySelector('.tl');
    const labelW = Math.ceil(label.scrollWidth);
    const onW = 9 + 16 + 5 + labelW + 10;
    const restW = (inner - onW) / (buttons.length - 1);
    if (first) host.classList.add('still');
    for (const b of buttons) {
      const isOn = b === on;
      b.style.flexBasis = (isOn ? onW : restW) + 'px';
      b.querySelector('.tl').style.maxWidth = isOn ? labelW + 'px' : '0px';
    }
    if (first) { void host.offsetWidth; host.classList.remove('still'); first = false; }
  };
  const place = () => {
    const v = get(), on = buttons.find((b) => b.dataset.v === String(v));
    buttons.forEach((b) => b.classList.toggle('on', b === on));
    ind.style.opacity = on ? 1 : 0;
    if (!on || !host.offsetParent) return;
    if (kind === 'tools') { sizeTools(on); return; }
    const inset = kind === 'tabs' ? 8 : 0;
    if (first) ind.style.transition = 'none';
    // measured to the fraction of a pixel (offsetLeft rounds), so the highlight sits exactly under its label
    const hr = host.getBoundingClientRect(), br = on.getBoundingClientRect();
    ind.style.transform = `translateX(${br.left - hr.left - host.clientLeft + inset}px)`;
    ind.style.width = (br.width - inset * 2) + 'px';
    if (first) { void ind.offsetWidth; ind.style.transition = ''; first = false; }
  };
  onRefresh(place);
  // measure again whenever anything changes size, including when the font finishes loading
  const ro = new ResizeObserver(() => place());
  ro.observe(host);
  for (const b of buttons) ro.observe(b);
  document.fonts?.ready.then(() => place());
  host.place = place;
  host.buttons = buttons;
  return host;
}

/* ---------- tooltips ---------- */

let tipTimer = 0, warmUntil = 0;
export function initTooltips() {
  const tip = el('div', { class: 'tip' });
  document.body.append(tip);
  document.addEventListener('pointerover', (e) => {
    const t = e.target.closest?.('[data-tip]');
    if (!t) return;
    clearTimeout(tipTimer);
    tipTimer = setTimeout(() => {
      if (!t.isConnected) return;
      tip.replaceChildren(t.dataset.tip, ...(t.dataset.key ? [el('kbd', { text: t.dataset.key })] : []));
      const r = t.getBoundingClientRect();
      const left = Math.min(window.innerWidth - tip.offsetWidth - 8, Math.max(8, r.left + r.width / 2 - tip.offsetWidth / 2));
      const below = r.bottom + 6 + tip.offsetHeight < window.innerHeight;
      tip.style.left = left + 'px';
      tip.style.top = (below ? r.bottom + 6 : r.top - 6 - tip.offsetHeight) + 'px';
      tip.classList.add('show');
    }, performance.now() < warmUntil ? 0 : 500);
  });
  document.addEventListener('pointerout', (e) => {
    if (!e.target.closest?.('[data-tip]')) return;
    clearTimeout(tipTimer);
    if (tip.classList.contains('show')) warmUntil = performance.now() + 300;
    tip.classList.remove('show');
  });
  document.addEventListener('pointerdown', () => { clearTimeout(tipTimer); tip.classList.remove('show'); });
}

/* ---------- messages ---------- */

export function toast(message, kind = '', action = null) {
  const t = el('div', { class: 'toast ' + kind }, [
    el('span', { class: 'dot' }, [icon(kind === 'error' ? 'close' : kind === 'info' ? 'lock' : 'check')]),
    el('span', { class: 'msg', text: message }),
  ]);
  if (action) t.append(el('button', { class: 'btn quiet', type: 'button', text: action.label, onclick: () => { action.run(); hide(); } }));
  const hide = () => { t.classList.add('out'); setTimeout(() => t.remove(), 220); };
  document.getElementById('toasts').append(t);
  setTimeout(hide, kind === 'error' ? 9000 : 4500);
}
