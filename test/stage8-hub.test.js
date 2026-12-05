// Stage 8 hub wiring with fake PTYs and a fake ssh: signals only from bugbounty panes ([PC] and
// [MAC]) and BOLA diff, masked and interlock-clean; Ctrl+Shift+S captures written redacted to the
// target's findings/evidence/ or run/snapshots/ with a relative name only; the one-way shortlist
// hand-off with change-only writes.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { startHub } from '../src/server.js';
import { interlockCheck } from '../src/interlock.js';
import { wsConnect } from './wsclient.js';
import { fakeSpawn } from './fakes.js';

const AWS = 'AKIAABCDEFGHIJKLMNOP';
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJvbWVyIn0.c2lnbmF0dXJlLXZhbHVl';
let root, runDir, hub, port;
const ptys = [];
let sshPlan = { code: 3 };
let sshCalls = [];

class FakePty extends EventEmitter {
  constructor(opts) { super(); this.opts = opts; }
  write() {}
  resize() {}
  kill() { setImmediate(() => this.emit('exit', 1)); }
}

function config() {
  return {
    prefix: 'C-b', defaultProfile: 'sh', defaultWorkspace: 'home',
    cyberBaseDir: root, targetsDir: path.join(root, 'targets'), macTargetsDir: '~/bugbounty-recon',
    probes: false, burp: false, mac: { target: 'mac' },
    profiles: { sh: { host: 'pc', label: 'sh', command: 'x' }, z: { host: 'mac', label: 'zsh', remote: 'zsh -l' } },
    workspaces: { home: { type: 'general', cwd: root }, bb: { type: 'bugbounty', cwd: root } },
  };
}

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'qmux-s8-'));
  runDir = path.join(root, 'run');
  const dir = path.join(root, 'targets', 'acme.example');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'scope.txt'), '*.acme.example\n');
  fs.writeFileSync(path.join(dir, 'tokens.json'), JSON.stringify({ A: `Bearer ${JWT}`, B: `Bearer ${JWT}B` }));
  fs.mkdirSync(path.join(root, 'targets', 'beta'), { recursive: true });
  const fake = fakeSpawn(() => sshPlan);
  sshCalls = fake.calls;
  port = 20000 + Math.floor(Math.random() * 20000);
  hub = await startHub({
    port, open: false, runDir, config: config(), env: {},
    spawnPty: (opts) => { const p = new FakePty(opts); ptys.push(p); return p; },
    handoffSpawn: fake.spawn,
    bolaLib: { auditEndpoint: async (o) => ({ url: o.url, method: o.method, verdict: 'LIKELY_BOLA', severity: 'high', reasons: ['B got A data'], statuses: { a: 200, b: 200, unauth: 401 } }) },
  });
});

after(() => {
  hub.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

const connect = () => wsConnect({ port, headers: { Origin: `http://127.0.0.1:${port}`, Cookie: `qmux_${port}=${hub.info.token}` } });

async function spawn(c, req, workspace, profile = 'sh') {
  c.send({ t: 'spawn', workspace, profile, cols: 80, rows: 24, req });
  const pane = (await c.waitFor((m) => m.req === req)).pane;
  return { pane, pty: ptys.at(-1) };
}

function assertClean(msg) {
  const text = JSON.stringify(msg);
  for (const s of [AWS, JWT, root.replace(/\\/g, '\\\\')]) assert.ok(!text.includes(s), `${msg.t} leaks ${s.slice(0, 12)}`);
  assert.equal(interlockCheck(msg).ok, true, JSON.stringify(interlockCheck(msg)));
}

test('hello carries the (empty) signals board and the pattern source', async () => {
  const c = await connect();
  const hello = await c.waitFor((m) => m.t === 'hello');
  assert.deepEqual(hello.signals, []);
  assert.equal(hello.signalLib, 'built-in');
  c.socket.destroy();
});

test('signals: bugbounty [PC] and [MAC] panes feed the board, general panes never; lines masked', async () => {
  const c = await connect();
  await c.waitFor((m) => m.t === 'hello');
  c.send({ t: 'target', name: 'acme.example' });
  await c.waitFor((m) => m.t === 'signals' && m.reset);
  const home = await spawn(c, 1, 'home');
  const pc = await spawn(c, 2, 'bb');
  const mac = await spawn(c, 3, 'bb', 'z');
  assert.equal(mac.pane.host, 'mac');
  home.pty.emit('data', Buffer.from(`HTTP 500 internal error ${AWS}\r\n`));
  pc.pty.emit('data', Buffer.from(`\x1b[31mleak: aws_key=${AWS}\x1b[0m\r\nGET /api/v1/users -> 500\r\n`));
  mac.pty.emit('data', Buffer.from('https://acme-assets.s3.amazonaws.com/logo.png\n'));
  const got = [];
  while (got.length < 3) got.push(...(await c.waitFor((m) => m.t === 'signals' && !m.reset)).entries);
  for (const e of got) assert.notEqual(e.pane, home.pane.id, 'general pane fed the board');
  const by = Object.fromEntries(got.map((e) => [e.pattern, e]));
  assert.deepEqual(Object.keys(by).sort(), ['cloud-bucket', 'secret-leak', 'server-error']);
  assert.equal(by['secret-leak'].line, 'leak: aws_key=****');
  assert.equal(by['secret-leak'].host, 'pc');
  assert.equal(by['cloud-bucket'].host, 'mac');
  assert.equal(by['secret-leak'].target, 'acme.example');
  assertClean({ t: 'signals', entries: got });
  assert.equal(hub.signals.list()[0].pattern, 'secret-leak', 'board keeps priority order');

  // BOLA diff hits join the board; a new target empties it.
  c.send({ t: 'burp-bola', method: 'GET', url: 'https://api.acme.example/users/7', req: 4 });
  assert.equal((await c.waitFor((m) => m.req === 4)).result.verdict, 'LIKELY_BOLA');
  const bola = (await c.waitFor((m) => m.t === 'signals' && !m.reset)).entries;
  assert.equal(bola[0].pattern, 'bola');
  assert.equal(bola[0].label, 'LIKELY_BOLA (high)');
  c.send({ t: 'signals-clear' });
  const cleared = await c.waitFor((m) => m.t === 'signals' && m.reset);
  assert.deepEqual(cleared.entries, []);
  for (const p of [home, pc, mac]) c.send({ t: 'kill', pane: p.pane.id });
  c.socket.destroy();
});

test('capture: bugbounty pane -> targets/<t>/findings/evidence, others -> run/snapshots; redacted; relative names', async () => {
  const c = await connect();
  await c.waitFor((m) => m.t === 'hello');
  c.send({ t: 'target', name: 'acme.example' });
  await c.waitFor((m) => m.t === 'target');
  const bb = await spawn(c, 1, 'bb');
  const home = await spawn(c, 2, 'home');
  bb.pty.emit('data', Buffer.from(`$ curl -H "Authorization: Bearer ${JWT}" https://api.acme.example/me\r\nAuthorization: Bearer ${JWT}\r\nkey=${AWS}\r\n`));
  home.pty.emit('data', Buffer.from('hello from home\r\n'));

  c.send({ t: 'capture', pane: bb.pane.id, req: 3 });
  const a = await c.waitFor((m) => m.req === 3);
  assert.equal(a.ok, true, a.error);
  assert.match(a.file, new RegExp(`^targets/acme\\.example/findings/evidence/pane-[0-9TZ-]+-${bb.pane.id}\\.txt$`));
  assertClean(a);
  const body = fs.readFileSync(path.join(root, a.file), 'utf8');
  assert.ok(!body.includes(JWT) && !body.includes(AWS), 'capture is redacted');
  assert.match(body, /Authorization: Bearer \*\*\*\*/);
  assert.match(body, /^# qmux pane capture \(redacted\)/);
  assert.match(body, /# target: acme\.example/);

  c.send({ t: 'capture', pane: home.pane.id, req: 4 });
  const b = await c.waitFor((m) => m.req === 4);
  assert.match(b.file, /^run\/snapshots\/pane-.*\.txt$/);
  assert.match(fs.readFileSync(path.join(runDir, 'snapshots', path.basename(b.file)), 'utf8'), /hello from home/);

  // The pane's own target wins over the active one: evidence never lands in another program.
  c.send({ t: 'target', name: 'beta' });
  await c.waitFor((m) => m.t === 'target');
  c.send({ t: 'capture', pane: bb.pane.id, req: 5 });
  assert.match((await c.waitFor((m) => m.req === 5)).file, /^targets\/acme\.example\//);
  c.send({ t: 'target', name: '' });
  await c.waitFor((m) => m.t === 'target');
  const bare = await spawn(c, 6, 'bb');
  c.send({ t: 'capture', pane: bare.pane.id, req: 7 });
  assert.match((await c.waitFor((m) => m.req === 7)).file, /^run\/snapshots\//, 'bugbounty pane without a target');

  c.send({ t: 'capture', pane: 9999, req: 8 });
  assert.deepEqual(await c.waitFor((m) => m.req === 8), { t: 'captured', ok: false, error: 'no such pane', req: 8 });
  for (const p of [bb, home, bare]) c.send({ t: 'kill', pane: p.pane.id });
  c.socket.destroy();
});

test('shortlist: Mac -> PC only, written once per change, broadcast on change', async () => {
  const a = await connect();
  const b = await connect();
  await a.waitFor((m) => m.t === 'hello');
  await b.waitFor((m) => m.t === 'hello');

  a.send({ t: 'target', name: '' });
  await a.waitFor((m) => m.t === 'target');
  a.send({ t: 'shortlist-sync', req: 1 });
  assert.match((await a.waitFor((m) => m.req === 1)).error, /no active target/);

  a.send({ t: 'target', name: 'acme.example' });
  await a.waitFor((m) => m.t === 'target');
  sshPlan = { code: 3 };
  a.send({ t: 'shortlist-sync', req: 2 });
  const miss = await a.waitFor((m) => m.req === 2);
  assert.deepEqual([miss.ok, miss.missing], [false, true]);

  const json = JSON.stringify({ hosts: ['api.acme.example', 'dev.acme.example'] });
  sshPlan = { chunks: [Buffer.from(json)] };
  const before = sshCalls.length;
  a.send({ t: 'shortlist-sync', req: 3 });
  for (const c of [a, b]) {
    const m = await c.waitFor((x) => x.t === 'shortlist' && x.changed === true);
    assert.deepEqual([m.ok, m.items, m.target, m.req], [true, 2, 'acme.example', undefined]);
    assertClean(m);
  }
  const file = path.join(root, 'targets', 'acme.example', 'recon', 'shortlist.json');
  assert.equal(fs.readFileSync(file, 'utf8'), json);
  const call = sshCalls[before];
  assert.equal(call.args[0], '-n');
  assert.ok(call.args.includes('BatchMode=yes') && call.args.includes('StrictHostKeyChecking=yes'));
  assert.match(call.args.at(-1), /bugbounty-recon\/acme\.example\/shortlist\.json'; \[ -f "\$f" \] \|\| exit 3; exec head -c 2097153 -- "\$f"$/);

  a.send({ t: 'shortlist-sync', req: 4 });
  const same = await a.waitFor((m) => m.req === 4);
  assert.deepEqual([same.ok, same.changed], [true, false]);

  sshPlan = { chunks: [Buffer.from('{broken')] };
  a.send({ t: 'shortlist-sync', req: 5 });
  assert.match((await a.waitFor((m) => m.req === 5)).error, /not valid JSON/);
  assert.equal(fs.readFileSync(file, 'utf8'), json, 'old copy kept');
  a.socket.destroy();
  b.socket.destroy();
});
