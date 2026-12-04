'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const crypto = require('node:crypto');
const { execFileSync, spawn } = require('node:child_process');
const { VERSION } = require('./config');
const { ts, log, warn } = require('./log');
const { catalogRows } = require('./models');

const IS_WIN = process.platform === 'win32';
const SELF_SCRIPT = 'mirasim-bridge';

const AGENT_SETTINGS_RE = /mirasim-[A-Za-z0-9_-]*settings[A-Za-z0-9_.-]*\.json/i;
const AGENT_ENV_MARKER = 'ANTHROPIC_BASE_URL';   // 备用通道：个别启动方式可能内联

function tokenFingerprint(tok) {
  if (!tok) return null;
  return crypto.createHash('sha256').update(tok).digest('hex').slice(0, 12);
}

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

/** Linux：收集这些 PID 持有的 socket inode。 */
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
  const bytes = [];
  for (let g = 0; g < 4; g++) {
    const grp = hex.slice(g * 8, g * 8 + 8);
    for (let i = 6; i >= 0; i -= 2) bytes.push(parseInt(grp.slice(i, i + 2), 16));
  }
  if (bytes.every((v) => v === 0)) return '::';
  if (bytes.slice(0, 15).every((v) => v === 0) && bytes[15] === 1) return '::1';
  if (bytes.slice(0, 10).every((v) => v === 0) && bytes[10] === 0xff && bytes[11] === 0xff) {
    return `::ffff:${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`;
  }
  const parts = [];
  for (let i = 0; i < 16; i += 2) parts.push(((bytes[i] << 8) | bytes[i + 1]).toString(16));
  return parts.join(':');
}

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

/** 定位 Mirasim 进程并返回它自己监听的回环端口（按 PID 收窄，不做全端口扫）。 */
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
    if (exclude.has(port)) continue;
    if (!isLoopbackReachable(p.addr)) continue;
    seen.add(port);
    candidates.push({ port, pid: Number(p.pid), addr: String(p.addr) });
  }
  candidates.sort((a, b) => a.port - b.port);
  return { procs, pids, candidates };
}

/** 从一段文本里抠 env 变量（内联 JSON 或 `NAME=value` 两种写法都认） */
function pickEnvVar(text, name) {
  const json = text.match(new RegExp(`"${name}"\\s*:\\s*"([^"]*)"`));
  if (json) return json[1];
  const bare = text.match(new RegExp(`(?:^|\\s)${name}=([^\\s"']+)`));
  return bare ? bare[1] : null;
}

/** 从命令行里取出 `--settings <path>` 指向的 mirasim 临时设置文件路径 */
function extractSettingsPath(cmd) {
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
      ...(withSecret ? { token: token || null } : {}),
    };
  };

  // 1. --settings <临时文件>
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

function defaultServerCjs() {
  if (IS_WIN) {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(base, 'Programs', '@mirasimdesktop', 'resources', 'server.cjs');
  }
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
  constructor(cfg, hooks = {}, deps = {}) {
    this.cfg = cfg;
    this.hooks = hooks;                 // {onUp(target), onDown(reason)}
    this.resolveTarget = deps.resolveTarget || hooks.resolveTarget;
    this.invalidateTarget = deps.invalidateTarget || hooks.invalidateTarget;
    this.probeUpstream = deps.probeUpstream || hooks.probeUpstream;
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
    this.invalidateTarget?.();

    this.child = spawn(
      process.execPath,
      [this.serverCjs, 'claude', '-p', '--verbose',
        '--input-format', 'stream-json', '--output-format', 'stream-json'],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
    );
    log(`保活会话已拉起 pid=${this.child.pid}（stdin 保持打开且永不写入）`);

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
      this.invalidateTarget?.();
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
      this.invalidateTarget?.();
      const t = this.resolveTarget?.(this.cfg, { preferPid: pid, maxAgeMs: 0, strict: true });
      if (t && t.is_keepalive) {
        const probe = await this.probeUpstream(t, '/v1/models', this.cfg);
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
        return;
      }
      setTimeout(tick, 2000);
    };
    setTimeout(tick, 2000);
  }

  noteUpstreamAuthFail() {
    if (this.stopping) return;
    this.authFails++;
    const th = this.cfg.keepalive.authfail_respawn_threshold;
    warn(`保活会话上游 401（连续 ${this.authFails}/${th}）`);
    if (this.authFails >= th && this.child) {
      warn('凭证疑似失效，主动重启保活会话');
      this.ready = false;
      this.authFails = 0;
      try { this.child.kill(); } catch { /* 已退 */ }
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
    try { this.child.stdin.end(); } catch { /* 已关 */ }
    const c = this.child;
    setTimeout(() => { try { c.kill(); } catch { /* 已退 */ } }, 3000);
  }
}

module.exports = {
  IS_WIN,
  AGENT_SETTINGS_RE,
  AGENT_ENV_MARKER,
  tokenFingerprint,
  winFindProcesses,
  winListenPorts,
  winListenPortsNetstat,
  linuxFindProcesses,
  linuxSocketInodes,
  hexToIPv4,
  hexToIPv6,
  parseProcNetTcpText,
  parseProcNetTcpFile,
  linuxListenPorts,
  isLoopbackReachable,
  listCandidatePorts,
  pickEnvVar,
  extractSettingsPath,
  resolveAgentEnv,
  winFindAgentProcesses,
  linuxFindAgentProcesses,
  findAgentProcesses,
  classifyResponse,
  probeModels,
  probeAll,
  scanOnce,
  chooseProxyPort,
  defaultServerCjs,
  KeepaliveSupervisor,
};
