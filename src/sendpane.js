// Send-to-pane (stage 9): a selection or a few typed lines go from one pane to another
// ([PC] <-> [MAC]). Nothing runs unless the sender ticks Execute: without it no Enter is added and
// line breaks cannot submit a command either. Text bound for a [MAC] pane is checked with
// redact.js first; if it holds a secret the hub asks the sender before anything goes (one-way
// OPSEC: secrets stay on the PC unless the person says otherwise).
import { redactText } from './redact.js';
import { unmasked } from './interlock.js';
import { maskKeyBlocks } from './gitdiff.js';
import { syncTargets } from '../public/layout.js';

export const SEND_MAX = 16 * 1024;
const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';

// Control characters other than tab and line breaks are dropped (no Ctrl+C, no escape sequences).
export function cleanText(text) {
  return String(text).replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f\x80-\x9f]/g, '');
}

// True when a [MAC] target would receive something redact.js masks, or a private key.
export function needsWarning(text, host) {
  return host === 'mac' && unmasked(text);
}

export function maskForMac(text) {
  return redactText(maskKeyBlocks(text));
}

// Synchronize-panes (stage 11): the panes a send aimed at pane `id` reaches, as [{ id, host }].
// The aimed pane first (the caller has checked it); while its window is synchronized, every other
// live pane of the window too (exited and reconnecting panes are skipped). infoOf(id) -> info | null.
export function sendTargets(layout, id, infoOf) {
  const out = [];
  for (const p of syncTargets(layout, id)) {
    const info = infoOf(p);
    if (p !== id && (!info || info.state === 'exited' || info.state === 'reconnecting')) continue;
    out.push({ id: p, host: info ? info.host : undefined });
  }
  return out;
}

// The [MAC] panes among `targets` that would get text redact.js masks.
export function secretMacPanes(targets, text) {
  return targets.filter((t) => needsWarning(text, t.host)).map((t) => t.id);
}

// "[MAC] pane 3" / "[MAC] panes 3, 5", for messages and log lines.
export function macPanesText(ids) {
  return ids.length === 1 ? `[MAC] pane ${ids[0]}` : `[MAC] panes ${ids.join(', ')}`;
}

// The bytes written to the target pane.
//   execute: lines are entered one by one and the last one gets an Enter too.
//   otherwise: with bracketed paste on, the text is pasted as one block and waits at the prompt;
//   without it, line breaks become spaces so no line can run by itself.
export function sendBytes(text, { execute = false, bracketed = false } = {}) {
  const t = cleanText(text);
  if (execute) return `${t.replace(/\n+$/, '').replace(/\n/g, '\r')}\r`;
  if (!t.includes('\n')) return t;
  if (bracketed) return `${PASTE_START}${t.replace(/\n$/, '').replace(/\n/g, '\r')}${PASTE_END}`;
  return t.replace(/\n+$/, '').replace(/\n/g, ' ');
}
