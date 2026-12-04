'use strict';

const net = require('net');

const SERVERDATA_AUTH = 3;
const SERVERDATA_AUTH_RESPONSE = 2;
const SERVERDATA_EXECCOMMAND = 2;
const SERVERDATA_RESPONSE_VALUE = 0;

function encodeRconPacket(id, type, body) {
  const bodyBuf = Buffer.from(String(body || ''), 'utf8');
  const packetSize = 4 + 4 + bodyBuf.length + 2; // id + type + body + \0\0
  const buf = Buffer.alloc(4 + packetSize);
  buf.writeInt32LE(packetSize, 0);
  buf.writeInt32LE(id, 4);
  buf.writeInt32LE(type, 8);
  bodyBuf.copy(buf, 12);
  buf[12 + bodyBuf.length] = 0;
  buf[13 + bodyBuf.length] = 0;
  return buf;
}

function decodeRconPackets(buffer) {
  const packets = [];
  let offset = 0;
  while (buffer.length - offset >= 4) {
    const size = buffer.readInt32LE(offset);
    if (size < 10 || size > 65536) break;
    if (buffer.length - offset < 4 + size) break;
    const id = buffer.readInt32LE(offset + 4);
    const type = buffer.readInt32LE(offset + 8);
    const bodyEnd = offset + 4 + size - 2;
    const body = buffer.subarray(offset + 12, Math.max(offset + 12, bodyEnd)).toString('utf8');
    packets.push({ id, type, body });
    offset += 4 + size;
  }
  return { packets, remaining: buffer.subarray(offset) };
}

/**
 * Sends a single Source RCON command to AssettoServer (127.0.0.1:27016)
 * and resolves with the server's text response.
 */
function sendRconCommand({ host = '127.0.0.1', port = 27016, password = '', command = '', timeoutMs = 4000 }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let authed = false;
    let recvBuf = Buffer.alloc(0);
    let responseText = '';
    const authId = 101;
    const cmdId = 102;
    const sentinelId = 103;
    let settleDelay = null;

    const socket = net.createConnection({ host, port });

    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(settleDelay);
      try { socket.end(); socket.destroy(); } catch {}
      if (err) reject(err);
      else resolve(val);
    };

    const timer = setTimeout(() => {
      if (authed) {
        done(null, responseText.trim());
      } else {
        done(new Error(`RCON 連線逾時 (${host}:${port})`));
      }
    }, timeoutMs);

    socket.on('connect', () => {
      socket.write(encodeRconPacket(authId, SERVERDATA_AUTH, password));
    });

    socket.on('data', (chunk) => {
      recvBuf = Buffer.concat([recvBuf, chunk]);
      const { packets, remaining } = decodeRconPackets(recvBuf);
      recvBuf = remaining;

      for (const pkt of packets) {
        if (!authed) {
          if (pkt.type === SERVERDATA_AUTH_RESPONSE) {
            if (pkt.id === -1) {
              return done(new Error('RCON 管理員密碼驗證失敗'));
            }
            if (pkt.id === authId) {
              authed = true;
              socket.write(encodeRconPacket(cmdId, SERVERDATA_EXECCOMMAND, command));
              // Send empty response-value packet to flush multi-packet responses
              socket.write(encodeRconPacket(sentinelId, SERVERDATA_RESPONSE_VALUE, ''));
            }
          }
          continue;
        }

        if (pkt.id === cmdId && pkt.type === SERVERDATA_RESPONSE_VALUE) {
          responseText += pkt.body;
          clearTimeout(settleDelay);
          settleDelay = setTimeout(() => done(null, responseText.trim()), 180);
        } else if (pkt.id === sentinelId) {
          done(null, responseText.trim());
        }
      }
    });

    socket.on('error', (err) => {
      done(new Error(`RCON 連線失敗：${err.message}`));
    });

    socket.on('close', () => {
      if (!settled) {
        if (authed) done(null, responseText.trim());
        else done(new Error('RCON 連線在驗證前中斷'));
      }
    });
  });
}

module.exports = {
  encodeRconPacket,
  decodeRconPackets,
  sendRconCommand
};
