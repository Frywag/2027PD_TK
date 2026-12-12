// 跑仓库里已有的 Python skill 脚本（Echotik 定价流程、品牌官网采集……）。
// 每行输出写进任务日志；可取消；超时会结束进程。
import { spawnCli, killTree } from '../lib/spawn-cli.mjs';
import { existsSync } from 'node:fs';

export function runPython({ bin = process.platform === 'win32' ? 'python' : 'python3', script, args = [], cwd, env = {}, timeoutMs = 3600_000, signal, onLine = () => {} }) {
  return new Promise((resolve, reject) => {
    if (script && !existsSync(script)) { reject(new Error(`找不到脚本：${script}`)); return; }
    const child = spawnCli(bin, ['-u', script, ...args.map(String)], { cwd, env: { ...process.env, PYTHONIOENCODING: 'utf-8', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    const tail = [];
    let buffer = { out: '', err: '' };
    const push = (kind, chunk) => {
      buffer[kind] += chunk.toString();
      const lines = buffer[kind].split(/\r?\n/);
      buffer[kind] = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        tail.push(line); if (tail.length > 80) tail.shift();
        onLine(line, kind === 'err' ? 'WARN' : 'INFO');
      }
    };
    child.stdout.on('data', (c) => push('out', c));
    child.stderr.on('data', (c) => push('err', c));
    const timer = setTimeout(() => { killTree(child); }, timeoutMs);
    const onAbort = () => killTree(child);
    signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', (error) => { clearTimeout(timer); reject(new Error(`启动 Python 失败（${bin}）：${error.message}`)); });
    child.on('close', (code, sig) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      for (const kind of ['out', 'err']) if (buffer[kind].trim()) { tail.push(buffer[kind]); onLine(buffer[kind], kind === 'err' ? 'WARN' : 'INFO'); }
      if (signal?.aborted) return reject(new Error('已取消'));
      if (code === 0) resolve({ code, tail });
      else reject(Object.assign(new Error(`Python 脚本退出码 ${code ?? sig}：${tail.slice(-5).join(' | ').slice(0, 600)}`), { exitCode: code, tail }));
    });
  });
}

export async function pythonVersion(bin = process.platform === 'win32' ? 'python' : 'python3') {
  return new Promise((resolve) => {
    const child = spawnCli(bin, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { out += c; });
    child.on('error', () => resolve(''));
    child.on('close', () => resolve(out.trim()));
    setTimeout(() => { killTree(child); resolve(''); }, 5000).unref?.();
  });
}
