// Leak interlock for hub -> browser messages. Every hello, status and target message passes
// interlockCheck before it is sent: no config, API key, .env, token, header, cookie or password
// field may appear anywhere in it, a target carries only names and numbers, and its rules carry
// only automatedAllowed, maxRPS and notes.

const FORBIDDEN_KEY = /^(cfg|config|api[-_]?keys?|\.?env|dotenv|secrets?|passwords?|passwd|tokens?|headers|cookies?|authorization|credentials?)$/i;
export const RULE_KEYS = ['automatedAllowed', 'maxRPS', 'notes'];
export const TARGET_KEYS = ['name', 'hasScope', 'hasRules', 'scope', 'rules'];
const LIST_KEYS = ['name', 'hasScope', 'hasRules'];
const SCOPE_KEYS = ['hosts', 'wildcards', 'outOfScope', 'pathOnly', 'ignored'];

// Messages the interlock applies to. The burp feed carries masked header lines as strings
// (reqHeaderLines / respHeaderLines), never a `headers` object, and a redacted bodyPreview,
// so it passes the forbidden-key check like the rest.
export const GUARDED = new Set(['hello', 'status', 'target', 'burp', 'bola']);

const onlyKeys = (obj, allowed) => Object.keys(obj).find((k) => !allowed.includes(k));
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function checkTarget(t, where) {
  if (t === null || t === undefined) return null;
  if (!isObj(t)) return `${where} is not an object`;
  let k = onlyKeys(t, TARGET_KEYS);
  if (k) return `${where}.${k} is not allowed`;
  if (t.scope !== undefined) {
    if (!isObj(t.scope)) return `${where}.scope is not an object`;
    k = onlyKeys(t.scope, SCOPE_KEYS);
    if (k) return `${where}.scope.${k} is not allowed`;
  }
  if (t.rules !== undefined) {
    if (!isObj(t.rules)) return `${where}.rules is not an object`;
    k = onlyKeys(t.rules, RULE_KEYS);
    if (k) return `${where}.rules.${k} is not allowed`;
  }
  return null;
}

// -> { ok: true } | { ok: false, why }
export function interlockCheck(msg) {
  const seen = new Set();
  function walk(v, where, depth) {
    if (depth > 64) return `${where} is nested too deeply`;
    if (v === null || typeof v !== 'object') return null;
    if (seen.has(v)) return null;
    seen.add(v);
    for (const [k, child] of Object.entries(v)) {
      if (FORBIDDEN_KEY.test(k)) return `${where}.${k} is a forbidden field`;
      const why = walk(child, `${where}.${k}`, depth + 1);
      if (why) return why;
    }
    return null;
  }
  const why = walk(msg, 'msg', 0);
  if (why) return { ok: false, why };
  if (isObj(msg)) {
    const t = checkTarget(msg.target, 'msg.target');
    if (t) return { ok: false, why: t };
    if (msg.targets !== undefined) {
      if (!Array.isArray(msg.targets)) return { ok: false, why: 'msg.targets is not a list' };
      for (let i = 0; i < msg.targets.length; i++) {
        const e = msg.targets[i];
        const k = isObj(e) ? onlyKeys(e, LIST_KEYS) : 'entry';
        if (k) return { ok: false, why: `msg.targets[${i}].${k} is not allowed` };
      }
    }
  }
  return { ok: true };
}
