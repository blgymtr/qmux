// Reverse-tunnel supervisor: keeps `ssh -N -R 127.0.0.1:<port>:127.0.0.1:<port> <mac>` running so a
// browser on the Mac reaches the hub at its own http://127.0.0.1:<port>. When ssh exits (Wi-Fi drop,
// Mac asleep, forward refused) it is started again with a growing delay. It never gives up: the
// tunnel is a background link, and the next attempt after the Mac wakes up should simply work.
//
// state: stopped | connecting | up | down
//   connecting  ssh is running but has not stayed up for stableMs yet
//   up          ssh has stayed up for stableMs (with ExitOnForwardFailure, so the forward exists)
//   down        ssh exited; a restart is scheduled
import { EventEmitter } from 'node:events';
import { spawn as nodeSpawn } from 'node:child_process';
import { tunnelSshArgs, findSsh } from './remote.js';

export const TUNNEL_DELAYS = [1000, 2000, 5000, 10000, 30000];

export class TunnelSupervisor extends EventEmitter {
  constructor({ mac, port, spawn = nodeSpawn, delays = TUNNEL_DELAYS, stableMs = 10_000 }) {
    super();
    this.mac = mac;
    this.port = port;
    this.args = tunnelSshArgs(mac, port); // validates target and port up front
    this.exe = findSsh(mac || {});
    this.spawnFn = spawn;
    this.delays = delays;
    this.stableMs = stableMs;
    this.state = 'stopped';
    this.failures = 0;
    this.restarts = 0;
    this.lastError = '';
    this.child = null;
    this.retryTimer = null;
    this.stableTimer = null;
  }

  status() {
    return { state: this.state, restarts: this.restarts, lastError: this.lastError };
  }

  _set(state) {
    if (this.state === state) return;
    this.state = state;
    this.emit('state', this.status());
  }

  start() {
    if (this.state !== 'stopped') return;
    this.stopping = false;
    this._run();
  }

  _run() {
    this.retryTimer = null;
    let child;
    try {
      child = this.spawnFn(this.exe, this.args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    } catch (err) {
      this._exited(null, err.message);
      return;
    }
    this.child = child;
    let stderr = '';
    child.stderr?.on('data', (d) => { stderr = (stderr + d.toString('utf8')).slice(-2000); });
    this._set('connecting');
    this.stableTimer = setTimeout(() => {
      this.stableTimer = null;
      if (this.child !== child) return;
      this.failures = 0;
      this._set('up');
    }, this.stableMs);
    this.stableTimer.unref?.();
    let done = false;
    const finish = (code, message) => {
      if (done) return;
      done = true;
      if (this.child !== child) return;
      this._exited(code, message || lastLine(stderr));
    };
    child.on('error', (err) => finish(null, err.message));
    child.on('exit', (code) => finish(code, ''));
  }

  _exited(code, message) {
    clearTimeout(this.stableTimer);
    this.stableTimer = null;
    this.child = null;
    if (this.stopping) { this._set('stopped'); return; }
    if (this.state !== 'up') this.failures++;
    this.lastError = message || (code === null ? 'ssh could not start' : `ssh exited with ${code}`);
    const delay = this.delays[Math.min(Math.max(this.failures - 1, 0), this.delays.length - 1)];
    this.restarts++;
    this._set('down');
    this.emit('retry', { delay, code, message: this.lastError });
    this.retryTimer = setTimeout(() => this._run(), delay);
    this.retryTimer.unref?.();
  }

  stop() {
    this.stopping = true;
    clearTimeout(this.retryTimer);
    clearTimeout(this.stableTimer);
    this.retryTimer = null;
    this.stableTimer = null;
    const child = this.child;
    this.child = null;
    if (child) { try { child.kill(); } catch {} }
    this._set('stopped');
  }
}

function lastLine(text) {
  const lines = String(text).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.at(-1) || '';
}
