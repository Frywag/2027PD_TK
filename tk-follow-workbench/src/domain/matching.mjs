// 品牌设计语言 × 商品：打分、分档。
// 公式和档位沿用 BuddyLove 匹配实跑（BuddyLove匹配结果.csv，回归残差 < 0.002），维度和权重写在品类标签库的 scoring 里（连衣裙库）：
//   总分 = 0.22 图案 + 0.20 面料 + 0.18 袖子 + 0.14 裙型 + 0.12 色彩 + 0.10 长度 + 0.04 领口
//   每一维的分 = 这个值在品牌画像里的“亲和度”（0–1，品牌最常用的值为 1）
//   袖子按 袖长|袖型 组合取值，色彩按 色系|饱和度|明度 组合取值
//   硬反信号 → 排除；<0.50 排除；0.50–0.62 C 弱相关；0.62–0.72 B 邻近；
//   ≥0.72 且有语言签名、裙长不在封顶名单（BuddyLove 是及踝）→ A 同语言，否则封顶 B
// 别的品类按它自己库里的 scoring 算；库里没写 scoring 的，用该库全部核心轴等权。
import { SIGNATURE_WORDS, flatAxes } from './tagging.mjs';
import { defaultTaxonomy } from './taxonomy.mjs';

const DRESS = defaultTaxonomy();
export const DEFAULT_DIMS = DRESS.scoring.dims;
export const DEFAULT_WEIGHTS = Object.fromEntries(DEFAULT_DIMS.map((d) => [d.id, d.weight]));
export const DEFAULT_THRESHOLDS = { a: DRESS.scoring.thresholds.a, b: DRESS.scoring.thresholds.b, c: DRESS.scoring.thresholds.c };
export const TIER = { A: 'A 同语言', B: 'B 邻近', C: 'C 弱相关', X: '排除' };
export const SCORE_AXES = Object.fromEntries(DEFAULT_DIMS.map((d) => [d.id, d.label]));

/** 一个库的打分设置：库里有 scoring 用它，没有就用核心轴等权。 */
export function scoringOf(tx = DRESS) {
  if (tx.scoring) return tx.scoring;
  const core = tx.core.length ? tx.core : tx.axisList.filter((id) => tx.axes[id].group === 'axes');
  return { dims: core.map((id) => ({ id, label: tx.axes[id].label, weight: 1 / core.length, axes: [id], fill: {} })), thresholds: { ...DEFAULT_THRESHOLDS }, signature: {}, exclude: {} };
}

/** 商品 tags → 打分用的键（多轴的维度用 | 连起来，例如袖子 = 袖长|袖型）。 */
export function scoreKeys(flat = {}, dims = DEFAULT_DIMS) {
  return Object.fromEntries(dims.map((d) => {
    const first = flat[d.axes[0]];
    if (!first) return [d.id, ''];
    if (d.axes.length === 1) return [d.id, first];
    return [d.id, d.axes.map((a, i) => (i === 0 ? first : flat[a] || d.fill?.[a] || '')).join('|')];
  }));
}

const mean = (list) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : 0);

/** 在亲和度表里查一个键；组合键查不到时退到同一前缀的平均值，再退到整轴最低值。 */
export function lookupAffinity(table = {}, key = '') {
  if (!key) return { value: null, how: 'missing' };
  if (key in table) return { value: table[key], how: 'exact' };
  const prefix = key.split('|')[0];
  const same = Object.entries(table).filter(([k]) => k.split('|')[0] === prefix).map(([, v]) => v);
  if (same.length) return { value: mean(same), how: 'prefix' };
  const all = Object.values(table);
  return { value: all.length ? Math.min(...all) : 0, how: 'unseen' };
}

export function hasSignature(flat, signatureWords = [], language = {}) {
  const sv = language.signatureValues || {};
  const valueHit = Object.entries(sv).some(([axis, values]) => (values || []).includes(flat[axis]));
  const words = (language.signatureWords || []).filter((w) => signatureWords.includes(w));
  return { yes: valueHit || words.length > 0, words, valueHit };
}

/**
 * 给一个商品打分。tags 是商品的打标结果（tagging.mergeTags 的结构）。
 * 返回 { score, tier, sub: {axis: 分}, signature, missing: [axis], hits: [axis] }
 */
export function scoreProduct(tags = {}, language = {}, { weights = language.weights || DEFAULT_WEIGHTS, thresholds = language.thresholds || DEFAULT_THRESHOLDS } = {}) {
  const flat = flatAxes(tags);
  const keys = scoreKeys(flat, language.dims || DEFAULT_DIMS);
  const sub = {};
  const missing = [];
  let score = 0;
  let wsum = 0;
  for (const [axis, w] of Object.entries(weights)) {
    const table = language.affinity?.[axis] || {};
    // 品牌画像里这一轴没有数据（样本里没打出来）：不参与加权，免得白白扣分
    if (!Object.keys(table).length) { missing.push(axis); continue; }
    const hit = lookupAffinity(table, keys[axis]);
    if (hit.value == null) {
      missing.push(axis);
      // 没打出来的轴按这个轴的中位亲和度算，不奖不罚
      const values = Object.values(table).sort((a, b) => a - b);
      sub[axis] = values.length ? values[Math.floor(values.length / 2)] : 0;
    } else sub[axis] = hit.value;
    score += w * sub[axis];
    wsum += w;
  }
  // 权重和不是 1 时（页面上改过权重）按比例归一
  score = wsum ? Math.round((score / wsum) * 1000) / 1000 : 0;
  const signature = hasSignature(flat, tags.signatureWords || [], language);
  const exclude = language.exclude || DRESS.scoring.exclude;
  const negative = (tags.negativeWords || []).length > 0 || Object.entries(exclude).some(([axis, values]) => [values].flat().includes(flat[axis]));
  let tier;
  if (negative) tier = TIER.X;
  else if (score < thresholds.c) tier = TIER.X;
  else if (score < thresholds.b) tier = TIER.C;
  else if (score < thresholds.a) tier = TIER.B;
  else tier = signature.yes && !(language.aBlockedLengths || []).includes(flat.length) ? TIER.A : TIER.B;
  const hits = Object.entries(sub).filter(([, v]) => v >= 0.9).map(([axis]) => axis);
  return { score, tier, sub, signature, negative, missing, hits, keys };
}

/**
 * 从“已经打过分的表”反推品牌画像（亲和度表）。
 * 用于导入 BuddyLove匹配结果.csv 这类已有结果：每个轴的值 → 该轴分数，原样复现。
 */
export function profileFromScoredRows(rows = [], { brand = '', columns = { motif: '图案分', texture: '面料分', sleeve: '袖子分', dress_shape: '裙型分', color: '色彩分', length: '长度分', collar: '领口分' } } = {}) {
  const affinity = Object.fromEntries(Object.keys(columns).map((k) => [k, {}]));
  const words = new Map();
  for (const row of rows) {
    const flat = {
      motif: row.motif, texture: row.texture, dress_shape: row.dress_shape, length: row.length, collar: row.collar,
      sleeve_length: row.sleeve_length, sleeve_shape: row.sleeve_shape || (row.sleeve_length === '无袖' ? '无' : ''),
      color_family: row.color_family, color_saturation: row.color_saturation, color_value: row.color_value,
    };
    const keys = scoreKeys(flat);
    for (const [axis, column] of Object.entries(columns)) {
      const value = Number(row[column]);
      if (keys[axis] && Number.isFinite(value) && row[column] !== '') affinity[axis][keys[axis]] = value;
    }
    for (const w of String(row['核心签名词'] || '').split('|').filter(Boolean)) words.set(w, (words.get(w) || 0) + 1);
  }
  // 语言签名：图案/面料里亲和度 ≥0.95 的值
  const signatureValues = {
    motif: Object.entries(affinity.motif).filter(([, v]) => v >= 0.95).map(([k]) => k),
    texture: Object.entries(affinity.texture).filter(([, v]) => v >= 0.95).map(([k]) => k),
  };
  return {
    version: 1,
    brand,
    source: 'imported-scored-rows',
    sampleCount: rows.length,
    weights: { ...DEFAULT_WEIGHTS },
    thresholds: { ...DEFAULT_THRESHOLDS },
    aBlockedLengths: ['及踝'],
    affinity,
    signatureValues,
    signatureWords: [...new Set([...words.keys(), ...SIGNATURE_WORDS.filter((w) => words.has(w))])],
  };
}

/**
 * 从品牌打过标的商品算画像。baseline 是对照人群（TikTok 大盘或其他品牌）的分布，用来算 lift。
 * 分类沿用打标工具的规则：签名 DNA（占比 ≥30% 且 lift ≥2）、特色点缀（≥10% 且 lift ≥1.5）、
 * 通用基础（≥30%）、刻意回避（对照 ≥20% 而本品牌 ≤3%）。
 */
export function computeLanguage(brandTags = [], { brand = '', baselineTags = [], floor = 0.15, tx = DRESS } = {}) {
  const scoring = scoringOf(tx);
  const dims = scoring.dims;
  const weights = Object.fromEntries(dims.map((d) => [d.id, d.weight]));
  const AXES = tx.groups.axes;
  const dist = (list) => {
    const out = {};
    for (const tags of list) {
      const flat = flatAxes(tags);
      const keys = scoreKeys(flat, dims);
      for (const axis of Object.keys(weights)) {
        const key = keys[axis];
        if (!key) continue;
        out[axis] = out[axis] || { n: 0, counts: {} };
        out[axis].n += 1;
        out[axis].counts[key] = (out[axis].counts[key] || 0) + 1;
      }
      for (const axis of Object.keys(AXES)) {
        if (!flat[axis]) continue;
        const k = `raw:${axis}`;
        out[k] = out[k] || { n: 0, counts: {} };
        out[k].n += 1;
        out[k].counts[flat[axis]] = (out[k].counts[flat[axis]] || 0) + 1;
      }
    }
    return out;
  };
  const mine = dist(brandTags);
  const base = dist(baselineTags);
  const affinity = {};
  for (const axis of Object.keys(weights)) {
    const d = mine[axis];
    affinity[axis] = {};
    if (!d) continue;
    const max = Math.max(...Object.values(d.counts));
    for (const [key, count] of Object.entries(d.counts)) affinity[axis][key] = Math.round((floor + (1 - floor) * Math.sqrt(count / max)) * 100) / 100;
  }
  const classes = { dna: [], accent: [], base: [], avoid: [] };
  const distribution = {};
  for (const axis of Object.keys(AXES)) {
    const d = mine[`raw:${axis}`];
    const b = base[`raw:${axis}`];
    distribution[axis] = {};
    const values = new Set([...Object.keys(d?.counts || {}), ...Object.keys(b?.counts || {})]);
    for (const value of values) {
      const rate = d ? (d.counts[value] || 0) / d.n : 0;
      const baseRate = b ? (b.counts[value] || 0) / b.n : 0;
      const lift = baseRate > 0 ? rate / baseRate : (rate > 0 ? 9 : 0);
      distribution[axis][value] = { rate: Math.round(rate * 1000) / 1000, baseRate: Math.round(baseRate * 1000) / 1000, lift: Math.round(lift * 100) / 100 };
      const item = { axis, label: AXES[axis].label, value, rate: distribution[axis][value].rate, baseRate: distribution[axis][value].baseRate, lift: distribution[axis][value].lift };
      if (rate >= 0.3 && lift >= 2) classes.dna.push(item);
      else if (rate >= 0.1 && lift >= 1.5) classes.accent.push(item);
      else if (rate >= 0.3) classes.base.push(item);
      else if (baseRate >= 0.2 && rate <= 0.03 && b) classes.avoid.push(item);
    }
  }
  for (const list of Object.values(classes)) list.sort((x, y) => y.lift - x.lift || y.rate - x.rate);
  // 语言签名：库里 scoring.signature 指定的轴上，签名 DNA / 特色点缀里的值（连衣裙：图案除纯色、面料只算蕾丝/亮片/透视/光泽）
  const signatureValues = Object.fromEntries(Object.entries(scoring.signature || {}).map(([axis, rule]) => [axis, [...classes.dna, ...classes.accent]
    .filter((i) => i.axis === axis && !(rule?.exclude || []).includes(i.value) && (!rule?.only || rule.only.includes(i.value))).map((i) => i.value)]));
  const wordCounts = new Map();
  for (const tags of brandTags) for (const w of tags.signatureWords || []) wordCounts.set(w, (wordCounts.get(w) || 0) + 1);
  const signatureWords = [...wordCounts.entries()].filter(([, n]) => n / Math.max(1, brandTags.length) >= 0.08).sort((a, b) => b[1] - a[1]).map(([w]) => w);
  return {
    version: 1,
    brand,
    source: 'computed',
    taxonomy: tx.id,
    sampleCount: brandTags.length,
    baselineCount: baselineTags.length,
    weights,
    thresholds: { a: scoring.thresholds.a, b: scoring.thresholds.b, c: scoring.thresholds.c },
    dims,
    exclude: scoring.exclude || {},
    aBlockedLengths: [],
    affinity,
    distribution,
    classes,
    signatureValues,
    signatureWords,
  };
}

/** 一句话描述品牌语言（给页面和文案用）。 */
export function describeLanguage(language = {}) {
  const dna = (language.classes?.dna || []).slice(0, 6).map((i) => i.value);
  const accent = (language.classes?.accent || []).slice(0, 4).map((i) => i.value);
  const sv = Object.values(language.signatureValues || {}).flat();
  const parts = [];
  if (dna.length) parts.push(`签名：${dna.join('、')}`);
  else if (sv.length) parts.push(`签名：${sv.join('、')}`);
  if (accent.length) parts.push(`点缀：${accent.join('、')}`);
  if (language.signatureWords?.length) parts.push(`工艺词：${language.signatureWords.slice(0, 6).join(', ')}`);
  return parts.join('；') || '画像样本不足';
}
