// Pane model (with a fake PTY) and the WebSocket pane protocol end to end (real PowerShell).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PaneManager, SignalScanner, TITLE_MAX, cleanTitle } from '../src/panes.js';
import { startHub } from '../src/server.js';
import { wsConnect, waitOutput } from './wsclient.js';

const win = process.platform === 'win32';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class FakePty extends EventEmitter {
  constructor(opts) { super(); this.opts = opts; this.written = []; this.sizes = []; this.killed = false; }
  write(d) { this.written.push(d); }
  resize(c, r) { this.sizes.push([c, r]); }
  kill() { this.killed = true; setImmediate(() => this.emit('exit', 1)); }
}

function fakeManager(idleMs = 60, reconnectDelays = [20, 40], stableMs = 10_000) {
  const ptys = [];
  const cleanups = [];
  const mgr = new PaneManager({
    profiles: {
      sh: { host: 'pc', label: 'Shell', command: 'x' },
      m: { host: 'mac', label: 'zsh', remote: 'zsh -l' },
      mt: { host: 'mac', label: 'zsh (tmux)', remote: 'zsh -l', persist: 'tmux' },
      bad: { host: 'mac', label: 'bad', persist: 'screen' },
    },
    workspaces: { home: { type: 'general', cwd: '~' }, bb: { type: 'bugbounty', cwd: 'Z:\\does-not-exist', macCwd: '~/bugbounty' } },
    mac: { target: 'mac' },
    spawnPty: (opts) => { const p = new FakePty(opts); ptys.push(p); return p; },
    idleMs,
    reconnectDelays,
    runSsh: (exe, args) => cleanups.push(args),
    stableMs,
  });
  return { mgr, ptys, cleanups };
}

test('scanner: bell and notifications, but not OSC terminators or progress', () => {
  const s = new SignalScanner();
  assert.deepEqual(s.scan(Buffer.from('\x1b]0;my title\x07')), { bell: false, notify: false, title: 'my title' });
  assert.equal(s.scan(Buffer.from('\x1b]9;4;3;50\x07')).notify, false);
  assert.equal(s.scan(Buffer.from('\x1b]9;Build done\x1b\\')).notify, true);
  assert.equal(s.scan(Buffer.from('\x1b]777;notify;Claude;waiting\x07')).notify, true);
  assert.equal(s.scan(Buffer.from('plain \x07 bell')).bell, true);
  // An OSC split across chunks keeps its state.
  assert.equal(s.scan(Buffer.from('\x1b]2;spl')).title, undefined);
  assert.equal(s.scan(Buffer.from('it\x07')).title, 'split');
});

test('pane model: metadata, workspace type, host and cwd fallback', () => {
  const { mgr, ptys } = fakeManager();
  const a = mgr.spawn({ profile: 'sh', workspace: 'home', cols: 90, rows: 30 });
  assert.equal(a.host, 'pc');
  assert.equal(a.workspaceType, 'general');
  assert.equal(a.title, 'Shell');
  assert.equal(a.state, 'running');
  assert.deepEqual([a.cols, a.rows], [90, 30]);
  assert.equal(ptys[0].opts.cwd, os.homedir());
  const b = mgr.spawn({ profile: 'm', workspace: 'bb', cols: 80, rows: 24 });
  assert.equal(b.host, 'mac');
  assert.equal(b.workspaceType, 'bugbounty');
  assert.equal(ptys[1].opts.cwd, os.homedir()); // missing folder falls back to home
  mgr.killAll();
});

test('pane model: spawn requires a known profile, workspace and a size', () => {
  const { mgr } = fakeManager();
  assert.throws(() => mgr.spawn({ profile: 'nope', workspace: 'home', cols: 80, rows: 24 }), /unknown profile/);
  assert.throws(() => mgr.spawn({ profile: 'sh', workspace: 'nope', cols: 80, rows: 24 }), /unknown workspace/);
  assert.throws(() => mgr.spawn({ profile: 'sh', workspace: 'home' }), /cols and rows are required/);
  assert.throws(() => mgr.spawn({ profile: '__proto__', workspace: 'home', cols: 80, rows: 24 }), /unknown profile/);
});

test('pane model: running -> idle -> running -> needs_input -> running -> exited', async () => {
  const { mgr, ptys } = fakeManager(60);
  const states = [];
  mgr.on('update', (i) => { if (states.at(-1) !== i.state) states.push(i.state); });
  const p = mgr.spawn({ profile: 'sh', workspace: 'home', cols: 80, rows: 24 });
  await sleep(120);
  assert.equal(mgr.get(p.id).info.state, 'idle');
  ptys[0].emit('data', Buffer.from('more output'));
  assert.equal(mgr.get(p.id).info.state, 'running');
  ptys[0].emit('data', Buffer.from('Proceed? \x07'));
  assert.equal(mgr.get(p.id).info.state, 'needs_input');
  await sleep(120); // needs_input does not decay to idle on its own
  assert.equal(mgr.get(p.id).info.state, 'needs_input');
  mgr.input(p.id, 'y\r');
  assert.equal(mgr.get(p.id).info.state, 'running');
  assert.deepEqual(ptys[0].written, ['y\r']);
  ptys[0].emit('exit', 0);
  assert.equal(mgr.get(p.id).info.state, 'exited');
  assert.equal(mgr.get(p.id).info.exitCode, 0);
  assert.equal(mgr.input(p.id, 'x'), false);
  assert.deepEqual(states, ['running', 'idle', 'running', 'needs_input', 'running', 'exited']);
});

test('pane model: resize is forwarded once per change; close removes the pane', () => {
  const { mgr, ptys } = fakeManager();
  const p = mgr.spawn({ profile: 'sh', workspace: 'home', cols: 80, rows: 24 });
  mgr.resize(p.id, 120, 40);
  mgr.resize(p.id, 120, 40);
  mgr.resize(p.id, 5000, 1);
  assert.deepEqual(ptys[0].sizes, [[120, 40], [1000, 2]]);
  let closed = null;
  mgr.on('closed', (id) => { closed = id; });
  assert.equal(mgr.close(p.id), true);
  assert.equal(closed, p.id);
  assert.equal(ptys[0].killed, true);
  assert.equal(mgr.list().length, 0);
});

// ---- stage 14.2: pinned titles (select-pane -T) and clear-history ----

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJvbWVyIn0.c2lnbmF0dXJlLXZhbHVl';
const osc = (t) => Buffer.from(`\x1b]0;${t}\x07`);

test('setTitle: a pinned title wins over later OSC titles; an empty one gives the shell its title back', () => {
  const { mgr, ptys } = fakeManager();
  const p = mgr.spawn({ profile: 'sh', workspace: 'home', cols: 80, rows: 24 });
  const updates = [];
  mgr.on('update', (i) => updates.push(i));
  ptys[0].emit('data', osc('pwsh one'));
  assert.equal(mgr.get(p.id).info.title, 'pwsh one');
  assert.equal(mgr.get(p.id).info.customTitle, undefined);

  const r = mgr.setTitle(p.id, 'build box');
  assert.equal(r.title, 'build box');
  assert.equal(r.customTitle, true);
  assert.equal(updates.at(-1).title, 'build box', 'the change is broadcast as a pane update');
  assert.equal(updates.at(-1).customTitle, true);
  const n = updates.length;
  ptys[0].emit('data', osc('pwsh two'));
  assert.equal(mgr.get(p.id).info.title, 'build box', 'OSC 0 does not replace a pinned title');
  ptys[0].emit('data', Buffer.from('\x1b]2;pwsh three\x1b\\'));
  assert.equal(mgr.get(p.id).info.title, 'build box', 'nor does OSC 2');
  assert.ok(updates.slice(n).every((u) => u.title === 'build box' && u.customTitle === true), 'no update shows an OSC title while pinned');

  const back = mgr.setTitle(p.id, '');
  assert.equal(back.title, 'pwsh three', 'the last OSC title comes back');
  assert.equal(back.customTitle, undefined);
  assert.equal(mgr.get(p.id).info.customTitle, undefined);
  ptys[0].emit('data', osc('pwsh four'));
  assert.equal(mgr.get(p.id).info.title, 'pwsh four', 'OSC titles apply again');
  assert.equal(mgr.setTitle(999, 'x'), null, 'no such pane');
  mgr.killAll();
});

test('setTitle: without any OSC title, clearing goes back to the profile label', () => {
  const { mgr } = fakeManager();
  const p = mgr.spawn({ profile: 'sh', workspace: 'home', cols: 80, rows: 24 });
  mgr.setTitle(p.id, 'pinned');
  assert.equal(mgr.setTitle(p.id, '').title, 'Shell');
  mgr.setTitle(p.id, 'pinned');
  assert.equal(mgr.setTitle(p.id, ' \x07\t ').title, 'Shell', 'a title that cleans to nothing unpins too');
  mgr.killAll();
});

test('setTitle: control characters removed, 120 characters at most, secrets masked', () => {
  const { mgr, ptys } = fakeManager();
  const p = mgr.spawn({ profile: 'sh', workspace: 'home', cols: 80, rows: 24 });
  assert.equal(mgr.setTitle(p.id, 'a\x1b[31mb\x07c\x00d\x7fe\u009bf\r\ng').title, 'a[31mbcdefg');
  assert.equal(mgr.setTitle(p.id, 'x'.repeat(500)).title, 'x'.repeat(TITLE_MAX));
  assert.equal(TITLE_MAX, 120);
  const masked = mgr.setTitle(p.id, `deploy ${JWT}`).title;
  assert.equal(masked, 'deploy ****');
  assert.equal(mgr.setTitle(p.id, '-----BEGIN RSA PRIVATE KEY-----').title.includes('PRIVATE KEY'), false);
  // A secret cut by the 120 limit is masked before the cut, so no part of it shows.
  const cut = mgr.setTitle(p.id, `${'y'.repeat(100)} ${JWT}`).title;
  assert.ok(!cut.includes('eyJ'), cut);
  // OSC titles are masked too (they reach every page).
  mgr.setTitle(p.id, '');
  ptys[0].emit('data', osc(`curl ${JWT}`));
  assert.equal(mgr.get(p.id).info.title, 'curl ****');
  assert.equal(cleanTitle(`Authorization: Bearer ${JWT}`), 'Authorization: Bearer ****');
  mgr.killAll();
});

test('clearHistory: drops the hub-side scrollback, keeps the visible screen', async () => {
  const { mgr, ptys } = fakeManager();
  const p = mgr.spawn({ profile: 'sh', workspace: 'home', cols: 40, rows: 6 });
  for (let i = 0; i < 100; i++) ptys[0].emit('data', Buffer.from(`row-${i}\r\n`));
  const text = (n) => new Promise((r) => mgr.plainText(p.id, n, r));
  assert.match(await text(200), /\brow-3\b/);
  let done = false;
  assert.equal(mgr.clearHistory(p.id, () => { done = true; }), true);
  const after = await text(200);
  assert.equal(done, true);
  assert.doesNotMatch(after, /\brow-3\b/);
  assert.match(after, /\brow-99\b/, 'the visible screen stays');
  assert.equal(mgr.clearHistory(999), false);
  mgr.killAll();
});

// ---- end to end over WebSocket with a real PowerShell ----

let hub, port, runDir;

before(async () => {
  if (!win) return;
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qmux-panes-'));
  port = 20000 + Math.floor(Math.random() * 20000);
  const config = JSON.parse(fs.readFileSync(new URL('../config.json', import.meta.url), 'utf8'));
  hub = await startHub({ port, open: false, runDir, config });
});

after(() => {
  if (!hub) return;
  hub.close();
  fs.rmSync(runDir, { recursive: true, force: true });
});

function connect() {
  return wsConnect({ port, headers: { Origin: `http://127.0.0.1:${port}`, Cookie: `qmux_${port}=${hub.info.token}` } });
}

test('protocol: hello carries the catalog and the pane list', { skip: !win }, async () => {
  const c = await connect();
  const hello = await c.waitFor((m) => m.t === 'hello');
  assert.ok(hello.profiles.some((p) => p.id === 'pwsh' && p.host === 'pc'));
  assert.ok(hello.workspaces.some((w) => w.id === 'bugbounty' && w.type === 'bugbounty'));
  assert.ok(Array.isArray(hello.panes));
  c.send({ t: 'spawn', profile: 'pwsh', req: 1 });
  const err = await c.waitFor((m) => m.req === 1);
  assert.equal(err.t, 'error');
  assert.match(err.message, /cols and rows are required/);
  c.send({ t: 'spawn', profile: 'evil', cols: 80, rows: 24, req: 2 });
  assert.match((await c.waitFor((m) => m.req === 2)).message, /unknown profile/);
  c.socket.destroy();
});

test('protocol: spawn, input, output, resize, kill, close (real PowerShell)', { skip: !win }, async () => {
  const a = await connect();
  const b = await connect(); // a second client (think: the Mac) sees the same pane live
  await a.waitFor((m) => m.t === 'hello');
  await b.waitFor((m) => m.t === 'hello');

  a.send({ t: 'spawn', profile: 'pwsh', workspace: 'home', cols: 80, rows: 24, req: 10 });
  const spawned = await a.waitFor((m) => m.req === 10);
  assert.equal(spawned.t, 'spawned');
  const id = spawned.pane.id;
  assert.equal(spawned.pane.host, 'pc');

  b.send({ t: 'input', pane: id, data: "Write-Output ('qm'+'ux'+(6*7))\r" });
  await waitOutput(a, id, /qmux42/);
  await waitOutput(b, id, /qmux42/);

  a.send({ t: 'resize', pane: id, cols: 120, rows: 40 });
  const resized = await b.waitFor((m) => m.t === 'pane' && m.pane.id === id && m.pane.cols === 120);
  assert.equal(resized.pane.rows, 40);
  a.send({ t: 'input', pane: id, data: "Write-Output ('w='+$Host.UI.RawUI.WindowSize.Width+'x'+$Host.UI.RawUI.WindowSize.Height)\r" });
  await waitOutput(a, id, /w=120x40/);

  a.send({ t: 'kill', pane: id });
  await b.waitFor((m) => m.t === 'pane' && m.pane.id === id && m.pane.state === 'exited', 8000);
  a.send({ t: 'close', pane: id });
  await b.waitFor((m) => m.t === 'closed' && m.pane === id);
  a.send({ t: 'list', req: 11 });
  const list = await a.waitFor((m) => m.req === 11);
  assert.equal(list.panes.some((p) => p.id === id), false);
  a.socket.destroy();
  b.socket.destroy();
});

test('protocol: panes survive a client disconnect', { skip: !win }, async () => {
  const a = await connect();
  await a.waitFor((m) => m.t === 'hello');
  a.send({ t: 'spawn', profile: 'cmd', cols: 80, rows: 24, req: 20 });
  const { pane } = await a.waitFor((m) => m.req === 20);
  a.socket.destroy(); // client leaves (laptop lid closed)
  await sleep(300);
  const b = await connect();
  const hello = await b.waitFor((m) => m.t === 'hello');
  const again = hello.panes.find((p) => p.id === pane.id);
  assert.ok(again, 'pane still listed after reconnect');
  assert.notEqual(again.state, 'exited');
  b.send({ t: 'input', pane: pane.id, data: 'echo back-%COMPUTERNAME:~0,0%again\r' });
  await waitOutput(b, pane.id, /back-again/);
  b.send({ t: 'close', pane: pane.id });
  await b.waitFor((m) => m.t === 'closed' && m.pane === pane.id);
  b.socket.destroy();
});

test('mac pane: runs ssh -tt with keys only, keepalives and the workspace folder on the Mac', () => {
  const { mgr, ptys } = fakeManager();
  mgr.spawn({ profile: 'm', workspace: 'bb', cols: 80, rows: 24 });
  const cmd = ptys[0].opts.command;
  for (const want of ['-tt', 'BatchMode=yes', 'StrictHostKeyChecking=yes', 'ServerAliveInterval=15', 'ClearAllForwardings=yes', ' -- mac ']) {
    assert.ok(cmd.includes(want), `${want} missing in ${cmd}`);
  }
  assert.match(cmd, /"cd \\"\$HOME\\"\/'bugbounty' 2>\/dev\/null; zsh -l"$/);
  mgr.killAll();
});

test('mac pane: ssh exit 255 reconnects in place, keeps the id and sizes, then runs again', async () => {
  const { mgr, ptys } = fakeManager();
  const states = [];
  mgr.on('update', (i) => states.push(i.state));
  const info = mgr.spawn({ profile: 'm', workspace: 'bb', cols: 80, rows: 24 });
  ptys[0].emit('data', Buffer.from('hello from the mac'));
  mgr.resize(info.id, 100, 30);
  ptys[0].emit('exit', 255);
  assert.equal(mgr.get(info.id).info.state, 'reconnecting');
  assert.equal(mgr.input(info.id, 'ls\r'), false, 'no keystrokes into a dead link');
  mgr.resize(info.id, 90, 28);
  await sleep(60);
  assert.equal(ptys.length, 2, 'a new ssh was started');
  assert.deepEqual([ptys[1].opts.cols, ptys[1].opts.rows], [90, 28]);
  ptys[1].emit('data', Buffer.from('back'));
  assert.equal(mgr.get(info.id).info.state, 'running');
  assert.ok(states.includes('reconnecting'));
  const shot = await new Promise((r) => mgr.snapshot(info.id, r));
  assert.match(shot.data, /hello from the mac/);
  assert.match(shot.data, /\[qmux\] link to the Mac lost/);
  mgr.killAll();
});

test('mac pane: other exit codes, kill and close do not reconnect', async () => {
  const { mgr, ptys } = fakeManager();
  const a = mgr.spawn({ profile: 'm', workspace: 'bb', cols: 80, rows: 24 });
  ptys[0].emit('exit', 0);
  assert.equal(mgr.get(a.id).info.state, 'exited');
  const b = mgr.spawn({ profile: 'm', workspace: 'bb', cols: 80, rows: 24 });
  ptys[1].emit('exit', 255);                       // waiting to reconnect...
  assert.equal(mgr.kill(b.id), true);               // ...and the user stops it
  assert.equal(mgr.get(b.id).info.state, 'exited');
  const c = mgr.spawn({ profile: 'm', workspace: 'bb', cols: 80, rows: 24 });
  mgr.close(c.id);
  await sleep(80);
  assert.equal(ptys.length, 3, 'no ssh restarted after exit 0, kill or close');
  const pc = mgr.spawn({ profile: 'sh', workspace: 'home', cols: 80, rows: 24 });
  ptys[3].emit('exit', 255);
  assert.equal(mgr.get(pc.id).info.state, 'exited', 'PC panes never reconnect');
  mgr.killAll();
});

test('mac pane: gives up after repeated failures without any output', async () => {
  const { mgr, ptys } = fakeManager(60, [1]);
  const info = mgr.spawn({ profile: 'm', workspace: 'bb', cols: 80, rows: 24 });
  for (let i = 0; i < 20 && mgr.get(info.id).info.state !== 'exited'; i++) {
    ptys[ptys.length - 1].emit('exit', 255);
    await sleep(15);
  }
  assert.equal(mgr.get(info.id).info.state, 'exited');
  assert.ok(ptys.length >= 10 && ptys.length <= 13, `tries: ${ptys.length}`);
  mgr.killAll();
});

test('mac pane: persist tmux attaches to qmux-<id>, survives a drop and is ended by kill or close only', async () => {
  const { mgr, ptys, cleanups } = fakeManager();
  const a = mgr.spawn({ profile: 'mt', workspace: 'bb', cols: 80, rows: 24 });
  assert.equal(a.session, `qmux-${a.id}`);
  assert.match(ptys[0].opts.command, new RegExp(`exec tmux new-session -A -s qmux-${a.id} zsh -l; fi; exec zsh -l"$`));
  ptys[0].emit('exit', 255);                        // link drops: same session on reconnect, nothing ended
  await sleep(60);
  assert.equal(ptys.length, 2);
  assert.equal(ptys[1].opts.command, ptys[0].opts.command);
  assert.equal(cleanups.length, 0);
  mgr.kill(a.id);
  assert.equal(cleanups.length, 1);
  assert.match(cleanups[0].at(-1), new RegExp(`tmux kill-session -t =qmux-${a.id} `));
  mgr.close(a.id);                                  // already ended: not sent twice
  assert.equal(cleanups.length, 1);

  const b = mgr.spawn({ profile: 'mt', workspace: 'home', cols: 80, rows: 24 });
  ptys.at(-1).emit('exit', 0);                       // shell left or tmux detached: close still ends it
  mgr.close(b.id);
  assert.equal(cleanups.length, 2);
  assert.match(cleanups[1].at(-1), new RegExp(`=qmux-${b.id} `));

  mgr.spawn({ profile: 'mt', workspace: 'home', cols: 80, rows: 24 });
  const d = mgr.spawn({ profile: 'm', workspace: 'home', cols: 80, rows: 24 });
  assert.equal(d.session, undefined);
  mgr.close(d.id);                                  // no persist: nothing to end
  mgr.killAll();                                    // hub shutdown leaves sessions running
  assert.equal(cleanups.length, 2);
  assert.throws(() => mgr.spawn({ profile: 'bad', workspace: 'home', cols: 80, rows: 24 }), /unknown persist mode/);
});

test('mac pane: output from a failing ssh does not reset the give-up count; a stable link does', async () => {
  const { mgr, ptys } = fakeManager(60, [1], 40);
  const info = mgr.spawn({ profile: 'm', workspace: 'bb', cols: 80, rows: 24 });
  for (let i = 0; i < 20 && mgr.get(info.id).info.state !== 'exited'; i++) {
    ptys.at(-1).emit('data', Buffer.from('\x1b[?25hssh: Could not resolve hostname mac\r\n'));
    ptys.at(-1).emit('exit', 255);
    await sleep(10);
  }
  assert.equal(mgr.get(info.id).info.state, 'exited', 'gave up although every try printed something');
  assert.match((await new Promise((r) => mgr.snapshot(info.id, r))).data, /giving up after 12 failed connections/);

  const b = mgr.spawn({ profile: 'm', workspace: 'bb', cols: 80, rows: 24 });
  for (let round = 0; round < 3; round++) {
    for (let i = 0; i < 8; i++) { ptys.at(-1).emit('exit', 255); await sleep(10); }
    await sleep(70);                                   // the next ssh stays up: count starts over
  }
  assert.notEqual(mgr.get(b.id).info.state, 'exited', '24 failures in three stable-separated bursts');
  ptys.at(-1).emit('data', Buffer.from('back'));
  assert.equal(mgr.get(b.id).info.state, 'running');
  mgr.killAll();
});

test('target: PC pane opens in the target folder with QMUX_TARGET and QMUX_MAX_RPS; Mac pane in its recon folder', () => {
  const { mgr, ptys } = fakeManager();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qmux-tgt-'));
  const target = { name: 'acme.example', maxRPS: 4, pcDir: dir, macDir: '~/bugbounty-recon/acme.example' };
  const a = mgr.spawn({ profile: 'sh', workspace: 'bb', cols: 80, rows: 24, target });
  assert.equal(a.target, 'acme.example');
  assert.equal(ptys[0].opts.cwd, dir);
  assert.equal(ptys[0].opts.env.QMUX_TARGET, 'acme.example');
  assert.equal(ptys[0].opts.env.QMUX_MAX_RPS, '4');
  assert.equal(ptys[0].opts.env.PATH ?? ptys[0].opts.env.Path, process.env.PATH ?? process.env.Path);
  const b = mgr.spawn({ profile: 'm', workspace: 'bb', cols: 80, rows: 24, target });
  const cmd = ptys[1].opts.command;
  assert.match(cmd, /mkdir -p \\"\$HOME\\"\/'bugbounty-recon\/acme\.example'/);
  assert.match(cmd, /export QMUX_TARGET='acme\.example' QMUX_MAX_RPS='4'; zsh -l"$/);
  assert.equal(ptys[1].opts.env, undefined, 'the local ssh process gets the normal environment');
  assert.doesNotMatch(cmd, new RegExp(dir.replace(/[\.]/g, '\$&')), 'no PC folder on the Mac');
  assert.doesNotMatch(cmd, /headers\.json|tokens\.json/);
  const c = mgr.spawn({ profile: 'sh', workspace: 'home', cols: 80, rows: 24 });
  assert.equal(c.target, undefined);
  assert.equal(ptys[2].opts.env, undefined);
  mgr.killAll();
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(b.target, 'acme.example');
});
