// Deadlock live panel: the running game's screen and camera, built from the studio's own controls (ui.js).
// Every switch shows what the game is set to now (deadlocklive.js reads it on connect and keeps it after each
// change); numbers apply when you press Enter, leave the field, or drag the letter.
import * as ui from './ui.js';

// live.html?demo in a browser: a stand-in game, to look at and click through the panel without Deadlock
const demo = !window.native?.live && new URLSearchParams(location.search).has('demo');
const live = window.native?.live || (demo ? demoLive() : null);
function demoLive() {
  const s = { connected: new URLSearchParams(location.search).get('demo') === 'on', busy: false, canRestore: true, launch: '-dev -insecure -console -condebug -netconport 29090',
    camera: { distance: 170, fov: 90, shoulder: -34, height: 86, aimDistance: 170, aimFov: 75 }, game: { hud: true, bars: true, testing: true, view: 'game', mouse: 0 } };
  let onState = () => {};
  const done = (msg) => { setTimeout(() => onState(structuredClone(s)), 120); return { ok: true, message: msg }; };
  const acts = {
    state: () => ({ ok: true, ...structuredClone(s) }), log: () => ({ ok: true, log: '> citadel_hud_visible\n  citadel_hud_visible = true' }),
    connect: () => { s.connected = true; return done('Connected.'); }, disconnect: () => { s.connected = false; return done('Disconnected.'); },
    hideHud: () => { Object.assign(s.game, { hud: false, bars: false, testing: false }); return done(); }, showHud: () => { Object.assign(s.game, { hud: true, bars: true, testing: true }); return done(); },
    hideBars: () => { s.game.bars = false; return done(); }, showBars: () => { s.game.bars = true; return done(); },
    hideTesting: () => { s.game.testing = false; return done(); }, showTesting: () => { s.game.testing = true; return done(); },
    preset: (n) => { Object.assign(s.camera, n === 'far' ? { distance: 170, fov: 90, shoulder: -34, height: 86 } : { distance: 230, fov: 60, shoulder: 0, height: 45 }); Object.assign(s.game, { view: n, mouse: n === 'showcase' ? 1 : 0 }); return done(); },
    resetCamera: () => { Object.assign(s.game, { view: 'game', mouse: 0 }); return done(); }, mode: (m) => { s.game.mouse = m; return done(); },
    applyCamera: (v) => { Object.assign(s.camera, v); s.game.view = 'custom'; return done(); }, applyAim: (v) => { Object.assign(s.camera, v); return done(); },
    removeBots: () => done(), restore: () => done(),
  };
  return { call: async (n, ...a) => acts[n]?.(...a), onState: (f) => { onState = f; }, onToast: () => {}, copyLaunch: async () => {}, onTop: async () => {}, fit: async () => {} };
}
const $ = (id) => document.getElementById(id);
let st = { connected: false, busy: false, camera: {}, game: {} };

async function call(name, ...args) {
  const r = await live.call(name, ...args);
  if (r?.message && (!r.ok || r.loud)) ui.toast(r.message.split('\n')[0], r.ok ? '' : 'error');
  if (name === 'connect') {
    $('missing').hidden = !r?.missing;
    if (r?.missing) $('missing').textContent = 'The running game is missing ' + r.missing.join(' ') + '.';
    if (r?.ok) ui.toast('Connected. Restore brings back your camera and HUD as they are now.');
  }
  if (!$('log').hidden) refreshLog();
  return r;
}
async function refreshLog() { const r = await live.call('log'); $('log').textContent = r.log || 'Nothing sent yet.'; $('log').scrollTop = 1e9; }

/* ---------- switches: Shown / Hidden, the game's state ---------- */
function onOff(host, key, show, hide) {
  ui.slideGroup($(host), 'seg', [{ value: 'on', label: 'Shown' }, { value: 'off', label: 'Hidden' }], {
    get: () => (st.game[key] == null ? '' : st.game[key] ? 'on' : 'off'),
    set: (v) => call(v === 'on' ? show : hide),
  });
  $(host).classList.add('full');
}
onOff('hud', 'hud', 'showHud', 'hideHud');
onOff('bars', 'bars', 'showBars', 'hideBars');
onOff('testing', 'testing', 'showTesting', 'hideTesting');

ui.slideGroup($('view'), 'seg', [{ value: 'game', label: 'Game' }, { value: 'far', label: 'Far' }, { value: 'showcase', label: 'Showcase' }], {
  get: () => st.game.view || '',
  set: (v) => (v === 'game' ? call('resetCamera') : call('preset', v)),
});
$('view').classList.add('full');
ui.slideGroup($('mouse'), 'seg', [{ value: 0, label: 'Gameplay' }, { value: 1, label: 'Orbit' }, { value: 2, label: 'Hold' }], {
  get: () => (st.game.mouse == null ? '' : st.game.mouse),
  set: (v) => call('mode', Number(v)),
});
$('mouse').classList.add('full');

/* ---------- number fields: type, or drag the letter ---------- */
const fields = [];
function numField(host, key, letter, tip, { unit = '', min, max, step = 1, aim = false }) {
  const input = ui.el('input', { type: 'text', inputmode: 'numeric', spellcheck: 'false' });
  const grab = ui.el('span', { class: 'grab', text: letter, title: tip + ' · drag to change' });
  const box = ui.el('label', { class: 'num', title: tip }, [grab, input, unit ? ui.el('span', { class: 'u', text: unit }) : null]);
  const clamp = (v) => Math.min(max, Math.max(min, Math.round(v / step) * step));
  const apply = (v) => {
    if (!Number.isFinite(v)) { show(); return; }
    v = clamp(v);
    if (v === st.camera[key]) { show(); return; }
    st.camera[key] = v; show();
    if (aim) call('applyAim', { [key]: v });
    else call('applyCamera', { [key]: v }, st.game.mouse === 1);
  };
  const show = () => { if (document.activeElement !== input && st.camera[key] != null) input.value = st.camera[key]; };
  input.addEventListener('focus', () => box.classList.add('focus'));
  input.addEventListener('blur', () => { box.classList.remove('focus'); if (input.value.trim() === '') show(); else apply(Number(input.value)); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') input.blur();
    else if (e.key === 'Escape') { input.value = st.camera[key]; input.blur(); }
    else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); input.value = clamp(Number(input.value) + (e.key === 'ArrowUp' ? 1 : -1) * step * (e.shiftKey ? 10 : 1)); }
  });
  // drag the letter left or right: the value follows the pointer, the game gets it on release
  grab.addEventListener('pointerdown', (e) => {
    e.preventDefault(); grab.setPointerCapture(e.pointerId);
    const x0 = e.clientX, v0 = Number(st.camera[key]) || 0;
    const move = (m) => { input.value = clamp(v0 + Math.round((m.clientX - x0) / 2) * step); };
    const up = () => { grab.removeEventListener('pointermove', move); grab.removeEventListener('pointerup', up); apply(Number(input.value)); };
    grab.addEventListener('pointermove', move); grab.addEventListener('pointerup', up);
  });
  host.append(box);
  fields.push(show);
}
numField($('pos'), 'distance', 'D', 'Distance behind the hero', { min: 60, max: 400, step: 5 });
numField($('pos'), 'fov', 'F', 'Field of view (degrees)', { min: 50, max: 150, step: 5 });
numField($('pos2'), 'height', 'H', 'Height', { min: 0, max: 200 });
numField($('pos2'), 'shoulder', 'S', 'Side offset (0 is centred)', { min: -150, max: 150 });
numField($('aim'), 'aimDistance', 'D', 'Distance while aiming (right-click)', { min: 30, max: 400, step: 5, aim: true });
numField($('aim'), 'aimFov', 'F', 'Field of view while aiming (degrees)', { min: 20, max: 120, step: 5, aim: true });

/* ---------- state ---------- */
function render(next) {
  st = { ...st, ...next, camera: { ...next.camera }, game: { ...(next.game || {}) } };
  document.body.classList.toggle('on', !!st.connected);
  document.body.classList.toggle('busy', !!st.busy);
  $('status').textContent = st.busy ? 'Working…' : st.connected ? 'Connected' : 'Not connected';
  $('connect').hidden = !!st.connected;
  $('disconnect').hidden = !st.connected;
  $('restore').disabled = !st.canRestore;
  if (st.launch) $('launch').textContent = st.launch;
  for (const f of fields) f();
  ui.refreshAll();
  fit();
}
// the window takes the content's height: nothing to scroll
let fitted = 0;
function fit() {
  setTimeout(() => { // a timer, not a frame: a panel behind the game is not painted, and would never fit
    // the sections themselves (main stretches to the window, so its own height would never shrink back)
    const h = document.querySelector('.bar').offsetHeight + [...document.querySelector('main').children].reduce((s, c) => s + (c.offsetParent ? c.offsetHeight : 0), 0);
    if (Math.abs(h - fitted) > 1) { fitted = h; live?.fit?.(h); }
  });
}

if (!live) {
  document.querySelector('main').replaceChildren(ui.el('p', { class: 'hint', style: 'padding:12px', text: 'Open this panel from Huss.' }));
} else {
  live.onState(render);
  live.onToast((r) => r?.message && ui.toast(r.message.split('\n')[0], r.ok ? '' : 'error'));
  live.call('state').then(render);
  $('connect').addEventListener('click', () => call('connect'));
  $('disconnect').addEventListener('click', () => call('disconnect'));
  $('copy').addEventListener('click', async () => { await live.copyLaunch(); ui.toast('Launch options copied.'); });
  $('bots').addEventListener('click', () => call('removeBots').then((r) => r?.ok && ui.toast('Practice dummies removed.')));
  $('restore').addEventListener('click', () => call('restore').then((r) => r?.ok && ui.toast('Camera and HUD restored.')));
  $('log-btn').addEventListener('click', () => { const l = $('log'); l.hidden = !l.hidden; $('log-btn').classList.toggle('on', !l.hidden); if (!l.hidden) refreshLog(); });
  let pinned = true;
  $('pin').addEventListener('click', () => {
    pinned = !pinned;
    live.onTop(pinned);
    $('pin').classList.toggle('on', pinned);
    $('pin').querySelector('.swap').classList.toggle('on', pinned);
    $('pin').title = pinned ? 'Keep this panel above the game' : 'Not kept above other windows';
  });
}
