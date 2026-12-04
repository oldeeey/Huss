// Source 2 Viewer's command-line tool (ValveResourceFormat, MIT) decodes Deadlock skins and maps. It is 170 MB, a
// third of the installer, and only Deadlock needs it, so the installer leaves it out: the first Deadlock skin
// downloads it once (a 68 MB zip from the tool's own GitHub release, pinned and checked by its SHA-256) into
// %LOCALAPPDATA%\SkinShot Studio\tools. A copy in the app's own tools\s2v (a developer checkout, `npm run get-s2v`)
// is used as it is.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile } = require('child_process');

const VERSION = '21.2';
const URL = `https://github.com/ValveResourceFormat/ValveResourceFormat/releases/download/${VERSION}/cli-windows-x64.zip`;
const SHA256 = 'baf2c34a5d6a7b8424a9f67444823871bdf585f3a3be8d1bd1c2e92974da41ba';
const EXE = 'Source2Viewer-CLI.exe';

const BUNDLED = path.join(__dirname, 'tools', 's2v', EXE);
const ROOT = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'SkinShot Studio', 'tools');
const LOCAL = path.join(ROOT, 's2v-' + VERSION, EXE);

let status = { state: 'idle' }; // downloading { percent } | installing | error { message }
let pending = null;

/** The tool's path when it is there, else null. */
function find() {
  for (const p of [process.env.SKINSHOT_S2V, BUNDLED, LOCAL]) if (p && fs.existsSync(p)) return p;
  return null;
}

/** The tool's path, downloading it first when it is not there yet (one download at a time). */
function ensure() {
  const found = find();
  if (found) return Promise.resolve(found);
  if (!pending) pending = download().finally(() => { pending = null; });
  return pending;
}

async function download() {
  const tmp = path.join(ROOT, 'download-' + process.pid);
  const zip = tmp + '.zip';
  try {
    await fsp.mkdir(ROOT, { recursive: true });
    status = { state: 'downloading', percent: 0 };
    const res = await fetch(URL, { headers: { 'User-Agent': 'Huss' } });
    if (!res.ok || !res.body) throw new Error('the download failed (' + res.status + ')');
    const total = Number(res.headers.get('content-length')) || 0;
    const hash = crypto.createHash('sha256');
    const out = fs.createWriteStream(zip);
    let got = 0;
    for await (const chunk of res.body) {
      hash.update(chunk);
      got += chunk.length;
      if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
      if (total) status = { state: 'downloading', percent: Math.floor((got / total) * 100) };
    }
    await new Promise((resolve, reject) => out.end((err) => (err ? reject(err) : resolve())));
    if (hash.digest('hex') !== SHA256) throw new Error('the downloaded file is not the expected one');

    status = { state: 'installing' };
    await fsp.rm(tmp, { recursive: true, force: true });
    await new Promise((resolve, reject) => execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      `Expand-Archive -LiteralPath '${zip.replace(/'/g, "''")}' -DestinationPath '${tmp.replace(/'/g, "''")}' -Force`],
    { windowsHide: true, timeout: 300000 }, (err) => (err ? reject(err) : resolve())));
    const exe = await findExe(tmp);
    if (!exe) throw new Error('the download has no ' + EXE);
    await fsp.rm(path.dirname(LOCAL), { recursive: true, force: true });
    await fsp.rename(path.dirname(exe), path.dirname(LOCAL));
    status = { state: 'idle' };
    return LOCAL;
  } catch (err) {
    const message = 'Deadlock needs Source 2 Viewer, which is downloaded once (68 MB), and ' + (err.message || err)
      + '. Check the internet connection and try again.';
    status = { state: 'error', message };
    throw new Error(message);
  } finally {
    fsp.rm(zip, { force: true }).catch(() => {});
    fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

async function findExe(dir) {
  for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isFile() && e.name.toLowerCase() === EXE.toLowerCase()) return full;
    if (e.isDirectory()) { const f = await findExe(full); if (f) return f; }
  }
  return null;
}

module.exports = { find, ensure, status: () => status, VERSION };
