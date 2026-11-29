'use strict';
// Translate OpenAI Chat Completions (/v1/chat/completions) and Responses (/v1/responses)
// to Mirasim's native Anthropic Messages (/v1/messages) wire for model families that
// Mirasim only routes on /v1/messages (claude-*, deepseek-*, glm-*, kimi-*).
// Mirrors cpa-plugin-mirasim's selectWireFormat() so OpenAI-speaking clients (such as
// dsh or sub2api OpenAI/composite accounts) work without hitting 404 model_unavailable.
const crypto = require('node:crypto');
const { parseEventFrame } = require('./sse');

const MESSAGES_WIRE_PREFIXES = ['claude-', 'deepseek-', 'glm-', 'kimi-'];

function needsMessagesWire(model) {
  if (typeof model !== 'string' || !model) return false;
  const bare = model.replace(/\[1m\]$/i, '').toLowerCase();
  return MESSAGES_WIRE_PREFIXES.some((prefix) => bare.startsWith(prefix));
}

function parseJsonObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch { /* fall back to empty object */ }
  }
  return {};
}

function stringifyToolContent(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const parts = [];
    for (const part of value) {
      if (typeof part === 'string') parts.push(part);
      else if (part && typeof part === 'object' && typeof part.text === 'string') parts.push(part.text);
      else if (part != null) parts.push(JSON.stringify(part));
    }
    return parts.join('\n');
  }
  return value == null ? '' : JSON.stringify(value);
}

function imageUrlToBlock(imageUrl) {
  const url = typeof imageUrl === 'string' ? imageUrl : imageUrl?.url;
  if (typeof url !== 'string' || !url) return null;
  const dataMatch = /^data:([^;,]+);base64,(.+)$/i.exec(url);
  if (dataMatch) {
    return { type: 'image', source: { type: 'base64', media_type: dataMatch[1], data: dataMatch[2] } };
  }
  return { type: 'image', source: { type: 'url', url } };
}

function convertContentParts(content) {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  if (!Array.isArray(content)) return [];
  const blocks = [];
  for (const part of content) {
    if (typeof part === 'string') {
      if (part) blocks.push({ type: 'text', text: part });
      continue;
    }
    if (!part || typeof part !== 'object') continue;
    if ((part.type === 'text' || part.type === 'input_text' || part.type === 'output_text') && typeof part.text === 'string') {
      if (part.text) blocks.push({ type: 'text', text: part.text });
    } else if (part.type === 'image_url') {
      const img = imageUrlToBlock(part.image_url);
      if (img) blocks.push(img);
    } else if (part.type === 'input_image') {
      const img = imageUrlToBlock(part.image_url || part.url);
      if (img) blocks.push(img);
    }
  }
  return blocks;
}

function extractText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((p) => (typeof p === 'string' ? p : (p && typeof p.text === 'string' ? p.text : ''))).filter(Boolean).join('\n');
}

function pushMessage(messages, role, blocks) {
  if (!blocks.length) return;
  const last = messages[messages.length - 1];
  if (last && last.role === role) {
    const prev = Array.isArray(last.content) ? last.content : [{ type: 'text', text: String(last.content || '') }];
    last.content = [...prev, ...blocks];
  } else {
    messages.push({ role, content: blocks });
  }
}

function convertTools(tools) {
  if (!Array.isArray(tools) || !tools.length) return undefined;
  const out = [];
  for (const tool of tools) {
    if (!tool || typeof tool !== 'object') continue;
    const fn = tool.type === 'function' && tool.function && typeof tool.function === 'object' ? tool.function : tool;
    if (typeof fn.name !== 'string' || !fn.name) continue;
    const item = {
      name: fn.name,
      input_schema: (fn.parameters && typeof fn.parameters === 'object' && !Array.isArray(fn.parameters))
        ? fn.parameters
        : { type: 'object', properties: {} },
    };
    if (typeof fn.description === 'string' && fn.description) item.description = fn.description;
    out.push(item);
  }
  return out.length ? out : undefined;
}

function convertToolChoice(choice) {
  if (choice == null) return undefined;
  if (choice === 'auto') return { type: 'auto' };
  if (choice === 'none') return { type: 'none' };
  if (choice === 'required') return { type: 'any' };
  if (typeof choice === 'object') {
    const name = choice.function?.name || choice.name;
    if (typeof name === 'string' && name) return { type: 'tool', name };
  }
  return undefined;
}

function mapEffortForModel(model, effort) {
  if (typeof effort !== 'string') return null;
  const e = effort.trim().toLowerCase();
  const bare = String(model || '').replace(/\[1m\]$/i, '').toLowerCase();
  if (bare.startsWith('deepseek-')) {
    if (e === 'none' || e === 'off') return 'off';
    if (e === 'minimal' || e === 'low' || e === 'medium') return 'low';
    if (e === 'high') return 'high';
    if (e === 'xhigh' || e === 'max' || e === 'ultra') return 'max';
    return null;
  }
  if (bare.startsWith('glm-') || bare.startsWith('kimi-')) {
    if (e === 'minimal' || e === 'low' || e === 'medium') return 'low';
    if (e === 'high') return 'high';
    if (e === 'xhigh' || e === 'max' || e === 'ultra') return 'max';
    return null;
  }
  if (e === 'minimal' || e === 'low') return 'low';
  if (e === 'medium') return 'medium';
  if (e === 'high') return 'high';
  if (e === 'xhigh' || e === 'max' || e === 'ultra') return 'max';
  return null;
}

function chatCompletionsToMessages(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('请求体必须是 JSON 对象');
  if (typeof raw.model !== 'string' || !raw.model.trim()) throw Error('model 必须是非空字符串');
  if (!Array.isArray(raw.messages) || !raw.messages.length) throw Error('messages 必须是非空数组');

  const system = [];
  const messages = [];
  for (const msg of raw.messages) {
    if (!msg || typeof msg !== 'object') continue;
    const role = String(msg.role || '').toLowerCase();
    if (role === 'system' || role === 'developer') {
      const text = extractText(msg.content);
      if (text) system.push({ type: 'text', text });
    } else if (role === 'user') {
      const blocks = convertContentParts(msg.content);
      pushMessage(messages, 'user', blocks.length ? blocks : [{ type: 'text', text: '' }]);
    } else if (role === 'assistant') {
      const blocks = convertContentParts(msg.content);
      for (const tc of Array.isArray(msg.tool_calls) ? msg.tool_calls : []) {
        if (!tc || typeof tc !== 'object') continue;
        const name = tc.function?.name || tc.name;
        if (typeof name !== 'string' || !name) continue;
        blocks.push({
          type: 'tool_use',
          id: typeof tc.id === 'string' && tc.id ? tc.id : 'call_' + crypto.randomBytes(6).toString('hex'),
          name,
          input: parseJsonObject(tc.function?.arguments ?? tc.arguments),
        });
      }
      pushMessage(messages, 'assistant', blocks);
    } else if (role === 'tool') {
      const id = typeof msg.tool_call_id === 'string' && msg.tool_call_id ? msg.tool_call_id : 'call_unknown';
      pushMessage(messages, 'user', [{ type: 'tool_result', tool_use_id: id, content: stringifyToolContent(msg.content) }]);
    }
  }

  if (!messages.length) {
    pushMessage(messages, 'user', [{ type: 'text', text: '' }]);
  }

  const out = {
    model: raw.model,
    messages,
    stream: raw.stream === true,
  };
  if (system.length) out.system = system;
  const maxTokens = raw.max_completion_tokens ?? raw.max_tokens;
  if (Number.isSafeInteger(maxTokens) && maxTokens > 0) out.max_tokens = maxTokens;
  if (typeof raw.stop === 'string' && raw.stop) out.stop_sequences = [raw.stop];
  else if (Array.isArray(raw.stop)) out.stop_sequences = raw.stop.filter((s) => typeof s === 'string' && s);
  if (typeof raw.temperature === 'number') out.temperature = raw.temperature;
  if (typeof raw.top_p === 'number') out.top_p = raw.top_p;
  const tools = convertTools(raw.tools);
  if (tools) out.tools = tools;
  const toolChoice = convertToolChoice(raw.tool_choice);
  if (toolChoice) out.tool_choice = toolChoice;
  const effort = mapEffortForModel(raw.model, raw.reasoning_effort);
  if (effort) out.output_config = { effort };
  return {
    body: out,
    downstreamStream: raw.stream === true,
    includeUsage: raw.stream_options?.include_usage !== false,
  };
}

function responsesToMessages(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('请求体必须是 JSON 对象');
  if (typeof raw.model !== 'string' || !raw.model.trim()) throw Error('model 必须是非空字符串');
  if (typeof raw.input !== 'string' && !Array.isArray(raw.input)) throw Error('input 必须是字符串或数组');

  const system = [];
  if (typeof raw.instructions === 'string' && raw.instructions.trim()) {
    system.push({ type: 'text', text: raw.instructions });
  }
  const messages = [];
  if (typeof raw.input === 'string') {
    pushMessage(messages, 'user', [{ type: 'text', text: raw.input }]);
  } else {
    for (const item of raw.input) {
      if (!item || typeof item !== 'object') continue;
      if (item.type === 'function_call') {
        if (typeof item.name === 'string' && item.name) {
          pushMessage(messages, 'assistant', [{
            type: 'tool_use',
            id: typeof item.call_id === 'string' && item.call_id ? item.call_id : (item.id || 'call_' + crypto.randomBytes(6).toString('hex')),
            name: item.name,
            input: parseJsonObject(item.arguments),
          }]);
        }
        continue;
      }
      if (item.type === 'function_call_output') {
        const id = typeof item.call_id === 'string' && item.call_id ? item.call_id : 'call_unknown';
        pushMessage(messages, 'user', [{ type: 'tool_result', tool_use_id: id, content: stringifyToolContent(item.output) }]);
        continue;
      }
      if (item.type && item.type !== 'message') continue;
      const role = String(item.role || 'user').toLowerCase();
      if (role === 'system' || role === 'developer') {
        const text = extractText(item.content);
        if (text) system.push({ type: 'text', text });
      } else if (role === 'user' || role === 'assistant') {
        pushMessage(messages, role, convertContentParts(item.content));
      }
    }
  }

  if (!messages.length) {
    pushMessage(messages, 'user', [{ type: 'text', text: '' }]);
  }

  const out = {
    model: raw.model,
    messages,
    stream: raw.stream === true,
  };
  if (system.length) out.system = system;
  const maxTokens = raw.max_output_tokens ?? raw.max_completion_tokens;
  if (Number.isSafeInteger(maxTokens) && maxTokens > 0) out.max_tokens = maxTokens;
  const tools = convertTools(raw.tools);
  if (tools) out.tools = tools;
  const toolChoice = convertToolChoice(raw.tool_choice);
  if (toolChoice) out.tool_choice = toolChoice;
  const effort = mapEffortForModel(raw.model, raw.reasoning?.effort);
  if (effort) out.output_config = { effort };
  return {
    body: out,
    downstreamStream: raw.stream === true,
  };
}

function mapStopReason(reason) {
  if (reason === 'tool_use') return 'tool_calls';
  if (reason === 'max_tokens') return 'length';
  return 'stop';
}

function buildChatUsage(usage) {
  if (!usage || typeof usage !== 'object') return undefined;
  const baseInput = Number.isFinite(usage.input_tokens) ? usage.input_tokens : 0;
  const cacheRead = Number.isFinite(usage.cache_read_input_tokens) ? usage.cache_read_input_tokens : 0;
  const cacheCreate = Number.isFinite(usage.cache_creation_input_tokens) ? usage.cache_creation_input_tokens : 0;
  const prompt = baseInput + cacheRead + cacheCreate;
  const completion = Number.isFinite(usage.output_tokens) ? usage.output_tokens : 0;
  const out = { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion };
  if (cacheRead > 0) out.prompt_tokens_details = { cached_tokens: cacheRead };
  return out;
}

function buildResponsesUsage(usage) {
  if (!usage || typeof usage !== 'object') return undefined;
  const baseInput = Number.isFinite(usage.input_tokens) ? usage.input_tokens : 0;
  const cacheRead = Number.isFinite(usage.cache_read_input_tokens) ? usage.cache_read_input_tokens : 0;
  const cacheCreate = Number.isFinite(usage.cache_creation_input_tokens) ? usage.cache_creation_input_tokens : 0;
  const input = baseInput + cacheRead + cacheCreate;
  const output = Number.isFinite(usage.output_tokens) ? usage.output_tokens : 0;
  const out = { input_tokens: input, output_tokens: output, total_tokens: input + output };
  if (cacheRead > 0) out.input_tokens_details = { cached_tokens: cacheRead };
  return out;
}

function messagesJsonToChatCompletion(msg, fallbackModel = '') {
  const blocks = Array.isArray(msg?.content) ? msg.content : [];
  const texts = [];
  const thinkings = [];
  const toolCalls = [];
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text' && typeof b.text === 'string') texts.push(b.text);
    else if (b.type === 'thinking' && typeof b.thinking === 'string') thinkings.push(b.thinking);
    else if (b.type === 'tool_use' && typeof b.name === 'string') {
      toolCalls.push({
        id: b.id || 'call_' + crypto.randomBytes(6).toString('hex'),
        type: 'function',
        function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
      });
    }
  }
  const message = {
    role: 'assistant',
    content: texts.length ? texts.join('') : (toolCalls.length ? null : ''),
  };
  if (thinkings.length) message.reasoning_content = thinkings.join('');
  if (toolCalls.length) message.tool_calls = toolCalls;
  const out = {
    id: typeof msg?.id === 'string' && msg.id ? 'chatcmpl-' + msg.id.replace(/^msg_/, '') : 'chatcmpl-' + crypto.randomBytes(8).toString('hex'),
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: msg?.model || fallbackModel,
    choices: [{ index: 0, message, finish_reason: mapStopReason(msg?.stop_reason) }],
  };
  const usage = buildChatUsage(msg?.usage);
  if (usage) out.usage = usage;
  return out;
}

function messagesJsonToResponse(msg, fallbackModel = '') {
  const blocks = Array.isArray(msg?.content) ? msg.content : [];
  const output = [];
  const textParts = [];
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text' && typeof b.text === 'string') {
      textParts.push({ type: 'output_text', text: b.text, annotations: [] });
    } else if (b.type === 'tool_use' && typeof b.name === 'string') {
      const callId = b.id || 'call_' + crypto.randomBytes(6).toString('hex');
      output.push({
        id: 'fc_' + callId.replace(/^toolu_/, ''),
        type: 'function_call',
        status: 'completed',
        call_id: callId,
        name: b.name,
        arguments: JSON.stringify(b.input ?? {}),
      });
    }
  }
  if (textParts.length || !output.length) {
    output.unshift({
      id: 'msg_' + crypto.randomBytes(8).toString('hex'),
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: textParts.length ? textParts : [{ type: 'output_text', text: '', annotations: [] }],
    });
  }
  const out = {
    id: typeof msg?.id === 'string' && msg.id ? 'resp_' + msg.id.replace(/^msg_/, '') : 'resp_' + crypto.randomBytes(8).toString('hex'),
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    status: msg?.stop_reason === 'max_tokens' ? 'incomplete' : 'completed',
    model: msg?.model || fallbackModel,
    output,
  };
  const usage = buildResponsesUsage(msg?.usage);
  if (usage) out.usage = usage;
  return out;
}

async function readSseFrames(upRes, onFrame, { firstEventTimeoutMs = 60000 } = {}) {
  let buf = '';
  let seen = false;
  let timer = null;
  const resetTimer = (reject) => {
    clearTimeout(timer);
    if (!seen && firstEventTimeoutMs > 0) {
      timer = setTimeout(() => reject(Object.assign(Error('upstream stream first event timeout'), { code: 'upstream_stream_timeout' })), firstEventTimeoutMs);
    }
  };
  return new Promise((resolve, reject) => {
    resetTimer(reject);
    const fail = (err) => { clearTimeout(timer); reject(err); };
    upRes.on('data', (chunk) => {
      buf += chunk.toString('utf8').replace(/\r\n/g, '\n');
      let sep;
      while ((sep = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        const event = parseEventFrame(frame);
        if (!event || event === '[DONE]') continue;
        if (!seen) { seen = true; clearTimeout(timer); }
        try { onFrame(event); } catch (err) { upRes.destroy(); return fail(err); }
      }
    });
    upRes.once('end', () => {
      clearTimeout(timer);
      if (buf.trim()) {
        const event = parseEventFrame(buf);
        if (event && event !== '[DONE]') {
          try { onFrame(event); } catch (err) { return fail(err); }
        }
      }
      resolve();
    });
    upRes.once('error', fail);
  });
}

async function pipeMessagesToChatCompletions(upRes, res, {
  model = '', includeUsage = true, begin, firstEventTimeoutMs = 60000, onServed, onEvent,
} = {}) {
  let started = false;
  let id = 'chatcmpl-' + crypto.randomBytes(8).toString('hex');
  const created = Math.floor(Date.now() / 1000);
  let servedModel = model;
  let stopReason = null;
  let usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  let toolCount = 0;
  const toolIndexByBlock = new Map();
  let finishSent = false;

  const ensureStart = () => {
    if (started) return;
    started = true;
    begin?.();
    writeChunk({ role: 'assistant', content: '' }, null);
  };
  const writeChunk = (delta, finishReason, extra = {}) => {
    res.write('data: ' + JSON.stringify({
      id, object: 'chat.completion.chunk', created, model: servedModel,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
      ...extra,
    }) + '\n\n');
  };

  await readSseFrames(upRes, (ev) => {
    onEvent?.(ev);
    if (ev.type === 'error') {
      const errMsg = ev.error?.message || 'upstream stream error';
      throw Object.assign(Error(errMsg), {
        code: 'upstream_stream_error',
        status: ev.error?.type === 'invalid_request_error' ? 400 : 503,
        upstream: ev.error,
      });
    }
    if (ev.type === 'message_start' && ev.message) {
      if (ev.message.id) id = 'chatcmpl-' + String(ev.message.id).replace(/^msg_/, '');
      if (ev.message.model) {
        servedModel = ev.message.model;
        if (onServed?.(servedModel)) throw Object.assign(Error('model fallback forbidden'), { code: 'upstream_stream_model_fallback' });
      }
      if (ev.message.usage) usage = { ...usage, ...ev.message.usage };
      ensureStart();
      return;
    }
    if (ev.type === 'content_block_start' && ev.content_block) {
      ensureStart();
      if (ev.content_block.type === 'tool_use') {
        const idx = toolCount++;
        toolIndexByBlock.set(ev.index, idx);
        writeChunk({
          tool_calls: [{
            index: idx,
            id: ev.content_block.id || 'call_' + crypto.randomBytes(6).toString('hex'),
            type: 'function',
            function: { name: ev.content_block.name || '', arguments: '' },
          }],
        }, null);
      }
      return;
    }
    if (ev.type === 'content_block_delta' && ev.delta) {
      ensureStart();
      if (ev.delta.type === 'text_delta' && typeof ev.delta.text === 'string') {
        writeChunk({ content: ev.delta.text }, null);
      } else if (ev.delta.type === 'thinking_delta' && typeof ev.delta.thinking === 'string') {
        writeChunk({ reasoning_content: ev.delta.thinking }, null);
      } else if (ev.delta.type === 'input_json_delta' && typeof ev.delta.partial_json === 'string') {
        const idx = toolIndexByBlock.get(ev.index) ?? 0;
        writeChunk({ tool_calls: [{ index: idx, function: { arguments: ev.delta.partial_json } }] }, null);
      }
      return;
    }
    if (ev.type === 'message_delta') {
      ensureStart();
      if (ev.delta?.stop_reason) stopReason = ev.delta.stop_reason;
      if (ev.usage) usage = { ...usage, ...ev.usage };
      if (!finishSent) {
        finishSent = true;
        writeChunk({}, mapStopReason(stopReason));
      }
    }
  }, { firstEventTimeoutMs });

  if (!started) throw Object.assign(Error('upstream stream ended before first event'), { code: 'upstream_stream_incomplete' });
  if (!finishSent) writeChunk({}, mapStopReason(stopReason));
  if (includeUsage) {
    res.write('data: ' + JSON.stringify({
      id, object: 'chat.completion.chunk', created, model: servedModel, choices: [], usage: buildChatUsage(usage),
    }) + '\n\n');
  }
  res.end('data: [DONE]\n\n');
  return true;
}

async function pipeMessagesToResponses(upRes, res, {
  model = '', begin, firstEventTimeoutMs = 60000, onServed, onEvent,
} = {}) {
  let started = false;
  let respId = 'resp_' + crypto.randomBytes(8).toString('hex');
  const createdAt = Math.floor(Date.now() / 1000);
  let servedModel = model;
  let stopReason = null;
  let usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  const itemsByBlock = new Map();
  const outputItems = [];
  let outputIndex = 0;

  const emit = (type, payload) => {
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`);
  };
  const ensureStart = () => {
    if (started) return;
    started = true;
    begin?.();
    emit('response.created', {
      response: { id: respId, object: 'response', created_at: createdAt, status: 'in_progress', model: servedModel, output: [] },
    });
  };

  await readSseFrames(upRes, (ev) => {
    onEvent?.(ev);
    if (ev.type === 'error') {
      const errMsg = ev.error?.message || 'upstream stream error';
      throw Object.assign(Error(errMsg), {
        code: 'upstream_stream_error',
        status: ev.error?.type === 'invalid_request_error' ? 400 : 503,
        upstream: ev.error,
      });
    }
    if (ev.type === 'message_start' && ev.message) {
      if (ev.message.id) respId = 'resp_' + String(ev.message.id).replace(/^msg_/, '');
      if (ev.message.model) {
        servedModel = ev.message.model;
        if (onServed?.(servedModel)) throw Object.assign(Error('model fallback forbidden'), { code: 'upstream_stream_model_fallback' });
      }
      if (ev.message.usage) usage = { ...usage, ...ev.message.usage };
      ensureStart();
      return;
    }
    if (ev.type === 'content_block_start' && ev.content_block) {
      ensureStart();
      if (ev.content_block.type === 'text') {
        const idx = outputIndex++;
        const item = { id: 'msg_' + crypto.randomBytes(6).toString('hex'), type: 'message', status: 'in_progress', role: 'assistant', content: [{ type: 'output_text', text: '', annotations: [] }] };
        itemsByBlock.set(ev.index, { idx, kind: 'text', item });
        emit('response.output_item.added', { output_index: idx, item });
      } else if (ev.content_block.type === 'tool_use') {
        const idx = outputIndex++;
        const callId = ev.content_block.id || 'call_' + crypto.randomBytes(6).toString('hex');
        const item = { id: 'fc_' + callId.replace(/^toolu_/, ''), type: 'function_call', status: 'in_progress', call_id: callId, name: ev.content_block.name || '', arguments: '' };
        itemsByBlock.set(ev.index, { idx, kind: 'tool', item });
        emit('response.output_item.added', { output_index: idx, item });
      }
      return;
    }
    if (ev.type === 'content_block_delta' && ev.delta) {
      ensureStart();
      const entry = itemsByBlock.get(ev.index);
      if (!entry) return;
      if (entry.kind === 'text' && ev.delta.type === 'text_delta' && typeof ev.delta.text === 'string') {
        entry.item.content[0].text += ev.delta.text;
        emit('response.output_text.delta', { item_id: entry.item.id, output_index: entry.idx, content_index: 0, delta: ev.delta.text });
      } else if (entry.kind === 'tool' && ev.delta.type === 'input_json_delta' && typeof ev.delta.partial_json === 'string') {
        entry.item.arguments += ev.delta.partial_json;
        emit('response.function_call_arguments.delta', { item_id: entry.item.id, output_index: entry.idx, delta: ev.delta.partial_json });
      }
      return;
    }
    if (ev.type === 'content_block_stop') {
      const entry = itemsByBlock.get(ev.index);
      if (!entry) return;
      if (entry.kind === 'text') {
        emit('response.output_text.done', { item_id: entry.item.id, output_index: entry.idx, content_index: 0, text: entry.item.content[0].text });
      } else if (entry.kind === 'tool') {
        emit('response.function_call_arguments.done', { item_id: entry.item.id, output_index: entry.idx, arguments: entry.item.arguments });
      }
      entry.item.status = 'completed';
      outputItems.push(entry.item);
      emit('response.output_item.done', { output_index: entry.idx, item: entry.item });
      return;
    }
    if (ev.type === 'message_delta') {
      if (ev.delta?.stop_reason) stopReason = ev.delta.stop_reason;
      if (ev.usage) usage = { ...usage, ...ev.usage };
    }
  }, { firstEventTimeoutMs });

  if (!started) throw Object.assign(Error('upstream stream ended before first event'), { code: 'upstream_stream_incomplete' });
  emit('response.completed', {
    response: {
      id: respId, object: 'response', created_at: createdAt,
      status: stopReason === 'max_tokens' ? 'incomplete' : 'completed',
      model: servedModel, output: outputItems, usage: buildResponsesUsage(usage),
    },
  });
  res.end();
  return true;
}

module.exports = {
  needsMessagesWire,
  chatCompletionsToMessages,
  responsesToMessages,
  messagesJsonToChatCompletion,
  messagesJsonToResponse,
  pipeMessagesToChatCompletions,
  pipeMessagesToResponses,
};
