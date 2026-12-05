import { state, identity, sameAccount, beginRead } from './state.js';
import {
  $, node, pill, empty, renderChanged, markRefreshed, cardState, notice, ask, stat, ms, relative, fmtUnits, label,
  syncAccountSwitcher, formWritable, SCHED, getDoc, getURL, getSetTimeout,
} from './dom.js';
import { api, scoped, guarded } from './api.js';
import {
  accountFlags, visibleAccounts, diagnosticReport, quotaLevel, quotaMini, spaceIsPaying, FLAG_LABELS,
} from './filters.js';

export const CHECK_JOB = {
  verb: '检测',
  run: async (item) => {
    const fn = state.hooks.checkConnection;
    const r = await fn(item.target, item.account);
    return {
      state: !r.ok ? 'failed' : r.sub2api.ok === true ? 'passed' : 'partial',
      message: `${r.bridge.ok ? 'bridge 已通' : 'bridge 未通'} · ${r.sub2api.ok === true ? 'sub2api 已通' : r.sub2api.ok === false ? 'sub2api 未通' : 'sub2api 未注册/未测试'}`,
    };
  },
};

export function pickedRows() {
  return state.fleet.rows.filter((r) => state.fleet.picked.has(identity(r)));
}

export function renderPicked() {
  const n = state.fleet.picked.size;
  const visible = visibleAccounts();
  const visiblePicked = visible.filter((r) => state.fleet.picked.has(identity(r))).length;
  const countEl = $('bulk-count');
  if (countEl) countEl.textContent = n ? `已选 ${n} 个` : '勾选账号后可批量操作';
  const island = $('bulk-island');
  if (island && island.dataset) island.dataset.active = n > 0 ? 'true' : 'false';
  for (const id of ['bulk-pause', 'bulk-resume', 'bulk-check', 'bulk-settings', 'bulk-models', 'bulk-clear']) {
    const el = $(id);
    if (el) el.disabled = !n;
  }
  const pickAll = $('pick-all');
  if (pickAll) {
    pickAll.checked = visible.length > 0 && visiblePicked === visible.length;
    pickAll.indeterminate = visiblePicked > 0 && visiblePicked < visible.length;
  }
}

export function renderBatch() {
  const box = $('fleet-checks'), task = state.fleet.batchCheck;
  const stopBtn = $('stop-checks'), retryBtn = $('retry-checks'), progress = $('batch-progress');
  if (stopBtn) stopBtn.hidden = !task?.running;
  if (retryBtn) retryBtn.hidden = Boolean(task?.running) || !task?.items.some((i) => i.state === 'failed');
  if (!task) return;
  const done = task.items.filter((i) => ['passed', 'partial', 'failed'].includes(i.state)).length;
  const verb = task.verb || '检测';
  if (progress) {
    progress.textContent = `${task.running ? (task.cancelled ? '正在停止' : `正在${verb}`) : (task.cancelled ? '已停止' : `${verb}完成`)} · ${done} / ${task.items.length} · 失败 ${task.items.filter((i) => i.state === 'failed').length}`;
  }
  renderChanged(box, task.items.map((i) => [identity(i), i.state, i.message]), () => {
    box.replaceChildren(...task.items.map((item) => {
      const row = node('div', '', 'batch-result');
      const stateLabel = ({
        queued: '等待',
        running: '进行中',
        passed: task.verb && task.verb !== '检测' ? '完成' : '通过',
        partial: '部分通过',
        failed: '失败',
        cancelled: '已取消',
      })[item.state];
      row.append(
        node('b', item.name),
        node('span', item.message || ({ queued: '等待', running: `${task.verb || '检测'}中…`, cancelled: '未执行' }[item.state] || ''), 'hint'),
        pill(stateLabel, item.state === 'passed' ? 'ok' : item.state === 'failed' ? 'bad' : item.state === 'partial' ? 'warn' : '')
      );
      return row;
    }));
  });
}

/** Run one job over many accounts, one at a time, with stop and retry-failed. */
export async function runBatch(rows, job = CHECK_JOB) {
  if (state.fleet.batchCheck?.running) throw Error('上一个批量操作还在进行，请先停止或等它完成');
  if (!rows.length) throw Error('没有选中账号');
  const task = {
    running: true,
    cancelled: false,
    job,
    verb: job.verb,
    items: rows.map((r) => ({ target: r.target, account: r.account, name: r.summary?.account_name || r.name || label(r), state: 'queued' })),
  };
  state.fleet.batchCheck = task;
  renderBatch();
  try {
    for (const item of task.items) {
      if (task.cancelled) break;
      item.state = 'running';
      renderBatch();
      try { Object.assign(item, await job.run(item)); }
      catch (err) { item.state = 'failed'; item.message = err.message; }
      renderBatch();
    }
  } finally {
    task.running = false;
    for (const item of task.items) if (item.state === 'queued') item.state = 'cancelled';
    renderBatch();
  }
  if (job !== CHECK_JOB && state.hooks.fleet) await state.hooks.fleet().catch(() => {});
}

export function renderAlerts() {
  const rows = state.fleet.rows.map((r) => ({ row: r, flags: accountFlags(r) })).filter((r) => r.flags.length);
  const counts = { reauth: 0, quota_exhausted: 0, low_quota: 0, other: 0 };
  for (const item of rows) for (const flag of item.flags) { if (flag in counts) counts[flag]++; else counts.other++; }
  renderChanged('account-alerts', [rows.map((r) => [identity(r.row), r.row.summary?.account_name, r.flags]), counts], (box) => {
    box.replaceChildren();
    if (!rows.length) return;
    const top = node('div', '', 'alert-summary');
    for (const [name, count, tone] of [
      ['登录失效', counts.reauth, 'bad'],
      ['个人额度用完', counts.quota_exhausted, 'bad'],
      ['个人额度偏低', counts.low_quota, 'warn'],
      ['其他问题', counts.other, 'info'],
    ]) {
      if (count) top.append(pill(`${name} ${count}`, tone));
    }
    box.append(top);
    for (const { row, flags } of rows.slice(0, 10)) {
      const button = node('button', '', 'account-alert');
      button.type = 'button';
      button.append(node('b', row.summary?.account_name || label(row)), node('span', flags.map((f) => FLAG_LABELS[f] || f).join(' · '), 'hint'));
      button.addEventListener('click', guarded(async () => {
        await state.hooks.selectAccount({ target: row.target, account: row.account });
        await state.hooks.showView('accounts');
      }));
      box.append(button);
    }
    if (rows.length > 10) box.append(node('p', `还有 ${rows.length - 10} 个，筛选“有问题的”可以看到全部。`, 'hint'));
  });
}

export function renderFleet() {
  const rows = visibleAccounts();
  const on = state.fleet.rows.filter((r) => r.summary?.sub2api?.schedulable === 'on').length;
  const few = state.fleet.rows.length <= 4;
  const alertsEl = $('account-alerts');
  if (alertsEl && alertsEl.dataset) alertsEl.dataset.few = few ? 'yes' : 'no';
  const summaryEl = $('fleet-summary');
  if (summaryEl) {
    summaryEl.textContent = `${state.fleet.rows.length} 个账号 · ${on} 个接单中${rows.length !== state.fleet.rows.length ? ` · 当前显示 ${rows.length}` : ''}`;
  }
  renderChanged('fleet', rows.map((r) => identity(r)), (box) => box.replaceChildren(
    ...(rows.length ? rows.map((r) => state.fleet.nodes.get(identity(r))) : [empty('没有匹配的账号。')])
  ));
  renderPicked();
}

/** Every Mira account across every target: hosted accounts plus separate containers. */
export async function fleet() {
  const doc = getDoc();
  const read = beginRead('fleet');
  let targets;
  try {
    targets = state.auth.host ? await api('targets') : [{ name: 'main' }];
  } catch (err) {
    if (read.valid()) {
      cardState($('fleet')?.closest?.('.card'), 'error', {
        message: `账号列表读取失败：${err.message}`,
        retry: fleet,
        guardedFn: guarded,
      });
    }
    throw err;
  }
  const rows = (await Promise.all(targets.map(async (t) => {
    try {
      const s = await api('status', { account: 'main' }, t.name);
      const list = Array.isArray(s.accounts) && s.accounts.length
        ? s.accounts
        : [{ key: 'main', account_name: '?', sub2api: s.sub2api, quota: s.quota, space_credit: s.space_credit, inflight: s.inflight, counters: s.counters, hold: s.hold }];
      return list.map((a) => ({ target: t.name, account: a.key, version: s.version, hosting: Boolean(s.hosting), summary: a }));
    } catch (e) {
      const previous = state.fleet.rows.filter((r) => r.target === t.name);
      return previous.length ? previous.map((r) => ({ ...r, error: e.message })) : [{ target: t.name, account: 'main', error: e.message, summary: {} }];
    }
  }))).flat();
  if (!read.valid()) return;
  cardState($('fleet')?.closest?.('.card'), '');
  state.fleet.rows = rows;
  state.fleet.loadedAt = new Date().toISOString();
  if (!rows.some((r) => r.target === state.selection.selected.target && r.account === state.selection.selected.account)) {
    state.hooks.setSelectedAccount({ target: rows[0]?.target || 'main', account: rows[0]?.account || 'main' });
  }
  renderChanged('target', rows.map((r) => identity(r)), (box) => box.replaceChildren(
    ...rows.map((r) => { const o = node('option', label(r)); o.value = identity(r); return o; })
  ));
  if ($('target')) $('target').value = `${state.selection.selected.target}|${state.selection.selected.account}`;
  for (const r of rows) {
    const id = identity(r), a = r.summary || {};
    if (!state.fleet.nodes.has(id)) {
      const wrap = node('div', '', 'fleet-item');
      const tick = doc.createElement('input');
      tick.type = 'checkbox';
      tick.className = 'fleet-pick';
      tick.addEventListener('change', () => {
        if (tick.checked) state.fleet.picked.add(id);
        else state.fleet.picked.delete(id);
        renderPicked();
      });
      const row = node('button', '', 'fleet-row');
      row.type = 'button';
      row.addEventListener('click', guarded(async () => { await state.hooks.selectAccount({ target: r.target, account: r.account }); }));
      wrap.append(tick, row);
      wrap.row = row;
      wrap.tick = tick;
      state.fleet.nodes.set(id, wrap);
    }
    const wrap = state.fleet.nodes.get(id), row = wrap.row;
    wrap.tick.checked = state.fleet.picked.has(id);
    wrap.tick.setAttribute('aria-label', `选择 ${label(r)}`);
    row.classList.toggle('current', sameAccount(r));
    renderChanged(row, [a, r.error], () => {
      const name = node('div', '', 'fleet-name');
      const nameLine = node('div', '', 'fleet-name-line');
      nameLine.append(node('b', label(r)));
      if (spaceIsPaying(a.space_credit)) {
        nameLine.append(node('span', `空间付费 · ${a.space_credit.active_node_name || a.space_credit.active_node_id}`, 'chip ok'));
      } else if (a.membership?.available && !a.membership.stale && a.membership.plan) {
        nameLine.append(node('span', a.membership.plan, 'chip'));
      }
      name.append(nameLine, node('span', a.account_name ? `sub2 · ${a.account_name}` : r.error || '本机节点', 'hint'));

      const rowState = node('div', '', 'fleet-state');
      const primary = node('div', '', 'status-inline');
      const dot = node('span', '', 'status-dot');
      dot.setAttribute('aria-hidden', 'true');
      if (r.error) {
        if (dot.dataset) dot.dataset.tone = 'bad';
        if (primary.dataset) primary.dataset.tone = 'bad';
        primary.append(dot, node('span', '无法连接'));
        rowState.append(primary);
      } else {
        const [text, tone] = a.hold ? ['手动暂停', 'warn'] : (SCHED[a.sub2api?.schedulable] || SCHED.unknown);
        const effTone = a.needs_reauth ? 'bad' : tone;
        if (dot.dataset && effTone) dot.dataset.tone = effTone;
        if (primary.dataset && effTone) primary.dataset.tone = effTone;
        primary.append(dot, node('span', text));
        rowState.append(primary);

        const subflags = node('div', '', 'fleet-subflags');
        if (a.sub2api?.managed && !a.sub2api.reachable) subflags.append(pill('sub2 未连通', 'warn'));
        if (a.needs_reauth) {
          subflags.append(pill('需要重新登录', 'bad'));
        } else if (a.relay && a.relay.ready === false) {
          const failure = a.last_probe_failure;
          const quota = failure?.kind === 'quota';
          const waitMin = a.probe_cooldown_sec_left ? Math.ceil(a.probe_cooldown_sec_left / 60) : (failure?.retry_after_sec ? Math.round(failure.retry_after_sec / 60) : 0);
          subflags.append(pill(quota ? (waitMin ? `额度耗尽 · ${waitMin}m` : '额度耗尽') : '上游未连通', quota ? 'warn' : 'bad'));
        }
        if (a.sub2api_codex?.managed) {
          subflags.append(node('span', `Codex ${SCHED[a.sub2api_codex.schedulable]?.[0] || '等待'}`, 'chip' + (a.sub2api_codex.schedulable === 'on' ? ' ok' : '')));
        }
        if (subflags.children.length) rowState.append(subflags);
      }

      const load = node('div', '', 'fleet-load');
      const c = a.counters || {};
      load.append(
        node('b', a.inflight == null ? '—' : `${a.inflight} 在途`, 'num'),
        node('span', `成功 ${c.ok ?? '—'} · 失败 ${c.err ?? '—'}`, 'hint num')
      );
      row.replaceChildren(name, rowState, quotaMini(a.quota, a.space_credit), load);
    });
  }
  for (const id of state.fleet.nodes.keys()) if (!rows.some((r) => identity(r) === id)) state.fleet.nodes.delete(id);
  for (const id of [...state.fleet.picked]) if (!state.fleet.nodes.has(id)) state.fleet.picked.delete(id);
  renderFleet();
  renderAlerts();
  renderPicked();
  syncAccountSwitcher();
}

export function renderTrend(history) {
  const box = $('trend');
  if (!box) return;
  box.replaceChildren();
  const now = Math.floor(Date.now() / 60000) * 60000;
  const byMinute = new Map((history || []).map((h) => [h.t, h]));
  const minutes = Array.from({ length: 60 }, (_, i) => now - (59 - i) * 60000).map((t) => byMinute.get(t) || { t, ok: 0, err: 0, fallback: 0 });
  const max = Math.max(1, ...minutes.map((m) => (m.ok || 0) + (m.err || 0)));
  let total = 0, okTotal = 0;
  for (const m of minutes) {
    const ok = m.ok || 0, err = m.err || 0, fb = m.fallback || 0;
    total += ok + err;
    okTotal += ok;
    const bar = node('div', '', 'bar');
    bar.title = `${new Date(m.t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · 成功 ${ok} · 失败 ${err}${fb ? ` · 被替换 ${fb}` : ''}`;
    const okEl = node('i', '', 'ok'), errEl = node('i', '', 'bad'), fbEl = node('i', '', 'warn');
    if (okEl.style) okEl.style.height = `${(ok / max) * 100}%`;
    if (errEl.style) errEl.style.height = `${(err / max) * 100}%`;
    if (fbEl.style) fbEl.style.height = fb ? '3px' : '0';
    bar.append(errEl, okEl, fbEl);
    box.append(bar);
  }
  if ($('trend-summary')) {
    $('trend-summary').textContent = total ? `${total.toLocaleString()} 次，成功率 ${Math.round((okTotal / total) * 100)}%` : '没有请求';
  }
}

export function renderLatency(latency) {
  const box = $('latency');
  if (!box) return;
  box.replaceChildren();
  const rows = Object.entries(latency || {}).sort((a, b) => b[1].count - a[1].count).slice(0, 12);
  if (!rows.length) { box.append(empty('还没有请求')); return; }
  for (const [model, l] of rows) {
    const row = node('div', '', 'lat-row'), name = node('div', '', 'lat-name');
    name.append(node('b', model), node('span', `${l.count} 次 · 成功 ${l.count ? Math.round((l.ok / l.count) * 100) : 0}% · ${l.last_at ? relative(Date.parse(l.last_at)) : ''}`, 'hint num'));
    const nums = node('div', '', 'lat-nums');
    for (const [k, v] of [['首字节', l.ttfb_p50_ms], ['中位', l.total_p50_ms], ['P95', l.total_p95_ms]]) {
      const m = node('div');
      m.append(node('label', k), node('b', ms(v), 'num'));
      if (k === 'P95' && v > 30000 && m.dataset) m.dataset.tone = 'warn';
      nums.append(m);
    }
    if (l.last_ok === false) name.append(pill('最近一次失败', 'bad'));
    row.append(name, nums);
    box.append(row);
  }
}

export function spaceManage(row, primaryAction = null, ownerScope = { ...state.selection.selected }) {
  const rowLabel = row.name || row.node_id;
  const scope = { ...ownerScope };
  const wrap = node('div', '', 'space-manage');
  const bar = node('div', '', 'space-footer-bar');
  const toggle = node('button', '管理空间', 'quiet small');
  toggle.type = 'button';
  toggle.setAttribute('aria-expanded', 'false');
  const panel = node('div', '', 'space-manage-body');
  panel.hidden = true;
  let loadSeq = 0;
  const reload = async () => {
    const seq = ++loadSeq;
    panel.replaceChildren(node('p', '正在读取成员…', 'hint'));
    let info;
    try { info = await api('space-members', scoped({ node: row.node_id }, scope), scope.target); }
    catch (err) {
      if (seq === loadSeq && sameAccount(scope)) panel.replaceChildren(node('p', `读取成员失败：${err.message}`, 'hint'));
      return;
    }
    if (seq !== loadSeq || !sameAccount(scope)) return;
    const parts = [];
    const t = info.owner_transfer;
    if (t) {
      const who = info.members.find((m) => m.user_id === t.to_user_id);
      const line = node('div', '', 'row');
      line.append(node('p', `待对方接受：转让给 ${who?.name || who?.email || t.to_email || t.to_user_id}`, 'hint'));
      const act = (text, action, tone) => {
        const btn = node('button', text, tone || 'quiet small');
        btn.type = 'button';
        btn.addEventListener('click', guarded(async () => {
          if (action !== 'cancel' && !await ask({
            title: action === 'accept' ? `接受「${rowLabel}」的转让？` : `拒绝「${rowLabel}」的转让？`,
            message: action === 'accept' ? '接受后你成为所有者：空间额度的开关、删除空间和转让都归你。' : '对方仍是所有者。',
            confirmLabel: text,
          })) return;
          await api('space-transfer', scoped({ node: row.node_id, action }, scope), scope.target);
          notice(action === 'cancel' ? '已撤回转让' : action === 'accept' ? `已接受，你现在是「${rowLabel}」的所有者` : '已拒绝转让');
          state.spaces.at = 0;
          await spaceCard(true);
        }));
        return btn;
      };
      if (info.is_owner) line.append(act('撤回转让', 'cancel'));
      else line.append(act('接受', 'accept', 'small'), act('拒绝', 'decline'));
      parts.push(line);
    }
    if (info.is_owner && !t) {
      const others = info.members.filter((m) => m.role !== 'owner');
      if (!others.length) parts.push(node('p', '空间里没有其他成员；先邀请成员才能转让。', 'hint'));
      for (const m of others) {
        const line = node('div', '', 'row');
        line.append(node('span', `${m.name || m.email || m.user_id}${m.role ? ` · ${m.role}` : ''}`));
        const btn = node('button', '转让给 TA', 'quiet small');
        btn.type = 'button';
        btn.addEventListener('click', guarded(async () => {
          if (!await ask({
            title: `把「${rowLabel}」转让给 ${m.name || m.email || m.user_id}？`,
            message: '对方接受后，空间额度的开关、删除空间和转让都归对方，你成为管理员。对方接受前可以撤回。',
            confirmLabel: '发起转让',
            tone: 'danger',
          })) return;
          await api('space-transfer', scoped({ node: row.node_id, action: 'start', to_user_id: m.user_id, confirm: true }, scope), scope.target);
          notice(`已向 ${m.name || m.email || m.user_id} 发起转让，等待对方接受`);
          await reload();
        }));
        line.append(btn);
        parts.push(line);
      }
    }
    if (row.owner) {
      const del = node('button', '删除空间', 'danger small');
      del.type = 'button';
      del.addEventListener('click', guarded(async () => {
        if (!await ask({
          title: `删除「${rowLabel}」？`,
          message: row.kind === 'managed'
            ? '云端空间会被释放：里面的工作区、会话和文件、成员以及空间余额一起清除，不能恢复。'
            : '这台电脑的空间会被删除：成员和空间余额一起清除，不能恢复。',
          confirmLabel: '删除空间',
          tone: 'danger',
          requireTyped: rowLabel,
        })) return;
        await api('space-delete', scoped({ node: row.node_id, confirm: true, confirm_name: rowLabel }, scope), scope.target);
        notice(`「${rowLabel}」已删除`);
        state.spaces.at = 0;
        await spaceCard(true);
      }));
      parts.push(del);
    } else if (!t) parts.push(node('p', '只有所有者能删除或转让这个空间。', 'hint'));
    panel.replaceChildren(...parts);
  };
  toggle.addEventListener('click', guarded(async () => {
    panel.hidden = !panel.hidden;
    toggle.setAttribute('aria-expanded', String(!panel.hidden));
    if (!panel.hidden) await reload();
  }));
  if (primaryAction) bar.append(primaryAction);
  bar.append(toggle);
  wrap.append(bar, panel);
  return wrap;
}

export async function spaceCard(force = false) {
  const doc = getDoc();
  const scope = { ...state.selection.selected };
  const cacheKey = identity(scope);
  if (!force && state.spaces.key === cacheKey && Date.now() - state.spaces.at < 30000) return;
  const box = $('spaces');
  if (!box) return;
  const read = beginRead('spaces', scope);
  let data;
  try { data = await api('space-credit', scoped({}, scope), scope.target); }
  catch (err) {
    if (!read.valid()) return;
    box.replaceChildren(empty(err.message.includes('relay') ? '空间额度需要 relay 后端' : `读取失败：${err.message}`));
    return;
  }
  if (!read.valid()) return;
  state.spaces = { at: Date.now(), key: cacheKey };
  if ($('space-time')) $('space-time').textContent = `读取于 ${new Date().toLocaleTimeString()}`;
  const rows = data.spaces || [];
  if (!rows.length) { box.replaceChildren(empty('这个账号没有空间')); return; }
  box.replaceChildren(...rows.map((row) => {
    const c = row.credit || {};
    const card = node('div', '', 'space-row');
    if (card.dataset) card.dataset.funded = c.space_funded ? 'yes' : 'no';
    const head = node('div', '', 'space-head');
    head.append(node('strong', row.name || row.node_id), node('span', row.kind === 'managed' ? '云空间' : '电脑', 'chip'));
    if (c.payer === 'space') head.append(node('span', '正在用它付费', 'chip ok'));
    card.append(head);
    const known = c.balance !== null && c.balance !== undefined;
    if (!known) {
      card.append(node('p', c.error ? `余额读取失败：${c.error}` : '余额未知', 'hint'));
    } else if (!(c.funded > 0)) {
      card.append(node('p', '还没充值', 'hint'));
    } else {
      const line = node('div', '', 'space-balance');
      line.append(node('b', fmtUnits(Number(c.balance)), 'num'), node('span', ` 剩余，共充值 ${fmtUnits(Number(c.funded))}`, 'num'));
      card.append(line);
      const pct = Math.max(0, Math.min(100, (c.balance / c.funded) * 100));
      const meter = node('div', '', 'meter'), fill = doc.createElement('i');
      if (fill.style) fill.style.width = pct + '%';
      meter.append(fill);
      card.append(meter);
      if (c.me?.cap != null) card.append(node('p', `你的上限 ${fmtUnits(Number(c.me.cap))}，已用 ${fmtUnits(Number(c.me.used ?? 0))}`, 'hint num'));
    }
    let primaryAction = null;
    const canSwitchToSpace = known && c.payer !== 'space' && Number(c.balance) > 0;
    if (canSwitchToSpace) {
      const btn = node('button', '用这个空间付费', 'secondary small');
      btn.type = 'button';
      btn.addEventListener('click', guarded(async () => {
        try {
          const r = await api('space-pool', scoped({ node: row.node_id, mode: 'space', confirm: true }, scope), scope.target);
          if (!sameAccount(scope)) return;
          const after = r.credit;
          notice(`之后的请求从「${row.name || row.node_id}」扣费${after && after.balance != null ? `，余额 ${fmtUnits(Number(after.balance))}` : ''}。`,
            !after || !after.space_funded);
          state.spaces.at = 0;
          await spaceCard(true);
        } catch (err) {
          notice(`切换失败：${err.message}`, true);
        }
      }));
      primaryAction = btn;
    } else if (c.payer === 'space') {
      const backBtn = node('button', '改回个人额度付费', 'quiet small');
      backBtn.type = 'button';
      backBtn.addEventListener('click', guarded(async () => {
        try {
          await api('space-pool', scoped({ node: row.node_id, mode: 'personal', confirm: true }, scope), scope.target);
          if (!sameAccount(scope)) return;
          notice('之后的请求改回从个人额度扣费。');
          state.spaces.at = 0;
          await spaceCard(true);
        } catch (err) {
          notice(`切回失败：${err.message}`, true);
        }
      }));
      primaryAction = backBtn;
    }
    card.append(spaceManage(row, primaryAction, scope));
    return card;
  }));
}

export async function overview() {
  const doc = getDoc();
  const read = beginRead('overview');
  const memberRead = beginRead('membership', read.scope);
  if (state.connection.accessFor !== `${state.selection.selected.target}|${state.selection.selected.account}`) state.hooks.hideAccess?.();
  state.hooks.renderConnection?.();
  let s, runtime;
  try {
    [s, runtime] = await Promise.all([
      api('summary', scoped({}, read.scope), read.scope.target),
      api('status', scoped({}, read.scope), read.scope.target),
    ]);
  } catch (err) {
    if (read.valid()) {
      state.fleet.bridgeVersion = null;
      if ($('current-version')) $('current-version').textContent = '—';
    }
    throw err;
  }
  if (!read.valid()) return;
  const sub = runtime.sub2api || {};
  if (memberRead.valid()) state.hooks.renderMembership?.(runtime.membership);
  state.hooks.renderGptRequest?.(runtime.last_gpt_request);
  state.fleet.bridgeVersion = runtime.version || null;
  stat('stat-version', runtime.version || '未知');
  if ($('current-version')) $('current-version').textContent = runtime.version || '—';
  if ($('aside-version')) $('aside-version').textContent = runtime.version ? `bridge ${runtime.version}` : '';
  const scheduling = sub.schedulable || runtime.schedulable;
  const sched = runtime.hold ? ['手动暂停', 'warn'] : SCHED[scheduling] || SCHED.unknown;
  stat('stat-schedule', sched[0], sched[1]);
  if ($('reach')) $('reach').textContent = (sub.reachable ?? runtime.reachable) ? 'sub2api 能连上' : 'sub2api 还没连上';
  stat('stat-inflight', String(runtime.inflight ?? '—'));
  const inflightSub = $('stat-inflight')?.querySelector?.('span');
  if (inflightSub) inflightSub.textContent = runtime.kimi_inflight ? `其中 Kimi ${runtime.kimi_inflight} 个` : `上限 ${s.max_concurrency ?? '—'}`;
  const me = (runtime.accounts || []).find((a) => a.key === state.selection.selected.account) || {};
  const okAt = runtime.last_upstream_ok_at ? Date.parse(runtime.last_upstream_ok_at) : null;
  stat('stat-upstream', okAt ? relative(okAt) : '尚无', okAt && Date.now() - okAt < 3600e3 ? 'ok' : okAt ? 'warn' : '');
  if ($('upstream-sub')) {
    $('upstream-sub').textContent = me.relay
      ? (me.relay.ready ? 'Mirasim 已连通' : 'Mirasim 未连通')
      : runtime.backoff_sec_left
        ? `退避中 ${runtime.backoff_sec_left}s`
        : `运行 ${Number.isFinite(runtime.uptime_sec) ? (runtime.uptime_sec >= 86400 ? `${Math.floor(runtime.uptime_sec / 86400)} 天` : `${Math.floor(runtime.uptime_sec / 3600)} 小时`) : '—'}`;
    if (runtime.backoff_sec_left) $('upstream-sub').textContent = `上游限流退避中 ${runtime.backoff_sec_left}s`;
  }

  const codex = runtime.sub2api_codex || {};
  const codexText = codex.managed ? `${SCHED[codex.schedulable]?.[0] || '确认中'}${codex.reachable ? '' : ' · sub2api 还没连上'}` : '未启用';
  const kind = state.selection.selected.account !== 'main' ? '托管账号（与主账号共用地址）' : runtime.hosting ? '主账号' : '独立 bridge';
  const up = runtime.uptime_sec;
  const info = {
    '账号': label(state.selection.selected),
    '类型': kind,
    'sub2api 账号名': s.account_name,
    'sub2api 分组': (s.group_ids || []).join(', ') || '未设置',
    'sub2api 访问地址': s.public_base_url || '本机端口',
    '并发上限': `${s.max_concurrency ?? '—'}（Kimi ${s.kimi_max_concurrency ?? '—'}）`,
    'Kimi 推理档': s.kimi_default_effort === undefined ? '—' : (s.kimi_default_effort || '不改动'),
    'Codex 账号': codexText,
    '模型被替换时': s.model_fallback === 'forbid' ? '中断' : '照常返回',
    '已运行': Number.isFinite(up) ? (up >= 86400 ? `${Math.floor(up / 86400)} 天 ${Math.floor(up % 86400 / 3600)} 小时` : `${Math.floor(up / 3600)} 小时 ${Math.floor(up % 3600 / 60)} 分`) : '—',
  };
  for (const id of ['connection', 'account-info']) {
    renderChanged(id, [identity(read.scope), info], (box) => {
      box.replaceChildren();
      for (const [k, v] of Object.entries(info)) box.append(node('dt', k), node('dd', v));
    });
  }
  if ($('selected-title')) $('selected-title').textContent = label(state.selection.selected);
  if ($('selected-sub')) $('selected-sub').textContent = `${sched[0]} · sub2api 账号 ${s.account_name || '—'}`;
  syncAccountSwitcher(
    s.account_name ? `${sched[0]} · ${s.account_name}` : sched[0],
    me.needs_reauth ? 'bad' : (sched[1] || 'ok')
  );
  const container = state.selection.selected.account === 'main' && state.auth.host;
  if ($('start-account')) $('start-account').hidden = !container;
  if ($('stop-account')) $('stop-account').hidden = !container;
  if ($('pause-account')) $('pause-account').hidden = Boolean(runtime.hold);
  if ($('resume-account')) $('resume-account').hidden = !runtime.hold;
  if (formWritable('settings-form', read.scope)) {
    if (s.max_concurrency && $('max-concurrency')) $('max-concurrency').value = s.max_concurrency;
    if (s.kimi_max_concurrency && $('kimi-concurrency')) $('kimi-concurrency').value = s.kimi_max_concurrency;
    if ($('replay-buffer')) {
      $('replay-buffer').value = s.replay_buffer_mb ?? '';
      $('replay-buffer').disabled = s.replay_buffer_mb === undefined;
    }
    if (s.model_fallback && $('model-fallback')) $('model-fallback').value = s.model_fallback;
    if (s.kimi_default_effort !== undefined && $('kimi-effort')) $('kimi-effort').value = s.kimi_default_effort;
    if (s.gpt_default_effort !== undefined && $('gpt-effort')) $('gpt-effort').value = s.gpt_default_effort;
  }
  if (state.selection.view !== 'overview') { markRefreshed(); return; }
  renderChanged('trend', [identity(read.scope), runtime.history, Math.floor(Date.now() / 60000)], () => renderTrend(runtime.history));
  renderChanged('latency', [identity(read.scope), runtime.latency], () => renderLatency(runtime.latency));
  const quota = runtime.quota || {};
  renderChanged('quota', [identity(read.scope), quota, Math.floor(Date.now() / 60000)], () => {
    const qBox = $('quota');
    if (!qBox) return;
    qBox.replaceChildren();
    if ($('quota-time')) {
      $('quota-time').textContent = quota.observed_at ? `${relative(Date.parse(quota.observed_at) || quota.observed_at)}更新${quota.stale ? '（已过时）' : ''}` : '尚未读取';
    }
    if (!quota.available || quota.stale) qBox.append(empty(quota.stale ? '数据已过时，等下一次自动读取。' : '还没读到个人额度。'));
    else if (quota.unmetered) qBox.append(empty('上游标记为不计量'));
    if (quota.available && !quota.stale) {
      for (const w of quota.windows || []) {
        const pct = w.remaining_percent, box = node('div', '', 'quota-window');
        if (box.dataset) box.dataset.level = w.exhausted ? 'bad' : quotaLevel(pct);
        const head = node('div', '', 'quota-head');
        head.append(node('span', w.name === 'personal' ? '个人额度池' : `个人额度 · ${w.name}`));
        if (w.model_scoped) head.append(node('span', '模型专用', 'chip'));
        if (w.exhausted) head.append(node('span', '已耗尽', 'chip'));
        const headline = pct == null
          ? (w.remaining != null ? `剩余 ${fmtUnits(w.remaining)}` : '未知')
          : (w.exhausted ? '剩余 0%（已耗尽）' : `剩余 ${pct}%`);
        box.append(head, node('strong', headline, 'num'));
        if (w.remaining != null || w.budget != null || w.used != null) {
          const parts = [];
          if (w.remaining != null && w.budget != null) parts.push(`剩余 ${fmtUnits(w.remaining)} / 总额 ${fmtUnits(w.budget)}`);
          else if (w.remaining != null) parts.push(`剩余 ${fmtUnits(w.remaining)}`);
          else if (w.budget != null) parts.push(`总额 ${fmtUnits(w.budget)}`);
          if (w.used != null) parts.push(`已用 ${fmtUnits(w.used)}`);
          box.append(node('p', parts.join(' · ') + '（上游单位）', 'hint num'));
        }
        if (pct != null) {
          const meter = node('div', '', 'meter'), fill = doc.createElement('i');
          if (fill.style) fill.style.width = Math.max(0, Math.min(100, pct)) + '%';
          meter.append(fill);
          box.append(meter);
        }
        const reset = node('p', w.reset_at ? `${relative(Date.parse(w.reset_at) || w.reset_at)}重置` : '按量计费（无固定重置时间）', 'hint');
        if (w.reset_at) reset.title = new Date(w.reset_at).toLocaleString();
        box.append(reset);
        qBox.append(box);
      }
    }
  });

  spaceCard().catch(() => {});

  const c = runtime.counters || {};
  renderChanged('traffic', [identity(read.scope), c], () => {
    const tBox = $('traffic');
    if (!tBox) return;
    tBox.replaceChildren();
    for (const [name, value, tone] of [
      ['总请求', c.total],
      ['成功', c.ok, 'ok'],
      ['失败', c.err, c.err ? 'bad' : ''],
      ['被拒绝', c.rejected, c.rejected ? 'warn' : ''],
      ['模型被替换', c.fallback, c.fallback ? 'warn' : ''],
    ]) {
      const m = node('div', '', 'metric');
      if (tone && m.dataset) m.dataset.tone = tone;
      m.append(node('label', name), node('strong', value == null ? '—' : Number(value).toLocaleString(), 'num'));
      tBox.append(m);
    }
  });
  if ($('backoff')) {
    $('backoff').hidden = !runtime.backoff_sec_left;
    $('backoff').textContent = `上游限流退避中 · ${runtime.backoff_sec_left}s`;
  }
  const fb = runtime.last_fallback;
  if ($('fallback-note')) {
    $('fallback-note').hidden = !fb;
    if (fb) $('fallback-note').textContent = `最近一次模型替换：请求 ${fb.requested}，实际由 ${fb.served} 回复${fb.at ? ' · ' + relative(Date.parse(fb.at)) : ''}`;
  }
  const se = runtime.last_stream_error;
  if ($('stream-error')) {
    $('stream-error').hidden = !se;
    if (se) $('stream-error').textContent = `最近一次流异常：${se.code || '未知'} · ${se.model || '未知模型'} · ${se.at ? relative(Date.parse(se.at)) : ''}`;
  }
  markRefreshed();
}

export function initOverview() {
  const doc = getDoc();
  const URLCtor = getURL();
  const set = getSetTimeout();

  $('refresh-spaces')?.addEventListener('click', guarded(async () => {
    state.spaces.at = 0;
    await spaceCard(true);
    notice('空间额度已刷新。');
  }));

  $('check-all-accounts')?.addEventListener('click', guarded(async () => {
    await runBatch(state.fleet.rows.slice());
  }));
  $('check-filtered-accounts')?.addEventListener('click', guarded(() => runBatch(visibleAccounts())));
  $('stop-checks')?.addEventListener('click', () => {
    if (state.fleet.batchCheck?.running) {
      state.fleet.batchCheck.cancelled = true;
      renderBatch();
    }
  });
  $('retry-checks')?.addEventListener('click', guarded(() => runBatch(
    (state.fleet.batchCheck?.items || []).filter((i) => i.state === 'failed'),
    state.fleet.batchCheck?.job || CHECK_JOB
  )));

  $('pick-all')?.addEventListener('change', () => {
    const rows = visibleAccounts();
    if ($('pick-all').checked) for (const r of rows) state.fleet.picked.add(identity(r));
    else for (const r of rows) state.fleet.picked.delete(identity(r));
    for (const [id, wrap] of state.fleet.nodes) if (wrap.tick) wrap.tick.checked = state.fleet.picked.has(id);
    renderPicked();
  });
  $('bulk-clear')?.addEventListener('click', () => {
    state.fleet.picked.clear();
    for (const wrap of state.fleet.nodes.values()) if (wrap.tick) wrap.tick.checked = false;
    renderPicked();
  });
  $('bulk-check')?.addEventListener('click', guarded(() => runBatch(pickedRows())));
  $('bulk-pause')?.addEventListener('click', guarded(async () => {
    const rows = pickedRows();
    if (!rows.length) throw Error('没有选中账号');
    if (!await ask({
      title: `暂停这 ${rows.length} 个账号的调度？`,
      message: 'sub2api 会立即停止给它们派请求，直到恢复。',
      confirmLabel: '全部暂停',
      tone: 'danger',
    })) return;
    await runBatch(rows, {
      verb: '暂停',
      run: async (item) => {
        const r = await api('account/pause', { account: item.account }, item.target);
        return r.paused ? { state: 'passed', message: '已暂停' } : { state: 'partial', message: r.managed ? 'sub2api 未确认暂停' : '未接入 sub2api，已标记为保持暂停' };
      },
    });
  }));
  $('bulk-resume')?.addEventListener('click', guarded(() => runBatch(pickedRows(), {
    verb: '恢复',
    run: async (item) => {
      const r = await api('account/resume', { account: item.account }, item.target);
      return { state: 'passed', message: r.note || '已恢复' };
    },
  })));

  for (const id of ['account-search', 'account-filter', 'account-sort']) {
    $(id)?.addEventListener(id === 'account-search' ? 'input' : 'change', renderFleet);
  }
  $('clear-account-search')?.addEventListener('click', () => {
    if ($('account-search')) $('account-search').value = '';
    if ($('account-filter')) $('account-filter').value = 'all';
    if ($('account-sort')) $('account-sort').value = 'default';
    renderFleet();
  });

  $('export-diagnostics')?.addEventListener('click', guarded(async () => {
    if (!state.fleet.rows.length) throw Error('请先读取账号状态再导出诊断报告');
    const report = diagnosticReport();
    const blob = new Blob([JSON.stringify(report, null, 2) + '\n'], { type: 'application/json' });
    const url = URLCtor.createObjectURL(blob);
    const link = doc.createElement('a');
    link.href = url;
    link.download = 'mirasim-diagnostics-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json';
    doc.body.append(link);
    link.click();
    link.remove();
    set(() => URLCtor.revokeObjectURL(url), 1000);
    notice('诊断快照已导出。账号已匿名化，不含密钥、地址、邮箱和原始日志。');
  }));
}
