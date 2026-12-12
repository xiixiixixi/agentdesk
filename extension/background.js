// agentdesk/extension/background.js
// MV3 service worker，单文件（no import / no bundler / no third-party libs / ES2020）。
// 角色：扩展 <--(Chrome Native Messaging)--> host（哑中继）<--(WS)--> service。
// 命令目录 / 事件 / 错误码 / CDP 白名单的唯一事实来源是 shared/protocol.mjs，
// 本文件按红线要求"硬拷贝"这些常量（扩展无法 import 仓库内模块）。
//
// SW（service worker）会被 Chrome 随时杀掉，因此关键状态全部落盘：
//   chrome.storage.local  : ab_instanceId（实例身份，跨浏览器会话稳定）
//   chrome.storage.session: ab_leases（租约表）/ ab_session（当前会话）/ ab_viewport（视口覆盖）
// 内存缓存（CDP 事件环 / 控制台日志环 / 对话框 / AX 节点表）是易失的，
// SW 重启后由后续事件自然重建——它们只是"最近事件"的缓存，不是权威状态。

'use strict';

// =====================================================================
// 【0. 常量与工具】 constants & utilities
// =====================================================================

const PROTOCOL_VERSION = 1;
const HOST_NAME = 'com.agentdesk.host'; // native messaging 宿主名（仅兼容旧安装；默认已改直连 WS）
const RUNTIME_CONFIG_PATH = 'runtime-config.json';
const ENABLED_KEY = 'ab_enabled'; // 弹窗开关：是否允许 AI 控制本浏览器（默认 true）
const CLAIM_KEY = 'ab_control_claim_ts'; // 受控权竞选时间戳（跨浏览器互斥） // setup 写入 extension/ 下的直连配置（mode/port/token/extensionIds）
const ALARM_RECONNECT = 'ab-reconnect';
const ALARM_KEEPALIVE = 'ab-keepalive'; // 30s 周期唤醒：MV3 SW 休眠后自动把 WS 重新连上（直连模式必需）
const BACKOFF_MS = [1000, 2000, 5000, 10000, 30000]; // 重连退避，30s 封顶
const REQ_TIMEOUT_MS = 20000;   // 出站 JSON-RPC 请求超时
const CAPABILITIES = ['cdp', 'screenshot', 'ax', 'locator', 'history', 'downloads', 'dialogs', 'viewport', 'webmcp', 'screencast'];
const LEASE_KEY = 'ab_leases';      // chrome.storage.session
const SESSION_KEY = 'ab_session';   // chrome.storage.session
const VIEWPORT_KEY = 'ab_viewport'; // chrome.storage.session
const BADGE_COLOR = '#f59e0b';      // agent 持有标签页的角标颜色（amber）
const MAX_CDP_EVENTS = 500;         // 每 tab CDP 事件环容量
const MAX_DEV_LOGS = 200;           // 每 tab 控制台日志环容量
const SNAPSHOT_MAX = 200 * 1024;    // locator_snapshot 截断 200KB
const WEBMCP_LIST_WAIT_MS = 2000;   // WebMCP.enable 后等 toolsAdded 事件的上限
const WEBMCP_INVOKE_WAIT_MS = 12000;// 等页面工具 execute 完成的上限（须低于 service 命令 15s 超时）
const SCREENCAST_MIN_INTERVAL_MS = 250; // 同 tab 投屏帧转发最小间隔（控流量；中间帧丢弃保最新）

// JSON-RPC 错误码（拷贝自 shared/protocol.mjs ERR）
const ERR = {
  PARSE: -32700, INVALID_REQUEST: -32600, METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602, INTERNAL: -32603,
  UNSUPPORTED_COMMAND: -32001,
  TAB_NOT_FOUND: -32002,
  LEASE_CONFLICT: -32003,
  CDP_DENIED: -32004,
  NOT_ATTACHED: -32005,
  NAVIGATION_BLOCKED: -32006,
  POLICY_BLOCKED: -32007,
  NO_BROWSER: -32008, // service 侧用（前端模式没有浏览器时）；扩展不产生，仅为与 shared 保持一致
  BROWSER_NOT_FOUND: -32009, // service 侧用（指定的浏览器不在线）；扩展不产生，仅为与 shared 保持一致
  WEBMCP_UNSUPPORTED: -32011,
};

// 事件名（拷贝自 shared/protocol.mjs EV；扩展只发通知，无 id）
const EV = {
  HELLO: 'ext/hello',
  BYE: 'ext/bye',
  PAGE: 'onPageEvent',
  CDP: 'onCDPEvent',
  CDP_DETACH: 'onCDPDetach',
  LEASE: 'onLeaseChange',
  DOWNLOAD: 'onDownloadChange',
  DIALOG: 'onJsDialog',
  BADGES: 'onBadgeChange',
  WEBMCP_TOOLS: 'onWebmcpTools', // v0.2.1 推送式发现（曾因硬拷贝漏加此行导致静默丢事件——见 test/sync.test.mjs）
  SCREENCAST_FRAME: 'onScreencastFrame', // v0.4.0 实时投屏帧（已 ack + 250ms 节流后转发）
  CONTROL_STATE: 'onControlState',       // v1.0.1 多浏览器受控权广播（互斥）
};

// CDP 白名单（硬拷贝 shared/protocol.mjs CDP_ALLOWLIST；tab_cdp_call 默认拒绝）
const CDP_ALLOWLIST = new Set([
  'Page.enable', 'Page.disable', 'Page.navigate', 'Page.reload', 'Page.stopLoading',
  'Page.captureScreenshot', 'Page.printToPDF', 'Page.getFrameTree', 'Page.getResourceTree',
  'Page.getResourceContent', 'Page.getNavigationHistory', 'Page.navigateToHistoryEntry',
  'Page.handleJavaScriptDialog', 'Page.setLifecycleEventsEnabled', 'Page.addScriptToEvaluateOnNewDocument',
  'Page.removeScriptToEvaluateOnNewDocument', 'Page.setInterceptFileChooserDialog', 'Page.setDownloadBehavior',
  'Page.startScreencast', 'Page.stopScreencast', 'Page.screencastFrameAck',
  'Runtime.enable', 'Runtime.evaluate', 'Runtime.callFunctionOn', 'Runtime.getProperties',
  'Runtime.releaseObject', 'Runtime.discardConsoleEntries', 'Runtime.addBinding', 'Runtime.removeBinding',
  'DOM.enable', 'DOM.getDocument', 'DOM.describeNode', 'DOM.getBoxModel', 'DOM.getContentQuads',
  'DOM.getNodeForLocation', 'DOM.resolveNode', 'DOM.scrollIntoViewIfNeeded', 'DOM.setFileInputFiles',
  'DOM.getFrameOwner', 'DOMSnapshot.captureSnapshot',
  'Input.dispatchMouseEvent', 'Input.dispatchKeyEvent', 'Input.insertText', 'Input.synthesizeScrollGesture', 'Input.dispatchDragEvent',
  'Network.enable', 'Network.disable', 'Network.getCookies', 'Network.getAllCookies', 'Network.setCookie',
  'Network.setCookies', 'Network.deleteCookies', 'Network.setExtraHTTPHeaders', 'Network.setCacheDisabled',
  'Emulation.setDeviceMetricsOverride', 'Emulation.clearDeviceMetricsOverride', 'Emulation.setFocusEmulationEnabled',
  'Accessibility.enable', 'Accessibility.disable', 'Accessibility.getFullAXTree',
  'Target.getTargets', 'Target.getTargetInfo', 'Target.setAutoAttach', 'Target.closeTarget',
  'Fetch.enable', 'Fetch.disable', 'Fetch.continueRequest', 'Fetch.failRequest', 'Fetch.fulfillRequest',
  'WebMCP.enable', 'WebMCP.disable', 'WebMCP.invokeTool', 'WebMCP.cancelInvocation',
]);

// 运行态（易失；权威数据在 chrome.storage，见文件头注释）
const st = {
  port: null,               // 当前 runtime.Port（native messaging 兼容通道）
  ws: null,                 // 当前 WebSocket（默认通道：扩展直连本地 service）
  connecting: false,        // 「发起连接」正在进行（并发入口去重；见 connectTransport）
  runtimeCfg: null,         // extension/runtime-config.json 内容（{mode:'ws', port, token, extensionIds}）
  enabled: true,            // 弹窗开关：false = 本浏览器不接受控制（不连接、不重连）
  controlClaimTs: 0,        // 最近一次「我要受控」时间戳（多浏览器互斥的竞选依据）
  activeInstanceId: null,   // 服务端广播的当前受控实例（null=无人；等于自己=本浏览器受控）
  activeLabel: null,        // 受控实例可读名字（如 "chrome 157"）
  connState: 'disconnected',// connected | reconnecting | disconnected
  reconnectAttempt: 0,      // 0 = 上次连接成功后尚未失败
  nextReqId: 1,             // 出站请求自增 id
  pending: new Map(),       // id -> {resolve, reject, timer, method} 挂起请求表
  attached: new Set(),      // 已通过 chrome.debugger.attach 持有的 tabId
  injected: new Set(),      // 已 addScriptToEvaluateOnNewDocument 注入定位器的 tabId
  viewport: null,           // {width, height} 当前视口覆盖（null = 无）
  session: null,            // {sessionId, turnId, name} 最近一次 session_setup
  leases: {},               // {tabId: lease} 与 chrome.storage.session 同步的镜像
  instanceId: '',           // 缓存的实例 id
  cdpRings: new Map(),      // tabId -> {seq, items:[{seq,method,params,ts}]}
  logRings: new Map(),      // tabId -> [{ts,level,text}]
  dialogs: new Map(),       // tabId -> Page.javascriptDialogOpening params
  axNodes: new Map(),       // tabId -> [{idx, backendDOMNodeId}]
  webmcpTools: new Map(),        // tabId -> Map(name -> CDP WebMCP.Tool)
  webmcpAddedWaiters: new Map(), // tabId -> [resolve]（等 toolsAdded 的命令挂起处）
  webmcpInvokeWaiters: new Map(),// invocationId -> resolve(params)（等 toolResponded）
  screencasts: new Map(),        // tabId -> {lastSentAt, pending, timer}（投屏中登记 + 节流状态）
};

function log(...args) { try { console.log('[ab]', ...args); } catch (e) { /* noop */ } }
function errMsg(e) { return (e && e.message) ? e.message : String(e); }
// 构造带 JSON-RPC code 的错误对象（处理器里 throw，统一在 dispatch 处转 error 响应）
function abErr(code, message, data) {
  const e = new Error(message);
  e.code = code;
  if (data !== undefined) e.data = data;
  return e;
}
// JSON 安全序列化（用于把参数内嵌进页面表达式）
function J(v) { return JSON.stringify(v); }

// =====================================================================
// 【1. 传输层】直连 WebSocket（默认）+ native messaging（兼容旧安装）
//   - setup 写 extension/runtime-config.json → 走 ws://127.0.0.1:<port>/?token=...
//   - 没有 runtime-config（老安装 / 商店版尚未配对）→ 退回 native messaging
//   - 两种通道共用同一套 JSON-RPC 帧与重连状态机
// =====================================================================

function setConnState(s) { st.connState = s; log('transport:', s); }
function transportOpen() { return st.ws ? st.ws.readyState === 1 : !!st.port; }

/** 读取 extension/runtime-config.json（不存在/非法 → null，退回 native） */
async function loadRuntimeConfig() {
  try {
    const r = await fetch(chrome.runtime.getURL(RUNTIME_CONFIG_PATH), { cache: 'no-store' });
    if (!r.ok) return null;
    const cfg = await r.json();
    if (cfg && cfg.mode === 'ws' && Number.isInteger(cfg.port) && typeof cfg.token === 'string' && cfg.token) return cfg;
    log('runtime-config invalid, fallback to native');
    return null;
  } catch { return null; } // 文件不存在 = 老安装，退回 native messaging
}

// 立即尝试建立连接；失败路径由 onTransportClosed / scheduleReconnect 驱动退避
async function connectTransport() {
  if (!st.enabled) return; // 用户在本浏览器关掉了开关
  if (st.port || st.ws) return;
  // 同一时刻只允许一次「发起连接」：bootstrap / onInstalled / 闹钟 / onStartup 会并发调进来，
  // 旧写法在 await 读配置期间两个入口都能通过上面的检查，各建一条 WS，后建的覆盖先建的，
  // 先建那条的 onopen 因 st.ws !== ws 直接返回——永远不发登记消息，也不会被关闭。
  // 2026-12-11 隔离实测：15 次重载 15 次双连接；真机 Chrome 重载后同样是两条。
  if (st.connecting) return;
  st.connecting = true;
  try {
    // 每次重连都重新读配置：端口/token 可能在安装、迁移、E2E 后被重写；
    // 旧实现缓存一次，会让扩展死磕一个过期端口（真机踩过：E2E 临时端口污染真实 Chrome）。
    st.runtimeCfg = await loadRuntimeConfig();
    // 等配置期间状态可能变了：开关被关掉，或别处已经连上 → 不再建
    if (!st.enabled || st.port || st.ws) return;
    if (st.runtimeCfg) { connectWebSocket(st.runtimeCfg); return; }
    connectNativeHost();
  } finally {
    st.connecting = false; // 释放占位：断线后的重连（onTransportClosed / 闹钟）仍要能发起
  }
}

/** 默认通道：扩展直连本地 service（无需 native host 清单，安装零配置） */
function connectWebSocket(cfg) {
  let ws;
  try {
    ws = new WebSocket('ws://127.0.0.1:' + cfg.port + '/?token=' + encodeURIComponent(cfg.token));
  } catch (e) {
    log('ws connect threw:', errMsg(e));
    scheduleReconnect();
    return;
  }
  st.ws = ws;
  ws.onopen = () => {
    if (st.ws !== ws) return;
    st.reconnectAttempt = 0;
    chrome.alarms.clear(ALARM_RECONNECT).catch(() => {});
    setConnState('connected');
    sendHello(); // 每次连上都重新注册（service 重启后也要重新认识我们）
  };
  ws.onmessage = (ev) => {
    try { onFrame(JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data))); }
    catch (e) { log('ws frame parse failed:', errMsg(e)); }
  };
  ws.onclose = () => onTransportClosed(ws);
  ws.onerror = () => { /* onclose 随后触发，统一在那里重连 */ };
}

/** 兼容通道：native messaging（旧安装有清单时使用） */
function connectNativeHost() {
  let port;
  try {
    port = chrome.runtime.connectNative(HOST_NAME);
  } catch (e) {
    log('connectNative threw:', errMsg(e));
    scheduleReconnect();
    return;
  }
  st.port = port;
  port.onMessage.addListener(onFrame);
  port.onDisconnect.addListener(() => onTransportClosed(port));
  st.reconnectAttempt = 0; // 连接建立成功，退避计数清零
  chrome.alarms.clear(ALARM_RECONNECT).catch(() => {});
  setConnState('connected');
  sendHello(); // 每次连上都重新注册（service 重启后也要重新认识我们）
}

// 断线（WS 或 native）：拒绝所有挂起请求；首次断开立即重试，之后按退避表用 chrome.alarms 重试
function onTransportClosed(which) {
  if (st.ws !== which && st.port !== which) return; // 过期通道的事件，忽略
  const lastErr = (chrome.runtime.lastError && chrome.runtime.lastError.message) || '';
  st.ws = null;
  st.port = null;
  rejectAllPending('transport disconnected' + (lastErr ? ': ' + lastErr : ''));
  setConnState('disconnected');
  if (!st.enabled) return; // 开关已关：不重连
  if (st.reconnectAttempt === 0) {
    st.reconnectAttempt = 1;
    connectTransport(); // 立即重试一次（spec：chrome.alarms + 立即重试）
    return;
  }
  scheduleReconnect();
}

function scheduleReconnect() {
  if (!st.enabled) return;
  st.reconnectAttempt += 1;
  // 下标钳制到 0：首次同步失败时 attempt-2 = -1 会取到 undefined（when=NaN 闹钟建不起来，
  // 重连链死亡）——2026-10-13 真 Chrome 实测复现修复
  const delay = BACKOFF_MS[Math.max(0, Math.min(st.reconnectAttempt - 2, BACKOFF_MS.length - 1))];
  setConnState('reconnecting');
  chrome.alarms.create(ALARM_RECONNECT, { when: Date.now() + delay });
  log('reconnect in', delay, 'ms (attempt', st.reconnectAttempt, ')');
}

// 入站帧路由：有 method → 命令/通知分发；有 id 无 method → 挂起请求配对
function onFrame(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (typeof msg.method === 'string') { handleInbound(msg); return; }
  if (msg.id !== undefined) {
    const p = st.pending.get(msg.id);
    if (!p) { log('unmatched response id', msg.id); return; }
    st.pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.error) {
      const e = new Error(msg.error.message || 'rpc error');
      e.code = msg.error.code; e.data = msg.error.data;
      p.reject(e);
    } else {
      p.resolve(msg.result);
    }
  }
}

// 出站请求：{jsonrpc,id,method,params}，20s 超时；断线即拒
function sendRequest(method, params) {
  return new Promise((resolve, reject) => {
    if (!transportOpen()) { reject(new Error('transport disconnected')); return; }
    const id = st.nextReqId++;
    const timer = setTimeout(() => {
      st.pending.delete(id);
      reject(new Error('request timeout: ' + method));
    }, REQ_TIMEOUT_MS);
    st.pending.set(id, { resolve, reject, timer, method });
    postFrame({ jsonrpc: '2.0', id, method, params: params || {} });
  });
}

// 出站通知（事件上报）：无 id，尽力而为
function sendNotification(method, params) {
  postFrame({ jsonrpc: '2.0', method, params: params || {} });
}

function postFrame(obj) {
  try {
    if (st.ws && st.ws.readyState === 1) { st.ws.send(JSON.stringify(obj)); return; }
    if (st.port) { st.port.postMessage(obj); }
  } catch (e) { log('postFrame failed:', errMsg(e)); }
}

function rejectAllPending(reason) {
  for (const [, p] of st.pending) { clearTimeout(p.timer); p.reject(new Error(reason)); }
  st.pending.clear();
}

// =====================================================================
// 【2. 注册】 ext/hello —— 连上即发，携带实例身份与能力
// =====================================================================

async function getInstanceId() {
  if (st.instanceId) return st.instanceId;
  const got = await chrome.storage.local.get('ab_instanceId');
  let v = got && got.ab_instanceId;
  if (!v) {
    v = crypto.randomUUID();
    await chrome.storage.local.set({ ab_instanceId: v });
  }
  st.instanceId = v;
  return v;
}

// 浏览器家族：按 UA 中的家族标记判断（Edge/Opera/Brave/Vivaldi 都带 Chrome/ 标记，需先判家族）
function detectFamily() {
  const ua = navigator.userAgent;
  if (ua.includes('Edg/')) return 'edge';
  if (ua.includes('OPR/')) return 'opera';
  if (ua.includes('Brave/')) return 'brave';
  if (ua.includes('Vivaldi/')) return 'vivaldi';
  return 'chrome';
}

function detectBrowserVersion() {
  const m = navigator.userAgent.match(/Chrome\/([\d.]+)/);
  return m ? m[1] : '';
}

/** 给用户看的浏览器名（"正在被谁使用"提示）。Arc 的 UA 与 Chrome 同构，显示为 chrome+主版本。 */
function browserLabel() {
  const fam = detectFamily();
  const ver = detectBrowserVersion().split('.')[0];
  return ver ? fam + ' ' + ver : fam;
}

async function sendHello() {
  try {
    sendNotification(EV.HELLO, {
      instanceId: await getInstanceId(),
      family: detectFamily(),
      browserVersion: detectBrowserVersion(),
      userAgent: navigator.userAgent,
      capabilities: CAPABILITIES.slice(),
      protocol: PROTOCOL_VERSION,
      // 受控权竞选：多浏览器同时开扩展时，服务端按 claimTs 选一个受控（互斥）
      control: { enabled: st.enabled, claimTs: st.controlClaimTs, label: browserLabel() },
    });
  } catch (e) { log('sendHello failed:', errMsg(e)); }
}

// =====================================================================
// 【5. 租约】 lease registry —— chrome.storage.session 持久化，扩展是权威
// =====================================================================

async function persistLeases() {
  try { await chrome.storage.session.set({ [LEASE_KEY]: st.leases }); }
  catch (e) { log('persistLeases failed:', errMsg(e)); }
}

function broadcastLease(tabId, lease) {
  sendNotification(EV.LEASE, { tabId, lease: lease || null });
}

async function setBadge(tabId) {
  try {
    await chrome.action.setBadgeBackgroundColor({ tabId, color: BADGE_COLOR });
    await chrome.action.setBadgeText({ tabId, text: '●' });
  } catch (e) { /* tab 可能已关闭，忽略 */ }
}

async function clearBadge(tabId) {
  try { await chrome.action.setBadgeText({ tabId, text: '' }); } catch (e) { /* 忽略 */ }
}

function sessionIdOf() { return st.session ? st.session.sessionId : 'adhoc'; }

// 登记租约；若被其他 active 会话持有 → LEASE_CONFLICT(-32003)
async function acquireLease(tabId, origin) {
  const existing = st.leases[String(tabId)];
  if (existing && existing.state === 'active' && existing.sessionId !== sessionIdOf()) {
    throw abErr(ERR.LEASE_CONFLICT, 'tab ' + tabId + ' is leased by session ' + existing.sessionId);
  }
  const lease = {
    tabId, sessionId: sessionIdOf(), turnId: st.session ? st.session.turnId : '',
    instanceId: st.instanceId || (await getInstanceId()), origin,
    claimedAt: Date.now(), state: 'active', status: 'default',
  };
  st.leases[String(tabId)] = lease;
  await persistLeases();
  await setBadge(tabId);
  broadcastLease(tabId, lease);
  return lease;
}

async function dropLease(tabId) {
  const key = String(tabId);
  if (!(key in st.leases)) return;
  delete st.leases[key];
  await persistLeases();
  await clearBadge(tabId);
  broadcastLease(tabId, null);
}

// =====================================================================
// 【6. attach 管理】 chrome.debugger 生命周期 + CDP 辅助
// =====================================================================

// 原始 sendCommand 包装：把 chrome.debugger 错误转成带 code 的异常
async function cdpSend(tabId, method, params) {
  try {
    return await chrome.debugger.sendCommand({ tabId }, method, params || {});
  } catch (e) {
    throw abErr(ERR.INTERNAL, 'CDP ' + method + ' failed: ' + errMsg(e));
  }
}

// 幂等 attach：已持有直接返回；attach 失败分两种——
//  1) "Another debugger ..."：可能是本扩展 SW 被杀后残留的 attach（attachment 属于扩展而非 SW 实例），
//     用一条轻量命令验证所有权（他方持有时我们的 sendCommand 会失败）；
//  2) 其他原因（tab 不存在 / 权限）：NOT_ATTACHED(-32005) 带原因。
async function ensureAttached(tabId) {
  if (st.attached.has(tabId)) return;
  let tab;
  try { tab = await chrome.tabs.get(tabId); }
  catch (e) { throw abErr(ERR.TAB_NOT_FOUND, 'no tab ' + tabId); }
  if (tab.status === 'unloaded') { /* 仍可 attach，忽略 */ }
  let attachedNow = true;
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
  } catch (e) {
    const msg = errMsg(e);
    if (!/another debugger|already attached/i.test(msg)) {
      throw abErr(ERR.NOT_ATTACHED, 'attach failed: ' + msg);
    }
    try { await chrome.debugger.sendCommand({ tabId }, 'Runtime.enable'); }
    catch (e2) { throw abErr(ERR.NOT_ATTACHED, 'debugger held by another client: ' + msg); }
    attachedNow = false; // 复用本扩展残留的 attach（无需重新 init 域，但仍确保基础域开启）
  }
  st.attached.add(tabId);
  try {
    await cdpSend(tabId, 'Page.enable', {});
    await cdpSend(tabId, 'Runtime.enable', {});
    await cdpSend(tabId, 'DOM.enable', {});
    if (st.viewport) await applyViewport(tabId); // 新 attach 应用当前视口
    // 附身即启用 WebMCP（v0.2.2）：不等首次 list——toolsAdded 从 attach 起就有第一推动。
    // 尽力而为：旧 Chrome 无此域时静默忽略（list 命令仍会给出明确 -32011 提示）。
    try { await cdpSend(tabId, 'WebMCP.enable', {}); } catch (e) { /* 不支持则跳过 */ }
  } catch (e) {
    if (attachedNow) { try { await chrome.debugger.detach({ tabId }); } catch (e2) { /* 忽略 */ } }
    st.attached.delete(tabId);
    throw abErr(ERR.NOT_ATTACHED, 'attach init failed: ' + errMsg(e));
  }
}

async function detachTab(tabId) {
  if (!st.attached.has(tabId)) return;
  st.attached.delete(tabId);
  st.injected.delete(tabId);
  try { await chrome.debugger.detach({ tabId }); } catch (e) { /* 已断开则忽略 */ }
}

async function applyViewport(tabId) {
  if (!st.viewport) return;
  await cdpSend(tabId, 'Emulation.setDeviceMetricsOverride', {
    width: st.viewport.width, height: st.viewport.height,
    deviceScaleFactor: 1, mobile: false,
  });
}

// =====================================================================
// 定位器运行时（注入页面的脚本）
//
// 为什么写成一个顶层函数（任务 A）："等元素可操作"要在两个地方跑——
//   ① 顶层网页仍走 Runtime.evaluate（下面的 LOCATOR_RUNTIME 字符串）；
//   ② 嵌套网页（iframe）必须走 chrome.scripting.executeScript({ func })，它要的是函数本身。
// 所以函数是唯一真身，字符串只是 toString() 生成的注入形式（两边永远同一份代码）。
// 约束：函数体自包含，不能引用任何外部变量（要被原样注入网页执行）。
// 提供 window.__abQuery(selectorDesc) -> Element[]（含 nth/first/and 收窄）、
//       window.__abAct(el, action, value)、window.__abRun(sel, action, value) -> {ok, value}、
//       window.__abWait(sel, action, value, timeoutMs) -> Promise<{ok, value}>（等元素可操作）
// 匹配语义参照 Playwright：text 大小写不敏感包含（exact 则 trim 后全等）；role 支持隐式角色映射
// 改这段脚本时：递增 AB_VERSION（让已注入旧版的页面拿到新版），并同步 test/locator-runtime.test.mjs
// =====================================================================

function abLocatorRuntime() {
  var AB_VERSION = 3; // 改动本脚本的行为时递增：已注入旧版的页面靠它让新版覆盖上去（用户不用刷新网页）
  if (window.__abReady >= AB_VERSION) { return; }
  window.__abReady = AB_VERSION;
  var IMPLICIT = {
    nav: 'navigation', main: 'main', aside: 'complementary', header: 'banner',
    footer: 'contentinfo', form: 'form', ul: 'list', ol: 'list', li: 'listitem',
    table: 'table', img: 'image', details: 'group', dialog: 'dialog',
    search: 'search', meter: 'meter', progress: 'progressbar',
    h1: 'heading', h2: 'heading', h3: 'heading', h4: 'heading', h5: 'heading', h6: 'heading'
  };
  var INPUT_BUTTON = { button: 1, submit: 1, reset: 1, image: 1 };
  function roleOf(el) {
    var r = el.getAttribute('role');
    if (r) { return String(r).trim().split(/\s+/)[0].toLowerCase(); }
    var tag = el.tagName ? el.tagName.toLowerCase() : '';
    if (tag === 'input') {
      var ty = (el.getAttribute('type') || 'text').toLowerCase();
      if (INPUT_BUTTON[ty]) { return 'button'; }
      if (ty === 'checkbox') { return 'checkbox'; }
      if (ty === 'radio') { return 'radio'; }
      if (ty === 'range') { return 'slider'; }
      if (ty === 'number') { return 'spinbutton'; }
      if (ty === 'search') { return 'searchbox'; }
      return 'textbox';
    }
    if (tag === 'a') { return el.getAttribute('href') != null ? 'link' : null; }
    if (tag === 'button') { return 'button'; }
    if (tag === 'select') { return 'combobox'; }
    if (tag === 'textarea') { return 'textbox'; }
    return IMPLICIT[tag] || null;
  }
  function ownText(el) {
    var s = '';
    for (var i = 0; i < el.childNodes.length; i++) {
      var n = el.childNodes[i];
      if (n.nodeType === 3) { s += n.nodeValue; }
    }
    return s;
  }
  function visibleText(el) {
    var t = el.innerText;
    return (typeof t === 'string' && t) ? t : ownText(el);
  }
  function labelOf(el) {
    var al = el.getAttribute('aria-label');
    if (al != null && al !== '') { return al; }
    var id = el.id;
    if (id) {
      var labels = document.querySelectorAll('label[for]');
      for (var i = 0; i < labels.length; i++) {
        if (labels[i].getAttribute('for') === id) { return visibleText(labels[i]); }
      }
    }
    var anc = el.closest ? el.closest('label') : null;
    if (anc) { return visibleText(anc); }
    return null;
  }
  function nameOf(el) {
    var al = el.getAttribute('aria-label');
    if (al != null && al !== '') { return al; }
    var lb = labelOf(el);
    if (lb) { return lb; }
    return visibleText(el);
  }
  function textMatch(actual, want, exact) {
    if (actual == null) { return false; }
    var w = String(want == null ? '' : want).trim().toLowerCase();
    if (w === '') { return false; }
    var a = String(actual).trim().toLowerCase();
    return exact ? a === w : a.indexOf(w) !== -1;
  }
  var SKIP = { script: 1, style: 1, noscript: 1, template: 1 };
  // nth / first 收窄（对应服务端 Locator 的 nth()/first()）：first → 第 1 个；nth → 第 nth+1 个（越界为空）
  function pick(els, sel) {
    if (sel.first === true) { return els.slice(0, 1); }
    var n = sel.nth;
    if (typeof n === 'number' && n >= 0 && n % 1 === 0) { return els.slice(n, n + 1); }
    return els;
  }
  function queryAll(sel) {
    var out = [];
    try {
      if (!sel || typeof sel !== 'object') { return out; }
      var kind = sel.kind, v = sel.value, exact = !!sel.exact;
      if (kind === 'and') {
        // 交集（对应服务端 Locator.and()）：两边各自经 __abQuery 求值（各自的 nth/first 先生效），
        // 按左边的顺序保留同时在右边的元素
        var parts = Array.isArray(v) ? v : [];
        if (parts.length !== 2) { return out; }
        var right = window.__abQuery(parts[1]);
        return window.__abQuery(parts[0]).filter(function (el) { return right.indexOf(el) !== -1; });
      }
      if (kind === 'css') {
        return Array.prototype.slice.call(document.querySelectorAll(String(v == null ? '' : v)));
      }
      var all = document.querySelectorAll('*');
      for (var i = 0; i < all.length; i++) {
        var el = all[i];
        var tag = el.tagName ? el.tagName.toLowerCase() : '';
        if (SKIP[tag]) { continue; }
        if (kind === 'testid') {
          if (el.getAttribute('data-testid') === String(v)) { out.push(el); }
        } else if (kind === 'placeholder') {
          var ph = el.getAttribute('placeholder');
          if (ph != null && textMatch(ph, v, exact)) { out.push(el); }
        } else if (kind === 'text') {
          if (!textMatch(visibleText(el), v, exact)) { continue; }
          var inner = false;
          for (var c = 0; c < el.children.length; c++) {
            if (textMatch(visibleText(el.children[c]), v, exact)) { inner = true; break; }
          }
          if (!inner) { out.push(el); }
        } else if (kind === 'label') {
          var lb = labelOf(el);
          if (textMatch(lb, v, exact)) { out.push(el); }
        } else if (kind === 'role') {
          var r = roleOf(el);
          if (r && r === String(v).toLowerCase()) {
            if (sel.name == null || textMatch(nameOf(el), sel.name, exact)) { out.push(el); }
          }
        }
      }
    } catch (e) { return out; }
    return out;
  }
  // 对外入口：查询 + 收窄。命令层的表达式（locatorCountExpr / locatorRunExpr / 元素截图）都调它。
  window.__abQuery = function (sel) { return pick(queryAll(sel), sel); };
  function fire(el, type, Ctor, opts) {
    var ev;
    try {
      ev = new Ctor(type, Object.assign({ bubbles: true, cancelable: true, composed: true, view: window }, opts || {}));
    } catch (e) {
      ev = document.createEvent('HTMLEvents');
      ev.initEvent(type, true, true);
    }
    try { el.dispatchEvent(ev); } catch (e) { }
  }
  function setValue(el, val) {
    var s = val == null ? '' : String(val);
    var proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype
      : el.tagName === 'SELECT' ? window.HTMLSelectElement.prototype
        : window.HTMLInputElement.prototype;
    var d = Object.getOwnPropertyDescriptor(proto, 'value');
    if (d && d.set) { d.set.call(el, s); } else { el.value = s; }
  }
  window.__abAct = function (el, action, value) {
    switch (action) {
      case 'click':
        if (el.scrollIntoView) { try { el.scrollIntoView({ block: 'center' }); } catch (e) { } }
        fire(el, 'pointerdown', window.PointerEvent || MouseEvent);
        fire(el, 'mousedown', MouseEvent);
        fire(el, 'pointerup', window.PointerEvent || MouseEvent);
        fire(el, 'mouseup', MouseEvent);
        el.click();
        return { clicked: true };
      case 'fill':
        el.focus();
        setValue(el, value);
        fire(el, 'input', window.InputEvent || Event);
        fire(el, 'change', Event);
        return { filled: value == null ? '' : String(value) };
      case 'press':
        var k = { key: String(value == null ? '' : value), code: String(value == null ? '' : value) };
        fire(el, 'keydown', KeyboardEvent, k);
        fire(el, 'keypress', KeyboardEvent, k);
        fire(el, 'keyup', KeyboardEvent, k);
        return { pressed: String(value == null ? '' : value) };
      case 'hover':
        fire(el, 'mouseover', MouseEvent);
        fire(el, 'mouseenter', MouseEvent, { bubbles: false });
        fire(el, 'mousemove', MouseEvent);
        return { hovered: true };
      case 'focus':
        el.focus();
        return { focused: true };
      case 'check':
      case 'uncheck':
        if ('checked' in el) {
          el.checked = action === 'check';
          fire(el, 'input', window.InputEvent || Event);
          fire(el, 'change', Event);
        }
        return { checked: !!el.checked };
      case 'select':
        setValue(el, value);
        fire(el, 'change', Event);
        return { selected: value == null ? '' : String(value) };
      case 'textContent': // 元素的全部文字（含隐藏部分），对应服务端 Locator.textContent()
        return el.textContent == null ? null : String(el.textContent);
      case 'innerText': // 渲染后的文字，对应服务端 Locator.innerText()
        return el.innerText == null ? null : String(el.innerText);
      default:
      case 'read':
        return {
          text: String(visibleText(el)).trim(),
          value: ('value' in el) ? el.value : null,
          visible: !!(el.offsetParent || el.getClientRects().length)
        };
    }
  };
  // 命令层 locator_action 的全部逻辑：按描述找元素 → 对第一个执行动作；返回 {ok, value}，永不抛出
  window.__abRun = function (sel, action, value) {
    try {
      var els = window.__abQuery(sel);
      if (!els.length) { return { ok: false, value: { __error: 'no matching element' } }; }
      if (action === 'allTextContents') { // 所有匹配元素的文字（数组），对应服务端 Locator.allTextContents()
        return { ok: true, value: els.map(function (el) { return el.textContent == null ? '' : String(el.textContent); }) };
      }
      var r = window.__abAct(els[0], action, value);
      return { ok: true, value: r === undefined ? null : r };
    } catch (e) {
      return { ok: false, value: { __error: String((e && e.message) || e) } };
    }
  };

  // ---- 等元素可操作（任务 A）----
  // 与 __abRun 的分工：__abRun 找到元素立刻执行（同步）；__abWait 每 100ms 复查一次，
  // 满足"这个动作需要的就绪条件"才执行，到点仍未满足则超时。原因短词（missing / detached /
  // hidden / unstable / disabled / not editable / readonly / obscured）会原样出现在给模型的报错里。
  var NON_TEXT_INPUT = {
    button: 1, submit: 1, reset: 1, checkbox: 1, radio: 1,
    file: 1, range: 1, color: 1, hidden: 1, image: 1
  };
  // 每种动作要求哪些条件（不在表里的动作——press / 读文字等——只要求元素存在）
  var WAIT_CHECKS = {
    click: { visible: 1, stable: 1, enabled: 1, hit: 1 },
    hover: { visible: 1, stable: 1, hit: 1 },
    fill: { visible: 1, enabled: 1, editable: 1 }
  };
  var WAIT_STATES = { attached: 1, visible: 1, hidden: 1, detached: 1 };
  function rectOf(el) {
    var r = el.getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  }
  function abVisible(el, rect) {
    var cs = null;
    try { cs = window.getComputedStyle(el); } catch (e) { }
    if (cs && (cs.visibility === 'hidden' || cs.display === 'none')) { return false; }
    var r = rect || rectOf(el);
    if (r.width > 0 || r.height > 0) { return true; }
    return !!(el.getClientRects && el.getClientRects().length);
  }
  function abDisabled(el) {
    if (el.disabled) { return true; }
    return !!(el.getAttribute && el.getAttribute('aria-disabled') === 'true');
  }
  // 返回 null = 可编辑；否则返回原因短词
  function abEditReason(el) {
    var tag = el.tagName ? String(el.tagName).toUpperCase() : '';
    var ok = false;
    if (tag === 'TEXTAREA') { ok = true; }
    else if (tag === 'INPUT') {
      var ty = el.getAttribute ? el.getAttribute('type') : null;
      ty = String(ty == null ? 'text' : ty).toLowerCase();
      ok = !NON_TEXT_INPUT[ty];
    }
    if (!ok && el.isContentEditable === true) { ok = true; }
    if (!ok) { return 'not editable'; }
    if (el.readOnly === true || (el.hasAttribute && el.hasAttribute('readonly'))) { return 'readonly'; }
    return null;
  }
  // 中心点被别的元素盖住 → obscured。elementFromPoint 给 null（那里什么都没有 / 测不到）
  // 不算盖住：这里只防"有东西压在上面"；真正的点击走元素自己的事件派发，不按坐标点。
  function abObscured(el, rect) {
    if (!document.elementFromPoint) { return false; }
    var x = rect.left + rect.width / 2;
    var y = rect.top + rect.height / 2;
    var hit = null;
    try { hit = document.elementFromPoint(x, y); } catch (e) { return false; }
    if (!hit) { return false; }
    if (hit === el) { return false; }
    return !(el.contains && el.contains(hit));
  }
  // waitFor 达成返回 null；否则返回原因短词
  function waitForReason(el, present, state) {
    if (state === 'attached') { return present ? null : 'missing'; }
    if (state === 'detached') { return present ? 'attached' : null; }
    var vis = present ? abVisible(el) : false;
    if (state === 'visible') { return vis ? null : (present ? 'hidden' : 'missing'); }
    return vis ? 'visible' : null; // hidden
  }
  // 等元素就绪后执行动作。返回 Promise<{ok, value}>，形状与 __abRun 相同；永不抛出。
  window.__abWait = function (sel, action, value, timeoutMs) {
    var total = (typeof timeoutMs === 'number' && timeoutMs > 0) ? timeoutMs : 0;
    if (action === 'waitFor' && !WAIT_STATES[String(value)]) {
      return Promise.resolve({ ok: false, value: { __error: 'waitFor: unknown state "' + value + '"' } });
    }
    return new Promise(function (resolve) {
      var deadline = Date.now() + total;
      var prev = null; // 上一轮的位置：位置稳定性要两轮一致（第一次没有可比 → unstable）
      function done(ok, v) { resolve({ ok: ok, value: v }); }
      function fail(reason) {
        done(false, { __error: 'timeout waiting for element (' + total + 'ms): ' + reason, __state: reason });
      }
      function step() {
        var els;
        try { els = window.__abQuery(sel); } catch (e) { els = []; }
        var el = (els && els.length) ? els[0] : null;
        var present = !!el && el.isConnected !== false;
        var reason = null;
        var rect = null;
        if (action === 'allTextContents') {
          // 与 __abRun 同形状：所有匹配元素的文字；只要求"有元素"，不要求可见
          if (!present) { reason = el ? 'detached' : 'missing'; }
          else {
            try { return done(true, els.map(function (e2) { return e2.textContent == null ? '' : String(e2.textContent); })); }
            catch (e) { return done(false, { __error: String((e && e.message) || e) }); }
          }
        } else if (action === 'waitFor') {
          reason = waitForReason(el, present, value);
          if (!reason) { return done(true, { state: value }); }
        } else if (el && !present) {
          reason = 'detached';
        } else {
          var need = WAIT_CHECKS[action] || null;
          if (need && present) {
            rect = rectOf(el);
            if (need.visible && !abVisible(el, rect)) { reason = 'hidden'; }
            if (!reason && need.stable) {
              // 后台标签页（看不见）里网页的定时器最慢 1 秒才醒一次，等第二轮位置量测会白等约 1 秒；
              // 而看不见的页面里动画是停的、位置不会动 → 直接当稳定（只记下这次矩形，不设原因）。
              // 看得见时行为不变：两轮矩形一致才算稳定；第一轮没有可比 → unstable。
              if (document.visibilityState !== 'hidden'
                && (!prev || rect.left !== prev.left || rect.top !== prev.top || rect.width !== prev.width || rect.height !== prev.height)) {
                reason = 'unstable';
              }
              prev = rect;
            }
            if (!reason && need.enabled && abDisabled(el)) { reason = 'disabled'; }
            if (!reason && need.editable) { reason = abEditReason(el); }
            if (!reason && need.hit && abObscured(el, rect)) { reason = 'obscured'; }
          } else if (!present) {
            reason = 'missing';
          }
        }
        if (!reason) {
          try {
            var rv = window.__abAct(el, action, value);
            return done(true, rv === undefined ? null : rv);
          } catch (e) {
            return done(false, { __error: String((e && e.message) || e) });
          }
        }
        if (Date.now() >= deadline) { return fail(reason); }
        setTimeout(step, 100);
      }
      step();
    });
  };
}

const LOCATOR_RUNTIME = '(' + abLocatorRuntime.toString() + ')();';

// ---- 注入网页的自包含函数（chrome.scripting.executeScript 的 func 要函数本身，必须自包含）----
//
// 为什么是"问路握手"：网页编号有两套——调试命令（DOM.getFrameOwner 等）用一长串字母数字，
// 扩展 chrome.scripting 用数字（0、3、4…），两套对不上（真机实测：拿数字去调 DOM.getFrameOwner
// 直接报 "Failed to deserialize params.frameId - string value expected"）。所以改成让网页自己报：
//   每个网页装一个应答器（记住自己的数字编号）→ 在上一层网页里向嵌入框的窗口问一句 →
//   只认"回答者就是这个元素的窗口"的回答 → 再让声称的编号回一句话核对（防网页谎报）。

/** 装在每个网页里的应答器：记住自己的数字编号；收到"问路"就把编号告诉提问的一方。 */
function abFrameProbeResponder(frameId) {
  window.__abFrameProbeId = frameId;
  if (window.__abFrameProbeOn) { return; }
  window.__abFrameProbeOn = true;
  window.addEventListener('message', function (e) {
    var d = e && e.data;
    // 只回答"问路"（没有 id 的消息），不回答"回答"（带 id 的消息）：
    // 上一层网页也装着应答器，若连回答也回，两边会互相不停回话（真机上是无限消息循环）。
    if (!d || typeof d !== 'object' || typeof d.__abFrameProbe !== 'string' || typeof d.id === 'number' || !e.source) { return; }
    try { e.source.postMessage({ __abFrameProbe: d.__abFrameProbe, id: window.__abFrameProbeId }, '*'); } catch (err) { /* 对方拒收就算了 */ }
  });
}

/**
 * "问路"：在上一层网页里按描述找到嵌入框元素，向它里面的网页问编号。
 * 只认 source 就是这个元素的窗口、且口令对得上的回答（别的网页冒充不了）。
 */
async function abAskFrame(sel, nonce, waitMs) {
  var els = window.__abQuery(sel);
  var el = els.length ? els[0] : null;
  if (!el) { return { missing: true }; }
  var tag = el.tagName || '';
  if (tag !== 'IFRAME' && tag !== 'FRAME') { return { notFrame: true, tag: tag }; }
  var win = el.contentWindow;
  if (!win) { return { noReply: true }; }
  return new Promise(function (resolve) {
    var timer = setTimeout(function () { window.removeEventListener('message', onMsg); resolve({ noReply: true }); }, waitMs);
    function onMsg(e) {
      var d = e && e.data;
      if (e.source === win && d && typeof d === 'object' && d.__abFrameProbe === nonce) {
        clearTimeout(timer); window.removeEventListener('message', onMsg); resolve({ id: d.id });
      }
    }
    window.addEventListener('message', onMsg);
    try { win.postMessage({ __abFrameProbe: nonce }, '*'); } catch (err) { clearTimeout(timer); window.removeEventListener('message', onMsg); resolve({ noReply: true }); }
  });
}

/** 核验用：让"声称的编号"对应的网页经它的上一层回一句话（口令只发给它，别的网页猜不到）。 */
function abFrameProbeReply(nonce) { window.parent.postMessage({ __abFrameProbe: nonce }, '*'); }

/** 核验用：在上一层网页里等这个嵌入框元素的窗口带着口令回话 → true；超时或不是它 → false。 */
async function abHearFrame(sel, nonce, waitMs) {
  var els = window.__abQuery(sel);
  var el = els.length ? els[0] : null;
  if (!el) { return false; }
  var win = el.contentWindow;
  if (!win) { return false; }
  return new Promise(function (resolve) {
    var timer = setTimeout(function () { window.removeEventListener('message', onMsg); resolve(false); }, waitMs);
    function onMsg(e) {
      var d = e && e.data;
      if (e.source === win && d && typeof d === 'object' && d.__abFrameProbe === nonce) {
        clearTimeout(timer); window.removeEventListener('message', onMsg); resolve(true);
      }
    }
    window.addEventListener('message', onMsg);
  });
}

/** 在嵌入框里执行定位动作：timeoutMs > 0 等元素可操作，否则与顶层一样直接执行（同步语义）。 */
async function abRunInPage(sel, action, value, timeoutMs) {
  var v = value === null ? undefined : value;
  if (timeoutMs > 0) { return window.__abWait(sel, action, v, timeoutMs); }
  return window.__abRun(sel, action, v);
}

/** 在嵌入框里数匹配元素个数（对应 locator_count）。 */
function abCountInPage(sel) {
  var els = window.__abQuery(sel);
  return els ? els.length : 0;
}

// 确保定位器在当前文档可用：新文档靠 addScriptToEvaluateOnNewDocument（一次），
// 当前文档靠每次 Runtime.evaluate 幂等补注入（运行时自带 __abReady 守卫）
async function ensureLocatorRuntime(tabId) {
  if (!st.injected.has(tabId)) {
    await cdpSend(tabId, 'Page.addScriptToEvaluateOnNewDocument', { source: LOCATOR_RUNTIME });
    st.injected.add(tabId);
  }
  await cdpSend(tabId, 'Runtime.evaluate', { expression: LOCATOR_RUNTIME, returnByValue: true });
}

// =====================================================================
// 嵌套网页（iframe）定位
//
// 真机实测（2026-12-09，Chrome 158 修订）：
//   - 跨站嵌入框会被 Chrome 单独分进程，页面级调试命令够不着它（Page.getFrameTree 看不到、
//     Page.createIsolatedWorld 报 "No frame for given id found"），但 chrome.scripting.executeScript
//     在所有嵌入框里都能用（同源、跨站、第三层都实测通过）。
//   - "网页编号"有两套且对不上：调试命令用一长串字母数字，scripting 用数字（0、3、4…）。
//     所以编号只能让网页自己报（问路握手），不能拿数字去调 DOM.getFrameOwner 反查。
// 执行动作 → 一律走 chrome.scripting.executeScript（指定网页编号）；
// 拿编号   → 在上一层网页里向嵌入框的窗口问路 + 回话核验（见上面四个 ab*Frame* 函数）。
// 边界：任意层数的嵌套网页都能定位（含跨站框，以及标注了禁止运行脚本的 sandbox 框——扩展注入
// 不受页面 sandbox 限制，已真机实测）；嵌入框还没加载完、或扩展没有该页面的主机权限时，会报"够不着"。
// 顶层网页的普通动作仍走原来的 Runtime.evaluate 路径。
// =====================================================================

/** 问路口令：每次重试都换新的（同一页面里多轮问路互不串台）。 */
function frameProbeNonce() { return 'ab-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10); }

/** 在指定网页里执行函数，返回其结果。没有任何结果 = 这一层网页已经没了。 */
async function runInFrame(tabId, frameId, func, args) {
  const results = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [frameId] },
    func,
    args: args || [],
  });
  if (!results || !results.length) {
    throw abErr(ERR.TAB_NOT_FOUND, 'frame ' + frameId + ' is gone');
  }
  return results[0].result;
}

/** 把定位器运行时注入到指定网页（运行时自带 __abReady 守卫，重复注入无害）。 */
async function injectRuntimeInFrame(tabId, frameId) {
  await runInFrame(tabId, frameId, abLocatorRuntime, []);
}

/** 枚举当前标签页的全部网页编号（含跨站嵌入框）。0 是顶层网页，一定在名单里。 */
async function allFrameIds(tabId) {
  let ids = [];
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => 0, // 只为拿每个网页的 frameId（实测返回值里带编号）
    });
    ids = (results || []).map((r) => r.frameId).filter((id) => typeof id === 'number');
  } catch (e) {
    // 页面里有没权限的嵌入框时整批会失败：至少还有顶层网页
    ids = [];
  }
  if (ids.indexOf(0) === -1) { ids.unshift(0); } // 顶层网页的编号一定是 0
  return ids;
}

/**
 * 解析一层嵌入框：在 parentFrameId 那层网页里问出 frameSel 描述的嵌入框对应的网页编号。
 * parentFrameId=null 表示顶层网页（编号 0）。
 * 找不到元素 / 没人应答 / 核验没过时每 100ms 重试，直到超时。
 */
async function findFrameId(tabId, parentFrameId, frameSel, timeoutMs) {
  const parent = parentFrameId === null ? 0 : parentFrameId;
  const deadline = Date.now() + (timeoutMs > 0 ? timeoutMs : 0);
  await injectRuntimeInFrame(tabId, parent); // 问路和听回答都在这一层网页里
  let sawElement = false; // 找到过嵌入框元素（但没人应答/核验没过）→ 超时时区分两种原因
  for (;;) {
    const ids = await allFrameIds(tabId);
    for (const id of ids) {
      try { await runInFrame(tabId, id, abFrameProbeResponder, [id]); } catch (e) { /* 装不上（没权限/不允许脚本）就跳过 */ }
    }
    const n1 = frameProbeNonce();
    const n2 = frameProbeNonce();
    const ans = await runInFrame(tabId, parent, abAskFrame, [frameSel, n1, 800]);
    if (ans && ans.notFrame) {
      throw abErr(ERR.INVALID_PARAMS,
        'frame selector matched <' + String(ans.tag || '?').toLowerCase() + '>, not an iframe/frame');
    }
    if (ans && typeof ans.id === 'number') {
      // 核验：先在这一层网页里挂上"听回答"的监听，再让声称的编号回话。
      // 顺序不能反：回话是异步消息，监听晚挂就会漏掉——先听后回才稳。
      const heardP = runInFrame(tabId, parent, abHearFrame, [frameSel, n2, 800])
        .then((v) => v === true, () => false);
      try { await runInFrame(tabId, ans.id, abFrameProbeReply, [n2]); } catch (e) { /* 注入失败按没通过处理 */ }
      const verified = await heardP;
      if (verified) { return ans.id; }
      sawElement = true; // 有网页应了声（哪怕报错编号）→ 元素是存在的
    } else if (!(ans && ans.missing)) {
      sawElement = true; // 找到元素了，但没人应答（noReply 等）
    }
    if (Date.now() >= deadline) {
      if (sawElement) {
        throw abErr(ERR.TAB_NOT_FOUND, 'found the frame element, but its document is unreachable: it may still be loading, or the extension has no host permission for it（找到了嵌入框元素，但够不着它里面的网页：可能还没加载完、或扩展没有这个页面的权限）');
      }
      throw abErr(ERR.TAB_NOT_FOUND, 'no matching element (frame): ' + J(frameSel));
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** 从外到内解析 frame 链：返回 { frameId, selector }（frameId=null 表示顶层网页）。 */
async function resolveFrameChain(tabId, selector, timeoutMs) {
  let frameId = null;
  let sel = selector;
  let guard = 0;
  while (sel && typeof sel === 'object' && sel.kind === 'frame' && guard < 100) {
    frameId = await findFrameId(tabId, frameId, sel.frame, timeoutMs);
    sel = sel.value;
    guard += 1;
  }
  return { frameId, selector: sel };
}

/** 命令里的 timeoutMs：缺省 5000；显式给出必须是 0..10000 的整数（0 = 不等待）。 */
function resolveWaitMs(p) {
  const t = p ? p.timeoutMs : undefined;
  if (t === undefined || t === null) { return 5000; }
  if (!Number.isInteger(t) || t < 0 || t > 10000) {
    throw abErr(ERR.INVALID_PARAMS, 'timeoutMs must be an integer between 0 and 10000');
  }
  return t;
}

/** 元素截图 / 文件上传还没有嵌入框版本（跨文档的矩形与文件框对象都拿不到）→ 明确拒绝。 */
function assertNotFrameSelector(selector) {
  const stack = [selector];
  let guard = 0;
  while (stack.length && guard < 1000) {
    guard += 1;
    const s = stack.pop();
    if (!s || typeof s !== 'object') { continue; }
    if (s.kind === 'frame') {
      throw abErr(ERR.INVALID_PARAMS, '嵌套网页（frame）里暂不支持元素截图/文件上传');
    }
    if (s.kind === 'and' && Array.isArray(s.value)) {
      for (const part of s.value) { stack.push(part); }
    }
  }
}

// =====================================================================
// 【3. 命令注册表】 command registry —— 实现 shared/protocol.mjs COMMANDS 全部命令
// =====================================================================

// 类型检查器：'string' | 'number' | 'boolean' | 'object' | 'array' | 'any'，支持 '[]' 数组与 '?' 可选
function checkPrim(t, v) {
  switch (t) {
    case 'string': return typeof v === 'string' ? null : 'must be string';
    case 'number': return (typeof v === 'number' && Number.isFinite(v)) ? null : 'must be number';
    case 'boolean': return typeof v === 'boolean' ? null : 'must be boolean';
    case 'object': return (v && typeof v === 'object' && !Array.isArray(v)) ? null : 'must be object';
    case 'array': return Array.isArray(v) ? null : 'must be array';
    default: return null; // 'any'
  }
}

// 返回 null 表示校验通过；返回字符串为错误描述（→ -32602）
function validateParams(spec, params) {
  if (params === null || typeof params !== 'object' || Array.isArray(params)) {
    return 'params must be an object';
  }
  for (const key of Object.keys(spec)) {
    const type = spec[key];
    const optional = type.endsWith('?');
    const base = optional ? type.slice(0, -1) : type;
    const v = params[key];
    if (v === undefined || v === null) {
      if (optional) continue;
      return key + ' is required';
    }
    if (base.endsWith('[]')) {
      const prim = base.slice(0, -2);
      if (!Array.isArray(v)) return key + ' must be ' + base;
      for (const item of v) {
        const e = checkPrim(prim, item);
        if (e) return key + ' item ' + e;
      }
    } else {
      const e = checkPrim(base, v);
      if (e) return key + ' ' + e;
    }
  }
  return null;
}

// ---- 会话生命周期 ----

async function cmdSessionSetup(p) {
  st.session = { sessionId: p.sessionId, turnId: p.turnId, name: '' };
  try { await chrome.storage.session.set({ [SESSION_KEY]: st.session }); } catch (e) { log(errMsg(e)); }
  return { ok: true };
}

async function cmdSessionKeepalive() {
  return { ok: true };
}

async function cmdNameSession(p) {
  if (st.session && st.session.sessionId === p.sessionId) {
    st.session.name = p.name;
    try { await chrome.storage.session.set({ [SESSION_KEY]: st.session }); } catch (e) { log(errMsg(e)); }
  }
  return { ok: true };
}

// finalize：本会话所有 active 租约置 finalized（含保留页）；关闭其中 origin=agent 且不在 keepTabIds 的标签页
async function cmdSessionFinalize(p) {
  const keep = new Set(p.keepTabIds || []);
  const mine = Object.values(st.leases).filter((l) => l.sessionId === p.sessionId);
  const toClose = [];
  for (const lease of mine) {
    if (lease.state !== 'active') continue;
    lease.state = 'finalized';
    await clearBadge(lease.tabId);
    broadcastLease(lease.tabId, lease);
    if (lease.origin === 'agent' && !keep.has(lease.tabId)) toClose.push(lease.tabId);
  }
  await persistLeases();
  // 本会话仍在投屏的标签页（含保留页）一律停投屏：会话结束不该留着帧流
  for (const lease of mine) {
    if (st.screencasts.has(lease.tabId)) {
      try { await screencastTeardown(lease.tabId); } catch (e) { /* 忽略 */ }
    }
  }
  for (const tabId of toClose) {
    try { await detachTab(tabId); } catch (e) { /* 忽略 */ }
    try { await chrome.tabs.remove(tabId); } catch (e) { /* 已关闭则忽略 */ }
  }
  if (st.session && st.session.sessionId === p.sessionId) {
    st.session = null;
    try { await chrome.storage.session.remove(SESSION_KEY); } catch (e) { log(errMsg(e)); }
  }
  return { ok: true, closedTabIds: toClose };
}

// ---- 浏览器级 ----

async function cmdBrowserStatus() {
  return {
    connected: st.connState === 'connected',
    instanceId: await getInstanceId(),
    family: detectFamily(),
    browserVersion: detectBrowserVersion(),
    agentTabIds: Object.values(st.leases)
      .filter((l) => l.origin === 'agent' && l.state === 'active')
      .map((l) => l.tabId),
    version: PROTOCOL_VERSION,
  };
}

async function cmdVisibilityGet() {
  const wins = await chrome.windows.getAll({ windowTypes: ['normal'], populate: false });
  return { visible: wins.some((w) => w.focused) };
}

async function cmdVisibilitySet(p) {
  if (p.visible) {
    const wins = await chrome.windows.getAll({ windowTypes: ['normal'], populate: false });
    if (!wins.length) throw abErr(ERR.INTERNAL, 'no normal window to focus');
    const target = wins.find((w) => w.focused) || wins[wins.length - 1];
    await chrome.windows.update(target.id, { focused: true });
  } else {
    const wins = await chrome.windows.getAll({ windowTypes: ['normal'], populate: false });
    for (const w of wins) await chrome.windows.update(w.id, { state: 'minimized' });
  }
  return { ok: true };
}

async function cmdViewportGet() {
  return { viewport: st.viewport || null };
}

async function cmdViewportSet(p) {
  if (!(p.width > 0 && p.height > 0 && p.width <= 10000 && p.height <= 10000)) {
    throw abErr(ERR.INVALID_PARAMS, 'width/height must be in (0, 10000]');
  }
  st.viewport = { width: Math.round(p.width), height: Math.round(p.height) };
  try { await chrome.storage.session.set({ [VIEWPORT_KEY]: st.viewport }); } catch (e) { log(errMsg(e)); }
  for (const tabId of st.attached) {
    try { await applyViewport(tabId); } catch (e) { log('viewport apply failed', tabId, errMsg(e)); }
  }
  return { ok: true, appliedTo: st.attached.size };
}

async function cmdViewportReset() {
  st.viewport = null;
  try { await chrome.storage.session.remove(VIEWPORT_KEY); } catch (e) { log(errMsg(e)); }
  for (const tabId of st.attached) {
    try { await cdpSend(tabId, 'Emulation.clearDeviceMetricsOverride', {}); } catch (e) { /* 忽略 */ }
  }
  return { ok: true };
}

async function cmdBrowserHistory(p) {
  const items = await chrome.history.search({ text: '', maxResults: p.limit || 50 });
  return {
    items: items.map((it) => ({ url: it.url || '', title: it.title || '', lastVisitedTs: it.lastVisitTime || 0 })),
  };
}

async function cmdBrowserOpenTabs() {
  const tabs = await chrome.tabs.query({});
  const rows = tabs.map((t) => ({
    tabId: t.id, title: t.title || '', url: t.pendingUrl || t.url || '',
    active: !!t.active, windowId: t.windowId, lastAccessed: t.lastAccessed || 0,
  }));
  rows.sort((a, b) => b.lastAccessed - a.lastAccessed);
  return { tabs: rows };
}

// ---- 标签页生命周期 ----

// 加入/创建 "Agent" 标签组（优先同窗口已有的同名组；失败不影响主流程）
// tab 分组是“锦上添花”：Arc 等非标准 Chromium 上 chrome.tabGroups.* 可能永远不 settle，
// 曾导致 tab_create 整条命令挂起（真机踩过）。加 1.5s 超时，超时就跳过分组，命令照常返回。
function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('timeout: ' + label)), ms)),
  ]);
}

async function addToAgentGroup(tabId, windowId) {
  try {
    await withTimeout((async () => {
      const groups = await chrome.tabGroups.query({ title: 'AgentDesk' });
      const same = groups.find((g) => g.windowId === windowId);
      const groupId = await chrome.tabs.group(
        same ? { tabIds: [tabId], groupId: same.id } : { tabIds: [tabId], createProperties: { windowId } }
      );
      if (!same) await chrome.tabGroups.update(groupId, { title: 'AgentDesk', color: 'grey' });
    })(), 1500, 'tabGroups');
  } catch (e) { log('agent group skipped:', errMsg(e)); }
}

async function cmdTabCreate(p) {
  const tab = await chrome.tabs.create({
    url: p.url || 'about:blank',
    active: !p.background,
    windowId: p.windowId,
  });
  await acquireLease(tab.id, 'agent');
  await addToAgentGroup(tab.id, tab.windowId);
  return { tabId: tab.id, url: tab.pendingUrl || tab.url || p.url || 'about:blank' };
}

// 认领已有标签页：title/url 传了就必须与现值完全一致（防 tabId 复用错认）
async function cmdTabClaim(p) {
  let tab;
  try { tab = await chrome.tabs.get(p.providerTabId); }
  catch (e) { throw abErr(ERR.TAB_NOT_FOUND, 'no tab ' + p.providerTabId); }
  const curUrl = tab.pendingUrl || tab.url || '';
  if (p.title !== undefined && p.title !== null && p.title !== (tab.title || '')) {
    throw abErr(ERR.TAB_NOT_FOUND, 'title mismatch (tabId reuse?): expected ' + J(p.title) + ' got ' + J(tab.title));
  }
  if (p.url !== undefined && p.url !== null && p.url !== curUrl) {
    throw abErr(ERR.TAB_NOT_FOUND, 'url mismatch (tabId reuse?): expected ' + J(p.url) + ' got ' + J(curUrl));
  }
  await acquireLease(tab.id, 'agent'); // 冲突 → -32003；不动标签组
  return { tabId: tab.id };
}

async function cmdTabClose(p) {
  try { await chrome.tabs.remove(p.tabId); }
  catch (e) { throw abErr(ERR.TAB_NOT_FOUND, 'cannot close tab ' + p.tabId + ': ' + errMsg(e)); }
  return { ok: true };
}

async function cmdTabInfo(p) {
  let tab;
  try { tab = await chrome.tabs.get(p.tabId); }
  catch (e) { throw abErr(ERR.TAB_NOT_FOUND, 'no tab ' + p.tabId); }
  return { url: tab.pendingUrl || tab.url || '', title: tab.title || '' };
}

async function cmdTabMark(p) {
  const allowed = ['deliverable', 'handoff', 'default'];
  if (!allowed.includes(p.status)) throw abErr(ERR.INVALID_PARAMS, 'status must be one of ' + allowed.join('|'));
  const lease = st.leases[String(p.tabId)];
  if (!lease) throw abErr(ERR.TAB_NOT_FOUND, 'tab ' + p.tabId + ' has no lease');
  lease.status = p.status;
  await persistLeases();
  broadcastLease(p.tabId, lease);
  return { ok: true };
}

async function cmdTabListAgentTabs(p) {
  const rows = [];
  for (const lease of Object.values(st.leases)) {
    if (lease.sessionId !== p.sessionId) continue;
    let info = { url: '', title: '' };
    try { const t = await chrome.tabs.get(lease.tabId); info = { url: t.pendingUrl || t.url || '', title: t.title || '' }; }
    catch (e) { /* 已关闭 */ }
    rows.push({ tabId: lease.tabId, status: lease.status || 'default', state: lease.state, ...info });
  }
  return { tabs: rows };
}

// ---- 导航 ----

async function cmdNavigateUrl(p) {
  try { await chrome.tabs.update(p.tabId, { url: p.url }); }
  catch (e) {
    const msg = errMsg(e);
    if (/no tab|cannot find|Invalid tab/i.test(msg)) throw abErr(ERR.TAB_NOT_FOUND, msg);
    throw abErr(ERR.NAVIGATION_BLOCKED, msg);
  }
  // 必须等加载完成再返回，否则调用方的 eval/定位器会跑在旧文档（about:blank）上
  const t = await waitTabComplete(p.tabId);
  return { ok: true, url: t.url, title: t.title };
}

// 轮询等待标签页 status=complete（chrome.tabs.update 的回调只代表导航已发起）
async function waitTabComplete(tabId, timeoutMs = 20000) {
  const t0 = Date.now();
  for (;;) {
    let tab = null;
    try { tab = await chrome.tabs.get(tabId); }
    catch (e) { throw abErr(ERR.TAB_NOT_FOUND, 'no tab ' + tabId); }
    if (tab.status === 'complete' || Date.now() - t0 > timeoutMs) return { url: tab.url, title: tab.title };
    await new Promise((r) => setTimeout(r, 150));
  }
}

async function navAction(p, fn, label) {
  try { await fn(p.tabId); }
  catch (e) {
    const msg = errMsg(e);
    if (/no tab|cannot find|Invalid tab/i.test(msg)) throw abErr(ERR.TAB_NOT_FOUND, 'no tab ' + p.tabId);
    throw abErr(ERR.INTERNAL, label + ' failed: ' + msg);
  }
  const t = await waitTabComplete(p.tabId);
  return { ok: true, url: t.url, title: t.title };
}

// ---- 检查与交互 ----

async function cmdTabEval(p) {
  await ensureAttached(p.tabId);
  const r = await cdpSend(p.tabId, 'Runtime.evaluate', {
    expression: p.expression,
    returnByValue: p.returnByValue === false ? false : true,
    awaitPromise: true,
  });
  if (r && r.exceptionDetails) {
    const d = r.exceptionDetails;
    const msg = (d.exception && (d.exception.description || d.exception.value)) || d.text || 'evaluation threw';
    return { value: { __error: String(msg) } };
  }
  const res = (r && r.result) || {};
  let value;
  if ('value' in res) value = res.value;
  else if (res.description !== undefined) value = res.description;
  else value = null;
  return { value: value === undefined ? null : value };
}

async function cmdTabScreenshot(p) {
  const format = p.format || 'png';
  if (format !== 'png' && format !== 'jpeg') throw abErr(ERR.INVALID_PARAMS, 'format must be png|jpeg');
  await ensureAttached(p.tabId);
  const shotParams = { format };
  if (format === 'jpeg' && typeof p.quality === 'number') {
    shotParams.quality = Math.max(0, Math.min(100, Math.round(p.quality)));
  }
  const r = await cdpSend(p.tabId, 'Page.captureScreenshot', shotParams);
  if (!r || !r.data) throw abErr(ERR.INTERNAL, 'empty screenshot');
  return { dataBase64: r.data };
}

// 元素级截图：定位器找第一个元素 → scrollIntoView → 取 getBoundingClientRect →
// Page.captureScreenshot 带 clip 裁剪。找不到元素按 TAB_NOT_FOUND 风格报错（与定位器一致）。
async function cmdElementScreenshot(p) {
  assertNotFrameSelector(p.selector); // 嵌入框版本暂不支持（跨文档矩形拿不到）
  await ensureAttached(p.tabId);
  await ensureLocatorRuntime(p.tabId);
  const expr = '(function(){try{'
    + 'var els=window.__abQuery(' + J(p.selector) + ');'
    + 'if(!els.length){return {ok:false,value:{__error:"no matching element"}};}'
    + 'var el=els[0];'
    + 'if(el.scrollIntoView){try{el.scrollIntoView({block:"center"});}catch(e){}}'
    + 'var r=el.getBoundingClientRect();'
    + 'return {ok:true,value:{x:r.left,y:r.top,width:r.width,height:r.height}};'
    + '}catch(e){return {ok:false,value:{__error:String(e&&e.message||e)}};}})()';
  const r = await cdpSend(p.tabId, 'Runtime.evaluate', { expression: expr, returnByValue: true });
  if (r && r.exceptionDetails) {
    throw abErr(ERR.INTERNAL, 'element query threw: ' + (r.exceptionDetails.text || ''));
  }
  const out = r && r.result && r.result.value;
  if (!out || !out.ok) {
    const why = out && out.value && out.value.__error;
    throw abErr(ERR.TAB_NOT_FOUND, 'element_screenshot: ' + (why || 'no matching element'));
  }
  const rect = out.value;
  if (!(rect.width > 0 && rect.height > 0)) {
    throw abErr(ERR.INTERNAL, 'element has no visible box (width/height <= 0)');
  }
  // scrollIntoView 后等一拍让渲染落定再截（clip 坐标取的是滚动后的视口系位置）
  await new Promise((res) => setTimeout(res, 120));
  const shot = await cdpSend(p.tabId, 'Page.captureScreenshot', {
    format: 'png',
    clip: { x: rect.x, y: rect.y, width: rect.width, height: rect.height, scale: 1 },
  });
  if (!shot || !shot.data) throw abErr(ERR.INTERNAL, 'empty element screenshot');
  return { dataBase64: shot.data };
}

// 文件上传（ab_upload_file / Locator.setInputFiles）：定位器找到 <input type=file>，
// 用 CDP DOM.setFileInputFiles 直接设置文件（浏览器照常触发 input/change 事件）。
// 文件在不在由服务端先验证；这里只管「元素对不对、个数对不对」。
// 本机文件交给网页 = 数据外发，服务端策略门默认要求人工确认。
// 逻辑测试见 test/extension-set-files.test.mjs（取本函数原文 + 假调试通道）。
async function cmdTabSetFiles(p) {
  assertNotFrameSelector(p.selector); // 嵌入框版本暂不支持（文件框对象跨文档拿不到）
  await ensureAttached(p.tabId);
  await ensureLocatorRuntime(p.tabId);
  // 先拿到元素的对象引用（objectId）：找不到 → 与定位器一致的 TAB_NOT_FOUND
  const expr = '(function(){ var els = window.__abQuery(' + J(p.selector) + '); return els.length ? els[0] : null; })()';
  const r = await cdpSend(p.tabId, 'Runtime.evaluate', { expression: expr, returnByValue: false });
  const objectId = r && r.result && r.result.objectId;
  if (!objectId) throw abErr(ERR.TAB_NOT_FOUND, 'tab_set_files: no matching element');
  try {
    const info = await cdpSend(p.tabId, 'Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: 'function(){ return { file: this.tagName === "INPUT" && this.type === "file", multiple: !!this.multiple }; }',
      returnByValue: true,
    });
    const v = (info && info.result && info.result.value) || {};
    if (v.file !== true) throw abErr(ERR.INVALID_PARAMS, 'tab_set_files: target element is not <input type=file>');
    if (v.multiple !== true && p.files.length > 1) {
      throw abErr(ERR.INVALID_PARAMS, 'tab_set_files: input accepts a single file, got ' + p.files.length);
    }
    await cdpSend(p.tabId, 'DOM.setFileInputFiles', { objectId, files: p.files });
  } finally {
    await cdpSend(p.tabId, 'Runtime.releaseObject', { objectId }).catch(() => {}); // 临时引用用完即释放
  }
  return { ok: true, files: p.files.length };
}

// AX 树里值得展示的角色（可交互 + 文本类）
const AX_KEEP_ROLES = new Set([
  'button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox', 'option', 'checkbox',
  'radio', 'switch', 'slider', 'spinbutton', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
  'tab', 'treeitem', 'statictext', 'heading', 'alert', 'dialog',
]);

async function cmdTabAxGetState(p) {
  await ensureAttached(p.tabId);
  await cdpSend(p.tabId, 'Accessibility.enable', {});
  const r = await cdpSend(p.tabId, 'Accessibility.getFullAXTree', {});
  const nodes = (r && r.nodes) || [];
  const nodeById = new Map(nodes.map((n) => [n.nodeId, n]));
  // 深度：沿 parentId 上溯，带 memo；环/坏链由 64 层守卫兜底
  const depth = new Map();
  for (const n of nodes) {
    let d = 0, cur = n, guard = 0;
    while (cur.parentId != null && guard++ < 64) {
      const parent = nodeById.get(cur.parentId);
      if (!parent) break;
      if (depth.has(parent.nodeId)) { d += depth.get(parent.nodeId) + 1; break; }
      d += 1; cur = parent;
    }
    depth.set(n.nodeId, d);
  }
  const lines = [];
  const axNodes = [];
  for (const n of nodes) {
    if (n.ignored) continue;
    const d = depth.get(n.nodeId) || 0;
    if (d > 12) continue; // 深度上限 12
    const role = String((n.role && n.role.value) || 'unknown');
    const name = String((n.name && n.name.value) || '');
    const keep = name !== '' || AX_KEEP_ROLES.has(role);
    if (!keep) continue;
    const states = [];
    for (const prop of (n.properties || [])) {
      if (prop.value && prop.value.type === 'boolean' && prop.value.value === true) states.push(prop.name + '=true');
    }
    const idx = axNodes.length;
    axNodes.push({ idx, backendDOMNodeId: n.backendDOMNodeId || 0 });
    let line = '  '.repeat(d) + idx + ': ' + role + (name ? ' "' + name.slice(0, 300) + '"' : '')
      + (states.length ? ' [' + states.join(', ') + ']' : '');
    if (line.length > 400) line = line.slice(0, 400) + '…';
    lines.push(line);
    if (lines.length >= 800) { lines.push('…(truncated at 800 lines)'); break; }
  }
  st.axNodes.set(p.tabId, axNodes); // 供 tab_ax_action 用 elementIndex 反查
  return { ax: lines.join('\n') };
}

async function cmdTabAxAction(p) {
  await ensureAttached(p.tabId);
  if (!st.axNodes.has(p.tabId)) await cmdTabAxGetState({ tabId: p.tabId }); // 无缓存则先取一次
  const node = (st.axNodes.get(p.tabId) || []).find((n) => n.idx === p.elementIndex);
  if (!node || !node.backendDOMNodeId) {
    throw abErr(ERR.INVALID_PARAMS, 'bad elementIndex ' + p.elementIndex + ' (refresh with tab_ax_get_state)');
  }
  const be = node.backendDOMNodeId;
  if (p.action === 'click') {
    const r = await cdpSend(p.tabId, 'DOM.getBoxModel', { backendNodeId: be });
    const q = (r && r.model && r.model.content) || [];
    if (q.length < 8) throw abErr(ERR.INTERNAL, 'node has no box model (not rendered?)');
    let x = 0, y = 0;
    for (let i = 0; i < 8; i += 2) { x += q[i]; y += q[i + 1]; }
    const cx = Math.round(x / 4), cy = Math.round(y / 4); // 四角平均 = 中心
    await cdpSend(p.tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: 'left', clickCount: 1 });
    await cdpSend(p.tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx, y: cy, button: 'left', clickCount: 1 });
    return { ok: true };
  }
  if (p.action === 'focus') {
    // Tab 键聚焦不可靠：用节点对象直接调 el.focus()
    const r = await cdpSend(p.tabId, 'DOM.resolveNode', { backendNodeId: be });
    const objectId = r && r.object && r.object.objectId;
    if (!objectId) throw abErr(ERR.INTERNAL, 'cannot resolve node to object');
    await cdpSend(p.tabId, 'Runtime.callFunctionOn', {
      objectId, functionDeclaration: 'function(){ this.focus(); }', returnByValue: true,
    });
    if (p.text) await cdpSend(p.tabId, 'Input.insertText', { text: p.text });
    return { ok: true };
  }
  if (p.action === 'scroll') {
    // scrollIntoViewIfNeeded 需要 nodeId（AX 树给的是 backendDOMNodeId，先 describeNode 换取）
    const r = await cdpSend(p.tabId, 'DOM.describeNode', { backendNodeId: be });
    const nodeId = r && r.node && r.node.nodeId;
    if (!nodeId) throw abErr(ERR.INTERNAL, 'cannot describe node');
    await cdpSend(p.tabId, 'DOM.scrollIntoViewIfNeeded', { nodeId });
    return { ok: true };
  }
  throw abErr(ERR.INVALID_PARAMS, 'action must be click|focus|scroll');
}

async function cmdTabGetJsDialog(p) {
  return { dialog: st.dialogs.get(p.tabId) || null };
}

async function cmdTabHandleJsDialog(p) {
  await ensureAttached(p.tabId);
  const params = { accept: p.accept };
  if (p.promptText !== undefined && p.promptText !== null) params.promptText = p.promptText;
  await cdpSend(p.tabId, 'Page.handleJavaScriptDialog', params);
  st.dialogs.delete(p.tabId); // 处理完清缓存
  return { ok: true };
}

async function cmdTabDevLogs(p) {
  const ring = st.logRings.get(p.tabId) || [];
  const limit = p.limit || 50;
  return { logs: ring.slice(-limit) };
}

// service worker 无 DOM 剪贴板；诚实返回失败而不是假装成功（README 已注明替代方案）
async function cmdTabClipboardWriteText() {
  return { ok: false, reason: 'use locator fill' };
}

// ---- 定位器命令（在页面内执行 __abQuery / __abAct） ----

// 命令层表达式拼装（纯函数；test/locator-runtime.test.mjs 取原文连同网页脚本一起测，
// 保证服务端发来的命令和网页里的脚本对得上）
function locatorCountExpr(selector) { return 'window.__abQuery(' + J(selector) + ').length'; }
function locatorRunExpr(selector, action, value) { return 'window.__abRun(' + J(selector) + ',' + J(action) + ',' + (value === undefined || value === null ? 'undefined' : J(value)) + ')'; }
// 等元素可操作（异步）：与 locatorRunExpr 同参，多一个超时；网页里返回 Promise
function locatorWaitExpr(selector, action, value, timeoutMs) { return 'window.__abWait(' + J(selector) + ',' + J(action) + ',' + (value === undefined || value === null ? 'undefined' : J(value)) + ',' + J(timeoutMs) + ')'; }

// 把网页返回的 {ok, value} 统一成命令结果：失败时补顶层 error / errorCode，
// 让服务端能报出"为什么失败"（原来只有一句没信息量的 locator click failed）。
function locatorOutcome(out) {
  if (!out || out.ok !== false) { return out; }
  const v = (out.value && typeof out.value === 'object') ? out.value : {};
  const res = Object.assign({}, out);
  res.error = (typeof v.__error === 'string' && v.__error) ? v.__error : 'locator action failed';
  res.errorCode = (v.__state !== undefined) ? 'TIMEOUT' : ERR.TAB_NOT_FOUND;
  return res;
}

async function cmdLocatorCount(p) {
  await ensureAttached(p.tabId);
  // frame 链：在顶层网页里找 → 可能一层套一层；没有 frame 时 resolved.frameId 为 null
  const resolved = await resolveFrameChain(p.tabId, p.selector, resolveWaitMs(p));
  if (resolved.frameId !== null) {
    await injectRuntimeInFrame(p.tabId, resolved.frameId);
    const n = await runInFrame(p.tabId, resolved.frameId, abCountInPage, [resolved.selector]);
    return { count: (typeof n === 'number') ? n : 0 };
  }
  await ensureLocatorRuntime(p.tabId);
  const r = await cdpSend(p.tabId, 'Runtime.evaluate', {
    expression: locatorCountExpr(resolved.selector),
    returnByValue: true,
  });
  if (r && r.exceptionDetails) throw abErr(ERR.INTERNAL, 'locator query threw: ' + (r.exceptionDetails.text || ''));
  return { count: (r && r.result && typeof r.result.value === 'number') ? r.result.value : 0 };
}

// 逻辑在网页里（顶层网页走 __abRun / __abWait，嵌入框里走 abRunInPage）；
// 这里负责解析 frame 链、拼表达式、发出去并统一失败形状。
async function cmdLocatorAction(p) {
  await ensureAttached(p.tabId);
  const timeoutMs = resolveWaitMs(p);
  const resolved = await resolveFrameChain(p.tabId, p.selector, timeoutMs);
  if (resolved.frameId !== null) {
    // 嵌入框：调试命令够不着，改用 chrome.scripting 指定网页编号执行
    await injectRuntimeInFrame(p.tabId, resolved.frameId);
    const value = (p.value === undefined || p.value === null) ? null : p.value;
    const out = await runInFrame(p.tabId, resolved.frameId, abRunInPage, [resolved.selector, p.action, value, timeoutMs]);
    return locatorOutcome(out);
  }
  await ensureLocatorRuntime(p.tabId);
  // allTextContents 是"读全部匹配"，没有可操作性可言：即使有超时也走原来的同步路径
  const useWait = timeoutMs > 0 && p.action !== 'allTextContents';
  const params = {
    expression: useWait
      ? locatorWaitExpr(resolved.selector, p.action, p.value, timeoutMs)
      : locatorRunExpr(resolved.selector, p.action, p.value),
    returnByValue: true,
  };
  if (useWait) { params.awaitPromise = true; }
  const r = await cdpSend(p.tabId, 'Runtime.evaluate', params);
  if (r && r.exceptionDetails) {
    const msg = r.exceptionDetails.text || 'action threw';
    return { ok: false, error: msg, value: { __error: msg } };
  }
  const out = (r && r.result && r.result.value) || { ok: false, value: { __error: 'no result' } };
  return locatorOutcome(out);
}

async function cmdLocatorSnapshot(p) {
  await ensureAttached(p.tabId);
  const r = await cdpSend(p.tabId, 'Runtime.evaluate', {
    expression: 'document.documentElement ? document.documentElement.outerHTML : ""',
    returnByValue: true,
  });
  let html = (r && r.result && typeof r.result.value === 'string') ? r.result.value : '';
  if (html.length > SNAPSHOT_MAX) html = html.slice(0, SNAPSHOT_MAX) + '…(truncated at 200KB)';
  return { html };
}

// ---- 登录表单探测（ab_login 的第一步；只读，值不经过本命令）----
//
// 页面内一次 Runtime.evaluate 完成：找可见 input[type=password]（第一个）→
// scope 取其所属 form（无 form 退整文档）→ 同 scope 的用户名候选（优先
// autocomplete=username，其次 name/id/placeholder 语义，再次密码框之前最近的
// text/email/tel）→ 提交按钮 → one-time-code 框（或同表单第二个密码风格框）。
// 每个字段生成 {kind:'css', value} 定位器描述（#id 唯一优先 → name/autocomplete
// 属性唯一 → nth-of-type 路径），service 端用它走 locator_action fill/click。

const LOGIN_DETECT_EXPR = '(function(){try{'
  + 'function vis(el){return !!(el.offsetParent||el.getClientRects().length);}'
  + 'function uniq(sel){try{return document.querySelectorAll(sel).length===1;}catch(e){return false;}}'
  + 'var SAFE_ID=/^[A-Za-z][A-Za-z0-9_-]*$/;var SAFE_ATTR=/^[\w.-]+$/;'
  + 'function cssFor(el){'
  + '  var t=el.tagName.toLowerCase();'
  + '  var id=el.getAttribute("id");'
  + '  if(id&&SAFE_ID.test(id)&&uniq("#"+id)){return "#"+id;}'
  + '  var nm=el.getAttribute("name");'
  + '  if(nm&&SAFE_ATTR.test(nm)&&uniq(t+\'[name="\'+nm+\'"]\')){return t+\'[name="\'+nm+\'"]\';}'
  + '  var ac=el.getAttribute("autocomplete");'
  + '  if(ac&&SAFE_ATTR.test(ac)&&uniq(t+\'[autocomplete="\'+ac+\'"]\')){return t+\'[autocomplete="\'+ac+\'"]\';}'
  + '  var parts=[];var cur=el;var guard=0;'
  + '  while(cur&&cur.nodeType===1&&guard++<25){'
  + '    var tag=cur.tagName.toLowerCase();'
  + '    if(tag==="html"){parts.unshift("html");break;}'
  + '    var idx=1;var sib=cur;'
  + '    while((sib=sib.previousElementSibling)){if(sib.tagName===cur.tagName){idx++;}}'
  + '    parts.unshift(tag+":nth-of-type("+idx+")");'
  + '    cur=cur.parentNode;'
  + '    if(cur&&cur.nodeType===1){var pid=cur.getAttribute&&cur.getAttribute("id");'
  + '      if(pid&&SAFE_ID.test(pid)&&uniq("#"+pid)){parts.unshift("#"+pid);break;}}'
  + '  }'
  + '  return parts.join(">");'
  + '}'
  + 'var pws=[].slice.call(document.querySelectorAll("input[type=password]")).filter(vis);'
  + 'if(!pws.length){return {found:false,reason:"no visible password input"};}'
  + 'var pw=pws[0];'
  + 'var scope=(pw.form&&pw.form.querySelector)?pw.form:document;'
  + 'function textInputs(root){return [].slice.call(root.querySelectorAll("input")).filter(function(el){'
  + '  if(el===pw||el.type==="password"||!vis(el)){return false;}'
  + '  var t=(el.getAttribute("type")||"text").toLowerCase();'
  + '  return t==="text"||t==="email"||t==="tel";'
  + '});}'
  + 'var users=textInputs(scope);'
  + 'var u=users.find(function(a){return /username/i.test(a.getAttribute("autocomplete")||"");})'
  + '  ||users.find(function(a){return /(user|email|account|login|mail)/i.test((a.getAttribute("name")||"")+" "+(a.getAttribute("id")||"")+" "+(a.getAttribute("placeholder")||""));})'
  + '  ||users.filter(function(a){return !!(a.compareDocumentPosition(pw)&Node.DOCUMENT_POSITION_FOLLOWING);}).pop()'
  + '  ||users[0]||null;'
  + 'var btn=null;'
  + 'if(scope!==document){btn=scope.querySelector(\'button[type=submit],input[type=submit],button:not([type]),input[type=image]\');}'
  + 'if(btn&&!vis(btn)){btn=null;}'
  + 'if(!btn){'
  + '  var btns=[].slice.call(document.querySelectorAll(\'button,[role=button],input[type=submit],input[type=image]\')).filter(vis);'
  + '  btn=btns.find(function(b){return /(log\\s?in|sign\\s?in|continue|submit|登录|登陆|log\\s?on)/i.test((b.innerText||"")+" "+(b.value||"")+" "+(b.getAttribute("aria-label")||""));})||null;'
  + '}'
  + 'var otps=[].slice.call(scope.querySelectorAll(\'input[autocomplete="one-time-code"]\')).filter(vis);'
  + 'var otp=otps[0]||null;'
  + 'if(!otp&&pws.length>1&&pw.form&&pws[1].form===pw.form){otp=pws[1];}'
  + 'return {found:true,'
  + '  username:u?{kind:"css",value:cssFor(u)}:null,'
  + '  password:{kind:"css",value:cssFor(pw)},'
  + '  submit:btn?{kind:"css",value:cssFor(btn)}:null,'
  + '  totp:otp&&otp!==pw?{kind:"css",value:cssFor(otp)}:null};'
  + '}catch(e){return {found:false,reason:String(e&&e.message||e)};}})()';

async function cmdLoginDetect(p) {
  await ensureAttached(p.tabId);
  const r = await cdpSend(p.tabId, 'Runtime.evaluate', { expression: LOGIN_DETECT_EXPR, returnByValue: true });
  if (r && r.exceptionDetails) {
    throw abErr(ERR.INTERNAL, 'login_detect threw: ' + (r.exceptionDetails.text || ''));
  }
  const out = r && r.result && r.result.value;
  if (!out || typeof out !== 'object' || typeof out.found !== 'boolean') {
    return { found: false, reason: 'login_detect: no result' };
  }
  return out;
}

// ---- CDP 直通 ----

async function cmdTabCdpCall(p) {
  if (!CDP_ALLOWLIST.has(p.method)) {
    throw abErr(ERR.CDP_DENIED, 'CDP method not allowlisted: ' + p.method);
  }
  await ensureAttached(p.tabId);
  const result = await cdpSend(p.tabId, p.method, p.params || {});
  return { result: result === undefined ? null : result };
}

async function cmdTabCdpEvents(p) {
  const ring = st.cdpRings.get(p.tabId);
  if (!ring) return { events: [], cursor: p.afterSequence || 0 };
  const after = p.afterSequence || 0;
  const limit = p.limit || 50;
  const events = ring.items.filter((it) => it.seq > after).slice(0, limit);
  const cursor = events.length ? events[events.length - 1].seq : after;
  // 游标之后有事件被环形逐出 → 说明读取太慢，标记 truncated
  const truncated = after > 0 && ring.items.length > 0 && ring.items[0].seq > after + 1;
  const out = { events, cursor };
  if (truncated) out.truncated = true;
  return out;
}

// ---- WebMCP（页面自声明工具，经 CDP WebMCP 实验域发现与调用）----
//
// 探测实证（Chrome for Testing 156）：域方法 WebMCP.enable / disable / invokeTool /
// cancelInvocation；发现靠事件——enable 会补发一条 toolsAdded（含全部当前工具），
// 之后增量 toolsAdded / toolsRemoved；invokeTool 立即回 invocationId，真正的结果在
// toolResponded 事件（status: Completed|Canceled|Error，output 为页面 execute 的返回值）。
// 旧版 Chrome 无此域 → chrome.debugger 报 "wasn't found" → 统一转 WEBMCP_UNSUPPORTED(-32011)。

// 仅识别"域/方法不存在"类报错（如 "'WebMCP.enable' wasn't found"）；
// 注意不能匹配 "Tool not found"（那是要调的工具不存在，不是浏览器不支持）
function isWebmcpUnsupportedErr(e) {
  const m = errMsg(e);
  if (!/webmcp/i.test(m)) return false;
  return /wasn.t found|was not found|unknown (method|command|domain)|no longer supported|unsupported/i.test(m);
}

async function webmcpSend(tabId, method, params) {
  try {
    return await cdpSend(tabId, method, params || {});
  } catch (e) {
    if (isWebmcpUnsupportedErr(e)) {
      throw abErr(ERR.WEBMCP_UNSUPPORTED, '此浏览器不支持 WebMCP（需要更新版 Chrome / 实验开关）');
    }
    throw e;
  }
}

// 工具缓存维护（由 chrome.debugger.onEvent 里的 WebMCP.* 分支调用）
function webmcpMergeTools(tabId, params) {
  let m = st.webmcpTools.get(tabId);
  if (!m) { m = new Map(); st.webmcpTools.set(tabId, m); }
  for (const t of ((params && params.tools) || [])) {
    if (t && typeof t.name === 'string') m.set(t.name, t);
  }
  const ws = st.webmcpAddedWaiters.get(tabId);
  if (ws) {
    st.webmcpAddedWaiters.delete(tabId);
    for (const w of ws) { try { w(); } catch (e) { /* 忽略 */ } }
  }
}

function webmcpRemoveTools(tabId, params) {
  const m = st.webmcpTools.get(tabId);
  if (!m) return;
  for (const t of ((params && params.tools) || [])) {
    if (t && typeof t.name === 'string') m.delete(t.name);
  }
}

// 工具清单变化上报：把该 tab 的完整工具名快照推给 service（尽力而为，不等待）。
// service 侧用它维护轻量收件箱，让 tab_info / 导航返回能附带 webmcpHint（推送式发现）。
function webmcpNotifyTools(tabId, kind) {
  const m = st.webmcpTools.get(tabId);
  sendNotification(EV.WEBMCP_TOOLS, { tabId, kind, toolNames: m ? [...m.keys()] : [] });
}

// 确保 WebMCP 域已启用且缓存就绪：enable → 等 toolsAdded（至多 WEBMCP_LIST_WAIT_MS）。
// 返回该 tab 的工具 Map（无事件 = 页面没申报工具，或页面 JS API 未启用）。
async function webmcpRefresh(tabId) {
  await ensureAttached(tabId);
  let settle = null;
  const wait = new Promise((r) => { settle = r; });
  let arr = st.webmcpAddedWaiters.get(tabId);
  if (!arr) { arr = []; st.webmcpAddedWaiters.set(tabId, arr); }
  arr.push(settle);
  try {
    await webmcpSend(tabId, 'WebMCP.enable', {});
    await Promise.race([wait, new Promise((r) => setTimeout(r, WEBMCP_LIST_WAIT_MS))]);
  } finally {
    const i = arr.indexOf(settle);
    if (i !== -1) arr.splice(i, 1);
    if (!arr.length) st.webmcpAddedWaiters.delete(tabId);
  }
  return st.webmcpTools.get(tabId) || new Map();
}

async function cmdWebmcpListTools(p) {
  const tools = await webmcpRefresh(p.tabId);
  const out = [];
  for (const t of tools.values()) {
    out.push({
      name: String(t.name || ''),
      description: String(t.description || ''),
      ...(t.inputSchema && typeof t.inputSchema === 'object' ? { inputSchema: t.inputSchema } : {}),
      readOnly: !!(t.annotations && t.annotations.readOnly), // 声明里没标就 false（保守）
    });
  }
  if (!out.length) {
    // 空列表时给一条可操作诊断：页面 API 是否启用（document.modelContext）
    try {
      const r = await cdpSend(p.tabId, 'Runtime.evaluate', {
        expression: '(typeof document !== "undefined") && !!document.modelContext',
        returnByValue: true,
      });
      if (!(r && r.result && r.result.value === true)) {
        return { tools: out, hint: '页面未申报任何 WebMCP 工具；此浏览器的 WebMCP 页面 API 未启用（需实验开关 --enable-experimental-web-platform-features 或更新版 Chrome），或当前页面确实没有申报' };
      }
    } catch (e) { /* 诊断失败不影响主结果 */ }
  }
  return { tools: out };
}

async function cmdWebmcpInvokeTool(p) {
  await ensureAttached(p.tabId);
  let tool = null;
  const cached = st.webmcpTools.get(p.tabId);
  if (cached) tool = cached.get(p.name);
  if (!tool) {
    tool = (await webmcpRefresh(p.tabId)).get(p.name); // SW 重启/首次调用缓存缺失 → 刷新
  }
  if (!tool) {
    throw abErr(ERR.INVALID_PARAMS, 'WebMCP tool not found: ' + p.name + '（先 webmcp_list_tools 刷新页面申报）');
  }
  // invokeTool 必须给工具所属 frame；缓存缺 frameId 时回退主 frame
  let frameId = tool.frameId || null;
  if (!frameId) {
    const ft = await cdpSend(p.tabId, 'Page.getFrameTree', {});
    frameId = ft && ft.frameTree && ft.frameTree.frame && ft.frameTree.frame.id;
  }
  const inv = await webmcpSend(p.tabId, 'WebMCP.invokeTool', {
    frameId, toolName: p.name, input: p.args || {},
  });
  const invocationId = inv && inv.invocationId;
  if (!invocationId) throw abErr(ERR.INTERNAL, 'WebMCP.invokeTool 未返回 invocationId');
  // 结果异步到达（WebMCP.toolResponded 事件），等待上限须低于 service 的 15s 命令超时
  const resp = await new Promise((resolve) => {
    st.webmcpInvokeWaiters.set(String(invocationId), resolve);
    setTimeout(() => {
      if (st.webmcpInvokeWaiters.delete(String(invocationId))) resolve(null);
    }, WEBMCP_INVOKE_WAIT_MS);
  });
  if (!resp) {
    try { await webmcpSend(p.tabId, 'WebMCP.cancelInvocation', { invocationId }); } catch (e) { /* 已结束则忽略 */ }
    throw abErr(ERR.INTERNAL, 'WebMCP 工具 ' + WEBMCP_INVOKE_WAIT_MS + 'ms 内未响应: ' + p.name);
  }
  if (resp.status === 'Completed') {
    return { result: resp.output === undefined ? null : resp.output };
  }
  const detail = resp.errorText
    || (resp.exception && (resp.exception.description || resp.exception.value))
    || resp.status || 'error';
  throw abErr(ERR.INTERNAL, 'WebMCP 工具 ' + p.name + ' 失败: ' + String(detail));
}

// ---- 实时投屏（v0.4.0；Page.startScreencast 帧流，ab_screencast 的底层通道） ----
//
// start：ensureAttached → Page.startScreencast（jpeg，默认 quality 60 / 1280x800 /
//   everyNthFrame 1），并把该 tab 登记为投屏中（st.screencasts）。
// 帧：chrome.debugger.onEvent 收到 Page.screencastFrame → 必须立即回
//   Page.screencastFrameAck{sessionId}（不回浏览器会停止发帧）→ 节流后经
//   onScreencastFrame 通知 service（同 tab 最多每 250ms 一帧，中间帧丢弃保最新）。
//   帧不进通用 CDP 事件环 / onCDPEvent（jpeg base64 体积大，环形缓冲会被冲爆）。
// stop：Page.stopScreencast + 除名（幂等）；tab 关闭 / debugger onDetach /
//   session_finalize 时自动 stop。

async function cmdScreencastStart(p) {
  await ensureAttached(p.tabId);
  const params = {
    format: 'jpeg',
    quality: typeof p.quality === 'number' ? Math.max(1, Math.min(100, Math.round(p.quality))) : 60,
    maxWidth: typeof p.maxWidth === 'number' ? Math.max(1, Math.round(p.maxWidth)) : 1280,
    maxHeight: typeof p.maxHeight === 'number' ? Math.max(1, Math.round(p.maxHeight)) : 800,
    everyNthFrame: typeof p.everyNthFrame === 'number' ? Math.max(1, Math.round(p.everyNthFrame)) : 1,
  };
  await cdpSend(p.tabId, 'Page.startScreencast', params);
  screencastDrop(p.tabId); // 清掉旧节流状态再登记（重复 start 视为重启）
  st.screencasts.set(p.tabId, { lastSentAt: 0, pending: null, timer: null });
  return { ok: true };
}

async function cmdScreencastStop(p) {
  screencastDrop(p.tabId);
  if (st.attached.has(p.tabId)) {
    try { await cdpSend(p.tabId, 'Page.stopScreencast', {}); } catch (e) { /* 已断开则忽略 */ }
  }
  return { ok: true };
}

// 除名 + 清节流定时器（不发 CDP；onRemoved/onDetach/重启 start 复用）
function screencastDrop(tabId) {
  const entry = st.screencasts.get(tabId);
  if (!entry) return;
  if (entry.timer) clearTimeout(entry.timer);
  st.screencasts.delete(tabId);
}

// 除名 + 尽力 stopScreencast（仍 attach 时；finalize 等主动收尾用）
async function screencastTeardown(tabId) {
  screencastDrop(tabId);
  if (st.attached.has(tabId)) {
    try { await cdpSend(tabId, 'Page.stopScreencast', {}); } catch (e) { /* 忽略 */ }
  }
}

// Page.screencastFrame → 节流转发 onScreencastFrame{tabId, data, ts, metadata 摘要}
function screencastOnFrame(tabId, params) {
  const entry = st.screencasts.get(tabId);
  if (!entry) return; // 未登记（如 ab_cdp 手动 startScreencast）→ 只 ack 不转发
  const data = params && typeof params.data === 'string' ? params.data : '';
  if (!data) return;
  const md = (params && params.metadata && typeof params.metadata === 'object') ? params.metadata : {};
  const frame = {
    tabId, data, ts: Date.now(),
    metadata: {
      offsetTop: md.offsetTop, pageScaleFactor: md.pageScaleFactor,
      deviceWidth: md.deviceWidth, deviceHeight: md.deviceHeight,
    },
  };
  const now = Date.now();
  const since = now - entry.lastSentAt;
  if (since >= SCREENCAST_MIN_INTERVAL_MS) {
    entry.lastSentAt = now;
    sendNotification(EV.SCREENCAST_FRAME, frame);
    return;
  }
  // 节流窗口内：丢弃中间帧保最新，窗口到期补发最后一帧
  entry.pending = frame;
  if (entry.timer) return;
  entry.timer = setTimeout(() => {
    entry.timer = null;
    if (!entry.pending || !st.screencasts.has(tabId)) return;
    const f = entry.pending;
    entry.pending = null;
    entry.lastSentAt = Date.now();
    sendNotification(EV.SCREENCAST_FRAME, f);
  }, SCREENCAST_MIN_INTERVAL_MS - since);
}

// ---- 下载 ----

async function cmdDownloadConfigSpecs() {
  return { maxItems: 10 };
}

async function cmdDownloadOpen(p) {
  try {
    await chrome.downloads.open(p.downloadId); // 需要 optional "downloads.open" 权限；失败如实报错
  } catch (e) {
    throw abErr(ERR.INTERNAL, 'downloads.open failed (needs optional downloads.open permission): ' + errMsg(e));
  }
  return { ok: true };
}

// 命令表：spec 拷贝自 shared/protocol.mjs COMMANDS；method 名 === 命令名
const REGISTRY = {
  session_setup: { spec: { sessionId: 'string', turnId: 'string' }, fn: cmdSessionSetup },
  session_keepalive: { spec: { sessionId: 'string' }, fn: cmdSessionKeepalive },
  session_finalize: { spec: { sessionId: 'string', keepTabIds: 'number[]' }, fn: cmdSessionFinalize },
  name_session: { spec: { sessionId: 'string', name: 'string' }, fn: cmdNameSession },

  browser_status: { spec: {}, fn: cmdBrowserStatus },
  browser_visibility_get: { spec: {}, fn: cmdVisibilityGet },
  browser_visibility_set: { spec: { visible: 'boolean' }, fn: cmdVisibilitySet },
  browser_viewport_get: { spec: {}, fn: cmdViewportGet },
  browser_viewport_set: { spec: { width: 'number', height: 'number' }, fn: cmdViewportSet },
  browser_viewport_reset: { spec: {}, fn: cmdViewportReset },
  browser_history: { spec: { limit: 'number?' }, fn: cmdBrowserHistory },
  browser_open_tabs: { spec: {}, fn: cmdBrowserOpenTabs },

  tab_create: { spec: { url: 'string?', background: 'boolean?', windowId: 'number?' }, fn: cmdTabCreate },
  tab_claim: { spec: { providerTabId: 'number', title: 'string?', url: 'string?' }, fn: cmdTabClaim },
  tab_close: { spec: { tabId: 'number' }, fn: cmdTabClose },
  tab_info: { spec: { tabId: 'number' }, fn: cmdTabInfo },
  tab_mark: { spec: { tabId: 'number', status: 'string' }, fn: cmdTabMark },
  tab_list_agent_tabs: { spec: { sessionId: 'string' }, fn: cmdTabListAgentTabs },

  navigate_tab_url: { spec: { tabId: 'number', url: 'string' }, fn: cmdNavigateUrl },
  navigate_tab_back: { spec: { tabId: 'number' }, fn: (p) => navAction(p, (id) => chrome.tabs.goBack(id), 'goBack') },
  navigate_tab_forward: { spec: { tabId: 'number' }, fn: (p) => navAction(p, (id) => chrome.tabs.goForward(id), 'goForward') },
  navigate_tab_reload: { spec: { tabId: 'number' }, fn: (p) => navAction(p, (id) => chrome.tabs.reload(id), 'reload') },

  tab_eval: { spec: { tabId: 'number', expression: 'string', returnByValue: 'boolean?' }, fn: cmdTabEval },
  tab_screenshot: { spec: { tabId: 'number', format: 'string?', quality: 'number?' }, fn: cmdTabScreenshot },
  tab_ax_get_state: { spec: { tabId: 'number' }, fn: cmdTabAxGetState },
  tab_ax_action: { spec: { tabId: 'number', action: 'string', elementIndex: 'number', text: 'string?' }, fn: cmdTabAxAction },
  tab_get_js_dialog: { spec: { tabId: 'number' }, fn: cmdTabGetJsDialog },
  tab_handle_js_dialog: { spec: { tabId: 'number', accept: 'boolean', promptText: 'string?' }, fn: cmdTabHandleJsDialog },
  tab_dev_logs: { spec: { tabId: 'number', limit: 'number?' }, fn: cmdTabDevLogs },
  tab_clipboard_write_text: { spec: { tabId: 'number', text: 'string' }, fn: cmdTabClipboardWriteText },

  locator_count: { spec: { tabId: 'number', selector: 'object' }, fn: cmdLocatorCount },
  locator_action: { spec: { tabId: 'number', selector: 'object', action: 'string', value: 'string?', timeoutMs: 'number?' }, fn: cmdLocatorAction },
  locator_snapshot: { spec: { tabId: 'number' }, fn: cmdLocatorSnapshot },
  element_screenshot: { spec: { tabId: 'number', selector: 'object' }, fn: cmdElementScreenshot },
  tab_set_files: { spec: { tabId: 'number', selector: 'object', files: 'string[]' }, fn: cmdTabSetFiles },
  login_detect: { spec: { tabId: 'number' }, fn: cmdLoginDetect },

  tab_cdp_call: { spec: { tabId: 'number', method: 'string', params: 'object?' }, fn: cmdTabCdpCall },
  tab_cdp_events: { spec: { tabId: 'number', afterSequence: 'number?', limit: 'number?' }, fn: cmdTabCdpEvents },

  webmcp_list_tools: { spec: { tabId: 'number' }, fn: cmdWebmcpListTools },
  webmcp_invoke_tool: { spec: { tabId: 'number', name: 'string', args: 'object?' }, fn: cmdWebmcpInvokeTool },

  screencast_start: { spec: { tabId: 'number', everyNthFrame: 'number?', quality: 'number?', maxWidth: 'number?', maxHeight: 'number?' }, fn: cmdScreencastStart },
  screencast_stop: { spec: { tabId: 'number' }, fn: cmdScreencastStop },

  download_config_specs: { spec: {}, fn: cmdDownloadConfigSpecs },
  download_open: { spec: { downloadId: 'number' }, fn: cmdDownloadOpen },
};

// 入站请求/通知分发：请求回 result|error；通知（无 id）只执行不回包
async function handleInbound(msg) {
  const id = msg.id;
  try {
    await readyPromise; // 等状态从 storage 恢复完毕（SW 冷启动竞态）
    if (msg.method === 'session_expire' && id === undefined) {
      st.session = null; // service 通知会话过期：清当前会话（不关标签页）
      chrome.storage.session.remove(SESSION_KEY).catch(() => {});
      return;
    }
    if (msg.method === EV.CONTROL_STATE && id === undefined) { onControlState(msg.params || {}); return; } // 服务端互斥广播
    const entry = REGISTRY[msg.method];
    if (!entry) {
      if (id === undefined) return; // 未知通知：忽略（不能回错误）
      throw abErr(ERR.METHOD_NOT_FOUND, 'unknown method: ' + msg.method);
    }
    const verr = validateParams(entry.spec, msg.params || {});
    if (verr) throw abErr(ERR.INVALID_PARAMS, msg.method + ': ' + verr);
    const result = await entry.fn(msg.params || {});
    if (id !== undefined) postFrame({ jsonrpc: '2.0', id, result: result === undefined ? { ok: true } : result });
  } catch (e) {
    log('command error', msg.method, errMsg(e));
    if (id !== undefined) {
      const code = (e && typeof e.code === 'number') ? e.code : ERR.INTERNAL;
      const error = { code, message: errMsg(e) };
      if (e && e.data !== undefined) error.data = e.data;
      postFrame({ jsonrpc: '2.0', id, error });
    }
  }
}

// =====================================================================
// 【4. 事件桥】 chrome 事件 → 协议通知（onPageEvent/onCDPEvent/...）
// =====================================================================

// tabs.onUpdated：url/title 变化或加载完成 → onPageEvent{event:'changed'}
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (!changeInfo.url && !changeInfo.title && changeInfo.status !== 'complete') return;
  const params = { tabId, event: 'changed' };
  if (changeInfo.url) params.url = changeInfo.url;
  if (changeInfo.title) params.title = changeInfo.title;
  sendNotification(EV.PAGE, params);
});

chrome.tabs.onActivated.addListener((activeInfo) => {
  sendNotification(EV.PAGE, { tabId: activeInfo.tabId, event: 'activated', windowId: activeInfo.windowId });
});

// 标签页关闭：清理租约/attach/缓存，上报 removed
chrome.tabs.onRemoved.addListener(async (tabId) => {
  st.attached.delete(tabId);
  st.injected.delete(tabId);
  screencastDrop(tabId); // 投屏随 tab 消失，无需再发 stopScreencast
  st.cdpRings.delete(tabId);
  st.logRings.delete(tabId);
  st.dialogs.delete(tabId);
  st.axNodes.delete(tabId);
  st.webmcpTools.delete(tabId);
  await dropLease(tabId); // 广播 onLeaseChange{tabId, lease:null}
  sendNotification(EV.PAGE, { tabId, event: 'removed' });
});

// CDP 事件：先供内部消费（对话框/控制台日志/事件环），再转发 onCDPEvent
chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source && source.tabId;
  if (tabId === undefined) return;
  if (method === 'Page.screencastFrame') {
    // 立即 ack（不回浏览器会停止发帧）→ 节流转发专用通道；不入通用事件环/onCDPEvent
    const sid = params && params.sessionId;
    cdpSend(tabId, 'Page.screencastFrameAck', sid !== undefined ? { sessionId: sid } : {})
      .catch(() => { /* ack 失败（已断开）：帧流随 attach 一起死，无需处理 */ });
    screencastOnFrame(tabId, params);
    return;
  }
  if (method === 'Page.javascriptDialogOpening') {
    st.dialogs.set(tabId, params || {});
    sendNotification(EV.DIALOG, { tabId, dialog: params || {} });
  } else if (method === 'Page.javascriptDialogClosed') {
    st.dialogs.delete(tabId); // 对话框已消失（accept/dismiss/页面卸载）
  } else if (method === 'Runtime.consoleAPICalled') {
    pushDevLog(tabId, (params && params.type) || 'log', argsToText(params && params.args));
  } else if (method === 'Runtime.exceptionThrown') {
    pushDevLog(tabId, 'error', exceptionToText(params && params.exceptionDetails));
  }
  // WebMCP：工具增删缓存 + 命令等待器唤醒（toolsAdded/toolsRemoved/toolResponded）
  //   缓存变化后顺手上报 onWebmcpTools（完整工具名快照），service 侧做推送式发现提示。
  if (method === 'WebMCP.toolsAdded') {
    webmcpMergeTools(tabId, params);
    webmcpNotifyTools(tabId, 'added');
  } else if (method === 'WebMCP.toolsRemoved') {
    webmcpRemoveTools(tabId, params);
    webmcpNotifyTools(tabId, 'removed');
  } else if (method === 'WebMCP.toolResponded') {
    const key = String((params && params.invocationId) || '');
    const w = st.webmcpInvokeWaiters.get(key);
    if (w) {
      st.webmcpInvokeWaiters.delete(key);
      try { w(params || {}); } catch (e) { /* 忽略 */ }
    }
  } else if (method === 'Page.frameNavigated' && params && params.frame && !params.frame.parentId) {
    st.webmcpTools.delete(tabId); // 主文档换页：旧文档申报的工具全部失效
    webmcpNotifyTools(tabId, 'changed'); // 旧工具清单已清空（快照=[]）
  }
  pushCdpEvent(tabId, method, params);
  sendNotification(EV.CDP, { tabId, method, params: params || {} });
});

// 用户打开 DevTools 或其他客户端抢走 debugger → 同步状态并上报
chrome.debugger.onDetach.addListener(async (source, reason) => {
  const tabId = source && source.tabId;
  if (tabId === undefined) return;
  st.attached.delete(tabId);
  st.injected.delete(tabId);
  screencastDrop(tabId); // attach 没了帧流即断：登记清掉，避免残留状态
  sendNotification(EV.CDP_DETACH, { tabId, reason: reason || 'unknown' });
});

chrome.downloads.onChanged.addListener(async (delta) => {
  const params = { downloadId: delta.id, state: delta.state ? delta.state.current : undefined };
  if (delta.state && delta.state.current === 'complete') {
    try {
      const found = await chrome.downloads.search({ id: delta.id });
      if (found && found[0] && found[0].filename) params.filename = found[0].filename;
    } catch (e) { /* 忽略 */ }
  }
  sendNotification(EV.DOWNLOAD, params);
});

// ---- 事件环与日志环辅助 ----

function ringFor(map, tabId, init) {
  let r = map.get(tabId);
  if (!r) { r = init(); map.set(tabId, r); }
  return r;
}

function pushCdpEvent(tabId, method, params) {
  const ring = ringFor(st.cdpRings, tabId, () => ({ seq: 0, items: [] }));
  ring.seq += 1;
  ring.items.push({ seq: ring.seq, method, params: params || {}, ts: Date.now() });
  if (ring.items.length > MAX_CDP_EVENTS) ring.items.splice(0, ring.items.length - MAX_CDP_EVENTS);
}

function pushDevLog(tabId, level, text) {
  const ring = ringFor(st.logRings, tabId, () => []);
  ring.push({ ts: Date.now(), level: String(level), text: String(text).slice(0, 2000) });
  if (ring.length > MAX_DEV_LOGS) ring.splice(0, ring.length - MAX_DEV_LOGS);
}

// Runtime.consoleAPICalled 的 args（RemoteObject[]）→ 可读文本
function argsToText(args) {
  if (!Array.isArray(args)) return '';
  return args.map((a) => {
    if (!a) return '';
    if (a.value !== undefined) {
      if (typeof a.value === 'object') { try { return JSON.stringify(a.value); } catch (e) { return String(a.value); } }
      return String(a.value);
    }
    return a.description || a.type || '';
  }).join(' ');
}

// Runtime.exceptionThrown 的 exceptionDetails → 可读文本
function exceptionToText(d) {
  if (!d) return '';
  const ex = d.exception || {};
  const head = ex.description || (ex.value !== undefined ? String(ex.value) : '') || d.text || 'exception';
  const where = d.url ? (' @ ' + d.url + ':' + ((d.lineNumber || 0) + 1)) : '';
  return head + where;
}

// =====================================================================
// 启动：恢复持久化状态 → 连接传输层（listeners 已在上面同步注册）
// =====================================================================

async function initState() {
  try {
    await getInstanceId(); // 确保实例身份存在并缓存
    const sess = await chrome.storage.session.get([LEASE_KEY, SESSION_KEY, VIEWPORT_KEY]);
    if (sess && sess[LEASE_KEY] && typeof sess[LEASE_KEY] === 'object') st.leases = sess[LEASE_KEY];
    if (sess && sess[SESSION_KEY]) st.session = sess[SESSION_KEY];
    if (sess && sess[VIEWPORT_KEY]) st.viewport = sess[VIEWPORT_KEY];
    log('state restored: leases=' + Object.keys(st.leases).length +
      ' session=' + (st.session ? st.session.sessionId : 'none') +
      ' viewport=' + (st.viewport ? st.viewport.width + 'x' + st.viewport.height : 'none'));
  } catch (e) {
    log('initState failed:', errMsg(e));
  }
}

const readyPromise = initState();

// 重连闹钟：SW 可能被杀，闹钟是重试的持久载体
chrome.alarms.onAlarm.addListener((alarm) => {
  if (!st.enabled) return; // 开关关闭：所有闹钟都只保持静默
  if (alarm.name === ALARM_RECONNECT) {
    if (transportOpen()) return; // 已连上（竞态保护）
    connectTransport();
    return;
  }
  // v1.0.1 直连保活：MV3 SW 空闲会被 Chrome 回收，连接与重连状态一起消失；
  // 周期闹钟每 30s 把 SW 叫醒，发现没连上就重连（服务重启/浏览器重启后自动归位）。
  if (alarm.name === ALARM_KEEPALIVE) {
    if (st.enabled && !transportOpen()) connectTransport();
  }
});

// 浏览器启动 / 扩展安装/更新：立即尝试连接
try { chrome.runtime.onStartup.addListener(async () => { await loadEnabled(); if (st.enabled) connectTransport(); }); } catch { /* 非扩展环境兜底 */ }
try { chrome.runtime.onInstalled.addListener(async () => { await loadEnabled(); ensureKeepalive(); if (st.enabled) connectTransport(); }); } catch { /* 同上 */ }

/** 主动断开当前通道（弹窗关开关时用）：清闹钟、关连接、拒挂起请求，不触发重连。 */
function disconnectTransport() {
  try { chrome.alarms.clear(ALARM_RECONNECT); } catch { /* noop */ }
  rejectAllPending('disabled by user');
  const ws = st.ws, port = st.port;
  st.ws = null; st.port = null;
  try { if (ws) ws.close(); } catch { /* noop */ }
  try { if (port) port.disconnect(); } catch { /* noop */ }
  setConnState('disconnected');
  updateActionTitle();
}

/** 弹窗开关落盘读取（缺省 true = 老用户升级后行为不变） */
async function loadEnabled() {
  try {
    const got = await chrome.storage.local.get([ENABLED_KEY, CLAIM_KEY]);
    st.enabled = got[ENABLED_KEY] !== false;
    st.controlClaimTs = Number(got[CLAIM_KEY]) || 0;
  } catch { st.enabled = true; }
}

function updateActionTitle() {
  let title = 'AgentDesk（已关闭）';
  if (st.enabled) {
    if (st.activeInstanceId && st.instanceId && st.activeInstanceId !== st.instanceId) {
      title = 'AgentDesk（待机：' + (st.activeLabel || '另一个浏览器') + ' 受控中）';
    } else if (st.activeInstanceId === st.instanceId) {
      title = 'AgentDesk（受控中）';
    } else {
      title = 'AgentDesk（已启用，等待连接）';
    }
  }
  try { chrome.action.setTitle({ title }); } catch { /* noop */ }
}

// 弹窗消息：状态查询 / 开关切换
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return undefined;
  if (msg.type === 'ab_popup_status') {
    sendResponse({
      enabled: st.enabled,
      connected: transportOpen(),
      state: st.connState,
      active: !!(st.activeInstanceId && st.instanceId && st.activeInstanceId === st.instanceId),
      activeLabel: st.activeLabel,
    });
    return undefined;
  }
  if (msg.type === 'ab_set_enabled') {
    const next = msg.enabled !== false;
    st.enabled = next;
    const patch = { [ENABLED_KEY]: next };
    if (next) { st.controlClaimTs = Date.now(); patch[CLAIM_KEY] = st.controlClaimTs; } // 打开=竞选受控权
    chrome.storage.local.set(patch).catch(() => {});
    if (!next) {
      st.activeInstanceId = null; st.activeLabel = null;
      disconnectTransport();
    } else if (transportOpen()) {
      sendHello(); // 已连接：重发 hello，服务端按新 claimTs 重新选举
    } else {
      st.reconnectAttempt = 0;
      connectTransport();
    }
    updateActionTitle();
    sendResponse({ ok: true, enabled: next });
    return undefined;
  }
  return undefined;
});

/** 服务端广播的受控权变化：更新本地状态 + 工具栏标题（待机/受控）。 */
function onControlState(p) {
  st.activeInstanceId = (p && p.activeInstanceId) || null;
  st.activeLabel = (p && p.activeLabel) || null;
  updateActionTitle();
}

/** 确保 30s 周期保活闹钟存在（幂等；已存在时 create 会覆盖同 period 的旧闹钟，代价可忽略） */
function ensureKeepalive() {
  try { chrome.alarms.create(ALARM_KEEPALIVE, { periodInMinutes: 0.5 }); } catch (e) { log('keepalive alarm failed:', errMsg(e)); }
}

(async function bootstrap() {
  await loadEnabled();
  try { await readyPromise; } catch { /* 状态重建失败不影响连接 */ }
  ensureKeepalive();
  updateActionTitle();
  if (st.enabled) connectTransport(); // SW 启动立即尝试连接（开关关掉时不连）
})();
