// Stage 13.2: session / layout persistence (tmux-resurrect style). save-layout (prefix Ctrl+S) and
// restore-layout (prefix Ctrl+R): structure only in run/session-state.json, written atomically,
// read back under a size cap and a strict schema, restored from config.json profiles by name, with
// the restore rule for a hub that already has windows.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import * as L from '../public/layout.js';
import { PrefixHandler, KEY_HELP, CTRL_LINES, popupCommand } from '../public/keys.js';
import { runLine, defaultOptions, findCommand } from '../src/commands.js';
import {
  STATE_FILE, STATE_MAX_BYTES, StateError, buildState, validateState, parseState, planRestore, writeState, readState, safeWindowName,
} from '../src/session.js';
import { interlockCheck } from '../src/interlock.js';
import { run as cliRun } from '../src/cli.js';
import { startHub } from '../src/server.js';
import { wsConnect } from './wsclient.js';

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJvbWVyIn0.c2lnbmF0dXJlLXZhbHVl';
const BEARER = `Authorization: Bearer ${JWT}`;

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'qmux-s132-'));
const rm = (d) => fs.rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });

// A fake hub context with a session file in memory: profiles sh (pc) and z (mac).
function fakeCtx({ profiles = { sh: 'pc', z: 'mac' }, workspaces = ['home'] } = {}) {
  const panes = new Map();
  let next = 1;
  let lay = L.emptyLayout();
  const ctx = {
    logs: [], file: null,
    options: defaultOptions({ prefix: 'C-b' }),
    bindings: {},
    get profiles() { return Object.keys(profiles); },
    profileHost: (p) => (Object.hasOwn(profiles, p) ? profiles[p] : 'pc'),
    workspaces: workspaces.map((id) => ({ id, type: 'general' })),
    defaults: { profile: 'sh', workspace: 'home' },
    layout: () => lay,
    setLayout: (l) => { lay = L.sanitizeLayout(l, new Set(panes.keys())); },
    panes: () => [...panes.values()],
    pane: (id) => panes.get(id) || null,
    spawn: ({ profile, workspace, cols, rows }) => {
      if (!Object.hasOwn(profiles, profile)) throw new Error(`unknown profile: ${profile}`);
      const id = next++;
      const info = { id, host: profiles[profile], profile, workspace, title: `${profile}-${id}`, cols, rows, state: 'running' };
      panes.set(id, info);
      return info;
    },
    closePane: (id) => { panes.delete(id); lay = L.removePane(lay, id); },
    input: () => true,
    capture: async () => '',
    setOption: (k, v) => { ctx.options[k] = v; },
    setBinding: () => {},
    sessionFile: {
      write: (state) => { validateState(JSON.parse(JSON.stringify(state))); ctx.file = JSON.stringify(state); return { bytes: ctx.file.length }; },
      read: () => { if (ctx.file === null) throw Object.assign(new Error('missing'), { code: 'ENOENT' }); return parseState(ctx.file); },
    },
    log: (l) => ctx.logs.push(l),
  };
  return ctx;
}
const run = (ctx, line) => runLine(ctx, line);

// Two windows: "editor" = sh | z (z active, synchronized), "logs" = one sh pane, monitor options on.
async function twoWindows(ctx) {
  assert.equal((await run(ctx, 'new-window -n editor sh')).ok, true);
  assert.equal((await run(ctx, 'split-window -h -p 30 z')).ok, true);
  assert.equal((await run(ctx, 'setw synchronize-panes on')).ok, true);
  assert.equal((await run(ctx, 'new-window -n logs sh')).ok, true);
  assert.equal((await run(ctx, 'setw monitor-activity on')).ok, true);
  assert.equal((await run(ctx, 'setw monitor-silence 30')).ok, true);
  assert.equal((await run(ctx, 'select-window -t 0')).ok, true);
}

const validState = () => ({
  qmux: 'qmux-session-state', version: 1, savedAt: '2026-12-06T10:00:00.000Z',
  options: { 'base-index': 1, mouse: 'off' },
  workspaces: ['home'],
  current: 1,
  windows: [
    { name: 'editor', workspace: 'home', active: 1, zoom: false, sync: true,
      root: { dir: 'row', sizes: [0.7, 0.3], children: [{ profile: 'sh', host: 'pc' }, { profile: 'z', host: 'mac' }] } },
    { name: 'logs', workspace: 'home', active: 0, zoom: false, monitorActivity: true, monitorSilence: 30, root: { profile: 'sh', host: 'pc' } },
  ],
});

// ---------------------------------------------------------------- save

test('save-layout never stores pane titles, pinned ones (select-pane -T, stage 14.2) included', async () => {
  const ctx = fakeCtx();
  ctx.setPaneTitle = (id, title) => {
    const p = ctx.pane(id);
    if (!p) return null;
    p.title = title;
    p.customTitle = true;
    return { ...p };
  };
  await twoWindows(ctx);
  assert.equal((await run(ctx, 'select-pane -t 1 -T pinned-title-one')).ok, true);
  assert.equal((await run(ctx, `select-pane -t 3 -T "deploy ${JWT}"`)).ok, true);
  assert.equal(ctx.pane(1).customTitle, true);
  const r = await run(ctx, 'save-layout');
  assert.equal(r.ok, true, r.error);
  assert.ok(ctx.file);
  assert.ok(!ctx.file.includes('pinned-title-one') && !ctx.file.includes('deploy') && !ctx.file.includes(JWT), 'no pinned title');
  assert.ok(!/"(title|customTitle)"/.test(ctx.file), 'no title fields at all');
  assert.ok(!ctx.file.includes('sh-1') && !ctx.file.includes('z-2'), 'no shell titles either');
});

test('buildState: structure, profile names and host ids only; names masked; path-like names dropped', () => {
  let lay = L.addWindow(L.emptyLayout(), { pane: 1, workspace: 'home', name: `deploy ${BEARER}` });
  lay = L.splitPane(lay, 1, 2, 'col', 0.25);
  lay = L.addWindow(lay, { pane: 3, workspace: 'home', name: '../../etc/passwd' });
  lay = L.addWindow(lay, { pane: 4, workspace: 'home', name: 'odd' });
  lay = L.selectWindow(lay, lay.windows[0].id);
  const infos = {
    1: { id: 1, host: 'pc', profile: 'sh', title: `PS ${BEARER}`, cwd: 'C:\\Users\\someone', state: 'running' },
    2: { id: 2, host: 'mac', profile: 'z', title: 'zsh', session: 'qmux-2', state: 'exited' },
    3: { id: 3, host: 'pc', profile: 'sh', title: 'x', state: 'running' },
    4: { id: 4, host: 'pc', profile: '..\\cmd.exe', title: 'x', state: 'running' },
  };
  const { state, notes } = buildState({ layout: lay, pane: (id) => infos[id], options: { 'base-index': 0, mouse: 'on', prefix: 'C-a' }, workspaces: ['home', 'bad/name'] });
  const text = JSON.stringify(state);
  assert.ok(!text.includes(JWT) && !text.includes('PS ') && !text.includes('Users') && !text.includes('qmux-2'), 'no secret, title, folder or tmux session');
  assert.equal(state.windows.length, 2, 'the window whose only pane has a path-like profile is not saved');
  assert.equal(state.windows[0].name, 'deploy Authorization: Bearer ****');
  assert.deepEqual(state.windows[0].root, { dir: 'col', sizes: [0.75, 0.25], children: [{ profile: 'sh', host: 'pc' }, { profile: 'z', host: 'mac' }] });
  assert.equal(state.windows[0].active, 1);
  assert.equal(state.windows[1].name, '', 'a path-like window name is not kept');
  assert.deepEqual(state.options, { 'base-index': 0, mouse: 'on' }, 'base-index and mouse only (no prefix)');
  assert.deepEqual(state.workspaces, ['home']);
  assert.equal(state.current, 0);
  assert.ok(notes.some((n) => /window 1: its name was not saved/.test(n)));
  assert.ok(notes.some((n) => /window 2: pane %4 not saved/.test(n)));
  assert.doesNotThrow(() => validateState(JSON.parse(text)), 'what save builds always passes the schema');
});

test('save-layout (fake hub): window options, active pane and current window are kept; nothing else', async () => {
  const ctx = fakeCtx();
  await twoWindows(ctx);
  const r = await run(ctx, 'save-layout');
  assert.equal(r.ok, true, r.error);
  assert.equal(r.output, 'saved 2 windows, 3 panes to run/session-state.json (layout and profile names only, no pane text)');
  const s = JSON.parse(ctx.file);
  assert.deepEqual(Object.keys(s), ['qmux', 'version', 'savedAt', 'options', 'workspaces', 'current', 'windows']);
  assert.equal(s.current, 0);
  assert.equal(s.windows[0].sync, true);
  assert.equal(s.windows[0].active, 1, 'the z pane was active');
  assert.deepEqual(s.windows[0].root.sizes, [0.7, 0.3]);
  assert.equal(s.windows[1].monitorActivity, true);
  assert.equal(s.windows[1].monitorSilence, 30);
  const empty = fakeCtx();
  assert.match((await run(empty, 'save-layout')).error, /no window to save; nothing written/);
  assert.equal(empty.file, null);
});

// ---------------------------------------------------------------- the file: atomic write, size cap

test('writeState: temp file then rename, nothing left behind; a failed rename keeps the old file', () => {
  const dir = tmpDir();
  try {
    const s = validState();
    writeState(dir, s);
    const file = path.join(dir, STATE_FILE);
    assert.deepEqual(fs.readdirSync(dir), [STATE_FILE], 'only the state file, no temp file');
    assert.deepEqual(readState(dir), s);
    const old = fs.readFileSync(file, 'utf8');
    const seen = [];
    const broken = { ...fs, writeFileSync: (f, t, o) => { seen.push(['write', path.basename(f), o.flag]); return fs.writeFileSync(f, t, o); },
      renameSync: () => { throw Object.assign(new Error('disk gone'), { code: 'EIO' }); } };
    const changed = { ...s, current: 0 };
    assert.throws(() => writeState(dir, changed, broken), /disk gone/);
    assert.equal(seen.length, 1);
    assert.match(seen[0][1], /^\.session-state\.json\.\d+\.[0-9a-f]{12}\.tmp$/, 'the temp file sits next to the target');
    assert.equal(seen[0][2], 'wx', 'created exclusively');
    assert.equal(fs.readFileSync(file, 'utf8'), old, 'the old file is untouched');
    assert.deepEqual(fs.readdirSync(dir), [STATE_FILE], 'the temp file was removed');
    assert.throws(() => writeState(dir, { ...s, windows: [{ ...s.windows[0], extra: 1 }] }), StateError, 'never writes what a restore would refuse');
  } finally { rm(dir); }
});

test('readState: a folder or an oversized file is refused before it is parsed', () => {
  const dir = tmpDir();
  try {
    assert.throws(() => readState(dir), (e) => e.code === 'ENOENT');
    fs.mkdirSync(path.join(dir, STATE_FILE));
    assert.throws(() => readState(dir), /not a plain file/);
    fs.rmdirSync(path.join(dir, STATE_FILE));
    const s = validState();
    const huge = JSON.stringify(s).replace('"current"', `"pad":"${'x'.repeat(STATE_MAX_BYTES)}","current"`);
    fs.writeFileSync(path.join(dir, STATE_FILE), huge);
    assert.throws(() => readState(dir), /larger than 256 KB/);
    assert.throws(() => parseState(huge), /larger than 256 KB/);
  } finally { rm(dir); }
});

// ---------------------------------------------------------------- strict schema

test('validateState: a tampered file is refused whole (unknown keys, bad or path-like names, types)', () => {
  assert.deepEqual(validateState(validState()), validState());
  const bad = [
    ['unknown top key', (s) => { s.token = 'x'; }, /unknown key "token"/],
    ['__proto__', (s) => JSON.parse(JSON.stringify(s).replace('{"qmux"', '{"__proto__":{"admin":true},"qmux"')), /unknown key "__proto__"/],
    ['unknown window key', (s) => { s.windows[0].cwd = 'C:\\x'; }, /windows\[0\]: unknown key "cwd"/],
    ['unknown leaf key', (s) => { s.windows[1].root.target = 'user@vps.example'; }, /unknown key "target"/],
    ['unknown option', (s) => { s.options.prefix = 'C-a'; }, /options: unknown key "prefix"/],
    ['pane text in a leaf', (s) => { s.windows[1].root.scrollback = 'ls'; }, /unknown key "scrollback"/],
    ['path-like profile', (s) => { s.windows[1].root.profile = '../../bin/sh'; }, /profile: not a plain profile name/],
    ['Windows path profile', (s) => { s.windows[1].root.profile = 'C:\\Windows\\System32\\cmd.exe'; }, /not a plain profile name/],
    ['profile with spaces', (s) => { s.windows[1].root.profile = 'sh -c calc'; }, /not a plain profile name/],
    ['dot-dot profile', (s) => { s.windows[1].root.profile = 'a..b'; }, /not a plain profile name/],
    ['bad host', (s) => { s.windows[1].root.host = 'user@vps.example'; }, /host: not a host id/],
    ['path-like workspace', (s) => { s.windows[0].workspace = '../home'; }, /workspace: not a plain workspace name/],
    ['path-like workspace list', (s) => { s.workspaces = ['home', 'E:\\work']; }, /workspaces\[1\]/],
    ['path-like window name', (s) => { s.windows[0].name = '../../etc/passwd'; }, /name: not a safe window name/],
    ['drive window name', (s) => { s.windows[0].name = 'C:x'; }, /name: not a safe window name/],
    ['control chars in a name', (s) => { s.windows[0].name = 'a\x1b[31mb'; }, /name: not a safe window name/],
    ['secret in a name', (s) => { s.windows[0].name = `Bearer ${JWT}`; }, /name: not a safe window name/],
    ['long name', (s) => { s.windows[0].name = 'x'.repeat(61); }, /name: not a safe window name/],
    ['bad kind', (s) => { s.qmux = 'other'; }, /not a qmux session state/],
    ['bad version', (s) => { s.version = 2; }, /version must be 1/],
    ['bad time', (s) => { s.savedAt = 'yesterday'; }, /savedAt/],
    ['bad base-index', (s) => { s.options['base-index'] = 12; }, /base-index/],
    ['bad mouse', (s) => { s.options.mouse = 'maybe'; }, /mouse/],
    ['bad current', (s) => { s.current = 5; }, /current/],
    ['bad active', (s) => { s.windows[0].active = 2; }, /active/],
    ['bad layout', (s) => { s.windows[0].layout = 'spiral'; }, /layout/],
    ['bad sync', (s) => { s.windows[0].sync = 'yes'; }, /sync: true or false/],
    ['bad silence', (s) => { s.windows[1].monitorSilence = -1; }, /monitorSilence/],
    ['bad sizes', (s) => { s.windows[0].root.sizes = [0.5]; }, /sizes: one size per child/],
    ['NaN-ish sizes', (s) => { s.windows[0].root.sizes = [0, 1]; }, /sizes: fractions/],
    ['one child', (s) => { s.windows[0].root.children = [{ profile: 'sh', host: 'pc' }]; s.windows[0].root.sizes = [1]; }, /children: 2 to 32/],
    ['bad dir', (s) => { s.windows[0].root.dir = 'diag'; }, /dir: must be row or col/],
    ['not an object', () => [], /not an object/],
  ];
  for (const [what, tamper, re] of bad) {
    const s = validState();
    const t = tamper(s) || s;
    assert.throws(() => validateState(t), (e) => e instanceof StateError && re.test(e.message), what);
  }
  // Too deep and too many panes.
  let deep = { profile: 'sh', host: 'pc' };
  for (let i = 0; i < 20; i++) deep = { dir: i % 2 ? 'row' : 'col', sizes: [0.5, 0.5], children: [deep, { profile: 'sh', host: 'pc' }] };
  assert.throws(() => validateState({ ...validState(), current: 0, windows: [{ name: '', workspace: 'home', active: 0, root: deep }] }), /nested deeper than 16/);
  const wide = { dir: 'row', sizes: Array(30).fill(1 / 30), children: Array.from({ length: 30 }, () => ({ profile: 'sh', host: 'pc' })) };
  const many = Array.from({ length: 5 }, () => ({ name: '', workspace: 'home', active: 0, root: wide }));
  assert.throws(() => validateState({ ...validState(), current: 0, windows: many }), /more than 128 panes/);
  assert.throws(() => parseState('{"qmux": '), /not valid JSON/);
  assert.equal(safeWindowName('logs and builds'), true);
  assert.equal(safeWindowName('api\\v1'), false);
});

// ---------------------------------------------------------------- restore

test('planRestore: config.json profiles by name only; unknown profiles, moved hosts and workspaces are skipped', () => {
  const s = validState();
  s.windows.push({ name: 'gone', workspace: 'work', active: 0, root: { profile: 'sh', host: 'pc' } });
  s.windows[0].root.children.push({ profile: 'nope', host: 'pc' });
  s.windows[0].root.sizes = [0.5, 0.25, 0.25];
  s.windows[1].root = { dir: 'col', sizes: [0.5, 0.5], children: [{ profile: 'sh', host: 'vps' }, { profile: 'sh', host: 'pc' }] };
  const hosts = { sh: 'pc', z: 'mac' };
  const plan = planRestore(validateState(s), { profileHost: (p) => (Object.hasOwn(hosts, p) ? hosts[p] : null), workspaces: ['home'] });
  assert.deepEqual(plan.skipped, [
    'window 1 (editor) pane 2: profile nope is not in config.json',
    'window 2 (logs) pane 0: profile sh runs on host pc here, not vps',
    'window 3 (gone): workspace work is not defined',
  ]);
  assert.equal(plan.windows.length, 2);
  assert.equal(plan.windows[0].active, 1);
  assert.deepEqual(plan.windows[0].root.sizes, [0.666667, 0.333333]);
  assert.deepEqual(plan.windows[1].root, { profile: 'sh', host: 'pc' }, 'a split of one pane collapses');
});

test('restore-layout into an empty hub: windows, splits, options, current window; unknown profile reported', async () => {
  const src = fakeCtx();
  await twoWindows(src);
  await run(src, 'set base-index 1');
  await run(src, 'set mouse off');
  await run(src, 'select-window -t 2');
  assert.equal((await run(src, 'save-layout')).ok, true);
  // The other hub has no z profile.
  const ctx = fakeCtx({ profiles: { sh: 'pc' } });
  ctx.file = src.file;
  const r = await run(ctx, 'restore-layout');
  assert.equal(r.ok, true, r.error);
  assert.equal(r.output, [
    'restored 2 windows, 2 panes from run/session-state.json (saved ' + JSON.parse(src.file).savedAt + ')',
    'options: base-index 1, mouse off',
    'skipped: window 1 (editor) pane 1: profile z is not in config.json',
  ].join('\n'));
  const lay = ctx.layout();
  assert.deepEqual(lay.windows.map((w) => [w.name, L.leaves(w.root).length]), [['editor', 1], ['logs', 1]]);
  assert.equal(lay.current, lay.windows[1].id, 'the saved current window');
  assert.equal(lay.windows[0].sync, true);
  assert.equal(lay.windows[1].monitorActivity, true);
  assert.equal(lay.windows[1].monitorSilence, 30);
  assert.deepEqual(ctx.panes().map((p) => p.profile), ['sh', 'sh']);
});

test('restore-layout rule: with windows open it refuses; -a appends and changes nothing open', async () => {
  const src = fakeCtx();
  await twoWindows(src);
  await run(src, 'set base-index 1');
  assert.equal((await run(src, 'save-layout')).ok, true);
  const ctx = fakeCtx();
  ctx.file = src.file;
  await run(ctx, 'new-window -n mine sh');
  const before = ctx.layout();
  const r = await run(ctx, 'restore-layout');
  assert.equal(r.ok, false);
  assert.equal(r.error, 'restore-layout: 1 window open; nothing restored. restore-layout -a adds the saved windows after them (nothing open is closed)');
  assert.deepEqual(ctx.layout(), before, 'nothing changed');
  assert.equal(ctx.panes().length, 1, 'no pane was started');
  const a = await run(ctx, 'restore-layout -a');
  assert.equal(a.ok, true, a.error);
  assert.match(a.output, /^restored 2 windows, 3 panes from run\/session-state\.json \(saved .*\) after the open windows$/);
  const lay = ctx.layout();
  assert.deepEqual(lay.windows.map((w) => w.name), ['mine', 'editor', 'logs']);
  assert.equal(lay.current, before.current, 'the current window stays');
  assert.equal(lay.windows[0].active, before.windows[0].active);
  assert.equal(ctx.options['base-index'], 0, 'saved options are not applied when appending');
  // A missing or tampered file: a clear answer, nothing opened.
  const none = fakeCtx();
  assert.match((await run(none, 'restore-layout')).error, /no saved layout \(run\/session-state\.json\); save one with save-layout \(prefix Ctrl\+S\)/);
  none.file = src.file.replace('"version":1', '"version":1,"history":["curl secret"]');
  const t = await run(none, 'restore-layout');
  assert.match(t.error, /^restore-layout: run\/session-state\.json refused \(unknown key "history"\); nothing restored$/);
  assert.equal(none.panes().length, 0);
});

// ---------------------------------------------------------------- keys

test('keys: prefix Ctrl+S saves, prefix Ctrl+R restores; plain s / r and Ctrl+Shift+S are unchanged', () => {
  const h = new PrefixHandler('C-b', {});
  const after = (ev) => { h.keydown({ key: 'b', ctrlKey: true }); return h.keydown(ev); };
  assert.deepEqual(after({ key: 's', ctrlKey: true }), { cmd: 'run', line: 'save-layout' });
  assert.deepEqual(after({ key: 'r', ctrlKey: true }), { cmd: 'run', line: 'restore-layout' });
  assert.deepEqual(after({ key: '\x13', code: 'KeyS', ctrlKey: true }), { cmd: 'run', line: 'save-layout' }, 'ev.code when Ctrl changes ev.key');
  assert.deepEqual(after({ key: 's' }), { cmd: 'choose-tree-s' });
  assert.deepEqual(after({ key: 'r' }), { cmd: 'run', line: 'reload-config' });
  assert.deepEqual(after({ key: 'S', ctrlKey: true, shiftKey: true }), { cmd: 'cancel' }, 'Ctrl+Shift+S after the prefix is not a save');
  assert.notEqual(after({ key: 's', ctrlKey: true, altKey: true }).line, 'save-layout');
  // A binding of the plain letter does not take the Ctrl key.
  h.setBindings({ s: 'list-windows' });
  assert.deepEqual(after({ key: 's', ctrlKey: true }), { cmd: 'run', line: 'save-layout' });
  // Every key after the prefix is consumed by the page (app.js consume = preventDefault), so the
  // browser's Ctrl+S / Ctrl+R never run: the handler answers something for them, never null.
  assert.ok(after({ key: 's', ctrlKey: true }) && after({ key: 'r', ctrlKey: true }));
  // Prefix C-s: Ctrl+S twice is send-prefix, as for any prefix.
  const s = new PrefixHandler('C-s', {});
  s.keydown({ key: 's', ctrlKey: true });
  assert.equal(s.keydown({ key: 's', ctrlKey: true }).cmd, 'send-prefix');
  assert.deepEqual(CTRL_LINES, { s: 'save-layout', r: 'restore-layout' });
  assert.ok(KEY_HELP.some(([k, w]) => k === 'Ctrl+S' && /save-layout/.test(w)));
  assert.ok(KEY_HELP.some(([k, w]) => k === 'Ctrl+R' && /restore-layout/.test(w)));
  assert.equal(popupCommand({ cmd: 'run', line: 'restore-layout' }), 'blocked', 'waits while a popup is open');
  assert.ok(findCommand('save-layout') && findCommand('restore-layout'));
});

// ---------------------------------------------------------------- a real hub

let root, runDir, hub, port, c;
const ptys = [];
class FakePty extends EventEmitter {
  constructor(o) { super(); this.opts = o; this.writes = []; }
  write(d) { this.writes.push(d); }
  resize() {}
  kill() { setImmediate(() => this.emit('exit', 1)); }
}
const headers = () => ({ Origin: `http://127.0.0.1:${port}`, Cookie: `qmux_${port}=${hub.info.token}` });

before(async () => {
  root = tmpDir();
  runDir = path.join(root, 'run');
  fs.mkdirSync(runDir);
  port = 20000 + Math.floor(Math.random() * 20000);
  hub = await startHub({
    port, open: false, runDir, env: {}, log: () => {},
    config: {
      port, prefix: 'C-b', defaultProfile: 'sh', defaultWorkspace: 'home', probes: false, burp: false,
      mac: { target: 'tester@mac-host.example', identityFile: '~/.ssh/id_test' },
      profiles: { sh: { host: 'pc', label: 'sh', command: 'secret-launcher.exe --flag' }, z: { host: 'mac', label: 'zsh', remote: 'zsh -l', persist: 'tmux' } },
      workspaces: { home: { type: 'general', cwd: root, macCwd: '~/private-folder' } },
    },
    spawnPty: (o) => { const p = new FakePty(o); ptys.push(p); return p; },
  });
  c = await wsConnect({ port, headers: headers() });
  await c.waitFor((m) => m.t === 'hello');
});

after(() => {
  if (c) c.socket.destroy();
  hub.close();
  rm(root);
});

let req = 0;
async function cmd(line) {
  const r = ++req;
  c.send({ t: 'cmd', line, req: r });
  return c.waitFor((m) => m.t === 'cmd-result' && m.req === r);
}
async function cli(args) {
  const out = [];
  const err = [];
  const code = await cliRun(args, { env: { QMUX_RUN_DIR: runDir }, out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, out: out.join(''), err: err.join('') };
}

test('hub: save-layout writes structure only: no pane text, no fake bearer, no connection detail', async () => {
  assert.equal((await cmd('new-window -n build sh')).ok, true);
  assert.equal((await cmd('split-window -v z')).ok, true);
  assert.equal((await cmd(`rename-window "${BEARER}"`)).ok, true);
  assert.equal((await cmd('new-window -n notes sh')).ok, true);
  for (const p of ptys) p.emit('data', Buffer.from(`PANE-OUTPUT ${BEARER}\r\n\x1b]0;TITLE ${JWT}\x07`));
  assert.equal((await cmd(`set-buffer "buffer ${BEARER}"`)).ok, true);
  const r = await cmd('save-layout');
  assert.equal(r.ok, true, r.error);
  assert.equal(r.output, 'saved 2 windows, 3 panes to run/session-state.json (layout and profile names only, no pane text)');
  assert.equal(interlockCheck(r).ok, true);
  const text = fs.readFileSync(path.join(runDir, STATE_FILE), 'utf8');
  for (const leak of [JWT, 'PANE-OUTPUT', 'TITLE', 'buffer ', 'tester@', 'mac-host', 'id_test', 'secret-launcher', 'private-folder', root, path.basename(root), hub.info.token]) {
    assert.ok(!text.includes(leak), `the state file must not hold ${leak}`);
  }
  const s = JSON.parse(text);
  assert.equal(s.windows[0].name, 'Authorization: Bearer ****', 'the window name is masked');
  assert.deepEqual(s.windows[0].root.children, [{ profile: 'sh', host: 'pc' }, { profile: 'z', host: 'mac' }]);
  assert.deepEqual(fs.readdirSync(runDir).filter((f) => f.includes('session-state')), [STATE_FILE], 'no temp file left');
  const out = await cli(['save-layout']);
  assert.equal(out.code, 0, out.err);
  assert.match(out.out, /^saved 2 windows, 3 panes to run\/session-state\.json/);
});

test('hub: restore-layout refuses with windows open, -a appends, and an empty hub gets it all back', async () => {
  const before = hub.layout();
  const refused = await cmd('restore-layout');
  assert.equal(refused.ok, false);
  assert.match(refused.error, /^restore-layout: 2 windows open; nothing restored\. restore-layout -a adds/);
  assert.deepEqual(hub.layout(), before);
  const cliRefused = await cli(['restore-layout']);
  assert.equal(cliRefused.code, 1);
  assert.match(cliRefused.err, /2 windows open; nothing restored/);
  const a = await cli(['restore-layout', '-a']);
  assert.equal(a.code, 0, a.err);
  assert.match(a.out, /^restored 2 windows, 3 panes from run\/session-state\.json \(saved .*\) after the open windows$/m);
  assert.equal(hub.layout().windows.length, 4);
  assert.equal(hub.layout().current, before.current, 'the current window stays');
  // Close every window, then restore into the empty hub.
  for (const w of hub.layout().windows) for (const id of L.leaves(w.root)) hub.panes.close(id);
  assert.equal(hub.layout().windows.length, 0);
  const r = await cmd('restore-layout');
  assert.equal(r.ok, true, r.error);
  assert.match(r.output, /^restored 2 windows, 3 panes from run\/session-state\.json \(saved [^)]+\)\noptions: base-index 0, mouse on$/);
  const lay = hub.layout();
  assert.deepEqual(lay.windows.map((w) => [w.name, L.leaves(w.root).map((id) => hub.panes.get(id).info.profile)]),
    [['Authorization: Bearer ****', ['sh', 'z']], ['notes', ['sh']]]);
  assert.equal(lay.current, lay.windows[1].id, 'notes was the current window when saved');
  // A tampered file (a profile that is a path) is refused whole; nothing opens.
  const file = path.join(runDir, STATE_FILE);
  const t = JSON.parse(fs.readFileSync(file, 'utf8'));
  t.windows[1].root.profile = '..\\..\\Windows\\System32\\cmd';
  fs.writeFileSync(file, JSON.stringify(t));
  const n = hub.panes.list().length;
  const bad = await cmd('restore-layout -a');
  assert.equal(bad.ok, false);
  assert.match(bad.error, /refused \(windows\[1\]\.root\.profile: not a plain profile name\); nothing restored/);
  assert.equal(hub.panes.list().length, n, 'no pane was started');
  assert.ok(!bad.error.includes(root), 'no folder path in the answer');
});
