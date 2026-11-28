'use strict';
// Mirasim budgets use provider units, not USD and not sub2api billing quotas.
const BEGIN = '[mirasim-quota]';
const END = '[/mirasim-quota]';

function finite(value) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return Number.isFinite(n) ? n : null;
}

function percent(value) {
  const n = finite(value);
  return n === null ? null : Math.max(0, Math.min(100, Math.round(n * 10) / 10));
}

function resetIso(value) {
  const n = finite(value);
  const date = n !== null ? new Date(n < 1e12 ? n * 1000 : n) : new Date(value);
  return Number.isFinite(date.getTime()) && date.getTime() > 0 ? date.toISOString() : null;
}

function roundUnits(value) {
  return value === null ? null : Math.round(value * 100) / 100;
}

function summarizeLimits(raw, now = Date.now()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('Invalid Mirasim limits response');
  const hasWindowList = Array.isArray(raw.windows) || Array.isArray(raw.limits);
  const topBalance = finite(raw.balance ?? raw.remaining ?? raw.remaining_credit ?? raw.credit ?? raw.credits);
  const topBudget = finite(raw.budget ?? raw.quota ?? raw.limit ?? raw.funded ?? raw.total);
  const topUsed = finite(raw.used ?? raw.spent);
  const hasTopCredit = topBalance !== null || (topBudget !== null && topBudget > 0);
  if (!hasWindowList && !hasTopCredit && raw.unmetered !== true) throw Error('Invalid Mirasim limits response');

  const rows = Array.isArray(raw.windows) ? raw.windows : Array.isArray(raw.limits) ? raw.limits : [];
  const windows = rows.filter((w) => w && typeof w.name === 'string' && /^[a-zA-Z0-9_.:-]{1,96}$/.test(w.name)).map((w) => {
    const budget = finite(w.budget ?? w.limit ?? w.quota ?? w.total);
    const used = finite(w.used ?? w.spent);
    const reportedBalance = finite(w.remaining ?? w.balance);
    const usedPercent = percent(w.used_percent ?? w.usedPercentage);
    const reportedRemaining = percent(w.remaining_percent ?? w.remainingPercentage);
    const derivedUsed = usedPercent ?? (budget !== null && budget > 0 && used !== null ? percent(used / budget * 100) : null);
    const remainingPercent = reportedRemaining ?? (derivedUsed === null ? null : percent(100 - derivedUsed));
    const remaining = reportedBalance !== null ? Math.max(0, reportedBalance)
      : (budget !== null && budget > 0 && used !== null ? Math.max(0, budget - used) : null);
    const exhausted = remainingPercent !== null ? remainingPercent <= 0
      : reportedBalance !== null ? reportedBalance <= 0
      : Boolean(budget > 0 && used !== null && used >= budget);
    const status = typeof w.status === 'string' ? w.status : exhausted ? 'limit_reached' : null;
    return { name: w.name, model_scoped: w.model_scoped === true,
      used, budget, remaining, used_percent: derivedUsed, remaining_percent: remainingPercent,
      reset_at: resetIso(w.reset_at), status, exhausted };
  });

  if (!windows.length && hasTopCredit) {
    const budget = topBudget ?? (topBalance !== null && topUsed !== null ? topBalance + topUsed : null);
    const remaining = topBalance !== null ? Math.max(0, topBalance)
      : (budget !== null && topUsed !== null ? Math.max(0, budget - topUsed) : null);
    const used = topUsed !== null ? topUsed : (budget !== null && remaining !== null ? Math.max(0, budget - remaining) : null);
    const remainingPercent = budget !== null && budget > 0 && remaining !== null ? percent(remaining / budget * 100) : null;
    const usedPercent = remainingPercent !== null ? percent(100 - remainingPercent) : null;
    const exhausted = remaining !== null ? remaining <= 0 : (remainingPercent !== null ? remainingPercent <= 0 : false);
    windows.push({
      name: 'personal', model_scoped: false,
      used, budget, remaining, used_percent: usedPercent, remaining_percent: remainingPercent,
      reset_at: resetIso(raw.reset_at), status: typeof raw.status === 'string' ? raw.status : exhausted ? 'limit_reached' : null,
      exhausted,
    });
  }

  const globalWindows = windows.filter((w) => !w.model_scoped);
  const primary = globalWindows.find((w) => w.exhausted)
    || globalWindows.slice().sort((a, b) => (a.remaining_percent ?? 101) - (b.remaining_percent ?? 101))[0]
    || null;
  const accountExhausted = globalWindows.some((w) => w.exhausted);

  return {
    ledger: 'personal',
    source: 'Mirasim /v1/limits',
    observed_at: new Date(now).toISOString(),
    available: windows.length > 0 || raw.unmetered === true,
    unmetered: raw.unmetered === true,
    paid: typeof raw.paid === 'boolean' ? raw.paid : null,
    suspended: raw.suspended === true,
    degraded: raw.degraded === true,
    status: raw.status || null,
    account_exhausted: accountExhausted,
    personal: primary ? {
      window: primary.name,
      remaining: primary.remaining,
      used: primary.used,
      budget: primary.budget,
      remaining_percent: primary.remaining_percent,
      exhausted: primary.exhausted,
      reset_at: primary.reset_at,
    } : null,
    windows,
  };
}

function quotaNote(snapshot, { stale = false, now = Date.now(), membership, spaceCredit } = {}) {
  const rows = [BEGIN, 'Mirasim 上游额度（非美元/非 sub2 计费余额；个人额度与空间额度分开记账）'];
  if (membership?.available && !membership.stale) {
    rows.push(`账号方案: ${membership.plan}${membership.expires_at ? `；到期 ${membership.expires_at}` : ''}`);
  }
  rows.push('【个人额度（Personal · /v1/limits）】');
  if (stale || !snapshot?.available) rows.push('当前查询失败或额度未知；请勿把旧值当作实时剩余额度。');
  if (snapshot?.observed_at) {
    rows.push(`采样时间: ${snapshot.observed_at}`);
    if (snapshot.paid === true) rows.push('上游标记: paid');
    if (snapshot.paid === false) rows.push('上游标记: free');
    if (snapshot.unmetered) rows.push('上游标记: 不计量');
    if (snapshot.suspended) rows.push('上游标记: 账号暂停');
    if (snapshot.degraded) rows.push('上游标记: 服务降级');
    if (!stale) for (const w of snapshot.windows) {
      const unitDetail = w.remaining !== null && w.budget !== null
        ? ` (${roundUnits(w.remaining)}/${roundUnits(w.budget)} 上游单位${w.used !== null ? `，已用 ${roundUnits(w.used)}` : ''})`
        : (w.remaining !== null ? ` (${roundUnits(w.remaining)} 上游单位)` : '');
      const value = w.remaining_percent === null
        ? (w.remaining === null ? '上限未知' : `剩余 ${roundUnits(w.remaining)} 上游单位`)
        : `剩余 ${w.remaining_percent}%${unitDetail}`;
      rows.push(`${w.name}${w.model_scoped ? '（模型专用）' : ''}: `
        + value
        + (w.status ? `；状态 ${w.status}` : '')
        + (w.reset_at ? `；重置 ${w.reset_at}` : ''));
    }
  } else rows.push(`检查时间: ${new Date(now).toISOString()}`);
  if (spaceCredit?.available && !spaceCredit.stale) {
    rows.push('【空间额度（Space · /v2/machines）】');
    if (!spaceCredit.spaces?.length) {
      rows.push('当前账号没有可见的空间或机器');
    } else {
      const payerText = spaceCredit.active_payer === 'space'
        ? `当前由空间付费（${spaceCredit.active_node_name || spaceCredit.active_node_id}）`
        : '当前回落个人额度付费';
      rows.push(`总余额: ${roundUnits(spaceCredit.total_balance)} / ${roundUnits(spaceCredit.total_funded)} 上游单位（已用 ${roundUnits(spaceCredit.total_used)}）；${payerText}`);
      for (const s of spaceCredit.spaces.slice(0, 6)) {
        const name = s.name || s.node_id;
        if (s.balance === null || s.balance === undefined) {
          rows.push(`${name} (${s.node_id}): 余额未知${s.error ? `（${s.error}）` : ''}`);
        } else {
          rows.push(`${name} (${s.node_id}): 剩余 ${roundUnits(s.balance)}/${roundUnits(s.funded ?? 0)} 上游单位（已用 ${roundUnits(s.used ?? 0)}）；${s.payer === 'space' ? '空间付费' : '个人付费'}`);
        }
      }
    }
  }
  rows.push(END);
  return rows.join('\n');
}

function mergeQuotaNote(notes, block) {
  const text = typeof notes === 'string' ? notes : '';
  const begin = text.indexOf(BEGIN), end = text.indexOf(END, begin);
  if (begin >= 0 && end >= begin) return text.slice(0, begin) + block + text.slice(end + END.length);
  if (begin >= 0 || text.includes(END)) throw Error('Incomplete mirasim quota note markers; preserve manual notes and repair markers first');
  return text + (text && !text.endsWith('\n') ? '\n' : '') + block;
}

module.exports = { summarizeLimits, quotaNote, mergeQuotaNote };
