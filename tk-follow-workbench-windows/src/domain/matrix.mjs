// 矩阵版筛选（规则 v1.2）：9 步，只有 3 处砍款——② 硬门 → ⑦ 格内择优 → ⑧ 配额；③ 落格、④ 语言、⑤ 聚合、⑥ 判格只加列。
//  ① 入库（N03）：导入的款 + 清洁（重复铺货并到主记录、没标题/价格的剔掉；只判数据可不可信）
//  ② 硬门（N04）：均价 $25–50、只连衣裙、标题无紧身/束腰/修身/戏服词、尺码读得到——落格之前砍，过门的款才进分母
//  ③ 全量落格（N06）：人群 × 场景 × 风格 = 264 格；风格没看过图标「未看图」，不硬猜、不进 264 格
//  ④ 语言对照（N07）：lang_k = 命中几个中高价品牌（中位价 ≥ $150 的语言层）的设计语言；低价品牌（款式参考层）不计
//  ⑤ 格级聚合（N08-A）：G 款数、H 带语言款数、I 格总成交、J 最大单款、K 语言款成交、N 潜力款；L = I/G，M = J/I
//  ⑥ 格级判定（N08-B）：C1 G≥10｜C2 J/I<0.5｜C3 H≥3｜C4 K/H ≥ 1.5L｜C5 去掉最高的语言款仍 ≥ 1.5L｜C6 N≥1，六条全过 = 机会格
//  ⑦ 格内择优（N08-C）：只在机会格里取 min(8, ⌊G×15%⌋)、至少 3 款；潜力款优先 → lang_k → 成交；同店 ≤2
//  ⑧ 配额（N13）：约 20 款；方向（风格）≤3、每方向 ≥4、同元素（印花 × 版型）≤4、同店 ≤2、探索位 25%
// 和 v1.2 原文不一样的两处（都写在 docs/流程与代码对照.md）：
//  - C5 用“语言款里最高的那款”去掉再算：原式 (K−J)/(H−1) 的 J 是全格最高单款，最高那款不带语言时会把不相干的成交扣掉；
//  - 潜力款按上架时间分两条路取证：上架 ≥90 天的要证明还在卖（持久款），90 天内的要证明在起量（冲量新品）；
//    冲量新品还没有持久性证据，只进探索位（名单的 25%），首测的 30 天就是它的持久性验证。
// 纯函数，不碰数据库；任务 matrix.build（pipeline/handlers.mjs）负责取数和落库。
import { createHash } from 'node:crypto';
import { flatAxes } from './tagging.mjs';
import { scoreProduct, TIER } from './matching.mjs';
import { STYLES, SCENES, CROWDS } from './grid.mjs';
import { resolveCategoryProfile } from './category-profiles.mjs';

export const UNJUDGED = '未看图';
export const MATRIX_DEFAULTS = {
  // ② 硬门
  priceMin: 25, priceMax: 50,
  vetoWords: ['bodycon', 'corset', 'shapewear', 'sheath', 'slim fit', 'slim-fit', 'fitted', 'costume', 'cosplay'],
  minSkuRows: 3, // 评论里至少有几条带规格，才下“读不到尺码”的结论；更少就记“尺码未核”放行
  fitByImage: true, // 看图判成「贴身包住」也按贴身出局（v1.2 原文只查标题；旧漏斗和 v5 都把看图的贴身算进去）
  // ④ 语言：中位价 ≥ langPriceMin 的品牌计 lang_k；命中 = A/B 档且判别元素 ≥ minElements
  langPriceMin: 150, minElements: 3,
  // ⑥ 六条件 + 阈值 ±20% 体检
  minCount: 10, maxTopShare: 0.5, minLanguage: 3, minLift: 1.5, sensitivity: 0.2,
  fallbackLimit: 20, // 原规则最终名单为零才兜底；不改 C4/C5 结论
  // 潜力款：近 30 天成交 ≥ potentialGmv；上架 ≥ durableDays 天 = 持久款；更新的要近 30 天占累计 ≥ momentumShare = 冲量新品
  potentialGmv: 500, durableDays: 90, momentumShare: 0.5,
  // ⑦ 格内择优
  pickShare: 0.15, pickMin: 3, pickMax: 8, cellShopCap: 2,
  // ⑧ 配额
  listTarget: 20, maxDirections: 3, minPerDirection: 4, sameElementCap: 4, shopCap: 2, exploreShare: 0.25,
  // 数据体检
  maxUnjudgedShare: 0.15, maxLowConfShare: 0.2,
};
// 和旧漏斗共用的阈值（项目设置里改了价格带，矩阵跟着改）
const SHARED = ['priceMin', 'priceMax', 'vetoWords'];
export const matrixParams = (project = {}) => {
  const profile = resolveCategoryProfile(project);
  const categoryLabel = String(project.category || profile.label || '').trim() || '连衣裙';
  const funnelOverrides = Object.fromEntries(SHARED.filter((k) => project.params?.funnel?.[k] != null).map((k) => [k, project.params.funnel[k]]));
  const matrixOverrides = Object.fromEntries(Object.entries(project.params?.matrix || {}).filter(([, v]) => v != null && v !== ''));
  return {
    ...MATRIX_DEFAULTS,
    ...profile,
    profileId: profile.id,
    categoryLabel,
    ...funnelOverrides,
    ...matrixOverrides,
  };
};

export const LANES = {
  durable: { name: '持久款', rule: '上架 ≥90 天、近 30 天仍成交 ≥ $500：用时间证明了不是一阵风', potential: true },
  momentum: { name: '冲量新品', rule: '上架 <90 天、近 30 天成交 ≥ $500 且占上架以来累计一半以上：正在起量', potential: true },
  unknown: { name: '上架时间缺失', rule: '不知道上架多久：近 30 天成交 ≥ $500 也算潜力款，但按新品对待，只进探索位', potential: 'gmv' },
  stale: { name: '老款·已不卖', rule: '上架 ≥90 天、近 30 天成交 < $500', potential: false },
  faded: { name: '新品·没起量', rule: '上架 <90 天、近 30 天成交 < $500，或近 30 天不到累计一半（已经回落）', potential: false },
};
export const CHECKS = {
  C1: { name: '款数够', rule: 'G ≥ 10' },
  C2: { name: '不靠单款', rule: 'J / I < 0.5' },
  C3: { name: '有品牌参照', rule: 'H ≥ 3' },
  C4: { name: '语言款卖得好', rule: 'K / H ≥ L × 1.5' },
  C5: { name: '去掉最高仍好', rule: '(K − 最高语言款) / (H − 1) ≥ L × 1.5' },
  C6: { name: '有潜力款', rule: 'N ≥ 1' },
};
export const STATUS = {
  candidate: '进名单', quota: '配额落选', reserve: '格内备选', out: '格内淘汰', idle: '格未达机会格', unjudged: '风格未看图', cut: '硬门出局', dropped: '清洁剔除',
};

const round = (n, d = 2) => Math.round(n * 10 ** d) / 10 ** d;
const median = (list) => { const a = list.filter((x) => Number.isFinite(x)).sort((x, y) => x - y); return a.length ? (a.length % 2 ? a[a.length >> 1] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2) : null; };
const daysSince = (iso, now) => {
  if (!iso) return null;
  const t = /^\d{9,10}$/.test(String(iso)) ? Number(iso) * 1000 : Date.parse(iso);
  return Number.isFinite(t) ? Math.floor((now - t) / 86_400_000) : null;
};
const group = (list, key) => { const m = new Map(); for (const x of list) { const k = key(x); if (!m.has(k)) m.set(k, []); m.get(k).push(x); } return m; };
const shopKey = (r) => r.shop || `#${r.id}`;
const styleName = (code) => STYLES.find((s) => s.code === code)?.name || code;

/** 近 30 天成交额：有 30 天就用；Echotik 官方导出只有近 7 天，按 7 天 × 30/7 折算并注明。 */
export function gmv30(p = {}) {
  const n = (v) => (v == null || v === '' ? null : Number(v));
  if (Number.isFinite(n(p.gmv_30d))) return { value: n(p.gmv_30d), basis: '30d' };
  if (Number.isFinite(n(p.gmv_7d))) return { value: round((n(p.gmv_7d) * 30) / 7, 0), basis: '7d' };
  const price = n(p.price);
  if (price && Number.isFinite(n(p.sales_30d))) return { value: round(n(p.sales_30d) * price, 0), basis: 'sales30d×price' };
  if (price && Number.isFinite(n(p.sales_7d))) return { value: round((n(p.sales_7d) * price * 30) / 7, 0), basis: 'sales7d×price' };
  return { value: 0, basis: 'none' };
}

// ---------------------------------------------------------------- ① 入库清洁
const PROMO = /【[^】]*】|\[[^\]]*\]|\b(black friday|cyber monday|hot sale|new arrival|clearance)\b/gi;
export const titleKey = (title = '') => String(title).toLowerCase().replace(PROMO, ' ').replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter((w) => w.length > 1 || /\d/.test(w)).join(' ');

/**
 * 只判“这行数据可不可信”，不判好坏：
 *  ① 重复铺货：封面图字节一样（价格差 ≤15%），或标题去掉促销前缀后一样且价格差 ≤10% → 同款，只留成交最高的一条，其余挂“关联店”；
 *     标题一样但价格差得多 → 两条都留，标 DUP_SUSPECT 交人看；一张图被 5 款以上共用多半是占位图，不合并，标 COVER_SHARED；
 *  ② 没有标题 / 没有商品 ID → 非真实商品，剔掉；③ 价格解析不出 → 剔掉；
 *  ④ 销量、上架时间、达人数缺了 → 标 INCOMPLETE，照样往下走。
 * 重复铺货不并掉，格内款数 G 和同店计数都会虚高。products 里可以带 coverHash（主机上封面图文件的 sha1）。
 */
export function cleanProducts(products = []) {
  const dropped = [];
  const flags = new Map();
  const flag = (id, f) => { if (!flags.has(id)) flags.set(id, []); flags.get(id).push(f); };
  const ok = [];
  for (const p of products) {
    if (!p?.id || !String(p.title || '').trim()) { dropped.push({ id: p?.id || '', reason: '非真实商品：没有标题或商品 ID', kind: 'status' }); continue; }
    if (!(Number(p.price) > 0)) { dropped.push({ id: p.id, reason: `价格解析不出（${p.price ?? '空'}）`, kind: 'price' }); continue; }
    ok.push(p);
  }
  const parent = new Map(ok.map((p) => [p.id, p.id]));
  const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent.set(rb, ra); };
  const byHash = group(ok.filter((p) => p.coverHash), (p) => p.coverHash);
  const byTitle = group(ok.filter((p) => titleKey(p.title).split(' ').length >= 4), (p) => titleKey(p.title));
  for (const list of byHash.values()) {
    if (list.length < 2) continue;
    if (list.length > 4) { for (const p of list) flag(p.id, 'COVER_SHARED'); continue; }
    for (let i = 0; i < list.length; i += 1) for (let j = i + 1; j < list.length; j += 1) {
      if (Math.abs(list[i].price - list[j].price) / Math.max(list[i].price, list[j].price) <= 0.15) union(list[i].id, list[j].id);
    }
  }
  for (const list of byTitle.values()) {
    for (let i = 0; i < list.length; i += 1) for (let j = i + 1; j < list.length; j += 1) {
      const a = list[i], b = list[j];
      if (Math.abs(a.price - b.price) / Math.max(a.price, b.price) <= 0.1) union(a.id, b.id);
      else { flag(a.id, 'DUP_SUSPECT'); flag(b.id, 'DUP_SUSPECT'); }
    }
  }
  const kept = [];
  const dupGroups = [];
  for (const list of group(ok, (p) => find(p.id)).values()) {
    const sorted = [...list].sort((a, b) => gmv30(b).value - gmv30(a).value || String(a.id).localeCompare(String(b.id)));
    const main = sorted[0];
    if (sorted.length > 1) {
      dupGroups.push({ mainId: main.id, ids: sorted.map((p) => p.id), shops: [...new Set(sorted.map((p) => p.shop).filter(Boolean))] });
      for (const d of sorted.slice(1)) dropped.push({ id: d.id, reason: `重复铺货：和 ${main.id}（${main.shop || '主记录'}）是同款`, kind: 'dup', mainId: main.id });
    }
    kept.push({ ...main, relatedShops: sorted.slice(1).map((p) => p.shop).filter(Boolean) });
  }
  for (const p of kept) {
    const missing = [];
    if (!(p.sales_7d != null || p.sales_30d != null || p.sales_90d != null || p.gmv_7d != null || p.gmv_30d != null)) missing.push('销量');
    if (!p.listed_at) missing.push('上架时间');
    if (missing.length) flag(p.id, `INCOMPLETE:${missing.join('/')}`);
  }
  const order = new Map(products.map((p, i) => [p?.id, i]));
  kept.sort((a, b) => order.get(a.id) - order.get(b.id));
  const ledger = { total: products.length, kept: kept.length, dup: dropped.filter((d) => d.kind === 'dup').length, status: dropped.filter((d) => d.kind === 'status').length, price: dropped.filter((d) => d.kind === 'price').length, incomplete: kept.filter((p) => (flags.get(p.id) || []).some((f) => f.startsWith('INCOMPLETE'))).length, suspect: kept.filter((p) => (flags.get(p.id) || []).includes('DUP_SUSPECT')).length };
  return { kept, dropped, dupGroups, flags, ledger };
}

// ---------------------------------------------------------------- ② 硬门（四道门，落格之前砍）
// 尺码段在标题里：S-XXL、Plus Size、Size 12、1X…；评论规格里的尺码由 reviews.mjs sizesFromSkus() 存在 reviewStats.skuSizes
const TITLE_SIZES = /\b(?:XXS|XS|S|M|L|XL|XXL|XXXL|[1-5]X|[2-5]XL)\s*[-–~]\s*(?:XS|S|M|L|XL|XXL|XXXL|[1-5]X|[2-5]XL)\b|\bplus[- ]?size\b|\bsizes?\s*(?:\d{1,2}|[1-5]x)\b|\b[1-4]x\b/i;
/** 尺码门：标题写了尺码段/大码 → 过；评论规格读到尺码 → 过；评论规格够多却一个尺码都没有 → 出局；没采评论 → 未核（放行，记下来）。 */
export function sizeEvidence(p = {}, { minSkuRows = MATRIX_DEFAULTS.minSkuRows } = {}) {
  const m = TITLE_SIZES.exec(String(p.title || ''));
  if (m) return { state: 'ok', by: `标题「${m[0]}」` };
  const ss = p.reviewStats?.skuSizes;
  if (ss?.sizes?.length) return { state: 'ok', by: `评论规格 ${ss.sizes.slice(0, 6).join('/')}` };
  if (ss && ss.rows >= minSkuRows) return { state: 'none', by: `评论 ${ss.rows} 条规格里没有尺码段` };
  return { state: 'unknown', by: '没采评论规格，尺码未核' };
}

const NOT_DRESS_CATEGORY = /jumpsuit|romper|连体|两件套|套装|半身裙|\bskirts?\b|\bsets?\b/i;
const NOT_DRESS_TITLE = /\b(?:jumpsuits?|rompers?|playsuits?)\b|(?<!fake[- ])\b(?:2|two)[- ]?(?:piece|pc)s?\b(?!\s+(?:look|effect))|\bmatching set\b|\bco-?ord\b|\bcardigan\s+(?:and|&|\+)\b|\b(?:with|and|&|\+)\s+(?:\w+\s+){0,2}(?:cardigan|shrug)\b/i;
const FIT_EXEMPT = /\bfitted\s+(?:waist|bodice|top)\b/gi;
const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * 四道门（02 表硬门组）：每道门 { ok, reason }，cut 是没过的原因，flags 记“放行但没核实”。
 * 价格用均价（全部 SKU 均价）；品类看类目字段、看图的版型（连体裤/套装）和标题里的连体裤/两件套；
 * 贴身词在标题全串里找（fitted waist / fitted bodice 这类说的是局部合身，不算）；看图判成「贴身包住」也算贴身。
 */
export function hardGate(prod = {}, p = MATRIX_DEFAULTS) {
  const price = Number(prod.price) || 0;
  const title = String(prod.title || '');
  const flat = flatAxes(prod.tags || {});
  const doors = {};
  doors.price = price < p.priceMin ? { ok: false, reason: `均价 $${price} 低于 $${p.priceMin}` }
    : price > p.priceMax ? { ok: false, reason: `均价 $${price} 高于 $${p.priceMax}` } : { ok: true, reason: `均价 $${price}` };
  const isDressProject = p.isDressProject !== false;
  const cat = `${prod.category || ''} ${prod.categories || ''}`;
  if (isDressProject) {
    const catHit = NOT_DRESS_CATEGORY.test(cat) && !/连衣裙|dress/i.test(cat) ? `类目是「${String(prod.category || prod.categories).trim()}」`
      : ['连体裤', '套装', '半身裙'].includes(flat.garment_type) ? `看图是${flat.garment_type}`
        : NOT_DRESS_TITLE.test(title) ? `标题写了「${NOT_DRESS_TITLE.exec(title)[0].trim()}」` : (prod.grid?.outOfScope || []).find((x) => /童装|学生/.test(x)) || '';
    doors.category = catHit ? { ok: false, reason: `不是连衣裙：${catHit}` } : { ok: true, reason: '连衣裙' };
  } else {
    const isKidsProj = /童|儿童|校服/i.test(String(p.categoryLabel || ''));
    const kidsHit = !isKidsProj ? (prod.grid?.outOfScope || []).find((x) => /童装|学生/.test(x)) || '' : '';
    doors.category = kidsHit ? { ok: false, reason: `类目不符：${kidsHit}` } : { ok: true, reason: p.categoryLabel || '目标品类' };
  }
  const text = title.replace(FIT_EXEMPT, ' ');
  const fitExempt = p.fitGate === 'exempt' || Boolean(p.isFittedCategory);
  if (fitExempt) {
    doors.fit = { ok: true, reason: '品类档案豁免贴身门' };
  } else {
    const words = (p.vetoWords || []).filter((w) => new RegExp(`\\b${escapeRe(w)}\\b`, 'i').test(text));
    doors.fit = words.length ? { ok: false, reason: `标题含 ${words.join('/')}（紧身/束腰/修身/戏服类，退货高）` }
      : p.fitByImage && flat.dress_shape === '贴身包住' ? { ok: false, reason: '看图是贴身包住的版型（紧身类，退货高）' } : { ok: true, reason: '不贴身' };
  }
  const size = sizeEvidence(prod, p);
  doors.size = size.state === 'none' ? { ok: false, reason: `尺码读不到：${size.by}` } : { ok: true, reason: size.by, unverified: size.state === 'unknown' };
  const cut = Object.values(doors).filter((d) => !d.ok).map((d) => d.reason);
  return { doors, cut, passed: !cut.length, sizeUnverified: size.state === 'unknown' };
}

// ---------------------------------------------------------------- ③ 全量落格
/**
 * 一款 → 三维坐标 + 逐维置信度。grid 是 assignGrid() 的结果（含人工改过的）。
 * 风格没看过图 = 未看图：不硬猜（只留个猜测 styleGuess），不进 264 格。
 */
export function placeRow(grid = {}) {
  const conf = grid.conf || { crowd: 0.7, crowdBy: '默认', scene: grid.sceneDefaulted ? 0.6 : 0.9, sceneBy: grid.sceneDefaulted ? '默认' : '标题', style: grid.styleSource === 'vision' ? 0.9 : 0.3, styleBy: grid.styleSource === 'vision' ? '看图三把尺子' : '未看图', styleJudged: grid.styleSource === 'vision' };
  const manualStyle = Boolean(grid.manual?.style);
  const judged = manualStyle || Boolean(grid.styleJudged ?? conf.styleJudged);
  const style = judged ? grid.style : UNJUDGED;
  const c = { crowd: grid.manual?.crowd ? 1 : conf.crowd, scene: grid.manual?.scene ? 1 : conf.scene, style: manualStyle ? 1 : judged ? Math.max(conf.style, 0.7) : conf.style };
  return {
    crowd: grid.crowd, scene: grid.scene, style, styleGuess: grid.style, styleJudged: judged,
    cell2: `${grid.crowd}|${grid.scene}`, cell3: `${grid.crowd}|${grid.scene}|${style}`,
    conf: c, confBy: { crowd: grid.manual?.crowd ? '人工' : conf.crowdBy, scene: grid.manual?.scene ? '人工' : conf.sceneBy, style: manualStyle ? '人工' : conf.styleBy },
    crowdDefault: !grid.manual?.crowd && conf.crowdBy === '默认', sceneDefault: !grid.manual?.scene && (conf.sceneBy === '默认' || Boolean(grid.sceneDefaulted)),
    low: Math.min(c.crowd, c.scene, c.style) < 0.6,
  };
}

// ---------------------------------------------------------------- ④ 语言对照
/** 品牌分层：项目强制纳入的（status=target）或中位价 ≥ langPriceMin → 语言层（计 lang_k）；其余 → 款式参考层（不计）。没有画像的不参与。 */
export function brandLayers(brands = [], { langPriceMin = MATRIX_DEFAULTS.langPriceMin } = {}) {
  const usable = brands.filter((b) => b && b.status !== 'excluded' && b.language?.affinity && Object.keys(b.language.affinity).length);
  const lang = usable.filter((b) => b.status === 'target' || Number(b.medianPrice) >= langPriceMin);
  const style = usable.filter((b) => !lang.includes(b));
  const noProfile = brands.filter((b) => b && b.status !== 'excluded' && !usable.includes(b));
  return { lang, style, noProfile };
}

/**
 * 判别元素 |P∩B|：只数能把这个品牌和 TK 大盘区分开的东西——
 *  商品的值落在品牌画像的签名 DNA / 特色点缀里（相对 TK 大盘 lift 高的值），或命中品牌的签名值、常用工艺词。
 *  品牌最常用但大盘也常见的值（收腰扩摆、中长、短袖……）不算，否则一半的款都“像”这个品牌，C4/C5 的倍数会被稀释。
 *  只有导入的旧画像（没有 DNA/点缀分类）才退一步，数亲和度高的维度。
 */
export function brandElements(tags = {}, language = {}, match = null) {
  const flat = flatAxes(tags);
  const m = match || scoreProduct(tags, language);
  const out = new Map();
  const classes = [...(language.classes?.dna || []), ...(language.classes?.accent || [])];
  for (const c of classes) if (flat[c.axis] && flat[c.axis] === c.value) out.set(c.axis, `${c.label || c.axis}:${c.value}`);
  for (const [axis, values] of Object.entries(language.signatureValues || {})) if (flat[axis] && (values || []).includes(flat[axis]) && !out.has(axis)) out.set(axis, `签名:${flat[axis]}`);
  if (!language.classes) {
    const dims = Object.fromEntries((language.dims || []).map((d) => [d.id, d]));
    for (const axis of m.hits || []) {
      const table = language.affinity?.[axis] || {};
      const key = String(m.keys?.[axis] || '');
      if (!key || !(key in table || Object.keys(table).some((k) => k.split('|')[0] === key.split('|')[0]))) continue;
      const firstAxis = dims[axis]?.axes?.[0] || axis;
      if (!out.has(firstAxis) && !out.has(axis)) out.set(axis, `${dims[axis]?.label || axis}:${key}`);
    }
  }
  for (const w of m.signature?.words || []) out.set(`word:${w}`, `工艺:${w}`);
  return [...out.values()];
}

const STRENGTH = { [TIER.A]: 2, [TIER.B]: 1 };
/**
 * 一款 × 全部品牌。返回 { lang: {hit, k, best, brands}, styleRef: {hit, best, brands}, noLang, unknown, matches }。
 * lang.k = lang_k（命中几个语言层品牌，0–语言层品牌数）。unknown：核心轴打出来不到 3 个，跳过比对、标 LANG_UNKNOWN，不臆造。
 */
export function injectRow(tags = {}, layers = { lang: [], style: [] }, { minElements = MATRIX_DEFAULTS.minElements, coreAxes = ['length', 'dress_shape', 'texture', 'motif', 'sleeve_length'] } = {}) {
  const flat = flatAxes(tags);
  const unknown = coreAxes.filter((a) => flat[a]).length < Math.min(3, coreAxes.length);
  const matches = [];
  const hitsOf = (list, layer) => {
    const out = [];
    for (const b of list) {
      const m = scoreProduct(tags, b.language);
      const elements = brandElements(tags, b.language, m);
      matches.push({ brandId: b.id, layer, ...m, elements });
      if (unknown) continue;
      if (STRENGTH[m.tier] && elements.length >= minElements) out.push({ brandId: b.id, name: b.name, medianPrice: b.medianPrice ?? null, tier: m.tier, strength: STRENGTH[m.tier], score: m.score, elements });
    }
    return out.sort((a, b) => b.strength - a.strength || b.score - a.score);
  };
  const lang = hitsOf(layers.lang || [], 'lang');
  const style = hitsOf(layers.style || [], 'style');
  return {
    lang: { hit: lang.length > 0, k: lang.length, best: lang[0] || null, brands: lang.slice(0, 6) },
    styleRef: { hit: style.length > 0, best: style[0] || null, brands: style.slice(0, 6) },
    noLang: !unknown && !lang.length && !style.length,
    unknown,
    matches,
  };
}

// ---------------------------------------------------------------- 潜力款（上架时间两条路）
/** 上架时间决定要哪种证据：老款证明还在卖（持久），新款证明在起量（冲量）。 */
export function laneOf(row, p = MATRIX_DEFAULTS) {
  const strong = row.gmv >= p.potentialGmv;
  if (row.listedDays == null) return 'unknown';
  if (row.listedDays >= p.durableDays) return strong ? 'durable' : 'stale';
  const share = row.gmvTotal > 0 ? row.gmv / row.gmvTotal : 1;
  return strong && share >= p.momentumShare ? 'momentum' : 'faded';
}
/** 潜力款（03 表 T 列）：过了硬门、风格看过图、并且拿得出它那条路的证据。 */
export const isPotential = (row, p = MATRIX_DEFAULTS) => Boolean(row.inPool && row.styleJudged && (LANES[row.lane]?.potential === 'gmv' ? row.gmv >= p.potentialGmv : LANES[row.lane]?.potential));
/** 能进正式位的只有上架 ≥90 天的款；更新的（和不知道上架多久的）只进探索位。 */
export const slotOf = (row, p = MATRIX_DEFAULTS) => (row.listedDays != null && row.listedDays >= p.durableDays ? 'formal' : 'explore');

// ---------------------------------------------------------------- ⑤ 格级聚合 + ⑥ 格级判定
/** 按归属格聚合六个读数。只数过了硬门的款（分母 = 该格在池全部款）；未看图的格也聚合（看得见缺口），但不判。 */
export function cellReadings(rows = []) {
  const cells = new Map();
  for (const r of rows) {
    if (!r.inPool) continue;
    if (!cells.has(r.cell3)) cells.set(r.cell3, { cell: r.cell3, crowd: r.crowd, scene: r.scene, style: r.style, judged: r.style !== UNJUDGED, G: 0, H: 0, I: 0, J: 0, K: 0, jLang: 0, N: 0, low: 0, styleRef: 0, lanes: {}, prices: [] });
    const c = cells.get(r.cell3);
    c.G += 1; c.I += r.gmv; c.J = Math.max(c.J, r.gmv); c.prices.push(r.price);
    if (r.langK >= 1) { c.H += 1; c.K += r.gmv; c.jLang = Math.max(c.jLang, r.gmv); }
    if (r.potential) c.N += 1;
    if (r.low) c.low += 1;
    if (r.styleRef?.hit) c.styleRef += 1;
    c.lanes[r.lane] = (c.lanes[r.lane] || 0) + 1;
  }
  return [...cells.values()].map(({ prices, ...c }) => ({ ...c, I: Math.round(c.I), K: Math.round(c.K), L: c.G ? Math.round(c.I / c.G) : 0, M: c.I ? round(c.J / c.I) : 0, priceMedian: median(prices) }));
}

/** 六条。t 可以换阈值（±20% 体检）。c5Literal = v1.2 原式 (K−J)/(H−1)（J 是全格最高单款），只留作对照。 */
export function judgeCell(c, t = MATRIX_DEFAULTS) {
  const L = c.G ? c.I / c.G : 0;
  const langAvg = c.H ? c.K / c.H : 0;
  const langAvgNoTop = c.H > 1 ? (c.K - c.jLang) / (c.H - 1) : 0;
  const checks = {
    C1: c.G >= t.minCount,
    C2: c.I > 0 && c.J / c.I < t.maxTopShare,
    C3: c.H >= t.minLanguage,
    C4: c.H > 0 && L > 0 && langAvg >= L * t.minLift,
    C5: c.H > 1 && L > 0 && langAvgNoTop >= L * t.minLift,
    C6: c.N >= 1,
  };
  const failed = Object.keys(checks).filter((k) => !checks[k]);
  return {
    checks, failed, opportunity: !failed.length, watch: failed.length === 1,
    lift: L ? round(langAvg / L) : 0, liftNoTop: L ? round(langAvgNoTop / L) : 0,
    c5Literal: c.H > 1 && L > 0 && (c.K - c.J) / (c.H - 1) >= L * t.minLift,
  };
}

/** 判全部风格已看图的格 + 阈值放宽/收紧 20% 再判一遍（只做体检，结论对阈值敏感就提示别当定论）。 */
export function judgeCells(cells = [], p = MATRIX_DEFAULTS) {
  const judged = cells.filter((c) => c.judged);
  for (const c of judged) Object.assign(c, judgeCell(c, p));
  const opts = (f) => ({ minCount: Math.max(1, Math.round(p.minCount * f)), maxTopShare: Math.min(1, p.maxTopShare / f), minLanguage: Math.max(1, Math.round(p.minLanguage * f)), minLift: p.minLift * f });
  const count = (f) => judged.filter((c) => judgeCell(c, opts(f)).opportunity).length;
  const base = judged.filter((c) => c.opportunity).length;
  const loose = count(1 - p.sensitivity);
  const strict = count(1 + p.sensitivity);
  const stable = base > 0 && strict > 0 && loose <= base * 2 && base <= strict * 2;
  const passed = Object.fromEntries(Object.keys(CHECKS).map((k) => [k, judged.filter((c) => c.checks[k]).length]));
  return {
    opportunities: judged.filter((c) => c.opportunity).map((c) => c.cell),
    watch: judged.filter((c) => c.watch).map((c) => c.cell),
    passed, judged: judged.length,
    c5LiteralDiffers: judged.filter((c) => c.checks.C5 !== c.c5Literal).map((c) => c.cell),
    sensitivity: { base, loose, strict, stable, note: stable ? `阈值放宽/收紧 ${Math.round(p.sensitivity * 100)}%：${loose} / ${strict} 个，变化在 2 倍以内` : base === 0 ? '一个机会格都没有：带语言的款太少、格太稀，或风格大多没看图——先看语言和看图打标' : `阈值放宽/收紧 ${Math.round(p.sensitivity * 100)}%：${loose} / ${strict} 个，结论对阈值敏感，别当定论` },
  };
}

// ---------------------------------------------------------------- ⑦ 格内择优
const pickKey = (r) => [r.potential ? 1 : 0, r.langK || 0, r.gmv || 0];
const sameKey = (a, b) => pickKey(a).every((v, i) => v === pickKey(b)[i]);
const byPick = (a, b) => (b.potential ? 1 : 0) - (a.potential ? 1 : 0) || (b.langK || 0) - (a.langK || 0) || (b.gmv || 0) - (a.gmv || 0) || String(a.id).localeCompare(String(b.id));

/**
 * 只在机会格里排：潜力款优先 → lang_k 降序 → 成交降序 → 同分看这家店在本格已取几款（少的先）。
 * 取 min(pickMax, ⌊G × pickShare⌋)、不足 pickMin 取 pickMin；同店在本格最多 cellShopCap 款，第 3 款跳过顺延。
 * 每行写 pickRank（格内排序位）和 pick：入选 / 备选（没取到但是潜力款，配额可以拿来补）/ 淘汰。
 */
export function pickInCells(rows = [], cells = [], p = MATRIX_DEFAULTS) {
  const opp = new Set(cells.filter((c) => c.opportunity).map((c) => c.cell));
  const byCell = group(rows.filter((r) => r.inPool && opp.has(r.cell3)), (r) => r.cell3);
  const cellBy = new Map(cells.map((c) => [c.cell, c]));
  for (const [cell, list] of byCell) {
    const take = Math.min(list.length, Math.max(p.pickMin, Math.min(p.pickMax, Math.floor(list.length * p.pickShare))));
    const remaining = [...list].sort(byPick);
    const shops = new Map();
    let taken = 0;
    let rank = 0;
    while (remaining.length) {
      const head = remaining[0];
      let i = 0;
      for (let j = 1; j < remaining.length && sameKey(remaining[j], head); j += 1) if ((shops.get(shopKey(remaining[j])) || 0) < (shops.get(shopKey(remaining[i])) || 0)) i = j;
      const r = remaining.splice(i, 1)[0];
      r.pickRank = ++rank;
      const n = shops.get(shopKey(r)) || 0;
      if (taken < take && n < p.cellShopCap) { r.pick = '入选'; taken += 1; shops.set(shopKey(r), n + 1); r.pickNote = `格内第 ${rank} 名`; }
      else { r.pick = r.potential ? '备选' : '淘汰'; r.pickNote = taken >= take ? `格内第 ${rank} 名，名额 ${take} 款已满` : `同店在本格已取 ${p.cellShopCap} 款`; }
    }
    Object.assign(cellBy.get(cell), { take, picked: taken });
  }
  return rows;
}

// ---------------------------------------------------------------- ⑧ 配额
const hashNum = (s) => parseInt(createHash('sha1').update(s).digest('hex').slice(0, 8), 16);

/**
 * 把格内入选的款摊到方向、元素、店铺上，出约 listTarget 款（配额只砍不补，入选不够 listTarget 名单就短）：
 *  - 方向 = 风格（S1–S8），按入选款数 → 带语言款数 → 成交排，最多 maxDirections 个；一个方向最后不足 minPerDirection 款就整体放弃，名额让给下一个方向；
 *  - 正式位 = listTarget × (1 − exploreShare)：只收格内入选、上架 ≥90 天的款，先保证每个方向 minPerDirection 款，再按 潜力 → lang_k → 成交 补；
 *  - 探索位 = listTarget × exploreShare：收 90 天内上架（或不知道上架时间）、拿得出起量证据的新品；格内已入选的先进，剩下的名额抽签
 *    （固定种子，同一份数据每次抽到的一样）——“不按历史成交排”只用在没赢过格内排名的新品上；
 *    探索位抽不满就让给正式位的下一名；正式位不够不拿新品硬补——没有持久性证据的款最多占四分之一；
 *  - 同店 ≤ shopCap、同元素（印花 × 版型）≤ sameElementCap，整张名单一起数。
 * 每行写 quota：正式 / 探索 / 落选，quotaNote 写原因。返回 { directions, formal, explore, target }。
 */
export function allocateQuota(rows = [], p = MATRIX_DEFAULTS, seed = '') {
  const inOpp = rows.filter((r) => r.pick);
  // 配额只砍不补：正式位只从格内入选里取（备选留给人看，不拿来把名单凑满）
  const ordered = inOpp.filter((r) => r.pick === '入选').sort(byPick);
  const E = Math.round(p.listTarget * p.exploreShare);
  const F = p.listTarget - E;
  const dirStats = [...group(inOpp, (r) => r.style)].map(([code, list]) => ({
    code, name: styleName(code), picked: list.filter((r) => r.pick === '入选').length, lang: list.filter((r) => r.langK >= 1).length,
    gmv: list.reduce((a, r) => a + r.gmv, 0), available: list.filter((r) => (slotOf(r, p) === 'explore' ? r.potential : r.pick === '入选')).length,
  })).sort((a, b) => b.picked - a.picked || b.lang - a.lang || b.gmv - a.gmv);
  // 探索位只收拿得出起量证据的新品（冲量新品 / 不知道上架时间但近 30 天够线）：格内已经入选的先（它在格里赢过了，不该输给抽签），其余抽签。
  // 没起量、已回落的新品有数据、数据说它不行，不进探索位
  const tier = (r) => (r.pick === '入选' ? 0 : 1);
  const exploreAll = inOpp.filter((r) => slotOf(r, p) === 'explore' && r.potential)
    .map((r) => ({ r, k: hashNum(`${seed}|${r.id}`) }))
    .sort((a, b) => tier(a.r) - tier(b.r) || (tier(a.r) === 0 ? byPick(a.r, b.r) : a.k - b.k)).map((x) => x.r);

  const fill = (enabled) => {
    const on = new Set(enabled.map((d) => d.code));
    const chosen = new Map();
    const shops = new Map();
    const elems = new Map();
    const perDir = new Map();
    const blocked = (r) => ((shops.get(shopKey(r)) || 0) >= p.shopCap ? `同店已有 ${p.shopCap} 款进名单` : r.element && (elems.get(r.element) || 0) >= p.sameElementCap ? `同元素「${r.element}」已有 ${p.sameElementCap} 款` : '');
    const take = (r, slot) => { chosen.set(r.id, slot); shops.set(shopKey(r), (shops.get(shopKey(r)) || 0) + 1); if (r.element) elems.set(r.element, (elems.get(r.element) || 0) + 1); perDir.set(r.style, (perDir.get(r.style) || 0) + 1); };
    const formal = ordered.filter((r) => on.has(r.style) && slotOf(r, p) === 'formal');
    const count = (slot) => [...chosen.values()].filter((s) => s === slot).length;
    // 先保证每个方向的底数，再按全局顺序补满正式位
    for (const d of enabled) for (const r of formal) { if (count('正式') >= F || (perDir.get(d.code) || 0) >= p.minPerDirection) break; if (r.style === d.code && !chosen.has(r.id) && !blocked(r)) take(r, '正式'); }
    for (const r of formal) { if (count('正式') >= F) break; if (!chosen.has(r.id) && !blocked(r)) take(r, '正式'); }
    for (const r of exploreAll) { if (count('探索') >= E) break; if (on.has(r.style) && !chosen.has(r.id) && !blocked(r)) take(r, '探索'); }
    for (const r of formal) { if (chosen.size >= p.listTarget) break; if (!chosen.has(r.id) && !blocked(r)) take(r, '正式'); }
    return { chosen, perDir, blocked };
  };

  const disabled = new Set();
  let enabled = [];
  let result;
  for (let i = 0; i <= dirStats.length; i += 1) {
    enabled = dirStats.filter((d) => !disabled.has(d.code) && d.available >= p.minPerDirection).slice(0, p.maxDirections);
    result = fill(enabled);
    const short = enabled.filter((d) => (result.perDir.get(d.code) || 0) < p.minPerDirection);
    if (!short.length) break;
    for (const d of short) disabled.add(d.code);
  }
  const on = new Set(enabled.map((d) => d.code));
  // 落选原因：按最后一次的名单重放一遍计数
  const shops = new Map();
  const elems = new Map();
  for (const r of rows.filter((x) => result.chosen.has(x.id))) { shops.set(shopKey(r), (shops.get(shopKey(r)) || 0) + 1); if (r.element) elems.set(r.element, (elems.get(r.element) || 0) + 1); }
  for (const r of inOpp) {
    const slot = result.chosen.get(r.id);
    if (slot) { r.quota = slot; r.quotaNote = slot === '探索' ? `探索位（${LANES[r.lane]?.name || r.lane}，持久性留给首测 30 天验证）` : `正式位（${LANES[r.lane]?.name || r.lane}）`; continue; }
    r.quota = '落选';
    r.quotaNote = slotOf(r, p) === 'explore' && !r.potential ? `90 天内上架、没拿出起量证据（${LANES[r.lane]?.name || r.lane}），不进探索位`
      : !on.has(r.style) ? (disabled.has(r.style) ? `方向 ${r.style} 凑不满 ${p.minPerDirection} 款，整体放弃` : `方向 ${r.style} 不在前 ${p.maxDirections} 个`)
      : (shops.get(shopKey(r)) || 0) >= p.shopCap ? `同店已有 ${p.shopCap} 款进名单`
        : r.element && (elems.get(r.element) || 0) >= p.sameElementCap ? `同元素「${r.element}」已有 ${p.sameElementCap} 款`
          : slotOf(r, p) === 'explore' ? `90 天内上架只能进探索位，探索位 ${E} 个已满（抽签）` : r.pick !== '入选' ? `格内${r.pick}，不进正式位` : `正式位 ${F} 个已满`;
  }
  const directions = dirStats.map((d) => ({ ...d, enabled: on.has(d.code), dropped: disabled.has(d.code), listed: result.perDir.get(d.code) || 0 }));
  const formalN = [...result.chosen.values()].filter((s) => s === '正式').length;
  return { directions, formal: formalN, explore: result.chosen.size - formalN, target: p.listTarget, formalSlots: F, exploreSlots: E };
}

// ---------------------------------------------------------------- 零名单兜底（不改判格结果，不补满正常名单）
export function applyZeroCandidateFallback(rows, cells, p = MATRIX_DEFAULTS, { products = [], coreAxes = ['length', 'dress_shape', 'texture', 'motif', 'sleeve_length'] } = {}) {
  const normalCount = rows.filter((r) => ['正式', '探索'].includes(r.quota)).length;
  const limit = Math.min(20, Math.max(0, Math.floor(Number(p.fallbackLimit) || 0)));
  const empty = { active: false, limit, normalCount, selected: 0, eligibleCells: 0, formal: 0, explore: 0, directions: [] };
  if (normalCount || !limit) return empty;
  const metrics = (c) => {
    const L = c.G ? c.I / c.G : 0;
    const c4 = c.H && L ? c.K / c.H / L : 0;
    const c5 = c.H > 1 && L ? (c.K - c.jLang) / (c.H - 1) / L : 0;
    const gaps = [c4, c5].map((v) => Math.max(0, 1 - v / p.minLift));
    return { c4, c5, worstGap: Math.max(...gaps), totalGap: gaps[0] + gaps[1], failed: Object.keys(c.checks).filter((k) => !c.checks[k]) };
  };
  const eligible = cells.filter((c) => c.judged && ['C1', 'C2', 'C3', 'C6'].every((k) => c.checks?.[k]) && (!c.checks.C4 || !c.checks.C5))
    .map((c) => ({ c, ...metrics(c) })).sort((a, b) => a.failed.length - b.failed.length || a.worstGap - b.worstGap || a.totalGap - b.totalGap || a.c.cell.localeCompare(b.c.cell));
  const byId = new Map(products.map((v) => [v.id, v]));
  const quality = (r) => {
    const tags = byId.get(r.id)?.tags || {};
    const flat = flatAxes(tags);
    return { known: coreAxes.filter((a) => flat[a]).length, low: coreAxes.filter((a) => tags.axes?.[a] && Number(tags.axes[a].conf) < 0.6).length };
  };
  const qualityById = new Map(rows.map((r) => [r.id, quality(r)]));
  const compare = (a, b) => Number(Boolean(b.potential)) - Number(Boolean(a.potential)) || qualityById.get(b.id).known - qualityById.get(a.id).known || qualityById.get(a.id).low - qualityById.get(b.id).low || b.gmv - a.gmv || String(a.id).localeCompare(String(b.id));
  const candidates = [];
  for (const [rank, meta] of eligible.entries()) {
    const list = rows.filter((r) => r.inPool && r.styleJudged && r.cell3 === meta.c.cell).sort(compare);
    const take = Math.max(p.pickMin, Math.min(p.pickMax, Math.floor(list.length * p.pickShare)));
    const shops = new Map();
    let count = 0;
    for (const [index, row] of list.entries()) {
      if (count >= take) break;
      const shop = shopKey(row);
      if ((shops.get(shop) || 0) >= p.cellShopCap) continue;
      candidates.push({ row, meta, cellRank: rank + 1, pickRank: index + 1 });
      shops.set(shop, (shops.get(shop) || 0) + 1); count += 1;
    }
  }
  candidates.sort((a, b) => a.cellRank - b.cellRank || compare(a.row, b.row));
  const styles = [...new Set(candidates.map((x) => x.row.style))].map((code) => ({ code, name: styleName(code), best: Math.min(...candidates.filter((x) => x.row.style === code).map((x) => x.cellRank)), available: candidates.filter((x) => x.row.style === code && (slotOf(x.row, p) === 'formal' || x.row.potential)).length }))
    .sort((a, b) => a.best - b.best || a.code.localeCompare(b.code));
  const exploreSlots = Math.round(limit * p.exploreShare), formalSlots = limit - exploreSlots;
  const fill = (enabled) => {
    const on = new Set(enabled.map((d) => d.code)), chosen = [], shops = new Map(), elements = new Map();
    const take = (x, slot) => {
      const r = x.row, shop = shopKey(r);
      if (!on.has(r.style) || chosen.some((v) => v.row.id === r.id) || (shops.get(shop) || 0) >= p.shopCap || (r.element && (elements.get(r.element) || 0) >= p.sameElementCap)) return;
      chosen.push({ ...x, slot }); shops.set(shop, (shops.get(shop) || 0) + 1);
      if (r.element) elements.set(r.element, (elements.get(r.element) || 0) + 1);
    };
    const formal = candidates.filter((x) => slotOf(x.row, p) === 'formal');
    const explore = candidates.filter((x) => slotOf(x.row, p) === 'explore' && x.row.potential);
    const count = (slot) => chosen.filter((x) => x.slot === slot).length;
    for (const d of enabled) for (const x of formal) {
      if (count('正式') >= formalSlots || chosen.filter((v) => v.row.style === d.code).length >= p.minPerDirection) break;
      if (x.row.style === d.code) take(x, '正式');
    }
    for (const x of formal) { if (count('正式') >= formalSlots) break; take(x, '正式'); }
    for (const x of explore) { if (count('探索') >= exploreSlots) break; take(x, '探索'); }
    for (const x of formal) { if (chosen.length >= limit) break; take(x, '正式'); }
    return chosen;
  };
  const disabled = new Set();
  let enabled = [], chosen = [];
  for (let i = 0; i <= styles.length; i += 1) {
    enabled = styles.filter((d) => !disabled.has(d.code) && d.available >= p.minPerDirection).slice(0, p.maxDirections);
    chosen = fill(enabled);
    const short = enabled.filter((d) => chosen.filter((x) => x.row.style === d.code).length < p.minPerDirection);
    if (!short.length) break;
    short.forEach((d) => disabled.add(d.code));
  }
  chosen.sort((a, b) => a.cellRank - b.cellRank || compare(a.row, b.row));
  for (const [index, x] of chosen.entries()) {
    x.row.fallback = { rank: index + 1, cellRank: x.cellRank, failed: x.meta.failed, c4: x.meta.c4, c5: x.meta.c5, requiredLift: p.minLift, worstGap: x.meta.worstGap, limit };
    x.row.quota = x.slot;
    x.row.quotaNote = '兜底验证款，不代表 C4/C5 达标';
    x.row.pickRank = x.pickRank;
    x.row.pickNote = `兜底验证第 ${index + 1} 款，格内第 ${x.pickRank} 名`;
  }
  return { ...empty, active: true, selected: chosen.length, eligibleCells: eligible.length, formal: chosen.filter((x) => x.slot === '正式').length, explore: chosen.filter((x) => x.slot === '探索').length,
    directions: enabled.map((d) => ({ ...d, enabled: true, listed: chosen.filter((x) => x.row.style === d.code).length })) };
}

// ---------------------------------------------------------------- T9 格 × 品牌
/** T9：格 × 品牌。每格每品牌命中多少款（语言层、款式层分开）、分数中位、代表款（成交最高的 3 款）。另附品牌侧：每个品牌自己的款按同一判定器落到 S1–S8 的分布。 */
export function buildT9(rows = [], layers = { lang: [], style: [] }, brandSide = {}) {
  const cells = {};
  for (const r of rows) {
    if (!r.inPool) continue;
    for (const [layer, hits] of [['lang', r.lang?.brands || []], ['style', r.styleRef?.brands || []]]) {
      for (const hb of hits) {
        const c = (cells[r.cell3] ||= {});
        const e = (c[hb.brandId] ||= { n: 0, layer, scores: [], reps: [] });
        e.n += 1; e.scores.push(hb.score); e.reps.push([r.id, r.gmv]);
      }
    }
  }
  for (const c of Object.values(cells)) for (const e of Object.values(c)) {
    e.scoreMedian = median(e.scores); delete e.scores;
    e.reps = e.reps.sort((a, b) => b[1] - a[1]).slice(0, 3).map(([id]) => id);
  }
  const brands = [...layers.lang.map((b) => ({ id: b.id, name: b.name, medianPrice: b.medianPrice ?? null, layer: 'lang' })), ...layers.style.map((b) => ({ id: b.id, name: b.name, medianPrice: b.medianPrice ?? null, layer: 'style' }))];
  return { brands, cells, brandSide, total: brands.length * CROWDS.length * SCENES.length * STYLES.length, nonEmpty: Object.values(cells).reduce((a, c) => a + Object.keys(c).length, 0) };
}

/** 投影：人群 × 场景（33 大格，格里按风格分块）和 风格 × 场景（88 格）。只用来看分布，不判机会格。 */
function projections(rows = []) {
  const proj = new Map();
  const styleScene = new Map();
  const add = (map, key, r, init) => {
    if (!map.has(key)) map.set(key, { ...init, n: 0, gmv: 0, lang: 0, prices: [] });
    const c = map.get(key);
    c.n += 1; c.gmv += r.gmv; c.prices.push(r.price);
    if (r.langK >= 1) c.lang += 1;
    return c;
  };
  for (const r of rows.filter((x) => x.inPool)) {
    const c2 = add(proj, r.cell2, r, { cell: r.cell2, crowd: r.crowd, scene: r.scene, styles: {}, styleLang: {} });
    c2.styles[r.style] = (c2.styles[r.style] || 0) + 1;
    if (r.langK >= 1) c2.styleLang[r.style] = (c2.styleLang[r.style] || 0) + 1;
    add(styleScene, `${r.style}|${r.scene}`, r, { cell: `${r.style}|${r.scene}`, style: r.style, scene: r.scene });
  }
  const finish = ({ prices, ...c }) => ({ ...c, gmv: Math.round(c.gmv), priceMedian: median(prices) });
  return { proj: [...proj.values()].map(finish), styleScene: [...styleScene.values()].map(finish) };
}

// ---------------------------------------------------------------- 串起来
/**
 * 跑 ①–⑧。products：项目里的款（已归格：带 grid，带 tags，可带 reviewStats.skuSizes）；brands：全部品牌（带 language、medianPrice、status）；
 * brandProducts：{brandId: [{title, tags}]}（品牌侧落格用，可省）；inject 可以换掉品牌判定（回测用人工看图的判定）。
 * 返回 { rows, dropped, dupGroups, ledger, layers, cells, proj, styleScene, t9, judge, quota, gates, summary, version, params, matches }。
 */
export function buildMatrix({ products = [], brands = [], brandProducts = {}, params = {}, now = Date.now(), coreAxes, styleOf, inject } = {}) {
  const p = { ...MATRIX_DEFAULTS, ...params };
  const byId = new Map(products.map((x) => [x.id, x]));
  // ① 清洁
  const clean = cleanProducts(products);
  // ② 硬门 + ③ 落格（被门挡掉的款也记下它本来会落在哪一格，落地图上看得见“这一格被门砍了几款”，但不进分母）
  const rows = clean.kept.map((prod) => {
    const g = gmv30(prod);
    const flat = flatAxes(prod.tags || {});
    const gate = hardGate(prod, p);
    const row = {
      id: prod.id, title: prod.title, shop: prod.shop || '', price: Number(prod.price) || 0,
      gmv: g.value, gmvBasis: g.basis, gmvTotal: Number(prod.gmv_total) || 0, listedDays: daysSince(prod.listed_at, now),
      flags: clean.flags.get(prod.id) || [], relatedShops: prod.relatedShops || [],
      element: flat.motif ? `${flat.motif}·${flat.dress_shape || '版型未知'}` : '',
      gate, inPool: gate.passed,
      ...placeRow(prod.grid || {}),
    };
    row.lane = laneOf(row, p);
    return row;
  });
  const pool = rows.filter((r) => r.inPool);
  // ④ 语言对照
  const layers = brandLayers(brands, p);
  const matches = [];
  for (const r of pool) {
    const prod = byId.get(r.id);
    const inj = inject ? inject(prod, layers) : injectRow(prod?.tags || {}, layers, { minElements: p.minElements, ...(coreAxes ? { coreAxes } : {}) });
    r.lang = inj.lang; r.styleRef = inj.styleRef; r.noLang = inj.noLang; r.unknown = inj.unknown;
    r.langK = inj.lang?.k ?? (inj.lang?.brands || []).length;
    for (const m of inj.matches || []) matches.push({ productId: r.id, ...m });
  }
  for (const r of pool) r.potential = isPotential(r, p);
  // 品牌侧：每个品牌自己的款按同一判定器落到 S1–S8（只算看过图的）
  const brandSide = {};
  if (styleOf) {
    for (const b of [...layers.lang, ...layers.style]) {
      const dist = Object.fromEntries(STYLES.map((s) => [s.code, 0]));
      let judged = 0;
      const list = brandProducts[b.id] || [];
      for (const bp of list) { const s = styleOf(bp); if (s) { dist[s] = (dist[s] || 0) + 1; judged += 1; } }
      brandSide[b.id] = { ...dist, judged, total: list.length };
    }
  }
  // ⑤ 聚合 + ⑥ 判格
  const cells = cellReadings(rows);
  const judge = judgeCells(cells, p);
  // ⑦ 格内择优
  pickInCells(rows, cells, p);
  // ⑧ 配额（抽签种子 = 这批款和参数，换数据才换签）
  const seed = createHash('sha1').update(JSON.stringify({ ids: pool.map((r) => r.id).sort(), p })).digest('hex').slice(0, 12);
  const quota = allocateQuota(rows, p, seed);
  const fallback = applyZeroCandidateFallback(rows, cells, p, { products, coreAxes });
  // 每行一个状态
  const cellBy = new Map(cells.map((c) => [c.cell, c]));
  for (const r of rows) {
    const c = cellBy.get(r.cell3);
    if (!r.inPool) { r.status = 'cut'; r.reason = r.gate.cut.join('；'); }
    else if (!r.styleJudged) { r.status = 'unjudged'; r.reason = `风格${UNJUDGED}，不进 264 格（猜是 ${r.styleGuess}）：跑看图打标后重建矩阵`; }
    else if (r.fallback) { r.status = 'candidate'; r.reason = `兜底验证款 #${r.fallback.rank}：原规则零候选，所在格未过 ${r.fallback.failed.join('/')}（C4 ${r.fallback.c4.toFixed(2)}倍、C5 ${r.fallback.c5.toFixed(2)}倍，要求 ${p.minLift}倍）；仅放行进入第4步，后续检查照常`; }
    else if (!c?.opportunity) { r.status = 'idle'; r.reason = `所在格不是机会格（没过 ${(c?.failed || []).map((k) => `${k} ${CHECKS[k].name}`).join('、')}）：款留在库里，下季够条件不用重新落格`; }
    else if (r.quota === '正式' || r.quota === '探索') { r.status = 'candidate'; r.reason = `${r.quota === '探索' ? '探索位' : '正式位'} · ${LANES[r.lane].name} · lang_k ${r.langK} · ${r.pickNote}`; }
    else if (r.pick === '备选') { r.status = 'reserve'; r.reason = `格内备选（${r.pickNote}，是潜力款）：留给人看，可以在第 1 轮人工放行${slotOf(r, p) === 'explore' ? `；探索位没抽到：${r.quotaNote}` : ''}`; }
    else if (r.pick === '淘汰') { r.status = 'out'; r.reason = `格内择优没取到（${r.pickNote}${r.potential ? '' : '，不是潜力款'}）${slotOf(r, p) === 'explore' ? `；探索位也没抽到：${r.quotaNote}` : ''}`; }
    else { r.status = 'quota'; r.reason = `格内入选（${r.pickNote}），配额落选：${r.quotaNote}`; }
  }
  for (const c of cells) {
    c.candidates = rows.filter((r) => r.cell3 === c.cell && r.status === 'candidate').length;
    c.gateCut = rows.filter((r) => r.cell3 === c.cell && !r.inPool).length;
  }
  const { proj, styleScene } = projections(rows);
  const t9 = buildT9(rows, layers, brandSide);
  // 数据体检（不砍款，只提示）
  const unjudged = pool.filter((r) => !r.styleJudged).length;
  const low = pool.filter((r) => r.low).length;
  const computable = pool.filter((r) => !r.unknown).length;
  const sizeUnverified = pool.filter((r) => r.gate.sizeUnverified).length;
  const noListed = pool.filter((r) => r.listedDays == null).length;
  const gates = {
    G0: [
      { name: '风格未看图占比', value: pool.length ? unjudged / pool.length : 0, ok: !pool.length || unjudged / pool.length <= p.maxUnjudgedShare, rule: `≤ ${Math.round(p.maxUnjudgedShare * 100)}%`, detail: `过门的 ${pool.length} 款里 ${unjudged} 款没看过图，进不了 264 格：先跑看图打标` },
      { name: '低置信占比', value: pool.length ? low / pool.length : 0, ok: !pool.length || low / pool.length <= p.maxLowConfShare, rule: `≤ ${Math.round(p.maxLowConfShare * 100)}%`, detail: `${low} 款有一维置信度 < 0.6（多半是场景默认、风格没看图）` },
      { name: '尺码未核占比', value: pool.length ? sizeUnverified / pool.length : 0, ok: !pool.length || sizeUnverified / pool.length <= 0.5, rule: '≤ 50%', detail: `${sizeUnverified} 款标题没写尺码、也没采评论规格，尺码门是放行的：采详情（评论）后会核` },
      { name: '上架时间覆盖', value: pool.length ? 1 - noListed / pool.length : 1, ok: !pool.length || noListed / pool.length <= 0.05, rule: '≥ 95%', detail: noListed ? `${noListed} 款没有上架时间，分不出持久款还是新品，按新品对待（只进探索位）` : '都有上架时间' },
    ],
    G1: [
      { name: '语言可算率', value: pool.length ? computable / pool.length : 0, ok: !pool.length || computable / pool.length >= 0.95, rule: '≥ 95%', detail: `${pool.length - computable} 款核心轴不到 3 个，没法和品牌比（LANG_UNKNOWN）` },
      { name: '计 lang_k 的品牌', value: layers.lang.length, ok: layers.lang.length > 0, rule: '至少 1 个', detail: layers.lang.map((b) => b.name).join('、') || '还没有：到步骤 1 给品牌打标、算语言' },
    ],
    G2: [
      { name: '阈值 ±20% 体检', value: judge.sensitivity.base, ok: judge.sensitivity.stable, rule: '机会格数变动 ≤2 倍且不为 0', detail: judge.sensitivity.note },
    ],
  };
  const count = (st) => rows.filter((r) => r.status === st).length;
  const doorCut = Object.fromEntries(['price', 'category', 'fit', 'size'].map((k) => [k, rows.filter((r) => !r.gate.doors[k].ok).length]));
  const laneCount = (list) => Object.fromEntries(Object.keys(LANES).map((k) => [k, list.filter((r) => r.lane === k).length]));
  const cands = rows.filter((r) => r.status === 'candidate');
  const summary = {
    total: products.length, cleaned: clean.kept.length, dropped: clean.dropped.length,
    gateCut: count('cut'), doorCut, pool: pool.length, sizeUnverified,
    unjudged, placed: pool.length - unjudged, low, lang: pool.filter((r) => r.langK >= 1).length, langKMax: Math.max(0, ...pool.map((r) => r.langK || 0)), unknown: pool.length - computable,
    potential: pool.filter((r) => r.potential).length, lanes: laneCount(pool),
    occupied: cells.filter((c) => c.judged).length, cells3: CROWDS.length * SCENES.length * STYLES.length,
    opportunities: judge.opportunities.length, watch: judge.watch.length, checksPassed: judge.passed,
    oppRows: rows.filter((r) => r.pick).length, picked: rows.filter((r) => r.pick === '入选').length, reserve: rows.filter((r) => r.pick === '备选').length,
    candidates: cands.length, normalCandidates: fallback.normalCount, fallbackCandidates: fallback.selected,
    formal: quota.formal, explore: quota.explore, fallbackFormal: fallback.formal, fallbackExplore: fallback.explore,
    listTarget: p.listTarget, candidateLanes: laneCount(cands),
    directions: (fallback.active ? fallback.directions : quota.directions).filter((d) => d.enabled).map((d) => `${d.code} ${d.name}`),
    quotaOut: count('quota'), idle: count('idle'), out: count('out'), reserveLeft: count('reserve'),
    gmvBasis: [...new Set(rows.map((r) => r.gmvBasis))],
  };
  const version = createHash('sha1').update(JSON.stringify({ p, rows: rows.map((r) => [r.id, r.cell3, r.gmv, r.langK || 0, r.lane, r.status]), brands: t9.brands.map((b) => b.id) })).digest('hex').slice(0, 10);
  return { rows, dropped: clean.dropped, dupGroups: clean.dupGroups, ledger: clean.ledger, layers, cells, proj, styleScene, t9, judge, quota, gates, summary, fallback, version, params: p, matches };
}
