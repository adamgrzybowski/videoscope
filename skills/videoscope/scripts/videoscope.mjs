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
const ROOT = process.env.VIDEOSCOPE_HOME || path.join(os.tmpdir(), 'videoscope');
const FFMPEG = process.env.VIDEOSCOPE_FFMPEG || 'ffmpeg';
const FFPROBE = process.env.VIDEOSCOPE_FFPROBE || 'ffprobe';
const CHUNK = 30;
const PNG_PREFIX = 'data:image/png;base64,';
const IDLE_LIMIT_MS = 6 * 60 * 60 * 1000;
const BROWSER_CODECS = new Set(['h264', 'hevc', 'vp8', 'vp9', 'av1']);
const BROWSER_EXTS = new Set(['.mp4', '.m4v', '.mov', '.webm']);
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);
const INSTALL_FFMPEG = {
  darwin: 'brew install ffmpeg',
  win32: 'winget install ffmpeg',
  linux: 'sudo apt install ffmpeg (Debian/Ubuntu) or sudo dnf install ffmpeg (Fedora)',
}[process.platform] || 'see https://ffmpeg.org/download.html';

function run(cmd, args) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let child;
    try {
      child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (error) {
      resolve({ code: -1, stdout, stderr: String(error) });
      return;
    }
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (error) => resolve({ code: -1, stdout, stderr: String(error.message || error) }));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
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

async function probe(video) {
  const info = await run(FFPROBE, [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'format=start_time,duration,format_name:stream=codec_name,width,height,pix_fmt,avg_frame_rate:stream_tags=rotate:stream_side_data=rotation',
    '-of', 'json', video,
  ]);
  if (info.code !== 0) throw new Error(`ffprobe could not read the file:\n${info.stderr.trim()}`);
  const json = JSON.parse(info.stdout);
  const stream = json.streams?.[0];
  if (!stream) throw new Error('The file has no video stream.');

  const packets = await run(FFPROBE, [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'packet=pts_time,flags', '-of', 'csv=p=0', video,
  ]);
  if (packets.code !== 0) throw new Error(`ffprobe could not list frames:\n${packets.stderr.trim()}`);
  const pts = [];
  for (const line of packets.stdout.split('\n')) {
    const [t, flags = ''] = line.trim().split(',');
    if (!t || t === 'N/A' || flags.includes('D')) continue;
    const v = Number(t);
    if (Number.isFinite(v)) pts.push(v);
  }
  pts.sort((a, b) => a - b);
  if (pts.length === 0) throw new Error('Could not read frame timestamps from the video.');

  const formatStart = Number(json.format?.start_time);
  const base = Number.isFinite(formatStart) ? formatStart : pts[0];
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
    seek: pts.map((p) => +(p - base).toFixed(6)),
    browserPlayable: BROWSER_CODECS.has(stream.codec_name) && BROWSER_EXTS.has(ext) && pixOk,
  };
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
  const video = path.resolve(rest[0]);
  if (!fs.existsSync(video) || !fs.statSync(video).isFile()) fail(`Video file not found: ${video}`);

  if (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535) fail(`Invalid port: ${opts.port}`);

  for (const [bin, env] of [[FFMPEG, 'VIDEOSCOPE_FFMPEG'], [FFPROBE, 'VIDEOSCOPE_FFPROBE']]) {
    const r = await run(bin, ['-version']);
    if (r.code !== 0) fail(`${bin} was not found. Install ffmpeg 5.1 or newer (${INSTALL_FFMPEG}) and run this again, or set ${env} to the full path of ${path.basename(bin)}.`);
  }

  let info;
  try {
    info = await probe(video);
  } catch (error) {
    fail(error.message);
  }

  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const id = `${stamp}-${crypto.randomBytes(3).toString('hex')}`;
  const dir = sessionDir(id);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const token = crypto.randomBytes(16).toString('hex');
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
  const dir = sessionDir(rest[0]);
  if (!fs.existsSync(dir)) fail(`Unknown session: ${rest[0]}`);
  const deadline = Date.now() + timeout * 1000;
  const cursorFile = path.join(dir, 'delivered');
  const partFile = (n) => path.join(dir, `part-${String(n).padStart(3, '0')}.md`);

  while (true) {
    const delivered = Number(fs.existsSync(cursorFile) ? fs.readFileSync(cursorFile, 'utf8') : 0) || 0;
    const result = readJson(path.join(dir, 'result.json'));
    if (fs.existsSync(partFile(delivered + 1))) {
      const last = result?.status === 'finished' && !fs.existsSync(partFile(delivered + 2));
      fs.writeFileSync(cursorFile, String(delivered + 1));
      console.log([
        last ? 'STATUS: finished' : 'STATUS: submitted',
        last
          ? 'The user finished the review. This is the last part of it.'
          : 'The review is still open and more comments may follow. Start on these now and run the same wait command again to get the rest.',
        '',
        fs.readFileSync(partFile(delivered + 1), 'utf8'),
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

function cmdStop(args) {
  const dir = sessionDir(args[0]);
  const server = readJson(path.join(dir, 'server.json'));
  if (server && isAlive(server.pid)) process.kill(server.pid);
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

async function cmdServe([id]) {
  const dir = sessionDir(id);
  const meta = readJson(path.join(dir, 'meta.json'));
  if (!meta) fail('Missing session metadata.');
  const N = meta.frameCount;
  const limit = limiter(Math.max(2, Math.min(4, os.cpus().length - 1)));
  const jobs = new Map();
  let playback = meta.browserPlayable ? 'original' : 'none';
  let proxyJob = null;
  let finished = false;
  let parts = 0;
  let sentNote = '';
  const sent = [];
  let lastSeen = Date.now();

  const seekArgs = (i) => (i <= 0 ? [] : ['-ss', ((meta.seek[i - 1] + meta.seek[i]) / 2).toFixed(6)]);

  function ensureChunk(k, kind, low = false) {
    const key = `${kind}:${k}`;
    if (jobs.has(key)) return jobs.get(key);
    const outDir = path.join(dir, kind);
    const first = k * CHUNK;
    const count = Math.min(CHUNK, N - first);
    const job = limit(async () => {
      await fsp.mkdir(outDir, { recursive: true });
      const r = await run(FFMPEG, [
        '-v', 'error', '-nostdin', ...seekArgs(first), '-i', meta.video,
        '-map', '0:v:0', '-frames:v', String(count), '-fps_mode', 'passthrough',
        ...(kind === 'thumb' ? ['-vf', 'scale=-2:180'] : []),
        '-q:v', kind === 'thumb' ? '5' : '2', '-start_number', String(first), '-y',
        path.join(outDir, '%06d.jpg'),
      ]);
      if (r.code !== 0) throw new Error(r.stderr.trim() || 'ffmpeg failed');
    }, low);
    jobs.set(key, job);
    job.catch(() => jobs.delete(key));
    return job;
  }

  async function exportPng(i) {
    const out = path.join(dir, 'frames', `frame-${pad(i)}.png`);
    if (fs.existsSync(out)) return out;
    await fsp.mkdir(path.dirname(out), { recursive: true });
    const r = await limit(() => run(FFMPEG, [
      '-v', 'error', '-nostdin', ...seekArgs(i), '-i', meta.video,
      '-map', '0:v:0', '-frames:v', '1', '-fps_mode', 'passthrough', '-y', out,
    ]));
    if (r.code !== 0 || !fs.existsSync(out)) throw new Error(`Could not export frame ${i}: ${r.stderr.trim()}`);
    return out;
  }

  async function annotate(frameFile, overlayFile, out) {
    const r = await limit(() => run(FFMPEG, [
      '-v', 'error', '-nostdin', '-i', frameFile, '-i', overlayFile,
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
      if (r.code !== 0) console.error(`proxy failed: ${r.stderr}`);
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

  // Comments reach the agent in parts while the review stays open.
  // Each part is a file that the wait command prints once.
  async function writePart(body) {
    const comments = (body?.comments || [])
      .map((c) => ({
        start: Math.max(0, Math.min(N - 1, Math.round(Math.min(c.start, c.end)))),
        end: Math.max(0, Math.min(N - 1, Math.round(Math.max(c.start, c.end)))),
        text: String(c.text || '').trim(),
        shapes: cleanShapes(c.shapes),
        overlay: typeof c.overlay === 'string' && c.overlay.startsWith(PNG_PREFIX) ? c.overlay.slice(PNG_PREFIX.length) : null,
      }))
      .sort((a, b) => a.start - b.start || a.end - b.end);
    const note = String(body?.note || '').trim();
    const newNote = note && note !== sentNote ? note : '';
    if (comments.length === 0 && !newNote) return 0;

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

    parts++;
    const lines = [
      `# Videoscope review, part ${parts}`,
      '',
      `Video: ${meta.video}`,
      `Format: ${meta.width}x${meta.height}, ${N} frames, ${meta.duration.toFixed(3)} s, ~${meta.fps.toFixed(2)} fps. Frame numbers are 0-based, times are relative to the first frame.`,
      'Images are full-resolution PNGs. Look at every marked image before acting on the comments. Before/after frames are context for comparison.',
    ];
    if (plan.some((p) => p.shapes.length)) lines.push('Annotated images are the marked frame with the user\'s drawing on top. They show where to look. Use the marked image for the real pixels. Shape coordinates are frame pixels from the top-left corner.');
    if (newNote) lines.push('', '## General note', '', newNote);
    for (const p of plan) {
      const span = p.start === p.end
        ? `Frame ${p.start} @ ${fmtTime(meta.times[p.start])}`
        : `Frames ${p.start}-${p.end} @ ${fmtTime(meta.times[p.start])}-${fmtTime(meta.times[p.end])} (${p.end - p.start + 1} frames${p.end - p.start + 1 > 6 ? ', 6 sampled below' : ''})`;
      lines.push('', `## ${p.number}. ${span}`, '', p.text ? p.text.split('\n').map((l) => `> ${l}`).join('\n') : p.shapes.length ? '> (no text, see the drawing)' : '> (no comment)', '');
      if (p.shapes.length) lines.push(`The user drew on ${p.start === p.end ? 'this frame' : 'these frames'}: ${p.shapes.map(describeShape).join('; ')}.`, '');
      for (const i of p.marked) {
        lines.push(`- marked ${ref(i)}`);
        if (p.annotated.has(i)) lines.push(`- annotated frame ${i}: ${p.annotated.get(i)}`);
      }
      if (p.before != null) lines.push(`- before ${ref(p.before)}`);
      if (p.after != null) lines.push(`- after ${ref(p.after)}`);
    }
    const file = path.join(dir, `part-${String(parts).padStart(3, '0')}.md`);
    await fsp.writeFile(`${file}.tmp`, lines.join('\n') + '\n');
    await fsp.rename(`${file}.tmp`, file);
    sent.push(...comments.map(({ overlay, ...c }) => c));
    if (newNote) sentNote = newNote;
    return comments.length;
  }

  async function close(status) {
    if (finished) return;
    finished = true;
    const md = {
      finished: `STATUS: finished\nThe user finished the review. No further comments. ${sent.length} ${sent.length === 1 ? 'comment was' : 'comments were'} sent in total.\n`,
      cancelled: 'STATUS: cancelled\nThe user closed the review without sending it.\n',
      expired: `STATUS: expired\nThe review page was left idle for ${IDLE_LIMIT_MS / 3600000} hours and the server stopped.\n`,
    }[status];
    await fsp.writeFile(path.join(dir, 'result.md'), md);
    await fsp.writeFile(path.join(dir, 'result.json'), JSON.stringify({ status, comments: sent, note: sentNote }, null, 2));
    setTimeout(() => process.exit(0), 1500);
  }

  // One send at a time keeps part numbers and comment numbers in order.
  let chain = Promise.resolve();
  const inOrder = (fn) => {
    const run = chain.then(fn);
    chain = run.catch(() => {});
    return run;
  };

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
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  const readBody = (req) => new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (d) => {
      data += d;
      if (data.length > 60e6) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(data || '{}'));
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
  });

  const prefix = `/${meta.token}/`;
  const local = LOOPBACK.has(meta.host);
  let allowedHosts = new Set();

  // The token in the URL path keeps other web pages and other local users out.
  // The Host and Origin checks add a second layer against DNS rebinding and cross-site requests.
  function rejected(req, url) {
    if (!meta.token || !(url.pathname + '/').startsWith(prefix)) return 404;
    if (local && !allowedHosts.has(req.headers.host)) return 403;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const origin = req.headers.origin;
      if (origin && origin !== `http://${req.headers.host}`) return 403;
      if (!/^application\/json\b/.test(req.headers['content-type'] || '')) return 415;
    }
    return 0;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const status = rejected(req, url);
    if (status) return res.writeHead(status).end();
    if (url.pathname === prefix.slice(0, -1)) return res.writeHead(308, { Location: prefix }).end();
    lastSeen = Date.now();
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    const route = url.pathname.slice(prefix.length - 1);
    try {
      if (req.method === 'GET' && route === '/') {
        sendFile(req, res, path.join(HERE, 'ui.html'), 'text/html; charset=utf-8');
      } else if (req.method === 'GET' && route === '/api/meta') {
        const { seek, video, token, ...pub } = meta;
        json(res, 200, { ...pub, path: video, playback, finished, sent: sent.length });
      } else if (req.method === 'GET' && route === '/api/frame') {
        const i = Number(url.searchParams.get('i'));
        const kind = url.searchParams.get('kind') === 'thumb' ? 'thumb' : 'full';
        if (!Number.isInteger(i) || i < 0 || i >= N) return json(res, 400, { error: 'bad frame index' });
        const file = path.join(dir, kind, `${pad(i)}.jpg`);
        const k = Math.floor(i / CHUNK);
        // A chunk that is still being written has files that are not complete yet.
        if (jobs.has(`${kind}:${k}`) || !fs.existsSync(file)) await ensureChunk(k, kind);
        for (const near of [k + 1, k - 1]) if (near >= 0 && near * CHUNK < N) ensureChunk(near, kind, true).catch(() => {});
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
        if (playback === 'original') startProxy();
        json(res, 200, { playback });
      } else if (req.method === 'POST' && (route === '/api/send' || route === '/api/finish')) {
        const body = await readBody(req);
        const last = route === '/api/finish';
        await inOrder(async () => {
          if (finished) return json(res, 409, { error: 'The review is already closed.' });
          const count = await writePart(body);
          if (last) await close('finished');
          json(res, 200, { ok: true, count, sent: sent.length });
        });
      } else if (req.method === 'POST' && route === '/api/cancel') {
        await inOrder(() => close('cancelled'));
        json(res, 200, { ok: true });
      } else {
        res.writeHead(404).end();
      }
    } catch (error) {
      console.error(error);
      if (!res.headersSent) json(res, 500, { error: String(error.message || error) });
    }
  });

  server.listen(meta.port || 0, meta.host || '127.0.0.1', () => {
    const { port } = server.address();
    allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
    const host = meta.host === '0.0.0.0' || meta.host === '::' ? os.hostname() : meta.host.includes(':') ? `[${meta.host}]` : meta.host;
    const url = `http://${host}:${port}${prefix}`;
    fs.writeFileSync(path.join(dir, 'server.json'), JSON.stringify({ pid: process.pid, port, url }));
    console.log(`listening on ${url}`);
  });
  server.on('error', (error) => {
    console.error(`server error: ${error.message}`);
    process.exit(1);
  });

  setInterval(() => {
    if (!finished && Date.now() - lastSeen > IDLE_LIMIT_MS) inOrder(() => close('expired'));
  }, 60000).unref();
}

const [cmd, ...args] = process.argv.slice(2);
const commands = { start: cmdStart, wait: cmdWait, stop: cmdStop, serve: cmdServe };
if (!commands[cmd]) {
  console.log('Usage: videoscope.mjs start <video> | wait <session> [--timeout S] | stop <session>');
  process.exit(cmd ? 1 : 0);
}
await commands[cmd](args);
