// Pane capture (stage 8, Ctrl+Shift+S): the hub's own plain-text copy of a pane (screen plus
// recent scrollback, from the headless emulator) written to disk, always redacted.
//   bugbounty pane with a target -> targets/<target>/findings/evidence/pane-<time>-<id>.txt
//   anything else                -> <run dir>/snapshots/pane-<time>-<id>.txt
// The client gets a relative name only, never the full local path.
import fs from 'node:fs';
import path from 'node:path';
import { redactText, MASK } from './redact.js';
import { maskKeyBlocks } from './gitdiff.js';
import { hostLabel } from './hosts.js';

export const CAPTURE_LINES = 2000;

// choose-tree preview (stage 11): a pane's current screen as masked plain text, at most 8 kB.
export const PREVIEW_MAX = 8 * 1024;
export const PREVIEW_CONTEXT = 100; // lines above the screen read along, to spot a key block that began there
export const PREVIEW_GAP_MS = 150;  // one preview per client at most this often
const KEY_END = /-----END [A-Z ]*PRIVATE KEY-----/;
const KEY_DATA = /^[A-Za-z0-9+/=]{16,}$/;

// maskKeyBlocks, plus an END marker whose BEGIN line is not in the text: it and the key-data
// lines right above it are masked too.
export function maskKeyText(text) {
  const lines = maskKeyBlocks(String(text)).split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (!KEY_END.test(lines[i])) continue;
    lines[i] = `${MASK} (private key)`;
    for (let j = i - 1; j >= 0 && KEY_DATA.test(lines[j].trim()); j--) lines[j] = MASK;
  }
  return lines.join('\n');
}

// screen: the pane's screen (panes.plainText with its row count); context: the same read with
// PREVIEW_CONTEXT more lines above, taken at the same moment. The context is masked as a whole
// (private keys, then redactText), then only the screen's lines are kept and the size is capped
// (keeping the bottom, at a line start where possible). Masking comes first, so no cut can split a
// secret into a piece the masks would miss.
export function previewText(screen, context = screen, max = PREVIEW_MAX) {
  const s = String(screen ?? '');
  if (!s.trim()) return '';
  const n = s.split('\n').length;
  let out = redactText(maskKeyText(String(context ?? s))).split('\n').slice(-n).join('\n');
  if (out.length > max) {
    out = out.slice(-max);
    const nl = out.indexOf('\n');
    if (nl >= 0) out = out.slice(nl + 1);
  }
  return out;
}

export function captureName(id, now = new Date()) {
  return `pane-${now.toISOString().replace(/[:.]/g, '-')}-${Number(id) | 0}.txt`;
}

// The file body: a short header, then the pane text. Everything goes through redactText.
// label: the pane's host label (stage 12, from the hub's host list); without it the host id in
// upper case, which is the default label of a hosts[] entry.
export function captureBody({ info, target, text, label, now = new Date() }) {
  const head = [
    '# qmux pane capture (redacted)',
    `# time: ${now.toISOString()}`,
    `# pane: ${info.id} [${label || hostLabel(null, info.host)}] ${info.title} - ${info.profile} in ${info.workspace} (${info.workspaceType})`,
    `# target: ${target || '-'}`,
    '',
  ];
  return redactText(`${head.join('\n')}\n${String(text)}\n`);
}

// dest = { dir, rel }. Writes a new file (never overwrites) and returns its relative name.
export function writeCapture(dest, info, body, now = new Date()) {
  fs.mkdirSync(dest.dir, { recursive: true });
  const name = captureName(info.id, now);
  fs.writeFileSync(path.join(dest.dir, name), body, { flag: 'wx' });
  return `${dest.rel}/${name}`;
}
