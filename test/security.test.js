// Security tests: every request without a valid token, from a foreign Host or
// from a foreign Origin must be rejected; the hub must listen on 127.0.0.1 only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startHub, resolveToken } from '../src/server.js';
import { wsConnect } from './wsclient.js';

let hub, port, token, runDir;

before(async () => {
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qmux-test-'));
  port = 20000 + Math.floor(Math.random() * 20000);
  hub = await startHub({ port, open: false, runDir, config: { prefix: 'C-b' } });
  token = hub.info.token;
});

after(() => {
  hub.server.closeAllConnections();
  hub.server.close();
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
  assert.equal(hub.server.address().address, '127.0.0.1');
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
