// Status lights: TCP probe, local AI url rules and API detection, and the change-only monitor.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { probeTcp, checkLocalAiUrl, probeLocalAi, StatusMonitor } from '../src/status.js';

function listen() {
  return new Promise((resolve) => {
    const srv = net.createServer((s) => s.destroy());
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

test('probeTcp: true on a listening port, false on a closed one', async () => {
  const srv = await listen();
  const { port } = srv.address();
  try {
    assert.equal(await probeTcp('127.0.0.1', port), true);
  } finally {
    await new Promise((r) => srv.close(r));
  }
  assert.equal(await probeTcp('127.0.0.1', port, 800), false);
});

test('checkLocalAiUrl: loopback http only, never on the Burp ports', () => {
  assert.equal(checkLocalAiUrl('http://127.0.0.1:11434'), 'http://127.0.0.1:11434');
  assert.equal(checkLocalAiUrl('http://127.0.0.1:11434/'), 'http://127.0.0.1:11434');
  assert.equal(checkLocalAiUrl('http://localhost:1234'), 'http://localhost:1234');
  assert.equal(checkLocalAiUrl('http://[::1]:8000'), 'http://[::1]:8000');
  assert.equal(checkLocalAiUrl('http://127.0.0.1'), 'http://127.0.0.1:80');
  for (const bad of ['https://127.0.0.1:11434', 'http://192.168.1.5:11434', 'http://example.com:11434', 'http://127.0.0.1:8080',
    'http://localhost:9876', 'ftp://127.0.0.1:21', 'http://user:pw@127.0.0.1:11434', 'not a url', '', 'http://127.0.0.2:11434']) {
    assert.throws(() => checkLocalAiUrl(bad), Error, bad);
  }
  assert.throws(() => checkLocalAiUrl('http://127.0.0.1:1234', [1234]));
});

function fakeFetch(map) {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push(url);
    assert.ok(opts && opts.signal, 'fetch gets an abort signal');
    const status = map[url];
    if (status === 'throw') throw new Error('boom');
    return { status: status || 404 };
  };
  fn.calls = calls;
  return fn;
}

test('probeLocalAi: ollama, openai, down, throwing fetch', async () => {
  const base = 'http://127.0.0.1:11434';
  const ollama = fakeFetch({ [`${base}/api/tags`]: 200 });
  assert.deepEqual(await probeLocalAi(base, { fetch: ollama }), { up: true, api: 'ollama' });
  assert.deepEqual(ollama.calls, [`${base}/api/tags`]);
  const openai = fakeFetch({ [`${base}/v1/models`]: 200 });
  assert.deepEqual(await probeLocalAi(base, { fetch: openai }), { up: true, api: 'openai' });
  assert.deepEqual(openai.calls, [`${base}/api/tags`, `${base}/v1/models`]);
  assert.deepEqual(await probeLocalAi(base, { fetch: fakeFetch({}) }), { up: false, api: null });
  assert.deepEqual(await probeLocalAi(base, { fetch: fakeFetch({ [`${base}/api/tags`]: 'throw', [`${base}/v1/models`]: 'throw' }) }), { up: false, api: null });
  assert.deepEqual(await probeLocalAi(base, { fetch: () => { throw new Error('sync'); } }), { up: false, api: null });
  assert.deepEqual(await probeLocalAi(base, { fetch: null }), { up: false, api: null });
});

test('probeLocalAi: a hanging server times out', async () => {
  const hang = (url, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
  assert.deepEqual(await probeLocalAi('http://127.0.0.1:1', { fetch: hang, timeoutMs: 20 }), { up: false, api: null });
});

test('StatusMonitor: emits change once per change, never for a repeat', async () => {
  const up = new Set();
  const seen = [];
  let ai = { up: false, api: null };
  const m = new StatusMonitor({
    burpPort: 1111, burpMcpPort: 2222, cyberBasePort: 3333, localAi: 'http://127.0.0.1:11434',
    probeTcp: async (host, port) => { seen.push(host); return up.has(port); },
    probeLocalAi: async (base) => { assert.equal(base, 'http://127.0.0.1:11434'); return ai; },
  });
  assert.deepEqual(m.status(), {
    burp: { port: 1111, up: null }, burpMcp: { port: 2222, up: null }, cyberBase: { port: 3333, up: null },
    localAi: { url: 'http://127.0.0.1:11434', up: null, api: null },
  });
  const changes = [];
  m.on('change', (s) => changes.push(s));
  await m.probe();
  assert.equal(changes.length, 1); // null -> false is a change
  await m.probe();
  assert.equal(changes.length, 1);
  up.add(1111);
  ai = { up: true, api: 'ollama' };
  await m.probe();
  assert.equal(changes.length, 2);
  assert.deepEqual(changes[1], {
    burp: { port: 1111, up: true }, burpMcp: { port: 2222, up: false }, cyberBase: { port: 3333, up: false },
    localAi: { url: 'http://127.0.0.1:11434', up: true, api: 'ollama' },
  });
  await m.probe();
  assert.equal(changes.length, 2);
  assert.ok(seen.every((h) => h === '127.0.0.1'));
});

test('StatusMonitor: localAi disabled, bad url refused, failing probes count as down', async () => {
  const m = new StatusMonitor({ localAi: '', probeTcp: async () => { throw new Error('x'); }, probeLocalAi: async () => assert.fail('not called') });
  assert.equal(m.status().localAi, null);
  const s = await m.probe();
  assert.equal(s.burp.up, false);
  assert.equal(s.localAi, null);
  assert.throws(() => new StatusMonitor({ localAi: 'http://127.0.0.1:8080' }));
  assert.throws(() => new StatusMonitor({ localAi: 'http://10.0.0.1:11434' }));
});

test('StatusMonitor: start probes at once, stop clears the timer', async () => {
  let n = 0;
  const m = new StatusMonitor({ localAi: '', intervalMs: 10, probeTcp: async () => { n++; return false; } });
  const first = new Promise((r) => m.once('change', r));
  m.start();
  m.start(); // second start is a no-op
  await first;
  await new Promise((r) => setTimeout(r, 40));
  m.stop();
  const after = n;
  assert.ok(after >= 6, String(after));
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(n, after);
});
