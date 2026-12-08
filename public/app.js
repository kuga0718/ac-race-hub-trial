'use strict';

const state = {
  tracks: [],
  cars: [],
  allTracks: [],
  allCars: [],
  selectedTrack: null,
  selectedCar: null,
  selectedSkin: '',
  status: null,
  presetsData: null,
  modsData: null,
  replays: [],
  rigs: [],
  rigProfiles: [],
  masterWsUrls: [],
  lanIpOptions: [],
  selectedRigIds: new Set(),
  rigAssignments: {}, // rigId -> { carId, skinId, playerName, profileId, ballast, restrictor }
  raceCarPool: [], // [{ carId, skinId, slots }]
  raceState: null,
  recordsLaps: null,
  recordsRaces: null,
  cspData: null,
  authStatus: null,
  appBooted: false,
  uiWs: null
};

const $ = (id) => document.getElementById(id);

function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(window.__toastTimer);
  window.__toastTimer = setTimeout(() => el.classList.remove('show'), 3600);
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

function isGuestMode() {
  return Boolean(state.authStatus && state.authStatus.enforced && !state.authStatus.loggedIn);
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...opts
  });
  const data = await res.json();
  if (res.status === 401 && data && data.authRequired) {
    showAuthOverlay('login', '此操作需要管理員權限，請先登入管理員帳號');
    throw new Error(data.error || '訪客預覽模式無法操控，請先登入管理員');
  }
  if (!res.ok) throw new Error(data.error || '請求失敗');
  return data;
}

/* ==================== Navigation ==================== */
function switchTab(tabName) {
  document.body.classList.toggle('tab-drive-active', tabName === 'drive');
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tabName);
  });
  document.querySelectorAll('.mode-card[data-hero-tab]').forEach((card) => {
    card.classList.toggle('active', card.dataset.heroTab === tabName);
  });
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `tab-${tabName}`);
  });
  if (tabName === 'rigs') loadRigs();
  if (tabName === 'race') loadRaceStatus();
  if (tabName === 'records') loadRecords();
  if (tabName === 'presets') loadPresets();
  if (tabName === 'csp') loadCspSettings();
  if (tabName === 'mods') loadMods();
  if (tabName === 'replays') loadReplays();
}

/* ==================== Status & Drive ==================== */
async function refreshStatus() {
  try {
    const s = await api('/api/status');
    state.status = s;

    const statusBadge = $('gameStatusBadge');
    if (s.inGame) {
      statusBadge.textContent = '● 遊戲中 (IN-GAME)';
      statusBadge.className = 'badge live';
    } else {
      statusBadge.textContent = '○ 待機中';
      statusBadge.className = 'badge';
    }

    const modeBadge = $('modeBadge');
    if (s.isDemo) {
      modeBadge.textContent = '示範模式 (請設定 AC 路徑)';
      modeBadge.className = 'badge demo';
    } else {
      modeBadge.textContent = `已連線本機資產 (${s.trackCount} 賽道 / ${s.carCount} 車輛)`;
      modeBadge.className = 'badge live';
    }

    if (s.guestMode || isGuestMode()) {
      $('lanUrlHint').textContent = 'KUGA 賽車模擬館 · 訪客預覽模式（唯讀）';
    } else {
      $('lanUrlHint').textContent = s.lanUrls && s.lanUrls.length
        ? `iPad 連線網址：${s.lanUrls[0]}`
        : `本機網址：http://localhost:${s.port}`;
    }
  } catch (err) {
    console.error(err);
  }
}

function populateSelect(id, items, defaultLabel) {
  const el = $(id);
  const current = el.value;
  if (el.options.length > 1) return;
  el.innerHTML = `<option value="">${defaultLabel}</option>` +
    items.map((x) => `<option value="${escapeHtml(x)}">${escapeHtml(x)}</option>`).join('');
  el.value = current;
}

async function loadTracks() {
  const q = encodeURIComponent($('trackSearch').value.trim());
  const tag = encodeURIComponent($('trackTagFilter').value);
  const country = encodeURIComponent($('trackCountryFilter').value);
  const data = await api(`/api/tracks?q=${q}&tag=${tag}&country=${country}`);
  state.tracks = data.tracks;
  if (!q && !tag && !country) {
    state.allTracks = data.tracks;
    populateRigTrackSelect();
    populateRaceTrackSelect();
  }
  $('trackCountLabel').textContent = `${data.count} / ${data.total}`;

  populateSelect('trackTagFilter', data.tags, '全部標籤');
  populateSelect('trackCountryFilter', data.countries, '全部地區');
  renderTracks();
}

async function loadCars() {
  const q = encodeURIComponent($('carSearch').value.trim());
  const brand = encodeURIComponent($('carBrandFilter').value);
  const cls = encodeURIComponent($('carClassFilter').value);
  const data = await api(`/api/cars?q=${q}&brand=${brand}&class=${cls}`);
  state.cars = data.cars;
  if (!q && !brand && !cls) {
    state.allCars = data.cars;
    populateRaceCarSelect();
    // Seed initial car pool once if empty and a car exists
    if (!state.raceCarPool.length && data.cars.length) {
      const seed = state.selectedCar || data.cars[0];
      state.raceCarPool.push({ carId: seed.id, skinId: seed.defaultSkin || '', slots: 4 });
      renderRaceCarPool();
    }
    renderRigs();
    renderRaceRigs();
  }
  $('carCountLabel').textContent = `${data.count} / ${data.total}`;

  populateSelect('carBrandFilter', data.brands, '全部品牌');
  populateSelect('carClassFilter', data.classes, '全部級別');
  renderCars();
}

function renderTracks() {
  const grid = $('trackGrid');
  if (!state.tracks.length) {
    grid.innerHTML = '<div style="color:var(--muted);padding:12px;">找不到符合條件的賽道</div>';
    return;
  }
  grid.innerHTML = state.tracks.map((t) => {
    const selected = state.selectedTrack && state.selectedTrack.key === t.key ? 'selected' : '';
    const thumb = t.previewUrl
      ? `<img class="card-thumb" loading="lazy" src="${t.previewUrl}" alt="${escapeHtml(t.name)}"/>`
      : `<div class="card-thumb">無預覽圖</div>`;
    const tagsHtml = t.tags.slice(0, 3).map((tag) => `<span class="tag">${escapeHtml(tag)}</span>`).join('');
    return `
      <div class="card ${selected}" data-track-key="${escapeHtml(t.key)}">
        ${thumb}
        <div class="card-body">
          <div class="card-title">${escapeHtml(t.name)}</div>
          <div class="card-meta">${escapeHtml(t.country)} ${t.length ? '· ' + escapeHtml(t.length) : ''}</div>
          <div class="tags">${tagsHtml}</div>
        </div>
      </div>
    `;
  }).join('');

  grid.querySelectorAll('.card').forEach((card) => {
    card.addEventListener('click', () => {
      const key = card.getAttribute('data-track-key');
      state.selectedTrack = state.tracks.find((t) => t.key === key) || null;
      renderTracks();
      updateDock();
    });
  });
}

function renderCars() {
  const grid = $('carGrid');
  if (!state.cars.length) {
    grid.innerHTML = '<div style="color:var(--muted);padding:12px;">找不到符合條件的車輛</div>';
    return;
  }
  grid.innerHTML = state.cars.map((c) => {
    const selected = state.selectedCar && state.selectedCar.id === c.id ? 'selected' : '';
    const thumb = c.previewUrl
      ? `<img class="card-thumb" loading="lazy" src="${c.previewUrl}" alt="${escapeHtml(c.name)}"/>`
      : `<div class="card-thumb">無預覽圖</div>`;
    const bhp = c.specs && c.specs.bhp ? ` · ${escapeHtml(c.specs.bhp)}` : '';
    return `
      <div class="card ${selected}" data-car-id="${escapeHtml(c.id)}">
        ${thumb}
        <div class="card-body">
          <div class="card-title">${escapeHtml(c.name)}</div>
          <div class="card-meta">${escapeHtml(c.brand)}${bhp}</div>
        </div>
      </div>
    `;
  }).join('');

  grid.querySelectorAll('.card').forEach((card) => {
    card.addEventListener('click', () => {
      const id = card.getAttribute('data-car-id');
      state.selectedCar = state.cars.find((c) => c.id === id) || null;
      state.selectedSkin = state.selectedCar ? state.selectedCar.defaultSkin : '';
      renderCars();
      renderSkins();
      updateDock();
    });
  });
}

function renderSkins() {
  const bar = $('skinBar');
  const select = $('skinSelect');
  if (!state.selectedCar || !state.selectedCar.skins.length) {
    bar.style.display = 'none';
    return;
  }
  bar.style.display = 'flex';
  select.innerHTML = state.selectedCar.skins
    .map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.name)}</option>`)
    .join('');
  select.value = state.selectedSkin;
}

function updateDock() {
  $('dockTrack').textContent = state.selectedTrack ? state.selectedTrack.name : '尚未選擇賽道';
  $('dockCar').textContent = state.selectedCar ? `${state.selectedCar.name}${state.selectedSkin ? ' (' + state.selectedSkin + ')' : ''}` : '尚未選擇車輛';
}

/* ==================== Presets & Settings ==================== */
async function loadPresets() {
  try {
    const data = await api('/api/presets');
    state.presetsData = data;
    populateDriveEnvironment(data);
    populatePresetsForm(data);
  } catch (err) {
    showToast(`讀取預設檔失敗：${err.message}`);
  }
}

function populateDriveEnvironment(data) {
  const gripEl = $('envTrackGrip');
  if (!gripEl.options.length) {
    gripEl.innerHTML = data.trackGripPresets
      .map((g) => `<option value="${escapeHtml(g.id)}">${escapeHtml(g.name)}</option>`)
      .join('');
  }

  const wfxEl = $('envWeatherFxType');
  if (!wfxEl.options.length) {
    wfxEl.innerHTML = '<option value="">不使用 WeatherFX 覆寫（改用原廠天氣）</option>' +
      data.weatherFxTypes.map((w) => `<option value="${w.id}">${escapeHtml(w.name)}</option>`).join('');
    wfxEl.value = '15';
  }

  const stockEl = $('envStockWeather');
  if (!stockEl.options.length) {
    stockEl.innerHTML = data.weathers
      .map((w) => `<option value="${escapeHtml(w.id)}">${escapeHtml(w.name)}</option>`)
      .join('');
    if (data.weathers.some((w) => w.id === '3_clear')) stockEl.value = '3_clear';
  }

  const wfx = data.weatherFx;
  const badge = $('driveWfxBadge');
  if (wfx.cspInstalled && wfx.enabled) {
    badge.textContent = `CSP WeatherFX 啟用中 (${wfx.implementation} / ${wfx.controller})`;
    badge.className = 'badge live';
  } else if (wfx.cspInstalled) {
    badge.textContent = 'CSP 已安裝（WeatherFX 未啟用）';
    badge.className = 'badge demo';
  } else {
    badge.textContent = '原廠天氣模式';
    badge.className = 'badge';
  }
}

function renderPresetSelect(elId, list, placeholder) {
  const el = $(elId);
  const prev = el.value;
  el.innerHTML = `<option value="">${placeholder}</option>` +
    list.map((p) => `<option value="${escapeHtml(p.id)}">[${escapeHtml(p.sourceLabel)}] ${escapeHtml(p.name)}</option>`).join('');
  if (list.some((p) => p.id === prev)) el.value = prev;
}

function populatePresetsForm(data) {
  // Preset dropdowns
  renderPresetSelect('videoPresetSelect', data.presets.video, '選擇畫質預設檔...');
  renderPresetSelect('controlsPresetSelect', data.presets.controls, '選擇方向盤/按鍵預設檔...');
  renderPresetSelect('assistsPresetSelect', data.presets.assists, '選擇輔助預設檔...');

  // Video
  const v = data.video;
  $('vidWidth').value = v.width;
  $('vidHeight').value = v.height;
  const resKey = `${v.width}x${v.height}`;
  $('vidResQuick').value = [...$('vidResQuick').options].some((o) => o.value === resKey) ? resKey : '';
  $('vidAA').value = String(v.aaSamples);
  $('vidAniso').value = String(v.anisotropic);
  $('vidShadow').value = String(v.shadowMapSize);
  $('vidWorld').value = String(v.worldDetail);
  $('vidFullscreen').checked = v.fullscreen;
  $('vidVsync').checked = v.vsync;
  $('vidPpEnabled').checked = v.ppEnabled;
  const ppSel = $('vidPpFilter');
  ppSel.innerHTML = data.ppFilters.map((f) => `<option value="${escapeHtml(f)}">${escapeHtml(f)}</option>`).join('');
  ppSel.value = data.ppFilters.includes(v.ppFilter) ? v.ppFilter : data.ppFilters[0];

  // Controls
  const c = data.controls;
  $('ctlDevicesHint').textContent = c.detectedDevices.length
    ? `偵測裝置：${c.detectedDevices.join('、')}`
    : '尚未偵測到外接方向盤記錄';
  $('ctlInputMethod').value = c.inputMethod;
  $('ctlLock').value = c.lock;
  setSlider('ctlFfGain', 'ctlFfGainVal', c.ffGain);
  setSlider('ctlMinFf', 'ctlMinFfVal', c.minFf);
  setSlider('ctlCurbs', 'ctlCurbsVal', c.curbs);
  setSlider('ctlRoad', 'ctlRoadVal', c.road);
  setSlider('ctlSlips', 'ctlSlipsVal', c.slips);
  setSlider('ctlAbs', 'ctlAbsVal', c.abs);

  // Assists
  const a = data.assists;
  $('astAutoShifter').checked = a.autoShifter;
  $('astAutoClutch').checked = a.autoClutch;
  $('astAutoBlip').checked = a.autoBlip;
  $('astAutoBrake').checked = a.autoBrake;
  $('astIdealLine').checked = a.idealLine;
  $('astTyreBlankets').checked = a.tyreBlankets;
  $('astAbs').value = String(a.abs);
  $('astTc').value = String(a.tractionControl);
  $('astStability').value = a.stabilityControl;
  $('astDamage').value = a.damage;
  $('astFuel').value = a.fuelRate;
  $('astTyreWear').value = a.tyreWear;

  // WeatherFX
  const wfx = data.weatherFx;
  $('wfxCspStatus').textContent = wfx.cspInstalled ? '已偵測到 CSP (dwrite.dll)' : '未偵測到 dwrite.dll';
  $('wfxEnabled').checked = wfx.enabled;
  $('wfxImpl').innerHTML = wfx.implementations.map((x) => `<option value="${escapeHtml(x)}">${escapeHtml(x)}</option>`).join('');
  $('wfxImpl').value = wfx.implementations.includes(wfx.implementation) ? wfx.implementation : wfx.implementations[0];
  $('wfxCtrl').innerHTML = wfx.controllers.map((x) => `<option value="${escapeHtml(x)}">${escapeHtml(x)}</option>`).join('');
  $('wfxCtrl').value = wfx.controllers.includes(wfx.controller) ? wfx.controller : wfx.controllers[0];
}

function setSlider(sliderId, valId, num) {
  $(sliderId).value = String(num);
  $(valId).textContent = `${Math.round(Number(num) * 100)}%`;
}

function collectVideoPayload() {
  return {
    width: Number($('vidWidth').value),
    height: Number($('vidHeight').value),
    aaSamples: Number($('vidAA').value),
    anisotropic: Number($('vidAniso').value),
    shadowMapSize: Number($('vidShadow').value),
    worldDetail: Number($('vidWorld').value),
    ppFilter: $('vidPpFilter').value,
    fullscreen: $('vidFullscreen').checked,
    vsync: $('vidVsync').checked,
    ppEnabled: $('vidPpEnabled').checked
  };
}

function collectControlsPayload() {
  return {
    inputMethod: $('ctlInputMethod').value,
    lock: Number($('ctlLock').value),
    ffGain: Number($('ctlFfGain').value),
    minFf: Number($('ctlMinFf').value),
    curbs: Number($('ctlCurbs').value),
    road: Number($('ctlRoad').value),
    slips: Number($('ctlSlips').value),
    abs: Number($('ctlAbs').value)
  };
}

function collectAssistsPayload() {
  return {
    autoShifter: $('astAutoShifter').checked,
    autoClutch: $('astAutoClutch').checked,
    autoBlip: $('astAutoBlip').checked,
    autoBrake: $('astAutoBrake').checked,
    idealLine: $('astIdealLine').checked,
    tyreBlankets: $('astTyreBlankets').checked,
    abs: Number($('astAbs').value),
    tractionControl: Number($('astTc').value),
    stabilityControl: Number($('astStability').value),
    damage: Number($('astDamage').value),
    fuelRate: Number($('astFuel').value),
    tyreWear: Number($('astTyreWear').value)
  };
}

async function syncPresetToAllRigs(kind) {
  const payload = { all: true };
  let label = '';
  if (kind === 'video') { payload.video = collectVideoPayload(); label = '畫質設定'; }
  else if (kind === 'controls') { payload.controls = collectControlsPayload(); label = '方向盤力回饋 (FFB)'; }
  else if (kind === 'assists') { payload.assists = collectAssistsPayload(); label = '駕駛輔助設定'; }
  else return;
  try {
    const res = await api('/api/rigs/apply-preset', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    const okCount = (res.results || []).filter((r) => r.ok).length;
    const total = (res.results || []).length;
    if (Array.isArray(res.rigs)) applyRigsList(res.rigs);
    showToast(`已將「${label}」同步至 ${okCount} / ${total} 台在線機台！`);
  } catch (err) {
    showToast(`同步失敗：${err.message}`);
  }
}

async function saveVideoSettings() {
  try {
    await api('/api/settings/video', {
      method: 'POST',
      body: JSON.stringify(collectVideoPayload())
    });
    showToast('已寫入畫質設定 (video.ini)');
  } catch (err) {
    showToast(err.message);
  }
}

async function saveControlsSettings() {
  try {
    await api('/api/settings/controls', {
      method: 'POST',
      body: JSON.stringify(collectControlsPayload())
    });
    showToast('已寫入方向盤與力回饋設定 (controls.ini)');
  } catch (err) {
    showToast(err.message);
  }
}

async function saveAssistsSettings() {
  try {
    await api('/api/settings/assists', {
      method: 'POST',
      body: JSON.stringify(collectAssistsPayload())
    });
    showToast('已寫入駕駛輔助設定 (assists.ini)');
  } catch (err) {
    showToast(err.message);
  }
}

async function saveWeatherFxSettings() {
  try {
    await api('/api/settings/weather-fx', {
      method: 'POST',
      body: JSON.stringify({
        enabled: $('wfxEnabled').checked,
        implementation: $('wfxImpl').value,
        controller: $('wfxCtrl').value
      })
    });
    await loadPresets();
    showToast('已更新 CSP WeatherFX 設定');
  } catch (err) {
    showToast(err.message);
  }
}

async function handlePresetApply(category, selectId) {
  const presetId = $(selectId).value;
  if (!presetId) return showToast('請先選擇要套用的預設檔');
  try {
    const res = await api('/api/presets/apply', {
      method: 'POST',
      body: JSON.stringify({ category, presetId })
    });
    state.presetsData = res.state;
    populatePresetsForm(res.state);
    showToast(`已套用預設檔：${res.applied}`);
  } catch (err) {
    showToast(err.message);
  }
}

async function handlePresetSave(category) {
  const name = window.prompt('請輸入新預設檔名稱（例如：三螢幕高畫質、新手自動排檔、T300 方向盤）：');
  if (!name || !name.trim()) return;
  try {
    const res = await api('/api/presets/save', {
      method: 'POST',
      body: JSON.stringify({ category, name: name.trim() })
    });
    state.presetsData = res.state;
    populatePresetsForm(res.state);
    showToast(`已儲存預設檔：${res.saved.name}`);
  } catch (err) {
    showToast(err.message);
  }
}

async function handlePresetDelete(category, selectId) {
  const presetId = $(selectId).value;
  if (!presetId) return showToast('請先選擇要刪除的自訂預設檔');
  if (!presetId.startsWith('hub:')) return showToast('僅能刪除自訂預設檔，原廠內建預設無法刪除');
  if (!window.confirm('確定要刪除此自訂預設檔嗎？')) return;
  try {
    const res = await api('/api/presets/delete', {
      method: 'POST',
      body: JSON.stringify({ category, presetId })
    });
    state.presetsData = res.state;
    populatePresetsForm(res.state);
    showToast('已刪除預設檔');
  } catch (err) {
    showToast(err.message);
  }
}

/* ==================== Mods Installer & Manager ==================== */
async function loadMods() {
  try {
    const data = await api('/api/mods');
    state.modsData = data;
    const ex = data.extractors || {};
    const names = [ex.sevenZip && '7-Zip', ex.unrar && 'UnRAR', ex.tar && 'bsdtar'].filter(Boolean);
    $('modExtractorBadge').textContent = names.length
      ? `解壓引擎就緒：${names.join(' / ')}`
      : '警告：缺少解壓引擎（建議安裝 7-Zip）';
    const remoteList = data.remoteOnlineRigs || [];
    const cntEl = $('modRemoteRigCount');
    if (cntEl) {
      cntEl.textContent = remoteList.length
        ? `${remoteList.length} 台分機在線（${remoteList.map((r) => r.name).join('、')}）`
        : '目前 0 台遠端分機在線';
    }
    const sum = data.summary || {};
    const titleEl = $('modUnifyTitle');
    if (titleEl) {
      if (!remoteList.length) {
        titleEl.textContent = '目前僅主控本機在線（分機連線後即可一鍵全館模組統一）';
      } else if (sum.missingItemsCount > 0) {
        titleEl.textContent = `⚠ 發現 ${sum.missingItemsCount} 項已啟用模組在部分分機缺件，建議點右側「一鍵全館補齊缺件」`;
      } else {
        titleEl.textContent = `✓ 全館 ${remoteList.length} 台在線分機與主控台模組已 100% 統一！`;
      }
    }
    renderModsList();
  } catch (err) {
    showToast(`讀取模組清單失敗：${err.message}`);
  }
}

async function unifyAllMods(mode = 'missing') {
  const isOverwrite = mode === 'overwrite_mods';
  if (isOverwrite) {
    if (!window.confirm('確定要將主控台所有「第三方非原廠 Mod」強制重新打包並乾淨覆蓋同步給全部在線分機嗎？（檔案較多時可能需要數分鐘）')) return;
  }
  const btn = isOverwrite ? $('btnModUnifyOverwrite') : $('btnModUnifyMissing');
  const origText = btn ? btn.textContent : '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = isOverwrite ? '正在強制覆蓋更新全館 Mod...' : '正在打包補齊全館缺件...';
  }
  showModSyncStatus('ok', isOverwrite ? '⏳ 正在將主控第三方 Mod 乾淨覆蓋同步至所有在線分機，請稍候...' : '⏳ 正在掃描並補齊所有在線分機缺少的賽道與車輛...');
  try {
    const res = await api('/api/mods/unify', {
      method: 'POST',
      body: JSON.stringify({ mode })
    });
    const items = res.syncedItems || [];
    if (!items.length) {
      showModSyncStatus('ok', `✓ ${escapeHtml(res.message || '所有在線分機皆已統一，無需同步')}`);
      showToast(res.message || '全館模組已統一！');
    } else {
      const okItems = items.filter((x) => x.ok).length;
      const detail = items
        .map((x) => `${x.ok ? '✓' : '✕'} [${x.type === 'car' ? '車輛' : '賽道'}] ${escapeHtml(x.name || x.id)}${x.error ? '：' + escapeHtml(x.error) : ''}`)
        .join('<br />');
      showModSyncStatus(res.ok ? 'ok' : 'err', `<strong>全館統一同步完成（${okItems} / ${items.length} 項成功）：</strong><div style="margin-top:6px;">${detail}</div>`);
      showToast(`全館模組同步完成：${okItems} / ${items.length} 項成功！`);
    }
    await Promise.all([loadMods(), loadRigs()]);
  } catch (err) {
    showModSyncStatus('err', `✕ 全館同步失敗：${escapeHtml(err.message)}`);
    showToast(`全館同步失敗：${err.message}`);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = origText;
    }
  }
}

function showModSyncStatus(type, html) {
  const box = $('modSyncStatusBox');
  if (!box) return;
  if (!html) {
    box.className = 'validation-box';
    box.innerHTML = '';
    return;
  }
  box.className = `validation-box show ${type === 'err' ? 'err' : 'ok'}`;
  box.innerHTML = html;
}

async function syncSingleModToRigs(type, id, force = false) {
  try {
    showModSyncStatus('ok', `正在打包並同步 <strong>${escapeHtml(type)}:${escapeHtml(id)}</strong> 到遠端在線分機，大型賽道／車輛包可能需要數十秒，請稍候...`);
    showToast(`開始同步 ${id} 到分機...`);
    const res = await api('/api/mods/sync-item', {
      method: 'POST',
      body: JSON.stringify({ type, id, all: true, force })
    });
    if (res.alreadySynced) {
      showModSyncStatus('ok', `✓ 所有在線分機都已經擁有 <strong>${escapeHtml(id)}</strong>，無需重複傳輸！`);
      return showToast('全部在線分機已擁有該模組');
    }
    const okNames = (res.results || []).filter((r) => r.ok).map((r) => r.rigName);
    const failRows = (res.results || []).filter((r) => !r.ok).map((r) => `${r.rigName}（${r.error || '失敗'}）`);
    const sizeStr = res.sizeBytes ? ` (${formatBytes(res.sizeBytes)})` : '';
    const parts = [];
    if (okNames.length) parts.push(`✓ 同步完成${sizeStr}：${escapeHtml(okNames.join('、'))}`);
    if (res.skippedAlreadyHave && res.skippedAlreadyHave.length) {
      parts.push(`ℹ 已略過原本就有的分機：${escapeHtml(res.skippedAlreadyHave.map((s) => s.rigName).join('、'))}`);
    }
    if (failRows.length) parts.push(`✕ 同步失敗：${escapeHtml(failRows.join('；'))}`);
    showModSyncStatus(failRows.length ? 'err' : 'ok', parts.join('<br />'));
    showToast(failRows.length ? `部分分機同步失敗` : `已同步 ${id} 到 ${okNames.length} 台分機！`);
    await loadMods();
  } catch (err) {
    showModSyncStatus('err', `✕ 同步失敗：${escapeHtml(err.message)}`);
    showToast(`同步失敗：${err.message}`);
  }
}

function renderModsList() {
  if (!state.modsData) return;
  const type = $('modTypeFilter').value;
  const status = $('modStatusFilter').value;
  const q = $('modSearch').value.trim().toLowerCase();
  const remoteRigs = state.modsData.remoteOnlineRigs || [];

  const source = type === 'car' ? state.modsData.cars : state.modsData.tracks;
  const filtered = source.filter((item) => {
    if (status === 'enabled' && !item.enabled) return false;
    if (status === 'disabled' && item.enabled) return false;
    if (status === 'missing' && (!item.enabled || !item.missingOnRigs || !item.missingOnRigs.length)) return false;
    if (q) {
      const hay = `${item.name} ${item.id} ${item.brand || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  $('modCountLabel').textContent = `${filtered.length} / ${source.length} 項`;
  const listEl = $('modList');
  if (!filtered.length) {
    listEl.innerHTML = '<div class="card-meta" style="padding:12px;">沒有符合條件的模組</div>';
    return;
  }

  listEl.innerHTML = filtered.slice(0, 250).map((item) => {
    const missing = item.missingOnRigs || [];
    let syncTag = '';
    let syncBtn = '';
    if (item.enabled && remoteRigs.length) {
      if (missing.length) {
        syncTag = `<span class="tag" style="color:#fbbf24;border-color:rgba(251,191,36,0.5);">分機缺件：${escapeHtml(missing.map((m) => m.name).join('、'))}</span>`;
        syncBtn = `<button class="btn btn-sm btn-gold" data-mod-sync="${escapeHtml(item.id)}" data-mod-type="${item.type}" data-mod-force="false">補齊分機</button>`;
      } else {
        syncTag = '<span class="tag" style="color:var(--green);border-color:rgba(34,197,94,0.45);">✓ 分機已統一</span>';
        syncBtn = `<button class="btn btn-sm" data-mod-sync="${escapeHtml(item.id)}" data-mod-type="${item.type}" data-mod-force="true" title="將主控最新版乾淨覆蓋更新給全部在線分機">覆蓋更新分機</button>`;
      }
    }
    return `
    <div class="list-row ${item.enabled ? '' : 'disabled'}">
      <div class="list-main">
        <div class="list-title">
          ${escapeHtml(item.name)}
          ${item.isKunos ? '<span class="tag">原廠</span>' : '<span class="tag" style="color:var(--gold);">MOD</span>'}
          ${item.enabled ? '' : '<span class="tag" style="color:#fca5a5;">已停用</span>'}
          ${syncTag}
        </div>
        <div class="list-sub">資料夾：${escapeHtml(item.id)}${item.brand ? ' · ' + escapeHtml(item.brand) : ''}</div>
      </div>
      <div class="list-actions">
        ${syncBtn}
        <button class="btn btn-sm ${item.enabled ? '' : 'btn-ok'}" data-mod-toggle="${escapeHtml(item.id)}" data-mod-type="${item.type}" data-mod-enable="${!item.enabled}">
          ${item.enabled ? '停用' : '啟用'}
        </button>
        <button class="btn btn-sm btn-danger" data-mod-del="${escapeHtml(item.id)}" data-mod-type="${item.type}" data-mod-disabled="${!item.enabled}">
          刪除
        </button>
      </div>
    </div>
  `;
  }).join('');

  listEl.querySelectorAll('[data-mod-sync]').forEach((btn) => {
    btn.addEventListener('click', () => {
      syncSingleModToRigs(btn.dataset.modType, btn.dataset.modSync, btn.dataset.modForce === 'true');
    });
  });

  listEl.querySelectorAll('[data-mod-toggle]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const syncRigs = Boolean($('modSyncAfterUpload') && $('modSyncAfterUpload').checked);
      try {
        const res = await api('/api/mods/toggle', {
          method: 'POST',
          body: JSON.stringify({
            type: btn.dataset.modType,
            id: btn.dataset.modToggle,
            enable: btn.dataset.modEnable === 'true',
            syncRigs
          })
        });
        const syncNote = Array.isArray(res.syncResults) && res.syncResults.length
          ? `（已同步套用至 ${res.syncResults.filter((x) => x.ok).length} 台分機）`
          : '';
        showToast(`${btn.dataset.modEnable === 'true' ? '已啟用' : '已停用'} ${btn.dataset.modToggle}${syncNote}`);
        await Promise.all([loadMods(), refreshStatus(), loadTracks(), loadCars(), loadRigs()]);
      } catch (err) {
        showToast(err.message);
      }
    });
  });

  listEl.querySelectorAll('[data-mod-del]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.modDel;
      const syncRigs = Boolean($('modSyncAfterUpload') && $('modSyncAfterUpload').checked);
      const confirmMsg = syncRigs
        ? `確定要永久刪除模組「${id}」（並同步從所有在線分機一併刪除）嗎？此操作無法復原！`
        : `確定要永久刪除主控本機的模組「${id}」嗎？此操作無法復原！`;
      if (!window.confirm(confirmMsg)) return;
      try {
        const res = await api('/api/mods/delete', {
          method: 'POST',
          body: JSON.stringify({
            type: btn.dataset.modType,
            id,
            disabled: btn.dataset.modDisabled === 'true',
            syncRigs
          })
        });
        const syncNote = Array.isArray(res.syncResults) && res.syncResults.length
          ? `（已同步從 ${res.syncResults.filter((x) => x.ok).length} 台分機移除）`
          : '';
        showToast(`已刪除模組 ${id}${syncNote}`);
        await Promise.all([loadMods(), refreshStatus(), loadTracks(), loadCars(), loadRigs()]);
      } catch (err) {
        showToast(err.message);
      }
    });
  });
}

function uploadModFile(file) {
  return new Promise((resolve, reject) => {
    const wrap = $('modProgressWrap');
    const bar = $('modProgressBar');
    const status = $('modUploadStatus');
    const syncToRigs = $('modSyncAfterUpload') && $('modSyncAfterUpload').checked;
    wrap.style.display = 'block';
    bar.style.width = '0%';
    status.textContent = `正在上傳 ${file.name} (${formatBytes(file.size)})...`;

    const xhr = new XMLHttpRequest();
    const qs = `filename=${encodeURIComponent(file.name)}&cleanReplace=1${syncToRigs ? '&syncRigs=all' : ''}`;
    xhr.open('POST', `/api/mods/upload?${qs}`, true);
    xhr.setRequestHeader('X-Filename', encodeURIComponent(file.name));
    xhr.setRequestHeader('X-Clean-Replace', '1');
    if (syncToRigs) xhr.setRequestHeader('X-Sync-Rigs', 'all');

    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable) {
        const pct = Math.round((ev.loaded / ev.total) * 100);
        bar.style.width = `${pct}%`;
        status.textContent = pct < 100
          ? `上傳中 ${file.name}：${pct}%`
          : (syncToRigs
            ? `上傳完成，正在本機安裝並同步派發給所有在線分機 ${file.name}...`
            : `上傳完成，正在解壓並安裝 ${file.name}...`);
      }
    };

    xhr.onload = () => {
      try {
        const res = JSON.parse(xhr.responseText || '{}');
        if (xhr.status >= 200 && xhr.status < 300 && res.ok) {
          resolve(res);
        } else {
          reject(new Error(res.error || `安裝失敗 (HTTP ${xhr.status})`));
        }
      } catch {
        reject(new Error('伺服器回傳格式錯誤'));
      }
    };
    xhr.onerror = () => reject(new Error('上傳網路中斷'));
    xhr.send(file);
  });
}

async function handleModFiles(fileList) {
  const files = [...(fileList || [])];
  if (!files.length) return;
  for (const file of files) {
    try {
      const res = await uploadModFile(file);
      const summary = (res.installed || []).map((x) => `${x.type}:${x.id}`).join(', ');
      let syncNote = '';
      if (Array.isArray(res.syncResults)) {
        const okCount = res.syncResults.filter((r) => r.ok).length;
        syncNote = res.syncResults.length
          ? ` ｜ 已同步分機 ${okCount}/${res.syncResults.length} 台`
          : ' ｜ 無在線遠端分機';
      }
      $('modUploadStatus').textContent = `安裝成功 (${res.extractor})：${summary}${syncNote}`;
      showToast(`模組安裝完成：${summary}${syncNote}`);
    } catch (err) {
      $('modUploadStatus').textContent = `安裝失敗：${err.message}`;
      showToast(`安裝失敗：${err.message}`);
    }
  }
  await Promise.all([loadMods(), refreshStatus(), loadTracks(), loadCars()]);
}

/* ==================== Replays ==================== */
async function loadReplays() {
  try {
    const data = await api('/api/replays');
    state.replays = data.replays || [];
    renderReplays();
  } catch (err) {
    showToast(`讀取重播清單失敗：${err.message}`);
  }
}

function renderReplays() {
  const q = $('replaySearch').value.trim().toLowerCase();
  const scope = $('replayScopeFilter').value;
  const filtered = state.replays.filter((r) => {
    if (scope === 'saved' && r.isTemp) return false;
    if (scope === 'temp' && !r.isTemp) return false;
    if (q) {
      const hay = `${r.fileName} ${r.displayName} ${r.sessionLabel}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  $('replayCountLabel').textContent = `${filtered.length} / ${state.replays.length} 筆`;
  const listEl = $('replayList');
  if (!filtered.length) {
    listEl.innerHTML = '<div class="card-meta" style="padding:12px;">目前找不到重播檔案</div>';
    return;
  }

  listEl.innerHTML = filtered.map((r) => `
    <div class="list-row">
      <div class="list-main">
        <div class="list-title">
          ${escapeHtml(r.displayName)}
          <span class="tag">${escapeHtml(r.sessionLabel)}</span>
          ${r.isTemp ? '<span class="tag" style="color:var(--gold);">自動暫存</span>' : '<span class="tag" style="color:var(--green);">已儲存</span>'}
        </div>
        <div class="list-sub">
          檔案：${escapeHtml(r.fileName)} · ${formatBytes(r.sizeBytes)} · ${new Date(r.mtime).toLocaleString()}
        </div>
      </div>
      <div class="list-actions">
        <button class="btn btn-sm btn-gold" data-replay-play="${escapeHtml(r.relativePath)}">播放重播</button>
        ${r.isTemp ? `<button class="btn btn-sm btn-ok" data-replay-save="${escapeHtml(r.relativePath)}">保留</button>` : ''}
        <button class="btn btn-sm btn-danger" data-replay-del="${escapeHtml(r.relativePath)}">刪除</button>
      </div>
    </div>
  `).join('');

  listEl.querySelectorAll('[data-replay-play]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const res = await api('/api/replays/launch', {
          method: 'POST',
          body: JSON.stringify({ relativePath: btn.dataset.replayPlay })
        });
        showToast(res.simulated ? '已寫入重播 race.ini（模擬）' : `正在啟動重播：${res.replayFile}`);
        setTimeout(refreshStatus, 1500);
      } catch (err) {
        showToast(err.message);
      }
    });
  });

  listEl.querySelectorAll('[data-replay-save]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const custom = window.prompt('輸入儲存名稱（留空則沿用原檔名）：', '');
      if (custom === null) return;
      try {
        const res = await api('/api/replays/save-temp', {
          method: 'POST',
          body: JSON.stringify({ relativePath: btn.dataset.replaySave, newName: custom })
        });
        showToast(`已保存重播：${res.fileName}`);
        await loadReplays();
      } catch (err) {
        showToast(err.message);
      }
    });
  });

  listEl.querySelectorAll('[data-replay-del]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!window.confirm('確定要刪除此重播檔案嗎？')) return;
      try {
        await api('/api/replays/delete', {
          method: 'POST',
          body: JSON.stringify({ relativePath: btn.dataset.replayDel })
        });
        showToast('已刪除重播檔案');
        await loadReplays();
      } catch (err) {
        showToast(err.message);
      }
    });
  });
}

/* ==================== Stage 2: Multi-Rig Control & Live WebSocket ==================== */
function connectUiWebSocket() {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${proto}//${window.location.host}/ws/ui`;
  const badge = $('wsConnBadge');

  try {
    const ws = new WebSocket(wsUrl);
    state.uiWs = ws;

    ws.onopen = () => {
      if (badge) {
        badge.textContent = '● 即時連線 (WebSocket)';
        badge.className = 'badge live';
      }
    };

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'rigs_update' && Array.isArray(msg.rigs)) {
          applyRigsList(msg.rigs);
        } else if (msg.type === 'race_state' && msg.race) {
          applyRaceState(msg.race);
        } else if (msg.type === 'rig_timer_alert') {
          const who = msg.playerName ? `${msg.rigName} (${msg.playerName})` : msg.rigName;
          if (msg.level === 'expired') {
            showToast(`⏰ 時間到！${who} 體驗時間已結束${msg.autoKill ? '（已自動關閉遊戲）' : ''}`);
          } else {
            showToast(`⚠ 提醒：${who} 體驗時間剩餘不到 5 分鐘！`);
          }
        } else if (msg.type === 'records_update') {
          if (msg.kind === 'lap' && msg.isTrackRecord && msg.record) {
            showToast(`🏆 新最速紀錄！${msg.record.driverName} — ${formatLapMs(msg.record.lapTimeMs)}`);
          }
          const activeTabBtn = $('mainNav') && $('mainNav').querySelector('.nav-tab.active');
          if (activeTabBtn && activeTabBtn.dataset.tab === 'records') {
            loadRecords();
          }
        }
      } catch {}
    };

    ws.onclose = () => {
      if (badge) {
        badge.textContent = '○ 重連中...';
        badge.className = 'badge demo';
      }
      setTimeout(connectUiWebSocket, 3000);
    };

    ws.onerror = () => {
      try { ws.close(); } catch {}
    };
  } catch {
    setTimeout(connectUiWebSocket, 4000);
  }
}

function applyRigsList(rigs) {
  state.rigs = rigs;
  const onlineCount = rigs.filter((r) => r.online).length;
  const inGameCount = rigs.filter((r) => r.online && r.inGame).length;
  const navTab = $('navTabRigs');
  if (navTab) navTab.textContent = `機台管理 (${onlineCount} 在線)`;
  const heroRigs = $('heroRigsSub');
  if (heroRigs) heroRigs.textContent = `${onlineCount} 台在線 · ${inGameCount} 台遊戲中 · 資產防呆與遠端控制`;

  // Remove offline rigs from selection so an offline rig never locks out actions
  const onlineIdSet = new Set(rigs.filter((r) => r.online).map((r) => r.rigId));
  for (const id of [...state.selectedRigIds]) {
    if (!onlineIdSet.has(id)) state.selectedRigIds.delete(id);
  }

  // Auto-select newly seen online rigs if nothing selected yet
  if (state.selectedRigIds.size === 0 && onlineCount > 0) {
    rigs.filter((r) => r.online).forEach((r) => state.selectedRigIds.add(r.rigId));
  }

  for (const r of rigs) {
    if (!state.rigAssignments[r.rigId]) {
      const defCar = state.selectedCar || state.allCars[0] || null;
      state.rigAssignments[r.rigId] = {
        carId: defCar ? defCar.id : '',
        skinId: defCar ? defCar.defaultSkin : '',
        playerName: r.playerName || r.name,
        profileId: r.activeProfile || '',
        ballast: 0,
        restrictor: 0
      };
    } else if (r.activeProfile && !state.rigAssignments[r.rigId].profileId) {
      state.rigAssignments[r.rigId].profileId = r.activeProfile;
    }
  }
  const activeEl = document.activeElement;
  const typingInRigCard = Boolean(
    activeEl &&
    activeEl.matches &&
    activeEl.matches('#driveCtrlPlayerName, [data-rig-player], [data-rc-rig-player], [data-rc-rig-ballast], [data-rc-rig-restrictor]')
  );
  if (typingInRigCard) {
    refreshRigTimerDisplays();
  } else {
    renderRigs();
    renderRaceRigs();
  }
  populateDriveTargetRigSelect();
  syncSingleCtrlPanel();
  updateFloatingRacePanel();
}

function computeRigTimerDisplay(r) {
  const t = (r && r.timer) || {};
  if (!t.active) {
    return { active: false, mode: 'countdown', paused: false, expired: false, boxClass: '', clockText: '--:--', shortTag: '' };
  }
  if (t.mode === 'unlimited') {
    let elapsed = Number(t.elapsedSeconds || 0);
    if (!t.paused && t.startedAt) {
      elapsed = Math.max(elapsed, Math.floor((Date.now() - Date.parse(t.startedAt)) / 1000));
    }
    const txt = `∞ ${formatCountdown(elapsed)}${t.paused ? ' (暫停)' : ''}`;
    return { active: true, mode: 'unlimited', paused: Boolean(t.paused), expired: false, boxClass: 'timer-unlimited', clockText: txt, shortTag: txt };
  }
  let rem = Number(t.remainingSeconds || 0);
  if (!t.paused && !t.expired && t.endAt) {
    rem = Math.max(0, Math.ceil((Date.parse(t.endAt) - Date.now()) / 1000));
  }
  const expired = Boolean(t.expired || rem <= 0);
  const boxClass = expired ? 'timer-expired' : (rem <= 300 ? 'timer-warn' : '');
  const clockText = expired ? '⏰ 時間到' : `${formatCountdown(rem)}${t.paused ? ' (暫停)' : ''}`;
  return { active: true, mode: 'countdown', paused: Boolean(t.paused), expired, boxClass, clockText, shortTag: expired ? '⏰ 到時' : `⏱ ${formatCountdown(rem)}` };
}

function populateDriveTargetRigSelect() {
  const dockSel = $('driveTargetRig');
  const topSel = $('driveCtrlRigSelect');
  const onlineRigs = (state.rigs || []).filter((r) => r.online);
  let optsHtml = '<option value="__LOCAL__">🖥️ 主控本機</option>';
  if (onlineRigs.length) {
    const opts = onlineRigs.map((r) => {
      const icon = r.isLocal ? '🖥️' : '🏎️';
      const stateTag = r.inGame ? ' · 遊戲中' : '';
      return `<option value="${escapeHtml(r.rigId)}">${icon} ${escapeHtml(r.name)}${stateTag}</option>`;
    });
    if (onlineRigs.length >= 2) {
      opts.push(`<option value="__ALL__">📡 全部在線機台 (${onlineRigs.length} 台)</option>`);
    }
    optsHtml = opts.join('');
  }
  const prev = (dockSel && dockSel.value) || (topSel && topSel.value) || '';
  let chosen = '__LOCAL__';
  if (onlineRigs.length) {
    const validValues = new Set([...onlineRigs.map((r) => r.rigId), ...(onlineRigs.length >= 2 ? ['__ALL__'] : [])]);
    if (prev && validValues.has(prev)) {
      chosen = prev;
    } else {
      const localRig = onlineRigs.find((r) => r.isLocal);
      chosen = localRig ? localRig.rigId : onlineRigs[0].rigId;
    }
  }
  [dockSel, topSel].forEach((sel) => {
    if (!sel) return;
    sel.innerHTML = optsHtml;
    sel.value = chosen;
  });
}

function getSelectedSingleCtrlRig() {
  const val = ($('driveTargetRig') && $('driveTargetRig').value) || ($('driveCtrlRigSelect') && $('driveCtrlRigSelect').value) || '__LOCAL__';
  if (val === '__ALL__') return { mode: 'all', rig: null };
  const onlineRigs = (state.rigs || []).filter((r) => r.online);
  const rig = onlineRigs.find((r) => r.rigId === val) || onlineRigs.find((r) => r.isLocal) || null;
  return { mode: 'single', rig };
}

function syncSingleCtrlPanel() {
  const sec = $('singleCtrlSection');
  if (!sec) return;
  const { mode, rig } = getSelectedSingleCtrlRig();
  const statusBadge = $('driveCtrlStatusBadge');
  const timerBadge = $('driveCtrlTimerBadge');
  const nameInp = $('driveCtrlPlayerName');
  const renameBtn = $('btnDriveCtrlRename');
  const profSel = $('driveCtrlProfile');
  const pauseBtn = $('btnDriveCtrlPause');
  const clearBtn = $('btnDriveCtrlClearTimer');
  const autoKillCb = $('driveCtrlAutoKill');

  if (profSel && state.rigProfiles.length) {
    const prevP = profSel.value;
    profSel.innerHTML = '<option value="">-- 選擇難度預設 --</option>' +
      state.rigProfiles.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.shortName)}（${escapeHtml(p.name.replace(/^.*\((.*)\)$/, '$1'))}）</option>`).join('');
    if (rig) {
      const assign = state.rigAssignments[rig.rigId] || {};
      profSel.value = assign.profileId || rig.activeProfile || '';
    } else if (prevP) {
      profSel.value = prevP;
    }
  }

  if (mode === 'all') {
    const count = (state.rigs || []).filter((r) => r.online).length;
    if (statusBadge) { statusBadge.textContent = `📡 全體在線 (${count} 台)`; statusBadge.className = 'badge info'; }
    if (timerBadge) { timerBadge.textContent = '全體同步模式'; timerBadge.className = 'badge'; }
    if (nameInp) { nameInp.value = ''; nameInp.disabled = true; nameInp.placeholder = '全體模式保留各機台原有名稱'; }
    if (renameBtn) renameBtn.disabled = true;
    if (pauseBtn) pauseBtn.style.display = 'none';
    if (clearBtn) clearBtn.style.display = 'none';
    return;
  }

  if (nameInp) {
    nameInp.disabled = false;
    nameInp.placeholder = '車手顯示名稱';
    if (rig && document.activeElement !== nameInp) {
      const assign = state.rigAssignments[rig.rigId] || {};
      nameInp.value = assign.playerName || rig.playerName || rig.name || '';
    }
  }
  if (renameBtn) renameBtn.disabled = !rig;

  if (!rig) {
    if (statusBadge) { statusBadge.textContent = '○ 主控本機'; statusBadge.className = 'badge'; }
    if (timerBadge) { timerBadge.textContent = '⏱ 未計時'; timerBadge.className = 'badge'; }
    return;
  }

  if (statusBadge) {
    statusBadge.textContent = rig.inGame ? `● ${rig.name} · 遊戲中` : `○ ${rig.name} · 待機中`;
    statusBadge.className = rig.inGame ? 'badge live' : 'badge demo';
  }
  const td = computeRigTimerDisplay(rig);
  if (timerBadge) {
    if (!td.active) {
      timerBadge.textContent = '⏱ 未計時';
      timerBadge.className = 'badge';
    } else {
      timerBadge.textContent = td.mode === 'unlimited' ? td.clockText : `⏱ ${td.clockText}`;
      timerBadge.className = td.expired ? 'badge' : (td.mode === 'unlimited' ? 'badge info' : 'badge live');
    }
  }
  const t = rig.timer || {};
  if (pauseBtn) {
    pauseBtn.style.display = td.active ? 'inline-flex' : 'none';
    pauseBtn.textContent = td.paused ? '繼續' : '暫停';
  }
  if (clearBtn) clearBtn.style.display = td.active ? 'inline-flex' : 'none';
  if (autoKillCb) {
    autoKillCb.checked = Boolean(t.autoKill);
    autoKillCb.disabled = td.mode === 'unlimited';
  }
}

function refreshRigTimerDisplays() {
  for (const r of state.rigs || []) {
    const td = computeRigTimerDisplay(r);
    const clockEls = document.querySelectorAll(`[data-rig-timer-clock="${CSS.escape(r.rigId)}"]`);
    clockEls.forEach((el) => {
      el.textContent = td.clockText;
    });
  }
  syncSingleCtrlPanel();
  const rigSel = $('floatingRigSelect');
  if (rigSel && rigSel.options.length) {
    for (const opt of rigSel.options) {
      const r = (state.rigs || []).find((x) => x.rigId === opt.value);
      if (!r) continue;
      const td = computeRigTimerDisplay(r);
      const carPart = r.lastSession && r.lastSession.carId ? ` · ${r.lastSession.carId}` : '';
      const timePart = td.active ? ` [${td.shortTag}]` : '';
      opt.textContent = `${r.name} (${r.inGame ? '遊戲中' : '待機'}${carPart})${timePart}`;
    }
  }
}

function populateRigProfilesDropdown() {
  const sel = $('rigAllProfileSelect');
  if (!sel || !state.rigProfiles.length) return;
  const prev = sel.value;
  sel.innerHTML = '<option value="">選擇駕駛難度預設...</option>' +
    state.rigProfiles.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}</option>`).join('');
  if (prev && state.rigProfiles.some((p) => p.id === prev)) sel.value = prev;
  syncSingleCtrlPanel();
}

function formatCountdown(totalSec) {
  const s = Math.max(0, Math.floor(Number(totalSec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
  return `${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

async function renameRigPlayer(rigId, playerName) {
  const clean = String(playerName || '').trim();
  if (!clean) return showToast('請輸入要更改的遊戲內使用者名稱');
  try {
    const res = await api('/api/rigs/rename', {
      method: 'POST',
      body: JSON.stringify({ rigId, playerName: clean })
    });
    state.rigAssignments[rigId] = { ...(state.rigAssignments[rigId] || {}), playerName: res.playerName };
    if (Array.isArray(res.rigs)) applyRigsList(res.rigs);
    showToast(`✓ 已更改機台遊戲顯示名稱為「${res.playerName}」`);
  } catch (err) {
    showToast(`改名失敗：${err.message}`);
  }
}

async function applyProfileToRigs(rigIds, profileId, all = false) {
  if (!profileId) return showToast('請先選擇要套用的駕駛難度預設');
  try {
    const res = await api('/api/rigs/apply-preset', {
      method: 'POST',
      body: JSON.stringify(all ? { all: true, profileId } : { rigIds, profileId })
    });
    const okCount = (res.results || []).filter((r) => r.ok).length;
    const total = (res.results || []).length;
    const prof = state.rigProfiles.find((p) => p.id === profileId);
    if (Array.isArray(res.rigs)) applyRigsList(res.rigs);
    showToast(`已套用「${prof ? prof.shortName : profileId}」至 ${okCount} / ${total} 台機台！`);
  } catch (err) {
    showToast(`套用失敗：${err.message}`);
  }
}

async function sendRigTimer(rigId, payload) {
  try {
    const res = await api('/api/rigs/timer', {
      method: 'POST',
      body: JSON.stringify({ rigId, ...payload })
    });
    if (Array.isArray(res.rigs)) applyRigsList(res.rigs);
  } catch (err) {
    showToast(`計時器操作失敗：${err.message}`);
  }
}

function populateServerIpSelect(options) {
  if (!Array.isArray(options) || !options.length) return;
  state.lanIpOptions = options;
  const sel = $('rcServerIp');
  if (!sel) return;
  const prev = sel.value;
  sel.innerHTML = options
    .map((o) => `<option value="${escapeHtml(o.ip)}">${escapeHtml(o.ip)} (${escapeHtml(o.kind)} · ${escapeHtml(o.name)})</option>`)
    .join('');
  if (prev && options.some((o) => o.ip === prev)) {
    sel.value = prev;
  }
  const shareHost = $('rcShareHost');
  if (shareHost && !shareHost.value.trim() && sel.value) {
    shareHost.value = sel.value;
  }
  updateRaceShareLinks();
}

async function loadRigs() {
  try {
    const data = await api('/api/rigs');
    state.masterWsUrls = data.masterWsUrls || [];
    if (Array.isArray(data.profiles) && data.profiles.length) {
      state.rigProfiles = data.profiles;
      populateRigProfilesDropdown();
    }
    if (Array.isArray(data.lanIpOptions) && data.lanIpOptions.length) {
      populateServerIpSelect(data.lanIpOptions);
    }
    if (state.masterWsUrls.length) {
      $('masterWsUrlHint').textContent = state.masterWsUrls[0];
      if (!$('rigServerIp').value.trim()) {
        const m = state.masterWsUrls[0].match(/^ws:\/\/([^:/]+)/);
        if (m) $('rigServerIp').value = m[1];
      }
    }
    applyRigsList(data.rigs || []);
    populateRigTrackSelect();
  } catch (err) {
    showToast(`讀取機台列表失敗：${err.message}`);
  }
}

function populateRigTrackSelect() {
  const select = $('rigTrackSelect');
  if (!select) return;
  const q = ($('rigTrackSearch') ? $('rigTrackSearch').value : '').trim().toLowerCase();
  const prev = select.value;
  const list = state.allTracks.filter((t) => {
    if (!q) return true;
    return `${t.name} ${t.id} ${t.config} ${t.country}`.toLowerCase().includes(q);
  });
  select.innerHTML = '<option value="">-- 請選擇賽道 --</option>' +
    list.slice(0, 200).map((t) => `<option value="${escapeHtml(t.key)}">${escapeHtml(t.name)}${t.config ? ' [' + escapeHtml(t.config) + ']' : ''}</option>`).join('');
  if (prev && list.some((t) => t.key === prev)) {
    select.value = prev;
  } else if (state.selectedTrack && list.some((t) => t.key === state.selectedTrack.key)) {
    select.value = state.selectedTrack.key;
  }
}

function renderRigs() {
  const grid = $('rigGrid');
  if (!grid) return;
  if (!state.rigs.length) {
    grid.innerHTML = '<div class="card-meta" style="padding:12px;">尚無連線機台，請確認 Master 或其他電腦的 Rig Agent 已啟動。</div>';
    return;
  }

  const carOptionsHtml = state.allCars.length
    ? state.allCars.map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)} (${escapeHtml(c.brand)})</option>`).join('')
    : '<option value="">尚未載入車輛清單</option>';

  const guest = isGuestMode();
  grid.innerHTML = state.rigs.map((r) => {
    const checked = !guest && state.selectedRigIds.has(r.rigId);
    const assign = state.rigAssignments[r.rigId] || { carId: '', skinId: '', playerName: r.playerName || r.name };
    const statusBadge = !r.online
      ? '<span class="badge" style="border-color:var(--red);color:#fca5a5;">✕ 離線</span>'
      : (r.inGame
        ? '<span class="badge live">● 遊戲中 (IN-GAME)</span>'
        : '<span class="badge demo">○ 待機中</span>');

    if (guest) {
      return `
        <div class="rig-card ${r.online ? '' : 'offline'}" data-rig-card="${escapeHtml(r.rigId)}">
          <div class="rig-head">
            <div class="rig-title-wrap">
              <span class="rig-name">${escapeHtml(r.name)}</span>
            </div>
            ${statusBadge}
          </div>
          <div class="rig-meta">
            可用資產：${r.trackCount} 賽道 / ${r.carCount} 車輛
            ${r.lastSession && r.lastSession.carId ? `<br />最近車輛：${escapeHtml(r.lastSession.carId)}` : ''}
          </div>
        </div>
      `;
    }

    const chosenCar = state.allCars.find((c) => c.id === assign.carId) || state.allCars[0] || null;
    const skins = chosenCar && chosenCar.skins ? chosenCar.skins : [];
    const skinOptionsHtml = skins.length
      ? skins.map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.name)}</option>`).join('')
      : '<option value="">預設塗裝</option>';

    const profileOptionsHtml = '<option value="">-- 選擇駕駛難度預設 --</option>' +
      (state.rigProfiles || []).map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}</option>`).join('');
    const activeProfObj = (state.rigProfiles || []).find((p) => p.id === r.activeProfile);
    const activeProfLabel = activeProfObj ? activeProfObj.shortName : (r.activeProfile === 'custom' ? '自訂設定' : '預設');

    const t = r.timer || {};
    const td = computeRigTimerDisplay(r);

    return `
      <div class="rig-card ${checked ? 'selected' : ''} ${r.online ? '' : 'offline'}" data-rig-card="${escapeHtml(r.rigId)}">
        <div class="rig-head">
          <label class="rig-title-wrap">
            <input type="checkbox" data-rig-check="${escapeHtml(r.rigId)}" ${checked ? 'checked' : ''} ${r.online ? '' : 'disabled'} />
            <span class="rig-name">${escapeHtml(r.name)}</span>
          </label>
          ${statusBadge}
        </div>
        <div class="rig-meta">
          車手：<strong>${escapeHtml(r.playerName || r.name)}</strong> · 難度：<strong>${escapeHtml(activeProfLabel)}</strong> · ${r.trackCount} 賽道 / ${r.carCount} 車輛
        </div>
        <div class="rig-assign">
          <select class="select" data-rig-car="${escapeHtml(r.rigId)}">${carOptionsHtml}</select>
        </div>
        <div class="rig-timer-box ${td.boxClass}">
          <div class="rig-timer-head">
            <span style="font-size:12px;font-weight:700;color:var(--muted);">⏱ 體驗計時</span>
            <span class="rig-timer-clock" data-rig-timer-clock="${escapeHtml(r.rigId)}">${td.clockText}</span>
          </div>
          <div class="rig-timer-btns">
            <button type="button" class="btn btn-sm" data-timer-start="${escapeHtml(r.rigId)}" data-timer-min="10">10分</button>
            <button type="button" class="btn btn-sm" data-timer-start="${escapeHtml(r.rigId)}" data-timer-min="15">15分</button>
            <button type="button" class="btn btn-sm" data-timer-start="${escapeHtml(r.rigId)}" data-timer-min="30">30分</button>
            <button type="button" class="btn btn-sm" data-timer-start="${escapeHtml(r.rigId)}" data-timer-min="60">60分</button>
            <button type="button" class="btn btn-sm btn-info" data-timer-unlimited="${escapeHtml(r.rigId)}">∞ 無限</button>
            <button type="button" class="btn btn-sm btn-ok" data-timer-add="${escapeHtml(r.rigId)}" data-timer-min="15">+15分</button>
            ${t.active ? `<button type="button" class="btn btn-sm" data-timer-pause="${escapeHtml(r.rigId)}" data-timer-paused="${t.paused ? '1' : '0'}">${t.paused ? '繼續' : '暫停'}</button>` : ''}
            ${t.active ? `<button type="button" class="btn btn-sm btn-danger" data-timer-clear="${escapeHtml(r.rigId)}">清除</button>` : ''}
          </div>
          ${td.mode !== 'unlimited' ? `
          <label class="rig-timer-opt">
            <span>時間到自動關閉此機台遊戲</span>
            <input type="checkbox" data-timer-autokill="${escapeHtml(r.rigId)}" ${t.autoKill ? 'checked' : ''} />
          </label>` : ''}
        </div>
        <details class="rig-mini-drawer">
          <summary>⚙ 更多設定（改名 / 難度 / 塗裝 / 維護）</summary>
          <div class="rig-mini-drawer-body">
            <div class="rig-inline-row">
              <input class="input" data-rig-player="${escapeHtml(r.rigId)}" value="${escapeHtml(assign.playerName || r.playerName || r.name)}" placeholder="遊戲內顯示使用者名稱" />
              <button type="button" class="btn btn-sm btn-gold" data-rig-rename="${escapeHtml(r.rigId)}">💾 改名</button>
            </div>
            <div class="rig-inline-row">
              <select class="select" data-rig-profile="${escapeHtml(r.rigId)}">${profileOptionsHtml}</select>
              <button type="button" class="btn btn-sm" data-rig-apply-profile="${escapeHtml(r.rigId)}" ${r.online ? '' : 'disabled'}>套用</button>
            </div>
            <select class="select" data-rig-skin="${escapeHtml(r.rigId)}">${skinOptionsHtml}</select>
            <div class="rig-meta" style="font-size:11.5px;">
              IP：${escapeHtml(r.ip || '未知')} · GUID：${escapeHtml(r.steamGuid || '未偵測')}
              ${r.lastSession ? `<br />最近派發：${escapeHtml(r.lastSession.mode)} · ${escapeHtml(r.lastSession.carId || '')}` : ''}
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              <button class="btn btn-sm" data-rig-rescan="${escapeHtml(r.rigId)}" ${r.online ? '' : 'disabled'}>重掃資產</button>
              ${!r.isLocal ? `<button class="btn btn-sm btn-ok" data-rig-update="${escapeHtml(r.rigId)}" ${r.online ? '' : 'disabled'} title="遠端 git pull 並自動重啟分機 Agent">遠端更新</button>` : ''}
            </div>
          </div>
        </details>
        <div class="rig-actions">
          <button class="btn btn-sm btn-danger" data-rig-kill="${escapeHtml(r.rigId)}" ${r.online ? '' : 'disabled'}>強制關閉遊戲</button>
        </div>
      </div>
    `;
  }).join('');

  // Set current select values & attach events
  state.rigs.forEach((r) => {
    const assign = state.rigAssignments[r.rigId] || {};
    const carSel = grid.querySelector(`[data-rig-car="${CSS.escape(r.rigId)}"]`);
    const skinSel = grid.querySelector(`[data-rig-skin="${CSS.escape(r.rigId)}"]`);
    const profSel = grid.querySelector(`[data-rig-profile="${CSS.escape(r.rigId)}"]`);
    if (carSel && assign.carId) carSel.value = assign.carId;
    if (skinSel && assign.skinId) skinSel.value = assign.skinId;
    if (profSel) profSel.value = assign.profileId || r.activeProfile || '';
  });

  grid.querySelectorAll('[data-rig-check]').forEach((cb) => {
    cb.addEventListener('change', () => {
      const id = cb.dataset.rigCheck;
      if (cb.checked) state.selectedRigIds.add(id);
      else state.selectedRigIds.delete(id);
      renderRigs();
      renderRaceRigs();
    });
  });

  grid.querySelectorAll('[data-rig-player]').forEach((inp) => {
    inp.addEventListener('input', () => {
      const id = inp.dataset.rigPlayer;
      state.rigAssignments[id] = { ...(state.rigAssignments[id] || {}), playerName: inp.value };
    });
    inp.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        renameRigPlayer(inp.dataset.rigPlayer, inp.value);
      }
    });
  });

  grid.querySelectorAll('[data-rig-rename]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.rigRename;
      const inp = grid.querySelector(`[data-rig-player="${CSS.escape(id)}"]`);
      renameRigPlayer(id, inp ? inp.value : '');
    });
  });

  grid.querySelectorAll('[data-rig-profile]').forEach((sel) => {
    sel.addEventListener('change', () => {
      const id = sel.dataset.rigProfile;
      state.rigAssignments[id] = { ...(state.rigAssignments[id] || {}), profileId: sel.value };
    });
  });

  grid.querySelectorAll('[data-rig-apply-profile]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.rigApplyProfile;
      const sel = grid.querySelector(`[data-rig-profile="${CSS.escape(id)}"]`);
      applyProfileToRigs([id], sel ? sel.value : '');
    });
  });

  grid.querySelectorAll('[data-timer-start]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.timerStart;
      const ak = grid.querySelector(`[data-timer-autokill="${CSS.escape(id)}"]`);
      sendRigTimer(id, { action: 'start', minutes: Number(btn.dataset.timerMin) || 30, autoKill: Boolean(ak && ak.checked) });
    });
  });
  grid.querySelectorAll('[data-timer-unlimited]').forEach((btn) => {
    btn.addEventListener('click', () => {
      sendRigTimer(btn.dataset.timerUnlimited, { action: 'unlimited' });
    });
  });
  grid.querySelectorAll('[data-timer-add]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.timerAdd;
      const ak = grid.querySelector(`[data-timer-autokill="${CSS.escape(id)}"]`);
      sendRigTimer(id, { action: 'add', addMinutes: Number(btn.dataset.timerMin) || 15, autoKill: Boolean(ak && ak.checked) });
    });
  });
  grid.querySelectorAll('[data-timer-pause]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.timerPause;
      const paused = btn.dataset.timerPaused === '1';
      sendRigTimer(id, { action: paused ? 'resume' : 'pause' });
    });
  });
  grid.querySelectorAll('[data-timer-clear]').forEach((btn) => {
    btn.addEventListener('click', () => sendRigTimer(btn.dataset.timerClear, { action: 'clear' }));
  });
  grid.querySelectorAll('[data-timer-autokill]').forEach((cb) => {
    cb.addEventListener('change', () => {
      sendRigTimer(cb.dataset.timerAutokill, { action: 'toggle_autokill', autoKill: cb.checked });
    });
  });

  grid.querySelectorAll('[data-rig-car]').forEach((sel) => {
    sel.addEventListener('change', () => {
      const id = sel.dataset.rigCar;
      const car = state.allCars.find((c) => c.id === sel.value);
      state.rigAssignments[id] = {
        ...(state.rigAssignments[id] || {}),
        carId: sel.value,
        skinId: car ? car.defaultSkin : ''
      };
      renderRigs();
      renderRaceRigs();
    });
  });

  grid.querySelectorAll('[data-rig-skin]').forEach((sel) => {
    sel.addEventListener('change', () => {
      const id = sel.dataset.rigSkin;
      state.rigAssignments[id] = { ...(state.rigAssignments[id] || {}), skinId: sel.value };
    });
  });

  grid.querySelectorAll('[data-rig-kill]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await api('/api/rigs/kill', { method: 'POST', body: JSON.stringify({ rigIds: [btn.dataset.rigKill] }) });
        showToast(`已送出強制關閉指令給 ${btn.dataset.rigKill}`);
      } catch (err) {
        showToast(err.message);
      }
    });
  });

  grid.querySelectorAll('[data-rig-rescan]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        showToast('正在通知機台重新掃描資產...');
        const res = await api('/api/rigs/rescan', { method: 'POST', body: JSON.stringify({ rigIds: [btn.dataset.rigRescan] }) });
        const r = res.results && res.results[0];
        if (r && r.ok) showToast(`${r.rigName} 重掃完成：${r.result.trackCount} 賽道 / ${r.result.carCount} 車輛`);
        else showToast(r ? r.error : '重掃失敗');
      } catch (err) {
        showToast(err.message);
      }
    });
  });

  grid.querySelectorAll('[data-rig-update]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        btn.disabled = true;
        showToast('正在通知分機拉取最新版本並自動重啟...');
        const res = await api('/api/rigs/update', { method: 'POST', body: JSON.stringify({ rigIds: [btn.dataset.rigUpdate] }) });
        const r = res.results && res.results[0];
        if (r && r.ok) {
          const ver = r.result && r.result.commit ? ` (${r.result.commit})` : '';
          showToast(`${r.rigName} 更新成功${ver}，數秒內自動重連！`);
        } else {
          showToast(r ? r.error : '遠端更新失敗');
          btn.disabled = false;
        }
      } catch (err) {
        showToast(err.message);
        btn.disabled = false;
      }
    });
  });
}

function getSelectedRigAssignments(onlyOnline = true) {
  const ids = [...state.selectedRigIds].filter((id) => {
    const rig = state.rigs.find((r) => r.rigId === id);
    return rig && (!onlyOnline || rig.online);
  });
  return ids.map((rigId) => {
    const a = state.rigAssignments[rigId] || {};
    const fallbackCar = state.selectedCar || state.allCars[0] || null;
    return {
      rigId,
      carId: a.carId || (fallbackCar ? fallbackCar.id : ''),
      skinId: a.skinId || (fallbackCar ? fallbackCar.defaultSkin : ''),
      playerName: a.playerName || '',
      profileId: a.profileId || '',
      ballast: Number(a.ballast || 0),
      restrictor: Number(a.restrictor || 0)
    };
  });
}

function parseSelectedRigTrack() {
  const key = $('rigTrackSelect').value;
  if (!key) return { trackId: '', trackConfig: '' };
  const parts = key.split('::');
  return { trackId: parts[0] || '', trackConfig: parts[1] || '' };
}

function renderValidationResult(validation) {
  const box = $('rigValidationBox');
  if (!validation) {
    box.className = 'validation-box';
    return;
  }
  box.className = `validation-box show ${validation.allReady ? 'ok' : 'err'}`;
  const header = validation.allReady
    ? '<strong>✓ 全部機台資產校驗通過，可以立即啟動進房！</strong>'
    : '<strong>⚠ 發現缺少模組或離線機台，請先處理以下項目：</strong>';
  const rows = (validation.results || []).map((r) => {
    if (r.ready && (!r.warnings || !r.warnings.length)) {
      return `<div>✓ ${escapeHtml(r.rigName)} — 就緒 (GUID: ${escapeHtml(r.steamGuid || '無')})</div>`;
    }
    const msgs = [...(r.missing || []), ...(r.warnings || [])].join('；');
    return `<div>${r.ready ? '⚠' : '✕'} ${escapeHtml(r.rigName)} — ${escapeHtml(msgs)}</div>`;
  }).join('');

  const hasSyncableMissing = (validation.results || []).some((r) => {
    if (!r.online) return false;
    const rig = state.rigs.find((x) => x.rigId === r.rigId);
    if (rig && rig.isLocal) return false;
    return r.hasTrack === false || r.hasCar === false;
  });

  const syncBtnHtml = hasSyncableMissing
    ? '<div style="margin-top:10px;"><button type="button" class="btn btn-sm btn-gold" id="btnSyncMissingFromVal">⚡ 一鍵從主控同步補齊缺少的賽道／車輛</button></div>'
    : '';

  box.innerHTML = `${header}<div style="margin-top:6px;">${rows}</div>${syncBtnHtml}`;

  const syncBtn = $('btnSyncMissingFromVal');
  if (syncBtn) {
    syncBtn.addEventListener('click', async () => {
      syncBtn.disabled = true;
      syncBtn.textContent = '同步中（打包與傳輸可能需要數十秒）...';
      try {
        const assignments = getSelectedRigAssignments(true);
        const { trackId, trackConfig } = parseSelectedRigTrack();
        const isMp = $('rigLaunchMode').value === 'multiplayer';
        const res = await api('/api/mods/sync-missing', {
          method: 'POST',
          body: JSON.stringify({ trackId, trackConfig, assignments, requireGuid: isMp })
        });
        if (res.validation) renderValidationResult(res.validation);
        showToast(res.ok ? '缺件已全部同步補齊！' : '部分項目同步失敗，請查看明細');
      } catch (err) {
        showToast(`同步失敗：${err.message}`);
        syncBtn.disabled = false;
        syncBtn.textContent = '⚡ 一鍵從主控同步補齊缺少的賽道／車輛';
      }
    });
  }
}

async function validateSelectedRigs() {
  const assignments = getSelectedRigAssignments();
  if (!assignments.length) return showToast('請先勾選至少一台機台');
  const { trackId, trackConfig } = parseSelectedRigTrack();
  const isMp = $('rigLaunchMode').value === 'multiplayer';
  try {
    const res = await api('/api/rigs/validate', {
      method: 'POST',
      body: JSON.stringify({ trackId, trackConfig, assignments, requireGuid: isMp })
    });
    renderValidationResult(res);
    showToast(res.allReady ? '資產校驗全數通過！' : '發現機台缺少模組，請查看下方明細');
  } catch (err) {
    showToast(err.message);
  }
}

async function dispatchSelectedRigs() {
  const assignments = getSelectedRigAssignments();
  if (!assignments.length) return showToast('請先勾選至少一台機台');
  const { trackId, trackConfig } = parseSelectedRigTrack();
  const mode = $('rigLaunchMode').value;

  if (!trackId) return showToast('請先選擇共用賽道');

  try {
    let url = '/api/rigs/launch-single';
    let payload = {};
    if (mode === 'multiplayer') {
      const serverIp = $('rigServerIp').value.trim();
      if (!serverIp) return showToast('請填寫多人伺服器 IP');
      url = '/api/rigs/launch-multiplayer';
      payload = {
        serverIp,
        serverPort: Number($('rigServerPort').value) || 9600,
        serverHttpPort: Number($('rigServerHttpPort').value) || 8081,
        serverName: $('rigServerName').value.trim() || 'AC RACE HUB Server',
        password: $('rigServerPassword').value || '',
        trackId,
        trackConfig,
        autoDrive: $('rigAutoDrive') ? $('rigAutoDrive').checked : true,
        assignments
      };
    } else {
      const wfxType = $('envWeatherFxType').value;
      payload = {
        trackId,
        trackConfig,
        sessionMode: $('sessionMode').value,
        trackGrip: $('envTrackGrip').value,
        weather: $('envStockWeather').value || '3_clear',
        weatherFxType: wfxType !== '' ? Number(wfxType) : '',
        time: $('envTime').value || '13:00',
        timeMult: Number($('envTimeMult').value) || 1,
        ambientTemp: Number($('envAmbientTemp').value),
        roadTemp: Number($('envRoadTemp').value),
        autoDrive: $('rigAutoDrive') ? $('rigAutoDrive').checked : true,
        assignments
      };
    }

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (data.validation) renderValidationResult(data.validation);
    if (!res.ok) {
      return showToast(data.error || '派發失敗');
    }
    const okCount = (data.results || []).filter((r) => r.ok).length;
    showToast(`已派發給 ${okCount} / ${assignments.length} 台機台！`);
  } catch (err) {
    showToast(err.message);
  }
}

/* ==================== Stage 3: AssettoServer & Live Race Control ==================== */
function formatLapTime(ms) {
  const n = Number(ms) || 0;
  if (n <= 0) return '--:--.---';
  const mins = Math.floor(n / 60000);
  const secs = Math.floor((n % 60000) / 1000);
  const rem = n % 1000;
  return `${mins}:${String(secs).padStart(2, '0')}.${String(rem).padStart(3, '0')}`;
}

function populateRaceTrackSelect() {
  const select = $('rcTrackSelect');
  if (!select) return;
  const q = ($('rcTrackSearch') ? $('rcTrackSearch').value : '').trim().toLowerCase();
  const prev = select.value;
  const list = state.allTracks.filter((t) => {
    if (!q) return true;
    return `${t.name} ${t.id} ${t.config} ${t.country}`.toLowerCase().includes(q);
  });
  select.innerHTML = '<option value="">-- 請選擇開房賽道 --</option>' +
    list.slice(0, 200).map((t) => `<option value="${escapeHtml(t.key)}">${escapeHtml(t.name)}${t.config ? ' [' + escapeHtml(t.config) + ']' : ''}</option>`).join('');
  if (prev && list.some((t) => t.key === prev)) {
    select.value = prev;
  } else if (state.selectedTrack && list.some((t) => t.key === state.selectedTrack.key)) {
    select.value = state.selectedTrack.key;
  } else if ($('rigTrackSelect') && $('rigTrackSelect').value && list.some((t) => t.key === $('rigTrackSelect').value)) {
    select.value = $('rigTrackSelect').value;
  }
}

async function loadRaceStatus() {
  try {
    const data = await api('/api/race/status');
    if (Array.isArray(data.lanIpOptions) && data.lanIpOptions.length) {
      populateServerIpSelect(data.lanIpOptions);
    }
    applyRaceState(data);
    populateRaceTrackSelect();
  } catch (err) {
    showToast(`讀取賽事伺服器狀態失敗：${err.message}`);
  }
}

function applyRaceState(race) {
  state.raceState = race;
  const navTab = $('navTabRace');
  const statusBadge = $('raceServerStatusBadge');
  const installBadge = $('raceInstallBadge');
  const udpBadge = $('rcUdpBadge');

  if (navTab) {
    navTab.textContent = race.running ? `● 賽控中 (${race.connectedCount || 0} 車)` : '多人開房與賽控';
  }
  const heroRace = $('heroRaceSub');
  if (heroRace) {
    heroRace.textContent = race.running
      ? `● 開房中 · ${(race.session && race.session.name) || '運行中'} · ${race.connectedCount || 0} 車在線`
      : 'AssettoServer 一鍵開房 · 即時 Pit / 換段 / 圈速';
  }
  if (statusBadge) {
    statusBadge.textContent = race.running ? `● 開房中 (PID ${race.pid || '模擬'})` : '○ 伺服器已停止';
    statusBadge.className = race.running ? 'badge live' : 'badge';
  }
  if (installBadge) {
    installBadge.textContent = race.installed
      ? `AssettoServer 就緒 (${race.assettoServerDir})`
      : '未偵測到 AssettoServer.exe（請至路徑設定）';
    installBadge.className = race.installed ? 'badge live' : 'badge demo';
  }
  if (udpBadge) {
    udpBadge.textContent = race.udpListening ? '● UDP Telemetry 即時監聽中' : 'UDP Plugin 待機';
    udpBadge.className = race.udpListening ? 'badge live' : 'badge';
  }

  // Update live weather dropdown from active server weatherSlots
  const wSel = $('rcLiveWeather');
  if (wSel && race.config && Array.isArray(race.config.weatherSlots) && race.config.weatherSlots.length) {
    const prevW = wSel.value;
    wSel.innerHTML = race.config.weatherSlots
      .map((s) => `<option value="${s.id}">${s.id}: ${escapeHtml(s.label)}</option>`)
      .join('');
    if (race.config.weatherSlots.some((s) => String(s.id) === prevW)) wSel.value = prevW;
  }

  // Session Banner
  const titleEl = $('rcSessionTitle');
  const metaEl = $('rcSessionMeta');
  if (titleEl && metaEl) {
    if (!race.running) {
      titleEl.textContent = '尚未開房';
      metaEl.textContent = '請於上方選擇賽道與賽段設定後啟動 AssettoServer';
    } else if (race.session && race.session.name) {
      const s = race.session;
      const elapsedSec = Math.floor((s.elapsedMs || 0) / 1000);
      const em = Math.floor(elapsedSec / 60);
      const es = elapsedSec % 60;
      const targetStr = s.laps > 0 ? `${s.laps} 圈` : `${s.timeMinutes} 分鐘`;
      titleEl.textContent = `${s.name} (${s.typeName}) · ${s.track}${s.trackConfig ? ' [' + s.trackConfig + ']' : ''}`;
      metaEl.textContent = `賽段 ${(s.sessionIndex || 0) + 1}/${s.sessionCount || 1} · 目標 ${targetStr} · 已進行 ${em}:${String(es).padStart(2, '0')} · 氣溫 ${s.ambientTemp}°C / 路面 ${s.roadTemp}°C · 連線 ${race.connectedCount || 0} 車`;
    } else if (race.config) {
      titleEl.textContent = `運行中 · ${race.config.trackId}${race.config.trackConfig ? ' [' + race.config.trackConfig + ']' : ''}`;
      metaEl.textContent = isGuestMode()
        ? '賽事進行中 · 即時觀戰與圈速更新'
        : `等待 UDP 賽段回報 · UDP ${race.config.udpPort} / HTTP ${race.config.httpPort} / RCON ${race.config.rconPort}`;
    }
  }

  // Leaderboard table
  const countEl = $('rcDriversCount');
  if (countEl) countEl.textContent = `在線車手：${race.connectedCount || 0}`;
  const tbody = $('rcLeaderboardBody');
  if (tbody) {
    const board = race.leaderboard || [];
    if (!board.length) {
      tbody.innerHTML = '<tr><td colspan="9" style="color:var(--muted);text-align:center;padding:18px;">目前尚無連線車輛</td></tr>';
    } else {
      tbody.innerHTML = board.map((c) => `
        <tr class="${c.connected ? '' : 'disconnected'}">
          <td><strong>P${c.position}</strong></td>
          <td class="mono">#${c.carId}</td>
          <td>
            <div style="font-weight:700;">${escapeHtml(c.driverName || '未知車手')}</div>
            <div class="card-meta">${escapeHtml(c.carModel || '')}</div>
          </td>
          <td>
            ${c.connected
              ? `<span style="color:var(--green);">● 在線</span> · ${Math.round((c.splinePos || 0) * 100)}%`
              : '<span style="color:var(--muted);">○ 已離線</span>'}
          </td>
          <td class="mono">${c.connected ? `${c.speedKmh || 0} km/h` : '-'}</td>
          <td class="mono">${c.laps || 0}</td>
          <td class="mono">${formatLapTime(c.lastLapMs)}</td>
          <td class="mono" style="color:var(--gold);font-weight:700;">${formatLapTime(c.bestLapMs)}</td>
          <td class="admin-only">
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              <button class="btn btn-sm" data-rc-pit="${c.carId}" ${c.connected ? '' : 'disabled'}>傳回 Pit</button>
              <button class="btn btn-sm btn-danger" data-rc-kick="${c.carId}" ${c.connected ? '' : 'disabled'}>踢出</button>
            </div>
          </td>
        </tr>
      `).join('');

      tbody.querySelectorAll('[data-rc-pit]').forEach((btn) => {
        btn.addEventListener('click', () => sendRaceCommand({ action: 'pit', carId: Number(btn.dataset.rcPit) }));
      });
      tbody.querySelectorAll('[data-rc-kick]').forEach((btn) => {
        btn.addEventListener('click', () => {
          if (!window.confirm(`確定要踢出 #${btn.dataset.rcKick} 車輛嗎？`)) return;
          sendRaceCommand({ action: 'kick', carId: Number(btn.dataset.rcKick) });
        });
      });
    }
  }

  // Console logs
  const logBox = $('rcLogBox');
  if (logBox && Array.isArray(race.logs)) {
    const lines = race.logs.map((l) => `[${new Date(l.time).toLocaleTimeString()}] ${l.text}`);
    logBox.textContent = lines.length ? lines.join('\n') : '等待啟動 AssettoServer...';
    logBox.scrollTop = logBox.scrollHeight;
  }

  renderRaceRigs();
  updateRaceShareLinks();
  updateFloatingRacePanel();
}

function populateRaceCarSelect() {
  const select = $('rcCarSelect');
  if (!select) return;
  const q = ($('rcCarSearch') ? $('rcCarSearch').value : '').trim().toLowerCase();
  const prev = select.value;
  const list = state.allCars.filter((c) => {
    if (!q) return true;
    return `${c.name} ${c.id} ${c.brand} ${c.class || ''}`.toLowerCase().includes(q);
  });
  select.innerHTML = '<option value="">-- 請選擇車輛 --</option>' +
    list.slice(0, 250).map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)} (${escapeHtml(c.brand)})</option>`).join('');
  if (prev && list.some((c) => c.id === prev)) {
    select.value = prev;
  } else if (state.selectedCar && list.some((c) => c.id === state.selectedCar.id)) {
    select.value = state.selectedCar.id;
  } else if (list.length) {
    select.value = list[0].id;
  }
}

function addCarToRacePool(carId, slots = 4, skinId = '') {
  if (!carId) return showToast('請先選擇要加入的車輛');
  const cleanSlots = Math.min(32, Math.max(1, Number(slots) || 4));
  const existing = state.raceCarPool.find((c) => c.carId === carId);
  const carObj = state.allCars.find((c) => c.id === carId);
  if (existing) {
    existing.slots = cleanSlots;
    showToast(`已更新伺服器車池「${carObj ? carObj.name : carId}」為 ${cleanSlots} 個車位`);
  } else {
    state.raceCarPool.push({
      carId,
      skinId: skinId || (carObj ? carObj.defaultSkin : '') || '',
      slots: cleanSlots
    });
    showToast(`已將「${carObj ? carObj.name : carId}」加入伺服器清單 (${cleanSlots} 車位)`);
  }
  renderRaceCarPool();
  renderRaceRigs();
  updateRaceShareLinks();
}

function renderRaceCarPool() {
  const box = $('rcCarPoolList');
  if (!box) return;
  if (!state.raceCarPool.length) {
    box.innerHTML = '<span class="card-meta">尚未加入任何車輛到伺服器清單，請於上方挑選車輛後按「＋ 加進伺服器清單」。</span>';
    return;
  }
  box.innerHTML = state.raceCarPool.map((item) => {
    const car = state.allCars.find((c) => c.id === item.carId);
    const label = car ? `${car.name} (${car.brand})` : item.carId;
    return `
      <div class="car-pool-chip" data-pool-car="${escapeHtml(item.carId)}">
        <span>${escapeHtml(label)}</span>
        <span class="pool-slots">
          <button type="button" data-pool-dec="${escapeHtml(item.carId)}" title="減少車位">−</button>
          <span>${item.slots} 格</span>
          <button type="button" data-pool-inc="${escapeHtml(item.carId)}" title="增加車位">＋</button>
        </span>
        <button type="button" class="pool-del" data-pool-del="${escapeHtml(item.carId)}" title="從伺服器清單移除">✕</button>
      </div>
    `;
  }).join('');

  box.querySelectorAll('[data-pool-dec]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const it = state.raceCarPool.find((c) => c.carId === btn.dataset.poolDec);
      if (it && it.slots > 1) {
        it.slots -= 1;
        renderRaceCarPool();
      }
    });
  });
  box.querySelectorAll('[data-pool-inc]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const it = state.raceCarPool.find((c) => c.carId === btn.dataset.poolInc);
      if (it && it.slots < 32) {
        it.slots += 1;
        renderRaceCarPool();
      }
    });
  });
  box.querySelectorAll('[data-pool-del]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.raceCarPool = state.raceCarPool.filter((c) => c.carId !== btn.dataset.poolDel);
      renderRaceCarPool();
      renderRaceRigs();
      updateRaceShareLinks();
    });
  });
}

function getActiveAllowedCarIds() {
  const raceRunning = Boolean(state.raceState && state.raceState.running);
  if (raceRunning && state.raceState.config && Array.isArray(state.raceState.config.cars) && state.raceState.config.cars.length) {
    return state.raceState.config.cars;
  }
  return state.raceCarPool.map((c) => c.carId);
}

async function copyTextSafe(text, okMsg) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }
    showToast(okMsg || '已複製到剪貼簿！');
  } catch (err) {
    showToast(`複製失敗：${err.message}`);
  }
}

function buildRaceShareData() {
  const raceRunning = Boolean(state.raceState && state.raceState.running);
  const rt = (raceRunning && state.raceState.config) ? state.raceState.config : null;
  const hostInput = $('rcShareHost') ? $('rcShareHost').value.trim() : '';
  const serverIpSel = $('rcServerIp') ? $('rcServerIp').value.trim() : '';
  const host = hostInput || serverIpSel || '127.0.0.1';
  const httpPort = rt ? rt.httpPort : (Number($('rcHttpPort') && $('rcHttpPort').value) || 8081);
  const udpPort = rt ? rt.udpPort : (Number($('rcUdpPort') && $('rcUdpPort').value) || 9600);
  const serverName = rt ? rt.serverName : (($('rcServerName') && $('rcServerName').value.trim()) || 'AC RACE HUB Lobby');
  const password = rt ? (rt.password || '') : (($('rcPassword') && $('rcPassword').value) || '');

  const query = `ip=${encodeURIComponent(host)}&httpPort=${encodeURIComponent(httpPort)}`;
  const cmWebUrl = `https://acstuff.club/s/q:race/online/join?${query}`;
  const cmDirectUrl = `acmanager://race/online/join?${query}`;

  const allowedIds = getActiveAllowedCarIds();
  const carNames = allowedIds.map((id) => {
    const c = state.allCars.find((x) => x.id === id);
    return c ? c.name : id;
  });

  const trackKey = rt ? (rt.trackConfig ? `${rt.trackId}::${rt.trackConfig}` : rt.trackId) : ($('rcTrackSelect') ? $('rcTrackSelect').value : '');
  const trackObj = state.allTracks.find((t) => t.key === trackKey);
  const trackLabel = trackObj ? `${trackObj.name}${trackObj.config ? ' [' + trackObj.config + ']' : ''}` : (trackKey || '未指定');

  const lines = [
    `🏁 Assetto Corsa 多人房間邀請：${serverName}`,
    `📍 賽道：${trackLabel}`,
    `🚗 允許車輛：${carNames.length ? carNames.join(' / ') : '請見房間清單'}`,
    `🌐 伺服器位址：${host}:${udpPort} (HTTP: ${httpPort})`
  ];
  if (password) lines.push(`🔑 房間密碼：${password}`);
  lines.push(`👉 一鍵加入 (Content Manager)：${cmWebUrl}`);

  return { raceRunning, host, httpPort, udpPort, serverName, password, cmWebUrl, cmDirectUrl, inviteText: lines.join('\n') };
}

function updateRaceShareLinks() {
  const urlInput = $('rcShareUrl');
  const badge = $('rcShareStatusBadge');
  const openLink = $('btnOpenCmLink');
  if (!urlInput) return;
  const info = buildRaceShareData();
  urlInput.value = info.cmWebUrl;
  if (openLink) openLink.href = info.cmDirectUrl;
  if (badge) {
    badge.textContent = info.raceRunning
      ? `● 房間開放中 (${info.host}:${info.httpPort})`
      : '○ 尚未開房（連結已預先就緒）';
    badge.className = info.raceRunning ? 'badge live' : 'badge';
  }
}

function showRaceRigNotice(type, html) {
  const box = $('rcRigNoticeBox');
  if (!box) return;
  if (!html) {
    box.className = 'validation-box';
    box.innerHTML = '';
    return;
  }
  box.className = `validation-box show ${type === 'err' ? 'err' : 'ok'}`;
  box.innerHTML = html;
}

function renderRaceRigs() {
  const grid = $('rcRigGrid');
  if (!grid) return;
  if (!state.rigs.length) {
    grid.innerHTML = '<div class="card-meta" style="padding:12px;">尚無連線機台，請確認 Master 或分機的 Rig Agent 已啟動。</div>';
    return;
  }

  const raceRunning = Boolean(state.raceState && state.raceState.running);
  const allowedIds = getActiveAllowedCarIds();
  const allowedSet = new Set(allowedIds);

  // Strictly show ONLY cars present in the server car pool / running server list!
  const visibleCars = allowedIds.map((id) => {
    const found = state.allCars.find((c) => c.id === id);
    return found || { id, name: id, brand: '', defaultSkin: '', skins: [] };
  });

  const carOptionsHtml = visibleCars.length
    ? visibleCars.map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)}${c.brand ? ' (' + escapeHtml(c.brand) + ')' : ''}</option>`).join('')
    : '<option value="">-- 請先於上方加入車輛到伺服器清單 --</option>';

  // Auto-snap any rig whose assigned car is not in the server list to the first allowed car
  state.rigs.forEach((r) => {
    const a = state.rigAssignments[r.rigId] || { carId: '', skinId: '', playerName: r.playerName || r.name };
    if (visibleCars.length && !allowedSet.has(a.carId)) {
      const first = visibleCars[0];
      state.rigAssignments[r.rigId] = {
        ...a,
        carId: first.id,
        skinId: first.defaultSkin || ''
      };
    }
  });

  grid.innerHTML = state.rigs.map((r) => {
    const checked = r.online && state.selectedRigIds.has(r.rigId);
    const assign = state.rigAssignments[r.rigId] || { carId: '', skinId: '', playerName: r.playerName || r.name };
    const statusBadge = !r.online
      ? '<span class="badge" style="border-color:var(--red);color:#fca5a5;">✕ 離線 (不影響開房)</span>'
      : (r.inGame
        ? '<span class="badge live">● 遊戲中</span>'
        : '<span class="badge demo">○ 待機中</span>');

    const chosenCar = visibleCars.find((c) => c.id === assign.carId) || visibleCars[0] || null;
    const skins = chosenCar && chosenCar.skins ? chosenCar.skins : [];
    const skinOptionsHtml = skins.length
      ? skins.map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.name)}</option>`).join('')
      : '<option value="">預設塗裝</option>';
    const profileOptionsHtml = '<option value="">-- 駕駛難度 (不變更) --</option>' +
      (state.rigProfiles || []).map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.shortName)}</option>`).join('');

    const bopSummary = (Number(assign.ballast || 0) > 0 || Number(assign.restrictor || 0) > 0)
      ? ` · 配重+${Number(assign.ballast || 0)}kg / 限-${Number(assign.restrictor || 0)}%`
      : '';

    return `
      <div class="rig-card ${checked ? 'selected' : ''} ${r.online ? '' : 'offline'}">
        <div class="rig-head">
          <label class="rig-title-wrap">
            <input type="checkbox" data-rc-rig-check="${escapeHtml(r.rigId)}" ${checked ? 'checked' : ''} ${r.online ? '' : 'disabled'} />
            <span class="rig-name">${escapeHtml(r.name)}</span>
          </label>
          ${statusBadge}
        </div>
        <div class="rig-meta">
          車手：<strong>${escapeHtml(assign.playerName || r.playerName || r.name)}</strong>${escapeHtml(bopSummary)}
        </div>
        <div class="rig-assign">
          <select class="select" data-rc-rig-car="${escapeHtml(r.rigId)}" ${visibleCars.length ? '' : 'disabled'}>${carOptionsHtml}</select>
          <details class="rig-mini-drawer">
            <summary>⚙ 改名 / 塗裝 / 難度 / 高手配重</summary>
            <div class="rig-mini-drawer-body">
              <div class="rig-inline-row">
                <input class="input" data-rc-rig-player="${escapeHtml(r.rigId)}" value="${escapeHtml(assign.playerName || r.playerName || r.name)}" placeholder="遊戲內車手顯示名稱" />
                <button type="button" class="btn btn-sm" data-rc-rig-rename="${escapeHtml(r.rigId)}">💾 改名</button>
              </div>
              <select class="select" data-rc-rig-skin="${escapeHtml(r.rigId)}" ${visibleCars.length ? '' : 'disabled'}>${skinOptionsHtml}</select>
              <select class="select" data-rc-rig-profile="${escapeHtml(r.rigId)}">${profileOptionsHtml}</select>
              <div class="rig-bop-row">
                <label class="rig-bop-cell">
                  <span>配重kg</span>
                  <input class="input" type="number" min="0" max="250" step="5" data-rc-rig-ballast="${escapeHtml(r.rigId)}" value="${Number(assign.ballast || 0)}" />
                </label>
                <label class="rig-bop-cell">
                  <span>限馬力%</span>
                  <input class="input" type="number" min="0" max="100" step="5" data-rc-rig-restrictor="${escapeHtml(r.rigId)}" value="${Number(assign.restrictor || 0)}" />
                </label>
              </div>
            </div>
          </details>
        </div>
        <div class="rig-actions">
          <button class="btn btn-sm btn-ok" data-rc-rig-join="${escapeHtml(r.rigId)}" ${r.online && raceRunning && visibleCars.length ? '' : 'disabled'} title="${raceRunning ? '立即派發此機台加入目前房間' : '請先啟動伺服器'}">＋ 加入房間</button>
          <button class="btn btn-sm btn-danger" data-rc-rig-leave="${escapeHtml(r.rigId)}" ${r.online ? '' : 'disabled'}>✕ 退出房間</button>
        </div>
      </div>
    `;
  }).join('');

  state.rigs.forEach((r) => {
    const assign = state.rigAssignments[r.rigId] || {};
    const carSel = grid.querySelector(`[data-rc-rig-car="${CSS.escape(r.rigId)}"]`);
    const skinSel = grid.querySelector(`[data-rc-rig-skin="${CSS.escape(r.rigId)}"]`);
    const profSel = grid.querySelector(`[data-rc-rig-profile="${CSS.escape(r.rigId)}"]`);
    if (carSel && assign.carId && allowedSet.has(assign.carId)) carSel.value = assign.carId;
    if (skinSel && assign.skinId) skinSel.value = assign.skinId;
    if (profSel) profSel.value = assign.profileId || r.activeProfile || '';
  });

  grid.querySelectorAll('[data-rc-rig-check]').forEach((cb) => {
    cb.addEventListener('change', () => {
      const id = cb.dataset.rcRigCheck;
      if (cb.checked) state.selectedRigIds.add(id);
      else state.selectedRigIds.delete(id);
      renderRigs();
      renderRaceRigs();
    });
  });

  grid.querySelectorAll('[data-rc-rig-player]').forEach((inp) => {
    inp.addEventListener('input', () => {
      const id = inp.dataset.rcRigPlayer;
      state.rigAssignments[id] = { ...(state.rigAssignments[id] || {}), playerName: inp.value };
    });
    inp.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        renameRigPlayer(inp.dataset.rcRigPlayer, inp.value);
      }
    });
  });

  grid.querySelectorAll('[data-rc-rig-rename]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.rcRigRename;
      const inp = grid.querySelector(`[data-rc-rig-player="${CSS.escape(id)}"]`);
      renameRigPlayer(id, inp ? inp.value : '');
    });
  });

  grid.querySelectorAll('[data-rc-rig-profile]').forEach((sel) => {
    sel.addEventListener('change', () => {
      const id = sel.dataset.rcRigProfile;
      state.rigAssignments[id] = { ...(state.rigAssignments[id] || {}), profileId: sel.value };
    });
  });

  grid.querySelectorAll('[data-rc-rig-ballast]').forEach((inp) => {
    inp.addEventListener('input', () => {
      const id = inp.dataset.rcRigBallast;
      state.rigAssignments[id] = { ...(state.rigAssignments[id] || {}), ballast: Math.max(0, Math.min(250, Number(inp.value) || 0)) };
    });
  });

  grid.querySelectorAll('[data-rc-rig-restrictor]').forEach((inp) => {
    inp.addEventListener('input', () => {
      const id = inp.dataset.rcRigRestrictor;
      state.rigAssignments[id] = { ...(state.rigAssignments[id] || {}), restrictor: Math.max(0, Math.min(100, Number(inp.value) || 0)) };
    });
  });

  grid.querySelectorAll('[data-rc-rig-car]').forEach((sel) => {
    sel.addEventListener('change', () => {
      const id = sel.dataset.rcRigCar;
      const car = state.allCars.find((c) => c.id === sel.value);
      state.rigAssignments[id] = {
        ...(state.rigAssignments[id] || {}),
        carId: sel.value,
        skinId: car ? car.defaultSkin : ''
      };
      renderRigs();
      renderRaceRigs();
    });
  });

  grid.querySelectorAll('[data-rc-rig-skin]').forEach((sel) => {
    sel.addEventListener('change', () => {
      const id = sel.dataset.rcRigSkin;
      state.rigAssignments[id] = { ...(state.rigAssignments[id] || {}), skinId: sel.value };
    });
  });

  grid.querySelectorAll('[data-rc-rig-join]').forEach((btn) => {
    btn.addEventListener('click', () => joinRigToRace([btn.dataset.rcRigJoin]));
  });

  grid.querySelectorAll('[data-rc-rig-leave]').forEach((btn) => {
    btn.addEventListener('click', () => leaveRigFromRace(btn.dataset.rcRigLeave));
  });
}

async function joinRigToRace(rigIds) {
  if (!state.raceState || !state.raceState.running) {
    return showToast('請先啟動賽事伺服器，再派發機台加入房間！');
  }
  const allowedCars = (state.raceState.config && Array.isArray(state.raceState.config.cars))
    ? state.raceState.config.cars
    : [];
  const assignments = rigIds.map((rigId) => {
    const a = state.rigAssignments[rigId] || {};
    const fallbackCar = state.selectedCar || state.allCars[0] || null;
    const carId = a.carId || allowedCars[0] || (fallbackCar ? fallbackCar.id : '');
    return {
      rigId,
      carId,
      skinId: a.skinId || '',
      playerName: a.playerName || '',
      profileId: a.profileId || ''
    };
  });

  try {
    showToast(`正在派發 ${assignments.length} 台機台加入房間...`);
    const res = await fetch('/api/race/join-rig', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        assignments,
        serverIp: $('rcServerIp') ? $('rcServerIp').value : '',
        autoDrive: $('rcAutoDrive') ? $('rcAutoDrive').checked : true
      })
    });
    const data = await res.json();
    const bindSyncRetry = (targetAssignments) => {
      const btn = $('btnRcSyncMissingRetry');
      if (!btn) return;
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        btn.textContent = '正在同步缺件到分機...';
        try {
          const rt = state.raceState && state.raceState.config;
          const syncRes = await api('/api/mods/sync-missing', {
            method: 'POST',
            body: JSON.stringify({
              trackId: rt ? rt.trackId : '',
              trackConfig: rt ? rt.trackConfig : '',
              assignments: targetAssignments,
              requireGuid: true
            })
          });
          if (syncRes.ok) {
            showRaceRigNotice('ok', '✓ 缺件已同步完成！你現在可以再按一次「＋ 加入房間」進場！');
            showToast('分機缺件已補齊，可以進房了！');
          } else {
            showRaceRigNotice('err', '⚠ 部分模組同步失敗，請確認主控端已安裝該模組。');
          }
        } catch (e) {
          showToast(`同步失敗：${e.message}`);
          btn.disabled = false;
          btn.textContent = '⚡ 一鍵從主控同步補齊缺件';
        }
      });
    };

    const hasMissingReason = (list) => (list || []).some((s) => /缺少賽道|缺少車輛/.test(s.reason || ''));
    if (!res.ok) {
      const needSyncBtn = hasMissingReason(data.skippedRigs) || /缺少賽道|缺少車輛/.test(data.error || '');
      showRaceRigNotice(
        'err',
        `<strong>⚠ 無法加入房間：</strong>${escapeHtml(data.error || '派發失敗')}` +
        (needSyncBtn ? '<div style="margin-top:8px;"><button type="button" class="btn btn-sm btn-gold" id="btnRcSyncMissingRetry">⚡ 一鍵從主控同步補齊缺件</button></div>' : '')
      );
      if (needSyncBtn) bindSyncRetry(assignments);
      return showToast(data.error || '加入房間失敗');
    }
    const okList = (data.results || []).filter((r) => r.ok).map((r) => r.rigName);
    const notes = [];
    if (okList.length) notes.push(`✓ 已派發加入房間：${escapeHtml(okList.join('、'))}`);
    if (data.skippedRigs && data.skippedRigs.length) {
      notes.push(`⚠ 已略過：${data.skippedRigs.map((s) => `${escapeHtml(s.rigName)}（${escapeHtml(s.reason)}）`).join('；')}`);
    }
    if (data.warnings && data.warnings.length) {
      notes.push(`ℹ ${data.warnings.map((w) => escapeHtml(w)).join('；')}`);
    }
    const needSyncBtn = hasMissingReason(data.skippedRigs);
    if (needSyncBtn) {
      notes.push('<div style="margin-top:8px;"><button type="button" class="btn btn-sm btn-gold" id="btnRcSyncMissingRetry">⚡ 一鍵從主控同步補齊缺件</button></div>');
    }
    showRaceRigNotice((data.warnings && data.warnings.length) || needSyncBtn ? 'err' : 'ok', notes.join('<br />'));
    if (needSyncBtn) bindSyncRetry(assignments);
    showToast(`已派發 ${okList.length} 台機台加入房間！`);
  } catch (err) {
    showToast(err.message);
  }
}

async function leaveRigFromRace(rigId) {
  const rig = state.rigs.find((r) => r.rigId === rigId);
  const label = rig ? rig.name : rigId;
  try {
    const data = await api('/api/race/leave-rig', {
      method: 'POST',
      body: JSON.stringify({ rigId, killGame: true, kickServer: true })
    });
    if (data.state) applyRaceState(data.state);
    showRaceRigNotice('ok', `✓ 已將 <strong>${escapeHtml(label)}</strong> 退出房間並關閉遊戲`);
    showToast(`已將 ${label} 退出房間`);
  } catch (err) {
    showToast(`退出失敗：${err.message}`);
  }
}

async function startRaceServer(autoJoinRigs) {
  const trackKey = $('rcTrackSelect').value;
  if (!trackKey) return showToast('請先選擇開房賽道！');
  const [trackId, trackConfig = ''] = trackKey.split('::');

  if (!state.raceCarPool.length) {
    return showToast('請先於上方「伺服器允許車輛清單」加入至少一款車輛！');
  }

  const assignments = getSelectedRigAssignments(true);
  const fallbackCar = state.selectedCar || state.allCars[0] || null;

  try {
    showToast(autoJoinRigs ? '正在開房並派發已勾選的在線機台進房...' : '正在產生設定檔並啟動 AssettoServer...');
    const res = await fetch('/api/race/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        serverName: $('rcServerName').value.trim() || 'AC RACE HUB Lobby',
        serverIp: $('rcServerIp') ? $('rcServerIp').value : '',
        trackId,
        trackConfig,
        carPool: state.raceCarPool,
        assignments,
        fallbackCarId: fallbackCar ? fallbackCar.id : '',
        fallbackSkinId: fallbackCar ? (state.selectedSkin || fallbackCar.defaultSkin || '') : '',
        extraPickupSlots: Number($('rcExtraSlots').value) || 0,
        practiceMinutes: Number($('rcPracticeMin').value) || 0,
        qualifyMinutes: Number($('rcQualifyMin').value) || 0,
        raceLaps: Number($('rcRaceLaps').value) || 0,
        raceMinutes: Number($('rcRaceMin').value) || 0,
        raceWaitTime: Number($('rcRaceWaitTime') ? $('rcRaceWaitTime').value : 15) || 15,
        damageMultiplier: $('rcDamageRate') ? Number($('rcDamageRate').value) : 0,
        tyreWearRate: $('rcTyreWearRate') ? Number($('rcTyreWearRate').value) : 100,
        fuelRate: $('rcFuelRate') ? Number($('rcFuelRate').value) : 100,
        startRule: $('rcStartRule') ? Number($('rcStartRule').value) : 1,
        reversedGridPositions: $('rcReversedGrid') ? Number($('rcReversedGrid').value) : 0,
        absAllowed: $('rcAbsAllowed') ? Number($('rcAbsAllowed').value) : 1,
        tcAllowed: $('rcTcAllowed') ? Number($('rcTcAllowed').value) : 1,
        stabilityAllowed: $('rcStabilityAllowed') ? Number($('rcStabilityAllowed').value) === 1 : true,
        time: $('rcStartTime').value || '14:00',
        enableWeatherFx: $('rcEnableWfx').checked,
        weatherFxType: Number($('rcStartWeather').value),
        trackGrip: $('rcTrackGrip').value || 'optimum',
        udpPort: Number($('rcUdpPort').value) || 9600,
        httpPort: Number($('rcHttpPort').value) || 8081,
        password: $('rcPassword').value || '',
        allowWrongWay: $('rcAllowWrongWay').checked,
        forceHeadlights: $('rcForceHeadlights').checked,
        autoDrive: $('rcAutoDrive') ? $('rcAutoDrive').checked : true,
        autoJoinRigs: Boolean(autoJoinRigs)
      })
    });
    const data = await res.json();
    if (!res.ok) {
      if (data.validation) renderValidationResult(data.validation);
      return showToast(data.error || '開房失敗');
    }
    if (data.state) applyRaceState(data.state);
    const notices = [];
    if (autoJoinRigs && Array.isArray(data.rigResults)) {
      const okNames = data.rigResults.filter((r) => r.ok).map((r) => r.rigName);
      notices.push(`✓ 賽事伺服器已啟動！已派發進房：${okNames.length ? escapeHtml(okNames.join('、')) : '0 台（可隨時在下方手動按「加入房間」）'}`);
      if (data.skippedRigs && data.skippedRigs.length) {
        notices.push(`⚠ 已自動略過以下機台（不影響開房）：${data.skippedRigs.map((s) => `${escapeHtml(s.rigName)}（${escapeHtml(s.reason)}）`).join('；')}`);
      }
      showRaceRigNotice(data.skippedRigs && data.skippedRigs.length ? 'err' : 'ok', notices.join('<br />'));
      showToast(`賽事伺服器已啟動！已派發 ${okNames.length} 台機台進房`);
    } else {
      showRaceRigNotice('ok', '✓ AssettoServer 已啟動！你現在可以隨時於下方點選任意在線機台的「＋ 加入房間」。');
      showToast('AssettoServer 已啟動，可自由指定機台加入！');
    }
  } catch (err) {
    showToast(err.message);
  }
}

async function stopRaceServer(killAllRigs) {
  try {
    const data = await api('/api/race/stop', {
      method: 'POST',
      body: JSON.stringify({ killAllRigs: Boolean(killAllRigs) })
    });
    if (data.state) applyRaceState(data.state);
    showToast(killAllRigs ? '已停止賽事伺服器並關閉全體機台遊戲' : '賽事伺服器已停止');
  } catch (err) {
    showToast(err.message);
  }
}

async function sendRaceCommand(payload) {
  try {
    const data = await api('/api/race/command', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    if (data.state) applyRaceState(data.state);
    const reply = data.result && (data.result.reply || data.result.message);
    showToast(reply ? `賽控已執行：${reply}` : '賽控指令已執行');
  } catch (err) {
    showToast(`賽控指令失敗：${err.message}`);
  }
}

/* ==================== Stage 4: Floating Race Control Panel & CSP Advanced UI ==================== */
function updateFloatingRacePanel() {
  const panel = $('floatingRc');
  if (!panel) return;
  const race = state.raceState;
  const raceRunning = Boolean(race && race.running);
  const onlineRigs = (state.rigs || []).filter((r) => r.online);
  const inGameRigs = onlineRigs.filter((r) => r.inGame);
  const timerRigs = onlineRigs.filter((r) => r.timer && r.timer.active);

  const shouldShow = raceRunning || inGameRigs.length > 0 || timerRigs.length > 0;
  panel.classList.toggle('active', shouldShow);
  if (!shouldShow) return;

  const titleEl = $('floatingRcTitle');
  const goBtn = $('btnFloatingGoRace');
  if (raceRunning) {
    const sName = (race.session && race.session.name) || '開房中';
    titleEl.textContent = `● 賽控浮動面板 · ${sName} (${race.connectedCount || 0} 車在線 / ${inGameRigs.length} 機遊戲中)`;
    if (goBtn) goBtn.textContent = '前往賽控頁';
  } else {
    titleEl.textContent = `● 單機即時控制 · ${inGameRigs.length} 台遊戲中 / ${timerRigs.length} 台計時中`;
    if (goBtn) goBtn.textContent = '前往單機控台';
  }

  // Server row visibility (only when multiplayer server is running)
  const srvRow = $('floatingRcServerRow');
  if (srvRow) srvRow.style.display = raceRunning ? 'flex' : 'none';

  // Populate online cars dropdown for 1-tap Pit
  const carSel = $('floatingCarSelect');
  if (carSel && raceRunning) {
    const prevCar = carSel.value;
    const activeCars = (race.leaderboard || []).filter((c) => c.connected);
    carSel.innerHTML = activeCars.length
      ? activeCars.map((c) => `<option value="${c.carId}">#${c.carId} ${escapeHtml(c.driverName || c.carModel)} (P${c.position})</option>`).join('')
      : '<option value="">尚無連線車輛</option>';
    if (activeCars.some((c) => String(c.carId) === prevCar)) carSel.value = prevCar;
  }

  // Populate rig dropdown for single-rig timer / relaunch / kill
  const rigSel = $('floatingRigSelect');
  if (rigSel) {
    const prevRig = rigSel.value;
    const activeSet = new Set([...inGameRigs.map((r) => r.rigId), ...timerRigs.map((r) => r.rigId)]);
    const list = activeSet.size ? onlineRigs.filter((r) => activeSet.has(r.rigId)) : onlineRigs;
    rigSel.innerHTML = list.length
      ? list.map((r) => {
          const td = computeRigTimerDisplay(r);
          const carPart = r.lastSession && r.lastSession.carId ? ` · ${r.lastSession.carId}` : '';
          const timePart = td.active ? ` [${td.shortTag}]` : '';
          return `<option value="${escapeHtml(r.rigId)}">${escapeHtml(r.name)} (${r.inGame ? '遊戲中' : '待機'}${escapeHtml(carPart)})${escapeHtml(timePart)}</option>`;
        }).join('')
      : '<option value="">無在線機台</option>';
    if (list.some((r) => r.rigId === prevRig)) rigSel.value = prevRig;
  }
}

async function relaunchRigSingle(rigId) {
  const rig = (state.rigs || []).find((r) => r.rigId === rigId && r.online);
  if (!rig) return showToast('請先選擇在線機台');
  const assign = state.rigAssignments[rigId] || {};
  const last = rig.lastSession || {};
  const trackId = (state.selectedTrack && state.selectedTrack.id) || last.trackId || '';
  const trackConfig = state.selectedTrack ? (state.selectedTrack.config || '') : (last.trackConfig || '');
  const carId = (state.selectedCar && state.selectedCar.id) || assign.carId || last.carId || '';
  const skinId = (state.selectedCar ? state.selectedSkin : '') || assign.skinId || last.skinId || '';
  if (!trackId || !carId) {
    switchTab('drive');
    return showToast('請先在「單機駕駛」頁挑選賽道與車輛，再點重開單機！');
  }
  const wfxType = $('envWeatherFxType') ? $('envWeatherFxType').value : '';
  try {
    showToast(`正在為「${rig.name}」啟動 / 重開單機遊戲...`);
    const res = await api('/api/rigs/launch-single', {
      method: 'POST',
      body: JSON.stringify({
        trackId,
        trackConfig,
        sessionMode: $('sessionMode') ? $('sessionMode').value : 'practice',
        trackGrip: $('envTrackGrip') ? $('envTrackGrip').value : 'optimum',
        weather: ($('envStockWeather') && $('envStockWeather').value) || '3_clear',
        weatherFxType: wfxType !== '' ? Number(wfxType) : '',
        time: ($('envTime') && $('envTime').value) || '13:00',
        timeMult: Number($('envTimeMult') ? $('envTimeMult').value : 1) || 1,
        ambientTemp: Number($('envAmbientTemp') ? $('envAmbientTemp').value : 26),
        roadTemp: Number($('envRoadTemp') ? $('envRoadTemp').value : 32),
        autoDrive: $('envAutoDrive') ? $('envAutoDrive').checked : true,
        assignments: [{
          rigId,
          carId,
          skinId,
          playerName: assign.playerName || rig.playerName || rig.name,
          profileId: assign.profileId || ''
        }]
      })
    });
    const r = res.results && res.results[0];
    showToast(r && r.ok ? `✓ 已為「${rig.name}」啟動單機駕駛！` : (r ? r.error : '啟動失敗'));
  } catch (err) {
    showToast(`重開單機失敗：${err.message}`);
  }
}

async function loadCspSettings() {
  try {
    const data = await api('/api/csp');
    state.cspData = data;
    renderCspUi(data);
  } catch (err) {
    showToast(`讀取 CSP 設定失敗：${err.message}`);
  }
}

function renderCspUi(data) {
  const badge = $('cspBuildBadge');
  if (badge) {
    if (data.cspInstalled) {
      badge.textContent = data.build ? `● CSP 已安裝 (Build ${data.build})` : '● CSP (dwrite.dll) 已安裝';
      badge.className = 'badge live';
    } else {
      badge.textContent = '未偵測到 dwrite.dll';
      badge.className = 'badge demo';
    }
  }

  const grid = $('cspModulesGrid');
  if (grid) {
    grid.innerHTML = (data.modules || []).map((mod) => {
      const fieldsHtml = mod.fields.map((f) => {
        const keyAttr = `data-csp-mod="${escapeHtml(mod.file)}" data-csp-sec="${escapeHtml(f.section)}" data-csp-key="${escapeHtml(f.key)}"`;
        if (f.type === 'bool') {
          const checked = String(f.value) === '1' ? 'checked' : '';
          return `
            <label class="toggle-item">
              <span>${escapeHtml(f.label)}</span>
              <input type="checkbox" ${keyAttr} data-csp-type="bool" ${checked} />
            </label>
          `;
        }
        if (f.type === 'select') {
          const opts = (f.options || []).map((o) =>
            `<option value="${escapeHtml(o.value)}" ${String(o.value) === String(f.value) ? 'selected' : ''}>${escapeHtml(o.label)}</option>`
          ).join('');
          return `
            <div class="field">
              <label>${escapeHtml(f.label)}</label>
              <select class="select" ${keyAttr} data-csp-type="select">${opts}</select>
            </div>
          `;
        }
        if (f.type === 'range') {
          const num = Number(f.value);
          const display = Number.isFinite(num) ? num : Number(f.default);
          return `
            <div class="field">
              <label>${escapeHtml(f.label)}</label>
              <div class="slider-row">
                <input type="range" ${keyAttr} data-csp-type="range" min="${f.min}" max="${f.max}" step="${f.step}" value="${display}" />
                <span class="slider-val" data-csp-val>${display}</span>
              </div>
            </div>
          `;
        }
        return '';
      }).join('');

      return `
        <div class="csp-card ${mod.hasOverride ? 'overridden' : ''}" data-csp-card="${escapeHtml(mod.file)}">
          <div class="section-header" style="margin-bottom:4px;">
            <div>
              <div class="section-title" style="font-size:15px;">${escapeHtml(mod.title)}</div>
              <div class="card-meta">${escapeHtml(mod.desc)}</div>
            </div>
            ${mod.hasOverride ? '<span class="tag" style="color:var(--gold);">已自訂</span>' : '<span class="tag">預設</span>'}
          </div>
          <div style="display:flex;flex-direction:column;gap:8px;">
            ${fieldsHtml}
          </div>
          <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:auto;padding-top:6px;">
            ${mod.hasOverride ? `<button class="btn btn-sm" data-csp-reset="${escapeHtml(mod.file)}">還原預設</button>` : ''}
            <button class="btn btn-sm btn-gold" data-csp-save="${escapeHtml(mod.file)}">儲存 ${escapeHtml(mod.file)}</button>
          </div>
        </div>
      `;
    }).join('');

    // Slider live display
    grid.querySelectorAll('input[data-csp-type="range"]').forEach((inp) => {
      inp.addEventListener('input', () => {
        const valSpan = inp.parentElement && inp.parentElement.querySelector('[data-csp-val]');
        if (valSpan) valSpan.textContent = inp.value;
      });
    });

    // Save module
    grid.querySelectorAll('[data-csp-save]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const file = btn.dataset.cspSave;
        const card = grid.querySelector(`[data-csp-card="${CSS.escape(file)}"]`);
        const updates = {};
        card.querySelectorAll('[data-csp-key]').forEach((el) => {
          const sec = el.dataset.cspSec;
          const key = el.dataset.cspKey;
          const type = el.dataset.cspType;
          updates[sec] = updates[sec] || {};
          updates[sec][key] = type === 'bool' ? (el.checked ? '1' : '0') : el.value;
        });
        try {
          const res = await api('/api/csp/module', {
            method: 'POST',
            body: JSON.stringify({ file, updates })
          });
          state.cspData = res.state;
          renderCspUi(res.state);
          showToast(`已寫入 CSP 設定：${file}`);
        } catch (err) {
          showToast(err.message);
        }
      });
    });

    // Reset module override
    grid.querySelectorAll('[data-csp-reset]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const file = btn.dataset.cspReset;
        if (!window.confirm(`確定要移除 ${file} 的自訂覆寫並還原 CSP 預設值嗎？`)) return;
        try {
          const res = await api('/api/csp/raw', {
            method: 'POST',
            body: JSON.stringify({ file, reset: true })
          });
          state.cspData = res.state;
          renderCspUi(res.state);
          showToast(`已還原預設值：${file}`);
        } catch (err) {
          showToast(err.message);
        }
      });
    });
  }

  // Raw file selector
  const rawSel = $('cspRawFileSelect');
  if (rawSel && Array.isArray(data.allFiles)) {
    const prev = rawSel.value;
    rawSel.innerHTML = data.allFiles
      .map((f) => `<option value="${escapeHtml(f.file)}">${escapeHtml(f.file)}${f.hasOverride ? ' ★(已自訂)' : ''}</option>`)
      .join('');
    if (prev && data.allFiles.some((f) => f.file === prev)) rawSel.value = prev;
    else if (data.allFiles.some((f) => f.file === 'general.ini')) rawSel.value = 'general.ini';
  }
}

async function loadCspRawFile() {
  const file = $('cspRawFileSelect').value;
  if (!file) return;
  try {
    const data = await api(`/api/csp/raw?file=${encodeURIComponent(file)}`);
    $('cspRawFileName').textContent = data.file;
    $('cspRawUserText').value = data.userText || '';
    $('cspRawDefaultText').value = data.defaultPreview || '(無預設檔參考)';
  } catch (err) {
    showToast(err.message);
  }
}

/* ==================== Admin Auth Overlay & Settings ==================== */
function updateAuthTopbarBtn() {
  const btn = $('btnAuthAction');
  const st = state.authStatus;
  if (!btn || !st) return;
  btn.style.display = 'inline-flex';
  if (!st.configured) {
    btn.textContent = '🔓 設定管理員密碼';
    btn.className = 'btn btn-sm btn-gold';
  } else if (st.loggedIn) {
    const label = st.displayName && st.displayName !== st.username
      ? `${st.displayName} (${st.username})`
      : (st.displayName || st.username || 'admin');
    btn.textContent = `🔒 ${label} · 登出`;
    btn.className = 'btn btn-sm';
  } else {
    btn.textContent = '🔒 管理員登入';
    btn.className = 'btn btn-sm btn-gold';
  }
}

function showAuthOverlay(mode = 'login', customMsg = '') {
  const overlay = $('authOverlay');
  const sub = $('authOverlaySub');
  const form = $('authForm');
  const passLabel = $('authPassLabel');
  const confirmRow = $('authConfirmRow');
  const submitBtn = $('btnAuthSubmit');
  const errBox = $('authErrorBox');
  const st = state.authStatus || {};

  if (!overlay) return;
  errBox.className = 'auth-err';
  errBox.textContent = '';
  overlay.dataset.mode = mode;

  if (mode === 'blocked_public_setup') {
    sub.textContent = '目前是透過外網網域存取，但主控電腦尚未建立管理員密碼。為了防止外人搶先註冊，請先於主控電腦本機打開 http://localhost:3000 設定管理員帳密，設完後即可在此登入！';
    form.style.display = 'none';
  } else if (mode === 'setup') {
    form.style.display = 'block';
    sub.textContent = customMsg || '初次啟用網頁管理員登入保護：請設定一組專屬帳號與密碼（外網存取將全程加密鎖定）。';
    passLabel.textContent = '設定管理員密碼（至少 4 碼）';
    confirmRow.style.display = 'block';
    submitBtn.textContent = '建立管理員並啟用登入保護';
    $('authUsername').value = st.username || 'admin';
    $('authPassword').value = '';
    $('authPasswordConfirm').value = '';
  } else {
    form.style.display = 'block';
    sub.textContent = customMsg || '請輸入管理員帳號與密碼以存取 AC RACE HUB 中控台（瀏覽器將記住登入狀態 30 天）。';
    passLabel.textContent = '管理員密碼';
    confirmRow.style.display = 'none';
    submitBtn.textContent = '登入中控台';
    $('authUsername').value = st.username || '';
    $('authPassword').value = '';
  }

  overlay.classList.add('open');
  if (form.style.display !== 'none') {
    setTimeout(() => {
      if ($('authUsername').value) $('authPassword').focus();
      else $('authUsername').focus();
    }, 50);
  }
}

function hideAuthOverlay() {
  const overlay = $('authOverlay');
  if (overlay) overlay.classList.remove('open');
}

async function checkAuthAndLock() {
  try {
    const res = await fetch('/api/auth/status');
    const st = await res.json();
    state.authStatus = st;
    const guest = Boolean(st.enforced && !st.loggedIn);
    document.body.classList.toggle('guest-mode', guest);
    updateAuthTopbarBtn();
    hideAuthOverlay();
    return true;
  } catch {
    return true;
  }
}

function reconnectUiWebSocket() {
  if (state.uiWs) {
    try { state.uiWs.close(); } catch {}
    state.uiWs = null;
  }
  connectUiWebSocket();
}

async function handleAuthFormSubmit(ev) {
  ev.preventDefault();
  const overlay = $('authOverlay');
  const mode = overlay.dataset.mode || 'login';
  const username = $('authUsername').value.trim() || 'admin';
  const password = $('authPassword').value;
  const errBox = $('authErrorBox');
  errBox.className = 'auth-err';
  errBox.textContent = '';

  try {
    if (mode === 'setup') {
      const confirmPass = $('authPasswordConfirm').value;
      if (password.length < 4) throw new Error('管理員密碼至少需要 4 個字元');
      if (password !== confirmPass) throw new Error('兩次輸入的密碼不一致');
      const res = await fetch('/api/auth/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password, enabled: true })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '設定失敗');
      state.authStatus = {
        ...(state.authStatus || {}),
        ...(data.auth || {}),
        configured: true,
        enabled: true,
        enforced: true,
        loggedIn: true,
        username: data.username || username,
        displayName: data.displayName || data.username || username
      };
      document.body.classList.remove('guest-mode');
      updateAuthTopbarBtn();
      hideAuthOverlay();
      showToast(`管理員「${state.authStatus.displayName}」已建立並登入！`);
      reconnectUiWebSocket();
      await bootAppData();
    } else {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '登入失敗');
      state.authStatus = {
        ...(state.authStatus || {}),
        ...(data.auth || {}),
        loggedIn: true,
        username: data.username || username,
        displayName: data.displayName || data.username || username
      };
      document.body.classList.remove('guest-mode');
      updateAuthTopbarBtn();
      hideAuthOverlay();
      showToast(`管理員「${state.authStatus.displayName}」已登入，全部控制功能已解鎖！`);
      reconnectUiWebSocket();
      await bootAppData();
    }
  } catch (err) {
    errBox.textContent = err.message;
    errBox.className = 'auth-err show';
  }
}

async function handleLogout() {
  try {
    await fetch('/api/auth/logout', { method: 'POST' });
    showToast('已登出管理員，切換回訪客預覽模式');
    await checkAuthAndLock();
    reconnectUiWebSocket();
    await bootAppData();
  } catch (err) {
    showToast(err.message);
  }
}

function renderAdminUsersList(authInfo) {
  const listEl = $('cfgAdminList');
  if (!listEl) return;
  const users = (authInfo && Array.isArray(authInfo.users)) ? authInfo.users : [];
  const currentUser = String((authInfo && authInfo.username) || '').toLowerCase();
  if (!users.length) {
    listEl.innerHTML = '<div class="card-meta">尚未建立任何管理員帳號。</div>';
    return;
  }
  listEl.innerHTML = users.map((u) => {
    const isSelf = currentUser && u.username.toLowerCase() === currentUser;
    const title = u.displayName && u.displayName !== u.username
      ? `${escapeHtml(u.displayName)} <span class="card-meta">(@${escapeHtml(u.username)})</span>`
      : `<strong>${escapeHtml(u.username)}</strong>`;
    return `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:rgba(255,255,255,0.03);">
        <div>
          <span style="font-weight:700;">${title}</span>
          ${isSelf ? ' <span class="badge live" style="margin-left:6px;">目前登入</span>' : ''}
        </div>
        <div style="display:flex;gap:6px;">
          <button type="button" class="btn btn-sm" data-admin-edit="${escapeHtml(u.username)}" data-admin-name="${escapeHtml(u.displayName || u.username)}">改密碼</button>
          <button type="button" class="btn btn-sm btn-danger" data-admin-del="${escapeHtml(u.username)}" ${isSelf || users.length <= 1 ? 'disabled title="無法刪除目前登入中或最後一位管理員"' : ''}>刪除</button>
        </div>
      </div>
    `;
  }).join('');

  listEl.querySelectorAll('[data-admin-edit]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if ($('cfgAuthDisplayName')) $('cfgAuthDisplayName').value = btn.dataset.adminName || '';
      $('cfgAuthUser').value = btn.dataset.adminEdit || '';
      $('cfgAuthPass').value = '';
      $('cfgAuthPass').focus();
      showToast(`已帶入「${btn.dataset.adminEdit}」，請輸入新密碼後按儲存`);
    });
  });

  listEl.querySelectorAll('[data-admin-del]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const target = btn.dataset.adminDel;
      if (!target) return;
      if (!window.confirm(`確定要刪除管理員「${target}」嗎？刪除後該帳號將立即無法登入。`)) return;
      try {
        const res = await fetch('/api/auth/users/delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: target })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || '刪除失敗');
        state.authStatus = data.auth || state.authStatus;
        renderAdminUsersList(state.authStatus);
        $('cfgAuthHint').textContent = `目前共有 ${(state.authStatus.users || []).length} 位管理員（外網 Cloudflare 永遠強制登入）。`;
        showToast(`已刪除管理員：${data.removed}`);
      } catch (err) {
        showToast(err.message);
      }
    });
  });
}

async function saveAuthToggleFromSettings() {
  const enabled = $('cfgAuthEnabled').checked;
  try {
    const res = await fetch('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toggleOnly: true, enabled })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '儲存失敗');
    state.authStatus = data.auth || state.authStatus;
    updateAuthTopbarBtn();
    showToast(enabled ? '已開啟全站（含內網）管理員登入保護' : '已關閉內網強制登入（外網 Cloudflare 仍維持強制登入）');
  } catch (err) {
    showToast(err.message);
  }
}

async function saveAuthFromSettings() {
  const displayName = ($('cfgAuthDisplayName') ? $('cfgAuthDisplayName').value : '').trim();
  const username = $('cfgAuthUser').value.trim();
  const password = $('cfgAuthPass').value;
  const enabled = $('cfgAuthEnabled').checked;
  const st = state.authStatus || {};

  try {
    if (!username) return showToast('請輸入管理員登入帳號');
    if (password.length < 4) return showToast('管理員密碼至少需要 4 個字元');

    if (!st.configured) {
      const res = await fetch('/api/auth/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, displayName, password, enabled })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '建立失敗');
      state.authStatus = data.auth || state.authStatus;
      updateAuthTopbarBtn();
      renderAdminUsersList(state.authStatus);
      $('cfgAuthDisplayName').value = '';
      $('cfgAuthUser').value = '';
      $('cfgAuthPass').value = '';
      showToast(`已建立首位管理員：${displayName || username}`);
    } else {
      const res = await fetch('/api/auth/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, displayName, password })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '儲存失敗');
      state.authStatus = data.auth || state.authStatus;
      updateAuthTopbarBtn();
      renderAdminUsersList(state.authStatus);
      $('cfgAuthHint').textContent = `目前共有 ${(state.authStatus.users || []).length} 位管理員（外網 Cloudflare 永遠強制登入）。`;
      $('cfgAuthDisplayName').value = '';
      $('cfgAuthUser').value = '';
      $('cfgAuthPass').value = '';
      showToast(data.action === 'created'
        ? `已新增管理員：${data.displayName || data.username}（帳號：${data.username}）`
        : `已更新管理員「${data.username}」的密碼與名稱`);
    }
  } catch (err) {
    showToast(err.message);
  }
}

/* ==================== Settings Modal & Launch/Kill ==================== */
async function openSettings() {
  const cfg = await api('/api/config');
  $('cfgInstallDir').value = cfg.acInstallDir || '';
  $('cfgDocsDir').value = cfg.acDocumentsDir || '';
  if ($('cfgAssettoServerDir')) $('cfgAssettoServerDir').value = cfg.assettoServerDir || '';
  $('cfgPlayerName').value = cfg.playerName || 'Driver 01';
  if (cfg.auth) {
    state.authStatus = cfg.auth;
    updateAuthTopbarBtn();
    if ($('cfgAuthDisplayName')) $('cfgAuthDisplayName').value = '';
    $('cfgAuthUser').value = '';
    $('cfgAuthPass').value = '';
    $('cfgAuthEnabled').checked = Boolean(cfg.auth.enabled || !cfg.auth.configured);
    renderAdminUsersList(cfg.auth);
    $('cfgAuthHint').textContent = cfg.auth.configured
      ? `目前共有 ${(cfg.auth.users || []).length} 位管理員（外網 Cloudflare 永遠強制登入）。`
      : '狀態：尚未設定管理員密碼！請輸入名稱、帳號與密碼建立首位管理員。';
  }
  $('settingsModal').classList.add('open');
}

async function saveSettings() {
  try {
    const res = await api('/api/config', {
      method: 'POST',
      body: JSON.stringify({
        acInstallDir: $('cfgInstallDir').value,
        acDocumentsDir: $('cfgDocsDir').value,
        assettoServerDir: $('cfgAssettoServerDir') ? $('cfgAssettoServerDir').value : '',
        playerName: $('cfgPlayerName').value
      })
    });
    $('settingsModal').classList.remove('open');
    $('trackTagFilter').innerHTML = '<option value="">全部標籤</option>';
    $('trackCountryFilter').innerHTML = '<option value="">全部地區</option>';
    $('carBrandFilter').innerHTML = '<option value="">全部品牌</option>';
    $('carClassFilter').innerHTML = '<option value="">全部級別</option>';
    await Promise.all([refreshStatus(), loadTracks(), loadCars(), loadPresets()]);
    showToast(`已儲存設定並重新掃描：${res.trackCount} 賽道、${res.carCount} 車輛`);
  } catch (err) {
    showToast(err.message);
  }
}

function showDriveTargetNotice(type, html) {
  const box = $('driveTargetNotice');
  if (!box) return;
  if (!html) {
    box.className = 'validation-box';
    box.innerHTML = '';
    return;
  }
  box.className = `validation-box show ${type === 'ok' ? 'ok' : 'err'}`;
  box.innerHTML = html;
}

async function launchSelected(force = false) {
  if (!state.selectedTrack || !state.selectedCar) {
    return showToast('請先選擇賽道與車輛！');
  }
  showDriveTargetNotice('', '');
  const targetVal = $('driveTargetRig') ? $('driveTargetRig').value : '__LOCAL__';
  const onlineRigs = (state.rigs || []).filter((r) => r.online);
  const wfxType = $('envWeatherFxType').value;
  const commonEnv = {
    trackId: state.selectedTrack.id,
    trackConfig: state.selectedTrack.config,
    trackName: state.selectedTrack.name,
    sessionMode: $('sessionMode').value,
    trackGrip: $('envTrackGrip').value,
    weather: $('envStockWeather').value || '3_clear',
    weatherFxType: wfxType !== '' ? Number(wfxType) : '',
    weatherFxController: state.presetsData && state.presetsData.weatherFx ? state.presetsData.weatherFx.controller : '',
    time: $('envTime').value || '13:00',
    timeMult: Number($('envTimeMult').value) || 1,
    ambientTemp: Number($('envAmbientTemp').value),
    roadTemp: Number($('envRoadTemp').value),
    windSpeedMin: Number($('envWindMin').value),
    windSpeedMax: Number($('envWindMax').value),
    autoDrive: $('envAutoDrive') ? $('envAutoDrive').checked : true
  };

  // Fallback to direct local /api/launch when no registered rig selected
  const targetRigs = targetVal === '__ALL__'
    ? onlineRigs
    : onlineRigs.filter((r) => r.rigId === targetVal);

  if (targetVal === '__LOCAL__' || !targetRigs.length) {
    try {
      const res = await api('/api/launch', {
        method: 'POST',
        body: JSON.stringify({
          ...commonEnv,
          carId: state.selectedCar.id,
          carName: state.selectedCar.name,
          skinId: state.selectedSkin
        })
      });
      showToast(res.simulated ? '已寫入 race.ini（模擬模式）' : '已啟動主控本機 Assetto Corsa！');
      setTimeout(refreshStatus, 1500);
    } catch (err) {
      showToast(err.message);
    }
    return;
  }

  // Dispatch single-player launch to the chosen online rig(s) via RigManager
  const assignments = targetRigs.map((r) => {
    const a = state.rigAssignments[r.rigId] || {};
    return {
      rigId: r.rigId,
      carId: state.selectedCar.id,
      skinId: state.selectedSkin || '',
      playerName: a.playerName || r.playerName || r.name,
      profileId: a.profileId || ''
    };
  });

  try {
    const targetLabel = targetRigs.length === 1 ? targetRigs[0].name : `${targetRigs.length} 台在線機台`;
    showToast(`正在派發「${targetLabel}」啟動單機遊戲...`);
    const res = await fetch('/api/rigs/launch-single', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...commonEnv,
        force: Boolean(force),
        assignments
      })
    });
    const data = await res.json();
    if (res.status === 401 && data && data.authRequired) {
      showAuthOverlay('login', '此操作需要管理員權限，請先登入管理員帳號');
      return showToast(data.error || '請先登入管理員');
    }
    if (res.status === 409 && data && data.validation) {
      const missingLines = (data.validation.results || [])
        .filter((x) => !x.ready)
        .map((x) => `<div>✕ <strong>${escapeHtml(x.rigName)}</strong>：${escapeHtml((x.missing || []).join('、'))}</div>`)
        .join('');
      const hasSyncable = (data.validation.results || []).some((x) => {
        if (!x.online) return false;
        const rig = state.rigs.find((r) => r.rigId === x.rigId);
        return !(rig && rig.isLocal) && (x.hasTrack === false || x.hasCar === false);
      });
      showDriveTargetNotice(
        'err',
        `<strong>⚠ 目標機台缺少所選賽道或車輛，已阻止啟動：</strong><div style="margin-top:6px;">${missingLines}</div>` +
        `<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px;">` +
        (hasSyncable ? '<button type="button" class="btn btn-sm btn-gold" id="btnDriveSyncAndLaunch">⚡ 一鍵從主控同步補齊並啟動</button>' : '') +
        '<button type="button" class="btn btn-sm" id="btnDriveForceLaunch">忽略檢查強制啟動</button>' +
        '</div>'
      );
      const box = $('driveTargetNotice');
      if (box) box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      const syncBtn = $('btnDriveSyncAndLaunch');
      if (syncBtn) {
        syncBtn.addEventListener('click', async () => {
          syncBtn.disabled = true;
          syncBtn.textContent = '正在同步模組到目標機台（可能需要數十秒）...';
          try {
            const syncRes = await api('/api/mods/sync-missing', {
              method: 'POST',
              body: JSON.stringify({
                trackId: state.selectedTrack.id,
                trackConfig: state.selectedTrack.config || '',
                assignments
              })
            });
            if (syncRes.ok) {
              showToast('缺件已同步補齊，立即為機台啟動遊戲！');
              await launchSelected(false);
            } else {
              showToast('部分模組同步未完成，請查看機台狀態');
              syncBtn.disabled = false;
              syncBtn.textContent = '⚡ 一鍵從主控同步補齊並啟動';
            }
          } catch (e) {
            showToast(`同步失敗：${e.message}`);
            syncBtn.disabled = false;
            syncBtn.textContent = '⚡ 一鍵從主控同步補齊並啟動';
          }
        });
      }
      const forceBtn = $('btnDriveForceLaunch');
      if (forceBtn) forceBtn.addEventListener('click', () => launchSelected(true));
      return showToast('目標機台缺少賽道或車輛模組，可點一鍵同步補齊');
    }
    if (!res.ok) throw new Error(data.error || '啟動失敗');
    const okCount = (data.results || []).filter((r) => r.ok).length;
    const total = (data.results || []).length;
    showDriveTargetNotice('ok', `✓ 已成功啟動 <strong>${escapeHtml(targetLabel)}</strong>（${okCount} / ${total} 成功）`);
    showToast(`✓ 已啟動「${targetLabel}」單機駕駛（${okCount} / ${total}）`);
    setTimeout(refreshStatus, 1500);
  } catch (err) {
    showToast(`啟動失敗：${err.message}`);
  }
}

async function killRunningGame() {
  const targetVal = $('driveTargetRig') ? $('driveTargetRig').value : '__LOCAL__';
  const onlineRigs = (state.rigs || []).filter((r) => r.online);
  try {
    if (targetVal === '__ALL__' && onlineRigs.length) {
      await api('/api/rigs/kill', { method: 'POST', body: JSON.stringify({ all: true }) });
      showToast(`已送出強制關閉指令給全部 ${onlineRigs.length} 台在線機台`);
    } else if (targetVal !== '__LOCAL__' && onlineRigs.some((r) => r.rigId === targetVal)) {
      const target = onlineRigs.find((r) => r.rigId === targetVal);
      await api('/api/rigs/kill', { method: 'POST', body: JSON.stringify({ rigIds: [targetVal] }) });
      showToast(`已送出強制關閉指令給「${target ? target.name : targetVal}」`);
    } else {
      await api('/api/kill', { method: 'POST' });
      showToast('已送出強制關閉指令');
    }
    setTimeout(refreshStatus, 1000);
  } catch (err) {
    showToast(err.message);
  }
}

async function rescanAssets() {
  try {
    const res = await api('/api/rescan', { method: 'POST' });
    await Promise.all([refreshStatus(), loadTracks(), loadCars()]);
    showToast(`重新掃描完成：${res.trackCount} 賽道、${res.carCount} 車輛`);
  } catch (err) {
    showToast(err.message);
  }
}

function bindEvents() {
  // Tabs & Stage 4 Home Mode Switcher
  $('mainNav').querySelectorAll('.nav-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });
  document.querySelectorAll('.mode-card[data-hero-tab]').forEach((card) => {
    card.addEventListener('click', () => switchTab(card.dataset.heroTab));
  });

  // Stage 4: Floating Race Control Panel events
  $('btnFloatingToggle').addEventListener('click', () => {
    const p = $('floatingRc');
    const collapsed = p.classList.toggle('collapsed');
    $('btnFloatingToggle').textContent = collapsed ? '展開' : '收合';
  });
  $('btnFloatingGoRace').addEventListener('click', () => {
    const raceRunning = Boolean(state.raceState && state.raceState.running);
    switchTab(raceRunning ? 'race' : 'drive');
  });
  $('btnFloatingStartLights').addEventListener('click', () => {
    const waitTime = Number($('rcQuickLightsSec') ? $('rcQuickLightsSec').value : 10) || 10;
    sendRaceCommand({ action: 'start_race_lights', waitTime });
  });
  $('btnFloatingPit').addEventListener('click', () => {
    const carId = $('floatingCarSelect').value;
    if (carId === '') return showToast('目前沒有可傳回 Pit 的在線車輛');
    sendRaceCommand({ action: 'pit', carId: Number(carId) });
  });
  $('btnFloatingNext').addEventListener('click', () => sendRaceCommand({ action: 'next_session' }));
  $('btnFloatingRestart').addEventListener('click', () => sendRaceCommand({ action: 'restart_session' }));
  if ($('btnFloatingRelaunchSingle')) {
    $('btnFloatingRelaunchSingle').addEventListener('click', () => {
      const rigId = $('floatingRigSelect').value;
      if (!rigId) return showToast('請先選擇機台');
      relaunchRigSingle(rigId);
    });
  }
  if ($('btnFloatingAdd15m')) {
    $('btnFloatingAdd15m').addEventListener('click', () => {
      const rigId = $('floatingRigSelect').value;
      if (!rigId) return showToast('請先選擇機台');
      sendRigTimer(rigId, { action: 'add', addMinutes: 15 });
      showToast('已為機台加時 +15 分鐘！');
    });
  }
  $('btnFloatingKillRig').addEventListener('click', async () => {
    const rigId = $('floatingRigSelect').value;
    if (!rigId) return showToast('請先選擇機台');
    try {
      await api('/api/rigs/kill', { method: 'POST', body: JSON.stringify({ rigIds: [rigId] }) });
      showToast(`已送出強制關閉指令給 ${rigId}`);
    } catch (err) {
      showToast(err.message);
    }
  });
  $('btnFloatingStopAll').addEventListener('click', async () => {
    const raceRunning = Boolean(state.raceState && state.raceState.running);
    if (raceRunning) {
      if (!window.confirm('確定要停止賽事伺服器並強制關閉所有線上機台的遊戲嗎？')) return;
      stopRaceServer(true);
    } else {
      if (!window.confirm('確定要強制關閉所有線上機台的單機遊戲嗎？')) return;
      try {
        await api('/api/rigs/kill', { method: 'POST', body: JSON.stringify({ all: true }) });
        showToast('已送出全體強制關閉遊戲指令');
      } catch (err) {
        showToast(err.message);
      }
    }
  });

  // Single-Player Quick Control Bar events
  if ($('driveCtrlRigSelect')) {
    $('driveCtrlRigSelect').addEventListener('change', (e) => {
      if ($('driveTargetRig')) $('driveTargetRig').value = e.target.value;
      syncSingleCtrlPanel();
    });
  }
  if ($('driveTargetRig')) {
    $('driveTargetRig').addEventListener('change', (e) => {
      if ($('driveCtrlRigSelect')) $('driveCtrlRigSelect').value = e.target.value;
      syncSingleCtrlPanel();
    });
  }
  if ($('driveCtrlPlayerName')) {
    $('driveCtrlPlayerName').addEventListener('input', (e) => {
      const { rig } = getSelectedSingleCtrlRig();
      if (rig) state.rigAssignments[rig.rigId] = { ...(state.rigAssignments[rig.rigId] || {}), playerName: e.target.value };
    });
    $('driveCtrlPlayerName').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        const { rig } = getSelectedSingleCtrlRig();
        if (rig) renameRigPlayer(rig.rigId, e.target.value);
      }
    });
  }
  if ($('btnDriveCtrlRename')) {
    $('btnDriveCtrlRename').addEventListener('click', () => {
      const { rig } = getSelectedSingleCtrlRig();
      if (!rig) return showToast('請先選擇單一在線機台');
      renameRigPlayer(rig.rigId, $('driveCtrlPlayerName').value);
    });
  }
  if ($('driveCtrlProfile')) {
    $('driveCtrlProfile').addEventListener('change', (e) => {
      const { mode, rig } = getSelectedSingleCtrlRig();
      if (mode === 'single' && rig) {
        state.rigAssignments[rig.rigId] = { ...(state.rigAssignments[rig.rigId] || {}), profileId: e.target.value };
      }
    });
  }
  if ($('btnDriveCtrlApplyProfile')) {
    $('btnDriveCtrlApplyProfile').addEventListener('click', () => {
      const profId = $('driveCtrlProfile').value;
      const { mode, rig } = getSelectedSingleCtrlRig();
      if (mode === 'all') applyProfileToRigs([], profId, true);
      else if (rig) applyProfileToRigs([rig.rigId], profId, false);
      else showToast('目前尚無連線機台');
    });
  }
  document.querySelectorAll('[data-dctrl-min]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const { mode, rig } = getSelectedSingleCtrlRig();
      const mins = Number(btn.dataset.dctrlMin) || 30;
      const autoKill = Boolean($('driveCtrlAutoKill') && $('driveCtrlAutoKill').checked);
      if (mode === 'all') {
        (state.rigs || []).filter((r) => r.online).forEach((r) => sendRigTimer(r.rigId, { action: 'start', minutes: mins, autoKill }));
        showToast(`已為全部在線機台開啟 ${mins} 分鐘倒數！`);
      } else if (rig) {
        sendRigTimer(rig.rigId, { action: 'start', minutes: mins, autoKill });
        showToast(`已為「${rig.name}」開啟 ${mins} 分鐘計時`);
      }
    });
  });
  if ($('btnDriveCtrlUnlimited')) {
    $('btnDriveCtrlUnlimited').addEventListener('click', () => {
      const { mode, rig } = getSelectedSingleCtrlRig();
      if (mode === 'all') {
        (state.rigs || []).filter((r) => r.online).forEach((r) => sendRigTimer(r.rigId, { action: 'unlimited' }));
        showToast('已為全部在線機台開啟 ∞ 無限時間計時！');
      } else if (rig) {
        sendRigTimer(rig.rigId, { action: 'unlimited' });
        showToast(`已為「${rig.name}」開啟 ∞ 無限時間計時`);
      }
    });
  }
  if ($('btnDriveCtrlAdd15')) {
    $('btnDriveCtrlAdd15').addEventListener('click', () => {
      const { mode, rig } = getSelectedSingleCtrlRig();
      if (mode === 'all') {
        (state.rigs || []).filter((r) => r.online).forEach((r) => sendRigTimer(r.rigId, { action: 'add', addMinutes: 15 }));
        showToast('已為全部在線機台加時 +15 分鐘！');
      } else if (rig) {
        sendRigTimer(rig.rigId, { action: 'add', addMinutes: 15 });
        showToast(`已為「${rig.name}」加時 +15 分鐘`);
      }
    });
  }
  if ($('btnDriveCtrlPause')) {
    $('btnDriveCtrlPause').addEventListener('click', () => {
      const { rig } = getSelectedSingleCtrlRig();
      if (!rig || !rig.timer || !rig.timer.active) return;
      sendRigTimer(rig.rigId, { action: rig.timer.paused ? 'resume' : 'pause' });
    });
  }
  if ($('btnDriveCtrlClearTimer')) {
    $('btnDriveCtrlClearTimer').addEventListener('click', () => {
      const { rig } = getSelectedSingleCtrlRig();
      if (rig) sendRigTimer(rig.rigId, { action: 'clear' });
    });
  }
  if ($('driveCtrlAutoKill')) {
    $('driveCtrlAutoKill').addEventListener('change', (e) => {
      const { rig } = getSelectedSingleCtrlRig();
      if (rig) sendRigTimer(rig.rigId, { action: 'toggle_autokill', autoKill: e.target.checked });
    });
  }
  if ($('btnDriveCtrlRelaunch')) {
    $('btnDriveCtrlRelaunch').addEventListener('click', () => {
      const { mode, rig } = getSelectedSingleCtrlRig();
      if (state.selectedTrack && state.selectedCar) {
        launchSelected(false);
      } else if (mode === 'single' && rig) {
        relaunchRigSingle(rig.rigId);
      } else {
        showToast('請先於下方挑選賽道與車輛！');
      }
    });
  }
  if ($('btnDriveCtrlKill')) {
    $('btnDriveCtrlKill').addEventListener('click', killRunningGame);
  }

  // Stage 4: CSP Advanced Tweaks events
  document.querySelectorAll('[data-csp-preset]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const res = await api('/api/csp/preset', {
          method: 'POST',
          body: JSON.stringify({ presetId: btn.dataset.cspPreset })
        });
        state.cspData = res.state;
        renderCspUi(res.state);
        showToast(`已套用 CSP 預設：${res.label}`);
      } catch (err) {
        showToast(err.message);
      }
    });
  });
  $('btnRefreshCsp').addEventListener('click', loadCspSettings);
  $('btnLoadCspRaw').addEventListener('click', loadCspRawFile);
  $('cspRawFileSelect').addEventListener('change', loadCspRawFile);
  $('btnSaveCspRaw').addEventListener('click', async () => {
    const file = $('cspRawFileSelect').value;
    if (!file) return;
    try {
      const res = await api('/api/csp/raw', {
        method: 'POST',
        body: JSON.stringify({ file, text: $('cspRawUserText').value, reset: false })
      });
      state.cspData = res.state;
      renderCspUi(res.state);
      showToast(`已儲存 CSP 覆寫檔：${file}`);
    } catch (err) {
      showToast(err.message);
    }
  });
  $('btnResetCspRaw').addEventListener('click', async () => {
    const file = $('cspRawFileSelect').value;
    if (!file) return;
    if (!window.confirm(`確定要刪除 ${file} 的自訂覆寫並還原 CSP 預設值嗎？`)) return;
    try {
      const res = await api('/api/csp/raw', {
        method: 'POST',
        body: JSON.stringify({ file, reset: true })
      });
      state.cspData = res.state;
      renderCspUi(res.state);
      await loadCspRawFile();
      showToast(`已還原 ${file} 為預設值`);
    } catch (err) {
      showToast(err.message);
    }
  });

  // Drive filters
  let timer;
  const debounce = (fn) => () => { clearTimeout(timer); timer = setTimeout(fn, 180); };
  $('trackSearch').addEventListener('input', debounce(loadTracks));
  $('trackTagFilter').addEventListener('change', loadTracks);
  $('trackCountryFilter').addEventListener('change', loadTracks);
  $('carSearch').addEventListener('input', debounce(loadCars));
  $('carBrandFilter').addEventListener('change', loadCars);
  $('carClassFilter').addEventListener('change', loadCars);
  $('skinSelect').addEventListener('change', (e) => {
    state.selectedSkin = e.target.value;
    updateDock();
  });

  // Time quick chips
  document.querySelectorAll('.chip[data-time]').forEach((chip) => {
    chip.addEventListener('click', () => {
      $('envTime').value = chip.dataset.time;
    });
  });

  // Presets & Settings
  $('vidResQuick').addEventListener('change', (e) => {
    const parts = e.target.value.split('x');
    if (parts.length === 2) {
      $('vidWidth').value = parts[0];
      $('vidHeight').value = parts[1];
    }
  });
  [
    ['ctlFfGain', 'ctlFfGainVal'],
    ['ctlMinFf', 'ctlMinFfVal'],
    ['ctlCurbs', 'ctlCurbsVal'],
    ['ctlRoad', 'ctlRoadVal'],
    ['ctlSlips', 'ctlSlipsVal'],
    ['ctlAbs', 'ctlAbsVal']
  ].forEach(([s, v]) => {
    $(s).addEventListener('input', () => {
      $(v).textContent = `${Math.round(Number($(s).value) * 100)}%`;
    });
  });

  $('btnSaveVideo').addEventListener('click', saveVideoSettings);
  $('btnSaveControls').addEventListener('click', saveControlsSettings);
  $('btnSaveAssists').addEventListener('click', saveAssistsSettings);
  $('btnSaveWeatherFx').addEventListener('click', saveWeatherFxSettings);

  $('btnApplyVideoPreset').addEventListener('click', () => handlePresetApply('video', 'videoPresetSelect'));
  $('btnSaveVideoPreset').addEventListener('click', () => handlePresetSave('video'));
  $('btnDelVideoPreset').addEventListener('click', () => handlePresetDelete('video', 'videoPresetSelect'));

  $('btnApplyControlsPreset').addEventListener('click', () => handlePresetApply('controls', 'controlsPresetSelect'));
  $('btnSaveControlsPreset').addEventListener('click', () => handlePresetSave('controls'));
  $('btnDelControlsPreset').addEventListener('click', () => handlePresetDelete('controls', 'controlsPresetSelect'));

  $('btnApplyAssistsPreset').addEventListener('click', () => handlePresetApply('assists', 'assistsPresetSelect'));
  $('btnSaveAssistsPreset').addEventListener('click', () => handlePresetSave('assists'));
  $('btnDelAssistsPreset').addEventListener('click', () => handlePresetDelete('assists', 'assistsPresetSelect'));

  // Mod installer dropzone
  const dz = $('modDropzone');
  const fi = $('modFileInput');
  dz.addEventListener('click', () => fi.click());
  fi.addEventListener('change', (e) => {
    handleModFiles(e.target.files);
    fi.value = '';
  });
  dz.addEventListener('dragover', (e) => {
    e.preventDefault();
    dz.classList.add('dragover');
  });
  dz.addEventListener('dragleave', () => dz.classList.remove('dragover'));
  dz.addEventListener('drop', (e) => {
    e.preventDefault();
    dz.classList.remove('dragover');
    handleModFiles(e.dataTransfer.files);
  });

  $('modSearch').addEventListener('input', debounce(renderModsList));
  $('modTypeFilter').addEventListener('change', renderModsList);
  $('modStatusFilter').addEventListener('change', renderModsList);
  $('btnRefreshMods').addEventListener('click', loadMods);
  if ($('btnModUnifyMissing')) $('btnModUnifyMissing').addEventListener('click', () => unifyAllMods('missing'));
  if ($('btnModUnifyOverwrite')) $('btnModUnifyOverwrite').addEventListener('click', () => unifyAllMods('overwrite_mods'));

  // Replays
  $('replaySearch').addEventListener('input', debounce(renderReplays));
  $('replayScopeFilter').addEventListener('change', renderReplays);
  $('btnRefreshReplays').addEventListener('click', loadReplays);

  // Multi-Rig events
  $('rigLaunchMode').addEventListener('change', (e) => {
    $('rigMpFields').style.display = e.target.value === 'multiplayer' ? 'grid' : 'none';
  });
  $('rigTrackSearch').addEventListener('input', debounce(populateRigTrackSelect));
  $('btnUseDriveTrack').addEventListener('click', () => {
    if (!state.selectedTrack) return showToast('單機分頁尚未選擇賽道');
    $('rigTrackSearch').value = '';
    populateRigTrackSelect();
    $('rigTrackSelect').value = state.selectedTrack.key;
    showToast(`已帶入賽道：${state.selectedTrack.name}`);
  });
  $('btnSelectAllRigs').addEventListener('click', () => {
    state.rigs.filter((r) => r.online).forEach((r) => state.selectedRigIds.add(r.rigId));
    renderRigs();
    renderRaceRigs();
  });
  $('btnApplyCarToAllRigs').addEventListener('click', () => {
    if (!state.selectedCar) return showToast('請先在「單機駕駛」頁選擇一台車輛');
    state.rigs.forEach((r) => {
      state.rigAssignments[r.rigId] = {
        ...(state.rigAssignments[r.rigId] || {}),
        carId: state.selectedCar.id,
        skinId: state.selectedSkin || state.selectedCar.defaultSkin || ''
      };
    });
    renderRigs();
    renderRaceRigs();
    showToast(`已為全部機台套用：${state.selectedCar.name}`);
  });
  $('btnValidateRigs').addEventListener('click', validateSelectedRigs);
  $('btnDispatchRigs').addEventListener('click', dispatchSelectedRigs);
  $('btnKillSelectedRigs').addEventListener('click', async () => {
    const ids = [...state.selectedRigIds];
    if (!ids.length) return showToast('請先勾選機台');
    try {
      await api('/api/rigs/kill', { method: 'POST', body: JSON.stringify({ rigIds: ids }) });
      showToast(`已送出強制關閉給 ${ids.length} 台機台`);
    } catch (err) {
      showToast(err.message);
    }
  });
  $('btnUpdateAllRigs').addEventListener('click', async () => {
    if (!window.confirm('確定要通知所有在線遠端分機執行 git pull 更新並自動重啟嗎？')) return;
    try {
      showToast('正在通知全部在線分機遠端更新...');
      const res = await api('/api/rigs/update', { method: 'POST', body: JSON.stringify({ all: true }) });
      const okCount = (res.results || []).filter((r) => r.ok).length;
      const total = (res.results || []).length;
      showToast(`遠端更新完成：${okCount} / ${total} 台分機成功，數秒內自動重連！`);
    } catch (err) {
      showToast(err.message);
    }
  });
  $('btnKillAllRigs').addEventListener('click', async () => {
    try {
      await api('/api/rigs/kill', { method: 'POST', body: JSON.stringify({ all: true }) });
      showToast('已送出全體強制關閉指令');
    } catch (err) {
      showToast(err.message);
    }
  });

  // Stage 3: Race Control events
  $('rcTrackSearch').addEventListener('input', debounce(populateRaceTrackSelect));
  $('rcCarSearch').addEventListener('input', debounce(populateRaceCarSelect));
  $('btnRcPoolAdd').addEventListener('click', () => {
    const carId = $('rcCarSelect').value;
    const slots = Number($('rcCarSlots').value) || 4;
    addCarToRacePool(carId, slots);
  });
  $('btnRcPoolAddSingle').addEventListener('click', () => {
    if (!state.selectedCar) return showToast('請先在「單機駕駛」頁選擇一台車輛');
    const slots = Number($('rcCarSlots').value) || 4;
    addCarToRacePool(state.selectedCar.id, slots, state.selectedSkin || state.selectedCar.defaultSkin || '');
  });
  $('btnRcPoolClear').addEventListener('click', () => {
    state.raceCarPool = [];
    renderRaceCarPool();
    renderRaceRigs();
    updateRaceShareLinks();
    showToast('已清空伺服器允許車輛清單');
  });
  $('rcServerIp').addEventListener('change', () => {
    if ($('rcShareHost')) $('rcShareHost').value = $('rcServerIp').value;
    updateRaceShareLinks();
  });
  ['rcShareHost', 'rcHttpPort', 'rcUdpPort', 'rcServerName', 'rcPassword', 'rcTrackSelect'].forEach((id) => {
    const el = $(id);
    if (el) el.addEventListener('input', updateRaceShareLinks);
    if (el) el.addEventListener('change', updateRaceShareLinks);
  });
  $('btnCopyShareUrl').addEventListener('click', () => {
    const info = buildRaceShareData();
    copyTextSafe(info.cmWebUrl, '已複製 Content Manager 分享連結！');
  });
  $('btnCopyDirectUrl').addEventListener('click', () => {
    const info = buildRaceShareData();
    copyTextSafe(info.cmDirectUrl, '已複製 acmanager:// 直連連結！');
  });
  $('btnCopyInviteText').addEventListener('click', () => {
    const info = buildRaceShareData();
    copyTextSafe(info.inviteText, '已複製完整房間邀請訊息（可直接貼到 Line / Discord）！');
  });
  $('btnRaceStartOnly').addEventListener('click', () => startRaceServer(false));
  $('btnRaceStartAndJoin').addEventListener('click', () => startRaceServer(true));
  $('btnRaceStop').addEventListener('click', () => stopRaceServer(false));
  $('btnRaceStopAndKill').addEventListener('click', () => stopRaceServer(true));
  $('btnRcSelectAllOnline').addEventListener('click', () => {
    state.rigs.filter((r) => r.online).forEach((r) => state.selectedRigIds.add(r.rigId));
    renderRigs();
    renderRaceRigs();
  });
  $('btnRcClearSelected').addEventListener('click', () => {
    state.selectedRigIds.clear();
    renderRigs();
    renderRaceRigs();
  });
  $('btnRcApplySingleCar').addEventListener('click', () => {
    if (!state.selectedCar) return showToast('請先在「單機駕駛」頁選擇一台車輛');
    const raceRunning = Boolean(state.raceState && state.raceState.running);
    const allowedIds = getActiveAllowedCarIds();
    if (raceRunning && allowedIds.length && !allowedIds.includes(state.selectedCar.id)) {
      return showToast(`目前房間不支援「${state.selectedCar.name}」，請只選房間清單內的車輛或重開房間加入該車`);
    }
    if (!raceRunning && !state.raceCarPool.some((c) => c.carId === state.selectedCar.id)) {
      addCarToRacePool(state.selectedCar.id, Number($('rcCarSlots').value) || 4, state.selectedSkin || state.selectedCar.defaultSkin || '');
    }
    state.rigs.forEach((r) => {
      state.rigAssignments[r.rigId] = {
        ...(state.rigAssignments[r.rigId] || {}),
        carId: state.selectedCar.id,
        skinId: state.selectedSkin || state.selectedCar.defaultSkin || ''
      };
    });
    renderRigs();
    renderRaceRigs();
    showToast(`已為全部機台套用：${state.selectedCar.name}`);
  });
  $('btnRcJoinSelected').addEventListener('click', () => {
    const ids = [...state.selectedRigIds].filter((id) => state.rigs.some((r) => r.rigId === id && r.online));
    if (!ids.length) return showToast('請先勾選至少一台在線機台');
    joinRigToRace(ids);
  });
  $('btnRcStartLights').addEventListener('click', () => {
    const waitTime = Number($('rcQuickLightsSec') ? $('rcQuickLightsSec').value : 10) || 10;
    sendRaceCommand({ action: 'start_race_lights', waitTime });
  });
  $('btnRcNextSession').addEventListener('click', () => sendRaceCommand({ action: 'next_session' }));
  $('btnRcRestartSession').addEventListener('click', () => sendRaceCommand({ action: 'restart_session' }));
  $('btnRcSetTime').addEventListener('click', () => sendRaceCommand({ action: 'set_time', time: $('rcLiveTime').value }));
  document.querySelectorAll('.chip[data-rc-time]').forEach((chip) => {
    chip.addEventListener('click', () => {
      $('rcLiveTime').value = chip.dataset.rcTime;
      sendRaceCommand({ action: 'set_time', time: chip.dataset.rcTime });
    });
  });
  $('btnRcSetWeather').addEventListener('click', () => sendRaceCommand({ action: 'set_weather', weather: $('rcLiveWeather').value }));
  $('btnRcBroadcast').addEventListener('click', () => {
    const msg = $('rcBroadcastMsg').value.trim();
    if (!msg) return showToast('請輸入廣播內容');
    sendRaceCommand({ action: 'broadcast', message: msg });
    $('rcBroadcastMsg').value = '';
  });
  $('btnRcRawSend').addEventListener('click', () => {
    const cmd = $('rcRawCmd').value.trim();
    if (!cmd) return showToast('請輸入指令');
    sendRaceCommand({ action: 'raw', command: cmd });
    $('rcRawCmd').value = '';
  });

  // Historical Lap Records & Race Results events
  if ($('btnRefreshRecords')) $('btnRefreshRecords').addEventListener('click', loadRecords);
  if ($('btnExportLapsCsv')) {
    $('btnExportLapsCsv').addEventListener('click', () => {
      const qs = new URLSearchParams({
        type: 'laps',
        trackKey: $('recTrackFilter') ? $('recTrackFilter').value : '',
        carId: $('recCarFilter') ? $('recCarFilter').value : ''
      });
      window.location.href = `/api/records/export?${qs.toString()}`;
    });
  }
  if ($('recLapSearch')) $('recLapSearch').addEventListener('input', debounce(loadLapRecords));
  if ($('recTrackFilter')) $('recTrackFilter').addEventListener('change', loadLapRecords);
  if ($('recCarFilter')) $('recCarFilter').addEventListener('change', loadLapRecords);
  if ($('btnSaveCurrentRaceResult')) $('btnSaveCurrentRaceResult').addEventListener('click', saveCurrentRaceResult);

  // Batch preset / difficulty profile sync buttons
  if ($('btnApplyProfileToAllRigs')) {
    $('btnApplyProfileToAllRigs').addEventListener('click', () => {
      const profId = $('rigAllProfileSelect') ? $('rigAllProfileSelect').value : '';
      applyProfileToRigs([], profId, true);
    });
  }
  if ($('btnSyncVideoToRigs')) $('btnSyncVideoToRigs').addEventListener('click', () => syncPresetToAllRigs('video'));
  if ($('btnSyncControlsToRigs')) $('btnSyncControlsToRigs').addEventListener('click', () => syncPresetToAllRigs('controls'));
  if ($('btnSyncAssistsToRigs')) $('btnSyncAssistsToRigs').addEventListener('click', () => syncPresetToAllRigs('assists'));

  // Global actions
  $('btnSettings').addEventListener('click', openSettings);
  $('btnCloseSettings').addEventListener('click', () => $('settingsModal').classList.remove('open'));
  $('btnSaveSettings').addEventListener('click', saveSettings);
  $('btnSaveAuth').addEventListener('click', saveAuthFromSettings);
  if ($('btnSaveAuthToggle')) $('btnSaveAuthToggle').addEventListener('click', saveAuthToggleFromSettings);
  $('authForm').addEventListener('submit', handleAuthFormSubmit);
  const openAdminLogin = () => {
    const st = state.authStatus || {};
    if (!st.configured) {
      if (st.canSetupHere) showAuthOverlay('setup');
      else showAuthOverlay('blocked_public_setup');
    } else {
      showAuthOverlay('login');
    }
  };
  $('btnAuthAction').addEventListener('click', () => {
    const st = state.authStatus || {};
    if (!st.configured && !isGuestMode()) {
      openSettings();
    } else if (st.loggedIn) {
      if (window.confirm('確定要登出管理員並切換回訪客預覽模式嗎？')) handleLogout();
    } else {
      openAdminLogin();
    }
  });
  if ($('btnDockGuestLogin')) {
    $('btnDockGuestLogin').addEventListener('click', openAdminLogin);
  }
  if ($('btnAuthCancel')) {
    $('btnAuthCancel').addEventListener('click', hideAuthOverlay);
  }
  if ($('authOverlay')) {
    $('authOverlay').addEventListener('click', (e) => {
      if (e.target === $('authOverlay')) hideAuthOverlay();
    });
  }
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') hideAuthOverlay();
  });
  $('btnRescan').addEventListener('click', rescanAssets);
  $('btnLaunch').addEventListener('click', () => launchSelected(false));
  $('btnKill').addEventListener('click', killRunningGame);
}

/* ==================== Historical Lap Records & Race Results ==================== */
function formatIsoShort(iso) {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  } catch {
    return String(iso).slice(0, 16);
  }
}

async function loadLapRecords() {
  try {
    const qs = new URLSearchParams();
    const trackKey = $('recTrackFilter') ? $('recTrackFilter').value : '';
    const carId = $('recCarFilter') ? $('recCarFilter').value : '';
    const search = $('recLapSearch') ? $('recLapSearch').value.trim() : '';
    if (trackKey) qs.set('trackKey', trackKey);
    if (carId) qs.set('carId', carId);
    if (search) qs.set('search', search);
    const data = await api(`/api/records/laps?${qs.toString()}`);
    state.recordsLaps = data;

    const trackSel = $('recTrackFilter');
    if (trackSel && Array.isArray(data.tracks)) {
      const prev = trackSel.value;
      trackSel.innerHTML = '<option value="">全部賽道</option>' +
        data.tracks.map((t) => `<option value="${escapeHtml(t.key)}">${escapeHtml(t.name)}</option>`).join('');
      if (prev && data.tracks.some((t) => t.key === prev)) trackSel.value = prev;
    }
    const carSel = $('recCarFilter');
    if (carSel && Array.isArray(data.cars)) {
      const prev = carSel.value;
      carSel.innerHTML = '<option value="">全部車輛</option>' +
        data.cars.map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)}</option>`).join('');
      if (prev && data.cars.some((c) => c.id === prev)) carSel.value = prev;
    }
    renderLapRecords();
  } catch (err) {
    showToast(`讀取最速圈榜失敗：${err.message}`);
  }
}

function renderLapRecords() {
  const tbody = $('recLapsBody');
  if (!tbody) return;
  const laps = (state.recordsLaps && state.recordsLaps.laps) || [];
  if (!laps.length) {
    tbody.innerHTML = '<tr><td colspan="8" style="color:var(--muted);text-align:center;padding:18px;">尚無有效單圈紀錄（多人房間跑完有效無切彎圈數後將自動寫入）</td></tr>';
    return;
  }
  const guest = isGuestMode();
  tbody.innerHTML = laps.map((l) => `
    <tr>
      <td><strong>P${l.rank}</strong></td>
      <td><strong>${escapeHtml(l.driverName)}</strong></td>
      <td>${escapeHtml(l.trackName || l.trackKey)}</td>
      <td>${escapeHtml(l.carName || l.carId)}</td>
      <td style="font-family:var(--font-mono);font-weight:700;color:var(--gold);">${escapeHtml(l.lapTimeFormatted)}</td>
      <td>${escapeHtml(l.sessionTypeName || 'Practice')}</td>
      <td style="font-size:12px;color:var(--muted);">${escapeHtml(formatIsoShort(l.recordedAt))}</td>
      <td class="admin-only">
        ${guest ? '' : `<button class="btn btn-sm btn-danger" data-rec-del-lap="${escapeHtml(l.id)}">刪除</button>`}
      </td>
    </tr>
  `).join('');

  tbody.querySelectorAll('[data-rec-del-lap]').forEach((btn) => {
    btn.addEventListener('click', () => deleteRecordItem('lap', btn.dataset.recDelLap));
  });
}

function buildRaceResultShareText(race) {
  const lines = [
    `🏁 ${race.serverName || 'AC RACE HUB'} 比賽成績單`,
    `📍 賽道：${race.trackName || race.trackKey}（${race.sessionName || race.sessionTypeName || 'Race'}）`,
    `🕒 時間：${formatIsoShort(race.finishedAt)}`,
    '--------------------'
  ];
  (race.entries || []).forEach((e) => {
    const medal = e.position === 1 ? '🥇' : (e.position === 2 ? '🥈' : (e.position === 3 ? '🥉' : `P${e.position}`));
    lines.push(`${medal} ${e.driverName}｜${e.carName || e.carModel}｜${e.laps} 圈｜最快 ${e.bestLapFormatted || '--:--.---'}`);
  });
  return lines.join('\n');
}

async function loadRaceResults() {
  try {
    const data = await api('/api/records/races');
    state.recordsRaces = data;
    renderRaceResults();
  } catch (err) {
    showToast(`讀取比賽成績單失敗：${err.message}`);
  }
}

function renderRaceResults() {
  const wrap = $('recRacesList');
  const countEl = $('recRacesCount');
  if (!wrap) return;
  const races = (state.recordsRaces && state.recordsRaces.races) || [];
  if (countEl) countEl.textContent = `共 ${races.length} 場`;
  if (!races.length) {
    wrap.innerHTML = '<div class="card-meta" style="padding:12px;">尚無歷史比賽成績單，正賽結束、切換賽段、停服或點「封存本場成績單」皆會自動留存。</div>';
    return;
  }
  const guest = isGuestMode();
  wrap.innerHTML = races.map((r) => `
    <div class="race-result-card">
      <div class="race-result-head">
        <div>
          <strong style="font-size:16px;">${escapeHtml(r.trackName || r.trackKey)}</strong>
          <span class="tag" style="margin-left:6px;">${escapeHtml(r.sessionName || r.sessionTypeName || 'Race')}</span>
          <div class="card-meta">${escapeHtml(r.serverName || '')} · ${escapeHtml(formatIsoShort(r.finishedAt))} · 共 ${(r.entries || []).length} 位車手</div>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          <button type="button" class="btn btn-sm" data-rec-copy-race="${escapeHtml(r.id)}">📋 複製 Line 成績單</button>
          <a class="btn btn-sm btn-ok" href="/api/records/export?type=race&id=${encodeURIComponent(r.id)}">⬇ 匯出 CSV</a>
          ${guest ? '' : `<button type="button" class="btn btn-sm btn-danger admin-only" data-rec-del-race="${escapeHtml(r.id)}">刪除</button>`}
        </div>
      </div>
      <div class="timing-table-wrap">
        <table class="timing-table" style="min-width:520px;">
          <thead>
            <tr><th>名次</th><th>車手</th><th>車款</th><th>圈數</th><th>最快單圈</th></tr>
          </thead>
          <tbody>
            ${(r.entries || []).map((e) => `
              <tr>
                <td><strong>P${e.position}</strong></td>
                <td><strong>${escapeHtml(e.driverName)}</strong></td>
                <td>${escapeHtml(e.carName || e.carModel)}</td>
                <td>${e.laps}</td>
                <td style="font-family:var(--font-mono);color:var(--gold);">${escapeHtml(e.bestLapFormatted || '--:--.---')}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </div>
  `).join('');

  wrap.querySelectorAll('[data-rec-copy-race]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const race = races.find((x) => x.id === btn.dataset.recCopyRace);
      if (race) copyTextSafe(buildRaceResultShareText(race), '已複製比賽成績單，可直接貼到 Line / Discord！');
    });
  });
  wrap.querySelectorAll('[data-rec-del-race]').forEach((btn) => {
    btn.addEventListener('click', () => deleteRecordItem('race', btn.dataset.recDelRace));
  });
}

async function loadRecords() {
  await Promise.all([loadLapRecords(), loadRaceResults()]);
}

async function saveCurrentRaceResult() {
  try {
    await api('/api/records/save-current', { method: 'POST', body: JSON.stringify({}) });
    showToast('✓ 已封存本場成績單至「🏆 成績與排行」！');
    loadRaceResults();
  } catch (err) {
    showToast(`封存失敗：${err.message}`);
  }
}

async function deleteRecordItem(type, id) {
  if (!window.confirm(`確定要刪除這筆${type === 'race' ? '比賽成績單' : '最速圈紀錄'}嗎？`)) return;
  try {
    await api('/api/records/delete', {
      method: 'POST',
      body: JSON.stringify({ type, id })
    });
    showToast('已刪除指定紀錄');
    await loadRecords();
  } catch (err) {
    showToast(err.message);
  }
}

async function bootAppData() {
  if (!state.uiWs) connectUiWebSocket();
  const tasks = [refreshStatus(), loadTracks(), loadCars(), loadPresets(), loadRigs(), loadRaceStatus()];
  const activeTabBtn = $('mainNav') && $('mainNav').querySelector('.nav-tab.active');
  const activeTab = activeTabBtn ? activeTabBtn.dataset.tab : '';
  if (activeTab === 'records') tasks.push(loadRecords());
  if (activeTab === 'mods') tasks.push(loadMods());
  if (activeTab === 'replays') tasks.push(loadReplays());
  if (activeTab === 'csp') tasks.push(loadCspSettings());
  await Promise.all(tasks);
  if (!state.appBooted) {
    state.appBooted = true;
    setInterval(refreshRigTimerDisplays, 1000);
    setInterval(() => {
      if (!state.authStatus || !state.authStatus.enforced || state.authStatus.loggedIn) {
        refreshStatus();
      }
    }, 4000);
  }
}

(async function init() {
  bindEvents();
  const ok = await checkAuthAndLock();
  if (ok) {
    await bootAppData();
  }
})();
