'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');
const { normalizeResponses, aggregateResponses } = require('../lib/responses');
const {
  chatCompletionsToMessages,
  responsesToMessages,
  messagesJsonToChatCompletion,
  messagesJsonToResponse,
  pipeMessagesToChatCompletions,
  pipeMessagesToResponses,
} = require('../lib/openai-messages');
const { Readable, Writable } = require('node:stream');
const { finished } = require('node:stream/promises');
const { createCredential } = require('../lib/login');
const b = require('../mirasim-bridge');
const frame = e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`;
const listen = s => new Promise(r => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const close = s => new Promise(r => { s.close(r); s.closeAllConnections(); });

test('Responses preserves caller budgets, storage, context, opaque reasoning, tools and instructions without mutation', () => {
  const original = { model: 'gpt-6-astra', stream: false, store: true, previous_response_id: 'resp-old',
    max_output_tokens: 16384, reasoning: { effort: 'xhigh', context: 'all_turns', summary: 'auto' },
    context_management: [{ type: 'compaction', compact_threshold: 150000 }], parallel_tool_calls: false,
    instructions: 'Preserve Unicode: 中文🙂', text: { format: { type: 'json_object' }, verbosity: 'high' },
    tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: { prompt_cache_breakpoint: { type: 'string' } } } }],
    tool_choice: { type: 'function', name: 'lookup' },
    input: [{ type: 'reasoning', id: 'r', encrypted_content: 'opaque', summary: [] },
      { type: 'function_call', id: 'fc', call_id: 'call-1', name: 'lookup', arguments: '{"prompt_cache_breakpoint":"keep"}' },
      { type: 'function_call_output', call_id: 'call-1', output: [{ type: 'input_text', text: 'tool result', prompt_cache_breakpoint: 'tool-owned-data' }] },
      { type: 'compaction', encrypted_content: 'compressed-history' }] };
  const before = structuredClone(original), out = normalizeResponses(original, { defaultEffort: 'high' }).body;
  assert.deepEqual(original, before);
  for (const key of Object.keys(original).filter(k => k !== 'stream')) assert.deepEqual(out[key], original[key], key);
  assert.equal(out.stream, true); assert.ok(out.include.includes('reasoning.encrypted_content'));
});
test('GPT default effort only fills an absent effort; history updates and explicit none/low/max win', () => {
  const input = { model: 'gpt-test', input: 'hi' };
  assert.equal(normalizeResponses(input, { defaultEffort: 'high' }).body.reasoning.effort, 'high');
  assert.equal(normalizeResponses(input, { defaultEffort: '' }).body.reasoning, undefined);
  assert.equal(normalizeResponses(input, { compact: true, defaultEffort: 'high' }).body.reasoning, undefined);
  for (const effort of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
    assert.equal(normalizeResponses({ ...input, reasoning: { effort } }, { defaultEffort: 'high' }).body.reasoning.effort, effort);
  }
  const update = { type: 'configuration_update', reasoning: { effort: 'low' } };
  const out = normalizeResponses({ ...input, input: [update, { role: 'user', content: 'hi' }] }, { defaultEffort: 'high' }).body;
  assert.equal(out.reasoning, undefined); assert.deepEqual(out.input[0], update);
  assert.throws(() => normalizeResponses({ ...input, truncation: 'auto' }), /truncation/);
  assert.equal(normalizeResponses({ ...input, max_completion_tokens: 1000 }).body.max_output_tokens, 1000);
  assert.throws(() => normalizeResponses({ ...input, max_completion_tokens: 1000, max_output_tokens: 3 }), /冲突/);
});
test('JSON aggregation retains encrypted reasoning omitted by a partial terminal snapshot and handles named SSE', () => {
  const reasoning = { type: 'reasoning', id: 'rs-1', encrypted_content: 'opaque-next-turn', summary: [] };
  const tool = { type: 'function_call', id: 'fc-1', call_id: 'call-1', name: 'lookup', arguments: '{}' };
  const answer = { type: 'message', id: 'msg-1', content: [{ type: 'output_text', text: 'answer' }] };
  const terminal = { object: 'response', status: 'completed', output: [answer] };
  const raw = frame({ type: 'response.output_item.done', output_index: 1, item: tool })
    + frame({ type: 'response.output_item.done', output_index: 0, item: reasoning })
    + frame({ type: 'response.output_item.done', output_index: 2, item: answer })
    + 'event: response.completed\ndata: ' + JSON.stringify({ response: terminal }) + '\n\n';
  assert.deepEqual(aggregateResponses(raw).output, [reasoning, tool, answer]);
  assert.deepEqual(aggregateResponses(raw.replace(JSON.stringify(terminal), JSON.stringify({ ...terminal, output: [reasoning, tool, answer] }))).output, [reasoning, tool, answer]);
});

test('namespace tools receive only missing descriptions, including Lite and compact; histories stay intact', () => {
  const tool = { type: 'namespace', name: 'functions', tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object' } }] };
  const original = { model: 'gpt-test', tools: [tool, { ...tool, name: 'documented', description: 'Keep this description' }],
    input: [{ type: 'additional_tools', role: 'developer', tools: [tool] },
      { type: 'configuration_update', reasoning: { effort: 'high' } },
      { type: 'reasoning', encrypted_content: 'opaque' },
      { type: 'function_call_output', call_id: 'call-1', output: 'private-result' }] };
  const before = structuredClone(original);
  for (const compact of [false, true]) {
    const out = normalizeResponses(original, { compact }).body;
    assert.equal(out.tools[0].description, '');
    assert.equal(out.tools[1].description, 'Keep this description');
    assert.equal(out.input[0].tools[0].description, '');
    assert.deepEqual(out.tools[0].tools, tool.tools);
    assert.deepEqual(out.input.slice(1), original.input.slice(1));
  }
  assert.deepEqual(original, before);
});

test('Responses errors in malformed relay SSE keep safe schema details and never return terminal success', () => {
  const failure = { type: 'error', error: { type: 'invalid_request_error', code: null,
    message: "[ObjectParam] [tools[0].description] [missing_required_parameter] Missing required parameter: 'tools[0].description'. PRIVATE_SECRET" } };
  const broken = 'data: ' + JSON.stringify(failure, null, 2) + '\n\n';
  for (const raw of [broken, frame(failure), JSON.stringify(failure),
    broken + frame({ type: 'response.completed', response: { status: 'completed', output: [] } }),
    frame({ type: 'response.failed', response: { error: failure.error } })]) {
    assert.throws(() => aggregateResponses(raw), err => {
      assert.equal(err.status, 400);
      assert.equal(err.upstream.code, 'missing_required_parameter');
      assert.equal(err.upstream.param, 'tools[0].description');
      assert.doesNotMatch(JSON.stringify(err), /PRIVATE_SECRET/);
      return true;
    });
  }
});

test('GPT errors before/after streaming become actionable failures without retrying or leaking upstream content', { timeout: 15000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-gpt-errors-'));
  let calls = 0, mode = 'early', seen;
  const failure = { type: 'error', error: { type: 'invalid_request_error', code: 'unsupported_value', param: 'input[0].type', message: 'PRIVATE_SECRET' } };
  const upstream = http.createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    if (req.url === '/v1/device/session') return res.end('{"ticket":"ticket-test","expiresIn":600}');
    calls++; seen = JSON.parse(raw);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (mode === 'late') {
      res.write(frame({ type: 'response.created', response: { model: seen.model, status: 'in_progress' } }));
      await new Promise(r => setTimeout(r, 25));
    } else res.write(frame({ type: 'codex.response.metadata', headers: { 'x-codex-turn-state': 'PRIVATE_TURN_STATE' } }));
    // Exercise fragmentation, including the nonstandard error JSON over multiple chunks.
    const event = 'data: ' + JSON.stringify(failure, null, 2) + '\n\n';
    res.write(event.slice(0, 19));
    res.end(event.slice(19));
  });
  const upPort = await listen(upstream), cfg = b.deepMerge({}, b.DEFAULT_CONFIG);
  cfg.backend = 'relay'; cfg._config_path = path.join(dir, 'config.json'); cfg.relay.url = cfg.relay.auth_url = `http://127.0.0.1:${upPort}`;
  cfg.relay.setting_json = 'setting.json'; cfg.bridge_secret = 'test-key';
  fs.writeFileSync(path.join(dir, 'setting.json'), JSON.stringify(createCredential({ access: 'mock-access', refresh: 'mock-refresh' })));
  const ctx = b.newAccountCtx('main'), server = b.createBridgeServer(cfg, ctx, cfg.bridge_secret, 2), port = await listen(server);
  t.after(async () => {
    await close(server); await close(upstream); await ctx.usageStore?.queue;
    assert.equal(path.dirname(dir), os.tmpdir()); assert.ok(path.basename(dir).startsWith('bridge-gpt-errors-')); fs.rmSync(dir, { recursive: true, force: true });
  });
  const target = { host: '127.0.0.1', port, prefix: '', headers: { 'x-api-key': cfg.bridge_secret } };
  const call = async (route, payload) => {
    const r = await b.diagnosticRequest(target, route, payload);
    await ctx.usageStore?.queue;
    for (let i = 0; ctx.inflight && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(ctx.inflight, 0);
    return r;
  };
  const body = { model: 'gpt-test', input: [{ type: 'additional_tools', tools: [{ type: 'namespace', name: 'functions', tools: [] }] }, { role: 'user', content: 'hi' }] };
  for (const stream of [false, true]) {
    for (const route of ['/v1/responses', '/backend-api/codex/responses']) {
      const before = calls, r = await call(route, { ...body, stream });
      assert.equal(r.status, 400, r.raw); assert.equal(calls, before + 1);
      assert.equal(JSON.parse(r.raw).error.param, 'input[0].type');
      assert.match(r.raw, /unsupported_value/); assert.doesNotMatch(r.raw, /PRIVATE_|response.completed|SyntaxError/);
      assert.equal(ctx.lastStreamError.upstream_code, 'unsupported_value');
      assert.equal(seen.input[0].tools[0].description, '');
    }
  }
  mode = 'late';
  const before = calls, r = await call('/v1/responses', { ...body, stream: true });
  assert.equal(r.status, 200); assert.equal(calls, before + 1);
  assert.match(r.raw, /response.created/); assert.match(r.raw, /event: error/); assert.match(r.raw, /unsupported_value/);
  assert.doesNotMatch(r.raw, /PRIVATE_|response.completed/);
  assert.equal(ctx.counters.ok, 0); assert.equal(ctx.counters.err, 5);
});

test('real bridge routes preserve GPT state and abort late reported model substitution', { timeout: 20000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-gpt-fidelity-'));
  let mode = 'normal', seen = [], calls = 0;
  const reasoning = { type: 'reasoning', id: 'rs-1', encrypted_content: 'opaque-next-turn', summary: [] };
  const tool = { type: 'function_call', id: 'fc-1', call_id: 'call-1', name: 'lookup', arguments: '{"key":"中文"}' };
  const upstream = http.createServer(async (req,res) => {
    let raw='';for await (const c of req) raw+=c;
    if(req.url==='/v1/device/session')return res.end('{"ticket":"ticket-test","expiresIn":600}');
    calls++;const body=JSON.parse(raw);seen.push(body);
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.write(frame({type:'response.created',response:{model:body.model,status:'in_progress'}}));
    if(mode==='late')await new Promise(r=>setTimeout(r,25));
    res.write(frame({type:'response.output_item.done',output_index:0,item:reasoning}));
    res.end(frame({type:'response.output_item.done',output_index:1,item:tool})
      +frame({type:'response.completed',response:{object:'response',status:'completed',model:mode==='late'?'gpt-6-luna':body.model,
        reasoning:{effort:body.reasoning?.effort},output:[tool],usage:{input_tokens:50,output_tokens:100,output_tokens_details:{reasoning_tokens:80}}}}));
  });
  const upPort=await listen(upstream),cfg=b.deepMerge({},b.DEFAULT_CONFIG);
  cfg.backend='relay';cfg._config_path=path.join(dir,'config.json');cfg.relay.url=cfg.relay.auth_url=`http://127.0.0.1:${upPort}`;cfg.relay.setting_json='setting.json';
  fs.writeFileSync(path.join(dir,'setting.json'),JSON.stringify(createCredential({access:'mock-access',refresh:'mock-refresh'})));
  cfg.bridge_secret='test-key';cfg.constraints.model_fallback='forbid';const ctx=b.newAccountCtx('main');
  const server=b.createBridgeServer(cfg,ctx,cfg.bridge_secret,2),port=await listen(server);
  t.after(async()=>{await close(server);await close(upstream);await ctx.usageStore?.queue;assert.equal(path.dirname(dir),os.tmpdir());assert.ok(path.basename(dir).startsWith('bridge-gpt-fidelity-'));fs.rmSync(dir,{recursive:true,force:true});});
  const target={host:'127.0.0.1',port,prefix:'',headers:{'x-api-key':cfg.bridge_secret}};
  const call=async body=>{const result=await b.diagnosticRequest(target,'/v1/responses',body);await ctx.usageStore?.queue;for(let i=0;ctx.inflight&&i<100;i++)await new Promise(r=>setTimeout(r,5));return result;};
  const request={model:'gpt-6-astra',input:'PRIVATE_PROMPT',store:true,stream:false,max_output_tokens:12000,context_management:[{type:'compaction',compact_threshold:200000}]};
  let result=await call(request);
  assert.equal(result.status,200);assert.deepEqual(JSON.parse(result.raw).output,[reasoning,tool]);
  assert.equal(seen[0].max_output_tokens,12000);assert.equal(seen[0].store,true);assert.deepEqual(seen[0].context_management,request.context_management);assert.equal(seen[0].reasoning.effort,'high');
  const next={...request,input:[...JSON.parse(result.raw).output,{type:'function_call_output',call_id:'call-1',output:'PRIVATE_RESULT'}],reasoning:{effort:'low'},previous_response_id:'resp-id',store:false};
  result=await call(next);
  assert.deepEqual(seen[1].input,next.input);assert.equal(seen[1].reasoning.effort,'low');assert.equal(seen[1].previous_response_id,'resp-id');
  assert.equal(ctx.lastGptRequest.sent_effort,'low');assert.equal(ctx.lastGptRequest.effort_source,'client');assert.equal(ctx.lastGptRequest.reported_effort,'low');
  assert.doesNotMatch(JSON.stringify(ctx.lastGptRequest),/PRIVATE|resp-id|mock-access|opaque-next-turn/);
  mode='late';result=await call({...request,stream:true});
  assert.match(result.raw,/upstream_stream_model_fallback/);assert.doesNotMatch(result.raw,/response.completed/);
  assert.equal(ctx.counters.fallback,1);assert.equal(calls,3,'no silent replay');
});

test('chatCompletionsToMessages & responsesToMessages harden tool ordering, pairing, empty content, schemas and data URIs', () => {
  const cfg = b.deepMerge({}, b.DEFAULT_CONFIG);
  cfg.constraints.disabled_models = [];

  // Out-of-order parallel tool results, interleaved user text, duplicate tool result, missing tool result, and orphan tool result.
  const chat = chatCompletionsToMessages({
    model: 'deepseek-flash',
    stop: [],
    temperature: Number.NaN,
    tools: [
      { type: 'web_search_preview', name: 'ignored_builtin' },
      { type: 'function', function: { name: 'alpha', parameters: {} } },
      { type: 'function', function: { name: 'beta', parameters: { properties: { x: { type: 'number' } } } } },
    ],
    tool_choice: { type: 'required' },
    messages: [
      { role: 'tool', tool_call_id: 'orphan_0', content: 'stale output' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'check image' },
          { type: 'image_url', image_url: { url: 'data:image/png;charset=utf-8;base64,iVBOR\nw0KGgo=' } },
          { type: 'image_url', image_url: { url: 'data:text/plain,not-base64' } },
        ],
      },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'c1', type: 'function', function: { name: 'alpha', arguments: 'not valid json' } },
          { id: 'c2', type: 'function', function: { name: 'beta', arguments: '{"x":2}' } },
          { id: 'c3', type: 'function', function: { name: 'alpha', arguments: '' } },
        ],
      },
      { role: 'user', content: 'extra note' },
      { role: 'tool', tool_call_id: 'c2', content: 'r2a' },
      { role: 'tool', tool_call_id: 'c1', content: 'r1' },
      { role: 'tool', tool_call_id: 'c2', content: 'r2b' },
      { role: 'tool', tool_call_id: 'c_unknown', content: 'unmatched' },
    ],
  }).body;

  assert.equal('stop_sequences' in chat, false);
  assert.equal('temperature' in chat, false);
  assert.deepEqual(chat.tools.map((t) => [t.name, t.input_schema.type]), [['alpha', 'object'], ['beta', 'object']]);
  assert.deepEqual(chat.tool_choice, { type: 'any' });
  // Orphan leading tool converted to text and merged with first user turn; multi-line base64 preserved; non-base64 data URI dropped.
  assert.equal(chat.messages[0].role, 'user');
  assert.equal(chat.messages[0].content[0].type, 'text');
  assert.match(chat.messages[0].content[0].text, /orphan_0/);
  assert.deepEqual(chat.messages[0].content[2], {
    type: 'image',
    source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' },
  });
  assert.equal(chat.messages[0].content.length, 3);
  // Malformed/empty arguments fall back to {}.
  assert.deepEqual(chat.messages[1].content.map((c) => c.input), [{}, { x: 2 }, {}]);
  // User turn after assistant tool_use has tool_result blocks first in exact tool_use order [c1, c2, c3],
  // merged duplicate c2, synthesized error tool_result for missing c3, then user text and orphan text.
  const turn2 = chat.messages[2].content;
  assert.deepEqual(turn2.slice(0, 3), [
    { type: 'tool_result', tool_use_id: 'c1', content: 'r1' },
    { type: 'tool_result', tool_use_id: 'c2', content: 'r2a\nr2b' },
    { type: 'tool_result', tool_use_id: 'c3', content: '', is_error: true },
  ]);
  assert.equal(turn2[3].type, 'text');
  assert.equal(turn2[3].text, 'extra note');
  assert.match(turn2[4].text, /c_unknown/);

  // tool_choice without tools must be omitted; system-only / empty user / empty string input survive sanitizeMessagesRequest.
  const sysOnly = chatCompletionsToMessages({
    model: 'deepseek-flash',
    tool_choice: 'auto',
    messages: [{ role: 'system', content: 'only sys' }],
  }).body;
  assert.equal(sysOnly.tool_choice, undefined);
  const sanSys = b.sanitizeMessagesRequest(sysOnly, cfg);
  assert.equal(sanSys.error, null);
  assert.equal(sanSys.body.messages.length, 1);
  assert.equal(sanSys.body.messages[0].content[0].text, ' ');

  const leadingAssistant = chatCompletionsToMessages({
    model: 'deepseek-flash',
    messages: [{ role: 'assistant', content: 'hello' }, { role: 'user', content: '' }],
  }).body;
  assert.equal(leadingAssistant.messages[0].role, 'user');
  assert.equal(leadingAssistant.messages[2].content[0].text, ' ');
  assert.equal(b.sanitizeMessagesRequest(leadingAssistant, cfg).error, null);

  const emptyResp = responsesToMessages({ model: 'deepseek-flash', input: '', tool_choice: 'none' }).body;
  assert.equal(emptyResp.tool_choice, undefined);
  assert.equal(b.sanitizeMessagesRequest(emptyResp, cfg).error, null);

  const respTools = responsesToMessages({
    model: 'deepseek-flash',
    input: [
      { type: 'message', role: 'user', content: 'run' },
      { type: 'function_call', call_id: 'fc1', name: 'a', arguments: '' },
      { type: 'function_call', id: 99, name: 'b', arguments: '{bad' },
      { type: 'message', role: 'user', content: 'note' },
      { type: 'function_call_output', call_id: 'fc1', output: 'ok' },
    ],
  }).body;
  assert.equal(respTools.messages[2].content[0].type, 'tool_result');
  assert.equal(respTools.messages[2].content[0].tool_use_id, 'fc1');
  assert.equal(respTools.messages[2].content[1].type, 'tool_result');
  assert.equal(respTools.messages[2].content[1].is_error, true);
  assert.equal(respTools.messages[2].content[2].text, 'note');
});

test('translated Messages streams handle zero-arg tools, stray deltas, usage preservation, missing stops, and same-chunk errors', async () => {
  const sse = (type, payload = {}) => Buffer.from(`event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`);
  const collect = async (pipe, chunks, opts = {}) => {
    let out = '';
    const sink = new Writable({ write(c, _, cb) { out += c.toString('utf8'); cb(); } });
    await pipe(Readable.from(chunks), sink, opts);
    await finished(sink);
    return out;
  };

  // Zero-arg tool_use (only empty partial_json), pre-populated input tool_use without stop,
  // stray input_json_delta for unknown block index, non-empty start text/thinking, and null/0 input_tokens in message_delta.
  const chunks = [
    sse('message_start', { message: { id: 'msg_z1', model: 'deepseek-flash', usage: { input_tokens: 40, cache_read_input_tokens: 10 } } }),
    sse('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: 'init-think' } }),
    sse('content_block_stop', { index: 0 }),
    sse('content_block_start', { index: 1, content_block: { type: 'text', text: 'hi' } }),
    sse('content_block_stop', { index: 1 }),
    sse('content_block_stop', { index: 1 }), // duplicate stop must be idempotent
    sse('content_block_start', { index: 2, content_block: { type: 'tool_use', id: 'toolu_zero', name: 'pwd', input: {} } }),
    sse('content_block_delta', { index: 2, delta: { type: 'input_json_delta', partial_json: '' } }),
    sse('content_block_delta', { index: 99, delta: { type: 'input_json_delta', partial_json: '{"corrupt":true}' } }),
    sse('content_block_stop', { index: 2 }),
    sse('content_block_start', { index: 3, content_block: { type: 'tool_use', id: 'toolu_pre', name: 'echo', input: { msg: 'ok' } } }),
    // Deliberately omit content_block_stop for index 3.
    sse('message_delta', { delta: {}, usage: { input_tokens: 0, output_tokens: 7 } }),
    sse('message_stop'),
  ];

  const chatRaw = await collect(pipeMessagesToChatCompletions, chunks, { model: 'deepseek-flash' });
  const chatFrames = chatRaw.trim().split('\n\n').map((f) => f.replace(/^data: /, '')).filter((f) => f !== '[DONE]').map((f) => JSON.parse(f));
  const argByIdx = new Map();
  for (const frame of chatFrames) {
    for (const tc of frame.choices?.[0]?.delta?.tool_calls || []) {
      argByIdx.set(tc.index, (argByIdx.get(tc.index) || '') + (tc.function?.arguments || ''));
    }
  }
  assert.equal(argByIdx.get(0), '{}');
  assert.equal(argByIdx.get(1), '{"msg":"ok"}');
  assert.doesNotMatch(chatRaw, /corrupt/);
  assert.match(chatRaw, /"reasoning_content":"init-think"/);
  assert.match(chatRaw, /"content":"hi"/);
  const finishFrame = chatFrames.find((f) => f.choices?.[0]?.finish_reason);
  assert.equal(finishFrame.choices[0].finish_reason, 'tool_calls');
  const usageFrame = chatFrames.find((f) => f.usage);
  assert.equal(usageFrame.usage.prompt_tokens, 50);
  assert.equal(usageFrame.usage.completion_tokens, 7);

  const respRaw = await collect(pipeMessagesToResponses, chunks, { model: 'deepseek-flash' });
  const respEvents = respRaw.trim().split('\n\n').map((f) => JSON.parse(f.split('\n').find((l) => l.startsWith('data: ')).slice(6)));
  const completed = respEvents.find((e) => e.type === 'response.completed');
  assert.equal(completed.response.output.length, 3, 'duplicate stop ignored and unclosed block finalized');
  assert.equal(completed.response.output[0].content[0].text, 'hi');
  assert.equal(completed.response.output[1].arguments, '{}');
  assert.equal(completed.response.output[2].arguments, '{"msg":"ok"}');
  assert.equal(completed.response.usage.input_tokens, 50);
  assert.equal(completed.response.usage.output_tokens, 7);

  // message_start + error in the SAME chunk must fail BEFORE calling begin() (no premature HTTP 200).
  const sameChunkErr = Buffer.concat([
    sse('message_start', { message: { id: 'msg_e1', model: 'deepseek-flash' } }),
    sse('error', { error: { type: 'invalid_request_error', code: 'invalid_value', param: 'messages', message: 'bad' } }),
  ]);
  for (const pipe of [pipeMessagesToChatCompletions, pipeMessagesToResponses]) {
    let began = false;
    const sink = new Writable({ write(_c, _e, cb) { cb(); } });
    await assert.rejects(
      pipe(Readable.from([sameChunkErr]), sink, { begin: () => { began = true; } }),
      (err) => err.code === 'upstream_stream_error' && err.status === 400
    );
    assert.equal(began, false, 'same-chunk error must not commit streaming headers');
  }

  // Non-streaming helpers guard non-string tool id, string input, missing stop_reason, and negative usage.
  const chatObj = messagesJsonToChatCompletion({
    id: 'msg_n1', model: 'deepseek-flash',
    content: [{ type: 'tool_use', id: 123, name: 'run', input: '{"a":1}' }],
    usage: { input_tokens: -5, output_tokens: 3 },
  });
  assert.equal(chatObj.choices[0].finish_reason, 'tool_calls');
  assert.equal(chatObj.choices[0].message.tool_calls[0].function.arguments, '{"a":1}');
  assert.equal(chatObj.usage.prompt_tokens, 0);
  const respObj = messagesJsonToResponse({
    id: 'msg_n2', model: 'deepseek-flash',
    content: [{ type: 'tool_use', id: 123, name: 'run', input: null }],
  });
  assert.equal(respObj.output[0].arguments, '{}');
  assert.match(respObj.output[0].id, /^fc_call_/);
});

test('normalizeResponses & aggregateResponses handle null fields, BOM, call_id matching, partial merges, and error priority', () => {
  // normalizeResponses handles null instructions, null reasoning, and null namespace description.
  const norm = normalizeResponses({
    model: 'gpt-6-astra',
    input: 'hi',
    instructions: null,
    reasoning: null,
    tools: [{ type: 'namespace', name: 'ns', description: null, tools: [] }],
  }, { defaultEffort: '' }).body;
  assert.equal(norm.instructions, '');
  assert.equal('reasoning' in norm, false);
  assert.equal(norm.tools[0].description, '');

  // aggregateResponses strips leading BOM and rejects non-strings cleanly.
  assert.equal(aggregateResponses('\uFEFF{"object":"response","status":"completed","output":[]}').status, 'completed');
  assert.throws(() => aggregateResponses(null), /Invalid Responses payload/);

  // Non-object items in output_item.done or terminal.output do not throw TypeError;
  // function_call matched by call_id is merged without duplication; partial nulls/empty arrays do not clobber completed data.
  const reasoningDone = { type: 'reasoning', id: 'rs-1', encrypted_content: 'keep-me', summary: [{ type: 'summary_text', text: 'plan' }] };
  const reasoningPartial = { type: 'reasoning', id: 'rs-1', status: 'completed', encrypted_content: null, summary: [] };
  const toolDone = { type: 'function_call', call_id: 'call-9', name: 'lookup', arguments: '{"q":"a"}' };
  const toolTerminal = { type: 'function_call', call_id: 'call-9', status: 'completed', arguments: '' };
  const raw = frame({ type: 'response.output_item.done', output_index: 0, item: reasoningDone })
    + frame({ type: 'response.output_item.done', output_index: 1, item: toolDone })
    + frame({ type: 'response.output_item.done', output_index: 2, item: null })
    + frame({ type: 'response.completed', response: { object: 'response', status: 'completed', output: [null, reasoningPartial, toolTerminal] } });
  const agg = aggregateResponses(raw);
  assert.equal(agg.output.length, 2);
  assert.deepEqual(agg.output[0], { type: 'reasoning', id: 'rs-1', encrypted_content: 'keep-me', summary: [{ type: 'summary_text', text: 'plan' }], status: 'completed' });
  assert.deepEqual(agg.output[1], { type: 'function_call', call_id: 'call-9', name: 'lookup', arguments: '{"q":"a"}', status: 'completed' });

  // First actionable 400 error is preserved when followed by a generic response.failed.
  const err400 = frame({ type: 'error', error: { type: 'invalid_request_error', code: 'invalid_value', param: 'input', message: 'bad' } })
    + frame({ type: 'response.failed', response: { status: 'failed' } });
  assert.throws(() => aggregateResponses(err400), (err) => err.status === 400 && err.upstream?.code === 'invalid_value');
});
