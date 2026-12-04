import { state } from './state.js';
import { getDoc, getWin, getRoot, getStore, getSetTimeout } from './dom.js';

export const titles = { overview: '总览', accounts: '账号设置', models: '模型', usage: '用量', logs: '日志', release: '升级' };
export const VIEWS = Object.keys(titles);

// Three-state switcher (system / light / dark). Writes documentElement.dataset.theme.
export const THEME_KEY = 'mirasim-theme';

export function themeChoice() {
  const store = getStore();
  const v = store ? store.getItem(THEME_KEY) : null;
  return ['light', 'dark'].includes(v) ? v : 'system';
}

export function applyTheme(choice) {
  const root = getRoot();
  const doc = getDoc();
  const win = getWin();
  if (root && root.setAttribute) root.setAttribute('data-theme-switching', '');
  if (root && root.dataset) {
    if (choice === 'system') delete root.dataset.theme;
    else root.dataset.theme = choice;
  }
  for (const btn of (doc?.querySelectorAll('[data-theme-choice]') || [])) {
    const on = btn.dataset.themeChoice === choice;
    if (btn.setAttribute) btn.setAttribute('aria-pressed', String(on));
    if (btn.classList && btn.classList.toggle) btn.classList.toggle('selected', on);
  }
  if (root && root.removeAttribute) {
    const clearSwitch = () => { if (root.removeAttribute) root.removeAttribute('data-theme-switching'); };
    if (win && typeof win.requestAnimationFrame === 'function') {
      win.requestAnimationFrame(() => win.requestAnimationFrame(clearSwitch));
    } else {
      getSetTimeout()(clearSwitch, 0);
    }
  }
}

export function setTheme(choice) {
  if (!['system', 'light', 'dark'].includes(choice)) return;
  const store = getStore();
  try {
    if (store) {
      if (choice === 'system') store.removeItem(THEME_KEY);
      else store.setItem(THEME_KEY, choice);
    }
  } catch { /* private mode */ }
  applyTheme(choice);
}

export function initTheme() {
  const doc = getDoc();
  const win = getWin();
  for (const button of (doc?.querySelectorAll('[data-theme-choice]') || [])) {
    button.addEventListener('click', () => setTheme(button.dataset.themeChoice));
  }
  applyTheme(themeChoice());
  if (win && win.matchMedia) {
    const scheme = win.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => { if (themeChoice() === 'system') applyTheme('system'); };
    if (scheme.addEventListener) scheme.addEventListener('change', onChange);
    else if (scheme.addListener) scheme.addListener(onChange);
  }
}

export const viewFromHash = () => {
  const win = getWin();
  const h = String((win && win.location ? win.location.hash : '') || '').replace(/^#\/?/, '');
  return VIEWS.includes(h) ? h : 'overview';
};

export function syncHash(next) {
  const win = getWin();
  const set = getSetTimeout();
  if (!win || !win.location || !win.history || !win.history.replaceState) return;
  const want = '#/' + next;
  if (win.location.hash === want) return;
  try {
    state.ui.suppressHash = true;
    win.history.replaceState(null, '', want);
  } catch { /* file:// */ }
  set(() => { state.ui.suppressHash = false; }, 0);
}

export function initRouter(onViewChange) {
  const doc = getDoc();
  const win = getWin();
  if (win && win.addEventListener) {
    win.addEventListener('hashchange', () => {
      if (state.ui.suppressHash) return;
      const next = viewFromHash();
      if (next !== state.selection.view) onViewChange(next);
    });
  }
  for (const button of (doc?.querySelectorAll('[data-view]') || [])) {
    button.addEventListener('click', () => onViewChange(button.dataset.view));
  }
}
