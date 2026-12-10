// test/temp-repo.mjs — 测试辅助：把程序复制到临时目录里跑（不是测试文件，不被 node --test 执行）
//
// 为什么需要：setup / doctor / uninstall 这类脚本一运行就往「自己所在的目录」和用户目录里
// 读写，直接在真实仓库里跑会动到真实的 extension/runtime-config.json —— 真实浏览器扩展正靠
// 它连后台。所以先把程序复制到临时目录，配置目录也指到临时位置。
//
//   copyRepo()            复制 setup.mjs / doctor.mjs / uninstall.mjs 及其依赖代码（不带任何
//                         真实配置文件）；node_modules 用链接指向真实仓库的。
//   tmpHome()             一个空的临时用户目录。
//   runScript(repo, home, file, args)  在副本里跑一个脚本，收集输出。

import { spawn } from 'node:child_process';
import { cpSync, mkdtempSync, symlinkSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SCRIPTS = ['setup.mjs', 'doctor.mjs', 'uninstall.mjs', 'package.json'];
const DIRS = ['installer', 'service', 'shared', 'extension'];

export function copyRepo() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ab-temp-repo-'));
  for (const f of SCRIPTS) cpSync(path.join(REPO, f), path.join(dir, f));
  for (const d of DIRS) {
    cpSync(path.join(REPO, d), path.join(dir, d), { recursive: true, filter: (src) => !src.endsWith('runtime-config.json') });
  }
  symlinkSync(path.join(REPO, 'node_modules'), path.join(dir, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  return dir;
}

export const tmpHome = () => mkdtempSync(path.join(os.tmpdir(), 'ab-temp-home-'));

export const freePort = () => new Promise((resolve, reject) => {
  const srv = net.createServer();
  srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
  srv.once('error', reject);
});

/**
 * 在副本里跑一个脚本。
 * 环境变量 AGENTDESK_HOME 指到临时用户目录下的 .agentdesk：所有按「固定位置」找配置的
 * 代码都不会碰真实的 ~/.agentdesk。
 * opts.env 可再覆盖环境变量（例如把 HOME 换成临时目录，测「不带 --home」时的落点）。
 */
export function runScript(repo, home, file, args = [], { env = {} } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(repo, file), ...args], {
      env: { ...process.env, AGENTDESK_HOME: path.join(home, '.agentdesk'), ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => { out += c.toString(); });
    child.stderr.on('data', (c) => { err += c.toString(); });
    child.once('exit', (code) => resolve({ code, out, err }));
  });
}

/**
 * 起一个常驻脚本（如 service/mcp-entry.mjs），等它的 stderr 里出现指定内容（或进程退出）
 * 就结算，返回 { out, err, code, kill }。调用方断言完后用 kill() 结束它。
 */
export function runUntil(repo, home, file, args = [], pattern = /$^/, { timeoutMs = 20_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(repo, file), ...args], {
      env: { ...process.env, AGENTDESK_HOME: path.join(home, '.agentdesk') },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    const finish = () => {
      clearTimeout(timer);
      resolve({
        out, err, code: child.exitCode,
        kill() { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); },
      });
    };
    const timer = setTimeout(finish, timeoutMs);
    child.stdout.on('data', (c) => { out += c.toString(); });
    child.stderr.on('data', (c) => { err += c.toString(); if (pattern.test(err)) finish(); });
    child.once('exit', finish);
  });
}
