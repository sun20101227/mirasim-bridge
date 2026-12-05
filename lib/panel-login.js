'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createCredential, importCredential, profileDirectory, listProfiles, validEmail } = require('./login');
const { profileConfig } = require('./config');

async function pathExists(filePath) {
  try { await fs.promises.access(filePath); return true; }
  catch { return false; }
}

async function writeAtomic0600(target, content) {
  const temp = target + '.' + crypto.randomBytes(6).toString('hex') + '.tmp';
  let renamed = false;
  try {
    const fh = await fs.promises.open(temp, 'wx', 0o600);
    try {
      await fh.writeFile(content);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await fs.promises.rename(temp, target);
    renamed = true;
    if (process.platform !== 'win32') {
      try {
        const dirFh = await fs.promises.open(path.dirname(target), 'r');
        try { await dirFh.sync(); } finally { await dirFh.close(); }
      } catch { /* some virtual filesystems reject dir fsync */ }
    }
  } finally {
    if (!renamed) try { await fs.promises.unlink(temp); } catch { /* already renamed */ }
  }
}

async function cleanupProfileDir(dir) {
  for (const name of ['setting.json', 'config.json']) {
    try { await fs.promises.unlink(path.join(dir, name)); } catch {}
  }
  try { await fs.promises.rmdir(dir); } catch {}
}

function registerLoginHandlers(env) {
  const { cfg, ctx, b, rootOf, pick, sessions, beginLogin, beginEmailLogin, verifyLogin, isClosed, PROFILE_RE, denied } = env;
  const redactError = typeof env.redactError === 'function' ? env.redactError : ((_err, fallback) => fallback);
  let nextEmailAt = 0;
  let starting = false;

  const ensureSessionCapacity = (limitMessage) => {
    let active = 0;
    for (const s of sessions.values()) {
      if (!['failed', 'saved'].includes(s.stage)) active++;
    }
    if (active >= 8) throw denied(limitMessage);
    while (sessions.size >= 32) {
      let evicted = false;
      for (const [key, s] of sessions) {
        if (['failed', 'saved'].includes(s.stage)) { sessions.delete(key); evicted = true; break; }
      }
      if (!evicted) throw denied(limitMessage);
    }
  };

  return {
    async profiles() {
      return listProfiles(rootOf(cfg)).map((p) => ({
        ...p, hosted: Boolean(ctx.hub?.get(p.profile)), listed: cfg.accounts?.hosted?.includes(p.profile) || false,
      }));
    },

    async 'profile/info'(data) {
      if (typeof data.profile !== 'string' || !PROFILE_RE.test(data.profile) || data.profile === 'main') throw denied('profile 名称无效');
      const dir = profileDirectory(rootOf(cfg), data.profile);
      let p;
      try {
        p = JSON.parse((await fs.promises.readFile(path.join(dir, 'config.json'), 'utf8')).replace(/^\uFEFF/, ''));
      } catch {
        throw denied('无法读取该 profile 的配置');
      }
      if (!p || typeof p !== 'object' || Array.isArray(p)) throw denied('无法读取该 profile 的配置');
      if (!(await pathExists(path.join(dir, 'setting.json')))) throw denied('凭证尚未保存');
      return {
        profile: data.profile, public_base_url: p.sub2api?.public_base_url ?? '', port: p.listen?.port ?? null,
        hosted: Boolean(ctx.hub?.get(data.profile)), hosting_supported: Boolean(ctx.hub),
      };
    },

    async reauth(data) {
      // Why the account cannot authenticate any more, or null. Distinguishing
      // "sign in again" from "temporarily down" is the whole point: only one of
      // them is something the operator can act on.
      const a = pick(data);
      const relay = b.getRelay ? b.getRelay(a.cfg) : null;
      const state = relay && typeof relay.needsReauth === 'function' ? relay.needsReauth() : null;
      const credential = b.relaySettingPath ? b.relaySettingPath(a.cfg) : null;
      return {
        account: a.key, needs_reauth: Boolean(state), reason: state?.reason || null,
        since: state?.at || null,
        credential_saved: credential ? await pathExists(credential) : null,
      };
    },

    async 'account/import'(data) {
      if (data.request_id !== undefined && (typeof data.request_id !== 'string' || !/^[a-f0-9-]{32,36}$/.test(data.request_id))) throw denied('导入请求标识无效');
      const importId = 'import-' + (data.request_id || crypto.randomUUID());
      const fingerprint = crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex');
      const existing = sessions.get(importId);
      if (existing) {
        if (existing.fingerprint !== fingerprint) throw denied('导入参数已改变，请重新选择文件');
        return existing.result;
      }
      ensureSessionCapacity('待完成任务过多，请稍后重试');
      if (typeof data.profile !== 'string' || !PROFILE_RE.test(data.profile) || data.profile === 'main') throw denied('profile 名称无效');
      if (!data.credential || typeof data.credential !== 'object' || Array.isArray(data.credential)) throw denied('请上传凭证 JSON 对象');
      const dir = profileDirectory(rootOf(cfg), data.profile);
      if ([...sessions.values()].some((s) => s.profile === data.profile && !['failed', 'saved'].includes(s.stage))) throw denied('这个 profile 已有待完成登录或导入');
      const groupId = (data.group_id === 0 || data.group_id === null) ? undefined : data.group_id;
      if (groupId !== undefined && (!Number.isInteger(groupId) || groupId < 1)) throw denied('分组 ID 必须是正整数');
      if (data.account_name !== undefined && (typeof data.account_name !== 'string' || !/^[\p{L}\p{N} _.@-]{1,64}$/u.test(data.account_name))) throw denied('账号名最多 64 个字符，只能包含文字、数字、空格和 _.@-');
      const hosted = data.hosted === true;
      const port = hosted ? cfg.listen.port : (data.port === undefined || data.port === 0 ? 8787 : data.port);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) throw denied('端口必须是 1024-65535 的整数');
      const publicBase = hosted ? b.bridgeBaseUrl(cfg) : data.public_base_url;
      if (!hosted && ![`http://mirasim-${data.profile}:${port}`, `http://127.0.0.1:${port}`].includes(publicBase)) throw denied('桥接器地址只能是本机或同一 Docker 网络内的该 profile 地址');
      let credential;
      try { credential = importCredential(data.credential); } catch (err) { throw denied(err.message); }
      const profileCfg = profileConfig(cfg, data.profile, {
        'account-name': data.account_name, 'public-base-url': publicBase, 'group-id': groupId, port,
      });
      profileCfg.forward.failure_log = path.join(dir, 'requests.log');
      const item = { profile: data.profile, provider: 'import', hosted, fingerprint, stage: 'validating', expires: Date.now() + 15 * 60000, capture: { close() {} } };
      item.result = (async () => {
        if (await pathExists(dir)) throw denied('该 profile 已存在，原账号不会被覆盖');
        try { await verifyLogin({ access: credential.access_token }); }
        catch { throw denied('凭证校验未通过或连接失败，请检查有效期和网络；本次未自动刷新共享凭证'); }
        if (isClosed() || ctx.shuttingDown || Date.now() > item.expires) throw denied('导入已过期或服务正在停止');
        await fs.promises.mkdir(path.dirname(dir), { recursive: true, mode: 0o700 });
        try { await fs.promises.mkdir(dir, { mode: 0o700 }); }
        catch (err) { if (err.code === 'EEXIST') throw denied('该 profile 已存在，原账号不会被覆盖'); throw err; }
        try {
          await fs.promises.writeFile(path.join(dir, 'setting.json'), JSON.stringify(credential, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
          await fs.promises.writeFile(path.join(dir, 'config.json'), JSON.stringify(profileCfg, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
        } catch {
          await cleanupProfileDir(dir);
          throw denied('凭证验证通过，但保存 profile 失败；原账号未修改');
        }
        item.stage = 'saved';
        return { profile: data.profile, saved: true, hosted, account_name: profileCfg.sub2api.account_name };
      })().catch((err) => { item.stage = 'failed'; sessions.delete(importId); throw err; });
      sessions.set(importId, item);
      return item.result;
    },

    async 'login/cancel'(data) {
      if (typeof data.id !== 'string' || !data.id || data.id.length > 128) return { cancelled: true };
      const item = sessions.get(data.id);
      if (!item) return { cancelled: true };
      if (item.stage === 'saved') return { stage: 'saved', ...await item.result };
      if (item.stage === 'validating') throw denied('正在校验并保存，请等待完成后再操作');
      item.capture.close(); sessions.delete(data.id); return { cancelled: true };
    },

    async 'login/start'(data) {
      if (starting) throw denied('正在发起登录，请稍候');
      ensureSessionCapacity('待完成登录过多，请稍后重试');
      const provider = data.provider === undefined ? 'google' : data.provider;
      if (!['google', 'github', 'email'].includes(provider)) throw denied('登录方式只能选择 google、github 或 email');
      if (provider === 'email' && Date.now() < nextEmailAt) throw denied('发送验证码需间隔至少 60 秒');
      // Two very different operations share this endpoint:
      //   renew=false (default) — create a brand new profile; never overwrite.
      //   renew=true            — replace the credentials of an EXISTING profile
      //                           whose refresh token is dead. Same account, same
      //                           sub2 name, same group; only setting.json changes.
      const renew = data.renew === true;
      const isMain = data.profile === 'main';
      if (typeof data.profile !== 'string' || (isMain && !renew) || (!isMain && !PROFILE_RE.test(data.profile))) {
        throw denied('profile 名称无效');
      }
      if ([...sessions.values()].some((s) => s.profile === data.profile && !['failed', 'saved'].includes(s.stage))) throw denied('这个 profile 已有待完成登录');
      // The main account's credential lives where relay.setting_json points, not in
      // profiles/main. Hosted profiles live under profiles/<name>.
      const dir = isMain ? null : profileDirectory(rootOf(cfg), data.profile);
      // Empty form fields arrive as 0; treat them as "not specified".
      const groupId = (data.group_id === 0 || data.group_id === null) ? undefined : data.group_id;
      const hosted = renew ? true : data.hosted === true;
      const port = hosted ? cfg.listen.port : (data.port === undefined || data.port === 0 ? 8787 : data.port);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) throw denied('端口必须是 1024-65535 的整数');
      // sub2api will send user prompts and this profile's secret to public_base_url: allow only this host's own endpoints.
      // 托管账号复用本 bridge 的对外地址（sub2api 按密钥区分账号，不需要新地址）。
      const publicBase = hosted ? b.bridgeBaseUrl(cfg) : data.public_base_url;
      if (!hosted && ![`http://mirasim-${data.profile}:${port}`, `http://127.0.0.1:${port}`].includes(publicBase)) throw denied('桥接器地址只能是本机或同一 Docker 网络内的该 profile 地址');
      if (data.account_name !== undefined && (typeof data.account_name !== 'string' || !/^[\p{L}\p{N} _.@-]{1,64}$/u.test(data.account_name))) throw denied('账号名最多 64 个字符，只能包含文字、数字、空格和 _.@-');
      if (groupId !== undefined && (!Number.isInteger(groupId) || groupId < 1)) throw denied('分组 ID 必须是正整数');
      const normalizedEmail = provider === 'email' ? (typeof data.email === 'string' ? data.email.trim() : '') : undefined;
      if (provider === 'email' && !validEmail(normalizedEmail)) throw denied('请输入有效邮箱地址');
      starting = true;
      let profileCfg;
      let capture;
      try {
        if (!renew && dir && await pathExists(dir)) throw denied('该 profile 已存在，原账号不会被覆盖');
        if (renew && isMain) {
          const target = b.relaySettingPath(cfg);
          if (!(await pathExists(target))) throw denied('主账号凭证文件不存在，请按新增账号导入');
        }
        if (renew && !isMain) {
          if (!(await pathExists(path.join(dir, 'config.json')))) throw denied('这个 profile 不存在，无法重新登录；请新增账号');
          if (ctx.hub && !ctx.hub.get(data.profile) && !cfg.accounts?.hosted?.includes(data.profile)) {
            throw denied('只能为已托管的账号重新登录；未托管的 profile 请按新增账号处理');
          }
        }
        if (renew) {
          // Reuse the existing profile config verbatim so a re-login cannot silently
          // change the account's name, group, port or limits.
          if (!isMain) {
            try { profileCfg = JSON.parse((await fs.promises.readFile(path.join(dir, 'config.json'), 'utf8')).replace(/^\uFEFF/, '')); }
            catch { throw denied('现有 profile 的配置文件无法读取；请先修复该文件'); }
          } else {
            profileCfg = { sub2api: { account_name: cfg.sub2api.account_name } };
          }
        } else {
          profileCfg = profileConfig(cfg, data.profile, {
            'account-name': data.account_name, 'public-base-url': publicBase, 'group-id': groupId, port,
          });
          profileCfg.forward.failure_log = path.join(dir, 'requests.log');
        }
        if (provider === 'email') nextEmailAt = Date.now() + 60000;
        capture = provider === 'email'
          ? await beginEmailLogin({ authUrl: cfg.relay.auth_url, email: normalizedEmail })
          : await beginLogin({ authUrl: cfg.relay.auth_url, provider });
        if (isClosed() || ctx.shuttingDown) { capture.close(); throw denied('服务正在停止'); }
      } finally { starting = false; }
      const id = crypto.randomBytes(24).toString('hex');
      const item = {
        capture, profile: data.profile, provider, email: normalizedEmail, hosted, renew,
        expires: Date.now() + 15 * 60000, stage: 'waiting',
      };
      item.result = capture.result.then(async (tokens) => {
        item.stage = 'validating'; await verifyLogin(tokens);
        if (isClosed() || ctx.shuttingDown || Date.now() > item.expires) throw denied('登录过期或服务正在停止');
        const credential = createCredential(tokens);
        const serialized = JSON.stringify(credential, null, 2) + '\n';
        if (renew) {
          const target = isMain ? b.relaySettingPath(cfg) : path.join(dir, 'setting.json');
          await fs.promises.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
          // Keep the previous credential aside with strict 0600 permissions as a
          // corrupt-file escape hatch, then atomically replace the live file.
          try {
            const prevBytes = await fs.promises.readFile(target);
            await writeAtomic0600(path.join(path.dirname(target), 'setting.previous.json'), prevBytes);
          } catch (readErr) {
            if (readErr.code !== 'ENOENT') throw readErr;
          }
          await writeAtomic0600(target, serialized);
          // The running client still holds the dead ticket and the old tokens.
          // Pick up the new credential without restarting the bridge.
          const acctCfg = isMain ? cfg : ctx.hub?.get(data.profile)?.cfg;
          const relay = acctCfg && b.getRelay ? b.getRelay(acctCfg) : null;
          if (relay && typeof relay.reloadCredential === 'function') {
            try { relay.reloadCredential(); } catch { /* the next request re-reads the file */ }
          }
        } else {
          await fs.promises.mkdir(path.dirname(dir), { recursive: true, mode: 0o700 });
          await fs.promises.mkdir(dir, { mode: 0o700 });
          try {
            await fs.promises.writeFile(path.join(dir, 'setting.json'), serialized, { flag: 'wx', mode: 0o600 });
            await fs.promises.writeFile(path.join(dir, 'config.json'), JSON.stringify(profileCfg, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
          } catch (writeErr) {
            await cleanupProfileDir(dir);
            throw writeErr;
          }
        }
        item.stage = 'saved';
        return { profile: data.profile, saved: true, renew, hosted, account_name: profileCfg.sub2api?.account_name || null };
      }).catch(() => {
        item.stage = 'failed';
        throw denied(renew ? '重新登录未完成或保存失败，原凭证未被修改' : '登录未完成或保存失败，原账号未修改');
      }).finally(() => capture.close());
      item.result.catch(() => {});
      sessions.set(id, item);
      return { id, url: capture.url, provider, hosted, renew, expires_at: new Date(item.expires).toISOString() };
    },

    async 'login/status'(data) {
      if (typeof data.id !== 'string' || !data.id || data.id.length > 128) throw denied('登录已过期或服务已重启，请重新发起');
      const item = sessions.get(data.id);
      if (!item) throw denied('登录已过期或服务已重启，请重新发起');
      return {
        stage: item.stage, profile: item.profile, provider: item.provider, hosted: item.hosted,
        saved: item.stage === 'saved', ...(item.stage === 'saved' ? await item.result : {}),
      };
    },

    async 'login/complete'(data) {
      if (typeof data.id !== 'string' || !data.id || data.id.length > 128) throw denied('登录已过期或服务已重启，请重新发起');
      const item = sessions.get(data.id);
      if (!item) throw denied('登录已过期或服务已重启，请重新发起');
      if (item.provider === 'import') return item.result;
      if (item.stage === 'waiting') {
        if (item.provider === 'email') {
          try { await item.capture.submit(data.code); }
          catch (err) {
            const msg = typeof err?.message === 'string' ? err.message : '';
            throw denied(msg.includes('HTTP') ? '验证码错误或已过期，请重试' : redactError(err, '验证码校验失败，请重试'));
          }
        } else if (item.capture.settled !== 'resolved') {
          if (typeof data.callback !== 'string' || data.callback.length > 150000) throw denied('请粘贴完整回调地址');
          if (typeof item.capture.accept !== 'function') throw denied('回调地址不属于本次登录，或已失效');
          try { item.capture.accept(data.callback); }
          catch (err) {
            if (item.capture.settled === 'resolved') return item.result;
            throw denied('回调地址不属于本次登录，或已失效');
          }
        }
      }
      return item.result;
    },
  };
}

module.exports = { registerLoginHandlers };
