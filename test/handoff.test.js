// Stage 8 Mac -> PC shortlist hand-off: one-way ssh arguments with strict name checks, the read
// (size limit, missing file, ssh failure, timeout) and the atomic, change-only save.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { shortlistSshArgs, SHORTLIST_NO_FILE } from '../src/remote.js';
import { readMacShortlist, saveShortlist, syncShortlist, shortlistItems, SHORTLIST_MAX_BYTES } from '../src/handoff.js';
import { fakeSpawn } from './fakes.js';

const MAC = { target: 'mac' };
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJvbWVyIn0.c2lnbmF0dXJlLXZhbHVl';

test('ssh arguments: one way, keys only, known hosts only, nothing forwarded, no stdin', () => {
  const args = shortlistSshArgs(MAC, '~/bugbounty-recon', 'acme.example', SHORTLIST_MAX_BYTES);
  const opts = args.filter((a, i) => args[i - 1] === '-o');
  for (const o of ['BatchMode=yes', 'StrictHostKeyChecking=yes', 'ClearAllForwardings=yes', 'ForwardAgent=no', 'ForwardX11=no', 'PermitLocalCommand=no']) assert.ok(opts.includes(o), o);
  assert.equal(args[0], '-n', 'stdin from /dev/null: nothing from the PC reaches the Mac');
  assert.ok(args.includes('-T'));
  for (const bad of ['-R', '-L', '-D', '-A', '-tt']) assert.ok(!args.includes(bad), bad);
  assert.deepEqual(args.slice(-3, -1), ['--', 'mac']);
  assert.equal(args.at(-1), `f="$HOME"/'bugbounty-recon/acme.example/shortlist.json'; [ -f "$f" ] || exit ${SHORTLIST_NO_FILE}; exec head -c ${SHORTLIST_MAX_BYTES + 1} -- "$f"`);
  assert.match(shortlistSshArgs(MAC, '/Users/omer/recon/', 'x', 10).at(-1), /^f='\/Users\/omer\/recon\/x\/shortlist\.json'; /);
});

test('ssh arguments: unsafe target names, folders and hosts are refused', () => {
  for (const name of ['', '../x', 'a/b', 'a b', "a'b", '.hidden', 'a..b', 'x;rm -rf ~', '$(id)', 'a\nb', 7, null]) {
    assert.throws(() => shortlistSshArgs(MAC, '~/bugbounty-recon', name, 10), /invalid target name/, String(name));
  }
  for (const dir of ['~/../etc', 'relative/dir', "~/a'b", '$(id)', '~/a b', '', '/x/../y']) {
    assert.throws(() => shortlistSshArgs(MAC, dir, 'acme', 10), /unsafe macTargetsDir/, dir);
  }
  assert.throws(() => shortlistSshArgs({ target: 'mac; rm -rf /' }, '~/r', 'acme', 10), /mac.target/);
  assert.throws(() => shortlistSshArgs(MAC, '~/r', 'acme', 0), /size limit/);
});

test('read: the bytes on success; missing file; ssh failure (redacted); oversize; timeout', async () => {
  const read = (plan, extra = {}) => readMacShortlist({ mac: MAC, macTargetsDir: '~/bugbounty-recon', target: 'acme.example', spawn: fakeSpawn(plan).spawn, ...extra });
  const ok = await read({ chunks: [Buffer.from('[{"url":'), Buffer.from('"https://a.example/x"}]')] });
  assert.deepEqual([ok.ok, ok.bytes.toString()], [true, '[{"url":"https://a.example/x"}]']);

  const miss = await read({ code: SHORTLIST_NO_FILE });
  assert.deepEqual([miss.ok, miss.missing], [false, true]);
  assert.match(miss.error, /no shortlist\.json on the Mac/);

  const down = await read({ code: 255, err: `\nssh: connect to host mac: Connection refused ${JWT}\n` });
  assert.equal(down.ok, false);
  assert.match(down.error, /^ssh to the Mac failed: ssh: connect to host mac/);
  assert.ok(!down.error.includes(JWT));

  const other = await read({ code: 1 });
  assert.match(other.error, /exit 1/);

  const big = await read({ chunks: [Buffer.alloc(8, 0x20), Buffer.alloc(8, 0x20)] }, { maxBytes: 10 });
  assert.equal(big.ok, false);
  assert.match(big.error, /larger than 10 bytes; refused/);

  const slow = await read({ hang: true }, { timeoutMs: 40 });
  assert.match(slow.error, /did not answer in time/);

  const bad = await readMacShortlist({ mac: MAC, macTargetsDir: '~/r', target: '../x', spawn: () => { throw new Error('must not run'); } });
  assert.match(bad.error, /invalid target name/);
  const nospawn = await readMacShortlist({ mac: MAC, macTargetsDir: '~/r', target: 'acme', spawn: () => { throw new Error('ENOENT ssh'); } });
  assert.match(nospawn.error, /could not start ssh/);
});

test('save: JSON checked, atomic, written only when changed; the old copy survives bad input', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qmux-short-'));
  try {
    const file = path.join(dir, 'recon', 'shortlist.json');
    assert.match(saveShortlist(dir, Buffer.from('{oops')).error, /not valid JSON/);
    assert.equal(fs.existsSync(file), false);

    const first = Buffer.from(JSON.stringify({ target: 'acme', items: [1, 2, 3] }));
    assert.deepEqual(saveShortlist(dir, first), { ok: true, changed: true, items: 3, bytes: first.length });
    const mtime = fs.statSync(file).mtimeMs;
    assert.deepEqual(saveShortlist(dir, Buffer.from(first)), { ok: true, changed: false, items: 3, bytes: first.length });
    assert.equal(fs.statSync(file).mtimeMs, mtime, 'unchanged file not rewritten');

    assert.equal(saveShortlist(dir, Buffer.from('not json')).ok, false);
    assert.deepEqual(fs.readFileSync(file), first, 'bad input keeps the old copy');
    assert.equal(saveShortlist(dir, Buffer.alloc(11, 0x20), { maxBytes: 10 }).ok, false);

    const second = Buffer.from('﻿["a","b"]');
    assert.equal(saveShortlist(dir, second).changed, true);
    assert.deepEqual(fs.readFileSync(file), second);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'recon')), ['shortlist.json'], 'no temp files left');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test('items: array length or the first array of an object', () => {
  assert.equal(shortlistItems([1, 2]), 2);
  assert.equal(shortlistItems({ meta: 1, hosts: ['a'], urls: [1, 2] }), 1);
  assert.equal(shortlistItems({ a: 1 }), null);
  assert.equal(shortlistItems('x'), null);
});

test('sync: read on the Mac, save on the PC', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qmux-short-'));
  try {
    const { spawn, calls } = fakeSpawn({ chunks: [Buffer.from('[1,2,3,4]')] });
    const r = await syncShortlist({ mac: MAC, macTargetsDir: '~/bugbounty-recon', targetDir: dir, target: 'acme.example', spawn });
    assert.deepEqual(r, { ok: true, changed: true, items: 4, bytes: 9 });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].opts.stdio, ['ignore', 'pipe', 'pipe']);
    const miss = await syncShortlist({ mac: MAC, macTargetsDir: '~/bugbounty-recon', targetDir: dir, target: 'acme.example', spawn: fakeSpawn({ code: SHORTLIST_NO_FILE }).spawn });
    assert.equal(miss.missing, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
