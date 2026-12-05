// Mac -> PC hand-off of a target's recon shortlist (stage 8). Strictly one way: the hub runs a
// read-only ssh command on the Mac (remote.js shortlistSshArgs: BatchMode, known hosts only, no
// stdin, no forwarding) that prints <macTargetsDir>/<target>/shortlist.json. Nothing is ever sent
// from the PC to the Mac. The bytes are checked (at most 2 MB, valid JSON) and written atomically
// to targets/<target>/recon/shortlist.json, and only when they changed.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn as nodeSpawn } from 'node:child_process';
import { shortlistSshArgs, findSsh, SHORTLIST_NO_FILE } from './remote.js';
import { redactText } from './redact.js';

export const SHORTLIST_MAX_BYTES = 2 * 1024 * 1024;

function firstLine(text) {
  const line = String(text || '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) || 'no details';
  return redactText(line).slice(0, 200);
}

// -> Promise<{ ok: true, bytes } | { ok: false, error, missing? }>
export function readMacShortlist({ mac, macTargetsDir, target, spawn = nodeSpawn, timeoutMs = 20_000, maxBytes = SHORTLIST_MAX_BYTES }) {
  let args;
  try { args = shortlistSshArgs(mac, macTargetsDir, target, maxBytes); } catch (err) { return Promise.resolve({ ok: false, error: err.message }); }
  return new Promise((resolve) => {
    let finished = false;
    let timer = null;
    const done = (r) => { if (finished) return; finished = true; clearTimeout(timer); resolve(r); };
    let child;
    try {
      child = spawn(findSsh(mac || {}), args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      done({ ok: false, error: `could not start ssh: ${err.message}` });
      return;
    }
    const chunks = [];
    let size = 0;
    let over = false;
    let errText = '';
    const stop = () => { try { child.kill(); } catch {} };
    timer = setTimeout(() => { stop(); done({ ok: false, error: 'the Mac did not answer in time' }); }, timeoutMs);
    timer.unref?.();
    child.stdout.on('data', (d) => {
      if (over) return;
      size += d.length;
      if (size > maxBytes) { over = true; chunks.length = 0; stop(); return; }
      chunks.push(d);
    });
    child.stderr.on('data', (d) => { if (errText.length < 4000) errText += d.toString('utf8'); });
    child.on('error', (err) => done({ ok: false, error: `could not start ssh: ${err.message}` }));
    child.on('close', (code) => {
      if (over) return done({ ok: false, error: `shortlist.json on the Mac is larger than ${maxBytes} bytes; refused` });
      if (code === SHORTLIST_NO_FILE) return done({ ok: false, missing: true, error: `no shortlist.json on the Mac for ${target} yet` });
      if (code === 255) return done({ ok: false, error: `ssh to the Mac failed: ${firstLine(errText)}` });
      if (code !== 0) return done({ ok: false, error: `reading shortlist.json on the Mac failed (exit ${code})` });
      return done({ ok: true, bytes: Buffer.concat(chunks) });
    });
  });
}

// How many entries a shortlist holds: an array's length, or the first array inside an object.
export function shortlistItems(obj) {
  if (Array.isArray(obj)) return obj.length;
  if (obj && typeof obj === 'object') {
    for (const v of Object.values(obj)) if (Array.isArray(v)) return v.length;
  }
  return null;
}

// Checks the bytes and writes them atomically (temp file + rename) unless they are unchanged.
// -> { ok: true, changed, items, bytes } | { ok: false, error }. Write errors throw.
export function saveShortlist(targetDir, bytes, { maxBytes = SHORTLIST_MAX_BYTES } = {}) {
  if (!Buffer.isBuffer(bytes)) return { ok: false, error: 'no data' };
  if (bytes.length > maxBytes) return { ok: false, error: `shortlist.json is larger than ${maxBytes} bytes; refused` };
  let obj;
  try { obj = JSON.parse(bytes.toString('utf8').replace(/^﻿/, '')); } catch {
    return { ok: false, error: 'shortlist.json on the Mac is not valid JSON; the PC copy was kept' };
  }
  const items = shortlistItems(obj);
  const dir = path.join(targetDir, 'recon');
  const file = path.join(dir, 'shortlist.json');
  let old = null;
  try { old = fs.readFileSync(file); } catch {}
  if (old && old.equals(bytes)) return { ok: true, changed: false, items, bytes: bytes.length };
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.shortlist.json.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, bytes, { flag: 'wx' });
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
    throw err;
  }
  return { ok: true, changed: true, items, bytes: bytes.length };
}

// Read on the Mac, then save on the PC. targetDir must be the target's existing PC folder.
export async function syncShortlist({ mac, macTargetsDir, targetDir, target, spawn, timeoutMs, maxBytes = SHORTLIST_MAX_BYTES }) {
  const r = await readMacShortlist({ mac, macTargetsDir, target, maxBytes, ...(spawn ? { spawn } : {}), ...(timeoutMs ? { timeoutMs } : {}) });
  if (!r.ok) return r;
  return saveShortlist(targetDir, r.bytes, { maxBytes });
}
