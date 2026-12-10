// service/locator.mjs — Playwright 风格定位器（链式、惰性）
//
// 设计：Locator 只持有「selector 描述对象」，动作执行时才把描述对象原样发给扩展
// （locator_count / locator_action，由扩展在页面里求值）。服务端不做 DOM 解析，
// 因此链式调用是零成本的描述变换。
//
// 嵌套网页（frame）：描述对象写作 {kind:'frame', frame:<嵌入框的描述>, value:<框内元素>}，
// 服务端只是从外到内逐层包起来；真正的"编号解析 + 框内执行"在扩展侧
// （chrome.scripting.executeScript，见 extension/background.js 的 findFrameId）。
//
// "等元素可操作"：动作的可选 {timeoutMs} 交给扩展注入网页的 __abWait
// （可见 / 位置稳定 / 可用 / 可编辑 / 中心点没被盖住，每 100ms 复查；0 = 不等待）。
// waitFor 对应 Playwright 的 locator.waitFor(state)；allTextContents 不等待。
//
// 边界（明确不支持，遇到就报错而不是悄悄做错）：
//   - 嵌入框里暂不支持元素截图与文件上传；
//   - 嵌入框还没加载完、或扩展没有该页面的主机权限时，会报"够不着它里面的网页"；
//   - 也不支持 hasText/has 等过滤伪方法。
// 任意层数的嵌套网页都能定位（含跨站框和标注了禁止运行脚本的 sandbox 框，已真机实测；
// 扩展侧"问路握手"，见 extension/background.js 的 findFrameId）。

/** 六种"按什么找"的构造（Locator 与 FrameLocator 共用这一份，不重复写两遍）。 */
const BY = {
  css: (sel) => ({ kind: 'css', value: sel }),
  role: (role, { name } = {}) => ({ kind: 'role', value: role, ...(name !== undefined ? { name } : {}) }),
  text: (text, { exact } = {}) => ({ kind: 'text', value: text, ...(exact !== undefined ? { exact } : {}) }),
  label: (label) => ({ kind: 'label', value: label }),
  testid: (id) => ({ kind: 'testid', value: id }),
  placeholder: (t) => ({ kind: 'placeholder', value: t }),
};

/** 描述对象是不是 frame 包裹（{kind:'frame', frame, value}）。 */
function isFrameDesc(sel) {
  return !!(sel && typeof sel === 'object' && sel.kind === 'frame');
}

/**
 * 把收窄补丁（first/nth）作用到最里面那层。
 * 为什么：`frameLocator(F).getByRole('listitem').nth(1)` 里的 nth 属于"框里的第 2 个
 * listitem"；如果打在描述对象顶层（frame 那层），就会变成"第 2 个嵌入框"——AI 很自然
 * 会这么写，会点错东西。多层 frame 递归到最里层。
 */
function patchInnermost(sel, patch) {
  if (!isFrameDesc(sel)) {
    const next = { ...sel, ...patch };
    for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k];
    return next;
  }
  return { ...sel, value: patchInnermost(sel.value, patch) };
}

const WAIT_STATES = new Set(['attached', 'visible', 'hidden', 'detached']);

/** 动作选项里的 timeoutMs → 命令字段：不传就不带（扩展用默认 5000）；传了必须是 0..10000 的整数。 */
function timeoutExtra(opts) {
  if (!opts || opts.timeoutMs === undefined) return {};
  const t = opts.timeoutMs;
  if (!Number.isInteger(t) || t < 0 || t > 10000) {
    throw new TypeError('timeoutMs must be an integer between 0 and 10000');
  }
  return { timeoutMs: t };
}

/** 描述对象里（任意一层，含 and 的两边）是否有 frame。 */
function hasFrame(selector) {
  const stack = [selector];
  while (stack.length) {
    const s = stack.pop();
    if (!s || typeof s !== 'object') continue;
    if (s.kind === 'frame') return true;
    if (s.kind === 'and' && Array.isArray(s.value)) stack.push(...s.value);
  }
  return false;
}

/** 定位器句柄。所有动作走 tab._locator() 下发命令。 */
export class Locator {
  constructor(tab, selector) {
    this.tab = tab;
    this.selector = selector;
  }

  /** 克隆描述对象并清理 undefined 键（保证 JSON 序列化稳定）；frame 包裹时收窄落在最里层。 */
  _with(patch) {
    return new Locator(this.tab, patchInnermost(this.selector, patch));
  }

  first() { return this._with({ first: true, nth: undefined }); }

  nth(i) {
    if (!Number.isInteger(i) || i < 0) throw new TypeError('nth() requires a non-negative integer');
    return this._with({ nth: i, first: undefined });
  }

  /**
   * 交集定位（对应 Playwright locator.and）。
   * frame 包裹时交集落在框内（value 里）；另一边也是 frame 包裹 → 不同框里的元素
   * 没法取交集，直接报错（否则会拼出一个谁都不认识的描述对象、静默匹配不到）。
   */
  and(locator) {
    if (!(locator instanceof Locator)) throw new TypeError('and() expects a Locator');
    if (isFrameDesc(locator.selector)) {
      throw new TypeError('and(): 不能对不同嵌入框里的元素取交集');
    }
    if (isFrameDesc(this.selector)) {
      return new Locator(this.tab, {
        ...this.selector,
        value: { kind: 'and', value: [this.selector.value, locator.selector] },
      });
    }
    return new Locator(this.tab, { kind: 'and', value: [this.selector, locator.selector] });
  }

  async count() {
    const r = await this.tab._locator('locator_count', this.selector);
    return typeof r?.count === 'number' ? r.count : 0;
  }

  // 动作的可选 opts：{timeoutMs}（0 = 不等待；缺省由扩展用 5000）
  async click(opts) { return this._action('click', undefined, opts); }
  async hover(opts) { return this._action('hover', undefined, opts); }
  async fill(value, opts) { return this._action('fill', String(value), opts); }
  async press(key, opts) { return this._action('press', String(key), opts); }
  async textContent(opts) { return this._action('textContent', undefined, opts); } // 元素的全部文字（含隐藏部分）→ string|null
  async innerText(opts) { return this._action('innerText', undefined, opts); }     // 渲染后的文字 → string|null
  async allTextContents() { return this._action('allTextContents'); }              // 所有匹配元素的文字 → string[]（不等待）

  /** 等元素达到某个状态（attached / visible / hidden / detached），对应 Playwright locator.waitFor。 */
  async waitFor({ state = 'visible', timeoutMs } = {}) {
    if (!WAIT_STATES.has(state)) {
      throw new TypeError('waitFor: state must be one of attached/visible/hidden/detached');
    }
    return this._action('waitFor', state, { timeoutMs });
  }

  /**
   * 把本机文件放进 <input type=file>（上传）。files 为绝对路径数组；多选框才接受多个。
   * 本机文件交给网页 = 数据外发：默认策略要求人工确认——首次抛 needsConfirmation（带 token），
   * 批准后带 opts.confirmationToken 重试才发出。
   */
  async setInputFiles(files, opts = {}) {
    if (hasFrame(this.selector)) throw new TypeError('嵌套网页（frame）里暂不支持文件上传');
    return this.tab._setFiles(this.selector, files, opts);
  }

  /** 元素级截图（PNG Buffer）：扩展侧 scrollIntoView 后按元素矩形 clip 截取。 */
  async screenshot() {
    if (hasFrame(this.selector)) throw new TypeError('嵌套网页（frame）里暂不支持元素截图');
    const r = await this.tab._locator('element_screenshot', this.selector);
    if (!r || typeof r.dataBase64 !== 'string') {
      throw new Error('element_screenshot: no image data');
    }
    return Buffer.from(r.dataBase64, 'base64');
  }

  async _action(action, value, opts) {
    const params = { action, ...timeoutExtra(opts) };
    if (value !== undefined) params.value = value;
    const r = await this.tab._locator('locator_action', this.selector, params);
    if (r && r.ok === false) {
      // 失败原因依次取：扩展给的顶层 error → 网页给的 value.__error → 兜底
      const v = (r.value && typeof r.value === 'object') ? r.value : {};
      const msg = (typeof r.error === 'string' && r.error)
        ? r.error
        : (typeof v.__error === 'string' && v.__error)
          ? v.__error
          : `locator ${action} failed`;
      const e = new Error(msg);
      if (r.errorCode !== undefined && r.errorCode !== null) e.code = r.errorCode;
      throw e;
    }
    return r ? r.value : undefined;
  }
}

/**
 * 嵌套网页句柄（对应 Playwright 的 frameLocator）：从外到内记住每一层嵌入框的描述，
 * 最后 locator()/css()/getBy* 把整条链包成一个 {kind:'frame', frame, value} 描述对象。
 */
export class FrameLocator {
  constructor(tab, frames) {
    this.tab = tab;
    this.frames = frames; // 描述对象数组：从最外层到最内层
  }

  /** 再套一层（框里还有框）。 */
  frameLocator(selector) {
    return new FrameLocator(this.tab, [...this.frames, selector]);
  }

  /** 框内元素 → Locator（描述对象从外到内逐层包起来）。 */
  locator(selector) {
    let desc = selector;
    for (let i = this.frames.length - 1; i >= 0; i -= 1) {
      desc = { kind: 'frame', frame: this.frames[i], value: desc };
    }
    return new Locator(this.tab, desc);
  }

  css(sel) { return this.locator(BY.css(sel)); }
  getByRole(role, opts = {}) { return this.locator(BY.role(role, opts)); }
  getByText(text, opts = {}) { return this.locator(BY.text(text, opts)); }
  getByLabel(label) { return this.locator(BY.label(label)); }
  getByTestId(id) { return this.locator(BY.testid(id)); }
  getByPlaceholder(t) { return this.locator(BY.placeholder(t)); }
}

/** tab.playwright 工厂集（绑定在某个 tab 句柄上）。 */
export function createPlaywright(tab) {
  const L = (selector) => new Locator(tab, selector);
  return {
    css: (sel) => L(BY.css(sel)),
    getByRole: (role, opts = {}) => L(BY.role(role, opts)),
    getByText: (text, opts = {}) => L(BY.text(text, opts)),
    getByLabel: (label) => L(BY.label(label)),
    getByTestId: (id) => L(BY.testid(id)),
    getByPlaceholder: (t) => L(BY.placeholder(t)),
    frameLocator: (sel) => new FrameLocator(tab, [sel]),
  };
}
