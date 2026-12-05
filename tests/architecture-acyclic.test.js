'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');

function stripComments(source) {
  return source
    .replace(/\/\/[^\n]*/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '');
}

function localRequires(rel) {
  const source = stripComments(fs.readFileSync(path.join(root, rel), 'utf8'));
  const deps = [];
  for (const m of source.matchAll(/require\(\s*['"](\.[^'"]*)['"]\s*\)/g)) {
    const from = path.posix.dirname(rel);
    const base = path.posix.normalize(path.posix.join(from, m[1]));
    for (const candidate of [base, base + '.js', base + '/index.js']) {
      const full = path.join(root, candidate);
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        deps.push(candidate);
        break;
      }
    }
  }
  return [...new Set(deps)];
}

test('backend and script require graph is a strict DAG with zero circular dependencies', () => {
  const libFiles = fs.readdirSync(path.join(root, 'lib'))
    .filter((f) => f.endsWith('.js'))
    .map((f) => `lib/${f}`);
  const nodes = [
    'mirasim-bridge.js',
    ...libFiles,
    'scripts/account-login.js',
    'scripts/container-config.js',
    'scripts/deployment.js',
  ];

  const graph = new Map();
  for (const node of nodes) {
    graph.set(node, localRequires(node));
  }

  // DFS cycle detection
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const state = new Map();
  const stack = [];
  const cycles = [];

  function dfs(u) {
    state.set(u, GRAY);
    stack.push(u);
    for (const v of graph.get(u) || []) {
      const s = state.get(v) || WHITE;
      if (s === GRAY) {
        const idx = stack.indexOf(v);
        cycles.push([...stack.slice(idx), v].join(' -> '));
      } else if (s === WHITE) {
        dfs(v);
      }
    }
    stack.pop();
    state.set(u, BLACK);
  }

  for (const node of nodes) {
    if ((state.get(node) || WHITE) === WHITE) dfs(node);
  }

  assert.deepEqual(cycles, [], 'Circular require edges detected:\n  ' + cycles.join('\n  '));
});

test('lib/panel.js and scripts/* do not import mirasim-bridge.js, and lib/clients.js does not import sub2api', () => {
  for (const rel of [
    'lib/panel.js',
    'scripts/account-login.js',
    'scripts/container-config.js',
    'scripts/deployment.js',
  ]) {
    const deps = localRequires(rel);
    assert.ok(!deps.includes('mirasim-bridge.js'), `${rel} must not require mirasim-bridge.js`);
  }
  const clientDeps = localRequires('lib/clients.js');
  assert.ok(!clientDeps.includes('lib/sub2api.js'), 'lib/clients.js must not import lib/sub2api.js');
  assert.ok(!clientDeps.includes('lib/accounts.js'), 'lib/clients.js must not import lib/accounts.js');
  assert.ok(!clientDeps.includes('lib/panel.js'), 'lib/clients.js must not import lib/panel.js');
  assert.ok(!clientDeps.includes('lib/proxy.js'), 'lib/clients.js must not import lib/proxy.js');
  const libFiles = fs.readdirSync(path.join(root, 'lib')).filter((f) => f.endsWith('.js')).map((f) => `lib/${f}`);
  for (const rel of libFiles) {
    const bad = localRequires(rel).filter((dep) => dep.startsWith('scripts/'));
    assert.deepEqual(bad, [], `${rel} must not depend upward on scripts/*`);
  }
});

test('lib/session-backend.js is not loaded on require(mirasim-bridge) or relay resolveTarget', (t) => {
  const os = require('node:os');
  const crypto = require('node:crypto');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-arch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const settingFile = path.join(dir, 'setting.json');
  const key = crypto.generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' });
  fs.writeFileSync(settingFile, JSON.stringify({
    type: 'mirasim',
    access_token: 'tok-access',
    refresh_token: 'tok-refresh',
    device_private_key: key,
    expired: new Date(Date.now() + 3600000).toISOString(),
  }));

  const out = execFileSync(
    process.execPath,
    [
      '-e',
      [
        'const b = require("./mirasim-bridge");',
        'const sbPath = require.resolve("./lib/session-backend");',
        'const loadedBefore = Boolean(require.cache[sbPath]);',
        'const cfg = b.deepMerge({}, b.DEFAULT_CONFIG);',
        'cfg.backend = "relay";',
        `cfg.relay.setting_json = ${JSON.stringify(settingFile)};`,
        'const t = b.resolveTarget(cfg);',
        'const loadedAfterRelay = Boolean(require.cache[sbPath]);',
        'console.log(JSON.stringify({ loadedBefore, kind: t?.kind || null, loadedAfterRelay }));',
      ].join(' '),
    ],
    { cwd: root, encoding: 'utf8' }
  ).trim();
  assert.deepEqual(JSON.parse(out), { loadedBefore: false, kind: 'relay', loadedAfterRelay: false });
});

test('mirasim-bridge preserves shared mutable references and lazy resolveAgentEnv', () => {
  const bridge = require('../mirasim-bridge');
  const sub2api = require('../lib/sub2api');
  const clients = require('../lib/clients');
  assert.strictEqual(bridge.s2, sub2api.s2);
  assert.strictEqual(bridge.targetCache, clients.targetCache);
  assert.equal(typeof bridge.resolveAgentEnv, 'function');
  const env = bridge.resolveAgentEnv('env ANTHROPIC_BASE_URL=http://127.0.0.1:9001 ANTHROPIC_AUTH_TOKEN=tok claude', 0);
  assert.equal(env.base_port, 9001);
  assert.equal(env.token_source, 'cmdline');
});
