// test/policy-gate.test.mjs — 策略门只有一个出口
//
//   为什么要有这个文件（2026-12-09 真实运行证实）：策略检查原先散落在各个方法里——
//   tab.goto 查了网址黑名单，tabs.new({ url }) 没查；cdp.send 查了确认名单，通用命令通道
//   tab._cmd 却原样透传；底层调试命令 Page.navigate 也不查黑名单。browser_eval 拿到的
//   正是这套接口，于是「模型写一段脚本」就能绕过全部确认（10 个入口里 7 个能绕）。
//
//   现在：接口层只有一个命令出口，所有命令出站前在同一个地方过策略。本文件逐个入口
//   验证，并守住「出口只有一个」——以后谁再写出第二个出口，最后一条测试立刻报错。
//
//   已知边界（不是漏洞修复范围）：tab.eval 在网页里执行脚本，脚本自己改地址（location.href）
//   不受黑名单约束——黑名单检查的是「要去的网址」，脚本内部跳转没有这个时机；页面上点链接、
//   前进后退同理。真要拦只能由浏览器本身拦。
//
//   环境：真实 WebSocket + 伪扩展（service/mock-extension.mjs），不需要真浏览器。

import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { ConnectionManager } from '../service/connection.mjs';
import { createAgentApi } from '../service/api.mjs';
import { loadPolicy } from '../service/policy.mjs';
import { startMockExtension } from '../service/mock-extension.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BLOCKED = 'chrome://settings/passwords'; // 默认策略黑名单里的地址
const OK = 'https://ok.example/';

/** 起一套 service 栈并连上伪扩展（与 service.test.mjs 同法）。withPolicy=false 时不装策略。 */
async function startStack({ withPolicy = true } = {}) {
  const manager = new ConnectionManager({ port: 0 });
  await manager.start();
  const policy = withPolicy ? loadPolicy(null) : null; // 默认策略
  const api = createAgentApi(() => manager.liveConnections(), { policy });
  const got = once(manager, 'browser');
  const mock = await startMockExtension({ port: manager.port });
  await got;
  return { policy, api, mock, close: async () => { mock.close(); await manager.stop(); } };
}

const sent = (mock, method) => mock.calls.filter((c) => c.method === method);

test('tabs.new({ url }) 带黑名单网址：拦截，tab_create 不到扩展；正常网址照常放行', async () => {
  const s = await startStack();
  try {
    const b = s.api.browsers.getDefault();
    await assert.rejects(b.tabs.new({ url: BLOCKED }), (err) => err.code === 'POLICY_BLOCKED');
    assert.equal(sent(s.mock, 'tab_create').length, 0, '被拦的命令不应到达扩展');

    const tab = await b.tabs.new({ url: OK });
    assert.equal(typeof tab.id, 'number');
    assert.deepEqual(sent(s.mock, 'tab_create').map((c) => c.params.url), [OK]);
  } finally { await s.close(); }
});

test('通用命令通道 _cmd：发"新建标签页带黑名单网址"同样被拦', async () => {
  const s = await startStack();
  try {
    const tab = await s.api.browsers.getDefault().tabs.new({});
    await assert.rejects(tab._cmd('tab_create', { url: BLOCKED }), (err) => err.code === 'POLICY_BLOCKED');
    assert.ok(!sent(s.mock, 'tab_create').some((c) => c.params.url === BLOCKED), '被拦的命令不应到达扩展');
  } finally { await s.close(); }
});

test('通用命令通道 _cmd：发需要确认的底层调试命令 → 要求先确认，且批准后也没法借它放行', async () => {
  const s = await startStack();
  try {
    const tab = await s.api.browsers.getDefault().tabs.new({});
    const raw = () => tab._cmd('tab_cdp_call', { tabId: tab.id, method: 'Fetch.enable', params: {} });
    let token;
    await assert.rejects(raw(), (err) => { assert.equal(err.needsConfirmation, true); token = err.token; return true; });
    assert.ok(!sent(s.mock, 'tab_cdp_call').some((c) => c.params.method === 'Fetch.enable'), '未确认的命令不应到达扩展');
    // 即使有人批准了：通用通道没有「带批准令牌」的入口，照旧要求确认（想放行必须走 cdp.send 并带 token）
    assert.equal(s.policy.approve(token).ok, true);
    await assert.rejects(raw(), (err) => err.needsConfirmation === true);
    assert.ok(!sent(s.mock, 'tab_cdp_call').some((c) => c.params.method === 'Fetch.enable'));
    // 正路：cdp.send 带新令牌可以放行（不影响原有流程）
    let token2;
    await assert.rejects(tab.capabilities.get('cdp').send('Fetch.enable', {}), (err) => { token2 = err.token; return err.needsConfirmation === true; });
    assert.equal(s.policy.approve(token2).ok, true);
    await tab.capabilities.get('cdp').send('Fetch.enable', {}, { confirmationToken: token2 });
    assert.equal(sent(s.mock, 'tab_cdp_call').filter((c) => c.params.method === 'Fetch.enable').length, 1);
  } finally { await s.close(); }
});

test('通用命令通道 _cmd：调用网页自报的非只读工具 → 要求先确认；只读工具照常放行', async () => {
  const s = await startStack();
  try {
    const tab = await s.api.browsers.getDefault().tabs.new({});
    await tab.capabilities.get('webmcp').list(); // 伪扩展申报：get_time 只读、set_note 非只读
    await tab._cmd('webmcp_invoke_tool', { tabId: tab.id, name: 'get_time', args: {} });
    assert.ok(sent(s.mock, 'webmcp_invoke_tool').some((c) => c.params.name === 'get_time'));

    await assert.rejects(
      tab._cmd('webmcp_invoke_tool', { tabId: tab.id, name: 'set_note', args: { text: 'x' } }),
      (err) => err.needsConfirmation === true,
    );
    assert.ok(!sent(s.mock, 'webmcp_invoke_tool').some((c) => c.params.name === 'set_note'), '未确认的调用不应到达扩展');
  } finally { await s.close(); }
});

test('通用命令通道 _cmd：发"打开已下载的文件" → 要求先确认', async () => {
  const s = await startStack();
  try {
    const tab = await s.api.browsers.getDefault().tabs.new({});
    await assert.rejects(tab._cmd('download_open', { downloadId: 7 }), (err) => err.needsConfirmation === true);
    assert.equal(sent(s.mock, 'download_open').length, 0, '未确认的命令不应到达扩展');
  } finally { await s.close(); }
});

test('底层调试命令 Page.navigate 带黑名单网址：拦截；正常网址照常放行', async () => {
  const s = await startStack();
  try {
    const tab = await s.api.browsers.getDefault().tabs.new({});
    const cdp = tab.capabilities.get('cdp');
    await assert.rejects(cdp.send('Page.navigate', { url: BLOCKED }), (err) => err.code === 'POLICY_BLOCKED');
    assert.equal(sent(s.mock, 'tab_cdp_call').length, 0, '被拦的命令不应到达扩展');

    await cdp.send('Page.navigate', { url: OK });
    assert.deepEqual(sent(s.mock, 'tab_cdp_call').map((c) => [c.params.method, c.params.params.url]), [['Page.navigate', OK]]);
  } finally { await s.close(); }
});

test('新建标签页数量上限：通用通道发的也计数，超限报 LIMIT', async () => {
  const s = await startStack();
  try {
    const b = s.api.browsers.getDefault();
    const tab = await b.tabs.new({}); // 第 1 个
    const LIMIT = 20; // 默认 maxTabsPerSession
    for (let i = 2; i <= LIMIT; i += 1) await tab._cmd('tab_create', {}); // 第 2..20 个都走通用通道
    assert.equal(sent(s.mock, 'tab_create').length, LIMIT);
    await assert.rejects(tab._cmd('tab_create', {}), (err) => err.code === 'LIMIT');
    await assert.rejects(b.tabs.new({}), (err) => err.code === 'LIMIT');
    assert.equal(sent(s.mock, 'tab_create').length, LIMIT, '超限的命令不应到达扩展');
  } finally { await s.close(); }
});

test('没设门的命令不受影响：通用通道照常透传', async () => {
  const s = await startStack();
  try {
    const tab = await s.api.browsers.getDefault().tabs.new({});
    await tab._cmd('tab_info', { tabId: tab.id });
    await tab._cmd('login_detect', { tabId: tab.id }); // service/login.mjs 走的就是这条路
    assert.equal(sent(s.mock, 'tab_info').length, 1);
    assert.equal(sent(s.mock, 'login_detect').length, 1);
  } finally { await s.close(); }
});

test('没装策略时一切照常（不因新出口而报错）', async () => {
  const s = await startStack({ withPolicy: false });
  try {
    const tab = await s.api.browsers.getDefault().tabs.new({ url: BLOCKED });
    await tab.goto(BLOCKED);
    await tab._cmd('download_open', { downloadId: 7 });
    assert.equal(sent(s.mock, 'tab_create').length, 1);
    assert.equal(sent(s.mock, 'navigate_tab_url').length, 1);
    assert.equal(sent(s.mock, 'download_open').length, 1);
  } finally { await s.close(); }
});

test('哨兵：接口层只有一个命令出口（service/api.mjs 里 conn.cmd( 只出现一次）', () => {
  // 出口只有一个，策略门才守得住。新代码要发命令请走 send()/call()，不要直接 conn.cmd()。
  const src = readFileSync(join(ROOT, 'service', 'api.mjs'), 'utf8');
  const hits = [...src.matchAll(/conn\.cmd\(/g)];
  assert.equal(hits.length, 1, `conn.cmd( 出现了 ${hits.length} 处，应只有 1 处（统一出口）`);
});
