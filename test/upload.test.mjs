// test/upload.test.mjs — 文件上传（命令 tab_set_files）
//
//   为什么要有这个文件（2026-12-09）：对标 Codex 时发现 agentdesk 完全没有上传能力，
//   而底层其实早就具备（CDP 白名单里一直有 DOM.setFileInputFiles，只是没做成功能）。
//
//   设计：
//   - 本机文件交给网页 = 数据外发，和「打开已下载的文件」同样对待 → 默认需人工确认
//     （策略新增一类 file_upload）。
//   - 检查设在接口层的唯一出口（见 test/policy-gate.test.mjs），browser_eval 也绕不过。
//   - 文件在不在、是不是普通文件，由服务端先验证并给清楚的报错，不让网页端去猜。
//   - 确认令牌绑定具体文件：批准传 A 的令牌不能拿来传 B。
//
//   环境：真实 WebSocket + 伪扩展，不需要真浏览器；文件用临时目录里的真文件。

import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConnectionManager } from '../service/connection.mjs';
import { createAgentApi } from '../service/api.mjs';
import { loadPolicy } from '../service/policy.mjs';
import { startMockExtension } from '../service/mock-extension.mjs';

const INPUT = { kind: 'css', value: 'input[type=file]' };

/** 临时目录里放两个真文件。 */
function makeFiles() {
  const dir = mkdtempSync(join(tmpdir(), 'ab-upload-'));
  const a = join(dir, '简历.pdf');
  const b = join(dir, 'photo.png');
  writeFileSync(a, 'a');
  writeFileSync(b, 'b');
  mkdirSync(join(dir, 'subdir'));
  return { dir, a, b, subdir: join(dir, 'subdir') };
}

async function startStack({ withPolicy = true } = {}) {
  const manager = new ConnectionManager({ port: 0 });
  await manager.start();
  const policy = withPolicy ? loadPolicy(null) : null;
  const api = createAgentApi(() => manager.liveConnections(), { policy });
  const got = once(manager, 'browser');
  const mock = await startMockExtension({ port: manager.port });
  await got;
  return { policy, api, mock, close: async () => { mock.close(); await manager.stop(); } };
}

const sent = (mock, method) => mock.calls.filter((c) => c.method === method);

test('默认策略：上传文件需人工确认；确认说明里列出文件名（只列文件名，不列目录）', () => {
  const policy = loadPolicy(null);
  const v = policy.check({ kind: 'file_upload', files: ['/some/private/dir/简历.pdf', '/other/photo.png'] });
  assert.equal(v.needConfirmation, true);
  assert.match(v.description, /2/);
  assert.match(v.description, /简历\.pdf/);
  assert.match(v.description, /photo\.png/);
  assert.ok(!v.description.includes('/some/private/dir'), '说明里不应出现完整目录');
});

test('setInputFiles：首次要求确认、命令不出门；批准后带令牌才发 tab_set_files', async () => {
  const { dir, a } = makeFiles();
  const s = await startStack();
  try {
    const tab = await s.api.browsers.getDefault().tabs.new({});
    const input = tab.playwright.css('input[type=file]');
    let token;
    await assert.rejects(input.setInputFiles([a]), (err) => {
      token = err.token;
      return err.needsConfirmation === true && /简历\.pdf/.test(err.description);
    });
    assert.equal(sent(s.mock, 'tab_set_files').length, 0, '未确认的上传不应到达扩展');

    assert.equal(s.policy.approve(token).ok, true);
    assert.deepEqual(await input.setInputFiles([a], { confirmationToken: token }), { ok: true, files: 1 });
    assert.deepEqual(sent(s.mock, 'tab_set_files').map((c) => c.params), [{ tabId: tab.id, selector: INPUT, files: [a] }]);
  } finally { await s.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('令牌只对批准时的那个动作有效：批准传 A 的令牌不能用来传 B', async () => {
  const { dir, a, b } = makeFiles();
  const s = await startStack();
  try {
    const input = (await s.api.browsers.getDefault().tabs.new({})).playwright.css('input[type=file]');
    let token;
    await assert.rejects(input.setInputFiles([a]), (err) => { token = err.token; return err.needsConfirmation === true; });
    assert.equal(s.policy.approve(token).ok, true);
    await assert.rejects(input.setInputFiles([b], { confirmationToken: token }), (err) => err.needsConfirmation === true, '换了个文件必须重新确认');
    assert.equal(sent(s.mock, 'tab_set_files').length, 0, '换文件后的上传不应到达扩展');
  } finally { await s.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('同一个规则对已有的确认也生效：批准打开 7 号下载的令牌不能用来打开 8 号', () => {
  const policy = loadPolicy(null);
  const v7 = policy.check({ kind: 'download_open', downloadId: 7 });
  assert.equal(policy.approve(v7.token).ok, true);
  assert.deepEqual(policy.check({ kind: 'download_open', downloadId: 7 }, { confirmationToken: v7.token }), { allowed: true }, '原动作照常放行');

  const v8 = policy.check({ kind: 'download_open', downloadId: 8 });
  assert.equal(policy.approve(v8.token).ok, true);
  assert.equal(policy.check({ kind: 'download_open', downloadId: 9 }, { confirmationToken: v8.token }).needConfirmation, true, '换了动作必须重新确认');
});

test('路径校验：相对路径、不存在的文件、目录 → 报错说清原因，命令不出门', async () => {
  const { dir, a, subdir } = makeFiles();
  const s = await startStack();
  try {
    const input = (await s.api.browsers.getDefault().tabs.new({})).playwright.css('input[type=file]');
    await assert.rejects(input.setInputFiles(['relative.pdf']), /absolute/);
    await assert.rejects(input.setInputFiles([join(dir, 'nope.txt')]), /file not found/);
    await assert.rejects(input.setInputFiles([subdir]), /not a regular file/);
    await assert.rejects(input.setInputFiles([]), /non-empty/);
    // 路径里有问题的那一个会指名道姓
    await assert.rejects(input.setInputFiles([a, join(dir, 'nope.txt')]), /nope\.txt/);
    assert.equal(sent(s.mock, 'tab_set_files').length, 0, '无效的上传不应到达扩展');
  } finally { await s.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('通用命令通道 _cmd 发 tab_set_files：同样要求先确认', async () => {
  const { dir, a } = makeFiles();
  const s = await startStack();
  try {
    const tab = await s.api.browsers.getDefault().tabs.new({});
    await assert.rejects(
      tab._cmd('tab_set_files', { tabId: tab.id, selector: INPUT, files: [a] }),
      (err) => err.needsConfirmation === true,
    );
    assert.equal(sent(s.mock, 'tab_set_files').length, 0, '未确认的上传不应到达扩展');
  } finally { await s.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('没装策略时直接放行（路径仍然要验证）', async () => {
  const { dir, a } = makeFiles();
  const s = await startStack({ withPolicy: false });
  try {
    const input = (await s.api.browsers.getDefault().tabs.new({})).playwright.css('input[type=file]');
    assert.deepEqual(await input.setInputFiles([a]), { ok: true, files: 1 });
    assert.equal(sent(s.mock, 'tab_set_files').length, 1);
    await assert.rejects(input.setInputFiles([join(dir, 'nope.txt')]), /file not found/);
  } finally { await s.close(); rmSync(dir, { recursive: true, force: true }); }
});
