// test/stop-unregistered.test.mjs — 后台关闭时必须能关完（包括没登记的连接）
//
//   背景（隔离实验实测，2026-12-11）：挂着扩展连接时 ConnectionManager.stop() 3~4 秒都
//   关不完，没有扩展连接时 0 毫秒关完。
//   原因：stop() 只掐 this.connections（登记过的浏览器连接）和 this.frontendSockets
//   （AI 客户端）；"连上了、但还没发第一条消息"的连接两个名单里都不在（见 connection.mjs
//   的 _onConnection.onFirst：收到首条消息才建 BrowserConnection）。这个版本的 ws 库
//   （node_modules/ws/lib/websocket-server.js 的 close()）不会替我们掐连接，只是等——
//   clients 空了才回调，于是 stop() 永远不返回。
//
//   这里用真实 WebSocket 连上去、一个字节都不发，断言 stop() 在 2 秒内返回。

import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { ConnectionManager } from '../service/connection.mjs';

test('stop() 会掐掉未登记的连接，并在 2 秒内返回', async (t) => {
  const manager = new ConnectionManager({ host: '127.0.0.1', port: 0, heartbeatIntervalMs: 60_000 });
  await manager.start();
  const port = manager.port;
  assert.ok(Number.isInteger(port) && port > 0, '测试服务应绑到随机端口');

  const ws = new WebSocket('ws://127.0.0.1:' + port + '/');
  t.after(() => { try { ws.terminate(); } catch { /* 已关 */ } });
  await new Promise((resolve, reject) => {
    ws.on('open', resolve);
    ws.on('error', reject);
  });
  // 刻意什么都不发：这条连接没有首帧，不会进 manager.connections，也不在 frontendSockets
  assert.equal(manager.connections.size, 0);
  assert.equal(manager.frontendSockets.size, 0);

  const startedAt = Date.now();
  let timeoutTimer;
  const outcome = await Promise.race([
    manager.stop().then(() => 'stopped'),
    new Promise((resolve) => { timeoutTimer = setTimeout(() => resolve('timeout'), 2000); }),
  ]);
  clearTimeout(timeoutTimer); // 别让"输掉"的兜底定时器把测试进程拖到 2 秒
  const elapsed = Date.now() - startedAt;

  assert.equal(outcome, 'stopped', `stop() 超过 2 秒还没返回（实际 ${elapsed}ms，未登记的连接没被掐掉）`);
  assert.ok(elapsed < 2000, `stop() 用了 ${elapsed}ms`);
});
