// Remote side of qmux: ssh command lines for remote panes ([MAC], and since stage 12 every
// hosts[] host such as [VM] or [VPS]), the Mac reverse tunnel and shortlist read, and the transport
// (loopback or tailscale) the hub binds to. Pure functions, so the tests can check every rule.
import fs from 'node:fs';
import os from 'node:os';

// ---------------------------------------------------------------- transport

// Tailscale hands out addresses from the carrier-grade NAT block 100.64.0.0/10 only.
export function isTailscaleAddress(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(ip));
  if (!m) return false;
  const o = m.slice(1).map(Number);
  if (o.some((x) => x > 255)) return false;
  return o[0] === 100 && o[1] >= 64 && o[1] <= 127;
}

export function detectTailscaleAddress(ifaces = os.networkInterfaces()) {
  for (const list of Object.values(ifaces || {})) {
    for (const a of list || []) {
      if ((a.family === 'IPv4' || a.family === 4) && !a.internal && isTailscaleAddress(a.address)) return a.address;
    }
  }
  return null;
}

// Addresses to listen on. Loopback always; the Tailscale address only in tailscale mode.
// Never a wildcard: anything that is not loopback or a Tailscale address is refused.
export function bindAddresses(config = {}, ifaces) {
  const mode = config.transport || 'loopback';
  if (mode === 'loopback') return ['127.0.0.1'];
  if (mode !== 'tailscale') throw new Error(`unknown transport: ${mode} (use loopback or tailscale)`);
  const wanted = config.tailscaleAddress || detectTailscaleAddress(ifaces);
  if (!wanted) throw new Error('transport is tailscale but no Tailscale address (100.64.0.0/10) was found');
  if (!isTailscaleAddress(wanted)) throw new Error(`not a Tailscale address: ${wanted}`);
  return ['127.0.0.1', wanted];
}

// ---------------------------------------------------------------- ssh

export const SAFE_TARGET = /^(?:[A-Za-z0-9_][A-Za-z0-9._-]*@)?[A-Za-z0-9_][A-Za-z0-9._-]*$/; // also checks hosts[] (stage 12)
const SAFE_REMOTE = /^[A-Za-z0-9 _./=:,+-]+$/;
export const SAFE_CWD = /^(~|~\/[A-Za-z0-9 _./-]*|\/[A-Za-z0-9 _./-]*)$/; // also checks runtime workspaces (stage 9)

// Options every qmux ssh carries: keys only, no prompts, known hosts only, nothing forwarded,
// and keepalives so a dead link is noticed in about 45 s instead of hanging forever.
export const SSH_BASE = [
  '-o', 'BatchMode=yes',
  '-o', 'StrictHostKeyChecking=yes',
  '-o', 'ServerAliveInterval=15',
  '-o', 'ServerAliveCountMax=3',
  '-o', 'ConnectTimeout=10',
  '-o', 'ForwardAgent=no',
  '-o', 'ForwardX11=no',
  '-o', 'PermitLocalCommand=no',
];

// The ssh options of one remote host after SSH_BASE, checked first. `host` is the legacy config.mac
// block or a host record of hosts.js (stage 12: [MAC], [VM], [VPS], ...); errors name it as config
// does (mac.target, hosts[vps].target). hosts[] entries passed the stricter checks of hosts.js at load.
function checkMac(mac) {
  if (!mac || typeof mac !== 'object') throw new Error('config.mac is missing: set mac.target to an ssh host alias');
  const where = typeof mac.id === 'string' && !mac.legacy ? `hosts[${mac.id}]` : 'mac';
  if (typeof mac.target !== 'string' || !SAFE_TARGET.test(mac.target)) {
    throw new Error(`${where}.target must be an ssh host alias or user@host (letters, digits, . _ -)`);
  }
  return hostSshOptions(mac, where);
}

// The per-host ssh options after SSH_BASE: `-p <port>` and `-i <identityFile> -o IdentitiesOnly=yes`,
// each value its own argv element (never a shell string), checked first. `where` names the host in
// errors (mac.port, hosts[vps].port). hosts[] entries pass the stricter checks of hosts.js first.
export function hostSshOptions(host, where = 'mac') {
  const out = [];
  if (host.port !== undefined) {
    if (!Number.isInteger(host.port) || host.port < 1 || host.port > 65535) throw new Error(`${where}.port must be 1..65535`);
    out.push('-p', String(host.port));
  }
  if (host.identityFile !== undefined) {
    if (typeof host.identityFile !== 'string' || !host.identityFile || /["\r\n]/.test(host.identityFile) || host.identityFile.startsWith('-')) {
      throw new Error(`${where}.identityFile must be a plain path`);
    }
    out.push('-i', host.identityFile.replace(/^~(?=[\\/])/, os.homedir()), '-o', 'IdentitiesOnly=yes');
  }
  return out;
}

// ---------------------------------------------------------------- persistent (tmux) panes

// A profile with persist: "tmux" runs its program inside a tmux session on its remote host, so a
// long job survives a dropped link: the reconnecting ssh attaches to the same session
// (new-session -A). Without tmux on the host the pane falls back to the plain program. Session
// names: qmux-<pane id> on the mac host (as before stage 12), qmux-<host id>-<pane id> on any other
// remote host ([VM], [VPS], ...). Non-interactive ssh commands do not read ~/.zprofile, so
// Homebrew's folders are added to PATH (harmless where they do not exist).
const TMUX_PATH = 'export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"';
const SESSION_HOST = /^[a-z][a-z0-9-]{0,15}$/; // hosts.js HOST_ID
export const TMUX_SESSION = /^qmux-(?:[a-z][a-z0-9-]{0,15}-)?[1-9][0-9]*$/;

export function checkPersist(persist) {
  if (persist === undefined || persist === null || persist === '' || persist === 'tmux') return persist || null;
  throw new Error(`unknown persist mode: ${persist} (use "tmux" or leave it out)`);
}

export function tmuxSessionName(id, hostId = 'mac') {
  if (!Number.isInteger(id) || id < 1) throw new Error('invalid pane id');
  if (hostId === 'mac') return `qmux-${id}`;
  if (typeof hostId !== 'string' || !SESSION_HOST.test(hostId) || hostId === 'pc') throw new Error('invalid host id for a tmux session');
  return `qmux-${hostId}-${id}`;
}

// The command a remote pane ([MAC], [VM], [VPS], ...) runs on its host: change to the workspace
// folder, then the profile's program, inside tmux when session is given. env adds QMUX_* variables
// (plain values only); mkdir creates the folder first (a target's recon folder on the host).
// macCwd is the remote folder for this host (the name is kept from the Mac-only stages).
export function remoteCommand(remote, macCwd, { session, env, mkdir = false } = {}) {
  const custom = remote !== undefined && remote !== '';
  if (custom && !SAFE_REMOTE.test(remote)) throw new Error(`unsafe remote command: ${remote}`);
  const vars = Object.entries(env || {});
  for (const [k, v] of vars) {
    if (!/^QMUX_[A-Z0-9_]{1,32}$/.test(k) || !/^[A-Za-z0-9._-]{1,253}$/.test(String(v))) throw new Error(`unsafe env: ${k}`);
  }
  const assign = vars.map(([k, v]) => `${k}='${v}'`).join(' ');
  const plain = custom ? remote : 'exec "$SHELL" -l';
  let prog = plain;
  if (session !== undefined) {
    if (!TMUX_SESSION.test(session)) throw new Error(`invalid tmux session: ${session}`);
    // A new tmux session does not inherit the client's variables, so they go in with env(1).
    const run = custom ? remote : '"$SHELL" -l';
    const inner = assign ? ` env ${assign} ${run}` : custom ? ` ${remote}` : '';
    prog = `${TMUX_PATH}; if command -v tmux >/dev/null 2>&1; then exec tmux new-session -A -s ${session}${inner}; fi; ${custom ? `exec ${remote}` : plain}`;
  }
  if (assign) prog = `export ${assign}; ${prog}`;
  if (macCwd === undefined || macCwd === '') return prog;
  if (!SAFE_CWD.test(macCwd)) throw new Error(`unsafe mac cwd: ${macCwd}`);
  const dir = macCwd === '~' ? '"$HOME"' : macCwd.startsWith('~/') ? `"$HOME"/'${macCwd.slice(2)}'` : `'${macCwd}'`;
  return `${mkdir ? `mkdir -p ${dir} 2>/dev/null; ` : ''}cd ${dir} 2>/dev/null; ${prog}`;
}

// Arguments for a remote pane: a terminal on its host (config.mac or a hosts.js record), with all
// forwarding switched off. SSH_BASE comes first and unchanged; -p / -i are separate argv elements.
export function paneSshArgs(mac, { remote, macCwd, session, env, mkdir } = {}) {
  return ['-tt', ...SSH_BASE, '-o', 'ClearAllForwardings=yes', ...checkMac(mac), '--', mac.target,
    remoteCommand(remote, macCwd, { session, env, mkdir })];
}

// Arguments for the one-off ssh that ends a persistent pane's tmux session when the pane is
// killed or closed on purpose. No terminal; a missing session or a missing tmux is not an error.
export function tmuxKillArgs(mac, session) {
  if (!TMUX_SESSION.test(String(session))) throw new Error(`invalid tmux session: ${session}`);
  return ['-T', ...SSH_BASE, '-o', 'ClearAllForwardings=yes', ...checkMac(mac), '--', mac.target,
    `${TMUX_PATH}; tmux kill-session -t =${session} 2>/dev/null; true`];
}

// ---------------------------------------------------------------- shortlist hand-off (stage 8)

// Exit code of the remote command when the target has no shortlist.json on the Mac yet.
export const SHORTLIST_NO_FILE = 3;
const SAFE_TARGET_NAME = /^[A-Za-z0-9][A-Za-z0-9.-]{0,253}$/;
const SAFE_MAC_DIR = /^(~|~\/[A-Za-z0-9._/-]+|\/[A-Za-z0-9._/-]+)$/;

// Arguments for the one-way read of <macTargetsDir>/<target>/shortlist.json on the Mac. Mac -> PC
// only: no terminal, no stdin (-n), every forwarding off, and the remote side only tests the file
// and prints at most maxBytes + 1 bytes of it (head -c), so an oversized file is detected here.
export function shortlistSshArgs(mac, macTargetsDir, target, maxBytes) {
  if (typeof target !== 'string' || !SAFE_TARGET_NAME.test(target) || target.includes('..')) throw new Error('invalid target name');
  if (typeof macTargetsDir !== 'string' || !SAFE_MAC_DIR.test(macTargetsDir) || macTargetsDir.split('/').includes('..')) {
    throw new Error('unsafe macTargetsDir');
  }
  if (!Number.isInteger(maxBytes) || maxBytes < 1) throw new Error('invalid size limit');
  const rel = `${macTargetsDir.replace(/\/+$/, '')}/${target}/shortlist.json`;
  const quoted = rel.startsWith('~/') ? `"$HOME"/'${rel.slice(2)}'` : `'${rel}'`;
  const cmd = `f=${quoted}; [ -f "$f" ] || exit ${SHORTLIST_NO_FILE}; exec head -c ${maxBytes + 1} -- "$f"`;
  return ['-n', '-T', ...SSH_BASE, '-o', 'ClearAllForwardings=yes', ...checkMac(mac), '--', mac.target, cmd];
}

// Arguments for the reverse tunnel that lets the Mac reach the hub at its own 127.0.0.1:<port>.
export function tunnelSshArgs(mac, port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid port');
  return ['-N', '-T', ...SSH_BASE, '-o', 'ExitOnForwardFailure=yes', ...checkMac(mac),
    '-R', `127.0.0.1:${port}:127.0.0.1:${port}`, '--', mac.target];
}

export function findSsh(mac = {}) {
  if (mac.ssh) return mac.ssh;
  const sys = 'C:\\Windows\\System32\\OpenSSH\\ssh.exe';
  return process.platform === 'win32' && fs.existsSync(sys) ? sys : 'ssh';
}

// Windows command line from argv, with the quoting rules of CommandLineToArgvW / the MSVC runtime.
export function quoteWindowsArg(arg) {
  const s = String(arg);
  if (s !== '' && !/[\s"]/.test(s)) return s;
  let out = '"';
  let slashes = 0;
  for (const ch of s) {
    if (ch === '\\') { slashes++; continue; }
    if (ch === '"') { out += '\\'.repeat(slashes * 2 + 1) + '"'; slashes = 0; continue; }
    out += '\\'.repeat(slashes) + ch;
    slashes = 0;
  }
  return out + '\\'.repeat(slashes * 2) + '"';
}

export function windowsCommandLine(exe, args) {
  return [exe, ...args].map(quoteWindowsArg).join(' ');
}
