// Stage 10 layout operations: select-layout, next-layout, swap-pane, rotate-window, resize-pane,
// break-pane, join-pane and split-window -p. Pure functions, no hub.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as L from '../public/layout.js';

function win3() {
  let s = L.addWindow(L.emptyLayout(), { pane: 1, workspace: 'home' });
  s = L.splitPane(s, 1, 2, 'row');
  s = L.splitPane(s, 2, 3, 'col');
  return s;
}
const ids = (s, i = 0) => L.leaves(s.windows[i].root);
const sum = (a) => a.reduce((x, y) => x + y, 0);

test('select-layout builds every preset from the panes in order', () => {
  const s = win3();
  const w = s.windows[0].id;
  const eh = L.selectLayout(s, w, 'even-horizontal').windows[0];
  assert.equal(eh.root.dir, 'row');
  assert.deepEqual(L.leaves(eh.root), [1, 2, 3]);
  assert.equal(eh.layout, 'even-horizontal');
  assert.equal(L.selectLayout(s, w, 'even-vertical').windows[0].root.dir, 'col');
  const mh = L.selectLayout(s, w, 'main-horizontal').windows[0].root;
  assert.equal(mh.dir, 'col');
  assert.deepEqual(mh.children[0], { pane: 1 });
  assert.equal(mh.children[1].dir, 'row');
  const mv = L.selectLayout(s, w, 'main-vertical').windows[0].root;
  assert.equal(mv.dir, 'row');
  assert.equal(mv.children[1].dir, 'col');
  let t = L.emptyLayout();
  t = L.addWindow(t, { pane: 1, workspace: 'home' });
  for (let p = 2; p <= 5; p++) t = L.splitPane(t, p - 1, p, 'row');
  const tiled = L.selectLayout(t, t.windows[0].id, 'tiled').windows[0].root;
  assert.equal(tiled.dir, 'col');
  assert.deepEqual(tiled.children.map((r) => L.leaves(r).length), [3, 2]);
  for (const name of L.LAYOUTS) {
    const r = L.computeRects(L.selectLayout(t, t.windows[0].id, name).windows[0].root).panes;
    assert.ok(Math.abs(sum(r.map((x) => x.w * x.h)) - 1) < 1e-9, `${name} fills the window`);
  }
  assert.throws(() => L.selectLayout(s, w, 'spiral'), /unknown layout/);
  assert.equal(s.windows[0].layout, undefined, 'the input state is untouched');
});

test('next-layout (Ctrl+B Space) cycles through the presets and wraps', () => {
  let s = win3();
  const w = s.windows[0].id;
  const seen = [];
  for (let i = 0; i < L.LAYOUTS.length + 1; i++) { s = L.nextLayout(s, w); seen.push(s.windows[0].layout); }
  assert.deepEqual(seen, [...L.LAYOUTS, L.LAYOUTS[0]]);
  assert.equal(L.nextLayout(win3(), w, -1).windows[0].layout, 'tiled');
  assert.equal(L.sanitizeLayout(s).windows[0].layout, L.LAYOUTS[0], 'the layout name survives sanitize');
  assert.equal(L.sanitizeLayout({ ...s, windows: [{ ...s.windows[0], layout: 'evil' }] }).windows[0].layout, undefined);
});

test('swap-pane swaps places; -U / -D neighbours wrap around', () => {
  const s = win3();
  assert.deepEqual(ids(L.swapPanes(s, 1, 3)), [3, 2, 1]);
  assert.equal(L.swapPanes(s, 1, 3).windows[0].active, 3, 'the active pane keeps focus');
  assert.equal(L.siblingPane(s, 1, -1), 3);
  assert.equal(L.siblingPane(s, 3, 1), 1);
  assert.equal(L.siblingPane(s, 2, 1), 3);
  let two = L.addWindow(s, { pane: 9, workspace: 'home' });
  two = L.selectPane(two, 3);
  const x = L.swapPanes(two, 3, 9);
  assert.deepEqual(ids(x, 0), [1, 2, 9]);
  assert.deepEqual(ids(x, 1), [3]);
  assert.equal(x.windows[0].active, 9, 'focus stays on the place, now pane 9');
  assert.throws(() => L.swapPanes(s, 1, 42), /not in any window/);
});

test('rotate-window moves every pane one place up or down', () => {
  const s = win3();
  const w = s.windows[0].id;
  assert.deepEqual(ids(L.rotateWindow(s, w, -1)), [2, 3, 1]);
  assert.deepEqual(ids(L.rotateWindow(s, w, 1)), [3, 1, 2]);
  assert.deepEqual(ids(L.rotateWindow(L.rotateWindow(s, w, 1), w, -1)), [1, 2, 3]);
});

test('resize-pane moves the right edge, or the left one for the last pane', () => {
  const s = win3();
  const r = L.resizePane(s, 1, 'R', 0.1).windows[0].root;
  assert.ok(Math.abs(r.sizes[0] - 0.6) < 1e-9);
  const l = L.resizePane(s, 2, 'L', 0.1).windows[0].root;
  assert.ok(Math.abs(l.sizes[0] - 0.4) < 1e-9, 'pane 2 has no right neighbour: its left edge moves');
  const d = L.resizePane(s, 2, 'D', 0.2).windows[0].root.children[1];
  assert.ok(Math.abs(d.sizes[0] - 0.7) < 1e-9);
  const big = L.resizePane(s, 1, 'R', 5).windows[0].root;
  assert.ok(big.sizes[1] >= L.MIN_SIZE - 1e-9, 'never below the minimum');
  assert.throws(() => L.resizePane(s, 1, 'U', 0.1), /no upper or lower neighbour/);
});

test('break-pane and join-pane move panes between windows', () => {
  const s = win3();
  const b = L.breakPane(s, 2, { name: 'logs' });
  assert.deepEqual(ids(b, 0), [1, 3]);
  assert.deepEqual(ids(b, 1), [2]);
  assert.equal(b.windows[1].name, 'logs');
  assert.equal(b.windows[1].workspace, 'home');
  assert.equal(b.current, b.windows[1].id);
  assert.throws(() => L.breakPane(b, 2), /only pane/);
  const j = L.joinPane(b, 2, 1, 'col');
  assert.equal(j.windows.length, 1, 'the emptied window disappears');
  assert.deepEqual(ids(j), [1, 2, 3]);
  const other = L.addWindow(b, { pane: 7, workspace: 'bugbounty' });
  assert.throws(() => L.joinPane(other, 7, 1, 'row'), /workspace/);
  assert.throws(() => L.joinPane(b, 1, 1, 'row'), /same pane/);
});

test('split-window -p gives the new pane its share', () => {
  const s = L.splitPane(L.addWindow(L.emptyLayout(), { pane: 1, workspace: 'home' }), 1, 2, 'row', 0.3);
  assert.deepEqual(s.windows[0].root.sizes.map((x) => Math.round(x * 100)), [70, 30]);
  const t = L.splitPane(s, 2, 3, 'row', 0.5);
  assert.ok(Math.abs(sum(t.windows[0].root.sizes) - 1) < 1e-9);
  assert.deepEqual(t.windows[0].root.sizes.map((x) => Math.round(x * 100)), [70, 15, 15]);
});
