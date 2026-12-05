'use strict';

const SPACE_POOLS = new Set(['space', 'personal']);
const SPACE_USER_ID = /^[A-Za-z0-9_-]{1,128}$/;

function registerSpaceHandlers(env) {
  const { b, pick, denied } = env;
  const redactError = typeof env.redactError === 'function' ? env.redactError : ((_err, fallback) => fallback);
  const parseJson = (body, message) => {
    try { return JSON.parse(body); }
    catch { throw denied(message); }
  };

  return {
    async 'space-credit'(data) {
      // Per-space credit, plus the list of every node with its balance in one call so
      // the console can show "which space should pay" without N round trips.
      const a = pick(data);
      if (!['relay', 'space'].includes(a.cfg.backend)) throw denied('空间额度需要 relay 或 space 后端');
      const node = data.node === undefined || data.node === '' ? null : data.node;
      if (node !== null && !b.isNodeId?.(node)) throw denied('节点 ID 无效');
      if (!node) {
        const seats = await b.fetchSpaceCredit(a.cfg, '/v2/machines/member-seats');
        if (seats.status !== 200) throw denied(`上游空间列表失败（HTTP ${seats.status}）`);
        const spaces = b.summarizeNodes(parseJson(seats.body, '上游空间列表格式异常'));
        // Balances are per node; fetch them with bounded concurrency and never let one
        // failure hide the list — a node that errors reports balance:null with a safe reason.
        const credits = new Array(spaces.length);
        let cursor = 0;
        const worker = async () => {
          while (cursor < spaces.length) {
            const idx = cursor++;
            const s = spaces[idx];
            try {
              const r = await b.fetchSpaceCredit(a.cfg, '/v2/machines/' + s.node_id + '/credit');
              if (r.status !== 200) { credits[idx] = { node_id: s.node_id, balance: null, error: `HTTP ${r.status}` }; continue; }
              credits[idx] = b.summarizeCredit(parseJson(r.body, '上游额度响应格式异常'));
            } catch (err) {
              credits[idx] = { node_id: s.node_id, balance: null, error: redactError(err, '额度查询失败') };
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(6, spaces.length) }, worker));
        const byNode = new Map(credits.map((c) => [c.node_id, c]));
        const rows = spaces.map((s) => ({ ...s, credit: byNode.get(s.node_id) || null }));
        if (typeof b.summarizeSpaceLedger === 'function') a.ctx.spaceCredit = b.summarizeSpaceLedger(rows);
        return { account: a.key, source: 'Mirasim /v2/machines/member-seats', spaces: rows };
      }
      const res = await b.fetchSpaceCredit(a.cfg, '/v2/machines/' + node + '/credit');
      if (res.status !== 200) throw denied(`上游额度查询失败（HTTP ${res.status}）`);
      return { account: a.key, source: 'Mirasim /v2/machines/<node>/credit', credit: b.summarizeCredit(parseJson(res.body, '上游额度响应格式异常')) };
    },

    async 'space-pool'(data) {
      // Which pool pays for a node. This moves money, so it requires an explicit
      // confirm flag from the console — never a background or retried call.
      const a = pick(data);
      if (!['relay', 'space'].includes(a.cfg.backend)) throw denied('空间额度需要 relay 或 space 后端');
      if (typeof data.node !== 'string' || !b.isNodeId?.(data.node)) throw denied('节点 ID 无效');
      if (data.confirm !== true) throw denied('切换付费额度来源需要显式确认');
      const mode = data.mode === undefined ? undefined : data.mode;
      const prefer = data.prefer === undefined ? undefined : data.prefer;
      if (mode === undefined && prefer === undefined) throw denied('需要 mode 或 prefer');
      if (mode !== undefined && !SPACE_POOLS.has(mode)) throw denied('mode 只能是 space 或 personal');
      if (prefer !== undefined && !SPACE_POOLS.has(prefer)) throw denied('prefer 只能是 space 或 personal');
      const applied = await b.setSpacePool(a.cfg, data.node, { mode, prefer });
      // Switching payer can immediately restore an account whose personal pool was exhausted.
      a.ctx.probeCooldownUntil = 0;
      a.ctx.nextSpaceCreditAt = 0;
      let credit = null;
      try {
        const after = await b.fetchSpaceCredit(a.cfg, '/v2/machines/' + data.node + '/credit');
        if (after.status === 200) credit = b.summarizeCredit(JSON.parse(after.body));
      } catch { /* billing change already succeeded; let the next refresh pick up the balance */ }
      return { account: a.key, node: data.node, applied, credit };
    },

    async 'space-members'(data) {
      const a = pick(data);
      if (!['relay', 'space'].includes(a.cfg.backend)) throw denied('空间管理需要 relay 或 space 后端');
      if (typeof data.node !== 'string' || !b.isNodeId?.(data.node)) throw denied('节点 ID 无效');
      return { account: a.key, ...(await b.fetchSpaceMembers(a.cfg, data.node)) };
    },

    async 'space-delete'(data) {
      // Irreversible. The console must send confirm:true and the space name typed by
      // the person; the name is checked against a fresh read, never the client's copy.
      const a = pick(data);
      if (!['relay', 'space'].includes(a.cfg.backend)) throw denied('空间管理需要 relay 或 space 后端');
      if (typeof data.node !== 'string' || !b.isNodeId?.(data.node)) throw denied('节点 ID 无效');
      if (data.confirm !== true) throw denied('删除空间需要显式确认');
      const seats = await b.fetchSpaceCredit(a.cfg, '/v2/machines/member-seats');
      if (seats.status !== 200) throw denied(`上游空间列表失败（HTTP ${seats.status}）`);
      const row = b.summarizeNodes(parseJson(seats.body, '上游空间列表格式异常')).find((s) => s.node_id === data.node);
      if (!row) throw denied('找不到这个空间，可能已经删除');
      if (!row.owner) throw denied('只有空间所有者能删除空间');
      const expected = row.name || row.node_id;
      if (typeof data.confirm_name !== 'string' || data.confirm_name.trim() !== expected) throw denied(`请输入空间名「${expected}」确认`);
      const out = await b.deleteSpace(a.cfg, data.node, row.kind);
      a.ctx.nextSpaceCreditAt = 0;
      a.ctx.spaceCredit = null;
      return { account: a.key, ...out, name: expected };
    },

    async 'space-transfer'(data) {
      // Hand the space to another member. start/cancel are the owner's; accept/decline
      // are the recipient's. Nothing changes until the recipient accepts.
      const a = pick(data);
      if (!['relay', 'space'].includes(a.cfg.backend)) throw denied('空间管理需要 relay 或 space 后端');
      if (typeof data.node !== 'string' || !b.isNodeId?.(data.node)) throw denied('节点 ID 无效');
      if (!['start', 'cancel', 'accept', 'decline'].includes(data.action)) throw denied('action 只能是 start / cancel / accept / decline');
      if (data.action === 'start') {
        if (data.confirm !== true) throw denied('转让空间需要显式确认');
        if (typeof data.to_user_id !== 'string' || !SPACE_USER_ID.test(data.to_user_id)) throw denied('接收人 ID 无效');
        const info = await b.fetchSpaceMembers(a.cfg, data.node);
        const target = info.members.find((m) => m.user_id === data.to_user_id);
        if (!target) throw denied('接收人必须是这个空间的现有成员');
        if (target.role === 'owner') throw denied('对方已经是所有者');
      }
      const out = await b.spaceOwnerTransfer(a.cfg, data.node, data.action, data.to_user_id);
      a.ctx.nextSpaceCreditAt = 0;
      return { account: a.key, ...out };
    },

    async 'space-backend'(data) {
      // Read-only health of `backend: "space"`. Never runs a turn: a probe would
      // spend the space's credit and ~19k tokens of agent prompt, so this reports
      // only what the gateway already knows and what the host already answered.
      const a = pick(data);
      if (a.cfg.backend !== 'space') return { account: a.key, backend: a.cfg.backend, enabled: false };
      const gateway = b.getSpaceGateway(a.cfg);
      let catalog = null, catalog_error = null;
      if (data.catalog === true) {
        // Explicit opt-in only. This is a control frame, not an agent turn, so it
        // costs no credit — but it does wake the space, so the console asks first.
        try { catalog = await gateway.getCatalog(); }
        catch (err) { catalog_error = redactError(err, '空间模型目录读取失败'); }
      }
      return {
        account: a.key,
        backend: 'space',
        enabled: true,
        node_id: a.cfg.space.node_id,
        gateway_url: a.cfg.space.gateway_url,
        workdir: a.cfg.space.workdir,
        connected: gateway.connected,
        caps: gateway.caps,
        catalog_size: catalog ? catalog.length : (gateway.catalog ? gateway.catalog.length : null),
        catalog_error,
        ...(catalog ? { catalog } : {}),
        // a.ctx, not the panel's own ctx: with `accounts.hosted`, pick(data) may have
        // selected another account, and each account records its own turns.
        last_turn: a.ctx?.space?.lastTurn || null,
        closed_with: gateway.closedWith || null,
        last_protocol_error: gateway.lastProtocolError || null,
      };
    },
  };
}

module.exports = { registerSpaceHandlers };
