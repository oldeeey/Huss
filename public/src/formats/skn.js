import { Reader } from './reader.js';

/** Parse a League "simple skin" mesh (.skn). Data stays in League's left-handed space. */
export function parseSKN(data) {
  const r = new Reader(data);
  if (r.u32() !== 0x00112233) throw new Error('Not a .skn file (bad magic)');
  const major = r.u16();
  const minor = r.u16();
  const submeshes = [];
  let indexCount, vertexCount, vertexSize = 0, vertexType = 0;

  if (major === 0) {
    indexCount = r.u32();
    vertexCount = r.u32();
  } else {
    const n = r.u32();
    for (let i = 0; i < n; i++) {
      submeshes.push({
        name: r.fixedStr(64),
        startVertex: r.u32(), vertexCount: r.u32(),
        startIndex: r.u32(), indexCount: r.u32(),
      });
    }
    if (major === 4) r.u32(); // flags
    indexCount = r.u32();
    vertexCount = r.u32();
    if (major === 4) {
      vertexSize = r.u32();
      vertexType = r.u32();
      r.skip(4 * 6 + 4 * 4); // bounding box + bounding sphere
    }
  }

  const indices = new Uint16Array(indexCount);
  for (let i = 0; i < indexCount; i++) indices[i] = r.u16();

  if (!vertexSize) {
    // v0-v2 do not store the vertex size: infer it from what is left in the file.
    const guess = Math.floor(r.left / vertexCount);
    vertexSize = guess >= 72 ? 72 : guess >= 56 ? 56 : 52;
  }
  const hasColor = vertexSize >= 56;

  const positions = new Float32Array(vertexCount * 3);
  const normals = new Float32Array(vertexCount * 3);
  const uvs = new Float32Array(vertexCount * 2);
  const boneIndices = new Uint8Array(vertexCount * 4);
  const weights = new Float32Array(vertexCount * 4);
  const colors = hasColor ? new Uint8Array(vertexCount * 4) : null;
  const dv = r.dv;
  let p = r.pos;
  for (let i = 0; i < vertexCount; i++, p += vertexSize) {
    positions[i * 3] = dv.getFloat32(p, true);
    positions[i * 3 + 1] = dv.getFloat32(p + 4, true);
    positions[i * 3 + 2] = dv.getFloat32(p + 8, true);
    boneIndices[i * 4] = dv.getUint8(p + 12);
    boneIndices[i * 4 + 1] = dv.getUint8(p + 13);
    boneIndices[i * 4 + 2] = dv.getUint8(p + 14);
    boneIndices[i * 4 + 3] = dv.getUint8(p + 15);
    for (let k = 0; k < 4; k++) weights[i * 4 + k] = dv.getFloat32(p + 16 + k * 4, true);
    normals[i * 3] = dv.getFloat32(p + 32, true);
    normals[i * 3 + 1] = dv.getFloat32(p + 36, true);
    normals[i * 3 + 2] = dv.getFloat32(p + 40, true);
    uvs[i * 2] = dv.getFloat32(p + 44, true);
    uvs[i * 2 + 1] = dv.getFloat32(p + 48, true);
    if (colors) {
      // stored BGRA
      colors[i * 4] = dv.getUint8(p + 54);
      colors[i * 4 + 1] = dv.getUint8(p + 53);
      colors[i * 4 + 2] = dv.getUint8(p + 52);
      colors[i * 4 + 3] = dv.getUint8(p + 55);
    }
  }

  if (!submeshes.length) {
    submeshes.push({ name: 'Base', startVertex: 0, vertexCount, startIndex: 0, indexCount });
  }
  return { major, minor, submeshes, indices, vertexCount, vertexSize, positions, normals, uvs, boneIndices, weights, colors };
}
