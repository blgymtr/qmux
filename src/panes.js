// Pane registry. A pane is one process (a PTY) plus the metadata every client sees:
//   id, host (pc or a remote host id: mac, vm, vps, ...), workspace, workspaceType, profile, title,
//   state (running | idle | needs_input | reconnecting | exited), cols, rows, pid, exitCode, target?,
//   customTitle? (stage 14: true while select-pane -T pins the title).
// A remote pane ([MAC], and since stage 12 every hosts[] host) is an ssh client; when ssh drops
// (exit 255) it reconnects in place (state reconnecting). A remote profile with persist: "tmux"
// runs inside a tmux session on its host (qmux-<id> on the Mac, qmux-<host id>-<id> elsewhere), so
// jobs survive a drop; kill and close end that session, a hub shutdown leaves it running.
// A profile whose host is not a defined host is refused: it never falls back to the PC.
// State rules (docs/DESIGN.md): output within idleMs = running; silence = idle;
// a bell or an OSC 9 / OSC 777 notification = needs_input until the next input;
// process gone = exited. Exited panes stay listed until a client closes them.
import { EventEmitter } from 'node:events';
import { spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { Pty, clampSize } from './pty.js';
import { Screen } from './screen.js';
import { paneSshArgs, tmuxKillArgs, tmuxSessionName, checkPersist, findSsh, windowsCommandLine } from './remote.js';
import { normaliseHosts, hostById, LOCAL_HOST_ID } from './hosts.js';
import { remoteCwd } from './workspaces.js';
import { redactText, MASK } from './redact.js';

// ssh exits with 255 when the connection fails or drops. A remote pane then reconnects in place,
// keeping its id and scrollback, with a growing pause; it gives up after this many failed tries.
// A try counts as failed unless ssh stayed up for LINK_STABLE_MS: output alone proves nothing,
// since ConPTY writes its own start-up sequences and ssh prints its error before exiting.
export const RECONNECT_DELAYS = [1000, 2000, 4000, 8000, 15000, 30000];
export const RECONNECT_GIVE_UP = 12;
export const LINK_STABLE_MS = 10_000;

const MAX_OSC = 512;
const CLEANUP_TIMEOUT_MS = 20_000;

// Pane titles (stage 14). Every title reaches every page and the CLI (pane / panes / spawned / hello,
// list-panes, choose-tree, find-window), so each one is cleaned here, where it is set: control
// characters (C0, DEL, C1) removed, cut to `max` characters and masked by redact.js (a private key
// marker too), so a title never leaves the hub unmasked. OSC 0 / 2 titles keep up to 200
// characters as before; select-pane -T pins at most TITLE_MAX.
export const TITLE_MAX = 120;
export const OSC_TITLE_MAX = 200;
const KEY_MARK = /BEGIN [A-Z ]*PRIVATE KEY/gi;
export function cleanTitle(raw, max = OSC_TITLE_MAX) {
  // Masked before the cut (a cut could hide part of a secret from the patterns) and again after it
  // (a cut can end a word right where a pattern wants a word boundary).
  let s = redactText(String(raw ?? '').replace(/[\x00-\x1f\x7f-\x9f]/g, '').trim());
  s = redactText(s.slice(0, max)).trim();
  for (let i = 0; i < 8 && /BEGIN [A-Z ]*PRIVATE KEY/i.test(s); i++) s = s.replace(KEY_MARK, MASK);
  return s;
}

// How notices in a remote pane name its host: "the Mac" as before stage 12, "[VPS]" elsewhere.
const hostName = (host) => (host.id === 'mac' ? 'the Mac' : `[${host.label}]`);

// Runs a short ssh command (no terminal) in the background; stops it if the host does not answer.
function runSshDefault(exe, args) {
  const child = nodeSpawn(exe, args, { stdio: 'ignore', windowsHide: true });
  child.on('error', () => {});
  const timer = setTimeout(() => { try { child.kill(); } catch {} }, CLEANUP_TIMEOUT_MS);
  timer.unref?.();
  child.on('exit', () => clearTimeout(timer));
  return child;
}

export function resolveCwd(cwd) {
  if (!cwd || cwd === '~') return os.homedir();
  try { if (fs.statSync(cwd).isDirectory()) return cwd; } catch {}
  return os.homedir();
}

// Scans output for bells, notifications and title changes. Keeps escape state across chunks.
export class SignalScanner {
  constructor() { this.mode = 0; this.osc = ''; } // 0 normal, 1 after ESC, 2 in OSC, 3 OSC after ESC

  // Returns { bell, notify, title } found in this chunk (title is the last one set, or undefined).
  scan(buf) {
    const found = { bell: false, notify: false, title: undefined };
    for (let i = 0; i < buf.length; i++) {
      const b = buf[i];
      if (this.mode === 0) {
        if (b === 0x1b) this.mode = 1;
        else if (b === 0x07) found.bell = true;
      } else if (this.mode === 1) {
        if (b === 0x5d) { this.mode = 2; this.osc = ''; } // ESC ]
        else this.mode = b === 0x1b ? 1 : 0;
      } else if (this.mode === 2) {
        if (b === 0x07) this._endOsc(found);
        else if (b === 0x1b) this.mode = 3;
        else if (this.osc.length < MAX_OSC) this.osc += String.fromCharCode(b);
      } else { // mode 3: expecting '\' to finish ST
        if (b === 0x5c) this._endOsc(found);
        else { this.mode = b === 0x1b ? 1 : 0; this.osc = ''; }
      }
    }
    return found;
  }

  _endOsc(found) {
    this.mode = 0;
    const raw = this.osc;
    this.osc = '';
    const sep = raw.indexOf(';');
    const num = sep < 0 ? raw : raw.slice(0, sep);
    const body = sep < 0 ? '' : raw.slice(sep + 1);
    if (num === '0' || num === '2') {
      found.title = Buffer.from(body, 'latin1').toString('utf8').replace(/[\x00-\x1f\x7f]/g, '').slice(0, 200);
    } else if (num === '777' || (num === '9' && !/^\d+;/.test(body))) {
      // OSC 9;4;... is a progress report (Windows Terminal / ConEmu), not a notification.
      found.notify = true;
    }
  }
}

export class PaneManager extends EventEmitter {
  // hosts: the hub's host list (hosts.js records, pc first) or its registry. Without it the list is
  // pc plus `mac` (the legacy config.mac block) when given, exactly as before stage 12.
  constructor({ profiles, workspaces, mac = null, hosts = null, spawnPty = (opts) => new Pty(opts), idleMs = 2000,
    reconnectDelays = RECONNECT_DELAYS, runSsh = runSshDefault, stableMs = LINK_STABLE_MS }) {
    super();
    this.stableMs = stableMs;
    this.runSsh = runSsh;
    this.hosts = Array.isArray(hosts) ? hosts : hosts && Array.isArray(hosts.list) ? hosts.list : normaliseHosts({ mac }).hosts;
    this.reconnectDelays = reconnectDelays;
    this.profiles = profiles;
    this.workspaces = workspaces;
    this.spawnPty = spawnPty;
    this.idleMs = idleMs;
    this.panes = new Map();
    this.nextId = 1;
  }

  catalog() {
    const profiles = Object.entries(this.profiles).map(([id, p]) => ({ id, host: p.host, label: p.label || id }));
    const workspaces = Object.entries(this.workspaces).map(([id, w]) => ({ id, type: w.type }));
    return { profiles, workspaces };
  }

  list() { return [...this.panes.values()].map((p) => p.info); }

  get(id) { return this.panes.get(Number(id)); }

  // target (bugbounty workspaces only, chosen by the hub): { name, maxRPS, pcDir, macDir, hostDirs? }.
  // The pane then opens in the target's folder (PC) or its session-less recon folder on its remote
  // host (macDir on the mac host, hostDirs[<host id>] on a host with a targetsDir), with QMUX_TARGET
  // and QMUX_MAX_RPS set. Nothing from the PC folder goes to a remote host.
  // popup (stage 11, display-popup): the pane carries popup: true and is never placed in a window.
  spawn({ profile, workspace, cols, rows, target = null, popup = false }) {
    const prof = Object.hasOwn(this.profiles, profile) ? this.profiles[profile] : null;
    if (!prof) throw new Error(`unknown profile: ${profile}`);
    // Never let a profile meant for another host run on the PC: its host must be a defined host.
    const hostId = prof.host === undefined ? LOCAL_HOST_ID : prof.host;
    const host = hostById(this.hosts, hostId);
    if (!host) throw new Error(`profile ${profile}: host ${JSON.stringify(String(hostId).slice(0, 40))} is not defined (pc, or an id from hosts[] / config.mac)`);
    const ws = Object.hasOwn(this.workspaces, workspace) ? this.workspaces[workspace] : null;
    if (!ws) throw new Error(`unknown workspace: ${workspace}`);
    if (cols === undefined || rows === undefined) throw new Error('cols and rows are required');
    const [c, r] = clampSize(cols, rows);

    const remote = host.kind === 'remote';
    const persist = remote ? checkPersist(prof.persist) : null;
    const id = this.nextId++;
    // The profile's label is the title until the shell sets one (OSC 0 / 2) or select-pane -T pins one.
    const baseTitle = cleanTitle(prof.label || profile) || cleanTitle(profile) || 'pane';
    const info = {
      id, host: host.id, workspace, workspaceType: ws.type,
      profile, title: baseTitle, state: 'running', cols: c, rows: r, pid: null, exitCode: null,
    };
    const session = persist === 'tmux' ? tmuxSessionName(id, host.id) : undefined;
    if (session) info.session = session;
    if (popup === true) info.popup = true;
    const vars = target ? { QMUX_TARGET: target.name, QMUX_MAX_RPS: String(target.maxRPS) } : null;
    if (target) info.target = target.name;
    let launch;
    if (remote) {
      // A target's recon folder on this host, if the host has one; else the workspace's folder.
      const targetDir = !target ? undefined
        : target.hostDirs && Object.hasOwn(target.hostDirs, host.id) ? target.hostDirs[host.id]
          : host.id === 'mac' ? target.macDir : undefined;
      launch = {
        command: windowsCommandLine(findSsh(host), paneSshArgs(host, {
          remote: prof.remote, session,
          macCwd: targetDir !== undefined ? targetDir : remoteCwd(ws, host.id), mkdir: targetDir !== undefined, env: vars || undefined,
        })),
        cwd: os.homedir(),
      };
    } else {
      launch = { command: prof.command, cwd: resolveCwd(target ? target.pcDir : ws.cwd), env: vars ? { ...process.env, ...vars } : undefined };
    }
    // oscTitle: the shell's last title, kept while a pinned title (customTitle) is shown.
    const pane = { info, launch, remote, host, session, pty: null, screen: null, scanner: new SignalScanner(), idleTimer: null,
      stopping: false, failures: 0, retryTimer: null, sessionEnded: false, baseTitle, oscTitle: '' };
    pane.screen = new Screen(c, r, (reply) => { if (pane.pty && info.state !== 'exited' && info.state !== 'reconnecting') pane.pty.write(reply); });
    this.panes.set(id, pane);
    this._start(pane);
    this._armIdle(pane);
    this._update(pane);
    return info;
  }

  _start(pane) {
    const { info } = pane;
    const pty = this.spawnPty({ command: pane.launch.command, cols: info.cols, rows: info.rows, cwd: pane.launch.cwd, env: pane.launch.env });
    pane.pty = pty;
    pane.linkUp = false;
    clearTimeout(pane.stableTimer);
    if (pane.remote) {
      pane.stableTimer = setTimeout(() => { if (pane.pty === pty) { pane.linkUp = true; pane.failures = 0; } }, this.stableMs);
      pane.stableTimer.unref?.();
    }
    pty.on('ready', (pid) => { if (pane.pty === pty) { info.pid = pid; this._update(pane); } });
    pty.on('data', (data) => {
      if (pane.pty !== pty) return;
      if (info.state === 'reconnecting') { info.state = 'running'; this._update(pane); }
      this._onOutput(pane, data);
    });
    pty.on('exit', (code) => { if (pane.pty === pty) this._onExit(pane, code); });
  }

  _onExit(pane, code) {
    const { info } = pane;
    clearTimeout(pane.idleTimer);
    clearTimeout(pane.stableTimer);
    info.exitCode = code;
    if (pane.remote && code === 255 && !pane.stopping && this.panes.has(info.id)) {
      if (!pane.linkUp) pane.failures++;
      if (pane.failures < RECONNECT_GIVE_UP) {
        const delay = this.reconnectDelays[Math.min(pane.failures, this.reconnectDelays.length - 1)];
        info.state = 'reconnecting';
        info.reconnects = (info.reconnects || 0) + 1;
        this._notice(pane, `link to ${hostName(pane.host)} lost (ssh exit 255); reconnecting in ${Math.round(delay / 1000)} s`);
        this._update(pane);
        pane.retryTimer = setTimeout(() => {
          pane.retryTimer = null;
          if (pane.stopping || !this.panes.has(info.id)) return;
          this._notice(pane, `reconnecting to ${hostName(pane.host)}`);
          this._start(pane);
        }, delay);
        pane.retryTimer.unref?.();
        return;
      }
      this._notice(pane, `giving up after ${pane.failures} failed connections; check ssh to ${hostName(pane.host)} and open a new pane`);
    }
    info.state = 'exited';
    this._update(pane);
  }

  // A line from qmux itself in the pane, kept in scrollback like any output.
  _notice(pane, text) {
    const data = Buffer.from(`
[33m[qmux] ${text}[0m
`, 'utf8');
    pane.screen.write(data);
    this.emit('output', pane.info.id, data);
  }

  input(id, data) {
    const pane = this.get(id);
    if (!pane || pane.info.state === 'exited' || pane.info.state === 'reconnecting' || typeof data !== 'string') return false;
    if (pane.info.state === 'needs_input') { pane.info.state = 'running'; this._update(pane); this._armIdle(pane); }
    pane.pty.write(data);
    return true;
  }

  resize(id, cols, rows) {
    const pane = this.get(id);
    if (!pane || pane.info.state === 'exited') return false;
    const [c, r] = clampSize(cols, rows);
    if (c === pane.info.cols && r === pane.info.rows) return true;
    pane.info.cols = c;
    pane.info.rows = r;
    pane.screen.resize(c, r);
    if (pane.info.state !== 'reconnecting') pane.pty.resize(c, r); // a new ssh starts at info.cols x rows
    this._update(pane);
    return true;
  }

  // Ends a persistent pane's tmux session on its host (once). Only on a deliberate kill or close.
  _endSession(pane) {
    if (!pane.session || pane.sessionEnded) return;
    pane.sessionEnded = true;
    try { this.runSsh(findSsh(pane.host), tmuxKillArgs(pane.host, pane.session)); } catch {}
  }

  kill(id) {
    const pane = this.get(id);
    if (!pane || pane.info.state === 'exited') return false;
    pane.stopping = true;
    this._endSession(pane);
    if (pane.retryTimer) { clearTimeout(pane.retryTimer); pane.retryTimer = null; this._onExit(pane, pane.info.exitCode); return true; }
    pane.pty.kill();
    return true;
  }

  // Removes a pane from the list, killing it first if it still runs.
  close(id) {
    const pane = this.get(id);
    if (!pane) return false;
    pane.stopping = true;
    clearTimeout(pane.retryTimer);
    this._endSession(pane); // also after an exit: a detached or given-up session may still run
    if (pane.info.state !== 'exited' && pane.info.state !== 'reconnecting') pane.pty.kill();
    clearTimeout(pane.idleTimer);
    pane.screen.dispose();
    this.panes.delete(pane.info.id);
    this.emit('closed', pane.info.id);
    return true;
  }

  killAll() {
    for (const pane of this.panes.values()) {
      clearTimeout(pane.idleTimer);
      clearTimeout(pane.retryTimer);
      pane.stopping = true;
      if (pane.info.state !== 'exited' && pane.info.state !== 'reconnecting') pane.pty.kill();
    }
  }

  bracketedPaste(id) {
    const pane = this.get(id);
    return Boolean(pane && pane.screen.bracketedPaste());
  }

  // select-pane -T (stage 14): a non-empty title (cleaned by cleanTitle, at most TITLE_MAX
  // characters) is pinned: info.title takes it and info.customTitle is true, and later OSC 0 / 2
  // titles from the shell do not replace it (the last one is kept). An empty title (or one that
  // cleans to nothing) unpins: the shell's last title comes back, or the profile's label when the
  // shell never set one. Every page gets the change as a pane update. -> the info, or null.
  setTitle(id, title) {
    const pane = this.get(id);
    if (!pane) return null;
    const { info } = pane;
    const t = cleanTitle(title, TITLE_MAX);
    if (t) {
      info.title = t;
      info.customTitle = true;
    } else {
      delete info.customTitle;
      info.title = pane.oscTitle || pane.baseTitle;
    }
    this._update(pane);
    return { ...info };
  }

  // clear-history (stage 14): drops the pane's hub-side scrollback (Screen.clearHistory) in stream
  // order; the visible screen stays. -> false for no such pane.
  clearHistory(id, done) {
    const pane = this.get(id);
    if (!pane) return false;
    pane.screen.clearHistory(done);
    return true;
  }

  // Calls fn({ data, cols, rows }) with the pane's screen as of now (see Screen.snapshot).
  snapshot(id, fn) {
    const pane = this.get(id);
    if (!pane) return false;
    pane.screen.snapshot(fn);
    return true;
  }

  // Calls fn(text) with the pane's last maxLines lines as plain text (see Screen.plainText).
  plainText(id, maxLines, fn) {
    const pane = this.get(id);
    if (!pane) return false;
    pane.screen.plainText(maxLines, fn);
    return true;
  }

  _onOutput(pane, data) {
    const { info } = pane;
    pane.screen.write(data);
    const found = pane.scanner.scan(data);
    let changed = false;
    if (found.title !== undefined && found.title !== '') {
      const t = cleanTitle(found.title);
      if (t) {
        pane.oscTitle = t; // kept even while a pinned title (select-pane -T) is shown
        if (!info.customTitle && t !== info.title) { info.title = t; changed = true; }
      }
    }
    if (found.bell || found.notify) {
      if (info.state !== 'needs_input') { info.state = 'needs_input'; changed = true; }
    } else if (info.state === 'idle') {
      info.state = 'running'; changed = true;
    }
    if (info.state !== 'needs_input') this._armIdle(pane);
    this.emit('output', info.id, data);
    if (changed) this._update(pane);
  }

  _armIdle(pane) {
    clearTimeout(pane.idleTimer);
    pane.idleTimer = setTimeout(() => {
      if (pane.info.state === 'running') { pane.info.state = 'idle'; this._update(pane); }
    }, this.idleMs);
    pane.idleTimer.unref?.();
  }

  // A closed pane is gone for good: the exit of its killed process must not announce it again
  // (a late 'update' after 'closed' would make clients show a pane the hub no longer has).
  _update(pane) { if (this.panes.get(pane.info.id) === pane) this.emit('update', { ...pane.info }); }
}
