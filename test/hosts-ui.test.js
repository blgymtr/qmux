// Stage 12.3: host badges, labels and colours from hello.hosts in the browser, the multi-host
// synchronize-panes badge, the remote link segments of the top bar, the profile picker groups, and
// host labels in the choose-tree text and the hub's profile lists.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as L from '../public/layout.js';
import * as T from '../public/tree.js';
import {
  HOST_COLORS, hostCatalog, hostInfo, hostTag, hostColorClass, hostBadgeClass, syncBadge, profileGroups,
  linkState, remoteStates, linkSegments, barSegments, signalWhere,
} from '../public/ui.js';
import { runLine } from '../src/commands.js';
import { HOST_COLORS as HUB_COLORS, publicHosts, normaliseHosts } from '../src/hosts.js';

// What a hub with mac, vm and vps hosts sends in hello.hosts.
const HELLO = [
  { id: 'pc', label: 'PC', color: 'blue', kind: 'local' },
  { id: 'mac', label: 'MAC', color: 'violet', kind: 'remote' },
  { id: 'vm', label: 'VM', color: 'teal', kind: 'remote' },
  { id: 'vps', label: 'VPS', color: 'rose', kind: 'remote' },
];
const CAT = hostCatalog(HELLO);

// ---------------------------------------------------------------- catalog, labels, colours

test('host palette: the page knows exactly the hub palette', () => {
  assert.deepEqual([...HOST_COLORS], [...HUB_COLORS]);
});

test('hostCatalog: pc first in hello order; bad entries skipped; no list = [PC] + [MAC]', () => {
  assert.deepEqual([...CAT.keys()], ['pc', 'mac', 'vm', 'vps']);
  assert.deepEqual(CAT.get('vps'), { id: 'vps', label: 'VPS', color: 'rose', kind: 'remote' });
  assert.deepEqual(CAT.get('pc'), { id: 'pc', label: 'PC', color: 'blue', kind: 'local' });
  const legacy = hostCatalog(undefined);
  assert.deepEqual([...legacy.keys()], ['pc', 'mac']);
  assert.equal(legacy.get('mac').color, 'violet');
  assert.deepEqual([...hostCatalog([]).keys()], ['pc'], 'a hub with no remote host');
  const odd = hostCatalog([
    { id: 'pc', label: 'X', color: 'rose', kind: 'remote' }, // pc is never taken from the list
    { id: 'Bad id', label: 'B', color: 'teal' },
    null, 'vm',
    { id: 'box', label: '<b>', color: 'red' },
    { id: 'lab', label: 'PC', color: '#ff0000' },
    { id: 'vm', label: 'VM', color: 'teal' },
    { id: 'vm', label: 'VM2', color: 'amber' },
  ]);
  assert.deepEqual([...odd.keys()], ['pc', 'box', 'lab', 'vm']);
  assert.deepEqual(odd.get('pc'), { id: 'pc', label: 'PC', color: 'blue', kind: 'local' });
  assert.deepEqual(odd.get('box'), { id: 'box', label: 'BOX', color: null, kind: 'remote' }, 'bad label and colour fall back');
  assert.deepEqual(odd.get('lab'), { id: 'lab', label: 'LAB', color: null, kind: 'remote' }, 'PC is never a remote label, a CSS value never a colour');
  assert.equal(odd.get('vm').label, 'VM', 'the first entry of an id wins');
});

test('hostTag / hostInfo: labels from hello.hosts, sane fallbacks for unknown ids', () => {
  assert.equal(hostTag('vps', CAT), 'VPS');
  assert.equal(hostTag('mac', CAT), 'MAC');
  assert.equal(hostTag('pc', CAT), 'PC');
  assert.equal(hostTag(undefined, CAT), 'PC', 'an old pane info without host is the PC');
  const renamed = hostCatalog([{ id: 'mac', label: 'MBP', color: 'amber' }, { id: 'vps', label: 'EDGE', color: 'emerald' }]);
  assert.equal(hostTag('mac', renamed), 'MBP');
  assert.equal(hostTag('vps', renamed), 'EDGE');
  assert.deepEqual(hostInfo('lab', CAT), { id: 'lab', label: 'LAB', color: null, kind: 'remote' }, 'unknown to the page');
  assert.equal(hostTag('<b>', CAT), 'REMOTE', 'never [PC] for a host the page cannot read');
  assert.equal(hostTag(42, CAT), 'REMOTE');
  assert.equal(hostTag('vps'), 'VPS', 'no catalog: the id in upper case');
});

test('hostColorClass: one fixed class per palette colour, grey for anything else', () => {
  assert.equal(hostColorClass('pc', CAT), 'c-blue');
  assert.equal(hostColorClass('mac', CAT), 'c-violet');
  assert.equal(hostColorClass('vm', CAT), 'c-teal');
  assert.equal(hostColorClass('vps', CAT), 'c-rose');
  assert.equal(hostColorClass('lab', CAT), 'c-unknown');
  assert.equal(hostColorClass('<b>', CAT), 'c-unknown');
  assert.equal(hostBadgeClass('vps', CAT), 'host c-rose');
  // mac-only configs look as before: [PC] blue, [MAC] violet (with and without hello.hosts).
  const macOnly = hostCatalog(publicHosts(normaliseHosts({ mac: { target: 'mac-mini' } }).hosts));
  assert.equal(hostBadgeClass('pc', macOnly), 'host c-blue');
  assert.equal(hostBadgeClass('mac', macOnly), 'host c-violet');
  assert.equal(hostBadgeClass('mac'), 'host c-violet');
  for (const c of HOST_COLORS) {
    assert.equal(hostColorClass('x', hostCatalog([{ id: 'x', label: 'X', color: c }])), `c-${c}`);
  }
});

test('theme.css has a class for every palette colour and for unknown hosts', async () => {
  const fs = await import('node:fs');
  const css = fs.readFileSync(new URL('../public/theme.css', import.meta.url), 'utf8');
  for (const c of [...HOST_COLORS, 'unknown']) assert.match(css, new RegExp(`\\.c-${c} \\{ --hc: `), c);
  assert.doesNotMatch(css, /\.host\.(pc|mac)\b/, 'no badge class by host id any more');
});

// ---------------------------------------------------------------- synchronize-panes badge

// A synchronized window whose panes 1..n run on the given hosts.
function syncWin(hosts) {
  let s = L.addWindow(L.emptyLayout(), { pane: 1, workspace: 'home' });
  for (let i = 2; i <= hosts.length; i++) s = L.splitPane(s, i - 1, i, 'row');
  s = L.setSync(s, s.windows[0].id, true);
  return { win: s.windows[0], hostOf: (id) => hosts[id - 1] };
}

test('syncBadge: one host is a green SYNC, on every host', () => {
  for (const h of ['pc', 'mac', 'vps']) {
    const { win, hostOf } = syncWin([h, h]);
    assert.deepEqual(syncBadge(win, hostOf, CAT), { text: 'SYNC', short: 'S', cls: 'on', title: 'synchronize-panes on: typing goes to all 2 panes' }, h);
  }
});

test('syncBadge: [PC] plus one remote host warns with both labels', () => {
  let b = syncBadge(...Object.values(syncWin(['vps', 'pc', 'pc'])), CAT);
  assert.deepEqual(b, { text: 'SYNC [PC+VPS]', short: 'S!', cls: 'warn', title: 'synchronize-panes on: typing goes to all 3 panes, on the PC and [VPS]' });
  b = syncBadge(...Object.values(syncWin(['pc', 'vm'])), CAT);
  assert.equal(b.text, 'SYNC [PC+VM]');
  b = syncBadge(...Object.values(syncWin(['mac', 'pc'])), CAT);
  assert.deepEqual([b.text, b.short, b.cls], ['SYNC [PC+MAC]', 'S!', 'warn']);
  assert.match(b.title, /on the PC and the Mac$/);
  const renamed = hostCatalog([{ id: 'vps', label: 'EDGE', color: 'rose' }]);
  assert.equal(syncBadge(...Object.values(syncWin(['pc', 'vps'])), renamed).text, 'SYNC [PC+EDGE]');
});

test('syncBadge: two remote hosts without [PC] warn with both labels in hello order', () => {
  const b = syncBadge(...Object.values(syncWin(['vps', 'mac'])), CAT);
  assert.deepEqual(b, { text: 'SYNC [MAC+VPS]', short: 'S!', cls: 'warn', title: 'synchronize-panes on: typing goes to all 2 panes, on the Mac and [VPS]' });
  assert.equal(syncBadge(...Object.values(syncWin(['vps', 'vm', 'vps'])), CAT).text, 'SYNC [VM+VPS]');
});

test('syncBadge: more than two hosts is SYNC [MIXED]', () => {
  let b = syncBadge(...Object.values(syncWin(['pc', 'mac', 'vps'])), CAT);
  assert.deepEqual(b, { text: 'SYNC [MIXED]', short: 'S!', cls: 'warn', title: 'synchronize-panes on: typing goes to all 3 panes, on the PC, the Mac and [VPS]' });
  b = syncBadge(...Object.values(syncWin(['vm', 'mac', 'vps', 'vm'])), CAT);
  assert.equal(b.text, 'SYNC [MIXED]');
  assert.equal(b.short, 'S!');
  assert.equal(syncBadge(...Object.values(syncWin(['pc', 'mac', 'vm', 'vps'])), CAT).text, 'SYNC [MIXED]');
});

test('syncBadge: hosts the page does not know still count; panes it does not know do not', () => {
  assert.equal(syncBadge(...Object.values(syncWin(['pc', 'lab'])), CAT).text, 'SYNC [PC+LAB]');
  assert.equal(syncBadge(...Object.values(syncWin(['pc', undefined])), CAT).text, 'SYNC');
  assert.equal(syncBadge(...Object.values(syncWin(['pc', 'vps']))).text, 'SYNC [PC+VPS]', 'no catalog');
});

// ---------------------------------------------------------------- profile picker

test('profileGroups: every profile tagged with its host label; grouped by host past two hosts', () => {
  const two = [{ id: 'pwsh', label: 'PowerShell' }, { id: 'zsh', host: 'mac', label: 'zsh' }];
  assert.deepEqual(profileGroups(two, CAT), [{ group: null, options: [{ id: 'pwsh', text: '[PC] PowerShell' }, { id: 'zsh', text: '[MAC] zsh' }] }]);
  const many = [
    { id: 'vps-tmux', host: 'vps', label: 'vps tmux' }, { id: 'pwsh', host: 'pc', label: 'PowerShell' },
    { id: 'vm-sh', host: 'vm', label: 'vm-sh' }, { id: 'zsh', host: 'mac', label: 'zsh' }, { id: 'cmd', label: 'cmd' },
  ];
  assert.deepEqual(profileGroups(many, CAT), [
    { group: 'PC', options: [{ id: 'pwsh', text: '[PC] PowerShell' }, { id: 'cmd', text: '[PC] cmd' }] },
    { group: 'MAC', options: [{ id: 'zsh', text: '[MAC] zsh' }] },
    { group: 'VM', options: [{ id: 'vm-sh', text: '[VM] vm-sh' }] },
    { group: 'VPS', options: [{ id: 'vps-tmux', text: '[VPS] vps tmux' }] },
  ]);
  assert.deepEqual(profileGroups([], CAT), []);
  assert.deepEqual(profileGroups(null, CAT), []);
  assert.deepEqual(profileGroups([{ id: 'x', host: 'lab' }], CAT), [{ group: null, options: [{ id: 'x', text: '[LAB] x' }] }]);
});

// ---------------------------------------------------------------- top bar links

test('linkState: per host from its live panes; the tunnel decides for the mac host', () => {
  const panes = [{ host: 'vps', state: 'reconnecting' }, { host: 'vm', state: 'idle' }, { host: 'vm', state: 'reconnecting' }, { host: 'mac', state: 'exited' }];
  assert.equal(linkState(panes, 'vps'), 'DOWN');
  assert.equal(linkState(panes, 'vm'), 'UP');
  assert.equal(linkState(panes, 'mac'), null);
  assert.equal(linkState(panes, 'mac', { state: 'connecting' }), 'CONNECTING');
});

test('remoteStates: every remote host in hello order, then unknown hosts named by panes', () => {
  const panes = [{ host: 'pc', state: 'running' }, { host: 'vps', state: 'reconnecting' }, { host: 'lab', state: 'idle' }, { host: 'gone', state: 'exited' }];
  assert.deepEqual(remoteStates(panes, CAT, { state: 'up' }), [
    { id: 'mac', label: 'MAC', color: 'violet', state: 'UP' },
    { id: 'vm', label: 'VM', color: 'teal', state: null },
    { id: 'vps', label: 'VPS', color: 'rose', state: 'DOWN' },
    { id: 'lab', label: 'LAB', color: null, state: 'UP' },
  ]);
  assert.deepEqual(remoteStates([], hostCatalog([])), [], 'PC only: no link at all');
  assert.deepEqual(remoteStates([{ host: 'mac', state: 'idle' }]), [{ id: 'mac', label: 'MAC', color: 'violet', state: 'UP' }], 'old hub: [MAC] only');
});

test('linkSegments / barSegments: one segment per host up to two, one REMOTE summary from three', () => {
  const r = (id, label, state) => ({ id, label, color: null, state });
  // mac-only: the same MAC segment as before.
  const macOnly = barSegments({ target: null, status: null, remotes: [r('mac', 'MAC', 'UP')] });
  assert.deepEqual(macOnly.map((s) => [s.text, s.cls, s.title]), [['SCOPE: -', 'off', 'no target selected'], ['MAC: UP', 'ok', 'link to the Mac']]);
  assert.deepEqual(barSegments({ target: null, status: null, remotes: [] }).map((s) => s.key), ['scope'], 'no remote host, no link segment');
  assert.deepEqual(linkSegments([r('mac', 'MAC', null), r('vps', 'VPS', 'CONNECTING')]), [
    { key: 'host-mac', text: 'MAC: -', cls: 'off', title: 'link to the Mac' },
    { key: 'host-vps', text: 'VPS: CONNECTING', cls: 'warn', title: 'link to [VPS]' },
  ]);
  assert.deepEqual(linkSegments([r('vps', 'VPS', 'DOWN')]).map((s) => s.cls), ['bad']);
  const three = [r('mac', 'MAC', 'UP'), r('vm', 'VM', 'DOWN'), r('vps', 'VPS', null)];
  assert.deepEqual(linkSegments(three), [{ key: 'remote', text: 'REMOTE: 1/2 UP', cls: 'warn', title: 'links to 3 remote hosts: MAC: UP, VM: DOWN, VPS: -' }]);
  assert.equal(linkSegments(three.map((x) => ({ ...x, state: 'UP' })))[0].cls, 'ok');
  assert.deepEqual(linkSegments(three.map((x) => ({ ...x, state: 'DOWN' })))[0].text, 'REMOTE: 0/3 UP');
  assert.equal(linkSegments(three.map((x) => ({ ...x, state: 'DOWN' })))[0].cls, 'bad');
  assert.deepEqual(linkSegments(three.map((x) => ({ ...x, state: null })))[0], { key: 'remote', text: 'REMOTE: -', cls: 'off', title: 'links to 3 remote hosts: MAC: -, VM: -, VPS: -' });
  const six = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => r(id, id.toUpperCase(), 'UP'));
  assert.equal(barSegments({ target: null, status: null, remotes: six }).length, 2, 'many hosts never widen the bar');
});

// ---------------------------------------------------------------- tree, signals, hub lists

test('choose-tree rows and signals name the host label', () => {
  let s = L.addWindow(L.emptyLayout(), { pane: 1, workspace: 'home' });
  s = L.splitPane(s, 1, 2, 'row');
  s = L.splitPane(s, 2, 3, 'row');
  const info = { 1: { host: 'pc', title: 'pwsh' }, 2: { host: 'vps', title: 'bash' }, 3: { host: '<x>', title: 'odd' } };
  const rows = T.buildTree({ layout: s, workspaces: [{ id: 'home', type: 'general' }], pane: (id) => info[id], all: true });
  const panes = rows.filter((r) => r.kind === 'pane');
  assert.deepEqual(panes.map((r) => r.host), ['pc', 'vps', '?']);
  const renamed = hostCatalog([{ id: 'vps', label: 'EDGE', color: 'rose' }]);
  assert.match(T.rowText(panes[1], (h) => hostTag(h, renamed)), /^%2 \[EDGE\] bash/);
  assert.match(T.rowText(panes[1]), /^%2 \[VPS\] bash/);
  assert.match(T.rowText(panes[2]), /^%3 \[REMOTE\] odd/, 'never [PC] for an odd host');
  assert.equal(signalWhere({ source: 'pane', pane: 4, host: 'vps' }, renamed), 'pane 4 [EDGE]');
});

test('hub profile lists carry host labels (display-popup refusal, unknown profile)', async () => {
  const ctx = {
    profiles: ['pwsh', 'zsh', 'vps-tmux'],
    profileHost: (p) => ({ pwsh: 'pc', zsh: 'mac', 'vps-tmux': 'vps' })[p],
    hostLabel: (h) => ({ pc: 'PC', mac: 'MAC', vps: 'VPS' })[h],
  };
  const r = await runLine(ctx, 'display-popup ls');
  assert.equal(r.ok, false);
  assert.match(r.error, /\(-p pwsh \[PC\] \| zsh \[MAC\] \| vps-tmux \[VPS\]\)$/);
  const bare = await runLine({ profiles: ['pwsh', 'zsh'] }, 'display-popup ls');
  assert.match(bare.error, /\(-p pwsh \| zsh\)$/, 'a context without profileHost lists names only');
  const u = await runLine({ ...ctx, layout: () => L.emptyLayout(), workspaces: [{ id: 'home', type: 'general' }], defaults: { profile: 'pwsh', workspace: 'home' } }, 'new-window nope');
  assert.match(u.error, /profiles: pwsh \[PC\], zsh \[MAC\], vps-tmux \[VPS\]\)$/);
});
