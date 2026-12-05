'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  DEFAULT_CONFIG,
  isPlainObject,
  deepMerge,
  validateConfig,
  effectiveConcurrency,
  effectiveInterval,
  configRoot,
  relaySettingPath,
  usesRelayApi,
  secretMatches,
} = require('./config');
const { log, warn, latencySummary } = require('./log');
const { isModelAllowed } = require('./models');
const {
  getRelay,
  readStreamText,
  resolveTarget,
  probeUpstream,
  fetchRoster,
  fetchSpaceCredit,
  diagnosticTarget,
  diagnosticRequest,
  summarizeModelResponse,
  getDiagnosticCatalog,
} = require('./clients');
const {
  s2,
  syncAccountModels,
  ScheduleState,
  managedAccounts,
  mainAccount,
  cmdRegister,
  relayReauthState,
} = require('./sub2api');
const { profileDirectory } = require('./login');
const { rosterIds } = require('./roster');
const { summarizeLimits, quotaNote, mergeQuotaNote } = require('./quota');
const { summarizeMembership } = require('./membership');
const { summarizeCredit, summarizeNodes, summarizeSpaceLedger } = require('./space-credit');
const windowKeeper = require('./window-keeper');

const REAUTH_WARN_INTERVAL_MS = 30 * 60 * 1000;

function quotaProbeCooldownMs(failure) {
  const sec = Number.isFinite(failure?.retry_after_sec) && failure.retry_after_sec > 0
    ? Math.min(Math.max(failure.retry_after_sec, 60), 3600)
    : 300;
  return sec * 1000;
}

function newAccountCtx(key) {
  return {
    key,
    keepalive: null,
    codex: { sm: null, reachable: false },
    sm: null,
    reachable: false,
    hold: false,
    inflight: 0,
    kimiInflight: 0,
    counters: {
      total: 0, ok: 0, err: 0, rejected: 0, injected: 0,
      sampling_retried: 0,
      cc_retried: 0,
      fallback: 0,
      models_filtered: 0,
      sanitized: {},
    },
    backoffUntil: 0,
    startedAt: Date.now(),
  };
}

function loadHostedAccount(mainCfg, name) {
  const dir = profileDirectory(configRoot(mainCfg), name);
  const cfgFile = path.join(dir, 'config.json');
  let raw;
  try { raw = JSON.parse(fs.readFileSync(cfgFile, 'utf8').replace(/^\uFEFF/, '')); }
  catch { throw new Error(`profile ${name} 的 config.json 缺失或不是有效 JSON`); }
  if (!isPlainObject(raw)) throw new Error(`profile ${name} 的配置必须是对象`);
  const cfg = deepMerge(deepMerge({}, DEFAULT_CONFIG), raw);
  cfg._config_path = cfgFile;
  cfg.backend = 'relay';
  cfg.keepalive.enabled = false;
  cfg.accounts = { hosted: [] };
  cfg.listen = { ...mainCfg.listen };
  cfg.sub2api.base_url = mainCfg.sub2api.base_url;
  cfg.sub2api.admin_api_key = mainCfg.sub2api.admin_api_key;
  if (mainCfg.sub2api.jwt) cfg.sub2api.jwt = mainCfg.sub2api.jwt;
  cfg.sub2api.public_base_url = mainCfg.sub2api.public_base_url;
  validateConfig(cfg);
  if (!cfg.bridge_secret.trim()) throw new Error(`profile ${name} 没有 bridge_secret`);
  if (!fs.existsSync(relaySettingPath(cfg))) throw new Error(`profile ${name} 尚未保存凭证（setting.json）`);
  if (cfg.sub2api.account_name === mainCfg.sub2api.account_name) throw new Error(`profile ${name} 的 sub2api 账号名与主账号相同`);
  return { key: name, cfg, ctx: newAccountCtx(name) };
}

class AccountHub {
  constructor(mainCfg, mainCtx) {
    this.mainCfg = mainCfg;
    this.mainCtx = mainCtx;
    mainCtx.key = 'main';
    mainCtx.hub = this;
    this.accounts = new Map([['main', { key: 'main', cfg: mainCfg, ctx: mainCtx }]]);
  }
  all() { return [...this.accounts.values()]; }
  get(key) { return this.accounts.get(key) || null; }
  get main() { return this.accounts.get('main'); }
  inflight() {
    let total = 0;
    for (const a of this.accounts.values()) total += a.ctx.inflight;
    return total;
  }
  find(presented) {
    if (!presented) return null;
    let found = null;
    for (const a of this.accounts.values()) {
      if (secretMatches(presented, a.cfg.bridge_secret)) found = a;
    }
    return found;
  }
  add(name) {
    if (this.accounts.has(name)) throw new Error(`账号 ${name} 已在托管中`);
    const acct = loadHostedAccount(this.mainCfg, name);
    for (const other of this.accounts.values()) {
      if (secretMatches(acct.cfg.bridge_secret, other.cfg.bridge_secret)) throw new Error(`profile ${name} 的 bridge_secret 与 ${other.key} 重复，无法区分`);
      if (acct.cfg.sub2api.account_name === other.cfg.sub2api.account_name) throw new Error(`profile ${name} 的 sub2api 账号名与 ${other.key} 重复`);
    }
    const main = this.mainCtx;
    acct.ctx.removed = false;
    Object.defineProperty(acct.ctx, 'shuttingDown', { get: () => Boolean(main.shuttingDown || acct.ctx.removed), enumerable: false });
    acct.ctx.hub = this;
    this.accounts.set(name, acct);
    return acct;
  }
  remove(name) {
    if (name === 'main') throw new Error('不能移除主账号');
    const acct = this.accounts.get(name);
    if (!acct) return null;
    acct.ctx.removed = true;
    this.accounts.delete(name);
    return acct;
  }
}

function getRelaySafe(cfg) {
  if (!usesRelayApi(cfg)) return null;
  try { return getRelay(cfg); } catch { return null; }
}

function accountSummary(acct) {
  const { cfg, ctx } = acct;
  const relay = getRelaySafe(cfg);
  return {
    key: acct.key,
    account_name: cfg.sub2api.account_name,
    group_ids: cfg.sub2api.group_ids,
    max_concurrency: cfg.forward.max_concurrency,
    kimi_max_concurrency: cfg.forward.kimi_max_concurrency,
    effective_concurrency: effectiveConcurrency(cfg),
    local_only: Boolean(cfg.local_only?.enabled),
    model_fallback: cfg.constraints.model_fallback,
    disabled_models: cfg.constraints.disabled_models,
    relay: cfg.backend === 'relay' && relay ? { ready: relay.ready, probe: relay.probe || null } : undefined,
    needs_reauth: relay && typeof relay.needsReauth === 'function' ? Boolean(relay.needsReauth()) : false,
    reauth_reason: relay && typeof relay.needsReauth === 'function' ? (relay.needsReauth()?.reason || null) : null,
    roster: ctx.roster ? { fetched_at: ctx.roster.fetched_at, version: ctx.roster.version, served: ctx.roster.served.length,
      withdrawn: ctx.roster.withdrawn.length, cli_min_versions: ctx.roster.cli_min_versions } : null,
    roster_error: ctx.roster_error || null,
    last_probe_failure: ctx.lastProbeFailure || null,
    probe_cooldown_sec_left: Math.max(0, Math.ceil(((ctx.probeCooldownUntil || 0) - Date.now()) / 1000)),
    quota: ctx.quota || { available: false, stale: true },
    space_credit: ctx.spaceCredit || { available: false, stale: true },
    membership: ctx.membership || { available: false, stale: true },
    sub2api: {
      managed: Boolean(ctx.sm),
      reachable: Boolean(ctx.reachable),
      schedulable: ctx.sm ? ctx.sm.desired : 'unmanaged',
      account_id: ctx.sm?.accountId || null,
    },
    sub2api_codex: ctx.codex?.sm ? { managed: true, reachable: Boolean(ctx.codex.reachable), schedulable: ctx.codex.sm.desired, account_id: ctx.codex.sm.accountId } : { managed: false },
    hold: Boolean(ctx.hold),
    healthy: Boolean(ctx.lastHealthy),
    inflight: ctx.inflight,
    kimi_inflight: ctx.kimiInflight || 0,
    backoff_sec_left: Math.max(0, Math.ceil(((ctx.backoffUntil || 0) - Date.now()) / 1000)),
    counters: ctx.counters,
    last_stream_error: ctx.lastStreamError || null,
    last_fallback: ctx.lastFallback || null,
    started_at: new Date(ctx.startedAt).toISOString(),
    history: (ctx.history || []).slice(-60),
    latency: latencySummary(ctx),
  };
}

async function refreshSpaceCredit(cfg, ctx, { force = false } = {}) {
  if (!usesRelayApi(cfg) || !cfg.quota.enabled || ctx.shuttingDown) return ctx.spaceCredit;
  if (getRelaySafe(cfg)?.needsReauth?.()) return ctx.spaceCredit;
  if (ctx.spaceCreditFlight) return ctx.spaceCreditFlight;
  if (!force && Date.now() < (ctx.nextSpaceCreditAt || 0)) return ctx.spaceCredit;
  ctx.nextSpaceCreditAt = Date.now() + effectiveInterval(cfg, 'quota') * 1000;
  const flight = (async () => {
    try {
      const seats = await fetchSpaceCredit(cfg, '/v2/machines/member-seats', { timeoutMs: 15000 });
      if (seats.status !== 200) throw Error(`member-seats HTTP ${seats.status}`);
      const nodes = summarizeNodes(JSON.parse(seats.body)).slice(0, 16);
      const credits = await Promise.all(nodes.map(async (s) => {
        try {
          const r = await fetchSpaceCredit(cfg, '/v2/machines/' + s.node_id + '/credit', { timeoutMs: 15000 });
          if (r.status !== 200) return { node_id: s.node_id, balance: null, error: `HTTP ${r.status}` };
          return summarizeCredit(JSON.parse(r.body));
        } catch (err) {
          return { node_id: s.node_id, balance: null, error: err.message };
        }
      }));
      const byNode = new Map(credits.map((c) => [c.node_id, c]));
      const rows = nodes.map((s) => ({ ...s, credit: byNode.get(s.node_id) || null }));
      ctx.spaceCredit = summarizeSpaceLedger(rows);
    } catch {
      ctx.spaceCredit = { ...(ctx.spaceCredit || {}), available: Boolean(ctx.spaceCredit?.available), stale: true, error: '空间额度查询失败' };
    }
    return ctx.spaceCredit;
  })();
  ctx.spaceCreditFlight = flight;
  try { return await flight; } finally { if (ctx.spaceCreditFlight === flight) ctx.spaceCreditFlight = null; }
}

async function refreshQuota(cfg, ctx, { force = false } = {}) {
  if (!usesRelayApi(cfg) || !cfg.quota.enabled || ctx.shuttingDown) return ctx.quota;
  if (getRelaySafe(cfg)?.needsReauth?.()) return ctx.quota;
  if (ctx.quotaFlight) return ctx.quotaFlight;
  if (!force && Date.now() < (ctx.nextQuotaAt || 0)) return ctx.quota;
  ctx.nextQuotaAt = Date.now() + effectiveInterval(cfg, 'quota') * 1000;
  const flight = (async () => {
    let snapshot;
    try {
      const res = await getRelay(cfg).request({ path: '/v1/limits', signal: AbortSignal.timeout(15000) });
      const raw = await readStreamText(res);
      if (res.statusCode !== 200) throw Error(`limits HTTP ${res.statusCode}`);
      snapshot = summarizeLimits(JSON.parse(raw));
      ctx.quota = { ...snapshot, stale: false };
    } catch {
      ctx.quota = { ...(ctx.quota || {}), stale: true, error: '额度查询失败，历史值可能过期' };
    }
    if (cfg.quota.sync_notes && ctx.sm && !ctx.shuttingDown) {
      const a = await s2.getAccount(cfg, ctx.sm.accountId);
      if (a?.name !== cfg.sub2api.account_name || a?.platform !== 'anthropic' || a?.type !== 'apikey') throw Error('额度同步账号不匹配');
      const notes = mergeQuotaNote(a.notes, quotaNote(snapshot || ctx.quota, {
        stale: ctx.quota.stale,
        membership: ctx.membership,
        spaceCredit: ctx.spaceCredit,
      }));
      if (notes !== a.notes && !ctx.shuttingDown) await s2.updateAccount(cfg, a.id, { notes });
    }
    return ctx.quota;
  })();
  ctx.quotaFlight = flight;
  try { return await flight; } finally { if (ctx.quotaFlight === flight) ctx.quotaFlight = null; }
}

async function refreshMembership(cfg, ctx, { force = false } = {}) {
  if (!usesRelayApi(cfg) || !cfg.membership.enabled || ctx.shuttingDown) return ctx.membership;
  if (getRelaySafe(cfg)?.needsReauth?.()) return ctx.membership;
  if (ctx.membershipFlight) return ctx.membershipFlight;
  if (!force && Date.now() < (ctx.nextMembershipAt || 0)) return ctx.membership;
  ctx.nextMembershipAt = Date.now() + effectiveInterval(cfg, 'membership') * 1000;
  const flight = (async () => {
    try { ctx.membership = summarizeMembership(await getRelay(cfg).profile({ signal: AbortSignal.timeout(15000) })); }
    catch { ctx.membership = { ...(ctx.membership || {}), available: Boolean(ctx.membership?.available), stale: true, error: '账号方案查询失败' }; }
    return ctx.membership;
  })();
  ctx.membershipFlight = flight;
  try { return await flight; } finally { if (ctx.membershipFlight === flight) ctx.membershipFlight = null; }
}

async function runWindowKeeper(cfg, ctx) {
  if (ctx.hub?.all().some((a) => a.ctx !== ctx && a.cfg.window_keeper.enabled && a.ctx.membership?.account_ref
    && a.ctx.membership.account_ref === ctx.membership?.account_ref)) {
    ctx.windowKeeperStatus = { reason: 'duplicate_identity' }; return ctx.windowKeeperStatus;
  }
  return windowKeeper.tick(cfg, ctx, {
    quota: async () => {
      const res = await getRelay(cfg).request({ path: '/v1/limits', signal: AbortSignal.timeout(15000) });
      const raw = await readStreamText(res);
      if (res.statusCode !== 200) throw Error('quota_unavailable');
      ctx.quota = { ...summarizeLimits(JSON.parse(raw)), stale: false }; return ctx.quota;
    },
    modelAllowed: async (model) => isModelAllowed(model, cfg) && (await getDiagnosticCatalog(diagnosticTarget(cfg))).includes(model),
    send: async (model) => {
      const response = await diagnosticRequest(diagnosticTarget(cfg), '/v1/messages', {
        model, max_tokens: 16, stream: true, messages: [{ role: 'user', content: 'hi' }],
      }, { timeoutMs: 30000 });
      const result = summarizeModelResponse(response);
      return { ok: result.ok, status: result.status };
    },
  });
}

async function registerHubAccount(acct, args) {
  const { ctx } = acct;
  if (ctx.registerFlight) return ctx.registerFlight;
  const flight = (async () => {
    const { cfg } = acct;
    const tag = `[${acct.key}]`;
    const codexAccount = managedAccounts(cfg).find((a) => a.key === 'codex');
    if (cfg.sub2api.openai_account?.enabled && !codexAccount && !ctx.codexWarned) {
      ctx.codexWarned = true;
      warn(`${tag} openai_account 需要 backend=relay（Responses 只在直连 relay 时可用），已跳过 Codex 账号。`);
    }
    if (!ctx.sm && !ctx.shuttingDown) {
      try {
        const reg = await cmdRegister(cfg, args, mainAccount(cfg), { tag: acct.key });
        if (ctx.shuttingDown) return;
        if (reg && reg.id && !ctx.sm) {
          ctx.sm = new ScheduleState(cfg, reg.id, `${tag} (id=${reg.id})`);
          ctx.reachable = Boolean(reg.reachable);
          log(`${tag} 调度状态机就绪 account_id=${reg.id}，desired=unknown（先探测，不预设）`);
          if (!ctx.reachable) {
            const dead = Boolean(relayReauthState(cfg));
            warn(dead
              ? `${tag} 账号因 Mirasim 登录失效保持暂停——请在控制台重新登录后自动恢复。`
              : `${tag} sub2api 够不着桥接器，账号将保持暂停——健康循环会定期重试 sync-upstream。`);
          }
        }
      } catch (err) {
        warn(`${tag} sub2api 注册失败：${err.message}`);
        warn(`${tag} 转发层照常工作，但账号不会自动进出池。修好后可单独跑 register。`);
      }
    }
    const latestCodex = managedAccounts(cfg).find((a) => a.key === 'codex');
    if (latestCodex && !ctx.codex?.sm && !ctx.shuttingDown) {
      try {
        const reg = await cmdRegister(cfg, args, latestCodex, { tag: `${acct.key}:codex` });
        if (ctx.shuttingDown || !cfg.sub2api.openai_account?.enabled) return;
        if (reg && reg.id && !ctx.codex?.sm) {
          ctx.codex ||= { sm: null, reachable: false };
          ctx.codex.sm = new ScheduleState(cfg, reg.id, `${tag} Codex (id=${reg.id})`);
          ctx.codex.reachable = Boolean(reg.reachable);
          log(`${tag} Codex 账号状态机就绪 account_id=${reg.id}（platform=openai）`);
        }
      } catch (err) {
        warn(`${tag} Codex 账号注册失败：${err.message}`);
      }
    }
  })();
  ctx.registerFlight = flight;
  try { return await flight; } finally { if (ctx.registerFlight === flight) ctx.registerFlight = null; }
}

async function accountHealthTick(acct, { tickCount = 0, withSub2api = false, args = { flags: {} }, recheckEvery = 10 } = {}) {
  const { cfg, ctx } = acct;
  const tag = `[${acct.key}]`;
  const codexAccount = managedAccounts(cfg).find((a) => a.key === 'codex');
  try {
    if (ctx.shuttingDown) return;
    if (withSub2api && (!ctx.sm || (codexAccount && !ctx.codex?.sm)) && recheckEvery > 0 && tickCount % recheckEvery === 0) {
      await registerHubAccount(acct, args);
      if (ctx.shuttingDown) return;
    }
    const t = resolveTarget(cfg, {
      preferPid: ctx.keepalive ? ctx.keepalive.pid : null, maxAgeMs: 0,
      strict: Boolean(ctx.keepalive),
    });
    const relayClient = t?.relay || getRelaySafe(cfg);
    if (relayClient && ctx.lastRelayEpoch !== undefined && ctx.lastRelayEpoch !== relayClient.epoch) {
      ctx.probeCooldownUntil = 0;
      ctx.reauthWarnedAt = 0;
      ctx.lastProbeFailure = null;
    }
    if (relayClient) ctx.lastRelayEpoch = relayClient.epoch;

    let forwardOk = false;
    const recentOk = usesRelayApi(cfg) && Date.now() - (ctx.lastUpstreamOkAt || 0) < cfg.health.interval_sec * 1000;
    const lastActivity = Math.max(ctx.lastUpstreamOkAt || 0, ctx.lastUpstreamAt || 0, ctx.lastProbeAt || 0);
    const quiet = Boolean(cfg.local_only?.enabled && cfg.local_only.idle_probe)
      && ctx.lastKnownForwardOk === true
      && lastActivity > 0
      && Date.now() - lastActivity < cfg.local_only.idle_liveness_sec * 1000;

    let reauthBlocked = Boolean(relayClient?.needsReauth?.());
    if (reauthBlocked && relayClient.checkCredentialReload?.()) {
      reauthBlocked = Boolean(relayClient.needsReauth?.());
      if (!reauthBlocked) {
        ctx.probeCooldownUntil = 0;
        ctx.reauthWarnedAt = 0;
        ctx.lastProbeFailure = null;
        ctx.lastRelayEpoch = relayClient.epoch;
        log(`${tag} 检测到新凭证文件，已重新启用健康探测`);
      }
    }

    if (reauthBlocked) {
      forwardOk = false;
      ctx.lastKnownForwardOk = false;
      ctx.counters.reauth_probe_skipped = (ctx.counters.reauth_probe_skipped || 0) + 1;
      if (!ctx.reauthWarnedAt || Date.now() - ctx.reauthWarnedAt >= REAUTH_WARN_INTERVAL_MS) {
        ctx.reauthWarnedAt = Date.now();
        const reason = relayClient.needsReauth()?.reason || 'refresh_rejected';
        warn(`${tag} 登录已失效（${reason}），已暂停自动探测，请在控制台重新登录或更新凭证`);
      }
    } else if (recentOk) {
      forwardOk = true;
      ctx.lastKnownForwardOk = true;
      ctx.probeCooldownUntil = 0;
      ctx.lastProbeFailure = null;
    } else if (cfg.backoff?.enabled && ctx.probeCooldownUntil && Date.now() < ctx.probeCooldownUntil) {
      forwardOk = false;
      ctx.lastKnownForwardOk = false;
      ctx.counters.probe_cooldown_skipped = (ctx.counters.probe_cooldown_skipped || 0) + 1;
      if (ctx.lastProbeFailure?.kind === 'quota') await fetchRoster(cfg, ctx);
    } else if (quiet) {
      forwardOk = ctx.lastKnownForwardOk;
      ctx.counters.idle_probe_skipped = (ctx.counters.idle_probe_skipped || 0) + 1;
    } else if (t) {
      const probe = await probeUpstream(t, '/v1/models', cfg);
      ctx.lastProbeAt = Date.now();
      forwardOk = probe.status === 200 && probe.modelCount > 0;
      ctx.lastKnownForwardOk = forwardOk;
      if (forwardOk) {
        ctx.lastProbeFailure = null;
        ctx.probeCooldownUntil = 0;
        ctx.quotaWarnedAt = 0;
        ctx.reauthWarnedAt = 0;
      } else if (probe.failure) {
        ctx.lastProbeFailure = probe.failure;
        if (probe.failure.kind === 'quota') {
          if (cfg.backoff?.enabled) {
            const waitMs = quotaProbeCooldownMs(probe.failure);
            ctx.probeCooldownUntil = Date.now() + waitMs;
            warn(`${tag} 健康探测失败 HTTP ${probe.failure.status} ${probe.failure.detail || probe.failure.kind}`
              + (probe.failure.retry_after_sec ? `，上游要求 ${probe.failure.retry_after_sec}s 后重试` : '')
              + `（已进入探测冷却 ${Math.round(waitMs / 1000)}s，期间不再每轮探测）`);
          } else {
            ctx.probeCooldownUntil = 0;
            if (!ctx.quotaWarnedAt || Date.now() - ctx.quotaWarnedAt >= 10 * 60 * 1000) {
              ctx.quotaWarnedAt = Date.now();
              warn(`${tag} 健康探测失败 HTTP ${probe.failure.status} ${probe.failure.detail || probe.failure.kind}（本地冷却已关闭，按常规间隔继续探测）`);
            }
          }
          const roster = await fetchRoster(cfg, ctx);
          if (roster) {
            ctx.counters.roster_fallback = (ctx.counters.roster_fallback || 0) + 1;
            if (cfg.backoff?.enabled || ctx.counters.roster_fallback === 1) {
              log(`${tag} 个人/共享额度耗尽，改用 /v1/model-roster 确认可达（${rosterIds(roster).length} 个可路由模型）`);
            }
          }
        } else {
          warn(`${tag} 健康探测失败 HTTP ${probe.failure.status} ${probe.failure.detail || probe.failure.kind}`
            + (probe.failure.retry_after_sec ? `，上游要求 ${probe.failure.retry_after_sec}s 后重试` : ''));
        }
      } else {
        ctx.lastProbeFailure = null;
        if (relayClient?.needsReauth?.()) {
          reauthBlocked = true;
          ctx.reauthWarnedAt = Date.now();
          warn(`${tag} 健康探测失败：${probe.error || '登录已失效'}（已暂停自动探测，直到重新登录或更新凭证）`);
        } else {
          warn(`${tag} 健康探测失败 HTTP ${probe.status} ${probe.error || ''}`);
        }
      }
      if (ctx.keepalive && t.is_keepalive && [401, 403].includes(probe.status)) ctx.keepalive.noteUpstreamAuthFail();
    } else {
      warn(`${tag} 健康探测：没有可用的 agent 会话`);
    }

    if (ctx.shuttingDown) return;
    const canSyncModels = forwardOk || Boolean(ctx.lastProbeFailure?.kind === 'quota' && ctx.roster && rosterIds(ctx.roster).length > 0);
    if (!cfg.sub2api.sync_models) {
      if (ctx.sm && !reauthBlocked) ctx.reachable = true;
      if (ctx.codex?.sm && !reauthBlocked) ctx.codex.reachable = true;
    } else {
      if (ctx.sm && canSyncModels && (!ctx.reachable || (recheckEvery > 0 && tickCount % recheckEvery === 0))) {
        try {
          const synced = await syncAccountModels(cfg, ctx.sm.accountId, {
            beforeWrite: () => ctx.sm.pause('更新上游模型映射'),
          });
          const list = synced.models;
          if (list.length && !ctx.reachable) log(`${tag} 反向可达性恢复：sub2api 已能打通桥接器（模型 ${list.length} 个）`);
          ctx.reachable = list.length > 0;
        } catch (err) {
          ctx.reachable = false;
          log(`${tag} 反向可达性仍未通过：${err.message}`);
        }
      }

      const liveCodexAccount = managedAccounts(cfg).find((a) => a.key === 'codex');
      if (liveCodexAccount && ctx.codex?.sm && canSyncModels && (!ctx.codex.reachable || (recheckEvery > 0 && tickCount % recheckEvery === 0))) {
        const codex = ctx.codex;
        try {
          const synced = await syncAccountModels(cfg, codex.sm.accountId, {
            account: liveCodexAccount, beforeWrite: () => codex.sm.pause('更新 Codex 模型映射'),
          });
          if (ctx.codex === codex) codex.reachable = synced.models.length > 0;
        } catch (err) {
          if (ctx.codex === codex) codex.reachable = false;
          log(`${tag} Codex 账号反向可达性未通过：${err.message}`);
        }
      }
    }

    if (ctx.shuttingDown) return;
    if (!reauthBlocked && !relayClient?.needsReauth?.()) {
      await Promise.all([
        refreshMembership(cfg, ctx),
        refreshSpaceCredit(cfg, ctx),
      ]);
      try { await refreshQuota(cfg, ctx); } catch (err) { warn(`${tag} 额度备注同步失败：${err.message}`); }
    }
    if (cfg.window_keeper.enabled && !ctx.shuttingDown) {
      try { await runWindowKeeper(cfg, ctx); } catch (err) { warn(`${tag} 自动窗口任务异常：${err.message}`); }
    }
    if (ctx.shuttingDown) return;
    const base = forwardOk && Date.now() >= ctx.backoffUntil && !ctx.hold;
    const healthy = base && ctx.reachable && (!ctx.keepalive || ctx.keepalive.ready);
    ctx.lastHealthy = healthy;
    if (ctx.sm && !ctx.shuttingDown) await ctx.sm.onProbe(healthy);
    const liveCodex = ctx.codex;
    if (liveCodex?.sm && !ctx.shuttingDown) await liveCodex.sm.onProbe(base && liveCodex.reachable);
  } catch (err) {
    warn(`${tag} 健康循环异常：${err.message}`);
    ctx.lastHealthy = false;
    if (ctx.sm && !ctx.shuttingDown) await ctx.sm.onProbe(false);
    if (ctx.codex?.sm && !ctx.shuttingDown) await ctx.codex.sm.onProbe(false);
  }
}

module.exports = {
  REAUTH_WARN_INTERVAL_MS,
  quotaProbeCooldownMs,
  newAccountCtx,
  loadHostedAccount,
  AccountHub,
  accountSummary,
  registerHubAccount,
  accountHealthTick,
  refreshSpaceCredit,
  refreshQuota,
  refreshMembership,
  runWindowKeeper,
};
