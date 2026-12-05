'use strict';

const { isPlainObject, effectiveConcurrency } = require('./config');
const { bumpHistory, recordLatency } = require('./log');
const { isModelAllowed, catalogRows } = require('./models');
const { getRelay, readStreamText, fetchRoster } = require('./clients');
const { storeFor: usageStoreFor } = require('./usage');
const spaceMessages = require('./space-messages');
const { summarizeLimits } = require('./quota');
const { summarizeCredit } = require('./space-credit');
const { rosterIds } = require('./roster');

const SPACE_AGENT_BASELINE_TOKENS = 19000;

function spaceSessionKey(cfg, ctx) {
  if (!cfg.space.session_reuse) return null;
  if (effectiveConcurrency(cfg) > 1) return null;
  return ctx.space?.reuseSessionKey || null;
}

function rememberSpaceSession(cfg, ctx, turn) {
  if (!cfg.space.session_reuse || effectiveConcurrency(cfg) > 1 || !turn?.sessionKey) return;
  if (turn.phase && turn.phase !== 'done') return;
  ctx.space ||= {};
  ctx.space.reuseSessionKey = turn.sessionKey;
}

function recordSpaceTurn(ctx, turn, startedAt) {
  bumpHistory(ctx, 'ok');
  if (ctx) {
    ctx.space ||= {};
    ctx.space.lastTurn = {
      at: new Date().toISOString(),
      model: turn?.model || null,
      effort: turn?.effort || null,
      session_key: turn?.sessionKey || null,
      tool_calls: turn?.toolCalls || 0,
      usage: turn?.usage || null,
      elapsed_ms: Math.max(0, Date.now() - startedAt),
      text_chars: typeof turn?.text === 'string' ? turn.text.length : 0,
    };
  }
  const model = turn?.model || '';
  if (model) recordLatency(ctx, model, { at: Date.now(), ok: true, ttfb: null, total: Math.max(0, Date.now() - startedAt) });
}

function recordSpaceUsage(cfg, ctx, { requested, turn, startedAt, status }) {
  if (!requested) return;
  try {
    const u = spaceMessages.toUsage(turn?.usage);
    const hasUsage = Boolean(turn?.usage && typeof turn.usage === 'object'
      && (Number.isFinite(turn.usage.contextUsedTokens) || Number.isFinite(turn.usage.inputTokens) || Number.isFinite(turn.usage.outputTokens)));
    Promise.resolve((cfg._usageStore || usageStoreFor(cfg, ctx)).record({
      model: requested,
      served_model: turn?.model || requested,
      protocol: 'messages',
      ok: Boolean(turn && turn.phase === 'done'),
      status,
      elapsed_ms: Math.max(0, Date.now() - startedAt),
      attempts: 1,
      input_tokens: Math.max(0, (u.input_tokens || 0) - (u.cache_read_input_tokens || 0) - (u.cache_creation_input_tokens || 0)),
      output_tokens: u.output_tokens ?? 0,
      cache_read_tokens: u.cache_read_input_tokens || 0,
      cache_write_tokens: u.cache_creation_input_tokens || 0,
      reasoning_tokens: null,
      usage_state: hasUsage ? 'complete' : 'unknown',
    })).catch(() => {});
  } catch { /* 记账失败绝不影响已送达的响应 */ }
}

async function handleSpaceProxy(req, res, cfg, ctx, gateway, { readBody, fail503, failRequest }) {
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
    const [personalRes, spaceRes] = await Promise.allSettled([
      getRelay(cfg).request({ path: '/v1/limits', signal: AbortSignal.timeout(15000) }).then(async (response) => {
        if (response.statusCode !== 200) { response.resume(); return null; }
        return summarizeLimits(JSON.parse(await readStreamText(response)));
      }),
      getRelay(cfg).request({ path: '/v2/machines/' + cfg.space.node_id + '/credit', signal: AbortSignal.timeout(15000) }).then(async (response) => {
        if (response.statusCode !== 200) { response.resume(); return null; }
        return summarizeCredit(JSON.parse(await readStreamText(response)));
      }),
    ]);
    const personal = personalRes.status === 'fulfilled' ? personalRes.value : null;
    const space = spaceRes.status === 'fulfilled' ? spaceRes.value : null;
    if (res.destroyed || res.writableEnded) return;
    const payload = JSON.stringify({ source: 'mirasim-space', personal, space }, null, 2) + '\n';
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) });
    return res.end(payload);
  }

  if (method === 'POST' && pathname === '/v1/messages/count_tokens') {
    const { body, overflow } = await readBody(req, 8 * 1024 * 1024);
    if (overflow) return failRequest(res, { code: 'request_too_large', message: '请求体超过 8MB 限制' }, 413);
    let parsed = null;
    try { parsed = body ? JSON.parse(body.toString('utf8')) : null; } catch { /* 按空算 */ }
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
  const onClose = () => controller.abort();
  if (res.destroyed || res.closed) controller.abort();
  else res.once('close', onClose);
  const wantsStream = parsed.stream === true;
  const dropped = notes.join('; ');
  const dropHeader = dropped ? { 'x-mirasim-dropped': encodeURIComponent(dropped).slice(0, 900) } : {};
  const usedSessionKey = spaceSessionKey(cfg, ctx);
  let stream = null;
  let stopHeartbeat = null;

  try {
    if (wantsStream) {
      let served = requested;
      let streamStarted = false;
      const startResponse = () => {
        if (streamStarted || res.headersSent || res.destroyed || res.writableEnded) return;
        streamStarted = true;
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          'x-accel-buffering': 'no',
          connection: 'keep-alive',
          ...dropHeader,
        });
        const heartbeat = setInterval(() => {
          if (res.writableEnded || res.destroyed) return;
          try { res.write(': keepalive' + String.fromCharCode(10, 10)); } catch { /* gone */ }
        }, 15000);
        heartbeat.unref?.();
        stopHeartbeat = () => { clearInterval(heartbeat); stopHeartbeat = null; };
      };
      stream = new spaceMessages.MessagesStream(() => served, (chunk) => {
        if (res.writableEnded || res.destroyed) return;
        startResponse();
        if (!res.writableEnded && !res.destroyed) {
          try { res.write(chunk); } catch { /* gone */ }
        }
      });

      const turn = await gateway.runTurn({
        prompt, model: requested, signal: controller.signal,
        sessionKey: usedSessionKey,
        onDelta: (t, kind) => {
          if (kind === 'reasoning') stream.open();
          else stream.delta(t);
        },
        onUpdate: (field, value) => {
          if (field === 'model') served = value;
          if (field === 'phase' && value === 'streaming') stream.open();
        },
      });
      stream.finish(turn);
      ctx.counters.ok++;
      ctx.lastUpstreamOkAt = Date.now();
      rememberSpaceSession(cfg, ctx, turn);
      recordSpaceTurn(ctx, turn, startedAt);
      recordSpaceUsage(cfg, ctx, { requested, turn, startedAt, status: 200 });
      if (!res.writableEnded && !res.destroyed) res.end();
      return;
    }

    const turn = await gateway.runTurn({ prompt, model: requested, signal: controller.signal, sessionKey: usedSessionKey });
    ctx.counters.ok++;
    ctx.lastUpstreamOkAt = Date.now();
    rememberSpaceSession(cfg, ctx, turn);
    recordSpaceTurn(ctx, turn, startedAt);
    recordSpaceUsage(cfg, ctx, { requested, turn, startedAt, status: 200 });
    if (res.writableEnded || res.destroyed) return;
    const payload = JSON.stringify(spaceMessages.toMessage(turn, requested));
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload), ...dropHeader,
    });
    return res.end(payload);
  } catch (err) {
    if (usedSessionKey && ctx.space?.reuseSessionKey === usedSessionKey) {
      ctx.space.reuseSessionKey = null;
    }
    ctx.counters.err++;
    bumpHistory(ctx, 'err');
    if (requested) recordLatency(ctx, requested, { at: Date.now(), ok: false, ttfb: null, total: Math.max(0, Date.now() - startedAt) });
    if (err?.aborted || controller.signal.aborted) { if (!res.writableEnded) res.destroy(); return; }
    if (res.headersSent) {
      try {
        if (stream && typeof stream.fail === 'function') stream.fail(err.message, err && err.code);
        else if (!res.writableEnded && !res.destroyed) res.write('event: error' + String.fromCharCode(10) + 'data: '
          + JSON.stringify({ type: 'error', error: { type: 'api_error', message: err.message } })
          + String.fromCharCode(10, 10));
        if (!res.writableEnded && !res.destroyed) res.end();
      } catch { /* 已断 */ }
      return;
    }
    const upstreamStatus = Number(err?.status) || 0;
    const clientFault = upstreamStatus >= 400 && upstreamStatus < 500;
    return failRequest(res, {
      message: err.message,
      code: clientFault ? 'space_upstream_rejected' : 'space_turn_failed',
      ...(clientFault ? { upstream_status: upstreamStatus } : {}),
    }, clientFault ? 400 : 502);
  } finally {
    if (typeof stopHeartbeat === 'function') stopHeartbeat();
    stream?.close?.();
    res.removeListener('close', onClose);
  }
}

module.exports = {
  SPACE_AGENT_BASELINE_TOKENS,
  spaceSessionKey,
  rememberSpaceSession,
  recordSpaceTurn,
  recordSpaceUsage,
  handleSpaceProxy,
};
