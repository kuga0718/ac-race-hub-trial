'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const dgram = require('dgram');
const { execFileSync } = require('child_process');
const { createServer } = require('../src/server');
const { RigAgent } = require('../src/agent');
const { connectWebSocket } = require('../src/ws');
const { ACSP, encodeUtf32String } = require('../src/ac-udp');
const { parseIni } = require('../src/ini');
const { detectExtractors } = require('../src/mods');

function httpRequest(port, reqPath, method = 'GET', body = null, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const isBuffer = Buffer.isBuffer(body);
    const payload = isBuffer ? body : (body ? JSON.stringify(body) : null);
    const headers = { ...extraHeaders };
    if (payload && !isBuffer) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    } else if (isBuffer) {
      headers['Content-Length'] = payload.length;
    }

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          const ct = res.headers['content-type'] || '';
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: ct.includes('application/json') ? JSON.parse(buf.toString('utf8')) : buf
          });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function run() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-hub-test-'));
  const mockInstall = path.join(tmpDir, 'assettocorsa');
  const mockDocs = path.join(tmpDir, 'Documents', 'Assetto Corsa');
  const mockAssettoServer = path.join(tmpDir, 'AssettoServer');
  fs.mkdirSync(mockAssettoServer, { recursive: true });
  fs.writeFileSync(path.join(mockAssettoServer, 'AssettoServer.exe'), 'mock-exe');

  // Create mock car with BOM, unescaped newline/tab, and trailing comma in ui_car.json
  const carUiDir = path.join(mockInstall, 'content', 'cars', 'ebisu_s15', 'ui');
  const carSkinDir = path.join(mockInstall, 'content', 'cars', 'ebisu_s15', 'skins', 'midnight_gold');
  fs.mkdirSync(carUiDir, { recursive: true });
  fs.mkdirSync(carSkinDir, { recursive: true });
  fs.writeFileSync(
    path.join(carUiDir, 'ui_car.json'),
    '\uFEFF{"name": "Nissan Silvia S15 Drift", "brand": "Nissan", "class": "drift", "description": "Line 1\r\n\tLine 2", "tags": ["#drift", "#jdm",], "specs": {"bhp": "480 bhp",}}'
  );
  fs.writeFileSync(path.join(carSkinDir, 'ui_skin.json'), '{"skinname": "Midnight Gold"}');
  fs.writeFileSync(path.join(carSkinDir, 'preview.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

  // Create mock multi-layout + hybrid track
  const trackLayoutDir = path.join(mockInstall, 'content', 'tracks', 'ebisu_minami', 'ui', 'drift_stadium');
  fs.mkdirSync(trackLayoutDir, { recursive: true });
  fs.writeFileSync(
    path.join(trackLayoutDir, 'ui_track.json'),
    '{"name": "ESDA Ebisu Minami", "country": "Japan", "length": "1200 m", "pitboxes": "16", "tags": ["drift", "circuit"]}'
  );
  fs.writeFileSync(path.join(trackLayoutDir, 'preview.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  // Mock CSP dwrite.dll + weather_fx folders + ppfilters + weather
  fs.writeFileSync(path.join(mockInstall, 'dwrite.dll'), 'mock-csp');
  fs.mkdirSync(path.join(mockInstall, 'extension', 'weather', 'pure'), { recursive: true });
  fs.mkdirSync(path.join(mockInstall, 'extension', 'weather-controllers', 'pure'), { recursive: true });
  fs.mkdirSync(path.join(mockInstall, 'system', 'cfg', 'ppfilters'), { recursive: true });
  fs.writeFileSync(path.join(mockInstall, 'system', 'cfg', 'ppfilters', 'pure_cinema.ini'), '[HEADER]\r\n');
  fs.mkdirSync(path.join(mockInstall, 'content', 'weather', '3_clear'), { recursive: true });

  // Pre-existing AC cfg files (race.ini, video.ini, controls.ini, assists.ini) + replays
  const cfgDir = path.join(mockDocs, 'cfg');
  fs.mkdirSync(path.join(cfgDir, 'controllers', 'presets'), { recursive: true });
  fs.mkdirSync(path.join(mockDocs, 'templates'), { recursive: true });
  fs.mkdirSync(path.join(mockDocs, 'replay', 'temp'), { recursive: true });

  fs.writeFileSync(path.join(cfgDir, 'race.ini'), '[BENCHMARK]\r\nACTIVE=0\r\n');
  fs.writeFileSync(path.join(cfgDir, 'video.ini'), '[VIDEO]\r\nWIDTH=1920\r\nHEIGHT=1080\r\nFULLSCREEN=1\r\nAASAMPLES=2\r\n[POST_PROCESS]\r\nENABLED=1\r\nFILTER=default\r\n');
  fs.writeFileSync(path.join(cfgDir, 'controls.ini'), '[HEADER]\r\nINPUT_METHOD=WHEEL\r\n[CONTROLLERS]\r\nCON0=Test Wheel\r\n[STEER]\r\nLOCK=900\r\nFF_GAIN=1\r\n[THROTTLE]\r\nJOY=0\r\nAXLE=5\r\n');
  fs.writeFileSync(path.join(cfgDir, 'assists.ini'), '[ASSISTS]\r\nAUTO_SHIFTER=1\r\nABS=1\r\nTRACTION_CONTROL=1\r\nSTABILITY_CONTROL=0\r\n');
  fs.writeFileSync(path.join(mockDocs, 'templates', 'pro.ini'), '[ASSISTS]\r\nAUTO_SHIFTER=0\r\nABS=1\r\nTRACTION_CONTROL=0\r\nSTABILITY_CONTROL=0 ; comment\r\n');
  fs.writeFileSync(
    path.join(mockDocs, 'replay', 'temp', 'AC_191126-213536_O_ebisu_s15_ebisu_minami.acreplay'),
    Buffer.from('MOCK-REPLAY-DATA')
  );

  const { server } = createServer({
    port: 0,
    acInstallDir: mockInstall,
    acDocumentsDir: mockDocs,
    assettoServerDir: mockAssettoServer,
    recordsFilePath: path.join(tmpDir, 'records.json'),
    playerName: 'TestDriver',
    auth: {},
    dryRun: true
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const testPresetName = `__verify_tmp_${Date.now()}`;

  try {
    // 1. Verify status
    const statusRes = await httpRequest(port, '/api/status');
    assert.strictEqual(statusRes.status, 200);
    assert.strictEqual(statusRes.body.isDemo, false);
    assert.strictEqual(statusRes.body.trackCount, 1);
    assert.strictEqual(statusRes.body.carCount, 1);

    // 2. Verify track search
    const trackRes = await httpRequest(port, '/api/tracks?q=ebisu&tag=drift');
    assert.strictEqual(trackRes.body.count, 1);
    assert.strictEqual(trackRes.body.tracks[0].config, 'drift_stadium');

    // 3. Verify car search & BOM/newline/trailing-comma parsing
    const carRes = await httpRequest(port, '/api/cars?q=silvia');
    assert.strictEqual(carRes.body.count, 1);
    assert.strictEqual(carRes.body.cars[0].skins[0].name, 'Midnight Gold');

    // 4. Verify asset image streaming + path traversal block
    const imgRes = await httpRequest(port, '/api/asset-image?type=car&id=ebisu_s15&skin=midnight_gold');
    assert.strictEqual(imgRes.status, 200);
    const badRes = await httpRequest(port, '/api/asset-image?type=car&id=..&skin=etc');
    assert.strictEqual(badRes.status, 400);

    // 5. Verify launch writes race.ini (with 24h time, WeatherFX, trackGrip, temp) + steam_appid.txt
    const launchRes = await httpRequest(port, '/api/launch', 'POST', {
      trackId: 'ebisu_minami',
      trackConfig: 'drift_stadium',
      carId: 'ebisu_s15',
      skinId: 'midnight_gold',
      sessionMode: 'drift',
      time: '22:00',
      timeMult: 5,
      weatherFxType: 7,
      trackGrip: 'green',
      ambientTemp: 18,
      roadTemp: 21
    });
    assert.strictEqual(launchRes.status, 200);
    assert.strictEqual(launchRes.body.ok, true);

    const appId = fs.readFileSync(path.join(mockInstall, 'steam_appid.txt'), 'utf8').trim();
    assert.strictEqual(appId, '244210');

    const ini = parseIni(fs.readFileSync(path.join(mockDocs, 'cfg', 'race.ini'), 'utf8'));
    assert.strictEqual(ini.BENCHMARK.ACTIVE, '0');
    assert.strictEqual(ini.RACE.TRACK, 'ebisu_minami');
    assert.strictEqual(ini.RACE.CONFIG_TRACK, 'drift_stadium');
    assert.strictEqual(ini.RACE.MODEL, 'ebisu_s15');
    assert.strictEqual(ini.RACE.DRIFT_MODE, '1');
    assert.strictEqual(ini.AUTOSPAWN.ACTIVE, '1');
    assert.strictEqual(ini.REMOTE.ACTIVE, '0');
    assert.strictEqual(ini.REPLAY.ACTIVE, '0');
    assert.strictEqual(ini.LIGHTING.SUN_ANGLE, '144');
    assert.strictEqual(ini.LIGHTING.TIME_MULT, '5');
    assert.strictEqual(ini.LIGHTING.__CM_WEATHER_TYPE, '7');
    assert.strictEqual(ini.DYNAMIC_TRACK.SESSION_START, '95');
    assert.strictEqual(ini.TEMPERATURE.AMBIENT, '18');

    // 6. Verify Presets read / edit / save / apply / delete
    const presetsRes = await httpRequest(port, '/api/presets');
    assert.strictEqual(presetsRes.status, 200);
    assert.strictEqual(presetsRes.body.video.width, 1920);
    assert.strictEqual(presetsRes.body.controls.lock, 900);
    assert.strictEqual(presetsRes.body.weatherFx.cspInstalled, true);
    assert.ok(presetsRes.body.ppFilters.includes('pure_cinema'));

    const vidSave = await httpRequest(port, '/api/settings/video', 'POST', { width: 2560, height: 1440, ppFilter: 'pure_cinema' });
    assert.strictEqual(vidSave.status, 200);
    assert.strictEqual(vidSave.body.video.width, 2560);

    const ctlSave = await httpRequest(port, '/api/settings/controls', 'POST', { lock: 540, ffGain: 0.85 });
    assert.strictEqual(ctlSave.status, 200);
    assert.strictEqual(ctlSave.body.controls.lock, 540);
    // Ensure unrelated THROTTLE axis binding was preserved
    const rawCtl = parseIni(fs.readFileSync(path.join(cfgDir, 'controls.ini'), 'utf8'));
    assert.strictEqual(rawCtl.THROTTLE.AXLE, '5');

    const wfxSave = await httpRequest(port, '/api/settings/weather-fx', 'POST', { enabled: true, implementation: 'pure', controller: 'pure' });
    assert.strictEqual(wfxSave.status, 200);
    assert.strictEqual(wfxSave.body.weatherFx.implementation, 'pure');

    // Apply AC built-in PRO template & verify inline comment stripped
    const applyPro = await httpRequest(port, '/api/presets/apply', 'POST', { category: 'assists', presetId: 'ac-template:pro.ini' });
    assert.strictEqual(applyPro.status, 200);
    assert.strictEqual(applyPro.body.assists.autoShifter, false);
    assert.strictEqual(applyPro.body.assists.stabilityControl, 0);

    // Save custom video preset, mutate video, re-apply custom preset, then delete custom preset
    const snapRes = await httpRequest(port, '/api/presets/save', 'POST', { category: 'video', name: testPresetName });
    assert.strictEqual(snapRes.status, 200);
    await httpRequest(port, '/api/settings/video', 'POST', { width: 1280, height: 720 });
    const reapplyRes = await httpRequest(port, '/api/presets/apply', 'POST', { category: 'video', presetId: snapRes.body.saved.id });
    assert.strictEqual(reapplyRes.body.video.width, 2560);
    const delPresetRes = await httpRequest(port, '/api/presets/delete', 'POST', { category: 'video', presetId: snapRes.body.saved.id });
    assert.strictEqual(delPresetRes.status, 200);

    // 7. Verify Replay listing, save-from-temp, launch replay, and delete
    const repList = await httpRequest(port, '/api/replays');
    assert.strictEqual(repList.status, 200);
    assert.strictEqual(repList.body.count, 1);
    assert.strictEqual(repList.body.replays[0].isTemp, true);

    const repSave = await httpRequest(port, '/api/replays/save-temp', 'POST', {
      relativePath: repList.body.replays[0].relativePath,
      newName: 'best_drift_run'
    });
    assert.strictEqual(repSave.status, 200);
    assert.strictEqual(repSave.body.fileName, 'best_drift_run.acreplay');

    const repLaunch = await httpRequest(port, '/api/replays/launch', 'POST', {
      relativePath: 'best_drift_run.acreplay'
    });
    assert.strictEqual(repLaunch.status, 200);
    const repIni = parseIni(fs.readFileSync(path.join(cfgDir, 'race.ini'), 'utf8'));
    assert.strictEqual(repIni.REPLAY.ACTIVE, '1');
    assert.strictEqual(repIni.REPLAY.FILENAME, 'best_drift_run.acreplay');
    assert.strictEqual(repIni.AUTOSPAWN.ACTIVE, '0');

    const repDel = await httpRequest(port, '/api/replays/delete', 'POST', { relativePath: 'best_drift_run.acreplay' });
    assert.strictEqual(repDel.status, 200);

    // 8. Verify Mod archive upload (.zip), toggle disable/enable, and delete
    const ex = detectExtractors();
    if (ex.sevenZip || ex.tar) {
      const modSrcDir = path.join(tmpDir, 'pack_src', 'test_rx7_mod');
      fs.mkdirSync(path.join(modSrcDir, 'ui'), { recursive: true });
      fs.mkdirSync(path.join(modSrcDir, 'skins', 'red'), { recursive: true });
      fs.writeFileSync(path.join(modSrcDir, 'ui', 'ui_car.json'), '{"name": "Test RX-7 Mod", "brand": "Mazda"}');
      fs.writeFileSync(path.join(modSrcDir, 'skins', 'red', 'ui_skin.json'), '{"skinname": "Red"}');
      const zipPath = path.join(tmpDir, 'test_rx7_mod.zip');
      if (ex.sevenZip) {
        execFileSync(ex.sevenZip, ['a', '-tzip', zipPath, modSrcDir], { stdio: 'pipe', windowsHide: true });
      } else {
        execFileSync(ex.tar, ['-a', '-cf', zipPath, '-C', path.join(tmpDir, 'pack_src'), 'test_rx7_mod'], { stdio: 'pipe', windowsHide: true });
      }
      const zipBuf = fs.readFileSync(zipPath);
      const upRes = await httpRequest(port, '/api/mods/upload', 'POST', zipBuf, {
        'X-Filename': encodeURIComponent('test_rx7_mod.zip')
      });
      assert.strictEqual(upRes.status, 200);
      assert.strictEqual(upRes.body.ok, true);
      assert.strictEqual(upRes.body.carCount, 2);

      // Disable then re-enable then delete
      const disRes = await httpRequest(port, '/api/mods/toggle', 'POST', { type: 'car', id: 'test_rx7_mod', enable: false });
      assert.strictEqual(disRes.status, 200);
      assert.strictEqual(disRes.body.carCount, 1);

      const enRes = await httpRequest(port, '/api/mods/toggle', 'POST', { type: 'car', id: 'test_rx7_mod', enable: true });
      assert.strictEqual(enRes.status, 200);
      assert.strictEqual(enRes.body.carCount, 2);

      const delModRes = await httpRequest(port, '/api/mods/delete', 'POST', { type: 'car', id: 'test_rx7_mod', disabled: false });
      assert.strictEqual(delModRes.status, 200);
      assert.strictEqual(delModRes.body.carCount, 1);
    }

    // 9. Verify static UI serves
    const uiRes = await httpRequest(port, '/');
    assert.strictEqual(uiRes.status, 200);
    assert.ok(uiRes.body.toString('utf8').includes('AC RACE HUB'));

    // 10. Stage 2: Verify Multi-Rig WebSocket, Asset Pre-Flight Validation, Multiplayer & Single Dispatch, Kill
    const rig2Docs = path.join(tmpDir, 'Documents_Rig2', 'Assetto Corsa');
    const rig2Install = path.join(tmpDir, 'assettocorsa_rig2');
    fs.mkdirSync(path.join(rig2Install, 'content', 'tracks', 'ebisu_minami', 'ui', 'drift_stadium'), { recursive: true });
    fs.writeFileSync(
      path.join(rig2Install, 'content', 'tracks', 'ebisu_minami', 'ui', 'drift_stadium', 'ui_track.json'),
      '{"name": "ESDA Ebisu Minami"}'
    );
    fs.mkdirSync(path.join(rig2Install, 'content', 'cars'), { recursive: true });
    fs.mkdirSync(path.join(rig2Docs, 'cfg'), { recursive: true });

    const uiWsEvents = [];
    const uiWs = connectWebSocket(`ws://127.0.0.1:${port}/ws/ui`);
    uiWs.on('json', (msg) => uiWsEvents.push(msg));

    const agent1 = new RigAgent({
      masterUrl: `ws://127.0.0.1:${port}/ws/agent`,
      rigId: 'sim-01',
      name: 'SIM-01',
      playerName: 'Driver One',
      steamGuid: '76561198000000001',
      acInstallDir: mockInstall,
      acDocumentsDir: mockDocs,
      dryRun: true,
      heartbeatMs: 60000,
      silent: true
    });

    const agent2 = new RigAgent({
      masterUrl: `ws://127.0.0.1:${port}/ws/agent`,
      rigId: 'sim-02',
      name: 'SIM-02',
      playerName: 'Driver Two',
      steamGuid: '76561198000000002',
      acInstallDir: rig2Install,
      acDocumentsDir: rig2Docs,
      dryRun: true,
      heartbeatMs: 60000,
      silent: true
    });

    await Promise.all([
      new Promise((res) => { agent1.once('connected', res); agent1.start(); }),
      new Promise((res) => { agent2.once('connected', res); agent2.start(); })
    ]);
    await new Promise((res) => setTimeout(res, 150));

    try {
      const rigsRes = await httpRequest(port, '/api/rigs');
      assert.strictEqual(rigsRes.status, 200);
      assert.strictEqual(rigsRes.body.rigs.length, 2);
      assert.ok(uiWsEvents.some((e) => e.type === 'rigs_update'));

      // Validation should catch missing car on sim-02
      const valFail = await httpRequest(port, '/api/rigs/validate', 'POST', {
        trackId: 'ebisu_minami',
        trackConfig: 'drift_stadium',
        requireGuid: true,
        assignments: [
          { rigId: 'sim-01', carId: 'ebisu_s15', skinId: 'midnight_gold' },
          { rigId: 'sim-02', carId: 'ebisu_s15', skinId: 'midnight_gold' }
        ]
      });
      assert.strictEqual(valFail.body.allReady, false);
      const sim2Val = valFail.body.results.find((r) => r.rigId === 'sim-02');
      assert.strictEqual(sim2Val.hasCar, false);
      assert.ok(sim2Val.missing.some((m) => m.includes('ebisu_s15')));

      // Multiplayer launch should block (HTTP 409) when sim-02 is missing car
      const blockedMp = await httpRequest(port, '/api/rigs/launch-multiplayer', 'POST', {
        serverIp: '192.168.1.100',
        serverPort: 9600,
        trackId: 'ebisu_minami',
        trackConfig: 'drift_stadium',
        assignments: [
          { rigId: 'sim-01', carId: 'ebisu_s15' },
          { rigId: 'sim-02', carId: 'ebisu_s15' }
        ]
      });
      assert.strictEqual(blockedMp.status, 409);

      // Multi-Rig Mod Sync: /api/mods should report ebisu_s15 missing on sim-02,
      // then /api/mods/sync-missing packs + transfers over HTTP + installs on sim-02!
      const exSync = detectExtractors();
      if (exSync.sevenZip || exSync.tar) {
        const modsBeforeSync = await httpRequest(port, '/api/mods');
        const s15Entry = modsBeforeSync.body.cars.find((c) => c.id === 'ebisu_s15');
        assert.ok(s15Entry && s15Entry.missingOnRigs.some((m) => m.rigId === 'sim-02'));

        const syncMissingRes = await httpRequest(port, '/api/mods/sync-missing', 'POST', {
          trackId: 'ebisu_minami',
          trackConfig: 'drift_stadium',
          requireGuid: true,
          assignments: [
            { rigId: 'sim-01', carId: 'ebisu_s15', skinId: 'midnight_gold' },
            { rigId: 'sim-02', carId: 'ebisu_s15', skinId: 'midnight_gold' }
          ]
        });
        assert.strictEqual(syncMissingRes.status, 200);
        assert.strictEqual(syncMissingRes.body.ok, true);
        assert.strictEqual(syncMissingRes.body.syncedItems.length, 1);
        assert.strictEqual(syncMissingRes.body.syncedItems[0].id, 'ebisu_s15');
        assert.ok(fs.existsSync(path.join(rig2Install, 'content', 'cars', 'ebisu_s15', 'ui', 'ui_car.json')));
        assert.strictEqual(syncMissingRes.body.validation.allReady, true);

        // Calling sync-item again without force should detect alreadySynced
        const syncDup = await httpRequest(port, '/api/mods/sync-item', 'POST', {
          type: 'car',
          id: 'ebisu_s15',
          all: true
        });
        assert.strictEqual(syncDup.status, 200);
        assert.strictEqual(syncDup.body.alreadySynced, true);

        // Fleet-wide Mod Unify (missing + cleanReplace overwrite_mods) & Synchronized Toggle/Delete
        const unifyCarDir = path.join(mockInstall, 'content', 'cars', 'unify_gtr_mod');
        fs.mkdirSync(path.join(unifyCarDir, 'ui'), { recursive: true });
        fs.writeFileSync(path.join(unifyCarDir, 'ui', 'ui_car.json'), '{"name": "Unify R34 GT-R", "brand": "Nissan"}');
        fs.writeFileSync(path.join(unifyCarDir, 'v1.txt'), 'v1');

        const modsBeforeUnify = await httpRequest(port, '/api/mods');
        assert.strictEqual(modsBeforeUnify.status, 200);
        assert.strictEqual(modsBeforeUnify.body.summary.isUnified, false);
        assert.ok(modsBeforeUnify.body.summary.missingItemsCount >= 1);

        const unifyMissingRes = await httpRequest(port, '/api/mods/unify', 'POST', { mode: 'missing' });
        assert.strictEqual(unifyMissingRes.status, 200);
        assert.strictEqual(unifyMissingRes.body.ok, true);
        assert.ok(fs.existsSync(path.join(rig2Install, 'content', 'cars', 'unify_gtr_mod', 'v1.txt')));

        const modsAfterUnify = await httpRequest(port, '/api/mods');
        assert.strictEqual(modsAfterUnify.body.summary.isUnified, true);
        assert.strictEqual(modsAfterUnify.body.summary.missingItemsCount, 0);

        // Plant a stale file on rig2 and an updated file on Master, then verify overwrite_mods cleanReplace removes stale file
        fs.writeFileSync(path.join(rig2Install, 'content', 'cars', 'unify_gtr_mod', 'stale_old.txt'), 'stale');
        fs.writeFileSync(path.join(unifyCarDir, 'v2_updated.txt'), 'v2');
        const unifyOverwriteRes = await httpRequest(port, '/api/mods/unify', 'POST', { mode: 'overwrite_mods' });
        assert.strictEqual(unifyOverwriteRes.status, 200);
        assert.strictEqual(unifyOverwriteRes.body.ok, true);
        assert.ok(fs.existsSync(path.join(rig2Install, 'content', 'cars', 'unify_gtr_mod', 'v2_updated.txt')));
        assert.strictEqual(fs.existsSync(path.join(rig2Install, 'content', 'cars', 'unify_gtr_mod', 'stale_old.txt')), false);

        // Fleet-wide synchronized disable, re-enable, and delete
        const syncToggleOff = await httpRequest(port, '/api/mods/toggle', 'POST', {
          type: 'car',
          id: 'unify_gtr_mod',
          enable: false,
          syncRigs: true
        });
        assert.strictEqual(syncToggleOff.status, 200);
        assert.ok(syncToggleOff.body.syncResults.every((r) => r.ok));
        assert.strictEqual(fs.existsSync(path.join(rig2Install, 'content', 'cars', 'unify_gtr_mod')), false);
        assert.ok(fs.existsSync(path.join(rig2Install, 'content', 'cars_disabled', 'unify_gtr_mod')));

        const syncToggleOn = await httpRequest(port, '/api/mods/toggle', 'POST', {
          type: 'car',
          id: 'unify_gtr_mod',
          enable: true,
          syncRigs: true
        });
        assert.strictEqual(syncToggleOn.status, 200);
        assert.ok(syncToggleOn.body.syncResults.every((r) => r.ok));
        assert.ok(fs.existsSync(path.join(rig2Install, 'content', 'cars', 'unify_gtr_mod')));

        const syncDelRes = await httpRequest(port, '/api/mods/delete', 'POST', {
          type: 'car',
          id: 'unify_gtr_mod',
          disabled: false,
          syncRigs: true
        });
        assert.strictEqual(syncDelRes.status, 200);
        assert.ok(syncDelRes.body.syncResults.every((r) => r.ok));
        assert.strictEqual(fs.existsSync(path.join(mockInstall, 'content', 'cars', 'unify_gtr_mod')), false);
        assert.strictEqual(fs.existsSync(path.join(rig2Install, 'content', 'cars', 'unify_gtr_mod')), false);
      }

      // Multiplayer launch targeting sim-01 should succeed & write [REMOTE] ACTIVE=1
      const mpRes = await httpRequest(port, '/api/rigs/launch-multiplayer', 'POST', {
        serverIp: '192.168.1.100',
        serverPort: 9600,
        serverHttpPort: 8081,
        serverName: 'KUGA Lobby',
        password: 'secret123',
        trackId: 'ebisu_minami',
        trackConfig: 'drift_stadium',
        assignments: [
          { rigId: 'sim-01', carId: 'ebisu_s15', skinId: 'midnight_gold', playerName: 'Driver One' }
        ]
      });
      assert.strictEqual(mpRes.status, 200);
      assert.strictEqual(mpRes.body.ok, true);

      const mpIni = parseIni(fs.readFileSync(path.join(cfgDir, 'race.ini'), 'utf8'));
      assert.strictEqual(mpIni.REMOTE.ACTIVE, '1');
      assert.strictEqual(mpIni.REMOTE.SERVER_IP, '192.168.1.100');
      assert.strictEqual(mpIni.REMOTE.SERVER_PORT, '9600');
      assert.strictEqual(mpIni.REMOTE.REQUESTED_CAR, 'ebisu_s15');
      assert.strictEqual(mpIni.REMOTE.EXT_SKIN_ID, undefined);
      assert.strictEqual(mpIni.REMOTE.GUID, '76561198000000001');
      assert.strictEqual(mpIni.REMOTE.PASSWORD, 'secret123');
      assert.ok(mpIni.REMOTE.__FEATURES && mpIni.REMOTE.__FEATURES.includes('WEATHERFX_V1'));
      assert.strictEqual(mpIni.HEADER.__CM_FEATURE_SET, '2');
      assert.strictEqual(mpIni.AUTOSPAWN.ACTIVE, '1');
      assert.strictEqual(mpIni.REPLAY.ACTIVE, '0');

      // Single-player dispatch via Rig Agent
      const spRes = await httpRequest(port, '/api/rigs/launch-single', 'POST', {
        trackId: 'ebisu_minami',
        trackConfig: 'drift_stadium',
        sessionMode: 'practice',
        assignments: [{ rigId: 'sim-01', carId: 'ebisu_s15', skinId: 'midnight_gold' }]
      });
      assert.strictEqual(spRes.status, 200);
      assert.strictEqual(spRes.body.ok, true);
      const spIni = parseIni(fs.readFileSync(path.join(cfgDir, 'race.ini'), 'utf8'));
      assert.strictEqual(spIni.REMOTE.ACTIVE, '0');

      // Kill game command via Rig Agent
      const killRes = await httpRequest(port, '/api/rigs/kill', 'POST', { rigIds: ['sim-01'] });
      assert.strictEqual(killRes.status, 200);
      assert.strictEqual(killRes.body.ok, true);

      // Remote self-update command via Rig Agent (dryRun simulated)
      const updRes = await httpRequest(port, '/api/rigs/update', 'POST', { all: true });
      assert.strictEqual(updRes.status, 200);
      assert.strictEqual(updRes.body.ok, true);
      assert.ok(updRes.body.results.length >= 1);
      assert.strictEqual(updRes.body.results[0].result.updated, true);

      // Disconnect sim-02 and confirm Master marks it offline
      agent2.stop();
      await new Promise((res) => setTimeout(res, 150));
      const rigsAfter = await httpRequest(port, '/api/rigs');
      const sim2After = rigsAfter.body.rigs.find((r) => r.rigId === 'sim-02');
      assert.strictEqual(sim2After.online, false);

      // Verify rig live player rename (persists to race.ini and updates rigManager)
      const renameRes = await httpRequest(port, '/api/rigs/rename', 'POST', {
        rigId: 'sim-01',
        playerName: 'Kuga Racer 99'
      });
      assert.strictEqual(renameRes.status, 200);
      assert.strictEqual(renameRes.body.ok, true);
      assert.strictEqual(renameRes.body.playerName, 'Kuga Racer 99');
      const renamedIni = parseIni(fs.readFileSync(path.join(cfgDir, 'race.ini'), 'utf8'));
      assert.strictEqual(renamedIni.CAR_0.DRIVER_NAME, 'Kuga Racer 99');
      assert.strictEqual(renamedIni.REMOTE.NAME, 'Kuga Racer 99');

      // Verify remote driving difficulty preset push to rig (assists only; preserves each rig's own FFB & key bindings!)
      const beforeFfb = parseIni(fs.readFileSync(path.join(cfgDir, 'controls.ini'), 'utf8')).STEER.FF_GAIN;
      const profRes = await httpRequest(port, '/api/rigs/apply-preset', 'POST', {
        rigIds: ['sim-01'],
        profileId: 'kids'
      });
      assert.strictEqual(profRes.status, 200);
      assert.strictEqual(profRes.body.ok, true);
      const kidsAssists = parseIni(fs.readFileSync(path.join(cfgDir, 'assists.ini'), 'utf8'));
      assert.strictEqual(kidsAssists.ASSISTS.AUTO_SHIFTER, '1');
      assert.strictEqual(kidsAssists.ASSISTS.STABILITY_CONTROL, '60');
      const kidsControls = parseIni(fs.readFileSync(path.join(cfgDir, 'controls.ini'), 'utf8'));
      assert.strictEqual(kidsControls.STEER.FF_GAIN, beforeFfb); // original FFB strength untouched!
      assert.strictEqual(kidsControls.THROTTLE.AXLE, '5'); // original throttle axle preserved!

      // Verify rig session countdown timer (10m -> 30m -> add -> pause -> unlimited -> clear)
      const tStart10 = await httpRequest(port, '/api/rigs/timer', 'POST', { rigId: 'sim-01', action: 'start', minutes: 10, autoKill: true });
      assert.strictEqual(tStart10.status, 200);
      assert.strictEqual(tStart10.body.timer.active, true);
      assert.strictEqual(tStart10.body.timer.mode, 'countdown');
      assert.ok(tStart10.body.timer.remainingSeconds >= 595 && tStart10.body.timer.remainingSeconds <= 600);

      const tStart = await httpRequest(port, '/api/rigs/timer', 'POST', { rigId: 'sim-01', action: 'start', minutes: 30, autoKill: true });
      assert.strictEqual(tStart.status, 200);
      assert.strictEqual(tStart.body.timer.active, true);
      assert.strictEqual(tStart.body.timer.autoKill, true);
      assert.ok(tStart.body.timer.remainingSeconds >= 1795);

      const tAdd = await httpRequest(port, '/api/rigs/timer', 'POST', { rigId: 'sim-01', action: 'add', addMinutes: 15 });
      assert.strictEqual(tAdd.status, 200);
      assert.ok(tAdd.body.timer.remainingSeconds >= 2690);

      const tPause = await httpRequest(port, '/api/rigs/timer', 'POST', { rigId: 'sim-01', action: 'pause' });
      assert.strictEqual(tPause.status, 200);
      assert.strictEqual(tPause.body.timer.paused, true);

      const tUnlimited = await httpRequest(port, '/api/rigs/timer', 'POST', { rigId: 'sim-01', action: 'unlimited' });
      assert.strictEqual(tUnlimited.status, 200);
      assert.strictEqual(tUnlimited.body.timer.active, true);
      assert.strictEqual(tUnlimited.body.timer.mode, 'unlimited');
      assert.strictEqual(tUnlimited.body.timer.autoKill, false);
      assert.ok(typeof tUnlimited.body.timer.elapsedSeconds === 'number');

      const tUnlimPause = await httpRequest(port, '/api/rigs/timer', 'POST', { rigId: 'sim-01', action: 'pause' });
      assert.strictEqual(tUnlimPause.status, 200);
      assert.strictEqual(tUnlimPause.body.timer.paused, true);
      assert.strictEqual(tUnlimPause.body.timer.mode, 'unlimited');

      const tUnlimResume = await httpRequest(port, '/api/rigs/timer', 'POST', { rigId: 'sim-01', action: 'resume' });
      assert.strictEqual(tUnlimResume.status, 200);
      assert.strictEqual(tUnlimResume.body.timer.paused, false);

      const tClear = await httpRequest(port, '/api/rigs/timer', 'POST', { rigId: 'sim-01', action: 'clear' });
      assert.strictEqual(tClear.status, 200);
      assert.strictEqual(tClear.body.timer.active, false);

      // 11. Stage 3: AssettoServer dynamic configs, auto-join (never blocked by offline rig), Auto-Drive, UDP telemetry, and Race Control
      const testUdpListenPort = 18201;
      const raceStart = await httpRequest(port, '/api/race/start', 'POST', {
        serverName: 'Verify Race Lobby',
        trackId: 'ebisu_minami',
        trackConfig: 'drift_stadium',
        carPool: [{ carId: 'ebisu_s15', skinId: 'midnight_gold', slots: 3 }],
        assignments: [
          { rigId: 'sim-01', carId: 'ebisu_s15', skinId: 'midnight_gold', playerName: 'Driver One', ballast: 80, restrictor: 15 },
          { rigId: 'sim-02', carId: 'ebisu_s15', skinId: 'midnight_gold', playerName: 'Driver Two' }
        ],
        practiceMinutes: 15,
        qualifyMinutes: 5,
        raceLaps: 4,
        raceWaitTime: 12,
        damageMultiplier: 50,
        fuelRate: 200,
        tyreWearRate: 200,
        startRule: 2,
        reversedGridPositions: 4,
        stabilityAllowed: true,
        enableWeatherFx: true,
        weatherFxType: 15,
        time: '15:00',
        udpPluginLocalPort: 18200,
        udpPluginListenPort: testUdpListenPort,
        autoDrive: true,
        autoJoinRigs: true
      });
      assert.strictEqual(raceStart.status, 200);
      assert.strictEqual(raceStart.body.ok, true);
      assert.strictEqual(raceStart.body.rigResults.length, 1);
      assert.strictEqual(raceStart.body.rigResults[0].rigId, 'sim-01');
      assert.strictEqual(raceStart.body.skippedRigs.length, 1);
      assert.strictEqual(raceStart.body.skippedRigs[0].rigId, 'sim-02');
      // Verify CSP Auto-Drive (FORCE_START=1) written to gui.ini on joined rig
      const guiIniPath = path.join(cfgDir, 'extension', 'gui.ini');
      assert.ok(fs.existsSync(guiIniPath));
      const guiIni = parseIni(fs.readFileSync(guiIniPath, 'utf8'));
      assert.strictEqual(guiIni.BASIC.ENABLED, '1');
      assert.strictEqual(guiIni.BASIC.FORCE_START, '1');
      assert.strictEqual(guiIni.TWEAKS.USE_THROTTLE_TO_START, '1');
      assert.ok(fs.existsSync(path.join(mockAssettoServer, 'cfg', 'server_cfg.ini')));
      assert.ok(fs.existsSync(path.join(mockAssettoServer, 'cfg', 'entry_list.ini')));
      assert.ok(fs.existsSync(path.join(mockAssettoServer, 'cfg', 'extra_cfg.yml')));
      assert.ok(fs.existsSync(path.join(mockAssettoServer, 'cfg', 'csp_extra_options.ini')));
      const srvCfgIni = parseIni(fs.readFileSync(path.join(mockAssettoServer, 'cfg', 'server_cfg.ini'), 'utf8'));
      assert.strictEqual(srvCfgIni.SERVER.TRACK, 'ebisu_minami');
      assert.strictEqual(srvCfgIni.SERVER.CONFIG_TRACK, 'drift_stadium');
      assert.strictEqual(srvCfgIni.SERVER.CARS, 'ebisu_s15');
      assert.strictEqual(srvCfgIni.RACE.LAPS, '4');
      assert.strictEqual(srvCfgIni.RACE.WAIT_TIME, '12');
      assert.strictEqual(srvCfgIni.SERVER.DAMAGE_MULTIPLIER, '50');
      assert.strictEqual(srvCfgIni.SERVER.FUEL_RATE, '200');
      assert.strictEqual(srvCfgIni.SERVER.TYRE_WEAR_RATE, '200');
      assert.strictEqual(srvCfgIni.SERVER.START_RULE, '2');
      assert.strictEqual(srvCfgIni.SERVER.REVERSED_GRID_RACE_POSITIONS, '4');
      assert.strictEqual(srvCfgIni.SERVER.MAX_BALLAST_KG, '80');
      assert.strictEqual(srvCfgIni.SERVER.STABILITY_ALLOWED, '1');
      assert.ok(srvCfgIni.WEATHER_0 && srvCfgIni.WEATHER_6);
      const entryIni = parseIni(fs.readFileSync(path.join(mockAssettoServer, 'cfg', 'entry_list.ini'), 'utf8'));
      assert.ok(entryIni.CAR_0 && entryIni.CAR_1 && entryIni.CAR_2);
      assert.strictEqual(entryIni.CAR_0.BALLAST, '80');
      assert.strictEqual(entryIni.CAR_0.RESTRICTOR, '15');

      // Attempting to join with a car NOT in the server car pool must be rejected
      const joinBadCar = await httpRequest(port, '/api/race/join-rig', 'POST', {
        rigId: 'sim-01',
        carId: 'car_not_in_server_pool'
      });
      assert.strictEqual(joinBadCar.status, 400);
      assert.ok(joinBadCar.body.error.includes('不在目前伺服器車輛清單'));

      // Verify mid-session join-rig (and autoDrive toggle) + leave-rig APIs
      const joinMid = await httpRequest(port, '/api/race/join-rig', 'POST', {
        rigId: 'sim-01',
        carId: 'ebisu_s15',
        skinId: 'midnight_gold',
        playerName: 'Driver One',
        autoDrive: false
      });
      assert.strictEqual(joinMid.status, 200);
      assert.strictEqual(joinMid.body.ok, true);
      const guiIniAfterOff = parseIni(fs.readFileSync(guiIniPath, 'utf8'));
      assert.strictEqual(guiIniAfterOff.BASIC.FORCE_START, '0');

      const joinMidOn = await httpRequest(port, '/api/race/join-rig', 'POST', {
        rigId: 'sim-01',
        carId: 'ebisu_s15',
        autoDrive: true
      });
      assert.strictEqual(joinMidOn.status, 200);
      assert.strictEqual(parseIni(fs.readFileSync(guiIniPath, 'utf8')).BASIC.FORCE_START, '1');

      const leaveMid = await httpRequest(port, '/api/race/leave-rig', 'POST', {
        rigId: 'sim-01',
        killGame: true,
        kickServer: true
      });
      assert.strictEqual(leaveMid.status, 200);
      assert.strictEqual(leaveMid.body.ok, true);
      assert.strictEqual(leaveMid.body.killResult.ok, true);

      // Inject mock binary AC UDP Plugin packets (NEW_CONNECTION, CAR_UPDATE, LAP_COMPLETED)
      const udpSender = dgram.createSocket('udp4');
      const encodeAscii = (s) => {
        const b = Buffer.from(s, 'utf8');
        return Buffer.concat([Buffer.from([b.length]), b]);
      };
      const connPkt = Buffer.concat([
        Buffer.from([ACSP.NEW_CONNECTION]),
        encodeUtf32String('Driver One'),
        encodeUtf32String('76561198000000001'),
        Buffer.from([0]),
        encodeAscii('ebisu_s15'),
        encodeAscii('midnight_gold')
      ]);
      const updPkt = Buffer.alloc(1 + 1 + 12 + 12 + 1 + 2 + 4);
      updPkt.writeUInt8(ACSP.CAR_UPDATE, 0);
      updPkt.writeUInt8(0, 1);
      updPkt.writeFloatLE(50, 14); // vx = 50 m/s => 180 km/h
      updPkt.writeUInt8(4, 26); // gear
      updPkt.writeUInt16LE(7200, 27); // rpm
      updPkt.writeFloatLE(0.65, 29); // splinePos

      const lapPkt = Buffer.alloc(1 + 1 + 4 + 1 + 1 + (1 + 4 + 2 + 1));
      lapPkt.writeUInt8(ACSP.LAP_COMPLETED, 0);
      lapPkt.writeUInt8(0, 1);
      lapPkt.writeUInt32LE(92450, 2); // 1:32.450
      lapPkt.writeUInt8(0, 6); // 0 cuts
      lapPkt.writeUInt8(1, 7); // 1 leaderboard entry
      lapPkt.writeUInt8(0, 8); // carId
      lapPkt.writeUInt32LE(92450, 9);
      lapPkt.writeUInt16LE(1, 13);
      lapPkt.writeUInt8(0, 15);

      await new Promise((r) => udpSender.send(connPkt, testUdpListenPort, '127.0.0.1', r));
      await new Promise((r) => udpSender.send(updPkt, testUdpListenPort, '127.0.0.1', r));
      await new Promise((r) => udpSender.send(lapPkt, testUdpListenPort, '127.0.0.1', r));
      udpSender.close();
      await new Promise((r) => setTimeout(r, 150));

      const raceStatus = await httpRequest(port, '/api/race/status');
      assert.strictEqual(raceStatus.status, 200);
      assert.strictEqual(raceStatus.body.running, true);
      assert.strictEqual(raceStatus.body.connectedCount, 1);
      assert.strictEqual(raceStatus.body.leaderboard[0].driverName, 'Driver One');
      assert.strictEqual(raceStatus.body.leaderboard[0].speedKmh, 180);
      assert.strictEqual(raceStatus.body.leaderboard[0].bestLapMs, 92450);

      // Verify Race Control commands
      const lightsRes = await httpRequest(port, '/api/race/command', 'POST', { action: 'start_race_lights', waitTime: 10 });
      assert.strictEqual(lightsRes.status, 200);
      assert.strictEqual(lightsRes.body.ok, true);
      assert.strictEqual(lightsRes.body.result.via, 'UDP');
      assert.ok(String(lightsRes.body.result.command || '').includes('SET_SESSION_INFO'));

      for (const cmdPayload of [
        { action: 'pit', carId: 0 },
        { action: 'next_session' },
        { action: 'restart_session' },
        { action: 'set_time', time: '18:30' },
        { action: 'set_weather', weather: '6' },
        { action: 'broadcast', message: 'Last Lap!' },
        { action: 'kick', carId: 0 }
      ]) {
        const cRes = await httpRequest(port, '/api/race/command', 'POST', cmdPayload);
        assert.strictEqual(cRes.status, 200);
        assert.strictEqual(cRes.body.ok, true);
      }

      // Verify historical lap records DB & race results archival + CSV export
      const lapsRec = await httpRequest(port, '/api/records/laps');
      assert.strictEqual(lapsRec.status, 200);
      assert.strictEqual(lapsRec.body.laps.length, 1);
      assert.strictEqual(lapsRec.body.laps[0].driverName, 'Driver One');
      assert.strictEqual(lapsRec.body.laps[0].lapTimeMs, 92450);

      const saveRes = await httpRequest(port, '/api/records/save-current', 'POST', {});
      assert.strictEqual(saveRes.status, 200);
      assert.strictEqual(saveRes.body.ok, true);

      const racesRec = await httpRequest(port, '/api/records/races');
      assert.strictEqual(racesRec.status, 200);
      assert.ok(racesRec.body.races.length >= 1);
      const savedRaceId = racesRec.body.races[0].id;

      const csvLaps = await httpRequest(port, '/api/records/export?type=laps');
      assert.strictEqual(csvLaps.status, 200);
      assert.ok(String(csvLaps.body).includes('Driver One'));
      const csvRace = await httpRequest(port, `/api/records/export?type=race&id=${encodeURIComponent(savedRaceId)}`);
      assert.strictEqual(csvRace.status, 200);
      assert.ok(String(csvRace.body).includes('Driver One'));

      const stopRace = await httpRequest(port, '/api/race/stop', 'POST', { killAllRigs: true });
      assert.strictEqual(stopRace.status, 200);
      assert.strictEqual(stopRace.body.state.running, false);

      // 12. Stage 4: CSP Advanced .ini Tweaks & Raw Override APIs + Stage 4 UI checks
      fs.mkdirSync(path.join(mockInstall, 'extension', 'config'), { recursive: true });
      fs.writeFileSync(path.join(mockInstall, 'extension', 'config', 'extra_fx.ini'), '[BASIC]\r\nENABLED=0\r\n');
      fs.writeFileSync(path.join(mockInstall, 'extension', 'config', 'ffb_tweaks.ini'), '[BASIC]\r\nENABLED=1\r\n[GYRO2]\r\nENABLED=0\r\n');

      const cspGet = await httpRequest(port, '/api/csp');
      assert.strictEqual(cspGet.status, 200);
      assert.strictEqual(cspGet.body.cspInstalled, true);
      assert.ok(cspGet.body.modules.length >= 8);

      const cspMod = await httpRequest(port, '/api/csp/module', 'POST', {
        file: 'extra_fx.ini',
        updates: { BASIC: { ENABLED: '1' } }
      });
      assert.strictEqual(cspMod.status, 200);
      const extraFxMod = cspMod.body.state.modules.find((m) => m.file === 'extra_fx.ini');
      assert.strictEqual(extraFxMod.hasOverride, true);
      assert.strictEqual(extraFxMod.fields.find((f) => f.key === 'ENABLED').value, '1');

      const cspPreset = await httpRequest(port, '/api/csp/preset', 'POST', { presetId: 'sim_pro_ffb' });
      assert.strictEqual(cspPreset.status, 200);
      const ffbMod = cspPreset.body.state.modules.find((m) => m.file === 'ffb_tweaks.ini');
      assert.strictEqual(ffbMod.fields.find((f) => f.section === 'GYRO2' && f.key === 'ENABLED').value, '1');

      const cspRawGet = await httpRequest(port, '/api/csp/raw?file=extra_fx.ini');
      assert.strictEqual(cspRawGet.status, 200);
      assert.strictEqual(cspRawGet.body.hasOverride, true);

      const cspReset = await httpRequest(port, '/api/csp/raw', 'POST', { file: 'extra_fx.ini', reset: true });
      assert.strictEqual(cspReset.status, 200);
      assert.strictEqual(cspReset.body.state.modules.find((m) => m.file === 'extra_fx.ini').hasOverride, false);

      const htmlStr = uiRes.body.toString('utf8');
      assert.ok(htmlStr.includes('floatingRc'));
      assert.ok(htmlStr.includes('tab-csp'));
      assert.ok(htmlStr.includes('homeModeHero'));
      assert.ok(htmlStr.includes('authOverlay'));

      // 13. Guest Read-Only Preview + Admin Login Auth & Sanitization Tests
      // Public request before password setup: preview GETs are sanitized, control/config blocked (401), public setup blocked (403)
      const pubConfigBeforeSetup = await httpRequest(port, '/api/config', 'GET', null, { 'cf-connecting-ip': '1.2.3.4' });
      assert.strictEqual(pubConfigBeforeSetup.status, 401);
      const pubLaunchBeforeSetup = await httpRequest(port, '/api/launch', 'POST', { trackId: 'ebisu_minami', carId: 'ebisu_s15' }, { 'cf-connecting-ip': '1.2.3.4' });
      assert.strictEqual(pubLaunchBeforeSetup.status, 401);
      const pubSetupAttempt = await httpRequest(port, '/api/auth/setup', 'POST', {
        username: 'hacker',
        password: 'password123'
      }, { 'cf-connecting-ip': '1.2.3.4' });
      assert.strictEqual(pubSetupAttempt.status, 403);

      // Local setup succeeds and enables auth + returns HttpOnly session cookie
      const localSetup = await httpRequest(port, '/api/auth/setup', 'POST', {
        username: 'boss',
        password: 'MyStrongPassword88',
        enabled: true
      });
      assert.strictEqual(localSetup.status, 200);
      assert.strictEqual(localSetup.body.ok, true);
      const setupCookie = String((localSetup.headers['set-cookie'] && localSetup.headers['set-cookie'][0]) || '').split(';')[0];
      assert.ok(setupCookie.startsWith('ac_hub_session='));

      // Unauthenticated guest can preview sanitized GETs (NO IPs, NO paths, NO GUIDs),
      // while ALL control actions & sensitive config return 401!
      const guestStatus = await httpRequest(port, '/api/status');
      assert.strictEqual(guestStatus.status, 200);
      assert.strictEqual(guestStatus.body.guestMode, true);
      assert.deepStrictEqual(guestStatus.body.lanUrls, []);
      assert.strictEqual(guestStatus.body.acInstallDir, '');
      assert.strictEqual(guestStatus.body.acDocumentsDir, '');

      const guestRigs = await httpRequest(port, '/api/rigs');
      assert.strictEqual(guestRigs.status, 200);
      assert.deepStrictEqual(guestRigs.body.masterWsUrls, []);
      assert.deepStrictEqual(guestRigs.body.lanIpOptions, []);
      assert.ok(guestRigs.body.rigs.length >= 1);
      assert.strictEqual(guestRigs.body.rigs[0].ip, '');
      assert.strictEqual(guestRigs.body.rigs[0].steamGuid, '');

      const guestRace = await httpRequest(port, '/api/race/status');
      assert.strictEqual(guestRace.status, 200);
      assert.strictEqual(guestRace.body.assettoServerDir, '');
      assert.deepStrictEqual(guestRace.body.lanIpOptions, []);
      assert.deepStrictEqual(guestRace.body.logs, []);

      assert.strictEqual((await httpRequest(port, '/api/config')).status, 401);
      assert.strictEqual((await httpRequest(port, '/api/launch', 'POST', { trackId: 'ebisu_minami', carId: 'ebisu_s15' })).status, 401);
      assert.strictEqual((await httpRequest(port, '/api/rigs/kill', 'POST', { all: true })).status, 401);
      assert.strictEqual((await httpRequest(port, '/api/rigs/rename', 'POST', { rigId: 'sim-01', playerName: 'Hack' })).status, 401);
      assert.strictEqual((await httpRequest(port, '/api/rigs/apply-preset', 'POST', { all: true, profileId: 'pro' })).status, 401);
      assert.strictEqual((await httpRequest(port, '/api/rigs/timer', 'POST', { rigId: 'sim-01', action: 'start', minutes: 10 })).status, 401);
      assert.strictEqual((await httpRequest(port, '/api/records/delete', 'POST', { type: 'lap', id: 'x' })).status, 401);
      assert.strictEqual((await httpRequest(port, '/api/records/laps')).status, 200);
      assert.strictEqual((await httpRequest(port, '/api/records/races')).status, 200);
      assert.strictEqual((await httpRequest(port, '/api/race/start', 'POST', { trackId: 'ebisu_minami' })).status, 401);

      // Guest /ws/ui connects for live spectator view but receives strictly sanitized rig/race payloads
      const guestWsMsg = await new Promise((resolve) => {
        const ws = connectWebSocket(`ws://127.0.0.1:${port}/ws/ui`);
        ws.on('json', (m) => {
          if (m.type === 'rigs_update') { ws.close(); resolve(m); }
        });
        ws.on('error', () => resolve(null));
      });
      assert.ok(guestWsMsg && Array.isArray(guestWsMsg.rigs));
      assert.strictEqual(guestWsMsg.rigs[0].ip, '');
      assert.strictEqual(guestWsMsg.rigs[0].steamGuid, '');

      // Brute-force lockout after 5 wrong password attempts from same IP
      for (let i = 0; i < 5; i++) {
        const badLogin = await httpRequest(port, '/api/auth/login', 'POST', {
          username: 'boss',
          password: 'wrong'
        }, { 'cf-connecting-ip': '9.9.9.9' });
        assert.strictEqual(badLogin.status, 401);
      }
      const lockedLogin = await httpRequest(port, '/api/auth/login', 'POST', {
        username: 'boss',
        password: 'MyStrongPassword88'
      }, { 'cf-connecting-ip': '9.9.9.9' });
      assert.strictEqual(lockedLogin.status, 429);

      // Valid login from another IP succeeds, unlocks full API + IP info, and /api/config hides password hash
      const goodLogin = await httpRequest(port, '/api/auth/login', 'POST', {
        username: 'boss',
        password: 'MyStrongPassword88'
      }, { 'cf-connecting-ip': '8.8.4.4' });
      assert.strictEqual(goodLogin.status, 200);
      assert.strictEqual(goodLogin.body.auth.loggedIn, true);
      assert.strictEqual(goodLogin.body.auth.username, 'boss');
      const loginCookie = String((goodLogin.headers['set-cookie'] && goodLogin.headers['set-cookie'][0]) || '').split(';')[0];
      assert.ok(loginCookie.startsWith('ac_hub_session='));

      const authedCfg = await httpRequest(port, '/api/config', 'GET', null, { Cookie: loginCookie });
      assert.strictEqual(authedCfg.status, 200);
      assert.strictEqual(authedCfg.body.auth.loggedIn, true);
      assert.strictEqual(authedCfg.body.auth.passwordHash, undefined);
      assert.strictEqual(authedCfg.body.auth.sessionSecret, undefined);

      const authedRigs = await httpRequest(port, '/api/rigs', 'GET', null, { Cookie: loginCookie });
      assert.strictEqual(authedRigs.status, 200);
      assert.ok(authedRigs.body.rigs.some((r) => r.steamGuid === '76561198000000001'));

      const authedWsOk = await new Promise((resolve) => {
        const ws = connectWebSocket(`ws://127.0.0.1:${port}/ws/ui`, { headers: { Cookie: loginCookie } });
        ws.on('open', () => { ws.close(); resolve(true); });
        ws.on('error', () => resolve(false));
      });
      assert.strictEqual(authedWsOk, true);

      // Multi-admin management: guest blocked (401), admin adds second admin, second admin logs in, then deletion revokes session
      assert.strictEqual((await httpRequest(port, '/api/auth/users')).status, 401);
      const addStaff = await httpRequest(port, '/api/auth/users', 'POST', {
        username: 'staff01',
        displayName: 'Staff One',
        password: 'StaffPassword99'
      }, { Cookie: loginCookie });
      assert.strictEqual(addStaff.status, 200);
      assert.strictEqual(addStaff.body.action, 'created');
      assert.strictEqual(addStaff.body.users.length, 2);

      const staffLogin = await httpRequest(port, '/api/auth/login', 'POST', {
        username: 'staff01',
        password: 'StaffPassword99'
      }, { 'cf-connecting-ip': '8.8.8.8' });
      assert.strictEqual(staffLogin.status, 200);
      assert.strictEqual(staffLogin.body.displayName, 'Staff One');
      const staffCookie = String((staffLogin.headers['set-cookie'] && staffLogin.headers['set-cookie'][0]) || '').split(';')[0];
      assert.strictEqual((await httpRequest(port, '/api/config', 'GET', null, { Cookie: staffCookie })).status, 200);

      // Removing second admin immediately invalidates their existing session cookie
      const delStaff = await httpRequest(port, '/api/auth/users/delete', 'POST', { username: 'staff01' }, { Cookie: loginCookie });
      assert.strictEqual(delStaff.status, 200);
      assert.strictEqual(delStaff.body.users.length, 1);
      assert.strictEqual((await httpRequest(port, '/api/config', 'GET', null, { Cookie: staffCookie })).status, 401);

      // Cannot delete the last remaining admin
      const delLast = await httpRequest(port, '/api/auth/users/delete', 'POST', { username: 'boss' }, { Cookie: loginCookie });
      assert.strictEqual(delLast.status, 400);
    } finally {
      agent1.stop();
      agent2.stop();
      uiWs.close();
    }

    console.log('ALL STAGE 1, 2, 3 & 4 VERIFICATION TESTS PASSED!');
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
