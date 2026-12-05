// Reverse-tunnel supervisor with a fake spawn: arguments, restart with growing delays,
// reset after a stable run, clean stop.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { TunnelSupervisor } from '../src/tunnel.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeSpawn() {
  const calls = [];
  const fn = (exe, args, opts) => {
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    child.killed = false;
    child.kill = () => { child.killed = true; setImmediate(() => child.emit('exit', null)); };
    calls.push({ exe, args, opts, child });
    return child;
  };
  return { fn, calls };
}

test('tunnel: runs ssh -N with a loopback-only reverse forward, hidden, no stdin', () => {
  const { fn, calls } = fakeSpawn();
  const t = new TunnelSupervisor({ mac: { target: 'mac', ssh: 'ssh-test' }, port: 7777, spawn: fn, stableMs: 1000 });
  t.start();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].exe, 'ssh-test');
  assert.equal(calls[0].args[0], '-N');
  assert.ok(calls[0].args.includes('127.0.0.1:7777:127.0.0.1:7777'));
  assert.deepEqual(calls[0].args.slice(-2), ['--', 'mac']);
  assert.equal(calls[0].opts.windowsHide, true);
  assert.equal(calls[0].opts.stdio[0], 'ignore');
  assert.equal(t.state, 'connecting');
  t.start(); // second start is a no-op
  assert.equal(calls.length, 1);
  t.stop();
  assert.equal(t.state, 'stopped');
  assert.equal(calls[0].child.killed, true);
});

test('tunnel: refuses a bad target or port before spawning anything', () => {
  const { fn, calls } = fakeSpawn();
  assert.throws(() => new TunnelSupervisor({ mac: { target: '-oProxyCommand=calc' }, port: 7777, spawn: fn }), /mac\.target/);
  assert.throws(() => new TunnelSupervisor({ mac: { target: 'mac' }, port: 0, spawn: fn }), /invalid port/);
  assert.throws(() => new TunnelSupervisor({ mac: null, port: 7777, spawn: fn }), /config\.mac is missing/);
  assert.equal(calls.length, 0);
});

test('tunnel: restarts with growing delays, keeps the last ssh error, never gives up', async () => {
  const { fn, calls } = fakeSpawn();
  const t = new TunnelSupervisor({ mac: { target: 'mac' }, port: 7777, spawn: fn, delays: [10, 30, 60], stableMs: 5000 });
  const retries = [];
  t.on('retry', (r) => retries.push(r.delay));
  t.start();
  for (let i = 0; i < 5; i++) {
    const n = calls.length;
    calls.at(-1).child.stderr.emit('data', Buffer.from('debug line\nconnect to host mac port 22: Connection timed out\r\n'));
    calls.at(-1).child.emit('exit', 255);
    assert.equal(t.state, 'down');
    assert.equal(t.lastError, 'connect to host mac port 22: Connection timed out');
    while (calls.length === n) await sleep(5);
  }
  assert.deepEqual(retries, [10, 30, 60, 60, 60]);
  assert.equal(t.restarts, 5);
  assert.equal(t.state, 'connecting');
  t.stop();
});

test('tunnel: a run that stays up resets the delay; spawn errors are retried too', async () => {
  const { fn, calls } = fakeSpawn();
  const t = new TunnelSupervisor({ mac: { target: 'mac' }, port: 7777, spawn: fn, delays: [10, 200], stableMs: 40 });
  const states = [];
  t.on('state', (s) => states.push(s.state));
  t.start();
  calls[0].child.emit('exit', 255);              // fast failure: delay 10
  while (calls.length < 2) await sleep(5);
  await sleep(60);                                // stays up past stableMs
  assert.equal(t.state, 'up');
  calls[1].child.emit('error', new Error('spawn ssh ENOENT'));
  calls[1].child.emit('exit', -2);                // error and exit both fire: handled once
  assert.equal(t.lastError, 'spawn ssh ENOENT');
  assert.equal(t.restarts, 2);
  while (calls.length < 3) await sleep(5);        // back to the short delay after a stable run
  assert.deepEqual(states, ['connecting', 'down', 'connecting', 'up', 'down', 'connecting']);
  t.stop();
});

test('tunnel: stop cancels a pending restart and an exit after stop does not restart', async () => {
  const { fn, calls } = fakeSpawn();
  const t = new TunnelSupervisor({ mac: { target: 'mac' }, port: 7777, spawn: fn, delays: [20], stableMs: 1000 });
  t.start();
  calls[0].child.emit('exit', 255);
  t.stop();
  await sleep(50);
  assert.equal(calls.length, 1);
  assert.equal(t.state, 'stopped');
  t.start();
  assert.equal(calls.length, 2);
  t.stop();
  await sleep(20);
  assert.equal(calls.length, 2);
  assert.equal(t.state, 'stopped');
});

test('tunnel: a spawn that throws is retried', async () => {
  let n = 0;
  const t = new TunnelSupervisor({
    mac: { target: 'mac' }, port: 7777, delays: [10], stableMs: 1000,
    spawn: () => { n++; throw new Error('EACCES'); },
  });
  t.start();
  assert.equal(t.state, 'down');
  assert.equal(t.lastError, 'EACCES');
  await sleep(40);
  assert.ok(n >= 2);
  t.stop();
});

test('tunnel: the hub starts it only with mac.tunnel true, reports it in hello and stops it on close', async (t) => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { startHub } = await import('../src/server.js');
  const { wsConnect } = await import('./wsclient.js');
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qmux-tun-'));
  t.after(() => fs.rmSync(runDir, { recursive: true, force: true }));
  const port = 20000 + Math.floor(Math.random() * 20000);

  const off = fakeSpawn();
  const plain = await startHub({ port, open: false, runDir, config: { mac: { target: 'mac' } }, tunnelSpawn: off.fn });
  assert.equal(plain.tunnel, null);
  assert.equal(off.calls.length, 0);
  plain.close();

  const { fn, calls } = fakeSpawn();
  const hub = await startHub({ port: port + 1, open: false, runDir, config: { mac: { target: 'mac', tunnel: true } }, tunnelSpawn: fn });
  assert.equal(calls.length, 1);
  assert.ok(calls[0].args.includes(`127.0.0.1:${port + 1}:127.0.0.1:${port + 1}`));
  const c = await wsConnect({ port: port + 1, path: `/ws?t=${hub.info.token}` });
  const hello = await c.next();
  assert.equal(hello.tunnel.state, 'connecting');
  calls[0].child.emit('exit', 255);
  const msg = await c.waitFor((m) => m.t === 'tunnel');
  assert.equal(msg.tunnel.state, 'down');
  c.socket.destroy();
  hub.close();
  assert.equal(hub.tunnel.state, 'stopped');
});
