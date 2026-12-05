'use strict';
// Protocol adapted from cpa-plugin-mirasim (MIT), see THIRD-PARTY-NOTICES.md.
// Only Node built-ins: the Linux service does not need Electron or Claude CLI.
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const { urlToHttpOptions } = require('node:url');

const SEAL_KEY = 'HlyNMMeGXryasYLJuYQ/9ksCD4AYVVy1zXKAtJdpJn4=';
const REFRESH_LOCK_STALE_MS = 60_000;
const EMPTY_BUF = Buffer.alloc(0);
const sha = typeof crypto.hash === 'function'
  ? (value) => crypto.hash('sha256', value, 'hex')
  : (value) => crypto.createHash('sha256').update(value).digest('hex');
const EMPTY_SHA = sha(EMPTY_BUF);
const SAFE_ERROR_CODE = /^[A-Za-z0-9_.:-]{1,64}$/;

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists under another UID; ESRCH means it is gone.
    return err.code === 'EPERM';
  }
}

function readLockInfo(lockFile) {
  let rfd;
  try { rfd = fs.openSync(lockFile, 'r'); } catch (err) { return { missing: err.code === 'ENOENT', error: err }; }
  try {
    const st = fs.fstatSync(rfd);
    let meta = null;
    try {
      const buf = Buffer.allocUnsafe(1024);
      const n = fs.readSync(rfd, buf, 0, 1024, 0);
      const raw = buf.toString('utf8', 0, n).trim();
      if (raw) meta = JSON.parse(raw);
    } catch { /* empty or partial metadata */ }
    const pid = meta && Number.isInteger(meta.pid) ? meta.pid : null;
    return { st, pid };
  } catch (err) {
    return { missing: err.code === 'ENOENT', error: err };
  } finally {
    try { fs.closeSync(rfd); } catch { /* ignore */ }
  }
}

function isLockStale(info, staleMs) {
  if (!info || info.error) return false;
  return info.pid !== null ? !isPidAlive(info.pid) : (Date.now() - info.st.mtimeMs >= staleMs);
}

function releaseLockFile(fd, lockFile) {
  let sameFile = true;
  try {
    const fst = fs.fstatSync(fd);
    const pst = fs.statSync(lockFile);
    sameFile = fst.ino === pst.ino && fst.dev === pst.dev;
  } catch (err) {
    if (err.code === 'ENOENT') sameFile = false;
  }
  try { fs.closeSync(fd); } catch { /* already closed */ }
  if (sameFile) {
    try { fs.unlinkSync(lockFile); } catch { /* externally reclaimed or gone */ }
  }
}

/**
 * Reclaim an abandoned `.refresh-lock` left behind after an unclean exit (SIGKILL/OOM).
 * - If the lock contains a valid PID, reclaim immediately only when that PID is dead
 *   (so a live process holding `pendingLock` after ENOSPC is never preempted).
 * - If the lock is empty/unparseable (crash before writing metadata), reclaim once older
 *   than `staleMs`.
 * - Serializes reclamation with a short-lived `.reclaim` guard and re-verifies file
 *   identity (`ino`/`dev`/`mtimeMs`/`size`) before unlinking so racing reclaimers never
 *   unlink a newly acquired active lock.
 */
function tryReclaimStaleLock(lockFile, staleMs = REFRESH_LOCK_STALE_MS) {
  const first = readLockInfo(lockFile);
  if (!isLockStale(first, staleMs)) return false;

  const guard = lockFile + '.reclaim';
  let gfd;
  try {
    gfd = fs.openSync(guard, 'wx', 0o600);
    try { fs.writeFileSync(gfd, JSON.stringify({ pid: process.pid, at: Date.now() }) + '\n'); } catch { /* best-effort */ }
  } catch (err) {
    if (err.code === 'EEXIST') {
      const guardInfo = readLockInfo(guard);
      if (isLockStale(guardInfo, Math.max(staleMs, 5000))) {
        try {
          const cur = fs.statSync(guard);
          if (cur.ino === guardInfo.st.ino && cur.dev === guardInfo.st.dev) fs.unlinkSync(guard);
        } catch { /* cleaned up concurrently */ }
      }
    }
    return false;
  }

  try {
    const current = readLockInfo(lockFile);
    if (current.missing) return true;
    if (!isLockStale(current, staleMs)) return false;
    if (current.st.ino !== first.st.ino || current.st.dev !== first.st.dev ||
        current.st.mtimeMs !== first.st.mtimeMs || current.st.size !== first.st.size) {
      return false;
    }
    try {
      fs.unlinkSync(lockFile);
      return true;
    } catch (err) {
      return err.code === 'ENOENT';
    }
  } finally {
    releaseLockFile(gfd, guard);
  }
}
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const secret = (value) => typeof value === 'string' && value.length > 0 && value.length <= 65536 && !/[\s\x00-\x1f\x7f]/.test(value);
const claims = (token) => {
  if (typeof token !== 'string') return {};
  const dot1 = token.indexOf('.');
  if (dot1 === -1) return {};
  const dot2 = token.indexOf('.', dot1 + 1);
  const part = dot2 === -1 ? token.slice(dot1 + 1) : token.slice(dot1 + 1, dot2);
  if (!part) return {};
  try { const parsed = JSON.parse(Buffer.from(part, 'base64url')); return isObject(parsed) ? parsed : {}; }
  catch { return {}; }
};
const retryDelay = (value, floor = 30000, ceiling = 3_600_000) => {
  const text = String(value ?? '').trim();
  if (!text) return floor;
  const delay = /^\d+$/.test(text) ? Number(text) * 1000 : Date.parse(text) - Date.now();
  return Number.isFinite(delay) ? Math.min(ceiling, Math.max(floor, delay)) : floor;
};

// Stop waiting immediately when this caller disconnects, without cancelling a
// credential operation that is also being awaited by another caller.
function waitForShared(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(signal.reason || Error('Request aborted'));
  }
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason || Error('Request aborted'));
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

function canonical(input) {
  const method = typeof input.method === 'string' ? input.method.toUpperCase() : null;
  const reqPath = input.path;
  const ts = String(input.timestamp);
  const nonce = input.nonce;
  const device = input.device;
  const version = input.version;
  const credential = input.credential;
  if (method === null || typeof reqPath !== 'string' || typeof nonce !== 'string' ||
      typeof device !== 'string' || typeof version !== 'string' || typeof credential !== 'string' ||
      method.includes('\0') || reqPath.includes('\0') || ts.includes('\0') || nonce.includes('\0') ||
      device.includes('\0') || version.includes('\0') || credential.includes('\0')) {
    throw Error('Invalid signature field');
  }
  let metaText = '';
  const rawMeta = input.metadata;
  if (rawMeta) {
    const keys = Object.keys(rawMeta);
    if (keys.length) {
      // Fast path when keys are already lowercase and strictly ascending (the RelayClient hot path).
      let fast = true;
      let prev = '';
      let out = '';
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        const v = rawMeta[k];
        if (v === '') continue;
        const lk = k.toLowerCase();
        if (lk.includes('\0') || typeof v !== 'string' || v.includes('\0')) throw Error('Invalid metadata');
        if (lk !== k || (out && lk <= prev)) { fast = false; break; }
        out = out ? `${out}\n${lk}:${v}` : `${lk}:${v}`;
        prev = lk;
      }
      if (fast) {
        metaText = out;
      } else {
        const normalized = Object.create(null);
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i];
          const v = rawMeta[k];
          if (v === '') continue;
          const lk = k.toLowerCase();
          if (lk.includes('\0') || typeof v !== 'string' || v.includes('\0')) throw Error('Invalid metadata');
          normalized[lk] = v;
        }
        const normKeys = Object.keys(normalized).sort();
        if (normKeys.length) {
          for (let i = 0; i < normKeys.length; i++) normKeys[i] = `${normKeys[i]}:${normalized[normKeys[i]]}`;
          metaText = normKeys.join('\n');
        }
      }
    }
  }
  const credSha = typeof input.credentialSha === 'string' ? input.credentialSha : sha(credential);
  const bodySha = input.body && input.body.length ? sha(input.body) : EMPTY_SHA;
  const metaSha = metaText ? sha(metaText) : '';
  return Buffer.from(`mrs-sig-v2\n${method}\n${reqPath}\n${ts}\n${nonce}\n${device}\n${version}\n${credSha}\n${metaSha}\n${bodySha}`);
}

const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const AAD_POST = Object.assign(Object.create(null), {
  '/v1/messages': Buffer.from('mrs-seal-v1\nPOST\n/v1/messages'),
  '/v1/messages/count_tokens': Buffer.from('mrs-seal-v1\nPOST\n/v1/messages/count_tokens'),
  '/v1/responses': Buffer.from('mrs-seal-v1\nPOST\n/v1/responses'),
  '/v1/responses/compact': Buffer.from('mrs-seal-v1\nPOST\n/v1/responses/compact'),
  '/v1/chat/completions': Buffer.from('mrs-seal-v1\nPOST\n/v1/chat/completions'),
});

const isBytes = (value) => Buffer.isBuffer(value) || value instanceof Uint8Array;

function createSealPublicKey(publicRaw) {
  if (!isBytes(publicRaw) || publicRaw.length !== 32) throw Error('Invalid relay seal key/nonce');
  return crypto.createPublicKey({ key: Buffer.concat([X25519_SPKI_PREFIX, publicRaw], 44), format: 'der', type: 'spki' });
}

function sealWithKey(pubKey, ephemeralRaw, nonce, plaintext, aad) {
  if (!isBytes(nonce) || nonce.length !== 12) throw Error('Invalid relay seal key/nonce');
  let priv, ephemeralPublic;
  if (ephemeralRaw) {
    if (!isBytes(ephemeralRaw) || ephemeralRaw.length !== 32) throw Error('Invalid relay seal key/nonce');
    priv = crypto.createPrivateKey({ key: Buffer.concat([X25519_PKCS8_PREFIX, ephemeralRaw], 48), format: 'der', type: 'pkcs8' });
    ephemeralPublic = crypto.createPublicKey(priv).export({ format: 'der', type: 'spki' }).subarray(-32);
  } else {
    const pair = crypto.generateKeyPairSync('x25519');
    priv = pair.privateKey;
    ephemeralPublic = pair.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  }
  const plainBuf = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(plaintext);
  const shared = crypto.diffieHellman({ privateKey: priv, publicKey: pubKey });
  const key = crypto.hkdfSync('sha256', shared, ephemeralPublic, 'mrs-seal-v1', 32);
  const cipher = crypto.createCipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 });
  cipher.setAAD(aad, { plaintextLength: plainBuf.length });
  const ct = cipher.update(plainBuf);
  const fin = cipher.final();
  const tag = cipher.getAuthTag();
  const out = Buffer.allocUnsafe(44 + ct.length + fin.length + tag.length);
  ephemeralPublic.copy(out, 0);
  if (Buffer.isBuffer(nonce)) nonce.copy(out, 32);
  else out.set(nonce, 32);
  ct.copy(out, 44);
  if (fin.length) fin.copy(out, 44 + ct.length);
  tag.copy(out, 44 + ct.length + fin.length);
  return out;
}

function seal(publicRaw, ephemeralRaw, nonce, plaintext, aad) {
  if (!isBytes(publicRaw) || publicRaw.length !== 32 || !isBytes(ephemeralRaw) || ephemeralRaw.length !== 32 || !isBytes(nonce) || nonce.length !== 12) {
    throw Error('Invalid relay seal key/nonce');
  }
  return sealWithKey(createSealPublicKey(publicRaw), ephemeralRaw, nonce, plaintext, aad);
}

// Keep-alive agents. Without one Node opens a fresh TCP+TLS connection per request;
// measured against relay.mirasim.ai on 2026-10-31 that costs ~780ms p50 versus
// ~363ms over a reused connection for the same 9.5 KB response. TLS setup dominates
// because the payload is tiny — compression cannot help (the relay ignores
// accept-encoding and answers identity either way).
// The pool is shared by every hosted account. Concurrency is limited per account
// before a request gets here (forward.max_concurrency, at most 16 each), so the
// pool itself must not be a second, global limit: a request waiting for a free
// socket already has its headers timer running and times out for no upstream reason.
const POOL_SOCKETS = 512;
const agents = {
  'https:': new https.Agent({ keepAlive: true, maxSockets: POOL_SOCKETS, maxFreeSockets: 64, keepAliveMsecs: 30_000 }),
  'http:': new http.Agent({ keepAlive: true, maxSockets: POOL_SOCKETS, maxFreeSockets: 64, keepAliveMsecs: 30_000 }),
};
const agentFor = (url) => agents[url.protocol];

function closeIdleRelaySockets() {
  for (const agent of Object.values(agents)) {
    for (const sockets of Object.values(agent.freeSockets || {})) {
      for (const sock of sockets.slice()) {
        try { sock.destroy(); } catch { /* already closed */ }
      }
    }
  }
}

const TRANSIENT_SOCKET_ERRORS = new Set(['ECONNRESET', 'EPIPE', 'ERR_STREAM_PREMATURE_CLOSE']);
const isTransientReusedSocketError = (err) => Boolean(err && (TRANSIENT_SOCKET_ERRORS.has(err.code) || err.message === 'socket hang up'));

// Never follows redirects (a redirect must not receive a bearer token).
function _request(transport, target, isUrlArg, reqOpts, { body, signal, headersTimeout = 60000, idleTimeout = 300000, totalTimeout = 0, agent }) {
  const deadlineAt = totalTimeout > 0 ? Date.now() + totalTimeout : 0;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || Error('Request aborted'));
      return;
    }
    const attempt = (useFreshSocket) => {
      let headersReceived = false;
      let retried = false;
      const remainingTotal = deadlineAt > 0 ? deadlineAt - Date.now() : 0;
      if (deadlineAt > 0 && remainingTotal <= 0) {
        reject(Error('upstream total timeout'));
        return;
      }
      reqOpts.agent = useFreshSocket ? false : agent;
      let timer = null;
      let deadline = null;
      const clearTimers = () => {
        if (timer) { clearTimeout(timer); timer = null; }
        if (deadline) { clearTimeout(deadline); deadline = null; }
      };
      const onRes = (res) => {
        headersReceived = true;
        if (timer) { clearTimeout(timer); timer = null; }
        const clearDeadline = () => { if (deadline) { clearTimeout(deadline); deadline = null; } };
        res.once('end', clearDeadline);
        res.once('close', clearDeadline);
        resolve(res);
      };
      let req;
      try {
        req = isUrlArg
          ? transport.request(target, reqOpts, onRes)
          : transport.request(reqOpts, onRes);
      } catch (err) {
        reject(err);
        return;
      }
      if (headersTimeout > 0) {
        timer = setTimeout(() => req.destroy(Error('relay response headers timeout')), headersTimeout);
        timer.unref();
      }
      if (deadlineAt > 0) {
        deadline = setTimeout(() => req.destroy(Error('upstream total timeout')), remainingTotal);
        deadline.unref();
      }
      if (idleTimeout > 0) req.setTimeout(idleTimeout, () => req.destroy(Error('relay idle timeout')));
      req.on('close', clearTimers);
      req.on('error', (err) => {
        clearTimers();
        if (retried) return;
        if (!headersReceived && !useFreshSocket && req.reusedSocket === true && !signal?.aborted && isTransientReusedSocketError(err)) {
          retried = true;
          attempt(true);
          return;
        }
        reject(err);
      });
      try {
        req.end(body);
      } catch (err) {
        clearTimers();
        try { req.destroy(); } catch { /* ignore */ }
        reject(err);
      }
    };
    attempt(false);
  });
}

function request(url, { method = 'GET', headers = {}, body, signal, headersTimeout = 60000, idleTimeout = 300000, totalTimeout = 0, agent } = {}) {
  const target = typeof url === 'string' ? new URL(url) : url;
  const transport = target.protocol === 'https:' ? https : http;
  const pooledAgent = agent !== undefined ? agent : agentFor(target);
  const isUrlArg = target instanceof URL;
  const reqOpts = isUrlArg
    ? { method, headers, signal, agent: pooledAgent }
    : { ...target, method, headers, signal, agent: pooledAgent };
  return _request(transport, target, isUrlArg, reqOpts, { body, signal, headersTimeout, idleTimeout, totalTimeout, agent: pooledAgent });
}

async function readText(res, limit = 8 * 1024 * 1024) {
  const chunks = []; let size = 0;
  for await (const chunk of res) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > limit) { res.destroy(); throw Error('relay response exceeds buffer limit'); }
    chunks.push(buf);
  }
  if (chunks.length === 0) return '';
  if (chunks.length === 1) return chunks[0].toString('utf8');
  return Buffer.concat(chunks, size).toString('utf8');
}

function validateEndpoint(value) {
  const u = new URL(value);
  if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password || u.search || u.hash) throw Error('Invalid relay/auth URL');
  if (u.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) throw Error('Relay/auth URL requires HTTPS (except loopback tests)');
}

function loadCredential(file) {
  let raw;
  try {
    if (fs.statSync(file).size > 4 * 1024 * 1024) throw Error('too large');
    raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  }
  catch { throw Error('Cannot read Mirasim credential JSON; check relay.setting_json and file permissions'); }
  return parseCredential(raw);
}

async function loadCredentialAsync(file) {
  let raw;
  try {
    if ((await fs.promises.stat(file)).size > 4 * 1024 * 1024) throw Error('too large');
    raw = JSON.parse((await fs.promises.readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  }
  catch { throw Error('Cannot read Mirasim credential JSON; check relay.setting_json and file permissions'); }
  return parseCredential(raw);
}

function parseCredential(raw) {
  if (!isObject(raw)) throw Error('Mirasim credential must be a JSON object');
  const cpa = raw.type === 'mirasim';
  const access = cpa ? raw.access_token : raw.auth?.token;
  const refresh = cpa ? raw.refresh_token : raw.auth?.refreshToken;
  const pem = cpa ? raw.device_private_key : raw.device?.privateKey;
  if ([access, refresh, pem].some((s) => typeof s === 'string' && s.startsWith('mrs1:'))) throw Error('Encrypted mrs1 credential: run scripts/export-credential.js on the originally logged-in machine first (see docs/RELAY.md)');
  if (!secret(access) || (refresh && !secret(refresh))) throw Error('Invalid or missing Mirasim access/refresh token');
  let key;
  try { key = crypto.createPrivateKey(pem); } catch { throw Error('Invalid Mirasim device private key'); }
  if (key.asymmetricKeyType !== 'ed25519') throw Error('Mirasim requires an Ed25519 private key');
  const publicKey = crypto.createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64');
  const decoded = claims(access);
  const expires = Number(decoded.exp) * 1000 || (cpa ? Date.parse(raw.expired) : Number(raw.auth?.exp) * 1000) || 0;
  if (!Number.isFinite(expires) || expires < 0) throw Error('Invalid Mirasim credential expiry');
  return { raw, cpa, access, refresh, key, publicKey, expires,
    device: crypto.createHash('sha256').update(publicKey).digest('base64url').slice(0, 22) };
}

// The roster's own `cli` map is the vocabulary: claude, codex, kimi, dsh, pi, gemini,
// qwen, grok, zcode. This header is cosmetic metadata (it labels the request in the
// relay's own logs); an unknown value falls back to `claude`, exactly as before.
// Only prefixes with a confirmed family mapping are listed here — do not guess a
// new engine name from a model name alone.
/**
 * The only space-management writes the bridge forwards, matching the official
 * client (server-main 0.0.850): delete a space and hand it to another member.
 *   DELETE /v2/machines/<node>/allocation         — delete a cloud space (host released)
 *   DELETE /v2/machines/<node>/space              — delete a computer's space
 *   POST   /v2/machines/<node>/owner-transfer     — offer the space to a member {toUserId}
 *   DELETE /v2/machines/<node>/owner-transfer     — withdraw the offer
 *   POST   /v2/machines/<node>/owner-transfer/accept|decline — the recipient answers
 * Credit transfers, caps, members and invites stay unexposed.
 */
// Same shape as lib/space-credit.js NODE_ID: no dots, slashes or percent signs.
const SPACE_NODE = '(?:pc|space|alloc)[-_][A-Za-z0-9_-]{1,64}';
const SPACE_WRITES = [
  ['DELETE', new RegExp(`^/v2/machines/${SPACE_NODE}/(?:allocation|space|owner-transfer)$`)],
  ['POST', new RegExp(`^/v2/machines/${SPACE_NODE}/owner-transfer(?:/accept|/decline)?$`)],
];
const V2_GET_RE = new RegExp(`^/v2/machines(?:/(?:member-seats|seats|${SPACE_NODE}/(?:credit|access)))?$`);
const V2_PUT_RE = new RegExp(`^/v2/machines/${SPACE_NODE}/credit/(?:mode|prefer)$`);
const CONTROL_ROUTES = new Set(['/v1/models', '/v1/limits', '/v1/model-roster']);
const INFERENCE_ROUTES = new Set(['/v1/messages', '/v1/messages/count_tokens', '/v1/responses', '/v1/responses/compact', '/v1/chat/completions']);
const STRIPPED_HEADERS = new Set(['host', 'authorization', 'x-api-key', 'proxy-authorization', 'content-length', 'connection', 'transfer-encoding']);
function spaceManagementWrite(method, route) {
  return SPACE_WRITES.some(([m, re]) => m === method && re.test(route));
}

function relayAgent(route, body, knownModel) {
  if (route.startsWith('/v1/responses')) return 'codex';
  let model = typeof knownModel === 'string' ? knownModel : '';
  // Callers on the hot path pass the model they already parsed; re-parsing a
  // multi-megabyte body just to read one field is pure waste.
  if (knownModel === undefined) {
    try { const parsed = JSON.parse(body); model = typeof parsed?.model === 'string' ? parsed.model : ''; } catch { /* control request */ }
  }
  // The OpenAI schema on this route means an OpenAI-style client; gpt ids are codex's.
  if (route === '/v1/chat/completions' && model.startsWith('gpt-')) return 'codex';
  if (model.startsWith('deepseek-')) return 'dsh';
  if (model.startsWith('kimi-')) return 'kimi';
  if (model.startsWith('glm-')) return 'zcode';
  if (model.startsWith('gemini-')) return 'gemini';
  if (model.startsWith('grok-')) return 'grok';
  if (model.startsWith('qwen-')) return 'qwen';
  return 'claude';
}

/**
 * A credential that cannot be refreshed any more is not a transient failure: no
 * retry, backoff or restart will bring it back, only a fresh sign-in. Carrying
 * that distinction up to the panel is what lets the console offer "重新登录"
 * instead of showing a generic 503 forever.
 */
function needsReauth(message, cause) {
  return Object.assign(Error(message), { code: 'reauth_required', needs_reauth: true, cause });
}
const REAUTH_CODES = new Set(['invalid_grant', 'invalid_token', 'refresh_token_expired', 'refresh_token_revoked', 'unauthorized_client']);
const isReauth = (err) => Boolean(err && (err.needs_reauth || err.code === 'reauth_required'));

function extractAccountId(access) {
  const decoded = claims(access);
  const account = decoded.account_id || decoded.accountId;
  return (typeof account === 'string' && account.length < 512 && !/[\r\n\0]/.test(account)) ? account : null;
}

class RelayClient {
  constructor(options) {
    this.options = options;
    validateEndpoint(options.url); validateEndpoint(options.auth_url);
    this.origin = options.url.replace(/\/$/, '');
    this.authOrigin = options.auth_url.replace(/\/$/, '');
    const parsedUrl = new URL(this.origin);
    const httpOpts = urlToHttpOptions(parsedUrl);
    this._protocol = httpOpts.protocol;
    this._hostname = httpOpts.hostname;
    this._port = httpOpts.port;
    this._transport = httpOpts.protocol === 'https:' ? https : http;
    this._agent = agents[httpOpts.protocol];
    this._reqPrefix = parsedUrl.pathname === '/' ? '' : parsedUrl.pathname.replace(/\/$/, '');
    this._sessionUrl = new URL(this.origin + '/v1/device/session');
    this._authRefreshUrl = new URL(this.authOrigin + '/auth/refresh');
    this._authMeUrl = new URL(this.authOrigin + '/auth/me');
    this.credential = loadCredential(options.setting_json);
    this._accountIdAccess = this.credential.access;
    this.accountId = extractAccountId(this.credential.access);
    this.sealKey = Buffer.from(options.seal_public_key || SEAL_KEY, 'base64');
    if (this.sealKey.length !== 32) throw Error('relay.seal_public_key must decode to 32 bytes');
    this.sealPublicKey = createSealPublicKey(this.sealKey);
    this._cred = null; this._credSha = '';
    this.session = 'mirasim_' + crypto.randomUUID();
    this.ticket = ''; this.ticketExpires = 0; this.ticketRetry = 0; this.ticketQuiet = 0;
    this.refreshRetry = 0; this.forceRefresh = false; this.ready = false;
    this.epoch = 0;
    this._credEpoch = 0;
    this.diskStamp = null; this.diskCopy = null;
    this.diskFlight = null; this.refreshFlight = null; this.ticketFlight = null;
    this.pendingCredential = null;
    this.pendingLock = null;
    // Set when refresh is permanently refused. The panel reads this to offer a
    // re-login instead of pretending the account is merely unhealthy.
    this.reauth = null;
  }

  async single(name, fn) {
    if (this[name]) return this[name];
    const promise = Promise.resolve().then(fn);
    this[name] = promise;
    try { return await promise; } finally { if (this[name] === promise) this[name] = null; }
  }

  /**
   * setting.json as it is on disk, re-read only when the file changed. Every request
   * checks for an outside replacement (manual import, another process re-logging in);
   * async stat avoids blocking the event loop on slow volumes while preserving
   * immediate detection of external credential replacements.
   */
  async diskCredential() {
    const file = this.options.setting_json;
    let stamp = null;
    try { const st = await fs.promises.stat(file); stamp = `${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}`; }
    catch { /* loadCredentialAsync reports the real problem */ }
    if (stamp && stamp === this.diskStamp && this.diskCopy) return this.diskCopy;
    return this.single('diskFlight', async () => {
      if (stamp && stamp === this.diskStamp && this.diskCopy) return this.diskCopy;
      const credEpochBefore = this._credEpoch;
      const fresh = await loadCredentialAsync(file);
      if (this._credEpoch === credEpochBefore && !this.pendingCredential) {
        let afterStamp = stamp;
        try { const st = await fs.promises.stat(file); afterStamp = `${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}`; }
        catch { afterStamp = null; }
        if (afterStamp && afterStamp === stamp) {
          this.diskStamp = stamp;
          this.diskCopy = fresh;
        }
      }
      return fresh;
    });
  }

  async ensureAccess() {
    if (this.pendingCredential) this.persistPending();
    const credEpochBefore = this._credEpoch;
    const fresh = await this.diskCredential();
    if (this.pendingCredential) {
      this.persistPending();
    } else if (this._credEpoch === credEpochBefore) {
      if (fresh.access !== this.credential.access || fresh.refresh !== this.credential.refresh || fresh.device !== this.credential.device) this.adopt(fresh);
      else this.credential = fresh; // also notice corrected expiry and unrelated settings
    }
    const c = this.credential, now = Date.now();
    const needs = this.forceRefresh || (c.expires && now >= c.expires - 15 * 60000);
    if (!needs) return;
    if (this.reauth) {
      throw needsReauth(`Mirasim 登录已失效（${this.reauth.reason || 'refresh_rejected'}），需要重新登录`);
    }
    const usable = () => !this.forceRefresh && (!this.credential.expires || Date.now() < this.credential.expires - 30000);
    if (now < this.refreshRetry) { if (!usable()) throw Error('Mirasim token refresh cooling down'); return; }
    try {
      await this.single('refreshFlight', async () => {
        const cur = this.credential;
        if (!this.forceRefresh && !(cur.expires && Date.now() >= cur.expires - 15 * 60000)) return;
        if (!cur.refresh) {
          this.reauth = { at: new Date().toISOString(), reason: 'missing_refresh_token' };
          throw needsReauth('Mirasim 凭证没有 refresh token，需要重新登录');
        }
        // Cross-process lock: doctor and serve may run at the same time. Re-read
        // after acquiring it, so a rotating refresh token is never used twice.
        const lock = this.options.setting_json + '.refresh-lock';
        const staleMs = Number.isInteger(this.options.refresh_lock_stale_ms) && this.options.refresh_lock_stale_ms >= 0
          ? this.options.refresh_lock_stale_ms
          : REFRESH_LOCK_STALE_MS;
        let fd;
        for (let i = 0; i < 50; i++) {
          try {
            fd = fs.openSync(lock, 'wx', 0o600);
            try { fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }) + '\n'); } catch { /* best-effort metadata */ }
            break;
          } catch (err) {
            if (err.code !== 'EEXIST') throw Error('Cannot lock credential file for refresh');
            if (tryReclaimStaleLock(lock, staleMs)) continue;
            await new Promise((r) => setTimeout(r, 100));
          }
        }
        if (fd === undefined) throw Error('Credential refresh locked; another process is refreshing (or remove stale .refresh-lock after stopping all bridge processes)');
        try {
          const disk = loadCredential(this.options.setting_json);
          if (disk.access !== cur.access || disk.refresh !== cur.refresh || disk.device !== cur.device) { this.adopt(disk); return; }
          const data = Buffer.from(JSON.stringify({ refresh_token: cur.refresh }));
          const res = await request(this._authRefreshUrl, {
            method: 'POST', headers: { 'content-type': 'application/json', 'content-length': data.length }, body: data,
            headersTimeout: 20000, idleTimeout: 20000, totalTimeout: 20000,
          });
          const raw = await readText(res, 1024 * 1024);
          if (res.statusCode !== 200) {
            // A 4xx here is the auth server saying this refresh token will never
            // work again (rotated elsewhere, revoked, expired). Retrying on a
            // schedule cannot fix it — only a fresh sign-in can.
            const permanent = res.statusCode >= 400 && res.statusCode < 500 && res.statusCode !== 408 && res.statusCode !== 429;
            let code = null;
            try {
              const body = JSON.parse(raw);
              const candidate = typeof body?.error === 'string' ? body.error : body?.error?.code ?? body?.code;
              if (typeof candidate === 'string' && SAFE_ERROR_CODE.test(candidate)) code = candidate;
            } catch { /* non-JSON */ }
            if (permanent || REAUTH_CODES.has(String(code || '').toLowerCase())) {
              this.reauth = { at: new Date().toISOString(), reason: code || `HTTP ${res.statusCode}`, status: res.statusCode };
              this.ready = false;
              throw needsReauth(code && REAUTH_CODES.has(String(code).toLowerCase())
                ? `Mirasim 登录已失效（${code}），需要重新登录`
                : `Mirasim 刷新凭证被拒绝（HTTP ${res.statusCode}），需要重新登录`);
            }
            this.refreshRetry = Date.now() + retryDelay(res.headers['retry-after']);
            throw Error(`Mirasim token refresh HTTP ${res.statusCode}`);
          }
          let tokens; try { tokens = JSON.parse(raw); } catch { throw Error('Invalid token refresh response'); }
          if (!isObject(tokens) || !secret(tokens.access_token) || (tokens.refresh_token && !secret(tokens.refresh_token))) throw Error('Token refresh response missing valid tokens');
          const expMs = Number(claims(tokens.access_token).exp) * 1000;
          const expiresInSec = tokens.expires_in == null ? 1800 : Number(tokens.expires_in);
          const expires = expMs || Date.now() + expiresInSec * 1000;
          if (!Number.isFinite(expires) || expires <= Date.now()) throw Error('Invalid refreshed token expiry');
          const saved = disk.raw;
          if (disk.cpa) Object.assign(saved, { access_token: tokens.access_token, refresh_token: tokens.refresh_token || disk.refresh,
            expired: new Date(expires).toISOString(), last_refresh: new Date().toISOString() });
          else Object.assign(saved.auth, { token: tokens.access_token, refreshToken: tokens.refresh_token || disk.refresh, exp: Math.floor(expires / 1000) });
          // Retain rotated secrets in memory BEFORE attempting disk writes. A
          // transient EACCES/ENOSPC must never cause reuse of the old refresh token.
          this.pendingCredential = { raw: saved, previousAccess: disk.access, previousRefresh: disk.refresh, previousDevice: disk.device };
          this.adopt(parseCredential(saved));
          this.persistPending();
        } finally {
          // Keep the cross-process lock while rotated credentials are waiting to
          // be persisted, so another process cannot reuse the spent refresh token.
          if (this.pendingCredential) this.pendingLock = { fd, file: lock };
          else releaseLockFile(fd, lock);
        }
      });
    } catch (err) {
      // Never cool down a credential that can only be fixed by signing in again.
      if (isReauth(err)) { this.refreshRetry = 0; throw err; }
      this.refreshRetry = Math.max(this.refreshRetry, Date.now() + 30000);
      if (this.pendingCredential) throw err;
      if (!usable()) throw err;
    }
  }

  async profile({ signal } = {}) {
    await waitForShared(this.ensureAccess(), signal);
    const access = this.credential.access;
    const res = await request(this._authMeUrl, {
      headers: { authorization: 'Bearer ' + access }, signal, totalTimeout: 15000 });
    const raw = await readText(res, 128 * 1024);
    if (res.statusCode === 401 && this.credential.access === access) this.forceRefresh = true;
    if (res.statusCode !== 200) throw Error('Mirasim membership query failed');
    return JSON.parse(raw);
  }

  adopt(credential) {
    this.credential = credential; this.epoch++; this._credEpoch++;
    if (this.diskCopy && this.diskCopy !== credential) { this.diskStamp = null; this.diskCopy = null; }
    this.diskFlight = null; this.ticketFlight = null;
    this._accountIdAccess = credential.access;
    this.accountId = extractAccountId(credential.access);
    this.ticket = ''; this.ticketExpires = 0; this.ticketRetry = 0;
    this.forceRefresh = false; this.refreshRetry = 0; this.ready = false;
    // Fresh credentials from any source (re-login, manual import, another process
    // rotating the file) clear the re-auth flag.
    this.reauth = null;
  }
  /** Re-read the credential file after a re-login wrote new tokens. */
  reloadCredential() {
    const fresh = loadCredential(this.options.setting_json);
    this.adopt(fresh);
    return fresh;
  }
  /**
   * Check whether setting.json was replaced on disk (e.g. manual import or another
   * process re-logged in) without triggering any network refresh. Clears `reauth`
   * when new tokens are found.
   */
  checkCredentialReload() {
    try {
      const fresh = loadCredential(this.options.setting_json);
      if (fresh.access !== this.credential.access || fresh.refresh !== this.credential.refresh || fresh.device !== this.credential.device) {
        this.adopt(fresh);
        return true;
      }
    } catch { /* keep existing state when credential file is missing or unreadable */ }
    return false;
  }
  /** Why this client needs a new sign-in, or null when it does not. */
  needsReauth() { return this.reauth; }

  persistPending() {
    const pending = this.pendingCredential;
    if (!pending) return;
    let current;
    try { current = loadCredential(this.options.setting_json); }
    catch { throw Error('Cannot persist refreshed credential; repair credential file access before restarting'); }
    if (current.access !== pending.previousAccess || current.refresh !== pending.previousRefresh || current.device !== pending.previousDevice) {
      // An administrator/other process replaced the identity while refreshing.
      this.pendingCredential = null; this.adopt(current); this.releasePendingLock(); return;
    }
    const temp = this.options.setting_json + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
    try {
      const fd = fs.openSync(temp, 'wx', 0o600);
      try { fs.writeFileSync(fd, JSON.stringify(pending.raw, null, 2) + '\n'); fs.fsyncSync(fd); }
      finally { fs.closeSync(fd); }
      fs.renameSync(temp, this.options.setting_json);
      this.diskStamp = null; this.diskCopy = null;
      this.pendingCredential = null;
      this.releasePendingLock();
    } catch {
      throw Error('Cannot persist refreshed credential; fix disk space/permissions before restarting (new token retained in memory)');
    } finally { try { fs.unlinkSync(temp); } catch { /* no temp file */ } }
  }

  releasePendingLock() {
    if (!this.pendingLock) return;
    const lock = this.pendingLock;
    this.pendingLock = null;
    releaseLockFile(lock.fd, lock.file);
  }

  _signFields(method, route, credential, body, metadata) {
    const c = this.credential;
    let credSha = this._credSha;
    if (credential !== this._cred) {
      if (typeof credential !== 'string' || credential.includes('\0')) throw Error('Invalid signature field');
      credSha = sha(credential);
      this._cred = credential;
      this._credSha = credSha;
    }
    const timestamp = String(Date.now());
    const nonce = crypto.randomBytes(12).toString('base64url');
    const sig = crypto.sign(null, canonical({
      method, path: route, timestamp, nonce,
      device: c.device, version: this.options.client_version, credential, credentialSha: credSha, body, metadata,
    }), c.key).toString('base64url');
    return { timestamp, nonce, sig, device: c.device };
  }

  signed(method, route, credential, body, metadata = {}) {
    const { timestamp, nonce, sig, device } = this._signFields(method, route, credential, body, metadata);
    return { ...metadata, 'x-mirasim-device': device, 'x-mirasim-ts': timestamp,
      'x-mirasim-nonce': nonce, 'x-mirasim-sig': sig,
      'x-mirasim-client': this.options.client_version, authorization: 'Bearer ' + credential };
  }

  async getTicket() {
    await this.ensureAccess();
    const now = Date.now();
    if (this.ticket && now < this.ticketExpires - 120000) return this.ticket;
    if (now < this.ticketQuiet) return this.credential.access;
    if (now < this.ticketRetry) {
      if (this.ticket && now < this.ticketExpires) return this.ticket;
      throw Error('Mirasim device ticket cooling down');
    }
    return this.single('ticketFlight', async () => {
      const epoch = this.epoch;
      const route = '/v1/device/session';
      const body = Buffer.from(JSON.stringify({ publicKey: this.credential.publicKey, deviceId: this.credential.device }));
      const headers = this.signed('POST', route, this.credential.access, body);
      headers['content-type'] = 'application/json'; headers['content-length'] = body.length;
      try {
        const res = await request(this._sessionUrl, {
          method: 'POST', headers, body, headersTimeout: 20000, idleTimeout: 20000, totalTimeout: 20000,
        });
        const raw = await readText(res, 1024 * 1024);
        if (epoch !== this.epoch) throw Error('Credentials changed while minting ticket; retry with current credentials');
        if ([404, 501].includes(res.statusCode)) {
          this.ticketQuiet = Date.now() + (res.statusCode === 404 ? 60000 : 900000);
          return this.credential.access;
        }
        if (res.statusCode !== 200) {
          if (res.statusCode === 401) this.forceRefresh = true;
          this.ticketRetry = Date.now() + retryDelay(res.headers['retry-after']);
          const err = Error(`Mirasim device ticket HTTP ${res.statusCode}`);
          err.status = res.statusCode;
          throw err;
        }
        let data; try { data = JSON.parse(raw); } catch { throw Error('Invalid device ticket response'); }
        if (!isObject(data) || !secret(data.ticket)) throw Error('Mirasim device ticket missing');
        const rawAt = data.expiresAt;
        let at = Number(rawAt);
        if (!Number.isFinite(at) && typeof rawAt === 'string') at = Date.parse(rawAt);
        const expiresInSec = data.expiresIn == null ? 600 : Number(data.expiresIn);
        const expiry = at > 0 ? (at < 1e12 ? at * 1000 : at) : Date.now() + expiresInSec * 1000;
        if (!Number.isFinite(expiry) || expiry <= Date.now()) throw Error('Invalid device ticket expiry');
        this.ticket = data.ticket; this.ticketExpires = expiry; this.epoch++;
        this.ticketRetry = 0;
        return this.ticket;
      } catch (err) {
        if (epoch !== this.epoch) throw err;
        this.ticketRetry = Math.max(this.ticketRetry, Date.now() + 30000);
        if (err.status === 401 || err.status === 403) { this.ticket = ''; this.ticketExpires = 0; this.ready = false; }
        if ((!err.status || err.status === 429 || err.status >= 500) && this.ticket && Date.now() < this.ticketExpires) return this.ticket;
        throw err;
      }
    });
  }

  async request({ path: requestPath, method = 'GET', headers = {}, body = EMPTY_BUF, signal, model, headersTimeout = 60000, idleTimeout = 300000, totalTimeout = 0 }) {
    signal?.throwIfAborted();
    if (typeof requestPath !== 'string' || /[\x00-\x1f\x7f\s#]/.test(requestPath)) throw Error('Unsupported direct relay route');
    const qIdx = requestPath.indexOf('?');
    const route = qIdx === -1 ? requestPath : requestPath.slice(0, qIdx);
    const control = CONTROL_ROUTES.has(route);
    // /v2 machine+space API. The official client calls it with exactly one header —
    // `authorization: Bearer <access token>` — and no signature, no seal, no device
    // headers (server-main.cjs `ugn()`). Matching that is not cosmetic: the relay
    // treats /v2 as plain JSON, and any x-mirasim-* header we add is data the official
    // client never sends. Credit lives only here.
    // /v2/gateway/session is the one POST on this prefix: it mints the short-lived
    // JWT that authorises the space's WebSocket, and it too takes the access token
    // alone (probed 2026-11-01).
    const v2Allowed = (method === 'GET' && V2_GET_RE.test(route))
      || (method === 'POST' && route === '/v2/gateway/session')
      || (method === 'PUT' && V2_PUT_RE.test(route))
      || spaceManagementWrite(method, route);
    // /v1/chat/completions is a real relay route (probed 2026-10-24: a sealed request
    // reaches quota checks and answers 429 credit_exhausted_shared, while bogus paths
    // answer 404 "is not an endpoint on this router"). The relay speaks the OpenAI
    // schema natively, so the bridge passes the caller's body through verbatim.
    const allowed = control ? method === 'GET' : method === 'POST' && INFERENCE_ROUTES.has(route);
    if (!allowed && !v2Allowed) throw Error('Unsupported direct relay route');
    // /v2 authenticates with the access token itself; minting a device ticket for it is
    // wrong and answering a 401 would wrongly invalidate the ticket cache for inference.
    if (v2Allowed) {
      await waitForShared(this.ensureAccess(), signal);
      signal?.throwIfAborted();
      const access = this.credential.access;
      const h2 = {};
      for (const key in headers) {
        if (!Object.hasOwn(headers, key)) continue;
        const k = key.toLowerCase();
        if (STRIPPED_HEADERS.has(k) || k.startsWith('x-mirasim-')) continue; // the official client sends none of these
        h2[k] = headers[key];
      }
      h2.authorization = 'Bearer ' + access;
      h2['accept-encoding'] = 'identity';
      if (body && body.length) {
        h2['content-type'] = 'application/json';
        h2['content-length'] = body.length;
      }
      const reqOpts = {
        protocol: this._protocol, hostname: this._hostname, port: this._port, path: this._reqPrefix + requestPath,
        method, headers: h2, signal, agent: this._agent,
      };
      const res2 = await _request(this._transport, null, false, reqOpts, {
        body, signal, headersTimeout, idleTimeout, totalTimeout, agent: this._agent,
      });
      if (res2.statusCode === 401 && this.credential.access === access) this.forceRefresh = true;
      return res2;
    }
    const credential = await waitForShared(this.getTicket(), signal);
    signal?.throwIfAborted();
    const epoch = this.epoch;
    const h = {};
    for (const key in headers) {
      if (!Object.hasOwn(headers, key)) continue;
      const k = key.toLowerCase();
      if (!k.startsWith('x-mirasim-') && !STRIPPED_HEADERS.has(k)) h[k] = headers[key];
    }
    if (h['anthropic-beta']) {
      h['anthropic-beta'] = String(h['anthropic-beta']).split(',').map((s) => s.trim()).filter((s) => s && s !== 'oauth-2025-04-20').join(',');
      if (!h['anthropic-beta']) delete h['anthropic-beta'];
    }
    if (control) {
      const { timestamp, nonce, sig, device } = this._signFields(method, route, credential, body);
      h['x-mirasim-device'] = device;
      h['x-mirasim-ts'] = timestamp;
      h['x-mirasim-nonce'] = nonce;
      h['x-mirasim-sig'] = sig;
      h['x-mirasim-client'] = this.options.client_version;
      h.authorization = 'Bearer ' + credential;
    } else {
      if (this.credential.access !== this._accountIdAccess) {
        this._accountIdAccess = this.credential.access;
        this.accountId = extractAccountId(this.credential.access);
      }
      const agentName = relayAgent(route, body, model);
      const callId = crypto.randomUUID();
      const collectOff = this.options.collect === false;
      const locale = this.options.locale;
      const accountId = this.accountId;
      // Constructed in ascending lowercase key order to hit canonical()'s zero-sort fast path.
      const metadata = {};
      if (accountId) metadata['x-mirasim-account'] = accountId;
      metadata['x-mirasim-agent'] = agentName;
      metadata['x-mirasim-call'] = callId;
      if (collectOff) metadata['x-mirasim-collect'] = 'off';
      if (locale) metadata['x-mirasim-locale'] = locale;
      metadata['x-mirasim-session'] = this.session;
      const { timestamp, nonce, sig, device } = this._signFields(method, route, credential, body, metadata);
      // Deterministic alphabetical key order matches Object.entries(...).sort(...) without intermediate arrays/deletes.
      const privateHeaders = {};
      if (accountId) privateHeaders['x-mirasim-account'] = accountId;
      privateHeaders['x-mirasim-agent'] = agentName;
      privateHeaders['x-mirasim-call'] = callId;
      if (collectOff) privateHeaders['x-mirasim-collect'] = 'off';
      privateHeaders['x-mirasim-device'] = device;
      if (locale) privateHeaders['x-mirasim-locale'] = locale;
      privateHeaders['x-mirasim-nonce'] = nonce;
      privateHeaders['x-mirasim-session'] = this.session;
      privateHeaders['x-mirasim-sig'] = sig;
      privateHeaders['x-mirasim-ts'] = timestamp;
      const aad = (method === 'POST' && AAD_POST[route]) || Buffer.from(`mrs-seal-v1\n${method}\n${route}`);
      const encrypted = this.sealPublicKey
        ? sealWithKey(this.sealPublicKey, null, crypto.randomBytes(12), Buffer.from(JSON.stringify(privateHeaders)), aad)
        : seal(this.sealKey, crypto.randomBytes(32), crypto.randomBytes(12), Buffer.from(JSON.stringify(privateHeaders)), aad);
      h['x-mirasim-client'] = this.options.client_version;
      h.authorization = 'Bearer ' + credential;
      h['x-mirasim-enc'] = encrypted.toString('base64url');
    }
    h['accept-encoding'] = 'identity';
    if (method === 'POST') {
      h['content-type'] = 'application/json';
      h['content-length'] = body.length;
    }
    if (!h['anthropic-version'] && route.startsWith('/v1/messages')) h['anthropic-version'] = '2023-06-01';
    const reqOpts = {
      protocol: this._protocol, hostname: this._hostname, port: this._port, path: this._reqPrefix + requestPath,
      method, headers: h, signal, agent: this._agent,
    };
    const res = await _request(this._transport, null, false, reqOpts, {
      body, signal, headersTimeout, idleTimeout, totalTimeout, agent: this._agent,
    });
    // 401 always means the credential/ticket is dead. A 403 on an inference route is
    // usually about this one request (model or feature not permitted), not the ticket:
    // dropping the ticket there locks the whole account out for 30 s, the health probe
    // then fails on "ticket cooling down" and the account gets PAUSEd in sub2api.
    // Inference 403s are left to the caller, which inspects the body and calls
    // invalidateTicket() only when it actually names the credential.
    const stillCurrent = epoch === this.epoch && (credential === this.ticket || (!this.ticket && credential === this.credential.access));
    if (stillCurrent && (res.statusCode === 401 || (res.statusCode === 403 && control))) {
      this.invalidateTicket(res.statusCode === 401);
    }
    return res;
  }

  /** Drop the cached device ticket; the next request mints a new one after a 30 s pause. */
  invalidateTicket(forceRefresh = false) {
    this.ticket = ''; this.ticketExpires = 0; this.ticketQuiet = 0; this.ticketRetry = Date.now() + 30000;
    this.ticketFlight = null;
    this.forceRefresh ||= forceRefresh; this.ready = false; this.epoch++;
  }
}

module.exports = { RelayClient, canonical, seal, relayAgent, closeIdleRelaySockets, loadCredential, loadCredentialAsync, parseCredential, validateEndpoint, readText, request, waitForShared, needsReauth, isReauth, REAUTH_CODES, tryReclaimStaleLock, REFRESH_LOCK_STALE_MS };
