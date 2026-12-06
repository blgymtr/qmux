// Stage 12.1 hosts[]: the config model and its validation (hosts.js), the compatibility rule with
// the legacy config.mac block, safe ssh argv for a host, the interlock rule that lets a host reach
// the browser only as { id, label, color, kind }, and a real hub whose hello carries exactly that.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import {
  normaliseHosts, hostRegistry, hostById, isRemoteHost, publicHosts, tunnelHost, hostSshArgs, profileHostProblems,
  HOST_COLORS, MAX_HOSTS, PC_COLOR, MAC_COLOR,
} from '../src/hosts.js';
import { SSH_BASE, paneSshArgs } from '../src/remote.js';
import { interlockCheck, GUARDED } from '../src/interlock.js';
import { PaneManager } from '../src/panes.js';
import { startHub } from '../src/server.js';
import { wsConnect } from './wsclient.js';

const VM = { id: 'vm', target: 'vm-box' };
const VPS = { id: 'vps', label: 'VPS', color: 'rose', target: 'user@vps.example', port: 2222, identityFile: '~/.ssh/qmux_vps', targetsDir: '~/recon' };
const ids = (r) => r.hosts.map((h) => h.id);

// ---------------------------------------------------------------- model and compatibility

test('hosts: no hosts and no mac -> pc only; mac-only config -> pc + the legacy mac host', () => {
  assert.deepEqual(normaliseHosts({}), { hosts: [{ id: 'pc', label: 'PC', color: PC_COLOR, kind: 'local' }], warnings: [] });
  assert.deepEqual(ids(normaliseHosts({ mac: null })), ['pc']);
  assert.deepEqual(ids(normaliseHosts(undefined)), ['pc']);
  const r = normaliseHosts({ mac: { target: 'mac', tunnel: true, port: 22, identityFile: '~/.ssh/k', ssh: 'ssh-test' }, macTargetsDir: '~/bb' });
  assert.deepEqual(r.warnings, []);
  const mac = r.hosts[1];
  assert.equal(mac.color, MAC_COLOR, 'today\'s [MAC] colour');
  assert.deepEqual({ ...mac }, {
    id: 'mac', label: 'MAC', color: 'violet', kind: 'remote', legacy: true, tunnel: true,
    target: 'mac', port: 22, identityFile: '~/.ssh/k', ssh: 'ssh-test', targetsDir: '~/bb',
  });
  assert.ok(Object.isFrozen(mac));
  // The mac record builds exactly the same ssh command as config.mac did.
  const cfgMac = { target: 'mac', port: 22, identityFile: '~/.ssh/k' };
  assert.deepEqual(paneSshArgs(mac, { remote: 'zsh -l' }), paneSshArgs(cfgMac, { remote: 'zsh -l' }));
  // tunnel stays off unless it is exactly true, as before.
  assert.equal(normaliseHosts({ mac: { target: 'mac', tunnel: 'yes' } }).hosts[1].tunnel, false);
});

test('hosts: the legacy mac block is carried over unchecked (a broken one fails where it is used, as before)', () => {
  const r = normaliseHosts({ mac: { target: '-oProxyCommand=calc' } });
  assert.deepEqual(ids(r), ['pc', 'mac']);
  assert.throws(() => paneSshArgs(r.hosts[1], {}), /mac\.target/);
  assert.throws(() => hostSshArgs(r.hosts[1]), /mac\.target/);
});

test('hosts: hosts[] entries in order, labels and colours defaulted, all fields kept on the hub', () => {
  const r = normaliseHosts({ hosts: [VM, VPS, { id: 'lab-2', target: 'lab2' }] });
  assert.deepEqual(ids(r), ['pc', 'vm', 'vps', 'lab-2']);
  const [, vm, vps, lab] = r.hosts;
  assert.equal(vm.label, 'VM');
  assert.equal(lab.label, 'LAB-2');
  assert.equal(vm.color, 'amber', 'first free palette colour (pc has blue)');
  assert.equal(vps.color, 'rose');
  assert.equal(lab.color, 'teal');
  assert.deepEqual({ ...vps }, { ...VPS, kind: 'remote', tunnel: false });
  assert.equal(vm.port, undefined);
  // A hosts[] mac entry without a colour prefers violet.
  assert.equal(normaliseHosts({ hosts: [{ id: 'mac', target: 'mac' }] }).hosts[1].color, 'violet');
  // Every colour taken: the palette repeats instead of failing.
  const many = Array.from({ length: 8 }, (_, i) => ({ id: `h${i}`, target: `h${i}` }));
  for (const h of normaliseHosts({ hosts: many }).hosts) assert.ok(HOST_COLORS.includes(h.color), h.id);
});

test('hosts: compat rule - hosts[] without mac keeps config.mac; hosts[] with mac wins and config.mac is ignored', () => {
  const merged = normaliseHosts({ mac: { target: 'mac' }, hosts: [VPS] });
  assert.deepEqual(ids(merged), ['pc', 'mac', 'vps'], 'legacy mac right after pc');
  assert.equal(merged.hosts[1].legacy, true);
  assert.deepEqual(merged.warnings, []);

  const wins = normaliseHosts({ mac: { target: 'old-mac', tunnel: true }, macTargetsDir: '~/old', hosts: [VPS, { id: 'mac', target: 'new-mac', color: 'emerald' }] });
  assert.deepEqual(ids(wins), ['pc', 'vps', 'mac']);
  const mac = wins.hosts[2];
  assert.equal(mac.target, 'new-mac');
  assert.equal(mac.legacy, undefined);
  assert.equal(mac.tunnel, false, 'nothing of config.mac leaks into the winning entry');
  assert.equal(mac.targetsDir, undefined);
  assert.equal(mac.color, 'emerald');
  assert.equal(wins.warnings.length, 1);
  assert.match(wins.warnings[0], /config\.mac is ignored/);

  // A hosts[] entry may not take the legacy host's MAC label.
  assert.throws(() => normaliseHosts({ mac: { target: 'mac' }, hosts: [{ id: 'mac2', label: 'MAC', target: 'm2' }] }), /label "MAC" is used twice.*config\.mac/);
});

test('hosts: refused entries - pc, bad ids, labels, colours, targets, ports, identity files, extra keys', () => {
  const bad = (entry, re) => assert.throws(() => normaliseHosts({ hosts: [entry] }), re, JSON.stringify(entry));
  bad({ id: 'pc', target: 'x' }, /built-in local host/);
  bad({ id: 'box', label: 'PC', target: 'x' }, /label PC/);
  for (const id of ['PC', 'Vps', '1vm', '-vm', 'vm_1', 'a'.repeat(17), '', 5, undefined, '__proto__']) bad({ id, target: 'x' }, /\.id must be/);
  for (const label of ['vps', 'TOOLONGXX', 'V PS', '[VPS]', '', 7]) bad({ id: 'vps', label, target: 'x' }, /label must be/);
  bad({ id: 'abcdefghij', target: 'x' }, /label must be/); // an id over 8 characters needs its own label
  for (const color of ['red', '#ff0000', 'var(--mac)', 'amber; background:url(x)', 'AMBER', '', null]) bad({ id: 'vps', color, target: 'x' }, /color must be one of/);
  for (const target of ['-oProxyCommand=calc', 'a b', 'user@host;rm', 'user@@host', '', 'h\n', undefined, 22]) bad({ id: 'vps', target }, /target must be/);
  for (const port of [0, 65536, '22', 22.5, -1, null]) bad({ id: 'vps', target: 'x', port }, /port must be/);
  for (const identityFile of ['', '-oProxyCommand=x', 'a"b', "a'b", 'a\nb', '$(calc)', 'a;b', 'a|b', 'a&b', '`x`', '%USERPROFILE%\\k', 'k*', 5, 'x'.repeat(261)]) {
    bad({ id: 'vps', target: 'x', identityFile }, /identityFile must be/);
  }
  for (const targetsDir of ['../x', '~/a/../b', 'C:\\x', '~/a;b', 'rel/dir', '~x', '']) bad({ id: 'vps', target: 'x', targetsDir }, /targetsDir must be/);
  for (const k of ['ssh', 'command', 'proxyJump', 'options', 'password']) bad({ id: 'vps', target: 'x', [k]: 'y' }, new RegExp(`\\.${k} is not a host setting`));
  bad({ id: 'vps', target: 'x', tunnel: 'yes' }, /tunnel must be true or false/);
  bad({ id: 'vps', target: 'x', tunnel: true }, /only the mac host may have the reverse tunnel/);
  for (const entry of [null, 'vps', ['vps'], 5]) bad(entry, /must be an object/);
});

test('hosts: refused lists - not a list, too many, duplicate ids or labels, two tunnels', () => {
  assert.throws(() => normaliseHosts({ hosts: { vps: VPS } }), /must be a list/);
  assert.throws(() => normaliseHosts({ hosts: 'vps' }), /must be a list/);
  const many = Array.from({ length: MAX_HOSTS + 1 }, (_, i) => ({ id: `h${i}`, target: 'x' }));
  assert.throws(() => normaliseHosts({ hosts: many }), /at most 16/);
  assert.throws(() => normaliseHosts({ hosts: [VM, { id: 'vm', label: 'VM2', target: 'y' }] }), /id "vm" is used twice/);
  assert.throws(() => normaliseHosts({ hosts: [VM, { id: 'vm2', label: 'VM', target: 'y' }] }), /label "VM" is used twice/);
  assert.throws(() => normaliseHosts({ hosts: [{ id: 'mac', target: 'mac', tunnel: true }, { id: 'mac', target: 'm' }] }), /used twice/);
  // Legacy mac with the tunnel next to a hosts[] mac with the tunnel: hosts[] wins, one tunnel.
  const r = normaliseHosts({ mac: { target: 'a', tunnel: true }, hosts: [{ id: 'mac', target: 'b', tunnel: true }] });
  assert.equal(tunnelHost(r.hosts).target, 'b');
  assert.equal(tunnelHost(normaliseHosts({ hosts: [VPS] }).hosts), null);
  assert.deepEqual(normaliseHosts({ hosts: [] }).hosts.length, 1);
});

test('hosts: hostById, isRemoteHost, publicHosts and the registry', () => {
  const reg = hostRegistry({ mac: { target: 'mac' }, hosts: [VPS] });
  assert.equal(reg.hostById('vps').target, 'user@vps.example');
  assert.equal(reg.hostById('pc').kind, 'local');
  for (const id of ['nope', '__proto__', 'constructor', undefined, null, 5, 'PC']) assert.equal(reg.hostById(id), null, String(id));
  assert.equal(reg.isRemoteHost('pc'), false);
  assert.equal(reg.isRemoteHost('mac'), true);
  assert.equal(reg.isRemoteHost('vps'), true);
  assert.equal(reg.isRemoteHost('vm'), false, 'not defined');
  assert.equal(reg.isRemoteHost('toString'), false);
  assert.equal(isRemoteHost(reg.list, 'vps'), true);
  assert.equal(hostById(reg.list, 'mac').label, 'MAC');
  assert.deepEqual(reg.publicHosts(), [
    { id: 'pc', label: 'PC', color: 'blue', kind: 'local' },
    { id: 'mac', label: 'MAC', color: 'violet', kind: 'remote' },
    { id: 'vps', label: 'VPS', color: 'rose', kind: 'remote' },
  ]);
  assert.deepEqual(publicHosts(reg.list), reg.publicHosts());
  const json = JSON.stringify(reg.publicHosts());
  for (const leak of ['vps.example', '2222', 'qmux_vps', 'recon', 'target', 'port', 'identityFile', 'tunnel', 'legacy']) assert.ok(!json.includes(leak), leak);
  assert.ok(Object.isFrozen(reg) && Object.isFrozen(reg.list[0]));
});

test('hosts: ssh argv keeps SSH_BASE first and intact, -p / -i as separate elements after checks', () => {
  const [, vps] = normaliseHosts({ hosts: [VPS] }).hosts;
  const a = hostSshArgs(vps);
  assert.deepEqual(a.slice(0, SSH_BASE.length), SSH_BASE);
  const rest = a.slice(SSH_BASE.length);
  assert.deepEqual(rest.slice(0, 2), ['-p', '2222']);
  assert.equal(rest[2], '-i');
  assert.ok(rest[3].startsWith(os.homedir()) && rest[3].endsWith('qmux_vps'), 'one argv element, ~ expanded');
  assert.deepEqual(rest.slice(4), ['-o', 'IdentitiesOnly=yes']);
  for (const o of ['BatchMode=yes', 'StrictHostKeyChecking=yes', 'ForwardAgent=no', 'ForwardX11=no', 'PermitLocalCommand=no']) assert.ok(a.includes(o), o);
  assert.ok(!a.some((x) => /StrictHostKeyChecking=no|BatchMode=no|ProxyCommand/i.test(x)));
  const [, vm] = normaliseHosts({ hosts: [VM] }).hosts;
  assert.deepEqual(hostSshArgs(vm), SSH_BASE, 'no port or key: SSH_BASE only');
  // A record changed after validation is checked again.
  assert.throws(() => hostSshArgs({ ...vps, target: '-oProxyCommand=calc' }), /hosts\[vps\]\.target/);
  assert.throws(() => hostSshArgs({ ...vps, identityFile: 'a;b' }), /identityFile/);
  assert.throws(() => hostSshArgs({ ...vps, port: '22 -oX' }), /hosts\[vps\]\.port/);
  assert.throws(() => hostSshArgs(normaliseHosts({}).hosts[0]), /not a remote host/);
  assert.throws(() => hostSshArgs(null), /not a remote host/);
});

test('hosts: profileHostProblems names profiles whose host is not defined', () => {
  const { hosts } = normaliseHosts({ hosts: [VPS] });
  assert.deepEqual(profileHostProblems({ a: { host: 'pc' }, b: {}, c: { host: 'vps' } }, hosts), []);
  const p = profileHostProblems({ z: { host: 'mac' }, q: { host: 'vm' } }, hosts);
  assert.equal(p.length, 2);
  assert.match(p[0], /profile "z": host "mac" is not defined/);
  assert.deepEqual(profileHostProblems(undefined, hosts), []);
});

// Stage 12.2 replaced the 12.1 "cannot start panes yet" guard: a profile whose host is not defined
// is refused (and never runs on the PC); a defined remote host runs it over ssh (hosts-runtime tests).
test('panes: a profile for an undefined host is refused, never run on the PC', () => {
  const spawned = [];
  const pm = new PaneManager({
    profiles: { v: { host: 'vps', label: 'vps', remote: 'bash -l', command: 'cmd.exe' } },
    workspaces: { home: { type: 'general', cwd: '~' } }, spawnPty: (o) => { spawned.push(o); return new EventEmitter(); },
  });
  assert.throws(() => pm.spawn({ profile: 'v', workspace: 'home', cols: 80, rows: 24 }), /profile v: host "vps" is not defined/);
  assert.equal(spawned.length, 0);
});

// ---------------------------------------------------------------- interlock

test('interlock: hosts are { id, label, color, kind } only, pc first and local, the rest remote', () => {
  assert.ok(GUARDED.has('hello'));
  const good = hostRegistry({ mac: { target: 'mac' }, hosts: [VPS, VM] }).publicHosts();
  assert.equal(interlockCheck({ t: 'hello', hosts: good }).ok, true);
  assert.equal(interlockCheck({ t: 'hello', hosts: [good[0]] }).ok, true);
  const vps = good[2];
  const swap = (i, e) => good.map((h, j) => (j === i ? e : h));
  for (const [why, hosts] of [
    ['target', swap(2, { ...vps, target: 'user@vps.example' })],
    ['port', swap(2, { ...vps, port: 2222 })],
    ['identityFile', swap(2, { ...vps, identityFile: '~/.ssh/k' })],
    ['targetsDir', swap(2, { ...vps, targetsDir: '~/recon' })],
    ['tunnel', swap(2, { ...vps, tunnel: false })],
    ['legacy', swap(1, { ...good[1], legacy: true })],
    ['ssh', swap(1, { ...good[1], ssh: 'ssh.exe' })],
    ['state is not allowed yet', swap(2, { ...vps, state: 'up' })],
    ['missing colour', swap(2, { id: 'vps', label: 'VPS', kind: 'remote' })],
    ['css colour', swap(2, { ...vps, color: '#ff0000' })],
    ['css var', swap(2, { ...vps, color: 'var(--x)' })],
    ['bad label', swap(2, { ...vps, label: '<b>VPS</b>' })],
    ['bad id', swap(2, { ...vps, id: 'user@vps.example' })],
    ['remote pc', swap(2, { ...vps, id: 'pc' })],
    ['pc not first', [good[1], good[0]]],
    ['no pc', good.slice(1)],
    ['pc remote', swap(0, { ...good[0], kind: 'remote' })],
    ['local vps', swap(2, { ...vps, kind: 'local' })],
    ['other kind', swap(2, { ...vps, kind: 'ssh' })],
    ['duplicate id', [...good, vps]],
    ['entry not object', [good[0], 'vps']],
    ['not a list', { pc: good[0] }],
    ['empty', []],
  ]) assert.equal(interlockCheck({ t: 'hello', hosts }).ok, false, why);
  // The rule holds for any message that carries hosts, not just hello.
  assert.equal(interlockCheck({ t: 'status', hosts: swap(2, { ...vps, target: 'x' }) }).ok, false);
  // A target's scope still has its own hosts count (not a host list).
  assert.equal(interlockCheck({ t: 'target', target: { name: 'acme', hasScope: true, hasRules: false, scope: { hosts: 3, wildcards: 1, outOfScope: 0, pathOnly: 0, ignored: 0 } }, targets: [] }).ok, true);
});

// ---------------------------------------------------------------- a real hub

class FakePty extends EventEmitter {
  constructor(o) { super(); this.opts = o; }
  write() {}
  resize() {}
  kill() { setImmediate(() => this.emit('exit', 1)); }
}

async function withHub(config, fn, extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qmux-s12hosts-'));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const logs = [];
  const ptys = [];
  const hub = await startHub({
    port, open: false, runDir: path.join(root, 'run'), env: {}, log: (l) => logs.push(l),
    config: { port, prefix: 'C-b', defaultProfile: 'sh', defaultWorkspace: 'home', probes: false, burp: false,
      workspaces: { home: { type: 'general', cwd: root } }, ...config },
    spawnPty: (o) => { const p = new FakePty(o); ptys.push(p); return p; }, ...extra,
  });
  const c = await wsConnect({ port, path: `/ws?t=${hub.info.token}` });
  try {
    const hello = await c.waitFor((m) => m.t === 'hello');
    await fn({ hub, hello, logs, ptys, c });
  } finally {
    c.socket.destroy();
    hub.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  }
}

test('hub: a mac-only config sends hello.hosts [PC, MAC] and [MAC] panes get the same ssh command', async () => {
  await withHub({
    mac: { target: 'mac' },
    profiles: { sh: { host: 'pc', label: 'sh', command: 'x' }, z: { host: 'mac', label: 'zsh', remote: 'zsh -l' } },
  }, async ({ hub, hello, logs, ptys, c }) => {
    assert.deepEqual(hello.hosts, [
      { id: 'pc', label: 'PC', color: 'blue', kind: 'local' },
      { id: 'mac', label: 'MAC', color: 'violet', kind: 'remote' },
    ]);
    assert.equal(hub.tunnel, null);
    assert.deepEqual(logs.filter((l) => l.startsWith('hosts:')), []);
    c.send({ t: 'spawn', profile: 'z', workspace: 'home', cols: 80, rows: 24 });
    await c.waitFor((m) => m.t === 'spawned');
    const cmd = ptys.at(-1).opts.command;
    assert.ok(cmd.includes('BatchMode=yes') && /-- mac /.test(cmd), cmd);
  });
});

test('hub: hosts[] plus config.mac -> hello.hosts lists pc, mac, vm, vps with no connection detail', async () => {
  await withHub({
    mac: { target: 'mac' },
    hosts: [VM, VPS],
    profiles: { sh: { host: 'pc', label: 'sh', command: 'x' }, v: { host: 'vps', label: 'vps', remote: 'bash -l' } },
  }, async ({ hello, logs, ptys, c }) => {
    assert.deepEqual(hello.hosts.map((h) => `${h.id}:${h.label}:${h.color}:${h.kind}`), ['pc:PC:blue:local', 'mac:MAC:violet:remote', 'vm:VM:amber:remote', 'vps:VPS:rose:remote']);
    const json = JSON.stringify(hello);
    for (const leak of ['vps.example', 'vm-box', '2222', 'qmux_vps', '~/recon', 'identityFile', 'targetsDir']) assert.ok(!json.includes(leak), leak);
    assert.deepEqual(logs.filter((l) => l.startsWith('hosts:')), []);
    // Stage 12.2: a [VPS] profile starts its pane over ssh (12.1 refused it with "cannot start panes yet").
    c.send({ t: 'spawn', profile: 'v', workspace: 'home', cols: 80, rows: 24 });
    const sp = await c.waitFor((m) => m.t === 'spawned');
    assert.equal(sp.pane.host, 'vps');
    assert.ok(/-- user@vps\.example /.test(ptys.at(-1).opts.command), ptys.at(-1).opts.command);
    assert.ok(!JSON.stringify(sp).includes('vps.example'));
  });
});

// Stage 12.2: an undefined profile host was only logged in 12.1; now it stops the hub.
test('hub: a profile whose host is not defined stops the hub at start with a clear message', () => {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qmux-s12prof-'));
  try {
    assert.throws(() => startHub({ port, open: false, runDir, env: {}, config: { probes: false, burp: false, hosts: [VM],
      profiles: { q: { host: 'nowhere', label: 'q', command: 'x' } } } }), /config: profile "q": host "nowhere" is not defined/);
    // A mac profile without config.mac or a hosts[] mac entry is refused the same way.
    assert.throws(() => startHub({ port, open: false, runDir, env: {}, config: { probes: false, burp: false,
      profiles: { z: { host: 'mac', label: 'zsh', remote: 'zsh -l' } } } }), /profile "z": host "mac" is not defined/);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test('hub: a hosts[] mac entry wins over config.mac (warning logged) and keeps its own tunnel', async () => {
  const calls = [];
  const tunnelSpawn = (exe, args) => {
    calls.push(args);
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => setImmediate(() => child.emit('exit', null));
    return child;
  };
  await withHub({
    mac: { target: 'old-mac' },
    hosts: [{ id: 'mac', target: 'new-mac', port: 2200, tunnel: true }],
    profiles: { sh: { host: 'pc', label: 'sh', command: 'x' }, z: { host: 'mac', label: 'zsh', remote: 'zsh -l' } },
  }, async ({ hub, hello, logs, ptys, c }) => {
    assert.deepEqual(hello.hosts.map((h) => h.id), ['pc', 'mac']);
    assert.ok(logs.some((l) => /config\.mac is ignored/.test(l)));
    assert.ok(hub.tunnel);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].slice(0, 2 + SSH_BASE.length), ['-N', '-T', ...SSH_BASE]);
    assert.equal(calls[0].at(-1), 'new-mac');
    assert.ok(calls[0].join(' ').includes('-p 2200'));
    c.send({ t: 'spawn', profile: 'z', workspace: 'home', cols: 80, rows: 24 });
    await c.waitFor((m) => m.t === 'spawned');
    const cmd = ptys.at(-1).opts.command;
    assert.ok(/-- new-mac /.test(cmd) && !cmd.includes('old-mac'), cmd);
  }, { tunnelSpawn });
});

test('hub: a bad hosts[] entry stops the hub at start with a clear message', async () => {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qmux-s12bad-'));
  try {
    assert.throws(() => startHub({ port, open: false, runDir, env: {}, config: { probes: false, burp: false, hosts: [{ id: 'pc', target: 'x' }] } }), /built-in local host/);
    assert.throws(() => startHub({ port, open: false, runDir, env: {}, config: { probes: false, burp: false, hosts: [{ id: 'vps', target: 'x', color: '#f00' }] } }), /color must be one of/);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});
