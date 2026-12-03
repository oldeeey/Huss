// Downloads the Source 2 Viewer command line tool (ValveResourceFormat, MIT) into tools\s2v. Deadlock skins are
// decoded with it. It is too big for the repository (over GitHub's 100 MB file limit), so a fresh clone fetches it:
//   npm run get-s2v
// The installer built with "npm run dist" carries it, so people who install Huss never need this.
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const DEST = path.join(__dirname, '..', 'tools', 's2v');
const API = 'https://api.github.com/repos/ValveResourceFormat/ValveResourceFormat/releases/latest';

(async () => {
  if (fs.existsSync(path.join(DEST, 'Source2Viewer-CLI.exe'))) { console.log('Already there: ' + DEST); return; }
  const rel = await (await fetch(API, { headers: { 'User-Agent': 'huss-build' } })).json();
  const asset = (rel.assets || []).find((a) => /^cli-windows-x64\.zip$/i.test(a.name));
  if (!asset) throw new Error('No cli-windows-x64.zip in the latest ValveResourceFormat release (' + (rel.tag_name || 'none') + ').');
  console.log(`Downloading ${asset.name} (${(asset.size / 1048576).toFixed(0)} MB) from ValveResourceFormat ${rel.tag_name}...`);
  const zip = path.join(os.tmpdir(), 'huss-s2v-' + Date.now() + '.zip');
  fs.writeFileSync(zip, Buffer.from(await (await fetch(asset.browser_download_url, { headers: { 'User-Agent': 'huss-build' } })).arrayBuffer()));
  fs.mkdirSync(DEST, { recursive: true });
  execFileSync('powershell', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${zip}' -DestinationPath '${DEST}' -Force`], { stdio: 'inherit' });
  fs.rmSync(zip, { force: true });
  console.log('Done: ' + DEST);
})().catch((err) => { console.error(err.message || err); process.exit(1); });
