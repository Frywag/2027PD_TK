// 品牌官网采集（服务端直连，零依赖）：识别站点、翻 Shopify 官方 products.json、读畅销排序。
// 做法沿用 P5 / WorkBuddy 采集方案里实测可行的：
//  - Shopify 站走官方 /collections/<类目>/products.json?limit=250&page=N（公开接口，不爬详情页）；
//  - 带 country=US + localization/cart_currency Cookie 锁美元（Shopify Markets 按出口 IP 换币种，国内出口会变成人民币/港币）；
//  - 畅销排序：products.json 不认 sort_by，读类目页 ?sort_by=best-selling 的商品顺序（主题不同，读不到就不排）；
//  - 被 Cloudflare / DataDome / Akamai 拦的站不硬闯，记下原因，交给浏览器路线（Ego Lite，真实浏览器 + 主机的网络）。
import { blockedBy, platformFromHtml, pickCategoryCollection, isProductForCategory, normalizeShopify } from '../domain/brand-catalog.mjs';

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const US_COOKIES = 'localization=US; cart_currency=USD';
const COMMON_HANDLES_BY_CAT = {
  dress: ['dresses', 'all-dresses', 'womens-dresses', 'shop-dresses', 'dress'],
  swimwear: ['swimwear', 'swim', 'all-swim', 'bikinis', 'womens-swimwear', 'one-pieces'],
  sportswear: ['activewear', 'womens-activewear', 'all-activewear', 'sports-bras', 'bras', 'leggings', 'new-arrivals', 'womens'],
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 官网地址 → origin（https://www.example.com）和路径前缀（Zimmermann 的 /us）。 */
export function siteBase(url = '') {
  const raw = /^https?:\/\//i.test(url) ? url : `https://${url}`;
  const u = new URL(raw);
  return { origin: `${u.protocol}//${u.host}`, prefix: u.pathname.replace(/\/+$/, '') };
}

export class SiteBlocked extends Error {
  constructor(message, { status = 0, by = '' } = {}) { super(message); this.status = status; this.by = by; }
}

export function createBrandSites({ fetchImpl = fetch, paceMs = 700, timeoutMs = 30_000, retries = 2 } = {}) {
  let last = 0;
  /** GET，带浏览器请求头；429 / 5xx / 断网重试；返回 { status, text, headers, url }。 */
  async function get(url, { accept = 'application/json,text/plain,*/*', referer = '', signal } = {}) {
    for (let attempt = 0; ; attempt++) {
      const wait = last + paceMs - Date.now();
      if (wait > 0) await sleep(wait);
      last = Date.now();
      try {
        const res = await fetchImpl(url, {
          headers: { 'user-agent': UA, accept, 'accept-language': 'en-US,en;q=0.9', cookie: US_COOKIES, ...(referer ? { referer } : {}) },
          redirect: 'follow',
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
        });
        const text = await res.text();
        if ((res.status === 429 || res.status >= 500) && attempt < retries) { await sleep(2000 * (attempt + 1) ** 2); continue; }
        return { status: res.status, text, headers: res.headers, url: res.url || url };
      } catch (error) {
        if (signal?.aborted) throw error;
        if (attempt >= retries) throw new Error(`连不上 ${new URL(url).host}：${error.cause?.code || error.message}`);
        await sleep(1500 * (attempt + 1));
      }
    }
  }
  const asJson = (r) => { try { return JSON.parse(r.text); } catch { return null; } };

  /** Shopify 的类目商品，一页最多 250 款。handle = 'all' 时读全店再按连衣裙筛。 */
  const productsUrl = (origin, handle, page) => `${origin}${handle && handle !== 'all' ? `/collections/${encodeURIComponent(handle)}` : ''}/products.json?limit=250&page=${page}&country=US&currency=USD`;

  /**
   * 识别站点：平台、连衣裙类目（候选列表给人改选）、币种、是不是被拦。
   * 返回 { platform, origin, prefix, collection, collections, currency, sample, blocked, note }。
   */
  async function probe(url, { signal, category = 'dress' } = {}) {
    const { origin, prefix } = siteBase(url);
    const out = { platform: '', origin, prefix, category, collection: null, collections: [], currency: '', sample: 0, blocked: '', note: '', probedAt: new Date().toISOString() };
    const test = await get(`${origin}/products.json?limit=1`, { signal });
    const j = asJson(test);
    if (test.status === 200 && Array.isArray(j?.products)) {
      out.platform = 'shopify';
      const cart = asJson(await get(`${origin}/cart.js?country=US&currency=USD`, { signal }));
      out.currency = cart?.currency || '';
      const collections = [];
      for (let page = 1; page <= 8; page++) {
        const r = await get(`${origin}/collections.json?limit=250&page=${page}`, { signal });
        const list = asJson(r)?.collections || [];
        collections.push(...list);
        if (list.length < 250) break;
      }
      const picked = pickCategoryCollection(collections, category);
      out.collections = picked.candidates;
      // 用候选里第一个真的能翻到目标品类商品的；类目清单关掉了 / 没认出来的，再试几个常见的类目名
      const commonHandles = COMMON_HANDLES_BY_CAT[category] || COMMON_HANDLES_BY_CAT.dress;
      const tries = [...picked.candidates.slice(0, 4)];
      for (const handle of commonHandles) if (!tries.some((c) => c.handle === handle)) tries.push({ handle, title: handle });
      tries.push({ handle: 'all', title: '全店（按款名筛目标品类）' });
      const label = category === 'swimwear' ? '泳装' : category === 'sportswear' ? '运动服饰' : '连衣裙';
      for (const c of tries) {
        const r = await get(productsUrl(origin, c.handle, 1), { signal });
        const products = asJson(r)?.products || [];
        const matched = products.filter((p) => isProductForCategory(p, category)).length;
        if (r.status === 200 && matched >= Math.max(3, products.length * (category === 'dress' ? 0.5 : 0.3))) { out.collection = { handle: c.handle, title: c.title, count: c.count ?? null }; out.sample = matched; break; }
      }
      if (!out.collection) out.note = `是 Shopify 站，但没找到${label}类目：在“站点”里手动填类目 handle`;
      if (out.currency && out.currency !== 'USD') out.note = `${out.note ? `${out.note}；` : ''}站点按出口 IP 给的币种是 ${out.currency}，价格不是美元`;
      return out;
    }
    const by = blockedBy(test.status, test.text);
    const home = await get(`${origin}${prefix || '/'}`, { accept: 'text/html,application/xhtml+xml', signal });
    out.platform = platformFromHtml(home.text) || (by ? '' : 'other');
    out.blocked = blockedBy(home.status, home.text) || (home.status >= 400 ? `HTTP ${home.status}` : '');
    out.note = out.blocked
      ? `官网拦了服务器直连（${out.blocked}），要走浏览器路线：主机上的 Ego Lite 打开类目页读取`
      : out.platform === 'shopify'
        ? `Shopify 站但未开放公开 /products.json（${by || `HTTP ${test.status}`}），要走浏览器路线`
        : `不是 Shopify 站（${out.platform || '未知平台'}），要走浏览器路线`;
    return out;
  }

  /**
   * 翻完一个 Shopify 类目：返回 { items（已整理、只留连衣裙）, skipped（非连衣裙款数）, pages }。
   * 被拦（403 / 挑战页 / 429 重试用完）抛 SiteBlocked。
   */
  async function fetchShopify(site, { maxPages = 40, signal, onPage = () => {}, category = site.category || 'dress' } = {}) {
    const { origin } = site;
    const handle = site.collection?.handle || 'all';
    const seen = new Map();
    let skipped = 0;
    let pages = 0;
    for (let page = 1; page <= maxPages; page++) {
      const r = await get(productsUrl(origin, handle, page), { signal });
      const j = asJson(r);
      if (r.status !== 200 || !Array.isArray(j?.products)) {
        const by = blockedBy(r.status, r.text);
        if (page === 1 || by) throw new SiteBlocked(`${new URL(origin).host} 第 ${page} 页 ${by || `HTTP ${r.status}`}`, { status: r.status, by });
        break;
      }
      pages = page;
      for (const p of j.products) {
        if (seen.has(p.handle)) continue;
        if (!isProductForCategory(p, category)) { skipped += 1; continue; }
        seen.set(p.handle, normalizeShopify(p, { base: site.publicBase || origin, currency: site.currency || 'USD', collection: handle }));
      }
      onPage(page, seen.size);
      if (j.products.length < 250) break;
    }
    return { items: [...seen.values()], skipped, pages };
  }

  /** 畅销排序：类目页 ?sort_by=best-selling 里商品链接出现的顺序（handle 列表）。主题用脚本加载的读不到，返回空。 */
  async function bestSellers(site, { maxPages = 10, known = null, signal } = {}) {
    const { origin } = site;
    const handle = site.collection?.handle;
    if (!handle || handle === 'all') return [];
    const order = [];
    for (let page = 1; page <= maxPages; page++) {
      const r = await get(`${origin}/collections/${encodeURIComponent(handle)}?sort_by=best-selling&page=${page}`, { accept: 'text/html,application/xhtml+xml', signal });
      if (r.status !== 200) break;
      const before = order.length;
      for (const m of r.text.matchAll(/href="(?:\/[a-z]{2}(?:-[a-z]{2})?)?(?:\/collections\/[^/"]+)?\/products\/([a-z0-9][a-z0-9-]*)/gi)) {
        const h = m[1].toLowerCase();
        if (order.includes(h)) continue;
        if (known && !known.has(h)) continue;
        order.push(h);
      }
      if (order.length === before) break;
    }
    return order;
  }

  /**
   * 整店抽样（连衣裙以外的品类用：宠物、清洁、节日、配件这类品牌整店就是这个品类）：
   * Shopify 站读 /products.json 前 maxPages 页（每页 250 款）；读不了的返回被拦原因。
   * 返回 { platform, origin, currency, blocked, products（Shopify 原始商品）, pages, more（还有没读完的） }。
   */
  async function sampleStore(url, { maxPages = 4, signal } = {}) {
    const { origin, prefix } = siteBase(url);
    const test = await get(`${origin}/products.json?limit=1`, { signal });
    if (test.status !== 200 || !Array.isArray(asJson(test)?.products)) {
      const by = blockedBy(test.status, test.text);
      const home = await get(`${origin}${prefix || '/'}`, { accept: 'text/html,application/xhtml+xml', signal });
      return { platform: platformFromHtml(home.text) || (by ? '' : 'other'), origin, currency: '', blocked: blockedBy(home.status, home.text) || (home.status >= 400 ? `HTTP ${home.status}` : by), products: [], pages: 0, more: false };
    }
    const cart = asJson(await get(`${origin}/cart.js?country=US&currency=USD`, { signal }));
    const products = [];
    let pages = 0;
    for (let page = 1; page <= maxPages; page++) {
      const r = await get(productsUrl(origin, 'all', page), { signal });
      const list = asJson(r)?.products;
      if (r.status !== 200 || !Array.isArray(list)) break;
      pages = page;
      products.push(...list);
      if (list.length < 250) break;
    }
    return { platform: 'shopify', origin, currency: cart?.currency || '', blocked: '', products, pages, more: pages === maxPages && products.length >= maxPages * 250 };
  }

  return { get, probe, fetchShopify, bestSellers, sampleStore };
}
