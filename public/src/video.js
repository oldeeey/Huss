// The video studio: a camera move (shot) around the posed or animated character, an optional
// League map behind it, and export to a video file. No game needs to be running.
import * as THREE from 'three';
import * as ui from './ui.js';
import { SHOTS, shotCamera } from './shots.js';
import { MapEnvironment, MOODS, STUDIOS } from './env.js';
import { saveSettings } from './settings.js';
import { Character } from './character.js';
import { DEADLOCK_SCALE } from './formats/glbhero.js';
import { setMapDetail } from './texmem.js';
import { gameLightAt, gamePositionOf, gameDirectionOf, worldDirectionOf, worldPositionOf, pointLightAt } from './bakedlight.js';

const DEG = Math.PI / 180;

/** Good first places to stand, per map (map units as shown on the minimap, and which way to look). */
const START_SPOTS = {
  map11: { x: -6588, z: 6780, turn: -135 },
  map12: { x: -6400, z: 6400, turn: 45 },
};

/**
 * Scenes: a place on a map, the way the camera faces there, a mood and where the sun stands.
 * Places without coordinates let the app find a floor near the middle of that map.
 * sun is measured from the camera: 0 shines from the camera, 180 from straight behind the character.
 */
export const SCENES = [
  { id: 'mid', name: 'Mid lane', map: 'map11/base_srx', x: -6588, z: 6780, turn: -135, mood: 'Cinematic', sun: 45 },
  { id: 'ridge', name: 'Golden ridge', map: 'map11/base_srx', x: -2300, z: 12300, turn: -90, mood: 'Golden hour', sun: 152 },
  { id: 'river', name: 'River at dusk', map: 'map11/base_srx', x: -7450, z: 7450, turn: 0, mood: 'Blue hour', sun: 160 },
  { id: 'dragon', name: 'Dragon pit, dawn', map: 'map11/base_srx', x: -9866, z: 4414, turn: 0, mood: 'Misty dawn', sun: 145 },
  { id: 'baron', name: 'Baron pit, night', map: 'map11/base_srx', x: -5007, z: 10471, turn: 0, mood: 'Moonlit', sun: 125 },
  // the outro's own place (where the user recorded theirs): just inside the Baron pit mouth on the classic Rift
  { id: 'outro', name: 'Baron pit mouth', map: 'map11/base', x: -4590, z: 9900, turn: -165, mood: 'Natural', sun: 125 },
  { id: 'ruins', name: 'Ruins at sunset', map: 'map11/base_srx', x: -12900, z: 12900, turn: 180, mood: 'Golden hour', sun: -150 },
  { id: 'pines', name: 'Storm in the pines', map: 'map11/base_srx', x: -12400, z: 2500, turn: 90, mood: 'Stormy', sun: 60 },
  { id: 'plains', name: 'Open plains', map: 'map11/base_srx', x: -1900, z: 2000, turn: 0, mood: 'Cinematic', sun: 120 },
  { id: 'blossom', name: 'Spirit Blossom', map: 'map11/bloom', x: -6588, z: 6780, turn: 90, mood: 'Blue hour', sun: 150 },
  { id: 'abyss', name: 'Howling Abyss', map: 'map12/base', x: -3300, z: 3300, turn: 0, mood: 'Stormy', sun: 70 },
  { id: 'fires', name: 'Abyss by firelight', map: 'map12/base', x: -9500, z: 9500, turn: 180, mood: 'Moonlit', sun: 130 },
  { id: 'desert', name: 'Desert arena', map: 'map30/arenac', turn: 0, mood: 'Golden hour', sun: 150 },
  // Deadlock: real map places, then studio backdrops in the style the game shows its heroes in (see STUDIOS in env.js)
  // the user's own opening spot: the manhole on the tutorial map's Storage street (game point 2254.75, -1773.97, from the camera path of
  // their clips). The hero faces the game's +y, as in those clips.
  // the pickups as in their clips: the Gun nearest the spot, then Movement
  { id: 'dl_storage', name: 'Storage street', map: 'deadlock/new_player_basics', x: -3379.4, z: 4295.3, turn: -90, mood: 'Cool street', sun: 40, game: 'deadlock',
    pickups: { near: [2254.75, -1773.97], kinds: ['gun', 'movement'] },
    // the game's own picture: its tone curve at the top of its auto exposure (+0.5 EV), no extra contrast or colour
    grade: { tone: 'deadlock', exposure: 0.25, contrast: 1, saturation: 1, temperature: 0, tint: 0, split: 0 } },
  // the tutorial map's shop (shop_01 at game 1408, -864, facing -y): the hero stands 200 units in front of the cart
  { id: 'dl_shop', name: 'Shop', map: 'deadlock/new_player_basics', x: -2026.9, z: 2682.2, turn: 0, mood: 'Cool street', sun: 40, game: 'deadlock',
    pickups: { near: [1408, -1064], kinds: ['gun', 'movement'] },
    grade: { tone: 'deadlock', exposure: 0.25, contrast: 1, saturation: 1, temperature: 0, tint: 0, split: 0 } },
  // a sunlit street corner by the bounce pad (game 2624, -860), looking up the street at the lamp post and the city
  { id: 'dl_corner', name: 'Sunny corner', map: 'deadlock/new_player_basics', x: -1638.3, z: 4998.7, turn: 0, mood: 'Cool street', sun: 40, game: 'deadlock',
    pickups: { near: [2624, -860], kinds: ['gun', 'movement'] },
    grade: { tone: 'deadlock', exposure: 0.25, contrast: 1, saturation: 1, temperature: 0, tint: 0, split: 0 } },
  // the middle of the Sandbox plaza (30 m in), looking at the trees, the brownstones and the delivery truck
  { id: 'dl_sandbox', name: 'Sandbox', map: 'deadlock/hero_testing', x: 2250, z: 0, turn: 0, mood: 'Natural', sun: 40, game: 'deadlock' },
  ...[['select', 'Cinematic'], ['amber', 'Golden hour'], ['sapphire', 'Blue hour'], ['occult', 'Moonlit'], ['ember', 'Golden hour'], ['smoke', 'Overcast']]
    .map(([key, mood]) => ({ id: 'dl_' + key, name: STUDIOS[key].label, map: 'studio/' + key, x: 0, z: 0, turn: 0, mood, sun: 40, game: 'deadlock' })),
];
/** The game a scene belongs to. */
const sceneGame = (sc) => sc.game || 'league';

/** One line that fits under each camera move tile. */
const MOVE_INFO = {
  'Hero rise': 'Rises from the ground', 'Push in': 'Moves in to waist-up', 'Pull back': 'Face out to full body',
  'Orbit': 'Half circle, right side to left', 'Low sweep': 'Low arc to the front', 'Crane down': 'Drops to eye level',
  'Outro': 'Still frame, standing idle',
};

export function createVideoStudio({ cine, state, settings, orbit, busy, native, updateSubject, onTimeline, onLayout, exportName, idleClips }) {
  const v = settings.video;
  if (!MOODS[v.mood]) v.mood = 'Cinematic'; // a mood saved by an older version
  const env = new MapEnvironment(cine.renderer);
  cine.env = env;
  cine.envBlur = 1;

  const st = {
    on: false, time: 0, playing: false, exporting: false, cancel: false,
    subject: null, focus: 100, poseTime: 0, saved: null,
    clip: null, idle: null, // the chosen animation, and the idle loop it flows into
    maps: null, gameFound: null, loadingMap: false,
  };
  const els = {};

  const shot = () => SHOTS[v.shot] || SHOTS['Hero rise'];
  const length = () => Math.max(0.5, v.length);
  const size = () => { const m = /^(\d+)x(\d+)$/.exec(v.size); return m ? [Number(m[1]), Number(m[2])] : [1920, 1080]; };

  /* ---------- character ---------- */

  const _p = new THREE.Vector3(), _box = new THREE.Box3();
  /** The middle of the body: the hips, or the middle of the pose for rigs without them. */
  function bodyCenter(ch) {
    const bone = ch.pelvisBone || ch.chestBone;
    return bone ? _p.setFromMatrixPosition(bone.matrixWorld) : ch.poseBounds(_box).getCenter(_p);
  }

  const _T = [0, 0, 0], _R = [0, 0, 0, 1], _S = [1, 1, 1];
  /** How far a clip's last frame is from its first: the largest joint rotation between them, in degrees. */
  function loopGap(clip) {
    let worst = 0;
    for (let k = 0; k < clip.hashes.length; k++) {
      if (!(clip.sample(k, 0, _T, _R, _S) & 2)) continue;
      const a = _R[0], b = _R[1], c = _R[2], d = _R[3];
      if (!(clip.sample(k, clip.duration, _T, _R, _S) & 2)) continue;
      worst = Math.max(worst, 2 * Math.acos(Math.min(1, Math.abs(a * _R[0] + b * _R[1] + c * _R[2] + d * _R[3]))) / DEG);
    }
    return worst;
  }

  /** Find the model's base idle: the idle whose end meets its start, so it can run for as long as needed. */
  async function findIdle() {
    const ch = state.character;
    st.idle = null;
    if (!ch || !idleClips) return;
    const order = [/^idle1$/i, /^idle1_?base$/i, /^idle_?base$/i, /^idle$/i, /^idle1_?sway$/i, /^idle1/i, /^idle/i, /idle/i];
    const rank = (name) => { const i = order.findIndex((re) => re.test(name)); return i < 0 ? order.length : i; };
    const list = (await idleClips()).sort((a, b) => rank(a.name) - rank(b.name));
    if (state.character !== ch) return;
    for (const it of list) if (it.clip.duration > 0.2 && loopGap(it.clip) < 8) { st.idle = { clip: ch.mapClip(it.clip), name: it.name }; break; }
  }

  const isOutro = () => !!SHOTS[v.shot]?.outro;

  /*
   * The outro keeps its own place: map, spot, viewing angle, light. Choosing the Outro move swaps it in
   * (the intro's place is kept aside) and choosing any other move swaps the intro's place back, so the
   * spot set once for the outro is used for every skin after.
   */
  // what the intro and the outro each keep for themselves; the camera side and the character's turn too, so
  // turning the character for the outro leaves the intro as it was
  const SCENE_KEYS = ['scene', 'background', 'mood', 'sun', 'turn', 'spotX', 'spotZ', 'placedOn', 'side', 'face'];
  // Where the user recorded their own outro: just inside the Baron pit mouth on the classic Rift, looking into
  // the pit past the broken pillar. Natural light keeps the map's own colours.
  const OUTRO_PLACE = { scene: 'outro', background: 'map11/base', mood: 'Natural', sun: 125, turn: -165, spotX: -4590, spotZ: 9900, placedOn: 'map11/base', side: 0, face: 0 };
  const placeNow = () => Object.fromEntries(SCENE_KEYS.map((k) => [k, v[k]]));
  async function usePlace(p) {
    if (!p) return;
    Object.assign(v, p);
    fillBackgrounds();
    ui.refreshAll();
    await showBackground();
    changed();
  }
  function chooseShot(name) {
    if (st.exporting) return; // the move is being rendered: it stays as it is until the export ends
    const league = gameNow() === 'league';
    const toOutro = league && !!SHOTS[name]?.outro, fromOutro = league && isOutro();
    if (toOutro && !fromOutro) v.introPlace = placeNow();
    if (fromOutro && !toOutro) v.outroPlace = placeNow();
    v.shot = name; v.length = SHOTS[name].duration;
    ui.refreshAll();
    if (toOutro && !fromOutro) return usePlace(v.outroPlace || OUTRO_PLACE);
    if (fromOutro && !toOutro) return usePlace(v.introPlace);
    changed();
    return Promise.resolve();
  }
  /**
   * Renders the outro into a file (for Send to After Effects): the character standing in its idle for
   * `seconds`, at the outro's own place. The move, its length and the place are put back afterwards.
   */
  /** Renders the move on screen into a file (for Send to After Effects) for `seconds`; the length is put back. */
  async function renderIntro(out, format, seconds) {
    const wasLength = v.length;
    if (seconds > 0) v.length = seconds;
    ui.refreshAll(); measure(); setFrame(0);
    try { return await exportVideo({ out, format }); }
    finally { v.length = wasLength; ui.refreshAll(); if (st.on) { measure(); setFrame(Math.min(st.time, length())); } }
  }
  async function renderOutro(out, format, seconds) {
    const was = v.shot, wasLength = v.length;
    await chooseShot('Outro');
    if (seconds > 0) v.length = seconds;
    measure(); setFrame(0);
    try { return await exportVideo({ out, format }); }
    finally { if (was !== 'Outro') await chooseShot(was); v.length = wasLength; ui.refreshAll(); if (st.on) { measure(); setFrame(Math.min(st.time, length())); } }
  }

  const ease = (x) => x * x * (3 - 2 * x);
  /**
   * What the character is doing at a moment of the shot: { a, ta } or, while one animation is
   * handing over to the next, { a, ta, b, tb, w }.
   * The chosen animation plays once. After it, the character carries on in its idle, as it does
   * in the game, instead of starting the same animation over.
   */
  function animAt(t) {
    const C = st.clip, d = C.duration;
    const idle = st.idle && st.idle.clip !== C ? st.idle.clip : null;
    const wrap = (x, len) => ((x % len) + len) % len;
    const first = v.animStart * d;
    // "Starts after": until then the character idles, then eases into the animation
    const local = (Math.max(0, t) - v.animDelay) * v.speed;
    if (local < 0) return idle ? { a: idle, ta: wrap(Math.max(0, t) * v.speed, idle.duration) } : { a: C, ta: first };
    const tau = first + local;
    const lead = idle && v.animDelay > 0 ? Math.min(0.3, d * 0.2) : 0;
    if (local < lead) return { a: idle, ta: wrap(Math.max(0, t) * v.speed, idle.duration), b: C, tb: Math.min(tau, d), w: ease(local / lead) };
    if (v.animEnd === 'loop' || (v.animEnd === 'idle' && st.idle && st.idle.clip === C)) return { a: C, ta: wrap(tau, d) };
    if (v.animEnd === 'hold' || !idle) return { a: C, ta: Math.min(tau, d) };
    const fade = Math.min(0.4, d * 0.3), start = d - fade; // the idle starts to take over here
    if (tau <= start) return { a: C, ta: tau };
    const ti = wrap(tau - start, idle.duration);
    const w = ease(Math.min(1, (tau - start) / fade));
    return w >= 1 ? { a: idle, ta: ti } : { a: C, ta: Math.min(tau, d), b: idle, tb: ti, w };
  }

  /** Pose the skeleton for a moment of the shot (no skin smoothing: cheap enough to call many times). */
  function poseOnly(t) {
    const ch = state.character, C = st.clip;
    ch.swayTime = Math.max(0, t); // a Deadlock hero's coat and hair move with the shot's time (Character.applySway)
    // the outro is the character standing in its idle
    const I = isOutro() ? st.idle?.clip : null;
    if (I) { ch.poseFrom(I, (((Math.max(0, t) * v.speed) % I.duration) + I.duration) % I.duration); return; }
    if (!C) { ch.poseFrom(null, 0); return; }
    if (!(v.animate && C.duration > 0)) { ch.poseFrom(C, Math.min(st.poseTime, C.duration)); return; }
    const k = animAt(t);
    ch.poseFrom(k.a, k.ta, k.b ? { clip: k.b, time: k.tb, weight: k.w } : null);
    if (k.a === C) ch.time = k.ta; // keeps the Poses timeline in step while the chosen animation plays
  }

  function poseAt(t) {
    env.setTime(t); // the map's moving pieces keep time with the shot, in the preview and in the export
    const ch = state.character;
    if (!ch) return;
    poseOnly(t);
    updateSubject();
  }

  /** Size up the character once, on the first frame, so the framing does not wobble with the animation. */
  function measure() {
    const ch = state.character;
    if (!ch) { st.subject = null; return; }
    st.subject = null;
    st.clip = ch.clip || null;
    poseAt(0);
    const ground = ch.root.position.y;
    // Measured from the visible body (effect meshes and stray bits left out), see Character.landmarks.
    // Every skin is sized the way Briar was, from the top of its head, so her moves stay exactly as tuned.
    // Measured over the whole shot, keeping the middle value of each landmark: an animation that starts
    // mid-jump or ends crouched doesn't throw the framing off.
    const samples = [];
    for (let i = 0; i <= 12; i++) { poseOnly((length() * i) / 12); samples.push(ch.landmarks()); }
    poseAt(0);
    const mid = (key) => { const a = samples.map((m) => m[key]).sort((p, q) => p - q); return a[a.length >> 1]; };
    const L = { feet: mid('feet'), knee: mid('knee'), pelvis: mid('pelvis'), chest: mid('chest'), chin: mid('chin'), eyes: mid('eyes'), headTop: mid('headTop') };
    const height = Math.max(1, (L.headTop - ground) / Character.REF_HEADTOP);
    const bodyBottom = Math.max(0, (L.feet - ground) / height - 0.02);
    // The moves are written for Briar's proportions; this maps each height on her onto the same body part
    // of this skin (feet, knees, waist, chest, chin, eyes, head top), so big heads and small bodies frame right.
    const R = Character.REF, k = Character.REF_HEADTOP;
    const from = [0, R.knee * k, R.pelvis * k, R.chest * k, R.chin * k, R.eyes * k, k];
    const to = [L.feet, L.knee, L.pelvis, L.chest, L.chin, L.eyes, L.headTop].map((y) => (y - ground) / height);
    const slope = (to[to.length - 1] - to[0]) / (from[from.length - 1] - from[0]);
    const map = (x) => {
      if (x <= from[0]) return to[0] + (x - from[0]) * slope;
      if (x >= from[from.length - 1]) return to[to.length - 1] + (x - from[from.length - 1]) * slope;
      let i = 0;
      while (x > from[i + 1]) i++;
      return to[i] + (to[i + 1] - to[i]) * ((x - from[i]) / (from[i + 1] - from[i]));
    };
    // The camera does not chase the character sideways (the reference camera never moves
    // sideways at all). It is centred on where the body is on average over the whole shot.
    let x = 0, z = 0, count = 0;
    for (let t = 0; t <= length() + 1e-6; t += 1 / 15) { poseOnly(t); const p = bodyCenter(ch); x += p.x; z += p.z; count++; }
    // metre: app units per metre, for moves measured in the game's own distances (Deadlock heroes are at a fixed scale)
    st.subject = { anchor: new THREE.Vector3(x / count, ground, z / count), height, bodyBottom, map, metre: gameNow() === 'deadlock' ? DEADLOCK_SCALE : null };
    poseAt(0);
  }

  /* ---------- camera ---------- */

  function cameraAt(t) {
    if (!st.subject) return null;
    const [w, h] = size(), s = shot();
    return shotCamera(s, Math.min(Math.max(t, 0), length()) * s.duration / length(), st.subject, { side: v.side, zoom: v.zoom, lift: v.lift, reveal: v.reveal, aspect: w / h, blur: v.blur });
  }

  function applyCamera(cam) {
    if (!cam) return;
    const o = cine.orbitCam;
    o.position.copy(cam.position);
    o.quaternion.copy(cam.quaternion);
    cine.target.copy(cam.target);
    cine.view.fov = cam.fov;
    cine.view.roll = 0;
    cine.lens.radius = v.blur > 0.001 ? cam.lens * 0.2 : 0;
    cine.envBlur = v.bgBlur * 5;
    cine.vignette = v.vignette;
    st.focus = cam.focus;
  }

  function setFrame(t) {
    st.time = Math.min(Math.max(t, 0), length());
    st.liveClip = null; // the live idle starts again from this frame
    poseAt(st.time);
    applyCamera(cameraAt(st.time));
    cine.invalidate();
    onTimeline();
  }

  /* ---------- light from the scene ---------- */

  let probe = null, probeKey = '';
  /**
   * With a background on, the character is lit by that scene: the sun of the chosen mood plus
   * the colours of the map and sky around the spot where they stand.
   */
  function updateSceneLight() {
    const m = MOODS[v.mood] || MOODS['Cinematic'];
    // the sun is placed around the character, measured from the camera's side: 0 shines from the camera
    const a = (v.side + v.sun) * DEG, el = m.sun.up * DEG;
    const sunDir = new THREE.Vector3(Math.sin(a) * Math.cos(el), Math.sin(el), Math.cos(a) * Math.cos(el));
    env.setSun(sunDir);
    const ready = v.background !== 'none' && env.loaded === v.background;
    cine.lightWrap = ready ? v.blend : 0;
    cine.envGlow = m.glow || 0;
    // the film grade of the mood: where the dark and the bright end of the picture lean in colour
    const lean = (hex, amount) => {
      const n = parseInt(String(hex).slice(1), 16), r = ((n >> 16) & 255) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255, l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      return new THREE.Vector3(r - l, g - l, b - l).multiplyScalar(amount * 0.35);
    };
    const G = m.grade || { contrast: 1, sat: 1, shadow: '#000000', high: '#000000', split: 0 };
    cine.sceneGrade = { contrast: G.contrast, sat: G.sat, shadow: lean(G.shadow, G.split), high: lean(G.high, G.split) };
    if (!ready || !v.sceneLight) { cine.envLight = null; return; }
    // a Deadlock map with its own baked light lights the character as the game lights its heroes
    if (env.bakedLight && (cine.envLight = gameHeroLight())) return;
    const key = [env.loaded, v.mood, v.spotX, v.spotZ, v.turn, a.toFixed(3)].join('|');
    if (key !== probeKey || !probe) { probe = env.lightProbe((st.subject?.height || 180) * 0.6); probeKey = key; }
    const sky = probe.sky, top = Math.max(sky[0], sky[1], sky[2], 1e-3);
    cine.envLight = {
      sunDir, sunColor: new THREE.Color(m.sun.color), sun: m.sun.power, ambient: m.ambient, relight: 0.72,
      skyTint: new THREE.Color(sky[0] / top, sky[1] / top, sky[2] / top), probe: probe.sample,
    };
  }

  /**
   * The character's light on a map with the game's baked light: the probe grid's ambient cube where they stand
   * (the light from all around, as a dome) and the map's sky light (moon) as the key light with its shadow.
   * Both are in the same units as the map's own light, so the character sits in the scene as in the game.
   */
  function gameHeroLight() {
    const baked = env.bakedLight, sub = st.subject;
    if (!sub) return null;
    const at = sub.anchor.clone().add(new THREE.Vector3(0, (sub.height || 180) * 0.55, 0));
    const g = gameLightAt(baked, gamePositionOf(baked, at));
    if (!g) return null;
    const faces = g.faces, moon = baked.moon;
    // the light arriving from a direction (world space), from the ambient cube
    const probeAt = (x, y, z) => {
      const n = gameDirectionOf(baked, new THREE.Vector3(x, y, z)), c = [0, 0, 0];
      [n.x, n.y, n.z].forEach((w, i) => { const f = faces[w >= 0 ? i : i + 3]; c[0] += f.r * w * w; c[1] += f.g * w * w; c[2] += f.b * w * w; });
      return c;
    };
    const mean = faces.reduce((s, f) => s.add(f), new THREE.Color(0, 0, 0)).multiplyScalar(1 / 6);
    const top = Math.max(mean.r, mean.g, mean.b, 1e-4);
    const moonLight = moon ? { dir: worldDirectionOf(baked, moon.toLight), color: baked.uniforms.uMoonColor.value.clone(), power: g.moonVisible } : null;
    // the strongest spawned light where the character stands (a pickup's glow) is the key light and casts their
    // shadow, as it does in the game; the moon then lights them without a shadow of its own
    const heroGame = gamePositionOf(baked, at);
    let best = null;
    for (const l of baked.pointLights || []) {
      const fall = pointLightAt(l, heroGame), lum = fall * (0.2126 * l.color.r + 0.7152 * l.color.g + 0.0722 * l.color.b);
      if (!best || lum > best.lum) best = { l, fall, lum };
    }
    const moonLum = moonLight ? moonLight.power * (0.2126 * moonLight.color.r + 0.7152 * moonLight.color.g + 0.0722 * moonLight.color.b) : 0;
    let key = moonLight, fill = null;
    if (best && best.lum > 0.05 * Math.max(moonLum, 1e-3)) {
      key = { dir: worldPositionOf(baked, best.l.pos).sub(at).normalize(), color: best.l.color.clone(), power: best.fall };
      fill = moonLight;
    }
    return {
      sunDir: key ? key.dir : new THREE.Vector3(0, 1, 0),
      sunColor: key ? key.color : new THREE.Color(0, 0, 0),
      sun: key ? key.power : 0,
      fill,
      ambient: 1, relight: 1,
      skyTint: new THREE.Color(mean.r / top, mean.g / top, mean.b / top), probe: probeAt,
    };
  }

  /* ---------- background ---------- */

  async function findGame(dir) {
    try {
      const r = await fetch('/api/game' + (dir ? '?path=' + encodeURIComponent(dir) : ''));
      const j = await r.json();
      st.gameFound = !!j.found;
      st.maps = j.maps || [];
      if (j.found && dir) { v.gameDir = j.root; saveSettings(settings); }
    } catch { st.gameFound = false; st.maps = []; }
    fillBackgrounds();
    return st.gameFound;
  }

  /** Put a whole scene up: map, place, direction, mood and sun in one go. */
  /**
   * A scene that copies a game's own picture (its tone curve and exposure) sets the colour grade while it is up;
   * the grade from before comes back with the next scene that does not.
   */
  function sceneGrade(scene) {
    if (scene?.grade) {
      if (!v.gradeBefore) v.gradeBefore = { ...settings.grade };
      Object.assign(settings.grade, scene.grade);
    } else if (v.gradeBefore) {
      Object.assign(settings.grade, v.gradeBefore);
      v.gradeBefore = null;
    }
    // a real Deadlock place is filmed like the game films it: no lens blur on the background (the user's own blur
    // comes back when another scene is picked)
    const sharp = sceneGame(scene || {}) === 'deadlock' && !String(scene?.map || '').startsWith('studio/');
    if (sharp) {
      if (!v.lensBefore) v.lensBefore = { blur: v.blur, bgBlur: v.bgBlur };
      v.blur = 0; v.bgBlur = 0;
    } else if (v.lensBefore) {
      Object.assign(v, v.lensBefore);
      v.lensBefore = null;
    }
    cine.apply(settings); // the grade reaches the picture only through apply (the tone curve, exposure, bloom)
    cine.invalidate();
  }

  async function applyScene(scene) {
    // a new scene starts with the character facing the way the scene was made (the camera side the turn moved comes back)
    v.side = (((v.side + (v.face || 0)) + 540) % 360) - 180;
    Object.assign(v, { scene: scene.id, background: scene.map, mood: scene.mood, sun: scene.sun ?? 45, turn: scene.turn ?? 0, face: 0 });
    sceneGrade(scene);
    if (scene.x != null) Object.assign(v, { spotX: scene.x, spotZ: scene.z, placedOn: scene.map });
    else v.placedOn = ''; // the app finds a floor near the middle of the map
    fillBackgrounds();
    ui.refreshAll();
    await showBackground();
    if (v.scene !== scene.id) return; // another scene was picked meanwhile
    if (scene.x == null && env.loaded === scene.map) { v.turn = scene.turn ?? 0; env.place(v.spotX, v.spotZ, v.turn); }
    ui.refreshAll();
    changed();
  }

  function fillBackgrounds() {
    // scenes of maps this install does not have are left out
    const have = new Set((st.maps || []).map((m) => m.id)), game = gameNow();
    for (const sc of SCENES) if (sc.tile) sc.tile.hidden = sceneGame(sc) !== game || (game === 'league' && st.maps !== null && !have.has(sc.map));
    // the count beside "Scene" is this game's scenes only
    const count = els.sceneHead?.querySelector('small');
    if (count) count.textContent = SCENES.filter((sc) => sc.tile && !sc.tile.hidden).length;
    const sel = els.background;
    if (!sel) return;
    const options = [['none', 'None (transparent)'], ...(game === 'deadlock'
      ? [['deadlock/new_player_basics', 'Map: Tutorial (Storage street)'], ['deadlock/hero_testing', 'Map: Sandbox'], ...Object.entries(STUDIOS).map(([key, p]) => ['studio/' + key, 'Studio: ' + p.label])]
      : (st.maps || []).map((m) => [m.id, m.label]))];
    if (v.background !== 'none' && !options.some(([id]) => id === v.background)) options.push([v.background, v.background]);
    // the same dropdown as everywhere else, rebuilt when the list of maps changes
    sel.replaceChildren();
    ui.select(sel, game === 'deadlock' ? 'Backdrop' : 'Map', v, 'background', options, { onChange: () => { v.scene = ''; saveSettings(settings); showBackground(); } });
    ui.refreshAll();
    els.gameNote.hidden = st.gameFound !== false || game === 'deadlock';
  }

  async function showBackground() {
    env.setMood(v.mood);
    env.aimMoon(v.side);
    if (v.background === 'none') { cine.envOn = false; updateSceneLight(); drawMinimap(); cine.invalidate(); return; }
    const studio = /^(studio|deadlock)\//.test(v.background); // Deadlock's backgrounds do not need League installed
    if (!studio && st.maps === null) await findGame(v.gameDir);
    if (!studio && !st.gameFound) { cine.envOn = false; updateSceneLight(); drawMinimap(); cine.invalidate(); return; }
    if (env.loaded !== v.background) {
      if (st.loadingMap) return;
      st.loadingMap = true;
      const wanted = v.background;
      busy('Reading the map');
      try {
        // the pickups the scene shows (the game picks them at random): their kinds, nearest to the scene's spot first
        const sc = SCENES.find((s) => s.map === wanted && s.pickups);
        env.pickupOptions = sc ? { near: sc.pickups.near, kinds: sc.pickups.kinds } : null;
        setMapDetail(v.mapDetail);
        await env.load(wanted, (text) => busy(text));
        if (v.placedOn !== wanted) {
          const start = START_SPOTS[wanted.split('/')[0]] || { ...env.findSpot(), turn: 0 };
          Object.assign(v, { spotX: start.x, spotZ: start.z, turn: start.turn, placedOn: wanted });
          saveSettings(settings);
          ui.refreshAll();
        }
      } catch (err) {
        console.error(err);
        ui.toast('That background could not be loaded: ' + (err.message || err), 'error');
        v.background = 'none';
        fillBackgrounds();
      } finally {
        st.loadingMap = false;
        busy(null);
      }
      if (v.background !== wanted) return showBackground();
    }
    env.place(v.spotX, v.spotZ, v.turn);
    env.setSkyYaw(v.face);
    cine.envOn = st.on && v.background !== 'none';
    updateSceneLight();
    drawMinimap();
    cine.invalidate();
  }

  function drawMinimap() {
    const cv = els.minimap;
    if (!cv) return;
    const src = v.background !== 'none' && !v.background.startsWith('studio/') && env.loaded === v.background ? env.minimap(256) : null;
    // a studio has no map to pick a spot on, but keeps the light controls
    const studio = v.background.startsWith('studio/') && env.loaded === v.background;
    els.placeBox.hidden = !src && !studio;
    els.minimap.hidden = els.mapNote.hidden = !src;
    if (!src) return;
    const ctx = cv.getContext('2d'), W = cv.width, H = cv.height;
    ctx.clearRect(0, 0, W, H);
    ctx.drawImage(src, 0, 0, W, H);
    const p = env.minimapFromSpot(v.spotX, v.spotZ), x = p.u * W, y = p.v * H;
    // the direction the camera looks in, turned back into map space
    const a = v.side * DEG, c = Math.cos(-v.turn * DEG), s = Math.sin(-v.turn * DEG);
    const dx = -Math.sin(a), dz = -Math.cos(a);
    const ang = Math.atan2(-(-dx * s + dz * c), -(dx * c + dz * s));
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.arc(x, y, W * 0.2, ang - 0.42, ang + 0.42);
    ctx.closePath();
    ctx.fillStyle = 'rgba(255,255,255,0.28)';
    ctx.fill();
    ctx.beginPath();
    ctx.arc(x, y, 5, 0, 2 * Math.PI);
    ctx.fillStyle = '#fff'; ctx.fill();
    ctx.lineWidth = 2; ctx.strokeStyle = '#8f6bff'; ctx.stroke();
  }

  function placeFromMinimap(e) {
    if (!env.loaded) return;
    const r = els.minimap.getBoundingClientRect();
    const p = env.spotFromMinimap((e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height);
    if (env.groundAt(p.x, p.z) == null) { ui.toast('There is no ground at that spot.'); return; }
    v.spotX = p.x; v.spotZ = p.z; v.placedOn = env.loaded; v.scene = '';
    ui.refreshAll();
    env.place(v.spotX, v.spotZ, v.turn);
    updateSceneLight();
    saveSettings(settings);
    drawMinimap();
    cine.invalidate();
  }

  /* ---------- mode ---------- */

  function enter() {
    if (st.on) return;
    const o = cine.orbitCam, ch = state.character;
    st.saved = { pos: o.position.clone(), quat: o.quaternion.clone(), target: cine.target.clone() };
    st.poseTime = ch ? ch.time : 0;
    st.on = true; st.playing = false; st.time = 0;
    orbit.enabled = false;
    measure();
    setFrame(0);
    syncGame();
    showBackground();
    findIdle().then(() => { if (st.on) { measure(); setFrame(st.time); } });
    fetch('/api/video/check').then((r) => r.json()).then((j) => { if (!j.ffmpeg) ui.toast('ffmpeg is not installed, so videos cannot be saved yet. Install it with: winget install ffmpeg', 'error'); }).catch(() => {});
  }

  function leave() {
    if (!st.on) return;
    st.on = false; st.playing = false;
    cine.envOn = false;
    cine.envLight = null; cine.lightWrap = 0;
    const o = cine.orbitCam, ch = state.character;
    if (st.saved) { o.position.copy(st.saved.pos); o.quaternion.copy(st.saved.quat); cine.target.copy(st.saved.target); }
    if (ch) { ch.swayTime = null; ch.time = st.poseTime; ch.applyPose(); updateSubject(); } // Picture mode: exactly as posed
    orbit.enabled = true;
    orbit.update();
    cine.apply(settings); // back to the picture camera's lens
  }

  /** The user picked another pose or animation while in video mode. */
  function poseChanged() {
    if (!st.on) return;
    markMovesStale();
    st.poseTime = state.character ? state.character.time : 0;
    measure();
    setFrame(st.time);
  }

  /**
   * League and Deadlock skins have their own backgrounds (League's maps, Deadlock's studios). When the skin is from
   * the other game, the place of the one before is kept aside and this game's own comes back (a studio at first).
   * Returns true when the background changed.
   */
  const gameNow = () => (state.lib?.game === 'deadlock' ? 'deadlock' : 'league');
  function syncGame() {
    const game = gameNow(), was = v.game || 'league';
    if (game === was) return false;
    v.places = { ...(v.places || {}), [was]: placeNow() };
    v.game = game;
    const first = SCENES.find((sc) => sceneGame(sc) === game);
    const back = v.places[game];
    if (back) Object.assign(v, back);
    else Object.assign(v, { scene: first.id, background: first.map, mood: first.mood, sun: first.sun, turn: first.turn ?? 0, spotX: first.x ?? 0, spotZ: first.z ?? 0, placedOn: first.x != null ? first.map : '' });
    sceneGrade(SCENES.find((sc) => sc.id === v.scene));
    saveSettings(settings);
    fillBackgrounds();
    return true;
  }

  /** A new model was loaded while in video mode. */
  function modelChanged(restored = false) {
    if (!st.on) return;
    // a skin that came back with its own scene shows that scene (the map is read again only when it differs)
    if (syncGame() || restored) { fillBackgrounds(); showBackground(); }
    markMovesStale();
    const o = cine.orbitCam;
    st.saved = { pos: o.position.clone(), quat: o.quaternion.clone(), target: cine.target.clone() };
    poseChanged();
    setFrame(0);
    findIdle().then(() => { if (st.on) { measure(); setFrame(st.time); } });
  }

  function changed() {
    if (isOutro()) v.outroPlace = placeNow(); // whatever is set while on the outro is the outro's place
    saveSettings(settings);
    markMovesStale();
    if (!st.on) return;
    measure();
    updateSceneLight();
    setFrame(st.time);
    drawMinimap();
  }

  /* ---------- playback ---------- */

  function tick(ms) {
    if (!st.on || st.exporting) return;
    if (st.playing && state.character) {
      let t = st.time + Math.min(0.5, ms / 1000); // real time, even when a frame takes long
      if (t >= length()) { t = length(); st.playing = false; } // plays once, then rests on the last frame
      setFrame(t);
    } else {
      applyCamera(cameraAt(st.time)); // settings may have been re-applied since the last frame
      liveIdle(ms);
    }
  }

  /*
   * A hero standing still keeps idling, as in the game: while the timeline is stopped on a frame where the hero is
   * in an idle (or the shot has finished), the idle and the cloth sway keep running in the preview. The camera and
   * the timeline stay where they are; the next play or scrub puts the shot's own pose back. Only while SkinShot is
   * the active window, at 30 frames a second, so it costs nothing while the game or After Effects is in front.
   */
  function liveIdle(ms) {
    const ch = state.character;
    if (!ch || !v.animate || document.hidden || (!document.hasFocus() && !window.__liveIdleTest)) return;
    const C = st.clip, chosen = state.anim?.name || '';
    const done = st.time >= length() - 1e-3;
    const k = C && v.animate ? animAt(st.time) : null;
    // the idle the hero is in at this frame: the chosen animation when it is an idle, else the base idle once
    // the chosen one has given way to it (or the shot is over)
    const clip = k && k.a === C && /idle/i.test(chosen) ? C : (done || (k && k.a === st.idle?.clip)) ? st.idle?.clip : null;
    if (!clip || !(clip.duration > 0)) return;
    if (st.liveClip !== clip) { st.liveClip = clip; st.liveT = clip === C ? (k?.ta ?? 0) : 0; }
    st.liveT += (ms / 1000) * v.speed;
    st.liveAcc = (st.liveAcc || 0) + ms;
    if (st.liveAcc < 33) return;
    st.liveAcc = 0;
    ch.swayTime = st.time + st.liveT;
    ch.poseFrom(clip, st.liveT % clip.duration);
    st.liveAt = performance.now();
    cine.invalidate();
  }

  function togglePlay() {
    if (!state.character) return;
    if (!st.playing && st.time >= length() - 1e-3) st.time = 0;
    st.playing = !st.playing;
    onTimeline();
    cine.invalidate();
  }

  /* ---------- export ---------- */

  // Everything that changes the rendered frames, as one short code: an export stopped part way is carried on only
  // when this is the same (same skin, animation, settings, size and length), so pieces never mix two versions.
  function renderKey(frames) {
    const s = JSON.stringify({ skin: state.lib?.root || '', model: state.model?.label || '', anim: state.anim?.name || '', settings: { ...settings, view: null }, frames, mods: cine.autoEV || 0 });
    let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
    for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); h1 = Math.imul(h1 ^ c, 2654435761); h2 = Math.imul(h2 ^ c, 1597334677); }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (h2 >>> 0).toString(16) + (h1 >>> 0).toString(16);
  }

  async function exportVideo({ out = null, dir = null, format = null } = {}) {
    if (!state.character || st.exporting) return null;
    const [w, h] = size(), fps = v.fps, frames = Math.max(1, Math.round(length() * fps));
    const fmt = format || v.format, transparent = fmt === 'mov';
    const name = exportName(`${w}x${h}`) + (fmt === 'mp4' ? '.mp4' : '.mov');
    if (!out && dir) out = dir.replace(/[\\/]+$/, '') + '\\' + name; // straight into a chosen folder (Send to After Effects)
    if (!out && native?.pickSave) {
      out = await native.pickSave(name, v.format);
      if (!out) return null;
    }
    st.exporting = true; st.cancel = false; st.playing = false;
    const envWas = cine.envOn;
    if (transparent) cine.envOn = false; // the character alone, on a see-through background
    els.cancel.hidden = false;
    busy('Starting the video');
    let id = null, result = null;
    try {
      const q = new URLSearchParams({ w, h, fps, format: fmt, name, key: renderKey(frames) });
      if (out) q.set('out', out);
      const start = await fetch('/api/video/start?' + q, { method: 'POST' });
      const job = await start.json().catch(() => ({}));
      if (!start.ok) throw new Error(job.error || 'the video could not be started');
      id = job.id;
      cine.beginSequence(w, h);
      measure();
      const dt = 1 / fps, shutter = v.motionBlur ? 0.5 * dt : 0; // a 180 degree shutter, as film cameras use
      // an earlier run of this same export stopped part way (the app or the PC went down): its frames are kept
      const from = Math.min(frames, Math.max(0, job.resumeFrom | 0));
      if (from) ui.toast(`Carrying on where the last render stopped: frame ${from + 1} of ${frames}.`);
      const began = performance.now();
      for (let f = from; f < frames && !st.cancel; f++) {
        const t = f * dt;
        poseAt(t);
        applyCamera(cameraAt(t));
        const raw = cine.renderSequenceFrame({
          samples: v.quality, seed: 1 + (f % 613) * 0.731,
          perSample: shutter ? (i, count) => applyCamera(cameraAt(t + ((i + 0.5) / count - 0.5) * shutter)) : null,
        });
        const sent = await fetch('/api/video/frame?id=' + id, { method: 'POST', body: raw });
        if (!sent.ok) throw new Error((await sent.json().catch(() => ({}))).error || 'a frame could not be written');
        const left = (performance.now() - began) / (f + 1 - from) * (frames - f - 1) / 1000;
        busy(`Rendering frame ${f + 1} of ${frames}` + (f - from > 4 ? ` · about ${left < 90 ? Math.ceil(left) + ' s' : Math.ceil(left / 60) + ' min'} left` : ''));
        await new Promise((resolve) => setTimeout(resolve, 0)); // lets the Cancel button work
      }
      const end = await fetch(`/api/video/end?id=${id}${st.cancel ? '&cancel=1' : ''}`, { method: 'POST' });
      const done = await end.json().catch(() => ({}));
      id = null;
      if (!end.ok) throw new Error(done.error || 'the video could not be finished');
      if (done.cancelled) ui.toast('Export cancelled.');
      else { result = done.path; state.lastExport = done.path; ui.toast('Saved ' + done.path); }
    } catch (err) {
      console.error(err);
      ui.toast('Video export failed: ' + (err.message || err), 'error');
      if (id) fetch(`/api/video/end?id=${id}&cancel=1`, { method: 'POST' }).catch(() => {});
    } finally {
      if (cine.exporting) cine.endSequence();
      cine.envOn = envWas;
      st.exporting = false;
      els.cancel.hidden = true;
      busy(null);
      setFrame(st.time);
    }
    return result;
  }

  /* ---------- camera move previews ---------- */

  const MOVE_W = 192, MOVE_H = 120, MOVE_FRAMES = 8;
  const moves = new Map();
  let movesStale = true;
  const markMovesStale = () => { movesStale = true; };

  /** Renders every camera move with the character: a few frames from start to end, without the map. */
  function renderMovePreviews() {
    if (!movesStale || !st.on || !st.subject || !state.character || st.exporting || st.playing) return;
    movesStale = false;
    const keep = st.time;
    for (const [name, m] of moves) {
      const s = SHOTS[name];
      m.frames = [];
      for (let i = 0; i < MOVE_FRAMES; i++) {
        const t = (s.duration * i) / (MOVE_FRAMES - 1);
        poseAt(Math.min(t, length()));
        const cam = shotCamera(s, t, st.subject, { side: v.side, zoom: v.zoom, lift: v.lift, reveal: v.reveal, aspect: MOVE_W / MOVE_H, blur: v.blur });
        const img = cine.renderThumb({ width: MOVE_W, height: MOVE_H, samples: 2, view: { position: cam.position, target: cam.target, fov: cam.fov, center: cine.subject.center } });
        if (img) m.frames.push(img);
      }
      if (m.frames.length) m.ctx.putImageData(m.frames[m.frames.length - 1], 0, 0);
    }
    cine.apply(settings);
    setFrame(keep);
  }

  /* ---------- panel ---------- */

  /**
   * The video controls, split like every other tool: what you pick on the left, its settings on the right.
   *   motion      right side of the Pose tool: whether and how the animation plays
   *   sceneLeft   scene presets        sceneRight  time of day and the build-your-own controls
   *   shotLeft    camera moves         shotRight   length, blur and fine-tuning
   */
  function buildPanel({ motion, sceneLeft, sceneRight, shotLeft, shotRight }) {
    /* ----- motion ----- */
    let g = ui.group(motion, 'In the video');
    ui.toggle(g, 'Play the animation', v, 'animate', { onChange: () => { changed(); ui.refreshAll(); } }).title = 'Off keeps the character frozen in the pose you picked for the whole video';
    const timing = ui.group(motion, 'Timing');
    ui.slider(timing, 'Wait first', v, 'animDelay', { min: 0, max: 6, step: 0.05, unit: ' s', onChange: () => changed(), title: 'The character idles for this long, then begins the animation' });
    ui.slider(timing, 'Speed', v, 'speed', { min: 0.1, max: 3, step: 0.05, unit: '×', onChange: () => changed(), title: 'How fast the animation plays. 1 is as in the game' });
    ui.select(timing, 'Afterwards', v, 'animEnd', [['idle', 'Carry on in idle'], ['hold', 'Hold the last pose'], ['loop', 'Repeat']], { onChange: () => changed() });
    ui.slider(timing, 'Start at', v, 'animStart', { min: 0, max: 1, step: 0.01, ...ui.pct, onChange: () => changed(), title: 'Starts the animation part-way through' });
    ui.showWhen(timing.section, () => v.animate && !isOutro());

    /* ----- scene: presets on the left ----- */
    els.sceneHead = ui.header(sceneLeft, 'Map', { count: SCENES.length });
    els.scenes = ui.el('div', { class: 'tiles scenes' });
    for (const sc of SCENES) {
      sc.tile = ui.el('button', { class: 'tile', type: 'button', title: sc.name + ' · ' + sc.mood }, [
        ui.el('span', { class: 'img' }, [ui.el('img', { src: 'scenes/' + sc.id + '.png', alt: '', loading: 'lazy' })]),
        ui.el('span', { class: 'n' }, [ui.el('span', { text: sc.name })]),
      ]);
      sc.tile.addEventListener('click', () => applyScene(sc));
      els.scenes.append(sc.tile);
    }
    ui.onRefresh(() => { for (const sc of SCENES) sc.tile.classList.toggle('on', v.scene === sc.id && v.background === sc.map); });
    sceneLeft.append(ui.el('div', { class: 'grid' }, [els.scenes]));
    els.gameNote = ui.el('div', { class: 'note empty-note', hidden: true }, [
      'League of Legends was not found on this PC, so its maps cannot be shown. ',
      ui.el('a', { text: 'Choose the game folder', onclick: async () => {
        const dir = native?.pickFolder ? await native.pickFolder() : prompt('Folder where League of Legends is installed');
        if (dir && !(await findGame(dir))) ui.toast('That folder does not contain League of Legends.', 'error');
      } }),
    ]);
    sceneLeft.append(els.gameNote);

    /* ----- scene: settings on the right ----- */
    ui.header(sceneRight, 'Map');
    const moodBox = ui.group(sceneRight, 'Time of day');
    ui.chips(moodBox, Object.keys(MOODS), { onPick: (name) => { v.mood = name; v.scene = ''; env.setMood(name); env.aimMoon(v.side); ui.refreshAll(); changed(); }, isActive: (name) => v.mood === name });
    ui.showWhen(moodBox.section, () => v.background !== 'none');

    const m = ui.more(sceneRight, 'Build your own scene');
    els.background = ui.el('div', { class: 'mapsel', title: 'Which map. None gives a transparent background' });
    m.append(els.background);
    els.placeBox = ui.el('div', { class: 'place', hidden: true });
    els.minimap = ui.el('canvas', { class: 'minimap', width: 512, height: 512, title: 'Click where the character should stand' });
    els.minimap.addEventListener('click', placeFromMinimap);
    els.mapNote = ui.el('div', { class: 'note', text: 'Click the map where the character should stand.' });
    els.placeBox.append(els.minimap, els.mapNote);
    ui.slider(els.placeBox, 'Turn the view', v, 'turn', { min: -180, max: 180, step: 1, unit: '°', onChange: () => { v.scene = ''; env.place(v.spotX, v.spotZ, v.turn); changed(); }, title: 'Turns the map around the character to choose what is behind them' });
    ui.slider(els.placeBox, 'Sun', v, 'sun', { min: -180, max: 180, step: 1, unit: '°', onChange: () => changed(), title: 'Where the sun stands. 0 shines from the camera, 180 from behind the character' });
    ui.toggle(els.placeBox, 'Light the character from the scene', v, 'sceneLight', { onChange: () => { changed(); ui.refreshAll(); } }).title = 'Off uses the lights under Light instead';
    ui.slider(els.placeBox, 'Edge blending', v, 'blend', { min: 0, max: 1.5, step: 0.01, ...ui.pct, onChange: () => changed(), title: 'Lets the light of the surroundings spill a little over the outline' });
    m.append(els.placeBox);
    // how much memory the map may take: Light keeps the PC free for recording and After Effects
    ui.select(sceneRight, 'Map detail', v, 'mapDetail', [['light', 'Light'], ['balanced', 'Balanced'], ['full', 'Full']], {
      onChange: () => {
        setMapDetail(v.mapDetail); saveSettings(settings);
        // the map is read again with the new texture sizes
        if (env.loaded && env.loaded.startsWith('deadlock/') && !st.loadingMap) { env.unload(); showBackground(); }
      },
    }).title = 'Light: least memory, for when the game or After Effects runs too. Balanced: sharp colours, lighter detail maps. Full: every texture at its own size (uses the most memory)';
    fillBackgrounds();

    /* ----- camera move: presets on the left ----- */
    ui.header(shotLeft, 'Camera path', { count: Object.keys(SHOTS).length });
    // each tile shows where the move ends; hovering plays the move as a little flipbook
    for (const name of Object.keys(SHOTS)) {
      const canvas = ui.el('canvas', { width: MOVE_W, height: MOVE_H });
      moves.set(name, { canvas, ctx: canvas.getContext('2d'), frames: [], timer: 0 });
    }
    const shotTiles = ui.tiles(shotLeft, Object.keys(SHOTS).map((name) => ({ name, desc: MOVE_INFO[name] || '', media: moves.get(name).canvas })), {
      onPick: (name) => chooseShot(name),
      isActive: (name) => v.shot === name,
      shape: 'wide',
    });
    for (const [name, tile] of shotTiles.tiles) {
      const m = moves.get(name);
      tile.addEventListener('pointerenter', () => {
        if (m.frames.length < 2) return;
        let i = 0;
        clearInterval(m.timer);
        m.timer = setInterval(() => { m.ctx.putImageData(m.frames[i], 0, 0); i = (i + 1) % m.frames.length; }, 110);
      });
      tile.addEventListener('pointerleave', () => { clearInterval(m.timer); if (m.frames.length) m.ctx.putImageData(m.frames[m.frames.length - 1], 0, 0); });
    }

    /* ----- camera move: settings on the right ----- */
    const moveHead = ui.header(shotRight, 'Camera path');
    ui.onRefresh(() => moveHead.setTitle(v.shot || 'Camera move'));
    g = ui.group(shotRight, 'Timing and focus');
    ui.slider(g, 'Length', v, 'length', { min: 2, max: 15, step: 0.05, unit: ' s', onChange: () => changed(), title: 'How long the whole move takes' });
    ui.slider(g, 'Background blur', v, 'blur', { min: 0, max: 2.5, step: 0.01, unit: '×', onChange: () => changed(), title: 'How far out of focus everything behind the character is. The character always stays sharp' });
    const fine = ui.group(shotRight, 'Fine-tune');
    // Turning the character in place = the camera and the map both going the other way around them by the same
    // angle (everything else here is measured from the character). Camera, map and sun stay put on screen.
    const wrap = (a) => ((a + 540) % 360) - 180;
    let faceWas = v.face || 0;
    ui.onRefresh(() => { faceWas = v.face || 0; });
    ui.slider(fine, 'Turn character', v, 'face', {
      min: -180, max: 180, step: 1, unit: '°',
      onChange: () => {
        const d = v.face - faceWas;
        faceWas = v.face;
        v.side = wrap(v.side - d);
        v.turn = wrap(v.turn - d);
        v.scene = '';
        env.place(v.spotX, v.spotZ, v.turn); env.setSkyYaw(v.face); env.aimMoon(v.side);
        ui.refreshAll(); changed();
      },
      title: 'Spins the character where they stand. The camera and the scene stay as they are',
    });
    ui.slider(fine, 'Camera side', v, 'side', { min: -180, max: 180, step: 1, unit: '°', onChange: () => { env.aimMoon(v.side); changed(); }, title: 'Where the camera stands around the character. 0 is straight in front' });
    ui.slider(fine, 'Distance', v, 'zoom', { min: 0.6, max: 2, step: 0.01, unit: '×', onChange: () => changed(), title: 'Closer or further away than the move was designed' });
    ui.slider(fine, 'Height', v, 'lift', { min: -0.4, max: 0.4, step: 0.01, ...ui.pct, onChange: () => changed(), title: 'Moves the whole move up or down the character' });
    ui.showWhen(ui.slider(fine, 'Pull back at end', v, 'reveal', { min: 0, max: 1, step: 0.01, ...ui.pct, onChange: () => changed(), title: 'Backs away further at the end to finish on the whole body' }), () => v.shot === 'Hero rise');
    ui.slider(fine, 'Dark corners', v, 'vignette', { min: 0, max: 1, step: 0.01, ...ui.pct, onChange: () => changed(), title: 'Darkens the corners of the picture. Shows when a scene is on' });
    ui.toggle(fine, 'Motion blur', v, 'motionBlur', { onChange: () => changed() }).title = 'Fast camera moves smear a little, as on film. Shows in the exported video';
  }

  /** Size, smoothness, quality and file type, under the right panel. */
  function buildExportBar(bar) {
    ui.select(bar, null, v, 'size', [
      ['1920x1080', '1920 × 1080', 'HD'], ['2560x1440', '2560 × 1440', '2K'], ['3840x2160', '3840 × 2160', '4K'], ['1280x720', '1280 × 720'], '-',
      ['1080x1920', '1080 × 1920', 'Story'], ['1080x1080', '1080 × 1080', 'Square'],
    ], { onChange: () => { onLayout(); changed(); }, up: true, inline: 'Size' });
    ui.select(bar, null, v, 'fps', [[60, '60 fps', 'Smooth'], [30, '30 fps'], [24, '24 fps', 'Film']], { onChange: () => changed(), up: true, inline: 'Frame rate' });
    ui.select(bar, null, v, 'quality', [[8, 'Draft', 'Fast'], [24, 'High'], [64, 'Best', 'Slow']], { onChange: () => changed(), up: true, inline: 'Quality' });
    ui.select(bar, null, v, 'format', [['mp4', 'MP4', 'With scene'], ['mov', 'MOV', 'Transparent']], { onChange: () => { changed(); ui.refreshAll(); }, up: true, inline: 'Format' });
    els.cancel = document.getElementById('busy-cancel');
    els.cancel.addEventListener('click', () => { st.cancel = true; els.cancel.hidden = true; busy('Stopping'); });
  }

  return {
    env, state: st,
    get on() { return st.on; },
    get exporting() { return st.exporting; },
    get playing() { return st.on && st.playing; },
    // the picture changes every few frames: playback, or the standing idle running in the preview
    get moving() { return st.on && (st.playing || performance.now() - (st.liveAt || 0) < 120); },
    get focus() { return st.focus; },
    get time() { return st.time; },
    get length() { return length(); },
    env, animAt, applyScene, size, enter, leave, tick, togglePlay, setFrame, poseChanged, modelChanged, exportVideo, renderIntro, renderOutro, chooseShot, buildPanel, buildExportBar, showBackground,
    renderMovePreviews,
    scrub: (p) => { st.playing = false; setFrame(p * length()); },
    step: (dir) => { st.playing = false; setFrame(st.time + dir / v.fps); },
  };
}
