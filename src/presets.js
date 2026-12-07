'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { parseIni, serializeIni } = require('./ini');

const TRACK_GRIP_PRESETS = [
  { id: 'optimum', name: 'Optimum (最佳 100%)', sessionStart: 100, randomness: 0, lapGain: 1, sessionTransfer: 100 },
  { id: 'fast', name: 'Fast (快速 98%)', sessionStart: 98, randomness: 2, lapGain: 10, sessionTransfer: 90 },
  { id: 'slow', name: 'Slow (普通 96%)', sessionStart: 96, randomness: 2, lapGain: 30, sessionTransfer: 80 },
  { id: 'green', name: 'Green (全新 95%)', sessionStart: 95, randomness: 2, lapGain: 132, sessionTransfer: 50 },
  { id: 'old', name: 'Old (老舊 90%)', sessionStart: 90, randomness: 2, lapGain: 50, sessionTransfer: 80 },
  { id: 'dusty', name: 'Dusty (沙塵 86%)', sessionStart: 86, randomness: 1, lapGain: 50, sessionTransfer: 80 }
];

// Standard CSP WeatherFX / Sol / Pure weather type IDs
const WEATHER_FX_TYPES = [
  { id: 15, name: '晴朗 (Clear)', stockFallback: '3_clear' },
  { id: 16, name: '少雲 (Few Clouds)', stockFallback: '4_mid_clear' },
  { id: 17, name: '疏雲 (Scattered Clouds)', stockFallback: '5_light_clouds' },
  { id: 18, name: '多雲 (Broken Clouds)', stockFallback: '6_mid_clouds' },
  { id: 19, name: '陰天 (Overcast)', stockFallback: '7_heavy_clouds' },
  { id: 21, name: '薄霧 (Mist)', stockFallback: '2_light_fog' },
  { id: 20, name: '濃霧 (Fog)', stockFallback: '1_heavy_fog' },
  { id: 3, name: '毛毛雨 (Light Drizzle)', stockFallback: '7_heavy_clouds' },
  { id: 6, name: '小雨 (Light Rain)', stockFallback: '7_heavy_clouds' },
  { id: 7, name: '中雨 (Rain)', stockFallback: '7_heavy_clouds' },
  { id: 8, name: '大雨 (Heavy Rain)', stockFallback: '7_heavy_clouds' },
  { id: 1, name: '雷雨 (Thunderstorm)', stockFallback: '7_heavy_clouds' }
];

function stripIniComment(val) {
  if (val === undefined || val === null) return '';
  return String(val).split(';')[0].trim();
}

function numVal(val, fallback = 0) {
  const n = Number(stripIniComment(val));
  return Number.isFinite(n) ? n : fallback;
}

function readIniFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return {};
  try {
    return parseIni(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return {};
  }
}

function writeIniFile(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, serializeIni(obj), 'utf8');
}

function ensureOrigBackup(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return;
  const bakPath = filePath + '.hub-orig.bak';
  if (!fs.existsSync(bakPath)) {
    try {
      fs.copyFileSync(filePath, bakPath);
    } catch {
      // Ignore backup errors
    }
  }
}

function sanitizePresetName(name) {
  return String(name || '')
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    .slice(0, 64);
}

function listDirNames(dirPath, filterFn) {
  if (!dirPath || !fs.existsSync(dirPath)) return [];
  try {
    return fs
      .readdirSync(dirPath, { withFileTypes: true })
      .filter(filterFn)
      .map((d) => d.name)
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

function getCmPresetsRoot() {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(localAppData, 'AcTools Content Manager', 'Presets');
}

function getHubPresetsRoot(rootDir) {
  return path.join(rootDir, 'presets');
}

function readCurrentVideo(acDocumentsDir) {
  const ini = readIniFile(path.join(acDocumentsDir || '', 'cfg', 'video.ini'));
  const v = ini.VIDEO || {};
  const pp = ini.POST_PROCESS || {};
  const ac = ini.ASSETTOCORSA || {};
  const fx = ini.EFFECTS || {};
  return {
    width: numVal(v.WIDTH, 1920),
    height: numVal(v.HEIGHT, 1080),
    fullscreen: numVal(v.FULLSCREEN, 1) === 1,
    vsync: numVal(v.VSYNC, 0) === 1,
    fpsCapMs: numVal(v.FPS_CAP_MS, 0),
    aaSamples: numVal(v.AASAMPLES, 2),
    anisotropic: numVal(v.ANISOTROPIC, 8),
    shadowMapSize: numVal(v.SHADOW_MAP_SIZE, 2048),
    worldDetail: numVal(ac.WORLD_DETAIL, 5),
    ppEnabled: numVal(pp.ENABLED, 1) === 1,
    ppFilter: stripIniComment(pp.FILTER) || 'default',
    smoke: numVal(fx.SMOKE, 3),
    motionBlur: numVal(fx.MOTION_BLUR, 0)
  };
}

function saveCurrentVideo(acDocumentsDir, updates) {
  const filePath = path.join(acDocumentsDir, 'cfg', 'video.ini');
  ensureOrigBackup(filePath);
  const ini = readIniFile(filePath);
  ini.VIDEO = ini.VIDEO || {};
  ini.POST_PROCESS = ini.POST_PROCESS || {};
  ini.ASSETTOCORSA = ini.ASSETTOCORSA || {};
  ini.EFFECTS = ini.EFFECTS || {};

  if (updates.width !== undefined) ini.VIDEO.WIDTH = String(Math.max(640, Number(updates.width) || 1920));
  if (updates.height !== undefined) ini.VIDEO.HEIGHT = String(Math.max(480, Number(updates.height) || 1080));
  if (updates.fullscreen !== undefined) ini.VIDEO.FULLSCREEN = updates.fullscreen ? '1' : '0';
  if (updates.vsync !== undefined) ini.VIDEO.VSYNC = updates.vsync ? '1' : '0';
  if (updates.fpsCapMs !== undefined) ini.VIDEO.FPS_CAP_MS = String(Math.max(0, Number(updates.fpsCapMs) || 0));
  if (updates.aaSamples !== undefined) ini.VIDEO.AASAMPLES = String(Number(updates.aaSamples) || 0);
  if (updates.anisotropic !== undefined) ini.VIDEO.ANISOTROPIC = String(Number(updates.anisotropic) || 0);
  if (updates.shadowMapSize !== undefined) ini.VIDEO.SHADOW_MAP_SIZE = String(Number(updates.shadowMapSize) || 1024);
  if (updates.worldDetail !== undefined) ini.ASSETTOCORSA.WORLD_DETAIL = String(Math.min(5, Math.max(0, Number(updates.worldDetail) || 0)));
  if (updates.ppEnabled !== undefined) ini.POST_PROCESS.ENABLED = updates.ppEnabled ? '1' : '0';
  if (typeof updates.ppFilter === 'string' && updates.ppFilter.trim()) ini.POST_PROCESS.FILTER = updates.ppFilter.trim();
  if (updates.smoke !== undefined) ini.EFFECTS.SMOKE = String(Math.min(5, Math.max(0, Number(updates.smoke) || 0)));

  writeIniFile(filePath, ini);
  return readCurrentVideo(acDocumentsDir);
}

function readCurrentControls(acDocumentsDir) {
  const ini = readIniFile(path.join(acDocumentsDir || '', 'cfg', 'controls.ini'));
  const header = ini.HEADER || {};
  const steer = ini.STEER || {};
  const ffTweaks = ini.FF_TWEAKS || {};
  const ffEnh = ini.FF_ENHANCEMENT || {};
  const controllers = ini.CONTROLLERS || {};
  const detectedDevices = Object.entries(controllers)
    .filter(([k]) => /^CON\d+$/i.test(k))
    .map(([, val]) => stripIniComment(val))
    .filter(Boolean);

  return {
    inputMethod: stripIniComment(header.INPUT_METHOD) || 'WHEEL',
    detectedDevices,
    lock: numVal(steer.LOCK, 900),
    ffGain: numVal(steer.FF_GAIN, 1),
    filterFf: numVal(steer.FILTER_FF, 0),
    steerGamma: numVal(steer.STEER_GAMMA, 1),
    minFf: numVal(ffTweaks.MIN_FF, 0.05),
    curbs: numVal(ffEnh.CURBS, 0.4),
    road: numVal(ffEnh.ROAD, 0.5),
    slips: numVal(ffEnh.SLIPS, 0),
    abs: numVal(ffEnh.ABS, 0.2)
  };
}

function saveCurrentControls(acDocumentsDir, updates) {
  const filePath = path.join(acDocumentsDir, 'cfg', 'controls.ini');
  ensureOrigBackup(filePath);
  const ini = readIniFile(filePath);
  ini.HEADER = ini.HEADER || {};
  ini.STEER = ini.STEER || {};
  ini.FF_TWEAKS = ini.FF_TWEAKS || {};
  ini.FF_ENHANCEMENT = ini.FF_ENHANCEMENT || {};

  if (typeof updates.inputMethod === 'string' && ['WHEEL', 'X360', 'KEYBOARD'].includes(updates.inputMethod)) {
    ini.HEADER.INPUT_METHOD = updates.inputMethod;
  }
  if (updates.lock !== undefined) ini.STEER.LOCK = String(Math.max(90, Math.min(1800, Number(updates.lock) || 900)));
  if (updates.ffGain !== undefined) ini.STEER.FF_GAIN = String(Math.max(0, Math.min(2, Number(updates.ffGain))));
  if (updates.filterFf !== undefined) ini.STEER.FILTER_FF = String(Math.max(0, Math.min(1, Number(updates.filterFf))));
  if (updates.steerGamma !== undefined) ini.STEER.STEER_GAMMA = String(Math.max(0.5, Math.min(4, Number(updates.steerGamma))));
  if (updates.minFf !== undefined) ini.FF_TWEAKS.MIN_FF = String(Math.max(0, Math.min(0.5, Number(updates.minFf))));
  if (updates.curbs !== undefined) ini.FF_ENHANCEMENT.CURBS = String(Math.max(0, Math.min(1, Number(updates.curbs))));
  if (updates.road !== undefined) ini.FF_ENHANCEMENT.ROAD = String(Math.max(0, Math.min(1, Number(updates.road))));
  if (updates.slips !== undefined) ini.FF_ENHANCEMENT.SLIPS = String(Math.max(0, Math.min(1, Number(updates.slips))));
  if (updates.abs !== undefined) ini.FF_ENHANCEMENT.ABS = String(Math.max(0, Math.min(1, Number(updates.abs))));

  writeIniFile(filePath, ini);
  return readCurrentControls(acDocumentsDir);
}

function readCurrentAssists(acDocumentsDir) {
  const ini = readIniFile(path.join(acDocumentsDir || '', 'cfg', 'assists.ini'));
  const a = ini.ASSISTS || {};
  return {
    idealLine: numVal(a.IDEAL_LINE, 0) === 1,
    autoBlip: numVal(a.AUTO_BLIP, 0) === 1,
    stabilityControl: numVal(a.STABILITY_CONTROL, 0),
    autoBrake: numVal(a.AUTO_BRAKE, 0) === 1,
    autoShifter: numVal(a.AUTO_SHIFTER, 0) === 1,
    abs: numVal(a.ABS, 1), // 0=Off, 1=Factory, 2=On
    tractionControl: numVal(a.TRACTION_CONTROL, 1), // 0=Off, 1=Factory, 2=On
    autoClutch: numVal(a.AUTO_CLUTCH, 1) === 1,
    visualDamage: numVal(a.VISUALDAMAGE, 1) > 0,
    damage: numVal(a.DAMAGE, 0),
    fuelRate: numVal(a.FUEL_RATE, 0),
    tyreWear: numVal(a.TYRE_WEAR, 0),
    tyreBlankets: numVal(a.TYRE_BLANKETS, 1) === 1,
    slipstream: numVal(a.SLIPSTREAM, 1)
  };
}

function saveCurrentAssists(acDocumentsDir, updates) {
  const filePath = path.join(acDocumentsDir, 'cfg', 'assists.ini');
  ensureOrigBackup(filePath);
  const ini = readIniFile(filePath);
  ini.ASSISTS = ini.ASSISTS || {};
  const a = ini.ASSISTS;

  if (updates.idealLine !== undefined) a.IDEAL_LINE = updates.idealLine ? '1' : '0';
  if (updates.autoBlip !== undefined) a.AUTO_BLIP = updates.autoBlip ? '1' : '0';
  if (updates.stabilityControl !== undefined) a.STABILITY_CONTROL = String(Math.max(0, Math.min(100, Number(updates.stabilityControl) || 0)));
  if (updates.autoBrake !== undefined) a.AUTO_BRAKE = updates.autoBrake ? '1' : '0';
  if (updates.autoShifter !== undefined) a.AUTO_SHIFTER = updates.autoShifter ? '1' : '0';
  if (updates.abs !== undefined) a.ABS = String(Math.max(0, Math.min(2, Number(updates.abs) || 0)));
  if (updates.tractionControl !== undefined) a.TRACTION_CONTROL = String(Math.max(0, Math.min(2, Number(updates.tractionControl) || 0)));
  if (updates.autoClutch !== undefined) a.AUTO_CLUTCH = updates.autoClutch ? '1' : '0';
  if (updates.visualDamage !== undefined) a.VISUALDAMAGE = updates.visualDamage ? '1' : '0';
  if (updates.damage !== undefined) a.DAMAGE = String(Math.max(0, Math.min(100, Number(updates.damage) || 0)));
  if (updates.fuelRate !== undefined) a.FUEL_RATE = String(Math.max(0, Math.min(5, Number(updates.fuelRate) || 0)));
  if (updates.tyreWear !== undefined) a.TYRE_WEAR = String(Math.max(0, Math.min(5, Number(updates.tyreWear) || 0)));
  if (updates.tyreBlankets !== undefined) a.TYRE_BLANKETS = updates.tyreBlankets ? '1' : '0';
  if (updates.slipstream !== undefined) a.SLIPSTREAM = String(Math.max(0, Math.min(5, Number(updates.slipstream) || 0)));

  writeIniFile(filePath, ini);
  return readCurrentAssists(acDocumentsDir);
}

function readWeatherFx(acInstallDir, acDocumentsDir) {
  const defaultIni = readIniFile(path.join(acInstallDir || '', 'extension', 'config', 'weather_fx.ini'));
  const userIni = readIniFile(path.join(acDocumentsDir || '', 'cfg', 'extension', 'weather_fx.ini'));
  const defBasic = defaultIni.BASIC || {};
  const usrBasic = userIni.BASIC || {};

  const implementations = listDirNames(
    path.join(acInstallDir || '', 'extension', 'weather'),
    (d) => d.isDirectory()
  );
  const controllers = listDirNames(
    path.join(acInstallDir || '', 'extension', 'weather-controllers'),
    (d) => d.isDirectory()
  );

  const enabledRaw = usrBasic.ENABLED !== undefined ? usrBasic.ENABLED : defBasic.ENABLED;
  const implRaw = usrBasic.IMPLEMENTATION !== undefined ? usrBasic.IMPLEMENTATION : defBasic.IMPLEMENTATION;
  const ctrlRaw = usrBasic.CONTROLLER !== undefined ? usrBasic.CONTROLLER : defBasic.CONTROLLER;

  return {
    cspInstalled: Boolean(acInstallDir && fs.existsSync(path.join(acInstallDir, 'dwrite.dll'))),
    enabled: numVal(enabledRaw, 1) === 1,
    implementation: stripIniComment(implRaw) || implementations[0] || 'base',
    controller: stripIniComment(ctrlRaw) || controllers[0] || 'base',
    implementations: implementations.length ? implementations : ['base'],
    controllers: controllers.length ? controllers : ['base', 'base-live']
  };
}

function saveWeatherFx(acInstallDir, acDocumentsDir, updates) {
  const filePath = path.join(acDocumentsDir, 'cfg', 'extension', 'weather_fx.ini');
  const ini = readIniFile(filePath);
  ini.BASIC = ini.BASIC || {};

  if (updates.enabled !== undefined) ini.BASIC.ENABLED = updates.enabled ? '1' : '0';
  if (typeof updates.implementation === 'string' && updates.implementation.trim()) {
    ini.BASIC.IMPLEMENTATION = updates.implementation.trim();
  }
  if (typeof updates.controller === 'string' && updates.controller.trim()) {
    ini.BASIC.CONTROLLER = updates.controller.trim();
  }

  writeIniFile(filePath, ini);
  return readWeatherFx(acInstallDir, acDocumentsDir);
}

function listAvailableWeathers(acInstallDir) {
  const root = path.join(acInstallDir || '', 'content', 'weather');
  const dirs = listDirNames(root, (d) => d.isDirectory());
  if (!dirs.length) {
    return [
      { id: '3_clear', name: 'Clear (3_clear)' },
      { id: '4_mid_clear', name: 'Mid Clear (4_mid_clear)' },
      { id: '5_light_clouds', name: 'Light Clouds (5_light_clouds)' },
      { id: '6_mid_clouds', name: 'Mid Clouds (6_mid_clouds)' },
      { id: '7_heavy_clouds', name: 'Heavy Clouds (7_heavy_clouds)' },
      { id: '2_light_fog', name: 'Light Fog (2_light_fog)' },
      { id: '1_heavy_fog', name: 'Heavy Fog (1_heavy_fog)' }
    ];
  }
  return dirs.map((id) => {
    const ini = readIniFile(path.join(root, id, 'weather.ini'));
    const label = stripIniComment(ini.HEADER && ini.HEADER.NAME) || id;
    return { id, name: `${label} (${id})` };
  });
}

function listPpFilters(acInstallDir, acDocumentsDir) {
  const set = new Set();
  const dirs = [
    path.join(acInstallDir || '', 'system', 'cfg', 'ppfilters'),
    path.join(acDocumentsDir || '', 'cfg', 'ppfilters')
  ];
  for (const dir of dirs) {
    for (const f of listDirNames(dir, (d) => d.isFile() && d.name.toLowerCase().endsWith('.ini'))) {
      set.add(f.replace(/\.ini$/i, ''));
    }
  }
  if (!set.size) set.add('default');
  return [...set].sort((a, b) => a.localeCompare(b));
}

function listPresetsForCategory(rootDir, acDocumentsDir, category) {
  const results = [];
  const hubDir = path.join(getHubPresetsRoot(rootDir), category);
  for (const file of listDirNames(hubDir, (d) => d.isFile() && d.name.toLowerCase().endsWith('.ini'))) {
    results.push({
      id: `hub:${file}`,
      name: file.replace(/\.ini$/i, ''),
      source: 'hub',
      sourceLabel: '自訂預設檔',
      deletable: true,
      filePath: path.join(hubDir, file)
    });
  }

  if (acDocumentsDir) {
    if (category === 'controls') {
      const savedDir = path.join(acDocumentsDir, 'cfg', 'controllers', 'savedsetups');
      for (const file of listDirNames(savedDir, (d) => d.isFile() && d.name.toLowerCase().endsWith('.ini'))) {
        results.push({
          id: `ac-saved:${file}`,
          name: file.replace(/\.ini$/i, ''),
          source: 'ac-saved',
          sourceLabel: 'AC 儲存設定',
          deletable: false,
          filePath: path.join(savedDir, file)
        });
      }
      const acPresetsDir = path.join(acDocumentsDir, 'cfg', 'controllers', 'presets');
      for (const file of listDirNames(acPresetsDir, (d) => d.isFile() && d.name.toLowerCase().endsWith('.ini'))) {
        results.push({
          id: `ac-builtin:${file}`,
          name: file.replace(/\.ini$/i, ''),
          source: 'ac-builtin',
          sourceLabel: 'AC 內建方向盤',
          deletable: false,
          filePath: path.join(acPresetsDir, file)
        });
      }
    } else if (category === 'assists') {
      const tplDir = path.join(acDocumentsDir, 'templates');
      for (const base of ['gamer', 'racer', 'pro', 'custom']) {
        const p = path.join(tplDir, `${base}.ini`);
        if (fs.existsSync(p)) {
          results.push({
            id: `ac-template:${base}.ini`,
            name: base.toUpperCase(),
            source: 'ac-template',
            sourceLabel: 'AC 原廠範本',
            deletable: false,
            filePath: p
          });
        }
      }
    }
  }

  // Also scan Content Manager presets if present
  const cmFolderMap = {
    video: 'Video Settings',
    assists: 'Assists'
  };
  if (cmFolderMap[category]) {
    const cmDir = path.join(getCmPresetsRoot(), cmFolderMap[category]);
    for (const file of listDirNames(cmDir, (d) => d.isFile() && d.name.toLowerCase().endsWith('.cmpreset'))) {
      results.push({
        id: `cm:${file}`,
        name: file.replace(/\.cmpreset$/i, ''),
        source: 'cm',
        sourceLabel: 'CM 預設檔',
        deletable: false,
        filePath: path.join(cmDir, file)
      });
    }
  }

  return results;
}

function getAllPresetsState(rootDir, config) {
  const acInstallDir = config.acInstallDir || '';
  const acDocumentsDir = config.acDocumentsDir || '';
  return {
    video: readCurrentVideo(acDocumentsDir),
    controls: readCurrentControls(acDocumentsDir),
    assists: readCurrentAssists(acDocumentsDir),
    weatherFx: readWeatherFx(acInstallDir, acDocumentsDir),
    ppFilters: listPpFilters(acInstallDir, acDocumentsDir),
    weathers: listAvailableWeathers(acInstallDir),
    weatherFxTypes: WEATHER_FX_TYPES,
    trackGripPresets: TRACK_GRIP_PRESETS,
    presets: {
      video: listPresetsForCategory(rootDir, acDocumentsDir, 'video').map(({ filePath, ...rest }) => rest),
      controls: listPresetsForCategory(rootDir, acDocumentsDir, 'controls').map(({ filePath, ...rest }) => rest),
      assists: listPresetsForCategory(rootDir, acDocumentsDir, 'assists').map(({ filePath, ...rest }) => rest)
    }
  };
}

function savePresetSnapshot(rootDir, acDocumentsDir, category, presetName) {
  if (!['video', 'controls', 'assists'].includes(category)) {
    throw new Error('不支援的預設檔類型');
  }
  const safe = sanitizePresetName(presetName);
  if (!safe) {
    throw new Error('請輸入有效的預設檔名稱');
  }
  const sourceMap = {
    video: path.join(acDocumentsDir, 'cfg', 'video.ini'),
    controls: path.join(acDocumentsDir, 'cfg', 'controls.ini'),
    assists: path.join(acDocumentsDir, 'cfg', 'assists.ini')
  };
  const srcFile = sourceMap[category];
  if (!fs.existsSync(srcFile)) {
    throw new Error(`找不到目前的 ${category}.ini 設定檔`);
  }
  const destDir = path.join(getHubPresetsRoot(rootDir), category);
  fs.mkdirSync(destDir, { recursive: true });
  const destFile = path.join(destDir, `${safe}.ini`);
  fs.copyFileSync(srcFile, destFile);
  return { id: `hub:${safe}.ini`, name: safe, category };
}

function applyPreset(rootDir, acDocumentsDir, category, presetId) {
  if (!['video', 'controls', 'assists'].includes(category)) {
    throw new Error('不支援的預設檔類型');
  }
  const list = listPresetsForCategory(rootDir, acDocumentsDir, category);
  const found = list.find((p) => p.id === presetId);
  if (!found || !fs.existsSync(found.filePath)) {
    throw new Error('找不到指定的預設檔');
  }

  const targetMap = {
    video: path.join(acDocumentsDir, 'cfg', 'video.ini'),
    controls: path.join(acDocumentsDir, 'cfg', 'controls.ini'),
    assists: path.join(acDocumentsDir, 'cfg', 'assists.ini')
  };
  const targetFile = targetMap[category];
  fs.mkdirSync(path.dirname(targetFile), { recursive: true });
  ensureOrigBackup(targetFile);

  if (found.source === 'cm') {
    // CM .cmpreset files are JSON objects containing key/value settings
    const raw = JSON.parse(fs.readFileSync(found.filePath, 'utf8'));
    if (category === 'assists') {
      saveCurrentAssists(acDocumentsDir, {
        idealLine: Boolean(raw.IdealLine),
        autoBlip: Boolean(raw.AutoBlip),
        autoBrake: Boolean(raw.AutoBrake),
        autoShifter: Boolean(raw.AutoShifter),
        autoClutch: Boolean(raw.AutoClutch),
        stabilityControl: Number(raw.StabilityControl || 0),
        damage: Number(raw.Damage || 0),
        fuelRate: Number(raw.FuelRate || 0),
        tyreWear: Number(raw.TyreWear || 0),
        tyreBlankets: Boolean(raw.TyreBlankets)
      });
    } else {
      throw new Error('此 CM 預設檔格式暫不支援直接套用，請改用自訂預設檔');
    }
  } else {
    // Standard INI preset: copy cleanly (and for assists templates, strip inline comments cleanly)
    const content = fs.readFileSync(found.filePath, 'utf8');
    if (category === 'assists') {
      const parsed = parseIni(content);
      if (parsed.ASSISTS) {
        for (const k of Object.keys(parsed.ASSISTS)) {
          parsed.ASSISTS[k] = stripIniComment(parsed.ASSISTS[k]);
        }
      }
      writeIniFile(targetFile, parsed);
    } else {
      fs.writeFileSync(targetFile, content, 'utf8');
    }
  }

  return {
    applied: found.name,
    category,
    video: category === 'video' ? readCurrentVideo(acDocumentsDir) : undefined,
    controls: category === 'controls' ? readCurrentControls(acDocumentsDir) : undefined,
    assists: category === 'assists' ? readCurrentAssists(acDocumentsDir) : undefined
  };
}

function deleteHubPreset(rootDir, category, presetId) {
  if (!['video', 'controls', 'assists'].includes(category)) {
    throw new Error('不支援的預設檔類型');
  }
  if (!String(presetId || '').startsWith('hub:')) {
    throw new Error('僅能刪除自訂預設檔');
  }
  const fileName = presetId.slice(4);
  if (!fileName || fileName.includes('..') || fileName.includes('/') || fileName.includes('\\')) {
    throw new Error('不合法的檔名');
  }
  const target = path.join(getHubPresetsRoot(rootDir), category, fileName);
  if (fs.existsSync(target)) {
    fs.unlinkSync(target);
  }
  return { deleted: presetId };
}

// Commercial sim-racing venue driving difficulty presets (safe: only adjusts assists & FFB sliders, never overwrites key bindings)
const RIG_DRIVING_PROFILES = [
  {
    id: 'kids',
    name: '小朋友安全 (全輔助 + FFB 40%)',
    shortName: '小朋友安全',
    description: '自動排檔、自動離合、最佳路線、穩定輔助 60%、方向盤力回饋 40%',
    assists: {
      autoShifter: true,
      autoClutch: true,
      autoBlip: true,
      autoBrake: false,
      idealLine: true,
      abs: 2,
      tractionControl: 2,
      stabilityControl: 60,
      damage: 0,
      tyreBlankets: true
    },
    controls: {
      ffGain: 0.4,
      curbs: 0.25,
      road: 0.3,
      slips: 0,
      abs: 0.15
    }
  },
  {
    id: 'rookie',
    name: '新手友善 (自排 + ABS/TC + FFB 60%)',
    shortName: '新手友善',
    description: '自動排檔、自動離合、最佳路線、穩定輔助 30%、方向盤力回饋 60%',
    assists: {
      autoShifter: true,
      autoClutch: true,
      autoBlip: true,
      autoBrake: false,
      idealLine: true,
      abs: 1,
      tractionControl: 1,
      stabilityControl: 30,
      damage: 0,
      tyreBlankets: true
    },
    controls: {
      ffGain: 0.6,
      curbs: 0.35,
      road: 0.4,
      slips: 0,
      abs: 0.2
    }
  },
  {
    id: 'sport',
    name: '進階玩家 (手排 + 原廠輔助 + FFB 80%)',
    shortName: '進階玩家',
    description: '手動換檔、自動離合、原廠 ABS/TC、關閉穩定輔助、力回饋 80%',
    assists: {
      autoShifter: false,
      autoClutch: true,
      autoBlip: true,
      autoBrake: false,
      idealLine: false,
      abs: 1,
      tractionControl: 1,
      stabilityControl: 0,
      damage: 0,
      tyreBlankets: true
    },
    controls: {
      ffGain: 0.8,
      curbs: 0.4,
      road: 0.5,
      slips: 0.1,
      abs: 0.2
    }
  },
  {
    id: 'pro',
    name: '職業擬真 (全手動 + FFB 100%)',
    shortName: '職業擬真',
    description: '手動換檔、關閉自動離合與穩定輔助、原廠 ABS/TC、力回饋 100%',
    assists: {
      autoShifter: false,
      autoClutch: false,
      autoBlip: false,
      autoBrake: false,
      idealLine: false,
      abs: 1,
      tractionControl: 1,
      stabilityControl: 0,
      damage: 0,
      tyreBlankets: true
    },
    controls: {
      ffGain: 1.0,
      curbs: 0.45,
      road: 0.5,
      slips: 0.15,
      abs: 0.2
    }
  }
];

function applyRigDrivingProfile(acDocumentsDir, payload = {}) {
  if (!acDocumentsDir) {
    throw new Error('此機台尚未設定 Documents\\Assetto Corsa 路徑');
  }
  const profileId = typeof payload.profileId === 'string' ? payload.profileId.trim() : '';
  const preset = profileId ? RIG_DRIVING_PROFILES.find((p) => p.id === profileId) : null;
  if (profileId && !preset) {
    throw new Error(`找不到指定的駕駛難度預設：${profileId}`);
  }

  const assistsUpdates = {
    ...(preset ? preset.assists : {}),
    ...(payload.assists && typeof payload.assists === 'object' ? payload.assists : {})
  };
  const controlsUpdates = {
    ...(preset ? preset.controls : {}),
    ...(payload.controls && typeof payload.controls === 'object' ? payload.controls : {})
  };
  const videoUpdates = payload.video && typeof payload.video === 'object' ? payload.video : null;

  const applied = {
    profileId: preset ? preset.id : (profileId || 'custom'),
    profileName: preset ? preset.shortName : '自訂設定'
  };

  if (Object.keys(assistsUpdates).length > 0) {
    applied.assists = saveCurrentAssists(acDocumentsDir, assistsUpdates);
  }
  if (Object.keys(controlsUpdates).length > 0) {
    applied.controls = saveCurrentControls(acDocumentsDir, controlsUpdates);
  }
  if (videoUpdates && Object.keys(videoUpdates).length > 0) {
    applied.video = saveCurrentVideo(acDocumentsDir, videoUpdates);
  }
  return applied;
}

module.exports = {
  TRACK_GRIP_PRESETS,
  WEATHER_FX_TYPES,
  RIG_DRIVING_PROFILES,
  applyRigDrivingProfile,
  getAllPresetsState,
  readCurrentVideo,
  saveCurrentVideo,
  readCurrentControls,
  saveCurrentControls,
  readCurrentAssists,
  saveCurrentAssists,
  readWeatherFx,
  saveWeatherFx,
  savePresetSnapshot,
  applyPreset,
  deleteHubPreset
};
