// test/runtime-config.test.mjs — 后台读取配对文件（runtime-config.json）的位置与时机
//
//   背景（2026-12-04 真机事故，坏到 2026-12-09）：npm 全局那份重装后安装目录里的配对文件
//   被冲掉，后台只认自己目录里的那一份 → 对所有真实扩展回 1008 "runtime config missing"；
//   而且 ab_status 还假报"1 台浏览器在线"，没人发现。手工把文件补进去之后，还得重启
//   后台才生效（旧实现只在启动时读一次）。
//
//   修复后的规则：
//     位置：环境变量 AGENTDESK_RUNTIME_CONFIG 指定的文件 > ~/.agentdesk/runtime-config.json
//           （固定位置）> 安装目录里的旧位置。
//     时机：每次带扩展身份的连接进来时现读 —— 补上/更换配对文件不用重启后台。
//
//   真实扩展直连的形状：URL 带 ?token=<口令>，请求头 Origin: chrome-extension://<扩展 ID>。
//   两样都要和配对文件对上，后台才放行。
//
//   每个用例单独 import 一份 connection.mjs（文件名后加 ?case=... 区分），环境变量在
//   import 之前设好，互不串扰，也不碰真实的 ~/.agentdesk。

import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { startMockExtension } from '../service/mock-extension.mjs';

const ORIGIN = 'chrome-extension://stableid';
const TOKEN = 'stable-token';

const tmp = (prefix) => mkdtempSync(path.join(os.tmpdir(), prefix));

/** 直接连一次，只看后台怎么关的（code + reason）。后台在连接刚建立时就做身份检查。 */
function probe(port, { origin, token }) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`, { origin });
    const timer = setTimeout(() => { try { ws.terminate(); } catch { /* 已关 */ } reject(new Error('probe 没有被关闭（超时）')); }, 5_000);
    ws.once('close', (code, reason) => { clearTimeout(timer); resolve({ code, reason: String(reason) }); });
    ws.once('error', () => { /* 随后的 close 才是结论 */ });
  });
}

/** 起一个带扩展身份的伪扩展，等后台登记为浏览器。 */
async function connectAsExtension(manager) {
  const got = once(manager, 'browser');
  const mock = await startMockExtension({ port: manager.port, instanceId: 'ext-stable', origin: ORIGIN, token: TOKEN });
  await got;
  return mock;
}

test('配对文件缺失 → 带扩展身份的连接被拒（1008 runtime config missing）；文件补上后不用重启即可连入', { timeout: 20_000 }, async () => {
  const dir = tmp('ab-rtcfg-reload-');
  const file = path.join(dir, 'runtime-config.json'); // 先不放文件
  process.env.AGENTDESK_RUNTIME_CONFIG = file;
  const { ConnectionManager } = await import('../service/connection.mjs?case=reload');
  const manager = new ConnectionManager({ port: 0 });
  await manager.start();
  try {
    const denied = await probe(manager.port, { origin: ORIGIN, token: TOKEN });
    assert.equal(denied.code, 1008, `应被拒，实际关闭码 ${denied.code}`);
    assert.equal(denied.reason, 'runtime config missing (run setup)');

    // 事故当天的手工修复就是这一步：把配对文件补进去。此后新连接应直接放行，不需要重启后台。
    writeFileSync(file, JSON.stringify({ mode: 'ws', port: manager.port, token: TOKEN, extensionIds: ['stableid'] }));
    const mock = await connectAsExtension(manager);
    assert.equal(manager.liveConnections().length, 1, '补上配对文件后，新连接应被登记为浏览器');
    mock.close();
  } finally {
    await manager.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('配对文件放在固定位置 ~/.agentdesk/ 时，后台认它', { timeout: 20_000 }, async () => {
  const agentdeskHome = tmp('ab-rtcfg-stable-');
  writeFileSync(path.join(agentdeskHome, 'runtime-config.json'), JSON.stringify({ mode: 'ws', port: 0, token: TOKEN, extensionIds: ['stableid'] }));
  // 不指定具体文件（环境变量 AGENTDESK_RUNTIME_CONFIG 不设），并把 ~/.agentdesk 指到临时目录：
  // 安装目录里有没有旧文件都不该影响结论
  delete process.env.AGENTDESK_RUNTIME_CONFIG;
  process.env.AGENTDESK_HOME = agentdeskHome;
  const { ConnectionManager } = await import('../service/connection.mjs?case=stable');
  const manager = new ConnectionManager({ port: 0 });
  await manager.start();
  try {
    const mock = await connectAsExtension(manager);
    assert.equal(manager.liveConnections().length, 1, '固定位置的配对文件应被后台采用');
    assert.equal(manager.liveConnections()[0].instanceId, 'ext-stable');
    mock.close();
  } finally {
    await manager.stop();
    rmSync(agentdeskHome, { recursive: true, force: true });
  }
});

test('固定位置的配对文件不对口令 → 拒绝（bad token），放行与否只看配对文件', { timeout: 20_000 }, async () => {
  const agentdeskHome = tmp('ab-rtcfg-badtoken-');
  writeFileSync(path.join(agentdeskHome, 'runtime-config.json'), JSON.stringify({ mode: 'ws', port: 0, token: TOKEN, extensionIds: ['stableid'] }));
  delete process.env.AGENTDESK_RUNTIME_CONFIG;
  process.env.AGENTDESK_HOME = agentdeskHome;
  const { ConnectionManager } = await import('../service/connection.mjs?case=badtoken');
  const manager = new ConnectionManager({ port: 0 });
  await manager.start();
  try {
    const denied = await probe(manager.port, { origin: ORIGIN, token: 'wrong-token' });
    assert.equal(denied.code, 1008);
    assert.equal(denied.reason, 'bad token');
    const notListed = await probe(manager.port, { origin: 'chrome-extension://other', token: TOKEN });
    assert.equal(notListed.reason, 'extension id not allowed');
  } finally {
    await manager.stop();
    rmSync(agentdeskHome, { recursive: true, force: true });
  }
});
