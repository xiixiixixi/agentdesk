# agentdesk

一句话：让 AI 代理（agent）**双通道操控你的电脑**——通道一：**你真实的、带登录态的 Chromium 系浏览器**（标签/导航/截图/无障碍树/CDP）；通道二：**整块屏幕**（任何应用的窗口清单 / 界面元素 / 截图 / 点击输入）。通过「浏览器扩展 + 本地服务（直连 WebSocket）+ AgentDesk 独立 App」桥接，以 MCP（Model Context Protocol）工具面暴露给任意 MCP 客户端（ZCode / Cursor 等）。

**纯本地架构**：所有指令只在你机器上的 127.0.0.1 里流动，不出网、无云端组件、无需账号。

## 环境要求

| 项 | 要求 |
|---|---|
| 系统 | **macOS**（已知限制：Windows 分支已实现但未实机验证；Linux 未支持屏幕通道） |
| Node.js | **18+**（`node -v` 能出版本号即可） |
| 浏览器 | Chrome / Edge / Brave / Opera / Vivaldi / Arc（Chromium 系；Safari/Firefox 不支持） |
| AI 客户端 | 任意支持 MCP 的客户端：Codex / Claude Code / Claude Desktop / Cursor / Windsurf / VS Code(Copilot) / DeepSeek Harness 等 |
| 权限 | 首次使用需在系统设置里授予「辅助功能」「屏幕录制」（setup 会自动引导） |

## 架构（五层）

```
┌─ 5 ─ MCP 客户端（任意支持 MCP 的 AI 工具）
│        │ MCP over stdio（JSON-RPC 2.0）           ← service/mcp-entry.mjs（入口）
│        ▼
├─ 4 ─ MCP 工具面  service/mcp.mjs：38 个工具（ab_* 浏览器通道 + browser_eval REPL + cua_* 屏幕通道）
│        ▼
├─ 3 ─ service 命令层  service/api.mjs（Agent API）+ policy.mjs（策略门）
│        + connection.mjs（WS 服务端 / 租约镜像 / 心跳）
│        │ WebSocket ws://127.0.0.1:<port>（JSON-RPC 2.0，见 docs/PROTOCOL.md）
│        ▼
├─ 2 ─ （可选）native host  host/host.mjs —— 旧方案哑中继；默认不用（--native-host 才装）
│
├─ 1 ─ extension  extension/background.js（MV3）—— 租约权威 + chrome.debugger CDP 执行体
│        │ 默认直连 ws://127.0.0.1:<port>（token + Origin 白名单校验，无需浏览器清单）
│        ▼
└─ 用户浏览器（Chrome/Edge/Brave/Opera/Vivaldi/Arc，真实 profile，登录态天然可用）

屏幕通道（cua_*）：service/cua.mjs → ~/.agentdesk/AgentDesk.app（swift/cua-helper.swift
编译的独立后台 App，macOS TCC 权限的持权主体）/ osascript B 层兜底
```

- 命令目录、事件、错误码、CDP 白名单的单一事实来源：`shared/protocol.mjs`。
- 连接方向：扩展直连 service（service 监听 127.0.0.1；默认通道），旧 native 方案下由 host 主动连；断连后租约镜像保留 60s 等重连。扩展侧同一时刻只发起一次连接（启动/安装/闹钟等多入口并发时去重，不留无人管理的第二条连接）；后台关闭时先掐断所有连接（含尚未登记首帧的）再关端口。

## 快速开始（npm 一条命令 + 一次加载扩展）

```bash
# 1. 全局安装（需要 Node 18+；全局路径固定 → 扩展 ID 稳定，升级不失效）
npm install -g @xiixiixixi/agentdesk

# 2. 一条命令全部搞定：算扩展ID → 写直连配置 → 装 AgentDesk.app
#    → 自动写 Codex / Claude Code / Claude Desktop / Cursor / ZCode / DSH 的 MCP 配置
#    → 打开 Chrome 扩展页（目录路径自动进剪贴板）→ 原地等待扩展回连验证
agentdesk          # 即 setup；--no-mcp-config 可跳过自动写客户端配置
```

MCP 配置（无需路径，命令已进 PATH）：

```json
{ "mcpServers": { "agentdesk": { "command": "agentdesk-mcp" } } }
```

### 各客户端接入示例（已装 agentdesk-mcp 的前提下）

`agentdesk` 会**自动检测并写入**这些客户端（写前备份、已存在跳过、`--no-mcp-config` 可关）：

| 客户端 | 配置位置 |
|---|---|
| DeepSeek Harness | `~/.dsh/cordis.patch.yml` |
| Codex | `~/.codex/config.toml` |
| Claude Code | `~/.claude.json` |
| Claude Desktop | `~/Library/Application Support/Claude/claude_desktop_config.json` |
| Cursor | `~/.cursor/mcp.json` |
| ZCode | `~/.zcode/cli/config.json`（`mcp.servers` 键） |
| Windsurf | `~/.codeium/windsurf/mcp_config.json` |
| VS Code（Copilot MCP） | `~/Library/Application Support/Code/User/mcp.json`（`servers` 键） |

### 通用接入（没被上面的列表覆盖时）

MCP 没有“通用配置文件标准”，但**所有客户端都支持 stdio MCP server**，所以有通用写法。
setup 最后会打印下面这段，也可以直接把它发给你的 AI 让它自己写配置：

```json
{ "mcpServers": { "agentdesk": { "command": "agentdesk-mcp" } } }
```

> “请把 agentdesk 加入你的 MCP 配置：stdio，命令 `agentdesk-mcp`（或 `node <安装路径>/service/mcp-entry.mjs`）；配置完重启生效。”

其他命令：`agentdesk-doctor`（体检）、`agentdesk-uninstall`（卸载）、
`agentdesk -- --no-open/--port/--browser arc` 等参数照旧。

> **Chrome 商店上架是可选的**：商店只是一键安装渠道，需要一次性 $5 开发者账号；暂未上架不影响使用——
> 按下面的“开发者模式加载扩展”方式安装即可，功能完全一致。

> **一条命令覆盖了什么**：装助手 App、写直连配置（token/端口）、写本机已安装 AI 客户端的 MCP 配置（Codex/Claude/Cursor/ZCode/Windsurf/VS Code/DSH）、
> 打开扩展页并复制目录路径、等待扩展回连验证。**唯一剩下的手动步骤就是 Chrome 里点一次
> “加载已解压的扩展程序”**（Chrome 不允许程序静默安装扩展，商店上架后才可能省掉）。

<details><summary>从 GitHub 源码安装（替代方式）</summary>

```bash
git clone https://github.com/xiixiixixi/agentdesk.git
cd agentdesk && npm install
npm run setup
```
MCP 配置指向 `node /绝对路径/agentdesk/service/mcp-entry.mjs`。

</details>

辅助程序装在 **`~/.agentdesk/AgentDesk.app`**（隐藏目录；Finder 里按 ⌘⇧G 输入 `~/.agentdesk` 即可看到，
setup 结束时也会自动在 Finder 中显示它）。它只是屏幕操作权限的持权主体，不是日常打开的 App。
配对文件与端口文件也放在这个目录里（见下面「更新到新版」）。

setup 会打印唯一的手动步骤：Chrome 的 `chrome://extensions` → 开发者模式 →
「加载已解压的扩展程序」→ 粘贴剪贴板里的目录路径。验证打钩后，setup 直接给出
可复制的 MCP 客户端配置片段（端口已自动固化，无需传参）。

**没有 Chrome 商店也要怎么给别人装？** 把上面的 `npm install -g @xiixiixixi/agentdesk` + `agentdesk` + 一次
“加载已解压的扩展程序” 三步发给对方即可（扩展目录路径会由 setup 自动复制到剪贴板）。

> 扩展 ID 由扩展目录的绝对路径决定（Chrome 的规则）。**npm 全局安装的路径固定 → 升级版本 ID 不变**；
> 源码安装的目录一旦移动就要重跑 setup 重新加载扩展。

卸载：npm 安装用户 `agentdesk-uninstall` 后再 `npm uninstall -g @xiixiixixi/agentdesk`；
源码用户 `npm run uninstall`。两者都只删本机直连配置（token/端口）、旧版清单残留与 AgentDesk.app，Chrome 内手动移除扩展即彻底干净。

高级参数：`agentdesk -- --no-open`（不自动开 Chrome）/ `--port N` / `--timeout 秒` /
`--browser all|chrome|edge|brave|opera|vivaldi|arc` / `--dry-run` / `--no-mcp-config`（不自动写 AI 客户端配置）/
`--config-only`（只写配对文件就退出：不开浏览器、不等扩展回连、不装助手，后台也不用重启）。
源码用户等价命令：`npm run setup -- …`。

更新到新版：npm 安装用户 `npm update -g @xiixiixixi/agentdesk`；源码用户 `git pull && npm install`。
升级后扩展无需重新加载（ID 不变）。

> **配对文件放在 `~/.agentdesk/`，npm 重装 / 升级不会丢。** 配对文件（口令 + 端口 + 扩展 ID 白名单）
> 和端口文件各留两份：`~/.agentdesk/` 一份（后台优先读这里），安装目录的 `extension/`、`host/` 下
> 一份（浏览器扩展每次重连读的是自己目录里的那一份）。所以升级 npm 那份之后浏览器照常能连，不用重跑 setup。
>
> **从旧版本升上来要补一次**：旧版本把配对文件只放在安装目录里，升级时整个目录被换掉，配对文件就没了
> （症状：浏览器工具全部报 `no browser connected`，而 `ab_status` 曾误报"1 台浏览器在线"）。
> 补法：`agentdesk -- --config-only`（源码：`npm run setup -- --config-only`）—— 只写配对文件就退出，
> 不用关 AI 会话，后台也不用重启，浏览器扩展下一次重连即生效。
>
> 重跑 setup **不会换口令**（已有配对沿用原口令），已加载的扩展不受影响；它是把「跑 setup 的这份程序」
> 的扩展 ID 加进白名单。所以浏览器扩展从 A 目录加载、后台从 B 目录启动时（开发机上源码与 npm 两份并存），
> 在 A、B 各跑一次 `--config-only` 即可两边都连得上；`npm run doctor` 会把这种不一致点出来。

## 多个浏览器：只控一个（受控权互斥）

如果你在多个 Chromium 浏览器（比如 Chrome + Arc）里都装了本扩展，同一时刻只有**一个**浏览器受控：

- 每个扩展弹窗有一个开关「允许 AI 控制本浏览器」，**默认开**；
- 打开某个浏览器的开关 = 把受控权抢到它，另一个浏览器**自动变待机**（开关弹回关闭，提示“待机：chrome 157 受控中”）；
- 点哪个用哪个，**不需要先关掉另一个**；受控浏览器断开后，受控权自动交给还在线的另一个；
- 不想让某个浏览器参与：在它弹窗里把开关关掉（= 断开、不连接）；
- 默认浏览器（不指定 `browserId` 时）永远跟随受控者；
- **想指定操作哪一台**：给 `ab_new_tab` / `ab_open_tabs` / `ab_claim_tab` / `ab_read_urls` 带 `browserId`
  （`ab_list_browsers` 列出的 id），待机的那台也能被指定；后连上来的浏览器同样列得出来、选得到。
  指定的那台中途下线，命令会报 `browser not found`（-32009），**不会**悄悄换到另一台上去做。

> Arc 的标签接口兼容性较差（v1.0.1 加超时兜底后已可用，但仍建议日常只开一个浏览器）。

## 服务生命周期（常问三问）

- **要开机自启吗？** 不用。`npm install` 只是放文件，不启动任何东西。
- **服务什么时候启动？** MCP 客户端发起会话时按配置拉起 `mcp-entry.mjs` 子进程；客户端退出
  （stdin 关闭）或关掉会话，进程随之优雅退出。没有客户端连它，它就不存在。
- **服务停了怎么办？** 不用管：下次 AI 客户端发起会话会自动拉起（这正是“按需进程”的设计）；
  如果服务进程在会话中途退出，正在连它的前端实例会自动**接管端口成为新服务**，扩展 30 秒内自动重连。
- **独立跑过服务又退出了，列表变空？** 服务是按需进程：`npm run doctor` 一条命令看断点；空列表≠报错，先 doctor。
- **服务中途死了怎么办？** 前端模式的进程会自动**接管端口变成新服务**（浏览器扩展自动重连，AI 客户端全程无感）；连续恢复失败才退出待重拉。
- **多个 MCP 客户端同时用？** 支持。第一个实例充当 service 并监听端口；后续实例探测到
  端口已占用后自动切换为「前端模式」连接既有服务，共享同一个浏览器连接（同样可以按 `browserId`
  指定操作哪一台浏览器）；全部客户端退出后最后一个 service 进程退出，不留孤儿进程。
- **升级后指定浏览器，报「后台还是旧版本，不支持指定浏览器」？** 意思是：AI 这边的程序已经是新的，
  但充当后台的那个进程还是升级前启动的旧程序（旧后台会无视指定、照样发给排第一的浏览器，所以新程序
  宁可报错也不发）。这种报错只出现在升级后的过渡期，不影响不指定浏览器的用法。等所有 AI 会话都是
  升级后新开的（没有旧程序还在跑），再把后台进程重启一次就不会再出现 —— 结束后台进程后，连着它的
  AI 进程会自动有一个顶上成为新后台，浏览器扩展自动重连，AI 会话不用关。

## MCP 工具面（38 个 = 23 个浏览器通道 + 15 个屏幕通道）

| 工具 | 作用 |
|---|---|
| `ab_status` / `ab_list_browsers` | **服务体检**（区分"没浏览器"vs"链路断"）/ 列出受控浏览器 |
| `ab_open_tabs` | 列出用户已开的标签页（可选 `browserId` 指定目标，如 Arc） |
| `ab_new_tab` / `ab_tab_info` / `ab_navigate` | 开标签页 / 读信息 / 导航（过策略门） |
| `ab_read_urls` | **批量隐形读页**：后台开临时标签逐个读取标题+正文、读完即关，不干扰用户当前屏幕（1-10 个 URL，被策略拦的记 blocked） |
| `ab_screenshot` / `ab_ax_state` | 截图（PNG；可选 `selector` 做元素级截图）/ 无障碍树文本 |
| `ab_ax_action` | 对无障碍树里的元素执行动作：`click` 点击、`focus` 聚焦（可带 `text` 输入文字）、`scroll` 滚动到可见；`elementIndex` 取自 `ab_ax_state` 的输出。 |
| `ab_upload_file` | 上传文件：把本机文件放进网页的文件选择框（`<input type=file>`）。`filePaths` 必须是真实存在的普通文件的绝对路径；选择框只能选一个文件时不能给多个。 |
| `ab_screencast` | **实时帧**：把标签页当直播看——`frames` 取最新画面（JPEG，首次自动开始投屏，`limit` 最多 5 帧对比变化），看完 `stop` 省资源。等加载/动画/滚动时连续取帧，比反复截图更省更直观 |
| `ab_visibility` / `ab_viewport` | 显示/隐藏浏览器窗口（想"围观"AI 操作时 set(true)）/ 读取、设置、重置视口尺寸 |
| `ab_claim_tab` | 认领一个已开的用户标签页（标题/网址三重匹配，防认错） |
| `ab_cdp` / `ab_download_open` | 原样 CDP（白名单+确认门）/ 打开下载文件（确认门） |
| `ab_confirm` | 批准一次待确认动作（5 分钟一次性令牌） |
| `ab_audit` | **审计流水**：查询 AI 对浏览器的操作留痕（本地 `audit/` 目录；按命令/标签页/时间过滤，回答"我刚才动了什么/这个标签页被做过什么"） |
| `ab_login` | **自动登录**：从本机钥匙串取该站点凭据，自动填用户名/密码/TOTP 并提交（入参只有 `tabId`——凭据不进对话/日志/审计；页面 origin 必须与存储 origin 一致才动笔，提交后跳陌生域会标 `suspicious`） |
| `ab_credentials` | 列出已存凭据的站点清单（只列 origin，零秘密；配合 `npm run credential` 用） |
| `ab_webmcp` | **WebMCP**：发现/调用网页自己申报的结构化工具（`action:list\|invoke`；非只读工具过确认门）。页面申报的工具会**自动提示**：`ab_tab_info`/导航返回的 `webmcpHint` 与运行中的日志推送，无提示再手动 list |
| `browser_eval` | **核心特色**：给 agent 一段代码，内含完整 API 对象 `agent`，一次完成「看页面→操作→验证」循环 |
| `cua_status` / `cua_windows` | **屏幕能力体检**（当前到哪层+授权指引）/ 列出屏幕上的窗口 |
| `cua_ax_tree` | 读任意应用的界面元素清单（AI 找"按钮叫什么"，比看截图猜坐标可靠） |
| `cua_screenshot` | 屏幕/窗口/区域截图（PNG） |
| `cua_click` / `cua_set_value` / `cua_action` | 屏幕级点击（元素优先、坐标兜底；点击处闪现幽魂光标）/ AX 直接写值（不移动鼠标、不抢前台）/ 执行元素次级 AX 动作（Raise/Expand/Show Menu…） |
| `cua_select_text` / `cua_paste` | 在可编辑元素里选中匹配文本 / 剪贴板 + ⌘V 粘贴（完成后恢复原剪贴板） |
| `cua_scroll` / `cua_drag` | 定向滚动（坐标/元素中心/窗口中心；方向或像素增量）/ 定向拖拽（按下→插值拖动→释放） |
| `cua_type` / `cua_key` | 输入文本 / 按键（危险组合键过确认门） |
| `cua_app_focus` / `cua_verify` | 应用切前台 / **物理验证**：返回动作前后两份截图证据，防"声称点了其实没点" |

`tab.playwright` 定位器：支持 css / role / text / label / testid / placeholder 六种定位方式，`nth()`、`first()`、`and()`，读文字 `textContent()` / `innerText()` / `allTextContents()`，上传 `setInputFiles()`（同 `ab_upload_file`，需人工确认）；支持嵌套网页（iframe）里的定位，动作默认带"等元素可操作"（详见下面两小节）。读文字的区别（真浏览器实测）：`textContent()` 是源码里的原文，保留空格；`innerText()` 是页面上显示出来的文字，两头的空格会被浏览器去掉；`allTextContents()` 把所有匹配元素的文字都读出来（数组）。

### 嵌套网页（iframe）定位

`tab.playwright.frameLocator({ kind: 'css', value: '#pay' }).getByRole('button', { name: 'Pay' }).click()`。
可以一层套一层继续 `.frameLocator(...)`；同源框、跨站框、跨站框里再嵌的框都能定位（实测三层）。
`first()` / `nth()` / `and()` 作用在框内最里面那层——`.getByRole('listitem').nth(1)` 是"框里的第 2 个列表项"，不是"第 2 个嵌入框"。
框里数元素、读文字、输入、`waitFor` 都能用；暂不支持的是框里的元素截图和文件上传。

### 自动等待（等元素可操作）

`click` 等到元素看得见、位置稳定、没被禁用、中心点没被别的东西盖住；`hover` 等到看得见、位置稳定、没被盖住；`fill` 等到看得见、可用、可编辑；其它动作（`press`、读文字等）只要求元素存在。
默认最多等 5 秒；每个动作都能传 `{ timeoutMs }`（0～10000 的整数，0 = 不等），例如 `.click({ timeoutMs: 1000 })`。
`waitFor({ state, timeoutMs })` 的 `state` 可取 `visible` / `hidden` / `attached` / `detached`。
等到超时的报错长这样：`timeout waiting for element (5000ms): hidden`，末尾的原因词可能是 `missing` / `detached` / `hidden` / `unstable` / `disabled` / `not editable` / `readonly` / `obscured`。
标签页在后台（看不见）时，网页的定时器会变慢，元素还没就绪时的复查大约每秒一次；元素本来就绪时后台不会多等（不做第二轮位置量测）。

## 屏幕通道（CUA）

浏览器之外，同一服务还提供 `cua_*` 工具族操控**整块屏幕**（任何应用，不限于浏览器）。
设计原则：**分层注入**（元素级 AX 动作优先，坐标兜底）、**AX 优先**（先读无障碍树再谈坐标）、
**物理验证**（动作留"前证据"，`cua_verify` 取"后证据"成对核对）、**能力探测**（逐级降级，如实报告）；
元素级还支持 **AX 写值**与**次级动作**（不移动鼠标、不抢前台）。

### AgentDesk.app：权限挂在独立 App 上（v1.0.0）

`npm run setup` 会自动把 Swift 助手装成 `~/.agentdesk/AgentDesk.app`（`com.agentdesk.cua-helper`，
后台 App、无 Dock 图标、琥珀色品牌图标）。macOS 的辅助功能/屏幕录制权限（TCC）挂在这个 .app 上——
**终端是谁不再重要**：换终端、换 AI 客户端、服务重启都不影响授权；helper 也可独立重启以重读授权。

### 两条权限怎么开（拖一下就好）

首次使用会自动引导：`npm run cua-selftest`（互动，自动打开设置面板并浮出引导卡片）或
`npm run setup`（非交互，同样开面板+浮卡片后即返回）。引导形态（v1.0.0）：

- 系统设置打开到正确面板的同时，屏幕上浮一张 **560×124 琥珀引导卡片**，贴在设置窗口
  正下方并**跟随窗口移动**；
- 卡片左侧的大图标就是拖拽句柄——**按住它拖出的就是 AgentDesk.app 本体**，直接放进
  上方的「辅助功能」「屏幕录制」列表即完成授权（等同点列表下方的 + 号再选 App，少四步）；
- 放手后**自动检测**（轮询权限状态，绝不弹系统对话框打扰）：一生效卡片自动消失、
  helper 自动重启重读授权、终端里自动打钩，无需回车报到。

手动开也在 **系统设置 → 隐私与安全性**：把「AgentDesk」加进/勾选「辅助功能」「屏幕录制」两项。

### 三层能力（逐级探测，优雅降级）

| 层 | 条件 | 窗口清单 | 读元素 | 元素点击 | 坐标点击 | 输入/按键 | 截图 |
|---|---|---|---|---|---|---|---|
| **A**（最强） | AgentDesk.app / host/cua-helper 已编译 + 辅助功能已授权 | ✓ | ✓（快） | ✓（AX 动作，失败自动取元素中心兜底） | ✓（合成激活 + 定向投递；不抢前台、不动真实光标） | ✓（键盘短暂真激活后恢复原前台） | ✓ |
| **B**（零编译兜底） | 无 helper，但辅助功能已授权（osascript + System Events） | ✓ | ✓（较慢） | ✓ | ✗ | ✓（进前台应用） | ✓ |
| **C**（无任何授权） | 辅助功能未授权 | helper 编译过时 ✓（窗口表本身无需授权） | ✗ | ✗ | ✗ | ✗ | ✓（需屏幕录制授权） |
| **幽魂光标**（A 层附属能力） | helper 已编译 | 点击位置闪现琥珀色 AI 专属光标（叠加窗实现） | — | ✓（元素模式取目标窗口中心近似） | ✓（精确坐标） | ✓（30 秒内点击过则在原地提示箭头） | — |

- A 层助手是随包分发的单文件 Swift 源码（`swift/cua-helper.swift`），`npm run setup` 自动用本机
  swiftc 编译并装进 AgentDesk.app（编译产物不入库；无 swiftc 时静默落到 B 层，不算安装失败）。
- **幽魂光标（v0.5.1）**：AI 每次点击会在目标位置短暂闪现琥珀色 AI 光标（与扩展角标同色系，
  点击带一圈扩散涟漪，约 0.7 秒后淡出），输入则原地提示箭头——让你看得见 AI 动手在哪。
  叠加窗实现：**点击穿透、不抢焦点、真鼠标不动、无新系统权限**；叠加失败绝不影响真实动作，
  也不入审计（纯可视化）。`service/policy-defaults.json` 的 `"cuaOverlay": false` 可整体关闭。
- `cua_status` 随时报告 `{tier, axGranted, screenGranted, responsibleProcess, helperApp, permissionGuide, helperCompiled, swiftcAvailable, overlay, capabilities, guidance}`；
  `npm run cua-selftest` 是只读的交互动全清单自检（**不做任何点击**，含一次屏幕中央幽魂光标试闪，安全默认）。

### 安全模型（cua 部分补遗）

- **动作全审计**：每次 `cua_click/set_value/action/select_text/paste/scroll/drag/type/key/app_focus` 本地留痕（`audit/`，与浏览器操作同一本账，
  `ab_audit` 查 `cmd=cua_*`）；输入文本值脱敏记 `[redacted]`，坐标点击记坐标。
- **危险键确认**：默认 `cua_key` 的 `cmd+q`（退程序）/ `cmd+w`（关窗）首次返回待确认 token，
  `ab_confirm` 批准后带 `confirmationToken` 重试才执行；名单可在 `service/policy-defaults.json`
  的 `confirmCuaKeys` 配置，其余按键/点击/输入直行。
- **状态查询永不弹窗**：权限检测一律走不带 prompt 的只读探测（`AXIsProcessTrusted` /
  `CGPreflightScreenCaptureAccess`）；授权手势只属于宿主引导 UI（那张可拖拽卡片），agent/MCP 面
  无法触发系统弹窗。
- **物理验证（防幻觉）**：每个动作执行前自动对目标区域截一张"前证据"；`cua_verify` 再取
  "后证据"成对返回。**声称已点击不算数**——调用方必须核对两份截图确认界面真的变了。

### 已知限制（如实声明）

- 坐标点击：**给 pid 且能定位目标窗口 = 合成激活 + 定向投递**（v1.1.0）——先让目标应用“以为”
  自己在前台（真实前台应用不变），再用带窗口归属的定向鼠标事件点击；同一应用内非 key 窗口
  会先设为应用内 main（只动应用内部窗口序）。**不抢焦点、不移动真实光标**。无 pid 时才回退
  全局注入（会移动真实光标，结果里 `fallback:"global"` 如实标注）；
  给 pid 但点击点没有目标窗口（别的桌面/已最小化）会报 `no-window-at-point`，**不会盲点前台**。
  合成激活会在最后一次动作 5 秒后自动撤销，`cua_app_focus` 切前台前也会先撤销。
- **键盘/粘贴（type/key/paste）**：A 层会短暂把目标应用切到前台、完成后恢复原前台——本机实测后台合成激活无法可靠投递键盘事件（Codex 用私有 `SAIVirtualKeyPress`，公开 API 无等价物）。鼠标点击、AX 写值/次级动作、AX 滚动仍不抢前台。回执里带 `realFocus:true` 时表示真的切过前台。
- **滚动**：优先 AX 滚动条 `AXValue`（标准 AppKit 滚动区，后台可用）；不支持时回退定向滚轮事件，后者在部分 App 可能不生效（事件不带窗口关联）。
- **拖入列表即授权**在个别 macOS 版本上可能仍需手动开开关（系统行为），自检会如实复测并提示。
- **幽魂光标**：点击位置显示琥珀色 AI 光标（叠加窗实现，无新系统权限、点击穿透、不抢焦点、
  真鼠标不动），短暂显示后自动淡出；仅 A 层可用，`cuaOverlay` 可关。元素点击（AX press 无
  坐标语义）取目标窗口中心近似，坐标兜底时会精化到真实落点。
- **常驻控制指示器（PiP）**：动作期间在目标窗口右上角显示「AgentDesk 正在操作 <App>」
  + 目标窗口实时视频（ScreenCaptureKit，约 15fps；失败回退 1s 截图）；非激活面板、点击穿透，
  合成激活结束/6s 无动作自动收起。
- **锁屏/解锁/绕过任何认证类功能永不做**；助手二进制里也没有这类能力。
- B 层（osascript）没有坐标点击与定向投递能力；窗口标题的可见性受系统隐私裁剪影响
  （工具会用无障碍接口尽力回填，回填不到就如实留空）。
- CUA 仅支持 macOS；屏幕坐标按实际显示器像素，多显示器布局由系统坐标自然覆盖。

## 安全模型

- **租约可见**：被 agent 控制的标签页进专属标签组（AgentDesk）+ 橙色 ● 角标；谁借走哪个页面有据可查。
- **审计日志**：AI 的每次浏览器操作本地留痕（`audit/` 目录 JSONL，只记有副作用的命令与人工确认，敏感值脱敏；可用 `ab_audit` 查询，host-config 设 `auditDisabled:true` 或 `CAB_AUDIT=off` 可关闭）。
- **策略门**（`service/policy-defaults.json` 可自定义）：默认拦截 `chrome://settings` 等敏感页；危险动作（打开下载文件、部分 CDP）需人工确认令牌放行；未知动作类型一律拒绝（fail-closed）。
- **需人工确认的动作**：`download_open`（打开下载文件）、`tab_cdp_call` 里 `confirmCdp` 名单内的命令、`webmcp_invoke_tool` 的非只读工具、`file_upload`（把本机文件上传到网页；确认说明里只列文件名，不列目录）、屏幕按键的危险组合（`cua_key`，默认 `cmd+q` / `cmd+w`，见 `confirmCuaKeys`）。

确认令牌只对"批准时的那个动作"有效：换了文件、下载编号或网址，必须重新确认；令牌 5 分钟内有效、只能用一次。

- **CDP 白名单**：`shared/protocol.mjs` 的 `CDP_ALLOWLIST` 之外的调试指令，服务端直接拒绝，到不了浏览器。
- **默认后台**：浏览器窗口默认不抢焦点，按需可见。

### 全自动凭据仓（钥匙串存一次，以后登录全自动）

把常用站点的登录凭据**只存进本机 macOS 钥匙串**一次，之后 AI 就能用 `ab_login` 全自动登录——凭据永远不会进入 AI 的对话内容：

```bash
npm run credential -- set https://github.com   # 交互录入：用户名回显、密码/TOTP 种子静默不回显
npm run credential -- list                     # 只列已存站点，不显示任何秘密
npm run credential -- remove https://github.com
```

- **密码不进模型**：`ab_login` 的入参只有 `tabId`；凭据由本地服务从钥匙串取出、直发浏览器扩展填进真实输入框、用完即弃。任何工具响应、日志、审计记录里都不含凭据明文（审计层对 fill 输入本来就记 `[redacted]`）。TOTP 动态口令由服务端本地生成（`node:crypto` 手写，零新依赖），种子同样不出本机。
- **双锁防钓鱼**：第一锁——页面的 origin 必须与存储 origin 完全一致（仅容忍 `www.` 前缀差异）才会动笔，否则返回设置指引且一个动作不发；第二锁——提交后 3 秒内若跳到**完全不同的域**，结果标 `suspicious:true` 并写审计 `login_suspicious`（不拦截，但如实报告供人工复核）。

### browser_eval 的沙箱边界（诚实声明）

`browser_eval` 在本地 Node 的隔离上下文执行代码，注入 `agent` / `nodeRepl.write` / `console`，
**不注入** `require` 与 `process`；但 await 之后回到正常环境、且 `agent` 本身就能指挥浏览器。
它是**给可信本地客户端的便利工具，不是防恶意代码的保险箱**；超过 30 秒放弃等待但已触发的
浏览器任务无法强制中止。

**code mode（在脚本里直接调工具）**：脚本里可以用 `tools.list()` 列出除 `browser_eval` 以外的全部工具（含说明），`await tools.call(工具名, 参数)` 直接调用任一工具——文字结果已转成对象/文本，图片结果变成 `{ text, images: [{ mimeType, data }] }`；用 `nodeRepl.emitImage({ data, mimeType })` 可以把图片带给模型（一次最多 20 张）。不能在 `browser_eval` 里再调 `browser_eval`，未知工具会抛错。策略门照样生效：被策略拦截时 `tools.call` 返回 `{ blocked: true, reason, code }`（不抛错，与直接调用该工具时的形状一致）；需要人工确认的工具返回 `{ needConfirmation: true, description, token }`（同样不抛错，脚本可据此走 `ab_confirm` 流程）。

### 策略门只有一个出口（2026-12-09）

接口层（`service/api.mjs`）发给浏览器的每条命令都经同一个出口出站，策略检查只设在那里——全部 MCP 工具与 `browser_eval` 用的是同一套接口，谁调用都绕不过。受检查的命令：

| 命令 | 规则 |
|---|---|
| `navigate_tab_url`、`tab_create`（带网址）、`tab_cdp_call` 里的 `Page.navigate` | 网址黑名单（默认 `chrome://settings/*`、`chrome://extensions/*`、`about:*`） |
| `tab_create` | 每个会话最多开 20 个标签页（任何路径发出的都计数） |
| `tab_cdp_call` | `confirmCdp` 名单内的命令需人工确认 |
| `webmcp_invoke_tool` | 网页自己申报的非只读工具需人工确认 |
| `download_open`、`tab_set_files` | 需人工确认 |

已知边界：`tab.eval`（在网页里执行脚本）由脚本自己改地址（`location.href`）、页面上点链接、前进后退，不受网址黑名单约束——黑名单检查的是"要去的网址"，这些跳转没有这个时机；要拦只能由浏览器本身拦。

## 已知限制

- 支持 Chromium 系浏览器：Chrome / Edge / Brave / Opera / Vivaldi / Arc（Windows 侧未实测）。Safari/Firefox 不适用。
- **Arc 兼容性**：Arc 的标签分组接口实测会挂起（v1.0.1 已加 1.5s 超时兜底，未在 Arc 重载验证）；多浏览器同时装着扩展时建议只保留 Chrome 的开关打开。
- 凭据仓**当前仅支持 macOS 钥匙串**（非 macOS 上 `ab_login`/`ab_credentials` 明确报不支持）；登录路上的**图形验证码、设备确认**（推送/短信二次确认）无法全自动，需要人工接手。
- Windows 分支（注册表等）已实现但未在真实 Windows 上测试过。
- 剪贴板写入返回「不支持，请用定位器输入」（诚实报错）；`downloads.open` 需 Chrome 可选权限；嵌套 iframe 内的元素定位已支持（见上面「嵌套网页（iframe）定位」）；仍不支持的是嵌入框里的元素截图和文件上传；`ab_login` 仍只认主文档里的登录表单。
- 扩展 ID 依赖目录绝对路径：源码安装挪目录后需重跑 setup 并重新加载扩展；npm 全局安装不受影响（路径固定）。发布到 Chrome 商店后此限制彻底消失。

## 常见问题（FAQ）

**Q：装完怎么没看到 AgentDesk 这个 App？**
A：它装在 `~/.agentdesk/AgentDesk.app`（隐藏目录，不在 /Applications）；它只是权限持有者，不需要日常打开。
Finder 里按 ⌘⇧G 输入 `~/.agentdesk` 即可看到。

**Q：服务平时不在运行，正常吗？**
A：正常。它是按需进程：AI 客户端发起会话时才由 MCP 客户端拉起；没有会话就不存在。下次用会自动起来，
会话中途挂了也会由前端实例接管端口，扩展 30 秒内自动重连。

**Q：扩展页面有红色“错误”？**
A：多数是服务没启动时 WebSocket 连接被拒的历史日志（`ERR_CONNECTION_REFUSED`）。
服务起来后会自动重连；在 `chrome://extensions` 点“错误 → 清除全部”即可清掉旧记录。
持续报错就跑 `agentdesk-doctor`（仓库里是 `npm run doctor`）。

**Q：端口 7331 被占用？**
A：说明已经有 agentdesk 服务在跑（可能另一个 MCP 客户端会话，或你手动起的服务）。
不需要重复起；`npm run verify` 这类需要独占端口的测试，请先退出正在使用它的客户端会话。

**Q：Chrome 商店搜不到 / 没上架？**
A：暂未上架（需要一次性 $5 开发者账号，可选）。用本文“加载已解压的扩展程序”方式安装即可，功能完全一致；
给别人装就是把 `npm install -g @xiixiixixi/agentdesk` + `agentdesk` + 一次加载扩展发过去。

**Q：怎么确认装好了？**
A：`npm run doctor` 全绿 + 对 AI 说“打开 example.com 截图”能出图，就是好了。

## 测试

### 人工测试（最真实）

装好后对任意 AI 客户端说一句：

- “用 agentdesk 打开 example.com 并截图” → 浏览器通道通
- “帮我读一下 https://httpbin.org/html 的正文” → 批量读页通
- “截一下屏幕上 XX 应用的窗口” → 屏幕通道通
- 看扩展弹窗显示「受控中 / 待机」→ 多浏览器互斥正常

### 命令测试（仓库目录下）

```bash
npm test          # 160+ 个单元测试
npm run selftest  # 全链路自检（真 WS + 伪扩展，无需浏览器）
npm run cua-selftest  # 屏幕通道自检（只读探测 + 试拍，不做任何点击）
npm run doctor    # 本机链路体检：扩展目录/直连配置/端口监听/AgentDesk 与授权，逐项给修复建议
npm run e2e       # 端到端（需 Playwright 的 Chromium for Testing；自动临时直连配置并还原，不碰用户 Chrome；登录用例会短暂写入并清理本机钥匙串测试条目）
npm run verify    # 一键真机验收：起服务等真实浏览器扩展连入（40s），11 项检查（标签/导航/截图/批量阅读/WebMCP/审计/CUA/幽魂试闪）输出记分卡；只动自建标签页
npm run check     # 全部语法检查
```

## 现成配方

`browser_eval` 直接抄的任务级代码（YouTube 字幕导出等）：见 [docs/recipes.md](docs/recipes.md)。

## License

MIT（见 [LICENSE](LICENSE)）。
