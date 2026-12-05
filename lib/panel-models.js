'use strict';

const { readText } = require('./relay');

const MODEL_ID_RE = /^[A-Za-z0-9][\w./:-]{0,180}(?:\[1m\])?$/i;

function isValidModelId(id) {
  return typeof id === 'string' && MODEL_ID_RE.test(id) && !id.includes('..');
}

function extractCatalogIds(b, raw, denied) {
  let rows;
  try { rows = b.catalogRows(raw); } catch { throw denied('上游模型目录格式无法识别'); }
  return [...new Set(rows.map((m) => (typeof m === 'string' ? m : m?.id)).filter((id) => typeof id === 'string' && id.length <= 256))];
}

async function catalogIds(b, cfg, denied) {
  const response = await b.getRelay(cfg).request({ path: '/v1/models', signal: AbortSignal.timeout(15000) });
  const text = await readText(response);
  if (response.statusCode !== 200) throw denied('上游模型目录暂不可用');
  let parsed;
  try { parsed = JSON.parse(text); } catch { throw denied('上游模型目录格式无法识别'); }
  return extractCatalogIds(b, parsed, denied);
}

/**
 * /v1/models is refused (HTTP 429 credit_exhausted_shared) whenever the account's
 * shared pool is spent, while /v1/model-roster keeps answering. Try the live
 * catalog first; fall back to the roster's routed ids so the model page keeps
 * working during quota exhaustion instead of failing outright.
 * The roster is TTL-cached, so opening the page costs at most one extra request
 * per 10 minutes, and it also carries effort/context/pricing facts per model.
 */
async function catalogRowsFor(b, acct, denied, redactError = null) {
  const fetchRoster = typeof b.fetchRoster === 'function' ? b.fetchRoster : null;
  const cachedRoster = () => (fetchRoster ? fetchRoster(acct.cfg, acct.ctx || {}).catch(() => acct.ctx?.roster || null) : acct.ctx?.roster || null);
  if (acct.cfg.backend === 'space' && typeof b.getSpaceGateway === 'function') {
    const [roster, spaceCatalog] = await Promise.allSettled([
      cachedRoster(),
      b.getSpaceGateway(acct.cfg).getCatalog().then((raw) => extractCatalogIds(b, raw, denied)),
    ]);
    if (spaceCatalog.status === 'fulfilled' && spaceCatalog.value.length) {
      return { ids: spaceCatalog.value, source: 'space', roster: roster.status === 'fulfilled' ? roster.value : null };
    }
    const fresh = fetchRoster ? await fetchRoster(acct.cfg, acct.ctx || {}, { force: true }).catch(() => null) : null;
    const ids = fresh && b.rosterIds ? b.rosterIds(fresh) : [];
    if (ids.length) return { ids, source: 'roster', roster: fresh };
    if (spaceCatalog.status === 'fulfilled') return { ids: [], source: 'space', roster: roster.status === 'fulfilled' ? roster.value : null };
    const safeReason = typeof redactError === 'function'
      ? redactError(spaceCatalog.reason, '空间模型目录暂不可用')
      : '空间模型目录暂不可用';
    throw denied(safeReason);
  }
  if (acct.cfg.backend === 'session' && typeof b.resolveTarget === 'function' && typeof b.probeUpstream === 'function') {
    const target = b.resolveTarget(acct.cfg, { preferPid: acct.ctx?.keepalive?.pid || null, strict: Boolean(acct.ctx?.keepalive) });
    if (!target) throw denied('本地会话未就绪，无法读取模型目录');
    const probe = await b.probeUpstream(target, '/v1/models', acct.cfg);
    if (probe.status !== 200) throw denied('上游模型目录暂不可用');
    let parsed;
    try { parsed = JSON.parse(probe.body); } catch { throw denied('上游模型目录格式无法识别'); }
    return { ids: extractCatalogIds(b, parsed, denied), source: 'models', roster: null };
  }
  // Run both: the catalog is authoritative for what exists, the roster says which
  // of those ids are routable and what effort/context each accepts. The roster is
  // TTL-cached, so this normally costs no extra relay request.
  const [roster, catalog] = await Promise.allSettled([cachedRoster(), catalogIds(b, acct.cfg, denied)]);
  if (catalog.status === 'fulfilled') {
    return { ids: catalog.value, source: 'models', roster: roster.status === 'fulfilled' ? roster.value : null };
  }
  const fresh = fetchRoster ? await fetchRoster(acct.cfg, acct.ctx || {}, { force: true }).catch(() => null) : null;
  const ids = fresh && b.rosterIds ? b.rosterIds(fresh) : [];
  if (!ids.length) throw catalog.reason;
  return { ids, source: 'roster', roster: fresh };
}

function registerModelHandlers(env) {
  const { b, pick, persist, denied } = env;
  const redactError = typeof env.redactError === 'function' ? env.redactError : ((_err, fallback) => fallback);
  let lastTest = 0;
  let testing = false;

  const compileSafe = (src) => {
    if (!src) return null;
    if (typeof b.compileRe === 'function') return b.compileRe(src);
    try { return new RegExp(src); } catch { return null; }
  };

  return {
    async models(data) {
      // 目录直接来自上游，不再按写死的四个系列过滤：上游新增的模型/系列自动出现
      const a = pick(data);
      const { ids, source, roster } = await catalogRowsFor(b, a, denied, redactError);
      const latency = b.latencySummary ? b.latencySummary(a.ctx) : {};
      const bareOf = (id) => (b.bareModelId ? b.bareModelId(id) : String(id ?? '').replace(/\[1m\]$/i, ''));
      const block = compileSafe(a.cfg.constraints.model_block);
      const filter = compileSafe(a.cfg.constraints.model_filter);
      const disabledBare = new Set((a.cfg.constraints.disabled_models || []).map(bareOf));
      const withdrawn = new Set((roster?.withdrawn || []).map(bareOf));
      const served = new Set((roster?.served || []).map(bareOf));
      return ids.map((id) => {
        const bare = bareOf(id);
        const meta = (b.modelInfo ? b.modelInfo(roster, null, id) : null) || roster?.models?.[bare] || null;
        return {
          id, family: b.modelFamily(id), enabled: b.isModelAllowed(id, a.cfg),
          disabled: disabledBare.has(bare),
          blocked: Boolean(block && block.test(bare)), filtered: Boolean(filter && !filter.test(bare)),
          // roster facts the relay publishes: per-model effort rungs, context limits,
          // pricing and whether the id is actually routable right now (`served`).
          effort: meta?.effort || null, context_window: meta?.context_window || null,
          max_output: meta?.max_output || null, pricing: meta?.pricing || null,
          quota_factor: meta?.quota_factor ?? null, auto_compact_ratio: meta?.auto_compact_ratio ?? null,
          adaptive: Boolean(meta?.adaptive),
          served: roster ? served.has(bare) : null, withdrawn: withdrawn.has(bare),
          source,
          note: block && block.test(bare) ? 'model_block 命中（单价偏高），改配置才能放行' : filter && !filter.test(bare) ? '不在 model_filter 范围内'
            : withdrawn.has(bare) ? '上游已下架（roster.withdrawn），请求会被拒绝' : roster && !served.has(bare) ? '不在 roster.served，当前不可路由'
            : bare.startsWith('deepseek-') ? '历史测试：上游无可用容量' : bare.startsWith('kimi-') ? '上游可能慢响应，默认并发 1' : '',
          latency: latency[id] || latency[bare] || null,
        };
      });
    },

    async 'models/family'(data) {
      const a = pick(data);
      if (typeof data.family !== 'string' || !/^[a-z][a-z0-9]{0,15}$/.test(data.family) || typeof data.enabled !== 'boolean') throw denied('模型系列参数无效');
      const ids = (await catalogRowsFor(b, a, denied, redactError)).ids.filter((id) => b.modelFamily(id) === data.family);
      if (!ids.length) throw denied('上游目录中没有这个系列的模型');
      const bareOf = (id) => (b.bareModelId ? b.bareModelId(id) : String(id ?? '').replace(/\[1m\]$/i, ''));
      const bareSet = new Set(ids.map(bareOf));
      await persist(a, (latest) => {
        const disabled = new Set(latest.constraints?.disabled_models || []);
        if (data.enabled) {
          for (const existing of [...disabled]) if (bareSet.has(bareOf(existing))) disabled.delete(existing);
        } else {
          for (const id of ids) disabled.add(id);
        }
        return { constraints: { disabled_models: [...disabled] } };
      });
      a.ctx.reachable = false;
      return { saved: true, account: a.key, sync_pending: true, changed: ids.length };
    },

    async model(data) {
      const a = pick(data);
      if (!isValidModelId(data.id) || typeof data.enabled !== 'boolean') throw denied('模型参数无效');
      const bareOf = (id) => (b.bareModelId ? b.bareModelId(id) : String(id ?? '').replace(/\[1m\]$/i, ''));
      const bare = bareOf(data.id);
      await persist(a, (latest) => {
        const disabled = new Set(latest.constraints?.disabled_models || []);
        if (data.enabled) {
          for (const existing of [...disabled]) if (bareOf(existing) === bare) disabled.delete(existing);
        } else {
          disabled.add(data.id);
        }
        return { constraints: { disabled_models: [...disabled] } };
      });
      a.ctx.reachable = false; // The next health tick persists and verifies the new sub2 model mapping.
      return { saved: true, account: a.key, sync_pending: true };
    },

    async test(data) {
      const a = pick(data);
      if (!isValidModelId(data.id) || !b.isModelAllowed(data.id, a.cfg)) throw denied('模型未启用或名称无效');
      if (testing || Date.now() - lastTest < 10000) throw denied('模型测试正在进行或冷却中，请稍后重试');
      testing = true; lastTest = Date.now();
      try {
        // 直连该账号的 relay：托管账号不能经 main 的密钥走转发层
        const r = await b.checkDiagnosticModel(b.diagnosticTarget(a.cfg, true), data.id, { flags: { 'timeout-sec': 30, 'max-tokens': 128, direct: true } });
        return {
          model: data.id, account: a.key, ok: r.ok, status: r.status, elapsed_ms: r.elapsed_ms, ttfb_ms: r.ttfb_ms,
          message: r.ok ? '收到完整回复' : r.failure?.kind === 'quota' ? '上游共享额度已用尽，账号与凭证正常'
            : r.status === 429 || r.status === 529 ? '上游限流，请稍后重试'
            : r.status === 503 ? '上游暂不可用或正在退避' : '测试未完成，请检查上游状态或超时',
        };
      } finally { testing = false; }
    },
  };
}

module.exports = { catalogIds, catalogRowsFor, registerModelHandlers };
