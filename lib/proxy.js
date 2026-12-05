'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const {
  VERSION,
  TRANSLATION_FALLBACK_STEPS,
  isPlainObject,
  effectiveConcurrency,
  secretMatches,
} = require('./config');
const {
  log,
  warn,
  truncLog,
  logFailure,
  bumpHistory,
  recordLatency,
  latencySummary,
} = require('./log');
const {
  hasCC,
  noteServedModel,
  needsCCIdentity,
  hasSampling,
  modelFamily,
  isModelAllowed,
  catalogRows,
  replaceCatalogRows,
  sanitizeMessagesRequest,
  isDeepseekToolRequest,
  DEEPSEEK_TOOLS_HINT,
  upstreamErrorSummary,
  requestShapeSummary,
} = require('./models');
const {
  getRelay,
  resolveTarget,
  invalidateTarget,
  requestUpstream,
  readStreamText,
  HOP_BY_HOP,
  mergedHeaders,
  fetchRoster,
  spaceCreditPath,
} = require('./clients');
const { accountSummary } = require('./accounts');
const panel = require('./panel');
const { normalizeResponses, aggregateResponses } = require('./responses');
const {
  needsMessagesWire,
  chatCompletionsToMessages,
  responsesToMessages,
  messagesJsonToChatCompletion,
  messagesJsonToResponse,
  pipeMessagesToChatCompletions,
  pipeMessagesToResponses,
} = require('./openai-messages');
const { pipeEvents, endWithStreamError, TerminalEvents } = require('./sse');
const { UsageObservation, storeFor: usageStoreFor } = require('./usage');
const spaceMessages = require('./space-messages');
const { summarizeLimits } = require('./quota');
const { summarizeCredit, summarizeNodes } = require('./space-credit');
const { rosterIds } = require('./roster');

/** 取客户端出示的密钥：x-api-key（Anthropic 习惯，sub2api 走这条）或 Authorization: Bearer */
function presentedKey(req) {
  const x = req.headers['x-api-key'];
  if (typeof x === 'string' && x.trim()) return x.trim();
  const auth = req.headers.authorization;
  if (auth && auth.startsWith('Bearer ')) return auth.slice(7).trim();
  return null;
}

function errorPayload(res, error) {
  if (res.errorFormat === 'openai') {
    return { error: { message: error.message, type: error.type, code: error.code ?? null, param: error.param ?? null } };
  }
  return { type: 'error', error: { type: error.type, message: error.message,
    ...(error.code ? { code: error.code } : {}), ...(error.param ? { param: error.param } : {}) } };
}

function fail503(res, reason) {
  if (res.headersSent) { try { res.destroy(); } catch { /* 已断 */ } return; }
  const body = JSON.stringify(errorPayload(res, { type: 'api_error', message: `mirasim-bridge: ${reason}` }));
  res.writeHead(503, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

function fail400(res, error) {
  return failRequest(res, error, 400);
}

function failRequest(res, error, status) {
  if (res.headersSent) { try { res.destroy(); } catch { /* 已断 */ } return; }
  const body = JSON.stringify(errorPayload(res, {
    type: error.type || 'invalid_request_error',
    message: `mirasim-bridge: ${error.message}`,
    code: error.code, param: error.param,
  }));
  const headers = { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) };
  if (status === 413) {
    headers.connection = 'close';
    const req = res.req;
    if (!req || req.complete) {
      res.writeHead(status, headers);
      res.end(body);
      return;
    }
    res.writeHead(status, headers);
    res.shouldKeepAlive = true;
    if ('_last' in res) res._last = false;
    const sock = res.socket || req.socket;
    let closed = false;
    let timer = null;
    const closeReq = () => {
      if (closed) return;
      closed = true;
      if (timer) clearTimeout(timer);
      if (!req.destroyed) { try { req.destroy(); } catch { /* 已断 */ } }
      if (sock && !sock.destroyed) { try { sock.destroy(); } catch { /* 已断 */ } }
    };
    sock?.once('close', () => { closed = true; if (timer) clearTimeout(timer); });
    res.end(body, () => {
      req.resume();
      if (req.complete) setImmediate(closeReq);
      else {
        req.once('end', () => setImmediate(closeReq));
        timer = setTimeout(closeReq, 150);
        timer.unref?.();
      }
    });
    return;
  }
  res.writeHead(status, headers);
  res.end(body);
}

function waitForSlot(ctx, waitMs, req, res) {
  if (!(waitMs > 0)) return Promise.resolve(false);
  return new Promise((resolve) => {
    const waiters = ctx.slotWaiters || (ctx.slotWaiters = []);
    const resObj = res || req.res;
    let settled = false;
    const settle = (granted) => {
      if (settled) return false;
      settled = true; clearTimeout(timer);
      req.removeListener('close', gone);
      if (resObj) resObj.removeListener('close', gone);
      const i = waiters.indexOf(grant); if (i >= 0) waiters.splice(i, 1);
      resolve(granted);
      return true;
    };
    const grant = () => settle(true);
    const gone = () => settle(false);
    const timer = setTimeout(() => settle(false), waitMs);
    timer.unref?.();
    req.once('close', gone);
    if (resObj && !resObj.writableEnded) resObj.once('close', gone);
    waiters.push(grant);
  });
}

function releaseSlot(ctx, cfg) {
  const waiters = ctx.slotWaiters;
  while (waiters?.length && ctx.inflight <= effectiveConcurrency(cfg)) {
    if (waiters.shift()()) return;
  }
  ctx.inflight--;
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
    agent.maxSockets = Math.max(agent.maxSockets, 4, limit * 2);
    if (actx.inflight < limit) actx.inflight++;
    else if (!(await waitForSlot(actx, acfg.forward.queue_wait_ms, req, res))) {
      actx.counters.rejected++;
      return fail503(res, `over concurrency limit (${limit})`);
    }
    try {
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
    if (Number.isSafeInteger(declared) && declared > limit) {
      return Promise.resolve({ body: null, overflow: true, len: declared });
    }
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let len = 0;
    let overflow = false;
    req.on('data', (c) => {
      len += c.length;
      if (len > limit) { overflow = true; chunks.length = 0; return; }
      chunks.push(c);
    });
    req.on('end', () => resolve({ body: overflow ? null : Buffer.concat(chunks), overflow, len }));
    req.on('error', reject);
    req.on('aborted', () => reject(new Error('client aborted upload')));
  });
}

const SPACE_AGENT_BASELINE_TOKENS = 19000;

function spaceSessionKey(cfg, ctx) {
  if (!cfg.space.session_reuse) return null;
  if (effectiveConcurrency(cfg) > 1) return null;
  return ctx.space?.reuseSessionKey || null;
}

function rememberSpaceSession(cfg, ctx, turn) {
  if (!cfg.space.session_reuse || !turn?.sessionKey) return;
  ctx.space ||= {};
  ctx.space.reuseSessionKey = turn.sessionKey;
}

function recordSpaceTurn(ctx, turn, startedAt) {
  bumpHistory(ctx, 'ok');
  if (ctx.space) {
    ctx.space.lastTurn = {
      at: new Date().toISOString(),
      model: turn?.model || null,
      effort: turn?.effort || null,
      session_key: turn?.sessionKey || null,
      tool_calls: turn?.toolCalls || 0,
      usage: turn?.usage || null,
      elapsed_ms: Date.now() - startedAt,
      text_chars: typeof turn?.text === 'string' ? turn.text.length : 0,
    };
  }
  const model = turn?.model || '';
  if (model) recordLatency(ctx, model, { at: Date.now(), ok: true, ttfb: null, total: Date.now() - startedAt });
}

function recordSpaceUsage(cfg, ctx, { requested, turn, startedAt, status }) {
  if (!requested) return;
  try {
    const u = spaceMessages.toUsage(turn?.usage);
    const priced = Number.isFinite(u.input_tokens) && Number.isFinite(u.output_tokens);
    Promise.resolve((cfg._usageStore || usageStoreFor(cfg, ctx)).record({
      model: requested,
      served_model: turn?.model || requested,
      protocol: 'messages',
      ok: Boolean(turn && turn.phase === 'done'),
      status,
      elapsed_ms: Date.now() - startedAt,
      attempts: 1,
      input_tokens: Math.max(0, (u.input_tokens || 0) - (u.cache_read_input_tokens || 0) - (u.cache_creation_input_tokens || 0)),
      output_tokens: u.output_tokens ?? 0,
      cache_read_tokens: u.cache_read_input_tokens || 0,
      cache_write_tokens: u.cache_creation_input_tokens || 0,
      reasoning_tokens: null,
      usage_state: priced ? 'complete' : 'unknown',
    })).catch(() => {});
  } catch { /* 记账失败绝不影响已送达的响应 */ }
}

async function handleSpaceProxy(req, res, cfg, ctx, gateway) {
  const startedAt = Date.now();
  const pathname = String(req.url || '').split('?')[0].replace(/\/+$/, '') || '/';
  const method = req.method;

  if (method === 'GET' && pathname === '/v1/models') {
    let rawModels = null;
    let source = 'space';
    let lastErr = null;
    try {
      rawModels = await gateway.getCatalog();
    } catch (err) {
      lastErr = err;
      if (Array.isArray(gateway.catalog) && gateway.catalog.length) {
        rawModels = gateway.catalog;
        source = 'space-cache';
      } else {
        const roster = await fetchRoster(cfg, ctx).catch(() => null);
        const fallbackIds = roster ? rosterIds(roster) : [];
        if (fallbackIds.length) {
          rawModels = fallbackIds;
          source = 'roster';
          ctx.counters.roster_fallback = (ctx.counters.roster_fallback || 0) + 1;
        }
      }
    }
    if (!rawModels) {
      ctx.counters.err++;
      return fail503(res, `space catalog failed: ${lastErr?.message || 'unavailable'}`);
    }
    let rows;
    try { rows = catalogRows(rawModels); }
    catch {
      ctx.counters.err++;
      return fail503(res, 'invalid space model catalog');
    }
    const data = rows.map((m) => {
      const id = typeof m === 'string' ? m : m.id;
      return { id, object: 'model', created: 0, owned_by: 'mirasim-space' };
    }).filter((m) => m.id && isModelAllowed(m.id, cfg));
    ctx.counters.models_filtered += Math.max(0, rows.length - data.length);
    const body = JSON.stringify({ object: 'list', data });
    ctx.counters.ok++;
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(body),
      'x-mirasim-catalog-source': source,
    });
    return res.end(body);
  }

  if (method === 'GET' && pathname === '/v1/limits') {
    let personal = null;
    try {
      const response = await getRelay(cfg).request({ path: '/v1/limits', signal: AbortSignal.timeout(15000) });
      if (response.statusCode === 200) personal = summarizeLimits(JSON.parse(await readStreamText(response)));
    } catch { /* 未配置 relay 凭证时只有 space 一侧 */ }
    let space = null;
    try {
      const response = await getRelay(cfg).request({
        path: '/v2/machines/' + cfg.space.node_id + '/credit', signal: AbortSignal.timeout(15000),
      });
      if (response.statusCode === 200) space = summarizeCredit(JSON.parse(await readStreamText(response)));
    } catch { /* 读不到就不报数 */ }
    const payload = JSON.stringify({ source: 'mirasim-space', personal, space }, null, 2) + '\n';
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) });
    return res.end(payload);
  }

  if (method === 'POST' && pathname === '/v1/messages/count_tokens') {
    const { body } = await readBody(req, 8 * 1024 * 1024);
    let parsed = null;
    try { parsed = JSON.parse(body.toString('utf8')); } catch { /* 按空算 */ }
    let prompt = '';
    try { prompt = parsed ? spaceMessages.toPrompt(parsed).prompt : ''; } catch { /* 形状不对也照估 */ }
    const payload = JSON.stringify({ input_tokens: Math.ceil(prompt.length / 4) + SPACE_AGENT_BASELINE_TOKENS });
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) });
    return res.end(payload);
  }

  const reject = (error, status = 400) => { ctx.counters.err++; bumpHistory(ctx, 'err'); return failRequest(res, error, status); };
  if (!(method === 'POST' && pathname === '/v1/messages')) {
    return reject({ message: 'backend=space 仅支持 POST /v1/messages、/v1/messages/count_tokens 与 GET /v1/models、/v1/limits' });
  }

  const { body, overflow } = await readBody(req, cfg.forward.replay_buffer_mb * 1024 * 1024);
  if (overflow) return reject({ code: 'request_too_large', message: '请求体超过 forward.replay_buffer_mb 限制' }, 413);

  let parsed;
  try { parsed = JSON.parse(body.toString('utf8')); }
  catch { return reject({ message: '请求体必须是 JSON 对象' }); }
  if (!isPlainObject(parsed)) return reject({ message: '请求体必须是 JSON 对象' });

  let prompt, notes;
  try { ({ prompt, notes } = spaceMessages.toPrompt(parsed)); }
  catch (err) { return reject({ message: err.message }, err.status || 400); }

  const requested = typeof parsed.model === 'string' ? parsed.model : '';
  if (!isModelAllowed(requested, cfg)) return reject({ message: '模型 ' + requested + ' 不在本账号允许的范围内' });

  const controller = new AbortController();
  res.once('close', () => controller.abort());
  const wantsStream = parsed.stream === true;
  const dropped = notes.join('; ');
  const dropHeader = dropped ? { 'x-mirasim-dropped': encodeURIComponent(dropped).slice(0, 900) } : {};
  let stream = null;
  let stopHeartbeat = null;

  try {
    if (wantsStream) {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        ...dropHeader,
      });
      let served = requested;
      stream = new spaceMessages.MessagesStream(() => served, (chunk) => { if (!res.writableEnded) res.write(chunk); });
      const heartbeat = setInterval(() => {
        if (res.writableEnded) return;
        try { res.write(': keepalive' + String.fromCharCode(10, 10)); } catch { /* gone */ }
      }, 15000);
      heartbeat.unref?.();
      stopHeartbeat = () => clearInterval(heartbeat);
      res.once('close', stopHeartbeat);

      const turn = await gateway.runTurn({
        prompt, model: requested, signal: controller.signal,
        sessionKey: spaceSessionKey(cfg, ctx),
        onDelta: (t) => stream.delta(t),
        onUpdate: (field, value) => {
          if (field === 'model') served = value;
          if (field === 'phase' && value === 'streaming') stream.open();
        },
      });
      stream.finish(turn);
      stopHeartbeat();
      ctx.counters.ok++;
      ctx.lastUpstreamOkAt = Date.now();
      rememberSpaceSession(cfg, ctx, turn);
      recordSpaceTurn(ctx, turn, startedAt);
      recordSpaceUsage(cfg, ctx, { requested, turn, startedAt, status: 200 });
      return res.end();
    }

    const turn = await gateway.runTurn({ prompt, model: requested, signal: controller.signal, sessionKey: spaceSessionKey(cfg, ctx) });
    ctx.counters.ok++;
    ctx.lastUpstreamOkAt = Date.now();
    rememberSpaceSession(cfg, ctx, turn);
    recordSpaceTurn(ctx, turn, startedAt);
    recordSpaceUsage(cfg, ctx, { requested, turn, startedAt, status: 200 });
    const payload = JSON.stringify(spaceMessages.toMessage(turn, requested));
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload), ...dropHeader,
    });
    return res.end(payload);
  } catch (err) {
    ctx.counters.err++;
    bumpHistory(ctx, 'err');
    if (requested) recordLatency(ctx, requested, { at: Date.now(), ok: false, ttfb: null, total: Date.now() - startedAt });
    if (err?.aborted || controller.signal.aborted) { if (!res.writableEnded) res.destroy(); return; }
    if (res.headersSent) {
      try {
        if (stream && typeof stream.fail === 'function') stream.fail(err.message, err && err.code);
        else res.write('event: error' + String.fromCharCode(10) + 'data: '
          + JSON.stringify({ type: 'error', error: { type: 'api_error', message: err.message } })
          + String.fromCharCode(10, 10));
        res.end();
      } catch { /* 已断 */ }
      if (typeof stopHeartbeat === 'function') stopHeartbeat();
      return;
    }
    const upstreamStatus = Number(err?.status) || 0;
    const clientFault = upstreamStatus >= 400 && upstreamStatus < 500;
    return failRequest(res, {
      message: err.message,
      code: clientFault ? 'space_upstream_rejected' : 'space_turn_failed',
      ...(clientFault ? { upstream_status: upstreamStatus } : {}),
    }, clientFault ? 400 : 502);
  }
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
  if (req.headers['content-encoding'] && req.headers['content-encoding'] !== 'identity') {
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

function failCreditBalance(st) {
  const { cfg, ctx } = st;
  if (cfg.backoff?.enabled) ctx.backoffUntil = Math.max(ctx.backoffUntil, Date.now() + cfg.backoff.max_sec * 1000);
  st.countErr();
  warn(`${st.acctTag} 上游 400 credit balance —— 转为 503`);
  fail503(st.res, 'upstream credit unavailable');
  return true;
}

async function retrySamplingOn400(st) {
  if (!(st.upRes.statusCode === 400 && st.cleanBody && st.hadSampling)) return false;
  const firstError = await readStreamText(st.upRes);
  if (/credit balance/i.test(firstError)) return failCreditBalance(st);
  if (!/temperature|top_p|top_k/i.test(firstError)) {
    st.countErr();
    const buf = Buffer.from(firstError);
    st.res.writeHead(400, mergedHeaders(st.upRes.headers, { 'content-length': buf.length }));
    st.res.end(buf);
    return true;
  }
  delete st.cleanBody.temperature; delete st.cleanBody.top_p; delete st.cleanBody.top_k;
  st.upRes = await sendUpstream(st, Buffer.from(JSON.stringify(st.cleanBody)));
  st.ctx.counters.sampling_retried++;
  return false;
}

async function applyTranslationFallbacks(st) {
  const enabled = st.cfg.constraints.translation_fallbacks;
  if (!(st.upRes.statusCode === 404 && st.translatedFrom && st.cleanBody && enabled.length)) return false;
  if (isDeepseekToolRequest(st.cleanBody)) return false;
  const body = st.cleanBody;
  let errText = await readStreamText(st.upRes);
  const mutations = {
    'adaptive-thinking': ['补齐 thinking.type=adaptive', () => {
      if (!body.output_config || body.thinking || body.output_config.effort === 'off') return false;
      body.thinking = { type: 'adaptive' };
      return true;
    }],
    'max-tokens-8192': ['降级 max_tokens=8192', () => {
      if (!(body.max_tokens > 8192)) return false;
      body.max_tokens = 8192;
      return true;
    }],
    'remove-reasoning': ['移除 output_config/thinking', () => {
      if (!body.output_config && !body.thinking) return false;
      delete body.output_config;
      delete body.thinking;
      return true;
    }],
  };
  try {
    for (const step of TRANSLATION_FALLBACK_STEPS) {
      if (!enabled.includes(step)) continue;
      if (st.upRes.statusCode !== 404 || !/model_unavailable/i.test(errText)) break;
      const [label, mutate] = mutations[step];
      if (!mutate()) continue;
      st.translationFallbacks.push(step);
      warn(`${st.acctTag} 上游 404 model_unavailable（${label}），自动降级重试 model=${body.model}`);
      st.upRes = await sendUpstream(st, Buffer.from(JSON.stringify(body)));
      errText = st.upRes.statusCode === 404 ? await readStreamText(st.upRes) : null;
    }
  } catch (err) {
    invalidateTarget();
    st.countErr();
    fail503(st.res, `upstream error: ${err.code || err.message}`);
    return true;
  }
  if (st.upRes.statusCode === 404) st.prefetchedErrorText = errText;
  return false;
}

const CREDENTIAL_403 = /ticket|token|signature|unauthori[sz]ed|unauthenticated|credential|expired|login|reauth|invalid[_ ]auth|device/i;

async function rejectUpstreamAuth(st) {
  const status = st.upRes.statusCode;
  if (status !== 401 && status !== 403) return false;
  const { ctx, target, cleanBody, req } = st;
  st.countErr();
  if (!target.relay) {
    invalidateTarget();
    st.upRes.resume();
    warn(`${st.acctTag} 上游 ${status} —— token 可能已失效，作废缓存并返回 503`);
    if (ctx.keepalive && target.is_keepalive) ctx.keepalive.noteUpstreamAuthFail();
    fail503(st.res, `upstream auth failed (${status}); token invalidated`);
    return true;
  }
  let text = '';
  try { text = await readStreamText(st.upRes); } catch { /* 读不到 body 也要回 503 */ }
  const summary = upstreamErrorSummary(text);
  const marker = String(st.upRes.headers['x-mirasim-error'] || '');
  const credential = status === 401 || CREDENTIAL_403.test(`${marker} ${summary}`);
  if (status === 403 && credential) target.relay.invalidateTicket?.();
  const shape = requestShapeSummary(cleanBody, req);
  warn(`${st.acctTag} 上游 ${status} ${st.pathname}${st.translatedFrom ? ` (→${st.wirePath})` : ''} model=${cleanBody?.model || '-'}`
    + `${shape ? ` [${shape}]` : ''}${marker ? ` x-mirasim-error=${marker}` : ''}：${summary || '(空响应)'}`
    + (credential ? ' —— 判定为凭证问题，已作废票据，返回 503' : ' —— 判定为本次请求被拒，保留票据，返回 503'));
  logFailure(st.cfg, { status, ua: req.headers['user-agent'] ?? null, sent: truncLog(cleanBody ?? '(非JSON,未解析)'), upstream: truncLog(text) });
  fail503(st.res, credential
    ? `upstream auth failed (${status}); ticket invalidated`
    : `upstream refused this request (${status})${summary ? `: ${summary}` : ''}`);
  return true;
}

function applyRateBackoff(st, status, headersObj) {
  const { cfg, ctx } = st;
  if (!cfg.backoff?.enabled) {
    warn(`${st.acctTag} 上游 ${status}（本地冷却已关闭，直接透传）`);
    return;
  }
  const sec = status === 429 ? cfg.backoff.on_429_sec : cfg.backoff.on_529_sec;
  const retryAfter = String(headersObj?.['retry-after'] || '');
  const retrySec = /^\d+$/.test(retryAfter) ? Number(retryAfter) : Math.max(0, (Date.parse(retryAfter) - Date.now()) / 1000) || 0;
  const waitSec = cfg.backoff.max_sec > 0 ? Math.min(Math.max(sec, retrySec), cfg.backoff.max_sec) : Math.max(sec, retrySec);
  if (waitSec > 0) ctx.backoffUntil = Math.max(ctx.backoffUntil, Date.now() + waitSec * 1000);
  warn(`${st.acctTag} 上游 ${status} —— 本地退避 ${Math.round(waitSec)}s（同时把状态码透传给 sub2api，它会按 TTL 处理）`);
}

function writeBuffered(st, status, text, extraHeaders = {}) {
  const buf = Buffer.from(text, 'utf8');
  st.res.writeHead(status, mergedHeaders(st.upRes.headers, { ...extraHeaders, 'content-length': buf.length }));
  st.res.end(buf);
  return true;
}

async function respondModelsRosterFallback(st) {
  const { req, res, cfg, ctx, target } = st;
  const status = st.upRes.statusCode;
  if (!(req.method === 'GET' && st.wirePath === '/v1/models' && target.relay && (status === 429 || status >= 500))) return false;
  const text = await readStreamText(st.upRes);
  const roster = await fetchRoster(cfg, ctx).catch(() => null);
  const allIds = roster ? rosterIds(roster) : [];
  const kept = allIds.filter((id) => isModelAllowed(id, cfg));
  if (kept.length) {
    ctx.counters.models_filtered += allIds.length - kept.length;
    ctx.counters.roster_fallback = (ctx.counters.roster_fallback || 0) + 1;
    const out = Buffer.from(JSON.stringify({
      object: 'list',
      data: kept.map((id) => ({ id, object: 'model', created: 0, owned_by: 'mirasim' })),
    }), 'utf8');
    st.countOk();
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': out.length,
      'x-mirasim-catalog-source': 'roster',
    });
    res.end(out);
    return true;
  }
  if (status === 429 || status === 529) applyRateBackoff(st, status, st.upRes.headers);
  st.countErr();
  return writeBuffered(st, status, text);
}

async function respondUpstreamClientError(st) {
  const status = st.upRes.statusCode;
  if (!(status >= 400 && status < 500 && status !== 429 && (st.wirePath === '/v1/messages' || st.isResponses || st.isChatCompletions))) return false;
  const { req, cfg, cleanBody } = st;
  const text = st.prefetchedErrorText !== null ? st.prefetchedErrorText : await readStreamText(st.upRes);
  if (status === 400 && /credit balance/i.test(text)) return failCreditBalance(st);
  const summary = upstreamErrorSummary(text);
  const deepseekTools = status === 404 && /model_unavailable/i.test(text) && isDeepseekToolRequest(cleanBody);
  const shape = requestShapeSummary(cleanBody, req);
  const tried = st.translationFallbacks.length ? ` 已尝试降级=${st.translationFallbacks.join(',')}` : '';
  warn(`${st.acctTag} 上游 ${status} ${st.pathname}${st.translatedFrom ? ` (→${st.wirePath})` : ''} model=${cleanBody?.model || '-'}${shape ? ` [${shape}]` : ''}${tried}：${summary || '(空响应)'}`);
  logFailure(cfg, {
    status, ua: req.headers['user-agent'] ?? null,
    sent: truncLog(cleanBody ?? '(非JSON,未解析)'), upstream: truncLog(text),
  });
  st.countErr();
  if (deepseekTools) {
    warn(`${st.acctTag} deepseek 带 tools 被上游拒绝（已知上游限制，未做降级重试）`);
    let out = text;
    try {
      const j = JSON.parse(text);
      if (isPlainObject(j?.error)) {
        j.error.message = `${DEEPSEEK_TOOLS_HINT} (upstream: ${j.error.message || 'model_unavailable'})`;
        out = JSON.stringify(j);
      }
    } catch { /* 非 JSON 原样返回 */ }
    return writeBuffered(st, status, out, { 'content-type': 'application/json; charset=utf-8', 'x-mirasim-bridge-hint': 'deepseek-tools-unavailable' });
  }
  return writeBuffered(st, status, text);
}

async function respondModelCatalog(st) {
  const { req, res, cfg, ctx, target } = st;
  if (!(req.method === 'GET' && st.wirePath === '/v1/models' && st.upRes.statusCode === 200)) return false;
  const text = await readStreamText(st.upRes);
  try {
    const j = JSON.parse(text);
    const list = catalogRows(j);
    const kept = list.filter((m) => isModelAllowed(typeof m === 'string' ? m : m?.id, cfg));
    const filtered = kept.length !== list.length;
    ctx.counters.models_filtered += list.length - kept.length;
    const out = filtered ? Buffer.from(JSON.stringify(replaceCatalogRows(j, kept)), 'utf8') : Buffer.from(text, 'utf8');
    if (target.relay) target.relay.ready = kept.length > 0;
    st.countOk();
    res.writeHead(200, mergedHeaders(st.upRes.headers, {
      'content-type': 'application/json; charset=utf-8', 'content-length': out.length,
    }));
    res.end(out);
  } catch {
    if (target.relay) target.relay.ready = false;
    st.countErr();
    fail503(res, 'invalid upstream model catalog');
  }
  return true;
}

async function respondSpaceCredit(st) {
  const { req, res, spaceRoute } = st;
  if (!(req.method === 'GET' && spaceRoute)) return false;
  const status = st.upRes.statusCode;
  const text = await readStreamText(st.upRes);
  if (status !== 200) {
    st.countErr();
    return writeBuffered(st, status, text, { 'content-type': 'application/json; charset=utf-8' });
  }
  try {
    const observed_at = new Date().toISOString();
    let out;
    if (spaceRoute.kind === 'seats') {
      out = { source: 'Mirasim /v2/machines/member-seats', observed_at, spaces: summarizeNodes(JSON.parse(text)) };
    } else if (spaceRoute.kind === 'machines') {
      const parsed = JSON.parse(text);
      out = { source: 'Mirasim /v2/machines', observed_at,
        machines: (isPlainObject(parsed) && Array.isArray(parsed.machines) ? parsed.machines : [])
          .filter((m) => isPlainObject(m) && typeof m.nodeId === 'string')
          .map((m) => ({ node_id: m.nodeId, name: typeof m.name === 'string' ? m.name.slice(0, 128) : null,
            platform: typeof m.platform === 'string' ? m.platform : null, online: m.online === true,
            app_version: typeof m.appVersion === 'string' ? m.appVersion.slice(0, 32) : null })) };
    } else {
      out = { source: 'Mirasim /v2/machines/<node>/credit', observed_at, credit: summarizeCredit(JSON.parse(text)) };
    }
    const buf = Buffer.from(JSON.stringify(out, null, 2) + '\n', 'utf8');
    st.countOk();
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': buf.length, 'cache-control': 'no-store' });
    res.end(buf);
  } catch (err) {
    st.countErr();
    fail503(res, `invalid space credit response: ${err.message}`);
  }
  return true;
}

async function streamWithRecovery(st, protocol, run, endLate) {
  const { res, ctx, upRes } = st;
  const requestId = crypto.randomBytes(8).toString('hex');
  const record = (code, details) => {
    ctx.lastStreamError = { code, request_id: requestId, model: String(st.cleanBody?.model || '').slice(0, 160), protocol, at: new Date().toISOString(),
      ...(details ? { upstream_code: details.code, param: details.param } : {}) };
    warn('stream_failure ' + JSON.stringify(ctx.lastStreamError));
  };
  try {
    if (upRes.headers['content-encoding'] && upRes.headers['content-encoding'] !== 'identity') throw Object.assign(Error('unexpected encoding'), { code: 'upstream_stream_encoding' });
    const ok = await run();
    if (ok) st.countOk();
    else { st.countErr(); record('upstream_stream_error'); }
  } catch (err) {
    st.countErr();
    if (!res.destroyed) {
      const code = /^upstream_stream_[a-z_]+$/.test(err.code || '') ? err.code : 'upstream_stream_interrupted';
      record(code, err.upstream);
      if (!res.headersSent) {
        if (err.status === 400 && err.upstream) fail400(res, err.upstream);
        else fail503(res, code);
      } else endLate(code, err.upstream);
    }
  } finally { upRes.destroy(); }
  return true;
}

async function respondTranslated(st) {
  const { res, cfg, ctx, cleanBody, translatedFrom, upRes } = st;
  if (!(upRes.statusCode === 200 && translatedFrom)) return false;
  const fallbackHeaders = st.translationFallbacks.length
    ? { 'x-mirasim-bridge-fallback': st.translationFallbacks.join(', ') }
    : {};
  const model = cleanBody?.model || '';
  if (/text\/event-stream/i.test(upRes.headers['content-type'] || '')) {
    const eventHeaders = {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'x-accel-buffering': 'no',
      ...fallbackHeaders,
    };
    const pipeFn = translatedFrom === 'chat_completions' ? pipeMessagesToChatCompletions : pipeMessagesToResponses;
    return streamWithRecovery(st, translatedFrom, () => pipeFn(upRes, res, {
      model,
      includeUsage: st.translatedIncludeUsage,
      begin: () => res.writeHead(200, eventHeaders),
      firstEventTimeoutMs: cfg.forward.upstream_headers_timeout_ms,
      onServed: (served) => noteServedModel(ctx, cfg, cleanBody?.model, served),
      onEvent: st.observeUsage,
    }), (code, upstream) => {
      if (translatedFrom === 'chat_completions') {
        const error = upstream || { type: 'api_error', code, message: 'mirasim-bridge: ' + code };
        res.end('data: ' + JSON.stringify({ error }) + '\n\n');
      } else endWithStreamError(res, 'responses', code, upstream);
    });
  }
  const raw = await readStreamText(upRes);
  let msg;
  try { msg = JSON.parse(raw); }
  catch {
    st.countErr();
    fail503(res, 'invalid upstream messages response');
    return true;
  }
  try { st.usage?.json(msg); } catch {}
  if (noteServedModel(ctx, cfg, cleanBody?.model, msg?.model)) {
    st.countErr();
    fail503(res, 'upstream_stream_model_fallback');
    return true;
  }
  const converted = translatedFrom === 'chat_completions'
    ? messagesJsonToChatCompletion(msg, model)
    : messagesJsonToResponse(msg, model);
  const out = Buffer.from(JSON.stringify(converted), 'utf8');
  st.countOk();
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': out.length, ...fallbackHeaders });
  res.end(out);
  return true;
}

async function respondAggregatedResponses(st) {
  const { res, cfg, ctx, cleanBody, upRes } = st;
  if (!(upRes.statusCode === 200 && !st.translatedFrom && st.wirePath === '/v1/responses' && !st.responsesStream)) return false;
  const raw = await readStreamText(upRes);
  if (raw.trimStart().startsWith('{')) { try { st.usage?.json(JSON.parse(raw)); } catch {} }
  else { try { new TerminalEvents('responses', st.observeUsage).push(Buffer.from(raw)); } catch {} }
  let response;
  try { response = aggregateResponses(raw); }
  catch (err) {
    st.countErr();
    ctx.lastStreamError = { code: err.code || 'upstream_stream_invalid_response', request_id: crypto.randomBytes(8).toString('hex'),
      model: String(cleanBody?.model || '').slice(0, 160), protocol: 'responses', at: new Date().toISOString(),
      ...(err.upstream ? { upstream_code: err.upstream.code, param: err.upstream.param } : {}) };
    if (err.status === 400 && err.upstream) fail400(res, err.upstream);
    else fail503(res, err.code || 'upstream_stream_invalid_response');
    return true;
  }
  st.observeUsage({ response });
  if (noteServedModel(ctx, cfg, cleanBody?.model, response.model)) {
    st.countErr();
    fail503(res, 'upstream_stream_model_fallback');
    return true;
  }
  const out = Buffer.from(JSON.stringify(response));
  st.countOk();
  res.writeHead(200, mergedHeaders(upRes.headers, { 'content-type': 'application/json', 'content-length': out.length }));
  res.end(out);
  return true;
}

async function respondNativeStream(st) {
  const { req, res, cfg, ctx, cleanBody, upRes, wirePath } = st;
  const status = upRes.statusCode;
  if (!(status === 200 && req.method === 'POST' && /text\/event-stream/i.test(upRes.headers['content-type'] || '')
      && ['/v1/messages', '/v1/responses'].includes(wirePath))) return false;
  const eventHeaders = mergedHeaders(upRes.headers);
  delete eventHeaders['content-length'];
  eventHeaders['x-accel-buffering'] = 'no';
  eventHeaders['cache-control'] = 'no-cache, no-transform';
  const kind = wirePath === '/v1/messages' ? 'messages' : 'responses';
  return streamWithRecovery(st, kind, () => pipeEvents(upRes, res, kind, {
    begin: () => res.writeHead(status, eventHeaders),
    firstEventTimeoutMs: cfg.forward.upstream_headers_timeout_ms,
    onServed: (served) => noteServedModel(ctx, cfg, cleanBody?.model, served),
    onEvent: st.observeUsage,
  }), (code, upstream) => endWithStreamError(res, kind, code, upstream));
}

async function pipePassthrough(st) {
  const { res, upRes, usage } = st;
  const status = upRes.statusCode;
  let usageChunks = [], usageBytes = 0, usageOverflow = false;
  if (usage && status === 200 && (!upRes.headers['content-encoding'] || upRes.headers['content-encoding'] === 'identity')) {
    upRes.on('data', chunk => {
      usageBytes += chunk.length;
      if (usageBytes > 8 * 1024 * 1024) { usageOverflow = true; usageChunks = []; }
      else if (!usageOverflow) usageChunks.push(chunk);
    });
  }
  res.writeHead(status, mergedHeaders(upRes.headers));
  await new Promise((done) => {
    let finished = false;
    const finish = (complete) => {
      if (finished) return;
      finished = true;
      if (complete && usageChunks.length && !usageOverflow) { try { usage.json(JSON.parse(Buffer.concat(usageChunks).toString('utf8'))); } catch {} }
      if (complete && status >= 200 && status < 400) st.countOk(); else st.countErr();
      if (!complete) res.destroy();
      done();
    };
    upRes.once('end', () => finish(true));
    upRes.once('close', () => finish(upRes.complete));
    upRes.once('error', () => finish(false));
    res.once('close', () => { if (!res.writableFinished) finish(false); });
    upRes.pipe(res);
  });
}

async function finishProxyRequest(st) {
  const { res, cfg, ctx, cleanBody, usage, attempts, outcome, startedAt } = st;
  if (st.kimiSlot) ctx.kimiInflight--;
  res.removeListener('close', st.abort);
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
    usageStoreFor(cfg, ctx).record({ model: cleanBody.model, served_model: usage.served, protocol: usage.protocol,
      ok: outcome === 'ok', status: res.headersSent ? res.statusCode : null, elapsed_ms: Date.now() - startedAt, attempts, ...usage.snapshot() });
  }
  if (outcome) {
    bumpHistory(ctx, outcome);
    if (cleanBody?.model) recordLatency(ctx, cleanBody.model, { at: Date.now(), ok: outcome === 'ok', ttfb: st.ttfbMs, total: Date.now() - startedAt });
  }
}

async function handleProxy(req, res, cfg, ctx, agent, replayLimit) {
  const st = newProxyState(req, res, cfg, ctx, agent);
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

    let { body, overflow } = await readBody(req, replayLimit);
    if (overflow) {
      st.countErr();
      return failRequest(res, {
        code: 'request_too_large',
        message: `request body exceeds forward.replay_buffer_mb (${replayLimit / 1024 / 1024}MB); increase the request body limit in account settings or reduce the request size`,
      }, 413);
    }
    if (resolveProxyRoute(st)) return;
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
    if (await retrySamplingOn400(st)) return;
    if (await applyTranslationFallbacks(st)) return;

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
  const inflight = () => accounts().reduce((n, a) => n + a.ctx.inflight, 0);
  const finish = (forced) => {
    if (finished) return;
    finished = true;
    clearTimeout(deadlineTimer);
    if (forced) warn('退出总超时：强制停止；请检查 sub2api 账号是否已暂停');
    else log('在途请求已排空，退出');
    ctx.keepalive?.stop();
    server.closeAllConnections?.();
    resolveDone();
    const grace = forced ? 0 : Math.min(ctx.keepalive ? 3500 : 0, Math.max(0, ctx.shutdownDeadline - Date.now()));
    setTimeout(() => exit(forced ? 1 : 0), grace);
  };
  return async (sig) => {
    if (started) return done;
    started = true;
    ctx.shuttingDown = true;
    ctx.shutdownDeadline = Date.now() + cfg.shutdown.total_timeout_sec * 1000;
    log(`收到 ${sig}，开始优雅退出`);
    stopHealth();
    server.close();
    deadlineTimer = setTimeout(() => finish(true), cfg.shutdown.total_timeout_sec * 1000);
    await Promise.race([Promise.resolve().then(registration).catch(() => {}), done]);
    if (finished) return;
    const pauses = accounts().flatMap((a) => [a.ctx.sm, a.ctx.codex?.sm].filter(Boolean)
      .map((sm) => sm.pause('优雅退出').catch((e) => warn(`[${a.key || 'main'}] PAUSE 失败：${e.message}`))));
    if (pauses.length) await Promise.race([Promise.all(pauses), done]);
    if (finished) return;
    const drainUntil = Date.now() + cfg.shutdown.drain_timeout_sec * 1000;
    while (!finished && inflight() > 0 && Date.now() < drainUntil) await Promise.race([new Promise((r) => setTimeout(r, 100)), done]);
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
  spaceSessionKey,
  rememberSpaceSession,
  SPACE_AGENT_BASELINE_TOKENS,
};
