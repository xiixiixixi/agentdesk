// test/pairing.test.mjs — 配对文件（口令 / 端口 / 扩展 ID 白名单）的生成、迁移与体检
//
//   2026-12-04 真机事故的两半：
//   ① npm 全局那份重装 → 安装目录里的配对文件被冲掉 → 后台拒收所有扩展。
//   ② 浏览器扩展从 A 目录加载、后台从 B 目录启动（开发机上有源码和 npm 两份）：
//      B 没有配对文件，而旧 setup 每跑一次都换新口令 —— 从 A 加载的扩展马上对不上。
//
//   修复后的 setup（installer/pairing.mjs）：
//   - 四份文件都写：固定位置 ~/.agentdesk/ 的配对 + 端口（重装不丢），本安装目录的旧位置
//     配对 + 端口（浏览器扩展读的是自己目录里的那一份，必须保留）。
//   - 口令不轮换：固定位置已有 → 沿用；只有旧位置有 → 原样迁入；都没有 → 才新生成。
//   - 白名单做并集：从哪一份程序跑 setup，就把那一份的扩展 ID 加进去。
//
//   root / home 都注入临时目录，不碰真实的 ~/.agentdesk。

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  diagnosePairing,
  pairingConfigFiles,
  writePairing,
} from '../installer/pairing.mjs';
import { legacyConfigPath, stableConfigPath } from '../shared/config-paths.mjs';

const tmp = (prefix) => mkdtempSync(path.join(os.tmpdir(), prefix));

/** 一个临时「安装目录」；home 传入即与他人共用同一个用户目录。 */
function sandbox(home = tmp('ab-pair-home-')) {
  const root = tmp('ab-pair-root-');
  return {
    root,
    home,
    stable: (name) => stableConfigPath(name, { home }),
    legacy: (name) => legacyConfigPath(name, { root }),
    put(file, content) {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
    },
    json: (file) => JSON.parse(readFileSync(file, 'utf8')),
  };
}
const cleanup = (...boxes) => {
  const homes = new Set(boxes.map((b) => b.home));
  for (const b of boxes) rmSync(b.root, { recursive: true, force: true });
  for (const h of homes) rmSync(h, { recursive: true, force: true });
};

/** 在某一份程序目录里跑 setup 的配对步骤。 */
const run = (s, { extId = 'id-a', ...opts } = {}) => writePairing({ root: s.root, home: s.home, extId, ...opts });

const HOST = (port) => ({ schemaVersion: 1, serviceHost: '127.0.0.1', servicePort: port });
const RUNTIME = (port, token, ids) => ({ schemaVersion: 1, mode: 'ws', port, token, extensionIds: ids });

test('首次安装（两处都没有）：生成新口令，四份文件都写出，扩展读的那份内容一致', () => {
  const s = sandbox();
  try {
    const r = run(s, { port: 7331 });
    assert.equal(r.tokenSource, 'new');
    assert.match(r.token, /^[0-9a-f]{48}$/, '口令是 24 字节随机数的十六进制');

    const stable = s.json(s.stable('runtime-config.json'));
    assert.equal(stable.mode, 'ws');
    assert.equal(stable.port, 7331);
    assert.equal(stable.token, r.token);
    assert.deepEqual(stable.extensionIds, ['id-a']);

    // 安装目录里的旧位置：浏览器扩展每次重连读的是这一份，内容必须与固定位置一致
    assert.deepEqual(s.json(s.legacy('runtime-config.json')), stable);

    assert.deepEqual(s.json(s.stable('host-config.json')), HOST(7331));
    assert.deepEqual(s.json(s.legacy('host-config.json')), HOST(7331));

    // 口令文件只给本人读写
    assert.equal(statSync(s.stable('runtime-config.json')).mode & 0o777, 0o600);
  } finally { cleanup(s); }
});

test('另一份程序跑 setup：口令不轮换，它的扩展 ID 加进白名单，原来那份程序的文件不动', () => {
  // 程序 A：浏览器扩展从它的目录加载；程序 B：后台从它启动。两份共用同一个用户目录。
  const a = sandbox();
  const b = sandbox(a.home);
  try {
    const first = run(a, { port: 7331 }); // id-a
    const aFileBefore = readFileSync(a.legacy('runtime-config.json'), 'utf8');

    const second = run(b, { extId: 'id-b' });
    assert.equal(second.token, first.token, '口令必须沿用，否则 A 目录里已加载的扩展立刻对不上');
    assert.equal(second.tokenSource, 'stable');

    const stable = a.json(a.stable('runtime-config.json'));
    assert.deepEqual([...stable.extensionIds].sort(), ['id-a', 'id-b'], '白名单是并集：后台放行两边的扩展');
    assert.equal(stable.port, 7331, '端口不变');

    // A 目录里的文件一个字都没动（B 的 setup 不碰 A）
    assert.equal(readFileSync(a.legacy('runtime-config.json'), 'utf8'), aFileBefore);
    // B 自己目录里也有了同一份：从 B 目录加载的扩展同样能连
    assert.equal(b.json(b.legacy('runtime-config.json')).token, first.token);
    assert.deepEqual(b.json(b.legacy('runtime-config.json')).extensionIds, stable.extensionIds);
  } finally { cleanup(a, b); }
});

test('同一份程序重跑 setup：口令不变，白名单不重复', () => {
  const s = sandbox();
  try {
    const first = run(s, { port: 7331 });
    const second = run(s);
    assert.equal(second.token, first.token);
    assert.deepEqual(s.json(s.stable('runtime-config.json')).extensionIds, ['id-a']);
  } finally { cleanup(s); }
});

test('迁移：只有安装目录的旧位置有配对文件 → 口令、端口、白名单原样搬进固定位置', () => {
  const s = sandbox();
  try {
    s.put(s.legacy('runtime-config.json'), RUNTIME(7400, 'tok-legacy', ['id-old']));
    s.put(s.legacy('host-config.json'), HOST(7400));

    const r = run(s); // extId id-a
    assert.equal(r.tokenSource, 'legacy', '应认出是从旧位置迁入，而不是新生成');
    assert.equal(r.token, 'tok-legacy');
    assert.equal(r.port, 7400);

    const stable = s.json(s.stable('runtime-config.json'));
    assert.equal(stable.token, 'tok-legacy');
    assert.equal(stable.port, 7400);
    assert.deepEqual([...stable.extensionIds].sort(), ['id-a', 'id-old'], '原有白名单保留，再加入本目录的');
    assert.deepEqual(s.json(s.stable('host-config.json')), HOST(7400));
  } finally { cleanup(s); }
});

test('端口：显式指定最高，两处端口文件和配对文件都改成新端口', () => {
  const s = sandbox();
  try {
    run(s, { port: 7400 });
    const r = run(s, { port: 7555 });
    assert.equal(r.port, 7555);
    assert.equal(s.json(s.stable('host-config.json')).servicePort, 7555);
    assert.equal(s.json(s.legacy('host-config.json')).servicePort, 7555);
    assert.equal(s.json(s.stable('runtime-config.json')).port, 7555);
  } finally { cleanup(s); }
});

test('端口：没指定时用固定位置端口文件里的', () => {
  const s = sandbox();
  try {
    s.put(s.stable('host-config.json'), HOST(7401));
    assert.equal(run(s).port, 7401);
  } finally { cleanup(s); }
});

test('端口：固定位置没有、只有旧位置端口文件 → 用旧位置的', () => {
  const s = sandbox();
  try {
    s.put(s.legacy('host-config.json'), HOST(7402));
    assert.equal(run(s).port, 7402);
  } finally { cleanup(s); }
});

test('端口：两处都没有端口文件 → 沿用已有配对文件里写的端口', () => {
  const s = sandbox();
  try {
    s.put(s.legacy('runtime-config.json'), RUNTIME(7403, 'tok-x', ['id-old']));
    assert.equal(run(s).port, 7403, '扩展按配对文件里的端口拨号，端口不能悄悄变');
  } finally { cleanup(s); }
});

test('dry-run：只给方案，一个文件都不写', () => {
  const s = sandbox();
  try {
    const r = run(s, { port: 7331, dryRun: true });
    assert.equal(r.port, 7331);
    assert.ok(r.token, '方案里带口令（日志里只显示“已生成”，不显示明文）');
    for (const f of pairingConfigFiles(s)) assert.equal(existsSync(f), false, `${f} 不应被写出`);
  } finally { cleanup(s); }
});

test('端口文件里用户自己加的 auditDisabled:true 在重跑后保留', () => {
  const s = sandbox();
  try {
    s.put(s.stable('host-config.json'), { ...HOST(7400), auditDisabled: true });
    run(s);
    assert.equal(s.json(s.stable('host-config.json')).auditDisabled, true);
    assert.equal(s.json(s.legacy('host-config.json')).auditDisabled, true);
  } finally { cleanup(s); }
});

test('pairingConfigFiles：列出全部四份文件的位置（卸载 / 体检用）', () => {
  const s = sandbox();
  try {
    assert.deepEqual(pairingConfigFiles(s), [
      s.stable('runtime-config.json'),
      s.stable('host-config.json'),
      s.legacy('runtime-config.json'),
      s.legacy('host-config.json'),
    ]);
  } finally { cleanup(s); }
});

// ---- 体检 ----

test('体检：两处都没有配对文件 → 报缺文件', () => {
  const s = sandbox();
  try {
    const d = diagnosePairing({ root: s.root, home: s.home, extId: 'id-a' });
    assert.deepEqual(d.problems.map((p) => p.id), ['runtime-config-missing']);
    assert.deepEqual(d.notes, []);
  } finally { cleanup(s); }
});

test('体检：有配对文件但没有端口文件 → 报缺端口文件', () => {
  const s = sandbox();
  try {
    s.put(s.stable('runtime-config.json'), RUNTIME(7331, 'tok', ['id-a']));
    const d = diagnosePairing({ root: s.root, home: s.home, extId: 'id-a' });
    assert.deepEqual(d.problems.map((p) => p.id), ['host-config-missing']);
  } finally { cleanup(s); }
});

test('体检：配对文件只在安装目录里 → 不算故障，但提示迁移', () => {
  const s = sandbox();
  try {
    s.put(s.legacy('runtime-config.json'), RUNTIME(7331, 'tok', ['id-a']));
    s.put(s.legacy('host-config.json'), HOST(7331));
    const d = diagnosePairing({ root: s.root, home: s.home, extId: 'id-a' });
    assert.deepEqual(d.problems, []);
    assert.deepEqual(d.notes.map((n) => n.id), ['legacy-only']);
    assert.equal(d.runtimeConfig.source, 'legacy');
  } finally { cleanup(s); }
});

test('体检：本目录的扩展 ID 不在白名单里 → 报出来（扩展和后台来自两份程序的典型症状）', () => {
  const s = sandbox();
  try {
    run(s, { port: 7331 }); // 白名单里是 id-a
    const d = diagnosePairing({ root: s.root, home: s.home, extId: 'id-from-another-copy' });
    assert.deepEqual(d.problems.map((p) => p.id), ['ext-id-not-whitelisted']);
    assert.match(d.problems[0].detail, /id-from-another-copy/);
  } finally { cleanup(s); }
});

test('体检：配对文件里的端口和端口文件不一致 → 报出来', () => {
  const s = sandbox();
  try {
    run(s, { port: 7331 });
    s.put(s.stable('host-config.json'), HOST(7999));
    const d = diagnosePairing({ root: s.root, home: s.home, extId: 'id-a' });
    assert.deepEqual(d.problems.map((p) => p.id), ['port-mismatch']);
  } finally { cleanup(s); }
});

test('体检：一切正常 → 没有问题也没有提示', () => {
  const s = sandbox();
  try {
    run(s, { port: 7331 });
    const d = diagnosePairing({ root: s.root, home: s.home, extId: 'id-a' });
    assert.deepEqual(d.problems, []);
    assert.deepEqual(d.notes, []);
    assert.equal(d.runtimeConfig.source, 'stable');
    assert.equal(d.port, 7331);
  } finally { cleanup(s); }
});
