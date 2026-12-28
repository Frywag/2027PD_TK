// 在 echotik.live 页面里执行的脚本（通过 Ego 的 js() 送进页面）。
// 写成真函数、用 fn.toString() 拼进页面，Node 测试和 Playwright 假页面可以直接调用同一份代码。
// 函数里不能引用模块里的其他名字。
//
// 做法来自 echotik-pricing-workflow / tk-echotik-image-match 两个 skill 的实测：
// 直接从外面调接口会被防火墙拦，要在页面里、带上页面自己请求时用的 authorization / x-user-id
// 等请求头去调。这里在页面里装一个“任务包”，拦截页面自己的 XHR/fetch 记下这些请求头。
//
// 验证情况：接口地址、返回结构、错误码按两个 skill 的录制写；在 Ego Lite 真机上**未验证**，
// 先跑 scripts/echotik-probe.mjs 看一遍（docs/真机核对清单.md）。

/** 只认当前商品详情页、带同一商品 ID 的已加载主图，排除头像/店铺图/推荐商品。 */
export function echotikCoverFromPage(productId) {
  const id = String(productId || '');
  if (!/^\d{10,25}$/.test(id) || location.pathname.replace(/\/$/, '') !== `/products/${id}`) return null;
  for (const image of document.images) {
    const src = image.currentSrc || image.src || '';
    let u;
    try { u = new URL(src); } catch { continue; }
    if (u.protocol !== 'https:' || u.hostname !== 'cdn.echotik.live') continue;
    if (!u.pathname.includes('/product-cover/') || !new RegExp(`/${id}_0\\.(?:webp|jpe?g|png)$`, 'i').test(u.pathname)) continue;
    if (image.naturalWidth < 200 || image.naturalHeight < 200) continue;
    return { productId: id, coverUrl: src, width: image.naturalWidth, height: image.naturalHeight };
  }
  return null;
}

/** 页面任务包：记录请求头、节流请求、长任务轮询。 */
export function echotikKitFactory() {
  const kit = { v: 0, headers: null, headerSource: '', tasks: {}, lastRequestAt: 0, log: [] };
  // x-7f3a9c 是 Echotik 页面请求里带的自定义签名头（缺少时 403/10016）；content-type（缺时返回 HTML 错误页）和 x-secondary-currency 也要保留
  const KEEP = ['authorization', 'x-user-id', 'x-region', 'x-lang', 'x-currency', 'x-secondary-currency', 'accept', 'content-type', 'x-timezone', 'x-device-id', 'x-7f3a9c'];
  const remember = (url, headers, via) => {
    if (!/\/api\/v1\//.test(String(url || ''))) return;
    const picked = {};
    for (const [k, v] of Object.entries(headers || {})) if (KEEP.includes(String(k).toLowerCase())) picked[String(k).toLowerCase()] = String(v);
    if (Object.keys(picked).length) { kit.headers = { ...(kit.headers || {}), ...picked }; kit.headerSource = via; }
  };
  // 热更新时 hook 不应继续写旧闭包里的任务包。
  window.__tkfRememberHeaders = remember;
  try {
    const OrigOpen = XMLHttpRequest.prototype.open;
    const OrigSet = XMLHttpRequest.prototype.setRequestHeader;
    const OrigSend = XMLHttpRequest.prototype.send;
    if (!XMLHttpRequest.prototype.__tkfHooked) {
      XMLHttpRequest.prototype.open = function open(method, url, ...rest) { this.__tkfUrl = url; this.__tkfHeaders = {}; return OrigOpen.call(this, method, url, ...rest); };
      XMLHttpRequest.prototype.setRequestHeader = function setRequestHeader(k, v) { try { this.__tkfHeaders[k] = v; } catch (_) {} return OrigSet.call(this, k, v); };
      XMLHttpRequest.prototype.send = function send(body) { try { window.__tkfRememberHeaders(this.__tkfUrl, this.__tkfHeaders, 'xhr'); } catch (_) {} return OrigSend.call(this, body); };
      XMLHttpRequest.prototype.__tkfHooked = true;
    }
    if (!window.__tkfFetchHooked) {
      const origFetch = window.fetch.bind(window);
      window.__tkfOrigFetch = origFetch;
      window.fetch = (input, init = {}) => {
        try {
          const url = typeof input === 'string' ? input : (input && input.url) || '';
          const h = init.headers || (input && input.headers) || {};
          const plain = typeof Headers !== 'undefined' && h instanceof Headers ? Object.fromEntries(h.entries()) : h;
          window.__tkfRememberHeaders(url, plain, 'fetch');
        } catch (_) {}
        return origFetch(input, init);
      };
      window.__tkfFetchHooked = true;
    }
  } catch (error) { kit.log.push('hook:' + String(error && error.message || error)); }

  // 本地存储里的令牌（有的版本把 token 存在 localStorage）
  kit.storageToken = () => {
    try {
      for (const store of [localStorage, sessionStorage]) {
        for (let i = 0; i < store.length; i++) {
          const key = store.key(i);
          if (!/token|auth/i.test(key)) continue;
          let value = store.getItem(key) || '';
          try { const parsed = JSON.parse(value); value = (parsed && (parsed.token || parsed.access_token || parsed.accessToken || (parsed.value && parsed.value.token))) || value; } catch (_) {}
          if (typeof value === 'string' && value.length > 20 && value.length < 4000) return { key, value: /^bearer /i.test(value) ? value : `Bearer ${value}` };
        }
      }
    } catch (_) {}
    return null;
  };

  kit.start = (key, run) => {
    kit.tasks[key] = { state: 'running' };
    Promise.resolve().then(run).then(
      (value) => { kit.tasks[key] = { state: 'done', value }; },
      (error) => { kit.tasks[key] = { state: 'error', error: String((error && error.message) || error).slice(0, 400) }; },
    );
    return true;
  };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  kit.pace = async (minMs) => {
    const gap = minMs * (0.8 + Math.random() * 0.4);
    const wait = kit.lastRequestAt + gap - Date.now();
    if (wait > 0) await sleep(wait);
    kit.lastRequestAt = Date.now();
  };

  /** 带页面请求头调 echotik 接口；返回 { status, code, msg, data, meta }。 */
  kit.api = async (path, { paceMs = 1000, method = 'GET', body = null } = {}) => {
    await kit.pace(paceMs);
    const headers = { accept: 'application/json, text/plain, */*', ...(kit.headers || {}) };
    if (!headers.authorization || !['xhr', 'fetch'].includes(kit.headerSource)) throw new Error('ECHOTIK_HEADERS_NOT_CAPTURED');
    const doFetch = window.__tkfOrigFetch || window.fetch.bind(window);
    const res = await doFetch(path, { method, credentials: 'include', headers: body instanceof FormData ? Object.fromEntries(Object.entries(headers).filter(([k]) => k !== 'content-type')) : headers, body });
    let json = null;
    try { json = await res.json(); } catch (_) { json = null; }
    const code = json && (json.code ?? json.status_code);
    const msg = String((json && (json.msg || json.message)) || '');
    return { status: res.status, code, msg, data: json ? json.data : null, meta: json ? json.meta : null };
  };
  return kit;
}

/** 识别登录页、滑块、配额用完、访问过频。只识别，不处理。 */
export function echotikGate() {
  const text = String((document.body && document.body.innerText) || '').slice(0, 3000);
  const title = document.title || '';
  const href = location.href || '';
  const captcha = /安全验证|拖动滑块|向右滑动|验证码|Security Check|captcha/i.test(text.slice(0, 1500)) || /captcha|punish/i.test(href)
    || [...document.querySelectorAll('iframe')].some((f) => /captcha|geetest|nc_/i.test(String(f.src || '')));
  const quota = /访问量已经达到限制|今日访问次数已用完|daily limit/i.test(text);
  const rate = /访问频次异常|临时封禁|无访问权限|请求过于频繁|too many requests/i.test(text);
  const loginPage = /\/login(?:[/?#]|$)/.test(location.pathname) || /欢迎来到\s*EchoTik/.test(text.slice(0, 800));
  const loggedIn = Boolean(document.querySelector('img[alt=avatar]')) || /退出登录|Hi,\s*\S+/.test(text);
  // 详情页登录态失效时不会自动跳 /login，而是在概览/趋势位显示“登录可查看/免费注册”；不识别会把整批候选误判为“无数据”。
  const guestWall = !loggedIn && /登录可查看|登录后查看|登录即可查看/.test(text);
  const login = loginPage || guestWall;
  return { url: href, title: title.slice(0, 80), captcha, quota, rate, login, loggedIn, guestWall, blocked: captcha || quota || rate || login };
}

/** 接口返回的一行商品 → 精简对象（只留后续要用的字段，免得输出太大）。 */
export function compactEchotikProduct(row) {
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
}

/** 接口失败的归类：成功 / 明确的登录失效 / 过频 / 配额 / 其他。 */
export function echotikApiState(resp) {
  if (!resp) return 'error';
  const msg = String(resp.msg || '');
  if (resp.code === 10008 || resp.status === 429 || /访问频次异常|临时封禁|频繁/.test(msg)) return 'rate';
  if (/访问量已经达到限制|limit/i.test(msg) && resp.code !== 0) return 'quota';
  // 10016 是会话校验/请求签名拒绝，不足以证明账号未登录。
  if (resp.status === 403 && resp.code === 10016) return 'error';
  if (resp.status === 401 || /未登录|请登录|login|sign[\s-]*in|unauthor/i.test(msg)) return 'login';
  if (resp.status >= 200 && resp.status < 300 && (resp.code === 0 || resp.code === 200 || resp.code == null) && resp.data != null) return 'ok';
  return 'error';
}

/** 页面表格兜底：接口拿不到时，读当前页的表格（列名 + 文字 + 商品链接）。 */
export function readEchotikTable() {
  const rows = [...document.querySelectorAll('tr.et-data-table-row, table tbody tr')].slice(0, 100);
  const headers = [...document.querySelectorAll('table thead th')].map((th) => (th.innerText || '').trim().slice(0, 30));
  return {
    headers,
    rows: rows.map((tr) => {
      const link = tr.querySelector('a[href*="/products/"]');
      const img = tr.querySelector('img');
      const id = ((link && link.getAttribute('href')) || '').match(/\/products\/(\d{6,})/);
      return {
        pid: id ? id[1] : '',
        cells: [...tr.querySelectorAll('td')].map((td) => (td.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 160)),
        cover: img ? (img.getAttribute('src') || img.getAttribute('data-src') || '') : '',
      };
    }).filter((r) => r.pid || r.cells.length),
  };
}

/** 让页面自己发一次接口请求（点第 2 页或排序），任务包借此记下请求头。返回点了什么。 */
export function triggerPageRequest() {
  const buttons = [...document.querySelectorAll('.et-pagination-bar button.et-pagination-page, .et-pagination button, [class*=pagination] button, [class*=pagination] li')];
  const current = buttons.find((b) => b.getAttribute('aria-current') === 'page' || b.classList?.contains('et-pagination-page-active') || b.getAttribute('data-state') === 'active');
  const currentText = (current?.innerText || '').trim();
  const numeric = buttons.filter((b) => /^\d+$/.test((b.innerText || '').trim()) && !b.disabled);
  const target = numeric.find((b) => (b.innerText || '').trim() !== currentText)
    || buttons.find((b) => /next|下一页|›/i.test(`${b.getAttribute('aria-label') || ''} ${b.innerText || ''}`) && !b.disabled);
  if (target) { target.click(); return `page-${(target.innerText || target.getAttribute('aria-label') || 'next').trim()}`; }
  const sortable = document.querySelector('th[class*=sort], [class*=sorter]');
  if (sortable) { sortable.click(); return 'sort'; }
  return '';
}

/** 取商品详情页（服务端渲染的 HTML）：图片链接、预估上架时间、运费。在 echotik 页面里跑（同源带 cookie）。 */
export async function fetchProductPage(pid) {
  const kit = window.__tkfKit;
  if (kit) await kit.pace(1200);
  const doFetch = window.__tkfOrigFetch || window.fetch.bind(window);
  const res = await doFetch(`/products/${encodeURIComponent(pid)}`, { credentials: 'include' });
  const text = (await res.text()).replace(/\\u002F/g, '/').replace(/\\\//g, '/');
  const pattern = /https?:\/\/[a-z0-9.-]*(?:echotik|tiktokcdn|ibyteimg|byteimg)[^"'\s<>]*?\.(?:jpe?g|png|webp)(?:~[^"'\s<>]*)?/gi;
  const images = [...new Set(text.match(pattern) || [])].slice(0, 40);
  const listed = (text.match(/预估上架时间[^0-9]{0,40}(\d{4}[-/.]\d{1,2}[-/.]\d{1,2})/) || [])[1] || '';
  const shipping = (text.match(/"shipping_price"\s*:\s*"([^"]*)"/) || [])[1] || '';
  return { status: res.status, images, listedAt: listed, shipping };
}

/** 按日销量数组汇总成月：{ 'YYYY-MM': 件数 }。rows 是 [{date|dt|day, value|count|cnt}] 或 [date, value]。 */
export function monthlyFromDaily(rows = []) {
  const out = {};
  for (const r of rows || []) {
    let date = '';
    let value = 0;
    if (Array.isArray(r)) { date = String(r[0]); value = Number(r[1]) || 0; }
    else if (r && typeof r === 'object') {
      date = String(r.date || r.dt || r.day || r.time || '');
      value = Number(r.value ?? r.count ?? r.cnt ?? r.total_sale_cnt_increment ?? r.increment ?? 0) || 0;
    }
    if (/^\d{10}$/.test(date)) date = new Date(Number(date) * 1000 + 8 * 3600_000).toISOString().slice(0, 10);
    const month = date.slice(0, 7);
    if (/^\d{4}-\d{2}$/.test(month)) out[month] = (out[month] || 0) + value;
  }
  return out;
}
