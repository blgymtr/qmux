// Stage 8 signals board: cyber-base loader with fallback, ANSI stripping, line buffering across
// chunks, bugbounty-only feeding, masking (secret-leak lines never keep the raw key), priority,
// BOLA verdicts, and the interlock's content check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SignalBoard, loadSignalLib, stripAnsi, maskLine, builtinSignals, rankOf } from '../src/signals.js';
import { interlockCheck, unmasked } from '../src/interlock.js';

const AWS = 'AKIAABCDEFGHIJKLMNOP';
const STRIPE = 'sk_live_51HxQwErTyUiOpAsDfGhJkL';
const GH = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJvbWVyIn0.c2lnbmF0dXJlLXZhbHVl';
const bb = (id = 1, host = 'pc') => ({ id, host, workspaceType: 'bugbounty' });

function board(opts = {}) {
  const b = new SignalBoard({ flushMs: 5, ...opts });
  const batches = [];
  b.on('signals', (e) => batches.push(e));
  return { b, batches };
}

test('loader: cyber-base signalListener.js via createRequire, built-in copy otherwise', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qmux-sig-'));
  try {
    assert.equal(loadSignalLib(root).source, 'built-in');
    assert.equal(loadSignalLib('').source, 'built-in');
    fs.mkdirSync(path.join(root, 'app', 'lib'), { recursive: true });
    fs.writeFileSync(path.join(root, 'app', 'lib', 'signalListener.js'), [
      "'use strict';",
      "const SIGNAL_PATTERNS = [{ id: 'canary', re: /canary-hit/i, label: 'canary' }];",
      'class SignalListener { constructor(emit, max) { this.signals = []; this.seen = new Set(); }',
      "  inspect(line, source) { if (!/canary-hit/i.test(line) || this.seen.has(line)) return; this.seen.add(line); this.signals.push({ pattern: 'canary', label: 'canary', source, line: line.trim() }); } }",
      'module.exports = { SignalListener, SIGNAL_PATTERNS };',
    ].join('\n'));
    const got = loadSignalLib(root);
    assert.equal(got.source, 'cyber-base');
    const { b } = board({ lib: got.lib });
    b.feed(bb(), Buffer.from('nothing here\r\ncanary-hit on /x\r\n'));
    assert.deepEqual(b.list().map((e) => e.pattern), ['canary']);
    // a file without the expected exports, or one that throws, falls back instead of failing
    assert.equal(loadSignalLib(root, () => 42).source, 'built-in');
    assert.equal(loadSignalLib(root, () => { throw new Error('syntax'); }).source, 'built-in');
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test('loader: the real cyber-base library, when it is on this machine', { skip: !fs.existsSync('E:/bugbounty/app/lib/signalListener.js') }, () => {
  const got = loadSignalLib('E:/bugbounty');
  assert.equal(got.source, 'cyber-base');
  assert.ok(got.lib.SIGNAL_PATTERNS.some((p) => p.id === 'secret-leak'));
});

test('stripAnsi: colours, OSC titles and charset gone; row moves become line breaks', () => {
  assert.equal(stripAnsi('\x1b[31mred\x1b[0m \x1b]0;title\x07ok\x1b(B'), 'red ok');
  assert.equal(stripAnsi('a\x1b[5;1Hb\x1b[3Cc'), 'a\nb c');
  assert.equal(stripAnsi('x\x07\x00y\tz'), 'xy\tz');
});

test('feed: lines split across chunks, ANSI stripped, de-duplicated; general panes ignored', async () => {
  const { b, batches } = board();
  b.feed({ id: 9, host: 'pc', workspaceType: 'general' }, Buffer.from('HTTP 500 internal error\r\n'));
  b.feed(bb(1), Buffer.from('GET /api/v1/us'));
  b.feed(bb(1), Buffer.from('ers -> \x1b[33m500\x1b[0m\r\nGET /api/v1/users -> 500\r\n'));
  b.feed(bb(2, 'mac'), Buffer.from('found https://acme-assets.s3.amazonaws.com/x\n'));
  await new Promise((r) => setTimeout(r, 30));
  const all = b.list();
  assert.equal(all.length, 2, JSON.stringify(all));
  assert.deepEqual(all.map((e) => [e.pattern, e.pane, e.host]), [['cloud-bucket', 2, 'mac'], ['server-error', 1, 'pc']]);
  assert.equal(all[1].line, 'GET /api/v1/users -> 500');
  assert.equal(batches.flat().length, 2, 'both entries were emitted in batches');
});

test('feed: a multibyte character split between chunks survives', () => {
  const { b } = board();
  const buf = Buffer.from('Ünauthorized? no: 401 unauthorized \u00fc\r\n', 'utf8');
  b.feed(bb(), buf.subarray(0, 1));
  b.feed(bb(), buf.subarray(1));
  assert.match(b.list()[0].line, /401 unauthorized \u00fc$/);
});

test('masking: secret-leak lines never keep the raw key; other secrets masked too', () => {
  const { b } = board();
  b.feed(bb(), Buffer.from([
    `aws_access_key_id = ${AWS}`,
    `stripe: ${STRIPE} in bundle.js`,
    `token ${GH}`,
    `GET /admin?token=abc123secret&x=1 Authorization: Bearer ${JWT}`,
    `curl -H "Cookie: sid=s3cr3t" https://api.acme.example/api/v2/me`,
    '-----BEGIN RSA PRIVATE KEY-----',
    '',
  ].join('\r\n')));
  const text = JSON.stringify(b.list());
  for (const s of [AWS, STRIPE, GH, JWT, 'abc123secret', 's3cr3t', 'BEGIN RSA PRIVATE KEY']) assert.ok(!text.includes(s), `leaked ${s}`);
  const secret = b.list().filter((e) => e.pattern === 'secret-leak');
  assert.equal(secret.length, 4);
  for (const e of b.list()) assert.equal(unmasked(e.line), false, e.line);
  assert.equal(maskLine(`k=${AWS}`), 'k=****');
});

test('priority: secret-leak, then BOLA, then the cyber-base order; newest first within a rank', () => {
  const { b } = board();
  b.feed(bb(), Buffer.from('GET /dashboard\r\nHTTP 503\r\n'));
  b.addBola({ verdict: 'PROPERLY_DENIED', severity: 'none', url: 'https://a.example/x', statuses: {} });
  b.addBola({ verdict: 'LIKELY_BOLA', severity: 'high', method: 'GET', url: `https://api.acme.example/users/7?access_token=${JWT}`, statuses: { a: 200, b: 200, unauth: 401 } });
  b.feed(bb(), Buffer.from(`key ${AWS}\r\nHTTP 502\r\n`));
  const order = b.list().map((e) => e.pattern);
  assert.deepEqual(order, ['secret-leak', 'bola', 'server-error', 'server-error', 'admin-surface']);
  const s5 = b.list().filter((e) => e.pattern === 'server-error');
  assert.ok(s5[0].n > s5[1].n, 'newest first');
  const bola = b.list().find((e) => e.pattern === 'bola');
  assert.equal(bola.label, 'LIKELY_BOLA (high)');
  assert.equal(bola.source, 'bola');
  assert.ok(!bola.line.includes(JWT));
  assert.match(bola.line, /A 200 \/ B 200 \/ unauth 401$/);
  assert.equal(rankOf('nope'), 10);
});

test('cap and reset: least severe dropped when full; reset empties and forgets duplicates', () => {
  const { b } = board({ max: 3 });
  b.feed(bb(), Buffer.from('GET /admin/a\r\nGET /admin/b\r\n'));
  b.feed(bb(), Buffer.from(`k ${AWS}\r\nGET /admin/c\r\n`));
  const left = b.list();
  assert.equal(left.length, 3);
  assert.equal(left[0].pattern, 'secret-leak');
  assert.ok(!left.some((e) => e.line === 'GET /admin/a'), 'the oldest of the least severe went first');
  const lastN = Math.max(...left.map((e) => e.n));
  b.reset('acme.example');
  assert.equal(b.list().length, 0);
  b.feed(bb(), Buffer.from('GET /admin/b\r\n'));
  assert.equal(b.list().length, 1, 'duplicates forgotten after a reset');
  assert.equal(b.list()[0].target, 'acme.example');
  assert.ok(b.list()[0].n > lastN, 'numbers keep growing across resets');
  b.stop();
});

test('built-in listener matches cyber-base behaviour on first-match-wins', () => {
  const l = new builtinSignals.SignalListener();
  l.inspect(`${AWS} at /admin`, 's');
  l.inspect(`${AWS} at /admin`, 's');
  assert.deepEqual(l.signals.map((s) => s.pattern), ['secret-leak']);
});

test('interlock: signals with extra fields or unmasked text are refused', () => {
  const ok = { n: 1, pattern: 'server-error', label: 'server error (5xx)', rank: 7, line: 'HTTP 500', source: 'pane', pane: 1, host: 'pc', target: null, ts: 'x' };
  assert.deepEqual(interlockCheck({ t: 'signals', entries: [ok] }), { ok: true });
  assert.deepEqual(interlockCheck({ t: 'hello', signals: [ok] }), { ok: true });
  for (const bad of [
    { t: 'signals', entries: [{ ...ok, line: `key ${AWS}` }] },
    { t: 'signals', entries: [{ ...ok, line: `Authorization: Bearer ${JWT}` }] },
    { t: 'signals', entries: [{ ...ok, line: STRIPE }] },
    { t: 'signals', entries: [{ ...ok, line: '-----BEGIN PRIVATE KEY-----' }] },
    { t: 'signals', entries: [{ ...ok, raw: 'x' }] },
    { t: 'signals', entries: 'nope' },
    { t: 'hello', signals: [{ ...ok, line: GH }] },
    { t: 'captured', ok: true, file: 'C:\\Users\\x\\evidence.txt' },
    { t: 'shortlist', ok: true, file: '/home/x/shortlist.json' },
  ]) assert.equal(interlockCheck(bad).ok, false, JSON.stringify(bad));
  assert.equal(interlockCheck({ t: 'captured', ok: true, file: 'targets/acme/findings/evidence/pane-1.txt' }).ok, true);
});
