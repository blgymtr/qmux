// Stage 10 end to end: the qmux CLI against a real hub (fake PTYs), POST /api/cmd security,
// Ctrl+B : over the WebSocket, and qmux.conf at startup.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startHub } from '../src/server.js';
import { interlockCheck } from '../src/interlock.js';
import { leaves } from '../public/layout.js';
import { wsConnect } from './wsclient.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJvbWVyIn0.c2lnbmF0dXJlLXZhbHVl';
let root, runDir, hub, port, c;
const ptys = [];
const logs = [];

class FakePty extends EventEmitter {
  constructor(o) { super(); this.opts = o; this.writes = []; }
  write(d) { this.writes.push(d); }
  resize() {}
  kill() { setImmediate(() => this.emit('exit', 1)); }
}

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'qmux-s10cli-'));
  runDir = path.join(root, 'run');
  fs.mkdirSync(runDir);
  fs.writeFileSync(path.join(runDir, 'qmux.conf'), [
    '# test conf',
    'set -g base-index 1',
    'set -g history-limit 20000',
    'set -g default-shell /bin/sh',
    "bind S send-keys 'git status' Enter",
    'run-shell calc',
    'unbind x',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'secret.txt'), 'not for qmux');
  port = 20000 + Math.floor(Math.random() * 20000);
  hub = await startHub({
    port, open: false, runDir, env: {}, log: (l) => logs.push(l),
    config: {
      port, prefix: 'C-b', defaultProfile: 'sh', defaultWorkspace: 'home', probes: false, burp: false, mac: { target: 'mac' },
      profiles: { sh: { host: 'pc', label: 'sh', command: 'x' }, z: { host: 'mac', label: 'zsh', remote: 'zsh -l' } },
      workspaces: { home: { type: 'general', cwd: root } },
    },
    spawnPty: (o) => { const p = new FakePty(o); ptys.push(p); return p; },
  });
  c = await wsConnect({ port, headers: { Origin: `http://127.0.0.1:${port}`, Cookie: `qmux_${port}=${hub.info.token}` } });
});

after(() => {
  c.socket.destroy();
  hub.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

// Runs `node src/cli.js ...args` with the run dir of the test hub and no token in the environment.
function cli(args, env = {}) {
  const base = { ...process.env, QMUX_RUN_DIR: runDir, ...env };
  if (!('QMUX_TOKEN' in env)) delete base.QMUX_TOKEN;
  return new Promise((resolve) => execFile(process.execPath, [CLI, ...args], { env: base, timeout: 15000 }, (err, stdout, stderr) => {
    resolve({ code: err ? err.code : 0, stdout, stderr });
  }));
}

function post(body, { headers = {}, method = 'POST', pathName = '/api/cmd' } = {}) {
  const data = typeof body === 'string' ? body : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathName, method,
      headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json', ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (x) => chunks.push(x));
      res.on('end', () => { let b = null; try { b = JSON.parse(Buffer.concat(chunks).toString()); } catch {} resolve({ status: res.statusCode, body: b }); });
    });
    req.on('error', reject);
    req.end(method === 'POST' ? data : undefined);
  });
}

test('qmux.conf at startup: good lines apply, bad ones are reported by number, the hub runs', async () => {
  const hello = await c.waitFor((m) => m.t === 'hello');
  assert.equal(hello.options['base-index'], 1);
  assert.equal(hello.options['history-limit'], 20000);
  assert.deepEqual(hello.bindings, { S: "send-keys 'git status' Enter", x: null });
  assert.ok(hello.commands.includes('split-window'));
  assert.deepEqual(hub.confReport.errors.map((e) => e.split(': ')[0]), ['qmux.conf:4', 'qmux.conf:6']);
  assert.ok(logs.some((l) => /^qmux\.conf: 4 commands, 2 bad lines$/.test(l)), logs.join('\n'));
  assert.ok(logs.some((l) => l.startsWith('qmux.conf:6: run-shell is not available')));
});

test('CLI end to end: new-window, split-window, ls, send-keys, capture-pane', async () => {
  let r = await cli(['new-window', '-n', 'work']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /new window with pane %1/);
  r = await cli(['split-window', '-h']);
  assert.equal(r.code, 0, r.stderr);
  const lay = await c.waitFor((m) => m.t === 'layout' && m.layout.windows[0] && leaves(m.layout.windows[0].root).length === 2);
  assert.equal(lay.layout.windows[0].root.dir, 'row');
  r = await cli(['ls']);
  assert.equal(r.stdout, 'home: 1 window (general) (current)\n');
  r = await cli(['lsp']);
  assert.match(r.stdout, /^0: %1 \[PC\] sh/m);
  assert.match(r.stdout, /^1: %2 \[PC\] sh .*\(active\)$/m);
  r = await cli(['send-keys', '-t', '1', 'dir', 'Enter']);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(ptys[0].writes.includes('dir\r'), JSON.stringify(ptys[0].writes));
  ptys[0].emit('data', Buffer.from(`C:\\> dir\r\nAuthorization: Bearer ${JWT}\r\nfile.txt\r\n`));
  r = await cli(['capture-pane', '-t', '1', '-p']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /C:\\> dir/);
  assert.match(r.stdout, /Authorization: Bearer \*\*\*\*/);
  assert.ok(!r.stdout.includes(JWT), 'capture output is redacted');
  r = await cli(['select-layout', 'even-vertical']);
  assert.equal(r.stdout, 'even-vertical\n');
  r = await cli(['frobnicate']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /^qmux: unknown command: frobnicate/);
  r = await cli(['run-shell', 'calc.exe']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /not available in qmux/);
  r = await cli([]);
  assert.equal(r.code, 2);
  assert.match(r.stdout, /^usage: qmux/);
});

test('CLI token: QMUX_TOKEN or run/hub.json, and a wrong one is refused', async () => {
  let r = await cli(['ls'], { QMUX_TOKEN: hub.info.token });
  assert.equal(r.code, 0, r.stderr);
  r = await cli(['ls'], { QMUX_TOKEN: 'x'.repeat(40) });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /refused the token/);
  r = await cli(['ls'], { QMUX_RUN_DIR: path.join(root, 'nowhere') });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /no hub session found/);
});

test('POST /api/cmd: header token from a loopback peer only, small JSON, guarded reply', async () => {
  const tok = { 'X-Qmux-Token': hub.info.token };
  let r = await post({ argv: ['ls'] }, { headers: tok });
  assert.equal(r.status, 200);
  assert.equal(r.body.t, 'cmd-result');
  assert.equal(interlockCheck(r.body).ok, true);
  r = await post({ line: 'list-sessions' }, { headers: tok });
  assert.equal(r.body.ok, true);
  assert.equal((await post({ argv: ['ls'] }, { headers: { Cookie: `qmux_${port}=${hub.info.token}` } })).status, 401, 'no cookie auth for POST');
  assert.equal((await post({ argv: ['ls'] }, { pathName: `/api/cmd?t=${hub.info.token}` })).status, 401, 'never a token in the URL');
  assert.equal((await post({ argv: ['ls'] })).status, 401);
  assert.equal((await post({ argv: ['ls'] }, { headers: { ...tok, Origin: 'http://evil.example' } })).status, 403);
  assert.equal((await post({ argv: ['ls'] }, { headers: { ...tok, Host: 'evil.example' } })).status, 403);
  assert.equal((await post({ argv: ['ls'] }, { headers: { ...tok, 'Content-Type': 'text/plain' } })).status, 415);
  assert.equal((await post('{nope', { headers: tok })).status, 400);
  assert.equal((await post({ argv: ['x'.repeat(40000)] }, { headers: tok })).status, 413);
  assert.equal((await post(null, { headers: tok, method: 'GET' })).status, 405);
  assert.equal((await post({ argv: ['ls'] }, { headers: tok, method: 'PUT' })).status, 405);
  assert.equal((await post({ argv: ['ls'] }, { headers: tok, pathName: '/health' })).status, 405, 'other paths stay GET-only');
});

test('source-file refuses paths outside the allowed conf names', async () => {
  const tok = { 'X-Qmux-Token': hub.info.token };
  for (const bad of ['../secret.txt', path.join(root, 'secret.txt'), '..\\secret.txt', 'hub.json', '../run/qmux.conf', 'tokens.json', 'x.conf/../../secret.txt']) {
    const r = await post({ argv: ['source-file', bad] }, { headers: tok });
    assert.equal(r.body.ok, false, bad);
    assert.ok(!JSON.stringify(r.body).includes('not for qmux'), bad);
    assert.ok(!JSON.stringify(r.body).includes(root), `${bad}: no local path in the reply`);
  }
  fs.writeFileSync(path.join(runDir, 'extra.conf'), 'set mouse off\n');
  const ok = await post({ argv: ['source-file', 'extra.conf'] }, { headers: tok });
  assert.equal(ok.body.ok, true, ok.body.error);
  const again = await post({ argv: ['source-file'] }, { headers: tok });
  assert.equal(again.body.ok, false, 'the startup conf still has its bad lines');
  assert.match(again.body.error, /^qmux\.conf:4: /);
  assert.equal(hub.cmdCtx.options.mouse, 'off');
});

test('Ctrl+B : over the WebSocket: cmd, broadcast options, guarded replies', async () => {
  c.send({ t: 'cmd', line: 'set mouse on', req: 7 });
  const res = await c.waitFor((m) => m.t === 'cmd-result' && m.req === 7);
  assert.equal(res.ok, true);
  const opt = await c.waitFor((m) => m.t === 'options' && m.options.mouse === 'on');
  assert.equal(interlockCheck(opt).ok, true);
  // Stage 14.3: font-size and theme reach every page through the same guarded message.
  c.send({ t: 'cmd', line: 'set -g font-size 15', req: 70 });
  assert.equal((await c.waitFor((m) => m.t === 'cmd-result' && m.req === 70)).ok, true);
  c.send({ t: 'cmd', line: 'set -g theme paper-light', req: 71 });
  assert.equal((await c.waitFor((m) => m.t === 'cmd-result' && m.req === 71)).ok, true);
  const themed = await c.waitFor((m) => m.t === 'options' && m.options.theme === 'paper-light');
  assert.equal(themed.options['font-size'], 15);
  assert.equal(interlockCheck(themed).ok, true);
  c.send({ t: 'cmd', line: 'set -g theme "body{}"', req: 72 });
  assert.match((await c.waitFor((m) => m.t === 'cmd-result' && m.req === 72)).error, /theme must be one of/);
  c.send({ t: 'cmd', line: 'set -u font-size', req: 73 });
  await c.waitFor((m) => m.t === 'cmd-result' && m.req === 73);
  c.send({ t: 'cmd', line: 'set -u theme', req: 74 });
  await c.waitFor((m) => m.t === 'cmd-result' && m.req === 74);
  assert.equal(hub.cmdCtx.options.theme, 'warm-dark');
  assert.equal(hub.cmdCtx.options['font-size'], 14);
  c.send({ t: 'cmd', line: `rename-window "${JWT}"`, req: 8 });
  await c.waitFor((m) => m.t === 'cmd-result' && m.req === 8);
  c.send({ t: 'cmd', line: 'lsw', req: 9 });
  const lsw = await c.waitFor((m) => m.t === 'cmd-result' && m.req === 9);
  assert.ok(!JSON.stringify(lsw).includes(JWT), 'list-windows masks a secret window name');
  c.send({ t: 'cmd', argv: ['next-layout'], req: 10 });
  assert.equal((await c.waitFor((m) => m.t === 'cmd-result' && m.req === 10)).output, 'main-horizontal');
  assert.equal(interlockCheck({ t: 'cmd-result', ok: true, output: `x ${JWT}` }).ok, false);
  assert.equal(interlockCheck({ t: 'options', options: {}, bindings: { k: `send-keys ${JWT}` } }).ok, false);
  c.send({ t: 'cmd', line: 'kill-window', req: 11 });
  assert.equal((await c.waitFor((m) => m.t === 'cmd-result' && m.req === 11)).output, 'closed 2 panes');
  await c.waitFor((m) => m.t === 'layout' && m.layout.windows.length === 0);
});
