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
      ui.sendJson(payload);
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
          (msg.playerName && rig.playerName !== msg.playerName);
        rig.inGame = Boolean(msg.inGame);
        if (msg.ip) rig.ip = msg.ip;
        if (msg.steamGuid) rig.steamGuid = msg.steamGuid;
        if (msg.playerName) rig.playerName = msg.playerName;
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
