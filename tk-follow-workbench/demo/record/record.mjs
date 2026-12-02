#!/usr/bin/env node
// 录制演示数据：在本进程里起真的服务（createApp），换上假的 Ego / 大模型 / Seedream（不出网），
// 用合成数据走一遍页面上的真实操作，把每个阶段页面会发的 GET 和每个操作的返回、实时推送、进度变化写进 demo/data/fixtures.json。
//   node demo/record/record.mjs
// 浏览器端的演示运行时（demo/runtime/mock.js）按 keys.mjs 的 normKey 查表回答 /api/ 请求。
import { createRequire, syncBuiltinESMExports } from 'node:module';
import crypto, { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync, readFileSync, chmodSync, existsSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import os from 'node:os';
import { recordKey, splitKey } from './keys.mjs';
import { rng } from './dataset.mjs';

// 每次录出来的 ID 一样（只有时间戳不同）：服务端的 newId() 用 randomUUID，文件名、抖动用 Math.random。
// 在加载 src/ 之前换成固定种子的版本（只影响这个录制进程）。
let uuidN = 0;
crypto.randomUUID = () => {
  uuidN += 1;
  const h = createHash('sha256').update(`tk-demo-${uuidN}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
syncBuiltinESMExports();
Math.random = rng(20261202);
const { loadConfig, APP_DIR } = await import('../../src/config.mjs');
const { createApp } = await import('../../src/app.mjs');
const { createLlm } = await import('../../src/providers/llm.mjs');
const { createSeedream } = await import('../../src/providers/seedream.mjs');
const { buildXlsx } = await import('../../src/lib/xlsx.mjs');
const { toCsv } = await import('../../src/lib/csv.mjs');
const { imageInfo } = await import('../../src/lib/image-info.mjs');
const { assetFile } = await import('../../src/pipeline/handlers.mjs');
const { createFakeLlmFetch, createFakeSeedreamFetch, makePng } = await import('./fakes.mjs');
const D = await import('./dataset.mjs');

const HERE = dirname(fileURLToPath(import.meta.url));
// 临时数据目录：每次录制前清空（可用 DEMO_REC_DIR 换位置）。生成的示例文件（导出 xlsx、CSV、图片）留在 <目录>/files/ 方便查看。
const ROOT = process.env.DEMO_REC_DIR || join(os.tmpdir(), 'tk-follow-demo-rec');
const OUT = join(HERE, '..', 'data', 'fixtures.json');
const FAKE_DATA_DIR = '/Users/demo/tk-follow-workbench/data';
const FAKE_HOST = 'demo-mac-mini';
const FAKE_URLS = ['http://192.168.1.20:4320'];
const TERMINAL = new Set(['done', 'failed', 'blocked', 'canceled']);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const started = Date.now();
const say = (...a) => console.log(`[${((Date.now() - started) / 1000).toFixed(1).padStart(5)}s]`, ...a);

// ---------------------------------------------------------------- 环境
rmSync(ROOT, { recursive: true, force: true });
mkdirSync(join(ROOT, 'bin'), { recursive: true });
mkdirSync(join(ROOT, 'files'), { recursive: true });
const fakeBin = join(ROOT, 'bin', 'ego-browser');
writeFileSync(fakeBin, `#!${process.execPath}\nimport(${JSON.stringify(pathToFileURL(join(HERE, 'fake-ego-browser.mjs')).href)});\n`);
chmodSync(fakeBin, 0o755);
process.env.DEMO_FAKE_EGO_STATE = join(ROOT, 'fake-ego-state.json');

const config = loadConfig({
  DATA_DIR: join(ROOT, 'data'), LOG_DIR: join(ROOT, 'logs'), PORT: '4320', HOST: '127.0.0.1',
  ARK_API_KEYS: 'demo-key-not-real-0000', LLM_MODEL: 'demo-llm-text', VLM_MODEL: 'demo-llm-vision', TRUST_LOOPBACK: '0',
  EGO_COMMAND: fakeBin, EGO_AUTO_LAUNCH: '1', ECHOTIK_DETAIL_REST_MS: '0', PYTHON_BIN: 'python3',
});
const DATA_ABS = config.dataDir;
const notified = [];
const app = createApp(config, {
  llm: createLlm({ ...config.llm, fetchImpl: createFakeLlmFetch() }),
  seedream: createSeedream({ ...config.seedream, legacyFields: false, fetchImpl: createFakeSeedreamFetch({ delayMs: 2000 }) }),
  notify: (text) => notified.push(text),
});
app.start();
await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
const BASE = `http://127.0.0.1:${app.server.address().port}`;
say(`服务 ${BASE}，数据目录 ${DATA_ABS}`);

// ---------------------------------------------------------------- HTTP
let cookie = '';
async function http(method, path, { json, form, raw = false } = {}) {
  const headers = cookie ? { cookie } : {};
  let body;
  if (form) body = form;
  else if (json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(json); }
  const res = await fetch(BASE + path, { method, headers, body });
  const set = res.headers.get('set-cookie');
  if (set && /tkf_session=/.test(set)) cookie = set.split(';')[0];
  if (raw) return res;
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text.slice(0, 200) }; }
  return { status: res.status, data, at: Date.now() };
}
async function must(method, path, opts) {
  const r = await http(method, path, opts);
  if (r.status !== 200) throw new Error(`${method} ${path} → ${r.status} ${JSON.stringify(r.data).slice(0, 300)}`);
  return r.data;
}
const busy = () => app.store.listJobs({ status: 'queued,running', limit: 5 }).length > 0;
async function settle(ms = 60000) {
  const t = Date.now();
  await sleep(120);
  while (busy()) { if (Date.now() - t > ms) throw new Error('任务一直没跑完'); await sleep(80); }
}
const fileForm = (fields, files) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  for (const f of files) fd.append(f.field || 'file', new Blob([f.buffer], { type: f.type }), f.name);
  return fd;
};

// ---------------------------------------------------------------- 实时推送（SSE）
const sse = { events: [], ctrl: new AbortController() };
async function openLive() {
  const res = await fetch(`${BASE}/api/live`, { headers: { cookie }, signal: sse.ctrl.signal });
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i); buf = buf.slice(i + 2);
          const data = block.split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6)).join('\n');
          if (!data) continue;
          try { sse.events.push({ at: Date.now(), payload: JSON.parse(data) }); } catch { /* ignore */ }
        }
      }
    } catch { /* 结束 */ }
  })();
}

// ---------------------------------------------------------------- 录制数据
const bodies = {};
const stages = [];
const actions = [];
const lastCanon = new Map(); // key → 最近一次记录的规范化 body（判断有没有变）
const lastHash = new Map(); // key → 最近一次记录的 body hash
const allKeys = new Set();
const pageLoadKeys = new Map(); // 阶段 → 页面加载时发的 GET 键
const pagePosts = []; // 页面加载时发的非 GET（例如溶图页的 /api/seedream/size）

function sanitize(data, key = '') {
  let s = JSON.stringify(data ?? null);
  s = s.split(DATA_ABS).join(FAKE_DATA_DIR).split(ROOT).join('/Users/demo/tk-follow-workbench');
  const o = JSON.parse(s);
  const path = key ? splitKey(key).path : '';
  if (o && typeof o === 'object') {
    if (path === '/api/health') o.hostname = FAKE_HOST;
    if (path === '/api/host/status') {
      o.hostname = FAKE_HOST; o.platform = 'darwin'; o.urls = FAKE_URLS;
      if (o.ego) o.ego.autoLaunch = true;
      // 页面只显示到 0.1 小时：按分钟取整，没变化的阶段就不会多存一份
      if (typeof o.uptimeSeconds === 'number') o.uptimeSeconds = Math.floor(o.uptimeSeconds / 60) * 60;
    }
  }
  return o;
}
function storeBody(obj) {
  const text = JSON.stringify(obj);
  const hash = createHash('sha1').update(text).digest('hex').slice(0, 12);
  if (!bodies[hash]) bodies[hash] = JSON.parse(text);
  return hash;
}
/** 判断“有没有变”时去掉只是时间在走、页面上也不显示的字段（变了也沿用上一份 body）：
 *  主机状态的运行时长和检查时间；漏斗每行的 updatedAt（重跑漏斗时每行都会刷新，页面不显示）。 */
function canonOf(key, obj) {
  const { path } = splitKey(key);
  if (/\/funnel$/.test(path)) return JSON.stringify(obj, (k, v) => (k === 'updatedAt' ? undefined : v));
  if (path === '/api/host/status' && obj && typeof obj === 'object') {
    const { uptimeSeconds, python, ego, ...rest } = obj;
    const { checkedAt, lastOkAt, api, ...egoRest } = ego || {};
    return JSON.stringify({ ...rest, ego: { ...egoRest, api: api ? { ...api, checkedAt: undefined } : api }, python: { ...python, checkedAt: undefined } });
  }
  return JSON.stringify(obj);
}
const urlOfKey = (key) => { const { path, params } = splitKey(key); const q = params.toString(); return `${path}${q ? `?${q}` : ''}`; };

async function fetchKeys(keys, concurrency = 6) {
  const out = [];
  let i = 0;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (i < keys.length) {
      const key = keys[i++];
      const r = await http('GET', urlOfKey(key));
      if (r.status !== 200) { out.push({ key, status: r.status, error: r.data?.error }); continue; }
      const body = sanitize(r.data, key);
      out.push({ key, status: 200, body, canon: canonOf(key, body), at: r.at });
    }
  }));
  return out;
}

// ---------------------------------------------------------------- 页面（Playwright）
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const browser = await chromium.launch();
let context = null;
const isApi = (u) => { try { const x = new URL(u); return x.origin === BASE && x.pathname.startsWith('/api/') && x.pathname !== '/api/live'; } catch { return false; } };
async function loadPage(url) {
  const page = await context.newPage();
  const keys = new Set();
  let pending = 0;
  let last = Date.now();
  const errors = [];
  page.on('request', (r) => { if (isApi(r.url())) { pending += 1; last = Date.now(); } });
  const finished = (r) => { if (isApi(r.url())) { pending -= 1; last = Date.now(); } };
  page.on('requestfinished', finished);
  page.on('requestfailed', finished);
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('response', async (res) => {
    const req = res.request();
    if (!isApi(res.url())) return;
    if (req.method() === 'GET') { if (res.status() === 200) keys.add(recordKey('GET', new URL(res.url()).pathname + new URL(res.url()).search)); }
    else {
      let body = null; let data = null;
      try { body = req.postDataJSON(); } catch { body = req.postData(); }
      try { data = await res.json(); } catch { data = null; }
      pagePosts.push({ page: url, method: req.method(), path: new URL(res.url()).pathname, body, status: res.status(), response: data });
    }
  });
  const t = Date.now();
  await page.goto(BASE + url, { waitUntil: 'load', timeout: 20000 });
  while (Date.now() - t < 12000) { await sleep(80); if (pending <= 0 && Date.now() - last > 700) break; }
  await page.close();
  if (Date.now() - t > 6000) say(`  页面 ${url} 用了 ${((Date.now() - t) / 1000).toFixed(1)}s（还有 ${pending} 个请求没回）`);
  if (errors.length) say(`  页面报错 ${url}: ${errors.join(' | ').slice(0, 300)}`);
  return keys;
}
async function discover(projectId) {
  if (!context) {
    context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const [name, value] = cookie.split('=');
    await context.addCookies([{ name, value, url: BASE }]);
    // 每个页面都会开一条 /api/live 长连接；并行开 6 个页面会占满浏览器对同一主机的 6 条连接。这里回一个立即结束的空流（10 分钟后才重连）
    await context.route((u) => u.pathname === '/api/live', (route) => route.fulfill({ status: 200, headers: { 'content-type': 'text/event-stream' }, body: 'retry: 600000\n\n' }));
  }
  const q = `?project=${projectId}`;
  const sels = (await must('GET', `/api/projects/${projectId}/selections`)).selections;
  const jobs = (await must('GET', '/api/jobs?limit=1')).jobs;
  const urls = ['/', '/brands.html', '/products.html', '/grid.html', '/funnel.html', '/selections.html', '/studio.html', '/jobs.html', '/host.html', '/account.html'].map((p) => p + q);
  urls.push('/login.html', `/products.html${q}&detail=${D.P1.id}`);
  for (const s of sels) urls.push(`/selections.html${q}&selection=${s.id}`, `/studio.html${q}&selection=${s.id}`);
  if (jobs[0]) urls.push(`/jobs.html?id=${jobs[0].id}`);
  const keys = new Set();
  for (let i = 0; i < urls.length; i += 6) {
    const sets = await Promise.all(urls.slice(i, i + 6).map((u) => loadPage(u)));
    for (const s of sets) for (const k of s) keys.add(k);
  }
  return keys;
}

// ---------------------------------------------------------------- 按需请求的键（按页面源码里的格式）
const DEST = ['', '稳妥款', '可做款', '待供应链审查', '保留', '观察池', '淘汰', '出局'];
const JOB_STATUS = ['', 'queued,running', 'blocked,interrupted', 'failed', 'done'];
function springPreset(now = new Date()) { const y = now.getMonth() + 1 > 5 ? now.getFullYear() : now.getFullYear() - 1; return { start: `${y}-02-01`, end: `${y}-05-31` }; }
async function enumerate(projectId) {
  const P = projectId;
  const urls = ['/api/health', '/api/auth/status', '/api/projects', '/api/config', '/api/brands', `/api/projects/${P}`,
    `/api/jobs?projectId=${P}&limit=12`, `/api/events?projectId=${P}&limit=60`, `/api/events?projectId=${P}&limit=200`,
    '/api/host/status', '/api/host/status?check=1', '/api/host/ego/profiles', '/api/users', '/api/generations?selectionId=&limit=60',
    `/api/projects/${P}/selections`, `/api/projects/${P}/grid`];
  for (const level of ['', 'WARN', 'ERROR']) urls.push(`/api/events?limit=300&level=${level}`);
  const { brands } = await must('GET', '/api/brands');
  for (const b of brands) urls.push(`/api/brands/${b.id}?limit=48`);
  for (const inc of ['1', '0', 'all']) urls.push(`/api/projects/${P}/products?included=${inc}&q=&offset=0&limit=100`);
  const project = (await must('GET', `/api/projects/${P}`)).project;
  const def = project.params.echotikDetail;
  urls.push(`/api/projects/${P}/echotik/coverage?start=${def.start}&end=${def.end}&filter=touched&limit=2000`);
  const sp = springPreset();
  urls.push(`/api/projects/${P}/echotik/coverage?start=${sp.start}&end=${sp.end}&filter=touched&limit=2000`);
  const all = (await must('GET', `/api/projects/${P}/products?included=all&q=&offset=0&limit=500`)).products;
  for (const p of all) urls.push(`/api/products/${p.id}/detail`);
  const grid = await must('GET', `/api/projects/${P}/grid`);
  for (const cell of new Set([...Object.keys(grid.cells || {}), ...Object.keys(grid.styleCells || {})])) urls.push(`/api/projects/${P}/products?cell=${encodeURIComponent(cell)}&limit=60`);
  for (const b of project.brandIds) for (const d of DEST) urls.push(`/api/projects/${P}/funnel?brandId=${b}&destination=${encodeURIComponent(d)}&limit=600`);
  const { selections } = await must('GET', `/api/projects/${P}/selections`);
  for (const s of selections) urls.push(`/api/selections/${s.id}`, `/api/generations?selectionId=${s.id}&limit=60`);
  for (const st of JOB_STATUS) for (const pid of ['', P]) urls.push(`/api/jobs?status=${st}&projectId=${pid}&limit=200`);
  const { jobs } = await must('GET', '/api/jobs?limit=500');
  for (const j of jobs) urls.push(`/api/jobs/${j.id}`);
  return new Set(urls.map((u) => recordKey('GET', u)));
}

let projectId = '';
async function captureStage(id, label) {
  const t = Date.now();
  const discovered = await discover(projectId);
  const enumerated = await enumerate(projectId);
  for (const k of [...discovered, ...enumerated]) allKeys.add(k);
  const first = [...allKeys].filter((k) => /\/api\/host\/status\?check=1$/.test(k));
  const results = [...await fetchKeys(first), ...await fetchKeys([...allKeys].filter((k) => !first.includes(k)))];
  const snapshot = {};
  for (const r of results) {
    if (r.status !== 200) { say(`  ! ${r.key} → ${r.status} ${r.error || ''}`); allKeys.delete(r.key); continue; }
    snapshot[r.key] = lastCanon.get(r.key) === r.canon && lastHash.has(r.key) ? lastHash.get(r.key) : storeBody(r.body);
    lastCanon.set(r.key, r.canon);
    lastHash.set(r.key, snapshot[r.key]);
  }
  const sorted = Object.fromEntries(Object.entries(snapshot).sort(([a], [b]) => (a < b ? -1 : 1)));
  stages.push({ id, label, snapshot: sorted });
  pageLoadKeys.set(id, [...discovered]);
  say(`阶段 ${id}：${Object.keys(sorted).length} 个键（页面加载 ${discovered.size}），${((Date.now() - t) / 1000).toFixed(1)}s`);
  return id;
}

// ---------------------------------------------------------------- 操作 + 时间线
// 进行中的轮询只取页面会随推送/定时刷新的键（看页面源码里的 TK.onLive / setInterval）：
// 顶栏健康、看板（项目、任务、动态）、品牌表、详情覆盖、生图列表、任务页默认列表和当前任务、主机状态、正在采的 3 款的详情。
// 其余（漏斗、格子、商品表、打样名单、任务列表的筛选视图……）在有任务跑完的那一轮和操作结束时取；配置、账号、Ego 配置只在阶段快照里取。
const STAGE_ONLY = [/^GET \/api\/host\/status\?check=1$/, /^GET \/api\/host\/ego\/profiles$/, /^GET \/api\/config$/, /^GET \/api\/users$/, /^GET \/api\/auth\/status$/];
const LIVE = [/^GET \/api\/health$/, /^GET \/api\/projects\/[^/?]+$/, /^GET \/api\/jobs\?limit=12&projectId=/, /^GET \/api\/events\?limit=60&projectId=/, /^GET \/api\/brands$/,
  /\/echotik\/coverage\?end=2026-08-30&filter=touched&limit=2000&start=2026-03-01$/, /^GET \/api\/generations\?/, /^GET \/api\/jobs\?limit=200&projectId=&status=$/,
  /^GET \/api\/jobs\?limit=200&projectId=[^&]*&status=queued%2Crunning$/, /^GET \/api\/host\/status$/];
// 有任务跑完时页面会重新拉的（格子、漏斗默认视图、项目列表、打样名单）；商品表和其余筛选视图只在操作结束时取（控制体积）
const ON_JOB_DONE = [/\/grid$/, /\/funnel\?brandId=[^&]+&destination=&limit=600$/, /^GET \/api\/projects$/, /\/selections$/, /^GET \/api\/selections\/[^/?]+$/];
const DETAIL_IDS = new Set([D.P1.id, D.P2.id, D.P3.id]);
function liveClass(key, actionJobs) {
  if (STAGE_ONLY.some((re) => re.test(key))) return 'stage';
  const { path } = splitKey(key);
  const job = path.match(/^\/api\/jobs\/([^/]+)$/);
  if (job) return actionJobs.has(job[1]) ? 'live' : 'end';
  const prod = path.match(/^\/api\/products\/([^/]+)\/detail$/);
  if (prod) return DETAIL_IDS.has(prod[1]) ? 'live' : 'end';
  return LIVE.some((re) => re.test(key)) ? 'live' : 'end';
}
// 大的 body 进行中最多隔一段时间记一次（小的任务状态变化照记）；有任务跑完的那一轮和操作结束那一轮全记
const statusSig = (obj) => JSON.stringify(obj, (k, v) => (['progress', 'message', 'heartbeatAt', 'logs', 'result'].includes(k) ? undefined : v));
const lastRecordedAt = new Map();

async function round(timeline, t0, { terminal = false, final = false, actionJobs }) {
  for (const id of actionJobs) allKeys.add(`GET /api/jobs/${id}`);
  const keys = [...allKeys].filter((k) => { const c = liveClass(k, actionJobs); return c === 'live' || (c === 'end' && (final || (terminal && ON_JOB_DONE.some((re) => re.test(k))))); });
  const results = await fetchKeys(keys);
  results.sort((a, b) => (a.at || 0) - (b.at || 0));
  for (const r of results) {
    if (r.status !== 200) continue;
    const prev = lastCanon.get(r.key);
    if (prev === r.canon) continue;
    const size = r.canon.length;
    const gapMs = size < 6000 ? 0 : 4000;
    const since = Date.now() - (lastRecordedAt.get(r.key) || 0);
    const statusChanged = prev == null || statusSig(JSON.parse(prev)) !== statusSig(r.body);
    if (!final && !terminal && since < gapMs && (!statusChanged || size >= 8000)) continue;
    const hash = storeBody(r.body);
    timeline.push({ t: r.at - t0, kind: 'get', key: r.key, body: hash });
    lastCanon.set(r.key, r.canon);
    lastHash.set(r.key, hash);
    lastRecordedAt.set(r.key, Date.now());
  }
}

async function runAction(def) {
  const from = stages.at(-1).id;
  say(`操作 ${def.id}：${def.method} ${def.path}`);
  const timeline = [];
  const actionJobs = new Set();
  let seen = sse.events.length;
  const t0 = Date.now();
  let response = null;
  const req = http(def.method, def.path, { json: def.json, form: def.form }).then((r) => { response = r; });
  let pending = false;
  let terminalPending = false;
  let lastEventAt = 0;
  let lastRoundAt = 0;
  let quietSince = 0;
  for (;;) {
    await sleep(40);
    while (seen < sse.events.length) {
      const e = sse.events[seen++];
      const payload = sanitize(e.payload);
      timeline.push({ t: e.at - t0, kind: 'live', payload });
      if (payload.kind === 'job') { actionJobs.add(payload.id); if (TERMINAL.has(payload.status)) terminalPending = true; }
      pending = true; lastEventAt = Date.now();
    }
    const now = Date.now();
    if (pending && now - lastEventAt >= 250 && now - lastRoundAt >= 500) {
      const terminal = terminalPending;
      pending = false; terminalPending = false;
      await round(timeline, t0, { terminal, actionJobs });
      lastRoundAt = Date.now();
      continue;
    }
    if (response && !busy() && !pending) {
      if (!quietSince) quietSince = now;
      if (now - quietSince >= 900) break;
    } else quietSince = 0;
    if (now - t0 > 180000) throw new Error(`操作 ${def.id} 超时`);
  }
  await req;
  const settledMs = Date.now() - t0;
  await round(timeline, t0, { final: true, actionJobs });
  timeline.sort((a, b) => a.t - b.t);
  if (response.status !== 200) say(`  ! ${def.id} 返回 ${response.status}：${JSON.stringify(response.data).slice(0, 200)}`);
  const to = await captureStage(def.stage, def.stageLabel);
  const action = {
    id: def.id, label: def.label, from, to,
    match: { method: def.method, path: def.path, bodyHint: def.bodyHint || {} },
    request: { method: def.method, path: def.path, ...(def.json !== undefined ? { body: sanitize(def.json) } : {}), ...(def.formSummary ? { multipart: def.formSummary } : {}) },
    status: response.status, response: storeBody(sanitize(response.data)), durationMs: response.at - t0, settledMs,
    jobs: [...actionJobs],
    timeline,
  };
  actions.push(action);
  say(`  → ${response.status}，${response.at - t0}ms 返回，${settledMs}ms 跑完；时间线 ${timeline.filter((e) => e.kind === 'live').length} 条推送 / ${timeline.filter((e) => e.kind === 'get').length} 次变化`);
  return { ...action, data: response.data };
}

// ---------------------------------------------------------------- 文件
const demoFiles = {};
function saveDemoFile(name, buffer) { writeFileSync(join(ROOT, 'files', name), buffer); return buffer; }

// ================================================================= 种子数据（阶段 s00 之前）
say('种子数据：账号、品牌、品牌商品、设计语言、项目');
await must('POST', '/api/auth/register', { json: { username: D.USER.username, password: D.USER.password, displayName: D.USER.displayName } });
await openLive();
for (const b of D.BRANDS) await must('POST', '/api/brands', { json: { name: b.name, url: b.url, medianPrice: b.medianPrice, audience: b.audience } });
{
  const { headers, rows } = D.brandProductRows();
  const csv = Buffer.from(toCsv(headers, rows));
  saveDemoFile(D.FILES.brandCsv, csv);
  demoFiles.brandCsv = D.FILES.brandCsv;
  await must('POST', '/api/brands/import', { form: fileForm({}, [{ buffer: csv, name: D.FILES.brandCsv, type: 'text/csv' }]) });
  await settle();
}
let brandList = (await must('GET', '/api/brands')).brands;
const brandId = (name) => brandList.find((b) => b.name === name)?.id;
demoFiles.brandLanguageCsvs = [];
for (const b of D.BRANDS) {
  const t = D.scoredRows(b.name);
  const csv = Buffer.from(toCsv(t.headers, t.rows));
  const name = D.FILES.brandLanguageCsv(b.name);
  saveDemoFile(name, csv);
  demoFiles.brandLanguageCsvs.push(name);
  await must('POST', `/api/brands/${brandId(b.name)}/language/import`, { form: fileForm({}, [{ buffer: csv, name, type: 'text/csv' }]) });
}
for (const b of D.BRANDS.filter((x) => x.tagInSeed)) {
  await must('POST', '/api/jobs', { json: { type: 'brand.tag', projectId: '', params: { brandIds: [brandId(b.name)], limit: 80 }, chain: false } });
  await settle();
}
// 新建项目：照首页「新建项目」表单的默认值（目标品牌 = 中位价 ≥ 门槛的品牌，漏斗阈值 = /api/config 的默认）
{
  const cfg = await must('GET', '/api/config');
  const { brands } = await must('GET', '/api/brands');
  const fu = cfg.funnel.defaults;
  const num = (v) => (v === '' || v == null ? null : Number(v));
  const body = {
    name: D.PROJECT.name, category: D.PROJECT.category, brandIds: brands.filter((b) => b.target).map((b) => b.id),
    params: {
      filter: { window: 90, topN: 1000, minSales: 1, minSales30d: 1, priceMin: null, priceMax: null },
      funnel: { priceMin: num(fu.priceMin), priceMax: num(fu.priceMax), priceGap: num(fu.priceGap), creatorsMin: num(fu.creatorsMin), listedDaysMin: num(fu.listedDaysMin), springMin: num(fu.springMin), badShareMax: num(fu.badShareMax), vetoHolidays: Boolean(fu.vetoHolidays), twoMediumToPool: Boolean(fu.twoMediumToPool), lateListingCutoff: fu.lateListingCutoff || '' },
      styleCodePrefix: 'QYFTK',
    },
  };
  const { project } = await must('POST', '/api/projects', { json: body });
  projectId = project.id;
}
brandList = (await must('GET', '/api/brands')).brands;
await settle();
await sleep(2300); // 等监控第一次查 Ego（health.egoOk）
const P = projectId;
await captureStage('s00-seed', '起点：6 个品牌都有设计语言画像（4 个打过标）、空项目');

// ================================================================= 操作
await runAction({ id: 'echotik-login-check', label: '检查 Echotik 登录', method: 'POST', path: '/api/host/ego/check', stage: 's01-echotik-checked', stageLabel: 'Echotik 登录检查通过' });

const saltId = brandId(D.BRAND_TO_TAG);
await runAction({ id: 'brand-tag', label: `给品牌「${D.BRAND_TO_TAG}」打标`, method: 'POST', path: '/api/jobs', json: { type: 'brand.tag', projectId: '', params: { brandIds: [saltId], limit: 80 }, chain: false }, bodyHint: { type: 'brand.tag' }, stage: 's02-brand-tagged', stageLabel: `${D.BRAND_TO_TAG} 的官网商品打完标` });

{
  const exportBuf = buildXlsx([D.exportSheet()]);
  saveDemoFile(D.FILES.exportXlsx, exportBuf);
  demoFiles.exportXlsx = D.FILES.exportXlsx;
  const form = fileForm({}, [{ buffer: exportBuf, name: D.FILES.exportXlsx, type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }]);
  form.append('chain', '1');
  await runAction({ id: 'import-export', label: '导入 EchoTik 官方导出表（50 条，自动推进到漏斗）', method: 'POST', path: `/api/projects/${P}/products/import`, form, formSummary: { fields: { chain: '1' }, files: [{ field: 'file', filename: D.FILES.exportXlsx, bytes: exportBuf.length, type: 'xlsx' }] }, bodyHint: {}, stage: 's03-imported', stageLabel: '导入 50 款并自动筛选 → 打标 → 归格 → 漏斗' });
}

let detailJobId = '';
{
  const project = (await must('GET', `/api/projects/${P}`)).project;
  const range = project.params.echotikDetail;
  const body = { target: 'top', start: range.start, end: range.end, chain: true, top: 3 };
  const r = await runAction({ id: 'detail-start', label: '采排名前 3 款的详情页（第 2 款遇到滑块）', method: 'POST', path: `/api/projects/${P}/echotik/detail`, json: body, bodyHint: { target: 'top' }, stage: 's04-detail-blocked', stageLabel: '详情采集停在「待人工处理」（滑块验证）' });
  detailJobId = r.data.job.id;
}
await runAction({ id: 'detail-resume', label: '处理完滑块，点「继续」', method: 'POST', path: `/api/jobs/${detailJobId}/resume`, bodyHint: {}, stage: 's05-detail-done', stageLabel: '详情采完（第 3 款每日销量部分），自动重跑漏斗' });

// 加入打样名单：漏斗页第一个品牌标签下「把筛出的稳妥/可做款加入打样名单」（confirm 点确定）
let selections = [];
{
  const project = (await must('GET', `/api/projects/${P}`)).project;
  const b0 = project.brandIds[0];
  const funnel = await must('GET', `/api/projects/${P}/funnel?brandId=${b0}&destination=&limit=600`);
  const picks = funnel.rows.filter((r) => ['稳妥款', '可做款', '待供应链审查', '保留'].includes(r.destination) && !r.selectionId).map((r) => r.productId);
  say(`  漏斗（${brandList.find((b) => b.id === b0)?.name}）可加入：${picks.join(', ')}`);
  if (picks.length !== 2 || picks[0] !== D.P1.id) say('  ! 可加入的款不是预期的 P1、P2，照页面逻辑全部加入');
  await runAction({ id: 'add-selections', label: '把漏斗筛出的 2 款加入打样名单', method: 'POST', path: `/api/projects/${P}/selections`, json: { productIds: picks, brandId: b0 }, bodyHint: { brandId: b0 }, stage: 's06-selections', stageLabel: '打样名单 2 款' });
  selections = (await must('GET', `/api/projects/${P}/selections`)).selections;
}
const S1 = selections.find((s) => s.productId === D.P1.id) || selections[0];
{
  const { headers, rows } = D.competitorRows();
  const csv = Buffer.from(toCsv(headers, rows));
  saveDemoFile(D.FILES.competitorCsv, csv);
  demoFiles.competitorCsv = D.FILES.competitorCsv;
  await runAction({ id: 'competitors-import', label: '导入竞品表', method: 'POST', path: `/api/selections/${S1.id}/competitors/import`, form: fileForm({}, [{ buffer: csv, name: D.FILES.competitorCsv, type: 'text/csv' }]), formSummary: { fields: {}, files: [{ field: 'file', filename: D.FILES.competitorCsv, bytes: csv.length, type: 'csv' }] }, bodyHint: {}, stage: 's07-competitors', stageLabel: `${S1.styleCode} 导入 ${rows.length} 个竞品` });
}
{
  const ctx = await must('GET', `/api/selections/${S1.id}`);
  const pr = ctx.selection.pricing || {};
  const n = (v) => (v === '' || v == null ? null : Number(v));
  const body = { price: n(pr.price ?? pr.suggestedPrice ?? ''), qualityCostCny: D.PRICING_INPUT.qualityCostCny, weightKg: n(pr.weightKg ?? 0.4), heightCm: n(pr.heightCm ?? 1.5), formula: pr.formula || 'P001' };
  await runAction({ id: 'pricing', label: '算价（P001，做好一件成本 ¥62）', method: 'POST', path: `/api/selections/${S1.id}/pricing`, json: body, bodyHint: {}, stage: 's08-priced', stageLabel: `${S1.styleCode} 定价 Go` });
}
await runAction({ id: 'asset-link', label: '加一条 TK 视频链接', method: 'POST', path: `/api/selections/${S1.id}/assets/link`, json: { kind: D.TK_VIDEO.kind, url: D.TK_VIDEO.url, label: D.TK_VIDEO.label }, bodyHint: { kind: 'video' }, stage: 's09-asset-link', stageLabel: '素材里有 1 条视频链接' });
await runAction({ id: 'copy-draft', label: '让大模型写卖点文案初稿', method: 'POST', path: '/api/jobs', json: { type: 'copy.generate', projectId: P, params: { selectionIds: [S1.id], force: true }, chain: false }, bodyHint: { type: 'copy.generate' }, stage: 's10-copy-draft', stageLabel: '文案初稿（大模型）' });
{
  const ctx = await must('GET', `/api/selections/${S1.id}`);
  const d = JSON.parse(JSON.stringify(ctx.dossier));
  const sp = d.sellingPoints;
  sp.evidence = sp.evidence || []; sp.priorities = sp.priorities || []; sp.mainImages = sp.mainImages || [];
  while (sp.mainImages.length < 9) sp.mainImages.push({});
  sp.detailModules = sp.detailModules || []; d.sizeChart = d.sizeChart || []; d.opsPack = d.opsPack || [];
  // 人工改两处：一句话定位换个词；好评共性补上
  sp.positioning.cn = String(sp.positioning.cn || '').replace('度假拍照很出片', '海边拍照很出片');
  d.reviews.好评共性 = '荷叶边遮小肚子、方领显瘦、印花上镜（4–5 星评论里反复出现）';
  await runAction({ id: 'copy-save', label: '改两处后保存文案', method: 'PUT', path: `/api/selections/${S1.id}/copy`, json: { dossier: { sellingPoints: sp, reviews: d.reviews, sizeChart: d.sizeChart, opsPack: d.opsPack, notes: d.notes } }, bodyHint: {}, stage: 's11-copy-saved', stageLabel: '文案已保存（合规检查通过）' });
}
// 溶图前：在打样名单「TK 素材与链接」上传 TK 参考图和大牌参考图（对照图要用），在溶图页保存大牌参考链接
{
  const tk = saveDemoFile(D.FILES.tkAsset, makePng(600, 800, [232, 118, 98], [246, 228, 210]));
  await runAction({ id: 'asset-upload-tk', label: '上传 TK 参考图', method: 'POST', path: `/api/selections/${S1.id}/assets`, form: fileForm({ kind: 'tk_image' }, [{ buffer: tk, name: D.FILES.tkAsset, type: 'image/png' }]), formSummary: { fields: { kind: 'tk_image' }, files: [{ field: 'file', filename: D.FILES.tkAsset, bytes: tk.length, type: 'png', width: 600, height: 800 }] }, bodyHint: { kind: 'tk_image' }, stage: 's12-asset-tk', stageLabel: '有 TK 参考图' });
  const br = saveDemoFile(D.FILES.brandAsset, makePng(640, 860, [204, 96, 84], [240, 214, 190]));
  await runAction({ id: 'asset-upload-brand', label: '上传大牌参考图', method: 'POST', path: `/api/selections/${S1.id}/assets`, form: fileForm({ kind: 'brand_image' }, [{ buffer: br, name: D.FILES.brandAsset, type: 'image/png' }]), formSummary: { fields: { kind: 'brand_image' }, files: [{ field: 'file', filename: D.FILES.brandAsset, bytes: br.length, type: 'png', width: 640, height: 860 }] }, bodyHint: { kind: 'brand_image' }, stage: 's13-asset-brand', stageLabel: '有大牌参考图' });
  demoFiles.assetImages = [D.FILES.tkAsset, D.FILES.brandAsset];
}
await runAction({ id: 'brand-refs', label: '保存大牌参考链接', method: 'PUT', path: `/api/selections/${S1.id}`, json: { brandRefs: [{ url: D.BRAND_REF.url, title: D.BRAND_REF.title, borrow: D.BRAND_REF.borrow }] }, bodyHint: { brandRefs: [{}] }, stage: 's14-brand-refs', stageLabel: '大牌参考链接已保存' });
let uploads = [];
{
  const files = D.FILES.refImages.map((name, i) => ({ buffer: saveDemoFile(name, makePng(64, 64, i ? [244, 186, 92] : [228, 112, 98])), name, type: 'image/png' }));
  demoFiles.refImages = D.FILES.refImages;
  const r = await runAction({ id: 'upload-refs', label: '溶图页上传 2 张参考图', method: 'POST', path: '/api/uploads', form: fileForm({}, files), formSummary: { fields: {}, files: files.map((f) => ({ field: 'file', filename: f.name, bytes: f.buffer.length, type: 'png', width: 64, height: 64 })) }, bodyHint: {}, stage: 's15-refs-uploaded', stageLabel: '参考图已上传' });
  uploads = r.data.uploads;
}
const pureCalls = [];
{
  const ctx = await must('GET', `/api/selections/${S1.id}`);
  const local = ctx.assets.filter((a) => a.localPath);
  const tk = local.find((a) => a.kind === 'tk_image');
  const brandImg = local.find((a) => a.kind === 'brand_image');
  const tray = [{ assetId: tk.id, label: '版型参考（TK 爆款）' }, { assetId: brandImg.id, label: '设计语言参考（大牌）' }, ...uploads.map((u, i) => ({ upload: u.upload, label: D.REF_LABELS[i] }))];
  const cfg = await must('GET', '/api/config');
  const buildBody = { template: 'fusion', fields: { ...ctx.fusionDefaults, ratio: '3:4', refRoles: tray.map((r) => r.label) } };
  const built = await http('POST', '/api/prompts/build', { json: buildBody });
  pureCalls.push({ note: '溶图页「按模板生成」：生成前录到的那一次', method: 'POST', path: '/api/prompts/build', body: sanitize(buildBody), status: built.status, response: storeBody(sanitize(built.data)) });
  // 选中一款、托盘里只有自动放进去的 TK 图和大牌图时，各模板「按模板生成」的结果
  for (const s of selections) {
    const c = await must('GET', `/api/selections/${s.id}`);
    const roles = [c.assets.find((a) => a.kind === 'tk_image' && a.localPath) && '版型参考（TK 爆款）', c.assets.find((a) => a.kind === 'brand_image' && a.localPath) && '设计语言参考（大牌）'].filter(Boolean);
    for (const template of Object.keys(cfg.promptTemplates)) {
      const body = { template, fields: { ...c.fusionDefaults, ratio: '3:4', refRoles: roles } };
      const r = await http('POST', '/api/prompts/build', { json: body });
      pureCalls.push({ note: `选中 ${s.styleCode}、默认托盘`, method: 'POST', path: '/api/prompts/build', body: sanitize(body), status: r.status, response: storeBody(sanitize(r.data)) });
    }
  }
  const body = { selectionId: S1.id, projectId: P, kind: 'fusion', prompt: built.data.prompt, count: 2, refs: tray.map((r) => JSON.parse(JSON.stringify({ assetId: r.assetId, generationId: r.generationId, upload: r.upload, url: r.url, label: r.label || '' }))), quality: '1K', ratio: '3:4' };
  await runAction({ id: 'generate', label: 'Seedream 生成 2 张（1K · 3:4）', method: 'POST', path: '/api/generations', json: body, bodyHint: { selectionId: S1.id }, stage: 's16-generated', stageLabel: '生成了 2 张溶图' });
}
let finalId = '';
{
  const { generations } = await must('GET', `/api/generations?selectionId=${S1.id}&limit=60`);
  finalId = generations.find((g) => g.status === 'done' && g.kind !== 'compare').id;
  await runAction({ id: 'set-final', label: '设为定稿', method: 'PUT', path: `/api/generations/${finalId}`, json: { isFinal: true }, bodyHint: { isFinal: true }, stage: 's17-final', stageLabel: '一张溶图定稿' });
}
{
  const ctx = await must('GET', `/api/selections/${S1.id}`);
  const tk = ctx.assets.find((a) => a.kind === 'tk_image' && a.localPath);
  const brandImg = ctx.assets.find((a) => a.kind === 'brand_image' && a.localPath);
  const sources = [`a:${tk.id}`, `a:${brandImg.id}`, `g:${finalId}`];
  const png = saveDemoFile(D.FILES.compare, makePng(800 * 3 + 24 * 4, 1066 + 90 + 60 + 24, [255, 255, 255], [243, 244, 239]));
  demoFiles.compare = D.FILES.compare;
  await runAction({ id: 'compare', label: '做对照图（TK | 大牌 | 溶图）', method: 'POST', path: '/api/generations/compare', form: fileForm({ selectionId: S1.id, sources: JSON.stringify(sources) }, [{ buffer: png, name: `${S1.styleCode}_fusion_compare.png`, type: 'image/png' }]), formSummary: { fields: { selectionId: S1.id, sources: JSON.stringify(sources) }, files: [{ field: 'file', filename: `${S1.styleCode}_fusion_compare.png`, bytes: png.length, type: 'png', width: 2496, height: 1240 }] }, bodyHint: { selectionId: S1.id }, stage: 's18-compare', stageLabel: '对照图完成，溶图三项齐全' });
}

// ================================================================= 附加：纯计算接口、下载、试采输出、图片
say('附加数据');
{
  const cfg = await must('GET', '/api/config');
  for (const quality of cfg.seedreamOptions.qualities) {
    for (const ratio of cfg.seedreamOptions.ratios) {
      const body = { quality, ratio };
      const r = await http('POST', '/api/seedream/size', { json: body });
      pureCalls.push({ note: '溶图页尺寸提示', method: 'POST', path: '/api/seedream/size', body, status: r.status, response: storeBody(r.data) });
    }
  }
}
const downloads = {};
for (const url of [`/api/projects/${P}/echotik/detail.xlsx?start=${D.DETAIL_RANGE.start}&end=${D.DETAIL_RANGE.end}&only=touched`, ...selections.flatMap((s) => [`/api/selections/${s.id}/dossier.xlsx`, `/api/selections/${s.id}/package.zip`]), '/api/diag/export?hours=24']) {
  const res = await http('GET', url, { raw: true });
  const buf = Buffer.from(await res.arrayBuffer());
  const cd = res.headers.get('content-disposition') || '';
  const star = cd.match(/filename\*=UTF-8''([^;]+)/i);
  downloads[recordKey('GET', url)] = { status: res.status, contentType: res.headers.get('content-type'), filename: star ? decodeURIComponent(star[1]) : (cd.match(/filename="([^"]+)"/) || [])[1] || '', bytes: buf.length };
}
// scripts/echotik-probe.mjs --detail <第 1 款>：用同一个假 Ego 跑真的脚本
const trialOutput = await new Promise((resolve) => {
  execFile(process.execPath, [join(APP_DIR, 'scripts', 'echotik-probe.mjs'), '--detail', D.P1.id], { cwd: APP_DIR, env: { ...process.env, EGO_COMMAND: fakeBin }, timeout: 60000 }, (error, stdout, stderr) => {
    try { resolve(JSON.parse(stdout)); } catch { resolve({ error: String(error?.message || stderr || 'probe failed') }); }
  });
});
if (trialOutput?.items?.[0]) trialOutput.elapsedSeconds = Math.round(trialOutput.items[0].elapsedMs / 1000) + 9; // 真机一款约 1 分钟（假 Ego 只跑了 1 秒）

// 图片：页面会显示的 /files/ 路径 → 尺寸（读保存下来的文件）
const images = {};
function addImage(path, file, kind, label) {
  if (!file || !existsSync(file)) return;
  const info = imageInfo(readFileSync(file));
  if (info) images[path] = { w: info.width, h: info.height, kind, label };
}
for (const s of selections) {
  const ctx = await must('GET', `/api/selections/${s.id}`);
  for (const a of ctx.assets) if (a.localPath) addImage(`/files/assets/${s.id}/${a.localPath}`, assetFile(app.paths, a), 'asset', a.kind === 'tk_image' ? 'TK 参考图' : a.kind === 'brand_image' ? '大牌参考图' : a.label || '素材');
}
for (const g of app.repo.listGenerations({ projectId: P, limit: 1000 })) {
  if (g.status !== 'done' || !g.outputPath) continue;
  addImage(`/files/generations/${g.id}`, g.outputPath, g.kind === 'compare' ? 'compare' : 'generation', g.kind === 'compare' ? `${S1.styleCode} 对照图` : `${S1.styleCode} 溶图${g.isFinal ? '（定稿）' : ''}`);
}
for (const u of uploads) addImage(u.url, join(app.paths.uploads, u.upload), 'upload', u.filename);
// 录到的 body 里出现的其他 /files/ 路径
for (const text of [JSON.stringify(bodies)]) for (const m of text.matchAll(/\/files\/[A-Za-z0-9_./%-]+/g)) if (!images[decodeURI(m[0])]) say(`  ! body 里有没登记的图片 ${m[0]}`);

// ================================================================= 写文件 + 自检
const auth = stages.at(-1).snapshot['GET /api/auth/status'];
const fixtures = {
  version: 1,
  generatedAt: new Date().toISOString(),
  user: bodies[auth],
  project: { id: P, name: D.PROJECT.name },
  bodies,
  stages,
  actions,
  images,
  extras: {
    trialOutput,
    demoFiles,
    pureCalls,
    pagePosts: pagePosts.filter((p, i, all) => all.findIndex((q) => q.path === p.path && JSON.stringify(q.body) === JSON.stringify(p.body)) === i).map((p) => ({ ...p, response: p.response && storeBody(sanitize(p.response)) })),
    downloads,
    pageLoadKeys: [...new Set([...pageLoadKeys.values()].flat())].sort(),
    notes: {
      keys: 'normKey(method, url)：demo/record/keys.mjs。任务详情 /api/jobs/:id 只按路径录（不带 after）。',
      skippedActions: 'funnel-run、grid-assign 没有单独录：导入时勾了「导入后自动推进」，筛选 → 打标 → 归格 → 漏斗已经串着跑完（在 import-export 的时间线里），详情采完又自动重跑了一次漏斗（在 detail-resume 里）。',
      extraActions: 'asset-upload-tk、asset-upload-brand、brand-refs 是为了对照图有 TK/大牌两张来源、溶图“三项齐全”加的。',
      sanitized: `body 里的数据目录换成了 ${FAKE_DATA_DIR}，主机名换成 ${FAKE_HOST}，/api/host/status 的 platform=darwin、urls=${FAKE_URLS.join(',')}`,
    },
  },
};
mkdirSync(dirname(OUT), { recursive: true });
const text = JSON.stringify(fixtures);
writeFileSync(OUT, text);

// 自检
const problems = [];
const pageKeysAll = new Set([...pageLoadKeys.values()].flat());
for (const s of stages) for (const k of pageLoadKeys.get(s.id) || []) if (!s.snapshot[k]) problems.push(`${s.id} 缺页面键 ${k}`);
const jobAt = (stageId, id) => bodies[stages.find((s) => s.id === stageId).snapshot[`GET /api/jobs/${id}`]]?.job;
if (jobAt('s04-detail-blocked', detailJobId)?.status !== 'blocked') problems.push('detail-start 之后任务不是 blocked');
if (jobAt('s05-detail-done', detailJobId)?.status !== 'done') problems.push('detail-resume 之后任务不是 done');
const sheet = bodies[stages.at(-1).snapshot[`GET /api/products/${D.P1.id}/detail`]];
if (!(sheet?.daily?.length === 183 && sheet.reviews?.length >= 30)) problems.push(`第 1 款详情：每日 ${sheet?.daily?.length}，评论 ${sheet?.reviews?.length}`);
const sheet3 = bodies[stages.at(-1).snapshot[`GET /api/products/${D.P3.id}/detail`]];
if (sheet3?.coverage?.daily_sales?.status !== 'partial') problems.push('第 3 款每日销量不是 partial');
if (text.includes('demo-key-not-real-0000')) problems.push('出现了 Key 原文');
if (text.includes(ROOT) || text.includes('/tmp/')) problems.push('出现了临时目录路径');
if (text.includes(os.hostname()) && os.hostname().length > 4) problems.push('出现了录制机器的主机名');
for (const a of actions) if (a.status !== 200) problems.push(`${a.id} 返回 ${a.status}`);

const size = statSync(OUT).size;
console.log('\n================ 录制结果 ================');
console.log(`文件 ${OUT}  ${(size / 1024 / 1024).toFixed(2)} MB；body ${Object.keys(bodies).length} 份；图片 ${Object.keys(images).length} 张；页面键 ${pageKeysAll.size} 个`);
console.log('阶段：');
for (const s of stages) console.log(`  ${s.id.padEnd(22)} ${String(Object.keys(s.snapshot).length).padStart(4)} 键  ${s.label}`);
console.log('操作：');
for (const a of actions) console.log(`  ${a.id.padEnd(20)} ${a.from} → ${a.to}  ${a.status}  ${String(a.durationMs).padStart(5)}ms / ${String(a.settledMs).padStart(5)}ms  推送 ${a.timeline.filter((e) => e.kind === 'live').length}，变化 ${a.timeline.filter((e) => e.kind === 'get').length}`);
const bySize = Object.entries(bodies).map(([h, b]) => [h, JSON.stringify(b).length]).sort((a, b) => b[1] - a[1]);
const keyOfHash = new Map();
for (const s of stages) for (const [k, h] of Object.entries(s.snapshot)) if (!keyOfHash.has(h)) keyOfHash.set(h, k);
for (const a of actions) for (const e of a.timeline) if (e.kind === 'get' && !keyOfHash.has(e.body)) keyOfHash.set(e.body, e.key);
const byPath = {};
for (const [h, n] of bySize) { const k = keyOfHash.get(h) || '(action/extra)'; const p = splitKey(k).path?.replace(/\/[a-z]_[0-9a-f]{16}/g, '/:id').replace(/\/\d{15,22}/g, '/:pid') || k; byPath[p] = (byPath[p] || 0) + n; }
console.log('体积大头：');
for (const [p, n] of Object.entries(byPath).sort((a, b) => b[1] - a[1]).slice(0, 10)) console.log(`  ${(n / 1024).toFixed(0).padStart(6)} KB  ${p}`);
if (problems.length) { console.log('\n自检问题：'); for (const p of problems) console.log(`  ✗ ${p}`); } else console.log('\n自检：通过');
console.log(`用时 ${((Date.now() - started) / 1000).toFixed(1)} 秒`);

sse.ctrl.abort();
await context?.close();
await browser.close();
app.stop();
await new Promise((r) => app.server.close(r));
app.store.close();
process.exit(problems.length ? 1 : 0);
