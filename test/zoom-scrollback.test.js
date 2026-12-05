// Regression: zooming a pane (rows 23 -> 48 -> 23) must not lose scrollback lines.
// ConPTY answers a taller size by repainting its own view from the top (CSI H ...). A terminal that
// pulled scrollback lines into the view while growing would have them overwritten by that repaint.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Screen, windowsPtyInfo } from '../src/screen.js';
import { PaneManager } from '../src/panes.js';

const win = process.platform === 'win32';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const snap = (s) => new Promise((r) => s.snapshot(r));
const missing = (text, n) => {
  const seen = new Set([...text.matchAll(/line (\d+) qmux/g)].map((m) => Number(m[1])));
  const out = [];
  for (let i = 1; i <= n; i++) if (!seen.has(i)) out.push(i);
  return out;
};

// What ConPTY sends after growing to 48 rows when lines 40..60 and a prompt were on screen.
function conptyRepaint(rows) {
  let s = '\x1b[?25l\x1b[8;' + rows + ';46t\x1b[H';
  for (let i = 40; i <= 60; i++) s += `line ${i} qmux\x1b[K\r\n`;
  s += '\x1b[K\r\nC:\\>\x1b[K\r\n';
  return s;
}

async function zoomOnce(opts) {
  const s = new Screen(46, 23, () => {}, opts);
  for (let i = 1; i <= 60; i++) s.write(`line ${i} qmux\r\n`);
  s.write('\r\nC:\\>'); // cmd prints a blank line before its prompt
  s.resize(46, 48);
  s.write(conptyRepaint(48));
  s.resize(46, 23);
  const shot = await snap(s);
  s.dispose();
  return missing(shot.data, 60);
}

test('windowsPtyInfo: conpty with the build number on Windows, nothing elsewhere', () => {
  assert.deepEqual(windowsPtyInfo('win32', '10.0.26300'), { backend: 'conpty', buildNumber: 26300 });
  assert.deepEqual(windowsPtyInfo('win32', 'odd'), { backend: 'conpty' });
  assert.equal(windowsPtyInfo('darwin', '24.0.0'), null);
  assert.equal(windowsPtyInfo('linux', '6.1.0'), null);
});

test('zoom: a ConPTY repaint after growing keeps every line when windowsPty is set', async () => {
  assert.deepEqual(await zoomOnce({ windowsPty: { backend: 'conpty', buildNumber: 26300 } }), []);
});

test('zoom: without windowsPty the same repaint loses the lines pulled into view (documents the cause)', async () => {
  const lost = await zoomOnce({ windowsPty: null });
  assert.ok(lost.length >= 20, `expected the repaint to overwrite pulled-in lines, lost ${lost.length}`);
});

test('zoom: real ConPTY pane keeps all 60 lines through 23 -> 48 -> 23', { skip: !win }, async () => {
  const pm = new PaneManager({
    profiles: { cmd: { host: 'pc', command: 'cmd.exe /d' } },
    workspaces: { w: { type: 'general', cwd: 'C:/' } },
  });
  let text = '';
  pm.on('output', (id, d) => { text += d.toString('utf8'); });
  try {
    const info = pm.spawn({ profile: 'cmd', workspace: 'w', cols: 46, rows: 23 });
    for (let t = 0; t < 100 && !/>\s*$/.test(text); t++) await wait(100);
    pm.input(info.id, 'for /l %i in (1,1,60) do @echo line %i qmux\r');
    for (let t = 0; t < 100 && !/line 60 qmux/.test(text); t++) await wait(100);
    await wait(500);
    pm.resize(info.id, 46, 48);
    await wait(1000);
    pm.resize(info.id, 46, 23);
    await wait(1000);
    const shot = await new Promise((r) => pm.snapshot(info.id, r));
    assert.deepEqual(missing(shot.data, 60), []);
  } finally {
    pm.killAll();
  }
});
