'use strict';
// End-to-end: a relay that refuses /v1/models with credit_exhausted_shared while
// /v1/model-roster still answers — the exact state observed live on 2026-10-24.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { Readable } = require('node:stream');
const b = require('../mirasim-bridge');
const { createPanel } = require('../lib/panel');
const { createCredential } = require('../lib/login');

const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const close = (s) => new Promise((r) => { s.close(r); s.closeAllConnections(); });

const ROSTER = {
  version: '2026-10-24.v3+qaad272ef+sc5edcdfa',
  cli: { codex: { minVersion: '0.159.3' } },
  agents: { codex: [{ id: 'gpt-6-astra' }, { id: 'gpt-6-luna' }], claude: [{ id: 'claude-opus-5-5' }] },
  served: ['gpt-6-astra', 'gpt-6-luna', 'claude-opus-5-5'],
  withdrawn: ['claude-sonnet-5'],
  models: {
    'gpt-6-astra': { effort: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], pricing: { input: 10, output: 50 } },
    'gpt-6-luna': { effort: ['low', 'medium', 'high', 'xhigh', 'max'], pricing: { input: 0.1, output: 0.5 } },
  },
};
const QUOTA_BODY = JSON.stringify({ error: { message: '平台的共享额度已用尽', type: 'credit_exhausted_shared' } });

test('shared-quota refusal keeps the account reachable via roster and names the cause', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-quota-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const seen = [];
  const server = http.createServer((req, res) => {
    req.resume();
    if (req.url === '/v1/device/session') return res.end('{"ticket":"t","expiresIn":600}');
    seen.push(req.url);
    if (req.url === '/v1/models') {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '3600',
        'x-mirasim-error': 'mirasim-router:quota_exhausted', 'x-router-failure': 'quota; scope=account', 'x-should-retry': 'false' });
      return res.end(QUOTA_BODY);
    }
    if (req.url === '/v1/model-roster') return res.end(JSON.stringify(ROSTER));
    if (req.url === '/v1/limits') return res.end('{"windows":[{"name":"30d","used":14728.996882,"budget":1,"reset_at":1794227913}]}');
    res.writeHead(404); res.end();
  });
  const origin = `http://127.0.0.1:${await listen(server)}`;
  t.after(() => close(server));

  const cfg = b.deepMerge({}, b.DEFAULT_CONFIG);
  Object.assign(cfg, { backend: 'relay', bridge_secret: 'secret', _config_path: path.join(dir, 'config.json') });
  cfg.relay = { ...cfg.relay, url: origin, auth_url: origin, setting_json: 'setting.json' };
  cfg.quota.enabled = false; cfg.membership.enabled = false; cfg.keepalive.enabled = false;
  fs.writeFileSync(cfg._config_path, JSON.stringify(cfg));
  fs.writeFileSync(path.join(dir, 'setting.json'), JSON.stringify(createCredential({ access: 'access-test', refresh: 'refresh-test' })));

  const ctx = b.newAccountCtx('main');
  const target = b.resolveTarget(cfg);
  const probe = await b.probeUpstream(target, '/v1/models', cfg);
  assert.equal(probe.status, 429);
  assert.equal(probe.failure.kind, 'quota');
  assert.equal(probe.failure.retry_after_sec, 3600);
  assert.equal(probe.failure.should_retry, false);
  assert.equal(probe.failure.detail, 'credit_exhausted_shared');
  assert.equal(b.getRelay(cfg).ready, false);
  assert.equal(b.getRelay(cfg).probe.kind, 'quota');
  assert.equal(b.getRelay(cfg).probe.status, 429);

  // The roster still answers: that is reachability, and it carries the routable set.
  const roster = await b.fetchRoster(cfg, ctx);
  assert.deepEqual(b.rosterIds(roster).sort(), ['claude-opus-5-5', 'gpt-6-luna', 'gpt-6-astra'].sort());
  assert.deepEqual(roster.models['gpt-6-astra'].effort.slice(-1), ['ultra']);
  assert.deepEqual(roster.withdrawn, ['claude-sonnet-5']);

  // ...and a second call inside the TTL must not hit the relay again.
  const before = seen.filter((p) => p === '/v1/model-roster').length;
  await b.fetchRoster(cfg, ctx);
  assert.equal(seen.filter((p) => p === '/v1/model-roster').length, before, 'roster is TTL-cached');

  // Health tick (default backoff.enabled=false): probe fails, roster is read, no 3600s cooldown lockout.
  ctx.sm = null;
  await b.accountHealthTick({ key: 'main', cfg, ctx }, { tickCount: 1, withSub2api: false, args: { flags: {} }, recheckEvery: 10 });
  assert.equal(ctx.lastProbeFailure.kind, 'quota');
  assert.equal(ctx.lastProbeFailure.retry_after_sec, 3600);
  assert.ok(ctx.roster, 'roster cached even while /v1/models is refused');
  assert.equal(ctx.lastHealthy, false, 'a quota-exhausted account must not report healthy');
  assert.equal(ctx.probeCooldownUntil, 0, 'backoff.enabled=false does not lock account into probe cooldown');

  // When backoff.enabled=true, quota refusal enters retry-after probe cooldown and skips next tick.
  cfg.backoff.enabled = true;
  await b.accountHealthTick({ key: 'main', cfg, ctx }, { tickCount: 2, withSub2api: false, args: { flags: {} }, recheckEvery: 10 });
  assert.ok(ctx.probeCooldownUntil > Date.now() + 3000 * 1000, 'quota refusal enters retry-after probe cooldown when backoff.enabled=true');
  const modelsCallsBefore = seen.filter((p) => p === '/v1/models').length;
  await b.accountHealthTick({ key: 'main', cfg, ctx }, { tickCount: 3, withSub2api: false, args: { flags: {} }, recheckEvery: 10 });
  assert.equal(seen.filter((p) => p === '/v1/models').length, modelsCallsBefore, 'health tick skips /v1/models during quota cooldown');
  assert.equal(ctx.counters.probe_cooldown_skipped, 1);
});

test('dead refresh token suppresses 30s health probes and auto-recovers when setting.json is replaced', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-reauth-cooldown-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let refreshHits = 0, modelHits = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    if (req.url === '/auth/refresh') {
      refreshHits++;
      res.writeHead(401, { 'content-type': 'application/json' });
      return res.end('{"error":"invalid_grant"}');
    }
    if (req.url === '/v1/device/session') return res.end('{"ticket":"t","expiresIn":600}');
    if (req.url === '/v1/models') {
      modelHits++;
      return res.end('{"object":"list","data":[{"id":"claude-opus-5-5"}]}');
    }
    res.writeHead(404); res.end();
  });
  const origin = `http://127.0.0.1:${await listen(server)}`;
  t.after(() => close(server));

  const credFile = path.join(dir, 'setting.json');
  const cfg = b.deepMerge({}, b.DEFAULT_CONFIG);
  Object.assign(cfg, { backend: 'relay', bridge_secret: 'secret', _config_path: path.join(dir, 'config.json') });
  cfg.relay = { ...cfg.relay, url: origin, auth_url: origin, setting_json: 'setting.json' };
  cfg.quota.enabled = true; cfg.membership.enabled = true; cfg.keepalive.enabled = false;
  fs.writeFileSync(cfg._config_path, JSON.stringify(cfg));
  // Expired access token forces /auth/refresh.
  fs.writeFileSync(credFile, JSON.stringify({ ...createCredential({ access: 'dead-access', refresh: 'dead-refresh' }), expired: new Date(Date.now() - 60000).toISOString() }));

  const ctx = b.newAccountCtx('main');
  await b.accountHealthTick({ key: 'dead', cfg, ctx }, { tickCount: 1, withSub2api: false, args: { flags: {} }, recheckEvery: 10 });
  assert.equal(refreshHits, 1, 'initial tick discovers permanent 401 refresh failure');
  assert.ok(b.getRelay(cfg).needsReauth(), 'relay marks account as needs_reauth');

  // Subsequent ticks must not hammer /auth/refresh or /v1/models.
  await b.accountHealthTick({ key: 'dead', cfg, ctx }, { tickCount: 2, withSub2api: false, args: { flags: {} }, recheckEvery: 10 });
  await b.accountHealthTick({ key: 'dead', cfg, ctx }, { tickCount: 3, withSub2api: false, args: { flags: {} }, recheckEvery: 10 });
  assert.equal(refreshHits, 1, 'subsequent ticks skip network refresh while reauth is pending');
  assert.equal(ctx.counters.reauth_probe_skipped, 2);

  // Replacing setting.json on disk automatically clears reauth and resumes probing.
  fs.writeFileSync(credFile, JSON.stringify({ ...createCredential({ access: 'fresh-access', refresh: 'fresh-refresh' }), expired: new Date(Date.now() + 3600000).toISOString() }));
  await b.accountHealthTick({ key: 'dead', cfg, ctx }, { tickCount: 4, withSub2api: false, args: { flags: {} }, recheckEvery: 10 });
  assert.equal(b.getRelay(cfg).needsReauth(), null, 'replaced credential clears reauth');
  assert.equal(modelHits, 1, 'fresh credential resumes normal health probe');
});

test('ScheduleState logs include account label and cmdRegister preserves groups on 404 without pausing existing account', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-reg-404-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let pausedCalls = 0;
  const putBodies = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.method === 'GET' && req.url.startsWith('/api/v1/admin/accounts?')) {
        return res.end(JSON.stringify({ code: 0, data: { items: [{ id: 103, name: 'mira-broken', platform: 'anthropic', type: 'apikey', credentials: {} }], total: 1 } }));
      }
      if (req.method === 'POST' && req.url === '/api/v1/admin/accounts/103/schedulable') {
        pausedCalls++;
        return res.end(JSON.stringify({ code: 0, data: {} }));
      }
      if (req.method === 'PUT' && req.url === '/api/v1/admin/accounts/103') {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        putBodies.push(body);
        if (body.group_ids) {
          res.writeHead(404);
          return res.end(JSON.stringify({ code: 404, message: 'group not found' }));
        }
        return res.end(JSON.stringify({ code: 0, data: { id: 103 } }));
      }
      res.writeHead(404); res.end(JSON.stringify({ code: 404, message: 'not found' }));
    });
  });
  const origin = `http://127.0.0.1:${await listen(server)}`;
  t.after(() => close(server));

  const cfg = b.deepMerge({}, b.DEFAULT_CONFIG);
  Object.assign(cfg, { backend: 'relay', bridge_secret: 'secret', _config_path: path.join(dir, 'config.json') });
  cfg.sub2api = { ...cfg.sub2api, base_url: origin, admin_api_key: 'k', account_name: 'mira-broken', group_ids: [15], manage_existing_groups: true };

  const reg = await b.cmdRegister(cfg, { flags: {} }, b.managedAccounts(cfg)[0], { tag: 'broken-acct' });
  assert.equal(reg.id, 103);
  assert.equal(reg.reachable, true);
  assert.equal(pausedCalls, 0, 'existing account must not be paused during register when sync_models=false');
  assert.equal(putBodies.length, 2, 'retries PUT without group_ids after 404 group not found');
  assert.deepEqual(putBodies[0].group_ids, [15]);
  assert.equal(putBodies[1].group_ids, undefined);
  assert.ok(b.recentLogs(50).some((line) => line.includes('[broken-acct]') && line.includes('group_ids [15]')));

  const sm = new b.ScheduleState(cfg, 103, '[broken-acct] (id=103)');
  await sm.pause('测试暂停');
  assert.ok(b.recentLogs(50).some((line) => line.includes('[broken-acct] (id=103) sub2api PAUSE 成功')));
});

test('panel falls back to roster ids when the catalog is refused, and flags withdrawn ids', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-quota-panel-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cfg = b.deepMerge({}, b.DEFAULT_CONFIG);
  Object.assign(cfg, { backend: 'relay', bridge_secret: 'secret', _config_path: path.join(dir, 'config.json'), _relay_mode: 'quota' });
  fs.writeFileSync(cfg._config_path, JSON.stringify(cfg));
  const ctx = b.newAccountCtx('main');
  // Simulate the relay exactly as the live one behaves today.
  const relay = {
    request: async ({ path: route }) => {
      if (route === '/v1/models') {
        const body = Buffer.from(QUOTA_BODY);
        return Object.assign(Readable.from([body]), { statusCode: 429, headers: { 'retry-after': '3600' } });
      }
      if (route === '/v1/model-roster') return Object.assign(Readable.from([Buffer.from(JSON.stringify(ROSTER))]), { statusCode: 200 });
      return Object.assign(Readable.from([Buffer.from('{}')]), { statusCode: 404 });
    },
  };
  const readAll = async (stream) => { const parts = []; for await (const c of stream) parts.push(c); return Buffer.concat(parts).toString('utf8'); };
  const fake = {
    ...b,
    getRelay: () => relay,
    rosterIds: b.rosterIds,
    // Mirrors bridge.fetchRoster, but over the injected relay above.
    fetchRoster: async (c, cctx = {}, { force = false } = {}) => {
      const at = Date.parse(cctx.roster?.fetched_at || '');
      if (!force && cctx.roster && Number.isFinite(at) && Date.now() - at < 600000) return cctx.roster;
      const res = await relay.request({ path: '/v1/model-roster' });
      if (res.statusCode !== 200) { cctx.roster_error = 'roster HTTP ' + res.statusCode; return cctx.roster || null; }
      cctx.roster = b.summarizeRoster(JSON.parse(await readAll(res)));
      return cctx.roster;
    },
  };
  const panel = createPanel(cfg, ctx, { bridge: fake });
  t.after(() => panel.close());
  const rows = await panel.call('models', {});
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.deepEqual(Object.keys(byId).sort(), ['claude-opus-5-5', 'gpt-6-luna', 'gpt-6-astra'].sort());
  assert.equal(byId['gpt-6-astra'].source, 'roster');
  assert.deepEqual(byId['gpt-6-astra'].effort.slice(-1), ['ultra']);
  assert.equal(byId['gpt-6-astra'].served, true);
  assert.deepEqual(byId['gpt-6-luna'].effort.includes('ultra'), false);
  assert.equal(byId['gpt-6-astra'].withdrawn, false);
});

test('reverse-proxy GET /v1/models falls back to /v1/model-roster on relay 429 without tripping backoff', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-proxy-roster-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const server = http.createServer((req, res) => {
    req.resume();
    if (req.url === '/v1/device/session') return res.end('{"ticket":"t","expiresIn":600}');
    if (req.url === '/v1/models') {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '3600', 'x-mirasim-error': 'mirasim-router:quota_exhausted' });
      return res.end(QUOTA_BODY);
    }
    if (req.url === '/v1/model-roster') return res.end(JSON.stringify(ROSTER));
    res.writeHead(404); res.end();
  });
  const origin = `http://127.0.0.1:${await listen(server)}`;
  t.after(() => close(server));

  const cfg = b.deepMerge({}, b.DEFAULT_CONFIG);
  Object.assign(cfg, { backend: 'relay', bridge_secret: 'secret', _config_path: path.join(dir, 'config.json') });
  cfg.relay = { ...cfg.relay, url: origin, auth_url: origin, setting_json: 'setting.json' };
  cfg.constraints.disabled_models = ['gpt-6-luna'];
  cfg.quota.enabled = false; cfg.membership.enabled = false; cfg.keepalive.enabled = false;
  fs.writeFileSync(cfg._config_path, JSON.stringify(cfg));
  fs.writeFileSync(path.join(dir, 'setting.json'), JSON.stringify(createCredential({ access: 'access-test', refresh: 'refresh-test' })));

  const ctx = b.newAccountCtx('main');
  const bridgeServer = b.createBridgeServer(cfg, ctx, cfg.bridge_secret, 2);
  const base = `http://127.0.0.1:${await listen(bridgeServer)}`;
  t.after(() => close(bridgeServer));

  const r = await fetch(base + '/v1/models', { headers: { 'x-api-key': 'secret' } });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('x-mirasim-catalog-source'), 'roster');
  const body = await r.json();
  assert.equal(body.object, 'list');
  assert.deepEqual(body.data.map((m) => m.id).sort(), ['claude-opus-5-5', 'gpt-6-astra']);
  assert.equal(ctx.backoffUntil, 0, 'roster fallback must not lock the account into an hour-long backoff');

  // replaceCatalogRows must also replace object-map model catalogs without leaking filtered entries.
  const replaced = b.replaceCatalogRows({ models: { 'gpt-6-astra': { owned_by: 'm' }, 'gpt-6-luna': { owned_by: 'm' } } }, [{ id: 'gpt-6-astra' }]);
  assert.deepEqual(b.catalogRows(replaced).map((m) => m.id), ['gpt-6-astra']);
});
