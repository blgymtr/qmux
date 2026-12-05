// Stage 7 Burp channel: the MCP client over a fake fetch, SSE vs JSON parsing, history parsing,
// the quiet-feed filter (scope, static, duplicates) and that no secret ever reaches a feed entry.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BurpClient, parseRpcPayload, toolResultText, parseHistory, signature, quietFeed, toFeedEntry,
} from '../src/burp.js';
import { builtinScope } from '../src/scope.js';

const SECRET = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcDEF-signature-value-012345';

test('parseRpcPayload: reads JSON and event-stream bodies', () => {
  assert.deepEqual(parseRpcPayload('application/json', '{"jsonrpc":"2.0","result":{"ok":1}}').result, { ok: 1 });
  const sse = 'event: message\ndata: {"jsonrpc":"2.0","result":{"content":[{"type":"text","text":"hi"}]}}\n\n';
  assert.equal(toolResultText(parseRpcPayload('text/event-stream', sse) && { result: parseRpcPayload('text/event-stream', sse).result }), 'hi');
  assert.equal(parseRpcPayload('application/json', 'not json'), null);
});

// A fake Burp MCP: records the calls, hands back a session id and canned results.
function fakeBurp(historyRecords) {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    const msg = JSON.parse(opts.body);
    calls.push({ method: msg.method, params: msg.params, sid: opts.headers['Mcp-Session-Id'] || null });
    const headers = new Map([['content-type', 'application/json'], ['mcp-session-id', 'sess-42']]);
    const body = (() => {
      if (msg.method === 'initialize') return { jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: {} } };
      if (msg.method === 'notifications/initialized') return {};
      if (msg.method === 'tools/call' && msg.params.name === 'get_proxy_http_history') {
        return { jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify(historyRecords) }] } };
      }
      if (msg.method === 'tools/call' && msg.params.name === 'create_repeater_tab') {
        return { jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'created' }] } };
      }
      return { jsonrpc: '2.0', id: msg.id, error: { message: 'unknown' } };
    })();
    return { status: 200, headers: { get: (k) => headers.get(k.toLowerCase()) }, text: async () => JSON.stringify(body), url };
  };
  return { fetchImpl, calls };
}

test('BurpClient: initialize carries the session id into tools/call; proxy history parses', async () => {
  const { fetchImpl, calls } = fakeBurp([{ method: 'get', url: 'https://api.acme.example/users/7', status: 200, response: { headers: {}, body: '{}' } }]);
  const client = new BurpClient({ fetchImpl });
  const hist = await client.proxyHistory({ count: 10 });
  assert.equal(hist.ok, true);
  assert.equal(hist.records[0].host, 'api.acme.example');
  assert.equal(hist.records[0].path, '/users/7');
  const init = calls.find((c) => c.method === 'initialize');
  assert.ok(init && init.sid === null, 'initialize has no session id yet');
  const call = calls.find((c) => c.method === 'tools/call');
  assert.equal(call.sid, 'sess-42', 'the tool call reuses the session id from initialize');
});

test('BurpClient: a down server reports an error, not a throw', async () => {
  const client = new BurpClient({ fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
  const r = await client.proxyHistory();
  assert.equal(r.ok, false);
  assert.match(r.error, /ECONNREFUSED|burp-down/);
});

test('BurpClient: sendToRepeater builds a raw request and calls create_repeater_tab', async () => {
  const { fetchImpl, calls } = fakeBurp([]);
  const client = new BurpClient({ fetchImpl });
  const r = await client.sendToRepeater({ method: 'POST', url: 'https://api.acme.example/v1/x?a=1', headerLines: ['Accept: application/json'], body: '{"k":1}' });
  assert.equal(r.ok, true);
  const call = calls.find((c) => c.params && c.params.name === 'create_repeater_tab');
  assert.match(call.params.arguments.content, /^POST \/v1\/x\?a=1 HTTP\/1\.1\r\nHost: api\.acme\.example\r\nAccept: application\/json\r\n\r\n\{"k":1\}$/);
  assert.equal(call.params.arguments.usesHttps, true);
  assert.equal(call.params.arguments.targetPort, 443);
});

test('parseHistory: JSON array and object-with-history; unknown text yields nothing', () => {
  assert.equal(parseHistory('[{"url":"https://a.com/1","method":"get","status":200}]').length, 1);
  assert.equal(parseHistory('{"history":[{"url":"https://a.com/1"}]}').length, 1);
  assert.deepEqual(parseHistory('===RAW BLOCK==='), []);
  assert.deepEqual(parseHistory(''), []);
});

test('signature: ids and hashes blanked, status class kept', () => {
  const base = { method: 'GET', host: 'a.com' };
  assert.equal(signature({ ...base, path: '/users/7/orders/42', status: 200 }), 'GET a.com/users/:id/orders/:id 2xx');
  assert.equal(signature({ ...base, path: '/u/deadbeefcafe1234', status: 404 }), 'GET a.com/u/:hex 4xx');
  assert.notEqual(
    signature({ ...base, path: '/x', status: 200 }),
    signature({ ...base, path: '/x', status: 403 }),
    'a 403 on a previously-200 endpoint is a new signature',
  );
});

test('quietFeed: in-scope only, no static, duplicates collapse, cap honoured', () => {
  const scope = builtinScope.parseScope('*.acme.example\n');
  const checkHost = (h) => builtinScope.checkHost(scope, h);
  const records = [
    { method: 'GET', host: 'api.acme.example', path: '/users/1', status: 200, respHeaders: {}, reqHeaders: {} },
    { method: 'GET', host: 'api.acme.example', path: '/users/2', status: 200, respHeaders: {}, reqHeaders: {} }, // dup signature
    { method: 'GET', host: 'api.acme.example', path: '/app.css', status: 200, respHeaders: {}, reqHeaders: {} }, // static
    { method: 'GET', host: 'evil.example', path: '/x', status: 200, respHeaders: {}, reqHeaders: {} },           // out of scope
    { method: 'POST', host: 'api.acme.example', path: '/login', status: 302, respHeaders: {}, reqHeaders: {} },  // auth
    { method: 'GET', host: 'api.acme.example', path: '/users/9', status: 500, respHeaders: {}, reqHeaders: {} },  // 5xx, new sig class
  ];
  const seen = new Set();
  const { entries, dropped } = quietFeed(records, { checkHost, seen });
  const sigs = entries.map((e) => e.sig);
  assert.deepEqual(sigs, ['GET api.acme.example/users/:id 2xx', 'POST api.acme.example/login 3xx', 'GET api.acme.example/users/:id 5xx']);
  assert.deepEqual(dropped, { outOfScope: 1, static: 1, duplicate: 1 });
  assert.ok(entries.find((e) => e.flags.includes('auth')));
  assert.ok(entries.find((e) => e.flags.includes('5xx')));
  // a second poll with the same records adds nothing (all signatures seen)
  assert.equal(quietFeed(records, { checkHost, seen }).entries.length, 0);
});

test('toFeedEntry: secrets masked, no forbidden keys', () => {
  const rec = {
    method: 'GET', host: 'api.acme.example', path: '/me', status: 200, length: 10,
    reqHeaders: { Authorization: `Bearer ${SECRET}`, Accept: 'application/json' },
    respHeaders: { 'Set-Cookie': `sid=${SECRET}; HttpOnly` },
    respBody: `{"token":"${SECRET}","name":"ok"}`,
  };
  const e = toFeedEntry(rec, signature(rec));
  const text = JSON.stringify(e);
  assert.ok(!text.includes(SECRET), 'no secret survives into a feed entry');
  assert.ok(e.reqHeaderLines.some((l) => l.startsWith('Authorization: Bearer ****')));
  assert.ok(e.respHeaderLines.some((l) => l.startsWith('Set-Cookie: sid=****')));
  assert.match(e.bodyPreview, /"token":"\*\*\*\*"/);
  assert.ok(e.bodyPreview.includes('"name":"ok"'));
  for (const k of Object.keys(e)) assert.ok(!/^(headers|cookie|cookies|body|authorization)$/i.test(k), `key ${k}`);
});
