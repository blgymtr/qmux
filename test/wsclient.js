// Tiny WebSocket client for tests (masked frames, text only).
import net from 'node:net';
import crypto from 'node:crypto';

// Sends an upgrade request and resolves with { status, socket, messages, send }.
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
    const waiters = [];
    socket.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (status === null) {
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        status = Number(buf.subarray(0, end).toString().split(' ')[1]);
        buf = buf.subarray(end + 4);
        resolve({ status, socket, messages, send, next });
      }
      while (buf.length >= 2) {
        let len = buf[1] & 0x7f, off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        if (buf.length < off + len) return;
        const op = buf[0] & 0x0f;
        const payload = buf.subarray(off, off + len);
        buf = buf.subarray(off + len);
        if (op === 0x1) {
          const msg = JSON.parse(payload.toString('utf8'));
          const w = waiters.shift();
          if (w) w(msg); else messages.push(msg);
        }
      }
    });
    socket.on('error', reject);
    socket.on('close', () => { if (status === null) resolve({ status: 0, socket, messages }); });

    function send(obj, { masked = true } = {}) {
      const payload = Buffer.from(JSON.stringify(obj));
      const mask = crypto.randomBytes(4);
      const header = Buffer.from([0x81, (masked ? 0x80 : 0) | payload.length]);
      const body = Buffer.from(payload);
      if (masked) for (let i = 0; i < body.length; i++) body[i] ^= mask[i & 3];
      socket.write(Buffer.concat(masked ? [header, mask, body] : [header, body]));
    }
    function next(timeout = 2000) {
      if (messages.length) return Promise.resolve(messages.shift());
      return new Promise((res, rej) => {
        const t = setTimeout(() => rej(new Error('timeout waiting for message')), timeout);
        waiters.push((m) => { clearTimeout(t); res(m); });
      });
    }
  });
}
