// Source 2 particle systems (.vpcf), played from the game's own definitions.
//
// The server decompiles a particle system and its children to KV3 text and hands them over as JSON
// (deadlock.js prepareEffects). This file simulates them and draws them with three.js. The behaviour of
// every emitter, initializer, operator, force and renderer below follows Source 2 Viewer's particle
// simulator and spritecard shader (ValveResourceFormat, MIT: ValveResourceFormat/Particles/** and
// Renderer/Shaders/particle_spritecard.*), cut down to what the Deadlock map effects use.
//
// Units are the game's: inches, z up. An effect's object3d holds everything in game space; put it under a
// node that maps game space to the scene (the map's root via GAME_TO_FILE).
import * as THREE from 'three';

const UNIT = 0.0254;
/** game (x, y, z) -> the map file's axes (y, z, x) in metres */
export const GAME_TO_FILE = new THREE.Matrix4().set(0, UNIT, 0, 0, 0, 0, UNIT, 0, UNIT, 0, 0, 0, 0, 0, 0, 1);
/** The game's particle systems step at the frame rate; a fixed step keeps every render the same. */
const STEP = 1 / 60;

const url = (rel) => '/api/dl/c/' + rel.split('/').map(encodeURIComponent).join('/');

/* ---------- fields ---------- */

const F = { POS: 0, LIFE: 1, PREV: 2, RADIUS: 3, ROLL: 4, ROLL_SPEED: 5, COLOR: 6, ALPHA: 7, CREATED: 8, SEQ: 9, TRAIL: 10, ID: 11, YAW: 12, SEQ2: 13, ALPHA2: 16, SVEC: 17, SFLOAT: 18, PITCH: 20, NORMAL: 21, GLOW: 22, EXTRA1: 39, EXTRA2: 40 };
const VECTOR_FIELDS = new Set([0, 2, 6, 15, 17, 21, 22, 30]);
const ANGLE_FIELDS = new Set([4, 5, 12, 20]);
/** A plain value: a number, or a float input that is a literal (the full definitions spell most numbers that way). */
const field = (v, d) => {
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v && typeof v === 'object' && !Array.isArray(v) && (v.m_nType === undefined || v.m_nType === 'PF_TYPE_LITERAL') && typeof v.m_flLiteralValue === 'number') return v.m_flLiteralValue;
  return d;
};
const setRange = (f) => (f === F.ALPHA || f === F.ALPHA2 ? [0, 1] : f === F.RADIUS || f === F.TRAIL ? [0, Infinity] : [-Infinity, Infinity]);

/* ---------- random numbers: seeded, so a frame looks the same on every render ---------- */

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function unitBall(rand) {
  for (;;) {
    const x = rand() * 2 - 1, y = rand() * 2 - 1, z = rand() * 2 - 1, l = x * x + y * y + z * z;
    if (l <= 1 && l > 1e-6) return [x, y, z, Math.sqrt(l)];
  }
}

/* ---------- curves and mappings (AttributeMapping, PiecewiseCurve) ---------- */

function makeCurve(c, looped) {
  const keys = c?.m_spline || [], tangents = c?.m_tangents || [];
  const n = Math.min(keys.length, tangents.length || keys.length);
  const x = [], y = [], si = [], so = [];
  for (let i = 0; i < n; i++) {
    x.push(i ? Math.max(keys[i].x, x[i - 1] + 1e-4) : keys[i].x);
    y.push(keys[i].y); si.push(keys[i].m_flSlopeIncoming || 0); so.push(keys[i].m_flSlopeOutgoing || 0);
  }
  const type = (s) => ({ CURVE_TANGENT_LINEAR: 'lin', CURVE_TANGENT_FREE: 'free', CURVE_TANGENT_MIRROR: 'mirror', CURVE_TANGENT_SINE: 'sine', CURVE_TANGENT_FLAT: 'flat' })[s] || 'spline';
  const last = n - 1;
  for (let i = 0; i <= last; i++) {
    const tin = type(tangents[i]?.m_nIncomingTangent), tout = type(tangents[i]?.m_nOutgoingTangent);
    let dxP = 0, dyP = 0, sP = 0, dxN = 0, dyN = 0, sN = 0, sC = 0;
    if (i > 0) { dyP = y[i] - y[i - 1]; dxP = x[i] - x[i - 1]; sP = dyP / dxP; }
    if (i < last) { if (i > 0) sC = (y[i + 1] - y[i - 1]) / (x[i + 1] - x[i - 1]); dyN = y[i + 1] - y[i]; dxN = x[i + 1] - x[i]; sN = dyN / dxN; } else if (i > 0) sC = sP;
    if (i === 0) sC = sN;
    const steep = 1.60305, shallow = 0.0413377;
    si[i] = tin === 'lin' ? sP : tin === 'spline' ? sC : tin === 'free' ? si[i] : tin === 'sine' ? (dxP === 0 ? 1 : 1 / dxP) * (dyP <= 0 ? -steep : -shallow) : 0;
    so[i] = tout === 'lin' ? sN : tout === 'spline' ? sC : tout === 'free' ? so[i] : tout === 'mirror' ? si[i] : tout === 'sine' ? (dxN === 0 ? 1 : 1 / dxN) * (dyN <= 0 ? shallow : steep) : 0;
    if (tin === 'mirror') si[i] = so[i];
  }
  const dmin = c?.m_vDomainMins || [0, -Infinity], dmax = c?.m_vDomainMaxs || [1, Infinity];
  return (v) => {
    if (n < 2) return 0;
    if (looped && dmax[0] !== 0) v = (((v / dmax[0]) % 1) + 1) % 1 * dmax[0];
    let lo = 1, hi = last;
    while (lo < hi) { const m = (lo + hi) >> 1; if (x[m] < v) lo = m + 1; else hi = m; }
    const e = lo, s = e - 1, dx = x[e] - x[s];
    let t = v - x[s]; if (dx !== 0) t /= dx;
    t = Math.min(Math.max(t, 0), 1);
    const t2 = t * t, t3 = t2 * t;
    const r = (2 * t3 - 3 * t2 + 1) * y[s] + (t3 - 2 * t2 + t) * so[s] * dx + (-2 * t3 + 3 * t2) * y[e] + (t3 - t2) * si[e] * dx;
    return Math.min(Math.max(r, dmin[1]), dmax[1]);
  };
}
function biasFrom(x, param, type) {
  if (type === 'PF_BIAS_TYPE_EXPONENTIAL') {
    const e = param >= 0 ? 1 - Math.min(Math.max(param, 0), 1) : 20 - Math.min(Math.max(param + 1, 0), 1) * 19;
    if (e <= 0) return 1;
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    return Math.pow(x, Math.min(e, 20));
  }
  const b = Math.min(Math.max((param + 1) * 0.5, 0), 1);
  if (b <= 0) return 0;
  if (b >= 1) return 1;
  const bias = (v, bb) => v / ((1 - v) * (1 / bb - 2) + 1);
  if (type === 'PF_BIAS_TYPE_GAIN') return x < 0.5 ? bias(x + x, b) * 0.5 : 1 - bias(2 - x - x, b) * 0.5;
  return bias(x, b);
}
function makeMapping(d) {
  const looped = d.m_nInputMode === 'PF_INPUT_MODE_LOOPED';
  switch (d.m_nMapType) {
    case 'PF_MAP_TYPE_MULT': { const k = field(d.m_flMultFactor, 1); return (v) => v * k; }
    case 'PF_MAP_TYPE_REMAP':
    case 'PF_MAP_TYPE_REMAP_BIASED': {
      const i0 = field(d.m_flInput0, 0), i1 = field(d.m_flInput1, 1), o0 = field(d.m_flOutput0, 0), o1 = field(d.m_flOutput1, 1);
      const biased = d.m_nMapType === 'PF_MAP_TYPE_REMAP_BIASED';
      return (v) => {
        if (looped && i1 !== 0) v = i1 * ((((v / i1) % 1) + 1) % 1);
        let f = i1 - i0 === 0 ? (i0 <= v ? 1 : 0) : (v - i0) / (i1 - i0);
        if (biased) f = biasFrom(Math.min(f, 1), field(d.m_flBiasParameter, 0), d.m_nBiasType);
        const r = o0 + (o1 - o0) * f;
        return Math.min(Math.max(r, Math.min(o0, o1)), Math.max(o0, o1));
      };
    }
    case 'PF_MAP_TYPE_CURVE': return makeCurve(d.m_Curve, looped);
    case 'PF_MAP_TYPE_ROUND': return (v) => Math.round(v);
    case 'PF_MAP_TYPE_MIN': { const c = field(d.m_flCompareValue, 0); return (v) => Math.min(v, c); }
    case 'PF_MAP_TYPE_MAX': { const c = field(d.m_flCompareValue, 0); return (v) => Math.max(v, c); }
    default: return (v) => v;
  }
}

/* ---------- inputs ---------- */

/** A float input (CParticleFloatInput): (sys, particle?) -> number. */
function num(d, fallback = 0) {
  if (d === undefined || d === null) return () => fallback;
  if (typeof d === 'number') return () => d;
  if (typeof d !== 'object') return () => fallback;
  const map = makeMapping(d);
  switch (d.m_nType) {
    case undefined:
    case 'PF_TYPE_LITERAL': { const v = field(d.m_flLiteralValue, fallback); return () => v; }
    case 'PF_TYPE_RANDOM_UNIFORM':
    case 'PF_TYPE_RANDOM_BIASED': {
      const lo = field(d.m_flRandomMin, 0), hi = field(d.m_flRandomMax, 1), flip = !!d.m_bHasRandomSignFlip;
      const biased = d.m_nType === 'PF_TYPE_RANDOM_BIASED';
      return (s) => {
        let x = s.rand();
        if (biased) x = biasFrom(Math.min(1, x), field(d.m_flBiasParameter, 0), d.m_nBiasType);
        const v = Math.min(Math.max(lo + (hi - lo) * x, Math.min(lo, hi)), Math.max(lo, hi));
        return flip && s.rand() < 0.5 ? -v : v;
      };
    }
    case 'PF_TYPE_COLLECTION_AGE':
    case 'PF_TYPE_CONTROL_POINT_CHANGE_AGE': return (s) => map(s.age);
    case 'PF_TYPE_ENDCAP_AGE': return () => map(0);
    case 'PF_TYPE_PARTICLE_AGE': return (s, p) => map(p ? s.time - p.s[F.CREATED] : 0);
    case 'PF_TYPE_PARTICLE_AGE_NORMALIZED': return (s, p) => map(p && p.s[F.LIFE] > 0 ? (s.time - p.s[F.CREATED]) / p.s[F.LIFE] : 0);
    case 'PF_TYPE_CONTROL_POINT_COMPONENT': {
      const cp = field(d.m_nControlPoint, 0), c = Math.min(Math.max(field(d.m_nVectorComponent, 0), 0), 2);
      return (s) => map(s.cp(cp).pos[c]);
    }
    case 'PF_TYPE_PARTICLE_FLOAT': {
      const f = field(d.m_nScalarAttribute, F.RADIUS);
      return (s, p) => map(p ? (ANGLE_FIELDS.has(f) ? (p.s[f] * 180) / Math.PI : p.s[f]) : 0);
    }
    case 'PF_TYPE_PARTICLE_NUMBER': return (s, p) => map(p ? p.index : 0);
    case 'PF_TYPE_PARTICLE_NUMBER_NORMALIZED': return (s, p) => map(p ? p.index / Math.max(1, s.max) : 0);
    case 'PF_TYPE_PARTICLE_DETAIL_LEVEL': { const v = field(d.m_flLOD0, 0); return () => v; }
    default: { const v = field(d.m_flLiteralValue, fallback); return () => map(v); }
  }
}

const vecOf = (a, d = [0, 0, 0]) => (Array.isArray(a) && a.length >= 3 ? [+a[0], +a[1], +a[2]] : d.slice());
/** A vector input (CParticleCollectionVecInput): (sys, particle?) -> [x, y, z]. */
function vec(d, fallback = [0, 0, 0]) {
  if (d === undefined || d === null) return () => fallback.slice();
  if (Array.isArray(d)) { const v = vecOf(d, fallback); return () => v.slice(); }
  if (typeof d !== 'object') return () => fallback.slice();
  switch (d.m_nType) {
    case undefined:
    case 'PVEC_TYPE_LITERAL': { const v = vecOf(d.m_vLiteralValue, fallback); return () => v.slice(); }
    case 'PVEC_TYPE_LITERAL_COLOR': { const c = d.m_LiteralColor || [255, 255, 255]; const v = [c[0] / 255, c[1] / 255, c[2] / 255]; return () => v.slice(); }
    case 'PVEC_TYPE_CP_VALUE': {
      const cp = field(d.m_nControlPoint, 0), k = vecOf(d.m_vCPValueScale, [1, 1, 1]), lit = vecOf(d.m_vLiteralValue, fallback);
      // a control point the game does not set (a map's info_particle_system sets only its own position) reads as
      // the input's literal value
      return (s) => { if (!s.env.cps[cp]) return lit.slice(); const p = s.cp(cp).pos; return [p[0] * k[0], p[1] * k[1], p[2] * k[2]]; };
    }
    case 'PVEC_TYPE_FLOAT_COMPONENTS': {
      const x = num(d.m_FloatComponentX), y = num(d.m_FloatComponentY), z = num(d.m_FloatComponentZ);
      return (s, p) => [x(s, p), y(s, p), z(s, p)];
    }
    case 'PVEC_TYPE_RANDOM_UNIFORM':
    case 'PVEC_TYPE_RANDOM_UNIFORM_OFFSET': {
      const lo = vecOf(d.m_vRandomMin), hi = vecOf(d.m_vRandomMax);
      const off = d.m_nType === 'PVEC_TYPE_RANDOM_UNIFORM_OFFSET', attr = field(d.m_nVectorAttribute, F.COLOR), sc = vecOf(d.m_vVectorAttributeScale, [1, 1, 1]);
      return (s, p) => {
        const v = [0, 1, 2].map((i) => lo[i] + (hi[i] - lo[i]) * s.rand());
        if (off && p) { const a = p.v[attr] || [0, 0, 0]; for (let i = 0; i < 3; i++) v[i] += a[i] * sc[i]; }
        return v;
      };
    }
    case 'PVEC_TYPE_PARTICLE_VECTOR': { const f = field(d.m_nVectorAttribute, F.COLOR); return (s, p) => (p?.v[f] || [0, 0, 0]).slice(); }
    default: { const v = vecOf(d.m_vLiteralValue, fallback); return () => v.slice(); }
  }
}

/* ---------- control points ---------- */

/** Source's angles (pitch, yaw, roll in degrees) as a rotation matrix (columns: forward, left, up). */
export function anglesToMatrix([pitch = 0, yaw = 0, roll = 0] = []) {
  const d = Math.PI / 180;
  return new THREE.Matrix4().makeRotationZ(yaw * d).multiply(new THREE.Matrix4().makeRotationY(pitch * d)).multiply(new THREE.Matrix4().makeRotationX(roll * d));
}
const rotate = (m, v) => { const e = m.elements; return [e[0] * v[0] + e[4] * v[1] + e[8] * v[2], e[1] * v[0] + e[5] * v[1] + e[9] * v[2], e[2] * v[0] + e[6] * v[1] + e[10] * v[2]]; };

/* ---------- the noise behind C_OP_CurlNoiseForce ---------- */

function hash3(x, y, z) {
  let h = Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(z, 2147483647);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
function valueNoise(x, y, z, k) {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z), fx = x - xi, fy = y - yi, fz = z - zi;
  const s = (t) => t * t * (3 - 2 * t), u = s(fx), v = s(fy), w = s(fz);
  const h = (a, b, c) => hash3(a + k * 101, b, c) * 2 - 1;
  const l = (a, b, t) => a + (b - a) * t;
  return l(l(l(h(xi, yi, zi), h(xi + 1, yi, zi), u), l(h(xi, yi + 1, zi), h(xi + 1, yi + 1, zi), u), v),
    l(l(h(xi, yi, zi + 1), h(xi + 1, yi, zi + 1), u), l(h(xi, yi + 1, zi + 1), h(xi + 1, yi + 1, zi + 1), u), v), w);
}
function curl3(x, y, z) {
  const e = 0.1, p = (k, a, b, c) => valueNoise(a, b, c, k);
  const d = (k, ax) => (p(k, x + (ax === 0 ? e : 0), y + (ax === 1 ? e : 0), z + (ax === 2 ? e : 0)) - p(k, x - (ax === 0 ? e : 0), y - (ax === 1 ? e : 0), z - (ax === 2 ? e : 0))) / (2 * e);
  return [d(2, 1) - d(1, 2), d(0, 2) - d(2, 0), d(1, 0) - d(0, 1)];
}

/* ---------- functions ---------- */

/** Whether an operator runs while the system is alive (the end cap, when it dies, is never played here). */
const runsAlive = (op) => op.m_nOpEndCapState !== 'PARTICLE_ENDCAP_ENDCAP_ON' && !op.m_bDisableOperator;

function applySet(method, value, initial, current, dt) {
  switch (method) {
    case 'PARTICLE_SET_SCALE_INITIAL_VALUE': return value * initial;
    case 'PARTICLE_SET_ADD_TO_INITIAL_VALUE': return value + initial;
    case 'PARTICLE_SET_SCALE_CURRENT_VALUE': return value * current;
    case 'PARTICLE_SET_ADD_TO_CURRENT_VALUE': return value + current;
    case 'PARTICLE_SET_RAMP_CURRENT_VALUE': return current + value * dt;
    default: return value;
  }
}
const getScalar = (p, f) => p.s[f];
const getVector = (p, f) => p.v[f] || (p.v[f] = [0, 0, 0]);

function makeEmitter(d) {
  switch (d._class) {
    case 'C_OP_InstantaneousEmitter': {
      const count = num(d.m_nParticlesToEmit, 100), start = num(d.m_flStartTime, 0);
      let done = false;
      return { reset() { done = false; }, emit(s, t0, t1, out) { if (done) return; const at = start(s); if (at > t1) return; done = true; const n = Math.max(0, Math.floor(count(s))); for (let i = 0; i < n; i++) out.push(Math.max(at, t0)); } };
    }
    case 'C_OP_ContinuousEmitter': {
      const rate = num(d.m_flEmitRate, 100), dur = num(d.m_flEmissionDuration, 0), start = num(d.m_flStartTime, 0);
      let acc = 0;
      return {
        reset() { acc = 0; },
        emit(s, t0, t1, out) {
          const st = start(s), du = dur(s);
          const a = Math.max(t0, st), b = du > 0 ? Math.min(t1, st + du) : t1;
          if (b <= a) return;
          const r = Math.max(0, rate(s));
          const before = acc;
          acc += r * (b - a);
          const n = Math.floor(acc) - Math.floor(before);
          for (let i = 0; i < n; i++) out.push(a + ((i + 1) / (n + 1)) * (b - a));
        },
      };
    }
    default: return null;
  }
}

function makeInitializer(d, sys) {
  switch (d._class) {
    case 'C_INIT_CreateWithinSphereTransform':
    case 'C_INIT_CreateWithinSphere': {
      const rMin = num(d.m_fRadiusMin), rMax = num(d.m_fRadiusMax), sMin = num(d.m_fSpeedMin), sMax = num(d.m_fSpeedMax);
      const lMin = vec(d.m_LocalCoordinateSystemSpeedMin), lMax = vec(d.m_LocalCoordinateSystemSpeedMax);
      const bias = vec(d.m_vecDistanceBias, [1, 1, 1]), abs = vecOf(d.m_vecDistanceBiasAbs, [0, 0, 0]);
      const cpIndex = d.m_TransformInput?.m_nControlPoint ?? d.m_nControlPointNumber ?? 0, local = !!d.m_bLocalCoords;
      const exp = field(d.m_fSpeedRandExp, 1);
      return (s, p) => {
        const [rx, ry, rz, frac] = unitBall(s.rand);
        const r = [rx, ry, rz];
        for (let i = 0; i < 3; i++) if (abs[i]) r[i] = Math.abs(r[i]);
        const b = bias(s, p);
        let dir = [r[0] * b[0], r[1] * b[1], r[2] * b[2]];
        const l = Math.hypot(...dir) || 1; dir = dir.map((x) => x / l);
        const cp = s.cp(cpIndex);
        if (local) dir = rotate(cp.rot, dir);
        const dist = rMin(s, p) + (rMax(s, p) - rMin(s, p)) * frac;
        const pos = [cp.pos[0] + dir[0] * dist, cp.pos[1] + dir[1] * dist, cp.pos[2] + dir[2] * dist];
        const speed = sMin(s, p) + (sMax(s, p) - sMin(s, p)) * Math.pow(s.rand(), exp);
        const lo = lMin(s, p), hi = lMax(s, p);
        const ls = rotate(cp.rot, [0, 1, 2].map((i) => lo[i] + (hi[i] - lo[i]) * s.rand()));
        const vel = [dir[0] * speed + ls[0], dir[1] * speed + ls[1], dir[2] * speed + ls[2]];
        p.v[F.POS] = pos;
        p.v[F.PREV] = [pos[0] - vel[0] * STEP, pos[1] - vel[1] * STEP, pos[2] - vel[2] * STEP];
      };
    }
    case 'C_INIT_CreateWithinBox': {
      const lo = vec(d.m_vecMin), hi = vec(d.m_vecMax), cpIndex = field(d.m_nControlPointNumber, 0), local = !!d.m_bLocalSpace;
      return (s, p) => {
        const a = lo(s, p), b = hi(s, p);
        let off = [0, 1, 2].map((i) => a[i] + (b[i] - a[i]) * s.rand());
        const cp = s.cp(cpIndex);
        if (local) off = rotate(cp.rot, off);
        const pos = [cp.pos[0] + off[0], cp.pos[1] + off[1], cp.pos[2] + off[2]];
        p.v[F.POS] = pos; p.v[F.PREV] = pos.slice();
      };
    }
    case 'C_INIT_InitFloat': {
      const out = field(d.m_nOutputField, F.RADIUS), value = num(d.m_InputValue), method = d.m_nSetMethod;
      if (VECTOR_FIELDS.has(out)) return null;
      const [lo, hi] = setRange(out);
      return (s, p) => {
        let v = value(s, p);
        if (ANGLE_FIELDS.has(out)) v = (v * Math.PI) / 180;
        p.s[out] = Math.min(Math.max(applySet(method, v, p.s[out], p.s[out], STEP), lo), hi);
      };
    }
    case 'C_INIT_InitVec': {
      const out = field(d.m_nOutputField, F.COLOR), value = vec(d.m_InputValue), method = d.m_nSetMethod;
      return (s, p) => {
        const v = value(s, p), cur = getVector(p, out);
        p.v[out] = v.map((x, i) => applySet(method, x, cur[i], cur[i], STEP));
      };
    }
    case 'C_INIT_PositionOffset': {
      const lo = vec(d.m_OffsetMin), hi = vec(d.m_OffsetMax), local = !!d.m_bLocalCoords, prop = !!d.m_bProportional;
      const cpIndex = d.m_TransformInput?.m_nControlPoint ?? 0;
      return (s, p) => {
        const a = lo(s, p), b = hi(s, p);
        let off = [0, 1, 2].map((i) => a[i] + (b[i] - a[i]) * s.rand());
        if (prop) off = off.map((x) => x * p.s[F.RADIUS]);
        if (local) off = rotate(s.cp(cpIndex).rot, off);
        for (const f of [F.POS, F.PREV]) { const v = getVector(p, f); for (let i = 0; i < 3; i++) v[i] += off[i]; }
      };
    }
    case 'C_INIT_RandomSequence': {
      const lo = field(d.m_nSequenceMin, 0), hi = field(d.m_nSequenceMax, 0);
      return (s, p) => { p.s[F.SEQ] = lo + Math.floor(s.rand() * (hi - lo + 1)); };
    }
    case 'C_INIT_RandomYawFlip': {
      const pct = field(d.m_flPercent, 0.5);
      return (s, p) => { if (s.rand() < pct) p.s[F.YAW] += Math.PI; };
    }
    case 'C_INIT_RingWave': {
      const radius = num(d.m_flInitialRadius), thick = num(d.m_flThickness), perOrbit = num(d.m_flParticlesPerOrbit, -1);
      const sMin = num(d.m_flInitialSpeedMin), sMax = num(d.m_flInitialSpeedMax), even = !!d.m_bEvenDistribution;
      const xyOnly = d.m_bXYVelocityOnly !== false, cpIndex = d.m_TransformInput?.m_nControlPoint ?? 0;
      let orbit = 0;
      const init = (s, p) => {
        orbit++;
        const t = unitBall(s.rand), th = thick(s, p), r = radius(s, p);
        const po = perOrbit(s);
        const ang = even ? orbit * ((Math.PI * 2) / Math.max(1, po === -1 ? s.count : po)) : orbit * (s.rand() * Math.PI * 2);
        const cp = s.cp(cpIndex);
        const ring = rotate(cp.rot, [r * Math.cos(ang) + t[0] * th, r * Math.sin(ang) + t[1] * th, t[2] * th]);
        const pos = [cp.pos[0] + ring[0], cp.pos[1] + ring[1], cp.pos[2] + ring[2]];
        const out = ring.slice(); const l = Math.hypot(...out) || 1;
        const speed = sMin(s, p) + (sMax(s, p) - sMin(s, p)) * s.rand();
        const prev = [0, 1, 2].map((i) => pos[i] - (out[i] / l) * speed * STEP);
        if (xyOnly) prev[2] = pos[2];
        p.v[F.POS] = pos; p.v[F.PREV] = prev;
      };
      init.reset = () => { orbit = 0; };
      return init;
    }
    case 'C_INIT_VelocityRandom': {
      const lo = vec(d.m_LocalCoordinateSystemSpeedMin), hi = vec(d.m_LocalCoordinateSystemSpeedMax);
      const sMin = num(d.m_fSpeedMin), sMax = num(d.m_fSpeedMax), cpIndex = field(d.m_nControlPointNumber, 0), ignoreDT = !!d.m_bIgnoreDT;
      return (s, p) => {
        const a = lo(s, p), b = hi(s, p);
        let v = rotate(s.cp(cpIndex).rot, [0, 1, 2].map((i) => a[i] + (b[i] - a[i]) * s.rand()));
        const s0 = sMin(s, p), s1 = sMax(s, p);
        if (s0 || s1) { const [x, y, z] = unitBall(s.rand); const l = Math.hypot(x, y, z) || 1; const sp = s0 + (s1 - s0) * s.rand(); v = [v[0] + (x / l) * sp, v[1] + (y / l) * sp, v[2] + (z / l) * sp]; }
        const k = ignoreDT ? 1 : STEP, prev = getVector(p, F.PREV);
        for (let i = 0; i < 3; i++) prev[i] -= v[i] * k;
      };
    }
    case 'C_INIT_RandomLifeTime': {
      const lo = field(d.m_fLifetimeMin, 0), hi = field(d.m_fLifetimeMax, 0);
      return (s, p) => { p.s[F.LIFE] = lo + (hi - lo) * s.rand(); };
    }
    case 'C_INIT_RandomRadius': {
      const lo = field(d.m_flRadiusMin, 1), hi = field(d.m_flRadiusMax, 1);
      return (s, p) => { p.s[F.RADIUS] = lo + (hi - lo) * s.rand(); };
    }
    case 'C_INIT_RandomAlpha': {
      const lo = field(d.m_nAlphaMin, 255), hi = field(d.m_nAlphaMax, 255);
      return (s, p) => { p.s[F.ALPHA] = (lo + (hi - lo) * s.rand()) / 255; };
    }
    case 'C_INIT_RandomRotation': {
      const lo = field(d.m_flDegreesMin, 0), hi = field(d.m_flDegreesMax, 360), off = field(d.m_flDegrees, 0), f = field(d.m_nFieldOutput, F.ROLL);
      return (s, p) => { p.s[f] = ((off + lo + (hi - lo) * s.rand()) * Math.PI) / 180; };
    }
    default:
      sys.unsupported.add(d._class);
      return null;
  }
}

function makeOperator(d, sys) {
  if (!runsAlive(d)) return null;
  switch (d._class) {
    case 'C_OP_Decay': return (s, p) => { if (s.time - p.s[F.CREATED] >= p.s[F.LIFE]) p.dead = true; };
    case 'C_OP_BasicMovement': {
      const gravity = vec(d.m_Gravity), drag = num(d.m_fDrag);
      return { movement: true, run(s, dt) {
        const g = gravity(s), k = Math.pow(1 - Math.min(Math.max(drag(s), 0), 0.999999), dt * 30);
        for (const p of s.particles) {
          const pos = p.v[F.POS], prev = p.v[F.PREV], f = s.force(p);
          const acc = [g[0] + f[0], g[1] + f[1], g[2] + f[2]];
          for (let i = 0; i < 3; i++) { const step = (pos[i] - prev[i]) * k + acc[i] * dt * dt; prev[i] = pos[i]; pos[i] += step; }
        }
      } };
    }
    case 'C_OP_SetFloat': {
      const out = field(d.m_nOutputField, F.RADIUS), value = num(d.m_InputValue), lerp = num(d.m_Lerp, 1), method = d.m_nSetMethod;
      if (VECTOR_FIELDS.has(out)) return null;
      const [lo, hi] = setRange(out);
      const toRad = ANGLE_FIELDS.has(out) && method !== 'PARTICLE_SET_SCALE_INITIAL_VALUE' && method !== 'PARTICLE_SET_SCALE_CURRENT_VALUE';
      return (s, p) => {
        let v = value(s, p); if (toRad) v = (v * Math.PI) / 180;
        const target = Math.min(Math.max(applySet(method, v, p.init[out] ?? p.s[out], p.s[out], STEP), lo), hi);
        const l = Math.min(Math.max(lerp(s, p), 0), 1);
        p.s[out] = p.s[out] + (target - p.s[out]) * l;
      };
    }
    case 'C_OP_SetVec': {
      const out = field(d.m_nOutputField, F.COLOR), value = vec(d.m_InputValue), lerp = num(d.m_Lerp, 1), method = d.m_nSetMethod;
      const clamp = out === F.COLOR || out === F.GLOW;
      return (s, p) => {
        const v = value(s, p), cur = getVector(p, out), init = p.initV[out] || cur;
        const l = Math.min(Math.max(lerp(s, p), 0), 1);
        for (let i = 0; i < 3; i++) {
          let t = applySet(method, v[i], init[i], cur[i], STEP);
          if (clamp) t = Math.min(Math.max(t, 0), 1);
          cur[i] = cur[i] + (t - cur[i]) * l;
        }
      };
    }
    case 'C_OP_RampScalarLinearSimple': {
      const f = field(d.m_nField, F.ALPHA), rate = field(d.m_Rate, 0), st = field(d.m_flStartTime, 0), et = field(d.m_flEndTime, 1);
      return (s, p) => { const age = s.time - p.s[F.CREATED]; if (age >= st && age <= et) p.s[f] += rate * STEP; };
    }
    case 'C_OP_InterpolateRadius': {
      const st = field(d.m_flStartTime, 0), et = field(d.m_flEndTime, 1), s0 = num(d.m_flStartScale, 1), s1 = num(d.m_flEndScale, 1);
      const ease = !!d.m_bEaseInAndOut, bias = field(d.m_flBias, 0) || 0.5;
      if (et <= st) return null;
      return (s, p) => {
        const life = p.s[F.LIFE]; if (!(life > 0)) return;
        const t = (s.time - p.s[F.CREATED]) / life, frac = STEP / life;
        if (t < st || t > et + frac) return;
        let k = (t - st) / (et - st);
        if (ease) k = k * k * (3 - 2 * k); else if (bias !== 0.5) k = k / ((1 - k) * (1 / bias - 2) + 1);
        const a = s0(s, p), b = s1(s, p);
        p.s[F.RADIUS] = (p.init[F.RADIUS] ?? p.s[F.RADIUS]) * Math.min(Math.max(a + (b - a) * k, Math.min(a, b)), Math.max(a, b));
      };
    }
    case 'C_OP_ColorInterpolate': {
      const fade = (d.m_ColorFade || [255, 255, 255]).map((c) => c / 255), st = field(d.m_flFadeStartTime, 0), et = field(d.m_flFadeEndTime, 1), out = field(d.m_nFieldOutput, F.COLOR), ease = !!d.m_bEaseInOut;
      if (et === st) return null;
      // the fade colour is authored in gamma space, like every particle colour
      return (s, p) => {
        const life = p.s[F.LIFE]; if (!(life > 0)) return;
        let k = Math.min(Math.max(((s.time - p.s[F.CREATED]) / life - st) / (et - st), 0), 1);
        if (ease) k = k * k * (3 - 2 * k);
        const init = p.initV[out] || getVector(p, out), cur = getVector(p, out);
        for (let i = 0; i < 3; i++) cur[i] = init[i] + (fade[i] - init[i]) * k;
      };
    }
    case 'C_OP_SpinUpdate': return (s, p) => { p.s[F.ROLL] += p.s[F.ROLL_SPEED] * STEP; };
    case 'C_OP_PositionLock': // the control points of a map effect never move
    case 'C_OP_EndCapTimedDecay':
    case 'C_OP_LerpEndCapScalar':
      return null;
    default:
      sys.unsupported.add(d._class);
      return null;
  }
}

function makeForce(d, sys) {
  if (!runsAlive(d)) return null;
  switch (d._class) {
    case 'C_OP_CurlNoiseForce': {
      const freq = vec(d.m_vecNoiseFreq, [0.02, 0.02, 0.02]), scale = vec(d.m_vecNoiseScale, [1000, 1000, 1000]), off = vec(d.m_vecOffset), rate = vec(d.m_vecOffsetRate);
      return (s, p) => {
        const f = freq(s, p), k = scale(s, p), o = off(s, p), r = rate(s, p), pos = p.v[F.POS];
        const c = curl3(o[0] + s.age * r[0] + pos[0] * f[0], o[1] + s.age * r[1] + pos[1] * f[1], o[2] + s.age * r[2] + pos[2] * f[2]);
        return [c[0] * k[0], c[1] * k[1], c[2] * k[2]];
      };
    }
    case 'C_OP_AttractToControlPoint': {
      const comp = vecOf(d.m_vecComponentScale, [1, 1, 1]), amount = num(d.m_fForceAmount, 100), minDist = num(d.m_fMinimumDistance), falloff = field(d.m_fFalloffPower, 2);
      const cpIndex = d.m_TransformInput?.m_nControlPoint ?? 0;
      return (s, p) => {
        const cp = s.cp(cpIndex), pos = p.v[F.POS];
        const diff = [pos[0] - cp.pos[0], pos[1] - cp.pos[1], pos[2] - cp.pos[2]];
        let dist = Math.hypot(...diff);
        if (dist < minDist(s, p)) dist = 1;
        if (dist <= 1e-6) return [0, 0, 0];
        const mag = (amount(s, p) / dist) * Math.pow(dist, -falloff);
        const sc = rotate(cp.rot, comp);
        return diff.map((x, i) => -x * mag * sc[i]);
      };
    }
    case 'C_OP_LocalAccelerationForce': {
      const accel = vec(d.m_vecAccel), cpIndex = field(d.m_nCP, 0);
      return (s) => rotate(s.cp(cpIndex).rot, accel(s));
    }
    default:
      sys.unsupported.add(d._class);
      return null;
  }
}

/* ---------- one particle system ---------- */

class System {
  constructor(def, env, depth = 0) {
    this.def = def;
    this.env = env;
    this.serial = (env.systems = (env.systems || 0) + 1); // the order systems are made in: their seeds
    this.unsupported = new Set();
    this.max = Math.max(1, field(def.m_nMaxParticles, 1000));
    const cc = def.m_ConstantColor || [255, 255, 255, 255];
    this.constants = {
      radius: field(def.m_flConstantRadius, 5), life: field(def.m_flConstantLifespan, 1), roll: field(def.m_flConstantRotation, 0),
      rollSpeed: field(def.m_flConstantRotationSpeed, 0), seq: field(def.m_nConstantSequenceNumber, 0),
      color: [cc[0] / 255, cc[1] / 255, cc[2] / 255], alpha: (cc[3] ?? 255) / 255,
    };
    this.emitters = (def.m_Emitters || []).map(makeEmitter).filter(Boolean);
    this.initializers = (def.m_Initializers || []).filter(runsAlive).map((d) => makeInitializer(d, this)).filter(Boolean);
    const ops = (def.m_Operators || []).map((d) => makeOperator(d, this)).filter(Boolean);
    this.operators = ops;
    this.forces = (def.m_ForceGenerators || []).map((d) => makeForce(d, this)).filter(Boolean);
    this.renderers = (def.m_Renderers || []).filter((r) => !r.m_bDisableOperator);
    this.children = (def.children || []).filter((c) => !c.endCap && c.def).map((c) => new System(c.def, env, depth + 1));
    this.reset();
  }
  reset() {
    this.particles = [];
    this.age = 0;
    this.nextId = 0;
    this.rand = rng(Math.imul(this.env.seed, 7919) + this.serial * 104729);
    for (const e of this.emitters) e.reset();
    for (const i of this.initializers) i.reset?.();
    for (const c of this.children) c.reset();
  }
  cp(i) { return this.env.cps[i] || this.env.cps[0]; }
  get time() { return this.age; }
  get count() { return this.particles.length; }
  force(p) {
    const sum = [0, 0, 0];
    for (const f of this.forces) { const v = f(this, p); sum[0] += v[0]; sum[1] += v[1]; sum[2] += v[2]; }
    return sum;
  }
  spawn(at) {
    if (this.particles.length >= this.max) return;
    const c = this.constants;
    const p = { s: new Float64Array(48), v: {}, init: {}, initV: {}, index: this.particles.length, dead: false };
    p.s[F.RADIUS] = c.radius; p.s[F.LIFE] = c.life; p.s[F.ROLL] = c.roll; p.s[F.ROLL_SPEED] = c.rollSpeed; p.s[F.SEQ] = c.seq;
    p.s[F.ALPHA] = c.alpha; p.s[F.ALPHA2] = 1; p.s[F.CREATED] = at; p.s[F.ID] = this.nextId++; p.s[F.TRAIL] = 0.1;
    p.v[F.COLOR] = c.color.slice();
    const cp0 = this.cp(0).pos;
    p.v[F.POS] = cp0.slice(); p.v[F.PREV] = cp0.slice();
    const saved = this.age; this.age = at; // initializers read the creation time as the system's time
    for (const init of this.initializers) init(this, p);
    this.age = saved;
    for (let f = 0; f < 48; f++) p.init[f] = p.s[f];
    for (const k in p.v) p.initV[k] = p.v[k].slice();
    this.particles.push(p);
  }
  step(dt) {
    const t0 = this.age, t1 = t0 + dt;
    const births = [];
    for (const e of this.emitters) e.emit(this, t0, t1, births);
    this.age = t1;
    for (const at of births) this.spawn(at);
    for (const op of this.operators) {
      if (typeof op === 'function') { for (const p of this.particles) op(this, p); } else op.run(this, dt);
    }
    if (this.particles.some((p) => p.dead)) this.particles = this.particles.filter((p) => !p.dead);
    this.particles.forEach((p, i) => { p.index = i; });
    for (const c of this.children) c.step(dt);
  }
  each(fn) { fn(this); for (const c of this.children) c.each(fn); }
}

/* ---------- drawing ---------- */

const BLEND_ALPHA_FACTOR = { PARTICLE_OUTPUT_BLEND_MODE_ALPHA: 1, PARTICLE_OUTPUT_BLEND_MODE_ADD: 0, PARTICLE_OUTPUT_BLEND_MODE_BLEND_ADD: -1, PARTICLE_OUTPUT_BLEND_MODE_HALF_BLEND_ADD: 0.5, PARTICLE_OUTPUT_BLEND_MODE_NEG_HALF_BLEND_ADD: -0.5 };
const CHANNELS = { SPRITECARD_TEXTURE_CHANNEL_MIX_RGB: 0, SPRITECARD_TEXTURE_CHANNEL_MIX_RGBA: 1, SPRITECARD_TEXTURE_CHANNEL_MIX_A: 2, SPRITECARD_TEXTURE_CHANNEL_MIX_RGB_A: 3, SPRITECARD_TEXTURE_CHANNEL_MIX_RGB_ALPHAMASK: 4, SPRITECARD_TEXTURE_CHANNEL_MIX_RGB_RGBMASK: 5, SPRITECARD_TEXTURE_CHANNEL_MIX_RGBA_RGBALPHA: 6, SPRITECARD_TEXTURE_CHANNEL_MIX_A_RGBALPHA: 7, SPRITECARD_TEXTURE_CHANNEL_MIX_RGB_A_RGBALPHA: 8 };
const LAYER_BLEND = { SPRITECARD_TEXTURE_BLEND_MULTIPLY: 0, SPRITECARD_TEXTURE_BLEND_MOD2X: 1, SPRITECARD_TEXTURE_BLEND_REPLACE: 2, SPRITECARD_TEXTURE_BLEND_ADD: 3, SPRITECARD_TEXTURE_BLEND_SUBTRACT: 4, SPRITECARD_TEXTURE_BLEND_AVERAGE: 5, SPRITECARD_TEXTURE_BLEND_LUMINANCE: 6 };
const LAYER_EFFECT = { SPRITECARD_TEXTURE_ZOOM: 1, SPRITECARD_TEXTURE_1D_COLOR_LOOKUP: 2, SPRITECARD_TEXTURE_UVDISTORTION: 3, SPRITECARD_TEXTURE_UVDISTORTION_ZOOM: 4 };
const MAX_LAYERS = 4;

/** A colour ramp (m_bReplaceTextureWithGradient) as a 256 x 1 sRGB texture. */
function gradientTexture(g) {
  const stops = (g?.m_Stops || []).slice().sort((a, b) => a.m_flPosition - b.m_flPosition);
  const data = new Uint8Array(256 * 4);
  for (let i = 0; i < 256; i++) {
    const x = i / 255;
    let c = [255, 255, 255];
    if (stops.length) {
      if (x <= stops[0].m_flPosition) c = stops[0].m_Color;
      else if (x >= stops[stops.length - 1].m_flPosition) c = stops[stops.length - 1].m_Color;
      else for (let k = 0; k < stops.length - 1; k++) {
        const a = stops[k], b = stops[k + 1];
        if (x >= a.m_flPosition && x <= b.m_flPosition) { const t = (x - a.m_flPosition) / Math.max(1e-6, b.m_flPosition - a.m_flPosition); c = [0, 1, 2].map((j) => a.m_Color[j] + (b.m_Color[j] - a.m_Color[j]) * t); break; }
      }
    }
    data.set([c[0], c[1], c[2], 255], i * 4);
  }
  const t = new THREE.DataTexture(data, 256, 1, THREE.RGBAFormat);
  t.colorSpace = THREE.SRGBColorSpace; t.magFilter = t.minFilter = THREE.LinearFilter; t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
  t.needsUpdate = true;
  return t;
}

const SPRITE_VERT = /* glsl */ `
attribute vec2 corner;
attribute vec3 iPos;
attribute vec4 iColor;      // gamma-space colour, alpha
attribute vec4 iShape;      // radius, roll, trail length (trails), random
attribute vec3 iDir;        // trails: from the head toward the tail (game units)
uniform float uOrient;      // 0 facing the camera, 1 flat (world z), 2 a camera-facing ribbon (trail)
uniform vec2 uCenterOffset; // in radii
uniform float uDepthBias;
uniform vec4 uSizeBounds;   // min, fade start, fade end, max: radii per unit of distance
uniform float uRadiusScale;
uniform vec4 uLayerUv[${MAX_LAYERS}];   // scale u, scale v, offset u, offset v
uniform float uLayerRot[${MAX_LAYERS}];  // radians
uniform float uLayerRandom[${MAX_LAYERS}];
varying vec2 vUv[${MAX_LAYERS}];
varying vec4 vColor;
vec2 layerUv(vec2 uv, int i, float rnd) {
  vec2 c = uv - 0.5;
  float r = uLayerRot[i], cs = cos(r), sn = sin(r);
  c = vec2(cs * c.x - sn * c.y, sn * c.x + cs * c.y);
  vec2 off = uLayerUv[i].zw + uLayerRandom[i] * vec2(fract(rnd * 13.37), fract(rnd * 71.13));
  return c * uLayerUv[i].xy + 0.5 + off;
}
void main() {
  float unitScale = length(modelMatrix[0].xyz); // scene units per game unit
  vec3 center = (modelMatrix * vec4(iPos, 1.0)).xyz;
  vec3 toCam = cameraPosition - center;
  float dist = length(toCam);
  float radius = iShape.x * uRadiusScale * unitScale;
  vec4 color = iColor;
  // the size clamp and the fade by size (radii per unit of distance)
  float fadeStart = uSizeBounds.y * dist;
  if (radius > fadeStart) color.a *= radius > uSizeBounds.z * dist ? 0.0 : 1.0 - (radius - fadeStart) / max(1e-6, dist * (uSizeBounds.z - uSizeBounds.y));
  radius = min(max(radius, uSizeBounds.x * dist), uSizeBounds.w * dist);
  vec3 right, up;
  vec3 camRight = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
  vec3 camUp = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
  vec3 world;
  vec2 uv = vec2(corner.x * 0.5 + 0.5, 0.5 - corner.y * 0.5);
  if (uOrient > 1.5) {
    // a trail: a ribbon from the head (the particle) along iDir, turned about its own axis to face the camera
    vec3 along = normalize(mat3(modelMatrix) * iDir);
    vec3 side = normalize(cross(along, normalize(toCam)));
    float len = iShape.z * unitScale;
    world = center + side * corner.x * radius + along * (0.5 - corner.y * 0.5) * len;
    uv = vec2(corner.x * 0.5 + 0.5, 0.5 - corner.y * 0.5);
  } else {
    if (uOrient > 0.5) {
      // flat on the ground: the game's x and y (the map's root turns them into the scene)
      right = normalize(mat3(modelMatrix) * vec3(1.0, 0.0, 0.0));
      up = normalize(mat3(modelMatrix) * vec3(0.0, 1.0, 0.0));
    } else { right = camRight; up = camUp; }
    float r = iShape.y, cs = cos(r), sn = sin(r);
    vec3 rr = cs * right + sn * up, uu = -sn * right + cs * up;
    vec2 k = corner + uCenterOffset;
    world = center + (rr * k.x + uu * k.y) * radius;
  }
  for (int i = 0; i < ${MAX_LAYERS}; i++) vUv[i] = layerUv(uv, i, iShape.w + float(i) * 0.31);
  vColor = color;
  vec4 clip = projectionMatrix * viewMatrix * vec4(world, 1.0);
  if (uDepthBias != 0.0) {
    vec3 camDir = -vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]);
    vec4 biased = projectionMatrix * viewMatrix * vec4(world - camDir * uDepthBias * unitScale, 1.0);
    clip.z = max(clip.w * (biased.z / biased.w), min(0.001, clip.z));
  }
  gl_Position = clip;
}`;

const SPRITE_FRAG = /* glsl */ `
uniform sampler2D uTex[${MAX_LAYERS}];
uniform int uLayerCount;
uniform int uChannels[${MAX_LAYERS}];
uniform int uLayerBlend[${MAX_LAYERS}];
uniform int uLayerEffect[${MAX_LAYERS}];
uniform float uLayerAmount[${MAX_LAYERS}];
uniform float uLayerDistortion[${MAX_LAYERS}];
uniform float uOverbright;
uniform float uAddSelf;     // 1 + m_flAddSelfAmount
uniform float uSelfIllum;
uniform float uDiffuse;
uniform vec3 uLight;
uniform float uSaturate;
uniform float uDesat;
uniform float uBlendAlphaFactor;
uniform vec3 uColorScale;
varying vec2 vUv[${MAX_LAYERS}];
varying vec4 vColor;
vec4 sampleLayer(int i, vec2 uv) {
  if (i == 0) return texture2D(uTex[0], uv);
  if (i == 1) return texture2D(uTex[1], uv);
  if (i == 2) return texture2D(uTex[2], uv);
  return texture2D(uTex[3], uv);
}
float luma(vec3 c) { return dot(c, vec3(0.299, 0.587, 0.114)); }
vec3 toGamma(vec3 c) { return pow(max(c, vec3(0.0)), vec3(1.0 / 2.2)); }
vec4 channelMask(vec4 accum, vec4 layer, int mode, float sub) {
  if (mode == 0) return vec4(layer.rgb, mix(accum.a, 0.0, sub));
  if (mode == 2) return vec4(mix(accum.rgb, vec3(0.0), sub), layer.a);
  if (mode == 3) return vec4(layer.rgb, accum.a * layer.a);
  if (mode == 4) return vec4(mix(accum.rgb, layer.rgb, layer.a), accum.a);
  if (mode == 5) return vec4(mix(accum.rgb, layer.rgb, luma(layer.rgb)), accum.a);
  if (mode == 6) return vec4(layer.rgb, luma(layer.rgb));
  if (mode == 7) return vec4(mix(accum.rgb, vec3(0.0), sub), luma(layer.rgb));
  if (mode == 8) return vec4(accum.rgb, accum.a * luma(layer.rgb));
  return layer;
}
vec4 layerBlend(vec4 accum, vec4 m, int mode) {
  if (mode == 1) return accum * m * 2.0;
  if (mode == 2) return m;
  if (mode == 3) return accum + m;
  if (mode == 4) return accum - m;
  if (mode == 5) return (accum + m) * 0.5;
  if (mode == 6) return vec4(accum.rgb * luma(m.rgb), m.a);
  return accum * m;
}
void main() {
  vec4 accum = vec4(1.0);
  int prev = 0;
  for (int i = 0; i < ${MAX_LAYERS}; i++) {
    if (i >= uLayerCount) break;
    vec4 layer = sampleLayer(i, vUv[i]);
    bool distorts = uLayerEffect[i] == 3 || uLayerEffect[i] == 4;
    if (distorts) {
      // a distortion layer re-samples the layer beneath it, pushed by its red and green
      vec2 off = (toGamma(layer.rgb).xy - 0.5) * 2.0;
      layer = sampleLayer(prev, vUv[prev] - off * (uLayerDistortion[i] * 0.125 * layer.a));
    }
    prev = i;
    float sub = uLayerBlend[i] == 4 ? 1.0 : 0.0;
    vec4 masked = channelMask(accum, layer, uChannels[i], sub);
    vec4 blended = layerBlend(accum, masked, uLayerBlend[i]);
    accum = max(mix(accum, blended, uLayerAmount[i]), vec4(0.0));
  }
  // particle colours are gamma space (m_bGammaCorrectVertexColors)
  vec3 color = pow(max(vColor.rgb, vec3(0.0)), vec3(2.2)) * uColorScale * accum.rgb;
  color = mix(color, vec3(luma(color)), uDesat);
  float alpha = accum.a * vColor.a;
  // self lit, plus lit by the light around it (m_flDiffuseAmount: the probe light where the effect is)
  // m_bSaturateColorPreAlphaBlend clamps the particle's own colour; the overbright factor then lifts it above 1 so
  // it blooms (clamping after the overbright turned the gold pickup icon into flat grey)
  vec3 base = color * uSelfIllum + color * uLight * uDiffuse;
  if (uSaturate > 0.5) base = clamp(base, 0.0, 1.0);
  vec3 shaded = uOverbright * base * uAddSelf;
  gl_FragColor = vec4(shaded * alpha, alpha * uBlendAlphaFactor);
  if (gl_FragColor.a <= 0.0 && max(gl_FragColor.r, max(gl_FragColor.g, gl_FragColor.b)) <= 0.0) discard;
}`;

/** Texture controls that change with the collection's age (scroll): a list of (sys) -> value. */
function layerControls(tc) {
  const c = tc || {};
  return {
    scaleU: num(c.m_flFinalTextureScaleU, 1), scaleV: num(c.m_flFinalTextureScaleV, 1),
    offU: num(c.m_flFinalTextureOffsetU, 0), offV: num(c.m_flFinalTextureOffsetV, 0),
    rot: num(c.m_flFinalTextureUVRotation, 0), random: c.m_bRandomizeOffsets ? 1 : 0,
    clamp: !!c.m_bClampUVs, distortion: num(c.m_flDistortion, 0.5),
  };
}

class SpriteRenderer {
  constructor(r, sys, assets, trail = false) {
    this.r = r; this.sys = sys; this.trail = trail; this.assets = assets; this.seq = 0;
    const layers = (r.m_vecTexturesInput || [{ m_hTexture: trail ? 'materials/particle/base_trail.vtex' : 'materials/particle/base_sprite.vtex' }]).filter((l) => l.m_bEnabled !== false).slice(0, MAX_LAYERS);
    this.layers = layers.map((l) => ({
      def: l, controls: layerControls(l.m_TextureControls),
      tex: l.m_bReplaceTextureWithGradient ? gradientTexture(l.m_Gradient) : assets.texture(l.m_hTexture, !!l.m_TextureControls?.m_bClampUVs),
      seqTex: null,
    }));
    const n = sys.max;
    const geo = new THREE.InstancedBufferGeometry();
    geo.setAttribute('corner', new THREE.BufferAttribute(new Float32Array([-1, 1, -1, -1, 1, 1, 1, -1]), 2));
    geo.setIndex([0, 1, 2, 2, 1, 3]);
    this.aPos = new THREE.InstancedBufferAttribute(new Float32Array(n * 3), 3).setUsage(THREE.DynamicDrawUsage);
    this.aColor = new THREE.InstancedBufferAttribute(new Float32Array(n * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.aShape = new THREE.InstancedBufferAttribute(new Float32Array(n * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.aDir = new THREE.InstancedBufferAttribute(new Float32Array(n * 3), 3).setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('iPos', this.aPos); geo.setAttribute('iColor', this.aColor); geo.setAttribute('iShape', this.aShape); geo.setAttribute('iDir', this.aDir);
    geo.instanceCount = 0;
    const blend = r.m_nOutputBlendMode || 'PARTICLE_OUTPUT_BLEND_MODE_ALPHA';
    const orient = trail ? 2 : r.m_nOrientationType === 'PARTICLE_ORIENTATION_WORLD_Z_ALIGNED' ? 1 : 0;
    const cs = r.m_vecColorScale ? vec(r.m_vecColorScale, [1, 1, 1])(sys) : [1, 1, 1];
    const pad = (a, d) => Array.from({ length: MAX_LAYERS }, (_, i) => a[i] ?? d);
    this.uniforms = {
      uTex: { value: pad(this.layers.map((l) => l.tex), assets.white) },
      uLayerCount: { value: this.layers.length },
      uChannels: { value: pad(this.layers.map((l) => CHANNELS[l.def.m_nTextureChannels] ?? 1), 1) },
      uLayerBlend: { value: pad(this.layers.map((l) => LAYER_BLEND[l.def.m_nTextureBlendMode] ?? 0), 0) },
      uLayerEffect: { value: pad(this.layers.map((l) => LAYER_EFFECT[l.def.m_nTextureType] ?? 0), 0) },
      uLayerAmount: { value: pad(this.layers.map((l) => field(l.def.m_flTextureBlend, 1)), 1) },
      uLayerDistortion: { value: pad([], 0.5) },
      uLayerUv: { value: Array.from({ length: MAX_LAYERS }, () => new THREE.Vector4(1, 1, 0, 0)) },
      uLayerRot: { value: pad([], 0) },
      uLayerRandom: { value: pad(this.layers.map((l) => l.controls.random), 0) },
      uOverbright: { value: field(r.m_flOverbrightFactor, 1) },
      uAddSelf: { value: 1 + field(r.m_flAddSelfAmount, 0) },
      uSelfIllum: { value: field(r.m_flSelfIllumAmount, 0) },
      uDiffuse: { value: field(r.m_flDiffuseAmount, 1) },
      uLight: { value: assets.light || new THREE.Color(1, 1, 1) }, // shared: set to the light where the effect stands
      uSaturate: { value: r.m_bSaturateColorPreAlphaBlend === false ? 0 : 1 },
      uDesat: { value: field(r.m_flDesaturation, 0) },
      uBlendAlphaFactor: { value: BLEND_ALPHA_FACTOR[blend] ?? 1 },
      uColorScale: { value: new THREE.Vector3(...cs) },
      uOrient: { value: orient },
      uCenterOffset: { value: new THREE.Vector2() },
      uDepthBias: { value: 0 },
      uSizeBounds: { value: new THREE.Vector4(field(r.m_flMinSize, 0), 1, 2, 5000) },
      uRadiusScale: { value: 1 },
    };
    this.radiusScale = num(r.m_flRadiusScale, 1);
    this.centerY = num(r.m_flCenterYOffset, 0); this.centerX = num(r.m_flCenterXOffset, 0);
    this.depthBias = num(r.m_flDepthBias, 0);
    this.maxSize = num(r.m_flMaxSize, 5000); this.startFade = num(r.m_flStartFadeSize, trail ? 1000 : 1); this.endFade = num(r.m_flEndFadeSize, trail ? 2000 : 2);
    this.alphaScale = num(r.m_flAlphaScale, 1);
    this.material = new THREE.ShaderMaterial({
      uniforms: this.uniforms, vertexShader: SPRITE_VERT, fragmentShader: SPRITE_FRAG,
      transparent: true, depthWrite: false, depthTest: true, side: THREE.DoubleSide,
      blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
      blendSrcAlpha: THREE.ZeroFactor, blendDstAlpha: THREE.OneFactor,
    });
    this.mesh = new THREE.Mesh(geo, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 10;
    this.mesh.userData.ownLight = true;
    this.trailMax = field(r.m_flMaxLength, 2000); this.trailMin = field(r.m_flMinLength, 0); this.trailScale = field(r.m_flLengthScale, 1);
    this.ignoreDT = !!r.m_bIgnoreDT;
  }
  update(sys) {
    const u = this.uniforms;
    this.layers.forEach((l, i) => {
      const c = l.controls;
      u.uLayerUv.value[i].set(c.scaleU(sys), c.scaleV(sys), c.offU(sys), c.offV(sys));
      u.uLayerRot.value[i] = (c.rot(sys) * Math.PI) / 180;
      u.uLayerDistortion.value[i] = c.distortion(sys);
    });
    u.uCenterOffset.value.set(this.centerX(sys), this.centerY(sys));
    u.uDepthBias.value = this.depthBias(sys);
    u.uSizeBounds.value.set(u.uSizeBounds.value.x, this.startFade(sys), this.endFade(sys), this.maxSize(sys));
    u.uRadiusScale.value = this.radiusScale(sys) * (this.trail ? this.assets.trailWidth ?? 1 : 1);
    const alphaScale = this.alphaScale(sys);
    const ps = sys.particles;
    // a sheet's sequence (the base texture): the icons of the powerups are sequences of one sheet
    const base = this.layers[0];
    if (base && !base.def.m_bReplaceTextureWithGradient && base.def.m_hTexture && ps.length) {
      const seq = Math.max(0, Math.round(ps[0].s[F.SEQ]));
      if (seq !== this.seq) { this.seq = seq; u.uTex.value[0] = this.assets.sequence(base.def.m_hTexture, seq, base.controls.clamp); }
    }
    let n = 0;
    for (const p of ps) {
      const pos = p.v[F.POS], col = p.v[F.COLOR];
      this.aPos.setXYZ(n, pos[0], pos[1], pos[2]);
      this.aColor.setXYZW(n, col[0], col[1], col[2], Math.min(Math.max(p.s[F.ALPHA] * alphaScale, 0), 1));
      let len = 0;
      if (this.trail) {
        const prev = p.v[F.PREV];
        const d = [prev[0] - pos[0], prev[1] - pos[1], prev[2] - pos[2]];
        const l = Math.hypot(...d) || 1;
        const speed = this.ignoreDT ? l : l / STEP;
        len = Math.min(Math.max(speed * p.s[F.TRAIL] * this.trailScale, this.trailMin), this.trailMax);
        this.aDir.setXYZ(n, d[0] / l, d[1] / l, d[2] / l);
      }
      this.aShape.setXYZW(n, p.s[F.RADIUS], p.s[F.ROLL], len, ((p.s[F.ID] * 0.6180339) % 1));
      n++;
    }
    for (const a of [this.aPos, this.aColor, this.aShape, this.aDir]) a.needsUpdate = true;
    this.mesh.geometry.instanceCount = n;
  }
}

class ModelRenderer {
  constructor(r, sys, assets) {
    this.r = r; this.sys = sys; this.assets = assets;
    this.group = new THREE.Group();
    this.pool = [];
    const ref = r.m_ModelList?.[0]?.m_model;
    this.template = null;
    this.ready = ref ? Promise.resolve(assets.model(ref, r.m_hOverrideMaterial)).then((t) => { this.template = t; if (t) this.update(sys); }).catch(() => {}) : Promise.resolve();
    this.radiusScale = num(r.m_flRadiusScale, 1);
    this.orientZ = !!r.m_bOrientZ;
  }
  update(sys) {
    if (!this.template) return;
    const ps = sys.particles, k = this.radiusScale(sys);
    while (this.pool.length < ps.length) {
      const m = this.assets.instance(this.template);
      this.pool.push(m); this.group.add(m);
    }
    this.pool.forEach((m, i) => {
      const p = ps[i];
      m.visible = !!p;
      if (!p) return;
      const pos = p.v[F.POS];
      m.position.set(pos[0], pos[1], pos[2]);
      m.scale.setScalar(p.s[F.RADIUS] * k);
      // models are drawn in game axes: yaw about z, then pitch, then roll (with m_bOrientZ only the yaw)
      m.rotation.set(this.orientZ ? 0 : p.s[F.ROLL], this.orientZ ? 0 : p.s[F.PITCH], p.s[F.YAW], 'ZYX');
      const col = p.v[F.COLOR];
      m.userData.tint?.(col, p.s[F.ALPHA]);
    });
  }
}

/* ---------- an effect: a system with its children, ready to draw ---------- */

/**
 * Loads an effect: the .vpcf (as JSON) and its children, from the prepared assets.
 * assets: { base: cache path of the decompiled files, texture(ref, clamp), model(ref, override), instance(template), white }
 */
export async function loadEffectDef(base, ref, seen = new Map()) {
  if (seen.has(ref)) return seen.get(ref);
  const p = (async () => {
    const r = await fetch(url(base + ref + '.json'));
    if (!r.ok) return null;
    const def = await r.json();
    def.children = await Promise.all((def.m_Children || []).filter((c) => !c.m_bDisableChild).map(async (c) => ({ endCap: !!c.m_bEndCap, delay: field(c.m_flDelay, 0), def: c.m_ChildRef ? await loadEffectDef(base, c.m_ChildRef, seen) : null })));
    return def;
  })();
  seen.set(ref, p);
  return p;
}

export class Effect {
  /**
   * def: from loadEffectDef. cps: { [index]: { pos: [x, y, z], angles: [pitch, yaw, roll] } } in game units.
   * seed: makes this copy's random numbers its own. prewarm: seconds already played when time is 0.
   */
  constructor(def, { cps, seed = 1, assets, prewarm = 20, light = null, trailWidth = 1 }) {
    // the light where this effect stands, for its parts that are lit (m_flDiffuseAmount)
    if (light) assets = { ...assets, light };
    // trailWidth: widens its trails (a player-side match to the game where the trail renderer reads thinner)
    if (trailWidth !== 1) assets = { ...assets, trailWidth };
    const env = { seed, cps: {} };
    for (const [k, v] of Object.entries(cps)) env.cps[k] = { pos: v.pos.slice(), rot: anglesToMatrix(v.angles) };
    if (!env.cps[0]) env.cps[0] = { pos: [0, 0, 0], rot: new THREE.Matrix4() };
    this.env = env;
    this.prewarm = prewarm;
    this.root = new System(def, env);
    this.object3d = new THREE.Group();
    this.object3d.name = 'effect';
    this.renderers = [];
    this.lights = [];
    this.root.each((sys) => {
      for (const r of sys.renderers) {
        if (r._class === 'C_OP_RenderSprites' || r._class === 'C_OP_RenderTrails') {
          const sr = new SpriteRenderer(r, sys, assets, r._class === 'C_OP_RenderTrails');
          this.renderers.push({ sys, r: sr });
          this.object3d.add(sr.mesh);
        } else if (r._class === 'C_OP_RenderModels') {
          const mr = new ModelRenderer(r, sys, assets);
          this.renderers.push({ sys, r: mr });
          this.object3d.add(mr.group);
        } else if (r._class === 'C_OP_RenderStandardLight' || r._class === 'C_OP_RenderDeferredLight') {
          this.renderers.push({ sys, light: r });
        }
      }
    });
    this.unsupported = new Set();
    this.root.each((sys) => sys.unsupported.forEach((c) => this.unsupported.add(c)));
    this.time = -Infinity;
    /** resolves once the effect's models are loaded */
    this.ready = Promise.all(this.renderers.map(({ r }) => r?.ready).filter(Boolean));
  }
  /** Plays the effect to `time` seconds (the scene's clock), restarting when time goes back. */
  setTime(time) {
    const t = time + this.prewarm;
    if (!(t >= this.root.age - 1e-6) || this.time === -Infinity) { this.root.reset(); }
    while (this.root.age + STEP <= t + 1e-6) this.root.step(STEP);
    this.time = time;
    for (const { sys, r } of this.renderers) r?.update(sys);
    this.lights = [];
    for (const { sys, light } of this.renderers) {
      if (!light) continue;
      const mult = num(light.m_flRadiusMultiplier, 8)(sys), intensity = num(light.m_flIntensity, 1)(sys);
      for (const p of sys.particles) {
        const c = p.v[F.COLOR];
        this.lights.push({ pos: p.v[F.POS].slice(), color: [c[0], c[1], c[2]], alpha: p.s[F.ALPHA], radius: p.s[F.RADIUS] * mult, intensity });
      }
    }
  }
  dispose() {
    this.object3d.traverse((o) => { if (o.isMesh && o.userData.ownLight) { o.geometry.dispose(); o.material.dispose(); } });
  }
}

/**
 * The textures and models effects draw with, loaded once: base is the cache path of the decompiled assets.
 * Textures are the decoder's PNGs next to the .vtex path; a texture with sequences (a sheet) uses its first.
 */
export function effectAssets(base, { material } = {}) {
  const tl = new THREE.TextureLoader();
  const cache = new Map(), models = new Map();
  const white = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1, THREE.RGBAFormat); white.needsUpdate = true;
  const stem = (ref) => base + ref.replace(/\.vtex$/i, '');
  const load = (key, first, fallback, clamp) => {
    if (cache.has(key)) return cache.get(key);
    const t = new THREE.Texture();
    // the game's sprite coordinates put v = 0 at the top of the image (as the shaders here do): no upload flip,
    // or every sprite comes out upside down (the pickup icons did)
    t.flipY = false;
    const set = (img) => { t.image = img.image; t.needsUpdate = true; };
    tl.load(url(first), set, undefined, () => { if (fallback) tl.load(url(fallback), set, undefined, () => {}); });
    t.colorSpace = THREE.SRGBColorSpace;
    t.wrapS = t.wrapT = clamp ? THREE.ClampToEdgeWrapping : THREE.RepeatWrapping;
    t.anisotropy = 4;
    cache.set(key, t);
    return t;
  };
  return {
    white,
    /** Frees every texture and model these effects loaded (with the map). */
    async dispose() {
      for (const t of cache.values()) t.dispose();
      cache.clear();
      for (const p of models.values()) {
        const m = await p.catch(() => null);
        m?.traverse((o) => { o.geometry?.dispose?.(); for (const mt of [].concat(o.material || [])) { mt.map?.dispose?.(); mt.dispose?.(); } });
      }
      models.clear();
    },
    /** the light where the effects stand (their unlit parts are multiplied by it): set it from the map's probes */
    light: new THREE.Color(1, 1, 1),
    texture(ref, clamp) {
      if (!ref) return white;
      // a sheet comes out as one PNG per sequence: its first stands for it
      return load(ref + (clamp ? '|c' : ''), stem(ref) + '.png', stem(ref) + '_seq0.png', clamp);
    },
    sequence(ref, n, clamp) {
      if (!n) return this.texture(ref, clamp);
      return load(ref + '#' + n + (clamp ? '|c' : ''), stem(ref) + '_seq' + n + '.png', stem(ref) + '.png', clamp);
    },
    /** A model as a template in game axes (the decoder's glTF is in the map file's axes, in metres). */
    model(ref, override) {
      const key = ref + '|' + (override || '');
      if (!models.has(key)) {
        models.set(key, (async () => {
          const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
          const gltf = await new GLTFLoader().loadAsync(url(base + ref.replace(/\.vmdl$/i, '') + '.glb'));
          const inner = gltf.scene;
          inner.matrixAutoUpdate = false;
          inner.matrix.copy(GAME_TO_FILE).invert();
          const t = new THREE.Group(); t.add(inner);
          t.userData.ref = ref; t.userData.override = override || '';
          return t;
        })());
      }
      return models.get(key);
    },
    /** A copy of a model for one particle; its material from the effect (override) via `material`, when given. */
    instance(template) {
      const m = template.clone(true);
      if (material) material(m, template.userData.ref, template.userData.override);
      return m;
    },
  };
}
