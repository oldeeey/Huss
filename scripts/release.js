// Builds the installer and publishes it as a GitHub release that installed copies of Huss update to.
//
//   1. raise "version" in package.json
//   2. add an entry for that version at the top of public/changelog.json (it becomes the release notes and the What's new card)
//   3. commit and push, then:  npm run release        (add --dry to build without publishing)
//
// NSIS cannot build from very long folder paths, so the app is copied to a short folder first (HUSS_BUILD_DIR, default C:\hussb).
// Needs the GitHub CLI (gh) signed in to an account that can publish to the repo.
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const root = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const log = JSON.parse(fs.readFileSync(path.join(root, 'public', 'changelog.json'), 'utf8'));
const dry = process.argv.includes('--dry');
const { owner, repo } = pkg.build.publish[0];
const version = pkg.version, tag = 'v' + version;
const run = (cmd, cwd = root) => { console.log('> ' + cmd); execSync(cmd, { cwd, stdio: 'inherit' }); };
const quiet = (cmd) => { try { return execSync(cmd, { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] }).toString(); } catch { return null; } };
const stop = (msg) => { console.error('\n' + msg); process.exit(1); };

// ---- checks ----
const entry = log.find((r) => r.version === version);
if (!entry) stop(`public/changelog.json has no entry for ${version}. Add one at the top first.`);
if (log[0].version !== version) stop(`The newest entry in public/changelog.json is ${log[0].version}, not ${version}.`);
if (!dry && quiet('gh --version') === null) stop('The GitHub CLI (gh) is not installed.');
if (!dry && quiet(`gh release view ${tag} -R ${owner}/${repo}`) !== null) stop(`${tag} is already released. Raise the version in package.json.`);

// ---- build in a short folder ----
const build = process.env.HUSS_BUILD_DIR || (root.length > 60 ? 'C:\\hussb' : root);
if (path.resolve(build) !== path.resolve(root)) {
  console.log(`Copying to ${build}`);
  // robocopy exits 1..7 when it copied something; 8+ is a failure
  try { execSync(`robocopy "${root}" "${build}" /MIR /XD node_modules dist .git .claude dltest review design exports /NFL /NDL /NJH /NJS /NP`, { stdio: 'inherit' }); }
  catch (e) { if (e.status >= 8) stop('Copying the app failed.'); }
  run('npm install --no-audit --no-fund', build);
}
if (!fs.existsSync(path.join(build, 'tools', 's2v', 'Source2Viewer-CLI.exe'))) run('npm run get-s2v', build);
fs.rmSync(path.join(build, 'dist'), { recursive: true, force: true });
run('npx electron-builder --win nsis --publish never', build);

const dist = path.join(build, 'dist');
const exe = `Huss-Setup-${version}.exe`;
const files = [exe, exe + '.blockmap', 'latest.yml'].map((f) => path.join(dist, f));
for (const f of files) if (!fs.existsSync(f)) stop(`The build did not make ${path.basename(f)}.`);

// ---- publish ----
const notes = entry.items.map((t) => '- ' + t).join('\n')
  + `\n\nDownload **${exe}** below and run it. If you already have Huss 1.1.0 or newer, it updates itself.`;
const notesFile = path.join(dist, 'notes.md');
fs.writeFileSync(notesFile, notes);
if (dry) { console.log(`\nBuilt ${tag} in ${dist} (not published: --dry).`); process.exit(0); }
run(`gh release create ${tag} ${files.map((f) => `"${f}"`).join(' ')} -R ${owner}/${repo} --title "Huss ${version}" --notes-file "${notesFile}" --target main`);
console.log(`\nPublished ${tag}. Installed copies pick it up within a few hours, or on their next start.`);
