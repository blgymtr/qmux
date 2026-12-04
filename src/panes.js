// Pane registry. A pane is one process (a PTY) plus the metadata every client sees:
//   id, host (pc | mac), workspace, workspaceType, profile, title,
//   state (running | idle | needs_input | exited), cols, rows, pid, exitCode.
// State rules (docs/DESIGN.md): output within idleMs = running; silence = idle;
// a bell or an OSC 9 / OSC 777 notification = needs_input until the next input;
// process gone = exited. Exited panes stay listed until a client closes them.
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import { Pty, clampSize } from './pty.js';
import { Screen } from './screen.js';

const MAX_OSC = 512;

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
  constructor({ profiles, workspaces, spawnPty = (opts) => new Pty(opts), idleMs = 2000 }) {
    super();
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

  spawn({ profile, workspace, cols, rows }) {
    const prof = Object.hasOwn(this.profiles, profile) ? this.profiles[profile] : null;
    if (!prof) throw new Error(`unknown profile: ${profile}`);
    const ws = Object.hasOwn(this.workspaces, workspace) ? this.workspaces[workspace] : null;
    if (!ws) throw new Error(`unknown workspace: ${workspace}`);
    if (cols === undefined || rows === undefined) throw new Error('cols and rows are required');
    const [c, r] = clampSize(cols, rows);

    const id = this.nextId++;
    const info = {
      id, host: prof.host === 'mac' ? 'mac' : 'pc', workspace, workspaceType: ws.type,
      profile, title: prof.label || profile, state: 'running', cols: c, rows: r, pid: null, exitCode: null,
    };
    const pty = this.spawnPty({ command: prof.command, cols: c, rows: r, cwd: resolveCwd(ws.cwd) });
    const screen = new Screen(c, r, (reply) => { if (info.state !== 'exited') pty.write(reply); });
    const pane = { info, pty, screen, scanner: new SignalScanner(), idleTimer: null };
    this.panes.set(id, pane);

    pty.on('ready', (pid) => { info.pid = pid; this._update(pane); });
    pty.on('data', (data) => this._onOutput(pane, data));
    pty.on('exit', (code) => {
      clearTimeout(pane.idleTimer);
      info.state = 'exited';
      info.exitCode = code;
      this._update(pane);
    });
    this._armIdle(pane);
    this._update(pane);
    return info;
  }

  input(id, data) {
    const pane = this.get(id);
    if (!pane || pane.info.state === 'exited' || typeof data !== 'string') return false;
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
    pane.pty.resize(c, r);
    this._update(pane);
    return true;
  }

  kill(id) {
    const pane = this.get(id);
    if (!pane || pane.info.state === 'exited') return false;
    pane.pty.kill();
    return true;
  }

  // Removes a pane from the list, killing it first if it still runs.
  close(id) {
    const pane = this.get(id);
    if (!pane) return false;
    if (pane.info.state !== 'exited') pane.pty.kill();
    clearTimeout(pane.idleTimer);
    pane.screen.dispose();
    this.panes.delete(pane.info.id);
    this.emit('closed', pane.info.id);
    return true;
  }

  killAll() {
    for (const pane of this.panes.values()) {
      clearTimeout(pane.idleTimer);
      if (pane.info.state !== 'exited') pane.pty.kill();
    }
  }

  // Calls fn({ data, cols, rows }) with the pane's screen as of now (see Screen.snapshot).
  snapshot(id, fn) {
    const pane = this.get(id);
    if (!pane) return false;
    pane.screen.snapshot(fn);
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

  _update(pane) { this.emit('update', { ...pane.info }); }
}
