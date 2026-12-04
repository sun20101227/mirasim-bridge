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
const { createPanel, authorized, ensurePanelKey } = require('../lib/panel');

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
