'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

let appModPromise = null;
function loadAppModule() {
  if (!appModPromise) appModPromise = import('../web/app.js');
  return appModPromise;
}

async function page(reply) {
  const appMod = await loadAppModule();
  appMod.resetState();

  const elements = new Map();
  const make = () => ({
    value: '',
    checked: false,
    textContent: '',
    hidden: false,
    disabled: false,
    open: false,
    dataset: {},
    style: {},
    children: [],
    events: {},
    options: [],
    files: [],
    classList: { toggle() {} },
    get firstChild() { return this.children[0]; },
    addEventListener(event, fn) { this.events[event] = fn; },
    removeEventListener(event) { delete this.events[event]; },
    close() { this.open = false; },
    showModal() { this.open = true; },
    setAttribute() {},
    removeAttribute() {},
    getAttribute() { return ''; },
    append(...nodes) { this.children.push(...nodes); },
    prepend(...nodes) { this.children.unshift(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
    remove() {},
    focus() {},
  });
  const get = (id) => { if (!elements.has(id)) elements.set(id, make()); return elements.get(id); };
  const calls = [];
  const doc = {
    body: { dataset: { mode: 'host' }, append() {} },
    addEventListener() {},
    removeEventListener() {},
    getElementById: get,
    querySelectorAll: () => [],
    createElement: make,
    createTextNode: (text) => ({ textContent: text }),
  };
  const mockEnv = {
    URL,
    AbortSignal,
    crypto,
    Event,
    setTimeout: () => 0,
    clearTimeout() {},
    window: null,
    document: doc,
    fetch: async (_url, options) => {
      const request = JSON.parse(options.body);
      calls.push(request);
      const body = await reply(request);
      return { ok: true, json: async () => body };
    },
  };
  const app = appMod.bootApp(mockEnv);
  return { get, calls, state: app.state, hooks: app.hooks, app };
}

function usageFixture(overrides = {}) {
  const total = {
    requests: 2, ok: 1, failed: 1, complete: 1, partial: 0, unknown: 1, priced: 0, estimated_usd: 0,
    input_tokens: 110, output_tokens: 20, cache_read_tokens: 10, cache_write_tokens: 0, reasoning_tokens: 0, elapsed_ms: 20, attempts: 2,
  };
  return {
    days: 7, model: '', timezone: 'UTC', generated_at: '2026-09-26T08:00:00Z', persistent: true,
    total, daily: [{ day: '2026-09-26', ...total }], models: [{ model: 'claude-test', protocol: 'messages', ...total }],
    recent: [], model_options: ['claude-test'], prices: { 'claude-test': { input: 3, output: 15, cache_read: 0.3, cache_write: null } }, ...overrides,
  };
}

test('GPT request metadata identifies explicit low effort and is cleared on account switch', async () => {
  const p = await page(() => ({}));
  p.app.renderGptRequest({
    at: '2026-09-27T00:00:00Z', protocol: 'responses', requested: 'gpt-6-astra', served: 'gpt-6-astra',
    sent_effort: 'low', effort_source: 'client', reported_effort: 'low', ok: true, input_items: 3, max_output_tokens: 4096, reasoning_tokens: 80,
  });
  assert.match(p.get('gpt-request').children[2].textContent, /low.*客户端指定/);
  p.app.setSelectedAccount({ target: 'main', account: 'second' });
  assert.equal(p.get('gpt-request').children[0].textContent, '尚无 GPT 请求记录');
});

test('GPT default effort is submitted in scoped settings without losing the no-intervention option', async () => {
  const p = await page(({ data }) => ({ ...data, saved: true }));
  p.state.selection.selected.account = 'second';
  p.hooks.overview = async () => {};
  p.get('max-concurrency').value = '2';
  p.get('kimi-concurrency').value = '1';
  p.get('model-fallback').value = 'forbid';
  p.get('kimi-effort').value = 'low';
  p.get('gpt-effort').value = '';
  await p.get('settings-form').events.submit({ preventDefault() {} });
  assert.equal(p.calls[0].data.account, 'second');
  assert.equal(p.calls[0].data.gpt_default_effort, '');
});

test('request body limit is submitted for the selected account and omitted for an older bridge', async () => {
  const p = await page(({ data }) => ({ ...data, saved: true }));
  p.state.selection.selected.account = 'second';
  p.hooks.overview = async () => {};
  p.get('max-concurrency').value = '2';
  p.get('kimi-concurrency').value = '1';
  p.get('replay-buffer').value = '64';
  await p.get('settings-form').events.submit({ preventDefault() {} });
  assert.equal(p.calls[0].data.account, 'second');
  assert.equal(p.calls[0].data.replay_buffer_mb, 64);
  p.get('replay-buffer').disabled = true;
  await p.get('settings-form').events.submit({ preventDefault() {} });
  assert.equal('replay_buffer_mb' in p.calls[1].data, false);
});

test('usage polling reads only local usage, keeps stable tables and unsaved prices', async () => {
  const p = await page(() => usageFixture());
  p.state.selection.view = 'usage';
  p.get('usage-days').value = '7';
  await p.app.refreshVisible();
  const row = p.get('usage-models').children[0];
  assert.equal(p.get('usage-cost').textContent, '未估算');
  assert.match(p.get('usage-success').textContent, /失败 1/);
  p.get('price-model').value = 'claude-test';
  p.app.fillPrice();
  assert.equal(p.get('price-input').value, 3);
  p.get('price-input').value = '99';
  p.get('pricing-form').events.input();
  await p.app.refreshVisible();
  assert.equal(p.get('price-input').value, '99');
  assert.equal(p.get('usage-models').children[0], row);
  assert.deepEqual(p.calls.map((r) => r.operation), ['usage', 'usage']);
});

test('late usage response is discarded after filter/account change; failed read exposes stale snapshot', async () => {
  let release, fail = false;
  const p = await page(() => (fail ? Promise.reject(Error('offline')) : new Promise((r) => { release = r; })));
  p.get('usage-days').value = '7';
  const pending = p.app.usagePage();
  p.get('usage-days').value = '30';
  release(usageFixture());
  await pending;
  assert.equal(p.state.usage.data, null);
  const next = p.app.usagePage();
  p.state.selection.selected.account = 'second';
  release(usageFixture());
  await next;
  assert.equal(p.state.usage.data, null);
  const good = p.app.usagePage();
  release(usageFixture());
  await good;
  fail = true;
  await assert.rejects(p.app.usagePage(), /offline/);
  assert.match(p.get('usage-state').textContent, /保留上次快照/);
});

test('CSV export is local, leaves unknown costs blank and neutralizes spreadsheet formulas', async () => {
  const data = usageFixture();
  data.models[0].model = '=DANGEROUS()';
  const p = await page(() => data);
  await p.app.usagePage();
  const csv = p.app.usageCsv();
  assert.match(csv, /'=DANGEROUS\(\)/);
  assert.match(csv, /,"0",""\r\n$/);
  assert.equal(p.calls.length, 1);
  p.state.selection.selected.account = 'second';
  assert.throws(() => p.app.usageCsv(), /当前账号/);
});

test('saving price is scoped to the selected account, null stays distinct from a free price', async () => {
  const p = await page(({ operation }) => (operation === 'usage' ? usageFixture() : { saved: true }));
  p.state.selection.selected.account = 'second';
  p.get('price-model').value = 'claude-test';
  p.get('price-input').value = '0';
  p.get('price-output').value = '15';
  p.get('pricing-form').events.input();
  assert.equal(p.state.ui.dirtyForms.get('pricing-form'), 'main|second');
  await p.get('pricing-form').events.submit({ preventDefault() {} });
  assert.equal(p.calls[0].operation, 'usage/pricing');
  assert.equal(p.calls[0].data.account, 'second');
  assert.deepEqual(p.calls[0].data.rates, { input: 0, output: 15, cache_read: null, cache_write: null });
  assert.equal(p.calls[1].operation, 'usage', 'saving pricing refreshes usagePage without ReferenceError');
  assert.equal(p.state.ui.dirtyForms.has('pricing-form'), false);
  assert.match(p.get('notice-text').textContent, /模型单价已保存/);
});

test('unknown running version never appears as latest; a later status failure clears the old value', async () => {
  const p = await page(({ operation }) => {
    if (operation === 'release/check') return { latest: '0.8.3' };
    throw Error('unavailable');
  });
  await p.app.checkRelease();
  assert.match(p.get('update-pill').textContent, /未知/);
  p.state.fleet.bridgeVersion = '0.8.3';
  await p.app.checkRelease();
  assert.equal(p.get('update-pill').textContent, '已是最新版本');
  await assert.rejects(p.app.overview(), /unavailable/);
  await p.app.checkRelease();
  assert.match(p.get('update-pill').textContent, /未知/);
});

test('manual release check bypasses cache and exposes pinned source instead of claiming latest', async () => {
  const p = await page(() => ({ latest: '0.8.2', source: { kind: 'github_pinned', pinned_version: '0.8.2' }, checked_at: 1 }));
  p.state.fleet.bridgeVersion = '0.8.2';
  await p.get('check-release').events.click({ preventDefault() {} });
  assert.equal(p.calls[0].data.force, true);
  assert.match(p.get('release-source').textContent, /固定在 0.8.2/);
  assert.equal(p.get('follow-latest').hidden, false);
  assert.ok(!p.get('update-pill').textContent.includes('已是最新版本'));
  p.state.fleet.bridgeVersion = '0.8.4';
  await p.app.checkRelease();
  assert.match(p.get('update-pill').textContent, /高于发布源/);
});

test('failed update check clears previous version rather than leaving a false latest result', async () => {
  const p = await page(() => { throw Error('network unavailable'); });
  p.get('latest-version').textContent = '0.8.2';
  await assert.rejects(p.app.checkRelease(true), /network/);
  assert.equal(p.get('latest-version').textContent, '—');
  assert.match(p.get('update-pill').textContent, /不能确认/);
});

for (const provider of ['google', 'github']) {
  test(`browser shows ${provider} link and submits normalized independent profile`, async () => {
    const p = await page(() => ({ id: 'login-id', provider, url: `https://auth.mirasim.ai/auth/oauth/${provider}/login?state=test` }));
    p.get('profile').value = provider === 'github' ? 'name@example.com' : '';
    p.get('provider').value = provider;
    p.get('account-name').value = 'new account';
    p.get('hosted').checked = true;
    p.get('group-select').value = '15';
    p.app.providerChanged();
    assert.match(p.get('begin-login').textContent, new RegExp(provider === 'github' ? 'GitHub' : 'Google'));
    await p.get('account-form').events.submit({ preventDefault() {} });
    assert.equal(p.calls.length, 1);
    assert.equal(p.calls[0].operation, 'login/start');
    assert.equal(p.calls[0].data.provider, provider);
    assert.match(p.calls[0].data.profile, /^[a-z][a-z0-9_-]{0,39}$/);
    assert.equal(p.get('oauth-link').hidden, false);
    assert.equal(new URL(p.get('oauth-link').href).pathname, `/auth/oauth/${provider}/login`);
    assert.match(p.get('login-hint').textContent, /127\.0\.0\.1/);
  });
}

test('HTML offers Google, GitHub, email OTP and JSON credential import; profile validation does not preempt normalization', () => {
  const html = fs.readFileSync(path.join(__dirname, '../web/index.html'), 'utf8');
  assert.match(html, /<option value="github">GitHub/);
  assert.match(html, /<option value="email">邮箱验证码/);
  assert.match(html, /id="credential-file"[^>]*type="file"/);
  assert.match(html, /id="import-json"/);
  const field = html.match(/<input id="profile"[^>]*>/)[0];
  assert.ok(!field.includes('required') && !field.includes('pattern='));
});

test('email provider switches to OTP wording and keeps import separate from login', async () => {
  const p = await page(() => ({}));
  p.get('provider').value = 'email';
  p.app.providerChanged();
  assert.equal(p.get('begin-login').textContent, '发送验证码');
  assert.equal(p.get('email-field').hidden, false);
  assert.equal(p.get('email').required, true);
  assert.equal(typeof p.get('import-json').events.click, 'function');
});

test('email login sends OTP fields, never asks for a callback, cancels and clears the submitted code', async () => {
  const p = await page(({ operation }) => (
    operation === 'login/start'
      ? { id: 'email-id', provider: 'email', hosted: true }
      : operation === 'login/status'
        ? { stage: 'waiting' }
        : operation === 'login/cancel'
          ? { cancelled: true }
          : { saved: true, profile: 'otp' }
  ));
  p.get('provider').value = 'email';
  p.get('email').value = 'user@example.com';
  p.get('account-name').value = 'otp';
  p.get('group-select').value = '15';
  p.get('hosted').checked = true;
  await p.get('account-form').events.submit({ preventDefault() {} });
  await p.app.queryLogin();
  assert.match(p.get('login-message').textContent, /等待邮箱验证码/);
  assert.equal(p.get('oauth-link').hidden, true);
  p.hooks.finishLogin = async () => {};
  p.get('code').value = '123456';
  await p.get('complete-form').events.submit({ preventDefault() {} });
  assert.equal(p.calls.find((c) => c.operation === 'login/complete').data.code, '123456');
  assert.equal(p.get('code').value, '');
  await p.get('cancel-login').events.click({ preventDefault() {} });
  assert.equal(p.state.login.session, null);
});

test('credential reader strips fields before upload, handles BOM, suppresses JSON excerpts and discards stale reads', async () => {
  const p = await page(() => ({}));
  const raw = {
    type: 'mirasim', access_token: 'dummy-access', refresh_token: 'dummy-refresh', device_private_key: 'dummy-key',
    email: 'PRIVATE_MAIL', admin_api_key: 'PRIVATE_ADMIN', relay_url: 'https://evil.invalid',
  };
  p.get('credential-file').files = [{ size: 400, text: async () => '\uFEFF' + JSON.stringify(raw) }];
  await p.get('credential-file').events.change();
  assert.doesNotMatch(JSON.stringify(p.state.login.importedCredential), /PRIVATE|evil/);
  assert.equal(p.calls.length, 0);
  p.get('credential-file').files = [{ size: 40, text: async () => '{"access_token":"PRIVATE_RAW",' }];
  await p.get('credential-file').events.change();
  assert.doesNotMatch(p.get('import-status').textContent, /PRIVATE_RAW/);
  assert.equal(p.state.login.importedCredential, null);
  let release;
  p.get('credential-file').files = [{ size: 400, text: () => new Promise((r) => { release = r; }) }];
  const old = p.get('credential-file').events.change();
  p.app.clearImport();
  release(JSON.stringify(raw));
  await old;
  assert.equal(p.state.login.importedCredential, null);
});

test('lost JSON import response retries the same request and independent profiles do not become selected hosted accounts', async () => {
  let first = true;
  const p = await page(({ operation }) => {
    if (operation === 'account/import') {
      if (first) { first = false; throw Error('lost response'); }
      return { profile: 'imported', saved: true, hosted: false };
    }
    throw Error('unexpected ' + operation);
  });
  p.state.login.importedCredential = { type: 'mirasim', access_token: 'test', refresh_token: 'refresh', device_private_key: 'key' };
  p.hooks.refresh = async () => {};
  p.get('profile').value = 'imported';
  p.get('account-name').value = 'imported';
  p.get('group-select').value = '15';
  p.get('hosted').checked = false;
  p.get('port').value = '8788';
  p.get('base-url').value = '';
  await p.get('import-json').events.click({ preventDefault() {} });
  await p.get('import-json').events.click({ preventDefault() {} });
  assert.equal(p.calls[0].data.request_id, p.calls[1].data.request_id);
  assert.equal(p.calls.length, 2);
  assert.equal(p.state.selection.selected.account, 'main');
  assert.equal(p.state.login.importedCredential, null);
});

test('accepted deployment is not labelled completed and detailed recovery failures stay visible', async () => {
  const p = await page(({ operation }) => (
    operation === 'deployment'
      ? { phase: 'rollback_failed', recovery_errors: [{ step: 'restore_health', code: 'bridge_unresponsive', target: 'main' }] }
      : [{ action: 'deploy', ok: true, at: 1, target: 'all' }]
  ));
  await p.app.deployment();
  const event = p.get('events').children[0];
  assert.equal(event.children.at(-1).textContent, '已接受任务');
  assert.match(p.get('deploy-state').children.at(-1).textContent, /main.*检查恢复后的服务.*桥接器未正常响应/);
});

test('account key is fetched only on demand and cleared when hidden or account changes', async () => {
  const p = await page(() => ({ account: 'main', base_url: 'http://bridge:8787', api_key: 'only-this-account' }));
  assert.equal(p.calls.length, 0);
  await p.app.revealAccess();
  assert.equal(p.calls[0].operation, 'account/access');
  assert.equal(p.calls[0].data.reveal, true);
  assert.equal(p.get('access-key').value, 'only-this-account');
  p.app.hideAccess();
  assert.equal(p.get('access-key').value, '');
  assert.equal(p.get('access-info').hidden, true);
});

for (const stage of ['saved', 'validating']) {
  test(`lost callback response is reconciled with login/status (${stage})`, async () => {
    const p = await page(({ operation }) => {
      if (operation === 'login/complete') throw Error('connection lost');
      if (operation === 'login/status') return { stage, saved: stage === 'saved', profile: 'second' };
      if (operation === 'account/host') return { registered: true, account_name: 'mira-second' };
      throw Error('unexpected operation');
    });
    p.state.login.session = { id: 'session-1', provider: 'github', hosted: true };
    p.hooks.refresh = async () => {};
    p.get('code').value = 'http://127.0.0.1/callback?state=mock';
    await p.get('complete-form').events.submit({ preventDefault() {} });
    assert.deepEqual(p.calls.slice(0, 2).map((c) => c.operation), ['login/complete', 'login/status']);
    if (stage === 'saved') {
      assert.equal(p.state.login.session, null);
      assert.equal(p.get('code').value, '');
      assert.equal(p.state.selection.selected.account, 'second');
      assert.match(p.get('notice-text').textContent, /登录凭证已收到/);
    } else {
      assert.match(p.get('login-message').textContent, /回调已收到/);
      assert.equal(p.calls.length, 2);
    }
  });
}

test('membership card displays expired, unknown and stale plan expiry without implying token expiry', async () => {
  const p = await page(() => ({}));
  p.app.renderMembership({ available: true, plan: 'plus', expires_at: '2020-01-01T00:00:00Z' });
  assert.match(p.get('membership').children[0].textContent, /已到期/);
  p.app.renderMembership({ available: true, plan: 'basic', expires_at: null });
  assert.match(p.get('membership').children[0].textContent, /未提供/);
  p.app.renderMembership({ available: true, stale: true, plan: 'plus', expires_at: '2099-01-01T00:00:00Z' });
  assert.match(p.get('membership').children[0].textContent, /待查询/);
});

test('models keep existing nodes during polling and late responses cannot replace another account', async () => {
  let release, delayed = false;
  const a = [{ id: 'claude-a', family: 'claude', enabled: true }];
  const b = [{ id: 'kimi-b', family: 'kimi', enabled: true }];
  const p = await page(({ data }) => (delayed && data.account === 'main' ? new Promise((r) => { release = r; }) : data.account === 'main' ? a : b));
  await p.app.models();
  const old = p.get('models').children[0];
  await p.app.models();
  assert.equal(p.get('models').children[0], old, 'unchanged rows retain their DOM nodes');
  delayed = true;
  const pending = p.app.models();
  assert.equal(p.get('models').children[0], old, 'no blank table while waiting');
  p.state.selection.selected = { target: 'main', account: 'second' };
  await p.app.models();
  const second = p.get('models').children[0];
  release(a);
  await pending;
  assert.equal(p.get('models').children[0], second);
  assert.equal(p.state.models.rows[0].id, 'kimi-b');
});

test('model test updates its own result without refetching a catalog or other page sections', async () => {
  let finish;
  const p = await page(({ operation }) => (
    operation === 'models'
      ? [{ id: 'claude-a', family: 'claude', enabled: true }, { id: 'claude-b', family: 'claude', enabled: true }]
      : new Promise((r) => { finish = r; })
  ));
  await p.app.models();
  const other = p.get('models').children[1];
  const pending = p.app.runModelTest({ target: 'main', account: 'main' }, 'claude-a');
  assert.equal(p.get('models').children[1], other);
  finish({ ok: true, message: 'completed', status: 200, elapsed_ms: 10 });
  await pending;
  assert.deepEqual(p.calls.map((c) => c.operation), ['models', 'test']);
  assert.equal(p.get('models').children[1], other);
  assert.equal(p.state.models.testResults.get('main|main|claude-a').result.ok, true);
});

test('keeper polling preserves unsaved form values after focus leaves, while history updates', async () => {
  let count = 0;
  const p = await page(({ operation }) => (
    operation === 'models'
      ? [{ id: 'claude-a', enabled: true }]
      : { enabled: true, model: 'claude-a', windows: ['5h', '7d'], max_per_day: 6, reason: count ? 'confirmed' : 'checking', running: !count, sent_last_24h: count, attempts: [] }
  ));
  await p.app.keeperCard();
  p.get('keeper-cap').value = '3';
  p.get('keeper-form').events.input();
  count = 1;
  await p.app.keeperCard();
  assert.equal(p.get('keeper-cap').value, '3');
  assert.equal(p.get('keeper-status').children[0].textContent, '复查确认窗口已在计时');
  assert.equal(p.calls.filter((c) => c.operation === 'models').length, 1);
  assert.ok(!p.calls.some((c) => c.operation === 'window-keeper/check'), 'passive polling never triggers inference');
});

test('fast account polling reads only keeper and stored connection status', async () => {
  const p = await page(({ operation }) => (
    operation === 'window-keeper'
      ? { enabled: true, model: '', windows: ['5h'], max_per_day: 6, reason: 'checking', running: true, attempts: [] }
      : { running: false, result: null }
  ));
  p.state.selection.view = 'accounts';
  p.state.keeper.modelsFor = 'main|main';
  p.state.ui.dirtyForms.set('keeper-form', 'main|main');
  await p.app.refreshVisible({ fast: true });
  assert.deepEqual(p.calls.map((c) => c.operation).sort(), ['account/check/status', 'window-keeper']);
});

test('normal polling is scoped to the visible view and deployment survives a failed runtime read', async () => {
  const p = await page(({ operation }) => {
    if (operation === 'status') throw Error('bridge restarting');
    return operation === 'events' ? [] : { phase: 'activating' };
  });
  p.state.selection.view = 'release';
  await assert.rejects(p.app.refreshVisible(), /restarting/);
  assert.ok(p.calls.some((c) => c.operation === 'deployment'));
  assert.ok(!p.calls.some((c) => ['summary', 'models', 'profiles', 'groups'].includes(c.operation)));
  assert.equal(p.get('deploy-state').children[0].textContent, '重建容器并验证服务');
});

test('connection result is coalesced and read-only status cannot replace a locally running check', async () => {
  let finish;
  const p = await page(() => new Promise((r) => { finish = r; }));
  const a = p.app.checkConnection('main', 'main'), b = p.app.checkConnection('main', 'main');
  await p.app.connectionStatus();
  assert.equal(p.calls.length, 1);
  assert.match(p.get('connection-check').children[0].textContent, /自动更新/);
  finish({ ok: true, checked_at: new Date().toISOString(), bridge: { ok: true, elapsed_ms: 1, message: 'bridge' }, sub2api: { ok: true, message: 'sub2' } });
  await Promise.all([a, b]);
  assert.equal(p.get('connection-check').children[0].textContent, '两段连接均通过');
});

test('slow keeper response cannot overwrite a newly selected account or its settings', async () => {
  let finish;
  const p = await page(({ data }) => (
    data.account === 'main'
      ? new Promise((r) => { finish = r; })
      : { enabled: false, model: '', windows: ['7d'], max_per_day: 2, reason: 'disabled', attempts: [] }
  ));
  p.state.keeper.modelsFor = 'main|main';
  const pending = p.app.keeperCard();
  p.state.selection.selected = { target: 'main', account: 'second' };
  p.state.keeper.modelsFor = 'main|second';
  await p.app.keeperCard();
  finish({ enabled: true, model: '', windows: ['5h'], max_per_day: 8, reason: 'checking', running: true, attempts: [] });
  await pending;
  assert.equal(p.get('keeper-enabled').checked, false);
  assert.equal(p.get('keeper-cap').value, 2);
  assert.equal(p.get('keeper-status').children[0].textContent, '已关闭');
});

test('failed check stays local and does not leave the card stuck at checking', async () => {
  const p = await page(() => { throw Error('temporary failure'); });
  await assert.rejects(p.app.checkConnection('main', 'main'), /temporary/);
  assert.equal(p.get('connection-check').children[0].textContent, '检测暂未完成');
  assert.equal(p.state.connection.busy.has('main|main'), false);
});

test('group list can discover later additions without resetting the whole page cache', async () => {
  let count = 0;
  const p = await page(() => [{ id: ++count, name: 'group', platform: 'anthropic' }]);
  await p.app.groups();
  await p.app.groups();
  assert.equal(p.calls.length, 1);
  p.state.groups.readAt = Date.now() - 61000;
  await p.app.groups();
  assert.equal(p.calls.length, 2);
  assert.equal(p.state.groups.cache[0].id, 2);
});

test('account filters use fresh global quota and do not treat missing data or model quota as exhausted', async () => {
  const p = await page(() => ({}));
  p.state.fleet.rows = [
    { target: 'main', account: 'first', summary: { account_name: 'Work', group_ids: [15], membership: { available: true, plan: 'plus', expires_at: new Date(Date.now() + 86400000).toISOString() }, quota: { available: true, windows: [{ name: '5h', remaining_percent: 8 }] } } },
    { target: 'main', account: 'second', summary: { account_name: 'Spare', hold: true, membership: { available: true, expires_at: null }, quota: { available: true, windows: [{ name: '7d_fable', model_scoped: true, remaining_percent: 0 }, { name: '5h', remaining_percent: null }] } } },
    { target: 'main', account: 'third', error: 'offline', summary: { membership: { available: true, expires_at: '2000-01-01' }, quota: { available: true, windows: [{ name: '5h', remaining_percent: 0 }] } } },
  ];
  assert.equal(p.app.filterAccounts(p.state.fleet.rows, 'work', 'all').length, 1);
  assert.equal(p.app.filterAccounts(p.state.fleet.rows, '15', 'low_quota')[0].account, 'first');
  assert.equal(p.app.filterAccounts(p.state.fleet.rows, '', 'low_quota').length, 1);
  assert.equal(p.app.filterAccounts(p.state.fleet.rows, '', 'expired').length, 0, 'old offline data is not a fresh expiry');
  assert.equal(p.app.filterAccounts(p.state.fleet.rows, '', 'paused')[0].account, 'second');
  assert.equal(p.app.filterAccounts(p.state.fleet.rows, '', 'expiring')[0].account, 'first');
  assert.equal(p.app.filterAccounts(p.state.fleet.rows, '', 'all', 'expiry')[0].account, 'first');
});

test('model filters reuse fetched data and keep failure records scoped to the right account', async () => {
  const p = await page(() => [{ id: 'claude-a', family: 'claude', enabled: true }, { id: 'kimi-b', family: 'kimi', enabled: false }]);
  await p.app.models();
  p.get('model-search').value = 'KIMI';
  p.get('model-search').events.input();
  assert.equal(p.get('models').children.length, 1);
  assert.equal(p.get('models').children[0].children[0].textContent, 'kimi-b');
  p.get('model-search').value = '';
  p.get('model-filter').value = 'enabled';
  p.get('model-filter').events.change();
  assert.equal(p.get('models').children[0].children[0].textContent, 'claude-a');
  p.state.models.testResults.set('main|main|claude-a', { result: { ok: false } });
  assert.equal(p.app.filterModels(p.state.models.rows, '', 'tested_failed', 'all').length, 1);
  assert.equal(p.app.filterModels(p.state.models.rows, '', 'tested_failed', 'all', { target: 'main', account: 'second' }).length, 0);
  assert.equal(p.calls.length, 1, 'filtering sends no catalog or inference request');
});

test('batch cancellation stops queued requests; retry selects only failed accounts', async () => {
  let finish;
  const p = await page(() => new Promise((r) => { finish = r; }));
  const work = p.app.runBatch([{ target: 'main', account: 'first' }, { target: 'main', account: 'second' }]);
  p.get('stop-checks').events.click();
  finish({ ok: false, bridge: { ok: false }, sub2api: { ok: false } });
  await work;
  assert.equal(p.calls.length, 1);
  assert.equal(p.state.fleet.batchCheck.items[0].state, 'failed');
  assert.equal(p.state.fleet.batchCheck.items[1].state, 'cancelled');
  const retry = p.get('retry-checks').events.click({ preventDefault() {} });
  finish({ ok: true, bridge: { ok: true }, sub2api: { ok: true } });
  await retry;
  assert.equal(p.calls.length, 2);
  assert.ok(p.calls.every((c) => c.data.account === 'first'));
  assert.equal(p.state.fleet.batchCheck.items.length, 1);
  assert.equal(p.state.fleet.batchCheck.items[0].state, 'passed');
});

test('bulk settings send only changed fields to every ticked account, across targets', async () => {
  const p = await page(({ data }) => ({ ...data, max_concurrency: data.max_concurrency ?? 2, kimi_max_concurrency: 1, saved: true }));
  p.state.fleet.rows = [
    { target: 'main', account: 'first', summary: {} },
    { target: 'main', account: 'second', summary: {} },
    { target: 'box2', account: 'main', summary: {} },
  ];
  p.hooks.fleet = async () => {};
  p.state.fleet.picked.add('main|first');
  p.state.fleet.picked.add('box2|main');
  p.get('bulk-dialog').showModal = () => {};
  p.get('bulk-form').reset = () => {};
  p.get('bulk-max').value = '';
  p.get('bulk-kimi').value = '';
  p.get('bulk-kimi-effort').value = 'keep';
  p.get('bulk-fallback').value = 'keep';
  p.get('bulk-gpt-effort').value = '';
  await p.get('bulk-form').events.submit({ preventDefault() {} });
  assert.deepEqual(p.calls.map((c) => [c.target, c.data.account, c.operation]), [['main', 'first', 'settings'], ['box2', 'main', 'settings']]);
  for (const c of p.calls) assert.deepEqual(Object.keys(c.data).sort(), ['account', 'gpt_default_effort']);
  assert.equal(p.state.fleet.batchCheck.items.every((i) => i.state === 'passed'), true);

  p.get('bulk-gpt-effort').value = 'keep';
  await p.get('bulk-form').events.submit({ preventDefault() {} });
  assert.equal(p.calls.length, 2, 'nothing to change sends nothing');
  assert.match(p.get('notice-text').textContent, /没有要修改的项/);
});

test('bulk model toggles apply a family or one model to every ticked account; missing families are skipped', async () => {
  const p = await page(({ operation, data }) => {
    if (operation === 'models/family' && data.account === 'second') throw Error('上游目录中没有这个系列的模型');
    return { saved: true, changed: 2 };
  });
  p.state.fleet.rows = [
    { target: 'main', account: 'first', summary: {} },
    { target: 'main', account: 'second', summary: {} },
    { target: 'box2', account: 'main', summary: {} },
  ];
  p.hooks.fleet = async () => {};
  p.state.fleet.picked.add('main|first');
  p.state.fleet.picked.add('main|second');
  p.state.fleet.picked.add('box2|main');
  p.hooks.ask = async () => true;
  p.get('bulk-models-dialog').showModal = () => {};
  p.get('bulk-models-form').reset = () => {};
  p.get('bulk-model-action').value = 'disable';
  p.get('bulk-model-kind').value = 'family';
  p.get('bulk-model-family').value = 'deepseek';
  await p.get('bulk-models-form').events.submit({ preventDefault() {} });
  assert.deepEqual(
    p.calls.map((c) => [c.target, c.data.account, c.operation, c.data.family, c.data.enabled]),
    [['main', 'first', 'models/family', 'deepseek', false], ['main', 'second', 'models/family', 'deepseek', false], ['box2', 'main', 'models/family', 'deepseek', false]]
  );
  assert.deepEqual(p.state.fleet.batchCheck.items.map((i) => i.state), ['passed', 'partial', 'passed']);

  p.calls.length = 0;
  p.get('bulk-model-action').value = 'enable';
  p.get('bulk-model-kind').value = 'model';
  p.get('bulk-model-id').value = ' deepseek-flash ';
  await p.get('bulk-models-form').events.submit({ preventDefault() {} });
  assert.deepEqual(
    p.calls.map((c) => [c.data.account, c.operation, c.data.id, c.data.enabled]),
    [['first', 'model', 'deepseek-flash', true], ['second', 'model', 'deepseek-flash', true], ['main', 'model', 'deepseek-flash', true]]
  );

  p.calls.length = 0;
  p.hooks.ask = async () => false;
  p.get('bulk-model-action').value = 'disable';
  await p.get('bulk-models-form').events.submit({ preventDefault() {} });
  assert.equal(p.calls.length, 0);
});

test('anonymous report uses an explicit field list and excludes credentials, labels, addresses and raw errors', async () => {
  const p = await page(() => { throw Error('report must not make requests'); });
  p.state.fleet.bridgeVersion = '0.8.6';
  p.state.fleet.loadedAt = new Date().toISOString();
  p.state.fleet.rows = [{
    target: 'private-host', account: 'private-profile', error: 'Bearer private-error', version: '0.8.6',
    summary: {
      account_name: 'private@example.com', bridge_secret: 'private-key', admin_api_key: 'private-admin',
      public_base_url: 'https://private-host',
      membership: { available: true, plan: 'private-plan', account_ref: 'private-hash', expires_at: '2099-01-01', observed_at: new Date().toISOString() },
      quota: { available: true, windows: [{ name: '5h', remaining_percent: 25 }, { name: 'private-window', remaining_percent: 10 }] },
      counters: { total: 3, secret: 'private-counter' },
      sub2api: { schedulable: 'on', reachable: true },
    },
  }];
  p.state.connection.results.set('private-host|private-profile', {
    checked_at: new Date().toISOString(),
    bridge: { ok: false, status: 503, message: 'private-message' },
    sub2api: { ok: 'private-value' },
  });
  const report = p.app.diagnosticReport();
  assert.equal(report.accounts[0].ref, 'account-1');
  assert.equal(report.accounts[0].connection.sub2_ok, null);
  assert.equal(report.accounts[0].quota.windows.length, 1);
  assert.ok(!JSON.stringify(report).includes('private-'));
  assert.ok(!JSON.stringify(report).includes('@example.com'));
  assert.equal(p.calls.length, 0);
});

test('credit-based accountFlags ignores missing subscription expiry and distinguishes personal exhaustion vs active space payer', async () => {
  const p = await page(() => ({}));
  const cleanFlags = p.app.accountFlags({
    target: 'main', account: 'a',
    summary: { membership: { available: false, stale: true }, quota: { available: true, stale: false, account_exhausted: false, windows: [{ name: 'personal', remaining: 500, budget: 1000, remaining_percent: 50 }] } },
  });
  assert.deepEqual([...cleanFlags], []);
  const exhaustedFlags = p.app.accountFlags({
    target: 'main', account: 'b',
    summary: { quota: { available: true, stale: false, account_exhausted: true, windows: [{ name: '30d', remaining: 0, budget: 100, remaining_percent: 0 }] } },
  });
  assert.deepEqual([...exhaustedFlags], ['quota_exhausted']);
  const spacePayingFlags = p.app.accountFlags({
    target: 'main', account: 'c',
    summary: { quota: { available: true, stale: false, account_exhausted: true, windows: [{ name: '30d', remaining: 0, budget: 100, remaining_percent: 0 }] }, space_credit: { available: true, stale: false, active_payer: 'space', total_balance: 1182 } },
  });
  assert.deepEqual([...spacePayingFlags], []);
});

test('command palette filters options and resets cleanly across boots with zero cross-test leakage', async () => {
  const p1 = await page(() => ({}));
  p1.state.auth.key = 'a'.repeat(64);
  p1.state.fleet.rows = [{ target: 'main', account: 'alpha', summary: {} }];
  const close = p1.app.openCommandPalette();
  assert.ok(typeof close === 'function');
  assert.ok(p1.get('palette-dialog').open);
  assert.ok(p1.get('palette-list').children.some((n) => JSON.stringify(n).includes('alpha')));
  p1.get('palette-input').value = '用量';
  p1.get('palette-input').events.input();
  assert.equal(p1.get('palette-list').children.length, 1);
  close();
  assert.equal(p1.get('palette-dialog').open, false);

  const p2 = await page(() => ({}));
  assert.equal(p2.state.auth.key, '');
  assert.equal(p2.state.fleet.rows.length, 0);
  assert.equal(p2.app.openCommandPalette(), null);
});

test('form validation associates field errors without duplicating aria-describedby and surfaces errors inside open dialogs', async () => {
  const domMod = await import('../web/dom.js');
  const p = await page(() => ({}));
  const attrs = new Map([['aria-describedby', 'key-hint']]);
  const keyEl = p.get('key');
  keyEl.setAttribute = (k, v) => attrs.set(k, String(v));
  keyEl.getAttribute = (k) => attrs.get(k) || '';
  keyEl.removeAttribute = (k) => attrs.delete(k);
  const parent = { children: [], append(...n) { this.children.push(...n); } };
  keyEl.parentNode = parent;

  domMod.setFieldError('key', '密钥长度错误');
  domMod.setFieldError('key', '请输入有效的 64 位管理密钥');
  assert.equal(attrs.get('aria-invalid'), 'true');
  assert.equal(attrs.get('aria-describedby'), 'key-hint key-error');
  assert.equal(parent.children.length, 1);
  assert.equal(parent.children[0].hidden, false);

  keyEl.events.input();
  assert.equal(attrs.has('aria-invalid'), false);
  assert.equal(attrs.get('aria-describedby'), 'key-hint');
  assert.equal(parent.children[0].hidden, true);

  p.get('bulk-dialog').open = true;
  p.get('bulk-gpt-effort').value = 'keep';
  p.get('bulk-kimi-effort').value = 'keep';
  p.get('bulk-fallback').value = 'keep';
  await p.get('bulk-form').events.submit({ preventDefault() {} });
  assert.ok(p.get('bulk-dialog').children.some((n) => n.textContent === '没有要修改的项' && !n.hidden));
});

test('spaceCard unifies primary billing action and space management inside a single footer bar and syncs accounts scope badge', async () => {
  const overviewMod = await import('../web/overview.js');
  const p = await page(({ operation, data }) => {
    if (operation === 'space-credit') {
      return {
        spaces: [
          { node_id: 'sp_core', name: 'Core-Eng', kind: 'managed', owner: true, credit: { balance: 1182.5, funded: 2000, payer: 'space', space_funded: true } },
          { node_id: 'sp_res', name: 'Research-Sandbox', kind: 'managed', owner: false, credit: { balance: 450, funded: 500, payer: 'personal', space_funded: true } },
          { node_id: 'sp_empty', name: 'Unfunded-Lab', kind: 'attached', owner: false, credit: { balance: 0, funded: 0, payer: 'personal', space_funded: false } },
        ],
      };
    }
    if (operation === 'space-pool') {
      return { credit: { balance: 450, funded: 500, payer: data.mode, space_funded: data.mode === 'space' } };
    }
    if (operation === 'space-members') {
      return { is_owner: true, owner_transfer: null, members: [{ user_id: 'u1', name: 'owner', role: 'owner' }] };
    }
    return {};
  });

  p.app.setSelectedAccount({ target: 'main', account: 'second' });
  assert.equal(p.get('accounts-scope-name').textContent, 'main › second');
  assert.equal(p.get('switcher-name').textContent, 'main › second');

  await overviewMod.spaceCard(true);
  const cards = p.get('spaces').children;
  assert.equal(cards.length, 3);

  // Every space card ends with a single .space-manage footer containing .space-footer-bar + hidden .space-manage-body
  const [coreCard, resCard, emptyCard] = cards;
  const coreFooter = coreCard.children.at(-1);
  const resFooter = resCard.children.at(-1);
  const emptyFooter = emptyCard.children.at(-1);
  assert.equal(coreFooter.className, 'space-manage');
  assert.equal(resFooter.className, 'space-manage');
  assert.equal(emptyFooter.className, 'space-manage');

  assert.deepEqual(coreFooter.children[0].children.map((b) => b.textContent), ['改回个人额度付费', '管理空间']);
  assert.deepEqual(resFooter.children[0].children.map((b) => b.textContent), ['用这个空间付费', '管理空间']);
  assert.deepEqual(emptyFooter.children[0].children.map((b) => b.textContent), ['管理空间']);
  assert.equal(coreFooter.children[1].hidden, true);

  // Expanding Manage Space populates .space-manage-body without disturbing the footer bar
  await coreFooter.children[0].children[1].events.click();
  assert.equal(coreFooter.children[1].hidden, false);
  assert.ok(coreFooter.children[1].children.some((n) => n.textContent === '删除空间'));
});

test('CSS and token gates: CJK mono fallbacks, CSP-safe select chevron without data URLs, hidden skip-link and styled file/number inputs', async () => {
  const tokensCss = fs.readFileSync(path.join(__dirname, '../web/tokens.css'), 'utf8');
  const styleCss = fs.readFileSync(path.join(__dirname, '../web/style.css'), 'utf8');
  const indexHtml = fs.readFileSync(path.join(__dirname, '../web/index.html'), 'utf8');

  const monoMatches = [...tokensCss.matchAll(/--font-mono\s*:\s*([^;]+);/g)].map((m) => m[1]);
  assert.equal(monoMatches.length, 4, 'expected --font-mono in all 4 theme blocks of tokens.css');
  for (const val of monoMatches) {
    assert.match(val, /"PingFang SC".*"Microsoft YaHei UI".*"Microsoft YaHei".*monospace/);
  }

  assert.doesNotMatch(styleCss, /url\(\s*['"]?data:/i, 'style.css must never use data: URLs under img-src self CSP');
  assert.match(styleCss, /html\[data-theme-switching\][\s\S]*?transition:\s*none\s*!important/);
  assert.match(styleCss, /input::placeholder[\s\S]*?font-family:\s*var\(--font-sans\)/);
  assert.match(styleCss, /\.skip-link\s*\{[\s\S]*?opacity:\s*0;[\s\S]*?pointer-events:\s*none;/);
  assert.match(styleCss, /input\[type="file"\]::file-selector-button/);
  assert.match(styleCss, /input\[type="number"\][\s\S]*?appearance:\s*textfield/);
  assert.match(styleCss, /select:not\(:where\(#target\)\)[\s\S]*?appearance:\s*none[\s\S]*?linear-gradient\(/);
  assert.match(styleCss, /\.space-list:has\(\.space-manage-body:not\(\[hidden\]\)\)\s*\{\s*align-items:\s*start;/);
  assert.match(indexHtml, /<th scope="col" class="note-col">说明<\/th>/);
  assert.match(styleCss, /th\.note-col,\s*td\.note/);
  assert.match(styleCss, /@media\s*\(forced-colors:\s*active\)[\s\S]*?nav button\.selected[\s\S]*?color:\s*HighlightText/);

  // Verify applyTheme sets and clears data-theme-switching around dataset.theme mutation
  const themeMod = await import('../web/theme.js');
  const domMod = await import('../web/dom.js');
  const log = [];
  let pendingClear = null;
  const rootEl = {
    dataset: {},
    setAttribute(k, v) { log.push(['setAttr', k, v]); },
    removeAttribute(k) { log.push(['rmAttr', k]); },
  };
  domMod.setEnv({
    document: { documentElement: rootEl, querySelectorAll: () => [] },
    window: null,
    setTimeout: (fn) => { pendingClear = fn; return 1; },
  });
  themeMod.applyTheme('dark');
  assert.equal(rootEl.dataset.theme, 'dark');
  assert.deepEqual(log, [['setAttr', 'data-theme-switching', '']]);
  pendingClear();
  assert.deepEqual(log, [['setAttr', 'data-theme-switching', ''], ['rmAttr', 'data-theme-switching']]);
});

test('failed login never leaves state.auth.key populated or unlocks polling/palette', async () => {
  const p = await page(() => { throw Error('HTTP 401'); });
  p.get('key').value = 'not-a-valid-key';
  await p.get('login-form').events.submit({ preventDefault() {} });
  assert.equal(p.state.auth.key, '');
  assert.equal(p.app.openCommandPalette(), null);
  assert.equal(p.calls.length, 0);

  p.get('key').value = 'a'.repeat(64);
  await p.get('login-form').events.submit({ preventDefault() {} });
  assert.equal(p.state.auth.key, '');
  assert.equal(p.app.openCommandPalette(), null);
  assert.equal(p.calls.length, 1);

  await p.app.pollVisible();
  assert.equal(p.calls.length, 1, 'pollVisible must not send requests after failed login');
});

test('reauth and account login enforce HTTPS URLs, clear href on finish/cancel, and mask/clear #reauth-code', async () => {
  let startReply = { id: 'reauth-bad', provider: 'google', url: 'javascript:alert(1)' };
  const p = await page(({ operation }) => {
    if (operation === 'login/start') return startReply;
    if (operation === 'login/cancel') return { cancelled: true };
    if (operation === 'login/complete') throw Error('invalid callback');
    if (operation === 'login/status') return { stage: 'waiting' };
    return {};
  });
  const html = fs.readFileSync(path.join(__dirname, '../web/index.html'), 'utf8');
  assert.match(html, /<input[^>]*id="reauth-code"[^>]*type="password"/);

  const linkAttrs = new Map();
  const reauthLink = p.get('reauth-link');
  reauthLink.removeAttribute = (k) => { linkAttrs.delete(k); if (k === 'href') delete reauthLink.href; };
  const oauthLink = p.get('oauth-link');
  oauthLink.removeAttribute = (k) => { if (k === 'href') delete oauthLink.href; };

  p.get('reauth-box').hidden = true;
  await assert.rejects(p.app.startReauth(), /HTTPS/);
  assert.equal(p.state.login.reauthSession, null);
  assert.equal(p.get('reauth-box').hidden, true);
  assert.equal(reauthLink.href, undefined);

  // Also ensure account-form rejects non-HTTPS before mutating session or unhiding complete-box
  p.get('complete-box').hidden = true;
  p.get('provider').value = 'google';
  p.get('account-name').value = 'acct';
  p.get('group-select').value = '15';
  p.get('hosted').checked = true;
  await p.get('account-form').events.submit({ preventDefault() {} });
  assert.equal(p.state.login.session, null);
  assert.equal(p.get('complete-box').hidden, true);
  assert.equal(oauthLink.href, undefined);

  // Valid HTTPS reauth sets password input type, clears code even on submit error, and clears href on cancel/switch
  startReply = { id: 'reauth-ok', provider: 'google', url: 'https://auth.mirasim.ai/oauth/google?state=ok' };
  await p.app.startReauth();
  assert.equal(p.get('reauth-box').hidden, false);
  assert.equal(reauthLink.href, 'https://auth.mirasim.ai/oauth/google?state=ok');
  assert.equal(p.get('reauth-code').type, 'password');

  p.get('reauth-code').value = 'http://127.0.0.1/callback?access_token=SECRET';
  await p.get('reauth-form').events.submit({ preventDefault() {} });
  assert.equal(p.get('reauth-code').value, '', 'reauth-code must be cleared even when login/complete fails');

  await p.get('reauth-cancel').events.click({ preventDefault() {} });
  assert.equal(p.state.login.reauthSession, null);
  assert.equal(reauthLink.href, undefined);
  assert.equal(reauthLink.hidden, true);
  assert.match(p.get('notice-text').textContent, /已取消/);

  // Account switch also clears an active reauth session, link href, and typed code
  await p.app.startReauth();
  p.get('reauth-code').value = 'secret-partial';
  p.app.setSelectedAccount({ target: 'main', account: 'second' });
  assert.equal(p.state.login.reauthSession, null);
  assert.equal(p.get('reauth-code').value, '');
  assert.equal(p.get('reauth-box').hidden, true);
  assert.equal(reauthLink.href, undefined);
});

test('stale reads are invalidated across A->B->A switch, overlapping spaceCard/checkRelease, and hideAccess during revealAccess', async () => {
  const overviewMod = await import('../web/overview.js');
  const gates = [];
  const p = await page(({ operation }) => new Promise((resolve, reject) => {
    gates.push({ operation, resolve, reject });
  }));

  // 1. A -> B -> A account switch invalidates in-flight models() read from before switch
  const oldModels = p.app.models();
  p.app.setSelectedAccount({ target: 'main', account: 'second' });
  p.app.setSelectedAccount({ target: 'main', account: 'main' });
  gates.shift().resolve([{ id: 'stale-model', family: 'claude', enabled: true }]);
  await oldModels;
  assert.deepEqual(p.state.models.rows, []);

  // 2. Overlapping spaceCard: newer response wins and late older response cannot overwrite it
  const slowSpace = overviewMod.spaceCard(true);
  const fastSpace = overviewMod.spaceCard(true);
  gates[1].resolve({ spaces: [{ node_id: 'sp_new', name: 'New-Space', kind: 'managed', owner: false, credit: { balance: 100, funded: 100, payer: 'space', space_funded: true } }] });
  await fastSpace;
  gates[0].resolve({ spaces: [{ node_id: 'sp_old', name: 'Old-Space', kind: 'managed', owner: false, credit: { balance: 1, funded: 100, payer: 'personal', space_funded: false } }] });
  await slowSpace;
  gates.length = 0;
  assert.equal(p.get('spaces').children.length, 1);
  assert.match(JSON.stringify(p.get('spaces').children[0]), /New-Space/);

  // 3. Overlapping checkRelease: late failure from older check cannot wipe newer version
  const slowRel = p.app.checkRelease(false);
  const fastRel = p.app.checkRelease(true);
  gates[1].resolve({ latest: '1.2.3', source: { kind: 'github_latest', repository: 'org/repo' } });
  await fastRel;
  gates[0].reject(Error('stale timeout'));
  await assert.rejects(slowRel, /stale timeout/);
  gates.length = 0;
  assert.equal(p.get('latest-version').textContent, '1.2.3');

  // 4. hideAccess() during in-flight revealAccess() prevents secret key from appearing
  const reveal = p.app.revealAccess();
  p.app.hideAccess();
  gates.shift().resolve({ account: 'main', base_url: 'http://bridge:8787', api_key: 'secret-late-key' });
  const key = await reveal;
  assert.equal(key, null);
  assert.equal(p.get('access-key').value, '');
  assert.equal(p.get('access-info').hidden, true);
});

test('usage cardState surfaces error on visible toolbar card when content is hidden and deletes dataset.state on recovery', async () => {
  let fail = true;
  const p = await page(() => (fail ? Promise.reject(Error('usage offline')) : usageFixture()));
  const toolbarCard = {
    dataset: {},
    children: [],
    querySelector(sel) { return sel === '[data-role="card-state"]' ? this.children.find((c) => c.dataset?.role === 'card-state') || null : null; },
    prepend(el) { el.remove = () => { const i = this.children.indexOf(el); if (i >= 0) this.children.splice(i, 1); }; this.children.unshift(el); },
  };
  p.get('usage-state').closest = (sel) => (sel === '.card' ? toolbarCard : null);
  const content = p.get('usage-content');
  content.hidden = true;
  content.querySelector = (sel) => (sel === '[data-role="card-state"]' ? content.children.find((c) => c.dataset?.role === 'card-state') || null : null);
  content.prepend = (el) => { el.remove = () => { const i = content.children.indexOf(el); if (i >= 0) content.children.splice(i, 1); }; content.children.unshift(el); };

  await assert.rejects(p.app.usagePage(), /usage offline/);
  assert.equal(toolbarCard.dataset.state, 'error');
  assert.equal(toolbarCard.children.length, 1);

  fail = false;
  await p.app.usagePage();
  assert.equal('state' in toolbarCard.dataset, false, 'clearing cardState must delete dataset.state');
  assert.equal(toolbarCard.children.length, 0);

  // Failure with cached snapshot puts stale banner on usage-content, then recovery removes it
  fail = true;
  await assert.rejects(p.app.usagePage(), /usage offline/);
  assert.equal(content.dataset.state, 'stale');
  assert.equal(content.children.length, 1);

  fail = false;
  await p.app.usagePage();
  assert.equal('state' in content.dataset, false);
  assert.equal(content.children.length, 0);
});

test('mid-submit form edits stay dirty, invalid pricing is rejected, and keeper retries failed model catalog while rendering history', async () => {
  let releaseSave;
  let modelsFail = true;
  const p = await page(({ operation }) => {
    if (operation === 'settings') return new Promise((r) => { releaseSave = r; });
    if (operation === 'window-keeper') {
      return { enabled: true, model: 'claude-a', windows: ['5h'], max_per_day: 6, reason: 'confirmed', running: false, sent_last_24h: 1, attempts: [{ at: '2026-09-26T00:00:00Z', model: 'claude-a', windows: ['5h'], outcome: 'confirmed' }] };
    }
    if (operation === 'models') {
      if (modelsFail) throw Error('catalog down');
      return [{ id: 'claude-a', enabled: true }, { id: 'claude-b', enabled: true }];
    }
    return {};
  });
  p.hooks.overview = async () => {};

  p.get('max-concurrency').value = '4';
  p.get('kimi-concurrency').value = '2';
  p.get('settings-form').events.input();
  const submitPromise = p.get('settings-form').events.submit({ preventDefault() {} });
  // Edit again while save is in flight
  p.get('max-concurrency').value = '3';
  p.get('settings-form').events.input();
  releaseSave({ max_concurrency: 4, kimi_max_concurrency: 2, model_fallback: 'observe' });
  await submitPromise;
  assert.equal(p.state.ui.dirtyForms.get('settings-form'), 'main|main', 'edits during save must stay dirty');

  // Invalid pricing rate is rejected without calling API
  p.calls.length = 0;
  p.get('price-model').value = 'claude-a';
  p.get('price-input').value = '-5';
  await p.get('pricing-form').events.submit({ preventDefault() {} });
  assert.equal(p.calls.length, 0);
  assert.match(p.get('notice-text').textContent, /有效数字/);

  // keeperCard: failed models fetch still renders history and retries models next time
  await p.app.keeperCard();
  assert.equal(p.get('keeper-history').children.length, 1);
  assert.equal(p.state.keeper.modelsFor, '', 'failed models fetch must not lock out future retries');

  modelsFail = false;
  await p.app.keeperCard();
  assert.equal(p.state.keeper.modelsFor, 'main|main');
  assert.equal(p.get('keeper-model').children.length, 3);
});

test('filtered pick-all checks and unchecks visible accounts without trapping, and logs filter locally without refetching', async () => {
  const logsMod = await import('../web/logs.js');
  const overviewMod = await import('../web/overview.js');
  const p = await page(({ operation }) => {
    if (operation === 'logs') return { lines: ['2026-09-26 INFO started', '2026-09-26 ERROR boom'] };
    return {};
  });

  // Filtered pick-all
  p.state.fleet.rows = [
    { target: 'main', account: 'alpha', summary: { account_name: 'Alpha' } },
    { target: 'main', account: 'beta', summary: { account_name: 'Beta' } },
  ];
  p.get('account-search').value = 'alpha';
  p.get('pick-all').checked = true;
  p.get('pick-all').events.change();
  assert.deepEqual([...p.state.fleet.picked], ['main|alpha']);
  assert.equal(p.get('pick-all').checked, true);
  assert.equal(p.get('pick-all').indeterminate, false);

  p.get('pick-all').checked = false;
  p.get('pick-all').events.change();
  assert.deepEqual([...p.state.fleet.picked], []);
  assert.equal(p.get('pick-all').checked, false);

  // Keep null-safe sorting/rendering when summary is missing
  assert.doesNotThrow(() => overviewMod.renderFleet());

  // Logs filter locally without extra API fetches and downloadLogs rejects empty placeholder
  await logsMod.logs();
  assert.equal(p.calls.length, 1);
  p.get('log-level').value = 'error';
  p.get('log-level').events.change();
  assert.equal(p.calls.length, 1, 'filtering cached logs must not issue extra network calls');
  assert.equal(p.get('logs').textContent, '2026-09-26 ERROR boom');

  p.get('log-filter').value = 'no-match-xyz';
  p.get('log-filter').events.input();
  assert.equal(p.get('logs').textContent, '没有匹配的日志行');
  logsMod.downloadLogs();
  assert.match(p.get('notice-text').textContent, /没有可下载的日志/);
});

test('command palette respects IME composition, button Enter, focus restore, large account lists, and safe relative() fallback', async () => {
  const domMod = await import('../web/dom.js');
  assert.equal(domMod.relative(NaN), '时间未知');

  const p = await page(() => ({}));
  p.state.auth.key = 'a'.repeat(64);
  for (let i = 0; i < 65; i++) p.state.fleet.rows.push({ target: 'main', account: `acct-${i}`, summary: {} });

  let focusedBack = false;
  const triggerBtn = { focus() { focusedBack = true; } };
  let docKeyHandler = null;
  let docRemoved = false;
  const baseDoc = domMod.getDoc();
  baseDoc.activeElement = triggerBtn;
  baseDoc.addEventListener = (ev, fn) => { if (ev === 'keydown') docKeyHandler = fn; };
  baseDoc.removeEventListener = (ev, fn) => { if (ev === 'keydown' && fn === docKeyHandler) docRemoved = true; };

  let ranView = '';
  p.hooks.showView = async (v) => { ranView = v; };
  const close = p.app.openCommandPalette();

  // Built-in actions at the tail are still searchable with >60 accounts
  p.get('palette-input').value = '刷新当前页面';
  p.get('palette-input').events.input();
  assert.equal(p.get('palette-list').children.length, 1);

  // IME composing Enter and Enter on close button do not trigger command
  p.get('palette-input').value = '总览';
  p.get('palette-input').events.input();
  docKeyHandler({ key: 'Enter', isComposing: true, target: p.get('palette-input'), preventDefault() {} });
  docKeyHandler({ key: 'Enter', target: p.get('palette-close'), preventDefault() {} });
  assert.equal(ranView, '');

  // ArrowDown on 0 matches does not break cursor
  p.get('palette-input').value = 'definitely-no-match';
  p.get('palette-input').events.input();
  docKeyHandler({ key: 'ArrowDown', target: p.get('palette-input'), preventDefault() {} });
  docKeyHandler({ key: 'Escape', target: p.get('palette-input'), preventDefault() {} });
  assert.equal(docRemoved, true);
  assert.equal(focusedBack, true);
  assert.equal(p.get('palette-dialog').open, false);
  close();
});

test('MiraModal trims padded requireTyped and MiraToast pauses auto-dismiss on keyboard focusin/focusout', async () => {
  const vm = require('node:vm');
  const makeNode = (tag) => {
    const el = {
      tagName: tag.toUpperCase(),
      className: '',
      textContent: '',
      value: '',
      hidden: false,
      disabled: false,
      dataset: {},
      style: {},
      children: [],
      listeners: new Map(),
      parentNode: null,
      setAttribute() {},
      removeAttribute() {},
      append(...nodes) { for (const n of nodes) { n.parentNode = el; el.children.push(n); } },
      remove() {
        if (!el.parentNode) return;
        const i = el.parentNode.children.indexOf(el);
        if (i >= 0) el.parentNode.children.splice(i, 1);
        el.parentNode = null;
      },
      contains(target) {
        if (target === el) return true;
        return el.children.some((c) => c.contains && c.contains(target));
      },
      addEventListener(type, fn) {
        if (!el.listeners.has(type)) el.listeners.set(type, []);
        el.listeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        const list = el.listeners.get(type);
        if (!list) return;
        const i = list.indexOf(fn);
        if (i >= 0) list.splice(i, 1);
      },
      emit(type, ev = {}) {
        for (const fn of (el.listeners.get(type) || []).slice()) fn(ev);
      },
      focus() { doc.activeElement = el; },
    };
    return el;
  };
  const body = makeNode('body');
  const doc = {
    body,
    activeElement: null,
    listeners: new Map(),
    createElement: makeNode,
    addEventListener(type, fn) {
      if (!doc.listeners.has(type)) doc.listeners.set(type, []);
      doc.listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = doc.listeners.get(type);
      if (!list) return;
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    },
  };
  let nextTimerId = 1;
  const timers = new Map();
  let fakeNow = 1000;
  const ctx = {
    document: doc,
    window: {},
    Date: { now: () => fakeNow },
    setTimeout(fn, ms) { const id = nextTimerId++; timers.set(id, { fn, ms }); return id; },
    clearTimeout(id) { timers.delete(id); },
  };
  ctx.globalThis = ctx;
  ctx.window = ctx;

  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../web/modal.js'), 'utf8'), ctx);
  const modalPromise = ctx.MiraModal.confirm({ title: '删除空间', requireTyped: ' Core ', tone: 'danger' });
  const dialog = body.children[1];
  const typedInput = dialog.children[0].children[2].children[0].children[1];
  const confirmBtn = dialog.children[0].children[3].children[1];
  assert.equal(confirmBtn.disabled, true);
  typedInput.value = 'Core';
  typedInput.emit('input');
  assert.equal(confirmBtn.disabled, false, 'trimmed input must match padded requireTyped');
  confirmBtn.emit('click');
  assert.equal(await modalPromise, true);

  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../web/undo.js'), 'utf8'), ctx);
  ctx.MiraToast.undo({ text: '已暂停', onUndo: () => {}, timeoutMs: 8000 });
  const stack = body.children.find((c) => c.className === 'toast-stack');
  const toast = stack.children[0];
  const undoBtn = toast.children[1];
  assert.equal(timers.size, 1);
  fakeNow += 2000;
  toast.emit('focusin');
  assert.equal(timers.size, 0, 'focusin must pause toast auto-dismiss timer');
  // Moving focus between children inside the toast must keep timer paused
  toast.emit('focusout', { relatedTarget: undoBtn });
  assert.equal(timers.size, 0);
  // Leaving the toast resumes timer with remaining duration
  toast.emit('focusout', { relatedTarget: null });
  assert.equal(timers.size, 1);
  assert.equal([...timers.values()][0].ms, 6000);
  ctx.MiraToast.dismissAll();
});
