// Redaction: masks credentials before anything is shown, saved as evidence or sent to the Mac.
//   - header values: Authorization / Proxy-Authorization (scheme kept), Cookie and Set-Cookie
//     (cookie names kept), X-Api-Key, X-Auth-Token, X-CSRF-Token and similar
//   - anywhere in text: JWTs (eyJ...) and well-known key formats (oc_sk_, sk-, sk_live_ / rk_live_,
//     AKIA, ghp_, AIza)
// The mask is ASCII so it survives every terminal and file.
export const MASK = '****';

const SECRET_HEADERS = new Set([
  'authorization', 'proxy-authorization', 'cookie', 'set-cookie',
  'x-api-key', 'api-key', 'x-auth-token', 'x-access-token', 'x-csrf-token', 'x-xsrf-token',
  'x-amz-security-token', 'x-goog-api-key',
]);

// Token-shaped secrets that may appear anywhere (URLs, JSON bodies, logs).
const PATTERNS = [
  /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g, // JWT
  /\boc_sk_[A-Za-z0-9_-]{8,}/g,
  /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}/g,
  /\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{10,}/g, // Stripe secret / restricted keys
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
];

export function isSecretHeader(name) {
  return SECRET_HEADERS.has(String(name).trim().toLowerCase());
}

export function redactTokens(text) {
  let out = String(text);
  for (const re of PATTERNS) out = out.replace(re, MASK);
  return out;
}

function maskCookies(value, setCookie) {
  if (setCookie) {
    // name=value; Path=/; HttpOnly -> name=****; Path=/; HttpOnly
    return value.replace(/^(\s*[^=;\s]+\s*=)[^;]*/, `$1${MASK}`);
  }
  return value.split(';').map((part) => {
    const i = part.indexOf('=');
    return i < 0 ? part : `${part.slice(0, i + 1)}${MASK}`;
  }).join(';');
}

// The masked form of one header value.
export function redactHeaderValue(name, value) {
  const n = String(name).trim().toLowerCase();
  const v = String(value);
  if (!SECRET_HEADERS.has(n)) return redactTokens(v);
  if (n === 'cookie' || n === 'set-cookie') return maskCookies(v, n === 'set-cookie');
  if (n === 'authorization' || n === 'proxy-authorization') {
    const m = /^(\s*[A-Za-z][A-Za-z0-9._-]*)\s+\S/.exec(v);
    if (m) return `${m[1]} ${MASK}`;
  }
  return MASK;
}

// A headers object ({ name: value | [values] }) with every secret masked. Returns a new object.
export function redactHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    out[k] = Array.isArray(v) ? v.map((x) => redactHeaderValue(k, x)) : redactHeaderValue(k, v);
  }
  return out;
}

// A secret header written inside a line: curl -H "Cookie: sid=...", "Authorization":"Bearer ...".
// The value runs to the next quote or the end of the line.
const INLINE_HEADER_RE = new RegExp(
  `\\b(${[...SECRET_HEADERS].sort((a, b) => b.length - a.length).join('|')})(["']?\\s*:\\s*["']?)([^"'\\r\\n]+)`, 'gi');

export function redactInlineHeaders(text) {
  return String(text).replace(INLINE_HEADER_RE, (m, name, sep, value) => `${name}${sep}${redactHeaderValue(name, value)}`);
}

// Raw HTTP messages or any text: "Name: value" lines get header masking, all other lines token
// masking and inline secret-header masking.
export function redactText(text) {
  return String(text).split(/(\r?\n)/).map((line) => {
    if (line === '\n' || line === '\r\n') return line;
    const m = /^([A-Za-z0-9-]{1,64})(\s*:\s*)(.*)$/.exec(line);
    if (m && isSecretHeader(m[1])) return `${m[1]}${m[2]}${redactHeaderValue(m[1], m[3])}`;
    return redactInlineHeaders(redactTokens(line));
  }).join('');
}
