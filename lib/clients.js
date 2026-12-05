'use strict';

const http = require('node:http');
const { isPlainObject, relaySettingPath, usesRelayApi } = require('./config');
const { catalogRows, isModelAllowed, classifyUpstreamFailure, injectCC, modelFamily } = require('./models');
const { RelayClient } = require('./relay');
const { summarizeRoster } = require('./roster');
const { summarizeCredit, summarizeNodes, isNodeId } = require('./space-credit');
const { SpaceGateway } = require('./space-gateway');

const relayClients = new WeakMap();
function getRelay(cfg) {
  if (!relayClients.has(cfg)) relayClients.set(cfg, new RelayClient({ ...cfg.relay, setting_json: relaySettingPath(cfg) }));
  return relayClients.get(cfg);
}

const spaceGateways = new WeakMap();
function getSpaceGateway(cfg) {
  // Test seam: a config may carry a ready gateway. Production never sets it.
  if (cfg._spaceGateway) return cfg._spaceGateway;
  if (!spaceGateways.has(cfg)) {
    spaceGateways.set(cfg, new SpaceGateway({
      nodeId: cfg.space.node_id,
      gatewayUrl: cfg.space.gateway_url,
      workdir: cfg.space.workdir,
      turnTimeoutMs: cfg.space.turn_timeout_ms,
      mint: async () => {
        const response = await getRelay(cfg).request({
          path: '/v2/gateway/session', method: 'POST',
          body: Buffer.from(JSON.stringify({ nodeId: cfg.space.node_id, idleSleep: 1 })),
          signal: AbortSignal.timeout(25000),
        });
        const raw = await readStreamText(response);
        let json = null;
        try { json = JSON.parse(raw); } catch { /* handled by the caller */ }
        return { status: response.statusCode, json, raw };
      },
    }));
  }
  return spaceGateways.get(cfg);
}

function closeSpaceGateway(cfg) {
  if (!cfg) return;
  const cached = spaceGateways.get(cfg);
  if (cached) {
    spaceGateways.delete(cfg);
    try { cached.close?.(); } catch { /* already closed */ }
  }
  if (cfg._spaceGateway) {
    try { cfg._spaceGateway.close?.(); } catch { /* already closed */ }
  }
}

/**
 * 取一个可用的转发目标。
 *
 * ⚠️ 端口和 token 每会话一换（DESIGN.md §A 实验 1），所以**每次请求都要重解析**，
 * 不能在启动时缓存一份长期用。这里做了 2 秒的短缓存，只为削掉突发请求下的重复扫描开销。
 */
const targetCache = { at: 0, value: null };

function resolveTarget(cfg, { preferPid = null, maxAgeMs = 2000, strict = false } = {}) {
  if (cfg.backend === 'relay') return { relay: getRelay(cfg), kind: 'relay' };
  if (cfg.backend === 'space') return { space: getSpaceGateway(cfg), kind: 'space' };
  if (strict && !preferPid) return null;
  if (targetCache.value && Date.now() - targetCache.at < maxAgeMs) {
    // 缓存命中也要过 strict 闸门：保活会话死了缓存还活着的 2 秒内，不能漏到别人的会话上
    if ((!preferPid || targetCache.value.keeperPid === preferPid)
        && (!strict || targetCache.value.is_keepalive)) return targetCache.value;
  }

  // Lazy-load session backend only when backend === 'session' actually runs discovery.
  const { findAgentProcesses } = require('./session-backend');
  let agents = findAgentProcesses({ withSecret: true })
    .filter((a) => a.base_port && a.token);
  if (strict && preferPid) {
    agents = agents.filter((a) => a.ppid === preferPid);
  }
  if (!agents.length) {
    targetCache.value = null;
    targetCache.at = Date.now();
    return null;
  }
  const pick = (preferPid && agents.find((a) => a.ppid === preferPid)) || agents[0];
  const target = {
    port: pick.base_port, basePath: pick.base_path || '', token: pick.token, pid: pick.pid,
    keeperPid: pick.ppid || null,
    token_fp: pick.token_fp, is_keepalive: Boolean(preferPid && pick.ppid === preferPid),
  };
  targetCache.value = target;
  targetCache.at = Date.now();
  return target;
}

function invalidateTarget() {
  targetCache.value = null;
  targetCache.at = 0;
}

const TRANSIENT_SOCKET_ERRORS = new Set(['ECONNRESET', 'EPIPE', 'ERR_STREAM_PREMATURE_CLOSE']);
const isTransientReusedSocketError = (err) => Boolean(err && (TRANSIENT_SOCKET_ERRORS.has(err.code) || err.message === 'socket hang up'));

/** 发一次上游请求；Promise 在拿到响应头时 resolve（消费/丢弃响应流是调用方的事） */
function requestUpstream(target, agent, { method, path: p, headers, body, signal, model, headersTimeout = 60000, idleTimeout = 300000 }) {
  if (target.relay) return target.relay.request({ method, path: p, headers, body, signal, model, headersTimeout, idleTimeout });
  return new Promise((resolve, reject) => {
    const attempt = (useFreshSocket) => {
      let headersReceived = false;
      let retried = false;
      const up = http.request(
        // basePath：新版 Mirasim 的反代藏在随机路径前缀下，必须拼上
        { host: '127.0.0.1', port: target.port, path: (target.basePath || '') + p, method, headers, agent: useFreshSocket ? false : agent, signal },
        (response) => { headersReceived = true; clearTimeout(timer); resolve(response); }
      );
      const timer = setTimeout(() => up.destroy(new Error('upstream response headers timeout')), headersTimeout);
      timer.unref();
      up.setTimeout(idleTimeout, () => up.destroy(new Error('upstream idle timeout')));
      up.on('close', () => clearTimeout(timer));
      up.on('error', (err) => {
        clearTimeout(timer);
        if (!retried && !headersReceived && !useFreshSocket && up.reusedSocket === true && !signal?.aborted && isTransientReusedSocketError(err)) {
          retried = true;
          attempt(true);
          return;
        }
        reject(err);
      });
      if (body) up.write(body);
      up.end();
    };
    attempt(false);
  });
}

function readStreamText(stream, limit = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    stream.on('data', (c) => {
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
      bytes += buf.length;
      if (bytes > limit) {
        chunks.length = 0;
        const err = new Error('upstream response exceeds buffer limit');
        stream.destroy(err);
        finish(reject, err);
        return;
      }
      chunks.push(buf);
    });
    stream.on('end', () => finish(resolve, chunks.length === 1 ? chunks[0].toString('utf8') : Buffer.concat(chunks, bytes).toString('utf8')));
    stream.on('error', (err) => finish(reject, err));
    stream.on('aborted', () => finish(reject, new Error('upstream response aborted')));
  });
}

// 逐跳头：不能转发（RFC 7230）
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'trailers', 'transfer-encoding', 'upgrade',
]);

/**
 * 合并响应头。extra 的键要能盖住上游同名头——对象键区分大小写，
 * 'Content-Type' 盖不住上游的 'content-type'，两个都会发出去，
 * 客户端收到的就是重复值。所以先按小写比对剔除（致谢 mira-bridge 的注释）。
 */
function mergedHeaders(upstreamHeaders, extra = {}) {
  const overridden = new Set(Object.keys(extra).map((k) => k.toLowerCase()));
  const connectionTokens = String(upstreamHeaders.connection || '').toLowerCase().split(',').map((s) => s.trim());
  const out = {};
  for (const [k, v] of Object.entries(upstreamHeaders)) {
    const lk = k.toLowerCase();
    if (HOP_BY_HOP.has(lk) || overridden.has(lk) || connectionTokens.includes(lk)) continue;
    out[k] = v;
  }
  return { ...out, ...extra };
}

/** 对目标端点发一个简单请求（自检用），返回 {status, modelCount, models} */
async function probeUpstream(target, pathname, cfg) {
  try {
    const timeout = cfg.discovery.probe_timeout_ms * 4;
    if (target.space) {
      const rawModels = await target.space.getCatalog({ timeoutMs: timeout });
      const rows = Array.isArray(rawModels) ? catalogRows(rawModels) : [];
      const models = rows.map((m) => typeof m === 'string' ? m : m.id).filter((id) => isModelAllowed(id, cfg));
      return { status: 200, models, modelCount: models.length, body: JSON.stringify({ object: 'list', data: models.map((id) => ({ id })) }), failure: null };
    }
    const response = await requestUpstream(target, undefined, { method: 'GET', path: pathname,
      headers: { authorization: 'Bearer ' + (target.token || ''), 'anthropic-version': '2023-06-01', accept: 'application/json', 'accept-encoding': 'identity' },
      signal: AbortSignal.timeout(timeout), headersTimeout: timeout, idleTimeout: timeout });
    const body = await readStreamText(response);
    const models = response.statusCode === 200 ? catalogRows(JSON.parse(body))
      .map((m) => typeof m === 'string' ? m : m.id).filter((id) => isModelAllowed(id, cfg)) : [];
    const failure = response.statusCode === 200 ? null : classifyUpstreamFailure(response.statusCode, response.headers, body);
    if (target.relay) {
      target.relay.ready = response.statusCode === 200 && models.length > 0;
      target.relay.probe = { at: new Date().toISOString(), status: response.statusCode, ...(failure || { kind: 'ok' }) };
    }
    return { status: response.statusCode, models, modelCount: models.length, body, failure };
  } catch (err) {
    if (target.relay) { target.relay.ready = false; target.relay.probe = { at: new Date().toISOString(), status: 0, kind: 'error' }; }
    return { status: 0, models: [], modelCount: 0, error: err.message };
  }
}

const ROSTER_TTL_MS = 10 * 60 * 1000;

const SPACE_CREDIT_ROUTES = ['/v2/machines', '/v2/machines/member-seats', '/v2/machines/seats'];
function spaceCreditPath(wirePath) {
  if (SPACE_CREDIT_ROUTES.includes(wirePath)) return { kind: wirePath === '/v2/machines' ? 'machines' : 'seats' };
  const m = wirePath.match(/^\/v2\/machines\/([^/]+)\/credit$/);
  if (!m || !isNodeId(m[1])) return null;   // encoded traversal must not become a proxy path
  return { kind: 'credit', nodeId: m[1] };
}

/** Upstream space-credit GET. Returns { status, body } and never throws on a refusal. */
async function fetchSpaceCredit(cfg, pathname, { timeoutMs = 15000 } = {}) {
  if (!usesRelayApi(cfg)) throw Error('space credit 需要 backend=relay 或 space');
  const response = await getRelay(cfg).request({ path: pathname, signal: AbortSignal.timeout(timeoutMs) });
  const raw = await readStreamText(response);
  return { status: response.statusCode, body: raw, headers: response.headers };
}

const SPACE_POOLS = new Set(['space', 'personal']);
async function setSpacePool(cfg, nodeId, { mode, prefer }, { timeoutMs = 15000 } = {}) {
  if (!usesRelayApi(cfg)) throw Error('space credit 需要 backend=relay 或 space');
  if (!isNodeId(nodeId)) throw Error('节点 ID 无效');
  if (mode !== undefined && !SPACE_POOLS.has(mode)) throw Error('mode 只能是 space 或 personal');
  if (prefer !== undefined && !SPACE_POOLS.has(prefer)) throw Error('prefer 只能是 space 或 personal');
  if (mode === undefined && prefer === undefined) throw Error('需要 mode 或 prefer');
  const out = {};
  for (const [field, value] of [['mode', mode], ['prefer', prefer]]) {
    if (value === undefined) continue;
    const payload = Buffer.from(JSON.stringify({ [field]: value }));
    const response = await getRelay(cfg).request({
      path: `/v2/machines/${nodeId}/credit/${field}`, method: 'PUT', body: payload,
      signal: AbortSignal.timeout(timeoutMs),
    });
    await readStreamText(response);
    if (response.statusCode !== 200 && response.statusCode !== 204) {
      throw Error(`切换 ${field} 失败（HTTP ${response.statusCode}）`);
    }
    out[field] = value;
  }
  return out;
}

const SPACE_REFUSALS = {
  owner_role_required: '只有空间所有者能这样做',
  cannot_change_owner: '空间所有者不能被更改',
  cannot_remove_owner: '空间所有者不能被移除',
  already_owner: '对方已经是所有者',
  not_a_collaborator: '对方不是这个空间的成员',
  'no such access row': '对方不是这个空间的成员',
  not_org_member: '对方不在这个组织里',
  unknown_transfer: '没有待处理的转让',
  no_such_transfer: '没有待处理的转让',
  transfer_failed: '转让失败',
  space_closed: '空间已关闭',
  no_such_space: '找不到这个空间，可能已经删除',
  machine_disabled: '这个空间已被管理员停用',
};
function spaceRefusal(status, body) {
  const code = isPlainObject(body) && typeof body.error === 'string' ? body.error
    : isPlainObject(body?.error) && typeof body.error.code === 'string' ? body.error.code : '';
  const text = SPACE_REFUSALS[code] || (status === 404 ? '空间不存在或接口不可用' : status === 403 ? '没有权限' : '');
  return `${text || '上游拒绝'}（HTTP ${status}${code ? ` ${code}` : ''}）`;
}

async function spaceCall(cfg, method, pathname, payload, { timeoutMs = 15000 } = {}) {
  if (!usesRelayApi(cfg)) throw Error('空间管理需要 backend=relay 或 space');
  const body = payload === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(payload));
  const response = await getRelay(cfg).request({ path: pathname, method, body, signal: AbortSignal.timeout(timeoutMs) });
  const raw = await readStreamText(response);
  let parsed = null;
  try { parsed = raw ? JSON.parse(raw) : null; } catch { /* non-JSON refusal */ }
  return { status: response.statusCode, body: parsed };
}

const SPACE_USER_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** Members of one space plus any pending owner transfer. GET /v2/machines/<node>/access. */
async function fetchSpaceMembers(cfg, nodeId) {
  if (!isNodeId(nodeId)) throw Error('节点 ID 无效');
  const r = await spaceCall(cfg, 'GET', `/v2/machines/${nodeId}/access`);
  if (r.status !== 200 || !isPlainObject(r.body)) throw Error(`读取成员失败：${spaceRefusal(r.status, r.body)}`);
  const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : null);
  const rows = Array.isArray(r.body.access) ? r.body.access : Array.isArray(r.body.members) ? r.body.members : [];
  const members = rows.filter(isPlainObject).map((m) => ({
    user_id: str(m.userId ?? m.user_id, 128), name: str(m.name, 128), email: str(m.email, 256), role: str(m.role, 32),
  })).filter((m) => m.user_id && SPACE_USER_ID.test(m.user_id));
  const t = isPlainObject(r.body.ownerTransfer) ? r.body.ownerTransfer : null;
  return {
    node_id: nodeId,
    is_owner: r.body.isOwner === true,
    my_role: str(r.body.myRole, 32),
    members,
    owner_transfer: t && typeof t.toUserId === 'string' ? {
      to_user_id: t.toUserId.slice(0, 128), to_email: str(t.toEmail, 256), from_user_id: str(t.fromUserId, 128),
      created_at: typeof t.createdAt === 'string' ? t.createdAt : Number.isFinite(t.createdAt) ? new Date(t.createdAt).toISOString() : null,
    } : null,
  };
}

async function deleteSpace(cfg, nodeId, kind) {
  if (!isNodeId(nodeId)) throw Error('节点 ID 无效');
  const route = kind === 'managed' ? 'allocation' : 'space';
  const r = await spaceCall(cfg, 'DELETE', `/v2/machines/${nodeId}/${route}`);
  if (![200, 204].includes(r.status)) throw Error(`删除失败：${spaceRefusal(r.status, r.body)}`);
  return { node_id: nodeId, deleted: true, via: route };
}

async function spaceOwnerTransfer(cfg, nodeId, action, toUserId) {
  if (!isNodeId(nodeId)) throw Error('节点 ID 无效');
  const base = `/v2/machines/${nodeId}/owner-transfer`;
  let r;
  if (action === 'start') {
    if (typeof toUserId !== 'string' || !SPACE_USER_ID.test(toUserId)) throw Error('接收人 ID 无效');
    r = await spaceCall(cfg, 'POST', base, { toUserId });
  } else if (action === 'cancel') r = await spaceCall(cfg, 'DELETE', base);
  else if (action === 'accept' || action === 'decline') r = await spaceCall(cfg, 'POST', `${base}/${action}`);
  else throw Error('action 只能是 start / cancel / accept / decline');
  if (![200, 201, 204].includes(r.status)) throw Error(`转让操作失败：${spaceRefusal(r.status, r.body)}`);
  return { node_id: nodeId, action, done: true };
}

async function fetchRoster(cfg, ctx = {}, { force = false, timeoutMs = 15000 } = {}) {
  if (!usesRelayApi(cfg)) return null;
  const cachedAt = Date.parse(ctx.roster?.fetched_at || '');
  if (!force && ctx.roster && Number.isFinite(cachedAt) && Date.now() - cachedAt < ROSTER_TTL_MS) return ctx.roster;
  try {
    const response = await getRelay(cfg).request({ path: '/v1/model-roster', signal: AbortSignal.timeout(timeoutMs) });
    const raw = await readStreamText(response);
    if (response.statusCode !== 200) throw Error(`model-roster HTTP ${response.statusCode}`);
    ctx.roster = summarizeRoster(JSON.parse(raw));
    ctx.roster_error = null;
    return ctx.roster;
  } catch (err) {
    ctx.roster_error = err.message;
    return ctx.roster || null;
  }
}

function diagnosticTarget(cfg, direct = false) {
  if (direct && cfg.backend === 'relay') return { relay: getRelay(cfg), backend: 'relay', diagnostics: cfg.diagnostics };
  if (direct) {
    const t = resolveTarget(cfg, { maxAgeMs: 0 });
    if (!t) throw new Error('没有活的 Mirasim 会话');
    return { host: '127.0.0.1', port: t.port, prefix: t.basePath || '', headers: { authorization: 'Bearer ' + t.token } };
  }
  return {
    backend: cfg.backend,
    diagnostics: cfg.diagnostics,
    host: ['0.0.0.0', '::'].includes(cfg.listen.host) ? '127.0.0.1' : cfg.listen.host,
    port: cfg.listen.port, prefix: '', headers: { 'x-api-key': cfg.bridge_secret || '' },
  };
}

function diagnosticRequest(target, pathname, payload, { timeoutMs = 60000 } = {}) {
  if (target.relay) return (async () => {
    const started = Date.now();
    const res = await target.relay.request({ path: pathname, method: payload ? 'POST' : 'GET',
      body: payload ? Buffer.from(JSON.stringify(payload)) : Buffer.alloc(0), signal: AbortSignal.timeout(timeoutMs) });
    const ttfb = Date.now() - started;
    return { status: res.statusCode, raw: await readStreamText(res), headers: res.headers, ttfb_ms: ttfb, elapsed_ms: Date.now() - started };
  })();
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const data = payload ? Buffer.from(JSON.stringify(payload)) : null;
    let timer, ttfb;
    const req = http.request({
      host: target.host, port: target.port, path: target.prefix + pathname,
      method: data ? 'POST' : 'GET',
      headers: { ...target.headers, 'anthropic-version': '2023-06-01', 'accept-encoding': 'identity',
        ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}) },
    }, (res) => {
      ttfb = Date.now() - started;
      readStreamText(res).then((raw) => {
        clearTimeout(timer);
        resolve({ status: res.statusCode, raw, headers: res.headers, ttfb_ms: ttfb, elapsed_ms: Date.now() - started });
      }, (err) => { clearTimeout(timer); err.ttfb_ms = ttfb; reject(err); });
    });
    timer = setTimeout(() => req.destroy(new Error(`检测 ${timeoutMs / 1000} 秒超时；不代表凭证失效`)), timeoutMs);
    timer.unref();
    req.on('error', (err) => { clearTimeout(timer); err.ttfb_ms = ttfb; reject(err); });
    req.end(data);
  });
}

function summarizeModelResponse(result) {
  const out = { status: result.status, ok: false, text: '', usage: null, stop_reason: null,
    ttfb_ms: result.ttfb_ms, elapsed_ms: result.elapsed_ms };
  let complete = false;
  if (result.status !== 200) {
    try { const v = JSON.parse(result.raw); out.error = v.error?.message || v.message || result.raw.slice(0, 500); }
    catch { out.error = result.raw.slice(0, 500); }
    if (result.status === 429 || result.status === 529) {
      const failure = classifyUpstreamFailure(result.status, result.headers || {}, result.raw);
      out.failure = failure;
      out.error = failure.kind === 'quota'
        ? `上游共享额度已用尽${failure.retry_after_sec ? `（${failure.retry_after_sec}s 后重试）` : ''}：账号与凭证有效，需要等待额度重置或接入自有账号`
        : failure.kind === 'rate_limit' ? `上游限流${failure.retry_after_sec ? `（${failure.retry_after_sec}s 后重试）` : ''}` : out.error;
    }
    return out;
  }
  const event = (e) => {
    if (e.type === 'error') out.error = e.error?.message || 'upstream stream error';
    if (e.type === 'message_start') out.usage = e.message?.usage || null;
    if (e.type === 'content_block_delta' && e.delta?.type === 'text_delta') out.text += e.delta.text || '';
    if (e.type === 'message_delta') {
      out.usage = { ...(out.usage || {}), ...(e.usage || {}) };
      out.stop_reason = e.delta?.stop_reason || out.stop_reason;
    }
    if (e.type === 'message_stop') complete = true;
    if (e.type === 'response.output_text.delta') out.text += e.delta || '';
    if (['response.completed', 'response.incomplete'].includes(e.type)) {
      complete = true; out.usage = e.response?.usage;
      if (!out.text) out.text = (e.response?.output || []).flatMap((item) => item.content || []).filter((c) => c.type === 'output_text').map((c) => c.text).join('');
      out.stop_reason = e.response?.status || e.type;
    }
    if (e.type === 'response.failed') out.error = e.response?.error?.message || 'Responses failed';
  };
  if (result.raw.trimStart().startsWith('{')) {
    try {
      const e = JSON.parse(result.raw);
      if (e.type === 'error' || e.error) out.error = e.error?.message || 'upstream error';
      else if (e.type === 'message' && Array.isArray(e.content)) {
        out.text = e.content.filter((v) => v.type === 'text').map((v) => v.text).join('');
        out.usage = e.usage; out.stop_reason = e.stop_reason; complete = true;
      } else if (e.object === 'response') {
        out.text = (e.output || []).flatMap((item) => item.content || []).filter((c) => c.type === 'output_text').map((c) => c.text).join('');
        out.usage = e.usage; out.stop_reason = e.status;
        complete = ['completed', 'incomplete'].includes(e.status);
      }
    } catch { out.error = '上游响应不是有效 JSON'; }
  } else {
    for (const frame of result.raw.replace(/\r\n/g, '\n').split('\n\n')) {
      const data = frame.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
      if (!data) continue;
      try { event(JSON.parse(data)); } catch { out.error = '上游 SSE 数据无法解析'; }
    }
  }
  out.ok = complete && Boolean(out.text.trim()) && !out.error;
  if (!out.ok && !out.error) out.error = !complete ? '上游流未正常结束' : '没有可见文本，可能输出预算被推理占用；不能认定检测成功';
  return out;
}

async function getDiagnosticCatalog(target) {
  const r = await diagnosticRequest(target, '/v1/models');
  if (r.status !== 200) throw new Error(`模型列表 HTTP ${r.status}: ${r.raw.slice(0, 300)}`);
  const j = JSON.parse(r.raw);
  const rows = Array.isArray(j) ? j : j.data || j.models;
  if (!Array.isArray(rows)) throw new Error('模型列表格式错误');
  return [...new Set(rows.map((v) => typeof v === 'string' ? v : v.id).filter((v) => typeof v === 'string'))];
}

async function checkDiagnosticModel(target, model, args) {
  const maxTokens = args.flags['max-tokens'] === undefined ? (target.diagnostics?.max_tokens || 128) : Number(args.flags['max-tokens']);
  const timeoutSec = args.flags['timeout-sec'] === undefined ? (target.diagnostics?.timeout_sec || 30) : Number(args.flags['timeout-sec']);
  if (!Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > 600) throw new Error('--timeout-sec 必须是 1..600 的整数');
  if (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 8192) throw new Error('--max-tokens 必须是 1..8192 的整数');
  let payload = { model, max_tokens: maxTokens, stream: true,
    messages: [{ role: 'user', content: 'Reply only OK.' }] };
  // 直连需要自己注入；默认经桥接器，让测试真正覆盖转发层的注入处理。
  if (args.flags.direct) payload = injectCC(payload);
  if (modelFamily(model) === 'kimi') payload.output_config = { effort: 'low' };
  const protocol = args.flags.protocol || (target.backend === 'relay' && modelFamily(model) === 'gpt' ? 'responses' : 'messages');
  if (!['messages', 'responses'].includes(protocol)) throw new Error('--protocol 必须是 messages 或 responses');
  if (protocol === 'responses') payload = { model, stream: true, store: false, reasoning: { effort: 'low' }, input: 'Reply only OK.', max_output_tokens: maxTokens };
  const started = Date.now();
  try { return { model, family: modelFamily(model), protocol, ...summarizeModelResponse(await diagnosticRequest(target, '/v1/' + protocol, payload, { timeoutMs: timeoutSec * 1000 })) }; }
  catch (err) { return { model, family: modelFamily(model), protocol, ok: false, status: 0, ttfb_ms: err.ttfb_ms ?? null, elapsed_ms: Date.now() - started, error: err.message, timeout_sec: timeoutSec }; }
}

module.exports = {
  getRelay,
  getSpaceGateway,
  closeSpaceGateway,
  targetCache,
  resolveTarget,
  invalidateTarget,
  probeUpstream,
  requestUpstream,
  readStreamText,
  HOP_BY_HOP,
  mergedHeaders,
  fetchRoster,
  fetchSpaceCredit,
  spaceCreditPath,
  setSpacePool,
  SPACE_POOLS,
  fetchSpaceMembers,
  deleteSpace,
  spaceOwnerTransfer,
  diagnosticTarget,
  diagnosticRequest,
  summarizeModelResponse,
  getDiagnosticCatalog,
  checkDiagnosticModel,
};
