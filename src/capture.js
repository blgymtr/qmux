// Pane capture (stage 8, Ctrl+Shift+S): the hub's own plain-text copy of a pane (screen plus
// recent scrollback, from the headless emulator) written to disk, always redacted.
//   bugbounty pane with a target -> targets/<target>/findings/evidence/pane-<time>-<id>.txt
//   anything else                -> <run dir>/snapshots/pane-<time>-<id>.txt
// The client gets a relative name only, never the full local path.
import fs from 'node:fs';
import path from 'node:path';
import { redactText } from './redact.js';

export const CAPTURE_LINES = 2000;

export function captureName(id, now = new Date()) {
  return `pane-${now.toISOString().replace(/[:.]/g, '-')}-${Number(id) | 0}.txt`;
}

// The file body: a short header, then the pane text. Everything goes through redactText.
export function captureBody({ info, target, text, now = new Date() }) {
  const head = [
    '# qmux pane capture (redacted)',
    `# time: ${now.toISOString()}`,
    `# pane: ${info.id} [${info.host === 'mac' ? 'MAC' : 'PC'}] ${info.title} - ${info.profile} in ${info.workspace} (${info.workspaceType})`,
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
