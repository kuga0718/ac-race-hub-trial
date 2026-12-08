'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const { safeReadJson } = require('./scanner');

const AC_ROOT_FOLDERS = new Set(['content', 'apps', 'extension', 'system', 'sdk', 'cfg']);

function findFirstExisting(candidates) {
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

function findInPath(exeName) {
  const pathEnv = process.env.PATH || process.env.Path || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, exeName);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function detectExtractors() {
  const sevenZip =
    findInPath('7z.exe') ||
    findInPath('7za.exe') ||
    findFirstExisting([
      'C:\\Program Files\\7-Zip\\7z.exe',
      'C:\\Program Files (x86)\\7-Zip\\7z.exe'
    ]);

  const unrar =
    findInPath('unrar.exe') ||
    findFirstExisting([
      'C:\\Program Files\\WinRAR\\UnRAR.exe',
      'C:\\Program Files (x86)\\WinRAR\\UnRAR.exe',
      'C:\\Program Files\\WinRAR\\WinRAR.exe'
    ]);

  const tar =
    findInPath('tar.exe') ||
    findFirstExisting(['C:\\Windows\\System32\\tar.exe']) ||
    findInPath('tar');

  return { sevenZip, unrar, tar };
}

function extractArchive(archivePath, destDir, originalFilename) {
  fs.mkdirSync(destDir, { recursive: true });
  const ext = path.extname(originalFilename || archivePath).toLowerCase();
  const extractors = detectExtractors();

  if (!['.zip', '.rar', '.7z'].includes(ext)) {
    throw new Error(`不支援的壓縮格式：${ext || '(無副檔名)'}，僅支援 .zip / .rar / .7z`);
  }

  // Prefer 7-Zip for all three formats (.zip / .rar / .7z)
  if (extractors.sevenZip) {
    execFileSync(extractors.sevenZip, ['x', '-y', `-o${destDir}`, archivePath], {
      stdio: 'pipe',
      windowsHide: true
    });
    return { extractor: '7-Zip', ext };
  }

  // WinRAR / UnRAR for .rar
  if (ext === '.rar' && extractors.unrar) {
    execFileSync(extractors.unrar, ['x', '-o+', '-y', archivePath, destDir + path.sep], {
      stdio: 'pipe',
      windowsHide: true
    });
    return { extractor: 'UnRAR', ext };
  }

  // Windows built-in bsdtar handles .zip (and often .7z)
  if ((ext === '.zip' || ext === '.7z') && extractors.tar) {
    execFileSync(extractors.tar, ['-xf', archivePath, '-C', destDir], {
      stdio: 'pipe',
      windowsHide: true
    });
    return { extractor: 'bsdtar', ext };
  }

  throw new Error(`本機缺少解壓縮工具來處理 ${ext} 檔案，請安裝 7-Zip（https://www.7-zip.org/）`);
}

function listEntries(dirPath) {
  try {
    return fs.readdirSync(dirPath, { withFileTypes: true }).filter((d) => !d.name.startsWith('__MACOSX') && d.name !== '.DS_Store');
  } catch {
    return [];
  }
}

function isCarDir(dirPath) {
  if (fs.existsSync(path.join(dirPath, 'ui', 'ui_car.json'))) return true;
  const hasSkins = fs.existsSync(path.join(dirPath, 'skins'));
  const hasDataOrKn5 =
    fs.existsSync(path.join(dirPath, 'data.acd')) ||
    fs.existsSync(path.join(dirPath, 'data')) ||
    listEntries(dirPath).some((d) => d.isFile() && d.name.toLowerCase().endsWith('.kn5'));
  return hasSkins && hasDataOrKn5;
}

function isTrackDir(dirPath) {
  const uiDir = path.join(dirPath, 'ui');
  if (fs.existsSync(path.join(uiDir, 'ui_track.json'))) return true;
  if (fs.existsSync(uiDir)) {
    const subs = listEntries(uiDir).filter((d) => d.isDirectory());
    if (subs.some((s) => fs.existsSync(path.join(uiDir, s.name, 'ui_track.json')))) return true;
  }
  return listEntries(dirPath).some((d) => d.isFile() && /^models.*\.ini$/i.test(d.name));
}

function hasAcRootLayout(dirPath) {
  const dirs = listEntries(dirPath).filter((d) => d.isDirectory());
  return dirs.some((d) => AC_ROOT_FOLDERS.has(d.name.toLowerCase()));
}

function copyDirMerge(srcDir, destDir) {
  let count = 0;
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of listEntries(srcDir)) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      count += copyDirMerge(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
      count += 1;
    }
  }
  return count;
}

function copyModItemDir(src, dest, cleanReplace = false) {
  if (cleanReplace) {
    if (fs.existsSync(dest)) {
      fs.rmSync(dest, { recursive: true, force: true });
    }
    const parentDir = path.dirname(dest);
    const parentName = path.basename(parentDir).toLowerCase();
    if (parentName === 'cars' || parentName === 'tracks') {
      const disabledSibling = path.join(path.dirname(parentDir), `${parentName}_disabled`, path.basename(dest));
      if (fs.existsSync(disabledSibling)) {
        fs.rmSync(disabledSibling, { recursive: true, force: true });
      }
    }
  }
  return copyDirMerge(src, dest);
}

function detectAndInstall(stagingDir, acInstallDir, fallbackName, options = {}) {
  const cleanReplace = Boolean(options.cleanReplace);
  const installed = [];

  // Unwrap single wrapper folder chains (up to 4 levels deep) unless current level is already recognizable
  let current = stagingDir;
  for (let depth = 0; depth < 4; depth++) {
    if (hasAcRootLayout(current) || isCarDir(current) || isTrackDir(current)) break;
    const entries = listEntries(current);
    const subdirs = entries.filter((e) => e.isDirectory());
    const files = entries.filter((e) => e.isFile());
    if (subdirs.length === 1 && files.length === 0) {
      current = path.join(current, subdirs[0].name);
    } else {
      break;
    }
  }

  // Case 1: Full AC root layout (contains content/, apps/, extension/, system/)
  if (hasAcRootLayout(current)) {
    for (const entry of listEntries(current)) {
      if (!entry.isDirectory()) continue;
      const lower = entry.name.toLowerCase();
      if (!AC_ROOT_FOLDERS.has(lower)) continue;

      const srcRoot = path.join(current, entry.name);
      const destRoot = path.join(acInstallDir, lower);

      // Record granular car/track names if inside content/
      if (lower === 'content') {
        const carsDir = path.join(srcRoot, 'cars');
        if (fs.existsSync(carsDir)) {
          for (const c of listEntries(carsDir).filter((x) => x.isDirectory())) {
            const cSrc = path.join(carsDir, c.name);
            const cDest = path.join(destRoot, 'cars', c.name);
            const filesCopied = copyModItemDir(cSrc, cDest, cleanReplace && isCarDir(cSrc));
            installed.push({ type: 'car', id: c.name, target: `content/cars/${c.name}`, filesCopied });
          }
        }
        const tracksDir = path.join(srcRoot, 'tracks');
        if (fs.existsSync(tracksDir)) {
          for (const t of listEntries(tracksDir).filter((x) => x.isDirectory())) {
            const tSrc = path.join(tracksDir, t.name);
            const tDest = path.join(destRoot, 'tracks', t.name);
            const filesCopied = copyModItemDir(tSrc, tDest, cleanReplace && isTrackDir(tSrc));
            installed.push({ type: 'track', id: t.name, target: `content/tracks/${t.name}`, filesCopied });
          }
        }
        const otherContent = listEntries(srcRoot)
          .filter((x) => x.isDirectory() && !['cars', 'tracks'].includes(x.name.toLowerCase()));
        for (const o of otherContent) {
          const filesCopied = copyDirMerge(path.join(srcRoot, o.name), path.join(destRoot, o.name));
          installed.push({ type: 'content', id: o.name, target: `content/${o.name}`, filesCopied });
        }
      } else {
        const filesCopied = copyDirMerge(srcRoot, destRoot);
        installed.push({ type: lower, id: lower, target: lower, filesCopied });
      }
    }
    return installed;
  }

  // Case 2: Current folder is itself a car or track
  const cleanFallback = String(fallbackName || 'mod')
    .replace(/\.(zip|rar|7z)$/i, '')
    .replace(/[^a-zA-Z0-9._-]/g, '_');

  if (isCarDir(current)) {
    const carId = current === stagingDir ? cleanFallback : path.basename(current);
    const dest = path.join(acInstallDir, 'content', 'cars', carId);
    const filesCopied = copyModItemDir(current, dest, cleanReplace);
    installed.push({ type: 'car', id: carId, target: `content/cars/${carId}`, filesCopied });
    return installed;
  }

  if (isTrackDir(current)) {
    const trackId = current === stagingDir ? cleanFallback : path.basename(current);
    const dest = path.join(acInstallDir, 'content', 'tracks', trackId);
    const filesCopied = copyModItemDir(current, dest, cleanReplace);
    installed.push({ type: 'track', id: trackId, target: `content/tracks/${trackId}`, filesCopied });
    return installed;
  }

  // Case 3: Pack of multiple car/track folders or nested AC roots
  for (const entry of listEntries(current)) {
    if (!entry.isDirectory()) continue;
    const subPath = path.join(current, entry.name);
    if (isCarDir(subPath)) {
      const dest = path.join(acInstallDir, 'content', 'cars', entry.name);
      const filesCopied = copyModItemDir(subPath, dest, cleanReplace);
      installed.push({ type: 'car', id: entry.name, target: `content/cars/${entry.name}`, filesCopied });
    } else if (isTrackDir(subPath)) {
      const dest = path.join(acInstallDir, 'content', 'tracks', entry.name);
      const filesCopied = copyModItemDir(subPath, dest, cleanReplace);
      installed.push({ type: 'track', id: entry.name, target: `content/tracks/${entry.name}`, filesCopied });
    } else if (hasAcRootLayout(subPath)) {
      installed.push(...detectAndInstall(subPath, acInstallDir, entry.name, options));
    }
  }

  return installed;
}

function installModArchive(acInstallDir, archiveFilePath, originalFilename, options = {}) {
  if (!acInstallDir || !fs.existsSync(path.join(acInstallDir, 'content'))) {
    throw new Error('請先設定有效的 Assetto Corsa 安裝路徑');
  }
  const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-hub-mod-'));
  try {
    const { extractor } = extractArchive(archiveFilePath, stagingDir, originalFilename);
    const installed = detectAndInstall(stagingDir, acInstallDir, originalFilename, options);
    if (!installed.length) {
      throw new Error('解壓縮完成，但無法自動辨識其中的車輛／賽道／content 結構，請確認壓縮檔內容');
    }
    return {
      ok: true,
      extractor,
      filename: originalFilename,
      installed
    };
  } finally {
    try {
      fs.rmSync(stagingDir, { recursive: true, force: true });
    } catch {
      // Ignore temp cleanup failure
    }
  }
}

function validateModId(id) {
  if (!id || typeof id !== 'string' || id.includes('..') || id.includes('/') || id.includes('\\')) {
    throw new Error('不合法的模組代碼');
  }
}

function scanManagedDir(dirPath, type, enabled) {
  if (!dirPath || !fs.existsSync(dirPath)) return [];
  const items = [];
  for (const entry of listEntries(dirPath)) {
    if (!entry.isDirectory()) continue;
    const id = entry.name;
    const full = path.join(dirPath, id);
    let name = id;
    let brand = '';
    if (type === 'car') {
      const ui = safeReadJson(path.join(full, 'ui', 'ui_car.json'));
      if (ui && ui.name) name = ui.name;
      if (ui && ui.brand) brand = ui.brand;
      // Skip empty ghost dirs
      if (!ui && !fs.existsSync(path.join(full, 'skins'))) continue;
    } else {
      const uiDir = path.join(full, 'ui');
      const rootUi = safeReadJson(path.join(uiDir, 'ui_track.json'));
      if (rootUi && rootUi.name) {
        name = rootUi.name;
      } else if (fs.existsSync(uiDir)) {
        const firstSub = listEntries(uiDir).find((d) => d.isDirectory() && fs.existsSync(path.join(uiDir, d.name, 'ui_track.json')));
        if (firstSub) {
          const subUi = safeReadJson(path.join(uiDir, firstSub.name, 'ui_track.json'));
          if (subUi && subUi.name) name = subUi.name;
        }
      }
    }
    let mtime = null;
    try {
      mtime = fs.statSync(full).mtime.toISOString();
    } catch {
      // ignore
    }
    items.push({
      type,
      id,
      name,
      brand,
      enabled,
      isKunos: id.startsWith('ks_'),
      updatedAt: mtime
    });
  }
  return items;
}

function listManagedMods(acInstallDir) {
  if (!acInstallDir || !fs.existsSync(path.join(acInstallDir, 'content'))) {
    return { extractors: detectExtractors(), cars: [], tracks: [] };
  }
  const contentDir = path.join(acInstallDir, 'content');
  const cars = [
    ...scanManagedDir(path.join(contentDir, 'cars'), 'car', true),
    ...scanManagedDir(path.join(contentDir, 'cars_disabled'), 'car', false)
  ].sort((a, b) => a.name.localeCompare(b.name));

  const tracks = [
    ...scanManagedDir(path.join(contentDir, 'tracks'), 'track', true),
    ...scanManagedDir(path.join(contentDir, 'tracks_disabled'), 'track', false)
  ].sort((a, b) => a.name.localeCompare(b.name));

  return {
    extractors: detectExtractors(),
    cars,
    tracks
  };
}

function moveFolderSafe(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    fs.renameSync(src, dest);
  } catch {
    fs.cpSync(src, dest, { recursive: true });
    fs.rmSync(src, { recursive: true, force: true });
  }
}

function toggleMod(acInstallDir, type, id, enable) {
  if (!['car', 'track'].includes(type)) throw new Error('不支援的模組類型');
  validateModId(id);
  const folderBase = type === 'car' ? 'cars' : 'tracks';
  const enabledPath = path.join(acInstallDir, 'content', folderBase, id);
  const disabledPath = path.join(acInstallDir, 'content', `${folderBase}_disabled`, id);

  if (enable) {
    if (!fs.existsSync(disabledPath)) throw new Error('找不到已停用的模組資料夾');
    if (fs.existsSync(enabledPath)) throw new Error('目標啟用資料夾已存在同名模組');
    moveFolderSafe(disabledPath, enabledPath);
    return { ok: true, type, id, enabled: true };
  } else {
    if (!fs.existsSync(enabledPath)) throw new Error('找不到啟用中的模組資料夾');
    if (fs.existsSync(disabledPath)) throw new Error('停用區已存在同名模組');
    moveFolderSafe(enabledPath, disabledPath);
    return { ok: true, type, id, enabled: false };
  }
}

function deleteMod(acInstallDir, type, id, isDisabled) {
  if (!['car', 'track'].includes(type)) throw new Error('不支援的模組類型');
  validateModId(id);
  const folderBase = type === 'car' ? 'cars' : 'tracks';
  const dirName = isDisabled ? `${folderBase}_disabled` : folderBase;
  const root = path.resolve(acInstallDir, 'content', dirName);
  const target = path.resolve(root, id);

  if (!target.startsWith(root + path.sep) || !fs.existsSync(target)) {
    throw new Error('找不到指定的模組資料夾');
  }
  fs.rmSync(target, { recursive: true, force: true });
  return { ok: true, type, id, deleted: true };
}

function packModItemToZip(acInstallDir, type, id) {
  if (!acInstallDir) throw new Error('尚未設定 Assetto Corsa 遊戲安裝路徑');
  if (!['car', 'track'].includes(type)) throw new Error('不支援的模組類型');
  validateModId(id);

  const folderBase = type === 'car' ? 'cars' : 'tracks';
  const root = path.resolve(acInstallDir, 'content', folderBase);
  const target = path.resolve(root, id);
  if (!target.startsWith(root + path.sep) || !fs.existsSync(target)) {
    throw new Error(`找不到可打包的模組資料夾：content/${folderBase}/${id}`);
  }

  const extractors = detectExtractors();
  const relPath = path.join('content', folderBase, id);
  const zipPath = path.join(
    os.tmpdir(),
    `ac-mod-sync-${type}-${id}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.zip`
  );

  if (extractors.sevenZip) {
    execFileSync(extractors.sevenZip, ['a', '-tzip', '-mx=1', '-y', zipPath, relPath], {
      cwd: acInstallDir,
      stdio: 'pipe',
      windowsHide: true
    });
  } else if (extractors.tar) {
    execFileSync(extractors.tar, ['-a', '-cf', zipPath, '-C', acInstallDir, relPath], {
      stdio: 'pipe',
      windowsHide: true
    });
  } else {
    throw new Error('找不到可用的打包工具（需要 7-Zip 或 Windows 內建 tar.exe）');
  }

  if (!fs.existsSync(zipPath)) {
    throw new Error('模組打包失敗，未產生壓縮檔');
  }
  const sizeBytes = fs.statSync(zipPath).size;
  return {
    zipPath,
    filename: `${type}_${id}.zip`,
    sizeBytes
  };
}

module.exports = {
  detectExtractors,
  installModArchive,
  packModItemToZip,
  listManagedMods,
  toggleMod,
  deleteMod
};
