import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { CineRenderer } from './cine.js';
import { Character, makeTexture } from './character.js';
import { SkinLibrary } from './library.js';
import { parseSKN } from './formats/skn.js';
import { parseSKL } from './formats/skl.js';
import { parseANM } from './formats/anm.js';
import { decodeTexture } from './formats/tex.js';
/** A Deadlock hero's standing idles, best first (clip names end in these). */
const DEADLOCK_IDLES = [/(^|[/])weapon_stand_idle$/i, /(^|[/])primary_stand_idle$/i, /(^|[/])out_of_combat_stand_idle$/i, /(^|[/])crossbow_stand_idle$/i];
import { DEFAULTS, LOOKS, LIGHTING, HIGHLIGHTS, EFFECTS, ANGLES, loadSettings, saveSettings, useSkinSettings, applyLook, isLook, applyPreset, isPreset, clone, merge } from './settings.js';
import * as ui from './ui.js';
import { tuning as skinTuning } from './skinfix.js';
import { createVideoStudio } from './video.js';
import { createAfterEffects } from './aftereffects.js';
import { createThumbnail } from './thumbnail.js';
import { parkHidden } from './texmem.js';
import { setupWhatsNew } from './whatsnew.js';

const $ = (id) => document.getElementById(id);
const DEG = Math.PI / 180;
const native = window.native || null; // present when running inside the desktop shell
const nextFrame = () => new Promise((r) => requestAnimationFrame(r));

const settings = loadSettings();
const state = {
  lib: null, model: null, character: null,
  anims: [], anim: null, clips: new Map(),
  playing: false, orbiting: false,
  tab: 'pose', poseFilter: 'all', poseFilterTouched: false,
  // custom pose, in degrees as shown in the panel
  adjust: { headTurn: 0, headUp: 0, headTilt: 0, bodyTwist: 0, bodyLean: 0, bodySide: 0, lArmRaise: 0, lArmFwd: 0, lElbow: 0, rArmRaise: 0, rArmFwd: 0, rElbow: 0 },
  poseMode: false, selectedBone: -1, hoverBone: -1, boneScreen: [],
  pickFocus: false, lastFocal: settings.camera.focal,
  thumbToken: 0, looksStale: true,
};

const glCanvas = $('gl'), overlay = $('overlay'), frameEl = $('frame');
let cine;
let video = null; // the video studio, created once the controls exist
try {
  cine = new CineRenderer(glCanvas);
} catch (err) {
  $('empty').innerHTML = '<h1>3D graphics are unavailable</h1><p>This app needs WebGL 2. Update your graphics driver, then start it again.</p>';
  throw err;
}
window.__skinshot = { cine, state, settings, skinTuning, openSkin: (p) => openSkin(p), getClip: (a) => getClip(a, true) }; // handy for debugging from the console (and the automated checks)

/* ------------------------------------------------------------ viewport */

let overlayDirty = true, needRedisplay = false;

function exportSize() {
  if (video?.on) return video.size();
  if (typeof thumb !== 'undefined' && thumb.on) return [1920, 1080];
  const m = /^(\d+)x(\d+)$/.exec(settings.export.size);
  return m ? [Number(m[1]), Number(m[2])] : [1920, 1080];
}

function layout() {
  // the bar above the picture floats over the top; Thumbnail mode's small previews take room under it
  const vp = $('viewport'), padX = 24, padTop = 76, padBottom = 24 + (typeof thumb !== 'undefined' ? thumb.reserve : 0);
  const availW = vp.clientWidth - padX * 2, availH = vp.clientHeight - padTop - padBottom;
  if (availW < 32 || availH < 32) return;
  const [ew, eh] = exportSize(), aspect = ew / eh;
  let w = availW, h = w / aspect;
  if (h > availH) { h = availH; w = h * aspect; }
  w = Math.floor(w); h = Math.floor(h);
  frameEl.style.width = w + 'px'; frameEl.style.height = h + 'px';
  frameEl.style.marginTop = (padTop - padBottom) + 'px';
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const k = Math.min(1, 2200 / (w * dpr));
  // in Thumbnail mode the 3D view is hidden: its preview buffers shrink to nothing (a render sizes its own)
  if (typeof thumb !== 'undefined' && thumb.on) cine.setSize(16, 9);
  else cine.setSize(w * dpr * k, h * dpr * k);
  overlay.width = Math.round(w * dpr); overlay.height = Math.round(h * dpr);
  overlayDirty = true;
}
new ResizeObserver(layout).observe($('viewport'));
try { localStorage.removeItem('skinshot.panels'); } catch { /* storage unavailable */ } // left from the panel toggles

/* ------------------------------------------------------------ controls */

// Our own pointer handlers are registered first so they can claim a click before the orbit controls do.
overlay.addEventListener('pointerdown', onOverlayPointerDown);
overlay.addEventListener('pointermove', onOverlayPointerMove);
overlay.addEventListener('dblclick', (e) => focusAt(e));

const orbit = new OrbitControls(cine.orbitCam, overlay);
orbit.target = cine.target;
orbit.enableDamping = false;
orbit.rotateSpeed = 0.7;
orbit.zoomSpeed = 0.9;
orbit.addEventListener('change', () => cine.invalidate());
orbit.addEventListener('start', () => { state.orbiting = true; state.angle = null; });
orbit.addEventListener('end', () => { state.orbiting = false; cine.invalidate(); touchLooks(); generateStripSoon(); ui.refreshAll(); });

const gizmoScene = new THREE.Scene();
const gizmo = new TransformControls(cine.viewCam, overlay);
gizmo.setMode('rotate');
gizmo.setSpace('local');
gizmo.setSize(0.95);
gizmoScene.add(gizmo.getHelper());
gizmo.addEventListener('dragging-changed', (e) => { orbit.enabled = !e.value; state.orbiting = e.value; if (!e.value) { cine.invalidate(); touchLooks(); } });
gizmo.addEventListener('change', () => { needRedisplay = true; });
gizmo.addEventListener('objectChange', () => {
  if (state.selectedBone >= 0) state.character.commitTweak(state.selectedBone);
  updateSubject();
});
Object.assign(window.__skinshot, { orbit, gizmo });
cine.onOverlay = (renderer, cam) => {
  if (!state.poseMode || !gizmo.object) return;
  renderer.setRenderTarget(null);
  renderer.clearDepth();
  renderer.render(gizmoScene, cam);
};

const _box = new THREE.Box3(), _v = new THREE.Vector3();
const raycaster = new THREE.Raycaster();

/** Metres are shown to the user; the scene is in League units. */
const unitsPerMeter = () => (state.character ? state.character.height / 1.7 : 1);

cine.onPrepare = () => {
  if (video?.on) { cine.lens.focus = Math.max(0.01, video.focus); return; } // shots keep the character in focus
  const ch = state.character, d = settings.dof;
  let depth;
  if (d.focus === 'point') depth = d.distance * unitsPerMeter();
  else if (d.focus === 'face' && ch?.headBone) depth = cine.depthOf(_v.setFromMatrixPosition(ch.headBone.matrixWorld));
  else depth = cine.depthOf(cine.target);
  cine.lens.focus = Math.max(0.01, depth);
  overlayDirty = true;
};

video = createVideoStudio({
  cine, state, settings, orbit, native,
  busy: (text) => busy(text),
  updateSubject: () => updateSubject(),
  onTimeline: () => syncTimeline(),
  onLayout: () => layout(),
  // every idle animation of the model, loaded: the studio picks the one that loops cleanly
  idleClips: async () => {
    const out = [];
    if (state.lib?.game === 'deadlock') {
      // a Deadlock hero idles as in a match: the first of the game's standing idles the model has
      for (const re of DEADLOCK_IDLES) {
        const a = state.anims.find((x) => re.test(x.name));
        const clip = a && await getClip(a, true);
        if (clip) return [{ name: a.name, clip }];
      }
    }
    for (const a of state.anims) {
      if (!/idle/i.test(a.name) || /frenzy|exit|to_?idle|_in\d*$|_var\d*$/i.test(a.name)) continue;
      const clip = await getClip(a, true);
      if (clip) out.push({ name: a.name, clip });
    }
    return out;
  },
  exportName: (size) => {
    const clean = (t) => String(t || '').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase();
    return [clean(state.model?.champion || state.model?.label) || 'skin', clean(settings.video.shot), size].join('_');
  },
});
window.__skinshot.video = video;
const ae = createAfterEffects({ cine, state, video, native, skinTitle, previewView });
window.__skinshot.ae = ae;
// Thumbnail mode: the character as posed in Picture mode, in the Spotlight thumbnail template (thumbnail.js)
const thumb = createThumbnail({
  state, cine, native, frameEl, layout: () => layout(), busy: (t) => busy(t), skinColours: () => ae.skinColours(),
  // the character alone, transparent, framed as on screen in Picture mode
  renderCharacter: async (w, h) => {
    const res = await cine.renderStill({ width: w, height: h, samples: settings.export.samples });
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    c.getContext('2d').putImageData(new ImageData(res.pixels, w, h), 0, 0);
    return c;
  },
  renderMapScene: (w, h) => renderMapScene(w, h),
  // the champion's square icon from the game files
  loadIcon: async (champ) => {
    const r = await fetch('/api/game/champion-icon?c=' + encodeURIComponent(champ));
    if (!r.ok) return null;
    const t = decodeTexture(new Uint8Array(await r.arrayBuffer()), champ);
    const c = document.createElement('canvas'); c.width = t.width; c.height = t.height;
    c.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(t.data.buffer, t.data.byteOffset, t.data.byteLength), t.width, t.height), 0, 0);
    return c;
  },
});

/**
 * A background for the thumbnail: Video mode's scene (map, spot, time of day) seen by its camera move's last frame,
 * without the character, with the lens blur of that move. Video mode is opened for it and closed again.
 */
async function renderMapScene(w, h) {
  const v = settings.video;
  if (!v.background || v.background === 'none') throw new Error('Video mode has no scene yet: pick one under Scene there, then render it here.');
  const ch = state.character;
  video.enter();
  cine.autoEV = 0; cine.apply(settings);
  try {
    // the map is read the first time (a few seconds); then the shot is put at its last frame
    for (let i = 0; i < 600 && (video.env.loaded !== v.background || cine.exporting); i++) await new Promise((r) => setTimeout(r, 100));
    if (video.env.loaded !== v.background) throw new Error('The map could not be read in time.');
    video.setFrame(video.length);
    if (ch) ch.root.visible = false;
    cine.beginSequence(w, h);
    const raw = cine.renderSequenceFrame({ samples: 24 });
    cine.endSequence();
    // the frame comes bottom row first
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const img = new ImageData(w, h), row = w * 4;
    for (let y = 0; y < h; y++) img.data.set(raw.subarray((h - 1 - y) * row, (h - y) * row), y * row);
    for (let i = 3; i < img.data.length; i += 4) img.data[i] = 255;
    c.getContext('2d').putImageData(img, 0, 0);
    return c;
  } finally {
    if (ch) ch.root.visible = true;
    video.leave();
    if (thumb.on) video.env.unload(); // the picture is taken: the map goes again
    cine.autoEV = state.autoEV; cine.apply(settings);
    layout();
    cine.invalidate();
  }
}
window.__skinshot.thumb = thumb;

/* ------------------------------------------------------------ loading */

function busy(text) {
  $('busy').hidden = !text;
  if (text) $('busy-text').textContent = text;
}

async function pickSkin(kind) {
  const pick = kind === 'file' ? native?.pickFile : native?.pickFolder;
  if (pick) {
    const chosen = await pick();
    if (chosen) openSkin(chosen);
  } else {
    // in a plain browser there is no file dialog, so ask for the path instead
    const path = prompt('Path of the skin file or folder');
    if (path?.trim()) openSkin(path.trim().replace(/^"|"$/g, ''));
  }
}

async function openSkin(path) {
  busy('Opening skin');
  // the first Deadlock skin downloads the decoder (s2v.js): its progress shows in place of "Opening skin"
  const watch = setInterval(async () => {
    const s = await fetch('/api/dl/decoder').then((r) => r.json()).catch(() => null);
    if (s?.state === 'downloading') { busy(`Getting the Deadlock decoder (once) · ${s.percent}%`); fetching = true; }
    else if (s?.state === 'installing') busy('Getting the Deadlock decoder (once) · unpacking');
    else if (fetching) { busy('Opening skin'); fetching = false; }
  }, 500);
  let fetching = false;
  try {
    const lib = await SkinLibrary.open(path).finally(() => clearInterval(watch));
    if (!lib.models.length) throw new Error('No champion model was found in there. Open the .modpkg / .fantome file of the skin, or its unpacked folder.');
    // the skin becomes the open one only once its model is on screen: a skin that fails leaves the last one as it was
    await loadModel(lib.models[0], lib, () => {
      try { localStorage.setItem('skinshot.lastFolder', lib.root); } catch { /* storage unavailable */ }
      const row = $('model-row');
      row.replaceChildren();
      row.hidden = lib.models.length < 2;
      if (lib.models.length > 1) {
        const pickModel = { id: lib.models[0].id };
        ui.select(row, 'Model', pickModel, 'id', lib.models.map((m) => [m.id, m.label]), { onChange: (id) => { const m = lib.models.find((x) => x.id === id); if (m) loadModel(m, lib); } });
      }
      $('skin-name').textContent = skinTitle(lib.root);
      $('btn-skin').dataset.tip = lib.root;
      lastOpened = lib.root;
      buildSkinMenu();
    });
  } catch (err) {
    console.error(err);
    ui.toast(err.message || String(err), 'error');
  } finally {
    busy(null);
  }
}

let studioReflections = null; // the environment Deadlock heroes reflect (made once)
// Loads overlap when a skin or model is picked while another still loads: only the newest one is put on screen
// (an older one finishing later used to leave a second character in the scene for good).
let loadSeq = 0;
async function loadModel(model, lib = state.lib, onCommit = null) {
  busy('Loading ' + model.label);
  const seq = ++loadSeq;
  const stale = () => seq !== loadSeq;
  try {
    let skn, skl, main = null, mapsFor = null;
    const overrides = new Map();
    if (lib.game === 'deadlock') {
      // a Deadlock hero, decoded by the server into a .glb and converted to the same mesh / skeleton / clips
      const d = await lib.load(model);
      ({ skn, skl } = d);
      const images = new Map();
      // colour images are sRGB; normal and ORM maps are data. 1x1 images are the decoder's placeholders: left out
      const image = async (uri, data) => {
        if (!uri) return null;
        const key = uri + (data ? '|data' : '');
        if (!images.has(key)) {
          let tex = null;
          try {
            const img = await lib.readImage(model, uri);
            if (img && img.width > 1 && img.height > 1) { tex = makeTexture(img, cine.maxAnisotropy, () => lib.readImage(model, uri)); if (data) tex.colorSpace = THREE.NoColorSpace; }
          } catch (err) { console.warn('texture', uri, err); }
          images.set(key, tex);
        }
        return images.get(key);
      };
      // parts are looked up by their material (a part of another mesh is named "head: priest_hair")
      const colour = new Map(), surface = new Map();
      for (const [mat, uri] of d.textures) colour.set(mat.toLowerCase(), await image(uri, false));
      for (const [mat, m] of d.maps) surface.set(mat.toLowerCase(), { normalMap: await image(m.normal, true), ormMap: await image(m.orm, true), doubleSided: m.doubleSided, cutoff: m.cutoff, vertexColor: m.vertexColor });
      const matOf = (name) => String(d.materialOf.get(name) || name).toLowerCase();
      for (const sm of skn.submeshes) overrides.set(sm.name.toLowerCase(), colour.get(matOf(sm.name)) || null);
      mapsFor = (name) => surface.get(matOf(name)) || null;
    } else {
    const [sknBuf, sklBuf] = await Promise.all([lib.read(model.skn), model.skl ? lib.read(model.skl) : null]);
    skn = parseSKN(sknBuf);
    skl = sklBuf ? parseSKL(sklBuf) : null;

    const cache = new Map();
    const loadTex = async (file) => {
      if (!file) return null;
      if (!cache.has(file.path)) {
        let tex = null;
        try { tex = makeTexture(decodeTexture(await lib.read(file), file.name), cine.maxAnisotropy, async () => decodeTexture(await lib.read(file), file.name)); }
        catch (err) { ui.toast(`A texture could not be read (${err.message}).`, 'error'); }
        cache.set(file.path, tex);
      }
      return cache.get(file.path);
    };
    main = await loadTex(model.texture);
    for (const o of model.overrides) overrides.set(o.submesh.toLowerCase(), await loadTex(o.file));
    }

    // the animation list too, before anything on screen changes
    const anims = await lib.animationsFor(model);
    if (stale()) { for (const t of new Set([main, ...overrides.values()])) t?.dispose?.(); return false; }
    state.thumbToken++;
    if (state.character) {
      setPoseMode(false);
      cine.scene.remove(state.character.root);
      state.character.dispose();
    }
    const deadlock = lib.game === 'deadlock';
    const ch = new Character({ skn, skl, textureFor: (name) => overrides.get(name.toLowerCase()) ?? main, hidden: model.hidden, mapsFor, lit: deadlock });
    // Deadlock heroes are lit like in a game engine: besides the lights, a soft studio environment they reflect and
    // pick up fill light from (their leather, metal and dark cloth read as nothing without it)
    if (deadlock) {
      studioReflections ??= new THREE.PMREMGenerator(cine.renderer).fromScene(new RoomEnvironment(), 0.04).texture;
      for (const p of ch.parts) { p.material.envMap = studioReflections; p.material.envMapIntensity = 1.0; p.material.needsUpdate = true; }
    }
    cine.scene.add(ch.root);
    // visible parts' textures leave RAM once drawn (texmem.freeOnUpload); hidden parts' are read again when shown
    parkHidden(ch.parts, () => cine.invalidate());
    // each skin comes back as it was last set up (look, light, finish, camera, scene, camera move, turn)
    const otherSkin = lib !== state.lib && lib.root !== state.lib?.root;
    const restored = otherSkin && useSkinSettings(settings, lib.root);
    if (restored) { state.lastFocal = settings.camera.focal; layout(); }
    // a focus point picked on the last character is a distance that means nothing for this one (it blurred the whole
    // new skin): every new model starts sharp on its face
    if (settings.dof.focus === 'point') { settings.dof.focus = 'face'; saveSettings(settings); }
    state.lib = lib;
    onCommit?.();
    Object.assign(state, { posesRanked: false, poseFilter: 'all', poseFilterTouched: false, character: ch, model, anims, anim: null, clips: new Map(), selectedBone: -1, hoverBone: -1, playing: false });
    for (const k of Object.keys(state.adjust)) state.adjust[k] = 0;
    ch.setDoubleSided(settings.model.doubleSided);
    ch.applyPose();
    updateSubject();
    if (!main && ![...overrides.values()].some(Boolean)) ui.toast('No texture was found for this model, so it is shown plain grey.');

    buildPoseTiles();
    buildPartsList();
    ae.reset();
    ui.refreshAll();
    $('empty').hidden = true;
    // the first skin brings in the panels, the view bar and the timeline
    if (document.body.classList.contains('empty')) { document.body.classList.remove('empty'); layout(); }
    $('btn-export').disabled = false;
    $('skin-champ').textContent = model.champion ? model.champion.charAt(0).toUpperCase() + model.champion.slice(1) : '';
    // the champion is shown right after the name, so the name leaves it out: "Rimuru Tempest  Talon"
    if (model.champion) {
      const words = skinTitle(lib.root).split(' '), kept = words.filter((w) => w.toLowerCase() !== model.champion.toLowerCase());
      $('skin-name').textContent = (kept.length ? kept : words).join(' ');
    }
    buildFormRow();
    ui.refreshAll();
    showChampionIcon(model.champion);
    updateReadout();

    // open on the calmest idle frame: the one that bends the body most cleanly. A Deadlock hero opens on the game's
    // own standing idle (holding the weapon, as heroes stand in a match), not on aiming, reloading or climbing idles
    const standing = lib.game === 'deadlock' ? DEADLOCK_IDLES.map((re) => state.anims.find((a) => re.test(a.name))).filter(Boolean) : [];
    const idles = standing.length ? standing.slice(0, 1) : state.anims.filter((a) => /idle/i.test(a.name) && !/frenzy/i.test(a.name));
    let first = null, firstCalm = null;
    for (const a of idles.length ? idles : state.anims.slice(0, 1)) {
      const clip = await getClip(a, true);
      if (!clip) continue;
      ch.setClip(clip);
      const calm = bestTime(ch, clip, true);
      if (!firstCalm || calm.strain < firstCalm.strain) { first = a; firstCalm = calm; }
    }
    if (first) await selectAnimation(first, firstCalm.time);
    cine.apply(settings);
    frameShot('Thumbnail', true);
    autoExposure();
    syncTimeline();
    generatePoseThumbs();
    if (video.on) video.modelChanged(restored);
    if (otherSkin) saveSettings(settings); // a skin seen for the first time keeps what it opened with
    if (restored) ui.refreshAll();
    return true;
  } catch (err) {
    console.error(err);
    if (!stale()) ui.toast('Could not load this model: ' + (err.message || err), 'error');
    return false;
  } finally {
    if (!stale()) busy(null); // a newer load is still running: its spinner stays
  }
}

/**
 * Keeps any skin from washing out. Pale and anime-style skins (white coats, blonde hair, light skin) clipped to flat
 * white under the studio light and then glowed through the bloom; the same light suits most skins. So each new model
 * is measured once in a quick render: while more than 2% of the character sits at full white, the exposure comes
 * down a step (at most 1.5 EV). The Brightness slider still works on top. Picture mode only: video scenes keep the
 * exposure matched to the game.
 */
state.autoEV = 0;
function autoExposure() {
  state.autoEV = 0;
  cine.autoEV = 0;
  if (!state.character) return;
  const clipped = () => {
    cine.apply(settings);
    const img = cine.renderThumb({ width: 128, height: 160, samples: 6 });
    if (!img) return 0;
    let on = 0, hot = 0;
    const d = img.data;
    for (let i = 0; i < d.length; i += 4) {
      if (d[i + 3] < 200) continue; // background
      on++;
      if (Math.max(d[i], d[i + 1], d[i + 2]) >= 250) hot++;
    }
    return on ? hot / on : 0;
  };
  for (let step = 0; step < 6 && clipped() > 0.02; step++) state.autoEV = cine.autoEV = Math.max(-1.5, state.autoEV - 0.25);
  if (video.on) cine.autoEV = 0;
  cine.apply(settings);
  cine.invalidate();
  if (state.autoEV < 0) console.info('auto exposure for this skin:', state.autoEV, 'EV');
}

function updateSubject() {
  const ch = state.character;
  if (!ch) return;
  ch.refine(settings.model.smooth);
  const box = ch.poseBounds(_box);
  cine.setSubject({ center: box.getCenter(new THREE.Vector3()), anchor: ch.root.position.clone(), radius: ch.radius, height: ch.height, groundY: ch.root.position.y });
  touchLooks();
}

/* ------------------------------------------------------------ poses */

const POSE_W = 176, POSE_H = 208;
const POSE_FILTERS = [['best', 'Best'], ['all', 'All'], ['idle', 'Idle'], ['emote', 'Emote'], ['fight', 'Fight'], ['other', 'Other']];
const inFilter = (a, f) => f === 'all' || (f === 'best' ? (state.posesRanked ? a.top : true) : f === 'fight' ? a.group === 'attack' || a.group === 'spell' : f === 'other' ? a.group === 'move' || a.group === 'other' : a.group === f);
const poseCount = (f) => state.anims.filter((a) => a.group && inFilter(a, f)).length;

function poseGroup(name) {
  const n = name.toLowerCase();
  if (/^(run|walk)/.test(n)) return 'move';
  if (/idle/.test(n)) return 'idle';
  if (/dance|joke|taunt|laugh|recall|respawn|emote/.test(n)) return 'emote';
  if (/attack|crit/.test(n)) return 'attack';
  if (/spell|channel|ult|passive/.test(n)) return 'spell';
  if (/run|walk|dash|move/.test(n)) return 'move';
  return 'other';
}
/** "Ezreal_spell2_to_idle" -> "Spell2 to idle": the champion's name in front only takes room. */
// words that animation names glue to "to": "idletohomeguard", "spell3toidle", "torun"
const ACTIONS = 'idle|run|homeguard|attack|walk|spell\\d?|channel|recall|dance|taunt|joke|laugh|death|cast|windup|exit|turn|haste';
const prettyName = (name) => {
  let s = String(name).replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  // drop a leading champion or skin name ("Briar", "Rimuru Tempest") and short tags after it ("tr", "sk2")
  const own = new Set([state.model?.champion, ...(state.lib ? skinTitle(state.lib.root).split(' ') : [])].filter(Boolean).map((w) => w.toLowerCase()));
  let words = s.split(' ');
  let cut = 0;
  while (cut < words.length - 1 && own.has(words[cut].toLowerCase())) cut++;
  if (cut) while (cut < words.length - 1 && /^[a-z]{1,2}\d*$/i.test(words[cut])) cut++;
  s = words.slice(cut).join(' ');
  s = s.replace(new RegExp(`([a-z0-9])to(?=(${ACTIONS})\\b)`, 'gi'), '$1 to ').replace(new RegExp(`\\bto(?=(${ACTIONS})\\b)`, 'gi'), 'to ');
  s = s.replace(new RegExp(`\\b(${ACTIONS})to\\b`, 'gi'), '$1 to').toLowerCase();
  // sentence case, like every other label in the app
  return s.charAt(0).toUpperCase() + s.slice(1);
};

async function getClip(anim, quiet = false) {
  if (anim.clip) return anim.clip; // Deadlock: the clips come decoded with the hero
  let clip = state.clips.get(anim.file.path);
  if (clip === undefined) {
    try { clip = parseANM(await state.lib.read(anim.file)); }
    catch (err) { clip = null; if (!quiet) ui.toast(`The pose "${prettyName(anim.name)}" could not be read (${err.message}).`, 'error'); }
    state.clips.set(anim.file.path, clip);
  }
  return clip;
}

async function selectAnimation(anim, time = null) {
  const ch = state.character;
  if (!ch) return;
  state.playing = false;
  if (!anim) {
    ch.setClip(null); state.anim = null; ch.time = 0;
  } else {
    const clip = await getClip(anim);
    if (!clip || state.character !== ch) return;
    ch.setClip(clip); state.anim = anim;
    ch.time = Math.min(Math.max(time ?? anim.best ?? clip.duration / 2, 0), clip.duration);
  }
  ch.applyPose();
  updateSubject();
  syncTimeline(true);
  for (const a of state.anims) a.tile?.classList.toggle('on', a === state.anim);
  cine.invalidate();
  if (video.on) video.poseChanged();
}

function setTime(t) {
  const ch = state.character;
  if (!ch?.clip) return;
  ch.time = Math.min(Math.max(t, 0), ch.clip.duration);
  ch.applyPose();
  updateSubject();
  syncTimeline();
  cine.invalidate();
}


function togglePlay() {
  if (video.on) { video.togglePlay(); return; }
  const ch = state.character;
  if (!ch?.clip) return;
  if (!state.playing && ch.time >= ch.clip.duration - 1e-4) ch.time = 0;
  state.playing = !state.playing;
  syncTimeline();
  cine.invalidate();
}
function stepFrame(dir) {
  if (video.on) { video.step(dir); return; }
  const ch = state.character;
  if (!ch?.clip) return;
  state.playing = false;
  setTime(ch.time + dir / (ch.clip.fps || 30));
}

/**
 * The frame of an animation where the body is stretched out the most while the skin is strained
 * the least; with calmOnly, simply the least strained frame.
 */
function bestTime(ch, clip, calmOnly = false) {
  const d = clip.duration;
  if (d < 0.1) { ch.time = 0; ch.applyPose(); return { time: 0, strain: ch.poseStress() }; }
  const frames = [];
  for (let i = 0; i <= 20; i++) {
    ch.time = d * (0.08 + (0.84 * i) / 20);
    ch.applyPose();
    const s = ch.poseBounds(_box).getSize(_v);
    frames.push({ time: ch.time, reach: s.x + s.y * 0.6 + s.z * 0.5, strain: ch.poseStress() });
  }
  const reaches = frames.map((f) => f.reach), strains = frames.map((f) => f.strain);
  const rMin = Math.min(...reaches), rMax = Math.max(...reaches), sMin = Math.min(...strains), sMax = Math.max(...strains);
  let best = frames[0], bestScore = -Infinity;
  for (const f of frames) {
    const score = calmOnly ? -f.strain : (f.reach - rMin) / (rMax - rMin + 1e-6) - 1.2 * (f.strain - sMin) / (sMax + 1e-6);
    if (score > bestScore) { bestScore = score; best = f; }
  }
  return best;
}

/** The champion's own square portrait from the installed game next to the skin name; hidden when the game is not found. */
async function showChampionIcon(champ) {
  const img = $('skin-icon');
  img.hidden = true;
  if (!champ) return;
  try {
    const r = await fetch('/api/game/champion-icon?c=' + encodeURIComponent(champ));
    if (!r.ok) return;
    const t = decodeTexture(new Uint8Array(await r.arrayBuffer()), champ);
    const c = document.createElement('canvas'); c.width = t.width; c.height = t.height;
    c.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(t.data.buffer, t.data.byteOffset, t.data.byteLength), t.width, t.height), 0, 0);
    img.src = c.toDataURL('image/png');
    img.hidden = false;
  } catch { /* no game install: the name alone is fine */ }
}

// "pool-party-briar-Main.modpkg" -> "Pool Party Briar", "Rimuru Tempest Talon V2.0.0 by DAKA" -> "Rimuru Tempest Talon"
function skinTitle(path) {
  let t = path.split(/[\\/]/).filter(Boolean).pop().replace(/\.(modpkg|fantome|zip|client|wad)$/i, '');
  t = t.replace(/[-_]+/g, ' ').replace(/\s+by\s+.*$/i, '').replace(/\bv?\d+(\.\d+)+\b/gi, '').replace(/\b(main|final)\s*$/i, '').replace(/\s+/g, ' ').trim();
  return t.replace(/\b[a-z]/g, (c) => c.toUpperCase()) || 'Skin';
}

function buildPoseTiles() {
  const grid = $('pose-grid');
  grid.replaceChildren();
  for (const a of state.anims) {
    const canvas = ui.el('canvas', { width: POSE_W, height: POSE_H });
    a.ctx = canvas.getContext('2d');
    a.group = poseGroup(a.name);
    a.star = ui.icon('star-fill'); a.star.style.display = 'none';
    a.len = ui.el('small');
    a.tile = ui.el('button', { class: 'tile', type: 'button', title: prettyName(a.name), onclick: () => selectAnimation(a) }, [
      ui.el('span', { class: 'img' }, [canvas]),
      ui.el('span', { class: 'n' }, [a.star, ui.el('span', { text: prettyName(a.name) }), a.len]),
    ]);
    grid.append(a.tile);
  }
  filterPoseTiles();
}

/** Mark the poses that strain the skin least; they become the "Best" set. */
function rankPoses() {
  const measured = state.anims.filter((a) => a.strain != null).sort((a, b) => a.strain - b.strain);
  const keep = Math.min(measured.length, Math.max(9, Math.round(measured.length * 0.3)));
  measured.forEach((a, i) => { a.rank = i; a.top = i < keep; });
  for (const a of state.anims) if (a.star) a.star.style.display = a.top ? '' : 'none';
  state.posesRanked = measured.length > 0;
  if (state.posesRanked && !state.poseFilterTouched) state.poseFilter = 'best';
  filterPoseTiles();
  ui.refreshAll();
}

let updatePoseHead = () => {};
function filterPoseTiles() {
  const q = $('pose-search').value.trim().toLowerCase();
  let shown = 0;
  for (const a of state.anims) {
    const inGroup = inFilter(a, state.poseFilter);
    const ok = inGroup && (!q || a.name.toLowerCase().includes(q.replace(/\s+/g, '_')) || prettyName(a.name).toLowerCase().includes(q));
    a.tile.hidden = !ok;
    if (ok) shown++;
  }
  // the Best set is listed cleanest first; everything else keeps its alphabetical order
  const order = state.poseFilter === 'best' && state.posesRanked ? [...state.anims].sort((a, b) => (a.rank ?? 1e9) - (b.rank ?? 1e9)) : state.anims;
  const grid = $('pose-grid');
  order.forEach((a, i) => { if (grid.children[i] !== a.tile) grid.insertBefore(a.tile, grid.children[i] || null); });
  state.poseShown = shown;
  updatePoseHead();
  $('pose-empty').hidden = shown > 0;
  $('pose-empty').textContent = !state.character ? 'Open a skin to see its poses.' : state.anims.length ? 'No pose matches.' : 'This model has no animations, so it stays in its rest pose.';
}

// A plain, bright setup so every pose tile reads clearly whatever look is active.
const THUMB_LOOK = clone(DEFAULTS);
merge(THUMB_LOOK, { dof: { enabled: false }, highlights: { amount: 0.6, colorA: '#ffffff', colorB: '#ffffff' }, light: { relight: 0.35, ambient: 0.6 }, fx: { bloom: 0, detail: 0.3, mist: 0, grain: 0, fade: 0, fringe: 0 }, quality: { samples: 8 } });

/** Fill the pose tiles one by one with a small render of each animation's key pose. */
async function generatePoseThumbs() {
  const token = ++state.thumbToken;
  const ch = state.character;
  const dir = new THREE.Vector3(Math.sin(18 * DEG) * Math.cos(5 * DEG), Math.sin(5 * DEG), Math.cos(18 * DEG) * Math.cos(5 * DEG));
  const fov = 16, tan = Math.tan((fov * DEG) / 2), aspect = POSE_W / POSE_H;
  let slice = performance.now();
  for (const anim of state.anims) {
    const clip = await getClip(anim, true);
    while (cine.exporting) await nextFrame();
    if (token !== state.thumbToken || state.character !== ch) return;
    if (!clip) continue;
    // pose the character for the tile, render, then put the user's pose straight back
    const keep = { clip: ch.clip, time: ch.time, tweaks: ch.tweaks, adjust: ch.adjust, refined: ch.refined };
    ch.showRefined(false);
    ch.tweaks = new Map();
    ch.adjust = Character.restAdjust();
    ch.setClip(clip);
    if (anim.best == null) { const b = bestTime(ch, clip); anim.best = b.time; anim.strain = b.strain; }
    if (anim.len) anim.len.textContent = clip.duration.toFixed(1) + ' s';
    ch.time = anim.best;
    ch.applyPose();
    const box = ch.poseBounds(new THREE.Box3()), size = box.getSize(new THREE.Vector3()), center = box.getCenter(new THREE.Vector3());
    // 1.3 leaves a little air above the head and below the feet, so nothing touches the card's edge
    const dist = Math.max((size.y * 1.3) / 2 / tan, (Math.max(size.x, size.z) * 1.3) / 2 / (tan * aspect));
    cine.apply(THUMB_LOOK);
    const img = cine.renderThumb({ width: POSE_W, height: POSE_H, samples: 4, view: { position: center.clone().addScaledVector(dir, dist), target: center, fov, center } });
    cine.apply(settings);
    ch.tweaks = keep.tweaks; ch.adjust = keep.adjust; ch.setClip(keep.clip); ch.time = keep.time;
    ch.applyPose();
    ch.showRefined(keep.refined);
    if (img) anim.ctx.putImageData(img, 0, 0);
    // several tiles per frame, but never long enough to make the window stutter
    if (performance.now() - slice > 14) { await nextFrame(); slice = performance.now(); }
  }
  rankPoses();
  syncTimeline();
}

/** Push the panel's pose sliders (degrees) onto the character. */
function pushAdjust() {
  const ch = state.character;
  if (!ch) return;
  const a = state.adjust;
  Object.assign(ch.adjust, {
    headTurn: a.headTurn * DEG, headNod: -a.headUp * DEG, headTilt: a.headTilt * DEG,
    bodyTwist: a.bodyTwist * DEG, bodyLean: a.bodyLean * DEG, bodySide: a.bodySide * DEG,
    lArmRaise: a.lArmRaise * DEG, lArmFwd: a.lArmFwd * DEG, lElbow: a.lElbow * DEG,
    rArmRaise: a.rArmRaise * DEG, rArmFwd: a.rArmFwd * DEG, rElbow: a.rElbow * DEG,
  });
  ch.applyPose();
  updateSubject();
  cine.invalidate();
  recordHistory();
  generateStripSoon();
}

/** Back to the plain library pose: clears the sliders and every hand-edited joint. */
function resetCustomPose() {
  for (const k of Object.keys(state.adjust)) state.adjust[k] = 0;
  state.character?.clearTweak();
  if (state.selectedBone >= 0) state.character?.beginTweak(state.selectedBone);
  ui.refreshAll();
  pushAdjust();
}

function lookAtCamera() {
  const ch = state.character;
  if (!ch) return;
  const aim = ch.aimHeadAt(cine.orbitCam.position);
  if (!aim) { ui.toast('This model has no head joint to turn.'); return; }
  state.adjust.headTurn = Math.round(aim.headTurn / DEG);
  state.adjust.headUp = Math.round(-aim.headNod / DEG);
  ui.refreshAll();
  pushAdjust();
}

/* ------------------------------------------------------------ camera */

function frameShot(kind, resetAngle = false) {
  const ch = state.character;
  if (!ch) return;
  state.framing = kind;
  cine.updateViewCamera();
  // Each framing is defined on the body's own landmarks, so it fits big heads, small bodies, hats and floating skins alike.
  const L = ch.landmarks(), H = L.height, headH = Math.max(1e-3, L.headTop - L.chin);
  const box = ch.poseBounds(_box), size = box.getSize(new THREE.Vector3());
  const F = {
    'Full body': { top: L.top + 0.05 * H, bottom: L.feet - 0.05 * H, toHead: 0, wide: true },
    'Thumbnail': { top: L.headTop + 0.06 * H, bottom: L.feet + 0.5 * (L.knee - L.feet), toHead: 0.5 },
    'Waist up': { top: L.headTop + 0.06 * H, bottom: L.knee + 0.4 * (L.pelvis - L.knee), toHead: 0.5 },
    'Bust': { top: L.headTop + 0.35 * headH, bottom: L.chest - 0.35 * (L.chest - L.pelvis), toHead: 0.75 },
    'Close-up': { top: L.headTop + 0.25 * headH, bottom: L.chin - 0.65 * headH, toHead: 1 },
  }[kind] || { top: L.headTop + 0.06 * H, bottom: L.knee, toHead: 0.5 };
  const target = new THREE.Vector3(THREE.MathUtils.lerp(L.center.x, L.head.x, F.toHead), (F.top + F.bottom) / 2, THREE.MathUtils.lerp(L.center.z, L.head.z, F.toHead));
  const fitH = F.top - F.bottom, fitW = F.wide ? Math.max(size.x, size.z) * 1.1 : 0;
  const [ew, eh] = exportSize();
  const tan = Math.tan((cine.view.fov * DEG) / 2), aspect = ew / eh; // the frame always has the export shape
  let dist = Math.max(fitH / 2 / tan, fitW / 2 / (tan * aspect));
  if (!Number.isFinite(dist) || dist <= 0) dist = H * 4;
  const cam = cine.orbitCam;
  const dir = resetAngle ? angleDir(18, 4) : cam.position.clone().sub(cine.target).normalize();
  cine.target.copy(target);
  cam.position.copy(target).addScaledVector(dir, dist);
  orbit.minDistance = H * 0.05; orbit.maxDistance = H * 60;
  orbit.update();
  cine.invalidate();
  touchLooks();
  generateStripSoon();
  ui.refreshAll();
}

const angleDir = (turn, height) => new THREE.Vector3(Math.sin(turn * DEG) * Math.cos(height * DEG), Math.sin(height * DEG), Math.cos(turn * DEG) * Math.cos(height * DEG));

function setAngle(name) {
  state.angle = name;
  const cam = cine.orbitCam, dist = cam.position.distanceTo(cine.target);
  cam.position.copy(cine.target).addScaledVector(angleDir(...ANGLES[name]), dist);
  orbit.update();
  cine.invalidate();
  touchLooks();
  generateStripSoon();
  ui.refreshAll();
}

/** Changing focal length keeps the subject the same size, like swapping lenses and stepping back. */
function onFocalChange() {
  const k = settings.camera.focal / state.lastFocal;
  state.lastFocal = settings.camera.focal;
  const cam = cine.orbitCam;
  cam.position.sub(cine.target).multiplyScalar(k).add(cine.target);
  orbit.update();
  changed();
  touchLooks();
}

/* ------------------------------------------------------------ pointer: focus + joints */

function pointerNdc(e) {
  const r = overlay.getBoundingClientRect();
  return new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -(((e.clientY - r.top) / r.height) * 2 - 1));
}

function focusAt(e) {
  const ch = state.character;
  if (!ch || video.on) return false;
  cine.updateViewCamera();
  const shown = ch.shownMesh;
  shown.boundingSphere = null; shown.boundingBox = null; // recomputed for the current pose
  raycaster.setFromCamera(pointerNdc(e), cine.viewCam);
  const mats = [].concat(shown.material);
  const hit = raycaster.intersectObject(shown, false).find((h) => !h.face || mats[h.face.materialIndex]?.visible !== false);
  if (!hit) { ui.toast('Click on the character to focus there.'); return false; }
  settings.dof.focus = 'point';
  settings.dof.distance = Number((cine.depthOf(hit.point) / unitsPerMeter()).toFixed(3));
  settings.dof.enabled = true;
  ui.refreshAll();
  changed();
  return true;
}

function setPickFocus(on) {
  if (video.on) on = false;
  state.pickFocus = on;
  overlay.classList.toggle('pick', on);
  showHint();
}

function showHint() {
  const h = $('hint');
  const text = state.pickFocus ? 'Click the spot that should be sharp  ·  Esc to cancel'
    : state.poseMode ? (state.selectedBone >= 0 ? 'Drag a ring to rotate the joint  ·  click another dot to switch' : 'Click a dot to pick a joint') : '';
  h.hidden = !text; h.textContent = text;
}

function boneAt(e) {
  const r = overlay.getBoundingClientRect();
  const x = ((e.clientX - r.left) / r.width) * overlay.width, y = ((e.clientY - r.top) / r.height) * overlay.height;
  const reach = 11 * (overlay.width / r.width);
  let best = -1, bestD = reach * reach, bestZ = Infinity;
  for (const b of state.boneScreen) {
    const d = (b.x - x) ** 2 + (b.y - y) ** 2;
    if (d < bestD - 4 || (d < reach * reach && Math.abs(d - bestD) <= 4 && b.z < bestZ)) { best = b.i; bestD = d; bestZ = b.z; }
  }
  return best;
}

function onOverlayPointerDown(e) {
  if (e.button !== 0) return;
  if (state.pickFocus) {
    e.stopImmediatePropagation(); e.preventDefault();
    if (focusAt(e)) setPickFocus(false);
    return;
  }
  if (state.poseMode && !gizmo.axis) {
    const i = boneAt(e);
    if (i >= 0) { e.stopImmediatePropagation(); e.preventDefault(); selectBone(i); }
  }
}

function onOverlayPointerMove(e) {
  if (!state.poseMode || e.buttons) return;
  const i = boneAt(e);
  if (i !== state.hoverBone) { state.hoverBone = i; overlayDirty = true; }
}

function selectBone(i) {
  const ch = state.character;
  state.selectedBone = i;
  if (i >= 0 && ch) { ch.beginTweak(i); gizmo.attach(ch.bones[i]); } else gizmo.detach();
  $('bone-name').textContent = i >= 0 ? 'Selected: ' + ch.bones[i].name : 'Click a dot on the character, then drag a ring to turn that joint.';
  overlayDirty = true; needRedisplay = true;
  showHint();
}

function setPoseMode(on) {
  state.poseMode = on;
  if (on) { state.playing = false; syncTimeline(); } else selectBone(-1);
  $('btn-pose').classList.toggle('on', on);
  overlayDirty = true; needRedisplay = true;
  showHint();
}

/* ------------------------------------------------------------ overlay (guides + joints) */

function drawOverlay() {
  overlayDirty = false;
  const ctx = overlay.getContext('2d'), W = overlay.width, H = overlay.height;
  const px = W / (overlay.clientWidth || W);
  ctx.clearRect(0, 0, W, H);
  const g = settings.view.guides;
  if (g !== 'none' && state.character) {
    ctx.lineWidth = px; ctx.strokeStyle = 'rgba(255,255,255,0.18)';
    ctx.beginPath();
    if (g === 'thirds') for (const k of [1 / 3, 2 / 3]) { ctx.moveTo(W * k, 0); ctx.lineTo(W * k, H); ctx.moveTo(0, H * k); ctx.lineTo(W, H * k); }
    if (g === 'center') { ctx.moveTo(W / 2, 0); ctx.lineTo(W / 2, H); ctx.moveTo(0, H / 2); ctx.lineTo(W, H / 2); }
    ctx.stroke();
  }
  state.boneScreen.length = 0;
  const ch = state.character;
  if (!state.poseMode || !ch) return;
  const cam = cine.viewCam;
  const pts = new Map();
  for (const i of ch.activeBones()) {
    _v.setFromMatrixPosition(ch.bones[i].matrixWorld).project(cam);
    if (_v.z < -1 || _v.z > 1) continue;
    const p = { i, x: (_v.x * 0.5 + 0.5) * W, y: (1 - (_v.y * 0.5 + 0.5)) * H, z: _v.z };
    pts.set(i, p); state.boneScreen.push(p);
  }
  ctx.lineWidth = px; ctx.strokeStyle = 'rgba(200,190,255,0.35)';
  ctx.beginPath();
  for (const p of pts.values()) {
    const parent = ch.bones[p.i].parent, q = parent?.isBone ? pts.get(ch.bones.indexOf(parent)) : null;
    if (q) { ctx.moveTo(p.x, p.y); ctx.lineTo(q.x, q.y); }
  }
  ctx.stroke();
  for (const p of pts.values()) {
    const sel = p.i === state.selectedBone, hov = p.i === state.hoverBone, tweaked = ch.tweaks.has(p.i) && Math.abs(ch.tweaks.get(p.i).w) < 0.99999;
    ctx.beginPath();
    ctx.arc(p.x, p.y, (sel ? 5.5 : hov ? 5 : 3) * px, 0, Math.PI * 2);
    ctx.fillStyle = sel ? '#ffd166' : tweaked ? '#ff7ad1' : hov ? '#ffffff' : 'rgba(215,205,255,0.9)';
    ctx.fill();
    ctx.lineWidth = px; ctx.strokeStyle = 'rgba(10,10,14,0.9)'; ctx.stroke();
  }
  const label = pts.get(state.hoverBone >= 0 ? state.hoverBone : state.selectedBone);
  if (label) {
    ctx.font = `${12 * px}px "Segoe UI", sans-serif`;
    const name = ch.bones[label.i].name, tw = ctx.measureText(name).width;
    ctx.fillStyle = 'rgba(15,15,20,0.92)';
    ctx.fillRect(label.x + 9 * px, label.y - 9 * px, tw + 10 * px, 18 * px);
    ctx.fillStyle = '#fff';
    ctx.fillText(name, label.x + 14 * px, label.y + 4 * px);
  }
}

/* ------------------------------------------------------------ look tiles */

const lookTiles = new Map();
const LOOK_W = 176, LOOK_H = 176;
let lookTimer = 0;

/** A waist-up view of the character from the current camera direction (or from `dir`), for previews. */
function previewView(dir = null, span = 0.72) {
  // span < 0.6: head and shoulders; otherwise head to waist. Both measured on this skin's own body.
  const L = state.character.landmarks(), headH = Math.max(1e-3, L.headTop - L.chin);
  const close = span < 0.6;
  const top = L.headTop + (close ? 0.3 * headH : 0.06 * L.height);
  const bottom = close ? L.chest - 0.35 * (L.chest - L.pelvis) : L.knee + 0.4 * (L.pelvis - L.knee);
  const k = close ? 0.8 : 0.5;
  const target = new THREE.Vector3(THREE.MathUtils.lerp(L.center.x, L.head.x, k), (top + bottom) / 2, THREE.MathUtils.lerp(L.center.z, L.head.z, k));
  const fov = cine.view.fov;
  const toCam = dir || cine.orbitCam.position.clone().sub(cine.target).normalize();
  return { position: target.clone().addScaledVector(toCam, (top - bottom) / 2 / Math.tan((fov * DEG) / 2)), target, fov, center: cine.subject.center };
}

/** Each look tile shows the user's own shot rendered with that look. */
function renderLookThumbs() {
  state.looksStale = false;
  if (!state.character || cine.exporting) { state.looksStale = true; return; }
  const view = previewView();
  for (const [name, tile] of lookTiles) {
    const temp = clone(settings);
    applyLook(temp, name);
    temp.dof.enabled = false; temp.view.backdrop = 'dark'; temp.quality.samples = 8;
    cine.apply(temp);
    const img = cine.renderThumb({ width: LOOK_W, height: LOOK_H, samples: 4, view });
    if (img) tile.ctx.putImageData(img, 0, 0);
  }
  cine.apply(settings);
}

// The small previews in the Camera, Light and Finish lists: name -> 2d context, per tool.
const presetThumbs = { camera: new Map(), light: new Map(), finish: new Map() };
const thumbsStale = { camera: true, light: true, finish: true };
// tiles are 4:5; renders under 80 px come out doubled, so these stay well above that
const PRESET_W = 160, PRESET_H = 200;
function presetCanvas(tool, name) {
  const c = ui.el('canvas', { width: PRESET_W, height: PRESET_H });
  presetThumbs[tool].set(name, c.getContext('2d'));
  return c;
}
/** Renders the previews of one list with the user's own character, pose and look. */
function renderPresetThumbs(tool) {
  thumbsStale[tool] = false;
  if (!state.character || cine.exporting) { thumbsStale[tool] = true; return; }
  for (const [name, ctx] of presetThumbs[tool]) {
    const temp = clone(settings);
    temp.dof.enabled = false; temp.view.backdrop = 'dark'; temp.quality.samples = 8;
    if (tool === 'light') applyPreset(temp.light, LIGHTING[name]);
    if (tool === 'finish') applyPreset(temp.fx, EFFECTS[name]);
    cine.apply(temp);
    const view = previewView(tool === 'camera' ? angleDir(...ANGLES[name]) : null);
    const img = cine.renderThumb({ width: PRESET_W, height: PRESET_H, samples: 4, view });
    if (img) ctx.putImageData(img, 0, 0);
  }
  cine.apply(settings);
}
function renderVisibleThumbs() {
  // busy playing or turning the camera: try again shortly instead of leaving the previews empty
  if (state.playing || state.orbiting || cine.exporting) { clearTimeout(lookTimer); lookTimer = setTimeout(renderVisibleThumbs, 400); return; }
  if (state.tool === 'look' && state.looksStale) renderLookThumbs();
  if (thumbsStale[state.tool]) renderPresetThumbs(state.tool);
  if (state.tool === 'shot' && video.on) setTimeout(() => video.renderMovePreviews(), 50);
}

/** The shot changed: refresh the previews once things settle (only the ones on screen are drawn). */
function touchLooks() {
  state.looksStale = true;
  for (const k of Object.keys(thumbsStale)) thumbsStale[k] = true;
  clearTimeout(lookTimer);
  lookTimer = setTimeout(renderVisibleThumbs, 350);
}

/* ------------------------------------------------------------ panel */

function changed() {
  cine.apply(settings);
  saveSettings(settings);
  ui.refreshAll();
  overlayDirty = true;
  updateReadout();
  recordHistory();
  generateStripSoon();
}

/*
 * Forms: some skins keep a second form or a mount in the same mesh, hidden until the game shows it (Rimuru's
 * wolf Ranga, ridden in the E animations). Those parts (hidden at start, not recall or effect meshes) are
 * offered here: the skin as it starts, the skin with one of them, or that one alone.
 */
function buildFormRow() {
  const row = $('form-row'), ch = state.character;
  row.replaceChildren();
  const base = ch ? ch.parts.filter((p) => !p.isEffect && p.material.visible) : [];
  // a Deadlock hero's hidden meshes are ability props and spare ammo counts, not other forms: Model > Parts shows them
  const props = new Set(state.lib?.game === 'deadlock' ? state.model?.hidden || [] : []);
  const alts = ch ? ch.parts.filter((p) => !p.isEffect && !p.material.visible && p.bones && p.bones.size && !props.has(p.name)) : [];
  row.hidden = !alts.length || !base.length;
  if (row.hidden) return;
  const name = $('skin-name').textContent || 'Skin';
  const nice = (p) => prettyName(p.name);
  const opts = [['base', name]];
  for (const p of alts) opts.push(['with:' + p.name, name + ' + ' + nice(p)], ['only:' + p.name, nice(p) + ' only']);
  const pick = { form: 'base' };
  const note = ui.el('div', { class: 'note form-note', hidden: true });
  let framingBefore = state.framing;
  ui.select(row, 'Form', pick, 'form', opts, {
    onChange: async (v) => {
      const [kind, partName] = v.split(':');
      const part = alts.find((p) => p.name === partName);
      const shows = part ? await animationsShowing(part) : null;
      if (state.character !== ch) return;
      for (const p of base) p.material.visible = kind !== 'only';
      for (const p of alts) p.material.visible = p === part;
      ch.partsChanged(); buildPartsList(); overlayDirty = true;
      note.hidden = !part;
      if (part) {
        const loops = shows.filter((s) => !s.handover), more = shows.length - loops.length;
        note.textContent = !shows.length
          ? `None of this skin's animations show ${nice(part)}; it may stay tiny or out of place.`
          : `${nice(part)} shows in ${(loops.length ? loops : shows).map((s) => prettyName(s.anim.name)).join(', ')}` +
            (loops.length && more ? ` and ${more} animation${more > 1 ? 's' : ''} going into or out of it.` : '.');
      }
      // the part is folded away in the other animations: move to its own loop (Homeguard), also from a hand-over
      const now = shows && shows.find((s) => s.anim === state.anim);
      if (shows && shows.length && (!now || (now.handover && !shows[0].handover))) await selectAnimation(shows[0].anim);
      else { updateSubject(); cine.invalidate(); }
      // the closer framings are set on the champion's own head and body: the whole figure keeps the new part in view
      if (part) { if (state.framing !== 'Full body') framingBefore = state.framing; frameShot('Full body'); }
      else frameShot(framingBefore || 'Thumbnail');
    },
  });
  row.append(note);
}
/** The animations in which a part is actually out (not folded down to a point), longest first. Cached per part. */
async function animationsShowing(part) {
  if (part.shownIn) return part.shownIn;
  const ch = state.character, saved = ch.parts.map((p) => p.material.visible), clipWas = ch.clip, timeWas = ch.time;
  busy('Finding the animations with ' + prettyName(part.name));
  const out = [];
  try {
    for (const p of ch.parts) p.material.visible = p === part;
    const size = new THREE.Vector3();
    for (const a of state.anims) {
      const clip = await getClip(a, true);
      if (!clip || state.character !== ch) continue;
      const mapped = ch.mapClip(clip);
      let best = 0;
      for (const f of [0.25, 0.5, 0.75]) { ch.poseFrom(mapped, clip.duration * f); best = Math.max(best, ch.poseBounds(new THREE.Box3()).getSize(size).length()); }
      out.push({ anim: a, size: best, duration: clip.duration });
    }
  } finally {
    ch.parts.forEach((p, i) => { p.material.visible = saved[i]; });
    ch.clip = clipWas; ch.time = timeWas; ch.applyPose();
    busy(null);
  }
  // "out" = at least half the size it reaches at most (folded away it is a few units across)
  const top = Math.max(0, ...out.map((o) => o.size));
  // the form's own loop first (Homeguard), then the hand-overs into and out of it (idle to homeguard, mount in...)
  const handover = (o) => (/(^|_)tr_|to_?(idle|run|walk|attack|crit|homeguard)|mount_?(in|out)|(^|_)(in|out|enter|exit)$/i.test(o.anim.name) ? 1 : 0);
  for (const o of out) o.handover = handover(o) === 1;
  part.shownIn = out.filter((o) => o.size > top * 0.5 && top > 0).sort((a, b) => handover(a) - handover(b) || b.duration - a.duration);
  return part.shownIn;
}

function buildPartsList() {
  const wrap = $('parts-list');
  const ch = state.character;
  wrap.replaceChildren();
  if (!ch) return;
  for (const part of ch.parts) {
    const cb = ui.el('input', { type: 'checkbox', class: 'cbx' });
    cb.checked = part.material.visible;
    cb.addEventListener('change', () => { part.material.visible = cb.checked; ch.partsChanged(); updateSubject(); overlayDirty = true; cine.invalidate(); });
    const holder = { alpha: part.alpha };
    const row = ui.el('label', { class: 'part' }, [cb, ui.el('span', { class: 'ellipsis name', text: part.name, title: part.name })]);
    ui.select(row, null, holder, 'alpha', [['opaque', 'Solid'], ['cutout', 'Cut-out'], ['blend', 'Blend']], { onChange: (v) => { ch.setPartAlpha(part, v); cine.invalidate(); } });
    wrap.append(row);
  }
}

/* ---------- tools ---------- */

// Every tool has what you pick on the left and its settings on the right.
const TOOLS = {
  picture: [
    { value: 'pose', label: 'Pose', icon: 'pose', key: 'P' },
    { value: 'camera', label: 'Camera', icon: 'camera', key: 'C' },
    { value: 'light', label: 'Lighting', icon: 'light', key: 'L' },
    { value: 'look', label: 'Color', icon: 'look', key: 'K' },
    { value: 'finish', label: 'Effects', icon: 'finish', key: 'F' },
  ],
  video: [
    { value: 'pose', label: 'Animation', icon: 'run', key: 'P' },
    { value: 'scene', label: 'Map', icon: 'map', key: 'N' },
    { value: 'shot', label: 'Camera path', icon: 'video', key: 'C' },
    { value: 'look', label: 'Color', icon: 'look', key: 'K' },
    { value: 'finish', label: 'Effects', icon: 'finish', key: 'F' },
  ],
  thumbnail: [
    { value: 'thumb', label: 'Layers', icon: 'layers', key: 'L' },
  ],
};
const L = {}, R = {};
const currentMode = () => (video.on ? 'video' : thumb.on ? 'thumbnail' : 'picture');

function showTool(id) {
  const mode = currentMode();
  if (!TOOLS[mode].some((t) => t.value === id)) id = 'pose';
  state.tool = id;
  // in Thumbnail mode every tool shares the right panel: the picked layer's settings
  const left = L[id], right = mode === 'video' && id === 'pose' ? R.motion : mode === 'thumbnail' ? R.thumb : R[id];
  for (const p of Object.values(L)) { const on = p === left; if (p.hidden === on) { p.hidden = !on; if (on) restartAnim(p); } }
  for (const p of Object.values(R)) { const on = p === right; if (p.hidden === on) { p.hidden = !on; if (on) restartAnim(p); } }
  $('left-body').scrollTop = 0; $('right-body').scrollTop = 0;
  renderVisibleThumbs();
  if (id !== 'pose' && state.poseMode) setPoseMode(false); // joint dots only show while their panel is open
  ui.refreshAll();
}
const restartAnim = (el) => { el.classList.remove('pane'); void el.offsetWidth; el.classList.add('pane'); };

function setMode(mode) {
  // switching to Picture mid-export used to leave Picture mode with the map and the video camera
  if (video.exporting) { ui.toast("Wait for the export to finish, or cancel it first."); return; }
  if (cine.exporting) return;
  if (mode === 'video' && !access.video) { ui.toast(lockedText(), 'info'); return; }
  if (mode === 'thumbnail' && !state.character) { ui.toast('Open a skin first: the thumbnail uses its character.'); return; }
  if (mode !== 'thumbnail' && thumb.on) thumb.leave();
  if (mode === 'thumbnail') {
    // the character is rendered as set up in Picture mode, so Video mode is left first
    if (video.on) { video.leave(); cine.autoEV = state.autoEV; cine.apply(settings); }
    // the map is not shown here: its geometry and textures leave memory (Video mode reads it again when it is needed)
    if (video.env.loaded) video.env.unload();
    document.body.dataset.mode = 'thumbnail';
    const entering = thumb.enter(); // turns the mode on at once; the template and the render follow
    buildToolTabs();
    $('export-bar').hidden = true; $('export-bar-video').hidden = true;
    $('btn-export').dataset.tip = access.template?.found === false ? 'Saves the thumbnail as a PNG where you pick' : 'Saves Thumbnail.png in the skin\'s Footages folder';
    $('export-label').textContent = 'Save thumbnail';
    showTool('thumb');
    layout();
    entering.then(() => { layout(); ui.refreshAll(); });
    return;
  }
  if ((mode === 'video') !== video.on) {
    if (mode === 'video') {
      if (state.poseMode) setPoseMode(false);
      setPickFocus(false);
      state.playing = false;
      video.enter();
    } else video.leave();
  }
  document.body.dataset.mode = mode;
  // the per-skin exposure correction is for Picture mode; video scenes keep the exposure matched to the game
  cine.autoEV = mode === "video" ? 0 : state.autoEV;
  cine.apply(settings);
  buildToolTabs();
  $('export-bar').hidden = mode === 'video';
  $('export-bar-video').hidden = mode !== 'video';
  $('btn-export').dataset.tip = mode === 'video' ? 'Renders the video file' : 'Renders the picture as a PNG';
  $('export-label').textContent = mode === 'video' ? 'Export video' : 'Export picture';
  updateReadout();
  showTool(state.tool);
  layout();
  syncTimeline(true);
  cine.invalidate();
  ui.refreshAll();
}

function buildToolTabs() {
  const mode = currentMode();
  ui.slideGroup($('tools'), 'tools', TOOLS[mode], { get: () => state.tool, set: (v) => showTool(v) });
  $('tools').hidden = TOOLS[mode].length < 2;   // one tool (Thumbnail: the layer list) needs no tab bar
}

/* ---------- panes ---------- */

const ANGLE_INFO = { 'Front': 'Straight on', 'Left 3/4': 'Turned to the left', 'Right 3/4': 'Turned to the right', 'Hero (low)': 'Low, looking up', 'From above': 'High, looking down', 'Side': 'Profile', 'Back 3/4': 'Over the shoulder' };
const LIGHT_INFO = {
  'Soft front': 'Even light, gentle shadows', 'Classic': 'Soft light from the front left', 'Rembrandt': 'Light patch on the far cheek', 'Butterfly': 'High and centred',
  'Side': 'Half the face in shadow', 'From above': 'Straight down from overhead', 'From below': 'Spooky light from underneath', 'Backlit': 'Bright edges, darker front',
  'Rim only': 'Dark figure with a lit outline', 'Stage': 'Spotlight from above', 'High key': 'Bright, almost no shadow', 'Low key': 'Dark and moody', 'Flat': 'As it looks in the game',
};
const FINISH_INFO = {
  'None': 'The raw render', 'Cinematic': 'Soft glow, fine grain', 'Clean': 'A little glow and detail', 'Crisp': 'Sharp detail, light grain', 'Soft': 'Haze and glow',
  'Dreamy': 'Strong glow and haze', 'Film': 'Grain, fade and colour fringe', 'Matte': 'Lifted blacks', 'Glow': 'Bright parts bloom', 'Sticker': 'White outline', 'Thumbnail pop': 'Outline, glow and detail',
  'Epic': 'Bars, streaks, warm glow', 'Anamorphic': 'Blue lens streaks, bars', 'Halation': 'Red film glow on lights', 'Cinema bars': 'Wide 2.39 frame',
  'Light leak': 'Warm light from the edge', 'Dream haze': 'Soft glowing haze', 'Old film': 'Grain, fade, warm leak', 'VHS': 'Tape lines and colour bleed',
};
const FRAMINGS = [['Full body', 'Full'], ['Thumbnail', 'Thumbnail'], ['Waist up', 'Waist'], ['Bust', 'Bust'], ['Close-up', 'Face']];
const sceneLightNote = () => video.on && settings.video.sceneLight && settings.video.background !== 'none';

function pane(host, id, store) {
  const p = ui.el('div', { class: 'pane', 'data-tool': id, hidden: true });
  host.append(p);
  store[id] = p;
  return p;
}

function buildPanel() {
  const s = settings;
  const on = { onChange: changed };
  const left = $('left-body'), right = $('right-body');
  for (const id of ['pose', 'camera', 'light', 'look', 'finish', 'scene', 'shot', 'thumb']) pane(left, id, L);
  for (const id of ['pose', 'motion', 'camera', 'light', 'look', 'finish', 'scene', 'shot', 'thumb']) pane(right, id, R);
  thumb.buildPanes(L, () => showTool('thumb'));
  thumb.buildRight(R.thumb);

  /* ===== Pose: left ===== */
  const search = ui.el('input', { id: 'pose-search', type: 'text', placeholder: 'Search poses', spellcheck: 'false' });
  search.addEventListener('input', () => { state.poseFilterTouched = true; filterPoseTiles(); });
  search.addEventListener('keydown', (e) => { if (e.key === 'Escape') { search.value = ''; filterPoseTiles(); search.blur(); } e.stopPropagation(); });
  const find = ui.el('div', { class: 'find' }, [ui.el('label', { class: 'search' }, [ui.icon('search'), search, ui.el('kbd', { text: 'Ctrl F' })])]);
  L.pose.append(find);
  ui.select(find, null, state, 'poseFilter', POSE_FILTERS, { onChange: () => { state.poseFilterTouched = true; filterPoseTiles(); } });
  const poseHead = ui.el('div', { class: 'count' }, [ui.el('b'), ui.el('span')]);
  L.pose.append(poseHead);
  updatePoseHead = () => {
    const label = POSE_FILTERS.find(([v]) => v === state.poseFilter)?.[1] || '';
    const kind = video.on ? 'animations' : 'poses';
    poseHead.firstChild.textContent = `${label} ${kind}`;
    poseHead.lastChild.textContent = state.anims.length ? `${state.poseShown ?? state.anims.length} of ${state.anims.length}` : '';
    search.placeholder = 'Search ' + kind;
  };
  ui.onRefresh(updatePoseHead);
  L.pose.append(ui.el('div', { class: 'grid' }, [ui.el('div', { id: 'pose-grid', class: 'tiles' })]), ui.el('div', { id: 'pose-empty', class: 'note empty-note', text: 'Open a skin to see its poses.' }));

  /* ===== Pose: right (picture: shape it by hand) ===== */
  ui.header(R.pose, 'Adjust pose', { action: ui.iconButton('reset', 'Reset the pose', resetCustomPose) });
  const adj = { onChange: pushAdjust };
  let g = ui.group(R.pose, 'Head');
  ui.slider(g, 'Turn', state.adjust, 'headTurn', { min: -70, max: 70, step: 1, unit: '°', ...adj });
  ui.slider(g, 'Nod', state.adjust, 'headUp', { min: -40, max: 40, step: 1, unit: '°', ...adj, title: 'Up and down' });
  ui.slider(g, 'Tilt', state.adjust, 'headTilt', { min: -30, max: 30, step: 1, unit: '°', ...adj });
  ui.pair(g, [
    { label: 'Face camera', onClick: lookAtCamera, title: 'Turns the head toward the camera' },
    { label: 'Reset head', onClick: () => { Object.assign(state.adjust, { headTurn: 0, headUp: 0, headTilt: 0 }); pushAdjust(); ui.refreshAll(); }, title: 'Puts the head back as the pose had it' },
  ]);
  g = ui.group(R.pose, 'Body');
  ui.slider(g, 'Twist', state.adjust, 'bodyTwist', { min: -45, max: 45, step: 1, unit: '°', ...adj });
  ui.slider(g, 'Lean', state.adjust, 'bodyLean', { min: -30, max: 30, step: 1, unit: '°', ...adj, title: 'Forward and back' });
  ui.slider(g, 'Side bend', state.adjust, 'bodySide', { min: -30, max: 30, step: 1, unit: '°', ...adj });
  const armSide = { v: 'l' };
  g = ui.group(R.pose, 'Arms');
  ui.pair(g, [{ value: 'l', label: 'Left arm' }, { value: 'r', label: 'Right arm' }], { get: () => armSide.v, set: (v) => { armSide.v = v; ui.refreshAll(); } });
  for (const key of ['l', 'r']) {
    const box = ui.el('div', { class: 'rows' });
    ui.slider(box, 'Raise', state.adjust, key + 'ArmRaise', { min: -90, max: 90, step: 1, unit: '°', ...adj });
    ui.slider(box, 'Forward', state.adjust, key + 'ArmFwd', { min: -90, max: 90, step: 1, unit: '°', ...adj });
    ui.slider(box, 'Elbow', state.adjust, key + 'Elbow', { min: -40, max: 140, step: 1, unit: '°', ...adj });
    g.append(ui.showWhen(box, () => armSide.v === key));
  }
  const armsOk = () => !state.character || state.character.hasArms;
  ui.showWhen(g.section, armsOk);
  g = ui.group(R.pose, 'Joints');
  ui.pair(g, [
    { label: 'Edit on picture', onClick: () => setPoseMode(!state.poseMode), ref: (b) => { b.id = 'btn-pose'; }, title: 'Shows the joints as dots on the character' },
    { label: 'Reset joint', onClick: () => { const ch = state.character, i = state.selectedBone; if (ch && i >= 0) { ch.clearTweak(i); ch.beginTweak(i); updateSubject(); cine.invalidate(); } }, title: 'Undoes the changes to the selected joint' },
  ]);
  g.append(ui.el('div', { id: 'bone-name', class: 'note', text: 'Click a dot on the character, then drag a ring to turn that joint.' }));
  const model = ui.more(R.pose, 'Model');
  ui.slider(model, 'Smooth bends', s.model, 'smooth', { min: 0, max: 1, step: 0.01, ...ui.pct, onChange: () => { updateSubject(); saveSettings(s); }, title: 'Repairs creases at hips, chest and armpits when joints bend' });
  ui.toggle(model, 'Double sided', s.model, 'doubleSided', { onChange: () => { state.character?.setDoubleSided(s.model.doubleSided); changed(); } });
  model.append(ui.el('div', { id: 'parts-list', class: 'parts' }));

  /* ===== Camera ===== */
  ui.header(L.camera, 'Camera', { count: Object.keys(ANGLES).length });
  ui.tiles(L.camera, Object.keys(ANGLES).map((name) => ({ name, desc: ANGLE_INFO[name], media: presetCanvas('camera', name) })), { onPick: setAngle, isActive: (name) => state.angle === name });
  const camHead = ui.header(R.camera, 'Camera');
  ui.onRefresh(() => camHead.setTitle(state.angle || 'Custom angle'));
  g = ui.group(R.camera, 'Lens');
  ui.slider(g, 'Zoom', s.camera, 'focal', { min: 14, max: 300, step: 1, log: true, unit: ' mm', onChange: onFocalChange, title: 'Long lenses flatten the face and look cinematic' });
  ui.slider(g, 'Tilt', s.camera, 'roll', { min: -45, max: 45, step: 0.5, unit: '°', ...on });
  g = ui.group(R.camera, 'Background blur');
  ui.toggle(g, 'Blur the background', s.dof, 'enabled', on);
  ui.slider(g, 'Amount', s.dof, 'blur', { min: 0, max: 1, step: 0.01, ...ui.pct, ...on });
  ui.select(g, 'Sharp on', s.dof, 'focus', [['face', 'The face'], ['target', 'Centre of the shot'], ['point', 'A point I pick']], on);
  ui.buttons(g, [{ label: 'Pick the sharp point', onClick: () => setPickFocus(!state.pickFocus), title: 'Or double-click the character' }]);

  /* ===== Light ===== */
  ui.header(L.light, 'Lighting', { count: Object.keys(LIGHTING).length });
  ui.tiles(L.light, Object.keys(LIGHTING).map((name) => ({ name, desc: LIGHT_INFO[name], media: presetCanvas('light', name) })), {
    onPick: (name) => { applyPreset(s.light, LIGHTING[name]); changed(); },
    isActive: (name) => isPreset(s.light, LIGHTING[name]),
  });
  const lightHead = ui.header(R.light, 'Lighting', { action: ui.iconButton('reset', 'Reset the light', () => { merge(s.light, clone(DEFAULTS.light)); merge(s.highlights, clone(DEFAULTS.highlights)); changed(); }) });
  ui.onRefresh(() => lightHead.setTitle(Object.keys(LIGHTING).find((n) => isPreset(s.light, LIGHTING[n])) || 'Custom light'));
  ui.showWhen(ui.note(R.light, 'This video has a scene, so the character is lit by it. Switch off "Light the character from the scene" under Scene to use these lights.'), sceneLightNote).classList.add('empty-note');
  g = ui.group(R.light, 'Main light');
  ui.slider(g, 'Lighting', s.light, 'relight', { min: 0, max: 1, step: 0.01, ...ui.pct, ...on, title: '0 keeps the flat painted texture from the game, 100 lights the model fully' });
  ui.slider(g, 'Strength', s.light, 'key', { min: 0, max: 4, step: 0.01, ...ui.pct, ...on });
  ui.slider(g, 'Side', s.light, 'keyAz', { min: -180, max: 180, step: 1, unit: '°', ...on });
  ui.slider(g, 'Height', s.light, 'keyEl', { min: -30, max: 89, step: 1, unit: '°', ...on });
  ui.color(g, 'Colour', s.light, 'keyColor', on);
  g = ui.group(R.light, 'Fill and shadow');
  ui.slider(g, 'Fill light', s.light, 'fill', { min: 0, max: 2, step: 0.01, ...ui.pct, ...on, title: 'Softens the shadow side' });
  ui.slider(g, 'Soft shading', s.light, 'soft', { min: 0, max: 1, step: 0.01, ...ui.pct, ...on, title: 'Darkens creases naturally: under the chin, between arm and body' });
  ui.toggle(g, 'Cast shadows', s.light, 'shadows', on);
  ui.slider(g, 'Shadow softness', s.light, 'shadowSoft', { min: 0, max: 1, step: 0.01, ...ui.pct, ...on });
  ui.toggle(g, 'Move with the camera', s.light, 'follow', on);
  g = ui.group(R.light, 'Edge light');
  ui.swatches(g, Object.keys(HIGHLIGHTS).slice(0, 18), {
    colors: (name) => HIGHLIGHTS[name].colorA ? [HIGHLIGHTS[name].colorA, HIGHLIGHTS[name].colorB] : [],
    onPick: (name) => { applyPreset(s.highlights, HIGHLIGHTS[name]); changed(); },
    isActive: (name) => isPreset(s.highlights, HIGHLIGHTS[name]),
  });
  ui.slider(g, 'Strength', s.highlights, 'amount', { min: 0, max: 2.5, step: 0.01, ...ui.pct, ...on });
  ui.slider(g, 'Width', s.highlights, 'width', { min: 0, max: 1, step: 0.01, ...ui.pct, ...on });
  ui.slider(g, 'Shine', s.highlights, 'shine', { min: 0, max: 1, step: 0.01, ...ui.pct, ...on, title: 'Glossy reflections of the main light' });
  let m = ui.more(R.light, 'More light');
  ui.color(m, 'Fill colour', s.light, 'fillColor', on);
  ui.slider(m, 'Ambient', s.light, 'ambient', { min: 0, max: 2, step: 0.01, ...ui.pct, ...on });
  ui.color(m, 'Ambient colour', s.light, 'ambientColor', on);
  ui.slider(m, 'Floor shadow', s.light, 'ground', { min: 0, max: 1, step: 0.01, ...ui.pct, ...on, title: 'Adds a soft shadow under the character to the PNG' });
  ui.color(m, 'Edge colour 1', s.highlights, 'colorA', on);
  ui.slider(m, 'Edge 1 strength', s.highlights, 'strengthA', { min: 0, max: 4, step: 0.01, ...ui.pct, ...on });
  ui.slider(m, 'Edge 1 angle', s.highlights, 'angleA', { min: 0, max: 360, step: 1, unit: '°', ...on });
  ui.color(m, 'Edge colour 2', s.highlights, 'colorB', on);
  ui.slider(m, 'Edge 2 strength', s.highlights, 'strengthB', { min: 0, max: 4, step: 0.01, ...ui.pct, ...on });
  ui.slider(m, 'Edge 2 angle', s.highlights, 'angleB', { min: 0, max: 360, step: 1, unit: '°', ...on });

  /* ===== Look ===== */
  ui.header(L.look, 'Color', { count: Object.keys(LOOKS).length });
  const lookGrid = ui.el('div', { class: 'tiles' });
  for (const name of Object.keys(LOOKS)) {
    const canvas = ui.el('canvas', { width: LOOK_W, height: LOOK_H });
    const tile = ui.el('button', { class: 'tile', type: 'button', title: name, onclick: () => { applyLook(s, name); changed(); } }, [ui.el('span', { class: 'img' }, [canvas]), ui.el('span', { class: 'n' }, [ui.el('span', { text: name })])]);
    lookTiles.set(name, { tile, canvas, ctx: canvas.getContext('2d') });
    lookGrid.append(tile);
  }
  ui.onRefresh(() => { for (const [name, t] of lookTiles) t.tile.classList.toggle('on', isLook(s, name)); });
  L.look.append(ui.el('div', { class: 'grid' }, [lookGrid]));
  const lookHead = ui.header(R.look, 'Color', { action: ui.iconButton('reset', 'Reset the colour', () => { merge(s.grade, clone(DEFAULTS.grade)); changed(); }) });
  ui.onRefresh(() => lookHead.setTitle(Object.keys(LOOKS).find((n) => isLook(s, n)) || 'Custom look'));
  g = ui.group(R.look, 'Colour');
  ui.slider(g, 'Brightness', s.grade, 'exposure', { min: -2, max: 2, step: 0.05, unit: ' EV', ...on, title: 'In camera stops: +1 is twice as bright' });
  ui.slider(g, 'Contrast', s.grade, 'contrast', { min: 0.6, max: 1.5, step: 0.01, ...ui.pct, ...on });
  ui.slider(g, 'Saturation', s.grade, 'saturation', { min: 0, max: 2, step: 0.01, ...ui.pct, ...on });
  ui.slider(g, 'Warmth', s.grade, 'temperature', { min: -1, max: 1, step: 0.01, ...ui.pct, ...on });
  m = ui.more(R.look, 'Film and tint');
  ui.select(m, 'Film response', s.grade, 'tone', [['neutral', 'Neutral', 'True colours'], ['aces', 'Punchy film'], ['agx', 'Soft film'], ['deadlock', 'Deadlock', 'The game\'s own curve'], ['none', 'None']], on);
  ui.slider(m, 'Green / pink', s.grade, 'tint', { min: -1, max: 1, step: 0.01, ...ui.pct, ...on });
  ui.slider(m, 'Bleach bypass', s.grade, 'bleach', { min: 0, max: 1, step: 0.01, ...ui.pct, ...on, title: 'Drains colour and hardens contrast, like skipping the bleach when developing film' });
  ui.slider(m, 'Split toning', s.grade, 'split', { min: 0, max: 1, step: 0.01, ...ui.pct, ...on, title: 'Tints dark and bright areas with two colours' });
  ui.color(m, 'Dark areas', s.grade, 'shadowTint', on);
  ui.color(m, 'Bright areas', s.grade, 'highlightTint', on);

  /* ===== Finish ===== */
  ui.header(L.finish, 'Effects', { count: Object.keys(EFFECTS).length });
  ui.tiles(L.finish, Object.keys(EFFECTS).map((name) => ({ name, desc: FINISH_INFO[name], media: presetCanvas('finish', name) })), {
    onPick: (name) => { applyPreset(s.fx, EFFECTS[name]); changed(); },
    isActive: (name) => isPreset(s.fx, EFFECTS[name]),
  });
  const finishHead = ui.header(R.finish, 'Effects', { action: ui.iconButton('reset', 'Reset the finish', () => { merge(s.fx, clone(DEFAULTS.fx)); changed(); }) });
  ui.onRefresh(() => finishHead.setTitle(Object.keys(EFFECTS).find((n) => isPreset(s.fx, EFFECTS[n])) || 'Custom finish'));
  g = ui.group(R.finish, 'Fine-tune');
  ui.slider(g, 'Soft glow', s.fx, 'bloom', { min: 0, max: 1.5, step: 0.01, ...ui.pct, ...on, title: 'Bright areas bleed softly into their surroundings' });
  ui.slider(g, 'Soft focus', s.fx, 'mist', { min: 0, max: 1, step: 0.01, ...ui.pct, ...on, title: 'A gentle haze, like a diffusion filter' });
  ui.slider(g, 'Detail', s.fx, 'detail', { min: 0, max: 1, step: 0.01, ...ui.pct, ...on, title: 'Sharpens the texture and adds local contrast' });
  ui.slider(g, 'Grain', s.fx, 'grain', { min: 0, max: 1, step: 0.01, ...ui.pct, ...on });
  ui.slider(g, 'Fade', s.fx, 'fade', { min: 0, max: 1, step: 0.01, ...ui.pct, ...on, title: 'Lifts the blacks a little' });
  ui.slider(g, 'Colour fringe', s.fx, 'fringe', { min: 0, max: 1, step: 0.01, ...ui.pct, ...on, title: 'Slight colour separation toward the edges, as real lenses have' });
  g = ui.group(R.finish, 'Whole frame');
  ui.showWhen(ui.note(g, 'These show on videos with a scene. A transparent picture has no frame to put them on.'), () => !video.on || settings.video.background === 'none').classList.add('empty-note');
  ui.slider(g, 'Halation', s.fx, 'halation', { min: 0, max: 1, step: 0.01, ...ui.pct, ...on, title: 'Bright lights bleed a warm red glow, as on film' });
  ui.slider(g, 'Lens streaks', s.fx, 'streak', { min: 0, max: 1, step: 0.01, ...ui.pct, ...on, title: 'Long thin blue lines through bright spots, as anamorphic lenses draw' });
  ui.slider(g, 'Light leak', s.fx, 'leak', { min: 0, max: 1, step: 0.01, ...ui.pct, ...on, title: 'Warm light spilling in from the edge of the frame' });
  ui.slider(g, 'Cinema bars', s.fx, 'bars', { min: 0, max: 1, step: 0.01, ...ui.pct, ...on, title: 'Black bars that crop the frame toward 2.39 : 1' });
  ui.slider(g, 'Tape', s.fx, 'scan', { min: 0, max: 1, step: 0.01, ...ui.pct, ...on, title: 'Scan lines and colour bleed, like an old video tape' });
  m = ui.more(R.finish, 'Outline and glow');
  ui.slider(m, 'Outline', s.fx, 'outline', { min: 0, max: 1, step: 0.01, ...ui.pct, ...on });
  ui.color(m, 'Outline colour', s.fx, 'outlineColor', on);
  ui.slider(m, 'Outer glow', s.fx, 'glow', { min: 0, max: 1, step: 0.01, ...ui.pct, ...on });
  ui.slider(m, 'Glow size', s.fx, 'glowSize', { min: 0, max: 1, step: 0.01, ...ui.pct, ...on });
  ui.color(m, 'Glow colour', s.fx, 'glowColor', on);
  m = ui.more(R.finish, 'Quality and reset');
  ui.slider(m, 'Glow starts at', s.fx, 'bloomThreshold', { min: 0, max: 2, step: 0.01, ...ui.pct, ...on, title: 'Lower makes more of the picture glow' });
  ui.select(m, 'Preview', s.quality, 'samples', [[64, 'Fast'], [192, 'Balanced'], [512, 'Fine']], on);
  ui.buttons(m, [{ label: 'Reset every setting', onClick: () => { merge(s, clone(DEFAULTS)); state.lastFocal = s.camera.focal; layout(); changed(); } }]);

  /* ===== Video ===== */
  video.buildPanel({ motion: R.motion, sceneLeft: L.scene, sceneRight: R.scene, shotLeft: L.shot, shotRight: R.shot });
  const videoNote = { look: 'The colour applies to the whole frame, scene included. The scene still does the lighting.', finish: 'Whole frame effects cover the scene too. The rest act on the character.' };
  for (const id of ['look', 'finish']) ui.showWhen(R[id].insertBefore(ui.el('div', { class: 'note empty-note', text: videoNote[id] }), R[id].children[1]), () => video.on);

  /* ===== Export (under the right panel) ===== */
  const bar = $('export-bar');
  ui.select(bar, null, s.export, 'size', [
    ['1920x1080', '1920 × 1080', 'HD'], ['2560x1440', '2560 × 1440', '2K'], ['3840x2160', '3840 × 2160', '4K'], ['1280x720', '1280 × 720'], '-',
    ['1080x1080', '1080 × 1080', 'Square'], ['2160x2160', '2160 × 2160', 'Square'], ['1080x1350', '1080 × 1350', '4 : 5'], ['1080x1920', '1080 × 1920', 'Story'],
  ], { onChange: () => { layout(); saveSettings(s); touchLooks(); updateReadout(); }, up: true, inline: 'Size' });
  ui.select(bar, null, s.export, 'samples', [[128, 'Draft', 'Fast'], [512, 'High'], [1536, 'Best', 'Slow']], { onChange: () => saveSettings(s), up: true, inline: 'Quality' });
  ui.toggle(bar, 'Trim empty space', s.export, 'trim', { onChange: () => saveSettings(s) }).title = 'Crops the PNG tightly around the character';
  // this pose and camera into the Spotlight thumbnail template (Thumbnail mode)
  const thumbBtn = ui.el('button', { class: 'pb aebtn', type: 'button', 'data-tip': 'Put this pose and camera into the thumbnail template', onclick: () => { thumb.state.render = null; setMode('thumbnail'); } }, [ui.icon('t-image'), 'Make thumbnail']);
  bar.append(thumbBtn);
  ui.onRefresh(() => { thumbBtn.disabled = !state.character; });
  video.buildExportBar($('export-bar-video'));
  // the intro goes straight into the Spotlight project (names, colours and icons are set in the dialog)
  const aeBtn = ui.el('button', { class: 'pb aebtn', type: 'button', 'data-tip': 'Render this intro into the Spotlight project', onclick: () => ae.open() }, [ui.icon('t-ae'), 'Send to After Effects']);
  $('export-bar-video').append(aeBtn);
  ui.onRefresh(() => { aeBtn.disabled = !state.character; aeBtn.dataset.tip = state.lib?.game === 'deadlock' ? 'Render this intro into the Deadlock project' : 'Render this intro into the Spotlight project'; });

  /* ===== The bar above the picture ===== */
  ui.slideGroup($('frame-seg'), 'seg', FRAMINGS.map(([value, label]) => ({ value, label })), { get: () => state.framing, set: (v) => frameShot(v) });
  const views = $('view-tools');
  const thirds = ui.el('button', { class: 'tg', type: 'button', 'data-tip': 'Rule of thirds', 'data-key': 'G' }, [ui.icon('t-grid')]);
  thirds.addEventListener('click', () => { s.view.guides = s.view.guides === 'none' ? 'thirds' : 'none'; changed(); });
  ui.onRefresh(() => thirds.classList.toggle('on', s.view.guides !== 'none'));
  // the preview background: one button showing the current one, a menu with the four
  const BACKDROPS = [['dark', '#0c0c10', 'Dark'], ['grey', '#3b3b42', 'Grey'], ['light', '#e8e8ee', 'Light'], ['checker', '', 'See-through']];
  const dotFor = (id) => { const b = BACKDROPS.find((x) => x[0] === id) || BACKDROPS[0]; return ui.el('span', { class: 'dot' + (b[0] === 'checker' ? ' checker' : ''), style: b[1] ? `background:${b[1]}` : null }); };
  const bgButton = ui.el('button', { class: 'tg', type: 'button', 'data-tip': 'Preview background (not in the PNG)' });
  const bgMenu = ui.el('div', { class: 'menu' }, [ui.el('div', { class: 'mh', text: 'Preview background' })]);
  const bgPick = ui.el('div', { class: 'bgpick picture-only' }, [bgButton, bgMenu]);
  for (const [id, , label] of BACKDROPS) {
    const item = ui.el('button', { type: 'button' }, [dotFor(id), ui.el('span', { text: label }), ui.icon('check')]);
    item.addEventListener('click', (e) => { e.stopPropagation(); s.view.backdrop = id; bgPick.classList.remove('open'); changed(); });
    ui.onRefresh(() => item.classList.toggle('on', s.view.backdrop === id));
    bgMenu.append(item);
  }
  bgButton.addEventListener('click', (e) => { e.stopPropagation(); bgPick.classList.toggle('open'); });
  document.addEventListener('click', () => bgPick.classList.remove('open'));
  ui.onRefresh(() => bgButton.replaceChildren(dotFor(s.view.backdrop)));
  views.append(thirds, bgPick);
  $('frame-seg').classList.add('picture-only'); $('frame-sep').classList.add('picture-only');

  /* ===== Picture / Video ===== */
  ui.slideGroup($('mode'), 'seg', [{ value: 'picture', label: 'Picture' }, { value: 'video', label: 'Video' }, { value: 'thumbnail', label: 'Thumbnail' }], { get: currentMode, set: (v) => setMode(v) });
  markVideoLock();
}

/* ---------- Video needs After Effects and the Spotlight template (other PCs get Picture and Thumbnail) ---------- */
let access = { video: true };
function lockedText() {
  const s = access;
  const missing = [!s.ae?.found && 'After Effects', !s.template?.found && 'the Spotlight template'].filter(Boolean).join(' and ');
  return `Video needs ${missing || 'After Effects and the Spotlight template'} on this PC.`;
}
// without them the Video tab is not shown at all: the switch is Picture and Thumbnail
function markVideoLock() {
  const b = document.querySelector('#mode button[data-v=video]');
  if (!b) return;
  b.style.display = access.video ? '' : 'none';
  $('mode').place?.();
}
function setAccess(s) {
  access = s;
  markVideoLock();
  if (!s.video && video.on && !video.exporting) setMode('picture');
}
// what this PC has (After Effects, the Spotlight template); in a plain browser everything stays open
async function readStatus() {
  try { const s = await window.native?.status?.(); if (s) return s; } catch { /* older main process */ }
  return { ae: { found: true }, template: { found: true }, video: true };
}

/* ---------- the readout on the picture ---------- */

function updateReadout() {
  const [w, h] = exportSize();
  $('ro-left').textContent = state.character ? `${w} × ${h}` + (video.on ? '' : ` · ${Math.round(settings.camera.focal)} mm`) : '';
  $('ro-right').textContent = !state.character ? '' : video.on ? `${settings.video.format.toUpperCase()} · ${settings.video.fps} fps` : 'PNG · transparent';
}

/* ------------------------------------------------------------ timeline */

let rulerFor = '';
function buildRuler(dur) {
  const key = dur.toFixed(3) + '@' + $('track').clientWidth;
  if (key === rulerFor) return;
  rulerFor = key;
  const rul = $('rul');
  rul.replaceChildren();
  if (!(dur > 0)) return;
  const major = dur <= 4 ? 0.5 : dur <= 10 ? 1 : dur <= 30 ? 2 : 5, minor = major / 5;
  for (let i = 0; i * minor <= dur + 1e-6; i++) {
    const t = i * minor, x = (t / dur) * 100, isMajor = i % 5 === 0;
    rul.append(ui.el('span', { class: 'tk' + (isMajor ? '' : ' m'), style: `left:${x}%` }));
    if (isMajor) rul.append(ui.el('span', { class: 'lb', style: `left:${x}%`, text: (Number.isInteger(t) ? t : t.toFixed(1)) + ' s' }));
  }
  requestAnimationFrame(() => { const end = rul.getBoundingClientRect().right; for (const l of rul.querySelectorAll('.lb')) if (l.getBoundingClientRect().right > end) l.remove(); placeHead(); });
}

let headP = 0;
function placeHead() {
  const x = headP * 100 + '%';
  $('phl').style.left = x; $('past').style.width = x;
  // the time pill rides on the playhead but never leaves the track
  const pill = $('pill'), w = $('track').clientWidth, pw = pill.offsetWidth;
  pill.style.transform = 'none';
  pill.style.left = Math.min(w - pw, Math.max(0, headP * w - pw / 2)) + 'px';
  // a number under the time pill or the best-frame star is hidden so they never overlap
  const covers = [$('pill'), $('best-mark')].filter((el) => !el.hidden).map((el) => el.getBoundingClientRect());
  for (const l of $('rul').querySelectorAll('.lb')) {
    const r = l.getBoundingClientRect();
    l.style.opacity = covers.some((p) => r.right > p.left - 4 && r.left < p.right + 4) ? 0 : 1;
  }
}

const fmtTime = (x) => String(Math.floor(x / 60)).padStart(2, '0') + ':' + (x % 60).toFixed(2).padStart(5, '0');

function syncTimeline(rebuild = false) {
  const ch = state.character;
  let t = 0, dur = 0, name = '', meta = '', rate = '';
  if (video?.on) {
    t = video.time; dur = video.length;
    name = settings.video.shot; rate = `${settings.video.fps} fps`;
  } else if (ch?.clip) {
    t = ch.time; dur = ch.clip.duration;
    const fps = ch.clip.fps || 30, frames = Math.max(1, Math.round(dur * fps));
    name = prettyName(state.anim?.name || ''); meta = `Frame ${Math.round(t * fps)} of ${frames}`; rate = `${Math.round(fps)} fps`;
  } else if (ch) name = 'Rest pose';
  const active = dur > 0;
  $('track').classList.toggle('off', !active);
  $('clip-name').textContent = name;
  $('clip-meta').textContent = meta;
  $('clip-rate').textContent = rate;
  $('time-label').innerHTML = active ? `${fmtTime(t)} <span>/ ${fmtTime(dur)}</span>` : '';
  if (rebuild || active) buildRuler(dur);
  headP = active ? Math.min(1, Math.max(0, t / dur)) : 0;
  $('pill').textContent = active ? t.toFixed(2) + ' s' : '';
  $('pill').hidden = $('phl').hidden = !active;
  const best = !video?.on && state.anim?.best != null && active;
  $('best-mark').hidden = !best;
  if (best) $('best-mark').style.left = (state.anim.best / dur) * 100 + '%';
  $('btn-best').disabled = !best;
  if (best) $('best-mark').dataset.tip = `Best frame · ${state.anim.best.toFixed(2)} s`;
  placeHead();
  const playing = video?.on ? video.playing : state.playing;
  $('btn-play').classList.toggle('on', !!playing);
  $('btn-play').dataset.tip = playing ? 'Pause' : 'Play';
  if (rebuild) generateStrip();
}

function scrubTo(p) {
  if (video.on) { video.scrub(p); return; }
  state.playing = false;
  const c = state.character?.clip;
  if (c) setTime(p * c.duration);
}
{
  const tr = $('track');
  const at = (e) => { const r = tr.getBoundingClientRect(); return Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)); };
  tr.addEventListener('pointerdown', (e) => { if (e.button) return; tr.setPointerCapture(e.pointerId); tr.dataset.drag = '1'; scrubTo(at(e)); });
  tr.addEventListener('pointermove', (e) => { const r = tr.getBoundingClientRect(); $('hov').style.left = (e.clientX - r.left) + 'px'; if (tr.dataset.drag) scrubTo(at(e)); });
  const end = () => { if (tr.dataset.drag) { delete tr.dataset.drag; generateStripSoon(); } };
  tr.addEventListener('pointerup', end); tr.addEventListener('pointercancel', end);
  $('best-mark').addEventListener('pointerdown', (e) => { e.stopPropagation(); jumpToBest(); });
  new ResizeObserver(() => { rulerFor = ''; syncTimeline(); generateStripSoon(); }).observe(tr);
}
function jumpToBest() { if (!video.on && state.anim?.best != null) { state.playing = false; setTime(state.anim.best); } }

/* filmstrip: small renders of the pose along the timeline, in the current shot and look */
let stripToken = 0, stripTimer = 0;
const STRIP_H = 36, STRIP_WIDE = 384;
/** The box around a picture's visible pixels: { x, y, w, h, cx } in pixels, or null when it is empty. */
function alphaBox(img) {
  const { data, width, height } = img;
  let x0 = width, y0 = height, x1 = -1, y1 = -1;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (data[(y * width + x) * 4 + 3] > 24) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  return x1 < 0 ? null : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1, cx: (x0 + x1 + 1) / 2 };
}
function generateStripSoon() { clearTimeout(stripTimer); stripTimer = setTimeout(generateStrip, 500); }
async function generateStrip() {
  const token = ++stripToken;
  const strip = $('strip'), ch = state.character;
  const width = strip.clientWidth;
  const count = Math.max(4, Math.min(24, Math.floor(width / 56)));
  if (video.on || !ch?.clip || !width) { strip.replaceChildren(...Array.from({ length: count }, () => ui.el('span', { class: 'blank' }))); return; }
  const cw = Math.round(width / count), w = Math.max(32, cw), h = STRIP_H;
  const canvases = Array.from({ length: count }, () => ui.el('canvas', { width: w * 2, height: h * 2 }));
  if (strip.children.length !== count || strip.firstChild?.tagName !== 'CANVAS') strip.replaceChildren(...canvases);
  else canvases.splice(0, count, ...strip.children);
  // one wide view for the whole clip, from the current camera angle: 2.8 body heights tall around the character
  const fov = cine.view.fov, H = ch.height, c0 = cine.subject.center;
  const wideTarget = new THREE.Vector3(c0.x, c0.y + H * 0.3, c0.z);
  const toCam = cine.orbitCam.position.clone().sub(cine.target).normalize();
  const wide = { position: wideTarget.clone().addScaledVector(toCam, (H * 2.8) / 2 / Math.tan((fov * DEG) / 2)), target: wideTarget, fov, center: wideTarget };
  const src = ui.el('canvas', { width: STRIP_WIDE, height: STRIP_WIDE });
  for (let i = 0; i < count; i++) {
    while (cine.exporting || state.playing || state.orbiting) { await nextFrame(); if (token !== stripToken) return; }
    if (token !== stripToken || state.character !== ch || !ch.clip) return;
    const clip = ch.clip, keep = ch.time;
    ch.time = (clip.duration * (i + 0.5)) / count;
    ch.applyPose();
    // Framed from the picture itself: the frame is drawn wide (room for jumps, dashes and drops), the
    // character's own pixels are found, and the top two thirds of them (head to about the waist) fill
    // the cell. Measuring the body in 3D fails on clips that move far or change shape (Rimuru's slime).
    // the refined (smoothed) mesh is a snapshot of the paused pose, so frames are drawn from the live one
    const refined = ch.refined;
    ch.showRefined(false);
    const img = cine.renderThumb({ width: STRIP_WIDE, height: STRIP_WIDE, samples: 2, view: wide });
    ch.time = keep; ch.applyPose();
    ch.showRefined(refined);
    const cv = canvases[i];
    cv.width = w * 2; cv.height = h * 2;
    const g = cv.getContext('2d');
    g.clearRect(0, 0, cv.width, cv.height);
    const box = img && alphaBox(img);
    if (box) {
      src.getContext('2d').putImageData(img, 0, 0);
      const bh = Math.max(box.h * 0.66, 24 * (STRIP_WIDE / 384)), bw = bh * (cv.width / cv.height);
      g.drawImage(src, box.cx - bw / 2, box.y - bh * 0.04, bw, bh, 0, 0, cv.width, cv.height);
    }
    await nextFrame();
  }
}

$('btn-play').addEventListener('click', togglePlay);
$('btn-prev').addEventListener('click', () => stepFrame(-1));
$('btn-next').addEventListener('click', () => stepFrame(1));
$('btn-best').addEventListener('click', jumpToBest);

/* ------------------------------------------------------------ undo / redo */

const history = { list: [], index: -1, timer: 0, restoring: false };
const snapshot = () => JSON.stringify({ s: settings, a: state.adjust });
function recordHistory() {
  if (history.restoring) return;
  clearTimeout(history.timer);
  history.timer = setTimeout(() => {
    const snap = snapshot();
    if (history.list[history.index] === snap) return;
    history.list.splice(history.index + 1);
    history.list.push(snap);
    if (history.list.length > 100) history.list.shift();
    history.index = history.list.length - 1;
    syncUndo();
  }, 350);
}
function restoreHistory(dir) {
  clearTimeout(history.timer);
  const i = history.index + dir;
  if (i < 0 || i >= history.list.length) return;
  history.index = i;
  history.restoring = true;
  const snap = JSON.parse(history.list[i]);
  merge(settings, snap.s);
  Object.assign(state.adjust, snap.a);
  pushAdjust();
  state.lastFocal = settings.camera.focal;
  changed();
  layout();
  touchLooks();
  history.restoring = false;
  syncUndo();
}
function syncUndo() { $('btn-undo').disabled = history.index <= 0; $('btn-redo').disabled = history.index >= history.list.length - 1; }
$('btn-undo').addEventListener('click', () => restoreHistory(-1));
$('btn-redo').addEventListener('click', () => restoreHistory(1));

/* ------------------------------------------------------------ export */

/** Renders the current shot to a PNG blob. */
async function renderPng(onProgress, suffix = '') {
  const [w, h] = exportSize();
  state.playing = false;
  const res = await cine.renderStill({ width: w, height: h, samples: settings.export.samples, onProgress });
  let cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  cv.getContext('2d').putImageData(new ImageData(res.pixels, w, h), 0, 0);
  if (settings.export.trim) {
    let x0 = w, y0 = h, x1 = -1, y1 = -1;
    for (let y = 0, i = 3; y < h; y++) for (let x = 0; x < w; x++, i += 4) {
      if (res.pixels[i] > 2) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    }
    if (x1 >= x0 && y1 >= y0) {
      const out = document.createElement('canvas');
      out.width = x1 - x0 + 1; out.height = y1 - y0 + 1;
      out.getContext('2d').drawImage(cv, x0, y0, out.width, out.height, 0, 0, out.width, out.height);
      cv = out;
    }
  }
  const blob = await new Promise((resolve) => cv.toBlob(resolve, 'image/png'));
  const clean = (t) => String(t || '').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase();
  const name = [clean(state.model?.champion || state.model?.label) || 'skin', clean(state.anim?.name) || 'pose', `${cv.width}x${cv.height}`].join('_') + suffix + '.png';
  return { blob, name };
}

/** Saves a rendered PNG: into `dir` when given, else asks where (desktop) or into the exports folder (browser). */
async function writePng({ blob, name }, dir = null) {
  if (native?.writePng && dir) return native.writePng(dir, name, await blob.arrayBuffer());
  if (native?.savePng) return native.savePng(name, await blob.arrayBuffer());
  const r = await fetch('/api/export?name=' + encodeURIComponent(name), { method: 'POST', body: blob });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || 'the file could not be written');
  return j.path;
}

async function doExport() {
  if (!state.character || cine.exporting) return;
  if (video.on) { video.exportVideo(); return; }
  if (thumb.on) { thumb.exportPng(); return; }
  const btn = $('btn-export'), bar = btn.querySelector('.bar');
  btn.classList.add('busy');
  busy('Rendering 0%');
  try {
    const res = await renderPng((p) => { busy(`Rendering ${Math.round(p * 100)}%`); bar.style.width = Math.round(p * 100) + '%'; });
    const saved = await writePng(res);
    if (saved) { state.lastExport = saved; ui.toast('Saved ' + saved.split(/[\\/]/).pop(), '', native?.showFile ? { label: 'Show in folder', run: () => native.showFile(saved) } : null); }
  } catch (err) {
    console.error(err);
    ui.toast('Export failed: ' + (err.message || err), 'error');
  } finally {
    busy(null);
    btn.classList.remove('busy');
    bar.style.width = '0';
    touchLooks();
  }
}

/* ------------------------------------------------------------ skin menu and theme */

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  matchTitleBar();
  try { localStorage.setItem('skinshot.theme', theme); } catch { /* storage unavailable */ }
  buildSkinMenu();
}
// Windows' own window buttons take the title bar's colours
function matchTitleBar() {
  const css = getComputedStyle(document.documentElement);
  window.native?.titleBar?.({ color: css.getPropertyValue('--bg-2').trim(), symbol: css.getPropertyValue('--text-2').trim() });
}
function buildSkinMenu() {
  const items = $('skin-items');
  const light = document.documentElement.dataset.theme === 'light';
  const row = (iconId, text, side, run) => { const b = ui.el('button', { type: 'button' }, [ui.icon(iconId), ui.el('span', { text }), side ? ui.el('small', { text: side }) : null]); b.addEventListener('click', (e) => { e.stopPropagation(); $('skin-menu').classList.remove('open'); run(); }); return b; };
  items.replaceChildren(
    row('folder', 'Open skin file…', 'Ctrl O', () => pickSkin('file')),
    row('folder', 'Open unpacked folder…', '', () => pickSkin('folder')),
  );
  if (lastOpened) {
    const recent = row('chevron-right', skinTitle(lastOpened), '', () => openSkin(lastOpened));
    recent.title = lastOpened;   // the full path stays one hover away
    items.append(ui.el('hr'), ui.el('div', { class: 'mh', text: 'Recent' }), recent);
  }
  items.append(ui.el('hr'), row(light ? 'eye-off' : 'eye', light ? 'Dark theme' : 'Light theme', '', () => applyTheme(light ? 'dark' : 'light')));
}
$('btn-skin').addEventListener('click', (e) => { e.stopPropagation(); $('skin-menu').classList.toggle('open'); });
document.addEventListener('click', () => $('skin-menu').classList.remove('open'));

/* ------------------------------------------------------------ wiring */

let lastOpened = null;
try { lastOpened = localStorage.getItem('skinshot.lastFolder'); } catch { /* storage unavailable */ }
let savedTheme = 'dark';
try { savedTheme = localStorage.getItem('skinshot.theme') || 'dark'; } catch { /* storage unavailable */ }
document.documentElement.dataset.theme = savedTheme;
matchTitleBar();

state.tool = 'pose';
state.framing = 'Thumbnail';
ui.initTooltips();
buildPanel();
buildSkinMenu();
setMode('picture');
readStatus().then((s) => { setAccess(s); setupWhatsNew({ version: s.version }); });
layout();
cine.apply(settings);
updateReadout();
recordHistory();
syncUndo();

$('btn-export').addEventListener('click', doExport);
$('btn-open-2').addEventListener('click', () => pickSkin('file'));
$('btn-open-3').addEventListener('click', () => pickSkin('folder'));
// Deadlock live: a small panel beside the game for its HUD and camera (deadlocklive.js)
// the Deadlock live button only shows with a Deadlock skin open (League has no live game controls)
ui.onRefresh(() => { const dl = state.lib?.game === 'deadlock'; $('btn-live').hidden = !dl; $('live-sep').hidden = !dl; });
for (const id of ['btn-live', 'btn-live-2']) $(id)?.addEventListener('click', () => (window.native?.live ? window.native.live.open() : ui.toast('Deadlock live needs the desktop app.')));

window.addEventListener('keydown', (e) => {
  const typing = (e.target instanceof HTMLInputElement && e.target.type !== 'range' && e.target.type !== 'checkbox') || e.target instanceof HTMLSelectElement;
  const ctrl = e.ctrlKey || e.metaKey;
  if (ctrl && e.code === 'KeyO') { e.preventDefault(); pickSkin('file'); return; }
  if (ctrl && e.code === 'KeyE') { e.preventDefault(); doExport(); return; }
  // Thumbnail mode has its own undo (its layers, words and colours); Picture's pose search is not there
  if (thumb.on && ctrl && (e.code === 'KeyS' || e.code === 'KeyF')) { e.preventDefault(); return; }
  if (ctrl && e.code === 'KeyF') { e.preventDefault(); showTool('pose'); $('pose-search').focus(); return; }
  if (typing) return;
  const redo = ctrl && (e.code === 'KeyY' || (e.code === 'KeyZ' && e.shiftKey)), undo = ctrl && e.code === 'KeyZ' && !e.shiftKey;
  if (thumb.on && (undo || redo)) { e.preventDefault(); thumb.undo(redo ? 1 : -1); return; }
  if (redo) { e.preventDefault(); restoreHistory(1); return; }
  if (undo) { e.preventDefault(); restoreHistory(-1); return; }
  if (ctrl || e.altKey) return;
  // Thumbnail mode: the play, frame and focus keys belong to the hidden 3D view, so only the tool keys work
  if (thumb.on) {
    const tool = TOOLS.thumbnail.find((t) => 'Key' + t.key === e.code);
    if (tool) showTool(tool.value);
    return;
  }
  if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
  else if (e.code === 'ArrowLeft') { e.preventDefault(); stepFrame(-1); }
  else if (e.code === 'ArrowRight') { e.preventDefault(); stepFrame(1); }
  else if (e.code === 'Escape') { if (state.pickFocus) setPickFocus(false); else if (state.poseMode) setPoseMode(false); }
  else if (e.code === 'KeyB') jumpToBest();
  else if (e.code === 'KeyG') { settings.view.guides = settings.view.guides === 'none' ? 'thirds' : 'none'; changed(); }
  else if (e.code === 'KeyD') setPickFocus(!state.pickFocus);
  else {
    const tool = TOOLS[currentMode()].find((t) => 'Key' + t.key === e.code);
    if (tool) showTool(tool.value);
  }
});
// the card lights up while a file is dragged over the window
window.addEventListener('dragover', (e) => { e.preventDefault(); $('drop').classList.add('over'); });
window.addEventListener('dragleave', (e) => { if (!e.relatedTarget) $('drop').classList.remove('over'); });
window.addEventListener('drop', (e) => {
  e.preventDefault();
  $('drop').classList.remove('over');
  const file = e.dataTransfer?.files?.[0];
  const dropped = file && native?.pathOf?.(file);
  if (dropped) openSkin(dropped);
});

if (lastOpened) {
  // the last skin: its name, then the kind of file and the folder it is in (the full path stays one hover away)
  const parts = lastOpened.split(/[\\/]/).filter(Boolean);
  const ext = (parts.at(-1).match(/\.(modpkg|fantome|zip|vpk)$/i)?.[1] || 'folder').toLowerCase();
  const where = parts.slice(-3, -1).join(' / ');
  $('recent').append(ui.el('span', { class: 'cap', text: 'Last opened' }), ui.el('button', { class: 'recent', type: 'button', title: lastOpened, onclick: () => openSkin(lastOpened) }, [
    ui.el('span', { class: 'rk' }, [ui.icon('folder')]),
    ui.el('span', { class: 'rt' }, [ui.el('b', { text: skinTitle(lastOpened) }), ui.el('span', { text: (ext === 'folder' ? 'Folder' : '.' + ext) + (where ? '  ·  ' + where : '') })]),
    ui.icon('chevron-right'),
  ]));
}
const startWith = new URLSearchParams(location.search).get('open');
if (startWith) openSkin(startWith);
// the page crashed and the window brought it back: reopen the skin it had
const recovered = new URLSearchParams(location.search).get('recovered');
if (recovered) {
  window.history.replaceState(null, '', location.pathname); // window's: `history` here is the app's undo history
  if (!startWith && lastOpened) openSkin(lastOpened);
  ui.toast('Huss stopped unexpectedly and was restarted. Export the video again: it carries on where it stopped.', 'error');
}

/* ------------------------------------------------------------ main loop */

let last = performance.now();
function tick(now) {
  requestAnimationFrame(tick);
  const ms = now - last;
  last = now;
  // minimised or hidden (the window keeps running in the background for exports): the preview waits, so the
  // GPU is free for the game or After Effects; it carries on when the window is back
  if (document.hidden) return;
  const ch = state.character;
  if (video.on) video.tick(ms);
  else if (state.playing && ch?.clip) {
    let t = ch.time + Math.min(0.1, ms / 1000);
    if (t > ch.clip.duration) t = ch.clip.duration > 0 ? t % ch.clip.duration : 0;
    ch.time = t;
    ch.applyPose();
    updateSubject();
    syncTimeline();
    cine.invalidate();
  }
  if (thumb.on) return; // the 3D preview is hidden behind the thumbnail: no GPU spent on it
  const converging = cine.sampleIndex > 0 && cine.sampleIndex < cine.targetSamples;
  const drew = cine.frame(state.orbiting || state.playing || video.playing, (state.playing && !video.on) || video.moving);
  if (drew) {
    if (converging) cine.tuneBatch(ms);
    needRedisplay = false;
    $('progress').classList.toggle('done', !ch || cine.sampleIndex >= cine.targetSamples);
    $('progress-bar').style.width = (ch ? cine.progress * 100 : 0) + '%';
  } else if (needRedisplay) {
    needRedisplay = false;
    cine.redisplay();
  }
  if (overlayDirty) drawOverlay();
}
requestAnimationFrame(tick);
