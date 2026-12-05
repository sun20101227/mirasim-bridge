import { state, beginRead } from './state.js';
import { $, node, cardState, notice, getDoc, getURL, getSetTimeout } from './dom.js';
import { api, guarded } from './api.js';

const LOG_PLACEHOLDERS = new Set(['正在读取…', '暂无日志', '没有匹配的日志行']);

function levelOf(line) {
  const m = /\b(ERROR|WARN|INFO|DEBUG)\b/i.exec(line);
  return m ? m[1].toUpperCase() : '';
}

function filteredLogLines(rawLines) {
  const filter = ($('log-filter')?.value || '').trim().toLowerCase();
  const level = ($('log-level')?.value || 'all').toLowerCase();
  let lines = (rawLines || []).filter((l) => !level || level === 'all' || levelOf(l) === level.toUpperCase());
  if (filter) lines = lines.filter((l) => l.toLowerCase().includes(filter));
  return { lines, filter, level };
}

export function renderLogs() {
  const doc = getDoc();
  const pre = $('logs');
  if (!pre || !Array.isArray(state.logs.lines)) return;
  const { lines, filter, level } = filteredLogLines(state.logs.lines);
  const atBottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 40;
  const paused = $('log-follow') && !$('log-follow').checked;
  const text = lines.length ? lines.join('\n') : (filter || level !== 'all' ? '没有匹配的日志行' : '暂无日志');
  if (pre.textContent === text) return;
  if (lines.length && doc && typeof doc.createElementNS === 'function' && typeof doc.createTextNode === 'function' && typeof pre.replaceChildren === 'function') {
    const children = [];
    for (let i = 0; i < lines.length; i++) {
      const lvl = levelOf(lines[i]).toLowerCase();
      const span = node('span', lines[i], 'log-line' + (lvl ? ' log-' + lvl : ''));
      if (lvl && span.dataset) span.dataset.level = lvl;
      children.push(span);
      if (i < lines.length - 1) children.push(doc.createTextNode('\n'));
    }
    pre.replaceChildren(...children);
  } else {
    pre.textContent = text;
  }
  if (atBottom && !paused) pre.scrollTop = pre.scrollHeight;
}

export async function logs() {
  const read = beginRead('logs');
  let r;
  try {
    r = await api('logs', { limit: 400 }, read.scope.target);
  } catch (err) {
    if (read.valid()) {
      cardState($('logs')?.closest?.('.card'), 'error', {
        message: `日志读取失败：${err.message}`,
        retry: logs,
        guardedFn: guarded,
      });
    }
    throw err;
  }
  if (!read.valid()) return;
  cardState($('logs')?.closest?.('.card'), '');
  state.logs = { lines: Array.isArray(r?.lines) ? r.lines : [], forTarget: read.scope.target };
  renderLogs();
}

export function downloadLogs() {
  const doc = getDoc();
  const URLCtor = getURL();
  const set = getSetTimeout();
  const text = $('logs')?.textContent || '';
  const hasRealLines = Array.isArray(state.logs.lines)
    ? filteredLogLines(state.logs.lines).lines.length > 0
    : Boolean(text && !LOG_PLACEHOLDERS.has(text));
  if (!text || !hasRealLines || LOG_PLACEHOLDERS.has(text)) { notice('当前没有可下载的日志', true); return; }
  const blob = new Blob([text + '\n'], { type: 'text/plain;charset=utf-8' });
  const url = URLCtor.createObjectURL(blob), link = doc.createElement('a');
  link.href = url;
  link.download = 'mirasim-logs-' + new Date().toISOString().replace(/[:.]/g, '-') + '.log';
  doc.body.append(link);
  link.click();
  link.remove();
  set(() => URLCtor.revokeObjectURL(url), 1000);
}

export function initLogs() {
  const refilter = () => {
    if (Array.isArray(state.logs.lines) && state.logs.forTarget === state.selection.selected.target) renderLogs();
    else logs().catch(() => {});
  };
  $('load-logs')?.addEventListener('click', guarded(logs));
  $('log-filter')?.addEventListener('input', refilter);
  $('log-level')?.addEventListener('change', refilter);
  $('download-logs')?.addEventListener('click', guarded(downloadLogs));
}
