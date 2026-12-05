'use strict';
// Privileged operations require a volume-only key, separate from inference keys.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { startLogin, startEmailLogin } = require('./login');
const { request, readText } = require('./relay');
const configMod = require('./config');
const logMod = require('./log');
const modelsMod = require('./models');
const clientsMod = require('./clients');
const sub2apiMod = require('./sub2api');
const accountsMod = require('./accounts');
const rosterMod = require('./roster');
const spaceCreditMod = require('./space-credit');
const { registerAccountHandlers } = require('./panel-accounts');
const { registerModelHandlers } = require('./panel-models');
const { registerSpaceHandlers } = require('./panel-space');
const { registerLoginHandlers } = require('./panel-login');

const defaultBridge = {
  ...configMod,
  ...logMod,
  ...modelsMod,
  ...clientsMod,
  ...sub2apiMod,
  ...accountsMod,
  ...rosterMod,
  ...spaceCreditMod,
};

const rootOf = (cfg) => path.dirname(path.resolve(cfg._config_path || process.env.MIRASIM_CONFIG || 'config.json'));
const denied = (message) => Object.assign(Error(message), { publicMessage: message });
const PROFILE_RE = /^[a-z][a-z0-9_-]{0,39}$/;

const OPERATION_META = Object.freeze({
  status: { readOnly: true },
  logs: { readOnly: true },
  usage: { readOnly: true },
  'usage/pricing': { readOnly: false },
  accounts: { readOnly: true },
  'membership/refresh': { readOnly: true },
  'window-keeper': { readOnly: false, readWhenMissing: 'enabled' },
  'window-keeper/check': { readOnly: false },
  'account/access': { readOnly: true },
  'account/check': { readOnly: true },
  'account/check/status': { readOnly: true },
  summary: { readOnly: true },
  profiles: { readOnly: true },
  'space-credit': { readOnly: true },
  'space-pool': { readOnly: false },
  'space-members': { readOnly: true },
  'space-delete': { readOnly: false },
  'space-transfer': { readOnly: false },
  'space-backend': { readOnly: true },
  reauth: { readOnly: true },
  'profile/info': { readOnly: true, internal: true },
  'account/host': { readOnly: false },
  'account/unhost': { readOnly: false },
  'account/pause': { readOnly: false },
  'account/resume': { readOnly: false },
  groups: { readOnly: true },
  codex: { readOnly: false, readWhenMissing: 'enabled' },
  models: { readOnly: true },
  settings: { readOnly: false },
  'models/family': { readOnly: false },
  model: { readOnly: false },
  test: { readOnly: false },
  'account/import': { readOnly: false },
  'login/cancel': { readOnly: false },
  'login/start': { readOnly: false },
  'login/complete': { readOnly: false },
  'login/status': { readOnly: true },
});
const OPERATIONS = Object.freeze(Object.keys(OPERATION_META).filter((op) => !OPERATION_META[op].internal));
const READ_OPS = Object.freeze(OPERATIONS.filter((op) => OPERATION_META[op].readOnly));

function loadPanelAssets() {
  const manifestPath = path.join(__dirname, '../manifest.json');
  const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const assets = {};
  for (const [route, [file, mime]] of Object.entries(raw.panel_assets || {})) {
    assets[route] = [file, mime.startsWith('text/') ? `${mime}; charset=utf-8` : mime];
  }
  return assets;
}

const ASSETS = loadPanelAssets();

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'none'; connect-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

// Parsed asset bytes, keyed by absolute path. Panel polling hits the same handful of
// files every few seconds; stat-gate the cache so JS/CSS is never re-read or
// re-gzipped unless the file actually changed.
const assetCache = new Map();
const panelKeyCache = new Map();
const persistQueues = new Map();
const missingAssets = new Set();

function warnOnce(message) {
  if (missingAssets.has(message)) return;
  missingAssets.add(message);
  process.stdout.write(`[panel] WARN ${message}\n`);
}

function loadAsset(full) {
  const st = fs.statSync(full);
  const hit = assetCache.get(full);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit;
  const raw = fs.readFileSync(full);
  const entry = {
    mtimeMs: st.mtimeMs, size: st.size,
    etag: '"' + crypto.createHash('sha256').update(raw).digest('hex').slice(0, 32) + '"',
    raw, gzip: null,
  };
  assetCache.set(full, entry);
  return entry;
}

function acceptsGzip(header) {
  if (typeof header !== 'string') return false;
  let explicit = null, wildcard = null;
  for (const part of header.split(',')) {
    const [token, ...params] = part.trim().toLowerCase().split(';');
    const qParam = params.map((p) => p.trim()).find((p) => p.startsWith('q='));
    const q = qParam === undefined ? 1 : Number(qParam.slice(2));
    if (Number.isNaN(q)) continue;
    if (token === 'gzip') explicit = q;
    else if (token === '*' && wildcard === null) wildcard = q;
  }
  // RFC 9110: an explicit gzip entry wins over the * wildcard.
  return (explicit === null ? wildcard ?? 0 : explicit) > 0;
}

function matchesEtag(header, etag) {
  if (typeof header !== 'string') return false;
  return header.split(',').some((value) => {
    const candidate = value.trim();
    if (candidate === '*') return true;
    return (candidate.startsWith('W/') ? candidate.slice(2) : candidate) === etag;
  });
}

function page(res, route = '/panel', req = res && res.req) {
  if (!res || res.writableEnded || res.destroyed) return;
  const asset = typeof route === 'string' && Object.hasOwn(ASSETS, route) ? ASSETS[route] : null;
  if (!asset) { res.writeHead(404); return res.end(); }
  const full = path.join(__dirname, '../web', asset[0]);
  let entry;
  try { entry = loadAsset(full); }
  catch { warnOnce(`panel asset missing: web/${asset[0]}`); res.writeHead(404); return res.end(); }
  if (asset[0] === 'index.html') {
    // The shell names the asset URLs; browsers must never cache it, while the server
    // still avoids re-reading disk via stat-gated loadAsset().
    res.writeHead(200, { 'content-type': asset[1], 'cache-control': 'no-store', 'content-length': entry.raw.length, ...SECURITY_HEADERS });
    return res.end(entry.raw);
  }
  // Text assets are compressed for clients that accept it, so the response varies on that header.
  const compressible = /^text\//.test(asset[1]);
  const headers = { 'cache-control': 'no-cache', etag: entry.etag, ...(compressible ? { vary: 'accept-encoding' } : {}), ...SECURITY_HEADERS };
  if (matchesEtag(req && req.headers && req.headers['if-none-match'], entry.etag)) { res.writeHead(304, headers); return res.end(); }
  let body = entry.raw;
  if (compressible && req && acceptsGzip(req.headers && req.headers['accept-encoding'])) {
    if (entry.gzip === null) {
      const packed = zlib.gzipSync(entry.raw, { level: 6 });
      entry.gzip = packed.length < entry.raw.length ? packed : false;
    }
    if (entry.gzip) { headers['content-encoding'] = 'gzip'; body = entry.gzip; }
  }
  res.writeHead(200, { 'content-type': asset[1], 'content-length': body.length, ...headers });
  res.end(body);
}

const MAX_PANEL_KEY_CACHE = 64;
const MAX_PANEL_KEY_BYTES = 4096;
const MAX_PANEL_BODY_BYTES = 160000;
const PANEL_KEY_RE = /^[a-f0-9]{64}$/;

function pathCacheKey(file) {
  return process.platform === 'win32' ? file.toLowerCase() : file;
}

function panelKeyStamp(st) {
  const mtime = st.mtimeNs !== undefined ? st.mtimeNs : st.mtimeMs;
  const ctime = st.ctimeNs !== undefined ? st.ctimeNs : st.ctimeMs;
  return `${st.dev}:${st.ino}:${st.size}:${mtime}:${ctime}`;
}

function setPanelKeyCache(key, entry) {
  if (!panelKeyCache.has(key) && panelKeyCache.size >= MAX_PANEL_KEY_CACHE) {
    panelKeyCache.delete(panelKeyCache.keys().next().value);
  }
  panelKeyCache.set(key, entry);
}

function readCachedPanelKey(file) {
  const cacheKey = pathCacheKey(file);
  try {
    const st = fs.statSync(file, { bigint: true });
    if (!st.isFile() || Number(st.size) > MAX_PANEL_KEY_BYTES) throw Error('invalid panel key file');
    const stamp = panelKeyStamp(st);
    const hit = panelKeyCache.get(cacheKey);
    if (hit && hit.stamp === stamp) return hit.key;
    const key = fs.readFileSync(file, 'utf8').trim();
    // Re-stat to avoid caching a torn read if .panel-key was replaced mid-read,
    // and never cache malformed/truncated contents from an in-place rewrite.
    const stAfter = fs.statSync(file, { bigint: true });
    if (panelKeyStamp(stAfter) === stamp && PANEL_KEY_RE.test(key)) {
      setPanelKeyCache(cacheKey, { stamp, key });
    } else {
      panelKeyCache.delete(cacheKey);
    }
    return key;
  } catch (err) {
    panelKeyCache.delete(cacheKey);
    throw err;
  }
}

function authorized(cfg, key) {
  if (typeof key !== 'string') return false;
  const file = path.join(rootOf(cfg), '.panel-key');
  let expected;
  try {
    expected = readCachedPanelKey(file);
  } catch {
    panelKeyCache.delete(pathCacheKey(file));
    return false;
  }
  if (!PANEL_KEY_RE.test(expected)) return false;
  const givenBuf = Buffer.from(key, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  return givenBuf.length === expectedBuf.length && crypto.timingSafeEqual(givenBuf, expectedBuf);
}

function ensurePanelKey(cfg) {
  const file = path.join(rootOf(cfg), '.panel-key');
  const cacheKey = pathCacheKey(file);
  try {
    return readCachedPanelKey(file);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    panelKeyCache.delete(cacheKey);
    const key = crypto.randomBytes(32).toString('hex');
    let fd;
    try {
      fd = fs.openSync(file, 'wx', 0o600);
    } catch (writeErr) {
      if (writeErr.code === 'EEXIST') return readCachedPanelKey(file);
      throw writeErr;
    }
    let st = null;
    try {
      fs.writeFileSync(fd, key + '\n', 'utf8');
      try { fs.fsyncSync(fd); } catch { /* ignore fsync errors on virtual fs */ }
      st = fs.fstatSync(fd, { bigint: true });
    } catch (writeErr) {
      try { fs.closeSync(fd); } catch {}
      try { fs.unlinkSync(file); } catch {}
      throw writeErr;
    }
    fs.closeSync(fd);
    if (st) setPanelKeyCache(cacheKey, { stamp: panelKeyStamp(st), key });
    return key;
  }
}

function serializePersist(target, fn) {
  const queueKey = pathCacheKey(target);
  const prev = persistQueues.get(queueKey) || Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.catch(() => {});
  persistQueues.set(queueKey, tail);
  tail.finally(() => {
    if (persistQueues.get(queueKey) === tail) persistQueues.delete(queueKey);
  });
  return next;
}

function cloneConfigValue(value) {
  if (Array.isArray(value)) return value.map(cloneConfigValue);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      out[k] = cloneConfigValue(v);
    }
    return out;
  }
  return value;
}

function applyConfigPatch(targetObj, patch) {
  for (const [section, value] of Object.entries(patch)) {
    if (section === '__proto__' || section === 'constructor' || section === 'prototype') continue;
    const cloned = cloneConfigValue(value);
    if (cloned && typeof cloned === 'object' && !Array.isArray(cloned)
        && targetObj[section] && typeof targetObj[section] === 'object' && !Array.isArray(targetObj[section])) {
      targetObj[section] = { ...targetObj[section], ...cloned };
    } else {
      targetObj[section] = cloned;
    }
  }
}

async function atomicConfigAsync(file, cfg) {
  const value = { ...cfg }; delete value._config_path;
  const payload = JSON.stringify(value, null, 2) + '\n';
  const tmp = file + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
  let renamed = false;
  try {
    const fh = await fs.promises.open(tmp, 'wx', 0o600);
    try {
      await fh.writeFile(payload, 'utf8');
      await fh.sync();
    } finally {
      await fh.close();
    }
    await fs.promises.rename(tmp, file);
    renamed = true;
    if (process.platform !== 'win32') {
      try {
        const dirFh = await fs.promises.open(path.dirname(file), 'r');
        try { await dirFh.sync(); } finally { await dirFh.close(); }
      } catch { /* some virtual filesystems reject dir fsync */ }
    }
  } finally {
    if (!renamed) try { await fs.promises.unlink(tmp); } catch {}
  }
}

const REDACT_SUBSTRINGS = [
  'token', 'secret', 'authorization', 'bearer', 'api_key', 'api-key', 'apikey',
  'x-panel-key', 'x-api-key', 'password', 'passwd', 'cookie', 'private_key', 'private key',
  '-----begin', 'mrs1:', 'eyj', '.panel-key', 'panel.key', 'setting.json', 'config.json',
  '/data', '/etc/', '/opt/', '/var/', '/home/', '/root/', '\\',
];
const REDACT_PATH_RE = /(?:[A-Za-z]:\/|(?:^|[\s:'"(])\/(?:tmp|usr|proc|app|Users|private|mnt|srv)\/)/i;
const REDACT_HEX64_RE = /\b[a-f0-9]{64}\b/i;

function redactError(err, fallback = '操作失败，请检查服务状态和参数') {
  const message = err && typeof err === 'object'
    ? (typeof err.publicMessage === 'string' && err.publicMessage ? err.publicMessage : (err instanceof Error && typeof err.message === 'string' ? err.message : ''))
    : (typeof err === 'string' ? err : '');
  if (!message || message.length > 240 || /[\r\n\0]/.test(message)) return fallback;
  const lower = message.toLowerCase();
  if (REDACT_SUBSTRINGS.some((part) => lower.includes(part))) return fallback;
  if (REDACT_PATH_RE.test(message) || REDACT_HEX64_RE.test(message)) return fallback;
  return message;
}

function createPanel(cfg, ctx, deps = {}) {
  const b = deps.bridge || defaultBridge;
  const beginLogin = deps.startLogin || startLogin;
  const beginEmailLogin = deps.startEmailLogin || startEmailLogin;
  const verifyLogin = deps.verifyLogin || (async (tokens) => {
    const response = await request(new URL(cfg.relay.auth_url.replace(/\/$/, '') + '/auth/me'), {
      headers: { authorization: 'Bearer ' + tokens.access }, totalTimeout: 15000 });
    await readText(response, 1024 * 1024);
    if (response.statusCode !== 200) throw denied('Mirasim 登录校验失败，请重新授权');
  });
  const sessions = new Map();
  const connectionChecks = new Map();
  let closed = false;
  let groupsCache = { at: 0, rows: [] };
  // sub2api 分组变化很少；缓存 60 秒，页面反复打开对话框不会打爆管理接口
  const listGroups = async () => {
    if (Date.now() - groupsCache.at < 60000) return groupsCache.rows;
    const result = await b.s2.listGroups(cfg);
    const rows = (Array.isArray(result) ? result : result?.items || result?.data || [])
      .filter((g) => g && typeof g === 'object')
      .map((g) => ({ id: g.id, name: g.name, platform: g.platform }));
    groupsCache = { at: Date.now(), rows };
    return rows;
  };
  const file = path.resolve(cfg._config_path || path.join(rootOf(cfg), 'config.json'));
  const clean = () => {
    for (const [id, item] of sessions) if (Date.now() > item.expires) { item.capture.close(); sessions.delete(id); }
    // Keep the last result for display; the 10-second request cache is checked
    // separately below. Reading status must never start another upstream probe.
    for (const [key, item] of connectionChecks) if (!item.pending && Date.now() - item.at >= 86400000) connectionChecks.delete(key);
  };
  // Every account-scoped operation resolves (cfg, ctx) for data.account; "main" is this bridge's own account.
  const pick = (data) => {
    const key = data.account === undefined || data.account === '' ? 'main' : data.account;
    if (typeof key !== 'string' || (key !== 'main' && !PROFILE_RE.test(key))) throw denied('账号标识无效');
    if (key === 'main') return { key: 'main', cfg, ctx };
    const acct = ctx.hub?.get(key);
    if (!acct) throw denied('该账号未托管在这个 bridge 上');
    return acct;
  };
  const summary = (acct) => (b.accountSummary ? b.accountSummary(acct) : { key: acct.key, account_name: acct.cfg.sub2api.account_name });
  const syncSub2Concurrency = async (acct) => {
    if (typeof b.upstreamConcurrency !== 'function') return null;
    const ids = [...new Set([acct.ctx.sm?.accountId, acct.ctx.codex?.sm?.accountId].filter(Boolean))];
    if (!ids.length) return null;
    const wanted = b.upstreamConcurrency(acct.cfg);
    const results = await Promise.allSettled(
      ids.map(async (id) => b.s2.updateAccount(acct.cfg, id, { concurrency: wanted }))
    );
    const errors = results
      .filter((r) => r.status === 'rejected')
      .map((r) => redactError(r.reason, 'sub2api 并发同步失败'));
    if (errors.length) return { applied: false, concurrency: wanted, error: errors.join('; ') };
    return { applied: true, concurrency: wanted };
  };
  // Persist onto the account's on-disk file only: in-memory cfg may hold env-injected secrets (admin key, bridge_secret).
  const persist = (acct, buildPatch) => {
    const root = acct.cfg._config_path ? rootOf(acct.cfg) : rootOf(cfg);
    const target = acct.key === 'main'
      ? file
      : path.resolve(acct.cfg._config_path || path.join(root, 'profiles', acct.key, 'config.json'));
    return serializePersist(target, async () => {
      const patch = buildPatch(acct.cfg);
      let onDisk;
      try {
        onDisk = JSON.parse((await fs.promises.readFile(target, 'utf8')).replace(/^\uFEFF/, ''));
      } catch {
        throw denied('配置文件读取失败或格式无效');
      }
      if (!onDisk || typeof onDisk !== 'object' || Array.isArray(onDisk)) throw denied('配置文件格式无效');
      applyConfigPatch(onDisk, patch);
      const next = typeof b.deepMerge === 'function' ? b.deepMerge({}, acct.cfg) : structuredClone(acct.cfg);
      applyConfigPatch(next, patch);
      if (typeof b.validateConfig === 'function') b.validateConfig(next);
      await atomicConfigAsync(target, onDisk);
      applyConfigPatch(acct.cfg, patch);
      return patch;
    });
  };

  const env = {
    cfg, ctx, b, rootOf, denied, redactError, PROFILE_RE,
    pick, summary, persist, listGroups, syncSub2Concurrency,
    sessions, connectionChecks,
    beginLogin, beginEmailLogin, verifyLogin,
    isClosed: () => closed,
  };
  const handlers = Object.assign(
    Object.create(null),
    registerAccountHandlers(env),
    registerModelHandlers(env),
    registerSpaceHandlers(env),
    registerLoginHandlers(env),
  );

  return {
    close() { closed = true; for (const item of sessions.values()) item.capture.close(); sessions.clear(); },
    async call(operation, data = {}) {
      clean();
      if (closed || ctx.shuttingDown) throw denied('服务正在停止');
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw denied('请求格式错误');
      ensurePanelKey(cfg);
      // backend=space uses the same relay credential/control APIs as relay, so allow
      // both relay and space through the console gate (session stays excluded).
      if (!['relay', 'space'].includes(cfg.backend) && operation !== 'space-backend') throw denied('网页账号管理需要 relay 或 space 后端');
      const handler = typeof operation === 'string' ? handlers[operation] : null;
      if (!handler) throw denied('未知管理操作');
      return handler(data);
    },
  };
}

function readJsonBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const cleanup = () => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('aborted', onAborted);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      req.pause();
      reject(err);
    };
    const onData = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > limit) {
        chunks.length = 0;
        fail(denied('请求过大'));
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(chunks.length === 1 ? chunks[0].toString('utf8') : Buffer.concat(chunks, size).toString('utf8'));
    };
    const onError = (err) => fail(err);
    const onAborted = () => fail(denied('请求已中断'));
    req.on('data', onData);
    req.once('end', onEnd);
    req.once('error', onError);
    req.once('aborted', onAborted);
  });
}

async function handle(req, res, cfg, ctx) {
  const reply = (code, data, { close = false } = {}) => {
    if (!res || res.writableEnded || res.destroyed) return;
    const body = Buffer.from(JSON.stringify(data), 'utf8');
    if (!res.headersSent) {
      const headers = {
        'content-type': 'application/json',
        'content-length': body.length,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
      };
      if (close || !req.complete) headers.connection = 'close';
      res.writeHead(code, headers);
    }
    res.end(body);
  };
  if (!authorized(cfg, req.headers['x-panel-key'])) return reply(403, { error: '管理权限不足' });
  if (req.method !== 'POST' || !/^application\/json(?:;|$)/.test(req.headers['content-type'] || '')) return reply(405, { error: '仅接受 JSON POST' });
  const declaredLength = Number(req.headers['content-length']);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_PANEL_BODY_BYTES) {
    return reply(400, { error: '请求过大' }, { close: true });
  }
  try {
    // Concatenate bytes first: decoding each chunk separately splits multi-byte UTF-8 (Chinese names, emails).
    const rawBody = await readJsonBody(req, MAX_PANEL_BODY_BYTES);
    let data;
    try { data = JSON.parse(rawBody || '{}'); }
    catch { throw denied('请求格式错误'); }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw denied('请求格式错误');
    const url = typeof req.url === 'string' ? req.url : '';
    const op = url.startsWith('/__panel/') ? url.slice('/__panel/'.length) : '';
    if (op === '_ops') {
      return reply(200, { ok: true, operations: OPERATIONS, read_operations: READ_OPS });
    }
    ctx.panel ||= createPanel(cfg, ctx);
    const result = await ctx.panel.call(op, data);
    reply(200, result);
  } catch (err) {
    reply(400, { error: redactError(err) }, { close: !req.complete });
  }
}

module.exports = { createPanel, authorized, handle, page, ensurePanelKey, ASSETS, OPERATION_META, OPERATIONS, READ_OPS };
