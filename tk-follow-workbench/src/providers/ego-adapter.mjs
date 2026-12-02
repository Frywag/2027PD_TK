// Ego Lite 适配层。骨架改编自 Frywag/1688-inquiry-agent 的 src/ego-adapter.mjs：
// 每个浏览器动作起一次 `ego-browser nodejs`，脚本从 stdin 进，最后一行带固定前缀的 JSON 回传；
// 同一个任务空间（窗口）的动作排队，不同窗口并行；窗口只开在账号绑定的浏览器配置里；
// 后台任务不抢人正在用的窗口。动作本身换成了 Echotik 的榜单、以图搜款、素材、销量趋势。
import { spawn } from 'node:child_process';
import { echotikKitFactory, echotikGate, compactEchotikProduct, echotikApiState, readEchotikTable, monthlyFromDaily, triggerPageRequest, fetchProductPage } from './echotik-page.mjs';

export const RESULT_MARKER = '__EGO_RESULT__';
const KIT_VERSION = 3;

export function parseEgoResult(output) {
  const line = String(output || '').split(/\r?\n/).filter((item) => item.startsWith(RESULT_MARKER)).at(-1);
  if (!line) throw new Error(`ego-browser 未返回结构化结果：${String(output || '').slice(-500)}`);
  return JSON.parse(line.slice(RESULT_MARKER.length));
}

export function createKeyedLock() {
  const tails = new Map();
  return async function withLock(key, fn) {
    const name = String(key || '__default__');
    const previous = tails.get(name) || Promise.resolve();
    let release;
    const current = new Promise((resolve) => { release = resolve; });
    const next = previous.catch(() => {}).then(() => current);
    tails.set(name, next);
    await previous.catch(() => {});
    try { return await fn(); } finally {
      release();
      if (tails.get(name) === next) tails.delete(name);
    }
  };
}

const ERROR_TEXT = [
  [/EGO_PROFILE_MISMATCH/, 'EGO_PROFILE_MISMATCH：这个窗口不在你账号绑定的 Ego 浏览器配置里，已停下。请到「账号」页核对 Ego 浏览器配置。'],
  [/EGO_PROFILE_UNSUPPORTED/, 'EGO_PROFILE_UNSUPPORTED：这版 Ego Lite 不能按浏览器配置建窗口。请升级 Ego Lite，或在「账号」页把 Ego 配置留空。'],
  [/USER_CONTROL/, 'USER_CONTROL：这个 Ego 窗口正由人在操作，后台任务先跳过，稍后再试。'],
  [/ECHOTIK_LOGIN_REQUIRED/, 'ECHOTIK_LOGIN_REQUIRED：Echotik 没有登录。请在主机的 Ego Lite 里打开 echotik.live 登录（一个账号只能在一处登录），然后点「继续」。'],
  [/ECHOTIK_CAPTCHA/, 'ECHOTIK_CAPTCHA：Echotik 弹出了验证。请在主机的 Ego Lite 里手动处理，然后点「继续」。系统不会自动拖滑块。'],
  [/ECHOTIK_QUOTA/, 'ECHOTIK_QUOTA：Echotik 今天的访问量已用完，明天再继续。'],
  [/ECHOTIK_RATE_LIMITED/, 'ECHOTIK_RATE_LIMITED：Echotik 提示访问频次异常（10008），已停下。休息 10 分钟以上再继续。'],
  [/ECHOTIK_HEADERS_NOT_CAPTURED/, 'ECHOTIK_HEADERS_NOT_CAPTURED：没拿到页面自己的接口请求头，可能页面改版了。请跑 scripts/echotik-probe.mjs 看一下。'],
  [/ENOENT|not found|command not found/i, '找不到 ego-browser 命令。请确认 Mac 主机上装了 Ego Lite 并启用了命令行工具；后台服务的 PATH 由安装脚本写入。'],
];

export function friendlyEgoError(raw) {
  const text = String(raw || '').replace(/\s+/g, ' ').trim();
  for (const [pattern, message] of ERROR_TEXT) if (pattern.test(text)) return message + (/（[^）]*）/.test(text) && /PROFILE/.test(text) ? text.match(/（[^）]*）/)[0] : '');
  return text.slice(0, 600) || 'ego-browser 出错';
}

/** 错误码（给任务决定是停下等人、稍后重试还是直接失败）。 */
export function egoErrorCode(message = '') {
  const m = String(message).match(/\b(EGO_PROFILE_MISMATCH|EGO_PROFILE_UNSUPPORTED|USER_CONTROL|ECHOTIK_LOGIN_REQUIRED|ECHOTIK_CAPTCHA|ECHOTIK_QUOTA|ECHOTIK_RATE_LIMITED|ECHOTIK_HEADERS_NOT_CAPTURED)\b/);
  if (m) return m[1];
  if (/找不到 ego-browser/.test(message)) return 'EGO_MISSING';
  if (/超时/.test(message)) return 'EGO_TIMEOUT';
  return 'EGO_ERROR';
}

function profileGuardSource(payload) {
  if (!payload.profileId) return '';
  return `
{
  const spaceName = payload.taskSpace;
  const findSpace = async () => (await listTaskSpaces()).find((item) => item.name === spaceName);
  let space = await findSpace();
  if (!space) {
    if (typeof taskSpace !== 'function') throw new Error('EGO_PROFILE_UNSUPPORTED');
    await taskSpace(spaceName, { profileId: payload.profileId });
    space = await findSpace();
  }
  const actual = space ? String(space.profileId ?? space.profile ?? '') : '';
  if (!space || actual !== String(payload.profileId)) {
    throw new Error('EGO_PROFILE_MISMATCH（窗口「' + spaceName + '」在配置「' + (actual || '未知') + '」里，账号绑定的是「' + payload.profileId + '」）');
  }
}`;
}

const TAKE_CONTROL = `
try {
  const spaces = await listTaskSpaces();
  const current = spaces.find((item) => item.id === task.id || item.name === task.name);
  if (current && payload.background && ['user', 'agentDelegatedToUser'].includes(current.ownership)) {
    throw new Error('USER_CONTROL: the user is controlling this task space');
  }
  if (current && current.ownership === 'user') await claimTaskSpace(task.id);
} catch (error) {
  if (/USER_CONTROL/.test(String((error && error.message) || error))) throw error;
}
await takeOverTaskSpace(task.id);
`;

// 外层 Ego 脚本里用的公共函数：工作标签（一个窗口只用一个 echotik 标签来回跳）、送函数进页面执行、页面任务包。
function helpersSource(payload) {
  return `
const ECHOTIK = ${JSON.stringify(payload.echotikBase || 'https://echotik.live')};
const tabIdOf = (tab) => (tab == null ? null : typeof tab === 'object' ? (tab.id ?? tab.targetId ?? tab.tabId ?? null) : tab);
const tabUrlOf = (tab) => String((tab && (tab.url || tab.href || tab.location)) || '');
async function safeTabs() { try { return (await listTabs()) || []; } catch (_) { return []; } }
const call = (fn, ...args) => js('(' + fn + ')(' + args.map((a) => JSON.stringify(a)).join(',') + ')');
const kitFactorySource = ${JSON.stringify(String(echotikKitFactory))};
const gateSource = ${JSON.stringify(String(echotikGate))};
const triggerSource = ${JSON.stringify(String(triggerPageRequest))};
const productPageSource = ${JSON.stringify(String(fetchProductPage))};
const kitInstall = '(() => { if (window.__tkfKit && window.__tkfKit.v === ${KIT_VERSION}) return true; const kit = (' + kitFactorySource + ')(); kit.v = ${KIT_VERSION}; window.__tkfKit = kit; return true; })()';
async function echotikTab(path) {
  const target = ECHOTIK + path;
  const tabs = (await safeTabs()).filter((t) => tabUrlOf(t).startsWith(ECHOTIK));
  if (!tabs.length) { await openOrReuseTab(target, { wait: true, timeout: 40 }); return { reused: false }; }
  const keep = tabs[0];
  const id = tabIdOf(keep);
  await switchTab(id != null ? id : keep);
  for (const extra of tabs.slice(1, 10)) {
    try { if (typeof closeTab === 'function') await closeTab(tabIdOf(extra)); } catch (_) {}
  }
  const here = (await pageInfo()) || {};
  if (!payload.forceReload && String(here.url || '').startsWith(target)) return { reused: true, reloaded: false };
  await gotoAndWait(target, { timeout: 40, settle: 2 });
  return { reused: true, reloaded: true };
}
async function gate() {
  let g = null;
  try { g = await js('(' + gateSource + ')()'); } catch (_) { return null; }
  result.gate = g;
  if (!g) return null;
  if (g.captcha) throw new Error('ECHOTIK_CAPTCHA（' + g.url + '）');
  if (g.quota) throw new Error('ECHOTIK_QUOTA');
  if (g.rate) throw new Error('ECHOTIK_RATE_LIMITED');
  if (g.login) throw new Error('ECHOTIK_LOGIN_REQUIRED');
  return g;
}
async function pageTask(key, callSource, seconds) {
  await js(kitInstall);
  await js('window.__tkfKit.start(' + JSON.stringify(key) + ', () => ' + callSource + ')');
  for (let i = 0; i < seconds * 2; i++) {
    const t = await js('(window.__tkfKit && window.__tkfKit.tasks[' + JSON.stringify(key) + ']) || { state: "lost" }');
    if (t && t.state !== 'running') return t;
    await wait(0.5);
  }
  return { state: 'timeout' };
}
// 拿到页面自己调接口时用的请求头：先看任务包有没有记到；没有就点一下翻页，让页面自己发一次请求。
async function ensureHeaders() {
  await js(kitInstall);
  let info = await js('({ has: Boolean(window.__tkfKit.headers && window.__tkfKit.headers.authorization), source: window.__tkfKit.headerSource, storage: Boolean(window.__tkfKit.storageToken()) })');
  if (info && (info.has || info.storage)) return info;
  const clicked = await js('(' + triggerSource + ')()');
  for (let i = 0; i < 16; i++) {
    await wait(0.5);
    info = await js('({ has: Boolean(window.__tkfKit.headers && window.__tkfKit.headers.authorization), source: window.__tkfKit.headerSource, storage: Boolean(window.__tkfKit.storageToken()) })');
    if (info && (info.has || info.storage)) return { ...info, clicked };
  }
  return { ...(info || {}), clicked, has: false };
}
`;
}

const ACTIONS = {
  status: () => `
result.page = await pageInfo();
result.functions = { ${['listTaskSpaces', 'profiles', 'taskSpace', 'listTabs', 'switchTab', 'closeTab', 'openOrReuseTab', 'gotoAndWait', 'pageInfo', 'js', 'wait', 'scrollBy', 'uploadFile'].map((n) => `${n}: typeof ${n} === 'function'`).join(', ')} };
`,
  profiles: () => `
result.profiles = typeof profiles === 'function' ? await profiles() : [];
result.spaces = (await listTaskSpaces()).map((s) => ({ id: s.id, name: s.name, ownership: s.ownership, profileId: String(s.profileId ?? s.profile ?? ''), profileName: s.profileName || '' }));
`,
  'echotik-check': () => `
result.tab = await echotikTab('/products');
await wait(2);
const g = await js('(' + gateSource + ')()');
result.gate = g;
result.page = await pageInfo();
result.loggedIn = Boolean(g && g.loggedIn && !g.blocked);
`,
  // 商品榜：在页面里带上页面自己的请求头逐页调 /api/v1/data/products。一次动作翻 payload.pages 页，服务端循环调用。
  'echotik-ranking': () => `
const compactSource = ${JSON.stringify(String(compactEchotikProduct))};
const stateSource = ${JSON.stringify(String(echotikApiState))};
result.tab = await echotikTab(payload.listPath || '/products');
await wait(result.tab.reloaded === false ? 0.5 : 3);
await gate();
result.headers = await ensureHeaders();
if (!result.headers.has && !result.headers.storage) {
  const table = await js('(' + ${JSON.stringify(String(readEchotikTable))} + ')()');
  result.fallback = 'dom';
  result.table = table;
  if (!table.rows.length) throw new Error('ECHOTIK_HEADERS_NOT_CAPTURED');
} else {
  const q = payload.query || {};
  const pages = [];
  for (let page = payload.startPage; page < payload.startPage + payload.pages; page++) {
    const params = new URLSearchParams({ page: String(page), per_page: String(q.perPage || 50), order: q.order || 'total_sale_nd_cnt', sort: 'desc', dateRange: String(q.dateRange || 30), keyword: q.keyword || '' });
    if (q.categoryId) params.set(q.categoryParam || 'product_categories', String(q.categoryId));
    for (const [k, v] of Object.entries(q.extra || {})) params.set(k, String(v));
    const path = '/api/v1/data/products?' + params.toString();
    const t = await pageTask('rank-' + page, 'window.__tkfKit.api(' + JSON.stringify(path) + ', { paceMs: ' + Number(payload.paceMs || 1000) + ' }).then((r) => { const s = (' + stateSource + ')(r); return { state: s, status: r.status, code: r.code, msg: r.msg, meta: r.meta, rows: Array.isArray(r.data) ? r.data.map(' + compactSource + ').filter(Boolean) : [] }; })', 40);
    if (t.state !== 'done') { pages.push({ page, error: t.error || t.state }); break; }
    const v = t.value;
    if (v.state === 'rate') throw new Error('ECHOTIK_RATE_LIMITED');
    if (v.state === 'quota') throw new Error('ECHOTIK_QUOTA');
    if (v.state === 'login') throw new Error('ECHOTIK_LOGIN_REQUIRED');
    pages.push({ page, status: v.status, code: v.code, msg: v.msg, meta: v.meta, rows: v.rows });
    if (v.state !== 'ok' || !v.rows.length) break;
    const last = v.meta && (v.meta.last_page || v.meta.lastPage);
    if (last && page >= last) { result.lastPage = last; break; }
  }
  result.pages = pages;
}
await gate().catch((e) => { result.gateAfter = String(e.message || e); });
`,
  // 以图搜款：上传图片（<2MB 原样上传），再按图片地址查相似商品。
  'echotik-image-search': () => `
const compactSource = ${JSON.stringify(String(compactEchotikProduct))};
const stateSource = ${JSON.stringify(String(echotikApiState))};
result.tab = await echotikTab('/products');
await wait(2);
await gate();
result.headers = await ensureHeaders();
const up = await pageTask('upload', \`(async () => {
  const raw = atob(\${JSON.stringify(payload.imageBase64 || '')});
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  const fd = new FormData();
  fd.append('file', new File([bytes], 'reference.jpg', { type: \${JSON.stringify(payload.mime || 'image/jpeg')} }));
  const r = await window.__tkfKit.api('/api/v1/tools/image/upload', { method: 'POST', body: fd, paceMs: 1200 });
  return { status: r.status, code: r.code, msg: r.msg, url: typeof r.data === 'string' ? r.data : (r.data && r.data.url) || '' };
})()\`, 40);
result.upload = up.state === 'done' ? up.value : { error: up.error || up.state };
if (!result.upload.url) throw new Error('图片上传到 Echotik 失败：' + JSON.stringify(result.upload).slice(0, 200));
const pages = [];
for (let page = 1; page <= (payload.pages || 1); page++) {
  const params = new URLSearchParams({ page: String(page), per_page: String(payload.perPage || 30), dateRange: String(payload.dateRange || 90), order: 'total_sale_nd_cnt', sort: 'desc', image: result.upload.url, keyword: payload.keyword || '' });
  const path = '/api/v1/data/products?' + params.toString();
  const t = await pageTask('img-' + page, 'window.__tkfKit.api(' + JSON.stringify(path) + ', { paceMs: 1200 }).then((r) => ({ state: (' + stateSource + ')(r), status: r.status, code: r.code, msg: r.msg, meta: r.meta, rows: Array.isArray(r.data) ? r.data.map(' + compactSource + ').filter(Boolean) : [] }))', 40);
  if (t.state !== 'done') { pages.push({ page, error: t.error || t.state }); break; }
  if (t.value.state === 'rate') throw new Error('ECHOTIK_RATE_LIMITED');
  if (t.value.state === 'login') throw new Error('ECHOTIK_LOGIN_REQUIRED');
  pages.push({ page, ...t.value });
  if (t.value.state !== 'ok' || !t.value.rows.length) break;
}
result.pages = pages;
`,
  // 单款素材和销量趋势：视频列表、详情页里的图片、近一年日销量（汇总成月）。
  'echotik-product-media': () => `
const monthlySource = ${JSON.stringify(String(monthlyFromDaily))};
result.tab = await echotikTab('/products');
await wait(1.5);
await gate();
result.headers = await ensureHeaders();
const items = [];
for (const pid of payload.productIds || []) {
  const item = { pid };
  const videos = await pageTask('v-' + pid, 'window.__tkfKit.api(' + JSON.stringify('/api/v1/data/products/' + pid + '/videos?page=1&per_page=' + (payload.videoLimit || 20) + '&sort=desc&order=sales') + ', { paceMs: 1200 })', 40);
  item.videos = videos.state === 'done' ? videos.value : { error: videos.error || videos.state };
  const html = await pageTask('h-' + pid, '(' + productPageSource + ')(' + JSON.stringify(pid) + ')', 40);
  item.page = html.state === 'done' ? html.value : { error: html.error || html.state };
  if (payload.trend) {
    const end = Math.floor(Date.now() / 1000);
    const start = end - 365 * 86400;
    const path = '/api/v1/data/products/' + pid + '/analysis?tag=basic.sales.trending&indicator=total_sale_cnt&dateRange=&start_time=' + start + '&end_time=' + end;
    const tr = await pageTask('t-' + pid, 'window.__tkfKit.api(' + JSON.stringify(path) + ', { paceMs: 1200 }).then((r) => ({ status: r.status, code: r.code, msg: r.msg, sample: JSON.stringify(r.data).slice(0, 300), monthly: (' + monthlySource + ')(Array.isArray(r.data) ? r.data : (r.data && (r.data.list || r.data.trend || r.data.items)) || []) }))', 40);
    item.trend = tr.state === 'done' ? tr.value : { error: tr.error || tr.state };
  }
  items.push(item);
}
result.items = items;
`,
};

export function buildActionScript(action, payload = {}) {
  const body = ACTIONS[action];
  if (!body) throw new Error(`unsupported ego action: ${action}`);
  const head = `
const payload = ${JSON.stringify(payload)};
${profileGuardSource(payload)}
const task = await useOrCreateTaskSpace(payload.taskSpace);
${action === 'profiles' ? '' : TAKE_CONTROL}
const result = { ok: true, action: ${JSON.stringify(action)}, taskSpaceId: task.id };
${helpersSource(payload)}
`;
  return `${head}\n${body(payload)}\ncliLog('${RESULT_MARKER}' + JSON.stringify(result));`;
}

export function createEgoAdapter({
  command = 'ego-browser',
  timeoutMs = 60_000,
  defaultSpace = 'tkf-runtime',
  echotikBase = 'https://echotik.live',
  execute = null,                 // 测试时注入，替代真的 ego-browser
  profileForSpace = () => '',
  onOk = () => {},
  onFailure = () => {},
  disabled = false,
} = {}) {
  const withLock = createKeyedLock();

  function spawnBrowser(action, script, budget) {
    return new Promise((resolve, reject) => {
      let child;
      try { child = spawn(command, ['nodejs'], { stdio: ['pipe', 'pipe', 'pipe'] }); } catch (error) { reject(new Error(friendlyEgoError(error.message))); return; }
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => { child.kill('SIGTERM'); reject(new Error(`ego-browser ${action} 超时（${Math.round(budget / 1000)} 秒）`)); }, budget);
      child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
      child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
      child.on('error', (error) => { clearTimeout(timer); reject(new Error(friendlyEgoError(error.message))); });
      child.on('close', (code) => {
        clearTimeout(timer);
        const combined = [stdout, stderr].filter(Boolean).join('\n');
        if (code !== 0) return reject(new Error(friendlyEgoError(combined || `ego-browser exited ${code}`)));
        try { resolve(parseEgoResult(combined)); } catch (error) { reject(new Error(friendlyEgoError(error.message))); }
      });
      child.stdin.on('error', () => {});
      child.stdin.end(`${script}\n`);
    });
  }

  async function run(action, payload = {}, options = {}) {
    if (disabled && !execute) throw new Error('EGO_DISABLED：这台机器上没有启用 Ego Lite（.env 里 EGO_DISABLED=1）。');
    const space = payload.taskSpace || defaultSpace;
    const profileId = action === 'profiles' ? '' : String(profileForSpace(space) || '');
    const next = { ...payload, taskSpace: space, echotikBase, ...(profileId ? { profileId } : {}) };
    return withLock(space, async () => {
      try {
        const out = execute ? await execute(action, next, options) : await spawnBrowser(action, buildActionScript(action, next), Number(options.timeoutMs || timeoutMs));
        onOk(action);
        return out;
      } catch (error) {
        onFailure(action, error);
        throw error;
      }
    });
  }

  return {
    run,
    status: (o = {}) => run('status', { taskSpace: o.taskSpace }, { timeoutMs: 20_000 }),
    profiles: () => run('profiles', { taskSpace: `${defaultSpace}-probe` }, { timeoutMs: 20_000 }),
    echotikCheck: (o = {}) => run('echotik-check', { taskSpace: o.taskSpace, background: o.background }, { timeoutMs: 90_000 }),
    echotikRanking: (o) => run('echotik-ranking', o, { timeoutMs: 60_000 + (o.pages || 1) * 45_000 }),
    echotikImageSearch: (o) => run('echotik-image-search', o, { timeoutMs: 240_000 }),
    echotikProductMedia: (o) => run('echotik-product-media', o, { timeoutMs: 60_000 + (o.productIds || []).length * 90_000 }),
  };
}
