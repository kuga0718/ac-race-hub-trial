'use strict';

const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { EventEmitter } = require('events');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_BYTES = 16 * 1024 * 1024; // 16 MB (plenty for large mod inventories)

function buildFrame(opcode, payloadBuf, mask) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(String(payloadBuf || ''), 'utf8');
  const len = payload.length;
  let headerLen = 2;
  if (len >= 126 && len < 65536) headerLen += 2;
  else if (len >= 65536) headerLen += 8;
  if (mask) headerLen += 4;

  const frame = Buffer.allocUnsafe(headerLen + len);
  frame[0] = 0x80 | (opcode & 0x0f); // FIN=1

  let offset = 2;
  const maskBit = mask ? 0x80 : 0x00;
  if (len < 126) {
    frame[1] = maskBit | len;
  } else if (len < 65536) {
    frame[1] = maskBit | 126;
    frame.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    frame[1] = maskBit | 127;
    frame.writeUInt32BE(Math.floor(len / 0x100000000), 2);
    frame.writeUInt32BE(len >>> 0, 6);
    offset = 10;
  }

  if (mask) {
    const maskKey = crypto.randomBytes(4);
    maskKey.copy(frame, offset);
    offset += 4;
    for (let i = 0; i < len; i++) {
      frame[offset + i] = payload[i] ^ maskKey[i & 3];
    }
  } else {
    payload.copy(frame, offset);
  }
  return frame;
}

class WsConnection extends EventEmitter {
  constructor(socket, { isClient = false } = {}) {
    super();
    this.socket = socket;
    this.isClient = isClient;
    this.isOpen = true;
    this._buf = Buffer.alloc(0);
    this._fragOpcode = null;
    this._fragChunks = [];

    socket.setNoDelay(true);
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._handleClose());
    socket.on('end', () => this._handleClose());
    socket.on('error', (err) => {
      this.emit('error', err);
      this._handleClose();
    });
  }

  _handleClose() {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.emit('close');
  }

  _onData(chunk) {
    this._buf = this._buf.length ? Buffer.concat([this._buf, chunk]) : chunk;

    while (this._buf.length >= 2) {
      const b0 = this._buf[0];
      const b1 = this._buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this._buf.length < 4) return;
        payloadLen = this._buf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this._buf.length < 10) return;
        const hi = this._buf.readUInt32BE(2);
        const lo = this._buf.readUInt32BE(6);
        payloadLen = hi * 0x100000000 + lo;
        offset = 10;
      }

      if (payloadLen > MAX_FRAME_BYTES) {
        this.close(1009, 'Frame too large');
        return;
      }

      const maskBytes = masked ? 4 : 0;
      const totalLen = offset + maskBytes + payloadLen;
      if (this._buf.length < totalLen) return;

      let maskKey = null;
      if (masked) {
        maskKey = this._buf.subarray(offset, offset + 4);
        offset += 4;
      }

      const payload = Buffer.from(this._buf.subarray(offset, offset + payloadLen));
      if (masked) {
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= maskKey[i & 3];
        }
      }

      this._buf = this._buf.subarray(totalLen);
      this._dispatchFrame(fin, opcode, payload);
    }
  }

  _dispatchFrame(fin, opcode, payload) {
    // Control frames
    if (opcode === 0x8) {
      // Close
      this.close();
      return;
    }
    if (opcode === 0x9) {
      // Ping -> reply with Pong
      if (this.isOpen) {
        try {
          this.socket.write(buildFrame(0xA, payload, this.isClient));
        } catch {}
      }
      return;
    }
    if (opcode === 0xA) {
      // Pong
      this.emit('pong', payload);
      return;
    }

    // Data frames (text 0x1, binary 0x2, continuation 0x0)
    if (opcode !== 0x0) {
      this._fragOpcode = opcode;
      this._fragChunks = [payload];
    } else if (this._fragOpcode !== null) {
      this._fragChunks.push(payload);
    } else {
      return;
    }

    if (fin) {
      const full = this._fragChunks.length === 1 ? this._fragChunks[0] : Buffer.concat(this._fragChunks);
      const finalOpcode = this._fragOpcode;
      this._fragOpcode = null;
      this._fragChunks = [];

      if (finalOpcode === 0x1) {
        const text = full.toString('utf8');
        this.emit('message', text);
        try {
          const parsed = JSON.parse(text);
          this.emit('json', parsed);
        } catch {
          // Non-JSON text message
        }
      } else if (finalOpcode === 0x2) {
        this.emit('binary', full);
      }
    }
  }

  send(text) {
    if (!this.isOpen) return false;
    try {
      this.socket.write(buildFrame(0x1, Buffer.from(String(text), 'utf8'), this.isClient));
      return true;
    } catch {
      this._handleClose();
      return false;
    }
  }

  sendJson(obj) {
    return this.send(JSON.stringify(obj));
  }

  ping() {
    if (!this.isOpen) return false;
    try {
      this.socket.write(buildFrame(0x9, Buffer.alloc(0), this.isClient));
      return true;
    } catch {
      this._handleClose();
      return false;
    }
  }

  close(code = 1000, reason = '') {
    if (!this.isOpen) return;
    this.isOpen = false;
    try {
      const reasonBuf = Buffer.from(reason, 'utf8');
      const payload = Buffer.alloc(2 + reasonBuf.length);
      payload.writeUInt16BE(code, 0);
      reasonBuf.copy(payload, 2);
      this.socket.write(buildFrame(0x8, payload, this.isClient));
      this.socket.end();
    } catch {
      try { this.socket.destroy(); } catch {}
    }
    this.emit('close');
  }
}

class WebSocketServer extends EventEmitter {
  constructor(httpServer, options = {}) {
    super();
    this.clients = new Set();
    this.verifyUpgrade = typeof options.verifyUpgrade === 'function' ? options.verifyUpgrade : null;
    httpServer.on('upgrade', (req, socket, head) => this._handleUpgrade(req, socket, head));
  }

  _handleUpgrade(req, socket, head) {
    const upgradeHeader = (req.headers.upgrade || '').toLowerCase();
    const key = req.headers['sec-websocket-key'];
    if (upgradeHeader !== 'websocket' || !key) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    if (this.verifyUpgrade && !this.verifyUpgrade(req)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    const headers = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '\r\n'
    ];
    socket.write(headers.join('\r\n'));

    const conn = new WsConnection(socket, { isClient: false });
    conn.req = req;
    conn.pathname = (req.url || '/').split('?')[0];
    conn.remoteAddress = (req.socket && req.socket.remoteAddress || '').replace(/^::ffff:/, '');

    this.clients.add(conn);
    conn.on('close', () => this.clients.delete(conn));

    if (head && head.length > 0) {
      conn._onData(head);
    }

    this.emit('connection', conn, req);
  }

  closeAll() {
    for (const c of [...this.clients]) {
      c.close(1001, 'Server shutting down');
    }
  }
}

function connectWebSocket(wsUrl, options = {}) {
  const emitter = new EventEmitter();
  const parsed = new URL(wsUrl);
  const isTls = parsed.protocol === 'wss:' || parsed.protocol === 'https:';
  const transport = isTls ? https : http;
  const key = crypto.randomBytes(16).toString('base64');
  const expectedAccept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');

  const req = transport.request({
    hostname: parsed.hostname,
    port: parsed.port || (isTls ? 443 : 80),
    path: `${parsed.pathname}${parsed.search}`,
    method: 'GET',
    headers: {
      Host: parsed.host,
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': key,
      ...(options.headers || {})
    }
  });

  let conn = null;

  req.on('upgrade', (res, socket, head) => {
    if (res.headers['sec-websocket-accept'] !== expectedAccept) {
      socket.destroy();
      emitter.emit('error', new Error('Invalid WebSocket accept key'));
      emitter.emit('close');
      return;
    }
    conn = new WsConnection(socket, { isClient: true });
    conn.on('message', (m) => emitter.emit('message', m));
    conn.on('json', (j) => emitter.emit('json', j));
    conn.on('pong', (p) => emitter.emit('pong', p));
    conn.on('error', (e) => emitter.emit('error', e));
    conn.on('close', () => emitter.emit('close'));

    emitter.send = (text) => conn.send(text);
    emitter.sendJson = (obj) => conn.sendJson(obj);
    emitter.ping = () => conn.ping();
    emitter.close = (code, reason) => conn.close(code, reason);
    emitter.isOpen = () => conn.isOpen;

    emitter.emit('open', conn);
    if (head && head.length > 0) {
      conn._onData(head);
    }
  });

  req.on('response', (res) => {
    res.resume();
    emitter.emit('error', new Error(`WebSocket upgrade failed with HTTP ${res.statusCode}`));
    emitter.emit('close');
  });

  req.on('error', (err) => {
    emitter.emit('error', err);
    emitter.emit('close');
  });

  emitter.send = () => false;
  emitter.sendJson = () => false;
  emitter.ping = () => false;
  emitter.close = () => {
    if (conn) conn.close();
    else try { req.destroy(); } catch {}
  };
  emitter.isOpen = () => Boolean(conn && conn.isOpen);

  req.end();
  return emitter;
}

module.exports = {
  WebSocketServer,
  connectWebSocket,
  WsConnection
};
