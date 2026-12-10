// test/frontend-status.test.mjs — 前端模式下 ab_status / ab_list_browsers 说真话
//
//   背景（2026-12-04 真机事故）：前端进程连上后台时如果后台还没有浏览器，会拿一个叫
//   'remote' 的占位连接顶着（这样浏览器后来连上时命令能通）。但 ab_status 把这个占位
//   连接数成"1 台浏览器在线"，而实际所有命令都报 no browser connected —— 假的"正常"
//   让配对文件丢了五天没人发现。
//
//   修复：前端模式的体检向后台要一份「实时浏览器名单」（mcp/browsers），按它来报。
//   命令怎么路由不变（仍然走占位连接，由后台裁决）。
//
// 这里用进程内的方式搭「后台 + 前端」两层，再叠 MCP server/client，与 mcp-entry 的
// 前端模式同构；进程级的同款断言在 test/multi-frontend.test.mjs 场景5。

import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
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

/** 后台 + 连在它上面的前端模式 MCP（组装方式与 mcp-entry.mjs 前端模式一致）。 */
async function startFrontendStack() {
  const manager = new ConnectionManager({ port: 0 });
  await manager.start();
  const rf = new RemoteFrontend({ port: manager.port });
  await rf.start();
  const audit = createAudit({ dir: mkdtempSync(join(tmpdir(), 'ab-fe-status-audit-')) });
  const policy = loadPolicy(null, { audit });
  const api = createAgentApi(() => rf.liveConnections(), { policy });
  const server = buildMcpServer({
    api, policy, audit,
    connections: () => rf.liveConnections(),
    serviceInfo: { mode: 'frontend', port: manager.port, startedAt: Date.now() },
    browserSnapshot: () => rf.snapshot(),
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'frontend-status-test', version: '0.0.1' });
  await client.connect(clientTransport);
  const callJson = async (name) => {
    const res = await client.callTool({ name, arguments: {} });
    assert.ok(!res.isError, `${name} 不应报错: ${JSON.stringify(res.content)}`);
    return JSON.parse(res.content.find((c) => c.type === 'text').text);
  };
  return {
    manager, rf, callJson,
    async close() {
      await client.close().catch(() => {});
      rf.stop();
      await manager.stop();
    },
  };
}

test('前端模式、后台没有浏览器：ab_status 报"没有浏览器"，不报"正常"', async () => {
  const s = await startFrontendStack();
  try {
    const status = await s.callJson('ab_status');
    assert.deepEqual(status.browsers, [], `不能把占位连接当成浏览器。实际：${JSON.stringify(status.browsers)}`);
    assert.doesNotMatch(status.hint, /正常.*在线/, `实际提示：${status.hint}`);
    assert.match(status.hint, /没有.*浏览器/, `应明说没有浏览器。实际提示：${status.hint}`);
    assert.equal(status.mode, 'frontend');
  } finally { await s.close(); }
});

test('前端模式、后台没有浏览器：ab_list_browsers 给空列表（不是占位的 remote）', async () => {
  const s = await startFrontendStack();
  try {
    assert.deepEqual((await s.callJson('ab_list_browsers')).browsers, []);
  } finally { await s.close(); }
});

test('浏览器后来才连上后台：ab_status / ab_list_browsers 如实反映，带真实 ID', async () => {
  const s = await startFrontendStack();
  let mock = null;
  try {
    assert.deepEqual((await s.callJson('ab_status')).browsers, []);
    mock = await startMockExtension({ port: s.manager.port, instanceId: 'late-1', profileName: 'Work' });
    await once(s.manager, 'browser');

    const status = await s.callJson('ab_status');
    assert.equal(status.browsers.length, 1);
    assert.equal(status.browsers[0].id, 'late-1', '应是浏览器的真实 ID，不是占位的 remote');
    assert.equal(status.browsers[0].profileName, 'Work');
    assert.match(status.hint, /正常：1 台浏览器在线/);
    assert.deepEqual((await s.callJson('ab_list_browsers')).browsers.map((b) => b.id), ['late-1']);

    // 浏览器断开（后台随即断开所有前端）→ 不再报在线
    mock.close();
    await once(s.rf, 'browserClosed');
    const after = await s.callJson('ab_status');
    assert.deepEqual(after.browsers, []);
  } finally {
    if (mock) mock.close();
    await s.close();
  }
});

test('后台是旧版本（不认识实时名单请求）：退回握手时的名单并标明不是实时的', async () => {
  const manager = new ConnectionManager({ port: 0 });
  await manager.start();
  const mock = await startMockExtension({ port: manager.port, instanceId: 'old-svc-1' });
  await once(manager, 'browser');
  const rf = new RemoteFrontend({ port: manager.port });
  await rf.start();
  try {
    // 模拟旧后台：对 mcp/browsers 一律回"方法不存在"
    rf._request = async () => { const e = new Error('method not found: mcp/browsers'); e.code = ERR.METHOD_NOT_FOUND; throw e; };
    const snap = await rf.snapshot();
    assert.equal(snap.live, false, '应标明这不是实时名单');
    assert.deepEqual(snap.browsers.map((b) => b.instanceId), ['old-svc-1'], '退回握手快照里的浏览器');
  } finally {
    rf.stop();
    mock.close();
    await manager.stop();
  }
});
