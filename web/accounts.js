import { state, identity, sameAccount, beginRead, invalidateRead } from './state.js';
import {
  $, node, pill, empty, renderChanged, notice, ask, undoable, ms, relative, label,
  clearFieldErrors, clearDialogErrors, rejectField,
  formWritable, formVersion, clearFormDirty, familyName, SCHED, getDoc, getCrypto, getURL, getEventCtor, getSetTimeout, getClearTimeout,
} from './dom.js';
import { api, scoped, guarded, groups, fillGroups, sub2SyncNote } from './api.js';
import { pickedRows, runBatch } from './overview.js';

export const KEEPER_REASONS = {
  disabled: '已关闭',
  checking: '正在检查窗口',
  waiting_for_window: '等待窗口到期或空闲证据',
  window_due: '窗口需要启动',
  quota_unknown: '额度信息未知或已过期',
  quota_exhausted: '额度暂不可用',
  unmetered: '账号不计量，无需启动窗口',
  account_restricted: '上游限制中，已跳过',
  daily_cap: '已达到滚动 24 小时次数上限',
  minimum_interval: '等待最小请求间隔',
  account_busy_or_paused: '账号忙碌或已暂停',
  membership_unavailable: '会员未知或已到期，已跳过',
  another_worker: '另一任务正在处理',
  model_unavailable: '所选模型当前不可用',
  stale_lock: '存在中断任务的锁，已停止发送；请确认旧任务停止后恢复',
  duplicate_identity: '同一 Mira 身份配置了重复任务，已暂停发送',
  accepted: '请求成功，等待窗口确认',
  confirmed: '复查确认窗口已在计时',
  unverified: '尚未确认窗口，等待完整周期后再检查',
  ambiguous: '请求结果不确定，暂不重发',
  failed: '请求失败，等待退避',
  dispatched: '发送记录已保存',
  state_unreadable: '状态文件不可读，已停止发送；请恢复记录',
  state_or_probe_error: '状态存储或预检失败，本轮已停止',
};

function safeHttpsUrl(raw) {
  const URLCtor = getURL();
  let u;
  try { u = new URLCtor(raw); } catch { throw Error('授权地址无效'); }
  if (u.protocol !== 'https:') throw Error('授权地址不是 HTTPS');
  return u.href;
}

function clearOAuthLink(id) {
  const link = $(id);
  if (!link) return;
  link.hidden = true;
  if (typeof link.removeAttribute === 'function') link.removeAttribute('href');
  else link.href = '';
}

export function hideAccess() {
  const clear = getClearTimeout();
  clear(state.connection.accessHideTimer);
  invalidateRead('access');
  state.connection.accessFor = '';
  if ($('access-key')) { $('access-key').value = ''; $('access-key').type = 'password'; }
  if ($('access-base')) $('access-base').value = '';
  if ($('access-info')) $('access-info').hidden = true;
}

export async function revealAccess() {
  const set = getSetTimeout();
  const read = beginRead('access');
  const id = identity(read.scope);
  const r = await api('account/access', scoped({ reveal: true }, read.scope), read.scope.target);
  if (!sameAccount(read.scope)) throw Error('当前账号已切换，请重新查看密钥');
  if (!read.valid() || getDoc()?.hidden) return null;
  hideAccess();
  state.connection.accessFor = id;
  if ($('access-info')) $('access-info').hidden = false;
  if ($('access-base')) $('access-base').value = r.base_url;
  if ($('access-key')) { $('access-key').value = r.api_key; $('access-key').type = 'text'; }
  state.connection.accessHideTimer = set(hideAccess, 60000);
  return r.api_key;
}

export function renderConnection() {
  const id = identity(), box = $('connection-check');
  const r = state.connection.results.get(id);
  const pending = state.connection.busy.has(id);
  const error = state.connection.errors.get(id);
  renderChanged(box, [id, r, pending, error], () => {
    box.replaceChildren();
    if (pending) {
      if (box.dataset) box.dataset.tone = 'info';
      box.append(node('strong', '正在检测，结果将自动更新…'));
      return;
    }
    if (error) {
      if (box.dataset) box.dataset.tone = 'bad';
      box.append(node('strong', '检测暂未完成'), node('span', error));
      return;
    }
    if (!r) {
      box.append(node('strong', '尚未检测'));
      if (box.dataset) delete box.dataset.tone;
      return;
    }
    const complete = r.bridge.ok && r.sub2api.ok === true;
    if (box.dataset) box.dataset.tone = !r.ok ? 'bad' : complete ? 'ok' : 'warn';
    box.append(
      node('strong', !r.ok ? '连接检测未通过' : complete ? '两段连接均通过' : '桥接器已连通，sub2 尚未检测'),
      node('span', r.bridge.message + (r.bridge.model_count != null ? ` · ${r.bridge.model_count} 个模型` : '') + ` · ${ms(r.bridge.elapsed_ms)}`),
      node('span', r.sub2api.message),
      node('span', '检测于 ' + new Date(r.checked_at).toLocaleTimeString())
    );
  });
}

export async function checkConnection(target, account) {
  const scope = { target, account }, id = identity(scope);
  if (state.connection.flights.has(id)) return state.connection.flights.get(id);
  if (sameAccount(scope)) beginRead('connection-status', scope);
  state.connection.busy.add(id);
  state.connection.errors.delete(id);
  if (sameAccount(scope)) renderConnection();
  state.hooks.schedulePoll?.(2000);
  const task = (async () => {
    try {
      const r = await api('account/check', { account }, target);
      state.connection.results.set(id, r);
      return r;
    } catch (err) {
      state.connection.errors.set(id, err.message);
      throw err;
    } finally {
      state.connection.busy.delete(id);
      state.connection.flights.delete(id);
      if (sameAccount(scope)) renderConnection();
    }
  })();
  state.connection.flights.set(id, task);
  return task;
}

export async function connectionStatus() {
  const read = beginRead('connection-status'), id = identity(read.scope);
  if (state.connection.flights.has(id)) { renderConnection(); return; }
  const data = await api('account/check/status', scoped({}, read.scope), read.scope.target);
  if (!read.valid() || state.connection.flights.has(id)) return;
  if (data.result) { state.connection.results.set(id, data.result); state.connection.errors.delete(id); }
  if (data.running) state.connection.busy.add(id); else state.connection.busy.delete(id);
  renderConnection();
}

export function membershipLabel(m) {
  if (!m?.available || m.stale) return ['账号方案待查询', ''];
  const expiry = Date.parse(m.expires_at);
  return !Number.isFinite(expiry)
    ? [`${m.plan} · 未提供到期时间（按额度计费）`, '']
    : expiry <= Date.now()
      ? [`${m.plan} · 已到期`, 'bad']
      : [`${m.plan} · ${relative(expiry)}到期`, expiry - Date.now() < 3 * 86400000 ? 'warn' : 'ok'];
}

export function renderMembership(m) {
  const [text, tone] = membershipLabel(m), box = $('membership');
  renderChanged(box, [identity(), m, text], () => {
    box.replaceChildren(node('strong', text));
    if (box.dataset) {
      if (tone) box.dataset.tone = tone;
      else delete box.dataset.tone;
    }
    if (m?.expires_at) box.append(node('span', `历史到期字段：${new Date(m.expires_at).toLocaleString()}${m.stale ? '（历史值）' : ''}`));
    else if (m?.available && !m.stale) box.append(node('span', 'Mirasim 已按个人额度 / 空间额度扣费，无固定到期时间属正常情况。'));
    if (m?.observed_at) box.append(node('span', `查询于 ${new Date(m.observed_at).toLocaleString()}`));
  });
}

export function renderGptRequest(data) {
  renderChanged('gpt-request', [identity(), data], (box) => {
    box.replaceChildren();
    if (!data) { box.append(node('strong', '尚无 GPT 请求记录')); return; }
    const sources = {
      client: '客户端指定',
      history: '由历史中的 configuration_update 控制',
      account_default: '账号默认',
      upstream_default: '上游默认',
      messages: 'Messages 协议',
    };
    box.append(
      node('strong', `${data.protocol} · ${data.ok ? '完成' : '失败/中断'}`),
      node('span', `请求 ${data.requested} → 上游报告 ${data.served || '未知'}`),
      node('span', `发送推理档 ${data.sent_effort || '未设置'}（${sources[data.effort_source] || '未知来源'}）· 上游报告 ${data.reported_effort || '未提供'}`),
      node('span', `历史条目 ${data.input_items} · 输出上限 ${data.max_output_tokens ?? '未设置'} · 推理 Token ${data.reasoning_tokens ?? '未提供'}`),
      node('span', `上下文压缩 ${data.context_management ? '已透传' : '未设置'} · previous_response_id ${data.previous_response ? '已透传' : '未设置'} · ${new Date(data.at).toLocaleString()}`)
    );
    if (data.protocol === 'messages') box.append(node('span', '当前经过 Messages 协议；Codex 请检查 sub2 分组和专用账号接法。'));
  });
}

export async function keeperCard() {
  const read = beginRead('keeper'), id = identity(read.scope);
  const data = await api('window-keeper', scoped({}, read.scope), read.scope.target);
  if (!read.valid()) return;
  if (data.running) state.keeper.running.add(id); else state.keeper.running.delete(id);
  const box = $('keeper-status');
  const drawStatus = (modelLoadFailed = false) => {
    renderChanged(box, [id, data, modelLoadFailed], () => {
      box.replaceChildren(node('strong', data.running ? '正在检查，结果将自动更新…' : KEEPER_REASONS[data.reason] || data.reason));
      box.append(node('span', `近 24 小时已发送 ${data.sent_last_24h || 0} / ${data.max_per_day || 6} 次`));
      if (modelLoadFailed) box.append(node('span', '模型目录暂不可用，保留当前选择；可稍后刷新。'));
      if (box.dataset) {
        const tone = ['state_unreadable', 'state_or_probe_error', 'failed'].includes(data.reason) ? 'bad' : data.reason === 'confirmed' ? 'ok' : '';
        if (tone) box.dataset.tone = tone;
        else delete box.dataset.tone;
      }
    });
  };
  drawStatus(false);
  if ($('check-keeper')) {
    $('check-keeper').disabled = !data.enabled || Boolean(data.running);
    if ($('check-keeper').dataset) $('check-keeper').dataset.policyDisabled = String(!data.enabled);
  }
  if (formWritable('keeper-form', read.scope)) {
    if (state.keeper.modelsFor !== id) {
      let options;
      let loaded = false;
      try {
        options = await api('models', scoped({}, read.scope), read.scope.target);
        loaded = true;
      } catch {
        options = data.model ? [{ id: data.model }] : [];
        if (read.valid()) drawStatus(true);
      }
      if (!read.valid()) return;
      if (formWritable('keeper-form', read.scope)) {
        const placeholder = node('option', '请选择模型…');
        placeholder.value = '';
        if ($('keeper-model')) {
          $('keeper-model').replaceChildren(
            placeholder,
            ...(Array.isArray(options) ? options : []).filter((m) => m.enabled || m.id === data.model).map((m) => { const o = node('option', m.id); o.value = m.id; return o; })
          );
        }
        if (loaded) state.keeper.modelsFor = id;
      }
    }
    if (!read.valid()) return;
    if (formWritable('keeper-form', read.scope)) {
      if ($('keeper-enabled')) $('keeper-enabled').checked = data.enabled;
      if ($('keeper-cap')) $('keeper-cap').value = data.max_per_day || 6;
      if ($('keeper-5h')) $('keeper-5h').checked = data.windows?.includes('5h');
      if ($('keeper-7d')) $('keeper-7d').checked = data.windows?.includes('7d');
      if ($('keeper-model')) $('keeper-model').value = data.model || '';
    }
  }
  if (!read.valid()) return;
  renderChanged('keeper-history', [id, data.attempts], (histBox) => histBox.replaceChildren(...(data.attempts || []).map((a) => {
    const line = node('div', '', 'event');
    line.append(
      node('time', new Date(a.at).toLocaleString()),
      node('div', `${a.model} · ${(a.windows || []).join(' / ')}`),
      pill(KEEPER_REASONS[a.outcome] || a.outcome, a.outcome === 'confirmed' ? 'ok' : 'warn')
    );
    return line;
  })));
}

export function renderReauth(reauth) {
  const box = $('reauth-state');
  if (!box) return;
  box.replaceChildren();
  if (!reauth) {
    if (box.dataset) delete box.dataset.tone;
    box.append(node('strong', '尚未检查'), node('span', '打开账号页时会读取一次当前账号的登录状态。'));
    if ($('reauth-actions')) $('reauth-actions').hidden = true;
    return;
  }
  if (reauth.needs_reauth) {
    if (box.dataset) box.dataset.tone = 'bad';
    box.append(
      node('strong', '登录已失效，需要重新登录'),
      node('span', `上游拒绝刷新凭证（${reauth.reason || '原因未提供'}）${reauth.since ? ' · ' + relative(Date.parse(reauth.since)) : ''}。这一状态不会自行恢复。`)
    );
  } else {
    if (box.dataset) box.dataset.tone = 'ok';
    box.append(
      node('strong', '登录状态正常'),
      node('span', reauth.credential_saved === false ? '但凭证文件缺失，建议重新登录或导入。' : '刷新凭证仍可用；额度不足或限流不属于登录失效。')
    );
  }
  if ($('reauth-actions')) $('reauth-actions').hidden = !reauth.needs_reauth && !state.login.reauthSession;
}

export function resetReauth() {
  state.login.reauthSession = null;
  state.login.reauthFor = '';
  invalidateRead('reauth');
  invalidateRead('reauth-start');
  clearOAuthLink('reauth-link');
  if ($('reauth-code')) {
    $('reauth-code').value = '';
    $('reauth-code').type = 'password';
  }
  if ($('reauth-box')) $('reauth-box').hidden = true;
  if ($('reauth-cancel')) $('reauth-cancel').hidden = true;
  reauthMessage('');
  renderReauth(null);
}

export async function reauthState() {
  const read = beginRead('reauth');
  try {
    const res = await api('reauth', scoped({}, read.scope), read.scope.target);
    if (!read.valid()) return null;
    state.login.reauthFor = identity(read.scope);
    renderReauth(res);
    return res;
  } catch (err) {
    if (read.valid()) {
      state.login.reauthFor = identity(read.scope);
      const box = $('reauth-state');
      if (box) {
        if (box.dataset) box.dataset.tone = 'warn';
        box.replaceChildren(node('strong', '无法读取登录状态'), node('span', err.message));
      }
    }
    return null;
  }
}

export function reauthMessage(text) {
  const el = $('reauth-message');
  if (el) el.textContent = text || '';
}

export async function startReauth() {
  const read = beginRead('reauth-start');
  const scope = read.scope;
  const profile = scope.account;
  reauthMessage('正在发起授权…');
  const r = await api('login/start', { profile, provider: 'google', renew: true }, scope.target);
  if (!read.valid()) return;
  let safeUrl = '';
  if (r.url) {
    try { safeUrl = safeHttpsUrl(r.url); }
    catch (err) {
      if (r.id) api('login/cancel', { id: r.id }, scope.target).catch(() => {});
      throw err;
    }
  }
  state.login.reauthSession = { id: r.id, target: scope.target, profile, provider: r.provider, expires_at: r.expires_at };
  if ($('reauth-box')) $('reauth-box').hidden = false;
  if ($('reauth-actions')) $('reauth-actions').hidden = false;
  if ($('reauth-cancel')) $('reauth-cancel').hidden = false;
  const link = $('reauth-link');
  if (link) {
    if (safeUrl) { link.href = safeUrl; link.hidden = false; }
    else clearOAuthLink('reauth-link');
  }
  if ($('reauth-code')) {
    $('reauth-code').value = '';
    $('reauth-code').type = 'password';
  }
  if ($('reauth-prompt')?.firstChild) {
    $('reauth-prompt').firstChild.textContent = r.provider === 'email' ? '把邮件里的验证码填到这里' : '把授权后跳转的完整地址粘贴到这里';
  }
  reauthMessage('等待授权回调，请在同一次登录里完成。');
  state.hooks.schedulePoll?.(2000);
}

export async function finishReauth(r, session = state.login.reauthSession) {
  if (session && state.login.reauthSession !== session) return;
  state.login.reauthSession = null;
  clearOAuthLink('reauth-link');
  if ($('reauth-code')) {
    $('reauth-code').value = '';
    $('reauth-code').type = 'password';
  }
  if ($('reauth-box')) $('reauth-box').hidden = true;
  if ($('reauth-cancel')) $('reauth-cancel').hidden = true;
  reauthMessage('');
  const who = session ? { target: session.target, account: session.profile } : state.selection.selected;
  notice(r.saved ? `${label(who)} 已重新登录，新凭证已生效，无需重启。` : '重新登录未完成。');
  await state.hooks.refresh?.();
}

export async function queryReauth() {
  const session = state.login.reauthSession;
  if (!session) return;
  if (session.expires_at && Date.parse(session.expires_at) <= Date.now()) {
    state.login.reauthSession = null;
    clearOAuthLink('reauth-link');
    if ($('reauth-code')) $('reauth-code').value = '';
    if ($('reauth-cancel')) $('reauth-cancel').hidden = true;
    reauthMessage('本次重新登录已过期，旧凭证未被修改。请重新发起。');
    return;
  }
  const r = await api('login/status', { id: session.id }, session.target).catch((e) => ({ stage: 'error', message: e.message }));
  if (state.login.reauthSession !== session) return;
  if (r.stage === 'saved') return finishReauth(r, session);
  if (r.stage === 'failed') {
    state.login.reauthSession = null;
    clearOAuthLink('reauth-link');
    if ($('reauth-code')) $('reauth-code').value = '';
    if ($('reauth-cancel')) $('reauth-cancel').hidden = true;
    reauthMessage('重新登录未完成，旧凭证未被修改。可重新发起。');
    return;
  }
  if (r.stage === 'error') {
    reauthMessage(`查询失败：${r.message}`);
    return;
  }
  reauthMessage(r.stage === 'waiting' ? '等待授权回调。' : '正在校验并保存新凭证…');
}

export async function codexCard() {
  const read = beginRead('codex');
  let cx;
  try { cx = await api('codex', scoped({}, read.scope), read.scope.target); }
  catch {
    if (read.valid() && $('codex-card')) $('codex-card').hidden = true;
    return;
  }
  if (!read.valid()) return;
  if ($('codex-card')) $('codex-card').hidden = false;
  const st = cx.sub2api_codex || {};
  const pillEl = $('codex-state');
  if (pillEl) {
    pillEl.hidden = false;
    const [text, tone] = !cx.enabled ? ['未启用', ''] : st.managed ? [SCHED[st.schedulable]?.[0] || '等待确认', st.schedulable === 'on' ? 'ok' : 'warn'] : ['已启用 · 等待注册', 'warn'];
    pillEl.className = 'pill' + (tone ? ' ' + tone : '');
    pillEl.textContent = `${text}${cx.enabled ? ' · ' + cx.account_name : ''}`;
  }
  if (formWritable('codex-form', read.scope)) {
    try { await groups(); } catch { /* 无管理连接时只保留手动输入 */ }
    if (!read.valid() || !formWritable('codex-form', read.scope)) return;
    if ($('codex-enabled')) $('codex-enabled').checked = cx.enabled;
    if ($('codex-name')) $('codex-name').value = cx.custom_name || '';
    renderChanged('codex-group', [identity(read.scope), state.groups.cache, cx.group_ids, $('codex-group')?.value], () => {
      fillGroups($('codex-group'), ['openai', 'composite'], cx.group_ids?.[0], '选择分组…');
    });
  }
}

export async function profiles() {
  const read = beginRead('profiles'), rows = await api('profiles', {}, 'main');
  if (!read.valid()) return;
  const containers = new Set(state.fleet.rows.filter((r) => r.account === 'main' && r.target !== 'main').map((r) => r.target));
  const hostingSupported = state.fleet.rows.some((r) => r.target === 'main' && r.hosting);
  renderChanged('profiles', [rows, [...containers], hostingSupported], () => {
    const box = $('profiles');
    if (!box) return;
    box.replaceChildren();
    if (!rows.length) box.append(empty('没有了。点右上角“添加账号”登录一个新账号。'));
    for (const p of rows) {
      const row = node('div', '', 'profile-row'), name = node('div', '', 'profile-name');
      name.append(node('span', p.profile));
      const managedContainer = containers.has(p.profile);
      name.append(!p.configured ? pill('配置未完成', 'warn') : p.hosted ? pill('已托管', 'ok') : managedContainer ? pill('独立容器', 'info') : pill('凭证已保存', ''));
      row.append(name);
      const actions = node('div', '', 'row');
      if (p.configured && p.hosted) {
        const b = node('button', '移出托管', 'quiet small');
        b.type = 'button';
        b.addEventListener('click', guarded(async () => {
          if (!await ask({ title: `把 ${p.profile} 移出托管？`, message: 'sub2 账号会暂停但保留，凭证不删除。', confirmLabel: '移出托管', tone: 'danger' })) return;
          const r = await api('account/unhost', { profile: p.profile }, 'main');
          notice(r.note || '已移出托管');
          await state.hooks.refresh?.();
        }));
        actions.append(b);
      } else if (p.configured && !managedContainer) {
        if (hostingSupported) {
          const b = node('button', '托管到当前 bridge', 'secondary small');
          b.type = 'button';
          b.addEventListener('click', guarded(async () => {
            const r = await api('account/host', { profile: p.profile }, 'main');
            notice(r.registered ? `已托管并注册 sub2 账号 ${r.account_name}${r.reachable ? '' : '（反向连接待确认）'}` : '已托管，sub2 注册将在健康检查中完成');
            await state.hooks.refresh?.();
          }));
          actions.append(b);
        }
        if (state.auth.host) {
          const b = node('button', '独立容器', 'quiet small');
          b.type = 'button';
          b.addEventListener('click', guarded(async () => {
            if (!await ask({ title: `为 ${p.profile} 启动独立容器？`, message: '只有需要与主 bridge 隔离时才建议这样做。', confirmLabel: '启动容器' })) return;
            await api('attach', { profile: p.profile });
            notice('容器已启动，账号会自动注册。');
            await state.hooks.refresh?.();
          }));
          actions.append(b);
        }
      }
      row.append(actions);
      box.append(row);
    }
  });
}

export function groupChanged() {
  if ($('group-manual') && $('group-select')) $('group-manual').hidden = Boolean($('group-select').value);
}

export function clearImport() {
  state.login.credentialReadVersion++;
  state.login.importedCredential = null;
  state.login.importRequest = null;
  if ($('credential-file')) $('credential-file').value = '';
  if ($('import-status')) $('import-status').textContent = '';
}

export function portableUpload(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data) || (data.type !== undefined && data.type !== 'mirasim')) {
    throw Error('只支持 Mirasim 凭证 JSON 对象');
  }
  const flat = data.type === 'mirasim' || Object.hasOwn(data, 'access_token') || Object.hasOwn(data, 'device_private_key');
  const credential = flat
    ? { type: 'mirasim', access_token: data.access_token, refresh_token: data.refresh_token, device_private_key: data.device_private_key, expired: data.expired }
    : { auth: { token: data.auth?.token, refreshToken: data.auth?.refreshToken, exp: data.auth?.exp }, device: { privateKey: data.device?.privateKey } };
  const values = flat
    ? [credential.access_token, credential.refresh_token, credential.device_private_key]
    : [credential.auth.token, credential.auth.refreshToken, credential.device.privateKey];
  if (!values.every((v) => typeof v === 'string' && v.length)) throw Error('文件缺少访问令牌、刷新令牌或设备私钥');
  if (values.some((v) => v.startsWith('mrs1:'))) throw Error('请先在原登录设备导出 portable JSON，不能直接导入加密文件');
  if (JSON.stringify(credential).length > 70000) throw Error('凭证字段过大，请重新导出文件');
  return credential;
}

export function providerChanged() {
  const email = $('provider')?.value === 'email', hosted = $('hosted')?.checked;
  if ($('email-field')) $('email-field').hidden = !email;
  if ($('email')) $('email').required = email;
  if ($('port-field')) $('port-field').hidden = hosted || !state.auth.host;
  if ($('base-field')) $('base-field').hidden = hosted || state.auth.host;
  if ($('begin-login')) {
    $('begin-login').textContent = email ? '发送验证码' : `生成 ${$('provider')?.value === 'github' ? 'GitHub' : 'Google'} 授权链接`;
  }
}

export function importAccountDraft() {
  clearFieldErrors();
  const cryptoObj = getCrypto();
  let profile = ($('profile')?.value || '').trim().toLowerCase();
  if (!profile) profile = 'mira-' + cryptoObj.randomUUID().replace(/-/g, '').slice(0, 12);
  if (profile.includes('@')) profile = ('mira-' + profile.replace(/[^a-z0-9_-]+/g, '-')).slice(0, 40);
  if (!/^[a-z][a-z0-9_-]{0,39}$/.test(profile)) throw rejectField('profile', 'Profile 只能以小写字母开头，并包含小写字母、数字、下划线或短横线');
  const accountName = ($('account-name')?.value || '').trim();
  if (!accountName) throw rejectField('account-name', '请填写 sub2 账号名');
  const hosted = Boolean($('hosted')?.checked);
  const groupId = Number($('group-select')?.value) || Number($('group-id')?.value);
  if (!Number.isInteger(groupId) || groupId < 1) throw rejectField($('group-manual')?.hidden ? 'group-select' : 'group-id', '请选择分组，或填写正整数分组 ID');
  if ($('profile')) $('profile').value = profile;
  const data = { profile, account_name: accountName, hosted, group_id: groupId };
  if (!hosted) {
    data.port = Number($('port')?.value) || undefined;
    data.public_base_url = $('base-url')?.value;
  }
  return data;
}

export async function finishLogin(r, session) {
  if (state.login.finishing || state.login.session !== session) return;
  state.login.finishing = true;
  if ($('code')) $('code').value = '';
  state.login.session = null;
  clearOAuthLink('oauth-link');
  clearImport();
  if ($('complete-box')) $('complete-box').hidden = true;
  $('account-dialog')?.close?.();
  try {
    if (session.hosted) {
      try {
        const h = await api('account/host', { profile: r.profile }, 'main');
        state.hooks.setSelectedAccount?.({ target: 'main', account: r.profile });
        notice(`登录凭证已收到，账号 ${r.profile} 已保存并托管${h.registered ? `，sub2 账号 ${h.account_name} 已注册` : '，sub2 注册将在健康检查中完成'}。`);
      } catch (e) {
        notice(`账号 ${r.profile} 已保存，但托管失败：${e.message}。可在 profiles 列表重试。`, true);
      }
    } else {
      notice(`账号 ${r.profile} 已独立保存。${state.auth.host ? '点击 profiles 列表中的“独立容器”。' : '请启动对应 profile 容器。'}`);
    }
    try { await state.hooks.refresh?.(); }
    catch { notice(`账号 ${r.profile} 已保存；页面刷新未完成，请稍后点刷新。`, true); }
  } finally {
    state.login.finishing = false;
  }
}

export async function queryLogin() {
  const session = state.login.session;
  if (!session || state.login.finishing) return;
  if (session.expires_at && Date.parse(session.expires_at) <= Date.now()) {
    state.login.session = null;
    clearOAuthLink('oauth-link');
    if ($('code')) $('code').value = '';
    if ($('complete-box')) $('complete-box').hidden = true;
    notice('登录已过期，请重新发送验证码或发起授权', true);
    return;
  }
  const r = await api('login/status', { id: session.id }, 'main');
  if (state.login.session !== session) return;
  if (r.stage === 'saved') return state.hooks.finishLogin?.(r, session);
  if (r.stage === 'failed') {
    state.login.session = null;
    clearOAuthLink('oauth-link');
    if ($('code')) $('code').value = '';
    if ($('complete-box')) $('complete-box').hidden = true;
    notice('登录校验或保存未完成，请重新发起；原账号未修改。', true);
    return;
  }
  if ($('login-message')) {
    $('login-message').textContent = r.stage === 'waiting'
      ? (session.provider === 'email' ? '等待邮箱验证码，请填写收到的验证码。' : '等待授权回调，请粘贴完整地址并提交。')
      : '正在验证并保存账号，请勿重复提交。';
  }
}

export function bulkModelKindChanged() {
  const family = $('bulk-model-kind')?.value === 'family';
  if ($('bulk-model-family-field')) $('bulk-model-family-field').hidden = !family;
  if ($('bulk-model-id-field')) $('bulk-model-id-field').hidden = family;
}

export function initAccounts() {
  const EventCtor = getEventCtor();
  const cryptoObj = getCrypto();

  $('reveal-key')?.addEventListener('click', guarded(revealAccess));
  $('hide-key')?.addEventListener('click', hideAccess);
  $('copy-key')?.addEventListener('click', guarded(async () => {
    const value = await revealAccess();
    if (!value) return;
    try { await navigator.clipboard.writeText(value); notice('当前账号的 bridge 密钥已复制。'); }
    catch { notice('浏览器不允许复制，密钥已显示，请手动复制。', true); }
  }));

  $('check-account')?.addEventListener('click', guarded(async () => {
    await checkConnection(state.selection.selected.target, state.selection.selected.account);
  }));

  $('refresh-membership')?.addEventListener('click', guarded(async () => {
    const read = beginRead('membership');
    const data = await api('membership/refresh', scoped({}, read.scope), read.scope.target);
    if (read.valid()) {
      renderMembership(data);
      notice('会员状态已查询');
    }
  }));

  $('check-reauth')?.addEventListener('click', guarded(async () => {
    const res = await reauthState();
    if (res) notice(res.needs_reauth ? '该账号需要重新登录。' : '登录状态正常。', res.needs_reauth);
  }));
  $('reauth-start')?.addEventListener('click', guarded(startReauth));
  $('reauth-status')?.addEventListener('click', guarded(queryReauth));
  $('reauth-cancel')?.addEventListener('click', guarded(async () => {
    const session = state.login.reauthSession;
    if (!session) return;
    await api('login/cancel', { id: session.id }, session.target).catch(() => {});
    if (state.login.reauthSession === session) {
      state.login.reauthSession = null;
      clearOAuthLink('reauth-link');
      if ($('reauth-code')) {
        $('reauth-code').value = '';
        $('reauth-code').type = 'password';
      }
      if ($('reauth-box')) $('reauth-box').hidden = true;
      if ($('reauth-cancel')) $('reauth-cancel').hidden = true;
      reauthMessage('');
      notice('本次重新登录已取消，旧凭证仍在用。');
    }
  }));
  $('reauth-form')?.addEventListener('submit', guarded(async (e) => {
    e.preventDefault();
    clearFieldErrors();
    const session = state.login.reauthSession;
    if (!session) throw Error('请先点击“重新登录”');
    const value = ($('reauth-code')?.value || '').trim();
    if (!value) throw rejectField('reauth-code', '请粘贴授权回调地址或输入验证码');
    if ($('reauth-code')) $('reauth-code').value = '';
    reauthMessage('正在提交并校验新凭证…');
    let r;
    try { r = await api('login/complete', { id: session.id, [session.provider === 'email' ? 'code' : 'callback']: value }, session.target); }
    catch (err) {
      const status = await api('login/status', { id: session.id }, session.target).catch(() => null);
      if (status?.stage === 'saved') return finishReauth(status, session);
      if (status?.stage === 'validating') {
        reauthMessage('回调已收到，后台仍在校验；请稍后查询进度。');
        return;
      }
      reauthMessage(`未完成：${err.message}`);
      throw err;
    }
    await finishReauth(r, session);
  }));

  $('keeper-form')?.addEventListener('submit', guarded(async () => {
    clearFieldErrors();
    const scope = { ...state.selection.selected };
    const rev = formVersion('keeper-form');
    const enabled = Boolean($('keeper-enabled')?.checked);
    const windows = ['5h', '7d'].filter((w) => $('keeper-' + w)?.checked);
    if (!windows.length) throw Error('至少选择一个窗口');
    const model = $('keeper-model')?.value;
    if (enabled && !model) throw rejectField('keeper-model', '请选择短请求模型');
    const cap = Number($('keeper-cap')?.value);
    if (!Number.isInteger(cap) || cap < 1 || cap > 8) throw rejectField('keeper-cap', '24 小时发送上限需为 1–8 的整数');
    await api('window-keeper', scoped({ enabled, model, windows, max_per_day: cap }, scope), scope.target);
    if (!sameAccount(scope)) return;
    clearFormDirty('keeper-form', rev);
    notice(enabled ? '自动窗口已启用。后台将按需发送 hi，会消耗上游额度。' : '自动窗口已关闭，原发送记录保留。');
    await keeperCard();
  }));

  $('check-keeper')?.addEventListener('click', guarded(async () => {
    const scope = { ...state.selection.selected };
    beginRead('keeper', scope);
    const r = await api('window-keeper/check', scoped({}, scope), scope.target);
    if (r.accepted) state.keeper.running.add(identity(scope));
    if (!sameAccount(scope)) return;
    notice(r.accepted ? '检查任务已接受，结果将自动更新，无需刷新页面。' : '任务未启用');
    await keeperCard();
    state.hooks.schedulePoll?.(2000);
  }));

  $('settings-form')?.addEventListener('submit', guarded(async () => {
    clearFieldErrors();
    const scope = { ...state.selection.selected };
    const rev = formVersion('settings-form');
    const maxConcurrency = Number($('max-concurrency')?.value);
    const kimiConcurrency = Number($('kimi-concurrency')?.value);
    if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > 16) throw rejectField('max-concurrency', '总并发上限需为 1–16 的整数');
    if (!Number.isInteger(kimiConcurrency) || kimiConcurrency < 1 || kimiConcurrency > 16) throw rejectField('kimi-concurrency', 'Kimi 并发上限需为 1–16 的整数');
    const data = scoped({
      max_concurrency: maxConcurrency,
      kimi_max_concurrency: kimiConcurrency,
      model_fallback: $('model-fallback')?.value,
      kimi_default_effort: $('kimi-effort')?.value,
      gpt_default_effort: $('gpt-effort')?.value,
    }, scope);
    if ($('replay-buffer') && !$('replay-buffer').disabled && $('replay-buffer').value !== '') {
      const replayMb = Number($('replay-buffer').value);
      if (!Number.isInteger(replayMb) || replayMb < 1 || replayMb > 1024) throw rejectField('replay-buffer', '请求体上限需为 1–1024 MB 的整数');
      data.replay_buffer_mb = replayMb;
    }
    const r = await api('settings', data, scope.target);
    if (!sameAccount(scope)) return;
    clearFormDirty('settings-form', rev);
    notice(
      `${label(scope)}：并发 总 ${r.max_concurrency} · Kimi ${r.kimi_max_concurrency} · 请求体上限 ${r.replay_buffer_mb === undefined ? '（旧版 bridge 未支持）' : r.replay_buffer_mb + ' MB'} · Kimi 推理档 ${r.kimi_default_effort === undefined ? '（旧版 bridge 未支持）' : (r.kimi_default_effort || '不干预')}；模型被替换时${r.model_fallback === 'forbid' ? '中断本轮' : '照常回复并记录'}。${sub2SyncNote(r.sub2api_concurrency)}已立即生效。`,
      r.sub2api_concurrency && r.sub2api_concurrency.applied === false
    );
    await state.hooks.overview?.();
  }));

  $('codex-form')?.addEventListener('submit', guarded(async () => {
    clearFieldErrors();
    const scope = { ...state.selection.selected };
    const rev = formVersion('codex-form');
    const enabled = Boolean($('codex-enabled')?.checked);
    const group_id = Number($('codex-group')?.value) || undefined;
    if (enabled && !group_id) throw rejectField('codex-group', '请选择一个 openai 或 composite 平台分组');
    const r = await api('codex', scoped({ enabled, group_id, account_name: ($('codex-name')?.value || '').trim() }, scope), scope.target);
    if (!sameAccount(scope)) return;
    clearFormDirty('codex-form', rev);
    notice(enabled ? (r.registered ? `Codex 账号 ${r.account_name} 已注册，进入调度后即可在 Codex 里使用。` : '已保存，Codex 账号将在健康检查中注册。') : 'Codex 账号已关闭并暂停。');
    await codexCard();
  }));

  $('pause-account')?.addEventListener('click', guarded(async () => {
    const scope = { ...state.selection.selected };
    if (!await ask({ title: `暂停 ${label(scope)} 的调度？`, message: '它会立即从 sub2 池子里摘出，直到手动恢复。', confirmLabel: '暂停调度', tone: 'danger' })) return;
    const r = await api('account/pause', scoped({}, scope), scope.target);
    await state.hooks.refresh?.();
    if (r.paused) {
      undoable(`${label(scope)} 已暂停调度`, async () => {
        try {
          await api('account/resume', scoped({}, scope), scope.target);
          notice(`${label(scope)} 已恢复调度`);
          await state.hooks.refresh?.();
        } catch (err) {
          notice(`恢复调度失败：${err.message}`, true);
        }
      }, '恢复调度');
    } else {
      notice(r.managed ? '暂停请求未完全成功，请到 sub2 后台确认' : '该账号未接入 sub2，已标记为保持暂停', !r.paused && r.managed);
    }
  }));

  $('resume-account')?.addEventListener('click', guarded(async () => {
    const scope = { ...state.selection.selected };
    const r = await api('account/resume', scoped({}, scope), scope.target);
    notice(r.note || '已恢复');
    await state.hooks.refresh?.();
  }));

  for (const action of ['start', 'stop']) {
    $(`${action}-account`)?.addEventListener('click', guarded(async () => {
      const stopping = action === 'stop';
      const target = state.selection.selected.target;
      if (!await ask({
        title: `${stopping ? '停止' : '启动'} ${target} 的容器？`,
        message: stopping ? '会排空请求并尝试暂停 sub2 账号。' : '首次启动可能需要等待数轮健康检查。',
        confirmLabel: stopping ? '停止容器' : '启动容器',
        tone: stopping ? 'danger' : 'default',
      })) return;
      await api(action, {}, target);
      notice(stopping ? '容器已停止。' : '容器已启动。首次启动可能需要等待数轮健康检查。');
      await state.hooks.refresh?.();
    }));
  }

  $('bulk-settings')?.addEventListener('click', () => {
    clearFieldErrors();
    clearDialogErrors();
    $('bulk-form')?.reset?.();
    if ($('bulk-dialog-title')) $('bulk-dialog-title').textContent = `批量设置 ${state.fleet.picked.size} 个账号`;
    $('bulk-dialog')?.showModal?.();
  });
  $('bulk-close')?.addEventListener('click', () => { clearFieldErrors(); clearDialogErrors(true); $('bulk-dialog')?.close?.(); });
  $('bulk-dialog')?.addEventListener('cancel', () => { clearFieldErrors(); clearDialogErrors(true); });

  $('bulk-model-kind')?.addEventListener('change', bulkModelKindChanged);
  $('bulk-models')?.addEventListener('click', () => {
    clearFieldErrors();
    clearDialogErrors();
    $('bulk-models-form')?.reset?.();
    bulkModelKindChanged();
    const ids = [...new Set((state.models.rows || []).map((m) => m.id))].sort();
    if ($('bulk-model-options')) {
      $('bulk-model-options').replaceChildren(...ids.map((id) => { const o = node('option', ''); o.value = id; return o; }));
    }
    const known = new Set(Array.from($('bulk-model-family')?.options || [], (o) => o.value));
    for (const fam of new Set((state.models.rows || []).map((m) => m.family))) {
      if (fam && !known.has(fam)) {
        const o = node('option', familyName(fam));
        o.value = fam;
        $('bulk-model-family')?.append(o);
      }
    }
    if ($('bulk-models-title')) $('bulk-models-title').textContent = `批量启停模型（${state.fleet.picked.size} 个账号）`;
    $('bulk-models-dialog')?.showModal?.();
  });
  $('bulk-models-close')?.addEventListener('click', () => { clearFieldErrors(); clearDialogErrors(true); $('bulk-models-dialog')?.close?.(); });
  $('bulk-models-dialog')?.addEventListener('cancel', () => { clearFieldErrors(); clearDialogErrors(true); });

  $('bulk-models-form')?.addEventListener('submit', guarded(async () => {
    clearFieldErrors();
    const enabled = $('bulk-model-action').value === 'enable';
    const byFamily = $('bulk-model-kind').value === 'family';
    const family = $('bulk-model-family').value;
    const id = ($('bulk-model-id')?.value || '').trim();
    if (!byFamily && !/^[A-Za-z0-9][\w./:-]{0,180}(?:\[1m\])?$/i.test(id)) throw rejectField('bulk-model-id', '请输入准确的模型 ID');
    const what = byFamily ? `${familyName(family)} 系列` : id;
    const rows = pickedRows();
    if (!rows.length) throw Error('没有选中账号');
    $('bulk-models-dialog')?.close?.();
    if (!enabled && !await ask({
      title: `在 ${rows.length} 个账号上停用 ${what}？`,
      message: '停用后这些账号的 /v1/models 不再列出它，sub2api 发来的对应请求会被拒绝。',
      confirmLabel: '停用',
      tone: 'danger',
    })) return;
    await runBatch(rows, {
      verb: enabled ? '启用模型' : '停用模型',
      run: async (item) => {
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
      },
    });
    if (state.selection.view === 'models') await state.hooks.models?.().catch(() => {});
  }));

  $('bulk-form')?.addEventListener('submit', guarded(async () => {
    clearFieldErrors();
    const data = {};
    const num = (id, labelText) => {
      const raw = String($(id)?.value ?? '').trim();
      if (raw === '') return undefined;
      const v = Number(raw);
      if (!Number.isInteger(v) || v < 1 || v > 16) throw rejectField(id, `${labelText}需为 1–16 的整数`);
      return v;
    };
    const maxC = num('bulk-max', '总并发上限');
    const kimiC = num('bulk-kimi', 'Kimi 并发上限');
    if (maxC !== undefined) data.max_concurrency = maxC;
    if (kimiC !== undefined) data.kimi_max_concurrency = kimiC;
    for (const [id, k] of [['bulk-kimi-effort', 'kimi_default_effort'], ['bulk-gpt-effort', 'gpt_default_effort'], ['bulk-fallback', 'model_fallback']]) {
      if ($(id)?.value !== 'keep') data[k] = $(id).value;
    }
    if (!Object.keys(data).length) throw Error('没有要修改的项');
    const rows = pickedRows();
    if (!rows.length) throw Error('没有选中账号');
    $('bulk-dialog')?.close?.();
    await runBatch(rows, {
      verb: '保存设置',
      run: async (item) => {
        const r = await api('settings', { account: item.account, ...data }, item.target);
        return {
          state: r.sub2api_concurrency && r.sub2api_concurrency.applied === false ? 'partial' : 'passed',
          message: `并发 ${r.max_concurrency}（Kimi ${r.kimi_max_concurrency}）${r.sub2api_concurrency && r.sub2api_concurrency.applied === false ? '，sub2api 并发未同步' : ''}`,
        };
      },
    });
  }));

  $('new-account')?.addEventListener('click', guarded(async () => {
    clearFieldErrors();
    clearDialogErrors();
    if (state.login.session) { $('account-dialog')?.showModal?.(); return; }
    $('account-form')?.reset?.();
    clearImport();
    if ($('complete-box')) $('complete-box').hidden = true;
    if ($('begin-login')) $('begin-login').disabled = false;
    providerChanged();
    $('account-dialog')?.showModal?.();
    try { await groups(); } catch { /* 分组读不到时手动输入 */ }
    if ($('account-dialog') && !$('account-dialog').open) return;
    const hasManualInput = Boolean(($('group-id')?.value || '').trim());
    const hasSelectInput = Boolean($('group-select')?.value);
    const first = (state.groups.cache || []).find((g) => ['anthropic', 'composite'].includes(g.platform));
    fillGroups($('group-select'), ['anthropic', 'composite'], hasSelectInput ? $('group-select').value : (hasManualInput ? '' : (first ? first.id : '')), '手动输入 ID…');
    groupChanged();
  }));
  $('group-select')?.addEventListener('change', groupChanged);
  $('close-dialog')?.addEventListener('click', () => { clearFieldErrors(); clearDialogErrors(true); clearImport(); $('account-dialog')?.close?.(); });
  $('account-dialog')?.addEventListener('cancel', () => { clearFieldErrors(); clearDialogErrors(true); clearImport(); });
  $('provider')?.addEventListener('change', providerChanged);
  $('hosted')?.addEventListener('change', providerChanged);
  providerChanged();

  $('credential-file')?.addEventListener('change', async () => {
    const version = ++state.login.credentialReadVersion;
    const file = $('credential-file').files?.[0];
    state.login.importedCredential = null;
    state.login.importRequest = null;
    if (!file) { if ($('import-status')) $('import-status').textContent = ''; return; }
    if (file.size > 512 * 1024) {
      if ($('import-status')) $('import-status').textContent = '文件过大，凭证 JSON 不能超过 512 KB。';
      return;
    }
    try {
      const raw = await file.text();
      if (version !== state.login.credentialReadVersion) return;
      let data;
      try { data = JSON.parse(raw.replace(/^\uFEFF/, '')); }
      catch { throw Error('JSON 格式无效，请重新导出完整文件'); }
      state.login.importedCredential = portableUpload(data);
      if ($('import-status')) $('import-status').textContent = '凭证文件已读取，点击“导入 JSON 凭证”后才会验证和保存。';
    } catch (err) {
      if (version === state.login.credentialReadVersion && $('import-status')) $('import-status').textContent = err.message;
    }
  });

  $('email')?.addEventListener('blur', () => {
    const field = $('profile');
    if (!field || (field.value.trim() && /^[a-z][a-z0-9_-]{0,39}$/.test(field.value.trim()))) return;
    const email = ($('email').value || '').trim().toLowerCase();
    if (!email) return;
    const local = email.split('@')[0].replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
    const domain = (email.split('@')[1] || '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    let generated = `mira-${local || 'account'}${domain ? '-' + domain : ''}`.replace(/[^a-z0-9_-]/g, '-').slice(0, 40);
    if (!/^[a-z]/.test(generated)) generated = 'mira-' + generated;
    field.value = generated.slice(0, 40);
  });

  $('account-form')?.addEventListener('submit', guarded(async () => {
    clearFieldErrors();
    if (state.login.session) throw Error('请先完成当前登录，或等待过期后刷新页面');
    const hosted = Boolean($('hosted')?.checked);
    let profile = ($('profile')?.value || '').trim().toLowerCase();
    const email = ($('email')?.value || '').trim();
    if (!profile) profile = 'mira-' + cryptoObj.randomUUID().replace(/-/g, '').slice(0, 12);
    if (profile.includes('@')) profile = ('mira-' + profile.replace(/[^a-z0-9_-]+/g, '-')).slice(0, 40);
    if (!/^[a-z][a-z0-9_-]{0,39}$/.test(profile)) {
      if (profile.includes('@') && $('email')) {
        $('email').value = email || profile;
        $('email').dispatchEvent(new EventCtor('blur'));
        profile = $('profile').value.trim();
      }
      if (!/^[a-z][a-z0-9_-]{0,39}$/.test(profile)) throw rejectField('profile', 'Profile 只能以小写字母开头，并包含小写字母、数字、下划线或短横线，例如 mira-second');
    }
    if ($('profile')) $('profile').value = profile;
    const accountName = ($('account-name')?.value || '').trim();
    if (!accountName) throw rejectField('account-name', '请填写 sub2 账号名');
    const data = { profile, account_name: accountName, provider: $('provider')?.value, email, hosted };
    if (!hosted) { data.port = Number($('port')?.value) || undefined; data.public_base_url = $('base-url')?.value; }
    const groupId = Number($('group-select')?.value) || Number($('group-id')?.value);
    if (!Number.isInteger(groupId) || groupId < 1) throw rejectField($('group-manual')?.hidden ? 'group-select' : 'group-id', '请选择分组，或填写正整数分组 ID');
    data.group_id = groupId;
    clearImport();
    const r = await api('login/start', data, 'main');
    let safeUrl = '';
    if (r.url) {
      try { safeUrl = safeHttpsUrl(r.url); }
      catch (err) {
        if (r.id) api('login/cancel', { id: r.id }, 'main').catch(() => {});
        throw err;
      }
    }
    state.login.session = { ...r, profile: data.profile, hosted };
    if ($('complete-box')) $('complete-box').hidden = false;
    if ($('oauth-link')) {
      const showOAuth = ['google', 'github'].includes(data.provider) && Boolean(safeUrl);
      if (showOAuth) {
        $('oauth-link').href = safeUrl;
        $('oauth-link').hidden = false;
      } else {
        clearOAuthLink('oauth-link');
      }
      $('oauth-link').textContent = `打开 ${data.provider === 'github' ? 'GitHub' : 'Google'} 授权页面 ↗`;
    }
    if ($('login-hint')) {
      $('login-hint').textContent = data.provider === 'email'
        ? '验证码已发送。输错可重试，最多 5 次；不要重复发送。'
        : '在无痕窗口打开授权链接。授权后会跳到 127.0.0.1，显示无法访问属于正常情况；复制地址栏完整回调 URL 到下面，不要发送给他人。';
    }
    if ($('code')) {
      $('code').type = 'password';
      $('code').value = '';
      $('code').placeholder = data.provider === 'email' ? '邮箱验证码' : '完整回调 URL';
    }
    if ($('login-message')) $('login-message').textContent = '';
    if ($('complete-prompt')) $('complete-prompt').textContent = data.provider === 'email' ? '邮箱验证码' : '完整回调 URL（包含 access_token 与 state）';
  }));

  $('import-json')?.addEventListener('click', guarded(async () => {
    clearFieldErrors();
    if (!state.login.importedCredential) throw rejectField('credential-file', '请先选择凭证 JSON 文件');
    if (state.login.session) throw Error('请先完成当前登录，或关闭后重新开始');
    const data = importAccountDraft();
    const signature = JSON.stringify(data);
    if (!state.login.importRequest || state.login.importRequest.signature !== signature) {
      state.login.importRequest = { signature, id: cryptoObj.randomUUID() };
    }
    const r = await api('account/import', { ...data, request_id: state.login.importRequest.id, credential: state.login.importedCredential }, 'main');
    clearImport();
    if (data.hosted) {
      try {
        const h = await api('account/host', { profile: r.profile }, 'main');
        state.hooks.setSelectedAccount?.({ target: 'main', account: r.profile });
        notice(`账号 ${r.profile} 已导入并托管${h.registered ? `，sub2 账号 ${h.account_name} 已注册` : '，sub2 注册将在健康检查中完成'}。`);
      } catch (err) {
        notice(`账号 ${r.profile} 已导入，但托管失败：${err.message}`, true);
      }
    } else {
      notice(`账号 ${r.profile} 已导入保存。`);
    }
    $('account-dialog')?.close?.();
    try { await state.hooks.refresh?.(); }
    catch { notice(`账号 ${r.profile} 已导入；状态读取暂不可用，请稍后刷新。`, true); }
  }));

  $('cancel-login')?.addEventListener('click', guarded(async () => {
    const session = state.login.session;
    if (!session) return;
    const r = await api('login/cancel', { id: session.id }, 'main');
    if (r.saved) return state.hooks.finishLogin?.(r, session);
    if (state.login.session === session) {
      state.login.session = null;
      clearOAuthLink('oauth-link');
      if ($('code')) $('code').value = '';
      if ($('complete-box')) $('complete-box').hidden = true;
      notice('本次登录已取消。重新发送验证码仍需遵守发送间隔。');
    }
  }));
  $('login-status')?.addEventListener('click', guarded(queryLogin));
  $('complete-form')?.addEventListener('submit', guarded(async () => {
    clearFieldErrors();
    const session = state.login.session;
    if (!session) throw Error('请先发起登录');
    const rawInput = ($('code')?.value || '').trim();
    if (!rawInput) throw rejectField('code', session.provider === 'email' ? '请输入邮箱验证码' : '请粘贴完整的授权回调 URL');
    const data = { id: session.id };
    data[session.provider === 'email' ? 'code' : 'callback'] = rawInput;
    if ($('code')) $('code').value = '';
    if ($('login-message')) $('login-message').textContent = '正在提交并校验账号…';
    let r;
    try { r = await api('login/complete', data, 'main'); }
    catch (err) {
      const status = await api('login/status', { id: session.id }, 'main').catch(() => null);
      if (status?.stage === 'saved') return state.hooks.finishLogin?.(status, session);
      if (status?.stage === 'validating') {
        if ($('login-message')) $('login-message').textContent = '回调已收到，后台仍在校验；请稍后查询登录状态。';
        return;
      }
      throw err;
    }
    await state.hooks.finishLogin?.(r, session);
  }));
}
