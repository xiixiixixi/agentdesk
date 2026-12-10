// shared/config-paths.mjs — 本机配置文件（配对 runtime-config / 端口 host-config）的位置
//
// 为什么要有这个模块（2026-12-04 真机事故）：
//   v1.1.3 及之前，setup 把两份配置都写进安装目录（extension/runtime-config.json 与
//   host/host-config.json），后台也只读自己目录里的那一份。npm 全局安装时安装目录在
//   node_modules 里，每次 install / update 整个目录被换掉 → 配对文件被冲掉 → 后台对
//   所有浏览器扩展回 1008 "runtime config missing"，直到重跑 setup 为止。
//
//   现在多一层「用户级固定位置」~/.agentdesk/（重装不丢）。
//   安装目录里的旧位置继续认（向后兼容：老用户不重跑 setup 也照常工作）。
//
// 查找顺序（从高到低）：固定位置 → 旧位置。
//   ~/.agentdesk/<文件> → <安装目录>/extension/runtime-config.json（配对）
//                      → <安装目录>/host/host-config.json（端口）
//   两份配置的内容与字段不变，只是多了一个更稳的存放处。
//
// 写入方：setup（installer/pairing.mjs）两处都写；读取方：后台 / 入口 / 体检 / 卸载
// 都经由这里解析，位置规则只在这一处定义。home / root 可注入（测试用临时目录），
// 不碰真实的 ~/.agentdesk。

import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

export const AGENTDESK_HOME_DIRNAME = '.agentdesk';
export const RUNTIME_CONFIG_BASENAME = 'runtime-config.json';
export const HOST_CONFIG_BASENAME = 'host-config.json';
export const DEFAULT_SERVICE_PORT = 7331;

/** 本模块所在包的根目录（shared/ 的上一级）。 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * ~/.agentdesk（屏幕操作助手 AgentDesk.app 与配置文件共同的家）。
 * 两种改位置的方式，含义不同：
 *   - 入参 home：**用户主目录**（与 os.homedir() 同义，结果是其下的 .agentdesk/）；
 *     setup --home、测试注入都用这种。
 *   - 环境变量 AGENTDESK_HOME：**直接就是「~/.agentdesk 这个目录」本身**（把 ~/.agentdesk
 *     整个换到别处；给子进程/隔离环境用）。
 */
export function agentdeskHome(home) {
  if (home) return path.join(home, AGENTDESK_HOME_DIRNAME);
  const env = process.env.AGENTDESK_HOME;
  return env ? path.resolve(env) : path.join(os.homedir(), AGENTDESK_HOME_DIRNAME);
}

/** 固定位置：~/.agentdesk/<文件名>。 */
export function stableConfigPath(basename, { home } = {}) {
  return path.join(agentdeskHome(home), basename);
}

/** 旧位置（安装目录内）：配对文件在 extension/，端口文件在 host/。 */
export function legacyConfigPath(basename, { root = ROOT } = {}) {
  return basename === RUNTIME_CONFIG_BASENAME
    ? path.join(root, 'extension', basename)
    : path.join(root, 'host', basename);
}

/**
 * 按优先级找出第一份存在的配置文件。
 * @returns {{path: string, source: 'stable'|'legacy'}|null} null = 两处都没有。
 */
export function findConfigFile(basename, { root = ROOT, home } = {}) {
  const stable = stableConfigPath(basename, { home });
  if (existsSync(stable)) return { path: stable, source: 'stable' };
  const legacy = legacyConfigPath(basename, { root });
  if (existsSync(legacy)) return { path: legacy, source: 'legacy' };
  return null;
}

/** host-config.json 里的端口；文件缺失/损坏/字段非法 → null。 */
function readServicePort(file) {
  try {
    const cfg = JSON.parse(readFileSync(file, 'utf8'));
    const p = cfg && cfg.servicePort;
    return Number.isInteger(p) && p > 0 && p < 65536 ? p : null;
  } catch { return null; }
}

/**
 * host-config.json 里的端口：返回 {port, source}（source 是 'stable' 或 'legacy'）。
 * 固定位置优先；前一份损坏则当没有，继续往下找。两处都没有可用的端口文件 → null。
 */
export function findServicePort({ root = ROOT, home } = {}) {
  const stable = stableConfigPath(HOST_CONFIG_BASENAME, { home });
  const legacy = legacyConfigPath(HOST_CONFIG_BASENAME, { root });
  for (const [file, source] of [[stable, 'stable'], [legacy, 'legacy']]) {
    if (!existsSync(file)) continue;
    const port = readServicePort(file);
    if (port !== null) return { port, source };
  }
  return null;
}

/**
 * 后台监听端口：显式指定 > host-config.json（固定位置优先，其次旧位置）> 默认 7331。
 * mcp-entry.mjs / service.mjs / verify.mjs 共用这一处规则。
 */
export function resolveServicePort(override, opts) {
  if (Number.isInteger(override)) return override;
  return findServicePort(opts)?.port ?? DEFAULT_SERVICE_PORT;
}
