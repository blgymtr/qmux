// Send-to-pane (stage 9): a selection or a few typed lines go from one pane to another
// ([PC] <-> [MAC], [VM], [VPS], ...). Nothing runs unless the sender ticks Execute: without it no
// Enter is added and line breaks cannot submit a command either. Text bound for a remote pane (any
// host but the built-in local pc, stage 12) is checked with redact.js first; if it holds a secret
// the hub asks the sender before anything goes (one-way OPSEC: secrets stay on the PC unless the
// person says otherwise).
import { redactText } from './redact.js';
import { unmasked } from './interlock.js';
import { maskKeyBlocks } from './gitdiff.js';
import { LOCAL_HOST_ID, hostLabel } from './hosts.js';
import { syncTargets } from '../public/layout.js';

export const SEND_MAX = 16 * 1024;
const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';

// Control characters other than tab and line breaks are dropped (no Ctrl+C, no escape sequences).
export function cleanText(text) {
  return String(text).replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f\x80-\x9f]/g, '');
}

// The remote secret rule applies to every pane whose host is not the built-in local pc. A pane's
// host is always a defined host id; anything that is not exactly 'pc' counts as remote (safe side).
export const remoteHostId = (host) => host !== LOCAL_HOST_ID;

// True when a remote target would receive something redact.js masks, or a private key.
export function needsWarning(text, host) {
  return remoteHostId(host) && unmasked(text);
}

// What "Send masked" writes into a remote pane.
export function maskForRemote(text) {
  return redactText(maskKeyBlocks(text));
}
export const maskForMac = maskForRemote; // the stage 9 name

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

// The remote panes among `targets` that would get text redact.js masks, as [{ id, host }].
export function secretRemotePanes(targets, text) {
  return targets.filter((t) => needsWarning(text, t.host)).map((t) => ({ id: t.id, host: t.host }));
}

// The same as pane ids only (the stage 11 name; any remote host counts since stage 12).
export function secretMacPanes(targets, text) {
  return secretRemotePanes(targets, text).map((t) => t.id);
}

// "[VPS] pane 4" / "[MAC] panes 3, 5" / "[MAC] pane 3, [VPS] pane 4", for messages and log lines.
// list: [{ id, host }]; labelOf(host id) -> label (hosts.js hostLabel without a list by default).
export function remotePanesText(list, labelOf = (h) => hostLabel(null, h)) {
  const groups = new Map();
  for (const t of list) {
    const label = labelOf(t.host);
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(t.id);
  }
  return [...groups].map(([label, ids]) => `[${label}] ${ids.length === 1 ? 'pane' : 'panes'} ${ids.join(', ')}`).join(', ');
}

// What a `sent` reply carries about them: [{ pane, label }] (labels only, never a host detail).
export const remoteList = (list, labelOf = (h) => hostLabel(null, h)) => list.map((t) => ({ pane: t.id, label: labelOf(t.host) }));

// "[MAC] pane 3" / "[MAC] panes 3, 5" (stage 9 / 11; kept for callers that only know Mac ids).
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
