// 矩阵式选品（v5 N04–N10）的纯函数：清洁、落格、注入、硬门槛、机会格、候选。数据都是编的。
import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanProducts, placeRow, injectRow, brandLayers, hardGates, readOpportunities, generateCandidates, signalsOf, buildMatrix, gmv30, MATRIX_DEFAULTS, UNJUDGED } from '../src/domain/matrix.mjs';
import { assignGrid } from '../src/domain/grid.mjs';
import { computeLanguage, TIER } from '../src/domain/matching.mjs';
import { normalizeProduct } from '../src/domain/products.mjs';
import { funnelSummary, evaluateProduct, MATRIX_ROUNDS } from '../src/domain/funnel.mjs';

const NOW = Date.parse('2026-12-04T00:00:00Z');
const daysAgo = (d) => new Date(NOW - d * 86_400_000).toISOString().slice(0, 10);
const seen = (axes) => ({ axes: Object.fromEntries(Object.entries(axes).map(([k, v]) => [k, { value: v, conf: 0.9, source: 'vision' }])), rulers: {}, vision: true });

test('近 30 天成交：Echotik 导出只有 7 天时按 ×30/7 折算，并认导出表的列名', () => {
  const p = normalizeProduct({ 商品Id: '1732000000000001', 商品名称: 'x', '近7天GMV($)': '7000', '总销售额($)': '90000' });
  assert.equal(p.gmv_7d, 7000);
  assert.equal(p.gmv_total, 90000);
  assert.deepEqual(gmv30(p), { value: 30000, basis: '7d' });
  assert.deepEqual(gmv30({ gmv_30d: 1200, gmv_7d: 7000 }), { value: 1200, basis: '30d' });
});

test('N04 清洁：同标题同价并成一条，标题一样价格差很多只标记，占位图不合并，价格解析不出出局', () => {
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

test('N05 落格：没看过图风格未判；人群、场景都默认又没看图 = 无格；看过图的有置信度', () => {
  const plain = placeRow(assignGrid({ title: 'Women Midi Dress Floral', tags: {} }));
  assert.equal(plain.style, UNJUDGED);
  assert.equal(plain.unplaced, true);
  assert.equal(plain.low, true);
  const plus = placeRow(assignGrid({ title: 'Plus Size Floral Midi Dress', tags: {} }));
  assert.equal(plus.unplaced, false, '人群写明就能落格');
  assert.equal(plus.cell3, `大码|休闲·城市|${UNJUDGED}`);
  const looked = placeRow(assignGrid({ title: 'Women Satin Wedding Guest Dress', tags: { ...seen({ dress_shape: '收腰扩摆', texture: '光泽垂坠' }), rulers: { line: '柔', decoration: '简', era: '经典' } } }));
  assert.equal(looked.style, 'S1');
  assert.equal(looked.confBy.style, '看图三把尺子');
  assert.equal(looked.confBy.scene, '标题');
  assert.equal(looked.low, false);
  const conflict = placeRow(assignGrid({ title: 'Yoga workout dress', tags: seen({ texture: '亮片闪光' }) }));
  assert.match(conflict.confBy.scene, /矛盾/);
  assert.equal(conflict.low, true);
});

// 一个中高价品牌（语言层）和一个较低价品牌（款式层），画像用 computeLanguage 从编的品牌款算出来
const brandTags = (axes, n, other = { motif: '纯色', texture: '雪纺', dress_shape: '直落不扩', length: '及踝', sleeve_length: '长袖' }) => Array.from({ length: n + 4 }, (_, i) => seen(i < n ? axes : other));
// TK 大盘：收腰扩摆、中长、短袖本来就很常见（不是判别元素）
const baseline = [...Array.from({ length: 30 }, () => seen({ motif: '纯色', texture: '针织弹力', dress_shape: '收腰扩摆', length: '中长', sleeve_length: '短袖' })), ...Array.from({ length: 10 }, () => seen({ motif: '条纹', texture: '雪纺', dress_shape: '直落不扩', length: '及膝', sleeve_length: '无袖' }))];
const HI = { id: 'hi', name: 'Highbrand', medianPrice: 260, status: 'candidate', language: computeLanguage(brandTags({ motif: '小碎花', texture: '镂空花型', dress_shape: '收腰扩摆', length: '中长', sleeve_length: '短袖', sleeve_shape: '蓬起袖' }, 12), { baselineTags: baseline }) };
const LO = { id: 'lo', name: 'Lowbrand', medianPrice: 79, status: 'candidate', language: computeLanguage(brandTags({ motif: '条纹', texture: '哑光平纹', dress_shape: '直落不扩', length: '大腿中', sleeve_length: '长袖' }, 12), { baselineTags: baseline }) };

test('N06 注入：语言层和款式层分开；判别元素不够 3 个不算命中；核心轴不够不臆造', () => {
  const layers = brandLayers([HI, LO, { id: 'np', name: 'NoProfile', medianPrice: 300, language: {} }], { langPriceMin: 150 });
  assert.deepEqual([layers.lang.map((b) => b.id), layers.style.map((b) => b.id), layers.noProfile.map((b) => b.id)], [['hi'], ['lo'], ['np']]);
  const like = injectRow(seen({ motif: '小碎花', texture: '镂空花型', dress_shape: '收腰扩摆', length: '中长', sleeve_length: '短袖', sleeve_shape: '蓬起袖' }), layers);
  assert.equal(like.lang.hit, true);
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

const row = (over = {}) => ({ id: over.id || Math.random().toString(36).slice(2), title: 'x', titleLower: 'x', shop: 'S', price: 35, gmv: 3000, gmvTotal: 9000, creators: 8, listedDays: 200, outOfScope: [], crowd: '标准码', scene: '休闲·城市', style: 'S3', cell3: '标准码|休闲·城市|S3', crowdDefault: true, sceneDefault: false, lang: { hit: false, brands: [] }, styleRef: { hit: false, brands: [] }, ...over });

test('N08 硬门槛：每条原因都记下；趋势款不受“上架 ≥90 天”限制；同店配额在最后，按成交留前 2', () => {
  const rows = [
    row({ id: 'cheap', price: 19 }),
    row({ id: 'young', listedDays: 30, gmv: 3000, gmvTotal: 4000 }),
    row({ id: 'youngSlow', listedDays: 30, gmv: 300, gmvTotal: 4000 }),
    row({ id: 'nobody', crowdDefault: true, sceneDefault: true }),
    row({ id: 'few', creators: 1, price: 80 }),
    row({ id: 's1', shop: 'Same', gmv: 9000 }), row({ id: 's2', shop: 'Same', gmv: 8000 }), row({ id: 's3', shop: 'Same', gmv: 7000 }), row({ id: 's4', shop: 'Same', gmv: 9500, price: 80 }),
  ];
  hardGates(rows, MATRIX_DEFAULTS, { langMedians: [200] });
  const by = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.match(by.cheap.gates.cut[0], /低于 \$25/);
  assert.equal(by.young.trend, true);
  assert.equal(by.young.gates.passed, true, '趋势款免于上架天数门槛');
  assert.match(by.youngSlow.gates.cut.join(), /上架 30 天/);
  assert.match(by.nobody.gates.cut.join(), /人群、场景都没写明/);
  assert.equal(by.few.gates.cut.length, 3, '价格、达人、价差三条都记');
  assert.deepEqual(['s1', 's2', 's3', 's4'].map((id) => [by[id].gates.passed, by[id].gates.quotaCut]), [[true, false], [true, false], [false, true], [false, false]], 's4 被价格切了，不占配额');
});

test('N09 机会格：分母是全量，带语言的款只算语言层；阈值 ±20% 扫描；N10 信号不排他、机会格补收、缺口款没语言进观察池', () => {
  const lang = (id) => ({ hit: true, best: { brandId: 'hi', name: 'Highbrand', tier: TIER.A, strength: 2, score: 0.8, elements: ['a', 'b', 'c'], medianPrice: 260 }, brands: [] });
  const rows = [];
  // 机会格：12 款，4 款带语言卖得好；同一家店 3 款带语言（第 3 款被配额截掉，落在机会格 → 补收）
  for (let i = 0; i < 8; i += 1) rows.push(row({ id: `o${i}`, shop: `Shop${i}`, gmv: 1000, cell3: '标准码|休闲·户外|S3', scene: '休闲·户外' }));
  rows.push(row({ id: 'L1', shop: 'Big', gmv: 4000, lang: lang(), cell3: '标准码|休闲·户外|S3', scene: '休闲·户外' }));
  rows.push(row({ id: 'L2', shop: 'Big', gmv: 3800, lang: lang(), cell3: '标准码|休闲·户外|S3', scene: '休闲·户外' }));
  rows.push(row({ id: 'L3', shop: 'Big', gmv: 3600, lang: lang(), cell3: '标准码|休闲·户外|S3', scene: '休闲·户外' }));
  rows.push(row({ id: 'L4', shop: 'Other', gmv: 3400, lang: lang(), cell3: '标准码|休闲·户外|S3', scene: '休闲·户外', styleRef: { hit: true, best: { brandId: 'lo', name: 'Lowbrand' }, brands: [] }, listedDays: 40, gmvTotal: 5000 }));
  // 别的格：只有款式参考、人群缺口
  rows.push(row({ id: 'gap', crowd: '大码', crowdDefault: false, gmv: 2000, cell3: '大码|休闲·城市|S5' }));
  rows.push(row({ id: 'gapLang', crowd: '大码', crowdDefault: false, gmv: 2000, cell3: '大码|休闲·城市|S5', lang: lang() }));
  rows.push(row({ id: 'unj', style: UNJUDGED, cell3: `标准码|休闲·城市|${UNJUDGED}`, gmv: 5000, lang: lang() }));
  hardGates(rows, MATRIX_DEFAULTS, { langMedians: [260] });
  const opp = readOpportunities(rows, MATRIX_DEFAULTS);
  assert.deepEqual(opp.opportunities, ['标准码|休闲·户外|S3']);
  assert.ok(!opp.cells.some((c) => c.cell.endsWith(UNJUDGED)), '未判风格的格不判');
  assert.equal(opp.sensitivity.base, 1);
  generateCandidates(rows, opp, MATRIX_DEFAULTS);
  const by = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.deepEqual(by.L4.signals, ['strong', 'trend', 'styleRef'], '一款同时命中三个信号');
  assert.equal(by.L3.gates.quotaCut, true);
  assert.equal(by.L3.recalled, true);
  assert.equal(by.L3.status, 'candidate');
  assert.equal(by.L1.tier, 1);
  assert.equal(by.gap.status, 'pool', '人群缺口但没语言 → 观察池');
  assert.deepEqual(by.gapLang.signals, ['strong', 'gap']);
  assert.equal(by.o0.status, 'none');
  assert.deepEqual(signalsOf({ gmv: 100, lang: { hit: true } }), []);
  // 同格同元素最多 4 款
  const same = Array.from({ length: 6 }, (_, i) => row({ id: `e${i}`, shop: `E${i}`, element: '小碎花', lang: lang(), cell3: 'a|b|S2' }));
  hardGates(same, MATRIX_DEFAULTS, { langMedians: [260] });
  generateCandidates(same, { opportunities: [], watch: [] }, MATRIX_DEFAULTS);
  assert.equal(same.filter((r) => r.status === 'candidate').length, 4);
  assert.match(same.find((r) => r.status === 'pool').reason, /同格同元素/);
});

test('buildMatrix 串起来：清洁 → 落格 → 注入 → 门槛 → 表 → 机会格 → 候选；验证前筛选第 1 轮是矩阵候选', () => {
  const look = { motif: '小碎花', texture: '镂空花型', dress_shape: '收腰扩摆', length: '中长', sleeve_length: '短袖', sleeve_shape: '蓬起袖' };
  const products = [];
  for (let i = 0; i < 14; i += 1) {
    const withLang = i < 4;
    products.push({
      id: `p${i}`, title: `Women ${withLang ? 'Floral Eyelet Puff Sleeve' : 'Solid Knit'} Beach Vacation Dress ${i}`, shop: `Shop${i}`, price: 35, gmv_7d: withLang ? 1400 : 500, gmv_total: 50000, creators: 6, listed_at: daysAgo(200), sales_7d: 20,
      tags: { ...seen(withLang ? look : { motif: '纯色', texture: '针织弹力', dress_shape: '收腰扩摆', length: '中长', sleeve_length: '短袖' }), rulers: { line: '柔', decoration: '繁', era: '经典' } },
    });
  }
  products.push({ ...products[0], id: 'dup', shop: 'Copycat', gmv_7d: 10 });
  products.push({ id: 'plain', title: 'Women Midi Dress', price: 30, gmv_7d: 100, tags: {} });
  for (const p of products) p.grid = assignGrid(p);
  const m = buildMatrix({ products, brands: [HI, LO], now: NOW });
  assert.equal(m.ledger.dup, 1);
  assert.equal(m.summary.unplaced, 1, '标题什么都没写、没看过图 → 无格');
  assert.equal(m.summary.lang, 4);
  assert.deepEqual(m.summary.gmvBasis, ['7d']);
  assert.deepEqual(m.opp.opportunities, ['标准码|休闲·户外|S3']);
  assert.equal(m.summary.candidates, 4);
  assert.ok(m.rows.filter((r) => r.status === 'candidate').every((r) => r.inOpportunity && r.signals.includes('strong')));
  assert.equal(m.t9.cells['标准码|休闲·户外|S3'].hi.n, 4);
  assert.equal(m.t10.find((c) => c.cell === '标准码|休闲·户外|S3').candidates, 4);
  assert.deepEqual(m.gates.G0.map((g) => [g.name, g.ok]), [['落格率', false], ['风格未判占比', true], ['低置信占比', true]], '16 款里 1 款无格，落格率 94% < 98% 要提示');
  assert.match(m.version, /^[0-9a-f]{10}$/);
  // 验证前筛选：同一款在矩阵模式下第 1、2 轮是矩阵候选、品牌语言
  const cand = m.rows.find((r) => r.status === 'candidate');
  const p = products.find((x) => x.id === cand.id);
  const res = evaluateProduct({ product: p, tags: p.tags, grid: p.grid, match: {}, brand: { name: HI.name, medianPrice: HI.medianPrice }, matrix: cand }, {}, { now: NOW });
  assert.deepEqual(res.rounds.slice(0, 3).map((r) => [r.name, r.result]), [['矩阵候选', 'pass'], ['品牌语言（只记录）', 'pass'], ['当季判定', 'pass']]);
  assert.equal(funnelSummary([res], MATRIX_ROUNDS).rounds[0].name, '矩阵候选');
  const dropped = evaluateProduct({ product: p, tags: p.tags, grid: p.grid, match: {}, brand: {}, matrix: cand, manual: { candidate: { result: 'fail', note: '人工剔除：颜色太暗' } } }, {}, { now: NOW });
  assert.equal(dropped.destination, '出局');
  assert.match(dropped.reason, /颜色太暗/);
});
