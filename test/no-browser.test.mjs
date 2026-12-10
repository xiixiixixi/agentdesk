// test/no-browser.test.mjs — 「没连上浏览器」的错误码
//
//   背景：前端协议里"没有浏览器"一直借用 TAB_NOT_FOUND 的 -32002（代码注释自己写着
//   "数值上与 ERR.TAB_NOT_FOUND 相同"）。后果：前端模式下对某个标签页做操作，报出来的是
//   "tab 7: no browser connected" + code -32002 —— 看起来就像"标签页 7 不存在"，排查时被误导。
//
//   修复：新增专用错误码 ERR.NO_BROWSER（-32008）。
//   - 新后台：没有浏览器时回 NO_BROWSER；
//   - 旧后台（仍回 -32002 + "no browser connected"）：新前端按"没有浏览器"识别，不再加标签页前缀；
//   - 真正的"标签页不存在"照旧是 TAB_NOT_FOUND 并带标签页前缀；
//   - MCP 工具输出：两种模式下这个错误都是 code -32008，并附排查提示。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ConnectionManager } from '../service/connection.mjs';
import { RemoteFrontend } from '../service/remote-frontend.mjs';
import { createAgentApi } from '../service/api.mjs';
import { loadPolicy } from '../service/policy.mjs';
import { createAudit } from '../service/audit.mjs';
import { startMockExtension } from '../service/mock-extension.mjs';
import { buildMcpServer } from '../service/mcp.mjs';
import { ERR } from '../shared/protocol.mjs';

const tmpAuditDir = () => mkdtempSync(join(tmpdir(), 'ab-nobrowser-audit-'));

/** 把一个 MCP server 和测试客户端连起来，返回「调工具并解析首个 text 为 JSON」的函数。 */
async function mcpClientFor(server) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'no-browser-test', version: '0.0.1' });
  await client.connect(clientTransport);
  return async (name) => {
    const res = await client.callTool({ name, arguments: {} });
    return { isError: res.isError === true, json: JSON.parse(res.content.find((c) => c.type === 'text').text) };
  };
}

test('专用错误码：NO_BROWSER 与 TAB_NOT_FOUND 不是同一个数', () => {
  assert.equal(ERR.NO_BROWSER, -32008);
  assert.notEqual(ERR.NO_BROWSER, ERR.TAB_NOT_FOUND);
});

test('前端协议：后台没有浏览器时回 NO_BROWSER，不再借用 -32002', async () => {
  const manager = new ConnectionManager({ port: 0 });
  await manager.start();
  const rf = new RemoteFrontend({ port: manager.port });
  try {
    await rf.start(); // hello 照常成功，只是后台还没有浏览器
    const [placeholder] = rf.liveConnections(); // 后台没浏览器时本地是一条不带 id 的占位连接
    assert.equal(placeholder.instanceId, 'remote');
    await assert.rejects(
      placeholder.cmd('tab_info', { tabId: 1 }),
      (err) => err.code === ERR.NO_BROWSER && /no browser connected/.test(err.message),
      `应回 NO_BROWSER(-32008) + no browser connected`,
    );
  } finally {
    rf.stop();
    await manager.stop();
  }
});

test('api 层（前端模式）：没有浏览器 → 报"没有浏览器"，不加标签页前缀、不说成标签页不存在', async () => {
  const manager = new ConnectionManager({ port: 0 });
  await manager.start();
  const rf = new RemoteFrontend({ port: manager.port });
  await rf.start();
  try {
    const api = createAgentApi(() => rf.liveConnections(), { policy: loadPolicy(null) });
    await assert.rejects(
      api.browsers.getDefault().tabs.get(7).url(),
      (err) => err.code === ERR.NO_BROWSER && /no browser connected/.test(err.message) && !/tab 7/.test(err.message),
      '应原样说"没有浏览器"：不是标签页 7 的问题',
    );
  } finally {
    rf.stop();
    await manager.stop();
  }
});

test('对照：真正的"标签页不存在"照旧是 TAB_NOT_FOUND，并带标签页前缀', async () => {
  const manager = new ConnectionManager({ port: 0 });
  await manager.start();
  const mock = await startMockExtension({
    port: manager.port,
    handlers: { tab_info: () => ({ __error: { code: ERR.TAB_NOT_FOUND, message: 'tab not found: 7' } }) },
  });
  const rf = new RemoteFrontend({ port: manager.port });
  try {
    await rf.start();
    const api = createAgentApi(() => rf.liveConnections(), { policy: loadPolicy(null) });
    await assert.rejects(
      api.browsers.getDefault().tabs.get(7).url(),
      (err) => err.code === ERR.TAB_NOT_FOUND && /tab 7: tab not found/.test(err.message),
    );
  } finally {
    rf.stop();
    mock.close();
    await manager.stop();
  }
});

test('兼容旧后台：旧后台仍回 -32002 + "no browser connected" → 新前端同样按"没有浏览器"处理', async () => {
  const manager = new ConnectionManager({ port: 0 });
  await manager.start();
  const mock = await startMockExtension({ port: manager.port });
  const rf = new RemoteFrontend({ port: manager.port });
  try {
    await rf.start();
    // 模拟升级过渡期的组合（新前端 ↔ 还在跑的旧后台）：旧后台的答复形状
    rf._request = async () => { const e = new Error('no browser connected'); e.code = ERR.TAB_NOT_FOUND; throw e; };
    const api = createAgentApi(() => rf.liveConnections(), { policy: loadPolicy(null) });
    await assert.rejects(
      api.browsers.getDefault().tabs.get(7).url(),
      (err) => err.code === ERR.NO_BROWSER && !/tab 7/.test(err.message),
      '不能被当成 TAB_NOT_FOUND 而报成"tab 7: …"',
    );
  } finally {
    rf.stop();
    mock.close();
    await manager.stop();
  }
});

test('MCP 工具输出（前端模式）：没连上浏览器 → code -32008 + 排查提示', async () => {
  const manager = new ConnectionManager({ port: 0 });
  await manager.start();
  const rf = new RemoteFrontend({ port: manager.port });
  await rf.start();
  const audit = createAudit({ dir: tmpAuditDir() });
  const server = buildMcpServer({
    api: createAgentApi(() => rf.liveConnections()), connections: () => rf.liveConnections(), audit,
    browserSnapshot: () => rf.snapshot(),
  });
  try {
    const { isError, json } = await mcpClientFor(server).then((call) => call('ab_open_tabs'));
    assert.equal(isError, true);
    assert.match(json.error, /no browser connected/);
    assert.equal(json.code, ERR.NO_BROWSER);
    assert.match(json.hint, /doctor|setup/, '应附上排查提示');
  } finally {
    server.close().catch(() => {});
    rf.stop();
    await manager.stop();
  }
});

test('MCP 工具输出（service 模式）：没连上浏览器 → 同样是 code -32008 + 排查提示', async () => {
  const manager = new ConnectionManager({ port: 0 });
  await manager.start();
  const audit = createAudit({ dir: tmpAuditDir() });
  const server = buildMcpServer({
    api: createAgentApi(() => manager.liveConnections()), connections: () => manager.liveConnections(), audit,
    serviceInfo: { mode: 'service', port: manager.port, startedAt: Date.now() },
  });
  try {
    const { isError, json } = await mcpClientFor(server).then((call) => call('ab_open_tabs'));
    assert.equal(isError, true);
    assert.match(json.error, /no browser connected/);
    assert.equal(json.code, ERR.NO_BROWSER, '两种模式下同一个错误用同一个码');
    assert.match(json.hint, /doctor|setup/);
  } finally {
    server.close().catch(() => {});
    await manager.stop();
  }
});
