'use strict';
// Hot-path behaviour of the relay proxy: concurrency slots, the short wait queue,
// protocol-shaped local errors, credential re-reads and health flap damping.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const b = require('../mirasim-bridge');
const { RelayClient, relayAgent } = require('../lib/relay');
const { normalizeResponses } = require('../lib/responses');
const { SpaceGateway } = require('../lib/space-gateway');
const { logFailure } = require('../lib/log');
const { waitForSlot } = require('../lib/proxy');

const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const close = (s) => new Promise((r) => { s.close(r); s.closeAllConnections?.(); });
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function setup(t, { slowMs = 0 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-hotpath-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const seen = [];
  const relay = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      if (req.url === '/v1/device/session') return res.end(JSON.stringify({ ticket: 'tkt', expiresIn: 600 }));
      seen.push({ url: req.url, agent: req.headers['x-mirasim-enc'] ? 'sealed' : null });
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (body.messages?.[0]?.content === 'slow') await delay(slowMs);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'msg', type: 'message', role: 'assistant', model: body.model, stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  const origin = `http://127.0.0.1:${await listen(relay)}`;
  t.after(() => close(relay));
  const cfg = b.deepMerge({}, b.DEFAULT_CONFIG);
  Object.assign(cfg, { backend: 'relay', bridge_secret: 'secret', _config_path: path.join(dir, 'config.json') });
  cfg.relay = { ...cfg.relay, url: origin, auth_url: origin, setting_json: 'setting.json' };
  cfg.constraints.disabled_models = [];
  const settingFile = path.join(dir, 'setting.json');
  const writeCredential = (access) => fs.writeFileSync(settingFile, JSON.stringify({
    type: 'mirasim', access_token: access, refresh_token: 'refresh-hot',
    device_private_key: key, expired: new Date(Date.now() + 3600000).toISOString(),
  }));
  const key = crypto.generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' });
  writeCredential('access-1');
  const ctx = b.newAccountCtx('hot');
  const app = b.createBridgeServer(cfg, ctx, 'secret', 4);
  const port = await listen(app);
  t.after(() => close(app));
  const post = (p, body, raw) => new Promise((resolve, reject) => {
    const data = raw ?? JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, path: p, method: 'POST',
      headers: { 'x-api-key': 'secret', 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } },
      (r) => { let text = ''; r.setEncoding('utf8'); r.on('data', (c) => { text += c; }); r.on('end', () => resolve({ status: r.statusCode, body: text })); });
    req.on('error', reject); req.end(data);
  });
  const msg = (content) => ({ model: 'claude-haiku-5-5', max_tokens: 16, messages: [{ role: 'user', content }] });
  return { cfg, ctx, post, msg, seen, settingFile, writeCredential };
}

test('a slow usage write does not keep holding the concurrency slot', async (t) => {
  const { cfg, ctx, post, msg } = await setup(t);
  cfg.forward.max_concurrency = 1; cfg.forward.queue_wait_ms = 0;
  ctx.usageStore = { record: () => new Promise(() => {}) };   // the disk never answers
  assert.equal((await post('/v1/messages', msg('one'))).status, 200);
  const second = await post('/v1/messages', msg('two'));
  assert.equal(second.status, 200, second.body);
  assert.equal(ctx.inflight, 0);
});

test('a full gate waits briefly for a slot instead of rejecting at once', async (t) => {
  const { cfg, ctx, post, msg } = await setup(t, { slowMs: 300 });
  cfg.forward.max_concurrency = 1; cfg.forward.queue_wait_ms = 3000;
  const [a, bb] = await Promise.all([post('/v1/messages', msg('slow')), (async () => { await delay(50); return post('/v1/messages', msg('next')); })()]);
  assert.equal(a.status, 200, a.body);
  assert.equal(bb.status, 200, 'the second request got the slot the first one released');
  assert.equal(ctx.inflight, 0);
  assert.equal(ctx.counters.rejected, 0);

  // A wait that runs out still answers 503, so sub2api fails over as before.
  cfg.forward.queue_wait_ms = 100;
  const [, late] = await Promise.all([post('/v1/messages', msg('slow')), (async () => { await delay(30); return post('/v1/messages', msg('late')); })()]);
  assert.equal(late.status, 503);
  assert.match(late.body, /over concurrency limit/);
  assert.equal((ctx.slotWaiters || []).length, 0, 'a timed-out waiter leaves the queue');
  assert.equal(ctx.inflight, 0);

  // queue_wait_ms 0 keeps the old reject-immediately behaviour.
  cfg.forward.queue_wait_ms = 0;
  const [, now] = await Promise.all([post('/v1/messages', msg('slow')), (async () => { await delay(30); return post('/v1/messages', msg('now')); })()]);
  assert.equal(now.status, 503);
});

test('local errors use the OpenAI shape on OpenAI routes and the Anthropic shape on Messages', async (t) => {
  const { post } = await setup(t);
  const openai = await post('/v1/chat/completions', null, '{not json');
  assert.equal(openai.status, 400);
  const o = JSON.parse(openai.body);
  assert.equal(o.type, undefined);
  assert.equal(typeof o.error.message, 'string');
  assert.equal(o.error.type, 'invalid_request_error');
  assert.ok('code' in o.error && 'param' in o.error, 'OpenAI clients expect code/param keys');

  const anthropic = await post('/v1/messages', null, '{not json');
  assert.equal(anthropic.status, 400);
  const a = JSON.parse(anthropic.body);
  assert.equal(a.type, 'error');
  assert.equal(a.error.type, 'invalid_request_error');
});

test('setting.json is re-read only when the file changes', async (t) => {
  const { cfg, post, msg, settingFile, writeCredential } = await setup(t);
  assert.equal((await post('/v1/messages', msg('warm'))).status, 200);
  const realRead = fs.readFileSync;
  const realReadAsync = fs.promises.readFile;
  let reads = 0;
  let syncReads = 0;
  fs.readFileSync = function (file, ...rest) {
    if (path.resolve(String(file)) === path.resolve(settingFile)) { reads++; syncReads++; }
    return realRead.call(this, file, ...rest);
  };
  fs.promises.readFile = function (file, ...rest) {
    if (path.resolve(String(file)) === path.resolve(settingFile)) reads++;
    return realReadAsync.call(this, file, ...rest);
  };
  try {
    for (let i = 0; i < 3; i++) assert.equal((await post('/v1/messages', msg('again'))).status, 200);
    assert.equal(reads, 0, 'unchanged file: no read, parse or key import per request');
    await delay(20);
    writeCredential('access-2');   // replaced from outside, e.g. a manual import
    assert.equal((await post('/v1/messages', msg('after'))).status, 200);
    assert.ok(reads >= 1, 'a changed file is read again');
    assert.equal(syncReads, 0, 'hot-path credential reload stays asynchronous');
  } finally { fs.readFileSync = realRead; fs.promises.readFile = realReadAsync; }
  assert.equal(b.getRelay(cfg).credential.access, 'access-2');
});

test('the relay agent header uses the model the caller already parsed', () => {
  assert.equal(relayAgent('/v1/messages', Buffer.from('not json at all'), 'deepseek-flash'), 'dsh');
  assert.equal(relayAgent('/v1/messages', Buffer.from(JSON.stringify({ model: 'kimi-k3' }))), 'kimi', 'callers without a model still work');
  assert.equal(relayAgent('/v1/responses', Buffer.alloc(0), 'deepseek-flash'), 'codex');
});

test('an account that keeps flapping waits longer before each RESUME; pausing is never delayed', async () => {
  const cfg = b.deepMerge({}, b.DEFAULT_CONFIG);
  cfg.health.min_dwell_sec = 60; cfg.health.success_threshold = 1; cfg.health.fail_threshold = 1;
  const original = { ...b.s2 };
  const events = [];
  try {
    b.s2.setSchedulable = async (_, id, enabled) => { events.push(enabled ? 'resume' : 'pause'); };
    b.s2.clearTempUnschedulable = async () => {}; b.s2.clearError = async () => {}; b.s2.clearRateLimit = async () => {};
    const sm = new b.ScheduleState(cfg, 7);
    await sm.onProbe(true);                       // unknown → on
    sm.lastTransitionAt -= 61_000;
    await sm.onProbe(false);                      // paused right after resuming: a flap
    assert.deepEqual(events, ['resume', 'pause']);
    assert.equal(sm.flaps, 1);
    assert.equal(sm.resumeDwellMs(), 120_000);

    sm.lastTransitionAt = Date.now() - 61_000;    // past the base dwell, not the doubled one
    await sm.onProbe(true);
    assert.deepEqual(events, ['resume', 'pause'], 'held back by flap damping');
    sm.lastTransitionAt = Date.now() - 121_000;
    await sm.onProbe(true);
    assert.deepEqual(events, ['resume', 'pause', 'resume']);

    sm.lastTransitionAt = Date.now() - 61_000;
    await sm.onProbe(false);                      // pause still only needs the base dwell
    assert.deepEqual(events.at(-1), 'pause');
    assert.equal(sm.flaps, 2);

    // A long healthy run forgives the history.
    sm.desired = 'on'; sm.lastResumeAt = Date.now() - 31 * 60_000;
    await sm.onProbe(true);
    assert.equal(sm.flaps, 0);
  } finally { Object.assign(b.s2, original); }
});

test('stale reusedSocket ECONNRESET before headers auto-retries once on fresh socket (relay & session); post-header/non-reused/4xx-5xx never retry', async (t) => {
  const net = require('node:net');
  // 1. Relay backend: upstream closes idle keep-alive socket right as the second request arrives.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-stale-relay-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let relayReqCount = 0;
  let relayConnCount = 0;
  let dropNextReused = false;
  let upstreamStatus = 200;
  let postHeaderDrop = false;
  const relaySrv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/v1/device/session') return res.end(JSON.stringify({ ticket: 'tkt', expiresIn: 600 }));
      if (dropNextReused) {
        dropNextReused = false;
        req.socket.destroy();
        return;
      }
      relayReqCount++;
      if (postHeaderDrop) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"type":"message_start","message":{"id":"m","usage":{}}}\n\n');
        setTimeout(() => res.destroy(), 10);
        return;
      }
      if (upstreamStatus !== 200) {
        res.writeHead(upstreamStatus, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'status ' + upstreamStatus } }));
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'msg', type: 'message', role: 'assistant', model: 'claude-haiku-5-5', stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  relaySrv.on('connection', () => { relayConnCount++; });
  const relayOrigin = `http://127.0.0.1:${await listen(relaySrv)}`;
  t.after(() => close(relaySrv));

  const cfg = b.deepMerge({}, b.DEFAULT_CONFIG);
  Object.assign(cfg, { backend: 'relay', bridge_secret: 'secret', _config_path: path.join(dir, 'config.json') });
  cfg.relay = { ...cfg.relay, url: relayOrigin, auth_url: relayOrigin, setting_json: 'setting.json' };
  cfg.constraints.disabled_models = [];
  const key = crypto.generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' });
  fs.writeFileSync(path.join(dir, 'setting.json'), JSON.stringify({
    type: 'mirasim', access_token: 'access-stale', refresh_token: 'refresh-stale',
    device_private_key: key, expired: new Date(Date.now() + 3600000).toISOString(),
  }));
  const ctx = b.newAccountCtx('stale');
  const recorded = [];
  ctx.usageStore = { record: async (row) => recorded.push(row), query: async () => ({}), setPrice: async () => ({}) };
  const app = b.createBridgeServer(cfg, ctx, 'secret', 4);
  const port = await listen(app);
  t.after(() => close(app));

  const callMsg = () => new Promise((resolve, reject) => {
    const data = JSON.stringify({ model: 'claude-haiku-5-5', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] });
    const req = http.request({ host: '127.0.0.1', port, path: '/v1/messages', method: 'POST',
      headers: { 'x-api-key': 'secret', 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } },
      (r) => { let body = ''; r.setEncoding('utf8'); r.on('data', (c) => { body += c; }); r.on('end', () => resolve({ status: r.statusCode, body })); });
    req.on('error', reject);
    req.end(data);
  });

  // Warm the keep-alive socket pool.
  assert.equal((await callMsg()).status, 200);
  const connsBefore = relayConnCount;
  // Arm stale socket destruction on next reuse: request should transparently retry once with agent:false and succeed!
  dropNextReused = true;
  const beforeRelay = relayReqCount;
  const recovered = await callMsg();
  assert.equal(recovered.status, 200, recovered.body);
  assert.equal(relayConnCount, connsBefore + 1, 'retry opened a brand-new fresh socket after reusedSocket drop');
  assert.equal(relayReqCount, beforeRelay + 1, 'server only processed the retried request once');
  assert.equal(recorded.at(-1).attempts, 1, 'st.attempts must not double-count internal socket retry');

  // Verify 4xx / 5xx HTTP responses are NOT retried.
  for (const st of [400, 500, 503, 401]) {
    upstreamStatus = st;
    const before = relayReqCount;
    const res = await callMsg();
    assert.ok(res.status >= 400);
    assert.equal(relayReqCount, before + 1, `HTTP ${st} must never retry`);
  }
  upstreamStatus = 200;
  const relayClient = b.getRelay(cfg);
  relayClient.ticketRetry = 0; relayClient.forceRefresh = false; relayClient.refreshRetry = 0;

  // Verify post-header stream drop is NOT retried.
  postHeaderDrop = true;
  const beforePostDrop = relayReqCount;
  const dropped = await callMsg();
  assert.equal(dropped.status, 200);
  assert.match(dropped.body, /upstream_stream_truncated|upstream_stream_interrupted/);
  assert.equal(relayReqCount, beforePostDrop + 1, 'post-header failure must never retry');
  postHeaderDrop = false;

  // Verify non-reused socket failure (fresh socket immediately reset) is NOT retried.
  let freshConnAttempts = 0;
  const deadSrv = net.createServer((sock) => { freshConnAttempts++; sock.destroy(); });
  const deadPort = await listen(deadSrv);
  t.after(() => close(deadSrv));
  const deadClient = new RelayClient({ url: `http://127.0.0.1:${deadPort}`, auth_url: `http://127.0.0.1:${deadPort}`, setting_json: path.join(dir, 'setting.json'), client_version: '0.0.354' });
  deadClient.ticket = 'tkt'; deadClient.ticketExpires = Date.now() + 600000;
  await assert.rejects(deadClient.request({ path: '/v1/models' }));
  assert.equal(freshConnAttempts, 1, 'non-reused fresh socket failure must not retry');

  // 2. Session backend (requestUpstream): reused keep-alive socket drop recovers once.
  let sessDrop = false;
  let sessHits = 0;
  let sessConns = 0;
  const sessSrv = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (sessDrop) { sessDrop = false; req.socket.destroy(); return; }
      sessHits++;
      res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}');
    });
  });
  sessSrv.on('connection', () => { sessConns++; });
  const sessPort = await listen(sessSrv);
  t.after(() => close(sessSrv));
  const sessAgent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => sessAgent.destroy());
  const target = { port: sessPort, basePath: '', token: 'tok' };
  const r1 = await b.requestUpstream(target, sessAgent, { method: 'GET', path: '/v1/models', headers: {} });
  await b.readStreamText(r1);
  assert.equal(sessConns, 1);
  sessDrop = true;
  const beforeSess = sessHits;
  const r2 = await b.requestUpstream(target, sessAgent, { method: 'GET', path: '/v1/models', headers: {} });
  assert.equal(r2.statusCode, 200);
  assert.equal(await b.readStreamText(r2), '{"ok":true}');
  assert.equal(sessConns, 2);
  assert.equal(sessHits, beforeSess + 1);
});

test('normalizeResponses({ own: true }) avoids structuredClone while default preserves immutability, and proxy parses /v1/responses once', async (t) => {
  const input = { model: 'gpt-6-astra', input: 'hi', stream: false, temperature: 0.5 };
  const snap = structuredClone(input);
  const cloned = normalizeResponses(input, { defaultEffort: 'high' });
  assert.deepEqual(input, snap, 'default own=false must not mutate caller input');
  assert.equal(cloned.body.stream, true);
  assert.equal(cloned.body.temperature, undefined);

  const ownedInput = structuredClone(input);
  const owned = normalizeResponses(ownedInput, { defaultEffort: 'high', own: true });
  assert.equal(owned.body, ownedInput, 'own=true normalizes in place without structuredClone');
  assert.deepEqual(owned.body, cloned.body);

  // Integration check: large /v1/responses payload is JSON.parsed only once on proxy hotpath.
  const { post } = await setup(t);
  const largePayload = JSON.stringify({
    model: 'gpt-6-astra',
    stream: false,
    input: [{ role: 'user', content: 'x'.repeat(32768) }],
  });
  const realParse = JSON.parse;
  let clientBodyParses = 0;
  JSON.parse = function (text, ...rest) {
    if (text === largePayload) clientBodyParses++;
    return realParse.call(this, text, ...rest);
  };
  try {
    // Upstream mock in setup returns Anthropic JSON; we only inspect parse count in prepareProxyBody.
    await post('/v1/responses', null, largePayload);
    assert.equal(clientBodyParses, 1, 'large /v1/responses body must be JSON.parsed at most once');
  } finally {
    JSON.parse = realParse;
  }
});

test('Content-Length > limit fails fast with 413 and Connection: close without buffering the body', async (t) => {
  const net = require('node:net');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-413-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cfg = b.deepMerge({}, b.DEFAULT_CONFIG);
  Object.assign(cfg, { backend: 'relay', bridge_secret: 'secret', _config_path: path.join(dir, 'config.json') });
  cfg.relay = { ...cfg.relay, url: 'http://127.0.0.1:1', auth_url: 'http://127.0.0.1:1', setting_json: 'setting.json' };
  cfg.forward.replay_buffer_mb = 1;
  const key = crypto.generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' });
  fs.writeFileSync(path.join(dir, 'setting.json'), JSON.stringify({
    type: 'mirasim', access_token: 'a', refresh_token: 'r', device_private_key: key, expired: new Date(Date.now() + 3600000).toISOString(),
  }));
  const ctx = b.newAccountCtx('413');
  const app = b.createBridgeServer(cfg, ctx, 'secret', 2);
  const port = await listen(app);
  t.after(() => close(app));

  // Send only headers declaring 50MB without sending the body: server must reject immediately.
  const t0 = Date.now();
  const raw = await new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write('POST /v1/messages HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Api-Key: secret\r\nContent-Type: application/json\r\nContent-Length: 52428800\r\n\r\n');
    });
    let out = '';
    sock.on('data', (c) => { out += c.toString('utf8'); });
    sock.on('end', () => resolve(out));
    sock.on('error', reject);
  });
  const elapsed = Date.now() - t0;
  assert.match(raw, /^HTTP\/1\.1 413 /);
  assert.match(raw, /\r\nconnection: close\r\n/i);
  assert.match(raw, /request_too_large/);
  assert.ok(elapsed < 500, `expected immediate fail-fast 413 + close, took ${elapsed}ms`);
  assert.equal(ctx.inflight, 0);

  // Also verify Transfer-Encoding: chunked exceeding replay_buffer_mb returns 413 + Connection: close AND closes the TCP socket promptly.
  const t1 = Date.now();
  const chunkedRaw = await new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write('POST /v1/messages HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Api-Key: secret\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n');
      const chunk = 'a'.repeat(1200 * 1024);
      sock.write(chunk.length.toString(16) + '\r\n' + chunk + '\r\n0\r\n\r\n');
    });
    let out = '';
    sock.on('data', (c) => { out += c.toString('utf8'); });
    sock.on('end', () => resolve(out));
    sock.on('error', reject);
  });
  const chunkedElapsed = Date.now() - t1;
  assert.match(chunkedRaw, /^HTTP\/1\.1 413 /);
  assert.match(chunkedRaw, /\r\nconnection: close\r\n/i);
  assert.match(chunkedRaw, /request_too_large/);
  assert.ok(chunkedElapsed < 500, `expected chunked 413 socket to close promptly, took ${chunkedElapsed}ms`);
  assert.equal(ctx.inflight, 0);

  // Unterminated chunked stream exceeding replay_buffer_mb must fail fast WITHOUT waiting for 0\r\n\r\n.
  const t2 = Date.now();
  const streamingRaw = await new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write('POST /v1/messages HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Api-Key: secret\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n');
      const chunk = 'b'.repeat(1200 * 1024);
      sock.write(chunk.length.toString(16) + '\r\n' + chunk + '\r\n');
      // Deliberately omit the terminating `0\r\n\r\n` chunk!
    });
    let out = '';
    sock.on('data', (c) => { out += c.toString('utf8'); });
    sock.on('end', () => resolve(out));
    sock.on('error', reject);
  });
  const streamingElapsed = Date.now() - t2;
  assert.match(streamingRaw, /^HTTP\/1\.1 413 /);
  assert.match(streamingRaw, /\r\nconnection: close\r\n/i);
  assert.match(streamingRaw, /request_too_large/);
  assert.ok(streamingElapsed < 500, `expected unterminated chunked 413 to fail fast, took ${streamingElapsed}ms`);
  assert.equal(ctx.inflight, 0);
});

test('SpaceGateway caps handshake is event-driven (no setInterval polling, < 48ms)', async () => {
  class FastSocket {
    constructor() { this.readyState = 0; this.listeners = new Map(); FastSocket.last = this; }
    addEventListener(type, fn) { (this.listeners.get(type) || this.listeners.set(type, []).get(type)).push(fn); }
    send(raw) {
      const frame = JSON.parse(raw);
      if (frame.type === 'gatewayAuth') {
        queueMicrotask(() => {
          for (const fn of this.listeners.get('message') || []) fn({ data: JSON.stringify({ type: 'gatewayHostCaps', caps: ['ctl'] }) });
        });
      }
    }
    close() { this.readyState = 3; }
    open() { this.readyState = 1; for (const fn of this.listeners.get('open') || []) fn({}); }
  }
  const origWs = globalThis.WebSocket;
  const origInterval = globalThis.setInterval;
  let intervalCalls = 0;
  globalThis.WebSocket = FastSocket;
  globalThis.setInterval = (...args) => { intervalCalls++; return origInterval(...args); };
  try {
    const gw = new SpaceGateway({
      nodeId: 'space-fast',
      gatewayUrl: 'wss://127.0.0.1/ws',
      mint: async () => ({ status: 200, json: { session: 'h.e30.s', gatewayUrl: 'wss://127.0.0.1/ws' } }),
    });
    const t0 = process.hrtime.bigint();
    const p = gw.connect();
    for (let i = 0; i < 50 && !FastSocket.last; i++) await delay(1);
    FastSocket.last.open();
    await p;
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    assert.deepEqual(gw.caps, ['ctl']);
    assert.equal(intervalCalls, 0, 'connect() must not poll with setInterval');
    assert.ok(ms < 48, `expected event-driven handshake < 48ms, got ${ms.toFixed(2)}ms`);
    gw.close();
  } finally {
    globalThis.WebSocket = origWs;
    globalThis.setInterval = origInterval;
  }
});

test('logFailure writes asynchronously without blocking the event loop', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-asynclog-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const logFile = path.join(dir, 'requests.log');
  const cfg = { forward: { log_failures: true, failure_log: logFile } };
  const realAppendSync = fs.appendFileSync;
  fs.appendFileSync = () => { throw Error('sync appendFileSync must not be called'); };
  try {
    const p1 = logFailure(cfg, { status: 400, msg: 'one' });
    const p2 = logFailure(cfg, { status: 400, msg: 'two' });
    await Promise.all([p1, p2]);
  } finally {
    fs.appendFileSync = realAppendSync;
  }
  const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.deepEqual(lines.map((l) => l.msg), ['one', 'two']);
});

test('waitForSlot cleans up queued waiter when res closes before slot is granted', async () => {
  const { EventEmitter } = require('node:events');
  const ctx = { slotWaiters: [] };
  const req = new EventEmitter();
  const res = new EventEmitter();
  res.writableEnded = false;
  const waiting = waitForSlot(ctx, 5000, req, res);
  assert.equal(ctx.slotWaiters.length, 1);
  res.emit('close');
  assert.equal(await waiting, false);
  assert.equal(ctx.slotWaiters.length, 0);
});
