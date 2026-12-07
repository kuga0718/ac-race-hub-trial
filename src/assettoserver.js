'use strict';

const fs = require('fs');
const path = require('path');
const { spawn, execSync } = require('child_process');
const { EventEmitter } = require('events');
const { serializeIni } = require('./ini');
const { TRACK_GRIP_PRESETS, WEATHER_FX_TYPES } = require('./presets');
const { timeToSunAngle } = require('./launcher');
const { sendRconCommand } = require('./rcon');
const { AcUdpPlugin } = require('./ac-udp');

function autoDetectAssettoServerDir(configured) {
  if (configured && fs.existsSync(path.join(configured, 'AssettoServer.exe'))) {
    return configured;
  }
  const candidates = [
    'D:\\AssettoServer',
    'C:\\AssettoServer',
    'E:\\AssettoServer'
  ];
  for (const p of candidates) {
    if (fs.existsSync(path.join(p, 'AssettoServer.exe'))) return p;
  }
  return configured || '';
}

function backupOnce(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return;
  const bak = filePath + '.hub-orig.bak';
  if (!fs.existsSync(bak)) {
    try { fs.copyFileSync(filePath, bak); } catch {}
  }
}

function copyFileIfNeeded(src, dest) {
  if (!fs.existsSync(src)) return false;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    if (fs.existsSync(dest)) {
      const sStat = fs.statSync(src);
      const dStat = fs.statSync(dest);
      if (sStat.size === dStat.size && sStat.mtimeMs <= dStat.mtimeMs) return false;
    }
    fs.copyFileSync(src, dest);
    return true;
  } catch {
    return false;
  }
}

function copyDirLight(srcDir, destDir) {
  if (!fs.existsSync(srcDir)) return 0;
  let copied = 0;
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const s = path.join(srcDir, entry.name);
    const d = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copied += copyDirLight(s, d);
    } else if (entry.isFile() && !entry.name.toLowerCase().endsWith('.kn5')) {
      if (copyFileIfNeeded(s, d)) copied += 1;
    }
  }
  return copied;
}

/**
 * Syncs lightweight checksum/metadata files (data.acd, data/, models*.ini, surfaces.ini, ui/*.json)
 * from AC install dir into AssettoServer/content so any installed car/track can be hosted immediately.
 */
function syncServerContent(acInstallDir, assettoServerDir, trackId, trackConfig, carIds) {
  const synced = { cars: [], tracks: [] };
  if (!acInstallDir || !assettoServerDir || !fs.existsSync(path.join(acInstallDir, 'content'))) {
    return synced;
  }

  // Sync system/data/surfaces.ini if missing
  copyFileIfNeeded(
    path.join(acInstallDir, 'system', 'data', 'surfaces.ini'),
    path.join(assettoServerDir, 'system', 'data', 'surfaces.ini')
  );

  // Sync cars (data.acd or data/ folder + ui/ui_car.json)
  for (const carId of [...new Set(carIds || [])].filter(Boolean)) {
    const srcCar = path.join(acInstallDir, 'content', 'cars', carId);
    const destCar = path.join(assettoServerDir, 'content', 'cars', carId);
    if (!fs.existsSync(srcCar)) continue;
    let changed = 0;
    if (copyFileIfNeeded(path.join(srcCar, 'data.acd'), path.join(destCar, 'data.acd'))) changed += 1;
    if (fs.existsSync(path.join(srcCar, 'data'))) {
      changed += copyDirLight(path.join(srcCar, 'data'), path.join(destCar, 'data'));
    }
    if (copyFileIfNeeded(path.join(srcCar, 'ui', 'ui_car.json'), path.join(destCar, 'ui', 'ui_car.json'))) changed += 1;
    if (changed > 0) synced.cars.push(carId);
  }

  // Sync track (models*.ini, data/surfaces.ini, <layout>/data/surfaces.ini, ui_track.json)
  if (trackId) {
    const srcTrack = path.join(acInstallDir, 'content', 'tracks', trackId);
    const destTrack = path.join(assettoServerDir, 'content', 'tracks', trackId);
    if (fs.existsSync(srcTrack)) {
      let changed = 0;
      for (const entry of fs.readdirSync(srcTrack, { withFileTypes: true })) {
        if (entry.isFile() && /^models.*\.ini$/i.test(entry.name)) {
          if (copyFileIfNeeded(path.join(srcTrack, entry.name), path.join(destTrack, entry.name))) changed += 1;
        }
      }
      changed += copyDirLight(path.join(srcTrack, 'data'), path.join(destTrack, 'data'));
      if (trackConfig && fs.existsSync(path.join(srcTrack, trackConfig, 'data'))) {
        changed += copyDirLight(
          path.join(srcTrack, trackConfig, 'data'),
          path.join(destTrack, trackConfig, 'data')
        );
      }
      if (copyFileIfNeeded(path.join(srcTrack, 'ui', 'ui_track.json'), path.join(destTrack, 'ui', 'ui_track.json'))) changed += 1;
      if (trackConfig) {
        if (copyFileIfNeeded(
          path.join(srcTrack, 'ui', trackConfig, 'ui_track.json'),
          path.join(destTrack, 'ui', trackConfig, 'ui_track.json')
        )) changed += 1;
      }
      if (changed > 0) synced.tracks.push(trackConfig ? `${trackId}::${trackConfig}` : trackId);
    }
  }

  return synced;
}

function updateYamlKey(yamlText, key, valueStr) {
  const re = new RegExp(`^(${key}\\s*:).*$`, 'm');
  if (re.test(yamlText)) {
    return yamlText.replace(re, `$1 ${valueStr}`);
  }
  return `${yamlText.trimEnd()}\r\n${key}: ${valueStr}\r\n`;
}

function updateYamlNestedBool(yamlText, parentKey, childKey, boolVal) {
  const blockRe = new RegExp(`(^${parentKey}\\s*:[\\s\\S]*?^  ${childKey}\\s*:).*$`, 'm');
  if (blockRe.test(yamlText)) {
    return yamlText.replace(blockRe, `$1 ${boolVal ? 'true' : 'false'}`);
  }
  return yamlText;
}

function generateServerConfigs(assettoServerDir, options) {
  const cfgDir = path.join(assettoServerDir, 'cfg');
  fs.mkdirSync(cfgDir, { recursive: true });

  const serverName = options.serverName || 'AC RACE HUB Server';
  const trackId = options.trackId || 'spa';
  const trackConfig = options.trackConfig || '';
  const entries = Array.isArray(options.entries) && options.entries.length
    ? options.entries
    : [{ model: 'abarth500', skin: '', driverName: '', team: '', guid: '' }];

  const uniqueCars = [...new Set(entries.map((e) => e.model).filter(Boolean))];
  const extraSlots = Math.max(0, Number(options.extraPickupSlots || 0));
  const fullEntries = [...entries];
  for (let i = 0; i < extraSlots; i++) {
    const tpl = entries[i % entries.length];
    fullEntries.push({
      model: tpl.model,
      skin: tpl.skin || '',
      driverName: '',
      team: '',
      guid: '',
      ballast: 0,
      restrictor: 0
    });
  }

  const maxClients = Math.max(fullEntries.length, Number(options.maxClients || fullEntries.length));
  const udpPort = Number(options.udpPort || 9600);
  const tcpPort = Number(options.tcpPort || udpPort);
  const httpPort = Number(options.httpPort || 8081);
  const rconPort = Number(options.rconPort || 27016);
  const udpPluginLocalPort = Number(options.udpPluginLocalPort || 12000);
  const udpPluginListenPort = Number(options.udpPluginListenPort || 12001);
  const adminPassword = options.adminPassword || 'ACRACEHUB';
  const password = options.password || '';
  const enableWeatherFx = options.enableWeatherFx !== false;

  const sunAngle = options.time
    ? timeToSunAngle(options.time, -16)
    : (options.sunAngle !== undefined ? Number(options.sunAngle) : -16);
  const timeMult = Number(options.timeMult !== undefined ? options.timeMult : 1);

  // Weather graphics string
  let weatherGraphics = options.weather || '3_clear';
  if (enableWeatherFx && options.weatherFxType !== undefined && options.weatherFxType !== '') {
    const wNum = Number(options.weatherFxType);
    const matched = WEATHER_FX_TYPES.find((w) => w.id === wNum);
    const baseName = (matched && matched.stockFallback) || weatherGraphics;
    weatherGraphics = `${baseName}_type=${wNum}`;
  }

  const grip = TRACK_GRIP_PRESETS.find((g) => g.id === options.trackGrip) || TRACK_GRIP_PRESETS[0];

  const maxEntryBallast = fullEntries.reduce((max, e) => Math.max(max, Math.max(0, Number(e.ballast || 0))), 0);
  const maxBallastKg = Math.max(50, Math.min(250, Number(options.maxBallastKg || maxEntryBallast || 50)));
  const damageMultiplier = Math.max(0, Math.min(100, Number(options.damageMultiplier !== undefined ? options.damageMultiplier : 0)));
  const fuelRate = Math.max(0, Math.min(300, Number(options.fuelRate !== undefined ? options.fuelRate : 100)));
  const tyreWearRate = Math.max(0, Math.min(300, Number(options.tyreWearRate !== undefined ? options.tyreWearRate : 100)));
  const startRule = [0, 1, 2].includes(Number(options.startRule)) ? Number(options.startRule) : 1;
  const reversedGridPositions = Number.isFinite(Number(options.reversedGridPositions))
    ? Math.max(-1, Math.min(32, Math.trunc(Number(options.reversedGridPositions))))
    : 0;
  const absAllowed = [0, 1, 2].includes(Number(options.absAllowed)) ? Number(options.absAllowed) : 1;
  const tcAllowed = [0, 1, 2].includes(Number(options.tcAllowed)) ? Number(options.tcAllowed) : 1;
  const stabilityAllowed = options.stabilityAllowed ? 1 : 0;

  // 1. server_cfg.ini
  const serverCfg = {
    SERVER: {
      NAME: serverName,
      CARS: uniqueCars.join(';'),
      TRACK: trackId,
      CONFIG_TRACK: trackConfig,
      SUN_ANGLE: String(Math.round(sunAngle)),
      TIME_OF_DAY_MULT: String(timeMult),
      PASSWORD: password,
      ADMIN_PASSWORD: adminPassword,
      UDP_PORT: String(udpPort),
      TCP_PORT: String(tcpPort),
      HTTP_PORT: String(httpPort),
      MAX_CLIENTS: String(maxClients),
      UDP_PLUGIN_LOCAL_PORT: String(udpPluginLocalPort),
      UDP_PLUGIN_ADDRESS: `127.0.0.1:${udpPluginListenPort}`,
      REGISTER_TO_LOBBY: options.registerToLobby ? '1' : '0',
      PICKUP_MODE_ENABLED: options.lockedEntryList ? '0' : '1',
      LOCKED_ENTRY_LIST: options.lockedEntryList ? '1' : '0',
      LOOP_MODE: '1',
      SLEEP_TIME: '1',
      CLIENT_SEND_INTERVAL_HZ: '18',
      SEND_BUFFER_SIZE: '0',
      RECV_BUFFER_SIZE: '0',
      QUALIFY_MAX_WAIT_PERC: '120',
      RACE_OVER_TIME: '120',
      RESULT_SCREEN_TIME: '45',
      KICK_QUORUM: '85',
      VOTING_QUORUM: '80',
      VOTE_DURATION: '20',
      BLACKLIST_MODE: '1',
      FUEL_RATE: String(fuelRate),
      DAMAGE_MULTIPLIER: String(damageMultiplier),
      TYRE_WEAR_RATE: String(tyreWearRate),
      ALLOWED_TYRES_OUT: String(options.allowedTyresOut !== undefined ? options.allowedTyresOut : -1),
      ABS_ALLOWED: String(absAllowed),
      TC_ALLOWED: String(tcAllowed),
      STABILITY_ALLOWED: String(stabilityAllowed),
      AUTOCLUTCH_ALLOWED: String(options.autoclutchAllowed !== undefined ? options.autoclutchAllowed : 1),
      TYRE_BLANKETS_ALLOWED: String(options.tyreBlanketsAllowed !== undefined ? options.tyreBlanketsAllowed : 1),
      FORCE_VIRTUAL_MIRROR: '0',
      START_RULE: String(startRule),
      MAX_BALLAST_KG: String(maxBallastKg),
      NUM_THREADS: '2',
      RACE_EXTRA_LAP: '0',
      REVERSED_GRID_RACE_POSITIONS: String(reversedGridPositions),
      RACE_GAS_PENALTY_DISABLED: '0',
      MAX_CONTACTS_PER_KM: '-1'
    }
  };

  const practiceMinutes = Number(options.practiceMinutes !== undefined ? options.practiceMinutes : 30);
  const qualifyMinutes = Number(options.qualifyMinutes !== undefined ? options.qualifyMinutes : 10);
  const raceLaps = Number(options.raceLaps !== undefined ? options.raceLaps : 5);
  const raceMinutes = Number(options.raceMinutes !== undefined ? options.raceMinutes : 0);
  const raceWaitTime = Math.min(180, Math.max(5, Number(options.raceWaitTime !== undefined ? options.raceWaitTime : 15)));

  const sessions = [];
  if (practiceMinutes > 0) {
    serverCfg.PRACTICE = {
      NAME: 'Practice',
      TIME: String(practiceMinutes),
      IS_OPEN: '1'
    };
    sessions.push({ index: sessions.length, type: 1, name: 'Practice', timeMinutes: practiceMinutes, laps: 0, waitTime: 0 });
  }
  if (qualifyMinutes > 0) {
    serverCfg.QUALIFY = {
      NAME: 'Qualify',
      TIME: String(qualifyMinutes),
      IS_OPEN: '1'
    };
    sessions.push({ index: sessions.length, type: 2, name: 'Qualify', timeMinutes: qualifyMinutes, laps: 0, waitTime: 0 });
  }
  if (raceLaps > 0 || raceMinutes > 0) {
    serverCfg.RACE = {
      NAME: 'Race',
      LAPS: String(raceLaps),
      TIME: String(raceMinutes),
      WAIT_TIME: String(raceWaitTime),
      IS_OPEN: '1'
    };
    sessions.push({ index: sessions.length, type: 3, name: 'Race', timeMinutes: raceMinutes, laps: raceLaps, waitTime: raceWaitTime });
  }
  // Ensure at least one session exists
  if (!serverCfg.PRACTICE && !serverCfg.QUALIFY && !serverCfg.RACE) {
    serverCfg.PRACTICE = { NAME: 'Practice', TIME: '60', IS_OPEN: '1' };
    sessions.push({ index: 0, type: 1, name: 'Practice', timeMinutes: 60, laps: 0, waitTime: 0 });
  }

  serverCfg.DYNAMIC_TRACK = {
    SESSION_START: String(grip.sessionStart),
    RANDOMNESS: String(grip.randomness),
    SESSION_TRANSFER: String(grip.sessionTransfer),
    LAP_GAIN: String(grip.lapGain)
  };

  const amb = Number(options.ambientTemp !== undefined ? options.ambientTemp : 24);
  const road = Number(options.roadTemp !== undefined ? options.roadTemp : 30);
  const roadOffset = Math.max(0, road - amb);
  const windMin = Number(options.windSpeedMin || 0);
  const windMax = Number(options.windSpeedMax || 5);
  const windDir = Number(options.windDirection || 90);

  // Build multi-slot WEATHER_0 .. WEATHER_N so RCON `setweather <id>` can live-switch weather mid-race!
  const weatherPresets = [
    { label: '晴朗 (Clear)', stock: '3_clear', wfxType: 15, ambDelta: 0, roadDelta: 0 },
    { label: '少雲 (Few Clouds)', stock: '4_mid_clear', wfxType: 16, ambDelta: -1, roadDelta: -1 },
    { label: '多雲 (Broken Clouds)', stock: '6_mid_clouds', wfxType: 18, ambDelta: -2, roadDelta: -2 },
    { label: '陰天 (Overcast)', stock: '7_heavy_clouds', wfxType: 19, ambDelta: -3, roadDelta: -3 },
    { label: '薄霧 (Fog)', stock: '2_light_fog', wfxType: 20, ambDelta: -4, roadDelta: -3 },
    { label: '小雨 (Light Rain)', stock: '7_heavy_clouds', wfxType: 6, ambDelta: -4, roadDelta: -4 },
    { label: '中雨 (Rain)', stock: '7_heavy_clouds', wfxType: 7, ambDelta: -5, roadDelta: -5 },
    { label: '大雨 (Heavy Rain)', stock: '7_heavy_clouds', wfxType: 8, ambDelta: -6, roadDelta: -5 },
    { label: '雷雨 (Thunderstorm)', stock: '7_heavy_clouds', wfxType: 1, ambDelta: -6, roadDelta: -5 }
  ];

  // Put user's chosen starting weather at slot 0, followed by the remaining slots
  const chosenWfxNum = options.weatherFxType !== undefined && options.weatherFxType !== '' ? Number(options.weatherFxType) : null;
  const startIdx = chosenWfxNum !== null
    ? weatherPresets.findIndex((p) => p.wfxType === chosenWfxNum)
    : weatherPresets.findIndex((p) => p.stock === (options.weather || '3_clear'));

  const orderedWeathers = [];
  if (startIdx >= 0) {
    orderedWeathers.push(weatherPresets[startIdx]);
    weatherPresets.forEach((p, idx) => {
      if (idx !== startIdx) orderedWeathers.push(p);
    });
  } else {
    orderedWeathers.push({
      label: weatherGraphics,
      stock: options.weather || '3_clear',
      wfxType: chosenWfxNum !== null ? chosenWfxNum : 15,
      ambDelta: 0,
      roadDelta: 0
    });
    orderedWeathers.push(...weatherPresets);
  }

  const weatherSlots = [];
  orderedWeathers.forEach((wp, idx) => {
    const graphics = enableWeatherFx ? `${wp.stock}_type=${wp.wfxType}` : wp.stock;
    serverCfg[`WEATHER_${idx}`] = {
      GRAPHICS: graphics,
      BASE_TEMPERATURE_AMBIENT: String(Math.max(5, amb + wp.ambDelta)),
      BASE_TEMPERATURE_ROAD: String(Math.max(0, roadOffset + wp.roadDelta)),
      VARIATION_AMBIENT: '1',
      VARIATION_ROAD: '1',
      WIND_BASE_SPEED_MIN: String(windMin),
      WIND_BASE_SPEED_MAX: String(windMax),
      WIND_BASE_DIRECTION: String(windDir),
      WIND_VARIATION_DIRECTION: '15'
    };
    weatherSlots.push({ id: idx, label: wp.label, graphics, wfxType: wp.wfxType });
  });

  const serverCfgPath = path.join(cfgDir, 'server_cfg.ini');
  backupOnce(serverCfgPath);
  fs.writeFileSync(serverCfgPath, serializeIni(serverCfg), 'utf8');

  // 2. entry_list.ini
  const entryIni = {};
  fullEntries.forEach((e, idx) => {
    entryIni[`CAR_${idx}`] = {
      MODEL: e.model,
      SKIN: e.skin || '',
      SPECTATOR_MODE: '0',
      DRIVERNAME: e.driverName || '',
      TEAM: e.team || '',
      GUID: options.bindGuids ? (e.guid || '') : '',
      BALLAST: String(Number(e.ballast || 0)),
      RESTRICTOR: String(Number(e.restrictor || 0))
    };
  });
  const entryListPath = path.join(cfgDir, 'entry_list.ini');
  backupOnce(entryListPath);
  fs.writeFileSync(entryListPath, serializeIni(entryIni), 'utf8');

  // 3. extra_cfg.yml
  const extraCfgPath = path.join(cfgDir, 'extra_cfg.yml');
  backupOnce(extraCfgPath);
  let extraYml = '';
  if (fs.existsSync(extraCfgPath)) {
    extraYml = fs.readFileSync(extraCfgPath, 'utf8');
    extraYml = updateYamlKey(extraYml, 'EnableWeatherFx', enableWeatherFx ? 'true' : 'false');
    extraYml = updateYamlKey(extraYml, 'RconPort', String(rconPort));
    extraYml = updateYamlKey(extraYml, 'EnableLegacyPluginInterface', 'true');
    extraYml = updateYamlKey(extraYml, 'EnableServerDetails', 'true');
    extraYml = updateYamlKey(extraYml, 'EnableAntiAfk', 'false');
    extraYml = updateYamlKey(extraYml, 'EnableUPnP', 'false');
    extraYml = updateYamlNestedBool(extraYml, 'IgnoreConfigurationErrors', 'MissingCarChecksums', true);
    extraYml = updateYamlNestedBool(extraYml, 'IgnoreConfigurationErrors', 'MissingTrackParams', true);
    extraYml = updateYamlNestedBool(extraYml, 'IgnoreConfigurationErrors', 'WrongServerDetails', true);
    extraYml = updateYamlNestedBool(extraYml, 'IgnoreConfigurationErrors', 'UnsafeAdminWhitelist', true);
  } else {
    extraYml = [
      'UseSteamAuth: false',
      'EnableAntiAfk: false',
      'EnableServerDetails: true',
      `ServerDescription: '${serverName.replace(/'/g, '')}'`,
      `EnableWeatherFx: ${enableWeatherFx ? 'true' : 'false'}`,
      'LockServerDate: true',
      'EnableAi: false',
      'EnablePlugins: []',
      'IgnoreConfigurationErrors:',
      '  MissingCarChecksums: true',
      '  MissingTrackParams: true',
      '  WrongServerDetails: true',
      '  UnsafeAdminWhitelist: true',
      `RconPort: ${rconPort}`,
      'EnableLegacyPluginInterface: true',
      'EnableUPnP: false',
      ''
    ].join('\r\n');
  }
  fs.writeFileSync(extraCfgPath, extraYml, 'utf8');

  // 4. csp_extra_options.ini
  const cspExtra = {
    EXTRA_RULES: {
      ALLOW_WRONG_WAY: options.allowWrongWay !== false ? '1' : '0',
      LIMIT_SPEED_IN_PITS: options.pitSpeedLimit ? String(options.pitSpeedLimit) : '80'
    },
    EXTRA_TWEAKS: {
      CUSTOM_MOTION: '1',
      FORCE_HEADLIGHTS: options.forceHeadlights ? '1' : '0'
    },
    CHAT: {
      MESSAGES_FILTER: ''
    }
  };
  const cspExtraPath = path.join(cfgDir, 'csp_extra_options.ini');
  fs.writeFileSync(cspExtraPath, serializeIni(cspExtra), 'utf8');

  return {
    serverCfgPath,
    entryListPath,
    extraCfgPath,
    cspExtraPath,
    runtimeConfig: {
      serverName,
      trackId,
      trackConfig,
      cars: uniqueCars,
      maxClients,
      udpPort,
      tcpPort,
      httpPort,
      rconPort,
      udpPluginLocalPort,
      udpPluginListenPort,
      adminPassword,
      password,
      enableWeatherFx,
      weatherGraphics,
      weatherSlots,
      practiceMinutes,
      qualifyMinutes,
      raceLaps,
      raceMinutes,
      raceWaitTime,
      sessions,
      rules: {
        damageMultiplier,
        fuelRate,
        tyreWearRate,
        startRule,
        reversedGridPositions,
        maxBallastKg,
        absAllowed,
        tcAllowed,
        stabilityAllowed
      }
    }
  };
}

class AssettoServerManager extends EventEmitter {
  constructor(getConfigFn) {
    super();
    this.getConfig = getConfigFn;
    this.proc = null;
    this.udpPlugin = null;
    this.running = false;
    this.startedAt = null;
    this.runtimeConfig = null;
    this.logs = [];
    this.lastCommandResult = null;
  }

  _pushLog(line) {
    const text = String(line || '').trim();
    if (!text) return;
    this.logs.push({ time: new Date().toISOString(), text });
    if (this.logs.length > 160) {
      this.logs.splice(0, this.logs.length - 160);
    }
  }

  _emitState() {
    this.emit('state', this.getState());
  }

  getServerDir() {
    const cfg = this.getConfig();
    return autoDetectAssettoServerDir(cfg.assettoServerDir);
  }

  getState() {
    const dir = this.getServerDir();
    const exePath = dir ? path.join(dir, 'AssettoServer.exe') : '';
    const installed = Boolean(exePath && fs.existsSync(exePath));
    const udpState = this.udpPlugin ? this.udpPlugin.getSnapshot() : {
      udpListening: false,
      session: null,
      connectedCount: 0,
      leaderboard: [],
      events: []
    };

    return {
      installed,
      assettoServerDir: dir,
      running: this.running,
      pid: this.proc ? this.proc.pid : null,
      startedAt: this.startedAt,
      config: this.runtimeConfig,
      ...udpState,
      logs: this.logs.slice(-50),
      lastCommandResult: this.lastCommandResult
    };
  }

  async startServer(options = {}) {
    if (this.running) {
      await this.stopServer();
    }

    const cfg = this.getConfig();
    const serverDir = this.getServerDir();
    if (!serverDir) {
      throw new Error('尚未設定 AssettoServer 路徑，請先在設定中填寫 AssettoServer.exe 所在資料夾');
    }

    const exePath = path.join(serverDir, 'AssettoServer.exe');
    if (!cfg.dryRun && !fs.existsSync(exePath)) {
      throw new Error(`找不到 AssettoServer.exe：${exePath}`);
    }

    // Generate all 4 config files
    const generated = generateServerConfigs(serverDir, options);
    this.runtimeConfig = generated.runtimeConfig;

    // Auto-sync lightweight checksum files from AC install dir
    const synced = syncServerContent(
      cfg.acInstallDir,
      serverDir,
      this.runtimeConfig.trackId,
      this.runtimeConfig.trackConfig,
      this.runtimeConfig.cars
    );

    this.logs = [];
    this._pushLog(`已產生 server_cfg.ini / entry_list.ini / extra_cfg.yml / csp_extra_options.ini`);
    if (synced.cars.length || synced.tracks.length) {
      this._pushLog(`已自動同步輕量校驗檔：賽道 [${synced.tracks.join(', ')}] 車輛 [${synced.cars.join(', ')}]`);
    }

    // Start UDP plugin listener before launching AssettoServer
    this.udpPlugin = new AcUdpPlugin({
      listenPort: this.runtimeConfig.udpPluginListenPort,
      serverHost: '127.0.0.1',
      serverPort: this.runtimeConfig.udpPluginLocalPort,
      realtimeIntervalMs: 500
    });
    this.udpPlugin.on('state', () => this._emitState());
    this.udpPlugin.on('lap', (lapInfo) => {
      const rt = this.runtimeConfig || {};
      this.emit('lap', {
        ...lapInfo,
        trackId: (lapInfo.session && lapInfo.session.track) || rt.trackId || '',
        trackConfig: (lapInfo.session && lapInfo.session.trackConfig !== undefined && lapInfo.session.track)
          ? lapInfo.session.trackConfig
          : (rt.trackConfig || ''),
        serverName: (lapInfo.session && lapInfo.session.serverName) || rt.serverName || ''
      });
    });
    this.udpPlugin.on('session_end', (endInfo) => {
      const rt = this.runtimeConfig || {};
      this.emit('session_end', {
        ...endInfo,
        trackId: (endInfo.session && endInfo.session.track) || rt.trackId || '',
        trackConfig: (endInfo.session && endInfo.session.track) ? (endInfo.session.trackConfig || '') : (rt.trackConfig || ''),
        serverName: (endInfo.session && endInfo.session.serverName) || rt.serverName || ''
      });
    });
    this.udpPlugin.on('error', (err) => this._pushLog(`[UDP] ${err.message}`));
    await this.udpPlugin.start();

    if (cfg.dryRun || process.platform !== 'win32') {
      this.running = true;
      this.startedAt = new Date().toISOString();
      this._pushLog('AssettoServer 已於模擬模式 (dryRun) 啟動');
      this._emitState();
      return { ok: true, simulated: true, synced, ...generated, state: this.getState() };
    }

    // Spawn AssettoServer.exe
    const child = spawn(exePath, [], {
      cwd: serverDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });
    this.proc = child;
    this.running = true;
    this.startedAt = new Date().toISOString();

    const handleStream = (chunk) => {
      const lines = chunk.toString('utf8').split(/\r?\n/);
      for (const l of lines) {
        if (l.trim()) this._pushLog(l);
      }
      this._emitState();
    };
    child.stdout.on('data', handleStream);
    child.stderr.on('data', handleStream);

    child.on('exit', (code, signal) => {
      this._pushLog(`AssettoServer 已結束 (code=${code}, signal=${signal || 'none'})`);
      if (this.proc === child) {
        this.proc = null;
        this.running = false;
        if (this.udpPlugin) {
          this.udpPlugin.stop();
          this.udpPlugin = null;
        }
        this._emitState();
      }
    });

    child.on('error', (err) => {
      this._pushLog(`啟動錯誤：${err.message}`);
      this.running = false;
      this._emitState();
    });

    // Wait briefly (up to 2.5s) to catch immediate startup errors & let RCON/UDP initialize
    await new Promise((resolve) => setTimeout(resolve, 1200));
    if (this.udpPlugin) {
      this.udpPlugin.requestSessionInfo(-1);
      this.udpPlugin.requestRealtimeInterval(500);
    }
    this._emitState();

    return {
      ok: this.running,
      simulated: false,
      pid: child.pid,
      synced,
      config: this.runtimeConfig,
      state: this.getState()
    };
  }

  async stopServer() {
    if (this.udpPlugin && this.runtimeConfig) {
      const snap = this.udpPlugin.getSnapshot();
      if (snap.leaderboard.some((c) => (c.laps || 0) > 0 || (c.bestLapMs || 0) > 0)) {
        this.emit('session_end', {
          session: { ...snap.session },
          leaderboard: snap.leaderboard,
          trackId: (snap.session && snap.session.track) || this.runtimeConfig.trackId || '',
          trackConfig: (snap.session && snap.session.track) ? (snap.session.trackConfig || '') : (this.runtimeConfig.trackConfig || ''),
          serverName: (snap.session && snap.session.serverName) || this.runtimeConfig.serverName || ''
        });
      }
    }

    const proc = this.proc;
    this.proc = null;
    this.running = false;
    this.startedAt = null;

    if (this.udpPlugin) {
      this.udpPlugin.stop();
      this.udpPlugin = null;
    }

    if (proc && !proc.killed) {
      try {
        if (process.platform === 'win32') {
          execSync(`taskkill /F /T /PID ${proc.pid}`, { stdio: 'ignore' });
        } else {
          proc.kill('SIGTERM');
        }
      } catch {
        try { proc.kill(); } catch {}
      }
    }

    this._pushLog('賽事伺服器已停止');
    this._emitState();
    return { ok: true, state: this.getState() };
  }

  async executeAdminCommand(command) {
    const cmd = String(command || '').trim();
    if (!cmd) throw new Error('指令不可為空');
    if (!this.running || !this.runtimeConfig) {
      throw new Error('AssettoServer 尚未啟動');
    }

    const cfg = this.getConfig();
    if (cfg.dryRun || process.platform !== 'win32') {
      if (this.udpPlugin) this.udpPlugin.sendAdminCommand(cmd);
      this.lastCommandResult = { command: cmd, via: 'dryRun', reply: 'OK (simulated)', at: new Date().toISOString() };
      this._pushLog(`[CMD/dryRun] ${cmd}`);
      this._emitState();
      return { ok: true, ...this.lastCommandResult };
    }

    // Try Source RCON first (AssettoServer RCON expects commands WITHOUT a leading '/')
    if (this.runtimeConfig.rconPort > 0) {
      const rconCmd = cmd.replace(/^\/+/, '');
      try {
        const reply = await sendRconCommand({
          host: '127.0.0.1',
          port: this.runtimeConfig.rconPort,
          password: this.runtimeConfig.adminPassword,
          command: rconCmd,
          timeoutMs: 3500
        });
        this.lastCommandResult = { command: rconCmd, via: 'RCON', reply: reply || '已執行', at: new Date().toISOString() };
        this._pushLog(`[RCON] ${rconCmd} => ${reply || 'OK'}`);
        this._emitState();
        return { ok: true, ...this.lastCommandResult };
      } catch (rconErr) {
        this._pushLog(`[RCON 備援切換 UDP] ${rconErr.message}`);
      }
    }

    // Fallback: AC UDP Plugin ACSP_ADMIN_COMMAND (packet 209)
    if (this.udpPlugin && this.udpPlugin.running) {
      const udpCmd = cmd.startsWith('/') ? cmd : `/${cmd}`;
      this.udpPlugin.sendAdminCommand(udpCmd);
      this.lastCommandResult = { command: udpCmd, via: 'UDP', reply: '已透過 UDP Plugin 送出指令', at: new Date().toISOString() };
      this._pushLog(`[UDP CMD] ${udpCmd}`);
      this._emitState();
      return { ok: true, ...this.lastCommandResult };
    }

    throw new Error('無法連線至 RCON 或 UDP Plugin 通道');
  }

  async pitCar(carId) {
    const id = Number(carId);
    if (!Number.isInteger(id) || id < 0) throw new Error('請指定有效的車輛編號 (car_id)');
    return this.executeAdminCommand(`pit ${id}`);
  }

  async nextSession() {
    if (!this.running || !this.runtimeConfig) throw new Error('AssettoServer 尚未啟動');
    if (this.udpPlugin && this.udpPlugin.running) {
      this.udpPlugin.sendNextSession();
      this.lastCommandResult = { command: 'NEXT_SESSION', via: 'UDP', reply: '已切換至下一個賽段', at: new Date().toISOString() };
      this._pushLog('[RACE CONTROL] 已送出切換下一賽段指令 (ACSP_NEXT_SESSION)');
      setTimeout(() => this.udpPlugin && this.udpPlugin.requestSessionInfo(-1), 500);
      this._emitState();
      return { ok: true, ...this.lastCommandResult };
    }
    return this.executeAdminCommand('/next_session');
  }

  async restartSession() {
    if (!this.running || !this.runtimeConfig) throw new Error('AssettoServer 尚未啟動');
    if (this.udpPlugin && this.udpPlugin.running) {
      this.udpPlugin.sendRestartSession();
      this.lastCommandResult = { command: 'RESTART_SESSION', via: 'UDP', reply: '已重新開始目前賽段', at: new Date().toISOString() };
      this._pushLog('[RACE CONTROL] 已送出重開賽段指令 (ACSP_RESTART_SESSION)');
      setTimeout(() => this.udpPlugin && this.udpPlugin.requestSessionInfo(-1), 500);
      this._emitState();
      return { ok: true, ...this.lastCommandResult };
    }
    return this.executeAdminCommand('/restart_session');
  }

  /**
   * Immediately jumps into the Race session with a short WaitTime (default 6s),
   * triggering Assetto Corsa's 5-red-lights starting countdown right away without waiting 30-45s!
   */
  async startRaceLights(waitSeconds = 6) {
    if (!this.running || !this.runtimeConfig) throw new Error('AssettoServer 尚未啟動');
    if (!this.udpPlugin || !this.udpPlugin.running) {
      throw new Error('UDP Plugin 尚未就緒，無法切換五盞紅燈倒數');
    }

    const waitTime = Math.min(30, Math.max(5, Math.round(Number(waitSeconds || 6))));
    const sessions = Array.isArray(this.runtimeConfig.sessions) ? this.runtimeConfig.sessions : [];
    const raceSession = sessions.find((s) => s.type === 3);
    if (!raceSession) {
      throw new Error('目前房間沒有設定正賽賽段（請確認正賽圈數或時間 > 0）');
    }

    // AssettoServer 0.0.54 SetSessionInfo requires SessionIndex > 0
    if (raceSession.index > 0) {
      this.udpPlugin.sendSetSessionInfo({
        sessionIndex: raceSession.index,
        name: raceSession.name || 'Race',
        sessionType: 3,
        laps: raceSession.laps || this.runtimeConfig.raceLaps || 5,
        timeMinutes: raceSession.timeMinutes || this.runtimeConfig.raceMinutes || 0,
        waitTime
      });
      this.lastCommandResult = {
        command: `SET_SESSION_INFO(${raceSession.index}, wait=${waitTime}s)`,
        via: 'UDP',
        reply: `已直接切入正賽五盞紅燈倒數（${waitTime} 秒後起跑）！`,
        at: new Date().toISOString()
      };
      this._pushLog(`[RACE CONTROL] 一鍵正賽紅燈起跑：已將正賽 (index=${raceSession.index}) 等待縮短為 ${waitTime} 秒 (ACSP_SET_SESSION_INFO)`);
      setTimeout(() => this.udpPlugin && this.udpPlugin.requestSessionInfo(-1), 400);
      this._emitState();
      return { ok: true, ...this.lastCommandResult };
    }

    // Fallback when Race is the only session (index 0)
    this.udpPlugin.sendRestartSession();
    this.lastCommandResult = {
      command: 'RESTART_SESSION',
      via: 'UDP',
      reply: `目前為純正賽房間（index 0），已重開正賽（等待 ${this.runtimeConfig.raceWaitTime || 15} 秒；若要隨時一鍵 6 秒紅燈，開房時請保留練習賽 1 分鐘以上）`,
      at: new Date().toISOString()
    };
    this._pushLog('[RACE CONTROL] 純正賽房間 (index=0) 已送出重開賽段 (ACSP_RESTART_SESSION)');
    setTimeout(() => this.udpPlugin && this.udpPlugin.requestSessionInfo(-1), 400);
    this._emitState();
    return { ok: true, ...this.lastCommandResult };
  }

  async kickCar(carId) {
    const id = Number(carId);
    if (!Number.isInteger(id) || id < 0) throw new Error('請指定有效的車輛編號 (car_id)');
    const res = await this.executeAdminCommand(`kick ${id}`);
    if (this.udpPlugin && this.udpPlugin.running) this.udpPlugin.sendKickUser(id);
    return res;
  }

  async setTime(timeStr, timeMult) {
    const t = String(timeStr || '').trim();
    if (!t) throw new Error('請輸入時間（例如 18:00）');
    const cmd = timeMult !== undefined && timeMult !== '' ? `settime ${t} ${timeMult}` : `settime ${t}`;
    return this.executeAdminCommand(cmd);
  }

  async setWeather(weatherArg) {
    const w = String(weatherArg ?? '').trim();
    if (w === '') throw new Error('請指定天氣槽位編號 (0–8)');
    return this.executeAdminCommand(`setweather ${w}`);
  }

  async broadcastChat(message) {
    if (!this.running || !this.udpPlugin) throw new Error('AssettoServer 尚未啟動');
    const msg = String(message || '').trim();
    if (!msg) throw new Error('廣播訊息不可為空');
    this.udpPlugin.broadcastChat(msg);
    this._pushLog(`[BROADCAST] ${msg}`);
    this._emitState();
    return { ok: true, message: msg };
  }
}

module.exports = {
  autoDetectAssettoServerDir,
  syncServerContent,
  generateServerConfigs,
  AssettoServerManager
};
