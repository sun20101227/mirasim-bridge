import { state, identity } from './state.js';

let envOverride = null;

export function setEnv(env) {
  envOverride = env || null;
}

export function getDoc() {
  if (envOverride && 'document' in envOverride) return envOverride.document;
  return typeof document !== 'undefined' ? document : null;
}

export function getWin() {
  if (envOverride && 'window' in envOverride) return envOverride.window;
  return typeof window !== 'undefined' ? window : null;
}

export function getRoot() {
  const doc = getDoc();
  return doc && doc.documentElement ? doc.documentElement : null;
}

export function getStore() {
  const win = getWin();
  try { return win && win.localStorage ? win.localStorage : null; } catch { return null; }
}

export function getFetch() {
  if (envOverride && typeof envOverride.fetch === 'function') return envOverride.fetch;
  return typeof fetch === 'function' ? fetch : null;
}

export function getCrypto() {
  if (envOverride && envOverride.crypto) return envOverride.crypto;
  return typeof crypto !== 'undefined' ? crypto : null;
}

export function getAbortSignal() {
  if (envOverride && envOverride.AbortSignal) return envOverride.AbortSignal;
  return typeof AbortSignal !== 'undefined' ? AbortSignal : null;
}

export function getURL() {
  if (envOverride && envOverride.URL) return envOverride.URL;
  return typeof URL !== 'undefined' ? URL : null;
}

export function getEventCtor() {
  if (envOverride && envOverride.Event) return envOverride.Event;
  return typeof Event !== 'undefined' ? Event : null;
}

export function getSetTimeout() {
  if (envOverride && typeof envOverride.setTimeout === 'function') return envOverride.setTimeout;
  return setTimeout;
}

export function getClearTimeout() {
  if (envOverride && typeof envOverride.clearTimeout === 'function') return envOverride.clearTimeout;
  return clearTimeout;
}

export const $ = (id) => {
  const doc = getDoc();
  return doc ? doc.getElementById(id) : null;
};

export const PRICE_FIELDS = {
  input: 'price-input',
  output: 'price-output',
  cache_read: 'price-cache-read',
  cache_write: 'price-cache-write',
};

export const KNOWN = ['claude', 'gpt', 'deepseek', 'kimi'];
export const FAMILY_NAMES = { claude: 'Claude', gpt: 'GPT', deepseek: 'DeepSeek', kimi: 'Kimi', glm: 'GLM', other: '其他' };
export const familyName = (f) => FAMILY_NAMES[f] || (f ? f.charAt(0).toUpperCase() + f.slice(1) : '其他');
export const familyOrder = (f) => (KNOWN.includes(f) ? KNOWN.indexOf(f) : 10);

export const ACTIONS = {
  deploy: '升级',
  rollback: '回退',
  start: '启动容器',
  stop: '停止容器',
  attach: '启动独立容器',
  'account/host': '托管账号',
  'account/import': '导入账号',
  'account/unhost': '移出托管',
  'account/pause': '暂停调度',
  'account/resume': '恢复调度',
  'account/access': '查看接入密钥',
  'account/check': '检测账号连接',
  'membership/refresh': '查询会员状态',
  'window-keeper': '窗口任务设置',
  'window-keeper/check': '检查额度窗口',
  model: '模型启停',
  'models/family': '系列启停',
  settings: '运行设置',
  codex: 'Codex 账号',
  test: '模型测试',
  'login/start': '发起登录',
  'login/complete': '完成登录',
};

export const SCHED = {
  on: ['接单中', 'ok'],
  off: ['已暂停', 'warn'],
  unmanaged: ['未接入 sub2api', ''],
  unknown: ['确认中', 'warn'],
};

export function node(tag, text, cls) {
  const doc = getDoc();
  const n = doc.createElement(tag);
  n.textContent = text ?? '';
  if (cls) n.className = cls;
  return n;
}

export function pill(text, tone) {
  return node('span', text, 'pill' + (tone ? ' ' + tone : ''));
}

export function empty(text) {
  return node('p', text, 'empty');
}

export function renderChanged(id, value, draw) {
  const element = typeof id === 'string' ? $(id) : id;
  if (!element) return;
  const signature = JSON.stringify(value);
  if (state.ui.renderCache.get(element) === signature) return;
  draw(element);
  state.ui.renderCache.set(element, signature);
}

export function markRefreshed() {
  const el = $('refreshed');
  if (!el) return;
  el.hidden = false;
  el.textContent = '更新于 ' + new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function relative(timeMs) {
  if (typeof timeMs !== 'number' || !Number.isFinite(timeMs)) return '时间未知';
  const diff = timeMs - Date.now();
  const abs = Math.abs(diff);
  const future = diff > 0;
  const [n, unit] = abs < 60e3
    ? [Math.max(1, Math.round(abs / 1e3)), '秒']
    : abs < 3600e3
      ? [Math.round(abs / 60e3), '分钟']
      : abs < 86400e3
        ? [Math.round(abs / 3600e3), '小时']
        : [Math.round(abs / 86400e3), '天'];
  return future ? `${n} ${unit}后` : `${n} ${unit}前`;
}

export const ms = (v) => (v == null ? '—' : v >= 10000 ? `${(v / 1000).toFixed(1)} s` : `${Math.round(v)} ms`);

export function fmtUnits(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
  const rounded = Math.round(v * 100) / 100;
  return rounded.toLocaleString('zh-CN', { maximumFractionDigits: 2 });
}

export const label = (row) => (
  row.account === 'main'
    ? (row.target === 'main' ? 'main' : `${row.target}（容器）`)
    : `${row.target} › ${row.account}`
);

export function syncAccountSwitcher(overrideMeta, overrideTone) {
  const nameEl = $('switcher-name');
  const scopeNameEl = $('accounts-scope-name');
  const metaEl = $('switcher-meta');
  const dotEl = $('switcher-dot');
  const cur = state.selection.selected;
  const curLabel = label(cur);
  if (nameEl) nameEl.textContent = curLabel;
  if (scopeNameEl) scopeNameEl.textContent = curLabel;
  const row = state.fleet.rows.find((r) => r.target === cur.target && r.account === cur.account);
  let tone = overrideTone;
  let meta = overrideMeta;
  if (tone === undefined || meta === undefined) {
    if (row) {
      if (row.error) {
        tone = tone ?? 'bad';
        meta = meta ?? '节点连接异常';
      } else {
        const a = row.summary || {};
        const [text, schedTone] = a.hold ? ['手动暂停', 'warn'] : (SCHED[a.sub2api?.schedulable] || SCHED.unknown);
        tone = tone ?? (a.needs_reauth ? 'bad' : (schedTone || ''));
        meta = meta ?? (a.account_name ? `${text} · ${a.account_name}` : text);
      }
    } else {
      tone = tone ?? 'ok';
      meta = meta ?? '当前操作账号';
    }
  }
  if (metaEl) metaEl.textContent = meta;
  if (dotEl && dotEl.dataset) {
    if (tone) dotEl.dataset.tone = tone;
    else delete dotEl.dataset.tone;
  }
}

export function stat(id, value, tone) {
  const el = $(id);
  if (!el) return;
  const strong = el.querySelector ? el.querySelector('strong') : null;
  if (strong) strong.textContent = value;
  if (el.dataset) {
    if (tone) el.dataset.tone = tone;
    else delete el.dataset.tone;
  }
}

export function notice(text, error = false) {
  const clear = getClearTimeout();
  const set = getSetTimeout();
  clear(state.polling.noticeTimer);
  const textEl = $('notice-text');
  const box = $('notice');
  if (textEl) textEl.textContent = text;
  if (box) {
    box.hidden = false;
    if (box.setAttribute) {
      box.setAttribute('role', error ? 'alert' : 'status');
      box.setAttribute('aria-live', error ? 'assertive' : 'polite');
    }
    if (box.classList && box.classList.toggle) box.classList.toggle('error', error);
  }
  if (!error) {
    state.polling.noticeTimer = set(() => {
      const b = $('notice');
      if (b) b.hidden = true;
    }, 6000);
  }
}

/**
 * Field-level error association. A global notice is not enough for a form: a
 * screen reader has no idea which control failed. setFieldError marks the input
 * aria-invalid, points it at a described-by message, and returns a cleanup so the
 * next successful submit clears the previous mark. Errors never replace the
 * field's own label — they are additive.
 */
export function setFieldError(id, message) {
  const field = $(id);
  if (!field) return;
  const actionGroup = field.closest ? field.closest('.input-action-group') : null;
  const holder = actionGroup
    ? actionGroup.parentNode
    : (field.closest ? field.closest('label') : null) || field.parentNode;
  let row = state.ui.fieldErrors.get(id);
  if (!row) {
    const text = node('span', '', 'field-error');
    text.id = id + '-error';
    text.setAttribute('role', 'alert');
    if (holder && holder.append) holder.append(text);
    if (typeof field.addEventListener === 'function') {
      const clearSelf = () => { if (state.ui.fieldErrors.get(id)?.text?.textContent) setFieldError(id, ''); };
      field.addEventListener('input', clearSelf);
      field.addEventListener('change', clearSelf);
    }
    row = { text, field };
    state.ui.fieldErrors.set(id, row);
  }
  const msg = message || '';
  row.text.textContent = msg;
  row.text.hidden = !msg;
  const existing = String(field.getAttribute?.('aria-describedby') || '').split(/\s+/).filter(Boolean);
  const withoutErr = existing.filter((tok) => tok !== row.text.id);
  if (msg) {
    field.setAttribute('aria-invalid', 'true');
    field.setAttribute('aria-describedby', [...withoutErr, row.text.id].join(' '));
  } else {
    field.removeAttribute('aria-invalid');
    if (withoutErr.length) field.setAttribute('aria-describedby', withoutErr.join(' '));
    else field.removeAttribute('aria-describedby');
  }
}

export function clearFieldErrors() {
  for (const [id] of state.ui.fieldErrors) setFieldError(id, '');
}

export function setDialogError(dialog, message) {
  if (!dialog) return;
  let banner = dialog.querySelector ? dialog.querySelector('[data-role="dialog-error"]') : null;
  if (!message) {
    if (banner) {
      banner.textContent = '';
      banner.hidden = true;
    }
    return;
  }
  if (!banner) {
    banner = node('p', '', 'dialog-error');
    if (banner.dataset) banner.dataset.role = 'dialog-error';
    banner.setAttribute('role', 'alert');
    const form = dialog.querySelector ? dialog.querySelector('form') : null;
    const actions = form?.querySelector ? form.querySelector('.dialog-actions') : null;
    if (actions && actions.parentNode && actions.parentNode.insertBefore) {
      actions.parentNode.insertBefore(banner, actions);
    } else if (form && form.append) {
      form.append(banner);
    } else if (dialog.append) {
      dialog.append(banner);
    }
  }
  banner.textContent = message;
  banner.hidden = false;
}

export function clearDialogErrors(dismissNotice = false) {
  for (const id of ['account-dialog', 'bulk-dialog', 'bulk-models-dialog']) {
    setDialogError($(id), '');
  }
  if (dismissNotice) {
    const box = $('notice');
    if (box && box.classList?.contains?.('error')) box.hidden = true;
  }
}

/** Mark a field by name and scroll it into view — used when validation fails. */
export function rejectField(id, message) {
  setFieldError(id, message);
  const field = $(id);
  if (field && typeof field.focus === 'function') {
    try { field.focus({ preventScroll: false }); } catch { field.focus(); }
  }
  return Error(message);
}

/**
 * Card-level state so a failed read is visible where it happened, with a retry,
 * instead of only as a transient banner at the top of the page. `stale` means the
 * previous data is still on screen but is no longer live.
 */
export function cardState(element, nextState, { message, retry, guardedFn } = {}) {
  if (!element) return;
  if (element.dataset) {
    if (nextState) element.dataset.state = nextState;
    else delete element.dataset.state;
  }
  let banner = element.querySelector ? element.querySelector('[data-role="card-state"]') : null;
  if (nextState !== 'error' && nextState !== 'stale') {
    if (banner && banner.remove) banner.remove();
    return;
  }
  if (!banner) {
    banner = node('div', '', 'card-state-banner');
    if (banner.dataset) banner.dataset.role = 'card-state';
    if (element.prepend) element.prepend(banner);
    else if (element.append) element.append(banner);
  }
  if (banner.setAttribute) banner.setAttribute('role', nextState === 'error' ? 'alert' : 'status');
  banner.replaceChildren();
  banner.append(node('span', message || (nextState === 'error' ? '读取失败' : '数据可能已过期')));
  if (retry) {
    const button = node('button', '重试', 'quiet small');
    button.type = 'button';
    const wrap = guardedFn || ((fn) => fn);
    button.addEventListener('click', wrap(retry));
    banner.append(button);
  }
}

export function formWritable(id, scope = state.selection.selected) {
  const doc = getDoc();
  return state.ui.dirtyForms.get(id) !== identity(scope) && doc?.activeElement?.form !== $(id);
}

export function formVersion(id) {
  return state.ui.formVersions.get(id) || 0;
}

export function clearFormDirty(id, expectedVersion) {
  if (expectedVersion === undefined || formVersion(id) === expectedVersion) {
    state.ui.dirtyForms.delete(id);
  }
}

export function hasOpenModal() {
  const win = getWin();
  if (win?.MiraModal?.isOpen?.()) return true;
  for (const id of ['account-dialog', 'bulk-dialog', 'bulk-models-dialog', 'palette-dialog']) {
    if ($(id)?.open) return true;
  }
  const doc = getDoc();
  return Boolean(doc?.querySelector?.('dialog[open], .dialog[role="dialog"]'));
}

export function bindDirtyTracking(ids = ['settings-form', 'codex-form', 'keeper-form', 'pricing-form']) {
  for (const id of ids) {
    const el = $(id);
    if (!el) continue;
    for (const event of ['input', 'change']) {
      el.addEventListener(event, () => {
        state.ui.formVersions.set(id, (state.ui.formVersions.get(id) || 0) + 1);
        state.ui.dirtyForms.set(id, identity());
      });
    }
  }
}

/**
 * Blocking dialogs froze the 15 s poll, could not be styled, and could not be
 * driven predictably by keyboard-only users. MiraModal replaces them with an
 * in-page dialog that keeps focus, traps Tab and never auto-confirms.
 *
 * There is deliberately NO window.confirm fallback: a native dialog would block
 * the poll loop again, and silently cancelling is worse than saying so. If the
 * component failed to load the action refuses and tells the operator why.
 */
export async function defaultAsk({ title, message = '', confirmLabel = '确定', cancelLabel = '取消', tone = 'default', requireTyped }) {
  const win = getWin();
  if (!win || !win.MiraModal || typeof win.MiraModal.confirm !== 'function') {
    notice('确认对话框组件未加载，操作已取消。请刷新页面后重试。', true);
    return false;
  }
  return win.MiraModal.confirm({ title, message, confirmLabel, cancelLabel, tone, requireTyped });
}

export async function ask(options) {
  if (typeof state.hooks.ask === 'function') return state.hooks.ask(options);
  return defaultAsk(options);
}

/** Undoable action feedback; degrades to a plain notice without the component. */
export function undoable(text, onUndo, undoLabel = '撤销') {
  const win = getWin();
  if (win && win.MiraToast && typeof win.MiraToast.undo === 'function') {
    return win.MiraToast.undo({ text, onUndo, undoLabel });
  }
  notice(text);
}
