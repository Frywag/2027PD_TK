// 一键第 1～2 步（限连衣裙）：假 Shopify 官网 + 假 Ego 榜单 + 模拟方舟，不碰真实网站、不花钱。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadConfig } from '../src/config.mjs';
import { createApp } from '../src/app.mjs';
import { createEgoAdapter } from '../src/providers/ego-adapter.mjs';
import { createBrandSites } from '../src/providers/brand-sites.mjs';
import { startMockUpstream } from './helpers/mock-upstream.mjs';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeShop(catalog, img) {
  return async (url) => {
    const u = new URL(url);
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (u.pathname === '/products.json') return json({ products: [...catalog.values()].slice(0, Number(u.searchParams.get('limit')) || 30) });
    if (u.pathname === '/cart.js') return json({ currency: 'USD', items: [] });
    if (u.pathname === '/collections.json') return json({ collections: [{ handle: 'dresses', title: 'Dresses', products_count: catalog.size }] });
    if (u.pathname === '/collections/dresses/products.json') {
      const page = Number(u.searchParams.get('page'));
      return json({ products: page === 1 ? [...catalog.values(), { id: 1, handle: 'gift', title: 'Digital Gift Card', product_type: 'Gift Card', tags: [], variants: [], images: [] }] : [] });
    }
    if (u.pathname === '/collections/dresses') return new Response(`<a href="/collections/dresses/products/${[...catalog.keys()][0]}">x</a>`, { status: 200, headers: { 'content-type': 'text/html' } });
    return new Response('not found', { status: 404 });
  };
}

function shopProduct(handle, index, img) {
  return {
    id: 1000 + index, handle, title: `Floral Lace Puff Sleeve Mini Dress ${index}`, product_type: 'Dresses', tags: ['Dresses'],
    body_html: '<p>100% polyester. Midi length.</p>', vendor: 'Demo',
    created_at: '2026-10-01T00:00:00Z', published_at: '2026-10-02T00:00:00Z', updated_at: '2026-11-01T00:00:00Z',
    options: [{ name: 'Color', values: ['Ivory'] }, { name: 'Size', values: ['S', 'M'] }],
    variants: [
      { id: index * 2 + 1, option1: 'Ivory', option2: 'S', price: '220.00', compare_at_price: null, available: true },
      { id: index * 2 + 2, option1: 'Ivory', option2: 'M', price: '220.00', compare_at_price: null, available: true },
    ],
    images: [{ src: img(`brand-${index}`) }],
  };
}

test('一键第1至2步：品牌语言 → 采榜 → 筛选 → 存封面 → 打标；零入选与登录阻塞可续跑', async (t) => {
  const mock = await startMockUpstream();
  const img = (id) => `${mock.url.replace('/api/v3', '')}/img/${id}.png`;
  const catalog = new Map(Array.from({ length: 12 }, (_, i) => { const h = `dress-${i}`; return [h, shopProduct(h, i, img)]; }));
  const dir = mkdtempSync(join(tmpdir(), 'tkf-wf12-'));
  const config = loadConfig({ DATA_DIR: dir, LOG_DIR: join(dir, 'logs'), ARK_API_KEYS: 'test-key-1', ARK_BASE_URL: mock.url, LLM_MODEL: 'mock-text', VLM_MODEL: 'mock-vision', PORT: '0', TRUST_LOOPBACK: '1' });
  let rankingError = '';
  const ego = createEgoAdapter({
    execute: async (action, payload) => {
      if (action === 'echotik-ranking') {
        if (rankingError) throw new Error(rankingError);
        const pages = [];
        for (let p = payload.startPage; p < payload.startPage + payload.pages; p++) {
          const rows = p > 1 ? [] : Array.from({ length: 10 }, (_, i) => ({
            pid: `17320000000000${p}${i}`, title: 'Floral Lace Mini Dress', price: '$29.99',
            sales_nd: String(3000 - i * 10), sales_30d: String(900 - i), gmv_30d: '$2.5万', creators: '25', videos: '40',
            cover: img(`tk-${p}-${i}`), shop: `Shop${i}`,
          }));
          pages.push({ page: p, status: 200, code: 0, rows });
        }
        return { pages, headers: { has: true } };
      }
      if (action === 'status') return { ok: true };
      throw new Error(`unexpected ${action}`);
    },
  });
  const shop = fakeShop(catalog, img);
  const fetchImpl = (url, init) => (new URL(url).host === 'blocked.example.com'
    ? Promise.resolve(new Response('<title>Just a moment...</title>', { status: 403 }))
    : shop(url, init));
  const app = createApp(config, { ego, notify: () => {}, brandSites: createBrandSites({ fetchImpl, paceMs: 0, retries: 0 }) });
  app.start();
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  t.after(async () => { app.stop(); await new Promise((r) => app.server.close(r)); app.store.close(); await mock.close(); });
  const call = async (path, { method = 'GET', body } = {}) => {
    const headers = body !== undefined ? { 'content-type': 'application/json' } : {};
    const res = await fetch(base + path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { const e = new Error(`${path} → ${res.status} ${data.error}`); e.status = res.status; throw e; }
    return data;
  };
  const terminal = ['done', 'failed', 'blocked', 'canceled'];
  const waitFlow = async (projectId, timeout = 30000) => {
    const start = Date.now();
    let flow = null;
    while (Date.now() - start < timeout) {
      const p = await call(`/api/projects/${projectId}`);
      flow = p.project.stepState?.workflow12;
      if (flow && terminal.includes(flow.status)) {
        const { jobs } = await call(`/api/jobs?projectId=${projectId}&status=queued,running`);
        if (!jobs.length) return { flow, project: p.project, steps: p.steps };
      }
      await wait(60);
    }
    throw new Error(`流程一直没停：${JSON.stringify(flow)}`);
  };

  const { brand } = await call('/api/brands', { method: 'POST', body: { name: 'Demo Atelier', url: 'https://shop.example.com', medianPrice: 260, status: 'target' } });
  const { brand: walled } = await call('/api/brands', { method: 'POST', body: { name: 'Walled Atelier', url: 'https://blocked.example.com', medianPrice: 300, status: 'target' } });
  const { project } = await call('/api/projects', { method: 'POST', body: { name: '一键12验证', category: '连衣裙', brandIds: [brand.id], params: { taxonomy: 'dress', filter: { window: 90, topN: 8, minSales: 1, minSales30d: 1 } } } });

  // 1) 正常从品牌开始（品牌还没有任何商品）一路跑到第 2 步结束
  const started = await call(`/api/projects/${project.id}/run-steps12`, { method: 'POST', body: {} });
  assert.equal(started.flow.stage, 'brand.prepare-language');
  const first = await waitFlow(project.id);
  assert.equal(first.flow.status, 'done', first.flow.message);
  assert.equal(first.flow.stage, 'complete');
  const { jobs } = await call(`/api/jobs?projectId=${project.id}&limit=50`);
  const types = jobs.map((j) => j.type).sort();
  assert.deepEqual(types, ['brand.prepare-language', 'echotik.collect', 'products.covers', 'products.filter', 'products.tag']);
  assert.ok(jobs.every((j) => j.status === 'done'), jobs.map((j) => `${j.type}:${j.status}:${j.error || ''}`).join('\n'));
  assert.ok(!jobs.some((j) => j.type === 'matrix.build'), '到第 2 步应停下，不建矩阵');
  const brandAfter = (await call(`/api/brands/${brand.id}`)).brand;
  assert.equal(brandAfter.language.sampleCount, 12);
  assert.equal(brandAfter.meta.site.platform, 'shopify');
  const products = await call(`/api/projects/${project.id}/products?limit=50`);
  assert.equal(products.total, 8);
  assert.equal(products.counts.dropped, 2);
  assert.equal(products.counts.tagged, 8);
  assert.ok(products.products.every((p) => p.cover_file && p.tags.length), '保留款要有封面文件和标签');
  const stepMap = Object.fromEntries(first.steps.map((s) => [s.key, s.state]));
  assert.equal(stepMap.brands, 'done');
  assert.equal(stepMap.echotik, 'done');
  assert.equal(stepMap.grid, 'todo');
  const catalogAt = brandAfter.meta.catalog.at;

  // 2) 再跑一次：项目已有完整第 2 步数据 → 直接复用，不再采榜/存封面/打标，也不重采官网
  await call(`/api/projects/${project.id}/run-steps12`, { method: 'POST', body: {} });
  const second = await waitFlow(project.id);
  assert.equal(second.flow.status, 'done', second.flow.message);
  assert.match(second.flow.message, /复用项目已有数据/);
  const jobs2 = (await call(`/api/jobs?projectId=${project.id}&limit=50`)).jobs.filter((j) => j.params?.flowRunId === second.flow.runId);
  assert.deepEqual(jobs2.map((j) => j.type), ['brand.prepare-language'], '有现成第 2 步数据时不再重复采集');
  const prep = jobs2.find((j) => j.type === 'brand.prepare-language');
  assert.match(prep.message || '', /复用已有数据完成第 2 步/);
  const brandAgain = (await call(`/api/brands/${brand.id}`)).brand;
  assert.equal(brandAgain.meta.catalog.at, catalogAt, '复用语言不应重新采官网');

  // 2.5) 部分品牌采不到：用已准备好的品牌继续，第 1 步如实列缺失
  const { project: partial } = await call('/api/projects', { method: 'POST', body: { name: '一键12部分品牌', category: '连衣裙', brandIds: [brand.id, walled.id], params: { taxonomy: 'dress', filter: { window: 90, topN: 8, minSales: 1, minSales30d: 1 } } } });
  await call(`/api/projects/${partial.id}/run-steps12`, { method: 'POST', body: {} });
  const part = await waitFlow(partial.id);
  assert.equal(part.flow.status, 'done', part.flow.message);
  const prepPart = (await call(`/api/jobs?projectId=${partial.id}&limit=50`)).jobs.find((j) => j.type === 'brand.prepare-language');
  assert.match(prepPart.message || '', /可用 1\/2/);
  assert.match(prepPart.message || '', /Walled Atelier/);
  assert.equal(part.steps.find((s) => s.key === 'brands').state, 'partial');

  // 3) 筛选后 0 款：明确停在第 2 步，不继续存封面/打标，也不建矩阵
  const { project: empty } = await call('/api/projects', { method: 'POST', body: { name: '一键12零入选', category: '连衣裙', brandIds: [brand.id], params: { taxonomy: 'dress', filter: { window: 90, topN: 8, minSales: 999999, minSales30d: 1 } } } });
  await call(`/api/projects/${empty.id}/run-steps12`, { method: 'POST', body: {} });
  const zero = await waitFlow(empty.id);
  assert.equal(zero.flow.status, 'failed');
  assert.match(zero.flow.message, /筛选后没有符合条件的商品/);
  const zeroTypes = (await call(`/api/jobs?projectId=${empty.id}&limit=50`)).jobs.map((j) => `${j.type}:${j.status}`).sort();
  assert.deepEqual(zeroTypes, ['brand.prepare-language:done', 'echotik.collect:done', 'products.filter:failed']);

  // 4) Echotik 登录阻塞：停在采榜，处理后继续同一个任务并跑完
  const { project: blocked } = await call('/api/projects', { method: 'POST', body: { name: '一键12登录阻塞', category: '连衣裙', brandIds: [brand.id], params: { taxonomy: 'dress', filter: { window: 90, topN: 8, minSales: 1, minSales30d: 1 } } } });
  rankingError = 'ECHOTIK_LOGIN_REQUIRED（需要登录 Echotik）';
  await call(`/api/projects/${blocked.id}/run-steps12`, { method: 'POST', body: {} });
  const stop = await waitFlow(blocked.id);
  assert.equal(stop.flow.status, 'blocked');
  assert.match(stop.flow.message, /ECHOTIK_LOGIN_REQUIRED/);
  const blockedJob = (await call(`/api/jobs/${stop.flow.jobId}`)).job;
  assert.equal(blockedJob.type, 'echotik.collect');
  assert.equal(blockedJob.status, 'blocked');
  assert.deepEqual((await call(`/api/jobs?projectId=${blocked.id}&limit=50`)).jobs.map((j) => j.type).sort(), ['brand.prepare-language', 'echotik.collect']);

  rankingError = '';
  await call(`/api/jobs/${blockedJob.id}/resume`, { method: 'POST', body: {} });
  const resumed = await waitFlow(blocked.id);
  assert.equal(resumed.flow.status, 'done', resumed.flow.message);
  const resumedJobs = (await call(`/api/jobs?projectId=${blocked.id}&limit=50`)).jobs;
  assert.ok(resumedJobs.some((j) => j.type === 'products.tag' && j.status === 'done'));

  // 5) 项目已有第 2 步数据（筛选保留 + 全部打标，例如导入过官方导出表）：复用已有结果，不重新采榜、不重跑品牌采集
  const { project: cached } = await call('/api/projects', { method: 'POST', body: { name: '一键12复用已有数据', category: '连衣裙', brandIds: [brand.id], params: { taxonomy: 'dress', filter: { window: 90, topN: 8, minSales: 1, minSales30d: 1 } } } });
  const cachedIds = Array.from({ length: 6 }, (_, i) => `17330000000000${i}`);
  const droppedId = '1733000000000099';
  for (const [i, id] of cachedIds.entries()) {
    app.repo.upsertProduct({ id, title: `Floral Lace Mini Dress ${i}`, price: 29.99, sales_30d: 500 + i, sales_90d: 1200, url: `https://echotik.live/products/${id}`, source: 'csv' });
    app.repo.setProductTags(id, { axes: { garment_type: { value: '连衣裙', conf: 0.9, source: 'imported' }, neckline: { value: '方领', conf: 0.8, source: 'imported' } } }, 'imported');
  }
  app.repo.upsertProduct({ id: droppedId, title: 'Floral Lace Mini Dress Drop', price: 29.99, sales_30d: 0, sales_90d: 0, url: `https://echotik.live/products/${droppedId}`, source: 'csv' });
  app.repo.setProjectProducts(cached.id,
    cachedIds.map((id, i) => ({ product: app.repo.getProduct(id), rank: i + 1 })),
    [{ product: app.repo.getProduct(droppedId), reason: '近 30 天销量 0 < 1' }]);
  rankingError = 'ECHOTIK_SHOULD_NOT_BE_CALLED';
  await call(`/api/projects/${cached.id}/run-steps12`, { method: 'POST', body: {} });
  const cacheFlow = await waitFlow(cached.id);
  assert.equal(cacheFlow.flow.status, 'done', cacheFlow.flow.message);
  assert.match(cacheFlow.flow.message, /复用项目已有数据/);
  const cacheJobs = (await call(`/api/jobs?projectId=${cached.id}&limit=50`)).jobs;
  assert.deepEqual(cacheJobs.map((j) => j.type), ['brand.prepare-language'], '复用已有数据时不再采榜/存封面/打标');
  assert.equal(cacheJobs[0].status, 'done');
  assert.match(cacheJobs[0].message || '', /复用已有数据完成第 2 步/);
  const cachedSteps = Object.fromEntries(cacheFlow.steps.map((s) => [s.key, s.state]));
  assert.equal(cachedSteps.echotik, 'done', '已打标的保留款视为第 2 步完成');
  assert.equal(cachedSteps.grid, 'todo');
  rankingError = '';
});
