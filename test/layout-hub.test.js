// The hub keeps one shared layout: sanitizes what clients send, broadcasts it, prunes closed panes.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startHub } from '../src/server.js';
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
