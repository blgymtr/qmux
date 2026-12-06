// The hub keeps one shared layout: sanitizes what clients send, broadcasts it, prunes closed panes.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startHub } from '../src/server.js';
import { interlockCheck, GUARDED } from '../src/interlock.js';
import { addWindow, splitPane, emptyLayout, leaves } from '../public/layout.js';
import { wsConnect } from './wsclient.js';

const win = process.platform === 'win32';
let hub, port, runDir;

before(async () => {
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qmux-layout-'));
  port = 20000 + Math.floor(Math.random() * 20000);
  const config = JSON.parse(fs.readFileSync(new URL('../config.json', import.meta.url), 'utf8'));
  hub = await startHub({ port, open: false, runDir, config });
});

after(() => {
  hub.close();
  fs.rmSync(runDir, { recursive: true, force: true });
});

const connect = () => wsConnect({ port, headers: { Origin: `http://127.0.0.1:${port}`, Cookie: `qmux_${port}=${hub.info.token}` } });

test('hub: layout is shared, sanitized and pruned when a pane closes', { skip: !win }, async () => {
  const a = await connect();
  const b = await connect();
  assert.deepEqual((await a.waitFor((m) => m.t === 'hello')).layout, emptyLayout());
  await b.waitFor((m) => m.t === 'hello');

  const ids = [];
  for (const req of [1, 2]) {
    a.send({ t: 'spawn', profile: 'cmd', cols: 80, rows: 24, req });
    ids.push((await a.waitFor((m) => m.req === req)).pane.id);
  }
  let lay = addWindow(emptyLayout(), { pane: ids[0], workspace: 'home' });
  lay = splitPane(lay, ids[0], ids[1], 'row');
  lay = splitPane(lay, ids[1], 999, 'col'); // 999 does not exist: the hub must drop it
  a.send({ t: 'layout', layout: lay });
  const seen = await b.waitFor((m) => m.t === 'layout');
  assert.deepEqual(leaves(seen.layout.windows[0].root), ids);

  a.send({ t: 'close', pane: ids[1] });
  const pruned = await b.waitFor((m) => m.t === 'layout' && leaves(m.layout.windows[0]?.root).length === 1);
  assert.deepEqual(pruned.layout.windows[0].root, { pane: ids[0] });

  const c = await connect(); // late joiner gets the current layout in hello
  const hello = await c.waitFor((m) => m.t === 'hello');
  assert.deepEqual(hello.layout.windows[0].root, { pane: ids[0] });

  a.send({ t: 'close', pane: ids[0] });
  await b.waitFor((m) => m.t === 'layout' && m.layout.windows.length === 0);
  for (const x of [a, b, c]) x.socket.destroy();
});

// ---------------------------------------------------------------- stage 14: focus memory

test('interlock: layout messages pass the walk; lastWindow / lastActive are ids, lastWorkspace a plain name', () => {
  assert.ok(GUARDED.has('layout'));
  let lay = addWindow(emptyLayout(), { pane: 1, workspace: 'home' });
  lay = splitPane(lay, 1, 2, 'row');
  lay = addWindow(lay, { pane: 3, workspace: 'bb' });
  assert.equal(lay.lastWindow, 1);
  assert.equal(lay.lastWorkspace, 'home');
  assert.equal(lay.windows[0].lastActive, 1);
  assert.equal(interlockCheck({ t: 'layout', layout: lay }).ok, true);
  assert.equal(interlockCheck({ t: 'hello', layout: lay }).ok, true);
  assert.equal(interlockCheck({ t: 'layout', layout: emptyLayout() }).ok, true);
  const bad = [
    { ...lay, lastWindow: 'x' },
    { ...lay, lastWindow: 0 },
    { ...lay, lastWorkspace: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJvbWVyIn0.c2lnbmF0dXJlLXZhbHVl' },
    { ...lay, lastWorkspace: 'w'.repeat(41) },
    { ...lay, windows: [{ ...lay.windows[0], lastActive: -1 }] },
    { ...lay, windows: [{ ...lay.windows[0], token: 'x' }] },
  ];
  for (const l of bad) assert.equal(interlockCheck({ t: 'layout', layout: l }).ok, false, JSON.stringify(l).slice(0, 80));
  assert.equal(interlockCheck({ t: 'layout', layout: lay, extra: 1 }).ok, false, 'a layout message carries the layout only');
  assert.equal(interlockCheck({ t: 'hello', layout: { ...lay, lastWindow: 'x' } }).ok, false);
});

test('hub: last-window / last-pane run on the hub and the layout broadcast carries the focus memory', { skip: !win }, async () => {
  const a = await connect();
  await a.waitFor((m) => m.t === 'hello');
  const ids = [];
  for (const req of [11, 12, 13]) {
    a.send({ t: 'spawn', profile: 'cmd', cols: 80, rows: 24, req });
    ids.push((await a.waitFor((m) => m.req === req)).pane.id);
  }
  let lay = addWindow(emptyLayout(), { pane: ids[0], workspace: 'home' });
  lay = splitPane(lay, ids[0], ids[1], 'row');
  lay = addWindow(lay, { pane: ids[2], workspace: 'home' });
  a.send({ t: 'layout', layout: { ...lay, lastWindow: 999 } });
  const seen = await a.waitFor((m) => m.t === 'layout' && m.layout.windows.length === 2);
  assert.equal(seen.layout.lastWindow, undefined, 'a window that does not exist is dropped');
  a.send({ t: 'layout', layout: lay });
  const kept = await a.waitFor((m) => m.t === 'layout' && m.layout.lastWindow !== undefined);
  assert.equal(kept.layout.lastWindow, lay.windows[0].id);
  a.send({ t: 'cmd', line: 'last-window', req: 21 });
  assert.equal((await a.waitFor((m) => m.t === 'cmd-result' && m.req === 21)).ok, true);
  const back = await a.waitFor((m) => m.t === 'layout' && m.layout.current === lay.windows[0].id);
  assert.equal(back.layout.lastWindow, lay.windows[1].id);
  a.send({ t: 'cmd', line: 'last-pane', req: 22 });
  assert.equal((await a.waitFor((m) => m.t === 'cmd-result' && m.req === 22)).ok, true);
  const pane = await a.waitFor((m) => m.t === 'layout' && m.layout.windows[0].active === ids[0]);
  assert.equal(pane.layout.windows[0].lastActive, ids[1]);
  for (const id of ids) a.send({ t: 'close', pane: id });
  await a.waitFor((m) => m.t === 'layout' && m.layout.windows.length === 0);
  a.socket.destroy();
});
