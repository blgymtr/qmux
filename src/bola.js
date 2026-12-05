// BOLA runner (stage 7). The "BOLA diff" action takes a selected Burp request (method, url, body)
// and runs cyber-base's own app/lib/bola_diff.js auditEndpoint() with the active target's scope.txt,
// headers.json and tokens.json. Account A/B tokens are read on the hub, used as the Authorization
// header for the live A/B/unauth requests, and NEVER put in the result or sent over the WebSocket:
// the hub returns only the verdict, severity, reasons, status codes and the scope match.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require_ = createRequire(import.meta.url);

// Prefer cyber-base's bola_diff.js (the source of truth); null when it is not there.
export function loadBolaLib(cyberBaseDir, requireFn = require_) {
  if (!cyberBaseDir) return null;
  const file = path.resolve(String(cyberBaseDir), 'app', 'lib', 'bola_diff.js');
  try {
    if (!fs.statSync(file).isFile()) return null;
    const lib = requireFn(file);
    return lib && typeof lib.auditEndpoint === 'function' ? lib : null;
  } catch { return null; }
}

const HEADER_META_KEYS = new Set([
  'default_user_agent', 'hunting_user_agent_suffix', 'notes', 'max_req_per_sec',
  'report_deadline_hours', 'platform', 'account_email_domain',
]);

// Per-target request headers from headers.json, metadata keys and non-string values skipped.
// Same selection as burp_bridge.loadTargetHeaders. The values are secret and never logged.
export function loadTargetHeaders(targetDir) {
  const out = {};
  let obj;
  try { obj = JSON.parse(fs.readFileSync(path.join(targetDir, 'headers.json'), 'utf8')); } catch { return out; }
  if (!obj || typeof obj !== 'object') return out;
  for (const [k, v] of Object.entries(obj)) {
    const key = String(k || '').trim();
    if (!key || key.startsWith('_') || HEADER_META_KEYS.has(key.toLowerCase())) continue;
    if (v == null || typeof v === 'object') continue;
    out[key] = String(v).trim();
  }
  if (!Object.keys(out).some((k) => k.toLowerCase() === 'user-agent') && obj.default_user_agent) {
    out['User-Agent'] = String(obj.default_user_agent).trim() + String(obj.hunting_user_agent_suffix || '');
  }
  return out;
}

// tokens.json = { "A": "<authz value>", "B": "<authz value>" }. -> { tokens:{A,B} } | { missing:true }.
export function loadTokens(targetDir) {
  let obj;
  try { obj = JSON.parse(fs.readFileSync(path.join(targetDir, 'tokens.json'), 'utf8')); } catch { return { missing: true }; }
  const A = obj && typeof obj.A === 'string' && obj.A.trim() ? obj.A.trim() : null;
  const B = obj && typeof obj.B === 'string' && obj.B.trim() ? obj.B.trim() : null;
  if (!A && !B) return { missing: true };
  return { tokens: { A, B } };
}

function withAuthz(base, token) {
  const h = { ...base };
  if (token) h.Authorization = token;
  return h;
}

// Run one BOLA audit. Returns { ok:true, result } (result is safe to show and to broadcast) or
// { ok:false, error } with a message a human can act on. No token value appears in either.
export async function runBola({
  cyberBaseDir, targetsDir, target, scopeLib,
  method = 'GET', url, body,
  bolaLib, fetchImpl, headersLoader = loadTargetHeaders,
}) {
  if (!target) return { ok: false, error: 'no active target' };
  if (!url || typeof url !== 'string') return { ok: false, error: 'a url is required' };
  const lib = bolaLib || loadBolaLib(cyberBaseDir);
  if (!lib) return { ok: false, error: `bola_diff.js not found; expected cyber-base at ${path.join(String(cyberBaseDir || '<cyberBaseDir>'), 'app', 'lib', 'bola_diff.js')}` };

  const dir = path.join(targetsDir, target);
  const scope = scopeLib.readScopeFile(path.join(dir, 'scope.txt'));
  if (!scope) return { ok: false, error: `scope.txt missing for ${target}; refusing out-of-scope requests` };

  const { tokens, missing } = loadTokens(dir);
  if (missing) {
    return { ok: false, error: `tokens.json missing for ${target}. Create targets/${target}/tokens.json with { "A": "<account A authorization>", "B": "<account B authorization>" }` };
  }

  const base = headersLoader(dir);
  const headersA = withAuthz(base, tokens.A);
  const headersB = withAuthz(base, tokens.B);
  const headersUnauth = { ...base };
  delete headersUnauth.Authorization;

  try {
    const r = await lib.auditEndpoint({
      scope, url, method, headersA, headersB, headersUnauth, body,
      includeUnauth: true, ...(fetchImpl ? { fetchImpl } : {}),
    });
    // Safe projection only: verdicts and status codes, no headers and no token values.
    return {
      ok: true,
      result: {
        target, url: r.url, method: r.method,
        verdict: r.verdict, severity: r.severity,
        reasons: Array.isArray(r.reasons) ? r.reasons.map(String) : [],
        statuses: r.statuses || null, scopeVia: r.scopeVia || null,
      },
    };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
}
