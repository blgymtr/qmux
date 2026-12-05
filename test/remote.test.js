// Rules for the Mac side: Windows quoting, ssh argument checks, the remote command,
// Tailscale address ranges and the addresses the hub may bind to.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import {
  isTailscaleAddress, detectTailscaleAddress, bindAddresses, SSH_BASE,
  paneSshArgs, tunnelSshArgs, remoteCommand, quoteWindowsArg, windowsCommandLine,
  tmuxKillArgs, checkPersist, tmuxSessionName,
} from '../src/remote.js';

const win = process.platform === 'win32';

// ---------------------------------------------------------------- Windows quoting

test('quoteWindowsArg: plain words stay bare, the rest is quoted', () => {
  assert.equal(quoteWindowsArg('abc'), 'abc');
  assert.equal(quoteWindowsArg('C:\\dir\\x.exe'), 'C:\\dir\\x.exe');
  assert.equal(quoteWindowsArg(''), '""');
  assert.equal(quoteWindowsArg('a b'), '"a b"');
  assert.equal(quoteWindowsArg('a\tb'), '"a\tb"');
  assert.equal(quoteWindowsArg('a"b'), '"a\\"b"');
  assert.equal(quoteWindowsArg('a\\"b'), '"a\\\\\\"b"');   // a\"b -> "a\\\"b"
  assert.equal(quoteWindowsArg('C:\\x y\\'), '"C:\\x y\\\\"'); // trailing backslash doubled
  assert.equal(quoteWindowsArg('x\\\\y z'), '"x\\\\y z"');     // inner backslashes untouched
  assert.equal(quoteWindowsArg(7), '7');
});

test('windowsCommandLine: round-trips through a real Windows process', { skip: !win }, () => {
  const args = ['plain', '', 'two words', 'quote"inside', 'tail\\', 'tail space\\', 'a\\"b', '"', '\\\\server\\share x',
    'cd "$HOME"/\'bb\' 2>/dev/null; zsh -l'];
  const script = 'process.stdout.write(JSON.stringify(process.argv.slice(1)))';
  const line = windowsCommandLine('-e', [script, ...args]);
  const r = spawnSync(process.execPath, [line], { windowsVerbatimArguments: true, argv0: quoteWindowsArg(process.execPath), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), args);
});

// ---------------------------------------------------------------- ssh arguments

test('paneSshArgs: terminal, safe options, no forwarding, target after --', () => {
  const a = paneSshArgs({ target: 'mac' }, { remote: 'zsh -l' });
  assert.equal(a[0], '-tt');
  for (let i = 0; i < SSH_BASE.length; i++) assert.equal(a[i + 1], SSH_BASE[i]);
  for (const opt of ['BatchMode=yes', 'StrictHostKeyChecking=yes', 'ForwardAgent=no', 'ForwardX11=no',
    'PermitLocalCommand=no', 'ClearAllForwardings=yes', 'ServerAliveInterval=15']) {
    assert.ok(a.includes(opt), opt);
  }
  assert.deepEqual(a.slice(-3), ['--', 'mac', 'zsh -l']);
  assert.ok(!a.includes('-A') && !a.includes('-R') && !a.includes('-L'));
});

test('paneSshArgs: refuses targets that ssh would read as options or that hide extra hosts', () => {
  for (const target of ['-oProxyCommand=calc', '-oProxyCommand', '-p', 'a b', 'mac;calc', 'user@@mac', '@mac',
    'mac@', 'a/b', '', 'mac\n', '.hidden', undefined, 42]) {
    assert.throws(() => paneSshArgs({ target }), /mac\.target/, String(target));
  }
  assert.throws(() => paneSshArgs(null), /config\.mac is missing/);
  assert.throws(() => paneSshArgs(undefined), /config\.mac is missing/);
  assert.deepEqual(paneSshArgs({ target: 'me@mac-mini.local' }).slice(-3, -1), ['--', 'me@mac-mini.local']);
});

test('paneSshArgs: port and identity file', () => {
  const a = paneSshArgs({ target: 'mac', port: 2222 });
  assert.deepEqual(a.slice(a.indexOf('-p'), a.indexOf('-p') + 2), ['-p', '2222']);
  for (const port of [0, 65536, -1, 22.5, '22', NaN]) {
    assert.throws(() => paneSshArgs({ target: 'mac', port }), /mac\.port/, String(port));
  }
  const b = paneSshArgs({ target: 'mac', identityFile: '~/.ssh/qmux_mac' });
  const i = b.indexOf('-i');
  assert.ok(b[i + 1].startsWith(os.homedir()), b[i + 1]);
  assert.ok(b[i + 1].endsWith('qmux_mac'));
  assert.deepEqual(b.slice(i + 2, i + 4), ['-o', 'IdentitiesOnly=yes']);
  for (const identityFile of ['', '-oProxyCommand=x', 'a"b', 'a\nb', 5]) {
    assert.throws(() => paneSshArgs({ target: 'mac', identityFile }), /identityFile/, String(identityFile));
  }
});

test('remoteCommand: default login shell, profile program, workspace folder', () => {
  assert.equal(remoteCommand(), 'exec "$SHELL" -l');
  assert.equal(remoteCommand(''), 'exec "$SHELL" -l');
  assert.equal(remoteCommand('zsh -l'), 'zsh -l');
  assert.equal(remoteCommand('zsh -l', '~'), 'cd "$HOME" 2>/dev/null; zsh -l');
  assert.equal(remoteCommand('zsh -l', '~/bug bounty'), 'cd "$HOME"/\'bug bounty\' 2>/dev/null; zsh -l');
  assert.equal(remoteCommand(undefined, '/tmp/x'), 'cd \'/tmp/x\' 2>/dev/null; exec "$SHELL" -l');
});

test('remoteCommand: refuses shell syntax in the program and the folder', () => {
  for (const r of ['ls; rm -rf ~', 'a && b', 'a | b', '$(id)', '`id`', 'a"b', "a'b", 'a\nb', 'a > f', 'a & b', 'x*']) {
    assert.throws(() => remoteCommand(r), /unsafe remote command/, r);
  }
  for (const d of ["~/a'b", 'rel/path', '~x', '$HOME', '/tmp;id', '/a`b`', '~/$(id)', '/a\nb', '/a"b']) {
    assert.throws(() => remoteCommand('zsh', d), /unsafe mac cwd/, d);
  }
});

test('tunnelSshArgs: reverse forward on loopback only, no shell, fails on forward failure', () => {
  const a = tunnelSshArgs({ target: 'mac' }, 7777);
  assert.equal(a[0], '-N');
  assert.ok(a.includes('-T'));
  assert.ok(a.includes('ExitOnForwardFailure=yes'));
  assert.ok(a.includes('BatchMode=yes'));
  const r = a.indexOf('-R');
  assert.equal(a[r + 1], '127.0.0.1:7777:127.0.0.1:7777');
  assert.deepEqual(a.slice(-2), ['--', 'mac']);
  assert.ok(!a.includes('-tt'));
  for (const port of [0, 70000, '7777', 1.5, undefined]) assert.throws(() => tunnelSshArgs({ target: 'mac' }, port), /invalid port/);
  assert.throws(() => tunnelSshArgs({ target: '-oProxyCommand=x' }, 7777), /mac\.target/);
});

// ---------------------------------------------------------------- transport

test('isTailscaleAddress: exactly 100.64.0.0/10', () => {
  for (const ip of ['100.64.0.0', '100.64.0.1', '100.100.100.100', '100.127.255.255']) assert.equal(isTailscaleAddress(ip), true, ip);
  for (const ip of ['100.63.255.255', '100.128.0.0', '100.200.1.1', '10.0.0.1', '192.168.1.10', '127.0.0.1', '0.0.0.0',
    '100.64.0.256', '100.64.1', '100.64.0.1.5', ' 100.64.0.1', '100.64.0.1 ', '0100.64.0.1', 'fd7a:115c:a1e0::1', '', null, undefined]) {
    assert.equal(isTailscaleAddress(ip), false, String(ip));
  }
});

const IFACES = {
  Ethernet: [{ family: 'IPv4', address: '192.168.1.20', internal: false }, { family: 'IPv6', address: 'fe80::1', internal: false }],
  Loopback: [{ family: 'IPv4', address: '127.0.0.1', internal: true }],
  Tailscale: [{ family: 'IPv6', address: 'fd7a:115c:a1e0::5', internal: false }, { family: 'IPv4', address: '100.101.102.103', internal: false }],
};

test('detectTailscaleAddress: picks the external IPv4 in 100.64.0.0/10', () => {
  assert.equal(detectTailscaleAddress(IFACES), '100.101.102.103');
  assert.equal(detectTailscaleAddress({ Ethernet: IFACES.Ethernet }), null);
  assert.equal(detectTailscaleAddress({ x: [{ family: 'IPv4', address: '100.70.0.1', internal: true }] }), null);
  assert.equal(detectTailscaleAddress({ x: [{ family: 4, address: '100.70.0.1', internal: false }] }), '100.70.0.1');
  assert.equal(detectTailscaleAddress({}), null);
  assert.equal(detectTailscaleAddress(null), null);
});

test('bindAddresses: loopback by default, never a wildcard or a LAN address', () => {
  assert.deepEqual(bindAddresses({}, IFACES), ['127.0.0.1']);
  assert.deepEqual(bindAddresses({ transport: 'loopback', tailscaleAddress: '100.64.0.9' }, IFACES), ['127.0.0.1']);
  for (const transport of ['lan', 'all', '0.0.0.0', 'TAILSCALE']) {
    assert.throws(() => bindAddresses({ transport }, IFACES), /unknown transport/, transport);
  }
  for (const tailscaleAddress of ['0.0.0.0', '::', '192.168.1.20', '10.0.0.5', '100.128.0.1', '127.0.0.1', 'localhost']) {
    assert.throws(() => bindAddresses({ transport: 'tailscale', tailscaleAddress }, IFACES), /not a Tailscale address/, tailscaleAddress);
  }
});

test('bindAddresses: tailscale mode adds exactly one Tailscale address', () => {
  assert.deepEqual(bindAddresses({ transport: 'tailscale' }, IFACES), ['127.0.0.1', '100.101.102.103']);
  assert.deepEqual(bindAddresses({ transport: 'tailscale', tailscaleAddress: '100.64.5.6' }, IFACES), ['127.0.0.1', '100.64.5.6']);
  assert.throws(() => bindAddresses({ transport: 'tailscale' }, { Ethernet: IFACES.Ethernet }), /no Tailscale address/);
  assert.throws(() => bindAddresses({ transport: 'tailscale', tailscaleAddress: '' }, {}), /no Tailscale address/);
});

// ---------------------------------------------------------------- persistent (tmux) panes

test('remoteCommand: tmux session wraps the program and falls back without tmux', () => {
  const c = remoteCommand('zsh -l', '~/bb', { session: 'qmux-3' });
  assert.equal(c, 'cd "$HOME"/\'bb\' 2>/dev/null; export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"; '
    + 'if command -v tmux >/dev/null 2>&1; then exec tmux new-session -A -s qmux-3 zsh -l; fi; exec zsh -l');
  const d = remoteCommand(undefined, undefined, { session: 'qmux-12' });
  assert.match(d, /then exec tmux new-session -A -s qmux-12; fi; exec "\$SHELL" -l$/);
  for (const session of ['qmux-0', 'qmux-1;id', 'other', 'qmux-', '-qmux-1', 'qmux-1 x']) {
    assert.throws(() => remoteCommand('zsh', undefined, { session }), /invalid tmux session/, session);
  }
  assert.throws(() => remoteCommand('zsh; id', undefined, { session: 'qmux-1' }), /unsafe remote command/);
});

test('paneSshArgs and tmuxKillArgs: session name, no terminal for the cleanup', () => {
  assert.match(paneSshArgs({ target: 'mac' }, { remote: 'zsh -l', session: 'qmux-4' }).at(-1), /new-session -A -s qmux-4 zsh -l/);
  const k = tmuxKillArgs({ target: 'mac' }, 'qmux-4');
  assert.equal(k[0], '-T');
  assert.ok(!k.includes('-tt'));
  assert.ok(k.includes('BatchMode=yes') && k.includes('ClearAllForwardings=yes'));
  assert.deepEqual(k.slice(-3, -1), ['--', 'mac']);
  assert.match(k.at(-1), /tmux kill-session -t =qmux-4 2>\/dev\/null; true$/);
  for (const s of ['qmux-0', 'x', 'qmux-1;id']) assert.throws(() => tmuxKillArgs({ target: 'mac' }, s), /invalid tmux session/);
  assert.throws(() => tmuxKillArgs({ target: '-oProxyCommand=x' }, 'qmux-1'), /mac\.target/);
});

test('checkPersist and tmuxSessionName', () => {
  assert.equal(checkPersist(undefined), null);
  assert.equal(checkPersist('tmux'), 'tmux');
  for (const p of ['screen', 'TMUX', true, 1]) assert.throws(() => checkPersist(p), /unknown persist mode/);
  assert.equal(tmuxSessionName(7), 'qmux-7');
  for (const id of [0, -1, 1.5, '3']) assert.throws(() => tmuxSessionName(id), /invalid pane id/);
});

// ---------------------------------------------------------------- target env and folder

test('remoteCommand: target variables and a created recon folder', () => {
  const env = { QMUX_TARGET: 'acme.example', QMUX_MAX_RPS: '9' };
  assert.equal(remoteCommand('zsh -l', '~/bugbounty-recon/acme.example', { env, mkdir: true }),
    `mkdir -p "$HOME"/'bugbounty-recon/acme.example' 2>/dev/null; cd "$HOME"/'bugbounty-recon/acme.example' 2>/dev/null; `
    + `export QMUX_TARGET='acme.example' QMUX_MAX_RPS='9'; zsh -l`);
  const t = remoteCommand(undefined, undefined, { env, session: 'qmux-2' });
  assert.match(t, /^export QMUX_TARGET='acme\.example' QMUX_MAX_RPS='9'; /);
  assert.match(t, /new-session -A -s qmux-2 env QMUX_TARGET='acme\.example' QMUX_MAX_RPS='9' "\$SHELL" -l; fi; exec "\$SHELL" -l$/);
  for (const bad of [{ QMUX_TARGET: "a'b" }, { QMUX_TARGET: 'a b' }, { QMUX_TARGET: '$(id)' }, { PATH: '/x' }, { qmux_x: '1' }, { QMUX_TARGET: '' }]) {
    assert.throws(() => remoteCommand('zsh', undefined, { env: bad }), /unsafe env/, JSON.stringify(bad));
  }
  assert.ok(!paneSshArgs({ target: 'mac' }, { remote: 'zsh -l', env }).join(' ').match(/headers\.json|tokens\.json/));
});
