// Targets: folder listing, rules.md limits (same as cyber-base interlock.js), scope counts,
// host checks and the cyber-base / mac folder settings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  DEFAULT_CYBER_BASE, resolveDirs, isTargetName, listTargets, parseRules, readTarget, checkTargetHost, targetEnv,
} from '../src/targets.js';
import { builtinScope } from '../src/scope.js';

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qmux-targets-'));
  const add = (name, files) => {
    fs.mkdirSync(path.join(root, name));
    for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(root, name, f), text);
  };
  add('alpha', { 'scope.txt': '*.alpha.com\napp.alpha.io\n!*.dev.alpha.com\n!status.alpha.com\nhttps://docs.alpha.org/api\nhttps://docs.alpha.org/v2\n*.blog.alpha.org/x\ngarbage\n' });
  add('bravo.com', { 'scope.txt': 'bravo.com\n', 'rules.md': '# Rules\nRate limit: 10 requests / sec per IP.\n' });
  add('charlie', { 'scope.txt': 'charlie.com\n', 'rules.md': 'Max 1 request/sec.\n' });
  add('delta', { 'scope.txt': 'delta.com\n', 'rules.md': 'This program is Manual-Only. 5 requests/sec.\n' });
  add('echo', { 'rules.md': 'Automated tooling of any kind is NOT allowed.\n' });
  add('Bad Name', { 'scope.txt': 'bad.com\n' });
  add('..x', { 'scope.txt': 'bad.com\n' });
  add('-dash', { 'scope.txt': 'bad.com\n' });
  fs.writeFileSync(path.join(root, 'file.txt'), 'not a target');
  return root;
}

test('isTargetName: interlock rule', () => {
  for (const n of ['alpha', 'bravo.com', 'a', 'x-1.y', 'UPPER', '0x']) assert.equal(isTargetName(n), true, n);
  for (const n of ['', 'Bad Name', '..x', 'a..b', '-dash', '.dot', 'a/b', 'a\\b', 'a_b', 'a'.repeat(255), null, 5]) {
    assert.equal(isTargetName(n), false, String(n));
  }
  assert.equal(isTargetName('a'.repeat(254)), true);
});

test('listTargets: only real directories with valid names, sorted', () => {
  const root = makeFixture();
  try {
    assert.deepEqual(listTargets(root), [
      { name: 'alpha', hasScope: true, hasRules: false },
      { name: 'bravo.com', hasScope: true, hasRules: true },
      { name: 'charlie', hasScope: true, hasRules: true },
      { name: 'delta', hasScope: true, hasRules: true },
      { name: 'echo', hasScope: false, hasRules: true },
    ]);
    assert.deepEqual(listTargets(path.join(root, 'missing')), []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('parseRules: RPS limit, automated-tooling ban, defaults', () => {
  assert.deepEqual(parseRules(null), { hasRules: false, automatedAllowed: true, limit: null, maxRPS: 1 });
  assert.deepEqual(parseRules(undefined), { hasRules: false, automatedAllowed: true, limit: null, maxRPS: 1 });
  assert.deepEqual(parseRules(''), { hasRules: true, automatedAllowed: true, limit: null, maxRPS: 1 });
  assert.deepEqual(parseRules('10 requests / sec'), { hasRules: true, automatedAllowed: true, limit: 10, maxRPS: 9 });
  assert.deepEqual(parseRules('1 request/sec'), { hasRules: true, automatedAllowed: true, limit: 1, maxRPS: 1 });
  assert.deepEqual(parseRules('2 REQUESTS/SEC'), { hasRules: true, automatedAllowed: true, limit: 2, maxRPS: 1 });
  assert.equal(parseRules('manual-only testing').automatedAllowed, false);
  assert.equal(parseRules('Manual only').automatedAllowed, false);
  assert.equal(parseRules('Automated tooling is not allowed').automatedAllowed, false);
  assert.equal(parseRules('Automated tooling\nis not allowed').automatedAllowed, true); // same line only, as interlock
  assert.equal(parseRules('5 requests per second').limit, null);
});

test('readTarget: counts and rules; null for bad or missing names', () => {
  const root = makeFixture();
  try {
    const a = readTarget(root, 'alpha', builtinScope);
    assert.equal(a.name, 'alpha');
    assert.equal(a.dir, path.join(root, 'alpha'));
    assert.equal(a.hasScope, true);
    assert.equal(a.hasRules, false);
    assert.deepEqual(a.scope, { hosts: 1, wildcards: 1, outOfScope: 2, pathOnly: 3, ignored: 1 });
    assert.deepEqual(a.rules, { hasRules: false, automatedAllowed: true, limit: null, maxRPS: 1 });
    assert.equal(readTarget(root, 'bravo.com').rules.maxRPS, 9);
    assert.equal(readTarget(root, 'charlie').rules.maxRPS, 1);
    const d = readTarget(root, 'delta');
    assert.equal(d.rules.automatedAllowed, false);
    assert.equal(d.rules.maxRPS, 4);
    const e = readTarget(root, 'echo');
    assert.equal(e.hasScope, false);
    assert.equal(e.rules.automatedAllowed, false);
    assert.deepEqual(e.scope, { hosts: 0, wildcards: 0, outOfScope: 0, pathOnly: 0, ignored: 0 });
    for (const n of ['Bad Name', '..x', 'missing', 'file.txt', '', null]) assert.equal(readTarget(root, n), null, String(n));
    assert.deepEqual(targetEnv(readTarget(root, 'bravo.com')), { QMUX_TARGET: 'bravo.com', QMUX_MAX_RPS: '9' });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('checkTargetHost: ok / why, missing scope, long input', () => {
  const root = makeFixture();
  try {
    assert.deepEqual(checkTargetHost(root, 'alpha', 'www.alpha.com'), { ok: true, via: '*.alpha.com' });
    assert.deepEqual(checkTargetHost(root, 'alpha', 'https://APP.alpha.io/x'), { ok: true, via: 'app.alpha.io' });
    assert.equal(checkTargetHost(root, 'alpha', 'x.dev.alpha.com').ok, false);
    assert.match(checkTargetHost(root, 'alpha', 'docs.alpha.org').why, /host-wide active scanning refused/);
    assert.match(checkTargetHost(root, 'alpha', 'other.com').why, /not listed/);
    assert.deepEqual(checkTargetHost(root, 'echo', 'echo.com'), { ok: false, why: 'scope.txt missing for echo' });
    assert.deepEqual(checkTargetHost(root, 'missing', 'a.com'), { ok: false, why: 'scope.txt missing for missing' });
    assert.equal(checkTargetHost(root, '..x', 'bad.com').ok, false);
    assert.match(checkTargetHost(root, '..x', 'bad.com').why, /scope\.txt missing/);
    const long = 'a.alpha.com' + 'x'.repeat(5000);
    const r = checkTargetHost(root, 'alpha', long);
    assert.equal(r.ok, false);
    assert.ok(r.why.length < 200);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('resolveDirs: env beats config beats default', () => {
  assert.deepEqual(resolveDirs({}, {}), {
    cyberBaseDir: DEFAULT_CYBER_BASE, targetsDir: path.join(DEFAULT_CYBER_BASE, 'targets'), macTargetsDir: '~/bugbounty-recon',
  });
  assert.deepEqual(resolveDirs({ cyberBaseDir: 'D:/cb', macTargetsDir: '/Users/me/recon' }, {}), {
    cyberBaseDir: 'D:/cb', targetsDir: path.join('D:/cb', 'targets'), macTargetsDir: '/Users/me/recon',
  });
  assert.equal(resolveDirs({ cyberBaseDir: '', targetsDir: '  ' }, {}).cyberBaseDir, DEFAULT_CYBER_BASE);
  assert.equal(resolveDirs({ cyberBaseDir: 'D:/cb', targetsDir: 'D:/t' }, {}).targetsDir, 'D:/t');
  const env = { QMUX_CYBER_BASE: 'F:/env-cb', QMUX_TARGETS_DIR: 'F:/env-t' };
  const r = resolveDirs({ cyberBaseDir: 'D:/cb', targetsDir: 'D:/t' }, env);
  assert.equal(r.cyberBaseDir, 'F:/env-cb');
  assert.equal(r.targetsDir, 'F:/env-t');
  assert.equal(resolveDirs({ targetsDir: 'D:/t' }, { QMUX_CYBER_BASE: 'F:/x' }).targetsDir, 'D:/t');
  assert.equal(resolveDirs({}, { QMUX_CYBER_BASE: 'F:/x' }).targetsDir, path.join('F:/x', 'targets'));
  assert.equal(resolveDirs(undefined, {}).cyberBaseDir, DEFAULT_CYBER_BASE);
});

test('resolveDirs: macTargetsDir must be a plain absolute or ~ path', () => {
  for (const ok of ['~/bugbounty-recon', '~/a/b.c_d-e', '/Users/me/x']) assert.equal(resolveDirs({ macTargetsDir: ok }, {}).macTargetsDir, ok);
  for (const bad of ['~/a b', 'rel', '~/$(id)', '~', '/', '~x', '~/a;id', "~/a'b", '~/a\nb', '/a/', 5]) {
    assert.throws(() => resolveDirs({ macTargetsDir: bad }, {}), /unsafe macTargetsDir/, String(bad));
  }
});

// ---------------------------------------------------------------- parity with the real toolkit

const INTERLOCK = 'E:/bugbounty/app/lib/interlock.js';

test('parity: parseRules matches cyber-base interlock for every real target', (t) => {
  if (!fs.existsSync(INTERLOCK)) { t.skip('cyber-base interlock.js not found'); return; }
  let interlock;
  try {
    interlock = createRequire(import.meta.url)(INTERLOCK);
  } catch (err) {
    t.skip(`interlock.js could not be loaded: ${String(err && err.message).slice(0, 120)}`);
    return;
  }
  const targets = interlock.TARGETS ? listTargets(interlock.TARGETS) : [];
  if (targets.length === 0) { t.skip('no real targets found'); return; }
  for (const { name } of targets) {
    // Read only rules.md here; the interlock result is reduced to the two rule fields at once
    // so nothing else it returns (config, keys) is ever kept or printed.
    const file = path.join(interlock.TARGETS, name, 'rules.md');
    const mine = parseRules(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null);
    const { automatedAllowed, maxRPS } = interlock.interlockCheck(name, { requireAutonomyEnabled: false }).rules;
    assert.deepEqual({ automatedAllowed: mine.automatedAllowed, maxRPS: mine.maxRPS }, { automatedAllowed, maxRPS }, name);
  }
});
