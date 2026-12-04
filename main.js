// Desktop shell: starts the local backend and shows the studio in its own window.
const { app, BrowserWindow, ipcMain, dialog, shell, Menu, globalShortcut, clipboard } = require('electron');
const path = require('path');
const fs = require('fs');
const { startServer } = require('./server');

let win = null;
let homeUrl = null;
let lastSaveDir = null;

const HOME_PORT = 47815;
// Automated checks run a second copy next to the one the user has open.
const TEST = process.env.SKINSHOT_TEST === '1';
// saved settings stay where they were before the app was named Huss (Electron would otherwise use %APPDATA%\Huss)
if (TEST) app.setPath('userData', path.join(app.getPath('temp'), 'skinshot-test-profile'));
else app.setPath('userData', path.join(app.getPath('appData'), 'SkinShot Studio'));
if (process.platform === 'win32') app.setAppUserModelId('com.oldeeey.huss');   // taskbar grouping and notifications

// Crashes are kept on this PC only (never uploaded): dumps in <userData>\Crashpad, one line each in crash.log.
require('electron').crashReporter.start({ uploadToServer: false });
function logCrash(what) {
  try { fs.appendFileSync(path.join(app.getPath('userData'), 'crash.log'), `${new Date().toISOString()}  ${what}\n`); } catch {}
}
app.on('child-process-gone', (_e, d) => logCrash(`${d.type} gone: ${d.reason} (exit ${d.exitCode})${d.name ? ' ' + d.name : ''}`));

async function createWindow() {
  // a fixed port keeps the page's origin the same on every launch, so saved settings persist
  const server = await (TEST ? startServer({ port: 0 }) : startServer({ port: HOME_PORT }).catch(() => startServer({ port: 0 })));
  win = new BrowserWindow({
    width: 1680, height: 980, minWidth: 1100, minHeight: 640,
    backgroundColor: '#0b0912',
    title: 'Huss',
    icon: path.join(__dirname, 'icon.ico'),
    autoHideMenuBar: true,
    // the app draws its own title bar (name, Settings); Windows keeps its minimise / maximise / close buttons on top
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#17171a', symbolColor: '#a6a39d', height: 36 },
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  Menu.setApplicationMenu(null);
  // the window buttons follow the app's theme
  ipcMain.removeAllListeners('title-bar');
  ipcMain.on('title-bar', (_e, c) => { try { win.setTitleBarOverlay({ color: c.color, symbolColor: c.symbol, height: 36 }); win.setBackgroundColor(c.color); } catch { /* not on this OS */ } });
  const home = `http://127.0.0.1:${server.port}/`;
  homeUrl = home;
  win.loadURL(home);
  // the window only ever shows the local app; anything else opens in the normal browser
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith(home)) e.preventDefault(); });
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' && input.key === 'F12') win.webContents.toggleDevTools();
    if (input.type === 'keyDown' && input.key === 'F5') win.webContents.reload();
  });
  // If the page dies (it once left an empty dark window mid-render), write down why, stop the half-made video
  // and bring the studio back instead of leaving the window blank.
  let lastGone = 0;
  win.webContents.on('render-process-gone', (_e, d) => {
    logCrash(`page gone: ${d.reason} (exit ${d.exitCode})`);
    try { require('./encoder').stopAll(); } catch {}
    if (d.reason === 'clean-exit' || !win || win.isDestroyed()) return;
    const again = Date.now() - lastGone < 30000; // twice in a row: don't loop, leave it for F5
    lastGone = Date.now();
    if (!again) setTimeout(() => { if (win && !win.isDestroyed()) win.loadURL(home + '?recovered=' + encodeURIComponent(d.reason)); }, 800);
  });
  win.webContents.on('unresponsive', () => logCrash('page not responding'));
  win.webContents.on('responsive', () => logCrash('page responding again'));
  win.on('closed', () => { win = null; server.close(); if (liveWin && !liveWin.isDestroyed()) liveWin.close(); });
  if (TEST && process.env.SKINSHOT_CAPTURE) runCapture(home);
}

// Test only (SKINSHOT_TEST=1 and SKINSHOT_CAPTURE=<png path>): opens SKINSHOT_OPEN, plays for a moment,
// writes a screenshot and a report next to it, then quits. Never runs in normal use.
async function runCapture(home) {
  const out = process.env.SKINSHOT_CAPTURE, errors = [];
  win.webContents.on('console-message', (_e, level, message, line, source) => { if (level >= 3) errors.push(message + (source ? ' @ ' + String(source).split('/').pop() + ':' + line : '')); });
  await win.loadURL(home + '?open=' + encodeURIComponent(process.env.SKINSHOT_OPEN || ''));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  await wait(Number(process.env.SKINSHOT_WAIT || 20000));
  const js = (code) => win.webContents.executeJavaScript(code, true);
  const report = { errors };
  report.loaded = await js("!!window.__skinshot.state.character");
  if (process.env.SKINSHOT_EVAL) report.eval = await js(process.env.SKINSHOT_EVAL).catch((e) => 'eval failed: ' + e.message);
  if (!process.env.SKINSHOT_NOPLAY) {
    report.before = await js("window.__skinshot.state.character?.time ?? null");
    await js("document.getElementById('btn-play').click()");
    await wait(1500);
    report.after = await js("window.__skinshot.state.character?.time ?? null");
    report.playing = await js("document.getElementById('btn-play').classList.contains('on')");
    await js("document.getElementById('btn-play').click()");
  }
  for (const step of (process.env.SKINSHOT_TOOLS || 'pose').split(',')) {
    const [mode, tool] = step.includes(':') ? step.split(':') : ['picture', step];
    await js(`document.querySelector('#mode button[data-v=${mode}]')?.click()`);
    await wait(600);
    await js(`document.querySelector('#tools .tb[data-v=${tool}]')?.click()`);
    await wait(1200);
    // how many of the visible preview canvases actually hold a picture
    report['previews-' + step] = await js(`(() => { const cs = [...document.querySelectorAll('#left-body > .pane:not([hidden]) canvas')];
      const lit = (c) => { try { const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; for (let i = 0; i < d.length; i += 4) if (d[i] + d[i + 1] + d[i + 2] > 60) return true; } catch {} return false; };
      return cs.length + ' canvases, ' + cs.filter(lit).length + ' with a picture'; })()`);
    const img = await win.webContents.capturePage();
    fs.writeFileSync(out.replace(/\.png$/i, `-${mode}-${tool}.png`), img.toPNG());
  }
  // SKINSHOT_STEPS: [{ name, js, wait }] run in order, a screenshot after each
  if (process.env.SKINSHOT_STEPS) {
    for (const step of JSON.parse(process.env.SKINSHOT_STEPS)) {
      // step.live: the script runs in the Deadlock live panel instead of the studio
      const target = step.live && liveWin && !liveWin.isDestroyed() ? liveWin.webContents : win.webContents;
      try { report['step-' + step.name] = await target.executeJavaScript(step.js, true); } catch (e) { report['step-' + step.name] = 'failed: ' + e.message; }
      await wait(step.wait || 1500);
      const img = await win.webContents.capturePage();
      fs.writeFileSync(out.replace(/\.png$/i, `-${step.name}.png`), img.toPNG());
      if (liveWin && !liveWin.isDestroyed()) fs.writeFileSync(out.replace(/\.png$/i, `-${step.name}-live.png`), (await liveWin.webContents.capturePage(undefined, { stayHidden: true })).toPNG());
    }
  }
  // the Deadlock live panel, when a step opened it
  if (liveWin && !liveWin.isDestroyed()) { await wait(1500); fs.writeFileSync(out.replace(/\.png$/i, '-live.png'), (await liveWin.webContents.capturePage(undefined, { stayHidden: true })).toPNG()); }
  fs.writeFileSync(out.replace(/\.png$/i, '.json'), JSON.stringify(report, null, 2));
  app.quit();
}

ipcMain.handle('pick-folder', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Open unpacked skin folder', properties: ['openDirectory'] });
  return r.canceled ? null : r.filePaths[0];
});

ipcMain.handle('pick-file', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Open skin file', properties: ['openFile'],
    filters: [{ name: 'Skin (League or Deadlock)', extensions: ['modpkg', 'fantome', 'zip', 'client', 'wad', 'vpk'] }],
  });
  return r.canceled ? null : r.filePaths[0];
});

ipcMain.handle('save-png', async (_e, name, data) => {
  const dir = lastSaveDir || app.getPath('pictures');
  const r = await dialog.showSaveDialog(win, {
    title: 'Save picture', defaultPath: path.join(dir, path.basename(String(name || 'export.png'))),
    filters: [{ name: 'PNG image', extensions: ['png'] }],
  });
  if (r.canceled || !r.filePath) return null;
  await fs.promises.writeFile(r.filePath, Buffer.from(data));
  lastSaveDir = path.dirname(r.filePath);
  return r.filePath;
});

// Exporting several shots: the folder is chosen once, then each PNG is written into it.
// Only a folder picked through this dialog can be written to.
let exportDir = null;
ipcMain.handle('pick-export-folder', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Choose a folder for the shots', defaultPath: lastSaveDir || app.getPath('pictures'), properties: ['openDirectory', 'createDirectory'] });
  if (r.canceled || !r.filePaths[0]) return null;
  exportDir = r.filePaths[0];
  lastSaveDir = exportDir;
  return exportDir;
});
ipcMain.handle('write-png', async (_e, dir, name, data) => {
  if (!exportDir || path.resolve(String(dir)) !== path.resolve(exportDir)) throw new Error('Choose the folder first.');
  const stem = path.basename(String(name || 'shot.png')).replace(/[^a-z0-9._-]+/gi, '-').replace(/\.png$/i, '') || 'shot';
  let file = path.join(exportDir, stem + '.png');
  for (let i = 2; fs.existsSync(file); i++) file = path.join(exportDir, `${stem}-${i}.png`);
  await fs.promises.writeFile(file, Buffer.from(data));
  return file;
});

// Videos are written by the backend while they render, so only the place is chosen here.
ipcMain.handle('pick-save', async (_e, name, ext) => {
  ext = ext === 'mov' ? 'mov' : 'mp4';
  const dir = lastSaveDir || app.getPath('videos');
  const r = await dialog.showSaveDialog(win, {
    title: 'Save video', defaultPath: path.join(dir, path.basename(String(name || 'video.' + ext))),
    filters: [{ name: ext === 'mov' ? 'QuickTime video' : 'MP4 video', extensions: [ext] }],
  });
  if (r.canceled || !r.filePath) return null;
  lastSaveDir = path.dirname(r.filePath);
  return r.filePath;
});

ipcMain.handle('show-file', (_e, file) => { if (typeof file === 'string' && fs.existsSync(file)) shell.showItemInFolder(file); });

/* ---------- Send to After Effects ----------
   The app renders the intro into Footages\<Skin>\ next to the Spotlight project, writes the icons and a
   skinshot.json there, and asks After Effects (when it is running) to load that folder through the
   Ability Bar script. Nothing in After Effects is opened or closed from here. */
const { TEMPLATES } = require('./localpaths');   // this PC's templates folder (paths.json), never written into the app
const AE = {
  footages: path.join(TEMPLATES, 'Spotlight Template', 'Footages'),
  project: path.join(TEMPLATES, 'Spotlight Template', 'Spotlight Template.aep'),
  abilityBar: path.join(TEMPLATES, 'Tools', 'Ability Bar', 'Ability Bar.jsx'),
};
// Deadlock skins go to the Deadlock template instead, loaded by the app's own script (ae\Deadlock Loader.jsx)
const AE_DEADLOCK = {
  footages: path.join(TEMPLATES, 'Deadlock Template', 'Footages'),
  project: path.join(TEMPLATES, 'Deadlock Template', 'Deadlock Source.aep'),
  loader: path.join(__dirname, 'ae', 'Deadlock Loader.jsx'),
};
// automated checks write into a scratch folder and never call After Effects
if (TEST) AE.footages = AE_DEADLOCK.footages = process.env.SKINSHOT_AE_FOOTAGES || path.join(app.getPath('temp'), 'skinshot-test-footages');
let aeGame = 'league'; // which template the folder being prepared belongs to
function afterEffectsExe() {
  const base = 'C:\\Program Files\\Adobe';
  try {
    const dirs = fs.readdirSync(base).filter((d) => /^Adobe After Effects/i.test(d)).sort().reverse();
    for (const d of dirs) { const exe = path.join(base, d, 'Support Files', 'AfterFX.exe'); if (fs.existsSync(exe)) return exe; }
  } catch { /* not installed here */ }
  return null;
}
// tasklist can take a second: run it without blocking (the local server answers the page from this same process)
function tasklist(args) {
  return new Promise((resolve) => require('child_process').execFile('tasklist', args, { encoding: 'utf8', windowsHide: true, timeout: 10000 },
    (err, out) => resolve(err ? '' : out)));
}
async function afterEffectsRunning() {
  return /AfterFX\.exe/i.test(await tasklist(['/FI', 'IMAGENAME eq AfterFX.exe', '/NH']));
}
// After Effects can run scripts once its main window is up: its title then names a project ("Adobe After Effects
// 2024 - Untitled Project.aep" or a file). While the splash still loads plug-ins, a script is refused with
// "Unable to execute script. The Scripting plugin is not installed."
async function afterEffectsReady() {
  const out = await tasklist(['/V', '/FO', 'CSV', '/NH', '/FI', 'IMAGENAME eq AfterFX.exe']);
  return out.split(/\r?\n/).some((line) => /^"AfterFX\.exe"/i.test(line) && /Adobe After Effects[^"]* - [^"]+"\s*$/i.test(line));
}
const safeName = (s) => String(s || '').replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
let aeDir = null; // the one folder this session may write into

// What After Effects shows right now, from its window: { running, title, responding, unsaved }.
// Its title ends in " *" while the open project has unsaved changes.
async function afterEffectsWindow() {
  const out = await tasklist(['/V', '/FO', 'CSV', '/NH', '/FI', 'IMAGENAME eq AfterFX.exe']);
  let best = null;
  for (const line of out.split(/\r?\n/)) {
    if (!/^"AfterFX\.exe"/i.test(line)) continue;
    const cols = [...line.matchAll(/"((?:[^"]|"")*)"/g)].map((m) => m[1]);
    const title = cols[8] || '', status = cols[5] || '';
    const row = { running: true, title, responding: !/not responding/i.test(status), unsaved: /\*\s*$/.test(title) };
    if (!best || /Adobe After Effects/i.test(title)) best = row;
  }
  return best || { running: false, title: '', responding: true, unsaved: false };
}
// The checks the Send dialog shows before anything is rendered: [{ level: 'stop' | 'warn' | 'info', text }].
// A 'stop' keeps the Send button off; the rest only say what will happen.
ipcMain.handle('ae-check', async (_e, game, skinName) => {
  const dl = game === 'deadlock', T = dl ? AE_DEADLOCK : AE, out = [];
  const tpl = path.basename(T.project);
  if (!fs.existsSync(T.footages) && !TEST) out.push({ level: 'stop', text: `The Footages folder next to ${tpl} was not found.` });
  if (!TEST && !fs.existsSync(T.project)) out.push({ level: 'stop', text: `${tpl} was not found in Templates.` });
  if (!fs.existsSync(dl ? AE_DEADLOCK.loader : AE.abilityBar)) out.push({ level: 'stop', text: dl ? 'The Deadlock loader script is missing from the app folder.' : 'Ability Bar.jsx was not found in Tools.' });
  if (!require('./encoder').findFfmpeg()) out.push({ level: 'stop', text: 'ffmpeg is not installed, so the videos cannot be written. Install it with: winget install ffmpeg' });
  // two ProRes videos at 4K can take a few GB
  try {
    const st = fs.statfsSync(fs.existsSync(T.footages) ? T.footages : app.getPath('temp'));
    const gb = (st.bavail * st.bsize) / 1024 ** 3;
    if (gb < 2) out.push({ level: 'stop', text: `Only ${gb.toFixed(1)} GB is free on that drive. The videos need about 2 GB.` });
    else if (gb < 6) out.push({ level: 'warn', text: `${gb.toFixed(1)} GB free on that drive: enough, but it is getting full.` });
  } catch { /* unknown: no check */ }
  if (!afterEffectsExe()) out.push({ level: 'warn', text: 'After Effects was not found on this PC. The files go to Footages only.' });
  else {
    const w = await afterEffectsWindow();
    const name = (w.title.split(' - ').slice(1).join(' - ').replace(/\s*\*\s*$/, '').split(/[\\/]/).pop() || '').trim();
    if (!w.running) out.push({ level: 'info', text: 'After Effects is closed. It will be started for you.' });
    else if (!w.responding) out.push({ level: 'warn', text: 'After Effects is not responding. It loads the skin once it is free again.' });
    else if (w.unsaved && name.toLowerCase() === tpl.toLowerCase()) out.push({ level: 'warn', text: `${tpl} has unsaved changes. The send opens the template from disk, so save it first (Ctrl+S) or those changes are left out.` });
    else if (w.unsaved && !/footages/i.test(w.title)) out.push({ level: 'warn', text: `${name || 'The open project'} has unsaved changes. After Effects will ask about them when the template opens.` });
  }
  const folder = safeName(skinName);
  if (folder && fs.existsSync(path.join(T.footages, folder, folder + '.aep'))) out.push({ level: 'info', text: 'Sent before. The earlier project is kept as SkinShot\\Previous project.aep.' });
  return out;
});

ipcMain.handle('ae-info', async (_e, game) => (game === 'deadlock'
  ? { footages: AE_DEADLOCK.footages, project: AE_DEADLOCK.project, exe: !!afterEffectsExe(), running: await afterEffectsRunning(),
    ready: fs.existsSync(AE_DEADLOCK.footages) && fs.existsSync(AE_DEADLOCK.loader) && (TEST || fs.existsSync(AE_DEADLOCK.project)) }
  : { footages: AE.footages, project: AE.project, exe: !!afterEffectsExe(), running: await afterEffectsRunning(),
    ready: fs.existsSync(AE.footages) && fs.existsSync(AE.abilityBar) }));
// What this PC has for Video mode (the Settings page and the Video tab's lock): Video renders into the Spotlight
// project, so it needs After Effects and that project. SKINSHOT_NO_AE=1 acts as a PC without them (for checks).
ipcMain.handle('app-status', () => {
  const none = process.env.SKINSHOT_NO_AE === '1';
  const exe = none ? null : afterEffectsExe();
  const template = !none && fs.existsSync(AE.project);
  return {
    version: app.getVersion(),
    ae: { found: !!exe, name: exe ? path.basename(path.dirname(path.dirname(exe))) : '' },
    template: { found: template, path: AE.project },
    ffmpeg: !!require('./encoder').findFfmpeg(),
    video: !!exe && template,
  };
});
// the gameplay recording for a Deadlock video (its path goes into skinshot.json; the file is not copied)
ipcMain.handle('ae-pick-clip', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Choose the gameplay recording', defaultPath: app.getPath('videos'),
    properties: ['openFile'], filters: [{ name: 'Videos', extensions: ['mp4', 'mov', 'mkv', 'avi'] }] });
  return r.canceled ? null : r.filePaths[0];
});
// The skin folder, Footages\<Skin>\:
//   <Skin>.aep     the skin's own project (After Effects saves it there after loading)
//   Videos\        Intro.mov, Outro.mov
//   Icons\         Q.png, W.png, E.png, R.png, Passive.png
//   SkinShot\      skinshot.json, the loader script and its log (the app's own files)
const SUB = { videos: 'Videos', icons: 'Icons', app: 'SkinShot' };
// makes the skin folder and its subfolders and returns it
ipcMain.handle('ae-prepare', (_e, skin, game) => {
  const name = safeName(skin);
  if (!name) throw new Error('The skin needs a name.');
  aeGame = game === 'deadlock' ? 'deadlock' : 'league';
  const footages = aeGame === 'deadlock' ? AE_DEADLOCK.footages : AE.footages;
  if (TEST) fs.mkdirSync(footages, { recursive: true });
  if (!fs.existsSync(footages)) throw new Error('The Footages folder was not found: ' + footages);
  aeDir = path.join(footages, name);
  for (const sub of Object.values(SUB)) if (aeGame !== 'deadlock' || sub !== SUB.icons) fs.mkdirSync(path.join(aeDir, sub), { recursive: true });
  return aeDir;
});
// "Icons/Q.png" or "SkinShot/skinshot.json": only into the skin folder's own subfolders
ipcMain.handle('ae-write', async (_e, name, data) => {
  if (!aeDir) throw new Error('Prepare the folder first.');
  const m = /^(Icons|SkinShot)[\\/]([^\\/]+\.(png|json))$/i.exec(String(name));
  if (!m) throw new Error('Only icons and the settings file are written here.');
  const file = path.join(aeDir, m[1], m[2]);
  await fs.promises.writeFile(file, typeof data === 'string' ? data : Buffer.from(data));
  return file;
});
// Files this app left loose in a skin folder before it had subfolders: the renders
// (talon_hero-rise_1920x1080.mov), the icons, skinshot.json, the loader and its log. Every send makes them
// again in their new places, so the old copies go.
function tidyOldLayout(dir) {
  const old = /^([a-z0-9]+_[a-z0-9-]+_\d{3,4}x\d{3,4}\.(mp4|mov)|[QWERP]\.png|skinshot\.json|Load into After Effects\.jsx|SkinShot log\.txt)$/i;
  for (const f of fs.readdirSync(dir)) if (old.test(f)) { try { fs.unlinkSync(path.join(dir, f)); } catch { /* in use: left as it is */ } }
}
// Writes a small loader into SkinShot\ and runs it in After Effects (see deliver), which starts After Effects
// when it is closed. The loader opens the Spotlight template unless it is already the open project, applies
// everything, saves the result as the skin's own project and writes "SkinShot log.txt" so the app can report it.
const LOG = 'SkinShot log.txt';
ipcMain.handle('ae-send', async () => {
  if (!aeDir) throw new Error('Prepare the folder first.');
  const runner = path.join(aeDir, SUB.app, 'Load into After Effects.jsx');
  const js = (p) => JSON.stringify(p.replace(/\\/g, '/'));
  try { fs.unlinkSync(path.join(aeDir, SUB.app, LOG)); } catch { /* none yet */ }
  if (aeGame === 'deadlock') fs.writeFileSync(runner, deadlockRunner(js));
  else tidyOldLayout(aeDir);
  if (aeGame !== 'deadlock') fs.writeFileSync(runner, [
    '// Written by Huss: opens the Spotlight template (unless it is already open), loads this skin into it',
    "// through the Ability Bar (videos, names, colours, icons) and saves it as the skin's own project.",
    '// To run it again by hand: File > Scripts > Run Script File, or "Load from SkinShot" in the Ability Bar panel.',
    '(function () {',
    `    var dir = new Folder(${js(aeDir)});`,
    `    var log = new File(dir.fsName + "/${SUB.app}/${LOG}");`,
    '    if (log.exists) return;   // already running or done (the app may knock more than once while After Effects starts)',
    '    log.encoding = "UTF-8"; if (log.open("w")) { log.write("working\\n"); log.close(); }',
    '    function done(ok, msg) {',
    `        var f = new File(dir.fsName + "/${SUB.app}/${LOG}");`,
    '        f.encoding = "UTF-8";',
    '        if (f.open("w")) { f.write((ok ? "ok" : "error") + "\\n" + msg); f.close(); }',
    '        if (!ok) alert("Huss\\n\\n" + msg);',
    '    }',
    '    try {',
    `        var project = new File(${js(AE.project)});`,
    '        var open = app.project && app.project.file && app.project.file.fsName.toLowerCase() === project.fsName.toLowerCase();',
    '        if (!open) {',
    '            if (!project.exists) { done(false, "The Spotlight project was not found:\\n" + project.fsName); return; }',
    "            // another skin's own project is saved first, so opening the template asks nothing and loses nothing",
    `            var foot = ${js(AE.footages.toLowerCase())};`,
    '            var cur = app.project && app.project.file;',
    '            if (cur && cur.fsName.replace(/\\\\/g, "/").toLowerCase().indexOf(foot + "/") === 0) app.project.save();',
    '            app.open(project);',
    '        }',
    '        $.global.ABILITYBAR_HEADLESS = true;',
    `        try { $.evalFile(new File(${js(AE.abilityBar)})); } finally { $.global.ABILITYBAR_HEADLESS = false; }`,
    '        var r = $.global.AbilityBar.loadSkinShot(dir);',
    '        done(r.ok, r.message);',
    '    } catch (e) { done(false, (e.message || String(e)) + (e.line ? " (line " + e.line + ")" : "")); }',
    '})();',
    '',
  ].join('\r\n'));
  const exe = afterEffectsExe();
  if (TEST || !exe) return { ran: false, folder: aeDir, exe: !!exe };
  const started = !(await afterEffectsRunning());
  deliver(exe, runner, path.join(aeDir, SUB.app, LOG), started);
  return { ran: true, started, folder: aeDir };
});
// The Deadlock runner: opens "Deadlock Source.aep" unless it is the open project (another Deadlock skin's own
// project is saved first), then loads the skin folder with ae\Deadlock Loader.jsx and writes the log.
function deadlockRunner(js) {
  return [
    '// Written by Huss: opens the Deadlock template (unless it is already open), loads this skin into it',
    "// (intro, gameplay recording, theme colour, names) and saves it as the skin's own project.",
    '// To run it again by hand: File > Scripts > Run Script File.',
    '(function () {',
    `    var dir = new Folder(${js(aeDir)});`,
    `    var log = new File(dir.fsName + "/${SUB.app}/${LOG}");`,
    '    if (log.exists) return;   // already running or done (the app may knock more than once while After Effects starts)',
    '    log.encoding = "UTF-8"; if (log.open("w")) { log.write("working\\n"); log.close(); }',
    '    function done(ok, msg) {',
    `        var f = new File(dir.fsName + "/${SUB.app}/${LOG}");`,
    '        f.encoding = "UTF-8";',
    '        if (f.open("w")) { f.write((ok ? "ok" : "error") + "\\n" + msg); f.close(); }',
    '        if (!ok) alert("Huss\\n\\n" + msg);',
    '    }',
    '    try {',
    `        var project = new File(${js(AE_DEADLOCK.project)});`,
    '        var open = app.project && app.project.file && app.project.file.fsName.toLowerCase() === project.fsName.toLowerCase();',
    '        if (!open) {',
    '            if (!project.exists) { done(false, "The Deadlock project was not found:\\n" + project.fsName); return; }',
    `            var foot = ${js(AE_DEADLOCK.footages.toLowerCase())};`,
    '            var cur = app.project && app.project.file;',
    '            if (cur && cur.fsName.replace(/\\\\/g, "/").toLowerCase().indexOf(foot + "/") === 0) app.project.save();',
    '            app.open(project);',
    '        }',
    `        $.evalFile(new File(${js(AE_DEADLOCK.loader)}));`,
    '        var r = $.global.SkinShotDeadlock.load(dir);',
    '        done(r.ok, r.message);',
    '    } catch (e) { done(false, (e.message || String(e)) + (e.line ? " (line " + e.line + ")" : "")); }',
    '})();',
    '',
  ].join('\r\n');
}
// The one-line script holds no double quotes: Windows passes those on as \" and After Effects then stops
// with "Syntax error at line 1". It loads a copy of the loader from a plain path in the temp folder, in
// single quotes (an apostrophe in that path, as in a user name, is written as \x27).
function deliver(exe, runner, log, startFirst) {
  const copy = path.join(app.getPath('temp'), 'SkinShot Studio', 'load-' + Date.now() + '.jsx');
  fs.mkdirSync(path.dirname(copy), { recursive: true });
  fs.copyFileSync(runner, copy);
  const script = `$.evalFile(new File('${copy.replace(/\\/g, '/').replace(/'/g, '\\x27')}'))`;
  const knock = () => require('child_process').spawn(exe, ['-s', script],
    { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  if (startFirst) require('child_process').spawn(exe, [], { detached: true, stdio: 'ignore' }).unref();
  const until = Date.now() + (startFirst ? 300000 : 60000);
  // knock only once the main window is up (a knock during the splash pops an error), then a few seconds more
  // for the start-up to settle; again every 8 s until the loader's log appears
  let readySince = 0;
  const tick = async () => {
    if (fs.existsSync(log) || Date.now() > until) { try { fs.unlinkSync(copy); } catch { /* in use or gone */ } return; }
    if (await afterEffectsReady()) {
      if (!readySince) readySince = Date.now();
      if (!startFirst || Date.now() - readySince >= 4000) { knock(); setTimeout(tick, 8000); return; }
    } else readySince = 0;
    setTimeout(tick, 1500);
  };
  setTimeout(tick, startFirst ? 3000 : 0);
}
// what After Effects said: { done: false } while it works, then { done: true, ok, message }
ipcMain.handle('ae-result', () => {
  try {
    const [status, ...rest] = fs.readFileSync(path.join(aeDir, SUB.app, LOG), 'utf8').split('\n');
    if (status.trim() === 'working') return { done: false, working: true };
    return { done: true, ok: status.trim() === 'ok', message: rest.join('\n').trim() };
  } catch { return { done: false }; }
});
// opens After Effects with the Spotlight project (only when the user asks for it)
ipcMain.handle('ae-open', () => {
  const exe = afterEffectsExe();
  if (!exe) throw new Error('After Effects was not found.');
  require('child_process').spawn(exe, [aeGame === 'deadlock' ? AE_DEADLOCK.project : AE.project], { detached: true, stdio: 'ignore' }).unref();
  return true;
});
ipcMain.handle('ae-show', () => { if (aeDir && fs.existsSync(aeDir)) shell.openPath(aeDir); });
// The thumbnail editor's PNG: Footages\<Skin Champion>\Thumbnail.png, the folder Send to After Effects uses too
// (a Deadlock skin's goes to the Deadlock template's Footages). An earlier one is kept as "Thumbnail (previous).png".
ipcMain.handle('thumb-save', async (_e, skin, game, data) => {
  const name = safeName(skin);
  if (!name) throw new Error('The thumbnail needs the skin and champion names.');
  const footages = game === 'deadlock' ? AE_DEADLOCK.footages : AE.footages;
  if (TEST && process.env.SKINSHOT_NO_AE !== '1') fs.mkdirSync(footages, { recursive: true });
  // a PC without the Spotlight project: the thumbnail is saved where the user picks
  if (!fs.existsSync(footages)) {
    if (TEST) { const f = path.join(app.getPath('temp'), name + ' Thumbnail.png'); await fs.promises.writeFile(f, Buffer.from(data)); return f; }
    const r = await dialog.showSaveDialog(win, { title: 'Save the thumbnail', defaultPath: path.join(lastSaveDir || app.getPath('pictures'), name + ' Thumbnail.png'), filters: [{ name: 'PNG picture', extensions: ['png'] }] });
    if (r.canceled || !r.filePath) return null;
    lastSaveDir = path.dirname(r.filePath);
    await fs.promises.writeFile(r.filePath, Buffer.from(data));
    return r.filePath;
  }
  const dir = path.join(footages, name);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'Thumbnail.png');
  if (fs.existsSync(file)) { try { fs.copyFileSync(file, path.join(dir, 'Thumbnail (previous).png')); } catch { /* in use: overwritten anyway */ } }
  await fs.promises.writeFile(file, Buffer.from(data));
  return file;
});

/* ---------- Deadlock live: HUD and camera controls for the running game (deadlocklive.js) ---------- */
const { createLive, LAUNCH } = require('./deadlocklive');
let liveWin = null;
const SHOW_HUD_KEY = 'Control+Alt+H';
const live = createLive({
  store: path.join(app.getPath('userData'), 'deadlock-live.json'),
  onState: (st) => {
    for (const w of [win, liveWin]) if (w && !w.isDestroyed()) w.webContents.send('live-state', st);
    // Ctrl+Alt+H shows the whole HUD again, even while the game has the focus (as in Shot Studio)
    if (st.connected && !globalShortcut.isRegistered(SHOW_HUD_KEY)) {
      const ok = globalShortcut.register(SHOW_HUD_KEY, () => live.call('showHud').then((r) => liveWin?.webContents.send('live-toast', r)));
      if (!ok) liveWin?.webContents.send('live-toast', { ok: false, message: 'Ctrl+Alt+H is taken by another app. Is Deadlock Shot Studio still open?' });
    } else if (!st.connected && globalShortcut.isRegistered(SHOW_HUD_KEY)) globalShortcut.unregister(SHOW_HUD_KEY);
  },
});
ipcMain.handle('live-call', (_e, name, ...args) => (live ? live.call(name, ...args) : { ok: false, message: 'Not available in tests.' }));
ipcMain.handle('live-copy-launch', () => { clipboard.writeText(LAUNCH); return true; });
ipcMain.handle('live-on-top', (_e, on) => { if (liveWin) liveWin.setAlwaysOnTop(!!on, 'floating'); return !!on; });
// the panel asks for exactly the height its content needs (it changes when the setup block goes), within the screen
ipcMain.handle('live-fit', (_e, height) => {
  if (!liveWin || liveWin.isDestroyed() || !(height > 0)) return false;
  const { screen } = require('electron');
  const area = screen.getDisplayMatching(liveWin.getBounds()).workArea;
  const [w] = liveWin.getContentSize();
  liveWin.setContentSize(w, Math.min(Math.ceil(height), area.height - 40));
  return true;
});
ipcMain.handle('live-open', () => {
  if (liveWin && !liveWin.isDestroyed()) { if (liveWin.isMinimized()) liveWin.restore(); liveWin.focus(); return true; }
  liveWin = new BrowserWindow({
    width: 360, height: 520, minWidth: 320, minHeight: 360,
    backgroundColor: '#17171a', title: 'Deadlock live', icon: path.join(__dirname, 'icon.ico'),
    autoHideMenuBar: true, alwaysOnTop: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  liveWin.setAlwaysOnTop(true, 'floating');
  liveWin.loadURL(homeUrl + 'live.html');
  liveWin.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
  liveWin.webContents.on('will-navigate', (e, url) => { if (!url.startsWith(homeUrl)) e.preventDefault(); });
  liveWin.webContents.on('before-input-event', (e, input) => { if (input.type === 'keyDown' && input.key === 'F12') liveWin.webContents.toggleDevTools(); });
  liveWin.on('closed', () => { liveWin = null; });
  return true;
});

/* ---------- updates ----------
   The installed app (not a copy run from its source folder) looks for a newer release on GitHub when it starts and
   every 4 hours, and downloads it quietly. The page shows "Restart to update"; if it is never clicked, the update
   is put in when the app closes. SKINSHOT_UPDATE_URL points it at another folder of releases (for testing). */
let update = { state: 'idle' };
let updater = null;
function sendUpdate(s) {
  update = s; win?.webContents.send('update-state', s);
  if (TEST) try { fs.appendFileSync(path.join(app.getPath('userData'), 'update.log'), JSON.stringify(s) + '\n'); } catch { /* */ }
}
function setupUpdates() {
  if (!process.env.SKINSHOT_UPDATE_URL && (TEST || !app.isPackaged)) return;
  try { ({ autoUpdater: updater } = require('electron-updater')); } catch { return; }
  updater.autoDownload = true;
  updater.autoInstallOnAppQuit = true;
  // Update the copy that is running, wherever the user installed it. Without this the
  // silent installer falls back to %LOCALAPPDATA%\Programs\Huss: a slow fresh install in
  // a second folder, and a new desktop shortcut every version.
  if (app.isPackaged) updater.installDirectory = path.dirname(process.execPath);
  if (process.env.SKINSHOT_UPDATE_URL) updater.setFeedURL({ provider: 'generic', url: process.env.SKINSHOT_UPDATE_URL });
  updater.on('update-available', (i) => sendUpdate({ state: 'downloading', version: i.version, percent: 0 }));
  updater.on('download-progress', (p) => sendUpdate({ ...update, state: 'downloading', percent: Math.round(p.percent) }));
  updater.on('update-downloaded', (i) => {
    sendUpdate({ state: 'ready', version: i.version });
    if (TEST && process.env.SKINSHOT_UPDATE_INSTALL) setTimeout(() => updater.quitAndInstall(true, true), 1500); // the update test clicks "Restart to update"
  });
  updater.on('error', (err) => { logCrash('update: ' + String(err?.message || err).split('\n')[0].slice(0, 300)); if (update.state !== 'ready') sendUpdate({ state: 'idle' }); });
  const check = () => updater.checkForUpdates().catch(() => { /* offline: try again later */ });
  setTimeout(check, 5000);
  setInterval(check, 4 * 3600 * 1000);
}
ipcMain.handle('update-state', () => update);
ipcMain.handle('update-install', () => { if (updater && update.state === 'ready') setImmediate(() => updater.quitAndInstall(true, true)); });

if (!TEST && !app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  app.whenReady().then(createWindow).then(setupUpdates);
}
app.on('window-all-closed', () => app.quit());
app.on('will-quit', () => { globalShortcut.unregisterAll(); live?.close(); require('./encoder').stopAll(); }); // no ffmpeg left running
