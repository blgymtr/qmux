// Leak interlock for hub -> browser messages. Every hello, status and target message passes
// interlockCheck before it is sent: no config, API key, .env, token, header, cookie or password
// field may appear anywhere in it, a target carries only names and numbers, and its rules carry
// only automatedAllowed, maxRPS and notes.
import { redactText } from './redact.js';
import { PUBLIC_HOST_KEYS, HOST_COLORS, HOST_ID, HOST_LABEL, LOCAL_HOST_ID } from './hosts.js';
import { THEME_NAMES, FONT_SIZE_MIN, FONT_SIZE_MAX } from '../public/ui.js';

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
// Paste buffers (stage 11): `buffers` (and hello.buffers) list names, sizes and a masked first line;
// `buffer-saved` and `sent` name a buffer only. Buffer text itself never leaves the hub unmasked.
// display-popup (stage 11): `popup` (and hello.popup) is null or { pane, w, h, closeOnExit } only;
// the popup's terminal output takes the normal output frames like every pane.
// pipe-pane (stage 11): `pipes` (and hello.pipes) is a list of { pane, name } only: a pane id and a
// bare *.log file name, never a folder or the piped text. Window alerts (monitor-activity /
// monitor-silence): `alerts` (and hello.alerts) is a list of { window, activity, silence } only.
// Hosts (stage 12): a top-level `hosts` field (hello.hosts, or any later message) is a list of
// { id, label, color, kind } only, pc first and the only local host: never an ssh target, port,
// identity file, folder or tunnel flag. `sent` names hosts by id and label only (checkSent).
// Stage 13: `cmd-result` takes a fixed set of fields; find-window's `matches` are exact, short and
// masked (checkCmdResult), display-panes' `duration` a whole number.
// Stage 14: `layout` (and hello.layout) passes too: the forbidden-key walk, and the focus memory
// fields are ids only: lastWindow a window id, lastActive a pane id, lastWorkspace a plain
// workspace name (checkLayout).
// Stage 14.2: pane infos pass too (`pane` and `spawned` carry one as msg.pane, `panes` and hello a
// list as msg.panes): customTitle, when there, is true or false, and a title is a short string
// redact.js leaves alone (checkPaneInfo; src/panes.js masks every title where it is set).
// `clear-history` is exactly { t, pane } with a pane id (checkClearHistory).
export const GUARDED = new Set(['hello', 'status', 'target', 'burp', 'bola', 'burp-action', 'signals', 'captured', 'shortlist',
  'gitstatus', 'gitdiff', 'workspaces', 'wsresult', 'sent', 'cmd-result', 'options', 'preview', 'buffers', 'buffer-saved', 'popup',
  'pipes', 'alerts', 'layout', 'pane', 'panes', 'spawned', 'clear-history']);
export const CLEAR_HISTORY_KEYS = ['t', 'pane'];
export const PANE_TITLE_WIRE_MAX = 400;
export const PIPE_KEYS = ['pane', 'name'];
export const ALERT_KEYS = ['window', 'activity', 'silence'];
// A pipe-pane file name: a bare name ending in .log (src/pipes.js checks it before any file is opened).
export const PIPE_NAME = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,95}\.log$/;
export const POPUP_KEYS = ['pane', 'w', 'h', 'closeOnExit'];
export const SIGNAL_KEYS = ['n', 'pattern', 'label', 'rank', 'line', 'source', 'pane', 'host', 'target', 'ts'];
export const BUFFER_KEYS = ['name', 'size', 'lines', 'preview'];
export const BUFFER_SAVED_KEYS = ['t', 'req', 'ok', 'name', 'size', 'error'];
export const BUFFER_NAME = /^[A-Za-z0-9_.-]{1,32}$/;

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

// A buffer name is a short plain word that redact.js leaves alone.
export const plainBufferName = (s) => typeof s === 'string' && BUFFER_NAME.test(s) && !unmasked(s);

function checkBuffers(list, where) {
  if (!Array.isArray(list)) return `${where} is not a list`;
  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    if (!isObj(e)) return `${where}[${i}] is not an object`;
    const k = onlyKeys(e, BUFFER_KEYS);
    if (k) return `${where}[${i}].${k} is not allowed`;
    if (!plainBufferName(e.name)) return `${where}[${i}].name is not a plain buffer name`;
    if (typeof e.preview !== 'string' || unmasked(e.preview)) return `${where}[${i}].preview carries an unmasked secret`;
    if (!Number.isInteger(e.size) || !Number.isInteger(e.lines)) return `${where}[${i}] sizes are not whole numbers`;
  }
  return null;
}

function checkPopup(p, where) {
  if (p === null) return null;
  if (!isObj(p)) return `${where} is not an object or null`;
  const k = onlyKeys(p, POPUP_KEYS);
  if (k) return `${where}.${k} is not allowed`;
  if (!Number.isInteger(p.pane) || p.pane < 1) return `${where}.pane is not a pane id`;
  for (const f of ['w', 'h']) if (!Number.isInteger(p[f]) || p[f] < 20 || p[f] > 95) return `${where}.${f} is not a size from 20 to 95`;
  if (typeof p.closeOnExit !== 'boolean') return `${where}.closeOnExit is not true or false`;
  return null;
}

export const plainPipeName = (s) => typeof s === 'string' && PIPE_NAME.test(s) && !s.includes('..') && !unmasked(s);

function checkPipes(list, where) {
  if (!Array.isArray(list)) return `${where} is not a list`;
  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    if (!isObj(e)) return `${where}[${i}] is not an object`;
    const k = onlyKeys(e, PIPE_KEYS);
    if (k) return `${where}[${i}].${k} is not allowed`;
    if (!Number.isInteger(e.pane) || e.pane < 1) return `${where}[${i}].pane is not a pane id`;
    if (!plainPipeName(e.name)) return `${where}[${i}].name is not a bare pipe file name`;
  }
  return null;
}

function checkAlerts(list, where) {
  if (!Array.isArray(list)) return `${where} is not a list`;
  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    if (!isObj(e)) return `${where}[${i}] is not an object`;
    const k = onlyKeys(e, ALERT_KEYS);
    if (k) return `${where}[${i}].${k} is not allowed`;
    if (!Number.isInteger(e.window) || e.window < 1) return `${where}[${i}].window is not a window id`;
    if (typeof e.activity !== 'boolean' || typeof e.silence !== 'boolean') return `${where}[${i}] flags are not true or false`;
  }
  return null;
}

// The shared layout's focus memory (stage 14). The rest of the layout is checked by the walk.
export const LAYOUT_NAME_MAX = 40;
function checkLayout(lay, where) {
  if (!isObj(lay)) return `${where} is not an object`;
  if (lay.lastWindow !== undefined && !paneId(lay.lastWindow)) return `${where}.lastWindow is not a window id`;
  if (lay.lastWorkspace !== undefined
    && (typeof lay.lastWorkspace !== 'string' || lay.lastWorkspace.length > LAYOUT_NAME_MAX || unmasked(lay.lastWorkspace))) {
    return `${where}.lastWorkspace is not a plain workspace name`;
  }
  if (!Array.isArray(lay.windows)) return `${where}.windows is not a list`;
  for (let i = 0; i < lay.windows.length; i++) {
    const w = lay.windows[i];
    if (!isObj(w)) return `${where}.windows[${i}] is not an object`;
    if (w.lastActive !== undefined && !paneId(w.lastActive)) return `${where}.windows[${i}].lastActive is not a pane id`;
  }
  return null;
}

function checkHosts(list, where) {
  if (!Array.isArray(list)) return `${where} is not a list`;
  if (list.length === 0) return `${where} is empty (pc is always there)`;
  const ids = new Set();
  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    if (!isObj(e)) return `${where}[${i}] is not an object`;
    const k = onlyKeys(e, PUBLIC_HOST_KEYS);
    if (k) return `${where}[${i}].${k} is not allowed`;
    const missing = PUBLIC_HOST_KEYS.find((f) => e[f] === undefined);
    if (missing) return `${where}[${i}].${missing} is missing`;
    if (typeof e.id !== 'string' || (e.id !== LOCAL_HOST_ID && !HOST_ID.test(e.id))) return `${where}[${i}].id is not a host id`;
    if (ids.has(e.id)) return `${where}[${i}].id is used twice`;
    ids.add(e.id);
    if (typeof e.label !== 'string' || !HOST_LABEL.test(e.label)) return `${where}[${i}].label is not a host label`;
    if (!HOST_COLORS.includes(e.color)) return `${where}[${i}].color is not a palette colour`;
    const local = i === 0;
    if (local !== (e.id === LOCAL_HOST_ID)) return `${where}[${i}]: pc must come first, once`;
    if (e.kind !== (local ? 'local' : 'remote')) return `${where}[${i}].kind must be ${local ? 'local' : 'remote'}`;
  }
  return null;
}

// `sent` (send-to-pane / buffer-paste answers): a buffer name only; the aimed pane's host as a host
// id and label; `remote` (stage 12) a list of { pane, label } only; `mac` (stage 11) pane ids only.
export const SENT_REMOTE_KEYS = ['pane', 'label'];
const paneId = (v) => Number.isInteger(v) && v >= 1;
function checkSent(msg) {
  if (msg.buffer !== undefined && !plainBufferName(msg.buffer)) return 'msg.buffer is not a plain buffer name';
  if (msg.host !== undefined && (typeof msg.host !== 'string' || !HOST_ID.test(msg.host))) return 'msg.host is not a host id';
  if (msg.label !== undefined && (typeof msg.label !== 'string' || !HOST_LABEL.test(msg.label))) return 'msg.label is not a host label';
  if (msg.mac !== undefined && (!Array.isArray(msg.mac) || !msg.mac.every(paneId))) return 'msg.mac is not a list of pane ids';
  if (msg.remote !== undefined) {
    if (!Array.isArray(msg.remote)) return 'msg.remote is not a list';
    for (let i = 0; i < msg.remote.length; i++) {
      const e = msg.remote[i];
      if (!isObj(e)) return `msg.remote[${i}] is not an object`;
      const k = onlyKeys(e, SENT_REMOTE_KEYS);
      if (k) return `msg.remote[${i}].${k} is not allowed`;
      if (!paneId(e.pane)) return `msg.remote[${i}].pane is not a pane id`;
      if (typeof e.label !== 'string' || !HOST_LABEL.test(e.label)) return `msg.remote[${i}].label is not a host label`;
    }
  }
  return null;
}

// One pane info (stage 14.2). The forbidden-key walk covers the rest of it.
function checkPaneInfo(p, where) {
  if (!isObj(p)) return `${where} is not an object`;
  if (!paneId(p.id)) return `${where}.id is not a pane id`;
  if (p.customTitle !== undefined && typeof p.customTitle !== 'boolean') return `${where}.customTitle is not true or false`;
  if (p.title !== undefined && (typeof p.title !== 'string' || p.title.length > PANE_TITLE_WIRE_MAX)) return `${where}.title is not a short string`;
  if (p.title !== undefined && unmasked(p.title)) return `${where}.title carries an unmasked secret`;
  return null;
}

function checkPaneList(list, where) {
  if (!Array.isArray(list)) return `${where} is not a list`;
  for (let i = 0; i < list.length; i++) {
    const why = checkPaneInfo(list[i], `${where}[${i}]`);
    if (why) return why;
  }
  return null;
}

// `options` (and hello.options), stage 14.3: a flat object of short plain values. font-size, when
// there, is a whole number from 10 to 24 and theme one of the four preset names - the page turns
// them into an xterm font size and a data-theme attribute, so nothing else may pass. `options`
// carries exactly { t, options, bindings }.
export const OPTIONS_MSG_KEYS = ['t', 'options', 'bindings'];
export const OPTION_VALUE_MAX = 64;
function checkOptions(o, where) {
  if (!isObj(o)) return `${where} is not an object`;
  for (const [k, v] of Object.entries(o)) {
    if (typeof v === 'number' ? !Number.isFinite(v) : typeof v !== 'string' || v.length > OPTION_VALUE_MAX || unmasked(v)) {
      return `${where}[${JSON.stringify(k.slice(0, 40))}] is not a short plain value`;
    }
  }
  const fs = o['font-size'];
  if (fs !== undefined && !(Number.isInteger(fs) && fs >= FONT_SIZE_MIN && fs <= FONT_SIZE_MAX)) {
    return `${where}["font-size"] is not a whole number from ${FONT_SIZE_MIN} to ${FONT_SIZE_MAX}`;
  }
  if (o.theme !== undefined && !THEME_NAMES.includes(o.theme)) return `${where}.theme is not a theme preset (${THEME_NAMES.join(', ')})`;
  return null;
}

// `clear-history` (stage 14.2): exactly { t: 'clear-history', pane: <pane id> }, nothing else.
function checkClearHistory(msg) {
  const k = onlyKeys(msg, CLEAR_HISTORY_KEYS);
  if (k) return `msg.${k} is not allowed`;
  if (!paneId(msg.pane)) return 'msg.pane is not a pane id';
  return null;
}

// `cmd-result` (stage 13): a fixed set of fields. `action` / `mode` are short words; `duration`
// (display-panes) whole milliseconds; `matches` (find-window) a list of FindMatch with exactly
// { window, index, pane, kind, text }, the text masked and short. Never a pane's whole screen.
export const CMD_RESULT_KEYS = ['t', 'req', 'ok', 'output', 'error', 'action', 'mode', 'matches', 'duration'];
export const FIND_MATCH_KEYS = ['window', 'index', 'pane', 'kind', 'text'];
export const FIND_KINDS = ['name', 'title', 'content'];
const WORD = /^[a-z][a-z-]{0,31}$/;
function checkCmdResult(msg) {
  const k = onlyKeys(msg, CMD_RESULT_KEYS);
  if (k) return `msg.${k} is not allowed`;
  for (const f of ['action', 'mode']) {
    if (msg[f] !== undefined && (typeof msg[f] !== 'string' || !WORD.test(msg[f]))) return `msg.${f} is not a plain word`;
  }
  if (msg.duration !== undefined && (!Number.isInteger(msg.duration) || msg.duration < 0 || msg.duration > 60000)) return 'msg.duration is not a whole number of milliseconds';
  if (msg.matches === undefined) return null;
  if (!Array.isArray(msg.matches)) return 'msg.matches is not a list';
  if (msg.matches.length > 500) return 'msg.matches is too long';
  for (let i = 0; i < msg.matches.length; i++) {
    const m = msg.matches[i];
    if (!isObj(m)) return `msg.matches[${i}] is not an object`;
    const x = onlyKeys(m, FIND_MATCH_KEYS);
    if (x) return `msg.matches[${i}].${x} is not allowed`;
    if (!paneId(m.window)) return `msg.matches[${i}].window is not a window id`;
    if (!paneId(m.pane)) return `msg.matches[${i}].pane is not a pane id`;
    if (!Number.isInteger(m.index) || m.index < 0) return `msg.matches[${i}].index is not a window index`;
    if (!FIND_KINDS.includes(m.kind)) return `msg.matches[${i}].kind is not name, title or content`;
    if (typeof m.text !== 'string' || m.text.length > 400) return `msg.matches[${i}].text is not a short string`;
    if (unmasked(m.text)) return `msg.matches[${i}].text carries an unmasked secret`;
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
  if (isObj(msg) && msg.t === 'cmd-result') {
    const c = checkCmdResult(msg);
    if (c) return { ok: false, why: c };
  }
  if (isObj(msg) && (msg.t === 'buffers' || msg.buffers !== undefined)) {
    const b = checkBuffers(msg.buffers, 'msg.buffers');
    if (b) return { ok: false, why: b };
  }
  if (isObj(msg) && msg.t === 'buffer-saved') {
    const k = onlyKeys(msg, BUFFER_SAVED_KEYS);
    if (k) return { ok: false, why: `msg.${k} is not allowed` };
    if (msg.name !== undefined && !plainBufferName(msg.name)) return { ok: false, why: 'msg.name is not a plain buffer name' };
    if (msg.error !== undefined && (typeof msg.error !== 'string' || unmasked(msg.error))) return { ok: false, why: 'msg.error is not plain text' };
  }
  if (isObj(msg) && (msg.t === 'popup' || msg.popup !== undefined)) {
    if (msg.t === 'popup') {
      const k = onlyKeys(msg, ['t', 'popup']);
      if (k) return { ok: false, why: `msg.${k} is not allowed` };
    }
    const p = checkPopup(msg.popup, 'msg.popup');
    if (p) return { ok: false, why: p };
  }
  if (isObj(msg) && msg.hosts !== undefined) {
    const h = checkHosts(msg.hosts, 'msg.hosts');
    if (h) return { ok: false, why: h };
  }
  if (isObj(msg) && (msg.t === 'layout' || msg.layout !== undefined)) {
    if (msg.t === 'layout') {
      const k = onlyKeys(msg, ['t', 'layout']);
      if (k) return { ok: false, why: `msg.${k} is not allowed` };
    }
    const l = checkLayout(msg.layout, 'msg.layout');
    if (l) return { ok: false, why: l };
  }
  for (const [kind, check] of [['pipes', checkPipes], ['alerts', checkAlerts]]) {
    if (!isObj(msg) || (msg.t !== kind && msg[kind] === undefined)) continue;
    if (msg.t === kind) {
      const k = onlyKeys(msg, ['t', kind]);
      if (k) return { ok: false, why: `msg.${k} is not allowed` };
    }
    const why = check(msg[kind], `msg.${kind}`);
    if (why) return { ok: false, why };
  }
  if (isObj(msg) && msg.t === 'sent') {
    const s = checkSent(msg);
    if (s) return { ok: false, why: s };
  }
  if (isObj(msg) && (msg.t === 'options' || msg.options !== undefined)) {
    if (msg.t === 'options') {
      const k = onlyKeys(msg, OPTIONS_MSG_KEYS);
      if (k) return { ok: false, why: `msg.${k} is not allowed` };
    }
    const o = checkOptions(msg.options, 'msg.options');
    if (o) return { ok: false, why: o };
  }
  if (isObj(msg) && msg.t === 'clear-history') {
    const c = checkClearHistory(msg);
    if (c) return { ok: false, why: c };
  }
  if (isObj(msg) && (msg.t === 'pane' || msg.t === 'spawned')) {
    const p = checkPaneInfo(msg.pane, 'msg.pane');
    if (p) return { ok: false, why: p };
  }
  if (isObj(msg) && (msg.t === 'panes' || msg.panes !== undefined)) {
    const p = checkPaneList(msg.panes, 'msg.panes');
    if (p) return { ok: false, why: p };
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
