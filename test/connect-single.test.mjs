// test/connect-single.test.mjs — 扩展「发起连接」必须同一时刻只有一次
//
//   背景（隔离的无界面 Chrome 实测，2026-12-11）：扩展每次启动会建两条 WebSocket。
//   原因：connectTransport() 开头的「已连接就返回」检查在 await loadRuntimeConfig() 之前，
//   而 bootstrap() / chrome.runtime.onInstalled / 闹钟 / onStartup / 弹窗开关都会调它。
//   两个入口几乎同时进来时都先通过检查、再去等读配置，于是各建一条；后建的覆盖先建的
//   （connectWebSocket 里 st.ws = ws），先建那条的 onopen 因 st.ws !== ws 直接返回，
//   永远不发登记消息，也不会被关闭。
//
//   测法（同 test/locator-frames.test.mjs）：用 fnSource(name) 从 background.js 取出相关
//   顶层函数的原文，放进 vm 上下文里执行；自己提供 st、记录构造次数的假 WebSocket、
//   可控制返回时机的假 fetch、假的 chrome.runtime / chrome.alarms。

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const bg = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'extension', 'background.js'), 'utf8');

/** 取出顶层函数原文（顶层函数以顶格 `}` 结尾；`async function` 必须连 async 一起取）。 */
function fnSource(name) {
  const asyncHead = `async function ${name}(`;
  const head = bg.indexOf(asyncHead) > -1 ? asyncHead : `function ${name}(`;
  const start = bg.indexOf(head);
  assert.ok(start > -1, `background.js 里找不到函数 ${name}`);
  const bodyStart = bg.indexOf('{', start);
  let depth = 0;
  for (let j = bodyStart; j < bg.length; j += 1) {
    if (bg[j] === '{') depth += 1;
    else if (bg[j] === '}') {
      depth -= 1;
      if (depth === 0) return bg.slice(start, j + 1);
    }
  }
  throw new Error(`函数 ${name} 的花括号没有闭合`);
}

const FNS = ['loadRuntimeConfig', 'connectTransport', 'connectWebSocket', 'connectNativeHost'];

// 顶层函数引用的常量（background.js 里是模块级 const，测试里照样给）
const CONSTS = `
const RUNTIME_CONFIG_PATH = 'runtime-config.json';
const HOST_NAME = 'com.agentdesk.host';
const ALARM_RECONNECT = 'ab-reconnect';
`;

function deferred() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}

/**
 * 造一个可观测的扩展运行环境。opts：
 *   fetchImpl — 假 fetch 的实现（默认「文件不存在」= {ok:false}），返回 Promise。
 * 记录：
 *   wsConns      — 构造出来的假 WebSocket（按顺序）
 *   nativePorts  — connectNative 造出来的假 Port（按顺序）
 *   calls.fetch / calls.hello / calls.scheduleReconnect / calls.alarmCreate / calls.alarmClear
 */
function makeEnv({ fetchImpl = async () => ({ ok: false }) } = {}) {
  const wsConns = [];
  const nativePorts = [];
  const calls = { fetch: 0, hello: 0, scheduleReconnect: 0, alarmCreate: 0, alarmClear: 0 };
  const st = {
    port: null, ws: null, runtimeCfg: null, enabled: true,
    connState: 'disconnected', reconnectAttempt: 0,
  };

  class FakeWebSocket {
    constructor(url) { this.url = url; this.readyState = 0; this.sent = []; wsConns.push(this); }
    send(data) { this.sent.push(data); }
    close() { this.readyState = 3; }
  }

  const sandbox = {
    st,
    WebSocket: FakeWebSocket,
    fetch: (...args) => { calls.fetch += 1; return fetchImpl(...args); },
    chrome: {
      runtime: {
        getURL: (p) => 'chrome-extension://fake-id/' + p,
        connectNative: (name) => {
          const port = {
            name, posted: [],
            onMessage: { addListener() {} },
            onDisconnect: { addListener() {} },
            postMessage(msg) { this.posted.push(msg); },
            disconnect() {},
          };
          nativePorts.push(port);
          return port;
        },
        lastError: null,
      },
      alarms: {
        create() { calls.alarmCreate += 1; },
        clear() { calls.alarmClear += 1; return Promise.resolve(true); },
      },
    },
    // 传输层依赖的其它顶层函数：本测试只关心"建不建通道"，这些用桩记录/忽略
    scheduleReconnect: () => { calls.scheduleReconnect += 1; },
    setConnState: (s) => { st.connState = s; },
    sendHello: () => { calls.hello += 1; },
    onFrame: () => {},
    rejectAllPending: () => {},
    log: () => {},
    errMsg: (e) => ((e && e.message) ? e.message : String(e)),
  };
  const context = vm.createContext(sandbox);
  vm.runInContext(CONSTS + '\n' + FNS.map(fnSource).join('\n\n'), context);

  return { st, wsConns, nativePorts, calls, connect: () => context.connectTransport() };
}

const WS_CFG = { mode: 'ws', port: 7411, token: 'tok-7411' };

test('(a) 配置还没读完时第二次调用就进来 → WebSocket 只被构造一次', async () => {
  const gate = deferred();
  const env = makeEnv({ fetchImpl: () => gate.promise });

  const first = env.connect();
  const second = env.connect(); // 第一个还卡在 loadRuntimeConfig 的 await 上
  gate.resolve({ ok: true, json: async () => WS_CFG });
  await Promise.all([first, second]);

  assert.equal(env.wsConns.length, 1, '两个入口各建了一条 WebSocket（先建的那条没人管）');
  assert.equal(env.wsConns[0].url, 'ws://127.0.0.1:7411/?token=tok-7411');
  assert.equal(env.st.ws, env.wsConns[0]);
});

test('(b) 已经连着时再调用 → 不再建、也不重读配置', async () => {
  const env = makeEnv();
  env.st.ws = { readyState: 1 }; // 已连接

  await env.connect();

  assert.equal(env.wsConns.length, 0);
  assert.equal(env.calls.fetch, 0, '已连接时不该再去读配置');
});

test('(b2) 等配置期间别处已经连上 → 不重复建', async () => {
  const gate = deferred();
  const env = makeEnv({ fetchImpl: () => gate.promise });

  const pending = env.connect();
  env.st.ws = { readyState: 1 }; // 模拟另一个入口在等配置期间已经连上
  gate.resolve({ ok: true, json: async () => WS_CFG });
  await pending;

  assert.equal(env.wsConns.length, 0);
  assert.equal(env.st.ws.readyState, 1, '不该覆盖已经连上的通道');
});

test('(c) 等配置期间开关被关掉 → 不建连接', async () => {
  const gate = deferred();
  const env = makeEnv({ fetchImpl: () => gate.promise });

  const pending = env.connect();
  env.st.enabled = false; // 用户在这期间把开关关了
  gate.resolve({ ok: true, json: async () => WS_CFG });
  await pending;

  assert.equal(env.wsConns.length, 0, '开关已关仍建了 WebSocket');
  assert.equal(env.nativePorts.length, 0);
  assert.equal(env.calls.hello, 0);
});

test('(d) 没有 runtime-config → 退回 native messaging，并发两次只连一次', async () => {
  const gate = deferred();
  const env = makeEnv({ fetchImpl: () => gate.promise });

  const first = env.connect();
  const second = env.connect();
  gate.resolve({ ok: false }); // 文件不存在 = 老安装
  await Promise.all([first, second]);

  assert.equal(env.nativePorts.length, 1, '并发两次各连了一个 native host');
  assert.equal(env.st.port, env.nativePorts[0]);
});

test('(e) 一次发起结束后占位会释放：后续重连仍能建（不会卡死）', async () => {
  let mode = 'none'; // none = 没有 runtime-config；ws = 读到直连配置
  const env = makeEnv({
    fetchImpl: async () => (mode === 'none' ? { ok: false } : { ok: true, json: async () => WS_CFG }),
  });

  await env.connect(); // 第一次：退回 native
  assert.equal(env.nativePorts.length, 1);

  // 模拟通道断开：onTransportClosed 清掉 st.port，下次重连读到 WS 配置
  env.st.port = null;
  mode = 'ws';
  await env.connect();
  assert.equal(env.wsConns.length, 1, '占位没释放，后续重连被永久挡住');
});
