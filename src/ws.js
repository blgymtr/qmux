// Minimal RFC 6455 WebSocket server side. No extensions, no dependencies.
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE = 1 << 20; // 1 MiB per message from a client
const HEARTBEAT_MS = 30_000;
const utf8 = new TextDecoder('utf-8', { fatal: true });

const STATUS_TEXT = { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found' };

export function rejectUpgrade(socket, status) {
  const text = STATUS_TEXT[status] || 'Error';
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

export function acceptUpgrade(req, socket, head) {
  const key = req.headers['sec-websocket-key'];
  const upgrade = String(req.headers.upgrade || '').toLowerCase();
  if (upgrade !== 'websocket' || req.headers['sec-websocket-version'] !== '13' ||
      typeof key !== 'string' || Buffer.from(key, 'base64').length !== 16) {
    rejectUpgrade(socket, 400);
    return null;
  }
  const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
  const ws = new WsConnection(socket);
  if (head && head.length) ws._onData(head);
  return ws;
}

export class WsConnection extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.frag = null; // { op, parts, size }
    this.closed = false;
    this.alive = true;
    socket.setNoDelay(true);
    socket.on('data', (d) => this._onData(d));
    socket.on('close', () => this._finish());
    socket.on('error', () => this._finish());
    this.timer = setInterval(() => {
      if (!this.alive) { socket.destroy(); return; }
      this.alive = false;
      this._send(0x9, Buffer.alloc(0));
    }, HEARTBEAT_MS);
  }

  get bufferedAmount() { return this.socket.writableLength; }

  send(data) {
    if (this.closed) return;
    if (typeof data === 'string') this._send(0x1, Buffer.from(data, 'utf8'));
    else this._send(0x2, data);
  }

  sendJSON(obj) { this.send(JSON.stringify(obj)); }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    const r = Buffer.from(reason, 'utf8').subarray(0, 120);
    const payload = Buffer.alloc(2 + r.length);
    payload.writeUInt16BE(code, 0);
    r.copy(payload, 2);
    this._send(0x8, payload);
    this.closed = true;
    this.socket.end();
    setTimeout(() => this.socket.destroy(), 2000).unref();
  }

  _send(op, payload) {
    if (this.socket.destroyed) return;
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.from([0x80 | op, len]);
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | op; header[1] = 126; header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | op; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2);
    }
    this.socket.write(Buffer.concat([header, payload]));
  }

  _fail(code) {
    this.close(code);
  }

  _onData(chunk) {
    if (this.closed) return;
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    while (!this.closed) {
      const b = this.buf;
      if (b.length < 2) return;
      const fin = (b[0] & 0x80) !== 0;
      const op = b[0] & 0x0f;
      if (b[0] & 0x70) return this._fail(1002);       // no extensions negotiated
      if (!(b[1] & 0x80)) return this._fail(1002);    // client frames must be masked
      let len = b[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (b.length < 4) return;
        len = b.readUInt16BE(2); off = 4;
      } else if (len === 127) {
        if (b.length < 10) return;
        const big = b.readBigUInt64BE(2);
        if (big > BigInt(MAX_MESSAGE)) return this._fail(1009);
        len = Number(big); off = 10;
      }
      if (len > MAX_MESSAGE) return this._fail(1009);
      if (b.length < off + 4 + len) return;
      const mask = b.subarray(off, off + 4);
      const data = Buffer.from(b.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < len; i++) data[i] ^= mask[i & 3];
      this.buf = b.subarray(off + 4 + len);
      this._frame(fin, op, data);
    }
  }

  _frame(fin, op, data) {
    if (op >= 0x8) {
      if (!fin || data.length > 125) return this._fail(1002);
      if (op === 0x8) { this.close(1000); return; }
      if (op === 0x9) { this._send(0xA, data); return; }
      if (op === 0xA) { this.alive = true; return; }
      return this._fail(1002);
    }
    if (op === 0x0) {
      if (!this.frag) return this._fail(1002);
      this.frag.parts.push(data);
      this.frag.size += data.length;
      if (this.frag.size > MAX_MESSAGE) return this._fail(1009);
      if (fin) {
        const { op: first, parts } = this.frag;
        this.frag = null;
        this._deliver(first, Buffer.concat(parts));
      }
      return;
    }
    if (op !== 0x1 && op !== 0x2) return this._fail(1002);
    if (this.frag) return this._fail(1002);
    if (!fin) { this.frag = { op, parts: [data], size: data.length }; return; }
    this._deliver(op, data);
  }

  _deliver(op, data) {
    this.alive = true;
    if (op === 0x1) {
      let text;
      try { text = utf8.decode(data); } catch { return this._fail(1007); }
      this.emit('text', text);
    } else {
      this.emit('binary', data);
    }
  }

  _finish() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    const wasOpen = !this.finished;
    this.finished = true;
    this.closed = true;
    if (wasOpen) this.emit('close');
  }
}
