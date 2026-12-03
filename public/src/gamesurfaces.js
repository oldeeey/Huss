// Deadlock's layered world shaders, drawn in full.
//
// The decoder's glTF keeps only the first texture of Valve's layered materials. These are the surfaces as the game
// builds them, ported from Source 2 Viewer's Deadlock shaders (ValveResourceFormat, MIT:
// Renderer/Shaders/citadel/environment_blend|environment_layer|environment_simple|environment_parallax_layered and
// common/surface_environment_layers, planar_projection; the colour matrices from Serialization/VfxEval):
//  - environment_blend: two or three texture layers mixed by the paint stored per vertex (TEXCOORD_4) through each
//    layer's reveal mask, with border tints, a UV overlay and a world-space grime overlay;
//  - environment_layer: one such layer; environment_simple: one texture, roughness/metal/glow painted per vertex;
//  - environment_parallax_layered: windows, a glass layer over a blind and a room at depths behind it, which glow.
// Each gives the surface's albedo, glow, roughness and metalness; the map's baked light (bakedlight.js) lights it.
import * as THREE from 'three';
import { lighten } from './texmem.js';

const UNIT = 0.0254;
const url = (rel) => '/api/dl/c/' + rel.split('/').map(encodeURIComponent).join('/');
const srgbToLinear = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);

/** How bright the windows' rooms glow, per unit of the shader's emissive level (matched to the footage). */
const WINDOW_GLOW = 2;

export const LAYERED_SHADERS = /^environment_(blend|layer|simple|parallax_layered)\.vfx$/;

/* ---------- textures ---------- */

const loader = new THREE.TextureLoader();
const cache = new Map();
const white = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1); white.needsUpdate = true;
const black = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1); black.needsUpdate = true;
/** A decoded texture of the map (base: the map's material texture folder); colour ones are sRGB. avg: called with its average linear colour. */
function texture(base, ref, color, avg, dark = false) {
  if (!ref) return null;
  const key = ref + (color ? '|c' : '');
  let e = cache.get(key);
  if (!e) {
    const t = loader.load(url(base + ref.replace(/\.vtex$/i, '.png')), (tex) => {
      e.loaded = true;
      try {
        const c = document.createElement('canvas'); c.width = c.height = 8;
        const g = c.getContext('2d'); g.drawImage(tex.image, 0, 0, 8, 8);
        const d = g.getImageData(0, 0, 8, 8).data, s = [0, 0, 0];
        for (let i = 0; i < 64; i++) for (let k = 0; k < 3; k++) s[k] += srgbToLinear(d[i * 4 + k] / 255);
        e.average = s.map((x) => x / 64);
      } catch { e.average = [0.5, 0.5, 0.5]; }
      for (const f of e.waiting) f(e.average);
      e.waiting = [];
      lighten(tex); // capped to the map detail; its RAM copy goes once the GPU has it
    }, undefined, () => {
      // a texture the decoder could not write: plain white (black for masks), as when the material has none,
      // instead of an empty texture that draws black
      const c = document.createElement('canvas'); c.width = c.height = 1;
      const g = c.getContext('2d'); g.fillStyle = dark ? '#000' : '#fff'; g.fillRect(0, 0, 1, 1);
      t.image = c; t.needsUpdate = true;
      e.loaded = true; e.average = dark ? [0, 0, 0] : [1, 1, 1];
      for (const f of e.waiting) f(e.average);
      e.waiting = [];
    });
    t.flipY = false; // glTF texture coordinates
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.colorSpace = color ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    t.anisotropy = 8;
    e = { t, loaded: false, average: null, waiting: [] };
    cache.set(key, e);
  }
  if (avg) { if (e.average) avg(e.average); else e.waiting.push(avg); }
  return e.t;
}
/** Frees every layer texture (when the map is unloaded): the next map loads its own, fresh. */
export function clearSurfaceTextures() {
  for (const e of cache.values()) e.t.dispose();
  cache.clear();
}

/* ---------- the colour matrices (VfxEvalFunctions) ---------- */

const LUM = new THREE.Vector3(0.2125, 0.7154, 0.0721).normalize();
// an orthonormal frame with the luminance axis as z
const E3 = LUM.clone(), E1 = new THREE.Vector3(1, 0, 0).sub(LUM.clone().multiplyScalar(LUM.x)).normalize(), E2 = E3.clone().cross(E1);
const toLum = (v) => new THREE.Vector3(v.x * LUM.x, v.y * LUM.y, v.z * LUM.z);
const fromLum = (v) => new THREE.Vector3(v.x / LUM.x, v.y / LUM.y, v.z / LUM.z);
const coords = (v) => new THREE.Vector3(v.dot(E1), v.dot(E2), v.dot(E3));
const back = (p) => E1.clone().multiplyScalar(p.x).add(E2.clone().multiplyScalar(p.y)).add(E3.clone().multiplyScalar(p.z));
/** An affine colour function as a matrix for (M * vec4(rgb, 1)). */
function affine(f) {
  const o = f(new THREE.Vector3(0, 0, 0)), x = f(new THREE.Vector3(1, 0, 0)).sub(o), y = f(new THREE.Vector3(0, 1, 0)).sub(o), z = f(new THREE.Vector3(0, 0, 1)).sub(o);
  return new THREE.Matrix4().set(x.x, y.x, z.x, o.x, x.y, y.y, z.y, o.y, x.z, y.z, z.z, o.z, 0, 0, 0, 1);
}
/** MatrixColorCorrect2: contrast about the texture's average colour, brightness, then saturation about luminance. */
function colorCorrect(csb = [1, 1, 1], offset = [0.5, 0.5, 0.5]) {
  const [C, S, B] = csb, off = new THREE.Vector3(...offset);
  return affine((v) => {
    const c = v.clone().sub(off).multiplyScalar(C).add(off).multiplyScalar(B);
    const p = coords(toLum(c));
    p.x *= S; p.y *= S;
    return fromLum(back(p));
  });
}
/** MatrixColorTint3: the layer's tint, by its mode (0 multiply, 1 recolour keeping luminance, 2 double multiply). */
function colorTint(rgb = [1, 1, 1], mode = 0, strength = 0.85) {
  const lin = new THREE.Vector3(...rgb.slice(0, 3).map(srgbToLinear));
  if (mode === 2) return affine((v) => v.clone().multiply(lin).multiplyScalar(2));
  if (mode !== 1) return affine((v) => v.clone().multiply(lin));
  const max = Math.max(lin.x, lin.y, lin.z), min = Math.min(lin.x, lin.y, lin.z), sat = max === 0 ? 0 : (max - min) / max;
  const gray = coords(toLum(lin)), desat = 1 - sat, satFactor = 1 - sat * sat * strength;
  return affine((v) => {
    const p = coords(toLum(v));
    p.x = (p.x - gray.x) * desat + gray.x;
    p.y = (p.y - gray.y) * desat + gray.y;
    p.z = p.z * satFactor + (1 - satFactor) * gray.z;
    return fromLum(back(p));
  });
}

/* ---------- shader code ---------- */

export const SURFACE_VERT_PARS = /* glsl */ `
attribute vec2 gUv0;
attribute vec2 gUv1;
attribute vec4 gBlend;
attribute vec4 gPaint;
attribute vec4 gTangent;
varying vec2 vG0;
varying vec2 vG1;
varying vec4 vGBlend;
varying vec3 vGPaint;
varying vec3 vGWN;
varying vec4 vGWT;
uniform vec3 uModelTint;
vec3 gSrgbToLinear(vec3 c) { return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(0.04045, c)); }
`;
export const SURFACE_VERT_MAIN = /* glsl */ `
vG0 = gUv0; vG1 = gUv1; vGBlend = gBlend;
// the paint fades toward white by its alpha (environment_vertex)
vGPaint = uModelTint * mix(vec3(1.0), gSrgbToLinear(gPaint.rgb), gPaint.a); // the draw call tint (the decoder keeps it as the base colour) times the paint
vGWN = normalize(mat3(modelMatrix) * normal);
vGWT = vec4(normalize(mat3(modelMatrix) * gTangent.xyz), gTangent.w);
`;

const FRAG_COMMON = /* glsl */ `
varying vec2 vG0;
varying vec2 vG1;
varying vec4 vGBlend;
varying vec3 vGPaint;
varying vec3 vGWN;
varying vec4 vGWT;
// what the surface is: set by gameSurface()
vec3 gAlbedo; vec3 gIllum; float gRough; float gMetal;
float gSat(float x) { return clamp(x, 0.0, 1.0); }
float gLuma(vec3 c) { return dot(c, vec3(0.2125, 0.7154, 0.0721)); }
vec3 gLin(vec3 c) { return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(0.04045, c)); }
vec2 gUvXform(vec2 t, vec4 srt) {
  float s = srt.x; vec2 o = t + srt.zw / ((s == 0.0) ? 1.0 : s);
  float r = radians(srt.y);
  return s * vec2(cos(r) * o.x - sin(r) * o.y, sin(r) * o.x + cos(r) * o.y);
}
float gCB(float v, vec2 c) { return gSat(((v - 0.5) + c.y) * c.x + 0.5); }
// the surface's position and normal in game units and axes (for the world projections)
vec3 gGamePos() { vec3 f = (uLmFileFromWorld4 * vec4(vLmWorld, 1.0)).xyz; return vec3(f.z, f.x, f.y) / ${UNIT}; }
vec3 gGameNormal() { vec3 f = normalize(vLmNormal); return normalize(vec3(f.z, f.x, f.y)); }
ivec3 gMajor(vec3 n) { vec3 a = abs(n); return (a.x > a.y && a.x > a.z) ? ivec3(0, 1, 2) : ((a.y > a.z) ? ivec3(1, 2, 0) : ivec3(2, 0, 1)); }
ivec3 gMinor(vec3 n) { vec3 a = abs(n); return (a.x < a.y && a.x < a.z) ? ivec3(0, 1, 2) : ((a.y < a.z) ? ivec3(1, 2, 0) : ivec3(2, 0, 1)); }
vec2 gPlanar(vec3 p, ivec3 axis) { vec2 q = vec2(p[axis.y], p[axis.z]); if (axis.x == 1) q = q.yx; return vec2(q.x, -q.y); }
vec4 gBiPlanar(sampler2D t, vec3 p, vec3 n, float tiling) {
  ivec3 major = gMajor(n), minor = gMinor(n), median = ivec3(3) - minor - major;
  float inv = 1.0 / ((tiling == 0.0) ? 1.0 : tiling);
  vec4 a = texture2D(t, gPlanar(p, major) * inv), b = texture2D(t, gPlanar(p, median) * inv);
  vec3 an = abs(n);
  vec2 w = clamp((vec2(an[major.x], an[median.x]) - 0.5773) * 2.3657441, 0.0, 1.0);
  w /= max(w.x + w.y, 1e-5);
  return mix(a, b, w.y);
}
vec3 gOverlayFactor(vec3 o, float dc, float bc) {
  vec3 s = o * 2.0 - 1.0;
  vec3 brighten = (vec3(1.0) - pow(max(vec3(1.0) - max(vec3(0.0), s), vec3(1e-9)), vec3(bc))) * bc;
  vec3 darken = (pow(max(vec3(1.0) + min(vec3(0.0), s), vec3(1e-9)), vec3(dc)) - vec3(1.0)) * dc;
  return max(vec3(0.0), brighten + darken + vec3(1.0));
}
float gTintMaskMode(int mode, float m) { return (mode == 0) ? 1.0 : ((mode == 2) ? (1.0 - m) : m); }
struct GLayer { vec3 a; float r; float m; float t; float s; };
// SampleLayer: albedo corrected and tinted (by its tint mask), the vertex paint, roughness, metalness, glow
GLayer gSampleLayer(sampler2D C, sampler2D N, sampler2D P, vec2 uv, mat4 cc, mat4 ct, vec2 rcb, vec2 tcb, vec2 mcb, float siScale, vec4 flags) {
  vec4 color = texture2D(C, uv);
  vec4 nr = texture2D(N, uv);
  vec4 pk = texture2D(P, uv);
  GLayer l;
  l.t = gCB(color.a, tcb);
  l.r = gCB(nr.a, rcb);
  l.m = gCB(pk.g, mcb);
  l.s = pk.r * siScale;
  vec3 corrected = (cc * vec4(color.rgb, 1.0)).rgb;
  vec3 tinted = (ct * vec4(corrected, 1.0)).rgb;
  vec3 albedo = mix(corrected, tinted, flags.x > 0.5 ? l.t : 1.0); // flags: mask colour tint, mask vertex tint, model tint, vertex strength
  float vc = flags.z > 0.5 ? ((flags.y > 0.5 ? l.t : 1.0) * flags.w) : 0.0;
  l.a = mix(albedo, albedo * vGPaint, vc);
  return l;
}
float gRevealThreshold(float reveal, bool invert, float offset, float softness) {
  reveal = invert ? 1.0 - reveal : reveal;
  float half1 = offset * 0.5, mid = 0.5 + half1;
  float remapped = (reveal < 0.5) ? gSat(reveal * 2.0) * mid : gSat((reveal - 0.5) * 2.0) * (0.5 - half1) + mid;
  return gSat(clamp(remapped, 1e-4, 0.9999)) * (1.0 - 2.0 * softness) + softness;
}
vec3 gBorderAmount(float blend, float threshold, vec2 width, vec2 softness, vec3 amount) {
  bool below = blend < threshold;
  float es = below ? softness.x : softness.y;
  float outer = below ? max(1e-4, threshold - width.x) : min(0.9999, threshold + width.y);
  float inner = below ? max(1e-4, threshold - 0.5 * width.x) : min(0.9999, threshold + 0.5 * width.y);
  return amount * smoothstep(mix(inner, outer, es), mix(inner, threshold, es), blend);
}
vec3 gBorderTint(vec3 a, vec4 tint, float amount, int mode) {
  float w = amount * tint.a;
  vec3 c = (mode == 1) ? tint.rgb : gLin(tint.rgb);
  if (mode == 0) return a * mix(vec3(1.0), c, w);
  if (mode == 1) return a * mix(vec3(1.0), c * 1.9921569, w);
  if (mode == 2) return mix(a, c, w);
  return a;
}
float gLayerWeight(float blend, float threshold, float softness) { return (blend >= 1.0) ? 1.0 : smoothstep(-softness, softness, blend - threshold); }
`;

/** environment_blend / environment_layer */
const BLEND_FRAG = /* glsl */ `
uniform sampler2D tC1; uniform sampler2D tN1; uniform sampler2D tP1;
uniform mat4 uCC1; uniform mat4 uCT1; uniform vec4 uSRT1; uniform vec2 uRCB1; uniform vec2 uTCB1; uniform vec2 uMCB1; uniform float uSI1; uniform vec3 uSIT1; uniform vec4 uFlags1; uniform float uBiTile1; uniform float uNS1;
#ifdef G_LAYER2
uniform sampler2D tC2; uniform sampler2D tP2; uniform sampler2D tR2;
uniform mat4 uCC2; uniform mat4 uCT2; uniform vec4 uSRT2; uniform vec2 uRCB2; uniform vec2 uTCB2; uniform vec2 uMCB2; uniform float uSI2; uniform vec3 uSIT2; uniform vec4 uFlags2; uniform float uBiTile2;
uniform vec4 uRevealSRT2; uniform vec4 uReveal2; // offset, softness, invert, use uv2
uniform vec4 uBorder2W; uniform vec4 uBorderTint2; uniform vec2 uBorderAmount2; uniform vec4 uBorderMode2; // width.xy softness.xy | tint | amounts | mode, on, roughness, roughness strength
#endif
#ifdef G_LAYER3
uniform sampler2D tC3; uniform sampler2D tP3; uniform sampler2D tR3;
uniform mat4 uCC3; uniform mat4 uCT3; uniform vec4 uSRT3; uniform vec2 uRCB3; uniform vec2 uTCB3; uniform vec2 uMCB3; uniform float uSI3; uniform vec3 uSIT3; uniform vec4 uFlags3; uniform float uBiTile3;
uniform vec4 uRevealSRT3; uniform vec4 uReveal3;
uniform vec4 uBorder3W; uniform vec4 uBorderTint3; uniform vec3 uBorderAmount3; uniform vec4 uBorderMode3;
#endif
#ifdef G_UV_OVERLAY
uniform sampler2D tCO; uniform sampler2D tRO;
uniform vec4 uOverlaySRT; uniform vec4 uOverlay; // darkness contrast, brightness contrast, use uv2, reveal invert
uniform vec3 uOverlayStrength; uniform vec3 uOverlayMask; uniform float uRevealOverlayStrength;
#endif
#ifdef G_WORLD_OVERLAY
uniform sampler2D tWO;
uniform vec4 uWorldOverlay; // tiling, brightness contrast, darkness contrast
uniform vec3 uWorldOverlayStrength; uniform vec3 uWorldOverlayMask;
#endif
vec2 gLayerUv(vec2 t, vec4 srt, float biTile) {
  if (biTile > 0.0) { vec3 n = gGameNormal(); return gPlanar(gGamePos(), gMajor(n)) / biTile; }
  return gUvXform(t, srt);
}
void gameSurface() {
  vec2 t = vG0;
  GLayer l1 = gSampleLayer(tC1, tN1, tP1, gLayerUv(t, uSRT1, uBiTile1), uCC1, uCT1, uRCB1, uTCB1, uMCB1, uSI1, uFlags1);
  vec3 il1 = l1.a * l1.s * uSIT1;
  GLayer res = l1; vec3 illum = il1;
#ifdef G_LAYER2
  float blend2 = vGBlend.x, blend3 = 0.0;
  #ifdef G_LAYER3
  blend3 = vGBlend.y;
  blend2 = (blend3 < 1.0) ? blend2 : 0.0;
  blend3 = (blend3 > 1e-5) ? blend3 : 0.0;
  #endif
  blend2 = (blend2 > 1e-5) ? blend2 : 0.0;
  #ifdef G_UV_OVERLAY
  vec2 ouv = gUvXform(uOverlay.z > 0.5 ? vG1 : t, uOverlaySRT);
  float ro = texture2D(tRO, ouv).r; ro = uOverlay.w > 0.5 ? 1.0 - ro : ro;
  blend2 = gSat(blend2 + ro * uRevealOverlayStrength);
  #endif
  GLayer l2 = gSampleLayer(tC2, tN1, tP2, gLayerUv(t, uSRT2, uBiTile2), uCC2, uCT2, uRCB2, uTCB2, uMCB2, uSI2, uFlags2);
  vec3 il2 = l2.a * l2.s * uSIT2;
  float th2 = gRevealThreshold(texture2D(tR2, gUvXform(uReveal2.w > 0.5 ? vG1 : t, uRevealSRT2)).r, uReveal2.z > 0.5, uReveal2.x, uReveal2.y);
  if (uBorderMode2.y > 0.5 && blend2 > 0.0) {
    vec3 am = gBorderAmount(blend2, th2, uBorder2W.xy, uBorder2W.zw, vec3(uBorderAmount2, 0.0));
    l1.a = gBorderTint(l1.a, uBorderTint2, am.x, int(uBorderMode2.x)); l1.r = mix(l1.r, uBorderMode2.z, uBorderMode2.w * am.x);
    l2.a = gBorderTint(l2.a, uBorderTint2, am.y, int(uBorderMode2.x)); l2.r = mix(l2.r, uBorderMode2.z, uBorderMode2.w * am.y);
  }
  #ifdef G_LAYER3
  GLayer l3 = gSampleLayer(tC3, tN1, tP3, gLayerUv(t, uSRT3, uBiTile3), uCC3, uCT3, uRCB3, uTCB3, uMCB3, uSI3, uFlags3);
  vec3 il3 = l3.a * l3.s * uSIT3;
  float th3 = gRevealThreshold(texture2D(tR3, gUvXform(uReveal3.w > 0.5 ? vG1 : t, uRevealSRT3)).r, uReveal3.z > 0.5, uReveal3.x, uReveal3.y);
  if (uBorderMode3.y > 0.5 && blend3 > 0.0) {
    vec3 am = gBorderAmount(blend3, th3, uBorder3W.xy, uBorder3W.zw, uBorderAmount3);
    l1.a = gBorderTint(l1.a, uBorderTint3, am.x, int(uBorderMode3.x));
    l2.a = gBorderTint(l2.a, uBorderTint3, am.y, int(uBorderMode3.x));
    l3.a = gBorderTint(l3.a, uBorderTint3, am.z, int(uBorderMode3.x));
  }
  #endif
  #ifdef G_WORLD_OVERLAY
  {
    vec3 f = gOverlayFactor(gBiPlanar(tWO, gGamePos(), gGameNormal(), uWorldOverlay.x).rgb, uWorldOverlay.z, uWorldOverlay.y);
    l1.a = mix(l1.a, l1.a * f, gTintMaskMode(int(uWorldOverlayMask.x), l1.t) * uWorldOverlayStrength.x);
    l2.a = mix(l2.a, l2.a * f, gTintMaskMode(int(uWorldOverlayMask.y), l2.t) * uWorldOverlayStrength.y);
    #ifdef G_LAYER3
    l3.a = mix(l3.a, l3.a * f, gTintMaskMode(int(uWorldOverlayMask.z), l3.t) * uWorldOverlayStrength.z);
    #endif
  }
  #endif
  #ifdef G_UV_OVERLAY
  {
    vec3 f = gOverlayFactor(texture2D(tCO, ouv).rgb, uOverlay.x, uOverlay.y);
    l1.a = mix(l1.a, l1.a * f, gTintMaskMode(int(uOverlayMask.x), l1.t) * uOverlayStrength.x);
    l2.a = mix(l2.a, l2.a * f, gTintMaskMode(int(uOverlayMask.y), l2.t) * uOverlayStrength.y);
    #ifdef G_LAYER3
    l3.a = mix(l3.a, l3.a * f, gTintMaskMode(int(uOverlayMask.z), l3.t) * uOverlayStrength.z);
    #endif
  }
  #endif
  res = l1; illum = il1;
  float w2 = gLayerWeight(blend2, th2, uReveal2.y);
  res.a = mix(res.a, l2.a, w2); res.r = mix(res.r, l2.r, w2); res.m = mix(res.m, l2.m, w2); illum = mix(illum, il2, w2);
  #ifdef G_LAYER3
  float w3 = gLayerWeight(blend3, th3, uReveal3.y);
  res.a = mix(res.a, l3.a, w3); res.r = mix(res.r, l3.r, w3); res.m = mix(res.m, l3.m, w3); illum = mix(illum, il3, w3);
  #endif
#endif
  gAlbedo = res.a; gIllum = illum; gRough = res.r; gMetal = res.m;
  // the light falls on the first layer's normal map (fading out where another layer covers it)
  if (uBiTile1 <= 0.0) {
    vec3 nt = texture2D(tN1, gLayerUv(t, uSRT1, uBiTile1)).rgb * 2.0 - 1.0;
    nt.xy *= uNS1;
    vec3 N = normalize(vGWN), T = normalize(vGWT.xyz - N * dot(vGWT.xyz, N)), B = cross(N, T) * (vGWT.w < 0.0 ? -1.0 : 1.0);
    vec3 nw = normalize(T * nt.x + B * nt.y + N * max(nt.z, 1e-3));
#ifdef G_LAYER2
    nw = normalize(mix(nw, N, w2));
#endif
    gNFile = normalize(uLmFileFromWorld * nw);
  }
}
`;

/** environment_simple */
const SIMPLE_FRAG = /* glsl */ `
uniform sampler2D tC1;
void gameSurface() {
  vec4 c = texture2D(tC1, vG0);
  gAlbedo = mix(c.rgb, c.rgb * vGPaint, c.a);
  gIllum = gAlbedo * vGBlend.z;
  gMetal = vGBlend.y; gRough = vGBlend.x;
}
`;

/** environment_parallax_layered: a window, its blind and the room behind it at depths */
const PARALLAX_FRAG = /* glsl */ `
uniform sampler2D tC1; uniform sampler2D tN1; uniform sampler2D tM1;
uniform sampler2D tC2; uniform sampler2D tM2; uniform sampler2D tC3; uniform sampler2D tRO;
uniform mat4 uCC1; uniform mat4 uCC2; uniform mat4 uCC3;
uniform vec3 uVCS; // vertex colour strength of the three layers
uniform vec4 uP2; // layer 2 offset, view angle limit, emissive level, use uv2
uniform vec4 uP3; // layer 3 offset, view angle limit, emissive level, use uv2
uniform vec4 uPRO; // reflection occlusion offset, limit, use uv2, layer 2 shading blend strength
uniform vec3 uET2; uniform vec3 uET3; uniform float uGlowGain;
vec3 gLayerAlbedo(vec3 c, mat4 cc, float vcs) { vec3 k = (cc * vec4(c, 1.0)).rgb; return mix(k, k * vGPaint, vcs); }
void gameSurface() {
  vec2 t = vG0;
  vec3 N = normalize(vGWN);
  vec3 V = normalize(cameraPosition - vLmWorld);
  vec3 T = normalize(vGWT.xyz - N * dot(vGWT.xyz, N));
  vec3 B = cross(N, T) * (vGWT.w < 0.0 ? -1.0 : 1.0);
  float invDepth = 1.0 / max(dot(V, N), 1e-3);
  // the tangent frame of the second UV set, from its derivatives (GetDerivedMapping)
  vec3 dpx = dFdx(vLmWorld), dpy = dFdy(vLmWorld);
  vec3 sx = dpx - N * dot(dpx, N), sy = dpy - N * dot(dpy, N);
  float hand = (dot(dpy, cross(N, dpx)) < 0.0) ? -1.0 : 1.0;
  vec2 tdx = dFdx(vG1), tdy = dFdy(vG1);
  float area = dot(tdx, vec2(tdy.y, -tdx.y * 0.0 - tdy.x));
  area = dot(tdx, vec2(tdy.y, -tdy.x));
  float wind = (area < 0.0) ? -1.0 : 1.0;
  vec2 proj = vec2(tdy.y, -tdx.y) * wind;
  vec3 T2 = sx * proj.x + sy * proj.y; if (abs(area) > 0.0) T2 = normalize(T2);
  vec3 B2 = cross(N, T2) * (wind * hand);
  vec2 vts = vec2(dot(V, T), dot(V, B));
  vec2 vts2 = vec2(dot(V, T2), dot(V, B2));
  float d2 = (uP2.x / 1024.0) * invDepth, d3 = (uP3.x / 1024.0) * invDepth, dro = (uPRO.x / 1024.0) * invDepth;
  vec2 uv2, uv3, uvro;
  if (uP2.w > 0.5) { vts2 = clamp(vts2, -vec2(uP2.y), vec2(uP2.y)); uv2 = vG1 - vts2 * d2; } else uv2 = t - clamp(vts, -vec2(uP2.y), vec2(uP2.y)) * d2;
  if (uP3.w > 0.5) { vts2 = clamp(vts2, -vec2(uP3.y), vec2(uP3.y)); uv3 = vG1 - vts2 * d3; } else uv3 = t - clamp(vts, -vec2(uP3.y), vec2(uP3.y)) * d3;
  if (uPRO.z > 0.5) uvro = vG1 - clamp(vts2, -vec2(uPRO.y), vec2(uPRO.y)) * dro; else uvro = t - max(min(vts, vec2(uP3.y)), -vec2(uPRO.y)) * dro;
  vec4 c1 = texture2D(tC1, t), c2 = texture2D(tC2, uv2), c3 = texture2D(tC3, uv3);
  float m1 = texture2D(tM1, t).r, m2 = texture2D(tM2, uv2).r;
  vec3 a1 = gLayerAlbedo(c1.rgb, uCC1, uVCS.x), a2 = gLayerAlbedo(c2.rgb, uCC2, uVCS.y), a3 = gLayerAlbedo(c3.rgb, uCC3, uVCS.z);
  vec3 albedo = mix(mix(a3, a2, m2), a1, m1);
  float behind1 = 1.0 - m1, behind2 = 1.0 - m2, vis3 = behind1 * behind2;
  vec3 et2 = exp2(uP2.z) * uET2, et3 = exp2(uP3.z) * uET3;
  float e2 = uP2.z * c2.a * behind1 * gLuma(et2);
  float e3 = uP3.z * c3.a * behind2 * gLuma(et3);
  albedo = mix(albedo, et2 * albedo, (1.0 - vis3) * gSat(e2));
  albedo = mix(albedo, et3 * albedo, vis3 * gSat(e3));
  float selfIllum = mix(behind1 * e2, e3, vis3);
  gAlbedo = albedo; gIllum = albedo * selfIllum * uGlowGain;
  float reflective = step(texture2D(tRO, uvro).r, 0.5);
  float r1 = mix(1.0, texture2D(tN1, t).a, reflective);
  gRough = mix(r1, 1.0, behind1 * uPRO.w);
  gMetal = 0.0;
}
`;

/* ---------- materials ---------- */

/**
 * The surface code and uniforms for a map material, or null when it is not one of the layered shaders.
 * base: the map's material texture folder (prepareMap's materialTextures).
 */
export function layeredSurface(src, base) {
  const vm = src.userData?.vmat;
  if (!vm || !base || !LAYERED_SHADERS.test(vm.ShaderName || '')) return null;
  const I = vm.IntParams || {}, F = vm.FloatParams || {}, V = vm.VectorParams || {}, T = vm.TextureParams || {};
  const i = (k, d) => (I[k] ?? d), f = (k, d) => (F[k] ?? I[k] ?? d), v = (k, d) => (V[k] ?? d);
  const dark = (k) => k.includes('Packed') || k.includes('Reveal') || k.includes('Mask');
  const tex = (k, color, avg) => texture(base, T[k], color, avg, dark(k)) || (dark(k) ? black : white);
  // the draw call tint of the mesh, which the decoder writes as the glTF base colour (linear)
  const u = { uModelTint: { value: src.color ? new THREE.Vector3(src.color.r, src.color.g, src.color.b) : new THREE.Vector3(1, 1, 1) } }, defines = {};
  const correctFor = (n, colorKey) => {
    const m = { value: colorCorrect(v('g_vAlbedoContrastSaturationBrightness' + n, [1, 1, 1])) };
    tex(colorKey, true, (avg) => { m.value.copy(colorCorrect(v('g_vAlbedoContrastSaturationBrightness' + n, [1, 1, 1]), avg)); });
    return m;
  };
  const shader = vm.ShaderName;
  let frag;
  if (/simple/.test(shader)) {
    frag = SIMPLE_FRAG;
    u.tC1 = { value: tex('g_tColor', true) };
  } else if (/parallax/.test(shader)) {
    frag = PARALLAX_FRAG;
    Object.assign(u, {
      tC1: { value: tex('g_tColor', true) }, tN1: { value: tex('g_tNormalRoughness') }, tM1: { value: tex('g_tMask') },
      tC2: { value: tex('g_tColor2', true) }, tM2: { value: tex('g_tMask2') }, tC3: { value: tex('g_tColor3', true) },
      tRO: { value: tex('g_tReflectionOcclusionMask') },
      uCC1: correctFor('1', 'g_tColor'), uCC2: correctFor('2', 'g_tColor2'), uCC3: correctFor('3', 'g_tColor3'),
      uVCS: { value: new THREE.Vector3(f('g_fVertexColorStrength1', 1), f('g_fVertexColorStrength2', 1), f('g_fVertexColorStrength3', 1)) },
      uP2: { value: new THREE.Vector4(f('g_flLayer2Offset', 0), f('g_flParallaxViewAngleLimit2', 0.5), f('g_flEmissiveLevel2', 0), i('g_bLayer2UseSecondaryUV', 0)) },
      uP3: { value: new THREE.Vector4(f('g_flLayer3Offset', 0), f('g_flParallaxViewAngleLimit3', 0.5), f('g_flEmissiveLevel3', 0), i('g_bLayer3UseSecondaryUV', 0)) },
      uPRO: { value: new THREE.Vector4(f('g_flReflectionOcclusionOffset', 0), f('g_flReflectionOcclusionViewAngleLimit', 0.5), i('g_bReflectionOcclusionUseSecondaryUV', 0), f('g_bLayer2ShadingBlendStrength', 1)) },
      uGlowGain: { value: WINDOW_GLOW },
      uET2: { value: new THREE.Vector3(...v('g_vEmissiveTint2', [1, 1, 1]).slice(0, 3).map(srgbToLinear)) },
      uET3: { value: new THREE.Vector3(...v('g_vEmissiveTint3', [1, 1, 1]).slice(0, 3).map(srgbToLinear)) },
    });
  } else {
    // environment_blend (2 or 3 layers) or environment_layer (1)
    frag = BLEND_FRAG;
    const blend = /blend/.test(shader);
    const layerCount = blend ? (i('F_LAYER_COUNT', 0) === 1 ? 3 : 2) : 1;
    const layer = (n) => {
      const srt = v('g_vScaleRotationTranslation' + n, [1, 0, 0, 0]);
      u['tC' + n] = { value: tex('g_tColor' + n, true) };
      u['tP' + n] = { value: tex('g_tPacked' + n) };
      if (n === 1) u['tN' + n] = { value: tex('g_tNormalRoughness' + n) };
      u['uCC' + n] = correctFor(n, 'g_tColor' + n);
      u['uCT' + n] = { value: colorTint(v('g_vColorTint' + n, [1, 1, 1]), i('g_nTextureColorTintMode' + n, 0)) };
      u['uSRT' + n] = { value: new THREE.Vector4(...[0, 1, 2, 3].map((k) => srt[k] ?? (k === 0 ? 1 : 0))) };
      const cb = (k) => { const x = v(k + n, [1, 0]); return new THREE.Vector2(x[0], x[1]); };
      u['uRCB' + n] = { value: cb('g_vLayerRoughnessContrastBrightness') };
      u['uTCB' + n] = { value: cb('g_vLayerTintMaskContrastBrightness') };
      u['uMCB' + n] = { value: cb('g_vLayerMetalnessContrastBrightness') };
      u['uSI' + n] = { value: f('g_fLayerSelfIllumScale' + n, 1) };
      if (n === 1) u.uNS1 = { value: f('g_fLayerNormalStrength1', 1) };
      u['uSIT' + n] = { value: new THREE.Vector3(...v('g_vLayerSelfIllumTint' + n, [1, 1, 1]).slice(0, 3)) };
      u['uFlags' + n] = { value: new THREE.Vector4(i('g_bMaskColorTint' + n, 1), i('g_bMaskVertexColorTint' + n, 1), i('g_bModelTint' + n, 1), f('g_fVertexColorStrength' + n, 1)) };
      u['uBiTile' + n] = { value: i('F_LAYER' + n + '_BIPLANAR', 0) ? f('g_flBiPlanarTiling' + n, f('g_flBiPlanarTiling', 196)) : 0 };
      if (n > 1) {
        const rs = v('g_vRevealScaleRotationTranslation' + n, [1, 0, 0, 0]);
        u['tR' + n] = { value: tex('g_tRevealMask' + n) };
        u['uRevealSRT' + n] = { value: new THREE.Vector4(rs[0] ?? 1, rs[1] ?? 0, rs[2] ?? 0, rs[3] ?? 0) };
        u['uReveal' + n] = { value: new THREE.Vector4(f('g_flRevealOffset' + n, 0), f('g_flRevealSoftness' + n, 0.125), i('g_bRevealInvert' + n, 0), i('g_bRevealUseSecondaryUv' + n, 0)) };
        const bw = v('g_vBorderWidth' + n, [0.125, 0.125]), bs = v('g_vBorderSoftness' + n, [0.5, 0.5]), ba = v('g_vBorderLayerAmount' + n, [1, 1, 1]);
        u['uBorder' + n + 'W'] = { value: new THREE.Vector4(bw[0], bw[1], bs[0], bs[1]) };
        u['uBorderTint' + n] = { value: new THREE.Vector4(...v('g_vBorderTint' + n, [0.5, 0.5, 0.5, 1]).concat([1]).slice(0, 4)) };
        u['uBorderAmount' + n] = { value: n === 2 ? new THREE.Vector2(ba[0] ?? 1, ba[1] ?? 1) : new THREE.Vector3(ba[0] ?? 1, ba[1] ?? 1, ba[2] ?? 1) };
        u['uBorderMode' + n] = { value: new THREE.Vector4(i('g_nBorderBlendMode' + n, 0), i('g_bBorderEffects' + n, 0), f('g_flBorderRoughness' + n, 0.5), f('g_flBorderRoughnessStrength' + n, 0)) };
      }
    };
    layer(1);
    if (layerCount >= 2) { defines.G_LAYER2 = ''; layer(2); }
    if (layerCount >= 3) { defines.G_LAYER3 = ''; layer(3); }
    if (layerCount >= 2 && i('F_UV_OVERLAY', 0) === 1) {
      defines.G_UV_OVERLAY = '';
      const o = v('g_vOverlayScaleRotationTranslation', [1, 0, 0, 0]);
      Object.assign(u, {
        tCO: { value: tex('g_tColorOverlay', true) }, tRO: { value: tex('g_tRevealOverlay') },
        uOverlaySRT: { value: new THREE.Vector4(o[0] ?? 1, o[1] ?? 0, o[2] ?? 0, o[3] ?? 0) },
        uOverlay: { value: new THREE.Vector4(f('g_flOverlayDarknessContrast', 1), f('g_flOverlayBrightnessContrast', 1), i('g_bUseSecondaryUvForOverlay', 1), i('g_bRevealOverlayInvert2', 0)) },
        uOverlayStrength: { value: new THREE.Vector3(f('g_flOverlayStrength1', 1), f('g_flOverlayStrength2', 1), f('g_flOverlayStrength3', 1)) },
        uOverlayMask: { value: new THREE.Vector3(i('g_nOverlayTintMask1', 0), i('g_nOverlayTintMask2', 0), i('g_nOverlayTintMask3', 0)) },
        uRevealOverlayStrength: { value: f('g_flRevealOverlayStrength2', 1) },
      });
    }
    if (i('F_WORLD_OVERLAY', 0) > 0 && T.g_tColorWorldOverlay) {
      defines.G_WORLD_OVERLAY = '';
      Object.assign(u, {
        tWO: { value: tex('g_tColorWorldOverlay', true) },
        uWorldOverlay: { value: new THREE.Vector4(f('g_flWorldOverlayTiling', 512), f('g_flWorldOverlayBrightnessContrast', 1), f('g_flWorldOverlayDarknessContrast', 1), 0) },
        uWorldOverlayStrength: { value: new THREE.Vector3(f('g_flWorldOverlayStrength1', 1), f('g_flWorldOverlayStrength2', 1), f('g_flWorldOverlayStrength3', 1)) },
        uWorldOverlayMask: { value: new THREE.Vector3(i('g_nWorldOverlayTintMask1', 1), i('g_nWorldOverlayTintMask2', 1), i('g_nWorldOverlayTintMask3', 1)) },
      });
    }
  }
  return { uniforms: u, defines, frag: FRAG_COMMON + frag, key: shader + Object.keys(defines).join('') };
}

/** Gives a mesh the vertex streams the surfaces read, under their own names (filled in where the mesh has none). */
// Constant streams for meshes without blend paint, vertex colour or tangents: one shared attribute per value, as long
// as the biggest mesh, instead of a new array per mesh (that was ~0.5 GB in RAM and as much again on the GPU for the
// Tutorial map). WebGL reads only as many entries as the mesh has vertices, so a longer stream is fine.
const fillers = new Map();
function sharedFill(n, size, values) {
  const key = size + ':' + values.join(',');
  let f = fillers.get(key);
  if (!f || f.count < n) {
    const len = Math.max(n, f ? f.count * 2 : 65536), a = new Float32Array(len * size);
    for (let k = 0; k < len; k++) a.set(values, k * size);
    f = new THREE.BufferAttribute(a, size);
    f.userData = { shared: true };
    fillers.set(key, f);
  }
  return f;
}
/** Lets go of the shared constant streams (with the map). */
export function clearSurfaceFillers() { fillers.clear(); }
export function surfaceAttributes(geometry) {
  const n = geometry.getAttribute('position').count;
  const fill = (size, values) => sharedFill(n, size, values);
  const uv0 = geometry.getAttribute('uv');
  geometry.setAttribute('gUv0', uv0 || fill(2, [0, 0]));
  geometry.setAttribute('gUv1', geometry.getAttribute('uv1') || uv0 || fill(2, [0, 0]));
  geometry.setAttribute('gBlend', geometry.getAttribute('_texcoord_4') || fill(4, [0, 0, 0, 0]));
  const color = geometry.getAttribute('color');
  geometry.setAttribute('gPaint', color && color.itemSize === 4 ? color : color ? color : fill(4, [1, 1, 1, 0]));
  geometry.setAttribute('gTangent', geometry.getAttribute('tangent') || fill(4, [1, 0, 0, 1]));
}
