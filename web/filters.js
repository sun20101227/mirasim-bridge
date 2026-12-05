import { state, identity, sameAccount } from './state.js';
import { $, node, fmtUnits, label, getDoc } from './dom.js';

export const FLAG_LABELS = {
  unavailable: '状态读取失败',
  quota_exhausted: '个人额度已耗尽',
  low_quota: '个人额度不超过 10%',
  expired: '历史套餐已到期',
  expiring: '历史套餐三天内到期',
  cooldown: '上游退避中',
  unreachable: 'sub2api 连不上',
  upstream: '上游未连通',
  reauth: '登录失效，需要重新登录',
};

export function personalRemainingPct(q) {
  if (!q?.available || q.stale || q.unmetered) return null;
  const global = (q.windows || []).filter((w) => !w.model_scoped && typeof w.remaining_percent === 'number' && Number.isFinite(w.remaining_percent));
  if (!global.length) return null;
  return Math.min(...global.map((w) => w.remaining_percent));
}

export function spaceIsPaying(sc) {
  return Boolean(sc?.available && !sc.stale && sc.active_payer === 'space' && Number(sc.total_balance) > 0);
}

export function accountFlags(row, now = Date.now()) {
  if (row.error) return ['unavailable'];
  const a = row.summary || {}, m = a.membership, q = a.quota, sc = a.space_credit, flags = [];
  if (a.needs_reauth || a.relay?.needs_reauth) flags.push('reauth');
  const spacePaying = spaceIsPaying(sc);
  const pct = personalRemainingPct(q);
  const personalExhausted = Boolean((q?.available && !q.stale && !q.unmetered && q.account_exhausted) || a.last_probe_failure?.kind === 'quota');
  if (personalExhausted && !spacePaying) flags.push('quota_exhausted');
  else if (pct !== null && pct <= 10 && !spacePaying) flags.push('low_quota');
  if (m?.available && !m.stale) {
    const expiry = Date.parse(m.expires_at);
    if (Number.isFinite(expiry)) {
      if (expiry <= now) flags.push('expired');
      else if (expiry - now <= 3 * 86400000) flags.push('expiring');
    }
  }
  if (a.backoff_sec_left > 0) flags.push('cooldown');
  if (a.sub2api?.managed && !a.sub2api.reachable) flags.push('unreachable');
  if (a.relay && !a.relay.ready && !flags.includes('reauth') && !flags.includes('quota_exhausted')) flags.push('upstream');
  return flags;
}

export function filterAccounts(rows, query = '', filter = 'all', order = 'default') {
  const wanted = query.trim().toLocaleLowerCase();
  const result = rows.filter((r) => {
    const a = r.summary || {}, flags = accountFlags(r);
    const text = [r.target, r.account, a.account_name, a.membership?.plan, ...(a.group_ids || [])].join(' ').toLocaleLowerCase();
    return (!wanted || text.includes(wanted)) && (
      filter === 'all' || !filter
      || (filter === 'issues' && flags.length > 0)
      || (filter === 'paused' && (a.hold || a.sub2api?.schedulable === 'off'))
      || (filter === 'space_funded' && Boolean(a.space_credit?.available && !a.space_credit.stale && Number(a.space_credit.total_balance) > 0))
      || flags.includes(filter)
    );
  });
  if (order === 'name') result.sort((a, b) => label(a).localeCompare(label(b)));
  if (order === 'quota') result.sort((a, b) => {
    const score = (r) => {
      if (r.error) return -2;
      const pct = personalRemainingPct(r.summary?.quota);
      return pct === null ? -1 : pct;
    };
    return score(b) - score(a) || label(a).localeCompare(label(b));
  });
  if (order === 'expiry') result.sort((a, b) => {
    const expiry = (r) => (r.error || r.summary?.membership?.stale ? Infinity : (Date.parse(r.summary?.membership?.expires_at) || Infinity));
    return expiry(a) - expiry(b) || label(a).localeCompare(label(b));
  });
  if (order === 'issues') result.sort((a, b) => accountFlags(b).length - accountFlags(a).length || label(a).localeCompare(label(b)));
  return result;
}

export function visibleAccounts() {
  return filterAccounts(
    state.fleet.rows,
    $('account-search')?.value || '',
    $('account-filter')?.value || 'all',
    $('account-sort')?.value || 'default'
  );
}

/** Sort key for the model table: id | family | state | latency | effort | quota. */
export function sortModels(rows, order = 'default') {
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : Infinity);
  const stateRank = (m) => (m.enabled ? 0 : m.blocked || m.filtered ? 2 : 1);
  const result = rows.slice();
  const byId = (a, b) => a.id.localeCompare(b.id);
  if (order === 'id') result.sort(byId);
  else if (order === 'state') result.sort((a, b) => stateRank(a) - stateRank(b) || byId(a, b));
  else if (order === 'latency') result.sort((a, b) => num(a.latency?.total_p50_ms) - num(b.latency?.total_p50_ms) || byId(a, b));
  else if (order === 'effort') result.sort((a, b) => (b.effort?.length || 0) - (a.effort?.length || 0) || byId(a, b));
  else if (order === 'context') result.sort((a, b) => (b.context_window || 0) - (a.context_window || 0) || byId(a, b));
  else if (order === 'quota') result.sort((a, b) => num(a.quota_factor) - num(b.quota_factor) || byId(a, b));
  return result;
}

export function filterModels(rows, query = '', filter = 'all', family = '', scope = state.selection.selected) {
  const wanted = query.trim().toLocaleLowerCase();
  return rows.filter((m) => {
    const result = state.models.testResults.get(identity(scope) + '|' + m.id);
    return (!wanted || m.id.toLocaleLowerCase().includes(wanted))
      && (!family || family === 'all' || m.family === family)
      && (filter === 'all' || !filter
        || (filter === 'enabled' && m.enabled)
        || (filter === 'disabled' && !m.enabled)
        || (filter === 'tested_failed' && result && !result.pending && (result.error || result.result?.ok === false)));
  });
}

export function diagnosticReport(now = Date.now()) {
  const number = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, v) : null);
  const date = (v) => { const n = typeof v === 'string' ? Date.parse(v) : NaN; return Number.isFinite(n) ? new Date(n).toISOString() : null; };
  return {
    schema: 1,
    exported_at: new Date(now).toISOString(),
    snapshot_at: date(state.fleet.loadedAt),
    version: /^\d+\.\d+\.\d+$/.test(state.fleet.bridgeVersion || '') ? state.fleet.bridgeVersion : null,
    note: 'Cached status only; account names/addresses/keys/tokens/raw logs are excluded. No probes were sent.',
    accounts: state.fleet.rows.map((r, index) => {
      const a = r.summary || {}, q = a.quota || {}, m = a.membership || {}, result = state.connection.results.get(identity(r));
      return {
        ref: 'account-' + (index + 1),
        current: sameAccount(r),
        unavailable: Boolean(r.error),
        flags: accountFlags(r, now),
        schedulable: ['on', 'off', 'unknown', 'unmanaged'].includes(a.sub2api?.schedulable) ? a.sub2api.schedulable : 'unknown',
        hold: Boolean(a.hold),
        reachable: Boolean(a.sub2api?.reachable),
        inflight: number(a.inflight),
        membership: { available: Boolean(m.available), stale: Boolean(m.stale), expires_at: date(m.expires_at), observed_at: date(m.observed_at) },
        quota: {
          available: Boolean(q.available),
          stale: Boolean(q.stale),
          observed_at: date(q.observed_at),
          unmetered: Boolean(q.unmetered),
          windows: (q.windows || []).filter((w) => ['5h', '7d', '7d_claude', '7d_fable'].includes(w.name)).map((w) => ({
            name: w.name, remaining_percent: number(w.remaining_percent), reset_at: date(w.reset_at), model_scoped: Boolean(w.model_scoped),
          })),
        },
        counters: Object.fromEntries(['total', 'ok', 'err', 'rejected', 'fallback'].map((k) => [k, number(a.counters?.[k])])),
        relay: {
          ready: a.relay?.ready === true,
          probe_kind: ['quota', 'rate_limit', 'auth', 'server', 'error'].includes(a.last_probe_failure?.kind) ? a.last_probe_failure.kind : null,
          probe_status: number(a.last_probe_failure?.status),
          retry_after_sec: number(a.last_probe_failure?.retry_after_sec),
          roster_version: typeof a.roster?.version === 'string' ? a.roster.version.slice(0, 64) : null,
        },
        connection: result ? {
          checked_at: date(result.checked_at),
          bridge_ok: result.bridge?.ok === true,
          sub2_ok: typeof result.sub2api?.ok === 'boolean' ? result.sub2api.ok : null,
          status: number(result.bridge?.status),
          elapsed_ms: number(result.bridge?.elapsed_ms),
          model_count: number(result.bridge?.model_count),
        } : null,
      };
    }),
  };
}

export function csvCell(value) {
  let text = value == null ? '' : String(value);
  if (/^[\s]*[=+@-]/.test(text)) text = "'" + text;
  return '"' + text.replace(/"/g, '""') + '"';
}

export function versionNewer(a, b) {
  const pa = String(a || '').split('.').map(Number), pb = String(b || '').split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  return false;
}

export function quotaLevel(pct) {
  return pct == null ? '' : pct < 10 ? 'bad' : pct < 30 ? 'warn' : 'ok';
}

export function quotaMini(quota, spaceCredit) {
  const doc = getDoc();
  const box = node('div', '', 'quota-mini');
  if (!quota || !quota.available || quota.stale) {
    box.append(node('span', quota?.stale ? '个人额度待更新' : '个人额度未知', 'hint'));
  } else if (quota.unmetered) {
    box.append(node('span', '个人：不计量', 'hint'));
  } else {
    for (const w of (quota.windows || []).filter((winItem) => !winItem.model_scoped).slice(0, 2)) {
      const line = node('div', '', 'mini-line');
      line.dataset.level = quotaLevel(w.remaining_percent);
      const labelText = w.name === 'personal' ? '个人' : `个人 ${w.name}`;
      const valText = w.remaining_percent == null
        ? (w.remaining != null ? `余 ${fmtUnits(w.remaining)}` : '?')
        : (w.remaining != null && w.budget != null ? `${fmtUnits(w.remaining)}/${fmtUnits(w.budget)} (${w.remaining_percent}%)` : `${w.remaining_percent}%`);
      line.append(node('span', labelText), node('b', valText));
      const meter = node('div', '', 'meter');
      const fill = doc.createElement('i');
      if (fill.style) fill.style.width = Math.max(0, Math.min(100, w.remaining_percent ?? 0)) + '%';
      meter.append(fill);
      line.append(meter);
      box.append(line);
    }
  }
  if (spaceCredit?.available && !spaceCredit.stale) {
    const line = node('div', '', 'mini-line');
    line.dataset.level = spaceCredit.active_payer === 'space' && Number(spaceCredit.total_balance) > 0 ? 'ok' : '';
    const bal = Number(spaceCredit.total_balance || 0);
    const spaceText = !spaceCredit.space_count
      ? '无空间'
      : bal > 0
        ? `余 ${fmtUnits(bal)}${spaceCredit.active_payer === 'space' ? ' · 付费中' : ''}`
        : '未充值';
    line.append(node('span', '空间'), node('b', spaceText));
    box.append(line);
  }
  return box;
}
