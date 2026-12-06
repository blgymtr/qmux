// Stage 12.2: the pane runtime for every remote host ([MAC], [VM], [VPS], ...): profile hosts
// checked against the host list, ssh argv (SSH_BASE first and intact, -p / -i as argv elements),
// tmux sessions qmux-<host id>-<id>, in-place reconnect, workspace hostCwds, target recon folders,
// and the remote secret rule with real host labels for send-keys, paste-buffer, send-to-pane,
// buffer-paste and a synchronized [PC]+[VPS] window.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import * as L from '../public/layout.js';
import { normaliseHosts, hostLabel, hostRegistry } from '../src/hosts.js';
import { SSH_BASE, paneSshArgs, tmuxKillArgs, tmuxSessionName, remoteCommand } from '../src/remote.js';
import { PaneManager } from '../src/panes.js';
import { checkHostCwds, checkNewWorkspace, loadRuntime, remoteCwd, RUNTIME_FILE } from '../src/workspaces.js';
import { needsWarning, secretRemotePanes, remotePanesText, remoteList } from '../src/sendpane.js';
import { BufferRing, pastePlan } from '../src/buffers.js';
import { runLine } from '../src/commands.js';
import { captureBody } from '../src/capture.js';
import { interlockCheck } from '../src/interlock.js';
import { startHub } from '../src/server.js';
import { wsConnect } from './wsclient.js';

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJvbWVyIn0.c2lnbmF0dXJlLXZhbHVl';
const SECRET = `curl -H "Authorization: Bearer ${JWT}" https://x.example`;
const MASKED = 'curl -H "Authorization: Bearer ****" https://x.example';
const VM = { id: 'vm', target: 'vm-box' };
const VPS = { id: 'vps', label: 'VPS', color: 'rose', target: 'user@vps.example', port: 2222, identityFile: '~/.ssh/qmux_vps', targetsDir: '~/recon' };
const HOSTS = normaliseHosts({ mac: { target: 'mac' }, hosts: [VM, VPS] }).hosts;
const host = (id) => HOSTS.find((h) => h.id === id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class FakePty extends EventEmitter {
  constructor(o) { super(); this.opts = o; this.writes = []; }
  write(d) { this.writes.push(d); }
  resize() {}
  kill() { setImmediate(() => this.emit('exit', 1)); }
}

// ---------------------------------------------------------------- ssh argv and tmux

test('ssh argv: every remote host keeps SSH_BASE first and intact; -p / -i are argv elements', () => {
  for (const id of ['mac', 'vm', 'vps']) {
    const args = paneSshArgs(host(id), { remote: 'bash -l', macCwd: '~' });
    assert.deepEqual(args.slice(0, 1 + SSH_BASE.length), ['-tt', ...SSH_BASE], id);
    assert.equal(args.at(-2), host(id).target);
    assert.equal(args.at(-3), '--');
    assert.ok(args.includes('ClearAllForwardings=yes'));
  }
  const vps = paneSshArgs(host('vps'), { remote: 'bash -l' });
  const p = vps.indexOf('-p');
  assert.deepEqual(vps.slice(p, p + 2), ['-p', '2222']);
  const i = vps.indexOf('-i');
  assert.ok(vps[i + 1].endsWith('qmux_vps') && !vps[i + 1].startsWith('~'), vps[i + 1]);
  assert.deepEqual(vps.slice(i + 2, i + 4), ['-o', 'IdentitiesOnly=yes']);
  assert.ok(i < vps.indexOf('--') && p < vps.indexOf('--'), 'options before --, the target after');
  assert.ok(!paneSshArgs(host('vm'), {}).includes('-p'), 'no port: no -p');
  // A record with a bad target never reaches ssh; errors name the hosts[] entry.
  assert.throws(() => paneSshArgs({ ...host('vps'), target: '-oProxyCommand=calc' }, {}), /hosts\[vps\]\.target/);
  assert.throws(() => paneSshArgs({ ...host('vps'), port: 70000 }, {}), /hosts\[vps\]\.port/);
});

test('tmux: qmux-<id> on the mac host (as before), qmux-<host id>-<id> elsewhere; names are checked', () => {
  assert.equal(tmuxSessionName(7), 'qmux-7');
  assert.equal(tmuxSessionName(7, 'mac'), 'qmux-7');
  assert.equal(tmuxSessionName(7, 'vps'), 'qmux-vps-7');
  assert.equal(tmuxSessionName(3, 'lab-2'), 'qmux-lab-2-3');
  for (const bad of ['pc', 'VPS', 'a;b', 'x y', '', 5]) assert.throws(() => tmuxSessionName(1, bad), /invalid host id/, String(bad));
  assert.match(remoteCommand('bash -l', '~', { session: 'qmux-vps-7' }), /exec tmux new-session -A -s qmux-vps-7 bash -l; fi; exec bash -l$/);
  for (const bad of ['qmux-vps', 'qmux-vps-0', 'qmux-VPS-1', 'qmux-v;x-1', 'qmux-vps-1;rm']) {
    assert.throws(() => remoteCommand('bash -l', '~', { session: bad }), /invalid tmux session/, bad);
  }
  const kill = tmuxKillArgs(host('vps'), 'qmux-vps-7');
  assert.deepEqual(kill.slice(0, 1 + SSH_BASE.length), ['-T', ...SSH_BASE]);
  assert.equal(kill.at(-2), 'user@vps.example');
  assert.match(kill.at(-1), /tmux kill-session -t =qmux-vps-7 2>\/dev\/null; true$/);
});

// ---------------------------------------------------------------- pane manager

function manager({ reconnectDelays = [20, 40], stableMs = 10_000, workspaces } = {}) {
  const ptys = [];
  const cleanups = [];
  const mgr = new PaneManager({
    profiles: {
      sh: { host: 'pc', label: 'sh', command: 'x' },
      z: { host: 'mac', label: 'zsh', remote: 'zsh -l', persist: 'tmux' },
      q: { host: 'vm', label: 'vm shell', remote: 'bash -l' },
      vt: { host: 'vps', label: 'vps (tmux)', remote: 'bash -l', persist: 'tmux' },
      ghost: { host: 'lab', label: 'lab', remote: 'bash -l', command: 'cmd.exe' },
      bad: { host: 'vps', label: 'bad', persist: 'screen' },
    },
    workspaces: workspaces || {
      home: { type: 'general', cwd: '~', macCwd: '~/m', hostCwds: { vps: '~/work' } },
      both: { type: 'general', cwd: '~', macCwd: '~/m', hostCwds: { mac: '/srv/mac-dir', vm: '/opt/vm dir' } },
      bb: { type: 'bugbounty', cwd: '~', macCwd: '~/bugbounty' },
    },
    hosts: HOSTS,
    spawnPty: (o) => { const p = new FakePty(o); ptys.push(p); return p; },
    idleMs: 60, reconnectDelays, stableMs,
    runSsh: (exe, args) => cleanups.push(args),
  });
  return { mgr, ptys, cleanups };
}

test('panes: profiles of every defined remote host start over ssh; an undefined host is refused', () => {
  const { mgr, ptys } = manager();
  assert.equal(mgr.spawn({ profile: 'sh', workspace: 'home', cols: 80, rows: 24 }).host, 'pc');
  const q = mgr.spawn({ profile: 'q', workspace: 'home', cols: 80, rows: 24 });
  assert.equal(q.host, 'vm');
  assert.equal(q.session, undefined);
  assert.match(ptys.at(-1).opts.command, / -- vm-box "bash -l"$/, 'vm: no folder for it in home: no cd');
  const v = mgr.spawn({ profile: 'vt', workspace: 'home', cols: 80, rows: 24 });
  assert.equal(v.host, 'vps');
  assert.equal(v.session, `qmux-vps-${v.id}`);
  const cmd = ptys.at(-1).opts.command;
  assert.ok(cmd.includes('BatchMode=yes') && cmd.includes(' -p 2222 ') && cmd.includes(' -- user@vps.example '), cmd);
  assert.match(cmd, new RegExp(`cd \\\\"\\$HOME\\\\"/'work' 2>/dev/null; .*exec tmux new-session -A -s qmux-vps-${v.id} bash -l; fi; exec bash -l"$`));
  const z = mgr.spawn({ profile: 'z', workspace: 'home', cols: 80, rows: 24 });
  assert.equal(z.session, `qmux-${z.id}`, 'mac sessions keep their stage 6 name');
  const n = ptys.length;
  assert.throws(() => mgr.spawn({ profile: 'ghost', workspace: 'home', cols: 80, rows: 24 }), /profile ghost: host "lab" is not defined/);
  assert.throws(() => mgr.spawn({ profile: 'bad', workspace: 'home', cols: 80, rows: 24 }), /unknown persist mode/);
  assert.equal(ptys.length, n, 'nothing started, nothing on the PC');
  mgr.killAll();
});

test('panes: hostCwds per host; the mac host falls back to macCwd', () => {
  const { mgr, ptys } = manager();
  mgr.spawn({ profile: 'z', workspace: 'home', cols: 80, rows: 24 });
  assert.match(ptys.at(-1).opts.command, /cd \\"\$HOME\\"\/'m' 2>\/dev\/null;/, 'mac: macCwd');
  mgr.spawn({ profile: 'z', workspace: 'both', cols: 80, rows: 24 });
  assert.match(ptys.at(-1).opts.command, /cd '\/srv\/mac-dir' 2>\/dev\/null;/, 'mac: hostCwds.mac wins over macCwd');
  mgr.spawn({ profile: 'q', workspace: 'both', cols: 80, rows: 24 });
  assert.match(ptys.at(-1).opts.command, /cd '\/opt\/vm dir' 2>\/dev\/null; bash -l"$/);
  assert.equal(remoteCwd({ macCwd: '~/m' }, 'mac'), '~/m');
  assert.equal(remoteCwd({ macCwd: '~/m' }, 'vps'), undefined, 'macCwd is for the mac host only');
  assert.equal(remoteCwd({ hostCwds: { vps: '/w' } }, 'vps'), '/w');
  assert.equal(remoteCwd({ hostCwds: { vps: '/w' } }, 'toString'), undefined);
  mgr.killAll();
});

test('panes: a target opens in the recon folder of a host with targetsDir, else in the workspace folder', () => {
  const { mgr, ptys } = manager();
  const target = { name: 'acme.example', maxRPS: 3, pcDir: os.tmpdir(), macDir: '~/bugbounty-recon/acme.example', hostDirs: { vps: '~/recon/acme.example' } };
  mgr.spawn({ profile: 'vt', workspace: 'bb', cols: 80, rows: 24, target });
  let cmd = ptys.at(-1).opts.command;
  assert.match(cmd, /mkdir -p \\"\$HOME\\"\/'recon\/acme\.example' 2>\/dev\/null; cd /);
  assert.match(cmd, /env QMUX_TARGET='acme\.example' QMUX_MAX_RPS='3' bash -l/);
  mgr.spawn({ profile: 'q', workspace: 'bb', cols: 80, rows: 24, target });
  cmd = ptys.at(-1).opts.command;
  assert.ok(!cmd.includes('mkdir') && !cmd.includes('recon') && !cmd.includes('bugbounty'), cmd);
  assert.match(cmd, /export QMUX_TARGET='acme\.example' QMUX_MAX_RPS='3'; bash -l"$/);
  mgr.spawn({ profile: 'z', workspace: 'bb', cols: 80, rows: 24, target });
  assert.match(ptys.at(-1).opts.command, /mkdir -p \\"\$HOME\\"\/'bugbounty-recon\/acme\.example'/, 'mac: macDir as before');
  mgr.killAll();
});

test('panes: a [VPS] pane reconnects in place on ssh exit 255, keeps its tmux session, kill ends it', async () => {
  const { mgr, ptys, cleanups } = manager();
  const states = [];
  mgr.on('update', (i) => states.push(i.state));
  const v = mgr.spawn({ profile: 'vt', workspace: 'home', cols: 80, rows: 24 });
  ptys[0].emit('data', Buffer.from('job running'));
  ptys[0].emit('exit', 255);
  assert.equal(mgr.get(v.id).info.state, 'reconnecting');
  assert.equal(mgr.input(v.id, 'ls\r'), false);
  await sleep(60);
  assert.equal(ptys.length, 2, 'a new ssh was started');
  assert.equal(ptys[1].opts.command, ptys[0].opts.command, 'same host, same session');
  ptys[1].emit('data', Buffer.from('back'));
  assert.equal(mgr.get(v.id).info.state, 'running');
  assert.ok(states.includes('reconnecting'));
  const shot = await new Promise((r) => mgr.snapshot(v.id, r));
  assert.match(shot.data, /\[qmux\] link to \[VPS\] lost \(ssh exit 255\)/);
  assert.match(shot.data, /\[qmux\] reconnecting to \[VPS\]/);
  assert.ok(!shot.data.includes('Mac'));
  assert.equal(cleanups.length, 0);
  mgr.kill(v.id);
  assert.equal(cleanups.length, 1);
  assert.equal(cleanups[0].at(-2), 'user@vps.example');
  assert.ok(cleanups[0].includes('2222'));
  assert.match(cleanups[0].at(-1), new RegExp(`=qmux-vps-${v.id} `));
  mgr.killAll();
});

test('panes: a [VM] pane gives up after repeated failures, naming [VM]', async () => {
  const { mgr, ptys } = manager({ reconnectDelays: [1] });
  const q = mgr.spawn({ profile: 'q', workspace: 'home', cols: 80, rows: 24 });
  for (let i = 0; i < 20 && mgr.get(q.id).info.state !== 'exited'; i++) {
    ptys.at(-1).emit('exit', 255);
    await sleep(10);
  }
  assert.equal(mgr.get(q.id).info.state, 'exited');
  assert.match((await new Promise((r) => mgr.snapshot(q.id, r))).data, /giving up after 12 failed connections; check ssh to \[VM\]/);
  mgr.killAll();
});

// ---------------------------------------------------------------- workspaces hostCwds

test('workspaces: hostCwds are SAFE_CWD-checked, remote host ids only, empty folders dropped', () => {
  const ids = ['mac', 'vm', 'vps'];
  assert.equal(checkHostCwds(undefined, ids), null);
  assert.equal(checkHostCwds({ vps: '~/work', mac: '/srv/x', vm: '~' }, ids), null);
  for (const [bad, why] of [
    [{ vps: '~/a/../b' }, /hostCwds\.vps must be/],
    [{ vps: '../x' }, /hostCwds\.vps must be/],
    [{ vps: 'work' }, /hostCwds\.vps must be/],
    [{ vps: '~/a;rm -rf ~' }, /hostCwds\.vps must be/],
    [{ vps: "~/it's" }, /hostCwds\.vps must be/],
    [{ vps: 42 }, /hostCwds\.vps must be/],
    [{ pc: '~' }, /not a remote host id/],
    [{ 'Bad id': '~' }, /not a remote host id/],
    [{ lab: '~' }, /host lab is not defined/],
    [['~'], /must be an object/],
    ['~', /must be an object/],
    [null, /must be an object/],
  ]) assert.match(String(checkHostCwds(bad, ids)), why, JSON.stringify(bad));
  assert.equal(checkHostCwds({ lab: '~' }), null, 'without a host list only the shape is checked');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qmux-s12ws-'));
  try {
    let r = checkNewWorkspace({ name: 'w1', type: 'general', cwd: dir, hostCwds: { vps: ' ~/work ', vm: '' } }, {}, ids);
    assert.equal(r.ok, true, r.why);
    assert.deepEqual(r.ws.hostCwds, { vps: '~/work' });
    r = checkNewWorkspace({ name: 'w2', type: 'general', cwd: dir, hostCwds: { vm: '' } }, {}, ids);
    assert.equal(r.ws.hostCwds, undefined, 'all empty: no hostCwds');
    assert.match(checkNewWorkspace({ name: 'w3', type: 'general', cwd: dir, hostCwds: { vps: '~/$(id)' } }, {}, ids).why, /hostCwds\.vps/);
    assert.match(checkNewWorkspace({ name: 'w4', type: 'general', cwd: dir, hostCwds: { lab: '~' } }, {}, ids).why, /host lab is not defined/);
    assert.match(checkNewWorkspace({ name: 'w5', type: 'general', cwd: dir, hostCwds: 'x' }, {}, ids).why, /must be an object/);

    fs.writeFileSync(path.join(dir, RUNTIME_FILE), JSON.stringify({ version: 1, workspaces: {
      good: { type: 'general', cwd: dir, hostCwds: { vps: '/w' } },
      evil: { type: 'general', cwd: dir, hostCwds: { vps: '/w/../../etc' } },
      gone: { type: 'general', cwd: dir, hostCwds: { lab: '/w' } },
    } }));
    const logs = [];
    const rt = loadRuntime(dir, {}, (l) => logs.push(l), ids);
    assert.deepEqual(Object.keys(rt), ['good']);
    assert.deepEqual(rt.good.hostCwds, { vps: '/w' });
    assert.equal(logs.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- the remote secret rule (pure)

test('secret rule: every host but pc warns; texts name the real labels', () => {
  for (const h of ['mac', 'vm', 'vps', 'anything']) assert.equal(needsWarning(SECRET, h), true, h);
  assert.equal(needsWarning(SECRET, 'pc'), false);
  assert.equal(needsWarning('ls -la', 'vps'), false);
  const targets = [{ id: 1, host: 'pc' }, { id: 2, host: 'vps' }, { id: 3, host: 'mac' }, { id: 4, host: 'vps' }];
  const s = secretRemotePanes(targets, SECRET);
  assert.deepEqual(s.map((t) => t.id), [2, 3, 4]);
  const reg = hostRegistry({ hosts: [VM, VPS, { id: 'lab-box', label: 'LAB', target: 'lab' }] });
  assert.equal(remotePanesText(s), '[VPS] panes 2, 4, [MAC] pane 3');
  assert.equal(remotePanesText([{ id: 9, host: 'lab-box' }], reg.label), '[LAB] pane 9');
  assert.equal(remotePanesText([{ id: 9, host: 'lab-box' }]), '[LAB-BOX] pane 9', 'no list: the id in upper case');
  assert.deepEqual(remoteList(s, reg.label), [{ pane: 2, label: 'VPS' }, { pane: 3, label: 'MAC' }, { pane: 4, label: 'VPS' }]);
  assert.equal(hostLabel(null, 'a-very-long-host'), 'A-VERY-L');
  assert.equal(hostLabel(null, undefined), 'REMOTE');
  assert.equal(hostLabel(HOSTS, 'pc'), 'PC');
  const ring = new BufferRing();
  ring.set(SECRET);
  for (const h of ['vm', 'vps']) {
    assert.deepEqual(pastePlan(ring, { host: h }), { ok: false, warn: 'secret', name: 'buffer0' });
    assert.equal(pastePlan(ring, { host: h, mode: 'masked' }).bytes, MASKED);
    assert.equal(pastePlan(ring, { host: h, mode: 'raw' }).raw, true);
  }
  assert.match(captureBody({ info: { id: 4, host: 'vps', title: 't', profile: 'p', workspace: 'w', workspaceType: 'general' }, text: '', label: 'VPS' }), /# pane: 4 \[VPS\] t/);
  assert.match(captureBody({ info: { id: 4, host: 'vm', title: 't', profile: 'p', workspace: 'w', workspaceType: 'general' }, text: '' }), /# pane: 4 \[VM\] t/);
});

// ---------------------------------------------------------------- commands (fake context)

// Window 1: panes 1 [PC], 2 [VPS]. Window 2: pane 3 [VM] alone.
function ctxWith() {
  const hosts = { 1: 'pc', 2: 'vps', 3: 'vm' };
  const panes = new Map(Object.entries(hosts).map(([id, h]) => [Number(id), { id: Number(id), host: h, state: 'running', title: 'sh', cols: 80, rows: 24, workspace: 'home' }]));
  let lay = L.addWindow(L.emptyLayout(), { pane: 1, workspace: 'home' });
  lay = L.splitPane(lay, 1, 2, 'row');
  lay = L.addWindow(lay, { pane: 3, workspace: 'home' });
  lay = L.selectWindow(lay, lay.windows[0].id);
  const reg = hostRegistry({ mac: { target: 'mac' }, hosts: [VM, VPS] });
  const ctx = {
    inputs: [], logs: [], options: { 'base-index': 0 }, bindings: {},
    buffers: new BufferRing(), panes,
    layout: () => lay, setLayout: (l) => { lay = L.sanitizeLayout(l, new Set(panes.keys())); },
    pane: (id) => panes.get(id) || null,
    panes: () => [...panes.values()],
    input: (id, bytes) => { const p = panes.get(id); if (!p || p.state === 'exited') return false; ctx.inputs.push([id, bytes]); return true; },
    bracketedPaste: () => false,
    setBinding: () => {},
    hostLabel: reg.label,
    workspaces: [{ id: 'home', type: 'general' }],
    log: (l) => ctx.logs.push(l),
  };
  return ctx;
}

test('send-keys / paste-buffer into [VM] and [VPS] panes: refused without --mask / --raw, labels named', async () => {
  const ctx = ctxWith();
  let r = await runLine(ctx, `send-keys -t 3 '${SECRET}' Enter`);
  assert.equal(r.ok, false);
  assert.match(r.error, /^pane 3 is \[VM\] and the text holds a secret/);
  assert.ok(!r.error.includes(JWT));
  assert.equal(ctx.inputs.length, 0);
  r = await runLine(ctx, `send-keys --mask -t 3 '${SECRET}' Enter`);
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(ctx.inputs.at(-1), [3, `${MASKED}\r`]);
  r = await runLine(ctx, `send-keys --raw -t 3 '${SECRET}'`);
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(ctx.inputs.at(-1), [3, SECRET]);
  assert.match(ctx.logs.at(-1), /send-keys: unmasked text sent to \[VM\] pane 3 on request/);

  ctx.buffers.set(SECRET);
  r = await runLine(ctx, 'paste-buffer -t 2');
  assert.equal(r.ok, false);
  assert.match(r.error, /^pane 2 is \[VPS\] and buffer0 holds a secret/);
  r = await runLine(ctx, 'paste-buffer --mask -t 2');
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(ctx.inputs.at(-1), [2, MASKED]);
  r = await runLine(ctx, 'paste-buffer --raw -t 3');
  assert.equal(r.ok, true, r.error);
  assert.match(ctx.logs.at(-1), /paste-buffer: unmasked buffer0 pasted into \[VM\] pane 3 on request/);
  assert.equal((await runLine(ctx, `send-keys -t 1 '${SECRET}'`)).ok, true, 'a [PC] pane takes it as is');

  const lsp = (await runLine(ctx, 'list-panes -a')).output;
  assert.match(lsp, /%1 \[PC\] sh/);
  assert.match(lsp, /%2 \[VPS\] sh/);
  assert.match(lsp, /%3 \[VM\] sh/);
  const tree = (await runLine(ctx, 'choose-tree')).output;
  assert.match(tree, /%2 \[VPS\] sh running/);
});

test('send-keys / paste-buffer into a synchronized [PC]+[VPS] window: one secret holds all; --mask masks [VPS] only', async () => {
  const ctx = ctxWith();
  assert.equal((await runLine(ctx, 'setw synchronize-panes on')).ok, true);
  let r = await runLine(ctx, `send-keys -t 1 '${SECRET}'`);
  assert.equal(r.ok, false);
  assert.match(r.error, /pane 1 is in a synchronized window with \[VPS\] pane 2/);
  assert.equal(ctx.inputs.length, 0, 'nothing written to the [PC] pane either');
  r = await runLine(ctx, `send-keys --mask -t 1 '${SECRET}'`);
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(ctx.inputs, [[1, SECRET], [2, MASKED]]);
  ctx.buffers.set(SECRET);
  r = await runLine(ctx, 'paste-buffer -t 1');
  assert.match(r.error, /synchronized window with \[VPS\] pane 2/);
  r = await runLine(ctx, 'paste-buffer --mask -t 1');
  assert.equal(r.output, 'pasted into 2 synchronized panes');
  assert.deepEqual(ctx.inputs.slice(-2), [[1, SECRET], [2, MASKED]]);
});

// ---------------------------------------------------------------- interlock

test('interlock: sent carries host ids, labels and { pane, label } lists only', () => {
  const ok = { t: 'sent', pane: 1, ok: false, warn: 'secret', host: 'pc', label: 'PC', execute: false, remote: [{ pane: 2, label: 'VPS' }], mac: [2], synced: 2 };
  assert.equal(interlockCheck(ok).ok, true);
  for (const [why, bad] of [
    ['remote target', { ...ok, remote: [{ pane: 2, label: 'VPS', target: 'user@vps.example' }] }],
    ['remote port', { ...ok, remote: [{ pane: 2, label: 'VPS', port: 2222 }] }],
    ['remote label', { ...ok, remote: [{ pane: 2, label: 'user@vps.example' }] }],
    ['remote pane', { ...ok, remote: [{ pane: 'x', label: 'VPS' }] }],
    ['remote not list', { ...ok, remote: { pane: 2, label: 'VPS' } }],
    ['remote entry', { ...ok, remote: ['VPS'] }],
    ['label', { ...ok, label: '<b>VPS</b>' }],
    ['host', { ...ok, host: 'user@vps.example' }],
    ['mac', { ...ok, mac: ['vps.example'] }],
  ]) assert.equal(interlockCheck(bad).ok, false, why);
});

// ---------------------------------------------------------------- a real hub

let root, hub, port, c;
const ptys = [];
const logs = [];
let req = 0;

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'qmux-s12run-'));
  port = 20000 + Math.floor(Math.random() * 20000);
  hub = await startHub({
    port, open: false, runDir: path.join(root, 'run'), env: {}, log: (l) => logs.push(l),
    config: {
      port, prefix: 'C-b', defaultProfile: 'sh', defaultWorkspace: 'home', probes: false, burp: false,
      mac: { target: 'mac' }, hosts: [VM, VPS],
      profiles: {
        sh: { host: 'pc', label: 'sh', command: 'x' },
        q: { host: 'vm', label: 'vm shell', remote: 'bash -l' },
        vt: { host: 'vps', label: 'vps (tmux)', remote: 'bash -l', persist: 'tmux' },
      },
      workspaces: { home: { type: 'general', cwd: root, hostCwds: { vps: '~/work' } } },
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

async function spawn(profile) {
  const r = ++req;
  c.send({ t: 'spawn', workspace: 'home', profile, cols: 80, rows: 24, req: r });
  const pane = (await c.waitFor((m) => m.req === r && m.t === 'spawned')).pane;
  return { id: pane.id, info: pane, pty: ptys.at(-1) };
}
async function ask(msg) {
  const r = ++req;
  c.send({ ...msg, req: r });
  const x = await c.waitFor((y) => y.t === 'sent' && y.req === r);
  assert.equal(interlockCheck(x).ok, true);
  const json = JSON.stringify(x);
  for (const leak of [JWT, 'vps.example', 'vm-box', '2222', 'qmux_vps']) assert.ok(!json.includes(leak), leak);
  return x;
}
async function cmd(line) { const r = ++req; c.send({ t: 'cmd', line, req: r }); return c.waitFor((m) => m.t === 'cmd-result' && m.req === r); }

let pc, vm, vps;
test('hub: [VM] / [VPS] panes start over ssh with the workspace hostCwds and a qmux-vps-<id> session', async () => {
  pc = await spawn('sh');
  vm = await spawn('q');
  vps = await spawn('vt');
  assert.equal(vm.info.host, 'vm');
  assert.equal(vps.info.host, 'vps');
  assert.equal(vps.info.session, `qmux-vps-${vps.id}`);
  assert.match(vps.pty.opts.command, / -- user@vps\.example "cd \\"\$HOME\\"\/'work' 2>\/dev\/null; /);
  assert.match(vm.pty.opts.command, / -- vm-box "bash -l"$/);
});

test('hub: send-to-pane with a secret into [VPS] asks first and names [VPS]; masked / raw on request', async () => {
  const n = vps.pty.writes.length;
  let x = await ask({ t: 'send-to-pane', pane: vps.id, text: SECRET });
  assert.deepEqual(x, { t: 'sent', pane: vps.id, ok: false, warn: 'secret', host: 'vps', label: 'VPS', execute: false, remote: [{ pane: vps.id, label: 'VPS' }], req });
  assert.equal(vps.pty.writes.length, n);
  x = await ask({ t: 'send-to-pane', pane: vps.id, text: SECRET, mode: 'masked' });
  assert.equal(x.ok, true);
  assert.equal(vps.pty.writes.at(-1), MASKED);
  x = await ask({ t: 'send-to-pane', pane: vps.id, text: SECRET, mode: 'raw' });
  assert.equal(x.ok, true);
  assert.equal(vps.pty.writes.at(-1), SECRET);
  assert.match(logs.at(-1), new RegExp(`send-to-pane: unmasked text sent to \\[VPS\\] pane ${vps.id} on request`));
});

test('hub: buffer-paste (Ctrl+B ]) of a secret into [VM] asks first; masked on request', async () => {
  c.send({ t: 'buffer-set', text: SECRET, req: ++req });
  await c.waitFor((x) => x.t === 'buffer-saved' && x.req === req);
  const n = vm.pty.writes.length;
  let x = await ask({ t: 'buffer-paste', pane: vm.id });
  assert.equal(x.warn, 'secret');
  assert.equal(x.label, 'VM');
  assert.deepEqual(x.remote, [{ pane: vm.id, label: 'VM' }]);
  assert.equal(x.buffer, 'buffer0');
  assert.equal(vm.pty.writes.length, n);
  x = await ask({ t: 'buffer-paste', pane: vm.id, name: 'buffer0', mode: 'masked' });
  assert.equal(x.ok, true);
  assert.equal(vm.pty.writes.at(-1), MASKED);
  x = await ask({ t: 'buffer-paste', pane: pc.id });
  assert.equal(x.ok, true, 'a [PC] pane: no question');
});

test('hub: a synchronized [PC]+[VPS] window: send-to-pane, buffer-paste and the CLI follow the rule', async () => {
  let lay = L.addWindow(L.emptyLayout(), { pane: pc.id, workspace: 'home' });
  lay = L.splitPane(lay, pc.id, vps.id, 'row');
  lay = L.addWindow(lay, { pane: vm.id, workspace: 'home' });
  lay = L.selectWindow(lay, lay.windows[0].id);
  c.send({ t: 'layout', layout: lay });
  await c.waitFor((x) => x.t === 'layout' && x.layout.windows.length === 2);
  assert.equal((await cmd('setw -t 0 synchronize-panes on')).ok, true);
  const np = pc.pty.writes.length;
  let x = await ask({ t: 'send-to-pane', pane: pc.id, text: SECRET });
  assert.deepEqual(x, { t: 'sent', pane: pc.id, ok: false, warn: 'secret', host: 'pc', label: 'PC', execute: false, remote: [{ pane: vps.id, label: 'VPS' }], mac: [vps.id], synced: 2, req });
  assert.equal(pc.pty.writes.length, np, 'nothing written to the [PC] pane either');
  x = await ask({ t: 'send-to-pane', pane: pc.id, text: SECRET, mode: 'masked' });
  assert.equal(x.synced, 2);
  assert.equal(pc.pty.writes.at(-1), SECRET, '[PC] gets it as is');
  assert.equal(vps.pty.writes.at(-1), MASKED, '[VPS] gets it masked');
  x = await ask({ t: 'buffer-paste', pane: pc.id });
  assert.deepEqual(x.remote, [{ pane: vps.id, label: 'VPS' }]);
  assert.deepEqual(x.mac, [vps.id]);
  let r = await cmd(`send-keys -t ${pc.id} '${SECRET}'`);
  assert.equal(r.ok, false);
  assert.match(r.error, new RegExp(`synchronized window with \\[VPS\\] pane ${vps.id}`));
  r = await cmd(`paste-buffer --mask -t ${pc.id}`);
  assert.equal(r.ok, true, r.error);
  assert.equal(vps.pty.writes.at(-1), MASKED);
  r = await cmd('list-panes -a');
  assert.match(r.output, new RegExp(`%${vps.id} \\[VPS\\] vps \\(tmux\\)`));
  assert.match(r.output, new RegExp(`%${vm.id} \\[VM\\] vm shell`));
  assert.ok(!r.output.includes('vps.example'));
});

test('hub: workspace-add takes hostCwds for known remote hosts only', async () => {
  const add = async (extra) => {
    const r = ++req;
    c.send({ t: 'workspace-add', req: r, type: 'general', cwd: root, ...extra });
    const x = await c.waitFor((y) => y.t === 'wsresult' && y.req === r);
    assert.equal(interlockCheck(x).ok, true);
    return x;
  };
  assert.equal((await add({ name: 'remote1', hostCwds: { vps: '~/w', vm: '/srv/x' } })).ok, true);
  assert.match((await add({ name: 'remote2', hostCwds: { vps: '~/../etc' } })).error, /hostCwds\.vps/);
  assert.match((await add({ name: 'remote3', hostCwds: { lab: '~' } })).error, /host lab is not defined/);
  const saved = JSON.parse(fs.readFileSync(path.join(root, 'run', RUNTIME_FILE), 'utf8'));
  assert.deepEqual(saved.workspaces.remote1.hostCwds, { vps: '~/w', vm: '/srv/x' });
  const r = ++req;
  c.send({ t: 'spawn', workspace: 'remote1', profile: 'q', cols: 80, rows: 24, req: r });
  await c.waitFor((m) => m.req === r && m.t === 'spawned');
  assert.match(ptys.at(-1).opts.command, /cd '\/srv\/x' 2>\/dev\/null; bash -l"$/);
});

test('hub: a bad hostCwds in config.json stops the hub at start', () => {
  const p = 20000 + Math.floor(Math.random() * 20000);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qmux-s12bad-'));
  try {
    assert.throws(() => startHub({ port: p, open: false, runDir: dir, env: {}, config: { probes: false, burp: false, hosts: [VPS],
      workspaces: { home: { type: 'general', cwd: dir, hostCwds: { vps: '~/a;b' } } } } }), /config: workspace "home": hostCwds\.vps must be/);
    assert.throws(() => startHub({ port: p, open: false, runDir: dir, env: {}, config: { probes: false, burp: false, hosts: [VPS],
      workspaces: { home: { type: 'general', cwd: dir, hostCwds: { vm: '~' } } } } }), /host vm is not defined/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
