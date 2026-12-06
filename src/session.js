// Session / layout persistence (stage 13, tmux-resurrect style): save-layout (Ctrl+B Ctrl+S) and
// restore-layout (Ctrl+B Ctrl+R). Only safe structure goes to <run dir>/session-state.json:
//   workspace ids, window names (masked, never path-like), the pane tree of every window with each
//   pane's config.json profile name and host id, split sizes, the active pane (as a leaf index),
//   zoom, the preset layout name, base-index, mouse and the window options synchronize-panes,
//   monitor-activity and monitor-silence.
// Never: pane output, scrollback, titles, command history, buffer contents, pipe files, tokens,
// folders, ssh targets, ports, identity files or any other connection detail. Pane ids are not
// kept either: a restore starts new panes.
//
// The file is written whole (a temp file in the same folder, then rename) and read back under a
// size cap with a strict schema: an unknown key, a bad or path-like name, a wrong type or a file
// that is too large refuses the whole file; nothing in it is used.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import * as L from '../public/layout.js';
import { HOST_ID } from './hosts.js';
import { redactText } from './redact.js';
import { unmasked } from './interlock.js';

export const STATE_FILE = 'session-state.json';
export const STATE_REL = `run/${STATE_FILE}`; // what messages name; never the full folder
export const STATE_KIND = 'qmux-session-state';
export const STATE_VERSION = 1;
export const STATE_MAX_BYTES = 256 * 1024;
export const STATE_MAX_WINDOWS = 64;   // layout.js keeps at most 64 windows
export const STATE_MAX_PANES = 128;    // a restore starts at most this many panes
export const STATE_MAX_WORKSPACES = 128;
const MAX_CHILDREN = 32;
const MAX_DEPTH = 16;
const NAME_MAX = 60;

// Profile and workspace names: a plain word (letters, digits, _ . -), never a path, never "..".
export const STATE_NAME = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,39}$/;
export const plainName = (s) => typeof s === 'string' && STATE_NAME.test(s) && !s.includes('..');

// Window names are free text, but never control or direction-changing characters, never a path
// (no / or \, no .., no C: or ~ at the start) and never anything redact.js would mask.
// Built from code points so this file stays ASCII: C0 and C1 controls, zero-width and direction
// marks, line / paragraph separators, bidi embeddings and isolates, the byte order mark.
const chr = (n) => String.fromCharCode(n);
const span = (a, b) => `${chr(a)}-${chr(b)}`;
const BAD_NAME_CHARS = new RegExp(`[${span(0x00, 0x1f)}${span(0x7f, 0x9f)}${span(0x200b, 0x200f)}${span(0x2028, 0x202e)}${span(0x2066, 0x2069)}${chr(0xfeff)}]`);
const BOM = chr(0xfeff);

export function safeWindowName(s) {
  if (typeof s !== 'string' || s.length > NAME_MAX) return false;
  if (BAD_NAME_CHARS.test(s)) return false;
  if (/[\\/]/.test(s) || s.includes('..') || /^\s*(~|[A-Za-z]:)/.test(s)) return false;
  return !unmasked(s);
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const extraKey = (obj, allowed) => Object.keys(obj).find((k) => !allowed.includes(k));
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

export const TOP_KEYS = ['qmux', 'version', 'savedAt', 'options', 'workspaces', 'current', 'windows'];
export const OPTION_KEYS = ['base-index', 'mouse'];
export const WINDOW_KEYS = ['name', 'workspace', 'active', 'zoom', 'layout', 'sync', 'monitorActivity', 'monitorSilence', 'root'];
export const LEAF_KEYS = ['profile', 'host'];
export const SPLIT_KEYS = ['dir', 'sizes', 'children'];

export class StateError extends Error {}
const refuse = (why) => { throw new StateError(why); };

// ---------------------------------------------------------------- save

// The state of a hub, as plain safe data. layout: the shared layout; pane(id): a pane info;
// options: the hub's options; workspaces: workspace ids. -> { state, notes: [text] }
// notes say what could not be kept (a pane whose profile name is not plain, a path-like name...).
export function buildState({ layout, pane, options = {}, workspaces = [], now = new Date() }) {
  const notes = [];
  const windows = [];
  let current = null;
  let panes = 0;
  const base = Number(options['base-index']) || 0;
  layout.windows.forEach((w, i) => {
    const where = `window ${i + base}`;
    if (windows.length >= STATE_MAX_WINDOWS) { notes.push(`${where}: not saved (at most ${STATE_MAX_WINDOWS} windows)`); return; }
    if (!plainName(w.workspace)) { notes.push(`${where}: not saved (its workspace name is not a plain name)`); return; }
    const kept = [];
    const leafOf = (id) => {
      const p = pane(id);
      if (!p || p.popup === true) return null;
      if (!plainName(p.profile)) { notes.push(`${where}: pane %${id} not saved (its profile name is not a plain name)`); return null; }
      if (typeof p.host !== 'string' || !HOST_ID.test(p.host)) { notes.push(`${where}: pane %${id} not saved (no host id)`); return null; }
      if (panes + kept.length >= STATE_MAX_PANES) { notes.push(`${where}: pane %${id} not saved (at most ${STATE_MAX_PANES} panes)`); return null; }
      kept.push(id);
      return { profile: p.profile, host: p.host };
    };
    const root = pruneTree(w.root, leafOf);
    if (!root) { notes.push(`${where}: not saved (no pane in it could be saved)`); return; }
    panes += kept.length;
    let name = redactText(String(w.name || '')).replace(/[\x00-\x1f\x7f]/g, '').slice(0, NAME_MAX);
    if (name && !safeWindowName(name)) { notes.push(`${where}: its name was not saved (it looks like a path or holds a secret)`); name = ''; }
    const win = {
      name, workspace: w.workspace,
      active: Math.max(0, kept.indexOf(w.active)),
      zoom: w.zoom === true && kept.length > 1,
      ...(L.LAYOUTS.includes(w.layout) ? { layout: w.layout } : {}),
      ...(w.sync === true ? { sync: true } : {}),
      ...(w.monitorActivity === true ? { monitorActivity: true } : {}),
      ...(L.silenceOf(w) ? { monitorSilence: L.silenceOf(w) } : {}),
      root,
    };
    if (w.id === layout.current) current = windows.length;
    windows.push(win);
  });
  const state = {
    qmux: STATE_KIND, version: STATE_VERSION, savedAt: now.toISOString(),
    options: {
      'base-index': Number.isInteger(options['base-index']) && options['base-index'] >= 0 && options['base-index'] <= 9 ? options['base-index'] : 0,
      mouse: options.mouse === 'off' ? 'off' : 'on',
    },
    workspaces: [...new Set(workspaces)].filter(plainName).slice(0, STATE_MAX_WORKSPACES),
    current: current === null && windows.length ? 0 : current,
    windows,
  };
  return { state, notes };
}

// A tree with every leaf mapped by leafOf (null drops it); splits of one child collapse.
function pruneTree(node, leafOf) {
  if (!node) return null;
  if ('pane' in node) return leafOf(node.pane);
  const kids = [];
  const sizes = [];
  node.children.forEach((c, i) => {
    const k = pruneTree(c, leafOf);
    if (k) { kids.push(k); sizes.push(node.sizes[i]); }
  });
  if (!kids.length) return null;
  if (kids.length === 1) return kids[0];
  const sum = sizes.reduce((a, b) => a + b, 0);
  return { dir: node.dir, sizes: sizes.map((x) => Math.round((x / sum) * 1e6) / 1e6), children: kids };
}

// ---------------------------------------------------------------- validate

const countLeaves = (n) => ('profile' in n ? 1 : n.children.reduce((a, c) => a + countLeaves(c), 0));

function checkNode(n, where, depth) {
  if (depth > MAX_DEPTH) refuse(`${where}: nested deeper than ${MAX_DEPTH}`);
  if (!isObj(n)) refuse(`${where}: not an object`);
  if ('profile' in n || 'host' in n) {
    const k = extraKey(n, LEAF_KEYS);
    if (k) refuse(`${where}: unknown key ${JSON.stringify(k.slice(0, 40))}`);
    if (!plainName(n.profile)) refuse(`${where}.profile: not a plain profile name`);
    if (typeof n.host !== 'string' || !HOST_ID.test(n.host)) refuse(`${where}.host: not a host id`);
    return;
  }
  const k = extraKey(n, SPLIT_KEYS);
  if (k) refuse(`${where}: unknown key ${JSON.stringify(k.slice(0, 40))}`);
  if (n.dir !== 'row' && n.dir !== 'col') refuse(`${where}.dir: must be row or col`);
  if (!Array.isArray(n.children) || n.children.length < 2 || n.children.length > MAX_CHILDREN) refuse(`${where}.children: 2 to ${MAX_CHILDREN} entries`);
  if (!Array.isArray(n.sizes) || n.sizes.length !== n.children.length) refuse(`${where}.sizes: one size per child`);
  if (!n.sizes.every((s) => typeof s === 'number' && Number.isFinite(s) && s > 0 && s <= 1)) refuse(`${where}.sizes: fractions above 0, at most 1`);
  n.children.forEach((c, i) => checkNode(c, `${where}.children[${i}]`, depth + 1));
}

// The strict schema. -> the same object (already parsed JSON), or throws StateError.
export function validateState(s) {
  if (!isObj(s)) refuse('not an object');
  const k = extraKey(s, TOP_KEYS);
  if (k) refuse(`unknown key ${JSON.stringify(k.slice(0, 40))}`);
  if (s.qmux !== STATE_KIND) refuse(`not a qmux session state (qmux must be "${STATE_KIND}")`);
  if (s.version !== STATE_VERSION) refuse(`version must be ${STATE_VERSION}`);
  if (typeof s.savedAt !== 'string' || !ISO.test(s.savedAt)) refuse('savedAt: not an ISO time');
  if (!isObj(s.options)) refuse('options: not an object');
  const ok = extraKey(s.options, OPTION_KEYS);
  if (ok) refuse(`options: unknown key ${JSON.stringify(ok.slice(0, 40))}`);
  const bi = s.options['base-index'];
  if (bi !== undefined && !(Number.isInteger(bi) && bi >= 0 && bi <= 9)) refuse('options.base-index: a whole number from 0 to 9');
  const mouse = s.options.mouse;
  if (mouse !== undefined && mouse !== 'on' && mouse !== 'off') refuse('options.mouse: on or off');
  if (!Array.isArray(s.workspaces) || s.workspaces.length > STATE_MAX_WORKSPACES) refuse(`workspaces: a list of at most ${STATE_MAX_WORKSPACES} names`);
  s.workspaces.forEach((w, i) => { if (!plainName(w)) refuse(`workspaces[${i}]: not a plain workspace name`); });
  if (!Array.isArray(s.windows) || s.windows.length > STATE_MAX_WINDOWS) refuse(`windows: a list of at most ${STATE_MAX_WINDOWS} windows`);
  if (s.current !== null && !(Number.isInteger(s.current) && s.current >= 0 && s.current < s.windows.length)) refuse('current: a window index or null');
  let panes = 0;
  s.windows.forEach((w, i) => {
    const where = `windows[${i}]`;
    if (!isObj(w)) refuse(`${where}: not an object`);
    const wk = extraKey(w, WINDOW_KEYS);
    if (wk) refuse(`${where}: unknown key ${JSON.stringify(wk.slice(0, 40))}`);
    if (typeof w.name !== 'string' || (w.name !== '' && !safeWindowName(w.name))) refuse(`${where}.name: not a safe window name (no control characters, paths or secrets, at most ${NAME_MAX} characters)`);
    if (!plainName(w.workspace)) refuse(`${where}.workspace: not a plain workspace name`);
    if (w.zoom !== undefined && typeof w.zoom !== 'boolean') refuse(`${where}.zoom: true or false`);
    if (w.layout !== undefined && !L.LAYOUTS.includes(w.layout)) refuse(`${where}.layout: one of ${L.LAYOUTS.join(', ')}`);
    for (const f of ['sync', 'monitorActivity']) if (w[f] !== undefined && typeof w[f] !== 'boolean') refuse(`${where}.${f}: true or false`);
    if (w.monitorSilence !== undefined && !(Number.isInteger(w.monitorSilence) && w.monitorSilence >= 0 && w.monitorSilence <= L.MONITOR_SILENCE_MAX)) {
      refuse(`${where}.monitorSilence: whole seconds from 0 to ${L.MONITOR_SILENCE_MAX}`);
    }
    checkNode(w.root, `${where}.root`, 0);
    const n = countLeaves(w.root);
    if (!(Number.isInteger(w.active) && w.active >= 0 && w.active < n)) refuse(`${where}.active: a pane index in the window`);
    panes += n;
    if (panes > STATE_MAX_PANES) refuse(`more than ${STATE_MAX_PANES} panes`);
  });
  return s;
}

// The file's text -> a valid state, or throws StateError. JSON.parse never builds prototypes, and
// a "__proto__" key is an unknown key like any other.
export function parseState(text) {
  if (typeof text !== 'string') refuse('not text');
  if (Buffer.byteLength(text, 'utf8') > STATE_MAX_BYTES) refuse(`larger than ${STATE_MAX_BYTES / 1024} KB`);
  let data;
  try { data = JSON.parse(text.startsWith(BOM) ? text.slice(1) : text); } catch { refuse('not valid JSON'); }
  return validateState(data);
}

// ---------------------------------------------------------------- restore plan

// Which windows and panes of a valid state this hub can open. profileHost(name) -> the host id of a
// config.json profile, or null when there is no such profile; workspaces: the hub's workspace ids.
// Only config.json profiles by name: a pane whose profile is unknown here, or whose profile now
// runs on another host than the saved one, is skipped (and named in `skipped`). A window whose
// workspace is not defined is skipped whole. -> { windows: [{ index, ...window, root, active }], skipped }
export function planRestore(state, { profileHost, workspaces }) {
  const skipped = [];
  const windows = [];
  const base = state.options['base-index'] ?? 0;
  state.windows.forEach((w, i) => {
    const where = `window ${i + base}${w.name ? ` (${w.name})` : ''}`;
    if (!workspaces.includes(w.workspace)) { skipped.push(`${where}: workspace ${w.workspace} is not defined`); return; }
    let leaf = 0;
    let active = null;
    let kept = 0;
    const root = pruneTree(toPaneTree(w.root), (n) => {
      const index = leaf++;
      const host = profileHost(n.profile);
      if (host === null) { skipped.push(`${where} pane ${index}: profile ${n.profile} is not in config.json`); return null; }
      if (host !== n.host) { skipped.push(`${where} pane ${index}: profile ${n.profile} runs on host ${host} here, not ${n.host}`); return null; }
      if (index === w.active) active = kept;
      kept++;
      return { profile: n.profile, host };
    });
    if (!root) { skipped.push(`${where}: no pane left to open`); return; }
    windows.push({
      index: i, name: w.name, workspace: w.workspace, root, active: active ?? 0,
      zoom: w.zoom === true && kept > 1,
      ...(w.layout ? { layout: w.layout } : {}),
      ...(w.sync === true ? { sync: true } : {}),
      ...(w.monitorActivity === true ? { monitorActivity: true } : {}),
      ...(w.monitorSilence ? { monitorSilence: w.monitorSilence } : {}),
    });
  });
  return { windows, skipped };
}

// The saved tree with leaves as { pane: leaf } (the shape pruneTree walks).
function toPaneTree(n) {
  if ('profile' in n) return { pane: n };
  return { dir: n.dir, sizes: n.sizes, children: n.children.map(toPaneTree) };
}

// Leaves of a planned tree, in order, with their share of the window (for the first pane size).
export function plannedLeaves(root) {
  const out = [];
  (function walk(n, w, h) {
    if ('profile' in n) { out.push({ leaf: n, w, h }); return; }
    n.children.forEach((c, i) => walk(c, n.dir === 'row' ? w * n.sizes[i] : w, n.dir === 'col' ? h * n.sizes[i] : h));
  })(root, 1, 1);
  return out;
}

// A planned tree with its leaves replaced by pane ids (ids: Map leaf -> pane id; a leaf without an
// id is dropped). -> a layout.js node, or null.
export function paneTree(root, ids) {
  return pruneTree(toPaneTree(root), (leaf) => (ids.has(leaf) ? { pane: ids.get(leaf) } : null));
}

// ---------------------------------------------------------------- the file

// Writes the state atomically: a new temp file next to the target (exclusive create, owner-only
// mode), then a rename over the old file. On any error the temp file is removed and the old file
// is left as it was. fsImpl is for tests. -> { bytes }
export function writeState(runDir, state, fsImpl = fs) {
  validateState(JSON.parse(JSON.stringify(state))); // never write what a restore would refuse
  const text = `${JSON.stringify(state, null, 2)}\n`;
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > STATE_MAX_BYTES) refuse(`the state is larger than ${STATE_MAX_BYTES / 1024} KB`);
  fsImpl.mkdirSync(runDir, { recursive: true });
  const file = path.join(runDir, STATE_FILE);
  const tmp = path.join(runDir, `.${STATE_FILE}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    fsImpl.writeFileSync(tmp, text, { flag: 'wx', mode: 0o600 });
    fsImpl.renameSync(tmp, file);
  } catch (err) {
    try { fsImpl.rmSync(tmp, { force: true }); } catch { /* already gone */ }
    throw err;
  }
  return { bytes };
}

// Reads the state file: a regular file (no link, no folder), at most STATE_MAX_BYTES, then the
// strict schema. Throws StateError (refused) or an fs error with its code (ENOENT: never saved).
export function readState(runDir, fsImpl = fs) {
  const file = path.join(runDir, STATE_FILE);
  const st = fsImpl.lstatSync(file);
  if (!st.isFile()) refuse('it is not a plain file');
  if (st.size > STATE_MAX_BYTES) refuse(`larger than ${STATE_MAX_BYTES / 1024} KB`);
  return parseState(fsImpl.readFileSync(file, 'utf8'));
}
