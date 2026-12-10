// test/port-from-config.test.mjs — 无 --port 参数时从 host-config.json 取端口的测试
//
//   端口优先级：--port 参数 > host-config.json（固定位置 ~/.agentdesk/ 优先，其次安装目录里的
//   旧位置；规则见 shared/config-paths.mjs）> 默认 7331。
//   v1.1.3 前的 bug：mcp-entry.mjs 的读取段用了 path.dirname 却只 import 了 { resolve }，
//   ReferenceError 被空 catch 吞掉 → 永远回落默认 7331；而浏览器扩展按 host-config 拨号，
//   两边端口不一致 = MCP 客户端拉起的服务永远连不上浏览器（setup 验证能过是因为它显式传 --port）。
//
//   2026-12-04 真机事故后新增一条：只有固定位置有配置（npm 重装把安装目录换新之后就是这种
//   状态）→ 也要监听固定位置写的端口。
//
//   两条都在「程序的临时副本」里跑（见 test/temp-repo.mjs）：旧位置的配置文件就是安装目录
//   下的 host/host-config.json，以前直接在真实仓库里写会动到真实文件，而且和别的测试文件
//   （host-and-installer 会往同一个文件写）并行时互相撞车。用户目录也是临时的。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { copyRepo, freePort, runUntil, tmpHome } from './temp-repo.mjs';

const READY = /MCP stdio ready|frontend mode|fatal/;

const HOST_CONFIG = (port) => JSON.stringify({ schemaVersion: 1, serviceHost: '127.0.0.1', servicePort: port });

test('无 --port：安装目录的旧位置有 host-config.json 时监听它写的端口（而非默认 7331）', { timeout: 30_000 }, async () => {
  const repo = copyRepo();
  const home = tmpHome();
  const port = await freePort();
  try {
    mkdirSync(path.join(repo, 'host'), { recursive: true });
    writeFileSync(path.join(repo, 'host', 'host-config.json'), HOST_CONFIG(port));
    const r = await runUntil(repo, home, 'service/mcp-entry.mjs', [], READY);
    // bug 形态：就绪日志报默认 7331（或读取段异常被吞后照常起服务），而非 host-config 里的端口
    assert.match(r.err, new RegExp(`MCP stdio ready; service ws://127\\.0\\.0\\.1:${port}`),
      `应监听 host-config 配置的端口 ${port}，实际日志：${r.err.trim().split('\n').pop() || '(空)'}`);
    r.kill();
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('无 --port：只有固定位置 ~/.agentdesk/host-config.json 有配置时，监听它写的端口', { timeout: 30_000 }, async () => {
  const repo = copyRepo();
  const home = tmpHome();
  const port = await freePort();
  try {
    mkdirSync(path.join(home, '.agentdesk'), { recursive: true });
    writeFileSync(path.join(home, '.agentdesk', 'host-config.json'), HOST_CONFIG(port));
    // 副本的安装目录里没有 host-config.json：固定位置有就够了
    const r = await runUntil(repo, home, 'service/mcp-entry.mjs', [], READY);
    assert.match(r.err, new RegExp(`MCP stdio ready; service ws://127\\.0\\.0\\.1:${port}`),
      `应监听固定位置配置的端口 ${port}，实际日志：${r.err.trim().split('\n').pop() || '(空)'}`);
    r.kill();
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});
