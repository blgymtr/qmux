// Security tests: every request without a valid token, from a foreign Host or
// from a foreign Origin must be rejected; the hub listens on 127.0.0.1, plus its Tailscale address in tailscale mode.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startHub, resolveToken } from '../src/server.js';
import { Guard } from '../src/security.js';
import { wsConnect } from './wsclient.js';

let hub, port, token, runDir;

before(async () => {
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qmux-test-'));
  port = 20000 + Math.floor(Math.random() * 20000);
  hub = await startHub({ port, open: false, runDir, config: { prefix: 'C-b' } });
  token = hub.info.token;
});

after(() => {
  hub.close();
  fs.rmSync(runDir, { recursive: true, force: true });
});

function get(pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, headers }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('binds to loopback only', () => {
  assert.deepEqual(hub.servers.map((s) => s.address().address), ['127.0.0.1']);
  assert.equal(hub.info.transport, 'loopback');
  assert.equal(hub.info.tailscaleUrl, null);
});

test('token is long and random', () => {
  assert.ok(token.length >= 43);
  assert.match(token, /^[A-Za-z0-9_-]+$/);
});

test('QMUX_TOKEN: accepts a strong pre-shared key, refuses weak ones', () => {
  const psk = 'a'.repeat(20) + 'B-_9'.repeat(4);
  assert.equal(resolveToken(psk), psk);
  for (const weak of ['short', 'x'.repeat(31), 'has space'.repeat(5), 'quote"'.repeat(8)]) {
    assert.throws(() => resolveToken(weak), /QMUX_TOKEN/);
  }
  assert.notEqual(resolveToken(undefined), resolveToken(undefined));
});

test('rejects requests without a token', async () => {
  for (const p of ['/', '/health', '/app.js', '/theme.css', '/nope']) {
    const r = await get(p);
    assert.equal(r.status, 401, p);
  }
});

test('rejects a wrong token of the same length', async () => {
  const wrong = token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A');
  assert.equal((await get('/health', { 'x-qmux-token': wrong })).status, 401);
  assert.equal((await get(`/health?t=${wrong}`)).status, 401);
});

test('accepts the token in a header', async () => {
  const r = await get('/health', { 'x-qmux-token': token });
  assert.equal(r.status, 200);
  assert.equal(JSON.parse(r.body).ok, true);
});

test('rejects a foreign Host even with a valid token (DNS rebinding)', async () => {
  for (const host of [`evil.example:${port}`, '127.0.0.1', `127.0.0.1:${port + 1}`, `0.0.0.0:${port}`]) {
    const r = await get('/health', { Host: host, 'x-qmux-token': token });
    assert.equal(r.status, 403, host);
  }
});

test('rejects a foreign Origin even with a valid token', async () => {
  const r = await get('/health', { Origin: 'https://evil.example', 'x-qmux-token': token });
  assert.equal(r.status, 403);
});

test('trades a URL token for an HttpOnly SameSite=Strict cookie', async () => {
  const r = await get(`/?t=${token}`);
  assert.equal(r.status, 302);
  assert.equal(r.headers.location, '/');
  const cookie = r.headers['set-cookie'][0];
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  const page = await get('/', { Cookie: cookie.split(';')[0] });
  assert.equal(page.status, 200);
  assert.match(page.body, /<title>qmux<\/title>/);
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal(page.headers['x-frame-options'], 'DENY');
});

test('CSP: frame-src opens only loopback dev servers (Preview tab); qmux itself is never framed', () => {
  const csp = new Guard({ port: 7777, token: 'x'.repeat(43) }).securityHeaders()['Content-Security-Policy'];
  const dirs = Object.fromEntries(csp.split(';').map((d) => d.trim().split(/\s+/)).map(([k, ...v]) => [k, v]));
  assert.deepEqual(dirs['frame-src'], ['http://127.0.0.1:*', 'http://localhost:*']);
  assert.deepEqual(dirs['frame-ancestors'], ["'none'"]);
  assert.deepEqual(dirs['default-src'], ["'none'"]);
  assert.equal(dirs['child-src'], undefined, 'no wider fallback for frames');
  for (const src of dirs['frame-src']) assert.match(src, /^http:\/\/(127\.0\.0\.1|localhost):\*$/);
});

test('WebSocket: rejects upgrade without a token', async () => {
  const c = await wsConnect({ port, headers: { Origin: `http://127.0.0.1:${port}` } });
  assert.equal(c.status, 401);
});

test('WebSocket: rejects a foreign Origin with a valid token', async () => {
  const c = await wsConnect({ port, path: `/ws?t=${token}`, headers: { Origin: 'https://evil.example' } });
  assert.equal(c.status, 403);
});

test('WebSocket: rejects a foreign Host with a valid token', async () => {
  const c = await wsConnect({ port, path: `/ws?t=${token}`, headers: { Host: `attacker.test:${port}` } });
  assert.equal(c.status, 403);
});

test('WebSocket: accepts a valid cookie and answers messages', async () => {
  const c = await wsConnect({
    port, headers: { Origin: `http://127.0.0.1:${port}`, Cookie: `qmux_${port}=${token}` },
  });
  assert.equal(c.status, 101);
  assert.equal((await c.next()).t, 'hello');
  assert.equal((await c.next()).t, 'clients');
  c.send({ t: 'ping', id: 7 });
  assert.deepEqual(await c.next(), { t: 'pong', id: 7 });
  c.socket.destroy();
});

test('WebSocket: drops a client that sends unmasked frames', async () => {
  const c = await wsConnect({ port, path: `/ws?t=${token}` });
  assert.equal(c.status, 101);
  await c.next(); await c.next();
  const closed = new Promise((res) => c.socket.on('close', res));
  c.send({ t: 'ping', id: 1 }, { masked: false });
  await closed;
});

// ---------------------------------------------------------------- tailscale transport
// The hub also listens on the PC's Tailscale address. The tests fake the interface list and
// listen on 127.0.0.1 + 127.0.0.2 instead, so they run on any machine; the guard still allows
// exactly the fake Tailscale address.

const TS = '100.101.102.103';
const TS_IFACES = { Tailscale: [{ family: 'IPv4', address: TS, internal: false }] };

test('tailscale: refuses a wildcard, a LAN address or an unknown transport before listening', async () => {
  const base = { port: port + 3, open: false, runDir };
  await assert.rejects(async () => startHub({ ...base, config: { transport: 'tailscale', tailscaleAddress: '0.0.0.0' } }), /not a Tailscale address/);
  await assert.rejects(async () => startHub({ ...base, config: { transport: 'tailscale', tailscaleAddress: '192.168.1.20' } }), /not a Tailscale address/);
  await assert.rejects(async () => startHub({ ...base, config: { transport: 'lan' } }), /unknown transport/);
  await assert.rejects(async () => startHub({ ...base, config: { transport: 'tailscale' }, ifaces: {} }), /no Tailscale address/);
  await assert.rejects(async () => startHub({ ...base, config: {}, listenOn: ['0.0.0.0'] }), /refusing to listen/);
});

test('tailscale: Guard takes Tailscale addresses only', () => {
  for (const h of ['0.0.0.0', '192.168.1.20', 'evil.example', '100.128.0.1', '']) {
    assert.throws(() => new Guard({ port: 1, token: 'x', extraHosts: [h] }), /not a Tailscale address/, h);
  }
});

test('tailscale: loopback mode refuses the Tailscale Host', async () => {
  const r = await get('/health', { Host: `${TS}:${port}`, 'x-qmux-token': token });
  assert.equal(r.status, 403);
});

test('tailscale: one server per address, exact Host and Origin, CSP and hub.json', async (t) => {
  const tport = port + 5;
  const tdir = fs.mkdtempSync(path.join(os.tmpdir(), 'qmux-ts-'));
  const ts = await startHub({
    port: tport, open: false, runDir: tdir, ifaces: TS_IFACES, listenOn: ['127.0.0.1', '127.0.0.2'],
    config: { prefix: 'C-b', transport: 'tailscale' },
  });
  t.after(() => { ts.close(); fs.rmSync(tdir, { recursive: true, force: true }); });
  const tk = ts.info.token;
  assert.deepEqual(ts.servers.map((s) => s.address().address), ['127.0.0.1', '127.0.0.2']);
  assert.equal(ts.info.transport, 'tailscale');
  assert.deepEqual(ts.info.addresses, ['127.0.0.1', TS]);
  assert.equal(ts.info.tailscaleUrl, `http://${TS}:${tport}/?t=${tk}`);
  const saved = JSON.parse(fs.readFileSync(path.join(tdir, 'hub.json'), 'utf8'));
  assert.equal(saved.tailscaleUrl, ts.info.tailscaleUrl);

  const req = (host, headers) => new Promise((resolve, reject) => {
    const r = http.request({ host, port: tport, path: '/health', headers: { 'x-qmux-token': tk, ...headers } }, (res) => {
      res.resume(); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers }));
    });
    r.on('error', reject); r.end();
  });

  for (const addr of ['127.0.0.1', '127.0.0.2']) {
    const ok = await req(addr, { Host: `${TS}:${tport}`, Origin: `http://${TS}:${tport}` });
    assert.equal(ok.status, 200, addr);
    assert.match(ok.headers['content-security-policy'], new RegExp(`connect-src 'self' ws://127\.0\.0\.1:${tport} ws://localhost:${tport} ws://${TS.replaceAll('.', '\.')}:${tport};`));
    assert.equal((await req(addr, { Host: `127.0.0.1:${tport}` })).status, 200);
  }
  for (const host of [`100.101.102.104:${tport}`, `100.64.0.1:${tport}`, TS, `${TS}:${tport + 1}`, `${TS}.evil.example:${tport}`, `0.0.0.0:${tport}`]) {
    assert.equal((await req('127.0.0.2', { Host: host })).status, 403, host);
  }
  for (const origin of [`https://${TS}:${tport}`, `http://${TS}:${tport + 1}`, `http://${TS}`, `http://100.101.102.104:${tport}`, 'null']) {
    assert.equal((await req('127.0.0.2', { Host: `${TS}:${tport}`, Origin: origin })).status, 403, origin);
  }
  assert.equal((await req('127.0.0.2', { Host: `${TS}:${tport}`, 'x-qmux-token': 'wrong' })).status, 401);

  const ok = await wsConnect({ port: tport, host: '127.0.0.2', path: `/ws?t=${tk}`, headers: { Host: `${TS}:${tport}`, Origin: `http://${TS}:${tport}` } });
  assert.equal(ok.status, 101);
  const hello = await ok.next();
  assert.equal(hello.t, 'hello');
  assert.equal(hello.transport, 'tailscale');
  ok.socket.destroy();
  const bad = await wsConnect({ port: tport, host: '127.0.0.2', path: `/ws?t=${tk}`, headers: { Host: `${TS}:${tport}`, Origin: 'http://100.101.102.104:' + tport } });
  assert.equal(bad.status, 403);
  bad.socket.destroy();
});
