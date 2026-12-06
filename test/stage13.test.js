// Stage 13.1: tmux behaviour fixes and missing core commands. -d keeps the current window and the
// active pane (split-window, new-window, join-pane, break-pane), resize-pane -Z is the same toggle as
// Ctrl+B z, display-panes (Ctrl+B q), find-window (Ctrl+B f, masked matches, interlock), reload-config
// (Ctrl+B r, line-numbered errors, the hub keeps running) and Ctrl+Shift+V into remote panes through
// the hub's send-to-pane secret check.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import * as L from '../public/layout.js';
import { clipboardRoute, paneAtIndex, findJump } from '../public/ui.js';
import { PrefixHandler, KEY_HELP, DEFAULT_LINES, DISPLAY_PANES_MS, displayPanesKey, findKey, popupCommand } from '../public/keys.js';
import { runLine, defaultOptions, findCommand, commandNames, findMatcher, OPTIONS } from '../src/commands.js';
import { interlockCheck, GUARDED } from '../src/interlock.js';
import { run as cliRun } from '../src/cli.js';
import { startHub } from '../src/server.js';
import { wsConnect } from './wsclient.js';

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJvbWVyIn0.c2lnbmF0dXJlLXZhbHVl';
const SECRET = `curl -H "Authorization: Bearer ${JWT}" https://x.example`;
const MASKED = 'curl -H "Authorization: Bearer ****" https://x.example';

// A fake hub context: window A = panes 1, 2 (2 active), window B = panes 3, 4 (3 active), A current.
function fakeCtx({ hosts = {}, screens = {} } = {}) {
  const panes = new Map();
  let next = 1;
  const ctx = {
    logs: [], conf: {},
    options: defaultOptions({ prefix: 'C-b' }),
    bindings: {},
    profiles: ['sh', 'zsh'],
    workspaces: [{ id: 'home', type: 'general' }],
    defaults: { profile: 'sh', workspace: 'home' },
    layout: () => lay,
    setLayout: (l) => { lay = L.sanitizeLayout(l, new Set(panes.keys())); },
    panes: () => [...panes.values()],
    pane: (id) => panes.get(id) || null,
    spawn: ({ profile, workspace, cols, rows }) => {
      const id = next++;
      const info = { id, host: hosts[id] || 'pc', profile, workspace, title: `${profile}-${id}`, cols, rows, state: 'running' };
      panes.set(id, info);
      return info;
    },
    closePane: (id) => { panes.delete(id); lay = L.removePane(lay, id); },
    input: () => true,
    capture: async (id) => screens[id] ?? `screen of ${id}`,
    setOption: (k, v) => { ctx.options[k] = v; },
    setBinding: (k, v) => { if (v === undefined) delete ctx.bindings[k]; else ctx.bindings[k] = v; },
    readConf: (arg) => {
      const name = arg ?? 'qmux.conf';
      if (!Object.hasOwn(ctx.conf, name)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return { label: name, text: ctx.conf[name] };
    },
    log: (l) => ctx.logs.push(l),
  };
  let lay = L.emptyLayout();
  for (let i = 0; i < 4; i++) ctx.spawn({ profile: 'sh', workspace: 'home', cols: 100, rows: 30 });
  lay = L.addWindow(lay, { pane: 1, workspace: 'home', name: 'editor' });
  lay = L.splitPane(lay, 1, 2, 'row');
  lay = L.addWindow(lay, { pane: 3, workspace: 'home', name: 'build' });
  lay = L.splitPane(lay, 3, 4, 'row');
  lay = L.selectPane(lay, 3);
  lay = L.selectWindow(lay, lay.windows[0].id);
  return ctx;
}
const run = (ctx, line) => runLine(ctx, line);
const winOf = (ctx, pane) => L.windowOfPane(ctx.layout(), pane);

// ---------------------------------------------------------------- -d focus fix

test('split-window -d -t <pane in another window>: current window and active panes stay', async () => {
  const ctx = fakeCtx();
  const cur = ctx.layout().current;
  const r = await run(ctx, 'split-window -d -h -t 4');
  assert.equal(r.ok, true, r.error);
  assert.equal(ctx.layout().current, cur, 'the current window did not change');
  assert.equal(L.currentWindow(ctx.layout()).active, 2, 'nor its active pane');
  const b = winOf(ctx, 4);
  assert.deepEqual(L.leaves(b.root), [3, 4, 5], 'the new pane is in the target window');
  assert.equal(b.active, 3, 'the target window keeps its active pane (not the target, not the new pane)');
  // Without -d: the new pane becomes active and its window current (tmux).
  await run(ctx, 'split-window -t 4');
  assert.equal(ctx.layout().current, b.id);
  assert.equal(winOf(ctx, 4).active, 6);
});

test('split-window -d in the current window keeps the active pane', async () => {
  const ctx = fakeCtx();
  await run(ctx, 'split-window -d -t 1');
  assert.equal(L.currentWindow(ctx.layout()).active, 2);
  assert.deepEqual(L.leaves(L.currentWindow(ctx.layout()).root).sort(), [1, 2, 5]);
});

test('new-window -d, break-pane -d and join-pane -d keep the current window too', async () => {
  let ctx = fakeCtx();
  const cur = ctx.layout().current;
  await run(ctx, 'new-window -d');
  assert.equal(ctx.layout().current, cur);
  assert.equal(ctx.layout().windows.length, 3);
  await run(ctx, 'break-pane -d -s 4');
  assert.equal(ctx.layout().current, cur);
  assert.equal(ctx.layout().windows.length, 4);
  ctx = fakeCtx();
  await run(ctx, 'join-pane -d -s 1 -t 4');
  assert.equal(ctx.layout().current, ctx.layout().windows[0].id, 'window A is still current');
  assert.equal(L.currentWindow(ctx.layout()).active, 2);
  assert.equal(winOf(ctx, 4).active, 3, 'the destination window keeps its active pane');
  ctx = fakeCtx();
  await run(ctx, 'join-pane -s 1 -t 4');
  assert.equal(ctx.layout().current, winOf(ctx, 4).id, 'without -d the destination window becomes current');
  assert.equal(winOf(ctx, 4).active, 1);
});

test('keepFocus: restores the current window and listed windows\' active panes only when they still exist', () => {
  let s = L.addWindow(L.emptyLayout(), { pane: 1, workspace: 'h' });
  s = L.splitPane(s, 1, 2, 'row');
  s = L.selectPane(s, 1);
  const before = s;
  const after1 = L.splitPane(L.addWindow(s, { pane: 3, workspace: 'h' }), 2, 4, 'col');
  const kept = L.keepFocus(before, after1, [before.windows[0].id]);
  assert.equal(kept.current, before.current);
  assert.equal(L.findWindow(kept, before.current).active, 1);
  const gone = L.removePane(L.removePane(before, 1), 2);
  assert.equal(L.keepFocus(before, gone).current, null, 'a window that is gone is not brought back');
});

// ---------------------------------------------------------------- resize-pane -Z parity

test('resize-pane -Z is the same toggle as Ctrl+B z (layout.js zoomPane)', async () => {
  const ctx = fakeCtx();
  const start = ctx.layout();
  const r = await run(ctx, 'resize-pane -Z -t 1');
  assert.equal(r.ok, true);
  assert.deepEqual(ctx.layout(), L.zoomPane(start, 1), 'the command and the key make the same layout');
  const a = L.currentWindow(ctx.layout());
  assert.equal(a.zoom, true);
  assert.equal(a.active, 1, 'zooming in zooms the target pane: it becomes active');
  await run(ctx, 'resize-pane -Z');
  assert.equal(L.currentWindow(ctx.layout()).zoom, false);
  assert.equal(L.currentWindow(ctx.layout()).active, 1, 'zooming out keeps the active pane');
  // In another window: that window zooms, the current one stays current.
  await run(ctx, 'resize-pane -Z -t 4');
  assert.equal(ctx.layout().current, start.current);
  assert.equal(winOf(ctx, 4).zoom, true);
  assert.equal(winOf(ctx, 4).active, 4);
  // One pane: nothing to zoom, the same words as the page's flash.
  await run(ctx, 'break-pane -s 2');
  const one = await run(ctx, 'resize-pane -Z -t 2');
  assert.deepEqual(one, { ok: true, output: L.ZOOM_ONE });
  assert.equal(winOf(ctx, 2).zoom, false);
  assert.equal(L.zoomPane(ctx.layout(), 2), ctx.layout());
});

// ---------------------------------------------------------------- display-panes

test('display-panes: action, duration from display-panes-time or -d, CLI text', async () => {
  const ctx = fakeCtx({ hosts: { 2: 'mac' } });
  let r = await run(ctx, 'display-panes');
  assert.equal(r.ok, true);
  assert.equal(r.action, 'display-panes');
  assert.equal(r.duration, DISPLAY_PANES_MS);
  assert.equal(r.output, '0: %1 [PC] sh-1\n1: %2 [MAC] sh-2 (active)');
  assert.equal(interlockCheck({ t: 'cmd-result', req: 1, ...r }).ok, true);
  assert.equal((await run(ctx, 'set display-panes-time 2500')).ok, true);
  assert.equal((await run(ctx, 'displayp')).duration, 2500);
  assert.equal((await run(ctx, 'display-panes -d 300')).duration, 300);
  assert.match((await run(ctx, 'display-panes -d 50')).error, /from 100 to 10000/);
  assert.match((await run(ctx, 'set display-panes-time 0')).error, /from 100 to 10000/);
  assert.match((await run(ctx, 'display-panes "#{pane_id}"')).error, /too many arguments/);
  assert.ok(OPTIONS['display-panes-time']);
  assert.match((await run(ctx, 'show-options display-panes-time')).output, /^display-panes-time 2500$/);
});

test('display-panes keys: a digit picks a pane by index, anything else closes', () => {
  assert.deepEqual(displayPanesKey({ key: '1' }), { action: 'select', index: 1 });
  assert.deepEqual(displayPanesKey({ key: '0' }), { action: 'select', index: 0 });
  assert.deepEqual(displayPanesKey({ key: 'Escape' }), { action: 'exit' });
  assert.deepEqual(displayPanesKey({ key: 'x' }), { action: 'exit' });
  assert.deepEqual(displayPanesKey({ key: '1', ctrlKey: true }), { action: 'exit' });
  assert.deepEqual(displayPanesKey({ key: 'Shift' }), { action: 'ignore' });
  const s = fakeCtx().layout();
  const w = L.currentWindow(s);
  assert.equal(paneAtIndex(w, 0), 1);
  assert.equal(paneAtIndex(w, 1), 2);
  assert.equal(paneAtIndex(w, 2), null);
  assert.equal(paneAtIndex(null, 0), null);
});

// ---------------------------------------------------------------- find-window

test('find-window: names, titles and masked screen text; -N / -T / -C narrow it', async () => {
  const ctx = fakeCtx({
    hosts: { 4: 'mac' },
    screens: { 1: 'PS> npm test\nall 12 tests passed', 3: `$ make\nAuthorization: Bearer ${JWT}\nbuild ok`, 4: 'tail -f build.log\nbuild ok' },
  });
  let r = await run(ctx, 'find-window build');
  assert.equal(r.ok, true, r.error);
  assert.equal(r.action, 'find-window');
  assert.deepEqual(r.matches.map((m) => [m.index, m.pane, m.kind]), [[1, 3, 'name'], [1, 3, 'content'], [1, 4, 'content'], [1, 4, 'content']]);
  assert.equal(r.matches[0].window, ctx.layout().windows[1].id);
  assert.match(r.output, /^1: %4 \[MAC\] content: tail -f build\.log$/m);
  assert.equal(interlockCheck({ t: 'cmd-result', req: 7, ...r }).ok, true);
  r = await run(ctx, 'find-window -N build');
  assert.deepEqual(r.matches.map((m) => m.kind), ['name']);
  r = await run(ctx, 'find-window -T sh-2');
  assert.deepEqual(r.matches.map((m) => [m.pane, m.kind]), [[2, 'title']]);
  r = await run(ctx, 'find-window -C passed');
  assert.deepEqual(r.matches.map((m) => [m.pane, m.text]), [[1, 'all 12 tests passed']]);
  // Glob and smart case.
  assert.deepEqual((await run(ctx, 'find-window -C "npm*test"')).matches.map((m) => m.pane), [1]);
  assert.equal((await run(ctx, 'find-window -C Build')).ok, false, 'a capital letter makes it case-sensitive');
  assert.equal((await run(ctx, 'find-window -i -C BUILD')).ok, true);
  assert.match((await run(ctx, 'find-window zzz-nothing')).error, /nothing matches "zzz-nothing" in window names, pane titles, screen text/);
  assert.match((await run(ctx, 'find-window -r "b.*d"')).error, /-r .* not available/);
  assert.match((await run(ctx, 'find-window')).error, /^usage: find-window/);
  assert.ok(commandNames().includes('find-window') && commandNames().includes('findw'));
});

test('find-window: the screen text is masked before matching, so a secret is never shown or probed', async () => {
  const ctx = fakeCtx({ screens: { 3: `$ curl\nAuthorization: Bearer ${JWT}\n` } });
  const r = await run(ctx, 'find-window -C Authorization');
  assert.equal(r.ok, true);
  assert.equal(r.matches[0].text, 'Authorization: Bearer ****');
  assert.ok(!JSON.stringify(r).includes(JWT));
  assert.equal((await run(ctx, 'find-window -C eyJhbGciOiJIUzI1NiJ9')).ok, false, 'the token itself is not there to find');
  // A window name or pane title that holds a secret is masked as well.
  ctx.pane(1).title = `token ${JWT}`;
  const t = await run(ctx, 'find-window -T token');
  assert.equal(t.matches[0].text, 'token ****');
  assert.equal((await run(ctx, `find-window -T ${JWT.slice(0, 20)}`)).ok, false);
});

test('find-window: a long line becomes a short snippet around the match; at most 200 matches', async () => {
  const long = `${'a'.repeat(300)} needle ${'b'.repeat(300)}`;
  const many = Array.from({ length: 50 }, (_, i) => `needle ${i}`).join('\n');
  const ctx = fakeCtx({ screens: { 1: long, 2: many, 3: many, 4: many } });
  const r = await run(ctx, 'find-window -C needle');
  const first = r.matches[0];
  assert.ok(first.text.length <= 166 && first.text.includes('needle') && first.text.startsWith('...'), first.text);
  assert.equal(r.matches.filter((m) => m.pane === 2).length, 5, 'five lines per pane at most');
  assert.ok(r.matches.length <= 200);
  const m = findMatcher('a?c*');
  assert.equal(m('xxabcdef'), 2);
  assert.equal(m('a.c'), 0);
  assert.equal(findMatcher('a.b')('axb'), -1, 'a dot is a plain dot');
  assert.equal(findMatcher('(x|y)+$')('(x|y)+$ literal'), 0, 'no regular expression syntax');
  assert.equal(findMatcher('*')('  '), -1);
  assert.equal(findMatcher('**')('x'), 0);
  assert.throws(() => findMatcher(''), /give something to find/);
  // Many wildcards over a long line that does not match: still instant (no backtracking).
  const t0 = Date.now();
  assert.equal(findMatcher(`${'*a'.repeat(90)}*b`)('a'.repeat(1000)), -1);
  assert.ok(Date.now() - t0 < 500);
});

test('find-window sheet keys and the jump', () => {
  assert.deepEqual(findKey({ key: 'j' }), { action: 'move', n: 1 });
  assert.deepEqual(findKey({ key: 'ArrowUp' }), { action: 'move', n: -1 });
  assert.deepEqual(findKey({ key: 'Enter' }), { action: 'jump' });
  assert.deepEqual(findKey({ key: 'Escape' }), { action: 'exit' });
  assert.deepEqual(findKey({ key: 'q' }), { action: 'exit' });
  assert.deepEqual(findKey({ key: 'j', ctrlKey: true }), { action: 'ignore' });
  const s = fakeCtx().layout();
  const b = s.windows[1];
  const to4 = findJump(s, { window: b.id, pane: 4 });
  assert.equal(to4.current, b.id);
  assert.equal(L.currentWindow(to4).active, 4);
  assert.equal(findJump(s, { window: b.id, pane: 99 }).current, b.id, 'the pane is gone: its window');
  assert.equal(findJump(s, { window: 99, pane: 99 }), null);
});

test('interlock: cmd-result carries only known fields; matches are exact and masked', () => {
  assert.ok(GUARDED.has('cmd-result'));
  const m = { window: 2, index: 1, pane: 3, kind: 'content', text: 'build ok' };
  assert.equal(interlockCheck({ t: 'cmd-result', req: 1, ok: true, output: 'x', action: 'find-window', matches: [m] }).ok, true);
  assert.equal(interlockCheck({ t: 'cmd-result', req: 1, ok: true, output: '', action: 'choose-tree', mode: 's' }).ok, true);
  for (const bad of [
    { t: 'cmd-result', ok: true, output: '', screen: 'whole screen' },
    { t: 'cmd-result', ok: true, output: '', matches: [{ ...m, text: `Bearer ${JWT}` }] },
    { t: 'cmd-result', ok: true, output: '', matches: [{ ...m, host: 'user@vps.example' }] },
    { t: 'cmd-result', ok: true, output: '', matches: [{ ...m, kind: 'scrollback' }] },
    { t: 'cmd-result', ok: true, output: '', matches: [{ ...m, pane: 'x' }] },
    { t: 'cmd-result', ok: true, output: '', matches: [{ ...m, text: 'y'.repeat(500) }] },
    { t: 'cmd-result', ok: true, output: '', matches: 'build' },
    { t: 'cmd-result', ok: true, output: '', duration: 1.5 },
    { t: 'cmd-result', ok: true, output: '', action: 'Open Calc' },
  ]) assert.equal(interlockCheck(bad).ok, false, JSON.stringify(bad));
});

// ---------------------------------------------------------------- reload-config

test('reload-config: runs qmux.conf again, bad lines with their numbers, a summary first', async () => {
  const ctx = fakeCtx();
  assert.match((await run(ctx, 'reload-config')).error, /^reload-config: qmux\.conf not loaded: there is no such file in the run folder$/);
  ctx.conf['qmux.conf'] = 'set -g base-index 1\nbind m select-layout tiled\n';
  let r = await run(ctx, 'reload-config');
  assert.deepEqual(r, { ok: true, output: 'qmux.conf reloaded: 2 commands' });
  assert.equal(ctx.options['base-index'], 1);
  ctx.conf['qmux.conf'] = ['set -g base-index 2', 'frobnicate', '# fine', 'run-shell calc', 'set mouse "off'].join('\n');
  r = await run(ctx, 'reload-config');
  assert.equal(r.ok, false);
  const lines = r.error.split('\n');
  assert.equal(lines[0], 'qmux.conf reloaded: 1 command, 3 bad lines');
  assert.match(lines[1], /^qmux\.conf:2: unknown command: frobnicate/);
  assert.match(lines[2], /^qmux\.conf:4: run-shell is not available/);
  assert.match(lines[3], /^qmux\.conf:5: missing closing quote/);
  assert.equal(ctx.options['base-index'], 2, 'the good lines ran');
  assert.ok(ctx.logs.includes('reload-config: qmux.conf reloaded: 1 command, 3 bad lines'));
  // A conf that reloads itself stops at the nesting limit instead of looping.
  ctx.conf['qmux.conf'] = 'reload-config';
  r = await run(ctx, 'reload-config');
  assert.equal(r.ok, false);
  assert.match(r.error, /nested more than 4 deep/);
  assert.equal(findCommand('reload-config').name, 'reload-config');
});

// ---------------------------------------------------------------- keys

test('keys: q, f and r are the new defaults; KEY_HELP and list-keys stay in step with the handler', async () => {
  const h = new PrefixHandler('C-b', {});
  const key = (k) => { h.keydown({ key: 'b', ctrlKey: true }); return h.keydown({ key: k }); };
  assert.deepEqual(key('q'), { cmd: 'display-panes' });
  assert.deepEqual(key('f'), { cmd: 'find-window' });
  assert.deepEqual(key('r'), { cmd: 'run', line: 'reload-config' });
  assert.equal(DEFAULT_LINES.r, 'reload-config');
  // Every printable key the handler acts on is listed in KEY_HELP (digits as 0-9, Space by name).
  const listed = new Set(KEY_HELP.flatMap(([k]) => (k === '0-9' ? [...'0123456789'] : k === 'Space' ? [' '] : k.split(' / '))));
  for (let c = 0x20; c < 0x7f; c++) {
    const ch = String.fromCharCode(c);
    const r = key(ch);
    if (r.cmd === 'cancel' || r.cmd === 'send-prefix') continue;
    assert.ok(listed.has(ch), `prefix ${JSON.stringify(ch)} (${r.cmd}) is missing from KEY_HELP`);
  }
  for (const k of ['q', 'f', 'r']) assert.equal(popupCommand(key(k)), 'blocked', `${k} waits while a popup is open`);
  const ctx = fakeCtx();
  const keys = (await run(ctx, 'list-keys')).output;
  for (const k of ['q', 'f', 'r']) assert.match(keys, new RegExp(`^prefix ${k} {12}`, 'm'));
  await run(ctx, 'bind r split-window');
  assert.match((await run(ctx, 'list-keys')).output, /^prefix r {12}split-window$/m, 'a binding replaces the default line');
});

// ---------------------------------------------------------------- Ctrl+Shift+V routing

test('clipboardRoute: remote panes and synchronized windows that reach one go through the hub', () => {
  let s = L.addWindow(L.emptyLayout(), { pane: 1, workspace: 'h' });
  s = L.splitPane(s, 1, 2, 'row');
  const hosts = { 1: 'pc', 2: 'vps' };
  const hostOf = (id) => hosts[id];
  assert.equal(clipboardRoute(s, 1, hostOf), 'local', 'a [PC] pane in a plain window');
  assert.equal(clipboardRoute(s, 2, hostOf), 'hub', 'a [VPS] pane');
  const sync = L.setSync(s, s.windows[0].id, true);
  assert.equal(clipboardRoute(sync, 1, hostOf), 'hub', 'a [PC] pane whose synchronized window reaches [VPS]');
  assert.equal(clipboardRoute(sync, 1, (id) => (id === 2 ? undefined : 'pc')), 'hub', 'an unknown host counts as remote');
  assert.equal(clipboardRoute(L.setSync(s, s.windows[0].id, true), 1, () => 'pc'), 'local', 'all [PC]: as before');
  assert.equal(clipboardRoute(s, 9, () => 'mac'), 'hub', 'a popup pane (in no window) by its own host');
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
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'qmux-s13-'));
  runDir = path.join(root, 'run');
  fs.mkdirSync(runDir);
  fs.writeFileSync(path.join(runDir, 'qmux.conf'), 'set -g base-index 0\n');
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
  c = await wsConnect({ port, headers: headers() });
  await c.waitFor((m) => m.t === 'hello');
});

after(() => {
  if (c) c.socket.destroy();
  hub.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

let req = 0;
async function cmd(argvOrLine) {
  const r = ++req;
  c.send(Array.isArray(argvOrLine) ? { t: 'cmd', argv: argvOrLine, req: r } : { t: 'cmd', line: argvOrLine, req: r });
  return c.waitFor((m) => m.t === 'cmd-result' && m.req === r);
}
async function cli(args) {
  const out = [];
  const err = [];
  const code = await cliRun(args, { env: { QMUX_RUN_DIR: runDir }, out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, out: out.join(''), err: err.join('') };
}
const ptyOf = (id) => ptys[id - 1]; // one fake PTY per pane, in pane id order

test('hub: split-window -d -t into another window leaves the shared current window alone', async () => {
  assert.equal((await cmd('new-window -n one')).ok, true);
  assert.equal((await cmd('new-window -n two')).ok, true);
  const lay = hub.layout();
  const [one, two] = lay.windows;
  assert.equal(lay.current, two.id);
  const r = await cmd(`split-window -d -h -t ${one.active}`);
  assert.equal(r.ok, true, r.error);
  const after1 = hub.layout();
  assert.equal(after1.current, two.id, 'window two is still current for every page');
  assert.equal(L.findWindow(after1, one.id).active, one.active);
  assert.equal(L.leaves(L.findWindow(after1, one.id).root).length, 2);
});

test('hub: find-window over real pane screens, masked, through the interlock and the CLI', async () => {
  const lay = hub.layout();
  const ids = lay.windows.flatMap((w) => L.leaves(w.root));
  ptyOf(ids[0]).emit('data', Buffer.from(`deploy ready\r\nAuthorization: Bearer ${JWT}\r\n`));
  ptyOf(ids[2]).emit('data', Buffer.from('nothing here\r\n'));
  const r = await cmd(['find-window', '--', 'deploy']);
  assert.equal(r.ok, true, r.error);
  assert.equal(r.action, 'find-window');
  assert.deepEqual(r.matches.map((m) => [m.pane, m.kind, m.text]), [[ids[0], 'content', 'deploy ready']]);
  const a = await cmd(['find-window', '-C', 'Authorization']);
  assert.equal(a.matches[0].text, 'Authorization: Bearer ****');
  assert.ok(!JSON.stringify(a).includes(JWT));
  assert.equal((await cmd(['find-window', JWT.slice(0, 24)])).ok, false);
  assert.equal((await cmd(['find-window', '-N', 'two'])).matches[0].kind, 'name');
  const out = await cli(['find-window', 'deploy']);
  assert.equal(out.code, 0, out.err);
  assert.match(out.out, new RegExp(`^0: %${ids[0]} \\[PC\\] content: deploy ready$`, 'm'));
  assert.ok(!out.out.includes(JWT));
  const none = await cli(['find-window', 'no-such-text-anywhere']);
  assert.equal(none.code, 1);
  assert.match(none.err, /nothing matches/);
});

test('hub: display-panes from the prompt answers the action with the option time', async () => {
  await cmd('set display-panes-time 1500');
  const r = await cmd('display-panes');
  assert.equal(r.ok, true);
  assert.equal(r.action, 'display-panes');
  assert.equal(r.duration, 1500);
  const out = await cli(['display-panes']);
  assert.equal(out.code, 0);
  assert.match(out.out, /^0: %\d+ \[PC\] /m);
});

test('hub: reload-config re-reads qmux.conf live, reports bad lines and never stops the hub', async () => {
  const conf = path.join(runDir, 'qmux.conf');
  fs.writeFileSync(conf, 'set -g base-index 1\nbind m select-layout tiled\n');
  let r = await cmd('reload-config');
  assert.deepEqual([r.ok, r.output], [true, 'qmux.conf reloaded: 2 commands']);
  assert.equal(hub.cmdCtx.options['base-index'], 1);
  fs.writeFileSync(conf, 'set -g base-index 0\nset -g nope 1\nif-shell true calc\n');
  r = await cmd('reload-config');
  assert.equal(r.ok, false);
  assert.match(r.error, /^qmux\.conf reloaded: 1 command, 2 bad lines\nqmux\.conf:2: unknown or unsafe option: nope.*\nqmux\.conf:3: if-shell is not available/);
  assert.ok(logs.some((l) => l === 'reload-config: qmux.conf reloaded: 1 command, 2 bad lines'));
  assert.ok(logs.some((l) => l.startsWith('qmux.conf:3: if-shell')));
  // Not a file, too big, gone: an answer each time, and the hub keeps going.
  fs.rmSync(conf);
  fs.mkdirSync(conf);
  assert.match((await cmd('reload-config')).error, /not loaded: it is not a plain file/);
  fs.rmSync(conf, { recursive: true });
  fs.writeFileSync(conf, `# ${'x'.repeat(70 * 1024)}\n`);
  assert.match((await cmd('reload-config')).error, /not loaded: it is larger than 64 KB/);
  fs.rmSync(conf);
  const out = await cli(['reload-config']);
  assert.equal(out.code, 1);
  assert.match(out.err, /there is no such file in the run folder/);
  assert.ok(!out.err.includes(root), 'no folder path in the answer');
  const id = ++req;
  c.send({ t: 'ping', id });
  assert.equal((await c.waitFor((m) => m.t === 'pong' && m.id === id)).id, id, 'the hub still answers');
});

test('hub: Ctrl+Shift+V into a synchronized [PC]+[MAC] window goes through send-to-pane: asks first, nothing written', async () => {
  // The page sends exactly this when clipboardRoute says 'hub' (public/app.js pasteClipboard).
  c.send({ t: 'spawn', workspace: 'home', profile: 'z', cols: 80, rows: 24, req: ++req });
  const mac = (await c.waitFor((m) => m.t === 'spawned' && m.req === req)).pane.id;
  const cur = L.currentWindow(hub.layout());
  const pc = cur.active;
  let next = L.splitPane(hub.layout(), pc, mac, 'row');
  next = L.setSync(L.selectPane(next, pc), cur.id, true);
  c.send({ t: 'layout', layout: next });
  await c.waitFor((m) => m.t === 'layout' && L.windowOfPane(m.layout, mac));
  assert.equal(clipboardRoute(hub.layout(), pc, (id) => hub.panes.get(id).info.host), 'hub');
  const before = ptys.map((p) => p.writes.length);
  const paste = ++req;
  c.send({ t: 'send-to-pane', pane: pc, text: SECRET, execute: false, req: paste });
  const warn = await c.waitFor((m) => m.t === 'sent' && m.req === paste);
  assert.equal(warn.warn, 'secret');
  assert.deepEqual(warn.remote, [{ pane: mac, label: 'MAC' }]);
  assert.equal(interlockCheck(warn).ok, true);
  assert.deepEqual(ptys.map((p) => p.writes.length), before, 'nothing written to any pane before the choice');
  c.send({ t: 'send-to-pane', pane: pc, text: SECRET, execute: false, req: paste, mode: 'masked' });
  const ok = await c.waitFor((m) => m.t === 'sent' && m.req === paste);
  assert.equal(ok.ok, true);
  assert.equal(ok.synced, 2);
  assert.equal(ptyOf(mac).writes.at(-1), MASKED, 'the [MAC] pane got the masked text, no Enter');
  assert.equal(ptyOf(pc).writes.at(-1), SECRET, 'the [PC] pane got it as is');
});
