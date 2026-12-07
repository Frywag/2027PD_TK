// 品牌官网采集与监控：解析 / 比对的纯函数 + 假 Shopify 商店上的整条链路（识别 → 采集 → 再采集出变化 → 每日定时）。
// 商店、款名、价格都是编的，不碰真实网站。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { isDress, pickDressCollection, sizesOf, normalizeShopify, diffSnapshots, heatOf, snapshotOf, blockedBy, medianOf } from '../src/domain/brand-catalog.mjs';
import { createBrandSites, siteBase } from '../src/providers/brand-sites.mjs';
import { loadConfig } from '../src/config.mjs';
import { createApp } from '../src/app.mjs';

const product = (handle, { title = `${handle} Dress`, price = '200.00', compare = null, sizes = { S: true, M: true, L: false }, type = 'Dresses' } = {}) => ({
  id: handle.length * 1000, handle, title, product_type: type, tags: ['Dresses'], body_html: '<p>100% linen.</p><ul><li>Midi length</li></ul>', vendor: 'Demo',
  created_at: '2026-10-01T00:00:00Z', published_at: '2026-10-02T00:00:00Z', updated_at: '2026-11-01T00:00:00Z',
  options: [{ name: 'Color', values: ['Ivory'] }, { name: 'Size', values: Object.keys(sizes) }],
  variants: Object.entries(sizes).map(([s, ok], i) => ({ id: i, option1: 'Ivory', option2: s, price, compare_at_price: compare, available: ok })),
  images: [{ src: `https://cdn.example.com/${handle}-1.jpg` }, { src: `https://cdn.example.com/${handle}-2.jpg` }],
});

test('识别连衣裙和类目：礼品卡、配饰、促销类目都不要', () => {
  assert.ok(isDress({ title: 'Maren Midi Dress' }));
  assert.ok(isDress({ title: 'The Ivory Waltz', product_type: 'Gowns' }));
  assert.ok(isDress({ title: 'Harriet -- Salt', product_type: 'WINTER 26', tags: ['dresses', 'new'] }));
  assert.ok(!isDress({ title: 'Digital Gift Card', product_type: 'Gift Card' }));
  assert.ok(!isDress({ title: 'Silk Scarf', product_type: 'Accessories' }));
  assert.ok(!isDress({ title: 'Linen Top', product_type: 'Dresses' }));
  const picked = pickDressCollection([
    { handle: 'dresses-on-sale', title: 'Dresses on Sale', products_count: 175 },
    { handle: 'blue-dresses', title: 'Blue Dresses', products_count: 64 },
    { handle: 'baby-dresses', title: 'Baby Dresses', products_count: 51 },
    { handle: 'all-dresses', title: "Women's Dresses", products_count: 421 },
    { handle: 'all-women-dresses', title: "Women's Dresses", products_count: 300 },
    { handle: 'tops', title: 'Tops', products_count: 90 },
  ]);
  assert.equal(picked.best.handle, 'all-dresses');
  assert.ok(!picked.candidates.some((c) => ['dresses-on-sale', 'baby-dresses', 'tops'].includes(c.handle)));
  assert.equal(blockedBy(403, '<script src="https://ct.captcha-delivery.com/c.js">'), 'DataDome');
  assert.equal(blockedBy(403, '<title>Just a moment...</title>'), 'Cloudflare');
  assert.equal(blockedBy(200, '<html>'), '');
  assert.deepEqual(siteBase('www.zimmermann.example/us/'), { origin: 'https://www.zimmermann.example', prefix: '/us' });
});

test('整理商品：尺码有货、正价 / 划线价、和 P5 导入的链接对得上', () => {
  const p = product('maren-midi', { price: '150.00', compare: '220.00', sizes: { XS: false, S: true, M: true } });
  assert.deepEqual(sizesOf(p), [{ size: 'XS', available: false }, { size: 'S', available: true }, { size: 'M', available: true }]);
  const item = normalizeShopify(p, { base: 'https://shop.example.com', collection: 'dresses' });
  assert.equal(item.externalId, 'https://shop.example.com/products/maren-midi');
  assert.equal(item.price, 150);
  assert.equal(item.compareAt, 220);
  assert.equal(item.regularPrice, 220);
  assert.equal(item.onSale, true);
  assert.equal(item.available, true);
  assert.equal(item.images.length, 2);
  assert.match(item.description, /100% linen/);
  assert.equal(medianOf([100, 300, 200]), 200);
  assert.equal(medianOf([100, 200]), 150);
});

test('快照比对：上新、下架、降价、尺码售罄、补货、全部售罄；第一次只建底', () => {
  const a = snapshotOf(normalizeShopify(product('a', { price: '200.00', sizes: { S: true, M: true } }), { base: 'https://x' }));
  const b = snapshotOf(normalizeShopify(product('b', { sizes: { S: true, M: false } }), { base: 'https://x' }));
  const c = snapshotOf(normalizeShopify(product('c', { sizes: { S: true } }), { base: 'https://x' }));
  const prev = new Map([[a.externalId, a], [b.externalId, b], [c.externalId, c]]);
  assert.deepEqual(diffSnapshots(new Map(), prev), []);
  const a2 = { ...a, price: 160, sizes: { S: 0, M: 1 } };
  const b2 = { ...b, sizes: { S: 1, M: 1 } };
  const d = snapshotOf(normalizeShopify(product('d'), { base: 'https://x' }));
  const events = diffSnapshots(prev, new Map([[a2.externalId, a2], [b2.externalId, b2], [d.externalId, d]]));
  const kinds = events.map((e) => `${e.externalId.split('/').pop()}:${e.kind}`).sort();
  assert.deepEqual(kinds, ['a:price_down', 'a:sold_out', 'b:restock', 'c:gone', 'd:new']);
  assert.equal(events.find((e) => e.kind === 'price_down').detail.pct, -20);
  const allOut = diffSnapshots(new Map([[a.externalId, a]]), new Map([[a.externalId, { ...a, available: false, sizes: { S: 0, M: 0 } }]]));
  assert.equal(allOut[0].kind, 'all_sold_out');
  const heat = heatOf([...events, ...allOut]);
  assert.ok(heat.get(a.externalId).soldOut >= 3);
});

/** 假 Shopify 商店：/products.json、/cart.js、/collections.json、类目分页、畅销排序页；catalog 可以改（模拟一天后的变化）。 */
function fakeShop(catalog, { blocked = false } = {}) {
  const calls = [];
  const fetchImpl = async (url) => {
    const u = new URL(url);
    calls.push(u.pathname + u.search);
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (blocked) return new Response('<html><script src="https://ct.captcha-delivery.com/c.js"></script></html>', { status: 403 });
    if (u.pathname === '/products.json') return json({ products: [...catalog.values()].slice(0, Number(u.searchParams.get('limit')) || 30) });
    if (u.pathname === '/cart.js') return json({ currency: u.searchParams.get('currency') || 'USD', items: [] });
    if (u.pathname === '/collections.json') return json({ collections: u.searchParams.get('page') === '1' ? [{ handle: 'dresses-sale', title: 'Dresses Sale', products_count: 4 }, { handle: 'dresses', title: 'Dresses', products_count: catalog.size }] : [] });
    if (u.pathname === '/collections/dresses/products.json') {
      const page = Number(u.searchParams.get('page'));
      return json({ products: page === 1 ? [...catalog.values(), product('gift', { title: 'Digital Gift Card', type: 'Gift Card' })] : [] });
    }
    if (u.pathname === '/collections/dresses') {
      const html = u.searchParams.get('page') === '1' ? [...catalog.keys()].reverse().map((h) => `<a href="/collections/dresses/products/${h}">x</a>`).join('') : '';
      return new Response(html, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    return new Response('not found', { status: 404 });
  };
  return { fetchImpl, calls };
}

test('官网采集与监控：识别类目 → 采集建底 → 再采比出变化 → 被拦如实记 → 每天到点自动采一次', async (t) => {
  const catalog = new Map(['maren-midi', 'iris-maxi', 'olive-mini'].map((h) => [h, product(h, { price: h === 'iris-maxi' ? '300.00' : '200.00' })]));
  const shop = fakeShop(catalog);
  const blockedShop = fakeShop(new Map(), { blocked: true });
  const fetchImpl = (url, init) => (new URL(url).host === 'blocked.example.com' ? blockedShop.fetchImpl(url, init) : shop.fetchImpl(url, init));
  const dir = mkdtempSync(join(tmpdir(), 'tkf-brand-'));
  const config = loadConfig({ DATA_DIR: dir, LOG_DIR: join(dir, 'logs'), PORT: '0', TRUST_LOOPBACK: '1' });
  const app = createApp(config, { notify: () => {}, brandSites: createBrandSites({ fetchImpl, paceMs: 0, retries: 0 }) });
  app.start();
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  t.after(async () => { app.stop(); await new Promise((r) => app.server.close(r)); app.store.close(); });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const api = async (path, body, method = body ? 'POST' : 'GET') => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json();
    if (!r.ok) { const e = new Error(`${path} ${r.status} ${j.error}`); e.status = r.status; throw e; }
    return j;
  };
  const settle = async () => { for (let i = 0; i < 200; i++) { const { jobs } = await api('/api/jobs?status=queued,running'); if (!jobs.length) return; await new Promise((r) => setTimeout(r, 50)); } };

  const { brand } = await api('/api/brands', { name: 'Demo Atelier', url: 'https://shop.example.com', medianPrice: 260, status: 'target' });
  const { brand: other } = await api('/api/brands', { name: 'Walled Garden', url: 'https://blocked.example.com', medianPrice: 300, status: 'target' });

  // 识别：Shopify、跳过促销类目选中 dresses、美元
  await api('/api/brands/probe', { brandIds: [brand.id, other.id] });
  await settle();
  let brands = (await api('/api/brands')).brands;
  let b = brands.find((x) => x.id === brand.id);
  assert.equal(b.meta.site.platform, 'shopify');
  assert.equal(b.meta.site.collection.handle, 'dresses');
  assert.equal(b.meta.site.currency, 'USD');
  assert.equal(brands.find((x) => x.id === other.id).meta.site.blocked, 'DataDome');

  // 第一次采集：3 款（礼品卡筛掉）、畅销名次、中位价按官网正价重算、只建底不出变化
  const first = (await api('/api/brands/collect', { brandIds: [brand.id, other.id] })).job;
  await settle();
  const j1 = (await api(`/api/jobs/${first.id}`)).job;
  assert.equal(j1.status, 'done', j1.error);
  assert.match(j1.message, /Demo Atelier 3 款/);
  assert.match(j1.message, /Walled Garden 被拦/);
  brands = (await api('/api/brands')).brands;
  b = brands.find((x) => x.id === brand.id);
  assert.equal(b.stats.products, 3);
  assert.equal(b.medianPrice, 200);
  assert.equal(b.meta.seedMedian, 260);
  assert.equal(b.meta.catalog.ranked, 3);
  assert.equal(b.lastRun.status, 'done');
  assert.equal(brands.find((x) => x.id === other.id).lastRun.status, 'blocked');
  assert.equal((await api('/api/brands/monitor')).events.length, 0);
  assert.ok(shop.calls.every((c) => !/sort_by=best-selling/.test(c) || c.startsWith('/collections/dresses?')));

  // 一天后：一款降价、一款 S 码售罄、一款下架、上了一款新
  catalog.get('maren-midi').variants.forEach((v) => { v.price = '160.00'; });
  catalog.get('olive-mini').variants.find((v) => v.option2 === 'S').available = false;
  catalog.delete('iris-maxi');
  catalog.set('nova-slip', product('nova-slip', { title: 'Nova Slip Dress', price: '240.00' }));
  await api('/api/brands/collect', { brandIds: [brand.id] });
  await settle();
  const mon = await api('/api/brands/monitor?days=7');
  const kinds = mon.events.map((e) => `${e.title}:${e.kind}`).sort();
  assert.deepEqual(kinds, ['Nova Slip Dress:new', 'iris-maxi Dress:gone', 'maren-midi Dress:price_down', 'olive-mini Dress:sold_out']);
  assert.ok(mon.hot.some((x) => x.title === 'olive-mini Dress'));
  const onlyDrops = await api(`/api/brands/monitor?days=7&kinds=price_down&brandId=${brand.id}`);
  assert.equal(onlyDrops.events.length, 1);
  const cat = await api(`/api/brands/${brand.id}/catalog?sort=new`);
  assert.equal(cat.total, 4);
  assert.equal(cat.products[0].title, 'Nova Slip Dress');
  assert.ok(cat.products.find((p) => p.title === 'iris-maxi Dress').goneAt);
  assert.deepEqual(cat.products.find((p) => p.title === 'olive-mini Dress').sizes.map((s) => s.available), [false, true, false]);

  // 人工改类目
  await assert.rejects(api(`/api/brands/${brand.id}/site`, { handle: 'not a handle!' }, 'PUT'), (e) => e.status === 400);
  const manual = await api(`/api/brands/${brand.id}/site`, { handle: 'https://shop.example.com/collections/dresses?page=2' }, 'PUT');
  assert.equal(manual.brand.meta.site.collection.handle, 'dresses');
  assert.equal(manual.brand.meta.site.manual, true);

  // 每天定时：到点排一次，当天不再排；没打开不排
  assert.equal(app.tickBrandMonitor(new Date(2026, 11, 8, 10, 0)), null);
  await api('/api/brands/monitor', { enabled: true, time: '09:30', scope: 'targets' }, 'PUT');
  await assert.rejects(api('/api/brands/monitor', { time: '9点半' }, 'PUT'), (e) => e.status === 400);
  assert.equal(app.tickBrandMonitor(new Date(2026, 11, 8, 9, 0)), null);
  const job = app.tickBrandMonitor(new Date(2026, 11, 8, 9, 31));
  assert.equal(job.type, 'brand.collect');
  assert.deepEqual([...job.params.brandIds].sort(), [brand.id, other.id].sort());
  assert.equal(app.tickBrandMonitor(new Date(2026, 11, 8, 18, 0)), null);
  await settle();
});
