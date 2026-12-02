// 步骤 2：Echotik 商品数据的统一格式、导入、近 N 天动销筛选。
// 数据来源：Ego Lite 采集（ego-adapter 的 echotik-ranking）、Echotik 导出/已有的 xlsx（店铺全量、二级类目 Top100 的“商品明细”）、
// skill 的 products.json / results.json、BuddyLove 匹配 CSV（带视觉标签）、EchoTik_142款采集.csv（2–5 月月销、差评）。
import { csvObjects } from '../lib/csv.mjs';
import { readWorkbookSheets, sheetObjects } from '../lib/xlsx.mjs';

/** "1.99万" → 19900，"274.27K" → 274270，"$5.16万" → 51600，"$47.13" → 47.13，"" → null。 */
export function parseNumber(value) {
  if (value == null) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  let text = String(value).trim().replace(/[,\s$¥￥]|US\$|USD/gi, '');
  if (!text || /^(NA|N\/A|null|undefined|-|--)$/i.test(text)) return null;
  let mult = 1;
  if (/万$/.test(text)) { mult = 1e4; text = text.slice(0, -1); }
  else if (/亿$/.test(text)) { mult = 1e8; text = text.slice(0, -1); }
  else if (/[kK]$/.test(text)) { mult = 1e3; text = text.slice(0, -1); }
  else if (/[mM]$/.test(text)) { mult = 1e6; text = text.slice(0, -1); }
  else if (/%$/.test(text)) { mult = 0.01; text = text.slice(0, -1); }
  const n = Number(text);
  return Number.isFinite(n) ? Math.round(n * mult * 10000) / 10000 : null;
}

/** "$32.99 - 42.25" → { min: 32.99, max: 42.25 }。 */
export function parseRange(value) {
  const parts = String(value ?? '').split(/\s*[-~–至]\s*/).map(parseNumber).filter((n) => n != null);
  if (!parts.length) return { min: null, max: null };
  return { min: Math.min(...parts), max: Math.max(...parts) };
}

/** 上架时间：unix 秒/毫秒、YYYY-MM-DD、YYYY/MM/DD → ISO 日期。 */
export function parseDate(value) {
  if (value == null || value === '') return '';
  const text = String(value).trim();
  if (/^\d{10}$/.test(text)) return new Date(Number(text) * 1000).toISOString();
  if (/^\d{13}$/.test(text)) return new Date(Number(text)).toISOString();
  if (/^\d{5}(\.\d+)?$/.test(text)) return new Date(Math.round((Number(text) - 25569) * 86400 * 1000)).toISOString(); // Excel 序列日期
  const t = Date.parse(text.replace(/\//g, '-'));
  return Number.isFinite(t) ? new Date(t).toISOString() : '';
}

const ALIASES = {
  id: ['商品ID', 'pid', 'product_id', 'id', '商品id', 'ID'],
  title: ['商品名称', '商品名', 'title', 'product_name', 'product_title', '标题'],
  cn_name: ['中文名', 'cn_name', 'product_trans1'],
  shop: ['店铺名称', '店铺', 'shop', 'seller_name', 'shop_name'],
  shop_id: ['店铺ID', 'shop_id', 'seller_id'],
  category: ['类目', 'category', '二级类目'],
  categories: ['categories', '类目路径'],
  price: ['均价(USD)', '均价', '平均价', 'price', 'avg_price', '价格'],
  price_range: ['价格区间(USD)', '价格区间', 'price_range'],
  price_min: ['price_min', 'min_price'],
  price_max: ['price_max', 'max_price'],
  sales_7d: ['近7天销量', 'sales_7d', 'total_sale_7d_cnt'],
  sales_30d: ['近30天销量', 'sales_30d', 'total_sale_30d_cnt'],
  sales_90d: ['近90天销量', 'sales_90d'],
  sales_total: ['总销量', '累计销量', 'total_sales', 'total_sale_cnt'],
  gmv_7d: ['近7天GMV(USD)', '近7天GMV', 'gmv_7d'],
  gmv_30d: ['近30天GMV(USD)', '近30天GMV', 'gmv_30d', 'total_sale_gmv_30d_amt'],
  gmv_90d: ['近90天GMV(USD)', '近90天GMV', 'gmv_90d'],
  gmv_total: ['总GMV(USD)', '总GMV', '累计GMV(USD)', 'total_gmv', 'total_sale_gmv_amt'],
  creators: ['带货达人数', '达人数', 'creators', 'influencers_count'],
  videos: ['视频数', 'videos', 'videos_count'],
  lives: ['直播数', 'live', 'lives', 'lives_count'],
  rating: ['评分', 'rating', 'product_rating', 'avg_rating'],
  reviews: ['评论数', 'reviews', 'review_count'],
  commission: ['佣金率', 'commission'],
  listed_at: ['上架时间', '预估上架时间', 'listed_at'],
  cover_url: ['主图', '主图URL', 'cover', 'cover_url', 'image', 'img'],
  url: ['商品链接', 'url', 'link', 'echotik_url'],
  region: ['region', '地区'],
};

const pick = (row, keys) => { for (const k of keys) if (row[k] != null && String(row[k]).trim() !== '') return row[k]; return null; };

/** 任意来源的一行 → 统一商品对象（tk_products 的字段）。缺 id 返回 null。 */
export function normalizeProduct(row = {}, { source = '', dateRangeDays = 0 } = {}) {
  const id = String(pick(row, ALIASES.id) ?? '').replace(/\.0$/, '').trim();
  if (!/^\d{6,}$/.test(id)) return null;
  const range = parseRange(pick(row, ALIASES.price_range));
  const price = parseNumber(pick(row, ALIASES.price)) ?? (range.min != null ? (range.min + range.max) / 2 : null);
  const out = {
    id,
    title: String(pick(row, ALIASES.title) ?? '').trim(),
    cn_name: String(pick(row, ALIASES.cn_name) ?? '').trim(),
    shop: String(pick(row, ALIASES.shop) ?? '').replace(/\s*TikTok分析档案$/, '').trim(),
    shop_id: String(pick(row, ALIASES.shop_id) ?? '').trim(),
    category: String(pick(row, ALIASES.category) ?? '').trim(),
    categories: String(pick(row, ALIASES.categories) ?? '').trim(),
    price: price != null ? Math.round(price * 100) / 100 : null,
    price_min: parseNumber(pick(row, ALIASES.price_min)) ?? range.min,
    price_max: parseNumber(pick(row, ALIASES.price_max)) ?? range.max,
    sales_7d: parseNumber(pick(row, ALIASES.sales_7d)),
    sales_30d: parseNumber(pick(row, ALIASES.sales_30d)),
    sales_90d: parseNumber(pick(row, ALIASES.sales_90d)),
    sales_total: parseNumber(pick(row, ALIASES.sales_total)),
    gmv_7d: parseNumber(pick(row, ALIASES.gmv_7d)),
    gmv_30d: parseNumber(pick(row, ALIASES.gmv_30d)),
    gmv_90d: parseNumber(pick(row, ALIASES.gmv_90d)),
    gmv_total: parseNumber(pick(row, ALIASES.gmv_total)),
    creators: parseNumber(pick(row, ALIASES.creators)),
    videos: parseNumber(pick(row, ALIASES.videos)),
    lives: parseNumber(pick(row, ALIASES.lives)),
    rating: parseNumber(pick(row, ALIASES.rating)),
    reviews: parseNumber(pick(row, ALIASES.reviews)),
    commission: String(pick(row, ALIASES.commission) ?? '').trim(),
    listed_at: parseDate(pick(row, ALIASES.listed_at)),
    cover_url: String(pick(row, ALIASES.cover_url) ?? '').trim(),
    url: String(pick(row, ALIASES.url) ?? '').trim() || `https://echotik.live/products/${id}`,
    region: String(pick(row, ALIASES.region) ?? '').trim(),
    images: Array.isArray(row.images) ? row.images.filter(Boolean) : [],
    source,
  };
  // Ego 采集的 compact 行：sales_nd / gmv_nd 是“近 dateRange 天”
  if (row.sales_nd != null && dateRangeDays) {
    const key = dateRangeDays === 7 ? 'sales_7d' : dateRangeDays === 30 ? 'sales_30d' : dateRangeDays === 90 ? 'sales_90d' : '';
    if (key && out[key] == null) out[key] = parseNumber(row.sales_nd);
    const gkey = key.replace('sales', 'gmv');
    if (gkey && out[gkey] == null) out[gkey] = parseNumber(row.gmv_nd);
  }
  if (!/^https?:/.test(out.cover_url)) out.cover_url = out.images[0] || '';
  if (!out.images.length && out.cover_url) out.images = [out.cover_url];
  if (row.shipping_price != null) out.shipping = parseNumber(row.shipping_price);
  return out;
}

/** BuddyLove 匹配 CSV 这类自带视觉标签的行 → tags。 */
export function tagsFromRow(row = {}) {
  const axes = {};
  const conf = (k) => { const n = Number(row[`${k}_conf`]); return Number.isFinite(n) && row[`${k}_conf`] !== '' ? n : 0.8; };
  for (const k of ['garment_type', 'length', 'dress_shape', 'texture', 'motif', 'color_family', 'color_saturation', 'color_value', 'collar', 'sleeve_length', 'sleeve_shape']) {
    let v = String(row[k] ?? '').trim();
    if (k === 'sleeve_shape' && !v && row.sleeve_length === '无袖') v = '无';
    if (v) axes[k] = { value: v, conf: conf(k), source: 'imported' };
  }
  if (!Object.keys(axes).length) return null;
  return {
    axes,
    rulers: {}, extra: {}, decorations: [],
    signatureWords: String(row['核心签名词'] || '').split('|').filter(Boolean),
    negativeWords: row['硬反信号'] === '是' ? String(row['负向词'] || 'hard-negative').split('|').filter(Boolean) : [],
    review: [], vision: true, importedReview: row.review || '',
  };
}

/** EchoTik_142款采集.csv / 漏斗留痕：m2–m5 月销、差评、痛点。year 是这几个月所在年份。 */
export function enrichmentFromRow(row = {}, { year = 2026 } = {}) {
  const monthly = {};
  for (const m of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]) {
    const v = row[`m${m}`];
    if (v != null && v !== '') monthly[`${year}-${String(m).padStart(2, '0')}`] = parseNumber(v) || 0;
  }
  const total = parseNumber(row.total_rev ?? row['评论']);
  const bad = row.r1 != null || row.r2 != null ? (parseNumber(row.r1) || 0) + (parseNumber(row.r2) || 0) : parseNumber(row['差评']);
  const reviews = {};
  if (total != null) reviews.total = total;
  if (bad != null) reviews.bad = bad;
  const pain = String(row.pain_tags || '').split(/[|,，、;]/).map((s) => s.trim()).filter(Boolean);
  if (pain.length) reviews.painTags = pain;
  const rating = parseNumber(row.avg_rating);
  if (rating != null) reviews.avgRating = rating;
  const days = parseNumber(row.days ?? row['上架天数']);
  return { monthly, reviews, listedDays: days };
}

/** 识别上传的文件，返回 { kind, products: [{product, tags?, enrichment?}] }。 */
export function parseProductFile(buffer, filename = '') {
  const name = String(filename).toLowerCase();
  const items = [];
  const pushRows = (rows, source) => {
    for (const row of rows) {
      const product = normalizeProduct(row, { source });
      if (!product) continue;
      items.push({ product, tags: tagsFromRow(row), enrichment: enrichmentFromRow(row) });
    }
  };
  if (name.endsWith('.json')) {
    const data = JSON.parse(buffer.toString('utf8').replace(/^﻿/, ''));
    if (Array.isArray(data)) pushRows(data, 'json');
    else if (Array.isArray(data.products)) pushRows(data.products, 'skill-products.json');
    else if (Array.isArray(data.items)) pushRows(data.items, 'json-items');
    else {
      // results.json：{ sku: { competitors: [...] } }
      const rows = Object.values(data).flatMap((v) => (Array.isArray(v?.competitors) ? v.competitors : []));
      pushRows(rows, 'skill-results.json');
    }
    return { kind: 'json', items };
  }
  if (name.endsWith('.csv') || name.endsWith('.txt')) {
    const rows = csvObjects(buffer.toString('utf8'));
    const enrichOnly = rows.length && 'pid' in rows[0] && !('商品名称' in rows[0]) && !('title' in rows[0]);
    if (enrichOnly) {
      for (const row of rows) {
        const id = String(row.pid || '').trim();
        if (/^\d{6,}$/.test(id)) items.push({ product: { id }, enrichment: enrichmentFromRow(row), enrichOnly: true });
      }
      return { kind: 'enrichment-csv', items };
    }
    pushRows(rows, 'csv');
    // 漏斗留痕 CSV 也带月销
    return { kind: 'csv', items };
  }
  if (name.endsWith('.xlsx')) {
    const sheets = readWorkbookSheets(buffer);
    const preferred = sheets.filter((s) => /商品明细|商品列表|products/i.test(s.name));
    for (const sheet of preferred.length ? preferred : sheets) {
      const headerRow = sheet.rows.findIndex((r) => r.some((c) => ALIASES.id.includes(String(c).trim())));
      if (headerRow < 0) continue;
      pushRows(sheetObjects(sheet.rows, { headerRow }), `xlsx:${sheet.name}`);
    }
    return { kind: 'xlsx', items };
  }
  throw new Error('只认 .xlsx / .csv / .json');
}

/**
 * top N 和近 N 天动销条件。window 是 7/30/90；没有该窗口销量时退到 30 天并在原因里写明。
 * 返回 { kept: [{product, rank}], dropped: [{product, reason}] }
 */
export function rankAndFilter(products = [], { window = 90, topN = 1000, minSales = 1, minSales30d = 0, priceMin = null, priceMax = null, category = '' } = {}) {
  const field = `sales_${window}d`;
  const dropped = [];
  const usable = [];
  for (const p of products) {
    const sales = p[field] ?? (window === 90 && p.sales_30d != null ? p.sales_30d : null);
    if (category && !(`${p.category} ${p.categories}`.includes(category))) { dropped.push({ product: p, reason: `不是 ${category}` }); continue; }
    if (sales == null) { dropped.push({ product: p, reason: `缺近 ${window} 天销量` }); continue; }
    if (sales < minSales) { dropped.push({ product: p, reason: `近 ${window} 天销量 ${sales} < ${minSales}` }); continue; }
    if (minSales30d && (p.sales_30d ?? 0) < minSales30d) { dropped.push({ product: p, reason: `近 30 天销量 ${p.sales_30d ?? 0} < ${minSales30d}（不动销）` }); continue; }
    if (priceMin != null && p.price != null && p.price < priceMin) { dropped.push({ product: p, reason: `价格 < $${priceMin}` }); continue; }
    if (priceMax != null && p.price != null && p.price > priceMax) { dropped.push({ product: p, reason: `价格 > $${priceMax}` }); continue; }
    usable.push({ product: p, sales, fallback: p[field] == null });
  }
  usable.sort((a, b) => b.sales - a.sales || (b.product.gmv_30d || 0) - (a.product.gmv_30d || 0));
  const kept = usable.slice(0, topN).map((u, i) => ({ product: u.product, rank: i + 1, sales: u.sales, fallback: u.fallback }));
  for (const u of usable.slice(topN)) dropped.push({ product: u.product, reason: `排在 ${topN} 名以后` });
  return { kept, dropped };
}
