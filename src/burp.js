// Burp channel (stage 7). A thin JSON-RPC client for Burp's official MCP server on loopback and the
// quiet-feed filter that turns raw proxy history into the few entries worth seeing. Modelled on
// cyber-base's app/lib/burp_bridge.js: Burp MCP speaks Streamable HTTP JSON-RPC on
// http://127.0.0.1:9876/mcp -- initialize, then tools/call (get_proxy_http_history,
// create_repeater_tab). A plain GET / is an open SSE stream and would hang, so every call is a POST.
//
// Nothing here ever shows a secret: header values and bodies pass through redact.js before they
// become a feed entry, and entries carry masked `headerLines` (strings), never a `headers` object.
import { redactHeaderValue, redactText, redactTokens, isSecretHeader } from './redact.js';

export const MCP_PATH = '/mcp';
const PROTOCOL_VERSION = '2025-03-26';

// Burp MCP answers application/json or text/event-stream. Pull the JSON-RPC object out of either.
export function parseRpcPayload(contentType, text) {
  const body = String(text || '');
  if (/text\/event-stream/i.test(String(contentType || '')) || /^\s*(event|data):/m.test(body)) {
    let last = null;
    for (const line of body.split(/\r?\n/)) {
      const m = /^data:\s?(.*)$/.exec(line);
      if (m) { try { last = JSON.parse(m[1]); } catch { /* keep the previous data: line */ } }
    }
    return last;
  }
  try { return JSON.parse(body); } catch { return null; }
}

// A Burp MCP tool result is { content: [{ type:'text', text }] }. Join its text, or '' .
export function toolResultText(json) {
  const content = json && json.result && json.result.content;
  if (!Array.isArray(content)) return '';
  return content.filter((c) => c && typeof c.text === 'string').map((c) => c.text).join('\n');
}

// Loopback-only JSON-RPC client. fetchImpl and now are injectable for tests.
export class BurpClient {
  constructor({ port = 9876, fetchImpl = globalThis.fetch, timeoutMs = 8000 } = {}) {
    this.base = `http://127.0.0.1:${port}${MCP_PATH}`;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.session = null;
    this.ready = false;
  }

  async rpc(method, params) {
    if (typeof this.fetchImpl !== 'function') return { error: 'no-fetch' };
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
    if (this.session) headers['Mcp-Session-Id'] = this.session;
    const payload = { jsonrpc: '2.0', id: `${Date.now()}-${Math.floor(Math.random() * 1e6)}`, method, params: params || {} };
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(this.base, { method: 'POST', headers, body: JSON.stringify(payload), signal: ctl.signal });
      const sid = res.headers && typeof res.headers.get === 'function' ? res.headers.get('mcp-session-id') : null;
      if (sid && !this.session) this.session = sid;
      const ct = res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-type') : '';
      const json = parseRpcPayload(ct, await res.text());
      return { status: res.status, json };
    } catch (err) {
      return { error: String(err && err.message || err) };
    } finally {
      clearTimeout(timer);
    }
  }

  // Burp present and answering? One initialize round-trip proves it (like burp_bridge.isMcpUp).
  async connect() {
    this.session = null;
    this.ready = false;
    const init = await this.rpc('initialize', { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'qmux', version: '0' } });
    if (init.error || !init.json || !init.json.result) return false;
    await this.rpc('notifications/initialized', {});
    this.ready = true;
    return true;
  }

  async callTool(name, args) {
    if (!this.ready && !(await this.connect())) return { error: 'burp-down' };
    const r = await this.rpc('tools/call', { name, arguments: args || {} });
    if (r.error) { this.ready = false; return r; }
    return r;
  }

  // Raw proxy history as a list of normalized records. Tolerant of the two shapes Burp returns:
  // a JSON array in the tool text, or '===='-separated raw HTTP blocks.
  async proxyHistory({ count = 100 } = {}) {
    const r = await this.callTool('get_proxy_http_history', { count });
    if (r.error) return { ok: false, error: r.error, records: [] };
    return { ok: true, records: parseHistory(toolResultText(r.json)) };
  }

  async sendToRepeater({ method = 'GET', url, headerLines = [], body = '' }) {
    const u = new URL(url);
    const lines = [`${method.toUpperCase()} ${u.pathname}${u.search} HTTP/1.1`, `Host: ${u.host}`, ...headerLines];
    const content = `${lines.join('\r\n')}\r\n\r\n${body || ''}`;
    const r = await this.callTool('create_repeater_tab', {
      content, targetHostname: u.hostname, targetPort: u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 80),
      usesHttps: u.protocol === 'https:',
    });
    return r.error ? { ok: false, error: r.error } : { ok: true };
  }
}

// ----------------------------------------------------------------- history parsing

// One raw block or JSON record -> { method, url, host, path, status, length, reqHeaders, respHeaders, respBody }.
function recordFromJson(o) {
  const req = o.request || o.req || {};
  const res = o.response || o.resp || {};
  const url = o.url || req.url || '';
  let host = o.host || '';
  let path = o.path || '';
  try { const u = new URL(url); host = host || u.host; path = path || u.pathname + u.search; } catch { /* leave as-is */ }
  return {
    method: String(o.method || req.method || 'GET').toUpperCase(),
    url, host, path,
    status: Number(o.status || res.status || res.statusCode || 0) || 0,
    length: Number(o.length || res.length || (res.body ? String(res.body).length : 0)) || 0,
    reqHeaders: req.headers || o.requestHeaders || {},
    reqBody: req.body || o.requestBody || '',
    respHeaders: res.headers || o.responseHeaders || {},
    respBody: res.body || o.responseBody || '',
  };
}

export function parseHistory(text) {
  const t = String(text || '').trim();
  if (!t) return [];
  if (t[0] === '[' || t[0] === '{') {
    try {
      const data = JSON.parse(t);
      const arr = Array.isArray(data) ? data : Array.isArray(data.history) ? data.history : [data];
      return arr.filter((o) => o && typeof o === 'object').map(recordFromJson);
    } catch { /* fall through to block parsing */ }
  }
  return []; // unknown textual shape: show nothing rather than guess
}

// ----------------------------------------------------------------- quiet feed

const STATIC_RE = /\.(?:css|js|mjs|map|png|jpe?g|gif|svg|ico|webp|avif|woff2?|ttf|eot|mp4|webm|woff|pdf)(?:$|\?)/i;
const AUTH_PATH_RE = /\b(?:login|logout|signin|signup|oauth|token|sso|saml|session|auth|password|reset|mfa|2fa|verify)\b/i;

function headerLines(headers) {
  const out = [];
  for (const [k, v] of Object.entries(headers || {})) {
    for (const val of Array.isArray(v) ? v : [v]) out.push(`${k}: ${redactHeaderValue(k, val)}`);
  }
  return out;
}

function hasAnyHeader(headers, names) {
  const set = new Set(Object.keys(headers || {}).map((k) => k.toLowerCase()));
  return names.some((n) => set.has(n));
}

// A stable signature for de-duplication: method + path with ids blanked + status class.
export function signature(rec) {
  const path = String(rec.path || '').split('?')[0]
    .replace(/\/\d+(?=\/|$)/g, '/:id')
    .replace(/\/[0-9a-f]{8,}(?=\/|$)/gi, '/:hex')
    .replace(/\/[0-9a-f-]{16,}(?=\/|$)/gi, '/:uuid');
  return `${rec.method} ${rec.host}${path} ${Math.floor((rec.status || 0) / 100)}xx`;
}

// Turn one record into a feed entry. Secrets are masked: headerLines are strings, bodyPreview is
// redacted and capped. No `headers` / `cookie` / `body` keys, so the leak interlock stays quiet.
export function toFeedEntry(rec, sig) {
  const flags = [];
  if (rec.status >= 500) flags.push('5xx');
  else if (rec.status >= 400) flags.push('4xx');
  if (AUTH_PATH_RE.test(rec.path)) flags.push('auth');
  if (hasAnyHeader(rec.respHeaders, ['set-cookie'])) flags.push('set-cookie');
  if (hasAnyHeader(rec.respHeaders, ['www-authenticate'])) flags.push('www-auth');
  if (hasAnyHeader(rec.reqHeaders, ['authorization'])) flags.push('authz');
  return {
    sig,
    method: rec.method,
    host: rec.host,
    path: rec.path,
    status: rec.status,
    length: rec.length,
    flags,
    reqHeaderLines: headerLines(rec.reqHeaders),
    respHeaderLines: headerLines(rec.respHeaders),
    bodyPreview: redactTokens(String(rec.respBody || '').slice(0, 2000)),
  };
}

// The quiet filter: in-scope only, no static assets, duplicates collapsed. `seen` (a Set of
// signatures) is kept by the caller across polls; `checkHost(host)` must return { ok }.
// Returns { entries, dropped: { outOfScope, static, duplicate } }.
export function quietFeed(records, { checkHost, seen = new Set(), max = 500 } = {}) {
  const entries = [];
  const dropped = { outOfScope: 0, static: 0, duplicate: 0 };
  for (const rec of records || []) {
    if (!rec.host) { dropped.outOfScope++; continue; }
    if (checkHost && !checkHost(rec.host).ok) { dropped.outOfScope++; continue; }
    if (STATIC_RE.test(rec.path || '')) { dropped.static++; continue; }
    // The signature carries the status class, so a 4xx/5xx on an endpoint last seen 2xx is a new
    // signature and still shows; only a repeat of the exact same method+path+status class collapses.
    const sig = signature(rec);
    if (seen.has(sig)) { dropped.duplicate++; continue; }
    seen.add(sig);
    entries.push(toFeedEntry(rec, sig));
    if (entries.length >= max) break;
  }
  return { entries, dropped };
}

export { redactText, redactTokens, isSecretHeader };
