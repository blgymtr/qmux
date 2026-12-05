// Git Diff tab (stage 9): read-only `git status` and `git diff` in a general workspace's PC folder.
// git runs with execFile (no shell), optional locks off (status never rewrites the index), and
// with every repo setting that could start another program switched off (fsmonitor, external
// diff, textconv). Only relative file names, the branch name and masked diff text leave here.
import { execFile as nodeExecFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactText, MASK } from './redact.js';

export const MAX_FILES = 500;
export const MAX_DIFF_BYTES = 256 * 1024;
const TIMEOUT_MS = 10_000;
const GIT_SAFE = ['-c', 'core.fsmonitor=false', '-c', 'core.quotepath=off', '-c', 'diff.external=', '-c', 'color.ui=false'];

// Files whose content never leaves the hub, whatever the diff says: credentials and keys.
const SECRET_FILE = /(^|\/)(\.env(\..*)?|tokens\.json|headers\.json|cookies?\.(json|txt)|credentials?(\.[^/]*)?|secrets?(\.[^/]*)?|id_(rsa|dsa|ecdsa|ed25519)[^/]*|[^/]*\.(pem|key|p12|pfx|keystore|jks|kdbx))$/i;
export function isSecretFile(rel) { return SECRET_FILE.test(String(rel)); }

// The PC folder of a workspace, or null when it is missing. '~' and '~\...' are the home folder.
export function workspaceDir(cwd) {
  if (typeof cwd !== 'string' || cwd === '') return null;
  const dir = cwd === '~' ? os.homedir() : /^~[\\/]/.test(cwd) ? path.join(os.homedir(), cwd.slice(2)) : cwd;
  try { return fs.statSync(dir).isDirectory() ? dir : null; } catch { return null; }
}

function runGit(execFile, cwd, args) {
  return new Promise((resolve) => {
    execFile('git', [...GIT_SAFE, ...args], {
      cwd, windowsHide: true, timeout: TIMEOUT_MS, maxBuffer: 8 * MAX_DIFF_BYTES, encoding: 'utf8',
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', LC_ALL: 'C' },
    }, (err, stdout, stderr) => resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') }));
  });
}

function gitError(r) {
  if (r.err && r.err.code === 'ENOENT') return 'git is not installed or not on PATH';
  if (r.err && r.err.killed) return 'git took too long';
  if (/not a git repository/i.test(r.stderr)) return null; // the caller's "not a repo" case
  if (/dubious ownership/i.test(r.stderr)) return 'git refuses this folder (dubious ownership; see git config safe.directory)';
  return `git failed (${r.err && r.err.code !== undefined ? `exit ${r.err.code}` : 'error'})`;
}

const cleanName = (s) => redactText(String(s).replace(/[\x00-\x1f\x7f]/g, '?')).slice(0, 400);

// `git status --porcelain=v1 -b -z` -> { branch, files: [{ file, x, y, from? }], truncated }.
export function parseStatus(out) {
  const parts = String(out).split('\0');
  let branch = null;
  const files = [];
  let truncated = false;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (!p) continue;
    if (p.startsWith('## ')) {
      const head = p.slice(3);
      const m = /^No commits yet on (.+)$/.exec(head) || /^Initial commit on (.+)$/.exec(head);
      branch = m ? m[1] : head.startsWith('HEAD (no branch)') ? 'HEAD (detached)' : head.split('...')[0].split(' ')[0];
      continue;
    }
    if (p.length < 4 || p[2] !== ' ') continue;
    const x = p[0], y = p[1];
    // raw is the name git gave (for the pathspec); it never leaves the hub (publicStatus drops it).
    const entry = { file: cleanName(p.slice(3)), x, y, raw: p.slice(3) };
    if (x === 'R' || x === 'C') { const from = parts[++i]; if (from) entry.from = cleanName(from); }
    if (files.length >= MAX_FILES) { truncated = true; continue; }
    files.push(entry);
  }
  return { branch: branch === null ? null : cleanName(branch).slice(0, 200), files, truncated };
}

// Masks private key blocks, which redact.js leaves alone, line by line (diff prefixes kept).
export function maskKeyBlocks(text) {
  let inKey = false;
  return String(text).split('\n').map((line) => {
    if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(line)) { inKey = true; return line.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----.*/, `${MASK} (private key)`); }
    if (inKey) {
      if (/-----END [A-Z ]*PRIVATE KEY-----/.test(line)) inKey = false;
      return line.slice(0, 1) + MASK;
    }
    return line;
  }).join('\n');
}

export function maskDiff(text) {
  return redactText(maskKeyBlocks(String(text).replace(/\r(?=\n)/g, '')));
}

// -> { ok: true, repo: false } | { ok: true, repo: true, branch, files, truncated } | { ok: false, error }
export async function gitStatus(cwd, { execFile = nodeExecFile } = {}) {
  const r = await runGit(execFile, cwd, ['status', '--porcelain=v1', '-b', '-z', '--untracked-files=normal']);
  if (r.err) {
    const why = gitError(r);
    return why === null ? { ok: true, repo: false } : { ok: false, error: why };
  }
  return { ok: true, repo: true, ...parseStatus(r.stdout) };
}

// What the client sees of a status: relative names, two status letters, the branch.
export function publicStatus(st) {
  if (!st.ok || !st.repo) return st;
  return { ok: true, repo: true, branch: st.branch, truncated: st.truncated,
    files: st.files.map((f) => ({ file: f.file, x: f.x, y: f.y, ...(f.from ? { from: f.from } : {}) })) };
}

// Staged and unstaged changes of one file named in the status list, masked.
// -> { ok: true, file, diff, truncated, note? } | { ok: false, error }
export async function gitDiff(cwd, file, { execFile = nodeExecFile } = {}) {
  const st = await gitStatus(cwd, { execFile });
  if (!st.ok) return st;
  if (!st.repo) return { ok: false, error: 'not a git repository' };
  const entry = st.files.find((f) => f.file === file);
  if (!entry) return { ok: false, error: 'file is not in the change list; refresh' };
  if (isSecretFile(entry.file)) return { ok: true, file: entry.file, diff: '', truncated: false, note: 'secret file: its diff stays on the PC' };
  if (entry.x === '?') return { ok: true, file: entry.file, diff: '', truncated: false, note: 'untracked file: no diff until it is added' };
  const spec = `:(top,literal)${entry.raw}`;
  const base = ['--no-pager', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '-M'];
  const staged = await runGit(execFile, cwd, [...base, '--cached', '--', spec]);
  const work = await runGit(execFile, cwd, [...base, '--', spec]);
  for (const r of [staged, work]) if (r.err) return { ok: false, error: gitError(r) || 'not a git repository' };
  let text = '';
  if (staged.stdout) text += `# staged\n${staged.stdout}`;
  if (work.stdout) text += `${text ? '\n' : ''}# not staged\n${work.stdout}`;
  let truncated = false;
  if (Buffer.byteLength(text) > MAX_DIFF_BYTES) { text = Buffer.from(text).subarray(0, MAX_DIFF_BYTES).toString('utf8'); truncated = true; }
  return { ok: true, file: entry.file, diff: maskDiff(text), truncated, ...(text ? {} : { note: 'no textual changes (mode or binary only)' }) };
}
