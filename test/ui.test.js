// Pure browser UI helpers: drawer tabs, labels, zoomed rects, sizes, orphan adoption, resize dedupe, copy keys.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyLayout, addWindow, splitPane, toggleZoom, leaves } from '../public/layout.js';
import { drawerTabs, windowLabel, statusWindows, stageRects, splitSize, orphanPanes, adoptOrphans, resizeRequest, hostTag } from '../public/ui.js';
import { copyModeKey } from '../public/keys.js';

test('drawer tabs follow the workspace type', () => {
  assert.deepEqual(drawerTabs('general').map((t) => t.label), ['Preview', 'Git Diff']);
  assert.deepEqual(drawerTabs('bugbounty').map((t) => t.label), ['Burp', 'Signals', 'Scope']);
  assert.doesNotMatch(drawerTabs('bugbounty')[1].note, /arrives/i, 'the Signals tab is no longer a placeholder');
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
  assert.deepEqual(k('ArrowUp'), { action: 'up' });
  assert.deepEqual(k('j'), { action: 'down' });
  assert.deepEqual(k('PageUp'), { action: 'page-up' });
  assert.deepEqual(k('PageDown'), { action: 'page-down' });
  assert.deepEqual(k('G'), { action: 'bottom' });
  assert.deepEqual(k('g'), { action: 'top' });
  assert.deepEqual(k('y'), { action: 'copy' });
  assert.deepEqual(k('Enter'), { action: 'copy' });
  assert.deepEqual(k('Escape'), { action: 'exit' });
  assert.deepEqual(k('q'), { action: 'exit' });
  assert.deepEqual(k('/'), { action: 'search-forward' });
  assert.deepEqual(k('?'), { action: 'search-back' });
  assert.deepEqual(k('y', { ctrlKey: true }), { action: 'scroll-up' });
  assert.deepEqual(k('x'), { action: 'ignore' });
  assert.deepEqual(k('C', { ctrlKey: true, shiftKey: true }), { action: 'ignore' }, 'Ctrl+Shift+C is not a copy-mode key');
  assert.equal(hostTag('mac'), 'MAC');
  assert.equal(hostTag('pc'), 'PC');
  // Stage 12.2: a remote host other than mac is never tagged PC.
  assert.equal(hostTag('vps'), 'VPS');
  assert.equal(hostTag('vm'), 'VM');
  assert.equal(hostTag(undefined), 'PC');
  // Stage 12.3: a host the page cannot read is REMOTE (like the hub's hostLabel), never [PC].
  assert.equal(hostTag('<b>'), 'REMOTE');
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

test('signals: priority order, merge without repeats, cap drops the least severe', async () => {
  const { sortSignals, mergeSignals } = await import('../public/ui.js');
  const e = (n, rank) => ({ n, rank, pattern: `p${rank}` });
  assert.deepEqual(sortSignals([e(1, 8), e(2, 0), e(3, 8), e(4, 2)]).map((x) => x.n), [2, 4, 3, 1]);
  assert.deepEqual(sortSignals([{ n: 1 }, e(2, 9)]).map((x) => x.n), [2, 1], 'no rank sorts last');
  assert.deepEqual(sortSignals(null), []);
  const list = mergeSignals([e(1, 8), e(2, 0)], [e(2, 0), e(3, 1), { n: 'x' }, null]);
  assert.deepEqual(list.map((x) => x.n), [2, 3, 1]);
  assert.deepEqual(mergeSignals(list, [e(4, 10), e(5, 0)], 3).map((x) => x.n), [5, 2, 3]);
});

test('signals: unread count, colour class, where it came from', async () => {
  const { unreadCount, maxSignal, signalClass, signalWhere } = await import('../public/ui.js');
  const list = [{ n: 3 }, { n: 7 }, { n: 5 }];
  assert.equal(maxSignal(list), 7);
  assert.equal(maxSignal([]), 0);
  assert.equal(unreadCount(list, 0), 3);
  assert.equal(unreadCount(list, 5), 1);
  assert.equal(unreadCount(list, maxSignal(list)), 0);
  assert.equal(unreadCount(undefined, 0), 0);
  assert.deepEqual([0, 1, 2, 3, 7, 8, 10, undefined].map(signalClass), ['bad', 'bad', 'bad', 'warn', 'warn', 'off', 'off', 'off']);
  assert.equal(signalWhere({ source: 'pane', pane: 3, host: 'mac' }), 'pane 3 [MAC]');
  assert.equal(signalWhere({ source: 'pane', pane: 1, host: 'pc' }), 'pane 1 [PC]');
  assert.equal(signalWhere({ source: 'bola', pane: null }), 'BOLA diff');
  assert.equal(signalWhere(null), '');
});

test('shortlist line for the Scope tab', async () => {
  const { shortlistLine } = await import('../public/ui.js');
  const at = '2026-12-05T12:34:56.000Z';
  assert.equal(shortlistLine(null).cls, 'off');
  assert.equal(shortlistLine({ pending: true }).text, 'syncing...');
  assert.deepEqual(shortlistLine({ ok: true, changed: true, items: 1, bytes: 40, at }), { text: 'synced (1 item, 40 bytes) at 12:34:56', cls: 'ok' });
  assert.match(shortlistLine({ ok: true, changed: false, items: 4, bytes: 90, at }).text, /^unchanged \(4 items/);
  assert.deepEqual(shortlistLine({ ok: false, missing: true, at }), { text: 'no shortlist.json on the Mac yet (12:34:56)', cls: 'warn' });
  assert.deepEqual(shortlistLine({ ok: false, error: 'ssh failed' }), { text: 'failed: ssh failed', cls: 'bad' });
});

test('Ctrl+Shift+S is the capture key, nothing else is', async () => {
  const { isCaptureKey, DIRECT_HELP } = await import('../public/keys.js');
  const k = (key, mods = {}) => isCaptureKey({ key, code: mods.code || '', ctrlKey: true, shiftKey: true, altKey: false, metaKey: false, ...mods });
  assert.equal(k('S'), true);
  assert.equal(k('s'), true);
  assert.equal(k(String.fromCharCode(0x15e), { code: 'KeyS' }), true, 'layouts where the letter differs still match by code');
  assert.equal(k('S', { shiftKey: false }), false);
  assert.equal(k('S', { ctrlKey: false }), false);
  assert.equal(k('S', { altKey: true }), false);
  assert.equal(k('S', { metaKey: true }), false);
  assert.equal(k('C'), false);
  assert.equal(isCaptureKey(null), false);
  assert.ok(DIRECT_HELP.some(([key]) => key === 'Ctrl+Shift+S'));
});

test('target bar: shown only in a bugbounty workspace', async () => {
  const { showTargetBar } = await import('../public/ui.js');
  assert.equal(showTargetBar('bugbounty'), true);
  for (const t of ['general', 'home', undefined, null, '']) assert.equal(showTargetBar(t), false, String(t));
});
