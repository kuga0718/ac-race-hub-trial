'use strict';

const crypto = require('crypto');

function sanitizeRigForGuest(r) {
  return {
    rigId: r.rigId,
    name: r.name,
    hostname: '',
    ip: '',
    lanIps: [],
    steamGuid: '',
    playerName: r.playerName,
    activeProfile: r.activeProfile || '',
    inGame: r.inGame,
    online: r.online,
    isLocal: r.isLocal,
    status: r.status,
    connectedAt: r.connectedAt,
    lastSeen: r.lastSeen,
    lastSession: r.lastSession
      ? {
          mode: r.lastSession.mode,
          trackId: r.lastSession.trackId || '',
          carId: r.lastSession.carId || '',
          launchedAt: r.lastSession.launchedAt || ''
        }
      : null,
    trackCount: r.trackCount,
    carCount: r.carCount
  };
}

class RigManager {
  constructor() {
    this.rigs = new Map(); // rigId -> rig record
    this.uiClients = new Set(); // WsConnection instances for /ws/ui
    this.pendingCommands = new Map(); // requestId -> { resolve, reject, timer, rigId, action }
    this.sessionTimers = new Map(); // rigId -> { active, paused, totalSeconds, remainingSeconds, endAt, autoKill, warn5mSent, expired, customerLabel }
    this._timerInterval = null;
    this._timerTickCount = 0;
  }

  _serializeTimer(rigId) {
    const t = this.sessionTimers.get(rigId);
    if (!t) {
      return {
        active: false,
        mode: 'countdown',
        paused: false,
        totalSeconds: 0,
        remainingSeconds: 0,
        elapsedSeconds: 0,
        endAt: null,
        startedAt: null,
        autoKill: false,
        warn5mSent: false,
        expired: false,
        customerLabel: ''
      };
    }
    const mode = t.mode === 'unlimited' ? 'unlimited' : 'countdown';
    let remainingSeconds = Number(t.remainingSeconds) || 0;
    let elapsedSeconds = Number(t.accumulatedSeconds) || 0;
    if (mode === 'unlimited') {
      if (t.active && !t.paused && t.startedAt) {
        elapsedSeconds += Math.max(0, Math.floor((Date.now() - t.startedAt) / 1000));
      }
      remainingSeconds = 0;
    } else if (t.active && !t.paused && t.endAt) {
      remainingSeconds = Math.max(0, Math.ceil((t.endAt - Date.now()) / 1000));
      elapsedSeconds = Math.max(0, (Number(t.totalSeconds) || 0) - remainingSeconds);
    }
    return {
      active: Boolean(t.active),
      mode,
      paused: Boolean(t.paused),
      totalSeconds: Number(t.totalSeconds) || 0,
      remainingSeconds,
      elapsedSeconds,
      endAt: t.endAt ? new Date(t.endAt).toISOString() : null,
      startedAt: t.startedAt ? new Date(t.startedAt).toISOString() : null,
      autoKill: mode === 'unlimited' ? false : Boolean(t.autoKill),
      warn5mSent: Boolean(t.warn5mSent),
      expired: mode === 'unlimited' ? false : Boolean(t.expired),
      customerLabel: t.customerLabel || ''
    };
  }

  setRigTimer(rigId, opts = {}) {
    const rig = this.rigs.get(rigId);
    if (!rig) throw new Error(`找不到指定機台：${rigId}`);

    const action = String(opts.action || 'start').toLowerCase();
    const prev = this.sessionTimers.get(rigId);

    if (action === 'clear' || action === 'stop') {
      this.sessionTimers.delete(rigId);
      this.broadcastRigsUpdate();
      return this._serializeTimer(rigId);
    }

    if (action === 'unlimited' || opts.unlimited === true) {
      this.sessionTimers.set(rigId, {
        active: true,
        mode: 'unlimited',
        paused: false,
        startedAt: Date.now(),
        accumulatedSeconds: 0,
        totalSeconds: 0,
        remainingSeconds: 0,
        endAt: null,
        autoKill: false,
        warn5mSent: true,
        expired: false,
        customerLabel: typeof opts.customerLabel === 'string' ? opts.customerLabel.trim().slice(0, 40) : ''
      });
      this.broadcastRigsUpdate();
      return this._serializeTimer(rigId);
    }

    if (action === 'pause') {
      if (!prev || !prev.active) throw new Error('此機台目前沒有進行中的計時器');
      if (!prev.paused) {
        if (prev.mode === 'unlimited') {
          const added = prev.startedAt ? Math.max(0, Math.floor((Date.now() - prev.startedAt) / 1000)) : 0;
          prev.accumulatedSeconds = (Number(prev.accumulatedSeconds) || 0) + added;
          prev.startedAt = null;
        } else {
          prev.remainingSeconds = Math.max(0, Math.ceil((prev.endAt - Date.now()) / 1000));
          prev.endAt = null;
        }
        prev.paused = true;
      }
      this.broadcastRigsUpdate();
      return this._serializeTimer(rigId);
    }

    if (action === 'resume') {
      if (!prev || !prev.active) throw new Error('此機台目前沒有可恢復的計時器');
      if (prev.paused) {
        prev.paused = false;
        if (prev.mode === 'unlimited') {
          prev.startedAt = Date.now();
        } else {
          prev.endAt = Date.now() + Math.max(1, prev.remainingSeconds) * 1000;
          prev.expired = false;
        }
      }
      this.broadcastRigsUpdate();
      return this._serializeTimer(rigId);
    }

    if (action === 'add') {
      const addMins = Math.max(1, Math.min(240, Number(opts.addMinutes || opts.minutes || 15)));
      const addSec = Math.round(addMins * 60);
      if (!prev || !prev.active || prev.mode === 'unlimited') {
        return this.setRigTimer(rigId, {
          action: 'start',
          minutes: addMins,
          autoKill: opts.autoKill,
          customerLabel: opts.customerLabel
        });
      }
      const curRem = prev.paused ? prev.remainingSeconds : Math.max(0, Math.ceil((prev.endAt - Date.now()) / 1000));
      const nextRem = curRem + addSec;
      prev.totalSeconds = (prev.totalSeconds || curRem) + addSec;
      prev.remainingSeconds = nextRem;
      prev.expired = false;
      if (nextRem > 300) prev.warn5mSent = false;
      if (!prev.paused) prev.endAt = Date.now() + nextRem * 1000;
      if (opts.autoKill !== undefined) prev.autoKill = Boolean(opts.autoKill);
      if (typeof opts.customerLabel === 'string') prev.customerLabel = opts.customerLabel.trim().slice(0, 40);
      this.broadcastRigsUpdate();
      return this._serializeTimer(rigId);
    }

    if (action === 'toggle_autokill') {
      if (prev && prev.mode !== 'unlimited') {
        prev.autoKill = Boolean(opts.autoKill);
        this.broadcastRigsUpdate();
      }
      return this._serializeTimer(rigId);
    }

    // Default: start a fresh countdown (supports seconds for testing or minutes for UI)
    const rawSeconds = opts.seconds !== undefined ? Number(opts.seconds) : Number(opts.minutes || 30) * 60;
    const totalSeconds = Math.max(5, Math.min(12 * 3600, Math.round(rawSeconds || 1800)));
    const nextTimer = {
      active: true,
      mode: 'countdown',
      paused: false,
      startedAt: Date.now(),
      accumulatedSeconds: 0,
      totalSeconds,
      remainingSeconds: totalSeconds,
      endAt: Date.now() + totalSeconds * 1000,
      autoKill: Boolean(opts.autoKill),
      warn5mSent: totalSeconds <= 300,
      expired: false,
      customerLabel: typeof opts.customerLabel === 'string' ? opts.customerLabel.trim().slice(0, 40) : ''
    };
    this.sessionTimers.set(rigId, nextTimer);
    this.broadcastRigsUpdate();
    return this._serializeTimer(rigId);
  }

  startTimerLoop({ onWarn, onExpire } = {}) {
    if (this._timerInterval) return;
    this._timerInterval = setInterval(() => {
      const now = Date.now();
      let hasRunning = false;
      let stateChanged = false;
      this._timerTickCount += 1;

      for (const [rigId, t] of this.sessionTimers.entries()) {
        if (!t.active || t.paused || t.expired) continue;
        hasRunning = true;
        if (t.mode === 'unlimited') continue;
        const rem = Math.max(0, Math.ceil((t.endAt - now) / 1000));
        t.remainingSeconds = rem;
        const rig = this.rigs.get(rigId);

        if (rem > 0 && rem <= 300 && !t.warn5mSent) {
          t.warn5mSent = true;
          stateChanged = true;
          const info = { rigId, rigName: rig ? rig.name : rigId, playerName: rig ? rig.playerName : '', remainingSeconds: rem };
          this.broadcastUi((forGuest) => (forGuest ? null : { type: 'rig_timer_alert', level: 'warn', ...info }));
          if (typeof onWarn === 'function') {
            try { onWarn(info); } catch {}
          }
        }

        if (rem <= 0) {
          t.remainingSeconds = 0;
          t.expired = true;
          stateChanged = true;
          const info = {
            rigId,
            rigName: rig ? rig.name : rigId,
            playerName: rig ? rig.playerName : '',
            autoKill: Boolean(t.autoKill)
          };
          this.broadcastUi((forGuest) => (forGuest ? null : { type: 'rig_timer_alert', level: 'expired', ...info }));
          if (typeof onExpire === 'function') {
            try { onExpire(info); } catch {}
          }
        }
      }

      if (stateChanged || (hasRunning && this._timerTickCount % 2 === 0)) {
        this.broadcastRigsUpdate();
      }
    }, 1000);
    if (this._timerInterval.unref) this._timerInterval.unref();
  }

  stopTimerLoop() {
    if (this._timerInterval) {
      clearInterval(this._timerInterval);
      this._timerInterval = null;
    }
  }

  handleWsConnection(conn) {
    if (conn.pathname === '/ws/agent') {
      this._attachAgent(conn);
    } else if (conn.pathname === '/ws/ui') {
      this._attachUi(conn);
    } else {
      conn.close(1008, 'Unknown WebSocket endpoint');
    }
  }

  _attachUi(conn) {
    this.uiClients.add(conn);
    const forGuest = conn.isAuthed === false;
    conn.sendJson({
      type: 'rigs_update',
      rigs: this.listRigs(forGuest)
    });
    conn.on('close', () => {
      this.uiClients.delete(conn);
    });
    conn.on('error', () => {
      this.uiClients.delete(conn);
    });
  }

  broadcastUi(payloadOrBuilder) {
    for (const ui of [...this.uiClients]) {
      if (!ui.isOpen) {
        this.uiClients.delete(ui);
        continue;
      }
      const forGuest = ui.isAuthed === false;
      const payload = typeof payloadOrBuilder === 'function' ? payloadOrBuilder(forGuest) : payloadOrBuilder;
      if (payload) ui.sendJson(payload);
    }
  }

  broadcastRigsUpdate() {
    this.broadcastUi((forGuest) => ({
      type: 'rigs_update',
      rigs: this.listRigs(forGuest)
    }));
  }

  _attachAgent(conn) {
    let boundRigId = null;

    conn.on('json', (msg) => {
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'hello') {
        const rigId = String(msg.rigId || msg.hostname || conn.remoteAddress || crypto.randomUUID()).trim();
        boundRigId = rigId;
        const prev = this.rigs.get(rigId);
        // Close previous stale socket if same rigId reconnected
        if (prev && prev.conn && prev.conn !== conn) {
          try { prev.conn.close(1000, 'Replaced by new connection'); } catch {}
        }

        const rig = {
          rigId,
          name: msg.name || msg.hostname || rigId,
          hostname: msg.hostname || '',
          ip: msg.ip || conn.remoteAddress || '',
          lanIps: Array.isArray(msg.lanIps) ? msg.lanIps : [],
          steamGuid: msg.steamGuid || '',
          playerName: msg.playerName || msg.name || rigId,
          activeProfile: msg.activeProfile || (prev ? prev.activeProfile : ''),
          acInstallDir: msg.acInstallDir || '',
          acDocumentsDir: msg.acDocumentsDir || '',
          inGame: Boolean(msg.inGame),
          online: true,
          isLocal: Boolean(msg.isLocal),
          connectedAt: new Date().toISOString(),
          lastSeen: new Date().toISOString(),
          lastSession: msg.lastSession || (prev ? prev.lastSession : null),
          assets: this._buildAssetIndex(msg.assets),
          conn
        };
        this.rigs.set(rigId, rig);
        conn.sendJson({ type: 'welcome', rigId, masterTime: new Date().toISOString() });
        this.broadcastRigsUpdate();
        return;
      }

      if (!boundRigId) return;
      const rig = this.rigs.get(boundRigId);
      if (!rig) return;

      if (msg.type === 'heartbeat') {
        const changed =
          rig.inGame !== Boolean(msg.inGame) ||
          (msg.ip && rig.ip !== msg.ip) ||
          (msg.steamGuid && rig.steamGuid !== msg.steamGuid) ||
          (msg.playerName && rig.playerName !== msg.playerName) ||
          (msg.activeProfile !== undefined && rig.activeProfile !== msg.activeProfile);
        rig.inGame = Boolean(msg.inGame);
        if (msg.ip) rig.ip = msg.ip;
        if (msg.steamGuid) rig.steamGuid = msg.steamGuid;
        if (msg.playerName) rig.playerName = msg.playerName;
        if (msg.activeProfile !== undefined) rig.activeProfile = msg.activeProfile;
        if (msg.lastSession !== undefined) rig.lastSession = msg.lastSession;
        rig.lastSeen = new Date().toISOString();
        rig.online = true;
        if (changed) {
          this.broadcastRigsUpdate();
        }
        return;
      }

      if (msg.type === 'inventory') {
        rig.assets = this._buildAssetIndex(msg.assets);
        rig.lastSeen = new Date().toISOString();
        this.broadcastRigsUpdate();
        return;
      }

      if (msg.type === 'command_result' && msg.requestId) {
        const pending = this.pendingCommands.get(msg.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingCommands.delete(msg.requestId);
          if (msg.inGame !== undefined) rig.inGame = Boolean(msg.inGame);
          if (msg.lastSession !== undefined) rig.lastSession = msg.lastSession;
          rig.lastSeen = new Date().toISOString();
          this.broadcastRigsUpdate();
          pending.resolve({
            rigId: rig.rigId,
            rigName: rig.name,
            ok: Boolean(msg.ok),
            action: msg.action || pending.action,
            result: msg.result || null,
            error: msg.error || null
          });
        }
      }
    });

    const onDisconnect = () => {
      if (!boundRigId) return;
      const rig = this.rigs.get(boundRigId);
      if (rig && rig.conn === conn) {
        rig.online = false;
        rig.inGame = false;
        rig.conn = null;
        rig.lastSeen = new Date().toISOString();
        // Reject pending commands targeting this disconnected rig
        for (const [reqId, p] of [...this.pendingCommands.entries()]) {
          if (p.rigId === boundRigId) {
            clearTimeout(p.timer);
            this.pendingCommands.delete(reqId);
            p.resolve({
              rigId: boundRigId,
              rigName: rig.name,
              ok: false,
              action: p.action,
              error: '機台已斷線'
            });
          }
        }
        this.broadcastRigsUpdate();
      }
    };

    conn.on('close', onDisconnect);
    conn.on('error', onDisconnect);
  }

  _buildAssetIndex(raw) {
    const trackKeys = new Set();
    const trackIds = new Set();
    const carIds = new Set();
    const carSkins = new Map();

    if (raw && Array.isArray(raw.tracks)) {
      for (const t of raw.tracks) {
        if (typeof t === 'string') {
          trackKeys.add(t);
          trackIds.add(t.split('::')[0]);
        } else if (t && t.id) {
          const key = t.key || (t.config ? `${t.id}::${t.config}` : t.id);
          trackKeys.add(key);
          trackIds.add(t.id);
        }
      }
    }

    if (raw && Array.isArray(raw.cars)) {
      for (const c of raw.cars) {
        if (typeof c === 'string') {
          carIds.add(c);
          carSkins.set(c, []);
        } else if (c && c.id) {
          carIds.add(c.id);
          const skins = Array.isArray(c.skins)
            ? c.skins.map((s) => (typeof s === 'string' ? s : s.id)).filter(Boolean)
            : [];
          carSkins.set(c.id, skins);
        }
      }
    }

    return {
      trackKeys,
      trackIds,
      carIds,
      carSkins,
      trackCount: trackKeys.size,
      carCount: carIds.size,
      updatedAt: new Date().toISOString()
    };
  }

  listRigs(forGuest = false) {
    const list = [...this.rigs.values()]
      .map((r) => ({
        rigId: r.rigId,
        name: r.name,
        hostname: r.hostname,
        ip: r.ip,
        lanIps: r.lanIps,
        steamGuid: r.steamGuid,
        playerName: r.playerName,
        activeProfile: r.activeProfile || '',
        timer: this._serializeTimer(r.rigId),
        inGame: r.inGame,
        online: r.online,
        isLocal: r.isLocal,
        status: !r.online ? 'offline' : (r.inGame ? 'in-game' : 'idle'),
        connectedAt: r.connectedAt,
        lastSeen: r.lastSeen,
        lastSession: r.lastSession,
        trackCount: r.assets ? r.assets.trackCount : 0,
        carCount: r.assets ? r.assets.carCount : 0
      }))
      .sort((a, b) => {
        if (a.online !== b.online) return a.online ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
    return forGuest ? list.map(sanitizeRigForGuest) : list;
  }

  validateAssets({ trackId, trackConfig = '', assignments = [], requireGuid = false }) {
    const expectedKey = trackConfig ? `${trackId}::${trackConfig}` : trackId;
    const results = [];

    for (const item of assignments) {
      const rig = this.rigs.get(item.rigId);
      if (!rig) {
        results.push({
          rigId: item.rigId,
          rigName: item.rigId,
          online: false,
          ready: false,
          missing: ['機台未註冊或不存在'],
          warnings: []
        });
        continue;
      }

      const missing = [];
      const warnings = [];

      if (!rig.online) {
        missing.push('機台目前離線');
      }

      const assets = rig.assets;
      const hasTrack = Boolean(
        !trackId ||
        (assets && (assets.trackKeys.has(expectedKey) || (!trackConfig && assets.trackIds.has(trackId))))
      );
      if (trackId && !hasTrack) {
        missing.push(`缺少賽道：${expectedKey}`);
      }

      const hasCar = Boolean(!item.carId || (assets && assets.carIds.has(item.carId)));
      if (item.carId && !hasCar) {
        missing.push(`缺少車輛：${item.carId}`);
      }

      let hasSkin = true;
      if (item.carId && item.skinId && hasCar && assets) {
        const skins = assets.carSkins.get(item.carId) || [];
        if (skins.length > 0 && !skins.includes(item.skinId)) {
          hasSkin = false;
          warnings.push(`缺少指定塗裝：${item.skinId}（將改用預設塗裝）`);
        }
      }

      const hasGuid = Boolean(rig.steamGuid);
      if (requireGuid && !hasGuid) {
        warnings.push('尚未偵測到 Steam GUID（部分多人伺服器白名單可能需要 GUID）');
      }

      results.push({
        rigId: rig.rigId,
        rigName: rig.name,
        online: rig.online,
        inGame: rig.inGame,
        steamGuid: rig.steamGuid,
        hasTrack,
        hasCar,
        hasSkin,
        hasGuid,
        ready: missing.length === 0,
        missing,
        warnings
      });
    }

    return {
      allReady: results.length > 0 && results.every((r) => r.ready),
      trackKey: expectedKey || '',
      results
    };
  }

  sendCommand(rigId, action, payload = {}, timeoutMs = 15000) {
    const rig = this.rigs.get(rigId);
    if (!rig || !rig.online || !rig.conn || !rig.conn.isOpen) {
      return Promise.resolve({
        rigId,
        rigName: rig ? rig.name : rigId,
        ok: false,
        action,
        error: '機台未連線'
      });
    }

    const requestId = crypto.randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingCommands.delete(requestId);
        resolve({
          rigId,
          rigName: rig.name,
          ok: false,
          action,
          error: '機台回應逾時'
        });
      }, timeoutMs);

      this.pendingCommands.set(requestId, { resolve, timer, rigId, action });
      rig.conn.sendJson({
        type: 'command',
        requestId,
        action,
        payload
      });
    });
  }

  async dispatchBatch(items) {
    return Promise.all(
      items.map((it) => this.sendCommand(it.rigId, it.action, it.payload, it.timeoutMs))
    );
  }
}

module.exports = { RigManager };
