'use strict';

const { isPlainObject } = require('./config');
const { warn, bumpHistory } = require('./log');
const { modelInfo } = require('./roster');

/**
 * relay 强制要求 /v1/messages 的 system 以这句开头（或作为独立 system 块存在），
 * 否则一律 400 invalid_request_error。实测规则：
 *   - 大小写敏感；末尾句号可省；夹在句子中间不算；短前缀不算
 *   - 数组形式下顺序不限，任一块满足即可
 *   - /v1/models 与 /v1/messages/count_tokens 不受此限制
 */
const CC_SYSTEM = "You are Claude Code, Anthropic's official CLI for Claude.";
const CC_PREFIX = CC_SYSTEM.slice(0, -1);        // 去掉末尾句号，用于宽松前缀判定

/** 只有 /v1/messages 需要注入；count_tokens 与 models 不要动 */
function needsCCInjection(url) {
  const p = String(url || '').split('?')[0].replace(/\/+$/, '');
  return p === '/v1/messages';
}

function hasCC(system) {
  if (typeof system === 'string') return system.startsWith(CC_PREFIX);
  if (Array.isArray(system)) {
    return system.some((b) => b && typeof b.text === 'string' && b.text.startsWith(CC_PREFIX));
  }
  return false;
}

// Same rule as the Mirasim desktop client: ignore vendor prefixes, "claude-", dates, "latest", and
// accept a longer name only when it adds version digits to a name that had none (e.g. haiku → haiku-4-5).
function modelTokens(name) {
  const s = (typeof name === 'string' ? name : '').trim().toLowerCase();
  if (!s || s === '<synthetic>') return [];
  const parts = s.replace(/\[[^\]]*\]/g, '').replace(/^(?:[a-z][a-z0-9_-]*\.(?=[a-z]))+/, '').replace(/^claude-/, '')
    .replace(/[:@].*$/, '').split(/[^a-z0-9]+/).filter(Boolean);
  while (parts.length > 1) {
    const last = parts[parts.length - 1];
    if (/^(?:\d{6,}|latest|preview)$/.test(last)
        || (/^v\d+$/.test(last) && parts.slice(0, -1).some((t) => /\d/.test(t)))) {
      parts.pop();
    } else break;
  }
  return parts;
}

function sameModel(a, b) {
  const x = modelTokens(a), y = modelTokens(b);
  if (!x.length || !y.length) return true;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  if (!short.every((t, i) => t === long[i])) return false;
  const tail = long.slice(short.length);
  if (!tail.length) return true;
  return short.some((t) => /^\d+$/.test(t)) ? false : tail.every((t) => /^\d+$/.test(t));
}

/** 记录一次“请求 A、实际 B”的替换；返回 true 表示按 forbid 策略拒绝本轮。 */
function noteServedModel(ctx, cfg, requested, served) {
  if (!requested || !served || sameModel(requested, served)) return false;
  ctx.counters.fallback = (ctx.counters.fallback || 0) + 1;
  bumpHistory(ctx, 'fallback');
  ctx.lastFallback = { requested: String(requested).trim().slice(0, 160), served: String(served).trim().slice(0, 160), at: new Date().toISOString() };
  const forbid = cfg.constraints.model_fallback === 'forbid';
  warn(`模型被替换：请求 ${ctx.lastFallback.requested}，实际 ${ctx.lastFallback.served}${forbid ? '（forbid：中断本轮）' : ''}`);
  return forbid;
}

function needsCCIdentity(model, cfg) {
  const pattern = cfg?.constraints?.cc_identity_models;
  if (pattern === undefined || pattern === null) return true;
  if (pattern === '') return false;
  const re = compileRe(pattern);
  return re ? re.test(bareModelId(model)) : true;
}

/**
 * 幂等注入：客户端本身就是 Claude Code（body 里已有该块）时原样返回，
 * 不重复注入——否则白白多花 token，也可能触发上游异常。
 */
function injectCC(body) {
  if (!body || typeof body !== 'object') return body;
  const s = body.system;
  if (hasCC(s)) return body;
  const block = { type: 'text', text: CC_SYSTEM };
  if (typeof s === 'string' && s) return { ...body, system: [block, { type: 'text', text: s }] };
  if (Array.isArray(s)) return { ...body, system: [block, ...s] };
  return { ...body, system: [block] };
}

const MAX_RE_CACHE = 256;
const reCache = new Map();          // 正则按源串缓存，也挡住无效正则的重复告警；设上限防内存无界增长
function compileRe(src) {
  if (typeof src !== 'string' || !src) return null;
  if (reCache.has(src)) {
    const cached = reCache.get(src);
    reCache.delete(src);
    reCache.set(src, cached);
    return cached;
  }
  let re = null;
  try { re = new RegExp(src); } catch { warn(`无效正则 "${src}"，按「不过滤」处理`); }
  if (reCache.size >= MAX_RE_CACHE) reCache.delete(reCache.keys().next().value);
  reCache.set(src, re);
  return re;
}

/** 实测除 claude-haiku-4-5 外全是推理模型，带任一采样参数即 400（temperature=1 除外） */
function acceptsSampling(model, cfg) {
  const re = compileRe(cfg.constraints.sampling_models);
  return re ? re.test(bareModelId(model)) : false;
}
const hasSampling = (r) => r.temperature != null || r.top_p != null || r.top_k != null;

/** 递归剥掉 cache_control.scope（Claude Code 2.1+ 的跨会话 cache 扩展），ttl 本身合法保留 */
function stripCacheScopeCount(v) {
  let stripped = 0;
  if (Array.isArray(v)) {
    for (const item of v) stripped += stripCacheScopeCount(item);
    return stripped;
  }
  if (v && typeof v === 'object') {
    if (isPlainObject(v.cache_control) && Object.hasOwn(v.cache_control, 'scope')) {
      delete v.cache_control.scope;
      stripped++;
    }
    for (const val of Object.values(v)) stripped += stripCacheScopeCount(val);
  }
  return stripped;
}

function stripCacheScope(v) {
  stripCacheScopeCount(v);
  return v;
}

/** 剥掉 content 数组里的空 text 块（任何位置的 "" 都触发 400；纯空白 "   " 反而合法） */
function dropEmptyTextBlocks(messages) {
  let dropped = 0;
  for (const m of messages) {
    if (Array.isArray(m?.content)) {
      const before = m.content.length;
      m.content = m.content.filter((b) => !(b && b.type === 'text' && b.text === ''));
      dropped += before - m.content.length;
    }
  }
  return dropped;
}

/**
 * 连续两条以上 assistant 消息直接 400（连续 user 反而会被上游自动合并）。
 * 合并到上一条同角色消息：内容块拼接，语义不变。
 */
function mergeConsecutiveAssistants(messages) {
  const toBlocks = (c) => Array.isArray(c) ? c : (typeof c === 'string' && c !== '' ? [{ type: 'text', text: c }] : []);
  const out = [];
  let merged = 0;
  for (const m of messages) {
    const last = out.at(-1);
    if (m?.role === 'assistant' && last?.role === 'assistant') {
      merged++;
      last.content = [...toBlocks(last.content), ...toBlocks(m.content)];
    } else {
      out.push(m);
    }
  }
  return { messages: out, merged };
}

/**
 * 模型系列：已知四家按名字识别，其余取第一个连字符前的前缀（glm-5.3-flash → glm），目录里出现新家族时不需要改代码
 *
 * `[1m]`/`[1M]` 只是 Mirasim 客户端选择 context window 的写法（官方桌面端的 xQ() 也是先剥掉它
 * 再比对裸 id），所以所有「校验 / 匹配」都看裸 id，只有真正发出去的 body 保留调用方的原字符串。
 */
function bareModelId(id) {
  return String(id ?? '').replace(/\[1m\]$/i, '');
}

function modelFamily(id) {
  const name = bareModelId(id).toLowerCase();
  const known = /^(claude|gpt|deepseek|kimi)-/.exec(name);
  if (known) return known[1];
  const prefix = /^([a-z][a-z0-9]{0,15})[-_.]/.exec(name);
  return prefix ? prefix[1] : 'other';
}

function isModelAllowed(id, cfg) {
  if (typeof id !== 'string' || !id) return false;
  const bare = bareModelId(id);
  if (cfg.constraints.disabled_models?.some((m) => bareModelId(m) === bare)) return false;
  const allow = compileRe(cfg.constraints.model_filter);
  const block = compileRe(cfg.constraints.model_block);
  return (!allow || allow.test(bare)) && (!block || !block.test(bare));
}

function catalogRows(value) {
  // Mirasim has returned data[], models[], items[] and, in older relay builds,
  // a nested result object. Accept all documented shapes but keep each entry's
  // original object so metadata such as owned_by/max_input_tokens survives.
  const containers = [value, value?.result].filter(isPlainObject);
  let rows = Array.isArray(value) ? value : null;
  for (const container of containers) {
    if (rows) break;
    for (const key of ['data', 'models', 'items']) {
      if (Array.isArray(container[key])) { rows = container[key]; break; }
      if (isPlainObject(container[key])) {
        rows = Object.entries(container[key]).map(([id, entry]) =>
          isPlainObject(entry) ? { ...entry, id: entry.id || id } : { id, value: entry });
        break;
      }
    }
  }
  if (!Array.isArray(rows)) throw new Error('Invalid upstream model catalog');
  const out = [];
  const seen = new Set();
  for (const model of rows) {
    let id = '';
    if (typeof model === 'string') id = model.trim();
    else if (isPlainObject(model)) {
      const candidate = [model.id, model.model_id, model.name, model.model].find((v) => typeof v === 'string' && v.trim());
      if (candidate) id = candidate.trim();
    }
    if (!id || id.length > 256 || seen.has(id)) continue;
    seen.add(id);
    out.push(typeof model === 'string' ? id : (model.id === id ? model : { ...model, id }));
  }
  return out;
}

function replaceCatalogRows(value, rows) {
  if (Array.isArray(value)) return rows;
  if (!isPlainObject(value)) return rows;
  const hasRows = (v) => Array.isArray(v) || isPlainObject(v);
  const findKey = (obj) => ['data', 'models', 'items'].find((k) => hasRows(obj[k]));
  const out = { ...value };
  const topKey = findKey(value);
  if (topKey) {
    out[topKey] = rows;
    return out;
  }
  if (isPlainObject(value.result)) {
    const resKey = findKey(value.result) || 'data';
    out.result = { ...value.result, [resKey]: rows };
    return out;
  }
  out.data = rows;
  return out;
}

/**
 * 清洗 /v1/messages 请求体，让它通过 relay 的全部隐藏约束。
 * 返回 { body, notes, error }：
 *   notes —— 本次实际做了哪些修改（记日志/计数用）
 *   error —— 无法静默兜底、必须回给客户端的明确错误（对象；此时 body 不应发往上游）
 * 只有在 error 为 null 时才把 body 发出去——宁可本地回一个说人话的 400，
 * 也不让客户端收到那句什么都诊断不了的 "rejected as invalid"。
 */
function sanitizeMessagesRequest(body, cfg, { roster = null } = {}) {
  const notes = [];
  if (!isPlainObject(body)) return { body, notes, error: { message: '请求体必须是 JSON 对象', type: 'invalid_request_error' } };
  if (typeof body.model !== 'string' || !body.model.trim()) return { body, notes, error: { message: 'model 必须是非空字符串' } };

  const bare = bareModelId(body.model);

  const blockRe = compileRe(cfg.constraints.model_block);
  if (blockRe && blockRe.test(bare)) {
    return {
      body, notes,
      error: {
        message: `模型 ${body.model} 已在本地禁用（model_block 命中，单价偏高）。可用模型见 GET /v1/models；要放行请调整 config 的 constraints.model_block。`,
        type: 'invalid_request_error', code: 'model_blocked',
      },
    };
  }
  if (!isModelAllowed(body.model, cfg)) {
    return { body, notes, error: { message: `模型 ${body.model} 不在 model_filter 允许范围内`, code: 'model_filtered' } };
  }
  if (bare !== body.model) notes.push('model_1m_suffix');
  if (modelFamily(bare) === 'kimi' && cfg.constraints.kimi_default_effort && body.thinking == null && body.output_config == null) {
    body.output_config = { effort: cfg.constraints.kimi_default_effort };
    notes.push('kimi_default_effort');
  }

  const adaptiveRung = cfg.constraints.adaptive_default_effort || '';
  if (cfg.constraints.adaptive_effort && adaptiveRung && roster
      && modelInfo(roster, null, bare)?.adaptive === true
      && body.thinking == null && body.output_config == null) {
    body.thinking = { type: 'adaptive' };
    body.output_config = { effort: adaptiveRung };
    notes.push('adaptive_effort');
  }

  // 顶层显式 null：上游 schema 不接受，未设置的可选字段必须省略而非发 null。
  let nullRemoved = false;
  for (const [k, v] of Object.entries(body)) {
    if (v === null) { delete body[k]; nullRemoved = true; }
  }
  if (nullRemoved) notes.push('null_fields');

  // 采样参数：推理模型一个都不下发（等价于其唯一合法值 temperature=1）；
  // 接受的模型也要钳 [0,1]，且 temperature 与 top_p 二选一。
  if (hasSampling(body)) {
    if (!acceptsSampling(body.model, cfg)) {
      delete body.temperature; delete body.top_p; delete body.top_k;
      notes.push('sampling_stripped');
    } else {
      if (body.temperature != null && (typeof body.temperature !== 'number' || !Number.isFinite(body.temperature))) {
        delete body.temperature;
        notes.push('sampling_stripped');
      }
      if (body.top_p != null && (typeof body.top_p !== 'number' || !Number.isFinite(body.top_p))) {
        delete body.top_p;
        if (!notes.includes('sampling_stripped')) notes.push('sampling_stripped');
      }
      if (body.temperature != null && body.top_p != null) { delete body.top_p; notes.push('top_p_dropped'); }
      if (body.temperature != null) {
        const c = Math.min(Math.max(body.temperature, 0), 1);
        if (c !== body.temperature) { body.temperature = c; notes.push('temp_clamped'); }
      }
      if (body.top_p != null) {
        const c = Math.min(Math.max(body.top_p, 0), 1);
        if (c !== body.top_p) { body.top_p = c; notes.push('top_p_clamped'); }
      }
    }
  }

  // cache_control.scope 就地剥离（Claude Code 2.1+ 客户端会带）
  if (stripCacheScopeCount(body) > 0) notes.push('cache_scope_stripped');

  if (Array.isArray(body.system)) {
    const beforeSys = body.system.length;
    body.system = body.system.filter((b) => !(b && b.type === 'text' && b.text === ''));
    if (body.system.length !== beforeSys) notes.push(`empty_system_blocks:${beforeSys - body.system.length}`);
    if (!body.system.length) delete body.system;
  } else if (body.system === '') {
    delete body.system;
  }

  if (Array.isArray(body.messages)) {
    const dropped = dropEmptyTextBlocks(body.messages);
    if (dropped) notes.push(`empty_text_blocks:${dropped}`);
    const beforeMsgs = body.messages.length;
    body.messages = body.messages.filter((m) => isPlainObject(m) && (
      (typeof m.content === 'string' && m.content !== '')
      || (Array.isArray(m.content) && m.content.length > 0)
    ));
    if (body.messages.length !== beforeMsgs) notes.push(`empty_messages:${beforeMsgs - body.messages.length}`);
    const { messages, merged } = mergeConsecutiveAssistants(body.messages);
    if (merged) { body.messages = messages; notes.push(`assistant_merged:${merged}`); }
    if (!body.messages.length) {
      return {
        body, notes,
        error: { message: 'messages 清洗后为空：至少需要一条内容非空的 user/assistant 消息', type: 'invalid_request_error' },
      };
    }
    if (!acceptsSampling(body.model, cfg) && body.messages.at(-1)?.role === 'assistant') {
      return {
        body, notes,
        error: {
          message: `${body.model} 不支持 assistant prefill（messages 以 assistant 结尾）——推理模型的限制。` +
            '请在末尾补一条 user 消息；本地无法静默改写而不改变语义。',
          type: 'invalid_request_error',
        },
      };
    }
  } else {
    return { body, notes, error: { message: 'messages 必须是数组', type: 'invalid_request_error' } };
  }

  // stop_sequences 不能含纯空白项（"\n"、" " 均 400）；全被滤掉或空数组则不下发该字段
  if (Array.isArray(body.stop_sequences)) {
    const origLen = body.stop_sequences.length;
    const seqs = body.stop_sequences.filter((s) => typeof s === 'string' && s.trim() !== '');
    if (seqs.length !== origLen) notes.push('stop_filtered');
    if (seqs.length) body.stop_sequences = seqs; else delete body.stop_sequences;
  }

  // max_tokens 必填且 >= 1。
  if (!Number.isSafeInteger(body.max_tokens) || body.max_tokens < 1) {
    body.max_tokens = cfg.constraints.default_max_tokens;
    notes.push('max_tokens_defaulted');
  }

  return { body: needsCCIdentity(body.model, cfg) ? injectCC(body) : body, notes, error: null };
}

/**
 * Relay refusals worth naming (observed 2026-10-24):
 *   429 credit_exhausted_shared — the account's shared pool is spent;
 *       retry-after 3600, x-mirasim-error mirasim-router:quota_exhausted,
 *       x-router-failure "quota; scope=account", x-should-retry false.
 * The body is Chinese+English prose, so only the machine fields are matched.
 */
function classifyUpstreamFailure(status, headers = {}, body = '') {
  const noticed = String(headers['x-mirasim-error'] || '');
  const scope = String(headers['x-router-failure'] || '');
  const retryAfter = String(headers['retry-after'] || '').trim();
  const retry = /^\d+$/.test(retryAfter) ? Number(retryAfter)
    : Number.isFinite(Date.parse(retryAfter)) ? Math.max(0, Math.round((Date.parse(retryAfter) - Date.now()) / 1000)) : null;
  const text = typeof body === 'string' ? body.slice(0, 4096) : '';
  let kind = 'error';
  if (status === 429 || status === 529) {
    kind = /quota_exhausted|credit_exhausted/i.test(noticed + text) ? 'quota' : 'rate_limit';
  } else if ([401, 403].includes(status)) kind = 'auth';
  else if (status >= 500) kind = 'server';
  const detail = /credit_exhausted_shared/.test(text) ? 'credit_exhausted_shared'
    : /shared_quota_unavailable/.test(text) ? 'shared_quota_unavailable'
    : /rate_limited/.test(text) ? 'rate_limited' : null;
  return { kind, status, detail, retry_after_sec: retry, error_code: noticed || null, scope: scope || null,
    should_retry: String(headers['x-should-retry'] || '') === 'true' ? true
      : String(headers['x-should-retry'] || '') === 'false' ? false : null };
}

function isDeepseekToolRequest(body) {
  return Boolean(body) && modelFamily(body.model) === 'deepseek' && Array.isArray(body.tools) && body.tools.length > 0;
}

const DEEPSEEK_TOOLS_HINT = 'Mirasim 当前不为带 tools 的 deepseek 请求分配上游（不带工具的请求可用；官方客户端同样 404），这不是桥接器或账号故障。'
  + ' Mirasim currently refuses DeepSeek requests that carry tools; requests without tools work.';

/** 把上游错误体压成一行 "code: message"，不含提示词。 */
function upstreamErrorSummary(text) {
  try {
    const j = JSON.parse(text);
    const code = j?.error?.code || j?.error?.type || j?.code || '';
    const msg = j?.error?.message || j?.message || '';
    return [code, msg].filter(Boolean).join(': ').slice(0, 180);
  } catch { return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 180); }
}

/** 不含提示词的请求结构摘要，附在上游 4xx 告警里定位被拒字段。 */
function requestShapeSummary(cleanBody, req) {
  if (!cleanBody) return '';
  const toolNames = Array.isArray(cleanBody.tools) ? cleanBody.tools.map((t) => t?.name).filter(Boolean).slice(0, 6).join(',') : '';
  return [
    `keys=[${Object.keys(cleanBody).join(',')}]`,
    `stream=${Boolean(cleanBody.stream)}`,
    `max=${cleanBody.max_tokens ?? '-'}`,
    `sys=${Array.isArray(cleanBody.system) ? cleanBody.system.length : (cleanBody.system ? 1 : 0)}`,
    `msgs=${Array.isArray(cleanBody.messages) ? cleanBody.messages.length : 0}`,
    `tools=${Array.isArray(cleanBody.tools) ? cleanBody.tools.length : 0}${toolNames ? `(${toolNames})` : ''}`,
    cleanBody.tool_choice ? `tc=${cleanBody.tool_choice.type || 'custom'}` : null,
    cleanBody.output_config?.effort ? `effort=${cleanBody.output_config.effort}` : null,
    req.headers['user-agent'] ? `in_ua=${String(req.headers['user-agent']).slice(0, 48)}` : null,
  ].filter(Boolean).join(' ');
}

module.exports = {
  CC_SYSTEM,
  CC_PREFIX,
  needsCCInjection,
  hasCC,
  modelTokens,
  sameModel,
  noteServedModel,
  needsCCIdentity,
  injectCC,
  compileRe,
  acceptsSampling,
  hasSampling,
  stripCacheScope,
  dropEmptyTextBlocks,
  mergeConsecutiveAssistants,
  bareModelId,
  modelFamily,
  isModelAllowed,
  catalogRows,
  replaceCatalogRows,
  sanitizeMessagesRequest,
  classifyUpstreamFailure,
  isDeepseekToolRequest,
  DEEPSEEK_TOOLS_HINT,
  upstreamErrorSummary,
  requestShapeSummary,
};
