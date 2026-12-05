'use strict';

const crypto = require('node:crypto');
const { TRANSLATION_FALLBACK_STEPS, isPlainObject } = require('./config');
const { warn, truncLog, logFailure } = require('./log');
const {
  noteServedModel,
  isModelAllowed,
  catalogRows,
  replaceCatalogRows,
  isDeepseekToolRequest,
  DEEPSEEK_TOOLS_HINT,
  upstreamErrorSummary,
  requestShapeSummary,
} = require('./models');
const {
  invalidateTarget,
  readStreamText,
  mergedHeaders,
  fetchRoster,
} = require('./clients');
const { aggregateResponses } = require('./responses');
const {
  messagesJsonToChatCompletion,
  messagesJsonToResponse,
  pipeMessagesToChatCompletions,
  pipeMessagesToResponses,
} = require('./openai-messages');
const { pipeEvents, endWithStreamError, TerminalEvents } = require('./sse');
const { summarizeCredit, summarizeNodes } = require('./space-credit');
const { rosterIds } = require('./roster');

const CREDENTIAL_403 = /ticket|token|signature|unauthori[sz]ed|unauthenticated|credential|expired|login|reauth|invalid[_ ]auth|device/i;

function errorPayload(res, error) {
  if (res.errorFormat === 'openai') {
    return { error: { message: error.message, type: error.type, code: error.code ?? null, param: error.param ?? null } };
  }
  return {
    type: 'error',
    error: {
      type: error.type,
      message: error.message,
      ...(error.code ? { code: error.code } : {}),
      ...(error.param ? { param: error.param } : {}),
    },
  };
}

function normalizedEncoding(headers) {
  return String(headers?.['content-encoding'] || '').trim().toLowerCase();
}

function isClosedResponse(res) {
  return Boolean(res.destroyed || res.writableEnded);
}

function fail503(res, reason) {
  if (isClosedResponse(res)) return;
  if (res.headersSent) { try { res.destroy(); } catch { /* 已断 */ } return; }
  const body = JSON.stringify(errorPayload(res, { type: 'api_error', message: `mirasim-bridge: ${reason}` }));
  res.writeHead(503, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

function fail400(res, error) {
  return failRequest(res, error, 400);
}

function failRequest(res, error, status) {
  if (isClosedResponse(res)) return;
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
    const onReqEnd = () => setImmediate(closeReq);
    const onReqErr = () => closeReq();
    const cleanup = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      req.removeListener('end', onReqEnd);
      req.removeListener('error', onReqErr);
      sock?.removeListener('close', onSockClose);
    };
    const onSockClose = () => { closed = true; cleanup(); };
    const closeReq = () => {
      if (closed) return;
      closed = true;
      cleanup();
      if (!req.destroyed) { try { req.destroy(); } catch { /* 已断 */ } }
      if (sock && !sock.destroyed) { try { sock.destroy(); } catch { /* 已断 */ } }
    };
    sock?.once('close', onSockClose);
    timer = setTimeout(closeReq, 1000);
    timer.unref?.();
    res.end(body, () => {
      if (closed || sock?.destroyed) { closeReq(); return; }
      if (timer) { clearTimeout(timer); timer = null; }
      req.once('error', onReqErr);
      req.resume();
      if (req.complete) setImmediate(closeReq);
      else {
        req.once('end', onReqEnd);
        timer = setTimeout(closeReq, 150);
        timer.unref?.();
      }
    });
    return;
  }
  res.writeHead(status, headers);
  res.end(body);
}

function failCreditBalance(st) {
  const { cfg, ctx } = st;
  if (cfg.backoff?.enabled) ctx.backoffUntil = Math.max(ctx.backoffUntil, Date.now() + cfg.backoff.max_sec * 1000);
  st.countErr();
  warn(`${st.acctTag} 上游 400 credit balance —— 转为 503`);
  fail503(st.res, 'upstream credit unavailable');
  return true;
}

async function retrySamplingOn400(st, sendUpstream) {
  if (!(st.upRes.statusCode === 400 && st.cleanBody && st.hadSampling)) return false;
  let firstError;
  try {
    firstError = await readStreamText(st.upRes);
  } catch (err) {
    invalidateTarget();
    st.countErr();
    if (!st.res.destroyed) warn(`${st.acctTag} 转发失败 ${st.pathname} model=${st.cleanBody?.model || '-'}：${err.code || err.message}`);
    fail503(st.res, `upstream error: ${err.code || err.message}`);
    return true;
  }
  if (/credit balance/i.test(firstError)) return failCreditBalance(st);
  if (!/temperature|top_p|top_k/i.test(firstError)) {
    st.countErr();
    return writeBuffered(st, 400, firstError);
  }
  delete st.cleanBody.temperature; delete st.cleanBody.top_p; delete st.cleanBody.top_k;
  try {
    st.upRes = await sendUpstream(st, Buffer.from(JSON.stringify(st.cleanBody)));
  } catch (err) {
    invalidateTarget();
    st.countErr();
    if (!st.res.destroyed) warn(`${st.acctTag} 采样降级重试失败 ${st.pathname} model=${st.cleanBody?.model || '-'}：${err.code || err.message}`);
    fail503(st.res, `upstream error: ${err.code || err.message}`);
    return true;
  }
  st.ctx.counters.sampling_retried++;
  return false;
}

async function applyTranslationFallbacks(st, sendUpstream) {
  const enabled = st.cfg.constraints.translation_fallbacks;
  if (!(st.upRes.statusCode === 404 && st.translatedFrom && st.cleanBody && enabled.length)) return false;
  if (isDeepseekToolRequest(st.cleanBody)) return false;
  const body = st.cleanBody;
  let errText;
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
    errText = await readStreamText(st.upRes);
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
  const retryAfter = String(headersObj?.['retry-after'] || '').trim();
  const parsedRetry = /^\d+$/.test(retryAfter) ? Number(retryAfter) : Math.max(0, (Date.parse(retryAfter) - Date.now()) / 1000);
  const retrySec = Number.isFinite(parsedRetry) && parsedRetry > 0 ? Math.min(parsedRetry, 86400) : 0;
  const waitSec = cfg.backoff.max_sec > 0 ? Math.min(Math.max(sec, retrySec), cfg.backoff.max_sec) : Math.max(sec, retrySec);
  if (waitSec > 0) ctx.backoffUntil = Math.max(ctx.backoffUntil, Date.now() + waitSec * 1000);
  warn(`${st.acctTag} 上游 ${status} —— 本地退避 ${Math.round(waitSec)}s（同时把状态码透传给 sub2api，它会按 TTL 处理）`);
}

function writeBuffered(st, status, text, extraHeaders = {}) {
  if (isClosedResponse(st.res) || st.res.headersSent) return true;
  const buf = Buffer.from(text, 'utf8');
  const headers = mergedHeaders(st.upRes.headers, { ...extraHeaders, 'content-encoding': undefined, 'content-length': buf.length });
  delete headers['content-encoding'];
  st.res.writeHead(status, headers);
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
    ctx.counters.models_filtered = (ctx.counters.models_filtered || 0) + (allIds.length - kept.length);
    ctx.counters.roster_fallback = (ctx.counters.roster_fallback || 0) + 1;
    if (isClosedResponse(res) || res.headersSent) { st.countErr(); return true; }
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
    ctx.counters.models_filtered = (ctx.counters.models_filtered || 0) + (list.length - kept.length);
    const out = filtered ? Buffer.from(JSON.stringify(replaceCatalogRows(j, kept)), 'utf8') : Buffer.from(text, 'utf8');
    if (target.relay) target.relay.ready = kept.length > 0;
    if (isClosedResponse(res) || res.headersSent) { st.countErr(); return true; }
    st.countOk();
    const headers = mergedHeaders(st.upRes.headers, {
      'content-encoding': undefined,
      'content-type': 'application/json; charset=utf-8',
      'content-length': out.length,
    });
    delete headers['content-encoding'];
    res.writeHead(200, headers);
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
      out = {
        source: 'Mirasim /v2/machines',
        observed_at,
        machines: (isPlainObject(parsed) && Array.isArray(parsed.machines) ? parsed.machines : [])
          .filter((m) => isPlainObject(m) && typeof m.nodeId === 'string')
          .map((m) => ({
            node_id: m.nodeId,
            name: typeof m.name === 'string' ? m.name.slice(0, 128) : null,
            platform: typeof m.platform === 'string' ? m.platform : null,
            online: m.online === true,
            app_version: typeof m.appVersion === 'string' ? m.appVersion.slice(0, 32) : null,
          })),
      };
    } else {
      out = { source: 'Mirasim /v2/machines/<node>/credit', observed_at, credit: summarizeCredit(JSON.parse(text)) };
    }
    if (isClosedResponse(res) || res.headersSent) { st.countErr(); return true; }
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
    ctx.lastStreamError = {
      code,
      request_id: requestId,
      model: String(st.cleanBody?.model || '').slice(0, 160),
      protocol,
      at: new Date().toISOString(),
      ...(details ? { upstream_code: details.code, param: details.param } : {}),
    };
    warn('stream_failure ' + JSON.stringify(ctx.lastStreamError));
  };
  try {
    const ce = normalizedEncoding(upRes.headers);
    if (ce && ce !== 'identity') {
      throw Object.assign(Error('unexpected encoding'), { code: 'upstream_stream_encoding' });
    }
    const ok = await run();
    if (ok) st.countOk();
    else { st.countErr(); record('upstream_stream_error'); }
  } catch (err) {
    st.countErr();
    const clientGone = err?.code === 'client_disconnected' || st.controller?.signal?.aborted || isClosedResponse(res);
    if (clientGone) {
      if (!isClosedResponse(res)) { try { res.destroy(); } catch { /* 已断 */ } }
    } else {
      const code = /^upstream_stream_[a-z_]+$/.test(err?.code || '') ? err.code : 'upstream_stream_interrupted';
      record(code, err?.upstream);
      if (!res.headersSent) {
        if (err?.status === 400 && err?.upstream) fail400(res, err.upstream);
        else fail503(res, code);
      } else endLate(code, err?.upstream);
    }
  } finally {
    if (!upRes.destroyed && (!upRes.readableEnded || upRes.complete === false)) upRes.destroy();
  }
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
        if (!isClosedResponse(res)) res.end('data: ' + JSON.stringify({ error }) + '\n\n');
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
  if (isClosedResponse(res) || res.headersSent) { st.countErr(); return true; }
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
    ctx.lastStreamError = {
      code: err.code || 'upstream_stream_invalid_response',
      request_id: crypto.randomBytes(8).toString('hex'),
      model: String(cleanBody?.model || '').slice(0, 160),
      protocol: 'responses',
      at: new Date().toISOString(),
      ...(err.upstream ? { upstream_code: err.upstream.code, param: err.upstream.param } : {}),
    };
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
  if (isClosedResponse(res) || res.headersSent) { st.countErr(); return true; }
  const out = Buffer.from(JSON.stringify(response));
  st.countOk();
  const headers = mergedHeaders(upRes.headers, {
    'content-encoding': undefined,
    'content-type': 'application/json',
    'content-length': out.length,
  });
  delete headers['content-encoding'];
  res.writeHead(200, headers);
  res.end(out);
  return true;
}

async function respondNativeStream(st) {
  const { req, res, cfg, ctx, cleanBody, upRes, wirePath } = st;
  const status = upRes.statusCode;
  if (!(status === 200 && req.method === 'POST' && /text\/event-stream/i.test(upRes.headers['content-type'] || '')
      && ['/v1/messages', '/v1/responses'].includes(wirePath))) return false;
  const eventHeaders = mergedHeaders(upRes.headers, {
    'content-length': undefined,
    'x-accel-buffering': 'no',
    'cache-control': 'no-cache, no-transform',
  });
  delete eventHeaders['content-length'];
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
  if (isClosedResponse(res)) {
    st.countErr();
    if (!upRes.destroyed) upRes.destroy();
    return;
  }
  if (upRes.destroyed && !upRes.readableEnded) {
    st.countErr();
    fail503(res, 'upstream_stream_interrupted');
    return;
  }
  let usageChunks = [], usageBytes = 0, usageOverflow = false;
  const ce = normalizedEncoding(upRes.headers);
  const captureUsage = Boolean(usage && status === 200 && (!ce || ce === 'identity'));
  const onData = captureUsage ? (chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    usageBytes += buf.length;
    if (usageBytes > 8 * 1024 * 1024) { usageOverflow = true; usageChunks = []; }
    else if (!usageOverflow) usageChunks.push(buf);
  } : null;
  res.writeHead(status, mergedHeaders(upRes.headers));
  await new Promise((done) => {
    let finished = false;
    let upEnded = Boolean(upRes.readableEnded);
    const noopError = () => {};
    const cleanup = () => {
      if (onData) upRes.removeListener('data', onData);
      upRes.removeListener('end', onUpEnd);
      upRes.removeListener('close', onUpClose);
      upRes.removeListener('error', onUpError);
      res.removeListener('finish', onResFinish);
      res.removeListener('close', onResClose);
      res.removeListener('error', onResError);
    };
    const finish = (complete) => {
      if (finished) return;
      finished = true;
      cleanup();
      if (complete && usageChunks.length && !usageOverflow) {
        try { usage.json(JSON.parse(Buffer.concat(usageChunks, usageBytes).toString('utf8'))); } catch {}
      }
      usageChunks = [];
      if (complete && status >= 200 && status < 400) st.countOk(); else st.countErr();
      if (!complete) {
        try { upRes.unpipe(res); } catch { /* already unpiped */ }
        if (!upRes.destroyed && (!upRes.readableEnded || upRes.complete === false)) {
          upRes.on('error', noopError);
          try { upRes.destroy(); } catch { /* 已断 */ }
        }
        if (!res.destroyed) { try { res.destroy(); } catch { /* 已断 */ } }
      }
      done();
    };
    const onUpEnd = () => { upEnded = true; };
    const onUpClose = () => { if (!upEnded) finish(false); };
    const onUpError = () => finish(false);
    const onResFinish = () => finish(upEnded);
    const onResClose = () => { if (!res.writableFinished) finish(false); };
    const onResError = () => finish(false);
    if (onData) upRes.on('data', onData);
    upRes.once('end', onUpEnd);
    upRes.once('close', onUpClose);
    upRes.once('error', onUpError);
    res.once('finish', onResFinish);
    res.once('close', onResClose);
    res.once('error', onResError);
    if (upEnded) res.end();
    else upRes.pipe(res);
  });
}

module.exports = {
  errorPayload,
  fail503,
  fail400,
  failRequest,
  failCreditBalance,
  retrySamplingOn400,
  applyTranslationFallbacks,
  rejectUpstreamAuth,
  applyRateBackoff,
  writeBuffered,
  respondModelsRosterFallback,
  respondUpstreamClientError,
  respondModelCatalog,
  respondSpaceCredit,
  streamWithRecovery,
  respondTranslated,
  respondAggregatedResponses,
  respondNativeStream,
  pipePassthrough,
};
