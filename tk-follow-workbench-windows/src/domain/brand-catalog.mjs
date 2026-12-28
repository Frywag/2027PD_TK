// 品牌官网连衣裙目录：识别类目、把官网数据整理成品牌商品、两次采集之间比出变化（站点监控）。纯函数，不联网。
// 网络部分在 providers/brand-sites.mjs；任务 brand.probe / brand.collect 在 pipeline/handlers.mjs。
//
// 监控能看到什么：独立站不公开销量，但公开“每个尺码有没有货”、价格、上下架。每次采集给每款拍一张快照，
// 和上一次比：上新、下架、降价、涨价、某个尺码售罄、补货。售罄和补货越频繁 = 卖得越动（P5 07_sales_tracker 的思路）。

const DRESS_WORDS = /\b(dress|dresses|gown|gowns|slip\s?dress|sundress|minidress|maxidress|frock|kaftan|caftan)\b/i;
const NOT_PRODUCT = /gift\s?card|e-?gift|swatch|fabric sample|sample sale bundle|mystery box|shipping insurance|shipping protection|package protection|donation|route protection|green shipping|carbon offset|warranty|replacement part/i;
// 法语 / 西语 / 德语 / 意语 / 荷兰语的款名把“连衣裙”放最前（Rouje 的 “Robe ALEXINE”），英文的 robe 是浴袍
const FOREIGN_DRESS = /^(robe|vestido|kleid|abito|jurk)\s+\S/i;
const FOREIGN_TYPE = /^(robes?|vestidos?|kleider|abiti|jurken)$/i;
const SLEEPWEAR_TYPE = /sleep|lounge|bath|pajama|pyjama|nightwear/i;
const NOT_DRESS = /\b(top|blouse|shirt|skirt|pant|trouser|short|jumpsuit|romper|set|cardigan|sweater|jacket|coat|blazer|bag|belt|scarf|earring|necklace|hat|shoe|sandal|robe|pajama|swim|bikini|kids?|girls?|baby|toddler)\b/i;

/** 这款是不是连衣裙（类目里常混进礼品卡、配饰、色卡）。 */
export function isDress(p = {}) {
  const title = String(p.title || '');
  const type = String(p.product_type || p.productType || '');
  const tags = Array.isArray(p.tags) ? p.tags.join(' ') : String(p.tags || '');
  if (NOT_PRODUCT.test(`${title} ${type}`)) return false;
  if (DRESS_WORDS.test(title)) return true;
  if (FOREIGN_DRESS.test(title.trim()) && !SLEEPWEAR_TYPE.test(type)) return true;
  if (DRESS_WORDS.test(type) || FOREIGN_TYPE.test(type.trim())) return !NOT_DRESS.test(title);
  // 款名不带 dress、类型写的是季节（Doen 的 “WINTER 26”）：看标签
  return DRESS_WORDS.test(tags) && !NOT_DRESS.test(`${title} ${type}`);
}

/** 是真商品（不是礼品卡、运费险、色卡、捐款这些）。 */
export const isRealProduct = (p = {}) => !NOT_PRODUCT.test(`${p.title || ''} ${p.product_type || p.productType || ''}`);

// ---------------------------------------------------------------- 多品类（运动服饰 / 泳装）识别
const SWIM_WORDS = /\b(bikini|swim|swimsuit|swimwear|one[\s-]piece|tankini|monokini|maillot|rash\s*guard|boardshort|cover[\s-]?up|sarong|beachwear|resort)\b/i;
const SPORT_WORDS = /\b(sports?\s*bra|bra|active|activewear|yoga|workout|gym|legging|tight|short|tank|tee|top|hoodie|sweatshirt|pullover|jacket|quarter[\s-]zip|joggers?|sweatpant|track|run|running|tennis|skort|pilates|training|set|unitard|bodysuit|dress)\b/i;

export function isSwimwear(p = {}) {
  const title = String(p.title || '');
  const type = String(p.product_type || p.productType || '');
  const tags = Array.isArray(p.tags) ? p.tags.join(' ') : String(p.tags || '');
  if (!isRealProduct(p)) return false;
  return SWIM_WORDS.test(`${title} ${type} ${tags}`);
}

export function isSportswear(p = {}) {
  const title = String(p.title || '');
  const type = String(p.product_type || p.productType || '');
  const tags = Array.isArray(p.tags) ? p.tags.join(' ') : String(p.tags || '');
  if (!isRealProduct(p)) return false;
  return SPORT_WORDS.test(`${title} ${type} ${tags}`);
}

export function isProductForCategory(p = {}, category = 'dress') {
  if (category === 'swimwear') return isSwimwear(p);
  if (category === 'sportswear') return isSportswear(p);
  if (category === 'any') return isRealProduct(p);
  return isDress(p);
}

/** 从品牌 meta.echotikCategoryIds 推断官网采集品类（默认 dress，不改变老逻辑）。 */
export function inferBrandCategory(brand = {}) {
  const ids = Array.isArray(brand?.meta?.echotikCategoryIds) ? brand.meta.echotikCategoryIds.map(String) : [];
  if (ids.includes('834568')) return 'sportswear';
  if (ids.includes('846224')) return 'swimwear';
  if (ids.includes('842504') || ids.includes('601281')) return 'dress';
  return 'dress';
}

const CAT_HANDLES = {
  swimwear: ['swimwear', 'swim', 'all-swimwear', 'all-swim', 'bikinis', 'womens-swimwear', 'one-pieces', 'swim-tops', 'swim-bottoms'],
  sportswear: ['womens-activewear', 'activewear', 'all-activewear', 'womens', 'women', 'all', 'bras', 'sports-bras', 'tops', 'leggings', 'new-arrivals', 'bestsellers'],
};
const CAT_RE = {
  swimwear: /swim|bikini|maillot|one-?piece|beach|resort/i,
  sportswear: /active|sport|yoga|workout|gym|bra|legging|run|pilates|womens|women|new|best|all/i,
};

export function pickCategoryCollection(collections = [], category = 'dress') {
  if (category === 'dress') return pickDressCollection(collections);
  const good = CAT_HANDLES[category] || [];
  const matchRe = CAT_RE[category] || /./;
  const ranked = collections
    .map((c) => {
      const handle = String(c.handle || '').toLowerCase();
      const title = String(c.title || '').trim();
      const count = Number(c.products_count ?? c.productsCount ?? 0);
      if (!matchRe.test(`${handle} ${title}`) || BAD_COLLECTION.test(handle)) return null;
      let score = 0;
      const at = good.indexOf(handle);
      if (at >= 0) score += 100 - at;
      if (count) score += Math.min(30, Math.log10(count + 1) * 10);
      return { handle: c.handle, title: c.title, count: count || null, score };
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score || (b.count || 0) - (a.count || 0));
  return { best: ranked[0] || null, candidates: ranked.slice(0, 12) };
}

/** 只有款名时（浏览器读类目页）：不是礼品卡 / 配饰 / 上衣等就算连衣裙（类目页本来就是连衣裙类目）。 */
export const looksLikeDress = (title = '') => !NOT_PRODUCT.test(title) && (DRESS_WORDS.test(title) || FOREIGN_DRESS.test(String(title).trim()) || !NOT_DRESS.test(title));

/** 设计语言、打标只看“现在的品牌”：官网在售的款 + 近一年下架的款（还没采过官网的品牌：导入的款全算）。 */
export const LANGUAGE_WINDOW_DAYS = 365;
export function inLanguageWindow(p = {}, { now = Date.now(), days = LANGUAGE_WINDOW_DAYS } = {}) {
  if (!p.goneAt) return true;
  const t = Date.parse(p.goneAt);
  return !Number.isFinite(t) || t >= now - days * 86_400_000;
}
/** 打标排队：官网在售的先打，导入还没核过的其次，已下架的最后。 */
export const catalogOrder = (p = {}) => (p.lastSeenAt && !p.goneAt ? 0 : !p.goneAt ? 1 : 2);

// ---------------------------------------------------------------- 识别类目
const GOOD_HANDLES = ['dresses', 'all-dresses', 'womens-dresses', 'women-dresses', 'all-women-dresses', 'shop-dresses', 'dresses-all', 'clothing-dresses', 'dress', 'shop-all-dresses', 'the-dress-shop', 'dresses-1', 'all-dresses-1'];
const BAD_COLLECTION = /sale|off\b|% ?off|under|clearance|outlet|archive|final|black-?friday|cyber|flash|gift|swatch|facebook|google|feed|okendo|grouping|baby|kid|girl|toddler|mini-me|mommy|matching|(?:^|[-\s])mens?(?:[-\s]|$)|bundle|preorder|pre-order|restock|back-in-stock|wholesale|sample|(?:^|-)test|hidden|do-not|klaviyo|rebuy|upsell|nap-dress-shop|edit\b|edit-|-edit|with-|inspired|swatches|\d{2,}/i;
const COLOR_WORDS = /\b(black|white|ivory|blue|red|pink|green|yellow|purple|lilac|navy|brown|beige|cream|floral|print|gingham|lace|linen|cotton|silk|satin|velvet|sequin)\b/i;

/** 给一个官网集合打分：越像“全部连衣裙”分越高；负分 = 不考虑。 */
export function scoreCollection(c = {}) {
  const handle = String(c.handle || '').toLowerCase();
  const title = String(c.title || '').trim();
  const count = Number(c.products_count ?? c.productsCount ?? 0);
  if (!/dress|gown/i.test(`${handle} ${title}`)) return -1;
  if (BAD_COLLECTION.test(handle) || BAD_COLLECTION.test(title.toLowerCase().replace(/\s+/g, '-'))) return -1;
  let score = 0;
  const at = GOOD_HANDLES.indexOf(handle);
  if (at >= 0) score += 100 - at;
  if (/^(all\s+)?(women'?s\s+)?dresses$/i.test(title) || /^shop\s+(all\s+)?dresses$/i.test(title)) score += 60;
  if (/^dresses?\b/i.test(title)) score += 10;
  if (/(mini|midi|maxi|long|short|party|wedding|occasion|bridal|bridesmaid|guest|holiday|summer|spring|fall|winter|vacation|resort|day|evening|cocktail|formal|casual|work|knit|sweater|shirt|slip|wrap|tiered|smocked|nap)/i.test(handle)) score -= 40;
  if (COLOR_WORDS.test(handle) || COLOR_WORDS.test(title)) score -= 50;
  if (count) score += Math.min(30, Math.log10(count + 1) * 10);
  return score;
}

/** 从官网集合列表里挑“全部连衣裙”：返回 { best, candidates }（candidates 给人改选）。 */
export function pickDressCollection(collections = []) {
  const ranked = collections
    .map((c) => ({ handle: c.handle, title: c.title, count: Number(c.products_count ?? c.productsCount ?? 0) || null, score: scoreCollection(c) }))
    .filter((c) => c.score >= 0)
    .sort((a, b) => b.score - a.score || (b.count || 0) - (a.count || 0));
  return { best: ranked[0] || null, candidates: ranked.slice(0, 12) };
}

// ---------------------------------------------------------------- 整理商品
const SIZE_OPTION = /size|taille|größe|talla/i;
const COLOR_OPTION = /colou?r|print|pattern/i;
const money = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Math.round(Number(v) * 100) / 100);
const stripHtml = (s = '') => String(s).replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>|<\/(p|li|div|h\d)>/gi, '\n').replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&rsquo;/g, "'").replace(/&[a-z]+;/g, ' ').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();

/** 一款 Shopify 商品的尺码有货情况：[{ size, available }]（同一尺码任一颜色有货就算有货）。 */
export function sizesOf(p = {}) {
  const options = p.options || [];
  const idx = options.findIndex((o) => SIZE_OPTION.test(o?.name || ''));
  const variants = p.variants || [];
  if (idx < 0) {
    // 没有尺码选项（one size）：按整款
    return [{ size: 'One Size', available: variants.some((v) => v.available !== false) }];
  }
  const key = `option${idx + 1}`;
  const map = new Map((options[idx].values || []).map((v) => [String(v), false]));
  for (const v of variants) {
    const s = String(v[key] ?? '');
    if (!s) continue;
    map.set(s, Boolean(map.get(s)) || v.available !== false);
  }
  return [...map].map(([size, available]) => ({ size, available }));
}

/**
 * Shopify products.json 的一款 → 品牌商品（brand_products 一行）。
 * externalId 用“域名/products/handle”的完整链接，和 P5 导入的行对得上（打过的标签不丢）。
 * 价格：price = 现价（各变体最低），compareAt = 划线价（最高）；正价 regularPrice = 有划线价用划线价，否则现价。
 */
export function normalizeShopify(p = {}, { base = '', currency = 'USD', collection = '' } = {}) {
  const variants = p.variants || [];
  const prices = variants.map((v) => money(v.price)).filter((x) => x != null);
  const compares = variants.map((v) => money(v.compare_at_price)).filter((x) => x != null && x > 0);
  const price = prices.length ? Math.min(...prices) : null;
  const compareAt = compares.length ? Math.max(...compares) : null;
  const regularPrice = compareAt && price != null && compareAt > price ? compareAt : price;
  const sizes = sizesOf(p);
  const colorIdx = (p.options || []).findIndex((o) => COLOR_OPTION.test(o?.name || ''));
  const colors = colorIdx >= 0 ? (p.options[colorIdx].values || []) : [];
  const images = (p.images || []).map((i) => (typeof i === 'string' ? i : i?.src)).filter(Boolean);
  const url = `${base.replace(/\/+$/, '')}/products/${p.handle}`;
  return {
    externalId: url,
    title: String(p.title || '').trim(),
    url,
    price,
    compareAt,
    regularPrice,
    onSale: Boolean(compareAt && price != null && compareAt > price),
    currency,
    category: String(p.product_type || ''),
    imageUrl: images[0] || '',
    images,
    description: stripHtml(p.body_html || '').slice(0, 1500),
    available: sizes.some((s) => s.available),
    sizes,
    raw: {
      source: 'shopify', collection, handle: p.handle, productId: String(p.id ?? ''), vendor: p.vendor || '',
      tags: Array.isArray(p.tags) ? p.tags : String(p.tags || '').split(',').map((t) => t.trim()).filter(Boolean),
      colors, sizes: sizes.map((s) => s.size), variantCount: variants.length,
      createdAt: p.created_at || '', publishedAt: p.published_at || '', updatedAt: p.updated_at || '',
    },
  };
}

/** 中位数（价格）。 */
export function medianOf(values = []) {
  const a = values.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  if (!a.length) return null;
  return a.length % 2 ? a[a.length >> 1] : Math.round(((a[a.length / 2 - 1] + a[a.length / 2]) / 2) * 100) / 100;
}

// ---------------------------------------------------------------- 快照与变化
/** 一款的快照（存 brand_snapshots）。 */
export function snapshotOf(item, rank = null) {
  return {
    externalId: item.externalId, price: item.price, compareAt: item.compareAt, available: item.available,
    sizes: Object.fromEntries((item.sizes || []).map((s) => [s.size, s.available ? 1 : 0])), rank,
  };
}

export const EVENT_KINDS = {
  new: '上新', gone: '下架', price_down: '降价', price_up: '涨价', sold_out: '尺码售罄', restock: '补货', all_sold_out: '全部售罄', back: '恢复有货',
};

/**
 * 上一次快照 vs 这一次：返回变化列表 [{ externalId, kind, detail }]。
 * prev / cur：Map(externalId → 快照)。第一次采集（prev 为空）不出“上新”，免得整个目录都算新品。
 */
export function diffSnapshots(prev = new Map(), cur = new Map()) {
  const events = [];
  if (!prev.size) return events;
  for (const [id, now] of cur) {
    const was = prev.get(id);
    if (!was) { events.push({ externalId: id, kind: 'new', detail: { price: now.price } }); continue; }
    if (was.price != null && now.price != null && now.price !== was.price) {
      events.push({ externalId: id, kind: now.price < was.price ? 'price_down' : 'price_up', detail: { from: was.price, to: now.price, pct: Math.round(((now.price - was.price) / was.price) * 100) } });
    }
    const out = [];
    const back = [];
    for (const [size, ok] of Object.entries(now.sizes || {})) {
      const before = was.sizes?.[size];
      if (before === 1 && ok === 0) out.push(size);
      if (before === 0 && ok === 1) back.push(size);
    }
    if (was.available && !now.available) events.push({ externalId: id, kind: 'all_sold_out', detail: { sizes: out } });
    else if (out.length) events.push({ externalId: id, kind: 'sold_out', detail: { sizes: out } });
    if (!was.available && now.available) events.push({ externalId: id, kind: 'back', detail: { sizes: back } });
    else if (back.length) events.push({ externalId: id, kind: 'restock', detail: { sizes: back } });
  }
  for (const [id, was] of prev) if (!cur.has(id)) events.push({ externalId: id, kind: 'gone', detail: { price: was.price } });
  return events;
}

/**
 * 每款的热度（按一段时间里的变化）：售罄 / 补货次数越多卖得越动；降价多是清货信号。
 * events：[{ externalId, kind, detail }]。返回 Map(externalId → { soldOut, restock, priceDown, score, level })。
 */
export function heatOf(events = []) {
  const out = new Map();
  for (const e of events) {
    const h = out.get(e.externalId) || { soldOut: 0, restock: 0, priceDown: 0, priceUp: 0, isNew: false };
    if (e.kind === 'sold_out') h.soldOut += (e.detail?.sizes || []).length || 1;
    if (e.kind === 'all_sold_out') h.soldOut += Math.max(1, (e.detail?.sizes || []).length);
    if (e.kind === 'restock' || e.kind === 'back') h.restock += (e.detail?.sizes || []).length || 1;
    if (e.kind === 'price_down') h.priceDown += 1;
    if (e.kind === 'price_up') h.priceUp += 1;
    if (e.kind === 'new') h.isNew = true;
    out.set(e.externalId, h);
  }
  for (const h of out.values()) {
    h.score = h.soldOut * 2 + h.restock * 3 - h.priceDown * 2;
    h.level = h.score >= 10 ? '高' : h.score >= 4 ? '中' : '低';
  }
  return out;
}

/** 从站点首页 HTML 判断平台（拿不到 products.json 时的提示用）。 */
export function platformFromHtml(html = '') {
  const s = String(html);
  if (/cdn\.shopify\.com|Shopify\.theme|shopify-section/i.test(s)) return 'shopify';
  if (/urbnInitialPiniaState|images\.urbndata\.com/i.test(s)) return 'urbn';
  if (/demandware|Sites-[\w-]+-Site/i.test(s)) return 'sfcc';
  if (/__NEXT_DATA__/i.test(s)) return 'next';
  if (/Magento_|\/static\/version\d+\/frontend|mage\/cookies|"Magento/i.test(s)) return 'magento';
  return '';
}

/** 被拦截的页面（Cloudflare / DataDome / Akamai / PerimeterX）。 */
export function blockedBy(status, body = '') {
  const s = String(body).slice(0, 20000);
  if (/captcha-delivery\.com|datadome/i.test(s)) return 'DataDome';
  if (/cf-chl|challenge-platform|Just a moment|cf_chl_opt|Attention Required! \| Cloudflare/i.test(s)) return 'Cloudflare';
  if (/_Incapsula_|incapsula/i.test(s)) return 'Imperva';
  if (/px-captcha|perimeterx/i.test(s)) return 'PerimeterX';
  if (/Access Denied[\s\S]{0,200}Reference #|akamai/i.test(s) && status === 403) return 'Akamai';
  if (status === 403) return 'HTTP 403';
  if (status === 429) return '限流 429';
  return '';
}
