// Targets for the scope bar: reads cyber-base's targets/<name>/ folders (scope.txt and rules.md
// only -- headers.json and other secrets are never opened) with the same rules as cyber-base's
// interlock.js: target name check, automated-tooling ban and the RPS limit (limit - 1, default 1).
import fs from 'node:fs';
import path from 'node:path';
import { builtinScope } from './scope.js';

export const DEFAULT_CYBER_BASE = 'E:/bugbounty';

const MAC_DIR_RES = [/^~(\/[A-Za-z0-9._-]+)+$/, /^(\/[A-Za-z0-9._-]+)+$/];

function nonEmpty(v) {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : null;
}

// env > config > default for the cyber-base root and its targets folder.
export function resolveDirs(config = {}, env = process.env) {
  const cfg = config || {};
  const e = env || {};
  const cyberBaseDir = nonEmpty(e.QMUX_CYBER_BASE) || nonEmpty(cfg.cyberBaseDir) || DEFAULT_CYBER_BASE;
  const targetsDir = nonEmpty(e.QMUX_TARGETS_DIR) || nonEmpty(cfg.targetsDir) || path.join(cyberBaseDir, 'targets');
  const macTargetsDir = cfg.macTargetsDir || '~/bugbounty-recon';
  if (typeof macTargetsDir !== 'string' || !MAC_DIR_RES.some((re) => re.test(macTargetsDir))) {
    throw new Error(`unsafe macTargetsDir: ${JSON.stringify(String(macTargetsDir).slice(0, 80))}`);
  }
  return { cyberBaseDir, targetsDir, macTargetsDir };
}

// Same rule as interlock.js: letters, digits, dots and dashes, no '..'.
export function isTargetName(name) {
  return typeof name === 'string' && /^[a-z0-9][a-z0-9.\-]{0,253}$/i.test(name) && !name.includes('..');
}

function isFile(file) {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

function isRealDir(dir) {
  try {
    const st = fs.lstatSync(dir);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch { return false; }
}

export function listTargets(targetsDir) {
  let entries;
  try { entries = fs.readdirSync(targetsDir, { withFileTypes: true }); } catch { return []; }
  return entries
    .filter((d) => d.isDirectory() && !d.isSymbolicLink() && isTargetName(d.name))
    .map((d) => ({
      name: d.name,
      hasScope: isFile(path.join(targetsDir, d.name, 'scope.txt')),
      hasRules: isFile(path.join(targetsDir, d.name, 'rules.md')),
    }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

// rules.md -> limits, exactly like interlock.js (raw = file text, or null when there is no file).
export function parseRules(raw) {
  const rules = { hasRules: false, automatedAllowed: true, limit: null, maxRPS: 1 };
  if (raw == null) return rules;
  const text = String(raw);
  rules.hasRules = true;
  if (/automated tooling[^\n]*not allowed|manual[ -]only/.test(text.toLowerCase())) rules.automatedAllowed = false;
  const m = text.match(/(\d+)\s*requests?\s*\/\s*sec/i);
  if (m) {
    rules.limit = parseInt(m[1], 10);
    rules.maxRPS = Math.max(1, rules.limit - 1); // self-throttle below the limit
  }
  return rules;
}

function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

function sizeOf(x) {
  if (!x) return 0;
  if (typeof x.size === 'number') return x.size;
  if (Array.isArray(x)) return x.length;
  return 0;
}

function pathCount(pathOnly) {
  let n = 0;
  if (pathOnly && typeof pathOnly.values === 'function') for (const list of pathOnly.values()) n += sizeOf(list);
  return n;
}

export function readTarget(targetsDir, name, scopeLib = builtinScope) {
  if (!isTargetName(name)) return null;
  const dir = path.join(targetsDir, name);
  if (!isRealDir(dir)) return null;
  const scopeFile = path.join(dir, 'scope.txt');
  const rulesFile = path.join(dir, 'rules.md');
  const hasScope = isFile(scopeFile);
  const rulesRaw = isFile(rulesFile) ? readText(rulesFile) : null;
  const s = hasScope ? scopeLib.readScopeFile(scopeFile) : null;
  const scope = s
    ? {
      hosts: sizeOf(s.hosts),
      wildcards: sizeOf(s.wildcards),
      outOfScope: sizeOf(s.outHosts) + sizeOf(s.outWildcards),
      pathOnly: pathCount(s.pathOnly),
      ignored: s.ignored || 0,
    }
    : { hosts: 0, wildcards: 0, outOfScope: 0, pathOnly: 0, ignored: 0 };
  return { name, dir, hasScope, hasRules: rulesRaw != null, scope, rules: parseRules(rulesRaw) };
}

// Is a whole host in scope for this target? -> { ok, via } | { ok:false, why }
export function checkTargetHost(targetsDir, name, host, scopeLib = builtinScope) {
  const missing = { ok: false, why: `scope.txt missing for ${String(name).slice(0, 80)}` };
  if (!isTargetName(name)) return missing;
  const scopeFile = path.join(targetsDir, name, 'scope.txt');
  if (!isFile(scopeFile)) return missing;
  const scope = scopeLib.readScopeFile(scopeFile);
  if (!scope) return missing;
  return scopeLib.checkHost(scope, String(host == null ? '' : host).slice(0, 300));
}

// Environment for panes started under a target.
export function targetEnv(info) {
  return { QMUX_TARGET: info.name, QMUX_MAX_RPS: String(info.rules.maxRPS) };
}

// One line about the limits, for tooltips.
export function rulesNotes(rules) {
  if (!rules || !rules.hasRules) return 'no rules.md: 1 RPS default, automated tooling not forbidden';
  const rps = rules.limit
    ? `rules.md allows ${rules.limit}/s; tools throttle to ${rules.maxRPS}/s`
    : `no limit in rules.md: ${rules.maxRPS} RPS default`;
  return rules.automatedAllowed ? rps : `${rps}; automated tooling forbidden`;
}

// What a browser may see of a target: names and numbers only. No folder paths, and of the
// rules only automatedAllowed, maxRPS and notes (see interlock.js).
export function publicTarget(info) {
  if (!info) return null;
  const s = info.scope || {};
  return {
    name: info.name,
    hasScope: Boolean(info.hasScope),
    hasRules: Boolean(info.hasRules),
    scope: { hosts: s.hosts | 0, wildcards: s.wildcards | 0, outOfScope: s.outOfScope | 0, pathOnly: s.pathOnly | 0, ignored: s.ignored | 0 },
    rules: { automatedAllowed: info.rules.automatedAllowed !== false, maxRPS: info.rules.maxRPS, notes: rulesNotes(info.rules) },
  };
}

export function publicTargetList(list) {
  return (list || []).map((t) => ({ name: t.name, hasScope: Boolean(t.hasScope), hasRules: Boolean(t.hasRules) }));
}
