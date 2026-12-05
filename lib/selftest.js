'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { DEFAULT_CONFIG, deepMerge, secretMatches } = require('./config');
const { log } = require('./log');
const {
  CC_SYSTEM,
  CC_PREFIX,
  needsCCInjection,
  hasCC,
  injectCC,
  compileRe,
  sanitizeMessagesRequest,
} = require('./models');
const { mergedHeaders } = require('./clients');
const { presentedKey } = require('./proxy');

function cmdSelftest() {
  const {
    hexToIPv4,
    hexToIPv6,
    parseProcNetTcpText,
    isLoopbackReachable,
    extractSettingsPath,
    resolveAgentEnv,
    tokenFingerprint,
    classifyResponse,
  } = require('./session-backend');

  const cases = [];
  const eq = (name, got, want) => {
    const ok = JSON.stringify(got) === JSON.stringify(want);
    cases.push({ name, ok, got, want });
  };

  // --- /proc/net/tcp 地址解码（小端十六进制）---
  eq('hexToIPv4 127.0.0.1', hexToIPv4('0100007F'), '127.0.0.1');
  eq('hexToIPv4 0.0.0.0', hexToIPv4('00000000'), '0.0.0.0');
  eq('hexToIPv4 192.168.1.10', hexToIPv4('0A01A8C0'), '192.168.1.10');
  eq('hexToIPv6 ::', hexToIPv6('0'.repeat(32)), '::');
  eq('hexToIPv6 ::1', hexToIPv6('00000000000000000000000001000000'), '::1');
  eq('hexToIPv6 v4-mapped 127.0.0.1',
    hexToIPv6('0000000000000000FFFF00000100007F'), '::ffff:127.0.0.1');

  const tcp = [
    '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
    '   0: 0100007F:2274 00000000:0000 0A 00000000:00000000 00:00000000  00000000  1000        0 90001 1 0000 100',
    '   1: 0100007F:1F90 0100007F:C350 01 00000000:00000000 00:00000000  00000000  1000        0 90002 1 0000 100',
    '   2: 00000000:1388 00000000:0000 0A 00000000:00000000 00:00000000  00000000  1000        0 99999 1 0000 100',
  ].join('\n');
  const out4 = [];
  parseProcNetTcpText(tcp, false, new Map([['90001', 4242], ['90002', 4242]]), out4);
  eq('parseProcNetTcp 只取 LISTEN + 已知 inode',
    out4, [{ addr: '127.0.0.1', port: 0x2274, pid: 4242 }]);

  const tcp6 = [
    '  sl  local_address                         remote_address                        st ... inode',
    '   0: 0000000000000000FFFF00000100007F:2266 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000  00000000  1000        0 90003 1 0000 100',
  ].join('\n');
  const out6 = [];
  parseProcNetTcpText(tcp6, true, new Map([['90003', 777]]), out6);
  eq('parseProcNetTcp6 v4-mapped',
    out6, [{ addr: '::ffff:127.0.0.1', port: 0x2266, pid: 777 }]);

  eq('loopback 判定', [
    isLoopbackReachable('127.0.0.1'), isLoopbackReachable('0.0.0.0'),
    isLoopbackReachable('::1'), isLoopbackReachable('::ffff:127.0.0.1'),
    isLoopbackReachable('192.168.1.5'), isLoopbackReachable(''),
  ], [true, true, true, true, false, false]);

  const realCmd = 'C:\\Users\\x\\.local\\bin\\claude.EXE -p --verbose --output-format stream-json ' +
    '--model claude-opus-5[1m] --settings C:\\Users\\x\\AppData\\Local\\Temp\\' +
    'mirasim-claude-settings-8ec9bc0fd66bd206.json --effort high --resume abc';
  eq('extractSettingsPath 真实命令行',
    path.win32.basename(extractSettingsPath(realCmd) || ''), 'mirasim-claude-settings-8ec9bc0fd66bd206.json');
  eq('extractSettingsPath 带引号',
    path.win32.basename(extractSettingsPath('claude --settings "C:\\a b\\mirasim-claude-settings-1.json" -p') || ''),
    'mirasim-claude-settings-1.json');
  eq('extractSettingsPath 拒绝非 mirasim 文件',
    extractSettingsPath('claude --settings /home/u/.claude/settings.json -p'), null);
  eq('extractSettingsPath 无 --settings', extractSettingsPath('claude -p hi'), null);

  const tmpFile = path.join(os.tmpdir(), `mirasim-claude-settings-${process.pid}-selftest.json`);
  try {
    fs.writeFileSync(tmpFile, JSON.stringify({
      env: {
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:8812',
        ANTHROPIC_AUTH_TOKEN: 'sk-fake-token-abc',
        ANTHROPIC_API_KEY: '',
      },
    }));
    const a1 = resolveAgentEnv(`claude -p --settings ${tmpFile} --effort high`, process.pid);
    eq('resolveAgentEnv 走 settings 文件',
      [a1.base_url, a1.base_port, a1.token_len, a1.token_source],
      ['http://127.0.0.1:8812', 8812, 17, 'settings_file']);
    eq('resolveAgentEnv token 指纹稳定', a1.token_fp, tokenFingerprint('sk-fake-token-abc'));
  } finally {
    try { fs.unlinkSync(tmpFile); } catch { /* 清理失败无所谓 */ }
  }
  const gone = resolveAgentEnv('claude --settings /nope/mirasim-claude-settings-x.json -p', 0);
  eq('resolveAgentEnv settings 文件缺失时降级', [gone.base_url, gone.token_source], [null, null]);

  const a2 = resolveAgentEnv('env ANTHROPIC_BASE_URL=http://127.0.0.1:9001 ANTHROPIC_AUTH_TOKEN=zzz claude', 0);
  eq('resolveAgentEnv 走命令行内联',
    [a2.base_url, a2.base_port, a2.token_len, a2.token_source],
    ['http://127.0.0.1:9001', 9001, 3, 'cmdline']);
  eq('resolveAgentEnv 无匹配', resolveAgentEnv('node mirasim-bridge.js observe', 0).base_url, null);
  const a3 = resolveAgentEnv('env ANTHROPIC_BASE_URL=http://127.0.0.1:9002/AbC123xYz_ ANTHROPIC_AUTH_TOKEN=t claude', 0, { withSecret: true });
  eq('resolveAgentEnv 保留随机路径前缀', [a3.base_port, a3.base_path], [9002, '/AbC123xYz_']);
  const a4 = resolveAgentEnv('env ANTHROPIC_BASE_URL=http://127.0.0.1:9003 ANTHROPIC_AUTH_TOKEN=t claude', 0);
  eq('resolveAgentEnv 无路径前缀时为空串', a4.base_path, '');

  const cls = (s, ct, body) => classifyResponse(s, { 'content-type': ct }, body, 1, 1).class;
  eq('分类 proxy', cls(200, 'application/json', '{"data":[{"id":"claude-haiku"}]}'), 'proxy');
  eq('分类 webui', cls(200, 'text/html', '<!doctype html><html>'), 'webui');
  eq('分类 auth (shell 端口)', cls(401, 'application/json', '{"error":"bad shell token"}'), 'auth');
  eq('分类 auth (反代端点)',
    cls(401, 'application/json',
      '{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}'), 'auth');
  eq('分类 other', cls(200, 'text/plain', 'pong'), 'other');

  eq('needsCC /v1/messages', needsCCInjection('/v1/messages'), true);
  eq('needsCC 带 query', needsCCInjection('/v1/messages?beta=true'), true);
  eq('needsCC count_tokens 不注入', needsCCInjection('/v1/messages/count_tokens'), false);
  eq('needsCC /v1/models 不注入', needsCCInjection('/v1/models'), false);

  eq('注入：原本没有 system',
    injectCC({ model: 'm' }).system, [{ type: 'text', text: CC_SYSTEM }]);
  eq('注入：客户端是字符串 system',
    injectCC({ system: 'Be terse.' }).system,
    [{ type: 'text', text: CC_SYSTEM }, { type: 'text', text: 'Be terse.' }]);
  eq('注入：客户端是数组 system',
    injectCC({ system: [{ type: 'text', text: 'Be terse.' }] }).system,
    [{ type: 'text', text: CC_SYSTEM }, { type: 'text', text: 'Be terse.' }]);

  const already = { system: [{ type: 'text', text: CC_SYSTEM }, { type: 'text', text: 'x' }] };
  eq('幂等：数组里已有 CC 块', injectCC(already) === already, true);
  const alreadyStr = { system: CC_SYSTEM + ' And be terse.' };
  eq('幂等：字符串已以 CC 开头', injectCC(alreadyStr) === alreadyStr, true);
  eq('幂等：CC 少末尾句号也算',
    injectCC({ system: CC_PREFIX }) === undefined, false);
  eq('幂等：CC 少末尾句号不重复注入',
    Array.isArray(injectCC({ system: CC_PREFIX }).system), false);
  eq('非 CC 的 system 要注入',
    injectCC({ system: 'You are a helpful assistant.' }).system.length, 2);
  eq('短前缀不算已有', injectCC({ system: 'You are Claude Code' }).system.length, 2);

  const tcfg = deepMerge({}, DEFAULT_CONFIG);
  tcfg.constraints.model_block = 'fable';
  const san = (o) => sanitizeMessagesRequest(o, tcfg);
  const tcfgHaiku = deepMerge({}, DEFAULT_CONFIG);
  tcfgHaiku.constraints.sampling_models = 'haiku';
  const sanH = (o) => sanitizeMessagesRequest(o, tcfgHaiku);
  const msg = (role, text) => ({ role, content: [{ type: 'text', text }] });

  {
    const r = san({ model: 'claude-haiku-4-5', messages: [msg('user', 'hi')], max_tokens: 10, temperature: 0.8 });
    eq('清洗：默认全部剥采样参数',
      [r.error, 'temperature' in r.body, r.notes.includes('sampling_stripped')],
      [null, false, true]);
  }
  {
    const r = sanH({ model: 'claude-sonnet-5', messages: [msg('user', 'hi')], max_tokens: 10, temperature: 1, top_p: 0.9 });
    eq('清洗：白名单外模型剥采样参数',
      [r.error, 'temperature' in r.body, 'top_p' in r.body, r.notes.includes('sampling_stripped')],
      [null, false, false, true]);
  }
  {
    const r = sanH({ model: 'claude-haiku-4-5', messages: [msg('user', 'hi')], max_tokens: 10, temperature: 0.8 });
    eq('清洗：白名单内保留采样参数', [r.error, r.body.temperature], [null, 0.8]);
  }
  {
    const r = sanH({ model: 'claude-haiku-4-5', messages: [msg('user', 'hi')], max_tokens: 10, temperature: 1.7 });
    eq('清洗：temperature 钳到 1', [r.error, r.body.temperature, r.notes.includes('temp_clamped')], [null, 1, true]);
  }
  {
    const r = sanH({ model: 'claude-haiku-4-5', messages: [msg('user', 'hi')], max_tokens: 10, temperature: 0.5, top_p: 0.9 });
    eq('清洗：temp+top_p 只留 temp', [r.error, 'top_p' in r.body], [null, false]);
  }
  {
    const scope = { type: 'ephemeral', ttl: '1h', scope: 'global' };
    const r = san({
      model: 'claude-haiku-4-5', max_tokens: 10,
      system: [{ type: 'text', text: 'x', cache_control: { ...scope } }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi', cache_control: { ...scope } }] }],
      tools: [{ name: 't', input_schema: {}, cache_control: { ...scope } }],
    });
    const msgCc = r.body.messages[0].content[0].cache_control;
    const toolCc = r.body.tools[0].cache_control;
    eq('清洗：剥 scope 留 ttl', [r.error, msgCc, toolCc], [null, { type: 'ephemeral', ttl: '1h' }, { type: 'ephemeral', ttl: '1h' }]);
  }
  {
    const r = san({ model: 'claude-haiku-4-5', messages: [msg('user', 'hi')], max_tokens: 10, tool_choice: null });
    eq('清洗：剥顶层 null 字段', [r.error, 'tool_choice' in r.body], [null, false]);
  }
  {
    const r = san({
      model: 'claude-haiku-4-5', max_tokens: 10,
      messages: [
        msg('user', 'a'),
        msg('assistant', 'r1'), msg('assistant', 'r2'), msg('assistant', 'r3'),
        { role: 'user', content: [{ type: 'text', text: '' }, { type: 'text', text: '   ' }, { type: 'text', text: 'b' }] },
      ],
    });
    eq('清洗：合并连续 assistant', [r.error, r.body.messages.length, r.body.messages[1].content.length],
      [null, 3, 3]);
    eq('清洗：丢空块留空白块', r.body.messages[2].content.map((b) => b.text), ['   ', 'b']);
  }
  {
    const bad = san({ model: 'claude-sonnet-5', messages: [msg('user', 'a'), msg('assistant', 'r')], max_tokens: 10 });
    eq('清洗：推理模型 prefill 报明确错', [Boolean(bad.error), /prefill/.test(bad.error?.message || '')], [true, true]);
    const ok = sanH({ model: 'claude-haiku-4-5', messages: [msg('user', 'a'), msg('assistant', 'r')], max_tokens: 10 });
    eq('清洗：haiku prefill 放行', ok.error, null);
  }
  eq('清洗：messages 空数组报错', Boolean(san({ model: 'claude-haiku-4-5', messages: [], max_tokens: 10 }).error), true);
  eq('清洗：messages 非数组报错', Boolean(san({ model: 'claude-haiku-4-5', messages: 'x', max_tokens: 10 }).error), true);
  {
    const r = san({ model: 'claude-haiku-4-5', messages: [msg('user', 'hi')], max_tokens: 10, stop_sequences: ['\n', ' ', 'STOP'] });
    eq('清洗：过滤空白 stop', r.body.stop_sequences, ['STOP']);
    const r2 = san({ model: 'claude-haiku-4-5', messages: [msg('user', 'hi')], max_tokens: 10, stop_sequences: ['\n', '  '] });
    eq('清洗：全空白则删字段', 'stop_sequences' in r2.body, false);
  }
  eq('清洗：max_tokens=0 回落默认', san({ model: 'claude-sonnet-5', messages: [msg('user', 'hi')], max_tokens: 0 }).body.max_tokens, 8192);
  eq('清洗：max_tokens=5 保留', san({ model: 'claude-sonnet-5', messages: [msg('user', 'hi')], max_tokens: 5 }).body.max_tokens, 5);
  {
    const r = san({ model: 'claude-opus-5[1M]', messages: [msg('user', 'hi')], max_tokens: 10 });
    eq('清洗：[1M] 后缀透传不报错', [r.error, r.body.model, r.notes.includes('model_1m_suffix')], [null, 'claude-opus-5[1M]', true]);
    eq('清洗：[1M] 后缀仍命中黑名单', san({ model: 'claude-fable-5[1m]', messages: [msg('user', 'hi')], max_tokens: 10 }).error?.code, 'model_blocked');
  }
  {
    const r = san({ model: 'claude-fable-5', messages: [msg('user', 'hi')], max_tokens: 10 });
    eq('清洗：黑名单模型报明确错', [Boolean(r.error), r.error?.code], [true, 'model_blocked']);
  }
  {
    const r = san({ model: 'claude-haiku-4-5', messages: [msg('user', 'hi')], max_tokens: 10 });
    eq('清洗后 CC 已注入', hasCC(r.body.system), true);
    const withCC = san({ model: 'claude-haiku-4-5', system: CC_SYSTEM, messages: [msg('user', 'hi')], max_tokens: 10 });
    eq('清洗对已有 CC 幂等', JSON.stringify(withCC.body.system), JSON.stringify(CC_SYSTEM));
  }
  {
    const h = mergedHeaders({ 'content-type': 'text/event-stream', 'x-a': '1', connection: 'keep' },
      { 'Content-Type': 'application/json', 'content-length': 5 });
    eq('头部合并小写覆盖', [h['content-type'], h['Content-Type'], h['x-a'], h.connection], [undefined, 'application/json', '1', undefined]);
  }

  {
    const a = compileRe('^claude-'), b = compileRe('^claude-');
    eq('compileRe 缓存同一实例', a === b, true);
    eq('compileRe 无效正则返回 null', compileRe('(['), null);
    eq('compileRe 空串返回 null', compileRe(''), null);
  }

  {
    const k1 = presentedKey({ headers: { 'x-api-key': ' k1 ' } });
    const k2 = presentedKey({ headers: { authorization: 'Bearer k2' } });
    const k3 = presentedKey({ headers: { 'x-api-key': 'k1', authorization: 'Bearer k2' } });
    const k4 = presentedKey({ headers: {} });
    eq('presentedKey 双通道', [k1, k2, k3, k4], ['k1', 'k2', 'k1', null]);
  }

  eq('secretMatches 相同', secretMatches('abc123', 'abc123'), true);
  eq('secretMatches 不同', secretMatches('abc123', 'abc124'), false);
  eq('secretMatches 长度不同', secretMatches('abc', 'abcd'), false);

  const failed = cases.filter((c) => !c.ok);
  for (const c of cases) {
    log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}`);
    if (!c.ok) {
      log(`      得到 ${JSON.stringify(c.got)}`);
      log(`      期望 ${JSON.stringify(c.want)}`);
    }
  }
  log(`${cases.length - failed.length}/${cases.length} 通过`);
  if (failed.length) process.exitCode = 1;
}

module.exports = { cmdSelftest };
