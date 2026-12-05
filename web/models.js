import { state, identity, sameAccount, beginRead } from './state.js';
import {
  $, node, pill, empty, renderChanged, markRefreshed, cardState, notice, ask, ms, label,
  familyName, familyOrder, getDoc, getURL, getSetTimeout,
} from './dom.js';
import { api, scoped, guarded } from './api.js';
import { sortModels, filterModels } from './filters.js';

export function renderFamilies() {
  const scope = { ...state.selection.selected };
  const box = $('families');
  if (!box) return;
  box.replaceChildren();
  const families = [...new Set(state.models.rows.map((m) => m.family))].sort((a, b) => familyOrder(a) - familyOrder(b) || a.localeCompare(b));
  for (const family of families) {
    const rows = state.models.rows.filter((m) => m.family === family);
    const on = rows.filter((m) => m.enabled).length;
    const card = node('div', '', 'family'), text = node('div');
    text.append(node('b', familyName(family)), node('span', `已启用 ${on} / ${rows.length}`, 'num'));
    const enable = on < rows.length;
    const button = node('button', enable ? '全部启用' : '全部停用', enable ? 'secondary small' : 'quiet small family-stop');
    button.type = 'button';
    button.addEventListener('click', guarded(async () => {
      if (!await ask({
        title: `${enable ? '启用' : '停用'} ${familyName(family)} 系列的全部模型？`,
        message: '保存后立即作用于桥接器 /v1/models；桥接器默认不再自动改写 sub2 的模型映射。',
        confirmLabel: enable ? '启用' : '停用',
        tone: enable ? 'default' : 'danger',
      })) return;
      const r = await api('models/family', scoped({ family, enabled: enable }, scope), scope.target);
      notice(`已${enable ? '启用' : '停用'} ${r.changed} 个 ${familyName(family)} 模型（已生效于桥接器；如需同步请到 sub2api 手动刷新模型列表）。`);
      if (sameAccount(scope)) await models();
    }));
    card.append(text, button);
    box.append(card);
  }
  if ($('family-card')) $('family-card').hidden = !box.children.length;
}

export function renderModels(scope = { ...state.selection.selected }) {
  const doc = getDoc();
  if (!sameAccount(scope) || state.models.forAccount !== identity(scope)) return;
  for (const m of state.models.rows) {
    const rowKey = identity(scope) + '|' + m.id;
    let tr = state.models.nodes.get(rowKey);
    if (!tr) { tr = doc.createElement('tr'); state.models.nodes.set(rowKey, tr); }
    const testState = state.models.testResults.get(rowKey);
    renderChanged(tr, [m, testState], () => {
      tr.className = m.enabled ? '' : 'off';
      tr.replaceChildren();
      const idCell = node('td', m.id, 'model-id');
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
      const fam = node('td');
      fam.append(node('span', familyName(m.family), 'chip'));
      tr.append(fam);
      const st = node('td');
      st.append(m.enabled ? pill('已启用', 'ok') : m.blocked ? pill('已屏蔽', 'bad') : m.filtered ? pill('未放行', '') : pill('已停用'));
      tr.append(st);
      const lat = node('td', '', 'lat-cell');
      if (m.latency) lat.append(node('b', ms(m.latency.total_p50_ms), 'num'), node('div', '首字节 ' + ms(m.latency.ttfb_p50_ms) + ' · ' + m.latency.count + ' 次', 'hint num lat-sub'));
      else lat.append(node('span', '尚无样本', 'hint'));
      if (testState) {
        const status = testState.pending ? '测试中…' : testState.result?.ok ? '测试通过' : '测试未通过';
        lat.append(node('div', status, 'test-result ' + (testState.pending ? '' : testState.result?.ok ? 'ok-text' : 'warn-text')));
        if (!testState.pending) {
          const detail = testState.error
            || (testState.result
              ? `${testState.result.message} · HTTP ${testState.result.status} · ${ms(testState.result.elapsed_ms)}`
              : '测试未通过');
          lat.append(node('span', detail, 'hint num'));
        }
      }
      tr.append(lat, node('td', m.note, 'note'));
      const actions = node('td', '', 'actions');
      const copy = node('button', '复制 ID', 'quiet small');
      copy.type = 'button';
      copy.addEventListener('click', guarded(async () => {
        try { await navigator.clipboard.writeText(m.id); notice('模型 ID 已复制'); }
        catch { notice(`无法自动复制，模型 ID：${m.id}`, true); }
      }));
      if (m.enabled) {
        const button = node('button', testState?.pending ? '测试中…' : '测试', 'secondary small');
        button.type = 'button';
        button.disabled = Boolean(testState?.pending);
        button.addEventListener('click', guarded(async () => {
          if (!await ask({ title: '测试 ' + m.id + '？', message: '会发送真实请求并消耗额度。', confirmLabel: '发送测试' })) return;
          await runModelTest(scope, m.id);
        }));
        actions.append(button);
      }
      if (!m.blocked && !m.filtered) {
        const toggle = node('button', m.enabled ? '停用' : '启用', m.enabled ? 'quiet small' : 'secondary small');
        toggle.type = 'button';
        toggle.addEventListener('click', guarded(async () => {
          await api('model', scoped({ id: m.id, enabled: !m.enabled }, scope), scope.target);
          notice('配置已保存并立即生效于桥接器；桥接器不再自动改写 sub2 的模型列表。');
          if (sameAccount(scope)) await models();
        }));
        actions.append(toggle);
      }
      actions.append(copy);
      tr.append(actions);
    });
  }
  const families = [...new Set(state.models.rows.map((m) => m.family || 'other'))];
  renderChanged('model-family', families, (box) => {
    const before = box.value, all = node('option', '全部系列');
    all.value = 'all';
    box.replaceChildren(all, ...families.map((f) => { const o = node('option', familyName(f)); o.value = f; return o; }));
    box.value = families.includes(before) ? before : 'all';
  });
  const filtered = sortModels(
    filterModels(state.models.rows, $('model-search')?.value || '', $('model-filter')?.value || 'all', $('model-family')?.value || 'all', scope),
    $('model-sort')?.value || 'default'
  );
  renderChanged('models', [identity(scope), filtered.map((m) => m.id)], (box) => {
    const rows = filtered.map((m) => state.models.nodes.get(identity(scope) + '|' + m.id));
    if (rows.length) box.replaceChildren(...rows);
    else {
      const tr = doc.createElement('tr'), td = node('td');
      td.colSpan = 6;
      td.append(empty(state.models.rows.length ? '没有匹配的模型，可清除搜索或切换筛选条件。' : '上游目录为空'));
      tr.append(td);
      box.replaceChildren(tr);
    }
  });
  const on = state.models.rows.filter((m) => m.enabled).length;
  const withdrawn = state.models.rows.filter((m) => m.withdrawn).length;
  const notServed = state.models.rows.filter((m) => !m.withdrawn && m.served === false).length;
  const source = state.models.rows.find((m) => m.source)?.source;
  renderChanged('model-summary', [on, state.models.rows.length, families.length, filtered.length, withdrawn, notServed, source], (box) => box.replaceChildren(
    pill('已启用 ' + on, 'ok'),
    pill(`显示 ${filtered.length} / ${state.models.rows.length}`),
    pill(families.length + ' 个系列', 'info'),
    ...(withdrawn ? [pill(`已下架 ${withdrawn}`, 'bad')] : []),
    ...(notServed ? [pill(`未路由 ${notServed}`, 'warn')] : []),
    ...(source === 'roster' ? [pill('读取自 roster', 'warn')] : source === 'space' ? [pill('读取自空间网关', 'info')] : [])
  ));
  renderChanged('families', [identity(scope), state.models.rows.map((m) => [m.id, m.family, m.enabled])], () => renderFamilies());
  const liveRows = new Set(state.models.rows.map((m) => identity(scope) + '|' + m.id));
  for (const [id] of state.models.nodes) if (!liveRows.has(id)) state.models.nodes.delete(id);
}

export async function runModelTest(scope, id) {
  const rowKey = identity(scope) + '|' + id;
  if (state.models.testResults.get(rowKey)?.pending) return;
  state.models.testResults.set(rowKey, { pending: true });
  renderModels(scope);
  try {
    const result = await api('test', scoped({ id }, scope), scope.target);
    state.models.testResults.set(rowKey, { result, at: Date.now() });
  } catch (err) {
    state.models.testResults.set(rowKey, { error: err.message, at: Date.now() });
  }
  if (state.models.testResults.size > 200) {
    for (const [key, value] of state.models.testResults) {
      if (!value.pending && key !== rowKey) { state.models.testResults.delete(key); break; }
    }
  }
  renderModels(scope);
}

export async function models() {
  const read = beginRead('models');
  let rows;
  try {
    rows = await api('models', scoped({}, read.scope), read.scope.target);
  } catch (err) {
    if (read.valid()) {
      cardState($('models')?.closest?.('.card') || $('models'), 'error', {
        message: `模型目录读取失败：${err.message}`,
        retry: models,
        guardedFn: guarded,
      });
    }
    throw err;
  }
  if (!read.valid()) return;
  cardState($('models')?.closest?.('.card') || $('models'), '');
  state.models.rows = rows;
  state.models.forAccount = identity(read.scope);
  state.models.updatedAt = Date.now();
  state.models.rows.sort((a, b) => familyOrder(a.family) - familyOrder(b.family) || (a.family || '').localeCompare(b.family || '') || a.id.localeCompare(b.id));
  renderModels(read.scope);
  markRefreshed();
}

export function initModels() {
  const doc = getDoc();
  const URLCtor = getURL();
  const set = getSetTimeout();

  $('load-models')?.addEventListener('click', guarded(models));
  for (const id of ['model-search', 'model-filter', 'model-family']) {
    $(id)?.addEventListener(id === 'model-search' ? 'input' : 'change', () => renderModels());
  }
  $('model-sort')?.addEventListener('change', () => renderModels());
  $('clear-model-search')?.addEventListener('click', () => {
    if ($('model-search')) $('model-search').value = '';
    if ($('model-filter')) $('model-filter').value = 'all';
    if ($('model-family')) $('model-family').value = 'all';
    renderModels();
  });
  $('export-models')?.addEventListener('click', guarded(() => {
    if (!state.models.rows.length) throw Error('请先加载模型目录');
    const scope = { ...state.selection.selected };
    const payload = {
      exported_at: new Date().toISOString(),
      account: label(scope),
      models: sortModels(state.models.rows, $('model-sort')?.value || 'default').map((m) => ({
        id: m.id,
        family: m.family,
        enabled: m.enabled,
        served: m.served,
        withdrawn: m.withdrawn,
        effort: m.effort || null,
        context_window: m.context_window || null,
        max_output: m.max_output || null,
        quota_factor: m.quota_factor ?? null,
        adaptive: m.adaptive ?? null,
        auto_compact_ratio: m.auto_compact_ratio ?? null,
        pricing: m.pricing || null,
        note: m.note || '',
      })),
    };
    const blob = new Blob([JSON.stringify(payload, null, 2) + '\n'], { type: 'application/json' });
    const url = URLCtor.createObjectURL(blob), link = doc.createElement('a');
    link.href = url;
    link.download = 'mirasim-models-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json';
    doc.body.append(link);
    link.click();
    link.remove();
    set(() => URLCtor.revokeObjectURL(url), 1000);
    notice('模型目录已导出，只含目录元数据，不含密钥和账号信息。');
  }));
}
