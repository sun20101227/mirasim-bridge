'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { ts, warn, fatal } = require('./log');
const { validateEndpoint } = require('./relay');
const windowKeeper = require('./window-keeper');
const { isNodeId } = require('./space-credit');

const ROOT_DIR = path.resolve(__dirname, '..');
const VERSION = '0.11.1';

/** Translated 404 model_unavailable 的自动降级步骤，按顺序尝试。见 constraints.translation_fallbacks。 */
const TRANSLATION_FALLBACK_STEPS = ['adaptive-thinking', 'max-tokens-8192', 'remove-reasoning'];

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
  const cfgPath = explicit || path.join(ROOT_DIR, 'config.json');
  if (fs.existsSync(cfgPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, ''));
      if (!isPlainObject(parsed)) throw new Error('config must be an object');
      cfg = deepMerge(cfg, parsed);
      cfg._config_path = cfgPath;
    } catch {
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
  if (cfg.backend === 'space' && !cfg._spaceGateway && typeof globalThis.WebSocket !== 'function') {
    throw new Error(`backend=space 需要内置 WebSocket（Node >= 22），当前运行时为 ${process.version}`);
  }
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

function configRoot(cfg) {
  return path.dirname(path.resolve(cfg._config_path || path.join(ROOT_DIR, 'config.json')));
}

function bridgeBaseUrl(cfg) {
  const pub = String(cfg.sub2api.public_base_url || '').trim();
  if (pub) return pub.replace(/\/+$/, '');
  return `http://127.0.0.1:${cfg.listen.port}`;   // 无 /v1、无尾斜杠（§2.5）
}

function relaySettingPath(cfg) {
  const file = cfg.relay.setting_json;
  return file ? path.resolve(path.dirname(cfg._config_path || path.join(ROOT_DIR, 'config.json')), file)
    : path.join(os.homedir(), '.mirasim', 'setting.json');
}

/** relay 和 space 都走 Mirasim 自己的 API（额度、会员、roster、space-credit）。 */
const usesRelayApi = (cfg) => cfg.backend === 'relay' || cfg.backend === 'space';

function statePath(cfg) {
  return path.join(cfg._config_path ? path.dirname(path.resolve(cfg._config_path)) : ROOT_DIR, 'state.json');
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

/** 定长比较，避免 !== 的时序侧信道 */
function secretMatches(given, expected) {
  const a = Buffer.from(String(given || ''), 'utf8');
  const b = Buffer.from(String(expected || ''), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/** Build a validated independent-profile config derived from the main bridge config. */
function profileConfig(base, name, flags = {}) {
  const cfg = deepMerge(deepMerge({}, DEFAULT_CONFIG), base);
  delete cfg._config_path;
  cfg.backend = 'relay';
  cfg.keepalive.enabled = false;
  cfg.window_keeper = { ...cfg.window_keeper, enabled: false, state_id: '' };
  cfg.relay.setting_json = 'setting.json';
  cfg.sub2api.account_name = flags['account-name'] || `${base.sub2api?.account_name || 'mirasim-cloud'}-${name}`;
  if (cfg.sub2api.account_name === base.sub2api?.account_name) throw Error('新账号必须使用不同的 sub2api 账号名');
  cfg.sub2api.public_base_url = flags['public-base-url'] || '';
  if (!cfg.sub2api.public_base_url) throw Error('请用 --public-base-url 指定新账号桥接器地址，避免覆盖原端点');
  cfg.listen.port = flags.port === undefined ? 8787 : Number(flags.port);
  if (flags['group-id'] !== undefined) cfg.sub2api.group_ids = [Number(flags['group-id'])];
  cfg.bridge_secret = crypto.randomBytes(32).toString('hex');
  cfg.forward.failure_log = 'requests.log';
  validateConfig(cfg);
  return cfg;
}

module.exports = {
  ROOT_DIR,
  VERSION,
  TRANSLATION_FALLBACK_STEPS,
  DEFAULT_CONFIG,
  isPlainObject,
  deepMerge,
  parseArgs,
  loadConfig,
  validateSpaceConfig,
  validateLocalOnly,
  validateConfig,
  profileConfig,
  effectiveConcurrency,
  effectiveInterval,
  upstreamConcurrency,
  configRoot,
  bridgeBaseUrl,
  relaySettingPath,
  usesRelayApi,
  statePath,
  loadState,
  saveState,
  secretMatches,
};
