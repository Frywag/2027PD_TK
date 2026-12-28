import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildStep3GridReport,
  buildStep3Xlsx,
  buildStep4FunnelReport,
  buildStep4Xlsx,
} from '../src/pipeline/stage-reports.mjs';
import {
  calcCmax,
  shopNameOf,
  buildCombinedPricingReport,
  buildStep5PricingXlsx,
} from '../src/pipeline/pricing-report.mjs';

const sampleProject = { id: 'p_test', name: '测试连衣裙' };
const sampleBrands = [
  {
    id: 'b_ref',
    name: 'Reformation',
    medianPrice: 278,
    status: 'active',
    language: { affinity: { silhouette: { A字收腰: 0.8 } }, summary: '法式收腰碎花' },
    languageSummary: { text: '签名：A字收腰、方领、碎花' },
  },
];
const sampleProducts = [
  {
    id: '1732260406043775459',
    title: 'Floral Square Neck A-Line Midi Dress',
    cn_name: '碎花方领收腰中长裙',
    shop: 'Style Boutique',
    price: 29.99,
    gmv_30d: 45200,
    sales_30d: 1500,
    creators: 88,
    cover_url: 'https://example.com/tk1.jpg',
    url: 'https://echotik.live/products/1732260406043775459',
    grid: { crowd: '标准码', scene: '约会·社交', style: 'S1', styleName: '优雅知性' },
    tags: { motif: '碎花', length: '中长' },
    monthly: { '2026-02': 300, '2026-03': 450 },
    reviewStats: { total: 120, bad: 6 },
  },
  {
    id: '1732260406043775460',
    title: 'Basic Bodycon Mini Dress',
    cn_name: '基础紧身短裙',
    shop: 'Basic Shop',
    price: 15.99,
    gmv_30d: 1200,
    sales_30d: 75,
    creators: 3,
    cover_url: 'https://example.com/tk2.jpg',
    grid: { crowd: '标准码', scene: '休闲·城市', style: 'S5', styleName: '经典基础' },
  },
];
const sampleMatrix = {
  data: {
    version: 'v1.2',
    builtAt: '2026-12-23T00:00:00.000Z',
    summary: {
      total: 2, cleaned: 2, dropped: 0, pool: 2, gateCut: 0, placed: 2, unjudged: 0,
      lang: 1, langKMax: 3, occupied: 2, opportunities: 1, watch: 0, picked: 1, reserve: 0,
      candidates: 1, formal: 1, explore: 0, fallbackCandidates: 0, sizeUnverified: 1, gmvBasis: ['30d'],
      doorCut: { price: 0, category: 0, fit: 0, size: 0 },
    },
    cells: [
      {
        cell: '标准码|约会·社交|S1', crowd: '标准码', scene: '约会·社交', style: 'S1',
        G: 12, H: 4, I: 120000, L: 10000, M: 0.35, N: 3, lift: 1.8, liftNoTop: 1.6,
        opportunity: true, watch: false, failed: [], candidates: 1,
      },
    ],
  },
  rows: [
    {
      id: '1732260406043775459', status: 'candidate', quota: '正式', lane: 'durable',
      potential: true, langK: 3, cell3: '标准码|约会·社交|S1', element: '方领碎花',
      listedDays: 140, refBrandId: 'b_ref', refBrand: 'Reformation', gmv: 45200,
      lang: { best: { brandId: 'b_ref', name: 'Reformation', score: 0.86, elements: ['方领', '收腰', '碎花'] } },
      reason: '机会格入选',
    },
    {
      id: '1732260406043775460', status: 'out', quota: '', lane: 'durable',
      potential: false, langK: 0, cell3: '标准码|休闲·城市|S5', element: '',
      listedDays: 200, refBrandId: '', gmv: 1200, reason: '所在格未过 C4',
    },
  ],
};
const sampleBrandProducts = new Map([
  ['b_ref', [{ title: 'Juliette Dress', price: 248, imageUrl: 'https://example.com/ref.jpg', available: true, rank: 1, tags: { motif: '碎花', length: '中长' } }]],
]);

test('Step 3 HTML report and XLSX export generate valid output', () => {
  const { html, stats } = buildStep3GridReport({
    project: sampleProject,
    matrix: sampleMatrix,
    products: sampleProducts,
    brands: sampleBrands,
    brandProductsById: sampleBrandProducts,
  });
  assert.equal(stats.candidates, 1);
  assert.match(html, /测试连衣裙/);
  assert.match(html, /Reformation/);
  assert.match(html, /class="pair"/);
  assert.match(html, /id="lb"/);
  assert.match(html, /Juliette Dress/);

  const xlsx = buildStep3Xlsx({
    project: sampleProject,
    matrix: sampleMatrix,
    products: sampleProducts,
    brands: sampleBrands,
  });
  assert.ok(Buffer.isBuffer(xlsx));
  assert.equal(xlsx.subarray(0, 2).toString(), 'PK');
});

test('Step 4 HTML report and XLSX export generate valid output', () => {
  const funnelRows = [
    {
      productId: '1732260406043775459',
      product: sampleProducts[0],
      destination: '待供应链审查',
      reason: '三层通过，待供应链亮灯',
      matrix: {
        status: 'candidate', quota: '正式', lane: 'durable', langK: 3,
        cell3: '标准码|约会·社交|S1', element: '方领碎花', refBrandId: 'b_ref', refBrand: 'Reformation', gmv: 45200,
      },
      rounds: [
        { no: 1, key: 'candidate', name: '矩阵名单', result: 'pass', reason: '正式位' },
        { no: 4, key: 'dupe', name: '平替成立度', result: 'pass', grade: '强', checks: { 价差倍数: { grade: '强', detail: '9.3x' } } },
        { no: 5, key: 'demand', name: '需求证据', result: 'pass', grade: '强', checks: { 季节走势: { grade: '强', detail: '2-3月起量' } } },
        { no: 6, key: 'shootable', name: '能拍出来', result: 'pass', grade: '中', checks: { 卖点可见: { grade: '强', detail: '方领显眼' } } },
        { no: 7, key: 'grade', name: '综合分档', result: 'pass', grade: '可做款' },
        { no: 8, key: 'supply', name: '供应链审查', result: 'pending', reason: '4 项待审查', checks: {} },
      ],
    },
    {
      productId: '1732260406043775460',
      product: sampleProducts[1],
      destination: '出局',
      reason: '未进矩阵名单',
      rounds: [{ no: 1, key: 'candidate', name: '矩阵名单', result: 'fail', reason: '格未过 C4' }],
    },
  ];
  const summary = {
    total: 2,
    destinations: { 待供应链审查: 1, 出局: 1 },
    rounds: [
      { no: 1, key: 'candidate', name: '矩阵名单', entered: 2, passed: 1, failed: 1, pooled: 0, pending: 0 },
      { no: 8, key: 'supply', name: '供应链审查', entered: 1, passed: 0, failed: 0, pooled: 0, pending: 1 },
    ],
  };
  const selections = [{ id: 's_1', productId: '1732260406043775459', styleCode: 'QYFTK104' }];

  const { html, stats } = buildStep4FunnelReport({
    project: sampleProject,
    matrix: sampleMatrix,
    funnelRows,
    summary,
    selections,
    products: sampleProducts,
    brands: sampleBrands,
    brandProductsById: sampleBrandProducts,
  });
  assert.equal(stats.shortlist, 1);
  assert.match(html, /QYFTK104/);
  assert.match(html, /id="s9"/);
  assert.match(html, /class="card"/);
  assert.match(html, /id="lb"/);

  const xlsx = buildStep4Xlsx({
    project: sampleProject,
    funnelRows,
    summary,
    selections,
    products: sampleProducts,
    brands: sampleBrands,
  });
  assert.ok(Buffer.isBuffer(xlsx));
  assert.equal(xlsx.subarray(0, 2).toString(), 'PK');
});

test('Step 5 pricing report & XLSX export align with template (4-dim skeleton, C_max formula, monthly bars, no TK dependency)', () => {
  // 校验模板 C_max 公式：[34.99 × 0.6 − 1.5] ÷ 1.08 − 8.99 = 9.06
  assert.equal(calcCmax(34.99, { returnRate: 0.08 }), 9.06);
  assert.equal(shopNameOf({ seller_name: 'Sylure' }), 'Sylure');

  const input = {
    styleCode: 'QYFTK104',
    productTitle: '条纹挂脖伞形迷你裙',
    targetId: '1730377840147403465',
    baseDate: '2026-12-22',
    product: {
      id: '1730377840147403465',
      title: "Women's Striped Halter Neck A-Line Mini Dress Sleeveless",
      cn_name: '条纹挂脖伞形迷你裙',
      tags: { axes: { neckline: { value: '挂脖' }, sleeve: { value: '无袖' }, silhouette: { value: '收腰A字/伞形' }, length: { value: '迷你/短裙' }, motif: { value: '条纹' } } },
    },
    pool: { rows: [{ id: '1', q90: 12 }, { id: '2', q90: 120 }] },
    candidates: { rows: [{ id: '1730377840147403465', q90: 500, gmv90: 15000 }, { id: '999', name: 'Slow Halter Mini Dress', price: 22, q90: 10, gmv90: 220 }], excluded: [{ id: '888', name: 'Bodycon Maxi Dress', price: 18, q90: 40, reason: '形态不符' }] },
    longwindow: {
      base_date: '2026-12-22',
      window_366d: { start_date: '2025-12-22', end_date: '2026-12-22', label_days: 366 },
      rows: [
        {
          id: '1730377840147403465', name: "Women's Striped Halter Neck A-Line Mini Dress Sleeveless",
          shop: { seller_name: 'Dynoppy' }, price: 33.19, ship_amount: 7.99, ship_display: '$7.99',
          q: 6452, gmv: 147300, listed: '2 年前',
          sales_trend_monthly: [
            { month: '2026-04', sale_cnt: 441 },
            { month: '2026-05', sale_cnt: 732 },
            { month: '2026-06', sale_cnt: 1249 },
          ],
        },
        {
          id: '1730377840147403999', name: "Women's Knit Bodycon Halter Mini Dress",
          shop: 'XZPUZ', price: 24.13, is_free_shipping: 1, ship_display: '包邮',
          q: 2100, gmv: 48000, listed: '1 年前',
          sales_trend_monthly: [{ month: '2026-06', sale_cnt: 500 }],
        },
      ],
    },
    step1: {
      counts: { in: 2, after_L0: 2, after_L1: 2, after_L3: 2, after_L4: 2, pricing_n: 1, degraded_n: 1 },
      fence: { low: 10.82, high: 91.81 },
      anchor: [{ id: '1730377840147403465', name: "Women's Striped Halter Neck A-Line Mini Dress Sleeveless", shop: { seller_name: 'Dynoppy' }, price: 33.19, q: 6452, g: 147300, grade: 'L1' }],
      degraded_pool: [{ id: '1730377840147403999', name: "Women's Knit Bodycon Halter Mini Dress", shop: 'XZPUZ', price: 24.13, q: 2100, g: 48000, grade: 'L2' }],
      observe_pool: [],
    },
    step2: { ship_estimate: 7.99, suggest_price: 34.99 },
  };

  const { html, meta } = buildCombinedPricingReport(input);
  assert.equal(meta.cardsCount, 2);
  assert.match(html, /Dynoppy/);
  assert.doesNotMatch(html, /\[object Object\]/);
  assert.match(html, /class="dims"/);
  assert.match(html, /class="trend-card"/);
  assert.match(html, /卖不动的同款/);
  assert.match(html, /门槛敏感性/);
  assert.match(html, /平台 5% − 达人 15% − 净利 20%/);
  assert.match(html, /id="lb"/);

  const xlsx = buildStep5PricingXlsx(input);
  assert.ok(Buffer.isBuffer(xlsx));
  assert.equal(xlsx.subarray(0, 2).toString(), 'PK');
});
