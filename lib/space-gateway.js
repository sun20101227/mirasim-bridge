'use strict';
// Space inference over the Mirasim cloud gateway.
//
// Mirasim keeps two credit ledgers (see lib/space-credit.js). /v1/limits describes
// the personal one; a managed space (`space-316be`) has its own pool that the relay
// charges only when the turn runs INSIDE that space. There is exactly one channel
// that does that from outside, and it is not an HTTP route:
//
//   1. POST /v2/gateway/session  {nodeId, idleSleep:1}   -> a short-lived gateway JWT
//   2. wss://relay.mirasim.ai/v2/gateway/ws
//        first frame: {type:'gatewayAuth', token, nodeId, wake:1, idleSleep:1}
//   3. {type:'prompt', clientRef, agent, model, prompt, workdir, route:'cloud'}
//        -> {type:'accepted', clientRef, sessionKey}
//        -> {type:'session', sessionKey, patch:{set:{phase:'streaming'}}}
//        -> {type:'session', sessionKey, patch:{appendText:'…'}}      (repeated)
//        -> {type:'session', sessionKey, patch:{set:{phase:'done', usage:{…}}}}
//
// Measured 2026-11-01 against space-316be: one haiku turn moved
// /v2/machines/space-316be/credit from {balance:1122, used:128} to
// {balance:1121, used:129} while /v1/limits (personal) did not move at all.
//
// Things that are NOT available on this channel, all probed:
//   - POST /v2/machines/<node>/credit/keys -> 403 {"error":"trial_space"} (trial
//     spaces may not mint API keys, so the 4963 local gateway has no default key)
//   - /v2/gateway/model/v1/messages -> 401 turn capability missing
//   - spaceCreditOnly:true on a gateway prompt -> refused; only a program running
//     on the machine itself may ask for a space-only turn
//   - gatewayModelRoster is gateway->host only; sending it closes the socket (1008)
//
// The turn is an AGENT turn (Claude Code running in the space), not a raw model
// completion: the prompt is what a person would type, and the answer is the
// agent's final text. Tool use is the agent's own business and is not surfaced as
// Anthropic tool_use blocks. That is a real semantic difference from `backend:
// relay`, and it is the price of the space pool paying for it.

const crypto = require('node:crypto');

const DEFAULT_WORKDIR = '/data/ws';
const SESSION_MARGIN_MS = 60 * 1000;      // remint this long before the JWT expires
const DEFAULT_TURN_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_CONNECT_TIMEOUT_MS = 20 * 1000;

const rid = () => crypto.randomBytes(8).toString('hex').slice(0, 12);

function assertWebSocketAvailable() {
  if (typeof globalThis.WebSocket !== 'function') {
    throw Object.assign(
      Error(`backend=space 需要内置 WebSocket（Node >= 22），当前运行时为 ${process.version}`),
      { code: 'websocket_unsupported', space: true }
    );
  }
}

/** Patch fields we understand. Unknown ones are ignored, never invented. */
function emptyTurn() {
  return { text: '', reasoning: '', phase: null, usage: null, error: null, model: null, effort: null, toolCalls: 0 };
}

class SpaceGateway {
  /**
   * @param {object} options
   * @param {(path: string, init?: object) => Promise<{status: number, json: any}>} options.mint
   *        performs the authenticated POST to /v2/gateway/session. Supplied by the
   *        caller so this module never needs to know how the relay authenticates.
   * @param {string} options.nodeId  the managed space (`space-…`)
   * @param {string} options.gatewayUrl  wss://relay.mirasim.ai/v2/gateway/ws
   */
  constructor({ mint, nodeId, gatewayUrl, workdir = DEFAULT_WORKDIR, turnTimeoutMs = DEFAULT_TURN_TIMEOUT_MS, connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS }) {
    this.mint = mint;
    this.nodeId = nodeId;
    this.gatewayUrl = gatewayUrl;
    this.workdir = workdir;
    this.turnTimeoutMs = turnTimeoutMs;
    this.connectTimeoutMs = connectTimeoutMs;
    this.socket = null;
    this.session = null;
    this.sessionExpires = 0;
    this.caps = null;
    this.capsWaiter = null;
    this.connecting = null;
    this.mintFlight = null;
    this.catalogWaiter = null;
    this.catalogFlight = null;
    this.turns = new Map();        // clientRef -> {turn, resolve, reject, timer, onDelta, onUpdate, sessionKey, taskId}
    this.bySessionKey = new Map(); // sessionKey -> clientRef of the turn that is still open
    this.sessionQueues = new Map(); // sessionKey -> queued clientRefs waiting behind the active turn
    this.abortedRefs = new Set();  // clientRefs aborted/timed-out before `accepted` arrived
    this.closedWith = '';
    this.catalog = null;
  }

  #epoch = 0;
  #abortOpen = null;
  #socketHandlers = new WeakMap();

  get connected() { return Boolean(this.socket && this.socket.readyState === 1 && this.caps !== null); }

  /** Mint a gateway JWT. Kept separate so the bridge can pre-warm it. */
  async mintSession() {
    const epoch = this.#epoch;
    const res = await this.mint(`/v2/gateway/session`, { nodeId: this.nodeId, idleSleep: 1 });
    if (res?.status !== 200) {
      const detail = typeof res?.json?.error === 'string' ? res.json.error : `HTTP ${res?.status ?? 0}`;
      throw Object.assign(Error(`网关会话获取失败（${detail}）`), { status: res?.status, space: true });
    }
    const body = res.json;
    if (typeof body?.session !== 'string' || !body.session) throw Object.assign(Error('网关会话响应缺少 session'), { space: true });
    const claims = decodeClaims(body.session);
    const exp = Number(claims.exp) > 0 ? Number(claims.exp) * 1000 : Date.now() + 10 * 60 * 1000;
    if (epoch === this.#epoch) {
      this.session = body.session;
      this.sessionExpires = exp;
      if (typeof body.gatewayUrl === 'string' && /^wss?:\/\//.test(body.gatewayUrl)) this.gatewayUrl = body.gatewayUrl;
    }
    return body;
  }

  async ensureSession() {
    if (this.session && Date.now() < this.sessionExpires - SESSION_MARGIN_MS) return this.session;
    if (!this.mintFlight) {
      const flight = this.mintSession().finally(() => {
        if (this.mintFlight === flight) this.mintFlight = null;
      });
      this.mintFlight = flight;
    }
    const body = await this.mintFlight;
    return this.session || body?.session;
  }

  /** Open (or reuse) the socket. Concurrent callers share one connect attempt. */
  async connect() {
    if (this.connected) return this;
    if (this.connecting) return this.connecting;
    const flight = this.#connect().finally(() => {
      if (this.connecting === flight) this.connecting = null;
    });
    this.connecting = flight;
    return flight;
  }

  #detachSocket(ws = this.socket) {
    if (!ws) return;
    const handlers = this.#socketHandlers.get(ws);
    if (handlers) {
      this.#socketHandlers.delete(ws);
      ws.removeEventListener?.('message', handlers.onMessage);
      ws.removeEventListener?.('close', handlers.onClose);
      ws.removeEventListener?.('error', handlers.onError);
    }
    if (this.socket === ws) this.socket = null;
  }

  async #connect() {
    assertWebSocketAvailable();
    const epoch = this.#epoch;
    const token = await this.ensureSession();
    if (epoch !== this.#epoch) throw Object.assign(Error('网关连接已关闭'), { space: true });
    if (!token) throw Object.assign(Error('网关会话缺失'), { space: true });
    const ws = new WebSocket(this.gatewayUrl);
    await new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        if (this.#abortOpen === abortOpen) this.#abortOpen = null;
        ws.removeEventListener?.('open', onOpen);
        ws.removeEventListener?.('error', onError);
        ws.removeEventListener?.('close', onClose);
      };
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn(value);
      };
      const closeWs = () => { try { ws.close(); } catch { /* already gone */ } };
      const onOpen = () => finish(resolve);
      const onError = () => { closeWs(); finish(reject, Object.assign(Error('网关连接失败'), { space: true })); };
      const onClose = (event) => {
        const reason = `${event?.code ?? ''} ${event?.reason ?? ''}`.trim();
        finish(reject, Object.assign(Error(`网关连接中断（${reason || 'closed'}）`), { space: true }));
      };
      const abortOpen = () => { closeWs(); finish(reject, Object.assign(Error('网关连接已关闭'), { space: true })); };
      const timer = setTimeout(() => { closeWs(); finish(reject, Object.assign(Error('网关连接超时'), { space: true })); }, this.connectTimeoutMs);
      timer.unref?.();
      this.#abortOpen = abortOpen;
      ws.addEventListener('open', onOpen, { once: true });
      ws.addEventListener('error', onError, { once: true });
      ws.addEventListener('close', onClose, { once: true });
    });
    if (epoch !== this.#epoch) {
      try { ws.close(); } catch { /* already gone */ }
      throw Object.assign(Error('网关连接已关闭'), { space: true });
    }
    this.caps = null;
    this.socket = ws;
    const onMessage = (event) => {
      if (this.socket !== ws) return;
      this.#onFrame(event);
    };
    const onClose = (event) => {
      if (this.socket !== ws) return;
      this.#onClose(ws, event);
    };
    const onError = () => { /* error precedes close on WebSocket; kept attached for symmetric cleanup */ };
    this.#socketHandlers.set(ws, { onMessage, onClose, onError });
    ws.addEventListener('message', onMessage);
    ws.addEventListener('close', onClose);
    ws.addEventListener('error', onError);
    let capsWaiter = null;
    const capsPromise = new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, arg) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.capsWaiter === waiter) this.capsWaiter = null;
        fn(arg);
      };
      const timer = setTimeout(() => finish(reject, Object.assign(Error('网关未返回 gatewayHostCaps'), { space: true })), this.connectTimeoutMs);
      timer.unref?.();
      const waiter = { resolve: () => finish(resolve), reject: (err) => finish(reject, err) };
      capsWaiter = waiter;
      this.capsWaiter = waiter;
    });
    try {
      ws.send(JSON.stringify({ type: 'gatewayAuth', token, nodeId: this.nodeId, wake: 1, idleSleep: 1 }));
      // The host answers gatewayHostCaps once the auth frame lands; waiting for it is
      // the difference between "socket open" and "the space is actually listening".
      if (this.caps !== null && this.capsWaiter === capsWaiter) capsWaiter.resolve();
      await capsPromise;
    } catch (err) {
      capsWaiter?.reject(err);
      capsPromise.catch(() => {});
      if (this.socket === ws) {
        this.#detachSocket(ws);
        this.caps = null;
        this.session = null;
        this.sessionExpires = 0;
        try { ws.close(); } catch { /* already gone */ }
      }
      throw err;
    }
    return this;
  }

  #onFrame(event) {
    let frame;
    try { frame = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data)); } catch { return; }
    if (!frame || typeof frame !== 'object') return;
    switch (frame.type) {
      case 'gatewayHostCaps':
        this.caps = Array.isArray(frame.caps) ? frame.caps : [];
        this.capsWaiter?.resolve();
        return;
      case 'catalog':
        // The host's catalog answer does not reliably echo reqId, so any catalog
        // frame while a caller is waiting is that caller's answer.
        if (this.catalogWaiter) {
          this.catalogWaiter.resolve(Array.isArray(frame.models) ? frame.models : []);
        }
        return;
      case 'accepted': {
        const pending = this.turns.get(frame.clientRef);
        const sessionKey = typeof frame.sessionKey === 'string' && frame.sessionKey ? frame.sessionKey : null;
        const taskId = typeof frame.taskId === 'string' && frame.taskId ? frame.taskId : null;
        if (!pending) {
          if (this.abortedRefs.delete(frame.clientRef) && sessionKey && (taskId || !this.bySessionKey.has(sessionKey))) {
            this.#sendStop(sessionKey, taskId);
          }
          return;
        }
        pending.sessionKey = sessionKey;
        pending.turn.sessionKey = sessionKey;
        // The task id names this one run. It is what `stop` takes when the caller
        // goes away: without it the host stops whatever is running on the session
        // (a later turn), which is the race the protocol doc warns about.
        pending.taskId = taskId;
        if (sessionKey) {
          const existing = this.bySessionKey.get(sessionKey);
          if (existing && existing !== frame.clientRef && this.turns.has(existing)) {
            let queue = this.sessionQueues.get(sessionKey);
            if (!queue) { queue = []; this.sessionQueues.set(sessionKey, queue); }
            if (!queue.includes(frame.clientRef)) queue.push(frame.clientRef);
          } else {
            this.bySessionKey.set(sessionKey, frame.clientRef);
          }
        }
        if (frame.queued) pending.turn.queued = true;
        return;
      }
      case 'error': {
        // Two shapes: a refusal for our prompt (clientRef present) and a protocol
        // error with no clientRef at all. Only the first belongs to an HTTP caller.
        const pending = frame.clientRef ? this.turns.get(frame.clientRef) : null;
        if (pending) {
          this.#settle(frame.clientRef, {
            error: spaceError(typeof frame.message === 'string' ? frame.message : '网关拒绝了这次请求'),
            code: typeof frame.code === 'string' ? frame.code : null,
          });
        } else if (!frame.clientRef) {
          this.lastProtocolError = typeof frame.message === 'string' ? frame.message : 'gateway error';
        }
        return;
      }
      case 'session': {
        const ref = this.bySessionKey.get(frame.sessionKey);
        const pending = ref ? this.turns.get(ref) : null;
        if (!pending) return;
        const patch = frame.patch || {};
        const turn = pending.turn;
        if (typeof patch.appendText === 'string' && patch.appendText) {
          turn.text += patch.appendText;
          pending.onDelta?.(patch.appendText, 'text');
        }
        if (typeof patch.appendReasoning === 'string' && patch.appendReasoning) {
          turn.reasoning += patch.appendReasoning;
          pending.onDelta?.(patch.appendReasoning, 'reasoning');
        }
        const set = patch.set || {};
        if (typeof set.model === 'string') { turn.model = set.model; pending.onUpdate?.('model', set.model); }
        if (typeof set.effort === 'string') turn.effort = set.effort;
        if (set.usage && typeof set.usage === 'object') turn.usage = set.usage;
        if (Array.isArray(set.toolCalls)) turn.toolCalls = set.toolCalls.length;
        if (typeof set.phase === 'string') {
          turn.phase = set.phase;
          // The HTTP layer opens its SSE stream on this transition rather than on the
          // first appendText: a model that thinks for 30s before its first token would
          // otherwise leave the client with zero bytes on the wire, which many clients
          // treat as a stalled request.
          pending.onUpdate?.('phase', set.phase);
        }
        if (set.error) {
          // Same wrapper as the error frame: the agent CLI's own text arrives here
          // when the turn failed after it started, so it needs the same reading.
          const text = typeof set.error === 'string' ? set.error : (set.error?.message || '回合失败');
          this.#settle(ref, { error: spaceError(text) });
          return;
        }
        if (typeof set.phase === 'string') {
          if (set.phase === 'failed') {
            this.#settle(ref, { error: spaceError('回合失败') });
          } else if (set.phase === 'done' || set.phase === 'stopped') {
            this.#settle(ref, { done: true });
          }
        }
        return;
      }
      default:
        return;   // snapshot/outbox/turnImages/usage/accounts/relay/... are host chatter
    }
  }

  #sendStop(sessionKey, taskId) {
    if (!sessionKey || !this.socket || this.socket.readyState !== 1) return;
    try {
      const frame = { type: 'stop', sessionKey };
      if (taskId) frame.taskId = taskId;
      this.socket.send(JSON.stringify(frame));
    } catch { /* the socket may already be gone */ }
  }

  #rememberAborted(clientRef) {
    if (this.abortedRefs.size >= 64) {
      const oldest = this.abortedRefs.values().next().value;
      if (oldest !== undefined) this.abortedRefs.delete(oldest);
    }
    this.abortedRefs.add(clientRef);
  }

  #failPending(error) {
    this.session = null;
    this.sessionExpires = 0;
    this.caps = null;
    this.abortedRefs.clear();
    if (this.capsWaiter) {
      const waiter = this.capsWaiter;
      this.capsWaiter = null;
      waiter.reject?.(error);
    }
    if (this.catalogWaiter) {
      const waiter = this.catalogWaiter;
      this.catalogWaiter = null;
      waiter.reject?.(error);
    }
    for (const ref of [...this.turns.keys()]) {
      this.#settle(ref, { error: Error(error.message) });
    }
    this.bySessionKey.clear();
    this.sessionQueues.clear();
  }

  #onClose(ws, event) {
    if (ws && this.socket !== ws) return;
    this.closedWith = `${event?.code ?? ''} ${event?.reason ?? ''}`.trim();
    this.#detachSocket(ws || this.socket);
    this.#failPending(Error(`网关连接中断（${this.closedWith || 'closed'}）`));
  }

  #settle(ref, outcome) {
    const pending = this.turns.get(ref);
    if (!pending) return;
    this.turns.delete(ref);
    clearTimeout(pending.timer);
    if (pending.sessionKey) {
      const key = pending.sessionKey;
      const queue = this.sessionQueues.get(key);
      if (this.bySessionKey.get(key) === ref) {
        this.bySessionKey.delete(key);
        if (queue) {
          while (queue.length) {
            const next = queue.shift();
            if (this.turns.has(next)) {
              this.bySessionKey.set(key, next);
              break;
            }
          }
          if (!queue.length) this.sessionQueues.delete(key);
        }
      } else if (queue) {
        const idx = queue.indexOf(ref);
        if (idx >= 0) queue.splice(idx, 1);
        if (!queue.length) this.sessionQueues.delete(key);
      }
    }
    if (outcome.error) {
      outcome.error.space = true;
      if (outcome.code) outcome.error.code = outcome.code;
      pending.reject(outcome.error);
    } else pending.resolve(pending.turn);
  }

  /** The space's real model menu, as Claude/Codex/Kimi see it. */
  async getCatalog({ timeoutMs = 15000 } = {}) {
    if (this.catalogFlight) return this.catalogFlight;
    const flight = (async () => {
      await this.connect();
      this.catalog = await this.#requestCatalog(timeoutMs);
      return this.catalog;
    })();
    this.catalogFlight = flight;
    try { return await flight; }
    finally { if (this.catalogFlight === flight) this.catalogFlight = null; }
  }

  #requestCatalog(timeoutMs) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.catalogWaiter === waiter) this.catalogWaiter = null;
        fn(value);
      };
      const timer = setTimeout(() => done(reject, Error('模型目录请求超时')), timeoutMs);
      timer.unref?.();
      const waiter = { resolve: (m) => done(resolve, m), reject: (err) => done(reject, err) };
      this.catalogWaiter = waiter;
      try {
        if (!this.socket || this.socket.readyState !== 1) throw Object.assign(Error('网关连接未就绪'), { space: true });
        this.socket.send(JSON.stringify({ type: 'getCatalog', agent: 'claude', reqId: rid() }));
      } catch (err) {
        done(reject, err);
      }
    });
  }

  /**
   * Run one agent turn in the space.
   *
   * @returns {Promise<{text, reasoning, usage, model, effort, sessionKey, queued}>}
   */
  async runTurn({ prompt, model = null, agent = 'claude', sessionKey = null, workdir = null, effort = null, onDelta = null, onUpdate = null, signal = null, timeoutMs = null }) {
    if (typeof prompt !== 'string' || !prompt.trim()) throw Object.assign(Error('prompt 不能为空'), { space: true, status: 400 });
    const abortedErr = () => Object.assign(Error('请求已取消'), { aborted: true, space: true });
    if (signal?.aborted) throw abortedErr();
    await raceAbort(this.connect(), signal, abortedErr);
    if (signal?.aborted) throw abortedErr();
    if (!this.connected) throw Object.assign(Error('网关连接未就绪'), { space: true });

    const clientRef = rid();
    const turn = emptyTurn();
    const limit = timeoutMs || this.turnTimeoutMs;
    const result = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this.turns.get(clientRef);
        if (pending?.sessionKey) this.#sendStop(pending.sessionKey, pending.taskId);
        else this.#rememberAborted(clientRef);
        this.#settle(clientRef, { error: Error(`回合超时（${Math.round(limit / 1000)}s）`), code: 'timeout' });
      }, limit);
      timer.unref?.();
      this.turns.set(clientRef, { turn, resolve, reject, timer, onDelta, onUpdate, sessionKey: null, taskId: null });
    });
    const frame = { type: 'prompt', clientRef, agent, prompt, workdir: workdir || this.workdir, route: 'cloud' };
    if (model) frame.model = model;
    if (sessionKey) frame.sessionKey = sessionKey;
    if (effort) frame.effort = effort;
    const abort = () => {
      // Ask the host to stop this one run before we stop waiting for it. Measured
      // 2026-11-01: `stop` with a taskId halts generation, but the host then never
      // sends a terminal phase — the turn hangs instead of ending. So we fire the
      // frame for its side effect (generation stops, fewer tokens billed) and
      // settle locally regardless; waiting for an acknowledgement would deadlock.
      const pending = this.turns.get(clientRef);
      if (pending?.sessionKey) this.#sendStop(pending.sessionKey, pending.taskId);
      else if (pending) this.#rememberAborted(clientRef);
      this.#settle(clientRef, { error: abortedErr() });
    };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      try {
        if (!this.socket || this.socket.readyState !== 1) throw Error('网关连接未就绪');
        this.socket.send(JSON.stringify(frame));
      } catch (err) {
        this.#settle(clientRef, { error: err });
      }
      return await result;
    } finally {
      signal?.removeEventListener('abort', abort);
    }
  }

  close() {
    this.#epoch++;
    this.mintFlight = null;
    this.connecting = null;
    this.catalogFlight = null;
    if (this.#abortOpen) {
      const abortOpen = this.#abortOpen;
      this.#abortOpen = null;
      abortOpen();
    }
    const ws = this.socket;
    this.#detachSocket(ws);
    if (ws) {
      try { ws.close(); } catch { /* already closed */ }
    }
    this.#failPending(Error('网关连接已关闭'));
  }
}

function raceAbort(promise, signal, makeError) {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(makeError());
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(makeError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (err) => { signal.removeEventListener('abort', onAbort); reject(err); },
    );
  });
}

function decodeClaims(token) {
  try { return JSON.parse(Buffer.from(String(token).split('.')[1] || '', 'base64url').toString('utf8')) || {}; }
  catch { return {}; }
}

/**
 * A refusal from the host, carrying the upstream status when the text names one.
 *
 * The host wraps the agent CLI's own error text. `API Error: 422 model "x" is not
 * supported` is the relay refusing a *model*, i.e. the caller's mistake; anything
 * else is a gateway failure. Deciding that here keeps the HTTP layer from guessing.
 */
function spaceError(message) {
  const error = Object.assign(Error(message), { space: true });
  const status = Number((/(?:^|\b)(?:API )?Error:\s*(\d{3})\b/.exec(message) || [])[1]);
  if (Number.isInteger(status) && status >= 400 && status < 500) error.status = status;
  return error;
}

module.exports = { SpaceGateway, DEFAULT_WORKDIR, decodeClaims, spaceError, assertWebSocketAvailable };
