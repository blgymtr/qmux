// Stage 11 paste buffers: the in-memory ring, the [MAC] secret rule for pastes, the buffer
// commands, the interlock for the new messages, the prompt-history rule and a real hub
// (buffer-set, buffers broadcast, buffer-paste, nothing on disk).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import * as L from '../public/layout.js';
import { BufferRing, BufferError, pastePlan, bufferPreview, BUFFER_MAX, BUFFER_BYTES } from '../src/buffers.js';
import { runLine, findCommand } from '../src/commands.js';
import { interlockCheck, unmasked, GUARDED } from '../src/interlock.js';
import { startHub } from '../src/server.js';
import { keepInHistory, keepBufferSel } from '../public/ui.js';
import { PrefixHandler, bufferKey } from '../public/keys.js';
import { wsConnect } from './wsclient.js';

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJvbWVyIn0.c2lnbmF0dXJlLXZhbHVl';
const AWS = 'AKIAABCDEFGHIJKLMNOP';
const SECRET = `curl -H "Authorization: Bearer ${JWT}" https://x.example`;

// ---------------------------------------------------------------- the ring

test('ring: rising names, newest first, at most 20, the oldest automatic buffer goes first', () => {
  let changes = 0;
  const ring = new BufferRing({ onChange: () => changes++ });
  assert.equal(ring.get(), null);
  assert.deepEqual(ring.set('one'), { name: 'buffer0', size: 3 });
  assert.deepEqual(ring.set('two'), { name: 'buffer1', size: 3 });
  assert.equal(ring.get().name, 'buffer1');
  assert.equal(ring.get('buffer0').text, 'one');
  ring.set('kept', { name: 'notes' });
  for (let i = 0; i < 30; i++) ring.set(`text ${i}`);
  assert.equal(ring.size, BUFFER_MAX);
  assert.equal(BUFFER_MAX, 20);
  assert.ok(ring.get('notes'), 'a named buffer outlives automatic ones');
  assert.equal(ring.get('buffer0'), null);
  assert.equal(ring.get().name, 'buffer31');
  assert.equal(changes, 33);
});

test('ring: same text twice stays one buffer; -b replaces, -a appends; delete', () => {
  const ring = new BufferRing();
  ring.set('same');
  assert.deepEqual(ring.set('same'), { name: 'buffer0', size: 4 });
  assert.equal(ring.size, 1);
  ring.set('a', { name: 'x' });
  ring.set('b', { name: 'x' });
  assert.equal(ring.get('x').text, 'b');
  assert.equal(ring.get().name, 'x');
  ring.set('c', { name: 'x', append: true });
  assert.equal(ring.get('x').text, 'bc');
  ring.set('!', { append: true });
  assert.equal(ring.get('x').text, 'bc!', 'append without a name: the newest buffer');
  assert.equal(ring.delete('x'), true);
  assert.equal(ring.delete('x'), false);
  assert.equal(ring.get().name, 'buffer0');
  ring.set('taken', { name: 'buffer1' });
  assert.equal(ring.set('next').name, 'buffer2', 'automatic names skip a name already in use');
});

test('ring: control characters cleaned, 64 kB cap, empty and bad names refused', () => {
  const ring = new BufferRing();
  ring.set('a\x1b[31mb\x03c\r\nd\te');
  assert.equal(ring.get().text, 'a[31mbc\nd\te');
  assert.equal(ring.get().lines, 2);
  assert.equal(BUFFER_BYTES, 64 * 1024);
  assert.doesNotThrow(() => ring.set('x'.repeat(BUFFER_BYTES)));
  assert.throws(() => ring.set('x'.repeat(BUFFER_BYTES + 1)), /too big/);
  assert.throws(() => ring.set(String.fromCharCode(0xe9).repeat(BUFFER_BYTES / 2 + 1)), /too big/, 'the cap counts UTF-8 bytes');
  assert.throws(() => ring.set(''), BufferError);
  assert.throws(() => ring.set('\x1b\x07'), /empty/);
  for (const name of ['', 'a b', '../x', 'x'.repeat(33), 'a/b', AWS]) assert.throws(() => ring.set('t', { name }), /bad buffer name/, name);
});

test('ring: the public list carries a masked first line only', () => {
  const ring = new BufferRing();
  ring.set(`\n  ${SECRET}\nsecond ${AWS}`);
  ring.set('-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----');
  ring.set('y'.repeat(300));
  const list = ring.publicList();
  assert.deepEqual(Object.keys(list[0]).sort(), ['lines', 'name', 'preview', 'size']);
  assert.equal(list[2].preview, 'curl -H "Authorization: Bearer ****" https://x.example');
  assert.equal(list[2].lines, 3);
  assert.ok(!list[1].preview.includes('b3BlbnNzaC1rZXktdjEAAAAA'));
  assert.equal(list[0].preview.length, 80);
  const json = JSON.stringify(list);
  for (const s of [JWT, AWS, 'b3BlbnNzaC1rZXktdjEAAAAA']) assert.ok(!json.includes(s), s);
  for (const e of list) assert.equal(unmasked(e.preview), false);
  assert.equal(bufferPreview('   \n\t\n'), '');
});

test('paste plan: [MAC] secret rule, masked / raw, bracketed paste, no Enter', () => {
  const ring = new BufferRing();
  assert.deepEqual(pastePlan(ring, { host: 'pc' }), { ok: false, error: 'no paste buffers' });
  assert.equal(pastePlan(ring, { name: 'nope', host: 'pc' }).error, 'no buffer nope');
  assert.equal(pastePlan(ring, { name: AWS, host: 'pc' }).error, 'no such buffer', 'a secret-looking name is not echoed');
  ring.set(SECRET);
  assert.deepEqual(pastePlan(ring, { host: 'mac' }), { ok: false, warn: 'secret', name: 'buffer0' });
  const pc = pastePlan(ring, { host: 'pc' });
  assert.equal(pc.bytes, SECRET, '[PC] panes get the text as is');
  assert.equal(pc.raw, false);
  const masked = pastePlan(ring, { host: 'mac', mode: 'masked' });
  assert.equal(masked.bytes, 'curl -H "Authorization: Bearer ****" https://x.example');
  const raw = pastePlan(ring, { host: 'mac', mode: 'raw' });
  assert.equal(raw.bytes, SECRET);
  assert.equal(raw.raw, true);
  ring.set('ls\npwd\n');
  assert.equal(pastePlan(ring, { host: 'mac' }).bytes, 'ls pwd', 'no Enter: lines joined');
  assert.equal(pastePlan(ring, { host: 'pc', bracketed: true }).bytes, '\x1b[200~ls\rpwd\x1b[201~');
});

// ---------------------------------------------------------------- commands

function ctxWith(hosts = { 1: 'pc', 2: 'mac' }) {
  const panes = new Map(Object.entries(hosts).map(([id, host]) => [Number(id), { id: Number(id), host, state: 'running', title: 'sh', cols: 80, rows: 24 }]));
  let lay = L.addWindow(L.emptyLayout(), { pane: 1, workspace: 'home' });
  const ctx = {
    inputs: [], logs: [], options: { 'base-index': 0 }, bindings: {},
    buffers: new BufferRing(),
    layout: () => lay, setLayout: (l) => { lay = l; },
    pane: (id) => panes.get(id) || null,
    input: (id, bytes) => { ctx.inputs.push([id, bytes]); return true; },
    bracketedPaste: () => false,
    setBinding: () => {},
    log: (l) => ctx.logs.push(l),
  };
  return ctx;
}

test('commands: set / list / show / delete, masked answers, the short names', async () => {
  for (const [a, n] of Object.entries({ lsb: 'list-buffers', showb: 'show-buffer', setb: 'set-buffer', pasteb: 'paste-buffer', deleteb: 'delete-buffer' })) {
    assert.equal(findCommand(a)?.name, n, a);
  }
  assert.ok(findCommand('choose-buffer'));
  const ctx = ctxWith();
  assert.equal((await runLine(ctx, 'list-buffers')).output, 'no paste buffers');
  let r = await runLine(ctx, `setb '${SECRET}'`);
  assert.equal(r.ok, true, r.error);
  assert.equal(r.output, `buffer0: ${SECRET.length} bytes`);
  assert.equal(ctx.buffers.get().text, SECRET, 'the hub keeps the raw text');
  r = await runLine(ctx, 'setb -b notes "hello world"');
  assert.equal(r.output, 'notes: 11 bytes');
  r = await runLine(ctx, 'lsb');
  assert.equal(r.output.split('\n')[0], 'notes: 11 bytes, 1 line: "hello world"');
  assert.match(r.output, /^buffer0: \d+ bytes, 1 line: "curl -H "Authorization: Bearer \*\*\*\*" https:\/\/x\.example"$/m);
  r = await runLine(ctx, 'show-buffer -b buffer0');
  assert.equal(r.output, 'curl -H "Authorization: Bearer ****" https://x.example', 'show-buffer is masked');
  assert.equal((await runLine(ctx, 'showb')).output, 'hello world', 'the newest without -b');
  assert.match((await runLine(ctx, 'showb -b gone')).error, /no buffer gone/);
  assert.match((await runLine(ctx, 'setb -a -b notes "!"')).output, /^notes: 12 bytes$/);
  assert.equal((await runLine(ctx, 'deleteb -b notes')).output, 'deleted notes');
  assert.equal((await runLine(ctx, 'deleteb')).output, 'deleted buffer0');
  assert.match((await runLine(ctx, 'deleteb')).error, /no paste buffers/);
  assert.match((await runLine(ctx, `setb -b ${AWS} x`)).error, /bad buffer name/);
  assert.match((await runLine(ctx, 'setb ""')).error, /empty/);
  for (const line of ['save-buffer /tmp/x', 'saveb x', 'load-buffer x', 'loadb x']) {
    assert.match((await runLine(ctx, line)).error, /never touch the disk/, line);
  }
  assert.match((await runLine(ctx, 'bind S save-buffer x')).error, /never touch the disk/);
});

test('commands: paste-buffer follows the [MAC] secret rule like send-keys', async () => {
  const ctx = ctxWith();
  assert.match((await runLine(ctx, 'pasteb -t 1')).error, /no paste buffers/);
  await runLine(ctx, `setb '${SECRET}'`);
  let r = await runLine(ctx, 'paste-buffer -t 1');
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(ctx.inputs.at(-1), [1, SECRET], '[PC] pane: as is');
  r = await runLine(ctx, 'paste-buffer -t 2');
  assert.equal(r.ok, false);
  assert.match(r.error, /\[MAC\].*--mask.*--raw/);
  assert.equal(ctx.inputs.length, 1, 'nothing was written to the [MAC] pane');
  r = await runLine(ctx, 'paste-buffer --mask -t 2');
  assert.equal(r.ok, true);
  assert.deepEqual(ctx.inputs.at(-1), [2, 'curl -H "Authorization: Bearer ****" https://x.example']);
  r = await runLine(ctx, 'paste-buffer --raw -t %2');
  assert.equal(r.ok, true);
  assert.deepEqual(ctx.inputs.at(-1), [2, SECRET]);
  assert.match(ctx.logs.at(-1), /unmasked buffer0 pasted into \[MAC\] pane 2/);
  assert.ok(!ctx.logs.join('\n').includes(JWT), 'the log never holds the text');
  await runLine(ctx, 'setb -b plain "whoami"');
  r = await runLine(ctx, 'pasteb -d -b plain -t 2');
  assert.equal(r.ok, true, 'a plain buffer needs no flag');
  assert.deepEqual(ctx.inputs.at(-1), [2, 'whoami']);
  assert.equal(ctx.buffers.get('plain'), null, '-d deleted it');
  r = await runLine(ctx, 'pasteb');
  assert.deepEqual(ctx.inputs.at(-1), [1, SECRET], 'no -t: the current pane');
  assert.match((await runLine(ctx, 'pasteb -t 9')).error, /no pane 9/);
});

test('commands: choose-buffer asks the browser for its list; the CLI gets the text', async () => {
  const ctx = ctxWith();
  await runLine(ctx, 'setb abc');
  const r = await runLine(ctx, 'choose-buffer');
  assert.equal(r.ok, true);
  assert.equal(r.action, 'choose-buffer');
  assert.match(r.output, /^buffer0: 3 bytes, 1 line: "abc"$/);
});

// ---------------------------------------------------------------- interlock, keys, history

test('interlock: buffers and buffer-saved carry names, sizes and masked lines only', () => {
  assert.ok(GUARDED.has('buffers') && GUARDED.has('buffer-saved'));
  const ok = { name: 'buffer0', size: 3, lines: 1, preview: 'abc' };
  assert.equal(interlockCheck({ t: 'buffers', buffers: [ok] }).ok, true);
  assert.equal(interlockCheck({ t: 'hello', buffers: [ok] }).ok, true);
  assert.equal(interlockCheck({ t: 'buffers', buffers: [{ ...ok, preview: `Bearer ${JWT}` }] }).ok, false);
  assert.equal(interlockCheck({ t: 'buffers', buffers: [{ ...ok, text: 'raw' }] }).ok, false);
  assert.equal(interlockCheck({ t: 'buffers', buffers: [{ ...ok, name: '../x' }] }).ok, false);
  assert.equal(interlockCheck({ t: 'hello', buffers: [{ ...ok, preview: `key ${AWS}` }] }).ok, false);
  assert.equal(interlockCheck({ t: 'buffers', buffers: 'x' }).ok, false);
  assert.equal(interlockCheck({ t: 'buffer-saved', ok: true, name: 'buffer3', size: 4, req: 1 }).ok, true);
  assert.equal(interlockCheck({ t: 'buffer-saved', ok: true, name: 'buffer3', text: 'x' }).ok, false);
  assert.equal(interlockCheck({ t: 'buffer-saved', ok: true, name: AWS }).ok, false);
  assert.equal(interlockCheck({ t: 'sent', pane: 1, ok: true, buffer: 'buffer1' }).ok, true);
  assert.equal(interlockCheck({ t: 'sent', pane: 1, ok: true, buffer: AWS }).ok, false);
});

test('keys: Ctrl+B ] pastes, Ctrl+B # chooses; the buffer list keys', () => {
  const p = new PrefixHandler('C-b');
  const press = (key) => { p.keydown({ key: 'b', ctrlKey: true }); return p.keydown({ key }); };
  assert.deepEqual(press(']'), { cmd: 'paste-buffer' });
  assert.deepEqual(press('#'), { cmd: 'choose-buffer' });
  assert.deepEqual(bufferKey({ key: 'j' }), { action: 'move', n: 1 });
  assert.deepEqual(bufferKey({ key: 'ArrowUp' }), { action: 'move', n: -1 });
  assert.deepEqual(bufferKey({ key: 'Enter' }), { action: 'paste' });
  assert.deepEqual(bufferKey({ key: 'd' }), { action: 'delete' });
  assert.deepEqual(bufferKey({ key: 'Escape' }), { action: 'exit' });
  assert.deepEqual(bufferKey({ key: 'd', ctrlKey: true }), { action: 'ignore' });
});

test('prompt history: set-buffer lines are never kept, however they are quoted', () => {
  for (const line of ['set-buffer secret', 'setb -b x secret', '  setb x', "'set-buffer' x", '"setb" x', 's\\etb x', 'setb']) {
    assert.equal(keepInHistory(line), false, line);
  }
  for (const line of ['set -g mouse on', 'show-buffer', 'list-buffers', 'paste-buffer -t 1', 'setw x']) assert.equal(keepInHistory(line), true, line);
  assert.equal(keepInHistory('   '), false);
});

test('choose-buffer selection follows the name, else the place', () => {
  const list = [{ name: 'b2' }, { name: 'b1' }, { name: 'b0' }];
  assert.deepEqual(keepBufferSel(list, 'b1', 0), { name: 'b1', index: 1 });
  assert.deepEqual(keepBufferSel(list, 'gone', 2), { name: 'b0', index: 2 });
  assert.deepEqual(keepBufferSel(list, 'gone', 7), { name: 'b0', index: 2 });
  assert.deepEqual(keepBufferSel([], 'b1', 1), { name: null, index: 0 });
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
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'qmux-s11buf-'));
  port = 20000 + Math.floor(Math.random() * 20000);
  hub = await startHub({
    port, open: false, runDir: path.join(root, 'run'), env: {}, log: () => {},
    config: {
      port, prefix: 'C-b', defaultProfile: 'sh', defaultWorkspace: 'home', probes: false, burp: false, mac: { target: 'mac' },
      profiles: { sh: { host: 'pc', label: 'sh', command: 'x' }, z: { host: 'mac', label: 'zsh', remote: 'zsh -l' } },
      workspaces: { home: { type: 'general', cwd: root } },
    },
    spawnPty: (o) => { const p = new FakePty(o); ptys.push(p); return p; },
  });
  c = await wsConnect({ port, headers: { Origin: `http://127.0.0.1:${port}`, Cookie: `qmux_${port}=${hub.info.token}` } });
  const hello = await c.waitFor((m) => m.t === 'hello');
  assert.deepEqual(hello.buffers, []);
});

after(() => {
  c.socket.destroy();
  hub.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

let req = 0;
async function spawn(profile) {
  const r = ++req;
  c.send({ t: 'spawn', workspace: 'home', profile, cols: 80, rows: 24, req: r });
  const pane = (await c.waitFor((m) => m.req === r && m.t === 'spawned')).pane;
  return { pane, pty: ptys.at(-1) };
}

const noLeak = (m) => { for (const s of [JWT, AWS]) assert.ok(!JSON.stringify(m).includes(s), `${m.t} leaks ${s}`); };

test('hub: buffer-set -> buffer-saved and a masked buffers broadcast; hello lists them', async () => {
  c.send({ t: 'buffer-set', text: SECRET, req: 500 });
  const saved = await c.waitFor((m) => m.t === 'buffer-saved' && m.req === 500);
  assert.deepEqual(saved, { t: 'buffer-saved', ok: true, name: 'buffer0', size: SECRET.length, req: 500 });
  const b = await c.waitFor((m) => m.t === 'buffers');
  assert.equal(b.buffers[0].preview, 'curl -H "Authorization: Bearer ****" https://x.example');
  noLeak(b);
  assert.equal(interlockCheck(b).ok, true);
  c.send({ t: 'buffer-set', text: 'x'.repeat(BUFFER_BYTES + 1), req: 501 });
  const big = await c.waitFor((m) => m.t === 'buffer-saved' && m.req === 501);
  assert.equal(big.ok, false);
  assert.match(big.error, /too big/);
  c.send({ t: 'buffer-set', text: 42, req: 502 });
  assert.equal((await c.waitFor((m) => m.t === 'buffer-saved' && m.req === 502)).ok, false);
  const c2 = await wsConnect({ port, headers: { Origin: `http://127.0.0.1:${port}`, Cookie: `qmux_${port}=${hub.info.token}` } });
  const hello = await c2.waitFor((m) => m.t === 'hello');
  c2.socket.destroy();
  assert.equal(hello.buffers.length, 1);
  noLeak(hello);
});

test('hub: buffer-paste into [PC] and [MAC] panes, secret rule and delete', async () => {
  const pc = await spawn('sh');
  const mac = await spawn('z');
  const paste = async (extra) => {
    c.send({ t: 'buffer-paste', req: ++req, ...extra });
    const m = await c.waitFor((x) => x.t === 'sent');
    noLeak(m);
    assert.equal(interlockCheck(m).ok, true);
    return m;
  };
  let m = await paste({ pane: pc.pane.id });
  assert.deepEqual(m, { t: 'sent', pane: pc.pane.id, ok: true, chars: SECRET.length, execute: false, host: 'pc', buffer: 'buffer0', req });
  assert.equal(pc.pty.writes.at(-1), SECRET);
  const before = mac.pty.writes.length;
  m = await paste({ pane: mac.pane.id });
  // Stage 12: a warn names the host label and the remote panes ({ pane, label }).
  assert.deepEqual(m, { t: 'sent', pane: mac.pane.id, ok: false, warn: 'secret', host: 'mac', label: 'MAC', execute: false, buffer: 'buffer0', remote: [{ pane: mac.pane.id, label: 'MAC' }], req });
  assert.equal(mac.pty.writes.length, before, 'nothing written before the answer');
  m = await paste({ pane: mac.pane.id, name: 'buffer0', mode: 'masked' });
  assert.equal(m.ok, true);
  assert.equal(mac.pty.writes.at(-1), 'curl -H "Authorization: Bearer ****" https://x.example');
  m = await paste({ pane: mac.pane.id, name: 'buffer0', mode: 'raw', delete: true });
  assert.equal(m.ok, true);
  assert.equal(mac.pty.writes.at(-1), SECRET);
  assert.deepEqual((await c.waitFor((x) => x.t === 'buffers' && x.buffers.length === 0)).buffers, [], '-d / delete: gone, and every client hears it');
  m = await paste({ pane: pc.pane.id });
  assert.equal(m.error, 'no paste buffers');
  m = await paste({ pane: 999 });
  assert.equal(m.error, 'no such pane');
});

test('hub: buffers never touch the disk', async () => {
  c.send({ t: 'buffer-set', text: `disk check ${AWS}`, req: 900 });
  await c.waitFor((m) => m.t === 'buffer-saved' && m.req === 900);
  c.send({ t: 'cmd', line: 'setb -b ondisk "marker-7f3a"', req: 901 });
  await c.waitFor((m) => m.t === 'cmd-result' && m.req === 901);
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
  for (const f of walk(root)) {
    const body = fs.readFileSync(f, 'utf8');
    assert.ok(!body.includes(AWS) && !body.includes('marker-7f3a'), `buffer text found in ${path.basename(f)}`);
  }
});
