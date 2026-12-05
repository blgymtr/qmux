// Scope rules: the built-in port must behave exactly like cyber-base's app/lib/scope.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { builtinScope, loadScopeLib } from '../src/scope.js';

const { parseScope, checkHost, filterHosts, readScopeFile, normHost } = builtinScope;
const CYBER_BASE = 'E:/bugbounty';
const hasCyberBase = fs.existsSync(path.join(CYBER_BASE, 'app', 'lib', 'scope.js'));

const FIXTURE = [
  '\uFEFF# program scope',
  'app.example.com            main app',
  '*.example.com',
  'https://docs.example.org/api/v2   only the API docs',
  'https://docs.example.org/guide',
  'http://shop.example.net:8443/',
  'API.Example.io.',
  '!status.example.com        third party',
  '!*.dev.example.com',
  '10.1.2.3',
  '!10.1.2.4',
  '*.wild.example.org/path',
  'not a host at all',
  '*',
  '- foo',
  'localhost',
  '300.1.1.1',
  '',
  '   # indented comment',
  'xn--bcher-kva.example',
].join('\r\n');

const HOSTS = [
  'app.example.com', 'example.com', 'a.b.example.com', 'APP.EXAMPLE.COM', 'https://app.example.com:443/x?y#z',
  'status.example.com', 'x.status.example.com', 'dev.example.com', 'a.dev.example.com', 'docs.example.org',
  'example.org', 'shop.example.net', 'shop.example.net.', 'api.example.io', 'x.api.example.io',
  '10.1.2.3', '10.1.2.4', '10.1.2.5', '*.example.com', 'wild.example.org', 'x.wild.example.org',
  '', '   ', 'not a host', 'localhost', '300.1.1.1', 'xn--bcher-kva.example', 'evil-example.com',
  'example.com.evil.com', 'ftp://app.example.com/', 'app.example.com:8080', null, undefined, 42,
  'a'.repeat(300), '[::1]', '-bad.example.com',
];

test('parseScope: exact, wildcard, path-only, out, IPv4, ignored lines', () => {
  const s = parseScope(FIXTURE);
  assert.deepEqual([...s.hosts].sort(), ['10.1.2.3', 'api.example.io', 'app.example.com', 'shop.example.net', 'xn--bcher-kva.example']);
  assert.deepEqual([...s.wildcards], ['example.com']);
  assert.deepEqual([...s.outHosts].sort(), ['10.1.2.4', 'status.example.com']);
  assert.deepEqual([...s.outWildcards], ['dev.example.com']);
  assert.deepEqual([...s.pathOnly.entries()], [['docs.example.org', ['/api/v2', '/guide']], ['*.wild.example.org', ['/path']]]);
  assert.equal(s.ignored, 5); // not, *, -, localhost, 300.1.1.1
  const empty = parseScope('');
  assert.equal(empty.hosts.size + empty.wildcards.size + empty.pathOnly.size + empty.ignored, 0);
  assert.equal(parseScope(null).hosts.size, 0);
});

test('parseScope: BOM is stripped from the first line', () => {
  assert.ok(parseScope('\uFEFFa.example.com\nb.example.com').hosts.has('a.example.com'));
});

test('checkHost: exact and wildcard (apex included)', () => {
  const s = parseScope(FIXTURE);
  assert.deepEqual(checkHost(s, 'app.example.com'), { ok: true, via: 'app.example.com' });
  assert.deepEqual(checkHost(s, 'example.com'), { ok: true, via: '*.example.com' });
  assert.deepEqual(checkHost(s, 'deep.a.example.com'), { ok: true, via: '*.example.com' });
  assert.deepEqual(checkHost(s, 'api.example.io'), { ok: true, via: 'api.example.io' });
  assert.equal(checkHost(s, 'x.api.example.io').ok, false);
  assert.equal(checkHost(s, 'evil-example.com').ok, false);
  assert.equal(checkHost(s, 'example.com.evil.com').ok, false);
});

test('checkHost: path-only entries refuse host-wide scanning', () => {
  const s = parseScope(FIXTURE);
  const r = checkHost(s, 'docs.example.org');
  assert.equal(r.ok, false);
  assert.match(r.why, /only \/api\/v2, \/guide on docs\.example\.org is in scope/);
  assert.match(checkHost(s, 'example.org').why, /not listed in scope\.txt/);
});

test('checkHost: !out beats a wildcard, !*.subtree covers apex and children', () => {
  const s = parseScope(FIXTURE);
  assert.deepEqual(checkHost(s, 'status.example.com'), { ok: false, why: 'status.example.com is marked OUT of scope (!status.example.com)' });
  assert.equal(checkHost(s, 'x.status.example.com').ok, true); // only the exact host is out
  assert.deepEqual(checkHost(s, 'dev.example.com'), { ok: false, why: 'dev.example.com is OUT of scope (!*.dev.example.com)' });
  assert.equal(checkHost(s, 'a.b.dev.example.com').ok, false);
});

test('checkHost: IPv4, ports and schemes stripped, non-host input', () => {
  const s = parseScope(FIXTURE);
  assert.deepEqual(checkHost(s, '10.1.2.3'), { ok: true, via: '10.1.2.3' });
  assert.equal(checkHost(s, '10.1.2.4').ok, false);
  assert.equal(checkHost(s, '10.1.2.5').ok, false);
  assert.deepEqual(checkHost(s, 'HTTPS://App.Example.com:8443/a?b#c'), { ok: true, via: 'app.example.com' });
  assert.deepEqual(checkHost(s, 'shop.example.net.'), { ok: true, via: 'shop.example.net' });
  for (const h of ['', 'not a host', '*.example.com', 'localhost', '300.1.1.1', null, undefined, '[::1]']) {
    const r = checkHost(s, h);
    assert.equal(r.ok, false, String(h));
    assert.match(r.why, /is not a host name/, String(h));
  }
  assert.ok(checkHost(s, 'x'.repeat(500)).why.length < 120);
});

test('normHost and filterHosts', () => {
  assert.equal(normHost(' HTTP://A.Example.com:80/path '), 'a.example.com');
  assert.equal(normHost(null), '');
  const s = parseScope(FIXTURE);
  const r = filterHosts(s, ['app.example.com', 'APP.example.com', 'status.example.com', 'garbage line', '*.example.com', 'x.example.com', 'other.org']);
  assert.deepEqual(r, { kept: ['app.example.com', 'x.example.com'], dropped: ['status.example.com', 'other.org'] });
  assert.deepEqual(filterHosts(s, null), { kept: [], dropped: [] });
});

test('readScopeFile: missing file -> null, real file parsed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qmux-scope-'));
  try {
    assert.equal(readScopeFile(path.join(dir, 'nope.txt')), null);
    fs.writeFileSync(path.join(dir, 'scope.txt'), FIXTURE);
    assert.ok(readScopeFile(path.join(dir, 'scope.txt')).wildcards.has('example.com'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('loadScopeLib: empty or missing dir -> built-in', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qmux-cb-'));
  try {
    assert.deepEqual(loadScopeLib(dir), { lib: builtinScope, source: 'built-in', file: null });
    assert.equal(loadScopeLib(path.join(dir, 'missing')).source, 'built-in');
    assert.equal(loadScopeLib('').source, 'built-in');
    fs.mkdirSync(path.join(dir, 'app', 'lib'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'app', 'lib', 'scope.js'), 'throw new Error("broken");');
    assert.equal(loadScopeLib(dir).source, 'built-in');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('parity with cyber-base scope.js', { skip: hasCyberBase ? false : 'E:/bugbounty/app/lib/scope.js not found' }, () => {
  const loaded = loadScopeLib(CYBER_BASE);
  assert.equal(loaded.source, 'cyber-base');
  assert.ok(loaded.file.endsWith('scope.js'));
  const real = loaded.lib;
  const mine = parseScope(FIXTURE);
  const theirs = real.parseScope(FIXTURE);
  assert.deepEqual([...mine.hosts], [...theirs.hosts]);
  assert.deepEqual([...mine.wildcards], [...theirs.wildcards]);
  assert.deepEqual([...mine.outHosts], [...theirs.outHosts]);
  assert.deepEqual([...mine.outWildcards], [...theirs.outWildcards]);
  assert.deepEqual([...mine.pathOnly.entries()], [...theirs.pathOnly.entries()]);
  assert.equal(mine.ignored, theirs.ignored);
  for (const h of HOSTS) {
    assert.deepEqual(checkHost(mine, h), real.checkHost(theirs, h), String(h));
    assert.equal(normHost(h), real.normHost(h), String(h));
  }
  assert.deepEqual(filterHosts(mine, HOSTS), real.filterHosts(theirs, HOSTS));
});
