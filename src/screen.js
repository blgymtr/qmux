// Authoritative screen of one pane, kept by the hub with the headless build of xterm.js.
// Clients that (re)attach get a serialized snapshot from here, then the live byte stream.
import { createRequire } from 'node:module';
import os from 'node:os';
import { dropScrollback } from '../public/ui.js';

const require = createRequire(import.meta.url);
const { Terminal } = require('../vendor/xterm/headless/lib-headless/xterm-headless.js');
const { SerializeAddon } = require('../vendor/xterm/addon-serialize/lib/addon-serialize.js');
const { Unicode11Addon } = require('../vendor/xterm/addon-unicode11/lib/addon-unicode11.js');

export const SCROLLBACK = 5000;

// Every pane on a Windows hub runs inside ConPTY (an ssh client for a Mac pane included). ConPTY repaints
// its own view from the top after a resize, so a terminal that grows must not pull scrollback lines into
// the view: they would be overwritten and lost. xterm.js handles this when told about the Windows PTY.
export function windowsPtyInfo(platform = process.platform, release = os.release()) {
  if (platform !== 'win32') return null;
  const build = Number(String(release).split('.')[2]);
  return Number.isInteger(build) && build > 0 ? { backend: 'conpty', buildNumber: build } : { backend: 'conpty' };
}

export class Screen {
  // onReply receives answers to terminal queries (cursor position, device attributes, ...).
  // Only the hub answers them, so the process gets exactly one reply however many clients watch.
  constructor(cols, rows, onReply, { windowsPty = windowsPtyInfo() } = {}) {
    this.term = new Terminal({ cols, rows, scrollback: SCROLLBACK, allowProposedApi: true, ...(windowsPty ? { windowsPty } : {}) });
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

  // Calls fn(text) with the last maxLines lines (screen plus recent scrollback) as plain text,
  // once every byte written so far has been parsed. Wrapped rows are joined into one line and
  // trailing blank lines are dropped. No colours, no escape sequences.
  plainText(maxLines, fn) {
    this.term.write('', () => {
      const buf = this.term.buffer.active;
      const end = buf.length;
      const out = [];
      for (let i = Math.max(0, end - Math.max(1, maxLines | 0)); i < end; i++) {
        const line = buf.getLine(i);
        if (!line) continue;
        const next = buf.getLine(i + 1);
        const s = line.translateToString(!(next && next.isWrapped));
        if (line.isWrapped && out.length) out[out.length - 1] += s; else out.push(s);
      }
      while (out.length && !out[out.length - 1].trim()) out.pop();
      fn(out.join('\n'));
    });
  }

  // clear-history (stage 14): drops the scrollback (up to SCROLLBACK lines above the visible screen,
  // normal and alternate buffer) once every byte written so far has been parsed, so later snapshots,
  // capture-pane and find-window no longer hold the old lines. The visible screen stays, like tmux's
  // clear-history; the page drops its copy with the same helper (public/ui.js dropScrollback).
  // done() runs right after, before any later chunk is parsed.
  clearHistory(done) {
    this.term.write('', () => {
      dropScrollback(this.term);
      if (done) done();
    });
  }

  // True while the program in the pane has bracketed paste on (CSI ? 2004 h), as parsed so far.
  bracketedPaste() { return Boolean(this.term.modes && this.term.modes.bracketedPasteMode); }

  dispose() { this.term.dispose(); }
}
