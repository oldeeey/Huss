// Backgrounds for the video studio: League's own maps, read from the installed game, with a
// simple sky. The map is drawn as it is painted (no extra lighting); a "mood" tints it.
import * as THREE from 'three';
/** How bright the map's live lamps are drawn, per unit of their colour times 2^brightness (matched to the footage). */
const LIVE_LIGHT_SCALE = 12;
import { parseMapGeo } from './formats/mapgeo.js';
import { parseBIN, fnv1a } from './formats/bin.js';
import { decodeTexture } from './formats/tex.js';
import { DEADLOCK_SCALE } from './formats/glbhero.js';
import { loadBakedLight, applyBakedLight, updateBakedLightFrame, setPointLights, loadReflections, loadSky } from './bakedlight.js';
import { buildPickups } from './pickups.js';
import { lightenMap, texturesOf, freeOnUpload } from './texmem.js';
import { clearSurfaceTextures, clearSurfaceFillers } from './gamesurfaces.js';

const DEG = Math.PI / 180;
const FIELD = { samplerValues: fnv1a('samplerValues'), textureName: fnv1a('textureName'), texturePath: fnv1a('texturePath') };

/**
 * Moods: the time of day and the weather. Each keeps the map's own colours and sets how it is
 * graded, what the sky looks like, and the light that falls on the character.
 *   sun: { color, power, up (degrees above the horizon), glow (brightening of the sky around it),
 *          disc (brightness of the sun itself; 0 hides it), haze (how much the air lights up toward it) }
 *   ambient: how strong the soft light from sky and ground is
 *   clouds: how much of the sky they cover; cloudShade: 0 bright fair-weather clouds, 1 dark storm clouds
 *   grade: the film grade laid over the whole picture, character included:
 *          contrast, sat, shadow / high (colours the dark and bright ends lean toward), split (how much)
 *   glow: how much bright sky blooms over what is in front of it
 *   moon: { color, size (radius, degrees), up, side (degrees from straight behind the character), glow }
 */
export const MOODS = {
  'Cinematic': { tint: '#fff4e8', bright: 1.06, sat: 0.94, skyTop: '#27528f', skyLow: '#cddbe8', fog: 0.00006, fogColor: '#cdd8e2', clouds: 0.4, cloudColor: '#fffaf2', cloudShade: 0.15,
    sun: { color: '#ffe2c0', power: 1.3, up: 34, glow: 0.6, disc: 5, haze: 0.5 }, ambient: 0.45, glow: 0.3,
    grade: { contrast: 1.07, sat: 0.97, shadow: '#1e6f8c', high: '#ffb878', split: 0.3 }, moon: null },
  'Golden hour': { tint: '#ffcb98', bright: 0.9, sat: 0.98, skyTop: '#35589a', skyLow: '#ffb47a', fog: 0.00013, fogColor: '#f2a877', clouds: 0.45, cloudColor: '#ffc592', cloudShade: 0.25,
    sun: { color: '#ff9a50', power: 1.4, up: 9, glow: 1.3, disc: 7, haze: 1.2 }, ambient: 0.38, glow: 0.7,
    grade: { contrast: 1.09, sat: 1.02, shadow: '#3a4fa0', high: '#ffa650', split: 0.38 }, moon: null },
  'Blue hour': { tint: '#8c9fe0', bright: 0.6, sat: 0.82, skyTop: '#0a1a40', skyLow: '#c9708a', fog: 0.00011, fogColor: '#7a7aa6', clouds: 0.42, cloudColor: '#d08a9c', cloudShade: 0.45,
    sun: { color: '#ff9478', power: 0.6, up: 3, glow: 1.0, disc: 0, haze: 0.8 }, ambient: 0.44, glow: 0.5,
    grade: { contrast: 1.06, sat: 0.95, shadow: '#1d3fa8', high: '#ff9aa6', split: 0.42 }, moon: null },
  'Misty dawn': { tint: '#e9eff3', bright: 0.88, sat: 0.62, skyTop: '#8da2b8', skyLow: '#e0e7eb', fog: 0.0005, fogColor: '#d7dfe5', clouds: 0.8, cloudColor: '#e8ecef', cloudShade: 0.1,
    sun: { color: '#fff0d6', power: 0.75, up: 16, glow: 1.0, disc: 3, haze: 1.4 }, ambient: 0.66, glow: 0.8,
    grade: { contrast: 0.97, sat: 0.86, shadow: '#4a6c7e', high: '#fff2d6', split: 0.25 }, moon: null },
  'Stormy': { tint: '#b6c2d0', bright: 0.6, sat: 0.6, skyTop: '#161d27', skyLow: '#6d7884', fog: 0.00018, fogColor: '#5b6570', clouds: 1.0, cloudColor: '#8d96a1', cloudShade: 0.95,
    sun: { color: '#dfe8f5', power: 0.5, up: 48, glow: 0.15, disc: 0, haze: 0.1 }, ambient: 0.56, glow: 0.2,
    grade: { contrast: 1.15, sat: 0.82, shadow: '#10334c', high: '#cfe0f0', split: 0.36 }, moon: null },
  'Moonlit': { tint: '#8fa6dc', bright: 0.6, sat: 0.6, skyTop: '#05070f', skyLow: '#17233f', fog: 0.00008, fogColor: '#17233f', clouds: 0.3, cloudColor: '#26355a', cloudShade: 0.3,
    sun: { color: '#a9c3ff', power: 0.5, up: 42, glow: 0, disc: 0, haze: 0 }, ambient: 0.26, glow: 0.5,
    grade: { contrast: 1.1, sat: 0.9, shadow: '#0a2a70', high: '#bcd0ff', split: 0.4 }, moon: { color: '#dfe8ff', size: 3.2, up: 16, side: -9, glow: 0.45 } },
  'Overcast': { tint: '#cdd6e0', bright: 0.74, sat: 0.7, skyTop: '#7f8996', skyLow: '#b9c0c8', fog: 0.00014, fogColor: '#b9c0c8', clouds: 1.0, cloudColor: '#c6ccd4', cloudShade: 0.35,
    sun: { color: '#e6ecf5', power: 0.3, up: 60, glow: 0, disc: 0, haze: 0 }, ambient: 0.75, glow: 0.2,
    grade: { contrast: 1.0, sat: 0.9, shadow: '#3a4a5a', high: '#e8eef5', split: 0.15 }, moon: null },
  'Natural': { tint: '#ffffff', bright: 1, sat: 1, skyTop: '#3f73b8', skyLow: '#c8d8ea', fog: 0.00004, fogColor: '#c8d8ea', clouds: 0.3, cloudColor: '#ffffff', cloudShade: 0.1,
    sun: { color: '#fff4e4', power: 1.15, up: 48, glow: 0.3, disc: 4, haze: 0.2 }, ambient: 0.5, glow: 0.15,
    grade: { contrast: 1, sat: 1, shadow: '#000000', high: '#000000', split: 0 }, moon: null },
  // matched to the user's Deadlock openings (the tutorial map's Storage street): bright, cool and a little blue, like the game's own street light
  'Cool street': { tint: '#e8eefc', bright: 1.3, sat: 1, skyTop: '#2c4f86', skyLow: '#9fb4d0', fog: 0.00004, fogColor: '#9fb4d0', clouds: 0.3, cloudColor: '#ffffff', cloudShade: 0.1,
    sun: { color: '#e6eeff', power: 1.0, up: 40, glow: 0.3, disc: 4, haze: 0.2 }, ambient: 0.9, glow: 0.15,
    grade: { contrast: 1, sat: 1, shadow: '#000000', high: '#000000', split: 0 }, moon: null },
};

const MAP_VERT = /* glsl */`
varying vec2 vUv; varying float vDist; varying vec3 vToward;
void main(){
  vUv = uv;
  vec4 world = modelMatrix * vec4(position, 1.0);
  vToward = world.xyz - cameraPosition;
  vec4 mv = viewMatrix * world;
  vDist = -mv.z;
  gl_Position = projectionMatrix * mv;
}`;
const MAP_FRAG = /* glsl */`
uniform sampler2D map; uniform vec3 uTint; uniform float uSat; uniform vec3 uFogColor; uniform float uFog; uniform float uCut;
uniform vec3 uSunDir; uniform vec3 uSunHaze;
varying vec2 vUv; varying float vDist; varying vec3 vToward;
void main(){
  vec4 c = texture2D(map, vUv);
  if (c.a < uCut) discard;
  vec3 col = pow(c.rgb, vec3(2.2));
  float l = dot(col, vec3(0.2126, 0.7152, 0.0722));
  col = mix(vec3(l), col, uSat) * uTint;
  // haze: the air between here and there, glowing where it lies toward the sun
  float toSun = max(dot(normalize(vToward), uSunDir), 0.0);
  float air = 1.0 - exp(-vDist * uFog);
  col = mix(col, uFogColor + uSunHaze * pow(toSun, 5.0), air);
  col += uSunHaze * pow(toSun, 14.0) * air * 0.6;
  gl_FragColor = vec4(col, 1.0);
}`;

const SKY_VERT = /* glsl */`
varying vec3 vDir;
void main(){
  vDir = position;
  gl_Position = projectionMatrix * viewMatrix * vec4(position * 1000.0 + cameraPosition, 1.0);
  gl_Position.z = gl_Position.w; // as far away as anything can be
}`;
const SKY_FRAG = /* glsl */`
uniform vec3 uTop; uniform vec3 uLow; uniform vec3 uMoonDir; uniform vec3 uMoonColor; uniform float uMoonSize; uniform float uMoonGlow;
uniform vec3 uSunDir; uniform vec3 uSunColor; uniform float uSunGlow; uniform float uClouds; uniform vec3 uCloudColor;
uniform float uSunDisc; uniform float uCloudShade; uniform float uSkyYaw;
varying vec3 vDir;
float hash(vec2 p){ p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float noise(vec2 p){
  vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y);
}
float fbm(vec2 p){ float a = 0.5, s = 0.0; for (int i = 0; i < 5; i++) { s += a * noise(p); p = p * 2.03 + 17.1; a *= 0.5; } return s; }
void main(){
  vec3 d = normalize(vDir);
  vec3 col = mix(uLow, uTop, pow(clamp(d.y * 2.2 + 0.04, 0.0, 1.0), 0.6));
  // the sky is brighter and warmer toward the sun
  float toSun = max(dot(d, uSunDir), 0.0);
  col += uSunColor * (pow(toSun, 3.0) * 0.1 + pow(toSun, 9.0) * 0.2 + pow(toSun, 60.0) * 0.55) * uSunGlow;
  // soft clouds: a flat layer high above, thinning out toward the horizon
  if (uClouds > 0.0 && d.y > 0.0) {
    // turned with the camera and the map when the character is turned in place, so the clouds stay where they were
    float cy = cos(uSkyYaw), sy = sin(uSkyYaw);
    vec2 p = vec2(cy * d.x + sy * d.z, -sy * d.x + cy * d.z) / (d.y + 0.14) * 1.15;
    float c = fbm(p + 3.7) * 0.65 + fbm(p * 0.37 - 8.1) * 0.55;
    float low = 1.25 - uClouds * 0.7;
    float cover = smoothstep(low, low + 0.3, c * 1.75) * smoothstep(0.0, 0.14, d.y);
    // fair-weather clouds are bright with soft grey bellies; storm clouds are dark and heavy
    float belly = smoothstep(low + 0.05, low + 0.55, c * 1.75);
    vec3 cloud = uCloudColor * (0.74 - 0.5 * uCloudShade * belly + (0.4 + 0.5 * uSunGlow) * pow(toSun, 3.0));
    col = mix(col, cloud, cover * (0.8 + 0.18 * uCloudShade));
  }
  // the sun itself; blurred by the lens it becomes a soft bright ball
  col += uSunColor * smoothstep(0.99955, 0.9999, dot(d, uSunDir)) * uSunDisc;
  if (uMoonSize > 0.0) {
    float ang = acos(clamp(dot(d, uMoonDir), -1.0, 1.0));
    float disc = 1.0 - smoothstep(uMoonSize * 0.985, uMoonSize * 1.015, ang);
    float halo = exp(-max(ang - uMoonSize, 0.0) / (uMoonSize * 0.55)) * uMoonGlow;
    col = mix(col + uMoonColor * halo, uMoonColor, disc);
  }
  gl_FragColor = vec4(col, 1.0);
}`;

/**
 * Studio backdrops (Deadlock): a set built around the spot instead of a map, in the style Deadlock shows its heroes
 * in. A floor with a pool of light and the glowing hero ring, a wall all the way round (so orbits always have
 * something behind) with a haze band, drifting smoke and a darker top. Colours are linear RGB via THREE.Color.
 *   wallTop / wallLow: the wall from high up to the floor; haze: the glowing band low on the wall; smoke: how much
 *   texture the haze has; floor; pool: the light under the hero (colour, radius); ring: the hero ring (colour, radius)
 */
export const STUDIOS = {
  amber: { label: 'Amber Hand', wallTop: '#07080a', wallLow: '#3a2312', haze: '#c56a26', smoke: 0.55, floor: '#2a2420', pool: '#ffb36b', poolSize: 260, poolPower: 0.55, ring: '#ffab4a', ringR: 92, ringPower: 0.9 },
  sapphire: { label: 'Sapphire Flame', wallTop: '#05070c', wallLow: '#10243e', haze: '#2f79c9', smoke: 0.55, floor: '#1c222b', pool: '#8fc2ff', poolSize: 260, poolPower: 0.5, ring: '#5fb0ff', ringR: 92, ringPower: 0.9 },
  select: { label: 'Hero select', wallTop: '#0a0d0c', wallLow: '#24302b', haze: '#7f9a86', smoke: 0.45, floor: '#24282a', pool: '#f2e6c8', poolSize: 300, poolPower: 0.45, ring: '#d9c7a0', ringR: 92, ringPower: 0.55 },
  occult: { label: 'Occult', wallTop: '#06050a', wallLow: '#24123a', haze: '#8a45d6', smoke: 0.65, floor: '#1e1a26', pool: '#d6b0ff', poolSize: 240, poolPower: 0.5, ring: '#b47bff', ringR: 92, ringPower: 0.95 },
  ember: { label: 'Ember', wallTop: '#080404', wallLow: '#3a0c08', haze: '#d6351c', smoke: 0.7, floor: '#241614', pool: '#ff7a4d', poolSize: 240, poolPower: 0.55, ring: '#ff5a2e', ringR: 92, ringPower: 1.0 },
  smoke: { label: 'Smoke', wallTop: '#0b0b0c', wallLow: '#2b2b2e', haze: '#8d8f96', smoke: 0.8, floor: '#262628', pool: '#ffffff', poolSize: 280, poolPower: 0.4, ring: '#e6e6e6', ringR: 92, ringPower: 0.35 },
};
const STUDIO_RADIUS = 1500, STUDIO_HEIGHT = 2200;

const STUDIO_VERT = /* glsl */`
attribute float floorFlag;
varying vec3 vPos; varying float vFloor; varying float vDist;
void main(){
  vPos = position; vFloor = floorFlag;
  vec4 mv = viewMatrix * modelMatrix * vec4(position, 1.0);
  vDist = -mv.z;
  gl_Position = projectionMatrix * mv;
}`;
const STUDIO_FRAG = /* glsl */`
uniform vec3 uWallTop; uniform vec3 uWallLow; uniform vec3 uHaze; uniform float uSmoke;
uniform vec3 uFloor; uniform vec3 uPool; uniform float uPoolSize; uniform vec3 uRing; uniform float uRingR;
uniform vec3 uTint;
varying vec3 vPos; varying float vFloor; varying float vDist;
float hash(vec2 p){ p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float noise(vec2 p){
  vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y);
}
float fbm(vec2 p){ float a = 0.5, s = 0.0; for (int i = 0; i < 5; i++) { s += a * noise(p); p = p * 2.03 + 17.1; a *= 0.5; } return s; }
void main(){
  vec3 p = vPos;
  float r = length(p.xz);
  vec3 col;
  // the haze the wall glows with, rolling smoke in it (seen around the wall, so it wraps with the angle)
  float ang = atan(p.z, p.x);
  vec2 sp = vec2(ang * 4.0, p.y * 0.0042);
  float smoke = fbm(sp) * 0.65 + fbm(sp * 2.7 + 3.1) * 0.35;
  if (vFloor > 0.5) {
    // floor: dark concrete grain, a pool of light under the hero and the hero ring, fading into the haze far off
    float grain = 0.82 + 0.36 * fbm(p.xz * 0.012) - 0.08 * noise(p.xz * 0.2);
    col = uFloor * grain * (0.25 + 0.55 * exp(-pow(r / 700.0, 2.0)));
    // the pool of light: bright just under the hero, falling off softly (most of the floor stays dark)
    col += uPool * (0.55 * exp(-pow(r / (uPoolSize * 0.55), 2.0)) + 0.18 * exp(-pow(r / uPoolSize, 2.0)));
    float ring = exp(-pow((r - uRingR) / 2.6, 2.0)) + 0.32 * exp(-pow((r - uRingR) / 16.0, 2.0)) + 0.12 * exp(-pow((r - uRingR) / 55.0, 2.0));
    col += uRing * ring;
    // far off the floor turns into exactly the wall's base colour, so there is no seam where they meet
    col = mix(col, uWallLow * 0.6, smoothstep(450.0, ${(STUDIO_RADIUS * 0.92).toFixed(1)}, r));
  } else {
    // wall: dark above, the glowing haze band low down, smoke rolling through it
    float h = clamp(p.y / ${STUDIO_HEIGHT.toFixed(1)}, 0.0, 1.0);
    col = mix(uWallLow * 0.6, uWallTop, smoothstep(0.0, 0.35, h));
    // the haze: a low, soft band, partly greyed so the hero's colours stay the strongest in the picture
    vec3 haze = mix(vec3(dot(uHaze, vec3(0.2126, 0.7152, 0.0722))), uHaze, 0.72);
    float band = exp(-pow((p.y - 60.0) / 260.0, 2.0));
    col += haze * band * 0.34 * (0.45 + uSmoke * (smoke - 0.35) * 2.2);
    col += haze * 0.05 * uSmoke * smoothstep(0.4, 0.85, smoke) * (1.0 - h);
  }
  col *= mix(vec3(1.0), uTint, 0.35);
  gl_FragColor = vec4(max(col, 0.0), 1.0);
}`;

/** A League texture as a GPU-compressed texture (no decoding, mipmaps included); null if not possible. */
function compressedTexture(u8, allowed, maxSize) {
  if (u8[0] !== 0x54 || u8[1] !== 0x45 || u8[2] !== 0x58 || u8[3] !== 0) return null; // "TEX\0"
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const width = dv.getUint16(4, true), height = dv.getUint16(6, true), fmt = u8[9], hasMips = (u8[11] & 1) !== 0;
  const info = { 10: [THREE.RGB_S3TC_DXT1_Format, 8], 11: [THREE.RGBA_S3TC_DXT3_Format, 16], 12: [THREE.RGBA_S3TC_DXT5_Format, 16] }[fmt];
  if (!info || !allowed) return null;
  const [format, block] = info;
  const sizeOf = (w, h) => Math.max(1, (w + 3) >> 2) * Math.max(1, (h + 3) >> 2) * block;
  const levels = [];
  if (hasMips) {
    // the chain is stored smallest first, so walk it backwards from the end of the file
    let end = u8.byteLength;
    for (let w = width, h = height; ; w = Math.max(1, w >> 1), h = Math.max(1, h >> 1)) {
      const size = sizeOf(w, h);
      if (end - size < 12) break;
      levels.push({ data: u8.subarray(end - size, end), width: w, height: h });
      end -= size;
      if (w === 1 && h === 1) break;
    }
  } else if (12 + sizeOf(width, height) <= u8.byteLength) {
    levels.push({ data: u8.subarray(12, 12 + sizeOf(width, height)), width, height });
  }
  if (!levels.length) return null;
  const complete = levels[levels.length - 1].width === 1 && levels[levels.length - 1].height === 1;
  // backgrounds end up blurred: skip the largest level of big textures to save memory
  let skip = 0;
  while (complete && skip < levels.length - 1 && Math.max(levels[skip].width, levels[skip].height) > maxSize) skip++;
  const used = complete ? levels.slice(skip) : levels.slice(0, 1);
  const tex = new THREE.CompressedTexture(used, used[0].width, used[0].height, format, THREE.UnsignedByteType);
  tex.minFilter = used.length > 1 ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.NoColorSpace; // the shader converts
  tex.anisotropy = 4;
  tex.userData.alpha = fmt !== 10;
  tex.needsUpdate = true;
  return tex;
}

function plainTexture(u8) {
  const img = decodeTexture(u8);
  const tex = new THREE.DataTexture(img.data, img.width, img.height, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.minFilter = THREE.LinearMipmapLinearFilter; tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.colorSpace = THREE.NoColorSpace;
  tex.userData.alpha = img.hasAlpha;
  tex.needsUpdate = true;
  return tex;
}

export class MapEnvironment {
  constructor(renderer) {
    this.renderer = renderer;
    this.s3tc = !!renderer.extensions.get('WEBGL_compressed_texture_s3tc');
    this.scene = new THREE.Scene();
    this.group = new THREE.Group();
    this.group.matrixAutoUpdate = false;
    this.scene.add(this.group);
    this.shared = {
      uTint: { value: new THREE.Color(1, 1, 1) }, uSat: { value: 1 }, uFogColor: { value: new THREE.Color(0.5, 0.6, 0.7) }, uFog: { value: 0 },
      uSunDir: { value: new THREE.Vector3(0.5, 0.6, -0.6).normalize() }, uSunHaze: { value: new THREE.Color(0, 0, 0) },
    };
    this.skyUniforms = {
      uTop: { value: new THREE.Color() }, uLow: { value: new THREE.Color() }, uMoonDir: { value: new THREE.Vector3(0, 0.2, -1).normalize() },
      uMoonColor: { value: new THREE.Color() }, uMoonSize: { value: 0 }, uMoonGlow: { value: 0 },
      uSunDir: { value: new THREE.Vector3(0.5, 0.6, -0.6).normalize() }, uSunColor: { value: new THREE.Color(1, 1, 1) }, uSunGlow: { value: 0 },
      uClouds: { value: 0 }, uCloudColor: { value: new THREE.Color(1, 1, 1) }, uSunDisc: { value: 0 }, uCloudShade: { value: 0 },
      uSkyYaw: { value: 0 },
    };
    this.sky = new THREE.Mesh(new THREE.SphereGeometry(1, 48, 24), new THREE.ShaderMaterial({
      vertexShader: SKY_VERT, fragmentShader: SKY_FRAG, uniforms: this.skyUniforms, side: THREE.BackSide, depthTest: false, depthWrite: false,
    }));
    this.sky.frustumCulled = false;
    this.sky.renderOrder = -1000;
    this.scene.add(this.sky);
    this.loaded = null;     // id of the map that is showing
    this.meshes = [];       // { mesh, pos, idx, box, groundLike[] }
    this.bounds = null;     // { minX, maxX, minZ, maxZ } of the map, in scene units
    this.textures = [];
    this.mood = MOODS['Cinematic'];
    this.spot = { x: 0, y: 0, z: 0, turn: 0 };
    this.viewYaw = 0;       // where the camera stands around the character (degrees), for the moon
    this.token = 0;
    this.setMood('Cinematic');
  }

  /* ---------- loading ---------- */

  unload() {
    this.token++;
    for (const m of this.meshes) { m.mesh.geometry.dispose(); for (const mat of [].concat(m.mesh.material)) { for (const k of ['map', 'normalMap', 'roughnessMap', 'aoMap', 'emissiveMap']) mat[k]?.dispose?.(); mat.dispose(); } }
    this.studioMaterial = null;
    if (this.mapLights) { this.scene.remove(this.mapLights); this.mapLights = null; }
    this.scene.fog = null;
    for (const t of this.textures) t.dispose();
    this.bakedLight?.uniforms?.uEnvMap?.value?.dispose?.();
    this.bakedLight?.dispose();
    this.pickups?.dispose(); this.pickups = null;
    if (this.gameSky) { this.scene.remove(this.gameSky); this.gameSky.geometry.dispose(); this.gameSky.material.uniforms.uSky.value.dispose(); this.gameSky.material.dispose(); this.gameSky = null; }
    this.bakedLight = null; this.bakedRoot = null;
    // every texture the map drew with (the layered surfaces' too, held in their own cache)
    this.group.traverse((o) => { for (const mat of [].concat(o.material || [])) { for (const t of texturesOf(mat)) t.dispose(); mat.dispose?.(); } if (o.geometry && o !== this.group) o.geometry.dispose?.(); });
    clearSurfaceTextures(); clearSurfaceFillers();
    this.group.clear();
    this.meshes = []; this.textures = []; this.loaded = null; this.bounds = null; this.minimapCanvas = null;
  }

  /** Load a map variant ("map11/base_srx") from the installed game, or a studio backdrop ("studio/amber"). */
  async load(id, onProgress = () => {}) {
    if (id.startsWith('studio/')) return this.loadStudio(id);
    if (id.startsWith('deadlock/')) return this.loadDeadlock(id, onProgress);
    this.unload();
    this.sky.visible = true;
    const token = this.token;
    const [map, name] = id.split('/');
    const get = async (ref) => {
      const r = await fetch(`/api/game/file?map=${map}&p=${encodeURIComponent(ref)}`);
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'a map file could not be read');
      return new Uint8Array(await r.arrayBuffer());
    };
    onProgress('Reading the map');
    const [geoBuf, matBuf] = await Promise.all([get(`data/maps/mapgeometry/${map}/${name}.mapgeo`), get(`data/maps/mapgeometry/${map}/${name}.materials.bin`)]);
    if (token !== this.token) return false;

    // A map file holds several seasonal layers on top of each other. Keep the main one:
    // the first layer, unless another one clearly holds more of the map.
    const outline = parseMapGeo(geoBuf, { filter: () => false });
    const perBit = new Array(8).fill(0);
    for (const m of outline.meshes) for (let b = 0; b < 8; b++) if (m.visibility & (1 << b)) perBit[b] += m.indexCount;
    let bit = perBit.findIndex((n) => n > 0);
    if (bit < 0) bit = 0;
    for (let b = bit + 1; b < 8; b++) if (perBit[b] > perBit[bit] * 1.4) bit = b;
    const geo = parseMapGeo(geoBuf, { filter: (m) => (m.visibility & (1 << bit)) !== 0 });
    const picked = geo.meshes.filter((m) => m.positions && m.indices && m.uvs);

    // material name -> texture file
    const defs = new Map(parseBIN(matBuf).entries.map((e) => [e.pathHash, e]));
    const textureOf = (material) => {
      const samplers = defs.get(fnv1a(material))?.fields.get(FIELD.samplerValues);
      if (!Array.isArray(samplers)) return null;
      let first = null;
      for (const s of samplers) {
        const path = s?.fields?.get(FIELD.texturePath);
        if (path == null || path === '') continue;
        const ref = typeof path === 'bigint' ? path.toString(16).padStart(16, '0') : String(path).toLowerCase();
        if (/diffuse|color/i.test(String(s.fields.get(FIELD.textureName) ?? ''))) return ref;
        first ??= ref;
      }
      return first;
    };
    const refs = new Map(); // material -> ref
    for (const m of picked) for (const s of m.submeshes) if (!refs.has(s.material)) refs.set(s.material, textureOf(s.material));
    const unique = [...new Set([...refs.values()].filter(Boolean))];
    const texByRef = new Map();
    let done = 0;
    const worker = async () => {
      while (unique.length) {
        const ref = unique.pop();
        try {
          const data = await get(ref);
          const tex = compressedTexture(data, this.s3tc, 1024) || plainTexture(data);
          freeOnUpload(tex); // its data leaves RAM once the GPU has it
          texByRef.set(ref, tex);
          this.textures.push(tex);
        } catch { /* a missing texture leaves that surface plain */ }
        onProgress(`Loading the map ${Math.round(100 * ++done / (done + unique.length))}%`);
      }
    };
    await Promise.all(Array.from({ length: 6 }, worker));
    if (token !== this.token) return false;

    const grey = new THREE.DataTexture(new Uint8Array([128, 128, 128, 255]), 1, 1);
    grey.needsUpdate = true;
    this.textures.push(grey);
    const materials = new Map();
    const materialFor = (name) => {
      if (!materials.has(name)) {
        const tex = texByRef.get(refs.get(name)) || grey;
        materials.set(name, new THREE.ShaderMaterial({
          name,
          vertexShader: MAP_VERT, fragmentShader: MAP_FRAG, side: THREE.DoubleSide,
          uniforms: { map: { value: tex }, uCut: { value: tex.userData.alpha ? 0.35 : -1 }, ...this.shared },
        }));
      }
      return materials.get(name);
    };

    const b = { minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity };
    const mat4 = new THREE.Matrix4(), v = new THREE.Vector3();
    for (const m of picked) {
      const pos = m.positions, n = m.vertexCount;
      mat4.fromArray(m.transform);
      const identity = mat4.equals(new THREE.Matrix4());
      const box = new THREE.Box3();
      for (let i = 0; i < n; i++) {
        v.set(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]);
        if (!identity) v.applyMatrix4(mat4);
        v.x = -v.x; // League is left-handed; mirror it the same way the characters are
        pos[i * 3] = v.x; pos[i * 3 + 1] = v.y; pos[i * 3 + 2] = v.z;
        box.expandByPoint(v);
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      g.setAttribute('uv', new THREE.BufferAttribute(m.uvs, 2));
      g.setIndex(new THREE.BufferAttribute(m.indices, 1));
      const mats = [], shown = [];
      for (const s of m.submeshes) {
        if (!texByRef.has(refs.get(s.material))) continue; // no painted texture: a glow or light-shaft effect
        g.addGroup(s.start, s.count, mats.length); mats.push(materialFor(s.material)); shown.push(s);
      }
      if (!mats.length) continue;
      g.boundingBox = box.clone();
      g.boundingSphere = box.getBoundingSphere(new THREE.Sphere());
      const mesh = new THREE.Mesh(g, mats);
      mesh.matrixAutoUpdate = false;
      this.group.add(mesh);
      this.meshes.push({ mesh, pos, idx: m.indices, box, subs: shown.map((s) => ({ name: s.material.split('/').pop(), start: s.start, end: s.start + s.count, ground: /ground|terrain|floor|lane|road|path|river|bridge|platform/i.test(s.material) })) });
      b.minX = Math.min(b.minX, box.min.x); b.maxX = Math.max(b.maxX, box.max.x);
      b.minZ = Math.min(b.minZ, box.min.z); b.maxZ = Math.max(b.maxZ, box.max.z);
    }
    if (!this.meshes.length) throw new Error('this map has no geometry this app can show');
    this.bounds = b;
    // Maps come with far-away scenery around the part you play on. The top view shows the busy
    // middle: where most of the detail (triangles) is.
    const spread = (axis) => {
      const items = this.meshes.map((m) => [(m.box.min[axis] + m.box.max[axis]) / 2, m.idx.length]).sort((p, q) => p[0] - q[0]);
      const total = items.reduce((n, it) => n + it[1], 0);
      let lo = items[0][0], hi = items[items.length - 1][0], run = 0;
      for (const [value, weight] of items) { if (run <= total * 0.04) lo = value; run += weight; if (run <= total * 0.96) hi = value; }
      return [lo, hi];
    };
    const [x0, x1] = spread('x'), [z0, z1] = spread('z');
    // the height most of the map sits at: tells the floor apart from pits and far-away backdrops
    const heights = this.meshes.map((m) => [(m.box.min.y + m.box.max.y) / 2, m.idx.length]).sort((p, q) => p[0] - q[0]);
    let half = heights.reduce((n, it) => n + it[1], 0) / 2;
    this.typicalY = heights[heights.length - 1][0];
    for (const [value, weight] of heights) { half -= weight; if (half <= 0) { this.typicalY = value; break; } }
    this.mapView = { cx: (x0 + x1) / 2, cz: (z0 + z1) / 2, span: Math.max(x1 - x0, z1 - z0, 2000) / 2 * 1.25 };
    this.loaded = id;
    this.place(this.spot.x, this.spot.z, this.spot.turn);
    return true;
  }

  /** A studio backdrop (see STUDIOS): built here, centred on the spot (0, 0), floor at height 0. */
  loadStudio(id) {
    this.unload();
    const preset = STUDIOS[id.split('/')[1]] || STUDIOS.select;
    const col = (hex) => new THREE.Color(hex);
    const uniforms = {
      uWallTop: { value: col(preset.wallTop) }, uWallLow: { value: col(preset.wallLow) }, uHaze: { value: col(preset.haze) }, uSmoke: { value: preset.smoke },
      uFloor: { value: col(preset.floor) }, uPool: { value: col(preset.pool).multiplyScalar(preset.poolPower) }, uPoolSize: { value: preset.poolSize },
      uRing: { value: col(preset.ring).multiplyScalar(preset.ringPower) }, uRingR: { value: preset.ringR }, uTint: this.shared.uTint,
    };
    const material = new THREE.ShaderMaterial({ name: 'studio', vertexShader: STUDIO_VERT, fragmentShader: STUDIO_FRAG, uniforms, side: THREE.DoubleSide });
    const R = STUDIO_RADIUS, H = STUDIO_HEIGHT;
    const part = (geo, floor) => {
      geo = geo.toNonIndexed ? geo : geo;
      const n = geo.getAttribute('position').count;
      geo.setAttribute('floorFlag', new THREE.BufferAttribute(new Float32Array(n).fill(floor ? 1 : 0), 1));
      geo.computeBoundingBox();
      const mesh = new THREE.Mesh(geo, [material]);
      geo.clearGroups(); geo.addGroup(0, geo.index ? geo.index.count : n, 0);
      mesh.matrixAutoUpdate = false;
      mesh.frustumCulled = false;
      this.group.add(mesh);
      const pos = geo.getAttribute('position').array, idx = geo.index.array;
      this.meshes.push({ mesh, pos, idx, box: geo.boundingBox.clone(), subs: [{ name: floor ? 'floor' : 'wall', start: 0, end: idx.length, ground: floor }] });
    };
    part(new THREE.CircleGeometry(R, 128).rotateX(-Math.PI / 2), true);
    part(new THREE.CylinderGeometry(R, R, H, 160, 1, true).translate(0, H / 2 - 40, 0), false);
    part(new THREE.CircleGeometry(R, 64).rotateX(Math.PI / 2).translate(0, H - 40, 0), false);
    this.studioMaterial = material;
    this.sky.visible = false;
    this.bounds = { minX: -R, maxX: R, minZ: -R, maxZ: R };
    this.typicalY = 0;
    this.mapView = { cx: 0, cz: 0, span: R };
    this.loaded = id;
    this.place(0, 0, this.spot.turn);
    return Promise.resolve(true);
  }

  /**
   * A Deadlock map ("deadlock/hero_testing"): decoded by the server into a .glb (see deadlock.js) and loaded as it is,
   * at the scale Deadlock heroes have (DEADLOCK_SCALE units per metre). Deadlock bakes its lighting into lightmaps the
   * decoder does not give, so the map is lit here instead: a sun and a sky light that follow the mood.
   */
  async loadDeadlock(id, onProgress = () => {}) {
    this.unload();
    this.sky.visible = true;
    const token = this.token, name = id.split('/')[1];
    onProgress('Preparing the map (the first time takes a moment)');
    const res = await fetch('/api/dl/map?name=' + encodeURIComponent(name));
    const info = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(info.error || 'the map could not be prepared');
    if (token !== this.token) return false;
    const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
    const gltf = await new GLTFLoader().loadAsync(info.url, (e) => { if (e.total) onProgress(`Loading the map ${Math.round((100 * e.loaded) / e.total)}%`); });
    if (token !== this.token) return false;
    const root = gltf.scene;
    // the map's own lamps come along in the game's light units, far too strong here (they wash everything white);
    // and the game's hidden helper surfaces (reflection proxies under the floors) are not drawn in the game either
    const drop = [];
    root.traverse((o) => {
      if (o.isLight) drop.push(o);
      else if (o.isMesh && [].concat(o.material).some((m) => /^(reflectivity_\d+|black_unlit|tools|nodraw)/i.test(m.name || ''))) drop.push(o);
    });
    for (const o of drop) o.removeFromParent();
    // The teleporters' doors stand open in the game (their animation graph opens them); the decoder gives the model at
    // rest, doors shut. Each leaf (teleporter_box unnamed_2 / unnamed_3, 49 units wide) swings 90 degrees inward on
    // its outer hinge.
    root.traverse((o) => {
      // three.js drops the dot from node names and numbers repeated ones (…unnamed_2_1)
      const re = /teleporter_box\.?unnamed_([23])(_\d+)?$/;
      const m = re.exec(o.name || '');
      if (!m || o.userData.opened || re.test(o.parent?.name || '')) return; // only the node that holds the door's placement
      const U = 0.0254, side = m[1] === '2' ? 1 : -1;
      const hinge = new THREE.Vector3(side * 49 * U, 0, 61 * U);
      const swing = new THREE.Matrix4().makeTranslation(hinge.x, hinge.y, hinge.z)
        .multiply(new THREE.Matrix4().makeRotationY(-side * Math.PI / 2))
        .multiply(new THREE.Matrix4().makeTranslation(-hinge.x, -hinge.y, -hinge.z));
      o.updateMatrix();
      o.matrix.multiply(swing);
      o.matrix.decompose(o.position, o.quaternion, o.scale);
      o.userData.opened = true;
    });
    // the game's own baked light, where the map has it (see applyBakedLight)
    this.bakedLight = null;
    if (info.lightmaps) {
      onProgress('Loading the map\'s light');
      try { this.bakedLight = await loadBakedLight(info.lightmaps, info.entities?.probeVolumes || [], info.entities?.lights || []); } catch (err) { console.warn('baked light not loaded', err); }
      if (token !== this.token) return false;
      if (this.bakedLight) {
        this.bakedLight.materialTextures = info.materialTextures || null; // the layers of Valve's layered materials
        this.bakedLight.count = applyBakedLight(root, this.bakedLight);
      }
    }
    this.bakedRoot = this.bakedLight ? root : null;
    root.scale.setScalar(DEADLOCK_SCALE);
    root.updateMatrixWorld(true);
    // the textures: capped to the map detail, RAM copies let go after upload, the file's unused pictures freed (texmem.js)
    const mem = await lightenMap(gltf, root);
    // vertex data: the GPU copy is what is drawn, so the RAM copy goes once it is uploaded (~1.8 GB for the Tutorial
    // map). Everything that reads the map's triangles later (ground probing) builds its own copy below, before that.
    const freeArray = function () { this.array = null; };
    // (skinned props recompute their bounds from the vertices every frame: theirs stay)
    const keep = new Set();
    root.traverse((o) => { if (o.isSkinnedMesh && o.geometry) keep.add(o.geometry); });
    root.traverse((o) => {
      if (!o.isMesh || !o.geometry || keep.has(o.geometry)) return;
      for (const a of Object.values(o.geometry.attributes)) if (!a.userData?.shared && !a.isInterleavedBufferAttribute) a.onUpload(freeArray);
      o.geometry.index?.onUpload(freeArray);
    });
    console.info('map textures', mem);
    if (token !== this.token) return false;
    // ground probing works on the map's own triangles, at their place in the map (scaled)
    const b = { minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity };
    const v = new THREE.Vector3();
    root.traverse((o) => {
      if (!o.isMesh || !o.geometry.attributes.position) return;
      const src = o.geometry.attributes.position, n = src.count, pos = new Float32Array(n * 3), box = new THREE.Box3();
      for (let i = 0; i < n; i++) { v.fromBufferAttribute(src, i).applyMatrix4(o.matrixWorld); v.toArray(pos, i * 3); box.expandByPoint(v); }
      const idx = o.geometry.index ? o.geometry.index.array : Uint32Array.from({ length: n }, (_, i) => i);
      for (const mat of [].concat(o.material)) { if (mat.map) mat.map.anisotropy = 4; }
      o.castShadow = false; o.receiveShadow = false;
      this.meshes.push({ mesh: o, pos, idx, box, subs: [{ name: o.name, start: 0, end: idx.length, ground: false }] });
      b.minX = Math.min(b.minX, box.min.x); b.maxX = Math.max(b.maxX, box.max.x); b.minZ = Math.min(b.minZ, box.min.z); b.maxZ = Math.max(b.maxZ, box.max.z);
    });
    if (!this.meshes.length) throw new Error('this map has no geometry this app can show');
    this.group.add(root);
    // the reflections around the shot and the map's sky, as the game has them
    const opt = this.pickupOptions || {};
    if (this.bakedLight && info.env) {
      onProgress('Loading the reflections and sky');
      try {
        const spot = opt.near ? [opt.near[0], opt.near[1], 64] : [0, 0, 64];
        await loadReflections(this.bakedLight, info.env, info.entities?.reflections || [], spot);
        this.gameSky = await loadSky(this.bakedLight, info.env.sky);
        if (token !== this.token) return false;
        if (this.gameSky) { this.scene.add(this.gameSky); this.sky.visible = false; } // the game's own sky instead of the mood's
      } catch (err) { console.warn('reflections or sky not loaded', err); }
    }
    // what the game spawns on the map while it runs (powerup pickups) and the map's own effects (steam), played from
    // the game's particle systems; not part of the ground
    this.pickups = null;
    if (this.bakedLight && info.assets && info.entities?.things) {
      onProgress('Placing the pickups and effects');
      try {
        this.pickups = await buildPickups({ things: info.entities.things, assets: info.assets, near: opt.near || [0, 0], kinds: opt.kinds, radius: opt.radius || 1600, baked: this.bakedLight });
        if (token !== this.token) return false;
        root.add(this.pickups.group);
        applyBakedLight(this.pickups.group, this.bakedLight);
        // the map's own live lamps (directlight 2 and 3: not in the lightmaps), such as the lamps inside the
        // teleporter booths and the barn light over the Storage hallway (drawn as a point light: the barn's cone is left out),
        // light the map like the pickups do; the big barn that stands for the sky is not one of them
        const near = opt.near || [0, 0];
        this.mapLiveLights = (info.entities?.lights || []).filter((l) => (/^light_omni/.test(l.cls) || (l.cls === 'light_barn' && l.range < 2000)) && Math.hypot(l.origin[0] - near[0], l.origin[1] - near[1]) < 2500)
          .map((l) => ({ pos: new THREE.Vector3(...l.origin), range: l.range || 256, color: new THREE.Color().setRGB((l.color[0] ?? 255) / 255, (l.color[1] ?? 255) / 255, (l.color[2] ?? 255) / 255, THREE.SRGBColorSpace).multiplyScalar(Math.pow(2, l.brightness || 0) * LIVE_LIGHT_SCALE) }));
        setPointLights(this.bakedLight, [...this.pickups.lights, ...this.mapLiveLights]);
      } catch (err) { console.warn('pickups not placed', err); this.pickups = null; }
    }
    this.bounds = b;
    // the floor height: the height most spots in the middle of the map stand at (roofs and ledges are the exceptions)
    const cx = (b.minX + b.maxX) / 2, cz = (b.minZ + b.maxZ) / 2, span = Math.max(b.maxX - b.minX, b.maxZ - b.minZ) / 2;
    const counts = new Map();
    for (let i = -6; i <= 6; i++) for (let k = -6; k <= 6; k++) {
      for (const h of this.hitsAt(cx + (i / 6) * span * 0.6, cz + (k / 6) * span * 0.6)) { const key = Math.round(h.y / 20) * 20; counts.set(key, (counts.get(key) || 0) + 1); }
    }
    this.typicalY = [...counts].sort((p, q) => q[1] - p[1])[0]?.[0] ?? 0;
    this.mapView = { cx, cz, span: span * 1.05 };
    // light: the sun and the sky of the mood (see setMood / setSun)
    this.mapLights = new THREE.Group();
    this.mapSun = new THREE.DirectionalLight(0xffffff, 2);
    this.mapSky = new THREE.HemisphereLight(0xbcd2ff, 0x4a4036, 1);
    this.mapLights.add(this.mapSun, this.mapSun.target, this.mapSky);
    this.scene.add(this.mapLights);
    this.loaded = id;
    this.setMood(this.moodName);
    this.setSun(this.skyUniforms.uSunDir.value);
    this.place(this.spot.x, this.spot.z, this.spot.turn);
    return true;
  }

  /* ---------- placing the character on the map ---------- */

  /** The time of the shot (seconds), for what moves on the map (the pickups turn and sparkle). */
  setTime(t) {
    if (!this.pickups) return;
    this.pickups.update(t);
    if (this.bakedLight) setPointLights(this.bakedLight, [...this.pickups.lights, ...(this.mapLiveLights || [])]); // the pickups' lights pulse
  }

  /** Height of the ground at a spot (scene units), or null when there is nothing there. */
  groundAt(x, z) { return this.probeGround(x, z)?.y ?? null; }

  /** Every surface straight above or below a spot: [{ y, walkable, name }]. */
  hitsAt(x, z) {
    const out = [];
    for (const m of this.meshes) {
      const box = m.box;
      if (x < box.min.x || x > box.max.x || z < box.min.z || z > box.max.z) continue;
      const p = m.pos, idx = m.idx;
      for (const sub of m.subs) {
        for (let i = sub.start; i + 2 < sub.end; i += 3) {
          const a = idx[i] * 3, b = idx[i + 1] * 3, c = idx[i + 2] * 3;
          const ax = p[a], az = p[a + 2], bx = p[b], bz = p[b + 2], cx = p[c], cz = p[c + 2];
          if ((x < ax && x < bx && x < cx) || (x > ax && x > bx && x > cx) || (z < az && z < bz && z < cz) || (z > az && z > bz && z > cz)) continue;
          const d = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz);
          if (Math.abs(d) < 1e-9) continue;
          const u = ((bz - cz) * (x - cx) + (cx - bx) * (z - cz)) / d;
          const w = ((cz - az) * (x - cx) + (ax - cx) * (z - cz)) / d;
          if (u < 0 || w < 0 || u + w > 1) continue;
          out.push({ y: u * p[a + 1] + w * p[b + 1] + (1 - u - w) * p[c + 1], walkable: sub.ground, name: sub.name });
        }
      }
    }
    return out;
  }

  /** What to stand on at a spot: the highest floor there, or failing that the surface nearest the map's usual height. */
  probeGround(x, z) {
    const hits = this.hitsAt(x, z);
    if (!hits.length) return null;
    const floors = hits.filter((h) => h.walkable);
    if (floors.length) return floors.reduce((best, h) => (h.y > best.y ? h : best));
    const typical = this.typicalY ?? 0;
    return hits.reduce((best, h) => (Math.abs(h.y - typical) < Math.abs(best.y - typical) ? h : best));
  }

  /** A place to stand when nothing better is known: floor near the middle of the map. */
  findSpot() {
    const m = this.mapView;
    if (!m) return { x: 0, z: 0 };
    let fallback = null;
    for (let ring = 0; ring <= 7; ring++) {
      const steps = ring === 0 ? 1 : 8;
      for (let i = 0; i < steps; i++) {
        const a = (i / steps) * 2 * Math.PI, r = ring * m.span * 0.07;
        const x = m.cx + Math.cos(a) * r, z = m.cz + Math.sin(a) * r;
        const hit = this.probeGround(x, z);
        if (!hit) continue;
        const off = Math.abs(hit.y - this.typicalY);
        if (hit.walkable && off < m.span * 0.05) return { x, z };
        if (!fallback || off < fallback.off) fallback = { x, z, off };
      }
    }
    return fallback ? { x: fallback.x, z: fallback.z } : { x: m.cx, z: m.cz };
  }

  /** A sensible first spot: the middle of the map. */
  center() {
    const m = this.mapView;
    return m ? { x: m.cx, z: m.cz } : { x: 0, z: 0 };
  }

  /** Stand the character at (x, z) of the map, with the map turned around them by `turn` degrees. */
  place(x, z, turn = 0) {
    const y = this.loaded || this.meshes.length ? (this.groundAt(x, z) ?? 0) : 0;
    this.spot = { x, y, z, turn };
    this.group.matrix.makeRotationY(turn * DEG).multiply(new THREE.Matrix4().makeTranslation(-x, -y, -z));
    this.group.matrixWorldNeedsUpdate = true;
    if (this.bakedLight && this.bakedRoot) updateBakedLightFrame(this.bakedLight, this.bakedRoot);
    return y;
  }

  /* ---------- look ---------- */

  setMood(name) {
    const m = this.mood = MOODS[name] || MOODS['Cinematic'];
    this.moodName = MOODS[name] ? name : 'Cinematic';
    this.skyUniforms.uSunColor.value.set(m.sun.color);
    this.skyUniforms.uSunGlow.value = m.sun.glow;
    this.skyUniforms.uClouds.value = m.clouds || 0;
    this.skyUniforms.uCloudColor.value.set(m.cloudColor || '#ffffff');
    this.skyUniforms.uSunDisc.value = m.sun.disc || 0;
    this.skyUniforms.uCloudShade.value = m.cloudShade || 0;
    this.shared.uSunHaze.value.set(m.sun.color).multiplyScalar((m.sun.haze || 0) * 0.55);
    this.shared.uTint.value.set(m.tint).multiplyScalar(m.bright);
    this.shared.uSat.value = m.sat;
    this.shared.uFog.value = m.fog;
    this.shared.uFogColor.value.set(m.fogColor || m.skyLow);
    this.skyUniforms.uTop.value.set(m.skyTop);
    this.skyUniforms.uLow.value.set(m.skyLow);
    if (this.mapLights) {
      // a Deadlock map is lit for real: sun and sky take the mood's colours (and its tint and brightness)
      const tint = new THREE.Color(m.tint).multiplyScalar(m.bright);
      this.mapSun.color.set(m.sun.color).multiply(tint);
      this.mapSun.intensity = m.sun.power * 1.25;
      this.mapSky.color.set(m.skyLow).lerp(new THREE.Color(m.skyTop), 0.35).multiply(tint);
      this.mapSky.groundColor.set('#5a5048').multiply(tint);
      this.mapSky.intensity = m.ambient * 1.5;
      this.scene.fog = m.fog > 0 ? new THREE.FogExp2(new THREE.Color(m.fogColor || m.skyLow), m.fog * 0.9) : null;
    }
    this.skyUniforms.uMoonSize.value = m.moon ? m.moon.size * DEG : 0;
    if (m.moon) { this.skyUniforms.uMoonColor.value.set(m.moon.color); this.skyUniforms.uMoonGlow.value = m.moon.glow; }
    this.aimMoon();
  }

  /** How far the clouds are turned (degrees): the character's own turn, so turning them leaves the sky in place. */
  setSkyYaw(deg) { this.skyUniforms.uSkyYaw.value = (deg || 0) * DEG; }

  /** The moon hangs behind the character as seen from where the camera stands. */
  aimMoon(viewYaw = this.viewYaw) {
    this.viewYaw = viewYaw;
    const moon = this.mood.moon;
    if (!moon) return;
    const az = (viewYaw + 180 - moon.side) * DEG, el = moon.up * DEG;
    this.skyUniforms.uMoonDir.value.set(Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el));
  }

  /** Where the sun stands (a direction from the character toward it). */
  setSun(direction) {
    this.skyUniforms.uSunDir.value.copy(direction).normalize();
    this.shared.uSunDir.value.copy(this.skyUniforms.uSunDir.value);
    if (this.mapSun) { this.mapSun.position.copy(this.skyUniforms.uSunDir.value).multiplyScalar(5000); this.mapSun.target.position.set(0, 0, 0); }
  }

  /**
   * What the surroundings look like from where the character stands: a look-up of the
   * scene's colour in any direction, evened out to an average brightness of 1.
   * Returns { sample(x, y, z) -> [r, g, b], sky: [r, g, b] }.
   */
  lightProbe(height) {
    const N = 16, B = 4, r = this.renderer;
    if (!this.probeTarget) {
      this.probeTarget = new THREE.WebGLRenderTarget(N, N, { type: THREE.UnsignedByteType, depthBuffer: true });
      this.probeCam = new THREE.PerspectiveCamera(90, 1, 5, 200000);
    }
    const cam = this.probeCam, buf = new Uint8Array(N * N * 4), saved = r.getRenderTarget();
    const disc = this.skyUniforms.uSunDisc.value;
    this.skyUniforms.uSunDisc.value = 0;
    const dirs = [], cols = [];
    for (const [fx, fy, fz, ux, uy, uz] of [[1, 0, 0, 0, 1, 0], [-1, 0, 0, 0, 1, 0], [0, 1, 0, 0, 0, 1], [0, -1, 0, 0, 0, 1], [0, 0, 1, 0, 1, 0], [0, 0, -1, 0, 1, 0]]) {
      cam.position.set(0, height, 0);
      cam.up.set(ux, uy, uz);
      cam.lookAt(fx, height + fy, fz);
      cam.updateMatrixWorld(true);
      r.setRenderTarget(this.probeTarget);
      r.setClearColor(0x000000, 1);
      r.clear();
      r.render(this.scene, cam);
      r.readRenderTargetPixels(this.probeTarget, 0, 0, N, N, buf);
      const e = cam.matrixWorld.elements; // columns: right, up, back
      for (let by = 0; by < N; by += B) for (let bx = 0; bx < N; bx += B) {
        let cr = 0, cg = 0, cb = 0;
        for (let y = by; y < by + B; y++) for (let x = bx; x < bx + B; x++) { const i = (y * N + x) * 4; cr += buf[i]; cg += buf[i + 1]; cb += buf[i + 2]; }
        const u = ((bx + B / 2) / N) * 2 - 1, v = ((by + B / 2) / N) * 2 - 1, k = 1 / (B * B * 255);
        const d = new THREE.Vector3(-e[8] + u * e[0] + v * e[4], -e[9] + u * e[1] + v * e[5], -e[10] + u * e[2] + v * e[6]).normalize();
        dirs.push(d.x, d.y, d.z);
        cols.push(cr * k, cg * k, cb * k);
      }
    }
    r.setRenderTarget(saved);
    this.skyUniforms.uSunDisc.value = disc;
    // even out the brightness, and keep the colours gentle so the skin's own colours stay true
    const n = dirs.length / 3;
    let mean = 0;
    for (let i = 0; i < n; i++) mean += 0.2126 * cols[i * 3] + 0.7152 * cols[i * 3 + 1] + 0.0722 * cols[i * 3 + 2];
    mean = Math.max(mean / n, 1e-4);
    const sky = [0, 0, 0];
    let skyN = 0;
    for (let i = 0; i < n; i++) {
      const l = (0.2126 * cols[i * 3] + 0.7152 * cols[i * 3 + 1] + 0.0722 * cols[i * 3 + 2]) / mean;
      for (let c = 0; c < 3; c++) cols[i * 3 + c] = l + (cols[i * 3 + c] / mean - l) * 0.6;
      if (dirs[i * 3 + 1] > 0.3) { skyN++; for (let c = 0; c < 3; c++) sky[c] += cols[i * 3 + c]; }
    }
    const out = [0, 0, 0];
    return {
      sky: sky.map((c) => c / Math.max(1, skyN)),
      sample(x, y, z) {
        // a soft blend of the directions nearby
        let wr = 0, wg = 0, wb = 0, ws = 0;
        for (let i = 0; i < n; i++) {
          const dot = x * dirs[i * 3] + y * dirs[i * 3 + 1] + z * dirs[i * 3 + 2];
          if (dot <= 0) continue;
          const w = dot * dot * dot * dot;
          wr += cols[i * 3] * w; wg += cols[i * 3 + 1] * w; wb += cols[i * 3 + 2] * w; ws += w;
        }
        out[0] = wr / ws; out[1] = wg / ws; out[2] = wb / ws;
        return out;
      },
    };
  }

  /* ---------- top view for picking a spot ---------- */

  /** Top-down picture of the map (cached). x runs right-to-left and z bottom-to-top, as on the in-game minimap. */
  minimap(size = 256) {
    if (this.minimapCanvas || !this.bounds) return this.minimapCanvas;
    const b = this.bounds, r = this.renderer;
    const { cx, cz, span } = this.mapView;
    const cam = new THREE.OrthographicCamera(-span, span, span, -span, 1, 200000);
    cam.position.set(cx, 50000, cz);
    cam.up.set(0, 0, 1);
    cam.lookAt(cx, 0, cz);
    cam.updateMatrixWorld(true);
    const target = new THREE.WebGLRenderTarget(size, size, { type: THREE.UnsignedByteType, depthBuffer: true });
    const saved = { matrix: this.group.matrix.clone(), tint: this.shared.uTint.value.clone(), sat: this.shared.uSat.value, fog: this.shared.uFog.value, sky: this.sky.visible, rt: r.getRenderTarget(), haze: this.shared.uSunHaze.value.clone() };
    this.shared.uSunHaze.value.set(0, 0, 0);
    this.group.matrix.identity(); this.group.matrixWorldNeedsUpdate = true;
    this.shared.uTint.value.set(1, 1, 1); this.shared.uSat.value = 1; this.shared.uFog.value = 0; this.sky.visible = false;
    r.setRenderTarget(target);
    r.setClearColor(0x000000, 0);
    r.clear();
    r.render(this.scene, cam);
    const raw = new Uint8Array(size * size * 4);
    r.readRenderTargetPixels(target, 0, 0, size, size, raw);
    r.setRenderTarget(saved.rt);
    target.dispose();
    this.group.matrix.copy(saved.matrix); this.group.matrixWorldNeedsUpdate = true;
    this.shared.uTint.value.copy(saved.tint); this.shared.uSat.value = saved.sat; this.shared.uFog.value = saved.fog; this.sky.visible = saved.sky;
    this.shared.uSunHaze.value.copy(saved.haze);

    const cv = document.createElement('canvas');
    cv.width = cv.height = size;
    const img = new ImageData(size, size);
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      const s = ((size - 1 - y) * size + x) * 4, d = (y * size + x) * 4;
      for (let k = 0; k < 3; k++) img.data[d + k] = Math.round(255 * Math.pow(raw[s + k] / 255, 1 / 2.2)); // back to display values
      img.data[d + 3] = raw[s + 3];
    }
    cv.getContext('2d').putImageData(img, 0, 0);
    this.minimapCanvas = cv;
    return cv;
  }

  /** Minimap position (0..1 from the top-left) -> map spot, and back. */
  spotFromMinimap(u, v) { const m = this.mapView; return { x: m.cx + m.span - u * 2 * m.span, z: m.cz + m.span - v * 2 * m.span }; }
  minimapFromSpot(x, z) { const m = this.mapView; return { u: (m.cx + m.span - x) / (2 * m.span), v: (m.cz + m.span - z) / (2 * m.span) }; }
}
