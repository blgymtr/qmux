// Stage 11 synchronize-panes: the window flag in the shared layout, set-window-option /
// show-window-options, the [MAC] secret rule across a synchronized [PC]+[MAC] window for send-keys
// and paste-buffer, the status bar badge, and a real hub that fans typed input out to every live
// pane of a synchronized window (send-to-pane and buffer-paste too).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import * as L from '../public/layout.js';
import { syncBadge } from '../public/ui.js';
import { BufferRing } from '../src/buffers.js';
import { runLine, findCommand } from '../src/commands.js';
import { sendTargets, secretMacPanes, macPanesText } from '../src/sendpane.js';
import { interlockCheck } from '../src/interlock.js';
import { startHub } from '../src/server.js';
import { wsConnect } from './wsclient.js';

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJvbWVyIn0.c2lnbmF0dXJlLXZhbHVl';
const SECRET = `curl -H "Authorization: Bearer ${JWT}" https://x.example`;
const MASKED = 'curl -H "Authorization: Bearer ****" https://x.example';

// Window 1: panes 1 [PC], 2 [MAC], 3 [PC]. Window 2: pane 4 [PC] alone.
function twoWindows() {
  let s = L.addWindow(L.emptyLayout(), { pane: 1, workspace: 'home' });
  s = L.splitPane(s, 1, 2, 'row');
  s = L.splitPane(s, 2, 3, 'col');
  s = L.addWindow(s, { pane: 4, workspace: 'home' });
  return L.selectWindow(s, s.windows[0].id);
}

// ---------------------------------------------------------------- layout

test('layout: setSync sets and clears the flag without touching the input', () => {
  const s = twoWindows();
  const w = s.windows[0].id;
  const on = L.setSync(s, w, true);
  assert.equal(on.windows[0].sync, true);
  assert.equal(s.windows[0].sync, undefined, 'the input is never mutated');
  assert.equal(on.windows[1].sync, undefined, 'only the named window');
  const off = L.setSync(on, w, false);
  assert.equal('sync' in off.windows[0], false, 'off leaves no flag behind');
  assert.throws(() => L.setSync(s, 999, true), /no such window/);
});

test('layout: sanitizeLayout keeps sync: true only, and later edits keep it', () => {
  const on = L.setSync(twoWindows(), 1, true);
  const alive = new Set([1, 2, 3, 4]);
  const clean = L.sanitizeLayout(JSON.parse(JSON.stringify(on)), alive);
  assert.equal(clean.windows[0].sync, true);
  assert.equal('sync' in clean.windows[1], false);
  for (const bad of ['yes', 1, 'true', {}, null]) {
    const raw = JSON.parse(JSON.stringify(on));
    raw.windows[0].sync = bad;
    assert.equal('sync' in L.sanitizeLayout(raw, alive).windows[0], false, JSON.stringify(bad));
  }
  let s = L.splitPane(clean, 3, 5, 'row');
  s = L.selectPane(L.toggleZoom(s, 1), 2);
  s = L.renameWindow(L.selectLayout(s, 1, 'tiled'), 1, 'all');
  assert.equal(L.sanitizeLayout(s, new Set([1, 2, 3, 4, 5])).windows[0].sync, true, 'splits, zoom, layouts, renames keep it');
  assert.equal(L.removePane(s, 5).windows[0].sync, true);
  const broken = L.breakPane(s, 5);
  assert.equal(broken.windows.at(-1).sync, undefined, 'a pane broken out starts a window without sync');
});

test('layout: syncTargets reaches every pane of a synchronized window once, aimed pane first', () => {
  const s = twoWindows();
  assert.deepEqual(L.syncTargets(s, 2), [2], 'not synchronized: the pane alone');
  const on = L.setSync(s, 1, true);
  assert.deepEqual(L.syncTargets(on, 2), [2, 1, 3]);
  assert.deepEqual(L.syncTargets(on, 1), [1, 2, 3]);
  assert.deepEqual(L.syncTargets(on, 4), [4], 'another window is not touched');
  assert.deepEqual(L.syncTargets(on, 99), [99], 'a pane in no window');
  assert.deepEqual(L.syncTargets(on, 'x'), ['x']);
});

test('sendTargets: live panes only (the aimed one always), with hosts; secret [MAC] panes', () => {
  const info = { 1: { host: 'pc', state: 'running' }, 2: { host: 'mac', state: 'idle' }, 3: { host: 'pc', state: 'exited' }, 4: { host: 'pc', state: 'running' } };
  const on = L.setSync(twoWindows(), 1, true);
  const infoOf = (id) => info[id] || null;
  assert.deepEqual(sendTargets(on, 1, infoOf), [{ id: 1, host: 'pc' }, { id: 2, host: 'mac' }]);
  info[2].state = 'reconnecting';
  assert.deepEqual(sendTargets(on, 1, infoOf), [{ id: 1, host: 'pc' }]);
  info[2].state = 'needs_input';
  const t = sendTargets(on, 1, infoOf);
  assert.deepEqual(secretMacPanes(t, SECRET), [2]);
  assert.deepEqual(secretMacPanes(t, 'ls -la'), []);
  assert.equal(macPanesText([2]), '[MAC] pane 2');
  assert.equal(macPanesText([2, 5]), '[MAC] panes 2, 5');
});

// ---------------------------------------------------------------- commands

function ctxWith(hosts = { 1: 'pc', 2: 'mac', 3: 'pc', 4: 'pc' }) {
  const panes = new Map(Object.entries(hosts).map(([id, host]) => [Number(id), { id: Number(id), host, state: 'running', title: 'sh', cols: 80, rows: 24, workspace: 'home' }]));
  let lay = twoWindows();
  const ctx = {
    inputs: [], logs: [], options: { 'base-index': 0 }, bindings: {},
    buffers: new BufferRing(),
    panes,
    layout: () => lay, setLayout: (l) => { lay = L.sanitizeLayout(l, new Set(panes.keys())); },
    pane: (id) => panes.get(id) || null,
    input: (id, bytes) => { const p = panes.get(id); if (!p || p.state === 'exited') return false; ctx.inputs.push([id, bytes]); return true; },
    bracketedPaste: (id) => id === 3,
    setBinding: () => {},
    log: (l) => ctx.logs.push(l),
  };
  return ctx;
}

test('setw / showw: toggle, on / off, -t, -u; unknown options and values refused', async () => {
  assert.equal(findCommand('setw')?.name, 'set-window-option');
  assert.equal(findCommand('showw')?.name, 'show-window-options');
  const ctx = ctxWith();
  assert.equal((await runLine(ctx, 'showw')).output, 'synchronize-panes off\nmonitor-activity off\nmonitor-silence 0');
  let r = await runLine(ctx, 'setw synchronize-panes');
  assert.equal(r.ok, true, r.error);
  assert.equal(r.output, 'synchronize-panes on for window 0 (3 panes)');
  assert.equal(ctx.layout().windows[0].sync, true);
  assert.equal((await runLine(ctx, 'show-window-options synchronize-panes')).output, 'synchronize-panes on');
  assert.equal((await runLine(ctx, 'setw synchronize-panes')).output, 'synchronize-panes off for window 0 (3 panes)', 'no value toggles');
  assert.equal('sync' in ctx.layout().windows[0], false);
  await runLine(ctx, 'set-window-option -t 1 synchronize-panes on');
  assert.equal(ctx.layout().windows[1].sync, true);
  assert.equal('sync' in ctx.layout().windows[0], false, '-t names the window');
  assert.equal((await runLine(ctx, 'showw -t :1 synchronize-panes')).output, 'synchronize-panes on');
  await runLine(ctx, 'setw -t 1 synchronize-panes on');
  assert.equal(ctx.layout().windows[1].sync, true, 'on twice stays on');
  await runLine(ctx, 'setw -u -t 1 synchronize-panes');
  assert.equal('sync' in ctx.layout().windows[1], false, '-u: back to the default (off)');
  assert.match((await runLine(ctx, 'setw synchronize-panes maybe')).error, /on or off/);
  assert.match((await runLine(ctx, 'setw remain-on-exit on')).error, /unknown or unsafe window option/);
  assert.match((await runLine(ctx, 'showw mode-keys')).error, /unknown or unsafe window option/);
  assert.match((await runLine(ctx, 'setw -t 7 synchronize-panes on')).error, /no window 7/);
  await runLine(ctx, 'setw synchronize-panes on');
  assert.match((await runLine(ctx, 'lsw')).output.split('\n')[0], /\(synchronized\)$/);
});

test('send-keys into a synchronized [PC]+[MAC] window: every pane, the [MAC] secret rule for all', async () => {
  const ctx = ctxWith();
  await runLine(ctx, 'setw synchronize-panes on');
  let r = await runLine(ctx, 'send-keys -t 1 "ls -la" Enter');
  assert.equal(r.ok, true, r.error);
  assert.equal(r.output, 'sent to 3 synchronized panes');
  assert.deepEqual(ctx.inputs, [[1, 'ls -la\r'], [2, 'ls -la\r'], [3, 'ls -la\r']], 'each pane once, the aimed pane first');
  ctx.inputs.length = 0;
  r = await runLine(ctx, `send-keys -t 1 '${SECRET}'`);
  assert.equal(r.ok, false, 'aimed at a [PC] pane, but the window reaches a [MAC] pane');
  assert.match(r.error, /pane 1 is in a synchronized window with \[MAC\] pane 2 .*--mask.*--raw/);
  assert.deepEqual(ctx.inputs, [], 'nothing was written anywhere');
  r = await runLine(ctx, `send-keys --mask -t 3 '${SECRET}' Enter`);
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(ctx.inputs, [[3, `${SECRET}\r`], [1, `${SECRET}\r`], [2, `${MASKED}\r`]], '--mask: masked for [MAC] panes only');
  assert.deepEqual(ctx.logs, [], 'masked sends are not logged as unmasked');
  ctx.inputs.length = 0;
  r = await runLine(ctx, `send-keys --raw -t 2 '${SECRET}'`);
  assert.equal(r.ok, true);
  assert.deepEqual(ctx.inputs.map(([id, b]) => [id, b === SECRET]), [[2, true], [1, true], [3, true]]);
  assert.match(ctx.logs.at(-1), /send-keys: unmasked text sent to \[MAC\] pane 2 on request/);
  assert.ok(!ctx.logs.join('\n').includes(JWT), 'the log never holds the text');
  // An exited pane is skipped; the rest still get the keys.
  ctx.inputs.length = 0;
  ctx.panes.get(3).state = 'exited';
  r = await runLine(ctx, 'send -t 1 C-c');
  assert.equal(r.output, 'sent to 2 synchronized panes');
  assert.deepEqual(ctx.inputs, [[1, '\x03'], [2, '\x03']]);
  // A window that is not synchronized: the single-pane rule, unchanged.
  ctx.inputs.length = 0;
  r = await runLine(ctx, `send-keys -t 4 '${SECRET}'`);
  assert.equal(r.ok, true);
  assert.equal(r.output, '');
  assert.deepEqual(ctx.inputs, [[4, SECRET]]);
});

test('send-keys: two [MAC] panes in a synchronized window are both named and both masked', async () => {
  const ctx = ctxWith({ 1: 'pc', 2: 'mac', 3: 'mac', 4: 'pc' });
  await runLine(ctx, 'setw synchronize-panes on');
  let r = await runLine(ctx, `send-keys -t 2 '${SECRET}'`);
  assert.match(r.error, /pane 2 is in a synchronized window with \[MAC\] panes 2, 3/);
  r = await runLine(ctx, `send-keys --raw -t 2 '${SECRET}'`);
  assert.match(ctx.logs.at(-1), /unmasked text sent to \[MAC\] panes 2, 3 on request/);
  ctx.inputs.length = 0;
  await runLine(ctx, `send-keys --mask -t 1 '${SECRET}'`);
  assert.deepEqual(ctx.inputs, [[1, SECRET], [2, MASKED], [3, MASKED]]);
});

test('paste-buffer into a synchronized [PC]+[MAC] window: per-pane plans, one choice for all', async () => {
  const ctx = ctxWith();
  await runLine(ctx, 'setw synchronize-panes on');
  await runLine(ctx, 'setb -b plain "whoami"');
  let r = await runLine(ctx, 'paste-buffer -b plain -t 1');
  assert.equal(r.ok, true, r.error);
  assert.equal(r.output, 'pasted into 3 synchronized panes');
  assert.deepEqual(ctx.inputs, [[1, 'whoami'], [2, 'whoami'], [3, 'whoami']]);
  ctx.inputs.length = 0;
  await runLine(ctx, `setb '${SECRET}'`);
  r = await runLine(ctx, 'paste-buffer -t 1');
  assert.equal(r.ok, false);
  assert.match(r.error, /pane 1 is in a synchronized window with \[MAC\] pane 2 and buffer0 holds a secret.*--mask.*--raw/);
  assert.deepEqual(ctx.inputs, [], 'nothing pasted anywhere');
  r = await runLine(ctx, 'paste-buffer --mask -t 3');
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(ctx.inputs, [[3, SECRET], [1, SECRET], [2, MASKED]]);
  ctx.inputs.length = 0;
  r = await runLine(ctx, 'pasteb --raw -d');
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(ctx.inputs.map(([id]) => id), [3, 1, 2], 'no -t: the current pane (3) first');
  assert.ok(ctx.inputs.every(([, b]) => b === SECRET));
  assert.match(ctx.logs.at(-1), /paste-buffer: unmasked buffer0 pasted into \[MAC\] pane 2 on request/);
  assert.equal(ctx.buffers.get('buffer0'), null, '-d deletes once, after the paste');
  // Bracketed paste is decided per pane (pane 3 asked for it).
  ctx.inputs.length = 0;
  ctx.buffers.set('ls\npwd', { name: 'two' });
  await runLine(ctx, 'pasteb -b two -t 1');
  assert.deepEqual(ctx.inputs, [[1, 'ls pwd'], [2, 'ls pwd'], [3, '\x1b[200~ls\rpwd\x1b[201~']]);
});

// ---------------------------------------------------------------- badge

test('syncBadge: none when off, SYNC, and a SYNC [PC+MAC] warning for a mixed window', () => {
  const s = twoWindows();
  const hosts = { 1: 'pc', 2: 'mac', 3: 'pc', 4: 'pc' };
  const hostOf = (id) => hosts[id];
  assert.equal(syncBadge(null, hostOf), null);
  assert.equal(syncBadge(s.windows[0], hostOf), null);
  const on = L.setSync(L.setSync(s, 1, true), 2, true);
  assert.deepEqual(syncBadge(on.windows[0], hostOf), { text: 'SYNC [PC+MAC]', short: 'S!', cls: 'warn', title: 'synchronize-panes on: typing goes to all 3 panes, on the PC and the Mac' });
  assert.deepEqual(syncBadge(on.windows[1], hostOf), { text: 'SYNC', short: 'S', cls: 'on', title: 'synchronize-panes on: typing goes to all 1 pane' });
  hosts[2] = 'pc';
  assert.equal(syncBadge(on.windows[0], hostOf).text, 'SYNC', 'all [PC]');
  assert.equal(syncBadge(on.windows[0], () => undefined).text, 'SYNC', 'unknown hosts do not warn');
  assert.equal(syncBadge({ ...on.windows[0], sync: 'yes' }, hostOf), null);
});

// ---------------------------------------------------------------- a real hub

let root, hub, port, c;
const ptys = [];
class FakePty extends EventEmitter {
  constructor(o) { super(); this.opts = o; this.writes = []; }
  write(d) { this.writes.push(d); }
  resize() {}
  kill() { setImmediate(() => this.emit('exit', 1)); }
}

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'qmux-s11sync-'));
  port = 20000 + Math.floor(Math.random() * 20000);
  hub = await startHub({
    port, open: false, runDir: path.join(root, 'run'), env: {}, log: (l) => logs.push(l),
    config: {
      port, prefix: 'C-b', defaultProfile: 'sh', defaultWorkspace: 'home', probes: false, burp: false, mac: { target: 'mac' },
      profiles: { sh: { host: 'pc', label: 'sh', command: 'x' }, z: { host: 'mac', label: 'zsh', remote: 'zsh -l' } },
      workspaces: { home: { type: 'general', cwd: root } },
    },
    spawnPty: (o) => { const p = new FakePty(o); ptys.push(p); return p; },
  });
  c = await wsConnect({ port, headers: { Origin: `http://127.0.0.1:${port}`, Cookie: `qmux_${port}=${hub.info.token}` } });
  await c.waitFor((m) => m.t === 'hello');
});

after(() => {
  c.socket.destroy();
  hub.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

const logs = [];
let req = 0;
async function spawn(profile) {
  const r = ++req;
  c.send({ t: 'spawn', workspace: 'home', profile, cols: 80, rows: 24, req: r });
  const pane = (await c.waitFor((m) => m.req === r && m.t === 'spawned')).pane;
  return { id: pane.id, pty: ptys.at(-1) };
}
// Every message before a pong has been handled by the hub (one socket, in order).
async function settle() { const id = ++req; c.send({ t: 'ping', id }); await c.waitFor((m) => m.t === 'pong' && m.id === id); }
async function cmd(line) { const r = ++req; c.send({ t: 'cmd', line, req: r }); return c.waitFor((m) => m.t === 'cmd-result' && m.req === r); }
const written = (pty, from) => pty.writes.slice(from).join('');

let a, b, m, lone;
test('hub: input to a pane of a synchronized window reaches every live pane once', async () => {
  a = await spawn('sh');
  m = await spawn('z');
  b = await spawn('sh');
  lone = await spawn('sh');
  let lay = L.addWindow(L.emptyLayout(), { pane: a.id, workspace: 'home' });
  lay = L.splitPane(lay, a.id, m.id, 'row');
  lay = L.splitPane(lay, m.id, b.id, 'col');
  lay = L.addWindow(lay, { pane: lone.id, workspace: 'home' });
  lay = L.selectWindow(lay, lay.windows[0].id);
  c.send({ t: 'layout', layout: lay });
  await c.waitFor((x) => x.t === 'layout' && x.layout.windows.length === 2);
  c.send({ t: 'input', pane: a.id, data: 'before' });
  await settle();
  assert.equal(a.pty.writes.at(-1), 'before');
  assert.ok(!m.pty.writes.includes('before') && !b.pty.writes.includes('before'), 'off: the pane alone');

  const r = await cmd('setw synchronize-panes on');
  assert.equal(r.ok, true, r.error);
  const shared = await c.waitFor((x) => x.t === 'layout' && x.layout.windows[0].sync === true);
  assert.equal('sync' in shared.layout.windows[1], false);
  const start = [a, m, b, lone].map((p) => p.pty.writes.length);
  c.send({ t: 'input', pane: m.id, data: 'echo hi\r' });
  await settle();
  for (const p of [a, m, b]) assert.deepEqual(p.pty.writes.slice(start[[a, m, b].indexOf(p)]), ['echo hi\r'], `pane ${p.id} once`);
  assert.equal(lone.pty.writes.length, start[3], 'another window gets nothing');
  c.send({ t: 'input', pane: lone.id, data: 'solo' });
  await settle();
  assert.equal(lone.pty.writes.at(-1), 'solo');
  assert.ok(!written(a.pty, start[0]).includes('solo'));

  // A second client sees the flag in its hello layout.
  const c2 = await wsConnect({ port, headers: { Origin: `http://127.0.0.1:${port}`, Cookie: `qmux_${port}=${hub.info.token}` } });
  const hello = await c2.waitFor((x) => x.t === 'hello');
  c2.socket.destroy();
  assert.equal(hello.layout.windows[0].sync, true);
});

test('hub: a layout from a client keeps the flag; exited panes are skipped', async () => {
  const lay = hub.layout();
  c.send({ t: 'layout', layout: { ...lay, windows: lay.windows.map((w, i) => (i === 0 ? { ...w, name: 'all' } : w)) } });
  const got = await c.waitFor((x) => x.t === 'layout' && x.layout.windows[0].name === 'all');
  assert.equal(got.layout.windows[0].sync, true, 'a client edit keeps sync');
  b.pty.emit('exit', 0);
  await c.waitFor((x) => x.t === 'pane' && x.pane.id === b.id && x.pane.state === 'exited');
  const nb = b.pty.writes.length;
  c.send({ t: 'input', pane: a.id, data: 'after-exit' });
  await settle();
  assert.equal(a.pty.writes.at(-1), 'after-exit');
  assert.equal(m.pty.writes.at(-1), 'after-exit');
  assert.equal(b.pty.writes.length, nb, 'the exited pane gets nothing');
});

test('hub: send-to-pane into a synchronized [PC]+[MAC] window asks once, masks for [MAC] only', async () => {
  const send = async (extra) => {
    c.send({ t: 'send-to-pane', req: ++req, ...extra });
    const x = await c.waitFor((y) => y.t === 'sent' && y.req === req);
    assert.equal(interlockCheck(x).ok, true);
    assert.ok(!JSON.stringify(x).includes(JWT));
    return x;
  };
  const na = a.pty.writes.length;
  const nm = m.pty.writes.length;
  let x = await send({ pane: a.id, text: SECRET });
  // Stage 12: label and remote [{ pane, label }] were added; mac stays as the stage 11 alias.
  assert.deepEqual(x, { t: 'sent', pane: a.id, ok: false, warn: 'secret', host: 'pc', label: 'PC', execute: false, remote: [{ pane: m.id, label: 'MAC' }], mac: [m.id], synced: 2, req });
  assert.equal(a.pty.writes.length, na, 'nothing written to the [PC] pane either');
  assert.equal(m.pty.writes.length, nm);
  x = await send({ pane: a.id, text: SECRET, mode: 'masked' });
  assert.equal(x.ok, true);
  assert.equal(x.synced, 2);
  assert.equal(a.pty.writes.at(-1), SECRET, '[PC] panes get the text as is');
  assert.equal(m.pty.writes.at(-1), MASKED);
  x = await send({ pane: m.id, text: SECRET, mode: 'raw', execute: true });
  assert.equal(x.ok, true);
  assert.equal(m.pty.writes.at(-1), `${SECRET}\r`);
  assert.equal(a.pty.writes.at(-1), `${SECRET}\r`);
  assert.match(logs.at(-1), new RegExp(`send-to-pane: unmasked text sent to \\[MAC\\] pane ${m.id} on request`));
  x = await send({ pane: a.id, text: 'pwd' });
  assert.deepEqual(x, { t: 'sent', pane: a.id, ok: true, chars: 3, execute: false, host: 'pc', synced: 2, req });
  x = await send({ pane: lone.id, text: SECRET });
  assert.equal(x.ok, true, 'a [PC] pane outside the window: no question');
  assert.equal(x.synced, undefined);
});

test('hub: buffer-paste and the CLI paste-buffer into a synchronized window follow the same rule', async () => {
  c.send({ t: 'buffer-set', text: SECRET, req: ++req });
  await c.waitFor((x) => x.t === 'buffer-saved' && x.req === req);
  const paste = async (extra) => {
    c.send({ t: 'buffer-paste', req: ++req, ...extra });
    const x = await c.waitFor((y) => y.t === 'sent' && y.req === req);
    assert.equal(interlockCheck(x).ok, true);
    return x;
  };
  const na = a.pty.writes.length;
  let x = await paste({ pane: a.id });
  assert.equal(x.warn, 'secret');
  assert.deepEqual(x.mac, [m.id]);
  assert.equal(x.buffer, 'buffer0');
  assert.equal(a.pty.writes.length, na);
  x = await paste({ pane: a.id, name: 'buffer0', mode: 'masked' });
  assert.equal(x.ok, true);
  assert.equal(x.synced, 2);
  assert.equal(a.pty.writes.at(-1), SECRET);
  assert.equal(m.pty.writes.at(-1), MASKED);
  let r = await cmd(`paste-buffer -t ${a.id}`);
  assert.equal(r.ok, false);
  assert.match(r.error, /synchronized window with \[MAC\] pane/);
  r = await cmd(`paste-buffer --mask -t ${m.id}`);
  assert.equal(r.ok, true, r.error);
  assert.equal(r.output, 'pasted into 2 synchronized panes');
  r = await cmd(`send-keys -t ${a.id} 'echo ok' Enter`);
  assert.equal(r.output, 'sent to 2 synchronized panes');
  assert.equal(m.pty.writes.at(-1), 'echo ok\r');
  r = await cmd('setw -t 0 synchronize-panes off');
  assert.equal(r.ok, true, r.error);
  x = await paste({ pane: a.id });
  assert.equal(x.ok, true, 'off again: a [PC] pane alone, no question');
  assert.equal(x.synced, undefined);
});
