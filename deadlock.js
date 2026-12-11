// Deadlock skins: a mod .vpk (or a .zip holding one) is turned into a .glb the viewer can load, without the game
// running. Source 2's compiled files (models, textures, animation clips) are decoded by Source 2 Viewer's command-line
// tool (ValveResourceFormat, MIT), which reads whatever the mod does not include (skeleton, animations, shaders)
// from the installed game. Each export is cached, so a skin opens instantly the second time.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { openArchive } = require('./archive');

const s2v = require('./s2v');
const CACHE = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'SkinShot Studio', 'deadlock');

/* ---------- VPK (Valve package) directory ---------- */

/** Lists a .vpk: [{ path, read() }]. Only single-file mod VPKs and *_dir.vpk with their numbered parts. */
function readVpk(file) {
  const fd = fs.openSync(file, 'r');
  const head = Buffer.alloc(28);
  fs.readSync(fd, head, 0, 28, 0);
  if (head.readUInt32LE(0) !== 0x55aa1234) { fs.closeSync(fd); throw new Error('not a VPK file'); }
  const version = head.readUInt32LE(4), treeSize = head.readUInt32LE(8), headerSize = version === 2 ? 28 : 12;
  const tree = Buffer.alloc(treeSize);
  fs.readSync(fd, tree, 0, treeSize, headerSize);
  const entries = [];
  let o = 0;
  const str = () => { const e = tree.indexOf(0, o); const s = tree.toString('utf8', o, e); o = e + 1; return s; };
  for (;;) {
    const ext = str(); if (!ext) break;
    for (;;) {
      const dir = str(); if (!dir) break;
      for (;;) {
        const name = str(); if (!name) break;
        const preload = tree.readUInt16LE(o + 4);
        o += 18 + preload;
        entries.push((dir === ' ' ? '' : dir + '/') + name + '.' + ext);
      }
    }
  }
  fs.closeSync(fd);
  return entries;
}

/* ---------- the game ---------- */

let gameDir;
/** The installed game's "game/citadel" folder, or null. */
function findGame() {
  if (gameDir !== undefined) return gameDir;
  const libs = [];
  for (const steam of [process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Steam'), 'C:\\Program Files (x86)\\Steam', 'C:\\Program Files\\Steam']) {
    if (!steam) continue;
    libs.push(steam);
    try {
      const vdf = fs.readFileSync(path.join(steam, 'steamapps', 'libraryfolders.vdf'), 'utf8');
      for (const m of vdf.matchAll(/"path"\s+"([^"]+)"/g)) libs.push(m[1].replace(/\\\\/g, '\\'));
    } catch { /* no Steam here */ }
  }
  for (const d of 'CDEFGH') libs.push(`${d}:\\SteamLibrary`, `${d}:\\Steam`, `${d}:\\Games\\Steam`);
  for (const lib of libs) {
    const dir = path.join(lib, 'steamapps', 'common', 'Deadlock', 'game', 'citadel');
    if (fs.existsSync(path.join(dir, 'gameinfo.gi'))) return (gameDir = dir);
  }
  return (gameDir = null);
}

let heroNames = null;
/** "priest" -> "Venator", from the game's own hero name list. */
function heroName(code) {
  if (!heroNames) {
    heroNames = new Map();
    const dir = findGame();
    try {
      const txt = fs.readFileSync(path.join(dir, 'resource', 'localization', 'citadel_gc_hero_names', 'citadel_gc_hero_names_english.txt'), 'utf8');
      for (const m of txt.matchAll(/"hero_([a-z0-9_]+):n"\s+"([^"]+)"/gi)) if (!/_(search|sort)$/i.test(m[1])) heroNames.set(m[1].toLowerCase(), m[2]);
    } catch { /* no names: the code names are shown */ }
  }
  return heroNames.get(String(code).toLowerCase()) || code.charAt(0).toUpperCase() + code.slice(1);
}

/* ---------- skins ---------- */

/** The .vpk a path stands for: the file itself, or the one inside a .zip. null when it is not a Deadlock skin. */
function vpkInside(file) {
  if (/\.vpk$/i.test(file)) return { name: path.basename(file) };
  if (!/\.zip$/i.test(file)) return null;
  let archive;
  try { archive = openArchive(file); } catch { return null; }
  const entry = archive.files.find((f) => /\.vpk$/i.test(f.p));
  if (!entry) { archive.close?.(); return null; }
  return { name: path.posix.basename(entry.p), archive, entry };
}
// the check only looks: the zip it opened is closed again (it stayed open and locked on Windows)
const isDeadlockSkin = (file) => { const v = vpkInside(file); try { v?.archive?.close?.(); } catch { /* already closed */ } return !!v; };

async function run(args, timeout = 300000) {
  const exe = await s2v.ensure();
  return new Promise((resolve, reject) => {
    execFile(exe, args, { windowsHide: true, timeout, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || stdout || err.message).toString().trim().split('\n').slice(-3).join(' ')));
      else resolve(stdout.toString());
    });
  });
}

/**
 * Prepares a skin: { root, game: 'deadlock', name, models: [{ hero, label, glb }] } with each .glb (and its PNG
 * textures) written into the cache. Heroes are the models a mod replaces at models/heroes_wip/<hero>/<hero>.vmdl_c.
 */
async function prepare(file, onStep = () => {}) {
  const game = findGame();
  if (!game) throw new Error('Deadlock was not found. It has to be installed (through Steam) for its skeletons and animations.');
  const st = await fsp.stat(file);
  const key = crypto.createHash('sha1').update(path.resolve(file).toLowerCase() + '|' + st.size + '|' + st.mtimeMs).digest('hex').slice(0, 16);
  const dir = path.join(CACHE, key);
  await fsp.mkdir(dir, { recursive: true });

  const src = vpkInside(file);
  let vpk = file;
  if (src.archive) {
    vpk = path.join(dir, 'skin.vpk');
    if (!fs.existsSync(vpk)) { onStep('Unpacking the skin'); await fsp.writeFile(vpk, src.archive.read(src.entry.p)); }
    src.archive.close?.();
  }
  // the hero folder is models/heroes, heroes_wip or heroes_staging (Valve moves heroes between them; the Joker Shiv
  // skin uses heroes_staging): any heroes… folder counts. The folder can carry a version after the hero's name
  // (Vindicta is models/heroes_staging/hornet_v3/hornet.vmdl_c)
  const found = new Map(); // hero -> its .vmdl_c
  for (const p of readVpk(vpk)) {
    const m = /^models\/heroes(?:_[a-z]+)?\/([^/]+)\/([^/]+)\.vmdl_c$/i.exec(p);
    if (m && (m[1].toLowerCase() === m[2].toLowerCase() || m[1].toLowerCase().startsWith(m[2].toLowerCase() + '_')) && !found.has(m[2].toLowerCase())) found.set(m[2].toLowerCase(), p);
  }
  if (!found.size) throw new Error('That .vpk does not replace a hero model (models/heroes…/<hero>/<hero>.vmdl_c).');
  const models = [];
  for (const [hero, vmdl] of found) {
    const out = path.join(dir, hero);
    const glb = path.join(out, hero + '.glb');
    if (!fs.existsSync(glb)) {
      onStep('Decoding ' + heroName(hero));
      await run(['-i', vpk, '-f', vmdl, '-o', out, '--gltf_export_format', 'glb', '--gltf_export_materials', '--gltf_textures_adapt', '--gltf_export_animations', '--game', game, '-q']);
      // the exporter keeps the folder structure: move the .glb to a fixed place
      const found = (await walk(out)).find((f) => /\.glb$/i.test(f) && !/_physics\.glb$/i.test(f));
      if (!found) throw new Error('The decoder made no model for ' + hero + '.');
      if (path.dirname(found) !== out) {
        for (const f of await fsp.readdir(path.dirname(found))) await fsp.rename(path.join(path.dirname(found), f), path.join(out, f)).catch(() => {});
      }
      if (path.basename(found).toLowerCase() !== hero + '.glb') await fsp.rename(path.join(out, path.basename(found)), glb).catch(() => {});
    }
    const meshVisible = await defaultMeshes(vpk, vmdl, path.join(out, hero + '.meshes.json'));
    const constraints = await boneConstraints(vpk, vmdl, path.join(out, hero + '.constraints.json'));
    models.push({ hero, label: heroName(hero), glb: path.relative(dir, glb).split(path.sep).join('/'), meshVisible, constraints });
  }
  // root is the skin file itself (what the app remembers and titles); cache is where its decoded files are
  return { root: path.resolve(file), cache: dir, game: 'deadlock', name: src.name, models };
}

/**
 * Which of the hero's meshes the game shows by default, one flag per mesh of the decoded .glb (the exporter writes
 * every mesh: ability props such as Rat King's banner and sewer lid, each ammo count of a weapon). The .vmdl gives
 * each mesh a mesh-group mask and the model a default mask; a mesh shows when they share a bit. The .glb holds the
 * top level of detail only, in the same order. Cached beside the .glb; null when the model can't be read.
 */
async function defaultMeshes(vpk, vmdl, cacheFile) {
  try { return JSON.parse(await fsp.readFile(cacheFile, 'utf8')); } catch { /* not read yet */ }
  let flags = null;
  try {
    const text = await run(['-i', vpk, '-f', vmdl, '-b', 'DATA'], 120000);
    const list = (key) => { const m = new RegExp(`\\b${key}\\s*=\\s*\\[([^\\]]*)\\]`).exec(text); return m ? (m[1].match(/\d+/g) || []).map(BigInt) : null; };
    const masks = list('m_refMeshGroupMasks'), lods = list('m_refLODGroupMasks') || [];
    const def = /\bm_nDefaultMeshGroupMask\s*=\s*(\d+)/.exec(text);
    if (masks && masks.length && def) {
      const on = BigInt(def[1]);
      flags = masks.filter((_, i) => lods.length !== masks.length || (lods[i] & 1n)).map((m) => (m & on) !== 0n);
      if (flags.every(Boolean)) flags = null; // nothing to hide
    }
  } catch { /* an older decoder or an odd model: everything shows, as before */ }
  await fsp.writeFile(cacheFile, JSON.stringify(flags)).catch(() => {});
  return flags;
}

/**
 * The bones the game drives from other bones while it plays, which the exporter leaves out of the .glb: a custom
 * model can hang its whole body on a second skeleton ("pelvis_fit", "spine_0_fit"...) that copies the animated one
 * (Elf Harrow); without this it stands in one pose whatever the animation. Orient constraints (turn like the
 * target) and point constraints (sit where the targets put it); bones are the game's name hashes.
 * [{ type, bone, targets: [{ bone, weight, q, v }] }], cached beside the .glb; null when the model can't be read.
 */
async function boneConstraints(vpk, vmdl, cacheFile) {
  try { return JSON.parse(await fsp.readFile(cacheFile, 'utf8')); } catch { /* not read yet */ }
  let text;
  try { text = await run(['-i', vpk, '-f', vmdl, '-b', 'DATA'], 120000); } catch { return null; } // not cached: tried again next time
  const out = [], start = text.indexOf('BoneConstraintList');
  const nums = (s, key) => { const m = new RegExp(key + '\\s*=\\s*\\[([^\\]]*)\\]').exec(s); return m ? m[1].split(',').map(Number) : null; };
  // one piece per bone entry: its hash and weight, and for targets the offsets written before them
  const entries = (s) => s.split('{').slice(1).map((e) => ({
    bone: Number(/m_nBoneHash\s*=\s*(-?\d+)/.exec(e)?.[1] ?? NaN) >>> 0, name: /m_sName\s*=\s*"([^"]+)"/.exec(e)?.[1] || '',
    weight: Number(/m_flWeight\s*=\s*(-?[\d.]+)/.exec(e)?.[1] ?? 1), attachment: /m_bIsAttachment\s*=\s*true/.test(e),
    q: nums(e, 'm_qOffset') || [0, 0, 0, 1], v: nums(e, 'm_vOffset') || [0, 0, 0],
  }));
  for (const block of start < 0 ? [] : text.slice(start).split(/_class\s*=\s*/).slice(1)) {
    const type = /^"C(Orient|Point)Constraint"/.exec(block)?.[1].toLowerCase();
    const at = block.indexOf('m_targets');
    if (!type || at < 0) continue;
    // a target's entry ends with its list: what follows belongs to the next constraint
    const targets = entries(block.slice(at).split(']\n\t\t}')[0]).filter((t) => t.bone || t.name);
    if (!targets.length || targets.some((t) => t.attachment)) continue;
    for (const s of entries(block.slice(0, at))) {
      if ((s.bone || s.name) && s.weight > 0.99) out.push({ type, bone: s.bone, name: s.name, targets: targets.map(({ attachment, ...t }) => t) });
    }
  }
  await fsp.writeFile(cacheFile, JSON.stringify(out)).catch(() => {});
  return out;
}

async function walk(dir) {
  const out = [];
  for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...await walk(full)); else out.push(full);
  }
  return out;
}

/* ---------- maps (video backgrounds) ---------- */

/**
 * Deadlock maps that work as backgrounds: small enough to decode into one .glb and hold in memory. (Midtown, the
 * main map, is over 2 GB of geometry: too big for the decoder's .glb and for the viewer.)
 */
const MAPS = {
  hero_testing: { label: 'Sandbox' }, // the Hideout decodes too, but what can be reached of it is plain stand-in buildings
  // the tutorial map: the user's own opening shots (Demon Mina, L Pucket) were filmed on its Storage street, by the teleporters
  new_player_basics: { label: 'Tutorial' },
};

/** Runs a few jobs at a time. */
async function pool(items, n, job) {
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) await job(items[i++]); }));
}

/**
 * Prepares a map once (cached until the game updates it) into CACHE/maps/<name>/, its textures shrunk to at most
 * 1024 px: a background is softened anyway, and full-size map textures would need gigabytes of graphics memory.
 * Returns { name, label, glb } with glb relative to the cache.
 */
// one preparation per map at a time: a second request (the page reloaded during a long first decode) waits for the
// first instead of deleting the folder under the running decoder
const preparingMaps = new Map();
function prepareMap(name, onStep = () => {}) {
  if (preparingMaps.has(name)) return preparingMaps.get(name);
  const p = prepareMapNow(name, onStep).finally(() => preparingMaps.delete(name));
  preparingMaps.set(name, p);
  return p;
}
async function prepareMapNow(name, onStep = () => {}) {
  const map = MAPS[name];
  if (!map) throw new Error('Unknown Deadlock map: ' + name);
  const game = findGame();
  if (!game) throw new Error('Deadlock was not found.');
  const vpk = path.join(game, 'maps', name + '.vpk');
  const st = await fsp.stat(vpk);
  // without ffmpeg the textures are not shrunk and the probes not built: such a cache is redone once ffmpeg is there
  const tag = st.size + '-' + Math.round(st.mtimeMs) + (require('./encoder').findFfmpeg() ? '' : '-noffmpeg');
  const dir = path.join(CACHE, 'maps', name);
  const done = path.join(dir, 'ready.txt');
  const glb = path.join(dir, name + '.glb');
  // each part is prepared once and marked with the game file's tag (plus its own version), so adding a part
  // later does not decode the whole map again
  const fresh = (part, version) => { try { return fs.readFileSync(path.join(dir, part + '.txt'), 'utf8') === tag + '|' + version; } catch { return false; } };
  const mark = (part, version) => fsp.writeFile(path.join(dir, part + '.txt'), tag + '|' + version);
  if (!(fs.existsSync(done) && fs.readFileSync(done, 'utf8') === tag && fs.existsSync(glb))) {
    await fsp.rm(dir, { recursive: true, force: true });
    await fsp.mkdir(dir, { recursive: true });
    onStep('Decoding the ' + map.label + ' map');
    await run(['-i', vpk, '-f', 'maps/' + name + '.vmap_c', '-o', dir, '--gltf_export_format', 'glb', '--gltf_export_materials', '--gltf_textures_adapt', '--game', game, '--threads', '8', '-q'], 900000).catch((err) => {
      // a texture or two the decoder cannot read does not stop the map
      if (!fs.existsSync(glb) && !walkSync(dir).some((f) => /\.glb$/i.test(f))) throw err;
    });
    // the decoder keeps the folder structure (maps/<name>.glb): flatten it
    for (const f of walkSync(dir)) {
      if (path.dirname(f) !== dir) await fsp.rename(f, path.join(dir, path.basename(f))).catch(() => {});
    }
    await shrinkTextures(dir, map.label, onStep);
    await fsp.writeFile(done, tag);
  }
  const lmDir = path.join(dir, 'lightmaps');
  if (!fresh('light', 3)) {
    // the map's baked light, at full size (it is sampled per surface, so it cannot be shrunk like the textures):
    // the lightmaps, and the light probe grid that lights everything without a lightmap (props, decals, heroes),
    // with the grid's baked shadows of the live lights
    onStep('Decoding the ' + map.label + ' light');
    await fsp.rm(lmDir, { recursive: true, force: true });
    const files = [...LIGHTMAPS, 'env_light_probe_volume_atlas', 'env_light_probe_volume_atlas_dlshd'].map((f) => `maps/${name}/lightmaps/${f}.vtex_c`);
    await run(['-i', vpk, '-f', files.join(','), '-o', lmDir, '-d', '-q'], 600000).catch(() => {});
    for (const f of fs.existsSync(lmDir) ? walkSync(lmDir) : []) {
      if (path.dirname(f) !== lmDir) await fsp.rename(f, path.join(lmDir, path.basename(f))).catch(() => {});
    }
    for (const e of await fsp.readdir(lmDir, { withFileTypes: true })) {
      if (e.isDirectory()) await fsp.rm(path.join(lmDir, e.name), { recursive: true, force: true }); // emptied by the flattening
    }
    await packProbeAtlas(lmDir).catch((err) => console.warn('probe atlas not packed:', err.message));
    await packProbeShadows(lmDir).catch((err) => console.warn('probe shadows not packed:', err.message));
    await mark('light', 3);
  }
  const entitiesFile = path.join(dir, 'entities.json');
  if (!fresh('entities', 4)) {
    onStep('Reading the ' + map.label + ' entities');
    await writeEntities(vpk, name, dir, entitiesFile).catch((err) => console.warn('entities not read:', err.message));
    await mark('entities', 4);
  }
  let entities = null;
  try { entities = JSON.parse(fs.readFileSync(entitiesFile, 'utf8')); } catch { /* none */ }
  // the reflections (the map's cubemaps, one per light probe volume) and the sky (env_sky's material)
  const envDir = path.join(dir, 'env');
  if (!fresh('env', 1)) {
    onStep('Decoding the ' + map.label + ' reflections and sky');
    await prepareEnv(vpk, game, name, envDir, entities?.sky).catch((err) => console.warn('reflections and sky not prepared:', err.message));
    await mark('env', 1);
  }
  // every texture the map's materials use, as PNG at its game path: the decoder's glTF keeps only the first layer of
  // Valve's layered shaders (environment_blend, the parallax windows...), which are drawn in full from these
  const texDir = path.join(dir, 'mat');
  if (!fresh('textures', 1)) {
    onStep('Decoding the ' + map.label + ' material layers');
    await prepareMaterialTextures(vpk, game, glb, texDir, onStep).catch((err) => console.warn('material textures not prepared:', err.message));
    await mark('textures', 1);
  }
  const rel = (f) => path.relative(CACHE, f).split(path.sep).join('/');
  let env = null;
  try { env = JSON.parse(fs.readFileSync(path.join(envDir, 'env.json'), 'utf8')); } catch { /* none */ }
  if (env) {
    env.cubemaps = (env.cubemaps || []).map((c) => ({ ...c, file: rel(path.join(envDir, c.file)) }));
    if (env.sky) env.sky = { ...env.sky, file: rel(path.join(envDir, env.sky.file)) };
  }
  // { dc: irradiance (.exr), lum: its direction (.png), shadows: the baked shadows of the stationary lights (.png),
  //   probes: the probe grid as one block of half floats (.bin) and its size (probes.json) }
  const lightmaps = {};
  for (const [key, file] of [['dc', 'directional_irradiance_sh2_dc.exr'], ['lum', 'directional_irradiance_sh2_lum.png'], ['shadows', 'direct_light_shadows.png'], ['probes', 'probes.bin'], ['probeShadows', 'probe_shadows.bin']]) {
    const full = path.join(lmDir, file);
    if (fs.existsSync(full)) lightmaps[key] = rel(full);
  }
  let probeSize = null;
  try { probeSize = JSON.parse(fs.readFileSync(path.join(lmDir, 'probes.json'), 'utf8')); } catch { /* no probe grid */ }
  const effects = (entities?.things || []).filter((t) => t.cls === 'info_particle_system' && t.effect).map((t) => t.effect);
  const assets = await prepareAssets(game, onStep, effects).catch((err) => { console.warn('game assets not prepared:', err.message); return null; });
  return { name, label: map.label, glb: rel(glb), lightmaps: lightmaps.dc && lightmaps.lum ? { ...lightmaps, probeSize } : null, entities, assets, env, materialTextures: rel(texDir) + '/' };
}

/** The JSON part of a .glb. */
function glbJson(file) {
  const fd = fs.openSync(file, 'r');
  const head = Buffer.alloc(20);
  fs.readSync(fd, head, 0, 20, 0);
  const len = head.readUInt32LE(12);
  const buf = Buffer.alloc(len);
  fs.readSync(fd, buf, 0, len, 20);
  fs.closeSync(fd);
  return JSON.parse(buf.toString('utf8'));
}

/**
 * Decodes every texture the map's materials name (their vmat TextureParams, kept by the decoder in each material's
 * extras) into outDir at its game path, shrunk to at most 1024 px. They come from the game's main package or the
 * map's own; normal maps come out as ordinary normal maps with the roughness in alpha.
 */
async function prepareMaterialTextures(vpk, game, glb, outDir, onStep) {
  await fsp.rm(outDir, { recursive: true, force: true });
  await fsp.mkdir(outDir, { recursive: true });
  const j = glbJson(glb);
  const refs = new Set();
  for (const m of j.materials || []) for (const t of Object.values(m.extras?.vmat?.TextureParams || {})) if (/\.vtex$/i.test(t)) refs.add(t);
  const list = [...refs];
  const pak = path.join(game, 'pak01_dir.vpk');
  for (let i = 0; i < list.length; i += 100) {
    const part = list.slice(i, i + 100).map((t) => t + '_c').join(',');
    onStep(`Decoding the material layers (${Math.min(i + 100, list.length)} of ${list.length})`);
    await run(['-i', pak, '-f', part, '-o', outDir, '-d', '-q'], 600000).catch(() => {});
    await run(['-i', vpk, '-f', part, '-o', outDir, '-d', '-q'], 600000).catch(() => {});
  }
  const ffmpeg = require('./encoder').findFfmpeg();
  if (!ffmpeg) return;
  const pngs = walkSync(outDir).filter((f) => /\.png$/i.test(f));
  await pool(pngs, 6, (src) => new Promise((resolve) => {
    const tmp = src + '.tmp.png';
    execFile(ffmpeg, ['-v', 'error', '-y', '-i', src, '-vf', "scale='min(1024,iw)':-1:flags=lanczos", tmp], { windowsHide: true, timeout: 60000 }, (err) => {
      if (!err && fs.existsSync(tmp)) fs.renameSync(tmp, src); else fs.rmSync(tmp, { force: true });
      resolve();
    });
  }));
}

/** An .exr (or any image ffmpeg reads) as RGBA half floats, row 0 at the top, optionally scaled. */
async function exrToHalf(file, width, height) {
  const ffmpeg = require('./encoder').findFfmpeg();
  if (!ffmpeg) throw new Error('ffmpeg is needed');
  const args = ['-v', 'error', '-i', file];
  if (width) args.push('-vf', `scale=${width}:${height}:flags=area`);
  args.push('-f', 'rawvideo', '-pix_fmt', 'gbrapf32le', '-');
  const raw = await new Promise((resolve, reject) => execFile(ffmpeg, args, { encoding: 'buffer', maxBuffer: 1 << 30, windowsHide: true }, (err, out) => (err ? reject(err) : resolve(out))));
  const size = width ? { width, height } : await exrSize(file);
  const plane = size.width * size.height;
  if (raw.length !== plane * 16) throw new Error('unexpected image size');
  const half = halfConverter(), out = Buffer.alloc(plane * 8);
  for (let i = 0; i < plane; i++) {
    const g = raw.readFloatLE(i * 4), b = raw.readFloatLE((plane + i) * 4), r = raw.readFloatLE((2 * plane + i) * 4);
    out.writeUInt16LE(half(r), i * 8); out.writeUInt16LE(half(g), i * 8 + 2); out.writeUInt16LE(half(b), i * 8 + 4); out.writeUInt16LE(half(1), i * 8 + 6);
  }
  return { data: out, ...size };
}

/**
 * The map's reflections and sky. The decoder writes the cubemap array (one cubemap per env_combined_light_probe_volume)
 * as one panorama per cubemap, and the sky material's texture as a panorama too; both are packed as RGBA half floats.
 * env.json: { cubemaps: [{ index, file, width, height }], sky: { file, width, height, brightness } }
 */
async function prepareEnv(vpk, game, name, envDir, sky) {
  await fsp.rm(envDir, { recursive: true, force: true });
  await fsp.mkdir(envDir, { recursive: true });
  const tmp = path.join(envDir, '_src');
  const out = { cubemaps: [], sky: null };
  await run(['-i', vpk, '-f', `maps/${name}/cubemaps/env_cubemap_array.vtex_c`, '-o', tmp, '-d', '-q'], 300000).catch(() => {});
  const faces = (fs.existsSync(tmp) ? walkSync(tmp) : []).filter((f) => /env_cubemap_array(_f\d+)?\.exr$/i.test(f)).sort();
  for (const f of faces) {
    const index = +(/_f(\d+)\.exr$/i.exec(f)?.[1] ?? 0);
    const { data, width, height } = await exrToHalf(f);
    const file = `cube_${String(index).padStart(2, '0')}.bin`;
    await fsp.writeFile(path.join(envDir, file), data);
    out.cubemaps.push({ index, file, width, height });
  }
  if (sky?.material) {
    const pak = path.join(game, 'pak01_dir.vpk');
    await run(['-i', pak, '-f', sky.material + '_c', '-o', tmp, '-d', '-q'], 300000).catch(() => {});
    const vmat = walkSync(tmp).find((f) => f.toLowerCase().endsWith(path.basename(sky.material).toLowerCase()));
    let tex = null;
    if (vmat) {
      const m = /"SkyTexture"\s+"([^"]+)"/.exec(await fsp.readFile(vmat, 'utf8'));
      if (m) tex = path.join(tmp, m[1]);
    }
    if (tex && fs.existsSync(tex)) {
      const { data, width, height } = await exrToHalf(tex, 2048, 1024);
      await fsp.writeFile(path.join(envDir, 'sky.bin'), data);
      out.sky = { file: 'sky.bin', width, height, brightness: sky.brightness ?? 1, tint: sky.tint || [255, 255, 255] };
    }
  }
  await fsp.rm(tmp, { recursive: true, force: true });
  await fsp.writeFile(path.join(envDir, 'env.json'), JSON.stringify(out));
}
const LIGHTMAPS = ['directional_irradiance_sh2_dc', 'directional_irradiance_sh2_lum', 'direct_light_shadows'];

/**
 * Game pieces that a map spawns while the game runs, not stored in the map: the powerup spawner (its base model,
 * the crystal, and the textures of its light beam, glow, sparkles and icons; see particles/environment/
 * powerup_spawner_ambient*.vpcf and scripts/misc.vdata). Exported once from the game's main package.
 */
const ASSET_MODELS = ['models/props_gameplay/powerup/powerup_01', 'models/npc/sewer_beast/sewer'];
/** The particle systems the app plays: the pickups, and the map effects of info_particle_system entities. */
const EFFECT_ROOTS = ['particles/environment/powerup_spawner_ambient.vpcf'];
async function prepareAssets(game, onStep = () => {}, effects = []) {
  const pak = path.join(game, 'pak01_dir.vpk');
  const st = await fsp.stat(pak);
  const dir = path.join(CACHE, 'assets');
  const roots = [...new Set([...EFFECT_ROOTS, ...effects.filter((e) => /^particles\/[a-z0-9_./-]+\.vpcf$/i.test(e))])].sort();
  const tag = st.size + '-' + Math.round(st.mtimeMs) + '|3|' + crypto.createHash('sha1').update(roots.join(',')).digest('hex').slice(0, 8);
  const marker = path.join(dir, 'ready.txt');
  if (!(fs.existsSync(marker) && fs.readFileSync(marker, 'utf8') === tag)) {
    onStep('Preparing the game\'s effects');
    await fsp.rm(dir, { recursive: true, force: true });
    await fsp.mkdir(dir, { recursive: true });
    await run(['-i', pak, '-f', ASSET_MODELS.map((m) => m + '.vmdl_c').join(','), '-o', dir, '--gltf_export_format', 'glb', '--gltf_export_materials', '--gltf_textures_adapt', '--game', game, '-q'], 300000).catch(() => {});
    await prepareEffects(pak, game, dir, roots);
    await fsp.writeFile(marker, tag);
  }
  const rel = (p) => path.relative(CACHE, path.join(dir, p)).split(path.sep).join('/');
  return {
    base: rel('models/npc/sewer_beast/sewer.glb'),
    // decompiled effects, textures and models sit at their game paths under this folder (effects as <path>.json)
    effects: rel('') + '/',
  };
}

/**
 * Decompiles particle systems with everything they use: child systems (followed until none is left), the textures of
 * their renderers (as PNG; a sheet as one PNG per sequence) and the models they draw (as .glb). Each .vpcf is kept as
 * JSON next to its path, read with the KV3 reader.
 */
async function prepareEffects(pak, game, dir, roots) {
  const { parseKv3 } = require('./kv3');
  const done = new Set(), textures = new Set(), models = new Set();
  let queue = roots.slice();
  while (queue.length) {
    const batch = [...new Set(queue)].filter((r) => !done.has(r));
    queue = [];
    if (!batch.length) break;
    batch.forEach((r) => done.add(r));
    await run(['-i', pak, '-f', batch.map((r) => r + '_c').join(','), '-o', dir, '-d', '-q'], 300000).catch(() => {});
    for (const r of batch) {
      const src = path.join(dir, r);
      if (!fs.existsSync(src)) continue;
      let def;
      try { def = parseKv3(await fsp.readFile(src, 'utf8')); } catch (err) { console.warn('effect not read:', r, err.message); continue; }
      const walk = (o) => {
        if (typeof o === 'string') {
          if (/\.vpcf$/i.test(o)) queue.push(o);
          else if (/\.vtex$/i.test(o)) textures.add(o);
          else if (/\.vmdl$/i.test(o)) models.add(o);
        } else if (Array.isArray(o)) o.forEach(walk);
        else if (o && typeof o === 'object') Object.values(o).forEach(walk);
      };
      walk(def);
      await fsp.writeFile(src + '.json', JSON.stringify(def));
      await fsp.rm(src, { force: true });
    }
  }
  if (textures.size) await run(['-i', pak, '-f', [...textures].map((t) => t + '_c').join(','), '-o', dir, '-d', '-q'], 300000).catch(() => {});
  if (models.size) await run(['-i', pak, '-f', [...models].map((m) => m + '_c').join(','), '-o', dir, '--gltf_export_format', 'glb', '--gltf_export_materials', '--gltf_textures_adapt', '--game', game, '-q'], 300000).catch(() => {});
}

/**
 * The light probe grid comes out of the decoder as one .exr per depth slice. They are packed into one block of
 * RGBA half floats (x fastest, then y, then slice), the layout of a 3D texture, so the app loads one file.
 */
async function packProbeAtlas(lmDir) {
  const slices = (await fsp.readdir(lmDir)).filter((f) => /^env_light_probe_volume_atlas_z\d+\.exr$/i.test(f)).sort();
  if (!slices.length) return;
  const ffmpeg = require('./encoder').findFfmpeg();
  if (!ffmpeg) throw new Error('ffmpeg is needed');
  const probe = await new Promise((resolve, reject) => execFile(ffmpeg, ['-v', 'error', '-i', path.join(lmDir, slices[0]), '-f', 'rawvideo', '-pix_fmt', 'gbrapf32le', '-'], { encoding: 'buffer', maxBuffer: 64 << 20, windowsHide: true }, (err, out) => (err ? reject(err) : resolve(out))));
  // the slice size, from the header of the first .exr (ffmpeg gives planar float32: g, b, r, a planes)
  const { width, height } = await exrSize(path.join(lmDir, slices[0]));
  if (probe.length !== width * height * 16) throw new Error('unexpected slice size');
  const out = Buffer.alloc(width * height * slices.length * 8);
  const half = halfConverter();
  for (let s = 0; s < slices.length; s++) {
    const raw = s === 0 ? probe : await new Promise((resolve, reject) => execFile(ffmpeg, ['-v', 'error', '-i', path.join(lmDir, slices[s]), '-f', 'rawvideo', '-pix_fmt', 'gbrapf32le', '-'], { encoding: 'buffer', maxBuffer: 64 << 20, windowsHide: true }, (err, o) => (err ? reject(err) : resolve(o))));
    const plane = width * height;
    for (let i = 0; i < plane; i++) {
      const g = raw.readFloatLE(i * 4), b = raw.readFloatLE((plane + i) * 4), r = raw.readFloatLE((2 * plane + i) * 4), a = raw.readFloatLE((3 * plane + i) * 4);
      const o = (s * plane + i) * 8;
      out.writeUInt16LE(half(r), o); out.writeUInt16LE(half(g), o + 2); out.writeUInt16LE(half(b), o + 4); out.writeUInt16LE(half(a), o + 6);
    }
  }
  await fsp.writeFile(path.join(lmDir, 'probes.bin'), out);
  await fsp.writeFile(path.join(lmDir, 'probes.json'), JSON.stringify({ width, height, depth: slices.length }));
  for (const f of slices) await fsp.rm(path.join(lmDir, f), { force: true });
}
/** The grid's baked shadows (one .png per slice, 8 bit RGBA: one channel per live light) packed like the grid. */
async function packProbeShadows(lmDir) {
  const slices = (await fsp.readdir(lmDir)).filter((f) => /^env_light_probe_volume_atlas_dlshd_z\d+\.png$/i.test(f)).sort();
  if (!slices.length) return;
  const ffmpeg = require('./encoder').findFfmpeg();
  if (!ffmpeg) throw new Error('ffmpeg is needed');
  const read = (f) => new Promise((resolve, reject) => execFile(ffmpeg, ['-v', 'error', '-i', path.join(lmDir, f), '-f', 'rawvideo', '-pix_fmt', 'rgba', '-'], { encoding: 'buffer', maxBuffer: 64 << 20, windowsHide: true }, (err, o) => (err ? reject(err) : resolve(o))));
  const parts = [];
  for (const f of slices) parts.push(await read(f));
  const size = parts[0].length;
  if (parts.some((p) => p.length !== size)) throw new Error('slices differ in size');
  // the width and height are the grid's, so the slice size gives them with the grid's aspect
  const grid = JSON.parse(await fsp.readFile(path.join(lmDir, 'probes.json'), 'utf8'));
  if (grid.width * grid.height * 4 !== size) throw new Error('shadow slices do not match the grid');
  await fsp.writeFile(path.join(lmDir, 'probe_shadows.bin'), Buffer.concat(parts));
  await fsp.writeFile(path.join(lmDir, 'probe_shadows.json'), JSON.stringify({ width: grid.width, height: grid.height, depth: slices.length }));
  for (const f of slices) await fsp.rm(path.join(lmDir, f), { force: true });
}
/** Width and height of an .exr, from its header's dataWindow. */
async function exrSize(file) {
  const b = (await fsp.readFile(file)).subarray(0, 4096);
  const i = b.indexOf('dataWindow');
  if (i < 0) throw new Error('no dataWindow');
  const at = i + 'dataWindow'.length + 1 + 'box2i'.length + 1 + 4;
  const [x0, y0, x1, y1] = [0, 4, 8, 12].map((k) => b.readInt32LE(at + k));
  return { width: x1 - x0 + 1, height: y1 - y0 + 1 };
}
/** float32 to IEEE half, as bits. */
function halfConverter() {
  const f = new Float32Array(1), u = new Uint32Array(f.buffer);
  return (v) => {
    f[0] = v;
    const x = u[0], sign = (x >> 16) & 0x8000, e = ((x >> 23) & 0xff) - 127 + 15, m = x & 0x7fffff;
    if (e <= 0) return sign; // tiny values become zero
    if (e >= 31) return sign | 0x7bff; // clamp to the largest half
    return sign | (e << 10) | (m >> 13);
  };
}

/**
 * The entities the app uses, read from the map's entity lump: the light probe volumes (where the probe grid is),
 * and what stands near a spot but is not part of the map's geometry (props, pickups, particle systems).
 * Game units and angles as the game stores them.
 */
async function writeEntities(vpk, name, dir, file) {
  const tmp = path.join(dir, '_ents');
  await fsp.rm(tmp, { recursive: true, force: true });
  await run(['-i', vpk, '-f', `maps/${name}/entities/default_ents.vents_c`, '-o', tmp, '-d', '-q'], 300000).catch(() => {});
  const src = walkSync(tmp).find((f) => /\.vents$/i.test(f));
  if (!src) throw new Error('no entity lump');
  const text = await fsp.readFile(src, 'utf8');
  await fsp.rm(tmp, { recursive: true, force: true });
  const ents = [];
  let cur = null;
  for (const line of text.split(/\r?\n/)) {
    if (/^====\d+====$/.test(line)) { cur = {}; ents.push(cur); continue; }
    const m = cur && line.match(/^(\S+)\s+(.*)$/);
    if (m) cur[m[1].toLowerCase()] = m[2].trim().replace(/^"|"$/g, '').replace(/^resource_name:"?/, '').replace(/"$/, '');
  }
  const vec = (v) => (v || '').replace(/[[\],]/g, ' ').trim().split(/\s+/).filter(Boolean).map(Number);
  const out = { probeVolumes: [], lights: [], things: [], sky: null };
  const cubed = [];
  for (const e of ents) {
    const cls = e.classname;
    if (cls === 'env_sky' && !out.sky && !/^(true|1)$/i.test(e.startdisabled || '')) {
      out.sky = { material: e.skyname || '', brightness: +(e.brightnessscale || 1), tint: vec(e.tint_color) };
    }
    if (cls === 'env_combined_light_probe_volume' && e.cubemaptexture) {
      cubed.push({ origin: vec(e.origin), angles: vec(e.angles), mins: vec(e.box_mins), maxs: vec(e.box_maxs), handshake: +(e.handshake || 0), level: +(e.indoor_outdoor_level || 0) });
    }
    if (cls === 'env_combined_light_probe_volume' || cls === 'env_light_probe_volume') {
      if (!e.light_probe_size_x) continue;
      out.probeVolumes.push({
        origin: vec(e.origin), angles: vec(e.angles), mins: vec(e.box_mins), maxs: vec(e.box_maxs),
        size: [+e.light_probe_size_x, +e.light_probe_size_y, +e.light_probe_size_z],
        atlas: [+e.light_probe_atlas_x, +e.light_probe_atlas_y, +e.light_probe_atlas_z],
        level: +(e.indoor_outdoor_level || 0),
        // a combined volume fades out over these distances inside its box (one with a cubemap: SceneLightingVolume)
        fade: cls === 'env_combined_light_probe_volume' ? vec(e.edge_fade_dists) : [0, 0, 0],
      });
    } else if (/^light_/.test(cls || '') && /^[23]$/.test(e.directlight || '')) {
      // the lights the game draws live (2) or live with a baked shadow (3): the rest are in the lightmaps
      out.lights.push({
        cls, origin: vec(e.origin), angles: vec(e.angles), color: vec(e.color), brightness: +(e.brightness || 0),
        range: +(e.range || 0), size: vec(e.size_params), shadowIndex: e.bakedshadowindex != null ? +e.bakedshadowindex : -1,
        directlight: +e.directlight, castShadows: +(e.castshadows || 0),
      });
    } else if (/^(prop_dynamic|citadel_shop_prop_dynamic|citadel_item_powerup_spawner|citadel_item_pickup_|citadel_pickup_spawner|info_particle_system|citadel_breakable_prop|point_prefab)/.test(cls || '')) {
      out.things.push({ cls, origin: vec(e.origin), angles: vec(e.angles), scales: vec(e.scales), model: e.model || '', effect: e.effect_name || '', name: e.targetname || '', skin: e.skin || '' });
    }
  }
  // the cubemap array holds one cubemap per volume, in the order of the volumes' handshakes
  out.reflections = cubed.sort((a, b) => a.handshake - b.handshake).map((c, index) => ({ ...c, index }));
  await fsp.writeFile(file, JSON.stringify(out));
}

/** Shrinks every .png of a prepared map to at most 1024 px wide. */
async function shrinkTextures(dir, label, onStep) {
  const ffmpeg = require('./encoder').findFfmpeg();
  if (!ffmpeg) return;
  onStep('Preparing the ' + label + ' textures');
  const pngs = (await fsp.readdir(dir)).filter((f) => /\.png$/i.test(f));
  await pool(pngs, 6, (f) => new Promise((resolve) => {
    const src = path.join(dir, f), tmp = src + '.tmp.png';
    execFile(ffmpeg, ['-v', 'error', '-y', '-i', src, '-vf', "scale='min(1024,iw)':-1:flags=lanczos", tmp], { windowsHide: true, timeout: 60000 }, (err) => {
      if (!err && fs.existsSync(tmp)) fs.renameSync(tmp, src); else fs.rmSync(tmp, { force: true });
      resolve();
    });
  }));
}
function walkSync(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walkSync(full)); else out.push(full);
  }
  return out;
}
/** A file anywhere in the cache by its path relative to it (maps load their textures by relative URL). */
function cachePath(rel) {
  const base = path.resolve(CACHE), full = path.normalize(path.join(base, rel));
  return full.startsWith(base + path.sep) && /\.(glb|png|jpg|exr|bin|json)$/i.test(full) ? full : null;
}

/** A file of a prepared skin (its .glb or a texture); null when the path leaves the cache. */
function cacheFile(root, rel) {
  const base = path.resolve(root);
  if (!base.startsWith(path.resolve(CACHE) + path.sep)) return null;
  const full = path.normalize(path.join(base, rel));
  return full.startsWith(base + path.sep) && /\.(glb|png|jpg|exr)$/i.test(full) ? full : null;
}

module.exports = { isDeadlockSkin, prepare, cacheFile, cachePath, prepareMap, MAPS, findGame, heroName, readVpk, decoder: s2v };
