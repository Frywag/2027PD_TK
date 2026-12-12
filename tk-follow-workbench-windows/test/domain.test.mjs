import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_DIR } from '../src/config.mjs';
import { csvObjects, parseCsv, toCsv } from '../src/lib/csv.mjs';
import { buildXlsx, readWorkbookSheets, sheetObjects } from '../src/lib/xlsx.mjs';
import { tagFromText, mergeTags, parseVisionTags, needsVision, estimateVisionCost } from '../src/domain/tagging.mjs';
import { profileFromScoredRows, scoreProduct, computeLanguage, TIER } from '../src/domain/matching.mjs';
import { assignGrid, sceneFromTitle, crowdFor, styleFor, opportunityCells } from '../src/domain/grid.mjs';
import { evaluateProduct, springSales, funnelSummary } from '../src/domain/funnel.mjs';
import { p001PurchaseCost, p001Price, tailCny, echotikCmax, tkCmax, competitorStats, pricingDecision, weightedPercentile } from '../src/domain/pricing.mjs';
import { parseNumber, parseRange, parseDate, normalizeProduct, rankAndFilter, parseProductFile } from '../src/domain/products.mjs';
import { median, isTarget, SEED_BRANDS, parseBrandProducts } from '../src/domain/brands.mjs';
import { buildDossier, complianceCheck, templateCopy, dossierXlsx } from '../src/domain/copywriting.mjs';
import { fusionReadiness, fusionFileName, PROMPT_TEMPLATES } from '../src/domain/fusion.mjs';

const BUDDYLOVE = join(REPO_DIR, '产品自动化文件整理', '4把top1000的通过8轮漏斗完成产品筛选', 'BuddyLove匹配_1197款（按照2层筛选的结果）', 'BuddyLove匹配结果.csv');
const hasRepoFile = (file) => existsSync(file) && !readFileSync(file, 'utf8').startsWith('version https://git-lfs');

test('BuddyLove 回归：导入打分画像后复现原来的总分和分档', { skip: !hasRepoFile(BUDDYLOVE) && '仓库里的 BuddyLove CSV 还是 LFS 指针（git lfs pull 后再跑）' }, () => {
  const rows = csvObjects(readFileSync(BUDDYLOVE, 'utf8'));
  const language = profileFromScoredRows(rows, { brand: 'Buddy Love' });
  let maxResidual = 0;
  let same = 0;
  for (const r of rows) {
    const axes = {};
    for (const k of ['motif', 'texture', 'dress_shape', 'length', 'collar', 'sleeve_length', 'sleeve_shape', 'color_family', 'color_saturation', 'color_value']) if (r[k]) axes[k] = { value: r[k] };
    const s = scoreProduct({ axes, signatureWords: String(r['核心签名词'] || '').split('|').filter(Boolean), negativeWords: r['硬反信号'] === '是' ? ['x'] : [] }, language);
    maxResidual = Math.max(maxResidual, Math.abs(s.score - Number(r['总分'])));
    if (s.tier === r['判定']) same += 1;
  }
  assert.ok(maxResidual <= 0.0021, `最大残差 ${maxResidual}`);
  // 只有正好落在 0.50 边界上、原表四舍五入后的 2 款不一致
  assert.ok(same >= rows.length - 2, `一致 ${same}/${rows.length}`);
});

test('打标：关键词规则、合并时按轴决定听谁并记待复核、需要看图的判断、花费预估', () => {
  const text = tagFromText('Women Floral Lace Puff Sleeve Mini Dress V Neck A-Line');
  assert.equal(text.axes.length.value, '大腿中');
  assert.equal(text.axes.collar.value, 'V领');
  assert.equal(text.axes.sleeve_shape.value, '蓬起袖');
  assert.ok(text.signatureWords.includes('lace'));
  const vision = parseVisionTags({ axes: { length: { value: '及膝', conf: 0.9 }, motif: { value: '大花卉' }, collar: '火星领' }, rulers: { line: '柔' }, selling_point_3s: true });
  assert.equal(vision.axes.collar, undefined, '词表外的值丢掉');
  const merged = mergeTags(text, vision);
  assert.equal(merged.axes.length.value, '大腿中', '裙长是文字可信的轴：冲突时听文字');
  assert.equal(merged.axes.length.alt, '及膝');
  assert.ok(merged.review.includes('length'));
  assert.equal(merged.axes.motif.value, '大花卉');
  assert.equal(merged.sellingPoint3s, true);
  assert.equal(needsVision(mergeTags(tagFromText('Dress'), null)), true);
  assert.equal(needsVision(merged), false);
  assert.ok(estimateVisionCost(100).yuan > 0);
  assert.ok(tagFromText('Womens Sweater Dress').negativeWords.includes('sweater dress'));
});

test('品牌画像：从打过标的商品算签名 DNA / 回避', () => {
  const mk = (motif, texture, length) => ({ axes: { motif: { value: motif }, texture: { value: texture }, length: { value: length }, sleeve_length: { value: '短袖' }, sleeve_shape: { value: '蓬起袖' } }, signatureWords: ['lace'] });
  const brand = [...Array(8).fill(mk('小碎花', '镂空花型', '大腿中')), ...Array(2).fill(mk('纯色', '哑光平纹', '大腿中'))];
  const market = [...Array(18).fill(mk('纯色', '光泽垂坠', '及踝')), ...Array(2).fill(mk('小碎花', '哑光平纹', '大腿中'))];
  const lang = computeLanguage(brand, { brand: 'X', baselineTags: market });
  assert.ok(lang.classes.dna.some((i) => i.value === '小碎花'));
  assert.ok(lang.classes.avoid.some((i) => i.value === '及踝'));
  assert.ok(lang.signatureValues.motif.includes('小碎花'));
  assert.deepEqual(lang.signatureWords, ['lace']);
  const s = scoreProduct(mk('小碎花', '镂空花型', '大腿中'), lang);
  assert.equal(s.tier, TIER.A);
  assert.equal(scoreProduct({ ...mk('小碎花', '镂空花型', '大腿中'), negativeWords: ['jumpsuit'] }, lang).tier, TIER.X);
});

test('格子：人群按顺序判，场景取最正式，婚礼宾客拆分规则，节日是时间标签', () => {
  assert.equal(crowdFor({}, 'Maternity Plus Size Floral Dress').crowd, '孕期');
  assert.equal(crowdFor({}, 'Plus Size 2X Maxi').crowd, '大码');
  assert.equal(crowdFor({}, 'Floral Dress').crowd, '标准码');
  assert.equal(crowdFor({}, 'Petite Floral Dress').height, '娇小');
  assert.equal(sceneFromTitle('Casual Beach Vacation Dress for Wedding Guest').main, '半正式·户外');
  assert.equal(sceneFromTitle('Formal Wedding Guest Gown').main, '正式·城市');
  assert.equal(sceneFromTitle('Floral Mini Dress').main, '休闲·城市');
  const holiday = sceneFromTitle('Christmas Party Sequin Dress');
  assert.equal(holiday.main, '半正式·城市');
  assert.ok(holiday.timeTags.includes('圣诞'));
  assert.equal(styleFor({ rulers: { line: '柔', decoration: '繁', era: '经典' } }, '').code, 'S3');
  assert.equal(styleFor({}, 'Boho Floral Maxi').code, 'S3');
  const g = assignGrid({ title: 'Bodycon Club Party Dress', tags: { axes: { dress_shape: { value: '贴身包住' } } } });
  assert.ok(g.outOfScope.includes('贴身款（退货高）'));
  assert.equal(g.cell, '标准码|半正式·城市');
});

test('机会格子六条', () => {
  const items = [];
  for (let i = 0; i < 12; i++) items.push({ cell: 'A', gmv: i < 4 ? 5000 : 1000, hasLanguage: i < 4, potential: i === 0 });
  const [a] = opportunityCells(items);
  assert.equal(a.opportunity, true);
  assert.ok(a.languageVsNone >= 3);
  const [b] = opportunityCells(items.slice(0, 5));
  assert.equal(b.opportunity, false);
  assert.ok(b.failed.includes('count'));
});

test('漏斗：逐轮判定、观察池、否决、人工改判、供应链四项', () => {
  const tags = { axes: { length: { value: '大腿中' }, dress_shape: { value: '收腰扩摆' }, texture: { value: '镂空花型' }, motif: { value: '小碎花' }, sleeve_length: { value: '短袖' }, sleeve_shape: { value: '蓬起袖' } }, sellingPoint3s: true, signatureWords: ['lace'] };
  const product = { title: 'Floral Lace Mini Dress for Brunch', price: 30, cover_url: 'x', creators: 20, sales_30d: 400, gmv_30d: 12000, listed_at: '2025-06-01T00:00:00Z' };
  const match = { score: 0.8, tier: TIER.A, signature: { yes: true, words: ['lace'] }, sub: { motif: 1, texture: 1 }, hits: ['motif', 'texture', 'sleeve'] };
  const grid = { scene: '精致休闲·城市', sceneDefaulted: false, attrs: { 合身度: '合身' }, outOfScope: [], timeTags: ['春夏'] };
  const monthly = { '2026-02': 50, '2026-03': 120, '2026-04': 150, '2026-05': 160 };
  const now = Date.parse('2026-12-01');
  const input = { product, tags, grid, match, brand: { name: 'Buddy Love', medianPrice: 188 }, monthly, reviews: { total: 100, bad: 10, painTags: ['偏小紧'] } };
  const ok = evaluateProduct(input, {}, { now });
  assert.equal(ok.destination, '待供应链审查');
  assert.equal(ok.grade, '稳妥款');
  assert.deepEqual(springSales(monthly), { year: '2026', byMonth: { 2: 50, 3: 120, 4: 150, 5: 160 }, total: 480, rising: true });

  assert.equal(evaluateProduct({ ...input, match: { ...match, tier: TIER.C, score: 0.55 } }, {}, { now }).destination, '观察池');
  assert.equal(evaluateProduct({ ...input, product: { ...product, price: 80 } }, {}, { now }).destination, '出局');
  assert.match(evaluateProduct({ ...input, product: { ...product, title: 'Christmas Lace Dress' } }, {}, { now }).reason, /节日/);
  const weakDemand = evaluateProduct({ ...input, product: { ...product, creators: 1 } }, {}, { now });
  assert.equal(weakDemand.destination, '观察池');
  assert.equal(weakDemand.stoppedAt, '需求证据');
  // 人工把“成交结构”改成强
  const fixed = evaluateProduct({ ...input, product: { ...product, creators: 1 }, manual: { demand: { checks: { 成交结构: { grade: '强' } } } } }, {}, { now });
  assert.equal(fixed.destination, '待供应链审查');
  const supply = { checks: { 成本: '通过', 工艺难度: '通过', 特殊面料: '通过', 上身效果: '通过' } };
  assert.equal(evaluateProduct({ ...input, manual: { supply } }, {}, { now }).destination, '保留');
  assert.equal(evaluateProduct({ ...input, manual: { supply: { checks: { ...supply.checks, 成本: '不通过' } } } }, {}, { now }).destination, '淘汰');
  const summary = funnelSummary([ok, weakDemand]);
  assert.equal(summary.total, 2);
  assert.equal(summary.rounds[0].entered, 2);
});

test('定价：P001 例子 $33 / 0.4kg / 1.5cm → ¥87.3188，三套口径', () => {
  assert.equal(tailCny({ weightKg: 0.4, heightCm: 1.5 }), 58.888 * 0.65);
  assert.equal(tailCny({ weightKg: 0.5, heightCm: 2 }), 72.352 * 0.65);
  assert.equal(p001PurchaseCost(33).purchaseCny, 87.3188);
  assert.equal(p001Price(87.3188).priceUsd, 33);
  assert.equal(echotikCmax(40).cmaxUsd, Math.round(((1 - 0.08) * 40 * (1 - 0.06 - 0 - 0.15 - 0.2) - 1.5 - 7.06) * 100) / 100);
  assert.equal(tkCmax(41.18)[0].cmaxUsd, Math.round((((41.18 * 0.6 - 1.5) / 1.08) - 1 - 7.99) * 100) / 100);
  const d = pricingDecision({ price: 33, qualityCostCny: 80 });
  assert.equal(d.go, true);
  assert.equal(pricingDecision({ price: 33, qualityCostCny: 95 }).go, false);
  assert.equal(weightedPercentile([10, 20, 30], [1, 1, 100], 0.5), 30);
  const st = competitorStats([{ id: 'a', price: 30, shipping: 0, sales: 100 }, { id: 'b', price: 12, shipping: 1, sales: 10 }, { id: 'c', price: 35, sales: 5 }, { id: 'd', price: 999, sales: 1 }]);
  assert.equal(st.anchor.id, 'a');
  assert.equal(st.outliers, 1);
  assert.equal(st.suggestedPrice, 30);
  assert.equal(st.cheapSellers, 1);
});

test('商品：数字格式、日期、各来源字段别名、top N 与 30 天兜底', () => {
  assert.equal(parseNumber('1.99万'), 19900);
  assert.equal(parseNumber('274.27K'), 274270);
  assert.equal(parseNumber('$5.16万'), 51600);
  assert.equal(parseNumber('$47.13'), 47.13);
  assert.equal(parseNumber('10%'), 0.1);
  assert.equal(parseNumber('NA'), null);
  assert.deepEqual(parseRange('$32.99 - 42.25'), { min: 32.99, max: 42.25 });
  assert.equal(parseDate('1700000000').slice(0, 10), '2023-11-14');
  const p = normalizeProduct({ 商品ID: '1732187702262862577', 商品名称: 'Dress', 店铺名称: 'WIHOLL TikTok分析档案', '均价(USD)': '27.59', 近30天销量: '180', '近30天GMV(USD)': '4981.8', 上架时间: '1710000000' });
  assert.equal(p.shop, 'WIHOLL');
  assert.equal(p.price, 27.59);
  assert.equal(p.url, 'https://echotik.live/products/1732187702262862577');
  assert.equal(normalizeProduct({ pid: '1', title: 'x' }), null);
  const ego = normalizeProduct({ pid: '1234567', title: 'x', sales_nd: '1.2万', gmv_nd: '$3万' }, { dateRangeDays: 90 });
  assert.equal(ego.sales_90d, 12000);
  const list = [{ id: '1', sales_90d: 10, sales_30d: 5 }, { id: '2', sales_90d: 50, sales_30d: 0 }, { id: '3', sales_30d: 99 }, { id: '4', sales_90d: 30, sales_30d: 3 }];
  const { kept, dropped } = rankAndFilter(list, { window: 90, topN: 2, minSales30d: 1 });
  assert.deepEqual(kept.map((k) => k.product.id), ['3', '4']);
  assert.equal(kept[0].fallback, true);
  assert.ok(dropped.some((d) => d.product.id === '2' && /不动销/.test(d.reason)));
});

test('导入文件：CSV 带标签、月销补充 CSV、xlsx 商品明细', () => {
  const csv = toCsv(['商品ID', '商品名称', '均价(USD)', '近30天销量', 'length', 'motif', 'sleeve_length', 'sleeve_shape', '核心签名词'], [['1732187702262862577', 'Lace Dress', '27.59', '180', '大腿中', '小碎花', '无袖', '', 'lace']]);
  const a = parseProductFile(Buffer.from(csv), 'x.csv');
  assert.equal(a.items[0].tags.axes.sleeve_shape.value, '无');
  assert.deepEqual(a.items[0].tags.signatureWords, ['lace']);
  const enrich = parseProductFile(Buffer.from(toCsv(['pid', 'm2', 'm3', 'm4', 'm5', 'total_rev', 'r1', 'r2', 'pain_tags'], [['1732187702262862577', '55', '3091', '2937', '1848', '100', '3', '4', '胸身']])), 'e.csv');
  assert.equal(enrich.kind, 'enrichment-csv');
  assert.equal(enrich.items[0].enrichment.monthly['2026-03'], 3091);
  assert.equal(enrich.items[0].enrichment.reviews.bad, 7);
  const xlsx = buildXlsx([{ name: '0.说明', headers: ['x'], rows: [['y']] }, { name: '4.商品明细', headers: ['店铺名称', '商品名称', '商品ID', '近30天销量'], rows: [['S', '裙子', '1732187702262862577', 12]] }]);
  const b = parseProductFile(xlsx, 'a.xlsx');
  assert.equal(b.items.length, 1);
  assert.equal(b.items[0].product.sales_30d, 12);
});

test('xlsx / csv 读写来回一致（中文、数字、引号、换行）', () => {
  const buf = buildXlsx([{ name: '表一', headers: ['名称', '数'], rows: [['连衣裙 "A"', 3.5], ['换\n行', 0]] }]);
  const sheets = readWorkbookSheets(buf);
  assert.equal(sheets[0].name, '表一');
  assert.deepEqual(sheetObjects(sheets[0].rows)[0], { 名称: '连衣裙 "A"', 数: '3.5' });
  const rows = parseCsv(toCsv(['a', 'b'], [['x,y', 'he said "hi"\nok']]));
  assert.deepEqual(rows[1], ['x,y', 'he said "hi"\nok']);
});

test('品牌：中位价门槛 $180 → 13 个目标品牌；P5 商品表解析', () => {
  assert.equal(SEED_BRANDS.length, 24);
  assert.equal(SEED_BRANDS.filter((b) => isTarget(b, 180)).length, 13);
  assert.equal(SEED_BRANDS.filter((b) => isTarget(b, 150)).length, 14);
  assert.equal(isTarget({ medianPrice: 100, status: 'target' }), true);
  assert.equal(isTarget({ medianPrice: 900, status: 'excluded' }), false);
  assert.equal(median([3, 1, 2, 4]), 2.5);
  const rows = parseBrandProducts(toCsv(['brand_id', 'brand', '商品名', '原价', '现价', '主图URL', '商品URL'], [['BR-08', 'Vici', 'Ivy Ribbed Mini Dress', '64.00', '37.99', 'https://x/a.jpg', 'https://x/p'], ['BR-01', 'Free People', 'NA', 'NA', 'NA', 'NA', 'NA']]));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].price, 37.99);
});

test('文案与溶图：档案自动字段、合规检查不误报禁区、交付检查', () => {
  const dossier = buildDossier({ selection: { styleCode: 'QYFTK01' }, product: { id: '1', title: 'Dress', price: 30 }, tags: {}, grid: { crowd: '大码', scene: '休闲·城市' }, match: { tier: 'A 同语言', score: 0.8 }, brand: { name: 'Buddy Love' } });
  assert.equal(dossier.auto.basic.商品ID, '1');
  assert.equal(dossier.opsPack.length, 12);
  assert.deepEqual(complianceCheck(dossier.sellingPoints, { brandNames: ['Buddy Love'] }), []);
  assert.equal(complianceCheck({ positioning: { en: 'Just like Buddy Love, the best dress' } }, { brandNames: ['Buddy Love'] }).length, 2);
  const draft = templateCopy(dossier);
  assert.equal(draft.mainImages.length, 9);
  assert.ok(dossierXlsx({ ...dossier, sellingPoints: { ...dossier.sellingPoints, ...draft } }).length > 1000);
  assert.equal(fusionFileName('QYFTK01', 'compare'), 'QYFTK01_fusion_compare');
  assert.deepEqual(fusionReadiness({ generations: [], brandRefs: [] }).missing.length, 3);
  assert.equal(fusionReadiness({ generations: [{ isFinal: true, status: 'done', kind: 'fusion' }, { kind: 'compare', status: 'done' }], brandRefs: [{ url: 'https://x' }] }).ready, true);
  assert.match(PROMPT_TEMPLATES.fusion.build({ brand: 'Buddy Love', refRoles: ['版型参考', '设计语言参考'] }), /^图1是版型参考，图2是设计语言参考/);
});

test('下载图片：不向图床要 AVIF；链接指定了 AVIF 在 Mac / Windows 上转 JPEG，转不了报清楚', async () => {
  const { downloadImage, IMAGE_ACCEPT } = await import('../src/providers/fetch-image.mjs');
  const { writeFileSync } = await import('node:fs');
  assert.ok(!/avif|webp/.test(IMAGE_ACCEPT));
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x20, 0x00, 0x10, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9]);
  const avif = Buffer.concat([Buffer.from([0, 0, 0, 0x1c]), Buffer.from('ftypavif'), Buffer.alloc(40)]);
  const seen = [];
  const reply = (body, type) => async (url, init) => { seen.push(init.headers.accept); return new Response(body, { status: 200, headers: { 'content-type': type } }); };
  const ok = await downloadImage('https://cdn.shopify.com/s/files/x.jpg', { fetchImpl: reply(jpeg, 'image/jpeg') });
  assert.equal(ok.info.format, 'jpeg');
  assert.equal(seen[0], IMAGE_ACCEPT);
  await assert.rejects(downloadImage('https://cdn.example.com/x.avif', { fetchImpl: reply(avif, 'image/avif'), platform: 'linux' }), /AVIF 格式，本机转不成 JPEG/);
  // Mac：sips 把 AVIF 转成 JPEG（这里用假的 sips 写出一张 JPEG）
  const run = (bin, args, opts, cb) => { assert.equal(bin, 'sips'); writeFileSync(args[args.length - 1], jpeg); cb(null); };
  const mac = await downloadImage('https://cdn.example.com/x.avif', { fetchImpl: reply(avif, 'image/avif'), platform: 'darwin', run });
  assert.equal(mac.info.format, 'jpeg');
  assert.equal(mac.convertedFrom, 'avif');
  // Windows：PowerShell 调系统 WIC 转（这里用假的 powershell 写出一张 JPEG；输入输出路径走环境变量）
  const winRun = (bin, args, opts, cb) => { assert.equal(bin, 'powershell.exe'); assert.ok(args.includes('-EncodedCommand')); assert.match(opts.env.TKF_IN, /in\.avif$/); writeFileSync(opts.env.TKF_OUT, jpeg); cb(null); };
  const win = await downloadImage('https://cdn.example.com/x.avif', { fetchImpl: reply(avif, 'image/avif'), platform: 'win32', run: winRun });
  assert.equal(win.info.format, 'jpeg');
  assert.equal(win.convertedFrom, 'avif');
});
