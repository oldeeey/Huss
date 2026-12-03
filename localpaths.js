// Where this PC keeps the After Effects templates (Spotlight Template, Deadlock Template, Tools\Ability Bar).
// Read from %APPDATA%\SkinShot Studio\paths.json, e.g. { "templates": "D:\\Work\\Templates" }, so no one's own
// folders are written into the app. Without that file the templates are looked for in
// %APPDATA%\SkinShot Studio\Templates; when they are not there, Video mode and Send to After Effects stay hidden.
const fs = require('fs');
const path = require('path');
const os = require('os');

const HOME = path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'SkinShot Studio');
let saved = {};
try { saved = JSON.parse(fs.readFileSync(path.join(HOME, 'paths.json'), 'utf8')) || {}; } catch { /* no file: the defaults */ }

const TEMPLATES = process.env.SKINSHOT_TEMPLATES || saved.templates || path.join(HOME, 'Templates');

module.exports = { TEMPLATES, PATHS_FILE: path.join(HOME, 'paths.json') };
