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
  '?': 'help',
  ':': 'command-prompt',
  s: 'choose-tree-s',
  w: 'choose-tree-w',
  Escape: 'cancel',
};

// Default keys that run a hub command (stage 10). bind-key / unbind-key can change any key.
export const DEFAULT_LINES = { ' ': 'next-layout', '{': 'swap-pane -U', '}': 'swap-pane -D' };

export const KEY_HELP = [
  ['%', 'split left / right'],
  ['"', 'split top / bottom'],
  ['arrows', 'move between panes'],
  ['o', 'next pane'],
  ['z', 'zoom the pane in / out'],
  ['x', 'close the pane (asks first)'],
  ['c', 'new window'],
  ['n / p', 'next / previous window'],
  ['0-9', 'go to window'],
  ['s', 'choose a workspace, window or pane (tree with a masked preview)'],
  ['w', 'choose a window (the same tree, current window open)'],
  ['Space', 'next layout (next-layout)'],
  ['{ / }', 'swap the pane with the previous / next one'],
  [':', 'command prompt (tmux commands; list-commands shows them)'],
  ['/', 'search in the pane'],
  ['[', 'copy mode (arrows, PgUp/PgDn, y copies, q leaves)'],
  ['d', 'detach'],
  ['prefix twice', 'send the prefix key to the program'],
  ['?', 'this help'],
];

// Keys that work without the prefix, for the help sheet.
export const DIRECT_HELP = [
  ['Ctrl+Shift+C', 'copy the selection'],
  ['Ctrl+Shift+V', 'paste'],
  ['Ctrl+Shift+S', 'save the active pane as plain text (evidence in a bugbounty target)'],
];

// Ctrl+Shift+S: capture the active pane. The browser's own "save page" must not run, so the
// caller calls preventDefault. ev.code catches layouts where Shift changes the letter.
export function isCaptureKey(ev) {
  if (!ev || !ev.ctrlKey || !ev.shiftKey || ev.altKey || ev.metaKey) return false;
  return ev.key === 'S' || ev.key === 's' || ev.code === 'KeyS';
}

// Copy mode: the pane stops taking keystrokes and the keys below move through the scrollback.
const COPY_KEYS = {
  ArrowUp: ['scroll', -1], k: ['scroll', -1],
  ArrowDown: ['scroll', 1], j: ['scroll', 1],
  PageUp: ['page', -1], b: ['page', -1],
  PageDown: ['page', 1], f: ['page', 1], ' ': ['page', 1],
  g: ['top'], Home: ['top'],
  G: ['bottom'], End: ['bottom'],
  y: ['copy'], Enter: ['copy'],
  q: ['exit'], Escape: ['exit'],
  '/': ['search'],
};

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

export const COPY_HELP ='arrows j k line | PgUp PgDn page | g G top bottom | drag to select | y copy | q quit';

// Returns { action, n? } for a key pressed in copy mode, or { action: 'ignore' }.
export function copyModeKey(ev) {
  if (ev.ctrlKey || ev.altKey || ev.metaKey) return { action: 'ignore' };
  const hit = COPY_KEYS[ev.key];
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
    if (Object.hasOwn(this.bindings, ev.key)) {
      const line = this.bindings[ev.key];
      return typeof line === 'string' ? { cmd: 'run', line } : { cmd: 'cancel' };
    }
    if (/^[0-9]$/.test(ev.key)) return { cmd: 'select-window', index: Number(ev.key) };
    if (Object.hasOwn(DEFAULT_LINES, ev.key)) return { cmd: 'run', line: DEFAULT_LINES[ev.key] };
    return { cmd: COMMANDS[ev.key] || 'cancel' };
  }
}
