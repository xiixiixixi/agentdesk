// test/locator-service.test.mjs — 服务端定位器（Playwright 风格链）：
//   嵌套网页 frameLocator、动作的等元素可操作选项、失败信息的可读性。
//
// 写法同 test/service.test.mjs：真实 WS + 伪扩展；用 mock.calls 看发给扩展的参数。
// 网页那一端的真实效果由 test/locator-runtime.test.mjs / test/locator-frames.test.mjs 守。

import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { ConnectionManager } from '../service/connection.mjs';
import { createAgentApi } from '../service/api.mjs';
import { loadPolicy } from '../service/policy.mjs';
import { startMockExtension } from '../service/mock-extension.mjs';

/** 起 service 栈 + 伪扩展 + 一个标签页。 */
async function startStack(mockOpts = {}) {
  const manager = new ConnectionManager({ port: 0 });
  await manager.start();
  const policy = loadPolicy(null);
  const api = createAgentApi(() => manager.liveConnections(), { policy });
  const got = once(manager, 'browser');
  const mock = await startMockExtension({ port: manager.port, ...mockOpts });
  await got;
  const tab = await api.browsers.getDefault().tabs.new({});
  /** 某类命令收到的全部参数。 */
  const calls = (method) => mock.calls.filter((c) => c.method === method).map((c) => c.params);
  return { manager, api, mock, tab, calls, close: async () => { mock.close(); await manager.stop(); } };
}

const FRAME_A = { kind: 'css', value: '#pay' };

test('frameLocator：getByRole 的描述对象改成 {frame, value}（从外到内逐层包起来）', async () => {
  const s = await startStack();
  try {
    await s.tab.playwright.frameLocator(FRAME_A).getByRole('button', { name: 'Pay' }).click();
    const call = s.calls('locator_action').at(-1);
    assert.deepEqual(call.selector, {
      kind: 'frame',
      frame: { kind: 'css', value: '#pay' },
      value: { kind: 'role', value: 'button', name: 'Pay' },
    });
    assert.equal(call.action, 'click');
  } finally { await s.close(); }
});

test('frameLocator 再套一层：两层嵌套的描述对象（第二层在第一层里面）', async () => {
  const s = await startStack();
  try {
    const pw = s.tab.playwright;
    await pw.frameLocator({ kind: 'css', value: '#a' }).frameLocator({ kind: 'css', value: '#b' }).css('#x').click();
    const call = s.calls('locator_action').at(-1);
    assert.deepEqual(call.selector, {
      kind: 'frame',
      frame: { kind: 'css', value: '#a' },
      value: {
        kind: 'frame',
        frame: { kind: 'css', value: '#b' },
        value: { kind: 'css', value: '#x' },
      },
    });
  } finally { await s.close(); }
});

test('动作选项：click({timeoutMs}) 原样下发；不传则命令里没有 timeoutMs 这个键', async () => {
  const s = await startStack();
  try {
    const pw = s.tab.playwright;
    await pw.css('#a').click({ timeoutMs: 1234 });
    let call = s.calls('locator_action').at(-1);
    assert.equal(call.timeoutMs, 1234);

    await pw.css('#a').click();
    call = s.calls('locator_action').at(-1);
    assert.ok(!('timeoutMs' in call), `不传时不带这个键: ${JSON.stringify(call)}`);

    // 每个动作都接受同一个选项
    await pw.css('#a').hover({ timeoutMs: 7 });
    await pw.css('#a').fill('x', { timeoutMs: 0 });
    await pw.css('#a').press('Enter', { timeoutMs: 9 });
    await pw.css('#a').textContent({ timeoutMs: 10 });
    await pw.css('#a').innerText({ timeoutMs: 11 });
    assert.deepEqual(s.calls('locator_action').slice(-5).map((c) => [c.action, c.timeoutMs]),
      [['hover', 7], ['fill', 0], ['press', 9], ['textContent', 10], ['innerText', 11]]);
    // allTextContents 保持原样：不支持选项、不带 timeoutMs
    await pw.css('#a').allTextContents();
    assert.ok(!('timeoutMs' in s.calls('locator_action').at(-1)));
  } finally { await s.close(); }
});

test('timeoutMs 非法（负数 / 10001 / 小数）→ TypeError，且没有命令发给扩展', async () => {
  const s = await startStack();
  try {
    for (const bad of [-1, 10001, 1.5]) {
      await assert.rejects(s.tab.playwright.css('#a').click({ timeoutMs: bad }), TypeError, `timeoutMs=${bad}`);
    }
    assert.equal(s.calls('locator_action').length, 0, '非法参数不发命令');
  } finally { await s.close(); }
});

test('失败信息：优先用扩展给的 error，其次 value.__error；errorCode 挂到 error.code', async () => {
  const s1 = await startStack({ handlers: { locator_action: () => ({ ok: false, value: { __error: 'no matching element' } }) } });
  try {
    await assert.rejects(s1.tab.playwright.css('#x').click(), /no matching element/);
  } finally { await s1.close(); }

  const s2 = await startStack({
    handlers: { locator_action: () => ({ ok: false, error: 'timeout waiting for element (5000ms): hidden', errorCode: 'TIMEOUT' }) },
  });
  try {
    await assert.rejects(s2.tab.playwright.css('#x').click(), (err) => {
      assert.equal(err.message, 'timeout waiting for element (5000ms): hidden');
      assert.equal(err.code, 'TIMEOUT');
      return true;
    });
  } finally { await s2.close(); }
});

test('waitFor：state → action/ value 原样下发；state 不认识 → TypeError 且不发命令', async () => {
  const s = await startStack();
  try {
    await s.tab.playwright.frameLocator(FRAME_A).css('#x').waitFor({ state: 'hidden' });
    let call = s.calls('locator_action').at(-1);
    assert.equal(call.action, 'waitFor');
    assert.equal(call.value, 'hidden');
    assert.deepEqual(call.selector, { kind: 'frame', frame: FRAME_A, value: { kind: 'css', value: '#x' } });

    await s.tab.playwright.css('#x').waitFor(); // 默认 visible
    call = s.calls('locator_action').at(-1);
    assert.equal(call.value, 'visible');

    await assert.rejects(s.tab.playwright.css('#x').waitFor({ state: 'bogus' }), TypeError);
    assert.equal(s.calls('locator_action').length, 2, '不认识的 state 不发命令');
  } finally { await s.close(); }
});

test('元素截图 / 文件上传遇到 frame 描述 → TypeError（说明暂不支持），不发命令', async () => {
  const s = await startStack();
  try {
    const loc = s.tab.playwright.frameLocator(FRAME_A).css('#x');
    await assert.rejects(loc.screenshot(), (err) => err instanceof TypeError && /不支持/.test(err.message));
    await assert.rejects(loc.setInputFiles(['/nonexistent.pdf']), (err) => err instanceof TypeError && /不支持/.test(err.message));
    assert.equal(s.calls('element_screenshot').length, 0);
    assert.equal(s.calls('tab_set_files').length, 0);
  } finally { await s.close(); }
});

test('frame 包裹的定位器：nth/first 作用在最里层（不是"选第 N 个 iframe"）', async () => {
  const s = await startStack();
  try {
    const pw = s.tab.playwright;
    await pw.frameLocator(FRAME_A).getByRole('listitem').nth(1).click();
    let call = s.calls('locator_action').at(-1);
    assert.deepEqual(call.selector, {
      kind: 'frame',
      frame: { kind: 'css', value: '#pay' },
      value: { kind: 'role', value: 'listitem', nth: 1 },
    });
    assert.ok(!('nth' in call.selector), 'frame 那一层不能带 nth（否则会去选第 2 个 iframe）');

    // 两层 frame 也要递归到最里面
    await pw.frameLocator({ kind: 'css', value: '#a' }).frameLocator({ kind: 'css', value: '#b' }).css('li').first().click();
    call = s.calls('locator_action').at(-1);
    assert.deepEqual(call.selector, {
      kind: 'frame',
      frame: { kind: 'css', value: '#a' },
      value: {
        kind: 'frame',
        frame: { kind: 'css', value: '#b' },
        value: { kind: 'css', value: 'li', first: true },
      },
    });
  } finally { await s.close(); }
});

test('frame 包裹的定位器：and 落进 value 里；另一边也是 frame 包裹 → TypeError', async () => {
  const s = await startStack();
  try {
    const pw = s.tab.playwright;
    await pw.frameLocator(FRAME_A).getByRole('button').and(pw.getByTestId('pay')).click();
    const call = s.calls('locator_action').at(-1);
    assert.deepEqual(call.selector, {
      kind: 'frame',
      frame: { kind: 'css', value: '#pay' },
      value: {
        kind: 'and',
        value: [{ kind: 'role', value: 'button' }, { kind: 'testid', value: 'pay' }],
      },
    });

    // 不同嵌入框里的元素没法取交集：明确报错（and 是同步方法），不发命令
    assert.throws(
      () => pw.frameLocator({ kind: 'css', value: '#a' }).css('#x')
        .and(pw.frameLocator({ kind: 'css', value: '#b' }).css('#y')),
      TypeError,
    );
    assert.equal(s.calls('locator_action').length, 1, '跨框取交集不发命令');
  } finally { await s.close(); }
});
