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
  Escape: 'cancel',
};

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
  ['/', 'search in the pane'],
  ['[', 'copy mode (arrows, PgUp/PgDn, y copies, q leaves)'],
  ['d', 'detach'],
  ['prefix twice', 'send the prefix key to the program'],
  ['?', 'this help'],
];

// "C-b" -> { key: 'b', code: 2 }
export function parsePrefix(spec = 'C-b') {
  const m = /^C-([a-z])$/i.exec(String(spec).trim());
  if (!m) throw new Error(`unsupported prefix: ${spec} (use C-<letter>)`);
  const key = m[1].toLowerCase();
  return { key, code: key.charCodeAt(0) & 0x1f };
}

export class PrefixHandler {
  constructor(spec = 'C-b') {
    this.prefix = parsePrefix(spec);
    this.armed = false;
  }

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
    if (/^[0-9]$/.test(ev.key)) return { cmd: 'select-window', index: Number(ev.key) };
    return { cmd: COMMANDS[ev.key] || 'cancel' };
  }
}
