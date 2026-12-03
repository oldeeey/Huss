import { Reader } from './reader.js';

/** FNV-1a 32 of the lowercased name: how .bin files reference class and field names. */
export function fnv1a(str) {
  let h = 0x811c9dc5;
  const s = str.toLowerCase();
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

const T = {
  NONE: 0, BOOL: 1, I8: 2, U8: 3, I16: 4, U16: 5, I32: 6, U32: 7, I64: 8, U64: 9, F32: 10,
  VEC2: 11, VEC3: 12, VEC4: 13, MTX44: 14, RGBA: 15, STRING: 16, HASH: 17, FILE: 18,
  LIST: 0x80, LIST2: 0x81, POINTER: 0x82, EMBED: 0x83, LINK: 0x84, OPTION: 0x85, MAP: 0x86, FLAG: 0x87,
};

/** Parse a property .bin into { linked:[paths], entries:[{classHash, pathHash, fields:Map}] }. */
export function parseBIN(data) {
  const r = new Reader(data);
  let magic = r.fixedStr(4);
  if (magic === 'PTCH') { r.skip(8); magic = r.fixedStr(4); }
  if (magic !== 'PROP') throw new Error('Not a property .bin file');
  const version = r.u32();
  const linked = [];
  if (version >= 2) {
    const n = r.u32();
    for (let i = 0; i < n; i++) linked.push(r.str16());
  }
  const count = r.u32();
  const classes = [];
  for (let i = 0; i < count; i++) classes.push(r.u32());
  const entries = [];
  for (let i = 0; i < count; i++) {
    const length = r.u32();
    const end = r.pos + length;
    // Hash values are 4 bytes in most files but 8 bytes in some (map materials). An entry is
    // read correctly when its fields end exactly where the entry ends, so try both widths.
    const start = r.pos;
    for (const wide of [false, true]) {
      try {
        r.seek(start);
        wideHashes = wide;
        const pathHash = r.u32();
        const fields = readFields(r);
        if (r.pos !== end) continue;
        entries.push({ classHash: classes[i], pathHash, fields });
        break;
      } catch (err) {
        // try the other width; a single unreadable entry should not take the whole file down
      }
    }
    wideHashes = false;
    r.seek(end);
  }
  return { version, linked, entries };
}

let wideHashes = false;

function readFields(r) {
  const n = r.u16();
  const fields = new Map();
  for (let i = 0; i < n; i++) {
    const hash = r.u32();
    const type = r.byte();
    fields.set(hash, readValue(r, type));
  }
  return fields;
}

function readValue(r, type) {
  switch (type) {
    case T.NONE: return null;
    case T.BOOL: case T.FLAG: return r.byte() !== 0;
    case T.I8: return r.sbyte();
    case T.U8: return r.byte();
    case T.I16: return r.i16();
    case T.U16: return r.u16();
    case T.I32: return r.i32();
    case T.HASH: return wideHashes ? r.u64() : r.u32();
    case T.U32: case T.LINK: return r.u32();
    case T.I64: return r.i64();
    case T.U64: case T.FILE: return r.u64();
    case T.F32: return r.f32();
    case T.VEC2: return r.floats(2);
    case T.VEC3: return r.floats(3);
    case T.VEC4: return r.floats(4);
    case T.MTX44: return r.floats(16);
    case T.RGBA: return [r.byte(), r.byte(), r.byte(), r.byte()];
    case T.STRING: return r.str16();
    case T.LIST: case T.LIST2: {
      const vt = r.byte();
      r.u32();
      const n = r.u32();
      const out = new Array(n);
      for (let i = 0; i < n; i++) out[i] = readValue(r, vt);
      return out;
    }
    case T.POINTER: case T.EMBED: {
      const classHash = r.u32();
      if (classHash === 0) return null;
      const size = r.u32();
      const end = r.pos + size;
      const fields = readFields(r);
      r.seek(end);
      return { classHash, fields };
    }
    case T.OPTION: {
      const vt = r.byte();
      return r.byte() ? readValue(r, vt) : null;
    }
    case T.MAP: {
      const kt = r.byte(), vt = r.byte();
      r.u32();
      const n = r.u32();
      const out = new Array(n);
      for (let i = 0; i < n; i++) { const k = readValue(r, kt); out[i] = [k, readValue(r, vt)]; }
      return out;
    }
    default: throw new Error('Unknown bin value type ' + type);
  }
}

const H = (name) => fnv1a(name);
const F = {
  skinMeshProperties: H('skinMeshProperties'), skeleton: H('skeleton'), simpleSkin: H('simpleSkin'),
  texture: H('texture'), material: H('material'), materialOverride: H('materialOverride'),
  submesh: H('submesh'), initialSubmeshToHide: H('initialSubmeshToHide'),
  samplerValues: H('samplerValues'), textureName: H('textureName'), samplerName: H('samplerName'), texturePath: H('texturePath'),
  mClipDataMap: H('mClipDataMap'), mAnimationResourceData: H('mAnimationResourceData'), mAnimationFilePath: H('mAnimationFilePath'),
};
const isTexPath = (s) => typeof s === 'string' && /\.(tex|dds)$/i.test(s);

/** Diffuse texture of a StaticMaterialDef-like entry, if it has one. */
function materialDiffuse(fields) {
  const samplers = fields.get(F.samplerValues);
  if (!Array.isArray(samplers)) return null;
  let first = null;
  for (const s of samplers) {
    if (!s || !s.fields) continue;
    const path = s.fields.get(F.texturePath);
    if (!isTexPath(path)) continue;
    const name = String(s.fields.get(F.textureName) ?? s.fields.get(F.samplerName) ?? '');
    if (/diffuse|base_?color|main_?tex|albedo/i.test(name)) return path;
    first ??= path;
  }
  return first;
}

/**
 * Pull what the renderer needs out of a skinN.bin:
 * { skeleton, simpleSkin, texture, hidden:[submesh], overrides:[{submesh, texture}] }
 */
export function extractSkinInfo(bin) {
  const materials = new Map();
  for (const e of bin.entries) {
    const tex = materialDiffuse(e.fields);
    if (tex) materials.set(e.pathHash, tex);
  }
  for (const e of bin.entries) {
    const smp = e.fields.get(F.skinMeshProperties);
    if (!smp || !smp.fields) continue;
    const f = smp.fields;
    const info = {
      skeleton: f.get(F.skeleton) || null,
      simpleSkin: f.get(F.simpleSkin) || null,
      texture: f.get(F.texture) || null,
      hidden: String(f.get(F.initialSubmeshToHide) || '').split(/[\s,]+/).filter(Boolean),
      overrides: [],
    };
    if (!info.texture && f.get(F.material)) info.texture = materials.get(f.get(F.material)) || null;
    const list = f.get(F.materialOverride);
    if (Array.isArray(list)) {
      for (const o of list) {
        if (!o || !o.fields) continue;
        const submesh = o.fields.get(F.submesh);
        const texture = o.fields.get(F.texture) || materials.get(o.fields.get(F.material)) || null;
        if (submesh && texture) info.overrides.push({ submesh, texture });
      }
    }
    if (info.simpleSkin) return info;
  }
  return null;
}

/**
 * Clips of an animation graph bin: [{ key: clip-name hash, ref: path string | xxh64 path hash }].
 * Newer bins store the .anm path as a hash, so the clip key is the only hint of its name.
 */
export function extractAnimationClips(bin) {
  const out = [];
  for (const e of bin.entries) {
    const map = e.fields.get(F.mClipDataMap);
    if (!Array.isArray(map)) continue;
    for (const pair of map) {
      if (!Array.isArray(pair)) continue;
      const ref = pair[1]?.fields?.get(F.mAnimationResourceData)?.fields?.get(F.mAnimationFilePath);
      if (typeof ref === 'string' || typeof ref === 'bigint') out.push({ key: typeof pair[0] === 'number' ? pair[0] >>> 0 : 0, ref });
    }
  }
  return out;
}

let clipNames = null;
/** Hash -> name for the clip names champions commonly use ("Idle1", "Spell3_To_Run", ...). */
export function knownClipNames() {
  if (clipNames) return clipNames;
  clipNames = new Map();
  const bases = ['Idle', 'Run', 'Attack', 'Crit', 'Spell', 'Channel', 'Recall', 'Death', 'Dance', 'Joke', 'Taunt', 'Laugh', 'Respawn', 'Spawn', 'Homeguard', 'Knockup', 'Stunned', 'Windown', 'Passive'];
  const tails = ['', '_Base', '_In', '_Out', '_Loop', '_To_Idle', '_ToIdle', '_To_Run', '_ToRun', '_Into_Idle', '_Winddown', '_Wndup', '_Windup', '_Var1', '_Var2', '_Sway', '_Enter', '_Exit',
    '_Frenzy', '_Fast', '_Haste', '_Slow', '_Homeguard', '_Short', '_Cast', '_Hit', '_Dash', '_Ally', '_Transform', '_Upper', '_Lower', '_Start', '_End', '_Intro', '_Idle'];
  for (const b of bases) for (const n of ['', '1', '2', '3', '4', '5', '6']) for (const t of tails) {
    const name = b + n + t;
    const h = fnv1a(name);
    if (!clipNames.has(h)) clipNames.set(h, name);
  }
  return clipNames;
}

/** Animation name -> .anm path pairs from an animation graph bin (best effort). */
export function extractAnimationPaths(bin) {
  const out = [];
  const walk = (v) => {
    if (!v) return;
    if (typeof v === 'string') { if (/\.anm$/i.test(v)) out.push(v); return; }
    if (Array.isArray(v)) { for (const x of v) walk(x); return; }
    if (v.fields instanceof Map) for (const x of v.fields.values()) walk(x);
  };
  for (const e of bin.entries) for (const x of e.fields.values()) walk(x);
  return [...new Set(out)];
}
