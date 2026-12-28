// Ego Lite 适配层。骨架改编自 Frywag/1688-inquiry-agent 的 src/ego-adapter.mjs：
// 每个浏览器动作起一次 `ego-browser nodejs`，脚本从 stdin 进，最后一行带固定前缀的 JSON 回传；
// 同一个任务空间（窗口）的动作排队，不同窗口并行；窗口只开在账号绑定的浏览器配置里；
// 后台任务不抢人正在用的窗口。动作本身换成了 Echotik 的榜单、以图搜款、素材、销量趋势。
import { catalogExtractor, shopifyInPage } from './brand-browser.mjs';
import { spawnCli, killTree } from '../lib/spawn-cli.mjs';
import { echotikKitFactory, echotikGate, compactEchotikProduct, echotikApiState, readEchotikTable, monthlyFromDaily, triggerPageRequest, fetchProductPage, echotikCoverFromPage } from './echotik-page.mjs';
import { buildDetailScript, ITEM_MARKER, LOG_MARKER } from './echotik-detail.mjs';

export const RESULT_MARKER = '__EGO_RESULT__';
const KIT_VERSION = 6;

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
      // 有些站的图片接口只认页面 <img> 的请求方式（fetch 会 404）：先试 crossOrigin=anonymous，再降级普通 <img>
      const loadImg = (anon) => new Promise((resolve) => {
        const im = new Image();
        if (anon) im.crossOrigin = 'anonymous';
        im.onload = () => resolve(im);
        im.onerror = () => resolve(null);
        im.src = u;
      });
      const img = (await loadImg(true)) || (await loadImg(false));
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
  [/TK_CAPTCHA/, 'TK_CAPTCHA：TikTok Shop 弹出了验证（Verify to continue）。请在主机的 Ego Lite 里手动完成验证，然后点「继续」。系统不会自动过验证。'],
  [/TK_REGION_MISMATCH/, 'TK_REGION_MISMATCH：当前网络出口不是美国节点，TikTok Shop 自动跳转到了其他国家站点（region_not_match），已停止 TK 抓数。请将代理切换至美国节点后再点「继续」。'],
  [/TK_RATE_LIMITED/, 'TK_RATE_LIMITED：TikTok Shop 搜索出现限流（No results found），已按规则停止本轮搜索。'],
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
  const s = String(message || '');
  const m = s.match(/\b(EGO_PROFILE_MISMATCH|EGO_PROFILE_UNSUPPORTED|USER_CONTROL|ECHOTIK_LOGIN_REQUIRED|ECHOTIK_CAPTCHA|ECHOTIK_QUOTA|ECHOTIK_RATE_LIMITED|ECHOTIK_HEADERS_NOT_CAPTURED|ECHOTIK_PAGE_CHANGED|TK_CAPTCHA|TK_REGION_MISMATCH|TK_RATE_LIMITED|EGO_API_UNSUPPORTED|EGO_SPACE_NOT_FOUND)\b/);
  if (m) return m[1];
  if (/HTTP 401|echotik\.live\/login|登录 EchoTik/.test(s)) return 'ECHOTIK_LOGIN_REQUIRED';
  if (/访问频次异常|临时封禁|无访问权限|HTTP 429|10008/.test(s)) return 'ECHOTIK_RATE_LIMITED';
  if (/Security Check|人机验证|Verify to continue/i.test(s)) return 'ECHOTIK_CAPTCHA';
  if (/找不到 ego-browser/.test(s)) return 'EGO_MISSING';
  if (/超时/.test(s)) return 'EGO_TIMEOUT';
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
  if (current && payload.background && ['user', 'agentDelegatedToUser'].includes(current.ownership) && !payload.allowClaim) {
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
  const tabs = (await safeTabs()).filter((t) => { try { return new URL(tabUrlOf(t)).origin === new URL(ECHOTIK).origin; } catch { return false; } });
  if (!tabs.length) { await openOrReuseTab(target, { wait: true, timeout: 40 }); return { reused: false }; }
  const keep = tabs[0];
  const id = tabIdOf(keep);
  await switchTab(id != null ? id : keep);
  for (const extra of tabs.slice(1, 10)) {
    try { if (typeof closeTab === 'function') await closeTab(tabIdOf(extra)); } catch (_) {}
  }
  const here = (await pageInfo()) || {};
  const samePage = (() => { try { const a = new URL(here.url), b = new URL(target); return a.origin === b.origin && a.pathname.replace(/\\/$/, '') === b.pathname.replace(/\\/$/, '') && (!b.search || a.search === b.search); } catch { return false; } })();
  const oldKit = samePage ? await js('Boolean(window.__tkfKit && window.__tkfKit.v !== ${KIT_VERSION})') : false;
  if (!payload.forceReload && samePage && !oldKit) return { reused: true, reloaded: false };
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
  const probe = '({ has: Boolean(window.__tkfKit.headers && window.__tkfKit.headers.authorization), signed: Boolean(window.__tkfKit.headers && window.__tkfKit.headers["x-7f3a9c"]), source: window.__tkfKit.headerSource, storage: Boolean(window.__tkfKit.storageToken()) })';
  let info = await js(probe);
  if (info && info.has && info.signed) return info;
  const clicked = await js('(' + triggerSource + ')()');
  for (let i = 0; i < 16; i++) {
    await wait(0.5);
    info = await js(probe);
    if (info && info.has && info.signed) return { ...info, clicked };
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
if (!result.headers.has) {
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
    if (v.state !== 'ok') { pages.push({ page, status: v.status, code: v.code, msg: v.msg, meta: v.meta, rows: [], error: (v.status + ' / ' + v.code + ' ' + (v.msg || v.state)).trim() }); break; }
    pages.push({ page, status: v.status, code: v.code, msg: v.msg, meta: v.meta, rows: v.rows });
    if (!v.rows.length) break;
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
if (!result.headers.has) throw new Error('ECHOTIK_HEADERS_NOT_CAPTURED');
const up = await pageTask('upload', \`(async () => {
  const raw = atob(\${JSON.stringify(payload.imageBase64 || '')});
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  const fd = new FormData();
  fd.append('file', new File([bytes], \${JSON.stringify(payload.filename || 'reference.jpg')}, { type: \${JSON.stringify(payload.mime || 'image/jpeg')} }));
  const r = await window.__tkfKit.api('/api/v1/tools/image/upload', { method: 'POST', body: fd, paceMs: 1200 });
  return { status: r.status, code: r.code, msg: r.msg, url: typeof r.data === 'string' ? r.data : (r.data && r.data.url) || '' };
})()\`, 40);
result.upload = up.state === 'done' ? up.value : { error: up.error || up.state };
if (result.upload.status === 401 || result.upload.code === 10001) throw new Error('ECHOTIK_LOGIN_REQUIRED');
if (result.upload.code === 10008 || result.upload.status === 429) throw new Error('ECHOTIK_RATE_LIMITED');
if (!result.upload.url) throw new Error('图片上传到 Echotik 失败：' + JSON.stringify(result.upload).slice(0, 200));
const pages = [];
result.pages = pages;
for (let page = 1; page <= (payload.pages || 1); page++) {
  const params = new URLSearchParams({ page: String(page), per_page: String(payload.perPage || 30), dateRange: String(payload.dateRange || 90), order: 'total_sale_nd_cnt', sort: 'desc', image: result.upload.url, keyword: payload.keyword || '' });
  const path = '/api/v1/data/products?' + params.toString();
  const t = await pageTask('img-' + page, 'window.__tkfKit.api(' + JSON.stringify(path) + ', { paceMs: 1200 }).then((r) => ({ state: (' + stateSource + ')(r), status: r.status, code: r.code, msg: r.msg, meta: r.meta, rows: Array.isArray(r.data) ? r.data.map(' + (payload.rawRows ? '(row => row)' : compactSource) + ').filter(Boolean) : [] }))', 40);
  if (t.state !== 'done') { pages.push({ page, error: t.error || t.state }); break; }
  if (t.value.state === 'rate') throw new Error('ECHOTIK_RATE_LIMITED');
  if (t.value.state === 'login') throw new Error('ECHOTIK_LOGIN_REQUIRED');
  if (payload.rawRows && t.value.state === 'quota') throw new Error('ECHOTIK_QUOTA');
  if (payload.rawRows && t.value.state !== 'ok') throw new Error('ECHOTIK_SEARCH_FAILED：搜索页未返回有效数据');
  pages.push({ page, ...t.value });
  if (t.value.state !== 'ok' || !t.value.rows.length) break;
}
result.pages = pages;
`,
  // 原多路召回的单页请求，默认页数及关键词由桥接层沿用原Python。
  'echotik-recall-page': () => `
if (!['keyword', 'similar'].includes(payload.kind) || ![1, 2].includes(payload.page)) throw new Error('召回参数无效');
if (payload.kind === 'similar' && !/^\\d{10,25}$/.test(payload.productId || '')) throw new Error('种子ID无效');
if (payload.kind === 'keyword' && !String(payload.keyword || '').trim()) throw new Error('关键词缺失');
result.tab = await echotikTab('/products');
await gate();
result.headers = await ensureHeaders();
if (!result.headers.has) throw new Error('ECHOTIK_HEADERS_NOT_CAPTURED');
const params = payload.kind === 'keyword'
  ? new URLSearchParams({ page: String(payload.page), per_page: '30', commission_rate: '', related_influencers: '', videos_count: '', views_count: '', keyword: payload.keyword, type: '1', sort_mode: 'relevance' })
  : new URLSearchParams({ per_page: '10', page: String(payload.page) });
const path = payload.kind === 'keyword' ? '/api/v1/data/products?' + params : '/api/v1/data/products/' + payload.productId + '/similar?' + params;
const stateSource = ${JSON.stringify(String(echotikApiState))};
const t = await pageTask('recall', 'window.__tkfKit.api(' + JSON.stringify(path) + ', { paceMs: 2000 }).then(r => ({ state: (' + stateSource + ')(r), status: r.status, code: r.code, msg: r.msg, meta: r.meta, rows: r.data }))', 40);
if (t.state !== 'done') throw new Error('召回请求未完成');
const r = t.value;
if (r.code === 10008 || r.status === 429 || r.state === 'rate') throw new Error('ECHOTIK_RATE_LIMITED');
if ([10004, 100004].includes(r.code) || r.state === 'quota') throw new Error('ECHOTIK_QUOTA');
if (r.state === 'login') throw new Error('ECHOTIK_LOGIN_REQUIRED');
if (r.state !== 'ok' || r.code !== 0 || !Array.isArray(r.rows)) throw new Error('召回数据格式异常');
result.page = { page: payload.page, ...r };
`,
  // 原Python长周期桥接：窗口由原date_window生成，仅采单款汇总及原始趋势。
  'echotik-longwindow': () => `
const productIds = Array.isArray(payload.productIds) ? payload.productIds : [payload.productId];
if (!productIds.length || productIds.some(pid => typeof pid !== 'string' || !/^\\d{10,25}$/.test(pid)) || !Number.isSafeInteger(payload.startTime) || !Number.isSafeInteger(payload.endTime) || payload.endTime <= payload.startTime) throw new Error('长周期参数无效');
result.tab = await echotikTab('/products');
await wait(1.5);
await gate();
result.headers = await ensureHeaders();
if (!result.headers.has) throw new Error('ECHOTIK_HEADERS_NOT_CAPTURED');
const stateSource = ${JSON.stringify(String(echotikApiState))};
result.window = { startTime: payload.startTime, endTime: payload.endTime };
result.items = [];
for (const pid of productIds) {
  const item = { productId: pid, window: result.window };
  for (const [key, tag] of [['overview', 'basic.overview'], ['trend', 'basic.sales.trending']]) {
    const params = new URLSearchParams({ tag, dateRange: '', start_time: String(payload.startTime), end_time: String(payload.endTime) });
    if (key === 'trend') params.set('indicator', 'total_sale_cnt');
    const path = '/api/v1/data/products/' + pid + '/analysis?' + params;
    const t = await pageTask('long-' + key + '-' + pid, 'window.__tkfKit.api(' + JSON.stringify(path) + ', { paceMs: 2000 }).then(r => ({ state: (' + stateSource + ')(r), status: r.status, code: r.code, msg: r.msg, data: r.data }))', 40);
    if (t.state !== 'done') throw new Error('长周期请求未完成：' + pid + '/' + key);
    const r = t.value;
    if (r.code === 10008 || r.status === 429 || r.state === 'rate') throw new Error('ECHOTIK_RATE_LIMITED');
    if ([10004, 100004].includes(r.code) || r.state === 'quota') throw new Error('ECHOTIK_QUOTA');
    if (r.state === 'login') throw new Error('ECHOTIK_LOGIN_REQUIRED');
    if (r.state !== 'ok' || r.code !== 0 || !Array.isArray(r.data)) throw new Error('长周期接口异常：' + pid + '/' + key + ' HTTP ' + r.status + ' code=' + r.code);
    item[key] = r;
  }
  if (payload.freight) {
    const h = await pageTask('freight-' + pid, '(' + productPageSource + ')(' + JSON.stringify(pid) + ')', 40);
    item.freight = h.state === 'done' ? h.value : { error: h.error || h.state };
  }
  result.items.push(item);
}
if (result.items.length === 1) { result.productId = result.items[0].productId; result.overview = result.items[0].overview; result.trend = result.items[0].trend; result.freight = result.items[0].freight; }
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
  item.videos = await (${String(readProductVideos)})(await useTaskSpace(payload.taskSpace), pid, payload).catch(e => ({error:e.message}));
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
      // 跨域污染画布（Tainted canvases）无法 toDataURL 时，直接用浏览器截图兜底
      if ((!r || !r.ok) && typeof screenshot === 'function') {
        try {
          const shot = await screenshot({ format: 'jpeg', quality: 85 });
          const raw = typeof shot === 'string' ? shot : (shot?.base64 || shot?.data || '');
          const b64 = raw.includes(',') ? raw.slice(raw.indexOf(',') + 1) : raw;
          if (b64 && b64.length > 200) r = { ok: true, mime: 'image/jpeg', width: 0, height: 0, bytes: b64.length, base64: b64, via: 'screenshot' };
        } catch (_) {}
      }
    } catch (e) { if (!r) r = { ok: false, error: String((e && e.message) || e) }; }
  }
  images.push({ ...(r || { ok: false, error: 'no-result' }), url });
}
result.images = images;
try { for (const t of await safeTabs()) if (origin && tabUrlOf(t).startsWith(origin) && typeof closeTab === 'function') await closeTab(tabIdOf(t)); } catch (_) {}
`,
};

async function readYearOverview(page, start, end, beforeSubmit = async () => {}) {
  const snap = async () => String(await page.snapshot({ scope: 'full_page' })).split('\n');
  const blocked = /无法验证会话|人机验证|访问量已经达到限制|访问频次异常|请登录|登录可查看|登录后查看/;
  const range = start + ' - ' + end;
  await page.waitForFunction(() => /概览（|无法验证会话|人机验证|访问量已经达到限制|访问频次异常|请登录|登录可查看|登录后查看/.test(document.body.innerText), undefined, { timeout: 20000 });
  // 快速页内 DOM 打开日历（免去首次全页 snapshot，单款再省 2-3 秒）
  const fastOpened = await page.evaluate(() => {
    const txt = document.body.innerText || '';
    if (/无法验证会话|人机验证|访问量已经达到限制|访问频次异常|请登录|登录可查看|登录后查看/.test(txt)) return 'BLOCKED';
    const r180 = [...document.querySelectorAll('[role="radio"], label, button, span')].find((el) => el.offsetParent !== null && /^180\s*天$/.test((el.textContent || '').trim()));
    if (!r180) return 'NO_180';
    let box = r180.parentElement;
    for (let up = 0; up < 5 && box; up++) {
      const trigger = [...box.querySelectorAll('button, input, [role="button"], div')].find((el) => el.offsetParent !== null && /年\/月\/日/.test(el.textContent || el.getAttribute?.('placeholder') || el.value || ''));
      if (trigger) {
        (trigger.closest('button') || trigger).click();
        return 'OK';
      }
      box = box.parentElement;
    }
    return 'NO_TRIGGER';
  }).catch(() => 'ERR');
  if (fastOpened === 'BLOCKED') throw new Error('EchoTik 页面要求验证或限制访问，已停止');
  if (fastOpened !== 'OK') {
    const initial = await snap();
    if (initial.some(x => blocked.test(x))) throw new Error('EchoTik 页面要求验证或限制访问，已停止');
    const i = initial.findIndex(x => x.includes('180 天') && x.includes('radiobutton'));
    const ref = initial[i + 2]?.match(/ref=(\d+)/)?.[1];
    if (i < 0 || !ref || !initial[i + 4]?.includes('年/月/日')) throw new Error('未定位到概览区日期按钮');
    await page.focus('@' + ref);
    await page.keyboard.press('Enter');
  }
  const prev = 'loc=css:button[aria-label="上个月"]';
  const next = 'loc=css:button[aria-label="下个月"]';
  await page.waitForSelector(prev, { state: 'visible', timeout: 5000 });
  const pick = async (date, nav) => {
    const [year, month, day] = date.split('/').map(Number);
    const label = ['一月','二月','三月','四月','五月','六月','七月','八月','九月','十月','十一月','十二月'][month - 1] + ' ' + year;
    const navAria = nav.includes('上个月') ? '上个月' : '下个月';
    // 快速页内 DOM 翻月点日（无需每翻 1 个月做一次全页 snapshot，单款省 15 秒+）
    const fastOk = await page.evaluate(async ({ label, day, navAria }) => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const findMonthContainer = () => {
        const heads = [...document.querySelectorAll('div, span, p, button, td, th')]
          .filter((el) => el.childElementCount === 0 && (el.textContent || '').trim() === label);
        if (!heads.length) return null;
        let box = heads[0].parentElement;
        for (let up = 0; up < 5 && box; up++) {
          const cells = [...box.querySelectorAll('button, td, div, span')]
            .filter((el) => el.childElementCount === 0 && /^\d{1,2}$/.test((el.textContent || '').trim()) && el.offsetParent !== null);
          if (cells.length >= 28 && cells.length <= 42) return { box, cells };
          box = box.parentElement;
        }
        return null;
      };
      for (let k = 0; k <= 13; k++) {
        const hit = findMonthContainer();
        if (hit) {
          const dayHits = hit.cells.filter((el) => (el.textContent || '').trim() === String(day) && !el.closest('[disabled],[aria-disabled="true"],[class*="outside"],[class*="disabled"]'));
          if (dayHits.length === 1) {
            (dayHits[0].closest('button') || dayHits[0]).click();
            await wait(120);
            return true;
          }
          return false;
        }
        const btn = document.querySelector(`button[aria-label="${navAria}"]`);
        if (!btn) return false;
        if (k < 13) { btn.click(); await wait(90); }
      }
      return false;
    }, { label, day, navAria }).catch(() => false);
    if (fastOk) return;
    // DOM 兜底回退：若页面结构微调导致快速点日未命中，走原 snapshot 路径
    for (let k = 0; k <= 13; k++) {
      const a = await snap();
      if (a.some(x => blocked.test(x))) throw new Error('EchoTik 页面要求验证或限制访问，已停止');
      const offset = a.findIndex(x => x.includes('aria-label="上个月"'));
      if (offset < 0) throw new Error('日期选择器已关闭');
      const m = a.findIndex((x, n) => n > offset && x.trim() === 'text "' + label + '"');
      if (m >= 0) {
        const j = a.findIndex((x, n) => n > m && (/text "[^" ]+ 20\d{2}"/.test(x) || x.includes('最近7天')));
        const b = a.slice(m + 1, j < 0 ? undefined : j);
        const hits = b.flatMap((x, n) => x.trim() === 'text "' + day + '"' ? [b[n - 1]?.match(/ref=(\d+)/)?.[1]] : []);
        if (hits.length !== 1 || !hits[0]) throw new Error('日期按钮不唯一：' + date);
        await page.click('@' + hits[0]);
        return;
      }
      if (k < 13) await page.click(nav);
    }
    throw new Error('日历中没有找到月份：' + date);
  };
  await pick(start, prev);
  await pick(end, next);
  await beforeSubmit();
  await page.click('loc=role:button[name="提交"]');
  await page.waitForFunction((range) => {
    const text = document.body.innerText;
    const overview = text.match(/概览（(365|366)天）/);
    if (/无法验证会话|人机验证|访问量已经达到限制|访问频次异常|请登录/.test(text)) return true;
    if (!overview) return false;
    const section = text.slice(overview.index).split(/销售趋势（/)[0];
    return section.includes(range) && section.includes('销量增长') && section.includes('销售额增长');
  }, range, { timeout: 20000 });
  // 快速页内 DOM 直接读 366 天总销量与总销售额（无需全页 snapshot，耗时 <10ms）
  const fastParsed = await page.evaluate((range) => {
    const text = document.body.innerText || '';
    if (/无法验证会话|人机验证|访问量已经达到限制|访问频次异常|请登录|登录可查看|登录后查看/.test(text)) return { blocked: true };
    const om = text.match(/概览（(365|366)天）/);
    if (!om) return null;
    const section = text.slice(om.index).split(/销售趋势（/)[0];
    if (!section.includes(range)) return null;
    const lines = section.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const salesIdx = lines.indexOf('销量增长');
    const gmvIdx = lines.findIndex((s, idx) => idx > salesIdx && s.startsWith('销售额增长'));
    if (salesIdx < 1 || gmvIdx <= salesIdx) return null;
    const numRe = /^\d[\d,.]*(?:万|亿|[KMB])?$/i;
    let qtyText = lines[salesIdx - 1] || '';
    if ((qtyText === '万' || qtyText === '亿') && salesIdx >= 2) qtyText = lines[salesIdx - 2] + qtyText;
    const mid = lines.slice(salesIdx + 1, gmvIdx).join(' ').replace(/\s+/g, '');
    const gm = mid.match(/\$(\d[\d,.]*(?:万|亿|[KMB])?)/i);
    const gmvText = gm ? gm[1] : '';
    if (!numRe.test(qtyText) || !numRe.test(gmvText)) return null;
    return { overview: om[0], salesDisplay: qtyText, gmvUsdDisplay: '$' + gmvText };
  }, range).catch(() => null);
  if (fastParsed?.blocked) throw new Error('EchoTik 页面要求验证或限制访问，已停止');
  if (fastParsed?.salesDisplay && fastParsed?.gmvUsdDisplay) {
    return { start, end, overview: fastParsed.overview, salesDisplay: fastParsed.salesDisplay, gmvUsdDisplay: fastParsed.gmvUsdDisplay, source: 'echotik-detail-ui', precision: 'page-display' };
  }
  const a = await snap();
  if (a.some(x => blocked.test(x))) throw new Error('EchoTik 页面要求验证或限制访问，已停止');
  const m = a.findIndex(x => /text "概览（(365|366)天）"/.test(x));
  const e = a.findIndex((x, n) => n > m && x.includes('销售趋势（'));
  const lines = a.slice(m, e < 0 ? undefined : e).flatMap(x => {
    const match = x.trim().match(/^text "(.*)"$/);
    return match ? [match[1]] : [];
  });
  const sales = lines.indexOf('销量增长');
  const gmv = lines.indexOf('销售额增长（预估）');
  const numeric = /^\d[\d,.]*(?:万|亿|[KMB])?$/i;
  const qtyText = lines[sales - 1] === '万' || lines[sales - 1] === '亿' ? lines[sales - 2] + lines[sales - 1] : lines[sales - 1];
  const dollar = lines.indexOf('$', sales + 1);
  const gmvText = dollar > sales && dollar < gmv && numeric.test(lines[dollar + 1] || '') ? lines[dollar + 1] + (/^(万|亿)$/.test(lines[dollar + 2] || '') ? lines[dollar + 2] : '') : '';
  if (m < 0 || sales < 1 || gmv <= sales || !lines.includes(range) || !numeric.test(qtyText || '') || !numeric.test(gmvText)) {
    throw new Error('近一年概览未返回可识别的销量或美元销售额');
  }
  return { start, end, overview: lines[0], salesDisplay: qtyText, gmvUsdDisplay: '$' + gmvText, source: 'echotik-detail-ui', precision: 'page-display' };
}

// Observe only the responses produced by the page's own calendar submission.
export async function searchByImagePage(page, payload) {
  const url = new URL('/products',payload.echotikBase || 'https://echotik.live');
  const similar=payload.kind==='similar';
  if(similar && !/^\d{10,25}$/.test(payload.productId)) throw Error('无效种子');
  const similarPath='/api/v1/data/products/'+payload.productId+'/similar';
  if(similar) await page.cdp('Network.enable');
  const destination=similar ? url.href+'/'+payload.productId : url.href;
  try{await page.goto(destination);}catch(e){
    if(!/navigation committed/.test(e.message)||!await page.evaluate(dest=>location.origin+location.pathname===dest && document.readyState!=='loading',destination))throw e;
  }
  const keyword=payload.kind==='keyword' ? payload.keyword?.trim() : '';
  if(similar){
    const tab='loc=role:tab[name="相似商品"]';
    await page.waitForSelector(tab);
    await new Promise(r=>setTimeout(r,800));
    await page.click(tab);
  }else if(keyword){
    const input='input[placeholder*="输入商品关键词"]';
    await page.waitForSelector(input);
    await page.click(input);
    await page.fill(input,keyword);
    await page.cdp('Network.enable'); await page.events();
    await page.press(input,'Enter');
  }else{
  if(payload.exportLimit===200){
    await page.waitForFunction(()=>document.querySelector('button[class*=libraryFilterImageSearchButton]'),undefined,{timeout:15000});
    await page.evaluate(()=>document.querySelector('button[class*=libraryFilterImageSearchButton]').click());
    await page.waitForFunction(()=>!!document.querySelector('input[type=file]'),undefined,{timeout:10000});
  }else{
    await page.waitForFunction(()=>document.body.innerText.includes('以图搜款'),undefined,{timeout:15000});
    await page.click('text=以图搜款');
  }
  await page.waitForFunction(()=>document.querySelectorAll('input[type=file][accept="image/*"]').length===1);
  await page.cdp('Network.enable');
  await page.events();
  await page.evaluate(({imageBase64,filename,mime})=>{
    const input=document.querySelector('input[type=file][accept="image/*"]');
    const dt=new DataTransfer();
    dt.items.add(new File([Uint8Array.from(atob(imageBase64),c=>c.charCodeAt(0))],filename,{type:mime}));
    input.files=dt.files;
    input.dispatchEvent(new Event('change',{bubbles:true}));
  },{imageBase64:payload.imageBase64,filename:payload.filename,mime:payload.mime});
  }
  const pending=new Map(),done=new Set(),pages=[];
  async function receive(path,filter) {
    const end=Date.now()+18000;
    while(Date.now()<end){
      for(const {method,params:p} of await page.events()){
        if(method==='Network.loadingFinished') done.add(p.requestId);
        if(method!=='Network.responseReceived') continue;
        const u=new URL(p.response.url);
        if(u.origin===url.origin && ['/api/v1/tools/image/upload','/api/v1/data/products',similarPath].includes(u.pathname)) pending.set(p.requestId,{u,status:p.response.status});
      }
      for(const [requestId,{u,status}] of pending){
        if(u.pathname!==path || !filter(u.searchParams)) continue;
        if(status===401) throw Error('ECHOTIK_LOGIN_REQUIRED');
        if(status===429) throw Error('ECHOTIK_RATE_LIMITED');
        if(status!==200) throw Error('图搜页面 HTTP '+status);
        if(!done.has(requestId)) continue;
        const b=await page.cdp('Network.getResponseBody',{requestId});
        const j=JSON.parse(b.base64Encoded?Buffer.from(b.body,'base64').toString('utf8'):b.body);
        if(j.code===10008 || /访问频次异常|临时封禁|频繁/.test(String(j.msg||''))) throw Error('ECHOTIK_RATE_LIMITED');
        if(j.code!==0) throw Object.assign(Error('图搜页面返回错误 '+j.code+(j.msg?'：'+j.msg:'')), { echotikCode: j.code, echotikMsg: j.msg || '' });
        pending.delete(requestId);
        return {...j,searchRange:u.searchParams.get('dateRange')};
      }
      await new Promise(r=>setTimeout(r,250));
    }
    const seen=[...pending.values()].filter(x=>x.u.pathname===path).map(({u,status})=>({status,page:u.searchParams.get('page'),range:u.searchParams.get('dateRange'),imageMatch:path==='/api/v1/data/products' && u.searchParams.get('image')===image}));
    throw Error('未收到匹配的页面结果：'+path+JSON.stringify(seen));
  }
  let image=null;
  if(similar){
    const limit = Math.max(10, Math.min(80, Number(payload.limit) || 20));
    const rows=[], seen=new Set();let meta;
    for(let n=1;n<=20 && rows.length<limit;n++){
      if(n>1){
        await new Promise(r=>setTimeout(r, 1800 + Math.floor(Math.random()*1200)));
        await page.click('text="换一批"');
      }
      let j;
      try { j=await receive(similarPath,q=>Number(q.get('page')||1)===n); }
      catch (err) {
        if (n > 1 && rows.length > 0 && (err.echotikCode === 50001 || /50001|会员|权限|升级/.test(String(err.message || '')))) break;
        throw err;
      }
      if(!Array.isArray(j.data)) throw Error('相似列表格式异常');
      meta=j.meta;
      let added = 0;
      for (const item of j.data) {
        const pid = String(item?.product_id || '');
        if (!pid || seen.has(pid)) continue;
        seen.add(pid);
        rows.push(item);
        added += 1;
      }
      if(!j.data.length || !added || Number(meta?.last_page)<=n || rows.length>=Number(meta?.total)) break;
    }
    for(let i=0;i<Math.max(1,Math.min(rows.length,limit));i+=10)pages.push({page:i/10+1,status:200,code:0,state:'ok',meta,rows:rows.slice(i,i+10)});
    return {ok:true,pages};
  }
  if(!keyword){
    const up=await receive('/api/v1/tools/image/upload',()=>true);
    image=typeof up.data==='string'?up.data:up.data?.url;
    if(!image) throw Error('图片上传结果无效');
    await page.click('loc=role:button[name="搜索"]');
  }
  const matches=q=>keyword ? q.get('keyword')===keyword && !q.get('image') : q.get('image')===image;
  const initial = await receive('/api/v1/data/products', q=>matches(q) && Number(q.get('page')||1)===1);
  if (initial.searchRange !== '90') {
    await page.waitForFunction(()=>{
      const controls=[...document.querySelectorAll('button,label,li,span,[role=tab],[role=option],[role=button],[role=combobox],[aria-haspopup]')];
      const visible=controls.filter(e=>e.offsetWidth && !e.disabled && e.getAttribute('aria-disabled')!=='true');
      const text=e=>(e.innerText||e.getAttribute('aria-label')||'').replace(/\s/g,'');
      const target=visible.find(e=>/^(近|最近|过去)?90(天|日)(动销)?$/.test(text(e)));
      if(target){target.click();return true;}
      const menu=visible.find(e=>e.matches('button,[role=button],[role=combobox],[aria-haspopup]') && !String(e.className).includes('resultChip') && /^(?:时间[:：])?(时间|统计周期|时间范围|日期范围|数据周期|近7天|近30天|昨日|昨天|昨日动销|近7天动销|近30天动销)$/.test(text(e)));
      if(menu && !document.querySelector('[data-tkf-range-open]') && menu.getAttribute('aria-expanded')!=='true'){
        menu.dataset.tkfRangeOpen='1';menu.click();
      }
      return false;
    },undefined,{timeout:10000}).catch(e=>{throw Error('图搜未能选择近90天，停止写入：'+e.message);});
  }
  for(let n=1;n<=Math.min(8,payload.pages||1);n++){
    if(n>1){
      await new Promise(r=>setTimeout(r, 2000 + Math.floor(Math.random()*1500)));
      await page.waitForFunction(num=>{
      const buttons=[...document.querySelectorAll('nav button,nav a,[class*=agination] button,[class*=agination] a,[class*=agination] li,[aria-label*=page]')].filter(e=>e.offsetWidth && !e.disabled && !e.closest('[aria-disabled=true],[aria-current=page]'));
      const next=buttons.find(e=>e.innerText?.trim()===String(num)) || buttons.find(e=>/下一页|next page/i.test(e.getAttribute('aria-label')||e.innerText||''));
      if(!next) return false;
      next.click(); return true;
    },n,{timeout:8000});
    }
    let j;
    try {
      j=n===1 && initial.searchRange==='90' ? initial : await receive('/api/v1/data/products',q=>matches(q) && Number(q.get('page')||1)===n && Number(q.get('dateRange'))===90);
    } catch (err) {
      if (n > 1 && pages.length > 0 && (err.echotikCode === 50001 || /50001|会员|权限|升级/.test(String(err.message || '')))) break;
      throw err;
    }
    if(!Array.isArray(j.data)) throw Error('图搜结果格式不符');
    if (payload.exportLimit === 200) {
      if (n !== 1 || !j.data.length) throw Error('图搜首屏无有效商品，未导出');
      await page.waitForFunction(id => document.body.innerText.includes('近90天销量') && [...document.querySelectorAll('a[href*="/products/"]')].some(a=>a.pathname.endsWith('/'+id)) && document.querySelector('.et-pagination-page[aria-current="page"],.et-pagination-page[data-active="true"]')?.innerText.trim()==='1', String(j.data[0].product_id), {timeout:10000});
      await page.click('[class*=ExportDropdown_exportBtn] button >> nth=1');
      await page.waitForFunction(()=>Array.from(document.querySelectorAll('[role=menuitem]')).some(e=>e.innerText.trim().replace(/\s/g,'')==='200条'),undefined,{timeout:5000});
      await page.click('text="200 条"');
      const button='loc=role:button[name="导出"]';
      await page.hover(button);
      await page.waitForFunction(()=>document.body.textContent.replace(/\s/g,'').includes('从当前页往后导出200条'),undefined,{timeout:5000});
      let popupSeen=false;
      const download=Promise.any([
        page.waitForEvent('download',{timeout:25000}),
        page.waitForEvent('popup',{timeout:10000}).then(p=>{
          popupSeen=true;
          return p.waitForEvent('download',{timeout:20000});
        })
      ]).catch(()=>null);
      const receipt=await page.click(button);
      if(receipt?.dialog) throw Error('导出等待浏览器确认');
      const file=await download;
      if(!file) return {ok:true,upload:{url:image},popupSeen:popupSeen||!!receipt?.popups?.length,exportLimit:200,total:Number(j.meta?.total),firstIds:j.data.map(r=>String(r.product_id))};
      const name=file.suggestedFilename();
      if(!/^商品列表_\d{14}(?: ?\(\d+\))?\.xlsx$/i.test(name)) throw Error('非预期的导出文件名');
      const fs=await import('node:fs/promises');
      const dir=await fs.mkdtemp((await import('node:os')).tmpdir()+'/tk-export-');
      const exportPath=dir+'/'+name;
      await file.saveAs(exportPath);
      return {ok:true,upload:{url:image},exportPath,exportLimit:200,total:Number(j.meta?.total),firstIds:j.data.map(r=>String(r.product_id))};
    }
    pages.push({page:n,status:200,code:0,state:'ok',meta:j.meta,rows:j.data});
    if(!j.data.length || n>=Number(j.meta?.last_page)) break;
  }
  return {ok:true,upload:{url:image},pages};
}

export async function readProductVideos(task, id, payload, now = Date.now) {
  if (!/^\d+$/.test(id)) throw Error('商品编号无效');
  const url = new URL('/products/' + id, payload.echotikBase || 'https://echotik.live');
  for (let attempt = 1; attempt <= 2; attempt++) {
  const page = await task.newPage();
  try {
    await page.cdp('Network.enable');
    try { await page.goto(url.href); }
    catch (error) { if (!String((error && error.message) || '').includes('navigation committed')) throw error; }
    await page.waitForFunction(() => Array.from(document.querySelectorAll('[role=tab]')).some(el => el.offsetWidth && el.innerText.trim() === '视频列表'), undefined, {timeout:25000});
    await page.click('loc=role:tab[name="视频列表"]');
    const done = new Set(), responses = new Map();
    const deadline = now()+12000;
    while (now()<deadline) {
      for (const {method,params:p} of await page.events()) {
        if (method==='Network.loadingFinished') done.add(p.requestId);
        if (method!=='Network.responseReceived') continue;
        const u = new URL(p.response.url);
        if (u.origin===url.origin && u.pathname==='/api/v1/data/products/'+id+'/videos') responses.set(p.requestId,p.response.status);
      }
      for (const [requestId,status] of responses) {
        if (status!==200) throw Error('视频栏目 HTTP '+status);
        if (!done.has(requestId)) continue;
        const b = await page.cdp('Network.getResponseBody',{requestId});
        const j = JSON.parse(b.base64Encoded ? Buffer.from(b.body,'base64').toString('utf8') : b.body);
        if (Number(j.code)!==0 || !Array.isArray(j.data)) throw Error('视频列表无效：'+j.code);
        const data = j.data.slice(0,Math.min(20,payload.videoLimit||20));
        if (data.some(v=>!(v.video_url||v.video_id||v.id||v.vid))) throw Error('视频记录缺少链接或编号');
        return {status,code:0,data};
      }
      await new Promise(r=>setTimeout(r,250));
    }
    if (attempt === 2) throw Error(responses.size ? '视频列表两次尝试后仍未加载完成' : '两次尝试后仍未收到该商品的视频列表');
  } finally { await page.close().catch(()=>{}); }
  }
}

export async function readSubmittedYearTrend(page, { origin, id, start, end, submit }) {
  const path = '/api/v1/data/products/' + id + '/analysis';
  const toDate = (value) => {
    if (!/^\d{10}(?:\d{3})?$/.test(value || '')) return '';
    return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(Number(value) * (value.length === 10 ? 1000 : 1))).replaceAll('-', '/');
  };
  await page.cdp('Network.enable');
  try {
    const overview = await submit(() => page.events());
    const responses = new Map(), loaded = new Set();
    const deadline = Date.now() + 12000;
    do {
      for (const { method, params } of await page.events()) {
        if (method === 'Network.loadingFinished') loaded.add(params.requestId);
        if (method !== 'Network.responseReceived') continue;
        const u = new URL(params.response.url);
        const p = u.searchParams;
        if (u.origin !== origin || u.pathname !== path || p.get('tag') !== 'basic.sales.trending' || p.get('indicator') !== 'total_sale_cnt') continue;
        if (toDate(p.get('start_time')) !== start || toDate(p.get('end_time')) !== end) continue;
        responses.set(params.requestId, params.response.status);
      }
      for (const [requestId, status] of responses) {
        if (status !== 200) throw new Error('年度销量趋势请求失败：HTTP ' + status);
        if (!loaded.has(requestId)) continue;
        const body = await page.cdp('Network.getResponseBody', { requestId });
        const json = JSON.parse(body.base64Encoded ? Buffer.from(body.body, 'base64').toString('utf8') : body.body);
        if (![0, '0'].includes(json.code) || !Array.isArray(json.data) || !json.data.length) throw new Error('年度销量趋势未返回有效数据');
        const trend = json.data.map(({ legend, axis_x, axis_y }) => ({ legend, axis_x, axis_y }));
        return { ...overview, trend };
      }
      if (Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 250));
    } while (Date.now() < deadline);
    throw new Error('未取得同商品、同日期窗口的年度销量趋势');
  } finally {
    await page.cdp('Network.disable').catch(() => {});
  }
}

/**
 * 商品榜 UI 翻页 + CDP 监听真实响应（不劫持/不依赖 x-7f3a9c 等易变签名头）：
 * 打开 /products → 切「每页 50」→ 逐页点击翻页（默认 3 秒/页）→ 直接从 CDP Network.getResponseBody
 * 读取浏览器自己收到的 /api/v1/data/products JSON 响应。
 */
export async function collectRankingPage(page, payload = {}) {
  const base = payload.echotikBase || 'https://echotik.live';
  const targetUrl = new URL(payload.listPath || '/products', base);
  const origin = targetUrl.origin;
  const apiPath = '/api/v1/data/products';
  const startPage = Math.max(1, Number(payload.startPage) || 1);
  const pageCount = Math.max(1, Number(payload.pages) || 1);
  const q = payload.query || {};
  const wantSize = Math.max(10, Math.min(100, Number(q.perPage) || 50));
  const paceMs = Math.max(500, Number(payload.paceMs) || 3000);

  // 动态按项目参数拼装 EchoTik /products 筛选 URL（不同项目传不同类目路径/关键词/时间窗）
  if (q.keyword) {
    targetUrl.searchParams.set('keyword', String(q.keyword));
    targetUrl.searchParams.set('type', String(q.type || '1'));
    targetUrl.searchParams.set('sort_mode', String(q.sortMode || 'relevance'));
  }
  const catParam = q.categoryParam || 'product_categories';
  const rawCats = Array.isArray(q.categoryIds) && q.categoryIds.length
    ? q.categoryIds
    : (q.categoryId ? String(q.categoryId).split(/[\s,]+/).filter(Boolean) : []);
  if (rawCats.length) {
    targetUrl.searchParams.delete(catParam);
    for (const c of rawCats) targetUrl.searchParams.append(catParam, String(c));
  }
  for (const [k, v] of Object.entries(q.extra || {})) {
    if (v != null && v !== '') targetUrl.searchParams.set(k, String(v));
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const compact = (row) => {
    if (!row || typeof row !== 'object') return null;
    const pick = (...keys) => { for (const k of keys) if (row[k] != null && row[k] !== '') return row[k]; return null; };
    const images = [];
    if (row.cover_url) images.push(row.cover_url);
    for (const prop of row.sale_props || []) for (const v of prop.sale_prop_values || []) if (v && v.image) images.push(v.image);
    const seller = row.seller || {};
    return {
      pid: String(pick('product_id', 'id') || ''),
      title: pick('product_name', 'product_title', 'title') || '',
      cn_name: pick('product_trans1', 'product_trans2', 'cn_name') || '',
      category: pick('category') || '',
      categories: pick('categories') || '',
      price: pick('avg_price', 'real_price', 'price'),
      price_min: pick('min_price'),
      price_max: pick('max_price'),
      shipping_price: pick('shipping_price'),
      sales_nd: pick('total_sale_nd_cnt'),
      sales_7d: pick('total_sale_7d_cnt'),
      sales_30d: pick('total_sale_30d_cnt'),
      sales_total: pick('total_sale_cnt'),
      gmv_nd: pick('total_sale_gmv_nd_amt'),
      gmv_7d: pick('total_sale_gmv_7d_amt'),
      gmv_30d: pick('total_sale_gmv_30d_amt', 'total_gmv_amt'),
      gmv_total: pick('total_sale_gmv_amt'),
      creators: pick('influencers_count'),
      videos: pick('videos_count'),
      lives: pick('lives_count'),
      rating: pick('product_rating'),
      reviews: pick('review_count'),
      commission: pick('commission'),
      listed_at: pick('first_crawl_dt', 'create_time', 'listed_at', 'product_create_time'),
      shop: seller.seller_name || pick('seller_name', 'shop_name') || '',
      shop_id: String(seller.seller_id || pick('seller_id') || ''),
      region: (row.region && row.region.id) || '',
      seller_type: (row.seller_type && row.seller_type.key) || '',
      cover: row.cover_url || '',
      images: [...new Set(images)].slice(0, 12),
    };
  };

  await page.cdp('Network.enable');
  try {
    const pending = new Map();
    const loaded = new Set();
    const drain = async () => {
      for (const ev of await page.events()) {
        const method = ev?.method;
        const p = ev?.params || {};
        if (method === 'Network.loadingFinished') { loaded.add(p.requestId); continue; }
        if (method !== 'Network.responseReceived') continue;
        let u;
        try { u = new URL(p.response.url); } catch { continue; }
        if (u.origin === origin && u.pathname === apiPath) {
          pending.set(p.requestId, { u, status: p.response.status });
        }
      }
    };
    const receive = async (wantPage, timeoutMs = 20_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        await drain();
        for (const [requestId, { u, status }] of pending) {
          const respPage = Number(u.searchParams.get('page') || 0);
          if (wantPage != null && respPage && respPage !== wantPage) continue;
          if (status === 401) throw new Error('ECHOTIK_LOGIN_REQUIRED');
          if (status === 429) throw new Error('ECHOTIK_RATE_LIMITED');
          if (!loaded.has(requestId)) continue;
          pending.delete(requestId);
          if (status !== 200) throw new Error(`商品榜接口 HTTP ${status}`);
          const b = await page.cdp('Network.getResponseBody', { requestId });
          const json = JSON.parse(b.base64Encoded ? Buffer.from(b.body, 'base64').toString('utf8') : b.body);
          const code = json && (json.code ?? json.status_code);
          const msg = String((json && (json.msg || json.message)) || '');
          if (code === 10008 || /访问频次异常|临时封禁|频繁/.test(msg)) throw new Error('ECHOTIK_RATE_LIMITED');
          if (/访问量已经达到限制|daily limit/i.test(msg) && code !== 0) throw new Error('ECHOTIK_QUOTA');
          if (code === 0 || code === 200 || code == null) {
            const rows = Array.isArray(json.data) ? json.data.map(compact).filter(Boolean) : [];
            return {
              page: respPage || wantPage || 1,
              perPage: Number(u.searchParams.get('per_page') || 0) || null,
              status, code, msg, meta: json.meta || null, rows,
            };
          }
          throw new Error(`商品榜返回错误 ${code}${msg ? `：${msg}` : ''}`);
        }
        await sleep(250);
      }
      return null;
    };

    try {
      await page.goto(targetUrl.href);
    } catch (e) {
      if (!/navigation committed/.test(e.message)) throw e;
    }
    await sleep(1500);

    // 首次加载时确认登录态与验证码闸门
    const g = await page.evaluate(() => {
      const text = String((document.body && document.body.innerText) || '').slice(0, 3000);
      const href = location.href || '';
      const captcha = /安全验证|拖动滑块|向右滑动|验证码|Security Check|captcha/i.test(text.slice(0, 1500)) || /captcha|punish/i.test(href);
      const quota = /访问量已经达到限制|今日访问次数已用完|daily limit/i.test(text);
      const rate = /访问频次异常|临时封禁|无访问权限|请求过于频繁|too many requests/i.test(text);
      const loginPage = /\/login(?:[/?#]|$)/.test(location.pathname) || /欢迎来到\s*EchoTik/.test(text.slice(0, 800));
      const loggedIn = Boolean(document.querySelector('img[alt=avatar]')) || /退出登录|Hi,\s*\S+/.test(text);
      return { captcha, quota, rate, login: loginPage || (!loggedIn && /登录可查看|登录后查看/.test(text)), loggedIn };
    });
    if (g?.captcha) throw new Error('ECHOTIK_CAPTCHA');
    if (g?.quota) throw new Error('ECHOTIK_QUOTA');
    if (g?.rate) throw new Error('ECHOTIK_RATE_LIMITED');
    if (g?.login) throw new Error('ECHOTIK_LOGIN_REQUIRED');

    // 先消费首屏响应，并等待分页条出现
    let lastCaptured = await receive(null, 12_000);
    await page.waitForFunction(() => Boolean(document.querySelector('button.et-pagination-size-trigger, .et-pagination-bar button.et-pagination-page')), undefined, { timeout: 15_000 }).catch(() => {});

    // 如果当前每页条数不是 wantSize（默认 50），点击下拉切换到 50
    const switched = await page.evaluate(async (size) => {
      const trigger = document.querySelector('button.et-pagination-size-trigger');
      if (!trigger) return { ok: false, reason: 'no-trigger' };
      const cur = (trigger.innerText || '').trim();
      if (cur === String(size)) return { ok: true, already: true };
      trigger.click();
      await new Promise((r) => setTimeout(r, 400));
      const opts = [...document.querySelectorAll('[role="option"], [role="menuitem"], [data-radix-popper-content-wrapper] *, li, button')];
      const match = opts.find((el) => el !== trigger && (el.innerText || '').trim() === String(size) && el.offsetParent !== null);
      if (!match) return { ok: false, reason: 'no-option' };
      match.click();
      return { ok: true, clicked: String(size) };
    }, wantSize);
    if (switched?.ok && !switched.already) {
      pending.clear();
      const afterSize = await receive(1, 15_000);
      if (afterSize) lastCaptured = afterSize;
    }

    const pages = [];
    let lastPage = null;
    const clickToPage = async (targetPage) => {
      pending.clear();
      const act = await page.evaluate((tp) => {
        const btns = [...document.querySelectorAll('.et-pagination-bar button.et-pagination-page, [class*=pagination] button.et-pagination-page')];
        const curBtn = btns.find((b) => b.getAttribute('aria-current') === 'page' || b.classList.contains('et-pagination-page-active'));
        const curPage = Number((curBtn?.innerText || '').trim()) || 1;
        if (curPage === tp) return { kind: 'same', curPage };
        const exact = btns.find((b) => (b.innerText || '').trim() === String(tp) && !b.disabled);
        if (exact) { exact.click(); return { kind: 'exact', curPage }; }
        const jumpInput = document.querySelector('.et-pagination-bar input[type="text"], .et-pagination-bar input[type="number"], [class*=pagination] input');
        if (jumpInput) {
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
          setter?.call(jumpInput, String(tp));
          jumpInput.dispatchEvent(new Event('input', { bubbles: true }));
          jumpInput.dispatchEvent(new Event('change', { bubbles: true }));
          jumpInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
          jumpInput.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
          return { kind: 'jump', curPage };
        }
        if (tp > curPage) {
          const next = document.querySelector('button.et-pagination-arrow[aria-label*="Next" i], button[aria-label*="下一页"]');
          if (next && !next.disabled) { next.click(); return { kind: 'next', curPage }; }
        }
        return { kind: 'none', curPage };
      }, targetPage);
      return act;
    };

    for (let targetPage = startPage; targetPage < startPage + pageCount; targetPage++) {
      let resp = null;
      if (lastCaptured && lastCaptured.page === targetPage && (!lastCaptured.perPage || lastCaptured.perPage === wantSize || !switched?.ok)) {
        resp = lastCaptured;
        lastCaptured = null;
      } else {
        await sleep(Math.round(paceMs * (0.85 + Math.random() * 0.3)));
        // 如果目标页离当前页超过 1 且没有跳页框，逐页往前翻到 targetPage
        let hopGuard = 0;
        while (hopGuard++ < 30) {
          const act = await clickToPage(targetPage);
          if (act.kind === 'same') { resp = lastCaptured; break; }
          if (act.kind === 'none') break;
          if (act.kind === 'next' && targetPage > act.curPage + 1) {
            await receive(act.curPage + 1, 15_000);
            await sleep(Math.round(paceMs * (0.85 + Math.random() * 0.3)));
            continue;
          }
          resp = await receive(targetPage, 18_000);
          break;
        }
      }
      if (!resp) {
        pages.push({ page: targetPage, status: 0, code: -1, msg: '页面翻页未捕获到 /api/v1/data/products 响应', meta: null, rows: [], error: '未捕获到分页响应' });
        break;
      }
      pages.push({ page: resp.page, status: resp.status, code: resp.code, msg: resp.msg, meta: resp.meta, rows: resp.rows });
      if (!resp.rows.length) break;
      const lp = resp.meta && (resp.meta.last_page || resp.meta.lastPage);
      if (lp && targetPage >= lp) { lastPage = lp; break; }
    }

    return {
      ok: true,
      mode: 'ui-cdp',
      headers: { has: true, source: 'cdp-response' },
      sizeSwitched: switched,
      pages,
      lastPage,
    };
  } finally {
    await page.cdp('Network.disable').catch(() => {});
  }
}

function claimTaskSpaceSource({ checkProfile = false } = {}) {
  return `
const entry = (await listTaskSpaces()).find((s) => s.name === payload.taskSpace);
if (entry && entry.ownership !== 'agent' && !payload.allowClaim) throw new Error('USER_CONTROL');
${checkProfile ? "if (entry && payload.profileId && String(entry.profileId) !== payload.profileId) throw new Error('EGO_PROFILE_MISMATCH');" : ''}
let task = null;
if (!entry) task = await createTaskSpace(payload.taskSpace, payload.profileId ? { profileId: payload.profileId } : undefined);
else if (entry.ownership === 'user') task = await claimTaskSpace(entry.id);
else if (entry.ownership === 'agentDelegatedToUser') task = await takeOverTaskSpace(entry.id);
else task = await useTaskSpace(payload.taskSpace);
if (!task || typeof task !== 'object') task = await (entry ? useTaskSpace(payload.taskSpace) : createTaskSpace(payload.taskSpace, payload.profileId ? { profileId: payload.profileId } : undefined));`;
}

export function buildActionScript(action, payload = {}) {
  if (action === 'echotik-ranking') return `
const payload = ${JSON.stringify(payload)};
${claimTaskSpaceSource({ checkProfile: true })}
const page = await task.newPage();
try {
  const result = await (${String(collectRankingPage)})(page, payload);
  console.log('${RESULT_MARKER}' + JSON.stringify(result));
} finally { await page.close().catch(() => {}); }`;
  if (action === 'echotik-image-search' && payload.rawRows) return `
const payload = ${JSON.stringify(payload)};
${claimTaskSpaceSource({ checkProfile: true })}
const page = await task.newPage();
try {
  const result = await (${String(searchByImagePage)})(page,payload);
  console.log('${RESULT_MARKER}'+JSON.stringify(result));
} finally { await page.close().catch(()=>{}); }`;
  if (action === 'echotik-year-overview') return `
const payload = ${JSON.stringify(payload)};
const id = String(payload.productId || '');
if (!/^\\d{10,25}$/.test(id)) throw new Error('商品 ID 无效');
const splitDate = (s) => /^20\\d{2}\\/\\d{2}\\/\\d{2}$/.test(s) && Number.isFinite(Date.parse(s.replaceAll('/', '-') + 'T00:00:00Z')) && new Date(s.replaceAll('/', '-') + 'T00:00:00Z').toISOString().slice(0,10).replaceAll('-', '/') === s;
if (![payload.start, payload.end].every(s => typeof s === 'string' && splitDate(s)) || Number(payload.end.slice(0,4)) !== Number(payload.start.slice(0,4)) + 1 || payload.start.slice(4) !== payload.end.slice(4)) throw new Error('请指定相隔一周年的有效起止日期');
${claimTaskSpaceSource({ checkProfile: true })}
// 一个工作空间只保留一个 echotik 标签反复使用：遗留的登录页会被顺手关掉，避免每次都新开标签把 Ego 的页面额度（8 个）占满。
const eBase = payload.echotikBase || 'https://echotik.live';
const eOrigin = new URL(eBase).origin;
const allTabs = (await task.tabs()).filter(t => t.label);
const isEchTab = (t) => { try { return new URL(t.url).origin === eOrigin; } catch { return false; } };
const echTabs = allTabs.filter(isEchTab);
let keepTab = echTabs.find(t => t.openedBy !== 'unknown' && !/\\/login(?:[?#]|$)/.test(String(t.url || ''))) || echTabs[0] || allTabs.find(t => t.url === 'chrome://newtab/') || null;
for (const t of echTabs) {
  if (keepTab && t.label === keepTab.label) continue;
  if (!keepTab) { keepTab = t; continue; }
  try { await task.page(t.label).close(); } catch {}
}
const reusedTab = Boolean(keepTab);
const page = keepTab ? task.page(keepTab.label) : await task.newPage();
let handedOff = false;
try {
try { await page.goto(new URL('/products/' + id, payload.echotikBase || 'https://echotik.live').href); }
catch (error) { if (!String(error && error.message).includes('navigation committed')) throw error; }
const submit = (beforeSubmit) => (${String(readYearOverview)})(page, payload.start, payload.end, beforeSubmit);
let overview;
try {
  overview = payload.includeTrend ? await (${String(readSubmittedYearTrend)})(page, {
    origin: new URL(await page.url()).origin, id, start: payload.start, end: payload.end, submit,
  }) : await submit();
} catch (error) {
  const gate = await page.evaluate(${String(echotikGate)}).catch(() => null);
  if (gate?.login || gate?.captcha) {
    handedOff = true;
    // 遇到登录墙：把窗口切到登录页并交还给人，同时抛阻塞错误让任务停下等人处理。
    if (gate.login) { try { await page.goto(new URL('/login', payload.echotikBase || 'https://echotik.live').href); } catch (navError) { if (!String(navError && navError.message).includes('navigation committed')) throw navError; } }
    await task.handOff();
    throw new Error(gate.login ? 'ECHOTIK_LOGIN_REQUIRED' : 'ECHOTIK_CAPTCHA');
  }
  if (gate?.rate || gate?.blocked) throw new Error(gate.rate ? 'ECHOTIK_RATE_LIMITED' : 'ECHOTIK_QUOTA');
  throw error;
}
if (new URL(await page.url()).pathname.replace(/\\/$/, '') !== '/products/' + id) throw new Error('详情页商品 ID 不匹配');
// 同一详情页 SSR 里附带真实运费字段：优先直接从已加载的页面 HTML 读取（0ms），读不到再回退 fetch。
let shipping = null;
try {
  shipping = await page.evaluate(async (pid) => {
    const parseFromHtml = (text) => {
      const m1 = text.match(/"shipping_price"\\s*:\\s*"([^"]*)"/);
      const m2 = text.match(/"is_free_shipping"\\s*:\\s*([^,}\\]]+)/);
      return (m1 || m2) ? { status: 200, shipping_price: m1 ? m1[1] : '', is_free_shipping: m2 ? m2[1] : '' } : null;
    };
    const inlineHit = parseFromHtml(document.documentElement.innerHTML || '');
    if (inlineHit) return inlineHit;
    try {
      const res = await fetch('/products/' + encodeURIComponent(pid), { credentials: 'include' });
      const text = await res.text();
      return parseFromHtml(text) || { status: res.status, shipping_price: '', is_free_shipping: '' };
    } catch (error) { return { error: String((error && error.message) || error) }; }
  }, id).catch((error) => ({ error: String((error && error.message) || error) }));
} catch (error) { shipping = { error: String((error && error.message) || error) }; }
// 按销售额门槛按需取主图：366天总销售额连 $800 都不到（且非目标/已出收款锚）不浪费时间抓封面图。
const parseDispUsd = (s) => {
  const clean = String(s || '').replace(/[$,\\s]/g, '');
  const m = clean.match(/^([\\d.]+)(万|亿|[KMB])?$/i);
  if (!m) return null;
  const mul = { '万': 1e4, '亿': 1e8, K: 1e3, M: 1e6, B: 1e9, k: 1e3, m: 1e6, b: 1e9 }[m[2]] || 1;
  return Number(m[1]) * mul;
};
const gmvNum = parseDispUsd(overview.gmvUsdDisplay);
const needCover = payload.includeCover !== false && (!payload.minCoverGmv || gmvNum == null || gmvNum >= Number(payload.minCoverGmv));
let cover = null;
if (needCover) try {
  const readCover = ${String(echotikCoverFromPage)};
  let info = await page.evaluate(readCover, id).catch(() => null);
  if (!info) {
    try {
      await page.waitForFunction((pid) => Boolean((${String(echotikCoverFromPage)})(pid)), id, { timeout: 5000 });
      info = await page.evaluate(readCover, id);
    } catch {}
  }
  if (info && info.productId === id) {
    const fs = await import('node:fs/promises');
    const os = await import('node:os');
    const path = await import('node:path');
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'tkf-year-cover-'));
    const file = path.join(temp, id + '.webp');
    try {
      const response = await page.fetch(info.coverUrl, { saveAs: file, timeout: 15000 });
      if (response.ok) {
        const bytes = await fs.readFile(file);
        if (bytes.length > 1000 && bytes.length <= 12 * 1024 * 1024) cover = { ...info, base64: bytes.toString('base64') };
      }
    } finally { await fs.rm(temp, { recursive: true, force: true }).catch(() => {}); }
  }
} catch (error) { cover = { error: String((error && error.message) || error) }; }
(typeof cliLog === 'function' ? cliLog : console.log)('${RESULT_MARKER}' + JSON.stringify({ ok: true, productId: id, ...overview, shipping, cover }));
} finally {
  if (!handedOff) {
    try { if (!entry) await task.finish({ keep: [] }); else if (!reusedTab) await page.close(); } catch {}
  }
}
`;
  if (action === 'tk-search') return `
const payload = ${JSON.stringify(payload)};
const keyword = String(payload.keyword || '').trim();
if (!keyword) throw new Error('TK 搜索关键词不能为空');
${profileGuardSource(payload)}
${claimTaskSpaceSource()}
const tkOrigin = 'https://shop.tiktok.com';
const tabs = (await task.tabs()).filter(t => t.label);
const tkTabs = tabs.filter(t => { try { return new URL(t.url).origin === tkOrigin; } catch { return false; } });
let keep = tkTabs[0] || tabs.find(t => t.url === 'chrome://newtab/') || null;
for (const t of tkTabs) { if (keep && t.label !== keep.label) try { await task.page(t.label).close(); } catch {} }
const reused = Boolean(keep);
const page = keep ? task.page(keep.label) : await task.newPage();
let handedOff = false;
try {
  const targetUrl = tkOrigin + '/us/s?q=' + encodeURIComponent(keyword);
  try { await page.goto(targetUrl); }
  catch (e) { if (!String(e && e.message).includes('navigation committed')) throw e; }
  await page.waitForFunction(() => document.readyState !== 'loading' && (document.body.innerText.length > 80 || /verify to continue|captcha/i.test(document.body.innerText)), undefined, { timeout: 25000 }).catch(() => {});
  await new Promise(r => setTimeout(r, 2000));
  const data = await page.evaluate((kw) => {
    const bodyText = document.body.innerText || '';
    if (/region_not_match/i.test(location.href) || (location.hostname === 'shop.tiktok.com' && !location.pathname.startsWith('/us/'))) return { regionMismatch: true, url: location.href };
    if (/verify to continue|security check|drag the slider|captcha/i.test(bodyText)) return { captcha: true };
    const noResults = /no results found/i.test(bodyText);
    // 如果页面出现 Recommended for you，截断其后的所有卡片，只认上方搜索结果
    let recY = Infinity;
    for (const el of document.querySelectorAll('h1,h2,h3,div,span,p')) {
      const t = (el.textContent || '').trim();
      if (/^recommended for you$/i.test(t) || /^you may also like$/i.test(t)) {
        const y = el.getBoundingClientRect().top + window.scrollY;
        if (y > 50 && y < recY) recY = y;
      }
    }
    const parseSold = (s) => {
      const m = String(s || '').match(/([\\d,.]+)\\s*([KkMm])?\\s*sold/i);
      if (!m) return null;
      const n = parseFloat(m[1].replace(/,/g, ''));
      if (!Number.isFinite(n)) return null;
      const u = (m[2] || '').toUpperCase();
      return Math.round(n * (u === 'M' ? 1e6 : u === 'K' ? 1e3 : 1));
    };
    const seen = new Set();
    const items = [];
    for (const a of document.querySelectorAll('a[href*="/pdp/"], a[href*="/view/product/"]')) {
      const y = a.getBoundingClientRect().top + window.scrollY;
      if (y >= recY) continue;
      const m = (a.getAttribute('href') || '').match(/(?:\\/pdp\\/|\\/view\\/product\\/)(\\d{15,22})/);
      if (!m || seen.has(m[1])) continue;
      seen.add(m[1]);
      const card = a.closest('[class*="product"], [class*="card"], [class*="item"], li, article') || a;
      const text = (card.innerText || a.innerText || '').trim();
      const priceM = text.match(/\\$\\s*(\\d+(?:\\.\\d{1,2})?)/);
      const soldM = text.match(/[\\d,.]+\\s*[KkMm]?\\s*sold/i);
      const img = card.querySelector('img');
      const titleLines = text.split(/\\n+/).map(x => x.trim()).filter(x => x.length >= 12 && !/^\\$/.test(x) && !/sold$/i.test(x));
      items.push({
        id: m[1],
        title: titleLines[0] || (img && img.alt) || '',
        price: priceM ? parseFloat(priceM[1]) : null,
        sold: parseSold(soldM ? soldM[0] : ''),
        soldDisplay: soldM ? soldM[0] : '',
        coverUrl: img ? (img.currentSrc || img.src || '') : '',
        url: 'https://shop.tiktok.com/us/pdp/' + m[1],
        keyword: kw,
      });
    }
    return { captcha: false, rateLimited: noResults, items };
  }, keyword);
  if (data.regionMismatch) throw new Error('TK_REGION_MISMATCH: ' + (data.url || ''));
  if (data.captcha) {
    handedOff = true;
    await task.handOff();
    throw new Error('TK_CAPTCHA');
  }
  cliLog('${RESULT_MARKER}' + JSON.stringify({ ok: true, keyword, rateLimited: Boolean(data.rateLimited), items: data.items || [] }));
} finally {
  if (!handedOff && !reused) await page.close().catch(() => {});
}
`;
  if (action === 'tk-pdp-verify') return `
const payload = ${JSON.stringify(payload)};
const id = String(payload.productId || '');
if (!/^\\d{15,22}$/.test(id)) throw new Error('TK 商品 ID 无效');
${profileGuardSource(payload)}
${claimTaskSpaceSource()}
const tkOrigin = 'https://shop.tiktok.com';
const tabs = (await task.tabs()).filter(t => t.label);
const tkTabs = tabs.filter(t => { try { return new URL(t.url).origin === tkOrigin; } catch { return false; } });
let keep = tkTabs[0] || tabs.find(t => t.url === 'chrome://newtab/') || null;
for (const t of tkTabs) { if (keep && t.label !== keep.label) try { await task.page(t.label).close(); } catch {} }
const reused = Boolean(keep);
const page = keep ? task.page(keep.label) : await task.newPage();
let handedOff = false;
try {
  const url = tkOrigin + '/us/pdp/' + id;
  try { await page.goto(url); }
  catch (e) { if (!String(e && e.message).includes('navigation committed')) throw e; }
  await page.waitForFunction(() => document.readyState !== 'loading' && (document.body.innerText.length > 100 || /verify to continue|captcha/i.test(document.body.innerText)), undefined, { timeout: 25000 }).catch(() => {});
  await new Promise(r => setTimeout(r, 1800));
  const info = await page.evaluate((pid) => {
    const body = document.body.innerText || '';
    if (/region_not_match/i.test(location.href) || (location.hostname === 'shop.tiktok.com' && !location.pathname.startsWith('/us/'))) return { regionMismatch: true, url: location.href };
    if (/verify to continue|security check|drag the slider|captcha/i.test(body)) return { captcha: true };
    if (/product not available|page not found|sold out/i.test(body) && !/\\$\\d/.test(body)) return { unavailable: true, snippet: body.slice(0, 160) };
    const h1 = document.querySelector('h1');
    const title = (h1 && h1.innerText || document.title || '').trim();
    const parseNum = (s) => { const n = parseFloat(String(s || '').replace(/[^\\d.]/g, '')); return Number.isFinite(n) ? n : null; };
    const parseSold = (s) => {
      const m = String(s || '').match(/([\\d,.]+)\\s*([KkMm])?\\s*sold/i);
      if (!m) return null;
      const n = parseFloat(m[1].replace(/,/g, ''));
      if (!Number.isFinite(n)) return null;
      const u = (m[2] || '').toUpperCase();
      return Math.round(n * (u === 'M' ? 1e6 : u === 'K' ? 1e3 : 1));
    };
    const prices = [...body.matchAll(/\\$\\s*(\\d+(?:\\.\\d{1,2})?)/g)].map(m => parseFloat(m[1])).filter(Number.isFinite);
    const price = prices[0] ?? null;
    // 划线价（取 <del> / <s> / line-through 元素）
    let listPrice = null;
    for (const el of document.querySelectorAll('del, s, [style*="line-through"], [class*="origin"], [class*="original"]')) {
      const m = (el.innerText || '').match(/\\$\\s*(\\d+(?:\\.\\d{1,2})?)/);
      if (m) { listPrice = parseFloat(m[1]); break; }
    }
    // 运费（Free shipping = 0，否则取 shipping 行金额）
    let shipping = null, shippingDisplay = '', isFreeShipping = null;
    if (/free\\s+shipping/i.test(body)) { shipping = 0; shippingDisplay = 'Free shipping'; isFreeShipping = 1; }
    else {
      const sm = body.match(/(?:shipping|delivery)[^\\n$]{0,40}\\$\\s*(\\d+(?:\\.\\d{1,2})?)/i);
      if (sm) { shipping = parseFloat(sm[1]); shippingDisplay = '$' + shipping.toFixed(2); isFreeShipping = shipping === 0 ? 1 : 0; }
    }
    // 规则：划线价等于运费金额是抓错了，置空
    if (listPrice != null && shipping != null && Math.abs(listPrice - shipping) < 0.01) listPrice = null;
    const soldM = body.match(/([\\d,.]+\\s*[KkMm]?\\s*sold)/i);
    const sold = parseSold(soldM ? soldM[1] : '');
    const ratingM = body.match(/\\b([345]\\.\\d)\\s*(?:\\/\\s*5|out of 5|\\([\\d,.]+\\))/i) || body.match(/\\b([345]\\.\\d)\\b/);
    const revM = body.match(/\\(([\\d,.]+[Kk]?)\\s*(?:reviews?|ratings?)?\\)/i) || body.match(/([\\d,.]+[Kk]?)\\s*reviews?/i);
    let shop = '';
    for (const a of document.querySelectorAll('a[href*="/shop/"], a[href*="/seller/"]')) {
      const t = (a.innerText || '').trim();
      if (t && t.length < 60 && !/visit|follow|shop now/i.test(t)) { shop = t; break; }
    }
    const imgs = [...document.querySelectorAll('img')]
      .map(im => ({ src: im.currentSrc || im.src || '', area: (im.naturalWidth || im.width || 0) * (im.naturalHeight || im.height || 0), w: im.naturalWidth || 0, h: im.naturalHeight || 0 }))
      .filter(x => /^https?:/.test(x.src) && x.area >= 40000 && !/avatar|icon|logo/i.test(x.src))
      .sort((a, b) => b.area - a.area);
    const fabricM = body.match(/(?:material|fabric|composition)[:\\s]+([^\\n]{3,80})/i);
    return {
      captcha: false, unavailable: false, productId: pid, title, shop,
      price, listPrice, shipping, shippingDisplay, isFreeShipping,
      sold, soldDisplay: soldM ? soldM[1] : '',
      rating: ratingM ? parseNum(ratingM[1]) : null,
      reviews: revM ? revM[1] : '',
      fabric: fabricM ? fabricM[1].trim() : '',
      coverUrl: imgs[0]?.src || '',
      url: location.href,
    };
  }, id);
  if (info.regionMismatch) throw new Error('TK_REGION_MISMATCH: ' + (info.url || ''));
  if (info.captcha) {
    handedOff = true;
    await task.handOff();
    throw new Error('TK_CAPTCHA');
  }
  let cover = null;
  if (info.coverUrl) {
    try {
      const fs = await import('node:fs/promises');
      const os = await import('node:os');
      const path = await import('node:path');
      const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'tkf-tkpdp-'));
      const file = path.join(temp, id + '.jpg');
      try {
        const res = await page.fetch(info.coverUrl, { saveAs: file, timeout: 15000 });
        if (res.ok) {
          const bytes = await fs.readFile(file);
          if (bytes.length > 1000 && bytes.length <= 12 * 1024 * 1024) cover = { url: info.coverUrl, base64: bytes.toString('base64') };
        }
      } finally { await fs.rm(temp, { recursive: true, force: true }).catch(() => {}); }
    } catch {}
  }
  cliLog('${RESULT_MARKER}' + JSON.stringify({ ok: true, ...info, cover }));
} finally {
  if (!handedOff && !reused) await page.close().catch(() => {});
}
`;
  if (action === 'echotik-cover') return `
const payload = ${JSON.stringify(payload)};
const id = String(payload.productId || '');
if (!/^\\d{10,25}$/.test(id)) throw new Error('商品 ID 无效');
${profileGuardSource(payload)}
const spaces = await listTaskSpaces();
const entry = spaces.find((s) => s.name === payload.taskSpace);
if (entry && entry.ownership !== 'agent' && !payload.allowClaim) throw new Error('USER_CONTROL');
let task = null;
if (!entry) task = await createTaskSpace(payload.taskSpace);
else if (entry.ownership === 'user') task = await claimTaskSpace(entry.id);
else if (entry.ownership === 'agentDelegatedToUser') task = await takeOverTaskSpace(entry.id);
else task = await useTaskSpace(payload.taskSpace);
if (!task || typeof task !== 'object') task = await (entry ? useTaskSpace(payload.taskSpace) : createTaskSpace(payload.taskSpace));
// 复用同一个 echotik 标签，关闭遗留的登录页，避免封面补取时每次新开标签占满页面额度。
const cBase = payload.echotikBase || 'https://echotik.live';
const cOrigin = new URL(cBase).origin;
const cTabs = (await task.tabs()).filter(t => t.label);
const isEchTab2 = (t) => { try { return new URL(t.url).origin === cOrigin; } catch { return false; } };
const cEch = cTabs.filter(isEchTab2);
let cKeep = cEch.find(t => t.openedBy !== 'unknown' && !/\\/login(?:[?#]|$)/.test(String(t.url || ''))) || cEch[0] || cTabs.find(t => t.url === 'chrome://newtab/') || null;
for (const t of cEch) {
  if (cKeep && t.label === cKeep.label) continue;
  if (!cKeep) { cKeep = t; continue; }
  try { await task.page(t.label).close(); } catch {}
}
const cReused = Boolean(cKeep);
const page = cKeep ? task.page(cKeep.label) : await task.newPage();
try {
  try { await page.goto(cBase + '/products/' + id); }
  catch (error) { if (!String(error.message).includes('navigation committed')) throw error; }
  const readCover = ${String(echotikCoverFromPage)};
  const readGate = ${String(echotikGate)};
  await page.waitForFunction((id) => Boolean((${String(echotikCoverFromPage)})(id)) || (${String(echotikGate)})().blocked,
    id, { timeout: 25000 });
  const g = await page.evaluate(readGate);
  if (g.blocked) {
    if (g.login) { try { await page.goto(cBase + '/login'); } catch {} }
    await task.handOff();
    throw new Error(g.login ? 'ECHOTIK_LOGIN_REQUIRED' : g.captcha ? 'ECHOTIK_CAPTCHA' : g.rate ? 'ECHOTIK_RATE_LIMITED' : 'ECHOTIK_QUOTA');
  }
  const cover = await page.evaluate(readCover, id);
  if (!cover || cover.productId !== id) throw new Error('没有找到当前商品的已加载主图');
  // 使用已真机验证的浏览器下载通道；普通页面 fetch 在 CDN 跨域时可能失败。
  const fs = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'tkf-cover-'));
  const file = path.join(temp, id + '.webp');
  const response = await page.fetch(cover.coverUrl, { saveAs: file, timeout: 15000 });
  if (!response.ok) throw new Error('主图下载 HTTP ' + response.status);
  const bytes = await fs.readFile(file);
  if (bytes.length > 12 * 1024 * 1024) throw new Error('主图超过大小限制');
  const image = { base64: bytes.toString('base64') };
  if (!cReused) await page.close();
  cliLog('${RESULT_MARKER}' + JSON.stringify({ ok: true, ...cover, ...image }));
} catch (error) {
  const cBlocking = /ECHOTIK_LOGIN_REQUIRED|ECHOTIK_CAPTCHA|ECHOTIK_RATE_LIMITED|ECHOTIK_QUOTA/.test(error.message);
  if (!cBlocking && !cReused) await page.close().catch(() => {});
  throw error;
}
`;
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
    // 以图搜款走 v2 页面流程（页面上传图片 → 搜索 → CDP 读接口响应），不再依赖页面 XHR 钩子抓签名头
    echotikImageSearch: async (o) => {
      const raw = await run('echotik-image-search', { ...o, rawRows: true }, { timeoutMs: 240_000 });
      const pages = (raw.pages || []).map((pg) => ({ ...pg, rows: Array.isArray(pg.rows) ? pg.rows.map(compactEchotikProduct).filter(Boolean) : [] }));
      return { ...raw, pages };
    },
    echotikLongwindow: (o) => run('echotik-longwindow', o, { timeoutMs: 150_000 }),
    echotikYearOverview: (o) => run('echotik-year-overview', o, { timeoutMs: 150_000 }),
    echotikRecallBatch: (o) => run('echotik-image-search', { ...o, rawRows: true, pages: o.pages || (o.pageOnly ? 2 : 6), exportLimit: o.kind === 'keyword' && !o.pageOnly ? 200 : undefined }, { timeoutMs: 180_000 }),
    echotikRecallPage: (o) => run('echotik-recall-page', o, { timeoutMs: 90_000 }),
    echotikProductMedia: (o) => run('echotik-product-media', o, { timeoutMs: 60_000 + (o.productIds || []).length * 90_000 }),
    echotikCover: (o) => run('echotik-cover', o, { timeoutMs: 90_000 }),
    // TK 优先流程（5tk-similar-pricing）：低频搜款补盲 + 详情页一手现价/运费/高清主图核验
    tkSearch: (o) => run('tk-search', o, { timeoutMs: 90_000 }),
    tkPdpVerify: (o) => run('tk-pdp-verify', o, { timeoutMs: 90_000 }),
    // 品牌官网类目页：每页约 30 秒，Shopify 页内接口再给 3 分钟
    brandCatalog: (o) => run('brand-catalog', o, { timeoutMs: 90_000 + (o.pages || 1) * 40_000 + (o.shopifyHandle ? 180_000 : 0) }),
    // 浏览器取图（服务端下载 403 时兜底）：每张最多约 60 秒
    brandImage: (o) => run('brand-image', o, { timeoutMs: 60_000 + (o.urls || []).length * 60_000 }),
    // 详情页 UI 采集一批：每款约 90 秒 + 60 秒余量；onItem(item) 每采完一款回调一次（服务端当场落库）
    echotikDetail: (o, { onItem = null, onLog = null, itemTimeoutMs = 90_000 } = {}) => run('echotik-detail', o, { timeoutMs: 60_000 + (o.targets || []).length * itemTimeoutMs, onItem, onLog }),
  };
}
