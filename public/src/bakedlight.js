// The game's own baked light on a Deadlock map, as the game draws it.
//
// Deadlock (lightmap version 8) bakes almost every lamp of a map (directlight 1) into two kinds of data:
//  - lightmaps, for the map's surfaces:
//    directional_irradiance_sh2_dc (.exr) holds the L0 band of a spherical harmonic per colour, and
//    directional_irradiance_sh2_lum (.png) the L1 band, its direction relative to L0, shared by the colours;
//  - a light probe grid, for everything without a lightmap (props, decals, heroes): per probe an "ambient cube",
//    the light arriving from +x, +y, +z, -x, -y, -z, in volumes placed by env_combined_light_probe_volume entities.
// The decoding follows Source 2 Viewer's renderer (ValveResourceFormat, MIT): DecodeLightmapSH / EvaluateLightmapSH
// in Renderer/Shaders/common/lighting.slang, and SampleProbeAmbientCube / CalculateProbeIndirectCoords in
// lighting_lpv.slang, with the volume set up as SceneLightProbe.CalculateGpuProbeData does.
// A surface is then drawn as albedo * light + its own glow (self illumination), then the game's tone curve
// (the 'deadlock' tone in cine.js) finishes the picture.
import * as THREE from 'three';
import { layeredSurface, surfaceAttributes, LAYERED_SHADERS, SURFACE_VERT_PARS, SURFACE_VERT_MAIN } from './gamesurfaces.js';

const SOURCE_UNIT = 0.0254; // the map file is in metres, the game in inches
const MAX_VOLUMES = 16;
const MAX_POINT_LIGHTS = 8;
/** Valve's irradiance is stored without the factor pi that a diffuse surface's 1/pi takes out again. */
const IRRADIANCE_SCALE = Math.PI;

const url = (rel) => '/api/dl/c/' + rel.split('/').map(encodeURIComponent).join('/');

/** How bright the sky light is drawn, per unit of its linear brightness (matched to the game's footage). */
const MOON_SCALE = 1.75;

/**
 * The map's sky light: the big light_barn far above the map that is drawn live with a baked shadow (directlight 3),
 * the moon on the night maps. Seen from the street it is a sun: a direction, a colour and a shadow channel.
 */
function skyLight(lights = []) {
  const l = lights.filter((x) => x.cls === 'light_barn' && x.directlight === 3).sort((a, b) => b.range - a.range)[0];
  if (!l) return null;
  const d = Math.PI / 180, [pitch = 0, yaw = 0] = l.angles;
  const forward = new THREE.Vector3(Math.cos(pitch * d) * Math.cos(yaw * d), Math.cos(pitch * d) * Math.sin(yaw * d), -Math.sin(pitch * d));
  const color = new THREE.Color().setRGB((l.color[0] ?? 255) / 255, (l.color[1] ?? 255) / 255, (l.color[2] ?? 255) / 255, THREE.SRGBColorSpace);
  color.multiplyScalar(Math.pow(2, l.brightness || 0));
  const channel = new THREE.Vector4(0, 0, 0, 0);
  if (l.shadowIndex >= 0 && l.shadowIndex < 4) channel.setComponent(l.shadowIndex, 1);
  return { toLight: forward.negate(), color, channel, origin: l.origin };
}

/** Loads the light of a map: { dc, lum, shadows, probes, probeSize } from prepareMap, the probe volumes and the live lights. */
export async function loadBakedLight(files, probeVolumes = [], lights = []) {
  const { EXRLoader } = await import('three/addons/loaders/EXRLoader.js');
  const exr = new EXRLoader().setDataType(THREE.HalfFloatType);
  const [dc, lum, shadows, probeData] = await Promise.all([
    exr.loadAsync(url(files.dc)),
    new THREE.TextureLoader().loadAsync(url(files.lum)),
    files.shadows ? new THREE.TextureLoader().loadAsync(url(files.shadows)).catch(() => null) : null,
    files.probes && files.probeSize ? fetch(url(files.probes)).then((r) => (r.ok ? r.arrayBuffer() : null)).catch(() => null) : null,
  ]);
  const shadowData = files.probeShadows && files.probeSize ? await fetch(url(files.probeShadows)).then((r) => (r.ok ? r.arrayBuffer() : null)).catch(() => null) : null;
  for (const t of [dc, lum, shadows]) {
    if (!t) continue;
    t.generateMipmaps = false;
    t.minFilter = t.magFilter = THREE.LinearFilter;
    t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
  }
  for (const t of [lum, shadows]) {
    if (!t) continue;
    t.colorSpace = THREE.NoColorSpace; // data, not colour
    t.flipY = false;
    t.needsUpdate = true;
  }

  let probes = null;
  const vols = [];
  if (probeData && probeVolumes.length) {
    const { width, height, depth } = files.probeSize;
    probes = new THREE.Data3DTexture(new Uint16Array(probeData), width, height, depth);
    probes.type = THREE.HalfFloatType;
    probes.format = THREE.RGBAFormat;
    probes.minFilter = probes.magFilter = THREE.LinearFilter;
    probes.wrapS = probes.wrapT = probes.wrapR = THREE.ClampToEdgeWrapping;
    probes.unpackAlignment = 1;
    probes.needsUpdate = true;
    for (const v of probeVolumes.slice().sort(volumeOrder).slice(0, MAX_VOLUMES)) vols.push(probeVolume(v, width, height, depth));
  }
  let probeShadows = null;
  if (probes && shadowData) {
    const { width, height, depth } = files.probeSize;
    probeShadows = new THREE.Data3DTexture(new Uint8Array(shadowData), width, height, depth / 6);
    probeShadows.minFilter = probeShadows.magFilter = THREE.LinearFilter;
    probeShadows.wrapS = probeShadows.wrapT = probeShadows.wrapR = THREE.ClampToEdgeWrapping;
    probeShadows.unpackAlignment = 1;
    probeShadows.needsUpdate = true;
  }
  const pad = (list, make) => Array.from({ length: MAX_VOLUMES }, (_, i) => list[i] ?? make());
  const moon = skyLight(lights);
  return {
    probes,
    probeShadows,
    probeHalf: probeData && probes ? new Uint16Array(probeData) : null,
    probeShadowBytes: shadowData && probeShadows ? new Uint8Array(shadowData) : null,
    probeSize: files.probeSize,
    volumes: vols,
    moon,
    dispose() { for (const t of [dc, lum, shadows, probes, probeShadows]) t?.dispose(); },
    uniforms: {
      uLmDC: { value: dc },
      uLmLum: { value: lum },
      // EXRLoader and the PNG put the image's first row at opposite ends of the texture
      uLmFlipDC: { value: dc.flipY ? 0 : 1 },
      // from the scene's world space back to the map file's own axes (the map is turned and moved to place the character)
      uLmFileFromWorld: { value: new THREE.Matrix3() },
      uLmFileFromWorld4: { value: new THREE.Matrix4() },
      uLmGain: { value: IRRADIANCE_SCALE },
      // the live lights that are not baked: the map's sky light (moon), toward the light in game axes, its colour,
      // and which channel of the baked shadow mask holds its shadow (-1: none)
      uLmShadows: { value: shadows },
      uMoonDir: { value: moon ? moon.toLight.clone() : new THREE.Vector3(0, 0, 1) },
      uMoonColor: { value: moon ? moon.color.clone().multiplyScalar(MOON_SCALE) : new THREE.Color(0, 0, 0) },
      uMoonChannel: { value: moon ? moon.channel.clone() : new THREE.Vector4(0, 0, 0, 0) },
      uPtCount: { value: 0 },
      uPtPos: { value: Array.from({ length: MAX_POINT_LIGHTS }, () => new THREE.Vector4()) },
      uPtColor: { value: Array.from({ length: MAX_POINT_LIGHTS }, () => new THREE.Color(0, 0, 0)) },
      uProbe: { value: probes },
      uProbeShadow: { value: probeShadows },
      uHasProbeShadow: { value: probeShadows ? 1 : 0 },
      uVolCount: { value: vols.length },
      uVolToLocal: { value: pad(vols.map((v) => v.toLocal), () => new THREE.Matrix4()) },
      uVolScale: { value: pad(vols.map((v) => v.scale), () => new THREE.Vector4()) },
      uVolOffset: { value: pad(vols.map((v) => v.offset), () => new THREE.Vector4()) },
      uVolBorderMin: { value: pad(vols.map((v) => v.borderMin), () => new THREE.Vector4()) },
      uVolBorderMax: { value: pad(vols.map((v) => v.borderMax), () => new THREE.Vector4()) },
      uVolInvEdge: { value: pad(vols.map((v) => v.invEdge), () => new THREE.Vector4()) },
      uVolExtend: { value: pad(vols.map((v) => v.extend), () => new THREE.Vector4()) },
      // reflections: the cubemap of the volume around the shot (see loadReflections)
      uHasEnv: { value: 0 },
      uEnvMap: { value: null },
      uEnvToLocal: { value: new THREE.Matrix4() },
      uEnvToWorld: { value: new THREE.Matrix3() },
      uEnvBoxMin: { value: new THREE.Vector3() },
      uEnvBoxMax: { value: new THREE.Vector3() },
      uEnvSH: { value: new THREE.Vector4() },
      uEnvLastMip: { value: 0 },
    },
  };
}

/** RGBA half floats from the server (row 0 at the top) as a panorama texture, with mipmaps for rough reflections. */
async function halfPanorama(file, width, height, mipmaps) {
  const r = await fetch(url(file));
  if (!r.ok) throw new Error('not found: ' + file);
  const data = new Uint16Array(await r.arrayBuffer());
  const t = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, THREE.HalfFloatType);
  t.wrapS = THREE.RepeatWrapping; t.wrapT = THREE.ClampToEdgeWrapping;
  t.magFilter = THREE.LinearFilter;
  t.minFilter = mipmaps ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
  t.generateMipmaps = !!mipmaps;
  t.flipY = false;
  t.needsUpdate = true;
  return { texture: t, data };
}

/**
 * The direction of a panorama texel. The decoder unwraps a cubemap with +x (game) a quarter of the way across,
 * turning clockwise seen from above as u grows, and up at the top (found on the Storage street cubemap: the
 * storefront due -y of it sits halfway across).
 */
const panoramaDir = (u, v) => {
  const a = (0.25 - u) * 2 * Math.PI, e = (0.5 - v) * Math.PI;
  return [Math.cos(e) * Math.cos(a), Math.cos(e) * Math.sin(a), Math.sin(e)];
};
export const PANORAMA_GLSL = /* glsl */ `
vec2 panoramaUv(vec3 d) {
  d = normalize(d);
  return vec2(0.25 - atan(d.y, d.x) / 6.2831853, 0.5 - asin(clamp(d.z, -1.0, 1.0)) / 3.14159265);
}`;

/**
 * Loads the reflections around a spot (game units): the cubemap of the env_combined_light_probe_volume that holds it
 * (the most inner one), box projected into that volume, as Source 2 Viewer's envmap.slang samples it.
 */
export async function loadReflections(baked, env, reflections = [], spot) {
  if (!baked || !env?.cubemaps?.length || !reflections.length) return false;
  const p = new THREE.Vector3(...spot);
  const inside = reflections.map((r) => {
    const toLocal = angleMatrix(r.angles).setPosition(...r.origin).invert();
    const l = p.clone().applyMatrix4(toLocal);
    const ok = l.x >= r.mins[0] && l.y >= r.mins[1] && l.z >= r.mins[2] && l.x <= r.maxs[0] && l.y <= r.maxs[1] && l.z <= r.maxs[2];
    const size = (r.maxs[0] - r.mins[0]) * (r.maxs[1] - r.mins[1]) * (r.maxs[2] - r.mins[2]);
    return { r, toLocal, ok, size, d: p.distanceTo(new THREE.Vector3(...r.origin)) };
  });
  const pick = inside.filter((x) => x.ok).sort((a, b) => b.r.level - a.r.level || a.size - b.size)[0] || inside.sort((a, b) => a.d - b.d)[0];
  const cube = env.cubemaps.find((c) => c.index === pick.r.index);
  if (!cube) return false;
  const { texture, data } = await halfPanorama(cube.file, cube.width, cube.height, true);
  // the irradiance the cubemap would give, as a linear function of the normal (its luminance's L0 and L1 bands):
  // reflections are scaled by the baked light over this (GetEnvMapNormalization)
  let w = 0, sx = 0, sy = 0, sz = 0, mean = 0;
  const W = cube.width, H = cube.height;
  for (let y = 0; y < H; y += 4) {
    const v = (y + 0.5) / H, solid = Math.cos((0.5 - v) * Math.PI);
    for (let x = 0; x < W; x += 4) {
      const i = (y * W + x) * 4, l = 0.2126 * halfToFloat(data[i]) + 0.7152 * halfToFloat(data[i + 1]) + 0.0722 * halfToFloat(data[i + 2]);
      const [dx, dy, dz] = panoramaDir((x + 0.5) / W, v);
      w += solid; mean += l * solid; sx += l * dx * solid; sy += l * dy * solid; sz += l * dz * solid;
    }
  }
  mean /= w; sx /= w; sy /= w; sz /= w;
  const u = baked.uniforms;
  u.uEnvMap.value?.dispose?.();
  u.uEnvMap.value = texture;
  u.uEnvToLocal.value.copy(pick.toLocal);
  u.uEnvToWorld.value.setFromMatrix4(pick.toLocal.clone().invert());
  u.uEnvBoxMin.value.fromArray(pick.r.mins);
  u.uEnvBoxMax.value.fromArray(pick.r.maxs);
  u.uEnvSH.value.set(2 * Math.PI * sx, 2 * Math.PI * sy, 2 * Math.PI * sz, Math.PI * mean);
  u.uEnvLastMip.value = Math.log2(Math.max(W, H)) - 2;
  u.uHasEnv.value = 1;
  baked.reflection = { index: pick.r.index, origin: pick.r.origin };
  return true;
}

/** The map's sky (env_sky's material), drawn behind everything, in the game's own light units. */
export async function loadSky(baked, sky) {
  if (!sky?.file) return null;
  const { texture } = await halfPanorama(sky.file, sky.width, sky.height, false);
  const tint = sky.tint || [255, 255, 255];
  const mat = new THREE.ShaderMaterial({
    uniforms: {
      uSky: { value: texture }, uFileFromWorld: baked.uniforms.uLmFileFromWorld,
      uSkyScale: { value: new THREE.Color().setRGB(tint[0] / 255, tint[1] / 255, tint[2] / 255, THREE.SRGBColorSpace).multiplyScalar(sky.brightness ?? 1) },
    },
    vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main() {
        vDir = position;
        vec4 p = projectionMatrix * vec4(mat3(viewMatrix) * position, 1.0);
        gl_Position = p.xyww; // on the far plane
      }`,
    fragmentShader: /* glsl */ `
      uniform sampler2D uSky; uniform mat3 uFileFromWorld; uniform vec3 uSkyScale;
      varying vec3 vDir;
      ${PANORAMA_GLSL}
      void main() {
        vec3 f = uFileFromWorld * normalize(vDir);
        vec3 g = vec3(f.z, f.x, f.y);
        gl_FragColor = vec4(texture2D(uSky, panoramaUv(g)).rgb * uSkyScale, 1.0);
      }`,
    side: THREE.BackSide, depthWrite: false, depthTest: true,
  });
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(1, 64, 32), mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = -1000;
  mesh.userData.ownLight = true;
  mesh.name = 'game sky';
  return mesh;
}

/** Source's AngleMatrix: yaw about z, pitch about y, roll about x (degrees). */
function angleMatrix([pitch = 0, yaw = 0, roll = 0]) {
  const d = Math.PI / 180;
  return new THREE.Matrix4().makeRotationZ(yaw * d).multiply(new THREE.Matrix4().makeRotationY(pitch * d)).multiply(new THREE.Matrix4().makeRotationX(roll * d));
}

/** How far a volume's influence is grown beyond its box, in game units (SceneEnvMap.BoundsExtend). */
const BOUNDS_EXTEND = 0.1;
/**
 * The order volumes are blended in (Source 2 Viewer's BlendLightProbeVolumes takes them by priority): the higher
 * indoor/outdoor level first, then the smaller one first.
 */
function volumeOrder(a, b) {
  const size = (v) => (v.maxs[0] - v.mins[0]) * (v.maxs[1] - v.mins[1]) * (v.maxs[2] - v.mins[2]);
  return (b.level || 0) - (a.level || 0) || size(a) - size(b);
}

/** A probe volume's sampling data, as SceneLightProbe.CalculateGpuProbeData builds it. */
function probeVolume(v, width, height, depth) {
  const size = new THREE.Vector3().fromArray(v.maxs).sub(new THREE.Vector3().fromArray(v.mins));
  const fade = v.fade || [0, 0, 0];
  const invEdge = new THREE.Vector4(...[0, 1, 2].map((i) => (fade[i] > 0 ? size.getComponent(i) / fade[i] : 1e9)), 0);
  const extend = new THREE.Vector4(BOUNDS_EXTEND / size.x, BOUNDS_EXTEND / size.y, BOUNDS_EXTEND / size.z, 0);
  const transform = angleMatrix(v.angles).setPosition(...v.origin);
  // world (game units) -> 0..1 across the volume's box
  const toLocal = new THREE.Matrix4().makeScale(1 / size.x, 1 / size.y, 1 / size.z)
    .multiply(new THREE.Matrix4().makeTranslation(-v.mins[0], -v.mins[1], -v.mins[2]))
    .multiply(transform.clone().invert());
  const atlasSize = new THREE.Vector3().fromArray(v.size), atlasOffset = new THREE.Vector3().fromArray(v.atlas);
  const dims = new THREE.Vector3(width, height, depth / 6);
  const depthDivide = new THREE.Vector3(1, 1, 1 / 6);
  const borderMin = new THREE.Vector3(0.5, 0.5, 0.5).multiply(depthDivide).divide(atlasSize);
  const borderMax = atlasSize.clone().subScalar(0.5).multiply(depthDivide).divide(atlasSize);
  return {
    toLocal,
    scale: new THREE.Vector4(...atlasSize.clone().divide(dims).toArray(), 0),
    offset: new THREE.Vector4(...atlasOffset.clone().divide(dims).toArray(), v.level || 0),
    borderMin: new THREE.Vector4(...borderMin.toArray(), 0),
    borderMax: new THREE.Vector4(...borderMax.toArray(), 0),
    invEdge, extend,
  };
}
/** How much of a volume counts at a point (0..1 local coordinates): it fades out toward its box's edges. */
function volumeWeight(v, l) {
  let f = Infinity;
  for (let i = 0; i < 3; i++) {
    const c = l.getComponent(i), e = v.extend.getComponent(i), k = v.invEdge.getComponent(i);
    f = Math.min(f, Math.min(Math.max((c + e) * k, 0), 1), Math.min(Math.max((1 - c + e) * k, 0), 1));
  }
  return f * f * (3 - 2 * f);
}

/** The UV channel that holds the lightmap coordinates: the last extra channel that stays inside the atlas. */
function lightmapChannel(geometry) {
  for (const name of ['uv3', 'uv2', 'uv1']) {
    const a = geometry.getAttribute(name);
    if (!a || a.itemSize !== 2) continue;
    let lo = Infinity, hi = -Infinity, spread = 0;
    for (let i = 0; i < a.count; i++) {
      const u = a.getX(i), v = a.getY(i);
      lo = Math.min(lo, u, v); hi = Math.max(hi, u, v);
      if (i) spread = Math.max(spread, Math.abs(u - a.getX(0)) + Math.abs(v - a.getY(0)));
    }
    if (lo >= -0.001 && hi <= 1.001 && spread > 0) return name;
  }
  return null;
}

/* ---------- shader code ---------- */

const VERT_PARS = /* glsl */ `
#ifdef GAME_LIGHTMAP
attribute vec2 lmUv;
varying vec2 vLmUv;
#endif
varying vec3 vLmNormal;
varying vec3 vLmWorld;
uniform mat3 uLmFileFromWorld;
`;
const VERT_MAIN = /* glsl */ `
#ifdef GAME_LIGHTMAP
vLmUv = lmUv;
#endif
vLmNormal = uLmFileFromWorld * normalize(mat3(modelMatrix) * normal);
vLmWorld = (modelMatrix * vec4(position, 1.0)).xyz;
`;

/** GLSL: probeIrradiance(gamePos, gameNormal), shared by the map's props and decals and by characters. */
export const PROBE_GLSL = /* glsl */ `
uniform highp sampler3D uProbe;
uniform int uVolCount;
uniform mat4 uVolToLocal[${MAX_VOLUMES}];
uniform vec4 uVolScale[${MAX_VOLUMES}];
uniform vec4 uVolOffset[${MAX_VOLUMES}];
uniform vec4 uVolBorderMin[${MAX_VOLUMES}];
uniform vec4 uVolBorderMax[${MAX_VOLUMES}];
uniform vec4 uVolInvEdge[${MAX_VOLUMES}];
uniform vec4 uVolExtend[${MAX_VOLUMES}];
uniform highp sampler3D uProbeShadow;
uniform float uHasProbeShadow;
// the grid's baked shadows where the last probeIrradiance() sampled, blended like the light; w < 0: none
vec4 gProbeShadow = vec4(0.0, 0.0, 0.0, -1.0);
// The ambient cube around a point (game units), seen by a surface facing n (game axes): the volumes there blended
// in priority order, each fading out toward its box's edges and filling what the ones before it left
// (BlendLightProbeVolumes). Without a volume there, the surface is not lit by probes: -1.
vec3 probeIrradiance(vec3 p, vec3 n) {
  vec3 sum = vec3(0.0); vec4 shadow = vec4(0.0); float coverage = 0.0;
  vec3 faces = mix(vec3(0.0, 1.0, 2.0) / 6.0, vec3(3.0, 4.0, 5.0) / 6.0, step(n, vec3(0.0)));
  vec3 n2 = n * n;
  for (int i = 0; i < ${MAX_VOLUMES}; i++) {
    if (i >= uVolCount || coverage > 0.99) break;
    vec3 l = (uVolToLocal[i] * vec4(p, 1.0)).xyz;
    vec3 fromMin = clamp((l + uVolExtend[i].xyz) * uVolInvEdge[i].xyz, 0.0, 1.0);
    vec3 fromMax = clamp((1.0 - l + uVolExtend[i].xyz) * uVolInvEdge[i].xyz, 0.0, 1.0);
    float w = smoothstep(0.0, 1.0, min(min(min(fromMin.x, fromMin.y), fromMin.z), min(min(fromMax.x, fromMax.y), fromMax.z))) * (1.0 - coverage);
    if (w <= 0.0) continue;
    vec3 c = l;
    c.z /= 6.0;
    c = clamp(c, uVolBorderMin[i].xyz, uVolBorderMax[i].xyz);
    c.z *= 6.0;
    c = c * uVolScale[i].xyz + uVolOffset[i].xyz;
    c.z /= 6.0;
    sum += (texture(uProbe, c + vec3(0.0, 0.0, faces.x)).rgb * n2.x
          + texture(uProbe, c + vec3(0.0, 0.0, faces.y)).rgb * n2.y
          + texture(uProbe, c + vec3(0.0, 0.0, faces.z)).rgb * n2.z) * w;
    // the shadows: one slice per probe layer (CalculateProbeShadowCoords)
    if (uHasProbeShadow > 0.5) shadow += texture(uProbeShadow, clamp(l, 0.0, 1.0) * uVolScale[i].xyz + uVolOffset[i].xyz) * w;
    coverage += w;
  }
  if (coverage <= 0.0) { gProbeShadow = vec4(0.0, 0.0, 0.0, -1.0); return vec3(-1.0); }
  gProbeShadow = uHasProbeShadow > 0.5 ? shadow / coverage : vec4(0.0, 0.0, 0.0, -1.0);
  return sum / coverage;
}
// How much of a live light reaches the point last sampled: channel picks the light's baked shadow (1 = lit)
float probeLightVisible(vec4 channel) {
  if (uHasProbeShadow < 0.5 || gProbeShadow.w < 0.0) return 1.0;
  float v = clamp(1.0 - dot(gProbeShadow, channel), 0.0, 1.0);
  return v * v;
}
`;

const FRAG_PARS = /* glsl */ `
#ifdef GAME_LIGHTMAP
varying vec2 vLmUv;
uniform sampler2D uLmDC;
uniform sampler2D uLmLum;
uniform sampler2D uLmShadows;
uniform float uLmFlipDC;
#endif
#ifdef GAME_PROBES
${PROBE_GLSL}
#endif
#ifdef GAME_GLOW
uniform sampler2D uGlowMap;
uniform vec3 uGlowTint;
uniform float uGlowScale;
uniform float uGlowAlbedo;
#endif
varying vec3 vLmNormal;
varying vec3 vLmWorld;
uniform mat4 uLmFileFromWorld4;
uniform mat3 uLmFileFromWorld;
uniform float uLmGain;
// the normal the light falls on, in the file axes: a surface with a normal map sets gNFile (gamesurfaces.js)
vec3 gNFile = vec3(0.0);
vec3 gLitNormal() { return dot(gNFile, gNFile) > 0.25 ? gNFile : normalize(vLmNormal); }
// the file's axes are (game y, game z, game x)
vec3 gameAxes(vec3 f) { return vec3(f.z, f.x, f.y); }
uniform vec3 uMoonDir;
uniform vec3 uMoonColor;
uniform vec4 uMoonChannel;
// lights of things the game spawns (pickups): position in game units with the range in w, and colour
uniform int uPtCount;
uniform vec4 uPtPos[${MAX_POINT_LIGHTS}];
uniform vec3 uPtColor[${MAX_POINT_LIGHTS}];
vec3 pointLights(vec3 p, vec3 n) {
  vec3 sum = vec3(0.0);
  for (int i = 0; i < ${MAX_POINT_LIGHTS}; i++) {
    if (i >= uPtCount) break;
    vec3 d = uPtPos[i].xyz - p;
    float dist = length(d), range = uPtPos[i].w;
    // a particle light (C_OP_RenderStandardLight): half its colour halfway to its range, none at the range
    float fall = clamp(1.0 - dist / range, 0.0, 1.0);
    sum += uPtColor[i] * max(dot(n, d / max(dist, 1e-3)), 0.0) * fall;
  }
  return sum;
}
#ifdef GAME_LIGHTMAP
// Irradiance from the lightmap's second order harmonics toward n (DecodeLightmapSH / EvaluateLightmapSH)
vec3 lightmapSH(vec3 n) {
  vec2 uvDC = vec2(vLmUv.x, mix(vLmUv.y, 1.0 - vLmUv.y, uLmFlipDC));
  vec3 dc = texture2D(uLmDC, uvDC).rgb;
  vec3 packed = texture2D(uLmLum, vLmUv).rgb * 2.0 - 1.0;
  vec3 dir = vec3(-packed.z, -packed.x, packed.y) * 1.7320508;
  vec3 linearTerm = (0.886227 * dc + 1.023328 * dot(dir, n) * dc) / 3.14159265;
  float ratio = length(dir);
  vec3 axis = dir / max(1e-5, ratio);
  vec3 zonalScale = dc * ratio * (0.08 + 0.6 * ratio) * 0.25 * sqrt(5.0 / (16.0 * 3.14159265));
  float c = dot(axis, n);
  return max(vec3(0.0), linearTerm + zonalScale * (3.0 * c * c - 1.0)) * uLmGain;
}
#endif
// the irradiance the surface got (gameLight), kept for the reflections' normalization
vec3 gBakedIrradiance = vec3(0.0);
vec3 gameLight() {
  vec3 n = normalize(gameAxes(gLitNormal()));
  float moonVisible = 1.0;
#ifdef GAME_LIGHTMAP
  vec3 light = lightmapSH(n);
  // the baked shadow of the live light (Deadlock applies the baked visibility twice: GetBarnLightVisibility)
  moonVisible = clamp(1.0 - dot(texture2D(uLmShadows, vLmUv), uMoonChannel), 0.0, 1.0);
  moonVisible *= moonVisible;
#elif defined(GAME_PROBES)
  vec3 p = gameAxes((uLmFileFromWorld4 * vec4(vLmWorld, 1.0)).xyz) / ${SOURCE_UNIT};
  vec3 e = probeIrradiance(p, n);
  if (e.x < 0.0) return vec3(1.0);
  vec3 light = e * uLmGain;
  moonVisible = probeLightVisible(uMoonChannel);
#else
  return vec3(1.0);
#endif
  vec3 at = gameAxes((uLmFileFromWorld4 * vec4(vLmWorld, 1.0)).xyz) / ${SOURCE_UNIT};
  gBakedIrradiance = light;
  return light + uMoonColor * max(dot(n, uMoonDir), 0.0) * moonVisible + pointLights(at, n);
}

// ---- reflections (Source 2 Viewer: envmap.slang, lighting.slang CalculateEnvironmentLighting) ----
uniform float uHasEnv;
uniform sampler2D uEnvMap;
uniform mat4 uEnvToLocal;
uniform mat3 uEnvToWorld;
uniform vec3 uEnvBoxMin;
uniform vec3 uEnvBoxMax;
uniform vec4 uEnvSH;
uniform float uEnvLastMip;
${PANORAMA_GLSL}
vec3 cubemapBox(vec3 localPos, vec3 localR) {
  vec3 a = (uEnvBoxMin - localPos) / localR, b = (uEnvBoxMax - localPos) / localR;
  vec3 far = max(a, b);
  return localPos + localR * abs(min(min(far.x, far.y), far.z));
}
// Karis' fit of the split-sum lookup (the game reads a table: the same curve)
vec3 envBRDF(vec3 f0, float rough, float NoV) {
  vec4 r = rough * vec4(-1.0, -0.0275, -0.572, 0.022) + vec4(1.0, 0.0425, 1.04, -0.04);
  float a004 = min(r.x * r.x, exp2(-9.28 * NoV)) * r.x + r.y;
  vec2 ab = vec2(-1.04, 1.04) * a004 + r.zw;
  return f0 * ab.x + ab.y;
}
// The light a surface reflects: the cubemap (box projected) where it is smooth, the lightmap toward the reflection
// where it is rough (GetLightmapReflection), scaled to the baked light here over the cubemap's own (GetEnvMapNormalization)
vec3 gameReflection(vec3 albedo, float rough, float metal) {
  if (uHasEnv < 0.5) return vec3(0.0);
  vec3 n = normalize(gameAxes(gLitNormal()));
  vec3 pf = (uLmFileFromWorld4 * vec4(vLmWorld, 1.0)).xyz;
  vec3 p = gameAxes(pf) / ${SOURCE_UNIT};
  vec3 v = normalize(gameAxes(uLmFileFromWorld * (cameraPosition - vLmWorld)));
  vec3 R = reflect(-v, n);
  float r2 = rough * rough, smooth1 = clamp(1.0 - r2, 0.0, 1.0);
  vec3 dominant = normalize(mix(n, R, smooth1 * (sqrt(smooth1) + r2)));
  vec3 localPos = (uEnvToLocal * vec4(p, 1.0)).xyz;
  vec3 localR = mat3(uEnvToLocal) * R;
  vec3 hit = cubemapBox(localPos, localR);
  vec3 coords = uEnvToWorld * normalize(mix(normalize(hit), mat3(uEnvToLocal) * n, sqrt(rough)));
  vec3 env = textureLod(uEnvMap, panoramaUv(coords), rough * uEnvLastMip).rgb;
  float envLuma = dot(vec4(n, 1.0), uEnvSH);
#ifdef GAME_LIGHTMAP
  float fromLightmap = mix(clamp(-2.0 + 10.0 * rough, 0.0, 1.0), 0.0, metal);
  vec3 lm = lightmapSH(dominant);
  env = mix(env, lm, fromLightmap);
  envLuma = mix(envLuma, dot(lm, vec3(0.2126, 0.7152, 0.0722)), fromLightmap);
#endif
  float ceiling = mix(1.0, 3.0, clamp((rough - 0.4) / 0.6, 0.0, 1.0));
  float norm = envLuma > 0.0 ? min(dot(gBakedIrradiance, vec3(0.2126, 0.7152, 0.0722)) / envLuma, ceiling) : 1.0;
  vec3 f0 = mix(vec3(0.04), albedo, metal);
  return env * norm * envBRDF(f0, rough, max(dot(n, v), 0.0));
}
`;

/** The glow (self illumination) of a game material, from the settings the decoder keeps in its extras. */
function glowOf(src) {
  const vm = src.userData?.vmat;
  if (!src.emissiveMap || !vm) return null;
  const f = vm.FloatParams || {}, iv = vm.IntParams || {};
  if (!(iv.F_SELF_ILLUM || f.g_flSelfIllumScale1 || f.g_flSelfIllumScale)) return null;
  const scale = f.g_flSelfIllumScale1 ?? f.g_flSelfIllumScale ?? 1;
  const albedo = f.g_flSelfIllumAlbedoFactor1 ?? f.g_flSelfIllumAlbedoFactor ?? 1;
  const t = vm.VectorParams?.g_vSelfIllumTint1 || vm.VectorParams?.g_vSelfIllumTint || [1, 1, 1];
  if (!(scale > 0)) return null;
  return { map: src.emissiveMap, tint: new THREE.Color(t[0], t[1], t[2]).multiply(src.emissive || new THREE.Color(1, 1, 1)), scale, albedo };
}

/** A material that draws a map surface lit by the game's light only (lightmap or probes), plus its own glow. */
function gameMaterial(src, baked, kind) {
  // Valve's layered world shaders are drawn in full (gamesurfaces.js); everything else from its glTF material
  const surf = layeredSurface(src, baked.materialTextures);
  const glow = surf ? null : glowOf(src);
  const m = new THREE.MeshBasicMaterial({
    name: src.name, map: surf ? null : src.map || null, color: surf ? 0xffffff : src.color ? src.color.clone() : 0xffffff,
    transparent: src.transparent, opacity: src.opacity, alphaTest: src.alphaTest, side: src.side,
    // vertex colours are the surface's colour where the model has them (the decoder names blend data differently)
    depthWrite: src.depthWrite, vertexColors: !surf && !!src.vertexColors,
  });
  if (src.transparent) m.polygonOffset = true, m.polygonOffsetFactor = -1, m.polygonOffsetUnits = -4; // decals sit on walls
  m.defines = { [kind === 'lightmap' ? 'GAME_LIGHTMAP' : 'GAME_PROBES']: '' };
  if (glow) m.defines.GAME_GLOW = '';
  if (surf) Object.assign(m.defines, surf.defines, { GAME_SURFACE: '' });
  // roughness and metalness (the decoder's glTF metallic-roughness: green and blue), for the reflections
  const roughMap = src.roughnessMap || src.metalnessMap || null;
  if (!surf && roughMap && src.map) m.defines.GAME_ROUGHMAP = '';
  // the textures only the compiled shader holds: listed so memory care (texmem.js) and unloading can find them
  m.userData.textures = [roughMap, glow?.map, ...Object.values(surf?.uniforms || {}).map((u) => u?.value)].filter((t) => t?.isTexture);
  m.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, baked.uniforms);
    Object.assign(shader.uniforms, { uRoughMap: { value: roughMap }, uRough: { value: src.roughness ?? 1 }, uMetal: { value: src.metalness ?? 0 } });
    if (surf) Object.assign(shader.uniforms, surf.uniforms);
    if (glow) Object.assign(shader.uniforms, { uGlowMap: { value: glow.map }, uGlowTint: { value: glow.tint }, uGlowScale: { value: glow.scale }, uGlowAlbedo: { value: glow.albedo } });
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\n' + VERT_PARS + (surf ? SURFACE_VERT_PARS : ''))
      .replace('#include <uv_vertex>', '#include <uv_vertex>\n' + VERT_MAIN + (surf ? SURFACE_VERT_MAIN : ''));
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\n' + FRAG_PARS + '\nuniform sampler2D uRoughMap; uniform float uRough; uniform float uMetal;\n' + (surf ? surf.frag : ''))
      // the game's vertex colours are stored as sRGB (the decoder copies them as they are)
      .replace('#include <color_fragment>', '#if defined( USE_COLOR )\n  diffuseColor.rgb *= pow(max(vColor.rgb, vec3(0.0)), vec3(2.2));\n#endif\n#ifdef GAME_SURFACE\n  gameSurface();\n  diffuseColor.rgb = gAlbedo;\n#endif')
      .replace('reflectedLight.indirectDiffuse *= diffuseColor.rgb;', `reflectedLight.indirectDiffuse = diffuseColor.rgb * gameLight();
  {
    float rough = uRough, metal = uMetal;
#ifdef GAME_ROUGHMAP
    vec4 rm = texture2D(uRoughMap, vMapUv);
    rough *= rm.g; metal *= rm.b;
#endif
#ifdef GAME_SURFACE
    rough = gRough; metal = gMetal;
    reflectedLight.indirectDiffuse += gIllum; // the surface's own glow (lit windows, signs)
#endif
    reflectedLight.indirectDiffuse = reflectedLight.indirectDiffuse * (1.0 - metal) + gameReflection(diffuseColor.rgb, clamp(rough, 0.02, 1.0), metal) * diffuseColor.a;
  }
#ifdef GAME_GLOW
  #ifdef USE_MAP
  float glowMask = texture2D(uGlowMap, vMapUv).r;
  #else
  float glowMask = 1.0;
  #endif
  reflectedLight.indirectDiffuse += uGlowTint * glowMask * uGlowScale * mix(vec3(1.0), diffuseColor.rgb, uGlowAlbedo);
#endif`);
  };
  m.customProgramCacheKey = () => 'skinshot-game-' + kind + (glow ? '-glow' : '') + (m.defines.GAME_ROUGHMAP !== undefined ? '-rough' : '') + (surf ? '-' + surf.key : '');
  m.userData.baked = kind;
  return m;
}

/**
 * See-through glass the game draws by refracting the picture behind it (cosmic_veil.vfx: the teleporter doors). The
 * refraction keeps the brightness of what is behind (g_vRefractBrightnessAmounts 1), so it is drawn as clear glass,
 * a little darkened.
 */
function veilMaterial(src) {
  const m = new THREE.MeshBasicMaterial({ name: src.name, color: 0x000000, transparent: true, opacity: 0.18, depthWrite: false, side: src.side });
  m.userData.baked = 'veil';
  return m;
}

/** Puts the game's light on every surface of the map. Returns { lightmap, probes } counts. */
export function applyBakedLight(root, baked) {
  const made = new Map();
  const count = { lightmap: 0, probes: 0 };
  root.traverse((o) => {
    if (!o.isMesh || !o.geometry || o.userData.ownLight || o.userData.baked) return;
    const channel = lightmapChannel(o.geometry);
    const kind = channel ? 'lightmap' : baked.probes ? 'probes' : null;
    if (!kind) return;
    if (channel) o.geometry.setAttribute('lmUv', o.geometry.getAttribute(channel));
    if (baked.materialTextures && [].concat(o.material).some((mt) => LAYERED_SHADERS.test(mt.userData?.vmat?.ShaderName || ''))) surfaceAttributes(o.geometry);
    const swap = (mat) => {
      const key = mat.uuid + kind;
      if (!made.has(key)) made.set(key, /cosmic_veil|refract/i.test(mat.userData?.vmat?.ShaderName || '') ? veilMaterial(mat) : gameMaterial(mat, baked, kind));
      return made.get(key);
    };
    o.material = Array.isArray(o.material) ? o.material.map(swap) : swap(o.material);
    o.userData.baked = kind;
    count[kind]++;
  });
  return count;
}

/** Sets the lights of spawned things (pickups): [{ pos: game units, color, range }]. */
export function setPointLights(baked, lights) {
  const u = baked.uniforms, n = Math.min(lights.length, MAX_POINT_LIGHTS);
  u.uPtCount.value = n;
  for (let i = 0; i < n; i++) {
    u.uPtPos.value[i].set(lights[i].pos.x, lights[i].pos.y, lights[i].pos.z, lights[i].range);
    u.uPtColor.value[i].copy(lights[i].color);
  }
  baked.pointLights = lights.slice(0, n);
}

/** Keeps the light's directions right after the map is turned: call with the map's root once it is placed. */
export function updateBakedLightFrame(baked, root) {
  if (!baked) return;
  root.updateWorldMatrix(true, false); // with the map group's new placement above it
  const inv = root.matrixWorld.clone().invert();
  baked.uniforms.uLmFileFromWorld4.value.copy(inv);
  const m = new THREE.Matrix3().setFromMatrix4(root.matrixWorld);
  // remove the scale, then invert the rotation (a rotation's inverse is its transpose)
  const e = m.elements;
  for (let c = 0; c < 3; c++) {
    const l = Math.hypot(e[c * 3], e[c * 3 + 1], e[c * 3 + 2]) || 1;
    e[c * 3] /= l; e[c * 3 + 1] /= l; e[c * 3 + 2] /= l;
  }
  baked.uniforms.uLmFileFromWorld.value.copy(m.transpose());
}

/* ---------- the same light, read on the CPU (to light a character) ---------- */

const halfToFloat = (h) => {
  const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, f = h & 1023;
  return e === 0 ? s * 2 ** -14 * (f / 1024) : e === 31 ? 0 : s * 2 ** (e - 15) * (1 + f / 1024);
};

/** Trilinear sample of a packed grid (texture coordinates 0..1) with `get(x, y, z, channel)`. */
function trilinear(get, W, H, D, c, channels) {
  const fx = Math.min(Math.max(c.x * W - 0.5, 0), W - 1), fy = Math.min(Math.max(c.y * H - 0.5, 0), H - 1), fz = Math.min(Math.max(c.z * D - 0.5, 0), D - 1);
  const x0 = Math.floor(fx), y0 = Math.floor(fy), z0 = Math.floor(fz), x1 = Math.min(x0 + 1, W - 1), y1 = Math.min(y0 + 1, H - 1), z1 = Math.min(z0 + 1, D - 1);
  const tx = fx - x0, ty = fy - y0, tz = fz - z0;
  const out = new Array(channels).fill(0);
  for (const [x, wx] of [[x0, 1 - tx], [x1, tx]]) for (const [y, wy] of [[y0, 1 - ty], [y1, ty]]) for (const [z, wz] of [[z0, 1 - tz], [z1, tz]]) {
    const w = wx * wy * wz;
    if (w) for (let k = 0; k < channels; k++) out[k] += get(x, y, z, k) * w;
  }
  return out;
}

/**
 * The game's light at a point (game units): its ambient cube, the light arriving from +x, +y, +z, -x, -y, -z
 * (game axes, linear, scaled like the map's light), and how much of the sky light (moon) reaches it.
 * Null where no probe volume covers the point.
 */
export function gameLightAt(baked, p) {
  if (!baked?.probeHalf || !baked.volumes.length) return null;
  const { width: W, height: H, depth: D } = baked.probeSize;
  const data = baked.probeHalf, bytes = baked.probeShadowBytes;
  const get = (x, y, z, k) => halfToFloat(data[((z * H + y) * W + x) * 4 + k]);
  const faces = Array.from({ length: 6 }, () => new THREE.Color(0, 0, 0));
  const shadow = [0, 0, 0, 0];
  let coverage = 0;
  // the volumes in priority order, each fading out toward its edges (as probeIrradiance in the shader)
  for (const v of baked.volumes) {
    if (coverage > 0.99) break;
    const local = p.clone().applyMatrix4(v.toLocal);
    const w = volumeWeight(v, local) * (1 - coverage);
    if (w <= 0) continue;
    const c = local.clone();
    c.z /= 6;
    c.clamp(new THREE.Vector3(v.borderMin.x, v.borderMin.y, v.borderMin.z), new THREE.Vector3(v.borderMax.x, v.borderMax.y, v.borderMax.z));
    c.z *= 6;
    c.multiply(new THREE.Vector3(v.scale.x, v.scale.y, v.scale.z)).add(new THREE.Vector3(v.offset.x, v.offset.y, v.offset.z));
    c.z /= 6;
    for (let f = 0; f < 6; f++) {
      const rgb = trilinear(get, W, H, D, new THREE.Vector3(c.x, c.y, c.z + f / 6), 3);
      faces[f].r += rgb[0] * w; faces[f].g += rgb[1] * w; faces[f].b += rgb[2] * w;
    }
    if (bytes) {
      const s = local.clone().clampScalar(0, 1).multiply(new THREE.Vector3(v.scale.x, v.scale.y, v.scale.z)).add(new THREE.Vector3(v.offset.x, v.offset.y, v.offset.z));
      const sh = trilinear((x, y, z, k) => bytes[((z * H + y) * W + x) * 4 + k] / 255, W, H, D / 6, s, 4);
      for (let k = 0; k < 4; k++) shadow[k] += sh[k] * w;
    }
    coverage += w;
  }
  if (coverage <= 0) return null;
  for (const f of faces) f.multiplyScalar(baked.uniforms.uLmGain.value / coverage);
  let moonVisible = 1;
  if (bytes && baked.moon) {
    const ch = baked.moon.channel, sh = shadow.map((x) => x / coverage);
    moonVisible = Math.min(Math.max(1 - (sh[0] * ch.x + sh[1] * ch.y + sh[2] * ch.z + sh[3] * ch.w), 0), 1) ** 2;
  }
  return { faces, moonVisible };
}

/** A direction in game axes, as a direction in the scene's world space (the map is turned to place the character). */
export function worldDirectionOf(baked, gameDir) {
  const file = new THREE.Vector3(gameDir.y, gameDir.z, gameDir.x);
  const toWorld = new THREE.Matrix3().copy(baked.uniforms.uLmFileFromWorld.value).transpose(); // a rotation: the inverse is the transpose
  return file.applyMatrix3(toWorld).normalize();
}

/** A direction in the scene's world space, in game axes. */
export function gameDirectionOf(baked, worldDir) {
  const f = worldDir.clone().applyMatrix3(baked.uniforms.uLmFileFromWorld.value);
  return new THREE.Vector3(f.z, f.x, f.y).normalize();
}

/** A point in game units, in the scene's world space. */
export function worldPositionOf(baked, game) {
  const file = new THREE.Vector3(game.y, game.z, game.x).multiplyScalar(SOURCE_UNIT);
  return file.applyMatrix4(baked.uniforms.uLmFileFromWorld4.value.clone().invert());
}

/** How much of a spawned light (setPointLights) reaches a point (game units), as the map's shader falls it off. */
export function pointLightAt(light, p) {
  return Math.min(Math.max(1 - light.pos.distanceTo(p) / light.range, 0), 1);
}

/** The game position (inches, game axes) of a point in the scene's world space. */
export function gamePositionOf(baked, world) {
  const f = world.clone().applyMatrix4(baked.uniforms.uLmFileFromWorld4.value);
  return new THREE.Vector3(f.z, f.x, f.y).divideScalar(SOURCE_UNIT);
}
