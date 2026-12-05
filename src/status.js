// Status lights for the scope bar: Burp proxy, Burp MCP, cyber-base and an optional local AI
// server (Ollama or an OpenAI-compatible API). Every probe goes to the loopback address only.
import net from 'node:net';
import { EventEmitter } from 'node:events';

// Resolves true when something accepts a TCP connection on host:port.
export function probeTcp(host, port, timeoutMs = 800) {
  return new Promise((resolve) => {
    let done = false;
    const sock = net.connect({ host, port });
    const finish = (up) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(up);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('error', () => finish(false));
  });
}

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

// Local AI base URL: plain http on loopback, never on the Burp ports. Returns the normalized base.
export function checkLocalAiUrl(url, forbiddenPorts = [8080, 9876]) {
  let u;
  try { u = new URL(String(url)); } catch { throw new Error(`invalid local AI url: ${String(url).slice(0, 80)}`); }
  if (u.protocol !== 'http:') throw new Error(`local AI url must use http: (${u.protocol})`);
  if (!LOCAL_HOSTS.has(u.hostname)) throw new Error(`local AI url must be on loopback (${u.hostname})`);
  if (u.username || u.password) throw new Error('local AI url must not carry credentials');
  const port = u.port ? Number(u.port) : 80;
  if (forbiddenPorts.includes(port)) throw new Error(`local AI url must not use port ${port}`);
  return `http://${u.hostname}:${port}`;
}

async function getOk(fetchFn, url, timeoutMs) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, { signal: ctl.signal });
    return !!res && res.status === 200;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// Which API (if any) answers at base? Never throws.
export async function probeLocalAi(base, { fetch = globalThis.fetch, timeoutMs = 1500 } = {}) {
  if (typeof fetch !== 'function') return { up: false, api: null };
  if (await getOk(fetch, `${base}/api/tags`, timeoutMs)) return { up: true, api: 'ollama' };
  if (await getOk(fetch, `${base}/v1/models`, timeoutMs)) return { up: true, api: 'openai' };
  return { up: false, api: null };
}

export class StatusMonitor extends EventEmitter {
  constructor({
    burpPort = 8080, burpMcpPort = 9876, cyberBasePort = 8787, localAi = 'http://127.0.0.1:11434',
    intervalMs = 15000, probeTcp: tcp = probeTcp, probeLocalAi: ai = probeLocalAi,
  } = {}) {
    super();
    this.intervalMs = intervalMs;
    this._probeTcp = tcp;
    this._probeLocalAi = ai;
    this._timer = null;
    this._state = {
      burp: { port: burpPort, up: null },
      burpMcp: { port: burpMcpPort, up: null },
      cyberBase: { port: cyberBasePort, up: null },
      localAi: localAi === '' || localAi == null ? null : { url: checkLocalAiUrl(localAi), up: null, api: null },
    };
  }

  status() {
    const s = this._state;
    return {
      burp: { ...s.burp },
      burpMcp: { ...s.burpMcp },
      cyberBase: { ...s.cyberBase },
      localAi: s.localAi ? { ...s.localAi } : null,
    };
  }

  async probe() {
    const s = this._state;
    const tcp = (port) => Promise.resolve().then(() => this._probeTcp('127.0.0.1', port)).then((v) => v === true, () => false);
    const ai = s.localAi
      ? Promise.resolve().then(() => this._probeLocalAi(s.localAi.url)).catch(() => ({ up: false, api: null }))
      : Promise.resolve(null);
    const [burp, burpMcp, cyberBase, local] = await Promise.all([tcp(s.burp.port), tcp(s.burpMcp.port), tcp(s.cyberBase.port), ai]);
    const before = JSON.stringify(this.status());
    s.burp.up = burp;
    s.burpMcp.up = burpMcp;
    s.cyberBase.up = cyberBase;
    if (s.localAi) {
      s.localAi.up = !!(local && local.up);
      s.localAi.api = local && local.up ? local.api || null : null;
    }
    const now = this.status();
    if (JSON.stringify(now) !== before) this.emit('change', now);
    return now;
  }

  start() {
    if (this._timer) return this;
    this.probe().catch(() => {});
    this._timer = setInterval(() => { this.probe().catch(() => {}); }, this.intervalMs);
    if (this._timer.unref) this._timer.unref();
    return this;
  }

  stop() {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
    return this;
  }
}
