// Split tree, window management and the prefix key handler.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  emptyLayout, addWindow, splitPane, removePane, computeRects, neighbor, setBoundary,
  selectPane, cycleWindow, toggleZoom, leaves, currentWindow, sanitizeLayout, MIN_SIZE,
} from '../public/layout.js';
import { PrefixHandler, parsePrefix } from '../public/keys.js';

const near = (a, b) => Math.abs(a - b) < 1e-9;
const key = (k, mods = {}) => ({ key: k, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, ...mods });

function grid() {
  // 1 | 2      split 1 right -> 2, split 2 down -> 3
  //   | 3
  let s = addWindow(emptyLayout(), { pane: 1, workspace: 'home' });
  s = splitPane(s, 1, 2, 'row');
  s = splitPane(s, 2, 3, 'col');
  return s;
}

test('layout: split builds a tree and focuses the new pane', () => {
  const s = grid();
  const win = currentWindow(s);
  assert.deepEqual(leaves(win.root), [1, 2, 3]);
  assert.equal(win.active, 3);
  const r = Object.fromEntries(computeRects(win.root).panes.map((p) => [p.pane, p]));
  assert.ok(near(r[1].w, 0.5) && near(r[1].h, 1));
  assert.ok(near(r[2].x, 0.5) && near(r[2].h, 0.5));
  assert.ok(near(r[3].y, 0.5));
});

test('layout: same-direction splits share one level and halve the target', () => {
  let s = addWindow(emptyLayout(), { pane: 1, workspace: 'home' });
  s = splitPane(s, 1, 2, 'row');
  s = splitPane(s, 2, 3, 'row');
  const root = currentWindow(s).root;
  assert.equal(root.children.length, 3);
  assert.deepEqual(root.sizes, [0.5, 0.25, 0.25]);
});

test('layout: operations never mutate their input', () => {
  const s = grid();
  const before = JSON.stringify(s);
  splitPane(s, 1, 9, 'col');
  removePane(s, 2);
  toggleZoom(s, s.current);
  setBoundary(s, s.current, [], 0, 0.3);
  assert.equal(JSON.stringify(s), before);
});

test('layout: arrow navigation finds the adjacent pane', () => {
  const s = grid();
  const w = s.current;
  assert.equal(neighbor(s, w, 1, 'right'), 2); // top neighbour wins the tie by overlap order
  assert.equal(neighbor(s, w, 3, 'left'), 1);
  assert.equal(neighbor(s, w, 3, 'up'), 2);
  assert.equal(neighbor(s, w, 2, 'down'), 3);
  assert.equal(neighbor(s, w, 1, 'left'), null);
  assert.equal(neighbor(s, w, 2, 'up'), null);
});

test('layout: removing panes collapses splits and refocuses the nearest pane', () => {
  let s = grid();
  s = removePane(s, 3);
  let win = currentWindow(s);
  assert.deepEqual(leaves(win.root), [1, 2]);
  assert.equal(win.active, 2);
  assert.deepEqual(win.root.sizes, [0.5, 0.5]);
  s = removePane(s, 2);
  win = currentWindow(s);
  assert.deepEqual(win.root, { pane: 1 });
  s = removePane(s, 1);
  assert.equal(s.windows.length, 0);
  assert.equal(s.current, null);
});

test('layout: gutter drag moves one boundary and respects the minimum size', () => {
  const s = grid();
  const { gutters } = computeRects(currentWindow(s).root);
  const g = gutters.find((x) => x.dir === 'row');
  let t = setBoundary(s, s.current, g.path, g.index, 0.3);
  assert.ok(near(currentWindow(t).root.sizes[0], 0.3));
  t = setBoundary(s, s.current, g.path, g.index, 0.999);
  assert.ok(near(currentWindow(t).root.sizes[1], MIN_SIZE));
  const sum = currentWindow(t).root.sizes.reduce((a, b) => a + b, 0);
  assert.ok(near(sum, 1));
});

test('layout: windows cycle, zoom toggles, select focuses across windows', () => {
  let s = grid();
  const first = s.current;
  s = addWindow(s, { pane: 4, workspace: 'bugbounty' });
  const second = s.current;
  assert.notEqual(first, second);
  assert.equal(cycleWindow(s, 1).current, first);
  assert.equal(cycleWindow(s, -1).current, first);
  assert.equal(toggleZoom(s, second), s, 'single pane window does not zoom');
  const z = toggleZoom(s, first);
  assert.equal(z.windows[0].zoom, true);
  const picked = selectPane(z, 2);
  assert.equal(picked.current, first);
  assert.equal(picked.windows[0].active, 2);
  assert.equal(picked.windows[0].zoom, false);
});

test('layout: sanitize drops dead or duplicate panes and bad shapes', () => {
  const raw = {
    current: 7,
    nextId: 3,
    windows: [
      { id: 1, name: 'a'.repeat(200), workspace: 'home', active: 99, zoom: true,
        root: { dir: 'row', sizes: [1, 'x', 3], children: [{ pane: 1 }, { pane: 2 }, { pane: 99 }] } },
      { id: 2, workspace: 'home', root: { pane: 1 } },               // duplicate pane -> window dropped
      { id: 3, workspace: 'home', root: { dir: 'diag', children: [] } },
      { id: 1, workspace: 'home', root: { pane: 5 } },               // duplicate window id
      'junk',
    ],
  };
  const s = sanitizeLayout(raw, new Set([1, 2, 5]));
  assert.equal(s.windows.length, 1);
  const w = s.windows[0];
  assert.equal(w.name.length, 60);
  assert.deepEqual(leaves(w.root), [1, 2]);
  assert.ok(near(w.root.sizes[0] + w.root.sizes[1], 1));
  assert.equal(w.active, 1);
  assert.equal(s.current, 1);
  assert.equal(s.nextId, 3);
  assert.deepEqual(sanitizeLayout(null), emptyLayout());
  assert.deepEqual(sanitizeLayout({ windows: 'x' }), emptyLayout());
});

test('keys: prefix then command; other keys pass through', () => {
  const h = new PrefixHandler('C-b');
  assert.equal(h.keydown(key('a')), null);
  assert.deepEqual(h.keydown(key('b', { ctrlKey: true })), { cmd: 'prefix' });
  assert.deepEqual(h.keydown(key('Shift', { shiftKey: true })), { cmd: 'wait' });
  assert.deepEqual(h.keydown(key('%', { shiftKey: true })), { cmd: 'split-row' });
  assert.equal(h.keydown(key('%')), null, 'disarmed after one command');
  h.keydown(key('b', { ctrlKey: true }));
  assert.deepEqual(h.keydown(key('"')), { cmd: 'split-col' });
  for (const [k, cmd] of [['ArrowLeft', 'select-left'], ['z', 'zoom'], ['x', 'kill-pane'], ['c', 'new-window'],
    ['n', 'next-window'], ['p', 'prev-window'], ['d', 'detach'], ['/', 'search'], ['[', 'copy-mode'], ['q', 'display-panes'], ['f', 'find-window'], ['y', 'cancel']]) {
    h.keydown(key('b', { ctrlKey: true }));
    assert.equal(h.keydown(key(k)).cmd, cmd, k);
  }
  h.keydown(key('b', { ctrlKey: true }));
  assert.deepEqual(h.keydown(key('3')), { cmd: 'select-window', index: 3 });
});

test('keys: prefix twice sends the real control byte', () => {
  const h = new PrefixHandler('C-b');
  h.keydown(key('b', { ctrlKey: true }));
  assert.deepEqual(h.keydown(key('b', { ctrlKey: true })), { cmd: 'send-prefix', data: '\x02' });
  const a = new PrefixHandler('C-a');
  a.keydown(key('a', { ctrlKey: true }));
  assert.equal(a.keydown(key('a', { ctrlKey: true })).data, '\x01');
  assert.equal(new PrefixHandler('C-b').keydown(key('b', { ctrlKey: true, altKey: true })), null, 'AltGr is not the prefix');
  assert.throws(() => parsePrefix('M-x'), /unsupported prefix/);
});
