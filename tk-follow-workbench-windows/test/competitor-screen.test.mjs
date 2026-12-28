import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { screenGroup, displayedUsdPrice, titleFeatures, main } from '../scripts/screen-competitors.mjs';

const target = { id: 'target', title: 'Women Floral Sleeveless Flowy Maxi Dress Summer' };
const row = { id: 'r1', title: 'Floral Sleeveless Flowy Maxi Dress Summer', url: 'https://example.com/product/r1', priceText: '$32-$45\n\n(￥200)', sales30dText: '1.2万', totalSalesText: '8万', shipping: null };
const evaluate = (r, t = target) => screenGroup({ rows: [r] }, t, { now: new Date('2026-12-17T00:00:00Z') }).rows[0];

test('竞品初筛：区分美元价格区间与人民币，保留未知运费和累计销量口径', () => {
  assert.deepEqual(displayedUsdPrice(row), { min: 32, max: 45, basis: 'displayed_range' });
  assert.equal(displayedUsdPrice({ priceText: '￥200' }).min, null);
  assert.equal(displayedUsdPrice({ priceText: '$0' }).min, null);
  const result = evaluate(row);
  assert.equal(result.screening.status, 'needs_review');
  assert.equal(result.shipping, null);
  assert.equal(result.screening.landedPriceUsd, null);
  assert.equal(result.sales30d, 12000);
  const noSales = evaluate({ ...row, sales30dText: null });
  assert.equal(noSales.sales30d, null);
  assert.ok(noSales.screening.missingEvidence.some(x => x.includes('30天销量')));
});

test('竞品初筛：明显袖长/季节/裙长差异被排除；不因高销量改变结论', () => {
  const result = evaluate({ ...row, title: 'Long Sleeve Turtleneck Mini Dress Winter', sales30dText: '999万' });
  assert.equal(result.screening.status, 'excluded');
  assert.ok(result.screening.reasons.length >= 3);
  assert.equal(evaluate({ ...row, title: 'Bikini Swimsuit' }).screening.status, 'excluded');
  assert.equal(titleFeatures('Sleeveless long summer sun dress').sleeve, 'sleeveless');
  assert.equal(titleFeatures('Sleeveless long summer sun dress').length, 'maxi');
  assert.equal(titleFeatures('A-Line Slim-Fit Dress').fit, null, '矛盾标题不能认定版型匹配');
});

test('竞品初筛：自商品和已知重复家族不充数，两个目标分别审核', () => {
  const r = screenGroup({ rows: [{ ...row, id: 'target' }, { ...row, familyId: 'f' }, { ...row, id: 'r2', familyId: 'f' }] }, target);
  assert.equal(r.summary.excluded, 2);
  assert.equal(evaluate(row, { id: 'other-target', title: 'Bodycon Long Sleeve Mini Dress Winter' }).screening.status, 'excluded');
});

test('竞品初筛：标题相同不足以通过，已核实规格/运费/材质/图片证据齐全才输出到手价', () => {
  const verified = { ...row, price: 32, shipping: 0, review: {
    comparability: 'confirmed', priceVerified: true, shippingVerified: true, skuVerified: true,
    materialVerified: true, salesVerified: true, reviewedBy: 'tester', evidence: '人工核对商品图、同规格价格和包邮条款', checkedAt: '2026-12-16T00:00:00Z',
  } };
  assert.equal(evaluate(verified).screening.status, 'eligible_for_pricing');
  assert.equal(evaluate(verified).screening.landedPriceUsd, 32);
  assert.equal(evaluate({ ...verified, shipping: null }).screening.status, 'needs_review');
  assert.equal(evaluate({ ...verified, review: { ...verified.review, checkedAt: '2025-01-01' } }).screening.status, 'needs_review');
  assert.equal(evaluate({ ...verified, title: 'Winter Long Sleeve Mini Dress' }).screening.status, 'excluded', '人工确认不能静默覆盖硬冲突');
});

test('竞品脚本：可独立读JSON生成报告，拒绝覆盖源文件和无目标输入', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tkf-screen-'));
  const input = join(dir, 'input.json'), output = join(dir, 'result.json');
  const raw = JSON.stringify({ results: [{ styleCode: 'S1', target, rows: [row] }] });
  writeFileSync(input, raw);
  await main(['--input', input, '--styles', 'S1', '--out', output]);
  assert.equal(existsSync(output), true);
  assert.equal(readFileSync(input, 'utf8'), raw);
  await assert.rejects(main(['--input', input, '--out', output]), /拒绝覆盖/);
  await assert.rejects(main(['--input', input, '--out', input]), /拒绝覆盖/);
  await assert.rejects(main(['--input', input, '--styles', 'missing', '--out', join(dir, 'new.json')]), /款号/);
  assert.throws(() => screenGroup({ rows: [row] }, {}), /缺少目标/);
});
