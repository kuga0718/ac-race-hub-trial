'use strict';

const fs = require('fs');
const path = require('path');

const SESSION_TYPE_LABELS = {
  P: '練習賽 (Practice)',
  Q: '排位賽 (Qualify)',
  R: '正賽 (Race)',
  O: '多人連線 (Online)',
  H: '計時賽 (Hotlap)',
  D: '甩尾 (Drift)'
};

function parseReplayMeta(fileName) {
  // Example: AC_191126-213536_O_rss_gtm_macca_72_evo_v8_spa_layout_f1_2025.acreplay
  const base = fileName.replace(/\.acreplay$/i, '');
  const m = base.match(/^AC_(\d{2})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})_([A-Z])_(.+)$/);
  if (!m) {
    return {
      displayName: base,
      sessionLabel: '重播',
      recordedHint: ''
    };
  }
  const [, dd, mm, yy, hh, mi, ss, mode, rest] = m;
  return {
    displayName: rest.replace(/_/g, ' '),
    sessionLabel: SESSION_TYPE_LABELS[mode] || mode,
    recordedHint: `20${yy}-${mm}-${dd} ${hh}:${mi}:${ss}`
  };
}

function scanReplayDir(dirPath, isTemp) {
  if (!dirPath || !fs.existsSync(dirPath)) return [];
  const items = [];
  let entries = [];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    // Skip hidden/system/log files
    if (entry.name.startsWith('.') || entry.name.toLowerCase().endsWith('.ini')) continue;
    const fullPath = path.join(dirPath, entry.name);
    let stat;
    try {
      stat = fs.statSync(fullPath);
    } catch {
      continue;
    }
    const meta = parseReplayMeta(entry.name);
    items.push({
      fileName: entry.name,
      relativePath: isTemp ? `temp/${entry.name}` : entry.name,
      isTemp,
      sizeBytes: stat.size,
      mtime: stat.mtime.toISOString(),
      ...meta
    });
  }
  return items;
}

function listReplays(acDocumentsDir) {
  if (!acDocumentsDir) return [];
  const replayRoot = path.join(acDocumentsDir, 'replay');
  const saved = scanReplayDir(replayRoot, false);
  const temp = scanReplayDir(path.join(replayRoot, 'temp'), true);
  return [...saved, ...temp].sort((a, b) => new Date(b.mtime) - new Date(a.mtime));
}

function resolveReplaySafe(acDocumentsDir, relativePath) {
  if (!acDocumentsDir) throw new Error('尚未設定 Assetto Corsa 文件夾路徑');
  const replayRoot = path.resolve(acDocumentsDir, 'replay');
  const safeRel = String(relativePath || '').replace(/\//g, path.sep);
  const target = path.resolve(replayRoot, safeRel);
  if (!safeRel || !target.startsWith(replayRoot + path.sep) || !fs.existsSync(target)) {
    throw new Error('找不到指定的重播檔案');
  }
  return { replayRoot, target };
}

function saveTempReplay(acDocumentsDir, relativePath, customName) {
  const { replayRoot, target } = resolveReplaySafe(acDocumentsDir, relativePath);
  const originalBase = path.basename(target);
  const ext = path.extname(originalBase) || '.acreplay';
  let destName = originalBase;
  if (customName && String(customName).trim()) {
    const clean = String(customName)
      .trim()
      .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
      .slice(0, 80);
    destName = clean.toLowerCase().endsWith(ext.toLowerCase()) ? clean : `${clean}${ext}`;
  }
  const destPath = path.join(replayRoot, destName);
  fs.mkdirSync(replayRoot, { recursive: true });
  fs.copyFileSync(target, destPath);
  return { ok: true, fileName: destName, relativePath: destName };
}

function deleteReplay(acDocumentsDir, relativePath) {
  const { target } = resolveReplaySafe(acDocumentsDir, relativePath);
  fs.unlinkSync(target);
  return { ok: true, deleted: relativePath };
}

module.exports = {
  listReplays,
  saveTempReplay,
  deleteReplay
};
