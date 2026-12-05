'use strict';

const { isPlainObject, bridgeBaseUrl, upstreamConcurrency, usesRelayApi, loadState, saveState } = require('./config');
const { log, warn, fatal } = require('./log');
const { catalogRows, isModelAllowed } = require('./models');
const { getRelay, readStreamText } = require('./clients');
const { request: httpRequest } = require('./relay');

/**
 * sub2api 响应包络是 {code, message, data}，code 非 0 即错误。
 * 认证优先用管理 Key（x-api-key），JWT 作备用通道。
 */
async function sub2apiRequest(cfg, method, apiPath, body = null) {
  const base = String(cfg.sub2api.base_url || '').replace(/\/+$/, '');
  if (!base) throw new Error('sub2api.base_url 未配置');
  const url = new URL(base + apiPath);
  const payload = body ? Buffer.from(JSON.stringify(body)) : null;

  const headers = { accept: 'application/json' };
  if (cfg.sub2api.admin_api_key) headers['x-api-key'] = cfg.sub2api.admin_api_key;
  else if (cfg.sub2api.jwt) headers.authorization = 'Bearer ' + cfg.sub2api.jwt;
  if (payload) {
    headers['content-type'] = 'application/json';
    headers['content-length'] = payload.length;
  }

  const res = await httpRequest(url, { method, headers, body: payload, headersTimeout: 30000, idleTimeout: 30000, totalTimeout: 30000 });
  const raw = await readStreamText(res);
  let json;
  try { json = JSON.parse(raw); } catch { throw new Error(`${method} ${apiPath} HTTP ${res.statusCode}: invalid JSON`); }
  if (!isPlainObject(json) || res.statusCode < 200 || res.statusCode >= 300 || json.code !== 0) {
    const msg = typeof json?.message === 'string' ? json.message.replace(/\s+/g, ' ').trim().slice(0, 160) : '';
    throw new Error(`${method} ${apiPath} HTTP ${res.statusCode} code=${json?.code ?? '?'}${msg ? ` (${msg})` : ''}`);
  }
  return json.data;
}

const isAccountId = (id) => (Number.isSafeInteger(id) && id > 0) || (typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id));
function accountPath(id, suffix = '') {
  if (!isAccountId(id)) {
    throw new Error('sub2api account id is invalid');
  }
  return `/api/v1/admin/accounts/${encodeURIComponent(String(id))}${suffix}`;
}

const s2 = {
  listGroups: (cfg) => sub2apiRequest(cfg, 'GET', '/api/v1/admin/groups/all'),

  /** 按 name 精确查重（search 是模糊匹配，必须客户端再过滤一次） */
  async findAccountByName(cfg, name, platform = 'anthropic') {
    const found = [];
    for (let page = 1; page <= 100; page++) {
      const q = `?search=${encodeURIComponent(name)}&platform=${encodeURIComponent(platform)}&page_size=100&page=${page}`;
      const data = await sub2apiRequest(cfg, 'GET', '/api/v1/admin/accounts' + q);
      if (!Array.isArray(data?.items)) throw new Error('sub2api account list has invalid shape');
      found.push(...data.items.filter((a) => isPlainObject(a) && a.name === name && (!a.platform || a.platform === platform)));
      if (found.length > 1) throw new Error('sub2api 存在多个同名账号，请先改为唯一账号名');
      const rawTotal = data.total ?? data.pagination?.total;
      const total = typeof rawTotal === 'number' ? rawTotal
        : typeof rawTotal === 'string' && rawTotal.trim() !== '' ? Number(rawTotal) : NaN;
      if (data.items.length === 0 || (Number.isFinite(total) && total > 0 ? page * 100 >= total : data.items.length < 100)) return found[0] || null;
    }
    throw new Error('sub2api account search exceeded pagination limit');
  },

  createAccount: (cfg, body) => sub2apiRequest(cfg, 'POST', '/api/v1/admin/accounts', body),
  updateAccount: (cfg, id, body) => sub2apiRequest(cfg, 'PUT', accountPath(id), body),
  getAccount: (cfg, id) => sub2apiRequest(cfg, 'GET', accountPath(id)),
  syncModels: (cfg, id) => sub2apiRequest(cfg, 'POST', accountPath(id, '/models/sync-upstream')),
  listModels: (cfg, id) => sub2apiRequest(cfg, 'GET', accountPath(id, '/models')),
  setSchedulable: (cfg, id, on) =>
    sub2apiRequest(cfg, 'POST', accountPath(id, '/schedulable'), { schedulable: on }),
  clearTempUnschedulable: (cfg, id) =>
    sub2apiRequest(cfg, 'DELETE', accountPath(id, '/temp-unschedulable')),
  getTempUnschedulable: (cfg, id) =>
    sub2apiRequest(cfg, 'GET', accountPath(id, '/temp-unschedulable')),
  clearError: (cfg, id) => sub2apiRequest(cfg, 'POST', accountPath(id, '/clear-error')),
  clearRateLimit: (cfg, id) => sub2apiRequest(cfg, 'POST', accountPath(id, '/clear-rate-limit')),
};

function managedAccounts(cfg) {
  const list = [{ key: 'main', name: cfg.sub2api.account_name, groupIds: cfg.sub2api.group_ids || [], platform: 'anthropic', family: null, stateKey: null }];
  const o = cfg.sub2api.openai_account || {};
  if (o.enabled && usesRelayApi(cfg)) {
    list.push({ key: 'codex', name: o.account_name || `${cfg.sub2api.account_name}-codex`, groupIds: o.group_ids || [], platform: 'openai', family: 'gpt-', stateKey: 'codex' });
  }
  return list;
}
const mainAccount = (cfg) => managedAccounts(cfg)[0];

function relayReauthState(cfg) {
  if (!usesRelayApi(cfg)) return null;
  try { return getRelay(cfg).needsReauth?.() || null; } catch { return null; }
}

/** sub2api sync-upstream returns a catalog; model_mapping needs a separate PUT. */
async function syncAccountModels(cfg, id, { beforeWrite = async () => {}, account: managed = mainAccount(cfg) } = {}) {
  const catalog = await s2.syncModels(cfg, id);
  const models = [...new Set(catalogRows(catalog).map((m) => typeof m === 'string' ? m : m.id)
    .filter((model) => isModelAllowed(model, cfg) && (!managed.family || String(model).startsWith(managed.family))))].sort();
  if (!models.length) throw new Error('上游模型目录为空或没有允许的模型，不恢复调度');
  const account = await s2.getAccount(cfg, id);
  if (!isPlainObject(account) || account.platform !== managed.platform || account.type !== 'apikey' || account.name !== managed.name) {
    throw new Error('模型同步目标与受管账号不一致，拒绝修改');
  }
  const mapping = Object.fromEntries(models.map((model) => [model, model]));
  const previous = account.credentials?.model_mapping;
  const matches = (value) => isPlainObject(value) && Object.keys(value).length === models.length
    && models.every((model) => Object.hasOwn(value, model) && value[model] === model);
  const changed = !matches(previous);
  if (changed) {
    if (await beforeWrite() === false) throw new Error('无法暂停账号，未更新模型映射');
    await s2.updateAccount(cfg, id, { credentials: { ...(isPlainObject(account.credentials) ? account.credentials : {}), model_mapping: mapping } });
    const stored = await s2.getAccount(cfg, id);
    if (!matches(stored?.credentials?.model_mapping)) throw new Error('模型映射未成功保存，账号不能恢复调度');
    if (managed.platform === 'openai') {
      await s2.syncModels(cfg, id).catch(() => {});
    }
  }
  const result = await s2.listModels(cfg, id);
  const rows = Array.isArray(result) ? result : result?.items;
  if (!Array.isArray(rows)) throw new Error('模型映射回读格式错误');
  const saved = [...new Set(rows
    .map((m) => (typeof m === 'string' ? m.trim()
      : isPlainObject(m) ? (typeof m.model_id === 'string' && m.model_id.trim() ? m.model_id.trim() : typeof m.id === 'string' ? m.id.trim() : '') : ''))
    .filter(Boolean))].sort();
  if (managed.platform === 'openai' && managed.family) {
    const savedSet = new Set(saved);
    if (models.some((model) => !savedSet.has(model))) {
      throw new Error('保存后的模型目录与上游不一致，账号不能恢复调度');
    }
  } else if (saved.length !== models.length || saved.some((model, i) => model !== models[i])) {
    throw new Error('保存后的模型目录与上游不一致，账号不能恢复调度');
  }
  return { models, changed };
}

const FLAP_WINDOW_MS = 10 * 60 * 1000;
const FLAP_FORGIVE_MS = 30 * 60 * 1000;
const FLAP_MAX_DWELL_MS = 30 * 60 * 1000;

class ScheduleState {
  constructor(cfg, accountId, label = '') {
    this.cfg = cfg;
    this.accountId = accountId;
    this.label = label;
    this.desired = 'unknown';
    this.successCount = 0;
    this.failCount = 0;
    this.lastTransitionAt = 0;
    this.resumeFailures = 0;
    this.nextResumeAt = 0;
    this.operations = Promise.resolve();
    this.flaps = 0;
    this.lastResumeAt = 0;
    this.holdLogged = false;
  }

  resumeDwellMs() {
    const base = this.cfg.health.min_dwell_sec * 1000;
    return Math.min(base * 2 ** this.flaps, Math.max(base, FLAP_MAX_DWELL_MS));
  }

  _prefix() {
    if (this.label) return `${this.label} `;
    return this.accountId ? `[id=${this.accountId}] ` : '';
  }

  _dwellOk(forResume = false) {
    const need = forResume ? this.resumeDwellMs() : this.cfg.health.min_dwell_sec * 1000;
    return Date.now() - this.lastTransitionAt >= need;
  }

  pause(reason) {
    const result = this.operations.then(() => this._pause(reason));
    this.operations = result.catch(() => {});
    return result;
  }

  resume(reason) {
    const result = this.operations.then(() => this._resume(reason));
    this.operations = result.catch(() => {});
    return result;
  }

  async _pause(reason) {
    if (!this.accountId) return false;
    try {
      await s2.setSchedulable(this.cfg, this.accountId, false);
      if (this.lastResumeAt && Date.now() - this.lastResumeAt < FLAP_WINDOW_MS) {
        this.flaps = Math.min(this.flaps + 1, 6);
      }
      this.lastResumeAt = 0;
      this.desired = 'off';
      this.lastTransitionAt = Date.now();
      this.holdLogged = false;
      log(`${this._prefix()}sub2api PAUSE 成功（${reason}）`);
      return true;
    } catch (err) {
      warn(`${this._prefix()}sub2api PAUSE 失败：${err.message}`);
      if (this.desired !== 'off') this.desired = 'unknown';
      return false;
    }
  }

  async _resume(reason) {
    if (!this.accountId) return false;
    if (Date.now() < this.nextResumeAt) return false;
    const id = this.accountId;
    try {
      await s2.clearTempUnschedulable(this.cfg, id);
      await s2.clearError(this.cfg, id);
      await s2.setSchedulable(this.cfg, id, true);
    } catch (err) {
      this.desired = 'unknown';
      this.resumeFailures++;
      const table = [30, 60, 120, 300, 600];
      const wait = table[Math.min(this.resumeFailures - 1, table.length - 1)];
      this.nextResumeAt = Date.now() + wait * 1000;
      warn(`${this._prefix()}sub2api RESUME 组合动作失败（${err.message}），${wait}s 后重试`);
      return false;
    }
    try {
      await s2.clearRateLimit(this.cfg, id);
    } catch (err) {
      log(`${this._prefix()}clear-rate-limit 失败（不影响）：${err.message}`);
    }
    this.desired = 'on';
    this.lastTransitionAt = Date.now();
    this.lastResumeAt = this.lastTransitionAt;
    this.resumeFailures = 0;
    this.nextResumeAt = 0;
    log(`${this._prefix()}sub2api RESUME 成功（${reason}）`);
    return true;
  }

  async onProbe(healthy) {
    if (healthy) {
      this.successCount++;
      this.failCount = 0;
      if (this.desired === 'on' && this.flaps && this.lastResumeAt && Date.now() - this.lastResumeAt >= FLAP_FORGIVE_MS) this.flaps = 0;
      if (this.successCount >= this.cfg.health.success_threshold && this.desired !== 'on') {
        if (this.desired === 'unknown' || this._dwellOk(true)) {
          await this.resume(`连续 ${this.successCount} 次探测健康`);
        } else if (this.flaps && !this.holdLogged) {
          this.holdLogged = true;
          log(`${this._prefix()}最近反复暂停/恢复 ${this.flaps} 次，健康满 ${Math.round(this.resumeDwellMs() / 1000)}s 后再恢复`);
        }
      }
    } else {
      this.failCount++;
      this.successCount = 0;
      if (this.failCount >= this.cfg.health.fail_threshold
          && this.desired !== 'off'
          && (this.desired === 'unknown' || this._dwellOk())) {
        await this.pause(`连续 ${this.failCount} 次探测失败`);
      }
    }
  }
}

async function cmdGroups(cfg, args) {
  const raw = await s2.listGroups(cfg);
  const groups = Array.isArray(raw) ? raw
    : Array.isArray(raw?.items) ? raw.items
    : Array.isArray(raw?.data) ? raw.data : null;
  if (!groups) throw new Error('sub2api group list has invalid shape');
  if (args.flags.json) {
    process.stdout.write(JSON.stringify(groups, null, 2) + '\n');
    return;
  }
  const rows = groups.filter(isPlainObject);
  log(`分组 ${rows.length} 个：`);
  log('  ID    平台          倍率   独占    状态      名称');
  for (const g of rows) {
    log(`  ${String(g.id).padEnd(5)} ${String(g.platform).padEnd(13)} x${String(g.rate_multiplier).padEnd(5)} ` +
        `${String(g.is_exclusive).padEnd(7)} ${String(g.status).padEnd(9)} ${g.name}`);
  }
  const usable = rows.filter((g) => g.platform === 'anthropic' || g.platform === 'composite');
  log('');
  log(usable.length
    ? `可放 anthropic 账号的分组：${usable.map((g) => `${g.id}(${g.name}/${g.platform})`).join('、')}`
    : '⚠️ 没有 anthropic 或 composite 分组——需要先建一个，否则账号入池也不会被调度');
}

async function cmdRegister(cfg, args, account = mainAccount(cfg), { tag = '' } = {}) {
  const name = account.name;
  const prefix = tag ? `[${tag}] ` : '';
  const baseUrl = bridgeBaseUrl(cfg);
  const groupIds = account.groupIds;
  const remember = (patch) => saveState(cfg, account.stateKey ? { [account.stateKey]: { ...(loadState(cfg)[account.stateKey] || {}), ...patch } } : patch);

  if (!groupIds.length && !args.flags.force) {
    throw new Error('sub2api.group_ids 为空。账号不属于任何分组就不会被调度——' +
                 '先跑 `groups` 选一个填进 config.json（或加 --force 强行继续）。');
  }

  log(`${prefix}账号名 ${name} · base_url ${baseUrl} · group_ids [${groupIds}]`);
  if (!cfg.bridge_secret) {
    warn(`${prefix}bridge_secret 为空：同机任何进程都能白嫖这个端点（§8）。生产务必设置。`);
  }

  const s2Host = (() => {
    try { return new URL(cfg.sub2api.base_url).hostname; } catch { return ''; }
  })();
  const s2IsRemote = s2Host && !['127.0.0.1', 'localhost', '::1'].includes(s2Host);
  const baseIsLoopback = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/.test(baseUrl);
  if (s2IsRemote && baseIsLoopback) {
    warn(`${prefix}管理地址使用域名，注册地址使用回环：仅凭域名无法判断是否同机。账号保持暂停，等待 sync-upstream 验证可达性。`);
  }

  const existing = await s2.findAccountByName(cfg, name, account.platform);
  let id;

  if (existing) {
    id = existing.id;
    if (!isAccountId(id)) throw new Error('sub2api 账号响应缺少有效 id');
    if (cfg.sub2api.sync_models) await s2.setSchedulable(cfg, id, false);
    log(`${prefix}已存在账号 id=${id}，执行更新`);
    const patch = {
      credentials: { ...(isPlainObject(existing.credentials) ? existing.credentials : {}), api_key: cfg.bridge_secret || 'no-auth', base_url: baseUrl },
      concurrency: upstreamConcurrency(cfg),
      priority: cfg.sub2api.priority,
    };
    if (groupIds.length && cfg.sub2api.manage_existing_groups) patch.group_ids = groupIds;
    try {
      await s2.updateAccount(cfg, id, patch);
    } catch (err) {
      if (patch.group_ids && /HTTP 404/.test(err.message)) {
        warn(`${prefix}${err.message} — group_ids [${groupIds}] 在 sub2api 中不存在或已删除，已保留账号当前分组继续更新`);
        delete patch.group_ids;
        await s2.updateAccount(cfg, id, patch);
      } else {
        throw err;
      }
    }
    log(`${prefix}账号已更新`);
  } else {
    log(`${prefix}账号不存在，创建`);
    const created = await s2.createAccount(cfg, {
      name,
      platform: account.platform,
      type: 'apikey',
      credentials: { api_key: cfg.bridge_secret || 'no-auth', base_url: baseUrl },
      extra: {},
      concurrency: upstreamConcurrency(cfg),
      priority: cfg.sub2api.priority,
      rate_multiplier: 1.0,
      group_ids: [],
      auto_pause_on_expired: false,
      confirm_mixed_channel_risk: true,
    });
    id = created && created.id;
    if (!isAccountId(id)) throw new Error('建号响应缺少有效 id');
    remember({ account_id: id, account_name: name, base_url: baseUrl });
    await s2.setSchedulable(cfg, id, false);
    if (groupIds.length) {
      try {
        await s2.updateAccount(cfg, id, { group_ids: groupIds });
      } catch (err) {
        if (/HTTP 404/.test(err.message)) {
          throw new Error(`${err.message} — group_ids [${groupIds}] 可能包含 sub2api 中不存在或已删除的分组，请运行 groups 核对并修正配置`);
        }
        throw err;
      }
    }
    log(`${prefix}账号已创建 id=${id}`);
  }

  remember({ account_id: id, account_name: name, base_url: baseUrl });

  const reauthState = relayReauthState(cfg);
  let reachable = false;
  if (!cfg.sub2api.sync_models) {
    if (reauthState) {
      warn(`${prefix}当前账号 Mirasim 登录已失效（${reauthState.reason || 'refresh_rejected'}），账号将保持暂停，请先重新登录。`);
    } else {
      reachable = true;
      log(`${prefix}已关闭通过 sub2api 管理接口更新模型列表（sub2api.sync_models=false），保留 sub2api 侧的模型映射。`);
    }
  } else if (reauthState) {
    warn(`${prefix}跳过 sync-upstream：当前账号 Mirasim 登录已失效（${reauthState.reason || 'refresh_rejected'}），请先重新登录。`);
  } else {
    log(`${prefix}同步上游模型列表（sync-upstream，同时验证 sub2api → 桥接器 反向可达）…`);
    try {
      const { models: list } = await syncAccountModels(cfg, id, { account });
      log(`${prefix}模型列表 ${list.length} 个：${list.map((m) => m.model_id || m.id || m).slice(0, 12).join(', ')}`);
      if (list.length) {
        reachable = true;
      } else {
        warn(`${prefix}模型列表为空——账号会进池但拿不到任何流量。`);
      }
    } catch (err) {
      warn(`${prefix}sync-upstream 失败：${err.message}`);
      const deadNow = relayReauthState(cfg);
      if (deadNow) {
        warn(`${prefix}原因：当前账号 Mirasim 登录已失效（${deadNow.reason || 'refresh_rejected'}），需重新登录（非网络拓扑问题）。`);
      } else {
        warn(`${prefix}说明 sub2api 够不着桥接器（拓扑不对，或桥接器没在 listen），或上游暂时拒绝返回目录。`);
      }
    }
  }

  if (!reachable) {
    try {
      await s2.setSchedulable(cfg, id, false);
      warn(`${prefix}已把账号置为不可调度，避免异常账号进入调度池。`);
    } catch (err) {
      warn(`${prefix}⚠️ 连暂停都失败了（${err.message}）——请手动把账号 ${id} 停掉。`);
    }
  }

  remember({ account_id: id, reachable });
  return { id, reachable };
}

async function cmdPause(cfg) {
  const id = (await s2.findAccountByName(cfg, cfg.sub2api.account_name) || {}).id;
  if (!id) return fatal('找不到账号，先跑 register');
  const sm = new ScheduleState(cfg, id);
  const ok = await sm.pause('手动');
  if (!ok) process.exitCode = 1;
}

async function cmdResume(cfg) {
  const id = (await s2.findAccountByName(cfg, cfg.sub2api.account_name) || {}).id;
  if (!id) return fatal('找不到账号，先跑 register');
  const sm = new ScheduleState(cfg, id);
  if (cfg.sub2api.sync_models) {
    await syncAccountModels(cfg, id, { beforeWrite: () => sm.pause('手动恢复前更新模型映射') });
  }
  const ok = await sm.resume('手动');
  if (!ok) process.exitCode = 1;
}

module.exports = {
  sub2apiRequest,
  s2,
  syncAccountModels,
  ScheduleState,
  managedAccounts,
  mainAccount,
  relayReauthState,
  cmdRegister,
  cmdPause,
  cmdResume,
  cmdGroups,
};
