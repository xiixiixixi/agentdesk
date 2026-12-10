// test/uninstall.test.mjs — 卸载要把配对文件清干净
//
//   配对 / 端口文件现在有两处：固定位置 ~/.agentdesk/ 和安装目录里的旧位置。卸载必须两处
//   都清，否则留在固定位置的旧口令会在下次安装时被 setup 当成"已有配对"沿用。
//
//   每个用例都把程序复制到临时目录里跑（见 test/temp-repo.mjs），不碰真实仓库和 ~/.agentdesk。

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { copyRepo, runScript, tmpHome } from './temp-repo.mjs';

test('uninstall：固定位置 ~/.agentdesk/ 里的配对和端口文件一并清掉；--dry-run 只列不删', { timeout: 30_000 }, async () => {
  const repo = copyRepo();
  const home = tmpHome();
  const files = [
    path.join(home, '.agentdesk', 'runtime-config.json'),
    path.join(home, '.agentdesk', 'host-config.json'),
    path.join(repo, 'extension', 'runtime-config.json'),
    path.join(repo, 'host', 'host-config.json'),
  ];
  try {
    await runScript(repo, home, 'setup.mjs', ['--home', home, '--config-only', '--port', '7393', '--browser', 'chrome']);
    for (const f of files) assert.ok(existsSync(f), `前置条件：setup 应写出 ${f}`);

    // --dry-run：列出但不删
    const dry = await runScript(repo, home, 'uninstall.mjs', ['--home', home, '--dry-run']);
    for (const f of files) assert.ok(dry.out.includes(f), `dry-run 输出应列出 ${f}\n实际输出：\n${dry.out}`);
    for (const f of files) assert.ok(existsSync(f), `dry-run 不能删文件：${f}`);

    // 真删：四份都没了
    const real = await runScript(repo, home, 'uninstall.mjs', ['--home', home]);
    for (const f of files) assert.equal(existsSync(f), false, `卸载后应删除 ${f}\n实际输出：\n${real.out}`);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('uninstall 没带 --home、但设了 AGENTDESK_HOME：清的是环境变量指的目录里的配对文件（与 setup、后台同一规则）', { timeout: 30_000 }, async () => {
  // 否则 setup 和后台按环境变量走、卸载却按系统用户目录走 → 固定位置的旧口令删不掉，
  // 下次安装会被当成"已有配对"沿用。
  const repo = copyRepo();
  const home = tmpHome();     // AGENTDESK_HOME 指这里
  const userHome = tmpHome(); // 被测进程眼里的"系统用户目录"
  const ours = [
    path.join(home, '.agentdesk', 'runtime-config.json'),
    path.join(home, '.agentdesk', 'host-config.json'),
    path.join(repo, 'extension', 'runtime-config.json'),
    path.join(repo, 'host', 'host-config.json'),
  ];
  const decoy = path.join(userHome, '.agentdesk', 'runtime-config.json'); // 不归它管的：不该动
  const config = JSON.stringify({ schemaVersion: 1, mode: 'ws', port: 7394, token: 't', extensionIds: [], updatedAt: new Date().toISOString() });
  try {
    for (const f of [...ours, decoy]) { mkdirSync(path.dirname(f), { recursive: true }); writeFileSync(f, config); }

    const r = await runScript(repo, home, 'uninstall.mjs', [], { env: { HOME: userHome } });
    assert.equal(r.code, 0, `uninstall 应正常结束。\n标准输出：\n${r.out}\n错误输出：\n${r.err}`);
    for (const f of ours) assert.equal(existsSync(f), false, `卸载后应删除 ${f}\n实际输出：\n${r.out}`);
    assert.ok(existsSync(decoy), `不该删别的目录里的文件。实际输出：\n${r.out}`);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    rmSync(userHome, { recursive: true, force: true });
  }
});
