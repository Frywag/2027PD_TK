// 第五步定价决策报告与 Excel 导出生成器（纯 EchoTik 口径，对齐《条纹挂脖伞形短裙 · 定价决策报告》模板）。
// 产出完全自包含单文件 HTML（图片 base64 内嵌、四维骨架 ✓/✗ 卡片、同意/不同意/待定人工复核、卖不动同款、
// 价格统计与门槛敏感性、13 个月趋势柱状图、C_max 8%/15%/20% 三档 + P001、Go/No-Go 与上架时机、点图放大灯箱）
// 以及 4 个工作表的 Excel 导出。
import { existsSync, readFileSync } from 'node:fs';
import { join, extname } from 'node:path';
import { pricingDecision } from '../domain/pricing.mjs';
import { buildXlsx } from '../lib/xlsx.mjs';
import { renderAiAnalysisHtml } from './report-analysis.mjs';

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const fmtNum = (n) => (n == null || !Number.isFinite(Number(n)) ? '—' : Math.round(Number(n)).toLocaleString('en-US'));
const fmtUsd = (n, digits = 2) => {
  if (n == null || !Number.isFinite(Number(n))) return '—';
  return `$${Number(n).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
};

export function shopNameOf(shop) {
  if (!shop) return '—';
  if (typeof shop === 'string') return shop.trim() || '—';
  if (typeof shop === 'object') return String(shop.seller_name || shop.shop_name || shop.name || '—').trim() || '—';
  return String(shop);
}

function fileToDataUri(filePath) {
  if (!filePath || !existsSync(filePath)) return '';
  try {
    const ext = extname(filePath).toLowerCase();
    const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
    return `data:${mime};base64,${readFileSync(filePath).toString('base64')}`;
  } catch { return ''; }
}

function findProductImage(imgDir, id, hdDir = '') {
  const dirs = [hdDir, imgDir].filter(Boolean);
  for (const d of dirs) {
    for (const ext of ['.jpg', '.jpeg', '.webp', '.png']) {
      const p = join(d, `${id}${ext}`);
      if (existsSync(p)) return fileToDataUri(p);
    }
  }
  return '';
}

function weightedQuantile(pairs, q) {
  const valid = pairs.filter(([v, w]) => Number.isFinite(v) && Number.isFinite(w) && w > 0).sort((a, b) => a[0] - b[0]);
  if (!valid.length) return null;
  const total = valid.reduce((a, b) => a + b[1], 0);
  let acc = 0;
  for (const [v, w] of valid) {
    acc += w;
    if (acc / total >= q) return Math.round(v * 100) / 100;
  }
  return Math.round(valid.at(-1)[0] * 100) / 100;
}

function median(vals) {
  const v = vals.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const mid = Math.floor(v.length / 2);
  return Math.round((v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2) * 100) / 100;
}

function roundTo99(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 1) return null;
  return Math.max(19.99, Math.floor(n) + 0.99);
}

/**
 * 退货全损口径 C_max（对齐《条纹挂脖伞形短裙 · 定价决策报告》模板公式）：
 * C_max = [P × (1 − 平台 5% − 达人 15% − 净利 20%) − 广告 $1.50] ÷ (1 + 退货率) − 物流（头程 $1.00 + 尾程 $7.99）
 */
export function calcCmax(price, {
  plat = 0.05, smart = 0, creator = 0.15, margin = 0.20,
  ads = 1.50, head = 1.00, tail = 7.99, returnRate = 0.08,
} = {}) {
  const p = Number(price);
  if (!Number.isFinite(p) || p <= 0) return null;
  const val = (p * (1 - plat - smart - creator - margin) - ads) / (1 + returnRate) - (head + tail);
  return Math.round(val * 100) / 100;
}

// 四维骨架关键词词典（领型 / 袖型 / 廓形 / 裙长），用于在每张竞品卡片上展示与模板一致的 ✓ / ✗ 四维网格
const DIM_RULES = {
  neck: [
    { key: '挂脖', re: /halter|挂脖/i },
    { key: '细吊带', re: /spaghetti|cami|strappy|吊带/i },
    { key: '方领', re: /square\s*neck|方领/i },
    { key: 'V领', re: /v[\s-]*neck|sweetheart|心形领|V领/i },
    { key: '露肩/一字领', re: /off[\s-]*shoulder|strapless|tube|bandeau|一字领|抹胸/i },
    { key: '翻领/衬衫领', re: /collar|shirt\s*dress|lapel|polo|翻领|衬衫/i },
    { key: '高领/半高领', re: /mock\s*neck|turtle\s*neck|high\s*neck|高领/i },
    { key: '圆领', re: /crew\s*neck|round\s*neck|scoop|圆领/i },
  ],
  sleeve: [
    { key: '无袖', re: /sleeveless|tank|cami|halter|strapless|spaghetti|无袖|吊带/i },
    { key: '短袖', re: /short\s*sleeve|cap\s*sleeve|flutter\s*sleeve|puff\s*sleeve|短袖|泡泡袖/i },
    { key: '长袖', re: /long\s*sleeve|lantern\s*sleeve|bell\s*sleeve|长袖/i },
    { key: '中袖/七分', re: /3\/4\s*sleeve|half\s*sleeve|elbow|七分|中袖/i },
  ],
  silhouette: [
    { key: '收腰A字/伞形', re: /a[\s-]*line|swing|skater|flare|trapeze|babydoll|tiered|pleated|flowy|empire|fit\s*and\s*flare|伞形|A字|扩摆|收腰/i },
    { key: '修身包臀', re: /bodycon|fitted|tight|pencil|sheath|slim\s*fit|tube|包臀|紧身|贴身/i },
    { key: '直筒宽松', re: /shift|loose|baggy|oversized|straight|t[\s-]*shirt\s*dress|直筒|宽松/i },
    { key: '裹身', re: /wrap\s*dress|faux\s*wrap|裹身/i },
  ],
  waist: [
    { key: '高腰', re: /high[\s-]*waist|high[\s-]*rise|高腰/i },
    { key: '中腰', re: /mid[\s-]*waist|mid[\s-]*rise|中腰/i },
    { key: '低腰', re: /low[\s-]*waist|low[\s-]*rise|低腰/i },
    { key: '松紧腰', re: /elastic\s*waist|drawstring|smocked\s*waist|松紧腰|抽绳/i },
  ],
  fabric: [
    { key: '牛仔', re: /denim|jean|牛仔/i },
    { key: '针织/罗纹', re: /knit|ribbed|sweater|jersey|针织|罗纹/i },
    { key: '雪纺/真丝/缎面', re: /chiffon|silk|satin|雪纺|真丝|缎面/i },
    { key: '蕾丝/网纱', re: /lace|mesh|sheer|tulle|蕾丝|网纱/i },
    { key: '棉麻', re: /cotton|linen|棉|亚麻/i },
    { key: '弹力/锦纶氨纶', re: /nylon|spandex|elastane|lycra|stretch|弹力|锦纶|氨纶/i },
  ],
  support: [
    { key: '高强度/防震', re: /high[\s-]*impact|high[\s-]*support|running|高强度|防震/i },
    { key: '中强度/训练', re: /medium[\s-]*impact|medium[\s-]*support|training|gym|中强度/i },
    { key: '轻支撑/无钢圈', re: /light[\s-]*support|wirefree|wireless|bralette|yoga|轻支撑|无钢圈/i },
    { key: '有钢圈/聚拢', re: /underwire|push[\s-]*up|wired|钢圈|聚拢/i },
  ],
  strap: [
    { key: '交叉/美背', re: /criss[\s-]*cross|racerback|strappy\s*back|交叉|美背|工字/i },
    { key: '细肩带', re: /spaghetti|thin\s*strap|细肩带/i },
    { key: '宽肩带/背心式', re: /wide\s*strap|tank|宽肩带|背心/i },
    { key: '单肩/挂脖', re: /one[\s-]*shoulder|halter|单肩|挂脖/i },
  ],
  swim_style: [
    { key: '比基尼分体', re: /bikini|two[\s-]*piece|分体|比基尼/i },
    { key: '一片式连体', re: /one[\s-]*piece|monokini|maillot|连体/i },
    { key: '坦基尼/裙式', re: /tankini|swim\s*dress|skirted|坦基尼|裙式/i },
    { key: '长袖/冲浪', re: /rash\s*guard|long\s*sleeve|surf|wetsuit|冲浪|长袖/i },
  ],
  pant_shape: [
    { key: '阔腿/直筒', re: /wide[\s-]*leg|straight|palazzo|baggy|阔腿|直筒/i },
    { key: '紧身/打底', re: /skinny|legging|tight|slim|紧身|打底/i },
    { key: '喇叭/微喇', re: /flare|bootcut|喇叭|微喇/i },
    { key: '束脚/运动', re: /jogger|sweatpant|cargo|束脚|工装/i },
  ],
  length: [
    { key: '迷你/短款', re: /\bmini\b|\bshort\b|cropped|above\s*knee|thigh|短裙|短裤|短款|迷你/i },
    { key: '中长/及膝/七分', re: /\bmidi\b|knee\s*length|capri|3\/4|中长|及膝|七分/i },
    { key: '长款/全长/及踝', re: /\bmaxi\b|\blong\b|full[\s-]*length|floor\s*length|ankle|长裙|长裤|全长|及踝/i },
  ],
};

/** 按品类选择最贴合的四维骨架（保持 4 槽位结构不变，自动适配任意服装三级品类）。 */
function selectSkeletonProfile(categoryLabel = '') {
  const s = String(categoryLabel || '');
  if (/(泳衣|比基尼|坦基尼|潜水|冲浪|泳装)/.test(s)) {
    return {
      categoryLabel: s || '泳装',
      dims: [
        { slot: 'neck', rule: 'swim_style', label: '版型', axKey: 'swim_type' },
        { slot: 'sleeve', rule: 'neck', label: '领型', axKey: 'neckline' },
        { slot: 'silhouette', rule: 'strap', label: '肩带/背部', axKey: 'back_style' },
        { slot: 'length', rule: 'fabric', label: '面料/工艺', axKey: 'fabric' },
      ],
    };
  }
  if (/(文胸|运动内衣|内衣|塑身)/.test(s)) {
    return {
      categoryLabel: s || '运动内衣',
      dims: [
        { slot: 'neck', rule: 'neck', label: '领型', axKey: 'neckline' },
        { slot: 'sleeve', rule: 'strap', label: '肩带/背部', axKey: 'strap_back' },
        { slot: 'silhouette', rule: 'support', label: '支撑强度', axKey: 'support_level' },
        { slot: 'length', rule: 'fabric', label: '面料/质感', axKey: 'fabric' },
      ],
    };
  }
  if (/(半身裙|短裙|裙裤)/.test(s)) {
    return {
      categoryLabel: s || '半身裙',
      dims: [
        { slot: 'neck', rule: 'waist', label: '腰型', axKey: 'waist' },
        { slot: 'sleeve', rule: 'silhouette', label: '裙型', axKey: 'silhouette' },
        { slot: 'silhouette', rule: 'length', label: '裙长', axKey: 'length' },
        { slot: 'length', rule: 'fabric', label: '面料', axKey: 'fabric' },
      ],
    };
  }
  if (/(裤|牛仔|打底|裤袜|袜)/.test(s)) {
    return {
      categoryLabel: s || '下装',
      dims: [
        { slot: 'neck', rule: 'waist', label: '腰型', axKey: 'waist' },
        { slot: 'sleeve', rule: 'pant_shape', label: '裤型', axKey: 'leg_shape' },
        { slot: 'silhouette', rule: 'length', label: '裤长', axKey: 'length' },
        { slot: 'length', rule: 'fabric', label: '面料', axKey: 'fabric' },
      ],
    };
  }
  if (/(上装|上衣|衬衫|短袖|T恤|背心|吊带|抹胸|毛衣|针织|卫衣|夹克|风衣|大衣|外套|马甲|Polo)/i.test(s)) {
    return {
      categoryLabel: s || '上装',
      dims: [
        { slot: 'neck', rule: 'neck', label: '领型', axKey: 'neckline' },
        { slot: 'sleeve', rule: 'sleeve', label: '袖型', axKey: 'sleeve' },
        { slot: 'silhouette', rule: 'silhouette', label: '廓形', axKey: 'silhouette' },
        { slot: 'length', rule: 'length', label: '衣长', axKey: 'length' },
      ],
    };
  }
  return {
    categoryLabel: s || '连衣裙',
    dims: [
      { slot: 'neck', rule: 'neck', label: '领型', axKey: 'neckline' },
      { slot: 'sleeve', rule: 'sleeve', label: '袖型', axKey: 'sleeve' },
      { slot: 'silhouette', rule: 'silhouette', label: '廓形', axKey: 'silhouette' },
      { slot: 'length', rule: 'length', label: '裙长', axKey: 'length' },
    ],
  };
}

function detectDim(dim, text = '') {
  const s = String(text || '');
  for (const r of DIM_RULES[dim] || []) {
    if (r.re.test(s)) return r.key;
  }
  return '';
}

function buildTargetSkeleton(styleTags = {}, product = null, targetRow = null, profile = selectSkeletonProfile('')) {
  const sig = styleTags.style_signature || {};
  const axes = product?.tags?.axes || product?.tags || {};
  const axVal = (k) => {
    const v = sig[k] ?? axes[k];
    if (!v) return '';
    return typeof v === 'object' ? (v.value || '') : String(v);
  };
  const baseText = [
    product?.cn_name, product?.title, targetRow?.name,
    ...Object.values(sig).map((v) => (typeof v === 'object' ? v?.value : v)),
  ].filter(Boolean).join(' ');
  const [d0, d1, d2, d3] = profile.dims;
  const neck = axVal(d0.axKey) || detectDim(d0.rule, baseText) || '见目标图';
  const sleeve = axVal(d1.axKey) || detectDim(d1.rule, baseText) || '见目标图';
  const silhouette = axVal(d2.axKey) || detectDim(d2.rule, baseText) || '见目标图';
  const length = axVal(d3.axKey) || detectDim(d3.rule, baseText) || '见目标图';
  const pattern = axVal('motif') || axVal('color_family') || (styleTags.must_have || []).join(' / ') || '按目标款工艺/花型';
  return {
    neck, sleeve, silhouette, length, pattern,
    profile,
    neckKey: detectDim(d0.rule, `${neck} ${baseText}`),
    sleeveKey: detectDim(d1.rule, `${sleeve} ${baseText}`),
    silKey: detectDim(d2.rule, `${silhouette} ${baseText}`),
    lenKey: detectDim(d3.rule, `${length} ${baseText}`),
  };
}

function evalCardSkeleton(targetSkel, raw, title, isTarget) {
  if (isTarget) {
    return {
      neck: { label: targetSkel.neck, ok: true },
      sleeve: { label: targetSkel.sleeve, ok: true },
      silhouette: { label: targetSkel.silhouette, ok: true },
      length: { label: targetSkel.length, ok: true },
      matched: 4,
    };
  }
  const reason = String(raw.grade_reason || raw.reason || '');
  const form = String(raw.form || '');
  const text = `${title} ${form} ${reason}`;
  const isL1 = /^L1\b|同款/.test(String(raw.grade || ''));
  const check = (dim, tgtKey, tgtLabel) => {
    const found = detectDim(dim, text);
    if (found && tgtKey) {
      return { label: found, ok: found === tgtKey };
    }
    if (found) return { label: found, ok: isL1 ? true : null };
    if (isL1) return { label: tgtLabel || '同版型', ok: true };
    return { label: '标题未明示', ok: null };
  };
  const [d0, d1, d2, d3] = (targetSkel.profile || selectSkeletonProfile('')).dims;
  const neck = check(d0.rule, targetSkel.neckKey, targetSkel.neck);
  const sleeve = check(d1.rule, targetSkel.sleeveKey, targetSkel.sleeve);
  const silhouette = check(d2.rule, targetSkel.silKey, targetSkel.silhouette);
  const length = check(d3.rule, targetSkel.lenKey, targetSkel.length);
  const matched = [neck, sleeve, silhouette, length].filter((x) => x.ok === true).length;
  return { neck, sleeve, silhouette, length, matched };
}

function resolveShipping(lw = {}, raw = {}, shipEstimate = 7.99) {
  const disp = String(lw.ship_display || raw.ship_display || '').trim();
  if (lw.is_free_shipping === 1 || raw.is_free_shipping === 1 || /包邮|免运费|free/i.test(disp)) {
    return { ship: 0, source: 'EchoTik SSR(包邮)', measured: true };
  }
  if (lw.ship_amount != null && Number.isFinite(Number(lw.ship_amount))) {
    const v = Number(lw.ship_amount);
    return { ship: v, source: `EchoTik SSR(${v === 0 ? '包邮' : fmtUsd(v)})`, measured: true };
  }
  if (raw.ship_amount != null && Number.isFinite(Number(raw.ship_amount))) {
    const v = Number(raw.ship_amount);
    return { ship: v, source: `EchoTik SSR(${v === 0 ? '包邮' : fmtUsd(v)})`, measured: true };
  }
  if (raw.shipping != null && Number.isFinite(Number(raw.shipping))) {
    const v = Number(raw.shipping);
    return { ship: v, source: `回退估算(${fmtUsd(v)})`, measured: false };
  }
  return { ship: shipEstimate, source: `默认估算(${fmtUsd(shipEstimate)})`, measured: false };
}

function aggregateMonthlySeries(cards) {
  const monthSet = new Set();
  for (const c of cards) {
    for (const m of c.monthly || []) {
      if (m.month) monthSet.add(String(m.month));
    }
  }
  const months = [...monthSet].sort();
  if (!months.length) return { months: [], totals: [], peakMonth: '', top3Months: [], top3Share: 0, launchAdvice: '本轮为纯 366 天总销售额概览模式（未导逐月趋势），暂无法按月倒推旺季上架时间。' };
  const totals = months.map((mo) => cards.reduce((sum, c) => {
    const hit = (c.monthly || []).find((m) => String(m.month) === mo);
    return sum + (Number(hit?.sale_cnt) || 0);
  }, 0));
  const totalSum = totals.reduce((a, b) => a + b, 0);
  const maxIdx = totals.indexOf(Math.max(...totals));
  const peakMonth = months[maxIdx] || '';
  const ranked = months.map((mo, i) => ({ mo, mm: Number(mo.slice(5, 7)) || 0, v: totals[i] })).sort((a, b) => b.v - a.v);
  const top3 = ranked.slice(0, 3);
  const top3Share = totalSum > 0 ? Math.round((top3.reduce((a, b) => a + b.v, 0) / totalSum) * 100) : 0;
  const firstPeakMm = top3[0]?.mm || 0;
  const m1 = firstPeakMm ? (((firstPeakMm - 3 + 12) % 12) || 12) : 0;
  const m2 = firstPeakMm ? (((firstPeakMm - 2 + 12) % 12) || 12) : 0;
  const launchAdvice = totalSum > 0 && firstPeakMm
    ? `赛道月销峰值在 ${peakMonth}（前 3 旺季月 ${top3.map((x) => `${x.mm}月`).join('、')} 合计占全年 ${top3Share}%），建议提前 2–3 个月于 ${m1}–${m2} 月上架测款，留出达人铺内容时间。`
    : '月度销量为 0，暂无法判断旺季。';
  return { months, totals, peakMonth, top3Months: top3, top3Share, launchAdvice };
}

/** 构造可供 HTML 报告与 Excel 导出共用的结构化数据集（纯 EchoTik 口径，零 TK 依赖）。 */
export function buildStep5Model({
  styleCode = '',
  productTitle = '',
  targetId = '',
  targetImagePath = '',
  imgDir = '',
  hdDir = '',
  styleTags = {},
  product = null,
  pool = null,
  candidates = null,
  longwindow = {},
  step1 = {},
  step2 = {},
  baseDate = '',
}) {
  const lwRows = longwindow.rows || [];
  const lwById = new Map(lwRows.map((r) => [String(r.id), r]));
  const counts = step1.counts || {};
  const win = longwindow.window_366d || {};
  const winText = win.start_date && win.end_date ? `${win.start_date} ~ ${win.end_date}（${win.label_days || 366}天）` : '366天';
  const tailLogistics = Number(step2.ship_estimate ?? 7.99);
  const targetRow = lwById.get(String(targetId)) || (step1.anchor || []).find((r) => String(r.id) === String(targetId)) || null;
  const catHint = String(product?.category || product?.categories || styleTags?.category || '').trim();
  const skelProfile = selectSkeletonProfile(catHint);
  const targetSkel = buildTargetSkeleton(styleTags, product, targetRow, skelProfile);

  const seen = new Set();
  const cards = [];
  const pushCard = (raw, track, trackLabel) => {
    const id = String(raw.id || raw.product_id || '');
    if (!id || seen.has(id)) return;
    seen.add(id);
    const lw = lwById.get(id) || {};
    const price = raw.price != null ? Number(raw.price) : (lw.price != null ? Number(lw.price) : null);
    const sh = resolveShipping(lw, raw, tailLogistics);
    const landed = price != null ? Math.round((price + sh.ship) * 100) / 100 : null;
    const q366 = Number(lw.q ?? lw.q366 ?? raw.q ?? 0);
    const gmv366 = Number(lw.gmv ?? lw.gmv366 ?? raw.g ?? raw.gmv ?? 0);
    const annualAvg = q366 > 0 && gmv366 > 0 ? Math.round((gmv366 / q366) * 100) / 100 : null;
    const monthly = [...(lw.sales_trend_monthly || raw.sales_trend_monthly || [])]
      .sort((a, b) => String(a.month || '').localeCompare(String(b.month || '')));
    const title = String(raw.name || lw.name || id);
    const isTarget = id === String(targetId);
    const isPaid = Boolean(raw.is_paid || raw.paid_anchor);
    const grade = String(raw.grade || (track === 'anchor' ? 'L1' : track === 'visual' ? 'L1s' : track === 'degraded' ? 'L2' : 'L3/观察'));
    const dims = evalCardSkeleton(targetSkel, raw, title, isTarget);
    const imgUri = findProductImage(imgDir, id, hdDir);
    cards.push({
      id, isTarget, isPaid, track, trackLabel, grade,
      reason: String(raw.grade_reason || raw.reason || raw.prescreen_reason || ''),
      vd: raw.visual_dist ?? raw.vd ?? null,
      title,
      shop: shopNameOf(raw.shop || lw.shop),
      price,
      ship: sh.ship,
      shipSource: sh.source,
      shipMeasured: sh.measured,
      landed,
      q366,
      gmv366,
      q90: raw.q90 ?? lw.q90 ?? null,
      gmv90: raw.gmv90 ?? lw.gmv90 ?? null,
      annualAvg,
      listed: String(lw.listed || lw.estimated_listed || lw.year_overview?.listed || '—'),
      monthly,
      dims,
      spikeDetected: Boolean(lw.trend_validation?.spike_detected),
      dailySum: lw.trend_validation?.daily_sum ?? null,
      imgUri,
      etUrl: `https://echotik.live/products/${id}`,
    });
  };

  for (const r of step1.anchor || []) pushCard(r, 'anchor', '核心轨');
  for (const r of step1.visual_review_pool || []) pushCard(r, 'visual', '待目视');
  for (const r of step1.degraded_pool || []) pushCard(r, 'degraded', '参考轨');
  for (const r of (step1.observe_pool || []).slice(0, 40)) pushCard(r, 'observe', '观察池');

  const coreCards = cards.filter((c) => c.track === 'anchor');
  const coreExclTarget = coreCards.filter((c) => !c.isTarget);
  const refCards = cards.filter((c) => c.track === 'anchor' || c.track === 'degraded');
  const refExclTarget = refCards.filter((c) => !c.isTarget);

  const paidAnchor = coreCards.find((c) => c.isPaid);
  const champIncl = paidAnchor || [...coreCards].sort((a, b) => b.q366 - a.q366)[0] || [...refCards].sort((a, b) => b.q366 - a.q366)[0] || null;
  const champExcl = [...coreExclTarget].sort((a, b) => b.q366 - a.q366)[0] || [...refExclTarget].sort((a, b) => b.q366 - a.q366)[0] || null;
  const refNoChamp = refCards.filter((c) => !champIncl || c.id !== champIncl.id);
  const totalRefQ = refCards.reduce((a, b) => a + b.q366, 0);
  const champShare = champIncl && totalRefQ > 0 ? Math.round((champIncl.q366 / totalRefQ) * 100) : null;

  // 卖不动的同款（未过 $4,000 门槛或 90 天销量 < 50 的候选池商品）+ L3/被剔除款
  const poolRows = pool?.rows || [];
  const candRows = candidates?.rows || [];
  const inMain = new Set(refCards.map((c) => c.id));
  const slowRows = [];
  const slowSeen = new Set();
  for (const r of lwRows) {
    const id = String(r.id);
    if (inMain.has(id) || slowSeen.has(id)) continue;
    if ((Number(r.gmv ?? r.gmv366 ?? 0)) < 4000) {
      slowSeen.add(id);
      slowRows.push({
        id, shop: shopNameOf(r.shop), title: String(r.name || id),
        price: r.price != null ? Number(r.price) : null,
        q366: Number(r.q ?? r.q366 ?? 0), gmv366: Number(r.gmv ?? r.gmv366 ?? 0),
        q90: r.q90 ?? null, source: `EchoTik 366天未达$4,000（${fmtNum(r.q ?? 0)}件 / ${fmtUsd(r.gmv ?? 0, 0)}）`,
      });
    }
  }
  for (const r of candRows) {
    const id = String(r.id);
    if (inMain.has(id) || slowSeen.has(id) || slowRows.length >= 40) continue;
    const g90 = Number(r.gmv90 ?? 0);
    const q90 = Number(r.q90 ?? 0);
    if (q90 < 50 || g90 < 2000) {
      slowSeen.add(id);
      slowRows.push({
        id, shop: shopNameOf(r.shop), title: String(r.name || id),
        price: r.price != null ? Number(r.price) : null,
        q366: null, gmv366: null, q90,
        source: `形态硬筛通过但低销（90天 ${fmtNum(q90)}件 / ${fmtUsd(g90, 0)}）`,
      });
    }
  }
  const poolLow50 = poolRows.filter((r) => (Number(r.q90) || 0) < 50).length;
  const poolLowPct = poolRows.length ? Math.round((poolLow50 / poolRows.length) * 100) : null;
  const excludedRows = (candidates?.excluded || []).slice(0, 30).map((r) => ({
    id: String(r.id || ''), title: String(r.name || r.title || ''), price: r.price != null ? Number(r.price) : null,
    q90: r.q90 ?? null, reason: String(r.reason || r.prescreen_reason || '形态不符/L3'),
  }));

  // 价格统计组（对齐模板核心轨 / 参考轨 / 参考轨去掉冠军 + 剔目标对照）
  const buildStatRow = (label, list, highlight = false) => {
    const landedPairs = list.filter((c) => c.landed != null).map((c) => [c.landed, Math.max(1, c.q366)]);
    const avgPairs = list.filter((c) => c.annualAvg != null).map((c) => [c.annualAvg, Math.max(1, c.q366)]);
    return {
      label, highlight,
      n: list.length,
      p25: weightedQuantile(landedPairs, 0.25),
      p50: weightedQuantile(landedPairs, 0.5),
      p75: weightedQuantile(landedPairs, 0.75),
      unwMed: median(list.map((c) => c.landed)),
      avgP50: weightedQuantile(avgPairs, 0.5),
      avgUnw: median(list.map((c) => c.annualAvg)),
    };
  };
  const statRows = [
    buildStatRow('核心轨（L1 + L1s，含目标）', coreCards, true),
    buildStatRow('核心轨（剔目标对照）', coreExclTarget),
    buildStatRow('参考轨（含 L2 降级参考）', refCards),
    buildStatRow('参考轨 · 去掉冠军', refNoChamp),
  ];

  // 门槛敏感性（$4,000 高亮默认）
  const sensThresholds = [0, 600, 4000, 15000, 40000];
  const sensRows = sensThresholds.map((th) => {
    const sub = refCards.filter((c) => c.gmv366 >= th);
    return {
      threshold: th,
      isDefault: th === 4000,
      n: sub.length,
      p50: weightedQuantile(sub.filter((c) => c.landed != null).map((c) => [c.landed, Math.max(1, c.q366)]), 0.5),
      avgP50: weightedQuantile(sub.filter((c) => c.annualAvg != null).map((c) => [c.annualAvg, Math.max(1, c.q366)]), 0.5),
    };
  });

  // 月度趋势汇总（赛道合计 + 单款卡片）
  const trendCards = refCards.filter((c) => (c.monthly || []).length > 0).slice(0, 12);
  const season = aggregateMonthlySeries(trendCards.length ? trendCards : cards.filter((c) => (c.monthly || []).length > 0));

  // C_max 五情景（对齐模板公式：平台5%、达人15%、净利20%、广告$1.50、头程$1.00、尾程$7.99、÷(1+退货率)）
  const refP50 = statRows[2].p50 ?? statRows[0].p50;
  const dailySuggest = champIncl?.landed ? roundTo99(Math.max(champIncl.landed - 5, (champIncl.annualAvg || champIncl.landed) * 1.08)) : (step2.suggest_price ? Number(step2.suggest_price) : null);
  const promoSuggest = dailySuggest ? Math.max(19.99, Math.round((dailySuggest - 5) * 100) / 100) : null;
  const cmaxScenarios = [];
  if (champIncl?.landed) {
    cmaxScenarios.push({
      name: `冠军现价到手（${champIncl.isTarget ? '目标款本身' : champIncl.shop}）`,
      price: champIncl.landed,
      note: `按冠军当前买家实付价（标价 ${fmtUsd(champIncl.price)} + 运费 ${fmtUsd(champIncl.ship)}）`,
      highlight: false,
    });
  }
  if (champIncl?.annualAvg) {
    const avgLanded = Math.round((champIncl.annualAvg + (champIncl.ship || 0)) * 100) / 100;
    cmaxScenarios.push({
      name: '冠军全年成交均价 + 运费',
      price: avgLanded,
      note: `建议用这一行问价（366天GMV÷销量 = ${fmtUsd(champIncl.annualAvg)}，防大促/淡季现价失真）`,
      highlight: true,
    });
  }
  if (dailySuggest) {
    cmaxScenarios.push({
      name: '建议包邮日常价',
      price: dailySuggest,
      note: '包邮到手略低于冠军，全年按此价售卖时的成本上限',
      highlight: !champIncl?.annualAvg,
    });
  }
  if (promoSuggest) {
    cmaxScenarios.push({
      name: '建议大促价',
      price: promoSuggest,
      note: '大促期让利 $5 时的成本红线',
      highlight: false,
    });
  }
  if (refP50 && !cmaxScenarios.some((s) => Math.abs(s.price - refP50) < 0.3)) {
    cmaxScenarios.push({
      name: '参考轨加权中位到手价（P50）',
      price: refP50,
      note: '含 L2 参考轨价位中枢，仅作参考',
      highlight: false,
    });
  }
  const cmaxTail = 7.99;
  const cmaxTable = cmaxScenarios.map((sc) => {
    const p001 = pricingDecision({ price: sc.price, formula: 'P001' });
    return {
      ...sc,
      r8: calcCmax(sc.price, { tail: cmaxTail, returnRate: 0.08 }),
      r15: calcCmax(sc.price, { tail: cmaxTail, returnRate: 0.15 }),
      r20: calcCmax(sc.price, { tail: cmaxTail, returnRate: 0.20 }),
      p001Cny: p001.ok ? p001.p001.purchaseCny : null,
    };
  });
  const askRow = cmaxTable.find((r) => r.highlight) || cmaxTable[0] || null;
  const dailyRow = cmaxTable.find((r) => r.name === '建议包邮日常价') || askRow;

  const shipMeasured = lwRows.filter((r) => r.ship_amount != null || r.is_free_shipping === 1 || /包邮|免运费|free/i.test(String(r.ship_display || ''))).length;
  const spikeFixed = lwRows.filter((r) => r.trend_validation?.spike_detected).length;
  const tgtImgUri = fileToDataUri(targetImagePath) || findProductImage(imgDir, targetId, hdDir);
  const priceGapPct = champIncl?.price && champIncl?.annualAvg ? Math.round(((champIncl.price - champIncl.annualAvg) / champIncl.price) * 100) : null;

  return {
    styleCode, productTitle, targetId, baseDate: baseDate || longwindow.base_date || '',
    winText, tailLogistics, cmaxTail, targetSkel, tgtImgUri,
    counts, poolCount: poolRows.length, candCount: candRows.length, lwCount: lwRows.length,
    shipMeasured, spikeFixed, cards, coreCards, coreExclTarget, refCards, refExclTarget,
    champIncl, champExcl, champShare, priceGapPct,
    slowRows, poolLow50, poolLowPct, excludedRows,
    statRows, sensRows, trendCards, season,
    cmaxTable, askRow, dailyRow, dailySuggest, promoSuggest, refP50,
    fence: step1.fence || {},
  };
}

export function buildCombinedPricingReport(input) {
  const m = buildStep5Model(input);
  const renderBars = (months, values) => {
    const maxV = Math.max(1, ...values);
    const top = maxV / 0.82;
    const grid = [0, 1, 2, 3].map((i) => (maxV / 3) * i);
    const n = values.length;
    const step = 96 / Math.max(1, n);
    return `<div class="bar-wrap">
      <div class="plot">
        ${grid.map((v) => `<div class="grid-line" style="left:0;bottom:${((v / top) * 100).toFixed(2)}%"></div>`).join('')}
        ${values.map((v, i) => {
          const isPk = v === maxV && v > 0;
          return `<div class="bar-col" style="left:${(2 + step * (i + 0.5)).toFixed(2)}%"><div class="bar-val">${v > 0 ? fmtNum(v) : ''}</div><div class="bar ${isPk ? 'pk' : ''}" style="height:${Math.max(1, (v / top) * 100).toFixed(2)}%"></div><div class="bar-x">${esc(String(months[i] || '').slice(2))}</div></div>`;
        }).join('')}
      </div>
      ${grid.map((v) => `<div class="grid-lbl" style="bottom:calc(22px + ${(v / top).toFixed(4)} * (100% - 22px))">${fmtNum(Math.round(v))}</div>`).join('')}
    </div>`;
  };

  const renderDimCell = (name, d) => {
    const cls = d.ok === true ? 'dy' : d.ok === false ? 'dn' : '';
    const mark = d.ok === true ? '✓' : d.ok === false ? '✗' : '·';
    return `<span class="${cls}"><b>${name}</b> ${esc(d.label)}${mark}</span>`;
  };

  const trendHtml = m.season.months.length ? [
    `<div class="trend-card" style="border-color:#1b438c">
      <div class="trend-head"><div class="trend-meta">
        <span class="trend-badge" style="background:#1b438c">赛道合计</span>
        <span class="trend-title">参考轨 ${m.trendCards.length} 款月销量合计（EchoTik 366 天）</span>
        <div class="trend-sum">366 天合计 <b>${fmtNum(m.season.totals.reduce((a, b) => a + b, 0))}</b> 件 ｜ 峰值 <b>${esc(m.season.peakMonth)}</b>${m.champShare != null ? ` ｜ 冠军占 ${m.champShare}%` : ''}</div>
      </div></div>
      ${renderBars(m.season.months, m.season.totals)}
    </div>`,
    ...m.trendCards.map((c) => {
      const vals = m.season.months.map((mo) => Number((c.monthly || []).find((x) => String(x.month) === mo)?.sale_cnt) || 0);
      const pkIdx = vals.indexOf(Math.max(...vals));
      const pkMo = m.season.months[pkIdx] || '—';
      const col = c.track === 'anchor' ? '#12855b' : '#b3650b';
      return `<div class="trend-card" style="border-color:${col}">
        <div class="trend-head">
          ${c.imgUri ? `<img class="zm" src="${c.imgUri}" data-cap="${esc(c.shop)} · 到手 ${fmtUsd(c.landed)} · 366天 ${fmtNum(c.q366)}件" data-et="${esc(c.etUrl)}" alt="">` : ''}
          <div class="trend-meta">
            <span class="trend-badge" style="background:${col}">${esc(c.trackLabel)}</span>
            <span class="trend-title">${esc(c.shop)} · ${esc(c.title.slice(0, 76))}</span>
            <div class="trend-sum"><span class="tag t${c.track}">${esc(c.isPaid ? '已出收款锚' : c.isTarget ? '目标款' : c.grade)}</span> 366 天 <b>${fmtNum(c.q366)}</b> 件 / ${fmtUsd(c.gmv366, 0)} ｜ 峰值 ${esc(pkMo)} ｜ 上架 ${esc(c.listed)}${c.spikeDetected ? ` ｜ <span class="wn">日趋势跳变(${fmtNum(c.dailySum)})已按概览对齐</span>` : ''}</div>
            <div class="trend-price">标价 <b>${fmtUsd(c.price)}</b> ｜ 运费 <b>${fmtUsd(c.ship)}</b>（${esc(c.shipSource)}） ｜ 到手价 <b>${fmtUsd(c.landed)}</b> ｜ 全年成交均价 <b>${fmtUsd(c.annualAvg)}</b></div>
          </div>
        </div>
        ${renderBars(m.season.months, vals)}
      </div>`;
    }),
  ].join('') : '<div class="callout">本轮按防风控口径：选定 366 天区间后直读页面下方的总销量与总销售额概览，不点击导出逐月明细文件；到手价、全年成交均价与 C_max 核算不受影响。</div>';

  const html = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(m.styleCode)} · ${esc(m.productTitle || '定价决策报告')}</title>
<style>
:root{--bg:#f6f8fb;--card:#fff;--ink:#17233b;--muted:#5c6c86;--faint:#8a98ac;--border:#e2e8f0;--primary:#1b438c;--soft:#e9f0ff;--good:#12855b;--warn:#b3650b;--bad:#c93a3a;--warnbg:#fff6e6}
*{box-sizing:border-box;min-width:0}body{margin:0;background:var(--bg);color:var(--ink);font-family:"PingFang SC","Microsoft YaHei","Noto Sans SC",sans-serif;line-height:1.65;font-size:14px}
.wrap{max-width:1200px;margin:0 auto;padding:24px 18px 80px}
header{background:linear-gradient(135deg,#17346b,#2456a8);color:#fff;border-radius:14px;padding:26px 30px;margin-bottom:16px}
header h1{margin:0 0 6px;font-size:24px;line-height:1.3}header .sub{opacity:.92;font-size:13.5px}
.meta{margin-top:13px;display:flex;flex-wrap:wrap;gap:8px}.meta span{background:rgba(255,255,255,.15);padding:4px 11px;border-radius:18px;font-size:12px}
.toolbar{display:flex;gap:10px;flex-wrap:wrap;margin:0 0 16px}
.toolbar button{cursor:pointer;border:1px solid var(--border);background:var(--card);color:var(--primary);border-radius:8px;padding:7px 14px;font-size:12.5px;min-height:34px}
details.step{border:1px solid var(--border);border-radius:12px;margin-bottom:14px;background:var(--card);overflow:hidden}
details.step summary{cursor:pointer;padding:15px 19px;font-weight:600;font-size:15.5px;list-style:none;display:flex;align-items:center;gap:10px;background:#fafcff}
details.step summary::-webkit-details-marker{display:none}
details.step[open] summary{border-bottom:1px solid var(--border)}
.arrow{display:inline-block;transition:transform .2s;color:var(--primary)}details.step[open] .arrow{transform:rotate(90deg)}
.shap{color:var(--primary)}.body{padding:18px 20px}
.card{background:#fff;border:1px solid var(--border);border-radius:10px;padding:17px 19px;margin:14px 0}
h2{font-size:16px;margin:0 0 6px;display:flex;align-items:center;gap:9px}
h3{font-size:14.5px;color:var(--primary);margin:17px 0 7px}
.n{background:var(--primary);color:#fff;border-radius:6px;padding:1px 7px;font-size:12px}
.desc{color:var(--muted);font-size:12.5px;margin:5px 0 12px}
table{width:100%;border-collapse:collapse;font-size:12.5px;margin:10px 0}
th,td{border:1px solid var(--border);padding:7px 9px;text-align:left;vertical-align:top}th{background:var(--soft);color:var(--primary);white-space:nowrap}
td.num,th.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}.small{font-size:11.5px;color:var(--muted)}
tr.hl td{background:#f2fbf7}
.callout{border-left:4px solid var(--primary);background:var(--soft);padding:10px 13px;border-radius:6px;margin:11px 0}
.callout.warn{border-color:var(--warn);background:var(--warnbg)}.callout.bad{border-color:var(--bad);background:#fdf0f0}.callout.good{border-color:var(--good);background:#f2fbf7}
.formula{background:#f7f9fc;border:1px dashed var(--border);border-radius:8px;padding:12px 15px;font-family:ui-monospace,Consolas,monospace;font-size:12.5px;white-space:pre-wrap;margin:11px 0}
.chain{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px;margin:12px 0}
.node{background:var(--soft);border-radius:9px;padding:11px 13px}.node .t{font-size:12px;color:var(--muted)}
.node .v{font-size:20px;font-weight:700;color:var(--primary);margin:3px 0;font-variant-numeric:tabular-nums}.node .d{font-size:11px;color:var(--faint)}
.scroll{overflow-x:auto}
.tag{display:inline-block;font-size:11px;font-weight:700;padding:1px 7px;border-radius:8px;color:#fff;white-space:nowrap}
.tanchor{background:#12855b}.tvisual{background:#2f9e6e}.tdegraded{background:#b3650b}.tobserve{background:#7b8aa0}
.x{color:#c93a3a;font-weight:600}.ok{color:#12855b;font-weight:600}.wn{color:#b3650b;font-weight:600}
.tgt{display:flex;gap:18px;align-items:flex-start;flex-wrap:wrap}.tgt>div{flex:1;min-width:260px}.tgt img{width:170px;height:230px;object-fit:contain;border-radius:10px;border:1px solid #e2e8f0;background:#fff}
.filters{display:flex;flex-wrap:wrap;gap:8px;margin:10px 0 14px}.filters button{cursor:pointer;border:1px solid var(--border);background:#fff;color:var(--primary);border-radius:18px;padding:6px 13px;font-size:12.5px;min-height:34px}
.filters button.on{background:var(--primary);color:#fff;border-color:var(--primary)}
.gal{display:grid;grid-template-columns:repeat(auto-fill,minmax(265px,1fr));gap:12px}
.pc{border:1px solid var(--border);border-radius:10px;background:#fff;overflow:hidden;display:flex;flex-direction:column}
.pc.canchor,.pc.cvisual{border:2px solid #12855b}.pc.cdegraded{border-color:#e7c39a}
.pc .pic{position:relative;background:#fff;height:245px;display:flex;align-items:center;justify-content:center;border-bottom:1px solid var(--border)}
.pc .pic img{max-width:100%;max-height:245px;object-fit:contain}
.pc .no{position:absolute;left:6px;top:6px;background:rgba(23,35,59,.85);color:#fff;font-size:11px;padding:1px 6px;border-radius:6px}
.pc .pic .tag{position:absolute;right:6px;top:6px}
.pc .bd{padding:9px 11px;font-size:12px;line-height:1.55;flex:1}
.pc .cn{font-weight:700;font-size:13px;color:var(--ink)}.pc .en{color:var(--faint);font-size:11px;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
.dims{display:grid;grid-template-columns:1fr 1fr;gap:3px 8px;margin:6px 0;background:#f8fafc;border-radius:6px;padding:5px 7px}.dims span{font-size:11.5px}.dims b{font-weight:600;color:var(--muted)}
.dy{color:#12855b}.dn{color:#c93a3a}
.src{font-size:11px;font-weight:700;color:#1b438c;margin-top:6px;border-top:1px dashed var(--border);padding-top:4px}
.kv{display:grid;grid-template-columns:auto 1fr;gap:1px 8px;margin:3px 0}.kv dt{color:var(--muted)}.kv dd{margin:0;text-align:right;font-variant-numeric:tabular-nums}
.spark{display:flex;align-items:flex-end;gap:2px;height:40px;margin-top:6px;border-bottom:1px solid #e2e8f0}.spark i{flex:1;background:#1b438c;border-radius:2px 2px 0 0;min-height:1px}
.spark-x{display:flex;justify-content:space-between;font-size:10px;color:var(--faint)}
.why{margin-top:6px;font-size:11.5px;color:var(--muted)}
.rv{display:flex;gap:6px;padding:8px 11px;border-top:1px solid var(--border);background:#fafbfc}
.rv button{flex:1;cursor:pointer;border:1px solid var(--border);background:#fff;border-radius:7px;padding:6px 0;font-size:12px;min-height:34px}
.rv button.on[data-v='同意']{background:#12855b;color:#fff;border-color:#12855b}.rv button.on[data-v='不同意']{background:#c93a3a;color:#fff;border-color:#c93a3a}.rv button.on[data-v='待定']{background:#b3650b;color:#fff;border-color:#b3650b}
.rvbar{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin:8px 0}.rvbar button{cursor:pointer;border:1px solid var(--primary);background:var(--primary);color:#fff;border-radius:8px;padding:7px 14px;font-size:12.5px;min-height:34px}
#rvstat{font-size:12.5px;color:var(--muted)}
.trend-card{border:1.5px solid #2f9e6e;border-radius:12px;padding:14px 16px;margin:14px 0;background:#fbfefc;overflow:hidden}
.trend-head{display:flex;align-items:center;gap:12px;margin-bottom:12px;flex-wrap:wrap}
.trend-head img{width:96px;height:128px;object-fit:contain;border:1px solid #e2e8f0;border-radius:10px;background:#fff;flex-shrink:0}
.trend-meta{min-width:0;flex:1}
.trend-badge{display:inline-block;background:#1a9e6b;color:#fff;font-size:11px;font-weight:700;border-radius:999px;padding:2px 9px;margin-right:7px;vertical-align:middle}
.trend-title{font-weight:700;font-size:14px;color:#17233b}.trend-sum{font-size:12px;color:#5c6c86;margin-top:2px}
.trend-price{margin-top:4px;font-size:12.5px;color:#17233b;background:#f3f6fb;border-radius:6px;padding:3px 8px;display:inline-block}.trend-price b{color:#1b438c}
.bar-wrap{position:relative;padding-left:42px;padding-bottom:22px;height:170px;border-bottom:1px solid #e2e8f0}
.grid-line{position:absolute;left:42px;right:0;border-top:1px dashed #e8edf3}
.grid-lbl{position:absolute;left:0;width:38px;text-align:right;font-size:10px;color:#8a98ac;transform:translateY(50%)}
.plot{position:absolute;left:42px;right:0;top:0;bottom:22px}
.bar-col{position:absolute;bottom:0;width:6.3%;height:100%;display:flex;flex-direction:column;align-items:center;justify-content:flex-end;transform:translateX(-50%)}
.bar-val{font-size:10px;color:#33415c;margin-bottom:2px;white-space:nowrap}
.bar{width:70%;background:#1b438c;border-radius:3px 3px 0 0;min-height:1px}.bar.pk{background:#c93a3a}
.bar-x{position:absolute;bottom:-20px;font-size:10px;color:#5c6c86;white-space:nowrap}
img.zm{cursor:zoom-in}
#lb{position:fixed;inset:0;background:rgba(10,16,30,.88);display:none;align-items:center;justify-content:center;flex-direction:column;z-index:9999;cursor:zoom-out;padding:16px}
#lb.on{display:flex}#lb img{max-width:92vw;max-height:80vh;width:auto;height:80vh;object-fit:contain;background:#fff;border-radius:8px}
#lb .cap{color:#fff;font-size:14px;margin-top:10px;text-align:center}#lb a{color:#9cc3ff;margin:0 6px}
#lb .nav{position:absolute;top:50%;transform:translateY(-50%);font-size:40px;color:#fff;background:none;border:0;cursor:pointer;padding:10px 18px}#lb .pv{left:6px}#lb .nx{right:6px}
@media(max-width:760px){.wrap{padding:14px 10px 50px}header{padding:18px}header h1{font-size:21px}.body{padding:12px}.card{padding:13px}}
@media print{.toolbar,.rv,.rvbar{display:none}body{background:#fff}}
</style></head><body><div class="wrap">

<header>
  <h1>${esc(m.styleCode)} · ${esc(m.productTitle || '定价决策报告')} · 定价决策报告</h1>
  <div class="sub">EchoTik 366 天全链路：多路相似召回 → 家族聚合与形态硬筛 → 366 天总销售额/趋势与实测运费 → 四维骨架分级 → 跟随爆款定价</div>
  <div class="meta">
    <span>基准日：${esc(m.baseDate || '—')}</span>
    <span>时间窗：${esc(m.winText)}</span>
    <span>召回池：${m.poolCount || m.lwCount} 款</span>
    <span>366天补数：${m.lwCount} 款</span>
    <span>实测运费：${m.shipMeasured}/${m.lwCount}</span>
    <span>核心轨 / 参考轨：${m.coreCards.length} / ${m.cards.filter((c) => c.track === 'degraded').length}</span>
  </div>
</header>

<div class="callout"><b>结论：</b>${m.champIncl
  ? `当前锚点为 <b>${esc(m.champIncl.shop)}</b>（商品 ID ${esc(m.champIncl.id)}，366 天销量 <b>${fmtNum(m.champIncl.q366)} 件</b> / GMV <b>${fmtUsd(m.champIncl.gmv366, 0)}</b>，现价 ${fmtUsd(m.champIncl.price)} + 运费 ${fmtUsd(m.champIncl.ship)} = 到手 <b>${fmtUsd(m.champIncl.landed)}</b>），全年真实成交均价 <b>${fmtUsd(m.champIncl.annualAvg)}</b>。<b>建议：包邮日常价 ${fmtUsd(m.dailySuggest)}，大促 ${fmtUsd(m.promoSuggest)}；成本上限按「${esc(m.askRow?.name || '')}」算 ${fmtUsd(m.askRow?.r20)} ～ ${fmtUsd(m.askRow?.r8)}（退货全损 20% → 8%，P001 采购上限约 ¥${m.askRow?.p001Cny ?? '—'}）。</b>`
  : '尚未形成有效定价锚点，请先补齐竞品 366 天数据或填入已出收款同款 ID。'}</div>

<div class="callout warn"><b>数据口径说明（纯 EchoTik 路线）：</b>本报告全部销量、销售额与运费取自 <b>EchoTik 366 天详情页及 SSR 运费字段</b>（实测 ${m.shipMeasured}/${m.lwCount} 款），不依赖 TikTok 美国站直接抓取。EchoTik 销售额是否含运费未知，全年成交均价按「不含运费」处理，标「待确认」。${m.spikeFixed ? ` 本轮检测到 <b>${m.spikeFixed} 款</b> EchoTik 日趋势存在历史跳变，已自动按页面概览总销量对齐。` : ''}</div>

<div class="callout ${m.coreExclTarget.length === 0 || (m.champShare != null && m.champShare >= 70) ? 'bad' : ''}"><b>单款依赖：</b>通过严格同款门槛（核心轨 L1/L1s）的共 <b>${m.coreCards.length} 款</b>（其中非目标竞品 <b>${m.coreExclTarget.length} 款</b>${m.coreExclTarget.length === 0 ? '，当前核心轨仅剩目标款自身，属自我验证警告' : ''}）。加上 ${m.cards.filter((c) => c.track === 'degraded').length} 款弱相似（参考轨 L2）一起看，冠军仍占总销量的 <b>${m.champShare != null ? `${m.champShare}%` : '—'}</b>。</div>

<div class="callout warn"><b>价格口径：</b>数据基准日 ${esc(m.baseDate || '—')}。${m.champIncl ? `冠军现价 ${fmtUsd(m.champIncl.price)}、运费 ${fmtUsd(m.champIncl.ship)}（${esc(m.champIncl.shipSource)}）；EchoTik 全年成交均价 ${fmtUsd(m.champIncl.annualAvg)}${m.priceGapPct != null && m.priceGapPct > 10 ? `，比现价低 ${m.priceGapPct}%，说明全年大部分时间在打折或用券` : ''}。` : ''}<b>若处于淡季或大促节点，当前标价不代表全年稳定成交价，问价请以「全年成交均价」行作为保守基准。</b></div>

${renderAiAnalysisHtml(input.aiAnalysis, { accent: '#1b438c', bg: '#f0f5ff', border: '#c5d7fb' })}

<div class="toolbar">
  <button data-a="all">全部展开</button>
  <button data-a="none">全部收起</button>
  <button onclick="window.print()">打印 / 存 PDF</button>
</div>

<div class="card"><h2><span class="n">00</span>决策链一览</h2>
  <div class="chain">
    <div class="node"><div class="t">多路召回池</div><div class="v">${m.poolCount || m.lwCount}</div><div class="d">原款相似 + 轻量图搜 + 核心词</div></div>
    <div class="node"><div class="t">366 天补数</div><div class="v">${m.lwCount}</div><div class="d">实测运费 ${m.shipMeasured}/${m.lwCount}</div></div>
    <div class="node"><div class="t">核心轨 / 参考轨</div><div class="v">${m.coreCards.length} / ${m.cards.filter((c) => c.track === 'degraded').length}</div><div class="d">非目标核心竞品 ${m.coreExclTarget.length} 款</div></div>
    <div class="node"><div class="t">冠军到手 / 均价</div><div class="v">${fmtUsd(m.champIncl?.landed)}</div><div class="d">全年成交均价 ${fmtUsd(m.champIncl?.annualAvg)}</div></div>
    <div class="node"><div class="t">建议日常价</div><div class="v">${fmtUsd(m.dailySuggest)}</div><div class="d">大促参考 ${fmtUsd(m.promoSuggest)}</div></div>
    <div class="node"><div class="t">问价 C_max (20%→8%)</div><div class="v">${m.askRow ? `${fmtUsd(m.askRow.r20, 1)}–${fmtUsd(m.askRow.r8, 1)}` : '—'}</div><div class="d">P001 上限 ¥${m.askRow?.p001Cny ?? '—'}</div></div>
  </div>
  <div class="tgt">
    ${m.tgtImgUri ? `<img class="zm" src="${m.tgtImgUri}" data-cap="目标款 ${esc(m.styleCode)} · ID ${esc(m.targetId)}" data-et="https://echotik.live/products/${esc(m.targetId)}" alt="目标款">` : ''}
    <div>
      <h3 style="margin-top:0">目标款四维骨架与打分规则（${esc(m.styleCode)} · ID ${esc(m.targetId)}）</h3>
      <table style="width:auto;min-width:380px">
        <tr><th>${esc(m.targetSkel.profile.dims[0].label)}</th><td>${esc(m.targetSkel.neck)}</td></tr>
        <tr><th>${esc(m.targetSkel.profile.dims[1].label)}</th><td>${esc(m.targetSkel.sleeve)}</td></tr>
        <tr><th>${esc(m.targetSkel.profile.dims[2].label)}</th><td><b>${esc(m.targetSkel.silhouette)}</b>（关键项）</td></tr>
        <tr><th>${esc(m.targetSkel.profile.dims[3].label)}</th><td>${esc(m.targetSkel.length)}</td></tr>
        <tr><th>花型 / 前提</th><td>${esc(m.targetSkel.pattern)}</td></tr>
      </table>
      <div class="small">打分规则：4/4 或 3/4 仅差袖型 = <b>L1 同款</b>；其余 3/4 = <b>L1s</b>；2/4 = <b>L2 参考轨</b>；≤1/4 = <b>L3 剔除</b>。门槛：EchoTik 366 天总销售额 ≥ <b>$4,000</b>。</div>
    </div>
  </div>
</div>

<details class="step" open><summary><span class="arrow">▶</span><span class="shap">步骤 1</span>竞品召回、四维骨架打分与门槛筛选</summary><div class="body">
  <div class="card"><h2><span class="n">01</span>清洗漏斗</h2>
    <div class="chain">
      <div class="node"><div class="t">EchoTik 召回池</div><div class="v">${m.poolCount || m.lwCount}</div><div class="d">原款相似 + 轻量图搜 + 核心词去重</div></div>
      <div class="node"><div class="t">形态硬筛</div><div class="v">${m.candCount || m.lwCount}</div><div class="d">家族聚合 + 排除非${esc(m.targetSkel.profile.categoryLabel)}/套装</div></div>
      <div class="node"><div class="t">366 天补数</div><div class="v">${m.counts.in ?? m.lwCount}</div><div class="d">前置跳过不可达死款与 L3</div></div>
      <div class="node"><div class="t">L0 非零销量</div><div class="v">${m.counts.after_L0 ?? '—'}</div><div class="d">剔除 366 天零销款</div></div>
      <div class="node"><div class="t">L1 $4,000 门槛</div><div class="v">${m.counts.after_L1 ?? '—'}</div><div class="d">366 天销售额 ≥ $4,000</div></div>
      <div class="node"><div class="t">L3 价格离群</div><div class="v">${m.counts.after_L3 ?? '—'}</div><div class="d">对数 IQR 围栏${m.fence.low != null ? ` [$${Number(m.fence.low).toFixed(2)}, $${Number(m.fence.high).toFixed(2)}]` : ''}</div></div>
      <div class="node"><div class="t">L4 同图去重</div><div class="v">${m.counts.after_L4 ?? '—'}</div><div class="d">同图转观察池不删除</div></div>
      <div class="node"><div class="t">核心轨 / 参考轨</div><div class="v">${m.coreCards.length} / ${m.cards.filter((c) => c.track === 'degraded').length}</div><div class="d">待目视 ${m.cards.filter((c) => c.track === 'visual').length} · 观察 ${m.cards.filter((c) => c.track === 'observe').length}</div></div>
    </div>
  </div>

  <div class="card"><h2><span class="n">02</span>竞品高清卡片复核（共 ${m.cards.length} 款 · 点击主图放大 · 底部人工复核）</h2>
    <div class="desc">每张卡片含<b>四维骨架 ✓ / ✗ 打分</b>与 <b>EchoTik 366 天数据</b>（含迷你月销柱状图）。点击图片放大（← → 切换，Esc 关闭）。底部可点「同意 / 不同意 / 待定」，结果自动存在当前浏览器，点「复制复核结果」可粘贴到表格。</div>
    <div class="filters" id="filters">
      <button class="on" data-f="all">全部 (${m.cards.length})</button>
      <button data-f="anchor">核心轨 (${m.coreCards.length})</button>
      <button data-f="visual">视觉待目视 (${m.cards.filter((c) => c.track === 'visual').length})</button>
      <button data-f="degraded">参考轨 L2 (${m.cards.filter((c) => c.track === 'degraded').length})</button>
      <button data-f="observe">观察池 (${m.cards.filter((c) => c.track === 'observe').length})</button>
    </div>
    <div class="rvbar"><button id="rvcopy">复制复核结果</button><span id="rvstat">尚未标记</span></div>
    <div class="gal" id="gal">
      ${m.cards.map((c, idx) => {
        const sparkMax = Math.max(1, ...(c.monthly || []).map((x) => Number(x.sale_cnt) || 0));
        return `<div class="pc c${c.track}" data-track="${c.track}" data-id="${esc(c.id)}" data-cn="${esc(c.shop)} · ${esc(c.title.slice(0, 40))}" data-lvl="${esc(c.grade)}">
          <div class="pic">
            <span class="no">#${idx + 1}</span>
            <span class="tag t${c.track}">${esc(c.isPaid ? '已出收款锚' : c.isTarget ? '目标款' : c.grade)}</span>
            ${c.imgUri ? `<img class="zm" src="${c.imgUri}" data-cap="#${idx + 1} ${esc(c.shop)} · 到手 ${fmtUsd(c.landed)} · 366天 ${fmtNum(c.q366)}件 · ID ${esc(c.id)}" data-et="${esc(c.etUrl)}" alt="">` : '<span class="small">无本地封面</span>'}
          </div>
          <div class="bd">
            <div class="cn">${esc(c.shop)} · 到手 ${fmtUsd(c.landed)}</div>
            <div class="en" title="${esc(c.title)}">${esc(c.title)}</div>
            <div class="dims">
              ${renderDimCell(m.targetSkel.profile.dims[0].label, c.dims.neck)}
              ${renderDimCell(m.targetSkel.profile.dims[1].label, c.dims.sleeve)}
              ${renderDimCell(m.targetSkel.profile.dims[2].label, c.dims.silhouette)}
              ${renderDimCell(m.targetSkel.profile.dims[3].label, c.dims.length)}
            </div>
            <div class="src">EchoTik 366 天数据</div>
            <dl class="kv">
              <dt>现价 / 运费</dt><dd>${fmtUsd(c.price)} / ${fmtUsd(c.ship)}</dd>
              <dt>366 天销量 / GMV</dt><dd><b>${fmtNum(c.q366)} 件</b> / ${fmtUsd(c.gmv366, 0)}</dd>
              <dt>全年成交均价</dt><dd><b>${fmtUsd(c.annualAvg)}</b></dd>
              <dt>运费口径 / 上架</dt><dd>${esc(c.shipSource)} · ${esc(c.listed)}</dd>
              ${c.vd != null ? `<dt>视觉距离 dHash</dt><dd>vd = ${c.vd}</dd>` : ''}
            </dl>
            ${c.monthly.length ? `<div class="spark">${c.monthly.map((x) => `<i style="height:${Math.max(4, Math.round(((Number(x.sale_cnt) || 0) / sparkMax) * 100))}%" title="${esc(x.month)}: ${fmtNum(x.sale_cnt)}件"></i>`).join('')}</div><div class="spark-x"><span>${esc(String(c.monthly[0].month || '').slice(2))}</span><span>${esc(String(c.monthly.at(-1).month || '').slice(2))}</span></div>` : ''}
            ${c.reason ? `<div class="why">判定：${esc(c.reason)}</div>` : ''}
          </div>
          <div class="rv">
            <button data-v="同意">同意</button>
            <button data-v="不同意">不同意</button>
            <button data-v="待定">待定</button>
          </div>
        </div>`;
      }).join('')}
    </div>
    ${m.excludedRows.length ? `<h3>形态筛 / L3 直接剔除的代表款（展示前 ${m.excludedRows.length} 款）</h3>
    <div class="scroll"><table><thead><tr><th>商品 ID</th><th>商品标题</th><th class="num">现价</th><th class="num">90天销量</th><th>剔除原因</th></tr></thead><tbody>
      ${m.excludedRows.map((r) => `<tr><td><a href="https://echotik.live/products/${esc(r.id)}" target="_blank">${esc(r.id)}</a></td><td>${esc(r.title.slice(0, 72))}</td><td class="num">${fmtUsd(r.price)}</td><td class="num">${fmtNum(r.q90)}</td><td class="small">${esc(r.reason)}</td></tr>`).join('')}
    </tbody></table></div>` : ''}
  </div>

  <div class="card"><h2><span class="n">03</span>卖不动的同款（未过 $4,000 门槛或 90 天低销）</h2>
    <div class="desc">形态相近但几乎不出单的款，用于检验赛道供给是否拥挤、是不是只有极少数头部在卖。</div>
    <div class="scroll"><table><thead><tr><th>商品 ID</th><th>店铺 / 款式</th><th class="num">价格</th><th class="num">销量</th><th>来源与原因</th></tr></thead><tbody>
      ${m.slowRows.length ? m.slowRows.map((r) => `<tr><td><a href="https://echotik.live/products/${esc(r.id)}" target="_blank">${esc(r.id)}</a></td><td>${esc(r.shop)} · ${esc(r.title.slice(0, 56))}</td><td class="num">${fmtUsd(r.price)}</td><td class="num">${r.q366 != null ? `${fmtNum(r.q366)}（366天）` : `${fmtNum(r.q90)}（90天）`}</td><td class="small">${esc(r.source)}</td></tr>`).join('') : '<tr><td colspan="5" class="small">本轮召回候选均达门槛或未发现低销同款。</td></tr>'}
    </tbody></table></div>
    ${m.poolCount ? `<div class="callout"><b>候选池层面：</b>全部 ${m.poolCount} 个召回商品中，<b>${m.poolLow50} 个（${m.poolLowPct}%）</b>近 90 天销量不到 50 件。</div>` : ''}
  </div>

  <div class="card"><h2><span class="n">04</span>价格统计（到手价 = EchoTik 现价 + 运费）</h2>
    <div class="scroll"><table><thead><tr><th>样本组</th><th class="num">款数</th><th class="num">到手价 P25</th><th class="num">P50</th><th class="num">P75</th><th class="num">到手价未加权中位数</th><th class="num">成交均价 P50</th><th class="num">成交均价未加权中位数</th></tr></thead><tbody>
      ${m.statRows.map((s) => `<tr class="${s.highlight ? 'hl' : ''}"><td>${s.highlight ? `<b>${esc(s.label)}</b>` : esc(s.label)}</td><td class="num">${s.n}</td><td class="num">${fmtUsd(s.p25)}</td><td class="num"><b>${fmtUsd(s.p50)}</b></td><td class="num">${fmtUsd(s.p75)}</td><td class="num">${fmtUsd(s.unwMed)}</td><td class="num"><b>${fmtUsd(s.avgP50)}</b></td><td class="num">${fmtUsd(s.avgUnw)}</td></tr>`).join('')}
    </tbody></table></div>
    <div class="small">P25 / P50 / P75 按 366 天销量加权；全年成交均价 = 366 天 GMV ÷ 366 天销量。</div>
  </div>

  <div class="card"><h2><span class="n">05</span>门槛敏感性（含参考轨，不同 366 天销售额门槛下的 P50）</h2>
    <div class="scroll"><table><thead><tr><th>门槛 ≥</th><th class="num">款数</th><th class="num">到手价 P50</th><th class="num">成交均价 P50</th></tr></thead><tbody>
      ${m.sensRows.map((s) => `<tr class="${s.isDefault ? 'hl' : ''}"><td>$${s.threshold.toLocaleString()}${s.isDefault ? '（默认）' : ''}</td><td class="num">${s.n}</td><td class="num"><b>${fmtUsd(s.p50)}</b></td><td class="num">${fmtUsd(s.avgP50)}</td></tr>`).join('')}
    </tbody></table></div>
  </div>
</div></details>

<details class="step" open><summary><span class="arrow">▶</span><span class="shap">步骤 2</span>到手价与销售趋势</summary><div class="body">
  <div class="card"><h2><span class="n">01</span>定价样本逐款明细（${m.refCards.length} 款）</h2>
    <div class="formula">到手价 = EchoTik 现价 + 详情页 SSR 运费（包邮 = $0）
全年成交均价 = EchoTik 366 天销售额 ÷ 366 天销量</div>
    <div class="scroll"><table><thead><tr><th>图</th><th>商品</th><th>分级 / 轨道</th><th class="num">现价</th><th class="num">运费</th><th class="num">到手价</th><th class="num">366 天销量</th><th class="num">366 天销售额</th><th class="num">成交均价</th><th>上架</th><th>运费来源</th></tr></thead><tbody>
      ${m.refCards.map((c) => `<tr class="${c.id === m.champIncl?.id ? 'hl' : ''}">
        <td>${c.imgUri ? `<img class="zm" src="${c.imgUri}" style="width:44px;height:56px;object-fit:contain" data-cap="${esc(c.shop)} · 到手 ${fmtUsd(c.landed)}" data-et="${esc(c.etUrl)}" alt="">` : '—'}</td>
        <td><a href="${esc(c.etUrl)}" target="_blank">${esc(c.shop)} · ${esc(c.title.slice(0, 48))}</a><div class="small">${esc(c.id)}</div></td>
        <td><span class="tag t${c.track}">${esc(c.isPaid ? '已出收款锚' : c.isTarget ? '目标款' : c.grade)}</span><div class="small">${esc(c.trackLabel)}</div></td>
        <td class="num">${fmtUsd(c.price)}</td>
        <td class="num">${fmtUsd(c.ship)}</td>
        <td class="num"><b>${fmtUsd(c.landed)}</b></td>
        <td class="num">${fmtNum(c.q366)}</td>
        <td class="num">${fmtUsd(c.gmv366, 0)}</td>
        <td class="num"><b>${fmtUsd(c.annualAvg)}</b></td>
        <td>${esc(c.listed)}</td>
        <td class="small">${esc(c.shipSource)}</td>
      </tr>`).join('')}
    </tbody></table></div>
  </div>
  <div class="card"><h2><span class="n">02</span>每月销售趋势（EchoTik 366 天）</h2>
    ${trendHtml}
  </div>
</div></details>

<details class="step" open><summary><span class="arrow">▶</span><span class="shap">整合决策</span>跟随爆款定价与 Go / No-Go</summary><div class="body">
  <div class="card"><h2><span class="n">01</span>定价推导</h2>
    <div class="chain">
      <div class="node"><div class="t">冠军到手价</div><div class="v">${fmtUsd(m.champIncl?.landed)}</div><div class="d">全年均价 ${fmtUsd(m.champIncl?.annualAvg)}</div></div>
      <div class="node"><div class="t">建议包邮日常价</div><div class="v">${fmtUsd(m.dailySuggest)}</div><div class="d">大促参考 ${fmtUsd(m.promoSuggest)}</div></div>
      <div class="node"><div class="t">问价 C_max (退货20%→8%)</div><div class="v">${m.askRow ? `${fmtUsd(m.askRow.r20)}–${fmtUsd(m.askRow.r8)}` : '—'}</div><div class="d">含头程前出厂价上限</div></div>
      <div class="node"><div class="t">公司 P001 参考上限</div><div class="v">${m.askRow?.p001Cny != null ? `¥${m.askRow.p001Cny}` : '—'}</div><div class="d">对应 ${fmtUsd(m.askRow?.price)} 售价</div></div>
    </div>
    <div class="formula">C_max = [P × (1 − 平台 5% − 达人 15% − 净利 20%) − 广告 $1.50] ÷ (1 + 退货率) − 物流（头程 $1.00 + 尾程 $7.99）
退货按全损计（不能二次销售）；基准 8%，敏感性 15% / 20%；附列公司 P001 采购上限（¥）作双口径对照</div>
    <div class="scroll"><table><thead><tr><th>情景</th><th class="num">售价 P</th><th class="num">退货 8%</th><th class="num">退货 15%</th><th class="num">退货 20%</th><th class="num">P001 上限(¥)</th><th>说明</th></tr></thead><tbody>
      ${m.cmaxTable.map((c) => `<tr class="${c.highlight ? 'hl' : ''}"><td>${c.highlight ? `<b>${esc(c.name)}</b>` : esc(c.name)}</td><td class="num"><b>${fmtUsd(c.price)}</b></td><td class="num">${c.highlight ? `<b>${fmtUsd(c.r8)}</b>` : fmtUsd(c.r8)}</td><td class="num">${fmtUsd(c.r15)}</td><td class="num">${fmtUsd(c.r20)}</td><td class="num"><b>${c.p001Cny != null ? `¥${c.p001Cny}` : '—'}</b></td><td>${c.highlight ? `<b>${esc(c.note)}</b>` : esc(c.note)}</td></tr>`).join('')}
    </tbody></table></div>
    ${m.askRow ? `<div class="callout warn"><b>问价区间：</b>建议拿 <b>${fmtUsd(m.askRow.r20)} ～ ${fmtUsd(m.askRow.r8)}</b>（出厂价上限）去问至少 3 家工厂；按包邮日常价 ${fmtUsd(m.dailyRow?.price)} 卖，出厂价红线需压在 <b>${fmtUsd(m.dailyRow?.r8)}</b> 以内。<b>口径提醒：</b>EchoTik 全年均价是否含运费待确认，若已含运费则 C_max 需再下浮约 $4–5。</div>` : ''}
  </div>

  <div class="card"><h2><span class="n">02</span>Go / No-Go 判定</h2>
    <div class="formula">C_max ≥ 做好一件的品质成本 → GO；C_max &lt; 品质成本 → NO-GO（绝不降品质凑成本）</div>
    <div class="callout warn"><b>当前状态：待供应链报价定案${m.askRow && m.askRow.r8 < 8 ? '（成本空间偏紧，注意 No-Go 风险）' : ''}。</b>请按目标款四维骨架（${esc(m.targetSkel.neck)} / ${esc(m.targetSkel.sleeve)} / ${esc(m.targetSkel.silhouette)} / ${esc(m.targetSkel.length)}）向供应链核实真实品质出厂价。</div>
    <div class="callout"><b>需求面拆解：</b>① 核心同款（L1/L1s）共 <b>${m.coreCards.length} 款</b>（非目标 ${m.coreExclTarget.length} 款），参考轨（含 L2）共 <b>${m.refCards.length} 款</b>，冠军占总销量 <b>${m.champShare != null ? `${m.champShare}%` : '—'}</b>。② 冠军 366 天销量 <b>${fmtNum(m.champIncl?.q366)} 件</b> / 销售额 <b>${fmtUsd(m.champIncl?.gmv366, 0)}</b>。③ 卖不动同款表记录了 <b>${m.slowRows.length} 款</b>低销对照，评估是否存在“单款独大、其余不动”风险。</div>
    <div class="callout good"><b>上架时机建议：</b>${esc(m.season.launchAdvice)}</div>
  </div>

  <div class="card"><h2><span class="n">03</span>来源与诚实边界</h2>
    <div class="callout"><b>数据来源：</b>全部召回候选、366 天销量/销售额、逐月趋势与详情页 SSR 运费均取自 <b>EchoTik</b>（基准日 ${esc(m.baseDate || '—')}，时间窗 ${esc(m.winText)}），由工作台第五步自动清洗与核算；全部数字可在导出的 Excel（4 张工作表）中复算。</div>
    <div class="callout warn"><b>已知局限：</b>① 本轮未抓取 TikTok Shop 美国站前台页面（无 TK 一手划线价、累计已售对账与评论星级）。② EchoTik 销量与 GMV 为第三方估算值，且 GMV 是否含运费待确认。③ 四维骨架打分基于商品标题、标签与视觉距离自动判定，边界款请通过上方卡片「同意 / 不同意 / 待定」人工复核。④ 平台 5%、达人 15%、广告 $1.50、尾程 $7.99 为通用模型假设，定版前请以实际卖家后台账单复核。</div>
  </div>
</div></details>

<div id="lb"><button class="nav pv" aria-label="上一张">‹</button><img alt=""><div class="cap"></div><button class="nav nx" aria-label="下一张">›</button></div>
</div>
<script>
{
const $=(id)=>document.getElementById(id);
const key='tkf_s5_review_'+${JSON.stringify(m.styleCode || m.targetId)};
const st=JSON.parse(localStorage.getItem(key)||'{}');
const cards=[...document.querySelectorAll('#gal .pc')];
const paint=()=>{
  cards.forEach(c=>{const v=st[c.dataset.id];c.querySelectorAll('.rv button').forEach(b=>b.classList.toggle('on',b.dataset.v===v));});
  const vals=Object.values(st);
  $('rvstat').textContent=vals.length?('已复核 '+vals.length+' / '+cards.length+'（同意 '+vals.filter(x=>x==='同意').length+'，不同意 '+vals.filter(x=>x==='不同意').length+'，待定 '+vals.filter(x=>x==='待定').length+'）'):'尚未标记';
};
cards.forEach(c=>c.querySelectorAll('.rv button').forEach(b=>b.onclick=()=>{const id=c.dataset.id;if(st[id]===b.dataset.v)delete st[id];else st[id]=b.dataset.v;localStorage.setItem(key,JSON.stringify(st));paint();}));
paint();
$('rvcopy').onclick=async()=>{
  const L=['商品ID\\t款式\\t系统分级\\t轨道\\t人工判断'];
  cards.forEach(c=>L.push([c.dataset.id,c.dataset.cn,c.dataset.lvl,c.dataset.track,st[c.dataset.id]||''].join('\\t')));
  try{await navigator.clipboard.writeText(L.join('\\n'));$('rvstat').textContent='已复制 '+cards.length+' 行，可直接粘贴到表格';}
  catch{$('rvstat').textContent='浏览器不允许剪贴板复制，请在桌面浏览器中打开';}
};
document.querySelectorAll('#filters button').forEach(b=>b.onclick=()=>{
  document.querySelectorAll('#filters button').forEach(x=>x.classList.toggle('on',x===b));
  const f=b.dataset.f;
  cards.forEach(c=>{c.style.display=(f==='all'||c.dataset.track===f)?'':'none';});
});
document.querySelectorAll('.toolbar button[data-a]').forEach(b=>b.onclick=()=>{
  document.querySelectorAll('details.step').forEach(d=>{d.open=(b.dataset.a==='all');});
});
const lb=$('lb'),li=lb.querySelector('img'),lc=lb.querySelector('.cap');
let list=[],cur=0;
function show(i){
  if(!list.length)return;
  cur=(i+list.length)%list.length;
  const im=list[cur];
  li.src=im.src;
  const et=im.dataset.et?' ｜ <a href="'+im.dataset.et+'" target="_blank" rel="noopener">打开 EchoTik 详情页 ↗</a>':'';
  lc.innerHTML=(im.dataset.cap||'')+et+' ｜ ← → 切换，Esc 关闭';
}
document.addEventListener('click',e=>{
  const t=e.target;
  if(t.classList&&t.classList.contains('zm')&&!lb.contains(t)){
    list=[...document.querySelectorAll('img.zm')].filter(x=>x.offsetParent!==null);
    cur=list.indexOf(t);show(cur);lb.classList.add('on');e.preventDefault();
  }
});
lb.onclick=e=>{if(e.target.classList.contains('pv')){show(cur-1);return;}if(e.target.classList.contains('nx')){show(cur+1);return;}if(e.target.tagName==='A')return;lb.classList.remove('on');};
document.addEventListener('keydown',e=>{if(!lb.classList.contains('on'))return;if(e.key==='Escape')lb.classList.remove('on');if(e.key==='ArrowLeft')show(cur-1);if(e.key==='ArrowRight')show(cur+1);});
}
</script></body></html>`;

  return {
    html,
    meta: {
      cardsCount: m.cards.length,
      coreCount: m.coreCards.length,
      coreExclTargetCount: m.coreExclTarget.length,
      degradedCount: m.cards.filter((c) => c.track === 'degraded').length,
      visualReviewCount: m.cards.filter((c) => c.track === 'visual').length,
      champLanded: m.champIncl?.landed ?? null,
      champAnnualAvg: m.champIncl?.annualAvg ?? null,
      refP50: m.refP50,
      dailySuggest: m.dailySuggest,
      promoSuggest: m.promoSuggest,
      askRange: m.askRow ? [m.askRow.r20, m.askRow.r8] : null,
      season: m.season,
    },
  };
}

/** 第五步 Excel 多工作表导出（与第 3/4 步导出体验保持一致）。 */
export function buildStep5PricingXlsx(input) {
  const m = buildStep5Model(input);
  const dimText = (d) => `${d.label}${d.ok === true ? '✓' : d.ok === false ? '✗' : ''}`;

  const dl = m.targetSkel.profile.dims.map((d) => d.label);
  const sheet1Headers = [
    '轨道', '分级', '商品ID', '店铺', '商品标题', dl[0], dl[1], dl[2], dl[3],
    '现价($)', '运费($)', '到手价($)', '366天销量', '366天GMV($)', '全年成交均价($)', '上架时间', '运费来源', '判定说明', 'EchoTik链接',
  ];
  const sheet1Rows = m.refCards.map((c) => [
    c.trackLabel, c.isPaid ? '已出收款锚' : c.isTarget ? '目标款' : c.grade,
    String(c.id), c.shop, c.title,
    dimText(c.dims.neck), dimText(c.dims.sleeve), dimText(c.dims.silhouette), dimText(c.dims.length),
    c.price ?? '', c.ship ?? '', c.landed ?? '', c.q366, Math.round(c.gmv366), c.annualAvg ?? '',
    c.listed, c.shipSource, c.reason, c.etUrl,
  ]);

  const sheet2Rows = [
    ['【一、价格统计（到手价 = 现价 + 运费）】', '', '', '', '', '', '', ''],
    ['样本组', '款数', '到手价 P25($)', '到手价 P50($)', '到手价 P75($)', '到手未加权中位($)', '成交均价 P50($)', '成交均价中位($)'],
    ...m.statRows.map((s) => [s.label, s.n, s.p25 ?? '', s.p50 ?? '', s.p75 ?? '', s.unwMed ?? '', s.avgP50 ?? '', s.avgUnw ?? '']),
    ['', '', '', '', '', '', '', ''],
    ['【二、366天销售额门槛敏感性】', '', '', '', '', '', '', ''],
    ['门槛 ≥($)', '款数', '到手价 P50($)', '成交均价 P50($)', '', '', '', ''],
    ...m.sensRows.map((s) => [s.threshold, s.n, s.p50 ?? '', s.avgP50 ?? '', '', '', '', '']),
    ['', '', '', '', '', '', '', ''],
    ['【三、C_max 三档退货全损与 P001 采购上限】', '', '', '', '', '', '', ''],
    ['情景', '售价 P($)', 'C_max 退货8%($)', 'C_max 退货15%($)', 'C_max 退货20%($)', 'P001 采购上限(¥)', '说明', ''],
    ...m.cmaxTable.map((c) => [c.name, c.price, c.r8 ?? '', c.r15 ?? '', c.r20 ?? '', c.p001Cny ?? '', c.note, '']),
  ];

  const sheet3Headers = ['分类', '商品ID', '店铺', '商品标题', '现价($)', '366天销量', '366天GMV($)', '90天销量', '说明', 'EchoTik链接'];
  const sheet3Rows = [
    ...m.cards.filter((c) => !['anchor', 'degraded'].includes(c.track)).map((c) => [
      c.trackLabel, String(c.id), c.shop, c.title, c.price ?? '', c.q366, Math.round(c.gmv366), c.q90 ?? '', c.reason, c.etUrl,
    ]),
    ...m.slowRows.map((r) => [
      '卖不动同款', String(r.id), r.shop, r.title, r.price ?? '', r.q366 ?? '', r.gmv366 != null ? Math.round(r.gmv366) : '', r.q90 ?? '', r.source, `https://echotik.live/products/${r.id}`,
    ]),
    ...m.excludedRows.map((r) => [
      '形态/L3剔除', String(r.id), '', r.title, r.price ?? '', '', '', r.q90 ?? '', r.reason, `https://echotik.live/products/${r.id}`,
    ]),
  ];

  const sheet4Headers = m.season.months.length
    ? ['轨道', '商品ID', '店铺', '366天总计', ...m.season.months]
    : ['说明'];
  const sheet4Rows = m.season.months.length
    ? [
      ['赛道合计', '', `共 ${m.trendCards.length} 款`, m.season.totals.reduce((a, b) => a + b, 0), ...m.season.totals],
      ...m.trendCards.map((c) => [
        c.trackLabel, String(c.id), c.shop, c.q366,
        ...m.season.months.map((mo) => Number((c.monthly || []).find((x) => String(x.month) === mo)?.sale_cnt) || 0),
      ]),
    ]
    : [['本轮未采 366 天逐月趋势，仅采了 366 天总销量与总销售额。']];

  return buildXlsx([
    { name: '1_定价样本明细', headers: sheet1Headers, rows: sheet1Rows, widths: [10, 10, 22, 18, 42, 12, 10, 14, 12, 10, 10, 10, 12, 14, 14, 12, 18, 28, 40] },
    { name: '2_价格统计与C_max情景', headers: ['项目', '数值1', '数值2', '数值3', '数值4', '数值5', '备注', '扩展'], rows: sheet2Rows, widths: [28, 12, 16, 16, 16, 16, 40, 10] },
    { name: '3_观察池与卖不动同款', headers: sheet3Headers, rows: sheet3Rows, widths: [14, 22, 18, 42, 10, 12, 14, 12, 34, 40] },
    { name: '4_月度销量趋势', headers: sheet4Headers, rows: sheet4Rows, widths: [12, 22, 18, 12, ...m.season.months.map(() => 10)] },
  ]);
}
