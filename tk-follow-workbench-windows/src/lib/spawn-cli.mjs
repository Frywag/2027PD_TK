// 起外部命令行工具（ego-browser、python）。Mac / Linux 原样 spawn。
// Windows 上这类工具常是 .cmd / .bat / .ps1 包装：Node 不经过 shell 起不了（报 EINVAL 或 ENOENT），
// 所以先按 PATH + PATHEXT 找到真正的文件，再决定怎么起；停进程时连同它起的子进程一起结束（taskkill /T）。
import { spawn, execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';

const isFile = (p) => { try { return existsSync(p) && statSync(p).isFile(); } catch { return false; } };

/** Windows：命令名 → { file, kind: 'exe' | 'cmd' | 'ps1' }；找不到返回 null。别的系统不用。 */
export function resolveWindowsCommand(command, env = process.env) {
  const name = String(command || '').trim().replace(/^"(.*)"$/, '$1');
  if (!name) return null;
  const exts = String(env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').map((e) => e.trim().toLowerCase()).filter(Boolean);
  if (!exts.includes('.ps1')) exts.push('.ps1');
  const kindOf = (file) => {
    const ext = extname(file).toLowerCase();
    if (ext === '.cmd' || ext === '.bat') return 'cmd';
    if (ext === '.ps1') return 'ps1';
    if (ext === '.exe' || ext === '.com') return 'exe';
    return '';
  };
  const hasDir = /[\\/]/.test(name);
  const dirs = hasDir ? [''] : ['', ...String(env.PATH || env.Path || '').split(';').map((d) => d.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean)];
  for (const dir of dirs) {
    const base = dir ? join(dir, name) : name;
    // 写了扩展名的直接用；没写的按 PATHEXT 顺序试（npm 装的工具会同时有无扩展名的 sh 脚本和 .cmd，取 .cmd）
    if (kindOf(base) && isFile(base)) return { file: base, kind: kindOf(base) };
    for (const ext of exts) {
      const file = base + ext;
      if (kindOf(file) && isFile(file)) return { file, kind: kindOf(file) };
    }
  }
  return null;
}

// cmd.exe 的参数：带空格或特殊字符的加引号
const cmdQuote = (s) => (/[\s"&|<>^()%!,;=]/.test(s) || s === '' ? `"${String(s).replace(/"/g, '""')}"` : String(s));

/** Windows 上实际怎么起：{ file, args, options }（纯函数，方便测）。 */
export function windowsSpawnPlan(command, args = [], options = {}, env = process.env) {
  const opts = { windowsHide: true, ...options };
  const found = resolveWindowsCommand(command, env);
  if (!found || found.kind === 'exe') return { file: found ? found.file : command, args, options: opts };
  if (found.kind === 'ps1') return { file: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', found.file, ...args], options: opts };
  const line = [found.file, ...args].map(cmdQuote).join(' ');
  return { file: env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], options: { ...opts, windowsVerbatimArguments: true } };
}

/** 和 child_process.spawn 一样用；Windows 上自动处理 .cmd / .bat / .ps1，并且不弹黑窗口。 */
export function spawnCli(command, args = [], options = {}, { platform = process.platform, env = process.env } = {}) {
  if (platform !== 'win32') return spawn(command, args, options);
  const plan = windowsSpawnPlan(command, args, options, env);
  return spawn(plan.file, plan.args, plan.options);
}

/** 结束进程；Windows 上连子进程一起（.cmd 包装起的真正进程不会跟着 cmd.exe 一起退出）。 */
export function killTree(child, { platform = process.platform } = {}) {
  if (!child) return;
  if (platform === 'win32' && child.pid && child.exitCode == null) {
    execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, (error) => {
      if (error) { try { child.kill(); } catch { /* already gone */ } }
    });
    return;
  }
  try { child.kill('SIGTERM'); } catch { /* already gone */ }
}
