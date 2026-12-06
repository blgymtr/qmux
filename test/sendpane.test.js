// Stage 9 send-to-pane: no Enter unless Execute, line breaks never run a command on their own,
// control characters dropped, and the one-way OPSEC check for [MAC] targets.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { sendBytes, cleanText, needsWarning, maskForMac } from '../src/sendpane.js';
import { interlockCheck } from '../src/interlock.js';
import { startHub } from '../src/server.js';
import { wsConnect } from './wsclient.js';

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJvbWVyIn0.c2lnbmF0dXJlLXZhbHVl';
const AWS = 'AKIAABCDEFGHIJKLMNOP';
let root, hub, port, c;
const ptys = [];

class FakePty extends EventEmitter {
  constructor(o) { super(); this.opts = o; this.writes = []; }
  write(d) { this.writes.push(d); }
  resize() {}
  kill() { setImmediate(() => this.emit('exit', 1)); }
}

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'qmux-s9send-'));
  port = 20000 + Math.floor(Math.random() * 20000);
  hub = await startHub({
    port, open: false, runDir: path.join(root, 'run'), env: {},
    config: {
      prefix: 'C-b', defaultProfile: 'sh', defaultWorkspace: 'home', probes: false, burp: false, mac: { target: 'mac' },
      profiles: { sh: { host: 'pc', label: 'sh', command: 'x' }, z: { host: 'mac', label: 'zsh', remote: 'zsh -l' } },
      workspaces: { home: { type: 'general', cwd: root } },
    },
    spawnPty: (o) => { const p = new FakePty(o); ptys.push(p); return p; },
  });
  c = await wsConnect({ port, headers: { Origin: `http://127.0.0.1:${port}`, Cookie: `qmux_${port}=${hub.info.token}` } });
  await c.waitFor((m) => m.t === 'hello');
});

after(() => {
  c.socket.destroy();
  hub.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

let req = 0;
async function spawn(profile) {
  const r = ++req;
  c.send({ t: 'spawn', workspace: 'home', profile, cols: 80, rows: 24, req: r });
  const pane = (await c.waitFor((m) => m.req === r)).pane;
  return { pane, pty: ptys.at(-1) };
}

async function sendTo(pane, extra) {
  c.send({ t: 'send-to-pane', pane: pane.id, ...extra });
  const m = await c.waitFor((x) => x.t === 'sent');
  assert.equal(interlockCheck(m).ok, true);
  for (const s of [JWT, AWS, 'echo']) assert.ok(!JSON.stringify(m).includes(s), 'the reply never echoes the text');
  return m;
}

test('bytes: no Enter by default, Execute adds one, line breaks never run alone', () => {
  assert.equal(sendBytes('ls -la'), 'ls -la');
  assert.equal(sendBytes('ls -la', { execute: true }), 'ls -la\r');
  assert.equal(sendBytes('a\nb\n'), 'a b', 'no bracketed paste: lines joined with spaces');
  assert.equal(sendBytes('a\r\nb', { bracketed: true }), '\x1b[200~a\rb\x1b[201~');
  assert.equal(sendBytes('a\nb\n\n', { execute: true }), 'a\rb\r');
  assert.equal(cleanText('x\x03y\x1b[201~z\tq\x7f'), 'xy[201~z\tq', 'no Ctrl+C, no escape, no paste end marker');
  assert.equal(sendBytes('\x1b[201~rm -rf ~\n', { bracketed: true }), '\x1b[200~[201~rm -rf ~\x1b[201~', 'a paste end marker in the text cannot close the paste early');
});

test('OPSEC check: only [MAC] targets, only text redact.js would mask', () => {
  assert.equal(needsWarning(`curl -H "Authorization: Bearer ${JWT}"`, 'mac'), true);
  assert.equal(needsWarning(`key ${AWS}`, 'mac'), true);
  assert.equal(needsWarning('-----BEGIN OPENSSH PRIVATE KEY-----', 'mac'), true);
  assert.equal(needsWarning(`key ${AWS}`, 'pc'), false);
  assert.equal(needsWarning('nmap -sV example.com', 'mac'), false);
  const m = maskForMac(`curl -H "Cookie: sid=abc" -H "X-Api-Key: k1" ${AWS}`);
  for (const s of ['abc', 'k1', AWS]) assert.ok(!m.includes(s), s);
});

test('hub: PC -> PC sends without Enter; Execute presses Enter', async () => {
  const { pane, pty } = await spawn('sh');
  let m = await sendTo(pane, { text: 'echo hi' });
  assert.deepEqual(m, { t: 'sent', pane: pane.id, ok: true, chars: 7, execute: false, host: 'pc' });
  assert.equal(pty.writes.at(-1), 'echo hi');
  m = await sendTo(pane, { text: 'echo hi', execute: true });
  assert.equal(m.execute, true);
  assert.equal(pty.writes.at(-1), 'echo hi\r');
  m = await sendTo(pane, { text: 'echo\nhi', execute: 'yes' });
  assert.equal(m.execute, false, 'only true means execute');
  assert.equal(pty.writes.at(-1), 'echo hi');
});

test('hub: a secret for a [MAC] pane waits for the sender; masked or raw on request', async () => {
  const { pane, pty } = await spawn('z');
  const before = pty.writes.length;
  const text = `curl -H "Authorization: Bearer ${JWT}" https://x.example`;
  let m = await sendTo(pane, { text });
  // Stage 12: a warn names the host label and the remote panes ({ pane, label }).
  assert.deepEqual(m, { t: 'sent', pane: pane.id, ok: false, warn: 'secret', host: 'mac', label: 'MAC', execute: false, remote: [{ pane: pane.id, label: 'MAC' }] });
  assert.equal(pty.writes.length, before, 'nothing was written');
  m = await sendTo(pane, { text, mode: 'masked' });
  assert.equal(m.ok, true);
  assert.equal(pty.writes.at(-1), 'curl -H "Authorization: Bearer ****" https://x.example');
  m = await sendTo(pane, { text, mode: 'raw' });
  assert.equal(m.ok, true);
  assert.equal(pty.writes.at(-1), text);
  m = await sendTo(pane, { text: 'whoami' });
  assert.equal(m.ok, true, 'plain text goes straight through');
});

test('hub: bad targets and bad text', async () => {
  const { pane } = await spawn('sh');
  assert.match((await sendTo({ id: 999 }, { text: 'x' })).error, /no such pane/);
  assert.match((await sendTo(pane, { text: '' })).error, /nothing/);
  assert.match((await sendTo(pane, { text: 'x'.repeat(16 * 1024 + 1) })).error, /too long/);
  c.send({ t: 'kill', pane: pane.id });
  await c.waitFor((m) => m.t === 'pane' && m.pane.id === pane.id && m.pane.state === 'exited');
  assert.match((await sendTo(pane, { text: 'x' })).error, /exited/);
});
