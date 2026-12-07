'use strict';

const dgram = require('dgram');
const { EventEmitter } = require('events');

// Assetto Corsa Server Plugin (ACSP) packet IDs
const ACSP = {
  NEW_SESSION: 50,
  NEW_CONNECTION: 51,
  CONNECTION_CLOSED: 52,
  CAR_UPDATE: 53,
  CAR_INFO: 54,
  END_SESSION: 55,
  CHAT: 57,
  CLIENT_LOADED: 58,
  SESSION_INFO: 59,
  ERROR: 60,
  LAP_COMPLETED: 73,
  VERSION: 56,
  CLIENT_EVENT: 130,

  // Outgoing (Plugin -> Server)
  REALTIMEPOS_INTERVAL: 200,
  GET_CAR_INFO: 201,
  SEND_CHAT: 202,
  BROADCAST_CHAT: 203,
  GET_SESSION_INFO: 204,
  SET_SESSION_INFO: 205,
  KICK_USER: 206,
  NEXT_SESSION: 207,
  RESTART_SESSION: 208,
  ADMIN_COMMAND: 209
};

const SESSION_TYPE_MAP = {
  1: 'Practice',
  2: 'Qualify',
  3: 'Race'
};

class BinaryReader {
  constructor(buf) {
    this.buf = buf;
    this.offset = 0;
  }

  remaining() {
    return this.buf.length - this.offset;
  }

  uint8() {
    if (this.remaining() < 1) return 0;
    const v = this.buf.readUInt8(this.offset);
    this.offset += 1;
    return v;
  }

  uint16() {
    if (this.remaining() < 2) return 0;
    const v = this.buf.readUInt16LE(this.offset);
    this.offset += 2;
    return v;
  }

  int32() {
    if (this.remaining() < 4) return 0;
    const v = this.buf.readInt32LE(this.offset);
    this.offset += 4;
    return v;
  }

  uint32() {
    if (this.remaining() < 4) return 0;
    const v = this.buf.readUInt32LE(this.offset);
    this.offset += 4;
    return v;
  }

  float32() {
    if (this.remaining() < 4) return 0;
    const v = this.buf.readFloatLE(this.offset);
    this.offset += 4;
    return v;
  }

  asciiString() {
    const len = this.uint8();
    if (len === 0 || this.remaining() < len) return '';
    const s = this.buf.subarray(this.offset, this.offset + len).toString('utf8');
    this.offset += len;
    return s;
  }

  utf32String() {
    const len = this.uint8();
    const byteLen = len * 4;
    if (len === 0 || this.remaining() < byteLen) return '';
    let out = '';
    for (let i = 0; i < len; i++) {
      const cp = this.buf.readUInt32LE(this.offset + i * 4);
      if (cp > 0 && cp <= 0x10ffff) {
        out += String.fromCodePoint(cp);
      }
    }
    this.offset += byteLen;
    return out;
  }
}

function encodeUtf32String(text) {
  const chars = [...String(text || '')].slice(0, 255);
  const buf = Buffer.alloc(1 + chars.length * 4);
  buf.writeUInt8(chars.length, 0);
  for (let i = 0; i < chars.length; i++) {
    buf.writeUInt32LE(chars[i].codePointAt(0) || 32, 1 + i * 4);
  }
  return buf;
}

class AcUdpPlugin extends EventEmitter {
  constructor({ listenPort = 12001, serverHost = '127.0.0.1', serverPort = 12000, realtimeIntervalMs = 500 } = {}) {
    super();
    this.listenPort = listenPort;
    this.serverHost = serverHost;
    this.serverPort = serverPort;
    this.realtimeIntervalMs = realtimeIntervalMs;

    this.socket = null;
    this.running = false;
    this.pollTimer = null;
    this.broadcastTimer = null;
    this.dirty = false;

    this.resetState();
  }

  resetState() {
    this.session = {
      sessionIndex: 0,
      sessionCount: 0,
      serverName: '',
      track: '',
      trackConfig: '',
      name: '',
      type: 1,
      typeName: 'Practice',
      timeMinutes: 0,
      laps: 0,
      waitTime: 0,
      ambientTemp: 0,
      roadTemp: 0,
      weatherGraphics: '',
      elapsedMs: 0,
      updatedAt: null
    };
    this.cars = new Map(); // carId -> car telemetry & timing object
    this.recentEvents = [];
  }

  _ensureCar(carId) {
    if (!this.cars.has(carId)) {
      this.cars.set(carId, {
        carId,
        connected: false,
        loaded: false,
        driverName: '',
        driverTeam: '',
        driverGuid: '',
        carModel: '',
        carSkin: '',
        speedKmh: 0,
        gear: 0,
        rpm: 0,
        splinePos: 0,
        laps: 0,
        lastLapMs: 0,
        bestLapMs: 0,
        totalTimeMs: 0,
        cuts: 0,
        hasCompleted: false,
        updatedAt: null
      });
    }
    return this.cars.get(carId);
  }

  _pushEvent(type, text) {
    this.recentEvents.unshift({
      time: new Date().toISOString(),
      type,
      text
    });
    if (this.recentEvents.length > 40) this.recentEvents.length = 40;
  }

  start() {
    if (this.running) return Promise.resolve();
    this.resetState();

    return new Promise((resolve, reject) => {
      const sock = dgram.createSocket('udp4');
      this.socket = sock;

      sock.on('error', (err) => {
        if (!this.running) reject(err);
        else this.emit('error', err);
      });

      sock.on('message', (msg) => {
        this._handlePacket(msg);
      });

      sock.bind(this.listenPort, '127.0.0.1', () => {
        this.running = true;
        // Request session info & realtime telemetry stream
        this.requestRealtimeInterval(this.realtimeIntervalMs);
        this.requestSessionInfo(-1);

        // Periodically refresh session elapsed time & realtime subscription (in case server restarted)
        this.pollTimer = setInterval(() => {
          if (!this.running) return;
          this.requestSessionInfo(-1);
          this.requestRealtimeInterval(this.realtimeIntervalMs);
        }, 5000);

        // Throttled state emission for UI (2 Hz)
        this.broadcastTimer = setInterval(() => {
          if (this.dirty) {
            this.dirty = false;
            this.emit('state', this.getSnapshot());
          }
        }, 500);

        resolve();
      });
    });
  }

  stop() {
    this.running = false;
    clearInterval(this.pollTimer);
    clearInterval(this.broadcastTimer);
    this.pollTimer = null;
    this.broadcastTimer = null;
    if (this.socket) {
      try { this.socket.close(); } catch {}
      this.socket = null;
    }
  }

  _send(buf) {
    if (!this.socket || !this.running) return;
    try {
      this.socket.send(buf, this.serverPort, this.serverHost);
    } catch {}
  }

  requestRealtimeInterval(intervalMs = 500) {
    const buf = Buffer.alloc(3);
    buf.writeUInt8(ACSP.REALTIMEPOS_INTERVAL, 0);
    buf.writeUInt16LE(intervalMs, 1);
    this._send(buf);
  }

  requestSessionInfo(sessionIndex = -1) {
    const buf = Buffer.alloc(3);
    buf.writeUInt8(ACSP.GET_SESSION_INFO, 0);
    buf.writeInt16LE(sessionIndex, 1);
    this._send(buf);
  }

  requestCarInfo(carId) {
    const buf = Buffer.alloc(2);
    buf.writeUInt8(ACSP.GET_CAR_INFO, 0);
    buf.writeUInt8(carId & 0xff, 1);
    this._send(buf);
  }

  sendAdminCommand(cmd) {
    const strBuf = encodeUtf32String(cmd);
    const buf = Buffer.concat([Buffer.from([ACSP.ADMIN_COMMAND]), strBuf]);
    this._send(buf);
  }

  sendKickUser(carId) {
    const buf = Buffer.alloc(2);
    buf.writeUInt8(ACSP.KICK_USER, 0);
    buf.writeUInt8(carId & 0xff, 1);
    this._send(buf);
  }

  sendNextSession() {
    this._send(Buffer.from([ACSP.NEXT_SESSION]));
  }

  sendRestartSession() {
    this._send(Buffer.from([ACSP.RESTART_SESSION]));
  }

  /**
   * Sends ACSP_SET_SESSION_INFO (205) to dynamically update a session's settings
   * (e.g. set Race WaitTime to 6 seconds to immediately trigger the 5-red-lights countdown)
   * and immediately switch to that session.
   */
  sendSetSessionInfo({ sessionIndex, name = 'Race', sessionType = 3, laps = 5, timeMinutes = 0, waitTime = 6 }) {
    const nameBuf = encodeUtf32String(String(name || 'Race'));
    const tail = Buffer.alloc(1 + 4 + 4 + 4);
    tail.writeUInt8(Number(sessionType) & 0xff, 0);
    tail.writeInt32LE(Math.max(0, Math.round(Number(laps || 0))), 1);
    tail.writeInt32LE(Math.max(0, Math.round(Number(timeMinutes || 0))), 5);
    tail.writeUInt32LE(Math.max(0, Math.round(Number(waitTime || 0))), 9);
    const buf = Buffer.concat([
      Buffer.from([ACSP.SET_SESSION_INFO, Number(sessionIndex) & 0xff]),
      nameBuf,
      tail
    ]);
    this._send(buf);
    return buf;
  }

  broadcastChat(message) {
    const strBuf = encodeUtf32String(message);
    const buf = Buffer.concat([Buffer.from([ACSP.BROADCAST_CHAT]), strBuf]);
    this._send(buf);
  }

  sendChat(carId, message) {
    const strBuf = encodeUtf32String(message);
    const buf = Buffer.concat([Buffer.from([ACSP.SEND_CHAT, carId & 0xff]), strBuf]);
    this._send(buf);
  }

  _handlePacket(buf) {
    if (!buf || buf.length < 1) return;
    const r = new BinaryReader(buf);
    const type = r.uint8();

    if (type === ACSP.NEW_SESSION || type === ACSP.SESSION_INFO) {
      r.uint8(); // protocol version
      const sessionIndex = r.uint8();
      const currentSessionIndex = r.uint8();
      const sessionCount = r.uint8();
      const serverName = r.utf32String();
      const track = r.asciiString();
      const trackConfig = r.asciiString();
      const name = r.asciiString();
      const sessionType = r.uint8();
      const timeMinutes = r.uint16();
      const laps = r.uint16();
      const waitTime = r.uint16();
      const ambientTemp = r.uint8();
      const roadTemp = r.uint8();
      const weatherGraphics = r.asciiString();
      const elapsedMs = r.int32();

      const isNew = type === ACSP.NEW_SESSION;
      if (isNew) {
        // If previous session had completed laps (especially Race), emit session_end before clearing
        const prevSnap = this.getSnapshot();
        if (prevSnap.leaderboard.some((c) => (c.laps || 0) > 0 || (c.bestLapMs || 0) > 0)) {
          this.emit('session_end', {
            session: { ...this.session },
            leaderboard: prevSnap.leaderboard
          });
        }
        for (const car of this.cars.values()) {
          car.laps = 0;
          car.lastLapMs = 0;
          car.bestLapMs = 0;
          car.totalTimeMs = 0;
          car.hasCompleted = false;
        }
        this._pushEvent('session', `切換至賽段：${name || SESSION_TYPE_MAP[sessionType] || sessionType}`);
      }

      this.session = {
        sessionIndex: currentSessionIndex,
        queriedIndex: sessionIndex,
        sessionCount,
        serverName,
        track,
        trackConfig,
        name: name || SESSION_TYPE_MAP[sessionType] || 'Session',
        type: sessionType,
        typeName: SESSION_TYPE_MAP[sessionType] || 'Practice',
        timeMinutes,
        laps,
        waitTime,
        ambientTemp,
        roadTemp,
        weatherGraphics,
        elapsedMs,
        updatedAt: new Date().toISOString()
      };

      this.emit('state', this.getSnapshot());
      return;
    }

    if (type === ACSP.NEW_CONNECTION) {
      const driverName = r.utf32String();
      const driverGuid = r.utf32String();
      const carId = r.uint8();
      const carModel = r.asciiString();
      const carSkin = r.asciiString();
      const car = this._ensureCar(carId);
      car.connected = true;
      car.loaded = false;
      car.driverName = driverName;
      car.driverGuid = driverGuid;
      car.carModel = carModel;
      car.carSkin = carSkin;
      car.updatedAt = new Date().toISOString();
      this._pushEvent('connect', `${driverName || 'Driver'} 加入房間 (#${carId} ${carModel})`);
      this.requestCarInfo(carId);
      this.emit('state', this.getSnapshot());
      return;
    }

    if (type === ACSP.CLIENT_LOADED) {
      const carId = r.uint8();
      const car = this._ensureCar(carId);
      car.connected = true;
      car.loaded = true;
      car.updatedAt = new Date().toISOString();
      this._pushEvent('loaded', `${car.driverName || 'Car #' + carId} 已進入賽道`);
      this.emit('state', this.getSnapshot());
      return;
    }

    if (type === ACSP.CONNECTION_CLOSED) {
      const driverName = r.utf32String();
      r.utf32String(); // guid
      const carId = r.uint8();
      const car = this._ensureCar(carId);
      car.connected = false;
      car.loaded = false;
      car.speedKmh = 0;
      car.rpm = 0;
      car.updatedAt = new Date().toISOString();
      this._pushEvent('disconnect', `${driverName || car.driverName || 'Car #' + carId} 已離開房間`);
      this.emit('state', this.getSnapshot());
      return;
    }

    if (type === ACSP.CAR_INFO) {
      const carId = r.uint8();
      const isConnected = r.uint8() !== 0;
      const carModel = r.utf32String();
      const carSkin = r.utf32String();
      const driverName = r.utf32String();
      const driverTeam = r.utf32String();
      const driverGuid = r.utf32String();
      const car = this._ensureCar(carId);
      car.connected = isConnected;
      if (carModel) car.carModel = carModel;
      if (carSkin) car.carSkin = carSkin;
      if (driverName) car.driverName = driverName;
      if (driverTeam) car.driverTeam = driverTeam;
      if (driverGuid) car.driverGuid = driverGuid;
      car.updatedAt = new Date().toISOString();
      this.dirty = true;
      return;
    }

    if (type === ACSP.CAR_UPDATE) {
      const carId = r.uint8();
      r.float32(); r.float32(); r.float32(); // pos x,y,z
      const vx = r.float32();
      const vy = r.float32();
      const vz = r.float32();
      const gear = r.uint8();
      const rpm = r.uint16();
      const splinePos = r.float32();

      const car = this._ensureCar(carId);
      car.connected = true;
      car.loaded = true;
      car.speedKmh = Math.round(Math.sqrt(vx * vx + vy * vy + vz * vz) * 3.6);
      car.gear = gear;
      car.rpm = rpm;
      car.splinePos = Number(Math.max(0, Math.min(1, splinePos)).toFixed(4));
      car.updatedAt = new Date().toISOString();
      this.dirty = true;
      return;
    }

    if (type === ACSP.LAP_COMPLETED) {
      const carId = r.uint8();
      const lapTime = r.uint32();
      const cuts = r.uint8();
      const car = this._ensureCar(carId);
      car.lastLapMs = lapTime;
      car.cuts = cuts;
      car.laps = (car.laps || 0) + 1;
      if (cuts === 0 && lapTime > 0 && (car.bestLapMs === 0 || lapTime < car.bestLapMs)) {
        car.bestLapMs = lapTime;
      }

      const carsCount = r.uint8();
      for (let i = 0; i < carsCount; i++) {
        const rCarId = r.uint8();
        const rTime = r.uint32();
        const rLaps = r.uint16();
        const hasCompleted = r.uint8() !== 0;
        const entry = this._ensureCar(rCarId);
        entry.laps = rLaps;
        entry.hasCompleted = hasCompleted;
        if (this.session.type === 3) {
          entry.totalTimeMs = rTime;
        } else if (rTime > 0 && (entry.bestLapMs === 0 || rTime < entry.bestLapMs)) {
          entry.bestLapMs = rTime;
        }
      }
      this._pushEvent('lap', `${car.driverName || 'Car #' + carId} 完成第 ${car.laps} 圈 (${formatLapMs(lapTime)}${cuts > 0 ? ' · 切彎無效' : ''})`);
      this.emit('lap', {
        carId,
        driverName: car.driverName || `Car #${carId}`,
        carModel: car.carModel || '',
        carSkin: car.carSkin || '',
        lapTimeMs: lapTime,
        cuts,
        laps: car.laps,
        session: { ...this.session }
      });
      this.emit('state', this.getSnapshot());
      return;
    }

    if (type === ACSP.END_SESSION) {
      const snap = this.getSnapshot();
      if (snap.leaderboard.some((c) => (c.laps || 0) > 0 || (c.bestLapMs || 0) > 0)) {
        this.emit('session_end', {
          session: { ...this.session },
          leaderboard: snap.leaderboard
        });
      }
      return;
    }

    if (type === ACSP.CHAT) {
      const carId = r.uint8();
      const msg = r.utf32String();
      const car = this.cars.get(carId);
      this._pushEvent('chat', `${(car && car.driverName) || 'Car #' + carId}: ${msg}`);
      this.emit('state', this.getSnapshot());
    }
  }

  getSnapshot() {
    const list = [...this.cars.values()].filter((c) => c.connected || c.laps > 0 || c.driverName);
    const isRace = this.session.type === 3;

    list.sort((a, b) => {
      if (a.connected !== b.connected) return a.connected ? -1 : 1;
      if (isRace) {
        const progA = (a.laps || 0) + (a.splinePos || 0);
        const progB = (b.laps || 0) + (b.splinePos || 0);
        if (progA !== progB) return progB - progA;
      } else {
        if (a.bestLapMs > 0 && b.bestLapMs > 0) return a.bestLapMs - b.bestLapMs;
        if (a.bestLapMs > 0) return -1;
        if (b.bestLapMs > 0) return 1;
      }
      return a.carId - b.carId;
    });

    const leaderboard = list.map((c, idx) => ({
      position: idx + 1,
      ...c
    }));

    return {
      udpListening: this.running,
      session: this.session,
      connectedCount: leaderboard.filter((c) => c.connected).length,
      leaderboard,
      events: this.recentEvents
    };
  }
}

function formatLapMs(ms) {
  const n = Number(ms) || 0;
  if (n <= 0) return '--:--.---';
  const mins = Math.floor(n / 60000);
  const secs = Math.floor((n % 60000) / 1000);
  const rem = n % 1000;
  return `${mins}:${String(secs).padStart(2, '0')}.${String(rem).padStart(3, '0')}`;
}

module.exports = {
  ACSP,
  AcUdpPlugin,
  encodeUtf32String,
  formatLapMs
};
