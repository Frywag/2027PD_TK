// 步骤 5：竞品数据 → 定价与成本核算。
// 仓库里有三套口径，互相不一致，这里都保留，页面上选：
//  P001：P001_算价与费用明细模型_V1.2（售价反推采购价，¥）——佣金 6%、推广 5%、退货预留 15%、利润 15%，汇率 6.8，头程 ¥6.8，尾程按档位表 × 0.65
//  echotik：echotik-pricing-workflow 的 C_max（$）= (1−退货)·P·(1−平台−智能−达人−利润) − 投流 − (头程 $1 + 尾程)
//  tk：tk-similar-pricing 的旧公式（$）= [P·(1−0.05−0.15−0.20) − 1.50] ÷ (1+退货) − 1.00 − 7.99

// 档位表（尾程 ¥/件，按净重 kg 下限；高度 ≥2cm 用大件列）。校准系数 0.65。
export const TAIL_TIERS = [
  { min: 0, small: 49.912, large: 51.408 },
  { min: 0.1135, small: 51.068, large: 52.496 },
  { min: 0.2269, small: 55.556, large: 58.548 },
  { min: 0.3401, small: 58.888, large: 60.724 },
  { min: 0.4541, small: 79.9, large: 72.352 },
  { min: 0.9071, small: 79.9, large: 79.9 },
  { min: 1.3601, small: 79.9, large: 79.9 },
];

export const PRICING_DEFAULTS = {
  P001: { fx: 6.8, commission: 0.06, promo: 0.05, returnReserve: 0.15, profit: 0.15, headCny: 6.8, tailFactor: 0.65, weightKg: 0.4, heightCm: 1.5 },
  echotik: { plat: 0.06, smart: 0, creator: 0.15, margin: 0.20, ads: 1.5, returnRate: 0.08, headUsd: 1.0, tailUsd: 6.06, fx: 6.8 },
  tk: { promo: 0.05, creator: 0.15, margin: 0.20, ads: 1.5, returnRates: [0.08, 0.15, 0.20], headUsd: 1.0, tailUsd: 7.99, fx: 6.8 },
};

const round = (n, d = 2) => (Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : null);

/** Excel LOOKUP：找 ≤ weight 的最后一档。 */
export function tailCny({ weightKg, heightCm, tailFactor = 0.65 }) {
  const w = Number(weightKg);
  if (!Number.isFinite(w) || w < 0) return null;
  let tier = TAIL_TIERS[0];
  for (const t of TAIL_TIERS) if (w >= t.min) tier = t;
  const base = Number(heightCm) >= 2 ? tier.large : tier.small;
  return base * tailFactor;
}

/** P001：售价 $ → 最高采购价 ¥。P=33、0.4kg、1.5cm → ¥87.3188（与表内缓存一致）。 */
export function p001PurchaseCost(priceUsd, opts = {}) {
  const o = { ...PRICING_DEFAULTS.P001, ...opts };
  const tail = tailCny(o);
  const k = o.fx * (1 - o.commission - o.promo - o.returnReserve - o.profit);
  const cost = k * Number(priceUsd) - o.headCny - tail;
  return { purchaseCny: round(cost, 4), tailCny: round(tail, 4), factor: round(k, 4), formula: `${round(k, 4)} × 售价 − 头程 ${o.headCny} − 尾程 ${round(tail, 4)}` };
}

/** P001 反向：采购价 ¥ → 售价 $。 */
export function p001Price(costCny, opts = {}) {
  const o = { ...PRICING_DEFAULTS.P001, ...opts };
  const tail = tailCny(o);
  const k = o.fx * (1 - o.commission - o.promo - o.returnReserve - o.profit);
  return { priceUsd: round((Number(costCny) + o.headCny + tail) / k, 2), tailCny: round(tail, 4) };
}

export function echotikCmax(priceUsd, opts = {}) {
  const o = { ...PRICING_DEFAULTS.echotik, ...opts };
  const p = Number(priceUsd);
  const cmax = (1 - o.returnRate) * p * (1 - o.plat - o.smart - o.creator - o.margin) - o.ads - (o.headUsd + o.tailUsd);
  return { cmaxUsd: round(cmax), cmaxCny: round(cmax * o.fx), formula: `(1−${o.returnRate})×${p}×(1−${o.plat}−${o.smart}−${o.creator}−${o.margin}) − ${o.ads} − (${o.headUsd}+${o.tailUsd})` };
}

export function tkCmax(priceUsd, opts = {}) {
  const o = { ...PRICING_DEFAULTS.tk, ...opts };
  const p = Number(priceUsd);
  return o.returnRates.map((ret) => {
    const cmax = (p * (1 - o.promo - o.creator - o.margin) - o.ads) / (1 + ret) - o.headUsd - o.tailUsd;
    return { returnRate: ret, cmaxUsd: round(cmax), cmaxCny: round(cmax * o.fx) };
  });
}

/** 加权分位数（按销量加权）。 */
export function weightedPercentile(values, weights, q) {
  const pairs = values.map((v, i) => [Number(v), Math.max(0, Number(weights?.[i] ?? 1) || 0)]).filter(([v]) => Number.isFinite(v)).sort((a, b) => a[0] - b[0]);
  if (!pairs.length) return null;
  const total = pairs.reduce((a, [, w]) => a + w, 0);
  if (!total) return weightedPercentile(values, values.map(() => 1), q);
  let acc = 0;
  for (const [v, w] of pairs) { acc += w; if (acc / total >= q) return v; }
  return pairs.at(-1)[0];
}

/**
 * 竞品统计。competitors: [{ id, title, price, shipping, sales, gmv, grade, shop }]
 * 到手价 = 售价 + 运费；用 log-IQR ×1.5 去离群；按销量加权给 P25/P50/P75；建议价 = 锚点（销量第一）到手价。
 */
export function competitorStats(competitors = [], { cheapLine = 15, grades = null } = {}) {
  let list = competitors.map((c) => ({ ...c, price: Number(c.price), shipping: Number(c.shipping) || 0, sales: Number(c.sales) || 0 }))
    .filter((c) => Number.isFinite(c.price) && c.price > 0);
  if (grades) list = list.filter((c) => !c.grade || grades.includes(c.grade));
  if (!list.length) return { n: 0 };
  list.forEach((c) => { c.landed = round(c.price + c.shipping); });
  const logs = list.map((c) => Math.log(c.landed)).sort((a, b) => a - b);
  // 线性插值分位数；样本少于 4 个不去离群（IQR 没有意义）
  const q = (arr, p) => {
    const pos = p * (arr.length - 1);
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return arr[lo] + (arr[hi] - arr[lo]) * (pos - lo);
  };
  const q1 = q(logs, 0.25);
  const q3 = q(logs, 0.75);
  const fence = list.length >= 4
    ? { lo: round(Math.exp(q1 - 1.5 * (q3 - q1))), hi: round(Math.exp(q3 + 1.5 * (q3 - q1))) }
    : { lo: 0, hi: Infinity };
  const kept = list.filter((c) => c.landed >= fence.lo && c.landed <= fence.hi);
  const prices = kept.map((c) => c.landed);
  const weights = kept.map((c) => c.sales || 1);
  const anchor = [...kept].sort((a, b) => b.sales - a.sales)[0] || null;
  const unweighted = [...prices].sort((a, b) => a - b);
  return {
    n: list.length,
    kept: kept.length,
    outliers: list.length - kept.length,
    fence,
    landedP25: weightedPercentile(prices, weights, 0.25),
    landedP50: weightedPercentile(prices, weights, 0.5),
    landedP75: weightedPercentile(prices, weights, 0.75),
    landedMedianUnweighted: unweighted.length ? unweighted[Math.floor((unweighted.length - 1) / 2)] : null,
    cheapSellers: list.filter((c) => c.landed < cheapLine).length,
    crowded: list.filter((c) => c.landed < cheapLine).length >= 5,
    totalSales: list.reduce((a, c) => a + c.sales, 0),
    anchor: anchor && { id: anchor.id, title: anchor.title, landed: anchor.landed, sales: anchor.sales, shop: anchor.shop },
    suggestedPrice: anchor ? anchor.landed : weightedPercentile(prices, weights, 0.5),
  };
}

/**
 * 一款的定价决策。input: { price (建议售价 $), qualityCostCny (做好一件的成本 ¥), weightKg, heightCm, formula, params }
 * Go = 成本上限 ≥ 做好一件的成本。
 */
export function pricingDecision({ price, qualityCostCny = null, weightKg, heightCm, formula = 'P001', params = {} } = {}) {
  const p = Number(price);
  if (!(p > 0)) return { ok: false, error: '还没有建议售价' };
  const p001 = p001PurchaseCost(p, { ...params.P001, ...(weightKg != null ? { weightKg } : {}), ...(heightCm != null ? { heightCm } : {}) });
  const echo = echotikCmax(p, params.echotik);
  const tk = tkCmax(p, params.tk);
  const limitCny = formula === 'echotik' ? echo.cmaxCny : formula === 'tk' ? tk[0].cmaxCny : p001.purchaseCny;
  const go = qualityCostCny == null || qualityCostCny === '' ? null : Number(qualityCostCny) <= limitCny;
  return { ok: true, price: p, formula, limitCny: round(limitCny), go, p001, echotik: echo, tk };
}
