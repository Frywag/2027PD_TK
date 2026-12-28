// 后台任务：每个长动作（采集、打标、漏斗、生图……）都是一条 job，存进数据库，
// 页面通过 SSE 看进度和日志。按“车道”限并发：浏览器只有一个 Echotik 账号，同时只跑一条；
// 生图按 SEEDREAM_CONCURRENCY；本地计算两条。
import { nowIso } from '../store.mjs';

export class JobBlocked extends Error {
  constructor(message, code = 'BLOCKED') { super(message); this.code = code; }
}
export class JobCanceled extends Error {
  constructor() { super('已取消'); this.code = 'CANCELED'; }
}

export const JOB_STATUS = {
  queued: '排队中', running: '运行中', done: '已完成', failed: '失败', canceled: '已取消', blocked: '待人工处理', interrupted: '被中断',
};

export function createJobRunner({ store, lanes = {}, onFinished = () => {} }) {
  const handlers = new Map();
  const running = new Map(); // jobId → { controller, lane }
  const laneLimit = { local: 2, browser: 1, python: 1, llm: 2, seedream: 6, ...lanes };
  let timer = null;
  let pumping = false;

  function register(type, def) {
    if (!def?.run) throw new Error(`job ${type} 缺少 run`);
    handlers.set(type, { lane: 'local', ...def });
  }

  const laneOf = (type) => handlers.get(type)?.lane || 'local';
  const busy = (lane) => [...running.values()].filter((r) => r.lane === lane).length;

  function enqueue(type, { projectId = '', title = '', params = {}, createdBy = '', total = 0, dedupe = false } = {}) {
    if (!handlers.has(type)) throw new Error(`未知任务类型：${type}`);
    if (dedupe) {
      const same = store.listJobs({ projectId, status: 'queued,running,blocked', type, limit: 50 })
        .find((j) => j.type === type && JSON.stringify(j.params) === JSON.stringify(params));
      if (same) return same;
    }
    const job = store.createJob({ type, projectId, title: title || handlers.get(type).title || type, params, total, createdBy });
    store.event('JOB_QUEUED', `${job.title}`, { projectId, jobId: job.id, actor: createdBy });
    setImmediate(pump);
    return job;
  }

  async function execute(job) {
    const def = handlers.get(job.type);
    const controller = new AbortController();
    running.set(job.id, { controller, lane: def.lane });
    const startedAt = nowIso();
    store.updateJob(job.id, { status: 'running', startedAt, heartbeatAt: startedAt, error: '', message: '开始' });
    let result = job.result || {};
    let lastBeat = 0;
    const ctx = {
      job,
      params: job.params || {},
      signal: controller.signal,
      get result() { return result; },
      log(message, level = 'INFO') { store.jobLog(job.id, message, level); },
      progress(done, total, message) {
        const patch = { progress: Number(done) || 0 };
        if (total != null) patch.total = Number(total) || 0;
        if (message != null) patch.message = String(message).slice(0, 300);
        const t = Date.now();
        if (t - lastBeat > 1000 || done === total) { patch.heartbeatAt = nowIso(); lastBeat = t; store.updateJob(job.id, patch); }
      },
      setResult(partial) { result = { ...result, ...partial }; store.updateJob(job.id, { result }); },
      checkCancel() { if (controller.signal.aborted) throw new JobCanceled(); },
      block(message, code) { throw new JobBlocked(message, code); },
      sleep(ms) {
        return new Promise((resolve, reject) => {
          const t = setTimeout(resolve, ms);
          controller.signal.addEventListener('abort', () => { clearTimeout(t); reject(new JobCanceled()); }, { once: true });
        });
      },
    };
    try {
      const out = await def.run(ctx);
      if (out && typeof out === 'object') result = { ...result, ...out };
      const fresh = store.getJob(job.id);
      store.updateJob(job.id, { status: 'done', result, finishedAt: nowIso(), message: (out && out.summary) || fresh?.message || '完成' });
      store.event('JOB_DONE', `${job.title}：${(out && out.summary) || '完成'}`, { projectId: job.projectId, jobId: job.id });
    } catch (error) {
      if (error instanceof JobCanceled || controller.signal.aborted) {
        store.updateJob(job.id, { status: 'canceled', result, finishedAt: nowIso(), message: '已取消' });
        store.event('JOB_CANCELED', job.title, { projectId: job.projectId, jobId: job.id, level: 'WARN' });
      } else if (error instanceof JobBlocked) {
        store.updateJob(job.id, { status: 'blocked', result, error: error.message, message: error.message });
        store.jobLog(job.id, `停下等人处理：${error.message}`, 'WARN');
        store.event('JOB_BLOCKED', `${job.title}：${error.message}`, { projectId: job.projectId, jobId: job.id, level: 'WARN' });
      } else {
        const message = String(error?.message || error).slice(0, 1000);
        store.updateJob(job.id, { status: 'failed', result, error: message, finishedAt: nowIso(), message: message.slice(0, 300) });
        store.jobLog(job.id, `失败：${message}`, 'ERROR');
        store.event('JOB_FAILED', `${job.title}：${message.slice(0, 300)}`, { projectId: job.projectId, jobId: job.id, level: 'ERROR' });
      }
    } finally {
      running.delete(job.id);
      try { onFinished(store.getJob(job.id)); } catch (e) { console.error('onFinished', e); }
      setImmediate(pump);
    }
  }

  function pump() {
    if (pumping) return;
    pumping = true;
    try {
      const queued = store.listJobs({ status: 'queued', limit: 500 }).reverse(); // 最早的先跑
      for (const job of queued) {
        if (running.has(job.id)) continue;
        const lane = laneOf(job.type);
        if (busy(lane) >= (laneLimit[lane] ?? 1)) continue;
        if (!handlers.has(job.type)) { store.updateJob(job.id, { status: 'failed', error: `未知任务类型 ${job.type}` }); continue; }
        execute(job);
      }
    } finally {
      pumping = false;
    }
  }

  function cancel(id) {
    const job = store.getJob(id);
    if (!job) return null;
    if (running.has(id)) { running.get(id).controller.abort(); return store.getJob(id); }
    if (['queued', 'blocked', 'interrupted'].includes(job.status)) return store.updateJob(id, { status: 'canceled', finishedAt: nowIso(), message: '已取消' });
    return job;
  }

  /** 失败、被中断、待人工处理的任务接着跑：保留 result 里的进度游标。 */
  function resume(id) {
    const job = store.getJob(id);
    if (!job || running.has(id)) return job;
    if (!['failed', 'canceled', 'blocked', 'interrupted'].includes(job.status)) return job;
    store.jobLog(id, '人工点了继续，重新排队');
    const next = store.updateJob(id, { status: 'queued', error: '', finishedAt: '', message: '重新排队（已允许收回 Ego 窗口）', params: { ...(job.params || {}), allowEgoClaim: true, resumedAt: nowIso() } });
    setImmediate(pump);
    return next;
  }

  return {
    register,
    enqueue,
    cancel,
    resume,
    pump,
    handlers,
    laneLimit,
    isRunning: (id) => running.has(id),
    runningCount: () => running.size,
    start() {
      // 上次进程退出时还在跑的任务：标记“被中断”，人工确认后再继续（有的动作不可重复，比如生图收费）。
      for (const job of store.listJobs({ status: 'running', limit: 500 })) {
        store.updateJob(job.id, { status: 'interrupted', message: '服务重启时中断，确认后点“继续”' });
        store.jobLog(job.id, '服务重启时任务还在运行，已标记为被中断', 'WARN');
      }
      timer = setInterval(pump, 3000);
      timer.unref?.();
      setImmediate(pump);
    },
    stop() {
      if (timer) clearInterval(timer);
      for (const { controller } of running.values()) controller.abort();
    },
  };
}

/** 简单并发池：对 items 逐个跑 fn，最多 limit 个同时在跑。 */
export async function mapPool(items, limit, fn, { signal } = {}) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      if (signal?.aborted) throw new JobCanceled();
      const index = next++;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}
