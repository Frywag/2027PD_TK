// Ego Lite 适配层。骨架改编自 Frywag/1688-inquiry-agent 的 src/ego-adapter.mjs：
// 每个浏览器动作起一次 `ego-browser nodejs`，脚本从 stdin 进，最后一行带固定前缀的 JSON 回传；
// 同一个任务空间（窗口）的动作排队，不同窗口并行；窗口只开在账号绑定的浏览器配置里；
// 后台任务不抢人正在用的窗口。动作本身换成了 Echotik 的榜单、以图搜款、素材、销量趋势。
import { catalogExtractor, shopifyInPage } from './brand-browser.mjs';
import { spawnCli, killTree } from '../lib/spawn-cli.mjs';
import { echotikKitFactory, echotikGate, compactEchotikProduct, echotikApiState, readEchotikTable, monthlyFromDaily, triggerPageRequest, fetchProductPage } from './echotik-page.mjs';
import { buildDetailScript, ITEM_MARKER, LOG_MARKER } from './echotik-detail.mjs';

export const RESULT_MARKER = '__EGO_RESULT__';
const KIT_VERSION = 3;

export function parseEgoResult(output) {
  const line = String(output || '').split(/\r?\n/).filter((item) => item.startsWith(RESULT_MARKER)).at(-1);
  if (!line) throw new Error(`ego-browser 未返回结构化结果：${String(output || '').slice(-500)}`);
  return JSON.parse(line.slice(RESULT_MARKER.length));
}

/**
 * 送进页面执行：用浏览器自己的同源 Cookie 取图，缩到 side 以内转 JPEG，返回 base64。
 * 给 403 防盗链站点的图片下载做兜底（例如 Madewell：服务端 fetch 403，但 Ego 真浏览器能取到）。
 * 不能引用外部变量；结果写进 window.__tkfImg，外面轮询。
 */
export function brandImageGrab(u, side) {
  window.__tkfImg = { state: 'running' };
  (async () => {
    const toJpeg = (source, w, h) => {
      const long = Math.max(w, h) || 0;
      const scale = long > side ? side / long : 1;
      const cw = Math.max(1, Math.round(w * scale));
      const ch = Math.max(1, Math.round(h * scale));
      const c = document.createElement('canvas');
      c.width = cw; c.height = ch;
      const g = c.getContext('2d');
      g.fillStyle = '#fff'; g.fillRect(0, 0, cw, ch);
      g.drawImage(source, 0, 0, cw, ch);
      return c.toDataURL('image/jpeg', 0.85);
    };
    let lastError = '';
    let dataUrl = '';
    let width = 0, height = 0, mime = 'image/jpeg';
    try {
      const r = await fetch(u, { credentials: 'include', cache: 'no-store' });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const blob = await r.blob();
      if (!/^image\//i.test(blob.type || '')) throw new Error(`not-image:${blob.type || ''}`);
      try {
        const bmp = await createImageBitmap(blob);
        width = bmp.width; height = bmp.height;
        dataUrl = toJpeg(bmp, width, height);
      } catch (_) {
        width = 1; height = 1; mime = blob.type || 'application/octet-stream';
        dataUrl = await new Promise((resolve, reject) => {
          const fr = new FileReader();
          fr.onload = () => resolve(String(fr.result || ''));
          fr.onerror = () => reject(fr.error || new Error('FileReader failed'));
          fr.readAsDataURL(blob);
        });
      }
    } catch (error) {
      lastError = String((error && error.message) || error);
    }
    if (!dataUrl) {
      // 有些站的图片接口只认页面 <img> 的请求方式（fetch 会 404）：用真图片元素加载，再画到同源 canvas 导出
      const img = await new Promise((resolve) => {
        const im = new Image();
        im.onload = () => resolve(im);
        im.onerror = () => resolve(null);
        im.src = u;
      });
      if (!img) throw new Error(lastError || 'image-load-failed');
      width = img.naturalWidth || 0;
      height = img.naturalHeight || 0;
      if (!width || !height) throw new Error('image-size-0');
      dataUrl = toJpeg(img, width, height);
    }
    const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
    return { ok: true, mime, width, height, bytes: base64.length, base64 };
  })().then(
    (value) => { window.__tkfImg = { state: 'done', value }; },
    (error) => { window.__tkfImg = { state: 'error', error: String((error && error.message) || error) }; },
  );
  return true;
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
  [/USER_CONTROL/, 'USER_CONTROL：这个 Ego 窗口正由人在操作，后台任务已停下，不会去抢窗口。人用完后点「继续」再接着跑。'],
  [/EGO_API_UNSUPPORTED/, 'EGO_API_UNSUPPORTED：这台主机上的 Ego Lite 没有 2.0 接口（taskSpace / task.page），请升级 Ego Lite'],
  [/EGO_SPACE_NOT_FOUND/, 'EGO_SPACE_NOT_FOUND：Ego Lite 里没有开着这个编号的任务空间。请在 Ego Lite 里打开它（或不填空间编号，用自己的采集窗口），然后点「继续」。'],
  [/ECHOTIK_PAGE_CHANGED/, 'ECHOTIK_PAGE_CHANGED：详情页的页面结构和采集脚本对不上（日历、趋势图、评论表，或连续 3 款没采到），已停下并把窗口交还。请在 Ego Lite 里看一眼这款商品的详情页是否正常显示，确认后点「继续」。'],
  [/ECHOTIK_LOGIN_REQUIRED/, 'ECHOTIK_LOGIN_REQUIRED：Echotik 没有登录。请在主机的 Ego Lite 里打开 echotik.live 登录（一个账号只能在一处登录），然后点「继续」。'],
  [/ECHOTIK_CAPTCHA/, 'ECHOTIK_CAPTCHA：Echotik 弹出了验证。请在主机的 Ego Lite 里手动处理，然后点「继续」。系统不会自动拖滑块。'],
  [/ECHOTIK_QUOTA/, 'ECHOTIK_QUOTA：Echotik 今天的访问量已用完，明天再继续。'],
  [/ECHOTIK_RATE_LIMITED/, 'ECHOTIK_RATE_LIMITED：Echotik 提示访问频次异常（10008），已停下。休息 10 分钟以上再继续。'],
  [/ECHOTIK_HEADERS_NOT_CAPTURED/, 'ECHOTIK_HEADERS_NOT_CAPTURED：没拿到页面自己的接口请求头，可能页面改版了。请跑 scripts/echotik-probe.mjs 看一下。'],
  [/ENOENT|not found|command not found|not recognized|不是内部或外部命令/i, '找不到 ego-browser 命令。请确认主机上装了 Ego Lite 并启用了命令行工具；安装脚本会找到它的位置写进 .env 的 EGO_COMMAND（也可以手动填完整路径）。'],
];

// 这些错误码后面跟着工具包的原始报错，保留下来给人看（例如 Not confirmed on page: chart refreshed for selected range）
const KEEP_DETAIL = /\b(ECHOTIK_PAGE_CHANGED|EGO_SPACE_NOT_FOUND|EGO_API_UNSUPPORTED)\b[：:]?\s*(?:Error:\s*)?([^\n]{0,300})/;

export function friendlyEgoError(raw) {
  const text = String(raw || '').replace(/\s+/g, ' ').trim();
  for (const [pattern, message] of ERROR_TEXT) {
    if (!pattern.test(text)) continue;
    if (/（[^）]*）/.test(text) && /PROFILE/.test(text)) return message + text.match(/（[^）]*）/)[0];
    const detail = KEEP_DETAIL.exec(String(raw || ''));
    if (detail && pattern.source.includes(detail[1]) && detail[2].trim()) return `${message}原始信息：${detail[2].trim().slice(0, 300)}`;
    return message;
  }
  return text.slice(0, 600) || 'ego-browser 出错';
}

/** 错误码（给任务决定是停下等人、稍后重试还是直接失败）。 */
export function egoErrorCode(message = '') {
  const m = String(message).match(/\b(EGO_PROFILE_MISMATCH|EGO_PROFILE_UNSUPPORTED|USER_CONTROL|ECHOTIK_LOGIN_REQUIRED|ECHOTIK_CAPTCHA|ECHOTIK_QUOTA|ECHOTIK_RATE_LIMITED|ECHOTIK_HEADERS_NOT_CAPTURED|ECHOTIK_PAGE_CHANGED|EGO_API_UNSUPPORTED|EGO_SPACE_NOT_FOUND)\b/);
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

// Ego 2.0 对象接口（详情页采集要用）：全局 taskSpace，任务对象上的 tabs/page/adopt/pages/newPage/finish/handOff/waitForControl
export const EGO_V2_TASK_METHODS = ['tabs', 'page', 'adopt', 'pages', 'newPage', 'finish', 'handOff', 'waitForControl'];
const V2_PROBE = `
result.v2 = { ${['taskSpace', 'listTaskSpaces', 'claimTaskSpace', 'takeOverTaskSpace'].map((n) => `${n}: typeof ${n} === 'function'`).join(', ')} };
if (result.v2.taskSpace) {
  try {
    const t2 = await taskSpace(payload.taskSpace);
    result.v2.task = Object.fromEntries(${JSON.stringify(EGO_V2_TASK_METHODS)}.map((n) => [n, Boolean(t2) && typeof t2[n] === 'function']));
  } catch (error) { result.v2.error = String((error && error.message) || error).slice(0, 200); }
}
`;

/** status 动作的回包 → Ego 接口支持情况（主机页显示；详情页采集需要 detailReady）。 */
export function egoApiSupport(status = {}) {
  const v2 = status?.v2 || {};
  const task = v2.task || {};
  const missing = [];
  for (const n of ['taskSpace', 'listTaskSpaces']) if (!v2[n]) missing.push(n);
  if (!task.page && !task.adopt) missing.push('task.page');
  if (!task.tabs && !task.pages) missing.push('task.tabs / task.pages');
  for (const n of ['finish', 'handOff']) if (!task[n]) missing.push(`task.${n}`);
  return {
    detailReady: Boolean(v2.taskSpace && v2.listTaskSpaces && (task.page || task.adopt) && (task.tabs || task.pages) && task.finish && task.handOff),
    v2: { taskSpace: Boolean(v2.taskSpace), listTaskSpaces: Boolean(v2.listTaskSpaces), claimTaskSpace: Boolean(v2.claimTaskSpace), takeOverTaskSpace: Boolean(v2.takeOverTaskSpace), task: Object.fromEntries(EGO_V2_TASK_METHODS.map((n) => [n, Boolean(task[n])])) },
    legacy: Boolean(status?.legacy ?? status?.functions?.js),
    missing,
    error: v2.error || '',
  };
}

const ACTIONS = {
  status: () => `
result.page = typeof pageInfo === 'function' ? await pageInfo() : null;
result.functions = { ${['listTaskSpaces', 'profiles', 'taskSpace', 'listTabs', 'switchTab', 'closeTab', 'openOrReuseTab', 'gotoAndWait', 'pageInfo', 'js', 'wait', 'scrollBy', 'uploadFile'].map((n) => `${n}: typeof ${n} === 'function'`).join(', ')} };
${V2_PROBE}`,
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
  // 品牌官网（服务器直连被拦 / 不是 Shopify）：真实浏览器打开连衣裙类目页，在页面里读商品；按翻页参数翻页、滚动加载，
  // 某一页没有新款就停。Shopify 站（直连被拦）再在页面里调 products.json 拿完整数据（尺码有货）。用完关掉这个站的标签。
  'brand-catalog': () => `
const extractorSource = ${JSON.stringify(String(catalogExtractor))};
const shopSource = ${JSON.stringify(String(shopifyInPage))};
const origin = new URL(payload.url).origin;
const pageUrlOf = (n) => { if (!payload.pageParam || n <= 1) return payload.url; const u = new URL(payload.url); u.searchParams.set(payload.pageParam, String(n)); return u.toString(); };
const pages = [];
const seen = new Set();
// Cloudflare 的“Just a moment”是脚本挑战，真实浏览器里几秒后自己过：等一会儿再看（最多约 20 秒）
async function passChallenge() {
  for (let k = 0; k < 8; k++) {
    const t = String((await js('document.title')) || '');
    if (!/^Just a moment|Checking your browser|Please wait/i.test(t)) return;
    await wait(2.5);
  }
}
async function readPage() {
  await passChallenge();
  for (let s = 0; s < (payload.scrolls == null ? 8 : payload.scrolls); s++) { await js('window.scrollBy(0, Math.max(900, innerHeight))'); await wait(0.7); }
  return (await js('(' + extractorSource + ')(' + JSON.stringify({ productPattern: payload.productPattern || '' }) + ')')) || {};
}
for (let n = 1; n <= (payload.pages || 1); n++) {
  const url = pageUrlOf(n);
  let r;
  if (n === 1) {
    await openOrReuseTab(url, { wait: true, timeout: 45 });
    await wait(2.5);
    r = await readPage();
    // 价格不是美元（站点按出口 IP 换了币种）且有锁币种的 Cookie：写上再刷新一次（美元就不刷新，免得触发人机验证）
    if ((payload.cookies || []).length && (r.items || []).some((it) => it.currency && it.currency !== 'USD')) {
      await js('(' + ((list) => { for (const c of list) document.cookie = c.name + '=' + c.value + '; path=/; max-age=31536000'; return true; }) + ')(' + JSON.stringify(payload.cookies) + ')');
      await gotoAndWait(url, { timeout: 45, settle: 2 });
      const again = await readPage();
      if ((again.items || []).length) r = again;
    }
  } else {
    await gotoAndWait(url, { timeout: 45, settle: 2 });
    r = await readPage();
  }
  const fresh = (r.items || []).filter((it) => it && it.url && !seen.has(it.url));
  for (const it of fresh) seen.add(it.url);
  pages.push({ n, url: r.url || url, title: r.title || '', blocked: r.blocked || '', via: r.via || '', items: fresh });
  if (r.blocked || !fresh.length) break;
}
result.pages = pages;
if (payload.shopifyHandle && !(pages[0] && pages[0].blocked)) {
  await js('(' + shopSource + ')(' + JSON.stringify(payload.shopifyHandle) + ')');
  let st = null;
  for (let i = 0; i < 360; i++) {
    st = await js('window.__tkfShop ? { state: window.__tkfShop.state, n: window.__tkfShop.n, error: window.__tkfShop.error } : null');
    if (st && st.state !== 'running') break;
    await wait(0.5);
  }
  result.shopify = st && st.state === 'done' ? { products: await js('window.__tkfShop.value') } : { error: (st && (st.error || st.state)) || 'timeout' };
}
try { for (const t of await safeTabs()) if (tabUrlOf(t).startsWith(origin) && typeof closeTab === 'function') await closeTab(tabIdOf(t)); } catch (_) {}
`,
  // 浏览器取图（服务端下载被 403 拦时兜底）：用 Ego 真浏览器的同源 Cookie 取图，缩到 side 转 JPEG base64 回传。
  'brand-image': () => `
const grabSource = ${JSON.stringify(String(brandImageGrab))};
const grabInPage = async (u) => {
  await js('window.__tkfImg = { state: "running" }');
  await js('(' + grabSource + ')(' + JSON.stringify(u) + ',' + Number(payload.side || 640) + ')');
  for (let i = 0; i < 160; i++) {
    const st = await js('window.__tkfImg ? { state: window.__tkfImg.state, error: window.__tkfImg.error } : null');
    if (st && st.state !== 'running') {
      if (st.state === 'error') return { ok: false, error: st.error || 'error' };
      const value = await js('window.__tkfImg.value');
      try { await js('window.__tkfImg = null'); } catch (_) {}
      return value || { ok: false, error: 'empty' };
    }
    await wait(0.25);
  }
  return { ok: false, error: 'timeout' };
};
const pageUrl = payload.pageUrl || '';
const origin = pageUrl ? new URL(pageUrl).origin : ((payload.urls || [])[0] ? new URL(payload.urls[0]).origin : '');
const images = [];
if (pageUrl) {
  try { await openOrReuseTab(pageUrl, { wait: true, timeout: 45 }); await wait(2); } catch (_) {}
}
for (const url of payload.urls || []) {
  let r = pageUrl ? await grabInPage(url) : null;
  if (!r || !r.ok) {
    try {
      await openOrReuseTab(url, { wait: true, timeout: 45 });
      await wait(1.2);
      const r2 = await grabInPage(url);
      if (r2) r = r2;
    } catch (e) { if (!r) r = { ok: false, error: String((e && e.message) || e) }; }
  }
  images.push({ ...(r || { ok: false, error: 'no-result' }), url });
}
result.images = images;
try { for (const t of await safeTabs()) if (origin && tabUrlOf(t).startsWith(origin) && typeof closeTab === 'function') await closeTab(tabIdOf(t)); } catch (_) {}
`,
};

export function buildActionScript(action, payload = {}) {
  const body = ACTIONS[action];
  if (!body) throw new Error(`unsupported ego action: ${action}`);
  // 没有旧版扁平接口（只有 2.0）的 Ego：status 只报接口情况，不报错（主机页靠它判断要不要升级）
  if (action === 'status') {
    return `
const payload = ${JSON.stringify(payload)};
const result = { ok: true, action: 'status', legacy: typeof useOrCreateTaskSpace === 'function' };
if (result.legacy) {
${profileGuardSource(payload)}
  const task = await useOrCreateTaskSpace(payload.taskSpace);
${TAKE_CONTROL}
  result.taskSpaceId = task.id;
}
${body(payload)}
(typeof cliLog === 'function' ? cliLog : console.log)('${RESULT_MARKER}' + JSON.stringify(result));`;
  }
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

  // 跑一个 ego-browser nodejs 进程。onItem / onLog：脚本每打印一行 __EGO_ITEM__ / __EGO_LOG__ 就当场回调
  // （详情采集每采完一款就落库，进程中途出错也不丢已采的）。回调抛错 → 停掉进程，整批报这个错。
  function spawnBrowser(action, script, budget, { onItem = null, onLog = null } = {}) {
    return new Promise((resolve, reject) => {
      let child;
      try { child = spawnCli(command, ['nodejs'], { stdio: ['pipe', 'pipe', 'pipe'] }); } catch (error) { reject(new Error(friendlyEgoError(error.message))); return; }
      let stdout = '';
      let stderr = '';
      let pending = '';
      let chain = Promise.resolve();
      let callbackError = null;
      let settled = false;
      const fail = (error) => { if (!settled) { settled = true; reject(error); } };
      const timer = setTimeout(() => { killTree(child); fail(new Error(`ego-browser ${action} 超时（${Math.round(budget / 1000)} 秒）`)); }, budget);
      const handleLine = (line) => {
        const marker = line.startsWith(ITEM_MARKER) ? ITEM_MARKER : line.startsWith(LOG_MARKER) ? LOG_MARKER : '';
        if (!marker) return;
        const fn = marker === ITEM_MARKER ? onItem : onLog;
        if (!fn) return;
        let value;
        try { value = JSON.parse(line.slice(marker.length)); } catch { return; }
        chain = chain.then(() => (callbackError ? null : fn(value))).catch((error) => {
          if (!callbackError) { callbackError = error; killTree(child); }
        });
      };
      // 按 UTF-8 解码（中文评论被切在两个数据块之间时不会乱码）
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        const text = String(chunk);
        stdout += text;
        if (!onItem && !onLog) return;
        pending += text;
        let i;
        while ((i = pending.indexOf('\n')) >= 0) { handleLine(pending.slice(0, i).replace(/\r$/, '')); pending = pending.slice(i + 1); }
      });
      child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
      child.on('error', (error) => { clearTimeout(timer); fail(new Error(friendlyEgoError(error.message))); });
      child.on('close', async (code) => {
        clearTimeout(timer);
        if (pending) { handleLine(pending.replace(/\r$/, '')); pending = ''; }
        await chain;
        if (callbackError) return fail(callbackError);
        // 报错文字里不带每款的数据行（评论正文之类会干扰错误码识别）
        const combined = [stdout, stderr].filter(Boolean).join('\n').split(/\r?\n/).filter((l) => !l.startsWith(ITEM_MARKER) && !l.startsWith(LOG_MARKER)).join('\n');
        let parsed = null;
        try { parsed = parseEgoResult(combined); } catch { parsed = null; }
        if (parsed && parsed.ok === false) {
          const raw = String(parsed.error || '');
          return fail(Object.assign(new Error(friendlyEgoError(parsed.code && !raw.includes(parsed.code) ? `${parsed.code}: ${raw}` : raw)), { result: parsed }));
        }
        if (code !== 0) return fail(new Error(friendlyEgoError(combined || `ego-browser exited ${code}`)));
        if (!parsed) { try { parseEgoResult(combined); } catch (error) { return fail(new Error(friendlyEgoError(error.message))); } }
        settled = true;
        resolve(parsed);
      });
      child.stdin.on('error', () => {});
      child.stdin.end(`${script}\n`);
    });
  }

  async function run(action, payload = {}, options = {}) {
    if (disabled && !execute) throw new Error('EGO_DISABLED：这台机器上没有启用 Ego Lite（.env 里 EGO_DISABLED=1）。');
    // 详情采集可以直接指定 Ego 任务空间编号（工具包的 --space）：那就不按名称找、不核对账号绑定的浏览器配置
    const bySpaceId = action === 'echotik-detail' && payload.spaceId != null && String(payload.spaceId).trim() !== '';
    const space = payload.taskSpace || defaultSpace;
    const profileId = action === 'profiles' || bySpaceId ? '' : String(profileForSpace(space) || '');
    const next = bySpaceId ? { ...payload, echotikBase } : { ...payload, taskSpace: space, echotikBase, ...(profileId ? { profileId } : {}) };
    const lockKey = bySpaceId ? `#${payload.spaceId}` : space;
    return withLock(lockKey, async () => {
      try {
        const script = () => (action === 'echotik-detail' ? buildDetailScript({ ...next, base: echotikBase }) : buildActionScript(action, next));
        const out = execute ? await execute(action, next, options) : await spawnBrowser(action, script(), Number(options.timeoutMs || timeoutMs), options);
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
    // 品牌官网类目页：每页约 30 秒，Shopify 页内接口再给 3 分钟
    brandCatalog: (o) => run('brand-catalog', o, { timeoutMs: 90_000 + (o.pages || 1) * 40_000 + (o.shopifyHandle ? 180_000 : 0) }),
    // 浏览器取图（服务端下载 403 时兜底）：每张最多约 60 秒
    brandImage: (o) => run('brand-image', o, { timeoutMs: 60_000 + (o.urls || []).length * 60_000 }),
    // 详情页 UI 采集一批：每款约 90 秒 + 60 秒余量；onItem(item) 每采完一款回调一次（服务端当场落库）
    echotikDetail: (o, { onItem = null, onLog = null, itemTimeoutMs = 90_000 } = {}) => run('echotik-detail', o, { timeoutMs: 60_000 + (o.targets || []).length * itemTimeoutMs, onItem, onLog }),
  };
}
