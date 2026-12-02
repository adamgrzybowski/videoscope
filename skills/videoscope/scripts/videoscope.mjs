#!/usr/bin/env node
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(import.meta.url);
const HERE = path.dirname(SCRIPT);
const ROOT = process.env.VIDEOSCOPE_HOME || path.join(os.tmpdir(), `videoscope-${userTag()}`);
const FFMPEG = process.env.VIDEOSCOPE_FFMPEG || 'ffmpeg';
const FFPROBE = process.env.VIDEOSCOPE_FFPROBE || 'ffprobe';
const CHUNK = 30;
const PNG_PREFIX = 'data:image/png;base64,';
const IDLE_LIMIT_MS = 6 * 60 * 60 * 1000;
const KEEP_SESSIONS_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_BODY = 60e6;
const EPS = 0.0005;
const BROWSER_CODECS = new Set(['h264', 'hevc', 'vp8', 'vp9', 'av1']);
const BROWSER_EXTS = new Set(['.mp4', '.m4v', '.mov', '.webm']);
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);
const INSTALL_FFMPEG = {
  darwin: 'brew install ffmpeg',
  win32: 'winget install ffmpeg',
  linux: 'sudo apt install ffmpeg (Debian/Ubuntu) or sudo dnf install ffmpeg (Fedora)',
}[process.platform] || 'see https://ffmpeg.org/download.html';

function userTag() {
  try {
    return String(process.getuid?.() ?? os.userInfo().username).replace(/[^\w-]/g, '') || 'user';
  } catch {
    return 'user';
  }
}

const children = new Set();

function run(cmd, args) {
  return new Promise((resolve) => {
    const out = [];
    const err = [];
    let child;
    try {
      child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (error) {
      resolve({ code: -1, stdout: '', stderr: String(error) });
      return;
    }
    children.add(child);
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    const done = (code, extra = '') => {
      children.delete(child);
      resolve({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') + extra });
    };
    child.on('error', (error) => done(-1, String(error.message || error)));
    child.on('close', (code) => done(code));
  });
}

function killChildren() {
  for (const child of children) {
    try {
      child.kill('SIGKILL');
    } catch {}
  }
}

function fail(message) {
  console.log(`STATUS: error\n${message}`);
  process.exit(1);
}

function sessionDir(id) {
  if (!/^[\w-]+$/.test(id || '')) fail(`Invalid session id: ${id}`);
  return path.join(ROOT, id);
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function fmtTime(t) {
  const ms = Math.round(t * 1000);
  const m = Math.floor(ms / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`;
}

const pad = (i) => String(i).padStart(6, '0');

function parseCompact(text) {
  return text.split('\n').filter((l) => l.trim()).map((l) => Object.fromEntries(l.trim().split('|').map((kv) => kv.split('='))));
}

// One entry per frame in presentation order, with its timestamp in seconds as ffmpeg sees it with -copyts.
async function listFrames(video) {
  const packets = await run(FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time,flags', '-of', 'compact=p=0', video]);
  if (packets.code !== 0) throw new Error(`ffprobe could not list frames:\n${packets.stderr.trim()}`);
  const frames = [];
  let complete = true;
  for (const p of parseCompact(packets.stdout)) {
    if ((p.flags || '').includes('D')) continue;
    const t = Number(p.pts_time);
    if (p.pts_time === 'N/A' || !Number.isFinite(t)) { complete = false; break; }
    frames.push({ t, key: (p.flags || '').includes('K') });
  }
  if (complete && frames.length) return { frames: frames.sort((a, b) => a.t - b.t), seekable: true };

  // AVI and MPEG-PS often leave packet timestamps out, so this decodes the stream to get them.
  // ffmpeg guesses those timestamps differently after a seek, so such files are always decoded from the start.
  const decoded = await run(FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'frame=best_effort_timestamp_time,key_frame', '-of', 'compact=p=0', video]);
  if (decoded.code !== 0) throw new Error(`ffprobe could not decode frames:\n${decoded.stderr.trim()}`);
  const out = [];
  for (const f of parseCompact(decoded.stdout)) {
    const t = Number(f.best_effort_timestamp_time);
    out.push({ t: Number.isFinite(t) ? t : (out.at(-1)?.t ?? 0), key: f.key_frame === '1' });
  }
  return { frames: out.sort((a, b) => a.t - b.t), seekable: false };
}

export async function probe(video) {
  const info = await run(FFPROBE, [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'format=start_time:stream=codec_name,width,height,pix_fmt:stream_tags=rotate:stream_side_data=rotation',
    '-of', 'json', video,
  ]);
  if (info.code !== 0) throw new Error(`ffprobe could not read the file:\n${info.stderr.trim()}`);
  const json = JSON.parse(info.stdout);
  const stream = json.streams?.[0];
  if (!stream) throw new Error('The file has no video stream.');

  const { frames, seekable } = await listFrames(video);
  if (frames.length === 0) throw new Error('Could not read any frames from the video.');
  const pts = frames.map((f) => f.t);
  const keys = frames.flatMap((f, i) => (f.key ? [i] : []));

  const formatStart = Number(json.format?.start_time);
  const start = Number.isFinite(formatStart) ? formatStart : pts[0];
  const rotation = Number(stream.side_data_list?.find((d) => d.rotation != null)?.rotation ?? stream.tags?.rotate ?? 0);
  const swap = Math.abs(rotation) % 180 === 90;
  const duration = pts.length > 1 ? pts[pts.length - 1] - pts[0] : 0;
  const ext = path.extname(video).toLowerCase();
  const pixOk = stream.codec_name !== 'h264' || /^yuvj?420p$/.test(stream.pix_fmt || '');

  return {
    codec: stream.codec_name,
    width: swap ? stream.height : stream.width,
    height: swap ? stream.width : stream.height,
    frameCount: pts.length,
    duration,
    fps: pts.length > 1 && duration > 0 ? (pts.length - 1) / duration : 0,
    times: pts.map((p) => +(p - pts[0]).toFixed(6)),
    pts,
    keys,
    start,
    seekable,
    browserPlayable: BROWSER_CODECS.has(stream.codec_name) && BROWSER_EXTS.has(ext) && pixOk,
  };
}

// Decodes frames first..first+count-1 into dir as <index>.<ext>.
// Frames are picked by timestamp, not by seek position, and the first one is checked,
// because some demuxers (MPEG-TS for one) land after the requested seek point.
export async function extract(meta, first, count, dir, ext, outArgs = [], filters = []) {
  const P = meta.pts[first];
  let from = first;
  while (from > 0 && meta.pts[from - 1] === P) from--;

  const tries = [];
  let k = meta.seekable ? meta.keys.length - 1 : -1;
  while (k >= 0 && meta.keys[k] > from) k--;
  for (; k >= 0 && tries.length < 2; k--) {
    const i = meta.keys[k];
    if (i === 0) break;
    tries.push(Math.max(0, meta.pts[i] - meta.start - EPS));
  }
  tries.push(null);

  let error = '';
  for (const ss of tries) {
    await fsp.rm(dir, { recursive: true, force: true });
    await fsp.mkdir(dir, { recursive: true });
    const r = await run(FFMPEG, [
      '-hide_banner', '-nostats', '-nostdin', '-loglevel', 'info',
      ...(ss == null ? [] : ['-ss', ss.toFixed(6)]), '-copyts', '-i', meta.video,
      '-map', '0:v:0', '-vf', [meta.seekable ? `select=gte(t\\,${(P - EPS).toFixed(6)})` : `select=gte(n\\,${from})`, 'showinfo', ...filters].join(','),
      '-frames:v', String(count + first - from), '-fps_mode', 'passthrough', ...outArgs,
      '-start_number', String(from), '-y', path.join(dir, `%06d.${ext}`),
    ]);
    const landed = /pts_time:\s*(-?[\d.]+)/.exec(r.stderr);
    if (r.code === 0 && landed && (!meta.seekable || Math.abs(Number(landed[1]) - P) < EPS)) return;
    error = r.code !== 0 ? r.stderr.split('\n').filter((l) => !/^\s|Parsed_showinfo|^Input|^Output|^Stream/.test(l)).slice(-5).join('\n') : `decoding started at ${landed?.[1] ?? 'nothing'} instead of ${P}`;
  }
  throw new Error(`Could not decode frame ${first}: ${error.trim()}`);
}

async function ffmpegVersionOk() {
  const r = await run(FFMPEG, ['-version']);
  if (r.code !== 0) return null;
  const m = /^ffmpeg version n?(\d+)\.(\d+)/m.exec(r.stdout);
  return !m || Number(m[1]) > 5 || (Number(m[1]) === 5 && Number(m[2]) >= 1);
}

async function cleanOldSessions() {
  let names = [];
  try {
    names = await fsp.readdir(ROOT);
  } catch {
    return;
  }
  for (const name of names) {
    const dir = path.join(ROOT, name);
    try {
      const stat = await fsp.stat(dir);
      const server = readJson(path.join(dir, 'server.json'));
      if (Date.now() - stat.mtimeMs > KEEP_SESSIONS_MS && !(server && isAlive(server.pid))) await fsp.rm(dir, { recursive: true, force: true });
    } catch {}
  }
}

async function cmdStart(args) {
  const opts = { host: '127.0.0.1', port: 0 };
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--port') opts.port = Number(args[++i]);
    else if (args[i] === '--host') opts.host = args[++i];
    else rest.push(args[i]);
  }
  if (rest.length !== 1) fail('Usage: videoscope.mjs start <video-path> [--port N] [--host H]');
  if (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535) fail(`Invalid port: ${opts.port}`);
  if (!opts.host) fail('Missing value for --host.');
  const video = path.resolve(rest[0]);
  if (!fs.existsSync(video) || !fs.statSync(video).isFile()) fail(`Video file not found: ${video}`);

  const versionOk = await ffmpegVersionOk();
  if (versionOk === null) fail(`${FFMPEG} was not found. Install ffmpeg 5.1 or newer (${INSTALL_FFMPEG}) and run this again, or set VIDEOSCOPE_FFMPEG to the full path of ${path.basename(FFMPEG)}.`);
  if (!versionOk) fail(`${FFMPEG} is too old. Install ffmpeg 5.1 or newer (${INSTALL_FFMPEG}).`);
  if ((await run(FFPROBE, ['-version'])).code !== 0) fail(`${FFPROBE} was not found. Install ffmpeg 5.1 or newer (${INSTALL_FFMPEG}) and run this again, or set VIDEOSCOPE_FFPROBE to the full path of ${path.basename(FFPROBE)}.`);

  let info;
  try {
    info = await probe(video);
  } catch (error) {
    fail(error.message);
  }

  await fsp.mkdir(ROOT, { recursive: true, mode: 0o700 });
  await cleanOldSessions();
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const id = `${stamp}-${crypto.randomBytes(3).toString('hex')}`;
  const token = crypto.randomBytes(16).toString('hex');
  const dir = sessionDir(id);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  await fsp.writeFile(path.join(dir, 'meta.json'), JSON.stringify({ id, token, video, name: path.basename(video), ...info, ...opts }), { mode: 0o600 });

  const log = fs.openSync(path.join(dir, 'server.log'), 'a');
  const child = spawn(process.execPath, [SCRIPT, 'serve', id], { detached: true, stdio: ['ignore', log, log], windowsHide: true });
  child.unref();

  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const server = readJson(path.join(dir, 'server.json'));
    if (server?.url) {
      const fps = info.fps ? `${info.fps.toFixed(2)} fps` : 'single frame';
      console.log([
        'STATUS: ready',
        `URL: ${server.url}`,
        `Session: ${id}`,
        `Video: ${video} (${info.width}x${info.height}, ${info.frameCount} frames, ${info.duration.toFixed(2)} s, ${fps})`,
        ...(LOOPBACK.has(opts.host) ? [] : ['', `Warning: the server listens on ${opts.host}, so anyone on the network who has the URL can open the review. Traffic is plain HTTP.`]),
        '',
        'Give the user the URL, then wait for the review with:',
        `node "${SCRIPT}" wait ${id}`,
      ].join('\n'));
      return;
    }
    if (child.exitCode !== null || !isAlive(child.pid)) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  const tail = fs.existsSync(path.join(dir, 'server.log')) ? fs.readFileSync(path.join(dir, 'server.log'), 'utf8').slice(-2000) : '';
  fail(`The review server did not start.\n${tail}`);
}

async function cmdWait(args) {
  let timeout = 540;
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--timeout') timeout = Number(args[++i]);
    else rest.push(args[i]);
  }
  if (rest.length !== 1) fail('Usage: videoscope.mjs wait <session-id> [--timeout SECONDS]');
  if (!Number.isFinite(timeout) || timeout < 0) fail('--timeout needs a number of seconds.');
  const dir = sessionDir(rest[0]);
  if (!fs.existsSync(dir)) fail(`Unknown session: ${rest[0]}`);
  const deadline = Date.now() + timeout * 1000;
  const partFile = (n) => path.join(dir, `part-${String(n).padStart(3, '0')}.md`);

  while (true) {
    const result = readJson(path.join(dir, 'result.json'));
    // Claiming with an exclusive create lets two waits run at once without printing a part twice.
    for (let n = 1; fs.existsSync(partFile(n)); n++) {
      try {
        fs.writeFileSync(`${partFile(n)}.claimed`, '', { flag: 'wx' });
      } catch {
        continue;
      }
      const last = result?.status === 'finished' && !fs.existsSync(partFile(n + 1));
      console.log([
        last ? 'STATUS: finished' : 'STATUS: submitted',
        last
          ? 'The user finished the review. This is the last part of it.'
          : 'The review is still open and more comments may follow. Start on these now and run the same wait command again to get the rest.',
        '',
        fs.readFileSync(partFile(n), 'utf8'),
      ].join('\n'));
      return;
    }
    if (result) {
      console.log(fs.readFileSync(path.join(dir, 'result.md'), 'utf8'));
      return;
    }
    const server = readJson(path.join(dir, 'server.json'));
    if (!server || !isAlive(server.pid)) {
      await new Promise((r) => setTimeout(r, 500));
      if (fs.existsSync(path.join(dir, 'result.json'))) continue;
      const tail = fs.existsSync(path.join(dir, 'server.log')) ? fs.readFileSync(path.join(dir, 'server.log'), 'utf8').slice(-2000) : '';
      fail(`The review server stopped without a result.\n${tail}`);
    }
    if (Date.now() > deadline) {
      console.log(`STATUS: waiting\nThe user has not sent anything new yet (${server.url}). Run the same wait command again.`);
      return;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

const RESULTS = {
  finished: (n) => `STATUS: finished\nThe user finished the review. No further comments. ${n} ${n === 1 ? 'comment was' : 'comments were'} sent in total.\n`,
  cancelled: () => 'STATUS: cancelled\nThe user closed the review. Comments not sent before closing are lost. Parts already delivered still apply.\n',
  expired: () => `STATUS: expired\nThe review page was left idle for ${IDLE_LIMIT_MS / 3600000} hours and the server stopped. Parts already delivered still apply.\n`,
  stopped: () => 'STATUS: stopped\nThe review was stopped with the stop command. Parts already delivered still apply.\n',
};

async function writeResult(dir, status, extra) {
  const write = async (name, text) => {
    await fsp.writeFile(path.join(dir, `${name}.tmp`), text);
    await fsp.rename(path.join(dir, `${name}.tmp`), path.join(dir, name));
  };
  await write('result.md', RESULTS[status](extra.comments?.length ?? 0));
  await write('result.json', JSON.stringify({ status, ...extra }, null, 2));
}

async function cmdStop(args) {
  const dir = sessionDir(args[0]);
  const server = readJson(path.join(dir, 'server.json'));
  const meta = readJson(path.join(dir, 'meta.json'));
  if (server?.url && meta?.token) {
    try {
      await fetch(new URL('api/stop', server.url), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(5000) });
      for (let i = 0; i < 40 && isAlive(server.pid); i++) await new Promise((r) => setTimeout(r, 100));
    } catch {}
  }
  // server.json is removed on a clean exit, so a leftover one belongs to a server that is stuck or crashed.
  if (fs.existsSync(path.join(dir, 'server.json')) && server && isAlive(server.pid)) {
    try {
      process.kill(server.pid);
    } catch {}
  }
  if (fs.existsSync(dir) && !fs.existsSync(path.join(dir, 'result.json'))) await writeResult(dir, 'stopped', {});
  console.log('STATUS: stopped');
}

// Runs the newest job first because the viewer only waits for the frame it is on now.
// Low priority jobs run when nothing else is queued.
function limiter(max) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= max || queue.length === 0) return;
    active++;
    const { fn, resolve, reject } = queue.pop();
    fn().then(resolve, reject).finally(() => {
      active--;
      next();
    });
  };
  return (fn, low = false) => new Promise((resolve, reject) => {
    if (low) queue.unshift({ fn, resolve, reject });
    else queue.push({ fn, resolve, reject });
    next();
  });
}

function cleanShapes(list) {
  const n = (v) => Math.round(Number(v) || 0);
  return (Array.isArray(list) ? list : []).slice(0, 200).map((s) => {
    if (s?.t === 'rect' || s?.t === 'ellipse') return { t: s.t, x: n(s.x), y: n(s.y), w: n(s.w), h: n(s.h) };
    if (s?.t === 'arrow') return { t: 'arrow', x1: n(s.x1), y1: n(s.y1), x2: n(s.x2), y2: n(s.y2) };
    if (s?.t === 'pen' && Array.isArray(s.pts) && s.pts.length) return { t: 'pen', pts: s.pts.slice(0, 5000).map((p) => [n(p?.[0]), n(p?.[1])]) };
    return null;
  }).filter(Boolean);
}

function describeShape(s) {
  if (s.t === 'arrow') return `arrow from (${s.x1}, ${s.y1}) pointing at (${s.x2}, ${s.y2})`;
  if (s.t === 'pen') {
    const xs = s.pts.map((p) => p[0]);
    const ys = s.pts.map((p) => p[1]);
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    return `freehand stroke inside x=${x} y=${y} width=${Math.max(...xs) - x} height=${Math.max(...ys) - y}`;
  }
  return `${s.t === 'rect' ? 'rectangle' : 'ellipse'} x=${s.x} y=${s.y} width=${s.w} height=${s.h}`;
}

const urlHost = (h) => (h.includes(':') ? `[${h}]` : h);

async function cmdServe([id]) {
  const dir = sessionDir(id);
  const meta = readJson(path.join(dir, 'meta.json'));
  if (!meta?.token) fail('Missing session metadata.');
  const N = meta.frameCount;
  const limit = limiter(Math.max(2, Math.min(4, os.cpus().length - 1)));
  const jobs = new Map();
  let playback = meta.browserPlayable ? 'original' : 'none';
  let proxyJob = null;
  let finished = false;
  let parts = 0;
  let sentNote = '';
  const sent = [];
  const numbers = new Map();
  let lastSeen = Date.now();
  let port = 0;

  function ensureChunk(k, kind, low = false) {
    const key = `${kind}:${k}`;
    if (jobs.has(key)) return jobs.get(key);
    const outDir = path.join(dir, kind);
    const first = k * CHUNK;
    const count = Math.min(CHUNK, N - first);
    const job = limit(async () => {
      const tmp = path.join(dir, 'tmp', `${kind}-${k}`);
      await fsp.mkdir(outDir, { recursive: true });
      await extract(meta, first, count, tmp, 'jpg', ['-q:v', kind === 'thumb' ? '5' : '2'], kind === 'thumb' ? ['scale=-2:180'] : []);
      // Each file moves in whole, so a frame that another chunk already serves is never seen half written.
      for (let i = first; i < first + count; i++) {
        await fsp.rename(path.join(tmp, `${pad(i)}.jpg`), path.join(outDir, `${pad(i)}.jpg`)).catch(() => {});
      }
      await fsp.rm(tmp, { recursive: true, force: true });
    }, low);
    jobs.set(key, job);
    job.then(() => jobs.delete(key), () => jobs.delete(key));
    return job;
  }

  const exporting = new Map();
  function exportPng(i) {
    const out = path.join(dir, 'frames', `frame-${pad(i)}.png`);
    if (fs.existsSync(out)) return Promise.resolve(out);
    if (exporting.has(i)) return exporting.get(i);
    const job = limit(async () => {
      const tmp = path.join(dir, 'tmp', `png-${i}`);
      await fsp.mkdir(path.dirname(out), { recursive: true });
      await extract(meta, i, 1, tmp, 'png');
      await fsp.rename(path.join(tmp, `${pad(i)}.png`), out);
      await fsp.rm(tmp, { recursive: true, force: true });
      return out;
    }).finally(() => exporting.delete(i));
    exporting.set(i, job);
    return job;
  }

  async function annotate(frameFile, overlayFile, out) {
    const r = await limit(() => run(FFMPEG, [
      '-v', 'error', '-nostdin', '-i', frameFile, '-f', 'png_pipe', '-i', overlayFile,
      '-filter_complex', '[1:v][0:v]scale2ref[o][f];[f][o]overlay=format=auto', '-frames:v', '1', '-y', out,
    ]));
    return r.code === 0 && fs.existsSync(out) ? out : null;
  }

  function startProxy() {
    if (proxyJob) return;
    playback = 'proxy-pending';
    const out = path.join(dir, 'proxy.mp4');
    proxyJob = run(FFMPEG, [
      '-v', 'error', '-nostdin', '-i', meta.video, '-map', '0:v:0', '-an',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p',
      '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-movflags', '+faststart', '-y', out,
    ]).then((r) => {
      playback = r.code === 0 ? 'proxy' : 'none';
      if (r.code !== 0 && !finished) console.error(`proxy failed: ${r.stderr}`);
    });
  }

  if (!meta.browserPlayable) startProxy();

  function pickFrames(c) {
    const marked = [];
    const len = c.end - c.start + 1;
    if (len <= 6) for (let i = c.start; i <= c.end; i++) marked.push(i);
    else for (let j = 0; j < 6; j++) marked.push(Math.round(c.start + (j * (len - 1)) / 5));
    const before = c.start > 0 ? c.start - 1 : null;
    const after = c.end < N - 1 ? c.end + 1 : null;
    return { marked: [...new Set(marked)], before, after };
  }

  const frameNo = (v) => Math.max(0, Math.min(N - 1, Math.round(v)));

  // Comments reach the agent in parts while the review stays open.
  // Each part is a file that the wait command prints once.
  // A comment id that was already sent is skipped, so a retried or repeated send never delivers it twice.
  async function writePart(body) {
    const seen = new Set();
    const comments = (Array.isArray(body?.comments) ? body.comments : [])
      .filter((c) => c && Number.isFinite(Number(c.start)) && Number.isFinite(Number(c.end)))
      .map((c) => ({ ...c, id: typeof c.id === 'string' && c.id && c.id.length <= 64 ? c.id : crypto.randomUUID() }))
      .filter((c) => !numbers.has(c.id) && !seen.has(c.id) && seen.add(c.id))
      .map((c) => ({
        id: c.id,
        start: frameNo(Math.min(Number(c.start), Number(c.end))),
        end: frameNo(Math.max(Number(c.start), Number(c.end))),
        text: String(c.text || '').trim(),
        shapes: cleanShapes(c.shapes),
        overlay: typeof c.overlay === 'string' && c.overlay.startsWith(PNG_PREFIX) ? c.overlay.slice(PNG_PREFIX.length) : null,
      }))
      .filter((c) => c.text || c.shapes.length)
      .sort((a, b) => a.start - b.start || a.end - b.end);
    const note = String(body?.note || '').trim();
    const newNote = note && note !== sentNote ? note : '';
    if (comments.length === 0 && !newNote) return 0;

    const number = parts + 1;
    const plan = comments.map((c, n) => ({ ...c, ...pickFrames(c), number: sent.length + n + 1 }));
    const all = new Set();
    for (const p of plan) for (const i of [...p.marked, p.before, p.after]) if (i != null) all.add(i);
    const files = new Map();
    await Promise.all([...all].map(async (i) => files.set(i, await exportPng(i))));
    const ref = (i) => `frame ${i} @ ${fmtTime(meta.times[i])}: ${files.get(i)}`;
    await Promise.all(plan.map(async (p) => {
      p.annotated = new Map();
      if (!p.shapes.length || !p.overlay) return;
      const overlayFile = path.join(dir, 'frames', `drawing-${p.number}.png`);
      await fsp.writeFile(overlayFile, Buffer.from(p.overlay, 'base64'));
      await Promise.all(p.marked.map(async (i) => {
        const out = await annotate(files.get(i), overlayFile, path.join(dir, 'frames', `frame-${pad(i)}-drawing-${p.number}.png`));
        if (out) p.annotated.set(i, out);
      }));
    }));

    const lines = [
      `# Videoscope review, part ${number}`,
      '',
      `Video: ${meta.video}`,
      `Format: ${meta.width}x${meta.height}, ${N} frames, ${meta.duration.toFixed(3)} s, ~${meta.fps.toFixed(2)} fps. Frame numbers are 0-based, times are relative to the first frame.`,
      'Images are full-resolution PNGs. Open them before acting on the comments, annotated ones first. Before/after frames are context for comparison.',
    ];
    if (plan.some((p) => p.shapes.length)) lines.push('When the user drew on a frame, open its annotated image first. It is the frame with the user\'s drawing on top and shows what the comment is about. The marked image is the same frame without the drawing, for the real pixels. Shape coordinates are frame pixels from the top-left corner.');
    if (newNote) lines.push('', '## General note', '', newNote);
    for (const p of plan) {
      const span = p.start === p.end
        ? `Frame ${p.start} @ ${fmtTime(meta.times[p.start])}`
        : `Frames ${p.start}-${p.end} @ ${fmtTime(meta.times[p.start])}-${fmtTime(meta.times[p.end])} (${p.end - p.start + 1} frames${p.end - p.start + 1 > 6 ? ', 6 sampled below' : ''})`;
      lines.push('', `## ${p.number}. ${span}`, '', p.text ? p.text.split('\n').map((l) => `> ${l}`).join('\n') : '> (no text, see the drawing)', '');
      if (p.shapes.length) lines.push(`The user drew on ${p.start === p.end ? 'this frame' : 'these frames'}: ${p.shapes.map(describeShape).join('; ')}.`, '');
      for (const i of p.marked) {
        if (p.annotated.has(i)) lines.push(`- annotated frame ${i} @ ${fmtTime(meta.times[i])} (with the user's drawing, open this first): ${p.annotated.get(i)}`);
        lines.push(`- marked ${ref(i)}${p.annotated.has(i) ? ' (without the drawing)' : ''}`);
      }
      if (p.before != null) lines.push(`- before ${ref(p.before)}`);
      if (p.after != null) lines.push(`- after ${ref(p.after)}`);
    }
    const file = path.join(dir, `part-${String(number).padStart(3, '0')}.md`);
    await fsp.writeFile(`${file}.tmp`, lines.join('\n') + '\n');
    await fsp.rename(`${file}.tmp`, file);
    parts = number;
    for (const p of plan) {
      const { overlay, marked, before, after, annotated, ...c } = p;
      sent.push(c);
      numbers.set(p.id, p.number);
    }
    if (newNote) sentNote = newNote;
    return comments.length;
  }

  function exit() {
    killChildren();
    try {
      fs.unlinkSync(path.join(dir, 'server.json'));
    } catch {}
    process.exit(0);
  }

  async function close(status) {
    if (finished) return;
    await writeResult(dir, status, { comments: sent, note: sentNote });
    finished = true;
    killChildren();
    setTimeout(exit, 1500);
  }

  // One send at a time keeps part numbers and comment numbers in order.
  let chain = Promise.resolve();
  const inOrder = (fn) => {
    const job = chain.then(fn);
    chain = job.catch(() => {});
    return job;
  };

  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    process.on(signal, () => {
      killChildren();
      inOrder(() => close('stopped')).finally(exit);
    });
  }

  function sendFile(req, res, file, type, cache = 'no-cache') {
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      res.writeHead(404).end();
      return;
    }
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (m && (m[1] || m[2])) {
      let start = m[1] ? Number(m[1]) : stat.size - Number(m[2]);
      let end = m[1] && m[2] ? Number(m[2]) : stat.size - 1;
      start = Math.max(0, start);
      end = Math.min(end, stat.size - 1);
      if (start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` }).end();
        return;
      }
      res.writeHead(206, {
        'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': cache,
        'Content-Range': `bytes ${start}-${end}/${stat.size}`, 'Content-Length': end - start + 1,
      });
      fs.createReadStream(file, { start, end }).pipe(res);
      return;
    }
    res.writeHead(200, { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Length': stat.size, 'Cache-Control': cache });
    fs.createReadStream(file).pipe(res);
  }

  const json = (res, code, body) => {
    res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  };

  const readBody = (req) => new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (d) => {
      size += d.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('The request is too large.'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(d);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(Object.assign(new Error('The request is not valid JSON.'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });

  // The token in the URL keeps other web pages from reading or driving the review.
  // The Host check blocks DNS rebinding, and the Origin check blocks cross-site posts.
  function rejected(req, token) {
    if (token !== meta.token) return 404;
    if (LOOPBACK.has(meta.host)) {
      const hosts = [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`];
      if (!hosts.includes(String(req.headers.host || '').toLowerCase())) return 403;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const origin = req.headers.origin;
      if (origin && origin !== `http://${req.headers.host}`) return 403;
      if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return 415;
    }
    return 0;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const [, token, ...rest] = url.pathname.split('/');
    const status = rejected(req, token);
    if (status) return res.writeHead(status).end();
    if (rest.length === 0) return res.writeHead(308, { Location: `/${meta.token}/` }).end();
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    const route = `/${rest.join('/')}`;
    if (route !== '/api/status') lastSeen = Date.now();
    try {
      if (req.method === 'GET' && route === '/') {
        sendFile(req, res, path.join(HERE, 'ui.html'), 'text/html; charset=utf-8');
      } else if (req.method === 'GET' && route === '/api/meta') {
        const { pts, keys, start, seekable, video, token: _, ...pub } = meta;
        json(res, 200, { ...pub, path: video, playback, finished, sent: sent.length });
      } else if (req.method === 'GET' && route === '/api/status') {
        json(res, 200, { playback, finished, sent: sent.length, numbers: Object.fromEntries(numbers), note: sentNote });
      } else if (req.method === 'GET' && route === '/api/frame') {
        const i = Number(url.searchParams.get('i'));
        const kind = url.searchParams.get('kind') === 'thumb' ? 'thumb' : 'full';
        if (!Number.isInteger(i) || i < 0 || i >= N) return json(res, 400, { error: 'bad frame index' });
        const file = path.join(dir, kind, `${pad(i)}.jpg`);
        const k = Math.floor(i / CHUNK);
        if (!fs.existsSync(file)) await ensureChunk(k, kind);
        for (const near of [k + 1, k - 1]) if (near >= 0 && near * CHUNK < N && !fs.existsSync(path.join(dir, kind, `${pad(near * CHUNK)}.jpg`))) ensureChunk(near, kind, true).catch(() => {});
        if (!fs.existsSync(file)) return json(res, 500, { error: `frame ${i} could not be decoded` });
        sendFile(req, res, file, 'image/jpeg', 'max-age=86400');
      } else if (req.method === 'GET' && route === '/video') {
        if (playback === 'original') {
          const type = path.extname(meta.video).toLowerCase() === '.webm' ? 'video/webm' : 'video/mp4';
          sendFile(req, res, meta.video, type);
        } else if (playback === 'proxy') {
          sendFile(req, res, path.join(dir, 'proxy.mp4'), 'video/mp4');
        } else {
          res.writeHead(404).end();
        }
      } else if (req.method === 'POST' && route === '/api/proxy') {
        if (playback === 'original' && !finished) startProxy();
        json(res, 200, { playback });
      } else if (req.method === 'POST' && (route === '/api/send' || route === '/api/finish')) {
        const body = await readBody(req);
        const last = route === '/api/finish';
        await inOrder(async () => {
          if (finished) return json(res, 409, { error: 'The review is already closed.' });
          const count = await writePart(body);
          if (last) await close('finished');
          const ids = Array.isArray(body?.comments) ? body.comments.map((c) => c?.id).filter((x) => numbers.has(x)) : [];
          json(res, 200, { ok: true, count, sent: sent.length, numbers: Object.fromEntries(ids.map((x) => [x, numbers.get(x)])), note: sentNote });
        });
      } else if (req.method === 'POST' && (route === '/api/cancel' || route === '/api/stop')) {
        await readBody(req);
        await inOrder(() => close(route === '/api/stop' ? 'stopped' : 'cancelled'));
        json(res, 200, { ok: true });
      } else {
        res.writeHead(404).end();
      }
    } catch (error) {
      console.error(error);
      if (!res.headersSent) json(res, error.status || 500, { error: String(error.message || error) });
    }
  });

  server.listen(meta.port || 0, meta.host || '127.0.0.1', () => {
    port = server.address().port;
    const host = meta.host === '0.0.0.0' || meta.host === '::' ? os.hostname() : meta.host;
    const url = `http://${urlHost(host)}:${port}/${meta.token}/`;
    fs.writeFileSync(path.join(dir, 'server.json'), JSON.stringify({ pid: process.pid, port, url }), { mode: 0o600 });
    console.log(`listening on port ${port}`);
  });
  server.on('error', (error) => {
    console.error(`server error: ${error.message}`);
    process.exit(1);
  });

  setInterval(() => {
    if (!finished && Date.now() - lastSeen > IDLE_LIMIT_MS) inOrder(() => close('expired'));
  }, 60000).unref();
}

const invokedDirectly = (() => {
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(SCRIPT);
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  const [cmd, ...args] = process.argv.slice(2);
  const commands = { start: cmdStart, wait: cmdWait, stop: cmdStop, serve: cmdServe };
  if (!commands[cmd]) {
    console.log('Usage: videoscope.mjs start <video> | wait <session> [--timeout S] | stop <session>');
    process.exit(cmd ? 1 : 0);
  }
  await commands[cmd](args);
}
