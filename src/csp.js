'use strict';

const fs = require('fs');
const path = require('path');
const { parseIni, serializeIni } = require('./ini');

function stripComment(val) {
  if (val === undefined || val === null) return '';
  return String(val).split(';')[0].trim();
}

function readIniSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return {};
  try {
    return parseIni(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return {};
  }
}

// Curated high-frequency CSP modules & exact real .ini keys
const CSP_MODULES = [
  {
    id: 'gui',
    file: 'gui.ini',
    title: 'GUI 介面與自動開跑 (Auto-Drive)',
    desc: '載入賽道後自動跳過 Pit 選單直接進入駕駛艙、油門起步與模擬館防誤觸選項',
    fields: [
      { section: 'BASIC', key: 'ENABLED', label: '啟用 CSP GUI 擴充', type: 'bool', default: '1' },
      { section: 'BASIC', key: 'FORCE_START', label: '載入後自動跳過 Drive 選單直接開跑', type: 'bool', default: '1' },
      { section: 'TWEAKS', key: 'USE_THROTTLE_TO_START', label: '在 Pit 選單踩油門直接開始駕駛', type: 'bool', default: '1' },
      { section: 'BASIC', key: 'NO_MOUSE', label: '隱藏滑鼠游標 (純方向盤模擬館)', type: 'bool', default: '0' },
      { section: 'HIDE', key: 'HIDE_TASKBAR', label: '隱藏右側 AC App 工具列', type: 'bool', default: '0' }
    ]
  },
  {
    id: 'general',
    file: 'general.ini',
    title: 'General Patch (CSP 總開關與系統)',
    desc: 'Custom Shaders Patch 核心開關與控制器熱重載',
    fields: [
      { section: 'BASIC', key: 'ENABLED', label: '啟用 CSP 補丁', type: 'bool', default: '1' },
      { section: 'CONTROL', key: 'RELOAD_ON_FOCUS', label: '切回視窗自動重載方向盤', type: 'bool', default: '1' },
      { section: 'CONTROL', key: 'RELEASE_DPAD', label: '釋放 D-Pad (不操控 Pit 選單)', type: 'bool', default: '0' },
      { section: 'CONTROL', key: 'UNBIND_TURBO_DIGITS', label: '停用數字鍵調整渦輪增壓', type: 'bool', default: '0' }
    ]
  },
  {
    id: 'graphics_adjustments',
    file: 'graphics_adjustments.ini',
    title: 'Graphics Adjustments & AMD FSR',
    desc: '畫質微調、AMD FSR 超解析度升頻與遠景 LOD 最佳化',
    fields: [
      { section: 'BASIC', key: 'ENABLED', label: '啟用 Graphics Adjustments', type: 'bool', default: '1' },
      { section: 'FSR', key: 'ACTIVE', label: '啟用 AMD FSR 超解析度', type: 'bool', default: '0' },
      {
        section: 'FSR',
        key: 'QUALITY2',
        label: 'FSR 畫質檔位',
        type: 'select',
        default: '0.77',
        options: [
          { value: '0.87', label: 'Best Quality (87%)' },
          { value: '0.77', label: 'Ultra Quality (77%)' },
          { value: '0.67', label: 'Quality (67%)' },
          { value: '0.59', label: 'Balanced (59%)' },
          { value: '0.5', label: 'Performance (50%)' }
        ]
      },
      { section: 'FSR', key: 'SHARPEN2', label: 'FSR 銳化強度', type: 'range', min: 0, max: 1, step: 0.05, default: '0.5' },
      { section: 'LODS', key: 'CARS_DISTANCE_MULT', label: '車輛細節距離倍率', type: 'range', min: 0.4, max: 2.0, step: 0.1, default: '1' },
      { section: 'LODS', key: 'SKIP_LOADING_FIRST_LOD_FOR_OTHER_CARS', label: '略過他車最高 LOD (省 VRAM / 加速載入)', type: 'bool', default: '0' }
    ]
  },
  {
    id: 'extra_fx',
    file: 'extra_fx.ini',
    title: 'Extra FX (進階光影後製)',
    desc: '進階環境反射、光影與動態模糊（關閉可大幅提升三螢幕 FPS）',
    fields: [
      { section: 'BASIC', key: 'ENABLED', label: '啟用 Extra FX', type: 'bool', default: '0' },
      { section: 'BASIC', key: 'ALLOW_IN_TRIPLE', label: '三螢幕模式允許 Extra FX', type: 'bool', default: '0' },
      { section: 'MOTION_BLUR', key: 'ENABLED', label: '啟用進階動態模糊', type: 'bool', default: '0' },
      { section: 'MOTION_BLUR', key: 'MULT', label: '動態模糊強度', type: 'range', min: 0, max: 1, step: 0.05, default: '0.5' }
    ]
  },
  {
    id: 'lighting_fx',
    file: 'lighting_fx.ini',
    title: 'Lighting FX (夜間動態燈光)',
    desc: '車燈、賽道夜間照明與動態環境光照',
    fields: [
      { section: 'BASIC', key: 'ENABLED', label: '啟用 Lighting FX', type: 'bool', default: '1' },
      { section: 'BASIC', key: 'BRIGHTNESS_MULT', label: '整體燈光亮度倍率', type: 'range', min: 0.2, max: 2.0, step: 0.05, default: '1' }
    ]
  },
  {
    id: 'grass_fx',
    file: 'grass_fx.ini',
    title: 'Grass FX (3D 動態草地)',
    desc: '賽道旁程序化 3D 草地品質與陰影',
    fields: [
      { section: 'BASIC', key: 'ENABLED', label: '啟用 Grass FX', type: 'bool', default: '1' },
      {
        section: 'BASIC',
        key: 'QUALITY',
        label: '草地密度與品質',
        type: 'select',
        default: '2',
        options: [
          { value: '0', label: '0 - 極低 (Very Low)' },
          { value: '1', label: '1 - 低 (Low)' },
          { value: '2', label: '2 - 中 (Medium)' },
          { value: '3', label: '3 - 高 (High)' },
          { value: '4', label: '4 - 極高 (Very High)' }
        ]
      },
      { section: 'RENDERING', key: 'CAST_SHADOWS', label: '草地投射陰影 (較吃效能)', type: 'bool', default: '0' }
    ]
  },
  {
    id: 'ffb_tweaks',
    file: 'ffb_tweaks.ini',
    title: 'FFB Tweaks (力回饋進階強化)',
    desc: '物理陀螺儀回正 (Gyro2)、純淨力回饋與壓縮增益',
    fields: [
      { section: 'BASIC', key: 'ENABLED', label: '啟用 FFB Tweaks', type: 'bool', default: '1' },
      { section: 'GYRO2', key: 'ENABLED', label: '啟用新版物理陀螺儀回正 (Gyro2)', type: 'bool', default: '0' },
      { section: 'POSTPROCESSING', key: 'CLEAN_FFB', label: '純淨 FFB (避免重複疊加)', type: 'bool', default: '1' },
      { section: 'POSTPROCESSING', key: 'RANGE_COMPRESSION', label: '細微力回饋壓縮放大', type: 'range', min: 0.5, max: 2.5, step: 0.05, default: '1.0' },
      { section: 'POSTPROCESSING', key: 'DIRT_VIBRATION', label: '砂石／草地路面震動', type: 'range', min: 0, max: 1.5, step: 0.05, default: '0.0' }
    ]
  },
  {
    id: 'neck',
    file: 'neck.ini',
    title: 'Neck FX (擬真車手頭部視角)',
    desc: '過彎自動看向 Apex 彎心、G 值傾斜與防手震',
    fields: [
      { section: 'BASIC', key: 'ENABLED', label: '啟用 Neck FX', type: 'bool', default: '0' },
      { section: 'BASIC', key: 'ENABLED_IN_BASE_MODE', label: '一般螢幕啟用', type: 'bool', default: '1' },
      { section: 'BASIC', key: 'ENABLED_IN_REPLAY', label: '重播畫面啟用', type: 'bool', default: '1' }
    ]
  },
  {
    id: 'smart_mirror',
    file: 'smart_mirror.ini',
    title: 'Smart Mirror (擬真後照鏡)',
    desc: '真實倒車鏡反射與跳幀效能優化',
    fields: [
      { section: 'BASIC', key: 'ENABLED', label: '啟用 Smart Mirror', type: 'bool', default: '1' },
      { section: 'PERFORMANCE', key: 'COMPACT_FORMAT', label: '精簡色彩格式 (提升 FPS)', type: 'bool', default: '1' },
      {
        section: 'PERFORMANCE',
        key: 'SKIP_FRAMES',
        label: '後照鏡跳幀補間',
        type: 'select',
        default: '0',
        options: [
          { value: '0', label: '0 - 不跳幀 (最流暢)' },
          { value: '1', label: '1 - 跳 1 幀' },
          { value: '2', label: '2 - 跳 2 幀' },
          { value: '3', label: '3 - 跳 3 幀 (最省效能)' }
        ]
      }
    ]
  },
  {
    id: 'particles_fx',
    file: 'particles_fx.ini',
    title: 'Particles & Tyres FX (粒子／煙霧／火花)',
    desc: '輪胎濃煙、煞車火花與雨天水花特效',
    fields: [
      { section: 'BASIC', key: 'ENABLED', label: '啟用 Particles FX', type: 'bool', default: '1' }
    ]
  }
];

const CSP_QUICK_PRESETS = {
  high_fps: {
    label: '電競高幀率 (High FPS)',
    changes: {
      'extra_fx.ini': { BASIC: { ENABLED: '0' }, MOTION_BLUR: { ENABLED: '0' } },
      'grass_fx.ini': { BASIC: { ENABLED: '1', QUALITY: '1' }, RENDERING: { CAST_SHADOWS: '0' } },
      'smart_mirror.ini': { BASIC: { ENABLED: '1' }, PERFORMANCE: { COMPACT_FORMAT: '1', SKIP_FRAMES: '1' } },
      'graphics_adjustments.ini': {
        BASIC: { ENABLED: '1' },
        FSR: { ACTIVE: '1', QUALITY2: '0.77', SHARPEN2: '0.5' },
        LODS: { SKIP_LOADING_FIRST_LOD_FOR_OTHER_CARS: '1' }
      }
    }
  },
  ultra_visual: {
    label: '展示高畫質 (Ultra Visual)',
    changes: {
      'extra_fx.ini': { BASIC: { ENABLED: '1' }, MOTION_BLUR: { ENABLED: '1', MULT: '0.35' } },
      'lighting_fx.ini': { BASIC: { ENABLED: '1', BRIGHTNESS_MULT: '1.15' } },
      'grass_fx.ini': { BASIC: { ENABLED: '1', QUALITY: '3' }, RENDERING: { CAST_SHADOWS: '1' } },
      'smart_mirror.ini': { BASIC: { ENABLED: '1' }, PERFORMANCE: { COMPACT_FORMAT: '0', SKIP_FRAMES: '0' } },
      'graphics_adjustments.ini': {
        BASIC: { ENABLED: '1' },
        FSR: { ACTIVE: '0' },
        LODS: { CARS_DISTANCE_MULT: '1.4', SKIP_LOADING_FIRST_LOD_FOR_OTHER_CARS: '0' }
      }
    }
  },
  sim_pro_ffb: {
    label: '擬真手感 / 甩尾強化 (Gyro2)',
    changes: {
      'ffb_tweaks.ini': {
        BASIC: { ENABLED: '1' },
        GYRO2: { ENABLED: '1' },
        POSTPROCESSING: { CLEAN_FFB: '1', RANGE_COMPRESSION: '1.15', DIRT_VIBRATION: '0.25' }
      },
      'neck.ini': { BASIC: { ENABLED: '1', ENABLED_IN_BASE_MODE: '1', ENABLED_IN_REPLAY: '1' } }
    }
  }
};

function validateIniFileName(fileName) {
  const clean = String(fileName || '').trim();
  if (!clean || !clean.toLowerCase().endsWith('.ini') || clean.includes('..') || clean.includes('/') || clean.includes('\\')) {
    throw new Error('不合法的 CSP .ini 檔名');
  }
  return clean;
}

function getCspState(acInstallDir, acDocumentsDir) {
  const cspInstalled = Boolean(acInstallDir && fs.existsSync(path.join(acInstallDir, 'dwrite.dll')));
  const verIni = readIniSafe(path.join(acDocumentsDir || '', 'cfg', 'extension', 'state', 'version.ini'));
  const build = stripComment(verIni.VERSION && verIni.VERSION.BUILD) || '';

  const defaultCfgDir = path.join(acInstallDir || '', 'extension', 'config');
  const userCfgDir = path.join(acDocumentsDir || '', 'cfg', 'extension');

  const modules = CSP_MODULES.map((mod) => {
    const defIni = readIniSafe(path.join(defaultCfgDir, mod.file));
    const usrIni = readIniSafe(path.join(userCfgDir, mod.file));
    const hasOverride = fs.existsSync(path.join(userCfgDir, mod.file));

    const fields = mod.fields.map((f) => {
      const usrVal = usrIni[f.section] && usrIni[f.section][f.key];
      const defVal = defIni[f.section] && defIni[f.section][f.key];
      const effectiveRaw = usrVal !== undefined ? stripComment(usrVal) : (defVal !== undefined ? stripComment(defVal) : f.default);
      return {
        ...f,
        value: effectiveRaw,
        overridden: usrVal !== undefined
      };
    });

    return {
      id: mod.id,
      file: mod.file,
      title: mod.title,
      desc: mod.desc,
      hasOverride,
      fields
    };
  });

  // List all .ini files available in AC's extension/config for raw editor
  let allFiles = [];
  if (fs.existsSync(defaultCfgDir)) {
    try {
      allFiles = fs
        .readdirSync(defaultCfgDir, { withFileTypes: true })
        .filter((d) => d.isFile() && d.name.toLowerCase().endsWith('.ini') && !d.name.startsWith('data_'))
        .map((d) => ({
          file: d.name,
          hasOverride: fs.existsSync(path.join(userCfgDir, d.name))
        }))
        .sort((a, b) => a.file.localeCompare(b.file));
    } catch {
      allFiles = [];
    }
  }

  return {
    cspInstalled,
    build,
    presets: Object.entries(CSP_QUICK_PRESETS).map(([id, p]) => ({ id, label: p.label })),
    modules,
    allFiles
  };
}

function saveCspModule(acDocumentsDir, fileName, updates) {
  if (!acDocumentsDir) throw new Error('尚未設定 Assetto Corsa 文件夾路徑');
  const cleanFile = validateIniFileName(fileName);
  const target = path.join(acDocumentsDir, 'cfg', 'extension', cleanFile);
  fs.mkdirSync(path.dirname(target), { recursive: true });

  const ini = readIniSafe(target);
  for (const [section, entries] of Object.entries(updates || {})) {
    if (!entries || typeof entries !== 'object') continue;
    ini[section] = ini[section] || {};
    for (const [key, val] of Object.entries(entries)) {
      ini[section][key] = String(val);
    }
  }

  fs.writeFileSync(target, serializeIni(ini), 'utf8');
  return { ok: true, file: cleanFile, path: target };
}

function applyCspQuickPreset(acInstallDir, acDocumentsDir, presetId) {
  const preset = CSP_QUICK_PRESETS[presetId];
  if (!preset) throw new Error(`未知的 CSP 快捷預設：${presetId}`);
  for (const [file, updates] of Object.entries(preset.changes)) {
    saveCspModule(acDocumentsDir, file, updates);
  }
  return {
    ok: true,
    presetId,
    label: preset.label,
    state: getCspState(acInstallDir, acDocumentsDir)
  };
}

function readCspRaw(acInstallDir, acDocumentsDir, fileName) {
  const cleanFile = validateIniFileName(fileName);
  const userPath = path.join(acDocumentsDir || '', 'cfg', 'extension', cleanFile);
  const defaultPath = path.join(acInstallDir || '', 'extension', 'config', cleanFile);
  const hasOverride = Boolean(acDocumentsDir && fs.existsSync(userPath));
  const userText = hasOverride ? fs.readFileSync(userPath, 'utf8') : '';
  const defaultPreview = acInstallDir && fs.existsSync(defaultPath)
    ? fs.readFileSync(defaultPath, 'utf8').slice(0, 6000)
    : '';

  return {
    file: cleanFile,
    hasOverride,
    userText,
    defaultPreview
  };
}

function saveCspRaw(acInstallDir, acDocumentsDir, fileName, text, reset = false) {
  if (!acDocumentsDir) throw new Error('尚未設定 Assetto Corsa 文件夾路徑');
  const cleanFile = validateIniFileName(fileName);
  const userPath = path.join(acDocumentsDir, 'cfg', 'extension', cleanFile);

  if (reset) {
    if (fs.existsSync(userPath)) fs.unlinkSync(userPath);
    return { ok: true, reset: true, file: cleanFile, state: getCspState(acInstallDir, acDocumentsDir) };
  }

  fs.mkdirSync(path.dirname(userPath), { recursive: true });
  fs.writeFileSync(userPath, String(text || ''), 'utf8');
  return { ok: true, reset: false, file: cleanFile, state: getCspState(acInstallDir, acDocumentsDir) };
}

module.exports = {
  CSP_MODULES,
  CSP_QUICK_PRESETS,
  getCspState,
  saveCspModule,
  applyCspQuickPreset,
  readCspRaw,
  saveCspRaw
};
