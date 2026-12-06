// Hosts (stage 12): the built-in local host `pc` (ConPTY on the PC) plus the remote ssh hosts of
// config.hosts[] ([MAC], [VM], [VPS], ...), or of the legacy config.mac block. Pure functions:
// normalise and validate the config, look hosts up, and build the browser-safe view.
//
// Connection details (target, port, identityFile, targetsDir, tunnel) stay on the hub. The browser
// only ever gets { id, label, color, kind } per host (publicHosts), pc first; interlock.js refuses
// any host object with more than that.
//
// Compatibility rule (README, "Hosts"):
//   - no hosts[]: config.mac (if set) becomes the host { id: 'mac', label: 'MAC', color: 'violet' }.
//   - hosts[] without an id 'mac' entry: config.mac is still added as that mac host (right after pc).
//   - hosts[] with an id 'mac' entry: that entry wins and config.mac is ignored (a warning is logged).
// The legacy config.mac block is carried over as it is and checked where it is used, as before
// (remote.js); hosts[] entries are checked here, strictly, and a bad entry stops the hub at start.
import { SAFE_TARGET, SAFE_CWD, SSH_BASE, hostSshOptions } from './remote.js';

export const LOCAL_HOST_ID = 'pc';
// Badge colours are names from this fixed palette, never a CSS value; the browser maps each name to
// a fixed class. pc keeps today's [PC] blue, a mac host today's [MAC] violet.
export const HOST_COLORS = Object.freeze(['amber', 'teal', 'blue', 'violet', 'rose', 'emerald']);
export const PC_COLOR = 'blue';
export const MAC_COLOR = 'violet';
export const HOST_ID = /^[a-z][a-z0-9-]{0,15}$/;
export const HOST_LABEL = /^[A-Z0-9-]{1,8}$/;
export const HOST_KINDS = Object.freeze(['local', 'remote']);
export const PUBLIC_HOST_KEYS = Object.freeze(['id', 'label', 'color', 'kind']);
export const CONFIG_HOST_KEYS = Object.freeze(['id', 'label', 'color', 'target', 'port', 'identityFile', 'tunnel', 'targetsDir']);
export const MAX_HOSTS = 16;

// An identity file is passed to ssh as one argv element after -i, never through a shell; still,
// no shell or quoting characters, no control characters and no leading dash are accepted.
const UNSAFE_PATH = /[\x00-\x1f\x7f"'`$;&|<>*?!%^(){}[\]]/;
export const safeIdentityFile = (s) => typeof s === 'string' && s.length > 0 && s.length <= 260 && !s.startsWith('-') && !UNSAFE_PATH.test(s);
// A remote folder (targetsDir): the SAFE_CWD rule of remote.js, and no `..` step.
export const safeRemoteDir = (s) => typeof s === 'string' && SAFE_CWD.test(s) && !s.split('/').includes('..');

const PC = Object.freeze({ id: LOCAL_HOST_ID, label: 'PC', color: PC_COLOR, kind: 'local' });
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const show = (v) => JSON.stringify(String(v).slice(0, 40));

// One hosts[] entry -> a host record (colour may still be missing). Throws with a clear message.
function checkEntry(e, i) {
  let where = `hosts[${i}]`;
  if (!isObj(e)) throw new Error(`${where} must be an object`);
  const extra = Object.keys(e).find((k) => !CONFIG_HOST_KEYS.includes(k));
  if (typeof e.id !== 'string' || !HOST_ID.test(e.id)) throw new Error(`${where}.id must be lower case letters, digits and - (start with a letter, at most 16)`);
  if (e.id === LOCAL_HOST_ID) throw new Error(`${where}.id "pc" is the built-in local host; pick another id`);
  where = `hosts[${e.id}]`;
  if (extra) throw new Error(`${where}.${extra} is not a host setting (use ${CONFIG_HOST_KEYS.join(', ')})`);
  const label = e.label === undefined ? e.id.toUpperCase() : e.label;
  if (typeof label !== 'string' || !HOST_LABEL.test(label)) throw new Error(`${where}.label must be 1-8 of A-Z 0-9 -`);
  if (label === 'PC') throw new Error(`${where}.label PC belongs to the built-in local host`);
  if (e.color !== undefined && !HOST_COLORS.includes(e.color)) throw new Error(`${where}.color must be one of ${HOST_COLORS.join(', ')}`);
  if (typeof e.target !== 'string' || !SAFE_TARGET.test(e.target)) throw new Error(`${where}.target must be an ssh host alias or user@host (letters, digits, . _ -)`);
  if (e.port !== undefined && (!Number.isInteger(e.port) || e.port < 1 || e.port > 65535)) throw new Error(`${where}.port must be a whole number 1..65535`);
  if (e.identityFile !== undefined && !safeIdentityFile(e.identityFile)) throw new Error(`${where}.identityFile must be a plain path (no quotes, shell characters or leading -)`);
  if (e.tunnel !== undefined && typeof e.tunnel !== 'boolean') throw new Error(`${where}.tunnel must be true or false`);
  if (e.tunnel === true && e.id !== 'mac') throw new Error(`${where}.tunnel: only the mac host may have the reverse tunnel`);
  if (e.targetsDir !== undefined && !safeRemoteDir(e.targetsDir)) throw new Error(`${where}.targetsDir must be ~, ~/... or /... (letters, digits, space . _ / -, no ..)`);
  const h = { id: e.id, label, kind: 'remote', target: e.target, tunnel: e.tunnel === true };
  if (e.color !== undefined) h.color = e.color;
  if (e.port !== undefined) h.port = e.port;
  if (e.identityFile !== undefined) h.identityFile = e.identityFile;
  if (e.targetsDir !== undefined) h.targetsDir = e.targetsDir;
  return h;
}

// The legacy config.mac block as the mac host: its ssh fields are copied as they are (remote.js
// checks them where they are used, exactly as before stage 12).
function legacyMac(mac, macTargetsDir) {
  const h = { id: 'mac', label: 'MAC', color: MAC_COLOR, kind: 'remote', legacy: true, tunnel: mac.tunnel === true };
  for (const k of ['target', 'port', 'identityFile', 'ssh']) if (mac[k] !== undefined) h[k] = mac[k];
  if (typeof macTargetsDir === 'string' && macTargetsDir !== '') h.targetsDir = macTargetsDir;
  return h;
}

// config -> { hosts: [pc, ...remote hosts] (frozen records), warnings: [string] }. Throws on a bad
// hosts[] entry, a duplicate id or label, or more than one tunnel.
export function normaliseHosts(config = {}) {
  const cfg = isObj(config) ? config : {};
  const warnings = [];
  const out = [];
  if (cfg.hosts !== undefined && cfg.hosts !== null) {
    if (!Array.isArray(cfg.hosts)) throw new Error('config.hosts must be a list of hosts');
    if (cfg.hosts.length > MAX_HOSTS) throw new Error(`config.hosts: at most ${MAX_HOSTS} hosts`);
    cfg.hosts.forEach((e, i) => out.push(checkEntry(e, i)));
  }
  if (isObj(cfg.mac)) {
    if (out.some((h) => h.id === 'mac')) warnings.push('config.mac is ignored: hosts[] has a "mac" entry, which wins');
    else out.unshift(legacyMac(cfg.mac, cfg.macTargetsDir));
  }
  const ids = new Set();
  const labels = new Set(['PC']);
  for (const h of out) {
    if (ids.has(h.id)) throw new Error(`hosts: id ${show(h.id)} is used twice`);
    if (labels.has(h.label)) throw new Error(`hosts: label ${show(h.label)} is used twice${h.label === 'MAC' ? ' (config.mac is the MAC host)' : ''}`);
    ids.add(h.id);
    labels.add(h.label);
  }
  if (out.filter((h) => h.tunnel).length > 1) throw new Error('hosts: only one host may have tunnel: true');
  // A host without a colour gets the first palette colour nobody uses yet (a mac host prefers
  // violet, today's [MAC] colour); with every colour taken the palette repeats.
  const used = new Set([PC_COLOR, ...out.map((h) => h.color).filter(Boolean)]);
  let spare = 0;
  for (const h of out) {
    if (h.color) continue;
    h.color = h.id === 'mac' && !used.has(MAC_COLOR) ? MAC_COLOR
      : HOST_COLORS.find((c) => !used.has(c)) || HOST_COLORS[spare++ % HOST_COLORS.length];
    used.add(h.color);
  }
  return { hosts: [PC, ...out.map((h) => Object.freeze(h))], warnings };
}

export function hostById(hosts, id) {
  if (typeof id !== 'string') return null;
  return hosts.find((h) => h.id === id) || null;
}

// Every defined host except the built-in local pc.
export const isRemoteHost = (hosts, id) => id !== LOCAL_HOST_ID && hostById(hosts, id) !== null;

// A host's label for messages and log lines ("VPS" in "[VPS] pane 4"). Without a host list (unit
// tests, a fake command context) or for an id the list lacks, the label is the id in upper case,
// which is what a hosts[] entry without a label gets anyway; anything else is "REMOTE".
export function hostLabel(hosts, id) {
  const h = Array.isArray(hosts) ? hostById(hosts, id) : null;
  if (h) return h.label;
  if (id === LOCAL_HOST_ID) return 'PC';
  return typeof id === 'string' && HOST_ID.test(id) ? id.toUpperCase().slice(0, 8) : 'REMOTE';
}

// What a browser may know about the hosts: id, label, colour name and kind, pc first. Nothing else.
export const publicHosts = (hosts) => hosts.map((h) => ({ id: h.id, label: h.label, color: h.color, kind: h.kind }));

// The host whose reverse tunnel the hub keeps up (the mac host with tunnel: true), or null.
export const tunnelHost = (hosts) => hosts.find((h) => h.kind === 'remote' && h.tunnel === true) || null;

// ssh options for a remote host: SSH_BASE unchanged and first, then -p / -i as separate argv
// elements, only after the target, port and identity file are checked.
export function hostSshArgs(host) {
  if (!host || host.kind !== 'remote') throw new Error('not a remote host');
  const where = host.legacy ? 'mac' : `hosts[${host.id}]`;
  if (typeof host.target !== 'string' || !SAFE_TARGET.test(host.target)) {
    throw new Error(`${where}.target must be an ssh host alias or user@host (letters, digits, . _ -)`);
  }
  if (!host.legacy && host.identityFile !== undefined && !safeIdentityFile(host.identityFile)) throw new Error(`${where}.identityFile must be a plain path`);
  return [...SSH_BASE, ...hostSshOptions(host, where)];
}

// Profiles whose host is not a defined host (a missing host means pc). -> [message]
export function profileHostProblems(profiles, hosts) {
  const out = [];
  for (const [name, p] of Object.entries(profiles || {})) {
    const host = isObj(p) && p.host !== undefined ? p.host : LOCAL_HOST_ID;
    if (!hostById(hosts, host)) out.push(`profile ${show(name)}: host ${show(host)} is not defined (pc, or an id from hosts[] / config.mac)`);
  }
  return out;
}

// The hosts of a config with the helpers bound to them (what startHub keeps).
export function hostRegistry(config) {
  const { hosts, warnings } = normaliseHosts(config);
  return Object.freeze({
    list: hosts,
    warnings,
    hostById: (id) => hostById(hosts, id),
    isRemoteHost: (id) => isRemoteHost(hosts, id),
    label: (id) => hostLabel(hosts, id),
    publicHosts: () => publicHosts(hosts),
    tunnelHost: () => tunnelHost(hosts),
  });
}
