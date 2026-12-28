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

const PRICING_MODULES = { PIL: 'Pillow', 'playwright.sync_api': 'playwright' };
const PRICING_PROBE = `import importlib, json, sys
result = {"executable": sys.executable, "version": sys.version.split()[0], "modules": {}}
for name in ["PIL", "playwright.sync_api"]:
    try:
        importlib.import_module(name)
        result["modules"][name] = {"ok": True}
    except Exception:
        result["modules"][name] = {"ok": False}
print(json.dumps(result))`;

// 只导入依赖；不打开浏览器、不执行采集脚本。超时和取消都会结束子进程。
function probePricingPython(bin, { signal, timeoutMs = 10000 } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('已取消')); return; }
    let child;
    try { child = spawnCli(bin, ['-c', PRICING_PROBE], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PYTHONIOENCODING: 'utf-8' } }); }
    catch (error) { reject(error); return; }
    let stdout = '';
    const timer = setTimeout(() => { killTree(child); reject(new Error('Python 依赖检查超时')); }, timeoutMs);
    const abort = () => { killTree(child); reject(new Error('已取消')); };
    const clean = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); };
    signal?.addEventListener('abort', abort, { once: true });
    child.stdout.on('data', (c) => { stdout += c.toString(); });
    child.stderr.on('data', () => {});
    child.on('error', (error) => { clean(); reject(error); });
    child.on('close', (code) => {
      clean();
      if (code !== 0) { reject(new Error(`Python 依赖检查退出码 ${code}`)); return; }
      try { resolve(JSON.parse(stdout.trim().split(/\r?\n/).at(-1))); }
      catch { reject(new Error('Python 没有返回有效的依赖检查结果')); }
    });
  });
}

/** 旧三步定价入口预检：先检查解释器及真实模块导入，再仅访问本机 CDP 端口。 */
export async function pricingPythonPreflight({ bin = process.platform === 'win32' ? 'python' : 'python3', exec = probePricingPython, fetchImpl = fetch, signal } = {}) {
  if (signal?.aborted) throw new Error('已取消');
  let python;
  try { python = await exec(bin, { signal }); }
  catch (error) {
    if (signal?.aborted) throw new Error('已取消');
    return { ok: false, code: 'PYTHON_UNAVAILABLE', error: `无法运行配置的 Python（${bin}）：${error.message}。请核对 PYTHON_BIN。` };
  }
  const missing = Object.entries(PRICING_MODULES).filter(([mod]) => !python.modules?.[mod]?.ok).map(([, pkg]) => pkg);
  const info = { executable: python.executable || bin, version: python.version || '' };
  if (missing.length) return { ok: false, code: 'PYTHON_DEPENDENCIES_MISSING', ...info, missing, error: `Python 环境缺少或无法导入：${missing.join('、')}。请在 ${info.executable} 对应环境安装依赖；预检已停止，尚未启动采集。` };
  try {
    const abortSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(3000)]) : AbortSignal.timeout(3000);
    const response = await fetchImpl('http://127.0.0.1:9222/json/version', { signal: abortSignal, redirect: 'error' });
    if (!response.ok) throw new Error('调试端口返回错误');
    const data = await response.json();
    const ws = new URL(data.webSocketDebuggerUrl);
    if (!['ws:', 'wss:'].includes(ws.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(ws.hostname) || !data.Browser) throw new Error('不是有效的本机浏览器调试服务');
    return { ok: true, ...info, browser: data.Browser };
  } catch {
    if (signal?.aborted) throw new Error('已取消');
    return { ok: false, code: 'PYTHON_CDP_UNAVAILABLE', ...info, error: 'Python 依赖已通过，但本机 127.0.0.1:9222 浏览器调试服务不可用。此旧入口需要已开启调试端口并登录 Echotik 的 Edge/Chrome，不等同于 Ego 浏览器连接；预检已停止，尚未启动采集。' };
  }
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
