// Tiny WebSocket client for tests (masked text frames out; text and binary frames in).
import net from 'node:net';
import crypto from 'node:crypto';

// Sends an upgrade request and resolves with
// { status, socket, messages, send, next, waitFor, output, onBinary }.
export function wsConnect({ port, host = '127.0.0.1', path = '/ws', headers = {} }) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, host);
    const key = crypto.randomBytes(16).toString('base64');
    const lines = [
      `GET ${path} HTTP/1.1`,
      `Host: ${headers.Host || `127.0.0.1:${port}`}`,
      'Upgrade: websocket', 'Connection: Upgrade',
      `Sec-WebSocket-Key: ${key}`, 'Sec-WebSocket-Version: 13',
    ];
    for (const [k, v] of Object.entries(headers)) if (k !== 'Host') lines.push(`${k}: ${v}`);
    socket.write(lines.join('\r\n') + '\r\n\r\n');
    let buf = Buffer.alloc(0);
    let status = null;
    const messages = [];
    const waiters = []; // { pred, resolve }
    const output = new Map(); // pane id -> accumulated text
    const binListeners = [];

    function deliver(msg) {
      const i = waiters.findIndex((w) => w.pred(msg));
      if (i >= 0) waiters.splice(i, 1)[0].resolve(msg);
      else messages.push(msg);
    }

    socket.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (status === null) {
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        status = Number(buf.subarray(0, end).toString().split(' ')[1]);
        buf = buf.subarray(end + 4);
        resolve({ status, socket, messages, send, next, waitFor, output, onBinary: (f) => binListeners.push(f) });
      }
      while (buf.length >= 2) {
        let len = buf[1] & 0x7f, off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        if (buf.length < off + len) return;
        const op = buf[0] & 0x0f;
        const payload = Buffer.from(buf.subarray(off, off + len));
        buf = buf.subarray(off + len);
        if (op === 0x1) deliver(JSON.parse(payload.toString('utf8')));
        else if (op === 0x2 && payload[0] === 0x01) {
          const id = payload.readUInt32BE(1);
          output.set(id, (output.get(id) || '') + payload.subarray(5).toString('utf8'));
          for (const f of binListeners) f(id, payload.subarray(5));
        }
      }
    });
    socket.on('error', reject);
    socket.on('close', () => { if (status === null) resolve({ status: 0, socket, messages }); });

    function send(obj, { masked = true } = {}) {
      const payload = Buffer.from(JSON.stringify(obj));
      let header;
      if (payload.length < 126) header = Buffer.from([0x81, (masked ? 0x80 : 0) | payload.length]);
      else if (payload.length < 65536) { header = Buffer.alloc(4); header[0] = 0x81; header[1] = (masked ? 0x80 : 0) | 126; header.writeUInt16BE(payload.length, 2); }
      else { header = Buffer.alloc(10); header[0] = 0x81; header[1] = (masked ? 0x80 : 0) | 127; header.writeBigUInt64BE(BigInt(payload.length), 2); }
      const mask = crypto.randomBytes(4);
      if (masked) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      socket.write(Buffer.concat(masked ? [header, mask, payload] : [header, payload]));
    }
    // Next message of any kind.
    function next(timeout = 2000) { return waitFor(() => true, timeout); }
    // First queued or future message matching pred.
    function waitFor(pred, timeout = 5000) {
      const i = messages.findIndex(pred);
      if (i >= 0) return Promise.resolve(messages.splice(i, 1)[0]);
      return new Promise((res, rej) => {
        const t = setTimeout(() => rej(new Error('timeout waiting for message')), timeout);
        waiters.push({ pred, resolve: (m) => { clearTimeout(t); res(m); } });
      });
    }
  });
}

// Polls until the accumulated output of a pane matches pattern.
export function waitOutput(client, paneId, pattern, timeout = 15000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const t = setInterval(() => {
      const text = client.output.get(paneId) || '';
      if (pattern.test(text)) { clearInterval(t); resolve(text); }
      else if (Date.now() - started > timeout) {
        clearInterval(t);
        reject(new Error(`timeout waiting for ${pattern}; got: ${JSON.stringify(text.slice(-300))}`));
      }
    }, 50);
  });
}
