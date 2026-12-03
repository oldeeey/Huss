// Reads League's own map files straight from the installed game (nothing is copied or changed).
// Used for video backgrounds: map geometry, its materials and textures.
const fs = require('fs');
const path = require('path');
const { openArchive, hashHex } = require('./archive');

const MAPS_REL = path.join('Game', 'DATA', 'FINAL', 'Maps', 'Shipping');

/** Friendly names for the maps and for the variants whose internal name says little. */
const MAP_NAMES = { map11: "Summoner's Rift", map12: 'Howling Abyss', map30: 'Arena', map22: 'Teamfight Tactics', map453: 'Jade' };
const VARIANT_NAMES = {
  'map11/base_srx': "Summoner's Rift", 'map11/bloom': 'Spirit Blossom Rift', 'map11/arcade': 'Arcade Rift', 'map11/base': "Summoner's Rift (classic)",
  'map11/urf': 'URF Rift', 'map11/tutorial': 'Tutorial Rift', 'map11/10year': '10 year Rift',
  'map12/base': 'Howling Abyss', 'map12/bilgewater': "Butcher's Bridge", 'map12/bloom': 'Spirit Blossom Abyss', 'map12/jade': 'Jade Abyss',
};
/** Shown first, in this order; everything else follows by name. */
const FAVOURITES = ['map11/base_srx', 'map11/bloom', 'map11/arcade', 'map12/base', 'map12/bilgewater'];

function gameRootFrom(dir) {
  if (!dir) return null;
  let d = path.resolve(String(dir));
  // accept the install folder itself or anything inside it
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(d, MAPS_REL))) return d;
    const up = path.dirname(d);
    if (up === d) break;
    d = up;
  }
  return null;
}

/** Where League is installed, or null. `hint` is a folder the user pointed at. */
function findGame(hint) {
  const tries = [hint, process.env.SKINSHOT_GAME_DIR];
  try {
    // Riot's own record of the install location
    const yaml = fs.readFileSync(path.join(process.env.ProgramData || 'C:\\ProgramData', 'Riot Games', 'Metadata', 'league_of_legends.live', 'league_of_legends.live.product_settings.yaml'), 'utf8');
    const m = /product_install_full_path:\s*"?([^"\r\n]+)"?/.exec(yaml);
    if (m) tries.push(m[1].trim());
  } catch { /* not installed through the Riot client, or not Windows */ }
  for (const drive of ['C', 'D', 'E', 'F', 'G']) tries.push(`${drive}:\\Riot Games\\League of Legends`, `${drive}:\\Games\\Riot Games\\League of Legends`, `${drive}:\\Program Files\\Riot Games\\League of Legends`);
  for (const t of tries) { const root = gameRootFrom(t); if (root) return root; }
  return null;
}

const open = new Map(); // archive file -> opened archive
function archiveFor(root, mapId) {
  if (!/^map\d+$/.test(mapId)) return null;
  const dir = path.join(root, MAPS_REL);
  const file = fs.readdirSync(dir).find((f) => f.toLowerCase() === mapId + '.wad.client');
  if (!file) return null;
  const full = path.join(dir, file);
  if (!open.has(full)) open.set(full, openArchive(full));
  return open.get(full);
}

const listings = new Map(); // game root -> maps
/** Every map variant in the install: [{ id: 'map11/base_srx', map, name, label, size }] */
function listMaps(root) {
  if (listings.has(root)) return listings.get(root);
  const out = [];
  const dir = path.join(root, MAPS_REL);
  for (const file of fs.readdirSync(dir)) {
    const m = /^(map\d+)\.wad\.client$/i.exec(file);
    if (!m) continue;
    const map = m[1].toLowerCase();
    if (map === 'map22') continue; // TFT boards: tiny arenas, not useful as scenery
    let arc;
    try { arc = archiveFor(root, map); } catch { continue; }
    if (!arc) continue;
    // archives only know files by hash, so variant names come from the map's own description
    const names = new Set(['base', 'base_srx', 'bloom', 'arcade']);
    const bin = hashHex(`data/maps/shipping/${map}/${map}.bin`);
    if (arc.has(bin)) {
      try { for (const s of arc.get(bin).toString('latin1').match(/[A-Za-z0-9_]{3,40}/g) || []) names.add(s.toLowerCase()); } catch { /* keep the usual names */ }
    }
    const sizes = new Map(arc.files.map((f) => [f.h, f.s]));
    for (const name of names) {
      const geo = hashHex(`data/maps/mapgeometry/${map}/${name}.mapgeo`);
      if (!arc.has(geo) || !arc.has(hashHex(`data/maps/mapgeometry/${map}/${name}.materials.bin`))) continue;
      const id = `${map}/${name}`;
      const pretty = name.replace(/_/g, ' ').replace(/\b[a-z]/g, (c) => c.toUpperCase());
      out.push({ id, map, name, size: sizes.get(geo) || 0, label: VARIANT_NAMES[id] || `${MAP_NAMES[map] || map}: ${pretty}` });
    }
  }
  const rank = (v) => { const i = FAVOURITES.indexOf(v.id); return i < 0 ? FAVOURITES.length : i; };
  out.sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label));
  listings.set(root, out);
  return out;
}

/** One file of a map archive, by path ("data/maps/...") or by its 16-digit hash. */
function readMapFile(root, mapId, ref) {
  const arc = archiveFor(root, mapId);
  if (!arc) return null;
  const hash = /^[0-9a-f]{16}$/.test(ref) ? ref : hashHex(ref);
  return arc.has(hash) ? arc.get(hash) : null;
}

const CHAMPS_REL = path.join('Game', 'DATA', 'FINAL', 'Champions');
/** The champion's square portrait from the game (128 px .tex), or null. `champ` is the internal name, e.g. "briar". */
function readChampionIcon(root, champ) {
  champ = String(champ || '').toLowerCase();
  if (!/^[a-z0-9]+$/.test(champ)) return null;
  const dir = path.join(root, CHAMPS_REL);
  const file = fs.readdirSync(dir).find((f) => f.toLowerCase() === champ + '.wad.client');
  if (!file) return null;
  const full = path.join(dir, file);
  if (!open.has(full)) open.set(full, openArchive(full));
  const arc = open.get(full);
  // the name varies between champions: briar_square_0.tex, jinx_square.tex, ...
  for (const name of ['_square.tex', '_square_0.tex', '_square.dds', '_square_0.dds']) {
    const hash = hashHex(`assets/characters/${champ}/hud/${champ}${name}`);
    if (arc.has(hash)) return arc.get(hash);
  }
  return null;
}

/** Which ability a HUD icon file is for, from its name: briarq, ezreal_q, icons_ahri_q, leesinq1, kaisa_passive. */
function abilitySlot(file, champ) {
  const n = path.basename(String(file)).toLowerCase().replace(/\.(dds|tex)$/, '');
  if (!n.includes(champ) || /buff|debuff|cancel|64$|quest/.test(n)) return null;
  // the slot letter must follow the champion's name directly: "monkeykingcyclone" is not an E
  const m = /^_?(q|w|e|r|p|passive)([12])?$/.exec(n.slice(n.indexOf(champ) + champ.length));
  if (!m) return null;
  return { slot: m[1] === 'passive' ? 'P' : m[1].toUpperCase(), rank: (m[2] ? Number(m[2]) : 0) + n.length / 100 };
}

/** The champion's ability icon paths as the game lists them: { Q: 'assets/.../briarq.tex', ... } (best of each). */
function gameAbilityIcons(root, champ) {
  champ = String(champ || '').toLowerCase();
  if (!/^[a-z0-9]+$/.test(champ)) return {};
  const dir = path.join(root, CHAMPS_REL);
  const file = fs.readdirSync(dir).find((f) => f.toLowerCase() === champ + '.wad.client');
  if (!file) return {};
  const full = path.join(dir, file);
  if (!open.has(full)) open.set(full, openArchive(full));
  const arc = open.get(full);
  const bin = arc.get(hashHex(`data/characters/${champ}/${champ}.bin`));
  if (!bin) return {};
  const best = {};
  for (const raw of new Set((bin.toString('latin1').match(/assets\/[a-z0-9_\/.-]+?\.dds/gi) || []).map((s) => s.toLowerCase()))) {
    if (!raw.includes('/icons2d/')) continue;
    const s = abilitySlot(raw, champ);
    if (!s) continue;
    // the game ships the .dds names in its data but stores most of them as .tex
    const ref = [raw.replace(/\.dds$/, '.tex'), raw].find((p) => arc.has(hashHex(p)));
    if (!ref) continue;
    if (!best[s.slot] || s.rank < best[s.slot].rank) best[s.slot] = { rank: s.rank, read: () => arc.get(hashHex(ref)), name: path.basename(ref) };
  }
  return best;
}

/** Every champion in the install: [{ id: 'monkeyking', name: 'Wukong' }], names from the wiki data the
 *  Ability Bar keeps (ChampionData.lua) when it is there, else from the file name. */
let championList = null;
function listChampions(root, wikiLua) {
  // a list built without the wiki names is rebuilt once the names are available
  if (championList && (championList.named || !wikiLua)) return championList;
  const names = new Map();
  try {
    const lua = fs.readFileSync(wikiLua, 'utf8');
    const re = /\n {2}\["([^"]+)"\] = \{\s*\n\s*\["id"\]\s*=\s*\d+,\s*\n\s*\["apiname"\]\s*=\s*"([^"]+)"/g;
    for (let m; (m = re.exec(lua));) names.set(m[2].toLowerCase(), m[1]);
  } catch { /* no wiki data: plain names */ }
  const out = [];
  for (const f of fs.readdirSync(path.join(root, CHAMPS_REL))) {
    const m = /^([a-z0-9]+)\.wad\.client$/i.exec(f);
    if (!m) continue;
    const id = m[1].toLowerCase();
    if (/^(ruby_|tft|pet|slime|strawberry|kingporo|annietibbers)/.test(id)) continue; // not playable champions
    out.push({ id, name: names.get(id) || id.charAt(0).toUpperCase() + id.slice(1) });
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  out.named = names.size > 0;
  return (championList = out);
}

module.exports = { findGame, listMaps, readMapFile, readChampionIcon, gameAbilityIcons, abilitySlot, listChampions };
