'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_RECORDS_FILE = path.join(__dirname, '..', 'data', 'records.json');

function formatLapMs(ms) {
  const n = Number(ms) || 0;
  if (n <= 0) return '--:--.---';
  const mins = Math.floor(n / 60000);
  const secs = Math.floor((n % 60000) / 1000);
  const rem = n % 1000;
  return `${mins}:${String(secs).padStart(2, '0')}.${String(rem).padStart(3, '0')}`;
}

function csvEscape(val) {
  const s = String(val === undefined || val === null ? '' : val);
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function createRecordsStore(filePath = DEFAULT_RECORDS_FILE) {
  let state = {
    laps: [], // [{ id, trackKey, trackId, trackConfig, trackName, carId, carName, driverName, lapTimeMs, sessionTypeName, serverName, recordedAt }]
    races: [] // [{ id, serverName, trackKey, trackId, trackConfig, trackName, sessionName, sessionTypeName, finishedAt, entries: [...] }]
  };

  function load() {
    if (!filePath || !fs.existsSync(filePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        state = {
          laps: Array.isArray(parsed.laps) ? parsed.laps : [],
          races: Array.isArray(parsed.races) ? parsed.races : []
        };
      }
    } catch {
      // Keep default empty state if corrupted
    }
  }

  function save() {
    if (!filePath) return;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, JSON.stringify(state, null, 2), 'utf8');
    } catch {
      // Ignore write failures
    }
  }

  load();

  function recordLap({
    trackId = '',
    trackConfig = '',
    trackName = '',
    carId = '',
    carName = '',
    driverName = '',
    lapTimeMs = 0,
    cuts = 0,
    sessionTypeName = 'Practice',
    serverName = ''
  }) {
    const cleanLap = Math.round(Number(lapTimeMs) || 0);
    const cleanCuts = Number(cuts) || 0;
    const cleanTrackId = String(trackId || '').trim();
    const cleanTrackConfig = String(trackConfig || '').trim();
    const cleanCarId = String(carId || '').trim();
    const cleanDriver = String(driverName || '').trim() || 'Unknown Driver';

    // Only record valid, clean laps (no cuts, between 5s and 1h)
    if (cleanCuts > 0 || cleanLap < 5000 || cleanLap > 3600000 || !cleanTrackId || !cleanCarId) {
      return { saved: false, reason: cleanCuts > 0 ? 'cut_lap' : 'invalid_lap' };
    }

    const trackKey = cleanTrackConfig ? `${cleanTrackId}::${cleanTrackConfig}` : cleanTrackId;
    const now = new Date().toISOString();

    const sameCombo = state.laps.filter((l) => l.trackKey === trackKey && l.carId === cleanCarId);
    const prevBestCombo = sameCombo.length
      ? sameCombo.reduce((min, l) => (l.lapTimeMs < min ? l.lapTimeMs : min), Infinity)
      : Infinity;

    const existingIdx = state.laps.findIndex(
      (l) =>
        l.trackKey === trackKey &&
        l.carId === cleanCarId &&
        l.driverName.toLowerCase() === cleanDriver.toLowerCase()
    );

    let isPersonalBest = false;
    let isTrackRecord = cleanLap < prevBestCombo;
    let entry;

    if (existingIdx >= 0) {
      const prev = state.laps[existingIdx];
      if (cleanLap >= prev.lapTimeMs) {
        return { saved: false, reason: 'not_faster', existingBestMs: prev.lapTimeMs };
      }
      isPersonalBest = true;
      entry = {
        ...prev,
        trackName: trackName || prev.trackName || trackKey,
        carName: carName || prev.carName || cleanCarId,
        driverName: cleanDriver,
        lapTimeMs: cleanLap,
        sessionTypeName: sessionTypeName || prev.sessionTypeName || 'Practice',
        serverName: serverName || prev.serverName || '',
        recordedAt: now
      };
      state.laps[existingIdx] = entry;
    } else {
      isPersonalBest = true;
      entry = {
        id: crypto.randomUUID(),
        trackKey,
        trackId: cleanTrackId,
        trackConfig: cleanTrackConfig,
        trackName: trackName || trackKey,
        carId: cleanCarId,
        carName: carName || cleanCarId,
        driverName: cleanDriver,
        lapTimeMs: cleanLap,
        sessionTypeName: sessionTypeName || 'Practice',
        serverName: serverName || '',
        recordedAt: now
      };
      state.laps.push(entry);
    }

    // Keep global laps sorted fastest-first and cap per-combo to top 50
    const countsByCombo = new Map();
    state.laps.sort((a, b) => a.lapTimeMs - b.lapTimeMs);
    state.laps = state.laps.filter((l) => {
      const k = `${l.trackKey}__${l.carId}`;
      const c = (countsByCombo.get(k) || 0) + 1;
      countsByCombo.set(k, c);
      return c <= 50;
    });

    save();
    return { saved: true, isPersonalBest, isTrackRecord, record: entry };
  }

  function recordRaceResult({
    serverName = '',
    trackId = '',
    trackConfig = '',
    trackName = '',
    sessionName = 'Race',
    sessionTypeName = 'Race',
    entries = []
  }) {
    const cleanEntries = (Array.isArray(entries) ? entries : [])
      .filter((e) => e && (e.driverName || e.carModel))
      .map((e, idx) => ({
        position: Number(e.position) || idx + 1,
        carId: Number(e.carId) || 0,
        driverName: String(e.driverName || `Car #${e.carId || idx}`).trim(),
        carModel: String(e.carModel || '').trim(),
        carName: String(e.carName || e.carModel || '').trim(),
        laps: Number(e.laps) || 0,
        bestLapMs: Number(e.bestLapMs) || 0,
        lastLapMs: Number(e.lastLapMs) || 0,
        totalTimeMs: Number(e.totalTimeMs) || 0
      }));

    if (!cleanEntries.length) {
      return { saved: false, reason: 'no_entries' };
    }

    const cleanTrackId = String(trackId || '').trim();
    const cleanTrackConfig = String(trackConfig || '').trim();
    const trackKey = cleanTrackConfig ? `${cleanTrackId}::${cleanTrackConfig}` : cleanTrackId;
    const now = new Date().toISOString();

    // Deduplicate accidental double saves within 15 seconds for same track/session/top driver
    const recent = state.races[0];
    if (
      recent &&
      recent.trackKey === trackKey &&
      recent.sessionName === sessionName &&
      recent.entries.length === cleanEntries.length &&
      Date.now() - Date.parse(recent.finishedAt || 0) < 15000
    ) {
      recent.entries = cleanEntries;
      recent.finishedAt = now;
      save();
      return { saved: true, updated: true, result: recent };
    }

    const result = {
      id: crypto.randomUUID(),
      serverName: String(serverName || 'AC RACE HUB').trim(),
      trackKey,
      trackId: cleanTrackId,
      trackConfig: cleanTrackConfig,
      trackName: trackName || trackKey || 'Unknown Track',
      sessionName: sessionName || 'Race',
      sessionTypeName: sessionTypeName || 'Race',
      finishedAt: now,
      entries: cleanEntries
    };

    state.races.unshift(result);
    if (state.races.length > 100) state.races.length = 100;
    save();
    return { saved: true, result };
  }

  function listLaps({ trackKey = '', carId = '', search = '', limit = 100 } = {}) {
    let list = [...state.laps];
    if (trackKey) list = list.filter((l) => l.trackKey === trackKey);
    if (carId) list = list.filter((l) => l.carId === carId);
    if (search) {
      const q = String(search).trim().toLowerCase();
      list = list.filter((l) =>
        `${l.driverName} ${l.trackName} ${l.trackKey} ${l.carName} ${l.carId}`.toLowerCase().includes(q)
      );
    }
    list.sort((a, b) => a.lapTimeMs - b.lapTimeMs);

    const tracksMap = new Map();
    const carsMap = new Map();
    for (const l of state.laps) {
      if (!tracksMap.has(l.trackKey)) tracksMap.set(l.trackKey, l.trackName || l.trackKey);
      if (!carsMap.has(l.carId)) carsMap.set(l.carId, l.carName || l.carId);
    }

    const max = Math.min(500, Math.max(1, Number(limit) || 100));
    return {
      total: list.length,
      laps: list.slice(0, max).map((l, idx) => ({
        rank: idx + 1,
        ...l,
        lapTimeFormatted: formatLapMs(l.lapTimeMs)
      })),
      tracks: [...tracksMap.entries()].map(([key, name]) => ({ key, name })).sort((a, b) => a.name.localeCompare(b.name)),
      cars: [...carsMap.entries()].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name))
    };
  }

  function listRaceResults(limit = 50) {
    const max = Math.min(100, Math.max(1, Number(limit) || 50));
    return {
      total: state.races.length,
      races: state.races.slice(0, max).map((r) => ({
        ...r,
        entries: r.entries.map((e) => ({
          ...e,
          bestLapFormatted: formatLapMs(e.bestLapMs),
          totalTimeFormatted: formatLapMs(e.totalTimeMs)
        }))
      }))
    };
  }

  function deleteLapRecord(id) {
    const before = state.laps.length;
    state.laps = state.laps.filter((l) => l.id !== id);
    if (state.laps.length !== before) {
      save();
      return { ok: true, deleted: true };
    }
    return { ok: false, error: '找不到指定的單圈紀錄' };
  }

  function deleteRaceResult(id) {
    const before = state.races.length;
    state.races = state.races.filter((r) => r.id !== id);
    if (state.races.length !== before) {
      save();
      return { ok: true, deleted: true };
    }
    return { ok: false, error: '找不到指定的比賽成績單' };
  }

  function exportLapsCsv(filter = {}) {
    const { laps } = listLaps({ ...filter, limit: 500 });
    const header = ['名次', '車手名稱', '賽道', '車輛', '最快單圈', '賽段', '記錄時間'];
    const rows = [header.map(csvEscape).join(',')];
    for (const l of laps) {
      rows.push([
        l.rank,
        l.driverName,
        l.trackName || l.trackKey,
        l.carName || l.carId,
        l.lapTimeFormatted,
        l.sessionTypeName,
        l.recordedAt
      ].map(csvEscape).join(','));
    }
    return '\uFEFF' + rows.join('\r\n');
  }

  function exportRaceResultCsv(id) {
    const race = state.races.find((r) => r.id === id);
    if (!race) return null;
    const header = ['名次', '車手名稱', '車輛', '完賽圈數', '最快單圈', '總時間', '賽道', '伺服器', '完賽時間'];
    const rows = [header.map(csvEscape).join(',')];
    for (const e of race.entries) {
      rows.push([
        e.position,
        e.driverName,
        e.carName || e.carModel,
        e.laps,
        formatLapMs(e.bestLapMs),
        formatLapMs(e.totalTimeMs),
        race.trackName || race.trackKey,
        race.serverName,
        race.finishedAt
      ].map(csvEscape).join(','));
    }
    return {
      filename: `race-result-${(race.trackId || 'track').replace(/[^a-zA-Z0-9_-]/g, '_')}-${race.finishedAt.slice(0, 10)}.csv`,
      csv: '\uFEFF' + rows.join('\r\n')
    };
  }

  return {
    recordLap,
    recordRaceResult,
    listLaps,
    listRaceResults,
    deleteLapRecord,
    deleteRaceResult,
    exportLapsCsv,
    exportRaceResultCsv
  };
}

module.exports = {
  DEFAULT_RECORDS_FILE,
  createRecordsStore,
  formatLapMs
};
