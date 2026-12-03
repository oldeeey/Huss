// Turns rendered frames into a video file by piping them to ffmpeg.
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

let ffmpegPath;
/** Full path of ffmpeg, or null when it is not installed. */
function findFfmpeg() {
  if (ffmpegPath !== undefined) return ffmpegPath;
  const tries = [process.env.SKINSHOT_FFMPEG, 'ffmpeg'];
  const local = process.env.LOCALAPPDATA;
  if (local) tries.push(path.join(local, 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe'));
  tries.push('C:\\ffmpeg\\bin\\ffmpeg.exe', 'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe');
  ffmpegPath = null;
  for (const t of tries) {
    if (!t) continue;
    try {
      const r = spawnSync(t, ['-version'], { windowsHide: true, timeout: 8000 });
      if (r.status === 0) { ffmpegPath = t; break; }
    } catch { /* try the next place */ }
  }
  return ffmpegPath;
}

const FORMATS = {
  // H.264, visually lossless, plays everywhere
  mp4: { ext: '.mp4', args: ['-vf', 'premultiply=inplace=1,vflip,scale=out_color_matrix=bt709:out_range=tv,format=yuv420p', '-c:v', 'libx264', '-preset', 'slow', '-crf', '14',
    '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-movflags', '+faststart'] },
  // ProRes 4444 keeps the transparency for editing apps
  mov: { ext: '.mov', args: ['-vf', 'vflip', '-c:v', 'prores_ks', '-profile:v', '4444', '-pix_fmt', 'yuva444p10le', '-vendor', 'apl0', '-qscale:v', '9'] },
  // ProRes 422 for After Effects: every frame stands alone, so scrubbing and previews stay light (MP4 makes AE decode whole groups)
  edit: { ext: '.mov', args: ['-vf', 'premultiply=inplace=1,vflip,scale=out_color_matrix=bt709:out_range=tv,format=yuv422p10le', '-c:v', 'prores_ks', '-profile:v', '2', '-vendor', 'apl0',
    '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709'] },
};

const jobs = new Map();
let nextId = 1;

/*
 * A video is written in pieces of SEG frames, each its own small file, and joined at the end without being encoded
 * again. A list of the finished pieces is kept next to them, so when the app (or the PC) stops mid-export, the same
 * export started again keeps them and only renders what is missing. `key` says what is being rendered (the page
 * hashes every setting that changes the picture); a different key starts over.
 */
const SEG = 120;
const RESUME_ROOT = path.join(process.env.LOCALAPPDATA || require('os').tmpdir(), 'SkinShot Studio', 'resume');
const hashOf = (s) => require('crypto').createHash('sha1').update(String(s)).digest('hex').slice(0, 16);
// pieces nobody came back for within a week are dropped
try {
  for (const d of fs.readdirSync(RESUME_ROOT)) {
    const p = path.join(RESUME_ROOT, d);
    if (Date.now() - fs.statSync(p).mtimeMs > 7 * 864e5) fs.rmSync(p, { recursive: true, force: true });
  }
} catch { /* none yet */ }
const segFile = (job, i) => path.join(job.dir, 'seg_' + String(i).padStart(5, '0') + job.ext);

/** Start an encode. Frames are raw RGBA, bottom row first (as the GPU hands them back). Returns the job with
 *  `resumeFrom`: the first frame still needed (0 unless an earlier run of the same export left pieces). */
function startVideo({ width, height, fps, format, file, key = '' }) {
  const ff = findFfmpeg();
  if (!ff) throw new Error('ffmpeg was not found on this PC. Install it (for example: winget install ffmpeg) and start the app again.');
  const f = FORMATS[format];
  if (!f) throw new Error('Unknown video format ' + format);
  width |= 0; height |= 0; fps = Number(fps);
  if (!(width >= 16 && width <= 8192 && height >= 16 && height <= 8192) || width % 2 || height % 2) throw new Error('Video size must be even and at most 8192 px.');
  if (!(fps >= 1 && fps <= 240)) throw new Error('Unsupported frame rate.');
  const full = [key, file, format, width, height, fps].join('|');
  const dir = path.join(RESUME_ROOT, hashOf(file.toLowerCase()));
  // the same file still being written by an earlier run (its page crashed): that run stops first
  for (const [id, j] of jobs) if (j.dir === dir) { jobs.delete(id); j.proc?.kill(); }
  let segments = 0;
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dir, 'pieces.json'), 'utf8'));
    if (key && m.key === full) while (segments < m.segments && fs.existsSync(path.join(dir, 'seg_' + String(segments).padStart(5, '0') + f.ext))) segments++;
  } catch { /* nothing to pick up */ }
  if (!segments) fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const job = {
    id: String(nextId++), file, dir, key: full, ext: f.ext, format, ff, args: f.args, width, height, fps,
    frameBytes: width * height * 4, seg: segments, segFrames: 0, frames: segments * SEG, resumeFrom: segments * SEG,
    proc: null, done: null, log: '', error: null, started: Date.now(), touched: 0,
  };
  jobs.set(job.id, job);
  return job;
}

function openSegment(job) {
  const args = ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${job.width}x${job.height}`, '-r', String(job.fps), '-i', 'pipe:0',
    ...job.args.filter((a, i, all) => a !== '+faststart' && all[i + 1] !== '+faststart'), segFile(job, job.seg)];
  const proc = spawn(job.ff, args, { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
  job.proc = proc; job.error = null; job.segFrames = 0;
  proc.stderr.on('data', (d) => { job.log = (job.log + d).slice(-4000); });
  proc.stdin.on('error', (err) => { job.error = job.error || err; });
  job.done = new Promise((resolve) => {
    proc.on('error', (err) => { job.error = job.error || err; resolve(-1); });
    proc.on('close', (code) => resolve(code));
  });
}
async function closeSegment(job) {
  const proc = job.proc;
  if (!proc) return;
  job.proc = null;
  proc.stdin.end();
  const code = await job.done;
  if (code !== 0) throw new Error('The video could not be written: ' + (job.log.trim() || 'ffmpeg exited with code ' + code));
  job.seg++;
  fs.writeFileSync(path.join(job.dir, 'pieces.json'), JSON.stringify({ key: job.key, file: job.file, segments: job.seg, frames: job.frames }));
}

async function addFrame(id, data) {
  const job = jobs.get(id);
  if (!job) throw new Error('That video export is no longer running.');
  if (job.error) throw new Error('The video encoder stopped: ' + (job.log.trim() || job.error.message));
  if (data.length !== job.frameBytes) throw new Error('A frame of the wrong size was sent.');
  if (!job.proc) openSegment(job);
  // respect back-pressure so frames never pile up in memory; if ffmpeg dies meanwhile (disk full, bad output) its
  // pipe never drains: the wait ends with the encoder instead of hanging the export for good
  job.touched = Date.now();
  const proc = job.proc;
  if (!proc.stdin.write(data)) {
    const stdin = proc.stdin;
    let drained;
    await Promise.race([new Promise((resolve) => { drained = resolve; stdin.once('drain', resolve); }), job.done]);
    stdin.off('drain', drained);
    if (job.error || proc.exitCode !== null) throw new Error('The video encoder stopped: ' + (job.log.trim() || job.error?.message || 'ffmpeg exited'));
  }
  job.frames++;
  if (++job.segFrames >= SEG) await closeSegment(job);
}
// an export whose page went away (reloaded, crashed) leaves its ffmpeg waiting: stopped after 2 idle minutes. The
// finished pieces stay, so exporting it again carries on from there.
setInterval(() => {
  for (const [id, job] of jobs) if (Date.now() - (job.touched || job.started) > 120000) { jobs.delete(id); job.proc?.kill(); }
}, 30000).unref();
/** Stops every running encode (the app quits, or its page crashed). Finished pieces are kept for a later run. */
function stopAll() { for (const [id, job] of jobs) { jobs.delete(id); job.proc?.kill(); } }

async function endVideo(id, cancel = false) {
  const job = jobs.get(id);
  if (!job) throw new Error('That video export is no longer running.');
  jobs.delete(id);
  if (cancel) {
    job.proc?.kill();
    if (job.done) await job.done;
    fs.rmSync(job.dir, { recursive: true, force: true });
    return { cancelled: true };
  }
  if (job.proc) await closeSegment(job);
  if (!job.seg) throw new Error('No frames were rendered.');
  // the pieces joined into the file as they are (no second encode)
  const list = path.join(job.dir, 'pieces.txt');
  fs.writeFileSync(list, Array.from({ length: job.seg }, (_, i) => `file '${segFile(job, i).replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n'));
  const args = ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', ...(job.ext === '.mp4' ? ['-movflags', '+faststart'] : []), job.file];
  const r = await new Promise((resolve) => {
    let log = '';
    const p = spawn(job.ff, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    p.stderr.on('data', (d) => { log = (log + d).slice(-4000); });
    p.on('error', (e) => resolve({ code: -1, log: e.message }));
    p.on('close', (code) => resolve({ code, log }));
  });
  if (r.code !== 0) throw new Error('The video pieces could not be joined: ' + (r.log.trim() || 'ffmpeg exited with code ' + r.code));
  fs.rmSync(job.dir, { recursive: true, force: true });
  return { path: job.file, frames: job.frames, resumedFrom: job.resumeFrom };
}

module.exports = { findFfmpeg, startVideo, addFrame, endVideo, stopAll, FORMATS };
