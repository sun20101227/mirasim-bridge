'use strict';
// Translate OpenAI Chat Completions (/v1/chat/completions) and Responses (/v1/responses)
// to Mirasim's native Anthropic Messages (/v1/messages) wire for model families that
// Mirasim only routes on /v1/messages (claude-*, deepseek-*, glm-*, kimi-*).
// Mirrors cpa-plugin-mirasim's selectWireFormat() so OpenAI-speaking clients (such as
// dsh or sub2api OpenAI/composite accounts) work without hitting 404 model_unavailable.
const crypto = require('node:crypto');
const { TerminalEvents, waitForDrain, failedEvent } = require('./sse');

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
  const dataMatch = /^data:([^;,]+)(?:;[^;,]*)*;base64,([\s\S]+)$/i.exec(url);
  if (dataMatch) {
    const data = dataMatch[2].replace(/\s+/g, '');
    if (!data) return null;
    return { type: 'image', source: { type: 'base64', media_type: dataMatch[1], data } };
  }
  if (/^data:/i.test(url)) return null;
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

function normalizeTranslatedMessages(messages) {
  if (!messages.length) {
    messages.push({ role: 'user', content: [{ type: 'text', text: ' ' }] });
    return messages;
  }
  if (messages[0].role !== 'user') {
    messages.unshift({ role: 'user', content: [{ type: 'text', text: ' ' }] });
  }
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role !== 'user') continue;
    const prev = i > 0 ? messages[i - 1] : null;
    const expectedIds = [];
    const expectedSet = new Set();
    if (prev && prev.role === 'assistant' && Array.isArray(prev.content)) {
      for (const b of prev.content) {
        if (b && b.type === 'tool_use' && typeof b.id === 'string' && b.id && !expectedSet.has(b.id)) {
          expectedSet.add(b.id);
          expectedIds.push(b.id);
        }
      }
    }
    const content = Array.isArray(msg.content) ? msg.content : [];
    const byId = new Map();
    const other = [];
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'tool_result') {
        const id = typeof block.tool_use_id === 'string' && block.tool_use_id ? block.tool_use_id : 'call_unknown';
        const text = typeof block.content === 'string' ? block.content : stringifyToolContent(block.content);
        if (expectedSet.has(id)) {
          const existing = byId.get(id);
          if (existing) {
            existing.content = existing.content && text ? `${existing.content}\n${text}` : (existing.content || text);
          } else {
            byId.set(id, { ...block, tool_use_id: id, content: text });
          }
        } else {
          other.push({ type: 'text', text: text ? `[tool_result ${id}]: ${text}` : `[tool_result ${id}]` });
        }
      } else {
        other.push(block);
      }
    }
    const orderedResults = [];
    for (const id of expectedIds) {
      orderedResults.push(byId.get(id) || { type: 'tool_result', tool_use_id: id, content: '', is_error: true });
    }
    const combined = [...orderedResults, ...other];
    msg.content = combined.length ? combined : [{ type: 'text', text: ' ' }];
  }
  return messages;
}

function convertTools(tools) {
  if (!Array.isArray(tools) || !tools.length) return undefined;
  const out = [];
  for (const tool of tools) {
    if (!tool || typeof tool !== 'object') continue;
    if (tool.type && tool.type !== 'function') continue;
    const fn = tool.type === 'function' && tool.function && typeof tool.function === 'object' ? tool.function : tool;
    if (typeof fn.name !== 'string' || !fn.name) continue;
    const rawParams = (fn.parameters && typeof fn.parameters === 'object' && !Array.isArray(fn.parameters))
      ? fn.parameters : null;
    const inputSchema = rawParams
      ? (rawParams.type ? rawParams : { type: 'object', properties: {}, ...rawParams })
      : { type: 'object', properties: {} };
    const item = {
      name: fn.name,
      input_schema: inputSchema,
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
    if (choice.type === 'auto') return { type: 'auto' };
    if (choice.type === 'none') return { type: 'none' };
    if (choice.type === 'any' || choice.type === 'required') return { type: 'any' };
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

function unsupportedParameter(param) {
  return Object.assign(Error(param + ' is unsupported when translating this model to Messages'), {
    code: 'unsupported_parameter', param,
  });
}

function chatCompletionsToMessages(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('请求体必须是 JSON 对象');
  if (typeof raw.model !== 'string' || !raw.model.trim()) throw Error('model 必须是非空字符串');
  if (!Array.isArray(raw.messages) || !raw.messages.length) throw Error('messages 必须是非空数组');

  if (raw.response_format != null && raw.response_format.type !== 'text') throw unsupportedParameter('response_format');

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
      if (blocks.length) pushMessage(messages, 'user', blocks);
      else if (messages.at(-1)?.role !== 'user') pushMessage(messages, 'user', [{ type: 'text', text: ' ' }]);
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

  normalizeTranslatedMessages(messages);

  const out = {
    model: raw.model,
    messages,
    stream: raw.stream === true,
  };
  if (system.length) out.system = system;
  const maxTokens = raw.max_completion_tokens ?? raw.max_tokens;
  if (Number.isSafeInteger(maxTokens) && maxTokens > 0) out.max_tokens = maxTokens;
  if (typeof raw.stop === 'string' && raw.stop) out.stop_sequences = [raw.stop];
  else if (Array.isArray(raw.stop)) {
    const stops = raw.stop.filter((s) => typeof s === 'string' && s);
    if (stops.length) out.stop_sequences = stops;
  }
  if (Number.isFinite(raw.temperature)) out.temperature = raw.temperature;
  if (Number.isFinite(raw.top_p)) out.top_p = raw.top_p;
  const tools = convertTools(raw.tools);
  if (tools) {
    out.tools = tools;
    const toolChoice = convertToolChoice(raw.tool_choice);
    if (toolChoice) out.tool_choice = toolChoice;
  }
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

  if (raw.previous_response_id != null) throw unsupportedParameter('previous_response_id');
  if (raw.conversation != null) throw unsupportedParameter('conversation');
  if (raw.text?.format != null && raw.text.format.type !== 'text') throw unsupportedParameter('text.format');

  const system = [];
  if (typeof raw.instructions === 'string' && raw.instructions.trim()) {
    system.push({ type: 'text', text: raw.instructions });
  }
  const messages = [];
  if (typeof raw.input === 'string') {
    pushMessage(messages, 'user', [{ type: 'text', text: raw.input || ' ' }]);
  } else {
    for (const item of raw.input) {
      if (!item || typeof item !== 'object') continue;
      if (item.type === 'function_call') {
        if (typeof item.name === 'string' && item.name) {
          const id = (typeof item.call_id === 'string' && item.call_id)
            || (typeof item.id === 'string' && item.id)
            || ('call_' + crypto.randomBytes(6).toString('hex'));
          pushMessage(messages, 'assistant', [{
            type: 'tool_use',
            id,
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
      } else if (role === 'user') {
        const blocks = convertContentParts(item.content);
        if (blocks.length) pushMessage(messages, 'user', blocks);
        else if (messages.at(-1)?.role !== 'user') pushMessage(messages, 'user', [{ type: 'text', text: ' ' }]);
      } else if (role === 'assistant') {
        pushMessage(messages, 'assistant', convertContentParts(item.content));
      }
    }
  }

  normalizeTranslatedMessages(messages);

  const out = {
    model: raw.model,
    messages,
    stream: raw.stream === true,
  };
  if (system.length) out.system = system;
  const maxTokens = raw.max_output_tokens ?? raw.max_completion_tokens;
  if (Number.isSafeInteger(maxTokens) && maxTokens > 0) out.max_tokens = maxTokens;
  const tools = convertTools(raw.tools);
  if (tools) {
    out.tools = tools;
    const toolChoice = convertToolChoice(raw.tool_choice);
    if (toolChoice) out.tool_choice = toolChoice;
  }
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

function nonNegToken(v) {
  return Number.isFinite(v) && v > 0 ? v : 0;
}

function mergeUsage(target, patch) {
  if (!patch || typeof patch !== 'object') return;
  for (const k of ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']) {
    const v = patch[k];
    if (Number.isFinite(v) && v >= 0 && (v > 0 || target[k] === 0)) target[k] = v;
  }
}

function buildChatUsage(usage) {
  if (!usage || typeof usage !== 'object') return undefined;
  const baseInput = nonNegToken(usage.input_tokens);
  const cacheRead = nonNegToken(usage.cache_read_input_tokens);
  const cacheCreate = nonNegToken(usage.cache_creation_input_tokens);
  const prompt = baseInput + cacheRead + cacheCreate;
  const completion = nonNegToken(usage.output_tokens);
  const out = { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion };
  if (cacheRead > 0) out.prompt_tokens_details = { cached_tokens: cacheRead };
  return out;
}

function buildResponsesUsage(usage) {
  if (!usage || typeof usage !== 'object') return undefined;
  const baseInput = nonNegToken(usage.input_tokens);
  const cacheRead = nonNegToken(usage.cache_read_input_tokens);
  const cacheCreate = nonNegToken(usage.cache_creation_input_tokens);
  const input = baseInput + cacheRead + cacheCreate;
  const output = nonNegToken(usage.output_tokens);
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
    else if (b.type === 'tool_use' && typeof b.name === 'string' && b.name) {
      toolCalls.push({
        id: typeof b.id === 'string' && b.id ? b.id : 'call_' + crypto.randomBytes(6).toString('hex'),
        type: 'function',
        function: { name: b.name, arguments: JSON.stringify(parseJsonObject(b.input)) },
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
    choices: [{ index: 0, message, finish_reason: mapStopReason(msg?.stop_reason || (toolCalls.length ? 'tool_use' : null)) }],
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
    } else if (b.type === 'tool_use' && typeof b.name === 'string' && b.name) {
      const callId = typeof b.id === 'string' && b.id ? b.id : 'call_' + crypto.randomBytes(6).toString('hex');
      output.push({
        id: 'fc_' + callId.replace(/^toolu_/, ''),
        type: 'function_call',
        status: 'completed',
        call_id: callId,
        name: b.name,
        arguments: JSON.stringify(parseJsonObject(b.input)),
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
    ...(msg?.stop_reason === 'max_tokens' ? { incomplete_details: { reason: 'max_output_tokens' } } : {}),
    model: msg?.model || fallbackModel,
    output,
  };
  const usage = buildResponsesUsage(msg?.usage);
  if (usage) out.usage = usage;
  return out;
}

async function readMessagesStream(upstream, downstream, onFrame, { firstEventTimeoutMs, onEvent, onServed }) {
  const failure = (code) => Object.assign(Error(code), { code });
  let started = false;
  let seenStart = false;
  let batch = [];
  const events = new TerminalEvents('messages', (event, type) => {
    onEvent?.(event, type);
    if (failedEvent(event)) return;
    if (type === 'message_start') seenStart = true;
    if (seenStart) batch.push(event);
  }, (served) => Boolean(onServed?.(served)));
  const timer = setTimeout(() => upstream.destroy(failure('upstream_stream_first_event_timeout')), firstEventTimeoutMs);
  timer.unref();
  try {
    if (downstream.destroyed) throw failure('client_disconnected');
    for await (const chunk of upstream) {
      if (downstream.destroyed) throw failure('client_disconnected');
      batch = [];
      events.push(chunk);
      if (events.failed) throw events.error;
      if (batch.length) {
        if (!started) {
          started = true;
          clearTimeout(timer);
        }
        for (const ev of batch) {
          if (downstream.destroyed) throw failure('client_disconnected');
          onFrame(ev);
        }
      }
      if (downstream.writableNeedDrain) await waitForDrain(downstream);
      if (events.done) {
        if (started) return;
        break;
      }
    }
    throw failure(started ? 'upstream_stream_truncated' : 'upstream_stream_empty');
  } finally {
    clearTimeout(timer);
    upstream.destroy();
  }
}

async function pipeMessagesToChatCompletions(upRes, res, {
  model = '', includeUsage = true, begin, firstEventTimeoutMs = 60000, onServed, onEvent,
} = {}) {
  let started = false;
  let id = 'chatcmpl-' + crypto.randomBytes(8).toString('hex');
  const created = Math.floor(Date.now() / 1000);
  let servedModel = model;
  let stopReason = null;
  const usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  let toolCount = 0;
  const toolIndexByBlock = new Map();

  const ensureStart = () => {
    if (started) return;
    started = true;
    begin?.();
    writeChunk({ role: 'assistant', content: '' }, null);
  };
  const writeChunk = (delta, finishReason, extra = {}) => {
    if (res.destroyed) return;
    res.write('data: ' + JSON.stringify({
      id, object: 'chat.completion.chunk', created, model: servedModel,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
      ...extra,
    }) + '\n\n');
  };
  const finalizeTool = (entry) => {
    if (!entry || entry.closed) return;
    entry.closed = true;
    if (!entry.hasArgs) {
      writeChunk({ tool_calls: [{ index: entry.idx, function: { arguments: entry.fallbackArgs } }] }, null);
    }
  };

  await readMessagesStream(upRes, res, (ev) => {
    if (ev.type === 'message_start') {
      if (ev.message && typeof ev.message === 'object') {
        if (ev.message.id) id = 'chatcmpl-' + String(ev.message.id).replace(/^msg_/, '');
        if (ev.message.model) servedModel = ev.message.model;
        mergeUsage(usage, ev.message.usage);
      }
      ensureStart();
      return;
    }
    if (ev.type === 'content_block_start' && ev.content_block) {
      ensureStart();
      if (ev.content_block.type === 'text' && typeof ev.content_block.text === 'string' && ev.content_block.text) {
        writeChunk({ content: ev.content_block.text }, null);
      } else if (ev.content_block.type === 'thinking' && typeof ev.content_block.thinking === 'string' && ev.content_block.thinking) {
        writeChunk({ reasoning_content: ev.content_block.thinking }, null);
      } else if (ev.content_block.type === 'tool_use') {
        const idx = toolCount++;
        const callId = typeof ev.content_block.id === 'string' && ev.content_block.id
          ? ev.content_block.id : 'call_' + crypto.randomBytes(6).toString('hex');
        const fallbackArgs = JSON.stringify(parseJsonObject(ev.content_block.input));
        toolIndexByBlock.set(ev.index, { idx, hasArgs: false, fallbackArgs, closed: false });
        writeChunk({
          tool_calls: [{
            index: idx,
            id: callId,
            type: 'function',
            function: { name: typeof ev.content_block.name === 'string' ? ev.content_block.name : '', arguments: '' },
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
        const entry = toolIndexByBlock.get(ev.index);
        if (!entry || !ev.delta.partial_json) return;
        if (ev.delta.partial_json.trim().length > 0) entry.hasArgs = true;
        writeChunk({ tool_calls: [{ index: entry.idx, function: { arguments: ev.delta.partial_json } }] }, null);
      }
      return;
    }
    if (ev.type === 'content_block_stop') {
      finalizeTool(toolIndexByBlock.get(ev.index));
      return;
    }
    if (ev.type === 'message_delta') {
      ensureStart();
      if (ev.delta?.stop_reason) stopReason = ev.delta.stop_reason;
      mergeUsage(usage, ev.usage);
    }
  }, { firstEventTimeoutMs, onEvent, onServed });

  for (const entry of toolIndexByBlock.values()) finalizeTool(entry);
  if (!res.destroyed) {
    writeChunk({}, mapStopReason(stopReason || (toolCount > 0 ? 'tool_use' : null)));
    if (includeUsage) {
      res.write('data: ' + JSON.stringify({
        id, object: 'chat.completion.chunk', created, model: servedModel, choices: [], usage: buildChatUsage(usage),
      }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  }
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
  const usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  const itemsByBlock = new Map();
  const outputItems = [];
  let outputIndex = 0;

  const emit = (type, payload) => {
    if (res.destroyed) return;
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
  const closeEntry = (entry) => {
    if (!entry || entry.closed) return;
    entry.closed = true;
    if (entry.kind === 'text') {
      emit('response.output_text.done', { item_id: entry.item.id, output_index: entry.idx, content_index: 0, text: entry.item.content[0].text });
    } else if (entry.kind === 'tool') {
      if (!entry.hasArgs) {
        entry.item.arguments = entry.fallbackArgs;
        emit('response.function_call_arguments.delta', { item_id: entry.item.id, output_index: entry.idx, delta: entry.fallbackArgs });
      }
      emit('response.function_call_arguments.done', { item_id: entry.item.id, output_index: entry.idx, arguments: entry.item.arguments });
    }
    entry.item.status = 'completed';
    outputItems[entry.idx] = entry.item;
    emit('response.output_item.done', { output_index: entry.idx, item: entry.item });
  };

  await readMessagesStream(upRes, res, (ev) => {
    if (ev.type === 'message_start') {
      if (ev.message && typeof ev.message === 'object') {
        if (ev.message.id) respId = 'resp_' + String(ev.message.id).replace(/^msg_/, '');
        if (ev.message.model) servedModel = ev.message.model;
        mergeUsage(usage, ev.message.usage);
      }
      ensureStart();
      return;
    }
    if (ev.type === 'content_block_start' && ev.content_block) {
      ensureStart();
      if (ev.content_block.type === 'text') {
        const idx = outputIndex++;
        const item = { id: 'msg_' + crypto.randomBytes(6).toString('hex'), type: 'message', status: 'in_progress', role: 'assistant', content: [{ type: 'output_text', text: '', annotations: [] }] };
        itemsByBlock.set(ev.index, { idx, kind: 'text', item, closed: false });
        emit('response.output_item.added', { output_index: idx, item });
        if (typeof ev.content_block.text === 'string' && ev.content_block.text) {
          item.content[0].text += ev.content_block.text;
          emit('response.output_text.delta', { item_id: item.id, output_index: idx, content_index: 0, delta: ev.content_block.text });
        }
      } else if (ev.content_block.type === 'tool_use') {
        const idx = outputIndex++;
        const callId = typeof ev.content_block.id === 'string' && ev.content_block.id
          ? ev.content_block.id : 'call_' + crypto.randomBytes(6).toString('hex');
        const fallbackArgs = JSON.stringify(parseJsonObject(ev.content_block.input));
        const item = { id: 'fc_' + callId.replace(/^toolu_/, ''), type: 'function_call', status: 'in_progress', call_id: callId, name: typeof ev.content_block.name === 'string' ? ev.content_block.name : '', arguments: '' };
        itemsByBlock.set(ev.index, { idx, kind: 'tool', item, hasArgs: false, fallbackArgs, closed: false });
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
      } else if (entry.kind === 'tool' && ev.delta.type === 'input_json_delta' && typeof ev.delta.partial_json === 'string' && ev.delta.partial_json) {
        if (ev.delta.partial_json.trim().length > 0) entry.hasArgs = true;
        entry.item.arguments += ev.delta.partial_json;
        emit('response.function_call_arguments.delta', { item_id: entry.item.id, output_index: entry.idx, delta: ev.delta.partial_json });
      }
      return;
    }
    if (ev.type === 'content_block_stop') {
      closeEntry(itemsByBlock.get(ev.index));
      return;
    }
    if (ev.type === 'message_delta') {
      ensureStart();
      if (ev.delta?.stop_reason) stopReason = ev.delta.stop_reason;
      mergeUsage(usage, ev.usage);
    }
  }, { firstEventTimeoutMs, onEvent, onServed });

  const openEntries = [...itemsByBlock.values()].filter((e) => !e.closed).sort((a, b) => a.idx - b.idx);
  for (const entry of openEntries) closeEntry(entry);

  if (!res.destroyed) {
    const incomplete = stopReason === 'max_tokens';
    emit(incomplete ? 'response.incomplete' : 'response.completed', {
      response: {
        id: respId, object: 'response', created_at: createdAt,
        status: incomplete ? 'incomplete' : 'completed',
        ...(incomplete ? { incomplete_details: { reason: 'max_output_tokens' } } : {}),
        model: servedModel, output: outputItems.filter(Boolean), usage: buildResponsesUsage(usage),
      },
    });
    res.end();
  }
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
