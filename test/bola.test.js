// Stage 7 BOLA runner: builds A/B/unauth headers from the target's headers.json and tokens.json,
// calls cyber-base's auditEndpoint, and returns only a safe verdict -- no token ever leaks.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runBola, loadTokens, loadTargetHeaders } from '../src/bola.js';
import { builtinScope } from '../src/scope.js';

const TOKEN_A = 'Bearer AAAA-secret-token-for-account-A-never-logged';
const TOKEN_B = 'Bearer BBBB-secret-token-for-account-B-never-logged';
let root;

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'qmux-bola-'));
  const dir = path.join(root, 'targets', 'acme.example');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'scope.txt'), '*.acme.example\n');
  fs.writeFileSync(path.join(dir, 'headers.json'), JSON.stringify({ 'X-Bug-Bounty': 'omer', Accept: 'application/json', notes: 'meta skipped', _ignore: 'x' }));
  fs.writeFileSync(path.join(dir, 'tokens.json'), JSON.stringify({ A: TOKEN_A, B: TOKEN_B }));
  // a target with no tokens.json
  fs.mkdirSync(path.join(root, 'targets', 'beta'), { recursive: true });
  fs.writeFileSync(path.join(root, 'targets', 'beta', 'scope.txt'), '*.beta.example\n');
});

after(() => { fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); });

const targetsDir = () => path.join(root, 'targets');

test('loadTargetHeaders: meta and non-string keys skipped', () => {
  const h = loadTargetHeaders(path.join(targetsDir(), 'acme.example'));
  assert.equal(h['X-Bug-Bounty'], 'omer');
  assert.equal(h.Accept, 'application/json');
  assert.equal(h.notes, undefined);
  assert.equal(h._ignore, undefined);
});

test('loadTokens: present vs missing', () => {
  assert.deepEqual(loadTokens(path.join(targetsDir(), 'acme.example')).tokens, { A: TOKEN_A, B: TOKEN_B });
  assert.equal(loadTokens(path.join(targetsDir(), 'beta')).missing, true);
});

test('runBola: A/B/unauth headers built, verdict returned, no token leaks', async () => {
  let seen;
  const bolaLib = {
    auditEndpoint: async (opts) => {
      seen = opts; // capture what the runner passed
      return {
        url: opts.url, method: opts.method, scopeVia: '*.acme.example',
        verdict: 'LIKELY_BOLA', severity: 'high',
        reasons: ['Peer (B) returned HTTP 200 with valueMatch=0.9'],
        statuses: { a: 200, b: 200, unauth: 401 },
        diffB: { secretField: TOKEN_A }, // the lib may hand back raw data; the runner must drop it
      };
    },
  };
  const out = await runBola({
    targetsDir: targetsDir(), target: 'acme.example', scopeLib: builtinScope,
    method: 'GET', url: 'https://api.acme.example/users/7', bolaLib,
  });
  assert.equal(out.ok, true);
  assert.equal(out.result.verdict, 'LIKELY_BOLA');
  assert.equal(seen.headersA.Authorization, TOKEN_A);
  assert.equal(seen.headersB.Authorization, TOKEN_B);
  assert.equal(seen.headersUnauth.Authorization, undefined);
  assert.equal(seen.headersA['X-Bug-Bounty'], 'omer');
  const text = JSON.stringify(out.result);
  assert.ok(!text.includes(TOKEN_A) && !text.includes(TOKEN_B), 'no token value in the result');
  assert.ok(!text.includes('diffB'), 'raw lib data dropped');
});

test('runBola: missing tokens.json gives a clear, token-free message', async () => {
  const out = await runBola({
    targetsDir: targetsDir(), target: 'beta', scopeLib: builtinScope,
    url: 'https://api.beta.example/x', bolaLib: { auditEndpoint: async () => { throw new Error('should not run'); } },
  });
  assert.equal(out.ok, false);
  assert.match(out.error, /tokens\.json missing for beta/);
  assert.match(out.error, /"A":/);
});

test('runBola: out-of-scope url refused by the lib surfaces as an error', async () => {
  const bolaLib = { auditEndpoint: async () => { throw new Error('Refused out-of-scope URL: evil.example is not listed in scope.txt'); } };
  const out = await runBola({
    targetsDir: targetsDir(), target: 'acme.example', scopeLib: builtinScope,
    url: 'https://evil.example/x', bolaLib,
  });
  assert.equal(out.ok, false);
  assert.match(out.error, /out-of-scope/i);
});

test('runBola: without cyber-base bola_diff.js, a clear error', async () => {
  const out = await runBola({
    cyberBaseDir: path.join(root, 'no-such-cyber-base'), targetsDir: targetsDir(), target: 'acme.example',
    scopeLib: builtinScope, url: 'https://api.acme.example/x',
  });
  assert.equal(out.ok, false);
  assert.match(out.error, /bola_diff\.js not found/);
});
