import { Reader } from './reader.js';
import { elfHash } from './skl.js';

const SQRT2 = Math.SQRT2;
const INV_SQRT2 = Math.SQRT1_2;

/** Decode Riot's 48-bit "smallest three" quantized quaternion into out[o..o+3] (x,y,z,w). */
function decodeQuat(w0, w1, w2, out, o) {
  // 48 bits little endian: w0 = low word
  const bitsLo = w0 | (w1 << 16); // low 32 bits (as signed int, handled with >>>)
  const maxIndex = (w2 >>> 13) & 3;
  const va = ((w2 & 0x1fff) << 2) | (w1 >>> 14);            // bits 30..44
  const vb = (bitsLo >>> 15) & 0x7fff;                      // bits 15..29
  const vc = w0 & 0x7fff;                                   // bits 0..14
  const a = (va / 32767) * SQRT2 - INV_SQRT2;
  const b = (vb / 32767) * SQRT2 - INV_SQRT2;
  const c = (vc / 32767) * SQRT2 - INV_SQRT2;
  const d = Math.sqrt(Math.max(0, 1 - (a * a + b * b + c * c)));
  switch (maxIndex) {
    case 0: out[o] = d; out[o + 1] = a; out[o + 2] = b; out[o + 3] = c; break;
    case 1: out[o] = a; out[o + 1] = d; out[o + 2] = b; out[o + 3] = c; break;
    case 2: out[o] = a; out[o + 1] = b; out[o + 2] = d; out[o + 3] = c; break;
    default: out[o] = a; out[o + 1] = b; out[o + 2] = c; out[o + 3] = d;
  }
}

/**
 * Parse an animation (.anm) of any supported flavour.
 * Returns a clip: { duration, fps, hashes:Uint32Array, sample(track, time, T, R, S) -> bitmask }
 * sample() writes translation / rotation / scale (League space) and returns
 * 1|2|4 for the channels it produced.
 */
export function parseANM(data) {
  const r = new Reader(data);
  const magic = r.fixedStr(8);
  const version = r.u32();
  if (magic === 'r3d2canm') return parseCompressed(r, version);
  if (magic === 'r3d2anmd') {
    if (version === 5) return parseV5(r);
    if (version === 4) return parseV4(r);
    return parseLegacy(r);
  }
  throw new Error('Not an .anm file (unknown magic "' + magic + '")');
}

/* ---------------- compressed (r3d2canm) ---------------- */

function parseCompressed(r, version) {
  r.u32(); // resource size
  r.u32(); // format token
  const flags = r.u32();
  const jointCount = r.i32();
  const frameCount = r.i32();
  r.i32(); // jump cache count
  const duration = r.f32();
  const fps = r.f32();
  r.skip(6 * 4); // quantization error metrics
  const tMin = r.floats(3), tMax = r.floats(3);
  const sMin = r.floats(3), sMax = r.floats(3);
  const framesOffset = r.i32();
  r.i32(); // jump caches
  const hashesOffset = r.i32();
  if (framesOffset <= 0 || hashesOffset <= 0) throw new Error('Compressed animation has no frame data');

  const hashes = new Uint32Array(jointCount);
  r.seek(hashesOffset + 12);
  for (let i = 0; i < jointCount; i++) hashes[i] = r.u32();

  // pass 1: count keys per joint/channel
  const counts = new Uint32Array(jointCount * 3);
  const dv = r.dv;
  const base = framesOffset + 12;
  for (let i = 0; i < frameCount; i++) {
    const bits = dv.getUint16(base + i * 10 + 2, true);
    const joint = bits & 0x3fff, type = bits >>> 14;
    if (joint < jointCount && type < 3) counts[joint * 3 + type]++;
  }
  // channel type: 0 rotation, 1 translation, 2 scale
  const chans = new Array(jointCount * 3);
  for (let i = 0; i < chans.length; i++) {
    const n = counts[i];
    chans[i] = n ? { n: 0, times: new Float32Array(n), values: new Float32Array(n * (i % 3 === 0 ? 4 : 3)) } : null;
  }
  // pass 2: decode
  for (let i = 0; i < frameCount; i++) {
    const p = base + i * 10;
    const bits = dv.getUint16(p + 2, true);
    const joint = bits & 0x3fff, type = bits >>> 14;
    if (joint >= jointCount || type > 2) continue;
    const ch = chans[joint * 3 + type];
    const k = ch.n++;
    ch.times[k] = (dv.getUint16(p, true) / 65535) * duration;
    const a = dv.getUint16(p + 4, true), b = dv.getUint16(p + 6, true), c = dv.getUint16(p + 8, true);
    if (type === 0) {
      decodeQuat(a, b, c, ch.values, k * 4);
    } else {
      const mn = type === 1 ? tMin : sMin, mx = type === 1 ? tMax : sMax;
      ch.values[k * 3] = mn[0] + (mx[0] - mn[0]) * (a / 65535);
      ch.values[k * 3 + 1] = mn[1] + (mx[1] - mn[1]) * (b / 65535);
      ch.values[k * 3 + 2] = mn[2] + (mx[2] - mn[2]) * (c / 65535);
    }
  }
  for (const ch of chans) if (ch) ensureSorted(ch);

  const parametrized = (flags & 4) !== 0;
  const w = [0, 0, 0, 0];

  function evalChannel(ch, size, time, out) {
    const n = ch.n, times = ch.times, v = ch.values;
    if (n === 1 || time <= times[0]) { for (let k = 0; k < size; k++) out[k] = v[k]; return; }
    if (time >= times[n - 1]) { const o = (n - 1) * size; for (let k = 0; k < size; k++) out[k] = v[o + k]; return; }
    // binary search for the segment [i1, i2] that contains time
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (times[mid] <= time) lo = mid; else hi = mid; }
    const i1 = lo, i2 = hi, i0 = Math.max(0, i1 - 1), i3 = Math.min(n - 1, i2 + 1);
    const span = times[i2] - times[i1];
    const amount = span > 1e-8 ? (time - times[i1]) / span : 0;
    let easeIn = 0.5, easeOut = 0.5;
    if (parametrized) {
      const d20 = times[i2] - times[i0], d31 = times[i3] - times[i1];
      easeIn = d20 > 1e-8 ? span / d20 : 0.5;
      easeOut = d31 > 1e-8 ? span / d31 : 0.5;
    }
    // Catmull-Rom weights (same basis Riot's evaluator uses)
    w[0] = ((2 - amount) * amount - 1) * (amount * easeIn);
    w[1] = ((2 - easeOut) * amount + (easeOut - 3)) * (amount * amount) + 1;
    w[2] = ((3 - easeIn * 2 + (easeIn - 2) * amount) * amount + easeIn) * amount;
    w[3] = (amount - 1) * amount * (amount * easeOut);
    const o0 = i0 * size, o1 = i1 * size, o2 = i2 * size, o3 = i3 * size;
    if (size === 3) {
      for (let k = 0; k < 3; k++) out[k] = v[o0 + k] * w[0] + v[o1 + k] * w[1] + v[o2 + k] * w[2] + v[o3 + k] * w[3];
    } else {
      // keep all four quaternions in the hemisphere of the segment start
      const s0 = dot4(v, o0, v, o1) < 0 ? -w[0] : w[0];
      const s2 = dot4(v, o2, v, o1) < 0 ? -w[2] : w[2];
      const s3 = dot4(v, o3, v, o1) < 0 ? -w[3] : w[3];
      let len = 0;
      for (let k = 0; k < 4; k++) {
        out[k] = v[o0 + k] * s0 + v[o1 + k] * w[1] + v[o2 + k] * s2 + v[o3 + k] * s3;
        len += out[k] * out[k];
      }
      len = Math.sqrt(len) || 1;
      for (let k = 0; k < 4; k++) out[k] /= len;
    }
  }

  return {
    kind: 'compressed', version, duration, fps, hashes,
    sample(track, time, T, R, S) {
      let mask = 0;
      const cr = chans[track * 3], ct = chans[track * 3 + 1], cs = chans[track * 3 + 2];
      if (ct) { evalChannel(ct, 3, time, T); mask |= 1; }
      if (cr) { evalChannel(cr, 4, time, R); mask |= 2; }
      if (cs) { evalChannel(cs, 3, time, S); mask |= 4; }
      return mask;
    },
  };
}

function dot4(a, ao, b, bo) {
  return a[ao] * b[bo] + a[ao + 1] * b[bo + 1] + a[ao + 2] * b[bo + 2] + a[ao + 3] * b[bo + 3];
}

function ensureSorted(ch) {
  const { times, values, n } = ch;
  let sorted = true;
  for (let i = 1; i < n; i++) if (times[i] < times[i - 1]) { sorted = false; break; }
  if (sorted) return;
  const size = values.length / n;
  const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => times[a] - times[b]);
  const t2 = new Float32Array(n), v2 = new Float32Array(values.length);
  order.forEach((src, dst) => {
    t2[dst] = times[src];
    for (let k = 0; k < size; k++) v2[dst * size + k] = values[src * size + k];
  });
  ch.times = t2; ch.values = v2;
}

/* ---------------- uncompressed (r3d2anmd) ---------------- */

function paletteClip({ fps, frameCount, trackCount, hashes, vectors, quats, frames }) {
  const duration = frameCount > 1 ? (frameCount - 1) / fps : 0;
  return {
    kind: 'uncompressed', duration, fps, hashes,
    sample(track, time, T, R, S) {
      let f = time * fps;
      if (f < 0) f = 0;
      if (f > frameCount - 1) f = frameCount - 1;
      const f0 = Math.floor(f), f1 = Math.min(frameCount - 1, f0 + 1), a = f - f0;
      const p0 = (f0 * trackCount + track) * 3, p1 = (f1 * trackCount + track) * 3;
      lerp3(vectors, frames[p0] * 3, vectors, frames[p1] * 3, a, T);
      lerp3(vectors, frames[p0 + 1] * 3, vectors, frames[p1 + 1] * 3, a, S);
      nlerp4(quats, frames[p0 + 2] * 4, quats, frames[p1 + 2] * 4, a, R);
      return 7;
    },
  };
}

function lerp3(a, ao, b, bo, t, out) {
  for (let k = 0; k < 3; k++) out[k] = a[ao + k] + (b[bo + k] - a[ao + k]) * t;
}
function nlerp4(a, ao, b, bo, t, out) {
  const sign = dot4(a, ao, b, bo) < 0 ? -1 : 1;
  let len = 0;
  for (let k = 0; k < 4; k++) { out[k] = a[ao + k] + (b[bo + k] * sign - a[ao + k]) * t; len += out[k] * out[k]; }
  len = Math.sqrt(len) || 1;
  for (let k = 0; k < 4; k++) out[k] /= len;
}

function readUncompressedHeader(r) {
  r.u32(); r.u32(); r.u32(); r.u32(); // resource size, format token, version, flags
  const trackCount = r.i32();
  const frameCount = r.i32();
  const frameDuration = r.f32();
  const hashesOffset = r.i32();
  r.i32(); r.i32(); // asset name, time
  const vectorsOffset = r.i32();
  const quatsOffset = r.i32();
  const framesOffset = r.i32();
  return { trackCount, frameCount, fps: frameDuration > 0 ? 1 / frameDuration : 30, hashesOffset, vectorsOffset, quatsOffset, framesOffset };
}

function parseV5(r) {
  const h = readUncompressedHeader(r);
  const hashCount = Math.floor((h.framesOffset - h.hashesOffset) / 4);
  const vecCount = Math.floor((h.quatsOffset - h.vectorsOffset) / 12);
  const quatCount = Math.floor((h.hashesOffset - h.quatsOffset) / 6);

  const hashes = new Uint32Array(hashCount);
  r.seek(h.hashesOffset + 12);
  for (let i = 0; i < hashCount; i++) hashes[i] = r.u32();

  const vectors = new Float32Array(vecCount * 3);
  r.seek(h.vectorsOffset + 12);
  for (let i = 0; i < vectors.length; i++) vectors[i] = r.f32();

  const quats = new Float32Array(quatCount * 4);
  r.seek(h.quatsOffset + 12);
  for (let i = 0; i < quatCount; i++) decodeQuat(r.u16(), r.u16(), r.u16(), quats, i * 4);

  const frames = new Uint16Array(h.frameCount * h.trackCount * 3);
  r.seek(h.framesOffset + 12);
  for (let i = 0; i < frames.length; i++) frames[i] = r.u16();

  return paletteClip({ ...h, hashes, vectors, quats, frames });
}

function parseV4(r) {
  const h = readUncompressedHeader(r);
  const vecCount = Math.floor((h.quatsOffset - h.vectorsOffset) / 12);
  const quatCount = Math.floor((h.framesOffset - h.quatsOffset) / 16);

  const vectors = new Float32Array(vecCount * 3);
  r.seek(h.vectorsOffset + 12);
  for (let i = 0; i < vectors.length; i++) vectors[i] = r.f32();

  const quats = new Float32Array(quatCount * 4);
  r.seek(h.quatsOffset + 12);
  for (let i = 0; i < quats.length; i++) quats[i] = r.f32();

  const hashes = new Uint32Array(h.trackCount);
  const frames = new Uint16Array(h.frameCount * h.trackCount * 3);
  r.seek(h.framesOffset + 12);
  for (let f = 0; f < h.frameCount; f++) {
    for (let t = 0; t < h.trackCount; t++) {
      const hash = r.u32();
      if (f === 0) hashes[t] = hash;
      const o = (f * h.trackCount + t) * 3;
      frames[o] = r.u16(); frames[o + 1] = r.u16(); frames[o + 2] = r.u16();
      r.u16();
    }
  }
  return paletteClip({ ...h, hashes, vectors, quats, frames });
}

function parseLegacy(r) {
  r.u32(); // skeleton id
  const trackCount = r.i32();
  const frameCount = r.i32();
  const fps = r.i32() || 30;
  const hashes = new Uint32Array(trackCount);
  const rot = new Float32Array(trackCount * frameCount * 4);
  const pos = new Float32Array(trackCount * frameCount * 3);
  for (let t = 0; t < trackCount; t++) {
    hashes[t] = elfHash(r.fixedStr(32));
    r.u32(); // flags
    for (let f = 0; f < frameCount; f++) {
      const o = t * frameCount + f;
      for (let k = 0; k < 4; k++) rot[o * 4 + k] = r.f32();
      for (let k = 0; k < 3; k++) pos[o * 3 + k] = r.f32();
    }
  }
  const duration = frameCount > 1 ? (frameCount - 1) / fps : 0;
  return {
    kind: 'legacy', duration, fps, hashes,
    sample(track, time, T, R) {
      let f = Math.min(Math.max(time * fps, 0), frameCount - 1);
      const f0 = Math.floor(f), f1 = Math.min(frameCount - 1, f0 + 1), a = f - f0;
      const o0 = track * frameCount + f0, o1 = track * frameCount + f1;
      lerp3(pos, o0 * 3, pos, o1 * 3, a, T);
      nlerp4(rot, o0 * 4, rot, o1 * 4, a, R);
      return 3;
    },
  };
}
