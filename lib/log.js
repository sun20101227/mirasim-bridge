'use strict';

const fs = require('node:fs');
const path = require('node:path');

function ts() {
  return new Date().toISOString();
}

// 最近 400 行日志留在内存里，供网页“运行日志”查看（日志本来就不打印密钥/凭证/对话内容）
const LOG_RING = [];
function pushLog(line) {
  LOG_RING.push(line);
  if (LOG_RING.length > 400) LOG_RING.splice(0, LOG_RING.length - 400);
}
function recentLogs(limit = 200) {
  return LOG_RING.slice(-Math.max(1, Math.min(400, Number(limit) || 200)));
}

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
const failureLogQueues = new Map();

function enqueueFailureWrite(p, task) {
  const prev = failureLogQueues.get(p) || Promise.resolve();
  const next = prev.then(task, task);
  const tail = next.catch(() => {});
  failureLogQueues.set(p, tail);
  tail.finally(() => { if (failureLogQueues.get(p) === tail) failureLogQueues.delete(p); });
  return next;
}

function flushFailureLogs() {
  return Promise.allSettled([...failureLogQueues.values()]);
}

function logFailure(cfg, entry) {
  if (!cfg.forward.log_failures) return;
  try {
    const p = path.resolve(cfg.forward.failure_log);
    const line = JSON.stringify({ ts: ts(), ...entry }) + '\n';
    return enqueueFailureWrite(p, async () => {
      try {
        // 单文件轮转，防无界增长（content 量小但架不住长年累月）
        const st = await fs.promises.stat(p).catch(() => null);
        if (st && st.size > 5 * 1024 * 1024) {
          try { await fs.promises.rename(p, p + '.1'); } catch { /* 轮转失败照样继续写 */ }
        }
        await fs.promises.appendFile(p, line, { mode: 0o600 });
      } catch { /* 日志写失败不影响转发主路径 */ }
    });
  } catch { /* 日志写失败不影响转发主路径 */ }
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

module.exports = {
  LOG_RING,
  ts,
  pushLog,
  recentLogs,
  log,
  warn,
  fatal,
  truncLog,
  logFailure,
  flushFailureLogs,
  bumpHistory,
  recordLatency,
  percentile,
  latencySummary,
};
