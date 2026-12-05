import { state } from './state.js';
import { $, node, label, notice, hasOpenModal, getDoc, getWin, getSetTimeout, getClearTimeout } from './dom.js';
import { icon } from './icons.js';
import { titles, VIEWS, themeChoice, setTheme } from './theme.js';

const VIEW_ICONS = {
  overview: 'grid',
  accounts: 'sliders',
  models: 'cpu',
  usage: 'chart',
  logs: 'terminal',
  release: 'rocket',
};

let activeCleanup = null;

export function focusSearch() {
  const id = {
    overview: 'account-search',
    accounts: 'account-search',
    models: 'model-search',
    logs: 'log-filter',
    usage: 'usage-model',
  }[state.selection.view];
  const field = id ? $(id) : null;
  if (field && typeof field.focus === 'function' && !field.closest?.('[hidden]')) {
    field.focus();
    if (field.select) field.select();
    return true;
  }
  return false;
}

export function commandItems() {
  const items = VIEWS.map((v) => ({
    label: `前往：${titles[v]}`,
    hint: '视图',
    icon: VIEW_ICONS[v] || 'grid',
    run: () => state.hooks.showView?.(v),
  }));
  for (const r of state.fleet.rows) {
    items.push({
      label: `切换账号：${label(r)}`,
      hint: r.target,
      icon: 'user',
      run: () => state.hooks.selectAccount?.({ target: r.target, account: r.account }),
    });
  }
  items.push({ label: '刷新当前页面', hint: '操作', icon: 'refresh', run: () => state.hooks.refresh?.() });
  if (state.selection.view === 'accounts') {
    items.push({ label: '检测当前账号连接', hint: '操作', icon: 'check', run: () => state.hooks.checkConnection?.(state.selection.selected.target, state.selection.selected.account) });
  }
  if (state.selection.view === 'models') {
    items.push({ label: '重新加载模型目录', hint: '操作', icon: 'refresh', run: () => state.hooks.models?.() });
  }
  if (state.selection.view === 'logs') {
    items.push({ label: '刷新运行日志', hint: '操作', icon: 'terminal', run: () => state.hooks.logs?.() });
  }
  const curTheme = themeChoice();
  items.push({
    label: `外观：${curTheme === 'system' ? '跟随系统' : curTheme === 'dark' ? '深色' : '浅色'}（切换）`,
    hint: '主题',
    icon: 'sparkles',
    run: () => setTheme(curTheme === 'system' ? 'light' : curTheme === 'light' ? 'dark' : 'system'),
  });
  return items;
}

function runCommand(fn) {
  Promise.resolve()
    .then(() => fn?.())
    .catch((err) => notice(err?.message || String(err || '命令执行失败'), true));
}

export function openCommandPalette() {
  if (!state.auth.key) return null;
  if (activeCleanup) {
    activeCleanup(false);
    activeCleanup = null;
  }
  const doc = getDoc();
  if (!doc) return null;

  const previousFocus = doc.activeElement || null;
  const existingDialog = $('palette-dialog');
  const existingInput = $('palette-input');
  const existingList = $('palette-list');
  const closeBtn = $('palette-close');
  const useNativeDialog = Boolean(existingDialog && typeof existingDialog.showModal === 'function' && existingInput && existingList);

  let backdrop = null;
  const dialog = useNativeDialog ? existingDialog : node('div', '', 'dialog command-palette');
  const input = useNativeDialog ? existingInput : doc.createElement('input');
  const list = useNativeDialog ? existingList : node('div', '', 'command-list');

  if (!useNativeDialog) {
    backdrop = node('div', '', 'dialog-backdrop');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-label', '命令面板');
    input.type = 'search';
    input.placeholder = '输入命令或账号名…';
    input.setAttribute('aria-label', '命令搜索');
    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-autocomplete', 'list');
    input.setAttribute('aria-expanded', 'true');
    input.className = 'command-input';
    list.setAttribute('role', 'listbox');
    dialog.append(input, list);
  } else {
    input.value = '';
  }

  const items = commandItems();
  let filtered = items.slice(), cursor = 0, closed = false, renderedRows = [];

  const close = (restoreFocus = true) => {
    if (closed) return;
    closed = true;
    if (useNativeDialog) {
      try { if (dialog.open) dialog.close(); } catch { /* noop */ }
      closeBtn?.removeEventListener?.('click', onCancel);
      dialog.removeEventListener?.('cancel', onDialogCancel);
      dialog.removeEventListener?.('click', onDialogBackdrop);
    } else {
      if (dialog.remove) dialog.remove();
      if (backdrop && backdrop.remove) backdrop.remove();
    }
    if (typeof doc.removeEventListener === 'function') doc.removeEventListener('keydown', onKey, true);
    input.removeEventListener?.('input', refilter);
    if (typeof input.removeAttribute === 'function') input.removeAttribute('aria-activedescendant');
    if (backdrop) backdrop.removeEventListener?.('click', onCancel);
    if (activeCleanup === close) activeCleanup = null;
    if (restoreFocus && previousFocus && typeof previousFocus.focus === 'function') {
      try { previousFocus.focus(); } catch { /* noop */ }
    }
  };

  const onCancel = () => close(true);
  const onDialogCancel = (e) => {
    e?.preventDefault?.();
    close(true);
  };
  const onDialogBackdrop = (e) => {
    if (!e || e.target !== dialog) return;
    if (typeof dialog.getBoundingClientRect === 'function' && typeof e.clientX === 'number' && typeof e.clientY === 'number') {
      const rect = dialog.getBoundingClientRect();
      if (e.clientX >= rect.left && e.clientX <= rect.right && e.clientY >= rect.top && e.clientY <= rect.bottom) return;
    }
    close(true);
  };

  const draw = () => {
    const visible = filtered.slice(0, 12);
    if (!visible.length) cursor = 0;
    else if (cursor >= visible.length) cursor = visible.length - 1;
    renderedRows = visible.map((it, i) => {
      const row = node('button', '', 'command-item' + (i === cursor ? ' current' : ''));
      row.type = 'button';
      row.id = `palette-opt-${i}`;
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(i === cursor));
      const main = node('span', '', 'command-item-main');
      const ic = icon(it.icon || 'chevron-right', 'ui-icon', 15);
      if (ic) main.append(ic);
      main.append(node('span', it.label));
      row.append(main);
      if (it.hint) row.append(node('span', it.hint, 'chip'));
      row.addEventListener('click', () => { close(false); runCommand(it.run); });
      return row;
    });
    list.replaceChildren(...(renderedRows.length ? renderedRows : [node('p', '没有匹配的命令', 'empty')]));
    if (renderedRows[cursor]) {
      input.setAttribute?.('aria-activedescendant', renderedRows[cursor].id);
      if (typeof renderedRows[cursor].scrollIntoView === 'function') {
        try { renderedRows[cursor].scrollIntoView({ block: 'nearest' }); } catch { /* noop */ }
      }
    } else if (typeof input.removeAttribute === 'function') {
      input.removeAttribute('aria-activedescendant');
    }
  };

  const refilter = () => {
    const q = (input.value || '').trim().toLowerCase();
    filtered = q ? items.filter((it) => it.label.toLowerCase().includes(q) || (it.hint && it.hint.toLowerCase().includes(q))) : items.slice();
    cursor = 0;
    draw();
  };

  const onKey = (e) => {
    if (!e || e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') { e.preventDefault(); close(true); return; }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const limit = Math.min(filtered.length, 12);
      if (!limit) return;
      cursor = Math.min(cursor + 1, limit - 1);
      draw();
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (!filtered.length) return;
      cursor = Math.max(cursor - 1, 0);
      draw();
      return;
    }
    if (e.key === 'Tab' && !useNativeDialog) {
      const focusList = [input, ...renderedRows];
      const idx = focusList.indexOf(doc.activeElement);
      if (e.shiftKey) {
        if (idx <= 0) {
          e.preventDefault();
          focusList[focusList.length - 1]?.focus?.();
        }
      } else if (idx === -1 || idx === focusList.length - 1) {
        e.preventDefault();
        focusList[0]?.focus?.();
      }
      return;
    }
    if (e.key === 'Enter') {
      if (e.target && e.target !== input) return;
      if (filtered[cursor]) {
        e.preventDefault();
        const fn = filtered[cursor].run;
        close(false);
        runCommand(fn);
      }
    }
  };

  input.addEventListener('input', refilter);
  if (typeof doc.addEventListener === 'function') doc.addEventListener('keydown', onKey, true);
  if (useNativeDialog) {
    closeBtn?.addEventListener('click', onCancel);
    dialog.addEventListener('cancel', onDialogCancel);
    dialog.addEventListener('click', onDialogBackdrop);
    dialog.showModal();
  } else {
    backdrop.addEventListener('click', onCancel);
    if (doc.body && typeof doc.body.append === 'function') doc.body.append(backdrop, dialog);
  }
  if (typeof input.focus === 'function') input.focus();
  draw();
  activeCleanup = close;
  return close;
}

export function initPalette() {
  const win = getWin();
  const set = getSetTimeout();
  const clear = getClearTimeout();
  $('open-palette')?.addEventListener('click', () => openCommandPalette());
  if (win && typeof win.addEventListener === 'function') {
    win.addEventListener('keydown', (e) => {
      if (!e || e.isComposing || e.keyCode === 229 || !state.auth.key) return;
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target?.tagName || '') || e.target?.isContentEditable;
      if ((e.metaKey || e.ctrlKey) && String(e.key).toLowerCase() === 'k') {
        if (activeCleanup) {
          e.preventDefault();
          activeCleanup(true);
          return;
        }
        if (hasOpenModal()) return;
        e.preventDefault();
        openCommandPalette();
        return;
      }
      if (typing || e.metaKey || e.ctrlKey || e.altKey || hasOpenModal()) return;
      if (e.key === '/') { if (focusSearch()) e.preventDefault(); return; }
      if (e.key === '?') { e.preventDefault(); notice('快捷键：Ctrl/⌘+K 命令面板 · / 聚焦搜索 · g 后接 o/a/m/u/l/r 跳转视图'); return; }
      if (e.key === 'g') {
        state.ui.goPrefix = true;
        clear(state.ui.goPrefixTimer);
        state.ui.goPrefixTimer = set(() => { state.ui.goPrefix = false; }, 1200);
        return;
      }
      if (state.ui.goPrefix) {
        const map = { o: 'overview', a: 'accounts', m: 'models', u: 'usage', l: 'logs', r: 'release' };
        state.ui.goPrefix = false;
        clear(state.ui.goPrefixTimer);
        if (map[e.key]) { e.preventDefault(); state.hooks.showView?.(map[e.key]); }
      }
    });
  }
}
