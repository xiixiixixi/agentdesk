// service/api.mjs — Agent API 层（对照规格书 §9 的务实子集，命名保持一致）
//
// createAgentApi(getConnections, {policy}) → { browsers }
//   browsers.list()/get(id)/getDefault()
//   browser.{browserId, family, tabs, user, history, nameSession, capabilities}
//   browser.tabs.content({urls, maxChars})：批量隐形阅读（后台开标签读完即关）
//   tab.{id, goto, back, forward, reload, close, url, title, screenshot, eval,
//        ax, playwright, capabilities, markDeliverable, markHandoff, dev}
//
// 约定：
//   - 命令一律经本层的唯一出口 send() 发出（命令目录见 shared/protocol.mjs COMMANDS）：
//     出站前在同一个地方过策略门——36 个工具和 browser_eval 同源，谁调用都绕不过
//     （见 test/policy-gate.test.mjs）。
//   - page 事件（onPageEvent）更新 tab 缓存 url/title；event==='removed' 判 tab 失效。
//   - onWebmcpTools 通知进全局收件箱；user.getTabContext 有申报工具时附 webmcpHint，
//     并导出 api.webmcpHint(browserId, tabId) 供 MCP 面（ab_new_tab/ab_navigate）引用。
//   - tab 关闭（本地 close 或 removed 事件）后所有方法抛错（code=ERR.TAB_NOT_FOUND）。
//   - "没有浏览器"一律 code=ERR.NO_BROWSER（noBrowserError），不说成标签页不存在。
//   - ERR.LEASE_CONFLICT 转成清晰 Error，.code 保留。
//   - CDP：服务端持 CDP_ALLOWLIST 副本先拒（默认拒绝），再过 policy.confirmCdp 确认门。

import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { ERR, CDP_ALLOWLIST } from '../shared/protocol.mjs';
import { createPlaywright } from './locator.mjs';

// ---- 实时投屏常量（v0.4.0）----
const MAX_SCREENCAST_FRAMES = 20;          // 每 tab 环形缓存的最近帧数（超限丢最旧）
const SCREENCAST_FIRST_FRAME_WAIT_MS = 3000; // lazy start 后等首帧的上限

// ---- zod 入参校验（只校验关键参数，宽松不动业务字段） ----
const zNewTab = z.object({
  url: z.string().min(1).optional(),
  background: z.boolean().optional(),
  windowId: z.number().int().optional(),
}).strict();
const zClaim = z.object({
  providerTabId: z.number().int().optional(),
  tabId: z.number().int().optional(),
  title: z.string().optional(),
  url: z.string().optional(),
}).strict();
const zScreenshot = z.object({ format: z.string().optional(), quality: z.number().optional() }).strict();
const zAxACTION = z.object({
  action: z.enum(['click', 'focus', 'scroll']),
  elementIndex: z.number().int().min(0),
  text: z.string().optional(),
}).strict();

/** 策略判决 → JS Error（needConfirmation 时附带 token/description 供 approve 后重试）。 */
function policyError(verdict) {
  if (verdict.needConfirmation) {
    const e = new Error(`confirmation required: ${verdict.description}`);
    e.code = ERR.POLICY_BLOCKED;
    e.needsConfirmation = true;
    e.token = verdict.token;
    e.description = verdict.description;
    return e;
  }
  const e = new Error(verdict.reason ?? 'blocked by policy');
  e.code = verdict.code ?? 'POLICY_BLOCKED';
  if (e.code === 'POLICY_BLOCKED') e.jsonRpcCode = ERR.POLICY_BLOCKED;
  return e;
}

/** "没有浏览器"的错误：code 固定 NO_BROWSER（mcp 面与 api 层共用；排查提示由工具层补）。 */
export function noBrowserError() {
  const e = new Error('no browser connected');
  e.code = ERR.NO_BROWSER;
  return e;
}

/**
 * 上传前的本机文件校验：必须是绝对路径、真实存在的普通文件（目录不行）。
 * 在服务端先查清楚、指名道姓地报错，不让网页端去猜；返回原路径数组。
 */
function validateUploadFiles(files) {
  if (!Array.isArray(files) || files.length === 0) {
    throw new TypeError('setInputFiles requires a non-empty array of absolute file paths');
  }
  return files.map((f) => {
    if (typeof f !== 'string' || !f) throw new TypeError('file path must be a non-empty string');
    const bad = (message) => Object.assign(new Error(`${message}: ${f}`), { code: ERR.INVALID_PARAMS });
    if (!isAbsolute(f)) throw bad('file path must be absolute');
    let st;
    try { st = statSync(f); } catch { throw bad('file not found'); }
    if (!st.isFile()) throw bad('not a regular file');
    return f;
  });
}

/** 线缆错误是不是"没有浏览器"：新后台回 NO_BROWSER；旧后台借用 -32002 但消息固定以 no browser connected 开头。 */
function isNoBrowserError(err) {
  return err.code === ERR.NO_BROWSER
    || (err.code === ERR.TAB_NOT_FOUND && /^no browser connected/.test(String(err.message)));
}

/**
 * 线缆错误 → 清晰 JS Error（LEASE_CONFLICT / TAB_NOT_FOUND / NO_BROWSER），.code 保留。
 * "没有浏览器"一律规范成 NO_BROWSER，且不加标签页前缀：升级过渡期新前端会连到还在跑的
 * 旧后台（它仍回 -32002 + "no browser connected"），照旧逻辑会被说成"tab 7: …" +
 * TAB_NOT_FOUND，看起来像标签页不存在（v1.1.3 及之前的前端就是这样误导排查的）。
 */
function mapRpcError(err, prefix = '') {
  if (err && err.code === ERR.LEASE_CONFLICT) {
    const e = new Error(`${prefix}tab is owned by another browser session (lease conflict)`);
    e.code = ERR.LEASE_CONFLICT;
    e.data = err.data;
    return e;
  }
  if (err && isNoBrowserError(err)) return noBrowserError();
  if (err && err.code === ERR.TAB_NOT_FOUND && prefix) {
    const e = new Error(`${prefix}${err.message}`);
    e.code = ERR.TAB_NOT_FOUND;
    e.data = err.data;
    return e;
  }
  return err;
}

/** 连接 → 浏览器描述（ab_list_browsers / ab_status 里每个条目的形状）。 */
export function describeBrowser(c) {
  return {
    id: c.instanceId,
    family: c.family,
    name: c.profileName || `${c.family}${c.browserVersion ? ` ${c.browserVersion}` : ''}`,
    ...(c.profileName ? { profileName: c.profileName } : {}),
    type: 'extension',
  };
}

export function createAgentApi(getConnections, { policy = null } = {}) {
  const wrapped = new Map(); // conn -> browser 包装（避免重复订阅 page 事件）

  // ---- WebMCP 推送收件箱（v0.2.1：推送式发现）----
  // 扩展在页面申报的工具增删/换页时上报 onWebmcpTools {tabId, kind, toolNames}（完整快照）。
  // 这里按 `${instanceId}:${tabId}` 保留最近一次清单 + 时间戳；tab_info / 导航 / 开标签
  // 的返回在有条目时附带 `webmcpHint:{toolNames,count}`，模型因此无需先手动 list 就能
  // 看到页面有哪些工具（手动 list 仍是权威路径，见 mcp 面 ab_webmcp）。
  const webmcpInbox = new Map(); // key -> {toolNames:[string], kind, updatedAt}
  const webmcpWatched = new WeakSet(); // 已订阅 onWebmcpTools 的连接

  function webmcpInboxKey(instanceId, tabId) { return `${instanceId}:${tabId}`; }

  /** 连接的 onWebmcpTools 通知 → 收件箱快照更新（幂等，重复订阅由 WeakSet 挡）。 */
  function watchWebmcp(conn) {
    if (!conn || webmcpWatched.has(conn)) return;
    webmcpWatched.add(conn);
    conn.on('webmcp', (p) => {
      if (!p || !Number.isInteger(p.tabId)) return;
      const names = Array.isArray(p.toolNames) ? p.toolNames.filter((n) => typeof n === 'string') : [];
      webmcpInbox.set(webmcpInboxKey(conn.instanceId, p.tabId), {
        toolNames: names, kind: String(p.kind || 'changed'), updatedAt: Date.now(),
      });
    });
  }

  function liveConns() {
    return getConnections().filter((c) => c.instanceId && !c.isClosed);
  }

  /** 触达式订阅：每次读 hint 前把当前活跃连接都挂上监听（连接晚于首次读取时补挂）。 */
  function watchAllWebmcp() {
    for (const c of liveConns()) watchWebmcp(c);
  }

  /**
   * 读取某 tab 的推送式发现提示。
   * @returns {{toolNames:string[], count:number}|null} 无申报（或从未收到通知）时 null。
   */
  function webmcpHint(browserId, tabId) {
    watchAllWebmcp();
    if (!Number.isInteger(tabId)) return null;
    const snap = webmcpInbox.get(webmcpInboxKey(browserId, tabId));
    if (!snap || snap.toolNames.length === 0) return null;
    return { toolNames: [...snap.toolNames], count: snap.toolNames.length };
  }

  /** 写入快照（webmcp.list() 成功后回填，防通知丢失时收件箱仍可感知）。 */
  function recordWebmcpTools(instanceId, tabId, tools) {
    const names = (Array.isArray(tools) ? tools : [])
      .filter((t) => t && typeof t.name === 'string').map((t) => t.name);
    webmcpInbox.set(webmcpInboxKey(instanceId, tabId), {
      toolNames: names, kind: 'changed', updatedAt: Date.now(),
    });
  }

  const browsers = {
    list() {
      return liveConns().map(describeBrowser);
    },
    get(id) {
      const conn = liveConns().find((c) => c.instanceId === id);
      if (!conn) throw new Error(`browser not found: ${id}`);
      return wrapBrowser(conn);
    },
    getDefault() {
      const cs = liveConns();
      if (!cs.length) throw noBrowserError();
      return wrapBrowser(cs[0]);
    },
  };

  function wrapBrowser(conn) {
    if (wrapped.has(conn)) return wrapped.get(conn);
    const state = { sessionId: null, turnId: null, tabCount: 0, pageCache: new Map(), tabs: new Map(), webmcpCache: new Map(), screencastRing: new Map(), screencastCasting: new Set() };
    watchWebmcp(conn); // 工具变化通知进收件箱（webmcpHint 的数据源）

    // page 事件 → tab 缓存 {url,title,removed}
    conn.on('page', (p) => {
      if (p.tabId === undefined) return;
      const c = state.pageCache.get(p.tabId) ?? {};
      if (p.url !== undefined) c.url = p.url;
      if (p.title !== undefined) c.title = p.title;
      if (p.event === 'removed') {
        c.removed = true;
        state.screencastRing.delete(p.tabId); // tab 关闭（扩展侧已自动 stop）：清帧缓存
        state.screencastCasting.delete(p.tabId);
      }
      state.pageCache.set(p.tabId, c);
    });

    // screencast 帧（onScreencastFrame）→ 每 tab 环形缓存最近 MAX_SCREENCAST_FRAMES 帧。
    // 帧数据只进内存缓存（只读），不进审计、不落盘。
    conn.on('screencast', (p) => {
      if (!p || !Number.isInteger(p.tabId) || typeof p.data !== 'string' || !p.data) return;
      const ring = state.screencastRing.get(p.tabId) ?? [];
      ring.push({ ts: Number.isFinite(p.ts) ? p.ts : Date.now(), data: p.data });
      if (ring.length > MAX_SCREENCAST_FRAMES) ring.splice(0, ring.length - MAX_SCREENCAST_FRAMES);
      state.screencastRing.set(p.tabId, ring);
    });

    async function ensureSession() {
      if (state.sessionId) return;
      state.sessionId = randomUUID();
      state.turnId = randomUUID();
      try {
        await send('session_setup', { sessionId: state.sessionId, turnId: state.turnId });
      } catch (err) { throw mapRpcError(err); }
    }

    /**
     * 策略门：命令出站前的唯一检查点（2026-12-09 起）。检查原先散落在各个方法里，
     * tabs.new({ url })、通用命令通道 _cmd、底层调试命令 Page.navigate 都能绕过
     * （10 个入口里 7 个能绕，见 test/policy-gate.test.mjs）；现在只设在这里，谁调用都绕不过。
     * 判决不通过就抛错：网址黑名单 → code=POLICY_BLOCKED；需确认 → needsConfirmation + token，
     * 带 confirmationToken 重试才放行。
     * 已知边界：tab.eval 在网页里执行脚本，脚本自己改地址不受黑名单约束（没有"要去的网址"可查）。
     */
    function gate(method, params, opts = {}) {
      if (!policy) return;
      const p = (params && typeof params === 'object') ? params : {};
      const check = (input) => {
        const v = policy.check(input, opts);
        if (!v.allowed) throw policyError(v);
      };
      const url = typeof p.url === 'string' ? p.url : undefined;
      if (method === 'tab_create') check({ kind: 'tab_create', sessionTabs: state.tabCount });
      // 带"要去的网址"的命令一律过黑名单：显式跳转、新建标签页带网址、底层调试命令里的跳转
      if ((method === 'navigate_tab_url' || method === 'tab_create') && url !== undefined) check({ kind: 'navigate', url });
      if (method === 'tab_cdp_call') {
        if (p.method === 'Page.navigate' && p.params && typeof p.params.url === 'string') {
          check({ kind: 'navigate', url: p.params.url });
        }
        check({ kind: 'cdp', method: p.method });
      }
      if (method === 'webmcp_invoke_tool') {
        // 页面自声明工具：清单没读到时保守按"非只读"处理（要确认）
        const meta = state.webmcpCache.get(p.tabId)?.get(p.name);
        check({
          kind: 'webmcp_invoke', name: p.name,
          description: (meta && meta.description) || '',
          readOnly: !!(meta && meta.readOnly),
        });
      }
      if (method === 'download_open') check({ kind: 'download_open', downloadId: p.downloadId });
      if (method === 'tab_set_files') check({ kind: 'file_upload', files: p.files });
    }

    /**
     * 唯一出站口（哨兵测试守着：本文件里直接调用连接的 cmd，即 conn.cmd，只许出现这一次）。
     * 先过策略门再发；tab_create 成功后计数——数量上限对每条路径都生效。
     */
    async function send(method, params = {}, opts = {}) {
      gate(method, params, opts);
      const r = await conn.cmd(method, params);
      if (method === 'tab_create') state.tabCount += 1;
      return r;
    }

    // ---- tab 句柄 ----
    function createTab(tabId) {
      let closed = false;
      const cache = () => state.pageCache.get(tabId) ?? {};
      const alive = () => {
        if (closed || cache().removed) {
          const e = new Error(`tab ${tabId} is closed`);
          e.code = ERR.TAB_NOT_FOUND;
          throw e;
        }
      };
      const call = async (method, params, opts) => {
        alive();
        try { return await send(method, params, opts); } // 策略门在出口统一把关
        catch (err) { throw mapRpcError(err, `tab ${tabId}: `); }
      };
      async function info() {
        const r = await call('tab_info', { tabId });
        const c = state.pageCache.get(tabId) ?? {};
        if (r.url !== undefined) c.url = r.url;
        if (r.title !== undefined) c.title = r.title;
        state.pageCache.set(tabId, c);
        return r;
      }

      const tab = {
        id: tabId,
        get _closed() { return closed || cache().removed === true; },

        async goto(url) {
          z.string().min(1).parse(url);
          await call('navigate_tab_url', { tabId, url }); // 策略门在出口查黑名单（chrome:// 等被拦）
          const c = state.pageCache.get(tabId) ?? {};
          c.url = url;
          delete c.removed;
          state.pageCache.set(tabId, c);
        },
        back: () => call('navigate_tab_back', { tabId }),
        forward: () => call('navigate_tab_forward', { tabId }),
        reload: () => call('navigate_tab_reload', { tabId }),
        async close() {
          alive();
          try { await send('tab_close', { tabId }); }
          finally { closed = true; }
        },
        async url() { alive(); return cache().url !== undefined ? cache().url : (await info()).url; },
        async title() { alive(); return cache().title !== undefined ? cache().title : (await info()).title; },
        async screenshot(opts = {}) {
          const { format, quality } = zScreenshot.parse(opts);
          const r = await call('tab_screenshot', { tabId, ...(format !== undefined ? { format } : {}), ...(quality !== undefined ? { quality } : {}) });
          // 规格书 §9：screenshot(): Promise<Uint8Array> —— 解码 base64（Buffer 是 Uint8Array 子类）
          return Buffer.from(r.dataBase64, 'base64');
        },
        async eval(expression) {
          z.string().min(1).parse(expression);
          const r = await call('tab_eval', { tabId, expression, returnByValue: true });
          return r.value;
        },
        ax: {
          get: async () => (await call('tab_ax_get_state', { tabId })).ax,
          write: null, // 占位，下面赋值（write = 同 get）
          /**
           * 对无障碍树里的元素执行动作。elementIndex 来自最近一次 ax.get() / ab_ax_state 的输出
           * （扩展按那一刻的 DOM 节点反查；页面变了编号可能失效或指到别的元素——报错就重新取树）。
           * action：'click' 点击｜'focus' 聚焦（可带 text：聚焦后输入）｜'scroll' 滚动到可见。
           */
          async action(action, { elementIndex, text } = {}) {
            const a = zAxACTION.parse({ action, elementIndex, text });
            return call('tab_ax_action', a.text !== undefined
              ? { tabId, action: a.action, elementIndex: a.elementIndex, text: a.text }
              : { tabId, action: a.action, elementIndex: a.elementIndex });
          },
        },
        playwright: createPlaywright(null), // 占位，下面回填 tab 引用
        capabilities: {
          list: () => ['cdp', 'webmcp', 'screencast'],
          get: (id) => {
            if (id !== 'cdp' && id !== 'webmcp' && id !== 'screencast') return null;
            if (id === 'cdp') {
              return {
                async send(method, params = {}, opts = {}) {
                  z.string().min(1).parse(method);
                  if (typeof params !== 'object' || params === null) throw new TypeError('params must be an object');
                  if (!CDP_ALLOWLIST.has(method)) { // 服务端预检：默认拒绝
                    const e = new Error(`CDP method not allowed: ${method}`);
                    e.code = ERR.CDP_DENIED;
                    throw e;
                  }
                  // 确认门在出口统一把关：首次抛 needsConfirmation（带 token），批准后带 opts.confirmationToken 重试放行
                  const r = await call('tab_cdp_call', { tabId, method, params }, { confirmationToken: opts.confirmationToken });
                  return r.result;
                },
                async readEvents({ afterSequence, limit } = {}) {
                  const r = await call('tab_cdp_events', {
                    tabId,
                    ...(afterSequence !== undefined ? { afterSequence } : {}),
                    ...(limit !== undefined ? { limit } : {}),
                  });
                  return { events: r.events ?? [], cursor: r.cursor ?? 0 };
                },
              };
            }
            if (id === 'screencast') {
              // 实时帧流：Page.startScreencast（扩展侧 250ms 节流）→ onScreencastFrame
              // → 本地环形缓存（最近 20 帧）。默认零开销：frames() 首次取帧时 lazy start。
              return {
                /** 开始投屏（通常无需手动调——frames() 已 lazy start）。 */
                async start(opts = {}) {
                  const extra = {};
                  for (const k of ['everyNthFrame', 'quality', 'maxWidth', 'maxHeight']) {
                    if (opts[k] !== undefined) extra[k] = opts[k];
                  }
                  await call('screencast_start', { tabId, ...extra });
                  state.screencastCasting.add(tabId);
                },
                /** 停止投屏并清空该 tab 的帧缓存（幂等；tab 关闭时也会自动清）。 */
                async stop() {
                  state.screencastCasting.delete(tabId);
                  state.screencastRing.delete(tabId);
                  try { await call('screencast_stop', { tabId }); }
                  catch (err) { throw mapRpcError(err, `tab ${tabId}: `); }
                },
                /**
                 * 取最近帧（时间正序，最新在末尾）。无缓存且未投屏时自动 lazy start 并等
                 * 首帧（至多 3s）；sinceTs 只取其之后的帧；limit 取最新的 N 帧（默认 1）。
                 * @returns {Promise<Array<{ts:number, data:string}>>} data 为 jpeg base64。
                 */
                async frames({ limit = 1, sinceTs } = {}) {
                  if (!(state.screencastRing.get(tabId) ?? []).length && !state.screencastCasting.has(tabId)) {
                    await this.start();
                    const deadline = Date.now() + SCREENCAST_FIRST_FRAME_WAIT_MS;
                    while ((state.screencastRing.get(tabId) ?? []).length === 0 && Date.now() < deadline) {
                      await new Promise((r) => setTimeout(r, 50));
                    }
                  }
                  let items = state.screencastRing.get(tabId) ?? [];
                  if (sinceTs !== undefined && Number.isFinite(sinceTs)) {
                    items = items.filter((f) => f.ts > sinceTs);
                  }
                  const lim = Number.isInteger(limit) && limit > 0 ? limit : 1;
                  return items.slice(-lim).map((f) => ({ ...f }));
                },
              };
            }
            // 'webmcp'：页面自声明工具的发现与受控调用（发现只读；调用过策略门）
            return {
              /** 列出页面申报的工具：[{name, description, inputSchema?, readOnly}]。 */
              async list() {
                const r = await call('webmcp_list_tools', { tabId });
                state.webmcpCache.set(tabId, new Map((r.tools ?? []).filter((t) => t && typeof t.name === 'string').map((t) => [t.name, t])));
                recordWebmcpTools(conn.instanceId, tabId, r.tools); // 收件箱回填（防通知丢失）
                return r.tools ?? [];
              },
              /**
               * 调用页面工具。readOnly 工具直通；非 readOnly（含未知工具，保守）过
               * policy 的 webmcp_invoke 确认门——首次抛 needsConfirmation（带 token），
               * approve 后带 opts.confirmationToken 重试放行。
               */
              async invoke(name, args = {}, opts = {}) {
                z.string().min(1).parse(name);
                if (typeof args !== 'object' || args === null || Array.isArray(args)) throw new TypeError('args must be an object');
                if (!state.webmcpCache.get(tabId)?.has(name)) await this.list(); // 缓存缺失（list 未调过）→ 先刷新
                // 确认门在出口统一把关（按缓存里的 readOnly 标注判定；首次抛 needsConfirmation，带 token 重试放行）
                const r = await call('webmcp_invoke_tool', { tabId, name, ...(Object.keys(args).length ? { args } : {}) }, { confirmationToken: opts.confirmationToken });
                return r.result;
              },
            };
          },
        },
        markDeliverable: () => call('tab_mark', { tabId, status: 'deliverable' }),
        markHandoff: () => call('tab_mark', { tabId, status: 'handoff' }),
        dev: { logs: async () => (await call('tab_dev_logs', { tabId })).logs ?? [] },
        _locator: async (method, selector, extra) => call(method, { tabId, selector, ...extra }),
        /** 上传本机文件（Locator.setInputFiles 与 ab_upload_file 共用）：先验证文件，再经统一出口过策略门。 */
        _setFiles: (selector, files, opts) => call('tab_set_files', { tabId, selector, files: validateUploadFiles(files) }, opts),
        _cmd: (method, params) => call(method, params), // 通用命令通道（login_detect 等直发命令；要确认的命令在这里拿不到放行）
      };
      tab.ax.write = tab.ax.get; // write = 同 get（子集约定）
      tab.playwright = createPlaywright(tab);
      return tab;
    }

    function makeTab(tabId, initial = {}) {
      const prior = state.tabs.get(tabId);
      if (prior && !prior._closed) return prior;
      const c = state.pageCache.get(tabId) ?? {};
      if (initial.url !== undefined) c.url = initial.url;
      if (initial.title !== undefined) c.title = initial.title;
      state.pageCache.set(tabId, c);
      const t = createTab(tabId);
      state.tabs.set(tabId, t);
      return t;
    }

    const browser = {
      browserId: conn.instanceId,
      family: conn.family,
      tabs: {
        async new(opts = {}) {
          const p = zNewTab.parse(opts);
          const params = {};
          for (const k of ['url', 'background', 'windowId']) if (p[k] !== undefined) params[k] = p[k];
          gate('tab_create', params); // 策略先于一切（数量上限 + 网址黑名单）：被拦时连会话都不建
          await ensureSession();
          let r;
          try { r = await send('tab_create', params); }
          catch (err) { throw mapRpcError(err, 'tabs.new: '); }
          return makeTab(r.tabId, { url: r.url });
        },
        get(id) {
          if (!Number.isInteger(id)) throw new TypeError('tabs.get(id) requires a tab id number');
          const t = state.tabs.get(id);
          if (t && !t._closed) return t;
          return makeTab(id);
        },
        async list() {
          await ensureSession();
          let r;
          try { r = await send('tab_list_agent_tabs', { sessionId: state.sessionId }); }
          catch (err) { throw mapRpcError(err, 'tabs.list: '); }
          const rows = Array.isArray(r) ? r : (r.tabs ?? []);
          return rows.map((row) => (row && row.tabId !== undefined ? makeTab(row.tabId, row) : row));
        },
        async selected() {
          let r;
          try { r = await send('browser_open_tabs', {}); }
          catch (err) { throw mapRpcError(err, 'tabs.selected: '); }
          const rows = Array.isArray(r) ? r : (r.tabs ?? []);
          const sel = rows.find((row) => row && (row.selected === true || row.active === true) && row.tabId !== undefined);
          return sel ? makeTab(sel.tabId, sel) : null;
        },
        /**
         * 批量隐形阅读：逐个 URL「过策略门 → 后台开临时标签 → 等加载完成 → 读
         * title/body.innerText（截断 maxChars，默认 20000）→ 关标签」。
         * 被策略拦截的 URL 记 {url, blocked:true, reason}；单个 URL 失败不影响其余，
         * 记 {url, error}。返回与入参同序的结果数组。
         */
        async content({ urls, maxChars = 20000 } = {}) {
          if (!Array.isArray(urls) || urls.length === 0
            || !urls.every((u) => typeof u === 'string' && u.length > 0)) {
            throw new TypeError('content() requires a non-empty array of url strings');
          }
          const limit = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : 20000;
          const pages = [];
          for (const url of urls) {
            const v = policy ? policy.check({ kind: 'navigate', url }) : { allowed: true };
            if (!v.allowed) {
              pages.push({ url, blocked: true, reason: v.reason, code: v.code ?? 'POLICY_BLOCKED' });
              continue;
            }
            let t = null;
            try {
              t = await this.new({ background: true }); // 后台临时标签，不抢用户当前屏幕
              await t.goto(url);                         // navigate_tab_url 在扩展侧等加载完成
              const r = await t.eval('({ title: document.title, text: document.body ? document.body.innerText : "" })');
              const title = r && typeof r.title === 'string' ? r.title : '';
              const text = r && typeof r.text === 'string' ? r.text : '';
              pages.push(text.length > limit
                ? { url, title, text: text.slice(0, limit), truncated: true }
                : { url, title, text });
            } catch (err) {
              pages.push({ url, error: String((err && err.message) || err) });
            } finally {
              if (t) { try { await t.close(); } catch { /* 已关闭则忽略 */ } }
            }
          }
          return pages;
        },
      },
      user: {
        async openTabs() {
          const r = await send('browser_open_tabs', {});
          return Array.isArray(r) ? r : (r.tabs ?? []);
        },
        async claimTab(tabInfo = {}) {
          const p = zClaim.parse(tabInfo);
          const providerTabId = p.providerTabId ?? p.tabId;
          if (!Number.isInteger(providerTabId)) throw new TypeError('claimTab requires providerTabId/tabId number');
          await ensureSession();
          const params = { providerTabId };
          if (p.title !== undefined) params.title = p.title;
          if (p.url !== undefined) params.url = p.url;
          let r;
          try { r = await send('tab_claim', params); }
          catch (err) { throw mapRpcError(err, 'claimTab: '); }
          state.tabCount += 1;
          return makeTab(r.tabId, { url: p.url, title: p.title });
        },
        /** 读上下文不认领（tab_info 只读）；有已申报 WebMCP 工具时附 webmcpHint。 */
        async getTabContext(tabInfo = {}) {
          const p = zClaim.parse(tabInfo);
          const tabId = p.tabId ?? p.providerTabId;
          if (!Number.isInteger(tabId)) throw new TypeError('getTabContext requires tabId number');
          watchWebmcp(conn);
          let r;
          try { r = await send('tab_info', { tabId }); }
          catch (err) { throw mapRpcError(err, 'getTabContext: '); }
          const hint = webmcpHint(conn.instanceId, tabId);
          return hint ? { ...r, webmcpHint: hint } : r;
        },
      },
      async history({ limit } = {}) {
        const params = limit !== undefined ? { limit } : {};
        try { return await send('browser_history', params); }
        catch (err) { throw mapRpcError(err, 'history: '); }
      },
      async nameSession(name) {
        z.string().min(1).parse(name);
        await ensureSession();
        try { return await send('name_session', { sessionId: state.sessionId, name }); }
        catch (err) { throw mapRpcError(err, 'nameSession: '); }
      },
      capabilities: {
        list: () => [...conn.capabilities],
        get: (id) => (conn.capabilities.includes(id) ? { id } : null),
      },
      _state: state,
    };
    wrapped.set(conn, browser);
    return browser;
  }

  return { browsers, webmcpHint };
}
