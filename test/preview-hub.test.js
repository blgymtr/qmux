// Stage 11 choose-tree against a real hub (fake PTYs): the `preview` message answers a pane's
// screen as masked text, refuses unknown panes and is rate-limited; choose-tree over `cmd`
// carries the action the browser opens the overlay for.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { startHub } from '../src/server.js';
import { interlockCheck, unmasked } from '../src/interlock.js';
import { PREVIEW_GAP_MS } from '../src/capture.js';
import { addWindow, emptyLayout } from '../public/layout.js';
import { wsConnect } from './wsclient.js';

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJvbWVyIn0.c2lnbmF0dXJlLXZhbHVl';
const AWS = 'AKIAABCDEFGHIJKLMNOP';
let root, hub, port, c;
const ptys = [];
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

class FakePty extends EventEmitter {
  constructor(o) { super(); this.opts = o; }
  write() {}
  resize() {}
  kill() { setImmediate(() => this.emit('exit', 1)); }
}

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'qmux-s11tree-'));
  port = 20000 + Math.floor(Math.random() * 20000);
  hub = await startHub({
    port, open: false, runDir: path.join(root, 'run'), env: {}, log: () => {},
    config: {
      port, prefix: 'C-b', defaultProfile: 'sh', defaultWorkspace: 'home', probes: false, burp: false,
      profiles: { sh: { host: 'pc', label: 'sh', command: 'x' } },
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

let req = 100;
async function preview(pane) {
  const r = ++req;
  c.send({ t: 'preview', pane, req: r });
  return c.waitFor((m) => m.t === 'preview' && m.req === r);
}

test('preview: unknown panes are refused', async () => {
  for (const pane of [999, '1', null, 1.5, -1]) {
    const m = await preview(pane);
    assert.equal(m.ok, false, String(pane));
    assert.equal(m.error, 'no such pane');
    assert.equal(m.text, undefined);
  }
});

test('preview: the screen as masked text, rate-limited per client', async () => {
  c.send({ t: 'spawn', req: 1, profile: 'sh', workspace: 'home', cols: 80, rows: 12 });
  const id = (await c.waitFor((m) => m.t === 'spawned' && m.req === 1)).pane.id;
  for (let i = 0; i < 30; i++) ptys[0].emit('data', Buffer.from(`old line ${i}\r\n`));
  ptys[0].emit('data', Buffer.from(`$ curl -H "Authorization: Bearer ${JWT}" https://x\r\nAuthorization: Bearer ${JWT}\r\naws key ${AWS}\r\nvisible tail\r\n`));
  await pause(PREVIEW_GAP_MS + 20);
  const m = await preview(id);
  assert.equal(m.ok, true, m.error);
  assert.equal(m.pane, id);
  assert.equal(m.cols, 80);
  assert.equal(m.rows, 12);
  assert.match(m.text, /visible tail/);
  assert.match(m.text, /Authorization: Bearer \*\*\*\*/);
  assert.ok(!m.text.includes(JWT) && !m.text.includes(AWS), m.text);
  assert.ok(!m.text.includes('old line 0'), 'screen rows only, no scrollback');
  assert.ok(m.text.split('\n').length <= 12);
  assert.equal(unmasked(m.text), false);
  assert.equal(interlockCheck(m).ok, true);

  // A second request right away is refused; after the gap it is answered again.
  const fast = await preview(id);
  assert.equal(fast.ok, false);
  assert.equal(fast.limited, true);
  await pause(PREVIEW_GAP_MS + 20);
  assert.equal((await preview(id)).ok, true);
});

test('choose-tree over cmd: the action for the overlay plus the masked tree', async () => {
  // The browser places a spawned pane in a window of its own; do the same here.
  const id = hub.panes.list()[0].id;
  c.send({ t: 'layout', layout: addWindow(emptyLayout(), { pane: id, workspace: 'home' }) });
  await c.waitFor((m) => m.t === 'layout' && m.layout.windows.length === 1);
  c.send({ t: 'cmd', line: 'choose-tree -w', req: 50 });
  const r = await c.waitFor((m) => m.t === 'cmd-result' && m.req === 50);
  assert.equal(r.ok, true);
  assert.equal(r.action, 'choose-tree');
  assert.equal(r.mode, 'w');
  assert.match(r.output, /^home \(general\) - 1 window \(current\)$/m);
  assert.match(r.output, /^ {4}%\d+ \[PC\] /m);
});
