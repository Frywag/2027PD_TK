// 主机监控：Ego Lite 是否还在响应（改编自 1688-inquiry-agent 的 host-monitor.mjs：
// 90 秒内没有成功过就主动查一次，连续 2 次失败自动唤起 Ego Lite，5 分钟内最多一次；
// Mac 用 `open -a "Ego Lite"`，Windows 用 .env 的 EGO_APP_PATH（exe 或快捷方式））；
// 另外看 Python、Seedream / 大模型配置、磁盘、异常列表；导出打码后的诊断包。
import os from 'node:os';
import { execFile } from 'node:child_process';
import { statfsSync, existsSync, mkdirSync, appendFileSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { pythonVersion } from '../providers/python-runner.mjs';
import { egoApiSupport } from '../providers/ego-adapter.mjs';
import { SERVICE_NAME } from '../config.mjs';

const run = (command, args, timeoutMs = 15_000) => new Promise((resolve) => {
  execFile(command, args, { timeout: timeoutMs }, (error, stdout, stderr) => resolve({ ok: !error, stdout: String(stdout || ''), stderr: String(stderr || ''), error: error ? error.message : '' }));
});

export function lanUrls(port) {
  const urls = [];
  for (const items of Object.values(os.networkInterfaces() || {})) {
    for (const item of items || []) {
      if (item.internal || (String(item.family) !== 'IPv4' && String(item.family) !== '4')) continue;
      urls.push(`http://${item.address}:${port}`);
    }
  }
  return [...new Set(urls)];
}

export function maskSecrets(text = '') {
  return String(text)
    .replace(/\b1[3-9]\d{9}\b/g, '1**********')
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '***@***')
    .replace(/((?:token|key|password|secret|authorization)["'=:\s]+)(?:Bearer\s+)?[^\s"',&]+/gi, '$1***')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/g, 'Bearer ***')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, (m) => `${m.slice(0, 4)}***`);
}

export function createMonitor({ ego, store, config, llm, seedream, jobs, platform = process.platform, exec = run, imageHost = null }) {
  const startedAt = Date.now();
  // api：上次 status 动作报回的 Ego 接口情况（2.0 的 taskSpace / task.page… 有没有；详情页采集要 detailReady）
  const health = { ok: null, checkedAt: '', lastOkAt: '', error: '', failures: 0, lastLaunchAt: 0, launches: 0, api: null };
  const python = { version: '', checkedAt: '' };
  let timer = null;
  let checking = null;

  const noteOk = () => { health.ok = true; health.error = ''; health.failures = 0; health.lastOkAt = new Date().toISOString(); health.checkedAt = health.lastOkAt; };
  const noteFailure = (message) => { health.ok = false; health.error = String(message || '').slice(0, 300); health.failures += 1; health.checkedAt = new Date().toISOString(); };

  // Windows 上没有按应用名打开的命令：要知道 Ego Lite 的 exe / 快捷方式在哪（EGO_APP_PATH）
  const canLaunch = () => platform === 'darwin' || (platform === 'win32' && Boolean(config.ego.appPath));

  async function launchEgo({ manual = false } = {}) {
    if (!canLaunch()) {
      return { ok: false, error: platform === 'win32'
        ? '.env 里没有 EGO_APP_PATH（Ego Lite 的 exe 或快捷方式位置），不能自动唤起。请手动打开 Ego Lite，或重新双击 deploy/windows/安装并启动.bat 让它自动查找'
        : '这台主机不能自动唤起 Ego Lite' };
    }
    const r = platform === 'win32'
      ? await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Start-Process -FilePath '${config.ego.appPath.replace(/'/g, "''")}'`])
      : await exec('open', ['-a', config.ego.appName]);
    health.lastLaunchAt = Date.now();
    health.launches += 1;
    store.event(r.ok ? 'EGO_LAUNCHED' : 'EGO_LAUNCH_FAILED', r.ok ? `${manual ? '手动' : '自动'}唤起 ${config.ego.appName}` : (r.error || r.stderr).slice(0, 200), { level: r.ok ? 'INFO' : 'ERROR' });
    return r.ok ? { ok: true } : { ok: false, error: (r.stderr || r.error).trim().slice(0, 200) };
  }

  async function checkEgo({ force = false } = {}) {
    if (config.ego.disabled) { health.ok = null; health.error = 'EGO_DISABLED'; return health; }
    if (checking) return checking;
    checking = (async () => {
      try {
        if (!force && health.ok && Date.now() - Date.parse(health.lastOkAt || 0) < 90_000) return health;
        try {
          const out = await ego.status({ taskSpace: `${config.ego.spacePrefix}-health` });
          noteOk();
          if (out && typeof out === 'object') health.api = { ...egoApiSupport(out), checkedAt: new Date().toISOString() };
        } catch (error) {
          noteFailure(error.message);
          if (config.ego.autoLaunch && canLaunch() && health.failures >= 2 && Date.now() - health.lastLaunchAt > 5 * 60_000) await launchEgo();
        }
        return health;
      } finally { checking = null; }
    })();
    return checking;
  }

  function anomalies() {
    const list = [];
    if (health.ok === false) list.push({ type: 'ego', level: 'ERROR', message: `Ego Lite 没有响应：${health.error}` });
    if (health.ok && health.api && !health.api.detailReady) list.push({ type: 'ego-api', level: 'WARN', message: `这台主机上的 Ego Lite 没有 2.0 接口（缺 ${health.api.missing.join('、') || 'taskSpace / task.page'}），Echotik 详情页采集用不了，请升级 Ego Lite` });
    for (const job of store.listJobs({ status: 'blocked', limit: 20 })) list.push({ type: 'job-blocked', level: 'WARN', message: `${job.title}：${job.message}`, jobId: job.id, projectId: job.projectId });
    const since = new Date(Date.now() - 24 * 3600_000).toISOString();
    const failed = store.listJobs({ status: 'failed', limit: 50 }).filter((j) => j.finishedAt > since);
    if (failed.length) list.push({ type: 'job-failed', level: 'WARN', message: `近 24 小时 ${failed.length} 个任务失败`, jobIds: failed.map((j) => j.id) });
    const interrupted = store.listJobs({ status: 'interrupted', limit: 20 });
    if (interrupted.length) list.push({ type: 'job-interrupted', level: 'WARN', message: `${interrupted.length} 个任务因服务重启被中断，确认后点“继续”` });
    if (!seedream.configured) list.push({ type: 'seedream', level: 'INFO', message: '还没有配置 Seedream（ARK_API_KEYS），溶图页不能生图' });
    if (!llm.configured) list.push({ type: 'llm', level: 'INFO', message: '还没有配置文字大模型（LLM_MODEL），卖点文案会用模板草稿' });
    const ls = llm.status();
    if (ls.reasoningRejected) list.push({ type: 'llm-reasoning', level: 'WARN', message: `模型不接受 LLM_REASONING=${config.llm.reasoning}，已改为不传（可能在思考、会很慢）：${ls.reasoningRejected.slice(0, 120)}` });
    if (/LLM_REASONING_OVERFLOW/.test(ls.lastError || '')) list.push({ type: 'llm-reasoning', level: 'WARN', message: '大模型把输出额度用在了思考上：按 scripts/llm-probe.mjs 的建议关掉思考' });
    try {
      const fs = statfsSync(config.dataDir);
      const free = fs.bavail * fs.bsize;
      if (free < 2 * 1024 ** 3) list.push({ type: 'disk', level: 'WARN', message: `数据盘只剩 ${(free / 1024 ** 3).toFixed(1)}GB` });
    } catch { /* ignore */ }
    return list;
  }

  async function status({ fresh = false } = {}) {
    if (fresh || !python.checkedAt || Date.now() - Date.parse(python.checkedAt) > 10 * 60_000) {
      python.version = await pythonVersion(config.python.bin);
      python.checkedAt = new Date().toISOString();
    }
    let disk = null;
    try { const fs = statfsSync(config.dataDir); disk = { freeGb: Math.round((fs.bavail * fs.bsize) / 1024 ** 3 * 10) / 10, totalGb: Math.round((fs.blocks * fs.bsize) / 1024 ** 3) }; } catch { disk = null; }
    return {
      service: SERVICE_NAME,
      hostname: os.hostname(),
      platform,
      node: process.version,
      startedAt: new Date(startedAt).toISOString(),
      uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
      supervised: config.supervised,
      urls: lanUrls(config.port),
      ego: { ...health, appName: config.ego.appName, disabled: config.ego.disabled, autoLaunch: config.ego.autoLaunch && canLaunch() },
      python: { bin: config.python.bin, ...python },
      seedream: seedream.status(),
      llm: llm.status(),
      imageHost: imageHost ? imageHost.status() : { configured: false },
      jobs: { running: jobs.runningCount(), lanes: jobs.laneLimit },
      disk,
      anomalies: anomalies(),
    };
  }

  return {
    noteOk, noteFailure, launchEgo, checkEgo, status, anomalies,
    get egoOk() { return health.ok; },
    start() {
      if (timer) return;
      timer = setInterval(() => { checkEgo().catch(() => {}); }, 60_000);
      timer.unref?.();
      setTimeout(() => { checkEgo().catch(() => {}); }, 2000).unref?.();
    },
    stop() { if (timer) clearInterval(timer); timer = null; },
    restart(exit = (code) => process.exit(code)) {
      if (!config.supervised) return { ok: false, error: '服务不是用安装脚本装成后台服务的，远程重启后不会自动回来。请在主机上双击 deploy/windows/安装并启动.bat。' };
      store.event('HOST_RESTART_REQUESTED', '收到远程重启请求', { level: 'WARN' });
      setTimeout(() => exit(75), 400).unref?.();
      return { ok: true };
    },
  };
}

/** 每天一个 jsonl 日志文件；默认保留 14 天。 */
export function createDiagLog(dir, { keepDays = 14 } = {}) {
  mkdirSync(dir, { recursive: true });
  const file = () => join(dir, `diag-${new Date().toISOString().slice(0, 10)}.jsonl`);
  function log(type, detail = {}, level = 'INFO') {
    try { appendFileSync(file(), `${JSON.stringify({ at: new Date().toISOString(), level, type, ...detail })}\n`); } catch { /* ignore */ }
  }
  function prune() {
    const cutoff = Date.now() - keepDays * 86_400_000;
    for (const name of readdirSync(dir)) {
      const m = name.match(/^diag-(\d{4}-\d{2}-\d{2})\.jsonl$/);
      if (m && Date.parse(m[1]) < cutoff) { try { unlinkSync(join(dir, name)); } catch { /* ignore */ } }
    }
  }
  function exportBundle({ hours = 24, store, extra = {} } = {}) {
    const since = Date.now() - hours * 3600_000;
    const lines = [];
    for (const name of readdirSync(dir).sort()) {
      if (!/^diag-.*\.jsonl$/.test(name)) continue;
      for (const line of readFileSync(join(dir, name), 'utf8').split('\n')) {
        if (!line) continue;
        try { const row = JSON.parse(line); if (Date.parse(row.at) >= since) lines.push(row); } catch { /* ignore */ }
      }
    }
    const bundle = {
      exportedAt: new Date().toISOString(), hours, service: SERVICE_NAME, ...extra,
      events: store.listEvents({ limit: 1000 }).filter((e) => Date.parse(e.createdAt) >= since),
      jobs: store.listJobs({ limit: 300 }).filter((j) => Date.parse(j.createdAt) >= since).map((j) => ({ ...j, logs: store.listJobLogs(j.id, { limit: 200 }) })),
      diag: lines,
    };
    return maskSecrets(JSON.stringify(bundle, null, 2));
  }
  return { log, prune, exportBundle, dir, exists: () => existsSync(dir) };
}

/** 钉钉群机器人（可选）。10 秒内的合成一条。 */
export function createNotifier({ webhook = '', fetchImpl = fetch, store }) {
  let pending = [];
  let timer = null;
  async function flush() {
    timer = null;
    const items = pending;
    pending = [];
    if (!items.length || !webhook) return;
    const text = `【后手跟款工作台】\n${items.map((t) => `· ${t}`).join('\n')}`;
    try {
      const r = await fetchImpl(webhook, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ msgtype: 'text', text: { content: text } }), signal: AbortSignal.timeout(10_000) });
      store?.event('NOTIFY_SENT', `钉钉 ${r.status}`, { level: r.ok ? 'INFO' : 'WARN' });
    } catch (error) { store?.event('NOTIFY_FAILED', error.message, { level: 'WARN' }); }
  }
  return function notify(text) {
    if (!webhook) return;
    pending.push(String(text).slice(0, 300));
    if (!timer) { timer = setTimeout(flush, 10_000); timer.unref?.(); }
  };
}
