'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const b = require('../mirasim-bridge');
const { createPanel, authorized, ensurePanelKey, page } = require('../lib/panel');
const { startLogin, startEmailLogin, parseCallback, importCredential, validEmail, createCredential } = require('../lib/login');

const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${s.address().port}`)));
const close = (s) => new Promise((r) => { s.close(r); s.closeAllConnections(); });

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-panel-bugs-'));
  t.after(() => {
    assert.equal(path.dirname(dir), os.tmpdir());
    assert.ok(path.basename(dir).startsWith('mira-panel-bugs-'));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const cfg = b.deepMerge({}, b.DEFAULT_CONFIG);
  cfg.backend = 'relay';
  cfg.bridge_secret = 'inference-secret';
  cfg._config_path = path.join(dir, 'config.json');
  cfg.sub2api.account_name = 'main-acct';
  const diskCfg = b.deepMerge({}, cfg);
  delete diskCfg._config_path;
  diskCfg.bridge_secret = '';
  diskCfg.sub2api.admin_api_key = '';
  fs.writeFileSync(cfg._config_path, JSON.stringify(diskCfg, null, 2) + '\n');
  fs.writeFileSync(path.join(dir, 'setting.json'), '{}');
  const ctx = b.newAccountCtx('main');
  return { cfg, ctx, dir };
}

test('Bug 1: settings syncs concurrency to both primary and paired -codex sub2api accounts', async (t) => {
  const { cfg, ctx } = fixture(t);
  cfg.forward.max_concurrency = 4;
  cfg.sub2api.concurrency = 6;
  ctx.sm = { accountId: 101, desired: 'on', async pause() { return true; }, async onProbe() {} };
  ctx.codex = { sm: { accountId: 202, desired: 'on', async pause() { return true; }, async onProbe() {} }, reachable: true };

  const updates = [];
  const original = { ...b.s2 };
  b.s2.updateAccount = async (c, id, patch) => {
    updates.push({ id, patch });
    return { id, ...patch };
  };
  t.after(() => Object.assign(b.s2, original));

  const panel = createPanel(cfg, ctx);
  t.after(() => panel.close());

  const res = await panel.call('settings', { max_concurrency: 3, kimi_max_concurrency: 1 });
  assert.equal(res.saved, true);
  assert.deepEqual(res.sub2api_concurrency, { applied: true, concurrency: 3 });
  assert.deepEqual(updates, [
    { id: 101, patch: { concurrency: 3 } },
    { id: 202, patch: { concurrency: 3 } },
  ]);

  // Duplicate IDs are deduplicated so updateAccount is only called once per unique ID.
  updates.length = 0;
  ctx.codex.sm.accountId = 101;
  await panel.call('settings', { max_concurrency: 2, kimi_max_concurrency: 1 });
  assert.deepEqual(updates, [{ id: 101, patch: { concurrency: 2 } }]);
});

test('Bug 1: partial failure in syncSub2Concurrency still updates the other account and persists config', async (t) => {
  const { cfg, ctx } = fixture(t);
  cfg.sub2api.concurrency = 6;
  ctx.sm = { accountId: 111, desired: 'on', async pause() { return true; }, async onProbe() {} };
  ctx.codex = { sm: { accountId: 222, desired: 'on', async pause() { return true; }, async onProbe() {} }, reachable: true };

  const attempted = [];
  const original = { ...b.s2 };
  b.s2.updateAccount = async (c, id, patch) => {
    attempted.push({ id, patch });
    if (id === 111) throw Error('primary update timeout');
    return { id, ...patch };
  };
  t.after(() => Object.assign(b.s2, original));

  const panel = createPanel(cfg, ctx);
  t.after(() => panel.close());

  const res = await panel.call('settings', { max_concurrency: 4, kimi_max_concurrency: 2 });
  assert.equal(res.saved, true);
  assert.equal(res.sub2api_concurrency.applied, false);
  assert.equal(res.sub2api_concurrency.concurrency, 4);
  assert.match(res.sub2api_concurrency.error, /primary update timeout/);
  assert.deepEqual(attempted, [
    { id: 111, patch: { concurrency: 4 } },
    { id: 222, patch: { concurrency: 4 } },
  ], 'codex account is still updated even when primary fails');
  assert.equal(JSON.parse(fs.readFileSync(cfg._config_path, 'utf8')).forward.max_concurrency, 4);
});

test('Bug 2: .panel-key stat cache avoids repeated readFileSync on polling and invalidates on change or delete', async (t) => {
  const { cfg, ctx, dir } = fixture(t);
  const keyFile = path.join(dir, '.panel-key');
  const initialKey = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(keyFile, initialKey + '\n', { mode: 0o600 });

  const server = b.createBridgeServer(cfg, ctx, cfg.bridge_secret, 2);
  const origin = await listen(server);
  t.after(() => close(server));

  let keyReads = 0;
  const origReadFileSync = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', function (file, ...rest) {
    if (typeof file === 'string' && path.resolve(file) === path.resolve(keyFile)) keyReads++;
    return origReadFileSync.call(this, file, ...rest);
  });

  // First request warms the cache (reads .panel-key once).
  const first = await fetch(origin + '/__panel/summary', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-panel-key': initialKey },
    body: '{}',
  });
  assert.equal(first.status, 200);
  assert.equal(keyReads, 1);

  // 60 continuous polling requests execute 0 additional fs.readFileSync calls on .panel-key.
  keyReads = 0;
  for (let i = 0; i < 60; i++) {
    const r = await fetch(origin + '/__panel/summary', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-panel-key': initialKey },
      body: '{}',
    });
    assert.equal(r.status, 200);
    assert.equal(ensurePanelKey(cfg), initialKey);
    assert.equal(authorized(cfg, initialKey), true);
  }
  assert.equal(keyReads, 0, 'unchanged .panel-key must not trigger readFileSync during polling');

  // Modifying .panel-key on disk (via atomic replacement with new inode/mtime) invalidates immediately.
  const rotatedKey = crypto.randomBytes(32).toString('hex');
  const tmpKeyFile = keyFile + '.new';
  fs.writeFileSync(tmpKeyFile, rotatedKey + '\n', { mode: 0o600 });
  const future = new Date(Date.now() + 2000);
  fs.utimesSync(tmpKeyFile, future, future);
  fs.renameSync(tmpKeyFile, keyFile);

  assert.equal(authorized(cfg, initialKey), false, 'old key must be rejected immediately after file change');
  assert.equal(authorized(cfg, rotatedKey), true, 'new key must be accepted immediately');
  assert.equal(keyReads, 1, 'exactly one reload after stat stamp changes');

  const rejectedOld = await fetch(origin + '/__panel/summary', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-panel-key': initialKey },
    body: '{}',
  });
  assert.equal(rejectedOld.status, 403);
  const acceptedNew = await fetch(origin + '/__panel/summary', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-panel-key': rotatedKey },
    body: '{}',
  });
  assert.equal(acceptedNew.status, 200);

  // Deleting .panel-key invalidates cache immediately and causes authorized() to return false.
  fs.unlinkSync(keyFile);
  assert.equal(authorized(cfg, rotatedKey), false);
  const afterDelete = await fetch(origin + '/__panel/summary', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-panel-key': rotatedKey },
    body: '{}',
  });
  assert.equal(afterDelete.status, 403);
});

test('Bug 3: concurrent models/family, model, and settings calls serialize without lost updates in memory or on disk', async (t) => {
  const { cfg, ctx } = fixture(t);
  cfg.bridge_secret = 'env-secret-must-not-write';
  cfg.sub2api.admin_api_key = 'env-admin-must-not-write';
  cfg.constraints.disabled_models = ['seed-disabled'];

  const catalog = ['claude-opus-5', 'deepseek-v4-pro', 'deepseek-v4-flash', 'kimi-k3', 'gpt-6-astra'];
  let reqCount = 0;
  const fakeBridge = {
    ...b,
    getRelay: () => ({
      request: async () => {
        // Stagger catalog delays so concurrent models/family calls interleave across await.
        const idx = reqCount++;
        const delayMs = idx === 0 ? 40 : idx === 1 ? 10 : 25;
        await new Promise((r) => setTimeout(r, delayMs));
        return Object.assign(
          Readable.from([Buffer.from(JSON.stringify({ data: catalog.map((id) => ({ id })) }))]),
          { statusCode: 200 },
        );
      },
    }),
  };

  // Inject slight async delay in fs.promises.rename to widen the window where unserialized writes would race.
  const origRename = fs.promises.rename;
  t.mock.method(fs.promises, 'rename', async function (src, dst) {
    await new Promise((r) => setTimeout(r, 15));
    return origRename.call(this, src, dst);
  });

  const panel = createPanel(cfg, ctx, { bridge: fakeBridge });
  t.after(() => panel.close());

  const results = await Promise.all([
    panel.call('models/family', { family: 'deepseek', enabled: false }),
    panel.call('models/family', { family: 'kimi', enabled: false }),
    panel.call('models/family', { family: 'claude', enabled: false }),
    panel.call('model', { id: 'gpt-6-astra', enabled: false }),
    panel.call('settings', { max_concurrency: 5, kimi_max_concurrency: 2 }),
    panel.call('settings', { model_fallback: 'forbid' }),
  ]);

  assert.equal(results.every((r) => r.saved === true), true);

  const expectedDisabled = new Set([
    'seed-disabled',
    'deepseek-v4-pro',
    'deepseek-v4-flash',
    'kimi-k3',
    'claude-opus-5',
    'gpt-6-astra',
  ]);
  assert.deepEqual(new Set(cfg.constraints.disabled_models), expectedDisabled);
  assert.equal(cfg.forward.max_concurrency, 5);
  assert.equal(cfg.forward.kimi_max_concurrency, 2);
  assert.equal(cfg.constraints.model_fallback, 'forbid');

  const rawDisk = fs.readFileSync(cfg._config_path, 'utf8');
  assert.ok(!rawDisk.includes('env-secret-must-not-write'));
  assert.ok(!rawDisk.includes('env-admin-must-not-write'));
  const disk = JSON.parse(rawDisk);
  assert.deepEqual(new Set(disk.constraints.disabled_models), expectedDisabled);
  assert.equal(disk.forward.max_concurrency, 5);
  assert.equal(disk.forward.kimi_max_concurrency, 2);
  assert.equal(disk.constraints.model_fallback, 'forbid');
});

test('Bug 3: persist handles hosted account mock when _config_path is absent', async (t) => {
  const { cfg, ctx, dir } = fixture(t);
  const profileDir = path.join(dir, 'profiles', 'second');
  fs.mkdirSync(profileDir, { recursive: true });
  const hostedCfg = b.deepMerge({}, b.DEFAULT_CONFIG);
  hostedCfg.backend = 'relay';
  hostedCfg.bridge_secret = 'secret-second';
  hostedCfg.sub2api.account_name = 'mira-second';
  delete hostedCfg._config_path;
  fs.writeFileSync(path.join(profileDir, 'config.json'), JSON.stringify(hostedCfg, null, 2) + '\n');

  const hostedCtx = b.newAccountCtx('second');
  ctx.hub = {
    get: (key) => (key === 'second' ? { key: 'second', cfg: hostedCfg, ctx: hostedCtx } : null),
    all: () => [{ key: 'main', cfg, ctx }, { key: 'second', cfg: hostedCfg, ctx: hostedCtx }],
  };

  const panel = createPanel(cfg, ctx);
  t.after(() => panel.close());

  const res = await panel.call('model', { account: 'second', id: 'kimi-k3', enabled: false });
  assert.equal(res.saved, true);
  assert.ok(hostedCfg.constraints.disabled_models.includes('kimi-k3'));
  const onDisk = JSON.parse(fs.readFileSync(path.join(profileDir, 'config.json'), 'utf8'));
  assert.ok(onDisk.constraints.disabled_models.includes('kimi-k3'));
});

test('Bug 3: concurrent window-keeper partial-field updates preserve fields across async awaits', async (t) => {
  const { cfg, ctx } = fixture(t);
  cfg.quota.enabled = true;
  cfg.membership.enabled = true;
  cfg.window_keeper = { enabled: false, model: 'claude-haiku-4-5', windows: ['5h', '7d'], max_per_day: 6, state_id: '' };
  const initialDisk = JSON.parse(fs.readFileSync(cfg._config_path, 'utf8'));
  initialDisk.quota.enabled = true;
  initialDisk.membership.enabled = true;
  initialDisk.window_keeper = { ...cfg.window_keeper };
  fs.writeFileSync(cfg._config_path, JSON.stringify(initialDisk, null, 2) + '\n');

  let membershipCall = 0;
  const fakeBridge = {
    ...b,
    getRelay: () => ({
      request: async () => Object.assign(
        Readable.from([Buffer.from(JSON.stringify({ data: [{ id: 'claude-haiku-4-5' }, { id: 'grok-3' }] }))]),
        { statusCode: 200 },
      ),
    }),
    refreshMembership: async () => {
      const idx = membershipCall++;
      // Second call stays in flight longer so its pre-await snapshot would be stale if not re-read inside persist().
      await new Promise((r) => setTimeout(r, idx === 0 ? 10 : 40));
      return { available: true, stale: false, status: 'active', account_ref: 'a'.repeat(64) };
    },
  };

  const panel = createPanel(cfg, ctx, { bridge: fakeBridge });
  t.after(() => panel.close());

  await Promise.all([
    panel.call('window-keeper', { enabled: true, model: 'grok-3', windows: ['5h'], max_per_day: 1 }),
    panel.call('window-keeper', { enabled: true, max_per_day: 4 }),
  ]);

  assert.equal(cfg.window_keeper.enabled, true);
  assert.equal(cfg.window_keeper.model, 'grok-3');
  assert.deepEqual(cfg.window_keeper.windows, ['5h']);
  assert.equal(cfg.window_keeper.max_per_day, 4);
  assert.match(cfg.window_keeper.state_id, /^[a-f0-9]{32}$/);

  const disk = JSON.parse(fs.readFileSync(cfg._config_path, 'utf8'));
  assert.deepEqual(disk.window_keeper, cfg.window_keeper);
});

test('Bug 3: concurrent codex partial-field updates preserve fields across async listGroups await', async (t) => {
  const { cfg, ctx } = fixture(t);
  cfg.sub2api.openai_account = { enabled: false, account_name: '', group_ids: [20] };
  const initialDisk = JSON.parse(fs.readFileSync(cfg._config_path, 'utf8'));
  initialDisk.sub2api.openai_account = { ...cfg.sub2api.openai_account };
  fs.writeFileSync(cfg._config_path, JSON.stringify(initialDisk, null, 2) + '\n');

  let groupCall = 0;
  const original = { ...b.s2 };
  b.s2.listGroups = async () => {
    const idx = groupCall++;
    await new Promise((r) => setTimeout(r, idx === 0 ? 40 : 10));
    return [{ id: 20, name: 'codex-a', platform: 'openai' }, { id: 21, name: 'codex-b', platform: 'openai' }];
  };
  t.after(() => Object.assign(b.s2, original));

  // Use two panels on the same config file (different groupsCache) so both await listGroups() concurrently.
  const panel1 = createPanel(cfg, ctx);
  const panel2 = createPanel(cfg, ctx);
  t.after(() => { panel1.close(); panel2.close(); });

  await Promise.all([
    panel2.call('codex', { enabled: true, group_id: 21 }),
    panel1.call('codex', { enabled: true, group_id: 20, account_name: 'custom-codex' }),
  ]);

  assert.equal(cfg.sub2api.openai_account.enabled, true);
  assert.equal(cfg.sub2api.openai_account.account_name, 'custom-codex');
  assert.deepEqual(cfg.sub2api.openai_account.group_ids, [21]);

  const disk = JSON.parse(fs.readFileSync(cfg._config_path, 'utf8'));
  assert.deepEqual(disk.sub2api.openai_account, cfg.sub2api.openai_account);
});

test('authorized rejects multi-byte 64-char keys without RangeError or cache eviction, and never caches corrupt key files', (t) => {
  const { cfg, dir } = fixture(t);
  const keyFile = path.join(dir, '.panel-key');
  const validKey = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(keyFile, validKey + '\n', { mode: 0o600 });

  let keyReads = 0;
  const origReadFileSync = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', function (file, ...rest) {
    if (typeof file === 'string' && path.resolve(file) === path.resolve(keyFile)) keyReads++;
    return origReadFileSync.call(this, file, ...rest);
  });

  // Warm cache once.
  assert.equal(authorized(cfg, validKey), true);
  assert.equal(keyReads, 1);

  // 64 UTF-16 code units with multi-byte UTF-8 (128 bytes) must return false without evicting the cache.
  keyReads = 0;
  assert.equal(authorized(cfg, '\u00e9'.repeat(64)), false);
  assert.equal(authorized(cfg, null), false);
  assert.equal(authorized(cfg, validKey), true);
  assert.equal(keyReads, 0, 'bad client keys must not evict .panel-key stat cache');

  // A transient empty/corrupt file must never stick in cache even if rewritten within the same mtime tick.
  const sameTime = new Date(Date.now() + 5000);
  fs.writeFileSync(keyFile, '', { mode: 0o600 });
  fs.utimesSync(keyFile, sameTime, sameTime);
  assert.equal(authorized(cfg, validKey), false);

  fs.writeFileSync(keyFile, validKey + '\n', { mode: 0o600 });
  fs.utimesSync(keyFile, sameTime, sameTime);
  assert.equal(authorized(cfg, validKey), true, 'valid key restored at same mtime must be accepted');
});

test('handle closes connection on oversized bodies, scrubs JSON parse/secret/path errors, and page blocks prototype keys', async (t) => {
  const { cfg, ctx } = fixture(t);
  const key = ensurePanelKey(cfg);
  const server = b.createBridgeServer(cfg, ctx, cfg.bridge_secret, 2);
  const origin = await listen(server);
  t.after(() => close(server));

  const rawPost = (pathname, headers, body) => new Promise((resolve, reject) => {
    const u = new URL(pathname, origin);
    const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });

  // Oversized with explicit Content-Length returns 400 + Connection: close.
  const huge = Buffer.alloc(170000, 'a');
  const overDeclared = await rawPost('/__panel/summary', {
    'content-type': 'application/json',
    'x-panel-key': key,
    'content-length': huge.length,
    connection: 'keep-alive',
  }, huge);
  assert.equal(overDeclared.status, 400);
  assert.equal(overDeclared.headers.connection, 'close');
  assert.equal(JSON.parse(overDeclared.body).error, '请求过大');

  // Oversized chunked body (no Content-Length) returns 400 + Connection: close.
  const overChunked = await rawPost('/__panel/summary', {
    'content-type': 'application/json',
    'x-panel-key': key,
    'transfer-encoding': 'chunked',
    connection: 'keep-alive',
  }, huge);
  assert.equal(overChunked.status, 400);
  assert.equal(overChunked.headers.connection, 'close');
  assert.equal(JSON.parse(overChunked.body).error, '请求过大');

  // Malformed JSON containing a secret never echoes the body snippet.
  const badJson = await rawPost('/__panel/summary', {
    'content-type': 'application/json',
    'x-panel-key': key,
  }, '{"leak": SUPER_PRIVATE_VALUE');
  assert.equal(badJson.status, 400);
  assert.equal(JSON.parse(badJson.body).error, '请求格式错误');
  assert.ok(!badJson.body.includes('SUPER_PRIVATE_VALUE'));

  // Secret/path errors thrown by panel.call are scrubbed over HTTP.
  const leaks = [
    'Bearer super-secret-jwt',
    'bad api_key=abc',
    'failed reading /home/alice/secrets',
    'failed reading /opt/mirasim/panel.key',
    'bad config.json content',
    'eyJhbGciOiJIUzI1NiJ9.payload.sig',
    '-----BEGIN PRIVATE KEY-----',
    'leaked ' + 'a'.repeat(64),
  ];
  for (const msg of leaks) {
    ctx.panel = { close() {}, async call() { throw Error(msg); } };
    const r = await rawPost('/__panel/summary', {
      'content-type': 'application/json',
      'x-panel-key': key,
    }, '{}');
    assert.equal(r.status, 400);
    assert.equal(JSON.parse(r.body).error, '操作失败，请检查服务状态和参数', `must redact: ${msg}`);
  }
  ctx.panel = null;

  // page() ignores Object.prototype keys like constructor/toString.
  for (const protoKey of ['constructor', 'toString', '__proto__']) {
    let status = null;
    let ended = false;
    page({ writableEnded: false, destroyed: false, writeHead(code) { status = code; }, end() { ended = true; } }, protoKey);
    assert.equal(status, 404);
    assert.equal(ended, true);
  }
});

test('reauth omits credential_file path and handler inline errors redact secrets/paths', async (t) => {
  const { cfg, ctx, dir } = fixture(t);
  cfg.relay.setting_json = path.join(dir, 'setting.json');
  fs.writeFileSync(cfg.relay.setting_json, JSON.stringify(createCredential({ access: 'a', refresh: 'r' })));
  ctx.sm = { accountId: 101, desired: 'on', async pause() { return true; }, async onProbe() {} };

  const fakeBridge = {
    ...b,
    s2: {
      ...b.s2,
      updateAccount: async () => { throw Error('failed with Bearer secret-admin-token at /opt/sub2/key'); },
    },
    fetchSpaceCredit: async (_cfg, route) => {
      if (route === '/v2/machines/member-seats') {
        return { status: 200, body: JSON.stringify({ spaces: [{ nodeId: 'space-abc', name: 'team', kind: 'managed', owner: true }] }) };
      }
      throw Error('Bearer secret-space-jwt at /home/user/.mirasim/setting.json');
    },
    getSpaceGateway: () => ({
      connected: false,
      caps: null,
      catalog: null,
      async getCatalog() { throw Error('gateway failed with eyJhbGciOiJIUzI1NiJ9 at /var/run/gw'); },
    }),
  };

  const panel = createPanel(cfg, ctx, { bridge: fakeBridge });
  t.after(() => panel.close());

  const reauthInfo = await panel.call('reauth', { account: 'main' });
  assert.equal('credential_file' in reauthInfo, false, 'reauth must not disclose full filesystem path');
  assert.equal(reauthInfo.credential_saved, true);

  const settingsRes = await panel.call('settings', { max_concurrency: 2, kimi_max_concurrency: 1 });
  assert.equal(settingsRes.sub2api_concurrency.applied, false);
  assert.equal(settingsRes.sub2api_concurrency.error, 'sub2api 并发同步失败');

  const creditRes = await panel.call('space-credit', {});
  assert.equal(creditRes.spaces[0].credit.error, '额度查询失败');

  cfg.backend = 'space';
  cfg.space.node_id = 'space-abc';
  const spaceBackend = await panel.call('space-backend', { catalog: true });
  assert.equal(spaceBackend.catalog_error, '空间模型目录读取失败');
});

test('persist strips UTF-8 BOM, replaces section snapshot for window-keeper eligibility, and panel.call validates payload shape', async (t) => {
  const { cfg, ctx } = fixture(t);
  const raw = fs.readFileSync(cfg._config_path, 'utf8');
  fs.writeFileSync(cfg._config_path, '\uFEFF' + raw, 'utf8');

  const panel = createPanel(cfg, ctx);
  t.after(() => panel.close());

  await assert.rejects(panel.call('summary', null), /请求格式错误/);
  await assert.rejects(panel.call('summary', []), /请求格式错误/);

  const beforeRef = cfg.window_keeper;
  await panel.call('window-keeper', { enabled: false, max_per_day: 3 });
  assert.notStrictEqual(cfg.window_keeper, beforeRef, 'window_keeper section must get a fresh object reference');
  assert.equal(cfg.window_keeper.max_per_day, 3);
  assert.equal(JSON.parse(fs.readFileSync(cfg._config_path, 'utf8')).window_keeper.max_per_day, 3);
});

test('panel-models handles non-200 HTML and malformed JSON cleanly, rejects traversal IDs, and clears [1m] in family enable', async (t) => {
  const { cfg, ctx } = fixture(t);
  let mode = 'html502';
  const fakeBridge = {
    ...b,
    getRelay: () => ({
      request: async () => {
        if (mode === 'html502') return Object.assign(Readable.from([Buffer.from('<html>502 Bad Gateway</html>')]), { statusCode: 502 });
        if (mode === 'badjson') return Object.assign(Readable.from([Buffer.from('<html>not json</html>')]), { statusCode: 200 });
        return Object.assign(Readable.from([Buffer.from(JSON.stringify({ data: [null, { id: 'claude-opus-5' }] }))]), { statusCode: 200 });
      },
    }),
  };
  const panel = createPanel(cfg, ctx, { bridge: fakeBridge });
  t.after(() => panel.close());

  await assert.rejects(panel.call('models', {}), /上游模型目录暂不可用/);
  mode = 'badjson';
  await assert.rejects(panel.call('models', {}), /上游模型目录格式无法识别/);
  mode = 'ok';
  const rows = await panel.call('models', {});
  assert.deepEqual(rows.map((r) => r.id), ['claude-opus-5']);

  await assert.rejects(panel.call('model', { id: 'foo/../bar', enabled: false }), /模型参数无效/);
  await assert.rejects(panel.call('test', { id: '../bad' }), /名称无效/);

  cfg.constraints.disabled_models = ['claude-opus-5[1m]'];
  await panel.call('models/family', { family: 'claude', enabled: true });
  assert.deepEqual(cfg.constraints.disabled_models, []);
});

test('space-pool preserves success when post-write refresh fails and space-transfer validates to_user_id early', async (t) => {
  const { cfg, ctx } = fixture(t);
  ctx.probeCooldownUntil = Date.now() + 60000;
  ctx.nextSpaceCreditAt = Date.now() + 60000;
  let memberCalls = 0;
  const fakeBridge = {
    ...b,
    setSpacePool: async (_cfg, _node, opts) => opts,
    fetchSpaceCredit: async () => { throw Error('transient refresh error'); },
    fetchSpaceMembers: async () => { memberCalls++; return { members: [] }; },
  };
  const panel = createPanel(cfg, ctx, { bridge: fakeBridge });
  t.after(() => panel.close());

  const res = await panel.call('space-pool', { node: 'space-316be', mode: 'space', confirm: true });
  assert.deepEqual(res.applied, { mode: 'space', prefer: undefined });
  assert.equal(res.credit, null);
  assert.equal(ctx.probeCooldownUntil, 0);
  assert.equal(ctx.nextSpaceCreditAt, 0);

  await assert.rejects(panel.call('space-transfer', { node: 'space-316be', action: 'start', to_user_id: '../evil', confirm: true }), /接收人 ID 无效/);
  assert.equal(memberCalls, 0);
});

test('login/start rejects main with renew=false, preserves email cooldown on invalid email, isolates renew reload, and rolls back failed writes', async (t) => {
  const { cfg, ctx, dir } = fixture(t);
  let mainReloads = 0;
  let releaseTokens;
  const tokenPromise = new Promise((r) => { releaseTokens = r; });

  const fakeBridge = {
    ...b,
    getRelay: (c) => (c === cfg ? { reloadCredential() { mainReloads++; } } : { reloadCredential() {} }),
  };

  let emailStarted = 0;
  const panel = createPanel(cfg, ctx, {
    bridge: fakeBridge,
    verifyLogin: async () => {},
    startEmailLogin: async ({ email }) => {
      emailStarted++;
      return { email, result: new Promise(() => {}), submit: async () => {}, close() {} };
    },
    startLogin: async () => ({
      url: 'https://auth.example/oauth/google/login?state=s',
      result: tokenPromise,
      accept() {},
      close() {},
    }),
  });
  t.after(() => panel.close());

  // profile='main' with renew=false must be rejected upfront (no path.join(null) crash).
  await assert.rejects(panel.call('login/start', { profile: 'main', hosted: true, provider: 'google' }), /profile 名称无效/);

  // Invalid email must fail before consuming the 60s email cooldown.
  await assert.rejects(panel.call('login/start', { profile: 'mailone', hosted: true, provider: 'email', email: 'not-an-email' }), /有效邮箱/);
  await assert.rejects(panel.call('login/start', { profile: 'mailone', hosted: true, provider: 'email', email: 'bad\r\n@example.com' }), /有效邮箱/);
  assert.equal(emailStarted, 0);
  const validEmailStart = await panel.call('login/start', { profile: 'mailone', hosted: true, provider: 'email', email: 'ok@example.com' });
  assert.equal(emailStarted, 1);
  await panel.call('login/cancel', { id: validEmailStart.id });

  // Non-renew write failure must roll back setting.json and remove the empty profile directory.
  const origWriteFile = fs.promises.writeFile;
  const writeMock = t.mock.method(fs.promises, 'writeFile', async function (file, ...rest) {
    if (typeof file === 'string' && file.endsWith(path.join('profiles', 'rollbackme', 'config.json'))) {
      throw Error('disk full');
    }
    return origWriteFile.call(this, file, ...rest);
  });
  const started = await panel.call('login/start', { profile: 'rollbackme', hosted: true, provider: 'google' });
  releaseTokens({ access: 'new-access', refresh: 'new-refresh' });
  await assert.rejects(panel.call('login/complete', { id: started.id, callback: 'http://127.0.0.1/cb' }), /原账号未修改/);
  writeMock.mock.restore();
  assert.equal(fs.existsSync(path.join(dir, 'profiles', 'rollbackme')), false, 'failed login save must not leave an orphaned profile dir');

  // Renew for an unhosted profile (not in ctx.hub) must NOT reload main's relay.
  const renewDir = path.join(dir, 'profiles', 'renewonly');
  fs.mkdirSync(renewDir, { recursive: true });
  fs.writeFileSync(path.join(renewDir, 'config.json'), JSON.stringify({ sub2api: { account_name: 'renewonly' } }));
  fs.writeFileSync(path.join(renewDir, 'setting.json'), JSON.stringify(createCredential({ access: 'old', refresh: 'old-r' })));
  const panel2 = createPanel(cfg, ctx, {
    bridge: fakeBridge,
    verifyLogin: async () => {},
    startLogin: async () => ({
      url: 'https://auth.example/oauth/google/login?state=s',
      result: Promise.resolve({ access: 'renewed-access', refresh: 'renewed-refresh' }),
      accept() {},
      close() {},
    }),
  });
  t.after(() => panel2.close());
  const rStart = await panel2.call('login/start', { profile: 'renewonly', provider: 'google', renew: true });
  const rDone = await panel2.call('login/complete', { id: rStart.id });
  assert.equal(rDone.saved, true);
  assert.equal(mainReloads, 0, 'non-main renew must never reload main relay');

  // account/import must not mutate caller data (group_id: 0) across retries.
  const cred = createCredential({ access: 'imp-a', refresh: 'imp-r' });
  const importReq = { request_id: crypto.randomUUID(), profile: 'impretry', hosted: true, group_id: 0, credential: cred };
  const firstImp = await panel2.call('account/import', importReq);
  assert.equal(importReq.group_id, 0);
  const secondImp = await panel2.call('account/import', importReq);
  assert.deepEqual(secondImp, firstImp);
});

test('OAuth callback server enforces Host header, closes listener after accept, and validates inputs cleanly', async (t) => {
  const mockAuth = http.createServer((req, res) => {
    if (req.url === '/auth/oauth/providers') return res.end(JSON.stringify({ providers: ['google'] }));
    res.writeHead(404); res.end();
  });
  const origin = await listen(mockAuth);
  t.after(() => close(mockAuth));

  assert.equal(validEmail('ok@example.com'), true);
  assert.equal(validEmail('bad\n@example.com'), false);
  assert.equal(validEmail('bad\x00@example.com'), false);
  await assert.rejects(startLogin({ authUrl: origin, timeoutMs: 0 }), /timeout/i);
  await assert.rejects(startEmailLogin({ authUrl: origin, email: 'a@b.com', timeoutMs: -5 }), /timeout/i);

  // parseCallback rejects missing expected state and control chars in tokens.
  assert.throws(() => parseCallback('http://127.0.0.1:9999/callback/abc?access_token=a&refresh_token=r', 'http://127.0.0.1:9999/callback/abc'), /state/);
  assert.throws(() => parseCallback('http://127.0.0.1:9999/callback/abc?state=s&access_token=a%07b&refresh_token=r', 'http://127.0.0.1:9999/callback/abc?state=s'), /凭证/);

  // importCredential rejects boolean/empty exp and array auth/device.
  const validCred = createCredential({ access: 'a', refresh: 'r' });
  assert.throws(() => importCredential({ auth: { token: validCred.access_token, refreshToken: validCred.refresh_token, exp: false }, device: { privateKey: validCred.device_private_key } }), /过期时间/);
  assert.throws(() => importCredential({ auth: { token: validCred.access_token, refreshToken: validCred.refresh_token, exp: '' }, device: { privateKey: validCred.device_private_key } }), /过期时间/);
  assert.throws(() => importCredential({ auth: [], device: {} }), /不支持/);

  const capture = await startLogin({ authUrl: origin, provider: 'google', timeoutMs: 10000 });
  t.after(() => capture.close());
  const cbUrl = new URL(capture.callback);
  cbUrl.searchParams.set('access_token', 'oauth-access');
  cbUrl.searchParams.set('refresh_token', 'oauth-refresh');

  // Spoofed Host header (DNS rebinding attempt) must be rejected without consuming the session.
  const spoofed = await new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: cbUrl.port,
      path: cbUrl.pathname + cbUrl.search,
      method: 'GET',
      headers: { host: `attacker.example:${cbUrl.port}` },
    }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(spoofed.status, 400);
  assert.equal(spoofed.headers['x-content-type-options'], 'nosniff');
  assert.equal(capture.settled, null);

  // Legitimate manual paste succeeds and immediately shuts down the callback server.
  assert.equal(capture.accept(cbUrl.href), true);
  assert.equal(capture.settled, 'resolved');
  assert.deepEqual(await capture.result, { access: 'oauth-access', refresh: 'oauth-refresh' });

  // Double close is idempotent and safe.
  capture.close();
  capture.close();

  // Server must refuse new connections now that accept() closed it.
  await assert.rejects(new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port: cbUrl.port, path: cbUrl.pathname + cbUrl.search, method: 'GET' }, resolve);
    req.on('error', reject);
    req.end();
  }));
});

test('login/complete coalesces callback-vs-paste race and profile/info handles BOM and hides paths', async (t) => {
  const { cfg, ctx, dir } = fixture(t);
  let resolveTokens;
  const fakeCapture = {
    url: 'https://auth.example/oauth/google/login?state=s',
    settled: null,
    result: new Promise((r) => { resolveTokens = r; }),
    accept() { throw Error('should not be called once settled === resolved'); },
    close() {},
  };
  const panel = createPanel(cfg, ctx, {
    verifyLogin: async () => {},
    startLogin: async () => fakeCapture,
  });
  t.after(() => panel.close());

  const started = await panel.call('login/start', { profile: 'raceok', hosted: true, provider: 'google' });
  // Simulate HTTP callback resolving capture.result BEFORE item.stage microtask updates from 'waiting'.
  fakeCapture.settled = 'resolved';
  resolveTokens({ access: 'race-a', refresh: 'race-r' });
  const completed = await panel.call('login/complete', { id: started.id, callback: 'http://127.0.0.1/late-paste' });
  assert.equal(completed.saved, true);
  assert.equal(completed.profile, 'raceok');

  // profile/info handles UTF-8 BOM, rejects main, and never exposes filesystem paths on missing profiles.
  const cfgPath = path.join(dir, 'profiles', 'raceok', 'config.json');
  fs.writeFileSync(cfgPath, '\uFEFF' + fs.readFileSync(cfgPath, 'utf8'), 'utf8');
  const info = await panel.call('profile/info', { profile: 'raceok' });
  assert.equal(info.profile, 'raceok');
  await assert.rejects(panel.call('profile/info', { profile: 'main' }), /无效/);
  await assert.rejects(panel.call('profile/info', { profile: 'missingprof' }), (err) => {
    assert.match(err.message, /无法读取/);
    assert.ok(!err.message.includes(dir));
    return true;
  });
});
