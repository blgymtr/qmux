// Paste buffers (stage 11): tmux's buffer stack, in the hub's memory only. Never written to disk,
// never sent to a browser unmasked: the list carries names, sizes and a masked first line, and
// show-buffer answers through the command engine's redaction. The raw text stays here for pastes.
//
// Automatic buffers (copy mode, set-buffer without -b) are named buffer0, buffer1, ... from a rising
// counter, so a name keeps pointing at the same text; the list runs newest first. At most BUFFER_MAX
// buffers: the oldest automatic one goes first. Each holds at most BUFFER_BYTES of UTF-8.
import { redactText } from './redact.js';
import { maskKeyBlocks } from './gitdiff.js';
import { unmasked, plainBufferName, BUFFER_NAME } from './interlock.js';
import { cleanText, needsWarning, maskForMac, sendBytes } from './sendpane.js';

export const BUFFER_MAX = 20;
export const BUFFER_BYTES = 64 * 1024;
export const PREVIEW_CHARS = 80;
export { BUFFER_NAME };

export class BufferError extends Error {}
const fail = (msg) => { throw new BufferError(msg); };

export function checkBufferName(name) {
  if (typeof name !== 'string' || !BUFFER_NAME.test(name)) fail(`bad buffer name: ${String(name).slice(0, 40)} (1-32 of A-Z a-z 0-9 _ . -)`);
  if (!plainBufferName(name)) fail('bad buffer name: it looks like a secret (redact.js)');
  return name;
}

// The masked first non-blank line, at most PREVIEW_CHARS long. Masked as a whole first, so a
// private key or a secret split over lines never shows.
export function bufferPreview(text) {
  const masked = redactText(maskKeyBlocks(text));
  let first = (masked.split('\n').find((l) => l.trim()) || '').replace(/\t/g, ' ').trim();
  if (first.length > PREVIEW_CHARS) first = `${first.slice(0, PREVIEW_CHARS - 3)}...`;
  first = redactText(first);
  return unmasked(first) ? '[hidden]' : first;
}

export class BufferRing {
  constructor({ max = BUFFER_MAX, onChange = () => {} } = {}) {
    this.max = max;
    this.items = []; // newest first: { name, auto, text, size, lines, preview }
    this.next = 0;
    this.onChange = onChange;
  }

  get size() { return this.items.length; }

  // A buffer by name, or the newest one without a name. null when there is none.
  get(name) {
    if (name === undefined) return this.items[0] || null;
    return this.items.find((e) => e.name === name) || null;
  }

  // Stores text (control characters dropped, \r\n -> \n). name: a buffer to create or replace;
  // append: add to that buffer (or the newest). -> { name, size }. Throws BufferError.
  set(text, { name, append = false } = {}) {
    if (name !== undefined) checkBufferName(name);
    if (typeof text !== 'string') fail('buffer text must be a string');
    let t = cleanText(text);
    const old = append || name !== undefined ? this.get(name) : null;
    if (append && old) t = old.text + t;
    if (!t) fail('nothing to store (the text is empty)');
    const size = Buffer.byteLength(t, 'utf8');
    if (size > BUFFER_BYTES) fail(`too big: ${size} bytes (a paste buffer holds at most ${BUFFER_BYTES / 1024} kB)`);
    // The same text copied twice in a row stays one buffer.
    if (!old && name === undefined && this.items[0] && this.items[0].auto && this.items[0].text === t) {
      return { name: this.items[0].name, size };
    }
    let entryName = old ? old.name : name;
    if (entryName === undefined) {
      while (this.get(`buffer${this.next}`)) this.next++;
      entryName = `buffer${this.next++}`;
    }
    const entry = { name: entryName, auto: old ? old.auto : name === undefined, text: t, size, lines: t.replace(/\n$/, '').split('\n').length, preview: bufferPreview(t) };
    this.items = [entry, ...this.items.filter((e) => e !== old)];
    while (this.items.length > this.max) {
      let i = -1;
      for (let k = this.items.length - 1; k > 0; k--) if (this.items[k].auto) { i = k; break; }
      this.items.splice(i < 0 ? this.items.length - 1 : i, 1);
    }
    this.onChange();
    return { name: entryName, size };
  }

  delete(name) {
    const e = this.get(name);
    if (!e) return false;
    this.items = this.items.filter((x) => x !== e);
    this.onChange();
    return true;
  }

  // What a browser may see: no text, a masked first line only.
  publicList() {
    return this.items.map(({ name, size, lines, preview }) => ({ name, size, lines, preview }));
  }
}

// What a paste would write, by the remote secret rule of send-to-pane / send-keys: a buffer that
// redact.js would mask needs mode 'masked' or 'raw' for a pane on any remote host ([MAC], [VM],
// [VPS], ...; every host but the local pc).
// -> { ok: true, name, bytes, chars, raw } | { ok: false, warn: 'secret', name } | { ok: false, error }
export function pastePlan(ring, { name, host, mode, bracketed = false }) {
  const e = ring.get(name);
  if (!e) return { ok: false, error: name === undefined ? 'no paste buffers' : plainBufferName(name) ? `no buffer ${name}` : 'no such buffer' };
  let text = e.text;
  let raw = false;
  if (needsWarning(text, host)) {
    if (mode === 'masked') text = maskForMac(text);
    else if (mode === 'raw') raw = true;
    else return { ok: false, warn: 'secret', name: e.name };
  }
  return { ok: true, name: e.name, bytes: sendBytes(text, { bracketed }), chars: text.length, raw };
}
