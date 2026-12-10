// service/remote-frontend.mjs — 前端模式的「远程管理器」
//
// 场景：第二个 mcp-entry 进程发现端口被既有 service 占用（EADDRINUSE）时，不再退出，
// 而是以 frontend 身份连上既有 service，共用它的浏览器连接（README 的多实例承诺）。
// 线缆协议见 shared/protocol.mjs 的 FRONTEND_HELLO / FRONTEND_CMD 注释。
//
// 对 api.mjs 暴露与 ConnectionManager 相同的最小面：
//   - liveConnections() → 本地连接列表：后台每台浏览器一条（RemoteConnection），顺序 =
//     后台名单的顺序（第一条 = 默认浏览器）；后台没有浏览器时留一条不带 id 的占位连接
//     （命令照样发给后台裁决——这样浏览器后来连上时命令能通，没有则回 NO_BROWSER）；
//   - 'browser' 事件（start() 握手成功后发一次，载荷即第一条本地连接）；
//   - 'browserClosed' 事件（与后台的 ws 断开时发一次——service 侧浏览器全部断开会主动关掉
//     本连接；载荷是当时的默认连接）；
//   - snapshot() → 向 service 要一份实时浏览器名单，并按它对齐本地连接。
//
// 本地连接怎么对齐后台的浏览器（2026-12-09 之前只有一条、命令固定发给后台「排第一的
// 浏览器」，前端指定第二台浏览器不生效）：
//   - 每条命令都带目标浏览器的 id（browserId），后台按 id 路由：选的时候是谁、发的时候
//     就发给谁，不靠「排第几」。那台浏览器中途下线 → 后台回 BROWSER_NOT_FOUND，不换一台
//     （两台浏览器登录的账号可能不同）。
//   - 名单来源：握手快照 + 每次 snapshot()（体检、列浏览器、选浏览器之前都会向后台要）。
//     v1 没有浏览器上下线的推送，两次要名单之间本地列表可能滞后——所以「选浏览器」之前
//     先刷新；已开的标签页不受影响（它们的命令带 id）。
//   - 同一 instanceId 复用旧的连接对象（api 层的浏览器包装、标签页缓存挂在它上面）。
//
// 过渡期保护：后台还是旧版本（hello 应答没有 features.browserSelect）时，旧后台会无视
//   browserId、一律发给排第一的浏览器。所以对旧后台保持 v1.1.3 的原样：本地只有一条、
//   不带 id 的连接，命令一律不带 browserId；「指定浏览器」由工具层（mcp.mjs 的
//   pickBrowser）直接报错、不发给旧后台——宁可报错，也不悄悄用错浏览器。
//
// v1 限制（诚实声明）：
//   - 不订阅 page/lease/download/dialog/badge 等事件通知 → api 层的 tab 缓存
//     （url/title/removed）在前端模式不会因事件更新，只能靠 tab_info 等请求-响应兜底；
//     remoteConn.leases 恒为空（租约镜像只在 service 侧维护）。
//   - 本类自己不重连；「断线恢复」由入口负责（service/mcp-entry.mjs 的 scheduleRecovery）：
//     service 连接断开后，入口先试着接管端口变成新 service；端口已被新 service 占用就重新
//     以 frontend 身份接入。两条路径下正在运行的 MCP 会话都不用重启（回归测试见
//     test/multi-frontend.test.mjs 场景5d / 5e）；恢复完成前所有命令报错。
//     （2026-12-09：这里曾写着"不自动重连…直至本进程退出重启"，与入口的实际行为不符，
//     排查时误导过人——别再照着旧结论判断。）

import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import {
  FRONTEND_HELLO, FRONTEND_CMD, FRONTEND_BROWSERS, FRONTEND_FEATURE_BROWSER_SELECT,
  COMMANDS, ERR, PROTOCOL_VERSION,
} from '../shared/protocol.mjs';

const DEFAULTS = {
  host: '127.0.0.1',
  port: 7331,
  helloTimeoutMs: 3_000, // 连接 + mcp/hello 握手总上限（防端口被非本协议程序占用时挂死）
  cmdTimeoutMs: 20_000,  // 单条 mcp/cmd 超时（service 侧还会受其 15s cmd 超时约束）
};

/** JS Error（保留线缆错误 code/data，与 BrowserConnection 的错误形状一致）。 */
function rpcErr(message, code, data) {
  const e = new Error(message);
  e.code = code;
  if (data !== undefined) e.data = data;
  return e;
}

/**
 * 远程浏览器连接：代表后台的一台浏览器，身份来自后台的名单。
 * targeted=true → 命令带 browserId（后台按 id 路由）；false → 不带，由后台裁决发给谁
 * （占位连接，以及旧后台下的连接——旧后台不认识 browserId）。
 */
class RemoteConnection extends EventEmitter {
  constructor(frontend, info = {}, { targeted = false } = {}) {
    super();
    this.frontend = frontend;
    this.instanceId = info.instanceId ?? 'remote';
    this.family = info.family ?? 'remote';
    this.browserVersion = info.browserVersion ?? null;
    this.profileName = info.profileName ?? null;
    this.capabilities = Array.isArray(info.capabilities) ? info.capabilities : [];
    this.targeted = targeted;
    this.leases = new Map(); // 形状对齐（v1 无事件桥，恒为空）
  }

  get isClosed() { return this.frontend.isClosed; }

  /** 命令 → 包成 mcp/cmd 发给 service 路由（错误 code 原样透传）。 */
  cmd(method, params = {}, { timeoutMs } = {}) {
    if (typeof method !== 'string' || !COMMANDS[method]) {
      return Promise.reject(rpcErr(`unknown command: ${method}`, ERR.INVALID_PARAMS));
    }
    const wire = { command: method, params };
    if (this.targeted) wire.browserId = this.instanceId;
    return this.frontend._request(FRONTEND_CMD, wire, { timeoutMs });
  }
}

/** 前端模式的远程管理器：ws 连上既有 service，代理全部命令。 */
export class RemoteFrontend extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.opts = { ...DEFAULTS, ...opts };
    this.ws = null;
    this.conns = []; // 本地连接列表（见文件头；第一条 = 默认浏览器）
    this._closed = true;
    this._nextId = 1;
    this._pending = new Map(); // id -> {resolve, reject, timer}
    this.helloBrowsers = []; // 握手快照（hello 应答里附带的浏览器身份，会过期）
    this.browserSelect = false; // 后台支持按 browserId 路由（旧后台为 false）
  }

  get isClosed() { return this._closed; }
  get port() { return this.opts.port; }

  /** 连接 + mcp/hello 握手（总上限 helloTimeoutMs，失败抛清晰错误，绝不挂死）。 */
  async start() {
    if (this.ws) throw new Error('RemoteFrontend already started');
    const url = `ws://${this.opts.host}:${this.opts.port}`;
    const ws = new WebSocket(url);
    this.ws = ws;
    ws.on('error', () => { /* 统一由 open/close 路径处理 */ });

    const hello = await new Promise((resolve, reject) => {
      const fail = (err) => {
        cleanup();
        try { ws.terminate(); } catch { /* 已关 */ }
        reject(err);
      };
      const timer = setTimeout(
        () => fail(rpcErr(`mcp/hello timeout after ${this.opts.helloTimeoutMs}ms: ${url}`, ERR.INTERNAL)),
        this.opts.helloTimeoutMs,
      );
      const onOpen = () => {
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: FRONTEND_HELLO, params: { protocol: PROTOCOL_VERSION } }));
      };
      const onMessage = (data) => {
        let msg;
        try { msg = JSON.parse(String(data)); } catch { return; }
        if (!msg || msg.id !== 1) return;
        if (msg.result && msg.result.ok === true) { cleanup(); resolve(msg.result); return; }
        fail(rpcErr(`mcp/hello refused by ${url}: ${JSON.stringify(msg.error ?? msg.result ?? msg)}`, ERR.INTERNAL));
      };
      const onError = (err) => fail(rpcErr(`cannot connect to ${url}: ${(err && err.message) || err}`, ERR.INTERNAL));
      const onClose = () => fail(rpcErr(`connection to ${url} closed before mcp/hello reply`, ERR.INTERNAL));
      const cleanup = () => {
        clearTimeout(timer);
        ws.off('open', onOpen);
        ws.off('message', onMessage);
        ws.off('error', onError);
        ws.off('close', onClose);
      };
      ws.once('open', onOpen);
      ws.on('message', onMessage);
      ws.once('error', onError);
      ws.once('close', onClose);
    });

    this._closed = false;
    const snapshot = Array.isArray(hello.browsers) ? hello.browsers : [];
    this.helloBrowsers = snapshot;
    this.browserSelect = Array.isArray(hello.features) && hello.features.includes(FRONTEND_FEATURE_BROWSER_SELECT);
    this._syncConns(snapshot);
    ws.on('message', (data) => this._onMessage(data));
    ws.on('close', () => this._onClose());
    this.emit('browser', this.conns[0]);
    return this;
  }

  /** api.mjs 所需：本地连接列表（service 连接断开后为空）。 */
  liveConnections() {
    return this._closed ? [] : this.conns;
  }

  /**
   * 按后台的浏览器名单对齐本地连接。同一 instanceId 复用旧对象（api 层的浏览器包装、
   * 标签页缓存都挂在连接对象上）。名单为空 → 一条不带 id 的占位连接。
   * 旧后台（不认识 browserId）→ 只留第一条、且不带 id（v1.1.3 原样）。
   */
  _syncConns(browsers) {
    let list = Array.isArray(browsers)
      ? browsers.filter((b) => b && typeof b.instanceId === 'string' && b.instanceId)
      : [];
    if (!this.browserSelect) list = list.slice(0, 1);
    if (!list.length) {
      if (!this.conns.length || this.conns[0].targeted) this.conns = [new RemoteConnection(this, {})];
      return;
    }
    const prev = new Map(this.conns.map((c) => [c.instanceId, c]));
    const targeted = this.browserSelect;
    this.conns = list.map((info) => {
      const c = prev.get(info.instanceId);
      return (c && c.targeted === targeted) ? c : new RemoteConnection(this, info, { targeted });
    });
  }

  /**
   * 向后台要一份「实时浏览器名单」→ {browsers, live:true}，并按它对齐本地连接。
   * 本地连接只是后台那一刻的影子（后台没浏览器时是占位），所以"到底有没有浏览器、有哪几台"
   * 要问后台，不能看本地连接数。
   * 后台是旧版本（不认识 mcp/browsers）→ 退回握手快照并标 live:false（调用方据此提示
   * 名单可能过期，并拒绝"指定浏览器"）；其它失败（断线 / 超时）原样抛出。
   */
  async snapshot({ timeoutMs } = {}) {
    try {
      const r = await this._request(FRONTEND_BROWSERS, {}, { timeoutMs });
      const browsers = Array.isArray(r && r.browsers) ? r.browsers : [];
      this._syncConns(browsers);
      return { browsers, live: true };
    } catch (err) {
      if (err && err.code === ERR.METHOD_NOT_FOUND) return { browsers: this.helloBrowsers, live: false };
      throw err;
    }
  }

  /** 内部：发一条 frontend 请求并等待应答（超时/断线 reject，错误 code 透传）。 */
  _request(method, params, { timeoutMs = this.opts.cmdTimeoutMs } = {}) {
    if (this._closed || !this.ws || this.ws.readyState !== 1 /* OPEN */) {
      return Promise.reject(rpcErr('frontend connection closed', -32000));
    }
    return new Promise((resolve, reject) => {
      const id = this._nextId++;
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(rpcErr(`timeout: ${method}`, -32000));
      }, timeoutMs);
      this._pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this._pending.delete(id);
        reject(rpcErr(`send failed: ${err.message}`, -32000));
      }
    });
  }

  _onMessage(data) {
    let msg;
    try { msg = JSON.parse(String(data)); } catch { return; }
    if (!msg || typeof msg !== 'object' || msg.id === undefined) return; // v1 不订阅 service 通知
    const slot = this._pending.get(msg.id);
    if (!slot) return;
    this._pending.delete(msg.id);
    clearTimeout(slot.timer);
    if (msg.error) slot.reject(rpcErr(msg.error.message ?? 'rpc error', msg.error.code ?? ERR.INTERNAL, msg.error.data));
    else slot.resolve(msg.result ?? {});
  }

  _onClose() {
    if (this._closed) return;
    this._closed = true;
    for (const { reject, timer } of this._pending.values()) {
      clearTimeout(timer);
      reject(rpcErr('frontend connection closed', -32000));
    }
    this._pending.clear();
    if (this.conns.length) this.emit('browserClosed', this.conns[0]);
  }

  /** 断开（幂等；挂起命令立即 reject）。 */
  stop() {
    if (this.ws) { try { this.ws.terminate(); } catch { /* 已关 */ } }
    this._onClose();
  }
}
