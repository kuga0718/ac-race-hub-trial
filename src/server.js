'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { URL } = require('url');
const { scanAllAssets } = require('./scanner');
const { isAcsRunning, launchGame, launchReplay, killGame, detectSteamGuid, fetchServerCspFeatures } = require('./launcher');
const { WebSocketServer } = require('./ws');
const { createAuthManager } = require('./auth');
const { RigManager } = require('./rig-manager');
const { RigAgent } = require('./agent');
const { AssettoServerManager, autoDetectAssettoServerDir } = require('./assettoserver');
const {
  getCspState,
  saveCspModule,
  applyCspQuickPreset,
  readCspRaw,
  saveCspRaw
} = require('./csp');
const {
  RIG_DRIVING_PROFILES,
  getAllPresetsState,
  saveCurrentVideo,
  saveCurrentControls,
  saveCurrentAssists,
  saveWeatherFx,
  savePresetSnapshot,
  applyPreset,
  deleteHubPreset
} = require('./presets');
const { createRecordsStore } = require('./records');
const {
  installModArchive,
  packModItemToZip,
  listManagedMods,
  toggleMod,
  deleteMod
} = require('./mods');
const {
  listReplays,
  saveTempReplay,
  deleteReplay
} = require('./replays');

const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const CONFIG_PATH = process.env.AC_HUB_CONFIG || path.join(ROOT_DIR, 'config.json');

function autoDetectPaths(cfg) {
  const updated = { ...cfg };
  if (!updated.acInstallDir) {
    const candidates = [
      'C:\\Program Files (x86)\\Steam\\steamapps\\common\\assettocorsa',
      'D:\\SteamLibrary\\steamapps\\common\\assettocorsa',
      'E:\\SteamLibrary\\steamapps\\common\\assettocorsa'
    ];
    for (const p of candidates) {
      if (fs.existsSync(path.join(p, 'acs.exe'))) {
        updated.acInstallDir = p;
        break;
      }
    }
  }
  if (!updated.acDocumentsDir) {
    const docCandidate = path.join(os.homedir(), 'Documents', 'Assetto Corsa');
    if (fs.existsSync(docCandidate)) {
      updated.acDocumentsDir = docCandidate;
    }
  }
  if (!updated.assettoServerDir) {
    updated.assettoServerDir = autoDetectAssettoServerDir('');
  }
  return updated;
}

function loadConfig() {
  let raw = {};
  if (fs.existsSync(CONFIG_PATH)) {
    raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8').replace(/^\uFEFF/, ''));
  }
  return autoDetectPaths({
    port: 3000,
    acInstallDir: '',
    acDocumentsDir: '',
    assettoServerDir: '',
    playerName: 'Driver 01',
    nationality: 'Taiwan',
    defaultWeather: '3_clear',
    dryRun: false,
    ...raw
  });
}

function saveConfig(newConfig) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(newConfig, null, 2), 'utf8');
}

function getLanIpsDetailed() {
  const nets = os.networkInterfaces();
  const entries = [];
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        const ip = net.address;
        const lower = name.toLowerCase();
        // Priority: Tailscale (1) -> Wi-Fi/Ethernet LAN (2) -> Other (3) -> Radmin/Hyper-V/NordLynx (4)
        let priority = 3;
        let kind = '其他';
        if (lower.includes('tailscale')) {
          priority = 1;
          kind = 'Tailscale';
        } else if (lower.includes('radmin') || lower.includes('vethernet') || lower.includes('nord') || ip.startsWith('169.254.')) {
          priority = 4;
          kind = 'VPN/虛擬';
        } else if (lower.includes('wi-fi') || lower.includes('wlan') || lower.includes('ethernet') || lower.includes('乙太') || ip.startsWith('192.168.') || ip.startsWith('10.')) {
          priority = 2;
          kind = '區網 LAN';
        }
        entries.push({ name, ip, kind, priority });
      }
    }
  }
  entries.sort((a, b) => a.priority - b.priority);
  return entries;
}

function getLanIps() {
  return getLanIpsDetailed().map((e) => e.ip);
}

function streamRequestToTempFile(req, originalFilename, maxBytes = 2 * 1024 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const ext = path.extname(originalFilename || '.zip').toLowerCase() || '.zip';
    const tmpFile = path.join(os.tmpdir(), `ac-hub-upload-${Date.now()}-${Math.random().toString(16).slice(2)}${ext}`);
    const ws = fs.createWriteStream(tmpFile);
    let received = 0;
    let failed = false;

    const abort = (err) => {
      if (failed) return;
      failed = true;
      ws.destroy();
      try { fs.unlinkSync(tmpFile); } catch {}
      reject(err);
    };

    req.on('data', (chunk) => {
      received += chunk.length;
      if (received > maxBytes) {
        req.destroy();
        abort(new Error('上傳檔案超過 2GB 上限'));
        return;
      }
      if (!ws.write(chunk)) {
        req.pause();
        ws.once('drain', () => req.resume());
      }
    });
    req.on('error', abort);
    ws.on('error', abort);
    req.on('end', () => {
      if (failed) return;
      ws.end(() => {
        if (received === 0) {
          try { fs.unlinkSync(tmpFile); } catch {}
          return reject(new Error('上傳檔案內容為空'));
        }
        resolve({ tmpFile, sizeBytes: received });
      });
    });
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 1024 * 1024) {
        reject(new Error('Request body too large'));
      }
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml'
};

function sanitizeRaceStateForGuest(state) {
  if (!state || typeof state !== 'object') return state;
  const safeCfg = state.config
    ? {
        serverName: state.config.serverName || '',
        trackId: state.config.trackId || '',
        trackConfig: state.config.trackConfig || '',
        cars: Array.isArray(state.config.cars) ? state.config.cars : [],
        maxClients: state.config.maxClients || 0,
        enableWeatherFx: Boolean(state.config.enableWeatherFx),
        weatherSlots: Array.isArray(state.config.weatherSlots) ? state.config.weatherSlots : []
      }
    : null;
  const safeBoard = Array.isArray(state.leaderboard)
    ? state.leaderboard.map((c) => {
        const copy = { ...c };
        delete copy.guid;
        return copy;
      })
    : [];
  return {
    ...state,
    assettoServerDir: '',
    pid: null,
    config: safeCfg,
    leaderboard: safeBoard,
    logs: [],
    lastCommandResult: null,
    lanIpOptions: []
  };
}

const GUEST_PREVIEW_GET_PATHS = new Set([
  '/api/status',
  '/api/tracks',
  '/api/cars',
  '/api/asset-image',
  '/api/rigs',
  '/api/rig-profiles',
  '/api/race/status',
  '/api/records/laps',
  '/api/records/races',
  '/api/records/export',
  '/api/mods',
  '/api/replays',
  '/api/presets',
  '/api/csp'
]);

function createServer(overrideConfig) {
  let config = overrideConfig ? { ...loadConfig(), ...overrideConfig } : loadConfig();
  let assetCache = scanAllAssets(config.acInstallDir);
  let lastSession = null;
  const auth = createAuthManager(
    () => config,
    (updated) => {
      config = updated;
      if (!overrideConfig) saveConfig(config);
    }
  );
  const rigManager = new RigManager();
  const recordsStore = createRecordsStore(config.recordsFilePath);
  const raceServer = new AssettoServerManager(() => config);

  const resolveTrackDisplayName = (trackId, trackConfig) => {
    const key = trackConfig ? `${trackId}::${trackConfig}` : trackId;
    const found = (assetCache && assetCache.tracks || []).find((t) => t.key === key || (!trackConfig && t.id === trackId));
    return found ? (found.config ? `${found.name} [${found.config}]` : found.name) : key;
  };
  const resolveCarDisplayName = (carId) => {
    const found = (assetCache && assetCache.cars || []).find((c) => c.id === carId);
    return found ? found.name : carId;
  };

  raceServer.on('state', (raceState) => {
    rigManager.broadcastUi((forGuest) => ({
      type: 'race_state',
      race: forGuest ? sanitizeRaceStateForGuest(raceState) : raceState
    }));
  });
  raceServer.on('lap', (lapInfo) => {
    const saved = recordsStore.recordLap({
      trackId: lapInfo.trackId,
      trackConfig: lapInfo.trackConfig,
      trackName: resolveTrackDisplayName(lapInfo.trackId, lapInfo.trackConfig),
      carId: lapInfo.carModel,
      carName: resolveCarDisplayName(lapInfo.carModel),
      driverName: lapInfo.driverName,
      lapTimeMs: lapInfo.lapTimeMs,
      cuts: lapInfo.cuts,
      sessionTypeName: (lapInfo.session && lapInfo.session.typeName) || 'Practice',
      serverName: lapInfo.serverName || ''
    });
    if (saved && saved.saved) {
      rigManager.broadcastUi({ type: 'records_update', kind: 'lap', record: saved.record, isTrackRecord: saved.isTrackRecord });
    }
  });
  raceServer.on('session_end', (endInfo) => {
    const entries = (endInfo.leaderboard || []).map((c) => ({
      ...c,
      carName: resolveCarDisplayName(c.carModel)
    }));
    const saved = recordsStore.recordRaceResult({
      serverName: endInfo.serverName || '',
      trackId: endInfo.trackId,
      trackConfig: endInfo.trackConfig,
      trackName: resolveTrackDisplayName(endInfo.trackId, endInfo.trackConfig),
      sessionName: (endInfo.session && endInfo.session.name) || 'Race',
      sessionTypeName: (endInfo.session && endInfo.session.typeName) || 'Race',
      entries
    });
    if (saved && saved.saved) {
      rigManager.broadcastUi({ type: 'records_update', kind: 'race', result: saved.result });
    }
  });

  rigManager.startTimerLoop({
    onWarn: (info) => {
      if (raceServer.running) {
        const label = info.playerName || info.rigName;
        raceServer.broadcastChat(`[場館提醒] ${label} (${info.rigName}) 體驗時間剩餘 5 分鐘！`).catch(() => {});
      }
    },
    onExpire: (info) => {
      if (raceServer.running) {
        const label = info.playerName || info.rigName;
        raceServer.broadcastChat(`[場館提醒] ${label} (${info.rigName}) 體驗時間已結束！`).catch(() => {});
      }
      if (info.autoKill) {
        rigManager.sendCommand(info.rigId, 'kill_game', {}).catch(() => {});
      }
    }
  });
  let localAgent = null;

  // Temporary file transfer registry for pushing mods to remote Rig Agents over HTTP
  const modTransfers = new Map(); // token -> { filePath, filename, sizeBytes, expiresAt }
  function registerModTransfer(filePath, filename, ttlMs = 15 * 60 * 1000) {
    const token = crypto.randomBytes(16).toString('hex');
    const sizeBytes = fs.existsSync(filePath) ? fs.statSync(filePath).size : 0;
    const timer = setTimeout(() => {
      const entry = modTransfers.get(token);
      if (entry) {
        modTransfers.delete(token);
        try { fs.unlinkSync(entry.filePath); } catch {}
      }
    }, ttlMs);
    timer.unref();
    modTransfers.set(token, { filePath, filename, sizeBytes, timer, expiresAt: Date.now() + ttlMs });
    return { token, sizeBytes, downloadPath: `/api/mods/download/${token}` };
  }
  function cleanupModTransfer(token, deleteFile = true) {
    const entry = modTransfers.get(token);
    if (!entry) return;
    clearTimeout(entry.timer);
    modTransfers.delete(token);
    if (deleteFile) {
      try { fs.unlinkSync(entry.filePath); } catch {}
    }
  }
  function getRemoteOnlineRigs(filterIds = null) {
    const all = [...rigManager.rigs.values()].filter((r) => r.online && !r.isLocal);
    if (Array.isArray(filterIds) && filterIds.length) {
      const set = new Set(filterIds);
      return all.filter((r) => set.has(r.rigId));
    }
    return all;
  }
  async function syncFileToRigs(filePath, filename, targetRigIds, meta = {}) {
    if (!targetRigIds.length) return [];
    const { token, downloadPath } = registerModTransfer(filePath, filename);
    const actualPort = (server.address() && server.address().port) || config.port;
    const fallbackUrls = getLanIps().map((ip) => `http://${ip}:${actualPort}${downloadPath}`);
    try {
      return await rigManager.dispatchBatch(
        targetRigIds.map((rigId) => ({
          rigId,
          action: 'install_mod_from_url',
          timeoutMs: 600000,
          payload: {
            downloadPath,
            fallbackUrls,
            filename,
            ...meta
          }
        }))
      );
    } finally {
      cleanupModTransfer(token, false);
    }
  }

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = reqUrl.pathname;

    try {
      // --- Auth Routes (always reachable so login/setup UI works) ---
      if (pathname === '/api/auth/status' && req.method === 'GET') {
        return sendJson(res, 200, auth.getStatus(req));
      }

      if (pathname === '/api/auth/login' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = auth.attemptLogin(req, body.username, body.password);
        if (!result.ok) {
          return sendJson(res, result.statusCode || 401, { ok: false, error: result.error });
        }
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'Set-Cookie': result.setCookie
        });
        return res.end(JSON.stringify({
          ok: true,
          username: result.username,
          displayName: result.displayName,
          auth: {
            ...auth.getStatus(req),
            loggedIn: true,
            username: result.username,
            displayName: result.displayName,
            users: auth.listPublicUsers()
          }
        }));
      }

      if (pathname === '/api/auth/logout' && req.method === 'POST') {
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'Set-Cookie': auth.buildSessionCookieHeader(req, '', true)
        });
        return res.end(JSON.stringify({ ok: true }));
      }

      if (pathname === '/api/auth/setup' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const alreadyConfigured = auth.hasPassword();
        if (!alreadyConfigured && auth.isFromCloudflarePublic(req)) {
          return sendJson(res, 403, {
            ok: false,
            error: '為了安全，首次設定管理員密碼必須在主控電腦本機 (http://localhost:3000) 或內網進行'
          });
        }
        if (alreadyConfigured && !auth.isAuthorized(req)) {
          return sendJson(res, 401, { ok: false, authRequired: true, error: '請先登入管理員帳號再修改密碼' });
        }
        if (body.toggleOnly && alreadyConfigured) {
          const tRes = auth.toggleAuthEnabled(Boolean(body.enabled));
          return sendJson(res, 200, { ok: true, ...tRes, auth: auth.getStatus(req) });
        }
        const saved = auth.setupOrUpdatePassword({
          username: body.username,
          displayName: body.displayName,
          password: body.password,
          enabled: body.enabled !== false
        });
        const cookie = auth.buildSessionCookieHeader(req, saved.token, false);
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'Set-Cookie': cookie
        });
        return res.end(JSON.stringify({
          ok: true,
          username: saved.username,
          displayName: saved.displayName,
          enabled: saved.enabled,
          auth: {
            ...auth.getStatus(req),
            loggedIn: true,
            username: saved.username,
            displayName: saved.displayName,
            users: saved.users
          }
        }));
      }

      // Allow one-time random token mod downloads for remote Rig Agents without cookie
      const isPublicModDownload = pathname.startsWith('/api/mods/download/') && req.method === 'GET';
      const isAuthed = auth.isAuthorized(req);
      const isGuestPreviewAllowed = req.method === 'GET' && GUEST_PREVIEW_GET_PATHS.has(pathname);

      // Global Auth Guard: ALL write/control APIs & sensitive GETs strictly require admin login
      if (pathname.startsWith('/api/') && !isPublicModDownload && !isAuthed && !isGuestPreviewAllowed) {
        return sendJson(res, 401, {
          ok: false,
          authRequired: true,
          error: '訪客預覽模式無法操作，請先登入管理員帳號'
        });
      }

      // Multi-admin management APIs (strictly admin-only after Global Auth Guard)
      if (pathname === '/api/auth/users' && req.method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          users: auth.listPublicUsers(),
          auth: auth.getStatus(req)
        });
      }

      if (pathname === '/api/auth/users' && req.method === 'POST') {
        const body = await readJsonBody(req);
        try {
          const result = auth.addOrUpdateUser({
            username: body.username,
            displayName: body.displayName,
            password: body.password
          });
          return sendJson(res, 200, {
            ok: true,
            ...result,
            auth: auth.getStatus(req)
          });
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err.message });
        }
      }

      if (pathname === '/api/auth/users/delete' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const session = auth.getSession(req);
        try {
          const result = auth.removeUser(body.username, session ? session.username : '');
          return sendJson(res, 200, {
            ok: true,
            ...result,
            auth: auth.getStatus(req)
          });
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err.message });
        }
      }

      // --- API Routes ---
      if (pathname === '/api/status' && req.method === 'GET') {
        const running = isAcsRunning();
        return sendJson(res, 200, {
          inGame: running,
          isDemo: assetCache.isDemo,
          guestMode: !isAuthed,
          acInstallDir: isAuthed ? config.acInstallDir : '',
          acDocumentsDir: isAuthed ? config.acDocumentsDir : '',
          playerName: isAuthed ? config.playerName : '',
          port: isAuthed ? config.port : 0,
          lanUrls: isAuthed ? getLanIps().map((ip) => `http://${ip}:${config.port}`) : [],
          trackCount: assetCache.tracks.length,
          carCount: assetCache.cars.length,
          lastSession
        });
      }

      if (pathname === '/api/config' && req.method === 'GET') {
        const safeConfig = { ...config };
        delete safeConfig.auth;
        return sendJson(res, 200, {
          ...safeConfig,
          auth: auth.getStatus(req)
        });
      }

      if (pathname === '/api/config' && req.method === 'POST') {
        const body = await readJsonBody(req);
        config = {
          ...config,
          acInstallDir: typeof body.acInstallDir === 'string' ? body.acInstallDir.trim() : config.acInstallDir,
          acDocumentsDir: typeof body.acDocumentsDir === 'string' ? body.acDocumentsDir.trim() : config.acDocumentsDir,
          assettoServerDir: typeof body.assettoServerDir === 'string' ? body.assettoServerDir.trim() : config.assettoServerDir,
          playerName: typeof body.playerName === 'string' && body.playerName.trim() ? body.playerName.trim() : config.playerName
        };
        saveConfig(config);
        assetCache = scanAllAssets(config.acInstallDir);
        const safeConfig = { ...config };
        delete safeConfig.auth;
        return sendJson(res, 200, {
          ok: true,
          config: { ...safeConfig, auth: auth.getStatus(req) },
          isDemo: assetCache.isDemo,
          trackCount: assetCache.tracks.length,
          carCount: assetCache.cars.length
        });
      }

      if (pathname === '/api/rescan' && req.method === 'POST') {
        assetCache = scanAllAssets(config.acInstallDir);
        if (localAgent) localAgent.updateAssets(assetCache);
        return sendJson(res, 200, {
          ok: true,
          isDemo: assetCache.isDemo,
          trackCount: assetCache.tracks.length,
          carCount: assetCache.cars.length
        });
      }

      if (pathname === '/api/tracks' && req.method === 'GET') {
        const q = (reqUrl.searchParams.get('q') || '').trim().toLowerCase();
        const tag = (reqUrl.searchParams.get('tag') || '').trim().toLowerCase();
        const country = (reqUrl.searchParams.get('country') || '').trim().toLowerCase();

        const filtered = assetCache.tracks.filter((t) => {
          if (q) {
            const hay = `${t.name} ${t.id} ${t.config} ${t.country} ${t.tags.join(' ')}`.toLowerCase();
            if (!hay.includes(q)) return false;
          }
          if (tag && !t.tags.some((x) => x.toLowerCase() === tag)) return false;
          if (country && t.country.toLowerCase() !== country) return false;
          return true;
        });

        const allTags = [...new Set(assetCache.tracks.flatMap((t) => t.tags))].sort();
        const allCountries = [...new Set(assetCache.tracks.map((t) => t.country).filter(Boolean))].sort();

        return sendJson(res, 200, {
          total: assetCache.tracks.length,
          count: filtered.length,
          tags: allTags,
          countries: allCountries,
          tracks: filtered
        });
      }

      if (pathname === '/api/cars' && req.method === 'GET') {
        const q = (reqUrl.searchParams.get('q') || '').trim().toLowerCase();
        const brand = (reqUrl.searchParams.get('brand') || '').trim().toLowerCase();
        const carClass = (reqUrl.searchParams.get('class') || '').trim().toLowerCase();

        const filtered = assetCache.cars.filter((c) => {
          if (q) {
            const hay = `${c.name} ${c.id} ${c.brand} ${c.class} ${c.tags.join(' ')}`.toLowerCase();
            if (!hay.includes(q)) return false;
          }
          if (brand && c.brand.toLowerCase() !== brand) return false;
          if (carClass && c.class.toLowerCase() !== carClass) return false;
          return true;
        });

        const allBrands = [...new Set(assetCache.cars.map((c) => c.brand).filter(Boolean))].sort();
        const allClasses = [...new Set(assetCache.cars.map((c) => c.class).filter(Boolean))].sort();

        return sendJson(res, 200, {
          total: assetCache.cars.length,
          count: filtered.length,
          brands: allBrands,
          classes: allClasses,
          cars: filtered
        });
      }

      if (pathname === '/api/asset-image' && req.method === 'GET') {
        if (!config.acInstallDir) {
          res.writeHead(404);
          return res.end('Not found');
        }
        const type = reqUrl.searchParams.get('type');
        const id = reqUrl.searchParams.get('id') || '';
        const skin = reqUrl.searchParams.get('skin') || '';
        const trackConfig = reqUrl.searchParams.get('config') || '';

        // Strict path traversal guard
        if ([id, skin, trackConfig].some((v) => v.includes('..') || v.includes('/') || v.includes('\\'))) {
          res.writeHead(400);
          return res.end('Invalid asset identifier');
        }

        let targetPath = '';
        if (type === 'car' && id && skin) {
          targetPath = path.join(config.acInstallDir, 'content', 'cars', id, 'skins', skin, 'preview.jpg');
        } else if (type === 'track' && id) {
          targetPath = trackConfig
            ? path.join(config.acInstallDir, 'content', 'tracks', id, 'ui', trackConfig, 'preview.png')
            : path.join(config.acInstallDir, 'content', 'tracks', id, 'ui', 'preview.png');
        }

        const resolvedRoot = path.resolve(config.acInstallDir, 'content');
        const resolvedTarget = path.resolve(targetPath);
        if (!targetPath || !resolvedTarget.startsWith(resolvedRoot + path.sep) || !fs.existsSync(resolvedTarget)) {
          res.writeHead(404);
          return res.end('Image not found');
        }

        const ext = path.extname(resolvedTarget).toLowerCase();
        res.writeHead(200, {
          'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
          'Cache-Control': 'public, max-age=3600'
        });
        return fs.createReadStream(resolvedTarget).pipe(res);
      }

      if (pathname === '/api/launch' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (!body.trackId || !body.carId) {
          return sendJson(res, 400, { ok: false, error: '請先選擇賽道與車輛' });
        }
        const result = launchGame(config, {
          trackId: body.trackId,
          trackConfig: body.trackConfig || '',
          carId: body.carId,
          skinId: body.skinId || '',
          sessionMode: body.sessionMode || 'practice',
          playerName: body.playerName || config.playerName,
          weather: body.weather || config.defaultWeather,
          weatherFxType: body.weatherFxType,
          weatherFxController: body.weatherFxController,
          time: body.time,
          timeMult: body.timeMult,
          trackGrip: body.trackGrip,
          ambientTemp: body.ambientTemp,
          roadTemp: body.roadTemp,
          windSpeedMin: body.windSpeedMin,
          windSpeedMax: body.windSpeedMax,
          windDirection: body.windDirection,
          autoDrive: body.autoDrive !== false
        });
        lastSession = {
          trackId: body.trackId,
          trackName: body.trackName || body.trackId,
          carId: body.carId,
          carName: body.carName || body.carId,
          skinId: body.skinId || '',
          sessionMode: body.sessionMode || 'practice',
          time: body.time || '12:00',
          trackGrip: body.trackGrip || 'optimum',
          launchedAt: new Date().toISOString()
        };
        return sendJson(res, 200, { ok: true, ...result, lastSession });
      }

      if (pathname === '/api/kill' && req.method === 'POST') {
        const result = killGame(config);
        return sendJson(res, 200, { ok: true, ...result });
      }

      // --- Stage 1 Completion: Presets & Settings APIs ---
      if (pathname === '/api/presets' && req.method === 'GET') {
        return sendJson(res, 200, getAllPresetsState(ROOT_DIR, config));
      }

      if (pathname === '/api/settings/video' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (!config.acDocumentsDir) return sendJson(res, 400, { ok: false, error: '尚未設定 AC 文件夾路徑' });
        const video = saveCurrentVideo(config.acDocumentsDir, body);
        return sendJson(res, 200, { ok: true, video });
      }

      if (pathname === '/api/settings/controls' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (!config.acDocumentsDir) return sendJson(res, 400, { ok: false, error: '尚未設定 AC 文件夾路徑' });
        const controls = saveCurrentControls(config.acDocumentsDir, body);
        return sendJson(res, 200, { ok: true, controls });
      }

      if (pathname === '/api/settings/assists' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (!config.acDocumentsDir) return sendJson(res, 400, { ok: false, error: '尚未設定 AC 文件夾路徑' });
        const assists = saveCurrentAssists(config.acDocumentsDir, body);
        return sendJson(res, 200, { ok: true, assists });
      }

      if (pathname === '/api/settings/weather-fx' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (!config.acDocumentsDir) return sendJson(res, 400, { ok: false, error: '尚未設定 AC 文件夾路徑' });
        const weatherFx = saveWeatherFx(config.acInstallDir, config.acDocumentsDir, body);
        return sendJson(res, 200, { ok: true, weatherFx });
      }

      if (pathname === '/api/presets/save' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (!config.acDocumentsDir) return sendJson(res, 400, { ok: false, error: '尚未設定 AC 文件夾路徑' });
        const saved = savePresetSnapshot(ROOT_DIR, config.acDocumentsDir, body.category, body.name);
        return sendJson(res, 200, { ok: true, saved, state: getAllPresetsState(ROOT_DIR, config) });
      }

      if (pathname === '/api/presets/apply' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (!config.acDocumentsDir) return sendJson(res, 400, { ok: false, error: '尚未設定 AC 文件夾路徑' });
        const result = applyPreset(ROOT_DIR, config.acDocumentsDir, body.category, body.presetId);
        return sendJson(res, 200, { ok: true, ...result, state: getAllPresetsState(ROOT_DIR, config) });
      }

      if (pathname === '/api/presets/delete' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = deleteHubPreset(ROOT_DIR, body.category, body.presetId);
        return sendJson(res, 200, { ok: true, ...result, state: getAllPresetsState(ROOT_DIR, config) });
      }

      // --- Stage 1 Completion + Multi-Rig Mod Sync APIs ---
      if (pathname.startsWith('/api/mods/download/') && req.method === 'GET') {
        const token = pathname.slice('/api/mods/download/'.length).trim();
        const entry = modTransfers.get(token);
        if (!entry || !fs.existsSync(entry.filePath)) {
          res.writeHead(404);
          return res.end('Transfer not found or expired');
        }
        const stat = fs.statSync(entry.filePath);
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(stat.size),
          'Content-Disposition': `attachment; filename="${encodeURIComponent(entry.filename)}"`
        });
        return fs.createReadStream(entry.filePath).pipe(res);
      }

      if (pathname === '/api/mods' && req.method === 'GET') {
        const base = listManagedMods(config.acInstallDir);
        const remoteRigs = getRemoteOnlineRigs();
        const annotate = (items, type) =>
          items.map((item) => {
            if (!item.enabled || !remoteRigs.length) {
              return { ...item, missingOnRigs: [] };
            }
            const missingOnRigs = remoteRigs
              .filter((r) => {
                if (!r.assets) return true;
                return type === 'car'
                  ? !r.assets.carIds.has(item.id)
                  : !r.assets.trackIds.has(item.id);
              })
              .map((r) => ({ rigId: r.rigId, name: r.name }));
            return { ...item, missingOnRigs };
          });
        const cars = annotate(base.cars, 'car');
        const tracks = annotate(base.tracks, 'track');
        const allEnabled = [...cars, ...tracks].filter((x) => x.enabled);
        const missingItemsCount = allEnabled.filter((x) => x.missingOnRigs && x.missingOnRigs.length > 0).length;
        const nonKunosCount = allEnabled.filter((x) => !x.isKunos).length;
        return sendJson(res, 200, {
          ...base,
          extractors: isAuthed ? base.extractors : {},
          cars,
          tracks,
          summary: {
            remoteOnlineCount: remoteRigs.length,
            missingItemsCount,
            nonKunosCount,
            isUnified: remoteRigs.length > 0 && missingItemsCount === 0
          },
          remoteOnlineRigs: remoteRigs.map((r) => ({ rigId: r.rigId, name: r.name, ip: isAuthed ? r.ip : '' }))
        });
      }

      if (pathname === '/api/mods/upload' && req.method === 'POST') {
        const rawHeader = req.headers['x-filename'] || reqUrl.searchParams.get('filename') || 'mod.zip';
        let filename = 'mod.zip';
        try {
          filename = decodeURIComponent(String(rawHeader));
        } catch {
          filename = String(rawHeader);
        }
        const syncHeader = String(req.headers['x-sync-rigs'] || reqUrl.searchParams.get('syncRigs') || '').trim();
        const cleanReplace = String(req.headers['x-clean-replace'] || reqUrl.searchParams.get('cleanReplace') || '1').trim() !== '0';
        const { tmpFile } = await streamRequestToTempFile(req, filename);
        try {
          const result = installModArchive(config.acInstallDir, tmpFile, filename, { cleanReplace });
          assetCache = scanAllAssets(config.acInstallDir);
          if (localAgent) localAgent.updateAssets(assetCache);

          let syncResults = null;
          if (syncHeader) {
            const filterIds = syncHeader.toLowerCase() === 'all'
              ? null
              : syncHeader.split(',').map((s) => s.trim()).filter(Boolean);
            const targets = getRemoteOnlineRigs(filterIds).map((r) => r.rigId);
            syncResults = targets.length
              ? await syncFileToRigs(tmpFile, filename, targets, { source: 'upload', cleanReplace })
              : [];
          }

          return sendJson(res, 200, {
            ...result,
            trackCount: assetCache.tracks.length,
            carCount: assetCache.cars.length,
            syncResults
          });
        } finally {
          try { fs.unlinkSync(tmpFile); } catch {}
        }
      }

      if (pathname === '/api/mods/sync-item' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const type = String(body.type || '').trim();
        const id = String(body.id || '').trim();
        if (!['car', 'track'].includes(type) || !id) {
          return sendJson(res, 400, { ok: false, error: '請指定要同步的模組類型 (car/track) 與 ID' });
        }

        const filterIds = body.all ? null : (Array.isArray(body.rigIds) && body.rigIds.length ? body.rigIds : null);
        const candidates = getRemoteOnlineRigs(filterIds);
        if (!candidates.length) {
          return sendJson(res, 400, { ok: false, error: '目前沒有在線的遠端模擬器分機可供同步' });
        }

        const targets = [];
        const skippedAlreadyHave = [];
        for (const r of candidates) {
          const hasIt = r.assets && (type === 'car' ? r.assets.carIds.has(id) : r.assets.trackIds.has(id));
          if (!body.force && hasIt) {
            skippedAlreadyHave.push({ rigId: r.rigId, rigName: r.name });
          } else {
            targets.push(r.rigId);
          }
        }

        if (!targets.length) {
          return sendJson(res, 200, {
            ok: true,
            type,
            id,
            alreadySynced: true,
            skippedAlreadyHave,
            results: []
          });
        }

        const packed = packModItemToZip(config.acInstallDir, type, id);
        const cleanReplace = Boolean(body.cleanReplace !== undefined ? body.cleanReplace : body.force);
        try {
          const results = await syncFileToRigs(packed.zipPath, packed.filename, targets, { type, id, cleanReplace });
          return sendJson(res, 200, {
            ok: results.every((r) => r.ok),
            type,
            id,
            sizeBytes: packed.sizeBytes,
            skippedAlreadyHave,
            results
          });
        } finally {
          try { fs.unlinkSync(packed.zipPath); } catch {}
        }
      }

      if (pathname === '/api/mods/unify' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const mode = String(body.mode || 'missing').trim(); // 'missing' | 'overwrite_mods'
        const remoteRigs = getRemoteOnlineRigs();
        if (!remoteRigs.length) {
          return sendJson(res, 400, { ok: false, error: '目前沒有在線的遠端模擬器分機可供統一同步' });
        }
        const base = listManagedMods(config.acInstallDir);
        const enabledItems = [
          ...base.tracks.filter((t) => t.enabled).map((t) => ({ ...t, type: 'track' })),
          ...base.cars.filter((c) => c.enabled).map((c) => ({ ...c, type: 'car' }))
        ];

        const tasks = [];
        for (const item of enabledItems) {
          if (mode === 'overwrite_mods') {
            if (item.isKunos && !body.includeKunos) continue;
            tasks.push({
              type: item.type,
              id: item.id,
              name: item.name,
              rigIds: remoteRigs.map((r) => r.rigId),
              cleanReplace: true
            });
          } else {
            if (body.modsOnly && item.isKunos) continue;
            const missingRigIds = remoteRigs
              .filter((r) => {
                if (!r.assets) return true;
                return item.type === 'car' ? !r.assets.carIds.has(item.id) : !r.assets.trackIds.has(item.id);
              })
              .map((r) => r.rigId);
            if (missingRigIds.length) {
              tasks.push({
                type: item.type,
                id: item.id,
                name: item.name,
                rigIds: missingRigIds,
                cleanReplace: true
              });
            }
          }
        }

        if (!tasks.length) {
          return sendJson(res, 200, {
            ok: true,
            mode,
            syncedItems: [],
            message: mode === 'overwrite_mods'
              ? '目前主控沒有第三方非原廠 Mod 需要強制覆蓋更新'
              : '所有在線分機的賽道與車輛皆已與主控台 100% 統一！'
          });
        }

        const syncedItems = [];
        for (const t of tasks) {
          try {
            const packed = packModItemToZip(config.acInstallDir, t.type, t.id);
            try {
              const results = await syncFileToRigs(packed.zipPath, packed.filename, t.rigIds, {
                type: t.type,
                id: t.id,
                cleanReplace: t.cleanReplace
              });
              syncedItems.push({
                type: t.type,
                id: t.id,
                name: t.name,
                sizeBytes: packed.sizeBytes,
                ok: results.every((r) => r.ok),
                results
              });
            } finally {
              try { fs.unlinkSync(packed.zipPath); } catch {}
            }
          } catch (err) {
            syncedItems.push({
              type: t.type,
              id: t.id,
              name: t.name,
              ok: false,
              error: err.message
            });
          }
        }

        return sendJson(res, 200, {
          ok: syncedItems.every((s) => s.ok),
          mode,
          syncedItems
        });
      }

      if (pathname === '/api/mods/sync-missing' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const trackId = String(body.trackId || '').trim();
        const trackConfig = String(body.trackConfig || '').trim();
        const assignments = Array.isArray(body.assignments) ? body.assignments : [];

        const initialVal = rigManager.validateAssets({
          trackId,
          trackConfig,
          assignments,
          requireGuid: Boolean(body.requireGuid)
        });

        // Collect unique missing items -> set of remote online rigIds needing each item
        const missingMap = new Map(); // "track:id" or "car:id" -> { type, id, rigIds: Set }
        const addMissing = (type, id, rigId) => {
          if (!id || !rigId) return;
          const rig = rigManager.rigs.get(rigId);
          if (!rig || !rig.online || rig.isLocal) return;
          const key = `${type}:${id}`;
          if (!missingMap.has(key)) missingMap.set(key, { type, id, rigIds: new Set() });
          missingMap.get(key).rigIds.add(rigId);
        };

        for (const item of initialVal.results || []) {
          if (!item.online) continue;
          if (trackId && item.hasTrack === false) {
            addMissing('track', trackId, item.rigId);
          }
          const assign = assignments.find((a) => a.rigId === item.rigId);
          if (assign && assign.carId && item.hasCar === false) {
            addMissing('car', assign.carId, item.rigId);
          }
        }

        if (!missingMap.size) {
          return sendJson(res, 200, {
            ok: true,
            syncedItems: [],
            message: '所有在線遠端分機皆已具備所需賽道與車輛，無需同步',
            validation: initialVal
          });
        }

        const syncedItems = [];
        for (const task of missingMap.values()) {
          const rigIds = [...task.rigIds];
          try {
            const packed = packModItemToZip(config.acInstallDir, task.type, task.id);
            try {
              const results = await syncFileToRigs(packed.zipPath, packed.filename, rigIds, {
                type: task.type,
                id: task.id
              });
              syncedItems.push({
                type: task.type,
                id: task.id,
                sizeBytes: packed.sizeBytes,
                ok: results.every((r) => r.ok),
                results
              });
            } finally {
              try { fs.unlinkSync(packed.zipPath); } catch {}
            }
          } catch (err) {
            syncedItems.push({
              type: task.type,
              id: task.id,
              ok: false,
              error: err.message
            });
          }
        }

        const finalVal = rigManager.validateAssets({
          trackId,
          trackConfig,
          assignments,
          requireGuid: Boolean(body.requireGuid)
        });

        return sendJson(res, 200, {
          ok: syncedItems.every((s) => s.ok),
          syncedItems,
          validation: finalVal
        });
      }

      if (pathname === '/api/mods/toggle' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const enable = Boolean(body.enable);
        const result = toggleMod(config.acInstallDir, body.type, body.id, enable);
        assetCache = scanAllAssets(config.acInstallDir);
        if (localAgent) localAgent.updateAssets(assetCache);
        let syncResults = null;
        if (body.syncRigs) {
          const targets = getRemoteOnlineRigs().map((r) => r.rigId);
          syncResults = targets.length
            ? await rigManager.dispatchBatch(
                targets.map((rigId) => ({
                  rigId,
                  action: 'toggle_mod',
                  payload: { type: body.type, id: body.id, enable }
                }))
              )
            : [];
        }
        return sendJson(res, 200, {
          ...result,
          trackCount: assetCache.tracks.length,
          carCount: assetCache.cars.length,
          syncResults
        });
      }

      if (pathname === '/api/mods/delete' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = deleteMod(config.acInstallDir, body.type, body.id, Boolean(body.disabled));
        assetCache = scanAllAssets(config.acInstallDir);
        if (localAgent) localAgent.updateAssets(assetCache);
        let syncResults = null;
        if (body.syncRigs) {
          const targets = getRemoteOnlineRigs().map((r) => r.rigId);
          syncResults = targets.length
            ? await rigManager.dispatchBatch(
                targets.map((rigId) => ({
                  rigId,
                  action: 'delete_mod',
                  payload: { type: body.type, id: body.id }
                }))
              )
            : [];
        }
        return sendJson(res, 200, {
          ...result,
          trackCount: assetCache.tracks.length,
          carCount: assetCache.cars.length,
          syncResults
        });
      }

      // --- Stage 1 Completion: Replay Browser & Launcher APIs ---
      if (pathname === '/api/replays' && req.method === 'GET') {
        const replays = listReplays(config.acDocumentsDir);
        return sendJson(res, 200, { count: replays.length, replays });
      }

      if (pathname === '/api/replays/launch' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = launchReplay(config, body.relativePath);
        return sendJson(res, 200, { ok: true, ...result });
      }

      if (pathname === '/api/replays/save-temp' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = saveTempReplay(config.acDocumentsDir, body.relativePath, body.newName);
        return sendJson(res, 200, result);
      }

      if (pathname === '/api/replays/delete' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = deleteReplay(config.acDocumentsDir, body.relativePath);
        return sendJson(res, 200, result);
      }

      // --- Stage 2: Multi-Rig Control & Asset Validation APIs ---
      if (pathname === '/api/rigs' && req.method === 'GET') {
        if (!isAuthed) {
          return sendJson(res, 200, {
            masterWsUrls: [],
            lanIpOptions: [],
            rigs: rigManager.listRigs(true),
            profiles: RIG_DRIVING_PROFILES
          });
        }
        const detailed = getLanIpsDetailed();
        const ips = detailed.map((d) => d.ip);
        return sendJson(res, 200, {
          masterWsUrls: ips.map((ip) => `ws://${ip}:${config.port}/ws/agent`),
          lanIpOptions: detailed.map((d) => ({ ip: d.ip, name: d.name, kind: d.kind })),
          rigs: rigManager.listRigs(false),
          profiles: RIG_DRIVING_PROFILES
        });
      }

      if (pathname === '/api/rig-profiles' && req.method === 'GET') {
        return sendJson(res, 200, { profiles: RIG_DRIVING_PROFILES });
      }

      if (pathname === '/api/rigs/rename' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const rigId = String(body.rigId || '').trim();
        const playerName = String(body.playerName || '').trim();
        if (!rigId || !playerName) {
          return sendJson(res, 400, { ok: false, error: '請指定機台並輸入新的遊戲內使用者名稱' });
        }
        const rig = rigManager.rigs.get(rigId);
        if (!rig) {
          return sendJson(res, 404, { ok: false, error: `找不到機台：${rigId}` });
        }
        if (rig.online) {
          const cmdRes = await rigManager.sendCommand(rigId, 'set_player_name', { playerName });
          if (!cmdRes.ok) {
            return sendJson(res, 500, { ok: false, error: cmdRes.error || '更新機台名稱失敗' });
          }
          rig.playerName = playerName.slice(0, 40);
          rigManager.broadcastRigsUpdate();
          return sendJson(res, 200, {
            ok: true,
            rigId,
            playerName: rig.playerName,
            rigs: rigManager.listRigs(false)
          });
        }
        rig.playerName = playerName.slice(0, 40);
        rigManager.broadcastRigsUpdate();
        return sendJson(res, 200, {
          ok: true,
          rigId,
          playerName: rig.playerName,
          offlineUpdated: true,
          rigs: rigManager.listRigs(false)
        });
      }

      if (pathname === '/api/rigs/apply-preset' && req.method === 'POST') {
        const body = await readJsonBody(req);
        let rigIds = Array.isArray(body.rigIds) ? body.rigIds : (body.rigId ? [body.rigId] : []);
        if (body.all) {
          rigIds = rigManager.listRigs().filter((r) => r.online).map((r) => r.rigId);
        }
        if (!rigIds.length) {
          return sendJson(res, 400, { ok: false, error: '請指定至少一台在線機台' });
        }
        const payload = {
          profileId: body.profileId || '',
          assists: body.assists || undefined,
          controls: body.controls || undefined,
          video: body.video || undefined
        };
        if (!payload.profileId && !payload.assists && !payload.controls && !payload.video) {
          return sendJson(res, 400, { ok: false, error: '請選擇駕駛難度預設或提供要同步的設定項目' });
        }
        const results = await rigManager.dispatchBatch(
          rigIds.map((rigId) => ({ rigId, action: 'apply_preset', payload }))
        );
        return sendJson(res, 200, {
          ok: results.every((r) => r.ok),
          results,
          rigs: rigManager.listRigs(false)
        });
      }

      if (pathname === '/api/rigs/timer' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const rigId = String(body.rigId || '').trim();
        if (!rigId) {
          return sendJson(res, 400, { ok: false, error: '請指定要設定計時器的機台' });
        }
        try {
          const timer = rigManager.setRigTimer(rigId, body);
          return sendJson(res, 200, {
            ok: true,
            rigId,
            timer,
            rigs: rigManager.listRigs(false)
          });
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err.message });
        }
      }

      if (pathname === '/api/rigs/validate' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const validation = rigManager.validateAssets({
          trackId: body.trackId || '',
          trackConfig: body.trackConfig || '',
          assignments: Array.isArray(body.assignments) ? body.assignments : [],
          requireGuid: Boolean(body.requireGuid)
        });
        return sendJson(res, 200, { ok: true, ...validation });
      }

      if (pathname === '/api/rigs/launch-single' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const assignments = Array.isArray(body.assignments) ? body.assignments : [];
        if (!body.trackId || !assignments.length) {
          return sendJson(res, 400, { ok: false, error: '請先選擇賽道與至少一台機台' });
        }
        const validation = rigManager.validateAssets({
          trackId: body.trackId,
          trackConfig: body.trackConfig || '',
          assignments
        });
        if (!body.force && !validation.allReady) {
          return sendJson(res, 409, {
            ok: false,
            error: '部分機台缺少模組或離線，已阻止啟動（可檢查缺件或強制啟動）',
            validation
          });
        }
        const results = await rigManager.dispatchBatch(
          assignments.map((a) => ({
            rigId: a.rigId,
            action: 'launch_single',
            payload: {
              trackId: body.trackId,
              trackConfig: body.trackConfig || '',
              carId: a.carId,
              skinId: a.skinId || '',
              playerName: a.playerName || undefined,
              profileId: a.profileId || '',
              sessionMode: body.sessionMode || 'practice',
              weather: body.weather || config.defaultWeather,
              weatherFxType: body.weatherFxType,
              weatherFxController: body.weatherFxController,
              time: body.time,
              timeMult: body.timeMult,
              trackGrip: body.trackGrip,
              ambientTemp: body.ambientTemp,
              roadTemp: body.roadTemp,
              windSpeedMin: body.windSpeedMin,
              windSpeedMax: body.windSpeedMax,
              autoDrive: body.autoDrive !== false
            }
          }))
        );
        return sendJson(res, 200, { ok: results.every((r) => r.ok), results, validation });
      }

      if (pathname === '/api/rigs/launch-multiplayer' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const assignments = Array.isArray(body.assignments) ? body.assignments : [];
        if (!body.serverIp || !assignments.length) {
          return sendJson(res, 400, { ok: false, error: '請填寫多人伺服器 IP 並勾選至少一台機台' });
        }
        const validation = rigManager.validateAssets({
          trackId: body.trackId || '',
          trackConfig: body.trackConfig || '',
          assignments,
          requireGuid: true
        });
        if (!body.force && !validation.allReady) {
          return sendJson(res, 409, {
            ok: false,
            error: '部分機台缺少賽道／車輛模組或離線，請先補齊模組後再進房',
            validation
          });
        }
        const results = await rigManager.dispatchBatch(
          assignments.map((a) => ({
            rigId: a.rigId,
            action: 'launch_multiplayer',
            payload: {
              serverIp: body.serverIp,
              serverPort: Number(body.serverPort || 9600),
              serverHttpPort: Number(body.serverHttpPort || 8081),
              serverName: body.serverName || 'AC RACE HUB Server',
              password: body.password || '',
              trackId: body.trackId || '',
              trackConfig: body.trackConfig || '',
              carId: a.carId,
              skinId: a.skinId || '',
              playerName: a.playerName || undefined,
              profileId: a.profileId || '',
              team: a.team || '',
              autoDrive: body.autoDrive !== false
            }
          }))
        );
        return sendJson(res, 200, { ok: results.every((r) => r.ok), results, validation });
      }

      if (pathname === '/api/rigs/kill' && req.method === 'POST') {
        const body = await readJsonBody(req);
        let rigIds = Array.isArray(body.rigIds) ? body.rigIds : [];
        if (body.all) {
          rigIds = rigManager.listRigs().filter((r) => r.online).map((r) => r.rigId);
        }
        if (!rigIds.length) {
          return sendJson(res, 400, { ok: false, error: '沒有可關閉的線上機台' });
        }
        const results = await rigManager.dispatchBatch(
          rigIds.map((rigId) => ({ rigId, action: 'kill_game', payload: {} }))
        );
        return sendJson(res, 200, { ok: results.every((r) => r.ok), results });
      }

      if (pathname === '/api/rigs/rescan' && req.method === 'POST') {
        const body = await readJsonBody(req);
        let rigIds = Array.isArray(body.rigIds) ? body.rigIds : [];
        if (body.all) {
          rigIds = rigManager.listRigs().filter((r) => r.online).map((r) => r.rigId);
        }
        const results = await rigManager.dispatchBatch(
          rigIds.map((rigId) => ({ rigId, action: 'rescan_assets', payload: {}, timeoutMs: 30000 }))
        );
        return sendJson(res, 200, { ok: results.every((r) => r.ok), results });
      }

      if (pathname === '/api/rigs/update' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const filterIds = body.all ? null : (Array.isArray(body.rigIds) && body.rigIds.length ? body.rigIds : null);
        const targets = getRemoteOnlineRigs(filterIds).map((r) => r.rigId);
        if (!targets.length) {
          return sendJson(res, 400, { ok: false, error: '沒有可遠端更新的在線模擬器分機' });
        }
        const results = await rigManager.dispatchBatch(
          targets.map((rigId) => ({
            rigId,
            action: 'self_update',
            payload: { restart: body.restart !== false },
            timeoutMs: 60000
          }))
        );
        return sendJson(res, 200, { ok: results.every((r) => r.ok), results });
      }

      // --- Historical Lap Records & Race Results APIs ---
      if (pathname === '/api/records/laps' && req.method === 'GET') {
        const trackKey = reqUrl.searchParams.get('trackKey') || '';
        const carId = reqUrl.searchParams.get('carId') || '';
        const search = reqUrl.searchParams.get('search') || '';
        const limit = Number(reqUrl.searchParams.get('limit') || 100);
        return sendJson(res, 200, recordsStore.listLaps({ trackKey, carId, search, limit }));
      }

      if (pathname === '/api/records/races' && req.method === 'GET') {
        const limit = Number(reqUrl.searchParams.get('limit') || 50);
        return sendJson(res, 200, recordsStore.listRaceResults(limit));
      }

      if (pathname === '/api/records/export' && req.method === 'GET') {
        const kind = reqUrl.searchParams.get('type') || 'laps';
        if (kind === 'race') {
          const id = reqUrl.searchParams.get('id') || '';
          const exported = recordsStore.exportRaceResultCsv(id);
          if (!exported) return sendJson(res, 404, { ok: false, error: '找不到指定的比賽成績單' });
          res.writeHead(200, {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': `attachment; filename="${exported.filename}"`,
            'Cache-Control': 'no-store'
          });
          return res.end(exported.csv);
        }
        const trackKey = reqUrl.searchParams.get('trackKey') || '';
        const carId = reqUrl.searchParams.get('carId') || '';
        const csv = recordsStore.exportLapsCsv({ trackKey, carId });
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="lap-records.csv"',
          'Cache-Control': 'no-store'
        });
        return res.end(csv);
      }

      if (pathname === '/api/records/save-current' && req.method === 'POST') {
        const st = raceServer.getState();
        const rt = st.config || {};
        const entries = (st.leaderboard || []).map((c) => ({
          ...c,
          carName: resolveCarDisplayName(c.carModel)
        }));
        if (!entries.length) {
          return sendJson(res, 400, { ok: false, error: '目前場上尚無可儲存的車手成績' });
        }
        const saved = recordsStore.recordRaceResult({
          serverName: rt.serverName || (st.session && st.session.serverName) || 'AC RACE HUB',
          trackId: rt.trackId || (st.session && st.session.track) || '',
          trackConfig: rt.trackConfig || (st.session && st.session.trackConfig) || '',
          trackName: resolveTrackDisplayName(rt.trackId || (st.session && st.session.track) || '', rt.trackConfig || ''),
          sessionName: (st.session && st.session.name) || 'Race',
          sessionTypeName: (st.session && st.session.typeName) || 'Race',
          entries
        });
        rigManager.broadcastUi({ type: 'records_update', kind: 'race', result: saved.result });
        return sendJson(res, 200, { ok: true, ...saved });
      }

      if (pathname === '/api/records/delete' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const kind = body.type || 'lap';
        const id = String(body.id || '').trim();
        if (!id) return sendJson(res, 400, { ok: false, error: '請指定要刪除的紀錄 ID' });
        const result = kind === 'race' ? recordsStore.deleteRaceResult(id) : recordsStore.deleteLapRecord(id);
        if (!result.ok) return sendJson(res, 404, result);
        rigManager.broadcastUi({ type: 'records_update', kind });
        return sendJson(res, 200, result);
      }

      // --- Stage 3: AssettoServer Lifecycle & Live Race Control APIs ---
      if (pathname === '/api/race/status' && req.method === 'GET') {
        if (!isAuthed) {
          return sendJson(res, 200, sanitizeRaceStateForGuest(raceServer.getState()));
        }
        const detailed = getLanIpsDetailed();
        return sendJson(res, 200, {
          ...raceServer.getState(),
          lanIpOptions: detailed.map((d) => ({ ip: d.ip, name: d.name, kind: d.kind }))
        });
      }

      if (pathname === '/api/race/start' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (!body.trackId) {
          return sendJson(res, 400, { ok: false, error: '請先選擇開房賽道' });
        }

        // Build entry_list from explicit carPool, entries, or rig assignments.
        // Offline rigs NEVER block starting the race server!
        const assignments = Array.isArray(body.assignments) ? body.assignments : [];
        const carPool = Array.isArray(body.carPool)
          ? body.carPool.filter((c) => c && c.carId)
          : [];
        let entries = Array.isArray(body.entries) ? body.entries : [];
        const allRigs = rigManager.listRigs();

        if (!entries.length && carPool.length) {
          const poolCarIds = new Set(carPool.map((c) => c.carId));
          const usedPerCar = new Map();
          // Reserve explicit rig entries first when a rig has custom ballast/restrictor set
          for (const a of assignments) {
            if (!a || !a.carId || !poolCarIds.has(a.carId)) continue;
            const b = Math.max(0, Math.min(250, Number(a.ballast || 0)));
            const r = Math.max(0, Math.min(100, Number(a.restrictor || 0)));
            if (b > 0 || r > 0) {
              const rig = allRigs.find((x) => x.rigId === a.rigId);
              entries.push({
                model: a.carId,
                skin: a.skinId || '',
                driverName: a.playerName || (rig ? rig.playerName : ''),
                team: a.team || '',
                guid: (rig && rig.steamGuid) || '',
                ballast: b,
                restrictor: r
              });
              usedPerCar.set(a.carId, (usedPerCar.get(a.carId) || 0) + 1);
            }
          }
          for (const item of carPool) {
            const slots = Math.min(32, Math.max(1, Number(item.slots || 2)));
            const remain = Math.max(0, slots - (usedPerCar.get(item.carId) || 0));
            for (let i = 0; i < remain; i++) {
              entries.push({
                model: item.carId,
                skin: item.skinId || '',
                driverName: '',
                team: '',
                guid: '',
                ballast: 0,
                restrictor: 0
              });
            }
          }
        }

        if (!entries.length && assignments.length) {
          entries = assignments
            .filter((a) => a && a.carId)
            .map((a) => {
              const rig = allRigs.find((r) => r.rigId === a.rigId);
              return {
                model: a.carId,
                skin: a.skinId || '',
                driverName: a.playerName || (rig ? rig.playerName : ''),
                team: a.team || '',
                guid: (rig && rig.steamGuid) || '',
                ballast: Number(a.ballast || 0),
                restrictor: Number(a.restrictor || 0)
              };
            });
        }
        // Only merge extraCarIds when explicit carPool wasn't set
        if (!carPool.length && Array.isArray(body.extraCarIds) && body.extraCarIds.length) {
          const existingModels = new Set(entries.map((e) => e.model));
          for (const carId of body.extraCarIds) {
            if (carId && !existingModels.has(carId)) {
              entries.push({ model: carId, skin: '' });
              existingModels.add(carId);
            }
          }
        }
        if (!entries.length && body.fallbackCarId) {
          entries = [{ model: body.fallbackCarId, skin: body.fallbackSkinId || '' }];
        }
        if (!entries.length && assetCache && assetCache.cars && assetCache.cars.length) {
          const firstCar = assetCache.cars[0];
          entries = [{ model: firstCar.id, skin: firstCar.defaultSkin || '' }];
        }
        if (!entries.length) {
          return sendJson(res, 400, { ok: false, error: '請至少加入一款車輛到伺服器車池或選擇預設車輛' });
        }

        // Always start AssettoServer first; never block server start due to an offline/missing rig
        const startResult = await raceServer.startServer({
          ...body,
          entries
        });

        let validation = null;
        let rigResults = null;
        const skippedRigs = [];

        if (body.autoJoinRigs && assignments.length && startResult.ok) {
          const rt = startResult.config || raceServer.runtimeConfig;
          const allowedCars = Array.isArray(rt.cars) ? rt.cars : [];
          // Normalize each rig's car to an allowed car if their previous car isn't in the room pool
          const normalizedAssignments = assignments.map((a) => {
            if (allowedCars.length && (!a.carId || !allowedCars.includes(a.carId))) {
              return { ...a, carId: allowedCars[0], skinId: '' };
            }
            return a;
          });

          validation = rigManager.validateAssets({
            trackId: body.trackId,
            trackConfig: body.trackConfig || '',
            assignments: normalizedAssignments,
            requireGuid: true
          });

          const readyAssignments = [];
          for (const a of normalizedAssignments) {
            const rig = allRigs.find((r) => r.rigId === a.rigId);
            const valItem = (validation.results || []).find((v) => v.rigId === a.rigId);
            if (!rig || !rig.online) {
              skippedRigs.push({
                rigId: a.rigId,
                rigName: (rig && rig.name) || a.rigId,
                reason: '機台離線（已略過，不影響開房）'
              });
              continue;
            }
            if (!body.force && valItem && !valItem.ready) {
              skippedRigs.push({
                rigId: a.rigId,
                rigName: rig.name,
                reason: (valItem.missing || []).join('、') || '缺少模組'
              });
              continue;
            }
            readyAssignments.push(a);
          }

          if (readyAssignments.length) {
            const serverIp = body.serverIp || getLanIps()[0] || '127.0.0.1';
            const cspFeatures = config.dryRun
              ? undefined
              : await fetchServerCspFeatures('127.0.0.1', rt.httpPort, 1500);
            rigResults = await rigManager.dispatchBatch(
              readyAssignments.map((a) => ({
                rigId: a.rigId,
                action: 'launch_multiplayer',
                payload: {
                  serverIp,
                  serverPort: rt.udpPort,
                  serverHttpPort: rt.httpPort,
                  serverName: rt.serverName,
                  password: rt.password,
                  trackId: rt.trackId,
                  trackConfig: rt.trackConfig,
                  carId: a.carId,
                  skinId: a.skinId || '',
                  playerName: a.playerName || undefined,
                  profileId: a.profileId || '',
                  team: a.team || '',
                  cspFeatures: cspFeatures || undefined,
                  autoDrive: body.autoDrive !== false
                }
              }))
            );
          } else {
            rigResults = [];
          }
        }

        return sendJson(res, 200, {
          ...startResult,
          validation,
          rigResults,
          skippedRigs
        });
      }

      // Join one or more rigs into the currently running AssettoServer anytime
      if (pathname === '/api/race/join-rig' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (!raceServer.running || !raceServer.runtimeConfig) {
          return sendJson(res, 400, { ok: false, error: '賽事伺服器尚未啟動，請先開啟伺服器' });
        }
        const rt = raceServer.runtimeConfig;
        const rawList = Array.isArray(body.assignments) && body.assignments.length
          ? body.assignments
          : (body.rigId ? [{
              rigId: body.rigId,
              carId: body.carId,
              skinId: body.skinId || '',
              playerName: body.playerName || '',
              team: body.team || ''
            }] : []);
        if (!rawList.length) {
          return sendJson(res, 400, { ok: false, error: '請指定要加入房間的機台' });
        }

        const allowedCars = Array.isArray(rt.cars) ? rt.cars : [];
        const normalized = rawList.map((a) => ({
          ...a,
          carId: a.carId || allowedCars[0] || ''
        }));

        const allRigs = rigManager.listRigs();
        const validation = rigManager.validateAssets({
          trackId: rt.trackId,
          trackConfig: rt.trackConfig || '',
          assignments: normalized,
          requireGuid: true
        });

        const toDispatch = [];
        const skippedRigs = [];
        const warnings = [];

        for (const a of normalized) {
          const rig = allRigs.find((r) => r.rigId === a.rigId);
          const valItem = (validation.results || []).find((v) => v.rigId === a.rigId);
          if (!rig || !rig.online) {
            skippedRigs.push({
              rigId: a.rigId,
              rigName: (rig && rig.name) || a.rigId,
              reason: '機台離線'
            });
            continue;
          }
          if (!body.force && allowedCars.length && a.carId && !allowedCars.includes(a.carId)) {
            skippedRigs.push({
              rigId: a.rigId,
              rigName: rig.name,
              reason: `所選車輛 (${a.carId}) 不在目前伺服器車輛清單內，請改選房間清單內的車輛`
            });
            continue;
          }
          if (!body.force && valItem && !valItem.ready) {
            skippedRigs.push({
              rigId: a.rigId,
              rigName: rig.name,
              reason: (valItem.missing || []).join('、') || '缺少賽道或車輛模組'
            });
            continue;
          }
          toDispatch.push(a);
        }

        if (!toDispatch.length) {
          return sendJson(res, 400, {
            ok: false,
            error: skippedRigs.map((s) => `${s.rigName}：${s.reason}`).join('；') || '沒有可派發的在線機台',
            validation,
            skippedRigs
          });
        }

        const serverIp = body.serverIp || getLanIps()[0] || '127.0.0.1';
        const cspFeatures = config.dryRun
          ? undefined
          : await fetchServerCspFeatures('127.0.0.1', rt.httpPort, 1500);
        const results = await rigManager.dispatchBatch(
          toDispatch.map((a) => ({
            rigId: a.rigId,
            action: 'launch_multiplayer',
            payload: {
              serverIp,
              serverPort: rt.udpPort,
              serverHttpPort: rt.httpPort,
              serverName: rt.serverName,
              password: rt.password,
              trackId: rt.trackId,
              trackConfig: rt.trackConfig,
              carId: a.carId,
              skinId: a.skinId || '',
              playerName: a.playerName || undefined,
              profileId: a.profileId || '',
              team: a.team || '',
              cspFeatures: cspFeatures || undefined,
              autoDrive: body.autoDrive !== false
            }
          }))
        );

        return sendJson(res, 200, {
          ok: results.some((r) => r.ok),
          results,
          skippedRigs,
          warnings,
          validation
        });
      }

      // Remove a rig from the running race (kick from AssettoServer if matched + kill acs.exe on that rig)
      if (pathname === '/api/race/leave-rig' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const rigId = String(body.rigId || '').trim();
        if (!rigId) {
          return sendJson(res, 400, { ok: false, error: '請指定要退出的機台 rigId' });
        }
        const rig = rigManager.listRigs().find((r) => r.rigId === rigId);
        let kickResult = null;
        let matchedCarId = body.carId !== undefined && body.carId !== null ? Number(body.carId) : null;

        if (raceServer.running && body.kickServer !== false) {
          if (matchedCarId === null || !Number.isFinite(matchedCarId)) {
            const state = raceServer.getState();
            const board = state.leaderboard || [];
            const match = board.find((c) => {
              if (!c.connected) return false;
              if (rig && rig.steamGuid && c.guid && String(c.guid) === String(rig.steamGuid)) return true;
              if (rig && rig.playerName && c.driverName && c.driverName.trim().toLowerCase() === rig.playerName.trim().toLowerCase()) return true;
              return false;
            });
            if (match) matchedCarId = Number(match.carId);
          }
          if (matchedCarId !== null && Number.isFinite(matchedCarId)) {
            try {
              kickResult = await raceServer.kickCar(matchedCarId);
            } catch (e) {
              kickResult = { ok: false, error: e.message };
            }
          }
        }

        let killResult = null;
        if (body.killGame !== false && rig && rig.online) {
          const batch = await rigManager.dispatchBatch([{ rigId, action: 'kill_game', payload: {} }]);
          killResult = batch[0] || null;
        }

        return sendJson(res, 200, {
          ok: true,
          rigId,
          matchedCarId,
          kickResult,
          killResult,
          state: raceServer.getState()
        });
      }

      if (pathname === '/api/race/stop' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const stopRes = await raceServer.stopServer();
        let rigResults = null;
        if (body.killAllRigs) {
          const onlineIds = rigManager.listRigs().filter((r) => r.online).map((r) => r.rigId);
          if (onlineIds.length) {
            rigResults = await rigManager.dispatchBatch(
              onlineIds.map((rigId) => ({ rigId, action: 'kill_game', payload: {} }))
            );
          }
        }
        return sendJson(res, 200, { ...stopRes, rigResults });
      }

      if (pathname === '/api/race/command' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const action = String(body.action || '').trim();
        let result = null;
        if (action === 'pit') {
          result = await raceServer.pitCar(body.carId);
        } else if (action === 'next_session') {
          result = await raceServer.nextSession();
        } else if (action === 'restart_session') {
          result = await raceServer.restartSession();
        } else if (action === 'start_race_lights') {
          result = await raceServer.startRaceLights(body.waitTime);
        } else if (action === 'kick') {
          result = await raceServer.kickCar(body.carId);
        } else if (action === 'set_time') {
          result = await raceServer.setTime(body.time, body.timeMult);
        } else if (action === 'set_weather') {
          result = await raceServer.setWeather(body.weather);
        } else if (action === 'broadcast') {
          result = await raceServer.broadcastChat(body.message);
        } else if (action === 'raw') {
          result = await raceServer.executeAdminCommand(body.command);
        } else {
          return sendJson(res, 400, { ok: false, error: `不支援的賽控指令：${action}` });
        }
        return sendJson(res, 200, { ok: true, result, state: raceServer.getState() });
      }

      // --- Stage 4: CSP Advanced .ini Adjustment APIs ---
      if (pathname === '/api/csp' && req.method === 'GET') {
        return sendJson(res, 200, getCspState(config.acInstallDir, config.acDocumentsDir));
      }

      if (pathname === '/api/csp/module' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const resSave = saveCspModule(config.acDocumentsDir, body.file, body.updates);
        return sendJson(res, 200, { ...resSave, state: getCspState(config.acInstallDir, config.acDocumentsDir) });
      }

      if (pathname === '/api/csp/preset' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const resPreset = applyCspQuickPreset(config.acInstallDir, config.acDocumentsDir, body.presetId);
        return sendJson(res, 200, resPreset);
      }

      if (pathname === '/api/csp/raw' && req.method === 'GET') {
        const file = reqUrl.searchParams.get('file') || '';
        return sendJson(res, 200, readCspRaw(config.acInstallDir, config.acDocumentsDir, file));
      }

      if (pathname === '/api/csp/raw' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const resRaw = saveCspRaw(config.acInstallDir, config.acDocumentsDir, body.file, body.text, Boolean(body.reset));
        return sendJson(res, 200, resRaw);
      }

      // --- Static UI Routes ---
      let filePath = pathname === '/' ? path.join(PUBLIC_DIR, 'index.html') : path.join(PUBLIC_DIR, pathname);
      const resolvedPublic = path.resolve(PUBLIC_DIR);
      const resolvedFile = path.resolve(filePath);
      if (!resolvedFile.startsWith(resolvedPublic + path.sep) || !fs.existsSync(resolvedFile)) {
        res.writeHead(404);
        return res.end('Not Found');
      }
      const ext = path.extname(resolvedFile).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
      return fs.createReadStream(resolvedFile).pipe(res);
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message || 'Internal Server Error' });
    }
  });

  const wss = new WebSocketServer(server, {
    verifyUpgrade: (req) => {
      const wsPath = (req.url || '/').split('?')[0];
      if (wsPath === '/ws/ui') {
        // Guests may connect for read-only live spectator updates (strictly sanitized)
        return true;
      }
      if (wsPath === '/ws/agent') {
        // Block unauthenticated public internet spoof attempts via Cloudflare Tunnel
        return !auth.isFromCloudflarePublic(req);
      }
      return false;
    }
  });
  wss.on('connection', (conn, req) => {
    conn.isAuthed = auth.isAuthorized(req);
    rigManager.handleWsConnection(conn);
    if (conn.pathname === '/ws/ui') {
      const st = raceServer.getState();
      conn.sendJson({
        type: 'race_state',
        race: conn.isAuthed ? st : sanitizeRaceStateForGuest(st)
      });
    }
  });

  const startLocalAgent = (actualPort) => {
    if (config.autoStartLocalAgent === false || localAgent) return null;
    localAgent = new RigAgent({
      masterUrl: `ws://127.0.0.1:${actualPort}/ws/agent`,
      rigId: `local-${os.hostname().toLowerCase().replace(/[^a-z0-9_-]/g, '-')}`,
      name: config.rigName || `${os.hostname()} (主控本機)`,
      playerName: config.playerName || 'Driver 01',
      steamGuid: config.steamGuid || detectSteamGuid(config.acDocumentsDir),
      acInstallDir: config.acInstallDir,
      acDocumentsDir: config.acDocumentsDir,
      dryRun: config.dryRun,
      isLocal: true,
      preloadedAssets: assetCache,
      silent: true,
      onPlayerNameChanged: (newName) => {
        config.playerName = newName;
        if (!overrideConfig) saveConfig(config);
      }
    });
    localAgent.start();
    return localAgent;
  };

  server.on('close', () => {
    rigManager.stopTimerLoop();
    for (const token of [...modTransfers.keys()]) {
      cleanupModTransfer(token, true);
    }
    if (localAgent) {
      localAgent.stop();
      localAgent = null;
    }
    raceServer.stopServer();
    wss.closeAll();
  });

  return { server, config, rigManager, raceServer, wss, startLocalAgent };
}

if (require.main === module) {
  const { server, config, startLocalAgent } = createServer();
  server.listen(config.port, '0.0.0.0', () => {
    const actualPort = server.address().port;
    startLocalAgent(actualPort);
    console.log('====================================================');
    console.log('  AC RACE HUB (Master Server + Local Rig Agent) 已啟動');
    console.log(`  本機開啟: http://localhost:${actualPort}`);
    const ips = getLanIps();
    for (const ip of ips) {
      console.log(`  iPad / 區網開啟: http://${ip}:${actualPort}`);
    }
    if (ips.length) {
      console.log(`  Rig Agent 連線位址: ws://${ips[0]}:${actualPort}/ws/agent`);
    }
    console.log(`  AC 安裝路徑: ${config.acInstallDir || '(未設定 - 目前為示範模式)'}`);
    console.log('====================================================');
  });
}

module.exports = { createServer };
