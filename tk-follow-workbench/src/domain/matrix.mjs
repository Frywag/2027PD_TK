// 矩阵式选品（选品流水线 v5，N04–N10）：先全量落格、再注入品牌语言、建三张表，最后才在表上切门槛、读机会格、出候选。
// 和旧漏斗（funnel.mjs，每个品牌串行 8 轮、切掉就回不来）的区别：
//  - 选择被推到最后：N04 清洁只判“这行数据可不可信”，N05–N07 只建表和标注，不淘汰；
//  - 格子的分母是全量：机会格六条用格里全部款算，不是候选款；
//  - 品牌语言分两层存：中高价品牌（≥$150）= 语言层，算“带语言”；较低价品牌 = 款式层（style_ref），只作款式参考、不进溢价；
//  - 候选靠四个读数信号（强信号 / 趋势 / 款式参考 / 人群缺口），一款可以同时命中几个，不排他，没有补漏通道。
// 纯函数，不碰数据库；任务 matrix.build（pipeline/handlers.mjs）负责取数和落库。
import { createHash } from 'node:crypto';
import { flatAxes } from './tagging.mjs';
import { scoreProduct, TIER } from './matching.mjs';
import { opportunityCells, STYLES, SCENES, CROWDS } from './grid.mjs';

export const UNJUDGED = '未判';
export const MATRIX_DEFAULTS = {
  // N05 落格的质量门槛（G0）
  minPlacedRate: 0.98, maxUnjudgedShare: 0.15, maxLowConfShare: 0.2,
  // N06 注入：中位价 ≥ 这个数的品牌是语言层，其余是款式层；命中 = A/B 档且判别元素 ≥ minElements
  langPriceMin: 150, minElements: 3,
  // N08 硬门槛
  priceMin: 25, priceMax: 50, shopQuota: 2, creatorsMin: 3, listedDaysMin: 90, priceGap: 3, requireCrowdOrScene: true,
  vetoWords: ['bodycon', 'corset', 'shapewear', 'costume', 'cosplay', 'sheath'],
  // N09 机会格六条 + 阈值 ±20% 扫描
  minCount: 10, maxTopShare: 0.5, minLanguage: 3, minLift: 1.5, sensitivity: 0.2,
  // N10 读数信号（成交额统一折成近 30 天）
  strongGmv: 1500, trendGmv: 500, trendDays: 90, trendShare: 0.5, styleRefGmv: 1500, gapGmv: 1500, sameElementCap: 4,
};
// 和旧漏斗共用的阈值（项目设置里的漏斗阈值改了，矩阵跟着改）
const SHARED = ['priceMin', 'priceMax', 'creatorsMin', 'listedDaysMin', 'priceGap', 'vetoWords'];
export const matrixParams = (project = {}) => ({
  ...MATRIX_DEFAULTS,
  ...Object.fromEntries(SHARED.filter((k) => project.params?.funnel?.[k] != null).map((k) => [k, project.params.funnel[k]])),
  ...(project.params?.matrix || {}),
});

export const SIGNALS = {
  strong: { name: '强信号', rule: '近 30 天成交 ≥ $1,500 且带中高价品牌语言（原 A 通道）' },
  trend: { name: '趋势', rule: '90 天内上架、近 30 天成交 ≥ $500、占上架以来累计一半以上（原 C 通道）' },
  styleRef: { name: '款式参考', rule: '近 30 天成交 ≥ $1,500 且像较低价品牌的款式（原 D 通道，只作款式参考，不进溢价）' },
  gap: { name: '人群缺口', rule: '标题写了大码/孕期、场景是休闲·城市（写了日常）、近 30 天成交 ≥ $1,500（原 F 通道；没有品牌语言的进观察池）' },
};

const round = (n, d = 2) => Math.round(n * 10 ** d) / 10 ** d;
const median = (list) => { const a = list.filter((x) => Number.isFinite(x)).sort((x, y) => x - y); return a.length ? (a.length % 2 ? a[a.length >> 1] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2) : null; };
const daysSince = (iso, now) => {
  if (!iso) return null;
  const t = /^\d{9,10}$/.test(String(iso)) ? Number(iso) * 1000 : Date.parse(iso);
  return Number.isFinite(t) ? Math.floor((now - t) / 86_400_000) : null;
};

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

// ---------------------------------------------------------------- N04 清洁
const PROMO = /【[^】]*】|\[[^\]]*\]|\b(black friday|cyber monday|hot sale|new arrival|clearance)\b/gi;
export const titleKey = (title = '') => String(title).toLowerCase().replace(PROMO, ' ').replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter((w) => w.length > 1 || /\d/.test(w)).join(' ');

/**
 * 只判“这行数据可不可信”，不判好坏（N04）：
 *  ① 重复铺货：封面图字节一样，或标题去掉促销前缀后一样且价格差 ≤10% → 同款，只留成交最高的一条，其余挂“关联店”；
 *     标题一样但价格差得多 → 两条都留，标 DUP_SUSPECT 交人看；
 *  ② 没有标题 / 没有商品 ID → 非真实商品，出局；
 *  ③ 价格解析不出（空、0、非数字）→ 出局（这行不可信，不是“不值得做”）；
 *  ④ 标题、价格、销量、上架时间、达人数五个字段缺了 → 标 INCOMPLETE，照样进矩阵。
 * products 里可以带 coverHash（主机上封面图文件的 sha1）。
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
  // 并查集：同一封面 / 同一标题且价格接近 → 一组
  const parent = new Map(ok.map((p) => [p.id, p.id]));
  const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent.set(rb, ra); };
  const byHash = new Map();
  const byTitle = new Map();
  for (const p of ok) {
    if (p.coverHash) { if (!byHash.has(p.coverHash)) byHash.set(p.coverHash, []); byHash.get(p.coverHash).push(p); }
    const k = titleKey(p.title);
    if (k.split(' ').length >= 4) { if (!byTitle.has(k)) byTitle.set(k, []); byTitle.get(k).push(p); }
  }
  // 同一张封面：价格差 ≤15% 才算同款；一张图被 5 款以上共用多半是占位图，不合并，标 COVER_SHARED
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
      const close = Math.abs(a.price - b.price) / Math.max(a.price, b.price) <= 0.1;
      if (close) union(a.id, b.id);
      else { flag(a.id, 'DUP_SUSPECT'); flag(b.id, 'DUP_SUSPECT'); }
    }
  }
  const groups = new Map();
  for (const p of ok) { const r = find(p.id); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(p); }
  const kept = [];
  const dupGroups = [];
  for (const list of groups.values()) {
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
    if (!(p.sales_7d != null || p.sales_30d != null || p.sales_90d != null)) missing.push('销量');
    if (!p.listed_at) missing.push('上架时间');
    if (p.creators == null) missing.push('达人数');
    if (missing.length) flag(p.id, `INCOMPLETE:${missing.join('/')}`);
  }
  const order = new Map(products.map((p, i) => [p?.id, i]));
  kept.sort((a, b) => order.get(a.id) - order.get(b.id));
  const ledger = { total: products.length, kept: kept.length, dup: dropped.filter((d) => d.kind === 'dup').length, status: dropped.filter((d) => d.kind === 'status').length, price: dropped.filter((d) => d.kind === 'price').length, incomplete: kept.filter((p) => (flags.get(p.id) || []).some((f) => f.startsWith('INCOMPLETE'))).length, suspect: kept.filter((p) => (flags.get(p.id) || []).includes('DUP_SUSPECT')).length };
  return { kept, dropped, dupGroups, flags, ledger };
}

// ---------------------------------------------------------------- N05 全量落格
/**
 * 一款 → 三维坐标 + 逐维置信度。grid 是 assignGrid() 的结果（含人工改过的）。
 * 人群、场景都是默认值、风格又没看过图 = 三维全缺 → 无格（回池，不进矩阵）。
 */
export function placeRow(grid = {}) {
  const conf = grid.conf || { crowd: 0.7, crowdBy: '默认', scene: grid.sceneDefaulted ? 0.6 : 0.9, sceneBy: grid.sceneDefaulted ? '默认' : '标题', style: grid.styleSource === 'vision' ? 0.9 : 0.3, styleBy: grid.styleSource === 'vision' ? '看图三把尺子' : '未看图', styleJudged: grid.styleSource === 'vision' };
  const manualStyle = Boolean(grid.manual?.style);
  const judged = manualStyle || Boolean(grid.styleJudged ?? conf.styleJudged);
  const style = judged ? grid.style : UNJUDGED;
  const c = { crowd: grid.manual?.crowd ? 1 : conf.crowd, scene: grid.manual?.scene ? 1 : conf.scene, style: manualStyle ? 1 : judged ? Math.max(conf.style, 0.7) : conf.style };
  const crowdDefault = !grid.manual?.crowd && conf.crowdBy === '默认';
  const sceneDefault = !grid.manual?.scene && (conf.sceneBy === '默认' || grid.sceneDefaulted);
  const unplaced = crowdDefault && sceneDefault && !judged;
  const low = Math.min(c.crowd, c.scene, c.style) < 0.6;
  return {
    crowd: grid.crowd, scene: grid.scene, style, styleGuess: grid.style, styleJudged: judged,
    cell2: `${grid.crowd}|${grid.scene}`, cell3: `${grid.crowd}|${grid.scene}|${style}`,
    conf: c, confBy: { crowd: grid.manual?.crowd ? '人工' : conf.crowdBy, scene: grid.manual?.scene ? '人工' : conf.sceneBy, style: manualStyle ? '人工' : conf.styleBy },
    crowdDefault, sceneDefault, unplaced, low,
  };
}

// ---------------------------------------------------------------- N06 品牌注入
/** 品牌分层：项目强制纳入的（status=target）或中位价 ≥ langPriceMin → 语言层；其余 → 款式层。没有画像的不参与。 */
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
 *  品牌最常用但大盘也常见的值（收腰扩摆、中长、短袖……）不算，否则一半的款都“像”这个品牌，机会格的倍数会被稀释。
 *  只有导入的旧画像（没有 DNA/点缀分类，例如 BuddyLove 匹配表反推的）才退一步，数亲和度 ≥0.9 的维度。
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
      // 只认画像里真有这个值（或同一前缀）的维度；画像里没见过的值查表会退到最低亲和度，不算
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
 * 一款 × 全部品牌（N06）。返回 { lang: {hit, best, brands}, styleRef: {hit, best, brands}, noLang, unknown, matches }。
 * unknown：核心轴打出来不到 3 个（NO_TAG），跳过交集，标 LANG_UNKNOWN，不臆造。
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
    lang: { hit: lang.length > 0, best: lang[0] || null, brands: lang.slice(0, 6) },
    styleRef: { hit: style.length > 0, best: style[0] || null, brands: style.slice(0, 6) },
    noLang: !unknown && !lang.length && !style.length,
    unknown,
    matches,
  };
}

// ---------------------------------------------------------------- N08 硬门槛（后置，切行不切格）
const isTrend = (row, p) => row.listedDays != null && row.listedDays <= p.trendDays && row.gmv >= p.trendGmv && row.gmvTotal > 0 && row.gmv / row.gmvTotal >= p.trendShare;

/**
 * 每行记下所有没过的门槛（切掉的每一款都有原因）。同店配额放在最后：每家店在其余门槛都过了的款里留成交最高的 shopQuota 款，
 * 被配额切掉的不删，留给 N10 补收。上架 ≥90 天对“趋势”款（90 天内上架、正在起量）不适用——否则趋势信号永远命中不了。
 */
export function hardGates(rows = [], p = MATRIX_DEFAULTS, { langMedians = [] } = {}) {
  const minLangMedian = langMedians.length ? Math.min(...langMedians) : null;
  for (const r of rows) {
    const cut = [];
    if (p.priceMin && r.price < p.priceMin) cut.push(`价格 $${r.price} 低于 $${p.priceMin}`);
    if (p.priceMax && r.price > p.priceMax) cut.push(`价格 $${r.price} 高于 $${p.priceMax}`);
    const banned = (p.vetoWords || []).filter((w) => r.titleLower.includes(String(w).toLowerCase()));
    if (banned.length) cut.push(`标题含 ${banned.join('/')}（紧身/修身/戏服类）`);
    for (const reason of r.outOfScope || []) cut.push(reason);
    const flags = [];
    if (r.creators == null) flags.push('达人数缺失，没按达人门槛切');
    else if (r.creators < p.creatorsMin) cut.push(`带货达人 ${r.creators} < ${p.creatorsMin}`);
    r.trend = isTrend(r, p);
    if (r.listedDays == null) flags.push('缺上架时间');
    else if (r.listedDays < p.listedDaysMin && !r.trend) cut.push(`上架 ${r.listedDays} 天 < ${p.listedDaysMin} 天`);
    const median = r.lang?.best?.medianPrice ?? minLangMedian;
    r.priceGap = median && r.price ? round(median / r.price, 1) : null;
    if (p.priceGap && r.priceGap != null && r.priceGap < p.priceGap) cut.push(`价差 ${r.priceGap} 倍 < ${p.priceGap} 倍（参照品牌中位 $${median}）`);
    if (p.requireCrowdOrScene && r.crowdDefault && r.sceneDefault) cut.push('人群、场景都没写明，不知道卖给谁、在哪穿');
    r.gates = { cut, flags, quotaCut: false };
  }
  const byShop = new Map();
  for (const r of rows.filter((x) => !x.gates.cut.length)) {
    const k = r.shop || `#${r.id}`;
    if (!byShop.has(k)) byShop.set(k, []);
    byShop.get(k).push(r);
  }
  for (const list of byShop.values()) {
    list.sort((a, b) => b.gmv - a.gmv);
    for (const r of list.slice(p.shopQuota)) r.gates.quotaCut = true;
  }
  for (const r of rows) r.gates.passed = !r.gates.cut.length && !r.gates.quotaCut;
  return rows;
}

// ---------------------------------------------------------------- N07 三张表
/**
 * T10：每个三维格（人群|场景|风格）的读数，分母是全量落格的款。未判风格的格照样列出来（看得见缺口），但不参与机会格判定。
 * 同时出两个投影：人群 × 场景（33 格，格里按风格分块）、风格 × 场景（88 格）。
 */
export function buildT10(rows = []) {
  const t10 = new Map();
  const proj = new Map();
  const styleScene = new Map();
  const add = (map, key, r, init) => {
    if (!map.has(key)) map.set(key, { ...init, n: 0, gmv: 0, lang: 0, styleRef: 0, noLang: 0, unknown: 0, low: 0, prices: [], ids: [] });
    const c = map.get(key);
    c.n += 1; c.gmv += r.gmv; c.prices.push(r.price); c.ids.push(r.id);
    if (r.lang?.hit) c.lang += 1;
    if (r.styleRef?.hit) c.styleRef += 1;
    if (r.noLang) c.noLang += 1;
    if (r.unknown) c.unknown += 1;
    if (r.low) c.low += 1;
    return c;
  };
  for (const r of rows) {
    add(t10, r.cell3, r, { cell: r.cell3, crowd: r.crowd, scene: r.scene, style: r.style });
    const c2 = add(proj, r.cell2, r, { cell: r.cell2, crowd: r.crowd, scene: r.scene, styles: {}, styleLang: {} });
    c2.styles[r.style] = (c2.styles[r.style] || 0) + 1;
    if (r.lang?.hit) c2.styleLang[r.style] = (c2.styleLang[r.style] || 0) + 1;
    add(styleScene, `${r.style}|${r.scene}`, r, { cell: `${r.style}|${r.scene}`, style: r.style, scene: r.scene });
  }
  const finish = (c) => {
    const { prices, ...rest } = c;
    return { ...rest, gmv: Math.round(c.gmv), avgGmv: c.n ? Math.round(c.gmv / c.n) : 0, priceMedian: median(prices) };
  };
  return { t10: [...t10.values()].map(finish), proj: [...proj.values()].map(finish), styleScene: [...styleScene.values()].map(finish) };
}

/** T9：格 × 品牌。每格每品牌命中多少款（语言层、款式层分开）、分数中位、代表款（成交最高的 3 款）。另附品牌侧：每个品牌自己的款按同一判定器落到 S1–S8 的分布。 */
export function buildT9(rows = [], layers = { lang: [], style: [] }, brandSide = {}) {
  const cells = {};
  for (const r of rows) {
    for (const [layer, hits] of [['lang', r.lang?.brands || []], ['style', r.styleRef?.brands || []]]) {
      for (const h of hits) {
        const c = (cells[r.cell3] ||= {});
        const e = (c[h.brandId] ||= { n: 0, layer, scores: [], reps: [] });
        e.n += 1; e.scores.push(h.score); e.reps.push([r.id, r.gmv]);
      }
    }
  }
  for (const c of Object.values(cells)) for (const e of Object.values(c)) {
    e.scoreMedian = median(e.scores); delete e.scores;
    e.reps = e.reps.sort((a, b) => b[1] - a[1]).slice(0, 3).map(([id]) => id);
  }
  const brands = [...layers.lang.map((b) => ({ id: b.id, name: b.name, medianPrice: b.medianPrice ?? null, layer: 'lang' })), ...layers.style.map((b) => ({ id: b.id, name: b.name, medianPrice: b.medianPrice ?? null, layer: 'style' }))];
  const cellCount = Object.values(cells).reduce((a, c) => a + Object.keys(c).length, 0);
  return { brands, cells, brandSide, total: brands.length * CROWDS.length * SCENES.length * STYLES.length, nonEmpty: cellCount };
}

// ---------------------------------------------------------------- N09 机会格读数
/** 六条 + 阈值 ±20% 扫描。只判风格已判的三维格；“只差一条”的记观察格。potential = 格里有款过了硬门槛（能进候选）。 */
export function readOpportunities(rows = [], p = MATRIX_DEFAULTS) {
  const judged = rows.filter((r) => r.style !== UNJUDGED);
  const items = judged.map((r) => ({ productId: r.id, cell: r.cell3, gmv: r.gmv, hasLanguage: Boolean(r.lang?.hit), potential: Boolean(r.gates?.passed || r.gates?.quotaCut) }));
  const opts = (f) => ({ minCount: Math.max(1, Math.round(p.minCount * f)), maxTopShare: Math.min(1, p.maxTopShare / f), minLanguage: Math.max(1, Math.round(p.minLanguage * f)), minLift: p.minLift * f });
  const cells = opportunityCells(items, opts(1)).map((c) => ({ ...c, watch: !c.opportunity && c.failed.length === 1 }));
  const count = (f) => opportunityCells(items, opts(f)).filter((c) => c.opportunity).length;
  const base = cells.filter((c) => c.opportunity).length;
  const loose = count(1 - p.sensitivity);
  const strict = count(1 + p.sensitivity);
  const stable = base > 0 && strict > 0 && loose <= base * 2 && base <= strict * 2;
  return {
    cells,
    opportunities: cells.filter((c) => c.opportunity).map((c) => c.cell),
    watch: cells.filter((c) => c.watch).map((c) => c.cell),
    sensitivity: { base, loose, strict, stable, note: stable ? `阈值放宽/收紧 ${Math.round(p.sensitivity * 100)}%：${loose} / ${strict} 个，变化在 2 倍以内` : base === 0 ? '一个机会格都没有：说明带语言的款太少或格太稀，先看注入和打标' : `阈值放宽/收紧 ${Math.round(p.sensitivity * 100)}%：${loose} / ${strict} 个，结论对阈值敏感，别当定论` },
  };
}

// ---------------------------------------------------------------- N10 候选生成
/** 一行命中哪些信号（不排他）。 */
export function signalsOf(r, p = MATRIX_DEFAULTS) {
  const out = [];
  if (r.gmv >= p.strongGmv && r.lang?.hit) out.push('strong');
  if (r.trend ?? isTrend(r, p)) out.push('trend');
  if (r.gmv >= p.styleRefGmv && r.styleRef?.hit) out.push('styleRef');
  if (!r.crowdDefault && r.crowd !== '标准码' && r.scene === '休闲·城市' && !r.sceneDefault && r.gmv >= p.gapGmv) out.push('gap');
  return out;
}

/**
 * 信号叠加 → 候选；配额截掉的、落在机会格里的补收；排序 = 机会格 → 语言强度 → 信号数 → 成交；同格同元素最多 4 款，超出的进观察池。
 * 每行写 status：candidate / pool（观察池）/ cut（硬门槛）/ quota（配额截掉没补收）/ none（没信号）。
 */
export function generateCandidates(rows = [], opp = { opportunities: [], watch: [] }, p = MATRIX_DEFAULTS) {
  const oppSet = new Set(opp.opportunities);
  const watchSet = new Set(opp.watch);
  for (const r of rows) {
    r.signals = signalsOf(r, p);
    r.inOpportunity = oppSet.has(r.cell3);
    r.inWatch = watchSet.has(r.cell3);
    r.recalled = false;
    const real = r.signals.filter((s) => s !== 'gap' || r.lang?.hit);
    if (r.gates.cut.length) { r.status = 'cut'; r.reason = r.gates.cut.join('；'); continue; }
    if (!r.signals.length) { r.status = 'none'; r.reason = '四个信号都没命中'; continue; }
    if (r.gates.quotaCut) {
      if (r.inOpportunity && real.length) { r.recalled = true; } else { r.status = 'quota'; r.reason = `同店最多 ${p.shopQuota} 款，被同店成交更高的款占了名额${r.inOpportunity ? '' : '（不在机会格，不补收）'}`; continue; }
    }
    if (!real.length) { r.status = 'pool'; r.reason = '人群缺口款，但没有品牌语言：进观察池'; continue; }
    r.status = 'candidate';
    r.reason = `${r.signals.map((s) => SIGNALS[s].name).join(' + ')}${r.recalled ? '（同店配额截掉后，机会格补收）' : ''}`;
  }
  const cands = rows.filter((r) => r.status === 'candidate').sort((a, b) => Number(b.inOpportunity) - Number(a.inOpportunity) || (b.lang?.best?.strength || 0) - (a.lang?.best?.strength || 0) || b.signals.length - a.signals.length || Number(a.low) - Number(b.low) || b.gmv - a.gmv);
  const perElement = new Map();
  let order = 0;
  for (const r of cands) {
    const key = `${r.cell3}|${r.element || '-'}`;
    const n = (perElement.get(key) || 0) + 1;
    perElement.set(key, n);
    if (n > p.sameElementCap) { r.status = 'pool'; r.reason = `同格同元素（${r.element || '同款式'}）已有 ${p.sameElementCap} 款排在前面：进观察池`; continue; }
    order += 1;
    r.order = order;
    r.tier = r.inOpportunity ? 1 : (r.inWatch || r.signals.length >= 2) ? 2 : 3;
  }
  return rows;
}

// ---------------------------------------------------------------- 串起来
/**
 * 跑 N04–N10。products：项目里的款（已归格：带 grid，带 tags）；brands：全部品牌（带 language、medianPrice、status）；
 * brandProducts：{brandId: [{title, tags}]}（品牌侧落格用，可省）。返回 { rows, dropped, ledger, layers, t10, t9, opp, gates, summary, version }。
 */
export function buildMatrix({ products = [], brands = [], brandProducts = {}, params = {}, now = Date.now(), coreAxes, styleOf, inject } = {}) {
  const p = { ...MATRIX_DEFAULTS, ...params };
  const byId = new Map(products.map((x) => [x.id, x]));
  // N04
  const clean = cleanProducts(products);
  // N05
  const placed = [];
  const unplaced = [];
  for (const prod of clean.kept) {
    const pos = placeRow(prod.grid || {});
    const g = gmv30(prod);
    const flat = flatAxes(prod.tags || {});
    const row = {
      id: prod.id, title: prod.title, titleLower: String(prod.title || '').toLowerCase(), shop: prod.shop || '', price: Number(prod.price) || 0,
      gmv: g.value, gmvBasis: g.basis, gmvTotal: Number(prod.gmv_total) || 0, creators: prod.creators == null ? null : Number(prod.creators),
      listedDays: daysSince(prod.listed_at, now), outOfScope: prod.grid?.outOfScope || [], flags: clean.flags.get(prod.id) || [],
      relatedShops: prod.relatedShops || [], element: flat.motif && flat.motif !== '纯色' ? flat.motif : flat.texture || flat.motif || '',
      ...pos,
    };
    (pos.unplaced ? unplaced : placed).push(row);
  }
  // N06
  const layers = brandLayers(brands, p);
  const matches = [];
  for (const r of placed) {
    const prod = byId.get(r.id);
    // inject 可以换掉（回测时用人工看图的品牌判定代替自动打分）
    const inj = inject ? inject(prod, layers) : injectRow(prod?.tags || {}, layers, { minElements: p.minElements, ...(coreAxes ? { coreAxes } : {}) });
    r.lang = inj.lang; r.styleRef = inj.styleRef; r.noLang = inj.noLang; r.unknown = inj.unknown;
    for (const m of inj.matches) matches.push({ productId: r.id, ...m });
  }
  // N02.5 品牌侧：每个品牌自己的款按同一判定器落到 S1–S8（只算看过图的）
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
  // N08（先算门槛，N09 的条件 6 要知道格里有没有能进候选的款）
  hardGates(placed, p, { langMedians: layers.lang.map((b) => Number(b.medianPrice)).filter((x) => x > 0) });
  // N07
  const { t10, proj, styleScene } = buildT10(placed);
  const t9 = buildT9(placed, layers, brandSide);
  // N09
  const opp = readOpportunities(placed, p);
  const oppBy = new Map(opp.cells.map((c) => [c.cell, c]));
  for (const c of t10) { const o = oppBy.get(c.cell); if (o) Object.assign(c, { lift: o.lift, liftNoTop: o.liftNoTop, topShare: o.topShare, checks: o.checks, failed: o.failed, opportunity: o.opportunity, watch: o.watch, potential: o.potential }); }
  // N10
  generateCandidates(placed, opp, p);
  for (const c of t10) c.candidates = placed.filter((r) => r.cell3 === c.cell && r.status === 'candidate').length;
  // 质量门槛（G0 骨架 / G1 语言 / G2 读数）
  const total = clean.kept.length;
  const unjudged = placed.filter((r) => r.style === UNJUDGED).length;
  const low = placed.filter((r) => r.low).length;
  const computable = placed.filter((r) => !r.unknown).length;
  const gates = {
    G0: [
      { name: '落格率', value: total ? placed.length / total : 0, ok: !total || placed.length / total >= p.minPlacedRate, rule: `≥ ${Math.round(p.minPlacedRate * 100)}%`, detail: `${placed.length}/${total} 款落格，${unplaced.length} 款三维全缺回池` },
      { name: '风格未判占比', value: placed.length ? unjudged / placed.length : 0, ok: !placed.length || unjudged / placed.length <= p.maxUnjudgedShare, rule: `≤ ${Math.round(p.maxUnjudgedShare * 100)}%`, detail: `${unjudged} 款没看过图，风格未判：先跑看图打标` },
      { name: '低置信占比', value: placed.length ? low / placed.length : 0, ok: !placed.length || low / placed.length <= p.maxLowConfShare, rule: `≤ ${Math.round(p.maxLowConfShare * 100)}%，超过就先补打标`, detail: `${low} 款有一维置信度 < 0.6` },
    ],
    G1: [
      { name: '注入可算率', value: placed.length ? computable / placed.length : 0, ok: !placed.length || computable / placed.length >= 0.95, rule: '≥ 95%', detail: `${placed.length - computable} 款核心轴不到 3 个（LANG_UNKNOWN）` },
      { name: '语言层品牌', value: layers.lang.length, ok: layers.lang.length > 0, rule: '至少 1 个有设计语言', detail: layers.lang.map((b) => b.name).join('、') || '还没有：到步骤 1 给品牌打标、算语言' },
    ],
    G2: [
      { name: '阈值 ±20% 扫描', value: opp.sensitivity.base, ok: opp.sensitivity.stable, rule: '机会格数变动 ≤2 倍且不为 0', detail: opp.sensitivity.note },
    ],
  };
  const count = (st) => placed.filter((r) => r.status === st).length;
  const signalCounts = Object.fromEntries(Object.keys(SIGNALS).map((k) => [k, placed.filter((r) => r.signals.includes(k)).length]));
  const summary = {
    total: products.length, cleaned: total, dropped: clean.dropped.length, placed: placed.length, unplaced: unplaced.length,
    unjudged, low, lang: placed.filter((r) => r.lang?.hit).length, styleRef: placed.filter((r) => r.styleRef?.hit).length, noLang: placed.filter((r) => r.noLang).length, unknown: placed.length - computable,
    gatesPassed: placed.filter((r) => r.gates.passed).length, gateCut: count('cut'), quotaCut: placed.filter((r) => r.gates.quotaCut).length,
    candidates: count('candidate'), recalled: placed.filter((r) => r.recalled && r.status === 'candidate').length, pool: count('pool'), none: count('none'), quota: count('quota'),
    multiSignal: placed.filter((r) => r.status === 'candidate' && r.signals.length >= 2).length,
    signals: signalCounts, opportunities: opp.opportunities.length, watch: opp.watch.length, occupied: t10.length, cells3: CROWDS.length * SCENES.length * STYLES.length,
    gmvBasis: [...new Set(placed.map((r) => r.gmvBasis))],
  };
  const version = createHash('sha1').update(JSON.stringify({ p, rows: placed.map((r) => [r.id, r.cell3, r.gmv, r.lang?.best?.brandId || '', r.styleRef?.best?.brandId || '', r.status]), brands: t9.brands.map((b) => b.id) })).digest('hex').slice(0, 10);
  for (const r of [...placed, ...unplaced]) delete r.titleLower;
  for (const r of unplaced) { r.status = 'unplaced'; r.reason = '人群、场景都是默认值，风格也没看过图：三维全缺，无格（回池）'; }
  return { rows: placed, unplaced, dropped: clean.dropped, dupGroups: clean.dupGroups, ledger: clean.ledger, layers, t10, proj, styleScene, t9, opp, gates, summary, version, params: p, matches };
}
