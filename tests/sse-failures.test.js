'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const b = require('../mirasim-bridge');
const { TerminalEvents, parseEventFrame, responseFailure, waitForDrain, pipeEvents } = require('../lib/sse');
const { streamWithRecovery, respondNativeStream } = require('../lib/proxy-response');
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const close = (s) => new Promise((r) => { s.close(r); s.closeAllConnections(); });
const frame = (data) => 'data: ' + JSON.stringify(data) + '\n\n';
const start = frame({ type: 'message_start', message: { id: 'mock', content: [], usage: {} } });

test('SSE failures are explicit, never fake a successful finish or replay inference', async (t) => {
  let mode, calls = 0;
  const upstream = http.createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    calls++;
    res.writeHead(200, { 'content-type': 'text/event-stream', ...(mode === 'encoded' ? { 'content-encoding': 'gzip' } : {}) });
    if (mode === 'empty') return res.end();
    if (mode === 'comments') return res.end(': ping\n\ndata: {"type":"ping"}\n\n');
    if (mode === 'error') return res.end('event: error\ndata: {"error":{"message":"secret upstream body","type":"api_error"}}\n\n');
    if (mode === 'json') return res.end('data: invalid json\n\n');
    if (mode === 'wrong-protocol') return res.end(frame({ choices: [{ delta: { content: 'Wrong protocol' }, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n');
    if (mode === 'encoded') return res.end('not decodable as SSE');
    if (mode === 'heartbeat') {
      res.write(': ping\n\n'); const timer = setInterval(() => res.write(': ping\n\n'), 10);
      res.on('close', () => clearInterval(timer)); return;
    }
    res.write(start);
    if (mode === 'valid-tool') return res.end(frame({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't', name: 'tool', input: {} } })
      + frame({ type: 'content_block_stop', index: 0 }) + frame({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 1 } })
      + frame({ type: 'message_stop' }));
    const timer = setTimeout(() => {
      if (mode === 'late-error') res.end(frame({ type: 'error', error: { type: 'api_error', message: 'failed after start' } }));
      else if (mode === 'tcp-reset') res.destroy();
      else res.end(frame({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'partial' } }));
    }, 25);
    res.on('close', () => clearTimeout(timer));
  });
  const upPort = await listen(upstream);
  const cfg = b.deepMerge({}, b.DEFAULT_CONFIG); cfg.forward.upstream_headers_timeout_ms = 150;
  const ctx = { startedAt: Date.now(), inflight: 0, backoffUntil: 0, counters: { total: 0, ok: 0, err: 0, rejected: 0, injected: 0, sanitized: {} } };
  const server = b.createBridgeServer(cfg, ctx, 'bridge-key', 2), port = await listen(server);
  const call = async () => {
    b.targetCache.at = Date.now(); b.targetCache.value = { port: upPort, basePath: '', token: 'mock' };
    const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, { method: 'POST', headers: { 'x-api-key': 'bridge-key' },
      body: JSON.stringify({ model: 'claude-test', stream: true, messages: [{ role: 'user', content: 'hi' }] }), signal: AbortSignal.timeout(3000) });
    return { status: res.status, body: await res.text(), headers: res.headers };
  };
  try {
    for (const [scenario, code] of [['empty', 'empty'], ['comments', 'empty'], ['error', 'error'], ['json', 'invalid_json'], ['wrong-protocol', 'protocol_mismatch'], ['encoded', 'encoding'], ['heartbeat', 'first_event_timeout']]) {
      await t.test(scenario + ' returns 503 before committing streaming headers', async () => {
        mode = scenario; const before = calls, result = await call();
        assert.equal(result.status, 503); assert.match(result.body, new RegExp('upstream_stream_' + code));
        assert.ok(!result.body.includes('secret upstream body'));
        assert.equal(result.headers.get('x-bridge-request-id'), null, 'do not expose an implementation-specific bridge header');
        assert.match(ctx.lastStreamError.request_id, /^[a-f0-9]{16}$/);
        assert.equal(calls, before + 1); assert.equal(ctx.inflight, 0);
      });
    }
    for (const scenario of ['truncated', 'tcp-reset', 'late-error']) {
      await t.test(scenario + ' emits a protocol error after streaming starts', async () => {
        mode = scenario; const before = calls, result = await call();
        assert.equal(result.status, 200); assert.match(result.body, /"type":"error"/);
        assert.ok(!result.body.includes('message_stop')); assert.ok(!result.body.includes('finish_reason'));
        assert.equal(result.headers.get('x-accel-buffering'), 'no'); assert.equal(calls, before + 1); assert.equal(ctx.inflight, 0);
      });
    }
    await t.test('tool-only responses retain actual stop reason and valid completion', async () => {
      mode = 'valid-tool'; const result = await call(); assert.equal(result.status, 200);
      assert.match(result.body, /"stop_reason":"tool_use"/); assert.match(result.body, /message_stop/);
      assert.ok(!result.body.includes('event: error')); assert.equal(ctx.counters.ok, 1);
    });
  } finally { b.invalidateTarget(); await close(server); await close(upstream); }
});

test('Responses terminal errors and incompatible events cannot be counted as success', () => {
  const e = new TerminalEvents('responses');
  assert.equal(e.push(Buffer.from(frame({ type: 'response.completed', response: { status: 'failed', error: { message: 'failed' } } }))), true);
  assert.equal(e.failed, true);
  assert.throws(() => new TerminalEvents('responses').push(Buffer.from(frame({ type: 'message_stop' }))), /protocol_mismatch/);
  assert.throws(() => new TerminalEvents('messages').push(Buffer.from('data: [DONE]\n\n')), /protocol_mismatch/);
});

test('nonstandard pretty error frames are recognized; malformed successes and untrusted diagnostics stay rejected', () => {
  const error = { type: 'error', error: { type: 'invalid_request_error', message: "Missing required parameter: 'tools[0].description'." } };
  const pretty = 'data: ' + JSON.stringify(error, null, 2);
  for (const raw of [pretty, pretty.replace(/\n/g, '\r\n'), 'event: error\n' + pretty]) assert.deepEqual(parseEventFrame(raw), error);
  const multiline = JSON.stringify(error, null, 2).split('\n').map(line => 'data: ' + line).join('\n');
  assert.deepEqual(parseEventFrame(multiline), error);
  const parser = new TerminalEvents('responses');
  for (const byte of Buffer.from(pretty + '\n\n')) parser.push(Buffer.from([byte]));
  assert.equal(parser.failed, true); assert.equal(parser.error.status, 400);
  assert.equal(parser.error.upstream.param, 'tools[0].description');
  for (const bad of ['data: {\n "type":"response.completed",\n "response":{"status":"completed"}\n}', 'data: {\ninvalid\n}', 'data: []']) {
    assert.throws(() => parseEventFrame(bad), /upstream_stream_invalid_/);
  }
  const secret = responseFailure({ type: 'error', error: { type: 'invalid_request_error', code: 'Bearer private', param: 'secret\nkey', message: 'PRIVATE' } });
  assert.doesNotMatch(JSON.stringify(secret), /Bearer|secret|PRIVATE/);
  assert.equal(responseFailure({ error: { type: 'invalid_request_error', param: 'PRIVATE_SECRET' } }).upstream.param, undefined);
  assert.equal(responseFailure({ error: { type: 'invalid_request_error', message: '[ObjectParam] [input[0].tools[0].description] [invalid_type] private-value' } }).upstream.param, 'input[0].tools[0].description');
  assert.equal(responseFailure({ type: 'error', error: { type: 'authentication_error' } }).status, 503);
});

test('TerminalEvents handles multi-frame CRLF chunks and trims buffer on early message_stop or error return', () => {
  const seen = [];
  const parser = new TerminalEvents('messages', (ev, type) => seen.push(type));
  const chunk = Buffer.from(
    'event: message_start\r\ndata: {"type":"message_start","message":{"id":"m1","model":"claude-test","usage":{}}}\r\n\r\n'
    + 'event: content_block_delta\r\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\r\n\r\n'
    + 'event: message_stop\r\ndata: {"type":"message_stop"}\r\n\r\n'
    + 'data: {"type":"trailing_partial"'
  );
  assert.equal(parser.push(chunk), true);
  assert.equal(parser.done, true);
  assert.equal(parser.failed, false);
  assert.deepEqual(seen, ['message_start', 'content_block_delta', 'message_stop']);
  assert.equal(parser.buffer, 'data: {"type":"trailing_partial"', 'buffer must still be trimmed up to message_stop on early return');

  const errSeen = [];
  const errParser = new TerminalEvents('messages', (ev, type) => errSeen.push(type));
  const errChunk = Buffer.from(
    'data: {"type":"message_start","message":{"id":"m2","usage":{}}}\r\n\r\n'
    + 'event: error\r\ndata: {"type":"error","error":{"type":"api_error","message":"boom"}}\r\n\r\n'
    + 'data: {"type":"never_reached"}\r\n\r\n'
  );
  assert.equal(errParser.push(errChunk), true);
  assert.equal(errParser.done, true);
  assert.equal(errParser.failed, true);
  assert.deepEqual(errSeen, ['message_start', 'error']);
  assert.equal(errParser.buffer, 'data: {"type":"never_reached"}\r\n\r\n', 'buffer must be trimmed up to error frame on early return');
});

test('waitForDrain and pipeEvents abort cleanly on downstream disconnect without leaking listeners or polluting lastStreamError', async () => {
  const { PassThrough } = require('node:stream');

  // 1. waitForDrain rejects immediately if downstream is already writableEnded.
  const ended = new PassThrough();
  ended.end();
  await assert.rejects(waitForDrain(ended), /client_disconnected/);

  // 2. Downstream closing while pipeEvents is idle waiting for the next upstream chunk destroys upstream immediately.
  const up = new PassThrough();
  const down = new PassThrough();
  down.resume();
  const piping = pipeEvents(up, down, 'messages', { firstEventTimeoutMs: 5000 });
  up.write(start);
  await new Promise((r) => setTimeout(r, 15));
  down.destroy();
  await assert.rejects(piping, /client_disconnected/);
  assert.equal(up.destroyed, true, 'upstream must be destroyed immediately when downstream closes between chunks');
  assert.equal(down.listenerCount('close'), 0);
  assert.equal(down.listenerCount('error'), 0);

  // 3. streamWithRecovery does not record a false upstream_stream_interrupted on client_disconnected.
  const up2 = new PassThrough();
  up2.headers = {};
  const res2 = new PassThrough();
  res2.headersSent = true;
  let endLateCalled = false;
  const ctx = { lastStreamError: null };
  const ac = new AbortController();
  const st = {
    res: res2, ctx, upRes: up2, controller: ac, cleanBody: { model: 'claude-test' },
    countOk() {}, countErr() {},
  };
  await streamWithRecovery(st, 'messages', async () => {
    throw Object.assign(new Error('client_disconnected'), { code: 'client_disconnected' });
  }, () => { endLateCalled = true; });
  assert.equal(ctx.lastStreamError, null, 'client disconnect must not pollute lastStreamError');
  assert.equal(endLateCalled, false, 'endLate must not write to disconnected client');
  assert.equal(res2.destroyed, true);
  assert.equal(up2.destroyed, true);
});

test('completed SSE streams reuse upstream keep-alive connections and respondNativeStream strips Content-Length', async (t) => {
  let conns = 0;
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'private' });
      res.write(start);
      setTimeout(() => res.end(frame({ type: 'message_stop' })), 5);
    });
  });
  upstream.on('connection', () => { conns++; });
  const upPort = await listen(upstream);
  t.after(() => close(upstream));

  const agent = new http.Agent({ keepAlive: true, maxSockets: 4 });
  t.after(() => agent.destroy());

  const { PassThrough } = require('node:stream');
  for (let i = 0; i < 3; i++) {
    const upRes = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: upPort, path: '/v1/messages', method: 'POST', agent }, resolve);
      req.on('error', reject);
      req.end('{}');
    });
    const out = new PassThrough();
    out.resume();
    let sentHeaders = null;
    out.writeHead = (_s, h) => { sentHeaders = h; out.headersSent = true; };
    const ctx = { counters: { ok: 0, err: 0 } };
    const st = {
      req: { method: 'POST' }, res: out, cfg: { forward: { upstream_headers_timeout_ms: 2000 }, constraints: { model_fallback: 'observe' } },
      ctx, cleanBody: { model: 'claude-test' }, upRes, wirePath: '/v1/messages',
      controller: new AbortController(),
      countOk() { ctx.counters.ok++; }, countErr() { ctx.counters.err++; }, observeUsage() {},
    };
    await respondNativeStream(st);
    assert.equal(ctx.counters.ok, 1);
    assert.equal(sentHeaders['content-length'], undefined);
    assert.equal(sentHeaders['cache-control'], 'no-cache, no-transform');
    assert.equal(sentHeaders['x-accel-buffering'], 'no');
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(conns, 1, 'completed SSE streams must reuse upstream keep-alive socket');
});
