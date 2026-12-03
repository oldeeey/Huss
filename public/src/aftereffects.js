// "Send to After Effects": renders the intro into the Spotlight project's Footages\<Skin>\ folder together
// with the ability icons and a skinshot.json (names, colours), then asks After Effects to load it through
// the Ability Bar script. Everything shown here can be changed before sending.
import * as ui from './ui.js';
import { decodeTexture } from './formats/tex.js';

const SLOTS = ['Q', 'W', 'E', 'R'];

export function createAfterEffects({ cine, state, video, native, skinTitle, previewView }) {
  const $ = (id) => document.getElementById(id);
  const form = { champion: '', champId: '', skin: '', accent: '#e2c89e', text: '#ffffff', icons: 'league', intro: true, introSeconds: 0, outro: true, outroSeconds: 5,
    // Deadlock: the hero, the "MADE BY" credit (kept for every skin) and an optional gameplay recording
    hero: '', credit: '', gameplay: '' };
  // a Deadlock skin goes to the Deadlock template (Deadlock Source.aep) instead of the Spotlight one
  const isDeadlock = () => state.lib?.game === 'deadlock';
  const CREDIT_KEY = 'skinshot.ae.credit';
  let champions = null;    // every champion in the game: [{ id: 'monkeyking', name: 'Wukong' }]
  // League's own icons (from the game) and the skin's custom ones: Q/W/E/R/P -> { url, png }
  let sets = { league: {}, skin: {} };
  const chosen = () => (form.icons === 'skin' && Object.keys(sets.skin).length ? sets.skin : sets.league);
  let suggestions = [];    // accent colours picked from the skin
  let root = null;

  /* ---------- the skin's own colours ---------- */
  function hex([r, g, b]) { return '#' + [r, g, b].map((v) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, '0')).join(''); }
  function hsv(r, g, b) {
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
    let h = 0;
    if (d) h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return [(h * 60 + 360) % 360, mx ? d / mx : 0, mx / 255];
  }
  function fromHsv(h, s, v) {
    const c = v * s, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = v - c;
    const [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
    return [(r + m) * 255, (g + m) * 255, (b + m) * 255];
  }
  /** The strongest colours on the character, as accents bright enough for titles and frames. */
  function skinColours() {
    const img = cine.renderThumb({ width: 160, height: 200, samples: 2, view: previewView() });
    if (!img) return [];
    const bins = Array.from({ length: 24 }, () => ({ w: 0, r: 0, g: 0, b: 0 }));
    const d = img.data;
    for (let i = 0; i < d.length; i += 4) {
      if (d[i + 3] < 200) continue;
      const [h, s, v] = hsv(d[i], d[i + 1], d[i + 2]);
      if (s < 0.25 || v < 0.25) continue;            // greys and shadows say little about the skin
      const w = s * s * v, bin = bins[Math.floor(h / 15) % 24];
      bin.w += w; bin.r += d[i] * w; bin.g += d[i + 1] * w; bin.b += d[i + 2] * w;
    }
    const picked = [];
    for (const bin of bins.map((b, i) => ({ ...b, i })).sort((a, b) => b.w - a.w)) {
      if (bin.w <= 0 || picked.length >= 5) break;
      if (picked.some((p) => Math.min(Math.abs(p.i - bin.i), 24 - Math.abs(p.i - bin.i)) < 2)) continue; // keep them distinct
      const [h, s, v] = hsv(bin.r / bin.w, bin.g / bin.w, bin.b / bin.w);
      picked.push({ i: bin.i, colour: hex(fromHsv(h, Math.min(0.85, Math.max(0.5, s)), Math.max(0.88, v))) });
    }
    return picked.map((p) => p.colour);
  }

  /* ---------- ability icons ---------- */
  async function decode(list) {
    const out = {};
    for (const [slot, ic] of Object.entries(list || {})) {
      try {
        const raw = Uint8Array.from(atob(ic.data), (c) => c.charCodeAt(0));
        const t = decodeTexture(raw, ic.name);
        const c = document.createElement('canvas'); c.width = t.width; c.height = t.height;
        c.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(t.data.buffer, t.data.byteOffset, t.data.byteLength), t.width, t.height), 0, 0);
        const blob = await new Promise((res) => c.toBlob(res, 'image/png'));
        out[slot] = { url: c.toDataURL('image/png'), png: new Uint8Array(await blob.arrayBuffer()) };
      } catch { /* that one stays empty */ }
    }
    return out;
  }
  // League's icons for the chosen champion; the skin's own icons for the skin's champion
  async function loadIcons() {
    sets = { league: {}, skin: {} };
    const own = state.model?.champion, champ = form.champId || own;
    if (!champ || !state.lib) return;
    try {
      const r = await (await fetch(`/api/ability-icons?c=${encodeURIComponent(champ)}&sc=${encodeURIComponent(own || champ)}&root=${encodeURIComponent(state.lib.root)}`)).json();
      sets = { league: await decode(r.league), skin: await decode(r.skin) };
    } catch { /* no icons: After Effects downloads them by name */ }
  }

  /* ---------- the dialog ---------- */
  const sheet = ui.el('div', { class: 'sheet', role: 'dialog', 'aria-label': 'Send to After Effects' });
  const veil = ui.el('div', { id: 'ae-dialog', class: 'veil', hidden: true }, [sheet]);
  document.getElementById('stage').append(veil);
  veil.addEventListener('pointerdown', (e) => { if (e.target === veil) close(); });
  document.addEventListener('keydown', (e) => { if (!veil.hidden && e.key === 'Escape') close(); });

  function textRow(label, key, placeholder) {
    const input = ui.el('input', { type: 'text', spellcheck: 'false', placeholder });
    input.addEventListener('input', () => { form[key] = input.value; folderLine(); });
    input.addEventListener('keydown', (e) => e.stopPropagation());
    ui.onRefresh(() => { if (document.activeElement !== input) input.value = form[key]; });
    return ui.el('label', { class: 'tfield' }, [ui.el('span', { class: 'lab', text: label }), input]);
  }
  /* ---------- champion picker: every champion of the game, with its icon, and a search ---------- */
  // Every champion icon arrives in one request when the dialog first opens and is decoded in small batches,
  // so the list shows them at once (fetching each row as it scrolled in left empty frames for seconds).
  const iconCache = new Map();   // champion id -> 48px data URL ('' when the game has none)
  const iconWaiters = new Set(); // rows waiting for icons that are still decoding
  let iconsLoading = null;
  function toThumb(bytes, id) {
    const t = decodeTexture(bytes, id);
    const big = document.createElement('canvas'); big.width = t.width; big.height = t.height;
    big.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(t.data.buffer, t.data.byteOffset, t.data.byteLength), t.width, t.height), 0, 0);
    const c = document.createElement('canvas'); c.width = c.height = 48;   // 24px at 2x
    const g = c.getContext('2d'); g.imageSmoothingQuality = 'high'; g.drawImage(big, 0, 0, 48, 48);
    return c.toDataURL('image/png');
  }
  function loadAllIcons() {
    if (iconsLoading) return iconsLoading;
    return (iconsLoading = (async () => {
      let all = {};
      try { all = (await (await fetch('/api/champion-icons')).json()).icons || {}; } catch { /* letters only */ }
      const ids = Object.keys(all);
      for (let i = 0; i < ids.length; i++) {
        try { iconCache.set(ids[i], toThumb(Uint8Array.from(atob(all[ids[i]]), (ch) => ch.charCodeAt(0)), ids[i])); } catch { iconCache.set(ids[i], ''); }
        if (i % 24 === 23) { for (const f of iconWaiters) f(); await new Promise((r) => setTimeout(r, 0)); } // let the window breathe
      }
      for (const c of champions || []) if (!iconCache.has(c.id)) iconCache.set(c.id, '');
      for (const f of iconWaiters) f();
      iconWaiters.clear();
    })());
  }
  // a 24px avatar: the icon when ready, the champion's initial on a soft tile until then (or when there is none)
  function avatar(id, name) {
    const el = ui.el('span', { class: 'avt', text: (name || id || '?').charAt(0) });
    const paint = () => { const u = iconCache.get(id); if (u) { el.style.backgroundImage = `url(${u})`; el.textContent = ''; el.classList.add('has'); return true; } return iconCache.has(id); };
    if (!paint()) { const f = () => { if (paint()) iconWaiters.delete(f); }; iconWaiters.add(f); }
    return el;
  }
  async function champIcon(id) { await loadAllIcons(); return iconCache.get(id) || ''; }
  async function loadChampions() {
    if (champions) return champions;
    try { champions = (await (await fetch('/api/champions')).json()).champions || []; } catch { champions = []; }
    return champions;
  }
  const nameOf = (id) => champions?.find((c) => c.id === id)?.name || (id ? id.charAt(0).toUpperCase() + id.slice(1) : '');

  function champRow() {
    const img = ui.el('img', { class: 'cav', alt: '' });
    const label = ui.el('span', { class: 'cname' });
    const field = ui.el('button', { class: 'tfield pickfield', type: 'button', 'aria-haspopup': 'listbox' },
      [ui.el('span', { class: 'lab', text: 'Champion' }), img, label, ui.icon('chevron', 'i chev')]);
    const search = ui.el('input', { type: 'text', spellcheck: 'false', placeholder: 'Search champions' });
    const clear = ui.el('button', { class: 'cclear', type: 'button', title: 'Clear', hidden: true }, [ui.icon('close')]);
    const list = ui.el('div', { class: 'clist', role: 'listbox' });
    const menu = ui.el('div', { class: 'champmenu' }, [ui.el('label', { class: 'csearch' }, [ui.icon('search'), search, clear]), list]);
    const wrap = ui.el('div', { class: 'cpick' }, [field, menu]);
    let items = [], active = -1;
    clear.addEventListener('click', (e) => { e.preventDefault(); search.value = ''; fill(); search.focus(); });
    function show() {
      label.textContent = form.champion || 'Pick a champion';
      img.hidden = !form.champId;
      if (form.champId) champIcon(form.champId).then((u) => { img.src = u || ''; });
    }
    function fill() {
      const q = search.value.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
      clear.hidden = !search.value;
      items = (champions || []).filter((c) => !q || c.name.toLowerCase().replace(/[^a-z0-9]/g, '').includes(q) || c.id.includes(q));
      list.replaceChildren(...items.map((c, i) => {
        const b = ui.el('button', { type: 'button', class: 'citem' + (c.id === form.champId ? ' on' : ''), role: 'option', 'data-id': c.id },
          [avatar(c.id, c.name), ui.el('span', { text: c.name }), ui.icon('check')]);
        b.addEventListener('click', () => pick(c));
        b.addEventListener('pointermove', () => mark(i));
        return b;
      }));
      if (!items.length) list.append(ui.el('div', { class: 'cempty', text: 'No champion called that.' }));
      mark(Math.max(0, items.findIndex((c) => c.id === form.champId)), true);
    }
    function mark(i, scroll) {
      active = Math.max(0, Math.min(items.length - 1, i));
      [...list.children].forEach((b, k) => b.classList.toggle('act', k === active));
      if (scroll) list.children[active]?.scrollIntoView({ block: 'nearest' });
    }
    async function openMenu() {
      await loadChampions();
      search.value = '';
      fill();
      wrap.classList.add('open');
      requestAnimationFrame(() => { search.focus(); list.children[active]?.scrollIntoView({ block: 'center' }); });
    }
    function closeMenu() { wrap.classList.remove('open'); }
    function pick(c) {
      const changed = c.id !== form.champId;
      form.skin = withoutChampion(form.skin, c.name);
      form.champId = c.id; form.champion = c.name;
      closeMenu(); show(); folderLine(); ui.refreshAll();
      if (changed) loadIcons().then(drawIcons);   // League's icons follow the champion
    }
    field.addEventListener('click', (e) => { e.stopPropagation(); wrap.classList.contains('open') ? closeMenu() : openMenu(); });
    search.addEventListener('input', fill);
    search.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'ArrowDown') { e.preventDefault(); mark(active + 1, true); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); mark(active - 1, true); }
      else if (e.key === 'Enter') { e.preventDefault(); if (items[active]) pick(items[active]); }
      else if (e.key === 'Escape') { e.preventDefault(); closeMenu(); field.focus(); }
    });
    menu.addEventListener('pointerdown', (e) => e.stopPropagation());
    sheet.addEventListener('pointerdown', () => closeMenu());
    ui.onRefresh(show);
    show();
    return wrap;
  }

  let folderEl, iconBox, iconPick, swatchBox, sendBtn, checksEl;

  /* ---------- checks before sending: what would stop the send, or what it will do, said up front ---------- */
  let checkTimer = 0, checkRun = 0, remoteChecks = [];
  function localChecks() {
    const out = [];
    const who = isDeadlock() ? form.hero : form.champion;
    if (!String(who || '').trim() || !String(form.skin || '').trim()) out.push({ level: 'stop', text: `Fill in the ${isDeadlock() ? 'hero' : 'champion'} and the skin name.` });
    if (!String(form.credit || '').trim()) out.push({ level: 'warn', text: 'Made by is empty, so the outro credit keeps the name that is in the template.' });
    return out;
  }
  // the form's own checks (instant, as you type) and the app's (files, disk, After Effects: every 3 s)
  function drawChecks() {
    const order = { stop: 0, warn: 1, info: 2 };
    const list = [...localChecks(), ...remoteChecks].sort((a, b) => order[a.level] - order[b.level]);
    if (sendBtn) sendBtn.disabled = list.some((c) => c.level === 'stop');
    if (!checksEl) return list;
    checksEl.replaceChildren(...list.map((c) => ui.el('div', { class: 'chk ' + c.level, text: c.text })));
    checksEl.hidden = !list.length;
    return list;
  }
  async function runChecks() {
    const run = ++checkRun;
    let remote = [];
    try { remote = (await native?.ae?.check?.(isDeadlock() ? 'deadlock' : 'league', fullName())) || []; } catch { /* no checks from the app: none shown */ }
    if (run === checkRun) remoteChecks = remote;
    return drawChecks();
  }
  function watchChecks(on) {
    clearInterval(checkTimer);
    if (on) { runChecks(); checkTimer = setInterval(() => { if (!veil.hidden) runChecks(); }, 3000); }
  }
  // "Rimuru Tempest Talon" -> "Rimuru Tempest": the champion has its own field
  // the champion's whole name is taken out, so two-word champions work too ("Elder Dragon Aurelion Sol" -> "Elder Dragon")
  function withoutChampion(skin, champ) {
    const c = String(champ || '').trim();
    const s = String(skin || '').trim().replace(/\s+/g, ' ');
    if (!c) return s;
    const esc = c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
    const kept = s.replace(new RegExp('(^|\\s)' + esc + '(?=\\s|$)', 'gi'), ' ').replace(/\s+/g, ' ').trim();
    return kept || s;
  }
  // the folder and the project bin carry both: "Rimuru Tempest Talon", "Pool Party Briar"
  function fullName() { return [form.skin.trim(), (isDeadlock() ? form.hero : form.champion).trim()].filter(Boolean).join(' ') || 'Skin'; }
  function folderLine() { if (folderEl) folderEl.textContent = 'Footages\\' + fullName(); drawChecks(); }

  // the gameplay recording: a file chosen on disk, shown by its name, with a way to drop it again
  function clipRow() {
    const name = ui.el('span', { class: 'cname' });
    const clear = ui.el('button', { class: 'cclear', type: 'button', title: 'Leave the recording in the project as it is' }, [ui.icon('close')]);
    const field = ui.el('button', { class: 'tfield pickfield', type: 'button' }, [ui.el('span', { class: 'lab', text: 'Gameplay' }), name, clear]);
    const show = () => { name.textContent = form.gameplay ? form.gameplay.split(/[\\/]/).pop() : 'Keep the one in the project'; clear.hidden = !form.gameplay; field.title = form.gameplay || 'Choose your recording of the match'; };
    field.addEventListener('click', async () => { const f = await native?.ae?.pickClip?.(); if (f) { form.gameplay = f; show(); } });
    clear.addEventListener('click', (e) => { e.stopPropagation(); form.gameplay = ''; show(); });
    ui.onRefresh(show); show();
    return field;
  }
  function buildDeadlock() {
    sheet.replaceChildren(
      ui.el('div', { class: 'sh-head' }, [ui.el('b', { text: 'Send to After Effects' }), ui.iconButton('close', 'Close', close)]),
      ui.el('p', { class: 'sh-note', text: "Renders the intro, then loads it into the Deadlock project with these names and colour, saved as the skin's own project." }),
    );
    const names = ui.el('div', { class: 'rows' });
    names.append(textRow('Hero', 'hero', 'Pocket'), textRow('Skin', 'skin', 'Lawliet'), textRow('Made by', 'credit', 'airtomaszb98'));
    const colours = ui.el('div', { class: 'rows' });
    ui.color(colours, 'Theme colour', form, 'accent', { onChange: () => markSwatch() });
    swatchBox = ui.el('div', { class: 'sugg' });
    colours.append(swatchBox);
    const videos = ui.el('div', { class: 'rows' });
    ui.toggle(videos, 'Render the intro', form, 'intro', { onChange: () => ui.refreshAll() }).title = 'Renders the camera move on screen and puts it in place of the start clip';
    ui.showWhen(ui.slider(videos, 'Intro length', form, 'introSeconds', { min: 1, max: 10, step: 0.5, unit: ' s', title: 'The template is cut for a 2.5 s start clip' }), () => form.intro);
    videos.append(clipRow());
    folderEl = ui.el('span', { class: 'path' });
    sendBtn = ui.el('button', { class: 'pb main', type: 'button', text: 'Render and send', onclick: send });
    checksEl = ui.el('div', { class: 'checks', hidden: true, 'aria-live': 'polite' });
    sheet.append(
      ui.el('div', { class: 'sh-sec' }, [ui.el('span', { class: 'cap', text: 'Names' }), names]),
      ui.el('div', { class: 'sh-sec' }, [ui.el('span', { class: 'cap', text: 'Colour' }), colours]),
      ui.el('div', { class: 'sh-sec' }, [ui.el('span', { class: 'cap', text: 'Videos' }), videos]),
      ui.el('div', { class: 'sh-foot' }, [checksEl, ui.el('div', { class: 'where' }, [ui.icon('folder'), folderEl]),
        ui.el('div', { class: 'pairrow' }, [ui.el('button', { class: 'pb', type: 'button', text: 'Cancel', onclick: close }), sendBtn])]),
    );
  }

  function build() {
    if (isDeadlock()) return buildDeadlock();
    sheet.replaceChildren(
      ui.el('div', { class: 'sh-head' }, [ui.el('b', { text: 'Send to After Effects' }), ui.iconButton('close', 'Close', close)]),
      ui.el('p', { class: 'sh-note', text: "Renders the videos, then loads them into the Spotlight project with these names, colours and icons, saved as the skin's own project." }),
    );
    const names = ui.el('div', { class: 'rows' });
    // the outro's "CREATED BY:" credit (kept for every skin, like the Deadlock one)
    names.append(champRow(), textRow('Skin', 'skin', 'Pool Party'), textRow('Made by', 'credit', 'Daka'));
    const colours = ui.el('div', { class: 'rows' });
    ui.color(colours, 'Accent colour', form, 'accent', { onChange: () => markSwatch() });
    swatchBox = ui.el('div', { class: 'sugg' });
    colours.append(swatchBox);
    ui.color(colours, 'Text colour', form, 'text');
    const videos = ui.el('div', { class: 'rows' });
    ui.toggle(videos, 'Render the intro', form, 'intro', { onChange: () => ui.refreshAll() }).title = 'Renders the camera move on screen with the chosen animation and swaps the intro in the project';
    ui.showWhen(ui.slider(videos, 'Intro length', form, 'introSeconds', { min: 2, max: 20, step: 0.5, unit: ' s', title: 'How long the intro runs. The camera move stretches to fit' }), () => form.intro);
    ui.toggle(videos, 'Render the outro', form, 'outro', { onChange: () => ui.refreshAll() }).title = "Renders the outro (the character standing in idle at the outro's place) and swaps it in the project";
    ui.showWhen(ui.slider(videos, 'Outro length', form, 'outroSeconds', { min: 2, max: 10, step: 0.5, unit: ' s', title: 'How long the outro runs' }), () => form.outro);
    iconBox = ui.el('div', { class: 'icons4' });
    iconPick = ui.el('div', { class: 'iconpick' });
    ui.pair(iconPick, [{ value: 'league', label: 'League icons' }, { value: 'skin', label: "Skin's icons" }], { get: () => form.icons, set: (v) => { form.icons = v; ui.refreshAll(); drawIcons(); } });
    folderEl = ui.el('span', { class: 'path' });
    sendBtn = ui.el('button', { class: 'pb main', type: 'button', text: 'Render and send', onclick: send });
    checksEl = ui.el('div', { class: 'checks', hidden: true, 'aria-live': 'polite' });
    sheet.append(
      ui.el('div', { class: 'sh-sec' }, [ui.el('span', { class: 'cap', text: 'Names' }), names]),
      ui.el('div', { class: 'sh-sec' }, [ui.el('span', { class: 'cap', text: 'Colours' }), colours]),
      ui.el('div', { class: 'sh-sec' }, [ui.el('span', { class: 'cap', text: 'Videos' }), videos]),
      ui.el('div', { class: 'sh-sec' }, [ui.el('span', { class: 'cap', text: 'Ability icons' }), iconPick, iconBox]),
      ui.el('div', { class: 'sh-foot' }, [checksEl, ui.el('div', { class: 'where' }, [ui.icon('folder'), folderEl]),
        ui.el('div', { class: 'pairrow' }, [ui.el('button', { class: 'pb', type: 'button', text: 'Cancel', onclick: close }), sendBtn])]),
    );
  }
  function markSwatch() { for (const b of swatchBox?.children || []) b.classList.toggle('on', b.dataset.c === form.accent.toLowerCase()); }
  function drawSwatches() {
    swatchBox.replaceChildren(ui.el('span', { class: 'sg-label', text: 'From the skin' }), ...suggestions.map((c) => {
      const b = ui.el('button', { class: 'cs', type: 'button', title: c.toUpperCase(), style: `--c:${c}`, 'data-c': c });
      b.addEventListener('click', () => { form.accent = c; ui.refreshAll(); markSwatch(); });
      return b;
    }));
    markSwatch();
  }
  function drawIcons() {
    const icons = chosen(), fromSkin = icons === sets.skin;
    // always shown; "Skin's icons" is greyed out when the skin has none of its own
    const skinBtn = iconPick.querySelectorAll('.pb')[1], hasSkin = Object.keys(sets.skin).length > 0;
    if (skinBtn) { skinBtn.disabled = !hasSkin; skinBtn.title = hasSkin ? "Use the skin's custom icons" : 'This skin has no ability icons of its own'; }
    const missing = SLOTS.filter((k) => !icons[k]);
    iconBox.replaceChildren(...SLOTS.map((k) => ui.el('div', { class: 'ic' + (icons[k] ? '' : ' none') }, [
      icons[k] ? ui.el('img', { src: icons[k].url, alt: k }) : ui.el('span', { text: '?' }),
      ui.el('b', { text: k }),
    ])), ui.el('span', { class: 'src', text: missing.length === SLOTS.length
      ? "After Effects downloads League's icons from the wiki by the champion name."
      : missing.length ? `${missing.join(', ')} from the wiki, the rest ${fromSkin ? 'from the skin' : 'from the game'}.`
      : fromSkin ? "The skin's custom icons." : "League's own icons, from the game." + (hasSkin ? '' : " This skin has none of its own.") }));
  }

  async function open() {
    if (!state.character || !video.on) return;
    build();
    const key = 'skinshot.ae.' + state.lib.root;
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(key) || 'null'); } catch { /* none */ }
    if (isDeadlock() && root !== state.lib.root) {
      root = state.lib.root;
      const hero = state.model?.label || '';
      Object.assign(form, { hero, skin: withoutChampion(skinTitle(root), hero), gameplay: '', intro: true, introSeconds: 0 });
      try { form.credit = localStorage.getItem(CREDIT_KEY) || form.credit; } catch { /* none */ }
      suggestions = skinColours();
      form.accent = suggestions[0] || '#0b3bff';
      if (saved) Object.assign(form, { hero: saved.hero || form.hero, skin: saved.skin || form.skin, accent: saved.accent || form.accent, gameplay: saved.gameplay || '', introSeconds: saved.introSeconds || 0, intro: saved.intro !== false });
    }
    if (isDeadlock()) {
      if (!(form.introSeconds > 0)) form.introSeconds = 2.5;   // the template's start clip
      drawSwatches(); folderLine();
      veil.hidden = false; ui.refreshAll();
      watchChecks(true);
      requestAnimationFrame(() => veil.classList.add('in'));
      return;
    }
    if (root !== state.lib.root) {
      root = state.lib.root;
      const champ = (state.model?.champion || '').toLowerCase();
      await loadChampions();
      loadAllIcons();
      Object.assign(form, { champId: champ, champion: nameOf(champ), skin: withoutChampion(withoutChampion(skinTitle(root), champ), nameOf(champ)), text: '#ffffff', icons: 'league' });
      suggestions = skinColours();
      form.accent = suggestions[0] || '#e2c89e';
      if (saved) { Object.assign(form, saved); if (!form.champId) form.champId = champ; form.champion = nameOf(form.champId) || form.champion; form.skin = withoutChampion(form.skin, form.champion); }
      await loadIcons();
    }
    // the creator's name is the same for every skin until changed
    if (!form.credit) { try { form.credit = localStorage.getItem(CREDIT_KEY) || ''; } catch { /* none */ } }
    // the intro length starts at the camera move's own length
    if (!(form.introSeconds > 0)) form.introSeconds = Math.min(20, Math.max(2, Math.round(window.__skinshot.settings.video.length * 2) / 2));
    drawSwatches(); drawIcons(); folderLine();
    veil.hidden = false;
    ui.refreshAll();
    watchChecks(true);
    requestAnimationFrame(() => veil.classList.add('in'));
  }
  function close() { watchChecks(false); veil.classList.remove('in'); setTimeout(() => { veil.hidden = true; }, 160); }
  // the last word before anything is rendered: checked again now, and a 'stop' ends it here
  async function checksPass() {
    const list = await runChecks();
    const stop = list.find((c) => c.level === 'stop');
    if (stop) { ui.toast(stop.text, 'error'); return false; }
    return true;
  }

  // Deadlock: Footages\<Skin Hero>\ next to Deadlock Source.aep, the intro in Videos\, skinshot.json in SkinShot\
  async function sendDeadlock() {
    form.hero = form.hero.trim(); form.skin = form.skin.trim(); form.credit = form.credit.trim();
    if (!form.hero || !form.skin) { ui.toast('Fill in the hero and the skin name first.', 'error'); return; }
    if (!(await checksPass())) return;
    try {
      localStorage.setItem('skinshot.ae.' + state.lib.root, JSON.stringify(form));
      if (form.credit) localStorage.setItem(CREDIT_KEY, form.credit);
    } catch { /* not kept */ }
    const info = await native.ae.info('deadlock');
    if (!info.ready) { ui.toast('The Deadlock template was not found: ' + info.project, 'error'); return; }
    close();
    let dir;
    try { dir = await native.ae.prepare(fullName(), 'deadlock'); } catch (err) { ui.toast(String(err.message || err), 'error'); return; }
    const fmt = window.__skinshot.settings.video.format === 'mov' ? 'mov' : 'edit';
    let file = null;
    if (form.intro) {
      file = await video.renderIntro(dir + '\\Videos\\Intro.mov', fmt, Number(form.introSeconds) || 2.5);
      if (!file) return;
    }
    try {
      await native.ae.write('SkinShot/skinshot.json', JSON.stringify({
        app: 'SkinShot Studio', version: 2, game: 'deadlock', created: new Date().toISOString(),
        hero: form.hero, skin: form.skin, name: fullName(), credit: form.credit, accent: form.accent,
        video: file ? 'Videos/Intro.mov' : '', gameplay: form.gameplay || '',
      }, null, 2));
      const r = await native.ae.send();
      if (!r.ran) {
        ui.toast(r.exe ? 'Saved in Footages.' : 'Saved in Footages. After Effects was not found on this PC.', '', { label: 'Show folder', run: () => native.ae.show() });
        return;
      }
      ui.toast(r.started ? 'Starting After Effects and opening the Deadlock project…' : 'Loading it into After Effects…');
      await waitForAfterEffects(r.started ? 300 : 120);
    } catch (err) { ui.toast('Could not finish: ' + (err.message || err), 'error'); }
  }

  async function send() {
    if (!native?.ae) { ui.toast('Send to After Effects needs the desktop app.', 'error'); return; }
    if (isDeadlock()) return sendDeadlock();
    form.champion = form.champion.trim(); form.skin = form.skin.trim();
    if (!form.champion || !form.skin) { ui.toast('Fill in the champion and the skin name first.', 'error'); return; }
    if (!(await checksPass())) return;
    try { localStorage.setItem('skinshot.ae.' + state.lib.root, JSON.stringify(form)); if (form.credit.trim()) localStorage.setItem(CREDIT_KEY, form.credit.trim()); } catch { /* not kept */ }
    const info = await native.ae.info();
    if (!info.ready) { ui.toast('The Spotlight project folder or the Ability Bar script was not found.', 'error'); return; }
    close();
    let dir;
    try { dir = await native.ae.prepare(fullName()); } catch (err) { ui.toast(String(err.message || err), 'error'); return; }
    // ProRes 422 unless the user chose a transparent MOV: After Effects previews it far more lightly than MP4
    const fmt = window.__skinshot.settings.video.format === 'mov' ? 'mov' : 'edit';
    const onOutro = window.__skinshot.settings.video.shot === 'Outro';
    // the intro is the move on screen, with the animation chosen in the Poses panel (as in the preview), for
    // the length set here; with the Outro move on screen, only the outro is rendered. With neither, only the
    // names, colours and icons go across.
    // the skin folder: Videos\Intro.mov and Outro.mov, Icons\Q.png..., SkinShot\ (the app's own files),
    // and the skin's own project, which After Effects saves next to them
    let file = null, outro = null;
    if (form.intro && !onOutro) {
      file = await video.renderIntro(dir + '\\Videos\\Intro.mov', fmt, Number(form.introSeconds) || 0);
      if (!file) return; // cancelled or failed: the export already said why
    }
    if (form.outro || onOutro) {
      outro = await video.renderOutro(dir + '\\Videos\\Outro.mov', fmt, Number(form.outroSeconds) || 5);
      if (!outro) return;
    }
    try {
      const have = [];
      const icons = chosen();
      for (const k of [...SLOTS, 'P']) if (icons[k]) { await native.ae.write('Icons/' + (k === 'P' ? 'Passive' : k) + '.png', icons[k].png); have.push(k); }
      // paths are relative to the skin folder
      await native.ae.write('SkinShot/skinshot.json', JSON.stringify({
        app: 'SkinShot Studio', version: 2, created: new Date().toISOString(),
        champion: form.champion, skin: form.skin, name: fullName(), accent: form.accent, text: form.text, credit: form.credit || '',
        video: file ? 'Videos/Intro.mov' : '', outro: outro ? 'Videos/Outro.mov' : '', iconFolder: 'Icons', icons: have,
      }, null, 2));
      const r = await native.ae.send();
      if (!r.ran) {
        ui.toast(r.exe ? 'Saved in Footages.' : 'Saved in Footages. After Effects was not found on this PC.', '', { label: 'Show folder', run: () => native.ae.show() });
        return;
      }
      ui.toast(r.started ? 'Starting After Effects and opening the Spotlight project…' : 'Loading it into After Effects…');
      await waitForAfterEffects(r.started ? 300 : 120);
    } catch (err) { ui.toast('Could not finish: ' + (err.message || err), 'error'); }
  }
  // After Effects writes a small log when it is done; report it here so nothing needs checking by hand
  async function waitForAfterEffects(seconds) {
    const until = Date.now() + seconds * 1000;
    while (Date.now() < until) {
      await new Promise((res) => setTimeout(res, 1500));
      const r = await native.ae.result();
      if (!r.done) continue;
      if (r.ok) ui.toast(`After Effects is updated and saved as ${fullName()}.aep.`, '', { label: 'Show folder', run: () => native.ae.show() });
      else ui.toast('After Effects could not finish: ' + r.message.split('\n')[0], 'error');
      return;
    }
    ui.toast('After Effects has not answered yet. It may still be starting; check it there.', '', { label: 'Show folder', run: () => native.ae.show() });
  }

  // a new skin starts with fresh names, colours and icons
  function reset() { root = null; }
  return { open, close, reset, skinColours, get form() { return form; }, get icons() { return chosen(); }, get sets() { return sets; }, get suggestions() { return suggestions; } };
}
