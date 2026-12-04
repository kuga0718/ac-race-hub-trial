'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Assetto Corsa stock & mod JSON files frequently contain UTF-8 BOM, unescaped
 * newlines/tabs/control characters inside string literals, or trailing commas.
 * This helper safely sanitizes and parses them.
 */
function sanitizeJsonString(raw) {
  // Strip UTF-8 BOM
  let text = String(raw || '').replace(/^\uFEFF/, '');
  let out = '';
  let inStr = false;
  let escaped = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const code = text.charCodeAt(i);
    if (inStr) {
      if (escaped) {
        out += ch;
        escaped = false;
      } else if (ch === '\\') {
        out += ch;
        escaped = true;
      } else if (ch === '"') {
        out += ch;
        inStr = false;
      } else if (ch === '\n') {
        out += '\\n';
      } else if (ch === '\r') {
        out += '\\r';
      } else if (ch === '\t') {
        out += '\\t';
      } else if (code < 0x20) {
        out += ' ';
      } else {
        out += ch;
      }
    } else {
      if (ch === '"') {
        inStr = true;
        out += ch;
      } else if (code < 0x20 && ch !== '\n' && ch !== '\r' && ch !== '\t') {
        out += ' ';
      } else {
        out += ch;
      }
    }
  }

  // Remove trailing commas before } or ]
  return out.replace(/,\s*([}\]])/g, '$1');
}

function safeReadJson(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(sanitizeJsonString(raw));
  } catch (err) {
    return null;
  }
}

function listSubdirs(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return [];
  try {
    return fs
      .readdirSync(dirPath, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return [];
  }
}

function scanCars(acInstallDir) {
  const carsRoot = path.join(acInstallDir, 'content', 'cars');
  const carIds = listSubdirs(carsRoot);
  const cars = [];

  for (const carId of carIds) {
    const carDir = path.join(carsRoot, carId);
    const uiJsonPath = path.join(carDir, 'ui', 'ui_car.json');
    const hasUiJson = fs.existsSync(uiJsonPath);
    const skinsDir = path.join(carDir, 'skins');
    const skinIds = listSubdirs(skinsDir);

    // Skip empty or incomplete car folders that have neither UI metadata nor skins
    if (!hasUiJson && skinIds.length === 0) continue;

    const ui = hasUiJson ? safeReadJson(uiJsonPath) : null;
    const skins = skinIds.map((skinId) => {
      const skinUiPath = path.join(skinsDir, skinId, 'ui_skin.json');
      const skinUi = fs.existsSync(skinUiPath) ? safeReadJson(skinUiPath) : null;
      const previewPath = path.join(skinsDir, skinId, 'preview.jpg');
      return {
        id: skinId,
        name: (skinUi && skinUi.skinname) || skinId,
        hasPreview: fs.existsSync(previewPath)
      };
    });

    const defaultSkin = skins.find((s) => s.hasPreview) || skins[0] || null;
    const tags = Array.isArray(ui && ui.tags) ? ui.tags.map((t) => String(t).replace(/^#/, '')) : [];

    cars.push({
      id: carId,
      name: (ui && ui.name) || carId,
      brand: (ui && ui.brand) || 'Unknown',
      class: (ui && ui.class) || 'street',
      country: (ui && ui.country) || '',
      year: (ui && ui.year) || '',
      tags,
      specs: (ui && ui.specs) || {},
      skins,
      defaultSkin: defaultSkin ? defaultSkin.id : '',
      previewUrl: defaultSkin && defaultSkin.hasPreview
        ? `/api/asset-image?type=car&id=${encodeURIComponent(carId)}&skin=${encodeURIComponent(defaultSkin.id)}`
        : ''
    });
  }

  cars.sort((a, b) => a.name.localeCompare(b.name));
  return cars;
}

function scanTracks(acInstallDir) {
  const tracksRoot = path.join(acInstallDir, 'content', 'tracks');
  const trackIds = listSubdirs(tracksRoot);
  const tracks = [];

  for (const trackId of trackIds) {
    const trackDir = path.join(tracksRoot, trackId);
    const uiDir = path.join(trackDir, 'ui');
    if (!fs.existsSync(uiDir)) continue;

    const rootUiJson = path.join(uiDir, 'ui_track.json');
    const hasRootUi = fs.existsSync(rootUiJson);
    if (hasRootUi) {
      const ui = safeReadJson(rootUiJson) || {};
      const hasPreview = fs.existsSync(path.join(uiDir, 'preview.png'));
      const tags = Array.isArray(ui.tags) ? ui.tags.map((t) => String(t).replace(/^#/, '')) : [];
      tracks.push({
        key: `${trackId}`,
        id: trackId,
        config: '',
        name: ui.name || trackId,
        country: ui.country || 'Unknown',
        city: ui.city || '',
        length: ui.length || '',
        pitboxes: Number(ui.pitboxes) || 0,
        tags,
        previewUrl: hasPreview
          ? `/api/asset-image?type=track&id=${encodeURIComponent(trackId)}`
          : ''
      });
    }

    // Multi-layout & add-on layout tracks (e.g. content/tracks/<track>/ui/<layout>/ui_track.json)
    // When a root ui_track.json also exists, only include sub-layouts that have a matching models_<layout>.ini
    const layouts = listSubdirs(uiDir);
    for (const layoutId of layouts) {
      const layoutUiJson = path.join(uiDir, layoutId, 'ui_track.json');
      if (!fs.existsSync(layoutUiJson)) continue;
      if (hasRootUi && !fs.existsSync(path.join(trackDir, `models_${layoutId}.ini`))) continue;
      const ui = safeReadJson(layoutUiJson) || {};
      const hasPreview = fs.existsSync(path.join(uiDir, layoutId, 'preview.png'));
      const tags = Array.isArray(ui.tags) ? ui.tags.map((t) => String(t).replace(/^#/, '')) : [];
      tracks.push({
        key: `${trackId}::${layoutId}`,
        id: trackId,
        config: layoutId,
        name: ui.name || `${trackId} (${layoutId})`,
        country: ui.country || 'Unknown',
        city: ui.city || '',
        length: ui.length || '',
        pitboxes: Number(ui.pitboxes) || 0,
        tags,
        previewUrl: hasPreview
          ? `/api/asset-image?type=track&id=${encodeURIComponent(trackId)}&config=${encodeURIComponent(layoutId)}`
          : ''
      });
    }
  }

  tracks.sort((a, b) => a.name.localeCompare(b.name));
  return tracks;
}

function getDemoAssets() {
  return {
    isDemo: true,
    tracks: [
      {
        key: 'ks_nordschleife::tourist',
        id: 'ks_nordschleife',
        config: 'tourist',
        name: 'Nordschleife - Tourist (Demo)',
        country: 'Germany',
        city: 'Nürburg',
        length: '19100 m',
        pitboxes: 32,
        tags: ['circuit', 'trackday', 'historic'],
        previewUrl: ''
      },
      {
        key: 'monza',
        id: 'monza',
        config: '',
        name: 'Autodromo Nazionale Monza (Demo)',
        country: 'Italy',
        city: 'Monza',
        length: '5793 m',
        pitboxes: 24,
        tags: ['circuit', 'f1', 'gt3'],
        previewUrl: ''
      },
      {
        key: 'drift',
        id: 'drift',
        config: '',
        name: 'Drift Playground (Demo)',
        country: 'Japan',
        city: 'Ebisu',
        length: '2100 m',
        pitboxes: 16,
        tags: ['drift', 'touge'],
        previewUrl: ''
      }
    ],
    cars: [
      {
        id: 'ks_porsche_911_gt3_r_2016',
        name: 'Porsche 911 GT3 R (Demo)',
        brand: 'Porsche',
        class: 'race',
        country: 'Germany',
        year: 2016,
        tags: ['gt3', 'race', 'rwd'],
        specs: { bhp: '500 bhp', weight: '1220 kg' },
        skins: [{ id: '00_racing', name: 'Factory Racing', hasPreview: false }],
        defaultSkin: '00_racing',
        previewUrl: ''
      },
      {
        id: 'ks_mazda_rx7_tuned',
        name: 'Mazda RX-7 Tuned (Demo)',
        brand: 'Mazda',
        class: 'street',
        country: 'Japan',
        year: 1995,
        tags: ['drift', 'jdm', 'street'],
        specs: { bhp: '375 bhp', weight: '1260 kg' },
        skins: [{ id: 'red_spirit', name: 'Red Spirit', hasPreview: false }],
        defaultSkin: 'red_spirit',
        previewUrl: ''
      }
    ]
  };
}

function scanAllAssets(acInstallDir) {
  if (!acInstallDir || !fs.existsSync(path.join(acInstallDir, 'content'))) {
    return getDemoAssets();
  }
  return {
    isDemo: false,
    tracks: scanTracks(acInstallDir),
    cars: scanCars(acInstallDir)
  };
}

module.exports = { scanAllAssets, scanCars, scanTracks, safeReadJson };
