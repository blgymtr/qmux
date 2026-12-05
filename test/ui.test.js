// Pure browser UI helpers: drawer tabs, labels, zoomed rects, sizes, orphan adoption, resize dedupe, copy keys.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyLayout, addWindow, splitPane, toggleZoom, leaves } from '../public/layout.js';
import { drawerTabs, windowLabel, statusWindows, stageRects, splitSize, orphanPanes, adoptOrphans, resizeRequest, hostTag } from '../public/ui.js';
import { copyModeKey } from '../public/keys.js';

test('drawer tabs follow the workspace type', () => {
  assert.deepEqual(drawerTabs('general').map((t) => t.label), ['Preview', 'Git Diff']);
  assert.deepEqual(drawerTabs('bugbounty').map((t) => t.label), ['Burp', 'Signals', 'Scope']);
  assert.deepEqual(drawerTabs('unknown').map((t) => t.id), ['preview', 'diff']);
});

test('window labels: own name first, then the active pane title', () => {
  let s = addWindow(emptyLayout(), { pane: 1, workspace: 'home' });
  s = addWindow(s, { pane: 2, workspace: 'home', name: 'recon' });
  const titles = { 1: 'PowerShell', 2: 'bash' };
  const t = (id) => titles[id] || '';
  assert.equal(windowLabel(s.windows[0], t), 'PowerShell');
  assert.equal(windowLabel(s.windows[1], t), 'recon');
  assert.equal(windowLabel(s.windows[0], () => ''), 'window 1');
  assert.equal(statusWindows(s, t), '0:PowerShell 1:recon*');
  assert.equal(statusWindows(s, () => 'a-very-long-title-that-goes-on', 10).split(' ')[0], '0:a-very-lo~');
});

test('stage rects: zoom shows only the active pane, without gutters', () => {
  let s = addWindow(emptyLayout(), { pane: 1, workspace: 'home' });
  s = splitPane(s, 1, 2, 'row');
  const win = () => s.windows[0];
  assert.equal(stageRects(win()).panes.length, 2);
  assert.equal(stageRects(win()).gutters.length, 1);
  s = toggleZoom(s, win().id);
  assert.deepEqual(stageRects(win()), { panes: [{ pane: 2, x: 0, y: 0, w: 1, h: 1 }], gutters: [] });
  assert.deepEqual(stageRects(null), { panes: [], gutters: [] });
});

test('split size halves the right dimension and never goes below 2', () => {
  assert.deepEqual(splitSize(120, 40, 'row'), { cols: 59, rows: 40 });
  assert.deepEqual(splitSize(120, 40, 'col'), { cols: 120, rows: 19 });
  assert.deepEqual(splitSize(3, 3, 'row'), { cols: 2, rows: 3 });
  assert.deepEqual(splitSize(undefined, undefined, 'col'), { cols: 100, rows: 14 });
});

test('orphan panes get windows of their own; the current window stays', () => {
  const infos = [{ id: 1, workspace: 'home' }, { id: 2, workspace: 'bugbounty' }, { id: 3, workspace: 'home' }];
  const s = addWindow(emptyLayout(), { pane: 1, workspace: 'home' });
  assert.deepEqual(orphanPanes(s, infos), [2, 3]);
  const a = adoptOrphans(s, infos);
  assert.equal(a.windows.length, 3);
  assert.equal(a.current, s.current);
  assert.equal(a.windows[1].workspace, 'bugbounty');
  assert.deepEqual(a.windows.flatMap((w) => leaves(w.root)), [1, 2, 3]);
  assert.equal(adoptOrphans(a, infos), a, 'nothing to adopt returns the same object');
  const fresh = adoptOrphans(emptyLayout(), infos);
  assert.equal(fresh.current, fresh.windows[2].id);
});

test('resize requests skip equal sizes, exited panes and repeats in flight', () => {
  const info = { cols: 80, rows: 24, state: 'idle' };
  assert.equal(resizeRequest({ cols: 80, rows: 24 }, info, null), null);
  assert.deepEqual(resizeRequest({ cols: 100, rows: 30 }, info, null), { cols: 100, rows: 30 });
  assert.equal(resizeRequest({ cols: 100, rows: 30 }, info, { cols: 100, rows: 30 }), null);
  assert.deepEqual(resizeRequest({ cols: 101, rows: 30 }, info, { cols: 100, rows: 30 }), { cols: 101, rows: 30 });
  assert.equal(resizeRequest({ cols: 100, rows: 30 }, { ...info, state: 'exited' }, null), null);
  assert.equal(resizeRequest(undefined, info, null), null);
});

test('copy mode keys', () => {
  const k = (key, mods = {}) => copyModeKey({ key, ...mods });
  assert.deepEqual(k('ArrowUp'), { action: 'scroll', n: -1 });
  assert.deepEqual(k('j'), { action: 'scroll', n: 1 });
  assert.deepEqual(k('PageUp'), { action: 'page', n: -1 });
  assert.deepEqual(k('G'), { action: 'bottom' });
  assert.deepEqual(k('g'), { action: 'top' });
  assert.deepEqual(k('y'), { action: 'copy' });
  assert.deepEqual(k('Escape'), { action: 'exit' });
  assert.deepEqual(k('/'), { action: 'search' });
  assert.deepEqual(k('y', { ctrlKey: true }), { action: 'ignore' });
  assert.deepEqual(k('x'), { action: 'ignore' });
  assert.equal(hostTag('mac'), 'MAC');
  assert.equal(hostTag('pc'), 'PC');
});

test('target bar: mac state from the tunnel or the [MAC] panes', async () => {
  const { macState } = await import('../public/ui.js');
  assert.equal(macState([], { state: 'up' }), 'UP');
  assert.equal(macState([], { state: 'down' }), 'DOWN');
  assert.equal(macState([{ host: 'pc', state: 'running' }], null), null);
  assert.equal(macState([{ host: 'mac', state: 'reconnecting' }], null), 'DOWN');
  assert.equal(macState([{ host: 'mac', state: 'reconnecting' }, { host: 'mac', state: 'idle' }], null), 'UP');
  assert.equal(macState([{ host: 'mac', state: 'exited' }], null), null);
});

test('target bar: segments for a locked target, rules, probes', async () => {
  const { barSegments } = await import('../public/ui.js');
  const target = { name: 'acme', hasScope: true, hasRules: true,
    scope: { hosts: 2, wildcards: 1, outOfScope: 1, pathOnly: 0, ignored: 0 },
    rules: { automatedAllowed: false, maxRPS: 9, notes: 'rules.md allows 10/s; tools throttle to 9/s' } };
  const status = { burp: { port: 8080, up: true }, burpMcp: { port: 9876, up: false }, cyberBase: { port: 8787, up: false },
    localAi: { url: 'http://127.0.0.1:11434', up: true, api: 'ollama' } };
  const seg = Object.fromEntries(barSegments({ target, status, mac: 'UP' }).map((s) => [s.key, s]));
  assert.equal(seg.scope.text, 'SCOPE: LOCKED');
  assert.equal(seg.rps.text, 'RPS: 9/s');
  assert.match(seg.rps.title, /allows 10\/s/);
  assert.deepEqual([seg.auto.text, seg.auto.cls], ['AUTO: MANUAL ONLY', 'bad']);
  assert.deepEqual([seg.burp.text, seg.burp.cls], ['BURP 8080: UP', 'ok']);
  assert.deepEqual([seg.mcp.text, seg.mcp.cls], ['MCP 9876: DOWN', 'bad']);
  assert.deepEqual([seg.cb.text, seg.cb.cls], ['CB 8787: DOWN', 'off']);
  assert.equal(seg.ai.text, 'LOCAL-AI: UP (ollama)');
  assert.equal(seg.mac.cls, 'ok');
  const none = Object.fromEntries(barSegments({ target: { ...target, hasScope: false, rules: { automatedAllowed: true, maxRPS: 1, notes: 'no rules.md: 1 RPS default' } }, status: null, mac: null }).map((s) => [s.key, s]));
  assert.deepEqual([none.scope.text, none.scope.cls], ['SCOPE: NONE', 'bad']);
  assert.match(none.rps.title, /1 RPS default/);
  assert.equal(none.burp, undefined);
  assert.equal(barSegments({ target: null, status: null, mac: null })[0].text, 'SCOPE: -');
});

test('target bar: shown only in a bugbounty workspace', async () => {
  const { showTargetBar } = await import('../public/ui.js');
  assert.equal(showTargetBar('bugbounty'), true);
  for (const t of ['general', 'home', undefined, null, '']) assert.equal(showTargetBar(t), false, String(t));
});
