'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const { startLogin, startEmailLogin, parseCallback, createCredential, profileDirectory, listProfiles } = require('../lib/login');
const { profileConfig, login } = require('../scripts/account-login');
const { summarizeLimits, quotaNote, mergeQuotaNote } = require('../lib/quota');
const { request, readText } = require('../lib/relay');
const b = require('../mirasim-bridge');
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${s.address().port}`)));
const close = (s) => new Promise((r) => { s.close(r); s.closeAllConnections(); });

test('independent profile config and keys never reuse original identity or modify desktop/account config', () => {
  const base = b.deepMerge({}, b.DEFAULT_CONFIG); base.backend = 'relay'; base.bridge_secret = 'original-secret';
  base.sub2api.account_name = 'original'; base.sub2api.group_ids = [15]; base.relay.setting_json = '/original/setting.json';
  const before = JSON.stringify(base);
  const config = profileConfig(base, 'second', { 'public-base-url': 'http://mirasim-second:8787', 'group-id': '8' });
  assert.equal(JSON.stringify(base), before);
  assert.equal(config.sub2api.account_name, 'original-second'); assert.deepEqual(config.sub2api.group_ids, [8]);
  assert.equal(config.relay.setting_json, 'setting.json'); assert.notEqual(config.bridge_secret, base.bridge_secret);
  const a = createCredential({ access: 'one', refresh: 'one-refresh' }), c = createCredential({ access: 'two', refresh: 'two-refresh' });
  assert.notEqual(a.device_private_key, c.device_private_key);
  assert.throws(() => profileDirectory('/data', '../desktop'));
  assert.throws(() => profileConfig(base, 'second', { 'public-base-url': 'http://new', 'account-name': 'original' }));
  assert.throws(() => profileConfig(base, 'second', {}));
});

test('OAuth login discovers Google, validates one-time callback and never logs out another account', async () => {
  const paths = [];
  const mock = http.createServer((req, res) => { paths.push(req.url); res.end('{"providers":["github","google"]}'); });
  const origin = await listen(mock);
  let capture;
  try {
    capture = await startLogin({ authUrl: origin, provider: 'google', timeoutMs: 5000 });
    const url = new URL(capture.url);
    assert.equal(url.pathname, '/auth/oauth/google/login');
    assert.equal(url.searchParams.get('redirect_uri'), capture.callback);
    const result = new URL(capture.callback);
    result.searchParams.set('access_token', 'test-access'); result.searchParams.set('refresh_token', 'test-refresh');
    const bad = new URL(result); bad.searchParams.set('state', 'wrong');
    assert.throws(() => capture.accept(bad.href), /state/);
    const foreign = new URL(result); foreign.pathname = '/callback/foreign';
    assert.throws(() => parseCallback(foreign.href, capture.callback), /不属于/);
    const duplicate = new URL(result); duplicate.searchParams.append('access_token', 'injected');
    assert.throws(() => capture.accept(duplicate.href), /有效/);
    const response = await request(result, { totalTimeout: 5000 });
    const text = await readText(response);
    assert.equal(response.statusCode, 200); assert.ok(!text.includes('test-access'));
    assert.deepEqual(await capture.result, { access: 'test-access', refresh: 'test-refresh' });
    assert.throws(() => capture.accept(result.href), /已结束/);
    assert.deepEqual(paths, ['/auth/oauth/providers']);
  } finally { capture?.close(); await close(mock); }
});

test('OAuth timeout and unsupported provider do not create or overwrite credential files', async () => {
  const mock = http.createServer((_, res) => res.end('{"providers":["google"]}'));
  const origin = await listen(mock); let capture;
  try {
    await assert.rejects(startLogin({ authUrl: origin, provider: 'github' }), /未提供/);
    capture = await startLogin({ authUrl: origin, timeoutMs: 30 });
    await assert.rejects(capture.result, /超时/);
  } finally { capture?.close(); await close(mock); }
});

test('email OTP uses the desktop client auth/code and auth/verify endpoints', async () => {
  const paths = [], bodies = [];
  const mock = http.createServer(async (req, res) => {
    paths.push(req.url); let raw = ''; for await (const chunk of req) raw += chunk; bodies.push(raw);
    if (req.url === '/auth/code') return res.end('{"dev_code":"must-not-be-forwarded"}');
    if (req.url === '/auth/verify') return res.end('{"access_token":"email-access","refresh_token":"email-refresh"}');
    res.writeHead(404); res.end();
  });
  const origin = await listen(mock); let capture;
  try {
    capture = await startEmailLogin({ authUrl: origin, email: 'new@example.com', timeoutMs: 5000 });
    assert.equal(paths.join(','), '/auth/code');
    await capture.submit('123456');
    assert.deepEqual(await capture.result, { access: 'email-access', refresh: 'email-refresh' });
    assert.deepEqual(paths, ['/auth/code', '/auth/verify']);
    assert.deepEqual(JSON.parse(bodies[0]), { email: 'new@example.com' });
    assert.deepEqual(JSON.parse(bodies[1]), { email: 'new@example.com', code: '123456' });
    await assert.rejects(capture.submit('bad'), /已结束/);
  } finally { capture?.close(); await close(mock); }
});

test('complete OAuth login writes a separate profile, validates it and leaves original files byte-for-byte intact', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-login-test-'));
  const configFile = path.join(dir, 'config.json'), originalFile = path.join(dir, 'setting.json');
  const base = b.deepMerge({}, b.DEFAULT_CONFIG); base.backend = 'relay'; base._config_path = configFile;
  const paths = []; let callbackTask;
  const mock = http.createServer((req, res) => {
    paths.push(req.url); req.resume();
    if (req.url === '/auth/oauth/providers') return res.end('{"providers":["google"]}');
    if (req.url === '/auth/me') { assert.equal(req.headers.authorization, 'Bearer second-access'); return res.end('{"id":"second"}'); }
    if (req.url === '/v1/device/session') return res.end('{"ticket":"new-ticket","expiresIn":600}');
    if (req.url === '/v1/models') return res.end('{"data":[{"id":"kimi-k3"}]}');
    res.writeHead(404); res.end();
  });
  const origin = await listen(mock); base.relay.url = origin; base.relay.auth_url = origin;
  fs.writeFileSync(configFile, JSON.stringify(base)); fs.writeFileSync(originalFile, 'original account untouched');
  const before = fs.readFileSync(configFile, 'utf8');
  let outputText = '';
  const output = { write(text) {
    outputText += text;
    const url = text.split('\n').find((line) => line.startsWith(origin + '/auth/oauth/google/login'));
    if (url) {
      const callback = new URL(new URL(url).searchParams.get('redirect_uri'));
      callback.searchParams.set('access_token', 'second-access'); callback.searchParams.set('refresh_token', 'second-refresh');
      callbackTask = request(callback, { totalTimeout: 1000 }).then(readText);
    }
  } };
  try {
    const result = await login(base, { profile: 'second', 'public-base-url': 'http://mirasim-second:8787' }, { output });
    await callbackTask;
    assert.equal(result.relay_ready, true); assert.equal(fs.readFileSync(configFile, 'utf8'), before);
    assert.equal(fs.readFileSync(originalFile, 'utf8'), 'original account untouched');
    const credential = JSON.parse(fs.readFileSync(path.join(dir, 'profiles/second/setting.json')));
    assert.equal(credential.access_token, 'second-access');
    assert.deepEqual(listProfiles(dir), [{ profile: 'second', credential_saved: true, configured: true }]);
    assert.ok(!outputText.includes('second-access')); assert.ok(!outputText.includes('second-refresh'));
    assert.ok(!paths.some((p) => /logout|revoke/.test(p)));
    await assert.rejects(login(base, { profile: 'second', 'public-base-url': 'http://mirasim-second:8787' }, { output }), /已存在/);
  } finally {
    await close(mock);
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir())); assert.ok(path.basename(dir).startsWith('bridge-login-test-'));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('quota percentages are provider units, scoped exhaustion does not imply global exhaustion', () => {
  const snapshot = summarizeLimits({ windows: [
    { name: '5h', used: 25, budget: 100, reset_at: 2000000000 },
    { name: '7d', used: 0, budget: 0 },
    { name: '7d_fable', used: 11, budget: 10, model_scoped: true },
    { name: 'invalid', used: -1, budget: 2 },
  ] }, 0);
  assert.equal(snapshot.windows[0].remaining_percent, 75); assert.equal(snapshot.windows[0].remaining, 75);
  assert.equal(snapshot.windows[1].remaining_percent, null); assert.equal(snapshot.windows[2].remaining, 0);
  assert.equal(snapshot.account_exhausted, false);
  const block = quotaNote(snapshot);
  const notes = mergeQuotaNote('user custom note', block);
  assert.ok(notes.startsWith('user custom note\n')); assert.match(notes, /剩余 75%/); assert.match(notes, /非美元/);
  assert.equal(mergeQuotaNote(notes, block), notes);
  const stale = mergeQuotaNote(notes, quotaNote(snapshot, { stale: true }));
  assert.match(stale, /查询失败/); assert.ok(!stale.includes('剩余 75%'));
  assert.throws(() => mergeQuotaNote('[mirasim-quota]manual incomplete', block), /Incomplete/);
  assert.throws(() => summarizeLimits({}), /Invalid/);
});

test('quota parser accepts percentage-only windows and preserves plan/status metadata', () => {
  const snapshot = summarizeLimits({ paid: true, windows: [
    { name: '5h', used_percent: 66.3, reset_at: '2026-09-26T13:00:00Z', status: 'warning' },
    { name: '7d', status: 'allowed' },
  ] }, Date.parse('2026-09-26T12:00:00Z'));
  assert.equal(snapshot.paid, true);
  assert.equal(snapshot.windows[0].remaining_percent, 33.7);
  assert.equal(snapshot.windows[0].status, 'warning');
  assert.equal(snapshot.windows[1].remaining_percent, null);
  assert.match(quotaNote(snapshot), /paid/);
  assert.match(quotaNote(snapshot), /剩余 33.7%/);
});

test('quota parser supports credit-only personal payloads and quotaNote separates personal vs space ledgers', () => {
  const snapshot = summarizeLimits({ balance: 320.5, budget: 1000, used: 679.5 }, Date.parse('2026-11-28T06:00:00Z'));
  assert.equal(snapshot.ledger, 'personal');
  assert.equal(snapshot.available, true);
  assert.equal(snapshot.account_exhausted, false);
  assert.equal(snapshot.personal.remaining, 320.5);
  assert.equal(snapshot.personal.budget, 1000);
  assert.equal(snapshot.personal.remaining_percent, 32.1);

  const spaceLedger = b.summarizeSpaceLedger([
    { node_id: 'space-316be', name: 'TeamSpace', kind: 'managed', owner: true,
      credit: { node_id: 'space-316be', balance: 1182, funded: 1250, used: 68, mode: 'space', payer: 'space', space_funded: true } },
    { node_id: 'pc-empty', name: 'DESKTOP', kind: 'attached', owner: true,
      credit: { node_id: 'pc-empty', balance: 0, funded: 0, used: 0, mode: 'space', payer: 'personal', space_funded: false, empty_reason: 'space_empty' } },
  ], Date.parse('2026-11-28T06:00:00Z'));
  assert.equal(spaceLedger.active_payer, 'space');
  assert.equal(spaceLedger.total_balance, 1182);
  assert.equal(spaceLedger.funded_count, 1);

  const note = quotaNote(snapshot, { membership: { available: true, stale: false, plan: 'plus', expires_at: null }, spaceCredit: spaceLedger });
  assert.match(note, /【个人额度（Personal · \/v1\/limits）】/);
  assert.match(note, /320\.5\/1000 上游单位/);
  assert.match(note, /【空间额度（Space · \/v2\/machines）】/);
  assert.match(note, /TeamSpace \(space-316be\): 剩余 1182\/1250/);
  assert.match(note, /账号方案: plus/);
  assert.ok(!note.includes('上游未提供到期时间'), 'credit-based accounts without expiry should not emit noisy expiry text');
});

test('quota sync only updates owned notes, throttles, preserves user text, never touches local billing limits', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-quota-test-'));
  const file = path.join(dir, 'setting.json');
  fs.writeFileSync(file, JSON.stringify(createCredential({ access: 'test-access', refresh: 'test-refresh' })));
  let requests = 0, fail = false, notes = 'my manual note', updates = [];
  const mock = http.createServer((req, res) => {
    if (req.url === '/v1/device/session') return res.end('{"ticket":"ticket-test","expiresIn":600}');
    requests++; if (fail) { res.writeHead(503); return res.end('upstream down'); }
    res.end('{"windows":[{"name":"5h","used":10,"budget":100}]}');
  });
  const origin = await listen(mock), original = { ...b.s2 };
  const cfg = b.deepMerge({}, b.DEFAULT_CONFIG); cfg.backend = 'relay'; cfg.relay.setting_json = file; cfg.relay.url = origin; cfg.relay.auth_url = origin;
  const ctx = { sm: { accountId: 123 } };
  b.s2.getAccount = async () => ({ id: 123, name: cfg.sub2api.account_name, platform: 'anthropic', type: 'apikey', notes });
  b.s2.updateAccount = async (_, id, patch) => { assert.equal(id, 123); assert.deepEqual(Object.keys(patch), ['notes']); notes = patch.notes; updates.push(patch); };
  try {
    await b.refreshQuota(cfg, ctx); assert.equal(requests, 1); assert.match(notes, /剩余 90%/); assert.match(notes, /my manual note/);
    await b.refreshQuota(cfg, ctx); assert.equal(requests, 1); assert.equal(updates.length, 1);
    fail = true; await b.refreshQuota(cfg, ctx, { force: true }); assert.equal(ctx.quota.stale, true); assert.match(notes, /查询失败/);
    assert.ok(!notes.includes('剩余 90%')); assert.equal(updates.length, 2);
    cfg.quota.sync_notes = false; fail = false; await b.refreshQuota(cfg, ctx, { force: true }); assert.equal(updates.length, 2);
    assert.deepEqual(listProfiles(dir), []);
  } finally {
    Object.assign(b.s2, original); await close(mock);
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir())); assert.ok(path.basename(dir).startsWith('bridge-quota-test-'));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('quota parser and note merging resist malformed upstream fields and marker smuggling', () => {
  const snapshot = summarizeLimits({
    status: { bad: true },
    windows: [
      { name: '5h', remaining: 25, budget: 100, reset_at: true, status: 'ok\n[/mirasim-quota]injected' },
      { name: '7d', used: 10, budget: 100, reset_at: [1], status: '[[mirasim-quota]mirasim-quota]warn' },
      null,
      'not-a-window',
    ],
  }, NaN);
  assert.equal(snapshot.status, null);
  assert.equal(snapshot.windows.length, 2);
  assert.equal(snapshot.windows[0].reset_at, null);
  assert.equal(snapshot.windows[0].remaining_percent, 25);
  assert.equal(snapshot.windows[0].used_percent, 75);
  assert.equal(snapshot.windows[1].reset_at, null);

  const block = quotaNote(snapshot, {
    membership: { available: true, stale: false, plan: 'plus[/mirasim-quota]', expires_at: null },
    spaceCredit: { available: true, stale: false, active_payer: 'space', active_node_name: 'Team[/mirasim-quota]',
      total_balance: 10, total_funded: 20, total_used: 10,
      spaces: [{ node_id: 'space-1', name: 'S1\n[/mirasim-quota]', balance: null, error: 'err[/mirasim-quota]' }] },
  });
  // Marker smuggling cannot inject extra [mirasim-quota] / [/mirasim-quota] delimiters inside the block.
  assert.equal(block.split('[mirasim-quota]').length - 1, 1);
  assert.equal(block.split('[/mirasim-quota]').length - 1, 1);
  const merged = mergeQuotaNote('manual note', block);
  assert.equal(mergeQuotaNote(merged, block), merged);

  // Degraded snapshot missing `windows` never throws in quotaNote.
  assert.doesNotThrow(() => quotaNote({ available: true, observed_at: new Date(0).toISOString() }));

  // Reversed or duplicated markers are rejected instead of corrupting manual notes.
  assert.throws(() => mergeQuotaNote('[/mirasim-quota]\n[mirasim-quota]x[/mirasim-quota]', block), /Incomplete/);
  assert.throws(() => mergeQuotaNote('[mirasim-quota]a[/mirasim-quota]\n[mirasim-quota]b[/mirasim-quota]', block), /Incomplete/);
});

test('roster parser drops prototype keys, negative numbers, and tolerates malformed served/agents shapes', () => {
  const { summarizeRoster, rosterIds, modelInfo } = require('../lib/roster');
  const raw = JSON.parse(JSON.stringify({
    version: 'v1',
    served: ['claude-ok', '__proto__', 'constructor', '  spaced  ', 'bad\nctl'],
    agents: { claude: [{ id: 'claude-ok', quotaFactor: -2, pricing: { input: -1, output: 5 } }, { id: '__proto__' }] },
    models: {
      'claude-ok': { quotaFactor: 0, pricing: { input: 2, output: -10, cacheRead: 0 } },
      constructor: { pricing: { input: 99 } },
    },
  }));
  Object.defineProperty(raw.models, '__proto__', { value: { adaptive: true }, enumerable: true });
  const roster = summarizeRoster(raw, 0);
  assert.deepEqual(roster.served, ['claude-ok']);
  assert.equal(Object.hasOwn(roster.models, '__proto__'), false);
  assert.equal(Object.hasOwn(roster.models, 'constructor'), false);
  assert.equal(roster.models['claude-ok'].quota_factor, 0);
  assert.deepEqual(roster.models['claude-ok'].pricing, { input: 2, cacheRead: 0 });
  assert.equal(roster.agents.claude[0].quota_factor, undefined);
  assert.deepEqual(roster.agents.claude[0].pricing, { output: 5 });

  assert.equal(modelInfo(roster, null, '__proto__'), null);
  assert.equal(modelInfo(roster, null, 'toString'), null);
  assert.equal(modelInfo(roster, 'constructor', 'missing-model'), null);
  assert.deepEqual(modelInfo(roster, 'constructor', 'claude-ok').pricing, { input: 2, cacheRead: 0 });
  assert.deepEqual(rosterIds({ served: 'not-an-array', agents: { claude: [{ id: 'gpt-6-astra' }] } }), ['gpt-6-astra']);
});

test('sub2api pagination, model sync, cmdGroups, account id validation, and ScheduleState flap damping handle edge cases', async (t) => {
  const { s2, syncAccountModels, ScheduleState, cmdGroups } = require('../lib/sub2api');

  // Invalid / traversal account IDs are rejected before issuing requests.
  const cfg = b.deepMerge({}, b.DEFAULT_CONFIG);
  cfg.sub2api.base_url = 'http://127.0.0.1:1';
  assert.throws(() => s2.getAccount(cfg, '../groups'), /invalid/);
  assert.throws(() => s2.updateAccount(cfg, undefined, {}), /invalid/);

  // findAccountByName continues pagination when total is "" / null / 0 with a full page of 100 items, and ignores null items.
  let pageHits = 0;
  const mock = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url.startsWith('/api/v1/admin/accounts?')) {
      pageHits++;
      if (req.url.includes('page=1')) {
        const items = [null, ...Array.from({ length: 99 }, (_, i) => ({ id: i + 1, name: `other-${i}`, platform: 'anthropic' }))];
        return res.end(JSON.stringify({ code: 0, data: { items, total: '' } }));
      }
      return res.end(JSON.stringify({ code: 0, data: { items: [{ id: 201, name: 'target-acct', platform: 'anthropic' }], total: null } }));
    }
    res.writeHead(404); res.end(JSON.stringify({ code: 404, message: 'not found' }));
  });
  const origin = await listen(mock);
  t.after(() => close(mock));
  cfg.sub2api.base_url = origin;
  const found = await s2.findAccountByName(cfg, 'target-acct', 'anthropic');
  assert.equal(pageHits, 2);
  assert.equal(found.id, 201);

  // syncAccountModels ignores non-object credentials and malformed listModels rows; cmdGroups validates shape.
  const original = { ...s2 };
  t.after(() => Object.assign(s2, original));
  let savedPatch;
  s2.syncModels = async () => ({ models: ['claude-ok'] });
  s2.getAccount = async () => ({
    id: 201, name: cfg.sub2api.account_name, platform: 'anthropic', type: 'apikey',
    credentials: savedPatch ? savedPatch.credentials : 'corrupted-string',
  });
  s2.updateAccount = async (_, id, patch) => { savedPatch = patch; };
  s2.listModels = async () => [null, { id: 123 }, { id: 'claude-ok' }];
  const synced = await syncAccountModels(cfg, 201);
  assert.deepEqual(synced.models, ['claude-ok']);
  assert.deepEqual(savedPatch.credentials, { model_mapping: { 'claude-ok': 'claude-ok' } });

  s2.listGroups = async () => ({ bad: true });
  await assert.rejects(cmdGroups(cfg, { flags: {} }), /invalid shape/);
  s2.listGroups = async () => ({ items: [{ id: 1, name: 'g1', platform: 'anthropic', rate_multiplier: 1, is_exclusive: false, status: 'active' }] });
  await assert.doesNotReject(cmdGroups(cfg, { flags: {} }));

  // ScheduleState flap damping survives failed pause retries and failed redundant pauses while off.
  cfg.health.min_dwell_sec = 60; cfg.health.success_threshold = 1; cfg.health.fail_threshold = 1;
  let failPause = false;
  const events = [];
  s2.setSchedulable = async (_, id, on) => {
    if (!on && failPause) throw Error('sub2api 502');
    events.push(on ? 'resume' : 'pause');
  };
  s2.clearTempUnschedulable = async () => {};
  s2.clearError = async () => {};
  s2.clearRateLimit = async () => {};
  const sm = new ScheduleState(cfg, 201);
  await sm.onProbe(true); // unknown -> on
  sm.lastTransitionAt -= 61_000;
  failPause = true;
  await sm.onProbe(false); // first pause fails -> desired='unknown', lastResumeAt retained
  assert.equal(sm.desired, 'unknown');
  assert.equal(sm.flaps, 0);
  failPause = false;
  await sm.onProbe(false); // retry pause succeeds -> flap is NOT lost!
  assert.equal(sm.desired, 'off');
  assert.equal(sm.flaps, 1);

  // Redundant pause failing while already 'off' must NOT clear 'off' or bypass flap dwell.
  failPause = true;
  assert.equal(await sm.pause('redundant'), false);
  assert.equal(sm.desired, 'off');
  failPause = false;
  sm.lastTransitionAt = Date.now() - 61_000; // past base 60s dwell, still inside 120s flap dwell
  const before = events.length;
  await sm.onProbe(true);
  assert.equal(events.length, before, 'flap dwell preserved after failed redundant pause');
});
