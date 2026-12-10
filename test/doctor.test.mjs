// test/doctor.test.mjs — 体检命令 doctor 对配对文件的认识
//
//   2026-12-04 真机事故里 doctor 帮不上忙的两个原因：
//   ① 只认安装目录里的旧位置（配对文件搬到固定位置后会误报缺失）；
//   ② 看不出"浏览器扩展和后台来自两份不同的程序目录"（本目录的扩展 ID 不在白名单里）。
//
//   每个用例都把程序复制到临时目录里跑（见 test/temp-repo.mjs），不碰真实仓库和 ~/.agentdesk。
//   只断言与配对相关的输出行；退出码与屏幕助手那几项跟机器环境有关，不断言。

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { realpathSync, rmSync } from 'node:fs';

import { computeExtensionId } from '../installer/install.mjs';
import { copyRepo, freePort, runScript, tmpHome } from './temp-repo.mjs';

const doctor = (repo, home) => runScript(repo, home, 'doctor.mjs', ['--browser', 'chrome']);

test('doctor：没有任何配对文件 → 明确报缺失，并提示 --config-only', { timeout: 30_000 }, async () => {
  const repo = copyRepo();
  const home = tmpHome();
  try {
    const r = await doctor(repo, home);
    const line = r.out.split('\n').find((l) => /配对|直连/.test(l)) ?? '';
    assert.match(line, /^✗/, `应报 ✗。实际：${line}\n完整输出：\n${r.out}`);
    assert.match(line, /--config-only/, '应提示只补配对文件的轻量做法');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('doctor：配对文件在固定位置 ~/.agentdesk/（安装目录里没有）→ 认它，端口也对', { timeout: 30_000 }, async () => {
  const repo = copyRepo();
  const home = tmpHome();
  const port = await freePort();
  try {
    // 把安装目录里刚写的旧位置文件删掉，只留固定位置 —— 模拟「npm 重装后安装目录被换新」
    await runScript(repo, home, 'setup.mjs', ['--home', home, '--config-only', '--port', String(port), '--browser', 'chrome']);
    rmSync(path.join(repo, 'extension', 'runtime-config.json'));
    rmSync(path.join(repo, 'host', 'host-config.json'));

    const r = await doctor(repo, home);
    const line = r.out.split('\n').find((l) => /配对/.test(l)) ?? '';
    assert.match(line, /^✓/, `应报 ✓。实际：${line}\n完整输出：\n${r.out}`);
    assert.ok(line.includes(path.join(home, '.agentdesk', 'runtime-config.json')), `应写明用的是固定位置的那一份。实际：${line}`);
    assert.match(r.out, new RegExp(`端口 ${port}`), '端口应来自固定位置的端口文件');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('doctor：配对文件只在安装目录里 → 不算故障，但提示迁移', { timeout: 30_000 }, async () => {
  const repo = copyRepo();
  const home = tmpHome();
  try {
    await runScript(repo, home, 'setup.mjs', ['--home', home, '--config-only', '--port', '7391', '--browser', 'chrome']);
    rmSync(path.join(home, '.agentdesk', 'runtime-config.json')); // 固定位置的删掉，只剩安装目录旧位置

    const r = await doctor(repo, home);
    const line = r.out.split('\n').find((l) => /配对/.test(l)) ?? '';
    assert.match(line, /^✓/, `不应误报故障。实际：${line}\n完整输出：\n${r.out}`);
    assert.match(r.out, /重装|迁移/, '应提示这份文件重装会丢');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('doctor：本目录的扩展 ID 不在白名单里（扩展和后台来自两份程序）→ 报出来并给出扩展 ID', { timeout: 30_000 }, async () => {
  const a = copyRepo(); // 程序 A：配对文件是按它的扩展 ID 生成的
  const home = tmpHome();
  const b = copyRepo(); // 程序 B：另一个目录 → 扩展 ID 不同
  try {
    await runScript(a, home, 'setup.mjs', ['--home', home, '--config-only', '--port', '7392', '--browser', 'chrome']);
    rmSync(path.join(a, 'extension', 'runtime-config.json'));
    rmSync(path.join(a, 'host', 'host-config.json'));
    rmSync(path.join(b, 'extension', 'runtime-config.json'), { force: true });

    const r = await doctor(b, home);
    const line = r.out.split('\n').find((l) => /配对/.test(l)) ?? '';
    assert.match(line, /^✗/, `应报 ✗。实际：${line}\n完整输出：\n${r.out}`);
    const extIdB = computeExtensionId(path.join(realpathSync(b), 'extension'));
    assert.ok(line.includes(extIdB), `应点名本目录的扩展 ID ${extIdB}。实际：${line}`);
    assert.match(line, /setup/, '应给出办法：在本目录重跑 setup');
  } finally {
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});
