// Split tree, window management and the prefix key handler.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  emptyLayout, addWindow, splitPane, removePane, computeRects, neighbor, setBoundary,
  selectPane, cycleWindow, toggleZoom, leaves, currentWindow, sanitizeLayout, MIN_SIZE,
} from '../public/layout.js';
import * as L from '../public/layout.js';
import { PrefixHandler, parsePrefix, KEY_HELP, DEFAULT_LINES, popupCommand } from '../public/keys.js';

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

// ---------------------------------------------------------------- stage 14: last window / pane

// Window @1 (home) = panes 1 | 2, window @2 (home) = pane 3, window @3 (bb) = pane 4. @1 current.
function three() {
  let s = L.addWindow(L.emptyLayout(), { pane: 1, workspace: 'home' });
  s = L.splitPane(s, 1, 2, 'row');
  s = L.addWindow(s, { pane: 3, workspace: 'home' });
  s = L.addWindow(s, { pane: 4, workspace: 'bb' });
  return L.selectWindow(s, 1);
}

test('layout: every change of focus records lastWindow, lastWorkspace and lastActive', () => {
  let s = L.addWindow(L.emptyLayout(), { pane: 1, workspace: 'home' });
  assert.equal(s.lastWindow, undefined, 'the first window has no last window');
  s = L.splitPane(s, 1, 2, 'row');
  assert.equal(s.windows[0].active, 2);
  assert.equal(s.windows[0].lastActive, 1, 'a split remembers the pane it left');
  s = L.selectPane(s, 1);
  assert.equal(s.windows[0].lastActive, 2);
  s = L.addWindow(s, { pane: 3, workspace: 'home' });
  assert.equal(s.lastWindow, 1, 'new-window remembers the window it left');
  assert.equal(s.lastWorkspace, undefined, 'same workspace: no last workspace');
  s = L.addWindow(s, { pane: 4, workspace: 'bb' });
  assert.equal(s.lastWindow, 2);
  assert.equal(s.lastWorkspace, 'home', 'a window in another workspace remembers the workspace');
  s = L.cycleWindow(s, 1);
  assert.equal(s.current, 1);
  assert.equal(s.lastWindow, 3);
  assert.equal(s.lastWorkspace, 'bb');
  const same = L.selectWindow(s, 1);
  assert.equal(same.lastWindow, 3, 'selecting the current window changes nothing');
  const z = L.zoomPane(s, 2);
  assert.equal(z.windows[0].active, 2);
  assert.equal(z.windows[0].lastActive, 1, 'zooming in on another pane makes it active: the old one is the last');
});

test('layout: lastWindow and lastPane toggle; the same state comes back when there is none', () => {
  const s = three();
  assert.equal(s.lastWindow, 3);
  const a = L.lastWindow(s);
  assert.equal(a.current, 3);
  assert.equal(a.lastWindow, 1);
  assert.equal(L.lastWindow(a).current, 1, 'twice is back');
  const fresh = L.addWindow(L.emptyLayout(), { pane: 1, workspace: 'home' });
  assert.equal(L.lastWindow(fresh), fresh);
  const p = L.lastPane(s, 1);
  assert.equal(p.windows[0].active, 1);
  assert.equal(p.windows[0].lastActive, 2);
  assert.equal(p.current, 1);
  assert.equal(L.lastPane(L.lastPane(s, 1), 1).windows[0].active, 2);
  assert.equal(L.lastPane(s, 2), s, 'a window with one pane has no last pane');
  assert.equal(L.lastPane(s, 99), s);
  const zoomed = L.lastPane(L.toggleZoom(s, 1), 1);
  assert.equal(zoomed.windows[0].zoom, false, 'last-pane leaves zoom like select-pane');
  // The other window's last pane, without changing the current window.
  let t = L.splitPane(s, 3, 5, 'col');
  t = L.selectWindow(t, 1);
  const q = L.lastPane(t, 2);
  assert.equal(q.current, 1);
  assert.equal(L.findWindow(q, 2).active, 3);
});

test('layout: removePane, keepFocus and sanitizeLayout keep the last fields consistent', () => {
  const s = three();
  // The last pane closes: it is forgotten.
  const r = L.removePane(s, 1);
  assert.equal(r.windows[0].lastActive, undefined);
  // The last window closes: it is forgotten; so is a workspace without windows.
  const gone = L.removePane(s, 4);
  assert.equal(gone.lastWindow, undefined);
  assert.equal(gone.lastWorkspace, undefined);
  // The current window closes: like tmux, the last window becomes current (not the neighbour), and
  // a lastWindow equal to the current window is dropped.
  const c = L.removePane(L.selectWindow(three(), 2), 3);
  assert.equal(c.current, 1, 'the last window, like tmux');
  assert.equal(c.lastWindow, undefined);
  assert.equal(c.lastWorkspace, 'bb', 'the last workspace still has windows');
  // Without a last window: the neighbour at the closed window's index, as before.
  const noLast = { ...L.selectWindow(three(), 2) };
  delete noLast.lastWindow;
  const n = L.removePane(noLast, 3);
  assert.equal(n.current, 3, 'the neighbour when there is no last window');
  // A last window that is no longer open is not followed: the neighbour again.
  const stale = { ...L.selectWindow(three(), 2), lastWindow: 99 };
  assert.equal(L.removePane(stale, 3).current, 3);
  // The last window at the end of the list: focus goes back there, not to the neighbour before it.
  let e = L.selectWindow(L.selectWindow(three(), 3), 2);
  assert.equal(e.lastWindow, 3);
  e = L.removePane(e, 3);
  assert.equal(e.current, 3);
  // A window that is not current closes: the current window and its last window do not change.
  const other = L.removePane(L.selectWindow(three(), 2), 4);
  assert.equal(other.current, 2);
  assert.equal(other.lastWindow, 1);
  // -d: the focus and its memory stay as they were.
  const before = three();
  const added = L.addWindow(before, { pane: 9, workspace: 'bb' });
  assert.equal(added.lastWindow, 1);
  const kept = L.keepFocus(before, added);
  assert.equal(kept.current, 1);
  assert.equal(kept.lastWindow, before.lastWindow);
  assert.equal(kept.lastWorkspace, before.lastWorkspace);
  const split = L.splitPane(before, 1, 9, 'col');
  assert.equal(split.windows[0].lastActive, 2);
  const keptSplit = L.keepFocus(before, split, [1]);
  assert.equal(keptSplit.windows[0].active, 2);
  assert.equal(keptSplit.windows[0].lastActive, 1);
  // sanitizeLayout keeps good values and drops stale or forged ones.
  const ok = L.sanitizeLayout(before, new Set([1, 2, 3, 4]));
  assert.equal(ok.lastWindow, 3);
  assert.equal(ok.lastWorkspace, 'bb');
  assert.equal(ok.windows[0].lastActive, 1);
  const forged = L.sanitizeLayout({ ...before, lastWindow: 1, lastWorkspace: 'home',
    windows: before.windows.map((w) => ({ ...w, lastActive: w.id === 1 ? 2 : 77 })) }, new Set([1, 2, 3, 4]));
  assert.equal(forged.lastWindow, undefined, 'the current window is never the last');
  assert.equal(forged.lastWorkspace, undefined, 'nor the current workspace');
  assert.equal(forged.windows[0].lastActive, undefined, 'nor the active pane');
  assert.equal(forged.windows[1].lastActive, undefined, 'a pane of another window is dropped');
  const junk = L.sanitizeLayout({ ...before, lastWindow: '3', lastWorkspace: 5 }, new Set([1, 2, 3, 4]));
  assert.equal(junk.lastWindow, undefined);
  assert.equal(junk.lastWorkspace, undefined);
  assert.equal(L.sanitizeLayout({ ...before, lastWindow: 42 }).lastWindow, undefined, 'a window that is not there');
  // A cross-window swap carries the last pane along with the active one.
  const sw = L.swapPanes(three(), 2, 3);
  assert.equal(sw.windows[0].active, 3);
  assert.equal(sw.windows[0].lastActive, 1);
});

test('layout: swapWindows and moveWindow reorder windows; ids, panes and the current window stay', () => {
  const s = three();
  const ids = (x) => x.windows.map((w) => w.id);
  const sw = L.swapWindows(s, 1, 3);
  assert.deepEqual(ids(sw), [3, 2, 1]);
  assert.equal(sw.current, 1);
  assert.deepEqual(L.leaves(L.findWindow(sw, 1).root), [1, 2]);
  assert.equal(L.swapWindows(s, 2, 2), s);
  assert.throws(() => L.swapWindows(s, 1, 9), /no such window/);
  assert.deepEqual(ids(L.moveWindow(s, 1, 2)), [2, 3, 1]);
  assert.deepEqual(ids(L.moveWindow(s, 3, 0)), [3, 1, 2]);
  assert.equal(L.moveWindow(s, 2, 1), s);
  assert.equal(L.moveWindow(s, 1, 2).current, 1);
  assert.throws(() => L.moveWindow(s, 1, 3), /from 0 to 2/);
  assert.throws(() => L.moveWindow(s, 1, -1), /from 0 to 2/);
  assert.throws(() => L.moveWindow(s, 7, 0), /no such window/);
});

test('layout: workspaceOrder and selectWorkspace (switch-client)', () => {
  const s = three();
  assert.deepEqual(L.workspaceOrder(s), ['home', 'bb']);
  assert.deepEqual(L.workspaceOrder(s, ['bb', 'empty', 'home']), ['bb', 'home'], 'the hub order, only workspaces with windows');
  const b = L.selectWorkspace(s, 'bb');
  assert.equal(b.current, 3);
  assert.equal(b.lastWorkspace, 'home');
  assert.equal(L.selectWorkspace(b, 'home').current, 1, 'back to the very window it left (the last window)');
  const viaTwo = L.selectWorkspace(L.selectWindow(L.selectWindow(s, 2), 3), 'home');
  assert.equal(viaTwo.current, 2);
  const noLast = L.selectWorkspace(L.sanitizeLayout({ ...s, current: 3, lastWindow: undefined }), 'home');
  assert.equal(noLast.current, 1, 'without a last window there: the first window of the workspace');
  assert.equal(L.selectWorkspace(s, 'home'), s, 'already there');
  assert.equal(L.selectWorkspace(s, 'nowhere'), s);
});

test('keys (stage 14): , & l ; ! ( ) are bound, listed in KEY_HELP and wait while a popup is open', () => {
  const h = new PrefixHandler('C-b');
  const press = (k) => { h.keydown(key('b', { ctrlKey: true })); return h.keydown(key(k)); };
  assert.deepEqual(press(','), { cmd: 'rename-window' });
  assert.deepEqual(press('&'), { cmd: 'kill-window' });
  assert.deepEqual(press('l'), { cmd: 'run', line: 'last-window' });
  assert.deepEqual(press(';'), { cmd: 'run', line: 'last-pane' });
  assert.deepEqual(press('!'), { cmd: 'run', line: 'break-pane' });
  assert.deepEqual(press('('), { cmd: 'run', line: 'switch-client -p' });
  assert.deepEqual(press(')'), { cmd: 'run', line: 'switch-client -n' });
  for (const k of [',', '&', 'l', ';', '!', '(', ')']) assert.equal(popupCommand(press(k)), 'blocked', k);
  const listed = new Set(KEY_HELP.flatMap(([k]) => k.split(' / ')));
  for (const k of [',', '&', 'l', ';', '!', '(', ')']) assert.ok(listed.has(k), `${k} is in KEY_HELP`);
  // No stage 14 key took an older one.
  for (const [k, cmd] of [['n', 'next-window'], ['p', 'prev-window'], ['x', 'kill-pane'], ['s', 'choose-tree-s'], ['w', 'choose-tree-w'],
    ['q', 'display-panes'], ['f', 'find-window'], ['z', 'zoom'], ['o', 'next-pane'], [':', 'command-prompt']]) {
    assert.equal(press(k).cmd, cmd, k);
  }
  assert.equal(DEFAULT_LINES.r, 'reload-config');
  assert.equal(DEFAULT_LINES['{'], 'swap-pane -U');
  // bind-key still wins over a stage 14 default.
  const b = new PrefixHandler('C-b', { l: 'list-windows', ',': null });
  b.keydown(key('b', { ctrlKey: true }));
  assert.deepEqual(b.keydown(key('l')), { cmd: 'run', line: 'list-windows' });
  b.keydown(key('b', { ctrlKey: true }));
  assert.deepEqual(b.keydown(key(',')), { cmd: 'cancel' });
});
