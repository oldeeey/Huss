// The powerup pickups a Deadlock map spawns while the game runs (citadel_item_powerup_spawner), and the map's
// own particle effects (info_particle_system: street steam).
//
// A pickup is the spawner's base model (models/npc/sewer_beast/sewer.vmdl at scale 1.5, scripts/misc.vdata) under
// the particle system particles/environment/powerup_spawner_ambient.vpcf, played here from the game's own
// definition (particles.js): the crystal (a model particle), its icon, the light beam, the ring on the base, the
// sparkles, the spill on the ground and the light it throws. The game drives it with control points:
//   0: the spawner, 1: (scale 2, icon sequence, 0), 60: the pickup's colour (0-255).
// The scale follows from the definition itself: it gives the crystal radius 0.5, the icon 20 units and the beam 60,
// and makes the icon bob exactly as far as the crystal (10 units). Colours: m_Color in scripts/misc.vdata.
import * as THREE from 'three';
import { Effect, loadEffectDef, effectAssets, GAME_TO_FILE } from './particles.js';
import { PANORAMA_GLSL, gameLightAt } from './bakedlight.js';

const UNIT = 0.0254; // metres per game unit
export const PICKUP_KINDS = {
  gun: { label: 'Gun', color: [218, 148, 65], icon: 9 },
  movement: { label: 'Movement', color: [50, 50, 255], icon: 8 },
  casting: { label: 'Spirit', color: [185, 103, 253], icon: 7 },
  survival: { label: 'Vitality', color: [122, 184, 29], icon: 6 },
};
const PICKUP_EFFECT = 'particles/environment/powerup_spawner_ambient.vpcf';
/**
 * How bright a pickup's light is drawn, per unit of the particle light's colour: matched to the footage (the wall
 * beside the Gun pickup), like the moon's scale. Source 2 Viewer leaves the game's own scale open.
 */
const PICKUP_LIGHT_SCALE = 5;
/** control point 1's x, the size of the whole pickup effect (see above) */
const PICKUP_SCALE = 2;

const url = (rel) => '/api/dl/c/' + rel.split('/').map(encodeURIComponent).join('/');
const fileFromGame = (x, y, z) => new THREE.Vector3(y, z, x).multiplyScalar(UNIT);
const srgb = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);

/** The pickup's name, as the game writes it above the pickup. */
function nameSprite(text) {
  const c = document.createElement('canvas'), g = c.getContext('2d');
  const h = 64; g.font = `600 ${h * 0.62}px "Segoe UI", Arial, sans-serif`;
  c.width = Math.ceil(g.measureText(text).width + 24); c.height = h;
  g.font = `600 ${h * 0.62}px "Segoe UI", Arial, sans-serif`;
  g.textAlign = 'center'; g.textBaseline = 'middle';
  g.lineWidth = 6; g.strokeStyle = 'rgba(0,0,0,0.75)'; g.strokeText(text, c.width / 2, h / 2);
  g.fillStyle = '#ffffff'; g.fillText(text, c.width / 2, h / 2);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace;
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: t, transparent: true, depthWrite: false }));
  const tall = 14 * UNIT; // about 14 game units tall
  s.scale.set(tall * (c.width / c.height), tall, 1);
  s.userData.ownLight = true;
  return s;
}

/**
 * The crystal's material: materials/particle/model/rejuv_pyramid_crystal.vmat, glass (F_GLASS) of colour
 * (0.635, 0.878, 0.62) tinted by the particle's colour, lit by the light around it and its own pickup light, with the
 * map's reflections on it.
 */
// the crystal's brightness and the beam's width, matched to the game clip (Storage street)
const CRYSTAL_GAIN = 1.5;
const BEAM_WIDTH = 1.7;
// the crystal's height (a share of the model's) and how far it is moved, in the model's own units (game units
// before the particle's radius scale). The model's middle sits 17.3 units above its pivot (14.2 at this height);
// the icon is drawn 5 game units above the crystal's particle (75 against 70), 10 model units at radius 0.5:
// -14.2 + 10 puts the icon in the middle of the crystal, as in the game
const CRYSTAL_HEIGHT = 0.82;
const CRYSTAL_LIFT = -4;
// the icon's glow: the game's overbright (8) blooms more here than in the clip
const ICON_GLOW = 0.4;
function crystalMaterial(baked) {
  const u = baked.uniforms;
  return new THREE.ShaderMaterial({
    uniforms: {
      uTint: { value: new THREE.Vector3(1, 1, 1) }, uAlpha: { value: 1 }, uGain: { value: CRYSTAL_GAIN },
      uAmbient: { value: new THREE.Color(0.1, 0.1, 0.1) }, uKey: { value: new THREE.Color(0, 0, 0) }, uKeyPos: { value: new THREE.Vector3() },
      uFileFromWorld: u.uLmFileFromWorld, uFileFromWorld4: u.uLmFileFromWorld4,
      uHasEnv: u.uHasEnv, uEnvMap: u.uEnvMap, uEnvToLocal: u.uEnvToLocal, uEnvToWorld: u.uEnvToWorld,
      uEnvBoxMin: u.uEnvBoxMin, uEnvBoxMax: u.uEnvBoxMax, uEnvLastMip: u.uEnvLastMip,
    },
    vertexShader: /* glsl */ `
      varying vec3 vN; varying vec3 vW;
      void main() {
        vec4 w = modelMatrix * vec4(position, 1.0);
        vW = w.xyz; vN = normalize(mat3(modelMatrix) * normal);
        gl_Position = projectionMatrix * viewMatrix * w;
      }`,
    // glass is drawn with the see-through things: it does not hide the beam inside it
    transparent: true, depthWrite: false,
    blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
    fragmentShader: /* glsl */ `
      uniform vec3 uTint; uniform float uAlpha; uniform float uGain; uniform vec3 uAmbient; uniform vec3 uKey; uniform vec3 uKeyPos;
      uniform mat3 uFileFromWorld; uniform mat4 uFileFromWorld4;
      uniform float uHasEnv; uniform sampler2D uEnvMap; uniform mat4 uEnvToLocal; uniform mat3 uEnvToWorld;
      uniform vec3 uEnvBoxMin; uniform vec3 uEnvBoxMax; uniform float uEnvLastMip;
      varying vec3 vN; varying vec3 vW;
      ${PANORAMA_GLSL}
      vec3 g(vec3 f) { return vec3(f.z, f.x, f.y); }
      void main() {
        // the crystal is cut in flat facets: the facet's own normal, from the surface itself
        vec3 fn = normalize(cross(dFdx(vW), dFdy(vW)));
        if (dot(fn, vN) < 0.0) fn = -fn;
        vec3 n = normalize(g(uFileFromWorld * fn));
        vec3 v = normalize(g(uFileFromWorld * (cameraPosition - vW)));
        vec3 p = g((uFileFromWorld4 * vec4(vW, 1.0)).xyz) / ${UNIT};
        float NoV = clamp(dot(n, v), 0.0, 1.0);
        vec3 R = reflect(-v, n);
        vec3 env = vec3(0.0);
        if (uHasEnv > 0.5) {
          vec3 lp = (uEnvToLocal * vec4(p, 1.0)).xyz, lr = mat3(uEnvToLocal) * R;
          vec3 a = (uEnvBoxMin - lp) / lr, b = (uEnvBoxMax - lp) / lr, far = max(a, b);
          vec3 hit = lp + lr * abs(min(min(far.x, far.y), far.z));
          env = textureLod(uEnvMap, panoramaUv(uEnvToWorld * normalize(hit)), 0.15 * uEnvLastMip).rgb;
        }
        // In the game the crystal reads as a slate-blue cut stone: every facet a flat tone of its own (lit by the street
        // and its own pickup light), a pale rim where it turns away, and the street mirrored in its faces.
        float edge = 1.0 - NoV;
        vec3 toKey = uKeyPos - p; float dk = length(toKey);
        vec3 l = toKey / max(dk, 1e-3);
        vec3 h = normalize(l + v);
        vec3 spec = uKey * pow(max(dot(n, h), 0.0), 60.0) * 0.5;
        float wrap = pow(dot(n, l) * 0.5 + 0.5, 2.0);
        // facets facing up catch the sky, facets facing down the street (half lambert on the world's up)
        float up = n.z * 0.5 + 0.5;
        // a flat tone per facet, strongly apart: the top faces pale, the sides mid, the underside dark
        float facet = 0.2 + 2.2 * pow(up, 2.5);
        vec3 stone = vec3(0.16, 0.20, 0.32);
        vec3 body = stone * uAmbient * facet * uGain + vec3(0.55, 0.6, 0.7) * uKey * 0.12 * wrap;
        float refl = 0.12 + 0.88 * pow(edge, 3.0);
        // a thin pale rim where the stone turns away
        vec3 rim = vec3(0.7, 0.78, 1.0) * smoothstep(0.7, 0.95, edge) * uAmbient * 1.2 * uGain;
        float cover = mix(0.94, 1.0, pow(edge, 2.0)) * uAlpha;
        gl_FragColor = vec4((body + env * refl * uGain + rim) * cover + spec * uAlpha, cover);
      }`,
  });
}

/**
 * Builds the pickups of a map near a spot.
 *   things: the map's entities (prepareMap), assets: prepareAssets, kinds: the kind of each spawner by distance
 *   from the spot (nearest first), as the scene saw them (they are random in the game). baked: the map's light.
 * Returns { group, lights, update(time), dispose() } where lights are { pos (game units), color, range } for the
 * map's shader and the hero.
 */
export async function buildPickups({ things, assets, near, kinds = ['gun', 'movement'], radius = 1600, baked = null, effectsRadius = 2500 }) {
  const spawners = (things || []).filter((t) => t.cls === 'citadel_item_powerup_spawner')
    .map((t) => ({ ...t, d: Math.hypot(t.origin[0] - near[0], t.origin[1] - near[1]) }))
    .filter((t) => t.d <= radius).sort((a, b) => a.d - b.d);
  const group = new THREE.Group();
  group.name = 'pickups';
  const none = { group, lights: [], update() {}, dispose() {} };
  if (!assets?.effects) return none;

  // the effects are simulated in game units and drawn under the map's root (the file's axes)
  const fxGroup = new THREE.Group();
  fxGroup.matrixAutoUpdate = false;
  fxGroup.matrix.copy(GAME_TO_FILE);
  group.add(fxGroup);

  const crystals = [];
  const fx = effectAssets(assets.effects, {
    material(instance, ref, override) {
      if (!/rejuv_pyramid_crystal/i.test(override || '') || !baked) return;
      const m = crystalMaterial(baked);
      // shape and height matched to the game clip, measured against the base: the game's crystal is as wide as ours,
      // 0.82 of its height, and floats clear of the base (its middle 40 px higher at that framing). Applied inside
      // the model, so the effect's own bob and spin still move it.
      const inner = instance.children[0];
      if (inner) {
        inner.matrix.premultiply(new THREE.Matrix4().makeScale(1, 1, CRYSTAL_HEIGHT));
        inner.matrix.premultiply(new THREE.Matrix4().makeTranslation(0, 0, CRYSTAL_LIFT));
      }
      instance.traverse((o) => { if (o.isMesh) { o.material = m; o.userData.ownLight = true; o.renderOrder = 5; } });
      instance.userData.tint = (col, alpha) => { m.uniforms.uTint.value.set(srgb(col[0]), srgb(col[1]), srgb(col[2])); m.uniforms.uAlpha.value = Math.min(Math.max(alpha, 0), 1); };
      crystals.push({ instance, m });
    },
  });
  const lightAt = (pos) => {
    const g = baked ? gameLightAt(baked, new THREE.Vector3(...pos)) : null;
    if (!g) return new THREE.Color(0.3, 0.3, 0.3);
    return g.faces.reduce((s, f) => s.add(f), new THREE.Color(0, 0, 0)).multiplyScalar(1 / 6);
  };

  const effects = [];
  const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
  const { clone: cloneRigged } = await import('three/addons/utils/SkeletonUtils.js'); // the base is a rigged model
  const def = spawners.length ? await loadEffectDef(assets.effects, PICKUP_EFFECT) : null;
  const base = spawners.length && assets.base ? await new GLTFLoader().loadAsync(url(assets.base)).catch(() => null) : null;

  spawners.forEach((sp, i) => {
    const kind = PICKUP_KINDS[kinds[i]] ? kinds[i] : 'gun', K = PICKUP_KINDS[kind];
    const [gx, gy, gz] = sp.origin;
    if (base) {
      const at = new THREE.Group();
      at.position.copy(fileFromGame(gx, gy, gz));
      at.rotation.y = ((sp.angles?.[1] || 0) * Math.PI) / 180;
      const b = cloneRigged(base.scene);
      b.scale.setScalar(1.5);
      at.add(b);
      group.add(at);
    }
    if (def) {
      const e = new Effect(def, {
        cps: { 0: { pos: sp.origin, angles: sp.angles }, 1: { pos: [PICKUP_SCALE, K.icon, 0] }, 60: { pos: K.color } },
        // 22 s in: the crystal and icon bob on a 4 s loop, and the clip catches them at the top of it (20 s is the bottom)
        seed: 101 + i * 31, assets: fx, prewarm: 22, light: lightAt([gx, gy, gz + 70]), trailWidth: BEAM_WIDTH,
      });
      for (const { r } of e.renderers) {
        if (/generic_powerup_icons/i.test(r?.layers?.[0]?.def?.m_hTexture || '')) r.uniforms.uOverbright.value *= ICON_GLOW;
      }
      fxGroup.add(e.object3d);
      effects.push({ e, kind, ambient: lightAt([gx, gy, gz + 70]) });
    }
    const label = nameSprite(K.label);
    label.position.copy(fileFromGame(gx, gy, gz + 140)); // just above the crystal, as the game writes it
    group.add(label);
  });

  // the map's own effects near the spot (info_particle_system): street steam and the like
  const mapFx = (things || []).filter((t) => t.cls === 'info_particle_system' && t.effect && Math.hypot(t.origin[0] - near[0], t.origin[1] - near[1]) <= effectsRadius);
  for (const [i, t] of mapFx.entries()) {
    const d = await loadEffectDef(assets.effects, t.effect).catch(() => null);
    if (!d) continue;
    const e = new Effect(d, { cps: { 0: { pos: t.origin, angles: t.angles } }, seed: 7 + i * 13, assets: fx, prewarm: 30, light: lightAt([t.origin[0], t.origin[1], t.origin[2] + 60]) });
    // an effect using parts this player does not have would be drawn wrong: it is left out instead
    if (e.unsupported.size) { console.info('effect', t.effect, 'left out, it uses', [...e.unsupported].join(', ')); e.dispose(); continue; }
    fxGroup.add(e.object3d);
    effects.push({ e, kind: null });
  }
  await Promise.all(effects.map(({ e }) => e.ready));

  const lights = [];
  function update(time) {
    lights.length = 0;
    for (const { e, kind, ambient } of effects) {
      e.setTime(time);
      for (const l of e.lights) {
        // the light's colour: the particle's (gamma space) times its alpha and intensity
        const c = new THREE.Color(srgb(Math.min(l.color[0], 1)), srgb(Math.min(l.color[1], 1)), srgb(Math.min(l.color[2], 1))).multiplyScalar(l.alpha * l.intensity * PICKUP_LIGHT_SCALE);
        lights.push({ pos: new THREE.Vector3(...l.pos), color: c, range: l.radius, kind });
      }
      if (ambient) {
        // the crystal is lit by the light around it and by its own pickup light
        const key = e.lights[0];
        e.object3d.traverse((o) => {
          if (o.material?.uniforms?.uKey && key) {
            o.material.uniforms.uAmbient.value.copy(ambient);
            o.material.uniforms.uKey.value.copy(lights[lights.length - 1].color);
            o.material.uniforms.uKeyPos.value.set(...key.pos);
          }
        });
      }
    }
  }
  update(0);
  return {
    group, lights, update, effects: effects.map((x) => x.e),
    dispose() {
      for (const { e } of effects) e.dispose();
      fx.dispose(); // the sprites' textures and the effect models (these stayed on the GPU after every map)
      group.traverse((o) => { o.geometry?.dispose?.(); for (const m of [].concat(o.material || [])) { m.map?.dispose?.(); m.dispose?.(); } });
    },
  };
}
