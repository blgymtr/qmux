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

// ---------------------------------------------------------------- stage 14.3

const HUB = { hubOrigin: 'http://127.0.0.1:7791' };
const ch = (n) => String.fromCharCode(n);

test('safeLinkUrl: http and https only, every other scheme refused', async () => {
  const { safeLinkUrl } = await import('../public/ui.js');
  assert.equal(safeLinkUrl('https://example.com/a?b=1#c', HUB), 'https://example.com/a?b=1#c');
  assert.equal(safeLinkUrl('http://example.com', HUB), 'http://example.com/', 'normalized');
  assert.equal(safeLinkUrl('HTTPS://EXAMPLE.com/Path', HUB), 'https://example.com/Path');
  for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', ' javascript:alert(1)', 'data:text/html,<b>x</b>',
    'DATA:text/html;base64,PGI+', 'file:///C:/Windows/win.ini', 'file://server/share', 'vbscript:msgbox(1)', 'ftp://example.com/',
    'mailto:a@example.com', 'ssh://example.com', 'chrome://settings', 'about:blank', 'blob:https://example.com/x',
    '//example.com/x', 'example.com', 'http:example.com', 'http:/example.com', 'http:///example.com', 'https://', '',
    'java' + ch(9) + 'script:alert(1)', 'http' + ch(0) + '://example.com']) {
    assert.equal(safeLinkUrl(bad, HUB), null, JSON.stringify(bad));
  }
  for (const v of [null, undefined, 42, {}, ['https://example.com']]) assert.equal(safeLinkUrl(v, HUB), null);
});

test('safeLinkUrl: no credentials, control characters, whitespace or backslashes', async () => {
  const { safeLinkUrl } = await import('../public/ui.js');
  for (const bad of ['http://user:pass@example.com/', 'https://user@example.com/', 'https://@example.com/', 'https://a:b@c@example.com/',
    'https://example.com' + ch(92) + '@evil.example/', 'https://evil.example' + ch(92) + 'example.com',
    'https://example.com/a b', 'https://example.com/a' + ch(9) + 'b', 'https://example.com/' + ch(7), 'https://example.com/' + ch(0x1b) + '[31m',
    'https://example.com/' + ch(0x7f), 'https://example.com/' + ch(0x85), 'https://example.com/' + ch(0xa0),
    'https://example.com/' + ch(0x200b), 'https://example.com/' + ch(0x202e) + 'gpj.exe', 'https://example.com/' + ch(0x2028),
    'https://example.com/' + ch(0xfeff), 'https://example.com/x' + ch(10)]) {
    assert.equal(safeLinkUrl(bad, HUB), null, JSON.stringify(bad));
  }
  assert.equal(safeLinkUrl('https://example.com/user@host', HUB), 'https://example.com/user@host', 'an @ in the path is not a credential');
  assert.equal(safeLinkUrl('https://example.com/?mail=a@b.example', HUB), 'https://example.com/?mail=a@b.example');
});

test('safeLinkUrl: length cap and qmux token URLs', async () => {
  const { safeLinkUrl, LINK_MAX } = await import('../public/ui.js');
  assert.equal(LINK_MAX, 2048);
  const base = 'https://example.com/';
  assert.equal(safeLinkUrl(base + 'a'.repeat(LINK_MAX - base.length), HUB).length, LINK_MAX);
  assert.equal(safeLinkUrl(base + 'a'.repeat(LINK_MAX - base.length + 1), HUB), null);
  assert.equal(safeLinkUrl(base + 'a'.repeat(100000), HUB), null);
  // The hub's own token URL, on its origin or any host at its port; the hub page without a token is fine.
  for (const bad of ['http://127.0.0.1:7791/?t=abc', 'http://127.0.0.1:7791/?x=1&t=abc', 'http://127.0.0.1:7791/?t=',
    'http://localhost:7791/?t=abc', 'http://[::1]:7791/?t=abc', 'http://100.64.0.1:7791/?t=abc', 'http://192.0.2.10:7791/x?t=abc']) {
    assert.equal(safeLinkUrl(bad, HUB), null, bad);
  }
  assert.equal(safeLinkUrl('http://127.0.0.1:7791/', HUB), 'http://127.0.0.1:7791/');
  assert.equal(safeLinkUrl('http://127.0.0.1:8080/?t=abc', HUB), 'http://127.0.0.1:8080/?t=abc', 'another port is another server');
  assert.equal(safeLinkUrl('https://example.com/?t=5', HUB), 'https://example.com/?t=5');
  assert.equal(safeLinkUrl('https://example.com/?t=5', { hubOrigin: 'https://example.com' }), null, 'same origin as the hub');
  assert.equal(safeLinkUrl('http://example.com:443/?t=5', { hubOrigin: 'https://qmux.example' }), null, 'the hub port, as the default https port');
});

test('safeLinkUrl: trailing punctuation is trimmed, balanced brackets stay', async () => {
  const { safeLinkUrl } = await import('../public/ui.js');
  const wiki = 'https://en.wikipedia.org/wiki/Tmux_(software)';
  assert.equal(safeLinkUrl(wiki, HUB), wiki);
  assert.equal(safeLinkUrl(`${wiki}).`, HUB), wiki);
  assert.equal(safeLinkUrl(`${wiki},`, HUB), wiki);
  for (const tail of ['.', ',', ';', ':', '!', '?', '"', "'", '>', ')', ']', '}', '.)', '),', '"!', '?)]}']) {
    assert.equal(safeLinkUrl(`https://example.com/a${tail}`, HUB), 'https://example.com/a', tail);
  }
  assert.equal(safeLinkUrl('https://example.com/[x]', HUB), 'https://example.com/[x]');
  assert.equal(safeLinkUrl('https://example.com/{x}', HUB), 'https://example.com/%7Bx%7D');
  assert.equal(safeLinkUrl('https://example.com/a.b', HUB), 'https://example.com/a.b', 'a dot inside stays');
  assert.equal(safeLinkUrl('https://example.com:8443/', HUB), 'https://example.com:8443/');
});

test('findLineLinks: positions, several links, punctuation and word boundaries', async () => {
  const { findLineLinks } = await import('../public/ui.js');
  const line = 'see https://a.example/x), and (http://b.example/y_(z)). "https://c.example" xhttp://no.example http:// HTTPS://D.EXAMPLE/q';
  const got = findLineLinks(line);
  assert.deepEqual(got.map((l) => l.url), ['https://a.example/x', 'http://b.example/y_(z)', 'https://c.example', 'HTTPS://D.EXAMPLE/q']);
  for (const l of got) assert.equal(line.slice(l.start, l.end), l.url);
  assert.deepEqual(findLineLinks('https://a.example'), [{ start: 0, end: 17, url: 'https://a.example' }]);
  assert.deepEqual(findLineLinks('<https://a.example/b>'), [{ start: 1, end: 20, url: 'https://a.example/b' }]);
  assert.deepEqual(findLineLinks('[doc](https://a.example/d.md).'), [{ start: 6, end: 28, url: 'https://a.example/d.md' }]);
  assert.deepEqual(findLineLinks('a' + ch(92) + 'https://a.example b'), [{ start: 2, end: 19, url: 'https://a.example' }]);
  assert.deepEqual(findLineLinks('no links here, javascript:alert(1) data:x file:///etc/passwd'), []);
  assert.deepEqual(findLineLinks(''), []);
  assert.deepEqual(findLineLinks('https://a.example' + ch(0x4e2d) + 'x').map((l) => l.url), ['https://a.example'], 'stops before non-ASCII');
});

test('findLineLinks: adversarial lines finish fast (linear scan)', async () => {
  const { findLineLinks, LINKS_PER_LINE } = await import('../public/ui.js');
  const lines = [
    'http://' + '('.repeat(100000) + ')'.repeat(100000),
    'http://'.repeat(50000),
    'h'.repeat(300000),
    'https://a' + '.'.repeat(300000),
    'https://a/' + ')'.repeat(300000),
    'http:/'.repeat(60000),
    ('x https://a.example/' + '('.repeat(50)).repeat(5000),
  ];
  const t0 = process.hrtime.bigint();
  for (const s of lines) findLineLinks(s);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.ok(ms < 1000, `took ${ms} ms`);
  assert.equal(findLineLinks('https://a.example '.repeat(1000)).length, LINKS_PER_LINE);
});

test('bufferLineText maps string indexes to cells (wide characters take two)', async () => {
  const { bufferLineText, findLineLinks } = await import('../public/ui.js');
  // A fake xterm IBufferLine: a wide character, then its empty second half, then a link.
  const cells = [[ch(0x4e2d), 2], ['', 0], [' ', 1], ...[...'https://a.example'].map((c) => [c, 1])];
  const line = { length: cells.length, getCell: (x) => (x < cells.length ? { getChars: () => cells[x][0], getWidth: () => cells[x][1] } : undefined) };
  const { text, cols } = bufferLineText(line);
  assert.equal(text, ch(0x4e2d) + ' https://a.example');
  const [l] = findLineLinks(text);
  assert.equal(cols[l.start], 3);
  assert.equal(cols[l.end - 1], cells.length - 1);
});

test('linkClick: Ctrl+Click, or Cmd+Click on macOS, never a plain click', async () => {
  const { linkClick } = await import('../public/ui.js');
  assert.equal(linkClick({ ctrlKey: true }, false), true);
  assert.equal(linkClick({ ctrlKey: true, shiftKey: true }, false), true);
  assert.equal(linkClick({}, false), false);
  assert.equal(linkClick({ metaKey: true }, false), false);
  assert.equal(linkClick({ ctrlKey: true, altKey: true }, false), false);
  assert.equal(linkClick({ metaKey: true }, true), true);
  assert.equal(linkClick({ ctrlKey: true }, true), false);
  assert.equal(linkClick(null, false), false);
});

test('THEMES: exactly the four presets, each with a complete palette', async () => {
  const { THEMES, THEME_NAMES, DEFAULT_THEME, XTERM_COLOR_KEYS, SEARCH_DECOR_KEYS, themeName } = await import('../public/ui.js');
  assert.deepEqual(Object.keys(THEMES), ['warm-dark', 'slate-dark', 'high-contrast', 'paper-light']);
  assert.deepEqual([...THEME_NAMES], Object.keys(THEMES));
  assert.equal(DEFAULT_THEME, 'warm-dark');
  assert.equal(XTERM_COLOR_KEYS.length, 21, '5 base colours + 16 ANSI colours');
  assert.ok(Object.isFrozen(THEMES));
  for (const [name, t] of Object.entries(THEMES)) {
    assert.ok(Object.isFrozen(t) && Object.isFrozen(t.xterm) && Object.isFrozen(t.search), name);
    assert.deepEqual(Object.keys(t.xterm).sort(), [...XTERM_COLOR_KEYS].sort(), name);
    assert.deepEqual(Object.keys(t.search).sort(), [...SEARCH_DECOR_KEYS].sort(), name);
    for (const v of [...Object.values(t.xterm), ...Object.values(t.search)]) assert.match(v, /^#[0-9a-f]{6}([0-9a-f]{2})?$/, `${name}: ${v}`);
    assert.ok(t.minimumContrastRatio >= 1 && t.minimumContrastRatio <= 21, name);
    assert.notEqual(t.xterm.foreground, t.xterm.background, name);
  }
  assert.equal(THEMES['warm-dark'].xterm.background, '#15110e', 'warm-dark keeps the original look');
  assert.equal(themeName('paper-light'), 'paper-light');
  for (const v of ['', 'PAPER-LIGHT', 'red', '#fff', 'warm-dark;color:red', undefined, null, 3, '__proto__', 'constructor']) assert.equal(themeName(v), 'warm-dark', String(v));
});

test('theme.css has a block per preset and its panel matches the xterm background', async () => {
  const fs = await import('node:fs');
  const { THEMES } = await import('../public/ui.js');
  const css = fs.readFileSync(new URL('../public/theme.css', import.meta.url), 'utf8');
  for (const [name, t] of Object.entries(THEMES)) {
    const at = css.indexOf(`:root[data-theme="${name}"]`);
    assert.ok(at >= 0, name);
    const block = css.slice(at, css.indexOf('}', at));
    assert.match(block, new RegExp(`--panel: ${t.xterm.background};`), `${name}: --panel is the terminal background`);
  }
});

test('font size: bounds, stored values, Ctrl+= / Ctrl+- / Ctrl+0 steps', async () => {
  const { FONT_SIZE_MIN, FONT_SIZE_MAX, FONT_SIZE_DEFAULT, FONT_SIZE_KEY, validFontSize, clampFontSize, effectiveFontSize, fontSizeStep } = await import('../public/ui.js');
  assert.deepEqual([FONT_SIZE_MIN, FONT_SIZE_MAX, FONT_SIZE_DEFAULT, FONT_SIZE_KEY], [10, 24, 14, 'qmux.fontSize']);
  for (const [v, want] of [[10, 10], [24, 24], ['15', 15], [9, null], [25, null], ['9', null], ['abc', null], ['15px', null], ['1e1', null],
    ['', null], [14.5, null], [null, null], [undefined, null], [true, null], ['015', null], [' 15', null]]) {
    assert.equal(validFontSize(v), want, JSON.stringify(v));
  }
  for (const [v, want] of [[5, 10], [99, 24], [14.4, 14], ['18', 18], ['x', 14], [NaN, 14], [null, 14], [Infinity, 14], [true, 14]]) {
    assert.equal(clampFontSize(v), want, String(v));
  }
  assert.equal(effectiveFontSize('18', 15), 18, 'the browser size wins');
  assert.equal(effectiveFontSize(null, 15), 15);
  assert.equal(effectiveFontSize('99', 15), 15, 'an invalid stored value is ignored');
  assert.equal(effectiveFontSize(null, 'x'), 14);
  assert.deepEqual(fontSizeStep(14, 'bigger', 14), { size: 15, store: 15 });
  assert.deepEqual(fontSizeStep(24, 'bigger', 14), { size: 24, store: 24 });
  assert.deepEqual(fontSizeStep(10, 'smaller', 14), { size: 10, store: 10 });
  assert.deepEqual(fontSizeStep(18, 'reset', 16), { size: 16, store: null });
  assert.deepEqual(fontSizeStep(18, 'reset', 99), { size: 14, store: null });
});

test('fontSizeKey: Ctrl+= / Ctrl++ / Ctrl+- / Ctrl+0 only', async () => {
  const { fontSizeKey, DIRECT_HELP, PrefixHandler } = await import('../public/keys.js');
  const k = (key, mods = {}) => fontSizeKey({ key, ctrlKey: true, shiftKey: false, altKey: false, metaKey: false, ...mods });
  assert.equal(k('='), 'bigger');
  assert.equal(k('+', { shiftKey: true }), 'bigger');
  assert.equal(k('=', { shiftKey: true }), 'bigger');
  assert.equal(k('-'), 'smaller');
  assert.equal(k('_', { shiftKey: true }), null, 'Ctrl+_ stays readline undo');
  assert.equal(k('-', { shiftKey: true }), null);
  assert.equal(k('0'), 'reset');
  for (const mods of [{ ctrlKey: false }, { altKey: true }, { metaKey: true }]) {
    assert.equal(k('=', mods), null);
    assert.equal(k('0', mods), null);
  }
  for (const key of ['b', 'c', 'v', 's', '1', '9', 'Enter']) assert.equal(k(key), null, key);
  assert.equal(fontSizeKey(null), null);
  for (const key of ['Ctrl+= / Ctrl+-', 'Ctrl+0', 'Ctrl+Click']) assert.ok(DIRECT_HELP.some(([x]) => x === key), key);
  // The prefix handler never takes them (the prefix is Ctrl + a letter).
  const p = new PrefixHandler('C-b');
  for (const key of ['=', '-', '0', '+']) assert.equal(p.keydown({ key, ctrlKey: true, altKey: false, metaKey: false }), null, key);
});

// A fake xterm buffer: rows of [chars, width] cells; a row that continues the one above is wrapped.
const fakeRow = (cells, isWrapped) => ({
  length: cells.length, isWrapped,
  getCell: (x) => (x < cells.length ? { getChars: () => cells[x][0], getWidth: () => cells[x][1] } : undefined),
});
const asciiCells = (s) => [...s].map((c) => [c, 1]);
// Text the terminal wrapped at `cols` (the last row padded with blanks) -> getLine(i).
function wrapped(text, cols, extraRows = []) {
  const rows = [];
  for (let i = 0; i < text.length; i += cols) rows.push(fakeRow(asciiCells(text.slice(i, i + cols).padEnd(cols)), i > 0));
  rows.push(...extraRows);
  return (i) => rows[i];
}

test('wrapped links: a URL split across 2 rows is one link, from either row', async () => {
  const { wrappedLineLinks, joinWrappedLines } = await import('../public/ui.js');
  const get = wrapped('see https://example.com/abc/def ok', 20); // 'see https://example.' + 'com/abc/def ok'
  assert.equal(joinWrappedLines(get, 1).text.trimEnd(), 'see https://example.com/abc/def ok');
  const want = [{ raw: 'https://example.com/abc/def', url: 'https://example.com/abc/def', start: { x: 5, y: 1 }, end: { x: 11, y: 2 } }];
  assert.deepEqual(wrappedLineLinks(get, 0, HUB), want);
  assert.deepEqual(wrappedLineLinks(get, 1, HUB), want);
});

test('wrapped links: a URL across 3 rows maps to the right cells', async () => {
  const { wrappedLineLinks } = await import('../public/ui.js');
  const get = wrapped('x https://a.example/one/two/z y', 10); // 'x https://' 'a.example/' 'one/two/z ' 'y'
  const want = [{ raw: 'https://a.example/one/two/z', url: 'https://a.example/one/two/z', start: { x: 3, y: 1 }, end: { x: 9, y: 3 } }];
  for (const row of [0, 1, 2]) assert.deepEqual(wrappedLineLinks(get, row, HUB), want, `row ${row}`);
  assert.deepEqual(wrappedLineLinks(get, 3, HUB), [], 'a row of the line without the link');
});

test('wrapped links: a token URL split across rows stays unlinked as a whole', async () => {
  const { wrappedLineLinks } = await import('../public/ui.js');
  // Row 0 ends with "http://127": alone it would look like http://0.0.0.127/.
  const get = wrapped('(software)http://127.0.0.1:7791/?t=abc next', 20);
  assert.equal(get(0).length, 20);
  for (const row of [0, 1, 2]) assert.deepEqual(wrappedLineLinks(get, row, HUB), [], `row ${row}`);
  const other = wrapped('(software)http://127.0.0.1:8080/?t=abc next', 20);
  assert.deepEqual(wrappedLineLinks(other, 0, HUB).map((l) => l.url), ['http://127.0.0.1:8080/?t=abc'], 'another port is a whole link');
});

test('wrapped links: a link away from any wrap is unchanged; separate lines never join', async () => {
  const { wrappedLineLinks } = await import('../public/ui.js');
  const rows = [fakeRow(asciiCells('see https://a.example/x and'), false), fakeRow(asciiCells('go https://b.example now'), false)];
  const get = (i) => rows[i];
  assert.deepEqual(wrappedLineLinks(get, 0, HUB), [{ raw: 'https://a.example/x', url: 'https://a.example/x', start: { x: 5, y: 1 }, end: { x: 23, y: 1 } }]);
  assert.deepEqual(wrappedLineLinks(get, 1, HUB), [{ raw: 'https://b.example', url: 'https://b.example/', start: { x: 4, y: 2 }, end: { x: 20, y: 2 } }]);
  // A non-wrapped row ending in "http://127" is not joined with the next line.
  const split = [fakeRow(asciiCells('aaaaaaaaa http://127'), false), fakeRow(asciiCells('.0.0.1:7791/?t=abc'), false)];
  assert.deepEqual(wrappedLineLinks((i) => split[i], 0, HUB).map((l) => l.url), ['http://0.0.0.127/'], 'xterm says it is a new line');
  // A link wholly on row 1 of a wrapped line is not a link of row 0.
  const get2 = wrapped('aaaaaaaaaa xxxxxxxx https://c.example', 20);
  assert.deepEqual(wrappedLineLinks(get2, 0, HUB), []);
  assert.deepEqual(wrappedLineLinks(get2, 1, HUB).map((l) => [l.start, l.end]), [[{ x: 1, y: 2 }, { x: 17, y: 2 }]]);
  assert.deepEqual(wrappedLineLinks(() => undefined, 5, HUB), []);
});

test('wrapped links: wide characters keep the cell mapping across rows', async () => {
  const { wrappedLineLinks } = await import('../public/ui.js');
  const rows = [
    fakeRow([[ch(0x4e2d), 2], ['', 0], [' ', 1], ...asciiCells('https://a')], false), // 12 cells
    fakeRow([...asciiCells('.example/x'), [ch(0x6587), 2], ['', 0]], true),
  ];
  assert.deepEqual(wrappedLineLinks((i) => rows[i], 1, HUB),
    [{ raw: 'https://a.example/x', url: 'https://a.example/x', start: { x: 4, y: 1 }, end: { x: 10, y: 2 } }]);
});

test('wrapped links: the scan is capped, a cut link is dropped, long lines stay fast', async () => {
  const { joinWrappedLines, wrappedLineLinks, WRAP_SCAN_MAX } = await import('../public/ui.js');
  const long = 'https://example.com/' + 'a'.repeat(200000);
  const get = wrapped(long, 100);
  const t0 = process.hrtime.bigint();
  const mid = joinWrappedLines(get, 1000);
  assert.ok(mid.cutStart && mid.cutEnd);
  assert.ok(mid.text.length <= 2 * (WRAP_SCAN_MAX + 100) + 100, `joined ${mid.text.length}`);
  assert.deepEqual(wrappedLineLinks(get, 0, HUB), [], 'too long, and cut at the end: no shortened link');
  assert.deepEqual(wrappedLineLinks(get, 1999, HUB), []);
  for (let r = 0; r < 2000; r += 50) wrappedLineLinks(get, r, HUB);
  assert.ok(Number(process.hrtime.bigint() - t0) / 1e6 < 1000);
});
