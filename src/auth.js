'use strict';

const crypto = require('crypto');

const SESSION_COOKIE_NAME = 'ac_hub_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const MAX_FAIL_ATTEMPTS = 5;
const LOCKOUT_MS = 3 * 60 * 1000; // 3 minutes

function base64UrlEncode(bufOrStr) {
  return Buffer.from(bufOrStr).toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function base64UrlDecode(str) {
  let s = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Buffer.from(s, 'base64');
}

function hashPassword(password, saltHex) {
  const salt = saltHex || crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return { salt, hash: derived };
}

function verifyPassword(password, saltHex, expectedHashHex) {
  if (!saltHex || !expectedHashHex) return false;
  try {
    const derived = crypto.scryptSync(String(password), saltHex, 64);
    const expected = Buffer.from(expectedHashHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function createSessionToken(username, secret, ttlMs = SESSION_TTL_MS) {
  const payload = JSON.stringify({
    u: String(username || 'admin'),
    exp: Date.now() + ttlMs
  });
  const encoded = base64UrlEncode(payload);
  const sig = base64UrlEncode(crypto.createHmac('sha256', String(secret)).update(encoded).digest());
  return `${encoded}.${sig}`;
}

function verifySessionToken(token, secret) {
  if (!token || !secret || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const expectedSig = base64UrlEncode(crypto.createHmac('sha256', String(secret)).update(encoded).digest());
  try {
    const a = Buffer.from(sig);
    const b = Buffer.from(expectedSig);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const payload = JSON.parse(base64UrlDecode(encoded).toString('utf8'));
    if (!payload || !payload.exp || Date.now() > Number(payload.exp)) return null;
    return { username: payload.u || 'admin', exp: payload.exp };
  } catch {
    return null;
  }
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

function isFromCloudflarePublic(req) {
  return Boolean(req && req.headers && (req.headers['cf-connecting-ip'] || req.headers['cf-ray']));
}

function getClientIp(req) {
  if (!req) return 'unknown';
  const cfIp = req.headers && req.headers['cf-connecting-ip'];
  if (cfIp) return String(cfIp).trim();
  const xff = req.headers && req.headers['x-forwarded-for'];
  if (xff) return String(xff).split(',')[0].trim();
  return String((req.socket && req.socket.remoteAddress) || 'unknown').replace(/^::ffff:/, '');
}

function isSecureRequest(req) {
  if (!req || !req.headers) return false;
  if (String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https') return true;
  if (req.headers['cf-visitor'] && String(req.headers['cf-visitor']).includes('https')) return true;
  return Boolean(req.socket && req.socket.encrypted);
}

function buildSessionCookieHeader(req, token, clear = false) {
  const parts = [
    `${SESSION_COOKIE_NAME}=${clear ? '' : encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    clear ? 'Max-Age=0' : `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`
  ];
  if (isSecureRequest(req)) parts.push('Secure');
  return parts.join('; ');
}

function normalizeUsers(authCfg) {
  if (!authCfg || typeof authCfg !== 'object') return [];
  if (Array.isArray(authCfg.users) && authCfg.users.length > 0) {
    return authCfg.users
      .filter((u) => u && u.username && u.passwordSalt && u.passwordHash)
      .map((u) => ({
        username: String(u.username).trim(),
        displayName: String(u.displayName || u.username).trim(),
        passwordSalt: String(u.passwordSalt),
        passwordHash: String(u.passwordHash),
        createdAt: u.createdAt || null
      }));
  }
  // Backward compatibility with legacy single-admin config
  if (authCfg.passwordSalt && authCfg.passwordHash) {
    const uname = String(authCfg.username || 'admin').trim() || 'admin';
    return [{
      username: uname,
      displayName: String(authCfg.displayName || uname).trim(),
      passwordSalt: String(authCfg.passwordSalt),
      passwordHash: String(authCfg.passwordHash),
      createdAt: authCfg.createdAt || null
    }];
  }
  return [];
}

function validateUsername(raw) {
  const clean = String(raw || '').trim();
  if (!clean) throw new Error('請輸入管理員帳號名稱');
  if (clean.length > 32) throw new Error('管理員帳號名稱不可超過 32 個字元');
  if (/[\r\n\t]/.test(clean)) throw new Error('管理員帳號名稱包含不合法字元');
  return clean;
}

function createAuthManager(getConfig, persistConfig) {
  const loginFailures = new Map(); // ip -> { count, lockedUntil }

  function getAuthCfg() {
    const cfg = getConfig() || {};
    return cfg.auth && typeof cfg.auth === 'object' ? cfg.auth : {};
  }

  function getUsers() {
    return normalizeUsers(getAuthCfg());
  }

  function listPublicUsers() {
    return getUsers().map((u) => ({
      username: u.username,
      displayName: u.displayName || u.username,
      createdAt: u.createdAt || null
    }));
  }

  function hasPassword() {
    return getUsers().length > 0;
  }

  function isEnabledForRequest(req) {
    const a = getAuthCfg();
    // Always protect requests arriving via Cloudflare Tunnel public domain, even before setup!
    if (isFromCloudflarePublic(req)) return true;
    return Boolean(a.enabled);
  }

  function getSession(req) {
    const a = getAuthCfg();
    const users = getUsers();
    if (!a.sessionSecret || !users.length) return null;
    const cookies = parseCookies(req && req.headers && req.headers.cookie);
    const decoded = verifySessionToken(cookies[SESSION_COOKIE_NAME], a.sessionSecret);
    if (!decoded) return null;
    // Ensure the admin account still exists (deleting an admin immediately revokes their session)
    const exists = users.find((u) => u.username.toLowerCase() === String(decoded.username || '').toLowerCase());
    if (!exists) return null;
    return { username: exists.username, displayName: exists.displayName || exists.username, exp: decoded.exp };
  }

  function isAuthorized(req) {
    if (!isEnabledForRequest(req)) return true;
    return Boolean(getSession(req));
  }

  function getStatus(req) {
    const a = getAuthCfg();
    const viaPublic = isFromCloudflarePublic(req);
    const configured = hasPassword();
    const enabled = isEnabledForRequest(req);
    const session = getSession(req);
    const authed = Boolean(session) || !enabled;
    return {
      enabled: Boolean(a.enabled),
      enforced: enabled,
      configured,
      setupRequired: !configured,
      viaPublic,
      canSetupHere: !configured && !viaPublic,
      loggedIn: Boolean(session),
      username: session ? session.username : '',
      displayName: session ? (session.displayName || session.username) : '',
      users: authed ? listPublicUsers() : []
    };
  }

  function saveUsers(cfg, users, enabled, sessionSecret) {
    const first = users[0] || null;
    cfg.auth = {
      enabled: Boolean(enabled),
      username: first ? first.username : 'admin',
      passwordSalt: first ? first.passwordSalt : '',
      passwordHash: first ? first.passwordHash : '',
      users,
      sessionSecret: sessionSecret || crypto.randomBytes(32).toString('hex')
    };
    persistConfig(cfg);
  }

  function setupOrUpdatePassword({ username, displayName, password, enabled = true }) {
    const cleanUser = validateUsername(username || 'admin');
    const cleanName = String(displayName || '').trim() || cleanUser;
    const cleanPass = String(password || '');
    if (cleanPass.length < 4) {
      throw new Error('管理員密碼至少需要 4 個字元');
    }
    const cfg = getConfig();
    const prevAuth = cfg.auth && typeof cfg.auth === 'object' ? cfg.auth : {};
    const users = normalizeUsers(prevAuth);
    const { salt, hash } = hashPassword(cleanPass);
    const sessionSecret = prevAuth.sessionSecret || crypto.randomBytes(32).toString('hex');

    const idx = users.findIndex((u) => u.username.toLowerCase() === cleanUser.toLowerCase());
    if (idx >= 0) {
      users[idx] = {
        ...users[idx],
        username: cleanUser,
        displayName: String(displayName || '').trim() || users[idx].displayName || cleanUser,
        passwordSalt: salt,
        passwordHash: hash
      };
    } else {
      users.push({
        username: cleanUser,
        displayName: cleanName,
        passwordSalt: salt,
        passwordHash: hash,
        createdAt: new Date().toISOString()
      });
    }

    saveUsers(cfg, users, enabled, sessionSecret);
    return {
      username: cleanUser,
      displayName: cleanName,
      enabled: cfg.auth.enabled,
      users: listPublicUsers(),
      token: createSessionToken(cleanUser, cfg.auth.sessionSecret)
    };
  }

  function addOrUpdateUser({ username, displayName, password }) {
    const cleanUser = validateUsername(username);
    const cleanName = String(displayName || '').trim();
    const cleanPass = String(password || '');
    if (cleanPass.length < 4) {
      throw new Error('管理員密碼至少需要 4 個字元');
    }
    const cfg = getConfig();
    const prevAuth = cfg.auth && typeof cfg.auth === 'object' ? cfg.auth : {};
    const users = normalizeUsers(prevAuth);
    const { salt, hash } = hashPassword(cleanPass);
    const sessionSecret = prevAuth.sessionSecret || crypto.randomBytes(32).toString('hex');

    const idx = users.findIndex((u) => u.username.toLowerCase() === cleanUser.toLowerCase());
    const action = idx >= 0 ? 'updated' : 'created';
    if (idx >= 0) {
      users[idx] = {
        ...users[idx],
        username: cleanUser,
        displayName: cleanName || users[idx].displayName || cleanUser,
        passwordSalt: salt,
        passwordHash: hash
      };
    } else {
      users.push({
        username: cleanUser,
        displayName: cleanName || cleanUser,
        passwordSalt: salt,
        passwordHash: hash,
        createdAt: new Date().toISOString()
      });
    }

    const enabled = prevAuth.enabled !== undefined ? Boolean(prevAuth.enabled) : true;
    saveUsers(cfg, users, enabled, sessionSecret);
    return {
      action,
      username: cleanUser,
      displayName: cleanName || cleanUser,
      users: listPublicUsers()
    };
  }

  function removeUser(username, currentSessionUsername = '') {
    const target = String(username || '').trim();
    if (!target) throw new Error('請指定要刪除的管理員帳號');
    const cfg = getConfig();
    const prevAuth = cfg.auth && typeof cfg.auth === 'object' ? cfg.auth : {};
    const users = normalizeUsers(prevAuth);

    const idx = users.findIndex((u) => u.username.toLowerCase() === target.toLowerCase());
    if (idx < 0) throw new Error(`找不到管理員帳號「${target}」`);
    if (users.length <= 1) {
      throw new Error('至少須保留一位管理員帳號，無法刪除最後一位管理員');
    }
    if (currentSessionUsername && users[idx].username.toLowerCase() === String(currentSessionUsername).toLowerCase()) {
      throw new Error('無法刪除目前正在登入中的帳號，請使用其他管理員帳號登入後再刪除');
    }

    const removed = users[idx].username;
    users.splice(idx, 1);
    saveUsers(cfg, users, prevAuth.enabled !== false, prevAuth.sessionSecret);
    return {
      removed,
      users: listPublicUsers()
    };
  }

  function toggleAuthEnabled(enabled) {
    const cfg = getConfig();
    const prevAuth = cfg.auth && typeof cfg.auth === 'object' ? cfg.auth : {};
    const users = normalizeUsers(prevAuth);
    if (enabled && !users.length) {
      throw new Error('請先設定管理員密碼再啟用登入保護');
    }
    saveUsers(cfg, users, Boolean(enabled), prevAuth.sessionSecret);
    return { enabled: cfg.auth.enabled };
  }

  function attemptLogin(req, username, password) {
    const ip = getClientIp(req);
    const now = Date.now();
    const rec = loginFailures.get(ip);
    if (rec && rec.lockedUntil && now < rec.lockedUntil) {
      const remainSec = Math.ceil((rec.lockedUntil - now) / 1000);
      return { ok: false, statusCode: 429, error: `嘗試次數過多，請於 ${remainSec} 秒後再試` };
    }

    const a = getAuthCfg();
    const users = getUsers();
    if (!users.length) {
      return {
        ok: false,
        statusCode: 403,
        error: '尚未設定管理員密碼，請先於主控電腦本機 (http://localhost:3000) 建立管理員帳密'
      };
    }

    const inputUser = String(username || '').trim().toLowerCase();
    const matchedUser = users.find((u) => u.username.toLowerCase() === inputUser);
    const passOk = Boolean(matchedUser && verifyPassword(password, matchedUser.passwordSalt, matchedUser.passwordHash));

    if (!passOk) {
      const nextCount = (rec && (!rec.lockedUntil || now >= rec.lockedUntil) ? rec.count : 0) + 1;
      const lockedUntil = nextCount >= MAX_FAIL_ATTEMPTS ? now + LOCKOUT_MS : 0;
      loginFailures.set(ip, { count: nextCount, lockedUntil });
      const left = Math.max(0, MAX_FAIL_ATTEMPTS - nextCount);
      return {
        ok: false,
        statusCode: 401,
        error: left > 0 ? `帳號或密碼錯誤（剩餘 ${left} 次機會）` : '密碼錯誤次數過多，已暫時鎖定 3 分鐘'
      };
    }

    loginFailures.delete(ip);
    const token = createSessionToken(matchedUser.username, a.sessionSecret);
    return {
      ok: true,
      username: matchedUser.username,
      displayName: matchedUser.displayName || matchedUser.username,
      token,
      setCookie: buildSessionCookieHeader(req, token, false)
    };
  }

  return {
    getStatus,
    getSession,
    isAuthorized,
    hasPassword,
    listPublicUsers,
    isFromCloudflarePublic,
    setupOrUpdatePassword,
    addOrUpdateUser,
    removeUser,
    toggleAuthEnabled,
    attemptLogin,
    buildSessionCookieHeader
  };
}

module.exports = {
  SESSION_COOKIE_NAME,
  hashPassword,
  verifyPassword,
  createSessionToken,
  verifySessionToken,
  parseCookies,
  createAuthManager
};
