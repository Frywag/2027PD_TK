// 根据品牌官网已采商品（title / category / tags）自动归类到 EchoTik 真实一/二/三级服装类目。
import { getApparelCategories, resolveCategoryLabels } from './echotik-categories.mjs';

const RULES = [
  // 女装 · 连衣裙 (601152 / 842504) —— 先判更具体的三级，再落到休闲连衣裙
  { path: ['601152', '842504', '961672'], re: /\bbridesmaid\b/i },
  { path: ['601152', '842504', '601270'], re: /\b(bridal|wedding\s+(?:dress|gown)|bride\s+dress)\b/i },
  { path: ['601152', '842504', '601271'], re: /\b(formal|evening|gala|ball\s*gown|black[\s-]tie|prom|cocktail|opera)\b.*\b(dress|gown)\b|\b(gown)\b/i },
  { path: ['601152', '842504', '601281'], re: /\b(dress|dresses|sundress|caftan|kaftan|shift|slip|wrap\s+dress|maxi\s+dress|midi\s+dress|mini\s+dress|shirtdress|shirt\s+dress)\b/i },

  // 运动与户外 · 泳装 / 运动服饰 (603014)
  { path: ['603014', '846224'], re: /\b(bikini|swimsuit|swimwear|swim\s+top|swim\s+bottom|one[\s-]piece\s+swim|tankini|rash\s*guard|boardshort|cover[\s-]?up)\b/i },
  { path: ['603014', '834568'], re: /\b(sports?\s+bra|activewear|yoga\s+(?:pant|top|bra|set)|workout|athletic|gym\s+(?:top|pant|short)|pilates)\b/i },

  // 女装 · 套装与连体衣 (601152 / 842760)
  { path: ['601152', '842760', '601280'], re: /\b(jumpsuit|romper|playsuit|overall|boiler\s*suit)\b/i },
  { path: ['601152', '842760', '601291'], re: /\b(two[\s-]piece\s+set|matching\s+set|co[\s-]?ord|2[\s-]piece\s+set)\b/i },

  // 女装 · 睡衣家居服 (601152 / 843016)
  { path: ['601152', '843016', '845960'], re: /\b(robe|bathrobe|kimono\s+robe)\b/i },
  { path: ['601152', '843016', '846088'], re: /\b(nightgown|nightdress|sleep\s+dress|chemise)\b/i },
  { path: ['601152', '843016', '845832'], re: /\b(pajama|pyjama|sleepwear|lounge\s*set)\b/i },

  // 女装 · 内衣 (601152 / 842888)
  { path: ['601152', '842888', '601262'], re: /\b(bralette|bra)\b/i },
  { path: ['601152', '842888', '601259'], re: /\b(bodysuit|shapewear|corset\s+top)\b/i },
  { path: ['601152', '842888', '601247'], re: /\b(panty|panties|briefs?|thong|underwear)\b/i },

  // 女装 · 下装 (601152 / 842376)
  { path: ['601152', '842376', '854928'], re: /\b(skort|culotte)\b/i },
  { path: ['601152', '842376', '601264'], re: /\b(skirt|skirts)\b/i },
  { path: ['601152', '842376', '601276'], re: /\b(jeans?|denim\s+pant)\b/i },
  { path: ['601152', '842376', '601274'], re: /\b(leggings?)\b/i },
  { path: ['601152', '842376', '601266'], re: /\b(shorts?)\b/i },
  { path: ['601152', '842376', '601277'], re: /\b(pants?|trousers?|slacks?|wide[\s-]leg\s+pant)\b/i },

  // 女装 · 上装 (601152 / 842248)
  { path: ['601152', '842248', '601267'], re: /\b(jacket|coat|trench|blazer|parka|outerwear)\b/i },
  { path: ['601152', '842248', '601284'], re: /\b(sweater|cardigan|pullover|knit\s+top|cashmere\s+knit)\b/i },
  { path: ['601152', '842248', '601295'], re: /\b(hoodie|sweatshirt)\b/i },
  { path: ['601152', '842248', '601282'], re: /\b(vest|waistcoat)\b/i },
  { path: ['601152', '842248', '961032'], re: /\b(polo\s+shirt|polo\s+top)\b/i },
  { path: ['601152', '842248', '601265'], re: /\b(blouse|button[\s-]down|oxford\s+shirt|linen\s+shirt|silk\s+shirt)\b/i },
  { path: ['601152', '842248', '843400'], re: /\b(camisole|cami\s+top|tank\s+top|halter\s+top|tube\s+top|bustier)\b/i },
  { path: ['601152', '842248', '601302'], re: /\b(t[\s-]?shirt|tee|short[\s-]sleeve\s+top|top)\b/i },
];

export function classifyProductToEchoTik(p = {}) {
  const text = `${p.title || ''} ${p.category || ''}`.trim();
  if (!text) return null;
  for (const r of RULES) {
    if (r.re.test(text)) return r.path;
  }
  // 品牌库目前多数从官网连衣裙目录采回，若无明确其他品类词且 category 含 dress，归到休闲连衣裙
  if (/dress/i.test(String(p.category || ''))) return ['601152', '842504', '601281'];
  return null;
}

export function classifyBrandFromProducts(products = [], { tree = getApparelCategories(), minCount = 5, minRatio = 0.10 } = {}) {
  const counts = new Map();
  let matched = 0;
  for (const p of products) {
    const path = classifyProductToEchoTik(p);
    if (!path) continue;
    matched += 1;
    const key = path.join('|');
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  // 严格阈值：至少命中 minCount 款且占已匹配商品 >= minRatio；若小样本品牌全被过滤，至少保留占比最高的主类目
  let filtered = sorted.filter(([, n]) => n >= minCount && (matched > 0 ? n / matched >= minRatio : false));
  if (!filtered.length && sorted.length) filtered = [sorted[0]];
  const entries = filtered.map(([key, count]) => {
    const path = key.split('|');
    const labels = resolveCategoryLabels(path, tree);
    return { path, id: path.at(-1), label: labels.at(-1) || path.at(-1), fullLabel: labels.join(' / '), count, ratio: matched > 0 ? Math.round((count / matched) * 1000) / 1000 : 0 };
  });
  // 平铺全部命中的一/二/三级 ID，便于 O(1) 精准筛选
  const idSet = new Set();
  for (const e of entries) for (const id of e.path) idSet.add(id);
  return {
    totalProducts: products.length,
    matchedProducts: matched,
    categories: entries,
    allIds: [...idSet],
  };
}
