// test/frontend-browser-select.test.mjs — 前端模式可以选浏览器
//
//   背景：AI 的工具进程有两种身份。抢到端口的是「后台」；后来的（实际使用中绝大多数都是）
//   以「前端」身份共用同一个后台。v1.1.3 及之前，前端手里只有一条通道，所有命令都被后台
//   发给「排第一的浏览器」——ab_list_browsers 能列出两台，但指定第二台要么报"找不到浏览器"，
//   要么悄悄用到第一台（两台浏览器登录的账号可能不同，用错是有后果的）。
//
//   修复：
//     ① 后台：mcp/cmd 可带 browserId，按 id 找浏览器；找不到回 BROWSER_NOT_FOUND（-32009）。
//     ② 前端：按后台的实时名单，每台浏览器各留一条通道，每条命令都带目标浏览器的 id。
//     ③ 过渡期保护：后台还是旧版本（不认识 browserId）时，指定浏览器直接报错、不发命令——
//        因为旧后台会无视指定，悄悄发给排第一的浏览器。
//
//   前半部分（协议层）用裸 ws 客户端直接对后台说话；后半部分用真实的 RemoteFrontend +
//   api + MCP 工具，与 mcp-entry 的前端模式同构。伪浏览器是 service/mock-extension.mjs。

import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { WebSocketServer } from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ConnectionManager } from '../service/connection.mjs';
import { RemoteFrontend } from '../service/remote-frontend.mjs';
import { createAgentApi } from '../service/api.mjs';
import { loadPolicy } from '../service/policy.mjs';
import { createAudit } from '../service/audit.mjs';
import { buildMcpServer } from '../service/mcp.mjs';
import { startMockExtension } from '../service/mock-extension.mjs';
import { FRONTEND_HELLO, FRONTEND_CMD, ERR, PROTOCOL_VERSION } from '../shared/protocol.mjs';

async function startManager() {
  const manager = new ConnectionManager({ port: 0 });
  await manager.start();
  return manager;
}

/** 裸 ws 前端（协议层测试用）：连上即发 mcp/hello，暴露 request()。 */
async function connectFrontend(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const client = { ws, hello: null, nextId: 1, pending: new Map() };
  client.request = (method, params) => new Promise((resolve, reject) => {
    const id = client.nextId++;
    const timer = setTimeout(() => { client.pending.delete(id); reject(new Error(`frontend request timeout: ${method}`)); }, 5_000);
    client.pending.set(id, { resolve, reject, timer });
    ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
  });
  client.close = () => { try { ws.terminate(); } catch { /* 已关 */ } };
  ws.on('message', (raw) => {
    let msg; try { msg = JSON.parse(String(raw)); } catch { return; }
    const slot = client.pending.get(msg.id);
    if (!slot) return;
    client.pending.delete(msg.id);
    clearTimeout(slot.timer);
    if (msg.error) { const e = new Error(msg.error.message ?? 'rpc error'); e.code = msg.error.code; slot.reject(e); }
    else slot.resolve(msg.result);
  });
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  client.hello = await client.request(FRONTEND_HELLO, { protocol: PROTOCOL_VERSION });
  return client;
}

/** 这台伪浏览器收到过的命令（不算心跳）。 */
const commands = (mock) => mock.calls.filter((c) => c.method !== 'browser_status').map((c) => c.method);
const has = (mock, method) => commands(mock).includes(method);

/**
 * 假的旧后台：照 v1.1.3 的实际做法——hello 不声明 features、不认识 mcp/browsers、
 * mcp/cmd 无视 browserId 一律回成功。用来验证「新前端连到还在跑的旧后台」的过渡期。
 */
async function startOldBackend(browsers) {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((resolve) => wss.on('listening', resolve));
  const cmds = [];
  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.method === FRONTEND_HELLO) {
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true, protocol: PROTOCOL_VERSION, browsers } }));
      } else if (msg.method === FRONTEND_CMD) {
        cmds.push(msg.params ?? {});
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }));
      } else {
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: ERR.METHOD_NOT_FOUND, message: `method not found: ${msg.method}` } }));
      }
    });
  });
  return {
    port: wss.address().port,
    cmds,
    close: () => new Promise((resolve) => wss.close(() => resolve())),
  };
}

/** 前端模式的整摞工具（组装方式与 mcp-entry.mjs 前端模式一致）。 */
async function startFrontendStack(port) {
  const rf = new RemoteFrontend({ port });
  await rf.start();
  const auditDir = mkdtempSync(join(tmpdir(), 'ab-fe-select-audit-'));
  const audit = createAudit({ dir: auditDir });
  const policy = loadPolicy(null, { audit });
  const api = createAgentApi(() => rf.liveConnections(), { policy });
  const server = buildMcpServer({
    api, policy, audit,
    connections: () => rf.liveConnections(),
    serviceInfo: { mode: 'frontend', port, startedAt: Date.now() },
    browserSnapshot: () => rf.snapshot(),
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'frontend-browser-select-test', version: '0.0.1' });
  await client.connect(clientTransport);
  const call = async (name, args = {}) => {
    const res = await client.callTool({ name, arguments: args });
    return { isError: !!res.isError, json: JSON.parse(res.content.find((c) => c.type === 'text').text) };
  };
  return {
    rf, call,
    async close() {
      await client.close().catch(() => {});
      rf.stop();
      rmSync(auditDir, { recursive: true, force: true });
    },
  };
}

/** 两台伪浏览器：chrome-a（先连，排第一）和 arc-b（后连，排第二）。 */
async function startTwoBrowsers(port, { tabsOf } = {}) {
  const openTabs = (title) => () => ({ tabs: [{ tabId: 9001, title, url: 'https://existing.example/', selected: true }] });
  const a = await startMockExtension({ port, instanceId: 'chrome-a', family: 'chrome', handlers: { browser_open_tabs: openTabs(`tab of A`) } });
  const b = await startMockExtension({ port, instanceId: 'arc-b', family: 'arc', handlers: { browser_open_tabs: openTabs(`tab of B`) } });
  return { a, b };
}

// ===========================================================================
// 协议层：后台怎么路由 mcp/cmd
// ===========================================================================

test('后台 hello 应答声明 features 含 browserSelect（前端据此知道能不能选浏览器）', async () => {
  const manager = await startManager();
  const fe = await connectFrontend(manager.port);
  try {
    assert.ok(Array.isArray(fe.hello.features), `hello 应答应带 features。实际：${JSON.stringify(fe.hello)}`);
    assert.ok(fe.hello.features.includes('browserSelect'), `features 应含 browserSelect。实际：${JSON.stringify(fe.hello.features)}`);
  } finally {
    fe.close();
    await manager.stop();
  }
});

test('mcp/cmd 带 browserId：命令发给指定的那台浏览器，不是排第一的那台', async () => {
  const manager = await startManager();
  const { a, b } = await startTwoBrowsers(manager.port);
  const fe = await connectFrontend(manager.port);
  try {
    assert.equal(manager.liveConnections()[0].instanceId, 'chrome-a', '前提：排第一的是 A');
    await fe.request(FRONTEND_CMD, { command: 'browser_open_tabs', params: {}, browserId: 'arc-b' });
    assert.ok(has(b, 'browser_open_tabs'), 'B（被指定的）应收到命令');
    assert.ok(!has(a, 'browser_open_tabs'), `A（排第一但没被指定）不应收到命令。A 实际收到：${commands(a)}`);
  } finally {
    fe.close();
    a.close(); b.close();
    await manager.stop();
  }
});

test('mcp/cmd 不带 browserId：仍发给排第一的浏览器（老前端、老用法不受影响）', async () => {
  const manager = await startManager();
  const { a, b } = await startTwoBrowsers(manager.port);
  const fe = await connectFrontend(manager.port);
  try {
    await fe.request(FRONTEND_CMD, { command: 'browser_open_tabs', params: {} });
    assert.ok(has(a, 'browser_open_tabs'), 'A（排第一）应收到命令');
    assert.ok(!has(b, 'browser_open_tabs'), 'B 不应收到命令');
  } finally {
    fe.close();
    a.close(); b.close();
    await manager.stop();
  }
});

test('mcp/cmd 的 browserId 不存在：回 BROWSER_NOT_FOUND（-32009），不是"标签页不存在"，也不发给别的浏览器', async () => {
  const manager = await startManager();
  const { a, b } = await startTwoBrowsers(manager.port);
  const fe = await connectFrontend(manager.port);
  try {
    await assert.rejects(
      fe.request(FRONTEND_CMD, { command: 'browser_open_tabs', params: {}, browserId: 'no-such-browser' }),
      (err) => err.code === -32009 && /browser not found: no-such-browser/.test(err.message),
      `应回 -32009 + browser not found。实际：${JSON.stringify(fe.hello)}`,
    );
    assert.ok(!has(a, 'browser_open_tabs') && !has(b, 'browser_open_tabs'), '不该悄悄发给任何一台浏览器');
  } finally {
    fe.close();
    a.close(); b.close();
    await manager.stop();
  }
});

// ===========================================================================
// 工具层：前端模式下 ab_* 工具指定浏览器
// ===========================================================================

test('前端模式：ab_new_tab 指定 browserId → 在那台浏览器上开标签页', async () => {
  const manager = await startManager();
  const { a, b } = await startTwoBrowsers(manager.port);
  const s = await startFrontendStack(manager.port);
  try {
    const r = await s.call('ab_new_tab', { browserId: 'arc-b' });
    assert.ok(!r.isError, `ab_new_tab 不应报错: ${JSON.stringify(r.json)}`);
    assert.ok(Number.isInteger(r.json.tabId), `应返回 tabId。实际：${JSON.stringify(r.json)}`);
    assert.ok(has(b, 'tab_create'), 'B（被指定的）应收到开标签页的命令');
    assert.ok(!has(a, 'tab_create'), `A 不应被开标签页。A 实际收到：${commands(a)}`);
  } finally {
    await s.close();
    a.close(); b.close();
    await manager.stop();
  }
});

test('前端模式：ab_open_tabs 指定 browserId → 读到的是那台浏览器的标签页', async () => {
  const manager = await startManager();
  const { a, b } = await startTwoBrowsers(manager.port);
  const s = await startFrontendStack(manager.port);
  try {
    const r = await s.call('ab_open_tabs', { browserId: 'arc-b' });
    assert.ok(!r.isError, `ab_open_tabs 不应报错: ${JSON.stringify(r.json)}`);
    assert.equal(r.json.tabs[0].title, 'tab of B', `应读到 B 的标签页。实际：${JSON.stringify(r.json)}`);
    assert.ok(!has(a, 'browser_open_tabs'), `A 不应被读。A 实际收到：${commands(a)}`);
  } finally {
    await s.close();
    a.close(); b.close();
    await manager.stop();
  }
});

test('浏览器在 AI 连上后台之后才连入：指定它也能用（选之前先向后台要最新名单）', async () => {
  const manager = await startManager();
  const a = await startMockExtension({ port: manager.port, instanceId: 'early-a' });
  const s = await startFrontendStack(manager.port); // AI 先连上后台（此时只有 A）
  let b = null;
  try {
    const registered = once(manager, 'browser');
    b = await startMockExtension({ port: manager.port, instanceId: 'late-b', family: 'arc' }); // B 这才连入
    await registered;

    const r = await s.call('ab_new_tab', { browserId: 'late-b' });
    assert.ok(!r.isError, `ab_new_tab 不应报错: ${JSON.stringify(r.json)}`);
    assert.ok(has(b, 'tab_create'), '后连入的 B 应收到开标签页的命令');
    assert.ok(!has(a, 'tab_create'), `A 不应被开标签页。A 实际收到：${commands(a)}`);
  } finally {
    await s.close();
    a.close(); if (b) b.close();
    await manager.stop();
  }
});

test('在 B 上开的标签页，之后的操作仍然落在 B 上（不靠"挨个试"碰对）', async () => {
  const manager = await startManager();
  const { a, b } = await startTwoBrowsers(manager.port);
  const s = await startFrontendStack(manager.port);
  try {
    const opened = await s.call('ab_new_tab', { browserId: 'arc-b' });
    assert.ok(!opened.isError, `前提：先在 B 上开一个标签页。实际：${JSON.stringify(opened.json)}`);
    const r = await s.call('ab_tab_info', { tabId: opened.json.tabId });
    assert.ok(!r.isError, `ab_tab_info 不应报错: ${JSON.stringify(r.json)}`);
    assert.ok(has(b, 'tab_info'), 'B 应收到 tab_info');
    assert.ok(!has(a, 'tab_info'), `A 不应收到 tab_info（标签页不在它那儿）。A 实际收到：${commands(a)}`);
  } finally {
    await s.close();
    a.close(); b.close();
    await manager.stop();
  }
});

test('B 断开后：对 B 上标签页的操作报"浏览器不存在"，不悄悄用到 A', async () => {
  const manager = await startManager();
  const { a, b } = await startTwoBrowsers(manager.port);
  const s = await startFrontendStack(manager.port);
  try {
    const opened = await s.call('ab_new_tab', { browserId: 'arc-b' });
    assert.ok(!opened.isError, `前提：先在 B 上开一个标签页。实际：${JSON.stringify(opened.json)}`);
    const closed = once(manager, 'browserClosed');
    b.close();
    await closed; // 后台还连着 A，所以不会断开前端

    const r = await s.call('ab_tab_info', { tabId: opened.json.tabId });
    assert.equal(r.isError, true, `应报错。实际：${JSON.stringify(r.json)}`);
    assert.equal(r.json.code, -32009, `错误码应是 -32009。实际：${JSON.stringify(r.json)}`);
    assert.match(r.json.error, /browser not found: arc-b/, `应明说是哪台浏览器没了。实际：${r.json.error}`);
    assert.ok(!has(a, 'tab_info'), `A 不应收到 tab_info（标签页不是它的）。A 实际收到：${commands(a)}`);
  } finally {
    await s.close();
    a.close();
    await manager.stop();
  }
});

test('指定的 browserId 不存在：报 browser not found（-32009），命令不发给任何浏览器', async () => {
  // 先钉住常量本身：否则"常量没定义"和"工具没给错误码"两边都是 undefined，会假通过
  assert.equal(ERR.BROWSER_NOT_FOUND, -32009, 'shared/protocol.mjs 应定义 ERR.BROWSER_NOT_FOUND = -32009');
  const manager = await startManager();
  const { a, b } = await startTwoBrowsers(manager.port);
  const s = await startFrontendStack(manager.port);
  try {
    const r = await s.call('ab_new_tab', { browserId: 'no-such-browser' });
    assert.equal(r.isError, true, `应报错。实际：${JSON.stringify(r.json)}`);
    assert.equal(r.json.code, -32009, `错误码应是 -32009。实际：${JSON.stringify(r.json)}`);
    assert.match(r.json.error, /browser not found: no-such-browser/, `应明说找不到哪台。实际：${r.json.error}`);
    assert.ok(!has(a, 'tab_create') && !has(b, 'tab_create'), '不该悄悄发给任何一台浏览器');
  } finally {
    await s.close();
    a.close(); b.close();
    await manager.stop();
  }
});

test('browser_eval 里按 id 取浏览器：后连入的也能取到', async () => {
  const manager = await startManager();
  const a = await startMockExtension({ port: manager.port, instanceId: 'early-a' });
  const s = await startFrontendStack(manager.port);
  let b = null;
  try {
    const registered = once(manager, 'browser');
    b = await startMockExtension({ port: manager.port, instanceId: 'late-b', family: 'arc' });
    await registered;

    const r = await s.call('browser_eval', { code: "const list = agent.browsers.list().map(b => b.id); const x = await agent.browsers.get('late-b').user.openTabs(); return list;" });
    assert.ok(!r.isError, `browser_eval 不应报错: ${JSON.stringify(r.json)}`);
    assert.deepEqual(r.json.result, ['early-a', 'late-b'], '脚本里应能看到两台浏览器');
    assert.ok(has(b, 'browser_open_tabs'), 'B 应收到命令');
    assert.ok(!has(a, 'browser_open_tabs'), `A 不应收到命令。A 实际收到：${commands(a)}`);
  } finally {
    await s.close();
    a.close(); if (b) b.close();
    await manager.stop();
  }
});

// ===========================================================================
// 过渡期：新前端连到还在跑的旧后台
// ===========================================================================

test('后台是旧版本：指定浏览器 → 明确报错、不发命令（旧后台会无视指定，悄悄发给排第一的浏览器）', async () => {
  const old = await startOldBackend([{ instanceId: 'old-a', family: 'chrome' }, { instanceId: 'old-b', family: 'arc' }]);
  const s = await startFrontendStack(old.port);
  try {
    const r = await s.call('ab_new_tab', { browserId: 'old-b' });
    assert.equal(r.isError, true, `应报错而不是照做。实际：${JSON.stringify(r.json)}`);
    assert.match(r.json.error, /旧版本/, `应明说后台是旧版本。实际：${r.json.error}`);
    assert.doesNotMatch(r.json.error, /browser not found/, '不该说成"浏览器不存在"（名单里明明有它）');
    assert.equal(old.cmds.length, 0, `不应把命令发给旧后台。实际收到：${JSON.stringify(old.cmds)}`);
  } finally {
    await s.close();
    await old.close();
  }
});

test('后台起初没有浏览器、后来才连上：不指定浏览器的命令照常能通', async () => {
  const manager = await startManager();
  const s = await startFrontendStack(manager.port); // 此时后台一台浏览器都没有
  let mock = null;
  try {
    const before = await s.call('ab_new_tab', {});
    assert.equal(before.isError, true, `没有浏览器时应报错。实际：${JSON.stringify(before.json)}`);
    assert.equal(before.json.code, ERR.NO_BROWSER);

    const registered = once(manager, 'browser');
    mock = await startMockExtension({ port: manager.port, instanceId: 'late-1' });
    await registered;

    const after = await s.call('ab_new_tab', {});
    assert.ok(!after.isError, `浏览器连上后应能开标签页。实际：${JSON.stringify(after.json)}`);
    assert.ok(has(mock, 'tab_create'), '后连上的浏览器应收到开标签页的命令');
  } finally {
    await s.close();
    if (mock) mock.close();
    await manager.stop();
  }
});

test('排第一的浏览器断开、另一台还在：不指定浏览器的工具落到现在排第一的那台，不报"浏览器不存在"', async () => {
  const manager = await startManager();
  const { a, b } = await startTwoBrowsers(manager.port);
  const s = await startFrontendStack(manager.port);
  try {
    assert.deepEqual((await s.call('ab_list_browsers')).json.browsers.map((x) => x.id), ['chrome-a', 'arc-b']); // 名单此刻是 [A, B]
    const closed = once(manager, 'browserClosed');
    a.close();
    await closed; // 后台还连着 B，所以不会断开前端

    // ab_visibility / ab_viewport 不收 browserId，语义是「默认浏览器」——默认已经换成 B 了
    for (const [name, args, command] of [
      ['ab_visibility', { action: 'get' }, 'browser_visibility_get'],
      ['ab_viewport', { action: 'get' }, 'browser_viewport_get'],
    ]) {
      const r = await s.call(name, args);
      assert.ok(!r.isError, `${name} 不应报错（默认浏览器现在是 B）。实际：${JSON.stringify(r.json)}`);
      assert.ok(has(b, command), `${name} 的命令应落到 B。B 实际收到：${commands(b)}`);
    }
    const opened = await s.call('ab_new_tab', {});
    assert.ok(!opened.isError, `不指定浏览器开标签页应落在 B。实际：${JSON.stringify(opened.json)}`);
  } finally {
    await s.close();
    a.close(); b.close();
    await manager.stop();
  }
});

test('多次刷新名单：同一台浏览器沿用同一个连接对象（它的标签页计数、缓存不因刷新而丢）', async () => {
  const manager = await startManager();
  const { a, b } = await startTwoBrowsers(manager.port);
  const s = await startFrontendStack(manager.port);
  const connOf = (id) => s.rf.liveConnections().find((c) => c.instanceId === id);
  try {
    const a0 = connOf('chrome-a');
    const b0 = connOf('arc-b');
    assert.ok(a0 && b0, `前提：两台浏览器各有一条本地连接。实际：${s.rf.liveConnections().map((c) => c.instanceId)}`);
    await s.call('ab_list_browsers');
    await s.call('ab_status');
    await s.call('ab_list_browsers');
    assert.equal(connOf('chrome-a'), a0, 'A 的连接对象应原样沿用');
    assert.equal(connOf('arc-b'), b0, 'B 的连接对象应原样沿用');
  } finally {
    await s.close();
    a.close(); b.close();
    await manager.stop();
  }
});

test('后台是旧版本：browser_eval 里按 id 取第二台浏览器 → 取不到，也不发命令', async () => {
  const old = await startOldBackend([{ instanceId: 'old-a', family: 'chrome' }, { instanceId: 'old-b', family: 'arc' }]);
  const s = await startFrontendStack(old.port);
  try {
    const r = await s.call('browser_eval', { code: "return await agent.browsers.get('old-b').user.openTabs();" });
    assert.equal(r.isError, true, `应取不到（而不是对着排第一的浏览器照做）。实际：${JSON.stringify(r.json)}`);
    assert.equal(old.cmds.length, 0, `不应把命令发给旧后台。实际收到：${JSON.stringify(old.cmds)}`);
    assert.ok(old.cmds.every((c) => c.browserId === undefined), '发给旧后台的命令一律不带 browserId（它不认识）');
  } finally {
    await s.close();
    await old.close();
  }
});

test('后台是旧版本：不指定浏览器 → 照常可用（发给默认那台，与 v1.1.3 行为一致）', async () => {
  const old = await startOldBackend([{ instanceId: 'old-a', family: 'chrome' }, { instanceId: 'old-b', family: 'arc' }]);
  const s = await startFrontendStack(old.port);
  try {
    const r = await s.call('ab_open_tabs', {});
    assert.ok(!r.isError, `不指定浏览器时不应报错: ${JSON.stringify(r.json)}`);
    assert.equal(old.cmds.length, 1);
    assert.equal(old.cmds[0].command, 'browser_open_tabs');
    assert.equal(old.cmds[0].browserId, undefined, '不带 browserId（旧后台不认识这个字段）');
  } finally {
    await s.close();
    await old.close();
  }
});
