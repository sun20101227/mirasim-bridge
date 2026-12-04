'use strict';
// Reproducible proxy hot-path benchmark covering Scenarios A–E (SPEC.md §6.2)
// and optional `--baseline` comparison matching BASELINE.md.
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const repo = path.resolve(__dirname, '..');
const b = require(path.join(repo, 'mirasim-bridge'));
const { ensurePanelKey } = require(path.join(repo, 'lib/panel'));

const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const close = (s) => new Promise((r) => { s.close(r); s.closeAllConnections?.(); });

function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((a, x) => a + x, 0);
  const pct = (p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
  return {
    count: sorted.length,
    mean_ms: +(sum / sorted.length).toFixed(3),
    p50_ms: +pct(0.50).toFixed(3),
    p95_ms: +pct(0.95).toFixed(3),
    p99_ms: +pct(0.99).toFixed(3),
    min_ms: +sorted[0].toFixed(3),
    max_ms: +sorted[sorted.length - 1].toFixed(3),
  };
}

function httpPost(agent, port, reqPath, headers, bodyBuf) {
  return new Promise((resolve, reject) => {
    const t0 = process.hrtime.bigint();
    let ttftMs = null;
    const req = http.request(
      { host: '127.0.0.1', port, path: reqPath, method: 'POST', agent,
        headers: { ...headers, 'content-length': bodyBuf.length } },
      (res) => {
        let bytes = 0;
        res.on('data', (c) => {
          if (ttftMs === null) ttftMs = Number(process.hrtime.bigint() - t0) / 1e6;
          bytes += c.length;
        });
        res.on('end', () => {
          const ms = Number(process.hrtime.bigint() - t0) / 1e6;
          resolve({ status: res.statusCode, bytes, ms, ttftMs: ttftMs ?? ms });
        });
      }
    );
    req.on('error', reject);
    req.end(bodyBuf);
  });
}

async function runPool(total, conc, fn) {
  let idx = 0;
  const results = new Array(total);
  const t0 = process.hrtime.bigint();
  await Promise.all(Array.from({ length: conc }, async () => {
    while (true) {
      const i = idx++;
      if (i >= total) return;
      results[i] = await fn(i);
    }
  }));
  const elapsedMs = Number(process.hrtime.bigint() - t0) / 1e6;
  return { results, elapsedMs, rps: +(total / (elapsedMs / 1000)).toFixed(1) };
}

function buildResponsesHistoryPayload(targetBytes) {
  const input = [];
  let size = 0;
  let i = 0;
  const chunk = 'reasoning-and-tool-payload-' + 'x'.repeat(512);
  while (size < targetBytes) {
    const item = i % 2 === 0
      ? { type: 'reasoning', id: `rs_${i}`, encrypted_content: chunk, summary: [] }
      : { type: 'function_call', id: `fc_${i}`, call_id: `call_${i}`, name: 'lookup', arguments: JSON.stringify({ q: chunk }) };
    input.push(item);
    size += chunk.length + 120;
    i++;
  }
  return Buffer.from(JSON.stringify({
    model: 'gpt-6-astra',
    stream: false,
    input,
    tools: [{ type: 'namespace', name: 'functions', tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object' } }] }],
  }));
}

async function main() {
  const includeBaseline = process.argv.includes('--baseline');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-r5-bench-'));

  const sse200Head = `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_200', type: 'message', role: 'assistant', model: 'claude-haiku-5-5', usage: { input_tokens: 10, output_tokens: 1 } } })}\n\n`;
  const sse200Body = Array.from({ length: 198 }, (_, i) =>
    `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `t${i} ` } })}\n\n`
  ).join('') + `event: message_stop\ndata: {"type":"message_stop"}\n\n`;

  const sse10Head = `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_10', type: 'message', role: 'assistant', model: 'claude-haiku-5-5', usage: { input_tokens: 10, output_tokens: 1 } } })}\n\n`;
  const sse10Body = Array.from({ length: 8 }, (_, i) =>
    `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `tok${i} ` } })}\n\n`
  ).join('') + `event: message_stop\ndata: {"type":"message_stop"}\n\n`;

  const respSse = [
    `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_1', object: 'response', status: 'in_progress', model: 'gpt-6-astra', output: [] } })}\n\n`,
    `event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_r1', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] } })}\n\n`,
    `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_1', object: 'response', status: 'completed', model: 'gpt-6-astra', output: [{ type: 'message', id: 'msg_r1', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }], usage: { input_tokens: 100, output_tokens: 5 } } })}\n\n`,
  ].join('');

  const jsonOk = Buffer.from(JSON.stringify({
    id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-haiku-5-5',
    stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }],
    usage: { input_tokens: 10, output_tokens: 2 },
  }));

  let dropNextReused = false;
  const relay = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/v1/device/session') return res.end(JSON.stringify({ ticket: 'tkt', expiresIn: 600 }));
      if (dropNextReused) {
        dropNextReused = false;
        req.socket.destroy();
        return;
      }
      if (req.url === '/v1/responses') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        return res.end(respSse);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        if (body.max_tokens === 200) {
          res.write(sse200Head);
          res.end(sse200Body);
        } else {
          res.write(sse10Head);
          res.end(sse10Body);
        }
      } else {
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': jsonOk.length });
        res.end(jsonOk);
      }
    });
  });

  const origin = `http://127.0.0.1:${await listen(relay)}`;
  const cfg = b.deepMerge({}, b.DEFAULT_CONFIG);
  Object.assign(cfg, { backend: 'relay', bridge_secret: 'bench-secret', _config_path: path.join(dir, 'config.json') });
  cfg.relay = { ...cfg.relay, url: origin, auth_url: origin, setting_json: 'setting.json' };
  cfg.constraints.disabled_models = [];
  cfg.forward.max_concurrency = 16;
  cfg.forward.log_failures = false;
  fs.writeFileSync(cfg._config_path, JSON.stringify(cfg));
  const key = crypto.generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' });
  fs.writeFileSync(path.join(dir, 'setting.json'), JSON.stringify({
    type: 'mirasim', access_token: 'bench-access', refresh_token: 'bench-refresh',
    device_private_key: key, expired: new Date(Date.now() + 3600000).toISOString(),
  }));

  const panelKey = ensurePanelKey(cfg);
  const ctx = b.newAccountCtx('bench');
  const app = b.createBridgeServer(cfg, ctx, 'bench-secret', 16);
  const port = await listen(app);
  const clientAgent = new http.Agent({ keepAlive: true, maxSockets: 32 });

  const msg64K = Buffer.from(JSON.stringify({
    model: 'claude-haiku-5-5', max_tokens: 16,
    messages: [{ role: 'user', content: 'x'.repeat(64 * 1024) }],
  }));
  const resp512KJson = buildResponsesHistoryPayload(512 * 1024);
  const resp512KSse = Buffer.from(JSON.stringify({ ...JSON.parse(resp512KJson.toString('utf8')), stream: true }));
  const msg200Sse = Buffer.from(JSON.stringify({
    model: 'claude-haiku-5-5', max_tokens: 200, stream: true,
    messages: [{ role: 'user', content: 'hi' }],
  }));
  const msgSmall = Buffer.from(JSON.stringify({
    model: 'claude-haiku-5-5', max_tokens: 16,
    messages: [{ role: 'user', content: 'hi' }],
  }));
  const panelBody = Buffer.from('{}');
  const proxyHeaders = { 'x-api-key': 'bench-secret', 'content-type': 'application/json' };
  const panelHeaders = { 'x-panel-key': panelKey, 'content-type': 'application/json' };

  try {
    // Warmup
    await runPool(20, 4, () => httpPost(clientAgent, port, '/v1/messages', proxyHeaders, msgSmall));
    await runPool(10, 2, () => httpPost(clientAgent, port, '/v1/responses', proxyHeaders, resp512KJson));
    await runPool(20, 4, () => httpPost(clientAgent, port, '/__panel/status', panelHeaders, panelBody));

    // Scenario A: /v1/messages non-streaming (64 KB payload) at c=8
    const scenA = await runPool(400, 8, () => httpPost(clientAgent, port, '/v1/messages', proxyHeaders, msg64K));

    // Scenario B: /v1/responses large payload (512 KB) stream:false and stream:true at c=4
    const scenBJson = await runPool(60, 4, () => httpPost(clientAgent, port, '/v1/responses', proxyHeaders, resp512KJson));
    const scenBSse = await runPool(60, 4, () => httpPost(clientAgent, port, '/v1/responses', proxyHeaders, resp512KSse));

    // Scenario C: /v1/messages high-frequency SSE streaming (200 delta frames)
    const scenC = await runPool(100, 4, () => httpPost(clientAgent, port, '/v1/messages', proxyHeaders, msg200Sse));

    // Scenario D: Panel /__panel/status continuous polling (200 iterations, 0 readFileSync on .panel-key)
    const realRead = fs.readFileSync;
    let panelKeyReads = 0;
    const panelKeyFile = path.resolve(path.join(dir, '.panel-key'));
    fs.readFileSync = function (file, ...rest) {
      if (path.resolve(String(file)) === panelKeyFile) panelKeyReads++;
      return realRead.call(this, file, ...rest);
    };
    let scenD;
    try {
      scenD = await runPool(200, 1, () => httpPost(clientAgent, port, '/__panel/status', panelHeaders, panelBody));
    } finally {
      fs.readFileSync = realRead;
    }

    // Scenario E: Stale keep-alive socket recovery (20 forced stale-socket drops before headers)
    const staleResults = [];
    for (let i = 0; i < 20; i++) {
      await httpPost(clientAgent, port, '/v1/messages', proxyHeaders, msgSmall); // prime idle socket
      dropNextReused = true;
      staleResults.push(await httpPost(clientAgent, port, '/v1/messages', proxyHeaders, msgSmall));
    }

    const out = {
      node_version: process.version,
      platform: `${process.platform} ${process.arch}`,
      scenario_A_messages_64kb_c8: {
        ok: scenA.results.every((r) => r.status === 200),
        rps: scenA.rps,
        elapsed_ms: +scenA.elapsedMs.toFixed(1),
        ...stats(scenA.results.map((r) => r.ms)),
      },
      scenario_B_responses_512kb_json_c4: {
        ok: scenBJson.results.every((r) => r.status === 200),
        rps: scenBJson.rps,
        elapsed_ms: +scenBJson.elapsedMs.toFixed(1),
        ...stats(scenBJson.results.map((r) => r.ms)),
      },
      scenario_B_responses_512kb_sse_c4: {
        ok: scenBSse.results.every((r) => r.status === 200),
        rps: scenBSse.rps,
        elapsed_ms: +scenBSse.elapsedMs.toFixed(1),
        ...stats(scenBSse.results.map((r) => r.ms)),
      },
      scenario_C_sse_200_frames_c4: {
        ok: scenC.results.every((r) => r.status === 200),
        rps: scenC.rps,
        elapsed_ms: +scenC.elapsedMs.toFixed(1),
        total: stats(scenC.results.map((r) => r.ms)),
        ttft: stats(scenC.results.map((r) => r.ttftMs)),
      },
      scenario_D_panel_status_200_c1: {
        ok: scenD.results.every((r) => r.status === 200),
        panel_key_reads: panelKeyReads,
        rps: scenD.rps,
        elapsed_ms: +scenD.elapsedMs.toFixed(1),
        ...stats(scenD.results.map((r) => r.ms)),
      },
      scenario_E_stale_socket_recovery: {
        trials: staleResults.length,
        recovered: staleResults.filter((r) => r.status === 200).length,
        recovery_rate: +(staleResults.filter((r) => r.status === 200).length / staleResults.length).toFixed(3),
        ...stats(staleResults.map((r) => r.ms)),
      },
    };

    if (includeBaseline) {
      const msgStream10 = Buffer.from(JSON.stringify({
        model: 'claude-haiku-5-5', max_tokens: 16, stream: true, messages: [{ role: 'user', content: 'hi' }],
      }));
      await runPool(50, 4, () => httpPost(clientAgent, port, '/v1/messages', proxyHeaders, msgSmall));
      await runPool(50, 4, () => httpPost(clientAgent, port, '/v1/messages', proxyHeaders, msgStream10));
      await runPool(50, 4, () => httpPost(clientAgent, port, '/__panel/summary', panelHeaders, panelBody));

      const panelSeq = await runPool(500, 1, () => httpPost(clientAgent, port, '/__panel/summary', panelHeaders, panelBody));
      const panelConc = await runPool(500, 8, () => httpPost(clientAgent, port, '/__panel/summary', panelHeaders, panelBody));
      const nonStreamSeq = await runPool(500, 1, () => httpPost(clientAgent, port, '/v1/messages', proxyHeaders, msgSmall));
      const nonStreamConc8 = await runPool(1000, 8, () => httpPost(clientAgent, port, '/v1/messages', proxyHeaders, msgSmall));
      const streamSeq = await runPool(300, 1, () => httpPost(clientAgent, port, '/v1/messages', proxyHeaders, msgStream10));
      const streamConc8 = await runPool(600, 8, () => httpPost(clientAgent, port, '/v1/messages', proxyHeaders, msgStream10));

      out.baseline_comparison = {
        all_status_200: [panelSeq, panelConc, nonStreamSeq, nonStreamConc8, streamSeq, streamConc8].every((r) => r.results.every((x) => x.status === 200)),
        panel_summary_seq_500_c1: { rps: panelSeq.rps, elapsed_ms: +panelSeq.elapsedMs.toFixed(1), ...stats(panelSeq.results.map((r) => r.ms)) },
        panel_summary_conc_500_c8: { rps: panelConc.rps, elapsed_ms: +panelConc.elapsedMs.toFixed(1), ...stats(panelConc.results.map((r) => r.ms)) },
        proxy_nonstream_seq_500_c1: { rps: nonStreamSeq.rps, elapsed_ms: +nonStreamSeq.elapsedMs.toFixed(1), ...stats(nonStreamSeq.results.map((r) => r.ms)) },
        proxy_nonstream_conc_1000_c8: { rps: nonStreamConc8.rps, elapsed_ms: +nonStreamConc8.elapsedMs.toFixed(1), ...stats(nonStreamConc8.results.map((r) => r.ms)) },
        proxy_sse_stream_seq_300_c1: { rps: streamSeq.rps, elapsed_ms: +streamSeq.elapsedMs.toFixed(1), ...stats(streamSeq.results.map((r) => r.ms)) },
        proxy_sse_stream_conc_600_c8: { rps: streamConc8.rps, elapsed_ms: +streamConc8.elapsedMs.toFixed(1), ...stats(streamConc8.results.map((r) => r.ms)) },
      };
    }

    console.log(JSON.stringify(out, null, 2));
  } finally {
    clientAgent.destroy();
    await close(app);
    await close(relay);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
