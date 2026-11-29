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
const { relayAgent } = require('../lib/relay');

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
  let reads = 0;
  fs.readFileSync = function (file, ...rest) { if (path.resolve(String(file)) === path.resolve(settingFile)) reads++; return realRead.call(this, file, ...rest); };
  try {
    for (let i = 0; i < 3; i++) assert.equal((await post('/v1/messages', msg('again'))).status, 200);
    assert.equal(reads, 0, 'unchanged file: no read, parse or key import per request');
    await delay(20);
    writeCredential('access-2');   // replaced from outside, e.g. a manual import
    assert.equal((await post('/v1/messages', msg('after'))).status, 200);
    assert.ok(reads >= 1, 'a changed file is read again');
  } finally { fs.readFileSync = realRead; }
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
