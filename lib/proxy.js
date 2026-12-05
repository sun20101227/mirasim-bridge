'use strict';

const http = require('node:http');
const {
  VERSION,
  isPlainObject,
  effectiveConcurrency,
  secretMatches,
} = require('./config');
const {
  log,
  warn,
  flushFailureLogs,
  bumpHistory,
  recordLatency,
  latencySummary,
} = require('./log');
const {
  hasCC,
  needsCCIdentity,
  hasSampling,
  modelFamily,
  isModelAllowed,
  sanitizeMessagesRequest,
} = require('./models');
const {
  resolveTarget,
  invalidateTarget,
  closeSpaceGateway,
  requestUpstream,
  HOP_BY_HOP,
  mergedHeaders,
  spaceCreditPath,
} = require('./clients');
const { closeIdleRelaySockets } = require('./relay');
const { accountSummary } = require('./accounts');
const panel = require('./panel');
const { normalizeResponses } = require('./responses');
const {
  needsMessagesWire,
  chatCompletionsToMessages,
  responsesToMessages,
} = require('./openai-messages');
const { UsageObservation, storeFor: usageStoreFor } = require('./usage');
const {
  errorPayload,
  fail503,
  fail400,
  failRequest,
  retrySamplingOn400,
  applyTranslationFallbacks,
  rejectUpstreamAuth,
  applyRateBackoff,
  respondModelsRosterFallback,
  respondUpstreamClientError,
  respondModelCatalog,
  respondSpaceCredit,
  respondTranslated,
  respondAggregatedResponses,
  respondNativeStream,
  pipePassthrough,
} = require('./proxy-response');
const {
  SPACE_AGENT_BASELINE_TOKENS,
  spaceSessionKey,
  rememberSpaceSession,
  handleSpaceProxy: runSpaceProxy,
} = require('./proxy-space');

/** 取客户端出示的密钥：x-api-key（Anthropic 习惯，sub2api 走这条）或 Authorization: Bearer */
function presentedKey(req) {
  const x = req.headers['x-api-key'];
  if (typeof x === 'string' && x.trim()) return x.trim();
  const auth = req.headers.authorization;
  if (auth && auth.startsWith('Bearer ')) return auth.slice(7).trim();
  return null;
}

function isRequestDisconnected(req, res) {
  const resObj = res || req?.res;
  return Boolean(
    req?.aborted || req?.destroyed || req?.socket?.destroyed
    || resObj?.destroyed || resObj?.writableEnded || resObj?.closed
  );
}

function waitForSlot(ctx, waitMs, req, res, maxWaiters = 0) {
  if (!(waitMs > 0) || ctx.shuttingDown || isRequestDisconnected(req, res)) return Promise.resolve(false);
  const waiters = ctx.slotWaiters || (ctx.slotWaiters = []);
  if (maxWaiters > 0 && waiters.length >= maxWaiters) return Promise.resolve(false);
  return new Promise((resolve) => {
    const resObj = res || req.res;
    let settled = false;
    const settle = (granted) => {
      if (settled) return false;
      settled = true; clearTimeout(timer);
      req.removeListener('close', gone);
      req.removeListener('aborted', gone);
      if (resObj) resObj.removeListener('close', gone);
      const i = waiters.indexOf(grant); if (i >= 0) waiters.splice(i, 1);
      resolve(granted);
      return granted;
    };
    const grant = (allow = true) => {
      if (!allow || ctx.shuttingDown || isRequestDisconnected(req, resObj)) {
        settle(false);
        return false;
      }
      return settle(true);
    };
    const gone = () => settle(false);
    const timer = setTimeout(() => settle(false), waitMs);
    timer.unref?.();
    req.once('close', gone);
    req.once('aborted', gone);
    if (resObj && !resObj.writableEnded) resObj.once('close', gone);
    waiters.push(grant);
  });
}

function rejectSlotWaiters(ctx) {
  const waiters = ctx?.slotWaiters;
  if (!waiters?.length) return;
  while (waiters.length) waiters.shift()(false);
}

function grantQueuedWaiters(ctx, limit) {
  const waiters = ctx.slotWaiters;
  if (!waiters?.length) return;
  if (ctx.shuttingDown) {
    rejectSlotWaiters(ctx);
    return;
  }
  while (waiters.length && ctx.inflight < limit) {
    if (waiters.shift()()) ctx.inflight++;
  }
}

function releaseSlot(ctx, cfg) {
  ctx.inflight = Math.max(0, ctx.inflight - 1);
  grantQueuedWaiters(ctx, effectiveConcurrency(cfg));
}

function createBridgeServer(cfg, ctx, secret, maxConc) {
  if (typeof secret !== 'string' || !secret.trim()) throw new Error('bridge_secret 必须非空；回环监听也可能被反代到公网');
  const agent = new http.Agent({ keepAlive: true, maxSockets: Math.max(4, maxConc * 2) });

  let lastAuthWarnAt = 0;
  const warnAuthMismatch = (req) => {
    const now = Date.now();
    if (now - lastAuthWarnAt < 30000) return;
    lastAuthWarnAt = now;
    const p = String(req.url || '').split('?')[0];
    warn(`入站鉴权失败（bridge_secret mismatch）：${req.method} ${p} —— 按 sub2api 保护契约返回 503，避免触发账号永久锁定`);
  };

  const server = http.createServer(async (req, res) => {
    if (!ctx.hub) ctx.counters.total++;

    // The HTML shell contains no account data; its API calls use panel key auth.
    if (req.url === '/panel' || req.url.startsWith('/panel/')) return panel.page(res, req.url);
    if (req.url.startsWith('/__panel/')) {
      try { return await panel.handle(req, res, cfg, ctx); }
      catch { return fail503(res, 'panel unavailable'); }
    }

    // --- 入站鉴权（docs/DESIGN.md §2.4 & §8）---
    // Intentionally answers 503 instead of 401/403: sub2api permanently marks non-OAuth
    // apikey accounts as `status=error` on 401/403, whereas 503 stays recoverable.
    let acct = { cfg, ctx };
    if (ctx.hub) {
      const hit = ctx.hub.find(presentedKey(req));
      if (!hit) {
        ctx.counters.total++;
        ctx.counters.rejected++;
        warnAuthMismatch(req);
        return fail503(res, 'bridge_secret mismatch');
      }
      acct = hit;
      acct.ctx.counters.total++;
    } else if (secret && !secretMatches(presentedKey(req), secret)) {
      ctx.counters.rejected++;
      warnAuthMismatch(req);
      return fail503(res, 'bridge_secret mismatch');
    }
    if (ctx.shuttingDown) return fail503(res, 'shutting down');
    if (req.url.startsWith('/__')) {
      try {
        return handleInternal(req, res, acct.cfg, acct.ctx);
      }
      catch { return fail503(res, 'status unavailable'); }
    }
    const { cfg: acfg, ctx: actx } = acct;

    // --- 退避期 ---
    if (Date.now() < actx.backoffUntil) {
      actx.counters.rejected++;
      const left = Math.ceil((actx.backoffUntil - Date.now()) / 1000);
      return fail503(res, `backing off for ${left}s after upstream rate limit`);
    }

    // --- 并发闸门 ---
    const limit = effectiveConcurrency(acfg);
    const maxWaiters = Math.max(16, limit * 8);
    agent.maxSockets = Math.max(agent.maxSockets, 4, limit * 2);
    grantQueuedWaiters(actx, limit);
    let waited = false;
    if (actx.inflight < limit) actx.inflight++;
    else {
      waited = true;
      if (!(await waitForSlot(actx, acfg.forward.queue_wait_ms, req, res, maxWaiters))) {
        if (ctx.shuttingDown || actx.shuttingDown) return fail503(res, 'shutting down');
        if (isRequestDisconnected(req, res)) return;
        actx.counters.rejected++;
        return fail503(res, `over concurrency limit (${limit})`);
      }
    }
    try {
      if (ctx.shuttingDown || actx.shuttingDown) return fail503(res, 'shutting down');
      if (isRequestDisconnected(req, res)) return;
      if (waited && Date.now() < actx.backoffUntil) {
        actx.counters.rejected++;
        const left = Math.ceil((actx.backoffUntil - Date.now()) / 1000);
        return fail503(res, `backing off for ${left}s after upstream rate limit`);
      }
      await handleProxy(req, res, acfg, actx, agent, acfg.forward.replay_buffer_mb * 1024 * 1024);
    } catch (err) {
      actx.counters.err++;
      bumpHistory(actx, 'err');
      fail503(res, `forward failed: ${err.message}`);
    } finally {
      releaseSlot(actx, acfg);
    }
  });

  server.requestTimeout = 120000;
  server.headersTimeout = 15000;
  server.timeout = 0;
  server.keepAliveTimeout = 72_000;
  server.on('connection', (s) => s.setNoDelay(true));
  server.on('close', () => { agent.destroy(); ctx.panel?.close(); });
  return server;
}

function handleInternal(req, res, cfg, ctx) {
  const p = req.url.split('?')[0];
  if (p === '/__live') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    return res.end('{"ok":true}');
  }
  const target = resolveTarget(cfg, {
    preferPid: ctx.keepalive ? ctx.keepalive.pid : null,
    strict: Boolean(ctx.keepalive),
  });
  if (p === '/__health') {
    const ok = Boolean(target) && (!target.relay || target.relay.ready) && (!ctx.keepalive || ctx.keepalive.ready)
      && Date.now() >= ctx.backoffUntil && !ctx.shuttingDown;
    const body = JSON.stringify({ ok, port: target ? target.port : null });
    res.writeHead(ok ? 200 : 503, { 'content-type': 'application/json' });
    return res.end(body);
  }
  if (p === '/__status') {
    const body = JSON.stringify({
      version: VERSION,
      backend: cfg.backend,
      relay: target?.relay ? { ready: target.relay.ready, probe: target.relay.probe || null } : undefined,
      space: target?.space ? {
        node_id: cfg.space.node_id,
        connected: Boolean(target.space.connected),
        ready: Boolean(target.space.connected || (Array.isArray(target.space.catalog) && target.space.catalog.length > 0)),
      } : undefined,
      last_probe_failure: ctx.lastProbeFailure || null,
      roster: ctx.roster ? { fetched_at: ctx.roster.fetched_at, version: ctx.roster.version, served: ctx.roster.served.length } : null,
      quota: ctx.quota || { available: false, stale: true },
      last_stream_error: ctx.lastStreamError || null,
      last_fallback: ctx.lastFallback || null,
      model_fallback: cfg.constraints.model_fallback,
      disabled_models: cfg.constraints.disabled_models,
      local_only: cfg.local_only?.enabled ? {
        enabled: true,
        concurrency: effectiveConcurrency(cfg),
        idle_probe_skipped: ctx.counters.idle_probe_skipped || 0,
        last_upstream_at: ctx.lastUpstreamAt ? new Date(ctx.lastUpstreamAt).toISOString() : null,
      } : { enabled: false },
      sub2api: {
        managed: Boolean(ctx.sm),
        reachable: Boolean(ctx.reachable),
        schedulable: ctx.sm ? ctx.sm.desired : 'unmanaged',
        account_id: ctx.sm?.accountId || null,
      },
      sub2api_codex: ctx.codex?.sm ? { managed: true, reachable: Boolean(ctx.codex.reachable), schedulable: ctx.codex.sm.desired, account_id: ctx.codex.sm.accountId } : { managed: false },
      uptime_sec: Math.round((Date.now() - ctx.startedAt) / 1000),
      target: target ? { port: target.port, token_fp: target.token_fp, is_keepalive: target.is_keepalive } : null,
      keepalive: ctx.keepalive
        ? {
          enabled: true, pid: ctx.keepalive.pid, ready: ctx.keepalive.ready,
          respawns_total: ctx.keepalive.respawnTotal, backoff_step: ctx.keepalive.attempt,
        }
        : { enabled: false },
      inflight: ctx.inflight,
      kimi_inflight: ctx.kimiInflight || 0,
      backoff_sec_left: Math.max(0, Math.ceil((ctx.backoffUntil - Date.now()) / 1000)),
      counters: ctx.counters,
      account: ctx.key || 'main',
      hold: Boolean(ctx.hold),
      history: (ctx.history || []).slice(-60),
      latency: latencySummary(ctx),
      accounts: ctx.hub ? ctx.hub.all().map(accountSummary) : undefined,
    }, null, 2);
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(body);
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end('{"error":"unknown internal endpoint"}');
}

function readBody(req, limit) {
  const cl = req.headers['content-length'];
  if (typeof cl === 'string' && /^\d+$/.test(cl.trim())) {
    const declared = Number(cl.trim());
    if (declared > limit) {
      return Promise.resolve({ body: null, overflow: true, len: declared });
    }
  }
  if (req.aborted || (req.destroyed && !req.readableEnded)) {
    return Promise.reject(new Error('client aborted upload'));
  }
  if (req.readableEnded) {
    return Promise.resolve({ body: Buffer.alloc(0), overflow: false, len: 0 });
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let len = 0;
    let settled = false;
    const cleanup = () => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('aborted', onAborted);
      req.removeListener('close', onClose);
    };
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };
    const onData = (c) => {
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
      len += buf.length;
      if (len > limit) {
        // Fail fast on chunked/streaming overflow instead of draining unbounded
        // bytes while holding a concurrency slot; failRequest(413) handles socket teardown.
        chunks.length = 0;
        req.pause();
        finish(resolve, { body: null, overflow: true, len });
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => finish(resolve, { body: Buffer.concat(chunks, len), overflow: false, len });
    const onError = (err) => finish(reject, err);
    const onAborted = () => finish(reject, new Error('client aborted upload'));
    const onClose = () => { if (!settled) finish(reject, new Error('client aborted upload')); };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
    req.on('close', onClose);
  });
}

function handleSpaceProxy(req, res, cfg, ctx, gateway) {
  return runSpaceProxy(req, res, cfg, ctx, gateway, { readBody, fail503, failRequest });
}

function newProxyState(req, res, cfg, ctx, agent) {
  const st = {
    req, res, cfg, ctx, agent,
    controller: new AbortController(),
    startedAt: Date.now(),
    acctTag: `[${ctx.key || 'main'}]`,
    target: null, headers: null, upRes: null,
    pathname: '/', upstreamPath: req.url, wirePath: '', isResponses: false, isChatCompletions: false, spaceRoute: null,
    outBody: null, cleanBody: null, hadSampling: false, responsesStream: true,
    translatedFrom: null, translatedStream: false, translatedIncludeUsage: true,
    translationFallbacks: [], prefetchedErrorText: null,
    kimiSlot: false, ttfbMs: null, outcome: null, usage: null, attempts: 0,
    gptEffortSource: null, reportedEffort: null,
  };
  st.abort = () => st.controller.abort();
  st.countOk = () => { ctx.counters.ok++; st.outcome = 'ok'; };
  st.countErr = () => { ctx.counters.err++; st.outcome = 'err'; };
  st.observeUsage = (event, type) => {
    st.usage?.accept(event, type);
    const effort = event?.response?.reasoning?.effort;
    if (typeof effort === 'string' && effort.length <= 32) st.reportedEffort = effort;
  };
  return st;
}

function resolveProxyRoute(st) {
  const { req, res, target } = st;
  const pathname = String(req.url || '').split('?')[0].replace(/\/+$/, '') || '/';
  let upstreamPath = req.url;
  if (pathname === '/backend-api/codex/responses' || pathname === '/backend-api/codex/responses/compact') {
    upstreamPath = req.url.replace('/backend-api/codex/', '/v1/');
  } else if (['/responses', '/responses/compact', '/chat/completions', '/messages', '/messages/count_tokens', '/models'].includes(pathname)) {
    upstreamPath = '/v1' + req.url;
  }
  const wirePath = upstreamPath.split('?')[0].replace(/\/+$/, '');
  const isResponses = wirePath === '/v1/responses' || wirePath === '/v1/responses/compact';
  const isChatCompletions = wirePath === '/v1/chat/completions';
  Object.assign(st, { pathname, upstreamPath, wirePath, isResponses, isChatCompletions });
  if (isResponses || isChatCompletions) res.errorFormat = 'openai';
  if (target.relay) {
    const control = ['/v1/models', '/v1/limits', '/v1/model-roster'].includes(wirePath);
    st.spaceRoute = spaceCreditPath(wirePath);
    if (!(control || st.spaceRoute !== null ? req.method === 'GET'
        : req.method === 'POST' && (isResponses || isChatCompletions || ['/v1/messages', '/v1/messages/count_tokens'].includes(wirePath)))) {
      warn(`${st.acctTag} 本地拒绝 400 ${req.method} ${pathname}（不支持的路径）`);
      fail400(res, { message: '直连模式支持 Messages、GPT Responses/compact、Chat Completions（透传），以及 models/limits/model-roster/space-credit' });
      return true;
    }
    st.upstreamPath = wirePath + (req.url.includes('?') ? '?' + req.url.split('?').slice(1).join('?') : '');
    return false;
  }
  let reject = null;
  if (isResponses) reject = 'Responses 需要 backend=relay；session 后端仅支持 Messages';
  else if (isChatCompletions) reject = 'Chat Completions 需要 backend=relay；session 后端（本地 Mirasim 进程）仅暴露 Messages';
  else if (!(req.method === 'GET' && wirePath === '/v1/models')
      && !(req.method === 'POST' && ['/v1/messages', '/v1/messages/count_tokens'].includes(wirePath))) {
    reject = 'session 后端仅支持 POST /v1/messages、/v1/messages/count_tokens 与 GET /v1/models';
  }
  if (reject) { fail400(res, { message: reject }); return true; }
  return false;
}

function prepareProxyBody(st, body) {
  const { req, res, cfg, ctx, target, acctTag, pathname } = st;
  const ce = String(req.headers['content-encoding'] || '').trim().toLowerCase();
  if (ce && ce !== 'identity') {
    fail400(res, { message: '不支持压缩请求体，请发送未压缩 JSON' });
    return true;
  }
  st.outBody = body;
  if (req.method !== 'POST') return false;
  let parsedObj;
  let parseAttempted = false;
  let parseError = null;
  const parse = () => {
    if (!parseAttempted) {
      parseAttempted = true;
      try { parsedObj = JSON.parse(body.toString('utf8')); }
      catch (err) { parsedObj = null; parseError = err; }
    }
    return parsedObj;
  };
  const applyClean = (cleaned, notes) => {
    for (const n of notes) ctx.counters.sanitized[n] = (ctx.counters.sanitized[n] || 0) + 1;
    st.cleanBody = cleaned;
    st.hadSampling = hasSampling(cleaned);
    st.outBody = Buffer.from(JSON.stringify(cleaned));
  };

  if (target.relay && (st.isChatCompletions || (st.isResponses && !st.wirePath.endsWith('/compact')))) {
    const original = parse();
    if (st.isChatCompletions && !isPlainObject(original)) {
      fail400(res, { message: '请求体必须是 JSON 对象' });
      return true;
    }
    if (isPlainObject(original) && needsMessagesWire(original.model)) {
      try {
        const translated = st.isChatCompletions ? chatCompletionsToMessages(original) : responsesToMessages(original);
        if (!hasCC(translated.body.system) && needsCCIdentity(translated.body.model, cfg)) ctx.counters.injected++;
        const { body: cleaned, notes, error } = sanitizeMessagesRequest(translated.body, cfg, { roster: ctx.roster || null });
        if (error) {
          st.countErr();
          warn(`${acctTag} 本地拒绝 400 ${pathname} model=${original.model}：${error.message || error.code || 'invalid'}`);
          fail400(res, error);
          return true;
        }
        st.translatedFrom = st.isChatCompletions ? 'chat_completions' : 'responses';
        st.translatedStream = translated.downstreamStream;
        st.translatedIncludeUsage = translated.includeUsage !== false;
        st.wirePath = '/v1/messages';
        st.upstreamPath = '/v1/messages';
        applyClean(cleaned, notes);
      } catch (err) {
        st.countErr();
        warn(`${acctTag} 协议转换拒绝 400 ${pathname} model=${original.model}：${err.message}`);
        fail400(res, { message: err.message, code: err.code, param: err.param });
        return true;
      }
      return false;
    }
  }

  if (st.isResponses) {
    try {
      const original = parse();
      if (parseError) throw parseError;
      const isGptModel = typeof original?.model === 'string' && original.model.startsWith('gpt-');
      st.gptEffortSource = original?.reasoning?.effort != null ? 'client'
        : Array.isArray(original?.input) && original.input.some(i => i?.type === 'configuration_update' && i.reasoning?.effort != null) ? 'history'
          : (isGptModel && cfg.constraints.gpt_default_effort) ? 'account_default' : 'upstream_default';
      const normalized = normalizeResponses(original, {
        compact: st.wirePath.endsWith('/compact'), allowed: (id) => isModelAllowed(id, cfg),
        defaultEffort: cfg.constraints.gpt_default_effort, own: true,
      });
      st.responsesStream = normalized.downstreamStream;
      st.cleanBody = normalized.body;
      st.outBody = Buffer.from(JSON.stringify(st.cleanBody));
    } catch (err) {
      warn(`${acctTag} 本地拒绝 400 ${pathname}：${err.message}`);
      fail400(res, { message: err.message });
      return true;
    }
    return false;
  }
  if (st.wirePath === '/v1/messages/count_tokens') {
    const parsed = parse();
    if (!isPlainObject(parsed) || !isModelAllowed(parsed.model, cfg)) {
      fail400(res, { message: 'count_tokens 需要允许的 model 和 JSON 对象' });
      return true;
    }
    return false;
  }
  if (st.wirePath === '/v1/messages') {
    const parsed = parse();
    if (!isPlainObject(parsed)) { fail400(res, { message: '请求体必须是 JSON 对象' }); return true; }
    if (!hasCC(parsed.system) && needsCCIdentity(parsed.model, cfg)) ctx.counters.injected++;
    const { body: cleaned, notes, error } = sanitizeMessagesRequest(parsed, cfg, { roster: ctx.roster || null });
    if (error) {
      st.countErr();
      fail400(res, error);
      return true;
    }
    applyClean(cleaned, notes);
  }
  return false;
}

function acquireKimiSlot(st) {
  const { cfg, ctx, cleanBody } = st;
  if (!cleanBody || modelFamily(cleanBody.model) !== 'kimi') return false;
  if ((ctx.kimiInflight || 0) >= effectiveConcurrency(cfg, 'kimi')) {
    ctx.counters.rejected++;
    fail503(st.res, 'Kimi concurrency limit reached; other models remain available');
    return true;
  }
  ctx.kimiInflight = (ctx.kimiInflight || 0) + 1;
  st.kimiSlot = true;
  return false;
}

function buildUpstreamHeaders(st) {
  const { req, target } = st;
  if (st.translatedFrom) {
    return {
      'content-type': 'application/json',
      'anthropic-version': '2023-06-01',
      accept: st.translatedStream ? 'text/event-stream' : 'application/json',
      'accept-encoding': 'identity',
    };
  }
  const headers = {};
  for (const [k, v] of Object.entries(mergedHeaders(req.headers))) {
    const lk = k.toLowerCase();
    if (HOP_BY_HOP.has(lk)) continue;
    if (lk === 'host' || lk === 'content-length') continue;
    if (['x-api-key', 'authorization', 'x-panel-key', 'cookie', 'proxy-authorization'].includes(lk) || lk.startsWith('x-mirasim-')) continue;
    headers[k] = v;
  }
  if (!target.relay) {
    headers.host = `127.0.0.1:${target.port}`;
    headers.authorization = 'Bearer ' + target.token;
  }
  if (st.isResponses) headers.accept = st.wirePath.endsWith('/compact') ? 'application/json' : 'text/event-stream';
  headers['accept-encoding'] = 'identity';
  return headers;
}

function sendUpstream(st, bodyBuf) {
  const { cfg, wirePath } = st;
  if (st.cleanBody && (wirePath === '/v1/messages' || st.isResponses)) {
    st.usage ||= new UsageObservation(wirePath === '/v1/messages' ? 'messages' : wirePath.endsWith('/compact') ? 'compact' : 'responses');
    st.attempts++;
  }
  const h = { ...st.headers };
  if (bodyBuf) h['content-length'] = bodyBuf.length;
  return requestUpstream(st.target, st.agent, {
    method: st.req.method, path: st.upstreamPath, headers: h, body: bodyBuf, model: st.cleanBody?.model,
    signal: st.controller.signal,
    headersTimeout: cfg.forward.upstream_headers_timeout_ms,
    idleTimeout: cfg.forward.upstream_idle_timeout_ms,
  });
}

async function finishProxyRequest(st) {
  const { res, cfg, ctx, cleanBody, usage, attempts, outcome, startedAt } = st;
  if (st.kimiSlot) {
    st.kimiSlot = false;
    ctx.kimiInflight = Math.max(0, (ctx.kimiInflight || 0) - 1);
  }
  res.removeListener('close', st.abort);
  if (st.upRes && !st.upRes.destroyed && (!st.upRes.readableEnded || st.upRes.complete === false)) {
    try { st.upRes.destroy(); } catch { /* already closed */ }
  }
  st.controller.abort();
  if (usage && attempts) {
    if (modelFamily(cleanBody.model) === 'gpt') ctx.lastGptRequest = {
      at: new Date().toISOString(), protocol: usage.protocol, requested: cleanBody.model, served: usage.served,
      sent_effort: cleanBody.reasoning?.effort || cleanBody.output_config?.effort || null,
      effort_source: st.gptEffortSource || 'messages', reported_effort: st.reportedEffort, ok: outcome === 'ok',
      input_items: Array.isArray(cleanBody.input) ? cleanBody.input.length : cleanBody.messages?.length || 0,
      max_output_tokens: cleanBody.max_output_tokens ?? cleanBody.max_tokens ?? null,
      context_management: Boolean(cleanBody.context_management), previous_response: Boolean(cleanBody.previous_response_id),
      reasoning_tokens: usage.snapshot().reasoning_tokens,
    };
    try {
      Promise.resolve(usageStoreFor(cfg, ctx).record({ model: cleanBody.model, served_model: usage.served, protocol: usage.protocol,
        ok: outcome === 'ok', status: res.headersSent ? res.statusCode : null, elapsed_ms: Date.now() - startedAt, attempts, ...usage.snapshot() })).catch(() => {});
    } catch { /* 记账失败绝不影响响应 */ }
  }
  if (outcome) {
    bumpHistory(ctx, outcome);
    if (cleanBody?.model) recordLatency(ctx, cleanBody.model, { at: Date.now(), ok: outcome === 'ok', ttfb: st.ttfbMs, total: Date.now() - startedAt });
  }
}

async function handleProxy(req, res, cfg, ctx, agent, replayLimit) {
  const st = newProxyState(req, res, cfg, ctx, agent);
  if (isRequestDisconnected(req, res)) {
    st.abort();
    return;
  }
  res.once('close', st.abort);
  try {
    const target = resolveTarget(cfg, {
      preferPid: ctx.keepalive ? ctx.keepalive.pid : null,
      strict: Boolean(ctx.keepalive),
    });
    if (!target) {
      st.countErr();
      return fail503(res, 'no live agent session (keepalive down?)');
    }
    if (target.space) return handleSpaceProxy(req, res, cfg, ctx, target.space);
    st.target = target;

    if (resolveProxyRoute(st)) return;
    let { body, overflow } = await readBody(req, replayLimit);
    if (overflow) {
      st.countErr();
      return failRequest(res, {
        code: 'request_too_large',
        message: `request body exceeds forward.replay_buffer_mb (${replayLimit / 1024 / 1024}MB); increase the request body limit in account settings or reduce the request size`,
      }, 413);
    }
    if (prepareProxyBody(st, body)) return;
    body = null;
    if (acquireKimiSlot(st)) return;
    st.headers = buildUpstreamHeaders(st);

    try {
      st.upRes = await sendUpstream(st, st.outBody);
      st.ttfbMs = Date.now() - st.startedAt;
      if (st.cleanBody) st.outBody = null;
    } catch (err) {
      invalidateTarget();
      st.countErr();
      if (!res.destroyed) warn(`${st.acctTag} 转发失败 ${st.pathname} model=${st.cleanBody?.model || '-'}：${err.code || err.message}`);
      return fail503(res, `upstream error: ${err.code || err.message}`);
    }
    if (await retrySamplingOn400(st, sendUpstream)) return;
    if (await applyTranslationFallbacks(st, sendUpstream)) return;

    const status = st.upRes.statusCode;
    ctx.lastUpstreamAt = Date.now();
    if (status >= 200 && status < 300) {
      ctx.lastUpstreamOkAt = Date.now();
      if (ctx.keepalive && target.is_keepalive) ctx.keepalive.authFails = 0;
    }
    if (await rejectUpstreamAuth(st)) return;
    if (await respondModelsRosterFallback(st)) return;
    if (status === 429 || status === 529) applyRateBackoff(st, status, st.upRes.headers);
    if (await respondUpstreamClientError(st)) return;
    if (await respondModelCatalog(st)) return;
    if (await respondSpaceCredit(st)) return;
    if (await respondTranslated(st)) return;
    if (await respondAggregatedResponses(st)) return;
    if (await respondNativeStream(st)) return;
    await pipePassthrough(st);
  } finally {
    await finishProxyRequest(st);
  }
}

function createShutdownHandler(cfg, ctx, { server, registration, stopHealth, exit = (code) => process.exit(code) }) {
  let started = false, finished = false, deadlineTimer;
  let resolveDone;
  const done = new Promise((r) => { resolveDone = r; });
  const accounts = () => (ctx.hub ? ctx.hub.all() : [{ cfg, ctx }]);
  const inflight = () => accounts().reduce((n, a) => n + Math.max(0, Number(a.ctx?.inflight) || 0), 0);
  const safeCall = (fn) => { try { fn?.(); } catch { /* best-effort shutdown cleanup */ } };
  const finish = (forced) => {
    if (finished) return;
    finished = true;
    clearTimeout(deadlineTimer);
    if (forced) warn('退出总超时：强制停止；请检查 sub2api 账号是否已暂停');
    else log('在途请求已排空，退出');
    safeCall(() => ctx.keepalive?.stop());
    for (const a of accounts()) {
      rejectSlotWaiters(a.ctx);
      safeCall(() => closeSpaceGateway(a.cfg));
    }
    rejectSlotWaiters(ctx);
    safeCall(() => closeIdleRelaySockets());
    safeCall(() => server?.closeAllConnections?.());
    resolveDone();
    const grace = forced ? 0 : Math.min(ctx.keepalive ? 3500 : 0, Math.max(0, ctx.shutdownDeadline - Date.now()));
    setTimeout(() => exit(forced ? 1 : 0), grace);
  };
  return async (sig) => {
    if (started) return done;
    started = true;
    ctx.shuttingDown = true;
    for (const a of accounts()) {
      if (a.ctx && a.ctx !== ctx && !a.ctx.shuttingDown) {
        const desc = Object.getOwnPropertyDescriptor(a.ctx, 'shuttingDown');
        if (!desc || desc.writable || desc.set) a.ctx.shuttingDown = true;
      }
      rejectSlotWaiters(a.ctx);
    }
    rejectSlotWaiters(ctx);
    ctx.shutdownDeadline = Date.now() + cfg.shutdown.total_timeout_sec * 1000;
    log(`收到 ${sig}，开始优雅退出`);
    safeCall(() => stopHealth?.());
    safeCall(() => server?.close?.());
    safeCall(() => server?.closeIdleConnections?.());
    deadlineTimer = setTimeout(() => finish(true), cfg.shutdown.total_timeout_sec * 1000);
    await Promise.race([Promise.resolve().then(registration).catch(() => {}), done]);
    if (finished) return;
    const pauses = accounts().flatMap((a) => [a.ctx.sm, a.ctx.codex?.sm].filter(Boolean)
      .map((sm) => Promise.resolve().then(() => sm.pause('优雅退出')).catch((e) => warn(`[${a.key || 'main'}] PAUSE 失败：${e.message}`))));
    if (pauses.length) await Promise.race([Promise.all(pauses), done]);
    if (finished) return;
    const drainUntil = Date.now() + cfg.shutdown.drain_timeout_sec * 1000;
    while (!finished && inflight() > 0 && Date.now() < drainUntil) {
      let pollTimer;
      const waitMs = Math.min(100, Math.max(1, drainUntil - Date.now()));
      try {
        await Promise.race([
          new Promise((r) => { pollTimer = setTimeout(r, waitMs); pollTimer.unref?.(); }),
          done,
        ]);
      } finally {
        clearTimeout(pollTimer);
      }
    }
    if (!finished && inflight() === 0) {
      const flushes = [
        Promise.resolve().then(() => flushFailureLogs()),
        ...accounts().map((a) => a.ctx.usageStore?.queue).filter(Boolean),
      ];
      const flushBudget = Math.min(2000, Math.max(0, ctx.shutdownDeadline - Date.now()));
      if (flushes.length && flushBudget > 0) {
        let flushTimer;
        try {
          await Promise.race([
            Promise.allSettled(flushes),
            new Promise((r) => { flushTimer = setTimeout(r, flushBudget); flushTimer.unref?.(); }),
            done,
          ]);
        } finally {
          clearTimeout(flushTimer);
        }
      }
    }
    finish(inflight() > 0);
  };
}

module.exports = {
  createBridgeServer,
  handleInternal,
  handleProxy,
  handleSpaceProxy,
  createShutdownHandler,
  presentedKey,
  secretMatches,
  errorPayload,
  fail503,
  fail400,
  failRequest,
  waitForSlot,
  releaseSlot,
  readBody,
  spaceSessionKey,
  rememberSpaceSession,
  SPACE_AGENT_BASELINE_TOKENS,
};
