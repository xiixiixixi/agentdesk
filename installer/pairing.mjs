// installer/pairing.mjs — 配对文件（口令 / 端口 / 扩展 ID 白名单）的生成、迁移与体检
//
// 为什么要有这个模块（2026-12-04 真机事故，坏到 2026-12-09）：
//   ① 旧 setup 把配对文件只写进安装目录。npm 全局安装时安装目录在 node_modules 里，
//      重装/升级整个被换掉 → 配对文件没了 → 后台对真实浏览器扩展一律回
//      1008 "runtime config missing"，而 ab_status 还假报"1 台浏览器在线"。
//   ② 旧 setup 每跑一次都换新口令。开发机上浏览器扩展从源码目录加载、后台从 npm 那份
//      启动（两份程序），只要在任何一份里重跑 setup，另一份里已加载的扩展立刻对不上。
//
// 现在的规则（setup.mjs 的第 ③④ 步都在这里）：
//   - 四份文件都写：固定位置 ~/.agentdesk/ 的配对 + 端口（重装不丢，后台优先读这里），
//     以及本安装目录里的旧位置两份（浏览器扩展每次重连读的是自己目录里的那一份，必须留）。
//   - 口令不轮换：固定位置已有 → 沿用；只有旧位置有 → 原样迁入；都没有 → 才新生成。
//     沿用意味着已加载的浏览器扩展什么都不用做。
//   - 白名单做并集：从哪一份程序跑 setup，就把那一份的扩展 ID 加进去。于是"扩展在 A 目录、
//     后台在 B 目录"也能连上（在 A、B 各跑一次 setup 即可）。
//
// 纯逻辑：root / home 可注入（测试用临时目录），不碰真实的 ~/.agentdesk。

import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_SERVICE_PORT, HOST_CONFIG_BASENAME, RUNTIME_CONFIG_BASENAME,
  findConfigFile, findServicePort, legacyConfigPath, stableConfigPath,
} from '../shared/config-paths.mjs';

/** 配对文件是否完整可用（与 service/connection.mjs 的 loadRuntimeConfig 判定一致）。 */
export function isValidRuntimeConfig(cfg) {
  return Boolean(cfg && cfg.mode === 'ws' && Array.isArray(cfg.extensionIds) && typeof cfg.token === 'string' && cfg.token);
}

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

const isValidPort = (p) => Number.isInteger(p) && p > 0 && p < 65536;

/** 全部四份配置文件的位置：固定位置两份在前，安装目录里的旧位置两份在后。 */
export function pairingConfigFiles({ root, home } = {}) {
  return [
    stableConfigPath(RUNTIME_CONFIG_BASENAME, { home }),
    stableConfigPath(HOST_CONFIG_BASENAME, { home }),
    legacyConfigPath(RUNTIME_CONFIG_BASENAME, { root }),
    legacyConfigPath(HOST_CONFIG_BASENAME, { root }),
  ];
}

/**
 * 配对方案（纯计算，不落盘）：定口令、定端口、定白名单。
 * @param {{root: string, home: string, extId: string, port?: number|null}} opts
 *   port —— 用户显式指定的端口；不传则按「端口文件 > 已有配对文件里的端口」定。
 * @returns {{port:number|null, portSource:string, token:string, tokenSource:string,
 *            extensionIds:string[], runtimeConfig:object, hostConfig:object, files:string[]}}
 *   tokenSource —— 'stable'（沿用固定位置）| 'legacy'（从安装目录旧位置迁入）| 'new'（新生成）
 *   portSource  —— 'explicit' | 'stable' | 'legacy' | 'runtime' | 'none'
 *   port 为 null（portSource 'none'）= 完全没有可沿用的配置，调用方探一个空闲端口再定。
 */
export function planPairing({ root, home, extId, port = null, now = new Date() } = {}) {
  if (typeof extId !== 'string' || !extId) throw new TypeError('planPairing 需要本安装目录的扩展 ID（extId）');

  // 1. 口令：能用固定位置的就不换，其次把安装目录旧位置的迁过来，都没有才新生成
  const stableRuntimePath = stableConfigPath(RUNTIME_CONFIG_BASENAME, { home });
  const legacyRuntimePath = legacyConfigPath(RUNTIME_CONFIG_BASENAME, { root });
  const stableRuntime = readJson(stableRuntimePath);
  const legacyRuntime = readJson(legacyRuntimePath);
  let tokenSource;
  let base;
  if (isValidRuntimeConfig(stableRuntime)) { tokenSource = 'stable'; base = stableRuntime; }
  else if (isValidRuntimeConfig(legacyRuntime)) { tokenSource = 'legacy'; base = legacyRuntime; }
  else { tokenSource = 'new'; base = null; }
  const token = base ? base.token : randomBytes(24).toString('hex');

  // 2. 端口：显式指定 > 端口文件（固定位置优先）> 已有配对文件里写的端口 > 没有可沿用的
  let portSource;
  if (isValidPort(port)) {
    portSource = 'explicit';
  } else {
    const found = findServicePort({ root, home });
    if (found) { port = found.port; portSource = found.source; }
    else if (base && isValidPort(base.port)) { port = base.port; portSource = 'runtime'; }
    else { port = null; portSource = 'none'; }
  }

  // 3. 白名单：原有保留，再加入本安装目录的扩展 ID
  const known = base && Array.isArray(base.extensionIds) ? base.extensionIds.filter((x) => typeof x === 'string' && x) : [];
  const extensionIds = [...new Set([...known, extId])];

  // 4. 内容（字段与旧 setup 一致；用户自己加过的 auditDisabled 不丢）
  const runtimeConfig = {
    schemaVersion: 1, mode: 'ws', port, token, extensionIds,
    updatedAt: now.toISOString(),
    note: 'setup 生成；浏览器扩展直连 ws://127.0.0.1:<port>，不需要 native messaging 清单',
  };
  const hostBase = readJson(findConfigFile(HOST_CONFIG_BASENAME, { root, home })?.path);
  const hostConfig = {
    schemaVersion: 1, serviceHost: '127.0.0.1', servicePort: port,
    ...(hostBase && hostBase.auditDisabled === true ? { auditDisabled: true } : {}),
  };

  return { port, portSource, token, tokenSource, extensionIds, runtimeConfig, hostConfig, files: pairingConfigFiles({ root, home }) };
}

/**
 * 把配对方案落盘（四份文件）。不传 plan 时先按 opts 现算一份。
 * @param {{plan?: object, dryRun?: boolean, root?: string, home?: string, extId?: string, port?: number|null}} opts
 * @returns {object} 方案（dryRun 时原样返回但一个文件都不写）
 */
export function writePairing({ plan, dryRun = false, ...opts } = {}) {
  const p = plan ?? planPairing(opts);
  if (!isValidPort(p.port)) {
    throw new Error('writePairing：定不了端口（没有端口文件、也没有可沿用的配对文件）——先探一个空闲端口传进来');
  }
  const { runtimeConfig, hostConfig, files } = p;
  if (!dryRun) {
    for (const file of files) mkdirSync(path.dirname(file), { recursive: true });
    // 固定位置的配对文件含口令：只给本人读写
    writeFileSync(files[0], JSON.stringify(runtimeConfig, null, 2) + '\n');
    try { chmodSync(files[0], 0o600); } catch { /* 个别文件系统不支持改权限：不影响功能 */ }
    writeFileSync(files[1], JSON.stringify(hostConfig, null, 2) + '\n');
    writeFileSync(files[2], JSON.stringify(runtimeConfig, null, 2) + '\n');
    writeFileSync(files[3], JSON.stringify(hostConfig, null, 2) + '\n');
  }
  return { ...p, dryRun };
}

/**
 * 体检：后台实际会读哪一份配对文件、是否完整、本目录的扩展 ID 在不在白名单里、端口对不对。
 * @param {{root: string, home: string, extId?: string|null}} opts
 *   extId —— 本安装目录的扩展 ID（给了才做白名单核对）
 * @returns {{runtimeConfig: object|null, hostConfig: object|null, port:number, portSource:string,
 *            problems: {id:string, detail:string}[], notes: {id:string, detail:string}[]}}
 *   problems —— 故障（doctor 标 ✗）；notes —— 不算故障但值得知道的事
 */
export function diagnosePairing({ root, home, extId = null } = {}) {
  const problems = [];
  const notes = [];

  const rt = findConfigFile(RUNTIME_CONFIG_BASENAME, { root, home });
  let runtimeConfig = null;
  if (!rt) {
    problems.push({ id: 'runtime-config-missing', detail: '没有配对文件 → 跑 agentdesk（npm 安装）或 npm run setup（源码）；只想补配对文件可用 --config-only' });
  } else {
    const cfg = readJson(rt.path);
    const ok = isValidRuntimeConfig(cfg) && isValidPort(cfg.port) && cfg.extensionIds.length > 0;
    runtimeConfig = {
      path: rt.path, source: rt.source, ok,
      port: ok ? cfg.port : null,
      extensionIds: Array.isArray(cfg?.extensionIds) ? cfg.extensionIds : [],
    };
    if (!ok) {
      problems.push({ id: 'runtime-config-invalid', detail: `配对文件不完整/损坏：${rt.path} → 重跑 setup 重新生成` });
    } else {
      if (rt.source === 'legacy') {
        notes.push({
          id: 'legacy-only',
          detail: `配对文件只在安装目录里（${rt.path}）→ npm 重装/升级会把它冲掉；重跑 setup（或 setup --config-only）迁移到固定位置 ${stableConfigPath(RUNTIME_CONFIG_BASENAME, { home })}`,
        });
      }
      if (extId && !cfg.extensionIds.includes(extId)) {
        problems.push({
          id: 'ext-id-not-whitelisted',
          detail: `本目录的扩展 ID ${extId} 不在配对文件白名单 [${cfg.extensionIds.join(', ')}] 里 → 从本目录加载的浏览器扩展会被后台拒收（extension id not allowed）。常见原因：浏览器里的扩展和后台来自两份不同的程序目录。→ 在本目录重跑 setup（沿用现有口令，只把 ${extId} 加进白名单）`,
        });
      }
    }
  }

  const found = findServicePort({ root, home });
  const port = found ? found.port : DEFAULT_SERVICE_PORT;
  if (!found && runtimeConfig) {
    problems.push({ id: 'host-config-missing', detail: '有配对文件但没有端口文件 host-config.json → 重跑 setup' });
  }
  if (runtimeConfig?.ok && found && runtimeConfig.port !== found.port) {
    problems.push({ id: 'port-mismatch', detail: `端口不一致（配对文件 ${runtimeConfig.port} vs 端口文件 ${found.port}）→ 重跑 setup` });
  }

  const hc = findConfigFile(HOST_CONFIG_BASENAME, { root, home });
  return {
    runtimeConfig,
    hostConfig: hc ? { path: hc.path, source: hc.source } : null,
    port,
    portSource: found ? found.source : 'default',
    problems,
    notes,
  };
}
