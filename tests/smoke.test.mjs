import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const SCRIPT = fileURLToPath(new URL('../skills/videoscope/scripts/videoscope.mjs', import.meta.url));
const FFMPEG = process.env.VIDEOSCOPE_FFMPEG || 'ffmpeg';
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'videoscope-test-'));
const env = { ...process.env, VIDEOSCOPE_HOME: home };

const cli = async (...args) => {
  try {
    const { stdout } = await run(process.execPath, [SCRIPT, ...args], { env, timeout: 60000 });
    return stdout;
  } catch (error) {
    return error.stdout || String(error);
  }
};

let session;
let url;

before(async () => {
  const video = path.join(home, 'clip.mp4');
  await run(FFMPEG, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=30:duration=1', '-pix_fmt', 'yuv420p', '-y', video]);
  const out = await cli('start', video);
  assert.match(out, /^STATUS: ready/, out);
  url = /^URL: (.+)$/m.exec(out)[1];
  session = /^Session: (.+)$/m.exec(out)[1];
});

after(async () => {
  if (session) await cli('stop', session);
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
});

const post = (route, body, headers = { 'Content-Type': 'application/json' }) =>
  fetch(new URL(route, url), { method: 'POST', headers, body: JSON.stringify(body) });

test('serves the UI and metadata under the token path', async () => {
  const page = await fetch(url);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<html/i);
  const meta = await (await fetch(new URL('api/meta', url))).json();
  assert.equal(meta.frameCount, 30);
  assert.equal(meta.token, undefined);
  const frame = await fetch(new URL('api/frame?i=5&kind=full', url));
  assert.equal(frame.status, 200);
  assert.equal(frame.headers.get('content-type'), 'image/jpeg');
});

test('rejects requests without the token, from other hosts, or as simple cross-site posts', async () => {
  const { origin } = new URL(url);
  assert.equal((await fetch(`${origin}/`)).status, 404);
  assert.equal((await fetch(`${origin}/api/meta`)).status, 404);
  assert.equal((await post('api/cancel', {}, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await post('api/cancel', {}, { 'Content-Type': 'application/json', Origin: 'http://evil.example' })).status, 403);
  const http = await import('node:http');
  const status = await new Promise((resolve, reject) => {
    const u = new URL(url);
    http.get({ host: u.hostname, port: u.port, path: u.pathname, headers: { Host: `evil.example:${u.port}` } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    }).on('error', reject);
  });
  assert.equal(status, 403);
});

test('delivers a sent part and then the finished review', async () => {
  const sent = await post('api/send', { comments: [{ start: 3, end: 4, text: 'glitch here' }], note: '' });
  assert.equal(sent.status, 200);
  const part = await cli('wait', session, '--timeout', '30');
  assert.match(part, /^STATUS: submitted/);
  assert.match(part, /glitch here/);
  const pngs = [...part.matchAll(/: (\S+\.png)$/gm)].map((m) => m[1]);
  assert.ok(pngs.length >= 4, part);
  for (const file of pngs) assert.ok(fs.existsSync(file), file);

  const finished = await post('api/finish', { comments: [{ start: 10, end: 10, text: 'last one' }], note: 'overall fine' });
  assert.equal(finished.status, 200);
  const last = await cli('wait', session, '--timeout', '30');
  assert.match(last, /^STATUS: finished/);
  assert.match(last, /## 2\. Frame 10/);
  assert.match(last, /overall fine/);
});
