// test/locator-frames.test.mjs — 扩展端「在嵌套网页（iframe）里定位」
//
//   背景（真机实测，2026-12-09 修订）：网页编号有两套——调试命令（DOM.getFrameOwner 等）
//   用一长串字母数字，扩展 chrome.scripting 用数字（0、3、4…），两套互相对不上。
//   所以"打记号 + DOM 反查"这条路在真浏览器里必然失败（上一版的教训）。
//
//   现在的办法是「问路握手」：
//     1) 先给每个网页装一个应答器（记住自己的数字编号）；
//     2) 在上一层网页里找到嵌入框元素，向它里面的网页问一句"你的编号是多少"；
//     3) 只认"回答者就是这个元素的窗口"的回答（别的网页冒充不了）；
//     4) 再让声称的编号经它的上一层回一句话核对一次（防网页谎报编号）。
//
//   测法（同 test/extension-set-files.test.mjs）：从 background.js 取出相关顶层函数的原文，
//   放进带假 cdpSend / 假 chrome.scripting.executeScript 的 vm 上下文里执行。
//   假 executeScript 会真的运行 abFrameProbeResponder / abAskFrame / abFrameProbeReply /
//   abHearFrame，用一套极简的"父子窗口 + postMessage + message 事件"模型模拟浏览器。
//   真浏览器里的最终效果另行人工验证（见 README 验证记录）。
//   跨环境的对象比较前先过 plain()（JSON 往返）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';
import { ERR } from '../shared/protocol.mjs';

const bg = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'extension', 'background.js'), 'utf8');

/** 取出顶层函数原文（顶层函数以顶格 `}` 结尾；`async function` 必须连 async 一起取）。 */
function fnSource(name) {
  const asyncHead = `async function ${name}(`;
  const head = bg.indexOf(asyncHead) > -1 ? asyncHead : `function ${name}(`;
  const start = bg.indexOf(head);
  assert.ok(start > -1, `background.js 里找不到函数 ${name}`);
  const bodyStart = bg.indexOf('{', start);
  let depth = 0;
  for (let j = bodyStart; j < bg.length; j += 1) {
    if (bg[j] === '{') depth += 1;
    else if (bg[j] === '}') {
      depth -= 1;
      if (depth === 0) return bg.slice(start, j + 1);
    }
  }
  throw new Error(`函数 ${name} 的花括号没有闭合`);
}

const plain = (v) => JSON.parse(JSON.stringify(v === undefined ? null : v));

const FNS = [
  'abLocatorRuntime', 'abFrameProbeResponder', 'abAskFrame', 'abFrameProbeReply', 'abHearFrame',
  'abRunInPage', 'abCountInPage',
  'runInFrame', 'injectRuntimeInFrame', 'allFrameIds', 'frameProbeNonce', 'findFrameId',
  'resolveFrameChain', 'resolveWaitMs', 'assertNotFrameSelector',
  'locatorOutcome', 'locatorWaitExpr', 'locatorRunExpr', 'locatorCountExpr',
  'cmdLocatorAction', 'cmdLocatorCount', 'cmdElementScreenshot', 'cmdTabSetFiles',
];

/**
 * 极简浏览器模型。opts：
 *   frames        — 除顶层 0 以外的网页编号（如 [3, 4]）
 *   docs          — { 网页编号: [{tag, child, text}] }：该网页文档里的元素（child = 嵌入框里那个网页的编号）
 *   parents       — { 网页编号: 父网页编号 }（缺省父为 0）
 *   allFramesFails— true 时 allFrames 整批失败（模拟有没权限的嵌入框）
 *   brokenInject  — [编号]：这些网页注入失败（模拟扩展没有该页面的主机权限）
 *   lieFor        — Map(编号 → 谎报的编号)：该网页的应答器把编号说成别人
 * 记录 seq：所有动作按发生顺序入列（kind + frameId + args）。
 */
function makeWorld(opts = {}) {
  const seq = [];
  const frames = opts.frames || [];
  const ids = [0, ...frames];
  const docs = new Map();
  const wins = new Map();
  let current = null; // 当前"正在执行"的网页窗口（决定 postMessage 的 e.source）
  const sandbox = {};

  const runIn = (win, fn) => {
    const prevWin = sandbox.window;
    const prevCur = current;
    sandbox.window = win;
    current = win;
    try { return fn(); } finally { sandbox.window = prevWin; current = prevCur; }
  };

  // 先建窗口：每个网页一个 window（各自有监听表 / __abQuery / postMessage / parent）
  for (const id of ids) {
    const win = {
      __abQuery: () => (docs.get(id) || []).slice(),
      __abRun: (sel, action, value) => {
        seq.push({ kind: '__abRun', frameId: id, action, value: value === undefined ? null : value });
        return { ok: true, value: { clicked: true } };
      },
      __abWait: (sel, action, value, timeoutMs) => {
        seq.push({ kind: '__abWait', frameId: id, action, value: value === undefined ? null : value, timeoutMs });
        return Promise.resolve({ ok: true, value: { clicked: true } });
      },
      __listeners: [],
      addEventListener(type, fn) { if (type === 'message') win.__listeners.push(fn); },
      removeEventListener(type, fn) {
        if (type !== 'message') return;
        const i = win.__listeners.indexOf(fn);
        if (i !== -1) win.__listeners.splice(i, 1);
      },
      // 谁调用 postMessage，谁就是 e.source（current 记录调用方所在网页）
      postMessage(data) {
        const sender = current;
        const evt = { source: sender, data, origin: '*' };
        for (const fn of win.__listeners.slice()) runIn(win, () => fn(evt));
      },
    };
    wins.set(id, win);
  }
  for (const id of ids) {
    const pid = (opts.parents && opts.parents[id] !== undefined) ? opts.parents[id] : 0;
    wins.get(id).parent = wins.get(pid);
  }
  // 再建各网页文档（嵌入框元素要指向子网页的窗口）
  for (const [fid, specs] of Object.entries(opts.docs || { 0: [] })) {
    docs.set(Number(fid), specs.map((s) => {
      const el = { tagName: s.tag, contentWindow: (s.child === undefined ? null : wins.get(s.child)) };
      if (s.text !== undefined) el.textContent = s.text;
      return el;
    }));
  }

  const executeScript = async (o) => {
    const target = o.target || {};
    const name = o.func && o.func.name;
    if (target.allFrames) {
      seq.push({ kind: 'allFrames' });
      if (opts.allFramesFails) throw new Error('Cannot access contents of all frames');
      return (opts.frames || []).map((frameId) => ({ frameId, result: 0 }));
    }
    const frameId = (target.frameIds || [])[0];
    const win = wins.get(frameId);
    if (!win) throw new Error('Frame with ID ' + frameId + ' was removed');
    const args = plain(o.args || []);
    if (name === 'abLocatorRuntime') {
      seq.push({ kind: 'injectRuntime', frameId });
      return [{ frameId, result: undefined }];
    }
    if (opts.brokenInject && opts.brokenInject.includes(frameId)) {
      throw new Error('Cannot access contents of the page ' + frameId);
    }
    // 先记一笔再执行：记录的是"调用发生的顺序"（abRunInPage 内部又会调用 __abWait）
    const KIND = { abRunInPage: 'runInPage', abCountInPage: 'countInPage' };
    seq.push({ kind: KIND[name] || name, frameId, args });
    let out;
    if (name === 'abFrameProbeResponder') {
      // 谎报编号：应答器记下的"自己的编号"换成别的网页
      const reported = (opts.lieFor && opts.lieFor.has(frameId)) ? opts.lieFor.get(frameId) : (o.args || [])[0];
      out = runIn(win, () => o.func(reported));
    } else {
      out = runIn(win, () => o.func(...(o.args || [])));
    }
    if (out && typeof out.then === 'function') out = await out;
    return [{ frameId, result: out }];
  };

  const cdpSend = async (tabId, method, params = {}) => {
    seq.push({ kind: 'cdp', method, params: plain(params) });
    if (method === 'Runtime.evaluate') {
      return { result: { value: { ok: true, value: { clicked: true } } } };
    }
    throw new Error('unexpected cdp method: ' + method);
  };

  Object.assign(sandbox, {
    ERR,
    J: JSON.stringify,
    abErr: (code, message) => Object.assign(new Error(message), { code }),
    ensureAttached: async () => { seq.push({ kind: 'ensureAttached' }); },
    ensureLocatorRuntime: async () => { seq.push({ kind: 'ensureRuntimeTop' }); },
    cdpSend,
    chrome: { scripting: { executeScript } },
    // 问路/等回答的 800ms 在测试里压缩到 1ms（Promise 仍是真异步）
    setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms, 1)),
    clearTimeout,
    window: null,
  });
  const context = vm.createContext(sandbox);
  vm.runInContext(FNS.map(fnSource).join('\n\n'), context);
  sandbox.window = wins.get(0);

  const api = (name) => (p) => context[name](p);
  const list = (kind) => seq.filter((s) => s.kind === kind);
  return {
    seq, list,
    run: api('cmdLocatorAction'),
    count: api('cmdLocatorCount'),
    elementShot: api('cmdElementScreenshot'),
    setFiles: api('cmdTabSetFiles'),
    allFrameIds: (tabId = 7) => context.allFrameIds(tabId),
    context,
  };
}

const TOP_FRAME = { kind: 'css', value: '#pay' };
const INNER = { kind: 'role', value: 'button', name: 'Pay' };

// ---- 1. 一层嵌入框 ----
test('一层嵌入框：装应答器 → 问路 → 核验 → 在问到的编号里注入运行时并执行动作', async () => {
  const w = makeWorld({ frames: [3], docs: { 0: [{ tag: 'IFRAME', child: 3 }] } });
  const out = await w.run({ tabId: 7, selector: { kind: 'frame', frame: TOP_FRAME, value: INNER }, action: 'click' });
  assert.deepEqual(plain(out), { ok: true, value: { clicked: true } });
  // 调用顺序（顶层网页编号是 0；问路、听回答都在 0 这一层）
  assert.deepEqual(w.seq.map((s) => [s.kind, s.frameId]), [
    ['ensureAttached', undefined],
    ['injectRuntime', 0],
    ['allFrames', undefined],
    ['abFrameProbeResponder', 0],
    ['abFrameProbeResponder', 3],
    ['abAskFrame', 0],
    ['abHearFrame', 0],
    ['abFrameProbeReply', 3],
    ['injectRuntime', 3],
    ['runInPage', 3],
    ['__abWait', 3],
  ]);
  // 参数：问路带描述对象 + 口令 + 800ms；核验用另一个口令
  const ask = w.list('abAskFrame')[0];
  assert.deepEqual(ask.args[0], TOP_FRAME);
  assert.equal(typeof ask.args[1], 'string');
  assert.equal(ask.args[2], 800);
  const reply = w.list('abFrameProbeReply')[0];
  assert.equal(typeof reply.args[0], 'string');
  assert.notEqual(reply.args[0], ask.args[1], '核验口令与问路口令不同');
  const hear = w.list('abHearFrame')[0];
  assert.deepEqual(hear.args[0], TOP_FRAME);
  assert.equal(hear.args[1], reply.args[0]);
  assert.equal(hear.args[2], 800);
  const run = w.list('runInPage')[0];
  assert.equal(run.frameId, 3, '动作在问到的编号里执行');
  assert.deepEqual(run.args, [INNER, 'click', null, 5000]);
});

// ---- 2. 两层嵌套 ----
test('两层嵌套：第一层在顶层问，第二层在第一层里问，最终在第二层里执行', async () => {
  const w = makeWorld({
    frames: [3, 4],
    parents: { 3: 0, 4: 3 },
    docs: { 0: [{ tag: 'IFRAME', child: 3 }], 3: [{ tag: 'IFRAME', child: 4 }] },
  });
  const out = await w.run({
    tabId: 7,
    selector: {
      kind: 'frame', frame: { kind: 'css', value: '#outer' },
      value: { kind: 'frame', frame: { kind: 'css', value: '#inner' }, value: { kind: 'css', value: '#x' } },
    },
    action: 'fill',
    value: '你好',
  });
  assert.deepEqual(plain(out), { ok: true, value: { clicked: true } });
  assert.deepEqual(w.list('abAskFrame').map((s) => s.frameId), [0, 3], '第一层在顶层问、第二层在第一层里问');
  assert.deepEqual(w.list('abFrameProbeReply').map((s) => s.frameId), [3, 4]);
  assert.deepEqual(w.list('abHearFrame').map((s) => s.frameId), [0, 3]);
  const run = w.list('runInPage');
  assert.equal(run.length, 1);
  assert.equal(run[0].frameId, 4, '动作在最里面那层执行');
  assert.deepEqual(run[0].args, [{ kind: 'css', value: '#x' }, 'fill', '你好', 5000]);
});

// ---- 3. 三层（跨站框里再嵌框） ----
test('三层嵌套（跨站框里再嵌框）：每层都问对编号，最终在最里面那层执行', async () => {
  const w = makeWorld({
    frames: [3, 4, 6],
    parents: { 3: 0, 4: 3, 6: 4 },
    docs: {
      0: [{ tag: 'IFRAME', child: 3 }],
      3: [{ tag: 'IFRAME', child: 4 }],
      4: [{ tag: 'IFRAME', child: 6 }],
    },
  });
  const out = await w.run({
    tabId: 7,
    selector: {
      kind: 'frame', frame: { kind: 'css', value: '#a' },
      value: {
        kind: 'frame', frame: { kind: 'css', value: '#b' },
        value: { kind: 'frame', frame: { kind: 'css', value: '#c' }, value: { kind: 'css', value: '#target' } },
      },
    },
    action: 'click',
  });
  assert.deepEqual(plain(out), { ok: true, value: { clicked: true } });
  assert.deepEqual(w.list('abAskFrame').map((s) => s.frameId), [0, 3, 4], '每层都在它的上一层里问');
  assert.deepEqual(w.list('abFrameProbeReply').map((s) => s.frameId), [3, 4, 6]);
  assert.deepEqual(w.list('abHearFrame').map((s) => s.frameId), [0, 3, 4]);
  assert.equal(w.list('runInPage')[0].frameId, 6);
  // 每一轮都先给"全部网页"装应答器
  const responderFrames = w.list('abFrameProbeResponder').map((s) => s.frameId);
  assert.deepEqual(responderFrames, [0, 3, 4, 6, 0, 3, 4, 6, 0, 3, 4, 6]);
});

// ---- 4. 描述对上了普通元素 ----
test('嵌入框描述对上了普通元素（div）→ INVALID_PARAMS，说明里带实际标签名', async () => {
  const w = makeWorld({ frames: [3], docs: { 0: [{ tag: 'DIV' }] } });
  await assert.rejects(
    w.run({ tabId: 7, selector: { kind: 'frame', frame: TOP_FRAME, value: INNER }, action: 'click' }),
    (err) => err.code === ERR.INVALID_PARAMS && /div/i.test(err.message),
  );
  assert.equal(w.list('abAskFrame').length, 1, '不是嵌入框就不该继续问');
  assert.equal(w.list('abFrameProbeReply').length, 0);
});

// ---- 5. 找不到嵌入框元素 ----
test('找不到嵌入框元素 → 重试到超时后 TAB_NOT_FOUND，消息含 no matching element', async () => {
  const w = makeWorld({ frames: [3], docs: { 0: [] } });
  await assert.rejects(
    w.run({ tabId: 7, selector: { kind: 'frame', frame: TOP_FRAME, value: INNER }, action: 'click', timeoutMs: 1 }),
    (err) => err.code === ERR.TAB_NOT_FOUND && /no matching element/.test(err.message),
  );
  assert.ok(w.list('abAskFrame').length >= 1, '至少问过一次路');
});

// ---- 6. 找到元素但没人应答 ----
test('找到了元素但没人应答（扩展没有该页面的主机权限）→ TAB_NOT_FOUND，消息说明够不着', async () => {
  const w = makeWorld({
    frames: [3],
    docs: { 0: [{ tag: 'IFRAME', child: 3 }] },
    brokenInject: [3],
  });
  await assert.rejects(
    w.run({ tabId: 7, selector: { kind: 'frame', frame: TOP_FRAME, value: INNER }, action: 'click', timeoutMs: 1 }),
    (err) => err.code === ERR.TAB_NOT_FOUND && /够不着/.test(err.message),
  );
});

// ---- 7. 谎报编号 ----
test('谎报编号：应答器说了别的网页编号，核验没过 → 不采用，重试到超时报够不着', async () => {
  const lieFor = new Map([[3, 4]]); // 3 号网页谎称自己是 4 号
  const w = makeWorld({
    frames: [3, 4],
    parents: { 3: 0, 4: 0 },
    docs: { 0: [{ tag: 'IFRAME', child: 3 }] },
    lieFor,
  });
  await assert.rejects(
    w.run({ tabId: 7, selector: { kind: 'frame', frame: TOP_FRAME, value: INNER }, action: 'click', timeoutMs: 1 }),
    (err) => err.code === ERR.TAB_NOT_FOUND && /够不着/.test(err.message),
  );
  // 核验确实打到了"谎报的编号"（4），但 4 的回答不是这个嵌入框的窗口 → 不采用
  assert.ok(w.list('abFrameProbeReply').every((s) => s.frameId === 4));
});

// ---- 8. allFrameIds：一定有 0；整批失败只回 [0] ----
test('allFrameIds：结果里一定有顶层网页 0；整批失败时只返回 [0]', async () => {
  const w1 = makeWorld({ frames: [3, 4], docs: { 0: [] } });
  assert.deepEqual(plain(await w1.allFrameIds(7)), [0, 3, 4]);
  const w2 = makeWorld({ frames: [3, 4], docs: { 0: [] }, allFramesFails: true });
  assert.deepEqual(plain(await w2.allFrameIds(7)), [0]);
});

// ---- 9. 旧对法已删除 ----
test('旧对法已删除：不再有 data-ab-frame-mark / DOM.getFrameOwner 反查', () => {
  assert.ok(!bg.includes('data-ab-frame-mark'), '记号属性应已删除');
  assert.ok(!bg.includes('frameOwnerHasMark'), '反查函数应已删除');
  assert.ok(!bg.includes('abMarkFrame'), '打记号函数应已删除');
  assert.ok(!fnSource('findFrameId').includes('getFrameOwner'), 'findFrameId 不再用 DOM 反查');
});

// ---- 10. 顶层网页路径不变 ----
test('顶层网页：不传 timeoutMs → __abWait 表达式 + awaitPromise:true + 5000；timeoutMs:0 → 原 __abRun；allTextContents 总走 __abRun', async () => {
  const w = makeWorld({ docs: { 0: [] } });
  const sel = { kind: 'css', value: '#a' };
  await w.run({ tabId: 7, selector: sel, action: 'click' });
  let evalCall = w.list('cdp').filter((s) => s.method === 'Runtime.evaluate').at(-1);
  assert.match(evalCall.params.expression, /^window\.__abWait\(/, '默认走等元素可操作');
  assert.match(evalCall.params.expression, /,5000\)$/);
  assert.equal(evalCall.params.awaitPromise, true);

  await w.run({ tabId: 7, selector: sel, action: 'click', timeoutMs: 0 });
  evalCall = w.list('cdp').filter((s) => s.method === 'Runtime.evaluate').at(-1);
  assert.match(evalCall.params.expression, /^window\.__abRun\(/, 'timeoutMs:0 = 不等待，走原来的同步路径');
  assert.ok(!('awaitPromise' in evalCall.params), '同步路径不带 awaitPromise');

  await w.run({ tabId: 7, selector: sel, action: 'allTextContents', timeoutMs: 500 });
  evalCall = w.list('cdp').filter((s) => s.method === 'Runtime.evaluate').at(-1);
  assert.match(evalCall.params.expression, /^window\.__abRun\(/, 'allTextContents 不等待');
  assert.ok(!('awaitPromise' in evalCall.params));
  assert.equal(w.list('allFrames').length, 0, '顶层网页不枚举嵌入框');
});

// ---- 11. timeoutMs 校验 ----
test('timeoutMs 负数 / 10001 / 小数 → INVALID_PARAMS（命令不出门）', async () => {
  for (const bad of [-1, 10001, 1.5]) {
    const w = makeWorld({ docs: { 0: [] } });
    await assert.rejects(
      w.run({ tabId: 7, selector: { kind: 'css', value: '#a' }, action: 'click', timeoutMs: bad }),
      (err) => err.code === ERR.INVALID_PARAMS,
      `timeoutMs=${bad} 应被拒`,
    );
    assert.equal(w.list('cdp').length, 0, '非法参数不发命令');
  }
});

// ---- 12. 元素截图 / 上传 遇到 frame ----
test('元素截图、文件上传遇到 frame 描述 → INVALID_PARAMS（暂不支持），一个命令都不发', async () => {
  const w = makeWorld({ docs: { 0: [] } });
  const sel = { kind: 'frame', frame: TOP_FRAME, value: { kind: 'css', value: '#x' } };
  await assert.rejects(w.elementShot({ tabId: 7, selector: sel }), (err) => err.code === ERR.INVALID_PARAMS && /不支持/.test(err.message));
  await assert.rejects(w.setFiles({ tabId: 7, selector: sel, files: ['/a.pdf'] }), (err) => err.code === ERR.INVALID_PARAMS && /不支持/.test(err.message));
  assert.deepEqual(w.seq, [], '校验在发命令之前');
});

// ---- 13. locatorOutcome ----
test('locatorOutcome：补齐顶层 error / errorCode，value 原样保留', () => {
  const w = makeWorld({ docs: { 0: [] } });
  const outcome = w.context.locatorOutcome;
  assert.deepEqual(plain(outcome({ ok: true, value: { clicked: true } })), { ok: true, value: { clicked: true } });
  const noMatch = plain(outcome({ ok: false, value: { __error: 'x' } }));
  assert.equal(noMatch.error, 'x');
  assert.equal(noMatch.errorCode, ERR.TAB_NOT_FOUND);
  assert.deepEqual(noMatch.value, { __error: 'x' }, 'value 保留');
  const timeout = plain(outcome({ ok: false, value: { __error: 'timeout…', __state: 'hidden' } }));
  assert.equal(timeout.errorCode, 'TIMEOUT');
  const bare = plain(outcome({ ok: false }));
  assert.equal(bare.error, 'locator action failed');
  assert.equal(bare.errorCode, ERR.TAB_NOT_FOUND);
});
