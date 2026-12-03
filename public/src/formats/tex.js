// Texture decoding for League .tex and standard .dds files.
// Everything is decoded on the CPU to plain RGBA8 so it works on any GPU.

/** Returns { width, height, data:Uint8Array(RGBA), hasAlpha } for a .tex or .dds buffer. */
export function decodeTexture(buffer, nameHint = '') {
  const u8 = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const magic = String.fromCharCode(u8[0], u8[1], u8[2], u8[3]);
  if (magic === 'TEX\0') return decodeTEX(u8);
  if (magic === 'DDS ') return decodeDDS(u8);
  throw new Error('Unsupported texture format' + (nameHint ? ' (' + nameHint + ')' : ''));
}

function decodeTEX(u8) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const width = dv.getUint16(4, true);
  const height = dv.getUint16(6, true);
  const format = u8[9];
  const hasMips = (u8[11] & 1) !== 0;
  const info = {
    10: { block: 8, dec: decodeBC1 },   // DXT1
    11: { block: 16, dec: decodeBC2 },  // DXT3
    12: { block: 16, dec: decodeBC3 },  // DXT5
    20: { bpp: 4 },                     // BGRA8
  }[format];
  if (!info) throw new Error('Unsupported .tex pixel format ' + format);
  const size = info.block
    ? Math.max(1, (width + 3) >> 2) * Math.max(1, (height + 3) >> 2) * info.block
    : width * height * 4;
  // With mipmaps the chain is stored smallest-first, so the full-size image is the tail of the file.
  const offset = hasMips ? u8.byteLength - size : 12;
  if (offset < 12 || offset + size > u8.byteLength) throw new Error('.tex file is truncated');
  const out = new Uint8Array(width * height * 4);
  if (info.block) info.dec(u8, offset, width, height, out);
  else bgraToRgba(u8, offset, width * height, out);
  return { width, height, data: out, hasAlpha: format !== 10 && scanAlpha(out) };
}

function decodeDDS(u8) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const height = dv.getUint32(12, true);
  const width = dv.getUint32(16, true);
  const pfFlags = dv.getUint32(80, true);
  const fourCC = String.fromCharCode(u8[84], u8[85], u8[86], u8[87]);
  const bitCount = dv.getUint32(88, true);
  const out = new Uint8Array(width * height * 4);
  let offset = 128;
  if (pfFlags & 0x4) {
    if (fourCC === 'DXT1') decodeBC1(u8, offset, width, height, out);
    else if (fourCC === 'DXT3') decodeBC2(u8, offset, width, height, out);
    else if (fourCC === 'DXT5') decodeBC3(u8, offset, width, height, out);
    else if (fourCC === 'DX10') {
      const dxgi = dv.getUint32(128, true);
      offset = 148;
      if (dxgi === 71 || dxgi === 72) decodeBC1(u8, offset, width, height, out);
      else if (dxgi === 74 || dxgi === 75) decodeBC2(u8, offset, width, height, out);
      else if (dxgi === 77 || dxgi === 78) decodeBC3(u8, offset, width, height, out);
      else if (dxgi === 87 || dxgi === 91) bgraToRgba(u8, offset, width * height, out);
      else if (dxgi === 28 || dxgi === 29) out.set(u8.subarray(offset, offset + width * height * 4));
      else throw new Error('Unsupported DDS DXGI format ' + dxgi);
    } else throw new Error('Unsupported DDS compression ' + fourCC);
    return { width, height, data: out, hasAlpha: fourCC !== 'DXT1' && scanAlpha(out) };
  }
  if (bitCount === 32) {
    const rMask = dv.getUint32(92, true);
    if (rMask === 0x000000ff) out.set(u8.subarray(offset, offset + width * height * 4));
    else bgraToRgba(u8, offset, width * height, out);
    if (!(pfFlags & 0x1)) for (let i = 3; i < out.length; i += 4) out[i] = 255;
  } else if (bitCount === 24) {
    for (let i = 0, p = offset; i < width * height; i++, p += 3) {
      out[i * 4] = u8[p + 2]; out[i * 4 + 1] = u8[p + 1]; out[i * 4 + 2] = u8[p]; out[i * 4 + 3] = 255;
    }
  } else throw new Error('Unsupported DDS bit depth ' + bitCount);
  return { width, height, data: out, hasAlpha: scanAlpha(out) };
}

function bgraToRgba(src, off, pixels, out) {
  for (let i = 0, p = off; i < pixels; i++, p += 4) {
    out[i * 4] = src[p + 2]; out[i * 4 + 1] = src[p + 1]; out[i * 4 + 2] = src[p]; out[i * 4 + 3] = src[p + 3];
  }
}

/** True when a meaningful share of the image is actually transparent. */
function scanAlpha(rgba) {
  let below = 0;
  const step = Math.max(4, (rgba.length >> 16) & ~3) || 4; // sample ~16k pixels
  let n = 0;
  for (let i = 3; i < rgba.length; i += step) { n++; if (rgba[i] < 250) below++; }
  return below / n > 0.002;
}

const pal = new Uint8Array(16);

function colorBlock(src, p, forceFour) {
  const c0 = src[p] | (src[p + 1] << 8), c1 = src[p + 2] | (src[p + 3] << 8);
  const r0 = (c0 >> 11) & 31, g0 = (c0 >> 5) & 63, b0 = c0 & 31;
  const r1 = (c1 >> 11) & 31, g1 = (c1 >> 5) & 63, b1 = c1 & 31;
  pal[0] = (r0 << 3) | (r0 >> 2); pal[1] = (g0 << 2) | (g0 >> 4); pal[2] = (b0 << 3) | (b0 >> 2); pal[3] = 255;
  pal[4] = (r1 << 3) | (r1 >> 2); pal[5] = (g1 << 2) | (g1 >> 4); pal[6] = (b1 << 3) | (b1 >> 2); pal[7] = 255;
  if (c0 > c1 || forceFour) {
    pal[8] = (2 * pal[0] + pal[4] + 1) / 3; pal[9] = (2 * pal[1] + pal[5] + 1) / 3; pal[10] = (2 * pal[2] + pal[6] + 1) / 3; pal[11] = 255;
    pal[12] = (pal[0] + 2 * pal[4] + 1) / 3; pal[13] = (pal[1] + 2 * pal[5] + 1) / 3; pal[14] = (pal[2] + 2 * pal[6] + 1) / 3; pal[15] = 255;
  } else {
    pal[8] = (pal[0] + pal[4]) >> 1; pal[9] = (pal[1] + pal[5]) >> 1; pal[10] = (pal[2] + pal[6]) >> 1; pal[11] = 255;
    pal[12] = 0; pal[13] = 0; pal[14] = 0; pal[15] = 0;
  }
}

function writeColors(src, p, x0, y0, w, h, out, keepAlpha) {
  for (let y = 0; y < 4; y++) {
    const py = y0 + y;
    if (py >= h) break;
    const row = src[p + 4 + y];
    for (let x = 0; x < 4; x++) {
      const px = x0 + x;
      if (px >= w) continue;
      const i = ((row >> (x * 2)) & 3) * 4, o = (py * w + px) * 4;
      out[o] = pal[i]; out[o + 1] = pal[i + 1]; out[o + 2] = pal[i + 2];
      if (!keepAlpha) out[o + 3] = pal[i + 3];
    }
  }
}

function decodeBC1(src, off, w, h, out) {
  let p = off;
  for (let by = 0; by < h; by += 4) for (let bx = 0; bx < w; bx += 4, p += 8) {
    colorBlock(src, p, false);
    writeColors(src, p, bx, by, w, h, out, false);
  }
}

function decodeBC2(src, off, w, h, out) {
  let p = off;
  for (let by = 0; by < h; by += 4) for (let bx = 0; bx < w; bx += 4, p += 16) {
    for (let y = 0; y < 4 && by + y < h; y++) {
      const row = src[p + y * 2] | (src[p + y * 2 + 1] << 8);
      for (let x = 0; x < 4 && bx + x < w; x++) out[((by + y) * w + bx + x) * 4 + 3] = ((row >> (x * 4)) & 15) * 17;
    }
    colorBlock(src, p + 8, true);
    writeColors(src, p + 8, bx, by, w, h, out, true);
  }
}

const alphaPal = new Uint8Array(8);
function decodeBC3(src, off, w, h, out) {
  let p = off;
  for (let by = 0; by < h; by += 4) for (let bx = 0; bx < w; bx += 4, p += 16) {
    const a0 = src[p], a1 = src[p + 1];
    alphaPal[0] = a0; alphaPal[1] = a1;
    if (a0 > a1) {
      for (let i = 1; i < 7; i++) alphaPal[i + 1] = ((7 - i) * a0 + i * a1 + 3) / 7;
    } else {
      for (let i = 1; i < 5; i++) alphaPal[i + 1] = ((5 - i) * a0 + i * a1 + 2) / 5;
      alphaPal[6] = 0; alphaPal[7] = 255;
    }
    // 48 bits of 3-bit indices, split in two 24-bit halves
    const lo = src[p + 2] | (src[p + 3] << 8) | (src[p + 4] << 16);
    const hi = src[p + 5] | (src[p + 6] << 8) | (src[p + 7] << 16);
    for (let y = 0; y < 4 && by + y < h; y++) {
      const bits = y < 2 ? lo >> (y * 12) : hi >> ((y - 2) * 12);
      for (let x = 0; x < 4 && bx + x < w; x++) out[((by + y) * w + bx + x) * 4 + 3] = alphaPal[(bits >> (x * 3)) & 7];
    }
    colorBlock(src, p + 8, true);
    writeColors(src, p + 8, bx, by, w, h, out, true);
  }
}
