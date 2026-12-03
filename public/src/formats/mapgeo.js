import { Reader } from './reader.js';

// Vertex element names and sizes used by League environment geometry (.mapgeo, "OEGM").
const NAME = { POSITION: 0, NORMAL: 2, COLOR: 4, UV0: 7, UV7: 14 };
const FORMAT_SIZE = [4, 8, 12, 16, 4, 4, 4, 8, 8, 8, 4, 8, 8];

function sizedString(r) {
  const n = r.u32();
  if (n > 4096) throw new Error('unreasonable string length ' + n + ' at ' + (r.pos - 4));
  let s = '';
  for (let i = 0; i < n; i++) s += String.fromCharCode(r.byte());
  return s;
}

/**
 * Parse a map geometry file.
 * Returns { version, samplers:[name], meshes:[{ vertexCount, positions, normals, uvs, uvsBaked, colors,
 *   indices, submeshes:[{material,start,count}], transform(16, row-major), bbox, visibility, quality,
 *   textures:{ samplerIndex: path }, bakedScale, bakedBias, doubleSided }] }
 * Vertex data is only decoded for meshes accepted by `filter(mesh)` (bbox is known before decoding).
 */
export function parseMapGeo(data, { filter = null, log = null } = {}) {
  const r = new Reader(data);
  if (r.fixedStr(4) !== 'OEGM') throw new Error('Not a .mapgeo file');
  const version = r.u32();
  if (version < 13) throw new Error('Map geometry version ' + version + ' is too old for this reader');

  // names of the per-mesh texture slots
  const samplers = [];
  if (version >= 17) {
    const n = r.u32();
    for (let i = 0; i < n; i++) { const index = r.u32(); samplers[index] = sizedString(r); }
  } else {
    samplers[0] = sizedString(r);
    samplers[1] = sizedString(r);
  }

  // vertex layouts
  const declCount = r.u32();
  const decls = [];
  for (let i = 0; i < declCount; i++) {
    r.u32(); // usage
    const n = r.u32();
    const elements = [];
    let stride = 0;
    for (let k = 0; k < 15; k++) {
      const name = r.u32(), format = r.u32();
      if (k < n) { elements.push({ name, format, offset: stride }); stride += FORMAT_SIZE[format] ?? 4; }
    }
    decls.push({ elements, stride });
  }

  const vbCount = r.u32();
  const vbs = [];
  for (let i = 0; i < vbCount; i++) {
    r.byte(); // visibility
    const size = r.u32();
    vbs.push({ offset: r.pos, size });
    r.skip(size);
  }
  const ibCount = r.u32();
  const ibs = [];
  for (let i = 0; i < ibCount; i++) {
    r.byte();
    const size = r.u32();
    ibs.push({ offset: r.pos, size });
    r.skip(size);
  }
  log?.(`version ${version}, samplers ${JSON.stringify(samplers)}, ${declCount} layouts, ${vbCount} vertex buffers, ${ibCount} index buffers`);

  const meshCount = r.u32();
  const meshes = [];
  const dv = r.dv;
  for (let m = 0; m < meshCount; m++) {
    const mesh = { id: m };
    mesh.vertexCount = r.u32();
    const usedDecls = r.u32();
    const declBase = r.u32();
    const meshVbs = [];
    for (let k = 0; k < usedDecls; k++) meshVbs.push(r.u32());
    const indexCount = r.u32();
    const ibId = r.u32();
    mesh.indexCount = indexCount;
    // which map layers (seasonal variants) show this mesh
    mesh.visibility = r.byte();
    if (version >= 18) r.u32();
    if (version >= 15) r.u32(); // visibility controller
    const subCount = r.u32();
    mesh.submeshes = [];
    for (let k = 0; k < subCount; k++) {
      r.u32(); // hash
      const material = sizedString(r);
      const start = r.u32(), count = r.u32();
      r.u32(); r.u32(); // min / max vertex
      mesh.submeshes.push({ material, start, count });
    }
    mesh.doubleSided = r.byte() !== 0;
    mesh.bbox = r.floats(6);
    mesh.transform = r.floats(16);
    mesh.quality = r.byte();
    if (version >= 14) r.byte();           // layer transition behaviour
    if (version >= 16) r.u16(); else r.byte(); // render flags
    // light channels: texture + scale + bias
    const channel = () => { const tex = sizedString(r); r.floats(4); return tex; };
    channel(); // baked light
    channel(); // stationary light
    mesh.textures = {};
    if (version >= 17) {
      const n = r.u32();
      for (let k = 0; k < n; k++) { const index = r.u32(); mesh.textures[index] = sizedString(r); }
      mesh.bakedScale = r.floats(2);
      mesh.bakedBias = r.floats(2);
    } else {
      mesh.textures[0] = sizedString(r);
      mesh.bakedScale = r.floats(2);
      mesh.bakedBias = r.floats(2);
    }

    if (!filter || filter(mesh)) {
      // decode the vertex streams this mesh uses
      const n = mesh.vertexCount;
      const need = (arr, size) => arr || new Float32Array(n * size);
      for (let k = 0; k < usedDecls; k++) {
        const decl = decls[declBase + k], vb = vbs[meshVbs[k]];
        if (!decl || !vb) throw new Error(`mesh ${m} refers to a missing vertex stream`);
        for (const el of decl.elements) {
          const base = vb.offset + el.offset, st = decl.stride;
          if (el.name === NAME.POSITION) {
            const out = mesh.positions = need(mesh.positions, 3);
            for (let i = 0, p = base; i < n; i++, p += st) { out[i * 3] = dv.getFloat32(p, true); out[i * 3 + 1] = dv.getFloat32(p + 4, true); out[i * 3 + 2] = dv.getFloat32(p + 8, true); }
          } else if (el.name === NAME.NORMAL) {
            const out = mesh.normals = need(mesh.normals, 3);
            for (let i = 0, p = base; i < n; i++, p += st) { out[i * 3] = dv.getFloat32(p, true); out[i * 3 + 1] = dv.getFloat32(p + 4, true); out[i * 3 + 2] = dv.getFloat32(p + 8, true); }
          } else if (el.name === NAME.UV0 || el.name === NAME.UV7) {
            const out = need(null, 2);
            for (let i = 0, p = base; i < n; i++, p += st) { out[i * 2] = dv.getFloat32(p, true); out[i * 2 + 1] = dv.getFloat32(p + 4, true); }
            if (el.name === NAME.UV0) mesh.uvs = out; else mesh.uvsBaked = out;
          } else if (el.name === NAME.COLOR) {
            const out = mesh.colors = new Uint8Array(n * 4);
            for (let i = 0, p = base; i < n; i++, p += st) { out[i * 4] = dv.getUint8(p + 2); out[i * 4 + 1] = dv.getUint8(p + 1); out[i * 4 + 2] = dv.getUint8(p); out[i * 4 + 3] = dv.getUint8(p + 3); }
          }
        }
      }
      const ib = ibs[ibId];
      if (!ib) throw new Error(`mesh ${m} refers to a missing index buffer`);
      mesh.indices = new Uint16Array(data.buffer.slice(data.byteOffset + ib.offset, data.byteOffset + ib.offset + ib.size));
      mesh.indexCount = indexCount;
    }
    meshes.push(mesh);
  }
  return { version, samplers, meshes };
}
