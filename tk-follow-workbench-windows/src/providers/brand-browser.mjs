// 品牌官网的浏览器路线：服务器直连被 Cloudflare / DataDome / Akamai 拦、或者不是 Shopify 的站，
// 由主机上的 Ego Lite（真实浏览器 + 主机自己的网络和 Cookie）打开连衣裙类目页，在页面里把商品读出来。
// catalogExtractor 是送进页面执行的函数（不能引用外面的变量）；Ego 动作 'brand-catalog' 在 providers/ego-adapter.mjs。
//
// 读法按可靠程度依次试：
//  1. URBN（Free People / Anthropologie）：页面里的 urbnInitialPiniaState → category.pages[*].wrapper.tiles；
//  2. JSON-LD 的 ItemList / Product；
//  3. __NEXT_DATA__（J.Crew 等 Next.js 站）里像商品的对象；
//  4. 通用：页面上“链接 + 图片 + 价格”成组出现的商品格子（任何站都能用，拿到款名、链接、价格、主图）。
// 没在真机上验证过（这些站从开发环境的机房 IP 打不开）；通用读法在 Zimmermann、Doen 的真实类目页上试过。

/** 送进页面执行：返回 { url, title, blocked, via, items: [{ title, url, price, compareAt, image, images, available, id }], count }。 */
export function catalogExtractor(opts = {}) {
  const out = { url: location.href, title: document.title, blocked: '', via: '', items: [] };
  const html = document.documentElement ? document.documentElement.outerHTML.slice(0, 400000) : '';
  if (/captcha-delivery\.com|geo\.captcha/i.test(html) || /^Just a moment|Attention Required|Access Denied/i.test(document.title)) {
    out.blocked = /captcha-delivery/i.test(html) ? 'DataDome' : /Access Denied/i.test(document.title) ? 'Akamai' : 'Cloudflare';
    return out;
  }
  const abs = (u) => { try { return new URL(u, location.href).href; } catch (_) { return ''; } };
  const money = (v) => { if (v == null || v === '') return null; const n = Number(String(v).replace(/[^0-9.]/g, '')); return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null; };
  const push = (it) => { if (it && it.url && it.title) out.items.push(it); };

  // 商品图过滤：只按明确信号判断（SVG、占位图、wishlist 等），不按文件名关键词猜图标，
  // 避免误杀 ditsy-heart / Icon-Bias-Dress / logo-stripe 这类真实商品图；与 normalizeBrowserItem 的规则保持一致
  const imgBad = (u) => !u || /^data:/.test(u) || /\{width\}|\{size\}/.test(u) || /\.svg(?:[?#]|$)|(?:wishlist|favicon|sprite|placeholder|spacer|no[-_]?image)/i.test(u);
  const iconLike = (im) => {
    const cls = `${typeof im.className === 'string' ? im.className : ''} ${im.id || ''}`;
    if (/(?:^|[^a-z])(?:wishlist|heart|icon|logo|badge|swatch|sprite)(?:[^a-z]|$)/i.test(cls)) return true;
    const label = String(im.getAttribute('alt') || im.getAttribute('aria-label') || '').trim();
    return /^(?:add to |save to |add to my )?(?:wishlist|favorites?|favourites?)$/i.test(label);
  };
  const lastOf = (set) => ((set || '').split(',').map((x) => x.trim().split(' ')[0]).filter(Boolean).pop() || '');
  const srcOf = (im) => [im.currentSrc, im.getAttribute('src'), im.getAttribute('data-src'), im.getAttribute('data-original'), im.getAttribute('data-lazy-src'),
    lastOf(im.getAttribute('srcset')), lastOf(im.getAttribute('data-srcset')), lastOf(im.getAttribute('cl-data-srcset'))].find((u) => !imgBad(u)) || '';
  const imgScore = (im) => {
    const w = Number(im.naturalWidth || im.getAttribute('width') || 0) || 0;
    const h = Number(im.naturalHeight || im.getAttribute('height') || 0) || 0;
    const inButton = im.closest && im.closest('button, [role="button"]') ? 0 : 1;
    return (inButton ? 1e9 : 0) + Math.min(w, 4000) * Math.min(h, 4000);
  };

  // 1. URBN
  let pinia = window.urbnInitialPiniaState;
  if (!pinia) {
    for (const s of document.querySelectorAll('script')) {
      const t = s.textContent || '';
      const i = t.indexOf('urbnInitialPiniaState');
      if (i < 0) continue;
      const m = t.slice(i).match(/urbnInitialPiniaState\s*=\s*(\{[\s\S]*\})\s*;?\s*$/);
      if (m) { try { pinia = JSON.parse(m[1]); } catch (_) { pinia = null; } }
      if (pinia) break;
    }
  }
  const pages = pinia && pinia.category && pinia.category.pages;
  if (pages) {
    const host = /anthropologie/.test(location.host) ? 'Anthropologie' : 'FreePeople';
    for (const page of Object.values(pages)) {
      for (const tile of (page && page.wrapper && page.wrapper.tiles) || []) {
        const p = tile.product || tile;
        const sku = tile.skuInfo || {};
        const style = p.styleNumber || p.style_number || '';
        const color = p.defaultColorCode || tile.faceOutColorCode || '';
        const slug = p.productSlug || p.slug || '';
        const img = tile.faceOutImage || (style && color ? `https://images.urbndata.com/is/image/${host}/${style}_${color}_b?$redesign-zoom-5x$` : '');
        push({
          id: style || p.productId || slug, title: p.displayName || p.name || '', url: slug ? abs(`/shop/${slug}`) : '',
          price: money(sku.salePriceLow || sku.listPriceLow), compareAt: sku.markdownState === 'MARKDOWN' ? money(sku.listPriceLow) : null,
          image: img ? abs(img) : '', images: [tile.faceOutImage, tile.hoverImage].filter(Boolean).map(abs),
          available: sku.hasAvailableSku == null ? null : Boolean(sku.hasAvailableSku), brandLine: p.brand || '',
        });
      }
    }
    if (out.items.length) { out.via = 'urbn'; out.count = out.items.length; return out; }
  }

  // 2. JSON-LD
  const ld = [];
  for (const s of document.querySelectorAll('script[type="application/ld+json"]')) { try { ld.push(JSON.parse(s.textContent)); } catch (_) { /* 坏的跳过 */ } }
  const flat = (x) => (Array.isArray(x) ? x.flatMap(flat) : x && x['@graph'] ? flat(x['@graph']) : x ? [x] : []);
  const ldProduct = (p) => {
    const offer = Array.isArray(p.offers) ? p.offers[0] : (p.offers || {});
    const image = Array.isArray(p.image) ? p.image[0] : (p.image && p.image.url) || p.image || '';
    return { id: p.sku || p.productID || p.url || '', title: p.name || '', url: abs(p.url || ''), price: money(offer.price || offer.lowPrice), compareAt: null, currency: offer.priceCurrency || '', image: image ? abs(image) : '', images: [], available: offer.availability ? /InStock/i.test(offer.availability) : null };
  };
  for (const node of ld.flatMap(flat)) {
    if (/ItemList/i.test(node['@type'])) for (const el of node.itemListElement || []) { const it = el.item || el; if (/Product/i.test(it['@type'] || '') || it.name) push(ldProduct({ ...it, url: it.url || el.url })); }
  }
  if (out.items.length >= 6) { out.via = 'jsonld'; out.count = out.items.length; return out; }
  out.items = [];

  // 3. __NEXT_DATA__：找“有名字、有价格、有链接或款号”的对象数组
  const next = document.getElementById('__NEXT_DATA__');
  if (next) {
    let data = null;
    try { data = JSON.parse(next.textContent); } catch (_) { data = null; }
    const seen = new Set();
    const nameOf = (o) => o.productName || o.displayName || o.name || o.title;
    const priceOf = (o) => money((o.listPrice && (o.listPrice.amount || o.listPrice)) || (o.price && (o.price.amount || o.price.value || o.price)) || o.salePrice || o.minPrice);
    const urlOf = (o) => o.url || o.productUrl || o.pdpUrl || o.href || (o.productCode ? `/p/${o.productCode}` : '');
    const walk = (x, depth) => {
      if (!x || typeof x !== 'object' || depth > 12) return;
      if (Array.isArray(x)) { for (const y of x) walk(y, depth + 1); return; }
      const name = nameOf(x);
      if (typeof name === 'string' && name.length > 3 && priceOf(x) && urlOf(x)) {
        const url = abs(urlOf(x));
        if (!seen.has(url)) { seen.add(url); push({ id: x.productCode || x.productId || x.id || url, title: name, url, price: priceOf(x), compareAt: null, image: abs(x.imageUrl || x.image || (x.images && x.images[0]) || ''), images: [], available: null }); }
      }
      for (const v of Object.values(x)) walk(v, depth + 1);
    };
    walk(data, 0);
    if (out.items.length >= 6) { out.via = 'next'; out.count = out.items.length; return out; }
    out.items = [];
  }

  // 4. 通用：商品格子。同一款常有好几个链接（图片一个、款名一个），先按链接归组；
  //    从链接往上找“有图片、有价格、只装着这一款”的格子（装着好几款的是整片网格，不算）。
  const productHref = opts.productPattern ? new RegExp(opts.productPattern, 'i') : /\/(products?|p|shop|dp|item)\/[^/?#]{3,}|\/[^/?#]*-\d{5,}[^/?#]*(\.html)?$|\/[a-z0-9]+(?:-[a-z0-9]+){2,}\.html$/i;
  // 价格带币种：国内出口的话有的站按 IP 显示人民币 / 港币（币种不是美元的，服务端不拿来算中位价）
  const priceRe = /(US\$|CA\$|AU\$|A\$|HK\$|NZ\$|S\$|CN¥|RMB|¥|€|£|\$)\s?(\d{1,6}(?:,\d{3})*(?:\.\d{2})?)/g;
  const CUR = { 'US$': 'USD', $: 'USD', 'CA$': 'CAD', 'AU$': 'AUD', 'A$': 'AUD', 'HK$': 'HKD', 'NZ$': 'NZD', 'S$': 'SGD', 'CN¥': 'CNY', RMB: 'CNY', '¥': 'CNY', '€': 'EUR', '£': 'GBP' };
  const keyOf = (href) => href.split('#')[0].split('?')[0];
  const groups = new Map();
  for (const a of document.querySelectorAll('a[href]')) {
    const href = abs(a.getAttribute('href'));
    if (!href || !href.startsWith(location.origin)) continue;
    const path = new URL(href).pathname;
    if (!productHref.test(path) || /\/(collections|category|categories|c|search|account|cart|pages|blogs?)\/?$/i.test(path) || /(featured|collections?|edits?|gift-?card|lookbook)[^/]*\.html$/i.test(path)) continue;
    const key = keyOf(href);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(a);
  }
  const productsIn = (el) => { const keys = new Set(); for (const a of el.querySelectorAll('a[href]')) { const k = keyOf(abs(a.getAttribute('href'))); if (groups.has(k)) keys.add(k); if (keys.size > 1) break; } return keys.size; };
  const hasPrice = (el) => { priceRe.lastIndex = 0; const ok = priceRe.test(el.textContent || ''); priceRe.lastIndex = 0; return ok; };
  const clean = (t) => String(t || '').replace(/(US\$|CA\$|AU\$|A\$|HK\$|NZ\$|S\$|CN¥|RMB|¥|€|£|\$)\s?[\d,]+(?:\.\d{2})?/g, ' ').replace(/\s+/g, ' ').trim();
  const items = [];
  for (const [key, anchors] of groups) {
    let tile = anchors[0];
    let found = null;
    for (let i = 0; i < 7 && tile.parentElement; i++) {
      tile = tile.parentElement;
      if (productsIn(tile) > 1) break;
      if (tile.querySelector('img') && hasPrice(tile)) { found = tile; break; }
    }
    if (!found) continue;
    // 商品格子里可能先出现收藏心形 / 图标 img（如 Madewell 的 wishlist.svg）：按体积、是否在按钮里挑真正的商品图
    const imgPick = [...found.querySelectorAll('img')].map((im) => ({ im, src: srcOf(im) }))
      .filter((x) => x.src && !iconLike(x.im))
      .sort((a, b) => imgScore(b.im) - imgScore(a.im))[0];
    const img = imgPick ? imgPick.im : null;
    const text = (found.innerText || found.textContent || '').replace(/\s+/g, ' ').trim();
    const matches = [...text.matchAll(priceRe)];
    const prices = matches.map((m) => money(m[2])).filter(Boolean);
    if (!prices.length) continue;
    const currency = CUR[matches[0][1]] || 'USD';
    const struck = found.querySelector('s, del, [class*="compare" i], [class*="original" i], [class*="strike" i]');
    const struckPrice = struck ? money(((struck.textContent || '').match(/\d[\d,.]*/) || [])[0]) : null;
    const nameEl = found.querySelector('[class*="product-title" i], [class*="product-name" i], [class*="tile-name" i], [class*="card__heading" i], [class*="title" i], [class*="name" i], h2, h3, h4');
    const names = [nameEl && nameEl.textContent, ...anchors.map((a) => a.textContent), ...anchors.map((a) => a.getAttribute('aria-label') || a.getAttribute('title'))]
      .map(clean).filter((t) => t.length > 2 && t.length < 150 && !/^(quick ?(add|shop|view)|add to (bag|cart)|shop now|view|new|sale|sold out)$/i.test(t));
    const title = names[0] || clean(img && img.getAttribute('alt'));
    // 懒加载的图：currentSrc 常是占位的 data: 图，真地址在 src / data-src / 各种 srcset / meta itemprop=image 里
    const meta = found.querySelector('meta[itemprop="image"]');
    const source = found.querySelector('picture source[srcset], picture source[data-srcset]');
    const src = (imgPick && imgPick.src) || [meta && meta.getAttribute('content'), source && lastOf(source.getAttribute('srcset') || source.getAttribute('data-srcset'))].find((u) => u && !imgBad(u)) || '';
    const others = prices.filter((p) => p !== struckPrice);
    const current = struckPrice && others.length ? Math.min(...others) : prices[0];
    items.push({
      id: key, title: title.slice(0, 200), url: key, price: current, compareAt: struckPrice && struckPrice > current ? struckPrice : null, currency,
      image: src ? abs(src.startsWith('//') ? `https:${src}` : src) : '', images: [], available: /sold out|out of stock/i.test(text) ? false : null,
    });
  }
  const byUrl = new Map(items.map((it) => [it.url, it]));
  out.items = [...byUrl.values()].filter((it) => it.title.length > 2);
  out.via = out.items.length ? 'dom' : '';
  out.count = out.items.length;
  return out;
}

// 商品图兜底过滤：SVG 图标、收藏心形、占位图等非商品图不进入品牌商品库（避免后续打标下载 403）
const BAD_IMAGE_URL = /\.svg(?:[?#]|$)|(?:wishlist|favicon|sprite|placeholder|spacer|no[-_]?image)/i;
const isProductImageUrl = (u) => typeof u === 'string' && /^(?:https?:)?\/\//i.test(u) && !BAD_IMAGE_URL.test(u);

/** 浏览器读到的一款 → 品牌商品（和 normalizeShopify 同样的形状；没有尺码信息）。externalId 用去掉参数的链接。 */
export function normalizeBrowserItem(raw = {}, { currency: fallbackCurrency = 'USD', via = '' } = {}) {
  const currency = raw.currency || fallbackCurrency;
  let url = String(raw.url || '');
  try { const u = new URL(url); url = `${u.origin}${u.pathname.replace(/\/+$/, '')}`; } catch { /* 原样 */ }
  const price = raw.price ?? null;
  const compareAt = raw.compareAt ?? null;
  const images = [...new Set([raw.image, ...(raw.images || [])].filter(isProductImageUrl))];
  return {
    externalId: url, title: String(raw.title || '').trim(), url, price, compareAt,
    regularPrice: compareAt && price != null && compareAt > price ? compareAt : price,
    onSale: Boolean(compareAt && price != null && compareAt > price), currency,
    category: '', imageUrl: images[0] || '', images, description: '',
    available: raw.available !== false, sizes: [],
    raw: { source: `browser-${via || 'page'}`, id: String(raw.id || ''), brandLine: raw.brandLine || '' },
  };
}

/**
 * 已知品牌的连衣裙类目页（服务器直连被拦或不是 Shopify 的）：platform = 浏览器里怎么读；
 * pageParam = 翻页参数（空 = 只滚动加载）；shopifyHandle = 其实是 Shopify，只是直连被拦（在页面里调 products.json）。
 */
export const KNOWN_LISTINGS = {
  'www.freepeople.com': { listUrl: 'https://www.freepeople.com/dresses/', platform: 'urbn', pageParam: 'page', pages: 12 },
  'www.anthropologie.com': { listUrl: 'https://www.anthropologie.com/dresses', platform: 'urbn', pageParam: 'page', pages: 30 },
  // GlobalE 按出口 IP 换币种：页面里把 GlobalE_Data 改成美国 / 美元再刷新（WorkBuddy 方案实测有效）
  'www.thereformation.com': { listUrl: 'https://www.thereformation.com/dresses?sz=1000', platform: 'sfcc', pageParam: '', pages: 1, scrolls: 12,
    cookies: [{ name: 'GlobalE_Data', value: encodeURIComponent(JSON.stringify({ countryISO: 'US', cultureCode: 'en-US', currencyCode: 'USD', apiVersion: '2.1.4' })) }] },
  'www.jcrew.com': { listUrl: 'https://www.jcrew.com/plp/womens/categories/clothing/dresses', platform: 'next', pageParam: 'Npge', pages: 6 },
  'www.zimmermann.com': { listUrl: 'https://www.zimmermann.com/us/dresses', platform: 'magento', pageParam: 'p', pages: 15 },
  'www.meshki.us': { listUrl: 'https://www.meshki.us/collections/dresses', platform: 'shopify', shopifyHandle: 'dresses', pages: 1, scrolls: 2 },
};

/** 给第几页的类目地址加上翻页参数。 */
export function pageUrl(listUrl, pageParam, page) {
  if (!pageParam || page <= 1) return listUrl;
  const u = new URL(listUrl);
  u.searchParams.set(pageParam, String(page));
  return u.toString();
}

/**
 * 送进页面执行（Shopify 站直连被 Cloudflare 拦，但浏览器里能打开，比如 Meshki）：在页面里分页调 products.json，
 * 结果放在 window.__tkfShop（异步，外面轮询）。只留整理商品要用的字段，回传不至于太大。
 */
export function shopifyInPage(handle) {
  window.__tkfShop = { state: 'running', n: 0 };
  const slim = (p) => ({
    id: p.id, handle: p.handle, title: p.title, product_type: p.product_type, tags: p.tags, vendor: p.vendor,
    body_html: String(p.body_html || '').slice(0, 3000), created_at: p.created_at, published_at: p.published_at, updated_at: p.updated_at,
    options: p.options, images: (p.images || []).slice(0, 10).map((i) => ({ src: i.src })),
    variants: (p.variants || []).map((v) => ({ option1: v.option1, option2: v.option2, option3: v.option3, price: v.price, compare_at_price: v.compare_at_price, available: v.available })),
  });
  (async () => {
    const out = [];
    for (let page = 1; page <= 40; page++) {
      const r = await fetch(`/collections/${encodeURIComponent(handle)}/products.json?limit=250&page=${page}&country=US&currency=USD`, { credentials: 'include' });
      if (!r.ok) { if (page === 1) throw new Error(`HTTP ${r.status}`); break; }
      const j = await r.json();
      const list = j.products || [];
      out.push(...list.map(slim));
      window.__tkfShop.n = out.length;
      if (list.length < 250) break;
      await new Promise((ok) => setTimeout(ok, 700));
    }
    return out;
  })().then((value) => { window.__tkfShop = { state: 'done', n: value.length, value }; }, (error) => { window.__tkfShop = { state: 'error', error: String((error && error.message) || error) }; });
  return true;
}
