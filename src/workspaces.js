// Runtime workspaces (stage 9): added and removed from the sidebar, kept in run/workspaces.json
// (never in config.json, so no personal folder ends up in the repo). At start the hub merges
// config.json's workspaces with this file; a name from config.json always wins.
import fs from 'node:fs';
import path from 'node:path';
import { SAFE_CWD } from './remote.js';
import { workspaceDir } from './gitdiff.js';
import { HOST_ID, LOCAL_HOST_ID, MAX_HOSTS, safeRemoteDir } from './hosts.js';

export const WS_NAME = /^[a-z0-9_-]{1,32}$/;
export const WS_TYPES = ['general', 'bugbounty'];
export const RUNTIME_FILE = 'workspaces.json';
const MAX_RUNTIME = 64;

// hostCwds (stage 12): a workspace's folder on each remote host, { <host id>: dir }. Each dir is
// SAFE_CWD-checked (~, ~/... or /..., no ..); pc is not a key (its folder is cwd). hostIds, when
// given, are the remote host ids the hub knows: any other key is refused. -> error text | null
export function checkHostCwds(hostCwds, hostIds) {
  if (hostCwds === undefined) return null;
  if (!hostCwds || typeof hostCwds !== 'object' || Array.isArray(hostCwds)) return 'hostCwds must be an object of host id -> folder';
  const entries = Object.entries(hostCwds);
  if (entries.length > MAX_HOSTS) return `hostCwds: at most ${MAX_HOSTS} hosts`;
  for (const [id, dir] of entries) {
    if (!HOST_ID.test(id) || id === LOCAL_HOST_ID) return `hostCwds: ${JSON.stringify(id.slice(0, 20))} is not a remote host id`;
    if (Array.isArray(hostIds) && !hostIds.includes(id)) return `hostCwds: host ${id} is not defined`;
    if (!safeRemoteDir(dir)) return `hostCwds.${id} must be ~, ~/... or /... (letters, digits, space . _ - /, no ..)`;
  }
  return null;
}

// A workspace's folder on remote host hostId: hostCwds[hostId], else (mac only) macCwd.
export function remoteCwd(ws, hostId) {
  const own = ws && ws.hostCwds && typeof ws.hostCwds === 'object' && Object.hasOwn(ws.hostCwds, hostId) ? ws.hostCwds[hostId] : undefined;
  if (own !== undefined) return own;
  return hostId === 'mac' && ws ? ws.macCwd : undefined;
}

// A PC folder as typed: absolute (C:\..., or / on a Unix hub) or ~ / ~\sub. No UNC or device
// paths (\\host\share, \\?\...), so checking it never reaches out to another machine.
export function checkPcCwd(cwd) {
  if (typeof cwd !== 'string' || cwd.trim() === '') return 'PC folder is required';
  const c = cwd.trim();
  if (/^[\\/]{2}/.test(c)) return 'network and device paths are not allowed';
  if (c.length > 1024 || /[\x00-\x1f\x7f"<>|*?]/.test(c) || c.slice(2).includes(':')) return 'PC folder holds characters a path cannot have';
  const abs = process.platform === 'win32' ? /^[A-Za-z]:[\\/]/.test(c) : c.startsWith('/');
  if (!(c === '~' || /^~[\\/]/.test(c) || abs)) return 'PC folder must be a full path (C:\\...) or ~';
  return null;
}

// Shape checks only (name, type, folders); existence is checked when a workspace is added.
export function checkShape(name, w, hostIds) {
  if (typeof name !== 'string' || !WS_NAME.test(name)) return 'name must be 1-32 of a-z 0-9 _ -';
  if (!w || typeof w !== 'object' || Array.isArray(w)) return 'workspace must be an object';
  if (!WS_TYPES.includes(w.type)) return 'type must be general or bugbounty';
  const pc = checkPcCwd(w.cwd);
  if (pc) return pc;
  if (w.macCwd !== undefined && (typeof w.macCwd !== 'string' || !SAFE_CWD.test(w.macCwd))) {
    return 'Mac folder must be ~, ~/... or /... (letters, digits, space . _ - /)';
  }
  return checkHostCwds(w.hostCwds, hostIds);
}

// Validates a new workspace from a client. hostIds: the remote host ids the hub knows (hostCwds
// may only name those). -> { ok: true, name, ws } | { ok: false, why }
export function checkNewWorkspace(input, existing, hostIds) {
  const i = input && typeof input === 'object' ? input : {};
  const name = typeof i.name === 'string' ? i.name.trim() : i.name;
  const ws = { type: i.type, cwd: typeof i.cwd === 'string' ? i.cwd.trim() : i.cwd };
  const mac = typeof i.macCwd === 'string' ? i.macCwd.trim() : i.macCwd;
  if (mac !== undefined && mac !== null && mac !== '') ws.macCwd = mac;
  if (i.hostCwds !== undefined && i.hostCwds !== null) {
    // Empty folders are left out; the rest is checked as it is (trimmed).
    if (typeof i.hostCwds !== 'object' || Array.isArray(i.hostCwds)) return { ok: false, why: 'hostCwds must be an object of host id -> folder' };
    const dirs = {};
    for (const [id, dir] of Object.entries(i.hostCwds)) {
      const d = typeof dir === 'string' ? dir.trim() : dir;
      if (d !== '' && d !== null && d !== undefined) dirs[id] = d;
    }
    if (Object.keys(dirs).length) ws.hostCwds = dirs;
  }
  const why = checkShape(name, ws, hostIds);
  if (why) return { ok: false, why };
  if (Object.hasOwn(existing, name)) return { ok: false, why: `workspace ${name} already exists` };
  if (Object.keys(existing).length >= MAX_RUNTIME + 32) return { ok: false, why: 'too many workspaces' };
  if (!workspaceDir(ws.cwd)) return { ok: false, why: 'PC folder does not exist' };
  return { ok: true, name, ws };
}

// Reads run/workspaces.json. Bad entries and names config.json already has are skipped (logged).
// hostIds as in checkNewWorkspace (an entry naming an unknown host is skipped too).
export function loadRuntime(runDir, configWs = {}, log = () => {}, hostIds) {
  let raw;
  try { raw = fs.readFileSync(path.join(runDir, RUNTIME_FILE), 'utf8'); } catch { return {}; }
  let data;
  try { data = JSON.parse(raw); } catch { log(`${RUNTIME_FILE} is not valid JSON; ignored`); return {}; }
  const out = {};
  const list = data && typeof data === 'object' && data.workspaces && typeof data.workspaces === 'object' ? data.workspaces : {};
  for (const [name, w] of Object.entries(list).slice(0, MAX_RUNTIME)) {
    const why = checkShape(name, w, hostIds);
    if (why) { log(`${RUNTIME_FILE}: skipped ${String(name).slice(0, 40)} (${why})`); continue; }
    if (Object.hasOwn(configWs, name)) { log(`${RUNTIME_FILE}: skipped ${name} (config.json has it)`); continue; }
    out[name] = { type: w.type, cwd: w.cwd, ...(w.macCwd !== undefined ? { macCwd: w.macCwd } : {}),
      ...(w.hostCwds !== undefined ? { hostCwds: { ...w.hostCwds } } : {}) };
  }
  return out;
}

// Writes run/workspaces.json whole (temp file, then rename).
export function saveRuntime(runDir, runtime) {
  fs.mkdirSync(runDir, { recursive: true });
  const file = path.join(runDir, RUNTIME_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, workspaces: runtime }, null, 2) + '\n');
  fs.renameSync(tmp, file);
}
