// Stage 7 hub wiring: the Burp feed runs only while a client watches AND a target is active,
// entries never carry secrets, Repeater/evidence round-trip by signature (no body over the WS),
// evidence is redacted under findings/evidence/, and BOLA diff is gated by rules.md.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startHub } from '../src/server.js';
import { interlockCheck } from '../src/interlock.js';
import { wsConnect } from './wsclient.js';

const SECRET = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJvbWVyIn0.SIG-secret-value-abcdefghijklmnop';
let root, runDir;

// A fake Burp MCP: initialize/tools-call over fetch, proxy history drawn from `history`.
function makeBurpFetch(history) {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    const msg = JSON.parse(opts.body);
    calls.push({ method: msg.method, name: msg.params && msg.params.name, args: msg.params && msg.params.arguments });
    const headers = new Map([['content-type', 'application/json'], ['mcp-session-id', 's1']]);
    let body;
    if (msg.method === 'initialize') body = { jsonrpc: '2.0', id: msg.id, result: { capabilities: {} } };
    else if (msg.method === 'tools/call' && msg.params.name === 'get_proxy_http_history') body = { jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify(history) }] } };
    else if (msg.method === 'tools/call' && msg.params.name === 'create_repeater_tab') body = { jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'ok' }] } };
    else body = {};
    return { status: 200, headers: { get: (k) => headers.get(k.toLowerCase()) }, text: async () => JSON.stringify(body), url };
  };
  return { fetchImpl, calls };
}

function config() {
  return {
    prefix: 'C-b', defaultProfile: 'cmd', defaultWorkspace: 'home',
    cyberBaseDir: root, targetsDir: path.join(root, 'targets'), macTargetsDir: '~/bugbounty-recon',
    probes: false, burp: { intervalMs: 600000, count: 200 },
    profiles: { cmd: { host: 'pc', label: 'cmd', command: 'cmd.exe /d' } },
    workspaces: { home: { type: 'general', cwd: root }, bb: { type: 'bugbounty', cwd: root } },
  };
}

const history = [
  { method: 'GET', url: 'https://api.acme.example/users/7', status: 200, requestHeaders: { Authorization: `Bearer ${SECRET}` }, requestBody: '', responseHeaders: { 'Set-Cookie': `sid=${SECRET}; HttpOnly` }, responseBody: `{"token":"${SECRET}"}` },
  { method: 'GET', url: 'https://api.acme.example/app.css', status: 200, responseHeaders: {}, responseBody: 'body{}' },
  { method: 'GET', url: 'https://evil.example/x', status: 200, responseHeaders: {}, responseBody: '' },
  { method: 'POST', url: 'https://api.acme.example/login', status: 401, responseHeaders: {}, responseBody: '' },
];

let hub, port, burpCalls;

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'qmux-bhub-'));
  runDir = path.join(root, 'run');
  const dir = path.join(root, 'targets', 'acme.example');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'scope.txt'), '*.acme.example\n');
  fs.writeFileSync(path.join(dir, 'rules.md'), 'Rate limit: 5 requests / sec.\n');
  fs.writeFileSync(path.join(dir, 'tokens.json'), JSON.stringify({ A: `Bearer ${SECRET}-A`, B: `Bearer ${SECRET}-B` }));
  // a manual-only target: BOLA must be refused
  const man = path.join(root, 'targets', 'manual');
  fs.mkdirSync(man, { recursive: true });
  fs.writeFileSync(path.join(man, 'scope.txt'), '*.manual.example\n');
  fs.writeFileSync(path.join(man, 'rules.md'), 'Automated tooling is not allowed. 3 requests/sec.\n');
});

after(() => {
  hub.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

const connect = () => wsConnect({ port, headers: { Origin: `http://127.0.0.1:${port}`, Cookie: `qmux_${port}=${hub.info.token}` } });

test('setup the hub with a fake Burp and a fake BOLA lib', async () => {
  const fake = makeBurpFetch(history);
  burpCalls = fake.calls;
  port = 20000 + Math.floor(Math.random() * 20000);
  hub = await startHub({
    port, open: false, runDir, config: config(), env: {}, burpFetch: fake.fetchImpl,
    bolaLib: { auditEndpoint: async (o) => ({ url: o.url, method: o.method, scopeVia: o.scope ? '*.acme.example' : null, verdict: 'PROPERLY_DENIED', severity: 'none', reasons: ['Peer (B) denied with HTTP 403'], statuses: { a: 200, b: 403, unauth: 401 } }) },
  });
  assert.ok(hub.burp, 'burp client built');
});

test('no Burp poll without a target, even when watching', async () => {
  const c = await connect();
  await c.waitFor((m) => m.t === 'hello');
  c.send({ t: 'burp-watch', on: true });
  await hub.pollBurp();
  assert.equal(burpCalls.length, 0, 'the hub makes no Burp call while no target is active');
  c.send({ t: 'burp-watch', on: false });
  c.socket.destroy();
});

test('quiet feed: only in-scope, non-static, de-duplicated entries, no secret', async () => {
  const c = await connect();
  await c.waitFor((m) => m.t === 'hello');
  c.send({ t: 'target', name: 'acme.example' });
  await c.waitFor((m) => m.t === 'target');
  c.send({ t: 'burp-watch', on: true });
  const feed = await c.waitFor((m) => m.t === 'burp' && m.entries && m.entries.length);
  const paths = feed.entries.map((e) => `${e.method} ${e.path}`);
  assert.deepEqual(paths, ['GET /users/7', 'POST /login']);
  assert.deepEqual(feed.dropped, { outOfScope: 1, static: 1, duplicate: 0 });
  const text = JSON.stringify(feed);
  assert.ok(!text.includes(SECRET), 'no secret in the feed');
  assert.ok(feed.entries[0].reqHeaderLines.some((l) => /^Authorization: Bearer \*\*\*\*/.test(l)));
  assert.equal(interlockCheck(feed).ok, true);
  c.send({ t: 'burp-watch', on: false });
  c.socket.destroy();
});

test('repeater and evidence round-trip by signature; evidence is redacted under findings/evidence', async () => {
  const c = await connect();
  await c.waitFor((m) => m.t === 'hello');
  c.send({ t: 'target', name: 'acme.example' });
  await c.waitFor((m) => m.t === 'target');
  c.send({ t: 'burp-watch', on: true });
  const feed = await c.waitFor((m) => m.t === 'burp' && m.entries && m.entries.length);
  const sig = feed.entries[0].sig;

  const before = burpCalls.length;
  c.send({ t: 'burp-repeater', sig, req: 1 });
  const rep = await c.waitFor((m) => m.req === 1);
  assert.equal(rep.ok, true);
  const rpt = burpCalls.slice(before).find((x) => x.name === 'create_repeater_tab');
  assert.ok(rpt && rpt.args.content.includes('Authorization: Bearer ' + SECRET.slice(0, 10)), 'Repeater gets the real request (hub side only)');

  c.send({ t: 'burp-evidence', sig, req: 2 });
  const ev = await c.waitFor((m) => m.req === 2);
  assert.equal(ev.ok, true);
  assert.match(ev.file, /^findings\/evidence\//);
  const evDir = path.join(root, 'targets', 'acme.example', 'findings', 'evidence');
  const files = fs.readdirSync(evDir);
  const reqFile = files.find((f) => f.endsWith('.req.txt'));
  const body = fs.readFileSync(path.join(evDir, reqFile), 'utf8');
  assert.ok(!body.includes(SECRET), 'evidence is redacted');
  assert.match(body, /Authorization: Bearer \*\*\*\*/);

  c.send({ t: 'burp-repeater', sig: 'NOPE', req: 3 });
  assert.equal((await c.waitFor((m) => m.req === 3)).ok, false);
  c.send({ t: 'burp-watch', on: false });
  c.socket.destroy();
});

test('BOLA diff: runs for an allowed target, refused when rules.md is manual-only', async () => {
  const c = await connect();
  await c.waitFor((m) => m.t === 'hello');
  c.send({ t: 'target', name: 'acme.example' });
  await c.waitFor((m) => m.t === 'target');
  c.send({ t: 'burp-watch', on: true });
  const feed = await c.waitFor((m) => m.t === 'burp' && m.entries && m.entries.length);

  c.send({ t: 'burp-bola', sig: feed.entries[0].sig, req: 1 });
  const r = await c.waitFor((m) => m.req === 1);
  assert.equal(r.t, 'bola');
  assert.equal(r.ok, true);
  assert.equal(r.result.verdict, 'PROPERLY_DENIED');
  assert.ok(!JSON.stringify(r).includes(SECRET));

  c.send({ t: 'burp-watch', on: false });
  c.send({ t: 'target', name: 'manual' });
  await c.waitFor((m) => m.t === 'target');
  c.send({ t: 'burp-bola', method: 'GET', url: 'https://api.manual.example/x', req: 2 });
  const r2 = await c.waitFor((m) => m.req === 2);
  assert.equal(r2.ok, false);
  assert.match(r2.error, /forbids automated tooling/);
  c.socket.destroy();
});
