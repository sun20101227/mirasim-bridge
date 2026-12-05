import { state, resetState, identity, sameAccount, invalidateRead } from './state.js';
export { resetState };
import {
  $, node, empty, markRefreshed, bindDirtyTracking, notice, defaultAsk, relative, label, syncAccountSwitcher,
  clearFieldErrors, rejectField, cardState, hasOpenModal, setEnv, getDoc, getWin, getRoot, getSetTimeout, getClearTimeout,
} from './dom.js';
import { api, guarded, groups } from './api.js';
import { titles, VIEWS, viewFromHash, syncHash, initTheme, initRouter } from './theme.js';
import { filterAccounts, filterModels, sortModels, diagnosticReport, accountFlags } from './filters.js';
import { fleet, overview, runBatch, initOverview } from './overview.js';
import {
  hideAccess, revealAccess, renderConnection, checkConnection, connectionStatus,
  renderMembership, keeperCard, renderGptRequest, reauthState, resetReauth, startReauth, queryReauth,
  codexCard, profiles, clearImport, providerChanged, finishLogin, queryLogin, initAccounts,
} from './accounts.js';
import { renderModels, runModelTest, models, initModels } from './models.js';
import { fillPrice, usagePage, usageCsv, initUsage } from './usage.js';
import { logs, initLogs } from './logs.js';
import { deployment, checkRelease, versionStatus, initRelease } from './release.js';
import { openCommandPalette, initPalette } from './palette.js';

const POLL_BACKOFF_MS = [15000, 30000, 60000];

export async function refreshVisible({ fast = false, force = false } = {}) {
  const atView = state.selection.view, scope = { ...state.selection.selected }, tasks = [];
  if (state.selection.view === 'overview') tasks.push(state.hooks.fleet(), state.hooks.overview());
  if (state.selection.view === 'accounts') {
    tasks.push(state.hooks.keeperCard(), state.hooks.connectionStatus());
    if (!fast && (state.login.reauthSession || state.login.reauthFor !== identity() || force)) tasks.push(reauthState());
    if (!fast) tasks.push(state.hooks.overview(), codexCard(), profiles());
  }
  if (state.selection.view === 'models' && (force || state.models.forAccount !== identity() || Date.now() - state.models.updatedAt >= 30000)) {
    tasks.push(state.hooks.models());
  }
  if (state.selection.view === 'logs') tasks.push(state.hooks.logs());
  if (state.selection.view === 'usage') tasks.push(state.hooks.usagePage());
  if (state.selection.view === 'release' && state.auth.host) {
    tasks.push(state.hooks.deployment());
    if (!fast) {
      tasks.push((async () => {
        await versionStatus();
        if (force || Date.now() - state.polling.releaseCheckedAt >= 60000) await state.hooks.checkRelease();
      })());
    }
  }
  const results = await Promise.allSettled(tasks);
  if (state.selection.view !== atView || !sameAccount(scope)) return;
  const failed = results.find((r) => r.status === 'rejected');
  if (failed) throw failed.reason;
  if (tasks.length) markRefreshed();
}

export function pollingFast() {
  return (state.selection.view === 'accounts' && (state.keeper.running.has(identity()) || state.connection.busy.has(identity())))
    || (state.selection.view === 'release' && state.polling.deploymentRunning)
    || Boolean(state.login.session)
    || Boolean(state.login.reauthSession);
}

export function schedulePoll(delay) {
  const clear = getClearTimeout();
  const set = getSetTimeout();
  clear(state.polling.timer);
  state.polling.timer = null;
  if (state.auth.key && !getDoc()?.hidden) {
    state.polling.timer = set(pollVisible, delay ?? (pollingFast() ? 2000 : 15000));
  }
}

export async function pollVisible() {
  const doc = getDoc();
  if (!state.auth.key || doc?.hidden || state.polling.polling) return;
  state.polling.polling = true;
  try {
    if (state.login.session && !state.login.finishing && !state.polling.actionsBusy) await state.hooks.queryLogin?.();
    if (state.login.reauthSession && !state.polling.actionsBusy) await state.hooks.queryReauth?.();
    if (!state.auth.key) return;
    const fast = pollingFast() && Date.now() - state.polling.lastRegularPoll < 15000;
    await state.hooks.refreshVisible({ fast });
    if (!state.auth.key) return;
    if (!fast) state.polling.lastRegularPoll = Date.now();
    state.polling.pollFailures = 0;
    state.polling.lastGoodPoll = Date.now();
    if ($('auto-refresh-state')) $('auto-refresh-state').textContent = '自动更新中';
    if ($('sync-dot')?.dataset) $('sync-dot').dataset.tone = 'ok';
  } catch {
    if (!state.auth.key) return;
    state.polling.pollFailures++;
    if ($('sync-dot')?.dataset) $('sync-dot').dataset.tone = 'warn';
    if ($('auto-refresh-state')) {
      $('auto-refresh-state').textContent = state.polling.lastGoodPoll
        ? `连接暂不可用，已在 ${relative(state.polling.lastGoodPoll)} 成功同步；稍后自动重试`
        : '连接暂不可用，稍后自动重试';
    }
  } finally {
    state.polling.polling = false;
    const normal = pollingFast() ? 2000 : 15000;
    schedulePoll(state.polling.pollFailures ? POLL_BACKOFF_MS[Math.min(state.polling.pollFailures - 1, POLL_BACKOFF_MS.length - 1)] : normal);
  }
}

export async function refresh() {
  if (state.selection.view !== 'overview') await state.hooks.fleet();
  await state.hooks.refreshVisible({ force: true });
  state.polling.lastRegularPoll = Date.now();
  schedulePoll();
}

export function setSelectedAccount(scope) {
  const prevTarget = state.selection.selected.target;
  const changed = !sameAccount(scope);
  state.selection.selected = { ...scope };
  if ($('target')) $('target').value = identity();
  syncAccountSwitcher();
  hideAccess();
  if (changed) {
    state.ui.selectionVersion++;
    renderGptRequest(null);
    state.ui.dirtyForms.clear();
    state.ui.formVersions.clear();
    clearFieldErrors();
    state.models.rows = [];
    state.models.forAccount = '';
    state.keeper.modelsFor = '';
    state.spaces = { at: 0, key: '' };
    invalidateRead('spaces');
    if ($('spaces')) $('spaces').replaceChildren(empty('正在读取…'));
    if ($('space-time')) $('space-time').textContent = '尚未查询';
    state.hooks.resetReauth?.();
    state.usage.forAccount = '';
    state.usage.data = null;
    if ($('usage-content')) $('usage-content').hidden = true;
    cardState($('usage-content'), '');
    cardState($('usage-state')?.closest?.('.card'), '');
    if ($('usage-state')) $('usage-state').textContent = '正在读取当前账号的用量…';
    if ($('usage-model')) {
      $('usage-model').replaceChildren(node('option', '全部模型'));
      if ($('usage-model').firstChild) $('usage-model').firstChild.value = '';
      $('usage-model').value = '';
    }
    if ($('price-model')) $('price-model').value = '';
    fillPrice();
    if ($('price-model-options')) $('price-model-options').replaceChildren();
    state.ui.renderCache.delete($('usage-model'));
    state.ui.renderCache.delete($('price-model-options'));
    state.fleet.bridgeVersion = null;
    if ($('current-version')) $('current-version').textContent = '—';
    if ($('aside-version')) $('aside-version').textContent = '';
    if ($('models')) $('models').replaceChildren();
    if ($('model-summary')) $('model-summary').replaceChildren();
    cardState($('models')?.closest?.('.card') || $('models'), '');
    state.ui.renderCache.delete($('models'));
    state.ui.renderCache.delete($('model-summary'));
    if ($('family-card')) $('family-card').hidden = true;
    if (prevTarget !== scope.target) {
      state.logs = { lines: null, forTarget: '' };
      if ($('logs')) $('logs').textContent = '正在读取…';
      cardState($('logs')?.closest?.('.card'), '');
    }
  }
  renderConnection();
  for (const [id, wrap] of state.fleet.nodes) {
    (wrap.row || wrap).classList.toggle('current', id === identity());
  }
}

export async function selectAccount(scope) {
  setSelectedAccount(scope);
  await state.hooks.refresh();
}

export async function showView(next, { skipFocus = false } = {}) {
  const doc = getDoc();
  const root = getRoot();
  if (!VIEWS.includes(next)) next = 'overview';
  if (next !== 'accounts') hideAccess();
  const moved = next !== state.selection.view;
  state.selection.view = next;
  if ($('page-title')) $('page-title').textContent = titles[next];
  for (const el of (doc?.querySelectorAll('[data-section]') || [])) el.hidden = el.dataset.section !== next;
  for (const el of (doc?.querySelectorAll('[data-view]') || [])) {
    const on = el.dataset.view === next;
    el.classList.toggle('selected', on);
    if (on) {
      el.setAttribute('aria-current', 'page');
      if (moved && typeof el.scrollIntoView === 'function') {
        try { el.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch { /* older engines */ }
      }
    } else {
      el.removeAttribute('aria-current');
    }
  }
  syncHash(next);
  if (moved && root && !skipFocus && !hasOpenModal()) {
    const heading = $('page-title');
    if (heading && typeof heading.focus === 'function') {
      heading.setAttribute('tabindex', '-1');
      try { heading.focus({ preventScroll: true }); } catch { /* older engines */ }
    }
  }
  if (state.auth.key) {
    try { await state.hooks.refreshVisible(); }
    catch (e) { notice(e.message, true); }
    schedulePoll();
  }
}

export function bootApp(env = null, overrides = {}) {
  if (env) setEnv(env);
  const doc = getDoc();
  const win = getWin();
  state.auth.host = doc?.body?.dataset?.mode === 'host';

  Object.assign(state.hooks, {
    selectAccount,
    setSelectedAccount,
    showView,
    refresh,
    refreshVisible,
    schedulePoll,
    checkConnection,
    connectionStatus,
    renderConnection,
    hideAccess,
    renderGptRequest,
    renderMembership,
    keeperCard,
    overview,
    fleet,
    models,
    usagePage,
    usageCsv,
    checkRelease,
    deployment,
    finishLogin,
    ask: defaultAsk,
    groups,
    fillPrice,
    providerChanged,
    clearImport,
    queryLogin,
    queryReauth,
    resetReauth,
    renderModels,
    logs,
    openCommandPalette,
  }, overrides);

  bindDirtyTracking();
  initTheme();
  initRouter((next) => showView(next));
  initOverview();
  initAccounts();
  initModels();
  initUsage();
  initLogs();
  initRelease();
  initPalette();

  $('notice-close')?.addEventListener('click', () => { if ($('notice')) $('notice').hidden = true; });
  $('login-form')?.addEventListener('submit', guarded(async () => {
    clearFieldErrors();
    const candidate = ($('key')?.value || '').trim();
    if (!/^[a-f0-9]{64}$/.test(candidate)) throw rejectField('key', '请输入有效的 64 位管理密钥');
    state.auth.key = candidate;
    try {
      if (state.auth.host) await api('targets'); else await api('summary');
    } catch (err) {
      state.auth.key = '';
      throw err;
    }
    if ($('key')) $('key').value = '';
    if ($('login-box')) $('login-box').hidden = true;
    if ($('workspace')) $('workspace').hidden = false;
    await state.hooks.fleet();
    try { await state.hooks.refresh(); } catch (err) { notice(err.message, true); }
    schedulePoll();
  }));
  $('logout')?.addEventListener('click', () => {
    hideAccess();
    state.auth.key = '';
    getClearTimeout()(state.polling.timer);
    state.polling.timer = null;
    if (win && win.location && typeof win.location.reload === 'function') win.location.reload();
  });
  $('key-toggle')?.addEventListener('click', () => {
    const field = $('key');
    if (!field) return;
    const reveal = field.type === 'password';
    field.type = reveal ? 'text' : 'password';
    $('key-toggle').textContent = reveal ? '隐藏' : '显示';
    $('key-toggle').setAttribute('aria-pressed', String(reveal));
    if (typeof field.focus === 'function') field.focus();
  });
  $('refresh')?.addEventListener('click', guarded(() => state.hooks.refresh()));
  $('target')?.addEventListener('change', guarded(async () => {
    const [target, account] = ($('target').value || 'main|main').split('|');
    await state.hooks.selectAccount({ target, account });
    notice(`已选择 ${label(state.selection.selected)}。`);
  }));
  if (doc && typeof doc.addEventListener === 'function') {
    doc.addEventListener('visibilitychange', () => {
      if (doc.hidden) {
        hideAccess();
        getClearTimeout()(state.polling.timer);
        state.polling.timer = null;
      } else {
        schedulePoll(0);
      }
    });
  }

  if ($('mode')) $('mode').textContent = state.auth.host ? '宿主机管理' : '单 bridge 管理';
  syncAccountSwitcher();
  for (const id of ['start-account', 'stop-account', 'deploy', 'rollback', 'deploy-status', 'check-release', 'follow-latest']) {
    if ($(id)) $(id).disabled = !state.auth.host;
  }
  if ($('release-note')) {
    $('release-note').textContent = state.auth.host
      ? '升级失败会自动尝试回退。这里显示服务器的真实进度，操作记录不包含凭证。'
      : '当前为单 bridge 页面；完整的升级、回退和容器启停请使用宿主机后台（8790）。';
  }

  const initialView = viewFromHash();
  if (initialView !== 'overview') showView(initialView, { skipFocus: true });

  return {
    state,
    hooks: state.hooks,
    resetState,
    setEnv,
    overview: (...args) => state.hooks.overview(...args),
    fleet: (...args) => state.hooks.fleet(...args),
    models: (...args) => state.hooks.models(...args),
    usagePage: (...args) => state.hooks.usagePage(...args),
    usageCsv: (...args) => state.hooks.usageCsv(...args),
    keeperCard: (...args) => state.hooks.keeperCard(...args),
    checkRelease: (...args) => state.hooks.checkRelease(...args),
    deployment: (...args) => state.hooks.deployment(...args),
    checkConnection: (...args) => state.hooks.checkConnection(...args),
    connectionStatus: (...args) => state.hooks.connectionStatus(...args),
    runModelTest,
    runBatch,
    renderGptRequest,
    renderMembership,
    setSelectedAccount,
    revealAccess,
    hideAccess,
    groups,
    fillPrice,
    providerChanged,
    clearImport,
    queryLogin,
    startReauth,
    queryReauth,
    reauthState,
    filterAccounts,
    filterModels,
    sortModels,
    diagnosticReport,
    accountFlags,
    refreshVisible: (...args) => state.hooks.refreshVisible(...args),
    pollVisible,
    openCommandPalette,
  };
}

if (typeof document !== 'undefined' && typeof window !== 'undefined') bootApp();
