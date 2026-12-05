import { state, beginRead } from './state.js';
import { $, node, pill, empty, renderChanged, notice, ask, relative, ACTIONS, getDoc } from './dom.js';
import { api, scoped, guarded } from './api.js';
import { versionNewer } from './filters.js';

export const phases = {
  idle: ['等待操作', ''],
  checking: ['检查发布', 'info'],
  pulling: ['拉取并验证镜像', 'info'],
  activating: ['重建容器并验证服务', 'info'],
  succeeded: ['升级成功', 'ok'],
  failed: ['准备失败，运行中的容器未改变', 'bad'],
  rolling_back: ['正在回退', 'warn'],
  rolled_back: ['已回退', 'warn'],
  rollback_failed: ['回退未完成，需要排查', 'bad'],
};

export const steps = {
  fetch_manifest: '获取发布清单',
  pull_image: '拉取镜像',
  verify_image: '验证镜像',
  stage_host: '准备宿主机文件',
  snapshot: '记录原容器',
  activate_image: '切换镜像',
  stop_container: '停止旧容器',
  start_container: '启动新容器',
  check_health: '检查服务',
  install_host: '更新后台',
  restore_host: '恢复后台',
  restore_image: '恢复镜像',
  restore_container: '恢复容器',
  restore_health: '检查恢复后的服务',
  restore_tag: '恢复镜像标签',
};

export const errors = {
  command_timeout: '命令超时',
  command_unavailable: '命令不可执行',
  docker_operation_failed: 'Docker 操作失败',
  container_not_running: '容器未运行',
  container_missing: '容器不存在',
  image_missing: '镜像不存在',
  rollback_tag_ambiguous: '多个账号的镜像不一致，无法确定回退点',
  nonstandard_image: 'Compose 镜像标签不是 mirasim-bridge:local',
  duplicate_compose_project: '多个账号指向了同一个 Compose 项目',
  multiple_bridge_containers: '目标存在多个 bridge 容器',
  no_running_targets: '没有正在运行的 bridge 容器',
  disk_full: '磁盘空间不足',
  permission_denied: '权限不足',
  docker_unavailable: 'Docker 服务不可用',
  bridge_unresponsive: '桥接器未正常响应',
  operation_failed: '操作失败',
};

export async function deployment() {
  const doc = getDoc();
  if (!state.auth.host) return;
  const read = beginRead('deployment'), s = await api('deployment', {}, 'main');
  if (!read.valid()) return;
  state.polling.deploymentRunning = ['checking', 'pulling', 'activating', 'rolling_back'].includes(s.phase);
  const [text, tone] = phases[s.phase] || [s.phase, ''];
  const box = $('deploy-state');
  renderChanged(box, [s, Math.floor(Date.now() / 60000)], () => {
    box.replaceChildren(node('strong', text));
    if (box.dataset) {
      if (tone) box.dataset.tone = tone;
      else delete box.dataset.tone;
    }
    const details = [s.version ? `目标版本 ${s.version}` : '', s.updated_at ? `${relative(s.updated_at * 1000)}更新` : ''].filter(Boolean).join(' · ');
    if (details) box.append(node('span', details));
    if (s.phase === 'succeeded' && s.host_updated) {
      box.append(node('span', s.host_restart ? '宿主机后台已一并更新并重启，请刷新页面后重新登录。' : '网页文件已一并更新，刷新页面即可看到新版。'));
    }
    if (s.host_restored) box.append(node('span', '宿主机后台已回退到上一版本。'));
    if (s.error) box.append(node('span', s.error));
    for (const failure of [s.failure, ...(s.recovery_errors || [])].filter(Boolean)) {
      box.append(node('span', `${failure.target || '后台'} · ${steps[failure.step] || failure.step}：${errors[failure.code] || failure.code}`));
    }
    const REMEDIES = {
      rollback_tag_ambiguous: '多个账号当前运行在不同镜像上，无法安全地自动选一个作为回退点。请先把这些账号统一到同一镜像（或逐个升级），再重试。自动挑选会破坏其他账号的回退能力，所以这里不做猜测。',
      nonstandard_image: '宿主机 Compose 文件中的 bridge 镜像名不是标准的 mirasim-bridge:local。请确认 compose.yaml（及各账号 compose 文件）里的 image 为 mirasim-bridge:local 后重试。',
      duplicate_compose_project: '/etc/mirasim-deploy/config.json 中有两个账号解析到了同一个 Compose 项目名，请检查各目标的 compose 文件和 .env 中的 COMPOSE_PROJECT_NAME。',
      multiple_bridge_containers: '同一个 Compose 目标下存在多个 bridge 容器，请先清理重复或残留容器后重试。',
      no_running_targets: '当前没有正在运行的 bridge 容器，无法记录升级快照。请先在宿主机或概览页启动主账号 bridge 容器后再重试升级。',
    };
    const remedy = [s.failure, ...(s.recovery_errors || [])].map((f) => f && REMEDIES[f.code]).find(Boolean);
    if (remedy) box.append(node('span', remedy, 'warn-text'));
    for (const [name, health] of Object.entries(s.target_health || {})) {
      if (!health.upstream_ready || (health.managed && (!health.reachable || health.schedulable !== 'on'))) {
        box.append(node('span', `${name}：桥接器 ${health.version} 已响应，调度/上游尚未就绪或已手动暂停。请在概览确认。`));
      }
    }
  });
  const events = (await api('events', {}, 'main')).slice().reverse();
  if (!read.valid()) return;
  renderChanged('events', [events, Math.floor(Date.now() / 60000)], (evBox) => evBox.replaceChildren(...(events.length ? events.map((e) => {
    const row = node('div', '', 'event'), when = node('time', relative(e.at * 1000), 'num');
    when.title = new Date(e.at * 1000).toLocaleString();
    const requested = e.action.endsWith('/requested') || ['deploy', 'rollback'].includes(e.action);
    const action = e.action.replace(/\/requested$/, '');
    const what = node('div');
    what.append(node('b', ACTIONS[action] || action), doc.createTextNode(' · ' + e.target));
    row.append(when, what, e.ok ? pill(requested ? '已接受任务' : '完成', requested ? 'info' : 'ok') : pill(requested ? '未接受任务' : '失败', 'bad'));
    return row;
  }) : [empty('还没有管理操作记录')])));
}

export async function checkRelease(force = false) {
  const read = beginRead('release');
  let r;
  try {
    r = await api('release/check', { force: force === true }, 'main');
  } catch (err) {
    if (read.valid()) {
      if ($('latest-version')) $('latest-version').textContent = '—';
      if ($('update-pill')) {
        $('update-pill').hidden = false;
        $('update-pill').className = 'pill warn';
        $('update-pill').textContent = '检查失败，不能确认最新版本';
      }
      if ($('release-source')) $('release-source').textContent = '检查失败，未沿用之前的结果。请确认服务器能访问发布源。';
    }
    throw err;
  }
  if (!read.valid()) return;
  if ($('latest-version')) $('latest-version').textContent = r.latest;
  state.polling.releaseCheckedAt = Date.now();
  const pinned = r.source?.kind === 'github_pinned';
  if ($('release-label')) $('release-label').textContent = pinned ? '固定发布版本' : '最新发布';
  if ($('follow-latest')) $('follow-latest').hidden = !pinned;
  const source = pinned
    ? `发布源固定在 ${r.source.pinned_version}，不会自动发现新版本。`
    : r.source?.kind === 'github_latest'
      ? `自动跟随 ${r.source.repository} 的正式发布。`
      : r.source?.kind === 'custom'
        ? '使用自定义发布源；请确认该地址会更新。'
        : '旧版后台未提供发布源信息。';
  if ($('release-source')) {
    $('release-source').textContent = source
      + (r.checked_at ? ` 检查时间 ${new Date(r.checked_at * 1000).toLocaleTimeString()}${r.cached ? '（短时缓存）' : '（实时查询）'}` : '')
      + (r.resolved_via === 'github_download_fallback' ? ' GitHub API 暂不可用，本次使用下载地址查询。' : '');
  }
  if (!state.fleet.bridgeVersion) {
    if ($('update-pill')) {
      $('update-pill').hidden = false;
      $('update-pill').className = 'pill warn';
      $('update-pill').textContent = '运行版本未知，请检查桥接器状态';
    }
    return;
  }
  const newer = versionNewer(r.latest, state.fleet.bridgeVersion), older = versionNewer(state.fleet.bridgeVersion, r.latest);
  if ($('update-pill')) {
    $('update-pill').hidden = false;
    $('update-pill').className = 'pill ' + (newer ? 'info' : older || pinned ? 'warn' : 'ok');
    $('update-pill').textContent = newer
      ? `可升级到 ${r.latest}`
      : older
        ? '当前运行版本高于发布源'
        : pinned
          ? '已是固定版本；可切换为跟随最新发布'
          : '已是最新版本';
  }
}

export async function versionStatus() {
  const read = beginRead('version');
  try {
    const runtime = await api('status', scoped({}, read.scope), read.scope.target);
    if (!read.valid()) return;
    state.fleet.bridgeVersion = runtime.version || null;
    if ($('current-version')) $('current-version').textContent = state.fleet.bridgeVersion || '—';
    if ($('aside-version')) $('aside-version').textContent = state.fleet.bridgeVersion ? `bridge ${state.fleet.bridgeVersion}` : '';
  } catch (err) {
    if (read.valid()) {
      state.fleet.bridgeVersion = null;
      if ($('current-version')) $('current-version').textContent = '—';
    }
    throw err;
  }
}

export function initRelease() {
  $('check-release')?.addEventListener('click', guarded(() => checkRelease(true)));
  $('follow-latest')?.addEventListener('click', guarded(async () => {
    if (!await ask({
      title: '改回跟随最新发布？',
      message: '将当前固定版本地址改为同一个 GitHub 仓库的最新正式发布。不会立即升级，也不改变账号。',
      confirmLabel: '改回跟随',
    })) return;
    await api('release/follow-latest', { confirm: true }, 'main');
    await checkRelease(true);
  }));
  for (const action of ['deploy', 'rollback']) {
    $(action)?.addEventListener('click', guarded(async () => {
      const rollback = action === 'rollback';
      if (!await ask({
        title: rollback ? '回退到上一次版本？' : '升级到最新发布？',
        message: rollback ? '所有快照账号和宿主机后台都会恢复到上一次版本。' : '升级所有受管且运行中的 bridge，并同步更新宿主机后台；切换时短暂停服，失败会自动尝试回退。',
        confirmLabel: rollback ? '确认回退' : '确认升级',
        tone: rollback ? 'danger' : 'default',
        ...(rollback ? { requireTyped: '回退' } : {}),
      })) return;
      const r = await api(action, {}, 'main');
      notice(r.accepted ? '任务已接受，以下进度来自服务器实际状态。' : '未接受：任务正在运行或没有可用回退。', !r.accepted);
      await deployment();
    }));
  }
  $('deploy-status')?.addEventListener('click', guarded(deployment));
}
