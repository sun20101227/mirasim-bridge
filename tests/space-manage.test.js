'use strict';
// Space management: delete a space and hand it to another member. Routes and bodies
// match the official client (server-main 0.0.850); everything else on /v2 stays closed.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const b = require('../mirasim-bridge');
const { createCredential } = require('../lib/login');
const { createPanel } = require('../lib/panel');

const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const close = (s) => new Promise((r) => { s.close(r); s.closeAllConnections(); });

const SEATS = { spaces: [
  { nodeId: 'space-316be', spaceKey: 'alloc_77f4ba7d0ac91f16', name: 'team-space', kind: 'managed', owner: true, seats: {} },
  { nodeId: 'pc-e084757168ba43fb1aac', spaceKey: 'pc-e084757168ba43fb1aac', name: 'DESKTOP', kind: 'attached', owner: true, seats: {} },
  { nodeId: 'space-0ther', name: 'theirs', kind: 'managed', owner: false, seats: {} },
] };
const ACCESS = {
  myRole: 'owner', isOwner: true,
  access: [
    { userId: 'usr_me', email: 'me@example.com', name: 'me', role: 'owner' },
    { userId: 'usr_bob', email: 'bob@example.com', name: 'bob', role: 'member' },
  ],
};

async function relay(t, { pending = false } = {}) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: raw ? JSON.parse(raw) : null,
        mirasim: Object.keys(req.headers).filter((k) => k.startsWith('x-mirasim-')) });
      if (req.url === '/auth/refresh') return res.end(JSON.stringify({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600 }));
      if (req.url === '/v2/machines/member-seats') return res.end(JSON.stringify(SEATS));
      if (req.url.endsWith('/access') && req.method === 'GET') {
        return res.end(JSON.stringify(pending ? { ...ACCESS, ownerTransfer: { id: 'ot_1', fromUserId: 'usr_me', toUserId: 'usr_bob', createdAt: '2026-11-29T10:00:00Z' } } : ACCESS));
      }
      if (req.url === '/v2/machines/space-0ther/owner-transfer/accept') { res.writeHead(409); return res.end('{"error":"no_such_transfer"}'); }
      if (/\/(allocation|space|owner-transfer(\/accept|\/decline)?)$/.test(req.url)) return res.end('{"ok":true}');
      res.writeHead(404); res.end('{}');
    });
  });
  const origin = `http://127.0.0.1:${await listen(server)}`; t.after(() => close(server));
  return { origin, seen };
}

function setup(t, origin) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-space-manage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cfg = b.deepMerge({}, b.DEFAULT_CONFIG);
  Object.assign(cfg, { backend: 'relay', bridge_secret: 'secret', _config_path: path.join(dir, 'config.json') });
  cfg.relay = { ...cfg.relay, url: origin, auth_url: origin, setting_json: 'setting.json' };
  cfg.quota.enabled = false; cfg.membership.enabled = false; cfg.keepalive.enabled = false;
  fs.writeFileSync(cfg._config_path, JSON.stringify(cfg));
  fs.writeFileSync(path.join(dir, 'setting.json'), JSON.stringify(createCredential({ access: 'access', refresh: 'refresh' })));
  const ctx = b.newAccountCtx('main');
  const panel = createPanel(cfg, ctx); t.after(() => panel.close());
  return { cfg, ctx, panel };
}

test('relay client forwards exactly the delete/transfer writes and nothing else', async (t) => {
  const { origin } = await relay(t);
  const { cfg } = setup(t, origin);
  const client = b.getRelay(cfg);
  const send = async (method, p) => { const r = await client.request({ path: p, method, body: Buffer.from(method === 'POST' ? '{}' : '') }); r.resume(); return r.statusCode; };
  for (const [m, p] of [['DELETE', '/v2/machines/space-316be/allocation'], ['DELETE', '/v2/machines/pc-e084757168ba43fb1aac/space'],
    ['POST', '/v2/machines/space-316be/owner-transfer'], ['DELETE', '/v2/machines/space-316be/owner-transfer'],
    ['POST', '/v2/machines/space-316be/owner-transfer/accept'], ['POST', '/v2/machines/space-316be/owner-transfer/decline']]) {
    assert.equal(await send(m, p), 200, `${m} ${p}`);
  }
  for (const [m, p] of [['DELETE', '/v2/machines/space-316be/access'], ['POST', '/v2/machines/space-316be/credit/transfers'],
    ['POST', '/v2/machines/space-316be/owner'], ['DELETE', '/v2/machines/space-316be'], ['DELETE', '/v2/machines/../x/space'],
    ['DELETE', '/v2/machines/space-316be%2F..%2Fx/space'], ['POST', '/v2/machines/space-316be/allocation'], ['PUT', '/v2/machines/space-316be/owner-transfer']]) {
    await assert.rejects(send(m, p), /Unsupported direct relay route/, `${m} ${p}`);
  }
});

test('delete needs confirm and the typed name, and picks the route by space kind', async (t) => {
  const { origin, seen } = await relay(t);
  const { panel, ctx } = setup(t, origin);
  await assert.rejects(panel.call('space-delete', { node: 'space-316be', confirm_name: 'team-space' }), /显式确认/);
  await assert.rejects(panel.call('space-delete', { node: 'space-316be', confirm: true, confirm_name: 'team' }), /请输入空间名「team-space」/);
  await assert.rejects(panel.call('space-delete', { node: 'space-0ther', confirm: true, confirm_name: 'theirs' }), /只有空间所有者/);
  await assert.rejects(panel.call('space-delete', { node: 'space-gone1', confirm: true, confirm_name: 'x' }), /找不到这个空间/);
  await assert.rejects(panel.call('space-delete', { node: '../x', confirm: true, confirm_name: 'x' }), /节点 ID 无效/);
  assert.equal(seen.filter((s) => s.method === 'DELETE').length, 0, 'nothing deleted by a refused call');

  ctx.spaceCredit = { stale: false };
  const cloud = await panel.call('space-delete', { node: 'space-316be', confirm: true, confirm_name: 'team-space' });
  assert.deepEqual([cloud.deleted, cloud.via], [true, 'allocation']);
  assert.equal(ctx.spaceCredit, null, 'cached ledger dropped after a delete');
  const pc = await panel.call('space-delete', { node: 'pc-e084757168ba43fb1aac', confirm: true, confirm_name: 'DESKTOP' });
  assert.equal(pc.via, 'space');
  const deletes = seen.filter((s) => s.method === 'DELETE');
  assert.deepEqual(deletes.map((s) => s.url), ['/v2/machines/space-316be/allocation', '/v2/machines/pc-e084757168ba43fb1aac/space']);
  for (const d of deletes) {
    assert.equal(d.auth, 'Bearer access', 'access token only, like the official client');
    assert.deepEqual(d.mirasim, [], 'no signed x-mirasim-* headers on /v2');
  }
});

test('members list and owner transfer: start only to an existing member, then cancel/answer', async (t) => {
  const { origin, seen } = await relay(t);
  const { panel } = setup(t, origin);
  const info = await panel.call('space-members', { node: 'space-316be' });
  assert.equal(info.is_owner, true);
  assert.deepEqual(info.members.map((m) => [m.user_id, m.role]), [['usr_me', 'owner'], ['usr_bob', 'member']]);
  assert.equal(info.owner_transfer, null);

  await assert.rejects(panel.call('space-transfer', { node: 'space-316be', action: 'start', to_user_id: 'usr_bob' }), /显式确认/);
  await assert.rejects(panel.call('space-transfer', { node: 'space-316be', action: 'start', to_user_id: 'usr_stranger', confirm: true }), /现有成员/);
  await assert.rejects(panel.call('space-transfer', { node: 'space-316be', action: 'start', to_user_id: 'usr_me', confirm: true }), /已经是所有者/);
  await assert.rejects(panel.call('space-transfer', { node: 'space-316be', action: 'steal' }), /action 只能是/);

  const started = await panel.call('space-transfer', { node: 'space-316be', action: 'start', to_user_id: 'usr_bob', confirm: true });
  assert.equal(started.done, true);
  const post = seen.find((s) => s.method === 'POST' && s.url === '/v2/machines/space-316be/owner-transfer');
  assert.deepEqual(post.body, { toUserId: 'usr_bob' });

  await panel.call('space-transfer', { node: 'space-316be', action: 'cancel' });
  assert.ok(seen.some((s) => s.method === 'DELETE' && s.url === '/v2/machines/space-316be/owner-transfer'));
  await panel.call('space-transfer', { node: 'space-316be', action: 'decline' });
  assert.ok(seen.some((s) => s.method === 'POST' && s.url === '/v2/machines/space-316be/owner-transfer/decline'));
  await assert.rejects(panel.call('space-transfer', { node: 'space-0ther', action: 'accept' }), /没有待处理的转让（HTTP 409 no_such_transfer）/);
});

test('a pending transfer is reported with its recipient', async (t) => {
  const { origin } = await relay(t, { pending: true });
  const { panel } = setup(t, origin);
  const info = await panel.call('space-members', { node: 'space-316be' });
  assert.deepEqual(info.owner_transfer, { to_user_id: 'usr_bob', to_email: null, from_user_id: 'usr_me', created_at: '2026-11-29T10:00:00Z' });
});

test('the public bridge port never forwards space writes', async (t) => {
  const { origin, seen } = await relay(t);
  const { cfg, ctx } = setup(t, origin);
  const server = b.createBridgeServer(cfg, ctx, cfg.bridge_secret, 2);
  const base = `http://127.0.0.1:${await listen(server)}`; t.after(() => close(server));
  for (const [method, p] of [['DELETE', '/v2/machines/space-316be/allocation'], ['POST', '/v2/machines/space-316be/owner-transfer']]) {
    const r = await fetch(base + p, { method, headers: { 'x-api-key': 'secret', 'content-type': 'application/json' }, body: method === 'POST' ? '{}' : undefined });
    assert.equal(r.status, 400, `${method} ${p}`);
  }
  assert.equal(seen.filter((s) => s.method !== 'GET').length, 0);
});
