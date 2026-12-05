// Scope rules for targets/<name>/scope.txt. The source of truth is cyber-base's
// app/lib/scope.js (CommonJS); loadScopeLib() uses it when present and falls back to the
// faithful ESM port below (same regexes, same Set/Map shapes, same messages) otherwise.
//
// One entry per line; only the FIRST token counts, anything after whitespace is a free-text note:
//   app.example.com            exact host, whole host in scope
//   *.example.com              wildcard: example.com and every subdomain
//   https://example.com/docs   path-limited: only that path -> host-wide active scanning is refused
//   !status.example.com        explicitly OUT of scope (beats wildcards); !*.dev.example.com for a subtree
//   # comment                  ignored, like every line whose first token is not a host name / IPv4
// A host that is not covered by an entry is OUT of scope.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const TLD = '(?:[a-z]{2,63}|xn--[a-z0-9](?:[a-z0-9-]{0,57}[a-z0-9])?)';
const HOST_RE = new RegExp('^(?:\\*\\.)?(?:' + LABEL + '\\.)+' + TLD + '$');
const OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
const IPV4_RE = new RegExp('^' + OCTET + '(?:\\.' + OCTET + '){3}$');
const BOM_RE = new RegExp('^' + String.fromCharCode(0xfeff)); // byte order mark (kept ASCII-only)

function normHost(h) {
  return String(h == null ? '' : h).trim().toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, '') // scheme
    .replace(/[/?#].*$/, '')                // path / query / fragment
    .replace(/:\d+$/, '')                   // port
    .replace(/\.$/, '');                    // trailing dot
}

function parseScope(text) {
  const s = { hosts: new Set(), wildcards: new Set(), pathOnly: new Map(), outHosts: new Set(), outWildcards: new Set(), ignored: 0 };
  for (const raw of String(text || '').replace(BOM_RE, '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    let tok = line.split(/\s+/)[0].toLowerCase();
    let out = false;
    if (tok.startsWith('!')) { out = true; tok = tok.slice(1); }
    tok = tok.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
    const cut = tok.search(/[/?#]/);
    const p = cut === -1 ? '' : tok.slice(cut);
    const host = (cut === -1 ? tok : tok.slice(0, cut)).replace(/:\d+$/, '').replace(/\.$/, '');
    if (!(HOST_RE.test(host) || IPV4_RE.test(host))) { s.ignored++; continue; }
    const wild = host.startsWith('*.');
    const base = wild ? host.slice(2) : host;
    if (out) { (wild ? s.outWildcards : s.outHosts).add(base); continue; }
    if (p && p !== '/') { // only part of the host is in scope
      const key = wild ? '*.' + base : base;
      if (!s.pathOnly.has(key)) s.pathOnly.set(key, []);
      s.pathOnly.get(key).push(p);
      continue;
    }
    (wild ? s.wildcards : s.hosts).add(base);
  }
  return s;
}

// Is a whole host in scope for ACTIVE scanning? -> { ok, via } | { ok:false, why }
function checkHost(scope, host) {
  const h = normHost(host);
  if (!h || !(HOST_RE.test(h) || IPV4_RE.test(h)) || h.startsWith('*.')) return { ok: false, why: `'${String(host).slice(0, 80)}' is not a host name` };
  const under = (set, x) => { for (const b of set) if (x === b || x.endsWith('.' + b)) return b; return null; };
  if (scope.outHosts.has(h)) return { ok: false, why: `${h} is marked OUT of scope (!${h})` };
  const ow = under(scope.outWildcards, h);
  if (ow) return { ok: false, why: `${h} is OUT of scope (!*.${ow})` };
  if (scope.hosts.has(h)) return { ok: true, via: h };
  const w = under(scope.wildcards, h);
  if (w) return { ok: true, via: '*.' + w };
  if (scope.pathOnly.has(h)) return { ok: false, why: `only ${scope.pathOnly.get(h).join(', ')} on ${h} is in scope -- host-wide active scanning refused` };
  return { ok: false, why: `${h} is not listed in scope.txt` };
}

// Split discovered hosts into in-scope and dropped. Lines that are not host names at all
// (tool errors, banners, wildcards) are ignored rather than listed as dropped.
function filterHosts(scope, hosts) {
  const kept = new Set(), dropped = new Set();
  for (const raw of hosts || []) {
    const h = normHost(raw);
    if (!h || h.startsWith('*.') || !(HOST_RE.test(h) || IPV4_RE.test(h))) continue;
    (checkHost(scope, h).ok ? kept : dropped).add(h);
  }
  return { kept: [...kept], dropped: [...dropped] };
}

function readScopeFile(file) {
  try { return parseScope(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

export const builtinScope = { parseScope, checkHost, filterHosts, readScopeFile, normHost };

const LIB_KEYS = ['parseScope', 'checkHost', 'filterHosts', 'readScopeFile', 'normHost'];

// Prefer cyber-base's own scope.js so both tools always agree; fall back to the port above.
export function loadScopeLib(cyberBaseDir) {
  const fallback = { lib: builtinScope, source: 'built-in', file: null };
  try {
    if (!cyberBaseDir) return fallback;
    const file = path.resolve(String(cyberBaseDir), 'app', 'lib', 'scope.js');
    if (!fs.statSync(file).isFile()) return fallback;
    const lib = createRequire(import.meta.url)(file);
    if (!lib || LIB_KEYS.some((k) => typeof lib[k] !== 'function')) return fallback;
    return { lib, source: 'cyber-base', file };
  } catch {
    return fallback;
  }
}
