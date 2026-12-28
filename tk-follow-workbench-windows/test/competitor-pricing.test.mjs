// 第五步定价阶段纯函数：年度数据严格校验、运费解析、召回池字段标准化。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { normalizeYearShipping, buildYearRow, normalizePoolRows, resolveYearQuantity, exportLongWindowTables, preFilterYearCandidates } from '../src/pipeline/competitor-pricing.mjs';
import { buildCombinedPricingReport, calcCmax } from '../src/pipeline/pricing-report.mjs';
import { buildActionScript, egoErrorCode } from '../src/providers/ego-adapter.mjs';

function yearDays(start, end) {
  const out = [];
  for (let d = new Date(start + 'T00:00:00Z'); d.toISOString().slice(0, 10) <= end; d.setUTCDate(d.getUTCDate() + 1)) out.push(d.toISOString().slice(0, 10));
  return out;
}

test('详情页运费：包邮、金额与缺失都按原口径识别', () => {
  assert.deepEqual(normalizeYearShipping({ shipping_price: '$7.99', is_free_shipping: '0' }), { is_free_shipping: 0, ship_amount: 7.99, ship_display: '$7.99', ship_source_detail: '详情页SSR' });
  assert.deepEqual(normalizeYearShipping({ shipping_price: '', is_free_shipping: '1' }), { is_free_shipping: 1, ship_amount: 0, ship_display: '包邮', ship_source_detail: '详情页SSR' });
  assert.equal(normalizeYearShipping({ shipping_price: '$0.00', is_free_shipping: '0' }).is_free_shipping, 1);
  const missing = normalizeYearShipping({ error: 'timeout' });
  assert.equal(missing.ship_amount, null);
  assert.equal(missing.is_free_shipping, null);
});

test('年度行：366天逐日齐全才接受；缺日、错商品、错日期都拒绝', () => {
  const startDate = '2025-12-22', endDate = '2026-12-22';
  const dates = yearDays(startDate, endDate);
  assert.equal(dates.length, 366);
  const daily = dates.map((d) => ({ date: d, total_sale_cnt: 1000, daily_sale_cnt: 2 }));
  const monthlyMap = new Map();
  for (const d of dates) monthlyMap.set(d.slice(0, 7), (monthlyMap.get(d.slice(0, 7)) || 0) + 2);
  const monthly = [...monthlyMap].map(([month, sale_cnt]) => ({ month, sale_cnt, days: dates.filter((d) => d.startsWith(month)).length }));
  const trend = { daily, monthly };
  const captured = {
    productId: '1731660711442944550', start: '2025/12/22', end: '2026/12/22',
    salesDisplay: '732', gmvUsdDisplay: '$1.52万', precision: 'page-display', source: 'echotik-detail-ui',
    shipping: { status: 200, shipping_price: '$7.99', is_free_shipping: '0' },
    trend: [...dates.map((d) => ({ legend: '日销量', axis_x: d, axis_y: 2 })), ...dates.map((d) => ({ legend: '销售额', axis_x: d, axis_y: 30 }))],
  };
  const row = buildYearRow({ id: '1731660711442944550', name: 'Dress', price: 21.1, q90: 100, gmv90: 2000, _raw: { heavy: 'drop-me' } }, { captured, trend, startDate, endDate, days: 366, collectedAt: '2026-12-22T00:00:00.000Z' });
  assert.equal(row.q, 732);
  assert.equal(row.gmv, 15200);
  assert.equal(row.q90, 100);
  assert.equal(row.ship_amount, 7.99);
  assert.equal(row._raw, undefined);
  assert.equal(row.sales_trend_daily.length, 366);

  assert.throws(() => buildYearRow({ id: 'other' }, { captured, trend, startDate, endDate, days: 366 }), /商品 ID 不匹配/);
  assert.throws(() => buildYearRow({ id: '1731660711442944550' }, { captured: { ...captured, end: '2026/12/21' }, trend, startDate, endDate, days: 366 }), /日期不匹配/);
  const short = { ...captured, trend: captured.trend.filter((r) => !(r.legend === '日销量' && r.axis_x === dates[10])) };
  assert.throws(() => buildYearRow({ id: '1731660711442944550' }, { captured: short, trend, startDate, endDate, days: 366 }), /缺日或重复/);
  assert.throws(() => buildYearRow({ id: '1731660711442944550' }, { captured, trend: { daily: daily.slice(1), monthly }, startDate, endDate, days: 366 }), /天数不符/);
  assert.throws(() => buildYearRow({ id: '1731660711442944550' }, { captured, trend: { daily, monthly: [{ month: '2025-12', sale_cnt: 1, days: 10 }] }, startDate, endDate, days: 366 }), /月聚合与逐日销量不一致/);
});

test('召回池标准化：校验ID唯一并补齐卖家与链接，不丢弃原有来源字段', () => {
  const doc = { n: 2, rows: [
    { id: '1731660711442944550', name: 'Dress A', price: 20, q90: 100, gmv90: 2000, recall_sources: ['keyword:x'], _raw: { seller: 'ShopA', category: '连衣裙' } },
    { id: '1732849664350130372', name: 'Dress B', price: '21.5', q90: '0', gmv90: '0', cover_url: 'https://example.invalid/b.webp', recall_sources: ['similar:y'] },
  ] };
  const rows = normalizePoolRows(doc);
  assert.equal(rows[0].shop, 'ShopA');
  assert.equal(rows[0].cat, '连衣裙');
  assert.equal(rows[0].echotik_url, 'https://echotik.live/products/1731660711442944550');
  assert.deepEqual(rows[0].recall_sources, ['keyword:x']);
  assert.equal(rows[1].id, '1732849664350130372');
  assert.equal(rows[1].price, 21.5);
  assert.throws(() => normalizePoolRows({ n: 2, rows: [doc.rows[0], doc.rows[0]] }), /重复商品 ID/);
  assert.throws(() => normalizePoolRows({ n: 1, rows: [{ id: 'abc' }] }), /无效商品 ID/);
  assert.throws(() => normalizePoolRows({ n: 3, rows: doc.rows }), /数量与明细不一致/);
});

test('366天销量对齐与13列宽表/月趋势/xlsx导出：防跳变脏点、不丢运费、ID不截断', () => {
  assert.deepEqual(resolveYearQuantity(1850, 1850, '1850'), { q: 1850, source: 'overview-exact', spikeDetected: false });
  assert.deepEqual(resolveYearQuantity(26453, 26500, '2.65万'), { q: 26453, source: 'daily-sum-verified', spikeDetected: false });
  assert.deepEqual(resolveYearQuantity(59885, 16100, '1.61万'), { q: 16100, source: 'overview-spike-guard', spikeDetected: true });
  assert.deepEqual(resolveYearQuantity(39651, 9199, '9199'), { q: 9199, source: 'overview-spike-guard', spikeDetected: true });
  assert.deepEqual(resolveYearQuantity(2, 0, '0'), { q: 0, source: 'overview-exact', spikeDetected: false });

  const dir = mkdtempSync(join(tmpdir(), 'tkf-lw-export-'));
  const sampleRows = [{
    id: '1731101092538978473', name: 'Dress, "Boho"', shop: 'ShopA', price: 31.32,
    q: 1850, q366: 1850, gmv: 41000, gmv366: 41000, q90: 461, gmv90: 14806.68,
    is_free_shipping: 1, ship_amount: 0, ship_display: '包邮', ship_source_detail: '详情页SSR',
    echotik_url: 'https://echotik.live/products/1731101092538978473',
    sales_trend_monthly: [{ month: '2026-02', sale_cnt: 6, days: 28 }, { month: '2026-01', sale_cnt: 17, days: 31 }],
    trend_validation: { daily_sum: 1850, overview_q: 1850, overview_display: '1850', q_source: 'overview-exact', spike_detected: false },
  }];
  const { csvPath } = exportLongWindowTables(dir, sampleRows);
  assert.ok(existsSync(csvPath));
  const wideText = readFileSync(csvPath, 'utf8');
  assert.ok(wideText.includes('is_free_shipping,ship_amount,ship_display,ship_source'));
  assert.ok(wideText.includes('1731101092538978473,"Dress, ""Boho""",1850,41000,31.32,包邮,0,包邮,详情页SSR'));
});

test('融合报告(A+B)与 TK Ego 动作脚本语法校验', () => {
  const c8 = calcCmax(34.99, { tail: 6.06, returnRate: 0.08 });
  const c20 = calcCmax(34.99, { tail: 6.06, returnRate: 0.20 });
  assert.ok(c8 > c20 && Number.isFinite(c8));
  const rep = buildCombinedPricingReport({
    styleCode: 'QYFTK109', productTitle: 'Demo Dress', targetId: '1731101092538978473',
    longwindow: { base_date: '2026-12-20', window_366d: { start_date: '2025-12-20', end_date: '2026-12-20', label_days: 366 }, rows: [{ id: '1731101092538978473', name: 'Demo', shop: 'ShopA', price: 31.32, q: 1850, gmv: 41000, is_free_shipping: 1, ship_amount: 0, sales_trend_monthly: [{ month: '2026-08', sale_cnt: 635, days: 31 }] }] },
    step1: { counts: { in: 1, pricing_n: 1 }, anchor: [{ id: '1731101092538978473', name: 'Demo', shop: 'ShopA', price: 31.32, q: 1850, gmv: 41000, grade: 'L1_同款' }], degraded_pool: [], visual_review_pool: [], observe_pool: [] },
    step2: { ship_estimate: 6.06 },
    tkPdpMap: { '1731101092538978473': { price: 31.32, shipping: 0, isFreeShipping: 1, sold: 2474, shop: 'ShopA' } },
  });
  assert.ok(rep.html.includes('定价决策报告'));
  assert.ok(rep.html.includes('复制复核结果'));
  assert.ok(rep.html.includes('卖不动的同款'));
  assert.equal(rep.meta.champAnnualAvg, 22.16);

  // 确保新增的两个 TK Ego 动作脚本文法合法
  const s1 = buildActionScript('tk-search', { taskSpace: 'test', keyword: 'halter mini dress' });
  const s2 = buildActionScript('tk-pdp-verify', { taskSpace: 'test', productId: '1731101092538978473' });
  const AsyncFn = Object.getPrototypeOf(async () => {}).constructor;
  new AsyncFn(s1);
  new AsyncFn(s2);
});

test('366天前置门控：剔除累计<$2000死款与L3无关款，永远保留目标款与已出收款锚', () => {
  const cands = [
    { id: '1', name: 'Target', price: 30, total_sale_cnt: 5, gmv90: 100 }, // 目标款：必保留
    { id: '2', name: 'Paid', price: 25, total_sale_cnt: 10, gmv90: 200 },  // 已出收款锚：必保留
    { id: '3', name: 'Dead', price: 20, total_sale_cnt: 30, gmv90: 400 },  // 累计 $600 < $2000：跳过
    { id: '4', name: 'GoodL1', price: 35, total_sale_cnt: 500, gmv90: 5000 }, // L1：保留
    ...Array.from({ length: 14 }, (_, i) => ({ id: String(100 + i), name: 'GoodL2_' + i, price: 30, total_sale_cnt: 200, gmv90: 3000 })),
    { id: '5', name: 'BadL3', price: 35, total_sale_cnt: 800, gmv90: 9000 }, // L3_仅品类且已有足够L1/L2：跳过
  ];
  const grades = new Map([['4', 'L1_同款'], ['5', 'L3_仅品类'], ...Array.from({ length: 14 }, (_, i) => [String(100 + i), 'L2_弱相关'])]);
  const res = preFilterYearCandidates(cands, { targetId: '1', paidIds: ['2'], skeletonGrades: grades });
  const ids = res.selected.map((x) => x.id);
  assert.ok(ids.includes('1') && ids.includes('2') && ids.includes('4'));
  assert.ok(!ids.includes('3'), '累计<$2000 应跳过');
  assert.ok(!ids.includes('5'), '已有足够 L1/L2 时 L3 应跳过');
  assert.equal(res.stats.dropLow, 1);
  assert.equal(res.stats.dropL3, 1);
});

test('366天纯概览极速模式：只取总销量与总销售额，不强求逐日趋势，且 401/Security Check 正确归类为阻塞', () => {
  const row = buildYearRow(
    { id: '1731660711442944550', name: 'Dress', price: 29.99, q90: 80, gmv90: 2400 },
    {
      captured: {
        productId: '1731660711442944550', start: '2025/12/22', end: '2026/12/22',
        salesDisplay: '320', gmvUsdDisplay: '$9,580', source: 'echotik-detail-ui', precision: 'page-display',
        shipping: { status: 200, shipping_price: '', is_free_shipping: '1' },
      },
      trend: null, startDate: '2025-12-22', endDate: '2026-12-22', days: 366,
    },
  );
  assert.equal(row.q, 320);
  assert.equal(row.gmv, 9580);
  assert.equal(row.is_free_shipping, 1);
  assert.equal(row.sales_trend_daily.length, 0);
  assert.equal(row.window, '366d-overview');

  const AsyncFn = Object.getPrototypeOf(async () => {}).constructor;
  new AsyncFn(buildActionScript('echotik-year-overview', { taskSpace: 'test', productId: '1731660711442944550', start: '2025/12/22', end: '2026/12/22', includeTrend: false, minCoverGmv: 800 }));
  assert.equal(egoErrorCode('Error: 图搜页面 HTTP 401'), 'ECHOTIK_LOGIN_REQUIRED');
  assert.equal(egoErrorCode('p1 "Security Check" (user)'), 'ECHOTIK_CAPTCHA');
});
