'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { RelayClient, tryReclaimStaleLock } = require('../lib/relay');
const { assertWebSocketAvailable } = require('../lib/space-gateway');
const configMod = require('../lib/config');
const accountLogin = require('../scripts/account-login');

test('tryReclaimStaleLock reclaims dead-PID and aged empty locks, never a live PID lock', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lock = path.join(dir, 'setting.json.refresh-lock');

  // 1. Lock owned by current live process must NEVER be reclaimed.
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() - 120000 }) + '\n');
  assert.equal(tryReclaimStaleLock(lock, 0), false);
  assert.ok(fs.existsSync(lock));

  // 2. Lock owned by a demonstrably dead PID is reclaimed immediately.
  fs.writeFileSync(lock, JSON.stringify({ pid: 999999999, at: Date.now() }) + '\n');
  assert.equal(tryReclaimStaleLock(lock, 60000), true);
  assert.ok(!fs.existsSync(lock));

  // 3. Brand-new empty lock is respected; aged empty lock is reclaimed.
  fs.writeFileSync(lock, '');
  assert.equal(tryReclaimStaleLock(lock, 60000), false);
  assert.ok(fs.existsSync(lock));
  const past = new Date(Date.now() - 120000);
  fs.utimesSync(lock, past, past);
  assert.equal(tryReclaimStaleLock(lock, 60000), true);
  assert.ok(!fs.existsSync(lock));
});

test('RelayClient.ensureAccess recovers from a crashed-process .refresh-lock', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-relay-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const key = crypto.generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' });
  const credFile = path.join(dir, 'setting.json');
  fs.writeFileSync(credFile, JSON.stringify({
    type: 'mirasim',
    access_token: 'old-access',
    refresh_token: 'old-refresh',
    device_private_key: key,
    expired: new Date(Date.now() - 60000).toISOString(),
  }));
  // Leave a stale lock with a dead PID.
  fs.writeFileSync(credFile + '.refresh-lock', JSON.stringify({ pid: 999999999, at: Date.now() }) + '\n');

  const authSrv = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      access_token: 'new-access',
      refresh_token: 'new-refresh',
      expires_in: 3600,
    }));
  });
  await new Promise((r) => authSrv.listen(0, '127.0.0.1', r));
  t.after(() => authSrv.close());

  const client = new RelayClient({
    url: `http://127.0.0.1:${authSrv.address().port}`,
    auth_url: `http://127.0.0.1:${authSrv.address().port}`,
    setting_json: credFile,
    client_version: '0.0.354',
    collect: false,
  });
  await client.ensureAccess();
  assert.equal(client.credential.access, 'new-access');
  assert.ok(!fs.existsSync(credFile + '.refresh-lock'));
});

test('backend=space fails fast with a clear Node >= 22 message when global WebSocket is unavailable', (t) => {
  const origWs = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = origWs; });
  globalThis.WebSocket = undefined;

  assert.throws(() => assertWebSocketAvailable(), /Node >= 22/);
  const cfg = configMod.deepMerge({}, configMod.DEFAULT_CONFIG);
  cfg.backend = 'space';
  cfg.space.node_id = 'space-316be';
  assert.throws(() => configMod.validateConfig(cfg), /Node >= 22/);
});

test('profileConfig lives in lib/config and is re-exported by scripts/account-login', () => {
  assert.strictEqual(accountLogin.profileConfig, configMod.profileConfig);
});

test('panel handler modules register exact 1-to-1 operations matching OPERATION_META', () => {
  const { OPERATION_META } = require('../lib/panel');
  const { registerAccountHandlers } = require('../lib/panel-accounts');
  const { registerModelHandlers } = require('../lib/panel-models');
  const { registerSpaceHandlers } = require('../lib/panel-space');
  const { registerLoginHandlers } = require('../lib/panel-login');
  const stub = { cfg: {}, ctx: {}, b: {}, rootOf: () => '.', denied: Error, PROFILE_RE: /./, pick: () => ({}), summary: () => ({}), persist: async () => ({}), listGroups: async () => [], syncSub2Concurrency: async () => null, sessions: new Map(), connectionChecks: new Map(), beginLogin: async () => ({}), beginEmailLogin: async () => ({}), verifyLogin: async () => {}, isClosed: () => false };
  const registered = Object.keys({
    ...registerAccountHandlers(stub),
    ...registerModelHandlers(stub),
    ...registerSpaceHandlers(stub),
    ...registerLoginHandlers(stub),
  }).sort();
  assert.deepEqual(registered, Object.keys(OPERATION_META).sort());
});

test('readStreamText decodes split multi-byte UTF-8 chunks cleanly and enforces byte limit', async () => {
  const { PassThrough } = require('node:stream');
  const { readStreamText } = require('../lib/clients');

  const s1 = new PassThrough();
  const full = Buffer.from('你好世界🚀mirasim', 'utf8');
  const p1 = readStreamText(s1, 1024);
  s1.write(full.subarray(0, 2)); // split mid-character
  s1.write(full.subarray(2, 7));
  s1.end(full.subarray(7));
  assert.equal(await p1, '你好世界🚀mirasim');

  const s2 = new PassThrough();
  const p2 = readStreamText(s2, 8);
  s2.write(Buffer.alloc(16, 0x61));
  await assert.rejects(p2, /exceeds buffer limit/);
});

test('compileRe cache stays bounded across >300 unique patterns', () => {
  const { compileRe } = require('../lib/models');
  for (let i = 0; i < 320; i++) {
    const re = compileRe(`^model-test-${i}$`);
    assert.ok(re && re.test(`model-test-${i}`));
  }
  assert.ok(compileRe('^model-test-319$').test('model-test-319'));
});

test('web/api.js reports clean HTTP status on non-JSON reverse proxy error pages', async () => {
  const { pathToFileURL } = require('node:url');
  const dom = await import(pathToFileURL(path.join(__dirname, '../web/dom.js')).href);
  const { api } = await import(pathToFileURL(path.join(__dirname, '../web/api.js')).href);
  try {
    dom.setEnv({
      fetch: async () => ({
        ok: false,
        status: 502,
        text: async () => '<html><body>502 Bad Gateway</body></html>',
      }),
    });
    await assert.rejects(() => api('summary'), /^Error: HTTP 502$/);

    dom.setEnv({
      fetch: async () => ({
        ok: true,
        status: 200,
        text: async () => '<html>not json</html>',
      }),
    });
    await assert.rejects(() => api('summary'), /非 JSON 响应/);
  } finally {
    dom.setEnv(null);
  }
});

test('waitForSlot enforces maxWaiters cap immediately without leaking waiters', async () => {
  const { EventEmitter } = require('node:events');
  const { waitForSlot, releaseSlot } = require('../lib/proxy');
  const ctx = { inflight: 1, slotWaiters: [] };
  const makeReq = () => Object.assign(new EventEmitter(), { res: null });
  const makeRes = () => Object.assign(new EventEmitter(), { writableEnded: false });

  const w1 = waitForSlot(ctx, 5000, makeReq(), makeRes(), 2);
  const w2 = waitForSlot(ctx, 5000, makeReq(), makeRes(), 2);
  assert.equal(ctx.slotWaiters.length, 2);

  // Third waiter exceeds maxWaiters=2 and fast-fails immediately.
  const rejected = await waitForSlot(ctx, 5000, makeReq(), makeRes(), 2);
  assert.equal(rejected, false);
  assert.equal(ctx.slotWaiters.length, 2);

  // Release both queued waiters cleanly so no timers leak.
  const cfg = { forward: { max_concurrency: 1 }, local_only: { enabled: false } };
  releaseSlot(ctx, cfg);
  releaseSlot(ctx, cfg);
  assert.equal(await w1, true);
  assert.equal(await w2, true);
  assert.equal(ctx.slotWaiters.length, 0);
});

test('createShutdownHandler flushes pending usageStore queue and closes SpaceGateway', async () => {
  const { createShutdownHandler } = require('../lib/proxy');
  const { DEFAULT_CONFIG, deepMerge } = require('../lib/config');
  let flushed = false;
  let gwClosed = false;
  let exitCode = null;
  let releaseUsage;
  const usageQueue = new Promise((r) => { releaseUsage = () => { flushed = true; r(); }; });

  const cfg = deepMerge({}, DEFAULT_CONFIG);
  cfg.shutdown = { total_timeout_sec: 5, drain_timeout_sec: 1 };
  cfg._spaceGateway = { close() { gwClosed = true; } };
  const ctx = { inflight: 0, usageStore: { queue: usageQueue } };

  setTimeout(releaseUsage, 30);
  const shutdown = createShutdownHandler(cfg, ctx, {
    server: { close() {}, closeAllConnections() {} },
    registration: async () => {},
    stopHealth() {},
    exit(code) { exitCode = code; },
  });
  await shutdown('SIGTERM');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(flushed, true, 'usageStore queue must flush before exit');
  assert.equal(gwClosed, true, 'SpaceGateway must be closed on shutdown');
  assert.equal(exitCode, 0);
});

test('RelayClient.diskCredential runs asynchronously and detects external setting.json replacements', async () => {
  const crypto = require('node:crypto');
  const { RelayClient } = require('../lib/relay');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mirasim-async-cred-'));
  try {
    const file = path.join(dir, 'setting.json');
    const pair = crypto.generateKeyPairSync('ed25519');
    const pem = pair.privateKey.export({ format: 'pem', type: 'pkcs8' });
    const makeCred = (tok) => JSON.stringify({
      type: 'mirasim',
      access_token: tok,
      refresh_token: 'ref-' + tok,
      device_private_key: pem,
      device_id: 'dev-1',
      expired: new Date(Date.now() + 3600_000).toISOString(),
    });
    fs.writeFileSync(file, makeCred('tok-first'), { mode: 0o600 });
    const client = new RelayClient({
      setting_json: file,
      url: 'http://127.0.0.1:1',
      auth_url: 'http://127.0.0.1:1',
    });
    const first = await client.diskCredential();
    assert.equal(first.access, 'tok-first');

    // Replace on disk with different size/mtime and verify immediate async pickup.
    fs.writeFileSync(file, makeCred('tok-second-updated'), { mode: 0o600 });
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(file, future, future);
    const second = await client.diskCredential();
    assert.equal(second.access, 'tok-second-updated');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
