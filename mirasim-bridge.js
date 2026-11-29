#!/usr/bin/env node
'use strict';

/**
 * mirasim-bridge.js —— Mirasim → sub2api 桥接器
 *
 * session：进程发现、会话保活、Messages 转发。
 * relay：设备签名直连、凭证刷新、Messages / GPT Responses / quota。
 * 两种后端共用入站鉴权、限流、sub2api 注册与健康调度。
 *
 * 设计约束提醒（详见 DESIGN.md）：
 *   - §7-7  按 PID 收窄，绝不全端口扫——避免给同机无关服务发垃圾请求
 *   - §2.4  桥接器自身故障用 503，避免上游认证码误禁用 sub2api 账号
 */

const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFileSync, spawn, spawnSync } = require('node:child_process');

const { RelayClient, loadCredential, validateEndpoint, request: httpRequest } = require('./lib/relay');
const { normalizeResponses, aggregateResponses } = require('./lib/responses');
const {
  needsMessagesWire, chatCompletionsToMessages, responsesToMessages,
  messagesJsonToChatCompletion, messagesJsonToResponse,
  pipeMessagesToChatCompletions, pipeMessagesToResponses,
} = require('./lib/openai-messages');
const { summarizeLimits, quotaNote, mergeQuotaNote } = require('./lib/quota');
const { summarizeMembership } = require('./lib/membership');
const { summarizeRoster, rosterIds, modelInfo } = require('./lib/roster');
const { summarizeCredit, summarizeNodes, summarizeSpaceLedger, isNodeId } = require('./lib/space-credit');
const { SpaceGateway } = require('./lib/space-gateway');
const spaceMessages = require('./lib/space-messages');
const windowKeeper = require('./lib/window-keeper');
const { pipeEvents, endWithStreamError, TerminalEvents } = require('./lib/sse');
const { UsageObservation, storeFor: usageStoreFor } = require('./lib/usage');
const VERSION = '0.10.0';
const IS_WIN = process.platform === 'win32';

/**
 * 自排除标记。
 *
 * Linux 上进程匹配是拿 /proc/<pid>/cmdline 比对的，而本脚本的 cmdline 是
 * `node .../mirasim-bridge.js observe`——它自己就含有 'mirasim'，会自命中，
 * 把桥接器自己当成 Mirasim 进程（Windows 侥幸躲过：进程名是 node、路径不含 mirasim）。
 * 顺带也排除同时在跑的另一个桥接器实例（例如一个终端跑 observe、另一个跑 serve）。
 */
const SELF_SCRIPT = path.basename(__filename, '.js');   // 'mirasim-bridge'

// ---------------------------------------------------------------------------
// 1. 配置
// ---------------------------------------------------------------------------

const DEFAULT_CONFIG = {
  // Existing configurations keep the session backend. New Linux installs use relay.
  backend: 'session',
  relay: {
    url: 'https://relay.mirasim.ai', auth_url: 'https://auth.mirasim.ai',
    // Sent as x-mirasim-client and folded into the signature. Live probe 2026-10-24:
    // /v1/device/session verifies the signature but not this value — 0.0.1 through
    // 9.9.9 all mint a ticket, and the desktop 0.0.629 client's NUL-joined canonical
    // is rejected (401) while this bridge's mrs-sig-v2 form is accepted. Keep claiming
    // the version this implementation actually speaks instead of the newest app.
    setting_json: '', client_version: '0.0.354', collect: false, locale: '',
    seal_public_key: '',
  },
  listen: { host: '127.0.0.1', port: 8787 },
  sub2api: {
    base_url: '',
    admin_api_key: '',
    account_name: 'mirasim-cloud',
    group_ids: [],
    priority: 0,
    concurrency: 2,
    public_base_url: '',
    manage_existing_groups: false,
    // 默认关闭：不通过 sub2api 管理密钥自动覆写账号的 model_mapping（由 sub2api 侧自行管理模型列表）
    sync_models: false,
    // Codex 专用账号：platform=openai，sub2api 原样转发 /v1/responses 给桥接器（不经 Responses→Messages 转换、
    // 不注入 Claude 身份提示词）。需要 backend=relay，并放进一个 openai 平台分组。
    openai_account: { enabled: false, account_name: '', group_ids: [] },
  },
  bridge_secret: '',
  // 同一 bridge 托管多个 Mira 账号（0.8.0）：每个 profile 用自己的 bridge_secret 区分，
  // sub2api 里各自一个账号、同一个 base_url。只在 backend=relay 下可用。
  accounts: { hosted: [] },
  quota: { enabled: true, interval_sec: 300, sync_notes: true },
  membership: { enabled: true, interval_sec: 900 },
  window_keeper: { ...windowKeeper.DEFAULTS, windows: ['5h', '7d'] },
  diagnostics: { timeout_sec: 30, max_tokens: 128 },
  health: { interval_sec: 30, fail_threshold: 2, success_threshold: 2, min_dwell_sec: 60 },
  // 单账号自用形态（local_only）。目标不是让上游认不出桥接器，而是让它看到的事实
  // 本来就是「一台机器、一个设备、一个账号、一次只跑一个请求」，而不是多人共用的池。
  // 全部是本地行为开关：它只减少并发、后台轮询和空闲期的合成请求，不改签名、不改设备
  // 标识、不改请求节奏伪装成官方客户端——那些属于绕过访问控制，这个项目不做。
  // backend: "space" —— /v1/messages 转成云空间里的 agent 回合，费用从空间额度扣。
  space: {
    node_id: '',
    gateway_url: 'wss://relay.mirasim.ai/v2/gateway/ws',
    workdir: '/data/ws',
    turn_timeout_ms: 600000,
    // A space turn cannot be cancelled (no stop frame in the protocol), so an
    // abandoned request still bills. Cap in-flight turns below the generic
    // forward.max_concurrency; raise it only after measuring the space instance.
    max_concurrency: 1,
    // Reuse one agent session across requests to skip the ~19k-token baseline.
    // Off by default: a shared session mixes one caller's context into the next,
    // and there is no caller identity on /v1/messages to key a session by. Enable
    // only for a single-user deployment where every request is the same person.
    session_reuse: false,
  },
  local_only: {
    enabled: false,
    // 强制单并发：同一时刻只允许一个推理请求在途。真正的瓶颈是上游眼里「同时有几个
    // 请求来自这个账号」，多账号托管时每个账号各自计数，靠这里统一收紧。
    single_concurrency: true,
    // 空闲期的静默：健康循环不再每 tick 发一次 GET /v1/models 探测。只有超过
    // idle_liveness_sec 没有任何真实流量时才探一次，用来发现凭证失效；有真实请求
    // 成功时本来就会跳过一次探测。
    idle_probe: true,
    idle_liveness_sec: 1800,
    // 额度/会员的后台轮询在 local_only 下默认拉长：它们对上游也是合成请求。
    quota_min_interval_sec: 900,
    membership_min_interval_sec: 1800,
  },
  forward: {
    replay_buffer_mb: 64,
    // 保守起步：单会话代理的并发能力未测，且高并发最容易触发上游的滥用阈值。
    // 观察稳定后再往上调，别一上来就放开。
    max_concurrency: 2,
    // 上游 4xx 失败时把请求/响应载荷落盘（截断 1500 字符）——relay 的含混 400
    // 不指名字段，没有载荷对照根本没法排。mira-bridge 的约束全是这么找出来的。
    // 日志含对话内容，别外传，已加进 .gitignore。
    log_failures: false,
    failure_log: 'requests.log',
    upstream_headers_timeout_ms: 60000,
    upstream_idle_timeout_ms: 300000,
    kimi_max_concurrency: 1,
    // 并发满了先短暂排队：一个请求刚结束、下一个就到时不必立刻 503 让 sub2api 换号。
    // 等不到名额仍回 503（sub2api 照常换号）。0 = 旧行为，满了立即拒绝。
    queue_wait_ms: 2000,
  },
  // 上游报错后的本地退避/冷却。默认关闭（enabled=false），避免把可恢复账号长时间锁在本地冷却里；
  // 需要本地退避防错误风暴时可显式开启 enabled=true。
  backoff: { enabled: false, on_429_sec: 60, on_529_sec: 30, max_sec: 600 },
  // 上游（relay）不写在任何文档里的请求体约束，踩中一律回同一句含混的 400
  // "The request was rejected as invalid."。约束目录见 DESIGN.md §1.2。
  constraints: {
    // 正则：只有匹配的模型才下发采样参数，其余一律剥离（等价 temperature=1）。
    // 旧版实测只有 haiku 接受；2026-09-25 复核发现 haiku 的 temperature=0.8 也被拒了
    //（自愈重试兜住才开始怀疑，日志确认）。默认空串 = 全部剥离，交给上游去演化。
    sampling_models: '',
    model_filter: '',           // 空 = 上游目录里的模型全部放行（除 model_block/disabled_models）；新系列自动出现，无需改配置
    model_block: '',            // 默认不隐藏上游目录；需要限制时显式配置正则
    default_max_tokens: 8192,   // max_tokens 缺失 / 0 / 负数时回落到这个值
    // 这是本地调度策略，不是上游目录。空数组意味着上游目录中的模型全部可见；
    // 上游暂时无容量的型号仍会在页面标为“已发现”，可单独停用而不丢失目录信息。
    disabled_models: [],
    kimi_default_effort: 'low',
    gpt_default_effort: 'high', // Responses only; explicit effort/history controls take priority.
    // relay 只对 Claude 模型强制要求 Claude Code 身份提示词（2026-09-26 实测：Kimi 不带也 200，
    // GPT/DeepSeek 不带时回 503 而非 400）。给其他模型注入会让它们自称 "Claude Code"。
    cc_identity_models: '^claude-',
    // relay 在额度不足时可能用别的模型顶替本轮，并在响应的 model 字段里报告实际模型。
    // observe：照常转发并计数；forbid：一旦被替换就中断本轮（返回 503，sub2api 会换号重试）。
    model_fallback: 'observe',
    // 自适应思考（默认关）：roster 标 adaptive 的模型改发 effort 字符串而不是 token 预算。
    // 打开后还需要 adaptive_default_effort 给出档位，否则什么都不合成。
    // 注意：未在真实 relay 上验证——2026-10-24 该账号共享额度耗尽，所有推理请求在校验请求体
    // 之前就回 429 credit_exhausted_shared。开关关闭时行为与之前完全一致。
    adaptive_effort: false,
    // 合成 thinking.type=adaptive 时使用的档位；空 = 不合成（不猜上游接受的档位）。
    adaptive_default_effort: '',
    // OpenAI→Messages 转译请求遇到上游 404 model_unavailable 时依次尝试的降级步骤（0.9.14）。
    // 每一步都会改变请求语义：max-tokens-8192 会截断长输出，remove-reasoning 会关掉推理。
    // 命中的步骤写进响应头 x-mirasim-bridge-fallback。设为 [] 关闭降级，404 原样返回给客户端。
    translation_fallbacks: ['adaptive-thinking', 'max-tokens-8192', 'remove-reasoning'],
  },
  keepalive: {
    enabled: true,
    server_cjs: '',                                  // 留空按平台推断
    respawn_backoff_sec: [5, 15, 45, 120, 300],
    ready_timeout_sec: 60,
    // 进程活着不代表凭证活着：relay 侧令牌失效时 local proxy 全回 401，
    // 进程不退、天然不会触发重启。连续这么多次上游 401 就主动重启会话换新凭证。
    authfail_respawn_threshold: 3,
  },
  shutdown: { drain_timeout_sec: 30, total_timeout_sec: 150 },
  port_policy: 'sticky',
  // 阶段 0 专用
  discovery: {
    process_match: ['mirasim'],   // 进程名 / 可执行文件路径的匹配子串（大小写不敏感）
    // 探测超时不能太短：上游繁忙时 /v1/models 也会变慢，1~2 秒容易误判「端点没了」，
    // 进而误触发 PAUSE。mira-bridge 实测 5 秒才稳（它的早期版本就在这踩过）。
    probe_timeout_ms: 5000,
    probe_concurrency: 16,
    probe_path: '/v1/models',
  },
  observe: {
    interval_sec: 5,
    out: 'timeline.jsonl',
    heartbeat_sec: 300,           // 静默期心跳，区分「没事发生」与「观测器死了」
    log_all_ports: true,          // 记录全部 LISTEN 端口的增减，不只是 proxy 端口
    track_agents: true,           // 跟踪 Mirasim 拉起的 CLI 进程（见下方说明）
  },
};

/**
 * Agent 凭证的真实传递机制【2026-08-28 本机实测确定】
 *
 * Mirasim 拉起 CLI 时**不是**把 env 内联进命令行，而是：
 *   1. 写一个临时设置文件 `%TEMP%/mirasim-claude-settings-<hash>.json`
 *      内容形如 {"env":{"ANTHROPIC_BASE_URL":"http://127.0.0.1:<port>",
 *                       "ANTHROPIC_AUTH_TOKEN":"<43 字符>","ANTHROPIC_API_KEY":""}}
 *   2. 命令行上只出现 `--settings <该文件路径>`
 *
 * 实测样本：`claude.EXE -p ... --settings C:\...\Temp\mirasim-claude-settings-8ec9….json ...`
 *
 * ⚠️ 这些临时文件**在会话结束后不会被清理**（本机 TEMP 里留着 7 个历史文件）。
 * 所以必须「活进程 → 它命令行上的路径 → 该文件」这样反查，
 * 绝不能直接挑 TEMP 里最新的文件——那会读到一个早已失效的 token。
 */
const AGENT_SETTINGS_RE = /mirasim-[A-Za-z0-9_-]*settings[A-Za-z0-9_.-]*\.json/i;
const AGENT_ENV_MARKER = 'ANTHROPIC_BASE_URL';   // 备用通道：个别启动方式可能内联

function tokenFingerprint(tok) {
  if (!tok) return null;
  return crypto.createHash('sha256').update(tok).digest('hex').slice(0, 12);
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function deepMerge(base, patch) {
  const out = Array.isArray(base) ? base.slice() : { ...base };
  for (const [k, v] of Object.entries(patch || {})) {
    if (['__proto__', 'constructor', 'prototype'].includes(k)) continue;
    // plainObject 总是深拷贝——否则 out 会和 patch 共享嵌套对象的引用，
    // 改 out 的嵌套字段会隔空改到 patch（实测中过：tcfgHaiku 改掉了 DEFAULT_CONFIG）
    if (isPlainObject(v)) out[k] = deepMerge(isPlainObject(out[k]) ? out[k] : {}, v);
    else if (v !== undefined) out[k] = Array.isArray(v) ? v.map((x) => isPlainObject(x) ? deepMerge({}, x) : x) : v;
  }
  return out;
}

function parseArgs(argv) {
  const out = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq !== -1) out.flags[a.slice(2, eq)] = a.slice(eq + 1);
      else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) out.flags[a.slice(2)] = argv[++i];
      else out.flags[a.slice(2)] = true;
    } else out._.push(a);
  }
  return out;
}

function loadConfig(args) {
  let cfg = deepMerge({}, DEFAULT_CONFIG);

  // --config <path>，缺省为脚本目录下的 config.json（不存在则跳过，不报错）
  const explicit = typeof args.flags.config === 'string' ? args.flags.config : null;
  const cfgPath = explicit || path.join(__dirname, 'config.json');
  if (fs.existsSync(cfgPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, ''));
      if (!isPlainObject(parsed)) throw new Error('config must be an object');
      cfg = deepMerge(cfg, parsed);
      cfg._config_path = cfgPath;
    } catch (err) {
      fatal(`配置文件读取失败或不是有效的 JSON 对象: ${cfgPath}`);
    }
  } else if (explicit) {
    fatal(`--config 指定的文件不存在: ${cfgPath}`);
  }

  // 环境变量覆盖（命名对齐 sub2api 自带的 admin 脚本，见 DESIGN.md §4）
  const env = process.env;
  if (env.SUB2API_BASE_URL) cfg.sub2api.base_url = env.SUB2API_BASE_URL;
  if (env.SUB2API_ADMIN_API_KEY) cfg.sub2api.admin_api_key = env.SUB2API_ADMIN_API_KEY;
  if (env.MIRASIM_ACCOUNT_NAME) cfg.sub2api.account_name = env.MIRASIM_ACCOUNT_NAME;
  if (env.MIRASIM_LISTEN_HOST) cfg.listen.host = env.MIRASIM_LISTEN_HOST;
  if (env.MIRASIM_LISTEN_PORT) cfg.listen.port = Number(env.MIRASIM_LISTEN_PORT);
  if (env.MIRASIM_BRIDGE_SECRET) cfg.bridge_secret = env.MIRASIM_BRIDGE_SECRET;

  validateConfig(cfg);

  return cfg;
}

function validateSpaceConfig(sp) {
  if (!isPlainObject(sp)) throw new Error('space 必须是对象');
  if (typeof sp.node_id !== 'string' || (sp.node_id && !isNodeId(sp.node_id))) throw new Error('space.node_id 必须是合法的空间节点 ID（space-…）');
  if (typeof sp.gateway_url !== 'string' || !/^wss?:\/\//.test(sp.gateway_url)) throw new Error('space.gateway_url 必须是 ws(s):// 地址');
  if (typeof sp.workdir !== 'string' || !sp.workdir) throw new Error('space.workdir 不能为空');
  if (!Number.isInteger(sp.turn_timeout_ms) || sp.turn_timeout_ms < 1000) throw new Error('space.turn_timeout_ms 必须是至少 1000 的整数');
  if (!Number.isInteger(sp.max_concurrency) || sp.max_concurrency < 1 || sp.max_concurrency > 16) throw new Error('space.max_concurrency 必须是 1-16 的整数');
  if (typeof sp.session_reuse !== 'boolean') throw new Error('space.session_reuse 必须是布尔值');
}

function validateLocalOnly(lo) {
  if (!isPlainObject(lo)) throw new Error('local_only 必须是对象');
  for (const key of ['enabled', 'single_concurrency', 'idle_probe']) {
    if (typeof lo[key] !== 'boolean') throw new Error(`local_only.${key} 必须是布尔值`);
  }
  for (const key of ['idle_liveness_sec', 'quota_min_interval_sec', 'membership_min_interval_sec']) {
    if (!Number.isInteger(lo[key]) || lo[key] < 60) throw new Error(`local_only.${key} 必须是至少 60 的整数秒`);
  }
}

function validateConfig(cfg) {
  if (!['session', 'relay', 'space'].includes(cfg.backend)) throw new Error('backend 必须是 session、relay 或 space');
  for (const key of Object.keys(DEFAULT_CONFIG)) {
    if (isPlainObject(DEFAULT_CONFIG[key]) && !isPlainObject(cfg[key])) throw new Error(`配置 ${key} 必须是对象`);
  }
  const positive = [
    ['listen.port', cfg.listen.port, 65535],
    ['forward.max_concurrency', cfg.forward.max_concurrency, 1024],
    ['forward.kimi_max_concurrency', cfg.forward.kimi_max_concurrency, 1024],
    ['forward.replay_buffer_mb', cfg.forward.replay_buffer_mb, 1024],
    ['forward.upstream_headers_timeout_ms', cfg.forward.upstream_headers_timeout_ms, 3600000],
    ['forward.upstream_idle_timeout_ms', cfg.forward.upstream_idle_timeout_ms, 3600000],
    ['health.interval_sec', cfg.health.interval_sec, 86400],
    ['health.fail_threshold', cfg.health.fail_threshold, 1000],
    ['health.success_threshold', cfg.health.success_threshold, 1000],
    ['discovery.probe_timeout_ms', cfg.discovery.probe_timeout_ms, 3600000],
    ['discovery.probe_concurrency', cfg.discovery.probe_concurrency, 1024],
    ['keepalive.ready_timeout_sec', cfg.keepalive.ready_timeout_sec, 3600],
    ['keepalive.authfail_respawn_threshold', cfg.keepalive.authfail_respawn_threshold, 1000],
    ['sub2api.concurrency', cfg.sub2api.concurrency, 1024],
    ['shutdown.drain_timeout_sec', cfg.shutdown.drain_timeout_sec, 86400],
    ['shutdown.total_timeout_sec', cfg.shutdown.total_timeout_sec, 86400],
  ];
  for (const [name, value, max] of positive) {
    if (!Number.isInteger(value) || value <= 0 || value > max) throw new Error(`配置 ${name} 必须是 1..${max} 的整数`);
  }
  if (!Number.isInteger(cfg.forward.queue_wait_ms) || cfg.forward.queue_wait_ms < 0 || cfg.forward.queue_wait_ms > 30000) throw new Error('forward.queue_wait_ms 必须是 0..30000 的整数');
  if (typeof cfg.backoff.enabled !== 'boolean') throw new Error('backoff.enabled 必须是布尔值');
  for (const value of [cfg.health.min_dwell_sec, cfg.backoff.on_429_sec, cfg.backoff.on_529_sec, cfg.backoff.max_sec]) {
    if (!Number.isFinite(value) || value < 0) throw new Error('退避/驻留时间必须是非负数');
  }
  if (!Array.isArray(cfg.keepalive.respawn_backoff_sec) || !cfg.keepalive.respawn_backoff_sec.length
      || cfg.keepalive.respawn_backoff_sec.some((n) => !Number.isFinite(n) || n < 1)) throw new Error('respawn_backoff_sec 必须是非空正数数组');
  if (!Array.isArray(cfg.sub2api.group_ids) || cfg.sub2api.group_ids.some((n) => !Number.isInteger(n) || n < 1)) throw new Error('group_ids 必须是正整数数组');
  if (typeof cfg.sub2api.manage_existing_groups !== 'boolean') throw new Error('manage_existing_groups 必须是布尔值');
  if (typeof cfg.sub2api.sync_models !== 'boolean') throw new Error('sub2api.sync_models 必须是布尔值');
  const oa = cfg.sub2api.openai_account;
  if (!isPlainObject(oa) || typeof oa.enabled !== 'boolean' || typeof oa.account_name !== 'string'
      || !Array.isArray(oa.group_ids) || oa.group_ids.some((g) => !Number.isInteger(g) || g < 1)) {
    throw new Error('sub2api.openai_account 需要 { enabled: 布尔, account_name: 字符串, group_ids: 正整数数组 }');
  }
  if (oa.enabled && (oa.account_name || `${cfg.sub2api.account_name}-codex`) === cfg.sub2api.account_name) throw new Error('Codex 账号名不能与主账号相同');
  if (!['observe', 'forbid'].includes(cfg.constraints.model_fallback)) throw new Error('constraints.model_fallback 只能是 observe 或 forbid');
  for (const key of ['model_filter', 'model_block', 'sampling_models', 'cc_identity_models']) {
    if (typeof cfg.constraints[key] !== 'string') throw new Error(`constraints.${key} 必须是字符串`);
    if (cfg.constraints[key]) new RegExp(cfg.constraints[key]);
  }
  for (const value of [cfg.sub2api.base_url, cfg.sub2api.public_base_url]) {
    if (!value) continue;
    const u = new URL(value);
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash) throw new Error('服务地址必须是无凭据、查询参数和片段的 HTTP(S) URL');
  }
  if (typeof cfg.bridge_secret !== 'string' || typeof cfg.listen.host !== 'string' || !cfg.listen.host) throw new Error('bridge_secret/listen.host 类型错误');
  if (typeof cfg.keepalive.enabled !== 'boolean' || typeof cfg.forward.log_failures !== 'boolean') throw new Error('keepalive.enabled / forward.log_failures 必须是布尔值');
  validateEndpoint(cfg.relay.url); validateEndpoint(cfg.relay.auth_url);
  if (typeof cfg.relay.collect !== 'boolean' || typeof cfg.relay.setting_json !== 'string') throw new Error('relay.collect/setting_json 类型错误');
  if (typeof cfg.relay.client_version !== 'string' || !/^\d+\.\d+\.\d+$/.test(cfg.relay.client_version)) throw new Error('relay.client_version 必须是三段版本号');
  if (typeof cfg.relay.locale !== 'string' || cfg.relay.locale.length > 128 || /[\r\n\0]/.test(cfg.relay.locale)) throw new Error('relay.locale 无效');
  if (cfg.shutdown.total_timeout_sec <= cfg.shutdown.drain_timeout_sec) throw new Error('shutdown.total_timeout_sec 必须大于 drain_timeout_sec');
  if (!Array.isArray(cfg.constraints.disabled_models) || cfg.constraints.disabled_models.some((s) => typeof s !== 'string' || !s.trim())) throw new Error('disabled_models 必须是模型 ID 数组');
  if (!['', 'low', 'high', 'max'].includes(cfg.constraints.kimi_default_effort)) throw new Error('kimi_default_effort 必须为空/low/high/max');
  if (!['', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(cfg.constraints.gpt_default_effort)) throw new Error('gpt_default_effort 必须为空/low/medium/high/xhigh/max/ultra');
  if (!Array.isArray(cfg.constraints.translation_fallbacks) || cfg.constraints.translation_fallbacks.some((x) => !TRANSLATION_FALLBACK_STEPS.includes(x))) {
    throw new Error(`constraints.translation_fallbacks 只能包含 ${TRANSLATION_FALLBACK_STEPS.join(' / ')}`);
  }
  if (typeof cfg.constraints.adaptive_effort !== 'boolean') throw new Error('constraints.adaptive_effort 必须是布尔值');
  if (!['', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(cfg.constraints.adaptive_default_effort)) throw new Error('adaptive_default_effort 必须为空/low/medium/high/xhigh/max/ultra');
  if (typeof cfg.quota.enabled !== 'boolean' || typeof cfg.quota.sync_notes !== 'boolean' || !Number.isInteger(cfg.quota.interval_sec) || cfg.quota.interval_sec < 60) throw new Error('quota 需要布尔开关和至少 60 秒的同步间隔');
  if (typeof cfg.membership.enabled !== 'boolean' || !Number.isInteger(cfg.membership.interval_sec) || cfg.membership.interval_sec < 60) throw new Error('membership 需要布尔开关和至少 60 秒的查询间隔');
  validateSpaceConfig(cfg.space);
  if (cfg.backend === 'space' && !cfg.space.node_id) throw new Error('backend=space 需要配置 space.node_id');
  validateLocalOnly(cfg.local_only);
  windowKeeper.validateConfig(cfg.window_keeper);
  if (cfg.window_keeper.enabled && (cfg.backend !== 'relay' || !cfg.quota.enabled || !cfg.membership.enabled)) throw new Error('自动窗口需要 relay 后端及额度、会员查询');
  if (!Number.isInteger(cfg.diagnostics.timeout_sec) || cfg.diagnostics.timeout_sec < 1 || cfg.diagnostics.timeout_sec > 600 || !Number.isInteger(cfg.diagnostics.max_tokens) || cfg.diagnostics.max_tokens < 1 || cfg.diagnostics.max_tokens > 8192) throw new Error('diagnostics 超时/输出预算无效');
  if (!Number.isInteger(cfg.constraints.default_max_tokens) || cfg.constraints.default_max_tokens < 1) throw new Error('default_max_tokens 必须是正整数');
  const hosted = cfg.accounts.hosted;
  if (!Array.isArray(hosted) || hosted.some((n) => typeof n !== 'string' || !/^[a-z][a-z0-9_-]{0,39}$/.test(n) || n === 'main')
      || new Set(hosted).size !== hosted.length) throw new Error('accounts.hosted 必须是不重复的 profile 名数组（小写字母开头，不能是 main）');
  if (hosted.length && cfg.backend !== 'relay') throw new Error('accounts.hosted 需要 backend=relay');
}

/**
 * local_only 生效后的并发上限。列表本身不隐藏，但同一账号同一时刻只放一个请求过去——
 * 这是上游最容易看见的「反代/共用」特征，也是唯一一个能纯靠本地收窄就消掉的。
 */
function effectiveConcurrency(cfg, kind = 'default') {
  const configured = kind === 'kimi' ? cfg.forward.kimi_max_concurrency : cfg.forward.max_concurrency;
  if (cfg.local_only?.enabled && cfg.local_only.single_concurrency) return 1;
  // A space turn cannot be cancelled: the gateway has no stop frame, so a request the
  // caller abandoned still runs to completion and still draws on the space ledger.
  // That makes an over-subscribed space backend strictly worse than an over-subscribed
  // relay — the abandoned work is billed whether or not anyone is listening. Until the
  // protocol grows a cancel, the only lever is to refuse the extra work up front.
  if (cfg.backend === 'space') {
    const cap = Math.max(1, Number(cfg.space?.max_concurrency) || 1);
    return Math.min(Math.max(1, configured), cap);
  }
  return Math.max(1, configured);
}

/** 额度/会员后台轮询在 local_only 下的下限：它们是合成请求，空闲期越少越好。 */
function effectiveInterval(cfg, name) {
  if (name === 'quota') {
    return cfg.local_only?.enabled ? Math.max(cfg.quota.interval_sec, cfg.local_only.quota_min_interval_sec) : cfg.quota.interval_sec;
  }
  if (name === 'membership') {
    return cfg.local_only?.enabled ? Math.max(cfg.membership.interval_sec, cfg.local_only.membership_min_interval_sec) : cfg.membership.interval_sec;
  }
  throw new Error('unknown interval ' + name);
}

/**
 * 注册到 sub2api 时声明的并发。它必须跟闸门一致：sub2api 会按这个值真的并发发请求，
 * 声明 2 而闸门放 1，第二个请求必然吃 503，还会让 sub2api 把上游记成不稳定。
 * local_only 下上限是 1；否则取 sub2api.concurrency 与 forward.max_concurrency 的较小者
 * （两者本来就是「同一件事的两个地方」，历史上默认都是 2，但配置可以改出一个不一致）。
 */
function upstreamConcurrency(cfg) {
  const gate = effectiveConcurrency(cfg);
  const declared = Math.max(1, Number(cfg.sub2api?.concurrency) || 1);
  return Math.min(gate, declared);
}

const relayClients = new WeakMap();
function relaySettingPath(cfg) {
  const file = cfg.relay.setting_json;
  return file ? path.resolve(path.dirname(cfg._config_path || path.join(__dirname, 'config.json')), file)
    : path.join(os.homedir(), '.mirasim', 'setting.json');
}
/** relay 和 space 都走 Mirasim 自己的 API（额度、会员、roster、space-credit）。 */
const usesRelayApi = (cfg) => cfg.backend === 'relay' || cfg.backend === 'space';

const spaceGateways = new WeakMap();
function getSpaceGateway(cfg) {
  // Test seam: a config may carry a ready gateway. Production never sets it.
  if (cfg._spaceGateway) return cfg._spaceGateway;
  if (!spaceGateways.has(cfg)) {
    spaceGateways.set(cfg, new SpaceGateway({
      nodeId: cfg.space.node_id,
      gatewayUrl: cfg.space.gateway_url,
      workdir: cfg.space.workdir,
      turnTimeoutMs: cfg.space.turn_timeout_ms,
      mint: async () => {
        const response = await getRelay(cfg).request({
          path: '/v2/gateway/session', method: 'POST',
          body: Buffer.from(JSON.stringify({ nodeId: cfg.space.node_id, idleSleep: 1 })),
          signal: AbortSignal.timeout(25000),
        });
        const raw = await readStreamText(response);
        let json = null;
        try { json = JSON.parse(raw); } catch { /* handled by the caller */ }
        return { status: response.statusCode, json, raw };
      },
    }));
  }
  return spaceGateways.get(cfg);
}

function getRelay(cfg) {
  if (!relayClients.has(cfg)) relayClients.set(cfg, new RelayClient({ ...cfg.relay, setting_json: relaySettingPath(cfg) }));
  return relayClients.get(cfg);
}

// ---------------------------------------------------------------------------
// 日志
// ---------------------------------------------------------------------------

function ts() {
  return new Date().toISOString();
}

// 最近 400 行日志留在内存里，供网页“运行日志”查看（日志本来就不打印密钥/凭证/对话内容）
const LOG_RING = [];
function pushLog(line) { LOG_RING.push(line); if (LOG_RING.length > 400) LOG_RING.splice(0, LOG_RING.length - 400); }
function recentLogs(limit = 200) { return LOG_RING.slice(-Math.max(1, Math.min(400, Number(limit) || 200))); }

function log(msg) {
  const line = `[${ts()}] ${msg}`;
  pushLog(line);
  process.stdout.write(line + '\n');
}

function warn(msg) {
  const line = `[${ts()}] WARN ${msg}`;
  pushLog(line);
  process.stdout.write(line + '\n');
}

function fatal(msg) {
  process.stderr.write(`[${ts()}] FATAL ${msg}\n`);
  process.exit(1);
}

// ---------------------------------------------------------------------------
// 2. 端口发现
// ---------------------------------------------------------------------------

/** 清洗用户提供的匹配串，避免拼进 PowerShell 后被当代码执行 */
function sanitizePattern(p) {
  return String(p).replace(/[^A-Za-z0-9_@.\-]/g, '');
}

function runPowerShell(script) {
  return execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true, timeout: 20000 }
  );
}

function parsePsJson(raw) {
  const t = (raw || '').trim();
  if (!t) return [];
  let v;
  try {
    v = JSON.parse(t);
  } catch {
    return [];
  }
  if (v === null || v === undefined) return [];
  return Array.isArray(v) ? v : [v];
}

/** Windows：定位 Mirasim 进程。先用快的 Get-Process，无果再退回 Win32_Process（能看到命令行）。 */
function winFindProcesses(patterns) {
  const pats = patterns.map(sanitizePattern).filter(Boolean);
  if (!pats.length) return [];
  const psList = pats.map((p) => `'${p}'`).join(',');

  const fast = `
$ErrorActionPreference = 'SilentlyContinue'
$pats = @(${psList})
$r = Get-Process | Where-Object {
  $n = $_.ProcessName; $pp = $_.Path
  $hit = $false
  foreach ($pat in $pats) {
    if ($n -like "*$pat*") { $hit = $true }
    elseif ($pp -and $pp -like "*$pat*") { $hit = $true }
  }
  $hit
} | Select-Object @{n='pid';e={$_.Id}}, @{n='name';e={$_.ProcessName}}, @{n='exe';e={$_.Path}}
ConvertTo-Json -Compress -Depth 3 -InputObject @($r)`;

  let procs = [];
  try {
    procs = parsePsJson(runPowerShell(fast));
  } catch (err) {
    warn(`Get-Process 失败: ${err.message}`);
  }
  if (procs.length) return procs;

  const slow = `
$ErrorActionPreference = 'SilentlyContinue'
$pats = @(${psList})
$r = Get-CimInstance Win32_Process | Where-Object {
  $n = $_.Name; $pp = $_.ExecutablePath; $cl = $_.CommandLine
  $hit = $false
  foreach ($pat in $pats) {
    if ($n -like "*$pat*") { $hit = $true }
    elseif ($pp -and $pp -like "*$pat*") { $hit = $true }
    elseif ($cl -and $cl -like "*$pat*") { $hit = $true }
  }
  $hit
} | Select-Object @{n='pid';e={$_.ProcessId}}, @{n='name';e={$_.Name}}, @{n='exe';e={$_.ExecutablePath}}
ConvertTo-Json -Compress -Depth 3 -InputObject @($r)`;

  try {
    return parsePsJson(runPowerShell(slow));
  } catch (err) {
    warn(`Win32_Process 查询失败: ${err.message}`);
    return [];
  }
}

/** Windows：取指定 PID 集合的 LISTEN 端口。Get-NetTCPConnection 不可用时退回 netstat -ano。 */
function winListenPorts(pids) {
  if (!pids.length) return [];
  const pidList = pids.join(',');
  const script = `
$ErrorActionPreference = 'Stop'
$pids = @(${pidList})
$r = Get-NetTCPConnection -State Listen | Where-Object { $pids -contains $_.OwningProcess } |
  Select-Object @{n='addr';e={$_.LocalAddress}}, @{n='port';e={$_.LocalPort}}, @{n='pid';e={$_.OwningProcess}}
ConvertTo-Json -Compress -Depth 3 -InputObject @($r)`;

  try {
    return parsePsJson(runPowerShell(script));
  } catch {
    // 老系统没有 Get-NetTCPConnection
    return winListenPortsNetstat(pids);
  }
}

function winListenPortsNetstat(pids) {
  const want = new Set(pids.map(Number));
  let raw;
  try {
    raw = execFileSync('netstat', ['-ano', '-p', 'TCP'], {
      encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true, timeout: 20000,
    });
  } catch (err) {
    warn(`netstat 回退失败: ${err.message}`);
    return [];
  }
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    const m = line.trim().match(/^TCP\s+(\S+)\s+\S+\s+LISTENING\s+(\d+)$/i);
    if (!m) continue;
    const pid = Number(m[2]);
    if (!want.has(pid)) continue;
    const idx = m[1].lastIndexOf(':');
    if (idx === -1) continue;
    let addr = m[1].slice(0, idx);
    if (addr.startsWith('[') && addr.endsWith(']')) addr = addr.slice(1, -1);
    out.push({ addr, port: Number(m[1].slice(idx + 1)), pid });
  }
  return out;
}

/** Linux：扫 /proc 找匹配的进程 */
function linuxFindProcesses(patterns) {
  const pats = patterns.map((p) => String(p).toLowerCase()).filter(Boolean);
  const out = [];
  let entries;
  try {
    entries = fs.readdirSync('/proc');
  } catch (err) {
    warn(`读取 /proc 失败: ${err.message}`);
    return out;
  }
  for (const e of entries) {
    if (!/^\d+$/.test(e)) continue;
    const pid = Number(e);
    let cmdline = '';
    let exe = '';
    try {
      cmdline = fs.readFileSync(`/proc/${e}/cmdline`, 'utf8').replace(/\0/g, ' ').trim();
    } catch { /* 进程已退出或无权限 */ }
    try {
      exe = fs.readlinkSync(`/proc/${e}/exe`);
    } catch { /* 同上 */ }
    const hay = `${cmdline} ${exe}`.toLowerCase();
    if (!hay.trim()) continue;
    if (hay.includes(SELF_SCRIPT)) continue;          // 桥接器自己 / 另一个桥接器实例
    if (pats.some((p) => hay.includes(p))) {
      out.push({ pid, name: path.basename(exe || cmdline.split(' ')[0] || ''), exe: exe || null });
    }
  }
  return out;
}

/**
 * Linux：收集这些 PID 持有的 socket inode。
 *
 * /proc/<pid>/fd 只有同用户（或 root/CAP_SYS_PTRACE）能读。桥接器若以独立服务用户
 * 跑 systemd，这里会全线 EACCES——必须把它和「Mirasim 没启动」区分开，
 * 否则排障时看到的现象一模一样（都是「没找到端口」）。
 */
function linuxSocketInodes(pids) {
  const inodes = new Map(); // inode -> pid
  let denied = 0;
  for (const pid of pids) {
    let fds;
    try {
      fds = fs.readdirSync(`/proc/${pid}/fd`);
    } catch (err) {
      if (err.code === 'EACCES' || err.code === 'EPERM') denied++;
      continue; // 无权限或进程已退出
    }
    for (const fd of fds) {
      let target;
      try {
        target = fs.readlinkSync(`/proc/${pid}/fd/${fd}`);
      } catch {
        continue;
      }
      const m = target.match(/^socket:\[(\d+)\]$/);
      if (m) inodes.set(m[1], pid);
    }
  }
  return { inodes, denied };
}

/** /proc/net/tcp 的 local_address 是小端十六进制 */
function hexToIPv4(hex) {
  const b = [];
  for (let i = 0; i < 8; i += 2) b.push(parseInt(hex.slice(i, i + 2), 16));
  return `${b[3]}.${b[2]}.${b[1]}.${b[0]}`;
}

function hexToIPv6(hex) {
  // 4 个 32 位组，每组内部小端
  const bytes = [];
  for (let g = 0; g < 4; g++) {
    const grp = hex.slice(g * 8, g * 8 + 8);
    for (let i = 6; i >= 0; i -= 2) bytes.push(parseInt(grp.slice(i, i + 2), 16));
  }
  if (bytes.every((v) => v === 0)) return '::';
  if (bytes.slice(0, 15).every((v) => v === 0) && bytes[15] === 1) return '::1';
  // IPv4-mapped ::ffff:a.b.c.d
  if (bytes.slice(0, 10).every((v) => v === 0) && bytes[10] === 0xff && bytes[11] === 0xff) {
    return `::ffff:${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`;
  }
  const parts = [];
  for (let i = 0; i < 16; i += 2) parts.push(((bytes[i] << 8) | bytes[i + 1]).toString(16));
  return parts.join(':');
}

/**
 * 解析 /proc/net/tcp{,6} 的文本。独立成函数是为了能在非 Linux 机器上用
 * 合成数据验证——见 `selftest` 子命令。
 * 字段序：sl(0) local(1) rem(2) st(3) tx:rx(4) tr:tm(5) retrnsmt(6) uid(7) timeout(8) inode(9)
 */
function parseProcNetTcpText(raw, v6, inodes, out) {
  const lines = String(raw).split('\n').slice(1); // 跳表头
  for (const line of lines) {
    const f = line.trim().split(/\s+/);
    if (f.length < 10) continue;
    if (f[3] !== '0A') continue;                   // 0A = TCP_LISTEN
    const inode = f[9];
    if (!inodes.has(inode)) continue;
    const [addrHex, portHex] = f[1].split(':');
    const addr = v6 ? hexToIPv6(addrHex) : hexToIPv4(addrHex);
    out.push({ addr, port: parseInt(portHex, 16), pid: inodes.get(inode) });
  }
}

function parseProcNetTcpFile(file, v6, inodes, out) {
  try {
    parseProcNetTcpText(fs.readFileSync(file, 'utf8'), v6, inodes, out);
  } catch { /* tcp6 在禁用 IPv6 的内核上可能不存在 */ }
}

function linuxListenPorts(pids) {
  const { inodes, denied } = linuxSocketInodes(pids);
  if (denied) {
    warn(`${denied}/${pids.length} 个 Mirasim 进程的 /proc/<pid>/fd 读不了（EACCES）。` +
         `桥接器需要与 Mirasim 同用户运行，或具备 CAP_SYS_PTRACE。` +
         `否则端口发现会一直是空的，看起来就像 Mirasim 没启动。`);
  }
  if (!inodes.size) return [];
  const out = [];
  parseProcNetTcpFile('/proc/net/tcp', false, inodes, out);
  parseProcNetTcpFile('/proc/net/tcp6', true, inodes, out);
  return out;
}

/** 从 127.0.0.1 视角可达：回环地址或通配地址 */
function isLoopbackReachable(addr) {
  if (!addr) return false;
  const a = String(addr).trim().toLowerCase();
  return (
    a === '0.0.0.0' || a === '::' || a === '*' ||
    a === '::1' || a.startsWith('127.') || a.startsWith('::ffff:127.')
  );
}

/**
 * 定位 Mirasim 进程并返回它自己监听的回环端口。
 * 这是 DESIGN.md §7-7「按 PID 收窄」的实现——不做全端口扫。
 */
function listCandidatePorts(cfg, opts = {}) {
  const patterns = cfg.discovery.process_match;
  const procs = (IS_WIN ? winFindProcesses(patterns) : linuxFindProcesses(patterns))
    .filter((p) => Number(p.pid) !== process.pid);
  const pids = [...new Set(procs.map((p) => Number(p.pid)).filter(Boolean))];

  let ports = [];
  if (pids.length) ports = IS_WIN ? winListenPorts(pids) : linuxListenPorts(pids);

  const exclude = new Set(opts.excludePorts || []);
  const seen = new Set();
  const candidates = [];
  for (const p of ports) {
    const port = Number(p.port);
    if (!port || seen.has(port)) continue;
    if (exclude.has(port)) continue;          // 排除桥接器自身的监听端口
    if (!isLoopbackReachable(p.addr)) continue;
    seen.add(port);
    candidates.push({ port, pid: Number(p.pid), addr: String(p.addr) });
  }
  candidates.sort((a, b) => a.port - b.port);
  return { procs, pids, candidates };
}

// ---------------------------------------------------------------------------
// 2b. Agent 进程跟踪
// ---------------------------------------------------------------------------

/** 从一段文本里抠 env 变量（内联 JSON 或 `NAME=value` 两种写法都认） */
function pickEnvVar(text, name) {
  const json = text.match(new RegExp(`"${name}"\\s*:\\s*"([^"]*)"`));
  if (json) return json[1];
  const bare = text.match(new RegExp(`(?:^|\\s)${name}=([^\\s"']+)`));
  return bare ? bare[1] : null;
}

/** 从命令行里取出 `--settings <path>` 指向的 mirasim 临时设置文件路径 */
function extractSettingsPath(cmd) {
  // 路径可能带引号，也可能是裸路径（Windows 含空格时通常带引号）
  const quoted = cmd.match(/--settings\s+"([^"]+)"/);
  const bare = cmd.match(/--settings\s+(\S+)/);
  const p = quoted ? quoted[1] : (bare ? bare[1] : null);
  if (!p) return null;
  return AGENT_SETTINGS_RE.test(path.basename(p)) ? p : null;
}

/**
 * 解析一个 agent 进程实际拿到的 base_url / token。
 * 三条通道按可靠性排序，取第一个成功的：
 *   settings_file → 命令行内联 → /proc/<pid>/environ（仅 Linux，同用户可读）
 */
function resolveAgentEnv(cmd, pid, { withSecret = false } = {}) {
  const shape = (baseUrl, token, source) => {
    let port = null;
    let basePath = '';
    if (baseUrl) {
      try {
        const u = new URL(baseUrl);
        port = u.port ? Number(u.port) : null;
        // 2026-09-25 实测：新版 Mirasim 的反代端点藏在随机路径前缀下
        // （base_url = http://127.0.0.1:<port>/<43字符>），不带前缀一律 401。
        basePath = u.pathname.replace(/\/+$/, '');
      } catch {
        const m = String(baseUrl).match(/:(\d+)/);
        if (m) port = Number(m[1]);
      }
    }
    return {
      base_url: baseUrl ? (withSecret ? baseUrl : String(baseUrl).replace(/(https?:\/\/[^/]+).*/, '$1')) : null,
      base_port: port,
      base_path: withSecret ? basePath : '',
      base_path_fp: tokenFingerprint(basePath),
      token_fp: tokenFingerprint(token),
      token_len: token ? token.length : 0,
      token_source: baseUrl ? source : null,
      // 原文 token 只在转发时需要，默认不带出——避免顺手打进日志或 --json 输出
      ...(withSecret ? { token: token || null } : {}),
    };
  };

  // 1. --settings <临时文件>：Mirasim 的实际做法
  const sp = extractSettingsPath(cmd);
  if (sp) {
    try {
      const j = JSON.parse(fs.readFileSync(sp, 'utf8'));
      const env = (j && j.env) || {};
      if (env.ANTHROPIC_BASE_URL) {
        return shape(env.ANTHROPIC_BASE_URL,
          env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY, 'settings_file');
      }
    } catch { /* 文件已删或坏了，落到下一条通道 */ }
  }

  // 2. 命令行内联
  const inlineBase = pickEnvVar(cmd, 'ANTHROPIC_BASE_URL');
  if (inlineBase) {
    return shape(inlineBase,
      pickEnvVar(cmd, 'ANTHROPIC_AUTH_TOKEN') || pickEnvVar(cmd, 'ANTHROPIC_API_KEY'), 'cmdline');
  }

  // 3. Linux 独有：/proc/<pid>/environ 同用户可读。
  //    Windows 上读别的进程环境块需要 ReadProcessMemory，零依赖 Node 做不到——
  //    这是 Linux 侧反而更好实现的一处平台差异。
  if (!IS_WIN && pid) {
    try {
      const environ = fs.readFileSync(`/proc/${pid}/environ`, 'utf8').replace(/\0/g, '\n');
      const b = pickEnvVar(environ, 'ANTHROPIC_BASE_URL');
      if (b) {
        return shape(b,
          pickEnvVar(environ, 'ANTHROPIC_AUTH_TOKEN') || pickEnvVar(environ, 'ANTHROPIC_API_KEY'),
          'proc_environ');
      }
    } catch { /* 无权限或已退出 */ }
  }

  return shape(null, null, null);
}

function winFindAgentProcesses() {
  const script = `
$ErrorActionPreference = 'SilentlyContinue'
$r = Get-CimInstance Win32_Process -Filter "CommandLine LIKE '%mirasim-%settings%' OR CommandLine LIKE '%${AGENT_ENV_MARKER}%'" |
  Select-Object @{n='pid';e={$_.ProcessId}}, @{n='ppid';e={$_.ParentProcessId}},
                @{n='name';e={$_.Name}}, @{n='cmd';e={$_.CommandLine}}
ConvertTo-Json -Compress -Depth 3 -InputObject @($r)`;
  try {
    return parsePsJson(runPowerShell(script));
  } catch (err) {
    warn(`agent 进程扫描失败: ${err.message}`);
    return [];
  }
}

function linuxFindAgentProcesses() {
  const out = [];
  let entries;
  try {
    entries = fs.readdirSync('/proc');
  } catch {
    return out;
  }
  for (const e of entries) {
    if (!/^\d+$/.test(e)) continue;
    let cmd = '';
    try {
      cmd = fs.readFileSync(`/proc/${e}/cmdline`, 'utf8').replace(/\0/g, ' ').trim();
    } catch {
      continue;
    }
    if (!cmd.includes(AGENT_ENV_MARKER) && !AGENT_SETTINGS_RE.test(cmd)) {
      // Linux 某些启动器只用环境变量传凭证；仅检查 CLI/Node 候选，避免全系统读环境。
      if (!/(?:^|[\/\s])(?:claude|node)(?:\s|$)/i.test(cmd)) continue;
      try {
        if (!fs.readFileSync(`/proc/${e}/environ`, 'utf8').includes(AGENT_ENV_MARKER + '=')) continue;
      } catch { continue; }
    }
    let ppid = null;
    try {
      const stat = fs.readFileSync(`/proc/${e}/status`, 'utf8').match(/^PPid:\s*(\d+)/m);
      if (stat) ppid = Number(stat[1]);
    } catch { /* 忽略 */ }
    out.push({ pid: Number(e), ppid, name: path.basename(cmd.split(' ')[0] || ''), cmd });
  }
  return out;
}

/**
 * 找出 Mirasim 拉起的 agent CLI 进程，连同它被告知的 base_url / token 指纹。
 *
 * 只保留真正解析出 base_url 的条目：查询进程自己的命令行里也含有
 * 'ANTHROPIC_BASE_URL' 这个过滤串（WQL/grep 都会自命中），
 * 而它解析不出 base_url，正好被这一条规则滤掉。
 */
function findAgentProcesses({ withSecret = false } = {}) {
  const raw = IS_WIN ? winFindAgentProcesses() : linuxFindAgentProcesses();
  return raw
    .map((p) => ({
      pid: Number(p.pid),
      ppid: p.ppid != null ? Number(p.ppid) : null,
      name: p.name || null,
      ...resolveAgentEnv(String(p.cmd || ''), Number(p.pid), { withSecret }),
    }))
    .filter((a) => a.base_url && a.pid !== process.pid);
}

// ---------------------------------------------------------------------------
// 3. 端口探测（三态分类）
// ---------------------------------------------------------------------------

/**
 * GET /v1/models 分类（DESIGN.md §1）：
 *   200 + JSON 模型列表 → proxy   目标端点
 *   200 + HTML          → webui   应用自己的界面
 *   401/403             → auth    shell 端口
 *   连接失败            → closed
 *   其余                → other
 *
 * 不带任何认证头：本地端点本就不鉴权，带上反而可能把 shell 端口误判成 proxy。
 */
function classifyResponse(status, headers, body, ms, port) {
  const base = { port, status, ms };
  if (status === 401 || status === 403) return { ...base, class: 'auth', models: [] };
  if (status !== 200) return { ...base, class: 'other', models: [] };
  const ctype = String(headers['content-type'] || '').toLowerCase();
  const trimmed = String(body || '').trimStart();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const models = catalogRows(JSON.parse(body)).map((m) => typeof m === 'string' ? m : m.id);
      return { ...base, class: 'proxy', models };
    } catch { /* fall through to webui/other */ }
  }
  if (ctype.includes('text/html') || trimmed.startsWith('<')) return { ...base, class: 'webui', models: [] };
  return { ...base, class: 'other', models: [] };
}

function probeModels(port, cfg) {
  const timeout = cfg.discovery.probe_timeout_ms;
  const started = Date.now();
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };

    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: cfg.discovery.probe_path,
        method: 'GET',
        headers: {
          accept: 'application/json',
          'anthropic-version': '2023-06-01',
          'user-agent': `mirasim-bridge/${VERSION}`,
          connection: 'close',
        },
        timeout,
      },
      (res) => {
        const chunks = [];
        let len = 0;
        res.on('data', (c) => {
          if (len < 256 * 1024) { chunks.push(c); len += c.length; }
        });
        res.on('end', () => {
          done(classifyResponse(
            res.statusCode, res.headers,
            Buffer.concat(chunks).toString('utf8'),
            Date.now() - started, port
          ));
        });
        res.on('error', (err) => done({
          port, class: 'closed', status: 0, ms: Date.now() - started,
          models: [], error: err.code || err.message,
        }));
      }
    );

    req.on('timeout', () => req.destroy(new Error('ETIMEDOUT')));
    req.on('error', (err) => done({
      port, class: 'closed', status: 0, ms: Date.now() - started,
      models: [], error: err.code || err.message,
    }));
    req.end();
  });
}

/** 并发限流的探测池（DESIGN.md §7-7：并发 16） */
async function probeAll(ports, cfg) {
  const limit = Math.max(1, cfg.discovery.probe_concurrency);
  const results = new Array(ports.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, ports.length) }, async () => {
    while (true) {
      const i = next++;
      if (i >= ports.length) return;
      results[i] = await probeModels(ports[i], cfg);
    }
  });
  await Promise.all(workers);
  return results;
}

/** 一次完整扫描：进程 → 端口 → 探测 */
async function scanOnce(cfg, opts = {}) {
  const { procs, pids, candidates } = listCandidatePorts(cfg, opts);
  const probes = await probeAll(candidates.map((c) => c.port), cfg);
  const byPort = new Map();
  candidates.forEach((c, i) => {
    byPort.set(c.port, { ...c, ...probes[i] });
  });
  const agents = opts.trackAgents ? findAgentProcesses() : [];
  return { ts: ts(), procs, pids, entries: byPort, agents };
}

/** 粘滞选择：上一个 proxy 端口若仍是 proxy 就继续用，否则取端口号最小的 proxy */
function chooseProxyPort(entries, previous) {
  const proxies = [...entries.values()]
    .filter((e) => e.class === 'proxy')
    .map((e) => e.port)
    .sort((a, b) => a - b);
  if (previous && proxies.includes(previous)) return previous;
  return proxies.length ? proxies[0] : null;
}

// ---------------------------------------------------------------------------
// 3b. Claude Code 身份提示词注入（DESIGN.md §1.1）
// ---------------------------------------------------------------------------

/**
 * relay 强制要求 /v1/messages 的 system 以这句开头（或作为独立 system 块存在），
 * 否则一律 400 invalid_request_error。实测规则：
 *   - 大小写敏感；末尾句号可省；夹在句子中间不算；短前缀不算
 *   - 数组形式下顺序不限，任一块满足即可
 *   - /v1/models 与 /v1/messages/count_tokens 不受此限制
 */
const CC_SYSTEM = "You are Claude Code, Anthropic's official CLI for Claude.";
const CC_PREFIX = CC_SYSTEM.slice(0, -1);        // 去掉末尾句号，用于宽松前缀判定

/** 只有 /v1/messages 需要注入；count_tokens 与 models 不要动 */
function needsCCInjection(url) {
  const p = String(url || '').split('?')[0].replace(/\/+$/, '');
  return p === '/v1/messages';
}

function hasCC(system) {
  if (typeof system === 'string') return system.startsWith(CC_PREFIX);
  if (Array.isArray(system)) {
    return system.some((b) => b && typeof b.text === 'string' && b.text.startsWith(CC_PREFIX));
  }
  return false;
}

/**
 * 幂等注入：客户端本身就是 Claude Code（body 里已有该块）时原样返回，
 * 不重复注入——否则白白多花 token，也可能触发上游异常。
 */
// Same rule as the Mirasim desktop client: ignore vendor prefixes, "claude-", dates, "latest", and
// accept a longer name only when it adds version digits to a name that had none (e.g. haiku → haiku-4-5).
function modelTokens(name) {
  let s = (typeof name === 'string' ? name : '').trim().toLowerCase();
  if (!s || s === '<synthetic>') return [];
  const parts = s.replace(/\[[^\]]*\]/g, '').replace(/^(?:[a-z0-9_-]+\.)+/, '').replace(/^claude-/, '')
    .replace(/[:@].*$/, '').split(/[^a-z0-9]+/).filter(Boolean);
  while (parts.length > 1 && /^(?:\d{6,}|latest|preview|v\d+)$/.test(parts[parts.length - 1])) parts.pop();
  return parts;
}
function sameModel(a, b) {
  const x = modelTokens(a), y = modelTokens(b);
  if (!x.length || !y.length) return true;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  if (!short.every((t, i) => t === long[i])) return false;
  const tail = long.slice(short.length);
  if (!tail.length) return true;
  return short.some((t) => /^\d+$/.test(t)) ? false : tail.every((t) => /^\d+$/.test(t));
}
/** 记录一次“请求 A、实际 B”的替换；返回 true 表示按 forbid 策略拒绝本轮。 */
function noteServedModel(ctx, cfg, requested, served) {
  if (!requested || !served || sameModel(requested, served)) return false;
  ctx.counters.fallback = (ctx.counters.fallback || 0) + 1;
  bumpHistory(ctx, 'fallback');
  ctx.lastFallback = { requested: String(requested).slice(0, 160), served: String(served).slice(0, 160), at: new Date().toISOString() };
  const forbid = cfg.constraints.model_fallback === 'forbid';
  warn(`模型被替换：请求 ${ctx.lastFallback.requested}，实际 ${ctx.lastFallback.served}${forbid ? '（forbid：中断本轮）' : ''}`);
  return forbid;
}

function needsCCIdentity(model, cfg) {
  const pattern = cfg?.constraints?.cc_identity_models;
  if (pattern === undefined || pattern === null) return true;
  if (pattern === '') return false;
  const re = compileRe(pattern);
  return re ? re.test(bareModelId(model)) : true;
}

function injectCC(body) {
  if (!body || typeof body !== 'object') return body;
  const s = body.system;
  if (hasCC(s)) return body;
  const block = { type: 'text', text: CC_SYSTEM };
  if (typeof s === 'string' && s) return { ...body, system: [block, { type: 'text', text: s }] };
  if (Array.isArray(s)) return { ...body, system: [block, ...s] };
  return { ...body, system: [block] };
}

// ---------------------------------------------------------------------------
// 3b2. 请求体约束处理（DESIGN.md §1.2）
//
// relay 对请求体有一批不文档化的约束，踩中一律回同一句含混的 400
// "The request was rejected as invalid."，绝不指出是哪个字段。
// 这些结论全部来自实测（致谢：mira-bridge 项目的探针矩阵，MIT；本机复核见 §1.2）。
// 池子里的流量来自任意客户端，这些雷全都会踩到，所以转发前必须逐条兜底。
// ---------------------------------------------------------------------------

const reCache = new Map();          // 正则按源串缓存，也挡住无效正则的重复告警
function compileRe(src) {
  if (!src) return null;
  if (reCache.has(src)) return reCache.get(src);
  let re = null;
  try { re = new RegExp(src); } catch { warn(`无效正则 "${src}"，按「不过滤」处理`); }
  reCache.set(src, re);
  return re;
}

/** 实测除 claude-haiku-4-5 外全是推理模型，带任一采样参数即 400（temperature=1 除外） */
function acceptsSampling(model, cfg) {
  const re = compileRe(cfg.constraints.sampling_models);
  return re ? re.test(bareModelId(model)) : false;
}
const hasSampling = (r) => r.temperature != null || r.top_p != null || r.top_k != null;

/** 递归剥掉 cache_control.scope（Claude Code 2.1+ 的跨会话 cache 扩展），ttl 本身合法保留 */
function stripCacheScope(v) {
  if (Array.isArray(v)) { v.forEach(stripCacheScope); return v; }
  if (v && typeof v === 'object') {
    if (v.cache_control && typeof v.cache_control === 'object' && 'scope' in v.cache_control) {
      delete v.cache_control.scope;
    }
    for (const val of Object.values(v)) stripCacheScope(val);
  }
  return v;
}

/** 剥掉 content 数组里的空 text 块（任何位置的 "" 都触发 400；纯空白 "   " 反而合法） */
function dropEmptyTextBlocks(messages) {
  let dropped = 0;
  for (const m of messages) {
    if (Array.isArray(m?.content)) {
      const before = m.content.length;
      m.content = m.content.filter((b) => !(b && b.type === 'text' && b.text === ''));
      dropped += before - m.content.length;
    }
  }
  return dropped;
}

/**
 * 连续两条以上 assistant 消息直接 400（连续 user 反而会被上游自动合并）。
 * 合并到上一条同角色消息：内容块拼接，语义不变。
 */
function mergeConsecutiveAssistants(messages) {
  const out = [];
  let merged = 0;
  for (const m of messages) {
    const last = out.at(-1);
    if (m?.role === 'assistant' && last?.role === 'assistant') {
      merged++;
      const lb = Array.isArray(last.content) ? last.content : [{ type: 'text', text: last.content ?? '' }];
      const mb = Array.isArray(m.content) ? m.content : [{ type: 'text', text: m.content ?? '' }];
      last.content = [...lb, ...mb];
    } else {
      out.push(m);
    }
  }
  return { messages: out, merged };
}

/**
 * 清洗 /v1/messages 请求体，让它通过 relay 的全部隐藏约束。
 * 返回 { body, notes, error }：
 *   notes —— 本次实际做了哪些修改（记日志/计数用）
 *   error —— 无法静默兜底、必须回给客户端的明确错误（对象；此时 body 不应发往上游）
 * 只有在 error 为 null 时才把 body 发出去——宁可本地回一个说人话的 400，
 * 也不让客户端收到那句什么都诊断不了的 "rejected as invalid"。
 */
/**
 * 模型系列：已知四家按名字识别，其余取第一个连字符前的前缀（glm-5.3-flash → glm），目录里出现新家族时不需要改代码
 *
 * `[1m]`/`[1M]` 只是 Mirasim 客户端选择 context window 的写法（官方桌面端的 xQ() 也是先剥掉它
 * 再比对裸 id），所以所有「校验 / 匹配」都看裸 id，只有真正发出去的 body 保留调用方的原字符串。
 */
function bareModelId(id) {
  return String(id ?? '').replace(/\[1m\]$/i, '');
}

function modelFamily(id) {
  const name = bareModelId(id).toLowerCase();
  const known = /^(claude|gpt|deepseek|kimi)-/.exec(name);
  if (known) return known[1];
  const prefix = /^([a-z][a-z0-9]{0,15})[-_.]/.exec(name);
  return prefix ? prefix[1] : 'other';
}

function isModelAllowed(id, cfg) {
  if (typeof id !== 'string' || !id) return false;
  const bare = bareModelId(id);
  if (cfg.constraints.disabled_models?.some((m) => bareModelId(m) === bare)) return false;
  const allow = compileRe(cfg.constraints.model_filter);
  const block = compileRe(cfg.constraints.model_block);
  return (!allow || allow.test(bare)) && (!block || !block.test(bare));
}

function catalogRows(value) {
  // Mirasim has returned data[], models[], items[] and, in older relay builds,
  // a nested result object. Accept all documented shapes but keep each entry's
  // original object so metadata such as owned_by/max_input_tokens survives.
  const containers = [value, value?.result].filter(isPlainObject);
  let rows = Array.isArray(value) ? value : null;
  for (const container of containers) {
    if (rows) break;
    for (const key of ['data', 'models', 'items']) {
      if (Array.isArray(container[key])) { rows = container[key]; break; }
      if (isPlainObject(container[key])) {
        rows = Object.entries(container[key]).map(([id, entry]) =>
          isPlainObject(entry) ? { ...entry, id: entry.id || id } : { id, value: entry });
        break;
      }
    }
  }
  if (!Array.isArray(rows)) throw new Error('Invalid upstream model catalog');
  const out = [];
  const seen = new Set();
  for (const model of rows) {
    const id = typeof model === 'string'
      ? model.trim()
      : isPlainObject(model) && typeof (model.id || model.model_id || model.name || model.model) === 'string'
        ? String(model.id || model.model_id || model.name || model.model).trim() : '';
    if (!id || id.length > 256 || seen.has(id)) continue;
    seen.add(id);
    out.push(typeof model === 'string' ? id : (model.id ? model : { ...model, id }));
  }
  return out;
}

function replaceCatalogRows(value, rows) {
  if (Array.isArray(value)) return rows;
  const target = value?.result && isPlainObject(value.result) ? value.result : value;
  if (!isPlainObject(target)) return rows;
  const out = { ...value };
  const hasRows = (v) => Array.isArray(v) || isPlainObject(v);
  const key = hasRows(target.data) ? 'data' : hasRows(target.models) ? 'models'
    : hasRows(target.items) ? 'items' : 'data';
  if (target === value) out[key] = rows;
  else out.result = { ...target, [key]: rows };
  return out;
}

function sanitizeMessagesRequest(body, cfg, { roster = null } = {}) {
  const notes = [];
  if (typeof body.model !== 'string' || !body.model.trim()) return { body, notes, error: { message: 'model 必须是非空字符串' } };

  // Mirasim 的 context 变体写法（claude-opus-5[1m]）：它只是官方客户端选择 context window
  // 的标记，不是模型 id 的一部分（桌面端自己的 xQ() 也是剥掉再比对裸 id）。所有本地校验都用
  // 裸 id，body.model 保留调用方原字符串，让上游看到客户端真正发的东西。
  const bare = bareModelId(body.model);

  const blockRe = compileRe(cfg.constraints.model_block);
  if (blockRe && blockRe.test(bare)) {
    return {
      body, notes,
      error: {
        message: `模型 ${body.model} 已在本地禁用（model_block 命中，单价偏高）。可用模型见 GET /v1/models；要放行请调整 config 的 constraints.model_block。`,
        type: 'invalid_request_error', code: 'model_blocked',
      },
    };
  }
  if (!isModelAllowed(body.model, cfg)) {
    return { body, notes, error: { message: `模型 ${body.model} 不在 model_filter 允许范围内`, code: 'model_filtered' } };
  }
  if (bare !== body.model) notes.push('model_1m_suffix');
  if (modelFamily(bare) === 'kimi' && cfg.constraints.kimi_default_effort && body.thinking == null && body.output_config == null) {
    body.output_config = { effort: cfg.constraints.kimi_default_effort };
    notes.push('kimi_default_effort');
  }

  // 自适应思考（constraints.adaptive_effort，默认关，未在真实 relay 上验证）：
  // 官方桌面端源码的注释说得很清楚——roster 里 adaptive 的模型必须发 effort 字符串
  // （thinking.type=adaptive + output_config.effort），非 adaptive 的发 token 预算
  // （thinking.type=enabled + budget_tokens），而且这个开关绝不按模型名猜，猜错每轮都 400。
  // 只在开关打开、roster 明确标了 adaptive、档位已知、且调用方没自己带 thinking/output_config
  // 时才合成；任何一条不满足就一个字节都不改。
  const adaptiveRung = cfg.constraints.adaptive_default_effort || '';
  if (cfg.constraints.adaptive_effort && adaptiveRung && roster
      && modelInfo(roster, null, bare)?.adaptive === true
      && body.thinking == null && body.output_config == null) {
    body.thinking = { type: 'adaptive' };
    body.output_config = { effort: adaptiveRung };
    notes.push('adaptive_effort');
  }

  // 顶层显式 null：上游 schema 不接受，未设置的可选字段必须省略而非发 null。
  // Claude Code 2.1.237 就会发 tool_choice: null。
  for (const [k, v] of Object.entries(body)) {
    if (v === null) { delete body[k]; notes.push('null_fields'); }
  }

  // 采样参数：推理模型一个都不下发（等价于其唯一合法值 temperature=1）；
  // 接受的模型也要钳 [0,1]，且 temperature 与 top_p 二选一。
  if (hasSampling(body)) {
    if (!acceptsSampling(body.model, cfg)) {
      delete body.temperature; delete body.top_p; delete body.top_k;
      notes.push('sampling_stripped');
    } else {
      if (body.temperature != null && body.top_p != null) { delete body.top_p; notes.push('top_p_dropped'); }
      if (body.temperature != null) {
        const c = Math.min(Math.max(body.temperature, 0), 1);
        if (c !== body.temperature) { body.temperature = c; notes.push('temp_clamped'); }
      }
      if (body.top_p != null) {
        const c = Math.min(Math.max(body.top_p, 0), 1);
        if (c !== body.top_p) { body.top_p = c; notes.push('top_p_clamped'); }
      }
    }
  }

  // cache_control.scope 就地剥离（Claude Code 2.1+ 客户端会带）
  const hadScope = JSON.stringify(body).includes('"scope"');
  stripCacheScope(body);
  if (hadScope) notes.push('cache_scope_stripped');

  if (Array.isArray(body.messages)) {
    const dropped = dropEmptyTextBlocks(body.messages);
    if (dropped) notes.push(`empty_text_blocks:${dropped}`);
    const { messages, merged } = mergeConsecutiveAssistants(body.messages);
    if (merged) { body.messages = messages; notes.push(`assistant_merged:${merged}`); }
    if (!body.messages.length) {
      return {
        body, notes,
        error: { message: 'messages 清洗后为空：至少需要一条内容非空的 user/assistant 消息', type: 'invalid_request_error' },
      };
    }
    // 推理模型不支持 assistant prefill（messages 以 assistant 结尾），只有 acceptsSampling
    // 白名单里的模型（默认空 = 一个都没有）例外。这条没法静默兜底：丢末条丢信息、
    // 转成 user 改变语义——只能回明确错误。模型名建议见 GET /v1/models（roster.withdrawn
    // 里的 id，例如 claude-haiku-4-5，已经不可用了）。
    if (!acceptsSampling(body.model, cfg) && body.messages.at(-1)?.role === 'assistant') {
      return {
        body, notes,
        error: {
          message: `${body.model} 不支持 assistant prefill（messages 以 assistant 结尾）——推理模型的限制。` +
            '请在末尾补一条 user 消息；本地无法静默改写而不改变语义。',
          type: 'invalid_request_error',
        },
      };
    }
  } else {
    return { body, notes, error: { message: 'messages 必须是数组', type: 'invalid_request_error' } };
  }

  // stop_sequences 不能含纯空白项（"\n"、" " 均 400）；全被滤掉则不下发该字段
  if (Array.isArray(body.stop_sequences)) {
    const seqs = body.stop_sequences.filter((s) => typeof s === 'string' && s.trim() !== '');
    if (seqs.length !== body.stop_sequences.length) {
      if (seqs.length) body.stop_sequences = seqs; else delete body.stop_sequences;
      notes.push('stop_filtered');
    }
  }

  // max_tokens 必填且 >= 1。注意刻意不做 thinking 补偿：Anthropic 原生调用方
  // 本就知道该额度含 thinking token，擅自放大会违背其预期（见 §1.2）。
  if (!Number.isFinite(body.max_tokens) || body.max_tokens < 1) {
    body.max_tokens = cfg.constraints.default_max_tokens;
    notes.push('max_tokens_defaulted');
  }

  return { body: needsCCIdentity(body.model, cfg) ? injectCC(body) : body, notes, error: null };
}

// ---------------------------------------------------------------------------
// 3c. 目标解析：当前该往哪个端口、用哪个 token
// ---------------------------------------------------------------------------

/**
 * 取一个可用的转发目标。
 *
 * ⚠️ 端口和 token 每会话一换（DESIGN.md §A 实验 1），所以**每次请求都要重解析**，
 * 不能在启动时缓存一份长期用。这里做了 2 秒的短缓存，只为削掉突发请求下的重复扫描开销。
 */
const targetCache = { at: 0, value: null };

function resolveTarget(cfg, { preferPid = null, maxAgeMs = 2000, strict = false } = {}) {
  if (cfg.backend === 'relay') return { relay: getRelay(cfg), kind: 'relay' };
  if (cfg.backend === 'space') return { space: getSpaceGateway(cfg), kind: 'space' };
  if (strict && !preferPid) return null;
  if (targetCache.value && Date.now() - targetCache.at < maxAgeMs) {
    // 缓存命中也要过 strict 闸门：保活会话死了缓存还活着的 2 秒内，不能漏到别人的会话上
    if ((!preferPid || targetCache.value.keeperPid === preferPid)
        && (!strict || targetCache.value.is_keepalive)) return targetCache.value;
  }

  let agents = findAgentProcesses({ withSecret: true })
    .filter((a) => a.base_port && a.token);
  if (strict && preferPid) {
    // serve 模式只用保活器自己拉起的会话——绝不能静默蹭用户/别的交互会话：
    // 那会烧错人的额度，还把池流量记进别人的流量记录
    agents = agents.filter((a) => a.ppid === preferPid);
  }
  if (!agents.length) {
    targetCache.value = null;
    targetCache.at = Date.now();
    return null;
  }
  const pick = (preferPid && agents.find((a) => a.ppid === preferPid)) || agents[0];
  const target = {
    port: pick.base_port, basePath: pick.base_path || '', token: pick.token, pid: pick.pid,
    keeperPid: pick.ppid || null,
    token_fp: pick.token_fp, is_keepalive: Boolean(preferPid && pick.ppid === preferPid),
  };
  targetCache.value = target;
  targetCache.at = Date.now();
  return target;
}

function invalidateTarget() {
  targetCache.value = null;
  targetCache.at = 0;
}

// ---------------------------------------------------------------------------
// 3d. 会话保活器（DESIGN.md §12）
// ---------------------------------------------------------------------------

function defaultServerCjs() {
  if (IS_WIN) {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(base, 'Programs', '@mirasimdesktop', 'resources', 'server.cjs');
  }
  // Linux 安装布局待验（DESIGN.md §A 实验 2），先给几个常见候选
  for (const p of [
    '/opt/@mirasimdesktop/resources/server.cjs',
    '/usr/lib/mirasim/resources/server.cjs',
    path.join(os.homedir(), '.local/share/@mirasimdesktop/resources/server.cjs'),
  ]) {
    if (fs.existsSync(p)) return p;
  }
  return '';
}

/**
 * 维持一个永不结束的 agent 会话，让端口与 token 稳定存在。
 *
 * 形态来自实测：`-p --input-format stream-json` 时 claude 读 stdin 直到关闭。
 * 两条铁律：
 *   1. 绝不 stdin.end()  —— 一关会话立刻收尾，端口和 token 随之消失
 *   2. 绝不向 stdin 写入 —— 写了就是一次真实模型调用，要烧额度；空转是 0 成本
 */
class KeepaliveSupervisor {
  constructor(cfg, hooks = {}) {
    this.cfg = cfg;
    this.hooks = hooks;                 // {onUp(target), onDown(reason)}
    this.child = null;
    this.attempt = 0;          // 退避档位，就绪后清零
    this.respawnTotal = 0;     // 累计重启次数，不清零——这个才是运维要看的
    this.authFails = 0;        // 连续上游 401 计数，就绪后清零
    this.stopping = false;
    this.ready = false;
    this.serverCjs = cfg.keepalive.server_cjs || defaultServerCjs();
  }

  start() {
    if (!this.serverCjs || !fs.existsSync(this.serverCjs)) {
      throw new Error(
        `找不到 server.cjs（${this.serverCjs || '未配置'}）。` +
        '请在 config.json 里设置 keepalive.server_cjs 指向 Mirasim 的 resources/server.cjs。'
      );
    }
    this._spawn();
  }

  _spawn() {
    if (this.stopping) return;
    this.ready = false;
    invalidateTarget();

    this.child = spawn(
      process.execPath,
      [this.serverCjs, 'claude', '-p', '--verbose',
        '--input-format', 'stream-json', '--output-format', 'stream-json'],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
    );
    log(`保活会话已拉起 pid=${this.child.pid}（stdin 保持打开且永不写入）`);

    // 子进程的输出只做诊断，不解析——我们从不给它发消息，它也不该有实质输出
    const sink = (s, tag) => {
      s.setEncoding('utf8');
      let buf = '';
      s.on('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (line) log(`  [保活${tag}] ${line.length > 160 ? line.slice(0, 160) + '…' : line}`);
        }
      });
    };
    sink(this.child.stdout, '');
    sink(this.child.stderr, '!');

    const pid = this.child.pid;
    let exited = false;
    const onExit = (code, sig) => {
      if (exited) return;
      exited = true;
      this.child = null;
      if (this.stopping) return;
      this.ready = false;
      invalidateTarget();
      warn(`保活会话意外退出 pid=${pid} code=${code} signal=${sig}`);
      if (this.hooks.onDown) this.hooks.onDown('keepalive_exit');
      this._scheduleRespawn();
    };
    this.child.on('exit', onExit);
    this.child.on('error', (err) => { warn(`保活进程启动失败：${err.code || err.message}`); onExit(null, 'spawn_error'); });
    this.child.stdin.on('error', () => {});

    this._waitReady(pid);
  }

  /** 轮询等新会话把端口和 token 就位，并用 GET /v1/models 自检 */
  _waitReady(pid) {
    const deadline = Date.now() + this.cfg.keepalive.ready_timeout_sec * 1000;
    const tick = async () => {
      if (this.stopping || !this.child || this.child.pid !== pid) return;
      invalidateTarget();
      const t = resolveTarget(this.cfg, { preferPid: pid, maxAgeMs: 0, strict: true });
      if (t && t.is_keepalive) {
        const probe = await probeUpstream(t, '/v1/models', this.cfg);
        if (this.stopping || !this.child || this.child.pid !== pid) return;
        if (probe.status === 200 && probe.modelCount > 0) {
          this.ready = true;
          this.attempt = 0;
          this.authFails = 0;
          log(`保活会话就绪 port=${t.port} token_fp=${t.token_fp} 模型数=${probe.modelCount}`);
          if (this.hooks.onUp) this.hooks.onUp(t);
          return;
        }
      }
      if (Date.now() > deadline) {
        warn(`保活会话 ${this.cfg.keepalive.ready_timeout_sec}s 内未就绪，重启`);
        try { this.child.kill(); } catch { /* 已退 */ }
        return;   // exit 事件会触发 _scheduleRespawn
      }
      setTimeout(tick, 2000);
    };
    setTimeout(tick, 2000);
  }

  /**
   * 转发层打给我：保活会话的凭证被上游 401 了。
   * 进程活着 != 凭证活着——连续达到阈值就杀子进程，走正常重启序列换新凭证。
   * 若上游整体故障，重启也救不了：有退避封顶兜着，无害。
   */
  noteUpstreamAuthFail() {
    if (this.stopping) return;
    this.authFails++;
    const th = this.cfg.keepalive.authfail_respawn_threshold;
    warn(`保活会话上游 401（连续 ${this.authFails}/${th}）`);
    if (this.authFails >= th && this.child) {
      warn('凭证疑似失效，主动重启保活会话');
      this.ready = false;
      this.authFails = 0;
      try { this.child.kill(); } catch { /* 已退 */ }   // exit 事件会触发 _scheduleRespawn
    }
  }

  _scheduleRespawn() {
    const table = this.cfg.keepalive.respawn_backoff_sec;
    const wait = table[Math.min(this.attempt, table.length - 1)];
    this.attempt++;
    this.respawnTotal++;
    log(`${wait}s 后重启保活会话（退避档 ${this.attempt}，累计重启 ${this.respawnTotal} 次）`);
    setTimeout(() => this._spawn(), wait * 1000);
  }

  get pid() { return this.child ? this.child.pid : null; }

  stop() {
    this.stopping = true;
    if (!this.child) return;
    // 这里才允许关 stdin：让会话自然收尾，而不是硬杀
    try { this.child.stdin.end(); } catch { /* 已关 */ }
    const c = this.child;
    setTimeout(() => { try { c.kill(); } catch { /* 已退 */ } }, 3000);
  }
}

// ---------------------------------------------------------------------------
// 3e. 上游请求
// ---------------------------------------------------------------------------

/** 对目标端点发一个简单请求（自检用），返回 {status, modelCount, models} */
async function probeUpstream(target, pathname, cfg) {
  try {
    const timeout = cfg.discovery.probe_timeout_ms * 4;
    if (target.space) {
      const rawModels = await target.space.getCatalog({ timeoutMs: timeout });
      const rows = Array.isArray(rawModels) ? catalogRows(rawModels) : [];
      const models = rows.map((m) => typeof m === 'string' ? m : m.id).filter((id) => isModelAllowed(id, cfg));
      return { status: 200, models, modelCount: models.length, body: JSON.stringify({ object: 'list', data: models.map((id) => ({ id })) }), failure: null };
    }
    const response = await requestUpstream(target, undefined, { method: 'GET', path: pathname,
      headers: { authorization: 'Bearer ' + (target.token || ''), 'anthropic-version': '2023-06-01', accept: 'application/json', 'accept-encoding': 'identity' },
      signal: AbortSignal.timeout(timeout), headersTimeout: timeout, idleTimeout: timeout });
    const body = await readStreamText(response);
    const models = response.statusCode === 200 ? catalogRows(JSON.parse(body))
      .map((m) => typeof m === 'string' ? m : m.id).filter((id) => isModelAllowed(id, cfg)) : [];
    // Classify a refusal so callers can distinguish "the account's shared pool is
    // spent for the next hour" from a real outage. Both fail the probe, but they
    // must not be reported (or retried) the same way.
    const failure = response.statusCode === 200 ? null : classifyUpstreamFailure(response.statusCode, response.headers, body);
    if (target.relay) {
      target.relay.ready = response.statusCode === 200 && models.length > 0;
      target.relay.probe = { at: new Date().toISOString(), status: response.statusCode, ...(failure || { kind: 'ok' }) };
    }
    return { status: response.statusCode, models, modelCount: models.length, body, failure };
  } catch (err) {
    if (target.relay) { target.relay.ready = false; target.relay.probe = { at: new Date().toISOString(), status: 0, kind: 'error' }; }
    return { status: 0, models: [], modelCount: 0, error: err.message };
  }
}

/**
 * Relay refusals worth naming (observed 2026-10-24):
 *   429 credit_exhausted_shared — the account's shared pool is spent;
 *       retry-after 3600, x-mirasim-error mirasim-router:quota_exhausted,
 *       x-router-failure "quota; scope=account", x-should-retry false.
 * The body is Chinese+English prose, so only the machine fields are matched.
 */
function classifyUpstreamFailure(status, headers = {}, body = '') {
  const noticed = String(headers['x-mirasim-error'] || '');
  const scope = String(headers['x-router-failure'] || '');
  const retryAfter = String(headers['retry-after'] || '');
  const retry = /^\d+$/.test(retryAfter) ? Number(retryAfter)
    : Number.isFinite(Date.parse(retryAfter)) ? Math.max(0, Math.round((Date.parse(retryAfter) - Date.now()) / 1000)) : null;
  const text = typeof body === 'string' ? body.slice(0, 4096) : '';
  let kind = 'error';
  if (status === 429 || status === 529) {
    kind = /quota_exhausted|credit_exhausted/i.test(noticed + text) ? 'quota' : 'rate_limit';
  } else if ([401, 403].includes(status)) kind = 'auth';
  else if (status >= 500) kind = 'server';
  const detail = /credit_exhausted_shared/.test(text) ? 'credit_exhausted_shared'
    : /shared_quota_unavailable/.test(text) ? 'shared_quota_unavailable'
    : /rate_limited/.test(text) ? 'rate_limited' : null;
  return { kind, status, detail, retry_after_sec: retry, error_code: noticed || null, scope: scope || null,
    should_retry: String(headers['x-should-retry'] || '') === 'true' ? true
      : String(headers['x-should-retry'] || '') === 'false' ? false : null };
}

const ROSTER_TTL_MS = 10 * 60 * 1000;

/**
 * Mirasim space credit routes, or null when the path is not one of them.
 *
 *   GET /v2/machines                        → every node this account can see
 *   GET /v2/machines/member-seats           → the spaces/machines with seats
 *   GET /v2/machines/<nodeId>/credit        → that node's credit ledger
 *
 * These are NOT part of /v1 and do not take the signed/sealed headers; the relay
 * authenticates them with the access token alone. Only node ids the API itself
 * emits are accepted, so the bridge cannot be used as an arbitrary-path proxy.
 */
const SPACE_CREDIT_ROUTES = ['/v2/machines', '/v2/machines/member-seats', '/v2/machines/seats'];
function spaceCreditPath(wirePath) {
  if (SPACE_CREDIT_ROUTES.includes(wirePath)) return { kind: wirePath === '/v2/machines' ? 'machines' : 'seats' };
  const m = wirePath.match(/^\/v2\/machines\/([^/]+)\/credit$/);
  if (!m || !isNodeId(m[1])) return null;   // encoded traversal must not become a proxy path
  return { kind: 'credit', nodeId: m[1] };
}

// Space credit changes only when someone funds or spends a pool; a short cache keeps
// a polling caller from hammering the relay, which is the same reason /v1/limits is
// sampled rather than asked per request.
const SPACE_CREDIT_TTL_MS = 60 * 1000;

/** Upstream space-credit GET. Returns { status, body } and never throws on a refusal. */
async function fetchSpaceCredit(cfg, pathname, { timeoutMs = 15000 } = {}) {
  if (!usesRelayApi(cfg)) throw Error('space credit 需要 backend=relay 或 space');
  const response = await getRelay(cfg).request({ path: pathname, signal: AbortSignal.timeout(timeoutMs) });
  const raw = await readStreamText(response);
  return { status: response.statusCode, body: raw, headers: response.headers };
}

/**
 * Choose which pool pays for one node.
 *
 *   mode    — "space" runs the space's shared pool; "personal" always bills the user.
 *   prefer  — which pool to fall back to when the other cannot pay.
 *
 * Mirasim models these as two separate PUTs (`.../mode`, `.../prefer`), so switching
 * to a funded space means setting mode=space. Both are money-adjacent, so the bridge
 * forwards them only when the console asks explicitly; nothing calls them on a timer.
 */
const SPACE_POOLS = new Set(['space', 'personal']);
async function setSpacePool(cfg, nodeId, { mode, prefer }, { timeoutMs = 15000 } = {}) {
  if (!usesRelayApi(cfg)) throw Error('space credit 需要 backend=relay 或 space');
  if (!isNodeId(nodeId)) throw Error('节点 ID 无效');
  if (mode !== undefined && !SPACE_POOLS.has(mode)) throw Error('mode 只能是 space 或 personal');
  if (prefer !== undefined && !SPACE_POOLS.has(prefer)) throw Error('prefer 只能是 space 或 personal');
  if (mode === undefined && prefer === undefined) throw Error('需要 mode 或 prefer');
  const out = {};
  for (const [field, value] of [['mode', mode], ['prefer', prefer]]) {
    if (value === undefined) continue;
    const payload = Buffer.from(JSON.stringify({ [field]: value }));
    const response = await getRelay(cfg).request({
      path: `/v2/machines/${nodeId}/credit/${field}`, method: 'PUT', body: payload,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const raw = await readStreamText(response);
    if (response.statusCode !== 200 && response.statusCode !== 204) {
      throw Error(`切换 ${field} 失败（HTTP ${response.statusCode}）`);
    }
    out[field] = value;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Space management: delete a space, hand it to another member.
// Same calls as the official client (server-main 0.0.850), access token only.
// ---------------------------------------------------------------------------

const SPACE_REFUSALS = {
  owner_role_required: '只有空间所有者能这样做',
  cannot_change_owner: '空间所有者不能被更改',
  cannot_remove_owner: '空间所有者不能被移除',
  already_owner: '对方已经是所有者',
  not_a_collaborator: '对方不是这个空间的成员',
  'no such access row': '对方不是这个空间的成员',
  not_org_member: '对方不在这个组织里',
  unknown_transfer: '没有待处理的转让',
  no_such_transfer: '没有待处理的转让',
  transfer_failed: '转让失败',
  space_closed: '空间已关闭',
  no_such_space: '找不到这个空间，可能已经删除',
  machine_disabled: '这个空间已被管理员停用',
};
function spaceRefusal(status, body) {
  const code = isPlainObject(body) && typeof body.error === 'string' ? body.error
    : isPlainObject(body?.error) && typeof body.error.code === 'string' ? body.error.code : '';
  const text = SPACE_REFUSALS[code] || (status === 404 ? '空间不存在或接口不可用' : status === 403 ? '没有权限' : '');
  return `${text || '上游拒绝'}（HTTP ${status}${code ? ` ${code}` : ''}）`;
}

async function spaceCall(cfg, method, pathname, payload, { timeoutMs = 15000 } = {}) {
  if (!usesRelayApi(cfg)) throw Error('空间管理需要 backend=relay 或 space');
  const body = payload === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(payload));
  const response = await getRelay(cfg).request({ path: pathname, method, body, signal: AbortSignal.timeout(timeoutMs) });
  const raw = await readStreamText(response);
  let parsed = null;
  try { parsed = raw ? JSON.parse(raw) : null; } catch { /* non-JSON refusal */ }
  return { status: response.statusCode, body: parsed };
}

const SPACE_USER_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** Members of one space plus any pending owner transfer. GET /v2/machines/<node>/access. */
async function fetchSpaceMembers(cfg, nodeId) {
  if (!isNodeId(nodeId)) throw Error('节点 ID 无效');
  const r = await spaceCall(cfg, 'GET', `/v2/machines/${nodeId}/access`);
  if (r.status !== 200 || !isPlainObject(r.body)) throw Error(`读取成员失败：${spaceRefusal(r.status, r.body)}`);
  const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : null);
  const rows = Array.isArray(r.body.access) ? r.body.access : Array.isArray(r.body.members) ? r.body.members : [];
  const members = rows.filter(isPlainObject).map((m) => ({
    user_id: str(m.userId ?? m.user_id, 128), name: str(m.name, 128), email: str(m.email, 256), role: str(m.role, 32),
  })).filter((m) => m.user_id && SPACE_USER_ID.test(m.user_id));
  const t = isPlainObject(r.body.ownerTransfer) ? r.body.ownerTransfer : null;
  return {
    node_id: nodeId,
    is_owner: r.body.isOwner === true,
    my_role: str(r.body.myRole, 32),
    members,
    owner_transfer: t && typeof t.toUserId === 'string' ? {
      to_user_id: t.toUserId.slice(0, 128), to_email: str(t.toEmail, 256), from_user_id: str(t.fromUserId, 128),
      created_at: typeof t.createdAt === 'string' ? t.createdAt : Number.isFinite(t.createdAt) ? new Date(t.createdAt).toISOString() : null,
    } : null,
  };
}

/**
 * Delete a space. Irreversible: members and the space balance go with it, and for a
 * cloud space ("managed") the host and its workspaces, sessions and files too.
 * Cloud spaces are released through /allocation, a computer's space through /space —
 * the same split the official client makes.
 */
async function deleteSpace(cfg, nodeId, kind) {
  if (!isNodeId(nodeId)) throw Error('节点 ID 无效');
  const route = kind === 'managed' ? 'allocation' : 'space';
  const r = await spaceCall(cfg, 'DELETE', `/v2/machines/${nodeId}/${route}`);
  if (![200, 204].includes(r.status)) throw Error(`删除失败：${spaceRefusal(r.status, r.body)}`);
  return { node_id: nodeId, deleted: true, via: route };
}

/**
 * Owner transfer. The owner offers (start) or withdraws (cancel); the recipient
 * answers (accept / decline). Nothing changes until the recipient accepts.
 */
async function spaceOwnerTransfer(cfg, nodeId, action, toUserId) {
  if (!isNodeId(nodeId)) throw Error('节点 ID 无效');
  const base = `/v2/machines/${nodeId}/owner-transfer`;
  let r;
  if (action === 'start') {
    if (typeof toUserId !== 'string' || !SPACE_USER_ID.test(toUserId)) throw Error('接收人 ID 无效');
    r = await spaceCall(cfg, 'POST', base, { toUserId });
  } else if (action === 'cancel') r = await spaceCall(cfg, 'DELETE', base);
  else if (action === 'accept' || action === 'decline') r = await spaceCall(cfg, 'POST', `${base}/${action}`);
  else throw Error('action 只能是 start / cancel / accept / decline');
  if (![200, 201, 204].includes(r.status)) throw Error(`转让操作失败：${spaceRefusal(r.status, r.body)}`);
  return { node_id: nodeId, action, done: true };
}

/**
 * /v1/model-roster is the relay's own routing table. It keeps answering 200 with
 * the credential while /v1/models is refused for exhausted shared quota, so it is
 * both a fallback model list and proof that reachability is fine.
 */
async function fetchRoster(cfg, ctx = {}, { force = false, timeoutMs = 15000 } = {}) {
  if (!usesRelayApi(cfg)) return null;
  const cachedAt = Date.parse(ctx.roster?.fetched_at || '');
  if (!force && ctx.roster && Number.isFinite(cachedAt) && Date.now() - cachedAt < ROSTER_TTL_MS) return ctx.roster;
  try {
    const response = await getRelay(cfg).request({ path: '/v1/model-roster', signal: AbortSignal.timeout(timeoutMs) });
    const raw = await readStreamText(response);
    if (response.statusCode !== 200) throw Error(`model-roster HTTP ${response.statusCode}`);
    ctx.roster = summarizeRoster(JSON.parse(raw));
    ctx.roster_error = null;
    return ctx.roster;
  } catch (err) {
    ctx.roster_error = err.message;
    return ctx.roster || null;
  }
}

// ---------------------------------------------------------------------------
// 3g. sub2api 管理客户端（DESIGN.md §2）
// ---------------------------------------------------------------------------

/**
 * sub2api 响应包络是 {code, message, data}，code 非 0 即错误。
 * 认证优先用管理 Key（x-api-key），JWT 作备用通道。
 */
async function sub2apiRequest(cfg, method, apiPath, body = null) {
    const base = String(cfg.sub2api.base_url || '').replace(/\/+$/, '');
    if (!base) throw new Error('sub2api.base_url 未配置');
    const url = new URL(base + apiPath);
    const payload = body ? Buffer.from(JSON.stringify(body)) : null;

    const headers = { accept: 'application/json' };
    if (cfg.sub2api.admin_api_key) headers['x-api-key'] = cfg.sub2api.admin_api_key;
    else if (cfg.sub2api.jwt) headers.authorization = 'Bearer ' + cfg.sub2api.jwt;
    if (payload) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = payload.length;
    }

    const res = await httpRequest(url, { method, headers, body: payload, headersTimeout: 30000, idleTimeout: 30000, totalTimeout: 30000 });
    const raw = await readStreamText(res);
    let json;
    try { json = JSON.parse(raw); } catch { throw new Error(`${method} ${apiPath} HTTP ${res.statusCode}: invalid JSON`); }
    if (!isPlainObject(json) || res.statusCode < 200 || res.statusCode >= 300 || json.code !== 0) {
      const msg = typeof json?.message === 'string' ? json.message.replace(/\s+/g, ' ').trim().slice(0, 160) : '';
      throw new Error(`${method} ${apiPath} HTTP ${res.statusCode} code=${json?.code ?? '?'}${msg ? ` (${msg})` : ''}`);
    }
    return json.data;
}

const s2 = {
  listGroups: (cfg) => sub2apiRequest(cfg, 'GET', '/api/v1/admin/groups/all'),

  /** 按 name 精确查重（search 是模糊匹配，必须客户端再过滤一次） */
  async findAccountByName(cfg, name, platform = 'anthropic') {
    const found = [];
    for (let page = 1; page <= 100; page++) {
      const q = `?search=${encodeURIComponent(name)}&platform=${encodeURIComponent(platform)}&page_size=100&page=${page}`;
      const data = await sub2apiRequest(cfg, 'GET', '/api/v1/admin/accounts' + q);
      if (!Array.isArray(data?.items)) throw new Error('sub2api account list has invalid shape');
      found.push(...data.items.filter((a) => a.name === name && (!a.platform || a.platform === platform)));
      if (found.length > 1) throw new Error('sub2api 存在多个同名账号，请先改为唯一账号名');
      const total = Number(data.total ?? data.pagination?.total);
      if (data.items.length === 0 || (Number.isFinite(total) ? page * 100 >= total : data.items.length < 100)) return found[0] || null;
    }
    throw new Error('sub2api account search exceeded pagination limit');
  },

  createAccount: (cfg, body) => sub2apiRequest(cfg, 'POST', '/api/v1/admin/accounts', body),
  updateAccount: (cfg, id, body) => sub2apiRequest(cfg, 'PUT', `/api/v1/admin/accounts/${id}`, body),
  getAccount: (cfg, id) => sub2apiRequest(cfg, 'GET', `/api/v1/admin/accounts/${id}`),
  syncModels: (cfg, id) => sub2apiRequest(cfg, 'POST', `/api/v1/admin/accounts/${id}/models/sync-upstream`),
  listModels: (cfg, id) => sub2apiRequest(cfg, 'GET', `/api/v1/admin/accounts/${id}/models`),
  setSchedulable: (cfg, id, on) =>
    sub2apiRequest(cfg, 'POST', `/api/v1/admin/accounts/${id}/schedulable`, { schedulable: on }),
  clearTempUnschedulable: (cfg, id) =>
    sub2apiRequest(cfg, 'DELETE', `/api/v1/admin/accounts/${id}/temp-unschedulable`),
  getTempUnschedulable: (cfg, id) =>
    sub2apiRequest(cfg, 'GET', `/api/v1/admin/accounts/${id}/temp-unschedulable`),
  clearError: (cfg, id) => sub2apiRequest(cfg, 'POST', `/api/v1/admin/accounts/${id}/clear-error`),
  clearRateLimit: (cfg, id) => sub2apiRequest(cfg, 'POST', `/api/v1/admin/accounts/${id}/clear-rate-limit`),
};

/** sub2api sync-upstream returns a catalog; model_mapping needs a separate PUT.
 * GET /accounts/:id/models falls back to platform defaults when mapping is empty,
 * so a nonempty response there is NOT proof that live models were saved.
 */
async function syncAccountModels(cfg, id, { beforeWrite = async () => {}, account: managed = mainAccount(cfg) } = {}) {
  const catalog = await s2.syncModels(cfg, id);
  const models = [...new Set(catalogRows(catalog).map((m) => typeof m === 'string' ? m : m.id)
    .filter((model) => isModelAllowed(model, cfg) && (!managed.family || String(model).startsWith(managed.family))))].sort();
  if (!models.length) throw new Error('上游模型目录为空或没有允许的模型，不恢复调度');
  const account = await s2.getAccount(cfg, id);
  if (account?.platform !== managed.platform || account?.type !== 'apikey' || account?.name !== managed.name) {
    throw new Error('模型同步目标与受管账号不一致，拒绝修改');
  }
  const mapping = Object.fromEntries(models.map((model) => [model, model]));
  const previous = account.credentials?.model_mapping;
  const matches = (value) => isPlainObject(value) && Object.keys(value).length === models.length
    && models.every((model) => value[model] === model);
  const changed = !matches(previous);
  if (changed) {
    if (await beforeWrite() === false) throw new Error('无法暂停账号，未更新模型映射');
    // Preserve non-secret credential fields too: sub2api replaces these as a
    // whole object while separately retaining omitted sensitive fields.
    await s2.updateAccount(cfg, id, { credentials: { ...(account.credentials || {}), model_mapping: mapping } });
    const stored = await s2.getAccount(cfg, id);
    if (!matches(stored?.credentials?.model_mapping)) throw new Error('模型映射未成功保存，账号不能恢复调度');
    // For OpenAI/Codex accounts, re-trigger sync-upstream after writing model_mapping
    // so sub2api refreshes extra.upstream_model_metadata for the newly mapped models.
    if (managed.platform === 'openai') {
      await s2.syncModels(cfg, id).catch(() => {});
    }
  }
  const result = await s2.listModels(cfg, id);
  const rows = Array.isArray(result) ? result : result?.items;
  if (!Array.isArray(rows)) throw new Error('模型映射回读格式错误');
  const saved = [...new Set(rows.map((m) => typeof m === 'string' ? m : m?.model_id || m?.id))].sort();
  if (managed.platform === 'openai' && managed.family) {
    // sub2api's OpenAI GET /accounts/:id/models prefers FetchOpenAIAccountModels (full live
    // /v1/models catalog) over credentials.model_mapping. The exact mapping was already
    // verified via getAccount() above, so verify every mapped model is present in readback.
    const savedSet = new Set(saved);
    if (models.some((model) => !savedSet.has(model))) {
      throw new Error('保存后的模型目录与上游不一致，账号不能恢复调度');
    }
  } else if (saved.length !== models.length || saved.some((model, i) => model !== models[i])) {
    throw new Error('保存后的模型目录与上游不一致，账号不能恢复调度');
  }
  return { models, changed };
}

async function refreshSpaceCredit(cfg, ctx, { force = false } = {}) {
  if (!usesRelayApi(cfg) || !cfg.quota.enabled || ctx.shuttingDown) return ctx.spaceCredit;
  if (getRelay(cfg).needsReauth?.()) return ctx.spaceCredit;
  if (ctx.spaceCreditFlight) return ctx.spaceCreditFlight;
  if (!force && Date.now() < (ctx.nextSpaceCreditAt || 0)) return ctx.spaceCredit;
  ctx.nextSpaceCreditAt = Date.now() + effectiveInterval(cfg, 'quota') * 1000;
  ctx.spaceCreditFlight = (async () => {
    try {
      const seats = await fetchSpaceCredit(cfg, '/v2/machines/member-seats', { timeoutMs: 15000 });
      if (seats.status !== 200) throw Error(`member-seats HTTP ${seats.status}`);
      const nodes = summarizeNodes(JSON.parse(seats.body)).slice(0, 16);
      const credits = await Promise.all(nodes.map(async (s) => {
        try {
          const r = await fetchSpaceCredit(cfg, '/v2/machines/' + s.node_id + '/credit', { timeoutMs: 15000 });
          if (r.status !== 200) return { node_id: s.node_id, balance: null, error: `HTTP ${r.status}` };
          return summarizeCredit(JSON.parse(r.body));
        } catch (err) {
          return { node_id: s.node_id, balance: null, error: err.message };
        }
      }));
      const byNode = new Map(credits.map((c) => [c.node_id, c]));
      const rows = nodes.map((s) => ({ ...s, credit: byNode.get(s.node_id) || null }));
      ctx.spaceCredit = summarizeSpaceLedger(rows);
    } catch {
      ctx.spaceCredit = { ...(ctx.spaceCredit || {}), available: Boolean(ctx.spaceCredit?.available), stale: true, error: '空间额度查询失败' };
    }
    return ctx.spaceCredit;
  })();
  try { return await ctx.spaceCreditFlight; } finally { ctx.spaceCreditFlight = null; }
}

async function refreshQuota(cfg, ctx, { force = false } = {}) {
  if (!usesRelayApi(cfg) || !cfg.quota.enabled || ctx.shuttingDown) return;
  if (getRelay(cfg).needsReauth?.()) return ctx.quota;
  if (!force && Date.now() < (ctx.nextQuotaAt || 0)) return;
  ctx.nextQuotaAt = Date.now() + effectiveInterval(cfg, 'quota') * 1000;
  let snapshot;
  try {
    const res = await getRelay(cfg).request({ path: '/v1/limits', signal: AbortSignal.timeout(15000) });
    const raw = await readStreamText(res);
    if (res.statusCode !== 200) throw Error(`limits HTTP ${res.statusCode}`);
    snapshot = summarizeLimits(JSON.parse(raw));
    ctx.quota = { ...snapshot, stale: false };
  } catch {
    ctx.quota = { ...(ctx.quota || {}), stale: true, error: '额度查询失败，历史值可能过期' };
  }
  if (cfg.quota.sync_notes && ctx.sm && !ctx.shuttingDown) {
    const a = await s2.getAccount(cfg, ctx.sm.accountId);
    if (a?.name !== cfg.sub2api.account_name || a?.platform !== 'anthropic' || a?.type !== 'apikey') throw Error('额度同步账号不匹配');
    const notes = mergeQuotaNote(a.notes, quotaNote(snapshot || ctx.quota, {
      stale: ctx.quota.stale,
      membership: ctx.membership,
      spaceCredit: ctx.spaceCredit,
    }));
    if (notes !== a.notes && !ctx.shuttingDown) await s2.updateAccount(cfg, a.id, { notes });
  }
  return ctx.quota;
}

async function refreshMembership(cfg, ctx, { force = false } = {}) {
  if (!usesRelayApi(cfg) || !cfg.membership.enabled || ctx.shuttingDown) return ctx.membership;
  if (getRelay(cfg).needsReauth?.()) return ctx.membership;
  if (ctx.membershipFlight) return ctx.membershipFlight;
  if (!force && Date.now() < (ctx.nextMembershipAt || 0)) return ctx.membership;
  ctx.nextMembershipAt = Date.now() + effectiveInterval(cfg, 'membership') * 1000;
  ctx.membershipFlight = (async () => {
    try { ctx.membership = summarizeMembership(await getRelay(cfg).profile({ signal: AbortSignal.timeout(15000) })); }
    catch { ctx.membership = { ...(ctx.membership || {}), available: Boolean(ctx.membership?.available), stale: true, error: '账号方案查询失败' }; }
    return ctx.membership;
  })();
  try { return await ctx.membershipFlight; } finally { ctx.membershipFlight = null; }
}

async function runWindowKeeper(cfg, ctx) {
  if (ctx.hub?.all().some((a) => a.ctx !== ctx && a.cfg.window_keeper.enabled && a.ctx.membership?.account_ref
    && a.ctx.membership.account_ref === ctx.membership?.account_ref)) {
    ctx.windowKeeperStatus = { reason: 'duplicate_identity' }; return ctx.windowKeeperStatus;
  }
  return windowKeeper.tick(cfg, ctx, {
    quota: async () => {
      const res = await getRelay(cfg).request({ path: '/v1/limits', signal: AbortSignal.timeout(15000) });
      const raw = await readStreamText(res);
      if (res.statusCode !== 200) throw Error('quota_unavailable');
      ctx.quota = { ...summarizeLimits(JSON.parse(raw)), stale: false }; return ctx.quota;
    },
    modelAllowed: async (model) => isModelAllowed(model, cfg) && (await getDiagnosticCatalog(diagnosticTarget(cfg))).includes(model),
    send: async (model) => {
      const response = await diagnosticRequest(diagnosticTarget(cfg), '/v1/messages', {
        model, max_tokens: 16, stream: true, messages: [{ role: 'user', content: 'hi' }],
      }, { timeoutMs: 30000 });
      const result = summarizeModelResponse(response);
      return { ok: result.ok, status: result.status };
    },
  });
}

/** 注册时用的 base_url：拓扑 B 填 public_base_url，否则指向本机固定端口 */
/** 桥接器管理的 sub2api 账号。main 走 anthropic/Messages；codex 走 openai/Responses，只放 GPT。 */
function managedAccounts(cfg) {
  const list = [{ key: 'main', name: cfg.sub2api.account_name, groupIds: cfg.sub2api.group_ids || [], platform: 'anthropic', family: null, stateKey: null }];
  const o = cfg.sub2api.openai_account || {};
  if (o.enabled && usesRelayApi(cfg)) {
    list.push({ key: 'codex', name: o.account_name || `${cfg.sub2api.account_name}-codex`, groupIds: o.group_ids || [], platform: 'openai', family: 'gpt-', stateKey: 'codex' });
  }
  return list;
}
const mainAccount = (cfg) => managedAccounts(cfg)[0];

function bridgeBaseUrl(cfg) {
  const pub = String(cfg.sub2api.public_base_url || '').trim();
  if (pub) return pub.replace(/\/+$/, '');
  return `http://127.0.0.1:${cfg.listen.port}`;   // 无 /v1、无尾斜杠（§2.5）
}

// ---------------------------------------------------------------------------
// 3g2. 多账号托管（0.8.0）：一个 bridge、一个 base_url，按 sub2api 出示的密钥区分 Mira 账号
//
// 每个账号是一对 (cfg, ctx)：cfg 决定凭证文件、sub2api 账号名/分组、并发与模型策略，
// ctx 保存计数、在途、退避、额度和调度状态机。转发层/健康循环/额度同步都只认这一对，
// 所以 main 与托管 profile 走完全相同的代码路径，区别只在入站密钥匹配到哪个账号。
// ---------------------------------------------------------------------------

function newAccountCtx(key) {
  return {
    key,
    keepalive: null,
    codex: { sm: null, reachable: false },
    sm: null,
    reachable: false,
    hold: false,                // 网页手动暂停：健康循环不会把它恢复进池
    inflight: 0,
    kimiInflight: 0,
    counters: {
      total: 0, ok: 0, err: 0, rejected: 0, injected: 0,
      sampling_retried: 0,
      cc_retried: 0,            // 兼容历史计数；不会为非 Claude 模型重试注入身份
      fallback: 0,              // relay 用其他模型顶替本轮的次数（响应 model 与请求不同）
      models_filtered: 0,       // /v1/models 响应里被白名单/黑名单滤掉的模型数
      sanitized: {},            // 约束清洗动作计数，键见 sanitizeMessagesRequest 的 notes
    },
    backoffUntil: 0,
    startedAt: Date.now(),
  };
}

/** 每分钟一桶的请求历史（最近 120 分钟）——网页“请求趋势”用 */
function bumpHistory(ctx, field, n = 1) {
  const minute = Math.floor(Date.now() / 60000) * 60000;
  if (!ctx.history) ctx.history = [];
  let bucket = ctx.history[ctx.history.length - 1];
  if (!bucket || bucket.t !== minute) {
    bucket = { t: minute, ok: 0, err: 0, fallback: 0 };
    ctx.history.push(bucket);
    if (ctx.history.length > 120) ctx.history.splice(0, ctx.history.length - 120);
  }
  bucket[field] = (bucket[field] || 0) + n;
}

/** 按模型保留最近 40 个延迟样本（首字节 / 总耗时 / 成功与否），最多 200 个模型 */
function recordLatency(ctx, model, sample) {
  if (!model) return;
  if (!ctx.latency) ctx.latency = new Map();
  const key = String(model).slice(0, 160);
  if (!ctx.latency.has(key)) { if (ctx.latency.size >= 200) return; ctx.latency.set(key, []); }
  const list = ctx.latency.get(key);
  list.push(sample);
  if (list.length > 40) list.splice(0, list.length - 40);
}
function percentile(values, p) {
  const s = values.filter(Number.isFinite).sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor(p * (s.length - 1)))] : null;
}
function latencySummary(ctx) {
  const out = {};
  for (const [model, list] of ctx.latency || []) {
    const ok = list.filter((x) => x.ok);
    out[model] = {
      count: list.length, ok: ok.length,
      ttfb_p50_ms: percentile(ok.map((x) => x.ttfb), 0.5),
      total_p50_ms: percentile(ok.map((x) => x.total), 0.5),
      total_p95_ms: percentile(ok.map((x) => x.total), 0.95),
      last_at: new Date(list[list.length - 1].at).toISOString(), last_ok: list[list.length - 1].ok,
    };
  }
  return out;
}

function configRoot(cfg) {
  return path.dirname(path.resolve(cfg._config_path || path.join(__dirname, 'config.json')));
}

/**
 * 读取 profiles/<name>/config.json 并叠加 main 的“共享部分”：监听地址、sub2api 管理连接、
 * 对外 base_url。profile 自己保留：凭证文件、bridge_secret、sub2api 账号名/分组/并发、模型策略。
 */
function loadHostedAccount(mainCfg, name) {
  const { profileDirectory } = require('./lib/login');
  const dir = profileDirectory(configRoot(mainCfg), name);
  const cfgFile = path.join(dir, 'config.json');
  let raw;
  try { raw = JSON.parse(fs.readFileSync(cfgFile, 'utf8').replace(/^\uFEFF/, '')); }
  catch { throw new Error(`profile ${name} 的 config.json 缺失或不是有效 JSON`); }
  if (!isPlainObject(raw)) throw new Error(`profile ${name} 的配置必须是对象`);
  const cfg = deepMerge(deepMerge({}, DEFAULT_CONFIG), raw);
  cfg._config_path = cfgFile;
  cfg.backend = 'relay';
  cfg.keepalive.enabled = false;
  cfg.accounts = { hosted: [] };
  cfg.listen = { ...mainCfg.listen };
  cfg.sub2api.base_url = mainCfg.sub2api.base_url;
  cfg.sub2api.admin_api_key = mainCfg.sub2api.admin_api_key;
  if (mainCfg.sub2api.jwt) cfg.sub2api.jwt = mainCfg.sub2api.jwt;
  cfg.sub2api.public_base_url = mainCfg.sub2api.public_base_url;
  validateConfig(cfg);
  if (!cfg.bridge_secret.trim()) throw new Error(`profile ${name} 没有 bridge_secret`);
  if (!fs.existsSync(relaySettingPath(cfg))) throw new Error(`profile ${name} 尚未保存凭证（setting.json）`);
  if (cfg.sub2api.account_name === mainCfg.sub2api.account_name) throw new Error(`profile ${name} 的 sub2api 账号名与主账号相同`);
  return { key: name, cfg, ctx: newAccountCtx(name) };
}

class AccountHub {
  constructor(mainCfg, mainCtx) {
    this.mainCfg = mainCfg;
    this.mainCtx = mainCtx;
    mainCtx.key = 'main';
    mainCtx.hub = this;
    this.accounts = new Map([['main', { key: 'main', cfg: mainCfg, ctx: mainCtx }]]);
  }
  all() { return [...this.accounts.values()]; }
  get(key) { return this.accounts.get(key) || null; }
  get main() { return this.accounts.get('main'); }
  inflight() { return this.all().reduce((n, a) => n + a.ctx.inflight, 0); }
  /** 入站密钥 → 账号；逐个定长比较，账号数很小 */
  find(presented) {
    if (!presented) return null;
    for (const a of this.all()) if (secretMatches(presented, a.cfg.bridge_secret)) return a;
    return null;
  }
  add(name) {
    if (this.accounts.has(name)) throw new Error(`账号 ${name} 已在托管中`);
    const acct = loadHostedAccount(this.mainCfg, name);
    for (const other of this.all()) {
      if (secretMatches(acct.cfg.bridge_secret, other.cfg.bridge_secret)) throw new Error(`profile ${name} 的 bridge_secret 与 ${other.key} 重复，无法区分`);
      if (acct.cfg.sub2api.account_name === other.cfg.sub2api.account_name) throw new Error(`profile ${name} 的 sub2api 账号名与 ${other.key} 重复`);
    }
    const main = this.mainCtx;
    Object.defineProperty(acct.ctx, 'shuttingDown', { get: () => Boolean(main.shuttingDown), enumerable: false });
    acct.ctx.hub = this;
    this.accounts.set(name, acct);
    return acct;
  }
  remove(name) {
    if (name === 'main') throw new Error('不能移除主账号');
    const acct = this.accounts.get(name);
    if (!acct) return null;
    this.accounts.delete(name);
    return acct;
  }
}

/** 一个账号的运行摘要（/__status、网页后台共用；不含密钥、不含凭证） */
function accountSummary(acct) {
  const { cfg, ctx } = acct;
  let relay = null;
  if (cfg.backend === 'relay') { try { relay = getRelay(cfg); } catch { /* 凭证暂不可读：只影响 ready 显示 */ } }
  return {
    key: acct.key,
    account_name: cfg.sub2api.account_name,
    group_ids: cfg.sub2api.group_ids,
    max_concurrency: cfg.forward.max_concurrency,
    kimi_max_concurrency: cfg.forward.kimi_max_concurrency,
    // What the gate actually enforces, so the console cannot claim 2 while local_only pins it to 1.
    effective_concurrency: effectiveConcurrency(cfg),
    local_only: Boolean(cfg.local_only?.enabled),
    model_fallback: cfg.constraints.model_fallback,
    disabled_models: cfg.constraints.disabled_models,
    relay: relay ? { ready: relay.ready, probe: relay.probe || null } : undefined,
    // A dead refresh token needs a fresh sign-in; nothing else will fix it. The
    // console shows this as "需要重新登录" on the account row.
    needs_reauth: relay && typeof relay.needsReauth === 'function' ? Boolean(relay.needsReauth()) : false,
    reauth_reason: relay && typeof relay.needsReauth === 'function' ? (relay.needsReauth()?.reason || null) : null,
    roster: ctx.roster ? { fetched_at: ctx.roster.fetched_at, version: ctx.roster.version, served: ctx.roster.served.length,
      withdrawn: ctx.roster.withdrawn.length, cli_min_versions: ctx.roster.cli_min_versions } : null,
    roster_error: ctx.roster_error || null,
    last_probe_failure: ctx.lastProbeFailure || null,
    probe_cooldown_sec_left: Math.max(0, Math.ceil(((ctx.probeCooldownUntil || 0) - Date.now()) / 1000)),
    quota: ctx.quota || { available: false, stale: true },
    space_credit: ctx.spaceCredit || { available: false, stale: true },
    membership: ctx.membership || { available: false, stale: true },
    sub2api: {
      managed: Boolean(ctx.sm),
      reachable: Boolean(ctx.reachable),
      schedulable: ctx.sm ? ctx.sm.desired : 'unmanaged',
      account_id: ctx.sm?.accountId || null,
    },
    sub2api_codex: ctx.codex?.sm ? { managed: true, reachable: Boolean(ctx.codex.reachable), schedulable: ctx.codex.sm.desired, account_id: ctx.codex.sm.accountId } : { managed: false },
    hold: Boolean(ctx.hold),
    healthy: Boolean(ctx.lastHealthy),
    inflight: ctx.inflight,
    kimi_inflight: ctx.kimiInflight || 0,
    backoff_sec_left: Math.max(0, Math.ceil(((ctx.backoffUntil || 0) - Date.now()) / 1000)),
    counters: ctx.counters,
    last_stream_error: ctx.lastStreamError || null,
    last_fallback: ctx.lastFallback || null,
    started_at: new Date(ctx.startedAt).toISOString(),
    history: (ctx.history || []).slice(-60),
    latency: latencySummary(ctx),
  };
}

// ---------------------------------------------------------------------------
// 3h. 调度状态机（DESIGN.md §5）
// ---------------------------------------------------------------------------

/**
 * PAUSE 是单步；RESUME 是组合动作，因为 schedulable 与 temp_unschedulable 是
 * 两个正交闸门（§2.3b），只把 schedulable 置回 true 不够。
 *
 * 原子性：前 3 步全成功才置 desired='on'。任一步失败保持 'unknown' 下轮整体重试——
 * 否则会出现「temp 清了但 schedulable 没置回」而 desired 已乐观置 on，账号静默死在池外。
 */
const FLAP_WINDOW_MS = 10 * 60 * 1000;    // PAUSE within this long after a RESUME counts as a flap
const FLAP_FORGIVE_MS = 30 * 60 * 1000;   // this long healthy and 'on' resets the flap count
const FLAP_MAX_DWELL_MS = 30 * 60 * 1000; // longest a flapping account waits before RESUME

class ScheduleState {
  constructor(cfg, accountId, label = '') {
    this.cfg = cfg;
    this.accountId = accountId;
    this.label = label;
    this.desired = 'unknown';
    this.successCount = 0;
    this.failCount = 0;
    this.lastTransitionAt = 0;
    this.resumeFailures = 0;
    this.nextResumeAt = 0;
    this.operations = Promise.resolve();
    // Flap damping: a PAUSE soon after a RESUME means the account is not really
    // healthy. Each such flap doubles how long it must stay healthy before the next
    // RESUME (capped); pausing itself is never delayed.
    this.flaps = 0;
    this.lastResumeAt = 0;
    this.holdLogged = false;
  }

  /** How long the account must stay put before a RESUME, given recent flapping. */
  resumeDwellMs() {
    const base = this.cfg.health.min_dwell_sec * 1000;
    return Math.min(base * 2 ** this.flaps, Math.max(base, FLAP_MAX_DWELL_MS));
  }

  _prefix() {
    if (this.label) return `${this.label} `;
    return this.accountId ? `[id=${this.accountId}] ` : '';
  }

  _dwellOk(forResume = false) {
    const need = forResume ? this.resumeDwellMs() : this.cfg.health.min_dwell_sec * 1000;
    return Date.now() - this.lastTransitionAt >= need;
  }

  pause(reason) {
    const result = this.operations.then(() => this._pause(reason));
    this.operations = result.catch(() => {});
    return result;
  }

  resume(reason) {
    const result = this.operations.then(() => this._resume(reason));
    this.operations = result.catch(() => {});
    return result;
  }

  async _pause(reason) {
    if (!this.accountId) return false;
    try {
      await s2.setSchedulable(this.cfg, this.accountId, false);
      if (this.desired === 'on' && this.lastResumeAt && Date.now() - this.lastResumeAt < FLAP_WINDOW_MS) {
        this.flaps = Math.min(this.flaps + 1, 6);
      }
      this.desired = 'off';
      this.lastTransitionAt = Date.now();
      this.holdLogged = false;
      log(`${this._prefix()}sub2api PAUSE 成功（${reason}）`);
      return true;
    } catch (err) {
      warn(`${this._prefix()}sub2api PAUSE 失败：${err.message}`);
      this.desired = 'unknown';
      return false;
    }
  }

  async _resume(reason) {
    if (!this.accountId) return false;
    if (Date.now() < this.nextResumeAt) return false;
    const id = this.accountId;
    try {
      await s2.clearTempUnschedulable(this.cfg, id);   // 1. 清 TTL 封禁
      await s2.clearError(this.cfg, id);               // 2. 清 error 态
      await s2.setSchedulable(this.cfg, id, true);     // 3. 放开调度
    } catch (err) {
      // 半成功：保持 unknown，下一轮整体重试
      this.desired = 'unknown';
      this.resumeFailures++;
      const table = [30, 60, 120, 300, 600];
      const wait = table[Math.min(this.resumeFailures - 1, table.length - 1)];
      this.nextResumeAt = Date.now() + wait * 1000;
      warn(`${this._prefix()}sub2api RESUME 组合动作失败（${err.message}），${wait}s 后重试`);
      return false;
    }
    try {
      await s2.clearRateLimit(this.cfg, id);           // 4. 可选，失败只记日志
    } catch (err) {
      log(`${this._prefix()}clear-rate-limit 失败（不影响）：${err.message}`);
    }
    this.desired = 'on';
    this.lastTransitionAt = Date.now();
    this.lastResumeAt = this.lastTransitionAt;
    this.resumeFailures = 0;
    this.nextResumeAt = 0;
    log(`${this._prefix()}sub2api RESUME 成功（${reason}）`);
    return true;
  }

  /** 每个健康 tick 调用一次，带双向迟滞 + 最小驻留 */
  async onProbe(healthy) {
    if (healthy) {
      this.successCount++;
      this.failCount = 0;
      // A long healthy stretch forgives earlier flapping.
      if (this.desired === 'on' && this.flaps && Date.now() - this.lastResumeAt >= FLAP_FORGIVE_MS) this.flaps = 0;
      if (this.successCount >= this.cfg.health.success_threshold && this.desired !== 'on') {
        if (this.desired === 'unknown' || this._dwellOk(true)) {
          await this.resume(`连续 ${this.successCount} 次探测健康`);
        } else if (this.flaps && !this.holdLogged) {
          this.holdLogged = true;
          log(`${this._prefix()}最近反复暂停/恢复 ${this.flaps} 次，健康满 ${Math.round(this.resumeDwellMs() / 1000)}s 后再恢复`);
        }
      }
    } else {
      this.failCount++;
      this.successCount = 0;
      if (this.failCount >= this.cfg.health.fail_threshold
          && this.desired !== 'off'
          && (this.desired === 'unknown' || this._dwellOk())) {
        await this.pause(`连续 ${this.failCount} 次探测失败`);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 3i. 状态落盘
// ---------------------------------------------------------------------------

function statePath(cfg) {
  return path.join(cfg._config_path ? path.dirname(path.resolve(cfg._config_path)) : __dirname, 'state.json');
}

function loadState(cfg) {
  try {
    return JSON.parse(fs.readFileSync(statePath(cfg), 'utf8'));
  } catch {
    return {};
  }
}

function saveState(cfg, patch) {
  const cur = loadState(cfg);
  const next = { ...cur, ...patch, updated_at: ts() };
  try {
    const temp = statePath(cfg) + `.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(next, null, 2), { mode: 0o600 });
    fs.renameSync(temp, statePath(cfg));
  } catch (err) {
    warn(`state.json 写入失败：${err.message}`);
  }
  return next;
}

// ---------------------------------------------------------------------------
// 3f. 转发服务器
// ---------------------------------------------------------------------------

// 逐跳头：不能转发（RFC 7230）
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'trailers', 'transfer-encoding', 'upgrade',
]);

/** 取客户端出示的密钥：x-api-key（Anthropic 习惯，sub2api 走这条）或 Authorization: Bearer */
function presentedKey(req) {
  const x = req.headers['x-api-key'];
  if (typeof x === 'string' && x.trim()) return x.trim();
  const auth = req.headers.authorization;
  if (auth && auth.startsWith('Bearer ')) return auth.slice(7).trim();
  return null;
}

/** 定长比较，避免 !== 的时序侧信道 */
function secretMatches(given, expected) {
  const a = Buffer.from(String(given || ''), 'utf8');
  const b = Buffer.from(String(expected || ''), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * 桥接器自身故障一律 503，绝不用 401/403。
 * 原因见 DESIGN.md §2.4：sub2api 收到 401/403 会把账号打成 error 态（永久禁用，
 * 要 clear-error 才能救），而 5xx 落在它的 switch 之外，账号状态不受影响。
 */
/**
 * Local error bodies speak the caller's protocol. OpenAI clients (chat/completions,
 * responses — dsh, Codex) read {error:{message,type,code,param}}; Anthropic clients
 * read {type:"error",error:{...}}. A wrong shape leaves the client with only "request
 * failed". resolveProxyRoute sets res.errorFormat once it knows the inbound route.
 */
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

function createBridgeServer(cfg, ctx, secret, maxConc) {
  if (typeof secret !== 'string' || !secret.trim()) throw new Error('bridge_secret 必须非空；回环监听也可能被反代到公网');
  const agent = new http.Agent({ keepAlive: true, maxSockets: Math.max(4, maxConc * 2) });

  const server = http.createServer(async (req, res) => {
    if (!ctx.hub) ctx.counters.total++;

    // The HTML shell contains no account data; its API calls use panel key auth.
    if (req.url === '/panel' || req.url.startsWith('/panel/')) return require('./lib/panel').page(res, req.url);
    if (req.url.startsWith('/__panel/')) {
      try { return await require('./lib/panel').handle(req, res, cfg, ctx); }
      catch { return fail503(res, 'panel unavailable'); }
    }

    // --- 入站鉴权（§8）---
    // 多账号托管：密钥决定是哪个 Mira 账号。匹配不到任何账号一律 503（不是 403，见 fail503 注释）。
    let acct = { cfg, ctx };
    if (ctx.hub) {
      const hit = ctx.hub.find(presentedKey(req));
      if (!hit) {
        ctx.counters.total++;
        ctx.counters.rejected++;
        return fail503(res, 'bridge_secret mismatch');
      }
      acct = hit;
      acct.ctx.counters.total++;
    } else if (secret && !secretMatches(presentedKey(req), secret)) {
      ctx.counters.rejected++;
      return fail503(res, 'bridge_secret mismatch');   // 不是 403：见 fail503 注释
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

    // --- 并发闸门 --- 读当前配置：网页后台可在运行中调整上限
    const limit = effectiveConcurrency(acfg);
    agent.maxSockets = Math.max(agent.maxSockets, 4, limit * 2);
    if (actx.inflight < limit) actx.inflight++;
    else if (!(await waitForSlot(actx, acfg.forward.queue_wait_ms, req))) {
      actx.counters.rejected++;
      return fail503(res, `over concurrency limit (${limit})`);
    }
    // From here this request holds one slot (taken above or handed over by releaseSlot).
    try {
      // Each account owns its limit; panel changes apply to the next request.
      await handleProxy(req, res, acfg, actx, agent, acfg.forward.replay_buffer_mb * 1024 * 1024);
    } catch (err) {
      actx.counters.err++;
      bumpHistory(actx, 'err');
      fail503(res, `forward failed: ${err.message}`);
    } finally {
      releaseSlot(actx, acfg);
    }
  });

  // 这两个超时约束入站上传，不限制已经开始的 SSE 响应。
  server.requestTimeout = 120000;
  server.headersTimeout = 15000;
  server.timeout = 0;
  server.keepAliveTimeout = 72_000;
  server.on('connection', (s) => s.setNoDelay(true));
  server.on('close', () => { agent.destroy(); ctx.panel?.close(); });
  return server;
}

/**
 * Wait up to waitMs for a concurrency slot. A freed slot is handed straight to the
 * oldest waiter (inflight is not decremented in between), so a new arrival can never
 * jump the queue or push inflight past the limit. Resolves false on timeout or when
 * the client goes away while waiting.
 */
function waitForSlot(ctx, waitMs, req) {
  if (!(waitMs > 0)) return Promise.resolve(false);
  return new Promise((resolve) => {
    const waiters = ctx.slotWaiters || (ctx.slotWaiters = []);
    let settled = false;
    const settle = (granted) => {
      if (settled) return false;
      settled = true; clearTimeout(timer); req.removeListener('close', gone);
      const i = waiters.indexOf(grant); if (i >= 0) waiters.splice(i, 1);
      resolve(granted);
      return true;
    };
    const grant = () => settle(true);
    const gone = () => settle(false);
    const timer = setTimeout(() => settle(false), waitMs);
    timer.unref?.();
    req.once('close', gone);
    waiters.push(grant);
  });
}

/** Give the slot to the next waiter, or free it. A lowered limit drains instead of handing over. */
function releaseSlot(ctx, cfg) {
  const waiters = ctx.slotWaiters;
  while (waiters?.length && ctx.inflight <= effectiveConcurrency(cfg)) {
    if (waiters.shift()()) return;   // handed over: inflight unchanged
  }
  ctx.inflight--;
}

function handleInternal(req, res, cfg, ctx) {
  const p = req.url.split('?')[0];
  if (p === '/__live') {
    // Process health only: no credential reads, upstream requests or discovery.
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    return res.end('{"ok":true}');
  }
  const target = resolveTarget(cfg, {
    preferPid: ctx.keepalive ? ctx.keepalive.pid : null,
    strict: Boolean(ctx.keepalive),   // serve 模式只用保活会话；test/doctor 等不带 keepalive 的活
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
      // 0.8.0：同一 bridge 托管的全部账号（含本账号），供网页后台与 status 命令使用
      accounts: ctx.hub ? ctx.hub.all().map(accountSummary) : undefined,
    }, null, 2);
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(body);
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end('{"error":"unknown internal endpoint"}');
}

function readBody(req, limit) {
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

/** 发一次上游请求；Promise 在拿到响应头时 resolve（消费/丢弃响应流是调用方的事） */
function requestUpstream(target, agent, { method, path: p, headers, body, signal, model, headersTimeout = 60000, idleTimeout = 300000 }) {
  if (target.relay) return target.relay.request({ method, path: p, headers, body, signal, model, headersTimeout, idleTimeout });
  return new Promise((resolve, reject) => {
    const up = http.request(
      // basePath：新版 Mirasim 的反代藏在随机路径前缀下，必须拼上
      { host: '127.0.0.1', port: target.port, path: (target.basePath || '') + p, method, headers, agent, signal },
      (response) => { clearTimeout(timer); resolve(response); }
    );
    const timer = setTimeout(() => up.destroy(new Error('upstream response headers timeout')), headersTimeout);
    timer.unref();
    up.setTimeout(idleTimeout, () => up.destroy(new Error('upstream idle timeout')));
    up.on('close', () => clearTimeout(timer));
    up.on('error', reject);
    if (body) up.write(body);
    up.end();
  });
}

function readStreamText(stream, limit = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let b = '';
    let bytes = 0;
    stream.setEncoding('utf8');
    stream.on('data', (c) => {
      bytes += Buffer.byteLength(c);
      if (bytes > limit) stream.destroy(new Error('upstream response exceeds buffer limit'));
      else b += c;
    });
    stream.on('end', () => resolve(b));
    stream.on('error', reject);
    stream.on('aborted', () => reject(new Error('upstream response aborted')));
  });
}

/** 日志只留排障需要的：超长字符串（base64 图片、长上下文）截断到 1500 字符 */
function truncLog(v, max = 1500) {
  let s = typeof v === 'string' ? v : JSON.stringify(v);
  if (typeof s !== 'string') s = String(s);
  return s.length > max ? s.slice(0, max) + `…[截断,共${s.length}字符]` : s;
}

/**
 * 上游 4xx 失败载荷落盘（JSONL）。relay 的含混 400 不指名字段，
 * 「发给上游什么 / 上游回了什么」的对照是唯一排障依据。
 * 注意含对话内容——别外传，已在 .gitignore。
 */
function logFailure(cfg, entry) {
  if (!cfg.forward.log_failures) return;
  try {
    const p = path.resolve(cfg.forward.failure_log);
    // 单文件轮转，防无界增长（content 量小但架不住长年累月）
    if (fs.existsSync(p) && fs.statSync(p).size > 5 * 1024 * 1024) {
      try { fs.renameSync(p, p + '.1'); } catch { /* 轮转失败照样继续写 */ }
    }
    fs.appendFileSync(p, JSON.stringify({ ts: ts(), ...entry }) + '\n', { mode: 0o600 });
  } catch { /* 日志写失败不影响转发主路径 */ }
}

/**
 * 合并响应头。extra 的键要能盖住上游同名头——对象键区分大小写，
 * 'Content-Type' 盖不住上游的 'content-type'，两个都会发出去，
 * 客户端收到的就是重复值。所以先按小写比对剔除（致谢 mira-bridge 的注释）。
 */
function mergedHeaders(upstreamHeaders, extra = {}) {
  const overridden = new Set(Object.keys(extra).map((k) => k.toLowerCase()));
  const connectionTokens = String(upstreamHeaders.connection || '').toLowerCase().split(',').map((s) => s.trim());
  const out = {};
  for (const [k, v] of Object.entries(upstreamHeaders)) {
    const lk = k.toLowerCase();
    if (HOP_BY_HOP.has(lk) || overridden.has(lk) || connectionTokens.includes(lk)) continue;
    out[k] = v;
  }
  return { ...out, ...extra };
}

/** 约束清洗发现的问题走这里：回一个说人话的 400，而不是那句什么都诊断不了的含混报错 */
/**
 * backend: "space" —— 把 Anthropic Messages 翻译成云空间里的一个 agent 回合。
 *
 * 语义差别（如实暴露，不假装等价）：
 *   · agent 回合，不是裸补全：调用方的 tools/tool_choice 被丢弃，永不返回 tool_use
 *   · stop_reason 恒为 end_turn
 *   · 每次请求新开 sessionKey，历史拍平成 prompt；每次带 ~19–20k tokens 的 agent 基线
 *   · 采样参数（temperature/top_p/stop_sequences/thinking/max_tokens）空间不接收
 * 被丢弃的字段写进响应头 X-Mirasim-Dropped，不静默消失。
 */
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
    // 两套账本各读各的：personal 走 relay /v1/limits，space 走 /v2/machines/<node>/credit。
    // 一侧失败只报 null，不编造，也不掩盖另一侧。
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
    // 不真发回合：那会白烧约 20k tokens 且扣空间额度。按字符数粗估 + agent 基线。
    const { body } = await readBody(req, 8 * 1024 * 1024);
    let parsed = null;
    try { parsed = JSON.parse(body.toString('utf8')); } catch { /* 按空算 */ }
    let prompt = '';
    try { prompt = parsed ? spaceMessages.toPrompt(parsed).prompt : ''; } catch { /* 形状不对也照估 */ }
    const payload = JSON.stringify({ input_tokens: Math.ceil(prompt.length / 4) + SPACE_AGENT_BASELINE_TOKENS });
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) });
    return res.end(payload);
  }

  // Local rejections count as errors in the trend, the same as on the relay path.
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
      // SSE comment heartbeat: the host can sit silent for tens of seconds while the
      // agent warms up or thinks, and proxies cut a quiet socket.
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
          // message_start 用服务端回的模型名；并且一进入 streaming 就开流，
          // 不等第一个 token —— 否则客户端会在 agent 预热期对着空 socket。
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
    // space 处理器在内部自己 catch，走不到 HTTP 层那个补趋势计数的 catch。
    bumpHistory(ctx, 'err');
    if (requested) recordLatency(ctx, requested, { at: Date.now(), ok: false, ttfb: null, total: Date.now() - startedAt });
    if (err?.aborted || controller.signal.aborted) { if (!res.writableEnded) res.destroy(); return; }
    if (res.headersSent) {
      // 已经开流：必须由同一个 stream 对象收尾，否则缓冲里的尾巴会漏在错误之后。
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
    // 上游 4xx（模型不支持等）是调用方的问题：原样透出 400，不伪装成上游故障。
    const upstreamStatus = Number(err?.status) || 0;
    const clientFault = upstreamStatus >= 400 && upstreamStatus < 500;
    return failRequest(res, {
      message: err.message,
      code: clientFault ? 'space_upstream_rejected' : 'space_turn_failed',
      ...(clientFault ? { upstream_status: upstreamStatus } : {}),
    }, clientFault ? 400 : 502);
  }
}

/** Agent 自身 system prompt + 工具定义的实测基线（18877–20155），用于 count_tokens 估算。 */
const SPACE_AGENT_BASELINE_TOKENS = 19000;

/**
 * The sessionKey to run the next turn on.
 *
 * With `space.session_reuse` off this is always null: every request starts a clean
 * agent session, so ~19k tokens of the agent's own prompt are paid each time but no
 * caller's context can leak into another's. Turning it on keeps one session alive so
 * the baseline is paid once — correct only when every request is the same person,
 * which is why it is opt-in and why `space.max_concurrency` (default 1) must stay at
 * one: two turns sharing a session receive each other's patch frames, since the host
 * broadcasts patches per sessionKey without a clientRef.
 */
function spaceSessionKey(cfg, ctx) {
  if (!cfg.space.session_reuse) return null;
  if (effectiveConcurrency(cfg) > 1) return null;   // reuse and parallelism are incompatible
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

/**
 * 把一次 space 回合写进用量账本。
 * relay/session 路径在 handleProxy 末尾记；space 在 handler 内部就返回了，
 * 所以必须自己记，否则面板显示零消耗而空间额度在真实下降。
 */
function recordSpaceUsage(cfg, ctx, { requested, turn, startedAt, status }) {
  if (!requested) return;
  try {
    const u = spaceMessages.toUsage(turn?.usage);
    const priced = Number.isFinite(u.input_tokens) && Number.isFinite(u.output_tokens);
    // `_usageStore` is a test seam only; production never sets it.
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
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

// --- handleProxy：一次代理请求的编排。每一步是下面的一个具名函数，共享一个请求状态 st。---
// 约定：返回 true 的步骤已经写完响应，编排器直接结束。

/** Translated 404 model_unavailable 的自动降级步骤，按顺序尝试。见 constraints.translation_fallbacks。 */
const TRANSLATION_FALLBACK_STEPS = ['adaptive-thinking', 'max-tokens-8192', 'remove-reasoning'];

function newProxyState(req, res, cfg, ctx, agent) {
  const st = {
    req, res, cfg, ctx, agent,
    controller: new AbortController(),
    startedAt: Date.now(),
    acctTag: `[${ctx.key || 'main'}]`,
    target: null, headers: null, upRes: null,
    // route
    pathname: '/', upstreamPath: req.url, wirePath: '', isResponses: false, isChatCompletions: false, spaceRoute: null,
    // body
    outBody: null, cleanBody: null, hadSampling: false, responsesStream: true,
    translatedFrom: null, translatedStream: false, translatedIncludeUsage: true,
    translationFallbacks: [], prefetchedErrorText: null,
    // accounting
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
    // --- backend: space —— 走云空间 agent 回合，费用从空间额度扣 ---
    // 必须在 readBody 之前：handleSpaceProxy 自己按需读 body（GET /v1/models、
    // /v1/limits 根本没有 body，先读会永远等不到数据）。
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
    // The raw upload is no longer needed once it has been parsed into cleanBody;
    // retries re-serialize cleanBody, so keep at most one copy of a large body.
    body = null;
    if (acquireKimiSlot(st)) return;
    st.headers = buildUpstreamHeaders(st);

    try {
      st.upRes = await sendUpstream(st, st.outBody);
      st.ttfbMs = Date.now() - st.startedAt;
      if (st.cleanBody) st.outBody = null;   // retries rebuild from cleanBody
    } catch (err) {
      invalidateTarget();
      st.countErr();
      if (!res.destroyed) warn(`${st.acctTag} 转发失败 ${st.pathname} model=${st.cleanBody?.model || '-'}：${err.code || err.message}`);
      return fail503(res, `upstream error: ${err.code || err.message}`);
    }
    if (await retrySamplingOn400(st)) return;
    if (await applyTranslationFallbacks(st)) return;

    const status = st.upRes.statusCode;
    ctx.lastUpstreamAt = Date.now();   // 任何上游交互都算活动：local_only 静默期由此重新计时
    if (status >= 200 && status < 300) {
      ctx.lastUpstreamOkAt = Date.now();   // 健康循环据此省掉紧随其后的合成探测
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

/** 规范化入站路径，并按后端拒绝不支持的方法/路径。 */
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
  // OpenAI-schema route. For GPT models the relay serves /v1/chat/completions natively;
  // for Messages-only families (claude-*, deepseek-*, glm-*, kimi-*), we translate to
  // Mirasim's native /v1/messages wire and translate the response back.
  const isChatCompletions = wirePath === '/v1/chat/completions';
  Object.assign(st, { pathname, upstreamPath, wirePath, isResponses, isChatCompletions });
  if (isResponses || isChatCompletions) res.errorFormat = 'openai';
  if (target.relay) {
    const control = ['/v1/models', '/v1/limits', '/v1/model-roster'].includes(wirePath);
    // Space credit lives outside /v1: /v2/machines[/<node>][/credit] and /v2/machines/member-seats.
    // Read-only, access-token authenticated, never signed or sealed.
    st.spaceRoute = spaceCreditPath(wirePath);
    if (!(control || st.spaceRoute !== null ? req.method === 'GET'
        : req.method === 'POST' && (isResponses || isChatCompletions || ['/v1/messages', '/v1/messages/count_tokens'].includes(wirePath)))) {
      warn(`${st.acctTag} 本地拒绝 400 ${req.method} ${pathname}（不支持的路径）`);
      fail400(res, { message: '直连模式支持 Messages、GPT Responses/compact、Chat Completions（透传），以及 models/limits/model-roster/space-credit' });
      return true;
    }
    // Match the signed path exactly, including requests ending with a slash.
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

/** 解析并清洗请求体：OpenAI→Messages 转译、Responses 规范化、/v1/messages 约束清洗（§1.2）+ CC 注入（§1.1）。 */
function prepareProxyBody(st, body) {
  const { req, res, cfg, ctx, target, acctTag, pathname } = st;
  if (req.headers['content-encoding'] && req.headers['content-encoding'] !== 'identity') {
    fail400(res, { message: '不支持压缩请求体，请发送未压缩 JSON' });
    return true;
  }
  st.outBody = body;
  const parse = () => { try { return JSON.parse(body.toString('utf8')); } catch { return null; } };
  const applyClean = (cleaned, notes) => {
    for (const n of notes) ctx.counters.sanitized[n] = (ctx.counters.sanitized[n] || 0) + 1;
    st.cleanBody = cleaned;
    st.hadSampling = hasSampling(cleaned);
    st.outBody = Buffer.from(JSON.stringify(cleaned));
  };
  if (req.method !== 'POST') return false;

  if (target.relay && (st.isChatCompletions || (st.isResponses && !st.wirePath.endsWith('/compact')))) {
    const original = parse();
    // Chat Completions is otherwise forwarded verbatim; malformed JSON must not cost an upstream turn.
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
      const original = JSON.parse(body.toString('utf8'));
      const isGptModel = typeof original?.model === 'string' && original.model.startsWith('gpt-');
      st.gptEffortSource = original?.reasoning?.effort != null ? 'client'
        : Array.isArray(original?.input) && original.input.some(i => i?.type === 'configuration_update' && i.reasoning?.effort != null) ? 'history'
          : (isGptModel && cfg.constraints.gpt_default_effort) ? 'account_default' : 'upstream_default';
      const normalized = normalizeResponses(original, {
        compact: st.wirePath.endsWith('/compact'), allowed: (id) => isModelAllowed(id, cfg),
        defaultEffort: cfg.constraints.gpt_default_effort,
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
    // Synthetic adaptive thinking is opt-in and needs the cached roster (the one
    // source that marks a model adaptive); no extra network call on the hot path.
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

/** 头部卫生（§7-4）：剥离逐跳头和凭据；转译请求只发干净的 Messages 标准头。 */
function buildUpstreamHeaders(st) {
  const { req, target } = st;
  if (st.translatedFrom) {
    // Translated OpenAI -> Mirasim /v1/messages requests must not leak OpenAI/dsh client headers
    // (such as user-agent, openai-*, anthropic-beta, x-stainless-*) onto the Messages relay.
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
    if (lk === 'host' || lk === 'content-length') continue;   // 自己重写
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

/** 上游 400 credit balance 不透传：转成 503 让 sub2api 换号。 */
function failCreditBalance(st) {
  const { cfg, ctx } = st;
  if (cfg.backoff?.enabled) ctx.backoffUntil = Math.max(ctx.backoffUntil, Date.now() + cfg.backoff.max_sec * 1000);
  st.countErr();
  warn(`${st.acctTag} 上游 400 credit balance —— 转为 503`);
  fail503(st.res, 'upstream credit unavailable');
  return true;
}

/** 400 且明确指出采样参数时剥掉采样参数重试一次；含混 400 不自动重放。 */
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

/**
 * 转译请求遇到 404 model_unavailable 时按 constraints.translation_fallbacks 逐步降级重试。
 * 每一步都会改变请求语义（例如把 max_tokens 压到 8192 会截断长输出），所以命中的步骤
 * 一律写进 x-mirasim-bridge-fallback 响应头并记日志；配置为 [] 即关闭，404 原样返回。
 */
/**
 * 2026-11-29 实测（直连 relay，官方客户端 0.0.850 的 dsh 会话同样如此）：deepseek-* 只要
 * 请求里带非空 tools 就回 404 model_unavailable，与 max_tokens、推理参数、client_version、
 * User-Agent、agent 都无关；不带 tools（或 tools: []）则 200。sub2api 的账号测试不带工具，
 * 所以测试能通而 dsh 这类编程客户端不行。这是上游路由行为，桥接器无法补齐。
 */
function isDeepseekToolRequest(body) {
  return Boolean(body) && modelFamily(body.model) === 'deepseek' && Array.isArray(body.tools) && body.tools.length > 0;
}
const DEEPSEEK_TOOLS_HINT = 'Mirasim 当前不为带 tools 的 deepseek 请求分配上游（不带工具的请求可用；官方客户端同样 404），这不是桥接器或账号故障。'
  + ' Mirasim currently refuses DeepSeek requests that carry tools; requests without tools work.';

async function applyTranslationFallbacks(st) {
  const enabled = st.cfg.constraints.translation_fallbacks;
  if (!(st.upRes.statusCode === 404 && st.translatedFrom && st.cleanBody && enabled.length)) return false;
  // 降级只改 max_tokens/推理参数，对「带工具」无效，只会每个账号多打 3 次上游。
  if (isDeepseekToolRequest(st.cleanBody)) return false;
  const body = st.cleanBody;
  let errText = await readStreamText(st.upRes);
  const mutations = {
    'adaptive-thinking': ['补齐 thinking.type=adaptive', () => {
      if (!body.output_config || body.thinking || body.output_config.effort === 'off') return false;
      body.thinking = { type: 'adaptive' };
      return true;
    }],
    // Try the smaller budget while reasoning is still present. Removing it
    // first skips requests that require both adaptive thinking and the cap.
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

/** 403 的响应体/错误头是否指向凭证本身（票据、token、签名、登录），而不是这一条请求被拒。 */
const CREDENTIAL_403 = /ticket|token|signature|unauthori[sz]ed|unauthenticated|credential|expired|login|reauth|invalid[_ ]auth|device/i;

/** 把上游错误体压成一行 "code: message"，不含提示词。 */
function upstreamErrorSummary(text) {
  try {
    const j = JSON.parse(text);
    const code = j?.error?.code || j?.error?.type || j?.code || '';
    const msg = j?.error?.message || j?.message || '';
    return [code, msg].filter(Boolean).join(': ').slice(0, 180);
  } catch { return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 180); }
}

/**
 * 上游 401/403 绝不透传（§2.4）：会把 sub2api 账号打成 error 态永久禁用，一律改成 503。
 * relay 后端的 403 先看内容：只有指向凭证时才作废票据；「这条请求不被允许」类的 403
 * 不能作废票据——否则账号自锁 30 秒，健康探测随之失败，sub2api 里整组账号被 PAUSE，
 * 客户端看到的就是 No available accounts，恢复后下一条同样的请求又触发一轮。
 */
async function rejectUpstreamAuth(st) {
  const status = st.upRes.statusCode;
  if (status !== 401 && status !== 403) return false;
  const { ctx, target, cleanBody, req } = st;
  st.countErr();
  if (!target.relay) {
    invalidateTarget();
    st.upRes.resume();
    warn(`${st.acctTag} 上游 ${status} —— token 可能已失效，作废缓存并返回 503`);
    // 进程活着不等于凭证活着：通知保活器，连续达到阈值它会主动重启会话
    if (ctx.keepalive && target.is_keepalive) ctx.keepalive.noteUpstreamAuthFail();
    fail503(st.res, `upstream auth failed (${status}); token invalidated`);
    return true;
  }
  let text = '';
  try { text = await readStreamText(st.upRes); } catch { /* 读不到 body 也要回 503 */ }
  const summary = upstreamErrorSummary(text);
  const marker = String(st.upRes.headers['x-mirasim-error'] || '');
  const credential = status === 401 || CREDENTIAL_403.test(`${marker} ${summary}`);
  // 401 已由 RelayClient 自己作废票据；403 只有指向凭证时才作废。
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

/**
 * GET /v1/models on relay: fallback to /v1/model-roster on 429/5xx.
 * Mirasim's /v1/models returns 429 credit_exhausted_shared when the personal shared
 * pool is exhausted, while /v1/model-roster continues answering 200 with the routable
 * catalog. Falling back keeps reverse-proxy clients and sub2api model sync working
 * without tripping an hour-long backoff on a read-only catalog lookup.
 */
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

/** 不含提示词的请求结构摘要，附在上游 4xx 告警里定位被拒字段。 */
function requestShapeSummary(cleanBody, req) {
  if (!cleanBody) return '';
  const toolNames = Array.isArray(cleanBody.tools) ? cleanBody.tools.map((t) => t?.name).filter(Boolean).slice(0, 6).join(',') : '';
  return [
    `keys=[${Object.keys(cleanBody).join(',')}]`,
    `stream=${Boolean(cleanBody.stream)}`,
    `max=${cleanBody.max_tokens ?? '-'}`,
    `sys=${Array.isArray(cleanBody.system) ? cleanBody.system.length : (cleanBody.system ? 1 : 0)}`,
    `msgs=${Array.isArray(cleanBody.messages) ? cleanBody.messages.length : 0}`,
    `tools=${Array.isArray(cleanBody.tools) ? cleanBody.tools.length : 0}${toolNames ? `(${toolNames})` : ''}`,
    cleanBody.tool_choice ? `tc=${cleanBody.tool_choice.type || 'custom'}` : null,
    cleanBody.output_config?.effort ? `effort=${cleanBody.output_config.effort}` : null,
    req.headers['user-agent'] ? `in_ua=${String(req.headers['user-agent']).slice(0, 48)}` : null,
  ].filter(Boolean).join(' ');
}

/**
 * /v1/messages / /v1/responses / /v1/chat/completions 的其他 4xx：缓冲下来记失败日志，再原样回客户端。
 * relay 的报错不指名字段，不留载荷根本没法排。4xx body 都很小，缓冲无压力。
 */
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

/**
 * GET /v1/models：按白名单/黑名单过滤。
 * sub2api sync-upstream 注册进账号模型列表的就是这份响应；放进去一个实际不可路由
 * （或本地禁用）的模型，sub2api 就会把对应的用户请求送过来吃 400。
 */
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
    // With the default policy the catalog is forwarded byte-for-byte. This
    // keeps model metadata, ordering and number formatting identical to the
    // Mirasim response. JSON is rebuilt only when an explicit local policy
    // actually removes an entry.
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

/**
 * /v2 space credit：按节点返回额度，只读。
 * 归一化后返回，不把上游原始字段名泄漏给调用方，也不隐藏我们读不懂的部分：
 * unknown 字段直接丢弃，绝不编造数值。
 */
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

/**
 * 流式响应的统一收尾：成功计数；失败记 ctx.lastStreamError，头未发时回 400/503，
 * 头已发时交给 endLate 按协议写一个错误终止事件。
 */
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

/** 200 的转译请求：Messages SSE/JSON 转回 OpenAI Chat Completions 或 Responses 格式。 */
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

/** 客户端要非流式的 /v1/responses：把上游 SSE 聚合成一个 response 对象。 */
async function respondAggregatedResponses(st) {
  const { res, cfg, ctx, cleanBody, upRes } = st;
  if (!(upRes.statusCode === 200 && !st.translatedFrom && st.wirePath === '/v1/responses' && !st.responsesStream)) return false;
  const raw = await readStreamText(upRes);
  // Observe the upstream frames even when aggregation fails or the model is refused.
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

/** 原生 /v1/messages、/v1/responses SSE：逐事件转发，识别终止事件与模型替换。 */
async function respondNativeStream(st) {
  const { req, res, cfg, ctx, cleanBody, upRes, wirePath } = st;
  const status = upRes.statusCode;
  if (!(status === 200 && req.method === 'POST' && /text\/event-stream/i.test(upRes.headers['content-type'] || '')
      && ['/v1/messages', '/v1/responses'].includes(wirePath))) return false;
  const eventHeaders = mergedHeaders(upRes.headers);
  delete eventHeaders['content-length']; // Terminal events can finish before the upstream body/EOF.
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

/** 其余一切：原样转发（pipe 自带背压）。非流式用量用一个有上限的旁路缓冲观测，转发字节不变。 */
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

/** 释放并发槽、记录用量/延迟/最近 GPT 请求。响应已经发出，这里的失败不能影响它。 */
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
    // Not awaited: the response is already delivered, and holding the concurrency
    // slot until the serialized disk write finished turned a busy disk into
    // "over concurrency limit" 503s. record() never rejects.
    usageStoreFor(cfg, ctx).record({ model: cleanBody.model, served_model: usage.served, protocol: usage.protocol,
      ok: outcome === 'ok', status: res.headersSent ? res.statusCode : null, elapsed_ms: Date.now() - startedAt, attempts, ...usage.snapshot() });
  }
  if (outcome) {
    bumpHistory(ctx, outcome);
    if (cleanBody?.model) recordLatency(ctx, cleanBody.model, { at: Date.now(), ok: outcome === 'ok', ttfb: st.ttfbMs, total: Date.now() - startedAt });
  }
}

// ---------------------------------------------------------------------------
// 4. 子命令
// ---------------------------------------------------------------------------

async function cmdDiscover(cfg, args) {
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

/**
 * observe：长时间轮询，把端口生命周期写成 JSONL 时间线。
 * 这是 DESIGN.md §A 实验 1 的唯一产出物。
 */
async function cmdObserve(cfg, args) {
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

  // 上一轮快照
  let prevPorts = new Map();   // port -> {class, pid, models_count}
  let prevPids = new Set();
  let prevAgents = new Map();  // pid -> {base_port, token_fp}
  let prevProxy = null;
  const seenTokenFps = new Set();  // 用于回答「token 是否每会话一换」

  const emit = (event, fields = {}) => {
    const rec = { ts: ts(), event, ...fields };
    stream.write(JSON.stringify(rec) + '\n');
    // 同步打一行人类可读的，方便盯着看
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
    // 兜底：流没能及时关掉也要退出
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

    // --- 进程增减 ---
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

    // --- 端口增减 / 分类变化 ---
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
        // 端口还在，但形态变了——比如会话结束后 socket 仍监听却不再应答 /v1/models。
        // 这正是实验 1 要区分的关键情形。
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

    // --- agent CLI 增减 ---
    // 这是判断「会话是否在跑」最可靠的信号，也是唯一能看到 token 轮换的地方。
    const curAgents = new Map(snap.agents.map((a) => [a.pid, a]));
    for (const [pid, a] of curAgents) {
      if (!prevAgents.has(pid)) {
        const fresh = a.token_fp && !seenTokenFps.has(a.token_fp);
        if (a.token_fp) seenTokenFps.add(a.token_fp);
        emit('agent_spawn', {
          pid, ppid: a.ppid, name: a.name,
          base_url: a.base_url, base_port: a.base_port,
          token_fp: a.token_fp, token_len: a.token_len,
          token_is_new: fresh,                       // false = 沿用了之前见过的 token
          distinct_tokens_so_far: seenTokenFps.size,
        });
      }
    }
    for (const [pid, a] of prevAgents) {
      if (!curAgents.has(pid)) {
        emit('agent_exit', { pid, base_port: a.base_port, token_fp: a.token_fp });
      }
    }

    // --- 目标端点切换 ---
    const proxy = chooseProxyPort(snap.entries, prevProxy);
    if (proxy !== prevProxy) {
      emit('proxy_switch', { from: prevProxy, to: proxy });
      prevProxy = proxy;
    }

    // --- 心跳 ---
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

  // 递归 setTimeout 而非 setInterval：避免慢 tick 叠加
  const loop = async () => {
    if (stopping) return;
    await runTick();
    if (!stopping) setTimeout(loop, intervalSec * 1000);
  };
  await loop();
}

/**
 * selftest：用合成数据验证平台相关的纯函数。
 *
 * 存在的理由：Linux 的解析路径（/proc/net/tcp 十六进制地址、inode 反查、命令行提取）
 * 没有 Linux 机器就没法端到端验证。把这些函数做成纯函数并喂合成输入，
 * 至少能在 Windows 上证明解析逻辑本身是对的，剩下的不确定性只有系统调用层。
 */
function cmdSelftest() {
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

  // --- /proc/net/tcp 行解析：只收 LISTEN(0A) 且 inode 在集合里的行 ---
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

  // --- 回环可达判定 ---
  eq('loopback 判定', [
    isLoopbackReachable('127.0.0.1'), isLoopbackReachable('0.0.0.0'),
    isLoopbackReachable('::1'), isLoopbackReachable('::ffff:127.0.0.1'),
    isLoopbackReachable('192.168.1.5'), isLoopbackReachable(''),
  ], [true, true, true, true, false, false]);

  // --- settings 文件路径提取 ---
  // 样本取自本机实测的真实命令行
  const realCmd = 'C:\\Users\\x\\.local\\bin\\claude.EXE -p --verbose --output-format stream-json ' +
    '--model claude-opus-5[1m] --settings C:\\Users\\x\\AppData\\Local\\Temp\\' +
    'mirasim-claude-settings-8ec9bc0fd66bd206.json --effort high --resume abc';
  eq('extractSettingsPath 真实命令行',
    path.win32.basename(extractSettingsPath(realCmd) || ''), 'mirasim-claude-settings-8ec9bc0fd66bd206.json');
  eq('extractSettingsPath 带引号',
    path.win32.basename(extractSettingsPath('claude --settings "C:\\a b\\mirasim-claude-settings-1.json" -p') || ''),
    'mirasim-claude-settings-1.json');
  // 安全性：不属于 mirasim 的 --settings 文件不碰——避免误读用户自己的配置
  eq('extractSettingsPath 拒绝非 mirasim 文件',
    extractSettingsPath('claude --settings /home/u/.claude/settings.json -p'), null);
  eq('extractSettingsPath 无 --settings', extractSettingsPath('claude -p hi'), null);

  // --- resolveAgentEnv 三条通道 ---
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
  // 文件不存在时不能崩，要静默降级
  const gone = resolveAgentEnv('claude --settings /nope/mirasim-claude-settings-x.json -p', 0);
  eq('resolveAgentEnv settings 文件缺失时降级', [gone.base_url, gone.token_source], [null, null]);

  const a2 = resolveAgentEnv('env ANTHROPIC_BASE_URL=http://127.0.0.1:9001 ANTHROPIC_AUTH_TOKEN=zzz claude', 0);
  eq('resolveAgentEnv 走命令行内联',
    [a2.base_url, a2.base_port, a2.token_len, a2.token_source],
    ['http://127.0.0.1:9001', 9001, 3, 'cmdline']);
  eq('resolveAgentEnv 无匹配', resolveAgentEnv('node mirasim-bridge.js observe', 0).base_url, null);
  // 2026-09-25 新版 Mirasim：base_url 带随机路径前缀，必须完整保留（不带前缀一律 401）
  const a3 = resolveAgentEnv('env ANTHROPIC_BASE_URL=http://127.0.0.1:9002/AbC123xYz_ ANTHROPIC_AUTH_TOKEN=t claude', 0, { withSecret: true });
  eq('resolveAgentEnv 保留随机路径前缀', [a3.base_port, a3.base_path], [9002, '/AbC123xYz_']);
  const a4 = resolveAgentEnv('env ANTHROPIC_BASE_URL=http://127.0.0.1:9003 ANTHROPIC_AUTH_TOKEN=t claude', 0);
  eq('resolveAgentEnv 无路径前缀时为空串', a4.base_path, '');

  // --- 三态分类（含本机实测的两种 401）---
  const cls = (s, ct, body) => classifyResponse(s, { 'content-type': ct }, body, 1, 1).class;
  eq('分类 proxy', cls(200, 'application/json', '{"data":[{"id":"claude-haiku"}]}'), 'proxy');
  eq('分类 webui', cls(200, 'text/html', '<!doctype html><html>'), 'webui');
  eq('分类 auth (shell 端口)', cls(401, 'application/json', '{"error":"bad shell token"}'), 'auth');
  eq('分类 auth (反代端点)',
    cls(401, 'application/json',
      '{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}'), 'auth');
  eq('分类 other', cls(200, 'text/plain', 'pong'), 'other');

  // --- Claude Code 身份注入（§1.1，规则来自实测）---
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

  // 幂等：已经带了就别再塞一遍
  const already = { system: [{ type: 'text', text: CC_SYSTEM }, { type: 'text', text: 'x' }] };
  eq('幂等：数组里已有 CC 块', injectCC(already) === already, true);
  const alreadyStr = { system: CC_SYSTEM + ' And be terse.' };
  eq('幂等：字符串已以 CC 开头', injectCC(alreadyStr) === alreadyStr, true);
  // 末尾句号可省也算已有（实测 200）
  eq('幂等：CC 少末尾句号也算',
    injectCC({ system: CC_PREFIX }) === undefined, false);
  eq('幂等：CC 少末尾句号不重复注入',
    Array.isArray(injectCC({ system: CC_PREFIX }).system), false);
  // 不该被误判为已有的情形（实测这些都会 400，必须注入）
  eq('非 CC 的 system 要注入',
    injectCC({ system: 'You are a helpful assistant.' }).system.length, 2);
  eq('短前缀不算已有', injectCC({ system: 'You are Claude Code' }).system.length, 2);

  // --- 请求体约束清洗（§1.2，规则来自 mira-bridge 的实测探针矩阵）---
  const tcfg = deepMerge({}, DEFAULT_CONFIG);
  // Self-test an explicit policy; production defaults expose the full catalog.
  tcfg.constraints.model_block = 'fable';
  const san = (o) => sanitizeMessagesRequest(o, tcfg);
  // 显式放开采样参数白名单的配置，用来测「接受采样的模型」分支（默认已全部剥离）
  const tcfgHaiku = deepMerge({}, DEFAULT_CONFIG);
  tcfgHaiku.constraints.sampling_models = 'haiku';
  const sanH = (o) => sanitizeMessagesRequest(o, tcfgHaiku);
  const msg = (role, text) => ({ role, content: [{ type: 'text', text }] });

  // 采样参数：默认（正则空）全部剥；白名单内的模型保留但要钳 [0,1]、temp/top_p 二选一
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
  // cache_control.scope 递归剥，ttl 保留（system 块、messages 内容块、tools 都可能带）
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
  // 顶层显式 null（Claude Code 2.1.237 的 tool_choice: null）
  {
    const r = san({ model: 'claude-haiku-4-5', messages: [msg('user', 'hi')], max_tokens: 10, tool_choice: null });
    eq('清洗：剥顶层 null 字段', [r.error, 'tool_choice' in r.body], [null, false]);
  }
  // 空 text 块丢弃；纯空白块保留；连续 assistant 合并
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
  // prefill：推理模型报错；旧实测 haiku 支持 prefill（用白名单配置验证该分支）
  {
    const bad = san({ model: 'claude-sonnet-5', messages: [msg('user', 'a'), msg('assistant', 'r')], max_tokens: 10 });
    eq('清洗：推理模型 prefill 报明确错', [Boolean(bad.error), /prefill/.test(bad.error?.message || '')], [true, true]);
    const ok = sanH({ model: 'claude-haiku-4-5', messages: [msg('user', 'a'), msg('assistant', 'r')], max_tokens: 10 });
    eq('清洗：haiku prefill 放行', ok.error, null);
  }
  // 空 messages / 非数组
  eq('清洗：messages 空数组报错', Boolean(san({ model: 'claude-haiku-4-5', messages: [], max_tokens: 10 }).error), true);
  eq('清洗：messages 非数组报错', Boolean(san({ model: 'claude-haiku-4-5', messages: 'x', max_tokens: 10 }).error), true);
  // stop_sequences 纯空白项
  {
    const r = san({ model: 'claude-haiku-4-5', messages: [msg('user', 'hi')], max_tokens: 10, stop_sequences: ['\n', ' ', 'STOP'] });
    eq('清洗：过滤空白 stop', r.body.stop_sequences, ['STOP']);
    const r2 = san({ model: 'claude-haiku-4-5', messages: [msg('user', 'hi')], max_tokens: 10, stop_sequences: ['\n', '  '] });
    eq('清洗：全空白则删字段', 'stop_sequences' in r2.body, false);
  }
  // max_tokens：缺失/0/负数回落默认；合法值不动；刻意不做 thinking 补偿
  eq('清洗：max_tokens=0 回落默认', san({ model: 'claude-sonnet-5', messages: [msg('user', 'hi')], max_tokens: 0 }).body.max_tokens, 8192);
  eq('清洗：max_tokens=5 保留', san({ model: 'claude-sonnet-5', messages: [msg('user', 'hi')], max_tokens: 5 }).body.max_tokens, 5);
  // 模型名 [1M] 后缀：只是 context window 标记，按裸 id 校验、原样透传
  {
    const r = san({ model: 'claude-opus-5[1M]', messages: [msg('user', 'hi')], max_tokens: 10 });
    eq('清洗：[1M] 后缀透传不报错', [r.error, r.body.model, r.notes.includes('model_1m_suffix')], [null, 'claude-opus-5[1M]', true]);
    // 后缀不参与黑名单/白名单匹配
    eq('清洗：[1M] 后缀仍命中黑名单', san({ model: 'claude-fable-5[1m]', messages: [msg('user', 'hi')], max_tokens: 10 }).error?.code, 'model_blocked');
  }
  {
    const r = san({ model: 'claude-fable-5', messages: [msg('user', 'hi')], max_tokens: 10 });
    eq('清洗：黑名单模型报明确错', [Boolean(r.error), r.error?.code], [true, 'model_blocked']);
  }
  // 清洗后 CC 注入仍然生效、且幂等
  {
    const r = san({ model: 'claude-haiku-4-5', messages: [msg('user', 'hi')], max_tokens: 10 });
    eq('清洗后 CC 已注入', hasCC(r.body.system), true);
    const withCC = san({ model: 'claude-haiku-4-5', system: CC_SYSTEM, messages: [msg('user', 'hi')], max_tokens: 10 });
    eq('清洗对已有 CC 幂等', JSON.stringify(withCC.body.system), JSON.stringify(CC_SYSTEM));
  }
  // 响应头合并：extra 按小写盖住上游同名头，不会发出两份 content-type
  {
    const h = mergedHeaders({ 'content-type': 'text/event-stream', 'x-a': '1', connection: 'keep' },
      { 'Content-Type': 'application/json', 'content-length': 5 });
    eq('头部合并小写覆盖', [h['content-type'], h['Content-Type'], h['x-a'], h.connection], [undefined, 'application/json', '1', undefined]);
  }

  // --- 正则缓存：同一实例返回，无效正则不抛 ---
  {
    const a = compileRe('^claude-'), b = compileRe('^claude-');
    eq('compileRe 缓存同一实例', a === b, true);
    eq('compileRe 无效正则返回 null', compileRe('(['), null);
    eq('compileRe 空串返回 null', compileRe(''), null);
  }

  // --- 出示密钥：x-api-key 与 Bearer 双通道 ---
  {
    const k1 = presentedKey({ headers: { 'x-api-key': ' k1 ' } });
    const k2 = presentedKey({ headers: { authorization: 'Bearer k2' } });
    const k3 = presentedKey({ headers: { 'x-api-key': 'k1', authorization: 'Bearer k2' } }); // x-api-key 优先
    const k4 = presentedKey({ headers: {} });
    eq('presentedKey 双通道', [k1, k2, k3, k4], ['k1', 'k2', 'k1', null]);
  }

  // --- 定长密钥比较 ---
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

/**
 * test：端到端验证链路。
 * 蹭任意一个活会话（不必是保活器拉起的），取模型列表 → 发一条最小 stream:true 对话。
 */
function diagnosticTarget(cfg, direct = false) {
  if (direct && cfg.backend === 'relay') return { relay: getRelay(cfg), backend: 'relay', diagnostics: cfg.diagnostics };
  if (direct) {
    const t = resolveTarget(cfg, { maxAgeMs: 0 });
    if (!t) throw new Error('没有活的 Mirasim 会话');
    return { host: '127.0.0.1', port: t.port, prefix: t.basePath || '', headers: { authorization: 'Bearer ' + t.token } };
  }
  return {
    backend: cfg.backend,
    diagnostics: cfg.diagnostics,
    host: ['0.0.0.0', '::'].includes(cfg.listen.host) ? '127.0.0.1' : cfg.listen.host,
    port: cfg.listen.port, prefix: '', headers: { 'x-api-key': cfg.bridge_secret || '' },
  };
}

function diagnosticRequest(target, pathname, payload, { timeoutMs = 60000 } = {}) {
  if (target.relay) return (async () => {
    const started = Date.now();
    const res = await target.relay.request({ path: pathname, method: payload ? 'POST' : 'GET',
      body: payload ? Buffer.from(JSON.stringify(payload)) : Buffer.alloc(0), signal: AbortSignal.timeout(timeoutMs) });
    const ttfb = Date.now() - started;
    return { status: res.statusCode, raw: await readStreamText(res), headers: res.headers, ttfb_ms: ttfb, elapsed_ms: Date.now() - started };
  })();
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const data = payload ? Buffer.from(JSON.stringify(payload)) : null;
    let timer, ttfb;
    const req = http.request({
      host: target.host, port: target.port, path: target.prefix + pathname,
      method: data ? 'POST' : 'GET',
      headers: { ...target.headers, 'anthropic-version': '2023-06-01', 'accept-encoding': 'identity',
        ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}) },
    }, (res) => {
      ttfb = Date.now() - started;
      readStreamText(res).then((raw) => {
        clearTimeout(timer);
        resolve({ status: res.statusCode, raw, headers: res.headers, ttfb_ms: ttfb, elapsed_ms: Date.now() - started });
      }, (err) => { clearTimeout(timer); err.ttfb_ms = ttfb; reject(err); });
    });
    timer = setTimeout(() => req.destroy(new Error(`检测 ${timeoutMs / 1000} 秒超时；不代表凭证失效`)), timeoutMs);
    timer.unref();
    req.on('error', (err) => { clearTimeout(timer); err.ttfb_ms = ttfb; reject(err); });
    req.end(data);
  });
}

function summarizeModelResponse(result) {
  const out = { status: result.status, ok: false, text: '', usage: null, stop_reason: null,
    ttfb_ms: result.ttfb_ms, elapsed_ms: result.elapsed_ms };
  let complete = false;
  if (result.status !== 200) {
    try { const v = JSON.parse(result.raw); out.error = v.error?.message || v.message || result.raw.slice(0, 500); }
    catch { out.error = result.raw.slice(0, 500); }
    if (result.status === 429 || result.status === 529) {
      // Quota exhaustion reads as a generic failure otherwise; surface it so the
      // panel/test output says "shared pool spent" instead of "upstream missing".
      const failure = classifyUpstreamFailure(result.status, result.headers || {}, result.raw);
      out.failure = failure;
      out.error = failure.kind === 'quota'
        ? `上游共享额度已用尽${failure.retry_after_sec ? `（${failure.retry_after_sec}s 后重试）` : ''}：账号与凭证有效，需要等待额度重置或接入自有账号`
        : failure.kind === 'rate_limit' ? `上游限流${failure.retry_after_sec ? `（${failure.retry_after_sec}s 后重试）` : ''}` : out.error;
    }
    return out;
  }
  const event = (e) => {
    if (e.type === 'error') out.error = e.error?.message || 'upstream stream error';
    if (e.type === 'message_start') out.usage = e.message?.usage || null;
    if (e.type === 'content_block_delta' && e.delta?.type === 'text_delta') out.text += e.delta.text || '';
    if (e.type === 'message_delta') {
      out.usage = { ...(out.usage || {}), ...(e.usage || {}) };
      out.stop_reason = e.delta?.stop_reason || out.stop_reason;
    }
    if (e.type === 'message_stop') complete = true;
    if (e.type === 'response.output_text.delta') out.text += e.delta || '';
    if (['response.completed', 'response.incomplete'].includes(e.type)) {
      complete = true; out.usage = e.response?.usage;
      if (!out.text) out.text = (e.response?.output || []).flatMap((item) => item.content || []).filter((c) => c.type === 'output_text').map((c) => c.text).join('');
      out.stop_reason = e.response?.status || e.type;
    }
    if (e.type === 'response.failed') out.error = e.response?.error?.message || 'Responses failed';
  };
  if (result.raw.trimStart().startsWith('{')) {
    try {
      const e = JSON.parse(result.raw);
      if (e.type === 'error' || e.error) out.error = e.error?.message || 'upstream error';
      else if (e.type === 'message' && Array.isArray(e.content)) {
        out.text = e.content.filter((v) => v.type === 'text').map((v) => v.text).join('');
        out.usage = e.usage; out.stop_reason = e.stop_reason; complete = true;
      } else if (e.object === 'response') {
        out.text = (e.output || []).flatMap((item) => item.content || []).filter((c) => c.type === 'output_text').map((c) => c.text).join('');
        out.usage = e.usage; out.stop_reason = e.status;
        complete = ['completed', 'incomplete'].includes(e.status);
      }
    } catch { out.error = '上游响应不是有效 JSON'; }
  } else {
    for (const frame of result.raw.replace(/\r\n/g, '\n').split('\n\n')) {
      const data = frame.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
      if (!data) continue;
      try { event(JSON.parse(data)); } catch { out.error = '上游 SSE 数据无法解析'; }
    }
  }
  out.ok = complete && Boolean(out.text.trim()) && !out.error;
  if (!out.ok && !out.error) out.error = !complete ? '上游流未正常结束' : '没有可见文本，可能输出预算被推理占用；不能认定检测成功';
  return out;
}

async function getDiagnosticCatalog(target) {
  const r = await diagnosticRequest(target, '/v1/models');
  if (r.status !== 200) throw new Error(`模型列表 HTTP ${r.status}: ${r.raw.slice(0, 300)}`);
  const j = JSON.parse(r.raw);
  const rows = Array.isArray(j) ? j : j.data || j.models;
  if (!Array.isArray(rows)) throw new Error('模型列表格式错误');
  return [...new Set(rows.map((v) => typeof v === 'string' ? v : v.id).filter((v) => typeof v === 'string'))];
}

async function checkDiagnosticModel(target, model, args) {
  const maxTokens = args.flags['max-tokens'] === undefined ? (target.diagnostics?.max_tokens || 128) : Number(args.flags['max-tokens']);
  const timeoutSec = args.flags['timeout-sec'] === undefined ? (target.diagnostics?.timeout_sec || 30) : Number(args.flags['timeout-sec']);
  if (!Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > 600) throw new Error('--timeout-sec 必须是 1..600 的整数');
  if (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 8192) throw new Error('--max-tokens 必须是 1..8192 的整数');
  let payload = { model, max_tokens: maxTokens, stream: true,
    messages: [{ role: 'user', content: 'Reply only OK.' }] };
  // 直连需要自己注入；默认经桥接器，让测试真正覆盖转发层的注入处理。
  if (args.flags.direct) payload = injectCC(payload);
  if (modelFamily(model) === 'kimi') payload.output_config = { effort: 'low' };
  const protocol = args.flags.protocol || (target.backend === 'relay' && modelFamily(model) === 'gpt' ? 'responses' : 'messages');
  if (!['messages', 'responses'].includes(protocol)) throw new Error('--protocol 必须是 messages 或 responses');
  if (protocol === 'responses') payload = { model, stream: true, store: false, reasoning: { effort: 'low' }, input: 'Reply only OK.', max_output_tokens: maxTokens };
  const started = Date.now();
  try { return { model, family: modelFamily(model), protocol, ...summarizeModelResponse(await diagnosticRequest(target, '/v1/' + protocol, payload, { timeoutMs: timeoutSec * 1000 })) }; }
  catch (err) { return { model, family: modelFamily(model), protocol, ok: false, status: 0, ttfb_ms: err.ttfb_ms ?? null, elapsed_ms: Date.now() - started, error: err.message, timeout_sec: timeoutSec }; }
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

/**
 * probe-shape 的请求变体：在一条最小 "hi" 请求上每次只多带一个字段，找出哪个字段让上游
 * 从 200 变成 4xx（例如 dsh 带 tools/system 时 404 model_unavailable，而 sub2api 测试 200）。
 * 字段形状照 deepseek-harness 实际发出的请求（见 0.9.15 线上日志的请求结构摘要）。
 */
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

/**
 * probe-shape：用指定账号逐个发上面的变体，报告每个变体的状态码和上游错误。
 * 默认经过正在运行的桥接器（用该账号自己的 bridge_secret），与 dsh 的实际路径一致，
 * 不经过 sub2api，所以不会触发 sub2api 的限流/暂停。每个变体只发一句 "hi"。
 */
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
    // 先把所有托管账号摘出池子，再排空在途请求
    const pauses = accounts().flatMap((a) => [a.ctx.sm, a.ctx.codex?.sm].filter(Boolean)
      .map((sm) => sm.pause('优雅退出').catch((e) => warn(`[${a.key || 'main'}] PAUSE 失败：${e.message}`))));
    if (pauses.length) await Promise.race([Promise.all(pauses), done]);
    if (finished) return;
    const drainUntil = Date.now() + cfg.shutdown.drain_timeout_sec * 1000;
    while (!finished && inflight() > 0 && Date.now() < drainUntil) await Promise.race([new Promise((r) => setTimeout(r, 100)), done]);
    finish(inflight() > 0);
  };
}

const REAUTH_WARN_INTERVAL_MS = 30 * 60 * 1000;

function quotaProbeCooldownMs(failure) {
  const sec = Number.isFinite(failure?.retry_after_sec) && failure.retry_after_sec > 0
    ? Math.min(Math.max(failure.retry_after_sec, 60), 3600)
    : 300;
  return sec * 1000;
}

function relayReauthState(cfg) {
  if (!usesRelayApi(cfg)) return null;
  try { return getRelay(cfg).needsReauth?.() || null; } catch { return null; }
}

/** 一个账号的 sub2api 注册（主账号 + 可选 Codex 账号）。可重复调用：已注册的部分跳过。 */
async function registerHubAccount(acct, args) {
  const { cfg, ctx } = acct;
  const tag = `[${acct.key}]`;
  const codexAccount = managedAccounts(cfg).find((a) => a.key === 'codex');
  if (cfg.sub2api.openai_account?.enabled && !codexAccount && !ctx.codexWarned) {
    ctx.codexWarned = true;
    warn(`${tag} openai_account 需要 backend=relay（Responses 只在直连 relay 时可用），已跳过 Codex 账号。`);
  }
  if (!ctx.sm && !ctx.shuttingDown) {
    try {
      // 先 listen 再注册：sync-upstream 会打回桥接器，端口没开这步必失败
      const reg = await cmdRegister(cfg, args, mainAccount(cfg), { tag: acct.key });
      if (reg && reg.id) {
        ctx.sm = new ScheduleState(cfg, reg.id, `${tag} (id=${reg.id})`);
        ctx.reachable = Boolean(reg.reachable);
        log(`${tag} 调度状态机就绪 account_id=${reg.id}，desired=unknown（先探测，不预设）`);
        if (!ctx.reachable) {
          const dead = Boolean(relayReauthState(cfg));
          warn(dead
            ? `${tag} 账号因 Mirasim 登录失效保持暂停——请在控制台重新登录后自动恢复。`
            : `${tag} sub2api 够不着桥接器，账号将保持暂停——健康循环会定期重试 sync-upstream。`);
        }
      }
    } catch (err) {
      warn(`${tag} sub2api 注册失败：${err.message}`);
      warn(`${tag} 转发层照常工作，但账号不会自动进出池。修好后可单独跑 register。`);
    }
  }
  if (codexAccount && !ctx.codex.sm && !ctx.shuttingDown) {
    try {
      const reg = await cmdRegister(cfg, args, codexAccount, { tag: `${acct.key}:codex` });
      if (reg && reg.id) {
        ctx.codex.sm = new ScheduleState(cfg, reg.id, `${tag} Codex (id=${reg.id})`);
        ctx.codex.reachable = Boolean(reg.reachable);
        log(`${tag} Codex 账号状态机就绪 account_id=${reg.id}（platform=openai）`);
      }
    } catch (err) {
      warn(`${tag} Codex 账号注册失败：${err.message}`);
    }
  }
}

/**
 * 一个账号的健康 tick。健康要两个方向都成立，缺一不可：
 *   正向 桥接器 → Mirasim   每 tick 探
 *   反向 sub2api → 桥接器   由 sync-upstream 证明，失败时定期重试（别每 tick 打，太吵）
 * 只探正向是不够的：本机一切正常、而 sub2api 根本连不上桥接器时，
 * 状态机会把一个不可达的账号 RESUME 进池，直接产生用户可见的 5xx。
 */
async function accountHealthTick(acct, { tickCount, withSub2api, args, recheckEvery }) {
  const { cfg, ctx } = acct;
  const tag = `[${acct.key}]`;
  const codexAccount = managedAccounts(cfg).find((a) => a.key === 'codex');
  try {
    if (withSub2api && (!ctx.sm || (codexAccount && !ctx.codex.sm)) && tickCount % recheckEvery === 0) {
      await registerHubAccount(acct, args);
      if (ctx.shuttingDown) return;
    }
    const t = resolveTarget(cfg, {
      preferPid: ctx.keepalive ? ctx.keepalive.pid : null, maxAgeMs: 0,
      strict: Boolean(ctx.keepalive),
    });
    // Fresh credentials (re-login / manual replacement) clear any old probe cooldowns.
    if (t?.relay && ctx.lastRelayEpoch !== undefined && ctx.lastRelayEpoch !== t.relay.epoch) {
      ctx.probeCooldownUntil = 0;
      ctx.reauthWarnedAt = 0;
      ctx.lastProbeFailure = null;
    }
    if (t?.relay) ctx.lastRelayEpoch = t.relay.epoch;

    let forwardOk = false;
    // relay 后端：这个健康周期内刚有真实请求成功，就不再额外探测——少给 Mirasim 发合成请求
    const recentOk = cfg.backend === 'relay' && Date.now() - (ctx.lastUpstreamOkAt || 0) < cfg.health.interval_sec * 1000;
    // local_only：空闲期完全静默。每 tick 一次的 GET /v1/models 是最容易被看见的合成流量，
    // 所以只在「确实很久没有任何上游交互」时探一次，用来发现凭证失效；有真实请求时本来就不探。
    // 静默不等于故障：沿用上一次真实探测的结论，不把安静当成掉线。
    const lastActivity = Math.max(ctx.lastUpstreamOkAt || 0, ctx.lastUpstreamAt || 0, ctx.lastProbeAt || 0);
    // 只有在上一次已知健康时才允许静默；不健康必须继续探测，否则永远发现不了恢复。
    const quiet = Boolean(cfg.local_only?.enabled && cfg.local_only.idle_probe)
      && ctx.lastKnownForwardOk === true
      && lastActivity > 0
      && Date.now() - lastActivity < cfg.local_only.idle_liveness_sec * 1000;

    // Dead refresh token: check if setting.json was replaced on disk; if still dead,
    // stop hammering /auth/refresh every 30s and throttle the warning log.
    let reauthBlocked = Boolean(t?.relay?.needsReauth?.());
    if (reauthBlocked && t.relay.checkCredentialReload?.()) {
      reauthBlocked = Boolean(t.relay.needsReauth?.());
      if (!reauthBlocked) {
        ctx.probeCooldownUntil = 0;
        ctx.reauthWarnedAt = 0;
        ctx.lastProbeFailure = null;
        ctx.lastRelayEpoch = t.relay.epoch;
        log(`${tag} 检测到新凭证文件，已重新启用健康探测`);
      }
    }

    if (recentOk) {
      forwardOk = true;
      ctx.probeCooldownUntil = 0;
      ctx.lastProbeFailure = null;
    } else if (reauthBlocked) {
      forwardOk = false;
      ctx.lastKnownForwardOk = false;
      ctx.counters.reauth_probe_skipped = (ctx.counters.reauth_probe_skipped || 0) + 1;
      if (!ctx.reauthWarnedAt || Date.now() - ctx.reauthWarnedAt >= REAUTH_WARN_INTERVAL_MS) {
        ctx.reauthWarnedAt = Date.now();
        const reason = t.relay.needsReauth()?.reason || 'refresh_rejected';
        warn(`${tag} 登录已失效（${reason}），已暂停自动探测，请在控制台重新登录或更新凭证`);
      }
    } else if (cfg.backoff?.enabled && ctx.probeCooldownUntil && Date.now() < ctx.probeCooldownUntil) {
      // Respect upstream retry-after (e.g. 429 credit_exhausted_shared / 3600s) when backoff is enabled.
      forwardOk = false;
      ctx.lastKnownForwardOk = false;
      ctx.counters.probe_cooldown_skipped = (ctx.counters.probe_cooldown_skipped || 0) + 1;
      if (ctx.lastProbeFailure?.kind === 'quota') await fetchRoster(cfg, ctx);
    } else if (quiet) {
      forwardOk = ctx.lastKnownForwardOk;
      ctx.counters.idle_probe_skipped = (ctx.counters.idle_probe_skipped || 0) + 1;
    } else if (t) {
      const probe = await probeUpstream(t, '/v1/models', cfg);
      ctx.lastProbeAt = Date.now();
      forwardOk = probe.status === 200 && probe.modelCount > 0;
      ctx.lastKnownForwardOk = forwardOk;
      if (forwardOk) {
        ctx.lastProbeFailure = null;
        ctx.probeCooldownUntil = 0;
        ctx.quotaWarnedAt = 0;
        ctx.reauthWarnedAt = 0;
      } else if (probe.failure) {
        // Quota exhaustion is an account-level fact, not a dead credential: keep
        // the account registered and say why, instead of a bare "probe failed".
        ctx.lastProbeFailure = probe.failure;
        if (probe.failure.kind === 'quota') {
          if (cfg.backoff?.enabled) {
            const waitMs = quotaProbeCooldownMs(probe.failure);
            ctx.probeCooldownUntil = Date.now() + waitMs;
            warn(`${tag} 健康探测失败 HTTP ${probe.failure.status} ${probe.failure.detail || probe.failure.kind}`
              + (probe.failure.retry_after_sec ? `，上游要求 ${probe.failure.retry_after_sec}s 后重试` : '')
              + `（已进入探测冷却 ${Math.round(waitMs / 1000)}s，期间不再每轮探测）`);
          } else {
            ctx.probeCooldownUntil = 0;
            if (!ctx.quotaWarnedAt || Date.now() - ctx.quotaWarnedAt >= 10 * 60 * 1000) {
              ctx.quotaWarnedAt = Date.now();
              warn(`${tag} 健康探测失败 HTTP ${probe.failure.status} ${probe.failure.detail || probe.failure.kind}（本地冷却已关闭，按常规间隔继续探测）`);
            }
          }
          // The roster still answers while inference is refused; it proves the
          // relay and credential are alive and supplies the routable model list.
          const roster = await fetchRoster(cfg, ctx);
          if (roster) {
            ctx.counters.roster_fallback = (ctx.counters.roster_fallback || 0) + 1;
            if (cfg.backoff?.enabled || ctx.counters.roster_fallback === 1) {
              log(`${tag} 个人/共享额度耗尽，改用 /v1/model-roster 确认可达（${rosterIds(roster).length} 个可路由模型）`);
            }
          }
        } else {
          warn(`${tag} 健康探测失败 HTTP ${probe.failure.status} ${probe.failure.detail || probe.failure.kind}`
            + (probe.failure.retry_after_sec ? `，上游要求 ${probe.failure.retry_after_sec}s 后重试` : ''));
        }
      } else {
        ctx.lastProbeFailure = null;
        if (t.relay?.needsReauth?.()) {
          ctx.reauthWarnedAt = Date.now();
          warn(`${tag} 健康探测失败：${probe.error || '登录已失效'}（已暂停自动探测，直到重新登录或更新凭证）`);
        } else {
          warn(`${tag} 健康探测失败 HTTP ${probe.status} ${probe.error || ''}`);
        }
      }
      if (ctx.keepalive && t.is_keepalive && [401, 403].includes(probe.status)) ctx.keepalive.noteUpstreamAuthFail();
    } else {
      warn(`${tag} 健康探测：没有可用的 agent 会话`);
    }

    // 反向模型同步：默认关闭（sub2api.sync_models=false），避免用管理员密钥覆写 sub2api 侧手动配置的 model_mapping。
    // 关闭时仅由正向探测与退避/暂停状态决定调度，不再主动调用 sync-upstream 或写回 model_mapping。
    const canSyncModels = forwardOk || Boolean(ctx.lastProbeFailure?.kind === 'quota' && ctx.roster && rosterIds(ctx.roster).length > 0);
    if (!cfg.sub2api.sync_models) {
      if (ctx.sm && !reauthBlocked) ctx.reachable = true;
      if (ctx.codex.sm && !reauthBlocked) ctx.codex.reachable = true;
    } else {
      if (ctx.sm && canSyncModels && (!ctx.reachable || tickCount % recheckEvery === 0)) {
        try {
          const synced = await syncAccountModels(cfg, ctx.sm.accountId, {
            beforeWrite: () => ctx.sm.pause('更新上游模型映射'),
          });
          const list = synced.models;
          if (list.length && !ctx.reachable) log(`${tag} 反向可达性恢复：sub2api 已能打通桥接器（模型 ${list.length} 个）`);
          ctx.reachable = list.length > 0;
        } catch (err) {
          ctx.reachable = false;
          log(`${tag} 反向可达性仍未通过：${err.message}`);
        }
      }

      const codex = ctx.codex;
      if (codex.sm && canSyncModels && (!codex.reachable || tickCount % recheckEvery === 0)) {
        try {
          const synced = await syncAccountModels(cfg, codex.sm.accountId, {
            account: codexAccount, beforeWrite: () => codex.sm.pause('更新 Codex 模型映射'),
          });
          codex.reachable = synced.models.length > 0;
        } catch (err) {
          codex.reachable = false;
          log(`${tag} Codex 账号反向可达性未通过：${err.message}`);
        }
      }
    }
    const codex = ctx.codex;

    if (ctx.shuttingDown) return;
    if (!reauthBlocked && !t?.relay?.needsReauth?.()) {
      await refreshMembership(cfg, ctx);
      await refreshSpaceCredit(cfg, ctx);
      try { await refreshQuota(cfg, ctx); } catch (err) { warn(`${tag} 额度备注同步失败：${err.message}`); }
    }
    if (cfg.window_keeper.enabled) await runWindowKeeper(cfg, ctx);
    if (ctx.shuttingDown) return;
    const base = forwardOk && Date.now() >= ctx.backoffUntil && !ctx.hold;
    const healthy = base && ctx.reachable && (!ctx.keepalive || ctx.keepalive.ready);
    ctx.lastHealthy = healthy;
    if (ctx.sm) await ctx.sm.onProbe(healthy);
    if (codex.sm) await codex.sm.onProbe(base && codex.reachable);
  } catch (err) {
    warn(`${tag} 健康循环异常：${err.message}`);
    ctx.lastHealthy = false;
    if (ctx.sm && !ctx.shuttingDown) await ctx.sm.onProbe(false);
    if (ctx.codex.sm && !ctx.shuttingDown) await ctx.codex.sm.onProbe(false);
  }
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
    ctx.keepalive = new KeepaliveSupervisor(cfg, {
      onDown: () => {
        // 保活挂了 = 立刻没有可用凭证，不等健康循环慢慢发现
        if (ctx.sm) ctx.sm.pause('保活会话退出').catch((e) => warn(`PAUSE 失败：${e.message}`));
      },
      onUp: (t) => log(`保活就绪，可对外服务 port=${t.port}`),
    });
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
      // 启动探测同时给 local_only 的静默期一个基线，避免刚起来就再探一次。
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

  // --- sub2api 接入：逐账号注册；网页后台新增托管账号时也走这里 ---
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

  // --- 健康循环 ---
  let running = false;             // 重叠保护：慢 tick 不叠加
  let tickCount = 0;
  const RECHECK_EVERY = 10;        // 不可达时每 10 个 tick 重试一次反向验证
  healthTimer = setInterval(async () => {
    if (running || ctx.shuttingDown) return;
    running = true;
    tickCount++;
    try {
      await registration.catch(() => {});
      // 账号之间互不依赖：分批并行，账号多时 tick 时长不随账号数线性增长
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

async function cmdGroups(cfg, args) {
  const groups = await s2.listGroups(cfg);
  if (args.flags.json) {
    process.stdout.write(JSON.stringify(groups, null, 2) + '\n');
    return;
  }
  log(`分组 ${groups.length} 个：`);
  log('  ID    平台          倍率   独占    状态      名称');
  for (const g of groups) {
    log(`  ${String(g.id).padEnd(5)} ${String(g.platform).padEnd(13)} x${String(g.rate_multiplier).padEnd(5)} ` +
        `${String(g.is_exclusive).padEnd(7)} ${String(g.status).padEnd(9)} ${g.name}`);
  }
  const usable = groups.filter((g) => g.platform === 'anthropic' || g.platform === 'composite');
  log('');
  log(usable.length
    ? `可放 anthropic 账号的分组：${usable.map((g) => `${g.id}(${g.name}/${g.platform})`).join('、')}`
    : '⚠️ 没有 anthropic 或 composite 分组——需要先建一个，否则账号入池也不会被调度');
}

/**
 * register：幂等注册。按 name 查重 → 建或改 → **以 sync-upstream 收尾**。
 * 最后那步不能省：账号模型列表为空 → 调度时被 isModelSupportedByAccount 过滤 → 零流量（§2.3a）。
 */
async function cmdRegister(cfg, args, account = mainAccount(cfg), { tag = '' } = {}) {
  const name = account.name;
  const prefix = tag ? `[${tag}] ` : '';
  const baseUrl = bridgeBaseUrl(cfg);
  const groupIds = account.groupIds;
  // codex 账号的状态放在 state.json 的子键下，不覆盖主账号记录
  const remember = (patch) => saveState(cfg, account.stateKey ? { [account.stateKey]: { ...(loadState(cfg)[account.stateKey] || {}), ...patch } } : patch);

  if (!groupIds.length && !args.flags.force) {
    throw new Error('sub2api.group_ids 为空。账号不属于任何分组就不会被调度——' +
                 '先跑 `groups` 选一个填进 config.json（或加 --force 强行继续）。');
  }

  log(`${prefix}账号名 ${name} · base_url ${baseUrl} · group_ids [${groupIds}]`);
  if (!cfg.bridge_secret) {
    warn(`${prefix}bridge_secret 为空：同机任何进程都能白嫖这个端点（§8）。生产务必设置。`);
  }

  // --- 拓扑预检（DESIGN.md §3）---
  // base_url 是从 **sub2api 服务器** 出发解析的。sub2api 在远端而这里填回环地址，
  // 它会去连自己的 localhost —— 必然打不通。这个检查能在建号之前就说清楚。
  const s2Host = (() => {
    try { return new URL(cfg.sub2api.base_url).hostname; } catch { return ''; }
  })();
  const s2IsRemote = s2Host && !['127.0.0.1', 'localhost', '::1'].includes(s2Host);
  const baseIsLoopback = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/.test(baseUrl);
  if (s2IsRemote && baseIsLoopback) {
    warn(`${prefix}管理地址使用域名，注册地址使用回环：仅凭域名无法判断是否同机。账号保持暂停，等待 sync-upstream 验证可达性。`);
  }

  const existing = await s2.findAccountByName(cfg, name, account.platform);
  let id;

  if (existing) {
    id = existing.id;
    if (cfg.sub2api.sync_models) await s2.setSchedulable(cfg, id, false);
    log(`${prefix}已存在账号 id=${id}，执行更新`);
    const patch = {
      credentials: { ...(existing.credentials || {}), api_key: cfg.bridge_secret || 'no-auth', base_url: baseUrl },
      concurrency: upstreamConcurrency(cfg),
      priority: cfg.sub2api.priority,
    };
    if (groupIds.length && cfg.sub2api.manage_existing_groups) patch.group_ids = groupIds;
    try {
      await s2.updateAccount(cfg, id, patch);
    } catch (err) {
      if (patch.group_ids && /HTTP 404/.test(err.message)) {
        warn(`${prefix}${err.message} — group_ids [${groupIds}] 在 sub2api 中不存在或已删除，已保留账号当前分组继续更新`);
        delete patch.group_ids;
        await s2.updateAccount(cfg, id, patch);
      } else {
        throw err;
      }
    }
    log(`${prefix}账号已更新`);
  } else {
    log(`${prefix}账号不存在，创建`);
    const created = await s2.createAccount(cfg, {
      name,
      platform: account.platform,
      type: 'apikey',
      credentials: { api_key: cfg.bridge_secret || 'no-auth', base_url: baseUrl },
      extra: {},
      concurrency: upstreamConcurrency(cfg),
      priority: cfg.sub2api.priority,
      rate_multiplier: 1.0,
      group_ids: [], // 先在分组外创建，暂停后再加入目标分组，避免首次创建的可调度窗口。
      auto_pause_on_expired: false,
      confirm_mixed_channel_risk: true,
      // 刻意不设任何配额字段：apikey 账号会走配额闸门，limit>0 才会卡（§2.3 闸门 4）
    });
    id = created && created.id;
    if (!id) throw new Error('建号响应缺少 id');
    remember({ account_id: id, account_name: name, base_url: baseUrl });
    await s2.setSchedulable(cfg, id, false);
    if (groupIds.length) {
      try {
        await s2.updateAccount(cfg, id, { group_ids: groupIds });
      } catch (err) {
        if (/HTTP 404/.test(err.message)) {
          throw new Error(`${err.message} — group_ids [${groupIds}] 可能包含 sub2api 中不存在或已删除的分组，请运行 groups 核对并修正配置`);
        }
        throw err;
      }
    }
    log(`${prefix}账号已创建 id=${id}`);
  }

  remember({ account_id: id, account_name: name, base_url: baseUrl });

  // 默认关闭通过 sub2api 管理接口自动同步/覆写 model_mapping（sub2api.sync_models=false），
  // 避免覆盖用户在 sub2api 中手动配置的模型列表（如在 openai 账号里保留 deepseek/gpt 等）。
  const reauthState = relayReauthState(cfg);
  let reachable = false;
  if (!cfg.sub2api.sync_models) {
    if (reauthState) {
      warn(`${prefix}当前账号 Mirasim 登录已失效（${reauthState.reason || 'refresh_rejected'}），账号将保持暂停，请先重新登录。`);
    } else {
      reachable = true;
      log(`${prefix}已关闭通过 sub2api 管理接口更新模型列表（sub2api.sync_models=false），保留 sub2api 侧的模型映射。`);
    }
  } else if (reauthState) {
    warn(`${prefix}跳过 sync-upstream：当前账号 Mirasim 登录已失效（${reauthState.reason || 'refresh_rejected'}），请先重新登录。`);
  } else {
    log(`${prefix}同步上游模型列表（sync-upstream，同时验证 sub2api → 桥接器 反向可达）…`);
    try {
      const { models: list } = await syncAccountModels(cfg, id, { account });
      log(`${prefix}模型列表 ${list.length} 个：${list.map((m) => m.model_id || m.id || m).slice(0, 12).join(', ')}`);
      if (list.length) {
        reachable = true;
      } else {
        warn(`${prefix}模型列表为空——账号会进池但拿不到任何流量。`);
      }
    } catch (err) {
      warn(`${prefix}sync-upstream 失败：${err.message}`);
      const deadNow = relayReauthState(cfg);
      if (deadNow) {
        warn(`${prefix}原因：当前账号 Mirasim 登录已失效（${deadNow.reason || 'refresh_rejected'}），需重新登录（非网络拓扑问题）。`);
      } else {
        warn(`${prefix}说明 sub2api 够不着桥接器（拓扑不对，或桥接器没在 listen），或上游暂时拒绝返回目录。`);
      }
    }
  }

  if (!reachable) {
    // 新建的账号默认就是 schedulable=true，必须立刻按住，别让它进池
    try {
      await s2.setSchedulable(cfg, id, false);
      warn(`${prefix}已把账号置为不可调度，避免异常账号进入调度池。`);
    } catch (err) {
      warn(`${prefix}⚠️ 连暂停都失败了（${err.message}）——请手动把账号 ${id} 停掉。`);
    }
  }

  remember({ account_id: id, reachable });
  return { id, reachable };
}

async function cmdPause(cfg) {
  const id = (await s2.findAccountByName(cfg, cfg.sub2api.account_name) || {}).id;
  if (!id) return fatal('找不到账号，先跑 register');
  const sm = new ScheduleState(cfg, id);
  const ok = await sm.pause('手动');
  if (!ok) process.exitCode = 1;
}

async function cmdResume(cfg) {
  const id = (await s2.findAccountByName(cfg, cfg.sub2api.account_name) || {}).id;
  if (!id) return fatal('找不到账号，先跑 register');
  const sm = new ScheduleState(cfg, id);
  if (cfg.sub2api.sync_models) {
    await syncAccountModels(cfg, id, { beforeWrite: () => sm.pause('手动恢复前更新模型映射') });
  }
  const ok = await sm.resume('手动');
  if (!ok) process.exitCode = 1;
}

/**
 * doctor：一次性把这台机器上所有会挡住部署的问题查出来。
 * 设计目标是「云端跑一条命令，就知道要改什么」——尤其是 Linux 侧那些
 * 在 Windows 上无法验证的项（进程名匹配、/proc 权限、凭证传递方式）。
 */
async function cmdDoctor(cfg, args) {
  const checks = [];
  const add = (name, level, detail, hint) => checks.push({ name, level, detail, hint });

  // --- 运行环境 ---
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

  // --- Mirasim 后端 ---
  const serverCjs = cfg.keepalive.server_cjs || defaultServerCjs();
  const hasServer = Boolean(serverCjs && fs.existsSync(serverCjs));
  add('server.cjs', hasServer ? 'OK' : 'FAIL', serverCjs || '(未找到)',
    hasServer ? null : '把 Mirasim 的 resources/server.cjs 路径填进 keepalive.server_cjs');

  // server.cjs claude 是在 PATH 里直接 exec `claude` 的（源码 vle→C__、fSn→qbv 已确认）。
  // 云端部署这一条最容易漏：装了 server.cjs 不代表有 claude CLI。
  {
    const probe = spawnSync('claude', ['--version'], { shell: true, encoding: 'utf8', timeout: 15000 });
    const ver = (probe.stdout || '').trim().split('\n')[0];
    add('claude CLI', probe.status === 0 ? 'OK' : 'FAIL',
      probe.status === 0 ? ver : 'PATH 里找不到 claude',
      probe.status === 0 ? null : '保活器靠它拉起会话：npm install -g @anthropic-ai/claude-code');
  }

  // --- 登录凭证 ---
  const settingPath = path.join(os.homedir(), '.mirasim', 'setting.json');
  if (fs.existsSync(settingPath)) {
    try {
      const s = JSON.parse(fs.readFileSync(settingPath, 'utf8'));
      const auth = s.auth || {};
      const hasTok = Boolean(auth.token);
      const hasRefresh = Boolean(auth.refreshToken);
      const hours = auth.exp ? Math.round((auth.exp * 1000 - Date.now()) / 3600000) : null;
      // access token 本来就是短命的，有 refresh_token 就会自动续期——别把它报成告警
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

  // --- 进程发现（Linux 上最容易出问题的一步）---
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

  // --- 凭证采集通道（Windows 与 Linux 可能不同）---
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

  // --- 端到端探测 ---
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
  // --- 桥接器自身 ---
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

  // --- sub2api ---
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

        // 模型列表一致性：建号时 sub2api 会自动填一批平台默认模型，
        // 那批和上游实际提供的往往对不上。多出来的部分是**危险的**——
        // sub2api 会把这些模型的请求路由过来，而上游根本没有，直接报错。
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

  // --- 拓扑一致性（§3.1 那个 502 的根因）---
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

  // --- 输出 ---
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

// ---------------------------------------------------------------------------
// CLI 分发
// ---------------------------------------------------------------------------

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0] || 'help';

  if (args.flags.version) return process.stdout.write(VERSION + '\n');
  if (cmd === 'help' || args.flags.help) return cmdHelp();

  const cfg = loadConfig(args);

  switch (cmd) {
    case 'login':
      return require('./scripts/account-login').login(cfg, args.flags);
    case 'accounts':
      process.stdout.write(JSON.stringify(require('./lib/login').listProfiles(path.dirname(path.resolve(cfg._config_path || path.join(__dirname, 'config.json')))), null, 2) + '\n');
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

if (require.main === module) main().catch((err) => fatal(err && err.stack ? err.stack : String(err)));
module.exports = { recentLogs, latencySummary, bumpHistory, recordLatency, bridgeBaseUrl, AccountHub, newAccountCtx, accountSummary, loadHostedAccount, configRoot, registerHubAccount, accountHealthTick, managedAccounts, sameModel, needsCCIdentity, noteServedModel, VERSION, DEFAULT_CONFIG, deepMerge, validateConfig, resolveAgentEnv, resolveTarget,
  targetCache, invalidateTarget, createBridgeServer, mergedHeaders, readStreamText,
  requestUpstream, ScheduleState, s2, cmdRegister, cmdDoctor, loadState, saveState,
   modelFamily, isModelAllowed, catalogRows, replaceCatalogRows, summarizeModelResponse, diagnosticTarget, diagnosticRequest,
  getDiagnosticCatalog, checkDiagnosticModel, cmdModels, cmdTest, cmdProbeShape, probeShapeVariants, getRelay, relaySettingPath, probeUpstream, createShutdownHandler, syncAccountModels, refreshQuota, refreshSpaceCredit, refreshMembership, runWindowKeeper, sanitizeMessagesRequest,
  fetchRoster, classifyUpstreamFailure, summarizeRoster, rosterIds, modelInfo, bareModelId,
  getSpaceGateway, usesRelayApi, spaceSessionKey, rememberSpaceSession, validateSpaceConfig, SPACE_AGENT_BASELINE_TOKENS,
  effectiveConcurrency, effectiveInterval, upstreamConcurrency, validateLocalOnly,
  summarizeCredit, summarizeNodes, summarizeSpaceLedger, isNodeId, fetchSpaceCredit, spaceCreditPath, setSpacePool, SPACE_POOLS, fetchSpaceMembers, deleteSpace, spaceOwnerTransfer };
