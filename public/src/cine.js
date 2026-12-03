// The cinematic renderer.
// It renders the character only, on a transparent background. Instead of faking things in a
// post effect, every picture is built from many renders and averaged. Each render looks through
// a different point of a virtual lens (true depth of field), with the key light at a different
// spot (soft shadows) and with sky light from a different direction (soft light all around
// that is naturally blocked in creases: ambient occlusion).
import * as THREE from 'three';
import { lookUniforms } from './character.js';

const PI = Math.PI;
const DEG = PI / 180;

/* ------------------------------------------------------------------ shaders */

const FS_VERT = /* glsl */`varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`;

const ACCUM_FRAG = /* glsl */`
uniform sampler2D tSrc; uniform float uMax; varying vec2 vUv;
void main(){
  vec4 c = texture2D(tSrc, vUv);
  if (any(isnan(c)) || any(isinf(c))) c = vec4(0.0);
  gl_FragColor = clamp(c, 0.0, uMax);
}`;

// Average of the accumulated samples (premultiplied colour + coverage).
const RESOLVE_FRAG = /* glsl */`
uniform sampler2D tAccum; uniform float uInvCount; varying vec2 vUv;
void main(){ gl_FragColor = texture2D(tAccum, vUv) * uInvCount; }`;

// Lens blur for the background. The map is rendered once, sharp, with its depth; every pixel is
// then spread over the disc a real lens would smear it into at that distance.
const ENV_COMMON = /* glsl */`
uniform sampler2D tDepth; uniform vec2 uTexel; uniform float uNear; uniform float uFar; uniform float uFocus; uniform float uK; uniform float uMaxR;
varying vec2 vUv;
float cocAt(vec2 uv){
  float z = texture2D(tDepth, uv).x * 2.0 - 1.0;
  float d = 2.0 * uNear * uFar / (uFar + uNear - z * (uFar - uNear));
  return min(uMaxR, uK * abs(1.0 / uFocus - 1.0 / d));
}
float ign(vec2 p){ return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }`;

const ENV_BLUR_FRAG = ENV_COMMON + /* glsl */`
uniform sampler2D tColor; uniform float uTaps;
void main(){
  float r0 = cocAt(vUv);
  vec3 center = texture2D(tColor, vUv).rgb;
  if (r0 < 0.5) { gl_FragColor = vec4(center, 1.0); return; }
  float rot = ign(gl_FragCoord.xy) * 6.2831853;
  vec3 acc = center; float wsum = 1.0;
  for (int i = 0; i < 96; i++) {
    if (float(i) >= uTaps) break;
    float fi = float(i) + 0.5;
    float rr = sqrt(fi / uTaps) * r0;
    float a = fi * 2.39996323 + rot;
    vec2 uv = vUv + vec2(cos(a), sin(a)) * rr * uTexel;
    // a neighbour only reaches this pixel if its own blur disc is wide enough
    float w = clamp(cocAt(uv) - rr + 1.0, 0.0, 1.0);
    acc += min(texture2D(tColor, uv).rgb, vec3(32.0)) * w; wsum += w;
  }
  gl_FragColor = vec4(acc / wsum, 1.0);
}`;

// A small second pass that turns the sampling noise of the first one into a smooth blur.
const ENV_SMOOTH_FRAG = ENV_COMMON + /* glsl */`
uniform sampler2D tColor;
void main(){
  float r = min(cocAt(vUv) * 0.22, 3.0);
  vec3 acc = texture2D(tColor, vUv).rgb;
  if (r < 0.3) { gl_FragColor = vec4(acc, 1.0); return; }
  float rot = ign(gl_FragCoord.yx + 7.0) * 6.2831853;
  for (int i = 0; i < 12; i++) {
    float a = float(i) * 0.5235988 + rot;
    float rr = (i % 2 == 0) ? r : r * 0.5;
    acc += texture2D(tColor, vUv + vec2(cos(a), sin(a)) * rr * uTexel).rgb;
  }
  gl_FragColor = vec4(acc / 13.0, 1.0);
}`;

const BLOOM_PRE_FRAG = /* glsl */`
uniform sampler2D tSrc; uniform float uThreshold; varying vec2 vUv;
void main(){
  vec3 c = min(texture2D(tSrc, vUv).rgb, vec3(64.0));
  float br = max(c.r, max(c.g, c.b));
  float knee = 0.5 * uThreshold + 1e-3;
  float soft = clamp(br - uThreshold + knee, 0.0, 2.0 * knee);
  soft = soft * soft / (4.0 * knee);
  gl_FragColor = vec4(c * max(soft, br - uThreshold) / max(br, 1e-4), 1.0);
}`;

// The game's bloom threshold (CBloomLayer): a soft step from threshold - width to threshold + width on the exposed
// brightness. Deadlock's width is 0.999 around 1.0, so nearly all of the picture feeds a little of it.
const GAME_BLOOM_PRE_FRAG = /* glsl */`
uniform sampler2D tSrc; uniform float uExposure; uniform float uThreshold; uniform float uWidth; varying vec2 vUv;
void main(){
  vec3 c = min(texture2D(tSrc, vUv).rgb, vec3(64.0));
  float lum = dot(c * uExposure, vec3(0.2126, 0.7152, 0.0722));
  gl_FragColor = vec4(c * smoothstep(uThreshold - uWidth, uThreshold + uWidth, lum), 1.0);
}`;

const DOWN_FRAG = /* glsl */`
uniform sampler2D tSrc; uniform vec2 uTexel; varying vec2 vUv;
vec4 T(float x, float y){ return texture2D(tSrc, vUv + uTexel * vec2(x, y)); }
void main(){
  gl_FragColor = T(0.,0.) * 0.125
    + (T(-2.,2.) + T(2.,2.) + T(-2.,-2.) + T(2.,-2.)) * 0.03125
    + (T(0.,2.) + T(-2.,0.) + T(2.,0.) + T(0.,-2.)) * 0.0625
    + (T(-1.,1.) + T(1.,1.) + T(-1.,-1.) + T(1.,-1.)) * 0.125;
}`;

const UP_FRAG = /* glsl */`
uniform sampler2D tSrc; uniform vec2 uTexel; varying vec2 vUv;
vec4 T(float x, float y){ return texture2D(tSrc, vUv + uTexel * vec2(x, y)); }
void main(){
  gl_FragColor = (T(0.,0.) * 4.0 + (T(0.,1.) + T(-1.,0.) + T(1.,0.) + T(0.,-1.)) * 2.0
    + (T(-1.,1.) + T(1.,1.) + T(-1.,-1.) + T(1.,-1.))) / 16.0;
}`;

// The finishing pass: lens softness, detail, glow, tone mapping, colour, film grain, and the
// optional outline / outer glow drawn under the character.
const FINAL_FRAG = /* glsl */`
uniform sampler2D tComp; uniform sampler2D tBloom; uniform sampler2D tSoft; uniform sampler2D tMist;
uniform vec2 uRes;
uniform float uBloom; uniform float uSoftNorm; uniform float uExposure; uniform int uTone;
uniform float uContrast; uniform float uSaturation; uniform vec3 uWB;
uniform float uGrain; uniform float uGrainSize; uniform float uCA; uniform float uSeed;
uniform float uSharpen; uniform float uClarity; uniform float uMist; uniform float uFade; uniform float uBleach;
uniform vec3 uShadowTint; uniform vec3 uHighlightTint;
uniform float uOutline; uniform vec3 uOutlineColor;
uniform float uGlow; uniform vec3 uGlowColor; uniform float uGlowGamma;
uniform int uOutput; // 1 preview over the backdrop, 2 export with straight alpha
uniform vec3 uBackdrop; uniform float uChecker;
uniform sampler2D tEnv; uniform float uEnv; // video background, already blurred
uniform float uVignette;
uniform sampler2D tEnvSoft; uniform float uWrap; // wide-blurred background, for light that wraps around edges
uniform float uEnvGlow; // bright sky blooming over what is in front of it
// the game's own bloom on the background (Deadlock's CBloomLayer): four blur levels of what is brighter than its threshold
uniform sampler2D tEnvB1; uniform sampler2D tEnvB2; uniform sampler2D tEnvB3; uniform sampler2D tEnvB4;
uniform float uEnvBloom; uniform vec4 uEnvBloomW;
uniform float uSceneContrast; uniform float uSceneSat; uniform vec3 uSceneShadow; uniform vec3 uSceneHigh; // the mood's film grade
varying vec2 vUv;

float hash12(vec2 p){ vec3 p3 = fract(vec3(p.xyx) * .1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
float luma(vec3 c){ return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
// soft-edged noise, for grain that looks like film rather than digital speckle
float softNoise(vec2 p){
  vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash12(i + uSeed), hash12(i + vec2(1.0, 0.0) + uSeed), f.x), mix(hash12(i + vec2(0.0, 1.0) + uSeed), hash12(i + vec2(1.0, 1.0) + uSeed), f.x), f.y);
}

vec3 toneNeutral(vec3 color){
  const float startCompression = 0.76; const float desaturation = 0.15;
  float x = min(color.r, min(color.g, color.b));
  float offset = x < 0.08 ? x - 6.25 * x * x : 0.04;
  color -= offset;
  float peak = max(color.r, max(color.g, color.b));
  if (peak < startCompression) return color;
  float d = 1.0 - startCompression;
  float newPeak = 1.0 - d * d / (peak + d - startCompression);
  color *= newPeak / peak;
  float g = 1.0 - 1.0 / (desaturation * (peak - newPeak) + 1.0);
  return mix(color, vec3(newPeak), g);
}
vec3 toneAces(vec3 x){ x *= 0.6; return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0); }
vec3 toneAgx(vec3 val){
  const mat3 inM = mat3(0.842479062253094, 0.0423282422610123, 0.0423756549057051, 0.0784335999999992, 0.878468636469772, 0.0784336, 0.0792237451477643, 0.0791661274605434, 0.879142973793104);
  const mat3 outM = mat3(1.19687900512017, -0.0528968517574562, -0.0529716355144438, -0.0980208811401368, 1.15190312990417, -0.0980434501171241, -0.0990297440797205, -0.0989611768448433, 1.15107367264116);
  val = inM * val;
  val = clamp(log2(max(val, vec3(1e-10))), -12.47393, 4.026069);
  val = (val + 12.47393) / 16.5;
  vec3 x2 = val * val; vec3 x4 = x2 * x2;
  val = 15.5 * x4 * x2 - 40.14 * x4 * val + 31.96 * x4 - 6.868 * x2 * val + 0.4298 * x2 + 0.1191 * val - 0.00232;
  val = outM * val;
  return pow(clamp(val, 0.0, 1.0), vec3(2.2));
}
// Deadlock's own curve (postprocessing/basepostprocess_deadlock.vpost): the exposure bias 2^0.8992, then Valve's
// Uncharted curve (shoulder 0.3538, linear 0.3258 at 0.2528, toe 0.6966 over 0.7819, no toe numerator) limited to
// its white point 2^3.9996 and scaled so that the white point maps to 1. As TonemapColor in Source 2 Viewer.
vec3 toneValve(vec3 x){
  x = min(x * 1.8650, vec3(15.9956));
  vec3 n = x * (0.3538 * x + 0.3258 * 0.2528);
  vec3 d = x * (0.3538 * x + 0.3258) + 0.6966 * 0.7819;
  return clamp(n / d * 1.048330, 0.0, 1.0);
}
vec3 tone(vec3 c){
  if (uTone == 4) return toneValve(c);
  if (uTone == 1) return toneAces(c);
  if (uTone == 2) return toneAgx(c);
  if (uTone == 3) return clamp(c, 0.0, 1.0);
  return clamp(toneNeutral(c), 0.0, 1.0);
}
vec3 toSRGB(vec3 c){ return mix(12.92 * c, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c)); }

// colour grade + film finish of a tone-mapped colour
vec3 grade(vec3 mapped){
  vec3 g = toSRGB(mapped);
  g = (g - 0.5) * uContrast * uSceneContrast + 0.5;
  float l = luma(g);
  g = mix(vec3(l), g, uSaturation * uSceneSat);
  float lc = clamp(l, 0.0, 1.0);
  if (uBleach > 0.0) {
    // bleach bypass: the black-and-white image laid over the colour one, so colour drains and contrast bites
    vec3 ov = mix(2.0 * g * lc, 1.0 - 2.0 * (1.0 - g) * (1.0 - lc), step(0.45, lc));
    g = mix(g, clamp(ov, 0.0, 1.0), uBleach);
  }
  g += (uShadowTint + uSceneShadow) * (1.0 - lc) * (1.0 - lc) + (uHighlightTint + uSceneHigh) * lc * lc;
  g = mix(g, 0.06 + g * 0.9, uFade); // faded film: lifted blacks, softer whites
  // film grain: mostly soft clumps a little larger than a pixel, strongest in the midtones
  float grain = softNoise(vUv * uRes / uGrainSize) * 0.65 + hash12(gl_FragCoord.xy + uSeed * 91.7) * 0.35 - 0.5;
  g += grain * uGrain * (1.0 - 0.55 * abs(2.0 * lc - 1.0));
  return clamp(g, 0.0, 1.0);
}

void main(){
  vec2 px = 1.0 / uRes;
  vec4 c = texture2D(tComp, vUv);
  vec3 col = c.rgb; // premultiplied
  if (uCA > 0.0) {
    vec2 d = vUv - 0.5;
    vec2 off = d * (0.25 + dot(d, d)) * uCA;
    col = vec3(texture2D(tComp, vUv + off).r, c.g, texture2D(tComp, vUv - off).b);
  }
  // detail: sharpening and local contrast, done on the true surface colour so edges get no halo
  if (c.a > 0.002 && (uSharpen > 0.0 || uClarity > 0.0)) {
    vec3 surf = col / c.a;
    if (uSharpen > 0.0) {
      vec4 n = texture2D(tComp, vUv + vec2(px.x, 0.0)) + texture2D(tComp, vUv - vec2(px.x, 0.0))
             + texture2D(tComp, vUv + vec2(0.0, px.y)) + texture2D(tComp, vUv - vec2(0.0, px.y));
      if (n.a > 0.01) surf += (surf - n.rgb / n.a) * uSharpen;
    }
    if (uClarity > 0.0) {
      vec4 soft = texture2D(tSoft, vUv) * uSoftNorm;
      if (soft.a > 0.05) surf += (surf - soft.rgb / soft.a) * uClarity;
    }
    col = max(surf, 0.0) * c.a;
  }
  // soft focus: a gently blurred copy laid over the sharp picture, like a diffusion filter on a lens
  // Inside the character it blends toward the blurred surface colour; outside, only light spills over.
  if (uMist > 0.0) {
    vec4 m = texture2D(tMist, vUv);
    vec3 blurred = m.a > 0.01 ? m.rgb / m.a : vec3(0.0);
    // on a background the spill past the outline is kept faint: a glowing outline reads as a cut-out
    col = mix(col, blurred * c.a, uMist) + m.rgb * (1.0 - c.a) * uMist * (uEnv > 0.5 ? 0.3 : 1.0);
  }
  col += texture2D(tBloom, vUv).rgb * uBloom;
  col *= uExposure * uWB;

  // light that spills past the silhouette (glow, soft focus) gets its own coverage
  vec3 mapped = tone(col);
  float cover = clamp(max(c.a, max(mapped.r, max(mapped.g, mapped.b))), 0.0, 1.0);
  mapped = cover > 1e-4 ? tone(col / cover) : vec3(0.0);

  vec3 g = grade(mapped);

  vec3 pm = g * cover;
  float alpha = cover;
  if (uOutline > 0.0) {
    float dil = 0.0;
    for (int i = 0; i < 24; i++) {
      float a = float(i) * 0.2617994;
      vec2 o = vec2(cos(a), sin(a)) * uOutline * px;
      dil = max(dil, texture2D(tComp, vUv + o).a);
      if (i % 2 == 0) dil = max(dil, texture2D(tComp, vUv + o * 0.5).a);
    }
    pm += uOutlineColor * dil * (1.0 - alpha);
    alpha += dil * (1.0 - alpha);
  }
  if (uGlow > 0.0) {
    float spread = clamp(texture2D(tSoft, vUv).a * uSoftNorm, 0.0, 1.0);
    float ga = clamp(pow(spread, uGlowGamma) * uGlow * 1.6, 0.0, 1.0);
    pm += uGlowColor * ga * (1.0 - alpha);
    alpha += ga * (1.0 - alpha);
  }

  if (uEnv > 0.5) {
    // The background goes through the same tone curve and grade as the character, so both
    // respond alike: same blacks, same contrast, same colour. The character and its shadow lie over it.
    vec3 wide = texture2D(tEnvSoft, vUv).rgb;
    // bright sky and sun bloom softly over whatever stands in front of them
    vec3 envLin = texture2D(tEnv, vUv).rgb + max(wide - 0.55, 0.0) * uEnvGlow;
    if (uEnvBloom > 0.0) envLin += (texture2D(tEnvB1, vUv).rgb * uEnvBloomW.x + texture2D(tEnvB2, vUv).rgb * uEnvBloomW.y
      + texture2D(tEnvB3, vUv).rgb * uEnvBloomW.z + texture2D(tEnvB4, vUv).rgb * uEnvBloomW.w) * uEnvBloom;
    vec3 env = grade(tone(envLin * uExposure * uWB));
    vec3 pic = pm + env * (1.0 - alpha);
    // ...and a little over the character too, which ties it into a bright backdrop
    pic += grade(tone(max(wide - 0.55, 0.0) * uEnvGlow * 0.5 * uExposure * uWB)) * alpha * (1.0 - pic);
    if (uWrap > 0.0) {
      // light wrap: the bright surroundings bleed a little over the character's outline,
      // as they do through a real lens. This is what stops an edge from looking cut out.
      float inside = clamp(alpha - texture2D(tMist, vUv).a, 0.0, 1.0);
      vec3 around = grade(tone(wide * uExposure * uWB));
      pic += around * inside * uWrap * (1.0 - pic);
    }
    // darker toward the corners, as a real lens gives
    float edge = length((vUv - 0.5) * vec2(1.05, 1.0)) * 2.0;
    gl_FragColor = vec4(pic * (1.0 - uVignette * smoothstep(0.5, 1.45, edge)), 1.0);
  } else if (uOutput == 2) {
    gl_FragColor = vec4(alpha > 1e-4 ? pm / alpha : vec3(0.0), alpha);
  } else {
    float ch = mod(floor(gl_FragCoord.x / 14.0) + floor(gl_FragCoord.y / 14.0), 2.0);
    vec3 bd = mix(uBackdrop, mix(vec3(0.14), vec3(0.2), ch), uChecker);
    gl_FragColor = vec4(bd * (1.0 - alpha) + pm + (hash12(gl_FragCoord.xy * 1.37 + 5.3) - 0.5) / 255.0, 1.0);
  }
}`;

// Whole-frame finishes (only on pictures with a scene, i.e. video): they act on the finished, graded frame,
// background included, the way a lens, film stock or old tape would. All screen-blended, so nothing clips hard.
const FRAME_BRIGHT_FRAG = /* glsl */`
uniform sampler2D tSrc; uniform float uLo; varying vec2 vUv;
void main(){
  vec3 c = texture2D(tSrc, vUv).rgb;
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  gl_FragColor = vec4(c * smoothstep(uLo, 1.0, l), 1.0);
}`;
// one horizontal smear step; run three times with growing steps, it gives long anamorphic streaks
const STREAK_FRAG = /* glsl */`
uniform sampler2D tSrc; uniform vec2 uTexel; uniform float uStep; varying vec2 vUv;
void main(){
  vec3 acc = vec3(0.0); float ws = 0.0;
  for (int k = -7; k <= 7; k++) {
    float w = exp(-abs(float(k)) * 0.32);
    acc += texture2D(tSrc, vUv + vec2(float(k) * uStep * uTexel.x, 0.0)).rgb * w; ws += w;
  }
  gl_FragColor = vec4(acc / ws, 1.0);
}`;
const FRAME_FRAG = /* glsl */`
uniform sampler2D tFrame; uniform sampler2D tHal; uniform sampler2D tStreak;
uniform vec2 uRes; uniform float uSeed;
uniform float uHal; uniform float uHalNorm; uniform float uStreak; uniform float uLeak; uniform float uBars; uniform float uScan;
varying vec2 vUv;
float hash12(vec2 p){ vec3 p3 = fract(vec3(p.xyx) * .1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
vec3 screen(vec3 a, vec3 b){ return 1.0 - (1.0 - a) * (1.0 - clamp(b, 0.0, 1.0)); }
void main(){
  vec2 uv = vUv;
  vec3 c;
  if (uScan > 0.0) {
    // tape: each line a little off sideways, red and blue apart
    float wob = (hash12(vec2(floor(uv.y * uRes.y / 2.0), uSeed)) - 0.5) * uScan * 2.0 / uRes.x;
    vec2 o = vec2(uScan * 3.0 / uRes.x, 0.0);
    c = vec3(texture2D(tFrame, uv + o + vec2(wob, 0.0)).r, texture2D(tFrame, uv + vec2(wob, 0.0)).g, texture2D(tFrame, uv - o + vec2(wob, 0.0)).b);
  } else c = texture2D(tFrame, uv).rgb;
  // halation: bright parts bleed a warm red-orange into what is around them, as on film
  if (uHal > 0.0) c = screen(c, texture2D(tHal, uv).rgb * uHalNorm * vec3(1.0, 0.36, 0.16) * uHal * 3.0);
  // anamorphic streaks: long thin blue lines through the bright spots
  if (uStreak > 0.0) c = screen(c, texture2D(tStreak, uv).rgb * vec3(0.35, 0.62, 1.25) * uStreak * 3.5);
  // light leak: warm light from the top right edge, fading from orange to pink
  if (uLeak > 0.0) {
    vec2 p = (uv - vec2(1.08, 0.78)) * vec2(uRes.x / uRes.y * 0.62, 1.0);
    float a = exp(-dot(p, p) * 3.2) * uLeak;
    vec3 tint = mix(vec3(1.0, 0.42, 0.12), vec3(1.0, 0.25, 0.55), clamp(1.0 - uv.y * 1.2, 0.0, 1.0));
    c = screen(c, tint * a);
  }
  if (uScan > 0.0) c *= 1.0 - uScan * 0.18 * (0.5 + 0.5 * sin(gl_FragCoord.y * 3.14159265));
  // cinema bars: the frame cut to 2.39 : 1 (only on wide frames)
  float aspect = uRes.x / uRes.y;
  if (uBars > 0.0 && aspect > 1.2 && aspect < 2.39) {
    float bar = (1.0 - aspect / 2.39) * 0.5 * uBars;
    if (uv.y < bar || uv.y > 1.0 - bar) c = vec3(0.0);
  }
  gl_FragColor = vec4(c, 1.0);
}`;

/* ------------------------------------------------------------------ helpers */

function halton(i, b) { let f = 1, r = 0; while (i > 0) { f /= b; r += f * (i % b); i = Math.floor(i / b); } return r; }
const R2A = 0.7548776662466927, R2B = 0.5698402909980532;

const linear = (hex, scale = 1) => new THREE.Color(hex).multiplyScalar(scale); // sRGB hex -> linear working colour
/** sRGB hex as plain display values (for things drawn after tone mapping). */
const display = (hex) => { const n = parseInt(String(hex).slice(1), 16); return new THREE.Vector3(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255); };
const TONES = { neutral: 0, aces: 1, agx: 2, none: 3, deadlock: 4 };
const BACKDROPS = { dark: '#0c0c10', grey: '#3b3b42', light: '#e8e8ee', checker: '#000000' };

/* ------------------------------------------------------------------ renderer */

export class CineRenderer {
  constructor(canvas) {
    const r = this.renderer = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: false, powerPreference: 'high-performance' });
    r.autoClear = false;
    r.setPixelRatio(1);
    r.shadowMap.enabled = true;
    r.shadowMap.type = THREE.PCFShadowMap;
    r.toneMapping = THREE.NoToneMapping;
    // 32-bit float accumulation needs both of these; otherwise fall back to half floats
    this.floatOK = !!r.extensions.get('EXT_color_buffer_float') && !!r.extensions.get('EXT_float_blend');
    this.maxSize = r.capabilities.maxTextureSize;
    this.maxAnisotropy = r.capabilities.getMaxAnisotropy();

    this.scene = new THREE.Scene();
    this.orbitCam = new THREE.PerspectiveCamera(20, 16 / 9, 1, 10000); // what the user steers
    this.viewCam = new THREE.PerspectiveCamera();                       // + roll
    this.sampleCam = new THREE.PerspectiveCamera();                     // + per-sample lens offset
    this.target = new THREE.Vector3();

    this.key = new THREE.DirectionalLight(0xffffff, 1);
    this.key.castShadow = true;
    this.key.shadow.mapSize.set(2048, 2048);
    this.key.shadow.bias = -0.0004;
    this.fill = new THREE.DirectionalLight(0xffffff, 1);
    this.ambient = new THREE.AmbientLight(0xffffff, 1);
    // sky: a shadow-casting light that comes from a different direction in every sample
    this.sky = new THREE.DirectionalLight(0xffffff, 0);
    this.sky.castShadow = true;
    this.sky.shadow.mapSize.set(1024, 1024);
    this.sky.shadow.bias = -0.0006;
    this.scene.add(this.key, this.key.target, this.fill, this.fill.target, this.ambient, this.sky, this.sky.target);
    this.keyDir = new THREE.Vector3(0, 0, 1);
    this.skyAmount = 0;

    // optional shadow on the floor under the character
    this.ground = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.ShadowMaterial({ opacity: 0.4, depthWrite: false }));
    this.ground.rotation.x = -PI / 2;
    this.ground.receiveShadow = true;
    this.ground.visible = false;
    this.scene.add(this.ground);

    // full-screen pass plumbing
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 2, 0, 0, 2], 2));
    this.fsQuad = new THREE.Mesh(geo, null);
    this.fsQuad.frustumCulled = false;
    this.fsScene = new THREE.Scene();
    this.fsScene.add(this.fsQuad);
    this.fsCam = new THREE.Camera();
    const pass = (frag, uniforms, extra = {}) => new THREE.ShaderMaterial({
      vertexShader: FS_VERT, fragmentShader: frag, uniforms, depthTest: false, depthWrite: false, blending: THREE.NoBlending, ...extra,
    });
    const additive = { blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor, blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneFactor, transparent: true };

    this.black = new THREE.DataTexture(new Uint8Array([0, 0, 0, 0]), 1, 1);
    this.black.needsUpdate = true;

    this.mAccum = pass(ACCUM_FRAG, { tSrc: { value: null }, uMax: { value: this.floatOK ? 4000 : 48 } }, additive);
    this.mResolve = pass(RESOLVE_FRAG, { tAccum: { value: null }, uInvCount: { value: 1 } });
    const envUniforms = () => ({
      tColor: { value: null }, tDepth: { value: null }, uTexel: { value: new THREE.Vector2() }, uNear: { value: 1 }, uFar: { value: 1000 },
      uFocus: { value: 100 }, uK: { value: 0 }, uMaxR: { value: 40 },
    });
    this.mEnvBlur = pass(ENV_BLUR_FRAG, { ...envUniforms(), uTaps: { value: 64 } });
    this.mEnvSmooth = pass(ENV_SMOOTH_FRAG, envUniforms());
    // video background: a MapEnvironment (scene + sky), drawn behind the character when envOn is set
    this.env = null;
    this.envOn = false;
    this.envBlur = 1;        // 1 = as blurred as the lens really makes it
    this.envSuspended = false;
    this.vignette = 0;       // corner darkening of pictures that have a background
    this.lightWrap = 0;      // how much the background's light spills over the character's outline
    this.envGlow = 0;        // how much bright sky blooms over what is in front of it
    // the mood's film grade, laid over character and background alike: { contrast, sat, shadow: Vector3, high: Vector3 }
    this.sceneGrade = null;
    // Light taken from the scene instead of the studio lights:
    // { sunDir, sunColor, sun, ambient, relight, skyTint, probe(x, y, z) -> [r, g, b] }
    this.envLight = null;
    this.studio = null;      // the studio light values, to go back to
    this._sceneLit = false;
    this.envCam = new THREE.PerspectiveCamera();
    this.groundCfg = { on: false, opacity: 0, shadows: true };
    this.mBloomPre = pass(BLOOM_PRE_FRAG, { tSrc: { value: null }, uThreshold: { value: 0.8 } });
    this.mGameBloomPre = pass(GAME_BLOOM_PRE_FRAG, { tSrc: { value: null }, uExposure: { value: 1 }, uThreshold: { value: 1 }, uWidth: { value: 0.999 } });
    this.mDown = pass(DOWN_FRAG, { tSrc: { value: null }, uTexel: { value: new THREE.Vector2() } });
    this.mUp = pass(UP_FRAG, { tSrc: { value: null }, uTexel: { value: new THREE.Vector2() } }, additive);
    this.mFinal = pass(FINAL_FRAG, {
      tComp: { value: null }, tBloom: { value: null }, tSoft: { value: null }, tMist: { value: null }, uRes: { value: new THREE.Vector2(1, 1) },
      uBloom: { value: 0 }, uSoftNorm: { value: 1 }, uExposure: { value: 1 }, uTone: { value: 0 }, uContrast: { value: 1 }, uSaturation: { value: 1 },
      uWB: { value: new THREE.Vector3(1, 1, 1) }, uGrain: { value: 0 }, uGrainSize: { value: 1 }, uCA: { value: 0 }, uSeed: { value: 1 },
      uSharpen: { value: 0 }, uClarity: { value: 0 }, uMist: { value: 0 }, uFade: { value: 0 }, uBleach: { value: 0 },
      uShadowTint: { value: new THREE.Vector3() }, uHighlightTint: { value: new THREE.Vector3() },
      uOutline: { value: 0 }, uOutlineColor: { value: new THREE.Vector3(1, 1, 1) },
      uGlow: { value: 0 }, uGlowColor: { value: new THREE.Vector3(1, 1, 1) }, uGlowGamma: { value: 1 },
      uOutput: { value: 1 }, uBackdrop: { value: new THREE.Vector3() }, uChecker: { value: 0 }, tEnv: { value: null }, uEnv: { value: 0 }, uVignette: { value: 0 }, tEnvSoft: { value: null }, uWrap: { value: 0 }, uEnvGlow: { value: 0 },
      tEnvB1: { value: null }, tEnvB2: { value: null }, tEnvB3: { value: null }, tEnvB4: { value: null }, uEnvBloom: { value: 0 }, uEnvBloomW: { value: new THREE.Vector4() },
      uSceneContrast: { value: 1 }, uSceneSat: { value: 1 }, uSceneShadow: { value: new THREE.Vector3() }, uSceneHigh: { value: new THREE.Vector3() },
    });
    this.mFrameBright = pass(FRAME_BRIGHT_FRAG, { tSrc: { value: null }, uLo: { value: 0.62 } });
    this.mStreak = pass(STREAK_FRAG, { tSrc: { value: null }, uTexel: { value: new THREE.Vector2() }, uStep: { value: 1 } });
    this.mFrame = pass(FRAME_FRAG, {
      tFrame: { value: null }, tHal: { value: null }, tStreak: { value: null }, uRes: { value: new THREE.Vector2(1, 1) }, uSeed: { value: 1 },
      uHal: { value: 0 }, uHalNorm: { value: 1 }, uStreak: { value: 0 }, uLeak: { value: 0 }, uBars: { value: 0 }, uScan: { value: 0 },
    });
    this.frameFx = { halation: 0, streak: 0, leak: 0, bars: 0, scan: 0 };

    this.width = 0; this.height = 0;
    this.targets = null;
    this.thumbTargets = new Map();
    this.sampleIndex = 0;
    this.targetSamples = 128;
    this.dirty = true;
    this.batch = 4;
    this.exporting = false;
    this.lens = { radius: 0, focus: 100 };
    this.view = { fov: 20, roll: 0 };
    this.fx = { bloom: 0, outline: 0, mist: 0, soft: false };
    this.lightCfg = { az: 0, el: 0, follow: true };
    this.roughness = 0.7;
    this.shadowSoft = 0;
    this.subject = { center: new THREE.Vector3(0, 1, 0), anchor: new THREE.Vector3(), radius: 2, height: 2, groundY: 0 };
    this.onOverlay = null; // (renderer, viewCam) => draw gizmos on top of the finished picture
    this.onPrepare = null; // () => last-moment updates (focus distance) once the view camera is known
    this._right = new THREE.Vector3(); this._up = new THREE.Vector3(); this._back = new THREE.Vector3();
    this._q = new THREE.Quaternion();
  }

  invalidate() { this.dirty = true; }
  get progress() { return Math.min(1, this.sampleIndex / this.targetSamples); }

  /* ---------- buffers ---------- */

  makeTargets(width, height, msaa) {
    const half = THREE.HalfFloatType;
    const opts = { minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, depthBuffer: false, stencilBuffer: false };
    const t = { msaa, width, height };
    t.scene = new THREE.WebGLRenderTarget(width, height, { ...opts, type: half, depthBuffer: true, samples: msaa });
    t.accum = new THREE.WebGLRenderTarget(width, height, { ...opts, type: this.floatOK ? THREE.FloatType : half, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
    t.comp = new THREE.WebGLRenderTarget(width, height, { ...opts, type: half });
    t.out = null;
    t.bloom = []; t.soft = [];
    let w = width >> 1, h = height >> 1;
    for (let i = 0; i < 10 && w >= 8 && h >= 8; i++, w >>= 1, h >>= 1) {
      t.bloom.push(new THREE.WebGLRenderTarget(w, h, { ...opts, type: half }));
      t.soft.push(new THREE.WebGLRenderTarget(w, h, { ...opts, type: half }));
    }
    // a lightly blurred copy for the soft-focus effect (three halvings, then smoothed back up)
    t.mist = [1, 2, 3].map((k) => new THREE.WebGLRenderTarget(Math.max(4, width >> k), Math.max(4, height >> k), { ...opts, type: half }));
    return t;
  }

  disposeTargets(t) {
    if (!t) return;
    t.scene.dispose(); t.accum.dispose(); t.comp.dispose(); t.out?.dispose();
    t.bloom.forEach((b) => b.dispose()); t.soft.forEach((b) => b.dispose()); t.mist.forEach((b) => b.dispose());
    if (t.frame) { t.frame.dispose(); t.frameHal.forEach((b) => b.dispose()); t.frameStreak.forEach((b) => b.dispose()); }
    if (t.env) { t.env.depthTexture.dispose(); t.env.dispose(); t.envA.dispose(); t.envB.dispose(); t.envSoft.forEach((b) => b.dispose()); t.envBloom?.forEach((b) => b.dispose()); }
  }

  /** Back to the lights chosen in the Light tab. */
  useStudioLights() {
    const s = this.studio;
    this._sceneLit = false;
    if (!s) return;
    this.key.color.copy(s.keyColor); this.key.intensity = s.keyIntensity; this.key.castShadow = s.keyShadow;
    this.fill.intensity = s.fillIntensity; this.ambient.intensity = s.ambientIntensity;
    this.sky.color.copy(s.skyColor); this.skyAmount = s.skyAmount; this.sky.visible = s.skyVisible;
    this.shadowSoft = s.shadowSoft;
    lookUniforms.uRelight.value = s.relight;
    lookUniforms.uRimColorA.value.copy(s.rimA); lookUniforms.uRimColorB.value.copy(s.rimB);
  }

  /**
   * Light the character with the scene: the key light becomes the sun, and all the soft light
   * comes from the surroundings themselves (sky from above, ground colour from below), one
   * direction per sample, blocked by the body wherever the body is in the way.
   */
  lightFromScene(E) {
    const s = this.studio;
    this._sceneLit = true;
    this.key.color.copy(E.sunColor); this.key.intensity = E.sun * PI; this.key.castShadow = true;
    // a second light of the scene, without a shadow (on a Deadlock map: the moon, when a pickup's glow is the key)
    if (E.fill) { this.fill.color.copy(E.fill.color); this.fill.intensity = E.fill.power * PI; } else this.fill.intensity = 0;
    this.ambient.intensity = 0;
    this.skyAmount = E.ambient; this.sky.visible = true;
    this.shadowSoft = 0.5;
    if (s) {
      // more of the look comes from real light, and the edge highlights take the sky's colour
      lookUniforms.uRelight.value = Math.max(s.relight, E.relight);
      lookUniforms.uRimColorA.value.copy(s.rimA).multiply(E.skyTint).multiplyScalar(0.55);
      lookUniforms.uRimColorB.value.copy(s.rimB).multiply(E.skyTint).multiplyScalar(0.55);
    }
  }

  get envActive() { return !!(this.env && this.envOn && this.env.loaded && !this.envSuspended); }

  /** Draw the background for the current camera and blur it the way the lens would. */
  renderEnv() {
    const t = this.targets, r = this.renderer;
    if (!this.envActive) return;
    if (!t.env) {
      const opts = { minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, type: THREE.HalfFloatType, stencilBuffer: false };
      t.env = new THREE.WebGLRenderTarget(t.width, t.height, { ...opts, depthBuffer: true });
      t.env.depthTexture = new THREE.DepthTexture(t.width, t.height, THREE.FloatType);
      t.envA = new THREE.WebGLRenderTarget(t.width, t.height, { ...opts, depthBuffer: false });
      t.envB = new THREE.WebGLRenderTarget(t.width, t.height, { ...opts, depthBuffer: false });
      t.envSoft = [2, 3, 4].map((k) => new THREE.WebGLRenderTarget(Math.max(4, t.width >> k), Math.max(4, t.height >> k), { ...opts, depthBuffer: false }));
      t.envBloom = [1, 2, 3, 4, 5].map((k) => new THREE.WebGLRenderTarget(Math.max(4, t.width >> k), Math.max(4, t.height >> k), { ...opts, depthBuffer: false }));
    }
    const v = this.viewCam, c = this.envCam;
    c.position.copy(v.position); c.quaternion.copy(v.quaternion);
    c.fov = v.fov; c.aspect = v.aspect;
    c.near = Math.max(1, this.subject.radius * 0.02); c.far = 120000;
    c.updateProjectionMatrix();
    c.updateMatrixWorld(true);
    r.setRenderTarget(t.env);
    r.setClearColor(0x000000, 1);
    r.clear();
    r.render(this.env.scene, c);

    const fpx = (t.height / 2) / Math.tan((v.fov * DEG) / 2);
    const k = this.lens.radius * fpx * this.envBlur;
    if (k < 1e-3) { t.envOut = t.env; return; }
    for (const [m, src, dst] of [[this.mEnvBlur, t.env, t.envA], [this.mEnvSmooth, t.envA, t.envB]]) {
      const u = m.uniforms;
      u.tColor.value = src.texture; u.tDepth.value = t.env.depthTexture;
      u.uTexel.value.set(1 / t.width, 1 / t.height);
      u.uNear.value = c.near; u.uFar.value = c.far;
      u.uFocus.value = Math.max(c.near, this.lens.focus); u.uK.value = k; u.uMaxR.value = t.height * 0.075;
      this.runPass(m, dst);
    }
    t.envOut = t.envB;
  }

  /** Size of the on-screen preview. */
  setSize(width, height) {
    width = Math.max(8, Math.round(width)); height = Math.max(8, Math.round(height));
    this.canvasW = width; this.canvasH = height;
    this.renderer.setSize(width, height, false);
    this.allocTargets(width, height, 4);
  }

  allocTargets(width, height, msaa) {
    if (this.targets && width === this.width && height === this.height && this.targets.msaa === msaa) return;
    this.disposeTargets(this.targets);
    this.width = width; this.height = height;
    this.targets = this.makeTargets(width, height, msaa);
    this.dirty = true;
  }

  /* ---------- settings ---------- */

  setSubject(subject) { Object.assign(this.subject, subject); this.dirty = true; }

  /** Push the whole settings object into lights and uniforms. */
  apply(s) {
    const sub = this.subject, L = s.light, H = s.highlights, G = s.grade, X = s.fx;

    // camera / lens. Full-frame sensor: 24 mm tall. The character counts as a 1.7 m person.
    this.view.fov = 2 * Math.atan(12 / s.camera.focal) / DEG;
    this.view.roll = s.camera.roll * DEG;
    const fstop = 8 * Math.pow(0.3 / 8, s.dof.blur);
    this.lens.radius = s.dof.enabled && s.dof.blur > 0.001 ? (s.camera.focal / fstop / 2 / 1000) * (sub.height / 1.7) : 0;

    // character look
    lookUniforms.uRelight.value = L.relight;
    const rim = (color, amount, angle, uColor, uDir, uPower) => {
      uColor.value.copy(linear(color, amount * H.amount));
      uDir.value.set(Math.cos(angle * DEG), Math.sin(angle * DEG), -0.45).normalize();
      uPower.value = 6 - 4.8 * H.width;
    };
    rim(H.colorA, H.strengthA, H.angleA, lookUniforms.uRimColorA, lookUniforms.uRimDirA, lookUniforms.uRimPowerA);
    rim(H.colorB, H.strengthB, H.angleB, lookUniforms.uRimColorB, lookUniforms.uRimDirB, lookUniforms.uRimPowerB);
    this.roughness = 1 - 0.65 * H.shine;

    // lights (three uses physical units: intensity PI lights a white surface to 1.0)
    this.key.color.copy(linear(L.keyColor)); this.key.intensity = L.key * PI;
    this.key.castShadow = L.shadows;
    this.fill.color.copy(linear(L.fillColor)); this.fill.intensity = L.fill * PI;
    // "soft" moves the ambient light from a flat wash to sky light that creases can block
    const soft = L.shadows ? L.soft : 0;
    this.ambient.color.copy(linear(L.ambientColor)); this.ambient.intensity = L.ambient * (1 - soft) * PI;
    this.sky.color.copy(linear(L.ambientColor));
    this.skyAmount = L.ambient * soft;
    this.sky.visible = this.skyAmount > 0.001;
    this.lightCfg = { az: L.keyAz * DEG, el: L.keyEl * DEG, follow: L.follow };
    this.shadowSoft = L.shadows ? L.shadowSoft : 0;
    this.studio = {
      keyColor: this.key.color.clone(), keyIntensity: this.key.intensity, keyShadow: this.key.castShadow, fillIntensity: this.fill.intensity,
      ambientIntensity: this.ambient.intensity, skyColor: this.sky.color.clone(), skyAmount: this.skyAmount, skyVisible: this.sky.visible,
      shadowSoft: this.shadowSoft, relight: L.relight, rimA: lookUniforms.uRimColorA.value.clone(), rimB: lookUniforms.uRimColorB.value.clone(),
    };
    this._sceneLit = false;
    this.groundCfg = { on: L.shadows && L.ground > 0.001, opacity: L.ground, shadows: L.shadows };

    // colour
    const f = this.mFinal.uniforms;
    // autoEV: the per-skin correction that keeps a bright skin from clipping to white (app.js autoExposure; 0 in video)
    f.uExposure.value = Math.pow(2, G.exposure + (this.autoEV || 0));
    f.uTone.value = TONES[G.tone] ?? 0;
    f.uContrast.value = G.contrast; f.uSaturation.value = G.saturation;
    f.uWB.value.set(1 + 0.22 * G.temperature - 0.08 * G.tint, 1 + 0.12 * G.tint, 1 - 0.22 * G.temperature - 0.08 * G.tint);
    const chroma = (hex, amount) => { const c = display(hex); const l = 0.2126 * c.x + 0.7152 * c.y + 0.0722 * c.z; return c.subScalar(l).multiplyScalar(amount * 0.35); };
    f.uShadowTint.value.copy(chroma(G.shadowTint, G.split)); f.uHighlightTint.value.copy(chroma(G.highlightTint, G.split));

    // effects
    this.fx.bloom = X.bloom;
    this.mBloomPre.uniforms.uThreshold.value = X.bloomThreshold;
    f.uSharpen.value = X.detail * 0.9; f.uClarity.value = X.detail * 0.3;
    f.uGrain.value = X.grain * 0.16; f.uCA.value = X.fringe * 0.03;
    f.uFade.value = X.fade;
    f.uBleach.value = G.bleach || 0;
    this.frameFx = { halation: X.halation || 0, streak: X.streak || 0, leak: X.leak || 0, bars: X.bars || 0, scan: X.scan || 0 };
    this.fx.mist = X.mist * 0.55;
    this.fx.outline = X.outline;
    f.uOutlineColor.value.copy(display(X.outlineColor));
    f.uGlow.value = X.glow; f.uGlowColor.value.copy(display(X.glowColor));
    f.uGlowGamma.value = 2.4 - 2.0 * X.glowSize;
    this.fx.soft = X.glow > 0.001 || X.detail > 0.001;

    // preview backdrop (never exported)
    f.uBackdrop.value.copy(display(BACKDROPS[s.view.backdrop] || BACKDROPS.dark));
    f.uChecker.value = s.view.backdrop === 'checker' ? 1 : 0;

    this.targetSamples = Math.min(this.floatOK ? 4096 : 256, Math.max(1, s.quality.samples | 0));
    this.dirty = true;
  }

  /* ---------- per-frame setup ---------- */

  /** Distance of a world point along the view axis. */
  depthOf(worldPoint) {
    return -worldPoint.clone().applyMatrix4(this.viewCam.matrixWorldInverse).z;
  }

  updateViewCamera() {
    const o = this.orbitCam, v = this.viewCam, aspect = this.width > 0 && this.height > 0 ? this.width / this.height : 16 / 9;
    const dist = o.position.distanceTo(this.target);
    o.fov = this.view.fov; o.aspect = aspect;
    o.near = Math.max(0.05, Math.min(dist * 0.05, this.subject.radius * 0.05)); o.far = (dist + this.subject.radius * 12) * 4;
    o.updateProjectionMatrix();
    o.updateMatrixWorld(true);
    v.position.copy(o.position);
    v.quaternion.copy(o.quaternion);
    if (this.view.roll) v.quaternion.multiply(this._q.setFromAxisAngle(new THREE.Vector3(0, 0, 1), this.view.roll));
    v.near = o.near; v.far = o.far; v.fov = o.fov; v.aspect = aspect;
    v.updateMatrixWorld(true);
    v.projectionMatrix.copy(o.projectionMatrix);
    v.projectionMatrixInverse.copy(v.projectionMatrix).invert();
    const e = v.matrixWorld.elements;
    this._right.set(e[0], e[1], e[2]); this._up.set(e[4], e[5], e[6]); this._back.set(e[8], e[9], e[10]);
  }

  prepare() {
    const sub = this.subject, s = this.sampleCam, v = this.viewCam;
    this.updateViewCamera();
    this.onPrepare?.();
    s.near = v.near; s.far = v.far; s.fov = v.fov; s.aspect = v.aspect;

    // key / fill direction, either glued to the camera or fixed in the world
    const c = this.lightCfg;
    const R = c.follow ? this._right : new THREE.Vector3(1, 0, 0);
    const U = c.follow ? this._up : new THREE.Vector3(0, 1, 0);
    const Bk = c.follow ? this._back : new THREE.Vector3(0, 0, 1);
    const dir = (az, el) => new THREE.Vector3()
      .addScaledVector(Bk, Math.cos(el) * Math.cos(az)).addScaledVector(R, Math.cos(el) * Math.sin(az)).addScaledVector(U, Math.sin(el)).normalize();
    const E = this.envLight && !this.envSuspended ? this.envLight : null;
    if (E) this.lightFromScene(E); else if (this._sceneLit) this.useStudioLights();
    this.keyDir.copy(E ? E.sunDir : dir(c.az, c.el));
    this.fill.position.copy(sub.center).addScaledVector(E?.fill ? E.fill.dir : dir(-c.az * 0.8 + (c.az >= 0 ? -0.5 : 0.5), 0.15), sub.radius * 4);
    this.fill.target.position.copy(sub.center);
    this.key.target.position.copy(sub.center);
    this.sky.target.position.copy(sub.center);

    const rr = sub.radius * 1.5;
    for (const light of [this.key, this.sky]) {
      const sc = light.shadow.camera;
      sc.left = -rr; sc.right = rr; sc.top = rr; sc.bottom = -rr; sc.near = sub.radius * 0.5; sc.far = sub.radius * 9;
      sc.updateProjectionMatrix();
      light.shadow.normalBias = (2 * rr / light.shadow.mapSize.x) * 2.5;
    }

    const onMap = this.envActive;
    this.ground.visible = this.groundCfg.on || (onMap && this.groundCfg.shadows);
    this.ground.material.opacity = onMap ? Math.max(this.groundCfg.opacity, 0.55) : this.groundCfg.opacity;
    this.ground.position.set(sub.anchor.x, sub.groundY, sub.anchor.z);
    this.ground.scale.setScalar(sub.radius * 60);

    const f = this.mFinal.uniforms;
    f.uRes.value.set(this.width, this.height);
    f.uOutline.value = this.fx.outline * 0.012 * this.height;
    f.uGrainSize.value = Math.max(1, this.height / 800); // grain stays the same size in the picture at any resolution

    for (const obj of this.scene.children) {
      if (obj.name !== 'character') continue;
      obj.traverse((m) => { if (m.isMesh) for (const mat of [].concat(m.material)) mat.roughness = this.roughness; });
    }
  }

  setupSample(i) {
    const s = this.sampleCam, v = this.viewCam, L = this.lens;
    let lx = 0, ly = 0, jx = 0, jy = 0;
    if (i > 0) {
      jx = (halton(i, 2) - 0.5) * 2 / this.width;
      jy = (halton(i, 3) - 0.5) * 2 / this.height;
      if (L.radius > 0) {
        const rr = Math.sqrt((0.5 + R2A * i) % 1), th = 2 * PI * ((0.5 + R2B * i) % 1);
        lx = rr * Math.cos(th) * L.radius; ly = rr * Math.sin(th) * L.radius;
      }
    }
    s.position.copy(v.position).addScaledVector(this._right, lx).addScaledVector(this._up, ly);
    s.quaternion.copy(v.quaternion);
    const e = s.projectionMatrix.copy(v.projectionMatrix).elements;
    const F = Math.max(v.near * 1.5, L.focus);
    // shear the frustum so the focal plane stays put while the lens point moves
    e[8] += -e[0] * lx / F + jx;
    e[9] += -e[5] * ly / F + jy;
    s.projectionMatrixInverse.copy(s.projectionMatrix).invert();
    s.updateMatrixWorld(true);

    // area light: wobble the key light inside a disc for soft shadow edges
    const sub = this.subject, d = this.keyDir;
    let ox = 0, oy = 0;
    if (i > 0 && this.shadowSoft > 0) {
      const rr = Math.sqrt(halton(i, 5)), th = 2 * PI * halton(i, 7);
      ox = rr * Math.cos(th) * this.shadowSoft * 0.12; oy = rr * Math.sin(th) * this.shadowSoft * 0.12;
    }
    const t1 = new THREE.Vector3().crossVectors(d, Math.abs(d.y) > 0.95 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0)).normalize();
    const t2 = new THREE.Vector3().crossVectors(d, t1);
    const dd = d.clone().addScaledVector(t1, ox).addScaledVector(t2, oy).normalize();
    this.key.position.copy(sub.center).addScaledVector(dd, sub.radius * 4);

    // sky: this sample's light arrives from one point of a dome all around the character.
    // Averaged over the samples it is even ambient light, minus whatever each crease cannot see.
    if (this.skyAmount > 0.001) {
      const y = 1 - 2 * halton(i + 1, 11), phi = 2 * PI * halton(i + 1, 13), h = Math.sqrt(Math.max(0, 1 - y * y));
      this.sky.position.set(sub.center.x + h * Math.cos(phi) * sub.radius * 4, sub.center.y + y * sub.radius * 4, sub.center.z + h * Math.sin(phi) * sub.radius * 4);
      // an even dome needs 4x the brightness per direction; more of it comes from above than from below
      if (this._sceneLit && this.envLight) {
        // this direction's light has the colour and brightness the scene has there
        const col = this.envLight.probe(h * Math.cos(phi), y, h * Math.sin(phi));
        this.sky.color.setRGB(col[0], col[1], col[2]);
        this.sky.intensity = 4 * PI * this.skyAmount;
      } else this.sky.intensity = 4 * PI * this.skyAmount * (0.6 + 0.4 * y) / 0.6;
    }
  }

  /* ---------- rendering ---------- */

  renderSamples(count) {
    const r = this.renderer, t = this.targets;
    for (let k = 0; k < count; k++) {
      this.setupSample(this.sampleIndex);
      r.setRenderTarget(t.scene);
      r.setClearColor(0x000000, 0);
      r.clear();
      r.render(this.scene, this.sampleCam);
      this.mAccum.uniforms.tSrc.value = t.scene.texture;
      this.fsQuad.material = this.mAccum;
      r.setRenderTarget(t.accum);
      if (this.sampleIndex === 0) { r.setClearColor(0x000000, 0); r.clear(); }
      r.render(this.fsScene, this.fsCam);
      this.sampleIndex++;
    }
  }

  runPass(material, target) {
    this.fsQuad.material = material;
    this.renderer.setRenderTarget(target);
    this.renderer.render(this.fsScene, this.fsCam);
  }

  down(source, target) {
    this.mDown.uniforms.tSrc.value = source.texture;
    this.mDown.uniforms.uTexel.value.set(1 / source.width, 1 / source.height);
    this.runPass(this.mDown, target);
  }

  /** Blur pyramid: list[0] already holds the source; ends with every level summed into list[0]. */
  blurChain(list) {
    for (let i = 1; i < list.length; i++) this.down(list[i - 1], list[i]);
    for (let i = list.length - 2; i >= 0; i--) {
      this.mUp.uniforms.tSrc.value = list[i + 1].texture;
      this.mUp.uniforms.uTexel.value.set(1 / list[i + 1].width, 1 / list[i + 1].height);
      this.runPass(this.mUp, list[i]);
    }
  }

  /** Effects + grade into the target (null = the canvas). output: 1 preview, 2 straight-alpha export. */
  post(target, output) {
    const t = this.targets, f = this.mFinal.uniforms;
    this.mResolve.uniforms.tAccum.value = t.accum.texture;
    this.mResolve.uniforms.uInvCount.value = 1 / Math.max(1, this.sampleIndex);
    const envOn = this.envActive && !!t.envOut;
    f.tEnv.value = envOn ? t.envOut.texture : this.black;
    f.uEnv.value = envOn ? 1 : 0;
    f.uVignette.value = this.vignette;
    this.runPass(this.mResolve, t.comp);

    const bloomOn = this.fx.bloom > 0.001 && t.bloom.length > 1;
    if (bloomOn) {
      this.mBloomPre.uniforms.tSrc.value = t.comp.texture;
      this.runPass(this.mBloomPre, t.bloom[0]);
      this.blurChain(t.bloom);
    }
    const softOn = this.fx.soft && t.soft.length > 1;
    if (softOn) {
      this.down(t.comp, t.soft[0]);
      this.blurChain(t.soft);
    }
    const wrapOn = envOn && this.lightWrap > 0.001;
    const softOnEnv = envOn && (wrapOn || this.envGlow > 0.001);
    const G2 = envOn ? this.sceneGrade : null;
    f.uSceneContrast.value = G2 ? G2.contrast : 1; f.uSceneSat.value = G2 ? G2.sat : 1;
    if (G2) { f.uSceneShadow.value.copy(G2.shadow); f.uSceneHigh.value.copy(G2.high); } else { f.uSceneShadow.value.set(0, 0, 0); f.uSceneHigh.value.set(0, 0, 0); }
    f.uEnvGlow.value = envOn ? this.envGlow : 0;
    if (softOnEnv) {
      this.down(t.envOut, t.envSoft[0]);
      this.down(t.envSoft[0], t.envSoft[1]);
      this.down(t.envSoft[1], t.envSoft[2]);
    }
    f.tEnvSoft.value = softOnEnv ? t.envSoft[2].texture : this.black;
    // with Deadlock's tone curve, the background also gets Deadlock's bloom (basepostprocess_deadlock.vpost): what
    // passes 1.0 after the exposure, blurred over the game's levels (m_flBlurWeight 0, .07, .18, .30, .45) at 0.5
    const gameBloom = envOn && f.uTone.value === 4 && t.envBloom;
    if (gameBloom) {
      const pre = this.mGameBloomPre.uniforms;
      pre.tSrc.value = t.envOut.texture;
      pre.uExposure.value = f.uExposure.value * 1.8650; // the exposure and the curve's exposure bias, as the game measures it
      this.runPass(this.mGameBloomPre, t.envBloom[0]);
      for (let i = 1; i < t.envBloom.length; i++) this.down(t.envBloom[i - 1], t.envBloom[i]);
      [f.tEnvB1, f.tEnvB2, f.tEnvB3, f.tEnvB4].forEach((u, i) => { u.value = t.envBloom[i + 1].texture; });
      f.uEnvBloomW.value.set(0.070259, 0.181076, 0.300013, 0.448652);
    } else {
      [f.tEnvB1, f.tEnvB2, f.tEnvB3, f.tEnvB4].forEach((u) => { u.value = this.black; });
    }
    f.uEnvBloom.value = gameBloom ? (this.gameBloomStrength ?? 0.5) : 0; // m_flBloomStrength
    f.uWrap.value = wrapOn ? this.lightWrap : 0;
    const mistOn = this.fx.mist > 0.001 || wrapOn; // the wrap needs the blurred outline too
    if (mistOn) {
      this.down(t.comp, t.mist[0]);
      this.down(t.mist[0], t.mist[1]);
      this.down(t.mist[1], t.mist[2]);
    }
    f.tComp.value = t.comp.texture;
    f.tBloom.value = bloomOn ? t.bloom[0].texture : this.black;
    f.uBloom.value = bloomOn ? this.fx.bloom / t.bloom.length * 2.2 : 0;
    f.tSoft.value = softOn ? t.soft[0].texture : this.black;
    f.uSoftNorm.value = softOn ? 1 / t.soft.length : 0;
    f.tMist.value = mistOn ? t.mist[2].texture : this.black;
    f.uMist.value = this.fx.mist > 0.001 ? this.fx.mist : 0;
    f.uOutput.value = output;
    const F = this.frameFx;
    const frameOn = envOn && (F.halation > 0.001 || F.streak > 0.001 || F.leak > 0.001 || F.bars > 0.001 || F.scan > 0.001);
    if (!frameOn) {
      this.runPass(this.mFinal, target);
      this.renderer.setRenderTarget(null);
      return;
    }
    // the finished frame first, then the whole-frame finishes over it
    if (!t.frame) {
      const o = { minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, type: THREE.HalfFloatType, depthBuffer: false, stencilBuffer: false };
      t.frame = new THREE.WebGLRenderTarget(t.width, t.height, o);
      t.frameHal = [1, 2, 3, 4, 5, 6].map((k) => new THREE.WebGLRenderTarget(Math.max(4, t.width >> k), Math.max(4, t.height >> k), o));
      t.frameStreak = [0, 1].map(() => new THREE.WebGLRenderTarget(Math.max(4, t.width >> 2), Math.max(4, t.height >> 3), o));
    }
    this.runPass(this.mFinal, t.frame);
    const fr = this.mFrame.uniforms;
    if (F.halation > 0.001) {
      this.mFrameBright.uniforms.tSrc.value = t.frame.texture; this.mFrameBright.uniforms.uLo.value = 0.45;
      this.runPass(this.mFrameBright, t.frameHal[0]);
      this.blurChain(t.frameHal);
    }
    if (F.streak > 0.001) {
      const [a, b] = t.frameStreak;
      this.mFrameBright.uniforms.tSrc.value = t.frame.texture; this.mFrameBright.uniforms.uLo.value = 0.6;
      this.runPass(this.mFrameBright, a);
      const s = this.mStreak.uniforms;
      s.uTexel.value.set(1 / a.width, 1 / a.height);
      let src = a, dst = b;
      for (const step of [1, 5, 25]) { s.tSrc.value = src.texture; s.uStep.value = step; this.runPass(this.mStreak, dst); [src, dst] = [dst, src]; }
      fr.tStreak.value = src.texture;
    } else fr.tStreak.value = this.black;
    fr.tFrame.value = t.frame.texture;
    fr.tHal.value = F.halation > 0.001 ? t.frameHal[0].texture : this.black;
    fr.uHalNorm.value = 1 / t.frameHal.length;
    fr.uRes.value.set(t.width, t.height);
    fr.uSeed.value = f.uSeed.value;
    fr.uHal.value = F.halation; fr.uStreak.value = F.streak; fr.uLeak.value = F.leak; fr.uBars.value = F.bars; fr.uScan.value = F.scan;
    this.runPass(this.mFrame, target);
    this.renderer.setRenderTarget(null);
  }

  /**
   * Call once per animation frame. Renders a few more samples while the picture is still
   * converging and returns true when it drew something.
   */
  frame(interacting = false, moving = false) {
    if (this.exporting || !this.targets) return false;
    if (!this.dirty && this.sampleIndex >= this.targetSamples) return false;
    // While the picture keeps changing (playback, the standing idle), every shown frame has the same number of
    // samples. Adding more between two poses made the shading go rough, smooth, rough... which read as flicker.
    if (moving && !this.dirty) return false;
    if (this.dirty) { this.dirty = false; this.sampleIndex = 0; this.prepare(); this.renderEnv(); }
    const first = this.sampleIndex === 0;
    // the sky light needs several directions before it reads as soft light, even while dragging
    const quick = this.skyAmount > 0.001 ? 8 : this.lens.radius > 0 ? 6 : interacting ? 1 : 2;
    const n = first ? quick : this.batch;
    this.renderSamples(Math.max(1, Math.min(n, this.targetSamples - this.sampleIndex)));
    this.post(null, 1);
    if (this.onOverlay) this.onOverlay(this.renderer, this.viewCam);
    return true;
  }

  /** Repaint the finished picture (for gizmo hover changes) without rendering new samples. */
  redisplay() {
    if (this.exporting || !this.targets || this.sampleIndex === 0) return;
    this.post(null, 1);
    if (this.onOverlay) this.onOverlay(this.renderer, this.viewCam);
  }

  /** Keep the preview responsive: more samples per frame when the GPU keeps up. */
  tuneBatch(frameMs) {
    if (frameMs > 34) this.batch = Math.max(1, this.batch - 1);
    else if (frameMs < 20) this.batch = Math.min(12, this.batch + 1);
  }

  readPixels(target, width, height) {
    const raw = new Uint8Array(width * height * 4);
    this.renderer.readRenderTargetPixels(target, 0, 0, width, height, raw);
    const pixels = new Uint8ClampedArray(width * height * 4);
    const row = width * 4;
    for (let y = 0; y < height; y++) pixels.set(raw.subarray((height - 1 - y) * row, (height - y) * row), y * row);
    return pixels;
  }

  /**
   * Small transparent picture for preset tiles. view = { position, target, fov, center } renders
   * from another camera; without it the user's own shot is used. The preview restarts afterwards.
   */
  renderThumb({ width, height, samples = 6, view = null }) {
    if (this.exporting || !this.targets) return null;
    const key = width + 'x' + height;
    if (!this.thumbTargets.has(key)) {
      const t = this.makeTargets(width, height, 0);
      t.out = new THREE.WebGLRenderTarget(width, height, { depthBuffer: false, type: THREE.UnsignedByteType });
      this.thumbTargets.set(key, t);
    }
    const o = this.orbitCam;
    const saved = {
      targets: this.targets, w: this.width, h: this.height, pos: o.position.clone(), quat: o.quaternion.clone(), target: this.target.clone(),
      fov: this.view.fov, roll: this.view.roll, radius: this.lens.radius, onPrepare: this.onPrepare, center: this.subject.center,
    };
    this.targets = this.thumbTargets.get(key); this.width = width; this.height = height;
    this.lens.radius = 0;
    this.envSuspended = true;
    if (this._sceneLit) this.useStudioLights();
    // a handful of samples is too few for the sky light, so tiles use plain even ambient light instead
    const sky = { amount: this.skyAmount, visible: this.sky.visible, ambient: this.ambient.intensity };
    this.ambient.intensity += this.skyAmount * PI; this.skyAmount = 0; this.sky.visible = false;
    if (view) {
      o.position.copy(view.position); this.target.copy(view.target); o.lookAt(view.target);
      this.view.fov = view.fov; this.view.roll = 0; this.onPrepare = null;
      if (view.center) this.subject.center = view.center;
    }
    this.sampleIndex = 0;
    this.prepare();
    this.renderSamples(samples);
    this.post(this.targets.out, 2);
    const pixels = this.readPixels(this.targets.out, width, height);

    this.targets = saved.targets; this.width = saved.w; this.height = saved.h;
    o.position.copy(saved.pos); o.quaternion.copy(saved.quat); this.target.copy(saved.target);
    this.view.fov = saved.fov; this.view.roll = saved.roll; this.lens.radius = saved.radius;
    this.onPrepare = saved.onPrepare; this.subject.center = saved.center;
    this.skyAmount = sky.amount; this.sky.visible = sky.visible; this.ambient.intensity = sky.ambient;
    this.envSuspended = false;
    this.sampleIndex = 0; this.dirty = true;
    return new ImageData(pixels, width, height);
  }

  /** Render a finished still at any size. Returns { width, height, pixels } (RGBA, straight alpha, top row first). */
  async renderStill({ width, height, samples, onProgress }) {
    if (width > this.maxSize || height > this.maxSize) throw new Error(`This GPU cannot render larger than ${this.maxSize}px.`);
    this.exporting = true;
    this.envSuspended = true;
    if (this._sceneLit) this.useStudioLights();
    try {
      this.allocTargets(width, height, 0);
      const out = this.targets.out = new THREE.WebGLRenderTarget(width, height, { depthBuffer: false, type: THREE.UnsignedByteType });
      this.sampleIndex = 0;
      this.prepare();
      samples = Math.min(samples, this.floatOK ? 4096 : 256);
      let last = performance.now();
      while (this.sampleIndex < samples) {
        this.renderSamples(Math.min(4, samples - this.sampleIndex));
        if (performance.now() - last > 60) {
          onProgress?.(this.sampleIndex / samples);
          await new Promise((res) => setTimeout(res, 0));
          last = performance.now();
        }
      }
      this.post(out, 2);
      return { width, height, pixels: this.readPixels(out, width, height) };
    } finally {
      this.exporting = false;
      this.envSuspended = false;
      this.allocTargets(this.canvasW, this.canvasH, 4);
      this.dirty = true;
    }
  }

  /* ---------- video: one finished frame after another ---------- */

  beginSequence(width, height) {
    if (width > this.maxSize || height > this.maxSize) throw new Error('This GPU cannot render larger than ' + this.maxSize + 'px.');
    this.exporting = true;
    this.allocTargets(width, height, 0);
    this.targets.out = new THREE.WebGLRenderTarget(width, height, { depthBuffer: false, type: THREE.UnsignedByteType });
  }

  /**
   * Render the scene as it is now into one frame. perSample(i, count) is called before every
   * sample so the caller can move the camera a little: samples spread over the time the shutter
   * is open add up to motion blur. Returns raw RGBA, bottom row first, straight alpha.
   */
  renderSequenceFrame({ samples, perSample = null, seed = 1 }) {
    const t = this.targets;
    samples = Math.max(1, Math.min(samples, this.floatOK ? 4096 : 256));
    this.sampleIndex = 0;
    this.prepare();
    this.renderEnv();
    for (let i = 0; i < samples; i++) {
      if (perSample) { perSample(i, samples); this.updateViewCamera(); }
      this.renderSamples(1);
    }
    this.mFinal.uniforms.uSeed.value = seed;
    this.post(t.out, 2);
    const raw = new Uint8Array(t.width * t.height * 4);
    this.renderer.readRenderTargetPixels(t.out, 0, 0, t.width, t.height, raw);
    return raw;
  }

  endSequence() {
    this.exporting = false;
    this.mFinal.uniforms.uSeed.value = 1;
    this.allocTargets(this.canvasW, this.canvasH, 4);
    this.dirty = true;
  }
}
