'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');

const ROOT_DIR = path.resolve(__dirname, '..');
const CFG_PATH = process.env.AC_AGENT_CONFIG || path.join(ROOT_DIR, 'agent-config.json');

function loadExisting() {
  if (!fs.existsSync(CFG_PATH)) return {};
  try {
    return JSON.parse(fs.readFileSync(CFG_PATH, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return {};
  }
}

function normalizeMasterUrl(input) {
  const raw = String(input || '').trim();
  if (!raw) return '';
  if (/^wss?:\/\//i.test(raw)) {
    return raw.endsWith('/ws/agent') ? raw : `${raw.replace(/\/+$/, '')}/ws/agent`;
  }
  if (/^https?:\/\//i.test(raw)) {
    const ws = raw.replace(/^http/i, 'ws').replace(/\/+$/, '');
    return ws.endsWith('/ws/agent') ? ws : `${ws}/ws/agent`;
  }
  const hostPort = raw.includes(':') ? raw : `${raw}:3000`;
  return `ws://${hostPort}/ws/agent`;
}

function extractDefaultHost(masterUrl) {
  if (!masterUrl) return '';
  const m = String(masterUrl).match(/^wss?:\/\/([^/]+)/i);
  return m ? m[1].replace(/:3000$/, '') : '';
}

function createPrompter() {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });
  const bufferedLines = [];
  let waitingResolver = null;
  let closed = false;

  rl.on('line', (line) => {
    if (waitingResolver) {
      const resolve = waitingResolver;
      waitingResolver = null;
      resolve(line.trim());
    } else {
      bufferedLines.push(line.trim());
    }
  });

  rl.on('close', () => {
    closed = true;
    if (waitingResolver) {
      const resolve = waitingResolver;
      waitingResolver = null;
      resolve('');
    }
  });

  function ask(question) {
    process.stdout.write(question);
    if (bufferedLines.length > 0) {
      const next = bufferedLines.shift();
      process.stdout.write('\n');
      return Promise.resolve(next);
    }
    if (closed) {
      process.stdout.write('\n');
      return Promise.resolve('');
    }
    return new Promise((resolve) => {
      waitingResolver = resolve;
    });
  }

  return { ask, close: () => rl.close() };
}

async function main() {
  const existing = loadExisting();
  const defaultHost = extractDefaultHost(existing.masterUrl) || '192.168.1.100';
  const defaultName = existing.name || os.hostname();
  const defaultPlayer = existing.playerName || defaultName;

  console.log('====================================================');
  console.log('  AC RACE HUB - 模擬器機台 (Rig Agent) 設定精靈');
  console.log('====================================================');
  console.log('');

  const prompter = createPrompter();

  try {
    const ipAns = await prompter.ask(
      `1. 請輸入主控電腦 (Master) 的 IP 或網址 (直接按 Enter 預設 ${defaultHost}): `
    );
    const masterUrl = normalizeMasterUrl(ipAns || defaultHost);

    const nameAns = await prompter.ask(
      `2. 請輸入這台機台的名稱 (直接按 Enter 預設 ${defaultName}): `
    );
    const name = nameAns || defaultName;

    const playerAns = await prompter.ask(
      `3. 請輸入預設車手名稱 (直接按 Enter 預設 ${defaultPlayer}): `
    );
    const playerName = playerAns || defaultPlayer;

    const cfg = {
      masterUrl,
      rigId: existing.rigId || '',
      name,
      playerName,
      steamGuid: existing.steamGuid || '',
      acInstallDir: existing.acInstallDir || '',
      acDocumentsDir: existing.acDocumentsDir || '',
      heartbeatMs: existing.heartbeatMs || 3000
    };

    fs.writeFileSync(CFG_PATH, JSON.stringify(cfg, null, 2) + '\n', 'utf8');

    console.log('');
    console.log(`[完成] 已寫入 ${CFG_PATH}`);
    console.log(`  Master: ${cfg.masterUrl}`);
    console.log(`  機台名稱: ${cfg.name}`);
    console.log(`  車手名稱: ${cfg.playerName}`);
    console.log('');
    console.log('現在可以直接雙擊 start-agent.bat 連線至主控電腦！');
  } finally {
    prompter.close();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[錯誤]', err && err.message ? err.message : err);
    process.exitCode = 1;
  });
}

module.exports = { normalizeMasterUrl };
