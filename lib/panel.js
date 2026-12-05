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
  const asset = ASSETS[route];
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

function panelKeyStamp(st) {
  return `${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}`;
}

function readCachedPanelKey(file) {
  try {
    const st = fs.statSync(file);
    const stamp = panelKeyStamp(st);
    const hit = panelKeyCache.get(file);
    if (hit && hit.stamp === stamp) return hit.key;
    const key = fs.readFileSync(file, 'utf8').trim();
    panelKeyCache.set(file, { stamp, key });
    return key;
  } catch (err) {
    panelKeyCache.delete(file);
    throw err;
  }
}

function authorized(cfg, key) {
  const file = path.join(rootOf(cfg), '.panel-key');
  try {
    const expected = readCachedPanelKey(file);
    return typeof key === 'string' && /^[a-f0-9]{64}$/.test(expected) && key.length === expected.length
      && crypto.timingSafeEqual(Buffer.from(key), Buffer.from(expected));
  } catch {
    panelKeyCache.delete(file);
    return false;
  }
}

function ensurePanelKey(cfg) {
  const file = path.join(rootOf(cfg), '.panel-key');
  try {
    return readCachedPanelKey(file);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    panelKeyCache.delete(file);
    const key = crypto.randomBytes(32).toString('hex');
    try {
      fs.writeFileSync(file, key + '\n', { flag: 'wx', mode: 0o600 });
    } catch (writeErr) {
      if (writeErr.code === 'EEXIST') return readCachedPanelKey(file);
      throw writeErr;
    }
    try {
      const st = fs.statSync(file);
      panelKeyCache.set(file, { stamp: panelKeyStamp(st), key });
    } catch {
      panelKeyCache.delete(file);
    }
    return key;
  }
}

function serializePersist(target, fn) {
  const prev = persistQueues.get(target) || Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.catch(() => {});
  persistQueues.set(target, tail);
  tail.finally(() => {
    if (persistQueues.get(target) === tail) persistQueues.delete(target);
  });
  return next;
}

function applyConfigPatch(targetObj, patch) {
  for (const [section, value] of Object.entries(patch)) {
    if (value && typeof value === 'object' && !Array.isArray(value)
        && targetObj[section] && typeof targetObj[section] === 'object' && !Array.isArray(targetObj[section])) {
      Object.assign(targetObj[section], value);
    } else {
      targetObj[section] = value;
    }
  }
}

async function atomicConfigAsync(file, cfg) {
  const value = { ...cfg }; delete value._config_path;
  const tmp = file + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
  try {
    await fs.promises.writeFile(tmp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    await fs.promises.rename(tmp, file);
  } finally {
    try { await fs.promises.unlink(tmp); } catch {}
  }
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
    const rows = (Array.isArray(result) ? result : result?.items || result?.data || []).map((g) => ({ id: g.id, name: g.name, platform: g.platform }));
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
      .map((r) => r.reason?.message || String(r.reason));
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
      const onDisk = JSON.parse(await fs.promises.readFile(target, 'utf8'));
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
    cfg, ctx, b, rootOf, denied, PROFILE_RE,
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
      ensurePanelKey(cfg);
      // backend=space uses the same relay credential/control APIs as relay, so allow
      // both relay and space through the console gate (session stays excluded).
      if (!['relay', 'space'].includes(cfg.backend) && operation !== 'space-backend') throw denied('网页账号管理需要 relay 或 space 后端');
      const handler = handlers[operation];
      if (!handler) throw denied('未知管理操作');
      return handler(data);
    },
  };
}

async function handle(req, res, cfg, ctx) {
  const reply = (code, data) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(data)); };
  if (!authorized(cfg, req.headers['x-panel-key'])) return reply(403, { error: '管理权限不足' });
  if (req.method !== 'POST' || !/^application\/json(?:;|$)/.test(req.headers['content-type'] || '')) return reply(405, { error: '仅接受 JSON POST' });
  try {
    // Concatenate bytes first: decoding each chunk separately splits multi-byte UTF-8 (Chinese names, emails).
    const chunks = []; let size = 0;
    for await (const chunk of req) { size += chunk.length; if (size > 160000) throw denied('请求过大'); chunks.push(chunk); }
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw denied('请求格式错误');
    const op = req.url.slice('/__panel/'.length);
    if (op === '_ops') {
      return reply(200, { ok: true, operations: OPERATIONS, read_operations: READ_OPS });
    }
    ctx.panel ||= createPanel(cfg, ctx);
    const result = await ctx.panel.call(op, data);
    reply(200, result);
  } catch (err) {
    let message = err.publicMessage || (err instanceof Error ? err.message : '');
    const blocked = ['token', 'secret', 'authorization', '/data', '\\', '/etc/', 'setting.json'];
    if (!message || message.length > 240 || blocked.some((part) => message.toLowerCase().includes(part))) message = '操作失败，请检查服务状态和参数';
    reply(400, { error: message });
  }
}

module.exports = { createPanel, authorized, handle, page, ensurePanelKey, ASSETS, OPERATION_META, OPERATIONS, READ_OPS };
