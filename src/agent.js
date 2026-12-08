'use strict';

const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { URL } = require('url');

function findGitExecutable() {
  const candidates = [
    'C:\\Program Files\\Git\\cmd\\git.exe',
    'C:\\Program Files\\Git\\bin\\git.exe',
    'C:\\Program Files (x86)\\Git\\cmd\\git.exe'
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return 'git';
}
const { EventEmitter } = require('events');
const { connectWebSocket } = require('./ws');
const { scanAllAssets } = require('./scanner');
const { installModArchive, toggleMod, deleteMod } = require('./mods');
const { applyRigDrivingProfile } = require('./presets');
const {
  detectSteamGuid,
  fetchServerCspFeatures,
  isAcsRunning,
  launchGame,
  launchMultiplayer,
  updateRaceIniPlayerName,
  killGame
} = require('./launcher');

function downloadUrlToTempFile(urlStr, originalFilename, maxRedirects = 3) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch {
      return reject(new Error(`無效的下載網址：${urlStr}`));
    }
    const mod = parsed.protocol === 'https:' ? https : http;
    const ext = path.extname(originalFilename || '.zip').toLowerCase() || '.zip';
    const tmpFile = path.join(
      os.tmpdir(),
      `ac-agent-mod-${Date.now()}-${Math.random().toString(16).slice(2, 8)}${ext}`
    );

    const req = mod.get(parsed, { timeout: 600000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && maxRedirects > 0) {
        res.resume();
        const nextUrl = new URL(res.headers.location, parsed).toString();
        return downloadUrlToTempFile(nextUrl, originalFilename, maxRedirects - 1).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`下載模組失敗 (HTTP ${res.statusCode})`));
      }
      const ws = fs.createWriteStream(tmpFile);
      let bytes = 0;
      res.on('data', (chunk) => { bytes += chunk.length; });
      res.pipe(ws);
      ws.on('finish', () => {
        ws.close(() => resolve({ tmpFile, bytes }));
      });
      ws.on('error', (err) => {
        try { fs.unlinkSync(tmpFile); } catch {}
        reject(err);
      });
      res.on('error', (err) => {
        ws.destroy();
        try { fs.unlinkSync(tmpFile); } catch {}
        reject(err);
      });
    });

    req.on('timeout', () => {
      req.destroy(new Error('下載模組逾時'));
    });
    req.on('error', (err) => {
      try { fs.unlinkSync(tmpFile); } catch {}
      reject(err);
    });
  });
}

function collectSteamLibraryPaths() {
  const roots = [
    'C:\\Program Files (x86)\\Steam',
    'C:\\Program Files\\Steam',
    'D:\\Steam',
    'D:\\SteamLibrary',
    'E:\\Steam',
    'E:\\SteamLibrary',
    'F:\\Steam',
    'F:\\SteamLibrary'
  ];
  const found = new Set(roots);
  for (const r of roots) {
    const vdf = path.join(r, 'steamapps', 'libraryfolders.vdf');
    if (!fs.existsSync(vdf)) continue;
    try {
      const text = fs.readFileSync(vdf, 'utf8');
      const matches = text.matchAll(/"path"\s+"([^"]+)"/g);
      for (const m of matches) {
        const clean = m[1].replace(/\\\\/g, '\\');
        if (clean) found.add(clean);
      }
    } catch {
      // ignore
    }
  }
  return [...found];
}

function autoDetectAcPaths(cfg) {
  const updated = { ...cfg };
  if (!updated.acInstallDir) {
    for (const lib of collectSteamLibraryPaths()) {
      const candidate = path.join(lib, 'steamapps', 'common', 'assettocorsa');
      if (fs.existsSync(path.join(candidate, 'acs.exe'))) {
        updated.acInstallDir = candidate;
        break;
      }
    }
  }
  if (!updated.acDocumentsDir) {
    const docCandidates = [
      path.join(os.homedir(), 'Documents', 'Assetto Corsa'),
      path.join(os.homedir(), 'OneDrive', 'Documents', 'Assetto Corsa')
    ];
    for (const d of docCandidates) {
      if (fs.existsSync(d)) {
        updated.acDocumentsDir = d;
        break;
      }
    }
  }
  return updated;
}

function getPrioritizedLanIps() {
  const nets = os.networkInterfaces();
  const entries = [];
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        const ip = net.address;
        const lower = name.toLowerCase();
        let priority = 3;
        if (lower.includes('tailscale')) priority = 1;
        else if (lower.includes('wi-fi') || lower.includes('wlan') || lower.includes('ethernet') || lower.includes('乙太')) priority = 2;
        else if (ip.startsWith('192.168.') || ip.startsWith('10.')) priority = 2;
        else if (lower.includes('radmin') || lower.includes('vethernet') || lower.includes('nord') || ip.startsWith('169.254.')) priority = 4;
        entries.push({ ip, priority });
      }
    }
  }
  entries.sort((a, b) => a.priority - b.priority);
  return entries.map((e) => e.ip);
}

function toCompactInventory(assets) {
  return {
    tracks: (assets.tracks || []).map((t) => ({ key: t.key, id: t.id, config: t.config || '' })),
    cars: (assets.cars || []).map((c) => ({
      id: c.id,
      skins: (c.skins || []).map((s) => (typeof s === 'string' ? s : s.id)).filter(Boolean)
    }))
  };
}

class RigAgent extends EventEmitter {
  constructor(options = {}) {
    super();
    const detected = autoDetectAcPaths(options);
    const hostname = os.hostname();

    this.masterUrl = detected.masterUrl || 'ws://127.0.0.1:3000/ws/agent';
    this.rigId = detected.rigId || hostname.toLowerCase().replace(/[^a-z0-9_-]/g, '-');
    this.name = detected.name || hostname;
    this.playerName = detected.playerName || this.name;
    this.nationality = detected.nationality || 'Taiwan';
    this.acInstallDir = detected.acInstallDir || '';
    this.acDocumentsDir = detected.acDocumentsDir || '';
    this.steamGuid = detected.steamGuid || detectSteamGuid(this.acDocumentsDir);
    this.dryRun = Boolean(detected.dryRun);
    this.isLocal = Boolean(detected.isLocal);
    this.heartbeatMs = Number(detected.heartbeatMs) || 3000;
    this.reconnectMs = Number(detected.reconnectMs) || 3000;
    this.silent = Boolean(detected.silent);
    this.configFilePath = options.configFilePath || path.join(__dirname, '..', 'agent-config.json');
    this.onPlayerNameChanged = typeof options.onPlayerNameChanged === 'function' ? options.onPlayerNameChanged : null;
    this.activeProfile = detected.activeProfile || '';

    this.ws = null;
    this.stopped = false;
    this.heartbeatTimer = null;
    this.reconnectTimer = null;
    this.lastSession = null;
    this.assetCache = options.preloadedAssets || scanAllAssets(this.acInstallDir);
  }

  _log(...args) {
    if (!this.silent) console.log('[RigAgent]', ...args);
  }

  start() {
    this.stopped = false;
    this._connect();
    return this;
  }

  stop() {
    this.stopped = true;
    clearInterval(this.heartbeatTimer);
    clearTimeout(this.reconnectTimer);
    if (this.ws) {
      try { this.ws.close(1000, 'Agent stopping'); } catch {}
      this.ws = null;
    }
  }

  updateAssets(newAssets) {
    this.assetCache = newAssets || scanAllAssets(this.acInstallDir);
    if (this.ws && this.ws.isOpen()) {
      this.ws.sendJson({
        type: 'inventory',
        rigId: this.rigId,
        assets: toCompactInventory(this.assetCache)
      });
    }
  }

  _connect() {
    if (this.stopped) return;
    clearTimeout(this.reconnectTimer);
    clearInterval(this.heartbeatTimer);

    const ws = connectWebSocket(this.masterUrl);
    this.ws = ws;

    ws.on('open', () => {
      const lanIps = getPrioritizedLanIps();
      if (!this.steamGuid) {
        this.steamGuid = detectSteamGuid(this.acDocumentsDir);
      }
      this._log(`已連線至 Master: ${this.masterUrl} (機台: ${this.name}, GUID: ${this.steamGuid || '未偵測'})`);
      ws.sendJson({
        type: 'hello',
        rigId: this.rigId,
        name: this.name,
        hostname: os.hostname(),
        ip: lanIps[0] || '127.0.0.1',
        lanIps,
        steamGuid: this.steamGuid,
        playerName: this.playerName,
        activeProfile: this.activeProfile,
        acInstallDir: this.acInstallDir,
        acDocumentsDir: this.acDocumentsDir,
        inGame: this.dryRun ? false : isAcsRunning(),
        isLocal: this.isLocal,
        lastSession: this.lastSession,
        assets: toCompactInventory(this.assetCache)
      });
      this.emit('connected');

      this.heartbeatTimer = setInterval(() => {
        if (!ws.isOpen()) return;
        const ips = getPrioritizedLanIps();
        ws.sendJson({
          type: 'heartbeat',
          rigId: this.rigId,
          inGame: this.dryRun ? false : isAcsRunning(),
          ip: ips[0] || '127.0.0.1',
          steamGuid: this.steamGuid,
          playerName: this.playerName,
          activeProfile: this.activeProfile,
          lastSession: this.lastSession,
          timestamp: Date.now()
        });
      }, this.heartbeatMs);
    });

    ws.on('json', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'command') {
        this._handleCommand(msg);
      }
    });

    ws.on('error', (err) => {
      this._log(`連線異常 (${this.masterUrl}): ${err.message}`);
    });

    ws.on('close', () => {
      clearInterval(this.heartbeatTimer);
      this.emit('disconnected');
      if (!this.stopped) {
        this._log(`與 Master 斷線，${Math.round(this.reconnectMs / 1000)} 秒後重試...`);
        this.reconnectTimer = setTimeout(() => this._connect(), this.reconnectMs);
      }
    });
  }

  _resolveModDownloadUrls(payload) {
    const urls = [];
    if (payload.downloadPath && this.masterUrl) {
      try {
        const u = new URL(this.masterUrl);
        const httpProto = u.protocol === 'wss:' ? 'https:' : 'http:';
        urls.push(`${httpProto}//${u.host}${payload.downloadPath}`);
      } catch {
        // ignore
      }
    }
    if (Array.isArray(payload.fallbackUrls)) {
      for (const f of payload.fallbackUrls) {
        if (f && !urls.includes(f)) urls.push(f);
      }
    }
    return urls;
  }

  async _handleCommand(msg) {
    const { requestId, action, payload = {} } = msg;
    const cfg = {
      acInstallDir: this.acInstallDir,
      acDocumentsDir: this.acDocumentsDir,
      playerName: payload.playerName || this.playerName,
      nationality: this.nationality,
      steamGuid: payload.guid || this.steamGuid,
      defaultWeather: '3_clear',
      dryRun: this.dryRun
    };

    try {
      let result = null;
      let inGame = this.dryRun ? false : isAcsRunning();

      if (action === 'launch_single') {
        if (payload.profileId) {
          try {
            applyRigDrivingProfile(this.acDocumentsDir, { profileId: payload.profileId });
            this.activeProfile = payload.profileId;
          } catch {}
        }
        result = launchGame(cfg, payload);
        this.lastSession = {
          mode: 'single',
          trackId: payload.trackId,
          trackConfig: payload.trackConfig || '',
          carId: payload.carId,
          skinId: payload.skinId || '',
          launchedAt: new Date().toISOString()
        };
        inGame = !this.dryRun ? true : false;
      } else if (action === 'launch_multiplayer') {
        if (payload.profileId) {
          try {
            applyRigDrivingProfile(this.acDocumentsDir, { profileId: payload.profileId });
            this.activeProfile = payload.profileId;
          } catch {}
        }
        let cspFeatures = payload.cspFeatures;
        if (cspFeatures === undefined && !this.dryRun && payload.serverIp) {
          const queried = await fetchServerCspFeatures(payload.serverIp, payload.serverHttpPort || 8081, 2000);
          if (queried) cspFeatures = queried;
        }
        result = launchMultiplayer(cfg, {
          ...payload,
          cspFeatures,
          playerName: payload.playerName || this.playerName,
          guid: payload.guid || this.steamGuid
        });
        this.lastSession = {
          mode: 'multiplayer',
          serverIp: payload.serverIp,
          serverPort: payload.serverPort || 9600,
          trackId: payload.trackId || '',
          trackConfig: payload.trackConfig || '',
          carId: payload.carId,
          skinId: payload.skinId || '',
          launchedAt: new Date().toISOString()
        };
        inGame = !this.dryRun ? true : false;
      } else if (action === 'set_player_name') {
        const cleanName = String(payload.playerName || '').trim();
        if (!cleanName) throw new Error('請輸入有效的遊戲內使用者名稱');
        this.playerName = cleanName.slice(0, 40);
        // Update AC race.ini immediately so both single-player & multiplayer reflect the new name
        if (this.acDocumentsDir) {
          try {
            updateRaceIniPlayerName(this.acDocumentsDir, this.playerName);
          } catch {}
        }
        // Persist name to local config (agent-config.json on remote rigs, or master config via callback)
        if (this.onPlayerNameChanged) {
          try { this.onPlayerNameChanged(this.playerName); } catch {}
        } else if (!this.isLocal && !this.dryRun && this.configFilePath) {
          try {
            let savedCfg = {};
            if (fs.existsSync(this.configFilePath)) {
              savedCfg = JSON.parse(fs.readFileSync(this.configFilePath, 'utf8'));
            }
            savedCfg.playerName = this.playerName;
            fs.writeFileSync(this.configFilePath, JSON.stringify(savedCfg, null, 2), 'utf8');
          } catch {}
        }
        if (this.ws && this.ws.isOpen()) {
          this.ws.sendJson({
            type: 'heartbeat',
            rigId: this.rigId,
            inGame,
            playerName: this.playerName,
            activeProfile: this.activeProfile,
            lastSession: this.lastSession,
            timestamp: Date.now()
          });
        }
        this._log(`已更新遊戲顯示名稱：${this.playerName}`);
        result = { playerName: this.playerName, updated: true };
      } else if (action === 'apply_preset') {
        const applied = applyRigDrivingProfile(this.acDocumentsDir, payload || {});
        this.activeProfile = applied.profileId || 'custom';
        if (this.ws && this.ws.isOpen()) {
          this.ws.sendJson({
            type: 'heartbeat',
            rigId: this.rigId,
            inGame,
            playerName: this.playerName,
            activeProfile: this.activeProfile,
            lastSession: this.lastSession,
            timestamp: Date.now()
          });
        }
        this._log(`已套用機台駕駛預設：${applied.profileName} (${this.activeProfile})`);
        result = applied;
      } else if (action === 'kill_game') {
        result = killGame(cfg);
        inGame = false;
      } else if (action === 'rescan_assets') {
        this.assetCache = scanAllAssets(this.acInstallDir);
        const inv = toCompactInventory(this.assetCache);
        if (this.ws && this.ws.isOpen()) {
          this.ws.sendJson({ type: 'inventory', rigId: this.rigId, assets: inv });
        }
        result = { trackCount: inv.tracks.length, carCount: inv.cars.length };
      } else if (action === 'install_mod_from_url') {
        if (!this.acInstallDir) {
          throw new Error('此機台尚未設定 Assetto Corsa 安裝路徑');
        }
        if (this.isLocal) {
          this.assetCache = scanAllAssets(this.acInstallDir);
          const inv = toCompactInventory(this.assetCache);
          if (this.ws && this.ws.isOpen()) {
            this.ws.sendJson({ type: 'inventory', rigId: this.rigId, assets: inv });
          }
          result = { skippedLocal: true, trackCount: inv.tracks.length, carCount: inv.cars.length };
        } else {
          const filename = payload.filename || 'mod.zip';
          const candidateUrls = this._resolveModDownloadUrls(payload);
          if (!candidateUrls.length) {
            throw new Error('找不到可用的主控下載網址');
          }
          let downloaded = null;
          let lastErr = null;
          for (const url of candidateUrls) {
            try {
              this._log(`正在從主控下載模組：${filename} (${url})`);
              downloaded = await downloadUrlToTempFile(url, filename);
              break;
            } catch (err) {
              lastErr = err;
            }
          }
          if (!downloaded) {
            throw lastErr || new Error('下載模組失敗');
          }
          try {
            const installRes = installModArchive(this.acInstallDir, downloaded.tmpFile, filename, {
              cleanReplace: Boolean(payload.cleanReplace)
            });
            this.assetCache = scanAllAssets(this.acInstallDir);
            const inv = toCompactInventory(this.assetCache);
            if (this.ws && this.ws.isOpen()) {
              this.ws.sendJson({ type: 'inventory', rigId: this.rigId, assets: inv });
            }
            this._log(`模組同步安裝完成：${filename} (${inv.tracks.length} 賽道 / ${inv.cars.length} 車輛)`);
            result = {
              ...installRes,
              bytes: downloaded.bytes,
              trackCount: inv.tracks.length,
              carCount: inv.cars.length
            };
          } finally {
            try { fs.unlinkSync(downloaded.tmpFile); } catch {}
          }
        }
      } else if (action === 'toggle_mod') {
        if (!this.acInstallDir) throw new Error('此機台尚未設定 Assetto Corsa 安裝路徑');
        if (this.isLocal) {
          result = { skippedLocal: true };
        } else {
          try {
            const tRes = toggleMod(this.acInstallDir, payload.type, payload.id, Boolean(payload.enable));
            this.assetCache = scanAllAssets(this.acInstallDir);
            const inv = toCompactInventory(this.assetCache);
            if (this.ws && this.ws.isOpen()) {
              this.ws.sendJson({ type: 'inventory', rigId: this.rigId, assets: inv });
            }
            result = { ...tRes, trackCount: inv.tracks.length, carCount: inv.cars.length };
          } catch (e) {
            if (/找不到/.test(e.message)) {
              this.assetCache = scanAllAssets(this.acInstallDir);
              const inv = toCompactInventory(this.assetCache);
              if (this.ws && this.ws.isOpen()) {
                this.ws.sendJson({ type: 'inventory', rigId: this.rigId, assets: inv });
              }
              result = { ok: true, skippedNotFound: true, type: payload.type, id: payload.id, trackCount: inv.tracks.length, carCount: inv.cars.length };
            } else {
              throw e;
            }
          }
        }
      } else if (action === 'delete_mod') {
        if (!this.acInstallDir) throw new Error('此機台尚未設定 Assetto Corsa 安裝路徑');
        if (this.isLocal) {
          result = { skippedLocal: true };
        } else {
          let deleted = false;
          for (const isDis of [false, true]) {
            try {
              deleteMod(this.acInstallDir, payload.type, payload.id, isDis);
              deleted = true;
            } catch {}
          }
          this.assetCache = scanAllAssets(this.acInstallDir);
          const inv = toCompactInventory(this.assetCache);
          if (this.ws && this.ws.isOpen()) {
            this.ws.sendJson({ type: 'inventory', rigId: this.rigId, assets: inv });
          }
          result = { ok: true, deleted, skippedNotFound: !deleted, type: payload.type, id: payload.id, trackCount: inv.tracks.length, carCount: inv.cars.length };
        }
      } else if (action === 'self_update') {
        if (this.dryRun) {
          result = { updated: true, simulated: true, commit: 'dry-run', restarting: false };
        } else if (this.isLocal) {
          result = { skippedLocal: true, updated: false, restarting: false };
        } else {
          const repoDir = path.resolve(__dirname, '..');
          const gitExe = findGitExecutable();
          const env = { ...process.env, GCM_INTERACTIVE: 'never', GIT_TERMINAL_PROMPT: '0' };
          const pullOut = execFileSync(gitExe, ['pull', '--ff-only'], {
            cwd: repoDir,
            encoding: 'utf8',
            env,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
            timeout: 45000
          }).trim();
          let commit = '';
          let subject = '';
          try {
            commit = execFileSync(gitExe, ['rev-parse', '--short', 'HEAD'], {
              cwd: repoDir,
              encoding: 'utf8',
              stdio: ['ignore', 'pipe', 'ignore'],
              windowsHide: true
            }).trim();
            subject = execFileSync(gitExe, ['log', '-1', '--format=%s'], {
              cwd: repoDir,
              encoding: 'utf8',
              stdio: ['ignore', 'pipe', 'ignore'],
              windowsHide: true
            }).trim();
          } catch {}
          const shouldRestart = payload.restart !== false;
          this._log(`遠端更新完成 (${commit}): ${pullOut || 'Already up to date.'}`);
          result = {
            updated: true,
            commit,
            subject,
            output: pullOut || 'Already up to date.',
            restarting: shouldRestart
          };
          if (shouldRestart) {
            setTimeout(() => {
              this._log('正在自動重啟 Rig Agent 以套用新版程式...');
              process.exit(42);
            }, 900);
          }
        }
      } else {
        throw new Error(`不支援的遠端指令：${action}`);
      }

      if (this.ws && this.ws.isOpen()) {
        this.ws.sendJson({
          type: 'command_result',
          requestId,
          rigId: this.rigId,
          action,
          ok: true,
          inGame,
          lastSession: this.lastSession,
          result
        });
      }
    } catch (err) {
      if (this.ws && this.ws.isOpen()) {
        this.ws.sendJson({
          type: 'command_result',
          requestId,
          rigId: this.rigId,
          action,
          ok: false,
          error: err.message || '執行失敗'
        });
      }
    }
  }
}

function parseCliArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--master' && argv[i + 1]) out.masterUrl = argv[++i];
    else if (arg === '--name' && argv[i + 1]) out.name = argv[++i];
    else if (arg === '--rigId' && argv[i + 1]) out.rigId = argv[++i];
    else if (arg === '--playerName' && argv[i + 1]) out.playerName = argv[++i];
    else if (arg === '--guid' && argv[i + 1]) out.steamGuid = argv[++i];
    else if (arg === '--dryRun') out.dryRun = true;
  }
  return out;
}

if (require.main === module) {
  const rootDir = path.resolve(__dirname, '..');
  const cfgPath = process.env.AC_AGENT_CONFIG || path.join(rootDir, 'agent-config.json');
  let fileCfg = {};
  if (fs.existsSync(cfgPath)) {
    fileCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, ''));
  }
  const cli = parseCliArgs(process.argv.slice(2));
  const merged = {
    masterUrl: process.env.AC_MASTER_URL || 'ws://127.0.0.1:3000/ws/agent',
    ...fileCfg,
    ...cli
  };

  console.log('====================================================');
  console.log('  AC RACE HUB - Rig Agent (機台代理程式) 啟動中');
  console.log(`  目標 Master: ${merged.masterUrl}`);
  console.log(`  機台名稱:    ${merged.name || os.hostname()}`);
  console.log('====================================================');

  const agent = new RigAgent(merged);
  agent.start();
}

module.exports = { RigAgent, toCompactInventory };
