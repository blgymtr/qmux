// Stage 9 pure UI helpers: the Preview port and path lock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { previewUrl, PREVIEW_BLOCKED_PORTS, drawerTabs } from '../public/ui.js';

test('preview: loopback dev servers only, plain path kept', () => {
  assert.deepEqual(previewUrl({ port: 5173 }, 7777), { ok: true, url: 'http://127.0.0.1:5173/' });
  assert.deepEqual(previewUrl({ host: 'localhost', port: '3000', path: '/app?x=1#top' }, 7777), { ok: true, url: 'http://localhost:3000/app?x=1#top' });
  assert.equal(previewUrl({ port: 3000, path: '' }, 7777).url, 'http://127.0.0.1:3000/');
  for (const host of ['0.0.0.0', 'example.com', '127.0.0.2', '[::1]', '100.64.0.1', '']) {
    assert.equal(previewUrl({ host, port: 3000 }, 7777).ok, false, host);
  }
});

test('preview: port lock (1024-65535, not qmux itself, not Burp)', () => {
  for (const port of [0, 80, 443, 1023, 65536, -1, 3000.5, '3e3', '0x10', 'abc', '', null, undefined]) {
    assert.equal(previewUrl({ port }, 7777).ok, false, String(port));
  }
  assert.deepEqual(PREVIEW_BLOCKED_PORTS, [8080, 9876]);
  for (const port of [8080, 9876, '8080']) assert.match(previewUrl({ port }, 7777).why, /Burp/);
  assert.match(previewUrl({ port: 7777 }, 7777).why, /qmux itself/);
  assert.match(previewUrl({ port: '7791' }, '7791').why, /qmux itself/);
  assert.equal(previewUrl({ port: 1024 }, 7777).ok, true);
  assert.equal(previewUrl({ port: 65535 }, 7777).ok, true);
});

test('preview: the path cannot leave the host and port', () => {
  for (const path of ['//evil.example/', 'http://evil.example/', 'x', '/a b', '/a\\b', '\\\\evil', '/\nx', '@evil.example', '/' + 'a'.repeat(600)]) {
    assert.equal(previewUrl({ port: 3000, path }, 7777).ok, false, JSON.stringify(path));
  }
  assert.equal(previewUrl({ port: 3000, path: '/../../etc' }, 7777).url, 'http://127.0.0.1:3000/etc');
});

test('general drawer tabs are live now, no placeholders', () => {
  for (const t of drawerTabs('general')) assert.doesNotMatch(t.note, /arrives/i, t.id);
});
