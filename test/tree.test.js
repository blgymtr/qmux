// Stage 11 choose-tree: the pure tree model (public/tree.js), its keys (keys.js) and the masked
// preview text the hub sends (capture.js previewText).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as L from '../public/layout.js';
import * as T from '../public/tree.js';
import { treeKey, PrefixHandler, KEY_HELP } from '../public/keys.js';
import { previewText, maskKeyText, PREVIEW_MAX } from '../src/capture.js';
import { interlockCheck, unmasked } from '../src/interlock.js';

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJvbWVyIn0.c2lnbmF0dXJlLXZhbHVl';

// home: window @1 (panes 1, 2 side by side), window @2 (pane 3, [MAC]); bb: window @3 (pane 4).
// The current window is @2.
function fixture() {
  let lay = L.addWindow(L.emptyLayout(), { pane: 1, workspace: 'home' });
  lay = L.splitPane(lay, 1, 2, 'row');
  lay = L.addWindow(lay, { pane: 3, workspace: 'home', name: 'logs' });
  lay = L.addWindow(lay, { pane: 4, workspace: 'bb' });
  lay = L.selectWindow(lay, 2);
  const infos = {
    1: { host: 'pc', title: 'pwsh', state: 'idle' },
    2: { host: 'pc', title: 'cmd', state: 'running' },
    3: { host: 'mac', title: 'zsh', state: 'needs_input' },
    4: { host: 'pc', title: 'recon', state: 'exited' },
  };
  return {
    layout: lay,
    workspaces: [{ id: 'home', type: 'general' }, { id: 'bb', type: 'bugbounty' }, { id: 'empty', type: 'general' }],
    pane: (id) => infos[id] || null,
  };
}

const keys = (rows) => rows.map((r) => r.key);

test('buildTree: workspaces, windows with base-index, panes with tags and marks', () => {
  const f = fixture();
  const rows = T.buildTree({ ...f, base: 1, all: true });
  assert.deepEqual(keys(rows), ['ws:home', 'win:1', 'pane:1', 'pane:2', 'win:2', 'pane:3', 'ws:bb', 'win:3', 'pane:4', 'ws:empty']);
  const home = rows[0];
  assert.equal(home.windows, 2);
  assert.equal(home.current, true);
  assert.equal(rows[1].index, 1, 'base-index 1');
  assert.equal(rows[1].label, 'cmd', 'no name: the active pane title (pane 2 is active after the split)');
  assert.equal(rows[4].label, 'logs');
  assert.equal(rows[4].current, true);
  assert.equal(rows[5].host, 'mac');
  assert.equal(rows[5].active, true);
  assert.equal(rows[5].current, true);
  assert.equal(rows[2].active, false);
  assert.equal(rows[9].expandable, false, 'a workspace with no window has nothing to open');
  assert.equal(T.treeText(rows), [
    'home (general) - 2 windows (current)',
    '  1: cmd (2 panes) @1',
    '    %1 [PC] pwsh idle',
    '    %2 [PC] cmd running (active)',
    '  2: logs* (1 pane) @2',
    '    %3 [MAC] zsh needs_input (active)',
    'bb (bugbounty) - 1 window',
    '  3: recon (1 pane) @3',
    '    %4 [PC] recon exited (active)',
    'empty (general) - 0 windows',
  ].join('\n'));
});

test('buildTree: only open nodes show their children; unknown workspaces of windows are listed', () => {
  const f = fixture();
  let rows = T.buildTree({ ...f, expanded: new Set() });
  assert.deepEqual(keys(rows), ['ws:home', 'ws:bb', 'ws:empty']);
  rows = T.buildTree({ ...f, expanded: new Set(['ws:home', 'win:2']) });
  assert.deepEqual(keys(rows), ['ws:home', 'win:1', 'win:2', 'pane:3', 'ws:bb', 'ws:empty']);
  assert.equal(rows[1].expanded, false);
  assert.equal(rows[2].expanded, true);
  rows = T.buildTree({ ...f, workspaces: [{ id: 'home', type: 'general' }], all: true });
  assert.ok(rows.some((r) => r.key === 'ws:bb' && r.type === 'general'), 'a window in a workspace the catalog lacks still shows');
});

test('initialTree: s opens the current workspace, w the current window', () => {
  const f = fixture();
  const s = T.initialTree(f.layout, 's');
  assert.deepEqual([...s.expanded], ['ws:home']);
  assert.equal(s.sel, 'ws:home');
  const w = T.initialTree(f.layout, 'w');
  assert.deepEqual([...w.expanded].sort(), ['win:2', 'ws:bb', 'ws:home']);
  assert.equal(w.sel, 'win:2');
  const rows = T.buildTree({ ...f, expanded: w.expanded });
  assert.ok(rows.some((r) => r.key === 'pane:3'));
  assert.deepEqual(T.initialTree(L.emptyLayout(), 'w'), { expanded: new Set(), sel: null });
});

test('moving: j / k wrap around, Home / End', () => {
  const f = fixture();
  const rows = T.buildTree({ ...f, all: true });
  assert.equal(T.moveSel(rows, 'ws:home', 1), 'win:1');
  assert.equal(T.moveSel(rows, 'ws:home', -1), 'ws:empty', 'up from the top wraps');
  assert.equal(T.moveSel(rows, 'ws:empty', 1), 'ws:home', 'down from the bottom wraps');
  assert.equal(T.moveSel(rows, 'nope', 1), 'ws:home');
  assert.equal(T.moveSel([], 'x', 1), null);
  assert.equal(T.edgeSel(rows, false), 'ws:home');
  assert.equal(T.edgeSel(rows, true), 'ws:empty');
});

test('collapse / expand: h closes or goes to the parent, l opens or goes to the first child', () => {
  const f = fixture();
  let expanded = new Set(['ws:home']);
  let rows = T.buildTree({ ...f, expanded });
  let r = T.expand(rows, expanded, 'win:1');
  assert.ok(r.expanded.has('win:1'));
  assert.equal(r.sel, 'win:1');
  assert.ok(!expanded.has('win:1'), 'the old set is not changed');
  expanded = r.expanded;
  rows = T.buildTree({ ...f, expanded });
  r = T.expand(rows, expanded, 'win:1');
  assert.equal(r.sel, 'pane:1', 'open node: l moves to its first child');
  r = T.collapse(rows, expanded, 'pane:2');
  assert.equal(r.sel, 'win:1', 'a pane goes to its window');
  r = T.collapse(rows, expanded, 'win:1');
  assert.ok(!r.expanded.has('win:1'));
  assert.equal(r.sel, 'win:1');
  r = T.collapse(rows, expanded, 'win:2');
  assert.equal(r.sel, 'ws:home', 'a closed window goes to its workspace');
  r = T.collapse(rows, expanded, 'ws:bb');
  assert.equal(r.sel, 'ws:bb', 'a closed workspace stays');
  r = T.expand(rows, expanded, 'ws:empty');
  assert.equal(r.expanded, expanded, 'nothing to open');
  assert.equal(r.sel, 'ws:empty');
});

test('keepSel: the row, else its window or workspace, after a rebuild', () => {
  const f = fixture();
  const before = T.buildTree({ ...f, all: true });
  assert.equal(T.keepSel(before, 'pane:3', before), 'pane:3');
  const lay = L.removePane(f.layout, 2);
  const after = T.buildTree({ ...f, layout: lay, all: true });
  assert.equal(T.keepSel(after, 'pane:2', before), 'win:1', 'closed pane -> its window');
  const gone = L.removePane(lay, 3);
  const after2 = T.buildTree({ ...f, layout: gone, all: true });
  assert.equal(T.keepSel(after2, 'pane:3', before), 'ws:home', 'closed window -> its workspace');
  assert.equal(T.keepSel(after2, 'nope', before), 'ws:home');
  assert.equal(T.keepSel([], 'ws:home', before), null);
});

test('jumpLayout, closeList and previewPaneOf follow the selected row', () => {
  const f = fixture();
  const rows = T.buildTree({ ...f, all: true });
  const row = (k) => rows.find((r) => r.key === k);
  let next = T.jumpLayout(f.layout, row('pane:1'));
  assert.equal(next.current, 1);
  assert.equal(L.findWindow(next, 1).active, 1);
  next = T.jumpLayout(f.layout, row('win:3'));
  assert.equal(next.current, 3);
  next = T.jumpLayout(f.layout, row('ws:home'));
  assert.equal(next.current, 1, 'a workspace jumps to its first window');
  assert.equal(T.jumpLayout(f.layout, row('ws:empty')), null);
  assert.equal(T.jumpLayout(f.layout, null), null);
  assert.equal(T.jumpLayout(L.removePane(f.layout, 1), row('pane:1')), null, 'a pane that is gone');
  assert.equal(f.layout.current, 2, 'the given layout is not changed');

  assert.deepEqual(T.closeList(f.layout, row('pane:2')), [2]);
  assert.deepEqual(T.closeList(f.layout, row('win:1')), [1, 2]);
  assert.deepEqual(T.closeList(f.layout, row('ws:home')), [], 'x never closes a whole workspace');

  assert.equal(T.previewPaneOf(f.layout, row('pane:1')), 1);
  assert.equal(T.previewPaneOf(f.layout, row('win:1')), 2, 'a window: its active pane');
  assert.equal(T.previewPaneOf(f.layout, row('ws:home')), 3, 'the current workspace: the current window');
  assert.equal(T.previewPaneOf(f.layout, row('ws:bb')), 4, 'another workspace: its first window');
  assert.equal(T.previewPaneOf(f.layout, row('ws:empty')), null);
});

test('keys: prefix s and w open the tree; tree keys', () => {
  const h = new PrefixHandler('C-b');
  const press = (key, mods = {}) => h.keydown({ key, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, ...mods });
  press('b', { ctrlKey: true });
  assert.deepEqual(press('s'), { cmd: 'choose-tree-s' });
  press('b', { ctrlKey: true });
  assert.deepEqual(press('w'), { cmd: 'choose-tree-w' });
  assert.ok(KEY_HELP.some(([k]) => k === 's') && KEY_HELP.some(([k]) => k === 'w'));
  const k = (key, mods = {}) => treeKey({ key, ctrlKey: false, altKey: false, metaKey: false, ...mods });
  assert.deepEqual(k('j'), { action: 'move', n: 1 });
  assert.deepEqual(k('ArrowUp'), { action: 'move', n: -1 });
  assert.deepEqual(k('h'), { action: 'collapse' });
  assert.deepEqual(k('ArrowRight'), { action: 'expand' });
  assert.deepEqual(k('Enter'), { action: 'jump' });
  assert.deepEqual(k('x'), { action: 'close' });
  assert.deepEqual(k('q'), { action: 'exit' });
  assert.deepEqual(k('Escape'), { action: 'exit' });
  assert.deepEqual(k('G'), { action: 'edge', n: 1 });
  assert.deepEqual(k('z'), { action: 'ignore' });
  assert.deepEqual(k('j', { ctrlKey: true }), { action: 'ignore' });
});

test('previewText: masked screen lines only, private keys that began above the screen, size cap', () => {
  const screen = `$ curl -H "Authorization: Bearer ${JWT}" x\nAuthorization: Bearer abc.def.ghi\nAWS_ACCESS_KEY_ID=AKIAABCDEFGHIJKLMNOP\nok`;
  const out = previewText(screen, `old line\n${screen}`);
  assert.equal(out.split('\n').length, 4, 'only the screen lines');
  assert.ok(!out.includes('old line'));
  assert.ok(!out.includes(JWT) && !out.includes('abc.def.ghi') && !out.includes('AKIAABCDEFGHIJKLMNOP'), out);
  assert.match(out, /Authorization: Bearer \*\*\*\*/);
  assert.equal(unmasked(out), false);

  // The BEGIN line scrolled off the screen but is in the context.
  const key = ['-----BEGIN OPENSSH PRIVATE KEY-----', 'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ', 'QyNTUxOQAAACBzZWNyZXRzZWNyZXRzZWNyZXQ', '-----END OPENSSH PRIVATE KEY-----', '$'];
  const masked = previewText(key.slice(2).join('\n'), key.join('\n'));
  assert.ok(!masked.includes('QyNTUxOQ'), masked);
  assert.ok(!masked.includes('END OPENSSH'), masked);
  // Not even in the context: an orphan END marker masks the key data above it.
  assert.equal(maskKeyText(key.slice(1).join('\n')).includes('b3BlbnNzaC1'), false);
  assert.equal(maskKeyText('plain\ntext'), 'plain\ntext');

  assert.equal(previewText(''), '');
  assert.equal(previewText('  \n '), '');
  const big = Array.from({ length: 400 }, (_, i) => `line ${i} ${'x'.repeat(60)}`).join('\n');
  const capped = previewText(big);
  assert.ok(capped.length <= PREVIEW_MAX);
  assert.match(capped, /^line \d+ /, 'cut at a line start');
  assert.ok(capped.endsWith(`line 399 ${'x'.repeat(60)}`), 'the bottom of the screen is kept');
});

test('interlock: preview text must be masked', () => {
  assert.equal(interlockCheck({ t: 'preview', pane: 1, ok: true, text: 'Authorization: Bearer ****' }).ok, true);
  assert.equal(interlockCheck({ t: 'preview', pane: 1, ok: true, text: `x ${JWT}` }).ok, false);
  assert.equal(interlockCheck({ t: 'preview', pane: 1, ok: true, text: 7 }).ok, false);
  assert.equal(interlockCheck({ t: 'preview', pane: 1, ok: true, text: '-----BEGIN RSA PRIVATE KEY-----' }).ok, false);
});
