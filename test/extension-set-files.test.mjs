// test/extension-set-files.test.mjs — 扩展端「文件上传」命令（cmdTabSetFiles）
//
//   为什么要有这个文件（2026-12-09）：上传靠扩展连发几条底层调试命令完成：
//     找到文件选择框 → 确认它真是 <input type=file> → 设置文件 → 释放临时引用。
//   这几步的顺序、参数、出错分支在网页里没法用仓库现有测试覆盖（扩展单文件不能 import）。
//   测法：从 background.js 取出这个函数的原文，放进一个假的调试通道里执行
//   （假通道只记录"发了什么命令"、按方法名回预设结果），断言调用顺序和各分支。
//   真浏览器里的最终效果另行人工验证（见 README 验证记录）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';
import { ERR } from '../shared/protocol.mjs';

const bg = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'extension', 'background.js'), 'utf8');

/** 取出顶层函数 cmdTabSetFiles 的原文（顶层函数的结尾是顶格的右花括号）。 */
function handlerSource() {
  const start = bg.indexOf('async function cmdTabSetFiles(');
  assert.ok(start > -1, 'background.js 里找不到 cmdTabSetFiles');
  const end = bg.indexOf('\n}\n', start);
  assert.ok(end > -1, '找不到 cmdTabSetFiles 的结尾');
  return bg.slice(start, end + 2);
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

/** 假的调试通道：记录每次调用，按方法名返回预设结果（函数则按参数现算）。 */
function makeWorld(cdpResults = {}) {
  const calls = [];
  const context = vm.createContext({
    J: JSON.stringify,
    ERR,
    abErr: (code, message) => Object.assign(new Error(message), { code }),
    ensureAttached: async () => {},
    ensureLocatorRuntime: async () => {},
    cdpSend: async (tabId, method, params) => {
      calls.push({ tabId, method, params });
      const r = cdpResults[method];
      if (r instanceof Error) throw r;
      if (r === undefined) return {};
      return typeof r === 'function' ? r(params) : r;
    },
  });
  // cmdTabSetFiles 现在开头会调 assertNotFrameSelector（嵌入框里暂不支持上传），
  // 所以把这个顶层函数的原文也一起放进测试上下文（用真函数，不用替身）。
  vm.runInContext(`${fnSource('assertNotFrameSelector')}\n${handlerSource()}\nglobalThis.run = cmdTabSetFiles;`, context);
  return { calls, run: (p) => context.run(p) };
}

const plain = (v) => JSON.parse(JSON.stringify(v)); // 函数在隔离环境里造的对象属于另一个"世界"，严格比较前先拷到本环境
const SEL = { kind: 'css', value: 'input[type=file]' };
const FOUND = { result: { objectId: 'obj-1' } };
const NOT_FOUND = { result: { value: null } };
const fileInput = (multiple) => ({ result: { value: { file: true, multiple } } });
const NOT_FILE_INPUT = { result: { value: { file: false, multiple: false } } };
const methods = (calls) => calls.map((c) => c.method);

test('正常上传：找到元素 → 确认是文件选择框 → 设置文件 → 释放引用', async () => {
  const w = makeWorld({ 'Runtime.evaluate': FOUND, 'Runtime.callFunctionOn': fileInput(true) });
  assert.deepEqual(plain(await w.run({ tabId: 7, selector: SEL, files: ['/a.pdf', '/b.png'] })), { ok: true, files: 2 });
  assert.deepEqual(methods(w.calls), ['Runtime.evaluate', 'Runtime.callFunctionOn', 'DOM.setFileInputFiles', 'Runtime.releaseObject']);
  assert.ok(w.calls.every((c) => c.tabId === 7), '每条命令都发给同一个标签页');
  assert.ok(w.calls[0].params.expression.includes('input[type=file]'), '按定位器描述找元素');
  assert.equal(w.calls[0].params.returnByValue, false, '要的是元素引用（objectId），不是值');
  assert.deepEqual(plain(w.calls[2].params), { objectId: 'obj-1', files: ['/a.pdf', '/b.png'] });
  assert.deepEqual(plain(w.calls[3].params), { objectId: 'obj-1' });
});

test('单选框给多个文件 → INVALID_PARAMS，不设置文件，临时引用照样释放', async () => {
  const w = makeWorld({ 'Runtime.evaluate': FOUND, 'Runtime.callFunctionOn': fileInput(false) });
  await assert.rejects(w.run({ tabId: 7, selector: SEL, files: ['/a.pdf', '/b.png'] }), (err) => err.code === ERR.INVALID_PARAMS && /single file/.test(err.message));
  assert.ok(!methods(w.calls).includes('DOM.setFileInputFiles'), '不应设置文件');
  assert.equal(methods(w.calls).at(-1), 'Runtime.releaseObject');
});

test('目标不是文件选择框（比如普通输入框）→ INVALID_PARAMS', async () => {
  const w = makeWorld({ 'Runtime.evaluate': FOUND, 'Runtime.callFunctionOn': NOT_FILE_INPUT });
  await assert.rejects(w.run({ tabId: 7, selector: SEL, files: ['/a.pdf'] }), (err) => err.code === ERR.INVALID_PARAMS && /input type=file/.test(err.message));
  assert.ok(!methods(w.calls).includes('DOM.setFileInputFiles'));
});

test('找不到元素 → TAB_NOT_FOUND（与定位器一致），之后不再发命令', async () => {
  const w = makeWorld({ 'Runtime.evaluate': NOT_FOUND });
  await assert.rejects(w.run({ tabId: 7, selector: SEL, files: ['/a.pdf'] }), (err) => err.code === ERR.TAB_NOT_FOUND);
  assert.deepEqual(methods(w.calls), ['Runtime.evaluate']);
});

test('设置文件那一步失败 → 错误原样抛出，临时引用仍被释放', async () => {
  const boom = new Error('CDP DOM.setFileInputFiles failed: boom');
  const w = makeWorld({ 'Runtime.evaluate': FOUND, 'Runtime.callFunctionOn': fileInput(true), 'DOM.setFileInputFiles': boom });
  await assert.rejects(w.run({ tabId: 7, selector: SEL, files: ['/a.pdf'] }), /boom/);
  assert.equal(methods(w.calls).at(-1), 'Runtime.releaseObject');
});
