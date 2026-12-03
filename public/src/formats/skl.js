import { Reader } from './reader.js';

/** League's joint-name hash (ELF hash of the lowercased name), used by .skl and .anm. */
export function elfHash(name) {
  let h = 0;
  const s = name.toLowerCase();
  for (let i = 0; i < s.length; i++) {
    h = ((h << 4) + s.charCodeAt(i)) >>> 0;
    const high = h & 0xf0000000;
    if (high !== 0) h ^= high >>> 24;
    h = (h & ~high) >>> 0;
  }
  return h >>> 0;
}

/**
 * Parse a skeleton (.skl).
 * Returns { joints:[{name,id,parent,hash,t,r,s}|{..., global}], influences:Uint16Array, legacy }
 * Modern files give local bind transforms (t/r/s); legacy files give a global 3x4 matrix per joint.
 */
export function parseSKL(data) {
  const r = new Reader(data);
  r.seek(4);
  const token = r.u32();
  if (token === 0x22fd4fc3) return parseModern(r);
  r.seek(0);
  if (r.fixedStr(8) === 'r3d2sklt') return parseLegacy(r);
  throw new Error('Not a .skl file (unknown format)');
}

function parseModern(r) {
  r.seek(8);
  r.u32(); // version
  r.u16(); // flags
  const jointCount = r.u16();
  const influenceCount = r.u32();
  const jointsOffset = r.i32();
  r.i32(); // joint indices (hash -> id) table
  const influencesOffset = r.i32();

  const joints = [];
  r.seek(jointsOffset);
  for (let i = 0; i < jointCount; i++) {
    r.u16(); // flags
    const id = r.i16();
    const parent = r.i16();
    r.u16();
    const hash = r.u32();
    const radius = r.f32();
    const t = r.floats(3);
    const s = r.floats(3);
    const q = r.floats(4);
    r.skip(12 + 12 + 16); // inverse bind transform (recomputed on our side)
    const namePos = r.pos;
    const nameOffset = r.i32();
    const next = r.pos;
    r.seek(namePos + nameOffset);
    const name = r.cstr();
    r.seek(next);
    joints.push({ name, id, parent, hash: hash || elfHash(name), radius, t, r: q, s });
  }
  joints.sort((a, b) => a.id - b.id);

  const influences = new Uint16Array(influenceCount);
  if (influencesOffset > 0) {
    r.seek(influencesOffset);
    for (let i = 0; i < influenceCount; i++) influences[i] = r.u16();
  }
  return { joints, influences, legacy: false };
}

function parseLegacy(r) {
  const version = r.u32();
  r.u32(); // skeleton id
  const count = r.u32();
  const joints = [];
  for (let i = 0; i < count; i++) {
    const name = r.fixedStr(32);
    const parent = r.i32();
    const radius = r.f32();
    const m = r.floats(12); // 3x4, row-major, model space
    joints.push({ name, id: i, parent, hash: elfHash(name), radius, global: m });
  }
  let influences;
  if (version === 2 && r.left >= 4) {
    const n = r.u32();
    influences = new Uint16Array(n);
    for (let i = 0; i < n; i++) influences[i] = r.u32();
  } else {
    influences = new Uint16Array(count);
    for (let i = 0; i < count; i++) influences[i] = i;
  }
  return { joints, influences, legacy: true };
}
