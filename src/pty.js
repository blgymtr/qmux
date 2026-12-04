// Node side of the ConPTY bridge (bridge/conpty.py). One Pty = one process in a pseudo console.
// Events: 'ready' (pid), 'data' (Buffer), 'exit' (code), 'stderr' (string).
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BRIDGE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bridge', 'conpty.py');
const T_INPUT = 1, T_RESIZE = 2, T_KILL = 3;
const T_OUTPUT = 1, T_EXIT = 2, T_READY = 3;

export function findPython() {
  const local = process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Python', 'bin', 'python.exe');
  if (local && fs.existsSync(local)) return local;
  return 'python';
}

export function clampSize(cols, rows) {
  const c = Math.trunc(Number(cols));
  const r = Math.trunc(Number(rows));
  if (!Number.isFinite(c) || !Number.isFinite(r)) throw new Error('invalid size');
  return [Math.min(1000, Math.max(2, c)), Math.min(1000, Math.max(2, r))];
}

function frame(kind, payload = Buffer.alloc(0)) {
  const head = Buffer.alloc(5);
  head[0] = kind;
  head.writeUInt32BE(payload.length, 1);
  return Buffer.concat([head, payload]);
}

export class Pty extends EventEmitter {
  constructor({ command, cols = 80, rows = 24, cwd, env, python = findPython() }) {
    super();
    [this.cols, this.rows] = clampSize(cols, rows);
    this.pid = null;
    this.exitCode = null;
    const spec = Buffer.from(JSON.stringify({ cmd: command, cols: this.cols, rows: this.rows })).toString('base64url');
    this.proc = spawn(python, ['-I', BRIDGE, '--spec', spec], {
      cwd, env: env || process.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    this.buf = Buffer.alloc(0);
    this.proc.stdout.on('data', (d) => this._onData(d));
    this.proc.stderr.on('data', (d) => this.emit('stderr', d.toString('utf8')));
    this.proc.stdin.on('error', () => {});
    this.proc.on('error', (err) => this._finish(-1, err.message));
    this.proc.on('exit', () => this._finish(-1));
  }

  write(data) {
    if (this.exitCode !== null) return;
    const payload = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    this.proc.stdin.write(frame(T_INPUT, payload));
  }

  resize(cols, rows) {
    if (this.exitCode !== null) return;
    [this.cols, this.rows] = clampSize(cols, rows);
    const p = Buffer.alloc(4);
    p.writeUInt16BE(this.cols, 0);
    p.writeUInt16BE(this.rows, 2);
    this.proc.stdin.write(frame(T_RESIZE, p));
  }

  kill() {
    if (this.exitCode !== null) return;
    this.proc.stdin.write(frame(T_KILL));
    // If the bridge does not answer, closing stdin makes it terminate the child (job object).
    setTimeout(() => { if (this.exitCode === null) this.proc.kill(); }, 3000).unref();
  }

  _onData(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    while (this.buf.length >= 5) {
      const kind = this.buf[0];
      const len = this.buf.readUInt32BE(1);
      if (this.buf.length < 5 + len) return;
      const payload = this.buf.subarray(5, 5 + len);
      this.buf = this.buf.subarray(5 + len);
      if (kind === T_OUTPUT) this.emit('data', Buffer.from(payload));
      else if (kind === T_READY) { this.pid = payload.readUInt32BE(0); this.emit('ready', this.pid); }
      else if (kind === T_EXIT) this._finish(payload.readInt32BE(0));
    }
  }

  _finish(code, reason) {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    try { this.proc.stdin.end(); } catch {}
    this.emit('exit', code, reason);
  }
}
