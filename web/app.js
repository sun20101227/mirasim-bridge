'use strict';
const $ = (id) => document.getElementById(id);
const host = document.body.dataset.mode === 'host';
// ---- environment guards ----------------------------------------------------
// app.js is also evaluated inside a headless vm (tests/web-panel.test.js) whose
// document has no documentElement, no location, no history and no localStorage.
// Every browser-only API is reached through these so a missing one degrades
// instead of throwing while the module is still initialising.
const win = typeof window !== 'undefined' ? window : null;
const root = typeof document !== 'undefined' ? document.documentElement || null : null;
const store = (() => { try { return win && win.localStorage ? win.localStorage : null; } catch { return null; } })();
let key = '', loginSession = null, timer = null, polling = false, noticeTimer = null, view = 'overview';
let selected = { target: 'main', account: 'main' };
let fleetRows = [], bridgeVersion = null, modelRows = [], modelsFor = '', groupsCache = null;
let actionsBusy = 0, accessHideTimer = null, accessFor = '', loginFinishing = false;
let importedCredential = null, credentialReadVersion = 0, importRequest = null;
const connectionResults = new Map();
let keeperModelsFor = '';
const renderCache = new WeakMap(), readVersions = new Map(), dirtyForms = new Map();
const connectionFlights = new Map(), connectionBusy = new Set(), connectionErrors = new Map(), testResults = new Map();
const keeperRunning = new Set();
const fleetNodes = new Map();
let deploymentRunning = false, modelsUpdatedAt = 0;
let releaseCheckedAt = 0, lastRegularPoll = 0;
let groupsReadAt = 0, groupsFlight = null;
let fleetLoadedAt = null, batchCheck = null;
const picked = new Set();   // identities of accounts ticked for a batch action
let usageData = null, usageFor = '';
const PRICE_FIELDS = { input: 'price-input', output: 'price-output', cache_read: 'price-cache-read', cache_write: 'price-cache-write' };
const FLAG_LABELS = { unavailable: '状态读取失败', quota_exhausted: '个人额度已耗尽', low_quota: '个人额度不超过 10%',
  expired: '历史套餐已到期', expiring: '历史套餐三天内到期',
  cooldown: '上游退避中', unreachable: 'sub2api 连不上', upstream: '上游未连通',
  reauth: '登录失效，需要重新登录' };
function personalRemainingPct(q) {
  if (!q?.available || q.stale || q.unmetered) return null;
  const global = (q.windows || []).filter(w => !w.model_scoped && typeof w.remaining_percent === 'number' && Number.isFinite(w.remaining_percent));
  if (!global.length) return null;
  return Math.min(...global.map(w => w.remaining_percent));
}
function spaceIsPaying(sc) {
  return Boolean(sc?.available && !sc.stale && sc.active_payer === 'space' && Number(sc.total_balance) > 0);
}
function accountFlags(row, now = Date.now()) {
  if (row.error) return ['unavailable'];
  const a = row.summary || {}, m = a.membership, q = a.quota, sc = a.space_credit, flags = [];
  // A dead refresh token outranks every other diagnosis: no amount of waiting,
  // quota or reachability work will help until the account signs in again.
  if (a.needs_reauth || a.relay?.needs_reauth) flags.push('reauth');
  // Credit-based billing: personal quota exhaustion / low remaining is primary;
  // missing subscription expiry is normal and must not raise a warning.
  const spacePaying = spaceIsPaying(sc);
  const pct = personalRemainingPct(q);
  const personalExhausted = Boolean((q?.available && !q.stale && !q.unmetered && q.account_exhausted) || a.last_probe_failure?.kind === 'quota');
  if (personalExhausted && !spacePaying) flags.push('quota_exhausted');
  else if (pct !== null && pct <= 10 && !spacePaying) flags.push('low_quota');
  if (m?.available && !m.stale) {
    const expiry = Date.parse(m.expires_at);
    if (Number.isFinite(expiry)) { if (expiry <= now) flags.push('expired'); else if (expiry - now <= 3 * 86400000) flags.push('expiring'); }
  }
  if (a.backoff_sec_left > 0) flags.push('cooldown');
  if (a.sub2api?.managed && !a.sub2api.reachable) flags.push('unreachable');
  if (a.relay && !a.relay.ready && !flags.includes('reauth') && !flags.includes('quota_exhausted')) flags.push('upstream');
  return flags;
}
function filterAccounts(rows, query = '', filter = 'all', order = 'default') {
  const wanted = query.trim().toLocaleLowerCase();
  const result = rows.filter(r => {
    const a = r.summary || {}, flags = accountFlags(r);
    const text = [r.target, r.account, a.account_name, a.membership?.plan, ...(a.group_ids || [])].join(' ').toLocaleLowerCase();
    return (!wanted || text.includes(wanted)) && (filter === 'all' || !filter || filter === 'issues' && flags.length > 0
      || filter === 'paused' && (a.hold || a.sub2api?.schedulable === 'off')
      || filter === 'space_funded' && Boolean(a.space_credit?.available && !a.space_credit.stale && Number(a.space_credit.total_balance) > 0)
      || flags.includes(filter));
  });
  if (order === 'name') result.sort((a,b) => label(a).localeCompare(label(b)));
  if (order === 'quota') result.sort((a,b) => {
    const score = r => {
      if (r.error) return -2;
      const pct = personalRemainingPct(r.summary?.quota);
      return pct === null ? -1 : pct;
    };
    return score(b) - score(a) || label(a).localeCompare(label(b));
  });
  if (order === 'expiry') result.sort((a,b) => {
    const expiry = r => r.error || r.summary.membership?.stale ? Infinity : (Date.parse(r.summary.membership?.expires_at) || Infinity);
    return expiry(a) - expiry(b) || label(a).localeCompare(label(b));
  });
  if (order === 'issues') result.sort((a,b) => accountFlags(b).length - accountFlags(a).length || label(a).localeCompare(label(b)));
  return result;
}
function visibleAccounts() { return filterAccounts(fleetRows, $('account-search').value, $('account-filter').value, $('account-sort').value); }
/** Sort key for the model table: id | family | state | latency | effort | quota. */
function sortModels(rows, order = 'default') {
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : Infinity);
  const state = (m) => (m.enabled ? 0 : m.blocked || m.filtered ? 2 : 1);
  const result = rows.slice();
  const byId = (a, b) => a.id.localeCompare(b.id);
  if (order === 'id') result.sort(byId);
  else if (order === 'state') result.sort((a, b) => state(a) - state(b) || byId(a, b));
  else if (order === 'latency') result.sort((a, b) => num(a.latency?.total_p50_ms) - num(b.latency?.total_p50_ms) || byId(a, b));
  else if (order === 'effort') result.sort((a, b) => (b.effort?.length || 0) - (a.effort?.length || 0) || byId(a, b));
  else if (order === 'context') result.sort((a, b) => (b.context_window || 0) - (a.context_window || 0) || byId(a, b));
  else if (order === 'quota') result.sort((a, b) => num(a.quota_factor) - num(b.quota_factor) || byId(a, b));
  return result;
}
function filterModels(rows, query = '', filter = 'all', family = '', scope = selected) {
  const wanted = query.trim().toLocaleLowerCase();
  return rows.filter(m => {
    const result = testResults.get(identity(scope) + '|' + m.id);
    return (!wanted || m.id.toLocaleLowerCase().includes(wanted)) && (!family || family === 'all' || m.family === family)
      && (filter === 'all' || !filter || filter === 'enabled' && m.enabled || filter === 'disabled' && !m.enabled
        || filter === 'tested_failed' && result && !result.pending && (result.error || result.result?.ok === false));
  });
}
function diagnosticReport(now = Date.now()) {
  const number = v => typeof v === 'number' && Number.isFinite(v) ? Math.max(0, v) : null;
  const date = v => { const n = typeof v === 'string' ? Date.parse(v) : NaN; return Number.isFinite(n) ? new Date(n).toISOString() : null; };
  return { schema: 1, exported_at: new Date(now).toISOString(), snapshot_at: date(fleetLoadedAt),
    version: /^\d+\.\d+\.\d+$/.test(bridgeVersion || '') ? bridgeVersion : null,
    note: 'Cached status only; account names/addresses/keys/tokens/raw logs are excluded. No probes were sent.',
    accounts: fleetRows.map((r, index) => {
      const a = r.summary || {}, q = a.quota || {}, m = a.membership || {}, result = connectionResults.get(identity(r));
      return { ref: 'account-' + (index + 1), current: sameAccount(r), unavailable: Boolean(r.error), flags: accountFlags(r, now),
        schedulable: ['on','off','unknown','unmanaged'].includes(a.sub2api?.schedulable) ? a.sub2api.schedulable : 'unknown',
        hold: Boolean(a.hold), reachable: Boolean(a.sub2api?.reachable), inflight: number(a.inflight),
        membership: { available: Boolean(m.available), stale: Boolean(m.stale), expires_at: date(m.expires_at), observed_at: date(m.observed_at) },
        quota: { available: Boolean(q.available), stale: Boolean(q.stale), observed_at: date(q.observed_at), unmetered: Boolean(q.unmetered),
          windows: (q.windows || []).filter(w => ['5h','7d','7d_claude','7d_fable'].includes(w.name)).map(w => ({ name: w.name, remaining_percent: number(w.remaining_percent), reset_at: date(w.reset_at), model_scoped: Boolean(w.model_scoped) })) },
        counters: Object.fromEntries(['total','ok','err','rejected','fallback'].map(k => [k, number(a.counters?.[k])])),
        relay: { ready: a.relay?.ready === true,
          // Only the relay's machine-classified failure kind is exported — never the
          // free-form upstream message, which can echo account or session state.
          probe_kind: ['quota','rate_limit','auth','server','error'].includes(a.last_probe_failure?.kind) ? a.last_probe_failure.kind : null,
          probe_status: number(a.last_probe_failure?.status), retry_after_sec: number(a.last_probe_failure?.retry_after_sec),
          roster_version: typeof a.roster?.version === 'string' ? a.roster.version.slice(0, 64) : null },
        connection: result ? { checked_at: date(result.checked_at), bridge_ok: result.bridge?.ok === true, sub2_ok: typeof result.sub2api?.ok === 'boolean' ? result.sub2api.ok : null,
          status: number(result.bridge?.status), elapsed_ms: number(result.bridge?.elapsed_ms), model_count: number(result.bridge?.model_count) } : null };
    }) };
}
const identity = (scope = selected) => `${scope.target}|${scope.account}`;
const sameAccount = (scope) => identity(scope) === identity();
function beginRead(section, scope = { ...selected }) {
  const id = (readVersions.get(section) || 0) + 1; readVersions.set(section, id);
  return { scope, valid: () => readVersions.get(section) === id && sameAccount(scope) };
}
function renderChanged(id, value, draw) {
  const element = typeof id === 'string' ? $(id) : id, signature = JSON.stringify(value);
  if (renderCache.get(element) === signature) return;
  draw(element); renderCache.set(element, signature);
}
function markRefreshed() {
  $('refreshed').hidden = false; $('refreshed').textContent = '更新于 ' + new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}
/**
 * Field-level error association. A global notice is not enough for a form: a
 * screen reader has no idea which control failed. setFieldError marks the input
 * aria-invalid, points it at a described-by message, and returns a cleanup so the
 * next successful submit clears the previous mark. Errors never replace the
 * field's own label — they are additive.
 */
const fieldErrors = new Map();
function setFieldError(id, message) {
  const field = $(id);
  if (!field) return;
  const holder = field.closest ? field.closest('label') : null;
  let row = fieldErrors.get(id);
  if (!row) {
    const text = node('span', '', 'field-error');
    text.id = id + '-error';
    text.setAttribute('role', 'alert');
    if (holder && holder.append) holder.append(text);
    else if (field.parentNode && field.parentNode.append) field.parentNode.append(text);
    row = { text, field };
    fieldErrors.set(id, row);
  }
  row.text.textContent = message || '';
  if (message) {
    field.setAttribute('aria-invalid', 'true');
    field.setAttribute('aria-describedby', [field.getAttribute?.('aria-describedby'), row.text.id].filter(Boolean).join(' '));
  } else {
    field.removeAttribute('aria-invalid');
    row.text.textContent = '';
  }
}
function clearFieldErrors() {
  for (const [id] of fieldErrors) setFieldError(id, '');
}
/** Mark a field by name and scroll it into view — used when validation fails. */
function rejectField(id, message) {
  setFieldError(id, message);
  const field = $(id);
  if (field && typeof field.focus === 'function') { try { field.focus({ preventScroll: false }); } catch { field.focus(); } }
  return Error(message);
}
/**
 * Card-level state so a failed read is visible where it happened, with a retry,
 * instead of only as a transient banner at the top of the page. `stale` means the
 * previous data is still on screen but is no longer live.
 */
function cardState(element, state, { message, retry } = {}) {
  if (!element) return;
  if (element.dataset) element.dataset.state = state || '';
  let banner = element.querySelector ? element.querySelector('[data-role="card-state"]') : null;
  if (state !== 'error' && state !== 'stale') { if (banner && banner.remove) banner.remove(); return; }
  if (!banner) {
    banner = node('div', '', 'card-state-banner');
    if (banner.dataset) banner.dataset.role = 'card-state';
    if (element.prepend) element.prepend(banner); else if (element.append) element.append(banner);
  }
  banner.replaceChildren();
  banner.append(node('span', message || (state === 'error' ? '读取失败' : '数据可能已过期')));
  if (retry) {
    const button = node('button', '重试', 'quiet small'); button.type = 'button';
    button.addEventListener('click', guarded(retry));
    banner.append(button);
  }
}
function formWritable(id, scope = selected) {
  return dirtyForms.get(id) !== identity(scope) && document.activeElement?.form !== $(id);
}
for (const id of ['settings-form', 'codex-form', 'keeper-form', 'pricing-form']) {
  for (const event of ['input', 'change']) $(id).addEventListener(event, () => dirtyForms.set(id, identity()));
}
const titles = { overview: '总览', accounts: '账号设置', models: '模型', usage: '用量', logs: '日志', release: '升级' };
const VIEWS = Object.keys(titles);

// ---- theme -----------------------------------------------------------------
// Three-state switcher (system / light / dark). The CSS already defined both
// palettes but nothing ever wrote data-theme, so the switch was dead code.
const THEME_KEY = 'mirasim-theme';
function themeChoice() { const v = store ? store.getItem(THEME_KEY) : null; return ['light', 'dark'].includes(v) ? v : 'system'; }
function applyTheme(choice) {
  if (root && root.dataset) { if (choice === 'system') delete root.dataset.theme; else root.dataset.theme = choice; }
  for (const btn of document.querySelectorAll('[data-theme-choice]') || []) {
    const on = btn.dataset.themeChoice === choice;
    if (btn.setAttribute) btn.setAttribute('aria-pressed', String(on));
    if (btn.classList && btn.classList.toggle) btn.classList.toggle('selected', on);
  }
}
function setTheme(choice) {
  if (!['system', 'light', 'dark'].includes(choice)) return;
  try { if (store) { if (choice === 'system') store.removeItem(THEME_KEY); else store.setItem(THEME_KEY, choice); } } catch { /* private mode */ }
  applyTheme(choice);
}

// ---- routing ---------------------------------------------------------------
// Views were pure in-memory state: reload always dropped you on overview and the
// back button did nothing. The hash is now the source of truth.
const viewFromHash = () => { const h = String((win && win.location ? win.location.hash : '') || '').replace(/^#\/?/, ''); return VIEWS.includes(h) ? h : 'overview'; };
let suppressHash = false;
function syncHash(next) {
  if (!win || !win.location || !win.history || !win.history.replaceState) return;
  const want = '#/' + next;
  if (win.location.hash === want) return;
  try { suppressHash = true; win.history.replaceState(null, '', want); } catch { /* file:// */ }
  setTimeout(() => { suppressHash = false; }, 0);
}

const KNOWN = ['claude', 'gpt', 'deepseek', 'kimi'];
const FAMILY_NAMES = { claude: 'Claude', gpt: 'GPT', deepseek: 'DeepSeek', kimi: 'Kimi', glm: 'GLM', other: '其他' };
const familyName = (f) => FAMILY_NAMES[f] || (f ? f.charAt(0).toUpperCase() + f.slice(1) : '其他');
const familyOrder = (f) => (KNOWN.includes(f) ? KNOWN.indexOf(f) : 10);
const ACTIONS = { deploy: '升级', rollback: '回退', start: '启动容器', stop: '停止容器', attach: '启动独立容器', 'account/host': '托管账号', 'account/import': '导入账号', 'account/unhost': '移出托管', 'account/pause': '暂停调度', 'account/resume': '恢复调度', model: '模型启停', 'models/family': '系列启停', settings: '运行设置', codex: 'Codex 账号', test: '模型测试', 'login/start': '发起登录', 'login/complete': '完成登录' };
const SCHED = { on: ['接单中', 'ok'], off: ['已暂停', 'warn'], unmanaged: ['未接入 sub2api', ''], unknown: ['确认中', 'warn'] };
Object.assign(ACTIONS, { 'account/access': '查看接入密钥', 'account/check': '检测账号连接' });
Object.assign(ACTIONS, { 'membership/refresh': '查询会员状态', 'window-keeper': '窗口任务设置', 'window-keeper/check': '检查额度窗口' });
async function groups() {
  if (groupsCache && Date.now() - groupsReadAt < 60000) return groupsCache;
  if (!groupsFlight) groupsFlight = api('groups', {}, 'main').then(rows => {
    groupsCache = rows; groupsReadAt = Date.now(); return rows;
  }).finally(() => { groupsFlight = null; });
  return groupsFlight;
}
function fillGroups(select, platforms, current, placeholder) {
  const keep = current ?? select.value;
  select.replaceChildren(node('option', placeholder));
  select.firstChild.value = '';
  for (const g of (groupsCache || []).filter((g) => platforms.includes(g.platform))) { const o = node('option', `${g.id} · ${g.name}（${g.platform}）`); o.value = String(g.id); select.append(o); }
  select.value = keep != null && [...select.options].some((o) => o.value === String(keep)) ? String(keep) : '';
}

function notice(text, error = false) {
  clearTimeout(noticeTimer);
  $('notice-text').textContent = text; $('notice').hidden = false; $('notice').classList.toggle('error', error);
  if (!error) noticeTimer = setTimeout(() => { $('notice').hidden = true; }, 6000);
}
function node(tag, text, cls) { const n = document.createElement(tag); n.textContent = text ?? ''; if (cls) n.className = cls; return n; }
function pill(text, tone) { return node('span', text, 'pill' + (tone ? ' ' + tone : '')); }
function empty(text) { return node('p', text, 'empty'); }
function relative(ms) {
  const diff = ms - Date.now(), abs = Math.abs(diff), future = diff > 0;
  const [n, unit] = abs < 60e3 ? [Math.max(1, Math.round(abs / 1e3)), '秒'] : abs < 3600e3 ? [Math.round(abs / 60e3), '分钟'] : abs < 86400e3 ? [Math.round(abs / 3600e3), '小时'] : [Math.round(abs / 86400e3), '天'];
  return future ? `${n} ${unit}后` : `${n} ${unit}前`;
}
const ms = (v) => (v == null ? '—' : v >= 10000 ? `${(v / 1000).toFixed(1)} s` : `${Math.round(v)} ms`);
function versionNewer(a, b) {
  const pa = String(a || '').split('.').map(Number), pb = String(b || '').split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  return false;
}
const label = (row) => row.account === 'main' ? (row.target === 'main' ? 'main' : `${row.target}（容器）`) : `${row.target} › ${row.account}`;
// sub2api is told its own concurrency when the account is registered; saving a new
// value has to carry over or sub2api keeps sending more requests than the gate allows.
function sub2SyncNote(sync) {
  if (!sync) return '';
  if (sync.applied) return `sub2api 并发已同步为 ${sync.concurrency}。`;
  return `本地并发已生效，但 sub2api 账号并发未能同步（${sync.error || '未知原因'}），请稍后重新保存或在 sub2api 里手动改为 ${sync.concurrency}。`;
}
async function api(operation, data = {}, target = selected.target) {
  const response = await fetch(host ? '/panel/api' : '/__panel/' + operation, { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-panel-key': key },
    body: JSON.stringify(host ? { operation, target, data } : data), signal: AbortSignal.timeout(operation === 'stop' ? 230000 : 60000) });
  const result = await response.json(); if (!response.ok) throw Error(result.error || `HTTP ${response.status}`); return result;
}
const scoped = (data = {}, scope = selected) => ({ account: scope.account, ...data });
function guarded(fn) {
  return async (event) => {
    event?.preventDefault();
    const btn = event?.submitter || (event?.currentTarget?.tagName === 'BUTTON' ? event.currentTarget : null);
    if (btn) { btn.disabled = true; btn.setAttribute('aria-busy', 'true'); }
    actionsBusy++;
    try { await fn(event); } catch (e) { notice(e.message, true); if ($('account-dialog').open) $('login-message').textContent = e.message; }
    finally { actionsBusy--; if (btn) { btn.disabled = btn.id === 'check-keeper' && (keeperRunning.has(identity()) || btn.dataset.policyDisabled === 'true'); btn.removeAttribute('aria-busy'); } }
  };
}
function stat(id, value, tone) { $(id).querySelector('strong').textContent = value; if (tone) $(id).dataset.tone = tone; else delete $(id).dataset.tone; }
/**
 * Blocking dialogs froze the 15 s poll, could not be styled, and could not be
 * driven predictably by keyboard-only users. MiraModal replaces them with an
 * in-page dialog that keeps focus, traps Tab and never auto-confirms.
 *
 * There is deliberately NO window.confirm fallback: a native dialog would block
 * the poll loop again, and silently cancelling is worse than saying so. If the
 * component failed to load the action refuses and tells the operator why.
 */
async function ask({ title, message = '', confirmLabel = '确定', cancelLabel = '取消', tone = 'default', requireTyped }) {
  if (!win || !win.MiraModal || typeof win.MiraModal.confirm !== 'function') {
    notice('确认对话框组件未加载，操作已取消。请刷新页面后重试。', true);
    return false;
  }
  return win.MiraModal.confirm({ title, message, confirmLabel, cancelLabel, tone, requireTyped });
}
/** Undoable action feedback; degrades to a plain notice without the component. */
function undoable(text, onUndo, undoLabel = '撤销') {
  if (win && win.MiraToast && typeof win.MiraToast.undo === 'function') return win.MiraToast.undo({ text, onUndo, undoLabel });
  notice(text);
}
function hideAccess() {
  clearTimeout(accessHideTimer); accessFor = '';
  $('access-key').value = ''; $('access-key').type = 'password'; $('access-base').value = ''; $('access-info').hidden = true;
}
async function revealAccess() {
  const identity = `${selected.target}|${selected.account}`;
  const r = await api('account/access', scoped({ reveal: true }));
  if (identity !== `${selected.target}|${selected.account}`) throw Error('当前账号已切换，请重新查看密钥');
  hideAccess(); accessFor = identity;
  $('access-info').hidden = false; $('access-base').value = r.base_url; $('access-key').value = r.api_key; $('access-key').type = 'text';
  accessHideTimer = setTimeout(hideAccess, 60000);
  return r.api_key;
}
function renderConnection() {
  const id = identity(), box = $('connection-check'), r = connectionResults.get(id), pending = connectionBusy.has(id), error = connectionErrors.get(id);
  renderChanged(box, [id, r, pending, error], () => {
  box.replaceChildren();
  if (pending) { box.dataset.tone = 'info'; box.append(node('strong', '正在检测，结果将自动更新…')); return; }
  if (error) { box.dataset.tone = 'bad'; box.append(node('strong', '检测暂未完成'), node('span', error)); return; }
  if (!r) { box.append(node('strong', '尚未检测')); delete box.dataset.tone; return; }
  const complete = r.bridge.ok && r.sub2api.ok === true;
  box.dataset.tone = !r.ok ? 'bad' : complete ? 'ok' : 'warn';
  box.append(node('strong', !r.ok ? '连接检测未通过' : complete ? '两段连接均通过' : '桥接器已连通，sub2 尚未检测'),
    node('span', r.bridge.message + (r.bridge.model_count != null ? ` · ${r.bridge.model_count} 个模型` : '') + ` · ${ms(r.bridge.elapsed_ms)}`),
    node('span', r.sub2api.message), node('span', '检测于 ' + new Date(r.checked_at).toLocaleTimeString()));
  });
}
async function checkConnection(target, account) {
  const scope = { target, account }, id = identity(scope);
  if (connectionFlights.has(id)) return connectionFlights.get(id);
  if (sameAccount(scope)) beginRead('connection-status', scope); // invalidate any older passive snapshot
  connectionBusy.add(id); connectionErrors.delete(id); if (sameAccount(scope)) renderConnection();
  schedulePoll(2000);
  const task = (async () => {
    try { const r = await api('account/check', { account }, target); connectionResults.set(id, r); return r; }
    catch (err) { connectionErrors.set(id, err.message); throw err; }
    finally { connectionBusy.delete(id); connectionFlights.delete(id); if (sameAccount(scope)) renderConnection(); }
  })();
  connectionFlights.set(id, task); return task;
}
async function connectionStatus() {
  const read = beginRead('connection-status'), id = identity(read.scope);
  if (connectionFlights.has(id)) { renderConnection(); return; }
  const data = await api('account/check/status', scoped({}, read.scope), read.scope.target);
  if (!read.valid() || connectionFlights.has(id)) return;
  if (data.result) { connectionResults.set(id, data.result); connectionErrors.delete(id); }
  if (data.running) connectionBusy.add(id); else connectionBusy.delete(id);
  renderConnection();
}
function quotaLevel(pct) { return pct == null ? '' : pct < 10 ? 'bad' : pct < 30 ? 'warn' : 'ok'; }
function fmtUnits(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
  const rounded = Math.round(v * 100) / 100;
  return rounded.toLocaleString('zh-CN', { maximumFractionDigits: 2 });
}
function membershipLabel(m) {
  if (!m?.available || m.stale) return ['账号方案待查询', ''];
  const expiry = Date.parse(m.expires_at);
  return !Number.isFinite(expiry) ? [`${m.plan} · 未提供到期时间（按额度计费）`, ''] : expiry <= Date.now()
    ? [`${m.plan} · 已到期`, 'bad'] : [`${m.plan} · ${relative(expiry)}到期`, expiry - Date.now() < 3 * 86400000 ? 'warn' : 'ok'];
}
function renderMembership(m) {
  const [text, tone] = membershipLabel(m), box = $('membership');
  renderChanged(box, [identity(), m, text], () => {
  box.replaceChildren(node('strong', text)); box.dataset.tone = tone;
  if (m?.expires_at) box.append(node('span', `历史到期字段：${new Date(m.expires_at).toLocaleString()}${m.stale ? '（历史值）' : ''}`));
  else if (m?.available && !m.stale) box.append(node('span', 'Mirasim 已按个人额度 / 空间额度扣费，无固定到期时间属正常情况。'));
  if (m?.observed_at) box.append(node('span', `查询于 ${new Date(m.observed_at).toLocaleString()}`));
  });
}
const KEEPER_REASONS = { disabled: '已关闭', checking: '正在检查窗口', waiting_for_window: '等待窗口到期或空闲证据', window_due: '窗口需要启动',
  quota_unknown: '额度信息未知或已过期', quota_exhausted: '额度暂不可用', unmetered: '账号不计量，无需启动窗口', account_restricted: '上游限制中，已跳过',
  daily_cap: '已达到滚动 24 小时次数上限', minimum_interval: '等待最小请求间隔', account_busy_or_paused: '账号忙碌或已暂停',
  membership_unavailable: '会员未知或已到期，已跳过', another_worker: '另一任务正在处理', model_unavailable: '所选模型当前不可用',
  stale_lock: '存在中断任务的锁，已停止发送；请确认旧任务停止后恢复', duplicate_identity: '同一 Mira 身份配置了重复任务，已暂停发送',
  accepted: '请求成功，等待窗口确认', confirmed: '复查确认窗口已在计时', unverified: '尚未确认窗口，等待完整周期后再检查',
  ambiguous: '请求结果不确定，暂不重发', failed: '请求失败，等待退避', dispatched: '发送记录已保存',
  state_unreadable: '状态文件不可读，已停止发送；请恢复记录', state_or_probe_error: '状态存储或预检失败，本轮已停止' };
async function keeperCard() {
  const read = beginRead('keeper'), id = identity(read.scope);
  const data = await api('window-keeper', scoped({}, read.scope), read.scope.target);
  if (!read.valid()) return;
  if (data.running) keeperRunning.add(id); else keeperRunning.delete(id);
  const box = $('keeper-status');
  renderChanged(box, [id, data], () => {
  box.replaceChildren(node('strong', data.running ? '正在检查，结果将自动更新…' : KEEPER_REASONS[data.reason] || data.reason));
  box.append(node('span', `近 24 小时已发送 ${data.sent_last_24h || 0} / ${data.max_per_day || 6} 次`));
  box.dataset.tone = ['state_unreadable', 'state_or_probe_error', 'failed'].includes(data.reason) ? 'bad' : data.reason === 'confirmed' ? 'ok' : '';
  });
  $('check-keeper').disabled = !data.enabled || Boolean(data.running);
  $('check-keeper').dataset.policyDisabled = String(!data.enabled);
  if (formWritable('keeper-form', read.scope)) {
    if (keeperModelsFor !== id) {
      let options;
      try {
        options = await api('models', scoped({}, read.scope), read.scope.target);
      } catch {
        options = data.model ? [{ id: data.model }] : [];
        if (read.valid()) box.append(node('span', '模型目录暂不可用，保留当前选择；可稍后刷新。'));
      }
      if (!read.valid() || !formWritable('keeper-form', read.scope)) return;
      const placeholder = node('option', '请选择模型…'); placeholder.value = '';
      $('keeper-model').replaceChildren(placeholder, ...options.filter(m => m.enabled || m.id === data.model).map(m => { const o = node('option', m.id); o.value = m.id; return o; }));
      keeperModelsFor = id;
    }
    if (!read.valid() || !formWritable('keeper-form', read.scope)) return;
    $('keeper-enabled').checked = data.enabled; $('keeper-cap').value = data.max_per_day || 6;
    $('keeper-5h').checked = data.windows?.includes('5h'); $('keeper-7d').checked = data.windows?.includes('7d');
    $('keeper-model').value = data.model || '';
  }
  renderChanged('keeper-history', [id, data.attempts], box => box.replaceChildren(...(data.attempts || []).map(a => {
    const line = node('div', '', 'event'); line.append(node('time', new Date(a.at).toLocaleString()),
      node('div', `${a.model} · ${(a.windows || []).join(' / ')}`), pill(KEEPER_REASONS[a.outcome] || a.outcome, a.outcome === 'confirmed' ? 'ok' : 'warn')); return line;
  })));
}
function quotaMini(quota, spaceCredit) {
  const box = node('div', '', 'quota-mini');
  if (!quota || !quota.available || quota.stale) {
    box.append(node('span', quota?.stale ? '个人额度待更新' : '个人额度未知', 'hint'));
  } else if (quota.unmetered) {
    box.append(node('span', '个人：不计量', 'hint'));
  } else {
    for (const w of (quota.windows || []).filter((w) => !w.model_scoped).slice(0, 2)) {
      const line = node('div', '', 'mini-line'); line.dataset.level = quotaLevel(w.remaining_percent);
      const labelText = w.name === 'personal' ? '个人' : `个人 ${w.name}`;
      const valText = w.remaining_percent == null
        ? (w.remaining != null ? `余 ${fmtUnits(w.remaining)}` : '?')
        : (w.remaining != null && w.budget != null ? `${fmtUnits(w.remaining)}/${fmtUnits(w.budget)} (${w.remaining_percent}%)` : `${w.remaining_percent}%`);
      line.append(node('span', labelText), node('b', valText));
      const meter = node('div', '', 'meter'), fill = document.createElement('i'); fill.style.width = Math.max(0, Math.min(100, w.remaining_percent ?? 0)) + '%'; meter.append(fill); line.append(meter);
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

/** Every Mira account across every target: hosted accounts plus separate containers. */
async function fleet() {
  const read = beginRead('fleet');
  const targets = host ? await api('targets') : [{ name: 'main' }];
  const rows = (await Promise.all(targets.map(async (t) => {
    try {
      const s = await api('status', { account: 'main' }, t.name);
      const list = Array.isArray(s.accounts) && s.accounts.length ? s.accounts : [{ key: 'main', account_name: '?', sub2api: s.sub2api, quota: s.quota, space_credit: s.space_credit, inflight: s.inflight, counters: s.counters, hold: s.hold }];
      return list.map((a) => ({ target: t.name, account: a.key, version: s.version, hosting: Boolean(s.hosting), summary: a }));
    } catch (e) {
      const previous = fleetRows.filter(r => r.target === t.name);
      return previous.length ? previous.map(r => ({ ...r, error: e.message })) : [{ target: t.name, account: 'main', error: e.message, summary: {} }];
    }
  }))).flat();
  if (!read.valid()) return;
  fleetRows = rows;
  fleetLoadedAt = new Date().toISOString();
  if (!rows.some((r) => r.target === selected.target && r.account === selected.account)) setSelectedAccount({ target: rows[0]?.target || 'main', account: rows[0]?.account || 'main' });
  renderChanged('target', rows.map(r => identity(r)), box => box.replaceChildren(...rows.map((r) => { const o = node('option', label(r)); o.value = identity(r); return o; })));
  $('target').value = `${selected.target}|${selected.account}`;
  for (const r of rows) {
    const id = identity(r), a = r.summary;
    if (!fleetNodes.has(id)) {
      const wrap = node('div', '', 'fleet-item');
      const tick = document.createElement('input'); tick.type = 'checkbox'; tick.className = 'fleet-pick';
      tick.addEventListener('change', () => { if (tick.checked) picked.add(id); else picked.delete(id); renderPicked(); });
      const row = node('button', '', 'fleet-row'); row.type = 'button';
      row.addEventListener('click', guarded(async () => { await selectAccount({ target: r.target, account: r.account }); }));
      wrap.append(tick, row); wrap.row = row; wrap.tick = tick;
      fleetNodes.set(id, wrap);
    }
    const wrap = fleetNodes.get(id), row = wrap.row;
    wrap.tick.checked = picked.has(id);
    wrap.tick.setAttribute('aria-label', `选择 ${label(r)}`);
    row.classList.toggle('current', sameAccount(r));
    renderChanged(row, [a, r.error], () => {
    const name = node('div', '', 'fleet-name'); name.append(node('b', label(r)), node('span', a.account_name ? `sub2: ${a.account_name}` : r.error || '', 'hint'));
    if (spaceIsPaying(a.space_credit)) {
      name.append(pill(`空间付费 · ${a.space_credit.active_node_name || a.space_credit.active_node_id}`, 'ok'));
    } else if (a.membership?.available && !a.membership.stale && a.membership.plan) {
      name.append(pill(`个人额度 · ${a.membership.plan}`, ''));
    }
    const state = node('div', '', 'fleet-state');
    if (r.error) state.append(pill('无法连接', 'bad'));
    else {
      const [text, tone] = SCHED[a.sub2api?.schedulable] || SCHED.unknown; state.append(pill(a.hold ? '手动暂停' : text, a.hold ? 'warn' : tone));
      if (a.sub2api?.managed && !a.sub2api.reachable) state.append(pill('sub2api 连不上', 'warn'));
      if (a.needs_reauth) {
        state.append(pill('需要重新登录', 'bad'));
      } else if (a.relay && a.relay.ready === false) {
        // The relay names the reason in machine fields; "quota" means the account's
        // personal/shared pool is spent (retry-after), not that the credential is dead.
        const failure = a.last_probe_failure;
        const quota = failure?.kind === 'quota';
        const waitMin = a.probe_cooldown_sec_left ? Math.ceil(a.probe_cooldown_sec_left / 60) : (failure?.retry_after_sec ? Math.round(failure.retry_after_sec / 60) : 0);
        state.append(pill(quota ? (waitMin ? `额度用完 · ${waitMin} 分钟后重试` : '额度用完') : '上游未连通', quota ? 'warn' : 'bad'));
      }
      if (a.sub2api_codex?.managed) state.append(pill(`Codex ${SCHED[a.sub2api_codex.schedulable]?.[0] || '等待'}`, a.sub2api_codex.schedulable === 'on' ? 'info' : ''));
    }
    const load = node('div', '', 'fleet-load'); const c = a.counters || {};
    load.append(node('b', a.inflight == null ? '—' : String(a.inflight)), node('span', `在途 · 成功 ${c.ok ?? '—'} · 失败 ${c.err ?? '—'}`, 'hint'));
    row.replaceChildren(name, state, quotaMini(a.quota, a.space_credit), load);
    });
  }
  for (const id of fleetNodes.keys()) if (!rows.some(r => identity(r) === id)) fleetNodes.delete(id);
  for (const id of [...picked]) if (!fleetNodes.has(id)) picked.delete(id);
  renderFleet(); renderAlerts(); renderPicked();
}

function renderFleet() {
  const rows = visibleAccounts(), on = fleetRows.filter(r => r.summary.sub2api?.schedulable === 'on').length;
  // Search, filters and the alert list only earn their space once there are enough accounts to lose one.
  const few = fleetRows.length <= 4;
  const bar = $('account-search').closest ? $('account-search').closest('.filter-bar') : null;
  if (bar) bar.hidden = few && !$('account-search').value && ($('account-filter').value || 'all') === 'all';
  $('account-alerts').dataset.few = few ? 'yes' : 'no';
  $('fleet-summary').textContent = `${fleetRows.length} 个账号，${on} 个接单中${rows.length !== fleetRows.length ? `，显示 ${rows.length} 个` : ''}`;
  renderChanged('fleet', rows.map(r => identity(r)), box => box.replaceChildren(...(rows.length
    ? rows.map(r => fleetNodes.get(identity(r))) : [empty('没有匹配的账号。')])));
}
function renderAlerts() {
  const rows = fleetRows.map(r => ({ row: r, flags: accountFlags(r) })).filter(r => r.flags.length);
  const counts = { reauth: 0, quota_exhausted: 0, low_quota: 0, other: 0 };
  for (const item of rows) for (const flag of item.flags) { if (flag in counts) counts[flag]++; else counts.other++; }
  renderChanged('account-alerts', [rows.map(r => [identity(r.row), r.row.summary.account_name, r.flags]), counts], box => {
    // Nothing wrong → render nothing; a row of "0" counters is noise.
    box.replaceChildren();
    if (!rows.length) return;
    const top = node('div', '', 'alert-summary');
    for (const [name, count, tone] of [['登录失效', counts.reauth, 'bad'], ['个人额度用完', counts.quota_exhausted, 'bad'], ['个人额度偏低', counts.low_quota, 'warn'], ['其他问题', counts.other, 'info']]) if (count) top.append(pill(`${name} ${count}`, tone));
    box.append(top);
    for (const {row,flags} of rows.slice(0,10)) {
      const button = node('button', '', 'account-alert'); button.type = 'button';
      button.append(node('b', row.summary.account_name || label(row)), node('span', flags.map(f => FLAG_LABELS[f] || f).join(' · '), 'hint'));
      button.addEventListener('click', guarded(async () => { await selectAccount({target:row.target,account:row.account}); await showView('accounts'); }));
      box.append(button);
    }
    if (rows.length > 10) box.append(node('p', `还有 ${rows.length - 10} 个，筛选“有问题的”可以看到全部。`, 'hint'));
  });
}

function renderBatch() {
  const box = $('fleet-checks'), task = batchCheck;
  $('stop-checks').hidden = !task?.running;
  $('retry-checks').hidden = Boolean(task?.running) || !task?.items.some(i => i.state === 'failed');
  if (!task) return;
  const done = task.items.filter(i => ['passed','partial','failed'].includes(i.state)).length;
  const verb = task.verb || '检测';
  $('batch-progress').textContent = `${task.running ? task.cancelled ? '正在停止' : `正在${verb}` : task.cancelled ? '已停止' : `${verb}完成`} · ${done} / ${task.items.length} · 失败 ${task.items.filter(i=>i.state==='failed').length}`;
  renderChanged(box, task.items.map(i => [identity(i), i.state, i.message]), () => {
    box.replaceChildren(...task.items.map(item => {
      const row = node('div', '', 'batch-result');
      row.append(node('b', item.name), node('span', item.message || ({queued:'等待',running:`${task.verb || '检测'}中…`,cancelled:'未执行'}[item.state] || ''), 'hint'),
        pill(({queued:'等待',running:'进行中',passed:task.verb && task.verb !== '检测' ? '完成' : '通过',partial:'部分通过',failed:'失败',cancelled:'已取消'})[item.state], item.state==='passed'?'ok':item.state==='failed'?'bad':item.state==='partial'?'warn':''));
      return row;
    }));
  });
}
/** The default batch job: connection check, no inference. */
const CHECK_JOB = { verb: '检测', run: async (item) => {
  const r = await checkConnection(item.target, item.account);
  return { state: !r.ok ? 'failed' : r.sub2api.ok === true ? 'passed' : 'partial',
    message: `${r.bridge.ok ? 'bridge 已通' : 'bridge 未通'} · ${r.sub2api.ok === true ? 'sub2api 已通' : r.sub2api.ok === false ? 'sub2api 未通' : 'sub2api 未注册/未测试'}` };
} };
/** Run one job over many accounts, one at a time, with stop and retry-failed. */
async function runBatch(rows, job = CHECK_JOB) {
  if (batchCheck?.running) throw Error('上一个批量操作还在进行，请先停止或等它完成');
  if (!rows.length) throw Error('没有选中账号');
  const task = {running:true,cancelled:false,job,verb:job.verb,items:rows.map(r=>({target:r.target,account:r.account,name:r.summary?.account_name||r.name||label(r),state:'queued'}))};
  batchCheck = task; renderBatch();
  try {
    for (const item of task.items) {
      if (task.cancelled) break;
      item.state = 'running'; renderBatch();
      try { Object.assign(item, await job.run(item)); }
      catch (err) { item.state='failed'; item.message=err.message; }
      renderBatch();
    }
  } finally {
    task.running=false;
    for (const item of task.items) if (item.state==='queued') item.state='cancelled';
    renderBatch();
  }
  if (job !== CHECK_JOB) await fleet().catch(() => {});
}

function renderTrend(history) {
  const box = $('trend'); box.replaceChildren();
  const now = Math.floor(Date.now() / 60000) * 60000, byMinute = new Map((history || []).map((h) => [h.t, h]));
  const minutes = Array.from({ length: 60 }, (_, i) => now - (59 - i) * 60000).map((t) => byMinute.get(t) || { t, ok: 0, err: 0, fallback: 0 });
  const max = Math.max(1, ...minutes.map((m) => (m.ok || 0) + (m.err || 0)));
  let total = 0, okTotal = 0;
  for (const m of minutes) {
    const ok = m.ok || 0, err = m.err || 0, fb = m.fallback || 0; total += ok + err; okTotal += ok;
    const bar = node('div', '', 'bar'); bar.title = `${new Date(m.t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · 成功 ${ok} · 失败 ${err}${fb ? ` · 被替换 ${fb}` : ''}`;
    const okEl = node('i', '', 'ok'), errEl = node('i', '', 'bad'), fbEl = node('i', '', 'warn');
    okEl.style.height = `${(ok / max) * 100}%`; errEl.style.height = `${(err / max) * 100}%`; fbEl.style.height = fb ? '3px' : '0';
    bar.append(errEl, okEl, fbEl); box.append(bar);
  }
  $('trend-summary').textContent = total ? `${total.toLocaleString()} 次，成功率 ${Math.round((okTotal / total) * 100)}%` : '没有请求';
}
function renderLatency(latency) {
  const box = $('latency'); box.replaceChildren();
  const rows = Object.entries(latency || {}).sort((a, b) => b[1].count - a[1].count).slice(0, 12);
  if (!rows.length) { box.append(empty('还没有请求')); return; }
  for (const [model, l] of rows) {
    const row = node('div', '', 'lat-row'), name = node('div', '', 'lat-name');
    name.append(node('b', model), node('span', `${l.count} 次 · 成功 ${l.count ? Math.round((l.ok / l.count) * 100) : 0}% · ${l.last_at ? relative(Date.parse(l.last_at)) : ''}`, 'hint'));
    const nums = node('div', '', 'lat-nums');
    for (const [k, v] of [['首字节', l.ttfb_p50_ms], ['中位', l.total_p50_ms], ['P95', l.total_p95_ms]]) { const m = node('div'); m.append(node('label', k), node('b', ms(v))); if (k === 'P95' && v > 30000) m.dataset.tone = 'warn'; nums.append(m); }
    if (l.last_ok === false) name.append(pill('最近一次失败', 'bad'));
    row.append(name, nums); box.append(row);
  }
}

function renderGptRequest(data) {
  renderChanged('gpt-request', [identity(), data], box => {
    box.replaceChildren();
    if (!data) { box.append(node('strong', '尚无 GPT 请求记录')); return; }
    const sources = { client: '客户端指定', history: '由历史中的 configuration_update 控制', account_default: '账号默认', upstream_default: '上游默认', messages: 'Messages 协议' };
    box.append(node('strong', `${data.protocol} · ${data.ok ? '完成' : '失败/中断'}`),
      node('span', `请求 ${data.requested} → 上游报告 ${data.served || '未知'}`),
      node('span', `发送推理档 ${data.sent_effort || '未设置'}（${sources[data.effort_source] || '未知来源'}）· 上游报告 ${data.reported_effort || '未提供'}`),
      node('span', `历史条目 ${data.input_items} · 输出上限 ${data.max_output_tokens ?? '未设置'} · 推理 Token ${data.reasoning_tokens ?? '未提供'}`),
      node('span', `上下文压缩 ${data.context_management ? '已透传' : '未设置'} · previous_response_id ${data.previous_response ? '已透传' : '未设置'} · ${new Date(data.at).toLocaleString()}`));
    if (data.protocol === 'messages') box.append(node('span', '当前经过 Messages 协议；Codex 请检查 sub2 分组和专用账号接法。'));
  });
}

/**
 * Space credit: every node Mirasim exposes, its balance, and which pool currently
 * pays. The personal ledger is a separate card above; this one is the only place a
 * space balance appears, because /v1/limits does not know about spaces at all.
 */
let spacesCache = { at: 0, key: '' };
async function spaceCard(force = false) {
  const scope = { ...selected };
  const key = identity(scope);
  if (!force && spacesCache.key === key && Date.now() - spacesCache.at < 30000) return;
  const box = $('spaces'); if (!box) return;
  let data;
  try { data = await api('space-credit', scoped({}, scope), scope.target); }
  catch (err) {
    if (!sameAccount(scope)) return;
    box.replaceChildren(empty(err.message.includes('relay') ? '空间额度需要 relay 后端' : `读取失败：${err.message}`));
    return;
  }
  if (!sameAccount(scope)) return;
  spacesCache = { at: Date.now(), key };
  $('space-time').textContent = `读取于 ${new Date().toLocaleTimeString()}`;
  const rows = data.spaces || [];
  if (!rows.length) { box.replaceChildren(empty('这个账号没有空间')); return; }
  box.replaceChildren(...rows.map((row) => {
    const c = row.credit || {};
    const card = node('div', '', 'space-row');
    card.dataset.funded = c.space_funded ? 'yes' : 'no';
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
      line.append(node('b', fmtUnits(Number(c.balance))), node('span', ` 剩余，共充值 ${fmtUnits(Number(c.funded))}`));
      card.append(line);
      const pct = Math.max(0, Math.min(100, (c.balance / c.funded) * 100));
      const meter = node('div', '', 'meter'), fill = document.createElement('i');
      fill.style.width = pct + '%'; meter.append(fill); card.append(meter);
      if (c.me?.cap != null) card.append(node('p', `你的上限 ${fmtUnits(Number(c.me.cap))}，已用 ${fmtUnits(Number(c.me.used ?? 0))}`, 'hint'));
    }
    // An unfunded space cannot pay; offering the switch only to bounce back is a dead button.
    const canSwitchToSpace = known && c.payer !== 'space' && Number(c.balance) > 0;
    if (canSwitchToSpace) {
      const btn = node('button', '用这个空间付费', 'secondary small');
      btn.type = 'button';
      btn.addEventListener('click', guarded(async () => {
        const scope2 = { ...selected };
        btn.disabled = true;
        try {
          const r = await api('space-pool', scoped({ node: row.node_id, mode: 'space', confirm: true }, scope2), scope2.target);
          if (!sameAccount(scope2)) return;
          const after = r.credit;
          notice(`之后的请求从「${row.name || row.node_id}」扣费${after && after.balance != null ? `，余额 ${fmtUnits(Number(after.balance))}` : ''}。`,
            !after || !after.space_funded);
          spacesCache.at = 0; await spaceCard(true);
        } catch (err) { notice(`切换失败：${err.message}`, true); }
        finally { btn.disabled = false; }
      }));
      card.append(btn);
    } else if (c.payer === 'space') {
      const actions = node('div', '', 'row');
      const backBtn = node('button', '改回个人额度付费', 'quiet small');
      backBtn.type = 'button';
      backBtn.addEventListener('click', guarded(async () => {
        const scope2 = { ...selected };
        backBtn.disabled = true;
        try {
          await api('space-pool', scoped({ node: row.node_id, mode: 'personal', confirm: true }, scope2), scope2.target);
          if (!sameAccount(scope2)) return;
          notice('之后的请求改回从个人额度扣费。');
          spacesCache.at = 0; await spaceCard(true);
        } catch (err) { notice(`切回失败：${err.message}`, true); }
        finally { backBtn.disabled = false; }
      }));
      actions.append(backBtn);
      card.append(actions);
    }
    card.append(spaceManage(row));
    return card;
  }));
}

/**
 * Delete a space, or hand it to another member — the two space-management actions
 * the official client offers. Both are irreversible or ownership-changing, so each
 * goes through an explicit dialog; deleting also requires typing the space name.
 */
function spaceManage(row) {
  const label = row.name || row.node_id;
  const wrap = node('div', '', 'space-manage');
  const toggle = node('button', '管理空间', 'quiet small');
  toggle.type = 'button';
  toggle.setAttribute('aria-expanded', 'false');
  const panel = node('div', '', 'space-manage-body');
  panel.hidden = true;
  const reload = async () => {
    const scope = { ...selected };
    panel.replaceChildren(node('p', '正在读取成员…', 'hint'));
    let info;
    try { info = await api('space-members', scoped({ node: row.node_id }, scope), scope.target); }
    catch (err) { if (sameAccount(scope)) panel.replaceChildren(node('p', `读取成员失败：${err.message}`, 'hint')); return; }
    if (!sameAccount(scope)) return;
    const parts = [];
    const t = info.owner_transfer;
    if (t) {
      const who = info.members.find((m) => m.user_id === t.to_user_id);
      const line = node('div', '', 'row');
      line.append(node('p', `待对方接受：转让给 ${who?.name || who?.email || t.to_email || t.to_user_id}`, 'hint'));
      const act = (text, action, tone) => {
        const btn = node('button', text, tone || 'quiet small'); btn.type = 'button';
        btn.addEventListener('click', guarded(async () => {
          if (action !== 'cancel' && !await ask({ title: action === 'accept' ? `接受「${label}」的转让？` : `拒绝「${label}」的转让？`,
            message: action === 'accept' ? '接受后你成为所有者：空间额度的开关、删除空间和转让都归你。' : '对方仍是所有者。', confirmLabel: text })) return;
          await api('space-transfer', scoped({ node: row.node_id, action }, scope), scope.target);
          notice(action === 'cancel' ? '已撤回转让' : action === 'accept' ? `已接受，你现在是「${label}」的所有者` : '已拒绝转让');
          spacesCache.at = 0; await spaceCard(true);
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
        const btn = node('button', '转让给 TA', 'quiet small'); btn.type = 'button';
        btn.addEventListener('click', guarded(async () => {
          if (!await ask({ title: `把「${label}」转让给 ${m.name || m.email || m.user_id}？`,
            message: '对方接受后，空间额度的开关、删除空间和转让都归对方，你成为管理员。对方接受前可以撤回。',
            confirmLabel: '发起转让', tone: 'danger' })) return;
          await api('space-transfer', scoped({ node: row.node_id, action: 'start', to_user_id: m.user_id, confirm: true }, scope), scope.target);
          notice(`已向 ${m.name || m.email || m.user_id} 发起转让，等待对方接受`);
          await reload();
        }));
        line.append(btn);
        parts.push(line);
      }
    }
    if (row.owner) {
      const del = node('button', '删除空间', 'danger small'); del.type = 'button';
      del.addEventListener('click', guarded(async () => {
        if (!await ask({ title: `删除「${label}」？`,
          message: row.kind === 'managed'
            ? '云端空间会被释放：里面的工作区、会话和文件、成员以及空间余额一起清除，不能恢复。'
            : '这台电脑的空间会被删除：成员和空间余额一起清除，不能恢复。',
          confirmLabel: '删除空间', tone: 'danger', requireTyped: label })) return;
        await api('space-delete', scoped({ node: row.node_id, confirm: true, confirm_name: label }, scope), scope.target);
        notice(`「${label}」已删除`);
        spacesCache.at = 0; await spaceCard(true);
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
  wrap.append(toggle, panel);
  return wrap;
}
async function overview() {
  const read = beginRead('overview');
  const memberRead = beginRead('membership', read.scope);
  if (accessFor !== `${selected.target}|${selected.account}`) hideAccess();
  renderConnection();
  let s, runtime;
  try { [s, runtime] = await Promise.all([api('summary', scoped({}, read.scope), read.scope.target), api('status', scoped({}, read.scope), read.scope.target)]); }
  catch (err) { if (read.valid()) { bridgeVersion = null; $('current-version').textContent = '—'; } throw err; }
  if (!read.valid()) return;
  const sub = runtime.sub2api || {};
  if (memberRead.valid()) renderMembership(runtime.membership);
  renderGptRequest(runtime.last_gpt_request);
  bridgeVersion = runtime.version || null;
  stat('stat-version', runtime.version || '未知');
  $('current-version').textContent = runtime.version || '—'; $('aside-version').textContent = runtime.version ? `bridge ${runtime.version}` : '';
  const scheduling = sub.schedulable || runtime.schedulable;
  const sched = runtime.hold ? ['手动暂停', 'warn'] : SCHED[scheduling] || SCHED.unknown;
  stat('stat-schedule', sched[0], sched[1]);
  $('reach').textContent = (sub.reachable ?? runtime.reachable) ? 'sub2api 能连上' : 'sub2api 还没连上';
  stat('stat-inflight', String(runtime.inflight ?? '—'));
  $('stat-inflight').querySelector('span').textContent = runtime.kimi_inflight ? `其中 Kimi ${runtime.kimi_inflight} 个` : `上限 ${s.max_concurrency ?? '—'}`;
  const me = (runtime.accounts || []).find((a) => a.key === selected.account) || {};
  const okAt = runtime.last_upstream_ok_at ? Date.parse(runtime.last_upstream_ok_at) : null;
  stat('stat-upstream', okAt ? relative(okAt) : '尚无', okAt && Date.now() - okAt < 3600e3 ? 'ok' : okAt ? 'warn' : '');
  $('upstream-sub').textContent = me.relay ? (me.relay.ready ? 'Mirasim 已连通' : 'Mirasim 未连通') : runtime.backoff_sec_left ? `退避中 ${runtime.backoff_sec_left}s` : `运行 ${Number.isFinite(runtime.uptime_sec) ? (runtime.uptime_sec >= 86400 ? `${Math.floor(runtime.uptime_sec / 86400)} 天` : `${Math.floor(runtime.uptime_sec / 3600)} 小时`) : '—'}`;
  if (runtime.backoff_sec_left) $('upstream-sub').textContent = `上游限流退避中 ${runtime.backoff_sec_left}s`;

  const codex = runtime.sub2api_codex || {};
  const codexText = codex.managed ? `${SCHED[codex.schedulable]?.[0] || '确认中'}${codex.reachable ? '' : ' · sub2api 还没连上'}` : '未启用';
  const kind = selected.account !== 'main' ? '托管账号（与主账号共用地址）' : runtime.hosting ? '主账号' : '独立 bridge';
  const up = runtime.uptime_sec;
  const info = { '账号': label(selected), '类型': kind, 'sub2api 账号名': s.account_name, 'sub2api 分组': (s.group_ids || []).join(', ') || '未设置', 'sub2api 访问地址': s.public_base_url || '本机端口', '并发上限': `${s.max_concurrency ?? '—'}（Kimi ${s.kimi_max_concurrency ?? '—'}）`, 'Kimi 推理档': s.kimi_default_effort === undefined ? '—' : (s.kimi_default_effort || '不改动'), 'Codex 账号': codexText, '模型被替换时': s.model_fallback === 'forbid' ? '中断' : '照常返回', '已运行': Number.isFinite(up) ? (up >= 86400 ? `${Math.floor(up / 86400)} 天 ${Math.floor(up % 86400 / 3600)} 小时` : `${Math.floor(up / 3600)} 小时 ${Math.floor(up % 3600 / 60)} 分`) : '—' };
  for (const id of ['connection', 'account-info']) renderChanged(id, [identity(read.scope), info], box => { box.replaceChildren(); for (const [k, v] of Object.entries(info)) box.append(node('dt', k), node('dd', v)); });
  $('selected-title').textContent = label(selected);
  $('selected-sub').textContent = `${sched[0]} · sub2api 账号 ${s.account_name || '—'}`;
  const container = selected.account === 'main' && host;
  $('start-account').hidden = !container; $('stop-account').hidden = !container;
  $('pause-account').hidden = Boolean(runtime.hold); $('resume-account').hidden = !runtime.hold;
  if (formWritable('settings-form', read.scope)) {
    if (s.max_concurrency) $('max-concurrency').value = s.max_concurrency;
    if (s.kimi_max_concurrency) $('kimi-concurrency').value = s.kimi_max_concurrency;
    $('replay-buffer').value = s.replay_buffer_mb ?? '';
    $('replay-buffer').disabled = s.replay_buffer_mb === undefined;
    if (s.model_fallback) $('model-fallback').value = s.model_fallback;
    if (s.kimi_default_effort !== undefined) $('kimi-effort').value = s.kimi_default_effort;
    if (s.gpt_default_effort !== undefined) $('gpt-effort').value = s.gpt_default_effort;
  }
  if (view !== 'overview') { markRefreshed(); return; }
  renderChanged('trend', [identity(read.scope), runtime.history, Math.floor(Date.now() / 60000)], () => renderTrend(runtime.history));
  renderChanged('latency', [identity(read.scope), runtime.latency], () => renderLatency(runtime.latency));
  const quota = runtime.quota || {};
  renderChanged('quota', [identity(read.scope), quota, Math.floor(Date.now() / 60000)], () => {
  $('quota').replaceChildren();
  $('quota-time').textContent = quota.observed_at ? `${relative(Date.parse(quota.observed_at) || quota.observed_at)}更新${quota.stale ? '（已过时）' : ''}` : '尚未读取';
  if (!quota.available || quota.stale) $('quota').append(empty(quota.stale ? '数据已过时，等下一次自动读取。' : '还没读到个人额度。'));
  else if (quota.unmetered) $('quota').append(empty('上游标记为不计量'));
  if (quota.available && !quota.stale) for (const w of quota.windows || []) {
    const pct = w.remaining_percent, box = node('div', '', 'quota-window');
    box.dataset.level = w.exhausted ? 'bad' : quotaLevel(pct);
    const head = node('div', '', 'quota-head');
    head.append(node('span', w.name === 'personal' ? '个人额度池' : `个人额度 · ${w.name}`));
    if (w.model_scoped) head.append(node('span', '模型专用', 'chip'));
    if (w.exhausted) head.append(node('span', '已耗尽', 'chip'));
    const headline = pct == null
      ? (w.remaining != null ? `剩余 ${fmtUnits(w.remaining)}` : '未知')
      : (w.exhausted ? '剩余 0%（已耗尽）' : `剩余 ${pct}%`);
    box.append(head, node('strong', headline));
    if (w.remaining != null || w.budget != null || w.used != null) {
      const parts = [];
      if (w.remaining != null && w.budget != null) parts.push(`剩余 ${fmtUnits(w.remaining)} / 总额 ${fmtUnits(w.budget)}`);
      else if (w.remaining != null) parts.push(`剩余 ${fmtUnits(w.remaining)}`);
      else if (w.budget != null) parts.push(`总额 ${fmtUnits(w.budget)}`);
      if (w.used != null) parts.push(`已用 ${fmtUnits(w.used)}`);
      box.append(node('p', parts.join(' · ') + '（上游单位）', 'hint'));
    }
    if (pct != null) { const meter = node('div', '', 'meter'), fill = document.createElement('i'); fill.style.width = Math.max(0, Math.min(100, pct)) + '%'; meter.append(fill); box.append(meter); }
    const reset = node('p', w.reset_at ? `${relative(Date.parse(w.reset_at) || w.reset_at)}重置` : '按量计费（无固定重置时间）', 'hint');
    if (w.reset_at) reset.title = new Date(w.reset_at).toLocaleString();
    box.append(reset); $('quota').append(box);
  }
  });

  spaceCard().catch(() => {});

  const c = runtime.counters || {};
  renderChanged('traffic', [identity(read.scope), c], () => {
  $('traffic').replaceChildren();
  for (const [name, value, tone] of [['总请求', c.total], ['成功', c.ok, 'ok'], ['失败', c.err, c.err ? 'bad' : ''], ['被拒绝', c.rejected, c.rejected ? 'warn' : ''], ['模型被替换', c.fallback, c.fallback ? 'warn' : '']]) {
    const m = node('div', '', 'metric'); if (tone) m.dataset.tone = tone;
    m.append(node('label', name), node('strong', value == null ? '—' : Number(value).toLocaleString())); $('traffic').append(m);
  }
  });
  $('backoff').hidden = !runtime.backoff_sec_left; $('backoff').textContent = `上游限流退避中 · ${runtime.backoff_sec_left}s`;
  const fb = runtime.last_fallback;
  $('fallback-note').hidden = !fb;
  if (fb) $('fallback-note').textContent = `最近一次模型替换：请求 ${fb.requested}，实际由 ${fb.served} 回复 · ${relative(Date.parse(fb.at))}`;
  const se = runtime.last_stream_error;
  $('stream-error').hidden = !se;
  if (se) $('stream-error').textContent = `最近一次流异常：${se.code || '未知'} · ${se.model || '未知模型'} · ${se.at ? relative(Date.parse(se.at)) : ''}`;
  markRefreshed();
}

// ---- re-login --------------------------------------------------------------
// A refresh token refused permanently (revoked / rotated elsewhere / expired)
// cannot be waited out. The panel reports the state; this drives the replacement
// sign-in, which rewrites only the credential file.
let reauthSession = null, reauthFor = '';
function renderReauth(state) {
  const box = $('reauth-state'); if (!box) return;
  box.replaceChildren();
  if (!state) { box.append(node('strong', '尚未检查'), node('span', '打开账号页时会读取一次当前账号的登录状态。')); return; }
  if (state.needs_reauth) {
    box.dataset.tone = 'bad';
    box.append(node('strong', '登录已失效，需要重新登录'),
      node('span', `上游拒绝刷新凭证（${state.reason || '原因未提供'}）${state.since ? ' · ' + relative(Date.parse(state.since)) : ''}。这一状态不会自行恢复。`));
  } else {
    box.dataset.tone = 'ok';
    box.append(node('strong', '登录状态正常'),
      node('span', state.credential_saved === false ? '但凭证文件缺失，建议重新登录或导入。' : '刷新凭证仍可用；额度不足或限流不属于登录失效。'));
  }
  if ($('reauth-actions')) $('reauth-actions').hidden = !state.needs_reauth;
}
async function reauthState() {
  const scope = { ...selected };
  try {
    const state = await api('reauth', scoped({}, scope), scope.target);
    if (!sameAccount(scope)) return null;
    reauthFor = identity(scope); renderReauth(state); return state;
  } catch (err) {
    if (sameAccount(scope)) {
      reauthFor = identity(scope);
      const box = $('reauth-state');
      if (box) { box.dataset.tone = 'warn'; box.replaceChildren(node('strong', '无法读取登录状态'), node('span', err.message)); }
    }
    return null;
  }
}
function reauthMessage(text) { const el = $('reauth-message'); if (el) el.textContent = text || ''; }
async function startReauth() {
  const scope = { ...selected };
  // The panel identifies the account by profile; 'main' is this bridge's own.
  const profile = scope.account;
  reauthMessage('正在发起授权…');
  const r = await api('login/start', { profile, provider: 'google', renew: true }, scope.target);
  if (!sameAccount(scope)) return;
  reauthSession = { id: r.id, target: scope.target, profile };
  if ($('reauth-box')) $('reauth-box').hidden = false;
  if ($('reauth-actions')) { $('reauth-actions').hidden = false; }
  if ($('reauth-cancel')) $('reauth-cancel').hidden = false;
  const link = $('reauth-link');
  if (link) {
    if (r.url) { link.href = r.url; link.hidden = false; } else link.hidden = true;
  }
  if ($('reauth-prompt')) $('reauth-prompt').firstChild && ($('reauth-prompt').firstChild.textContent = r.provider === 'email' ? '把邮件里的验证码填到这里' : '把授权后跳转的完整地址粘贴到这里');
  reauthMessage('等待授权回调，请在同一次登录里完成。');
}
async function finishReauth(r) {
  reauthSession = null;
  if ($('reauth-box')) $('reauth-box').hidden = true;
  if ($('reauth-cancel')) $('reauth-cancel').hidden = true;
  reauthMessage('');
  notice(r.saved ? `${label(selected)} 已重新登录，新凭证已生效，无需重启。` : '重新登录未完成。');
  await refresh();
}
async function queryReauth() {
  if (!reauthSession) return;
  const session = reauthSession;
  const r = await api('login/status', { id: session.id }, session.target).catch((e) => ({ stage: 'error', message: e.message }));
  if (reauthSession !== session) return;
  if (r.stage === 'saved') return finishReauth(r);
  if (r.stage === 'failed') { reauthSession = null; reauthMessage('重新登录未完成，旧凭证未被修改。可重新发起。'); return; }
  if (r.stage === 'error') { reauthMessage(`查询失败：${r.message}`); return; }
  reauthMessage(r.stage === 'waiting' ? '等待授权回调。' : '正在校验并保存新凭证…');
}

async function codexCard() {  const read = beginRead('codex');
  let cx;
  try { cx = await api('codex', scoped({}, read.scope), read.scope.target); } catch { if (read.valid()) $('codex-card').hidden = true; return; }
  if (!read.valid()) return;
  $('codex-card').hidden = false;
  const st = cx.sub2api_codex || {};
  const pillEl = $('codex-state'); pillEl.hidden = false;
  const [text, tone] = !cx.enabled ? ['未启用', ''] : st.managed ? [SCHED[st.schedulable]?.[0] || '等待确认', st.schedulable === 'on' ? 'ok' : 'warn'] : ['已启用 · 等待注册', 'warn'];
  pillEl.className = 'pill' + (tone ? ' ' + tone : ''); pillEl.textContent = `${text}${cx.enabled ? ' · ' + cx.account_name : ''}`;
  if (formWritable('codex-form', read.scope)) {
    try { await groups(); } catch { /* 无管理连接时只保留手动输入 */ }
    if (!read.valid() || !formWritable('codex-form', read.scope)) return;
    $('codex-enabled').checked = cx.enabled; $('codex-name').value = cx.custom_name || '';
    renderChanged('codex-group', [identity(read.scope), groupsCache, cx.group_ids], () => {
    fillGroups($('codex-group'), ['openai', 'composite'], cx.group_ids?.[0], '选择分组…');
    });
  }
}
async function profiles() {
  const read = beginRead('profiles'), rows = await api('profiles', {}, 'main');
  if (!read.valid()) return;
  const containers = new Set(fleetRows.filter((r) => r.account === 'main' && r.target !== 'main').map((r) => r.target));
  const hostingSupported = fleetRows.some((r) => r.target === 'main' && r.hosting);
  renderChanged('profiles', [rows, [...containers], hostingSupported], () => {
  $('profiles').replaceChildren();
  if (!rows.length) $('profiles').append(empty('没有了。点右上角“添加账号”登录一个新账号。'));
  for (const p of rows) {
    const row = node('div', '', 'profile-row'), name = node('div', '', 'profile-name');
    name.append(node('span', p.profile));
    const managedContainer = containers.has(p.profile);
    name.append(!p.configured ? pill('配置未完成', 'warn') : p.hosted ? pill('已托管', 'ok') : managedContainer ? pill('独立容器', 'info') : pill('凭证已保存', ''));
    row.append(name);
    const actions = node('div', '', 'row');
    if (p.configured && p.hosted) {
      const b = node('button', '移出托管', 'quiet small');
      b.addEventListener('click', guarded(async () => { if (!await ask({ title: `把 ${p.profile} 移出托管？`, message: 'sub2 账号会暂停但保留，凭证不删除。', confirmLabel: '移出托管', tone: 'danger' })) return; const r = await api('account/unhost', { profile: p.profile }, 'main'); notice(r.note || '已移出托管'); await refresh(); }));
      actions.append(b);
    } else if (p.configured && !managedContainer) {
      if (hostingSupported) {
        const b = node('button', '托管到当前 bridge', 'secondary small');
        b.addEventListener('click', guarded(async () => { const r = await api('account/host', { profile: p.profile }, 'main'); notice(r.registered ? `已托管并注册 sub2 账号 ${r.account_name}${r.reachable ? '' : '（反向连接待确认）'}` : '已托管，sub2 注册将在健康检查中完成'); await refresh(); }));
        actions.append(b);
      }
      if (host) {
        const b = node('button', '独立容器', 'quiet small');
        b.addEventListener('click', guarded(async () => { if (!await ask({ title: `为 ${p.profile} 启动独立容器？`, message: '只有需要与主 bridge 隔离时才建议这样做。', confirmLabel: '启动容器' })) return; await api('attach', { profile: p.profile }); notice('容器已启动，账号会自动注册。'); await refresh(); }));
        actions.append(b);
      }
    }
    row.append(actions); $('profiles').append(row);
  }
  });
}

function renderFamilies() {
  const scope = { ...selected };
  $('families').replaceChildren();
  const families = [...new Set(modelRows.map((m) => m.family))].sort((a, b) => familyOrder(a) - familyOrder(b) || a.localeCompare(b));
  for (const family of families) {
    const rows = modelRows.filter((m) => m.family === family);
    const on = rows.filter((m) => m.enabled).length, box = node('div', '', 'family'), text = node('div');
    text.append(node('b', familyName(family)), node('span', `已启用 ${on} / ${rows.length}`));
    const enable = on < rows.length, button = node('button', enable ? '全部启用' : '全部停用', enable ? 'secondary small' : 'danger small');
    button.addEventListener('click', guarded(async () => {
      if (!await ask({ title: `${enable ? '启用' : '停用'} ${familyName(family)} 系列的全部模型？`, message: '保存后立即作用于桥接器 /v1/models；桥接器默认不再自动改写 sub2 的模型映射。', confirmLabel: enable ? '启用' : '停用', tone: enable ? 'default' : 'danger' })) return;
      const r = await api('models/family', scoped({ family, enabled: enable }, scope), scope.target); notice(`已${enable ? '启用' : '停用'} ${r.changed} 个 ${familyName(family)} 模型（已生效于桥接器；如需同步请到 sub2api 手动刷新模型列表）。`); if (sameAccount(scope)) await models();
    }));
    box.append(text, button); $('families').append(box);
  }
  $('family-card').hidden = !$('families').children.length;
}
const modelNodes = new Map();
function renderModels(scope = { ...selected }) {
  if (!sameAccount(scope) || modelsFor !== identity(scope)) return;
  for (const m of modelRows) {
    const rowKey = identity(scope) + '|' + m.id;
    let tr = modelNodes.get(rowKey);
    if (!tr) { tr = document.createElement('tr'); modelNodes.set(rowKey, tr); }
    const testState = testResults.get(rowKey);
    renderChanged(tr, [m, testState], () => {
      tr.className = m.enabled ? '' : 'off'; tr.replaceChildren();
      const idCell = node('td', m.id, 'model-id');
      // Roster facts: effort rungs, context window, quota factor and the adaptive
      // flag tell the operator what the relay will actually accept for this id —
      // and how much of the shared pool one request costs — before wasting a call.
      const facts = [];
      if (m.effort?.length) facts.push('推理档 ' + m.effort.join('/'));
      if (m.context_window) facts.push('上下文 ' + Math.round(m.context_window / 1000) + 'k');
      if (m.max_output) facts.push('最大输出 ' + Math.round(m.max_output / 1000) + 'k');
      if (m.quota_factor != null && m.quota_factor !== 1) facts.push('额度系数 ' + m.quota_factor);
      if (m.auto_compact_ratio) facts.push('自动压缩 ' + Math.round(m.auto_compact_ratio * 100) + '%');
      if (m.adaptive) facts.push('adaptive 档位');
      if (m.withdrawn) facts.push('已下架');
      else if (m.served === false) facts.push('未在 served');
      if (m.pricing) {
        const p = m.pricing, usd = (v) => (typeof v === 'number' ? '$' + (v < 1 ? v.toFixed(2) : v) : null);
        const price = [['入', p.input], ['出', p.output]].map(([k, v]) => usd(v) && k + ' ' + usd(v)).filter(Boolean);
        if (price.length) facts.push(price.join(' / ') + ' 每百万');
      }
      if (facts.length) idCell.append(node('div', facts.join(' · '), 'hint'));
      tr.append(idCell);
      const fam = node('td'); fam.append(node('span', familyName(m.family), 'chip')); tr.append(fam);
      const st = node('td'); st.append(m.enabled ? pill('已启用', 'ok') : m.blocked ? pill('已屏蔽', 'bad') : m.filtered ? pill('未放行', '') : pill('已停用')); tr.append(st);
      const lat = node('td', '', 'lat-cell');
      if (m.latency) lat.append(node('b', ms(m.latency.total_p50_ms)), node('span', ' · 首字节 ' + ms(m.latency.ttfb_p50_ms) + ' · ' + m.latency.count + ' 次', 'hint'));
      else lat.append(node('span', '尚无样本', 'hint'));
      if (testState) {
        const status = testState.pending ? '测试中…' : testState.result?.ok ? '测试通过' : '测试未通过';
        lat.append(node('div', status, 'test-result ' + (testState.pending ? '' : testState.result?.ok ? 'ok-text' : 'warn-text')));
        if (!testState.pending) lat.append(node('span', testState.error || (testState.result.message + ' · HTTP ' + testState.result.status + ' · ' + ms(testState.result.elapsed_ms)), 'hint'));
      }
      tr.append(lat, node('td', m.note, 'note'));
      const actions = node('td', '', 'actions');
      const copy = node('button', '复制 ID', 'quiet small');
      copy.addEventListener('click', guarded(async () => {
        try { await navigator.clipboard.writeText(m.id); notice('模型 ID 已复制'); }
        catch { notice(`无法自动复制，模型 ID：${m.id}`, true); }
      }));
      if (m.enabled) {
        const button = node('button', testState?.pending ? '测试中…' : '测试', 'secondary small'); button.disabled = Boolean(testState?.pending);
        button.addEventListener('click', guarded(async () => {
          if (!await ask({ title: '测试 ' + m.id + '？', message: '会发送真实请求并消耗额度。', confirmLabel: '发送测试' })) return;
          await runModelTest(scope, m.id);
        }));
        actions.append(button);
      }
      if (!m.blocked && !m.filtered) {
        const toggle = node('button', m.enabled ? '停用' : '启用', m.enabled ? 'quiet small' : 'secondary small');
        toggle.addEventListener('click', guarded(async () => {
          await api('model', scoped({ id: m.id, enabled: !m.enabled }, scope), scope.target);
          notice('配置已保存并立即生效于桥接器；桥接器不再自动改写 sub2 的模型列表。');
          if (sameAccount(scope)) await models();
        }));
        actions.append(toggle);
      }
      actions.append(copy); tr.append(actions);
    });
  }
  const families = [...new Set(modelRows.map(m=>m.family || 'other'))];
  renderChanged('model-family', families, box => {
    const before = box.value, all = node('option','全部系列'); all.value='all';
    box.replaceChildren(all,...families.map(f=>{const o=node('option',familyName(f));o.value=f;return o;}));
    box.value=families.includes(before)?before:'all';
  });
  const filtered = sortModels(filterModels(modelRows, $('model-search').value, $('model-filter').value, $('model-family').value, scope), $('model-sort')?.value || 'default');
  renderChanged('models', [identity(scope), filtered.map(m => m.id)], box => {
    const rows = filtered.map(m => modelNodes.get(identity(scope) + '|' + m.id));
    if (rows.length) box.replaceChildren(...rows);
    else { const tr = document.createElement('tr'), td = node('td'); td.colSpan = 6; td.append(empty(modelRows.length?'没有匹配的模型，可清除搜索或切换筛选条件。':'上游目录为空')); tr.append(td); box.replaceChildren(tr); }
  });
  const on = modelRows.filter(m => m.enabled).length;
  const withdrawn = modelRows.filter(m => m.withdrawn).length;
  const notServed = modelRows.filter(m => !m.withdrawn && m.served === false).length;
  const source = modelRows.find((m) => m.source)?.source;
  renderChanged('model-summary', [on, modelRows.length, families.length, filtered.length, withdrawn, notServed, source],
    box => box.replaceChildren(
      pill('已启用 ' + on, 'ok'),
      pill(`显示 ${filtered.length} / ${modelRows.length}`),
      pill(families.length + ' 个系列', 'info'),
      ...(withdrawn ? [pill(`已下架 ${withdrawn}`, 'bad')] : []),
      ...(notServed ? [pill(`未路由 ${notServed}`, 'warn')] : []),
      ...(source === 'roster' ? [pill('读取自 roster', 'warn')] : source === 'space' ? [pill('读取自空间网关', 'info')] : [])));
  renderChanged('families', [identity(scope), modelRows.map(m => [m.id, m.family, m.enabled])], () => renderFamilies());
  const liveRows = new Set(modelRows.map(m => identity(scope) + '|' + m.id));
  for (const [id] of modelNodes) if (!liveRows.has(id)) modelNodes.delete(id);
}
async function runModelTest(scope, id) {
  const rowKey = identity(scope) + '|' + id;
  if (testResults.get(rowKey)?.pending) return;
  testResults.set(rowKey, { pending: true }); renderModels(scope);
  try {
    const result = await api('test', scoped({ id }, scope), scope.target);
    testResults.set(rowKey, { result, at: Date.now() });
  } catch (err) { testResults.set(rowKey, { error: err.message, at: Date.now() }); }
  if (testResults.size > 200) for (const [key, value] of testResults) { if (!value.pending && key !== rowKey) { testResults.delete(key); break; } }
  renderModels(scope);
}
async function models() {
  const read = beginRead('models');
  let rows;
  try {
    rows = await api('models', scoped({}, read.scope), read.scope.target);
  } catch (err) {
    if (read.valid()) cardState($('models')?.closest?.('.card') || $('models'), 'error', {
      message: `模型目录读取失败：${err.message}`, retry: models });
    throw err;
  }
  if (!read.valid()) return;
  cardState($('models')?.closest?.('.card') || $('models'), '');
  modelRows = rows; modelsFor = identity(read.scope); modelsUpdatedAt = Date.now();
  modelRows.sort((a, b) => familyOrder(a.family) - familyOrder(b.family) || (a.family || '').localeCompare(b.family || '') || a.id.localeCompare(b.id));
  renderModels(read.scope); markRefreshed();
}

const tokenCount = v => v == null ? '—' : Number(v).toLocaleString('zh-CN');
const usageMoney = v => v == null ? '未估算' : v > 0 && v < 0.000001 ? '< $0.000001' : '$' + Number(v).toFixed(6);
const USAGE_STATES = { complete: '完整', partial: '不完整', unknown: '未知' };
function usageModelCell(row) {
  const cell = node('td', '', 'model-id'); cell.append(node('div', row.model));
  if (row.served_model && row.served_model !== row.model) cell.append(node('span', '上游返回：' + row.served_model, 'hint'));
  return cell;
}
function usageTable(id, rows, draw) {
  renderChanged(id, [identity(), rows], box => {
    if (rows.length) box.replaceChildren(...rows.map(draw));
    else { const tr = node('tr'), td = node('td'); td.colSpan = 8; td.append(empty('所选范围暂无记录。启用此版本后的推理请求才会开始统计。')); tr.append(td); box.replaceChildren(tr); }
  });
}
function fillPrice() {
  const rates = usageFor === identity() ? usageData?.prices?.[$('price-model').value.trim()] : null;
  for (const [key, id] of Object.entries(PRICE_FIELDS)) $(id).value = rates?.[key] ?? '';
}
function renderUsage() {
  if (usageFor !== identity() || !usageData) return;
  const data = usageData, t = data.total;
  $('usage-content').hidden = false;
  $('usage-requests').textContent = tokenCount(t.requests);
  $('usage-success').textContent = `成功 ${tokenCount(t.ok)} · 失败 ${tokenCount(t.failed)}`;
  $('usage-input').textContent = t.requests && t.unknown === t.requests ? '—' : tokenCount(t.input_tokens);
  $('usage-output').textContent = t.requests && t.unknown === t.requests ? '—' : tokenCount(t.output_tokens);
  $('usage-reasoning').textContent = '已报告推理 Token ' + tokenCount(t.reasoning_tokens);
  $('usage-cost').textContent = usageMoney(t.priced ? t.estimated_usd : null);
  $('usage-priced').textContent = `${t.priced} / ${t.requests} 次已估算 · 仅 Token`;
  const hints = [`${data.daily[0]?.day || ''} 至 ${data.daily.at(-1)?.day || ''}（UTC）`, '读取于 ' + new Date(data.generated_at).toLocaleTimeString()];
  if (!data.persistent) hints.push('仅内存记录，重启会清空');
  if (data.models_truncated) hints.push('模型汇总仅展示消耗最高的 1024 行，总计仍包含全部有效记录');
  if (data.storage_error || data.dropped || data.invalid_lines) hints.push(`统计不完整：存储异常或容量受限，本次进程漏记 ${data.dropped} 条，损坏/超限记录 ${data.invalid_lines} 条`);
  $('usage-state').textContent = hints.join(' · ');
  renderChanged('usage-coverage', t, box => {
    box.replaceChildren();
    for (const [label, value] of [['缓存读取', tokenCount(t.cache_read_tokens)], ['缓存写入', tokenCount(t.cache_write_tokens)],
      ['缓存读取占已知输入', t.input_tokens ? (t.cache_read_tokens / t.input_tokens * 100).toFixed(1) + '%' : '—'],
      ['用量完整 / 不完整 / 未知', `${t.complete} / ${t.partial} / ${t.unknown}`], ['上游尝试次数（含自动重试）', tokenCount(t.attempts)]]) {
      const row = node('div', '', 'usage-metric'); row.append(node('span', label), node('b', value, 'num')); box.append(row);
    }
  });
  renderChanged('usage-trend', data.daily, box => {
    const max = Math.max(1, ...data.daily.map(d => d.input_tokens + d.output_tokens));
    box.replaceChildren(...data.daily.slice().reverse().map(d => {
      const row = node('div', '', 'usage-day'), meter = document.createElement('meter');
      const total = d.input_tokens + d.output_tokens;
      meter.min = 0; meter.max = max; meter.value = total; meter.setAttribute('aria-label', d.day + ' 已知 Token ' + total);
      row.title = `${d.day} · ${d.requests} 次 · 输入 ${d.input_tokens} / 输出 ${d.output_tokens} · 未知 ${d.unknown} 次`;
      row.append(node('time', d.day.slice(5)), meter, node('span', tokenCount(total), 'num')); return row;
    }));
  });
  usageTable('usage-models', data.models, r => {
    const row = node('tr'); row.append(usageModelCell(r), node('td', r.protocol), node('td', `${r.requests} / ${r.failed}`),
      node('td', r.unknown === r.requests ? '—' : tokenCount(r.input_tokens)), node('td', r.unknown === r.requests ? '—' : tokenCount(r.output_tokens)),
      node('td', `${tokenCount(r.cache_read_tokens)} / ${tokenCount(r.cache_write_tokens)}`), node('td', `${r.complete} / ${r.requests}`),
      node('td', usageMoney(r.priced ? r.estimated_usd : null) + ` (${r.priced}/${r.requests})`)); return row;
  });
  usageTable('usage-recent', data.recent, r => {
    const row = node('tr'), status = node('td'); status.append(pill(r.ok ? '成功' : '失败', r.ok ? 'ok' : 'bad'));
    status.append(node('div', (r.status ? 'HTTP ' + r.status : '') + (r.attempts > 1 ? ` · 尝试 ${r.attempts} 次` : ''), 'hint'));
    row.append(node('td', new Date(r.at).toLocaleString(), 'num'), usageModelCell(r), status,
      node('td', `${tokenCount(r.input_tokens)} / ${tokenCount(r.output_tokens)}`), node('td', `${tokenCount(r.cache_read_tokens)} / ${tokenCount(r.cache_write_tokens)}`),
      node('td', ms(r.elapsed_ms)), node('td', USAGE_STATES[r.usage_state]), node('td', usageMoney(r.estimated_usd))); return row;
  });
  const modelOptions = [...new Set([...data.model_options, data.model].filter(Boolean))];
  renderChanged('usage-model', modelOptions, box => {
    const keep = data.model || '', all = node('option', '全部模型'); all.value = '';
    box.replaceChildren(all, ...modelOptions.map(id => { const o = node('option', id); o.value = id; return o; })); box.value = keep;
  });
  const pricedModels = [...new Set([...data.model_options, ...Object.keys(data.prices)])];
  renderChanged('price-model-options', pricedModels, box => box.replaceChildren(...pricedModels.map(id => { const o = node('option'); o.value = id; return o; })));
  if (formWritable('pricing-form')) fillPrice();
}
async function usagePage() {
  const read = beginRead('usage'), days = Number($('usage-days').value || 7), model = $('usage-model').value || '';
  try {
    const data = await api('usage', scoped({ days, model }, read.scope), read.scope.target);
    if (!read.valid() || days !== Number($('usage-days').value || 7) || model !== ($('usage-model').value || '')) return;
    usageData = data; usageFor = identity(read.scope); renderUsage(); markRefreshed();
  } catch (err) {
    if (read.valid()) {
      $('usage-state').textContent = '用量读取失败，稍后自动重试' + (usageFor === identity() ? '；下方保留上次快照。' : '。');
      cardState($('usage-content'), usageFor === identity() ? 'stale' : 'error', {
        message: usageFor === identity() ? '下面显示的是上一次成功读取的快照。' : '用量读取失败。', retry: usagePage });
    }
    throw err;
  }
}
function csvCell(value) {
  let text = value == null ? '' : String(value);
  if (/^[\s]*[=+@-]/.test(text)) text = "'" + text;
  return '"' + text.replace(/"/g, '""') + '"';
}
function usageCsv(recent = false) {
  if (!usageData || usageFor !== identity()) throw Error('请先读取当前账号的用量');
  const columns = recent ? ['at', 'model', 'served_model', 'protocol', 'ok', 'status', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'reasoning_tokens', 'usage_state', 'elapsed_ms', 'attempts', 'estimated_usd']
    : ['model', 'served_model', 'protocol', 'requests', 'failed', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'reasoning_tokens', 'complete', 'partial', 'unknown', 'priced', 'estimated_usd'];
  const rows = recent ? usageData.recent : usageData.models;
  return '\uFEFF' + [columns.join(','), ...rows.map(row => columns.map(k => csvCell(k === 'estimated_usd' && !recent && !row.priced ? null : row[k])).join(','))].join('\r\n') + '\r\n';
}
function downloadUsage(recent) {
  const url = URL.createObjectURL(new Blob([usageCsv(recent)], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a'); link.href = url; link.download = `mirasim-usage-${recent ? 'recent' : 'models'}-${new Date().toISOString().slice(0,10)}.csv`;
  document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function logs() {
  const read = beginRead('logs'), r = await api('logs', { limit: 400 }, read.scope.target);
  if (!read.valid()) return;
  const filter = ($('log-filter')?.value || '').trim().toLowerCase();
  const level = ($('log-level')?.value || 'all').toLowerCase();
  const levelOf = (line) => {
    const m = /\b(ERROR|WARN|INFO|DEBUG)\b/i.exec(line); return m ? m[1].toUpperCase() : '';
  };
  let lines = (r.lines || []).filter((l) => !level || level === 'all' || levelOf(l) === level.toUpperCase());
  if (filter) lines = lines.filter((l) => l.toLowerCase().includes(filter));
  const pre = $('logs'), atBottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 40;
  // A paused view must not jump while the operator is reading a stack trace.
  const paused = $('log-follow') && !$('log-follow').checked;
  const text = lines.length ? lines.join('\n') : (filter || level !== 'all' ? '没有匹配的日志行' : '暂无日志');
  if (pre.textContent === text) return;
  pre.textContent = text;
  if (atBottom && !paused) pre.scrollTop = pre.scrollHeight;
}
function downloadLogs() {
  const text = $('logs')?.textContent || '';
  if (!text || text === '正在读取…') { notice('当前没有可下载的日志', true); return; }
  const blob = new Blob([text + '\n'], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob), link = document.createElement('a');
  link.href = url; link.download = 'mirasim-logs-' + new Date().toISOString().replace(/[:.]/g, '-') + '.log';
  document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const phases = { idle: ['等待操作', ''], checking: ['检查发布', 'info'], pulling: ['拉取并验证镜像', 'info'], activating: ['重建容器并验证服务', 'info'], succeeded: ['升级成功', 'ok'], failed: ['准备失败，运行中的容器未改变', 'bad'], rolling_back: ['正在回退', 'warn'], rolled_back: ['已回退', 'warn'], rollback_failed: ['回退未完成，需要排查', 'bad'] };
const steps = { fetch_manifest: '获取发布清单', pull_image: '拉取镜像', verify_image: '验证镜像', stage_host: '准备宿主机文件', snapshot: '记录原容器', activate_image: '切换镜像', stop_container: '停止旧容器', start_container: '启动新容器', check_health: '检查服务', install_host: '更新后台', restore_host: '恢复后台', restore_image: '恢复镜像', restore_container: '恢复容器', restore_health: '检查恢复后的服务', restore_tag: '恢复镜像标签' };
const errors = { command_timeout: '命令超时', command_unavailable: '命令不可执行', docker_operation_failed: 'Docker 操作失败', container_not_running: '容器未运行', container_missing: '容器不存在', image_missing: '镜像不存在', rollback_tag_ambiguous: '多个账号的镜像不一致，无法确定回退点', disk_full: '磁盘空间不足', permission_denied: '权限不足', docker_unavailable: 'Docker 服务不可用', bridge_unresponsive: '桥接器未正常响应', operation_failed: '操作失败' };
async function deployment() {
  if (!host) return;
  const read = beginRead('deployment'), s = await api('deployment', {}, 'main');
  if (!read.valid()) return;
  deploymentRunning = ['checking', 'pulling', 'activating', 'rolling_back'].includes(s.phase);
  const [text, tone] = phases[s.phase] || [s.phase, ''];
  const box = $('deploy-state');
  renderChanged(box, [s, Math.floor(Date.now() / 60000)], () => {
  box.replaceChildren(node('strong', text));
  if (tone) box.dataset.tone = tone; else delete box.dataset.tone;
  const details = [s.version ? `目标版本 ${s.version}` : '', s.updated_at ? `${relative(s.updated_at * 1000)}更新` : ''].filter(Boolean).join(' · ');
  if (details) box.append(node('span', details));
  if (s.phase === 'succeeded' && s.host_updated) box.append(node('span', s.host_restart ? '宿主机后台已一并更新并重启，请刷新页面后重新登录。' : '网页文件已一并更新，刷新页面即可看到新版。'));
  if (s.host_restored) box.append(node('span', '宿主机后台已回退到上一版本。'));
  if (s.error) box.append(node('span', s.error));
  for (const failure of [s.failure, ...(s.recovery_errors || [])].filter(Boolean)) box.append(node('span', `${failure.target || '后台'} · ${steps[failure.step] || failure.step}：${errors[failure.code] || failure.code}`));
  // Some failures have exactly one fix and no amount of retrying helps. Say what
  // to run instead of leaving the operator to decode a Docker error string.
  const REMEDIES = {
    rollback_tag_ambiguous: '多个账号当前运行在不同镜像上，无法安全地自动选一个作为回退点。请先把这些账号统一到同一镜像（或逐个升级），再重试。自动挑选会破坏其他账号的回退能力，所以这里不做猜测。',
  };
  const remedy = [s.failure, ...(s.recovery_errors || [])].map((f) => f && REMEDIES[f.code]).find(Boolean);
  if (remedy) box.append(node('span', remedy, 'warn-text'));
  for (const [name, health] of Object.entries(s.target_health || {})) {
    if (!health.upstream_ready || (health.managed && (!health.reachable || health.schedulable !== 'on'))) box.append(node('span', `${name}：桥接器 ${health.version} 已响应，调度/上游尚未就绪或已手动暂停。请在概览确认。`));
  }
  });
  const events = (await api('events', {}, 'main')).slice().reverse();
  if (!read.valid()) return;
  renderChanged('events', [events, Math.floor(Date.now() / 60000)], box => box.replaceChildren(...(events.length ? events.map((e) => {
    const row = node('div', '', 'event'), when = node('time', relative(e.at * 1000)); when.title = new Date(e.at * 1000).toLocaleString();
    const requested = e.action.endsWith('/requested') || ['deploy', 'rollback'].includes(e.action);
    const action = e.action.replace(/\/requested$/, '');
    const what = node('div'); what.append(node('b', ACTIONS[action] || action), document.createTextNode(' · ' + e.target));
    row.append(when, what, e.ok ? pill(requested ? '已接受任务' : '完成', requested ? 'info' : 'ok') : pill(requested ? '未接受任务' : '失败', 'bad')); return row;
  }) : [empty('还没有管理操作记录')])));
}
async function checkRelease(force = false) {
  let r;
  try { r = await api('release/check', { force: force === true }); }
  catch (err) {
    $('latest-version').textContent = '—'; $('update-pill').hidden = false;
    $('update-pill').className = 'pill warn'; $('update-pill').textContent = '检查失败，不能确认最新版本';
    $('release-source').textContent = '检查失败，未沿用之前的结果。请确认服务器能访问发布源。';
    throw err;
  }
  $('latest-version').textContent = r.latest;
  releaseCheckedAt = Date.now();
  const pinned = r.source?.kind === 'github_pinned';
  $('release-label').textContent = pinned ? '固定发布版本' : '最新发布';
  $('follow-latest').hidden = !pinned;
  const source = pinned ? `发布源固定在 ${r.source.pinned_version}，不会自动发现新版本。`
    : r.source?.kind === 'github_latest' ? `自动跟随 ${r.source.repository} 的正式发布。`
    : r.source?.kind === 'custom' ? '使用自定义发布源；请确认该地址会更新。' : '旧版后台未提供发布源信息。';
  $('release-source').textContent = source + (r.checked_at ? ` 检查时间 ${new Date(r.checked_at * 1000).toLocaleTimeString()}${r.cached ? '（短时缓存）' : '（实时查询）'}` : '')
    + (r.resolved_via === 'github_download_fallback' ? ' GitHub API 暂不可用，本次使用下载地址查询。' : '');
  if (!bridgeVersion) {
    $('update-pill').hidden = false; $('update-pill').className = 'pill warn';
    $('update-pill').textContent = '运行版本未知，请检查桥接器状态'; return;
  }
  const newer = versionNewer(r.latest, bridgeVersion), older = versionNewer(bridgeVersion, r.latest);
  $('update-pill').hidden = false;
  $('update-pill').className = 'pill ' + (newer ? 'info' : older || pinned ? 'warn' : 'ok');
  $('update-pill').textContent = newer ? `可升级到 ${r.latest}` : older ? '当前运行版本高于发布源' : pinned ? '已是固定版本；可切换为跟随最新发布' : '已是最新版本';
}
async function versionStatus() {
  const read = beginRead('version');
  try {
    const runtime = await api('status', scoped({}, read.scope), read.scope.target);
    if (!read.valid()) return;
    bridgeVersion = runtime.version || null; $('current-version').textContent = bridgeVersion || '—';
    $('aside-version').textContent = bridgeVersion ? `bridge ${bridgeVersion}` : '';
  } catch (err) { if (read.valid()) { bridgeVersion = null; $('current-version').textContent = '—'; } throw err; }
}
async function refreshVisible({ fast = false, force = false } = {}) {
  const atView = view, scope = { ...selected }, tasks = [];
  if (view === 'overview') tasks.push(fleet(), overview());
  if (view === 'accounts') {
    tasks.push(keeperCard(), connectionStatus());
    // Local-only read, but it still costs a round trip: keep it out of fast
    // polling (which exists for in-flight operations) and refresh it on the normal
    // pass, on account switch, or while a re-login is open.
    if (!fast && (reauthSession || reauthFor !== identity() || force)) tasks.push(reauthState());
    if (!fast) tasks.push(overview(), codexCard(), profiles());
  }
  if (view === 'models' && (force || modelsFor !== identity() || Date.now() - modelsUpdatedAt >= 30000)) tasks.push(models());
  if (view === 'logs') tasks.push(logs());
  if (view === 'usage') tasks.push(usagePage());
  if (view === 'release' && host) {
    // Even if the bridge container is restarting, keep deployment progress live.
    tasks.push(deployment());
    if (!fast) tasks.push((async () => { await versionStatus(); if (force || Date.now() - releaseCheckedAt >= 60000) await checkRelease(); })());
  }
  const results = await Promise.allSettled(tasks);
  if (view !== atView || !sameAccount(scope)) return;
  const failed = results.find(r => r.status === 'rejected');
  if (failed) throw failed.reason;
  if (tasks.length) markRefreshed();
}
function pollingFast() {
  return (view === 'accounts' && (keeperRunning.has(identity()) || connectionBusy.has(identity()))) || (view === 'release' && deploymentRunning) || Boolean(loginSession);
}
function schedulePoll(delay) {
  clearTimeout(timer);
  if (key) timer = setTimeout(pollVisible, delay ?? (pollingFast() ? 2000 : 15000));
}
// Consecutive failures back off instead of hammering a bridge that is already
// struggling. The header says how stale the data is rather than pretending live.
let pollFailures = 0, lastGoodPoll = 0;
const POLL_BACKOFF_MS = [15000, 30000, 60000];
async function pollVisible() {
  if (!key) return;
  if (document.hidden || polling) { schedulePoll(); return; }
  polling = true;
  try {
    if (loginSession && !loginFinishing && !actionsBusy) await queryLogin();
    const fast = pollingFast() && Date.now() - lastRegularPoll < 15000;
    await refreshVisible({ fast });
    if (!fast) lastRegularPoll = Date.now();
    pollFailures = 0; lastGoodPoll = Date.now();
    $('auto-refresh-state').textContent = '自动更新中';
  } catch {
    pollFailures++;
    $('auto-refresh-state').textContent = lastGoodPoll
      ? `连接暂不可用，已在 ${relative(lastGoodPoll)} 成功同步；稍后自动重试`
      : '连接暂不可用，稍后自动重试';
  } finally {
    polling = false;
    const normal = pollingFast() ? 2000 : 15000;
    schedulePoll(pollFailures ? POLL_BACKOFF_MS[Math.min(pollFailures - 1, POLL_BACKOFF_MS.length - 1)] : normal);
  }
}
async function refresh() {
  if (view !== 'overview') await fleet();
  await refreshVisible({ force: true }); lastRegularPoll = Date.now(); schedulePoll();
}
function setSelectedAccount(scope) {
  const changed = !sameAccount(scope);
  selected = { ...scope }; $('target').value = identity(); hideAccess();
  if (changed) renderGptRequest(null);
  if (changed) { dirtyForms.clear(); modelsFor = ''; keeperModelsFor = ''; }
  if (changed) {
    usageFor = ''; usageData = null; $('usage-content').hidden = true; $('usage-state').textContent = '正在读取当前账号的用量…';
    $('usage-model').replaceChildren(node('option', '全部模型')); $('usage-model').firstChild.value = ''; $('usage-model').value = '';
    $('price-model').value = ''; fillPrice(); $('price-model-options').replaceChildren();
    renderCache.delete($('usage-model')); renderCache.delete($('price-model-options'));
  }
  if (changed) { bridgeVersion = null; $('current-version').textContent = '—'; }
  renderConnection();
  // Hide stale model data only on an actual account switch, never on polling.
  if (changed) { $('models').replaceChildren(); renderCache.delete($('models')); $('family-card').hidden = true; }
  for (const [id, wrap] of fleetNodes) (wrap.row || wrap).classList.toggle('current', id === identity());
}
async function selectAccount(scope) {
  setSelectedAccount(scope);
  await refresh();
}
async function showView(next) {
  if (!VIEWS.includes(next)) next = 'overview';
  if (next !== 'accounts') hideAccess();
  const moved = next !== view;
  view = next; $('page-title').textContent = titles[next];
  for (const el of document.querySelectorAll('[data-section]') || []) el.hidden = el.dataset.section !== next;
  for (const el of document.querySelectorAll('[data-view]') || []) {
    const on = el.dataset.view === next;
    el.classList.toggle('selected', on);
    // aria-current is what a screen reader announces; .selected is only paint.
    if (on) el.setAttribute('aria-current', 'page'); else el.removeAttribute('aria-current');
  }
  syncHash(next);
  // Move focus to the heading so keyboard and SR users land on the new content
  // instead of staying on the sidebar button they just activated.
  if (moved && root) {
    const heading = $('page-title');
    if (heading && typeof heading.focus === 'function') {
      heading.setAttribute('tabindex', '-1');
      try { heading.focus({ preventScroll: true }); } catch { /* older engines */ }
    }
  }
  if (key) { try { await refreshVisible(); } catch (e) { notice(e.message, true); } schedulePoll(); }
}
if (win && win.addEventListener) win.addEventListener('hashchange', () => { if (suppressHash) return; const next = viewFromHash(); if (next !== view) showView(next); });
for (const button of document.querySelectorAll('[data-view]') || []) button.addEventListener('click', () => showView(button.dataset.view));
for (const button of document.querySelectorAll('[data-theme-choice]') || []) button.addEventListener('click', () => setTheme(button.dataset.themeChoice));
applyTheme(themeChoice());
if (win && win.matchMedia) {
  const scheme = win.matchMedia('(prefers-color-scheme: dark)');
  const onChange = () => { if (themeChoice() === 'system') applyTheme('system'); };
  if (scheme.addEventListener) scheme.addEventListener('change', onChange);
  else if (scheme.addListener) scheme.addListener(onChange);
}

// ---- keyboard --------------------------------------------------------------
// Nothing in the console was reachable without a mouse except plain Tab order.
// Ctrl/⌘+K jumps accounts, views and the common read-only actions; "/" focuses
// the current page's search box; g-then-letter is a vim-style view jump.
let goPrefix = false;
function focusSearch() {
  const id = { accounts: 'account-search', models: 'model-search', logs: 'log-filter', usage: 'usage-model' }[view];
  const field = id ? $(id) : null;
  if (field && typeof field.focus === 'function') { field.focus(); if (field.select) field.select(); return true; }
  return false;
}
function commandItems() {
  const items = VIEWS.map((v) => ({ label: `前往：${titles[v]}`, run: () => showView(v) }));
  for (const r of fleetRows) items.push({ label: `切换账号：${label(r)}`, run: () => selectAccount({ target: r.target, account: r.account }) });
  items.push({ label: '刷新当前页面', run: refresh });
  if (view === 'accounts') items.push({ label: '检测当前账号连接', run: () => checkConnection(selected.target, selected.account) });
  if (view === 'models') items.push({ label: '重新加载模型目录', run: models });
  if (view === 'logs') items.push({ label: '刷新运行日志', run: logs });
  items.push({ label: `外观：${themeChoice() === 'system' ? '跟随系统' : themeChoice() === 'dark' ? '深色' : '浅色'}（切换）`, run: () => setTheme(themeChoice() === 'system' ? 'light' : themeChoice() === 'light' ? 'dark' : 'system') });
  return items;
}
function openCommandPalette() {
  if (!key) return;
  const backdrop = node('div', '', 'dialog-backdrop');
  const dialog = node('div', '', 'dialog command-palette');
  dialog.setAttribute('role', 'dialog'); dialog.setAttribute('aria-modal', 'true'); dialog.setAttribute('aria-label', '命令面板');
  const input = document.createElement('input');
  input.type = 'search'; input.placeholder = '输入命令或账号名…'; input.setAttribute('aria-label', '命令搜索');
  input.className = 'command-input';
  const list = node('div', '', 'command-list'); list.setAttribute('role', 'listbox');
  dialog.append(input, list);
  const items = commandItems().slice(0, 60);
  let filtered = items.slice(), cursor = 0;
  const close = () => {
    if (dialog.remove) dialog.remove();
    if (backdrop.remove) backdrop.remove();
    if (typeof document.removeEventListener === 'function') document.removeEventListener('keydown', onKey, true);
  };
  const draw = () => {
    list.replaceChildren(...(filtered.length ? filtered.slice(0, 12).map((it, i) => {
      const row = node('button', it.label, 'command-item' + (i === cursor ? ' current' : ''));
      row.type = 'button'; row.setAttribute('role', 'option'); row.setAttribute('aria-selected', String(i === cursor));
      row.addEventListener('click', () => { close(); it.run(); });
      return row;
    }) : [node('p', '没有匹配的命令', 'empty')]));
  };
  const refilter = () => {
    const q = input.value.trim().toLowerCase();
    filtered = q ? items.filter((it) => it.label.toLowerCase().includes(q)) : items.slice();
    cursor = 0; draw();
  };
  const onKey = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); close(); return; }
    if (e.key === 'ArrowDown') { e.preventDefault(); cursor = Math.min(cursor + 1, Math.min(filtered.length, 12) - 1); draw(); return; }
    if (e.key === 'ArrowUp') { e.preventDefault(); cursor = Math.max(cursor - 1, 0); draw(); return; }
    if (e.key === 'Enter' && filtered[cursor]) { e.preventDefault(); close(); filtered[cursor].run(); }
  };
  input.addEventListener('input', refilter);
  if (typeof document.addEventListener === 'function') document.addEventListener('keydown', onKey, true);
  if (typeof document.body.append === 'function') document.body.append(backdrop, dialog);
  if (typeof input.focus === 'function') input.focus();
  draw();
  return close;
}
if (win && typeof win.addEventListener === 'function') {
  win.addEventListener('keydown', (e) => {
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target?.tagName || '') || e.target?.isContentEditable;
    if ((e.metaKey || e.ctrlKey) && String(e.key).toLowerCase() === 'k') { e.preventDefault(); openCommandPalette(); return; }
    if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === '/') { if (focusSearch()) e.preventDefault(); return; }
    if (e.key === '?') { e.preventDefault(); notice('快捷键：Ctrl/⌘+K 命令面板 · / 聚焦搜索 · g 后接 o/a/m/u/l/r 跳转视图'); return; }
    if (e.key === 'g') { goPrefix = true; setTimeout(() => { goPrefix = false; }, 1200); return; }
    if (goPrefix) {
      const map = { o: 'overview', a: 'accounts', m: 'models', u: 'usage', l: 'logs', r: 'release' };
      goPrefix = false;
      if (map[e.key]) { e.preventDefault(); showView(map[e.key]); }
    }
  });
}
$('notice-close').addEventListener('click', () => { $('notice').hidden = true; });
$('login-form').addEventListener('submit', guarded(async () => {
  key = $('key').value.trim(); if (!/^[a-f0-9]{64}$/.test(key)) throw Error('请输入有效的 64 位管理密钥');
  if (host) await api('targets'); else await api('summary');
  $('key').value = ''; $('login-box').hidden = true; $('workspace').hidden = false;
  await fleet();
  try { await refresh(); } catch (err) { notice(err.message, true); }
  schedulePoll();
}));
$('logout').addEventListener('click', () => { hideAccess(); key = ''; clearTimeout(timer); location.reload(); });
// Password reveal: typing a 64-hex panel key blind is error-prone, and browsers
// block paste on some managed profiles unless the field is a normal password input.
if ($('key-toggle')) $('key-toggle').addEventListener('click', () => {
  const field = $('key'); if (!field) return;
  const reveal = field.type === 'password';
  field.type = reveal ? 'text' : 'password';
  $('key-toggle').textContent = reveal ? '隐藏' : '显示';
  $('key-toggle').setAttribute('aria-pressed', String(reveal));
  if (typeof field.focus === 'function') field.focus();
});
$('refresh').addEventListener('click', guarded(refresh)); $('load-models').addEventListener('click', guarded(models)); $('load-logs').addEventListener('click', guarded(logs));
$('reveal-key').addEventListener('click', guarded(revealAccess));
$('hide-key').addEventListener('click', hideAccess);
$('copy-key').addEventListener('click', guarded(async () => {
  const value = await revealAccess();
  try { await navigator.clipboard.writeText(value); notice('当前账号的 bridge 密钥已复制。'); }
  catch { notice('浏览器不允许复制，密钥已显示，请手动复制。', true); }
}));
$('check-account').addEventListener('click', guarded(async () => {
  await checkConnection(selected.target, selected.account);
}));
$('refresh-membership').addEventListener('click', guarded(async () => {
  const read = beginRead('membership');
  const data = await api('membership/refresh', scoped({}, read.scope), read.scope.target);
  if (read.valid()) { renderMembership(data); notice('会员状态已查询'); }
}));
if ($('refresh-spaces')) $('refresh-spaces').addEventListener('click', guarded(async () => { spacesCache.at = 0; await spaceCard(true); notice('空间额度已刷新。'); }));
if ($('check-reauth')) $('check-reauth').addEventListener('click', guarded(async () => {
  const state = await reauthState();
  if (state) notice(state.needs_reauth ? '该账号需要重新登录。' : '登录状态正常。', state.needs_reauth);
}));
if ($('reauth-start')) $('reauth-start').addEventListener('click', guarded(startReauth));
if ($('reauth-status')) $('reauth-status').addEventListener('click', guarded(queryReauth));
if ($('reauth-cancel')) $('reauth-cancel').addEventListener('click', guarded(async () => {
  const session = reauthSession; if (!session) return;
  await api('login/cancel', { id: session.id }, session.target).catch(() => {});
  reauthSession = null;
  if ($('reauth-box')) $('reauth-box').hidden = true;
  if ($('reauth-cancel')) $('reauth-cancel').hidden = true;
  reauthMessage('本次重新登录已取消，旧凭证仍在用。');
}));
if ($('reauth-form')) $('reauth-form').addEventListener('submit', guarded(async (e) => {
  e.preventDefault();
  const session = reauthSession;
  if (!session) throw Error('请先点击“重新登录当前账号”');
  const value = ($('reauth-code')?.value || '').trim();
  if (!value) throw Error('请粘贴授权回调地址或输入验证码');
  reauthMessage('正在提交并校验新凭证…');
  let r;
  try { r = await api('login/complete', { id: session.id, callback: value }, session.target); }
  catch (err) {
    // The response may be lost after the credential was already written.
    const status = await api('login/status', { id: session.id }, session.target).catch(() => null);
    if (status?.stage === 'saved') return finishReauth(status);
    reauthMessage(`未完成：${err.message}`);
    throw err;
  }
  if ($('reauth-code')) $('reauth-code').value = '';
  await finishReauth(r);
}));
if ($('reauth-start')) $('reauth-start').addEventListener('click', guarded(startReauth));
if ($('reauth-status')) $('reauth-status').addEventListener('click', guarded(queryReauth));
if ($('reauth-cancel')) $('reauth-cancel').addEventListener('click', guarded(async () => {
  const session = reauthSession; if (!session) return;
  await api('login/cancel', { id: session.id }, session.target).catch(() => {});
  reauthSession = null;
  if ($('reauth-box')) $('reauth-box').hidden = true;
  if ($('reauth-cancel')) $('reauth-cancel').hidden = true;
  reauthMessage('本次重新登录已取消，旧凭证仍在用。');
}));
if ($('reauth-form')) $('reauth-form').addEventListener('submit', guarded(async (e) => {
  e.preventDefault();
  const session = reauthSession;
  if (!session) throw Error('请先点击“重新登录当前账号”');
  const value = ($('reauth-code')?.value || '').trim();
  if (!value) throw Error('请粘贴授权回调地址或输入验证码');
  reauthMessage('正在提交并校验新凭证…');
  let r;
  try { r = await api('login/complete', { id: session.id, callback: value }, session.target); }
  catch (err) {
    // The response may be lost after the credential was already written.
    const status = await api('login/status', { id: session.id }, session.target).catch(() => null);
    if (status?.stage === 'saved') return finishReauth(status);
    reauthMessage(`未完成：${err.message}`);
    throw err;
  }
  if ($('reauth-code')) $('reauth-code').value = '';
  await finishReauth(r);
}));
$('keeper-form').addEventListener('submit', guarded(async () => {
  const scope = { ...selected };
  const enabled = $('keeper-enabled').checked, windows = ['5h', '7d'].filter(w => $('keeper-' + w).checked);
  if (!windows.length) throw Error('至少选择一个窗口');
  const model = $('keeper-model').value;
  if (enabled && !model) throw Error('请选择短请求模型');
  await api('window-keeper', scoped({ enabled, model, windows, max_per_day: Number($('keeper-cap').value) }, scope), scope.target);
  if (!sameAccount(scope)) return;
  dirtyForms.delete('keeper-form');
  notice(enabled ? '自动窗口已启用。后台将按需发送 hi，会消耗上游额度。' : '自动窗口已关闭，原发送记录保留。');
  await keeperCard();
}));
$('check-keeper').addEventListener('click', guarded(async () => {
  const scope = { ...selected };
  beginRead('keeper', scope);
  const r = await api('window-keeper/check', scoped({}, scope), scope.target);
  if (r.accepted) keeperRunning.add(identity(scope));
  if (!sameAccount(scope)) return;
  notice(r.accepted ? '检查任务已接受，结果将自动更新，无需刷新页面。' : '任务未启用');
  await keeperCard(); schedulePoll(2000);
}));
$('check-all-accounts').addEventListener('click', guarded(async () => {
  await runBatch(fleetRows.slice());
}));
$('check-filtered-accounts').addEventListener('click', guarded(() => runBatch(visibleAccounts())));
$('stop-checks').addEventListener('click', () => { if (batchCheck?.running) { batchCheck.cancelled=true; renderBatch(); } });
$('retry-checks').addEventListener('click', guarded(() => runBatch((batchCheck?.items || []).filter(i=>i.state==='failed'), batchCheck?.job || CHECK_JOB)));

// ---- Bulk actions over ticked accounts -------------------------------------
function pickedRows() { return fleetRows.filter(r => picked.has(identity(r))); }
function renderPicked() {
  const n = picked.size, total = fleetRows.length;
  $('bulk-count').textContent = n ? `已选 ${n} 个` : '勾选账号后可批量操作';
  for (const id of ['bulk-pause', 'bulk-resume', 'bulk-check', 'bulk-settings', 'bulk-models', 'bulk-clear']) $(id).disabled = !n;
  $('pick-all').checked = n > 0 && n === total;
  $('pick-all').indeterminate = n > 0 && n < total;
}
$('pick-all').addEventListener('change', () => {
  const rows = visibleAccounts();
  if ($('pick-all').checked) for (const r of rows) picked.add(identity(r)); else picked.clear();
  for (const [id, wrap] of fleetNodes) if (wrap.tick) wrap.tick.checked = picked.has(id);
  renderPicked();
});
$('bulk-clear').addEventListener('click', () => { picked.clear(); for (const wrap of fleetNodes.values()) if (wrap.tick) wrap.tick.checked = false; renderPicked(); });
$('bulk-check').addEventListener('click', guarded(() => runBatch(pickedRows())));
$('bulk-pause').addEventListener('click', guarded(async () => {
  const rows = pickedRows();
  if (!await ask({ title: `暂停这 ${rows.length} 个账号的调度？`, message: 'sub2api 会立即停止给它们派请求，直到恢复。', confirmLabel: '全部暂停', tone: 'danger' })) return;
  await runBatch(rows, { verb: '暂停', run: async (item) => {
    const r = await api('account/pause', { account: item.account }, item.target);
    return r.paused ? { state: 'passed', message: '已暂停' } : { state: 'partial', message: r.managed ? 'sub2api 未确认暂停' : '未接入 sub2api，已标记为保持暂停' };
  } });
}));
$('bulk-resume').addEventListener('click', guarded(() => runBatch(pickedRows(), { verb: '恢复', run: async (item) => {
  const r = await api('account/resume', { account: item.account }, item.target);
  return { state: 'passed', message: r.note || '已恢复' };
} })));
$('bulk-settings').addEventListener('click', () => {
  $('bulk-form').reset();
  $('bulk-dialog-title').textContent = `批量设置 ${picked.size} 个账号`;
  $('bulk-dialog').showModal();
});
$('bulk-close').addEventListener('click', () => $('bulk-dialog').close());

// ---- Batch model enable/disable -----------------------------------------------
function bulkModelKindChanged() {
  const family = $('bulk-model-kind').value === 'family';
  $('bulk-model-family-field').hidden = !family;
  $('bulk-model-id-field').hidden = family;
}
$('bulk-model-kind').addEventListener('change', bulkModelKindChanged);
$('bulk-models').addEventListener('click', () => {
  $('bulk-models-form').reset(); bulkModelKindChanged();
  // Offer the ids and families this page has already seen; any exact id still works.
  const ids = [...new Set((modelRows || []).map(m => m.id))].sort();
  $('bulk-model-options').replaceChildren(...ids.map(id => { const o = node('option', ''); o.value = id; return o; }));
  const known = new Set(Array.from($('bulk-model-family').options || [], o => o.value));
  for (const fam of new Set((modelRows || []).map(m => m.family))) {
    if (fam && !known.has(fam)) { const o = node('option', familyName(fam)); o.value = fam; $('bulk-model-family').append(o); }
  }
  $('bulk-models-title').textContent = `批量启停模型（${picked.size} 个账号）`;
  $('bulk-models-dialog').showModal();
});
$('bulk-models-close').addEventListener('click', () => $('bulk-models-dialog').close());
$('bulk-models-form').addEventListener('submit', guarded(async () => {
  const enabled = $('bulk-model-action').value === 'enable';
  const byFamily = $('bulk-model-kind').value === 'family';
  const family = $('bulk-model-family').value;
  const id = $('bulk-model-id').value.trim();
  if (!byFamily && !/^[A-Za-z0-9][\w./:-]{0,180}(?:\[1m\])?$/i.test(id)) throw Error('请输入准确的模型 ID');
  const what = byFamily ? `${familyName(family)} 系列` : id;
  const rows = pickedRows();
  // Close the native <dialog> first: it sits in the top layer and would cover the confirm modal.
  $('bulk-models-dialog').close();
  if (!enabled && !await ask({ title: `在 ${rows.length} 个账号上停用 ${what}？`, message: '停用后这些账号的 /v1/models 不再列出它，sub2api 发来的对应请求会被拒绝。', confirmLabel: '停用', tone: 'danger' })) return;
  await runBatch(rows, { verb: enabled ? '启用模型' : '停用模型', run: async (item) => {
    if (!byFamily) {
      await api('model', { account: item.account, id, enabled }, item.target);
      return { state: 'passed', message: `${id} 已${enabled ? '启用' : '停用'}` };
    }
    try {
      const r = await api('models/family', { account: item.account, family, enabled }, item.target);
      return { state: 'passed', message: `${r.changed} 个 ${familyName(family)} 模型已${enabled ? '启用' : '停用'}` };
    } catch (err) {
      if (/没有这个系列/.test(err.message)) return { state: 'partial', message: '这个账号没有该系列，已跳过' };
      throw err;
    }
  } });
  if (view === 'models') await models().catch(() => {});
}));
$('bulk-form').addEventListener('submit', guarded(async () => {
  // Empty / "不修改" fields are left out, so each account keeps its own value for them.
  const data = {};
  const num = (id) => $(id).value === '' ? undefined : Number($(id).value);
  if (num('bulk-max') !== undefined) data.max_concurrency = num('bulk-max');
  if (num('bulk-kimi') !== undefined) data.kimi_max_concurrency = num('bulk-kimi');
  for (const [id, key] of [['bulk-kimi-effort', 'kimi_default_effort'], ['bulk-gpt-effort', 'gpt_default_effort'], ['bulk-fallback', 'model_fallback']]) {
    if ($(id).value !== 'keep') data[key] = $(id).value;
  }
  if (!Object.keys(data).length) throw Error('没有要修改的项');
  $('bulk-dialog').close();
  await runBatch(pickedRows(), { verb: '保存设置', run: async (item) => {
    const r = await api('settings', { account: item.account, ...data }, item.target);
    return { state: r.sub2api_concurrency && r.sub2api_concurrency.applied === false ? 'partial' : 'passed',
      message: `并发 ${r.max_concurrency}（Kimi ${r.kimi_max_concurrency}）${r.sub2api_concurrency && r.sub2api_concurrency.applied === false ? '，sub2api 并发未同步' : ''}` };
  } });
}));
for (const id of ['account-search','account-filter','account-sort']) $(id).addEventListener(id==='account-search'?'input':'change',renderFleet);
$('clear-account-search').addEventListener('click', () => {
  $('account-search').value=''; $('account-filter').value='all'; $('account-sort').value='default'; renderFleet();
});
for (const id of ['model-search','model-filter','model-family']) $(id).addEventListener(id==='model-search'?'input':'change', () => renderModels());
if ($('model-sort')) $('model-sort').addEventListener('change', () => renderModels());
if ($('export-models')) $('export-models').addEventListener('click', guarded(() => {
  if (!modelRows.length) throw Error('请先加载模型目录');
  const scope = { ...selected };
  const payload = { exported_at: new Date().toISOString(), account: label(scope), models: sortModels(modelRows, $('model-sort')?.value || 'default')
    .map((m) => ({ id: m.id, family: m.family, enabled: m.enabled, served: m.served, withdrawn: m.withdrawn,
      effort: m.effort || null, context_window: m.context_window || null, max_output: m.max_output || null,
      quota_factor: m.quota_factor ?? null, adaptive: m.adaptive ?? null, auto_compact_ratio: m.auto_compact_ratio ?? null,
      pricing: m.pricing || null, note: m.note || '' })) };
  const blob = new Blob([JSON.stringify(payload, null, 2) + '\n'], { type: 'application/json' });
  const url = URL.createObjectURL(blob), link = document.createElement('a');
  link.href = url; link.download = 'mirasim-models-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json';
  document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  notice('模型目录已导出，只含目录元数据，不含密钥和账号信息。');
}));
$('clear-model-search').addEventListener('click', () => {
  $('model-search').value=''; $('model-filter').value='all'; $('model-family').value='all'; renderModels();
});
$('export-diagnostics').addEventListener('click', guarded(async () => {
  if (!fleetRows.length) throw Error('请先读取账号状态再导出诊断报告');
  const report=diagnosticReport(), blob=new Blob([JSON.stringify(report,null,2)+'\n'],{type:'application/json'}), url=URL.createObjectURL(blob);
  const link=document.createElement('a'); link.href=url; link.download='mirasim-diagnostics-'+new Date().toISOString().replace(/[:.]/g,'-')+'.json';
  document.body.append(link); link.click(); link.remove(); setTimeout(()=>URL.revokeObjectURL(url),1000);
  notice('诊断快照已导出。账号已匿名化，不含密钥、地址、邮箱和原始日志。');
}));
for (const id of ['usage-days', 'usage-model']) $(id).addEventListener('change', guarded(async () => {
  usageData = null; usageFor = ''; $('usage-content').hidden = true; $('usage-state').textContent = '正在读取所选范围…'; await usagePage();
}));
$('price-model').addEventListener('change', fillPrice);
$('pricing-form').addEventListener('submit', guarded(async () => {
  const scope = { ...selected }, model = $('price-model').value.trim();
  const rates = Object.fromEntries(Object.entries(PRICE_FIELDS).map(([key, id]) => [key, $(id).value.trim() === '' ? null : Number($(id).value)]));
  await api('usage/pricing', scoped({ model, rates }, scope), scope.target);
  if (!sameAccount(scope)) return;
  dirtyForms.delete('pricing-form'); notice('模型单价已保存，仅用于后续请求的费用估算。'); await usagePage();
}));
$('export-usage').addEventListener('click', guarded(() => downloadUsage(false)));
$('export-usage-recent').addEventListener('click', guarded(() => downloadUsage(true)));
document.addEventListener('visibilitychange', () => { if (document.hidden) hideAccess(); else schedulePoll(0); });
$('log-filter').addEventListener('input', () => { logs().catch(() => {}); });
if ($('log-level')) $('log-level').addEventListener('change', () => { logs().catch(() => {}); });
if ($('download-logs')) $('download-logs').addEventListener('click', downloadLogs);
$('check-release').addEventListener('click', guarded(() => checkRelease(true)));
$('follow-latest').addEventListener('click', guarded(async () => {
  if (!await ask({ title: '改回跟随最新发布？', message: '将当前固定版本地址改为同一个 GitHub 仓库的最新正式发布。不会立即升级，也不改变账号。', confirmLabel: '改回跟随' })) return;
  await api('release/follow-latest', { confirm: true }); await checkRelease(true);
}));
$('settings-form').addEventListener('submit', guarded(async () => {
  const scope = { ...selected };
  const data = scoped({ max_concurrency: Number($('max-concurrency').value), kimi_max_concurrency: Number($('kimi-concurrency').value), model_fallback: $('model-fallback').value, kimi_default_effort: $('kimi-effort').value, gpt_default_effort: $('gpt-effort').value });
  if (!$('replay-buffer').disabled && $('replay-buffer').value !== '') data.replay_buffer_mb = Number($('replay-buffer').value);
  const r = await api('settings', data, scope.target);
  if (!sameAccount(scope)) return;
  dirtyForms.delete('settings-form');
  notice(`${label(scope)}：并发 总 ${r.max_concurrency} · Kimi ${r.kimi_max_concurrency} · 请求体上限 ${r.replay_buffer_mb === undefined ? '（旧版 bridge 未支持）' : r.replay_buffer_mb + ' MB'} · Kimi 推理档 ${r.kimi_default_effort === undefined ? '（旧版 bridge 未支持）' : (r.kimi_default_effort || '不干预')}；模型被替换时${r.model_fallback === 'forbid' ? '中断本轮' : '照常回复并记录'}。${sub2SyncNote(r.sub2api_concurrency)}已立即生效。`, r.sub2api_concurrency && r.sub2api_concurrency.applied === false); await overview();
}));
$('codex-form').addEventListener('submit', guarded(async () => {
  const scope = { ...selected };
  const enabled = $('codex-enabled').checked, group_id = Number($('codex-group').value) || undefined;
  if (enabled && !group_id) throw Error('请选择一个 openai 或 composite 平台分组');
  const r = await api('codex', scoped({ enabled, group_id, account_name: $('codex-name').value.trim() }, scope), scope.target);
  if (!sameAccount(scope)) return;
  dirtyForms.delete('codex-form');
  notice(enabled ? (r.registered ? `Codex 账号 ${r.account_name} 已注册，进入调度后即可在 Codex 里使用。` : '已保存，Codex 账号将在健康检查中注册。') : 'Codex 账号已关闭并暂停。');
  await codexCard();
}));
$('target').addEventListener('change', guarded(async () => {
  const [target, account] = $('target').value.split('|');
  await selectAccount({ target, account }); notice(`已选择 ${label(selected)}。`);
}));
$('pause-account').addEventListener('click', guarded(async () => {
  const scope = { ...selected };
  if (!await ask({ title: `暂停 ${label(scope)} 的调度？`, message: '它会立即从 sub2 池子里摘出，直到手动恢复。', confirmLabel: '暂停调度', tone: 'danger' })) return;
  const r = await api('account/pause', scoped({}, scope), scope.target);
  await refresh();
  if (r.paused) {
    // Pause is reversible, so offer the undo instead of a second confirmation.
    undoable(`${label(scope)} 已暂停调度`, async () => {
      await api('account/resume', scoped({}, scope), scope.target);
      notice(`${label(scope)} 已恢复调度`); await refresh();
    }, '恢复调度');
  } else {
    notice(r.managed ? '暂停请求未完全成功，请到 sub2 后台确认' : '该账号未接入 sub2，已标记为保持暂停', !r.paused && r.managed);
  }
}));
$('resume-account').addEventListener('click', guarded(async () => { const r = await api('account/resume', scoped()); notice(r.note || '已恢复'); await refresh(); }));
for (const action of ['start', 'stop']) $(`${action}-account`).addEventListener('click', guarded(async () => { const stopping = action === 'stop'; if (!await ask({ title: `${stopping ? '停止' : '启动'} ${selected.target} 的容器？`, message: stopping ? '会排空请求并尝试暂停 sub2 账号。' : '首次启动可能需要等待数轮健康检查。', confirmLabel: stopping ? '停止容器' : '启动容器', tone: stopping ? 'danger' : 'default' })) return; await api(action); notice('操作完成。首次启动可能需要等待数轮健康检查。'); await refresh(); }));
for (const action of ['deploy', 'rollback']) $(action).addEventListener('click', guarded(async () => {
  const rollback = action === 'rollback';
  if (!await ask({
    title: rollback ? '回退到上一次版本？' : '升级到最新发布？',
    message: rollback ? '所有快照账号和宿主机后台都会恢复到上一次版本。' : '升级所有受管且运行中的 bridge，并同步更新宿主机后台；切换时短暂停服，失败会自动尝试回退。',
    confirmLabel: rollback ? '确认回退' : '确认升级', tone: rollback ? 'danger' : 'default',
    // Rollback is the one action that can strand a working deployment, so make the
    // operator type the word instead of double-clicking through it.
    ...(rollback ? { requireTyped: '回退' } : {}),
  })) return;
  const r = await api(action); notice(r.accepted ? '任务已接受，以下进度来自服务器实际状态。' : '未接受：任务正在运行或没有可用回退。', !r.accepted); await deployment();
}));
$('deploy-status').addEventListener('click', guarded(deployment));
$('new-account').addEventListener('click', guarded(async () => {
  if (loginSession) { $('account-dialog').showModal(); return; }
  $('account-form').reset(); clearImport(); $('complete-box').hidden = true; $('begin-login').disabled = false; providerChanged(); $('account-dialog').showModal();
  try { await groups(); } catch { /* 分组读不到时手动输入 */ }
  const first = (groupsCache || []).find((g) => ['anthropic', 'composite'].includes(g.platform));
  fillGroups($('group-select'), ['anthropic', 'composite'], first ? first.id : '', '手动输入 ID…'); groupChanged();
}));
function groupChanged() { $('group-manual').hidden = Boolean($('group-select').value); }
$('group-select').addEventListener('change', groupChanged);
$('close-dialog').addEventListener('click', () => { clearImport(); $('account-dialog').close(); });
$('account-dialog').addEventListener('cancel', clearImport);
function clearImport() {
  credentialReadVersion++; importedCredential = null; importRequest = null;
  $('credential-file').value = ''; $('import-status').textContent = '';
}
function portableUpload(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data) || data.type !== undefined && data.type !== 'mirasim') throw Error('只支持 Mirasim 凭证 JSON 对象');
  const flat = data.type === 'mirasim' || Object.hasOwn(data, 'access_token') || Object.hasOwn(data, 'device_private_key');
  const credential = flat ? { type: 'mirasim', access_token: data.access_token, refresh_token: data.refresh_token, device_private_key: data.device_private_key, expired: data.expired }
    : { auth: { token: data.auth?.token, refreshToken: data.auth?.refreshToken, exp: data.auth?.exp }, device: { privateKey: data.device?.privateKey } };
  const values = flat ? [credential.access_token, credential.refresh_token, credential.device_private_key] : [credential.auth.token, credential.auth.refreshToken, credential.device.privateKey];
  if (!values.every(v => typeof v === 'string' && v.length)) throw Error('文件缺少访问令牌、刷新令牌或设备私钥');
  if (values.some(v => v.startsWith('mrs1:'))) throw Error('请先在原登录设备导出 portable JSON，不能直接导入加密文件');
  if (JSON.stringify(credential).length > 70000) throw Error('凭证字段过大，请重新导出文件');
  return credential;
}
function providerChanged() {
  const email = $('provider').value === 'email', hosted = $('hosted').checked;
  $('email-field').hidden = !email; $('email').required = email;
  $('port-field').hidden = hosted || !host; $('base-field').hidden = hosted || host;
  $('begin-login').textContent = email ? '发送验证码' : `生成 ${$('provider').value === 'github' ? 'GitHub' : 'Google'} 授权链接`;
}
$('provider').addEventListener('change', providerChanged); $('hosted').addEventListener('change', providerChanged); providerChanged();
$('credential-file').addEventListener('change', async () => {
  const version = ++credentialReadVersion, file = $('credential-file').files?.[0]; importedCredential = null; importRequest = null;
  if (!file) { $('import-status').textContent = ''; return; }
  if (file.size > 512 * 1024) { $('import-status').textContent = '文件过大，凭证 JSON 不能超过 512 KB。'; return; }
  try {
    const raw = await file.text(); if (version !== credentialReadVersion) return;
    let data; try { data = JSON.parse(raw.replace(/^\uFEFF/, '')); } catch { throw Error('JSON 格式无效，请重新导出完整文件'); }
    importedCredential = portableUpload(data); $('import-status').textContent = '凭证文件已读取，点击“导入 JSON 凭证”后才会验证和保存。';
  } catch (err) { if (version === credentialReadVersion) $('import-status').textContent = err.message; }
});
$('email').addEventListener('blur', () => {
  const field = $('profile');
  if (field.value.trim() && /^[a-z][a-z0-9_-]{0,39}$/.test(field.value.trim())) return;
  const email = $('email').value.trim().toLowerCase();
  if (!email) return;
  const local = email.split('@')[0].replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  const domain = (email.split('@')[1] || '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  let generated = `mira-${local || 'account'}${domain ? '-' + domain : ''}`.replace(/[^a-z0-9_-]/g, '-').slice(0, 40);
  if (!/^[a-z]/.test(generated)) generated = 'mira-' + generated;
  field.value = generated.slice(0, 40);
});
$('account-form').addEventListener('submit', guarded(async () => {
  if (loginSession) throw Error('请先完成当前登录，或等待过期后刷新页面');
  const hosted = $('hosted').checked;
  let profile = $('profile').value.trim().toLowerCase();
  const email = $('email').value.trim();
  if (!profile) profile = 'mira-' + crypto.randomUUID().replace(/-/g, '').slice(0, 12);
  if (profile.includes('@')) profile = ('mira-' + profile.replace(/[^a-z0-9_-]+/g, '-')).slice(0, 40);
  if (!/^[a-z][a-z0-9_-]{0,39}$/.test(profile)) {
    if (profile.includes('@')) { $('email').value = email || profile; $('email').dispatchEvent(new Event('blur')); profile = $('profile').value.trim(); }
    if (!/^[a-z][a-z0-9_-]{0,39}$/.test(profile)) throw Error('Profile 只能以小写字母开头，并包含小写字母、数字、下划线或短横线，例如 mira-second');
  }
  $('profile').value = profile;
  const data = { profile, account_name: $('account-name').value.trim(), provider: $('provider').value, email, hosted };
  if (!hosted) { data.port = Number($('port').value) || undefined; data.public_base_url = $('base-url').value; }
  const groupId = Number($('group-select').value) || Number($('group-id').value);
  if (!groupId) throw Error('请选择分组，或填写分组 ID');
  data.group_id = groupId;
  clearImport();
  const r = await api('login/start', data, 'main'); loginSession = { ...r, profile: data.profile, hosted }; $('complete-box').hidden = false;
  $('oauth-link').hidden = !['google', 'github'].includes(data.provider);
  $('oauth-link').textContent = `打开 ${data.provider === 'github' ? 'GitHub' : 'Google'} 授权页面 ↗`;
  if (r.url) { const u = new URL(r.url); if (u.protocol !== 'https:') throw Error('授权地址不是 HTTPS'); $('oauth-link').href = r.url; }
  $('login-hint').textContent = data.provider === 'email' ? '验证码已发送。输错可重试，最多 5 次；不要重复发送。' : '在无痕窗口打开授权链接。授权后会跳到 127.0.0.1，显示无法访问属于正常情况；复制地址栏完整回调 URL 到下面，不要发送给他人。';
  $('code').type = 'password'; $('code').value = ''; $('code').placeholder = data.provider === 'email' ? '邮箱验证码' : '完整回调 URL'; $('login-message').textContent = '';
  $('complete-prompt').textContent = data.provider === 'email' ? '邮箱验证码' : '完整回调 URL（包含 access_token 与 state）';
}));
function importAccountDraft() {
  let profile = $('profile').value.trim().toLowerCase();
  if (!profile) profile = 'mira-' + crypto.randomUUID().replace(/-/g, '').slice(0, 12);
  if (profile.includes('@')) profile = ('mira-' + profile.replace(/[^a-z0-9_-]+/g, '-')).slice(0, 40);
  if (!/^[a-z][a-z0-9_-]{0,39}$/.test(profile)) throw Error('Profile 只能以小写字母开头，并包含小写字母、数字、下划线或短横线');
  const accountName = $('account-name').value.trim();
  if (!accountName) throw Error('请填写 sub2 账号名');
  const hosted = $('hosted').checked, groupId = Number($('group-select').value) || Number($('group-id').value);
  if (!groupId) throw Error('请选择分组，或填写分组 ID');
  $('profile').value = profile;
  const data = { profile, account_name: accountName, hosted, group_id: groupId };
  if (!hosted) { data.port = Number($('port').value) || undefined; data.public_base_url = $('base-url').value; }
  return data;
}
$('import-json').addEventListener('click', guarded(async () => {
  if (!importedCredential) throw Error('请先选择凭证 JSON 文件');
  if (loginSession) throw Error('请先完成当前登录，或关闭后重新开始');
  const data = importAccountDraft();
  const signature = JSON.stringify(data);
  if (!importRequest || importRequest.signature !== signature) importRequest = { signature, id: crypto.randomUUID() };
  const r = await api('account/import', { ...data, request_id: importRequest.id, credential: importedCredential }, 'main');
  clearImport();
  if (data.hosted) {
    try {
      const h = await api('account/host', { profile: r.profile }, 'main');
      setSelectedAccount({ target: 'main', account: r.profile });
      notice(`账号 ${r.profile} 已导入并托管${h.registered ? `，sub2 账号 ${h.account_name} 已注册` : '，sub2 注册将在健康检查中完成'}。`);
    } catch (err) { notice(`账号 ${r.profile} 已导入，但托管失败：${err.message}`, true); }
  } else notice(`账号 ${r.profile} 已导入保存。`);
  $('account-dialog').close();
  try { await refresh(); } catch { notice(`账号 ${r.profile} 已导入；状态读取暂不可用，请稍后刷新。`, true); }
}));
async function finishLogin(r, session) {
  if (loginFinishing || loginSession !== session) return;
  loginFinishing = true;
  $('code').value = ''; loginSession = null; clearImport(); $('complete-box').hidden = true; $('account-dialog').close();
  try {
  if (session.hosted) {
    try { const h = await api('account/host', { profile: r.profile }, 'main'); setSelectedAccount({ target: 'main', account: r.profile }); notice(`登录凭证已收到，账号 ${r.profile} 已保存并托管${h.registered ? `，sub2 账号 ${h.account_name} 已注册` : '，sub2 注册将在健康检查中完成'}。`); }
    catch (e) { notice(`账号 ${r.profile} 已保存，但托管失败：${e.message}。可在 profiles 列表重试。`, true); }
  } else notice(`账号 ${r.profile} 已独立保存。${host ? '点击 profiles 列表中的“独立容器”。' : '请启动对应 profile 容器。'}`);
  try { await refresh(); } catch { notice(`账号 ${r.profile} 已保存；页面刷新未完成，请稍后点刷新。`, true); }
  } finally { loginFinishing = false; }
}
async function queryLogin() {
  const session = loginSession;
  if (!session || loginFinishing) return;
  if (session.expires_at && Date.parse(session.expires_at) <= Date.now()) { loginSession = null; $('code').value = ''; $('complete-box').hidden = true; notice('登录已过期，请重新发送验证码或发起授权', true); return; }
  const r = await api('login/status', { id: session.id }, 'main');
  if (loginSession !== session) return;
  if (r.stage === 'saved') return finishLogin(r, session);
  if (r.stage === 'failed') { loginSession = null; $('code').value = ''; $('complete-box').hidden = true; notice('登录校验或保存未完成，请重新发起；原账号未修改。', true); return; }
  $('login-message').textContent = r.stage === 'waiting' ? (session.provider === 'email' ? '等待邮箱验证码，请填写收到的验证码。' : '等待授权回调，请粘贴完整地址并提交。') : '正在验证并保存账号，请勿重复提交。';
}
$('cancel-login').addEventListener('click', guarded(async () => {
  const session = loginSession; if (!session) return;
  const r = await api('login/cancel', { id: session.id }, 'main');
  if (r.saved) return finishLogin(r, session);
  if (loginSession === session) { loginSession = null; $('code').value = ''; $('complete-box').hidden = true; notice('本次登录已取消。重新发送验证码仍需遵守发送间隔。'); }
}));
$('login-status').addEventListener('click', guarded(queryLogin));
$('complete-form').addEventListener('submit', guarded(async () => {
  const session = loginSession;
  if (!session) throw Error('请先发起登录');
  const data = { id: session.id }; data[session.provider === 'email' ? 'code' : 'callback'] = $('code').value.trim();
  $('code').value = ''; $('login-message').textContent = '正在提交并校验账号…';
  let r;
  try { r = await api('login/complete', data, 'main'); }
  catch (err) {
    // A response can be lost after credentials were saved. Check the same session
    // before asking the user to authorize or submit again.
    const status = await api('login/status', { id: session.id }, 'main').catch(() => null);
    if (status?.stage === 'saved') return finishLogin(status, session);
    if (status?.stage === 'validating') { $('login-message').textContent = '回调已收到，后台仍在校验；请稍后查询登录状态。'; return; }
    throw err;
  }
  await finishLogin(r, session);
}));
$('mode').textContent = host ? '宿主机管理' : '单 bridge 管理';
for (const id of ['start-account', 'stop-account', 'deploy', 'rollback', 'deploy-status', 'check-release', 'follow-latest']) $(id).disabled = !host;
$('release-note').textContent = host ? '升级失败会自动尝试回退。这里显示服务器的真实进度，操作记录不包含凭证。' : '当前为单 bridge 页面；完整的升级、回退和容器启停请使用宿主机后台（8790）。';
