// Redaction of headers, cookies, JWTs and key formats. Test secrets are built at run time so no
// real-looking key sits in the repository.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MASK, redactHeaders, redactHeaderValue, redactText, redactTokens, isSecretHeader } from '../src/redact.js';

const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'c2lnbmF0dXJlLXNpZ25hdHVyZQ'].join('.');
const keys = {
  oc: 'oc_sk_' + 'a1B2c3D4e5F6g7H8',
  openai: 'sk-' + 'proj-' + 'Ab12'.repeat(8),
  aws: 'AKIA' + 'Q7XZ'.repeat(4),
  github: 'ghp_' + 'x9Y8'.repeat(9),
  google: 'AIza' + 'Sy0_-AbCd'.repeat(3) + 'Ef01Gh23',
};

test('redact: secret header names, case-insensitive', () => {
  for (const n of ['Authorization', 'cookie', 'Set-Cookie', 'X-API-Key', 'x-auth-token', 'X-CSRF-Token', 'X-XSRF-TOKEN']) {
    assert.equal(isSecretHeader(n), true, n);
  }
  for (const n of ['Content-Type', 'Host', 'User-Agent', 'X-Request-Id']) assert.equal(isSecretHeader(n), false, n);
});

test('redact: header values keep the auth scheme and cookie names only', () => {
  assert.equal(redactHeaderValue('Authorization', 'Bearer abc.def.ghi'), `Bearer ${MASK}`);
  assert.equal(redactHeaderValue('authorization', 'Basic dXNlcjpwYXNz'), `Basic ${MASK}`);
  assert.equal(redactHeaderValue('Authorization', 'rawtokenonly'), MASK);
  assert.equal(redactHeaderValue('Cookie', 'sid=123; theme=dark; csrftoken=zz'), `sid=${MASK}; theme=${MASK}; csrftoken=${MASK}`);
  assert.equal(redactHeaderValue('Set-Cookie', 'sid=123abc; Path=/; HttpOnly; Secure'), `sid=${MASK}; Path=/; HttpOnly; Secure`);
  assert.equal(redactHeaderValue('X-Api-Key', 'k-123'), MASK);
  assert.equal(redactHeaderValue('X-Auth-Token', 'abc'), MASK);
  assert.equal(redactHeaderValue('X-CSRF-Token', 'abc'), MASK);
  assert.equal(redactHeaderValue('Content-Type', 'application/json'), 'application/json');
  assert.equal(redactHeaderValue('Referer', `https://x.test/cb?token=${jwt}`), `https://x.test/cb?token=${MASK}`);
});

test('redact: headers object, arrays included, input untouched', () => {
  const h = { Authorization: 'Bearer t0k3n', 'set-cookie': ['a=1; Path=/', 'b=2'], Accept: '*/*' };
  const r = redactHeaders(h);
  assert.deepEqual(r, { Authorization: `Bearer ${MASK}`, 'set-cookie': [`a=${MASK}; Path=/`, `b=${MASK}`], Accept: '*/*' });
  assert.equal(h.Authorization, 'Bearer t0k3n');
  assert.deepEqual(redactHeaders(null), {});
});

test('redact: JWTs and key formats anywhere in text', () => {
  for (const [name, k] of Object.entries(keys)) {
    const out = redactTokens(`before ${k} after`);
    assert.equal(out, `before ${MASK} after`, name);
  }
  assert.equal(redactTokens(`{"id_token":"${jwt}"}`), `{"id_token":"${MASK}"}`);
  // Ordinary words that only start like a key stay.
  for (const s of ['sk-short', 'task-runner-config', 'AKIA-docs', 'eyJ', 'ghp_x', 'skeleton-key-value-pair']) {
    assert.equal(redactTokens(s), s, s);
  }
});

test('redact: raw HTTP request, CRLF kept', () => {
  const req = [
    'GET /api/me?key=' + keys.google + ' HTTP/1.1',
    'Host: app.example.com',
    'Authorization: Bearer ' + jwt,
    'Cookie: session=s3cr3t; lang=en',
    'X-Auth-Token: abcdef',
    'User-Agent: qmux-test',
    '',
    '{"apiKey":"' + keys.openai + '"}',
  ].join('\r\n');
  const out = redactText(req);
  assert.equal(out, [
    `GET /api/me?key=${MASK} HTTP/1.1`,
    'Host: app.example.com',
    `Authorization: Bearer ${MASK}`,
    `Cookie: session=${MASK}; lang=${MASK}`,
    `X-Auth-Token: ${MASK}`,
    'User-Agent: qmux-test',
    '',
    `{"apiKey":"${MASK}"}`,
  ].join('\r\n'));
  for (const k of [jwt, 's3cr3t', 'abcdef', keys.google, keys.openai]) assert.ok(!out.includes(k), k);
});
