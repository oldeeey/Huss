// Local-only backend: serves the UI and hands skin files from disk to the viewer.
const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { openArchive, isArchive } = require('./archive');
const game = require('./game');
const encoder = require('./encoder');
const deadlock = require('./deadlock');
const thumbtemplate = require('./thumbtemplate');

/** Where League is installed, once found. */
let gameRoot = null;

const PUBLIC_DIR = path.join(__dirname, 'public');
const THREE_DIR = path.join(__dirname, 'node_modules', 'three');
const EXPORT_DIR = process.env.SKINSHOT_EXPORT_DIR || path.join(__dirname, 'exports');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
};
// Only these asset types are ever read from a skin folder.
const ASSET_EXT = new Set(['.skn', '.skl', '.anm', '.tex', '.dds', '.bin', '.png', '.jpg', '.jpeg', '.webp', '.json']);
const MAX_FILES = 60000;

/** Folders the user has opened in this run; file reads are confined to them. */
const openRoots = new Set();
const folderFiles = new Map(); // unpacked skin folder -> its file list from the last scan
let championIcons = null;        // champion id -> base64 square icon, read once from the game
/** Skin packages (.modpkg, .fantome, .wad.client) opened in this run, read in place. */
const archives = new Map();

async function scanFolder(root) {
  const files = [];
  const walk = async (dir, rel) => {
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (files.length >= MAX_FILES) return;
      const full = path.join(dir, e.name);
      const r = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) await walk(full, r);
      else if (e.isFile() && ASSET_EXT.has(path.extname(e.name).toLowerCase())) {
        let size = 0;
        try { size = (await fsp.stat(full)).size; } catch { /* unreadable: keep it listed with size 0 */ }
        files.push({ p: r, s: size });
      }
    }
  };
  await walk(root, '');
  return files;
}

function send(res, status, body, type = 'application/json') {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(data);
}

function serveStatic(res, baseDir, relPath) {
  const full = path.normalize(path.join(baseDir, relPath));
  if (!full.startsWith(baseDir + path.sep) && full !== baseDir) return send(res, 403, { error: 'forbidden' });
  fs.stat(full, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, { error: 'not found' });
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(full).toLowerCase()] || 'application/octet-stream',
      'Content-Length': st.size, 'Cache-Control': 'no-cache',
    });
    fs.createReadStream(full).pipe(res);
  });
}

async function handle(req, res, port) {
  // Only answer requests addressed to this machine (blocks DNS-rebinding from web pages).
  const host = (req.headers.host || '').toLowerCase();
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return send(res, 403, { error: 'forbidden' });
  const origin = req.headers.origin;
  if (origin && origin !== `http://127.0.0.1:${port}` && origin !== `http://localhost:${port}`) return send(res, 403, { error: 'forbidden' });

  const url = new URL(req.url, `http://${host}`);
  const p = decodeURIComponent(url.pathname);

  if (p === '/api/scan') {
    const raw = (url.searchParams.get('path') || '').trim().replace(/^"|"$/g, '');
    if (!raw) return send(res, 400, { error: 'No folder given.' });
    const root = path.resolve(raw);
    let st;
    try { st = await fsp.stat(root); } catch { return send(res, 404, { error: 'That folder does not exist: ' + root }); }
    if (!st.isDirectory() && deadlock.isDeadlockSkin(root)) {
      // a Deadlock skin: decoded into a .glb once (cached), then loaded by the viewer
      try { return send(res, 200, await deadlock.prepare(root)); }
      catch (err) { return send(res, 400, { error: 'That Deadlock skin could not be read: ' + err.message }); }
    }
    if (!st.isDirectory()) {
      if (!isArchive(root)) return send(res, 400, { error: 'That file type is not supported. Open a .modpkg, .fantome, .zip or .wad.client file, or an unpacked skin folder.' });
      let archive;
      try {
        archives.get(root)?.close();
        archives.delete(root);
        archive = openArchive(root);
      } catch (err) {
        return send(res, 400, { error: 'That file could not be read: ' + err.message });
      }
      archives.set(root, archive);
      // every opened package was kept in memory (inflated) for the whole session: only the open skin and the one
      // before it stay (the one before is still on screen if the new one fails to load)
      while (archives.size > 2) { const [old, a] = archives.entries().next().value; try { a.close?.(); } catch { /* gone */ } archives.delete(old); }
      return send(res, 200, { root, archive: true, files: archive.files.filter((f) => f.h || ASSET_EXT.has(path.extname(f.p).toLowerCase())) });
    }
    const files = await scanFolder(root);
    openRoots.add(root);
    folderFiles.set(root, files);
    return send(res, 200, { root, files });
  }

  // Deadlock maps for video backgrounds: decoded on first use (cached), then loaded by URL; the textures are found
  // next to the .glb by relative path, so they are served under one folder-like path
  if (p === '/api/dl/decoder') return send(res, 200, deadlock.decoder.status());
  if (p === '/api/dl/maps') return send(res, 200, { found: !!deadlock.findGame(), maps: Object.entries(deadlock.MAPS).map(([id, m]) => ({ id, label: m.label })) });
  if (p === '/api/dl/map') {
    try { const m = await deadlock.prepareMap(url.searchParams.get('name') || ''); return send(res, 200, { ...m, url: '/api/dl/c/' + m.glb }); }
    catch (err) { return send(res, 400, { error: err.message }); }
  }
  if (p.startsWith('/api/dl/c/')) {
    const full = deadlock.cachePath(p.slice('/api/dl/c/'.length));
    if (!full) return send(res, 403, { error: 'forbidden' });
    return fs.stat(full, (err, st) => {
      if (err || !st.isFile()) return send(res, 404, { error: 'not found' });
      res.writeHead(200, { 'Content-Type': full.endsWith('.png') ? 'image/png' : 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': 'max-age=3600' });
      fs.createReadStream(full).pipe(res);
    });
  }

  if (p === '/api/dl/file') {
    const full = deadlock.cacheFile(url.searchParams.get('cache') || '', url.searchParams.get('p') || '');
    if (!full) return send(res, 403, { error: 'forbidden' });
    return fs.stat(full, (err, st) => {
      if (err || !st.isFile()) return send(res, 404, { error: 'not found' });
      res.writeHead(200, { 'Content-Type': full.endsWith('.png') ? 'image/png' : 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': 'no-store' });
      fs.createReadStream(full).pipe(res);
    });
  }

  if (p === '/api/file') {
    const root = url.searchParams.get('root') || '';
    const rel = url.searchParams.get('p') || '';
    const archive = archives.get(root);
    if (archive) {
      if (!rel.includes('#') && !ASSET_EXT.has(path.extname(rel).toLowerCase())) return send(res, 403, { error: 'file type not allowed' });
      let data;
      try { data = archive.read(rel); } catch (err) { return send(res, 500, { error: 'Could not unpack ' + rel + ': ' + err.message }); }
      if (!data) return send(res, 404, { error: 'not found' });
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': data.length, 'Cache-Control': 'no-store' });
      return res.end(data);
    }
    if (!openRoots.has(root)) return send(res, 403, { error: 'folder not opened' });
    const full = path.normalize(path.join(root, rel));
    if (!full.startsWith(root + path.sep)) return send(res, 403, { error: 'forbidden' });
    if (!ASSET_EXT.has(path.extname(full).toLowerCase())) return send(res, 403, { error: 'file type not allowed' });
    return fs.stat(full, (err, st) => {
      if (err || !st.isFile()) return send(res, 404, { error: 'not found' });
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': 'no-store' });
      fs.createReadStream(full).pipe(res);
    });
  }

  // Browser mode has no save dialog, so finished PNGs go to the app's "exports" folder.
  if (p === '/api/export' && req.method === 'POST') {
    const wanted = path.basename(url.searchParams.get('name') || 'export.png').replace(/[^a-z0-9._-]+/gi, '-');
    const stem = (wanted.replace(/\.png$/i, '') || 'export').slice(0, 120);
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 400 * 1024 * 1024) return send(res, 413, { error: 'Image is too large.' });
      chunks.push(chunk);
    }
    const data = Buffer.concat(chunks);
    if (data.length < 8 || data.readUInt32BE(0) !== 0x89504e47) return send(res, 400, { error: 'Not a PNG image.' });
    await fsp.mkdir(EXPORT_DIR, { recursive: true });
    let file = path.join(EXPORT_DIR, stem + '.png');
    for (let i = 2; fs.existsSync(file); i++) file = path.join(EXPORT_DIR, `${stem}-${i}.png`);
    await fsp.writeFile(file, data);
    return send(res, 200, { path: file });
  }

  /* ---- the installed game's maps, used as video backgrounds ---- */

  if (p === '/api/game') {
    const hint = (url.searchParams.get('path') || '').trim().replace(/^"|"$/g, '');
    const root = game.findGame(hint || gameRoot);
    if (!root) return send(res, 200, { found: false });
    gameRoot = root;
    let maps = [];
    try { maps = game.listMaps(root); } catch (err) { return send(res, 200, { found: true, root, maps: [], error: err.message }); }
    return send(res, 200, { found: true, root, maps });
  }

  if (p === '/api/game/file') {
    if (!gameRoot) gameRoot = game.findGame();
    if (!gameRoot) return send(res, 404, { error: 'League of Legends was not found on this PC.' });
    const map = url.searchParams.get('map') || '';
    const ref = (url.searchParams.get('p') || '').toLowerCase();
    if (!/^[0-9a-f]{16}$/.test(ref) && !/^(data|assets)\/[a-z0-9_./-]+\.(mapgeo|bin|tex|dds)$/.test(ref)) return send(res, 400, { error: 'bad file reference' });
    let data;
    try { data = game.readMapFile(gameRoot, map, ref); } catch (err) { return send(res, 500, { error: 'Could not read from the game files: ' + err.message }); }
    if (!data) return send(res, 404, { error: 'not found' });
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': data.length, 'Cache-Control': 'no-store' });
    return res.end(data);
  }

  // Q, W, E, R (and passive) icons: League's own from the game, and the skin's custom ones if it has any
  if (p === '/api/ability-icons') {
    const champ = (url.searchParams.get('c') || '').toLowerCase();          // League icons: the chosen champion
    const skinChamp = (url.searchParams.get('sc') || champ).toLowerCase();  // skin icons: the skin's own champion
    if (!/^[a-z0-9]+$/.test(champ) || !/^[a-z0-9]+$/.test(skinChamp)) return send(res, 400, { error: 'bad champion' });
    const skin = {}, league = {};
    const root = url.searchParams.get('root') || '';
    const archive = archives.get(root);
    // the skin's own icons: inside a .modpkg / .fantome, or in an unpacked skin folder
    let list = [];
    if (archive) list = archive.files.map((f) => ({ p: f.p, read: () => archive.read(f.p) }));
    else if (openRoots.has(root)) list = (folderFiles.get(root) || await scanFolder(root)).map((f) => ({ p: f.p, read: () => fs.readFileSync(path.join(root, f.p)) }));
    for (const f of list) {
      if (!/\/hud\/icons2d\/[^/]+\.(dds|tex)$/i.test(f.p) || !f.p.toLowerCase().includes('/characters/' + skinChamp + '/')) continue;
      const s = game.abilitySlot(f.p, skinChamp);
      if (s && (!skin[s.slot] || s.rank < skin[s.slot].rank)) skin[s.slot] = { rank: s.rank, name: path.basename(f.p), read: f.read };
    }
    if (!gameRoot) gameRoot = game.findGame();
    if (gameRoot) { try { Object.assign(league, game.gameAbilityIcons(gameRoot, champ)); } catch { /* none from the game */ } }
    const pack = (set) => {
      const out = {};
      for (const [slot, b] of Object.entries(set)) { try { const data = b.read(); if (data) out[slot] = { name: b.name, data: data.toString('base64') }; } catch { /* leave it out */ } }
      return out;
    };
    return send(res, 200, { league: pack(league), skin: pack(skin) });
  }

  if (p === '/api/champions') {
    if (!gameRoot) gameRoot = game.findGame();
    if (!gameRoot) return send(res, 200, { champions: [] });
    // the Ability Bar's wiki data sits next to this app in the Tools folder
    const lua = [path.join(__dirname, '..', 'Ability Bar', 'Icons', '_wiki', 'ChampionData.lua'),
      path.join(require('./localpaths').TEMPLATES, 'Tools', 'Ability Bar', 'Icons', '_wiki', 'ChampionData.lua')].find((f) => fs.existsSync(f));
    try { return send(res, 200, { champions: game.listChampions(gameRoot, lua) }); } catch (err) { return send(res, 200, { champions: [], error: err.message }); }
  }

  // every champion's square icon in one answer ({ id: base64 .tex }), so the picker can show them all at once
  if (p === '/api/champion-icons') {
    if (!gameRoot) gameRoot = game.findGame();
    if (!gameRoot) return send(res, 200, { icons: {} });
    if (!championIcons) {
      championIcons = {};
      for (const c of game.listChampions(gameRoot, null)) {
        try { const b = game.readChampionIcon(gameRoot, c.id); if (b) championIcons[c.id] = b.toString('base64'); } catch { /* leave it out */ }
      }
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ icons: championIcons }));
  }

  if (p === '/api/game/champion-icon') {
    if (!gameRoot) gameRoot = game.findGame();
    if (!gameRoot) return send(res, 404, { error: 'League of Legends was not found on this PC.' });
    let data;
    try { data = game.readChampionIcon(gameRoot, url.searchParams.get('c')); } catch (err) { return send(res, 500, { error: 'Could not read from the game files: ' + err.message }); }
    if (!data) return send(res, 404, { error: 'not found' });
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': data.length, 'Cache-Control': 'no-store' });
    return res.end(data);
  }

  /* ---- video export: frames in, a finished file out ---- */

  if (p === '/api/video/check') return send(res, 200, { ffmpeg: !!encoder.findFfmpeg() });

  if (p === '/api/video/start' && req.method === 'POST') {
    const q = url.searchParams;
    const format = q.get('format') || 'mp4';
    const ext = encoder.FORMATS[format]?.ext;
    if (!ext) return send(res, 400, { error: 'Unknown video format.' });
    let file = q.get('out');
    if (file) {
      // a place the user picked in the save dialog
      file = path.resolve(file);
      if (path.extname(file).toLowerCase() !== ext || !fs.existsSync(path.dirname(file))) return send(res, 400, { error: 'That is not a place a video can be saved.' });
    } else {
      const stem = (path.basename(q.get('name') || 'video').replace(/[^a-z0-9._-]+/gi, '-').replace(/\.(mp4|mov)$/i, '') || 'video').slice(0, 120);
      await fsp.mkdir(EXPORT_DIR, { recursive: true });
      file = path.join(EXPORT_DIR, stem + ext);
      for (let i = 2; fs.existsSync(file); i++) file = path.join(EXPORT_DIR, `${stem}-${i}${ext}`);
    }
    try {
      // with a chosen file, an export the app stopped in the middle of carries on from its last finished piece
      const job = encoder.startVideo({ width: Number(q.get('w')), height: Number(q.get('h')), fps: Number(q.get('fps')), format, file, key: q.get('out') ? q.get('key') || '' : '' });
      return send(res, 200, { id: job.id, path: file, resumeFrom: job.resumeFrom });
    } catch (err) { return send(res, 400, { error: err.message }); }
  }

  if (p === '/api/video/frame' && req.method === 'POST') {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 300 * 1024 * 1024) return send(res, 413, { error: 'Frame is too large.' });
      chunks.push(chunk);
    }
    try { await encoder.addFrame(url.searchParams.get('id'), chunks.length === 1 ? chunks[0] : Buffer.concat(chunks)); }
    catch (err) { return send(res, 400, { error: err.message }); }
    return send(res, 200, { ok: true });
  }

  if (p === '/api/video/end' && req.method === 'POST') {
    try { return send(res, 200, await encoder.endVideo(url.searchParams.get('id'), url.searchParams.get('cancel') === '1')); }
    catch (err) { return send(res, 400, { error: err.message }); }
  }

  // the thumbnail template: its layers (read from the PSD once, then cached), their pictures, and the fonts it uses
  if (p === '/api/thumb/template') {
    try { const { model } = thumbtemplate.load(url.searchParams.get('game')); return send(res, 200, model); }
    catch (err) { return send(res, 400, { error: err.message }); }
  }
  if (p.startsWith('/api/thumb/file/')) {
    let dir;
    try { dir = thumbtemplate.load(url.searchParams.get('game')).dir; } catch (err) { return send(res, 400, { error: err.message }); }
    return serveStatic(res, dir, path.basename(decodeURIComponent(p.slice('/api/thumb/file/'.length))));
  }
  if (p === '/api/thumb/font') {
    const f = thumbtemplate.fontFile(url.searchParams.get('name'));
    if (!f) return send(res, 404, { error: 'That font is not installed.' });
    return send(res, 200, await fsp.readFile(f), f.toLowerCase().endsWith('.ttf') ? 'font/ttf' : 'font/otf');
  }

  if (p.startsWith('/vendor/three/')) return serveStatic(res, THREE_DIR, p.slice('/vendor/three/'.length));
  return serveStatic(res, PUBLIC_DIR, p === '/' ? 'index.html' : p.slice(1));
}

function startServer({ port = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      handle(req, res, server.address().port).catch((err) => send(res, 500, { error: String(err && err.message || err) }));
    });
    server.on('error', reject);
    server.listen(port, '127.0.0.1', () => resolve({ port: server.address().port, close: () => server.close() }));
  });
}

module.exports = { startServer };

if (require.main === module) {
  const i = process.argv.indexOf('--port');
  const port = i > 0 ? Number(process.argv[i + 1]) : Number(process.env.PORT) || 5178;
  startServer({ port }).then((s) => console.log(`Huss running at http://127.0.0.1:${s.port}`));
}
