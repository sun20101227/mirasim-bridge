import { state } from './state.js';
import { $, node, notice, setDialogError, clearDialogErrors, getFetch, getAbortSignal } from './dom.js';

export function sub2SyncNote(sync) {
  if (!sync) return '';
  if (sync.applied) return `sub2api 并发已同步为 ${sync.concurrency}。`;
  return `本地并发已生效，但 sub2api 账号并发未能同步（${sync.error || '未知原因'}），请稍后重新保存或在 sub2api 里手动改为 ${sync.concurrency}。`;
}

export async function api(operation, data = {}, target = state.selection.selected.target) {
  const fetchFn = getFetch();
  const Signal = getAbortSignal();
  const response = await fetchFn(state.auth.host ? '/panel/api' : '/__panel/' + operation, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-panel-key': state.auth.key },
    body: JSON.stringify(state.auth.host ? { operation, target, data } : data),
    signal: Signal && typeof Signal.timeout === 'function' ? Signal.timeout(operation === 'stop' ? 230000 : 60000) : undefined,
  });
  let result = null;
  let invalidJson = false;
  if (typeof response.text === 'function') {
    const raw = await response.text();
    if (raw) {
      try { result = JSON.parse(raw); } catch { invalidJson = true; }
    }
  } else {
    try { result = await response.json(); } catch { invalidJson = true; }
  }
  if (!response.ok) throw Error((result && typeof result.error === 'string' && result.error) || `HTTP ${response.status}`);
  if (invalidJson || result === null) throw Error('服务返回了非 JSON 响应，请检查反向代理或服务状态');
  return result;
}

export const scoped = (data = {}, scope = state.selection.selected) => ({ account: scope.account, ...data });

export function guarded(fn) {
  return async (event) => {
    event?.preventDefault();
    const btn = event?.submitter || (event?.currentTarget?.tagName === 'BUTTON' ? event.currentTarget : null);
    if (btn) {
      btn.disabled = true;
      btn.setAttribute('aria-busy', 'true');
    }
    state.polling.actionsBusy++;
    clearDialogErrors();
    try {
      await fn(event);
    } catch (e) {
      const message = (e && typeof e.message === 'string' && e.message) ? e.message : String(e || '操作失败');
      notice(message, true);
      const dlg = $('account-dialog');
      const completeVisible = Boolean($('complete-box') && !$('complete-box').hidden);
      const msg = $('login-message');
      if (dlg && dlg.open && completeVisible && msg) msg.textContent = message;
      for (const id of ['account-dialog', 'bulk-dialog', 'bulk-models-dialog']) {
        const d = $(id);
        if (d && d.open && !(id === 'account-dialog' && completeVisible)) {
          const hasVisibleFieldErr = Boolean(d.querySelector && d.querySelector('.field-error:not([hidden])'));
          if (!hasVisibleFieldErr) setDialogError(d, message);
        }
      }
    } finally {
      state.polling.actionsBusy--;
      if (btn) {
        const keepDisabled = (btn.id === 'check-keeper' && (state.keeper.running.has(`${state.selection.selected.target}|${state.selection.selected.account}`) || btn.dataset?.policyDisabled === 'true'))
          || (['bulk-pause', 'bulk-resume', 'bulk-check'].includes(btn.id) && !state.fleet.picked.size)
          || (['start-account', 'stop-account', 'deploy', 'rollback', 'deploy-status', 'check-release', 'follow-latest'].includes(btn.id) && !state.auth.host);
        btn.disabled = keepDisabled;
        btn.removeAttribute('aria-busy');
      }
    }
  };
}

export async function groups() {
  if (state.groups.cache && Date.now() - state.groups.readAt < 60000) return state.groups.cache;
  if (!state.groups.flight) {
    state.groups.flight = api('groups', {}, 'main').then((rows) => {
      const list = Array.isArray(rows) ? rows : [];
      state.groups.cache = list;
      state.groups.readAt = Date.now();
      return list;
    }).finally(() => { state.groups.flight = null; });
  }
  return state.groups.flight;
}

export function fillGroups(select, platforms, current, placeholder) {
  if (!select) return;
  const keep = current ?? select.value;
  select.replaceChildren(node('option', placeholder));
  if (select.firstChild) select.firstChild.value = '';
  for (const g of (state.groups.cache || []).filter((item) => platforms.includes(item.platform))) {
    const o = node('option', `${g.id} · ${g.name}（${g.platform}）`);
    o.value = String(g.id);
    select.append(o);
  }
  select.value = keep != null && [...(select.options || [])].some((o) => o.value === String(keep)) ? String(keep) : '';
}
