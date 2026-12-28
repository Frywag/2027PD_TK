import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pricingRow, buildPricingDiscovery, main } from '../scripts/collect-pricing-ego.mjs';
import { makePng } from './helpers/mock-upstream.mjs';
import { buildActionScript } from '../src/providers/ego-adapter.mjs';
const raw = { product_id: '1731101092538978473', product_name: 'Print Maxi Dress', category: '女士休闲连衣裙', avg_price: '$35.38', real_price: '$40', total_sale_nd_cnt: '1.2万', total_sale_gmv_nd_amt: '$40万', total_sale_cnt: '8万', seller: { seller_name: 'Demo' }, is_free_shipping: 0 };
const result = () => ({ ok: true, upload: { url: 'https://static.echotik.live/upload/demo.png' }, pages: [{ page: 1, state: 'ok', status: 200, code: 0, rows: [raw], meta: { last_page: 2 } }] });
const opts = { image: 'original.png', imageHash: 'hash', maxPages: 1, baseDate: '2026-12-17', capturedAt: '2026-12-17T02:00:00Z' };

test('Ego→Python：保留完整原始行与价格口径，不把未知运费设0，不把90天当366天', () => {
  const row = pricingRow(raw);
  assert.equal(row.price_basis, 'avg_price'); assert.equal(row.price, 35.38);
  assert.equal(row.q90, 12000); assert.equal(row.q, row.q90);
  assert.equal(row.shipping_price, null); assert.equal(row.is_free_shipping, null);
  assert.deepEqual(row._raw, raw);
  assert.throws(() => pricingRow({ ...raw, product_id: Number(raw.product_id) }), /ID/);
  const report = buildPricingDiscovery(result(), opts);
  assert.equal(report.complete, false); assert.equal(report.discovery_only, true);
  assert.equal(report.long_window_collected, false); assert.equal(report.date_range_days, 90);
  assert.ok(report.warnings.some(s => s.includes('366')));
  const all = result(); all.pages[0].meta.last_page = 1;
  assert.equal(buildPricingDiscovery(all, opts).complete, true);
});

test('Ego→Python：错误页面、空结果、缺口径字段均拒绝成功产物，重复ID去重', () => {
  for (const change of [x => x.pages[0].code = 50001, x => x.pages[0].state = 'login', x => x.pages[0].rows = [], x => x.pages[0].page = 2, x => x.upload.url = '', x => x.pages[0].rows = [{ ...raw, total_sale_nd_cnt: undefined }]]) {
    const x = result(); change(x); assert.throws(() => buildPricingDiscovery(x, opts));
  }
  const x = result(); x.pages[0].rows.push({ ...raw });
  assert.equal(buildPricingDiscovery(x, opts).n, 1);
});

test('Ego采集CLI：原图字节与MIME原样传递，不覆盖已有文件；失败不落成功JSON', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tkf-pricing-ego-'));
  const image = join(dir, 'original.png'), out = join(dir, 'auto_90d.json');
  const buffer = makePng(300, 400); writeFileSync(image, buffer);
  let called = 0;
  const ego = { echotikImageSearch: async payload => {
    called += 1;
    assert.deepEqual(Buffer.from(payload.imageBase64, 'base64'), buffer);
    assert.equal(payload.filename, 'original.png'); assert.equal(payload.mime, 'image/png');
    assert.equal(payload.dateRange, 90); assert.equal(payload.rawRows, true);
    return result();
  } };
  const args = ['--image', image, '--out', out, '--space', 'test'];
  await main(args, { ego }); assert.equal(called, 1);
  assert.deepEqual(readFileSync(image), buffer);
  await assert.rejects(main(args, { ego }), /覆盖/); assert.equal(called, 1);
  const failedOut = join(dir, 'failed.json');
  await assert.rejects(main(['--image', image, '--out', failedOut, '--space', 'test'], { ego: { echotikImageSearch: async () => { throw Error('ECHOTIK_QUOTA'); } } }), /QUOTA/);
  assert.equal(existsSync(failedOut), false);
});

test('Ego采集动作：raw模式保留原字段，普通模式保持原精简格式', () => {
  const rawScript = buildActionScript('echotik-image-search', { rawRows: true, filename: 'target.webp', mime: 'image/webp' });
  assert.ok(rawScript.includes("payload.rawRows ? '(row => row)' : compactSource"));
  assert.ok(rawScript.includes('"target.webp"'));
  assert.ok(rawScript.includes('ECHOTIK_QUOTA'));
  const normal = buildActionScript('echotik-image-search', {});
  assert.ok(normal.includes('const compactSource ='));
  assert.ok(normal.includes("payload.rawRows ? '(row => row)' : compactSource"));
  new (Object.getPrototypeOf(async () => {}).constructor)(rawScript);
});
