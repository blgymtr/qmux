// Authoritative screen of one pane, kept by the hub with the headless build of xterm.js.
// Clients that (re)attach get a serialized snapshot from here, then the live byte stream.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { Terminal } = require('../vendor/xterm/headless/lib-headless/xterm-headless.js');
const { SerializeAddon } = require('../vendor/xterm/addon-serialize/lib/addon-serialize.js');
const { Unicode11Addon } = require('../vendor/xterm/addon-unicode11/lib/addon-unicode11.js');

export const SCROLLBACK = 5000;

export class Screen {
  // onReply receives answers to terminal queries (cursor position, device attributes, ...).
  // Only the hub answers them, so the process gets exactly one reply however many clients watch.
  constructor(cols, rows, onReply) {
    this.term = new Terminal({ cols, rows, scrollback: SCROLLBACK, allowProposedApi: true });
    this.serializer = new SerializeAddon();
    this.term.loadAddon(this.serializer);
    this.term.loadAddon(new Unicode11Addon());
    this.term.unicode.activeVersion = '11';
    this.term.onData((data) => onReply(data));
  }

  write(data) { this.term.write(data); }

  // Resize in stream order: after every byte written so far has been parsed.
  resize(cols, rows) { this.term.write('', () => this.term.resize(cols, rows)); }

  // Calls fn({ data, cols, rows }) once every byte written so far has been parsed.
  // fn runs inside the parser callback, before any later chunk is parsed.
  snapshot(fn) {
    this.term.write('', () => fn({
      data: this.serializer.serialize({ scrollback: SCROLLBACK }),
      cols: this.term.cols,
      rows: this.term.rows,
    }));
  }

  dispose() { this.term.dispose(); }
}
