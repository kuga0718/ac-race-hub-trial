'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn, execSync } = require('child_process');
const { parseIni, serializeIni } = require('./ini');
const { TRACK_GRIP_PRESETS, WEATHER_FX_TYPES } = require('./presets');

const STEAM_APP_ID = '244210';
const DEFAULT_CSP_SERVER_FEATURES = [
  'WEATHERFX_V1',
  'SPECTATING_AWARE',
  'LOWER_CLIENTS_SENDING_RATE',
  'EMOJI'
];

/**
 * Queries AssettoServer / CSP server http://<ip>:<httpPort>/api/details
 * to retrieve the exact list of CSP features required for handshake.
 */
function fetchServerCspFeatures(serverIp, serverHttpPort = 8081, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const host = String(serverIp || '').trim();
    const port = Number(serverHttpPort || 8081);
    if (!host || !port) return resolve(null);
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    try {
      const req = http.get(
        { hostname: host, port, path: '/api/details', timeout: timeoutMs },
        (res) => {
          if (res.statusCode !== 200) {
            res.resume();
            return done(null);
          }
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            body += chunk;
            if (body.length > 512 * 1024) req.destroy();
          });
          res.on('end', () => {
            try {
              const json = JSON.parse(body);
              const list = Array.isArray(json.features)
                ? json.features
                : (Array.isArray(json.Features) ? json.Features : null);
              done(list ? list.map((x) => String(x).trim()).filter(Boolean) : null);
            } catch {
              done(null);
            }
          });
        }
      );
      req.on('timeout', () => { req.destroy(); done(null); });
      req.on('error', () => done(null));
    } catch {
      done(null);
    }
  });
}

/**
 * Attempts to detect this PC's 64-bit Steam GUID (7656119...) from:
 * 1) existing Documents\Assetto Corsa\cfg\race.ini [REMOTE] GUID
 * 2) Steam config\loginusers.vdf (MostRecent = 1)
 */
function detectSteamGuid(acDocumentsDir) {
  // 1. Check race.ini [REMOTE] GUID
  if (acDocumentsDir) {
    const raceIniPath = path.join(acDocumentsDir, 'cfg', 'race.ini');
    if (fs.existsSync(raceIniPath)) {
      try {
        const parsed = parseIni(fs.readFileSync(raceIniPath, 'utf8'));
        const g = parsed.REMOTE && String(parsed.REMOTE.GUID || '').trim();
        if (/^7656\d{13}$/.test(g)) return g;
      } catch {
        // ignore
      }
    }
  }

  // 2. Check Steam loginusers.vdf
  const vdfCandidates = [
    'C:\\Program Files (x86)\\Steam\\config\\loginusers.vdf',
    'C:\\Program Files\\Steam\\config\\loginusers.vdf',
    'D:\\Steam\\config\\loginusers.vdf'
  ];
  for (const vdfPath of vdfCandidates) {
    if (!fs.existsSync(vdfPath)) continue;
    try {
      const content = fs.readFileSync(vdfPath, 'utf8');
      const blocks = content.match(/"(7656\d{13})"\s*\{[^}]*\}/g) || [];
      for (const blk of blocks) {
        if (/"MostRecent"\s*"1"/i.test(blk)) {
          const m = blk.match(/"(7656\d{13})"/);
          if (m) return m[1];
        }
      }
      const anyMatch = content.match(/"(7656\d{13})"/);
      if (anyMatch) return anyMatch[1];
    } catch {
      // ignore
    }
  }

  return '';
}

/**
 * Convert "HH:MM" (00:00 - 23:59) into AC / CSP WeatherFX SUN_ANGLE.
 * 13:00 = 0, each hour = 16 degrees (08:00 = -80, 18:00 = +80, 22:00 = +144).
 */
function timeToSunAngle(timeStr, fallbackAngle = -16) {
  if (typeof timeStr !== 'string') return fallbackAngle;
  const m = timeStr.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return fallbackAngle;
  const hours = Math.min(23, Math.max(0, Number(m[1])));
  const mins = Math.min(59, Math.max(0, Number(m[2])));
  const angle = (hours + mins / 60 - 13) * 16;
  return Number(angle.toFixed(2));
}

/**
 * Ensures steam_appid.txt exists in the AC root directory so acs.exe
 * can be launched directly without going through the default launcher.
 */
function ensureSteamAppId(acInstallDir) {
  const appIdPath = path.join(acInstallDir, 'steam_appid.txt');
  if (!fs.existsSync(appIdPath)) {
    fs.writeFileSync(appIdPath, STEAM_APP_ID, 'utf8');
  }
}

/**
 * Configures CSP gui.ini (Documents/Assetto Corsa/cfg/extension/gui.ini) so AC
 * automatically skips the pit/setup menu and drops straight into the cockpit ("Drive").
 */
function applyAutoDriveSetting(acDocumentsDir, enabled = true) {
  if (!acDocumentsDir) return null;
  const guiIniPath = path.join(acDocumentsDir, 'cfg', 'extension', 'gui.ini');
  fs.mkdirSync(path.dirname(guiIniPath), { recursive: true });
  const existing = fs.existsSync(guiIniPath)
    ? parseIni(fs.readFileSync(guiIniPath, 'utf8'))
    : {};

  existing.BASIC = {
    ...(existing.BASIC || {}),
    ENABLED: '1',
    FORCE_START: enabled ? '1' : '0'
  };
  if (enabled) {
    existing.TWEAKS = {
      ...(existing.TWEAKS || {}),
      USE_THROTTLE_TO_START: '1'
    };
  }

  fs.writeFileSync(guiIniPath, serializeIni(existing), 'utf8');
  return guiIniPath;
}

/**
 * Reads existing Documents/Assetto Corsa/cfg/race.ini (if any), merges the
 * chosen track, car, skin, session, and autospawn flags, and writes it back.
 */
function writeRaceIni(acDocumentsDir, options) {
  const cfgDir = path.join(acDocumentsDir, 'cfg');
  fs.mkdirSync(cfgDir, { recursive: true });
  const raceIniPath = path.join(cfgDir, 'race.ini');

  const existing = fs.existsSync(raceIniPath)
    ? parseIni(fs.readFileSync(raceIniPath, 'utf8'))
    : {};

  const sessionMap = {
    practice: { NAME: 'Practice', TYPE: '1', SPAWN_SET: 'PIT' },
    hotlap: { NAME: 'Hotlap', TYPE: '4', SPAWN_SET: 'HOTLAP_START' },
    drift: { NAME: 'Drift', TYPE: '6', SPAWN_SET: 'START' }
  };
  const chosenSession = sessionMap[options.sessionMode] || sessionMap.practice;

  existing.RACE = {
    ...(existing.RACE || {}),
    TRACK: options.trackId,
    CONFIG_TRACK: options.trackConfig || '',
    MODEL: options.carId,
    CARS: '1',
    AI_LEVEL: '100',
    FIXED_SETUP: '0',
    PENALTIES: '0',
    DRIFT_MODE: options.sessionMode === 'drift' ? '1' : '0',
    SKIN: options.skinId || ''
  };

  existing.CAR_0 = {
    ...(existing.CAR_0 || {}),
    SETUP: '',
    SKIN: options.skinId || '',
    MODEL: '-',
    MODEL_CONFIG: '',
    BALLAST: '0',
    RESTRICTOR: '0',
    DRIVER_NAME: options.playerName || 'Driver 01',
    NATIONALITY: options.nationality || 'Taiwan',
    NATION_CODE: 'TWN'
  };

  existing.AUTOSPAWN = {
    ...(existing.AUTOSPAWN || {}),
    ACTIVE: '1'
  };

  existing.SESSION_0 = {
    ...(existing.SESSION_0 || {}),
    NAME: chosenSession.NAME,
    TYPE: chosenSession.TYPE,
    DURATION_MINUTES: String(options.durationMinutes || 0),
    LAPS: String(options.laps || 0),
    SPAWN_SET: chosenSession.SPAWN_SET
  };

  const computedSunAngle = options.time
    ? timeToSunAngle(options.time, -16)
    : (options.sunAngle !== undefined ? options.sunAngle : -16);

  const lightingSection = {
    ...(existing.LIGHTING || {}),
    SUN_ANGLE: String(computedSunAngle),
    TIME_MULT: String(options.timeMult !== undefined ? options.timeMult : 1),
    CLOUD_SPEED: String(options.cloudSpeed !== undefined ? options.cloudSpeed : 0.2)
  };

  let resolvedWeather = options.weather || '3_clear';
  if (options.weatherFxType !== undefined && options.weatherFxType !== '' && options.weatherFxType !== null) {
    const wTypeNum = Number(options.weatherFxType);
    if (Number.isFinite(wTypeNum)) {
      lightingSection.__CM_WEATHER_TYPE = String(wTypeNum);
      const matched = WEATHER_FX_TYPES.find((w) => w.id === wTypeNum);
      if (matched && !options.weather) {
        resolvedWeather = matched.stockFallback;
      }
    }
  } else {
    delete lightingSection.__CM_WEATHER_TYPE;
  }

  if (options.weatherFxController) {
    lightingSection.__CM_WEATHER_CONTROLLER = String(options.weatherFxController);
  }

  existing.LIGHTING = lightingSection;

  existing.WEATHER = {
    ...(existing.WEATHER || {}),
    NAME: resolvedWeather
  };

  // Dynamic Track / Grip preset
  if (options.trackGrip) {
    const gripPreset = TRACK_GRIP_PRESETS.find((g) => g.id === options.trackGrip);
    if (gripPreset) {
      existing.DYNAMIC_TRACK = {
        ...(existing.DYNAMIC_TRACK || {}),
        SESSION_START: String(gripPreset.sessionStart),
        RANDOMNESS: String(gripPreset.randomness),
        LAP_GAIN: String(gripPreset.lapGain),
        SESSION_TRANSFER: String(gripPreset.sessionTransfer)
      };
    }
  }

  // Temperature & Wind
  if (options.ambientTemp !== undefined || options.roadTemp !== undefined) {
    existing.TEMPERATURE = {
      ...(existing.TEMPERATURE || {}),
      AMBIENT: String(options.ambientTemp !== undefined ? options.ambientTemp : 26),
      ROAD: String(options.roadTemp !== undefined ? options.roadTemp : 32)
    };
  }

  if (options.windSpeedMin !== undefined || options.windSpeedMax !== undefined) {
    existing.WIND = {
      ...(existing.WIND || {}),
      SPEED_KMH_MIN: String(options.windSpeedMin !== undefined ? options.windSpeedMin : 0),
      SPEED_KMH_MAX: String(options.windSpeedMax !== undefined ? options.windSpeedMax : 0),
      DIRECTION_DEG: String(options.windDirection !== undefined ? options.windDirection : 90)
    };
  }

  // Ensure normal driving disables REPLAY mode
  existing.REPLAY = {
    ...(existing.REPLAY || {}),
    FILENAME: '',
    ACTIVE: '0'
  };

  // Single-player launch disables REMOTE; Step 2/3 will set ACTIVE=1 for multiplayer
  existing.REMOTE = {
    ...(existing.REMOTE || {}),
    ACTIVE: '0'
  };

  const iniText = serializeIni(existing);
  fs.writeFileSync(raceIniPath, iniText, 'utf8');
  return raceIniPath;
}

/**
 * Configures race.ini to launch a saved or temporary replay file directly in acs.exe.
 */
function launchReplay(config, relativeReplayPath) {
  if (!config.acInstallDir || !config.acDocumentsDir) {
    throw new Error('請先在設定中填寫 Assetto Corsa 遊戲安裝路徑與文件夾路徑');
  }
  const replayRoot = path.resolve(config.acDocumentsDir, 'replay');
  const safeRel = String(relativeReplayPath || '').replace(/\//g, path.sep);
  const fullPath = path.resolve(replayRoot, safeRel);
  if (!safeRel || !fullPath.startsWith(replayRoot + path.sep) || !fs.existsSync(fullPath)) {
    throw new Error('找不到指定的重播檔案');
  }

  const cfgDir = path.join(config.acDocumentsDir, 'cfg');
  fs.mkdirSync(cfgDir, { recursive: true });
  const raceIniPath = path.join(cfgDir, 'race.ini');
  const existing = fs.existsSync(raceIniPath)
    ? parseIni(fs.readFileSync(raceIniPath, 'utf8'))
    : {};

  // AC expects path relative to Documents\Assetto Corsa\replay with Windows separators
  const acReplayName = path.relative(replayRoot, fullPath).replace(/\//g, '\\');
  existing.REPLAY = {
    ...(existing.REPLAY || {}),
    FILENAME: acReplayName,
    ACTIVE: '1'
  };
  existing.AUTOSPAWN = {
    ...(existing.AUTOSPAWN || {}),
    ACTIVE: '0'
  };
  existing.REMOTE = {
    ...(existing.REMOTE || {}),
    ACTIVE: '0'
  };

  fs.writeFileSync(raceIniPath, serializeIni(existing), 'utf8');
  ensureSteamAppId(config.acInstallDir);

  const acsPath = path.join(config.acInstallDir, 'acs.exe');
  if (config.dryRun || process.platform !== 'win32') {
    return {
      launched: true,
      simulated: true,
      replayFile: acReplayName,
      raceIniPath,
      acsPath
    };
  }
  if (!fs.existsSync(acsPath)) {
    throw new Error(`找不到遊戲執行檔：${acsPath}`);
  }

  const child = spawn(acsPath, [], {
    cwd: config.acInstallDir,
    detached: true,
    stdio: 'ignore',
    windowsHide: false
  });
  child.unref();

  return {
    launched: true,
    simulated: false,
    pid: child.pid,
    replayFile: acReplayName,
    raceIniPath,
    acsPath
  };
}

/**
 * Configures Documents/Assetto Corsa/cfg/race.ini for Multiplayer join ([REMOTE] ACTIVE=1)
 * and launches acs.exe directly.
 */
function writeMultiplayerRaceIni(acDocumentsDir, options) {
  const cfgDir = path.join(acDocumentsDir, 'cfg');
  fs.mkdirSync(cfgDir, { recursive: true });
  const raceIniPath = path.join(cfgDir, 'race.ini');

  const existing = fs.existsSync(raceIniPath)
    ? parseIni(fs.readFileSync(raceIniPath, 'utf8'))
    : {};

  const guid = options.guid || detectSteamGuid(acDocumentsDir) || '';
  const playerName = options.playerName || 'Driver 01';
  const featuresStr = Array.isArray(options.cspFeatures)
    ? options.cspFeatures.map((x) => String(x).trim()).filter(Boolean).join(',')
    : (typeof options.cspFeatures === 'string'
      ? options.cspFeatures.trim()
      : DEFAULT_CSP_SERVER_FEATURES.join(','));

  existing.HEADER = {
    ...(existing.HEADER || {}),
    VERSION: '2',
    __CM_FEATURE_SET: '2'
  };

  existing.RACE = {
    ...(existing.RACE || {}),
    TRACK: options.trackId || (existing.RACE && existing.RACE.TRACK) || '',
    CONFIG_TRACK: options.trackConfig !== undefined ? options.trackConfig : ((existing.RACE && existing.RACE.CONFIG_TRACK) || ''),
    MODEL: options.carId || (existing.RACE && existing.RACE.MODEL) || '',
    SKIN: options.skinId || '',
    CARS: '1',
    DRIFT_MODE: '0'
  };

  existing.CAR_0 = {
    ...(existing.CAR_0 || {}),
    SKIN: options.skinId || '',
    MODEL: '-',
    DRIVER_NAME: playerName,
    NATIONALITY: options.nationality || 'Taiwan',
    NATION_CODE: 'TWN'
  };

  existing.REMOTE = {
    ...(existing.REMOTE || {}),
    ACTIVE: '1',
    SERVER_IP: String(options.serverIp || '').trim(),
    SERVER_PORT: String(options.serverPort || 9600),
    SERVER_HTTP_PORT: String(options.serverHttpPort || 8081),
    SERVER_NAME: options.serverName || 'AC RACE HUB Server',
    REQUESTED_CAR: options.carId || '',
    __FEATURES: featuresStr,
    NAME: playerName,
    TEAM: options.team || '',
    GUID: guid,
    PASSWORD: options.password || ''
  };
  // Never set EXT_SKIN_ID: CSP appends "/<skin>" to RequestedCar, causing AssettoServer 0.0.54 TrySecureSlotAsync to fail!
  delete existing.REMOTE.EXT_SKIN_ID;

  existing.AUTOSPAWN = {
    ...(existing.AUTOSPAWN || {}),
    ACTIVE: '1'
  };

  existing.REPLAY = {
    ...(existing.REPLAY || {}),
    FILENAME: '',
    ACTIVE: '0'
  };

  fs.writeFileSync(raceIniPath, serializeIni(existing), 'utf8');
  return { raceIniPath, guid };
}

function launchMultiplayer(config, options) {
  if (!config.acInstallDir || !config.acDocumentsDir) {
    throw new Error('請先在設定中填寫 Assetto Corsa 遊戲安裝路徑與文件夾路徑');
  }
  if (!options.serverIp) {
    throw new Error('請指定多人伺服器 IP 位址');
  }
  if (!options.carId) {
    throw new Error('請指定該機台要駕駛的車輛');
  }

  const { raceIniPath, guid } = writeMultiplayerRaceIni(config.acDocumentsDir, {
    ...options,
    playerName: options.playerName || config.playerName,
    nationality: config.nationality,
    guid: options.guid || config.steamGuid
  });

  const autoDrive = options.autoDrive !== false;
  applyAutoDriveSetting(config.acDocumentsDir, autoDrive);
  ensureSteamAppId(config.acInstallDir);

  const acsPath = path.join(config.acInstallDir, 'acs.exe');
  if (config.dryRun || process.platform !== 'win32') {
    return {
      launched: true,
      simulated: true,
      mode: 'multiplayer',
      serverIp: options.serverIp,
      serverPort: Number(options.serverPort || 9600),
      carId: options.carId,
      guid,
      raceIniPath,
      acsPath
    };
  }

  if (!fs.existsSync(acsPath)) {
    throw new Error(`找不到遊戲執行檔：${acsPath}`);
  }

  const child = spawn(acsPath, [], {
    cwd: config.acInstallDir,
    detached: true,
    stdio: 'ignore',
    windowsHide: false
  });
  child.unref();

  return {
    launched: true,
    simulated: false,
    mode: 'multiplayer',
    pid: child.pid,
    serverIp: options.serverIp,
    serverPort: Number(options.serverPort || 9600),
    carId: options.carId,
    guid,
    raceIniPath,
    acsPath
  };
}

function isAcsRunning() {
  if (process.platform !== 'win32') {
    return false;
  }
  try {
    const out = execSync('tasklist /FI "IMAGENAME eq acs.exe" /NH', {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    });
    return out.toLowerCase().includes('acs.exe');
  } catch {
    return false;
  }
}

function launchGame(config, options) {
  if (!config.acInstallDir || !config.acDocumentsDir) {
    throw new Error('請先在設定中填寫 Assetto Corsa 遊戲安裝路徑與文件夾路徑');
  }

  const raceIniPath = writeRaceIni(config.acDocumentsDir, {
    ...options,
    playerName: options.playerName || config.playerName,
    nationality: config.nationality,
    weather: options.weather || config.defaultWeather
  });

  const autoDrive = options.autoDrive !== false;
  applyAutoDriveSetting(config.acDocumentsDir, autoDrive);
  ensureSteamAppId(config.acInstallDir);

  const acsPath = path.join(config.acInstallDir, 'acs.exe');
  if (config.dryRun || process.platform !== 'win32') {
    return {
      launched: true,
      simulated: true,
      raceIniPath,
      acsPath
    };
  }

  if (!fs.existsSync(acsPath)) {
    throw new Error(`找不到遊戲執行檔：${acsPath}`);
  }

  const child = spawn(acsPath, [], {
    cwd: config.acInstallDir,
    detached: true,
    stdio: 'ignore',
    windowsHide: false
  });
  child.unref();

  return {
    launched: true,
    simulated: false,
    pid: child.pid,
    raceIniPath,
    acsPath
  };
}

function updateRaceIniPlayerName(acDocumentsDir, playerName) {
  const cleanName = String(playerName || '').trim();
  if (!acDocumentsDir || !cleanName) return { updated: false };
  const cfgDir = path.join(acDocumentsDir, 'cfg');
  const raceIniPath = path.join(cfgDir, 'race.ini');
  fs.mkdirSync(cfgDir, { recursive: true });
  let ini = {};
  if (fs.existsSync(raceIniPath)) {
    try {
      ini = parseIni(fs.readFileSync(raceIniPath, 'utf8'));
    } catch {
      ini = {};
    }
  }
  ini.CAR_0 = ini.CAR_0 || {};
  ini.CAR_0.DRIVER_NAME = cleanName;
  ini.REMOTE = ini.REMOTE || {};
  ini.REMOTE.NAME = cleanName;
  fs.writeFileSync(raceIniPath, serializeIni(ini), 'utf8');
  return { updated: true, raceIniPath, playerName: cleanName };
}

function killGame(config) {
  if (config.dryRun || process.platform !== 'win32') {
    return { killed: true, simulated: true };
  }
  try {
    execSync('taskkill /F /IM acs.exe', { stdio: 'ignore' });
    return { killed: true, simulated: false };
  } catch {
    return { killed: false, message: '目前沒有執行中的 acs.exe' };
  }
}

module.exports = {
  DEFAULT_CSP_SERVER_FEATURES,
  fetchServerCspFeatures,
  ensureSteamAppId,
  applyAutoDriveSetting,
  detectSteamGuid,
  writeRaceIni,
  writeMultiplayerRaceIni,
  updateRaceIniPlayerName,
  timeToSunAngle,
  isAcsRunning,
  launchGame,
  launchMultiplayer,
  launchReplay,
  killGame
};
