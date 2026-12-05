// pipe-pane (stage 11): appends a pane's output to one file, <run dir>/pipes/<name>.log.
//   - The output is decoded, cut into lines and stripped of ANSI sequences; every line is masked
//     (a private key block line by line, then redactText) BEFORE it is written. A partial line waits
//     for its newline; it is written when the pipe stops (or the pane closes).
//   - The name is a bare file name ([A-Za-z0-9_.-], no path, no ..); .log is added when missing.
//     Nothing but that one file is ever opened. There is no shell command: tmux pipes into a
//     program, qmux never runs one.
//   - A file grows to maxBytes (50 MB) at most: then the pipe writes one last line saying so and
//     stops itself.
// The browser learns pane ids and file names only (publicList), never the folder.
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { StringDecoder } from 'node:string_decoder';
import { redactText, MASK } from './redact.js';
import { stripAnsi } from './signals.js';
import { unmasked, PIPE_NAME } from './interlock.js';

export { PIPE_NAME };
export const PIPE_MAX_BYTES = 50 * 1024 * 1024;
export const PIPE_NAME_MAX = 100;
const MAX_TAIL = 64 * 1024;          // a line longer than this is written in pieces (cut at a blank)
const ROW_RE = /\x1b\[[0-9;?]*[HfdEF]/g; // cursor to another row: a line break
const KEY_BEGIN = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const KEY_END = /-----END [A-Z ]*PRIVATE KEY-----/;
// Windows device names: "nul.log" or "com1.log" would not be a file.
const DEVICE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9]|conin\$|conout\$)$/i;

export class PipeError extends Error {}
const refuse = (msg) => { throw new PipeError(msg); };

const HOW = 'a bare file name like build.log ([A-Za-z0-9_.-], no folder, no ..); qmux never pipes into a command';

// The file name for a pipe-pane name argument, or a PipeError. .log is added when missing.
export function pipeName(raw) {
  if (typeof raw !== 'string' || raw === '') refuse(`pipe-pane: the name is empty; give ${HOW}`);
  const shown = raw.slice(0, 40);
  if (raw.length > PIPE_NAME_MAX) refuse(`pipe-pane: the name is too long (at most ${PIPE_NAME_MAX} characters)`);
  if (/[\\/]/.test(raw) || /^[A-Za-z]:/.test(raw) || raw.startsWith('~')) refuse(`pipe-pane: refused: ${shown} is a path; give ${HOW}`);
  if (raw.includes('..')) refuse(`pipe-pane: refused: ${shown} holds ..; give ${HOW}`);
  if (!/^[A-Za-z0-9_.-]+$/.test(raw)) refuse(`pipe-pane: refused: ${shown} has characters other than A-Z a-z 0-9 _ . -; give ${HOW}`);
  if (raw.startsWith('.') || raw.startsWith('-')) refuse(`pipe-pane: refused: ${shown} starts with ${raw[0]}; give ${HOW}`);
  const name = raw.endsWith('.log') ? raw : `${raw}.log`;
  if (name.length > PIPE_NAME_MAX || !PIPE_NAME.test(name) || name.includes('..')) refuse(`pipe-pane: refused: ${shown}; give ${HOW}`);
  if (DEVICE.test(name.split('.')[0])) refuse(`pipe-pane: refused: ${shown} is a device name on Windows`);
  if (unmasked(name)) refuse('pipe-pane: refused: the name looks like a secret (redact.js)');
  return name;
}

export function defaultPipeName(id, now = new Date()) {
  return `pane-${Number(id) | 0}-${now.toISOString().replace(/[:.]/g, '-')}.log`;
}

// Turns raw output into masked lines, keeping the escape and key-block state across chunks.
export class LineMasker {
  constructor() {
    this.decoder = new StringDecoder('utf8');
    this.tail = '';
    this.inKey = false;
    this.blank = false; // the last line written was blank: runs of blank lines become one
  }

  // -> masked text to append (whole lines, each ending in \n), maybe ''.
  push(data) {
    const text = (this.tail + this.decoder.write(Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8'))).replace(ROW_RE, '\n');
    const cut = text.lastIndexOf('\n');
    if (cut < 0) {
      if (text.length <= MAX_TAIL) { this.tail = text; return ''; }
      // A very long line: write it up to its last blank, so a token is never cut in two.
      const at = text.lastIndexOf(' ', MAX_TAIL);
      const end = at > 0 ? at : text.length;
      this.tail = text.slice(end);
      return this._lines(text.slice(0, end));
    }
    this.tail = text.slice(cut + 1);
    return this._lines(text.slice(0, cut));
  }

  // The partial line, if any (on stop / close).
  flush() {
    const rest = this.tail + this.decoder.end();
    this.tail = '';
    return rest ? this._lines(rest) : '';
  }

  _lines(raw) {
    let out = '';
    // raw ends where a line ends: a carriage return there belongs to that line break.
    for (const line of stripAnsi(raw).replace(/\r+$/, '').split(/\r\n|\n|\r/)) {
      const masked = this.maskLine(line.trimEnd());
      if (masked === '') {
        if (this.blank) continue;
        this.blank = true;
      } else this.blank = false;
      out += `${masked}\n`;
    }
    return out;
  }

  // One line: a private key block is masked from its BEGIN to its END line, then redactText.
  maskLine(line) {
    if (KEY_BEGIN.test(line)) {
      this.inKey = !KEY_END.test(line);
      return line.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----.*/, `${MASK} (private key)`);
    }
    if (this.inKey) {
      if (KEY_END.test(line)) this.inKey = false;
      return MASK;
    }
    return redactText(line);
  }
}

// Emits 'change' when a pipe starts or stops.
export class PipeManager extends EventEmitter {
  constructor({ dir, maxBytes = PIPE_MAX_BYTES, log = () => {} }) {
    super();
    this.dir = dir;
    this.maxBytes = maxBytes;
    this.log = log;
    this.pipes = new Map(); // pane id -> { name, file, fd, bytes, written, masker }
  }

  has(id) { return this.pipes.has(id); }

  get(id) {
    const p = this.pipes.get(id);
    return p ? { pane: id, name: p.name, bytes: p.bytes } : null;
  }

  // What every client may see: pane ids and bare file names.
  publicList() { return [...this.pipes].map(([pane, p]) => ({ pane, name: p.name })).sort((a, b) => a.pane - b.pane); }

  // Starts piping pane `id` into pipes/<name> (name already checked by pipeName). -> { name, bytes }
  start(id, name) {
    if (this.pipes.has(id)) refuse(`pane %${id} is already piped to pipes/${this.pipes.get(id).name}`);
    if (!PIPE_NAME.test(name) || name.includes('..')) refuse(`pipe-pane: refused: ${String(name).slice(0, 40)}`);
    for (const [other, p] of this.pipes) if (p.name.toLowerCase() === name.toLowerCase()) refuse(`pipes/${name} is in use by pane %${other}; pick another name`);
    const dir = path.resolve(this.dir);
    const file = path.join(dir, name);
    if (path.dirname(file) !== dir) refuse('pipe-pane: refused: the file must be in the pipes folder');
    fs.mkdirSync(dir, { recursive: true });
    if (!fs.lstatSync(dir).isDirectory()) refuse('pipe-pane: the pipes folder is not a folder');
    let size = 0;
    try {
      const st = fs.lstatSync(file);
      if (!st.isFile()) refuse(`pipe-pane: refused: pipes/${name} exists and is not a plain file`);
      size = st.size;
    } catch (err) {
      if (err instanceof PipeError) throw err;
      if (err.code !== 'ENOENT') refuse(`pipe-pane: cannot open pipes/${name} (${err.code || 'error'})`);
    }
    if (size >= this.maxBytes) refuse(`pipe-pane: pipes/${name} already holds ${capText(this.maxBytes)} (the cap); pick another name`);
    let fd;
    try { fd = fs.openSync(file, 'a'); } catch (err) { refuse(`pipe-pane: cannot open pipes/${name} (${err.code || 'error'})`); }
    this.pipes.set(id, { name, file, fd, bytes: size, written: 0, masker: new LineMasker() });
    this.emit('change');
    return { name, bytes: size };
  }

  // Raw output of a pane. Nothing happens for a pane without a pipe.
  feed(id, data) {
    const p = this.pipes.get(id);
    if (p) this._write(id, p, p.masker.push(data));
  }

  _write(id, p, text) {
    if (!text) return true;
    let buf = Buffer.from(text, 'utf8');
    let capped = false;
    if (p.bytes + buf.length > this.maxBytes) {
      // Whole lines up to the cap, then a last line saying the pipe stopped.
      const room = Math.max(0, this.maxBytes - p.bytes);
      const nl = room > 0 ? buf.lastIndexOf(0x0a, room - 1) : -1;
      buf = Buffer.concat([buf.subarray(0, nl + 1), Buffer.from(`[qmux] pipe-pane stopped: pipes/${p.name} reached the ${capText(this.maxBytes)} cap\n`, 'utf8')]);
      capped = true;
    }
    try {
      fs.writeSync(p.fd, buf);
      p.bytes += buf.length;
      p.written += buf.length;
    } catch (err) {
      this.log(`pipe-pane: writing pipes/${p.name} for pane ${id} failed (${err.code || err.message}); the pipe stopped`);
      this._close(id, p);
      return false;
    }
    if (capped) {
      this.log(`pipe-pane: pane ${id} stopped at the ${capText(this.maxBytes)} cap (pipes/${p.name})`);
      this._close(id, p);
      return false;
    }
    return true;
  }

  // Stops pane `id`'s pipe, writing its partial line first. -> { name, bytes } | null
  stop(id) {
    const p = this.pipes.get(id);
    if (!p) return null;
    if (!this._write(id, p, p.masker.flush())) return { name: p.name, bytes: p.bytes };
    this._close(id, p);
    return { name: p.name, bytes: p.bytes };
  }

  _close(id, p) {
    try { fs.closeSync(p.fd); } catch {}
    if (this.pipes.get(id) === p) { this.pipes.delete(id); this.emit('change'); }
  }

  stopAll() { for (const id of [...this.pipes.keys()]) this.stop(id); }
}

export const capText = (n) => (n >= 1024 * 1024 && n % (1024 * 1024) === 0 ? `${n / (1024 * 1024)} MB` : `${n} bytes`);
