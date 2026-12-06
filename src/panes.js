// Pane registry. A pane is one process (a PTY) plus the metadata every client sees:
//   id, host (pc | mac), workspace, workspaceType, profile, title,
//   state (running | idle | needs_input | reconnecting | exited), cols, rows, pid, exitCode, target?.
// A [MAC] pane is an ssh client; when ssh drops (exit 255) it reconnects in place (state reconnecting).
// A [MAC] profile with persist: "tmux" runs inside the tmux session qmux-<id> on the Mac, so jobs
// survive a drop; kill and close end that session, a hub shutdown leaves it running.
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

// ssh exits with 255 when the connection fails or drops. A [MAC] pane then reconnects in place,
// keeping its id and scrollback, with a growing pause; it gives up after this many failed tries.
// A try counts as failed unless ssh stayed up for LINK_STABLE_MS: output alone proves nothing,
// since ConPTY writes its own start-up sequences and ssh prints its error before exiting.
export const RECONNECT_DELAYS = [1000, 2000, 4000, 8000, 15000, 30000];
export const RECONNECT_GIVE_UP = 12;
export const LINK_STABLE_MS = 10_000;

const MAX_OSC = 512;
const CLEANUP_TIMEOUT_MS = 20_000;

// Runs a short ssh command (no terminal) in the background; stops it if the Mac does not answer.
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
  constructor({ profiles, workspaces, mac = null, spawnPty = (opts) => new Pty(opts), idleMs = 2000,
    reconnectDelays = RECONNECT_DELAYS, runSsh = runSshDefault, stableMs = LINK_STABLE_MS }) {
    super();
    this.stableMs = stableMs;
    this.runSsh = runSsh;
    this.mac = mac;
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

  // target (bugbounty workspaces only, chosen by the hub): { name, maxRPS, pcDir, macDir }.
  // The pane then opens in the target's folder (PC) or its session-less recon folder (Mac),
  // with QMUX_TARGET and QMUX_MAX_RPS set. Nothing from the PC folder goes to the Mac.
  // popup (stage 11, display-popup): the pane carries popup: true and is never placed in a window.
  spawn({ profile, workspace, cols, rows, target = null, popup = false }) {
    const prof = Object.hasOwn(this.profiles, profile) ? this.profiles[profile] : null;
    if (!prof) throw new Error(`unknown profile: ${profile}`);
    // Never let a profile meant for another host run on the PC: hosts other than pc and mac get
    // their pane runtime in stage 12.2 (hosts.js); until then such a profile is refused.
    if (prof.host !== undefined && prof.host !== 'pc' && prof.host !== 'mac') throw new Error(`profile ${profile}: host ${String(prof.host).slice(0, 40)} cannot start panes yet`);
    const ws = Object.hasOwn(this.workspaces, workspace) ? this.workspaces[workspace] : null;
    if (!ws) throw new Error(`unknown workspace: ${workspace}`);
    if (cols === undefined || rows === undefined) throw new Error('cols and rows are required');
    const [c, r] = clampSize(cols, rows);

    const id = this.nextId++;
    const info = {
      id, host: prof.host === 'mac' ? 'mac' : 'pc', workspace, workspaceType: ws.type,
      profile, title: prof.label || profile, state: 'running', cols: c, rows: r, pid: null, exitCode: null,
    };
    const remote = info.host === 'mac';
    const session = remote && checkPersist(prof.persist) === 'tmux' ? tmuxSessionName(id) : undefined;
    if (session) info.session = session;
    if (popup === true) info.popup = true;
    const vars = target ? { QMUX_TARGET: target.name, QMUX_MAX_RPS: String(target.maxRPS) } : null;
    if (target) info.target = target.name;
    const launch = remote
      ? {
        command: windowsCommandLine(findSsh(this.mac || {}), paneSshArgs(this.mac, {
          remote: prof.remote, session,
          macCwd: target ? target.macDir : ws.macCwd, mkdir: Boolean(target), env: vars || undefined,
        })),
        cwd: os.homedir(),
      }
      : { command: prof.command, cwd: resolveCwd(target ? target.pcDir : ws.cwd), env: vars ? { ...process.env, ...vars } : undefined };
    const pane = { info, launch, remote, session, pty: null, screen: null, scanner: new SignalScanner(), idleTimer: null,
      stopping: false, failures: 0, retryTimer: null, sessionEnded: false };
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
        this._notice(pane, `link to the Mac lost (ssh exit 255); reconnecting in ${Math.round(delay / 1000)} s`);
        this._update(pane);
        pane.retryTimer = setTimeout(() => {
          pane.retryTimer = null;
          if (pane.stopping || !this.panes.has(info.id)) return;
          this._notice(pane, 'reconnecting to the Mac');
          this._start(pane);
        }, delay);
        pane.retryTimer.unref?.();
        return;
      }
      this._notice(pane, `giving up after ${pane.failures} failed connections; check ssh to the Mac and open a new pane`);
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

  // Ends a persistent pane's tmux session on the Mac (once). Only on a deliberate kill or close.
  _endSession(pane) {
    if (!pane.session || pane.sessionEnded) return;
    pane.sessionEnded = true;
    try { this.runSsh(findSsh(this.mac || {}), tmuxKillArgs(this.mac, pane.session)); } catch {}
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
    if (found.title !== undefined && found.title !== info.title && found.title !== '') { info.title = found.title; changed = true; }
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
