// Little-endian binary reader shared by all League file parsers.
export class Reader {
  constructor(data) {
    const u8 = data instanceof Uint8Array ? data : new Uint8Array(data);
    this.buf = u8;
    this.dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    this.pos = 0;
    this.length = u8.byteLength;
  }
  seek(p) { this.pos = p; return this; }
  skip(n) { this.pos += n; return this; }
  get left() { return this.length - this.pos; }
  byte() { return this.dv.getUint8(this.pos++); }
  sbyte() { return this.dv.getInt8(this.pos++); }
  u16() { const v = this.dv.getUint16(this.pos, true); this.pos += 2; return v; }
  i16() { const v = this.dv.getInt16(this.pos, true); this.pos += 2; return v; }
  u32() { const v = this.dv.getUint32(this.pos, true); this.pos += 4; return v; }
  i32() { const v = this.dv.getInt32(this.pos, true); this.pos += 4; return v; }
  f32() { const v = this.dv.getFloat32(this.pos, true); this.pos += 4; return v; }
  u64() { const v = this.dv.getBigUint64(this.pos, true); this.pos += 8; return v; }
  i64() { const v = this.dv.getBigInt64(this.pos, true); this.pos += 8; return v; }
  floats(n) { const out = new Array(n); for (let i = 0; i < n; i++) out[i] = this.f32(); return out; }
  bytes(n) { const v = this.buf.subarray(this.pos, this.pos + n); this.pos += n; return v; }
  /** fixed-size, null-padded ASCII string */
  fixedStr(n) {
    const b = this.bytes(n);
    let end = b.indexOf(0);
    if (end < 0) end = n;
    return latin1(b.subarray(0, end));
  }
  /** null-terminated string */
  cstr() {
    let end = this.pos;
    while (end < this.length && this.buf[end] !== 0) end++;
    const s = latin1(this.buf.subarray(this.pos, end));
    this.pos = end + 1;
    return s;
  }
  /** u16 length-prefixed string */
  str16() { const n = this.u16(); return utf8(this.bytes(n)); }
}

function latin1(b) {
  let s = '';
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return s;
}
const td = new TextDecoder('utf-8');
function utf8(b) { return td.decode(b); }
