// Stage 11 pipe-pane: the file name rule, line-by-line masking (ANSI stripped, redact.js, private key
// blocks), toggle and -o, the size cap, the interlock on the `pipes` list, and a real hub with fake
// panes: masked text on disk, list-panes (piped), the PIPE list for the browser, stop on pane close.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import * as L from '../public/layout.js';
import { pipeName, defaultPipeName, LineMasker, PipeManager, PipeError, PIPE_MAX_BYTES } from '../src/pipes.js';
import { runLine, findCommand } from '../src/commands.js';
import { interlockCheck, GUARDED } from '../src/interlock.js';
import { startHub } from '../src/server.js';
import { wsConnect } from './wsclient.js';

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJvbWVyIn0.c2lnbmF0dXJlLXZhbHVl';
const AWS = 'AKIAABCDEFGHIJKLMNOP';
const BEARER = 'Authorization: Bearer abcdef0123456789';

const temps = [];
function tempDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'qmux-s11pipe-'));
  temps.push(d);
  return d;
}
after(() => { for (const d of temps) fs.rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); });

// ---------------------------------------------------------------- names

test('pipeName: a bare safe file name only, .log added; paths, .., absolute, empty, bad characters refused', () => {
  assert.equal(pipeName('build'), 'build.log');
  assert.equal(pipeName('build.log'), 'build.log');
  assert.equal(pipeName('Run_2.v1-x'), 'Run_2.v1-x.log');
  assert.equal(pipeName('X.LOG'), 'X.LOG.log');
  const bad = ['', '../x', '..', '.', 'a..b', 'x/y', 'x\\y', '/etc/passwd', 'C:\\x.log', 'C:x.log', 'c:', '\\\\server\\share',
    '~/x', '.hidden', '-o', 'a b', 'cat > x', 'x;rm', 'x|y', 'x$y', 'x\u00e9', 'x\nlog', 'nul', 'NUL.log', 'com1', 'lpt9.log', 'con',
    'a'.repeat(101), `${AWS}`];
  for (const name of bad) assert.throws(() => pipeName(name), PipeError, JSON.stringify(name));
  assert.throws(() => pipeName(undefined), PipeError);
  assert.throws(() => pipeName(7), PipeError);
  assert.match((() => { try { pipeName('../../x'); } catch (e) { return e.message; } })(), /path|\.\./);
  assert.match((() => { try { pipeName('/x'); } catch (e) { return e.message; } })(), /is a path/);
  assert.match((() => { try { pipeName(''); } catch (e) { return e.message; } })(), /empty/);
  const def = defaultPipeName(3, new Date('2026-12-06T10:11:12.345Z'));
  assert.equal(def, 'pane-3-2026-12-06T10-11-12-345Z.log');
  assert.equal(pipeName(def), def, 'the default name passes its own rule');
});

// ---------------------------------------------------------------- masking

test('LineMasker: ANSI stripped, every line masked, partial lines wait, key blocks masked across chunks', () => {
  const m = new LineMasker();
  assert.equal(m.push(`\x1b[1;31mred\x1b[0m ${BEARER}\r\nkey ${AWS} done\r\npart ${JWT.slice(0, 20)}`), 'red Authorization: Bearer ****\nkey **** done\n');
  assert.equal(m.push(`${JWT.slice(20)} end\r\n`), 'part **** end\n', 'a token split across chunks is masked whole');
  assert.equal(m.push('\x1b]0;title\x07\x1b[2J\x1b[Hscreen\x1b[5;1Hrow five\n'), '\nscreen\nrow five\n', 'OSC dropped, cursor rows become line breaks');
  assert.equal(m.push('a\n\n\n\nb\n'), 'a\n\nb\n', 'runs of blank lines become one');
  assert.equal(m.push('x\x1b['), '');
  assert.equal(m.push('32my\n'), 'xy\n', 'an escape sequence split across chunks is still stripped');
  assert.equal(m.push('-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9u\n'), '**** (private key)\n****\n');
  assert.equal(m.push('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n-----END OPENSSH PRIVATE KEY-----\nafter\n'), '****\n****\nafter\n');
  assert.equal(m.push('tail without newline'), '');
  assert.equal(m.flush(), 'tail without newline\n');
  assert.equal(m.flush(), '');
  const utf = new LineMasker();
  const bytes = Buffer.from('caf\u00e9\n', 'utf8');
  assert.equal(utf.push(bytes.subarray(0, 4)) + utf.push(bytes.subarray(4)), 'caf\u00e9\n', 'a UTF-8 character split across chunks');
});

// ---------------------------------------------------------------- the manager

test('PipeManager: appends masked lines, flushes the partial line on stop, one file per pipe', () => {
  const dir = path.join(tempDir(), 'pipes');
  let changes = 0;
  const pm = new PipeManager({ dir });
  pm.on('change', () => changes++);
  assert.deepEqual(pm.start(3, 'a.log'), { name: 'a.log', bytes: 0 });
  assert.equal(changes, 1);
  assert.deepEqual(pm.publicList(), [{ pane: 3, name: 'a.log' }]);
  pm.feed(3, Buffer.from(`one ${BEARER}\r\ntwo ${JWT}`));
  pm.feed(4, Buffer.from('not piped\n'));
  const file = path.join(dir, 'a.log');
  assert.equal(fs.readFileSync(file, 'utf8'), 'one Authorization: Bearer ****\n');
  assert.throws(() => pm.start(3, 'b.log'), /already piped/);
  assert.throws(() => pm.start(5, 'A.log'), /in use by pane %3/);
  assert.deepEqual(pm.stop(3), { name: 'a.log', bytes: 'one Authorization: Bearer ****\ntwo ****\n'.length });
  assert.equal(fs.readFileSync(file, 'utf8'), 'one Authorization: Bearer ****\ntwo ****\n');
  assert.equal(pm.stop(3), null);
  assert.equal(changes, 2);
  // Starting again appends to the same file.
  pm.start(3, 'a.log');
  pm.feed(3, 'three\n');
  pm.stopAll();
  assert.equal(fs.readFileSync(file, 'utf8'), 'one Authorization: Bearer ****\ntwo ****\nthree\n');
  assert.deepEqual(fs.readdirSync(dir), ['a.log'], 'nothing else is written');
  // A folder (or anything but a plain file) under the name is refused; so is a bad name.
  fs.mkdirSync(path.join(dir, 'd.log'));
  assert.throws(() => pm.start(3, 'd.log'), /not a plain file/);
  assert.throws(() => pm.start(3, '../x.log'), /refused/);
  assert.throws(() => pm.start(3, 'x/../../y.log'), /refused/);
  assert.equal(pm.publicList().length, 0);
});

test('PipeManager: the size cap writes whole lines, a last line, stops and logs', () => {
  const dir = path.join(tempDir(), 'pipes');
  const logs = [];
  const pm = new PipeManager({ dir, maxBytes: 100, log: (l) => logs.push(l) });
  assert.equal(PIPE_MAX_BYTES, 50 * 1024 * 1024);
  pm.start(1, 'cap.log');
  pm.feed(1, `${'x'.repeat(39)}\n`); // 40 bytes
  assert.ok(pm.has(1));
  pm.feed(1, `${'y'.repeat(39)}\n${'z'.repeat(39)}\n`); // 80 more: only y fits
  assert.equal(pm.has(1), false, 'the pipe stopped itself');
  const text = fs.readFileSync(path.join(dir, 'cap.log'), 'utf8');
  const lines = text.split('\n');
  assert.equal(lines[0], 'x'.repeat(39));
  assert.equal(lines[1], 'y'.repeat(39));
  assert.match(lines[2], /^\[qmux\] pipe-pane stopped: pipes\/cap\.log reached the 100 bytes cap$/);
  assert.ok(!text.includes('z'));
  assert.match(logs.at(-1), /pane 1 stopped at the 100 bytes cap \(pipes\/cap\.log\)/);
  pm.feed(1, 'more\n');
  assert.equal(fs.readFileSync(path.join(dir, 'cap.log'), 'utf8'), text, 'nothing after the stop');
  assert.throws(() => pm.start(1, 'cap.log'), /already holds 100 bytes \(the cap\)/, 'a full file is not reopened');
});

// ---------------------------------------------------------------- the command

function fakeCtx(dir, states = { 1: 'running', 2: 'running', 3: 'exited' }) {
  const panes = new Map(Object.entries(states).map(([id, state]) => [Number(id), { id: Number(id), host: 'pc', state, title: 'sh', cols: 80, rows: 24, workspace: 'home' }]));
  let lay = L.addWindow(L.emptyLayout(), { pane: 1, workspace: 'home' });
  lay = L.selectPane(L.splitPane(lay, 1, 2, 'row'), 1);
  lay = L.addWindow(lay, { pane: 3, workspace: 'home' });
  lay = L.selectWindow(lay, lay.windows[0].id);
  return {
    options: { 'base-index': 0 }, bindings: {}, logs: [],
    layout: () => lay, setLayout: (l) => { lay = L.sanitizeLayout(l, new Set(panes.keys())); },
    panes: () => [...panes.values()], pane: (id) => panes.get(id) || null,
    pipes: new PipeManager({ dir }),
    log() {},
  };
}

test('pipe-pane: toggle, -o, -t, default name, refusals; list-panes marks (piped)', async () => {
  assert.equal(findCommand('pipep')?.name, 'pipe-pane');
  const dir = path.join(tempDir(), 'pipes');
  const ctx = fakeCtx(dir);
  let r = await runLine(ctx, 'pipe-pane build');
  assert.equal(r.ok, true, r.error);
  assert.match(r.output, /^piping pane %1 to pipes\/build\.log in the run folder \(ANSI-stripped, masked, at most 50 MB\)/);
  assert.ok(!r.output.includes(dir), 'the reply never names the folder');
  assert.match((await runLine(ctx, 'list-panes')).output.split('\n')[0], /%1 .*\(active\) \(piped\)$/);
  assert.doesNotMatch((await runLine(ctx, 'list-panes')).output.split('\n')[1], /piped/);
  r = await runLine(ctx, 'pipe-pane -o other');
  assert.equal(r.output, 'pane %1 is already piped to pipes/build.log', '-o never stops');
  assert.ok(ctx.pipes.has(1));
  r = await runLine(ctx, 'pipe-pane');
  assert.match(r.output, /^pane %1: pipe to pipes\/build\.log stopped \(0 bytes in the file\)$/, 'no -o: a toggle');
  assert.equal(ctx.pipes.has(1), false);
  r = await runLine(ctx, 'pipep -o -t %2');
  assert.equal(r.ok, true, r.error);
  assert.match(r.output, /^piping pane %2 to pipes\/pane-2-\d{4}-\d\d-\d\dT[\d-]+Z\.log/);
  assert.match((await runLine(ctx, 'lsp -a')).output, /%2 .*\(piped\)/);
  r = await runLine(ctx, 'pipe-pane -t 3 x');
  assert.match(r.error, /pane 3 is exited/);
  for (const [line, why] of [
    ['pipe-pane ../x', /holds \.\.|is a path/], ['pipe-pane /tmp/x', /is a path/], ['pipe-pane C:\\\\x.log', /is a path/],
    ['pipe-pane "a b"', /characters other than/], ["pipe-pane ''", /empty/], ['pipe-pane x y', /no shell command/],
    ["pipe-pane 'cat >> ~/out'", /never pipes into a command/], ['pipe-pane -I x', /unknown flag -I/], ['pipe-pane -O x', /unknown flag -O/],
    ['pipe-pane -t 9 x', /no pane 9/], ['pipe-pane nul', /device name/],
  ]) {
    const x = await runLine(ctx, line);
    assert.equal(x.ok, false, line);
    assert.match(x.error, why, line);
  }
  ctx.pipes.stopAll();
  const files = fs.readdirSync(dir).sort();
  assert.equal(files.length, 2, 'only the two named files exist');
  assert.ok(files.includes('build.log'));
});

test('interlock: pipes carry pane ids and bare file names only', () => {
  assert.ok(GUARDED.has('pipes'));
  assert.equal(interlockCheck({ t: 'pipes', pipes: [{ pane: 1, name: 'a.log' }] }).ok, true);
  assert.equal(interlockCheck({ t: 'pipes', pipes: [] }).ok, true);
  for (const bad of [
    { t: 'pipes', pipes: [{ pane: 1, name: '/tmp/a.log' }] },
    { t: 'pipes', pipes: [{ pane: 1, name: '../a.log' }] },
    { t: 'pipes', pipes: [{ pane: 1, name: 'a.txt' }] },
    { t: 'pipes', pipes: [{ pane: 1, name: 'a.log', dir: 'x' }] },
    { t: 'pipes', pipes: [{ pane: 1, name: 'a.log', text: 'output' }] },
    { t: 'pipes', pipes: [{ pane: 0, name: 'a.log' }] },
    { t: 'pipes', pipes: [{ pane: 1, name: `${AWS}.log` }] },
    { t: 'pipes', pipes: [], path: 'C:\\run' },
    { t: 'pipes', pipes: 'a.log' },
    { t: 'hello', pipes: [{ pane: 1, name: 'x/y.log' }] },
  ]) assert.equal(interlockCheck(bad).ok, false, JSON.stringify(bad));
});

// ---------------------------------------------------------------- a real hub

let root, hub, port, c;
const ptys = [];
const logs = [];
class FakePty extends EventEmitter {
  constructor(o) { super(); this.opts = o; this.writes = []; }
  write(d) { this.writes.push(d); }
  resize() {}
  kill() { setImmediate(() => this.emit('exit', 1)); }
}

before(async () => {
  root = tempDir();
  port = 20000 + Math.floor(Math.random() * 20000);
  hub = await startHub({
    port, open: false, runDir: path.join(root, 'run'), env: {}, log: (l) => logs.push(l), pipeMaxBytes: 4096,
    config: {
      port, prefix: 'C-b', defaultProfile: 'sh', defaultWorkspace: 'home', probes: false, burp: false,
      profiles: { sh: { host: 'pc', label: 'sh', command: 'x' } },
      workspaces: { home: { type: 'general', cwd: root } },
    },
    spawnPty: (o) => { const p = new FakePty(o); ptys.push(p); return p; },
  });
  c = await wsConnect({ port, headers: { Origin: `http://127.0.0.1:${port}`, Cookie: `qmux_${port}=${hub.info.token}` } });
  const hello = await c.waitFor((m) => m.t === 'hello');
  assert.deepEqual(hello.pipes, []);
});

after(() => {
  c.socket.destroy();
  hub.close();
});

let req = 0;
async function spawn() {
  const r = ++req;
  c.send({ t: 'spawn', workspace: 'home', profile: 'sh', cols: 80, rows: 24, req: r });
  const pane = (await c.waitFor((m) => m.req === r && m.t === 'spawned')).pane;
  return { id: pane.id, pty: ptys.at(-1) };
}
async function cmd(line) { const r = ++req; c.send({ t: 'cmd', line, req: r }); return c.waitFor((m) => m.t === 'cmd-result' && m.req === r); }
const out = (p, text) => p.pty.emit('data', Buffer.from(text, 'utf8'));

test('hub: pipe-pane writes masked lines to run/pipes, tells every client name and pane only, stops on close', async () => {
  const a = await spawn();
  const b = await spawn();
  let lay = L.addWindow(L.emptyLayout(), { pane: a.id, workspace: 'home' });
  lay = L.splitPane(lay, a.id, b.id, 'row');
  c.send({ t: 'layout', layout: lay });
  await c.waitFor((x) => x.t === 'layout' && x.layout.windows.length === 1);

  let r = await cmd(`pipe-pane -t ${b.id} fake-pane`);
  assert.equal(r.ok, true, r.error);
  assert.ok(!r.output.includes(root), 'no local folder in the reply');
  const shown = await c.waitFor((x) => x.t === 'pipes' && x.pipes.length === 1);
  assert.deepEqual(shown, { t: 'pipes', pipes: [{ pane: b.id, name: 'fake-pane.log' }] });
  assert.equal(interlockCheck(shown).ok, true);
  r = await cmd('list-panes');
  assert.match(r.output, new RegExp(`%${b.id} .*\\(piped\\)`));
  assert.doesNotMatch(r.output.split('\n')[0], /piped/);

  out(b, `\x1b[1;31m$ curl -H "${BEARER}" x\x1b[0m\r\n`);
  out(b, `export AWS_ACCESS_KEY_ID=${AWS}\r\ntoken=${JWT.slice(0, 30)}`);
  out(b, `${JWT.slice(30)} (partial line)`);
  out(a, 'pane a is not piped\r\n');
  const file = path.join(root, 'run', 'pipes', 'fake-pane.log');
  let text = fs.readFileSync(file, 'utf8');
  assert.equal(text, '$ curl -H "Authorization: Bearer ****" x\nexport AWS_ACCESS_KEY_ID=****\n');

  // A second page learns the pipe from hello.
  const c2 = await wsConnect({ port, headers: { Origin: `http://127.0.0.1:${port}`, Cookie: `qmux_${port}=${hub.info.token}` } });
  const hello = await c2.waitFor((x) => x.t === 'hello');
  c2.socket.destroy();
  assert.deepEqual(hello.pipes, [{ pane: b.id, name: 'fake-pane.log' }]);
  assert.ok(!JSON.stringify(hello).includes(path.join(root, 'run')));

  // Closing the pane stops the pipe and writes the partial line, masked.
  c.send({ t: 'close', pane: b.id });
  await c.waitFor((x) => x.t === 'pipes' && x.pipes.length === 0);
  text = fs.readFileSync(file, 'utf8');
  assert.equal(text, '$ curl -H "Authorization: Bearer ****" x\nexport AWS_ACCESS_KEY_ID=****\ntoken=**** (partial line)\n');
  for (const secret of [AWS, JWT, 'abcdef0123456789', '\x1b']) assert.ok(!text.includes(secret), JSON.stringify(secret));
  assert.deepEqual(fs.readdirSync(path.join(root, 'run', 'pipes')), ['fake-pane.log']);
});

test('hub: toggle and -o through the CLI path, the cap stops the pipe with a log line, an exit stops it', async () => {
  const p = await spawn();
  let r = await cmd(`pipep -o -t ${p.id} capped`);
  assert.equal(r.ok, true, r.error);
  await c.waitFor((x) => x.t === 'pipes' && x.pipes.some((e) => e.pane === p.id));
  r = await cmd(`pipep -o -t ${p.id}`);
  assert.equal(r.output, `pane %${p.id} is already piped to pipes/capped.log`);
  for (let i = 0; i < 60; i++) out(p, `${String(i).padStart(3, '0')} ${'x'.repeat(95)}\r\n`); // 60 x 100 bytes > 4096
  await c.waitFor((x) => x.t === 'pipes' && !x.pipes.some((e) => e.pane === p.id));
  const text = fs.readFileSync(path.join(root, 'run', 'pipes', 'capped.log'), 'utf8');
  const lines = text.trimEnd().split('\n');
  assert.match(lines.at(-1), /^\[qmux\] pipe-pane stopped: pipes\/capped\.log reached the 4096 bytes cap$/);
  assert.ok(Buffer.byteLength(text) - Buffer.byteLength(`${lines.at(-1)}\n`) <= 4096);
  assert.equal(lines.length - 1, 40, 'only whole lines up to the cap');
  assert.ok(logs.some((l) => /pipe-pane: pane \d+ stopped at the 4096 bytes cap \(pipes\/capped\.log\)/.test(l)));

  // Toggle: on, then the same command again stops it; a pane that exits stops its pipe too.
  const piped = (on) => c.waitFor((x) => x.t === 'pipes' && x.pipes.some((e) => e.pane === p.id) === on);
  r = await cmd(`pipe-pane -t ${p.id} again`);
  assert.equal(r.ok, true, r.error);
  await piped(true);
  r = await cmd(`pipe-pane -t ${p.id} again`);
  assert.match(r.output, /pipe to pipes\/again\.log stopped/);
  await piped(false);
  r = await cmd(`pipe-pane -t ${p.id} last`);
  assert.equal(r.ok, true, r.error);
  await piped(true);
  out(p, 'bye');
  p.pty.emit('exit', 0);
  await c.waitFor((x) => x.t === 'pipes' && !x.pipes.some((e) => e.pane === p.id));
  assert.equal(fs.readFileSync(path.join(root, 'run', 'pipes', 'last.log'), 'utf8'), 'bye\n');
  r = await cmd(`pipe-pane -t ${p.id} again`);
  assert.match(r.error, /exited/);
});
