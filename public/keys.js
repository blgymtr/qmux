// tmux-style prefix key handling, shared by the browser and the tests.
// keydown(event) returns null when the key belongs to the terminal, or a command object.

const MODIFIERS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'Dead']);

const COMMANDS = {
  '%': 'split-row',
  '"': 'split-col',
  ArrowLeft: 'select-left',
  ArrowRight: 'select-right',
  ArrowUp: 'select-up',
  ArrowDown: 'select-down',
  o: 'next-pane',
  z: 'zoom',
  x: 'kill-pane',
  c: 'new-window',
  n: 'next-window',
  p: 'prev-window',
  d: 'detach',
  '/': 'search',
  '[': 'copy-mode',
  ']': 'paste-buffer',
  '#': 'choose-buffer',
  '?': 'help',
  ':': 'command-prompt',
  s: 'choose-tree-s',
  w: 'choose-tree-w',
  q: 'display-panes', // stage 13: pane numbers on every pane of the window, a digit jumps
  f: 'find-window',   // stage 13: a prompt, then the hub's masked matches in a sheet
  Escape: 'close-popup', // closes an open popup (stage 11); without one it only cancels the prefix
  ',': 'rename-window', // stage 14: an inline prompt with the window's name, then rename-window
  '&': 'kill-window',   // stage 14: asks y/n first, like x
};

// Default keys that run a hub command (stage 10). bind-key / unbind-key can change any key.
// r (stage 13): reload-config, the run folder's qmux.conf again.
// Stage 14: l last-window, ; last-pane, ! break-pane, ( / ) the previous / next workspace.
export const DEFAULT_LINES = {
  ' ': 'next-layout', '{': 'swap-pane -U', '}': 'swap-pane -D', P: 'display-popup', r: 'reload-config',
  l: 'last-window', ';': 'last-pane', '!': 'break-pane', '(': 'switch-client -p', ')': 'switch-client -n',
};

// Ctrl + letter after the prefix (stage 13, tmux-resurrect's keys): prefix Ctrl+S saves the layout,
// prefix Ctrl+R restores it. They are fixed (bind-key takes one printable character) and checked
// before the plain letters, so Ctrl+S is never s (choose-tree) and Ctrl+R never r (reload-config).
// The page consumes every key after the prefix (preventDefault), so the browser's own Ctrl+S (save
// page) and Ctrl+R (reload) never run. With a prefix of C-s or C-r that key is the prefix itself
// (twice sends it to the program); save-layout / restore-layout then run from the : prompt.
export const CTRL_LINES = { s: 'save-layout', r: 'restore-layout' };

// The letter of a Ctrl+letter key: ev.key, or ev.code (KeyS) on layouts where Ctrl changes ev.key.
function ctrlLetter(ev) {
  if (!ev.ctrlKey || ev.altKey || ev.metaKey || ev.shiftKey) return null;
  if (typeof ev.key === 'string' && /^[a-z]$/i.test(ev.key)) return ev.key.toLowerCase();
  const m = typeof ev.code === 'string' ? /^Key([A-Z])$/.exec(ev.code) : null;
  return m ? m[1].toLowerCase() : null;
}

// display-panes (stage 13): the numbers stay this long (option display-panes-time, milliseconds).
export const DISPLAY_PANES_MS = 1000;
export const DISPLAY_PANES_MIN = 100;
export const DISPLAY_PANES_MAX = 10000;

// A key while the pane numbers show: a digit picks that pane (its index in the window, from 0);
// anything else closes the numbers. Modifier keys alone wait. -> { action: 'select', index } |
// { action: 'exit' } | { action: 'ignore' }
export function displayPanesKey(ev) {
  if (MODIFIERS.has(ev.key)) return { action: 'ignore' };
  if (!ev.ctrlKey && !ev.altKey && !ev.metaKey && /^[0-9]$/.test(ev.key)) return { action: 'select', index: Number(ev.key) };
  return { action: 'exit' };
}

// find-window (Ctrl+B f, stage 13): keys inside the sheet of matches.
const FIND_KEYS = {
  ArrowUp: ['move', -1], k: ['move', -1],
  ArrowDown: ['move', 1], j: ['move', 1],
  Home: ['edge', 0], g: ['edge', 0],
  End: ['edge', 1], G: ['edge', 1],
  Enter: ['jump'],
  q: ['exit'], Escape: ['exit'],
};

export const FIND_HELP = 'j k arrows move | Enter go there | q quit';

export function findKey(ev) {
  if (ev.ctrlKey || ev.altKey || ev.metaKey) return { action: 'ignore' };
  const hit = FIND_KEYS[ev.key];
  if (!hit) return { action: 'ignore' };
  return hit.length > 1 ? { action: hit[0], n: hit[1] } : { action: hit[0] };
}

// While a popup is open (stage 11) every key goes to the popup's pane, Esc included. Prefix keys:
// Esc, x and P (display-popup again) close the popup; the prefix twice sends the prefix into it;
// ?, : and d work as usual; any other prefix key is held back (it would act on the window behind).
// r is what PrefixHandler.keydown returned. -> 'close' | 'pass' | 'blocked'
const POPUP_PASS = new Set(['prefix', 'wait', 'send-prefix', 'help', 'command-prompt', 'detach', 'cancel']);
export function popupCommand(r) {
  if (!r) return 'pass';
  if (r.cmd === 'close-popup' || r.cmd === 'kill-pane') return 'close';
  if (r.cmd === 'run' && /^\s*(display-popup|popup)(\s|$)/.test(String(r.line))) return 'close';
  return POPUP_PASS.has(r.cmd) ? 'pass' : 'blocked';
}

export const KEY_HELP = [
  ['%', 'split left / right'],
  ['"', 'split top / bottom'],
  ['arrows', 'move between panes'],
  ['o', 'next pane'],
  ['z', 'zoom the pane in / out'],
  ['x', 'close the pane (asks first)'],
  ['c', 'new window'],
  ['n / p', 'next / previous window'],
  ['l', 'last window: back to the window shown before (last-window)'],
  [';', 'last pane: back to the pane that was active before in this window (last-pane)'],
  [',', 'rename the window (a prompt with its name; empty follows the pane title)'],
  ['&', 'close the window and all its panes (asks first)'],
  ['!', 'break the pane out into a window of its own (break-pane)'],
  ['( / )', 'previous / next workspace that has windows (switch-client -p / -n)'],
  ['0-9', 'go to window (a mark # = output there, ~ = silence: setw monitor-activity / monitor-silence; going there clears it)'],
  ['s', 'choose a workspace, window or pane (tree with a masked preview)'],
  ['w', 'choose a window (the same tree, current window open)'],
  ['q', 'show pane numbers; a digit jumps to that pane (display-panes)'],
  ['f', 'find a window by name, pane title or screen text (find-window; masked results)'],
  ['r', 'reload run/qmux.conf (reload-config; bad lines are listed with their numbers)'],
  ['Ctrl+S', 'save the layout to run/session-state.json (save-layout; structure and profile names only)'],
  ['Ctrl+R', 'restore the saved layout into an empty hub (restore-layout; -a from the : prompt appends)'],
  ['Space', 'next layout (next-layout)'],
  ['{ / }', 'swap the pane with the previous / next one'],
  [':', 'command prompt (tmux commands; list-commands shows them)'],
  ['/', 'search in the pane'],
  ['[', 'copy mode (vi keys: h j k l w b e 0 $ g G / ? n N v V, y copies, q leaves)'],
  [']', 'paste the newest paste buffer into the pane'],
  ['#', 'choose a paste buffer (masked previews; Enter pastes, d deletes)'],
  ['P', 'popup: a floating terminal (display-popup); in it prefix Esc, x or P closes it'],
  ['d', 'detach'],
  ['prefix twice', 'send the prefix key to the program'],
  ['?', 'this help'],
];

// Keys that work without the prefix, for the help sheet.
export const DIRECT_HELP = [
  ['Ctrl+Shift+C', 'copy the selection (also kept as a paste buffer)'],
  ['Ctrl+Shift+V', 'paste the clipboard (leaves copy mode first); into a remote pane a secret asks first: masked / as is / cancel'],
  ['Ctrl+Shift+S', 'save the active pane as plain text (evidence in a bugbounty target)'],
  ['Ctrl+= / Ctrl+-', 'in a terminal: font size up / down in every pane (this browser only; 10 to 24)'],
  ['Ctrl+0', 'in a terminal: back to the hub\'s font size (set -g font-size)'],
  ['Ctrl+Click', 'open an http / https link from a pane in a new tab (Cmd+Click on macOS; a plain click selects)'],
];

// Ctrl+= (also Ctrl++ and Ctrl+Shift+=), Ctrl+- and Ctrl+0 while a terminal has the focus (stage
// 14.3): the page's font size. -> 'bigger' | 'smaller' | 'reset' | null. Ctrl+Shift+- (Ctrl+_,
// readline's undo) is left to the shell.
export function fontSizeKey(ev) {
  if (!ev || !ev.ctrlKey || ev.altKey || ev.metaKey) return null;
  if (ev.key === '=' || ev.key === '+') return 'bigger';
  if (ev.key === '-' && !ev.shiftKey) return 'smaller';
  if (ev.key === '0' && !ev.shiftKey) return 'reset';
  return null;
}

// Copy mode (prefix [), for the help sheet.
export const COPY_KEY_HELP = [
  ['h j k l, arrows', 'move the copy cursor (a count first repeats: 5j)'],
  ['w b e / W B E', 'next word, word start, word end (W B E: blank-separated)'],
  ['0 ^ $', 'line start, first non-blank, line end'],
  ['f F t T ; ,', 'to a character on the line, repeat, repeat back'],
  ['g G / H M L', 'top, bottom of the history / top, middle, bottom of the screen'],
  ['Ctrl+u Ctrl+d', 'half a page up / down (Ctrl+f / Ctrl+b, PgUp / PgDn: a page)'],
  ['/ ? n N', 'search down / up (a capital letter makes it case-sensitive), next, previous'],
  ['v Space / V / o', 'select characters / lines, jump to the other end'],
  ['y Enter', 'copy (clipboard and a paste buffer) and leave'],
  ['q Esc Ctrl+c', 'leave'],
];

// Ctrl+Shift+S: capture the active pane. The browser's own "save page" must not run, so the
// caller calls preventDefault. ev.code catches layouts where Shift changes the letter.
export function isCaptureKey(ev) {
  if (!ev || !ev.ctrlKey || !ev.shiftKey || ev.altKey || ev.metaKey) return false;
  return ev.key === 'S' || ev.key === 's' || ev.code === 'KeyS';
}

// Copy mode (vi keys, stage 11): the pane stops taking keystrokes; these move a copy cursor through
// the scrollback (public/copymode.js does the motions).
const COPY_KEYS = {
  h: 'left', ArrowLeft: 'left', l: 'right', ArrowRight: 'right',
  k: 'up', ArrowUp: 'up', j: 'down', ArrowDown: 'down',
  w: 'word-next', b: 'word-prev', e: 'word-end', W: 'bigword-next', B: 'bigword-prev', E: 'bigword-end',
  0: 'line-start', '^': 'line-first', $: 'line-end',
  g: 'top', Home: 'top', G: 'bottom', End: 'bottom',
  H: 'screen-top', M: 'screen-middle', L: 'screen-bottom',
  PageUp: 'page-up', PageDown: 'page-down',
  f: ['find', 'f'], F: ['find', 'F'], t: ['find', 't'], T: ['find', 'T'], ';': 'find-again', ',': 'find-back',
  '/': 'search-forward', '?': 'search-back', n: 'search-next', N: 'search-prev',
  v: 'select-char', ' ': 'select-char', V: 'select-line', o: 'swap-ends',
  y: 'copy', Enter: 'copy',
  q: 'exit', Escape: 'exit',
};

// Ctrl + key in copy mode. Ctrl+b reaches copy mode only when the prefix is not C-b.
const COPY_CTRL = { u: 'half-up', d: 'half-down', b: 'page-up', f: 'page-down', y: 'scroll-up', e: 'scroll-down', c: 'exit' };

// choose-tree (Ctrl+B s / w): keys inside the tree overlay.
const TREE_KEYS = {
  ArrowUp: ['move', -1], k: ['move', -1],
  ArrowDown: ['move', 1], j: ['move', 1],
  Home: ['edge', 0], g: ['edge', 0],
  End: ['edge', 1], G: ['edge', 1],
  ArrowLeft: ['collapse'], h: ['collapse'],
  ArrowRight: ['expand'], l: ['expand'],
  Enter: ['jump'],
  x: ['close'],
  q: ['exit'], Escape: ['exit'],
};

export const TREE_HELP = 'j k arrows move | h l close / open | Enter go | x close | q quit';

// Returns { action, n? } for a key pressed in the tree, or { action: 'ignore' }.
export function treeKey(ev) {
  if (ev.ctrlKey || ev.altKey || ev.metaKey) return { action: 'ignore' };
  const hit = TREE_KEYS[ev.key];
  if (!hit) return { action: 'ignore' };
  return hit.length > 1 ? { action: hit[0], n: hit[1] } : { action: hit[0] };
}

export const COPY_HELP = 'hjkl wbe 0$ gG ^u^d move | / ? n N search | v V select | y copy | q quit';

// Returns { action, ... } for a key pressed in copy mode, or { action: 'ignore' }.
// pending: an f F t T waiting for its character (the next printable key is that character).
// count: digits typed so far (then 0 is a digit, not "line start").
export function copyModeKey(ev, { pending = null, count = 0 } = {}) {
  if (ev.altKey || ev.metaKey) return { action: 'ignore' };
  if (pending) {
    if (ev.key === 'Escape') return { action: 'cancel' };
    if (!ev.ctrlKey && typeof ev.key === 'string' && ev.key.length === 1) return { action: 'char', ch: ev.key };
    return { action: 'ignore' };
  }
  if (ev.ctrlKey) {
    if (ev.shiftKey) return { action: 'ignore' };
    const a = typeof ev.key === 'string' ? COPY_CTRL[ev.key.toLowerCase()] : undefined;
    return a ? { action: a } : { action: 'ignore' };
  }
  if (/^[1-9]$/.test(ev.key) || (ev.key === '0' && count > 0)) return { action: 'count', n: Number(ev.key) };
  if (!Object.hasOwn(COPY_KEYS, ev.key)) return { action: 'ignore' };
  const hit = COPY_KEYS[ev.key];
  return Array.isArray(hit) ? { action: hit[0], kind: hit[1] } : { action: hit };
}

// choose-buffer (Ctrl+B #): keys inside the buffer list.
const BUFFER_KEYS = {
  ArrowUp: ['move', -1], k: ['move', -1],
  ArrowDown: ['move', 1], j: ['move', 1],
  Home: ['edge', 0], g: ['edge', 0],
  End: ['edge', 1], G: ['edge', 1],
  Enter: ['paste'],
  d: ['delete'], Delete: ['delete'],
  q: ['exit'], Escape: ['exit'],
};

export const BUFFER_HELP = 'j k arrows move | Enter paste | d delete | q quit';

export function bufferKey(ev) {
  if (ev.ctrlKey || ev.altKey || ev.metaKey) return { action: 'ignore' };
  const hit = BUFFER_KEYS[ev.key];
  if (!hit) return { action: 'ignore' };
  return hit.length > 1 ? { action: hit[0], n: hit[1] } : { action: hit[0] };
}

// "C-b" -> { key: 'b', code: 2 }
export function parsePrefix(spec = 'C-b') {
  const m = /^C-([a-z])$/i.exec(String(spec).trim());
  if (!m) throw new Error(`unsupported prefix: ${spec} (use C-<letter>)`);
  const key = m[1].toLowerCase();
  return { key, code: key.charCodeAt(0) & 0x1f };
}

export class PrefixHandler {
  constructor(spec = 'C-b', bindings = {}) {
    this.prefix = parsePrefix(spec);
    this.armed = false;
    this.bindings = bindings;
  }

  // bind-key / unbind-key from the hub: key -> command line, or null for an unbound key.
  setBindings(bindings) { this.bindings = bindings && typeof bindings === 'object' ? bindings : {}; }

  isPrefix(ev) {
    return ev.ctrlKey && !ev.altKey && !ev.metaKey && typeof ev.key === 'string' && ev.key.toLowerCase() === this.prefix.key;
  }

  keydown(ev) {
    if (!this.armed) {
      if (this.isPrefix(ev)) { this.armed = true; return { cmd: 'prefix' }; }
      return null;
    }
    if (MODIFIERS.has(ev.key)) return { cmd: 'wait' }; // e.g. Shift on the way to '%'
    this.armed = false;
    if (this.isPrefix(ev)) return { cmd: 'send-prefix', data: String.fromCharCode(this.prefix.code) };
    const ctrl = ctrlLetter(ev);
    if (ctrl && Object.hasOwn(CTRL_LINES, ctrl)) return { cmd: 'run', line: CTRL_LINES[ctrl] };
    if (Object.hasOwn(this.bindings, ev.key)) {
      const line = this.bindings[ev.key];
      return typeof line === 'string' ? { cmd: 'run', line } : { cmd: 'cancel' };
    }
    if (/^[0-9]$/.test(ev.key)) return { cmd: 'select-window', index: Number(ev.key) };
    if (Object.hasOwn(DEFAULT_LINES, ev.key)) return { cmd: 'run', line: DEFAULT_LINES[ev.key] };
    return { cmd: COMMANDS[ev.key] || 'cancel' };
  }
}
