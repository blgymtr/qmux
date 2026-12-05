// Stage 9 runtime workspaces: checks, run/workspaces.json persistence across hub restarts, the
// merge with config.json (config wins), removal rules, and no folder path in any message.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { checkShape, checkPcCwd, checkNewWorkspace, loadRuntime, RUNTIME_FILE } from '../src/workspaces.js';
import { interlockCheck } from '../src/interlock.js';
import { startHub } from '../src/server.js';
import { wsConnect } from './wsclient.js';

let root, runDir, dir;
const ptys = [];
class FakePty extends EventEmitter { constructor(o) { super(); this.opts = o; } write() {} resize() {} kill() { setImmediate(() => this.emit('exit', 1)); } }

const config = () => ({
  prefix: 'C-b', defaultProfile: 'sh', defaultWorkspace: 'home', probes: false, burp: false,
  profiles: { sh: { host: 'pc', label: 'sh', command: 'x' } },
  workspaces: { home: { type: 'general', cwd: root } },
});

async function hubAt(cfg = config()) {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const hub = await startHub({ port, open: false, runDir, config: cfg, env: {}, spawnPty: (o) => { const p = new FakePty(o); ptys.push(p); return p; } });
  const c = await wsConnect({ port, headers: { Origin: `http://127.0.0.1:${port}`, Cookie: `qmux_${port}=${hub.info.token}` } });
  const hello = await c.waitFor((m) => m.t === 'hello');
  return { hub, c, hello };
}

function assertNoPath(msg) {
  const text = JSON.stringify(msg);
  for (const s of [root.replace(/\\/g, '\\\\'), root.replace(/\\/g, '/'), '~/proj']) assert.ok(!text.includes(s), `${msg.t} leaks a folder`);
  assert.equal(interlockCheck(msg).ok, true);
}

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'qmux-s9ws-'));
  runDir = path.join(root, 'run');
  dir = path.join(root, 'proj');
  fs.mkdirSync(dir);
});

after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));

test('shape: name, type, PC folder and Mac folder rules', () => {
  const ok = { type: 'general', cwd: process.platform === 'win32' ? 'C:\\x' : '/x' };
  assert.equal(checkShape('web-1_a', ok), null);
  for (const n of ['', 'A', 'a b', 'a.b', 'x'.repeat(33), '../x', '\u00e9']) assert.ok(checkShape(n, ok), n);
  assert.match(checkShape('a', { ...ok, type: 'admin' }), /type/);
  assert.equal(checkShape('a', { ...ok, macCwd: '~/proj' }), null);
  for (const m of ['~/a;rm -rf', 'C:\\x', '$HOME', '~/a`b`', 'rel/path']) assert.ok(checkShape('a', { ...ok, macCwd: m }), m);
  for (const c of ['\\\\host\\share', '//host/share', '\\\\?\\C:\\x', 'relative', '', 'C:\\a:b', 'C:\\a\nb']) assert.ok(checkPcCwd(c), JSON.stringify(c));
  assert.equal(checkPcCwd('~'), null);
  assert.equal(checkPcCwd('~\\proj'), null);
});

test('new workspace: the PC folder must exist, the name must be free', () => {
  assert.equal(checkNewWorkspace({ name: 'p', type: 'general', cwd: dir }, {}).ok, true);
  assert.match(checkNewWorkspace({ name: 'p', type: 'general', cwd: path.join(root, 'nope') }, {}).why, /does not exist/);
  assert.match(checkNewWorkspace({ name: 'home', type: 'general', cwd: dir }, { home: {} }).why, /already exists/);
  assert.deepEqual(checkNewWorkspace({ name: 'p', type: 'general', cwd: dir, macCwd: '' }, {}).ws, { type: 'general', cwd: dir });
});

test('hub: an added workspace lands in run/workspaces.json, survives a restart, and config.json is untouched', async () => {
  const cfg = config();
  const before = JSON.stringify(cfg);
  let { hub, c, hello } = await hubAt(cfg);
  assert.deepEqual(hello.workspaces, [{ id: 'home', type: 'general' }]);
  c.send({ t: 'workspace-add', name: 'proj', type: 'bugbounty', cwd: dir, macCwd: '~/proj' });
  const res = await c.waitFor((m) => m.t === 'wsresult');
  assert.deepEqual(res, { t: 'wsresult', action: 'add', ok: true, name: 'proj' });
  const list = await c.waitFor((m) => m.t === 'workspaces');
  assertNoPath(list);
  assert.deepEqual(list.workspaces, [{ id: 'home', type: 'general' }, { id: 'proj', type: 'bugbounty', runtime: true }]);
  assert.equal(JSON.stringify(cfg), before, 'the config object is not changed');
  const saved = JSON.parse(fs.readFileSync(path.join(runDir, RUNTIME_FILE), 'utf8'));
  assert.deepEqual(saved, { version: 1, workspaces: { proj: { type: 'bugbounty', cwd: dir, macCwd: '~/proj' } } });
  // A pane opens in it at once, in its folder.
  c.send({ t: 'spawn', workspace: 'proj', profile: 'sh', cols: 80, rows: 24, req: 1 });
  const sp = await c.waitFor((m) => m.req === 1);
  assert.equal(sp.pane.workspaceType, 'bugbounty');
  assert.equal(ptys.at(-1).opts.cwd, dir);
  // Bad input: clear errors, nothing saved.
  c.send({ t: 'workspace-add', name: 'home', type: 'general', cwd: dir });
  assert.match((await c.waitFor((m) => m.t === 'wsresult')).error, /already exists/);
  c.send({ t: 'workspace-add', name: 'x', type: 'general', cwd: '\\\\evil\\share' });
  assert.match((await c.waitFor((m) => m.t === 'wsresult')).error, /network/);
  c.socket.destroy();
  hub.close();

  ({ hub, c, hello } = await hubAt(config()));
  assertNoPath(hello);
  assert.deepEqual(hello.workspaces, [{ id: 'home', type: 'general' }, { id: 'proj', type: 'bugbounty', runtime: true }]);
  c.socket.destroy();
  hub.close();
});

test('hub: removal only for runtime workspaces without panes; config names win on load', async () => {
  const { hub, c } = await hubAt();
  c.send({ t: 'workspace-remove', name: 'home' });
  assert.match((await c.waitFor((m) => m.t === 'wsresult')).error, /config\.json/);
  c.send({ t: 'spawn', workspace: 'proj', profile: 'sh', cols: 80, rows: 24, req: 2 });
  const pane = (await c.waitFor((m) => m.req === 2)).pane;
  c.send({ t: 'workspace-remove', name: 'proj' });
  assert.match((await c.waitFor((m) => m.t === 'wsresult')).error, /close the 1 pane/);
  c.send({ t: 'close', pane: pane.id });
  await c.waitFor((m) => m.t === 'closed');
  c.send({ t: 'workspace-remove', name: 'proj' });
  assert.equal((await c.waitFor((m) => m.t === 'wsresult')).ok, true);
  assert.deepEqual((await c.waitFor((m) => m.t === 'workspaces')).workspaces, [{ id: 'home', type: 'general' }]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(runDir, RUNTIME_FILE), 'utf8')).workspaces, {});
  c.socket.destroy();
  hub.close();

  fs.writeFileSync(path.join(runDir, RUNTIME_FILE), JSON.stringify({ version: 1, workspaces: {
    home: { type: 'bugbounty', cwd: dir }, ok1: { type: 'general', cwd: dir }, 'Bad Name': { type: 'general', cwd: dir },
    evil: { type: 'general', cwd: dir, macCwd: '~/x; rm -rf ~' },
  } }));
  const logs = [];
  const merged = loadRuntime(runDir, { home: { type: 'general', cwd: '~' } }, (l) => logs.push(l));
  assert.deepEqual(Object.keys(merged), ['ok1']);
  assert.equal(logs.length, 3);
});
