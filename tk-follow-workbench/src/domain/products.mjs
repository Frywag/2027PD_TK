// 步骤 2：Echotik 商品数据的统一格式、导入、近 N 天动销筛选。
// 数据来源：Ego Lite 采集（ego-adapter 的 echotik-ranking）、Echotik 导出/已有的 xlsx（店铺全量、二级类目 Top100 的“商品明细”）、
// skill 的 products.json / results.json、BuddyLove 匹配 CSV（带视觉标签）、EchoTik_142款采集.csv（2–5 月月销、差评）。
import { parseCsv } from '../lib/csv.mjs';
import { readWorkbookSheets } from '../lib/xlsx.mjs';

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

// 列名不分大小写（Echotik 官方导出是「商品Id」，自己整理的表常写「商品ID」）。
const ALIASES = {
  id: ['商品ID', 'pid', 'product_id', 'id'],
  title: ['商品名称', '商品名', 'title', 'product_name', 'product_title', '标题'],
  cn_name: ['中文名', 'cn_name', 'product_trans1'],
  shop: ['店铺名称', '店铺', '小店', '小店名称', 'shop', 'seller_name', 'shop_name'],
  shop_id: ['店铺ID', 'shop_id', 'seller_id'],
  category: ['类目', '分类', 'category', '二级类目'],
  categories: ['categories', '类目路径'],
  price: ['均价(USD)', '均价', '平均价', 'price', 'avg_price', '价格'],
  price_range: ['价格区间(USD)', '价格区间', 'price_range'],
  price_min: ['price_min', 'min_price'],
  price_max: ['price_max', 'max_price'],
  sales_7d: ['近7天销量', 'sales_7d', 'total_sale_7d_cnt'],
  sales_30d: ['近30天销量', 'sales_30d', 'total_sale_30d_cnt'],
  sales_90d: ['近90天销量', 'sales_90d'],
  sales_total: ['总销量', '累计销量', 'total_sales', 'total_sale_cnt'],
  // Echotik 官方导出写的是「近7天GMV($)」「总销售额($)」
  gmv_7d: ['近7天GMV(USD)', '近7天GMV($)', '近7天GMV', '近7天销售额($)', '近7天销售额', 'gmv_7d'],
  gmv_30d: ['近30天GMV(USD)', '近30天GMV($)', '近30天GMV', '近30天销售额($)', '近30天销售额', 'gmv_30d', 'total_sale_gmv_30d_amt'],
  gmv_90d: ['近90天GMV(USD)', '近90天GMV($)', '近90天GMV', '近90天销售额($)', 'gmv_90d'],
  gmv_total: ['总GMV(USD)', '总GMV($)', '总GMV', '总销售额($)', '总销售额', '累计GMV(USD)', 'total_gmv', 'total_sale_gmv_amt'],
  creators: ['带货达人数', '达人数', 'creators', 'influencers_count'],
  videos: ['视频数', 'videos', 'videos_count'],
  lives: ['直播数', 'live', 'lives', 'lives_count'],
  rating: ['评分', 'rating', 'product_rating', 'avg_rating'],
  reviews: ['评论数', 'reviews', 'review_count'],
  commission: ['佣金率', 'commission'],
  listed_at: ['上架时间', '预估上架时间', 'listed_at'],
  cover_url: ['主图', '主图URL', '封面图片', '封面', 'cover', 'cover_url', 'image', 'img'],
  url: ['商品链接', 'url', 'link', 'echotik_url'],
  region: ['region', '地区'],
};

const lower = (s) => String(s ?? '').trim().toLowerCase();
const LOWER_ALIASES = Object.fromEntries(Object.entries(ALIASES).map(([k, v]) => [k, [...new Set(v.map(lower))]]));
/** 行对象的键统一成小写（同名列取第一个有值的）。 */
function lowerKeys(row = {}) {
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    const key = lower(k);
    if (!(key in out) || out[key] == null || String(out[key]).trim() === '') out[key] = v;
  }
  return out;
}
const pickRaw = (row, keys) => { for (const k of keys) if (row[k] != null && String(row[k]).trim() !== '') return row[k]; return null; };

export const EXCEL_ID_REASON = '商品 ID 被 Excel 存成了数字，后几位已经丢了，请把商品 ID 列设为文本后重新导出';

/**
 * 商品 ID 单元格检查 → { id } 或 { error, rounded? }。
 * cellType 'n' 表示 xlsx 里是数字单元格：超过 15 位（Excel 只保留 15 位有效数字）或 ≥ 2^53 的一定被舍入过。
 * 科学计数（1.72938E+18）和带小数的值同样拒收。官方导出的 ID 是 15–22 位文本（minDigits 15）。
 */
export function checkProductId(value, { cellType = '', minDigits = 6, maxDigits = 22 } = {}) {
  const text = String(value ?? '').trim();
  if (!text) return { error: '没有商品 ID' };
  if (/^\d+(?:\.\d+)?e\+?\d+$/i.test(text)) return { error: EXCEL_ID_REASON, rounded: true };
  const m = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!m) return { error: `商品 ID 不是纯数字：${text.slice(0, 40)}` };
  const digits = m[1].replace(/^0+/, '').length;
  const numeric = cellType === 'n' || m[2] != null;
  if (numeric && (digits > 15 || Number(m[1]) >= 2 ** 53 || /[1-9]/.test(m[2] || ''))) return { error: EXCEL_ID_REASON, rounded: true };
  if (m[1].length < minDigits || m[1].length > maxDigits) return { error: `商品 ID 应为 ${minDigits}–${maxDigits} 位数字：${m[1]}` };
  return { id: m[1] };
}

/** 任意来源的一行 → 统一商品对象（tk_products 的字段）。缺 id 返回 null。options.id 是已经核对过的 ID。 */
export function normalizeProduct(row = {}, { source = '', dateRangeDays = 0, id: checkedId = '' } = {}) {
  const lowered = lowerKeys(row);
  const pick = (keys) => pickRaw(lowered, keys);
  const id = checkedId || String(pick(LOWER_ALIASES.id) ?? '').replace(/\.0$/, '').trim();
  if (!/^\d{6,}$/.test(id)) return null;
  const range = parseRange(pick(LOWER_ALIASES.price_range));
  const price = parseNumber(pick(LOWER_ALIASES.price)) ?? (range.min != null ? (range.min + range.max) / 2 : null);
  const out = {
    id,
    title: String(pick(LOWER_ALIASES.title) ?? '').trim(),
    cn_name: String(pick(LOWER_ALIASES.cn_name) ?? '').trim(),
    shop: String(pick(LOWER_ALIASES.shop) ?? '').replace(/\s*TikTok分析档案$/, '').trim(),
    shop_id: String(pick(LOWER_ALIASES.shop_id) ?? '').trim(),
    category: String(pick(LOWER_ALIASES.category) ?? '').trim(),
    categories: String(pick(LOWER_ALIASES.categories) ?? '').trim(),
    price: price != null ? Math.round(price * 100) / 100 : null,
    price_min: parseNumber(pick(LOWER_ALIASES.price_min)) ?? range.min,
    price_max: parseNumber(pick(LOWER_ALIASES.price_max)) ?? range.max,
    sales_7d: parseNumber(pick(LOWER_ALIASES.sales_7d)),
    sales_30d: parseNumber(pick(LOWER_ALIASES.sales_30d)),
    sales_90d: parseNumber(pick(LOWER_ALIASES.sales_90d)),
    sales_total: parseNumber(pick(LOWER_ALIASES.sales_total)),
    gmv_7d: parseNumber(pick(LOWER_ALIASES.gmv_7d)),
    gmv_30d: parseNumber(pick(LOWER_ALIASES.gmv_30d)),
    gmv_90d: parseNumber(pick(LOWER_ALIASES.gmv_90d)),
    gmv_total: parseNumber(pick(LOWER_ALIASES.gmv_total)),
    creators: parseNumber(pick(LOWER_ALIASES.creators)),
    videos: parseNumber(pick(LOWER_ALIASES.videos)),
    lives: parseNumber(pick(LOWER_ALIASES.lives)),
    rating: parseNumber(pick(LOWER_ALIASES.rating)),
    reviews: parseNumber(pick(LOWER_ALIASES.reviews)),
    commission: String(pick(LOWER_ALIASES.commission) ?? '').trim(),
    listed_at: parseDate(pick(LOWER_ALIASES.listed_at)),
    cover_url: String(pick(LOWER_ALIASES.cover_url) ?? '').trim(),
    url: String(pick(LOWER_ALIASES.url) ?? '').trim() || `https://echotik.live/products/${id}`,
    region: String(pick(LOWER_ALIASES.region) ?? '').trim(),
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

const ID_HEADERS = new Set(LOWER_ALIASES.id);
const TITLE_HEADERS = new Set(LOWER_ALIASES.title);

/** 前 20 行里找表头（官方导出表上面可能有几行说明）：优先同时有商品 ID 和商品名称的行，其次只有商品 ID 的行。 */
export function findHeaderRow(rows = [], limit = 20) {
  const head = rows.slice(0, limit).map((r) => (r || []).map(lower));
  const both = head.findIndex((r) => r.some((c) => ID_HEADERS.has(c)) && r.some((c) => TITLE_HEADERS.has(c)));
  return both >= 0 ? both : head.findIndex((r) => r.some((c) => ID_HEADERS.has(c)));
}

/** Echotik 商品库官方导出（或工具包的「商品输入模板.csv」）：有 商品Id、商品名称，并且有 封面图片 或 分类。 */
export function isEchotikExportHeader(cells = []) {
  const set = new Set(cells.map(lower));
  return set.has('商品id') && set.has('商品名称') && (set.has('封面图片') || set.has('分类'));
}

/** 表头行之后的数据行 → 对象（保留原列名）+ 每行商品 ID 单元格的类型 + 原始行号（从 1 开始）。 */
function tableObjects(rows, headerRow, types = null, lines = null) {
  const headers = (rows[headerRow] || []).map((h, i) => String(h || '').trim() || `col${i + 1}`);
  const idCol = headers.findIndex((h) => ID_HEADERS.has(lower(h)));
  const out = [];
  for (let r = headerRow + 1; r < rows.length; r += 1) {
    const row = rows[r] || [];
    if (!row.some((cell) => String(cell ?? '').trim())) continue;
    out.push({ row: Object.fromEntries(headers.map((h, i) => [h, row[i] ?? ''])), idType: idCol >= 0 ? (types?.[r]?.[idCol] || '') : '', line: lines?.[r] ?? r + 1 });
  }
  return out;
}

/**
 * 识别上传的文件，返回 { kind, items: [{product, tags?, enrichment?, listRank?}], rejected: [{line, value, reason}], rejectedCount, roundedIds }。
 * kind = 'echotik-export' 时是商品库官方导出：ID 必须是 15–22 位文本，文件顺序就是榜单顺序（listRank）；
 * 被 Excel 存成数字的 ID（科学计数、超过 15 位的数字、带小数）一律拒收并计数，别的来源也一样。
 * rejected 只留前 20 条做示例，rejectedCount 是总数。
 */
export function parseProductFile(buffer, filename = '') {
  const name = String(filename).toLowerCase();
  const items = [];
  const rejected = [];
  let rejectedCount = 0;
  let roundedIds = 0;
  let exportKind = false;
  const seen = new Set();
  const reject = (entry) => { rejectedCount += 1; if (entry.reason === EXCEL_ID_REASON) roundedIds += 1; if (rejected.length < 20) rejected.push(entry); };
  const pushRows = (rows, source, { strict = false } = {}) => {
    for (const { row, idType = '', line = null } of rows) {
      const lowered = lowerKeys(row);
      const raw = pickRaw(lowered, LOWER_ALIASES.id);
      if (raw == null) { if (strict) reject({ line, value: '', reason: '没有商品 ID' }); continue; }
      const check = checkProductId(raw, { cellType: idType, minDigits: strict ? 15 : 6 });
      if (check.error) { if (strict || check.rounded) reject({ line, value: String(raw).slice(0, 40), reason: check.error }); continue; }
      const product = normalizeProduct(row, { source, id: check.id });
      if (!product) continue;
      if (strict) {
        if (seen.has(product.id)) { reject({ line, value: product.id, reason: '重复的商品 ID（保留第一次出现的位置）' }); continue; }
        if (!product.title) { reject({ line, value: product.id, reason: '缺少商品名称' }); continue; }
        seen.add(product.id);
      }
      items.push({ product, tags: tagsFromRow(row), enrichment: enrichmentFromRow(row), ...(strict ? { listRank: seen.size } : {}) });
    }
  };
  const done = (kind) => ({ kind, items, rejected, rejectedCount, roundedIds });
  if (name.endsWith('.json')) {
    const data = JSON.parse(buffer.toString('utf8').replace(/^﻿/, ''));
    const wrap = (list) => list.map((row) => ({ row }));
    if (Array.isArray(data)) pushRows(wrap(data), 'json');
    else if (Array.isArray(data.products)) pushRows(wrap(data.products), 'skill-products.json');
    else if (Array.isArray(data.items)) pushRows(wrap(data.items), 'json-items');
    else {
      // results.json：{ sku: { competitors: [...] } }
      const rows = Object.values(data).flatMap((v) => (Array.isArray(v?.competitors) ? v.competitors : []));
      pushRows(wrap(rows), 'skill-results.json');
    }
    return done('json');
  }
  if (name.endsWith('.csv') || name.endsWith('.txt')) {
    const table = parseCsv(buffer.toString('utf8'));
    const headerRow = findHeaderRow(table);
    if (headerRow < 0) return done('csv');
    const rows = tableObjects(table, headerRow);
    const first = rows[0]?.row ? lowerKeys(rows[0].row) : {};
    const enrichOnly = rows.length && 'pid' in first && !('商品名称' in first) && !('title' in first);
    if (enrichOnly) {
      for (const { row } of rows) {
        const id = String(row.pid || '').trim();
        if (/^\d{6,}$/.test(id)) items.push({ product: { id }, enrichment: enrichmentFromRow(row), enrichOnly: true });
      }
      return done('enrichment-csv');
    }
    exportKind = isEchotikExportHeader(table[headerRow]);
    // 漏斗留痕 CSV 也带月销
    pushRows(rows, exportKind ? 'echotik-export:csv' : 'csv', { strict: exportKind });
    return done(exportKind ? 'echotik-export' : 'csv');
  }
  if (name.endsWith('.xlsx')) {
    const sheets = readWorkbookSheets(buffer, { types: true });
    const preferred = sheets.filter((s) => /商品明细|商品列表|products/i.test(s.name));
    for (const sheet of preferred.length ? preferred : sheets) {
      const headerRow = findHeaderRow(sheet.rows);
      if (headerRow < 0) continue;
      const strict = isEchotikExportHeader(sheet.rows[headerRow]);
      exportKind = exportKind || strict;
      pushRows(tableObjects(sheet.rows, headerRow, sheet.types, sheet.lines), strict ? `echotik-export:${sheet.name}` : `xlsx:${sheet.name}`, { strict });
      if (strict) break; // 官方导出只有一个商品表
    }
    return done(exportKind ? 'echotik-export' : 'xlsx');
  }
  throw new Error('只认 .xlsx / .csv / .json');
}

/**
 * top N 和近 N 天动销条件。window 是 7/30/90；没有该窗口销量时退到 30 天并在原因里写明。
 * 返回 { kept: [{product, rank}], dropped: [{product, reason}] }
 */
export function rankAndFilter(products = [], { window = 90, topN = 1000, minSales = 1, minSales30d = 0, priceMin = null, priceMax = null, category = '', order = 'auto' } = {}) {
  const field = `sales_${window}d`;
  // 官方导出表导入的商品带 listRank（文件顺序）：按文件顺序排；导出表里没有的销量列不拿来淘汰，有值时照常卡门槛。
  // order: 'auto'（有 listRank 就按文件顺序）、'list'、'sales'（一律按销量）
  const byList = order === 'list' || (order === 'auto' && products.some((p) => p.listRank != null));
  const dropped = [];
  const usable = [];
  for (const p of products) {
    const sales = p[field] ?? (window === 90 && p.sales_30d != null ? p.sales_30d : null);
    const listed = byList && p.listRank != null;
    if (category && !(`${p.category} ${p.categories}`.includes(category))) { dropped.push({ product: p, reason: `不是 ${category}` }); continue; }
    if (sales == null && !listed) { dropped.push({ product: p, reason: `缺近 ${window} 天销量` }); continue; }
    if (sales != null && sales < minSales) { dropped.push({ product: p, reason: `近 ${window} 天销量 ${sales} < ${minSales}` }); continue; }
    if (minSales30d && (p.sales_30d != null || !listed) && (p.sales_30d ?? 0) < minSales30d) { dropped.push({ product: p, reason: `近 30 天销量 ${p.sales_30d ?? 0} < ${minSales30d}（不动销）` }); continue; }
    if (priceMin != null && p.price != null && p.price < priceMin) { dropped.push({ product: p, reason: `价格 < $${priceMin}` }); continue; }
    if (priceMax != null && p.price != null && p.price > priceMax) { dropped.push({ product: p, reason: `价格 > $${priceMax}` }); continue; }
    usable.push({ product: p, sales: sales ?? 0, fallback: p[field] == null, listRank: listed ? p.listRank : null });
  }
  if (byList) usable.sort((a, b) => (a.listRank ?? Infinity) - (b.listRank ?? Infinity) || b.sales - a.sales);
  else usable.sort((a, b) => b.sales - a.sales || (b.product.gmv_30d || 0) - (a.product.gmv_30d || 0));
  const kept = usable.slice(0, topN).map((u, i) => ({ product: u.product, rank: i + 1, sales: u.sales, fallback: u.listRank != null ? false : u.fallback, listRank: u.listRank }));
  for (const u of usable.slice(topN)) dropped.push({ product: u.product, reason: `排在 ${topN} 名以后` });
  return { kept, dropped, order: byList ? 'list' : 'sales' };
}
