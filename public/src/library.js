// Turns a skin (unpacked folder, .modpkg, .fantome or .wad.client) into loadable models and animations.
import { parseBIN, extractSkinInfo, extractAnimationPaths, extractAnimationClips, knownClipNames } from './formats/bin.js';
import { xxh64 } from './formats/xxh64.js';

const baseName = (p) => p.slice(p.lastIndexOf('/') + 1);
const dirName = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const stripExt = (n) => n.replace(/\.[^.]+$/, '');
const norm = (p) => String(p).toLowerCase().split('\\').join('/');

/** "…/briar.wad.client/assets/x/y.tex" -> "assets/x/y.tex" (the path the game itself uses). */
function gameKey(lower) {
  if (lower.startsWith('assets/') || lower.startsWith('data/')) return lower;
  const a = lower.indexOf('/assets/'), d = lower.indexOf('/data/');
  const i = a < 0 ? d : d < 0 ? a : Math.min(a, d);
  return i < 0 ? null : lower.slice(i + 1);
}

/**
 * A Deadlock skin: the server decodes its .vpk into one .glb per hero (see deadlock.js). Same shape as SkinLibrary
 * for the app: root, models (id, label, champion), animationsFor(model); load(model) gives the mesh, skeleton, clips
 * and texture names (see formats/glbhero.js).
 */
export class DeadlockLibrary {
  constructor(json) {
    this.game = 'deadlock';
    this.root = json.root;
    this.cache = json.cache;
    this.name = json.name;
    this.models = json.models.map((m, i) => ({ ...m, id: String(i), champion: m.label.toLowerCase(), overrides: [], hidden: [] }));
  }
  url(rel) { return `/api/dl/file?cache=${encodeURIComponent(this.cache)}&p=${encodeURIComponent(rel)}`; }
  async load(model) {
    if (!model.data) {
      const res = await fetch(this.url(model.glb));
      if (!res.ok) throw new Error('Could not read the decoded ' + model.label);
      const { convertGlbHero } = await import('./formats/glbhero.js');
      model.data = convertGlbHero(await res.arrayBuffer(), model.meshVisible, model.constraints);
      model.hidden = model.data.hiddenParts;
    }
    return model.data;
  }
  /** A texture of the hero as raw pixels (what makeTexture takes). */
  async readImage(model, uri) {
    const dir = model.glb.includes('/') ? model.glb.slice(0, model.glb.lastIndexOf('/') + 1) : '';
    const res = await fetch(this.url(dir + uri));
    if (!res.ok) return null;
    const bmp = await createImageBitmap(await res.blob(), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
    const cv = new OffscreenCanvas(bmp.width, bmp.height), cx = cv.getContext('2d');
    cx.drawImage(bmp, 0, 0);
    const data = new Uint8Array(cx.getImageData(0, 0, bmp.width, bmp.height).data.buffer);
    bmp.close(); // the pixels are copied out: the decoded bitmap goes
    let hasAlpha = false;
    for (let i = 3; i < data.length; i += 4 * 97) if (data[i] < 250) { hasAlpha = true; break; }
    return { data, width: cv.width, height: cv.height, hasAlpha };
  }
  async animationsFor(model) {
    const d = await this.load(model);
    return d.clips.map((c) => ({ name: c.name, file: { path: `deadlock:${model.hero}:${c.name}` }, clip: c.clip }))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  }
}

export class SkinLibrary {
  static async open(location) {
    const res = await fetch('/api/scan?path=' + encodeURIComponent(location));
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error || 'Could not open that skin.');
    if (json.game === 'deadlock') return new DeadlockLibrary(json);
    const lib = new SkinLibrary(json.root, json.files);
    await lib.detectModels();
    return lib;
  }

  constructor(root, files) {
    this.root = root;
    this.byKey = new Map();
    this.byHash = new Map();
    this.wads = new Set();
    this.files = files.map((f) => {
      if (f.h) {
        // an entry of a packed WAD: only its path hash is known
        const file = { path: f.p, lower: '', size: f.s, name: f.h, dir: '', ext: '', key: null, hash: BigInt('0x' + f.h) };
        if (!this.byHash.has(file.hash)) this.byHash.set(file.hash, file);
        if (f.w) this.wads.add(f.w.toLowerCase());
        return file;
      }
      const lower = f.p.toLowerCase();
      const name = baseName(lower);
      const file = { path: f.p, lower, size: f.s, name, dir: dirName(lower), ext: name.slice(name.lastIndexOf('.')), key: gameKey(lower) };
      if (file.key && !this.byKey.has(file.key)) this.byKey.set(file.key, file);
      const wad = /(?:^|\/)([^/]+\.wad(?:\.client)?)\//.exec(lower);
      if (wad) this.wads.add(wad[1]);
      return file;
    });
    this.namedHashes = false;
    this.models = [];
  }

  async read(file) {
    const res = await fetch(`/api/file?root=${encodeURIComponent(this.root)}&p=${encodeURIComponent(file.path)}`);
    if (!res.ok) throw new Error('Could not read ' + (file.key || file.path));
    return res.arrayBuffer();
  }

  /** Resolve a reference from a .bin: a game path string or an xxh64 path hash. */
  resolve(ref) {
    if (ref == null) return null;
    if (typeof ref === 'bigint') {
      if (!this.namedHashes) {
        this.namedHashes = true;
        for (const [key, f] of this.byKey) { const h = xxh64(key); if (!this.byHash.has(h)) this.byHash.set(h, f); }
      }
      return this.byHash.get(ref) || null;
    }
    const lower = norm(ref);
    const hit = this.byKey.get(lower) || this.byHash.get(xxh64(lower));
    if (hit) return hit;
    const name = baseName(lower);
    const same = this.files.filter((f) => f.name === name);
    return same.length === 1 ? same[0] : null;
  }

  async detectModels() {
    const models = [];
    const usedSkn = new Set();
    const bins = [];
    const seenBin = new Set();
    for (const f of this.files) {
      const m = /(?:^|\/)data\/characters\/([^/]+)\/skins\/skin(\d+)\.bin$/.exec(f.lower);
      if (m) { bins.push({ f, champion: m[1], number: Number(m[2]) }); seenBin.add(f); }
    }
    // packed archives have no file names: look the skin definitions up by their well-known paths
    if (this.byHash.size) {
      for (const wad of this.wads) {
        const champion = wad.replace(/\.wad(\.client)?$/, '').replace(/\.[a-z]{2}_[a-z]{2}$/, '');
        for (let n = 0; n <= 150; n++) {
          const f = this.byHash.get(xxh64(`data/characters/${champion}/skins/skin${n}.bin`));
          if (f && !seenBin.has(f)) { bins.push({ f, champion, number: n }); seenBin.add(f); }
        }
      }
    }
    bins.sort((a, b) => a.champion.localeCompare(b.champion) || a.number - b.number);

    const parsed = new Map();
    await Promise.all(bins.map(async ({ f, champion, number }) => {
      try {
        const bin = parseBIN(await this.read(f));
        const info = extractSkinInfo(bin);
        if (!info) return;
        const skn = this.resolve(info.simpleSkin);
        if (!skn) return;
        const model = {
          champion, skinNumber: number, bin: f, skn,
          sknPath: norm(info.simpleSkin),
          skl: this.resolve(info.skeleton),
          texture: this.resolve(info.texture),
          overrides: info.overrides.map((o) => ({ submesh: o.submesh, file: this.resolve(o.texture) })).filter((o) => o.file),
          hidden: info.hidden,
          animationBins: bin.linked.filter((l) => /\/animations\//i.test(l)),
        };
        model.signature = [skn.path, model.skl?.path, model.texture?.path, model.hidden.join(' '),
          ...model.overrides.map((o) => o.submesh + '=' + o.file.path)].join('|');
        parsed.set(f, model);
      } catch (err) {
        console.warn('Could not read', f.path, err);
      }
    }));

    // Mods often ship the same definition for every skin slot: list each distinct one once.
    const bySig = new Map();
    for (const { f } of bins) {
      const model = parsed.get(f);
      if (!model) continue;
      const first = bySig.get(model.signature);
      if (first) { first.duplicates++; continue; }
      model.duplicates = 0;
      bySig.set(model.signature, model);
      models.push(model);
      usedSkn.add(model.skn.path);
    }
    const champName = (c) => c.charAt(0).toUpperCase() + c.slice(1);
    for (const mdl of models) {
      const several = models.filter((x) => x.champion === mdl.champion).length > 1;
      mdl.label = champName(mdl.champion) + (several ? ` · skin ${mdl.skinNumber}` : '');
    }

    // Any other mesh in the folder (pets, props, particles) can be opened too.
    for (const skn of this.files.filter((f) => f.ext === '.skn' && !usedSkn.has(f.path))) {
      const inDir = this.files.filter((f) => f.dir === skn.dir && f.ext);
      const stem = stripExt(skn.name);
      const skls = inDir.filter((f) => f.ext === '.skl');
      const skl = skls.find((f) => stripExt(f.name) === stem) || (skls.length === 1 ? skls[0] : null);
      const texs = inDir.filter((f) => f.ext === '.tex' || f.ext === '.dds');
      const texture = texs.find((f) => f.name.startsWith(stem)) || texs.find((f) => f.name.includes(stem.split('_')[0])) || (texs.length === 1 ? texs[0] : null);
      models.push({ label: `Extra: ${stripExt(baseName(skn.path))}`, skn, skl, texture, overrides: [], hidden: [], loose: true });
    }
    models.forEach((mdl, i) => { mdl.id = String(i); });
    this.models = models;
  }

  /** Animations that belong to a model, sorted by name. */
  async animationsFor(model) {
    const named = this.files.filter((f) => f.ext === '.anm');
    const out = new Map();
    const add = (name, file) => { if (file && ![...out.values()].includes(file)) out.set(out.has(name) ? name + ' (2)' : name, file); };

    const dir = model.skn.dir;
    if (model.skn.ext) for (const f of named) if (f.dir === dir || f.dir.startsWith(dir + '/')) add(stripExt(baseName(f.path)), f);

    // the animation list of the skin itself: needed when files have no names, and it also
    // finds animations a mod keeps outside the model folder
    if (!model.loose && (!out.size || this.byHash.size)) {
      // last, the skin's own bin: some mods (Tung Tung Sahur Nasus) put the animation graph in skin0.bin itself
      const candidates = [...(model.animationBins || []), `data/characters/${model.champion}/animations/skin${model.skinNumber}.bin`, model.bin];
      for (const ref of candidates) {
        const file = typeof ref === 'string' ? this.resolve(ref) : ref;
        if (!file) continue;
        try {
          const bin = parseBIN(await this.read(file));
          // a packed archive only knows files by hash, so the clip name is the best label there is
          const known = knownClipNames();
          const clips = extractAnimationClips(bin)
            .map((c) => ({ file: this.resolve(c.ref), guess: typeof c.ref === 'string' ? stripExt(baseName(norm(c.ref))) : known.get(c.key), key: c.key }))
            .filter((c) => c.file)
            .sort((a, b) => (a.guess ? 0 : 1) - (b.guess ? 0 : 1));
          for (const c of clips) add(c.file.ext ? stripExt(baseName(c.file.path)) : (c.guess || 'clip_' + c.key.toString(16).padStart(8, '0')).toLowerCase(), c.file);
          for (const p of extractAnimationPaths(bin)) add(stripExt(baseName(norm(p))), this.resolve(p));
          if (out.size) break;
        } catch (err) { console.warn('Could not read animation list', ref, err); }
      }
    }
    if (!out.size && !model.loose) {
      const key = model.skn.key || '';
      const wadRoot = model.skn.lower.slice(0, model.skn.lower.length - key.length);
      for (const f of named) if (f.lower.startsWith(wadRoot) && !/particles/.test(f.dir)) add(stripExt(baseName(f.path)), f);
    }
    return [...out].map(([name, file]) => ({ name, file })).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  }
}
