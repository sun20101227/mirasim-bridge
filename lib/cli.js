'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { spawnSync } = require('node:child_process');
const {
  ROOT_DIR,
  VERSION,
  DEFAULT_CONFIG,
  deepMerge,
  parseArgs,
  loadConfig,
  validateConfig,
  effectiveConcurrency,
  effectiveInterval,
  bridgeBaseUrl,
  relaySettingPath,
  usesRelayApi,
  secretMatches,
} = require('./config');
const { ts, log, warn, fatal } = require('./log');
const {
  CC_SYSTEM,
  CC_PREFIX,
  needsCCInjection,
  hasCC,
  injectCC,
  compileRe,
  modelFamily,
  isModelAllowed,
  sanitizeMessagesRequest,
  upstreamErrorSummary,
} = require('./models');
const {
  getRelay,
  resolveTarget,
  invalidateTarget,
  probeUpstream,
  mergedHeaders,
  fetchRoster,
  fetchSpaceCredit,
  diagnosticTarget,
  diagnosticRequest,
  getDiagnosticCatalog,
  checkDiagnosticModel,
} = require('./clients');
const { s2, cmdRegister, cmdPause, cmdResume, cmdGroups } = require('./sub2api');
const {
  newAccountCtx,
  loadHostedAccount,
  AccountHub,
  registerHubAccount,
  accountHealthTick,
  refreshSpaceCredit,
  refreshQuota,
  refreshMembership,
  quotaProbeCooldownMs,
} = require('./accounts');
const { createBridgeServer, createShutdownHandler, presentedKey } = require('./proxy');
const { loadCredential } = require('./relay');
const { summarizeLimits } = require('./quota');
const { rosterIds } = require('./roster');
const { summarizeCredit, summarizeNodes, isNodeId } = require('./space-credit');

async function cmdDiscover(cfg, args) {
  const { scanOnce, chooseProxyPort } = require('./session-backend');
  const snap = await scanOnce(cfg, { trackAgents: cfg.observe.track_agents });
  const rows = [...snap.entries.values()];

  if (args.flags.json) {
    process.stdout.write(JSON.stringify({
      ts: snap.ts,
      platform: process.platform,
      processes: snap.procs,
      candidates: rows,
      agents: snap.agents,
      proxy_port: chooseProxyPort(snap.entries, null),
    }, null, 2) + '\n');
    return;
  }

  log(`平台 ${process.platform} / 匹配模式 ${JSON.stringify(cfg.discovery.process_match)}`);
  if (!snap.procs.length) {
    warn('没有找到 Mirasim 进程。应用没启动？或需要调整 discovery.process_match。');
    return;
  }
  log(`命中进程 ${snap.procs.length} 个：`);
  for (const p of snap.procs) {
    log(`  pid=${p.pid} name=${p.name || '?'} exe=${p.exe || '?'}`);
  }
  if (!rows.length) {
    warn('这些进程当前没有监听任何回环端口。');
    return;
  }

  log(`回环 LISTEN 端口 ${rows.length} 个：`);
  log('  PORT   PID     ADDR                 CLASS   HTTP  MS     MODELS');
  for (const r of rows) {
    const models = r.class === 'proxy'
      ? `${r.models.length}${r.models.length ? ' (' + r.models.slice(0, 3).join(', ') + (r.models.length > 3 ? ', …' : '') + ')' : ''}`
      : (r.error || '-');
    log(`  ${String(r.port).padEnd(6)} ${String(r.pid).padEnd(7)} ${r.addr.padEnd(20)} ` +
        `${r.class.padEnd(7)} ${String(r.status || '-').padEnd(5)} ${String(r.ms).padEnd(6)} ${models}`);
  }
  if (snap.agents.length) {
    log(`在跑的 agent CLI ${snap.agents.length} 个：`);
    for (const a of snap.agents) {
      log(`  pid=${a.pid} ppid=${a.ppid} name=${a.name} base_url=${a.base_url} ` +
          `token_fp=${a.token_fp || '-'} token_len=${a.token_len}`);
    }
  } else {
    log('当前没有 agent CLI 在跑（命令行里未见 ANTHROPIC_BASE_URL）。');
  }

  const proxy = chooseProxyPort(snap.entries, null);
  log(proxy ? `→ 目标端点：127.0.0.1:${proxy}` : '→ 未发现 proxy 形态端点（探测未带凭证，见 DESIGN.md §1）');
}

async function cmdObserve(cfg, args) {
  const { scanOnce, chooseProxyPort } = require('./session-backend');
  const intervalSec = Number(args.flags.interval) || cfg.observe.interval_sec;
  const outPath = path.resolve(
    typeof args.flags.out === 'string' ? args.flags.out : cfg.observe.out
  );
  const heartbeatSec = Number(args.flags.heartbeat) || cfg.observe.heartbeat_sec;
  const logAll = cfg.observe.log_all_ports;

  const stream = fs.createWriteStream(outPath, { flags: 'a' });
  let stopping = false;
  let lastHeartbeat = 0;
  let tick = 0;

  let prevPorts = new Map();
  let prevPids = new Set();
  let prevAgents = new Map();
  let prevProxy = null;
  const seenTokenFps = new Set();

  const emit = (event, fields = {}) => {
    const rec = { ts: ts(), event, ...fields };
    stream.write(JSON.stringify(rec) + '\n');
    const detail = Object.entries(fields)
      .filter(([, v]) => v !== null && v !== undefined && !Array.isArray(v))
      .map(([k, v]) => `${k}=${v}`)
      .join(' ');
    log(`${event.padEnd(14)} ${detail}`);
  };

  emit('observe_start', {
    version: VERSION,
    platform: process.platform,
    interval_sec: intervalSec,
    process_match: cfg.discovery.process_match.join(','),
    out: outPath,
  });

  const stop = (signal) => {
    if (stopping) return;
    stopping = true;
    emit('observe_stop', { signal, ticks: tick });
    stream.end(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));

  const runTick = async () => {
    if (stopping) return;
    tick++;
    let snap;
    try {
      snap = await scanOnce(cfg, { trackAgents: cfg.observe.track_agents });
    } catch (err) {
      emit('tick_error', { error: err.message });
      return;
    }

    const pids = new Set(snap.pids);
    for (const pid of pids) {
      if (!prevPids.has(pid)) {
        const p = snap.procs.find((x) => Number(x.pid) === pid);
        emit('process_up', { pid, name: (p && p.name) || null });
      }
    }
    for (const pid of prevPids) {
      if (!pids.has(pid)) emit('process_down', { pid });
    }

    const cur = new Map();
    for (const e of snap.entries.values()) {
      cur.set(e.port, {
        class: e.class, pid: e.pid, addr: e.addr,
        models_count: e.models ? e.models.length : 0,
        status: e.status, ms: e.ms, error: e.error || null,
      });
    }

    for (const [port, info] of cur) {
      const before = prevPorts.get(port);
      if (!before) {
        if (logAll || info.class === 'proxy') {
          emit('listen_up', {
            port, pid: info.pid, addr: info.addr, probe_class: info.class,
            http: info.status, models_count: info.models_count, ms: info.ms,
          });
        }
        if (info.class === 'proxy') {
          emit('proxy_up', { port, pid: info.pid, models_count: info.models_count });
        }
      } else if (before.class !== info.class) {
        emit('probe_class_change', {
          port, pid: info.pid, from: before.class, to: info.class,
          http: info.status, models_count: info.models_count, error: info.error,
        });
        if (info.class === 'proxy') emit('proxy_up', { port, pid: info.pid, models_count: info.models_count });
        if (before.class === 'proxy') emit('proxy_down', { port, pid: info.pid, reason: 'class_change', to: info.class });
      } else if (info.class === 'proxy' && before.models_count !== info.models_count) {
        emit('models_change', { port, from: before.models_count, to: info.models_count });
      }
    }

    for (const [port, before] of prevPorts) {
      if (!cur.has(port)) {
        if (logAll || before.class === 'proxy') {
          emit('listen_down', { port, pid: before.pid, was_class: before.class });
        }
        if (before.class === 'proxy') {
          emit('proxy_down', { port, pid: before.pid, reason: 'socket_gone' });
        }
      }
    }

    const curAgents = new Map(snap.agents.map((a) => [a.pid, a]));
    for (const [pid, a] of curAgents) {
      if (!prevAgents.has(pid)) {
        const fresh = a.token_fp && !seenTokenFps.has(a.token_fp);
        if (a.token_fp) seenTokenFps.add(a.token_fp);
        emit('agent_spawn', {
          pid, ppid: a.ppid, name: a.name,
          base_url: a.base_url, base_port: a.base_port,
          token_fp: a.token_fp, token_len: a.token_len,
          token_is_new: fresh,
          distinct_tokens_so_far: seenTokenFps.size,
        });
      }
    }
    for (const [pid, a] of prevAgents) {
      if (!curAgents.has(pid)) {
        emit('agent_exit', { pid, base_port: a.base_port, token_fp: a.token_fp });
      }
    }

    const proxy = chooseProxyPort(snap.entries, prevProxy);
    if (proxy !== prevProxy) {
      emit('proxy_switch', { from: prevProxy, to: proxy });
      prevProxy = proxy;
    }

    const now = Date.now();
    if (now - lastHeartbeat >= heartbeatSec * 1000) {
      lastHeartbeat = now;
      emit('heartbeat', {
        tick, pids: snap.pids.length, listen_ports: cur.size,
        proxy_port: proxy, agents: curAgents.size,
      });
    }

    prevPorts = cur;
    prevPids = pids;
    prevAgents = curAgents;
  };

  const loop = async () => {
    if (stopping) return;
    await runTick();
    if (!stopping) setTimeout(loop, intervalSec * 1000);
  };
  await loop();
}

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

async function cmdModels(cfg, args) {
  const target = diagnosticTarget(cfg, Boolean(args.flags.direct));
  const catalog = await getDiagnosticCatalog(target);
  let ids = catalog;
  if (typeof args.flags.model === 'string') {
    if (!catalog.includes(args.flags.model)) throw new Error('模型不在当前列表中：' + args.flags.model);
    ids = [args.flags.model];
  }
  if (typeof args.flags.family === 'string') ids = ids.filter((id) => modelFamily(id) === args.flags.family.toLowerCase());
  if (args.flags.check && typeof args.flags.model !== 'string') throw new Error('--check 必须同时指定 --model，避免无意批量消耗额度');
  const rows = [];
  for (const id of ids) rows.push(args.flags.check ? await checkDiagnosticModel(target, id, args) : { model: id, family: modelFamily(id), availability: 'not_tested' });
  if (args.flags.json) process.stdout.write(JSON.stringify(rows, null, 2) + '\n');
  else {
    for (const r of rows) log(args.flags.check ? `${r.ok ? 'OK' : 'FAIL'} ${r.model} HTTP ${r.status} ${r.error || JSON.stringify(r.text)}` : `${r.family.padEnd(9)} ${r.model}（仅列出，未验证推理可用性）`);
    log(`共 ${rows.length} 个；relay 模式 GPT 推荐 Responses，其他系列 Messages；来源 ${args.flags.direct ? 'Mirasim 直连' : '桥接器'}`);
  }
  if (rows.some((r) => r.ok === false)) process.exitCode = 1;
  return rows;
}

async function cmdTest(cfg, args) {
  const target = diagnosticTarget(cfg, Boolean(args.flags.direct));
  const ids = await getDiagnosticCatalog(target);
  const model = typeof args.flags.model === 'string' ? args.flags.model : ids.find((id) => /haiku/i.test(id)) || ids[0];
  if (!model || !ids.includes(model)) throw new Error('指定模型不在当前列表中：' + model);
  const result = await checkDiagnosticModel(target, model, args);
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  if (!result.ok) process.exitCode = 1;
  return result;
}

function probeShapeVariants(model) {
  const hi = [{ role: 'user', content: 'hi' }];
  const system = 'You are a coding agent running in a terminal. Answer briefly.';
  const tool = { name: 'run_code', description: 'Run a shell command and return its output.',
    input_schema: { type: 'object', properties: { command: { type: 'string', description: 'Command to run' } }, required: ['command'] } };
  const reasoning = { thinking: { type: 'adaptive' }, output_config: { effort: 'high' } };
  const base = { model, max_tokens: 64, stream: true, messages: hi };
  const msg = (name, extra, note) => ({ name, path: '/v1/messages', note, body: { ...base, ...extra } });
  const chatTool = { type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.input_schema } };
  const chatBase = { model, stream: true, max_completion_tokens: 64, messages: [{ role: 'system', content: system }, ...hi] };
  return [
    msg('base', {}, '最小请求，对应 sub2api 测试'),
    msg('+system', { system }),
    msg('+tools', { tools: [tool] }),
    msg('+max_tokens=128000', { max_tokens: 128000 }),
    msg('+thinking/effort', reasoning),
    msg('system+tools', { system, tools: [tool] }, '0.9.14 三步降级之后还剩下的形状'),
    msg('all-but-tools', { system, max_tokens: 128000, ...reasoning }),
    msg('all-but-system', { tools: [tool], max_tokens: 128000, ...reasoning }),
    msg('all', { system, tools: [tool], max_tokens: 128000, ...reasoning }, 'dsh 原生 /v1/messages 的形状'),
    { name: 'chat:system', path: '/v1/chat/completions', note: 'OpenAI 格式，走桥接器转译', body: chatBase },
    { name: 'chat:system+tools', path: '/v1/chat/completions', note: 'dsh 走 chat/completions 的形状', body: { ...chatBase, tools: [chatTool] } },
  ];
}

async function cmdProbeShape(cfg, args) {
  const name = typeof args.flags.account === 'string' ? args.flags.account : 'main';
  const acfg = name === 'main' ? cfg : loadHostedAccount(cfg, name).cfg;
  if (acfg.backend !== 'relay') throw new Error('probe-shape 需要 backend=relay');
  const model = typeof args.flags.model === 'string' ? args.flags.model : 'deepseek-flash';
  const direct = Boolean(args.flags.direct);
  const target = diagnosticTarget(acfg, direct);
  const only = typeof args.flags.only === 'string' ? new Set(args.flags.only.split(',').map((s) => s.trim()).filter(Boolean)) : null;
  const variants = probeShapeVariants(model).filter((v) => !only || only.has(v.name));
  if (!variants.length) throw new Error('--only 没有匹配任何变体；可选：' + probeShapeVariants(model).map((v) => v.name).join(', '));
  const gapMs = Number.isFinite(Number(args.flags['gap-ms'])) ? Math.max(0, Number(args.flags['gap-ms'])) : 1500;
  if (!args.flags.json) log(`probe-shape 账号=${name} 模型=${model} 路径=${direct ? 'Mirasim 直连（不经桥接器清洗）' : '桥接器'}，共 ${variants.length} 个变体`);
  const rows = [];
  for (const [i, v] of variants.entries()) {
    if (i && gapMs) await new Promise((r) => setTimeout(r, gapMs));
    if (direct && v.path === '/v1/chat/completions') {
      rows.push({ variant: v.name, path: v.path, status: null, ok: null, error: '直连模式跳过：chat/completions 转译只在桥接器里发生' });
      continue;
    }
    let row;
    try {
      const r = await diagnosticRequest(target, v.path, v.body, { timeoutMs: acfg.diagnostics.timeout_sec * 1000 });
      const ok = r.status === 200 && !/"type"\s*:\s*"error"|"error"\s*:\s*\{/.test(r.raw.slice(0, 4096));
      row = { variant: v.name, path: v.path, status: r.status, ok, ms: r.elapsed_ms,
        ...(ok ? {} : { error: upstreamErrorSummary(r.raw) || '(空响应)' }),
        ...(r.headers?.['x-mirasim-bridge-fallback'] ? { fallback: r.headers['x-mirasim-bridge-fallback'] } : {}),
        ...(r.headers?.['x-mirasim-error'] ? { x_mirasim_error: String(r.headers['x-mirasim-error']) } : {}) };
    } catch (err) {
      row = { variant: v.name, path: v.path, status: 0, ok: false, error: err.message };
    }
    if (v.note) row.note = v.note;
    rows.push(row);
    if (!args.flags.json) log(`${row.ok ? 'OK  ' : row.ok === null ? 'SKIP' : 'FAIL'} ${v.name.padEnd(20)} ${row.status === null ? '   ' : String(row.status).padEnd(3)} ${row.ok ? `${row.ms}ms` : row.error}${row.fallback ? ` [降级 ${row.fallback}]` : ''}${v.note ? `  — ${v.note}` : ''}`);
  }
  const failed = rows.filter((r) => r.ok === false).map((r) => r.variant);
  const verdict = !failed.length ? '全部通过：这几个字段单独或组合都不会触发拒绝'
    : rows.find((r) => r.variant === 'base')?.ok === false ? 'base 就失败：问题不在请求字段，而在账号/模型/凭证本身'
      : `失败的变体：${failed.join(', ')}——对照上面哪一个字段加上后由 OK 变 FAIL`;
  if (args.flags.json) process.stdout.write(JSON.stringify({ account: name, model, via: direct ? 'direct' : 'bridge', rows, verdict }, null, 2) + '\n');
  else log(verdict);
  if (failed.length) process.exitCode = 1;
  return { rows, verdict };
}

async function cmdServe(cfg, args) {
  const host = typeof args.flags.host === 'string' ? args.flags.host : cfg.listen.host;
  const port = Number(args.flags.port) || cfg.listen.port;
  cfg.listen = { host, port };
  validateConfig(cfg);
  const secret = cfg.bridge_secret || '';
  if (!secret.trim()) throw new Error('必须配置非空 bridge_secret（包括回环监听），防止经反代暴露无鉴权接口');
  const maxConc = effectiveConcurrency(cfg);

  const ctx = newAccountCtx('main');
  const hub = new AccountHub(cfg, ctx);
  const withSub2api = Boolean(cfg.sub2api.base_url && (cfg.sub2api.admin_api_key || cfg.sub2api.jwt))
    && !args.flags['no-register'];
  hub.withSub2api = withSub2api;

  if (usesRelayApi(cfg)) {
    getRelay(cfg);
    log('直连 relay 模式：不启动 Mirasim 后端或 Claude 保活会话');
    for (const name of cfg.accounts.hosted) {
      try { hub.add(name); log(`托管账号 ${name} 已加载（sub2api 账号 ${hub.get(name).cfg.sub2api.account_name}）`); }
      catch (err) { warn(`托管账号 ${name} 加载失败，已跳过：${err.message}`); }
    }
  } else if (cfg.keepalive.enabled) {
    const { KeepaliveSupervisor } = require('./session-backend');
    ctx.keepalive = new KeepaliveSupervisor(cfg, {
      onDown: () => {
        if (ctx.sm) ctx.sm.pause('保活会话退出').catch((e) => warn(`PAUSE 失败：${e.message}`));
      },
      onUp: (t) => log(`保活就绪，可对外服务 port=${t.port}`),
    }, { resolveTarget, invalidateTarget, probeUpstream });
    try {
      ctx.keepalive.start();
    } catch (err) {
      return fatal(err.message);
    }
  } else {
    log('保活器已禁用——只能蹭现有会话，会话结束即不可用');
  }

  const server = createBridgeServer(cfg, ctx, secret, maxConc);
  let registration = Promise.resolve();
  let healthTimer;
  const shutdown = createShutdownHandler(cfg, ctx, { server, registration: () => registration, stopHealth: () => clearInterval(healthTimer) });
  process.on('SIGINT', () => { shutdown('SIGINT'); });
  process.on('SIGTERM', () => { shutdown('SIGTERM'); });
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  } catch (err) {
    if (ctx.keepalive) ctx.keepalive.stop();
    throw err;
  }
  log(`桥接器监听 http://${host}:${port}`);
  log(`入站鉴权：已启用（x-api-key / Bearer），账号 ${hub.all().length} 个：${hub.all().map((a) => a.key).join('、')}`);
  log(`并发上限 ${maxConc}（保守起步，观察稳定后再调）`);
  if (cfg.local_only?.enabled) {
    log(`local_only 已启用：单并发 ${cfg.local_only.single_concurrency ? '是' : '否'}`
      + `，空闲探测${cfg.local_only.idle_probe ? `间隔 ${cfg.local_only.idle_liveness_sec}s` : '关闭'}`
      + `，额度轮询 ${effectiveInterval(cfg, 'quota')}s，会员轮询 ${effectiveInterval(cfg, 'membership')}s`);
    log('local_only 只收窄本地并发与后台轮询，不改签名、设备标识或请求节奏——上游看到的是本机真实形态，不是伪装的官方客户端');
  }
  if (usesRelayApi(cfg)) {
    for (const acct of hub.all()) {
      const target = resolveTarget(acct.cfg);
      const probe = await probeUpstream(target, '/v1/models', acct.cfg);
      acct.ctx.lastProbeAt = Date.now();
      acct.ctx.lastKnownForwardOk = probe.status === 200 && probe.modelCount > 0;
      if (target?.relay) acct.ctx.lastRelayEpoch = target.relay.epoch;
      if (probe.failure?.kind === 'quota') {
        acct.ctx.lastProbeFailure = probe.failure;
        const roster = await fetchRoster(acct.cfg, acct.ctx);
        if (acct.cfg.backoff?.enabled) {
          const waitMs = quotaProbeCooldownMs(probe.failure);
          acct.ctx.probeCooldownUntil = Date.now() + waitMs;
          log(`[${acct.key}] ${acct.cfg.backend} 初始探测 HTTP ${probe.status}（${probe.failure.detail || 'quota'}，冷却 ${Math.round(waitMs / 1000)}s）`
            + (roster ? `，roster 可路由模型 ${rosterIds(roster).length} 个` : ''));
        } else {
          acct.ctx.probeCooldownUntil = 0;
          acct.ctx.quotaWarnedAt = Date.now();
          log(`[${acct.key}] ${acct.cfg.backend} 初始探测 HTTP ${probe.status}（${probe.failure.detail || 'quota'}，本地冷却已关闭）`
            + (roster ? `，roster 可路由模型 ${rosterIds(roster).length} 个` : ''));
        }
      } else if (target?.relay?.needsReauth?.()) {
        acct.ctx.reauthWarnedAt = Date.now();
        warn(`[${acct.key}] ${acct.cfg.backend} 初始探测失败：登录已失效（${target.relay.needsReauth()?.reason || 'refresh_rejected'}），已暂停自动探测，请在控制台重新登录`);
      } else {
        log(`[${acct.key}] ${acct.cfg.backend} 初始探测 HTTP ${probe.status}，模型 ${probe.modelCount} 个`);
      }
    }
  }
  if (ctx.shuttingDown) return;

  const registerAll = async () => {
    if (!withSub2api) { log('未接入 sub2api（缺 base_url/admin_api_key 或指定了 --no-register）'); return; }
    for (const acct of hub.all()) {
      if (ctx.shuttingDown) return;
      await registerHubAccount(acct, args);
    }
  };
  hub.registerAccount = async (acct) => {
    if (!withSub2api) return;
    await registration.catch(() => {});
    registration = registerHubAccount(acct, args);
    await registration;
    try { await refreshQuota(acct.cfg, acct.ctx, { force: true }); } catch (err) { warn(`[${acct.key}] 额度备注同步失败：${err.message}`); }
  };

  let running = false;
  let tickCount = 0;
  const RECHECK_EVERY = 10;
  healthTimer = setInterval(async () => {
    if (running || ctx.shuttingDown) return;
    running = true;
    tickCount++;
    try {
      await registration.catch(() => {});
      const list = hub.all();
      for (let i = 0; i < list.length && !ctx.shuttingDown; i += 4) {
        await Promise.all(list.slice(i, i + 4).map((acct) => accountHealthTick(acct, { tickCount, withSub2api, args, recheckEvery: RECHECK_EVERY })));
      }
    } finally {
      running = false;
    }
  }, cfg.health.interval_sec * 1000);

  registration = registerAll();
  await registration;
  for (const acct of hub.all()) {
    if (usesRelayApi(acct.cfg) && getRelay(acct.cfg).needsReauth?.()) continue;
    await refreshMembership(acct.cfg, acct.ctx);
    await refreshSpaceCredit(acct.cfg, acct.ctx, { force: true });
    try { await refreshQuota(acct.cfg, acct.ctx, { force: true }); } catch (err) { warn(`[${acct.key}] 额度备注同步失败：${err.message}`); }
  }
}

async function cmdDoctor(cfg, args) {
  const checks = [];
  const add = (name, level, detail, hint) => checks.push({ name, level, detail, hint });

  const major = Number(process.versions.node.split('.')[0]);
  add('Node 版本', major >= 18 ? 'OK' : 'FAIL', `v${process.versions.node}`,
    major >= 18 ? null : '需要 Node ≥ 18');
  add('平台', 'OK', `${process.platform} ${os.release()} (${os.userInfo().username})`);
  let target = null;
  if (cfg.backend === 'relay') {
    add('后端', 'OK', 'relay 直连（无需 server.cjs / claude CLI / 活会话）');
    try {
      const credential = loadCredential(relaySettingPath(cfg));
      add('Mirasim 凭证', credential.refresh ? 'OK' : 'WARN', credential.cpa ? 'CPA OAuth 文件 + Ed25519 设备密钥' : 'Mirasim setting.json + Ed25519 设备密钥',
        credential.refresh ? null : '缺少 refresh token，到期后需重新登录');
      target = resolveTarget(cfg);
      const probe = await probeUpstream(target, '/v1/models', cfg);
      add('relay 签名与模型列表', probe.status === 200 && probe.modelCount ? 'OK' : 'FAIL', `HTTP ${probe.status}，模型 ${probe.modelCount} 个`, probe.error);
    } catch (err) { add('relay 初始化', 'FAIL', err.message); }
  } else {
    const {
      IS_WIN,
      defaultServerCjs,
      listCandidatePorts,
      findAgentProcesses,
    } = require('./session-backend');

    const serverCjs = cfg.keepalive.server_cjs || defaultServerCjs();
    const hasServer = Boolean(serverCjs && fs.existsSync(serverCjs));
    add('server.cjs', hasServer ? 'OK' : 'FAIL', serverCjs || '(未找到)',
      hasServer ? null : '把 Mirasim 的 resources/server.cjs 路径填进 keepalive.server_cjs');

    {
      const probe = spawnSync('claude', ['--version'], { shell: true, encoding: 'utf8', timeout: 15000 });
      const ver = (probe.stdout || '').trim().split('\n')[0];
      add('claude CLI', probe.status === 0 ? 'OK' : 'FAIL',
        probe.status === 0 ? ver : 'PATH 里找不到 claude',
        probe.status === 0 ? null : '保活器靠它拉起会话：npm install -g @anthropic-ai/claude-code');
    }

    const settingPath = path.join(os.homedir(), '.mirasim', 'setting.json');
    if (fs.existsSync(settingPath)) {
      try {
        const s = JSON.parse(fs.readFileSync(settingPath, 'utf8'));
        const auth = s.auth || {};
        const hasTok = Boolean(auth.token);
        const hasRefresh = Boolean(auth.refreshToken);
        const hours = auth.exp ? Math.round((auth.exp * 1000 - Date.now()) / 3600000) : null;
        const expiryNote = hours === null ? ''
          : hasRefresh ? `（access token ${hours}h 后到期，有 refresh_token 会自动续期）`
            : `（${hours}h 后到期，且没有 refresh_token）`;
        add('Mirasim 登录态', hasTok ? (hasRefresh ? 'OK' : 'WARN') : 'FAIL',
          hasTok ? `user=${auth.name || '?'} ${expiryNote}` : 'setting.json 里没有 auth.token',
          hasTok
            ? (hasRefresh ? null : '没有 refresh_token，到期后需要重新登录')
            : '在这台机器上跑 `node server.cjs login`，或从已登录机器拷贝 ~/.mirasim/setting.json');
        add('设备私钥', s.device && s.device.privateKey ? 'OK' : 'WARN',
          s.device && s.device.privateKey ? '存在（relay HMAC 签名用）' : '缺失',
          s.device && s.device.privateKey ? null : '拷贝 setting.json 时要带上 device.privateKey');
      } catch (err) {
        add('Mirasim 登录态', 'FAIL', `setting.json 解析失败: ${err.message}`);
      }
    } else {
      add('Mirasim 登录态', 'FAIL', `${settingPath} 不存在`,
        '跑 `node server.cjs login`，或从已登录机器拷贝整个 ~/.mirasim/');
    }

    const { procs, pids, candidates } = listCandidatePorts(cfg);
    if (!procs.length) {
      add('Mirasim 进程发现', 'WARN', `匹配模式 ${JSON.stringify(cfg.discovery.process_match)} 没命中任何进程`,
        'Mirasim 没在跑属正常。若在跑却没命中，把可执行文件路径里的特征词加进 discovery.process_match');
    } else {
      add('Mirasim 进程发现', 'OK', `命中 ${procs.length} 个进程 (pid ${pids.slice(0, 5).join(',')})`);
      if (!candidates.length) {
        add('回环端口枚举', IS_WIN ? 'WARN' : 'FAIL', '进程找到了，但一个回环 LISTEN 端口都没有',
          IS_WIN ? '可能确实没有会话在跑'
            : '典型原因是读不了 /proc/<pid>/fd（EACCES）。桥接器必须与 Mirasim 同用户运行，' +
              '或授予 CAP_SYS_PTRACE。systemd 里把 User= 设成 Mirasim 的属主。');
      } else {
        add('回环端口枚举', 'OK', `${candidates.length} 个：${candidates.map((c) => c.port).join(', ')}`);
      }
    }

    const agents = findAgentProcesses();
    if (!agents.length) {
      add('活会话与凭证采集', 'WARN', '当前没有 agent 会话在跑',
        '起一个会话再跑一次 doctor，才能验证凭证采集通道；或直接跑 `serve` 让保活器拉起');
    } else {
      const srcs = [...new Set(agents.map((a) => a.token_source))].join('/');
      add('活会话与凭证采集', 'OK',
        `${agents.length} 个会话，凭证来源=${srcs}，端口=${agents.map((a) => a.base_port).join(',')}`);
      if (!IS_WIN && srcs === 'proc_environ') {
        add('凭证通道差异', 'WARN', 'Linux 走的是 /proc/environ 而非 settings 文件',
          '说明 Linux 上 Mirasim 用环境变量传子进程。功能不受影响（已支持），但记录下来');
      }
    }

    target = resolveTarget(cfg, { maxAgeMs: 0 });
    if (target) {
      const probe = await probeUpstream(target, '/v1/models', cfg);
      add('上游端点自检', probe.status === 200 ? 'OK' : 'FAIL',
        `127.0.0.1:${target.port} → HTTP ${probe.status}，模型 ${probe.modelCount} 个`,
        probe.status === 200 ? null : `token 可能失效或端点异常：${probe.error || ''}`);
    } else {
      add('上游端点自检', 'WARN', '没有可用目标，跳过');
    }
  }

  add('bridge_secret', cfg.bridge_secret ? 'OK' : 'WARN',
    cfg.bridge_secret ? `已设置（${cfg.bridge_secret.length} 字符）` : '为空 = 不鉴权',
    cfg.bridge_secret ? null
      : '同机任何进程都能白嫖这个端点。生成：node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"');

  const portFree = await new Promise((resolve) => {
    const srv = http.createServer();
    srv.once('error', () => resolve(false));
    srv.listen(cfg.listen.port, cfg.listen.host, () => srv.close(() => resolve(true)));
  });
  add('监听端口', portFree ? 'OK' : 'WARN', `${cfg.listen.host}:${cfg.listen.port} ${portFree ? '可用' : '已被占用'}`,
    portFree ? null : '换个端口，或先停掉已在跑的 serve');

  if (cfg.sub2api.base_url && (cfg.sub2api.admin_api_key || cfg.sub2api.jwt)) {
    try {
      const groups = await s2.listGroups(cfg);
      add('sub2api 连通与鉴权', 'OK', `${groups.length} 个分组`);

      const ids = cfg.sub2api.group_ids || [];
      const bad = ids.filter((id) => !groups.some((g) => g.id === id));
      const usable = groups.filter((g) => ids.includes(g.id)
        && (g.platform === 'anthropic' || g.platform === 'composite'));
      add('目标分组', ids.length === 0 ? 'FAIL' : bad.length ? 'FAIL' : usable.length === ids.length ? 'OK' : 'FAIL',
        ids.length === 0 ? '未配置 group_ids'
          : bad.length ? `分组 ${bad.join(',')} 不存在`
            : usable.length ? usable.map((g) => `${g.id}(${g.name}/${g.platform} x${g.rate_multiplier})`).join('、')
              : `分组 ${ids.join(',')} 的 platform 不接受 anthropic 账号`,
        ids.length ? null : '跑 `groups` 挑一个填进 sub2api.group_ids');

      const acct = await s2.findAccountByName(cfg, cfg.sub2api.account_name);
      if (acct) {
        let registered = [];
        try {
          const m = await s2.listModels(cfg, acct.id);
          const list = Array.isArray(m) ? m : (m && m.items) || [];
          registered = list.map((x) => x.model_id || x.id || String(x));
        } catch { /* 忽略 */ }
        add('账号现状', 'OK',
          `id=${acct.id} status=${acct.status} schedulable=${acct.schedulable} 模型 ${registered.length} 个`,
          registered.length ? null : '模型列表为空 → 即使入池也拿不到流量，需要成功跑一次 sync-upstream');

        if (registered.length && target) {
          const up = await probeUpstream(target, '/v1/models', cfg);
          if (up.status === 200 && up.models.length) {
            up.models = up.models.filter((m) => isModelAllowed(m, cfg));
            const upSet = new Set(up.models);
            const regSet = new Set(registered);
            const phantom = registered.filter((m) => !upSet.has(m));
            const missing = up.models.filter((m) => !regSet.has(m));
            add('模型列表一致性', phantom.length ? 'FAIL' : (missing.length ? 'WARN' : 'OK'),
              `已注册 ${registered.length} / 上游实有 ${up.models.length}`
              + (phantom.length ? ` · 多出 ${phantom.length}` : '')
              + (missing.length ? ` · 缺 ${missing.length}` : ''),
              phantom.length
                ? `这些模型已注册但上游没有，会被错误路由过来：${phantom.join(', ')}。`
                  + '跑一次成功的 sync-upstream 覆盖掉默认列表。'
                : (missing.length
                  ? `上游有但没注册（拿不到这部分流量）：${missing.join(', ')}`
                  : null));
          }
        }
      } else {
        add('账号现状', 'WARN', `不存在（名为 ${cfg.sub2api.account_name}）`, '跑 `register` 创建');
      }
    } catch (err) {
      add('sub2api 连通与鉴权', 'FAIL', err.message, '检查 base_url 与 admin_api_key');
    }
  } else {
    add('sub2api 连通与鉴权', 'WARN', '未配置 base_url / admin_api_key', '阶段 3 需要');
  }

  const baseUrl = bridgeBaseUrl(cfg);
  let s2Host = '';
  try { s2Host = new URL(cfg.sub2api.base_url).hostname; } catch { /* 未配置 */ }
  const s2Remote = s2Host && !['127.0.0.1', 'localhost', '::1'].includes(s2Host);
  const loopback = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/.test(baseUrl);
  add('拓扑一致性', (s2Remote && loopback) ? 'WARN' : 'OK',
    `sub2api=${s2Host || '?'} · 注册用 base_url=${baseUrl}`,
    (s2Remote && loopback)
      ? '域名不代表远程主机。原生同机部署可以用回环；容器或异机请配置 public_base_url。最终以 sync-upstream 成功为准。'
      : null);

  if (args.flags.json) {
    if (checks.some((c) => c.level === 'FAIL')) process.exitCode = 1;
    process.stdout.write(JSON.stringify(checks, null, 2) + '\n');
    return;
  }
  const icon = { OK: '✅', WARN: '⚠️ ', FAIL: '❌' };
  log('');
  for (const c of checks) {
    log(`${icon[c.level]} ${c.name.padEnd(20)} ${c.detail}`);
    if (c.hint) log(`   ↳ ${c.hint}`);
  }
  const fails = checks.filter((c) => c.level === 'FAIL').length;
  const warns = checks.filter((c) => c.level === 'WARN').length;
  log('');
  log(`${checks.length} 项检查：${checks.length - fails - warns} 通过 · ${warns} 警告 · ${fails} 失败`);
  if (fails) {
    log('存在 FAIL 项，先修完再跑 serve。');
    process.exitCode = 1;
  }
}

function cmdHelp() {
  process.stdout.write(`
mirasim-bridge ${VERSION}  —— Claude / GPT / DeepSeek / Kimi（Messages + GPT Responses）

用法：
  node mirasim-bridge.js <子命令> [选项]

已实现：
  observe [--interval 5] [--out timeline.jsonl] [--heartbeat 300]
        长时间轮询端口发现，把「端口出现/消失/形态切换」写成 JSONL 时间线。
        用于 session 后端排查端口生命周期；relay 后端不需要此步骤。
        Ctrl-C 结束，会补一条 observe_stop。

  discover [--json]
        单次扫描：定位 Mirasim 进程 → 列出其回环 LISTEN 端口 → 三态探测。

  models [--family claude|gpt|deepseek|kimi] [--json]
        从桥接器列出模型；列出不代表当前推理可用。
  models --check --model X [--max-tokens 128] [--timeout-sec 30] [--json]
        经桥接器检测一个型号，发送真实请求、消耗额度。失败退出码 1。
  test [--model X] [--max-tokens 128] [--timeout-sec 30] [--protocol messages|responses] [--direct]
        默认经桥接器；--direct 使用所选后端直连。relay GPT 默认 Responses。
        --max-tokens 仅限制 Messages；Codex Responses 会移除输出上限字段。
        打印 HTTP 状态、回复、usage；流错误/无正文也判定失败。

  quota [--direct]
        relay 模式读取剩余百分比/重置时间；--raw 返回原始 limits，不触发模型推理。

  login --profile mira2 --public-base-url http://mirasim-mira2:8787 [--provider google|email]
        独立登录另一个账号；email 会走 Mirasim 的邮箱验证码授权，保存到 profiles/mira2，不覆盖原凭证。
  accounts
        列出独立 profile（不输出 token）。每个 profile 使用独立进程/容器运行。

  status
        读取桥接器状态与 sub2api 调度状态，不打印凭证，不触发推理。

  serve [--port N] [--host H] [--no-register]
        常驻转发：relay 直连或 session 保活 + sub2api 自动注册
        + 健康循环驱动的自动暂停/恢复 + 优雅退出先摘流量。
        内部端点 /__live（进程存活）、/__health（上游就绪）、/__status。

  groups [--json]
        列出 sub2api 分组，并标出哪些能放 anthropic 账号。

  register [--force]
        幂等注册/更新账号，以 sync-upstream 收尾（不收尾会零流量）。
        需要桥接器正在 listen——sync-upstream 会打回来。

  probe-shape [--account <名字>] [--model deepseek-flash] [--only a,b] [--direct] [--gap-ms 1500] [--json]
        找出哪个请求字段让上游拒绝：在最小 "hi" 请求上逐个加 system / tools / max_tokens=128000 /
        thinking+effort，以及 chat/completions 转译形状，报告每个变体的状态码和上游错误。
        默认经过正在运行的桥接器（用该账号自己的密钥），不经过 sub2api，不会触发暂停；
        每个变体只发一句 "hi"。--direct 绕过桥接器直连 Mirasim（与运行中的桥接器共用凭证文件，慎用）。

  pause / resume
        手动触发调度暂停 / 恢复组合动作（运维兜底）。

  doctor [--json]
        relay 检查凭证与签名链路；session 检查后端、CLI、进程及凭证采集。
        两者均检查监听端口、sub2api 连通、分组和拓扑。不能代替真机推理验收。

  selftest
        用合成数据验证平台相关的纯函数（/proc/net/tcp 十六进制解码、行解析、
        命令行提取、CC 注入、三态分类）。不需要 Mirasim 在跑，也不需要 Linux 机器。

  help  本帮助

通用选项：
  --config <path>   配置文件（缺省：脚本目录下的 config.json，不存在则用内置默认值）

环境变量：
  SUB2API_BASE_URL / SUB2API_ADMIN_API_KEY / MIRASIM_ACCOUNT_NAME
  MIRASIM_LISTEN_HOST / MIRASIM_LISTEN_PORT

事件类型（JSONL 的 event 字段）：
  observe_start / observe_stop / heartbeat / tick_error
  process_up / process_down          Mirasim 进程增减
  listen_up / listen_down            回环 LISTEN 端口增减
  probe_class_change                 端口还在但形态变了（socket 未关却不再应答）
  proxy_up / proxy_down              目标端点可用/不可用
  proxy_switch                       目标端点换了端口
  models_change                      模型列表长度变化
  agent_spawn / agent_exit           Mirasim 拉起/结束了 agent CLI，
                                     带 base_url、token 指纹、是否为新 token

注意：token 只记 sha256 前 12 位指纹，不记原文——它是活凭证。
      指纹足以回答「是否每会话一换」，这正是 §A 实验 1 的核心问题。
`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0] || 'help';

  if (args.flags.version) return process.stdout.write(VERSION + '\n');
  if (cmd === 'help' || args.flags.help) return cmdHelp();

  const cfg = loadConfig(args);

  switch (cmd) {
    case 'login':
      return require('../scripts/account-login').login(cfg, args.flags);
    case 'accounts':
      process.stdout.write(JSON.stringify(require('./login').listProfiles(path.dirname(path.resolve(cfg._config_path || path.join(ROOT_DIR, 'config.json')))), null, 2) + '\n');
      return;
    case 'discover':
      return cmdDiscover(cfg, args);
    case 'observe':
      return cmdObserve(cfg, args);
    case 'selftest':
      return cmdSelftest();
    case 'doctor':
      return cmdDoctor(cfg, args);
    case 'test':
      return cmdTest(cfg, args);
    case 'models':
      return cmdModels(cfg, args);
    case 'probe-shape':
      return cmdProbeShape(cfg, args);
    case 'status': {
      const result = await diagnosticRequest(diagnosticTarget(cfg), '/__status');
      if (result.status !== 200) throw new Error(`桥接器状态 HTTP ${result.status}`);
      process.stdout.write(JSON.stringify(JSON.parse(result.raw), null, 2) + '\n');
      return;
    }
    case 'quota': {
      if (cfg.backend !== 'relay') throw new Error('quota 需要 backend=relay');
      const result = await diagnosticRequest(diagnosticTarget(cfg, Boolean(args.flags.direct)), '/v1/limits');
      if (result.status !== 200) throw new Error(`额度查询 HTTP ${result.status}（未发起推理请求）`);
      process.stdout.write(JSON.stringify(args.flags.raw ? JSON.parse(result.raw) : summarizeLimits(JSON.parse(result.raw)), null, 2) + '\n');
      return;
    }
    case 'space-credit': {
      if (cfg.backend !== 'relay') throw new Error('space-credit 需要 backend=relay');
      const target = String(args.flags.node || args._[1] || '').trim();
      const p = target ? (isNodeId(target) ? `/v2/machines/${target}/credit` : null) : '/v2/machines/member-seats';
      if (!p) throw new Error('节点 ID 无效（需要 pc-…/space-…/alloc_…）；留空则列出全部空间');
      const res = await fetchSpaceCredit(cfg, p);
      if (res.status !== 200) throw new Error(`额度查询 HTTP ${res.status}（未发起推理请求）`);
      const parsed = JSON.parse(res.body);
      const out = target ? summarizeCredit(parsed) : { source: 'Mirasim /v2/machines/member-seats', spaces: summarizeNodes(parsed) };
      process.stdout.write(JSON.stringify(args.flags.raw ? parsed : out, null, 2) + '\n');
      return;
    }
    case 'serve':
      return cmdServe(cfg, args);
    case 'groups':
      return cmdGroups(cfg, args);
    case 'register':
      return cmdRegister(cfg, args);
    case 'pause':
      return cmdPause(cfg);
    case 'resume':
      return cmdResume(cfg);
    default:
      process.stderr.write(`未知子命令: ${cmd}\n`);
      cmdHelp();
      process.exit(1);
  }
}

module.exports = {
  cmdDiscover,
  cmdObserve,
  cmdSelftest,
  cmdModels,
  cmdTest,
  cmdProbeShape,
  probeShapeVariants,
  cmdServe,
  cmdDoctor,
  cmdHelp,
  main,
};
