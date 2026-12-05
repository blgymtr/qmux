// Stage 6 hub wiring: active target (persisted in the run dir), target and scope-check messages,
// hello fields, status broadcasts, bugbounty panes under the target, and the leak interlock.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startHub } from '../src/server.js';
import { interlockCheck, RULE_KEYS } from '../src/interlock.js';
import { wsConnect, waitOutput } from './wsclient.js';

const win = process.platform === 'win32';
const SECRET = 'sk-live-THIS-MUST-NEVER-LEAVE-THE-HUB-1234567890';
let hub, port, root, runDir, burpUp = true;

function config() {
  return {
    prefix: 'C-b', defaultProfile: 'cmd', defaultWorkspace: 'home',
    cyberBaseDir: root, targetsDir: path.join(root, 'targets'), macTargetsDir: '~/bugbounty-recon',
    probes: { burpPort: 8080, burpMcpPort: 9876, cyberBasePort: 8787, localAi: '', intervalMs: 600000 },
    profiles: { cmd: { host: 'pc', label: 'cmd', command: 'cmd.exe /d' } },
    workspaces: { home: { type: 'general', cwd: root }, bb: { type: 'bugbounty', cwd: root } },
  };
}

const probe = { probeTcp: async (host, p) => host === '127.0.0.1' && p === 8080 && burpUp };

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'qmux-thub-'));
  runDir = path.join(root, 'run');
  const add = (name, files) => {
    fs.mkdirSync(path.join(root, 'targets', name), { recursive: true });
    for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(root, 'targets', name, f), text);
  };
  add('acme.example', {
    'scope.txt': '*.acme.example\n!status.acme.example\nhttps://docs.other.example/api\n',
    'rules.md': '# Rules\nRate limit: 5 requests / sec.\n',
    'headers.json': JSON.stringify({ Authorization: `Bearer ${SECRET}`, apiKey: SECRET }),
    'tokens.json': JSON.stringify({ token: SECRET }),
    '.env': `API_KEY=${SECRET}\n`,
  });
  add('beta', { 'rules.md': 'Automated tooling is not allowed.\n' });
  port = 20000 + Math.floor(Math.random() * 20000);
  hub = await startHub({ port, open: false, runDir, config: config(), env: {}, probe });
});

after(() => {
  hub.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); // panes may still hold the folder
});

const connect = (p = port, h = hub) => wsConnect({ port: p, headers: { Origin: `http://127.0.0.1:${p}`, Cookie: `qmux_${p}=${h.info.token}` } });

// Every key anywhere in a message.
function allKeys(v, out = []) {
  if (v && typeof v === 'object') for (const [k, c] of Object.entries(v)) { out.push(k); allKeys(c, out); }
  return out;
}

function assertNoLeak(msg) {
  const text = JSON.stringify(msg);
  assert.ok(!text.includes(SECRET), `${msg.t} carries a secret`);
  assert.ok(!text.includes(JSON.stringify(root).slice(1, -1)), `${msg.t} carries a folder path`);
  const bad = allKeys(msg).filter((k) => /^(cfg|config|api[-_]?key|\.?env|dotenv|tokens?|headers|cookies?|authorization|dir|pcDir|macDir|targetsDir|cyberBaseDir)$/i.test(k));
  assert.deepEqual(bad, [], `${msg.t} has forbidden fields`);
  if (msg.target) assert.deepEqual(Object.keys(msg.target.rules).sort(), [...RULE_KEYS].sort());
  assert.equal(interlockCheck(msg).ok, true);
}

test('hello: targets, no active target, status and the scope matcher; nothing leaks', async () => {
  const c = await connect();
  const hello = await c.waitFor((m) => m.t === 'hello');
  assert.deepEqual(hello.targets, [
    { name: 'acme.example', hasScope: true, hasRules: true },
    { name: 'beta', hasScope: false, hasRules: true },
  ]);
  assert.equal(hello.target, null);
  assert.equal(hello.scopeLib, 'built-in');
  assert.deepEqual(Object.keys(hello.status).sort(), ['burp', 'burpMcp', 'cyberBase', 'localAi']);
  assertNoLeak(hello);
  c.socket.destroy();
});

test('target: set, broadcast to every client, persisted; unknown and unsafe names refused', async () => {
  const a = await connect();
  const b = await connect();
  await a.waitFor((m) => m.t === 'hello');
  await b.waitFor((m) => m.t === 'hello');

  for (const [req, name] of [[1, 'nope'], [2, '..'], [3, '../targets/acme.example'], [4, 'acme.example/..'], [5, 'headers.json']]) {
    a.send({ t: 'target', name, req });
    const r = await a.waitFor((m) => m.req === req);
    assert.equal(r.t, 'error', name);
    assert.match(r.message, /unknown target/);
  }
  a.send({ t: 'target', name: 7, req: 6 });
  assert.equal((await a.waitFor((m) => m.req === 6)).t, 'error');
  assert.equal(fs.existsSync(path.join(runDir, 'target.json')), false, 'nothing saved for a refused target');

  a.send({ t: 'target', name: 'acme.example' });
  for (const c of [a, b]) {
    const m = await c.waitFor((x) => x.t === 'target');
    assert.equal(m.target.name, 'acme.example');
    assert.deepEqual(m.target.scope, { hosts: 0, wildcards: 1, outOfScope: 1, pathOnly: 1, ignored: 0 });
    assert.deepEqual(m.target.rules, { automatedAllowed: true, maxRPS: 4, notes: 'rules.md allows 5/s; tools throttle to 4/s' });
    assert.equal(m.targets.length, 2);
    assertNoLeak(m);
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(runDir, 'target.json'), 'utf8')), { name: 'acme.example' });

  // A second hub on the same run dir starts with the same target.
  const port2 = port + 1;
  const hub2 = await startHub({ port: port2, open: false, runDir, config: { ...config(), probes: false }, env: {} });
  try {
    const c2 = await connect(port2, hub2);
    const hello2 = await c2.waitFor((m) => m.t === 'hello');
    assert.equal(hello2.target.name, 'acme.example');
    assert.equal(hello2.status, null);
    assertNoLeak(hello2);
    c2.socket.destroy();
  } finally { hub2.close(); }

  a.socket.destroy();
  b.socket.destroy();
});

test('scope-check: whole-host scope through the matcher, with reasons', async () => {
  const c = await connect();
  await c.waitFor((m) => m.t === 'hello');
  const ask = async (req, target, host) => { c.send({ t: 'scope-check', target, host, req }); return c.waitFor((m) => m.req === req); };
  let r = await ask(1, 'acme.example', 'https://api.acme.example/v1');
  assert.deepEqual([r.t, r.ok, r.via], ['scope-result', true, '*.acme.example']);
  r = await ask(2, 'acme.example', 'status.acme.example');
  assert.equal(r.ok, false);
  assert.match(r.why, /OUT of scope/);
  r = await ask(3, 'acme.example', 'docs.other.example');
  assert.match(r.why, /host-wide active scanning refused/);
  r = await ask(4, 'acme.example', 'evil.example');
  assert.match(r.why, /not listed/);
  r = await ask(5, 'beta', 'beta.example');
  assert.match(r.why, /scope.txt missing/);
  r = await ask(6, '../targets/acme.example', 'api.acme.example');
  assert.equal(r.ok, false);
  r = await ask(7, 'acme.example', { not: 'a string' });
  assert.equal(r.ok, false);
  c.socket.destroy();
});

test('status: probe changes are broadcast and carry no secrets', async () => {
  const c = await connect();
  const hello = await c.waitFor((m) => m.t === 'hello');
  burpUp = !hello.status.burp.up;
  await hub.monitor.probe();
  const m = await c.waitFor((x) => x.t === 'status');
  assert.equal(m.status.burp.up, burpUp);
  assert.equal(m.status.burpMcp.up, false);
  assert.equal(m.status.localAi, null);
  assertNoLeak(m);
  c.socket.destroy();
});

test('spawn: a bugbounty pane opens in the target folder with QMUX_TARGET and QMUX_MAX_RPS; general panes do not', { skip: !win }, async () => {
  const c = await connect();
  await c.waitFor((m) => m.t === 'hello');
  c.send({ t: 'target', name: 'acme.example' });
  await c.waitFor((m) => m.t === 'target');

  c.send({ t: 'spawn', workspace: 'bb', cols: 120, rows: 30, req: 1 });
  const bb = (await c.waitFor((m) => m.req === 1)).pane;
  assert.equal(bb.target, 'acme.example');
  c.send({ t: 'input', pane: bb.id, data: 'echo T=%QMUX_TARGET% R=%QMUX_MAX_RPS% D=%CD%\r' });
  const out = await waitOutput(c, bb.id, /T=acme\.example R=4 D=\S+/);
  assert.match(out, /D=\S*acme\.example/i);

  c.send({ t: 'spawn', workspace: 'home', cols: 120, rows: 30, req: 2 });
  const home = (await c.waitFor((m) => m.req === 2)).pane;
  assert.equal(home.target, undefined);
  c.send({ t: 'input', pane: home.id, data: 'echo T=%QMUX_TARGET%.\r' });
  await waitOutput(c, home.id, /T=%QMUX_TARGET%\.\r?\n/);

  // Clearing the target: bugbounty panes open in the workspace folder again.
  c.send({ t: 'target', name: '' });
  assert.equal((await c.waitFor((m) => m.t === 'target')).target, null);
  c.send({ t: 'spawn', workspace: 'bb', cols: 120, rows: 30, req: 3 });
  assert.equal((await c.waitFor((m) => m.req === 3)).pane.target, undefined);
  for (const id of [bb.id, home.id]) c.send({ t: 'kill', pane: id });
  c.socket.destroy();
});

test('interlockCheck: refuses config, API key, .env and extra rule fields anywhere', () => {
  const good = { t: 'target', target: { name: 'a', hasScope: true, hasRules: true, scope: { hosts: 1 }, rules: { automatedAllowed: true, maxRPS: 1, notes: 'x' } }, targets: [{ name: 'a', hasScope: true, hasRules: false }] };
  assert.deepEqual(interlockCheck(good), { ok: true });
  const bad = [
    { t: 'hello', cfg: {} },
    { t: 'hello', config: { port: 1 } },
    { t: 'status', status: { burp: { apiKey: 'x' } } },
    { t: 'status', status: { localAi: { api_key: 'x' } } },
    { t: 'hello', panes: [{ id: 1, env: { PATH: 'x' } }] },
    { t: 'hello', '.env': 'A=1' },
    { t: 'hello', layout: { windows: [{ deep: { Authorization: 'Bearer x' } }] } },
    { t: 'target', target: { ...good.target, dir: 'C:/x' } },
    { t: 'target', target: { ...good.target, rules: { automatedAllowed: true, maxRPS: 1, limit: 2 } } },
    { t: 'target', target: { ...good.target, scope: { hosts: 1, list: ['a.com'] } } },
    { t: 'target', targets: [{ name: 'a', pcDir: 'C:/x' }] },
  ];
  for (const m of bad) assert.equal(interlockCheck(m).ok, false, JSON.stringify(m));
});
