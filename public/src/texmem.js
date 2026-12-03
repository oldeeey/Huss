// Keeps a game map's textures from filling the PC's memory. A Deadlock map brings ~1200 textures (most 1024 px):
// as decoded images in RAM plus the same again on the GPU that was ~4.9 GB of RAM and ~4.3 GB of GPU memory, enough
// to take the PC down next to After Effects.
//   - each texture is capped to the "Map detail" size (colour pictures and the rest separately)
//   - once a texture is on the GPU its decoded copy in RAM is let go (the GPU copy is what is drawn)
//   - the map file's own pictures that no material uses are let go at once
import * as THREE from 'three';

/** Largest side in pixels: colour pictures, then everything else (normals, masks, roughness...). */
export const MAP_DETAIL = {
  full: { color: 4096, other: 4096, label: 'Full' },
  balanced: { color: 1024, other: 512, label: 'Balanced' },
  light: { color: 512, other: 256, label: 'Light' },
};
let detail = MAP_DETAIL.balanced;
export function setMapDetail(key) { detail = MAP_DETAIL[key] || MAP_DETAIL.balanced; }
export function mapDetailKey() { return Object.keys(MAP_DETAIL).find((k) => MAP_DETAIL[k] === detail) || 'balanced'; }

const isColour = (tex) => tex.colorSpace === THREE.SRGBColorSpace;
const done = new WeakSet();

function shrink(img, cap) {
  const w = img.width, h = img.height, big = Math.max(w, h);
  if (!(big > cap)) return null;
  const k = cap / big, c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k));
  const g = c.getContext('2d');
  g.imageSmoothingQuality = 'high';
  g.drawImage(img, 0, 0, c.width, c.height);
  return c;
}
function letGo(img) {
  try { img?.close?.(); } catch { /* not an ImageBitmap */ }
  if (img && 'src' in img && typeof img.src === 'string') img.src = '';
}

/**
 * Caps a texture's picture to the map detail and frees its RAM copy after the GPU has it. Call once the picture
 * has loaded (texture.image set). Safe to call more than once.
 */
export function lighten(tex) {
  if (!tex?.isTexture || done.has(tex) || tex.isDataTexture || tex.isRenderTargetTexture) return;
  const img = tex.image;
  if (!img || !(img.width > 0)) return;
  done.add(tex);
  const small = shrink(img, isColour(tex) ? detail.color : detail.other);
  if (small) { tex.image = small; letGo(img); tex.needsUpdate = true; }
  const before = tex.onUpdate;
  tex.onUpdate = function () {
    before?.call(this, tex);
    tex.onUpdate = before;
    const pic = tex.image;
    if (!pic || !(pic.width > 32)) return;
    // the GPU has it now: a stand-in of the same size keeps three.js's bookkeeping, the pixels go
    tex.image = { width: pic.width, height: pic.height };
    letGo(pic);
    if (pic.getContext) { pic.width = pic.height = 1; }
  };
}

/**
 * For textures that are raw data rather than pictures (League's compressed map textures, decoded ones): once the
 * GPU has them, the data in RAM goes. A compressed texture's levels were slices of its whole file, which kept every
 * file of the map in memory: ~360 MB on Summoner's Rift, held for as long as the map stayed loaded.
 */
export function freeOnUpload(tex) {
  if (!tex?.isTexture || done.has(tex)) return;
  done.add(tex);
  const before = tex.onUpdate;
  tex.onUpdate = function () {
    before?.call(this, tex);
    tex.onUpdate = before;
    const empty = new Uint8Array(0);
    if (tex.isCompressedTexture && Array.isArray(tex.mipmaps)) tex.mipmaps = tex.mipmaps.map((m) => ({ width: m.width, height: m.height, data: empty }));
    else if (tex.isDataTexture && tex.image?.data?.length > 4096) tex.image = { width: tex.image.width, height: tex.image.height, data: null };
  };
}

/**
 * Textures only hidden parts use (other forms, props): their pixels (64 MB for 4096 px) leave RAM now and are read
 * again from the skin (tex.userData.reload) the first time a part using them is drawn. Uploading them all up front
 * instead doubled the GPU process's memory.
 */
export function parkHidden(parts, onReady) {
  const shown = new Set();
  for (const p of parts) if (p.material.visible) for (const t of texturesOf(p.material)) shown.add(t);
  for (const p of parts) {
    let parked = false;
    for (const t of texturesOf(p.material)) {
      if (shown.has(t)) continue;
      if (t.userData.parked) { parked = true; continue; }
      if (!t.isDataTexture || !t.userData.reload || !t.image?.data) continue;
      t.image = { width: t.image.width, height: t.image.height, data: null };
      t.version = 0; // nothing to upload until the pixels are back (three.js binds an empty texture meanwhile)
      t.userData.parked = true;
      parked = true;
    }
    if (parked) wakeOnDraw(p.material, onReady);
  }
}

function wakeOnDraw(material, onReady) {
  if (material.userData.wakes) return;
  material.userData.wakes = true;
  const before = material.onBeforeRender;
  material.onBeforeRender = function (...args) {
    before?.apply(this, args);
    for (const t of texturesOf(material)) {
      if (!t.userData.parked || t.userData.waking) continue;
      t.userData.waking = Promise.resolve().then(() => t.userData.reload()).then((d) => {
        if (d?.data) { t.image = { width: d.width, height: d.height, data: d.data }; t.needsUpdate = true; }
      }).catch((err) => console.warn('texture reload', err)).finally(() => {
        t.userData.parked = false; t.userData.waking = null;
        onReady?.();
      });
    }
  };
}

/** Every texture a material uses. */
export function texturesOf(material) {
  const out = [];
  for (const m of [].concat(material || [])) {
    for (const v of Object.values(m)) if (v?.isTexture) out.push(v);
    for (const v of m.userData?.textures || []) if (v?.isTexture) out.push(v); // held only by the compiled shader
    for (const u of Object.values(m.uniforms || {})) {
      const v = u?.value;
      if (v?.isTexture) out.push(v);
      else if (Array.isArray(v)) for (const x of v) if (x?.isTexture) out.push(x);
    }
  }
  return out;
}

/**
 * After a map's materials are final: lightens every texture in use and lets go of the map file's pictures that
 * nothing uses any more (their materials were replaced). gltf: the loaded file; root: the scene in use.
 */
export async function lightenMap(gltf, root) {
  const used = new Set();
  root.traverse((o) => { if (o.material) for (const t of texturesOf(o.material)) used.add(t); });
  for (const t of used) lighten(t);
  let all = [];
  try { all = await gltf.parser.getDependencies('texture'); } catch { /* nothing more to free */ }
  let freed = 0;
  for (const t of all) {
    if (!t || used.has(t)) continue;
    letGo(t.image); t.image = null; t.dispose(); freed++;
  }
  // the parser keeps every loaded part for re-use: the map is built, it is not needed now
  try { gltf.parser.cache?.removeAll?.(); gltf.parser.associations?.clear?.(); } catch { /* older three.js */ }
  return { used: used.size, freed };
}
