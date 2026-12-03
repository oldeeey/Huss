// Reads skin packages straight from disk, without unpacking them:
//   .modpkg            (League Toolkit / Celestial Launcher mod package)
//   .fantome / .zip    (zip with RAW/ files and/or WAD/*.wad.client archives)
//   .wad / .wad.client (League WAD archive; files are known only by path hash)
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const unzstd = zlib.zstdDecompressSync
  ? (buf) => zlib.zstdDecompressSync(buf)
  : (buf) => Buffer.from(require('fzstd').decompress(buf));

function readRange(fd, offset, length) {
  const buf = Buffer.allocUnsafe(length);
  let done = 0;
  while (done < length) {
    const n = fs.readSync(fd, buf, done, length - done, offset + done);
    if (n <= 0) throw new Error('Unexpected end of file');
    done += n;
  }
  return buf;
}

/* ------------------------------------------------------------------ WAD */

/** xxHash64 of a string: how WAD archives name their files. */
function xxh64(str) {
  const M = (1n << 64n) - 1n;
  const P1 = 0x9E3779B185EBCA87n, P2 = 0xC2B2AE3D27D4EB4Fn, P3 = 0x165667B19E3779F9n, P4 = 0x85EBCA77C2B2AE63n, P5 = 0x27D4EB2F165667C5n;
  const rotl = (x, r) => ((x << r) | (x >> (64n - r))) & M;
  const round = (acc, v) => (rotl((acc + v * P2) & M, 31n) * P1) & M;
  const merge = (h, v) => (((h ^ round(0n, v)) * P1) + P4) & M;
  const b = Buffer.from(str, 'utf8'), len = b.length;
  let p = 0, h;
  if (len >= 32) {
    let v1 = (P1 + P2) & M, v2 = P2, v3 = 0n, v4 = (M + 1n - P1) & M;
    for (; p + 32 <= len; p += 32) {
      v1 = round(v1, b.readBigUInt64LE(p)); v2 = round(v2, b.readBigUInt64LE(p + 8));
      v3 = round(v3, b.readBigUInt64LE(p + 16)); v4 = round(v4, b.readBigUInt64LE(p + 24));
    }
    h = (rotl(v1, 1n) + rotl(v2, 7n) + rotl(v3, 12n) + rotl(v4, 18n)) & M;
    h = merge(h, v1); h = merge(h, v2); h = merge(h, v3); h = merge(h, v4);
  } else h = P5;
  h = (h + BigInt(len)) & M;
  for (; p + 8 <= len; p += 8) h = (rotl(h ^ round(0n, b.readBigUInt64LE(p)), 27n) * P1 + P4) & M;
  if (p + 4 <= len) { h = (rotl(h ^ ((BigInt(b.readUInt32LE(p)) * P1) & M), 23n) * P2 + P3) & M; p += 4; }
  for (; p < len; p++) h = (rotl(h ^ ((BigInt(b[p]) * P5) & M), 11n) * P1) & M;
  h ^= h >> 33n; h = (h * P2) & M; h ^= h >> 29n; h = (h * P3) & M; h ^= h >> 32n;
  return h;
}
const hashHex = (p) => xxh64(String(p).toLowerCase()).toString(16).padStart(16, '0');

/**
 * Entries of a WAD held in memory or read through read(offset, length).
 * gamePath: where the archive sits inside the game folder ("data/final/maps/shipping/map11.wad");
 * large files of the game's own archives are stored in pieces listed in a table named after it.
 */
function parseWad(read, size, wadName, gamePath = null) {
  const head = read(0, Math.min(size, 272));
  if (head.toString('latin1', 0, 2) !== 'RW') throw new Error(wadName + ' is not a WAD archive');
  const major = head[2];
  let tocOffset, entrySize = 32;
  if (major === 1) { tocOffset = 12; entrySize = 24; }
  else if (major === 2) tocOffset = 104;
  else tocOffset = 272;
  const count = head.readUInt32LE(tocOffset - 4);
  const toc = read(tocOffset, count * entrySize);
  const entries = new Map();
  for (let i = 0; i < count; i++) {
    const p = i * entrySize;
    const hash = toc.readBigUInt64LE(p).toString(16).padStart(16, '0');
    entries.set(hash, {
      offset: toc.readUInt32LE(p + 8), csize: toc.readUInt32LE(p + 12), usize: toc.readUInt32LE(p + 16),
      type: toc[p + 20] & 0x0f, pieces: toc[p + 20] >> 4, first: entrySize >= 32 ? toc.readUInt16LE(p + 22) : 0,
    });
  }

  const plain = (e) => {
    const raw = read(e.offset, e.csize);
    if (e.type === 0) return raw;
    if (e.type === 1) return zlib.gunzipSync(raw);
    try { return unzstd(raw); } catch (err) { if (e.csize === e.usize) return raw; throw err; }
  };

  // the table of pieces: 16 bytes each (packed size, unpacked size, checksum)
  let pieceTable;
  const pieces = () => {
    if (pieceTable !== undefined) return pieceTable;
    pieceTable = null;
    const fits = (table, e) => {
      let c = 0, u = 0;
      for (let k = 0; k < e.pieces; k++) {
        const p = (e.first + k) * 16;
        if (p + 16 > table.length) return false;
        c += table.readUInt32LE(p); u += table.readUInt32LE(p + 4);
      }
      return c === e.csize && u === e.usize;
    };
    const samples = [...entries.values()].filter((e) => e.type === 4 && e.pieces > 0).slice(0, 12);
    const candidates = [];
    if (gamePath) { const e = entries.get(hashHex(gamePath + '.subchunktoc')); if (e) candidates.push(e); }
    // not found by name: any small file whose contents describe the pieces correctly is the table
    for (const e of entries.values()) if (e.type !== 4 && e.usize % 16 === 0 && e.usize >= 16 && e.usize < (64 << 20) && !candidates.includes(e)) candidates.push(e);
    for (const e of candidates.slice(0, 400)) {
      let table;
      try { table = plain(e); } catch { continue; }
      if (samples.length && samples.every((s) => fits(table, s))) { pieceTable = table; break; }
    }
    return pieceTable;
  };

  return {
    list: () => [...entries].map(([h, e]) => ({ h, s: e.usize })),
    has: (hash) => entries.has(hash),
    get(hash) {
      const e = entries.get(hash);
      if (!e) return null;
      if (e.type === 0 || e.type === 1 || e.type === 3) return plain(e);
      if (e.type === 4) {
        const table = e.pieces > 0 ? pieces() : null;
        if (!table) return plain(e);
        const raw = read(e.offset, e.csize);
        const out = Buffer.allocUnsafe(e.usize);
        let from = 0, to = 0;
        for (let k = 0; k < e.pieces; k++) {
          const p = (e.first + k) * 16;
          const c = table.readUInt32LE(p), u = table.readUInt32LE(p + 4);
          const part = raw.subarray(from, from + c);
          // a piece that did not shrink is stored as it is
          if (c === u) part.copy(out, to); else unzstd(part).copy(out, to);
          from += c; to += u;
        }
        return out;
      }
      throw new Error('Unsupported WAD entry type ' + e.type);
    },
  };
}

/* ------------------------------------------------------------------ modpkg */

function openModpkg(file) {
  const fd = fs.openSync(file, 'r');
  const size = fs.fstatSync(fd).size;
  // the header (names + chunk table) is small; read generously and grow if needed
  let head = readRange(fd, 0, Math.min(size, 1 << 20));
  const need = (n) => { if (n > head.length) head = readRange(fd, 0, Math.min(size, Math.max(n, head.length * 4))); };
  if (head.toString('latin1', 0, 8) !== '_modpkg_') throw new Error('Not a .modpkg file');
  let p = 8;
  const u32 = () => { need(p + 4); const v = head.readUInt32LE(p); p += 4; return v; };
  const cstr = () => { let e = head.indexOf(0, p); while (e < 0 && head.length < size) { need(head.length * 4); e = head.indexOf(0, p); } const s = head.toString('utf8', p, e); p = e + 1; return s; };
  u32(); // version
  const sigSize = u32();
  const chunkCount = u32();
  p += sigSize;
  const layers = [];
  for (let n = u32(), i = 0; i < n; i++) { const len = u32(); need(p + len + 4); layers.push(head.toString('utf8', p, p + len)); p += len + 4; }
  const paths = [];
  for (let n = u32(), i = 0; i < n; i++) paths.push(cstr());
  const wads = [];
  for (let n = u32(), i = 0; i < n; i++) wads.push(cstr());
  p = Math.ceil(p / 8) * 8;
  need(p + chunkCount * 61);

  const chunks = new Map();
  const order = [];
  for (let i = 0; i < chunkCount; i++, p += 61) {
    const rel = paths[head.readUInt32LE(p + 49)];
    if (!rel || rel.startsWith('_meta_/')) continue;
    const layer = layers[head.readUInt32LE(p + 53)] || 'base';
    const wad = wads[head.readUInt32LE(p + 57)] || wads[0] || 'mod.wad.client';
    const name = `${wad}/${rel}`;
    const entry = {
      offset: Number(head.readBigUInt64LE(p + 8)), compression: head[p + 16],
      csize: Number(head.readBigUInt64LE(p + 17)), usize: Number(head.readBigUInt64LE(p + 25)),
    };
    // the base layer wins when several layers ship the same file
    if (!chunks.has(name) || layer === 'base') { if (!chunks.has(name)) order.push(name); chunks.set(name, entry); }
  }
  return {
    files: order.map((name) => ({ p: name, s: chunks.get(name).usize })),
    read(name) {
      const e = chunks.get(name);
      if (!e) return null;
      const raw = readRange(fd, e.offset, e.csize);
      return e.compression === 1 ? unzstd(raw) : raw;
    },
    close: () => fs.closeSync(fd),
  };
}

/* ------------------------------------------------------------------ zip / fantome */

function openZip(file) {
  const fd = fs.openSync(file, 'r');
  const size = fs.fstatSync(fd).size;
  const tailLen = Math.min(size, 65557);
  const tail = readRange(fd, size - tailLen, tailLen);
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('Not a zip / .fantome file');
  const count = tail.readUInt16LE(eocd + 10);
  const dirSize = tail.readUInt32LE(eocd + 12), dirOffset = tail.readUInt32LE(eocd + 16);
  const dir = readRange(fd, dirOffset, dirSize);
  const entries = new Map();
  for (let i = 0, p = 0; i < count && p + 46 <= dir.length; i++) {
    if (dir.readUInt32LE(p) !== 0x02014b50) break;
    const method = dir.readUInt16LE(p + 10), csize = dir.readUInt32LE(p + 20), usize = dir.readUInt32LE(p + 24);
    const nameLen = dir.readUInt16LE(p + 28), extraLen = dir.readUInt16LE(p + 30), commentLen = dir.readUInt16LE(p + 32);
    const local = dir.readUInt32LE(p + 42);
    const name = dir.toString('utf8', p + 46, p + 46 + nameLen).split('\\').join('/');
    if (!name.endsWith('/')) entries.set(name, { method, csize, usize, local });
    p += 46 + nameLen + extraLen + commentLen;
  }
  const extract = (e) => {
    const lh = readRange(fd, e.local, 30);
    const start = e.local + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
    const raw = readRange(fd, start, e.csize);
    if (e.method === 0) return raw;
    if (e.method === 8) return zlib.inflateRawSync(raw);
    throw new Error('Unsupported zip compression method ' + e.method);
  };

  const files = [];
  const wads = new Map();
  for (const [name, e] of entries) {
    if (/\.wad(\.client)?$/i.test(name)) {
      // a packed WAD inside the zip: unpack it to memory once and index it by path hash
      const data = extract(e);
      const wadName = path.posix.basename(name);
      const wad = parseWad((o, n) => data.subarray(o, o + n), data.length, wadName);
      wads.set(wadName, wad);
      for (const f of wad.list()) files.push({ p: `${wadName}#${f.h}`, h: f.h, s: f.s, w: wadName });
    } else files.push({ p: name, s: e.usize });
  }
  return {
    files,
    read(name) {
      const i = name.indexOf('#');
      if (i > 0 && wads.has(name.slice(0, i))) return wads.get(name.slice(0, i)).get(name.slice(i + 1));
      const e = entries.get(name);
      return e ? extract(e) : null;
    },
    close: () => fs.closeSync(fd),
  };
}

function openWadFile(file) {
  const fd = fs.openSync(file, 'r');
  const size = fs.fstatSync(fd).size;
  const wadName = path.basename(file);
  const inGame = /\/Game\/(DATA\/.+?\.wad)(\.client)?$/i.exec(file.split(path.sep).join('/'));
  const wad = parseWad((o, n) => readRange(fd, o, n), size, wadName, inGame ? inGame[1].toLowerCase() : null);
  return {
    files: wad.list().map((f) => ({ p: `${wadName}#${f.h}`, h: f.h, s: f.s, w: wadName })),
    read: (name) => wad.get(name.slice(name.indexOf('#') + 1)),
    has: (hash) => wad.has(hash),
    get: (hash) => wad.get(hash),
    close: () => fs.closeSync(fd),
  };
}

const isArchive = (file) => /\.(modpkg|fantome|zip|wad|wad\.client)$/i.test(file);

function openArchive(file) {
  if (/\.modpkg$/i.test(file)) return openModpkg(file);
  if (/\.(fantome|zip)$/i.test(file)) return openZip(file);
  if (/\.wad(\.client)?$/i.test(file)) return openWadFile(file);
  throw new Error('Unsupported file type');
}

module.exports = { openArchive, isArchive, hashHex };
