// 矩阵版筛选（规则 v1.2）的纯函数：清洁、硬门、落格、lang_k、六个读数与六条、格内择优、配额。数据都是编的。
import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanProducts, placeRow, injectRow, brandLayers, hardGate, sizeEvidence, laneOf, isPotential, slotOf, cellReadings, judgeCell, judgeCells, pickInCells, allocateQuota, buildMatrix, gmv30, MATRIX_DEFAULTS, UNJUDGED, applyZeroCandidateFallback } from '../src/domain/matrix.mjs';
import { assignGrid } from '../src/domain/grid.mjs';
import { computeLanguage } from '../src/domain/matching.mjs';
import { normalizeProduct } from '../src/domain/products.mjs';
import { reviewStats } from '../src/domain/reviews.mjs';
import { funnelSummary, evaluateProduct, MATRIX_ROUNDS } from '../src/domain/funnel.mjs';

const NOW = Date.parse('2026-12-04T00:00:00Z');
const daysAgo = (d) => new Date(NOW - d * 86_400_000).toISOString().slice(0, 10);
const seen = (axes) => ({ axes: Object.fromEntries(Object.entries(axes).map(([k, v]) => [k, { value: v, conf: 0.9, source: 'vision' }])), rulers: {}, vision: true });
const P = MATRIX_DEFAULTS;

test('零候选兜底：最多20款、保留原判格、硬门/格门/店铺/元素/方向约束、正常名单不补', () => {
  const rows = [], cells = [];
  for (let c = 0; c < 5; c += 1) {
    const cell = `标准码|场景${c}|S3`;
    cells.push({ cell, style: 'S3', judged: true, G: 20, H: 20, I: 20000, K: 20000, jLang: 1000, N: 20, checks: { C1: true, C2: true, C3: true, C4: false, C5: false, C6: true } });
    for (let i = 0; i < 20; i += 1) rows.push({ id: `c${c}p${i}`, cell3: cell, style: 'S3', inPool: true, styleJudged: true, gmv: 1000 + i, langK: 1, potential: true, listedDays: 200, lane: 'durable', shop: `shop${c}-${i}`, element: `element${c}-${i}` });
  }
  const params = { ...P, pickShare: 0.4, fallbackLimit: 99 };
  const originalCells = structuredClone(cells);
  const result = applyZeroCandidateFallback(rows, cells, params);
  const list = rows.filter(r => r.fallback);
  assert.equal(result.selected, 20);
  assert.equal(result.limit, 20);
  assert.deepEqual(cells, originalCells, '兜底不修改C4/C5和机会格结论');
  assert.ok(list.every(r => r.fallback.failed.join(',') === 'C4,C5'));
  const again = rows.map(r => { const x = { ...r }; delete x.quota; delete x.fallback; return x; });
  applyZeroCandidateFallback(again, cells, params);
  assert.deepEqual(again.filter(r => r.fallback).map(r => r.id), list.map(r => r.id));
  const normal = [{ ...rows[0], quota: '正式', fallback: undefined }];
  assert.equal(applyZeroCandidateFallback(normal, cells, params).active, false);
  const blocked = structuredClone(originalCells); blocked.forEach(c => c.checks.C2 = false);
  const fresh = rows.map(r => ({ ...r, quota: undefined, fallback: undefined }));
  assert.equal(applyZeroCandidateFallback(fresh, blocked, params).selected, 0);
  const hard = fresh.map(r => ({ ...r, inPool: false }));
  assert.equal(applyZeroCandidateFallback(hard, cells, params).selected, 0);
  const same = fresh.map(r => ({ ...r, shop: 'one shop', element: 'one element' }));
  assert.ok(applyZeroCandidateFallback(same, cells, { ...params, minPerDirection: 1 }).selected <= 2);
  assert.equal(applyZeroCandidateFallback(fresh, cells, { ...params, fallbackLimit: 0 }).active, false);
});

test('buildMatrix兜底候选进入第4步：不会重拦C4/C5，季节否决和人工剔除仍有效', () => {
  const products = Array.from({ length: 60 }, (_, i) => {
    const tags = { ...seen({ motif: ['小碎花', '大花卉', '条纹', '格纹', '波点', '佩斯利'][Math.floor(i / 10)], texture: '镂空花型', dress_shape: '收腰扩摆', length: '及膝', sleeve_length: '短袖' }), rulers: { line: '柔', decoration: '繁', era: '经典' } };
    const p = { id: `fallback-${i}`, title: `Floral Dress Unique${i}`, shop: `shop${i}`, price: 35, gmv_30d: 1000 + i, gmv_total: 50000, listed_at: daysAgo(200), tags };
    p.grid = assignGrid(p); return p;
  });
  const inject = () => ({ lang: { hit: true, k: 1, best: { brandId: 'hi', name: 'Highbrand', tier: 'A 同语言', score: 0.8, elements: ['a','b','c'] }, brands: [] }, matches: [] });
  const m = buildMatrix({ products, brands: [HI], inject, now: NOW });
  assert.equal(m.summary.opportunities, 0);
  assert.equal(m.summary.normalCandidates, 0);
  assert.ok(m.summary.fallbackCandidates > 0);
  assert.ok(m.summary.fallbackCandidates <= 20);
  assert.equal(m.summary.formal, 0, '兜底不能计入正常正式款');
  const cand = m.rows.find(r => r.fallback);
  assert.equal(cand.status, 'candidate');
  assert.ok(m.cells.every(c => !c.checks.C4 && !c.checks.C5));
  const p = products.find(p => p.id === cand.id);
  const input = { product: p, tags: p.tags, grid: p.grid, match: {}, brand: {}, matrix: cand };
  const res = evaluateProduct(input, {}, { now: NOW });
  assert.equal(res.rounds[0].result, 'pass');
  assert.match(res.rounds[0].reason, /兜底验证款/);
  assert.ok(res.rounds.length >= 3);
  const holiday = evaluateProduct({ ...input, product: { ...p, title: 'Christmas Dress' } }, {}, { now: NOW });
  assert.equal(holiday.destination, '出局');
  assert.match(holiday.reason, /节日款/);
  const manual = evaluateProduct({ ...input, manual: { candidate: { result: 'fail', note: '人工剔除' } } }, {}, { now: NOW });
  assert.equal(manual.destination, '出局');
});

test('近 30 天成交：Echotik 导出只有 7 天时按 ×30/7 折算，并认导出表的列名', () => {
  const p = normalizeProduct({ 商品Id: '1732000000000001', 商品名称: 'x', '近7天GMV($)': '7000', '总销售额($)': '90000' });
  assert.equal(p.gmv_7d, 7000);
  assert.equal(p.gmv_total, 90000);
  assert.deepEqual(gmv30(p), { value: 30000, basis: '7d' });
  assert.deepEqual(gmv30({ gmv_30d: 1200, gmv_7d: 7000 }), { value: 1200, basis: '30d' });
});

test('① 清洁：同标题同价并成一条，标题一样价格差很多只标记，占位图不合并，价格解析不出出局', () => {
  const base = { sales_7d: 10, listed_at: '2026-01-01', creators: 5 };
  const r = cleanProducts([
    { ...base, id: 'a', title: '【Black Friday】Women Floral Puff Sleeve Midi Dress', price: 30, shop: 'S1', gmv_30d: 900 },
    { ...base, id: 'b', title: 'Women Floral Puff Sleeve Midi Dress', price: 31, shop: 'S2', gmv_30d: 5000 },
    { ...base, id: 'c', title: 'Women Floral Puff Sleeve Midi Dress', price: 60, shop: 'S3' },
    { ...base, id: 'd', title: 'No price here at all dress', price: null },
    ...['Velvet', 'Denim', 'Linen', 'Chiffon', 'Sweater'].map((w, k) => ({ ...base, id: 'efghi'[k], title: `${w} shirt dress with pockets`, price: 30, coverHash: 'same' })),
    { ...base, id: 'j', title: 'Satin slip dress wedding guest', price: 40, coverHash: 'pic' },
    { ...base, id: 'k', title: 'Satin slip maxi for wedding guest party', price: 42, coverHash: 'pic' },
    { id: 'm', title: 'Missing fields dress for brunch', price: 33 },
  ]);
  assert.deepEqual(r.dupGroups.map((g) => g.mainId).sort(), ['b', 'k']);
  assert.ok(r.dropped.some((d) => d.id === 'a' && d.kind === 'dup' && d.mainId === 'b'), '成交高的那条做主记录');
  assert.ok(r.dropped.some((d) => d.id === 'j' && d.kind === 'dup' && d.mainId === 'k'), '同一张封面、价格接近 → 同款（销量折算成交高的做主记录）');
  assert.ok(r.dropped.some((d) => d.id === 'd' && d.kind === 'price'));
  assert.ok(r.flags.get('c').includes('DUP_SUSPECT') && r.flags.get('b').includes('DUP_SUSPECT'));
  assert.ok(['e', 'f', 'g', 'h', 'i'].every((id) => r.kept.some((p) => p.id === id) && r.flags.get(id).includes('COVER_SHARED')));
  assert.ok(r.flags.get('m').some((f) => f.startsWith('INCOMPLETE')));
  assert.equal(r.kept.find((p) => p.id === 'b').relatedShops[0], 'S1');
  assert.equal(r.ledger.dup, 2);
});

// 一个中高价品牌（语言层）和一个较低价品牌（款式层），画像用 computeLanguage 从编的品牌款算出来
const brandTags = (axes, n, other = { motif: '纯色', texture: '雪纺', dress_shape: '直落不扩', length: '及踝', sleeve_length: '长袖' }) => Array.from({ length: n + 4 }, (_, i) => seen(i < n ? axes : other));
// TK 大盘：收腰扩摆、中长、短袖本来就很常见（不是判别元素）
const baseline = [...Array.from({ length: 30 }, () => seen({ motif: '纯色', texture: '针织弹力', dress_shape: '收腰扩摆', length: '中长', sleeve_length: '短袖' })), ...Array.from({ length: 10 }, () => seen({ motif: '条纹', texture: '雪纺', dress_shape: '直落不扩', length: '及膝', sleeve_length: '无袖' }))];
const HI = { id: 'hi', name: 'Highbrand', medianPrice: 260, status: 'candidate', language: computeLanguage(brandTags({ motif: '小碎花', texture: '镂空花型', dress_shape: '收腰扩摆', length: '中长', sleeve_length: '短袖', sleeve_shape: '蓬起袖' }, 12), { baselineTags: baseline }) };
const LO = { id: 'lo', name: 'Lowbrand', medianPrice: 79, status: 'candidate', language: computeLanguage(brandTags({ motif: '条纹', texture: '哑光平纹', dress_shape: '直落不扩', length: '大腿中', sleeve_length: '长袖' }, 12), { baselineTags: baseline }) };

test('④ 语言对照：lang_k 只数中高价品牌；低价品牌只作款式参考；判别元素不够 3 个不算命中；核心轴不够不臆造', () => {
  const layers = brandLayers([HI, LO, { id: 'np', name: 'NoProfile', medianPrice: 300, language: {} }], { langPriceMin: 150 });
  assert.deepEqual([layers.lang.map((b) => b.id), layers.style.map((b) => b.id), layers.noProfile.map((b) => b.id)], [['hi'], ['lo'], ['np']]);
  const like = injectRow(seen({ motif: '小碎花', texture: '镂空花型', dress_shape: '收腰扩摆', length: '中长', sleeve_length: '短袖', sleeve_shape: '蓬起袖' }), layers);
  assert.equal(like.lang.hit, true);
  assert.equal(like.lang.k, 1, 'lang_k = 命中几个中高价品牌');
  assert.equal(like.lang.best.brandId, 'hi');
  assert.ok(like.lang.best.elements.length >= 3);
  assert.equal(like.styleRef.hit, false, '低价品牌绝不并入语言命中');
  const low = injectRow(seen({ motif: '条纹', texture: '哑光平纹', dress_shape: '直落不扩', length: '大腿中', sleeve_length: '长袖' }), layers);
  assert.equal(low.lang.hit, false);
  assert.equal(low.styleRef.hit, true);
  const strict = injectRow(seen({ motif: '小碎花', texture: '镂空花型', dress_shape: '收腰扩摆', length: '中长', sleeve_length: '短袖', sleeve_shape: '蓬起袖' }), layers, { minElements: 99 });
  assert.equal(strict.lang.hit, false);
  const unknown = injectRow(seen({ motif: '小碎花' }), layers);
  assert.equal(unknown.unknown, true);
  assert.equal(unknown.lang.hit, false);
  assert.equal(unknown.noLang, false, '没法比对 ≠ 没有语言');
});


test('② 硬门：四道门各记原因——均价、只连衣裙、贴身词（fitted waist 不算）、尺码读得到；没采评论的尺码放行但记“未核”', () => {
  const g = (over) => hardGate({ id: 'x', title: 'Women Floral Midi Dress S-XL', price: 35, tags: {}, ...over }, P);
  assert.equal(g({}).passed, true);
  assert.match(g({ price: 19.9 }).cut[0], /低于 \$25/);
  assert.match(g({ price: 58 }).cut[0], /高于 \$50/);
  assert.match(g({ title: 'Women 2 Piece Floral Set S-XL' }).doors.category.reason, /不是连衣裙/);
  assert.equal(g({ title: 'Fake Two-Piece Floral Midi Dress S-XL' }).doors.category.ok, true, '假两件是连衣裙');
  assert.match(g({ category: 'Jumpsuits & Rompers' }).doors.category.reason, /类目/);
  assert.equal(g({ category: '女装与女士内衣/女士连衣裙/女士休闲连衣裙' }).doors.category.ok, true);
  assert.match(g({ title: 'Elegant Slim Fit Party Dress S-XL' }).doors.fit.reason, /slim fit/);
  assert.match(g({ title: 'Sexy Bodycon Mini Dress S-XL' }).doors.fit.reason, /bodycon/);
  assert.equal(g({ title: 'A-Line Dress with Fitted Waist S-XL' }).doors.fit.ok, true, 'fitted waist 说的是腰部合身，不是紧身款');
  assert.equal(g({ tags: seen({ dress_shape: '贴身包住' }) }).doors.fit.ok, false, '看图贴身也算');
  assert.equal(hardGate({ title: 'Dress S-XL', price: 35, tags: seen({ dress_shape: '贴身包住' }) }, { ...P, fitByImage: false }).doors.fit.ok, true, '可以关掉看图那一条，只按 v1.2 原文查标题');
  // 尺码：标题 → 评论规格 → 读不到出局 → 没采评论未核
  assert.equal(sizeEvidence({ title: 'Plus Size Wrap Dress' }).state, 'ok');
  const stats = reviewStats([{ rating: 2, text: 'runs small', sku: 'Black / M' }, { rating: 5, text: 'love', sku: 'Floral, 2XL' }]);
  assert.deepEqual(stats.skuSizes, { sizes: ['M', '2XL'], rows: 2 });
  assert.equal(sizeEvidence({ title: 'Floral Dress', reviewStats: stats }).state, 'ok');
  const noSize = reviewStats([1, 2, 3, 4].map(() => ({ rating: 5, text: 'ok', sku: 'Black' })));
  const cut = g({ title: 'Floral Dress', reviewStats: noSize });
  assert.match(cut.doors.size.reason, /尺码读不到/);
  const unverified = g({ title: 'Floral Dress' });
  assert.equal(unverified.passed, true);
  assert.equal(unverified.sizeUnverified, true);
});

test('③ 落格：没看过图 = 未看图（只留猜测，不进 264 格）；看过图的有逐维置信度', () => {
  const plain = placeRow(assignGrid({ title: 'Women Midi Dress Floral', tags: {} }));
  assert.equal(plain.style, UNJUDGED);
  assert.equal(plain.styleJudged, false);
  assert.equal(plain.low, true);
  assert.equal(plain.cell3, `标准码|休闲·城市|${UNJUDGED}`);
  const looked = placeRow(assignGrid({ title: 'Women Satin Wedding Guest Dress', tags: { ...seen({ dress_shape: '收腰扩摆', texture: '光泽垂坠' }), rulers: { line: '柔', decoration: '简', era: '经典' } } }));
  assert.equal(looked.style, 'S1');
  assert.equal(looked.confBy.style, '看图三把尺子');
  assert.equal(looked.low, false);
  const conflict = placeRow(assignGrid({ title: 'Yoga workout dress', tags: seen({ texture: '亮片闪光' }) }));
  assert.match(conflict.confBy.scene, /矛盾/);
});

test('潜力款：上架时间决定要哪种证据——老款证明还在卖（持久），90 天内的证明在起量（冲量）；新品只进探索位', () => {
  const lane = (o) => laneOf({ gmv: 3000, gmvTotal: 9000, listedDays: 200, ...o }, P);
  assert.equal(lane({}), 'durable');
  assert.equal(lane({ gmv: 300 }), 'stale', '上架很久、近 30 天卖不动');
  assert.equal(lane({ listedDays: 40, gmv: 3000, gmvTotal: 4000 }), 'momentum', '40 天、近 30 天占累计 75%');
  assert.equal(lane({ listedDays: 80, gmv: 3000, gmvTotal: 12000 }), 'faded', '80 天、近 30 天只占 25%：已经回落');
  assert.equal(lane({ listedDays: null }), 'unknown');
  assert.equal(isPotential({ inPool: true, styleJudged: true, lane: 'momentum' }, P), true);
  assert.equal(isPotential({ inPool: true, styleJudged: false, lane: 'durable' }, P), false, '风格没看图不算潜力款');
  assert.equal(isPotential({ inPool: true, styleJudged: true, lane: 'unknown', gmv: 300 }, P), false);
  assert.equal(slotOf({ listedDays: 200 }, P), 'formal');
  assert.equal(slotOf({ listedDays: 40 }, P), 'explore');
  assert.equal(slotOf({ listedDays: null }, P), 'explore');
});

const prow = (over = {}) => ({ id: over.id || Math.random().toString(36).slice(2), shop: over.id || 'S', price: 35, gmv: 1000, gmvTotal: 9000, listedDays: 200, lane: 'durable', crowd: '标准码', scene: '休闲·城市', style: 'S3', cell3: '标准码|休闲·城市|S3', cell2: '标准码|休闲·城市', styleJudged: true, inPool: true, potential: true, langK: 0, element: '', ...over });

test('⑤⑥ 读数与六条：分母只数过了硬门的款；C2 看最大单款占比；C5 去掉的是最高的语言款（原式会把不带语言的最高款也扣掉）', () => {
  const rows = [
    ...Array.from({ length: 4 }, (_, i) => prow({ id: `l${i}`, langK: 1, gmv: 3000 })),
    ...Array.from({ length: 7 }, (_, i) => prow({ id: `o${i}`, gmv: 1000 })),
    prow({ id: 'top', gmv: 4500 }),
    prow({ id: 'gone', gmv: 99999, inPool: false }),
  ];
  const [c] = cellReadings(rows);
  assert.deepEqual([c.G, c.H, c.I, c.J, c.K, c.jLang, c.N, c.L], [12, 4, 23500, 4500, 12000, 3000, 12, 1958], '被硬门砍掉的那款不进分母');
  const j = judgeCell(c, P);
  assert.equal(j.opportunity, true, JSON.stringify(j));
  assert.equal(j.c5Literal, false, '原式：(12000 − 4500)/3 = 2500 < 1.5 × 1958，被一款不带语言的爆款拖死');
  // 单款撑起的格：C2 不过
  const [one] = cellReadings([...rows.slice(0, 12), prow({ id: 'huge', gmv: 50000 })]);
  assert.deepEqual(judgeCell(one, P).failed, ['C2', 'C4', 'C5']);
  // 未看图的格不判；±20% 体检
  const cells = cellReadings([...rows, prow({ id: 'u', style: UNJUDGED, cell3: `标准码|休闲·城市|${UNJUDGED}`, styleJudged: false, potential: false })]);
  const jc = judgeCells(cells, P);
  assert.deepEqual(jc.opportunities, ['标准码|休闲·城市|S3']);
  assert.equal(cells.find((x) => x.style === UNJUDGED).checks, undefined);
  assert.equal(jc.passed.C1, 1);
  assert.deepEqual(jc.c5LiteralDiffers, ['标准码|休闲·城市|S3']);
});

test('⑦ 格内择优：取 min(8, ⌊G×15%⌋) 至少 3 款；潜力款优先 → lang_k → 成交；同店在本格最多 2 款', () => {
  const rows = [
    prow({ id: 'a', shop: 'A', langK: 2, gmv: 500 }), prow({ id: 'b', shop: 'A', langK: 2, gmv: 400 }), prow({ id: 'c', shop: 'A', langK: 2, gmv: 300 }),
    prow({ id: 'd', shop: 'D', langK: 1, gmv: 9000 }), prow({ id: 'e', shop: 'E', langK: 0, gmv: 99999, potential: false }),
    ...Array.from({ length: 15 }, (_, i) => prow({ id: `z${i}`, shop: `Z${i}`, gmv: 100 + i })),
  ];
  const cells = cellReadings(rows);
  Object.assign(cells[0], { opportunity: true });
  pickInCells(rows, cells, P);
  assert.equal(cells[0].take, 3, '20 款 × 15% = 3');
  const by = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.deepEqual(['a', 'b', 'd'].map((id) => by[id].pick), ['入选', '入选', '入选']);
  assert.equal(by.c.pick, '备选');
  assert.match(by.c.pickNote, /同店在本格已取 2 款/);
  assert.equal(by.e.pick, '淘汰', '成交最高但不是潜力款，排在潜力款后面');
  assert.equal(by.a.pickRank, 1);
});

test('⑧ 配额：方向 ≤3、每方向 ≥4、同元素 ≤4、同店 ≤2；正式位只收上架 ≥90 天，新品只进探索位（25%），探索位先给格内入选的新品', () => {
  const rows = [];
  const add = (style, n, over = {}) => { for (let i = 0; i < n; i += 1) rows.push(prow({ id: `${style}-${over.tag || ''}${i}`, shop: `${style}${over.tag || ''}${i}`, style, cell3: `标准码|休闲·城市|${style}`, pick: '入选', pickRank: i + 1, langK: 1, gmv: 5000 - i * 10, ...over })); };
  add('S1', 8); add('S3', 8); add('S5', 6); add('S7', 3); // S7 凑不满 4 款
  add('S1', 3, { tag: 'n', listedDays: 30, lane: 'momentum', gmv: 9000 });
  add('S3', 4, { tag: 'm', listedDays: 30, lane: 'momentum', pick: '淘汰', potential: true, langK: 0 });
  // 同元素：S5 里 6 款都是同一个印花版型
  for (const r of rows.filter((x) => x.style === 'S5')) r.element = '小碎花·收腰扩摆';
  // 同店：S3 前两款和 S1 第一款是同一家
  rows.find((r) => r.id === 'S3-0').shop = 'S1-shop'; rows.find((r) => r.id === 'S3-1').shop = 'S1-shop'; rows.find((r) => r.id === 'S1-0').shop = 'S1-shop';
  const q = allocateQuota(rows, P, 'seed');
  const list = rows.filter((r) => r.quota === '正式' || r.quota === '探索');
  assert.equal(list.length, 20);
  assert.deepEqual([q.formal, q.explore], [15, 5]);
  assert.deepEqual(q.directions.filter((d) => d.enabled).map((d) => d.code).sort(), ['S1', 'S3', 'S5']);
  assert.ok(!list.some((r) => r.style === 'S7'));
  assert.ok(list.filter((r) => r.quota === '正式').every((r) => r.listedDays >= 90), '正式位全是上架 ≥90 天的');
  assert.ok(list.filter((r) => r.quota === '探索').every((r) => r.listedDays < 90));
  assert.deepEqual(rows.filter((r) => r.id.startsWith('S1-n')).map((r) => r.quota), ['探索', '探索', '探索'], '格内入选的新品先进探索位，不靠抽签');
  assert.ok(list.filter((r) => r.element === '小碎花·收腰扩摆').length <= 4);
  assert.ok(list.filter((r) => r.shop === 'S1-shop').length <= 2);
  assert.match(rows.find((r) => r.style === 'S7').quotaNote, /不在前 3 个|凑不满/);
  // 同一份数据抽签结果一样
  const again = rows.map((r) => ({ ...r }));
  allocateQuota(again, P, 'seed');
  assert.deepEqual(again.map((r) => r.quota), rows.map((r) => r.quota));
  // 新品再多，探索位也只有 25%：正式位不够时不拿新品硬补
  const fresh = Array.from({ length: 30 }, (_, i) => prow({ id: `f${i}`, shop: `F${i}`, pick: '入选', listedDays: 20, lane: 'momentum', langK: 1 }));
  const qf = allocateQuota(fresh, P, 'x');
  assert.deepEqual([qf.formal, qf.explore], [0, 5]);
  // 没起量 / 已回落的新品有数据、数据说它不行：不进探索位
  const faded = Array.from({ length: 6 }, (_, i) => prow({ id: `w${i}`, shop: `W${i}`, pick: '淘汰', potential: false, listedDays: 20, lane: 'faded' }));
  assert.equal(allocateQuota(faded, P, 'x').explore, 0);
  assert.match(faded[0].quotaNote, /没拿出起量证据/);
});

test('buildMatrix 串起来：清洁 → 硬门 → 落格 → lang_k → 判格 → 择优 → 配额；验证前筛选第 1 轮是矩阵名单', () => {
  const look = { motif: '小碎花', texture: '镂空花型', dress_shape: '收腰扩摆', length: '中长', sleeve_length: '短袖', sleeve_shape: '蓬起袖' };
  const products = [];
  for (let i = 0; i < 14; i += 1) {
    const withLang = i < 4;
    products.push({
      id: `p${i}`, title: `Women ${withLang ? 'Floral Eyelet Puff Sleeve' : 'Solid Knit'} Beach Vacation Dress ${i}`, shop: `Shop${i}`, price: 35, gmv_7d: withLang ? 1400 : 500, gmv_total: i === 3 ? 8000 : withLang ? 50000 : 2000, listed_at: daysAgo(i === 3 ? 40 : 200), sales_7d: 20,
      tags: { ...seen(withLang ? look : { motif: '纯色', texture: '针织弹力', dress_shape: '收腰扩摆', length: '中长', sleeve_length: '短袖' }), rulers: { line: '柔', decoration: '繁', era: '经典' } },
    });
  }
  products.push({ ...products[0], id: 'dup', shop: 'Copycat', gmv_7d: 10 });
  products.push({ ...products[5], id: 'tight', title: 'Women Bodycon Beach Vacation Dress', shop: 'T' });
  products.push({ id: 'plain', title: 'Women Midi Dress', price: 30, gmv_7d: 100, listed_at: daysAgo(300), tags: {} });
  for (const p of products) p.grid = assignGrid(p);
  const m = buildMatrix({ products, brands: [HI, LO], now: NOW, params: { minPerDirection: 3 } });
  assert.equal(m.ledger.dup, 1);
  assert.equal(m.summary.gateCut, 1);
  assert.equal(m.rows.find((r) => r.id === 'tight').status, 'cut');
  assert.equal(m.summary.unjudged, 1, '没看过图的那款不进 264 格');
  assert.equal(m.summary.lang, 4);
  assert.deepEqual(m.summary.gmvBasis, ['7d']);
  assert.deepEqual(m.judge.opportunities, ['标准码|休闲·户外|S3']);
  const cell = m.cells.find((c) => c.cell === '标准码|休闲·户外|S3');
  assert.deepEqual([cell.G, cell.H, cell.take], [14, 4, 3], 'bodycon 那款被硬门砍掉、不进分母');
  assert.equal(cell.gateCut, 1);
  const list = m.rows.filter((r) => r.status === 'candidate');
  assert.deepEqual(list.map((r) => [r.id, r.quota]).sort(), [['p0', '正式'], ['p1', '正式'], ['p2', '正式'], ['p3', '探索']]);
  assert.equal(m.summary.candidates, 4);
  assert.equal(m.t9.cells['标准码|休闲·户外|S3'].hi.n, 4);
  assert.equal(m.rows.find((r) => r.id === 'plain').status, 'unjudged');
  assert.ok(m.rows.filter((r) => r.status === 'idle').length === 0);
  assert.equal(m.rows.filter((r) => r.status === 'reserve').length, 10, '没取到的潜力款是备选，进观察池，不拿来凑满名单');
  assert.equal(m.gates.G0.find((g) => g.name === '风格未看图占比').ok, true);
  assert.match(m.version, /^[0-9a-f]{10}$/);
  // 验证前筛选：矩阵模式下第 1、2 轮是矩阵名单、品牌语言
  const cand = list.find((r) => r.id === 'p3');
  const p = products.find((x) => x.id === cand.id);
  const res = evaluateProduct({ product: p, tags: p.tags, grid: p.grid, match: {}, brand: { name: HI.name, medianPrice: HI.medianPrice }, matrix: cand }, {}, { now: NOW });
  assert.deepEqual(res.rounds.slice(0, 3).map((r) => [r.name, r.result]), [['矩阵名单', 'pass'], ['品牌语言（只记录）', 'pass'], ['当季判定', 'pass']]);
  assert.match(res.rounds[0].reason, /探索位 · 冲量新品/);
  assert.match(res.rounds[1].reason, /lang_k 1/);
  assert.equal(funnelSummary([res], MATRIX_ROUNDS).rounds[0].name, '矩阵名单');
  const dropped = evaluateProduct({ product: p, tags: p.tags, grid: p.grid, match: {}, brand: {}, matrix: cand, manual: { candidate: { result: 'fail', note: '人工剔除：颜色太暗' } } }, {}, { now: NOW });
  assert.equal(dropped.destination, '出局');
  assert.match(dropped.reason, /颜色太暗/);
});
