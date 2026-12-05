// Leak interlock for hub -> browser messages. Every hello, status and target message passes
// interlockCheck before it is sent: no config, API key, .env, token, header, cookie or password
// field may appear anywhere in it, a target carries only names and numbers, and its rules carry
// only automatedAllowed, maxRPS and notes.
import { redactText } from './redact.js';

const FORBIDDEN_KEY = /^(cfg|config|api[-_]?keys?|\.?env|dotenv|secrets?|passwords?|passwd|tokens?|headers|cookies?|authorization|credentials?)$/i;
export const RULE_KEYS = ['automatedAllowed', 'maxRPS', 'notes'];
export const TARGET_KEYS = ['name', 'hasScope', 'hasRules', 'scope', 'rules'];
const LIST_KEYS = ['name', 'hasScope', 'hasRules'];
const SCOPE_KEYS = ['hosts', 'wildcards', 'outOfScope', 'pathOnly', 'ignored'];

// Messages the interlock applies to. The burp feed carries masked header lines as strings
// (reqHeaderLines / respHeaderLines), never a `headers` object, and a redacted bodyPreview,
// so it passes the forbidden-key check like the rest. Signals (stage 8) carry pane text, so
// their entries take a fixed set of fields and every text field must already be masked.
// A `file` field anywhere is a relative name, never a full local path.
// Git Diff (stage 9): gitstatus carries relative file names and a branch, gitdiff masked diff text.
export const GUARDED = new Set(['hello', 'status', 'target', 'burp', 'bola', 'burp-action', 'signals', 'captured', 'shortlist',
  'gitstatus', 'gitdiff', 'workspaces', 'wsresult', 'sent', 'cmd-result', 'options', 'preview']);
export const SIGNAL_KEYS = ['n', 'pattern', 'label', 'rank', 'line', 'source', 'pane', 'host', 'target', 'ts'];

const onlyKeys = (obj, allowed) => Object.keys(obj).find((k) => !allowed.includes(k));
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const ABS_PATH = /^(?:[A-Za-z]:|[\\/]|~)/;

// True when text still holds something redact.js would mask, or a private key marker.
export function unmasked(text) {
  const s = String(text);
  return redactText(s) !== s || /BEGIN [A-Z ]*PRIVATE KEY/i.test(s);
}

function checkSignals(entries, where) {
  if (!Array.isArray(entries)) return `${where} is not a list`;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (!isObj(e)) return `${where}[${i}] is not an object`;
    const k = onlyKeys(e, SIGNAL_KEYS);
    if (k) return `${where}[${i}].${k} is not allowed`;
    for (const f of ['line', 'label', 'pattern']) {
      if (typeof e[f] !== 'string') return `${where}[${i}].${f} is not a string`;
      if (unmasked(e[f])) return `${where}[${i}].${f} carries an unmasked secret`;
    }
  }
  return null;
}

const relName = (s) => typeof s === 'string' && !ABS_PATH.test(s) && !/(^|[\\/])\.\.([\\/]|$)/.test(s);

function checkGit(msg) {
  if (msg.diff !== undefined) {
    if (typeof msg.diff !== 'string') return 'msg.diff is not a string';
    if (unmasked(msg.diff)) return 'msg.diff carries an unmasked secret';
  }
  if (msg.file !== undefined && !relName(msg.file)) return 'msg.file is not a relative name';
  if (msg.branch !== undefined && msg.branch !== null && (typeof msg.branch !== 'string' || unmasked(msg.branch))) return 'msg.branch is not a plain name';
  if (msg.files !== undefined) {
    if (!Array.isArray(msg.files)) return 'msg.files is not a list';
    for (let i = 0; i < msg.files.length; i++) {
      const f = msg.files[i];
      if (!isObj(f)) return `msg.files[${i}] is not an object`;
      const k = onlyKeys(f, ['file', 'x', 'y', 'from']);
      if (k) return `msg.files[${i}].${k} is not allowed`;
      if (!relName(f.file) || (f.from !== undefined && !relName(f.from))) return `msg.files[${i}] is not a relative name`;
    }
  }
  return null;
}

function checkTarget(t, where) {
  if (t === null || t === undefined) return null;
  if (!isObj(t)) return `${where} is not an object`;
  let k = onlyKeys(t, TARGET_KEYS);
  if (k) return `${where}.${k} is not allowed`;
  if (t.scope !== undefined) {
    if (!isObj(t.scope)) return `${where}.scope is not an object`;
    k = onlyKeys(t.scope, SCOPE_KEYS);
    if (k) return `${where}.scope.${k} is not allowed`;
  }
  if (t.rules !== undefined) {
    if (!isObj(t.rules)) return `${where}.rules is not an object`;
    k = onlyKeys(t.rules, RULE_KEYS);
    if (k) return `${where}.rules.${k} is not allowed`;
  }
  return null;
}

// -> { ok: true } | { ok: false, why }
export function interlockCheck(msg) {
  const seen = new Set();
  function walk(v, where, depth) {
    if (depth > 64) return `${where} is nested too deeply`;
    if (v === null || typeof v !== 'object') return null;
    if (seen.has(v)) return null;
    seen.add(v);
    for (const [k, child] of Object.entries(v)) {
      if (FORBIDDEN_KEY.test(k)) return `${where}.${k} is a forbidden field`;
      if (k === 'file' && typeof child === 'string' && ABS_PATH.test(child)) return `${where}.file is a full local path`;
      const why = walk(child, `${where}.${k}`, depth + 1);
      if (why) return why;
    }
    return null;
  }
  const why = walk(msg, 'msg', 0);
  if (why) return { ok: false, why };
  if (isObj(msg) && (msg.t === 'signals' || msg.signals !== undefined)) {
    const s = msg.t === 'signals' ? checkSignals(msg.entries, 'msg.entries') : checkSignals(msg.signals, 'msg.signals');
    if (s) return { ok: false, why: s };
  }
  // Command replies (stage 10) and choose-tree previews (stage 11) carry masked text only; key
  // bindings are command lines.
  if (isObj(msg) && (msg.t === 'cmd-result' || msg.t === 'preview')) {
    for (const f of msg.t === 'preview' ? ['text', 'error'] : ['output', 'error']) {
      if (msg[f] === undefined) continue;
      if (typeof msg[f] !== 'string') return { ok: false, why: `msg.${f} is not a string` };
      if (unmasked(msg[f])) return { ok: false, why: `msg.${f} carries an unmasked secret` };
    }
  }
  if (isObj(msg) && isObj(msg.bindings)) {
    for (const [k, line] of Object.entries(msg.bindings)) {
      if (line !== null && (typeof line !== 'string' || unmasked(line))) return { ok: false, why: `msg.bindings[${JSON.stringify(k)}] is not a plain command line` };
    }
  }
  if (isObj(msg) && (msg.t === 'gitstatus' || msg.t === 'gitdiff')) {
    const g = checkGit(msg);
    if (g) return { ok: false, why: g };
    return { ok: true };
  }
  if (isObj(msg) && msg.t !== 'signals' && msg.t !== 'shortlist' && msg.t !== 'captured') {
    const t = checkTarget(msg.target, 'msg.target');
    if (t) return { ok: false, why: t };
    if (msg.targets !== undefined) {
      if (!Array.isArray(msg.targets)) return { ok: false, why: 'msg.targets is not a list' };
      for (let i = 0; i < msg.targets.length; i++) {
        const e = msg.targets[i];
        const k = isObj(e) ? onlyKeys(e, LIST_KEYS) : 'entry';
        if (k) return { ok: false, why: `msg.targets[${i}].${k} is not allowed` };
      }
    }
  }
  return { ok: true };
}
