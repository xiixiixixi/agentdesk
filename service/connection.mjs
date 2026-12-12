// service/connection.mjs — 扩展连接管理
//
// 职责（对照 docs/PROTOCOL.md）：
//   - WebSocket 服务端监听 127.0.0.1:<port>；每个 WS 连接 = 一个浏览器实例
//     （host 是哑中继，一个浏览器一个 host 进程，host 主动连进来）。
//   - 握手：对端先发 host/hello 请求（回 {ok:true}），随后发 ext/hello 通知
//     完成浏览器注册（instanceId 区分多浏览器）。
//   - 出站命令 cmd()：JSON-RPC 请求，id 自增 + 挂起表 + 超时（默认 15s）。
//   - 入站通知按 EV.* 分发为 'page'/'cdp'/'lease'/'download'/'dialog'/'badge'/'webmcp'/'screencast'。
//   - 心跳：每 heartbeatIntervalMs 发 browser_status，连续失败 maxFailures 次判死。
//   - 断连保留租约镜像 leaseMirrorTtlMs（默认 60s），同 instanceId 重连恢复。
//
// 多实例（frontend 模式，v1）：
//   - 入站连接的第一条请求若为 {method:'mcp/hello'}（带 id）→ 归类为 frontend 连接
//     （FrontendConnection）：回 {ok:true, protocol:1, browsers, features}，不参与 ext/hello
//     浏览器注册，liveConnections() 不含它，心跳/租约镜像逻辑也一概跳过。
//   - frontend 发 {method:'mcp/cmd', params:{command, params, browserId?}} → 带browserId
//     就按 id 找那台浏览器执行（找不到回 BROWSER_NOT_FOUND -32009）；不带 = 第一个活跃
//     浏览器。结果/错误原样回传（保留错误 code）；无浏览器回 NO_BROWSER(-32008)。
//     （2026-12-09 之前固定发给第一个活跃浏览器：前端指定第二台浏览器时不生效。）
//   - frontendSockets（Set）维护 frontend 计数，增减时触发 'frontendCountChange'。
//   - 浏览器全部断开时主动断开所有 frontend（给前端一个明确的「共用浏览器没了」信号）。
//
// 审计（v0.3.1）：opts.audit（service/audit.mjs 的实例）非空时，cmd() 出站路径上按
//   白名单留痕副作用命令；frontend 代理的命令同样经 BrowserConnection.cmd，天然覆盖。

import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { EV, ERR, COMMANDS, PROTOCOL_VERSION, FRONTEND_HELLO, FRONTEND_CMD, FRONTEND_BROWSERS, FRONTEND_FEATURE_BROWSER_SELECT } from '../shared/protocol.mjs';

// v1.0.1 直连模式：setup 写 extension/runtime-config.json；service 用同一份配置校验
// 直连扩展的 Origin（chrome-extension://<id> 白名单）与 token（?token=）。
// 文件不存在（旧安装/测试）时保持旧行为：接受 host/native 连接，网页 Origin 一律拒绝。
//
// 文件位置（规则见 shared/config-paths.mjs）：环境变量 AGENTDESK_RUNTIME_CONFIG 指定的文件
// > ~/.agentdesk/runtime-config.json（固定位置，npm 重装不丢）> 本安装目录里的旧位置。
// 2026-12-04 真机事故：npm 全局那份重装后安装目录里的配对文件被冲掉，这里只在启动时读
// 一次 → 所有扩展被拒（1008 runtime config missing）直到手工补文件并重启后台。
import { findConfigFile, legacyConfigPath, RUNTIME_CONFIG_BASENAME } from '../shared/config-paths.mjs';

function runtimeConfigPath() {
  return process.env.AGENTDESK_RUNTIME_CONFIG
    ? path.resolve(process.env.AGENTDESK_RUNTIME_CONFIG)
    : (findConfigFile(RUNTIME_CONFIG_BASENAME)?.path ?? legacyConfigPath(RUNTIME_CONFIG_BASENAME));
}

function loadRuntimeConfig() {
  try {
    const cfg = JSON.parse(readFileSync(runtimeConfigPath(), 'utf8'));
    if (!cfg || cfg.mode !== 'ws' || !Array.isArray(cfg.extensionIds) || typeof cfg.token !== 'string' || !cfg.token) return null;
    return cfg;
  } catch { return null; }
}

// 无浏览器连接时的 mcp/cmd 错误码：专用 NO_BROWSER。
// （v1.1.3 及之前借用 ERR.TAB_NOT_FOUND 的 -32002，"没有浏览器"报出来像"标签页不存在"。）
const FRONTEND_NO_BROWSER_CODE = ERR.NO_BROWSER;

const DEFAULTS = {
  host: '127.0.0.1',
  port: 7331,
  cmdTimeoutMs: 15_000,
  heartbeatIntervalMs: 30_000, // 每 30s 一次 → 3 次失败 ≈ 60~90s 判死
  heartbeatTimeoutMs: null,    // 默认 max(2000, interval/2)
  heartbeatMaxFailures: 3,
  leaseMirrorTtlMs: 60_000,
  audit: null, // service/audit.mjs 实例；缺省不留痕
};

/** 单个浏览器连接（一个 WS = 一个 host + 一个浏览器）。 */
export class BrowserConnection extends EventEmitter {
  constructor(socket, manager, opts, connId) {
    super();
    this.socket = socket;
    this.manager = manager;
    this.opts = opts;
    this.connId = connId;
    this.nextId = 1;
    this.pending = new Map(); // id -> {resolve, reject, timer}
    // ext/hello 注册信息
    this.instanceId = null;
    this.family = null;
    this.browserVersion = null;
    this.userAgent = null;
    this.profileName = null;
    this.capabilities = [];
    // v1.0.1 受控权（多浏览器互斥）：扩展在 ext/hello.control 里报 {enabled, claimTs, label}
    this.controlEnabled = true;
    this.controlClaimTs = 0;
    this.label = null;
    this.registeredAt = null;
    this.restored = false; // 重连恢复（同 instanceId）
    this.leases = new Map(); // tabId -> lease（镜像，权威在扩展）
    this.closedAt = null;
    this.heartbeatFailures = 0;
    this.heartbeatTimer = null;
    socket.on('message', (data) => this._onMessage(data));
    socket.on('close', () => this._onClose());
    socket.on('error', () => { /* 出错后必有 close */ });
  }

  get isClosed() { return this.closedAt !== null; }

  /** 发一条命令给扩展，返回 Promise（超时 reject code=-32000）。 */
  cmd(method, params = {}, { timeoutMs = this.opts.cmdTimeoutMs } = {}) {
    if (typeof method !== 'string' || !COMMANDS[method]) {
      return Promise.reject(this._err(`unknown command: ${method}`, ERR.INVALID_PARAMS));
    }
    return new Promise((resolve, reject) => {
      if (this.isClosed) { reject(this._err('connection closed', -32000)); return; }
      if (this.manager.audit) this.manager.audit.record(method, params); // 审计：副作用命令出站留痕（失败自吞）
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(this._err(`timeout: ${method}`, -32000));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this._send({ jsonrpc: '2.0', id, method, params });
    });
  }

  // ---- 内部 ----

  _err(message, code, data) {
    const e = new Error(message);
    e.code = code;
    if (data !== undefined) e.data = data;
    return e;
  }

  _send(obj) {
    if (this.socket.readyState !== 1 /* WebSocket.OPEN */) return;
    try { this.socket.send(JSON.stringify(obj)); } catch { /* 关闭竞态，交给 close 处理 */ }
  }

  _onMessage(data) {
    let msg;
    try { msg = JSON.parse(String(data)); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    if (typeof msg.method === 'string') {
      if (msg.id !== undefined) this._onRequest(msg);
      else this._onNotification(msg);
    } else if (msg.id !== undefined) {
      this._onResponse(msg);
    }
  }

  /** 入站请求：v1 只expect host/hello，其余一律 METHOD_NOT_FOUND。 */
  _onRequest(msg) {
    if (msg.method === 'host/hello') {
      this.hostHello = msg.params ?? {};
      this._send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
      return;
    }
    this._send({ jsonrpc: '2.0', id: msg.id, error: { code: ERR.METHOD_NOT_FOUND, message: `method not found: ${msg.method}` } });
  }

  /** 入站响应：配对挂起表。 */
  _onResponse(msg) {
    const slot = this.pending.get(msg.id);
    if (!slot) return;
    this.pending.delete(msg.id);
    clearTimeout(slot.timer);
    if (msg.error) slot.reject(this._err(msg.error.message ?? 'rpc error', msg.error.code ?? ERR.INTERNAL, msg.error.data));
    else slot.resolve(msg.result ?? {});
  }

  /** 入站通知：ext/hello 注册；EV.* 分发。 */
  _onNotification(msg) {
    const p = msg.params ?? {};
    switch (msg.method) {
      case EV.HELLO: this._register(p); return;
      case EV.BYE: this.socket.close(); return;
      case EV.PAGE_EVENT: this.emit('page', p); return;
      case EV.CDP_EVENT:
      case EV.CDP_DETACH: this.emit('cdp', p); return;
      case EV.LEASE_CHANGE: {
        if (p.lease === null || p.lease === undefined) this.leases.delete(p.tabId);
        else this.leases.set(p.tabId, p.lease);
        this.emit('lease', p);
        return;
      }
      case EV.DOWNLOAD_CHANGE: this.emit('download', p); return;
      case EV.DIALOG: this.emit('dialog', p); return;
      case EV.BADGES: this.emit('badge', p); return;
      case EV.WEBMCP_TOOLS: this.emit('webmcp', p); return; // {tabId, kind, toolNames}
      case EV.SCREENCAST_FRAME: this.emit('screencast', p); return; // {tabId, data, ts, metadata}
      default: this.emit('notification', msg); return;
    }
  }

  /** ext/hello：注册 + 同 instanceId 重连恢复镜像租约。 */
  _register(p) {
    this.instanceId = p.instanceId ?? `anon-${this.connId}`;
    this.family = p.family ?? 'unknown';
    this.browserVersion = p.browserVersion ?? null;
    this.userAgent = p.userAgent ?? null;
    this.profileName = p.profileName ?? null;
    this.capabilities = Array.isArray(p.capabilities) ? p.capabilities : [];
    const ctl = (p.control && typeof p.control === 'object') ? p.control : null;
    this.controlEnabled = ctl ? ctl.enabled !== false : true;
    this.controlClaimTs = ctl ? (Number(ctl.claimTs) || 0) : 0;
    this.label = (ctl && ctl.label) ? String(ctl.label) : ((p.family || 'browser') + ' ' + (p.browserVersion || '')).trim();
    this.registeredAt = Date.now();
    this.restored = false;
    const retained = this.manager.retained.get(this.instanceId);
    if (retained) {
      for (const [tabId, lease] of retained.leases) this.leases.set(tabId, lease);
      clearTimeout(retained.purgeTimer);
      this.manager.retained.delete(this.instanceId);
      this.restored = true;
    }
    this.manager._onRegistered(this);
    this._startHeartbeat();
  }

  _startHeartbeat() {
    this._stopHeartbeat();
    this.heartbeatFailures = 0;
    const timeoutMs = this.opts.heartbeatTimeoutMs ?? Math.max(2_000, Math.floor(this.opts.heartbeatIntervalMs / 2));
    this.heartbeatTimer = setInterval(async () => {
      if (this.isClosed) return;
      try {
        await this.cmd('browser_status', {}, { timeoutMs });
        this.heartbeatFailures = 0;
      } catch {
        if (this.isClosed) return;
        this.heartbeatFailures += 1;
        if (this.heartbeatFailures >= this.opts.heartbeatMaxFailures) {
          this._stopHeartbeat();
          this.socket.terminate(); // 判死 → 触发 close → browserClosed + 镜像保留
        }
      }
    }, this.opts.heartbeatIntervalMs);
    if (this.heartbeatTimer.unref) this.heartbeatTimer.unref();
  }

  _stopHeartbeat() {
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
  }

  _onClose() {
    if (this.isClosed) return;
    this.closedAt = Date.now();
    this._stopHeartbeat();
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(this._err('connection closed', -32000));
    }
    this.pending.clear();
    this.manager._onClosed(this);
  }
}

/** 单个 frontend 连接（另一个 mcp-entry 进程以「前端模式」共用本服务时连入）。 */
export class FrontendConnection {
  constructor(socket, manager, helloMsg) {
    this.socket = socket;
    this.manager = manager;
    this.closedAt = null;
    socket.on('message', (data) => this._onMessage(data));
    socket.on('close', () => this._onClose());
    socket.on('error', () => { /* 出错后必有 close */ });
    // hello 应答：{ok:true, protocol:1, browsers, features}
    //   browsers —— 那一刻的浏览器名单快照（会过期；前端要实时名单走 mcp/browsers）；
    //   features —— 本后台支持的能力（如 browserSelect），旧后台没有这个字段。
    this._send({
      jsonrpc: '2.0', id: helloMsg.id,
      result: { ok: true, protocol: PROTOCOL_VERSION, browsers: manager._browserSnapshot(), features: [FRONTEND_FEATURE_BROWSER_SELECT] },
    });
    manager._onFrontendOpen(this);
  }

  get isClosed() { return this.closedAt !== null; }

  // ---- 内部 ----

  _send(obj) {
    if (this.socket.readyState !== 1 /* WebSocket.OPEN */) return;
    try { this.socket.send(JSON.stringify(obj)); } catch { /* 关闭竞态，交给 close 处理 */ }
  }

  _onMessage(data) {
    let msg;
    try { msg = JSON.parse(String(data)); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    if (typeof msg.method === 'string' && msg.id !== undefined) this._onRequest(msg);
    // v1：frontend -> service 只有请求（mcp/cmd），通知一律忽略
  }

  /** 入站请求：mcp/cmd 代理到指定/第一个活跃浏览器；mcp/browsers 回实时浏览器名单；其余 METHOD_NOT_FOUND。 */
  _onRequest(msg) {
    if (msg.method === FRONTEND_CMD) { this._onCmd(msg); return; }
    if (msg.method === FRONTEND_BROWSERS) {
      this._send({ jsonrpc: '2.0', id: msg.id, result: { ok: true, browsers: this.manager._browserSnapshot() } });
      return;
    }
    this._send({ jsonrpc: '2.0', id: msg.id, error: { code: ERR.METHOD_NOT_FOUND, message: `method not found: ${msg.method}` } });
  }

  /**
   * mcp/cmd 路由：带 browserId 就按 id 找那台浏览器（找不到回 BROWSER_NOT_FOUND，不换成
   * 别的浏览器——两台浏览器登录的账号可能不同）；不带 = 第一个活跃浏览器。
   * 结果/错误原样回传（保留错误 code 与 data）。
   */
  _onCmd(msg) {
    const p = (msg.params && typeof msg.params === 'object') ? msg.params : {};
    const wanted = (typeof p.browserId === 'string' && p.browserId) ? p.browserId : null;
    const conn = wanted ? this.manager.get(wanted) : (this.manager.liveConnections()[0] ?? null);
    if (!conn) {
      this._send({
        jsonrpc: '2.0', id: msg.id,
        error: wanted
          ? { code: ERR.BROWSER_NOT_FOUND, message: `browser not found: ${wanted}` }
          : { code: FRONTEND_NO_BROWSER_CODE, message: 'no browser connected' },
      });
      return;
    }
    conn.cmd(p.command, p.params ?? {})
      .then((result) => this._send({ jsonrpc: '2.0', id: msg.id, result: result ?? {} }))
      .catch((err) => {
        const error = { code: (err && err.code !== undefined) ? err.code : ERR.INTERNAL, message: String((err && err.message) || err) };
        if (err && err.data !== undefined) error.data = err.data;
        this._send({ jsonrpc: '2.0', id: msg.id, error });
      });
  }

  _onClose() {
    if (this.isClosed) return;
    this.closedAt = Date.now();
    this.manager._onFrontendClosed(this);
  }
}

/** 连接管理器：WS 服务端 + 已注册浏览器目录 + 60s 租约镜像保留 + frontend 目录。 */
export class ConnectionManager extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.opts = { ...DEFAULTS, ...opts };
    this.audit = this.opts.audit ?? null; // 审计实例（cmd() 咽喉点引用）
    this.wss = null;
    this.connections = new Set();
    this.retained = new Map(); // instanceId -> {leases, closedAt, purgeTimer}
    this.frontendSockets = new Set(); // FrontendConnection 集合（多实例前端）
    this.activeInstanceId = null; // v1.0.1 互斥：当前唯一的受控浏览器实例
    this.activeLabel = null;
    this._nextConnId = 1;
  }

  get port() { return this.wss && this.wss.address() ? this.wss.address().port : null; }
  get protocolVersion() { return PROTOCOL_VERSION; }

  async start() {
    await new Promise((resolve, reject) => {
      this.wss = new WebSocketServer({ host: this.opts.host, port: this.opts.port }, resolve);
      this.wss.once('error', reject);
      this.wss.on('error', () => { /* 运行期错误由 close 兜底（含 EADDRINUSE 被拒后） */ });
    });
    this.wss.on('connection', (socket, req) => this._onConnection(socket, req));
    return this;
  }

  /**
   * 连接分类：第一条请求决定身份——
   *   mcp/hello（带 id）→ frontend（共用本服务的另一个 mcp-entry）；
   *   其余（host/hello 等）→ 浏览器 host 连接，首帧回放给 BrowserConnection。
   */
  _onConnection(socket, req) {
    // ---- 直连模式安全边界（v1.0.1）----
    // 网页（http/https Origin）绝不允许冒充浏览器连接：直接关闭。
    // 扩展页（chrome-extension:// Origin）必须命中 runtime-config 的 extensionIds 白名单 + token。
    const origin = String((req && req.headers && req.headers.origin) || '');
    if (/^https?:\/\//i.test(origin)) {
      try { socket.close(1008, 'web origin not allowed'); } catch { /* 已关 */ }
      return;
    }
    if (origin.startsWith('chrome-extension://')) {
      // 每次扩展连接时现读，不在启动时缓存：setup 刚生成/更换、或事后补上的配对文件，
      // 下一次扩展重连就生效，不用重启后台（重启会连带打断所有共用它的 AI 会话）。
      const cfg = loadRuntimeConfig();
      const extId = origin.slice('chrome-extension://'.length).replace(/\/$/, '');
      let token = '';
      try { token = new URL(req.url || '/', 'ws://127.0.0.1').searchParams.get('token') || ''; } catch { /* 坏 URL → 空 token */ }
      if (!cfg) { try { socket.close(1008, 'runtime config missing (run setup)'); } catch { /* 已关 */ } return; }
      if (!cfg.extensionIds.includes(extId)) { try { socket.close(1008, 'extension id not allowed'); } catch { /* 已关 */ } return; }
      if (token !== cfg.token) { try { socket.close(1008, 'bad token'); } catch { /* 已关 */ } return; }
    }
    const onFirst = (data) => {
      detach();
      let msg = null;
      try { msg = JSON.parse(String(data)); } catch { /* 坏帧按浏览器连接处理（BrowserConnection 同样会忽略） */ }
      if (msg && typeof msg === 'object' && msg.method === FRONTEND_HELLO && msg.id !== undefined) {
        new FrontendConnection(socket, this, msg); // 构造内完成应答与计数登记
      } else {
        const conn = new BrowserConnection(socket, this, this.opts, this._nextConnId++);
        this.connections.add(conn);
        conn._onMessage(data); // 回放首帧（其监听器在本帧派发之后才挂上）
      }
    };
    const onClose = () => detach(); // 首条消息前就断开：直接遗忘
    const detach = () => { socket.off('message', onFirst); socket.off('close', onClose); };
    socket.on('message', onFirst);
    socket.on('close', onClose);
  }

  /** 已注册（ext/hello 完成）且未断开的连接（原始集合，不做排序）。 */
  _rawLive() {
    return [...this.connections].filter((c) => c.instanceId && !c.isClosed);
  }

  /** 已注册且未断开的连接：**受控实例排第一**（默认浏览器 = 受控的那个，互斥）。 */
  liveConnections() {
    const raw = this._rawLive();
    return raw.sort((a, b) => {
      const aActive = a.instanceId === this.activeInstanceId ? 1 : 0;
      const bActive = b.instanceId === this.activeInstanceId ? 1 : 0;
      if (aActive !== bActive) return bActive - aActive;
      return (a.registeredAt || 0) - (b.registeredAt || 0); // 无受控信息时：先连上的优先（默认浏览器语义）
    });
  }

  /** 重新选举受控浏览器并广播给所有连接（claimTs 最大者胜；无启用者则无人受控）。 */
  _electActive() {
    const eligible = this._rawLive().filter((c) => c.controlEnabled);
    eligible.sort((a, b) => (b.controlClaimTs - a.controlClaimTs) || ((a.registeredAt || 0) - (b.registeredAt || 0)));
    const prev = this.activeInstanceId;
    this.activeInstanceId = eligible.length ? eligible[0].instanceId : null;
    this.activeLabel = eligible.length ? eligible[0].label : null;
    for (const c of this._rawLive()) {
      c._send({ jsonrpc: '2.0', method: EV.CONTROL_STATE, params: { activeInstanceId: this.activeInstanceId, activeLabel: this.activeLabel } });
    }
    if (prev !== this.activeInstanceId) this.emit('controlChange', { activeInstanceId: this.activeInstanceId, activeLabel: this.activeLabel });
  }

  get(instanceId) {
    return this.liveConnections().find((c) => c.instanceId === instanceId) ?? null;
  }

  _onRegistered(conn) {
    this._electActive(); // 新连接/重发 hello（claim 变化）都重新选举并广播
    this.emit('browser', conn);
  }

  _onClosed(conn) {
    this.connections.delete(conn);
    this._electActive(); // 受控浏览器断开 → 立刻把受控权交给还在线的另一个
    if (!conn.instanceId) return;
    this.emit('browserClosed', conn);
    const purgeTimer = setTimeout(() => this.retained.delete(conn.instanceId), this.opts.leaseMirrorTtlMs);
    if (purgeTimer.unref) purgeTimer.unref();
    this.retained.set(conn.instanceId, { leases: new Map(conn.leases), closedAt: Date.now(), purgeTimer });
    // 浏览器全部断开 → 断开所有 frontend（v1 约定：给前端明确的「共用浏览器没了」信号，
    // 而不是让它对着一个只会回 NO_BROWSER 的连接空转）。
    if (this.liveConnections().length === 0 && this.frontendSockets.size > 0) {
      for (const f of [...this.frontendSockets]) f.socket.terminate();
    }
  }

  // ---- frontend 目录（多实例共用） ----

  /** 当前活跃浏览器的身份快照（随 mcp/hello 应答发给前端；会过期，仅作展示用）。 */
  _browserSnapshot() {
    return this.liveConnections().map((c) => ({
      instanceId: c.instanceId, family: c.family, browserVersion: c.browserVersion,
      profileName: c.profileName, capabilities: c.capabilities,
    }));
  }

  _onFrontendOpen(frontend) {
    this.frontendSockets.add(frontend);
    this.emit('frontendCountChange', this.frontendSockets.size);
  }

  _onFrontendClosed(frontend) {
    if (!this.frontendSockets.delete(frontend)) return;
    this.emit('frontendCountChange', this.frontendSockets.size);
  }

  async stop() {
    for (const conn of this.connections) { conn._stopHeartbeat(); conn.socket.terminate(); }
    this.connections.clear();
    for (const f of this.frontendSockets) f.socket.terminate();
    this.frontendSockets.clear();
    for (const r of this.retained.values()) clearTimeout(r.purgeTimer);
    this.retained.clear();
    if (!this.wss) return;
    // 先掐连接、再关端口：只掐上面两个名单不够——「连上了但首条消息还没到」的连接两个名单里
    // 都不在（见 _onConnection.onFirst），而 ws 的 close() 不会替我们掐连接，只等 clients 空
    // → stop() 永远不返回（2026-12-11 隔离实测：挂扩展连接时 3~4s 关不完）。wss.clients 里
    // 是全量，包括没登记的，逐个 terminate。
    for (const socket of this.wss.clients) { try { socket.terminate(); } catch { /* 已关 */ } }
    await new Promise((resolve) => {
      // 兜底 2s：等不到也放行（比如一个字节都不发的 TCP 连接）；unref 避免兜底定时器拖住进程退出
      const timer = setTimeout(resolve, 2000);
      if (timer.unref) timer.unref();
      this.wss.close(() => { clearTimeout(timer); resolve(); });
    });
    this.wss = null;
  }
}
