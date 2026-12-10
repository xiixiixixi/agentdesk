// test/locator-runtime.test.mjs — 定位器运行时（扩展注入网页的那段脚本）
//
//   为什么要有这个文件（2026-12-09）：LOCATOR_RUNTIME 是一段被注入网页执行的脚本；
//   仓库里从来没有它的测试，于是服务层的 Locator 写了 nth()/first()/and()/textContent()，
//   网页这一端却没实现——「写了但不生效」上线了很久没人发现。
//
//   测法：从 background.js 源码里取出 `function abLocatorRuntime() { ... }` 的原文，
//   放进一个最小的假网页环境里执行（假 document 只认 '*' 和标签名选择器），
//   再调用 window.__abQuery / __abRun / __abWait 断言。
//   命令层的表达式拼装（locatorRunExpr / locatorCountExpr / locatorWaitExpr）也取原文一起测，
//   保证「服务端发来的命令」和「网页里的脚本」对得上。
//
//   假网页只覆盖这几个函数用到的接口（含任务 A 的"等元素可操作"要用的
//   getComputedStyle / getBoundingClientRect / elementFromPoint 等）；真浏览器里的
//   最终验证另行人工做（见 README 验证记录）。
//   注意：脚本在隔离环境（vm）里运行，它返回的数组/对象属于另一个"世界"，严格比较会判不等；
//   所以断言前先过一遍 plain()（JSON 往返）或用 Array.from 拷到本环境再比。

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const bg = readFileSync(join(ROOT, 'extension', 'background.js'), 'utf8');

/**
 * 取出注入网页的运行时函数原文：`function abLocatorRuntime() {` 到与它配对的顶格 `}`。
 * 任务 A 起它从"模板字符串里的立即执行函数"改成了"顶层函数"（chrome.scripting.executeScript
 * 的 func 参数要的是函数本身），测试必须取函数原文而不是模板字符串。
 */
function locatorRuntime() {
  const start = bg.indexOf('function abLocatorRuntime()');
  assert.ok(start > -1, 'background.js 里找不到 abLocatorRuntime（应为顶层函数）');
  const bodyStart = bg.indexOf('{', start);
  let depth = 0;
  for (let j = bodyStart; j < bg.length; j += 1) {
    if (bg[j] === '{') depth += 1;
    else if (bg[j] === '}') {
      depth -= 1;
      if (depth === 0) return bg.slice(start, j + 1);
    }
  }
  throw new Error('abLocatorRuntime 的花括号没有闭合');
}

/** 取出 background.js 里某个顶层函数的原文（按花括号配对找到函数结尾）。 */
function fnSource(name) {
  const start = bg.indexOf(`function ${name}(`);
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

/**
 * 假元素。opts：
 *   style          计算样式覆盖（display/visibility）
 *   rect           固定矩形 {left,top,width,height}；rectFn 则每次现算（测"位置在变"）
 *   noRects        getClientRects 返回空
 *   isConnected    默认 true
 *   disabled / readOnly / isContentEditable
 *   onClick        点击时执行（可抛异常）
 *   descendants    contains() 认的后代（测"被自己的后代盖住"）
 */
function makeEl(tag, attrs = {}, text = '', opts = {}) {
  const node = {
    tagName: tag.toUpperCase(),
    _attrs: { ...attrs },
    _style: { ...(opts.style || {}) },
    _descendants: [...(opts.descendants || [])],
    textContent: text,
    innerText: text,
    childNodes: [],
    children: [],
    id: attrs.id || '',
    clicked: 0,
    focused: false,
    isConnected: opts.isConnected !== false,
    disabled: opts.disabled === true,
    readOnly: opts.readOnly === true,
    isContentEditable: opts.isContentEditable === true,
    getAttribute: (n) => (Object.hasOwn(node._attrs, n) ? node._attrs[n] : null),
    setAttribute: (n, v) => { node._attrs[n] = String(v); },
    removeAttribute: (n) => { delete node._attrs[n]; },
    hasAttribute: (n) => Object.hasOwn(node._attrs, n),
    closest: () => null,
    click() { if (opts.onClick) return opts.onClick(node); node.clicked += 1; },
    focus() { node.focused = true; },
    scrollIntoView() { /* 假环境不滚动 */ },
    getClientRects: () => (opts.noRects ? [] : (text ? [1] : [])),
    getBoundingClientRect: () => {
      const r = opts.rectFn ? opts.rectFn() : (opts.rect || { left: 0, top: 0, width: 10, height: 10 });
      return { left: r.left, top: r.top, width: r.width, height: r.height };
    },
    offsetParent: {},
    contains(other) { return other === node || node._descendants.includes(other); },
    dispatchEvent() { return true; },
  };
  return node;
}

/**
 * 假网页 + 已注入运行时的环境。
 * 第二参数 opts.hitTest 可指定 document.elementFromPoint 的返回值（null=那里什么都没有）。
 * 返回的 elems 是活数组：测试可以稍后 push 元素，模拟"元素后来才出现"。
 */
function makeWorld(elems, opts = {}) {
  class FakeEvent { constructor(type) { this.type = type; } }
  const live = elems.slice();
  let timers = 0; // __abWait 里 setTimeout 被调用的次数（任务 H：后台标签页不该走第二轮）
  const window = {
    HTMLInputElement: { prototype: {} }, HTMLTextAreaElement: { prototype: {} }, HTMLSelectElement: { prototype: {} },
    getComputedStyle: (el) => ({
      visibility: (el._style && el._style.visibility) || 'visible',
      display: (el._style && el._style.display) || 'block',
    }),
    // 中心点命中测试：默认"那里什么都没有"（没被任何元素盖住）
    __hitTestResult: undefined,
  };
  const document = {
    visibilityState: opts.visibilityState || 'visible',
    querySelectorAll: (sel) => {
      if (sel === '*') return live.slice();
      if (/^[a-z]+$/i.test(sel)) return live.filter((e) => e.tagName === sel.toUpperCase());
      return []; // label[for] 等复杂选择器：本测试用不到
    },
    elementFromPoint: () => {
      if (opts.hitTest !== undefined) return opts.hitTest;
      return window.__hitTestResult !== undefined ? window.__hitTestResult : null;
    },
  };
  const context = vm.createContext({
    window, document,
    MouseEvent: FakeEvent, KeyboardEvent: FakeEvent, Event: FakeEvent, InputEvent: FakeEvent,
    // 运行时每 100ms 检查一次；测试里换成 1ms 才跑得快（Promise 仍是真异步）
    setTimeout: (fn) => { timers += 1; setTimeout(fn, 1); },
  });
  vm.runInContext(`(${locatorRuntime()})();`, context);
  return { window, context, document, elems: live, timers: () => timers };
}

const plain = (v) => JSON.parse(JSON.stringify(v === undefined ? null : v));
const texts = (els) => Array.from(els, (e) => e.textContent);
const li = (text) => makeEl('li', {}, text);
const SEL = { kind: 'css', value: 'li' };

// =====================================================================
// 原有：查询/动作语义（v2 就有；任务 A 改成顶层函数后必须原样保留）
// =====================================================================

test('nth / first：取第几个、取第一个（原先被无视，永远操作第一个）', () => {
  const { window } = makeWorld([li('一'), li('二'), li('三')]);
  assert.deepEqual(texts(window.__abQuery({ kind: 'css', value: 'li', nth: 1 })), ['二']);
  assert.deepEqual(texts(window.__abQuery({ kind: 'css', value: 'li', first: true })), ['一']);
  assert.deepEqual(plain(window.__abQuery({ kind: 'css', value: 'li', nth: 5 })), [], '越界为空，不报错');
  assert.deepEqual(texts(window.__abQuery({ kind: 'css', value: 'li' })), ['一', '二', '三'], '不带 nth/first 原样返回');
});

test('and：两个条件同时满足（原先不认识，永远匹配 0 个）；两边的 nth 各自生效', () => {
  const a = makeEl('button', { 'data-testid': 'x' }, 'A');
  const b = makeEl('div', { 'data-testid': 'x' }, 'B');
  const c = makeEl('button', {}, 'C');
  const d = makeEl('button', { 'data-testid': 'x' }, 'D');
  const { window } = makeWorld([a, b, c, d]);
  const button = { kind: 'role', value: 'button' };
  const testidX = { kind: 'testid', value: 'x' };
  assert.deepEqual(texts(window.__abQuery({ kind: 'and', value: [button, testidX] })), ['A', 'D']);
  assert.deepEqual(texts(window.__abQuery({ kind: 'and', value: [button, testidX], nth: 1 })), ['D'], '组合之后再取第 2 个');
  assert.deepEqual(texts(window.__abQuery({ kind: 'and', value: [{ ...button, nth: 2 }, testidX] })), ['D'], '左边先取第 3 个按钮再求交集');
  assert.deepEqual(plain(window.__abQuery({ kind: 'and', value: [button] })), [], '条件不足两个 → 空，不报错');
});

test('textContent / innerText：返回文字本身（原先返回 {text,value,visible} 对象）', () => {
  const { window } = makeWorld([makeEl('p', {}, ' 登录 ')]);
  const p = { kind: 'css', value: 'p' };
  assert.equal(window.__abRun(p, 'textContent', undefined).value, ' 登录 ');
  assert.equal(window.__abRun(p, 'innerText', undefined).value, ' 登录 ');
  assert.equal(window.__abRun({ kind: 'css', value: 'span' }, 'textContent', undefined).ok, false, '找不到元素 → ok:false');
});

test('allTextContents：返回所有匹配元素的文字数组（原先只读第一个，且返回对象）', () => {
  const { window } = makeWorld([li('一'), li('二'), li('三')]);
  assert.deepEqual(plain(window.__abRun({ kind: 'css', value: 'li' }, 'allTextContents', undefined)), { ok: true, value: ['一', '二', '三'] });
  assert.deepEqual(plain(window.__abRun({ kind: 'css', value: 'li', nth: 2 }, 'allTextContents', undefined)), { ok: true, value: ['三'] });
});

test('带 nth 操作：点的是第 2 个元素，不是第 1 个（命令层拼的表达式 + 网页里的脚本）', () => {
  const items = [li('一'), li('二'), li('三')];
  const { window, context } = makeWorld(items);
  vm.runInContext(`var J = JSON.stringify;\n${fnSource('locatorRunExpr')}\n${fnSource('locatorCountExpr')}`, context);
  const expr = vm.runInContext("locatorRunExpr({ kind: 'css', value: 'li', nth: 1 }, 'click', undefined)", context);
  assert.deepEqual(plain(vm.runInContext(expr, context)), { ok: true, value: { clicked: true } });
  assert.deepEqual(items.map((e) => e.clicked), [0, 1, 0], '只有第 2 个被点到');
  const countExpr = vm.runInContext("locatorCountExpr({ kind: 'css', value: 'li', nth: 5 })", context);
  assert.equal(vm.runInContext(countExpr, context), 0, '越界计数为 0');
});

test('升级：页面里已注入旧版脚本时，新版能覆盖上去（用户不用刷新网页）', () => {
  const { window, context } = makeWorld([li('新')]);
  // 模拟旧版已注入：只有旧标记（true）和一个"永远返回 old"的旧函数
  window.__abReady = true;
  window.__abQuery = () => ['old'];
  vm.runInContext(`(${locatorRuntime()})();`, context);
  assert.deepEqual(texts(window.__abQuery({ kind: 'css', value: 'li' })), ['新'], '旧函数应被新版替换');
  assert.equal(typeof window.__abRun, 'function', '新版函数应已就位');
  // 已是当前版本时重复注入是空操作：之后再换掉的函数不会被"恢复"（守卫直接返回）
  window.__abQuery = () => ['keep'];
  vm.runInContext(`(${locatorRuntime()})();`, context);
  assert.equal(window.__abQuery({})[0], 'keep', '同版本重复注入不动已有函数');
});

test('版本号是 3（行为变了必须递增）；__abRun 仍是同步的', () => {
  const el = li('文字');
  const { window } = makeWorld([el]);
  assert.equal(window.__abReady, 3);
  const r = window.__abRun(SEL, 'textContent', undefined); // 同步：直接拿到对象，不是 Promise
  assert.equal(typeof r.then, 'undefined', '__abRun 不应变成异步');
  assert.equal(r.value, '文字');
});

// =====================================================================
// 任务 A：__abWait —— 等元素可操作（Playwright 的 actionability 子集）
// =====================================================================

test('__abWait click：元素一开始不存在、之后出现 → 等到后点 1 次', async () => {
  const el = makeEl('button', {}, 'Buy');
  const { window, elems } = makeWorld([]);
  setTimeout(() => { elems.push(el); }, 5); // 假 setTimeout 1ms：第 6 次检查左右出现
  const r = await window.__abWait({ kind: 'css', value: 'button' }, 'click', undefined, 500);
  assert.equal(r.ok, true, JSON.stringify(plain(r)));
  assert.equal(el.clicked, 1, '只点 1 次');
});

test('__abWait click：display:none → 超时，__state=hidden，__error 里含 hidden 与毫秒数', async () => {
  const el = makeEl('button', {}, 'X', { style: { display: 'none' } });
  const { window } = makeWorld([el]);
  const r = await window.__abWait({ kind: 'css', value: 'button' }, 'click', undefined, 20);
  assert.equal(r.ok, false);
  assert.equal(r.value.__state, 'hidden');
  assert.match(r.value.__error, /hidden/);
  assert.match(r.value.__error, /20ms/);
  assert.equal(el.clicked, 0);
});

test('__abWait click：按钮被禁用、之后变可用 → 等到可用后点', async () => {
  const el = makeEl('button', {}, 'X', { disabled: true });
  const { window } = makeWorld([el]);
  setTimeout(() => { el.disabled = false; }, 6);
  const r = await window.__abWait({ kind: 'css', value: 'button' }, 'click', undefined, 500);
  assert.equal(r.ok, true, JSON.stringify(plain(r)));
  assert.equal(el.clicked, 1);
});

test('__abWait click：位置在变时不点，位置稳定后才点', async () => {
  // 前两次检查矩形不同（0,0 → 9,0），之后稳定在 (9,0)
  const rects = [[0, 0], [9, 0], [9, 0], [9, 0], [9, 0], [9, 0]];
  let i = 0;
  const el = makeEl('button', {}, 'X', {
    rectFn: () => {
      const [left, top] = rects[Math.min(i, rects.length - 1)];
      i += 1;
      return { left, top, width: 20, height: 10 };
    },
  });
  const { window } = makeWorld([el]);
  const r = await window.__abWait({ kind: 'css', value: 'button' }, 'click', undefined, 500);
  assert.equal(r.ok, true, JSON.stringify(plain(r)));
  assert.ok(el.clicked <= 1, '最多点 1 次');
  assert.ok(i >= 3, '至少要检查 3 轮（第一轮没有上一次可比 → unstable）');
});

test('__abWait click：后台标签页（visibilityState=hidden）不做两轮位置比较，第一轮就点', async () => {
  // 真机实测：后台标签页里网页的定时器最慢 1 秒才醒一次，等第二轮位置量测会白等约 1 秒；
  // 而看不见的页面里动画是停的，位置不会动——所以后台直接当稳定。
  const el = makeEl('button', {}, 'Buy');
  const w = makeWorld([el], { visibilityState: 'hidden' });
  const r = await w.window.__abWait({ kind: 'css', value: 'button' }, 'click', undefined, 5000);
  assert.equal(r.ok, true, JSON.stringify(plain(r)));
  assert.equal(el.clicked, 1);
  assert.equal(w.timers(), 0, '第一轮就成功，一步定时器都不用走');
});

test('__abWait click：看得见时仍要两轮（第一轮没有上一次可比 → unstable）', async () => {
  const el = makeEl('button', {}, 'Buy');
  const w = makeWorld([el], { visibilityState: 'visible' });
  const r = await w.window.__abWait({ kind: 'css', value: 'button' }, 'click', undefined, 5000);
  assert.equal(r.ok, true, JSON.stringify(plain(r)));
  assert.equal(el.clicked, 1);
  assert.ok(w.timers() >= 1, '看得见时必须再查一次（等一次 100ms）才稳定');
});

test('__abWait click：中心点被别的元素盖住 → obscured；盖住它的是自己的后代 → 正常点', async () => {
  const el = makeEl('button', {}, 'X');
  const cover = makeEl('div', {}, 'cover');
  const w1 = makeWorld([el], { hitTest: cover });
  const r1 = await w1.window.__abWait({ kind: 'css', value: 'button' }, 'click', undefined, 20);
  assert.equal(r1.ok, false);
  assert.equal(r1.value.__state, 'obscured');
  assert.match(r1.value.__error, /obscured/);
  assert.equal(el.clicked, 0);

  const child = makeEl('span', {}, 'child');
  const el2 = makeEl('button', {}, 'X', { descendants: [child] });
  const w2 = makeWorld([el2], { hitTest: child });
  const r2 = await w2.window.__abWait({ kind: 'css', value: 'button' }, 'click', undefined, 200);
  assert.equal(r2.ok, true, JSON.stringify(plain(r2)));
  assert.equal(el2.clicked, 1);
});

test('__abWait fill：只读输入框 → readonly；普通 div → not editable', async () => {
  const input = makeEl('input', {}, '', { readOnly: true });
  const { window } = makeWorld([input]);
  const r1 = await window.__abWait({ kind: 'css', value: 'input' }, 'fill', 'x', 20);
  assert.equal(r1.ok, false);
  assert.equal(r1.value.__state, 'readonly');

  const div = makeEl('div', {}, '', { noRects: true, rect: { left: 0, top: 0, width: 10, height: 0 } });
  const { window: w2 } = makeWorld([div]);
  const r2 = await w2.__abWait({ kind: 'css', value: 'div' }, 'fill', 'x', 20);
  assert.equal(r2.ok, false);
  assert.equal(r2.value.__state, 'not editable');
});

test('__abWait textContent：元素后来出现 → 返回文字；press 只要求存在、不要求可见', async () => {
  const el = makeEl('p', {}, '后来出现');
  const { window, elems } = makeWorld([]);
  setTimeout(() => { elems.push(el); }, 5);
  const r1 = await window.__abWait({ kind: 'css', value: 'p' }, 'textContent', undefined, 500);
  assert.equal(r1.ok, true);
  assert.equal(r1.value, '后来出现');

  const hidden = makeEl('button', {}, 'X', { style: { visibility: 'hidden' } });
  const { window: w2 } = makeWorld([hidden]);
  const r2 = await w2.__abWait({ kind: 'css', value: 'button' }, 'press', 'Enter', 200);
  assert.equal(r2.ok, true);
  assert.equal(r2.value.pressed, 'Enter');
});

test('__abWait waitFor：四种 state 各正例/反例；未知 state 立即报错', async () => {
  // attached：存在即达成；不存在则超时（原因 missing）
  const el = makeEl('div', {}, 'x');
  const { window } = makeWorld([el]);
  assert.deepEqual(plain(await window.__abWait({ kind: 'css', value: 'div' }, 'waitFor', 'attached', 50)), { ok: true, value: { state: 'attached' } });
  const rAtt = await window.__abWait({ kind: 'css', value: 'span' }, 'waitFor', 'attached', 20);
  assert.equal(rAtt.ok, false);
  assert.equal(rAtt.value.__state, 'missing');

  // visible：可见即达成；display:none 则超时（原因 hidden）
  assert.deepEqual(plain(await window.__abWait({ kind: 'css', value: 'div' }, 'waitFor', 'visible', 50)), { ok: true, value: { state: 'visible' } });
  const gone = makeEl('div', {}, 'x', { style: { display: 'none' } });
  const { window: w2 } = makeWorld([gone]);
  const rVis = await w2.__abWait({ kind: 'css', value: 'div' }, 'waitFor', 'visible', 20);
  assert.equal(rVis.ok, false);
  assert.equal(rVis.value.__state, 'hidden');

  // hidden：不存在/不可见即达成；一直可见则超时（原因 visible）
  const { window: w3 } = makeWorld([]);
  assert.deepEqual(plain(await w3.__abWait({ kind: 'css', value: 'div' }, 'waitFor', 'hidden', 50)), { ok: true, value: { state: 'hidden' } });
  const rHid = await window.__abWait({ kind: 'css', value: 'div' }, 'waitFor', 'hidden', 20);
  assert.equal(rHid.ok, false);
  assert.equal(rHid.value.__state, 'visible');

  // detached：不存在即达成；一直存在则超时（原因 attached）
  const { window: w4 } = makeWorld([]);
  assert.deepEqual(plain(await w4.__abWait({ kind: 'css', value: 'div' }, 'waitFor', 'detached', 50)), { ok: true, value: { state: 'detached' } });
  const rDet = await window.__abWait({ kind: 'css', value: 'div' }, 'waitFor', 'detached', 20);
  assert.equal(rDet.ok, false);
  assert.equal(rDet.value.__state, 'attached');

  // 未知 state：不等待，直接报错
  const rBad = await window.__abWait({ kind: 'css', value: 'div' }, 'waitFor', 'bogus', 5000);
  assert.equal(rBad.ok, false);
  assert.match(rBad.value.__error, /unknown state/);
  assert.match(rBad.value.__error, /bogus/);
});

test('__abWait：动作抛异常 → ok:false 带 __error，不把异常抛到外面', async () => {
  const el = makeEl('button', {}, 'X', { onClick: () => { throw new Error('boom'); } });
  const { window } = makeWorld([el]);
  const r = await window.__abWait({ kind: 'css', value: 'button' }, 'click', undefined, 200);
  assert.equal(r.ok, false);
  assert.equal(r.value.__error, 'boom');
});

test('locatorWaitExpr：生成 window.__abWait(<sel>,<action>,<value 或 undefined>,<timeoutMs>)', () => {
  const { context } = makeWorld([]);
  vm.runInContext(`var J = JSON.stringify;\n${fnSource('locatorWaitExpr')}`, context);
  const expr = vm.runInContext("locatorWaitExpr({ kind: 'css', value: '#a' }, 'click', undefined, 5000)", context);
  assert.equal(expr, 'window.__abWait({"kind":"css","value":"#a"},"click",undefined,5000)');
  const expr2 = vm.runInContext("locatorWaitExpr({ kind: 'css', value: '#a' }, 'fill', '文字', 0)", context);
  assert.equal(expr2, 'window.__abWait({"kind":"css","value":"#a"},"fill","文字",0)');
});
