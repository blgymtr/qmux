// Signals board (stage 8): pinned hits from the output of bugbounty panes ([PC], [MAC] and, since
// stage 12, any remote host such as [VPS]) and from BOLA diff results, shown in the drawer's
// Signals tab. An entry's `host` is the pane's host id (a plain hosts.js id, never a host detail).
//   - Patterns, matching and de-duplication come from cyber-base's app/lib/signalListener.js
//     (loaded with createRequire, the source of truth); a small built-in copy is used when
//     cyber-base is not there.
//   - Only panes of a bugbounty workspace feed the board. General workspaces never do.
//   - PTY output is decoded, cut into lines and stripped of ANSI sequences before inspect().
//   - Every line is masked (redact.js, secret-shaped query parameters, the secret-leak pattern
//     itself) before it is stored; the hub's interlock checks it again before it is sent.
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { HOST_ID, LOCAL_HOST_ID } from './hosts.js';

const hostIdOf = (h) => (typeof h === 'string' && HOST_ID.test(h) ? h : LOCAL_HOST_ID);
import { StringDecoder } from 'node:string_decoder';
import { createRequire } from 'node:module';
import { redactText, MASK } from './redact.js';

const require_ = createRequire(import.meta.url);

// Built-in copy of cyber-base's SIGNAL_PATTERNS, used only when signalListener.js is missing.
export const BUILTIN_PATTERNS = [
  { id: 'secret-leak', re: /(sk_live_[0-9a-zA-Z]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z\-_]{35}|ghp_[A-Za-z0-9]{30,}|BEGIN [A-Z ]*PRIVATE KEY)/i, label: 'credential/secret leak' },
  { id: 'exposure', re: /\.env\b|\.git\b|\.bak\b|backup|dump\.sql/i, label: 'config/backup exposure pattern' },
  { id: 'cors-misconfig', re: /access-control-allow-credentials:\s*true|access-control-allow-origin:\s*(?:\*|null)\b/i, label: 'CORS misconfiguration header' },
  { id: 'graphql-introspection', re: /__schema\b|__type\b|graphql.*introspection|introspectionquery/i, label: 'GraphQL introspection surface' },
  { id: 'cloud-bucket', re: /(?:[a-z0-9.-]+\.s3(?:[.-][a-z0-9-]+)?\.amazonaws\.com|storage\.googleapis\.com\/[a-z0-9._-]+|[a-z0-9-]+\.blob\.core\.windows\.net)/i, label: 'cloud storage bucket URL' },
  { id: 'open-redirect', re: /[?&](?:redirect|redirect_uri|return_to|returnurl|next|continue|dest|destination|url|goto)=https?%3a%2f%2f|[?&](?:redirect|redirect_uri|return_to|returnurl|next|continue|dest|destination|url|goto)=https?:\/\//i, label: 'open-redirect parameter candidate' },
  { id: 'server-error', re: /\b5\d{2}\b(?! )|internal error/i, label: 'server error (5xx)' },
  { id: 'auth-surface', re: /\b40[13]\b|unauthorized|forbidden/i, label: 'auth boundary response' },
  { id: 'admin-surface', re: /\/admin|\/panel|\/dashboard|\/manage(?!ment)/i, label: 'admin-like path' },
  { id: 'api-surface', re: /\/api\/v?\d|\/graphql|swagger|openapi|api-docs/i, label: 'API surface' },
];

// Same behaviour as cyber-base's SignalListener.inspect(): first matching pattern wins,
// de-duplicated by pattern + normalized line, line cut to 300 characters.
class BuiltinListener {
  constructor(emit = () => {}, maxSignals = 50) {
    this.emit = emit;
    this.maxSignals = maxSignals;
    this.signals = [];
    this._seen = new Set();
  }

  inspect(line, source) {
    const trimmed = String(line).trim();
    if (!trimmed || this.signals.length >= this.maxSignals) return;
    for (const p of BUILTIN_PATTERNS) {
      if (!p.re.test(trimmed)) continue;
      const key = `${p.id}:${trimmed.slice(0, 150).toLowerCase()}`;
      if (this._seen.has(key)) return;
      this._seen.add(key);
      this.signals.push({ id: `signal:${p.id}:${this._seen.size}`, pattern: p.id, label: p.label, source: source || 'unknown', line: trimmed.slice(0, 300), ts: new Date().toISOString() });
      this.emit(`[signal] ${p.label}`);
      return;
    }
  }
}

export const builtinSignals = { SignalListener: BuiltinListener, SIGNAL_PATTERNS: BUILTIN_PATTERNS };

// Prefer cyber-base's signalListener.js; fall back to the copy above.
export function loadSignalLib(cyberBaseDir, requireFn = require_) {
  const fallback = { lib: builtinSignals, source: 'built-in' };
  try {
    if (!cyberBaseDir) return fallback;
    const file = path.resolve(String(cyberBaseDir), 'app', 'lib', 'signalListener.js');
    if (!fs.statSync(file).isFile()) return fallback;
    const lib = requireFn(file);
    if (!lib || typeof lib.SignalListener !== 'function' || !Array.isArray(lib.SIGNAL_PATTERNS)) return fallback;
    return { lib, source: 'cyber-base' };
  } catch {
    return fallback;
  }
}

// Order of cyber-base's SignalListener.prioritize(), with BOLA diff hits right after secret leaks.
export const RANK = {
  'secret-leak': 0, bola: 1, exposure: 2, 'cors-misconfig': 3, 'graphql-introspection': 4,
  'cloud-bucket': 5, 'open-redirect': 6, 'server-error': 7, 'api-surface': 8, 'admin-surface': 9, 'auth-surface': 10,
};
export const rankOf = (pattern) => (Object.hasOwn(RANK, pattern) ? RANK[pattern] : 10);

// BOLA diff verdicts that become a signal (cyber-base bola_diff.js).
export const BOLA_VERDICTS = new Set(['LIKELY_BOLA', 'UNAUTH_ACCESS']);

// ---------------------------------------------------------------- ANSI and masking

const OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ROW_RE = /\x1b\[[0-9;?]*[HfdEF]/g;           // cursor to another row: a line break
const FWD_RE = /\x1b\[[0-9]*C/g;                    // cursor forward: ConPTY writes spaces this way
const CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;          // colours, erase, modes, ...
const ESC_RE = /\x1b[ -/]*[0-~]/g;                  // charset selection, ESC 7 / ESC 8, ...
const CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g; // keeps \t \n \r

export function stripAnsi(text) {
  return String(text).replace(OSC_RE, '').replace(ROW_RE, '\n').replace(FWD_RE, ' ')
    .replace(CSI_RE, '').replace(ESC_RE, '').replace(CTRL_RE, '');
}

const SECRET_PARAM_RE = /([?&;](?:access_token|id_token|refresh_token|token|api_key|apikey|key|secret|client_secret|password|passwd|pwd|auth|session|sessionid|sid|sig|signature|code)=)[^&\s#"']+/gi;
const OPAQUE_RE = /[A-Za-z0-9+/_=-]{24,}/g;

function globalOf(re) {
  return new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
}

// A line as it may be stored and shown: header and token masking (redact.js), secret-shaped query
// parameters, every match of the secret-leak pattern, and for secret-leak hits any long opaque token.
export function maskLine(line, { secretRe = BUILTIN_PATTERNS[0].re, secret = false } = {}) {
  let out = redactText(String(line)).replace(SECRET_PARAM_RE, `$1${MASK}`).replace(globalOf(secretRe), MASK);
  if (secret) out = out.replace(OPAQUE_RE, MASK);
  return out.slice(0, 300);
}

// ---------------------------------------------------------------- the board

const MAX_TAIL = 8192;       // a line longer than this is inspected in pieces
const RENEW_AT = 5000;       // fresh listener (and de-duplication set) after this many hits

export class SignalBoard extends EventEmitter {
  // lib: { SignalListener, SIGNAL_PATTERNS }; batches of new entries are emitted as 'signals'.
  constructor({ lib = builtinSignals, max = 300, flushMs = 250, target = null } = {}) {
    super();
    this.lib = lib;
    this.max = max;
    this.flushMs = flushMs;
    this.target = target;
    const sl = (lib.SIGNAL_PATTERNS || []).find((p) => p && p.id === 'secret-leak' && p.re instanceof RegExp);
    this.secretRe = sl ? sl.re : BUILTIN_PATTERNS[0].re;
    this.seq = 0;            // entry numbers never repeat while the hub runs, resets included
    this.entries = [];
    this.pending = [];
    this.timer = null;
    this.streams = new Map(); // pane id -> { decoder, tail }
    this._newListener();
  }

  _newListener() {
    this.listener = new this.lib.SignalListener(() => {}, Number.MAX_SAFE_INTEGER);
    this.created = 0;
  }

  // Raw PTY output of one pane. Only bugbounty panes count.
  feed(info, data) {
    if (!info || info.workspaceType !== 'bugbounty') return;
    let st = this.streams.get(info.id);
    if (!st) { st = { decoder: new StringDecoder('utf8'), tail: '' }; this.streams.set(info.id, st); }
    const text = (st.tail + st.decoder.write(Buffer.isBuffer(data) ? data : Buffer.from(String(data)))).replace(ROW_RE, '\n');
    const cut = text.lastIndexOf('\n');
    if (cut < 0) {
      if (text.length > MAX_TAIL) { st.tail = ''; this._lines(info, text); } else st.tail = text;
      return;
    }
    st.tail = text.slice(cut + 1);
    if (st.tail.length > MAX_TAIL) st.tail = st.tail.slice(-MAX_TAIL);
    this._lines(info, text.slice(0, cut));
  }

  _lines(info, raw) {
    for (const line of stripAnsi(raw).split(/\r\n|\n|\r/)) {
      if (!line.trim()) continue;
      const L = this.listener;
      const before = L.signals.length;
      try { L.inspect(line, `pane ${info.id}`); } catch { continue; }
      if (L.signals.length === before) continue;
      for (const s of L.signals.splice(before)) {
        this._add({ pattern: String(s.pattern), label: s.label, line: s.line, source: 'pane', pane: info.id, host: hostIdOf(info.host) });
      }
      L.signals.length = 0;
      if (++this.created >= RENEW_AT) this._newListener();
    }
  }

  // A BOLA diff result (bola.js runBola().result); only LIKELY_BOLA / UNAUTH_ACCESS become signals.
  addBola(result) {
    const verdict = String((result && result.verdict) || '');
    if (!BOLA_VERDICTS.has(verdict)) return null;
    const st = result.statuses || {};
    const v = (x) => (x === undefined || x === null ? '-' : String(x));
    return this._add({
      pattern: 'bola', label: `${verdict} (${String(result.severity || '-')})`,
      line: `${String(result.method || 'GET')} ${String(result.url || '')} -> A ${v(st.a)} / B ${v(st.b)} / unauth ${v(st.unauth)}`,
      source: 'bola', pane: null, host: null,
    });
  }

  _add({ pattern, label, line, source, pane, host }) {
    const e = {
      n: ++this.seq, pattern, label: maskLine(String(label || pattern)).slice(0, 80), rank: rankOf(pattern),
      line: maskLine(line, { secretRe: this.secretRe, secret: pattern === 'secret-leak' }),
      source, pane, host, target: this.target, ts: new Date().toISOString(),
    };
    this.entries.push(e);
    if (this.entries.length > this.max) {
      // Full: drop the least severe entry, the oldest of those.
      let drop = 0;
      for (let i = 1; i < this.entries.length; i++) if (this.entries[i].rank > this.entries[drop].rank) drop = i;
      const [gone] = this.entries.splice(drop, 1);
      this.pending = this.pending.filter((x) => x !== gone);
    }
    if (this.entries.includes(e)) { this.pending.push(e); this._schedule(); }
    return e;
  }

  _schedule() {
    if (this.timer) return;
    this.timer = setTimeout(() => this.flush(), this.flushMs);
    this.timer.unref?.();
  }

  // Emits the entries added since the last flush.
  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    if (!this.pending.length) return;
    const batch = this.pending;
    this.pending = [];
    this.emit('signals', batch);
  }

  // Most severe first, newest first within a rank.
  list() {
    return [...this.entries].sort((a, b) => a.rank - b.rank || b.n - a.n);
  }

  // A new target (or a clear): empty board, fresh de-duplication.
  reset(target = this.target) {
    this.target = target;
    this.entries = [];
    this.pending = [];
    clearTimeout(this.timer);
    this.timer = null;
    this._newListener();
  }

  forget(paneId) { this.streams.delete(paneId); }

  stop() { clearTimeout(this.timer); this.timer = null; }
}
