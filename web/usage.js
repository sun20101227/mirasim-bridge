import { state, identity, sameAccount, beginRead } from './state.js';
import {
  $, node, pill, empty, renderChanged, markRefreshed, cardState, notice, ms, formWritable, formVersion, clearFormDirty,
  clearFieldErrors, rejectField, PRICE_FIELDS, getDoc, getURL, getSetTimeout,
} from './dom.js';
import { api, scoped, guarded } from './api.js';
import { csvCell } from './filters.js';

export const tokenCount = (v) => (v == null || !Number.isFinite(Number(v)) ? '—' : Number(v).toLocaleString('zh-CN'));
export const usageMoney = (v) => (v == null || !Number.isFinite(Number(v)) ? '未估算' : Number(v) > 0 && Number(v) < 0.000001 ? '< $0.000001' : '$' + Number(v).toFixed(6));
export const USAGE_STATES = { complete: '完整', partial: '不完整', unknown: '未知' };

export function usageModelCell(row) {
  const cell = node('td', '', 'model-id');
  cell.append(node('div', row.model));
  if (row.served_model && row.served_model !== row.model) cell.append(node('span', '上游返回：' + row.served_model, 'hint'));
  return cell;
}

export function usageTable(id, rows, draw) {
  renderChanged(id, [identity(), rows], (box) => {
    if (rows.length) box.replaceChildren(...rows.map(draw));
    else {
      const tr = node('tr'), td = node('td');
      td.colSpan = 8;
      td.append(empty('所选范围暂无记录。启用此版本后的推理请求才会开始统计。'));
      tr.append(td);
      box.replaceChildren(tr);
    }
  });
}

export function fillPrice() {
  const rates = state.usage.forAccount === identity() ? state.usage.data?.prices?.[($('price-model')?.value || '').trim()] : null;
  for (const [k, id] of Object.entries(PRICE_FIELDS)) {
    if ($(id)) $(id).value = rates?.[k] ?? '';
  }
}

export function renderUsage() {
  const doc = getDoc();
  if (state.usage.forAccount !== identity() || !state.usage.data) return;
  const data = state.usage.data, t = data.total;
  if ($('usage-content')) $('usage-content').hidden = false;
  if ($('usage-requests')) $('usage-requests').textContent = tokenCount(t.requests);
  if ($('usage-success')) $('usage-success').textContent = `成功 ${tokenCount(t.ok)} · 失败 ${tokenCount(t.failed)}`;
  if ($('usage-input')) $('usage-input').textContent = t.requests && t.unknown === t.requests ? '—' : tokenCount(t.input_tokens);
  if ($('usage-output')) $('usage-output').textContent = t.requests && t.unknown === t.requests ? '—' : tokenCount(t.output_tokens);
  if ($('usage-reasoning')) $('usage-reasoning').textContent = '已报告推理 Token ' + tokenCount(t.reasoning_tokens);
  if ($('usage-cost')) $('usage-cost').textContent = usageMoney(t.priced ? t.estimated_usd : null);
  if ($('usage-priced')) $('usage-priced').textContent = `${t.priced} / ${t.requests} 次已估算 · 仅 Token`;
  const hints = [];
  if (data.daily?.length) hints.push(`${data.daily[0].day} 至 ${data.daily.at(-1).day}（UTC）`);
  hints.push('读取于 ' + new Date(data.generated_at).toLocaleTimeString());
  if (!data.persistent) hints.push('仅内存记录，重启会清空');
  if (data.models_truncated) hints.push('模型汇总仅展示消耗最高的 1024 行，总计仍包含全部有效记录');
  if (data.storage_error || data.dropped || data.invalid_lines) {
    hints.push(`统计不完整：存储异常或容量受限，本次进程漏记 ${data.dropped} 条，损坏/超限记录 ${data.invalid_lines} 条`);
  }
  if ($('usage-state')) $('usage-state').textContent = hints.join(' · ');
  renderChanged('usage-coverage', t, (box) => {
    box.replaceChildren();
    for (const [name, value] of [
      ['缓存读取', tokenCount(t.cache_read_tokens)],
      ['缓存写入', tokenCount(t.cache_write_tokens)],
      ['缓存读取占已知输入', t.input_tokens ? (t.cache_read_tokens / t.input_tokens * 100).toFixed(1) + '%' : '—'],
      ['用量完整 / 不完整 / 未知', `${t.complete} / ${t.partial} / ${t.unknown}`],
      ['上游尝试次数（含自动重试）', tokenCount(t.attempts)],
    ]) {
      const row = node('div', '', 'usage-metric');
      row.append(node('span', name), node('b', value, 'num'));
      box.append(row);
    }
  });
  renderChanged('usage-trend', data.daily, (box) => {
    if (!data.daily?.length) {
      box.replaceChildren(empty('所选范围暂无每日数据'));
      return;
    }
    const max = Math.max(1, ...data.daily.map((d) => d.input_tokens + d.output_tokens));
    box.replaceChildren(...data.daily.slice().reverse().map((d) => {
      const row = node('div', '', 'usage-day'), meter = doc.createElement('meter');
      const total = d.input_tokens + d.output_tokens;
      meter.min = 0;
      meter.max = max;
      meter.value = total;
      meter.setAttribute('aria-label', d.day + ' 已知 Token ' + total);
      row.title = `${d.day} · ${d.requests} 次 · 输入 ${d.input_tokens} / 输出 ${d.output_tokens} · 未知 ${d.unknown} 次`;
      row.append(node('time', d.day.slice(5), 'num'), meter, node('span', tokenCount(total), 'num'));
      return row;
    }));
  });
  usageTable('usage-models', data.models, (r) => {
    const row = node('tr');
    row.append(
      usageModelCell(r),
      node('td', r.protocol),
      node('td', `${r.requests} / ${r.failed}`, 'num'),
      node('td', r.unknown === r.requests ? '—' : tokenCount(r.input_tokens), 'num'),
      node('td', r.unknown === r.requests ? '—' : tokenCount(r.output_tokens), 'num'),
      node('td', `${tokenCount(r.cache_read_tokens)} / ${tokenCount(r.cache_write_tokens)}`, 'num'),
      node('td', `${r.complete} / ${r.requests}`, 'num'),
      node('td', usageMoney(r.priced ? r.estimated_usd : null) + ` (${r.priced}/${r.requests})`, 'num')
    );
    return row;
  });
  usageTable('usage-recent', data.recent, (r) => {
    const row = node('tr'), status = node('td');
    status.append(pill(r.ok ? '成功' : '失败', r.ok ? 'ok' : 'bad'));
    status.append(node('div', (r.status ? 'HTTP ' + r.status : '') + (r.attempts > 1 ? ` · 尝试 ${r.attempts} 次` : ''), 'hint num'));
    row.append(
      node('td', new Date(r.at).toLocaleString(), 'num'),
      usageModelCell(r),
      status,
      node('td', `${tokenCount(r.input_tokens)} / ${tokenCount(r.output_tokens)}`, 'num'),
      node('td', `${tokenCount(r.cache_read_tokens)} / ${tokenCount(r.cache_write_tokens)}`, 'num'),
      node('td', ms(r.elapsed_ms), 'num'),
      node('td', USAGE_STATES[r.usage_state] || r.usage_state || '—'),
      node('td', usageMoney(r.estimated_usd), 'num')
    );
    return row;
  });
  const modelOptions = [...new Set([...data.model_options, data.model].filter(Boolean))];
  renderChanged('usage-model', modelOptions, (box) => {
    const keep = data.model || '', all = node('option', '全部模型');
    all.value = '';
    box.replaceChildren(all, ...modelOptions.map((id) => { const o = node('option', id); o.value = id; return o; }));
    box.value = keep;
  });
  const pricedModels = [...new Set([...data.model_options, ...Object.keys(data.prices)])];
  renderChanged('price-model-options', pricedModels, (box) => box.replaceChildren(...pricedModels.map((id) => {
    const o = node('option');
    o.value = id;
    return o;
  })));
  if (formWritable('pricing-form')) fillPrice();
}

export async function usagePage() {
  const read = beginRead('usage');
  const days = Number($('usage-days')?.value || 7);
  const model = $('usage-model')?.value || '';
  try {
    const data = await api('usage', scoped({ days, model }, read.scope), read.scope.target);
    if (!read.valid() || days !== Number($('usage-days')?.value || 7) || model !== ($('usage-model')?.value || '')) return;
    cardState($('usage-content'), '');
    cardState($('usage-state')?.closest?.('.card'), '');
    state.usage.data = data;
    state.usage.forAccount = identity(read.scope);
    renderUsage();
    markRefreshed();
  } catch (err) {
    if (read.valid()) {
      const hasSnapshot = state.usage.forAccount === identity();
      if ($('usage-state')) {
        $('usage-state').textContent = '用量读取失败，稍后自动重试' + (hasSnapshot ? '；下方保留上次快照。' : '。');
      }
      if (hasSnapshot) {
        cardState($('usage-state')?.closest?.('.card'), '');
        cardState($('usage-content'), 'stale', {
          message: '下面显示的是上一次成功读取的快照。',
          retry: usagePage,
          guardedFn: guarded,
        });
      } else {
        cardState($('usage-content'), '');
        cardState($('usage-state')?.closest?.('.card') || $('usage-content'), 'error', {
          message: `用量读取失败：${err.message}`,
          retry: usagePage,
          guardedFn: guarded,
        });
      }
    }
    throw err;
  }
}

export function usageCsv(recent = false) {
  if (!state.usage.data || state.usage.forAccount !== identity()) throw Error('请先读取当前账号的用量');
  const columns = recent
    ? ['at', 'model', 'served_model', 'protocol', 'ok', 'status', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'reasoning_tokens', 'usage_state', 'elapsed_ms', 'attempts', 'estimated_usd']
    : ['model', 'served_model', 'protocol', 'requests', 'failed', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'reasoning_tokens', 'complete', 'partial', 'unknown', 'priced', 'estimated_usd'];
  const rows = recent ? state.usage.data.recent : state.usage.data.models;
  return '\uFEFF' + [columns.join(','), ...rows.map((row) => columns.map((k) => csvCell(k === 'estimated_usd' && !recent && !row.priced ? null : row[k])).join(','))].join('\r\n') + '\r\n';
}

export function downloadUsage(recent) {
  const doc = getDoc();
  const URLCtor = getURL();
  const set = getSetTimeout();
  const url = URLCtor.createObjectURL(new Blob([usageCsv(recent)], { type: 'text/csv;charset=utf-8' }));
  const link = doc.createElement('a');
  link.href = url;
  link.download = `mirasim-usage-${recent ? 'recent' : 'models'}-${new Date().toISOString().slice(0, 10)}.csv`;
  doc.body.append(link);
  link.click();
  link.remove();
  set(() => URLCtor.revokeObjectURL(url), 1000);
}

export function initUsage() {
  for (const id of ['usage-days', 'usage-model']) {
    $(id)?.addEventListener('change', guarded(async () => {
      state.usage.data = null;
      state.usage.forAccount = '';
      if ($('usage-content')) $('usage-content').hidden = true;
      if ($('usage-state')) $('usage-state').textContent = '正在读取所选范围…';
      await usagePage();
    }));
  }
  $('price-model')?.addEventListener('change', fillPrice);
  $('pricing-form')?.addEventListener('submit', guarded(async () => {
    clearFieldErrors();
    const scope = { ...state.selection.selected };
    const rev = formVersion('pricing-form');
    const model = ($('price-model')?.value || '').trim();
    if (!model) throw rejectField('price-model', '请选择或输入目标模型 ID');
    const rates = {};
    for (const [k, id] of Object.entries(PRICE_FIELDS)) {
      const raw = String($(id)?.value ?? '').trim();
      if (raw === '') {
        rates[k] = null;
      } else {
        const val = Number(raw);
        if (!Number.isFinite(val) || val < 0 || val > 1000000) {
          throw rejectField(id, '请输入 0 到 1000000 之间的有效数字');
        }
        rates[k] = val;
      }
    }
    await api('usage/pricing', scoped({ model, rates }, scope), scope.target);
    if (!sameAccount(scope)) return;
    clearFormDirty('pricing-form', rev);
    notice('模型单价已保存，仅用于后续请求的费用估算。');
    await usagePage();
  }));
  $('export-usage')?.addEventListener('click', guarded(() => downloadUsage(false)));
  $('export-usage-recent')?.addEventListener('click', guarded(() => downloadUsage(true)));
}
