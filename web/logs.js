import { beginRead } from './state.js';
import { $, node, notice, getDoc, getURL, getSetTimeout } from './dom.js';
import { api, guarded } from './api.js';

export async function logs() {
  const doc = getDoc();
  const read = beginRead('logs');
  const r = await api('logs', { limit: 400 }, read.scope.target);
  if (!read.valid()) return;
  const filter = ($('log-filter')?.value || '').trim().toLowerCase();
  const level = ($('log-level')?.value || 'all').toLowerCase();
  const levelOf = (line) => {
    const m = /\b(ERROR|WARN|INFO|DEBUG)\b/i.exec(line);
    return m ? m[1].toUpperCase() : '';
  };
  let lines = (r.lines || []).filter((l) => !level || level === 'all' || levelOf(l) === level.toUpperCase());
  if (filter) lines = lines.filter((l) => l.toLowerCase().includes(filter));
  const pre = $('logs');
  if (!pre) return;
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

export function downloadLogs() {
  const doc = getDoc();
  const URLCtor = getURL();
  const set = getSetTimeout();
  const text = $('logs')?.textContent || '';
  if (!text || text === '正在读取…') { notice('当前没有可下载的日志', true); return; }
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
  $('load-logs')?.addEventListener('click', guarded(logs));
  $('log-filter')?.addEventListener('input', () => { logs().catch(() => {}); });
  $('log-level')?.addEventListener('change', () => { logs().catch(() => {}); });
  $('download-logs')?.addEventListener('click', downloadLogs);
}
