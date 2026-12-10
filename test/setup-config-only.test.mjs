// test/setup-config-only.test.mjs — setup --config-only：只写配对文件就结束
//
//   为什么要有这个开关（2026-12-09 真机）：配对文件丢了或过期时，完整的 setup 走不通 ——
//   它第 ⑤ 步要在配对端口上自己起服务等扩展回连，而后台通常正开着（任何 AI 会话在用），
//   端口被占 → setup 直接失败；它还会开 Chrome、改剪贴板、编译助手、弹授权引导。
//   --config-only 只做前面几步：定口令 / 端口 / 白名单并写四份文件，然后退出。
//   后台每次扩展连接都会现读配对文件，所以补完文件不用重启后台。
//
//   每个用例都把程序复制到临时目录里跑（见 test/temp-repo.mjs），不碰真实仓库。

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { computeExtensionId, manifestPathsForFamily, NATIVE_HOST_NAME } from '../installer/install.mjs';
import { copyRepo, freePort, runScript, tmpHome } from './temp-repo.mjs';

const setup = (repo, home, args) => runScript(repo, home, 'setup.mjs', ['--home', home, ...args]);

test('setup --config-only：只写四份配对文件就结束，不开浏览器、不等扩展、不编译助手', { timeout: 30_000 }, async () => {
  const repo = copyRepo();
  const home = tmpHome();
  const port = await freePort();
  const stableRuntime = path.join(home, '.agentdesk', 'runtime-config.json');
  const legacyRuntime = path.join(repo, 'extension', 'runtime-config.json');
  try {
    const r = await setup(repo, home, ['--config-only', '--port', String(port), '--browser', 'chrome']);
    assert.equal(r.code, 0, `setup 应正常结束。\n标准输出：\n${r.out}\n错误输出：\n${r.err}`);

    for (const f of [stableRuntime, path.join(home, '.agentdesk', 'host-config.json'), legacyRuntime, path.join(repo, 'host', 'host-config.json')]) {
      assert.ok(existsSync(f), `应写出 ${f}\n实际输出：\n${r.out}`);
    }
    const stable = JSON.parse(readFileSync(stableRuntime, 'utf8'));
    assert.equal(stable.port, port);
    // 扩展 ID 由扩展目录的真实路径算出（macOS 临时目录的 /var 是 /private/var 的链接）
    assert.deepEqual(stable.extensionIds, [computeExtensionId(path.join(realpathSync(repo), 'extension'))], '白名单里是本目录加载的扩展 ID');

    // 浏览器扩展读的是自己目录里的那一份：口令必须一致
    assert.equal(JSON.parse(readFileSync(legacyRuntime, 'utf8')).token, stable.token);

    assert.ok(!r.out.includes(stable.token), '日志不能出现口令明文');
    assert.doesNotMatch(r.out, /[④⑤⑥⑦⑧]/, '不应走到后面的步骤（等扩展回连、写客户端配置、装助手）');
    if (process.platform !== 'win32') assert.equal(statSync(stableRuntime).mode & 0o777, 0o600, '含口令的固定位置文件只给本人读写');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup --config-only 再跑一次：口令不变（已加载的浏览器扩展不受影响）', { timeout: 30_000 }, async () => {
  const repo = copyRepo();
  const home = tmpHome();
  const stableRuntime = path.join(home, '.agentdesk', 'runtime-config.json');
  try {
    await setup(repo, home, ['--config-only', '--port', '7399', '--browser', 'chrome']);
    const first = JSON.parse(readFileSync(stableRuntime, 'utf8')).token;
    const again = await setup(repo, home, ['--config-only', '--browser', 'chrome']); // 不指定端口：沿用端口文件里的
    assert.equal(again.code, 0, again.out);
    assert.equal(JSON.parse(readFileSync(stableRuntime, 'utf8')).token, first, '重跑不能换口令');
    assert.equal(JSON.parse(readFileSync(stableRuntime, 'utf8')).port, 7399, '不指定端口时沿用原来的');
    assert.match(again.out, /沿用/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup --dry-run：只打印方案（写明固定位置），不写任何文件', { timeout: 30_000 }, async () => {
  const repo = copyRepo();
  const home = tmpHome();
  try {
    const r = await setup(repo, home, ['--dry-run', '--browser', 'chrome', '--no-mcp-config']);
    assert.equal(r.code, 0, `标准输出：\n${r.out}\n错误输出：\n${r.err}`);
    assert.ok(r.out.includes(path.join(home, '.agentdesk', 'runtime-config.json')), `dry-run 应写明固定位置的路径。实际输出：\n${r.out}`);
    assert.equal(existsSync(path.join(home, '.agentdesk')), false, 'dry-run 不能在用户目录写文件');
    assert.equal(existsSync(path.join(repo, 'extension', 'runtime-config.json')), false, 'dry-run 不能在安装目录写文件');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup --config-only：只写配对文件，不清理旧安装遗留（旧通信 shim、旧清单都原样留着）', { timeout: 30_000 }, async () => {
  // "只写配对文件就退出"就该名副其实：删文件是完整 setup 的事。2026-12-09 真机上
  // host/agentdesk-host 还在——--config-only 曾顺手把它删掉，超出了承诺。
  const repo = copyRepo();
  const home = tmpHome();
  const port = await freePort();
  const shim = path.join(repo, 'host', 'agentdesk-host');
  const manifest = manifestPathsForFamily('chrome', { home })[0];
  try {
    mkdirSync(path.join(repo, 'host'), { recursive: true }); // 临时副本默认没有 host/ 目录
    writeFileSync(shim, '# 旧安装留下的 shim');
    mkdirSync(path.dirname(manifest), { recursive: true });
    writeFileSync(manifest, JSON.stringify({ name: NATIVE_HOST_NAME, path: '/old/host', allowed_origins: [] }));

    const r = await setup(repo, home, ['--config-only', '--port', String(port), '--browser', 'chrome']);
    assert.equal(r.code, 0, `setup 应正常结束。\n标准输出：\n${r.out}\n错误输出：\n${r.err}`);
    assert.ok(existsSync(path.join(home, '.agentdesk', 'runtime-config.json')), '配对文件照写');
    assert.ok(existsSync(shim), `--config-only 不应删旧 shim。实际输出：\n${r.out}`);
    assert.ok(existsSync(manifest), `--config-only 不应删旧清单。实际输出：\n${r.out}`);
    assert.doesNotMatch(r.out, /清理/, '不应有清理动作');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('没带 --home、但设了 AGENTDESK_HOME：配对文件写到环境变量指的目录（和后台读取的规则一致）', { timeout: 30_000 }, async () => {
  // 后台按「AGENTDESK_HOME > 系统用户目录下的 .agentdesk」找配对文件；setup 若无视环境变量，
  // 就会出现"setup 写在这里、后台去那里读"。HOME 也换成临时目录：即使写错地方也不碰真实的 ~/.agentdesk。
  const repo = copyRepo();
  const home = tmpHome();          // AGENTDESK_HOME 指这里（runScript 设的）
  const userHome = tmpHome();      // 被测进程眼里的"系统用户目录"
  const port = await freePort();
  try {
    const r = await runScript(repo, home, 'setup.mjs', ['--config-only', '--port', String(port), '--browser', 'chrome'], { env: { HOME: userHome } });
    assert.equal(r.code, 0, `setup 应正常结束。\n标准输出：\n${r.out}\n错误输出：\n${r.err}`);
    assert.ok(existsSync(path.join(home, '.agentdesk', 'runtime-config.json')), `应写到 AGENTDESK_HOME 指的目录。实际输出：\n${r.out}`);
    assert.ok(existsSync(path.join(home, '.agentdesk', 'host-config.json')), '端口文件同上');
    assert.equal(existsSync(path.join(userHome, '.agentdesk')), false, '不应写到系统用户目录');
    // 后台按同一条规则读这里，见 test/runtime-config.test.mjs「固定位置」一条
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    rmSync(userHome, { recursive: true, force: true });
  }
});
