// test/config-paths.test.mjs — 配置文件（配对 runtime-config / 端口 host-config）的位置解析
//
//   背景（2026-12-04 真机事故）：setup 把两份配置都写进安装目录，后台也只读自己目录里的。
//   npm 全局安装时安装目录在 node_modules 里，每次 install/update 整个被换掉 → 配对文件被
//   冲掉 → 后台拒收所有扩展（1008 runtime config missing）直到重跑 setup。
//   修复：多一层「用户级固定位置」~/.agentdesk/（重装不丢）；安装目录里的旧位置继续认。
//
//   查找顺序（从高到低）：~/.agentdesk/<文件> → <安装目录>/extension/runtime-config.json
//   或 <安装目录>/host/host-config.json。
//   home/root 都可注入（测试用临时目录），不碰真实的 ~/.agentdesk。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  AGENTDESK_HOME_DIRNAME,
  DEFAULT_SERVICE_PORT,
  agentdeskHome,
  findConfigFile,
  legacyConfigPath,
  resolveServicePort,
  stableConfigPath,
} from '../shared/config-paths.mjs';

const tmp = (prefix) => mkdtempSync(path.join(os.tmpdir(), prefix));

/** 临时「安装目录」+ 临时「用户目录」，测试结束自动清理。 */
function sandbox() {
  const root = tmp('ab-cfg-root-');
  const home = tmp('ab-cfg-home-');
  return {
    root,
    home,
    stable: (name) => stableConfigPath(name, { home }),
    legacy: (name) => legacyConfigPath(name, { root }),
    /** 写文件（自动建父目录）。 */
    put(file, content) {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, content);
    },
    cleanup() { rmSync(root, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); },
  };
}

test('agentdeskHome：默认 <home>/.agentdesk；环境变量 AGENTDESK_HOME 可改位置', () => {
  assert.equal(agentdeskHome('/users/me'), path.join('/users/me', AGENTDESK_HOME_DIRNAME));
  assert.equal(AGENTDESK_HOME_DIRNAME, '.agentdesk');
  const prev = process.env.AGENTDESK_HOME;
  try {
    process.env.AGENTDESK_HOME = '/tmp/agentdesk-home-override';
    assert.equal(agentdeskHome(), path.resolve('/tmp/agentdesk-home-override'));
  } finally {
    if (prev === undefined) delete process.env.AGENTDESK_HOME; else process.env.AGENTDESK_HOME = prev;
  }
});

test('旧位置：配对文件在 extension/、端口文件在 host/', () => {
  const s = sandbox();
  try {
    assert.equal(s.legacy('runtime-config.json'), path.join(s.root, 'extension', 'runtime-config.json'));
    assert.equal(s.legacy('host-config.json'), path.join(s.root, 'host', 'host-config.json'));
  } finally { s.cleanup(); }
});

test('findConfigFile：两处都没有 → null', () => {
  const s = sandbox();
  try {
    assert.equal(findConfigFile('runtime-config.json', s), null);
    assert.equal(findConfigFile('host-config.json', s), null);
  } finally { s.cleanup(); }
});

test('findConfigFile：只有旧位置有 → 用旧位置（向后兼容）', () => {
  const s = sandbox();
  try {
    s.put(s.legacy('runtime-config.json'), '{}');
    assert.deepEqual(findConfigFile('runtime-config.json', s), { path: s.legacy('runtime-config.json'), source: 'legacy' });
  } finally { s.cleanup(); }
});

test('findConfigFile：只有固定位置有 → 用固定位置', () => {
  const s = sandbox();
  try {
    s.put(s.stable('runtime-config.json'), '{}');
    assert.deepEqual(findConfigFile('runtime-config.json', s), { path: s.stable('runtime-config.json'), source: 'stable' });
  } finally { s.cleanup(); }
});

test('findConfigFile：两处都有 → 固定位置优先', () => {
  const s = sandbox();
  try {
    s.put(s.legacy('runtime-config.json'), '{}');
    s.put(s.stable('runtime-config.json'), '{}');
    assert.equal(findConfigFile('runtime-config.json', s).source, 'stable');
  } finally { s.cleanup(); }
});

test('findConfigFile：环境变量 AGENTDESK_HOME 指向的目录也被采用', () => {
  const s = sandbox();
  const prev = process.env.AGENTDESK_HOME;
  try {
    // 环境变量的值直接就是「~/.agentdesk 这个目录」本身
    process.env.AGENTDESK_HOME = path.join(s.home, '.agentdesk');
    s.put(s.stable('host-config.json'), '{}');
    // 不显式传 home：靠环境变量找到固定位置
    assert.equal(findConfigFile('host-config.json', { root: s.root }).source, 'stable');
  } finally {
    if (prev === undefined) delete process.env.AGENTDESK_HOME; else process.env.AGENTDESK_HOME = prev;
    s.cleanup();
  }
});

test('~/.agentdesk 的位置只有一处定义：屏幕助手 App 的位置也跟着它走', async () => {
  const cuaApp = await import('../service/cua-app.mjs');
  assert.equal(cuaApp.agentdeskHome, agentdeskHome, 'service/cua-app.mjs 应直接复用这里的 agentdeskHome');
  assert.equal(cuaApp.AGENTDESK_HOME_DIRNAME, AGENTDESK_HOME_DIRNAME);
});

test('resolveServicePort：显式指定 > 固定位置 > 旧位置 > 默认 7331', () => {
  const s = sandbox();
  const write = (file, port) => s.put(file, JSON.stringify({ schemaVersion: 1, serviceHost: '127.0.0.1', servicePort: port }));
  try {
    assert.equal(resolveServicePort(null, s), DEFAULT_SERVICE_PORT, '都没有 → 默认端口');
    assert.equal(DEFAULT_SERVICE_PORT, 7331);

    write(s.legacy('host-config.json'), 7401);
    assert.equal(resolveServicePort(null, s), 7401, '只有旧位置 → 用旧位置的端口');

    write(s.stable('host-config.json'), 7402);
    assert.equal(resolveServicePort(null, s), 7402, '两处都有 → 固定位置优先');

    assert.equal(resolveServicePort(7403, s), 7403, '显式指定最高');

    // 固定位置的文件损坏 → 当没有，退到旧位置
    writeFileSync(s.stable('host-config.json'), '{ not json');
    assert.equal(resolveServicePort(null, s), 7401, '固定位置损坏 → 退到旧位置');
  } finally { s.cleanup(); }
});
