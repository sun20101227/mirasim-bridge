'use strict';
// Independent OAuth session; never reads/writes the desktop setting.json and
// never calls logout/revoke. Reference: cpa-plugin-mirasim OAuth flow (MIT).
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { RelayClient, request, readText, validateEndpoint, parseCredential } = require('./relay');
const { profileConfig } = require('./config');

function profileDirectory(root, name) {
  if (typeof name !== 'string' || !/^[a-z][a-z0-9_-]{0,39}$/.test(name)) throw Error('profile 必须以小写字母开头，仅含字母/数字/_/-，最长 40 字符');
  return path.join(path.resolve(root), 'profiles', name);
}

function parseCallback(value, expected) {
  let u, target;
  try { u = new URL(value); target = new URL(expected); } catch { throw Error('无效的登录回调地址'); }
  if (u.origin !== target.origin || u.pathname !== target.pathname || u.username || u.password) throw Error('回调地址不属于本次登录');
  const q = u.searchParams;
  if (q.getAll('state').length !== 1 || q.get('state') !== target.searchParams.get('state')) throw Error('登录 state 不匹配');
  if (q.has('error')) throw Error('Mirasim 拒绝本次登录');
  const access = q.get('access_token'), refresh = q.get('refresh_token');
  const valid = (s) => typeof s === 'string' && s.length > 0 && s.length <= 65536 && !/[\s\0]/.test(s);
  if (q.getAll('access_token').length !== 1 || q.getAll('refresh_token').length !== 1 || !valid(access) || !valid(refresh)) throw Error('回调缺少有效且可续期的凭证');
  return { access, refresh };
}

function createCredential(tokens, now = Date.now()) {
  const key = crypto.generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' });
  const raw = { type: 'mirasim', access_token: tokens.access, refresh_token: tokens.refresh,
    device_private_key: key, expired: new Date(now + 30 * 60000).toISOString() };
  parseCredential(raw);
  return raw;
}

// Accept the portable desktop/CLI JSON formats, but copy only the three
// credentials needed by RelayClient. Metadata such as plan, email, admin_url,
// refresh cadence and disabled flags is deliberately not trusted or persisted.
function importCredential(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('凭证 JSON 必须是对象');
  if (raw.type !== undefined && raw.type !== 'mirasim') throw Error('只支持 Mirasim 凭证文件');
  const cpa = raw.type === 'mirasim' || Object.hasOwn(raw, 'access_token') || Object.hasOwn(raw, 'device_private_key');
  let access, refresh, device, expired;
  if (cpa) {
    access = raw.access_token; refresh = raw.refresh_token; device = raw.device_private_key; expired = raw.expired;
  } else if (raw.auth && typeof raw.auth === 'object' && raw.device && typeof raw.device === 'object') {
    access = raw.auth.token; refresh = raw.auth.refreshToken; device = raw.device.privateKey;
    const timestamp = raw.auth.exp == null ? null : Number(raw.auth.exp) * 1000;
    if (timestamp !== null && (!Number.isFinite(timestamp) || timestamp < 0 || timestamp > 8640000000000000)) throw Error('凭证过期时间无效');
    expired = timestamp ? new Date(timestamp).toISOString() : raw.expired;
  } else throw Error('凭证 JSON 格式不支持：需要 access_token/device_private_key 或 auth/device');
  if ([access, refresh, device].some(v => typeof v === 'string' && v.startsWith('mrs1:'))) throw Error('这是设备加密凭证，请先在原登录设备导出明文 portable JSON');
  if (![access, refresh].every(v => typeof v === 'string' && v.length > 0 && v.length <= 32000 && /^[\x21-\x7e]+$/.test(v))) throw Error('需要有效的访问令牌和刷新令牌，请重新导出完整凭证');
  if (typeof device !== 'string' || device.length > 8192) throw Error('设备私钥无效');
  if (expired != null && (typeof expired !== 'string' || expired.length > 64 || !Number.isFinite(Date.parse(expired)))) throw Error('凭证过期时间无效');
  const credential = { type: 'mirasim', storage_version: 1, access_token: access, refresh_token: refresh, device_private_key: device };
  if (expired != null) credential.expired = new Date(expired).toISOString();
  try { parseCredential(credential); } catch { throw Error('Mirasim 凭证或 Ed25519 设备私钥无效'); }
  return credential;
}

async function startLogin({ authUrl = 'https://auth.mirasim.ai', provider = 'google', timeoutMs = 15 * 60000, port = 0 } = {}) {
  if (provider === 'email') throw Error('邮箱登录请使用验证码流程');
  validateEndpoint(authUrl);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw Error('Invalid OAuth callback port');
  if (!/^[a-z][a-z0-9_-]{0,63}$/.test(provider)) throw Error('Invalid OAuth provider');
  const discovery = await request(new URL(authUrl.replace(/\/$/, '') + '/auth/oauth/providers'), { totalTimeout: 10000 });
  const raw = await readText(discovery, 65536);
  let providers; try { providers = JSON.parse(raw).providers; } catch { /* below */ }
  if (discovery.statusCode !== 200 || !Array.isArray(providers) || !providers.includes(provider)) throw Error('Mirasim 当前未提供所选登录方式');
  let resolveResult, rejectResult, callback, used = false, timer;
  const result = new Promise((r, j) => { resolveResult = r; rejectResult = j; });
  // Attach a handler now: timeout may happen while an operator is reading output.
  result.catch(() => {});
  const accept = (value) => {
    if (used) throw Error('本次登录已结束');
    const tokens = parseCallback(value, callback);
    used = true; clearTimeout(timer); resolveResult(tokens); return true;
  };
  const server = http.createServer({ maxHeaderSize: 150000 }, (req, res) => {
    res.setHeader('cache-control', 'no-store'); res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('content-type', 'text/plain; charset=utf-8');
    res.setHeader('content-security-policy', "default-src 'none'; frame-ancestors 'none'");
    if (req.method !== 'GET') { res.writeHead(405); return res.end('GET required'); }
    try { accept(new URL(req.url, new URL(callback).origin).href); res.end('登录凭证已收到，可以关闭此页面；请返回终端查看保存结果。'); }
    catch { res.writeHead(400); res.end('回调无效或已使用。请返回终端检查本次登录。'); }
  });
  server.headersTimeout = 15000; server.requestTimeout = 15000;
  await new Promise((r, j) => { server.once('error', j); server.listen(port, '127.0.0.1', r); });
  callback = `http://127.0.0.1:${server.address().port}/callback/${crypto.randomBytes(24).toString('hex')}?state=${crypto.randomBytes(32).toString('hex')}`;
  const url = new URL(authUrl.replace(/\/$/, '') + '/auth/oauth/' + provider + '/login');
  url.searchParams.set('redirect_uri', callback); url.searchParams.set('state', new URL(callback).searchParams.get('state'));
  timer = setTimeout(() => { used = true; rejectResult(Error('登录等待超时，请重新发起')); server.close(); server.closeAllConnections(); }, timeoutMs);
  return { url: url.href, callback, result, accept,
    close() { clearTimeout(timer); if (!used) { used = true; rejectResult(Error('登录已取消')); } server.close(); server.closeAllConnections(); } };
}

function validEmail(value) {
  return typeof value === 'string' && value.length <= 320 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

async function authJson(authUrl, route, payload) {
  const body = Buffer.from(JSON.stringify(payload));
  const response = await request(new URL(authUrl.replace(/\/$/, '') + route), {
    method: 'POST', headers: { 'content-type': 'application/json', 'content-length': body.length }, body,
    headersTimeout: 15000, idleTimeout: 15000, totalTimeout: 20000,
  });
  const raw = await readText(response, 128 * 1024);
  let data = null;
  try { data = JSON.parse(raw); } catch { /* use a generic error below */ }
  if (response.statusCode < 200 || response.statusCode >= 300) {
    const status = response.statusCode;
    const message = status === 429 ? '请求过于频繁，请稍后再试' : status >= 500 ? 'Mirasim 邮箱服务暂不可用，请稍后重试'
      : route === '/auth/verify' ? '验证码错误或已过期，请重试' : 'Mirasim 拒绝发送验证码，请检查邮箱后重试';
    const err = Error(message);
    err.status = response.statusCode; throw err;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('Mirasim 邮箱登录响应格式错误');
  return data;
}

// The desktop client uses /auth/code and /auth/verify for email OTP login;
// this is separate from /auth/oauth/providers and the browser callback flow.
async function startEmailLogin({ authUrl = 'https://auth.mirasim.ai', email, timeoutMs = 15 * 60000 } = {}) {
  validateEndpoint(authUrl);
  email = typeof email === 'string' ? email.trim() : email;
  if (!validEmail(email)) throw Error('请输入有效邮箱地址');
  await authJson(authUrl, '/auth/code', { email });
  let used = false, timer, submitting = false, attempts = 0;
  let resolveResult, rejectResult;
  const result = new Promise((resolve, reject) => { resolveResult = resolve; rejectResult = reject; });
  result.catch(() => {});
  const submit = async (code) => {
    if (used) throw Error('本次邮箱登录已结束');
    if (submitting) throw Error('验证码正在校验');
    if (attempts >= 5) { used = true; clearTimeout(timer); rejectResult(Error('验证码尝试过多')); throw Error('验证码尝试过多，请重新发起'); }
    if (typeof code !== 'string' || !/^\d{4,12}$/.test(code.trim())) throw Error('验证码格式无效');
    submitting = true; attempts++;
    try {
    const data = await authJson(authUrl, '/auth/verify', { email, code: code.trim() });
    if (used) throw Error('本次邮箱登录已结束');
    if (![data.access_token, data.refresh_token].every(v => typeof v === 'string' && v.length > 0 && v.length <= 65536 && !/[\s\0]/.test(v))) {
      used = true; clearTimeout(timer); rejectResult(Error('邮箱登录响应缺少完整可续期凭证，请重新登录'));
      throw Error('邮箱登录响应缺少完整可续期凭证，请重新登录');
    }
    used = true; clearTimeout(timer);
    resolveResult({ access: data.access_token, refresh: typeof data.refresh_token === 'string' ? data.refresh_token : undefined });
    return { access: data.access_token, refresh: typeof data.refresh_token === 'string' ? data.refresh_token : undefined };
    } catch (err) {
      if (!used && attempts >= 5) { used = true; clearTimeout(timer); rejectResult(Error('验证码尝试过多，请重新发送')); }
      throw err;
    } finally { submitting = false; }
  };
  timer = setTimeout(() => { used = true; rejectResult(Error('邮箱验证码登录等待超时，请重新发送')); }, timeoutMs);
  return {
    email, result, submit,
    close() { clearTimeout(timer); if (!used) { used = true; rejectResult(Error('邮箱登录已取消')); } },
  };
}

// Hide pasted token URL in an interactive terminal; do not put it in shell history.
function manualInput(onLine, input = process.stdin, output = process.stdout) {
  if (!input.isTTY || typeof input.setRawMode !== 'function') return () => {};
  let line = '';
  const wasRaw = input.isRaw;
  input.setRawMode(true); input.resume();
  const handle = (data) => {
    for (const c of data.toString('utf8')) {
      if (c === '\u0003') { onLine(null); return; }
      if (c === '\r' || c === '\n') { if (line) { const value = line; line = ''; output.write('\n'); onLine(value); } }
      else if (c === '\u007f' || c === '\b') line = line.slice(0, -1);
      else if (c >= ' ' && line.length < 150000) line += c;
    }
  };
  input.on('data', handle);
  return () => { line = ''; input.removeListener('data', handle); input.setRawMode(Boolean(wasRaw)); input.pause(); };
}

function listProfiles(root) {
  const directory = path.join(root, 'profiles');
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, { withFileTypes: true }).filter((f) => f.isDirectory() && /^[a-z][a-z0-9_-]{0,39}$/.test(f.name)).map((f) => {
    const dir = profileDirectory(root, f.name);
    return { profile: f.name, credential_saved: fs.existsSync(path.join(dir, 'setting.json')), configured: fs.existsSync(path.join(dir, 'config.json')) };
  });
}

async function login(base, flags, { output = process.stdout } = {}) {
  if (base.backend !== 'relay') throw Error('独立账号登录需要 backend=relay');
  const root = path.dirname(path.resolve(base._config_path || path.join(__dirname, '../config.json')));
  const dir = profileDirectory(root, flags.profile);
  if (fs.existsSync(dir)) throw Error('profile 已存在；请使用新名称，原凭证不会被覆盖');
  const cfg = profileConfig(base, flags.profile, flags);
  cfg.forward.failure_log = path.join(dir, 'requests.log');
  if ((flags.provider || 'google') === 'email') {
    const readline = require('node:readline/promises');
    const input = readline.createInterface({ input: process.stdin, output });
    let capture;
    try {
      const email = (flags.email || await input.question('邮箱：')).trim();
      capture = await startEmailLogin({ authUrl: cfg.relay.auth_url, email });
      output.write('验证码已发送到邮箱。\n');
      const code = (await input.question('验证码：')).trim();
      const tokens = await capture.submit(code);
      const credential = createCredential(tokens);
      const response = await request(new URL(cfg.relay.auth_url.replace(/\/$/, '') + '/auth/me'), {
        headers: { authorization: 'Bearer ' + tokens.access }, totalTimeout: 15000 });
      await readText(response, 1024 * 1024);
      if (response.statusCode !== 200) throw Error(`登录凭证校验 HTTP ${response.statusCode}；原账号未修改`);
      fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 }); fs.mkdirSync(dir, { mode: 0o700 });
      fs.writeFileSync(path.join(dir, 'setting.json'), JSON.stringify(credential, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(cfg, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      output.write(`已保存独立 profile: ${flags.profile}；原账号和桌面配置未修改。\n新 sub2api 账号名: ${cfg.sub2api.account_name}\n`);
      return { profile: flags.profile, relay_ready: false };
    } finally { capture?.close(); input.close(); }
  }
  const capture = await startLogin({ authUrl: cfg.relay.auth_url, provider: flags.provider || 'google',
    port: flags['callback-port'] === undefined ? 0 : Number(flags['callback-port']) });
  const finishInput = manualInput((line) => {
    if (line === null) { capture.close(); return; }
    try { capture.accept(line); } catch (err) { output.write(err.message + '\n请重新粘贴本次登录的完整回调地址（输入隐藏）：\n'); }
  }, process.stdin, output);
  const cancel = () => capture.close();
  process.once('SIGINT', cancel); process.once('SIGTERM', cancel);
  output.write(`请在浏览器的无痕窗口打开下面的地址，使用 ${flags.provider || 'google'} 登录新的 Mirasim 账号。无需退出桌面原账号。\n`
    + capture.url + '\n\n若服务器/容器的回调打不开，把浏览器最终地址粘贴到本终端并回车（输入隐藏）。\n不要把含 token 的回调地址发给别人。等待最多 15 分钟。\n');
  try {
    const tokens = await capture.result;
    const credential = createCredential(tokens);
    // Validate the actual authenticated identity before storing a login. Error
    // responses are never reflected into the terminal (may contain credentials).
    const response = await request(new URL(cfg.relay.auth_url.replace(/\/$/, '') + '/auth/me'), {
      headers: { authorization: 'Bearer ' + tokens.access }, totalTimeout: 15000 });
    await readText(response, 1024 * 1024);
    if (response.statusCode !== 200) throw Error(`登录凭证校验 HTTP ${response.statusCode}；原账号未修改`);
    fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
    fs.mkdirSync(dir, { mode: 0o700 }); // exclusive: another login cannot overwrite this one
    const credentialFile = path.join(dir, 'setting.json');
    fs.writeFileSync(credentialFile, JSON.stringify(credential, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    // A relay availability problem must not discard a successful OAuth login.
    let relayReady = false;
    try {
      const relay = new RelayClient({ ...cfg.relay, setting_json: credentialFile });
      const res = await relay.request({ path: '/v1/models', signal: AbortSignal.timeout(20000) });
      const data = JSON.parse(await readText(res));
      relayReady = res.statusCode === 200 && (Array.isArray(data) || Array.isArray(data?.data) || Array.isArray(data?.models));
    } catch { /* report separately, retain new credential */ }
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(cfg, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    output.write(`已保存独立 profile: ${flags.profile}；原账号和桌面配置未修改。\n新 sub2api 账号名: ${cfg.sub2api.account_name}\nrelay 检查: ${relayReady ? '通过' : '暂未通过，请使用新 profile 运行 doctor'}\n`);
    return { profile: flags.profile, relay_ready: relayReady };
  } finally {
    finishInput(); capture.close(); process.removeListener('SIGINT', cancel); process.removeListener('SIGTERM', cancel);
  }
}

module.exports = { profileDirectory, parseCallback, createCredential, importCredential, startLogin, startEmailLogin, validEmail, manualInput, listProfiles, login };
