// Stage 14.2: pinned pane titles (select-pane -T) and clear-history. The interlock rules for the new
// message and pane-info field, and the whole path through a real hub (cmd.exe panes on Windows).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startHub } from '../src/server.js';
import { interlockCheck, GUARDED, CLEAR_HISTORY_KEYS } from '../src/interlock.js';
import { wsConnect } from './wsclient.js';

const win = process.platform === 'win32';
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJvbWVyIn0.c2lnbmF0dXJlLXZhbHVl';
const info = (extra = {}) => ({ id: 3, host: 'pc', workspace: 'home', workspaceType: 'general', profile: 'cmd', title: 'cmd', state: 'idle', cols: 80, rows: 24, pid: 1, exitCode: null, ...extra });

// ---------------------------------------------------------------- interlock

test('interlock: clear-history is exactly { t, pane } with a pane id', () => {
  assert.ok(GUARDED.has('clear-history'));
  assert.deepEqual(CLEAR_HISTORY_KEYS, ['t', 'pane']);
  assert.equal(interlockCheck({ t: 'clear-history', pane: 4 }).ok, true);
  for (const bad of [
    { t: 'clear-history', pane: 4, req: 1 },
    { t: 'clear-history', pane: 4, text: 'old lines' },
    { t: 'clear-history', pane: 4, lines: 5000 },
    { t: 'clear-history' },
    { t: 'clear-history', pane: 0 },
    { t: 'clear-history', pane: '4' },
    { t: 'clear-history', pane: 1.5 },
    { t: 'clear-history', pane: null },
  ]) {
    assert.equal(interlockCheck(bad).ok, false, JSON.stringify(bad));
  }
});

test('interlock: pane infos - customTitle is true or false, a title is masked text', () => {
  for (const t of ['pane', 'panes', 'spawned']) assert.ok(GUARDED.has(t), t);
  for (const ok of [info(), info({ customTitle: true, title: 'build box' }), info({ customTitle: false })]) {
    assert.equal(interlockCheck({ t: 'pane', pane: ok }).ok, true);
    assert.equal(interlockCheck({ t: 'spawned', req: 1, pane: ok }).ok, true);
    assert.equal(interlockCheck({ t: 'panes', req: 1, panes: [ok] }).ok, true);
    assert.equal(interlockCheck({ t: 'hello', panes: [ok], layout: { windows: [] } }).ok, true);
  }
  for (const bad of [
    info({ customTitle: 'yes' }),
    info({ customTitle: 1 }),
    info({ customTitle: null }),
    info({ title: `deploy ${JWT}` }),
    info({ title: 'Authorization: Bearer abc.def' }),
    info({ title: '-----BEGIN RSA PRIVATE KEY-----' }),
    info({ title: 'x'.repeat(401) }),
    info({ title: 7 }),
    info({ id: 0 }),
    info({ token: 'x' }),
  ]) {
    assert.equal(interlockCheck({ t: 'pane', pane: bad }).ok, false, JSON.stringify(bad).slice(0, 80));
    assert.equal(interlockCheck({ t: 'hello', panes: [info({ id: 1 }), bad] }).ok, false);
    assert.equal(interlockCheck({ t: 'panes', panes: [bad] }).ok, false);
  }
  assert.equal(interlockCheck({ t: 'panes', panes: 'x' }).ok, false);
  assert.equal(interlockCheck({ t: 'pane', pane: 3 }).ok, false, 'a pane message carries an info object');
});

// ---------------------------------------------------------------- the hub

let hub, port, runDir;

before(async () => {
  if (!win) return;
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qmux-titles-'));
  port = 20000 + Math.floor(Math.random() * 20000);
  const config = JSON.parse(fs.readFileSync(new URL('../config.json', import.meta.url), 'utf8'));
  hub = await startHub({ port, open: false, runDir, config });
});

after(() => {
  if (!hub) return;
  hub.close();
  fs.rmSync(runDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

const connect = () => wsConnect({ port, headers: { Origin: `http://127.0.0.1:${port}`, Cookie: `qmux_${port}=${hub.info.token}` } });
let req = 100;
async function cmd(c, line) {
  const r = ++req;
  c.send({ t: 'cmd', line, req: r });
  return c.waitFor((m) => m.t === 'cmd-result' && m.req === r);
}
const captured = async (c, id) => (await cmd(c, `capture-pane -p -S - -t ${id}`)).output;

test('hub: select-pane -T pins a title for every page, OSC titles do not replace it, -T "" unpins', { skip: !win }, async () => {
  const a = await connect();
  const b = await connect();
  await a.waitFor((m) => m.t === 'hello');
  await b.waitFor((m) => m.t === 'hello');
  a.send({ t: 'spawn', profile: 'cmd', cols: 80, rows: 24, req: 1 });
  const { pane } = await a.waitFor((m) => m.t === 'spawned' && m.req === 1);

  let r = await cmd(a, `select-pane -t ${pane.id} -T "build box"`);
  assert.equal(r.ok, true, r.error);
  const seen = await b.waitFor((m) => m.t === 'pane' && m.pane.id === pane.id && m.pane.customTitle === true);
  assert.equal(seen.pane.title, 'build box');

  // cmd.exe sets its own title with `title`; the pinned one stays.
  a.send({ t: 'input', pane: pane.id, data: 'title shell-own-title\r' });
  const deadline = Date.now() + 10_000;
  while (hub.panes.get(pane.id).oscTitle !== 'shell-own-title') {
    assert.ok(Date.now() < deadline, 'cmd.exe never set its title');
    await new Promise((res) => setTimeout(res, 100));
  }
  assert.equal(hub.panes.get(pane.id).info.title, 'build box');
  const c = await connect(); // a late page gets the pinned title in hello
  const hello = await c.waitFor((m) => m.t === 'hello');
  const mine = hello.panes.find((p) => p.id === pane.id);
  assert.equal(mine.title, 'build box');
  assert.equal(mine.customTitle, true);

  // A secret in a pinned title is masked before it reaches any page.
  r = await cmd(a, `select-pane -t ${pane.id} -T "deploy ${JWT}"`);
  assert.equal(r.ok, true);
  const masked = await b.waitFor((m) => m.t === 'pane' && m.pane.id === pane.id && m.pane.title.startsWith('deploy'));
  assert.equal(masked.pane.title, 'deploy ****');

  r = await cmd(a, `select-pane -t ${pane.id} -T ''`);
  assert.equal(r.ok, true);
  assert.match(r.output, /title follows the shell again/);
  // Earlier updates (before the pin) also lack customTitle: wait for the one with the shell's title.
  const back = await b.waitFor((m) => m.t === 'pane' && m.pane.id === pane.id && m.pane.customTitle === undefined && m.pane.title === 'shell-own-title');
  assert.equal(hub.panes.get(pane.id).info.title, 'shell-own-title', 'the shell title set meanwhile comes back');
  assert.equal(back.pane.customTitle, undefined);

  a.send({ t: 'close', pane: pane.id });
  await a.waitFor((m) => m.t === 'closed' && m.pane === pane.id);
  for (const x of [a, b, c]) x.socket.destroy();
});

test('hub: clear-history drops the history for capture-pane and reconnects, and tells every page', { skip: !win }, async () => {
  const a = await connect();
  const b = await connect();
  await a.waitFor((m) => m.t === 'hello');
  await b.waitFor((m) => m.t === 'hello');
  a.send({ t: 'spawn', profile: 'cmd', cols: 80, rows: 12, req: 2 });
  const { pane } = await a.waitFor((m) => m.t === 'spawned' && m.req === 2);
  a.send({ t: 'input', pane: pane.id, data: 'for /L %i in (1,1,60) do @echo hist-%i\r' });
  const deadline = Date.now() + 10_000;
  while (!/^hist-60\s*$/m.test(await captured(a, pane.id))) {
    assert.ok(Date.now() < deadline, 'the loop output never arrived');
    await new Promise((res) => setTimeout(res, 150));
  }
  assert.match(await captured(a, pane.id), /\bhist-5\b/, 'old lines are in the history before');

  const r = await cmd(a, `clear-history -t ${pane.id}`);
  assert.equal(r.ok, true, r.error);
  assert.equal(r.output, `pane %${pane.id}: history cleared`);
  for (const x of [a, b]) {
    const m = await x.waitFor((msg) => msg.t === 'clear-history');
    assert.deepEqual(m, { t: 'clear-history', pane: pane.id }, 'exactly t and pane');
  }
  const after = await captured(a, pane.id);
  assert.doesNotMatch(after, /\bhist-5\b/);
  assert.match(after, /\bhist-60\b/, 'the visible screen stays');
  const found = await cmd(a, 'find-window -C hist-5');
  assert.ok(!(found.matches || []).some((m) => /\bhist-5\b/.test(m.text)));

  const c = await connect(); // a reconnecting page gets the screen without the old lines
  await c.waitFor((m) => m.t === 'hello');
  const shot = await c.waitFor((m) => m.t === 'snapshot' && m.pane === pane.id);
  assert.doesNotMatch(shot.data, /\bhist-5\b/);
  assert.match(shot.data, /\bhist-60\b/);

  assert.match((await cmd(a, 'clearhist -t 9999')).error, /no pane 9999/);
  a.send({ t: 'close', pane: pane.id });
  await a.waitFor((m) => m.t === 'closed' && m.pane === pane.id);
  for (const x of [a, b, c]) x.socket.destroy();
});
