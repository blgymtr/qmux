// qmux command engine (stage 10): one parser and one executor for Ctrl+B :, the qmux CLI and
// qmux.conf. Commands are qmux's own tmux-style commands only. Nothing here runs an OS program:
// there is no run-shell, and new panes start only config.json profiles, picked by name.
//
// The hub hands execute() a context object (see makeContext in server.js; the tests use a fake):
//   layout() / setLayout(next)        the shared window layout
//   panes() / pane(id)                pane infos
//   spawn({ profile, workspace, cols, rows }) -> info
//   closePane(id), input(id, bytes) -> bool
//   capture(id, lines) -> Promise<text>, saveCapture(id) -> Promise<{ ok, file, error }>
//   screenText(id) -> Promise<masked screen text>   (find-window; optional, capture is masked here otherwise)
//   options, setOption(name, value), bindings, setBinding(key, line | null)
//   profiles (ids), workspaces ([{ id, type }]), defaults { profile, workspace }
//   readConf(arg) -> { label, text }  (throws when the path is not an allowed qmux.conf)
//   buffers (a BufferRing, memory only), bracketedPaste(id) -> bool
//   clients() -> attached pages, popup() -> { pane, w, h, closeOnExit } | null,
//   openPopup({ profile, workspace, cols, rows, w, h, closeOnExit }) -> info   (display-popup)
//   pipes (a PipeManager: get / start / stop, pipe-pane), alerts() -> [{ window, activity, silence }]
//   sessionFile { write(state) -> { bytes }, read() -> state }   (save-layout / restore-layout, stage 13)
//   profileHost(name) -> host id of a config.json profile
//   setPaneTitle(id, title) -> info | null   (select-pane -T, stage 14)
//   clearHistory(id) -> bool   (clear-history: the hub drops the scrollback and tells every page)
//   log(line)
// Every reply is passed through redact.js (and the private-key mask) before it leaves.
import * as L from '../public/layout.js';
import { KEY_HELP, DEFAULT_LINES, parsePrefix, DISPLAY_PANES_MS, DISPLAY_PANES_MIN, DISPLAY_PANES_MAX } from '../public/keys.js';
import { splitSize, popupPercent, popupCells, POPUP_DEFAULT, alertMarks, THEME_NAMES, DEFAULT_THEME, FONT_SIZE_MIN, FONT_SIZE_MAX, FONT_SIZE_DEFAULT } from '../public/ui.js';
import { buildTree, treeText } from '../public/tree.js';
import { redactText } from './redact.js';
import { unmasked } from './interlock.js';
import { maskKeyBlocks } from './gitdiff.js';
import { cleanText, maskForRemote, sendTargets, secretRemotePanes, remotePanesText } from './sendpane.js';
import { hostLabel } from './hosts.js';
import { CAPTURE_LINES, previewText } from './capture.js';
import { BufferError, pastePlan } from './buffers.js';
import { PipeError, pipeName, defaultPipeName, capText } from './pipes.js';
import { StateError, STATE_REL, STATE_MAX_WINDOWS, buildState, planRestore, plannedLeaves, paneTree } from './session.js';

export const LINE_MAX = 4096;
export const CONF_MAX_LINES = 1000;
export const SOURCE_DEPTH = 4;
const OUTPUT_MAX = 512 * 1024;

export class CommandError extends Error {}
const fail = (msg) => { throw new CommandError(msg); };

// ---------------------------------------------------------------- parser

// Splits one command line into words. 'single quotes' are literal, "double quotes" take \" and \\,
// a backslash outside quotes escapes the next character, and # starts a comment (outside quotes,
// at the start of a word). Returns [] for a blank or comment-only line.
export function tokenize(line) {
  const s = String(line);
  if (s.length > LINE_MAX) fail(`line too long (at most ${LINE_MAX} characters)`);
  const words = [];
  let cur = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "'") {
      const end = s.indexOf("'", i + 1);
      if (end < 0) fail('missing closing quote (\')');
      cur = (cur ?? '') + s.slice(i + 1, end);
      i = end;
    } else if (c === '"') {
      let j = i + 1;
      let out = '';
      for (; j < s.length && s[j] !== '"'; j++) {
        if (s[j] === '\\' && (s[j + 1] === '"' || s[j + 1] === '\\')) out += s[++j];
        else out += s[j];
      }
      if (j >= s.length) fail('missing closing quote (")');
      cur = (cur ?? '') + out;
      i = j;
    } else if (c === '\\' && i + 1 < s.length) {
      cur = (cur ?? '') + s[++i];
    } else if (c === '#' && cur === null) {
      break;
    } else if (/\s/.test(c)) {
      if (cur !== null) { words.push(cur); cur = null; }
    } else {
      cur = (cur ?? '') + c;
    }
  }
  if (cur !== null) words.push(cur);
  return words;
}

// Quotes a word so tokenize() gives it back unchanged (for list-keys and messages).
export function quoteWord(w) {
  return /^[A-Za-z0-9_.,:%@+=\/-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`;
}

// tmux-style getopt for one command: flags before the first plain word, clustered boolean flags
// (-hd), value flags (-t 1 or -t1), -- ends the flags. long: qmux's own --words.
export function parseArgs(spec, argv) {
  const flags = {};
  const args = [];
  let i = 0;
  for (; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { i++; break; }
    if (a.startsWith('--') && a.length > 2) {
      const name = a.slice(2);
      if (!(spec.long || []).includes(name)) fail(`${spec.name}: unknown option ${a.slice(0, 40)}`);
      flags[name] = true;
      continue;
    }
    if (!a.startsWith('-') || a.length < 2 || /^-\d/.test(a) && !(spec.bool || '').includes(a[1])) break;
    for (let k = 1; k < a.length; k++) {
      const f = a[k];
      if ((spec.value || '').includes(f)) {
        const v = k + 1 < a.length ? a.slice(k + 1) : argv[++i];
        if (v === undefined) fail(`${spec.name}: -${f} needs a value`);
        flags[f] = v;
        break;
      }
      if (!(spec.bool || '').includes(f)) fail(`${spec.name}: unknown flag -${f}`);
      flags[f] = true;
    }
  }
  args.push(...argv.slice(i));
  const [min, max] = spec.args || [0, 0];
  if (args.length < min) fail(`usage: ${spec.name} ${spec.usage}`);
  if (max !== Infinity && args.length > max) fail(`${spec.name}: too many arguments (usage: ${spec.name} ${spec.usage})`);
  return { flags, args };
}

// ---------------------------------------------------------------- targets and helpers

const int = (v, what, lo, hi) => {
  const n = Number(v);
  if (!/^-?\d+$/.test(String(v)) || n < lo || n > hi) fail(`${what} must be a whole number from ${lo} to ${hi}`);
  return n;
};

const baseIndex = (ctx) => Number(ctx.options['base-index']) || 0;

function currentPaneId(ctx) {
  const w = L.currentWindow(ctx.layout());
  if (!w) fail('no current pane (no window open); use -t <pane>');
  return w.active;
}

// Pane targets are qmux pane ids, as the UI shows them: 3 or %3. Default: the current pane.
function paneTarget(ctx, spec) {
  if (spec === undefined) return currentPaneId(ctx);
  const m = /^%?(\d{1,9})$/.exec(String(spec));
  if (!m) fail(`bad pane target: ${String(spec).slice(0, 40)} (use a pane id, like 3 or %3)`);
  const id = Number(m[1]);
  if (!ctx.pane(id)) fail(`no pane ${id}`);
  return id;
}

// A pane target for a command that moves panes around windows. A popup pane (stage 11) is refused:
// it floats over the page and is never placed in a window.
function windowPane(ctx, spec) {
  const id = paneTarget(ctx, spec);
  if (ctx.pane(id).popup === true) fail(`pane %${id} is a popup; it is never placed in a window (prefix Esc closes it)`);
  return id;
}

// Window targets: index as listed (base-index applies), :index or @id. Default: the current window.
// Stage 14 (tmux's tokens): ! is the last window; + / - (or +n / -n) count from the current window,
// wrapping around the list.
function windowTarget(ctx, spec) {
  const lay = ctx.layout();
  if (spec === undefined) {
    const w = L.currentWindow(lay);
    if (!w) fail('no window open');
    return w;
  }
  const s = String(spec);
  if (s === '!') return (lay.lastWindow !== lay.current && L.findWindow(lay, lay.lastWindow)) || fail(L.NO_LAST_WINDOW);
  let m = /^:?([+-])(\d{1,3})?$/.exec(s);
  if (m) {
    const i = lay.windows.findIndex((w) => w.id === lay.current);
    if (i < 0) fail('no window open');
    const n = lay.windows.length;
    const d = (m[2] === undefined ? 1 : Number(m[2])) * (m[1] === '-' ? -1 : 1);
    return lay.windows[(((i + d) % n) + n) % n];
  }
  m = /^@(\d{1,9})$/.exec(s);
  if (m) return L.findWindow(lay, Number(m[1])) || fail(`no window @${m[1]}`);
  m = /^:?(\d{1,4})$/.exec(s);
  if (!m) fail(`bad window target: ${s.slice(0, 40)} (use an index like 1, :1 or @id)`);
  const w = lay.windows[Number(m[1]) - baseIndex(ctx)];
  return w || fail(`no window ${m[1]}`);
}

function profileArg(ctx, name, fallback) {
  if (name === undefined) return fallback;
  if (!ctx.profiles.includes(name)) {
    fail(`not a profile: ${String(name).slice(0, 40)} (qmux starts only config.json profiles: ${profileList(ctx, ', ')})`);
  }
  return name;
}

// A host's label ([PC], [MAC], [VPS], ...): the hub's host list (ctx.hostLabel) or, in a bare
// context, the host id in upper case.
const labelOf = (ctx) => (h) => (typeof ctx.hostLabel === 'function' ? ctx.hostLabel(h) : hostLabel(null, h));
const hostTag = (ctx, h) => `[${labelOf(ctx)(h)}]`;

// The profile names for a message, each with its host label when the hub knows it (stage 12):
// "pwsh [PC], vps-tmux [VPS]". ctx.profileHost(name) -> host id.
function profileList(ctx, sep) {
  const tag = typeof ctx.profileHost === 'function' ? (p) => ` ${hostTag(ctx, ctx.profileHost(p))}` : () => '';
  return ctx.profiles.map((p) => `${p}${tag(p)}`).join(sep);
}
const piped = (ctx, id) => (ctx.pipes && ctx.pipes.get(id) ? ' (piped)' : '');

function windowCells(ctx, win) {
  for (const r of L.computeRects(win.root).panes) {
    const p = ctx.pane(r.pane);
    if (p && r.w > 0 && r.h > 0) return { cols: Math.round(p.cols / r.w), rows: Math.round(p.rows / r.h) };
  }
  return { cols: 120, rows: 32 };
}

function liveInput(ctx, id) {
  const p = ctx.pane(id);
  if (p.state === 'exited' || p.state === 'reconnecting') fail(`pane ${id} is ${p.state}`);
  return p;
}

// ---------------------------------------------------------------- send-keys

const KEYS = {
  Enter: '\r', 'C-m': '\r', Escape: '\x1b', Tab: '\t', BTab: '\x1b[Z', Space: ' ', BSpace: '\x7f',
  Up: '\x1b[A', Down: '\x1b[B', Right: '\x1b[C', Left: '\x1b[D', Home: '\x1b[H', End: '\x1b[F',
  PageUp: '\x1b[5~', PPage: '\x1b[5~', PageDown: '\x1b[6~', NPage: '\x1b[6~', DC: '\x1b[3~', Delete: '\x1b[3~', IC: '\x1b[2~',
};

// A key name -> its bytes, or null when the word is plain text.
export function keyBytes(word) {
  if (Object.hasOwn(KEYS, word)) return KEYS[word];
  let m = /^C-([a-zA-Z])$/.exec(word);
  if (m) return String.fromCharCode(m[1].toLowerCase().charCodeAt(0) & 0x1f);
  m = /^M-([\x21-\x7e])$/.exec(word);
  if (m) return `\x1b${m[1]}`;
  return null;
}

// Literal text: control characters dropped (keys go by name), line breaks typed as Enter.
const literal = (text) => cleanText(text).replace(/\n/g, '\r');

// ---------------------------------------------------------------- options and keys

export const OPTIONS = {
  prefix: { def: 'C-b', check: (v) => { parsePrefix(v); return String(v).toLowerCase().replace(/^c-/, 'C-'); } },
  'history-limit': { def: 5000, check: (v) => int(v, 'history-limit', 100, 50000) },
  mouse: { def: 'on', check: (v) => (v === 'on' || v === 'off' ? v : fail('mouse must be on or off')) },
  'base-index': { def: 0, check: (v) => int(v, 'base-index', 0, 9) },
  'escape-time': { def: 500, check: (v) => int(v, 'escape-time', 0, 5000) },
  // Stage 13: how long Ctrl+B q (display-panes) shows the pane numbers, in milliseconds.
  'display-panes-time': { def: DISPLAY_PANES_MS, check: (v) => int(v, 'display-panes-time', DISPLAY_PANES_MIN, DISPLAY_PANES_MAX) },
  // Stage 14.3: the pages' default terminal font size (a browser may keep its own, Ctrl+= / - / 0)
  // and the colour preset: one of four names, never free CSS.
  'font-size': { def: FONT_SIZE_DEFAULT, check: (v) => int(v, 'font-size', FONT_SIZE_MIN, FONT_SIZE_MAX) },
  theme: { def: DEFAULT_THEME, check: (v) => (THEME_NAMES.includes(v) ? v : fail(`theme must be one of: ${THEME_NAMES.join(', ')}`)) },
};

export function defaultOptions(config = {}) {
  const o = Object.fromEntries(Object.entries(OPTIONS).map(([k, v]) => [k, v.def]));
  try { o.prefix = OPTIONS.prefix.check(config.prefix || 'C-b'); } catch { /* keep C-b */ }
  return o;
}

// The key a binding is stored under: what the browser's KeyboardEvent.key gives.
export function bindKey(name) {
  const s = String(name);
  if (s === 'Space') return ' ';
  if (/^[\x21-\x7e]$/.test(s)) return s;
  return fail(`bad key: ${s.slice(0, 20)} (one printable character, or Space)`);
}
const keyName = (k) => (k === ' ' ? 'Space' : k);

// ---------------------------------------------------------------- commands

const REFUSED = ['run-shell', 'run', 'if-shell', 'if', 'respawn-pane', 'respawnp', 'respawn-window', 'respawnw',
  'new-session', 'new', 'kill-server', 'command-prompt', 'confirm-before', 'confirm'];
// tmux's buffer <-> file commands: qmux paste buffers live in the hub's memory only.
const REFUSED_DISK = ['save-buffer', 'saveb', 'load-buffer', 'loadb'];
const refusedWhy = (name) => (REFUSED_DISK.includes(name)
  ? `${name.slice(0, 40)} is not available in qmux: paste buffers never touch the disk`
  : REFUSED.includes(name) ? `${name.slice(0, 40)} is not available in qmux: commands never run OS programs` : null);

const COMMANDS = [];
const BY_NAME = new Map();
function def(name, alias, usage, spec, run) {
  const c = { name, alias, usage, ...spec, run };
  COMMANDS.push(c);
  BY_NAME.set(name, c);
  if (alias) BY_NAME.set(alias, c);
}

def('list-sessions', 'ls', '', {}, (ctx) => {
  const lay = ctx.layout();
  const cur = L.currentWindow(lay);
  return ctx.workspaces.map((w) => {
    const n = lay.windows.filter((x) => x.workspace === w.id).length;
    return `${w.id}: ${n} window${n === 1 ? '' : 's'} (${w.type})${cur && cur.workspace === w.id ? ' (current)' : ''}`;
  }).join('\n');
});

def('list-windows', 'lsw', '[-t workspace]', { value: 't' }, (ctx, { flags }) => {
  const lay = ctx.layout();
  const b = baseIndex(ctx);
  const lines = [];
  const alerts = new Map((ctx.alerts?.() || []).map((a) => [a.window, a]));
  lay.windows.forEach((w, i) => {
    if (flags.t !== undefined && w.workspace !== flags.t) return;
    const n = L.leaves(w.root).length;
    const title = w.name || (ctx.pane(w.active) || {}).title || '';
    const cur = w.id === lay.current;
    lines.push(`${i + b}: ${title}${cur ? '*' : ''}${w.zoom ? 'Z' : ''}${cur ? '' : alertMarks(alerts.get(w.id))} (${n} pane${n === 1 ? '' : 's'}) [${w.workspace}] @${w.id}${w.layout ? ` ${w.layout}` : ''}${w.sync ? ' (synchronized)' : ''}`);
  });
  return lines.join('\n');
});

def('list-panes', 'lsp', '[-a] [-t window]', { bool: 'a', value: 't' }, (ctx, { flags }) => {
  const lay = ctx.layout();
  const wins = flags.a ? lay.windows : [windowTarget(ctx, flags.t)];
  const lines = [];
  for (const w of wins) {
    L.leaves(w.root).forEach((id, i) => {
      const p = ctx.pane(id);
      if (!p) return;
      const where = flags.a ? `${lay.windows.indexOf(w) + baseIndex(ctx)}.${i}` : `${i}`;
      lines.push(`${where}: %${id} ${hostTag(ctx, p.host)} ${p.title} ${p.cols}x${p.rows} ${p.state} [${p.workspace}]${id === w.active ? ' (active)' : ''}${piped(ctx, id)}`);
    });
  }
  // A popup pane (stage 11) is in no window: only -a shows it, marked (popup).
  if (flags.a) {
    for (const p of ctx.panes()) {
      if (p.popup === true) lines.push(`popup: %${p.id} ${hostTag(ctx, p.host)} ${p.title} ${p.cols}x${p.rows} ${p.state} [${p.workspace}] (popup)${piped(ctx, p.id)}`);
    }
  }
  return lines.join('\n');
});

// choose-tree (stage 11): in the browser (Ctrl+B :, a bound key) the reply's action opens the tree
// overlay; the CLI prints the whole tree as text. -s starts with the current workspace open,
// -w with the current window open. -Z is accepted (tmux's zoom) and changes nothing.
def('choose-tree', null, '[-s|-w]', { bool: 'swZ' }, (ctx, { flags }) => {
  const rows = buildTree({ layout: ctx.layout(), workspaces: ctx.workspaces, pane: ctx.pane, base: baseIndex(ctx), all: true });
  return { output: treeText(rows, labelOf(ctx)), action: 'choose-tree', mode: flags.w && !flags.s ? 'w' : 's' };
});

// display-panes (stage 13, Ctrl+B q): in the browser the reply's action shows a large number on
// every pane of the current window (its index, from 0) for display-panes-time milliseconds (-d
// overrides it); a digit jumps to that pane. The CLI prints the same list as text.
def('display-panes', 'displayp', '[-d duration]', { bool: 'bN', value: 'd', args: [0, 0] }, (ctx, { flags }) => {
  const w = windowTarget(ctx, undefined);
  const duration = flags.d === undefined
    ? Number(ctx.options['display-panes-time']) || DISPLAY_PANES_MS
    : int(flags.d, 'display-panes -d', DISPLAY_PANES_MIN, DISPLAY_PANES_MAX);
  const lines = L.leaves(w.root).map((id, i) => {
    const p = ctx.pane(id) || {};
    return `${i}: %${id} ${hostTag(ctx, p.host)} ${p.title ?? ''}${id === w.active ? ' (active)' : ''}`;
  });
  return { output: lines.join('\n'), action: 'display-panes', duration };
});

// find-window (stage 13, Ctrl+B f): searches window names (-N), pane titles (-T) and the panes'
// screen text (-C); none of them means all three. Only panes in windows (a popup is never in one).
// The screen text is the hub's masked copy (redact.js plus private keys, as the choose-tree
// preview), so a search can never find, show or probe an unmasked secret. Matching: a plain
// substring, or a glob with * and ? (tmux's *match*), case-insensitive unless the pattern has a
// capital letter (-i: always). The browser opens a sheet of the matches (`matches`), the CLI
// prints them. Each match: { window, index, pane, kind: name | title | content, text }.
export const FIND_MAX = 200;
const FIND_PER_PANE = 5;
const FIND_SNIPPET = 160;

export function findMatcher(pattern, { ignoreCase = false } = {}) {
  const p = String(pattern);
  if (!p) fail('find-window: give something to find');
  if (p.length > 200) fail('find-window: the pattern is too long (at most 200 characters)');
  const fold = ignoreCase || p === p.toLowerCase();
  const norm = (s) => (fold ? String(s).toLowerCase() : String(s));
  // No regular expression: the pieces between the *s are found left to right (each the earliest
  // place after the one before), which is exact for an unanchored glob and linear in the pieces, so
  // no pattern can make a search slow.
  const parts = norm(p).split('*').filter(Boolean);
  if (!parts.length) return (text) => (String(text).trim() ? 0 : -1); // only *s: any non-blank text
  const find = (t, seg, from) => {
    next: for (let i = from; i + seg.length <= t.length; i++) {
      for (let j = 0; j < seg.length; j++) if (seg[j] !== '?' && seg[j] !== t[i + j]) continue next;
      return i;
    }
    return -1;
  };
  return (text) => {
    const t = norm(text);
    let pos = 0;
    let first = -1;
    for (const seg of parts) {
      const i = find(t, seg, pos);
      if (i < 0) return -1;
      if (first < 0) first = i;
      pos = i + seg.length;
    }
    return first;
  };
}

// The text around the match, on one line, at most FIND_SNIPPET characters.
function snippet(line, at) {
  const s = String(line).replace(/\s+/g, ' ').trim();
  if (s.length <= FIND_SNIPPET) return s;
  const start = Math.max(0, Math.min(at - 40, s.length - FIND_SNIPPET));
  return `${start > 0 ? '...' : ''}${s.slice(start, start + FIND_SNIPPET - 6)}${start + FIND_SNIPPET - 6 < s.length ? '...' : ''}`;
}

// A pane's screen as masked text: the hub's ctx.screenText, or (a bare context) its capture masked here.
async function maskedScreen(ctx, id) {
  if (typeof ctx.screenText === 'function') return String(await ctx.screenText(id));
  const p = ctx.pane(id);
  return previewText(await ctx.capture(id, p ? p.rows : 50));
}

def('find-window', 'findw', '[-C] [-N] [-T] [-i] [-Z] match', { bool: 'CNTiZr', args: [1, 1] }, async (ctx, { flags, args }) => {
  if (flags.r) fail('find-window: -r (regular expressions) is not available in qmux; use * and ? for a glob');
  const all = !flags.C && !flags.N && !flags.T;
  const has = findMatcher(args[0], { ignoreCase: Boolean(flags.i) });
  const lay = ctx.layout();
  const b = baseIndex(ctx);
  const matches = [];
  const add = (w, pane, kind, text, at) => { if (matches.length < FIND_MAX) matches.push({ window: w.id, index: lay.windows.indexOf(w) + b, pane, kind, text: snippet(text, at) }); };
  for (const w of lay.windows) {
    const name = clean(w.name || ''); // names and titles are matched masked too
    if ((all || flags.N) && name) { const at = has(name); if (at >= 0) add(w, w.active, 'name', name, at); }
    for (const id of L.leaves(w.root)) {
      const p = ctx.pane(id);
      if (!p || p.popup === true) continue;
      const title = clean(p.title || '');
      if ((all || flags.T) && title) { const at = has(title); if (at >= 0) add(w, id, 'title', title, at); }
      if (all || flags.C) {
        let n = 0;
        for (const line of (await maskedScreen(ctx, id)).split('\n')) {
          const at = has(line);
          if (at < 0) continue;
          add(w, id, 'content', line, at);
          if (++n >= FIND_PER_PANE) break;
        }
      }
    }
  }
  const what = [all || flags.N ? 'window names' : '', all || flags.T ? 'pane titles' : '', all || flags.C ? 'screen text' : ''].filter(Boolean).join(', ');
  if (!matches.length) fail(`find-window: nothing matches "${args[0].slice(0, 60)}" in ${what}`);
  const label = labelOf(ctx);
  const output = matches.map((m) => {
    const p = ctx.pane(m.pane) || {};
    return `${m.index}: %${m.pane} [${label(p.host)}] ${m.kind}: ${m.text}`;
  }).join('\n');
  return { output, action: 'find-window', matches };
});

def('list-commands', 'lscm', '', {}, () => COMMANDS.map((c) => `${c.name}${c.alias ? ` (${c.alias})` : ''} ${c.usage}`.trimEnd()).join('\n'));

def('list-keys', 'lsk', '', {}, (ctx) => {
  const lines = KEY_HELP.map(([k, what]) => {
    const key = k === 'Space' ? ' ' : k.length === 1 ? k : null;
    if (key && Object.hasOwn(ctx.bindings, key)) return null; // overridden below
    return `prefix ${k.padEnd(12)} ${what}`;
  }).filter(Boolean);
  for (const [k, line] of Object.entries(ctx.bindings)) {
    lines.push(`prefix ${keyName(k).padEnd(12)} ${line === null ? '(unbound)' : line}`);
  }
  return lines.join('\n');
});

def('new-window', 'neww', '[-d] [-n name] [-t workspace] [profile]', { bool: 'd', value: 'nt', args: [0, 1] }, (ctx, { flags, args }) => {
  const cur = L.currentWindow(ctx.layout());
  const workspace = flags.t ?? (cur ? cur.workspace : ctx.defaults.workspace);
  if (!ctx.workspaces.some((w) => w.id === workspace)) fail(`unknown workspace: ${String(workspace).slice(0, 40)}`);
  const profile = profileArg(ctx, args[0], ctx.defaults.profile);
  const size = cur ? windowCells(ctx, cur) : { cols: 120, rows: 32 };
  const before = ctx.layout();
  const info = ctx.spawn({ profile, workspace, ...size });
  let next = L.addWindow(ctx.layout(), { pane: info.id, workspace, name: flags.n ? String(flags.n).slice(0, 60) : '' });
  if (flags.d) next = L.keepFocus(before, next); // -d: the current window stays current
  ctx.setLayout(next);
  return `new window with pane %${info.id} (${profile}) in ${workspace}`;
});

// -d (stage 13, like tmux): the new pane does not become active and the current window does not
// change, even when -t names a pane in another window. Without -d the new pane becomes active and
// its window the current one.
def('split-window', 'splitw', '[-h|-v] [-d] [-p percent] [-t pane] [profile]', { bool: 'hvd', value: 'pt', args: [0, 1] }, (ctx, { flags, args }) => {
  const target = windowPane(ctx, flags.t);
  const t = ctx.pane(target);
  const dir = flags.h ? 'row' : 'col';
  const pct = flags.p === undefined ? 50 : int(flags.p, 'percent', 10, 90);
  const profile = profileArg(ctx, args[0], t.profile);
  const before = ctx.layout();
  const win = L.windowOfPane(before, target) || fail(`pane ${target} is not in any window`);
  const info = ctx.spawn({ profile, workspace: t.workspace, ...splitSize(t.cols, t.rows, dir) });
  let next = L.splitPane(ctx.layout(), target, info.id, dir, pct / 100);
  if (flags.d) next = L.keepFocus(before, next, [win.id]);
  ctx.setLayout(next);
  return `split pane %${target}: new pane %${info.id} (${profile})`;
});

def('rename-window', 'renamew', '[-t window] name', { value: 't', args: [1, 1] }, (ctx, { flags, args }) => {
  const w = windowTarget(ctx, flags.t);
  ctx.setLayout(L.renameWindow(ctx.layout(), w.id, args[0]));
  return '';
});

def('kill-pane', 'killp', '[-t pane]', { value: 't' }, (ctx, { flags }) => {
  const id = paneTarget(ctx, flags.t);
  ctx.closePane(id);
  return `closed pane %${id}`;
});

// display-popup (stage 11): a floating temporary terminal centred on every connected page. It starts
// a NEW pane from a config.json profile only (-p; default: the current pane's profile, else the
// default profile); tmux's shell-command argument does not exist here. -w / -h: percent of the page,
// clamped to 20-95 (default 80 x 60). -E: close the popup when its program exits; without -E it
// stays open showing the exit until prefix Esc (or the close button) closes it. One popup at a time.
def('display-popup', 'popup', '[-E] [-w percent] [-h percent] [-p profile]', { bool: 'E', value: 'whp', args: [0, Infinity] }, (ctx, { flags, args }) => {
  if (args.length) {
    fail(`display-popup: no shell command: qmux never runs OS programs; a popup starts a config.json profile (-p ${profileList(ctx, ' | ')})`);
  }
  const w = popupPercent(flags.w, POPUP_DEFAULT.w);
  const h = popupPercent(flags.h, POPUP_DEFAULT.h);
  if (w === null) fail('display-popup: -w must be a percentage of the page, like 80 or 80%');
  if (h === null) fail('display-popup: -h must be a percentage of the page, like 60 or 60%');
  const cur = L.currentWindow(ctx.layout());
  const here = cur ? ctx.pane(cur.active) : null;
  const fallback = here && ctx.profiles.includes(here.profile) ? here.profile : ctx.defaults.profile;
  const profile = profileArg(ctx, flags.p, fallback);
  const open = ctx.popup();
  if (open) fail(`a popup is already open (pane %${open.pane}); close it first (prefix Esc)`);
  const pages = ctx.clients();
  if (pages < 1) fail('display-popup: no browser page is connected; a popup shows in the page (open qmux in the browser first)');
  const workspace = here ? here.workspace : cur ? cur.workspace : ctx.defaults.workspace;
  const size = popupCells(cur ? windowCells(ctx, cur) : null, w, h);
  const info = ctx.openPopup({ profile, workspace, ...size, w, h, closeOnExit: Boolean(flags.E) });
  return `popup: pane %${info.id} (${profile}) ${w}% x ${h}% on ${pages} page${pages === 1 ? '' : 's'}; prefix Esc closes it${flags.E ? ', and so does its exit' : ''}`;
});

def('kill-window', 'killw', '[-t window]', { value: 't' }, (ctx, { flags }) => {
  const w = windowTarget(ctx, flags.t);
  const ids = L.leaves(w.root);
  for (const id of ids) ctx.closePane(id);
  return `closed ${ids.length} pane${ids.length === 1 ? '' : 's'}`;
});

def('select-window', 'selectw', '-t window', { value: 't' }, (ctx, { flags }) => {
  ctx.setLayout(L.selectWindow(ctx.layout(), windowTarget(ctx, flags.t).id));
  return '';
});

// -T title (stage 14, like tmux): pins the pane's title (at most 120 characters, control characters
// removed, masked by redact.js); the shell's OSC titles no longer replace it. -T '' unpins: the
// shell's last title (or the profile's label) comes back. With -T the active pane never changes;
// with a direction flag too, the title goes to that neighbour (tmux does the same).
def('select-pane', 'selectp', '[-L|-R|-U|-D] [-T title] [-t pane]', { bool: 'LRUD', value: 'tT' }, (ctx, { flags }) => {
  const titled = flags.T !== undefined;
  let id = titled && !(flags.L || flags.R || flags.U || flags.D) ? paneTarget(ctx, flags.t) : windowPane(ctx, flags.t);
  const dir = flags.L ? 'left' : flags.R ? 'right' : flags.U ? 'up' : flags.D ? 'down' : null;
  if (dir) {
    const w = L.windowOfPane(ctx.layout(), id);
    const n = w ? L.neighbor(ctx.layout(), w.id, id, dir) : null;
    if (n === null) return titled ? `select-pane -T: pane %${id} has no neighbour ${dir === 'up' || dir === 'down' ? dir : `to the ${dir}`}` : '';
    id = n;
  }
  if (titled) {
    if (typeof ctx.setPaneTitle !== 'function') fail('select-pane -T is not available here');
    const info = ctx.setPaneTitle(id, flags.T) || fail(`no pane ${id}`);
    return info.customTitle
      ? `pane %${id}: title pinned (select-pane -T '' -t ${id} gives it back to the shell)`
      : `pane %${id}: title follows the shell again`;
  }
  ctx.setLayout(L.selectPane(ctx.layout(), id));
  return '';
});

// clear-history (stage 14, like tmux): drops the pane's scrollback on the hub, so a later reconnect,
// capture-pane and find-window no longer see the old lines, and every page drops its copy (the
// 'clear-history' message). The visible screen stays, as in tmux.
def('clear-history', 'clearhist', '[-t pane]', { bool: 'H', value: 't' }, (ctx, { flags }) => {
  const id = paneTarget(ctx, flags.t);
  if (typeof ctx.clearHistory !== 'function') fail('clear-history is not available here');
  if (!ctx.clearHistory(id)) fail(`no pane ${id}`);
  return `pane %${id}: history cleared`;
});

def('select-layout', 'selectl', '[-n|-p] [-t window] [layout]', { bool: 'np', value: 't', args: [0, 1] }, (ctx, { flags, args }) => {
  const w = windowTarget(ctx, flags.t);
  if (flags.n || flags.p) ctx.setLayout(L.nextLayout(ctx.layout(), w.id, flags.p ? -1 : 1));
  else if (args[0] === undefined) fail(`select-layout: name a layout (${L.LAYOUTS.join(', ')})`);
  else if (!L.LAYOUTS.includes(args[0])) fail(`unknown layout: ${args[0].slice(0, 40)} (${L.LAYOUTS.join(', ')})`);
  else ctx.setLayout(L.selectLayout(ctx.layout(), w.id, args[0]));
  return L.findWindow(ctx.layout(), w.id).layout;
});

def('next-layout', 'nextl', '[-t window]', { value: 't' }, (ctx, { flags }) => {
  const w = windowTarget(ctx, flags.t);
  ctx.setLayout(L.nextLayout(ctx.layout(), w.id, 1));
  return L.findWindow(ctx.layout(), w.id).layout;
});

def('previous-layout', 'prevl', '[-t window]', { value: 't' }, (ctx, { flags }) => {
  const w = windowTarget(ctx, flags.t);
  ctx.setLayout(L.nextLayout(ctx.layout(), w.id, -1));
  return L.findWindow(ctx.layout(), w.id).layout;
});

def('swap-pane', 'swapp', '[-U|-D] [-s pane] [-t pane]', { bool: 'UD', value: 'st' }, (ctx, { flags }) => {
  let a;
  let b;
  if (flags.t !== undefined && !flags.U && !flags.D) {
    a = windowPane(ctx, flags.s);
    b = windowPane(ctx, flags.t);
  } else {
    a = windowPane(ctx, flags.s ?? flags.t);
    if (!L.windowOfPane(ctx.layout(), a)) fail(`pane ${a} is not in any window`);
    b = L.siblingPane(ctx.layout(), a, flags.U ? -1 : 1);
  }
  if (a === b) return '';
  ctx.setLayout(L.swapPanes(ctx.layout(), a, b));
  return `swapped %${a} and %${b}`;
});

def('rotate-window', 'rotatew', '[-D|-U] [-t window]', { bool: 'DU', value: 't' }, (ctx, { flags }) => {
  const w = windowTarget(ctx, flags.t);
  ctx.setLayout(L.rotateWindow(ctx.layout(), w.id, flags.D ? 1 : -1));
  return '';
});

def('resize-pane', 'resizep', '[-L|-R|-U|-D] [-Z] [-t pane] [cells]', { bool: 'LRUDZ', value: 't', args: [0, 1] }, (ctx, { flags, args }) => {
  const id = windowPane(ctx, flags.t);
  const w = L.windowOfPane(ctx.layout(), id) || fail(`pane ${id} is not in any window`);
  // -Z: the same toggle as Ctrl+B z (layout.js zoomPane): zooming in zooms the target pane (it
  // becomes the window's active pane); the current window does not change.
  if (flags.Z) {
    if (L.leaves(w.root).length < 2) return L.ZOOM_ONE; // the page flashes the same text
    ctx.setLayout(L.zoomPane(ctx.layout(), id));
    return '';
  }
  const d = ['L', 'R', 'U', 'D'].find((k) => flags[k]) || fail('resize-pane: give a direction (-L, -R, -U or -D) or -Z');
  const n = args[0] === undefined ? 1 : int(args[0], 'cells', 1, 1000);
  const cells = windowCells(ctx, w);
  const frac = n / (d === 'L' || d === 'R' ? cells.cols : cells.rows);
  ctx.setLayout(L.resizePane(ctx.layout(), id, d, frac));
  return '';
});

def('break-pane', 'breakp', '[-d] [-n name] [-s pane]', { bool: 'd', value: 'nst' }, (ctx, { flags }) => {
  const id = windowPane(ctx, flags.s ?? flags.t);
  const before = ctx.layout();
  let next = L.breakPane(before, id, { name: flags.n ? String(flags.n).slice(0, 60) : '' });
  if (flags.d) next = L.keepFocus(before, next); // the current window stays, if it still exists
  ctx.setLayout(next);
  return `pane %${id} is now in a window of its own`;
});

// -d (stage 13): the current window and the destination window's active pane stay as they were.
def('join-pane', 'joinp', '[-h|-v] [-d] [-p percent] -s pane -t pane', { bool: 'hvd', value: 'stp' }, (ctx, { flags }) => {
  if (flags.s === undefined && flags.t === undefined) fail('usage: join-pane [-h|-v] [-p percent] -s pane -t pane');
  const src = windowPane(ctx, flags.s);
  const dst = windowPane(ctx, flags.t);
  const pct = flags.p === undefined ? 50 : int(flags.p, 'percent', 10, 90);
  const before = ctx.layout();
  const dwin = L.windowOfPane(before, dst);
  let next = L.joinPane(before, src, dst, flags.h ? 'row' : 'col', pct / 100);
  if (flags.d) next = L.keepFocus(before, next, dwin ? [dwin.id] : []);
  ctx.setLayout(next);
  return `pane %${src} joined %${dst}`;
});

// ---------------------------------------------------------------- stage 14: tmux navigation
// The layout remembers the last window (lastWindow), the last pane of each window (lastActive) and
// the last workspace (lastWorkspace); layout.js keeps them in step with every change of focus.

// last-window (Ctrl+B l): back to the window that was current before this one.
def('last-window', 'last', '', {}, (ctx) => {
  const lay = ctx.layout();
  const next = L.lastWindow(lay);
  if (next === lay) fail(L.NO_LAST_WINDOW);
  ctx.setLayout(next);
  return '';
});

// last-pane (Ctrl+B ;): back to the pane that was active before in the window (default: the
// current window). The current window does not change.
def('last-pane', 'lastp', '[-t window]', { value: 't' }, (ctx, { flags }) => {
  const w = windowTarget(ctx, flags.t);
  const lay = ctx.layout();
  const next = L.lastPane(lay, w.id);
  if (next === lay) fail(`${L.NO_LAST_PANE} in window ${windowIndex(ctx, w)}`);
  ctx.setLayout(next);
  return '';
});

// swap-window: the two windows trade indexes (-s and -t default to the current window). Like tmux,
// the current index stays current, so without -d the window that moved in is shown; -d keeps the
// -s window current at its new index (with the default -s: the current window stays current).
def('swap-window', 'swapw', '[-d] [-s window] [-t window]', { bool: 'd', value: 'st' }, (ctx, { flags }) => {
  const src = windowTarget(ctx, flags.s);
  const dst = windowTarget(ctx, flags.t);
  if (src.id === dst.id) fail('swap-window: -s and -t are the same window (name the other one with -t)');
  const before = ctx.layout();
  const a = windowIndex(ctx, src);
  const b = windowIndex(ctx, dst);
  let next = L.swapWindows(before, src.id, dst.id);
  if (flags.d) next = L.selectWindow(next, src.id);
  else if (before.current === src.id || before.current === dst.id) next = L.selectWindow(next, before.current === src.id ? dst.id : src.id);
  ctx.setLayout(next);
  return `swapped windows ${a} and ${b}`;
});

// move-window: the -s window (default: the current one) moves to index -t (base-index applies;
// default: the end); the windows between shift by one, since qmux indexes have no gaps. Without -d
// the moved window becomes current. -r (renumber) has nothing to do.
def('move-window', 'movew', '[-d] [-r] [-s window] [-t index]', { bool: 'dr', value: 'st' }, (ctx, { flags }) => {
  if (flags.r && flags.s === undefined && flags.t === undefined) return 'windows are always numbered without gaps in qmux; nothing to renumber';
  const w = windowTarget(ctx, flags.s);
  const lay = ctx.layout();
  const b = baseIndex(ctx);
  const n = lay.windows.length;
  const to = flags.t === undefined ? n - 1 : int(String(flags.t).replace(/^:/, ''), 'move-window -t', b, b + n - 1) - b;
  let next = L.moveWindow(lay, w.id, to);
  if (!flags.d) next = L.selectWindow(next, w.id);
  ctx.setLayout(next);
  return `window @${w.id} is now window ${to + b}`;
});

// switch-client: qmux's workspaces are tmux's sessions. -n / -p go to the next / previous workspace
// that has windows (in the hub's workspace order, wrapping), -l to the last workspace, -t to a named
// one. The window shown there: the last window when it is in that workspace, else its first window.
def('switch-client', 'switchc', '[-n|-p|-l] [-t workspace]', { bool: 'npl', value: 't' }, (ctx, { flags }) => {
  const lay = ctx.layout();
  const cur = L.currentWindow(lay);
  const order = L.workspaceOrder(lay, ctx.workspaces.map((w) => w.id));
  if (!order.length) fail('no window open');
  let ws;
  if (flags.t !== undefined) {
    ws = String(flags.t);
    if (!order.includes(ws)) {
      fail(ctx.workspaces.some((w) => w.id === ws)
        ? `workspace ${ws} has no windows (new-window -t ${ws} opens one)`
        : `unknown workspace: ${ws.slice(0, 40)}`);
    }
  } else if (flags.l) {
    ws = lay.lastWorkspace;
    if (!order.includes(ws)) fail('no last workspace');
  } else if (flags.n || flags.p) {
    if (order.length < 2) fail(`no ${flags.p ? 'previous' : 'next'} workspace: only ${order[0]} has windows`);
    const i = cur ? order.indexOf(cur.workspace) : 0;
    const k = order.length;
    ws = order[(((i + (flags.p ? -1 : 1)) % k) + k) % k];
  } else {
    fail('usage: switch-client [-n|-p|-l] [-t workspace]');
  }
  if (cur && cur.workspace === ws) return `already in workspace ${ws}`;
  const next = L.selectWorkspace(lay, ws);
  ctx.setLayout(next);
  const w = L.currentWindow(next);
  return `workspace ${ws}: window ${windowIndex(ctx, w)}`;
});

// The remote secret rule (stage 9 for [MAC], stage 12 for every remote host): text redact.js
// would mask goes into a pane on any host but the local pc only with --mask or --raw.
// Synchronize-panes (stage 11): a send aimed at a pane of a synchronized window reaches every live
// pane of it, so the rule covers every remote pane it reaches: one secret anywhere and the whole
// send needs --mask or --raw. --mask masks the text for remote panes only; [PC] panes get it as
// is, like a single [PC] pane always does. Messages name the real host label ([VPS] pane 4).
const reach = (ctx, id) => sendTargets(ctx.layout(), id, ctx.pane);

// remote: [{ id, host }] (sendpane.js secretRemotePanes).
function secretRefusal(ctx, id, remote, what, verb) {
  const where = remote.length === 1 && remote[0].id === id
    ? `pane ${id} is ${hostTag(ctx, remote[0].host)}`
    : `pane ${id} is in a synchronized window with ${remotePanesText(remote, labelOf(ctx))}`;
  const v = verb === 'sent' ? 'send' : 'paste';
  return `${where} and ${what} holds a secret (redact.js); nothing was ${verb}. Add --mask to ${v} it masked or --raw to ${v} it as is`;
}

// Writes bytes to every target. The aimed pane (the first) must take them; the others are best effort.
function writeAll(ctx, targets, bytesFor) {
  const [first, ...rest] = targets;
  if (!ctx.input(first.id, bytesFor(first))) fail(`pane ${first.id} does not take input`);
  let n = 1;
  for (const t of rest) if (ctx.input(t.id, bytesFor(t))) n++;
  return n;
}

def('send-keys', 'send', '[-l] [--mask|--raw] [-t pane] key ...', { bool: 'l', value: 't', long: ['mask', 'raw'], args: [1, Infinity] }, (ctx, { flags, args }) => {
  const id = paneTarget(ctx, flags.t);
  liveInput(ctx, id);
  const parts = args.map((a) => {
    const k = flags.l ? null : keyBytes(a);
    return k === null ? { text: a } : { key: k };
  });
  const text = parts.filter((x) => x.text !== undefined).map((x) => x.text).join(' ');
  const targets = reach(ctx, id);
  const remote = secretRemotePanes(targets, text);
  if (remote.length) {
    if (flags.raw && !flags.mask) ctx.log(`send-keys: unmasked text sent to ${remotePanesText(remote, labelOf(ctx))} on request`);
    else if (!flags.mask) fail(secretRefusal(ctx, id, remote, 'the text', 'sent'));
  }
  const bytesOf = (masked) => parts.map((x) => (x.key !== undefined ? x.key : literal(masked ? maskForRemote(x.text) : x.text))).join('');
  if (!bytesOf(false)) fail('nothing to send');
  const masking = Boolean(flags.mask) && remote.length > 0;
  const n = writeAll(ctx, targets, (t) => bytesOf(masking && remote.some((x) => x.id === t.id)));
  return n > 1 ? `sent to ${n} synchronized panes` : '';
});

def('capture-pane', 'capturep', '[-p] [-S start] [-t pane]', { bool: 'pJe', value: 'StE' }, async (ctx, { flags }) => {
  const id = paneTarget(ctx, flags.t);
  if (!flags.p) {
    const r = await ctx.saveCapture(id);
    if (!r.ok) fail(`capture failed: ${r.error}`);
    return `saved: ${r.file}`;
  }
  const p = ctx.pane(id);
  let lines = p.rows;
  if (flags.S !== undefined) {
    if (flags.S === '-') lines = CAPTURE_LINES;
    else {
      const s = int(flags.S, 'start', -CAPTURE_LINES, CAPTURE_LINES);
      if (s < 0) lines = p.rows - s;
    }
  }
  return ctx.capture(id, Math.min(lines, CAPTURE_LINES));
});

// pipe-pane (stage 11): appends the pane's output, ANSI-stripped and masked line by line, to
// pipes/<name>.log in the run folder (default pane-<id>-<time>.log). Without -o it toggles: a piped
// pane stops. -o only opens. tmux's shell command does not exist: one bare file name at most.
// The reply names pipes/<name> only, never the full folder.
const pipeCall = (fn) => { try { return fn(); } catch (err) { if (err instanceof PipeError) fail(err.message); throw err; } };

def('pipe-pane', 'pipep', '[-o] [-t pane] [name]', { bool: 'o', value: 't', args: [0, Infinity] }, (ctx, { flags, args }) => {
  if (args.length > 1) {
    fail("pipe-pane: no shell command: qmux never pipes into a program; give at most one bare file name (the pane's masked output goes to pipes/<name>.log in the run folder)");
  }
  const name = args[0] === undefined ? null : pipeCall(() => pipeName(args[0]));
  if (!ctx.pipes) fail('pipe-pane is not available here');
  const id = paneTarget(ctx, flags.t);
  const on = ctx.pipes.get(id);
  if (on) {
    if (flags.o) return `pane %${id} is already piped to pipes/${on.name}`;
    const r = ctx.pipes.stop(id);
    return `pane %${id}: pipe to pipes/${r.name} stopped (${r.bytes} bytes in the file)`;
  }
  const st = ctx.pane(id).state;
  if (st === 'exited') fail(`pane ${id} is exited; there is no output to pipe`);
  const r = pipeCall(() => ctx.pipes.start(id, name || defaultPipeName(id)));
  return `piping pane %${id} to pipes/${r.name} in the run folder (ANSI-stripped, masked, at most ${capText(ctx.pipes.maxBytes)}); pipe-pane -t ${id} again stops it`;
});

// ---------------------------------------------------------------- paste buffers (stage 11)
// The hub's memory only (src/buffers.js). Every answer goes through clean(), so show-buffer and
// the list show masked text; pastes write the raw text, under the remote secret rule.

const bufferCall = (fn) => { try { return fn(); } catch (err) { if (err instanceof BufferError) fail(err.message); throw err; } };
const bufferList = (ctx) => ctx.buffers.publicList()
  .map((b) => `${b.name}: ${b.size} byte${b.size === 1 ? '' : 's'}, ${b.lines} line${b.lines === 1 ? '' : 's'}: "${b.preview}"`).join('\n') || 'no paste buffers';
const bufferOf = (ctx, name) => ctx.buffers.get(name) || fail(name === undefined ? 'no paste buffers' : `no buffer ${String(name).slice(0, 40)}`);

def('list-buffers', 'lsb', '', {}, (ctx) => bufferList(ctx));

def('show-buffer', 'showb', '[-b name]', { value: 'b' }, (ctx, { flags }) => bufferOf(ctx, flags.b).text);

// The data arrives in the command line: the browser never keeps set-buffer lines in its history.
def('set-buffer', 'setb', '[-a] [-b name] data', { bool: 'a', value: 'b', args: [1, 1] }, (ctx, { flags, args }) => {
  const r = bufferCall(() => ctx.buffers.set(args[0], { name: flags.b, append: Boolean(flags.a) }));
  return `${r.name}: ${r.size} byte${r.size === 1 ? '' : 's'}`;
});

def('delete-buffer', 'deleteb', '[-b name]', { value: 'b' }, (ctx, { flags }) => {
  const b = bufferOf(ctx, flags.b);
  ctx.buffers.delete(b.name);
  return `deleted ${b.name}`;
});

// Pasted like send-to-pane: control characters dropped, no Enter, bracketed paste when the program
// asked for it. A buffer redact.js would mask goes into a remote pane ([MAC], [VM], [VPS], ...)
// only with --mask or --raw.
def('paste-buffer', 'pasteb', '[-d] [-b name] [--mask|--raw] [-t pane]', { bool: 'dp', value: 'bt', long: ['mask', 'raw'] }, (ctx, { flags }) => {
  const id = paneTarget(ctx, flags.t);
  liveInput(ctx, id);
  const mode = flags.mask ? 'masked' : flags.raw ? 'raw' : undefined;
  // One plan per pane reached (a synchronized window reaches them all): host and bracketed paste
  // differ per pane. Any remote pane with a secret holds the whole paste back.
  const targets = reach(ctx, id);
  const plans = new Map(targets.map((t) => [t.id, pastePlan(ctx.buffers, { name: flags.b, host: t.host, mode, bracketed: Boolean(ctx.bracketedPaste?.(t.id)) })]));
  const plan = plans.get(id);
  if (!plan.ok && !plan.warn) fail(plan.error);
  const warned = targets.filter((t) => plans.get(t.id).warn);
  if (warned.length) fail(secretRefusal(ctx, id, warned, plan.name, 'pasted'));
  const raw = targets.filter((t) => plans.get(t.id).raw);
  if (raw.length) ctx.log(`paste-buffer: unmasked ${plan.name} pasted into ${remotePanesText(raw, labelOf(ctx))} on request`);
  const n = writeAll(ctx, [...plans.keys()].map((k) => ({ id: k })), (t) => plans.get(t.id).bytes);
  if (flags.d) ctx.buffers.delete(plan.name);
  return n > 1 ? `pasted into ${n} synchronized panes` : '';
});

// choose-buffer: the browser opens its buffer list (Ctrl+B #); the CLI prints the list.
def('choose-buffer', null, '', { bool: 'Z' }, (ctx) => ({ output: bufferList(ctx), action: 'choose-buffer' }));

def('set-option', 'set', '[-g] [-u] option [value]', { bool: 'gqu', args: [1, 2] }, (ctx, { flags, args }) => {
  const [name, value] = args;
  if (!Object.hasOwn(OPTIONS, name)) fail(`unknown or unsafe option: ${name.slice(0, 40)} (allowed: ${Object.keys(OPTIONS).join(', ')})`);
  let v;
  if (flags.u) v = OPTIONS[name].def;
  else if (value === undefined) {
    if (name !== 'mouse') fail(`set-option ${name} needs a value`);
    v = ctx.options.mouse === 'on' ? 'off' : 'on';
  } else v = OPTIONS[name].check(value);
  ctx.setOption(name, v);
  return '';
});

def('show-options', 'show', '[-g] [option]', { bool: 'gv', args: [0, 1] }, (ctx, { args }) => {
  const names = args.length ? args : Object.keys(OPTIONS);
  for (const n of names) if (!Object.hasOwn(OPTIONS, n)) fail(`unknown option: ${n.slice(0, 40)}`);
  return names.map((n) => `${n} ${ctx.options[n]}`).join('\n');
});

// Window options (stage 11). They live on the window in the shared layout, so every client sees
// them. synchronize-panes: input to one pane of the window goes to every live pane of it (the hub
// fans it out); send-keys / paste-buffer / send-to-pane follow the remote secret rule for all of them.
// monitor-activity on|off and monitor-silence <seconds> (0 = off): the hub marks a window that is not
// the current one # when a pane of it writes output, ~ when none of them wrote for that many seconds
// (src/monitor.js); selecting the window clears the mark.
export const WINDOW_OPTIONS = ['synchronize-panes', 'monitor-activity', 'monitor-silence'];
const windowOption = (name) => (WINDOW_OPTIONS.includes(name) ? name : fail(`unknown or unsafe window option: ${String(name).slice(0, 40)} (allowed: ${WINDOW_OPTIONS.join(', ')})`));
const windowIndex = (ctx, w) => ctx.layout().windows.findIndex((x) => x.id === w.id) + baseIndex(ctx);
const ON_OFF = {
  'synchronize-panes': { get: (w) => w.sync === true, set: L.setSync },
  'monitor-activity': { get: (w) => w.monitorActivity === true, set: L.setMonitorActivity },
};
const windowValue = (w, name) => (name === 'monitor-silence' ? String(L.silenceOf(w)) : ON_OFF[name].get(w) ? 'on' : 'off');

def('set-window-option', 'setw', '[-u] [-t window] option [value]', { bool: 'qu', value: 't', args: [1, 2] }, (ctx, { flags, args }) => {
  const name = windowOption(args[0]);
  const w = windowTarget(ctx, flags.t);
  const v = args[1];
  const where = `window ${windowIndex(ctx, w)}`;
  if (name === 'monitor-silence') {
    let secs;
    if (flags.u) secs = 0;
    else if (v === undefined) fail('monitor-silence needs a number of seconds (0 turns it off)');
    else secs = int(v, 'monitor-silence', 0, L.MONITOR_SILENCE_MAX);
    ctx.setLayout(L.setMonitorSilence(ctx.layout(), w.id, secs));
    return secs ? `monitor-silence ${secs} s for ${where}: marked ~ after ${secs} s without output` : `monitor-silence off for ${where}`;
  }
  const opt = ON_OFF[name];
  let on;
  if (flags.u) on = false;
  else if (v === undefined) on = !opt.get(w); // no value: toggle, like tmux for on/off options
  else if (v === 'on' || v === 'off') on = v === 'on';
  else fail(`${name} must be on or off`);
  ctx.setLayout(opt.set(ctx.layout(), w.id, on));
  if (name === 'monitor-activity') return `monitor-activity ${on ? 'on' : 'off'} for ${where}${on ? ': marked # when it has output while another window is shown' : ''}`;
  const n = L.leaves(w.root).length;
  return `synchronize-panes ${on ? 'on' : 'off'} for ${where} (${n} pane${n === 1 ? '' : 's'})`;
});

def('show-window-options', 'showw', '[-t window] [option]', { bool: 'gv', value: 't', args: [0, 1] }, (ctx, { flags, args }) => {
  const names = args.length ? [windowOption(args[0])] : WINDOW_OPTIONS;
  const w = windowTarget(ctx, flags.t);
  return names.map((n) => `${n} ${windowValue(w, n)}`).join('\n');
});

def('bind-key', 'bind', '[-T prefix] key command [arguments]', { bool: 'r', value: 'T', args: [2, Infinity] }, (ctx, { flags, args }) => {
  if (flags.T !== undefined && flags.T !== 'prefix') fail('bind-key: only the prefix table exists in qmux (-T prefix)');
  const key = bindKey(args[0]);
  const line = args.slice(1).map(quoteWord).join(' ');
  const c = BY_NAME.get(args[1]);
  if (!c) fail(refusedWhy(args[1]) || `unknown command: ${args[1].slice(0, 40)}`);
  parseArgs(c, args.slice(2)); // a binding must at least parse
  if (unmasked(line)) fail('bind-key: the command holds a secret (redact.js); not bound');
  ctx.setBinding(key, line);
  return '';
});

def('unbind-key', 'unbind', '[-a] [-T prefix] key', { bool: 'an', value: 'T', args: [0, 1] }, (ctx, { flags, args }) => {
  if (flags.T !== undefined && flags.T !== 'prefix') fail('unbind-key: only the prefix table exists in qmux (-T prefix)');
  if (flags.a) { for (const k of Object.keys(ctx.bindings)) ctx.setBinding(k, undefined); return ''; }
  if (args[0] === undefined) fail('usage: unbind-key [-a] key');
  ctx.setBinding(bindKey(args[0]), null);
  return '';
});

def('source-file', 'source', '[-q] [file]', { bool: 'qnv', args: [0, 1] }, async (ctx, { flags, args }, env) => {
  if (env.depth >= SOURCE_DEPTH) fail(`source-file nested more than ${SOURCE_DEPTH} deep`);
  let conf;
  try { conf = ctx.readConf(args[0]); } catch (err) {
    if (flags.q && err.code === 'ENOENT') return '';
    fail(err instanceof CommandError || err.refused ? err.message : `source-file: ${err.code === 'ENOENT' ? 'no such file' : 'cannot read the file'}`);
  }
  const r = await sourceText(ctx, conf.text, conf.label, env.depth + 1);
  if (r.errors.length) fail(r.errors.join('\n'));
  return `${conf.label}: ${r.ran} command${r.ran === 1 ? '' : 's'}`;
});

// reload-config (stage 13, Ctrl+B r): tmux's habit `bind r source-file ~/.tmux.conf` as a command of
// its own. It runs the hub's startup conf (run/qmux.conf or QMUX_CONF) again, live: every good line
// runs, every bad one is reported with its line number, and nothing it meets can stop the hub (every
// line runs through execute(), which never throws). Like tmux's source-file it adds to what is set:
// options and bindings that the file no longer names keep their values.
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const CONF_READ_ERRORS = { ENOENT: 'there is no such file in the run folder', EFBIG: 'it is larger than 64 KB', EISDIR: 'it is not a plain file' };

def('reload-config', null, '', {}, async (ctx, parsed, env) => {
  if (env.depth >= SOURCE_DEPTH) fail(`reload-config nested more than ${SOURCE_DEPTH} deep`);
  let conf;
  try { conf = ctx.readConf(); } catch (err) {
    fail(`reload-config: qmux.conf not loaded: ${CONF_READ_ERRORS[err.code] || 'it cannot be read'}`);
  }
  const r = await sourceText(ctx, conf.text, conf.label, env.depth + 1);
  const head = `${conf.label} reloaded: ${plural(r.ran, 'command')}${r.errors.length ? `, ${plural(r.errors.length, 'bad line')}` : ''}`;
  ctx.log?.(`reload-config: ${head}`);
  for (const e of r.errors) ctx.log?.(e);
  if (r.errors.length) fail([head, ...r.errors].join('\n'));
  return head;
});

// ---------------------------------------------------------------- session state (stage 13)
// save-layout (prefix Ctrl+S) writes run/session-state.json: structure only (src/session.js lists
// what is kept); never pane text, history, buffers, pipes, tokens, folders or connection details.
// restore-layout (prefix Ctrl+R) reads it back under a strict schema and opens new panes from
// config.json profiles by name; unknown profiles, moved profiles and undefined workspaces are
// skipped and listed.
// The restore rule: into a hub with no windows, the saved windows, the current window, base-index
// and mouse come back. With windows open, restore-layout refuses (nothing is opened); -a appends
// the saved windows after the open ones, and then nothing open is changed: no pane is closed, the
// current window stays, and the saved options are not applied.

def('save-layout', null, '', {}, (ctx) => {
  if (!ctx.sessionFile) fail('save-layout is not available here');
  const { state, notes } = buildState({ layout: ctx.layout(), pane: ctx.pane, options: ctx.options, workspaces: ctx.workspaces.map((w) => w.id) });
  if (!state.windows.length) fail(['save-layout: no window to save; nothing written', ...notes].join('\n'));
  try { ctx.sessionFile.write(state); } catch (err) {
    fail(`save-layout: could not save ${STATE_REL} (${err instanceof StateError ? err.message : err.code || 'write error'})`);
  }
  const panes = state.windows.reduce((n, w) => n + plannedLeaves(w.root).length, 0);
  return [`saved ${plural(state.windows.length, 'window')}, ${plural(panes, 'pane')} to ${STATE_REL} (layout and profile names only, no pane text)`, ...notes].join('\n');
});

def('restore-layout', null, '[-a]', { bool: 'a' }, (ctx, { flags }) => {
  if (!ctx.sessionFile) fail('restore-layout is not available here');
  let state;
  try { state = ctx.sessionFile.read(); } catch (err) {
    if (err instanceof StateError) fail(`restore-layout: ${STATE_REL} refused (${err.message}); nothing restored`);
    fail(err.code === 'ENOENT'
      ? `restore-layout: no saved layout (${STATE_REL}); save one with save-layout (prefix Ctrl+S)`
      : `restore-layout: ${STATE_REL} cannot be read; nothing restored`);
  }
  const open = ctx.layout().windows.length;
  if (open && !flags.a) {
    fail(`restore-layout: ${plural(open, 'window')} open; nothing restored. restore-layout -a adds the saved windows after them (nothing open is closed)`);
  }
  const fresh = open === 0;
  const workspaces = ctx.workspaces.map((w) => w.id);
  const profileHost = (p) => (ctx.profiles.includes(p) ? (typeof ctx.profileHost === 'function' ? ctx.profileHost(p) : 'pc') : null);
  const plan = planRestore(state, { profileHost, workspaces });
  const skipped = [...plan.skipped];
  if (!plan.windows.length) fail([`restore-layout: nothing to restore from ${STATE_REL}`, ...skipped.map((s) => `skipped: ${s}`)].join('\n'));
  if (open + plan.windows.length > STATE_MAX_WINDOWS) {
    fail(`restore-layout: ${open} open + ${plan.windows.length} saved windows is more than ${STATE_MAX_WINDOWS}; nothing restored`);
  }
  const cur = L.currentWindow(ctx.layout());
  const size = cur ? windowCells(ctx, cur) : { cols: 120, rows: 32 };
  let next = ctx.layout();
  let panes = 0;
  let windows = 0;
  for (const w of plan.windows) {
    const where = `window ${w.index + (state.options['base-index'] ?? 0)}${w.name ? ` (${w.name})` : ''}`;
    const leaves = plannedLeaves(w.root);
    const ids = new Map();
    leaves.forEach(({ leaf, w: fw, h: fh }, i) => {
      try {
        const info = ctx.spawn({ profile: leaf.profile, workspace: w.workspace, cols: Math.max(10, Math.round(size.cols * fw)), rows: Math.max(4, Math.round(size.rows * fh)) });
        ids.set(leaf, info.id);
      } catch (err) {
        skipped.push(`${where} pane ${i}: ${err.message}`);
      }
    });
    const root = paneTree(w.root, ids);
    if (!root) { skipped.push(`${where}: no pane could be opened`); continue; }
    const want = leaves[w.active] ? ids.get(leaves[w.active].leaf) : undefined;
    next = L.addWindowTree(next, { ...w, root, active: want }, { select: fresh && w.index === state.current });
    panes += ids.size;
    windows++;
  }
  if (fresh) {
    for (const [name, v] of Object.entries(state.options)) if (ctx.options[name] !== v) ctx.setOption(name, v);
  }
  ctx.setLayout(next);
  return [
    `restored ${plural(windows, 'window')}, ${plural(panes, 'pane')} from ${STATE_REL} (saved ${state.savedAt})${fresh ? '' : ' after the open windows'}`,
    ...(fresh ? [`options: base-index ${ctx.options['base-index']}, mouse ${ctx.options.mouse}`] : []),
    ...skipped.map((s) => `skipped: ${s}`),
  ].join('\n');
});

// ---------------------------------------------------------------- executor

export function findCommand(name) { return BY_NAME.get(name) || null; }

// Names for completion in the browser prompt.
export function commandNames() { return COMMANDS.flatMap((c) => (c.alias ? [c.name, c.alias] : [c.name])); }

export function clean(text) {
  let s = redactText(maskKeyBlocks(String(text ?? '')));
  if (s.length > OUTPUT_MAX) s = `${s.slice(0, OUTPUT_MAX)}\n[output cut at ${OUTPUT_MAX / 1024} KB]`;
  return s;
}

// Runs one command (argv: [name, ...args]). Never throws: -> { ok, output } | { ok: false, error }.
export async function execute(ctx, argv, { depth = 0 } = {}) {
  try {
    if (!Array.isArray(argv) || !argv.length || argv.some((a) => typeof a !== 'string')) fail('no command');
    if (argv.length > 256 || argv.join(' ').length > LINE_MAX) fail(`command too long (at most ${LINE_MAX} characters)`);
    const [name, ...rest] = argv;
    if (refusedWhy(name)) fail(refusedWhy(name));
    const c = BY_NAME.get(name);
    if (!c) fail(`unknown command: ${name.slice(0, 40)} (list-commands shows them all)`);
    const parsed = parseArgs(c, rest);
    const out = await c.run(ctx, parsed, { depth });
    // A command may answer { output, action, mode }: action tells the browser to open a view of
    // its own (choose-tree); other callers just use the output.
    // find-window adds `matches` (each text masked again here), display-panes a `duration`.
    if (out && typeof out === 'object') {
      return {
        ok: true, output: clean(out.output),
        ...(out.action ? { action: out.action, mode: out.mode } : {}),
        ...(Array.isArray(out.matches) ? { matches: out.matches.map((m) => ({ ...m, text: clean(m.text) })) } : {}),
        ...(Number.isInteger(out.duration) ? { duration: out.duration } : {}),
      };
    }
    return { ok: true, output: clean(out) };
  } catch (err) {
    if (!(err instanceof CommandError)) ctx.log?.(`command ${String(argv?.[0]).slice(0, 40)} failed: ${err.message}`);
    return { ok: false, error: clean(err.message) };
  }
}

// One typed line (Ctrl+B : or a CLI that sends a line).
export async function runLine(ctx, line, opts) {
  let argv;
  try { argv = tokenize(line); } catch (err) { return { ok: false, error: clean(err.message) }; }
  if (!argv.length) return { ok: true, output: '' };
  return execute(ctx, argv, opts);
}

// qmux.conf: every line runs in order; a bad line is reported with its number and the rest go on.
export async function sourceText(ctx, text, label = 'qmux.conf', depth = 0) {
  const errors = [];
  let ran = 0;
  const lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/);
  if (lines.length > CONF_MAX_LINES) errors.push(`${label}: more than ${CONF_MAX_LINES} lines; the rest is ignored`);
  for (let i = 0; i < Math.min(lines.length, CONF_MAX_LINES); i++) {
    let argv;
    try { argv = tokenize(lines[i]); } catch (err) { errors.push(`${label}:${i + 1}: ${clean(err.message)}`); continue; }
    if (!argv.length) continue;
    const r = await execute(ctx, argv, { depth });
    if (r.ok) ran++;
    else errors.push(...r.error.split('\n').map((e) => (/^[\w.-]+:\d+: /.test(e) ? e : `${label}:${i + 1}: ${e}`)));
  }
  return { ok: errors.length === 0, ran, errors };
}

export { DEFAULT_LINES };
