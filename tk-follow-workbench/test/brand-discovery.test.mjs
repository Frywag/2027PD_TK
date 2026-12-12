// 找新品牌：候选解析、判达标的纯函数 + 假商店 / 假大模型 / 假网站排名上的整条链路（推荐 → 实测官网 → 加进品牌库并采集）。
// 也测“新旧采集怎么替换”：导入的旧款官网上没了记下架、设计语言只算在售 + 近一年下架的。
// 商店、品牌名、价格都是编的，不碰真实网站。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { domainOf, registrableDomain, parseLeadText, judgeLead, ageFit, parseModelLeads, sortLeads, toUsd, libraryIndex, LEAD_POOL, leadPrompt, CATEGORIES, categoryItems, thresholdFor } from '../src/domain/brand-discovery.mjs';
import { isDress, looksLikeDress, inLanguageWindow, catalogOrder } from '../src/domain/brand-catalog.mjs';
import { createBrandSites } from '../src/providers/brand-sites.mjs';
import { createLlm } from '../src/providers/llm.mjs';
import { loadConfig } from '../src/config.mjs';
import { createApp } from '../src/app.mjs';

test('域名、粘贴名单、模型回复的解析', () => {
  assert.deepEqual(domainOf('https://www.zimmermann.com/us/'), { host: 'www.zimmermann.com', key: 'zimmermann.com', url: 'https://www.zimmermann.com/us' });
  assert.equal(domainOf('us.example-label.com/collections/dresses').url, 'https://us.example-label.com');
  assert.equal(domainOf('not a domain'), null);
  assert.equal(registrableDomain('shop.label.co.uk'), 'label.co.uk');
  const pasted = parseLeadText('Demo Label | demolabel.com\n- https://www.other-label.com/collections/all\nOnly Name\n\n3. Third, third.myshopify.com');
  assert.deepEqual(pasted.map((x) => [x.name, x.key]), [['Demo Label', 'demolabel.com'], ['Other Label', 'other-label.com'], ['Only Name', ''], ['Third', 'third.myshopify.com']]);
  const model = parseModelLeads({ brands: [
    { name: 'Good Pick', domain: 'www.goodpick.com', dressUrl: 'https://www.goodpick.com/dresses', ageMin: 26, ageMax: 40, audience: '职场 × 通勤', priceGuess: '250', reason: '通勤' },
    { name: 'Wrong Url', domain: 'wrongurl.com', dressUrl: 'https://elsewhere.com/dresses' },
    { name: 'No Domain', domain: '' }, { domain: 'noname.com' }] });
  assert.deepEqual(model.map((x) => x.name), ['Good Pick', 'Wrong Url']);
  assert.equal(model[0].listUrl, 'https://www.goodpick.com/dresses');
  assert.equal(model[0].priceGuess, 250);
  assert.equal(model[1].listUrl, '', '类目页不在品牌自己的域名下就不要');
  const lib = libraryIndex([{ name: 'Café Label', url: 'https://www.cafelabel.com' }]);
  assert.ok(lib.has({ key: 'cafelabel.com', name: 'x' }));
  assert.ok(lib.has({ key: 'other.com', name: 'cafe label' }));
  assert.ok(LEAD_POOL.length >= 300 && LEAD_POOL.every((x) => x.key && CATEGORIES[x.category]));
  assert.ok(LEAD_POOL.filter((x) => x.category === 'dresses').every((x) => x.age?.length === 2 && x.audience));
  for (const key of Object.keys(CATEGORIES)) assert.ok(LEAD_POOL.filter((x) => x.category === key).length >= 25, `${key} 候选池至少 25 个`);
  assert.equal(new Set(LEAD_POOL.map((x) => x.key)).size, LEAD_POOL.length, '候选池不重复');
  const [, user] = leadPrompt({ ageMin: 25, ageMax: 45, threshold: 200, count: 10, exclude: ['Demo'], names: ['Only Name'] });
  assert.match(user.content, /aged 25-45/);
  assert.match(user.content, /\$200/);
  assert.match(user.content, /Only Name/);
});

test('判达标：中位价对门槛、连衣裙太少、非美元按约数汇率、打不开、待核价；年龄段对不对得上', () => {
  const at = '2026-12-01T00:00:00Z';
  assert.equal(judgeLead({}).verdict, 'unchecked');
  assert.equal(judgeLead({ checkedAt: at, dead: true }).verdict, 'dead');
  assert.equal(judgeLead({ checkedAt: at, blocked: 'DataDome' }).verdict, 'check');
  assert.equal(judgeLead({ checkedAt: at, dresses: 40, median: 260, currency: 'USD' }, { threshold: 180 }).verdict, 'pass');
  assert.equal(judgeLead({ checkedAt: at, dresses: 40, median: 260, currency: 'USD' }, { threshold: 300 }).verdict, 'low');
  assert.equal(judgeLead({ checkedAt: at, dresses: 6, median: 900, currency: 'USD' }).verdict, 'few');
  assert.equal(judgeLead({ checkedAt: at, dresses: 6, median: 900, currency: 'USD', sampled: true }).verdict, 'pass', '浏览器只抽样一页，不按款数判');
  const fx = judgeLead({ checkedAt: at, dresses: 30, median: 500, currency: 'AUD' }, { threshold: 180 });
  assert.deepEqual(fx, { verdict: 'fx', medianUsd: 325 });
  assert.equal(toUsd(100, 'XYZ'), null);
  assert.equal(ageFit([25, 40]), 'fit');
  assert.equal(ageFit([18, 26]), 'young');
  assert.equal(ageFit([45, 65]), 'mature');
  assert.equal(ageFit(null), '');
  const sorted = sortLeads([
    { name: 'Low', verdict: 'low', info: { rank: 10 } }, { name: 'Pass small', verdict: 'pass', info: { rank: 900000 } },
    { name: 'Pass big', verdict: 'pass', info: { rank: 20000 } }, { name: 'Dead', verdict: 'dead', info: {} }]);
  assert.deepEqual(sorted.map((x) => x.name), ['Pass big', 'Pass small', 'Low', 'Dead']);
});

test('新旧替换的规则：法语款名、设计语言只算在售和近一年下架的、在售的先打标', () => {
  assert.ok(isDress({ title: 'Robe ALEXINE', product_type: 'Robes' }));
  assert.ok(isDress({ title: 'Vestido Luna', product_type: 'Vestidos' }));
  assert.ok(!isDress({ title: 'Robe Kimono', product_type: 'Sleepwear' }));
  assert.ok(!isDress({ title: 'Silk Robe', product_type: 'Loungewear' }));
  assert.ok(looksLikeDress('Robe MANON'));
  const now = Date.parse('2026-12-07T00:00:00Z');
  assert.ok(inLanguageWindow({ goneAt: '' }, { now }));
  assert.ok(inLanguageWindow({ goneAt: '2026-03-01T00:00:00Z' }, { now }));
  assert.ok(!inLanguageWindow({ goneAt: '2025-11-01T00:00:00Z' }, { now }));
  const order = [{ id: 'gone', goneAt: '2026-01-01', lastSeenAt: '2025-12-01' }, { id: 'imported' }, { id: 'live', lastSeenAt: '2026-12-01' }].sort((a, b) => catalogOrder(a) - catalogOrder(b)).map((x) => x.id);
  assert.deepEqual(order, ['live', 'imported', 'gone']);
});

const dress = (handle, price, i) => ({
  id: i + 1, handle, title: `${handle} Dress`, product_type: 'Dresses', tags: ['dresses'], body_html: '<p>Cotton.</p>', vendor: 'Demo',
  created_at: '2026-10-01T00:00:00Z', published_at: '2026-10-02T00:00:00Z', updated_at: '2026-11-01T00:00:00Z',
  options: [{ name: 'Size', values: ['S', 'M'] }], variants: [{ id: 1, option1: 'S', price: String(price), compare_at_price: null, available: true }, { id: 2, option1: 'M', price: String(price), compare_at_price: null, available: true }],
  images: [{ src: `https://cdn.example.com/${handle}.jpg` }],
});

/** 几家假商店：贵的、便宜的、澳元的、被拦的、打不开的。 */
function fakeWeb() {
  const shops = {
    'pricey.test': { price: 300, n: 20 },
    'cheap.test': { price: 90, n: 20 },
    'aussie.test': { price: 500, n: 20, currency: 'AUD' },
    'atelier.test': { price: 220, n: 18 },
    'modelpick.test': { price: 410, n: 16 },
  };
  const calls = [];
  const fetchImpl = async (url) => {
    const u = new URL(url);
    calls.push(u.host + u.pathname);
    const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.host === 'walled.test') return new Response('<html><script src="https://ct.captcha-delivery.com/c.js"></script></html>', { status: 403 });
    const host = u.host.replace(/^www\./, '');
    const shop = shops[host];
    if (!shop) { const e = new TypeError('fetch failed'); e.cause = { code: 'ENOTFOUND' }; throw e; }
    const items = Array.from({ length: shop.n }, (_, i) => dress(`${host.split('.')[0]}-${i}`, shop.price, i));
    if (u.pathname === '/products.json') return json({ products: items.slice(0, 1) });
    if (u.pathname === '/cart.js') return json({ currency: shop.currency || 'USD', items: [] });
    if (u.pathname === '/collections.json') return json({ collections: u.searchParams.get('page') === '1' ? [{ handle: 'dresses', title: 'Dresses', products_count: shop.n }] : [] });
    if (u.pathname === '/collections/dresses/products.json') return json({ products: u.searchParams.get('page') === '1' ? items : [] });
    if (u.pathname.startsWith('/collections/dresses')) return new Response('', { status: 200, headers: { 'content-type': 'text/html' } });
    return new Response('not found', { status: 404 });
  };
  return { fetchImpl, calls };
}

test('找新品牌：粘贴名单 + 大模型推荐 → 实测官网和网站排名 → 判达标 → 加进品牌库并采集 → 忽略的不再核', async (t) => {
  const web = fakeWeb();
  const dir = mkdtempSync(join(tmpdir(), 'tkf-discover-'));
  const config = loadConfig({ DATA_DIR: dir, LOG_DIR: join(dir, 'logs'), PORT: '0', TRUST_LOOPBACK: '1', LLM_BASE_URL: 'https://llm.example.com/v1', LLM_API_KEY: 'test-key', LLM_MODEL: 'demo-text' });
  const prompts = [];
  const llmFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    prompts.push(body.messages.map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n'));
    const content = JSON.stringify({ brands: [
      { name: 'Model Pick', domain: 'www.modelpick.test', ageMin: 27, ageMax: 42, audience: '浪漫甜美 × 日常约会', family: '精致浪漫女性化', priceGuess: 380, reason: '编的推荐' },
      { name: 'Ghost Label', domain: 'ghost-label.test', ageMin: 25, ageMax: 40, priceGuess: 300, reason: '编错的官网' },
      { name: 'Only Name', domain: 'cheap.test', ageMin: 18, ageMax: 26, reason: '补的官网' }] });
    return new Response(JSON.stringify({ model: 'demo-text', choices: [{ message: { content }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 10 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const ranks = { 'pricey.test': { rank: 40_000, rank30: 52_000, date: '2026-12-06' }, 'modelpick.test': { rank: 900_000, rank30: 800_000, date: '2026-12-06' } };
  const rankCalls = [];
  const app = createApp(config, {
    notify: () => {}, brandSites: createBrandSites({ fetchImpl: web.fetchImpl, paceMs: 0, retries: 0 }),
    llm: createLlm({ ...config.llm, fetchImpl: llmFetch }),
    siteRank: { rank: async (key) => { rankCalls.push(key); return ranks[key] || null; } },
  });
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
  const settle = async () => { for (let i = 0; i < 300; i++) { const { jobs } = await api('/api/jobs?status=queued,running'); if (!jobs.length) return; await new Promise((r) => setTimeout(r, 50)); } };

  await api('/api/brands', { name: 'Demo Atelier', url: 'https://atelier.test', medianPrice: 260 });
  await assert.rejects(api('/api/brands/discover', { sources: ['paste'], text: '  ' }), (e) => e.status === 400);

  const text = 'Pricey Label | pricey.test\nCheap Label, cheap.test\nAussie Label | aussie.test\nWalled Label | walled.test\nGone Label | gone.test\nAtelier again | https://atelier.test/collections/all\nOnly Name';
  const { job } = await api('/api/brands/discover', { sources: ['paste', 'model'], text, count: 10, ageMin: 25, ageMax: 45 });
  await settle();
  const j1 = (await api(`/api/jobs/${job.id}`)).job;
  assert.equal(j1.status, 'done', j1.error);
  assert.match(prompts[0], /aged 25-45/);
  assert.match(prompts[0], /Only Name/, '只有名字的请大模型补官网');
  assert.match(prompts[0], /Demo Atelier/, '品牌库里有的告诉模型别再推荐');
  let data = await api('/api/brands/leads');
  const by = Object.fromEntries(data.leads.map((l) => [l.name, l]));
  assert.ok(!by['Atelier again'], '品牌库里已有的不进候选');
  assert.equal(by['Pricey Label'].verdict, 'pass');
  assert.equal(by['Pricey Label'].info.dresses, 20);
  assert.equal(by['Pricey Label'].info.median, 300);
  assert.equal(by['Pricey Label'].info.rank, 40_000);
  assert.equal(by['Pricey Label'].rankLabel, '火');
  assert.equal(by['Cheap Label'].verdict, 'low');
  assert.equal(by['Cheap Label'].ageFit, 'young', '同一个域名：粘贴的名字优先，模型补的年龄段留下');
  assert.equal(by['Aussie Label'].verdict, 'fx');
  assert.equal(by['Aussie Label'].medianUsd, 325);
  assert.equal(by['Walled Label'].verdict, 'check');
  assert.match(by['Walled Label'].info.checkNote, /没有类目页地址/);
  assert.equal(by['Gone Label'].verdict, 'dead');
  assert.equal(by['Ghost Label'].verdict, 'dead', '模型编错的官网核不出来');
  assert.equal(by['Model Pick'].verdict, 'pass');
  assert.deepEqual(by['Model Pick'].info.sources, ['model']);
  assert.equal(by['Model Pick'].info.audience, '浪漫甜美 × 日常约会');
  assert.equal(data.leads[0].name, 'Pricey Label', '达标的里网站越火越靠前');
  assert.ok(!rankCalls.includes('atelier.test'));

  // 门槛调高：不用重核，读的时候重新判
  await api('/api/brands/threshold', { threshold: 350 }, 'PUT');
  data = await api('/api/brands/leads');
  assert.equal(data.leads.find((l) => l.name === 'Pricey Label').verdict, 'low');
  assert.equal(data.leads.find((l) => l.name === 'Model Pick').verdict, 'pass');
  await api('/api/brands/threshold', { threshold: 180 }, 'PUT');

  // 加进品牌库并采集；忽略一个
  data = await api('/api/brands/leads');
  const id = (name) => data.leads.find((l) => l.name === name).id;
  const added = await api('/api/brands/leads/add', { ids: [id('Pricey Label'), id('Aussie Label')], collect: true });
  assert.deepEqual(added.added.map((x) => x.name), ['Pricey Label', 'Aussie Label']);
  assert.ok(added.job);
  await api(`/api/brands/leads/${id('Cheap Label')}`, { status: 'ignored' }, 'PUT');
  await assert.rejects(api(`/api/brands/leads/${id('Cheap Label')}`, { status: 'added' }, 'PUT'), (e) => e.status === 400);
  await settle();
  const brands = (await api('/api/brands')).brands;
  const pricey = brands.find((b) => b.name === 'Pricey Label');
  assert.equal(pricey.medianPrice, 300);
  assert.equal(pricey.target, true);
  assert.equal(pricey.meta.medianSource, 'site');
  assert.equal(pricey.meta.seedMedian, undefined, '找新品牌加进来的不算“报告值”');
  assert.match(pricey.source, /粘贴名单/);
  assert.equal(pricey.stats.products, 20, '加完马上采集了官网');
  const aussie = brands.find((b) => b.name === 'Aussie Label');
  assert.equal(aussie.medianPrice, 325);
  assert.equal(aussie.meta.medianSource, 'estimate');
  data = await api('/api/brands/leads');
  assert.equal(data.leads.find((l) => l.name === 'Pricey Label').status, 'added');

  // 再找一次：品牌库里的、忽略的、两周内核过的都不重核
  rankCalls.length = 0;
  const again = (await api('/api/brands/discover', { sources: ['paste'], text })).job;
  await settle();
  const j2 = (await api(`/api/jobs/${again.id}`)).job;
  assert.equal(j2.status, 'done', j2.error);
  assert.match(j2.message, /实测 0 个候选/);
  assert.deepEqual(rankCalls, []);
  const forced = (await api('/api/brands/discover', { sources: ['paste'], text, recheck: true })).job;
  await settle();
  assert.match((await api(`/api/jobs/${forced.id}`)).job.message, /实测 4 个候选.*品牌库已有 3 个/, '重核：Walled、Gone，加上“只有名字”那行请模型补官网带回来的 Model Pick、Ghost；忽略的 Cheap、已加入的不算');
});

test('新旧替换：导入的款官网上没了记下架；打标和设计语言只用在售 + 近一年下架的', async (t) => {
  const web = fakeWeb();
  const dir = mkdtempSync(join(tmpdir(), 'tkf-replace-'));
  const config = loadConfig({ DATA_DIR: dir, LOG_DIR: join(dir, 'logs'), PORT: '0', TRUST_LOOPBACK: '1' });
  const app = createApp(config, { notify: () => {}, brandSites: createBrandSites({ fetchImpl: web.fetchImpl, paceMs: 0, retries: 0 }), siteRank: { rank: async () => null } });
  app.start();
  t.after(async () => { app.stop(); app.store.close(); });
  const { repo, jobs } = app;
  const brand = repo.upsertBrand({ name: 'Demo Atelier', url: 'https://atelier.test', medianPrice: 260 });
  // 导入的一款，官网链接和现在的对得上；一款官网上已经没有了
  repo.upsertBrandProduct(brand.id, { externalId: 'https://atelier.test/products/atelier-0', title: 'atelier-0 Dress', url: 'https://atelier.test/products/atelier-0', price: 220 });
  repo.upsertBrandProduct(brand.id, { externalId: 'https://atelier.test/products/old-style', title: 'Old Style Dress', url: 'https://atelier.test/products/old-style', price: 180 });
  const job = jobs.enqueue('brand.collect', { params: { brandIds: [brand.id] } });
  for (let i = 0; i < 200 && !['done', 'failed'].includes(app.store.getJob(job.id).status); i++) await new Promise((r) => setTimeout(r, 50));
  const done = app.store.getJob(job.id);
  assert.equal(done.status, 'done', done.error);
  const products = repo.listBrandProducts(brand.id);
  assert.equal(products.length, 19, '18 款在售 + 1 款导入的旧款；对得上的那款合并成一行');
  const old = products.find((p) => p.title === 'Old Style Dress');
  assert.ok(old.goneAt, '导入的旧款记为下架');
  assert.ok(!products.find((p) => p.title === 'atelier-0 Dress').goneAt);
  assert.ok(inLanguageWindow(old), '刚下架的还算进设计语言');
  assert.ok(!inLanguageWindow(old, { now: Date.parse(old.goneAt) + 400 * 86_400_000 }), '满一年后不再算');
  const logs = app.store.listJobLogs ? app.store.listJobLogs(job.id) : [];
  if (logs.length) assert.ok(logs.some((l) => /之前导入的 1 款官网上已经没有/.test(l.message)));
});

test('找新品牌：服务器读不了的，大模型给了类目页就用 Ego 抽样一页核价；加进品牌库带上类目页走浏览器路线', async (t) => {
  const { createEgoAdapter } = await import('../src/providers/ego-adapter.mjs');
  const egoCalls = [];
  const ego = createEgoAdapter({
    execute: async (action, payload) => {
      egoCalls.push(payload.url);
      const tile = (n) => ({ id: `w${n}`, title: n === 4 ? 'Knit Cardigan' : `Walled Dress ${n}`, url: `https://www.walled.test/p/walled-dress-${n}`, price: 200 + n * 40, currency: 'USD', image: `https://img.example.com/w${n}.jpg` });
      return { ok: true, pages: [{ n: 1, via: 'dom', items: [1, 2, 3, 4].map(tile) }] };
    },
  });
  const fetchImpl = async (url) => {
    const u = new URL(url);
    if (u.host.endsWith('walled.test')) return new Response('<html><script src="https://ct.captcha-delivery.com/c.js"></script></html>', { status: 403 });
    const e = new TypeError('fetch failed'); e.cause = { code: 'ENOTFOUND' }; throw e;
  };
  const llmFetch = async () => new Response(JSON.stringify({ model: 'demo-text', choices: [{ message: { content: JSON.stringify({ brands: [{ name: 'Walled Label', domain: 'www.walled.test', dressUrl: 'https://www.walled.test/c/dresses', ageMin: 25, ageMax: 40, audience: '职场 × 通勤', priceGuess: 260, reason: '编的' }] }) }, finish_reason: 'stop' }], usage: {} }), { status: 200, headers: { 'content-type': 'application/json' } });
  const dir = mkdtempSync(join(tmpdir(), 'tkf-discover2-'));
  const config = loadConfig({ DATA_DIR: dir, LOG_DIR: join(dir, 'logs'), PORT: '0', TRUST_LOOPBACK: '1', LLM_BASE_URL: 'https://llm.example.com/v1', LLM_API_KEY: 'test-key', LLM_MODEL: 'demo-text' });
  const app = createApp(config, { notify: () => {}, ego, llm: createLlm({ ...config.llm, fetchImpl: llmFetch }), brandSites: createBrandSites({ fetchImpl, paceMs: 0, retries: 0 }), siteRank: { rank: async () => null } });
  app.start();
  t.after(async () => { app.stop(); app.store.close(); });
  const waitJob = async (job) => { for (let i = 0; i < 300 && !['done', 'failed'].includes(app.store.getJob(job.id).status); i++) await new Promise((r) => setTimeout(r, 50)); return app.store.getJob(job.id); };
  const job = app.jobs.enqueue('brand.discover', { params: { sources: ['model'], count: 5, threshold: 180, browser: true } });
  const done = await waitJob(job);
  assert.equal(done.status, 'done', done.error);
  assert.deepEqual(egoCalls, ['https://www.walled.test/c/dresses']);
  const lead = app.repo.listLeads()[0];
  assert.equal(lead.info.dresses, 3, '开衫不算');
  assert.equal(lead.info.median, 280);
  assert.equal(lead.info.sampled, true);
  assert.equal(judgeLead(lead.info, { threshold: 180 }).verdict, 'pass', '抽样的不按“连衣裙太少”判');
  assert.equal(lead.info.sample.length, 3);
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => app.server.close(r)));
  const r = await fetch(`http://127.0.0.1:${app.server.address().port}/api/brands/leads/add`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ids: [lead.id] }) }).then((x) => x.json());
  assert.equal(r.added.length, 1);
  assert.equal(r.job, null, '没勾采集就不排采集');
  const brand = app.repo.getBrand(r.added[0].id);
  assert.equal(brand.medianPrice, 280);
  assert.equal(brand.meta.site.listing.listUrl, 'https://www.walled.test/c/dresses');
  assert.equal(brand.meta.site.listingManual, true);
  assert.equal(brand.audience, '职场 × 通勤');
});

test('多品类：整店抽样去掉宠物食品、门槛按品类、款数下限按品类、提示词按品类', () => {
  const item = (title, price, type = '') => ({ handle: title.toLowerCase().replace(/\W+/g, '-'), title, product_type: type, variants: [{ price: String(price) }], images: [] });
  const products = [item('Dog Bed Large', 120), item('Rope Toy', 18), item('Salmon Treats', 12), item('Chew Toy Bone', 15), item('Kibble Topper', 9, 'Food'), item('Gift Card', 50), item('Placeholder', 0.01)];
  const pet = categoryItems('pet', products, { base: 'https://pets.test' });
  assert.deepEqual(pet.map((i) => i.title), ['Dog Bed Large', 'Rope Toy', 'Chew Toy Bone'], '食品、礼品卡、$0.01 占位都去掉；带 toy 的咀嚼玩具留下');
  assert.equal(categoryItems('cleaning', products).length, 5);
  assert.equal(thresholdFor('dresses', { threshold: 200 }), 200);
  assert.equal(thresholdFor('pet', { threshold: 200 }), CATEGORIES.pet.threshold);
  assert.equal(thresholdFor('pet', { threshold: 200, thresholds: { pet: 45 } }), 45);
  const at = '2026-12-01T00:00:00Z';
  assert.equal(judgeLead({ checkedAt: at, category: 'pet', count: 6, median: 40, currency: 'USD' }, { threshold: 30 }).verdict, 'pass', '宠物品牌 6 款也算');
  assert.equal(judgeLead({ checkedAt: at, category: 'dresses', count: 6, median: 400, currency: 'USD' }, { threshold: 180 }).verdict, 'few');
  const [, user] = leadPrompt({ category: 'pet', count: 10, threshold: 30 });
  assert.match(user.content, /non-food pet supplies/);
  assert.doesNotMatch(user.content, /dressUrl/);
  assert.equal(parseModelLeads({ brands: [{ name: 'Pawsome', domain: 'pawsome.test' }] }, { category: 'pet' })[0].category, 'pet');
});

test('多品类找品牌：宠物店整店抽样、Shopify 定制前端标待核价、改品类门槛重判、非女装不进品牌库', async (t) => {
  const item = (handle, title, price) => ({ id: handle.length, handle, title, product_type: '', tags: [], variants: [{ id: 1, price: String(price), available: true }], images: [{ src: `https://cdn.example.com/${handle}.jpg` }], options: [] });
  const petItems = [...Array.from({ length: 7 }, (_, i) => item(`bed-${i}`, `Cozy Bed ${i}`, 40)), item('treats', 'Chicken Treats', 9), item('food', 'Puppy Food', 30)];
  const fetchImpl = async (url) => {
    const u = new URL(url);
    const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.host === 'petstore.test') {
      if (u.pathname === '/products.json') return json({ products: u.searchParams.get('limit') === '1' ? petItems.slice(0, 1) : u.searchParams.get('page') === '1' ? petItems : [] });
      if (u.pathname === '/cart.js') return json({ currency: 'USD' });
    }
    if (u.host === 'headless.test') {
      if (u.pathname === '/products.json') return new Response('<html>not found</html>', { status: 404 });
      return new Response('<html><link href="https://cdn.shopify.com/s/files/x.css"></html>', { status: 200 });
    }
    const e = new TypeError('fetch failed'); e.cause = { code: 'ENOTFOUND' }; throw e;
  };
  const dir = mkdtempSync(join(tmpdir(), 'tkf-discover3-'));
  const config = loadConfig({ DATA_DIR: dir, LOG_DIR: join(dir, 'logs'), PORT: '0', TRUST_LOOPBACK: '1' });
  const app = createApp(config, { notify: () => {}, brandSites: createBrandSites({ fetchImpl, paceMs: 0, retries: 0 }), siteRank: { rank: async () => null } });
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
  const { job } = await api('/api/brands/discover', { sources: ['paste'], category: 'pet', text: 'Pet Store | petstore.test\nHeadless Pets | headless.test' });
  for (let i = 0; i < 300 && !['done', 'failed'].includes(app.store.getJob(job.id).status); i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(app.store.getJob(job.id).status, 'done', app.store.getJob(job.id).error);
  let data = await api('/api/brands/leads');
  assert.equal(data.settings.category, 'pet');
  assert.ok(data.categories.find((c) => c.key === 'pet').pool >= 25);
  const pet = data.leads.find((l) => l.name === 'Pet Store');
  assert.equal(pet.category, 'pet');
  assert.equal(pet.info.count, 7, '零食和狗粮不算');
  assert.equal(pet.info.median, 40);
  assert.equal(pet.verdict, 'pass');
  assert.equal(pet.canAdd, false);
  const headless = data.leads.find((l) => l.name === 'Headless Pets');
  assert.equal(headless.verdict, 'check');
  assert.match(headless.info.checkNote, /Shopify 定制前端/);
  // 改宠物的门槛：不用重核
  await api('/api/brands/discover/settings', { thresholds: { pet: 50 } }, 'PUT');
  data = await api('/api/brands/leads');
  assert.equal(data.leads.find((l) => l.name === 'Pet Store').verdict, 'low');
  assert.equal(data.categories.find((c) => c.key === 'pet').threshold, 50);
  await assert.rejects(api('/api/brands/discover/settings', { category: 'cars' }, 'PUT'), (e) => e.status === 400);
  // 非女装不进品牌库
  const r = await api('/api/brands/leads/add', { ids: [pet.id], collect: true });
  assert.equal(r.added.length, 0);
  assert.match(r.skipped[0], /品牌库目前只做女装/);
  assert.equal(r.job, null);
});
