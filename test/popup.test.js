// Stage 11 display-popup: the size helpers, the popup keys, the interlock rule for the popup
// message, and a real hub where the popup pane stays out of every window, is marked by list-panes -a,
// follows the [MAC] secret rule, and closes cleanly on the close message, on exit with -E and by
// kill-pane. The CLI without a browser page gets a clear refusal.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import * as L from '../public/layout.js';
import { popupPercent, popupRect, popupCells, orphanPanes, adoptOrphans } from '../public/ui.js';
import { popupCommand, PrefixHandler, KEY_HELP } from '../public/keys.js';
import { interlockCheck, GUARDED } from '../src/interlock.js';
import { findCommand, commandNames } from '../src/commands.js';
import { run as cliRun } from '../src/cli.js';
import { startHub } from '../src/server.js';
import { wsConnect } from './wsclient.js';

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJvbWVyIn0.c2lnbmF0dXJlLXZhbHVl';
const SECRET = `curl -H "Authorization: Bearer ${JWT}" https://x.example`;
const MASKED = 'curl -H "Authorization: Bearer ****" https://x.example';

// ---------------------------------------------------------------- pure helpers

test('popupPercent: numbers and N% clamped to 20-95, default when missing, null for junk', () => {
  assert.equal(popupPercent(undefined, 80), 80);
  assert.equal(popupPercent(undefined, 60), 60);
  assert.equal(popupPercent('80%', 60), 80);
  assert.equal(popupPercent(' 70 ', 60), 70);
  assert.equal(popupPercent(150, 60), 95);
  assert.equal(popupPercent('5', 60), 20);
  assert.equal(popupPercent('0', 60), 20);
  assert.equal(popupPercent('50.6', 60), 51);
  for (const bad of ['abc', '', '%', '-10', '80px', '1e3', null, {}, []]) assert.equal(popupPercent(bad, 60), null, JSON.stringify(bad));
});

test('popupRect: centred box in percent of the page; popupCells: start size from the window', () => {
  assert.deepEqual(popupRect(80, 60), { left: 10, top: 20, width: 80, height: 60 });
  assert.deepEqual(popupRect(100, 'x'), { left: 2.5, top: 20, width: 95, height: 60 }, 'clamped, junk falls back to the default');
  assert.deepEqual(popupRect(undefined, undefined), { left: 10, top: 20, width: 80, height: 60 });
  assert.deepEqual(popupCells({ cols: 100, rows: 40 }, 80, 60), { cols: 80, rows: 24 });
  assert.deepEqual(popupCells(null, 80, 60), { cols: 96, rows: 19 }, 'no window: 120 x 32');
  assert.deepEqual(popupCells({ cols: 10, rows: 4 }, 20, 20), { cols: 20, rows: 5 }, 'never below 20 x 5');
});

test('popup keys: P opens it, prefix Esc / x / P close it, other prefix keys wait', () => {
  const h = new PrefixHandler('C-b', {});
  const key = (k) => { h.keydown({ key: 'b', ctrlKey: true }); return h.keydown({ key: k }); };
  assert.deepEqual(key('P'), { cmd: 'run', line: 'display-popup' });
  assert.deepEqual(key('Escape'), { cmd: 'close-popup' });
  assert.equal(popupCommand(key('Escape')), 'close');
  assert.equal(popupCommand(key('x')), 'close');
  assert.equal(popupCommand(key('P')), 'close', 'P again toggles it off');
  assert.equal(popupCommand({ cmd: 'run', line: 'popup -E' }), 'close');
  assert.equal(popupCommand({ cmd: 'run', line: 'popupish' }), 'blocked');
  assert.equal(popupCommand(key('b')), 'pass', 'prefix twice: the prefix goes into the popup');
  // Stage 13: q (display-panes), f (find-window) and r (reload-config) act on the window behind, so
  // they wait like the other prefix keys; an unbound key (y, was q) still only cancels the prefix.
  for (const k of ['?', ':', 'd', 'y']) assert.equal(popupCommand(key(k)), 'pass', k);
  for (const k of ['%', '"', 'z', 'c', 'n', '[', ']', 's', '1', ' ', 'q', 'f', 'r']) assert.equal(popupCommand(key(k)), 'blocked', k);
  assert.equal(popupCommand(null), 'pass');
  assert.ok(KEY_HELP.some(([k, what]) => k === 'P' && /Esc/.test(what)));
  assert.equal(findCommand('popup')?.name, 'display-popup');
  assert.ok(commandNames().includes('display-popup'));
});

test('interlock: popup message is null or { pane, w, h, closeOnExit } only', () => {
  assert.ok(GUARDED.has('popup'));
  assert.equal(interlockCheck({ t: 'popup', popup: null }).ok, true);
  assert.equal(interlockCheck({ t: 'popup', popup: { pane: 3, w: 80, h: 60, closeOnExit: false } }).ok, true);
  for (const bad of [
    { t: 'popup' },
    { t: 'popup', popup: { pane: 3, w: 80, h: 60, closeOnExit: false, command: 'calc' } },
    { t: 'popup', popup: { pane: 3, w: 10, h: 60, closeOnExit: false } },
    { t: 'popup', popup: { pane: 3, w: 80, h: 99, closeOnExit: false } },
    { t: 'popup', popup: { pane: 'x', w: 80, h: 60, closeOnExit: false } },
    { t: 'popup', popup: { pane: 3, w: 80, h: 60 } },
    { t: 'popup', popup: 'yes' },
    { t: 'popup', popup: null, text: 'hi' },
    { t: 'hello', popup: { pane: 0, w: 80, h: 60, closeOnExit: true } },
  ]) assert.equal(interlockCheck(bad).ok, false, JSON.stringify(bad));
});

test('orphanPanes / adoptOrphans never put a popup pane into a window', () => {
  const lay = L.addWindow(L.emptyLayout(), { pane: 1, workspace: 'home' });
  const infos = [{ id: 1, workspace: 'home' }, { id: 2, workspace: 'home', popup: true }, { id: 3, workspace: 'home' }];
  assert.deepEqual(orphanPanes(lay, infos), [3]);
  const a = adoptOrphans(lay, infos);
  assert.deepEqual(a.windows.flatMap((w) => L.leaves(w.root)), [1, 3]);
  assert.equal(adoptOrphans(lay, infos.slice(0, 2)), lay, 'only the popup left over: nothing to adopt');
});

// ---------------------------------------------------------------- a real hub

let root, runDir, hub, port, c;
const ptys = [];
const logs = [];
class FakePty extends EventEmitter {
  constructor(o) { super(); this.opts = o; this.writes = []; }
  write(d) { this.writes.push(d); }
  resize() {}
  kill() { setImmediate(() => this.emit('exit', 1)); }
}
const headers = () => ({ Origin: `http://127.0.0.1:${port}`, Cookie: `qmux_${port}=${hub.info.token}` });

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'qmux-s11popup-'));
  runDir = path.join(root, 'run');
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
});

after(() => {
  if (c) c.socket.destroy();
  hub.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

let req = 0;
async function settle() { const id = ++req; c.send({ t: 'ping', id }); await c.waitFor((m) => m.t === 'pong' && m.id === id); }
async function cmd(line) { const r = ++req; c.send({ t: 'cmd', line, req: r }); return c.waitFor((m) => m.t === 'cmd-result' && m.req === r); }
const windowLeaves = () => hub.layout().windows.flatMap((w) => L.leaves(w.root));

test('hub: qmux popup with no browser page connected is refused, nothing starts', async () => {
  const out = [];
  const err = [];
  const code = await cliRun(['popup'], { env: { QMUX_RUN_DIR: runDir }, out: (s) => out.push(s), err: (s) => err.push(s) });
  assert.equal(code, 1);
  assert.match(err.join(''), /no browser page is connected/);
  assert.equal(ptys.length, 0);
  assert.equal(hub.cmdCtx.popup(), null);
});

let a, pop;
test('hub: display-popup refuses extra arguments, unknown profiles and bad sizes', async () => {
  c = await wsConnect({ port, headers: headers() });
  const hello = await c.waitFor((m) => m.t === 'hello');
  assert.equal(hello.popup, null);
  c.send({ t: 'spawn', workspace: 'home', profile: 'sh', cols: 80, rows: 24, req: ++req });
  a = (await c.waitFor((m) => m.t === 'spawned' && m.req === req)).pane.id;
  c.send({ t: 'layout', layout: L.addWindow(L.emptyLayout(), { pane: a, workspace: 'home' }) });
  await c.waitFor((m) => m.t === 'layout' && m.layout.windows.length === 1);
  const n = ptys.length;
  let r = await cmd('popup sh');
  assert.equal(r.ok, false);
  assert.match(r.error, /no shell command: qmux never runs OS programs/);
  r = await cmd('display-popup -E "powershell -c calc"');
  assert.match(r.error, /no shell command/);
  r = await cmd('display-popup -p nope');
  assert.match(r.error, /not a profile: nope/);
  r = await cmd('popup -w abc');
  assert.match(r.error, /-w must be a percentage/);
  r = await cmd('popup -h 60px');
  assert.match(r.error, /-h must be a percentage/);
  r = await cmd('popup -c /tmp');
  assert.match(r.error, /unknown flag -c/);
  assert.equal(ptys.length, n, 'nothing was started');
});

test('hub: a popup pane opens from a profile, broadcast to every page, sizes clamped', async () => {
  const r = await cmd('display-popup -w 150 -h 10 -p z');
  assert.equal(r.ok, true, r.error);
  const msg = await c.waitFor((m) => m.t === 'popup');
  pop = msg.popup.pane;
  assert.deepEqual(msg, { t: 'popup', popup: { pane: pop, w: 95, h: 20, closeOnExit: false } });
  assert.equal(interlockCheck(msg).ok, true);
  assert.match(r.output, new RegExp(`^popup: pane %${pop} \\(z\\) 95% x 20% on 1 page; prefix Esc closes it$`));
  const info = hub.panes.get(pop).info;
  assert.equal(info.popup, true);
  assert.equal(info.host, 'mac');
  assert.equal(info.profile, 'z');
  assert.deepEqual([ptys.at(-1).opts.cols, ptys.at(-1).opts.rows], [76, 5], 'start size from the window cells');
  assert.match((await cmd('popup')).error, new RegExp(`a popup is already open \\(pane %${pop}\\)`));
  // A page that connects later sees it in hello, and does not adopt it into a window.
  const c2 = await wsConnect({ port, headers: headers() });
  const hello = await c2.waitFor((m) => m.t === 'hello');
  c2.socket.destroy();
  assert.deepEqual(hello.popup, msg.popup);
  assert.equal(interlockCheck(hello).ok, true);
  assert.ok(hello.panes.some((p) => p.id === pop && p.popup === true));
  assert.equal(adoptOrphans(hello.layout, hello.panes), hello.layout);
});

test('hub: the popup pane never goes into a window; list-panes -a marks it', async () => {
  assert.ok(!windowLeaves().includes(pop));
  const before = JSON.stringify(hub.layout().windows);
  c.send({ t: 'layout', layout: L.addWindow(hub.layout(), { pane: pop, workspace: 'home' }) });
  const got = await c.waitFor((m) => m.t === 'layout');
  assert.ok(!got.layout.windows.some((w) => L.leaves(w.root).includes(pop)), 'a client layout cannot place it');
  assert.equal(JSON.stringify(hub.layout().windows), before, 'the windows are as before (only the id counter may move)');
  for (const line of [`split-window -t ${pop}`, `select-pane -t %${pop}`, `swap-pane -s ${pop} -t ${a}`, `swap-pane -t ${pop}`,
    `resize-pane -L -t ${pop}`, `resize-pane -Z -t ${pop}`, `break-pane -s ${pop}`, `join-pane -s ${pop} -t ${a}`, `join-pane -s ${a} -t ${pop}`]) {
    const r = await cmd(line);
    assert.equal(r.ok, false, line);
    assert.match(r.error, new RegExp(`pane %${pop} is a popup; it is never placed in a window`), line);
  }
  assert.ok(!windowLeaves().includes(pop));
  const lsp = (await cmd('list-panes')).output;
  assert.ok(!lsp.includes(`%${pop} `), 'not a window pane');
  const all = (await cmd('list-panes -a')).output.split('\n');
  assert.equal(all.length, 2);
  assert.match(all[0], new RegExp(`^0\\.0: %${a} \\[PC\\]`));
  assert.match(all[1], new RegExp(`^popup: %${pop} \\[MAC\\] zsh 76x5 \\w+ \\[home\\] \\(popup\\)$`));
  assert.ok(!(await cmd('choose-tree')).output.includes(`%${pop} `), 'choose-tree lists window panes only');
  assert.match((await cmd('lsw')).output, /\(1 pane\)/);
});

test('hub: keys and sends reach the popup pane; the [MAC] secret rule applies to it', async () => {
  const p = hub.panes.get(pop).pty;
  const pa = hub.panes.get(a).pty;
  const na = pa.writes.length;
  c.send({ t: 'input', pane: pop, data: 'q' });
  await settle();
  assert.equal(p.writes.at(-1), 'q');
  assert.equal(pa.writes.length, na, 'the window pane behind gets nothing');
  const np = p.writes.length;
  let r = await cmd(`send-keys -t ${pop} '${SECRET}'`);
  assert.equal(r.ok, false);
  assert.match(r.error, new RegExp(`pane ${pop} is \\[MAC\\] and the text holds a secret`));
  assert.equal(p.writes.length, np, 'nothing written');
  r = await cmd(`send-keys --mask -t ${pop} '${SECRET}'`);
  assert.equal(r.ok, true, r.error);
  assert.equal(p.writes.at(-1), MASKED);
  c.send({ t: 'send-to-pane', pane: pop, text: SECRET, req: ++req });
  const sent = await c.waitFor((m) => m.t === 'sent' && m.req === req);
  assert.equal(sent.warn, 'secret');
  assert.ok(!JSON.stringify(sent).includes(JWT));
  r = await cmd(`set-buffer '${SECRET}'`);
  assert.equal(r.ok, true, r.error);
  assert.match((await cmd(`paste-buffer -t ${pop}`)).error, /is \[MAC\]/);
});

test('hub: the close message closes the popup cleanly (no orphan, no late pane update)', async () => {
  c.send({ t: 'close', pane: pop });
  await c.waitFor((m) => m.t === 'closed' && m.pane === pop);
  const gone = await c.waitFor((m) => m.t === 'popup');
  assert.deepEqual(gone, { t: 'popup', popup: null });
  assert.equal(interlockCheck(gone).ok, true);
  await new Promise((r) => setTimeout(r, 30)); // the killed fake process exits on setImmediate
  await settle();
  assert.equal(hub.cmdCtx.popup(), null);
  assert.equal(hub.panes.get(pop), undefined, 'gone from the registry');
  assert.ok(!hub.panes.list().some((x) => x.id === pop));
  assert.ok(!c.messages.some((m) => m.t === 'pane' && m.pane.id === pop && m.pane.state === 'exited'), 'no update after closed');
  assert.deepEqual(windowLeaves(), [a]);
  assert.ok(!(await cmd('list-panes -a')).output.includes('(popup)'));
});

test('hub: -E closes the popup when its program exits; the default profile is the current pane\'s', async () => {
  const r = await cmd('popup -E');
  assert.equal(r.ok, true, r.error);
  assert.match(r.output, /\(sh\) 80% x 60% .*and so does its exit$/);
  const msg = await c.waitFor((m) => m.t === 'popup' && m.popup);
  const id = msg.popup.pane;
  assert.equal(msg.popup.closeOnExit, true);
  assert.equal(hub.panes.get(id).info.host, 'pc');
  hub.panes.get(id).pty.emit('exit', 0);
  await c.waitFor((m) => m.t === 'closed' && m.pane === id);
  assert.deepEqual(await c.waitFor((m) => m.t === 'popup'), { t: 'popup', popup: null });
  assert.equal(hub.panes.get(id), undefined);
  assert.equal(hub.cmdCtx.popup(), null);
});

test('hub: without -E an exited popup stays open until closed; kill-pane -t closes it too', async () => {
  assert.equal((await cmd('popup -w 50%')).ok, true);
  const id = (await c.waitFor((m) => m.t === 'popup' && m.popup)).popup.pane;
  hub.panes.get(id).pty.emit('exit', 3);
  const upd = await c.waitFor((m) => m.t === 'pane' && m.pane.id === id && m.pane.state === 'exited');
  assert.equal(upd.pane.exitCode, 3);
  await settle();
  assert.deepEqual(hub.cmdCtx.popup(), { pane: id, w: 50, h: 60, closeOnExit: false }, 'still open, showing the exit');
  const r = await cmd(`kill-pane -t ${id}`);
  assert.equal(r.ok, true, r.error);
  await c.waitFor((m) => m.t === 'closed' && m.pane === id);
  assert.deepEqual(await c.waitFor((m) => m.t === 'popup'), { t: 'popup', popup: null });
  assert.equal(hub.panes.get(id), undefined);
  assert.deepEqual(windowLeaves(), [a], 'the window pane is untouched');
});
