// Hub-side screen (headless xterm.js): snapshots, query answers, reconnect over WebSocket.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { Screen, SCROLLBACK } from '../src/screen.js';
import { startHub } from '../src/server.js';
import { wsConnect, waitOutput } from './wsclient.js';

const win = process.platform === 'win32';
const snap = (screen) => new Promise((r) => screen.snapshot(r));

test('screen: snapshot holds text written so far, at the current size', async () => {
  const s = new Screen(40, 10, () => {});
  s.write('hello \x1b[31mred\x1b[0m world\r\n');
  const shot = await snap(s);
  assert.match(shot.data, /hello/);
  assert.match(shot.data, /\x1b\[31mred/);
  assert.deepEqual([shot.cols, shot.rows], [40, 10]);
  s.write('more');
  s.resize(60, 20);
  const later = await snap(s);
  assert.deepEqual([later.cols, later.rows], [60, 20]);
  assert.match(later.data, /more/);
  s.dispose();
});

test('screen: keeps scrollback for reconnects', async () => {
  const s = new Screen(30, 5, () => {});
  for (let i = 0; i < 200; i++) s.write(`line-${i}\r\n`);
  const shot = await snap(s);
  assert.match(shot.data, /line-0\b/);
  assert.match(shot.data, /line-199/);
  s.dispose();
});

test('screen: clearHistory drops the scrollback, keeps the visible screen and new history', async () => {
  const s = new Screen(30, 5, () => {});
  for (let i = 0; i < 200; i++) s.write(`line-${i}\r\n`);
  s.write('\x1b7'); // the program saves the cursor (row 4) before the clear
  let done = 0;
  s.clearHistory(() => { done++; });
  const shot = await snap(s);
  assert.equal(done, 1);
  assert.doesNotMatch(shot.data, /\bline-0\b/);
  assert.doesNotMatch(shot.data, /\bline-195\b/);
  assert.match(shot.data, /line-196[\s\S]*line-199/, 'the visible screen stays, as in tmux');
  assert.equal(s.term.buffer.active.length, 5);
  assert.equal(s.term.options.scrollback, SCROLLBACK, 'the limit is back for new lines');
  s.write('\x1b8X'); // the saved cursor still points at the same screen row
  for (let i = 0; i < 20; i++) s.write(`next-${i}\r\n`);
  const text = await new Promise((r) => s.plainText(100, r));
  assert.match(text, /^line-196$/m, 'lines from before the clear scroll into the new history');
  assert.match(text, /^Xnext-0$/m);
  assert.match(text, /^next-19$/m);
  s.dispose();
});

test('screen: clearHistory also drops the normal screen history behind a full-screen program', async () => {
  const s = new Screen(30, 5, () => {});
  for (let i = 0; i < 50; i++) s.write(`n-${i}\r\n`);
  s.write('\x1b[?1049h'); // alternate screen (vim, less, htop ...)
  s.write('alt view');
  s.clearHistory();
  s.write('\x1b[?1049l');
  const text = await new Promise((r) => s.plainText(100, r));
  assert.doesNotMatch(text, /\bn-0\b/);
  assert.match(text, /\bn-49\b/);
  s.dispose();
});

test('screen: the hub answers terminal queries exactly once', async () => {
  const replies = [];
  const s = new Screen(80, 24, (d) => replies.push(d));
  s.write('abc\x1b[6n');   // cursor position report
  s.write('\x1b[c');       // primary device attributes
  await snap(s);
  assert.equal(replies[0], '\x1b[1;4R');
  assert.match(replies[1], /^\x1b\[\?[\d;]+c$/);
  assert.equal(replies.length, 2);
  s.dispose();
});

let hub, port, runDir;

before(async () => {
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qmux-screen-'));
  port = 20000 + Math.floor(Math.random() * 20000);
  const config = JSON.parse(fs.readFileSync(new URL('../config.json', import.meta.url), 'utf8'));
  hub = await startHub({ port, open: false, runDir, config });
});

after(() => {
  hub.close();
  fs.rmSync(runDir, { recursive: true, force: true });
});

function connect() {
  return wsConnect({ port, headers: { Origin: `http://127.0.0.1:${port}`, Cookie: `qmux_${port}=${hub.info.token}` } });
}

function get(p, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: p, headers }, (res) => {
      res.resume();
      res.on('end', () => resolve(res));
    }).on('error', reject);
  });
}

test('vendored xterm files are served only with the token', async () => {
  for (const p of ['/vendor/xterm.js', '/vendor/xterm.css', '/vendor/addon-fit.js', '/vendor/addon-unicode11.js']) {
    assert.equal((await get(p)).statusCode, 401, p);
    const ok = await get(p, { 'x-qmux-token': hub.info.token });
    assert.equal(ok.statusCode, 200, p);
  }
});

test('a reconnecting client gets the screen back as a snapshot', { skip: !win }, async () => {
  const a = await connect();
  await a.waitFor((m) => m.t === 'hello');
  a.send({ t: 'spawn', profile: 'pwsh', cols: 90, rows: 25, req: 1 });
  const { pane } = await a.waitFor((m) => m.req === 1);
  a.send({ t: 'input', pane: pane.id, data: "Write-Output ('snap'+'shot'+(6*7))\r" });
  await waitOutput(a, pane.id, /snapshot42/);
  a.socket.destroy(); // the Mac closes its lid

  const b = await connect();
  const hello = await b.waitFor((m) => m.t === 'hello');
  assert.ok(hello.panes.some((p) => p.id === pane.id));
  const shot = await b.waitFor((m) => m.t === 'snapshot' && m.pane === pane.id);
  assert.match(shot.data, /snapshot42/);
  assert.equal(shot.cols, 90);
  // Live output continues after the snapshot.
  b.send({ t: 'input', pane: pane.id, data: "Write-Output ('li'+'ve'+(7*7))\r" });
  await waitOutput(b, pane.id, /live49/);
  b.send({ t: 'close', pane: pane.id });
  await b.waitFor((m) => m.t === 'closed' && m.pane === pane.id);
  b.socket.destroy();
});
