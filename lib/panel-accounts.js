'use strict';

const windowKeeper = require('./window-keeper');
const { storeFor: usageStoreFor } = require('./usage');
const { catalogIds } = require('./panel-models');

function registerAccountHandlers(env) {
  const { cfg, ctx, b, pick, summary, persist, listGroups, syncSub2Concurrency, connectionChecks, PROFILE_RE, denied } = env;
  let hosting = false;

  return {
    async status(data) {
      const a = pick(data);
      return {
        version: b.VERSION || null, account: a.key,
        membership: a.ctx.membership || { available: false, stale: true },
        quota: a.ctx.quota || { available: false, stale: true },
        space_credit: a.ctx.spaceCredit || { available: false, stale: true },
        probe_cooldown_sec_left: Math.max(0, Math.ceil(((a.ctx.probeCooldownUntil || 0) - Date.now()) / 1000)),
        schedulable: a.ctx.sm?.desired || 'unmanaged',
        reachable: Boolean(a.ctx.reachable), hold: Boolean(a.ctx.hold),
        inflight: a.ctx.inflight, kimi_inflight: a.ctx.kimiInflight || 0,
        uptime_sec: Math.round((Date.now() - ctx.startedAt) / 1000),
        sub2api: { managed: Boolean(a.ctx.sm), reachable: Boolean(a.ctx.reachable), schedulable: a.ctx.sm?.desired || 'unmanaged', account_id: a.ctx.sm?.accountId || null },
        sub2api_codex: a.ctx.codex?.sm ? { managed: true, reachable: Boolean(a.ctx.codex.reachable), schedulable: a.ctx.codex.sm.desired } : { managed: false },
        counters: a.ctx.counters, last_stream_error: a.ctx.lastStreamError || null,
        last_fallback: a.ctx.lastFallback || null, last_gpt_request: a.ctx.lastGptRequest || null,
        model_fallback: a.cfg.constraints.model_fallback,
        backoff_sec_left: Math.max(0, Math.ceil(((a.ctx.backoffUntil || 0) - Date.now()) / 1000)),
        last_upstream_ok_at: a.ctx.lastUpstreamOkAt ? new Date(a.ctx.lastUpstreamOkAt).toISOString() : null,
        history: (a.ctx.history || []).slice(-60), latency: b.latencySummary ? b.latencySummary(a.ctx) : {},
        hosting: Boolean(ctx.hub), accounts: ctx.hub ? ctx.hub.all().map(summary) : [summary({ key: 'main', cfg, ctx })],
      };
    },

    async logs(data) {
      return { lines: b.recentLogs ? b.recentLogs(data.limit) : [] };
    },

    async usage(data) {
      const a = pick(data);
      return { account: a.key, ...await usageStoreFor(a.cfg, a.ctx).query({ days: data.days, model: data.model }) };
    },

    async 'usage/pricing'(data) {
      const a = pick(data);
      return await usageStoreFor(a.cfg, a.ctx).setPrice(data.model, data.rates);
    },

    async accounts() {
      return ctx.hub ? ctx.hub.all().map(summary) : [summary({ key: 'main', cfg, ctx })];
    },

    async 'membership/refresh'(data) {
      const a = pick(data);
      return await b.refreshMembership(a.cfg, a.ctx, { force: true }) || { available: false, stale: true };
    },

    async 'window-keeper'(data) {
      const a = pick(data);
      if (data.enabled === undefined) return { ...windowKeeper.summarize(a.cfg, a.ctx.windowKeeperStatus), running: Boolean(a.ctx.windowKeeperBusy || a.ctx.windowKeeperManualFlight) };
      if (typeof data.enabled !== 'boolean' || Object.keys(data).some((k) => !['account', 'enabled', 'model', 'windows', 'max_per_day'].includes(k))) throw denied('窗口任务参数无效');
      const preview = {
        ...(a.cfg.window_keeper || {}),
        enabled: data.enabled,
        model: data.model === undefined ? a.cfg.window_keeper.model : data.model,
        windows: data.windows === undefined ? a.cfg.window_keeper.windows : data.windows,
        max_per_day: data.max_per_day === undefined ? a.cfg.window_keeper.max_per_day : data.max_per_day,
      };
      windowKeeper.validateConfig({ ...preview, enabled: false });
      let membershipRef = null;
      if (data.enabled) {
        if (a.cfg.backend !== 'relay' || !a.cfg.quota.enabled || !a.cfg.membership.enabled) throw denied('请先启用额度和会员查询');
        if (!b.isModelAllowed(preview.model, a.cfg) || !(await catalogIds(b, a.cfg, denied)).includes(preview.model)) throw denied('请选择当前账号目录中已启用的模型');
        const membership = await b.refreshMembership(a.cfg, a.ctx, { force: true });
        if (!membership?.available || membership.stale || membership.status === 'expired') throw denied('会员状态不可用或已到期');
        if (!membership.account_ref) throw denied('会员身份尚未确认，暂不能开启自动窗口');
        if (ctx.hub?.all().some((other) => other.key !== a.key && other.cfg.window_keeper.enabled && other.ctx.membership?.account_ref === membership.account_ref)) throw denied('同一 Mira 身份已有自动窗口任务，请先停用另一份任务');
        membershipRef = membership.account_ref;
      }
      await persist(a, (latest) => {
        const cur = latest.window_keeper || {};
        const next = {
          ...cur,
          enabled: data.enabled,
          model: data.model === undefined ? cur.model : data.model,
          windows: data.windows === undefined ? cur.windows : data.windows,
          max_per_day: data.max_per_day === undefined ? cur.max_per_day : data.max_per_day,
        };
        if (next.enabled) {
          if (!b.isModelAllowed(next.model, latest)) throw denied('请选择当前账号目录中已启用的模型');
          if (ctx.hub?.all().some((other) => other.key !== a.key && other.cfg.window_keeper.enabled && other.ctx.membership?.account_ref === membershipRef)) throw denied('同一 Mira 身份已有自动窗口任务，请先停用另一份任务');
          next.state_id = windowKeeper.initialize(latest, membershipRef);
        }
        windowKeeper.validateConfig(next);
        return { window_keeper: next };
      });
      a.ctx.nextWindowCheckAt = 0;
      return windowKeeper.summarize(a.cfg, a.ctx.windowKeeperStatus);
    },

    async 'window-keeper/check'(data) {
      const a = pick(data);
      if (!a.cfg.window_keeper.enabled) return { ...windowKeeper.summarize(a.cfg, a.ctx.windowKeeperStatus), accepted: false };
      if (!a.ctx.windowKeeperManualFlight) {
        a.ctx.windowKeeperStatus = { reason: 'checking' };
        a.ctx.windowKeeperManualFlight = (async () => {
          await b.refreshMembership(a.cfg, a.ctx);
          await b.refreshQuota(a.cfg, a.ctx, { force: true });
          await b.runWindowKeeper(a.cfg, a.ctx);
        })().catch(() => { a.ctx.windowKeeperStatus = { reason: 'state_or_probe_error' }; }).finally(() => { a.ctx.windowKeeperManualFlight = null; });
      }
      return { ...windowKeeper.summarize(a.cfg, a.ctx.windowKeeperStatus), accepted: true };
    },

    async 'account/access'(data) {
      const a = pick(data);
      if (data.reveal !== true) throw denied('请点击查看或复制密钥');
      return { account: a.key, account_name: a.cfg.sub2api.account_name, base_url: b.bridgeBaseUrl(a.cfg), api_key: a.cfg.bridge_secret };
    },

    async 'account/check'(data) {
      const a = pick(data), prior = connectionChecks.get(a.key);
      if (prior && prior.cfg === a.cfg && (prior.pending || Date.now() - prior.at < 10000)) return prior.promise;
      if ([...connectionChecks.values()].filter((c) => c.pending).length >= 2) throw denied('已有两个账号正在检测，请稍后重试');
      const entry = { at: Date.now(), pending: true, cfg: a.cfg };
      entry.promise = (async () => {
        const started = Date.now();
        let forward;
        // An explicit operator check should bypass any cached probe cooldown.
        a.ctx.probeCooldownUntil = 0;
        try {
          // Exercise the real bridge listener and this account's routing key,
          // not a direct relay request which bypasses authentication/routing.
          const r = await b.diagnosticRequest(b.diagnosticTarget(a.cfg), '/v1/models', undefined, { timeoutMs: 8000 });
          const count = r.status === 200 ? b.catalogRows(JSON.parse(r.raw)).length : 0;
          if (r.status === 200) a.ctx.lastProbeFailure = null;
          forward = {
            ok: r.status === 200, status: r.status, model_count: count, elapsed_ms: r.elapsed_ms,
            message: r.status === 200 ? '经桥接器读取上游目录成功' : '桥接器或上游暂不可用，请查看运行日志',
          };
          if (r.status !== 200) {
            // The bridge answers 429 with the relay's body: name the actual cause
            // (shared quota vs. rate limit) instead of "upstream unavailable".
            let failure = null;
            try { failure = b.classifyUpstreamFailure(r.status, r.headers || {}, r.raw); } catch {}
            if (failure) {
              forward.failure = failure;
              forward.message = failure.kind === 'quota'
                ? `上游共享额度已用尽${failure.retry_after_sec ? `，${Math.round(failure.retry_after_sec / 60)} 分钟后可重试` : ''}；账号与凭证正常`
                : failure.kind === 'rate_limit' ? '上游限流中，请稍后重试'
                : failure.kind === 'auth' ? '上游拒绝凭证，可能需要重新登录'
                : failure.kind === 'server' ? '上游服务异常，请稍后重试' : forward.message;
            }
          }
        } catch {
          forward = { ok: false, elapsed_ms: Date.now() - started, message: '桥接器连接失败、超时或目录格式异常' };
        }
        let reverse = { ok: null, checked: false, message: '账号尚未注册到 sub2，未测试反向连接' };
        if (a.ctx.sm?.accountId) {
          try {
            // Read upstream catalog through sub2. Do not rewrite mappings, resume
            // paused accounts, or send an inference request during a connection check.
            const catalog = b.catalogRows(await b.s2.syncModels(a.cfg, a.ctx.sm.accountId));
            reverse = { ok: true, checked: true, model_count: catalog.length, message: 'sub2 → 此账号桥接器已连通' };
          } catch {
            reverse = { ok: false, checked: true, message: 'sub2 无法读取此账号目录，请检查注册地址、密钥和网络' };
          }
        }
        entry.result = { account: a.key, checked_at: new Date().toISOString(), ok: forward.ok && reverse.ok !== false, bridge: forward, sub2api: reverse };
        return entry.result;
      })().finally(() => { entry.pending = false; entry.at = Date.now(); });
      connectionChecks.set(a.key, entry);
      return entry.promise;
    },

    async 'account/check/status'(data) {
      const a = pick(data), entry = connectionChecks.get(a.key);
      if (!entry || entry.cfg !== a.cfg) return { account: a.key, running: false, result: null };
      return { account: a.key, running: entry.pending, result: entry.result || null };
    },

    async summary(data) {
      const { cfg: c } = pick(data);
      return {
        account_name: c.sub2api.account_name, group_ids: c.sub2api.group_ids,
        replay_buffer_mb: c.forward.replay_buffer_mb,
        public_base_url: c.sub2api.public_base_url, max_concurrency: c.forward.max_concurrency,
        kimi_max_concurrency: c.forward.kimi_max_concurrency, model_fallback: c.constraints.model_fallback,
        kimi_default_effort: c.constraints.kimi_default_effort, gpt_default_effort: c.constraints.gpt_default_effort,
        disabled_models: c.constraints.disabled_models, hosted: ctx.hub ? ctx.hub.all().filter((a) => a.key !== 'main').map((a) => a.key) : [],
      };
    },

    async 'account/host'(data) {
      if (!ctx.hub || !ctx.hub.registerAccount) throw denied('当前进程不支持托管（需 serve 且 backend=relay）');
      if (typeof data.profile !== 'string' || !PROFILE_RE.test(data.profile) || data.profile === 'main') throw denied('profile 名称无效');
      const existing = ctx.hub.get(data.profile);
      if (existing && cfg.accounts.hosted.includes(data.profile)) {
        return { hosted: true, profile: data.profile, account_name: existing.cfg.sub2api.account_name, registered: Boolean(existing.ctx.sm), reachable: Boolean(existing.ctx.reachable) };
      }
      if (hosting) throw denied('正在托管另一个账号，请稍候');
      hosting = true;
      try {
        const acct = ctx.hub.add(data.profile); // 校验凭证/密钥/账号名唯一性
        try {
          await persist({ key: 'main', cfg, ctx }, (latest) => ({
            accounts: { ...(latest.accounts || {}), hosted: [...new Set([...(latest.accounts?.hosted || []), data.profile])] },
          }));
        } catch (err) { ctx.hub.remove(data.profile); throw err; }
        // 注册通常几秒；超过 40 秒就先返回，健康循环会继续补注册
        let done = false;
        const registering = ctx.hub.registerAccount(acct).then(() => { done = true; }).catch(() => {});
        let registrationTimer;
        try { await Promise.race([registering, new Promise((r) => { registrationTimer = setTimeout(r, 40000); registrationTimer.unref?.(); })]); }
        finally { clearTimeout(registrationTimer); }
        return { hosted: true, profile: data.profile, account_name: acct.cfg.sub2api.account_name, registered: done && Boolean(acct.ctx.sm), reachable: Boolean(acct.ctx.reachable) };
      } finally { hosting = false; }
    },

    async 'account/unhost'(data) {
      if (!ctx.hub) throw denied('当前进程不支持托管');
      if (typeof data.profile !== 'string' || !PROFILE_RE.test(data.profile) || data.profile === 'main') throw denied('profile 名称无效');
      if (hosting) throw denied('正在托管另一个账号，请稍候');
      const acct = ctx.hub.get(data.profile);
      if (!acct) throw denied('该账号未托管');
      hosting = true;
      try {
        acct.ctx.hold = true;
        const pauses = [acct.ctx.sm, acct.ctx.codex?.sm].filter(Boolean).map((sm) => sm.pause('移出托管'));
        const results = await Promise.all(pauses.map((p) => p.then((ok) => ok, () => false)));
        await persist({ key: 'main', cfg, ctx }, (latest) => ({
          accounts: { ...(latest.accounts || {}), hosted: (latest.accounts?.hosted || []).filter((n) => n !== data.profile) },
        }));
        ctx.hub.remove(data.profile);
        connectionChecks.delete(data.profile);
        return { hosted: false, profile: data.profile, paused: results.every(Boolean), note: 'sub2api 账号保留为暂停态，凭证文件未删除' };
      } finally { hosting = false; }
    },

    async 'account/pause'(data) {
      const a = pick(data);
      a.ctx.hold = true;
      const results = await Promise.all([a.ctx.sm, a.ctx.codex?.sm].filter(Boolean).map((sm) => sm.pause('网页手动暂停').then((ok) => ok, () => false)));
      return { account: a.key, hold: true, paused: results.every(Boolean), managed: Boolean(a.ctx.sm) };
    },

    async 'account/resume'(data) {
      const a = pick(data);
      a.ctx.hold = false;
      return { account: a.key, hold: false, note: '健康检查连续通过后自动恢复调度（通常 1-2 分钟）' };
    },

    async groups() {
      return listGroups();
    },

    async codex(data) {
      // 读/写当前账号的 Codex 专用账号（platform=openai，原样转发 /v1/responses）
      const a = pick(data);
      const state = () => {
        const o = a.cfg.sub2api.openai_account || { enabled: false, account_name: '', group_ids: [] };
        return {
          account: a.key, enabled: Boolean(o.enabled), account_name: o.account_name || `${a.cfg.sub2api.account_name}-codex`,
          custom_name: o.account_name || '', group_ids: o.group_ids || [],
          sub2api_codex: a.ctx.codex?.sm ? { managed: true, reachable: Boolean(a.ctx.codex.reachable), schedulable: a.ctx.codex.sm.desired, account_id: a.ctx.codex.sm.accountId } : { managed: false },
        };
      };
      if (data.enabled === undefined) return state();
      if (typeof data.enabled !== 'boolean') throw denied('enabled 必须是布尔值');
      const explicitGroupId = (data.group_id !== undefined && data.group_id !== null && data.group_id !== 0) ? data.group_id : null;
      if (explicitGroupId !== null && (!Number.isInteger(explicitGroupId) || explicitGroupId < 1)) throw denied('分组 ID 必须是正整数');
      if (data.account_name !== undefined) {
        if (data.account_name !== '' && (typeof data.account_name !== 'string' || !/^[\p{L}\p{N} _.@-]{1,64}$/u.test(data.account_name))) throw denied('账号名最多 64 个字符，只能包含文字、数字、空格和 _.@-');
        if ((data.account_name || `${a.cfg.sub2api.account_name}-codex`) === a.cfg.sub2api.account_name) throw denied('Codex 账号名不能与主账号相同');
      }
      let groups = null;
      if (data.enabled) {
        const previewGroupId = explicitGroupId ?? a.cfg.sub2api.openai_account?.group_ids?.[0];
        if (!previewGroupId) throw denied('请选择一个 openai 平台分组');
        groups = await listGroups();
        const group = groups.find((g) => g.id === previewGroupId);
        if (!group) throw denied('分组不存在，请刷新分组列表');
        if (!['openai', 'composite'].includes(group.platform)) throw denied('Codex 账号必须放在 openai 或 composite 分组；anthropic 分组会把 Responses 转成 Messages，Codex 的审批/工具参数会丢失');
      }
      await persist(a, (latest) => {
        const current = latest.sub2api?.openai_account || { enabled: false, account_name: '', group_ids: [] };
        const groupIds = explicitGroupId !== null ? [explicitGroupId] : (current.group_ids || []);
        if (data.enabled) {
          if (!groupIds.length) throw denied('请选择一个 openai 平台分组');
          const group = groups.find((g) => g.id === groupIds[0]);
          if (!group) throw denied('分组不存在，请刷新分组列表');
          if (!['openai', 'composite'].includes(group.platform)) throw denied('Codex 账号必须放在 openai 或 composite 分组；anthropic 分组会把 Responses 转成 Messages，Codex 的审批/工具参数会丢失');
        }
        const name = data.account_name !== undefined ? data.account_name : (current.account_name || '');
        if ((name || `${latest.sub2api.account_name}-codex`) === latest.sub2api.account_name) throw denied('Codex 账号名不能与主账号相同');
        return { sub2api: { openai_account: { enabled: data.enabled, account_name: name, group_ids: groupIds } } };
      });
      if (!data.enabled && a.ctx.codex?.sm) {
        const sm = a.ctx.codex.sm;
        a.ctx.codex = { sm: null, reachable: false };
        await sm.pause('网页关闭 Codex 账号').catch(() => false);
      }
      let registered = false;
      if (data.enabled && !a.ctx.codex?.sm && ctx.hub?.registerAccount) {
        let regTimer;
        try {
          await Promise.race([
            ctx.hub.registerAccount(a).then(() => { registered = true; }).catch(() => {}),
            new Promise((r) => { regTimer = setTimeout(r, 40000); regTimer.unref?.(); }),
          ]);
        } finally { clearTimeout(regTimer); }
      }
      return { ...state(), saved: true, registered };
    },

    async settings(data) {
      const a = pick(data);
      // Conservative ceiling: high concurrency on one Mira account is the main automated-abuse signal.
      const read = (v, name) => { if (!Number.isInteger(v) || v < 1 || v > 16) throw denied(name + '必须是 1-16 的整数'); return v; };
      let applied;
      await persist(a, (latest) => {
        // Omitted fields keep the account's current value, so a batch edit can change one setting across many accounts.
        const max = data.max_concurrency === undefined ? latest.forward.max_concurrency : read(data.max_concurrency, '总并发');
        const kimi = data.kimi_max_concurrency === undefined ? Math.min(latest.forward.kimi_max_concurrency, max) : read(data.kimi_max_concurrency, 'Kimi 并发');
        if (kimi > max) throw denied('Kimi 并发不能超过总并发');
        const replay = data.replay_buffer_mb === undefined ? latest.forward.replay_buffer_mb : data.replay_buffer_mb;
        if (!Number.isInteger(replay) || replay < 1 || replay > 1024) throw denied('请求体上限必须是 1-1024 MB 的整数');
        const fallback = data.model_fallback === undefined ? latest.constraints.model_fallback : data.model_fallback;
        if (!['observe', 'forbid'].includes(fallback)) throw denied('模型替换策略只能是 observe 或 forbid');
        const effort = data.kimi_default_effort === undefined ? latest.constraints.kimi_default_effort : data.kimi_default_effort;
        if (!['', 'low', 'high', 'max'].includes(effort)) throw denied('Kimi 推理档只能是 空、low、high 或 max');
        const gptEffort = data.gpt_default_effort === undefined ? latest.constraints.gpt_default_effort : data.gpt_default_effort;
        if (!['', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(gptEffort)) throw denied('GPT 默认推理档只能是 空、low、medium、high、xhigh、max 或 ultra');
        applied = { max, kimi, replay, fallback, effort, gptEffort };
        return {
          forward: { max_concurrency: max, kimi_max_concurrency: kimi, replay_buffer_mb: replay },
          constraints: { model_fallback: fallback, kimi_default_effort: effort, gpt_default_effort: gptEffort },
        };
      });
      // sub2api 按注册时声明的并发真的会并发发请求；不同步，页面上的新值就只是本地闸门。
      const synced = await syncSub2Concurrency(a);
      return {
        saved: true, account: a.key, max_concurrency: applied.max, kimi_max_concurrency: applied.kimi,
        replay_buffer_mb: applied.replay, model_fallback: applied.fallback, kimi_default_effort: applied.effort,
        gpt_default_effort: applied.gptEffort,
        ...(synced ? { sub2api_concurrency: synced } : {}),
      };
    },
  };
}

module.exports = { registerAccountHandlers };
