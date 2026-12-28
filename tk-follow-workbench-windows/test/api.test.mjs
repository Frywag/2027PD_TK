// 整条链路的接口测试：假的 Ego 浏览器 + 模拟方舟上游，不碰真实网站、不花钱。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadConfig } from '../src/config.mjs';
import { createApp } from '../src/app.mjs';
import { createEgoAdapter } from '../src/providers/ego-adapter.mjs';
import { unzip } from '../src/lib/xlsx.mjs';
import { toCsv } from '../src/lib/csv.mjs';
import { startMockUpstream, makePng } from './helpers/mock-upstream.mjs';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function client(base) {
  let cookie = '';
  return async function call(path, { method = 'GET', body, form, raw = false } = {}) {
    const headers = { cookie };
    let payload;
    if (form) payload = form;
    else if (body !== undefined) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
    const res = await fetch(base + path, { method, headers, body: payload });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    if (raw) return res;
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { const e = new Error(`${path} → ${res.status} ${data.error}`); e.status = res.status; throw e; }
    return data;
  };
}

// 夹具只有 8 款（去重后 5 款），默认阈值（格内 ≥10 款、≥3 款带语言、每个方向 ≥4 款）下一个机会格都不会有；
// 在项目设置里把阈值放到“两款同格同语言就算机会格”，只为走通整条流程
const MINI_MATRIX = { minCount: 2, minLanguage: 2, minLift: 1, maxTopShare: 0.6, minPerDirection: 1 };

test('整条流程：品牌语言 → Echotik 采集自动推进到漏斗 → 打样 → 竞品 → 素材 → 溶图 → 文案 → 资料包', async (t) => {
  const mock = await startMockUpstream();
  const img = (id) => `${mock.url.replace('/api/v3', '')}/img/${id}.png`;
  const dir = mkdtempSync(join(tmpdir(), 'tkf-api-'));
  const config = loadConfig({ DATA_DIR: dir, LOG_DIR: join(dir, 'logs'), ARK_API_KEYS: 'test-key-1', ARK_BASE_URL: mock.url, LLM_MODEL: 'mock-text', VLM_MODEL: 'mock-vision', PORT: '0', TRUST_LOOPBACK: '0' });
  const titles = ['Floral Lace Puff Sleeve Mini Dress V Neck', 'Ditsy Floral Flutter Sleeve Mini Dress', 'Solid Satin Maxi Slip Dress Wedding Guest', 'Bodycon Club Party Dress', 'Plus Size Crochet Lace Mini Dress Brunch'];
  const rows = (page) => (page > 2 ? [] : titles.map((title, i) => ({ pid: `17320000000000${page}${i}`, title, price: '$29.99', sales_nd: String(3000 - page * 100 - i), sales_30d: String(900 - i), gmv_30d: '$2.5万', creators: '25', videos: '40', cover: img(`p${page}${i}`), shop: `Shop${i}` })));
  const egoCalls = [];
  const ego = createEgoAdapter({
    execute: async (action, payload) => {
      egoCalls.push({ action, payload });
      if (action === 'echotik-ranking') {
        const pages = [];
        for (let p = payload.startPage; p < payload.startPage + payload.pages; p++) { const r = rows(p); pages.push({ page: p, status: 200, code: 0, rows: r }); if (!r.length) break; }
        return { pages, headers: { has: true } };
      }
      if (action === 'echotik-image-search') return { upload: { url: 'https://static.echotik.live/upload/x.jpg' }, pages: [{ page: 1, rows: [{ pid: '1799000000000001', title: 'Similar lace dress', price: '$24.99', sales_nd: '5000', shop: 'A', shipping_price: '$0' }, { pid: '1799000000000002', title: 'Similar 2', price: '$12.99', sales_nd: '800', shop: 'B' }] }] };
      if (action === 'echotik-product-media') return { items: payload.productIds.map((pid) => ({ pid, videos: { data: [{ video_id: '7400000000000000001', unique_id: 'creator1', play_count: 120000, sales: 300 }] }, page: { images: [img(`${pid}-detail`)], listedAt: '2025-08-01' }, trend: { monthly: { '2026-02': 100, '2026-03': 400, '2026-04': 500, '2026-05': 600 } } })) };
      if (action === 'status') return { ok: true };
      throw new Error(`unexpected ${action}`);
    },
  });
  const app = createApp(config, { ego, notify: () => {} });
  app.start();
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  t.after(async () => { app.stop(); await new Promise((r) => app.server.close(r)); app.store.close(); await mock.close(); });
  const admin = client(base);
  const member = client(base);
  const anon = client(base);

  // 立体视图：viz3d.js 正常缓存；它引的 Three.js 在 vendor/ 里（目录名带版本号，缓存一年）
  const viz = await fetch(`${base}/viz3d.js`);
  assert.equal(viz.status, 200);
  assert.match(viz.headers.get('content-type'), /javascript/);
  assert.equal(viz.headers.get('cache-control'), 'no-cache');
  const vendorPath = (await viz.text()).match(/from '\.\/(vendor\/[^']+)'/)?.[1];
  assert.ok(vendorPath, 'viz3d.js 应该用相对路径引 vendor/ 里的 three');
  const three = await fetch(`${base}/${vendorPath}`);
  assert.equal(three.status, 200);
  assert.match(three.headers.get('cache-control'), /immutable/);
  assert.match(await three.text(), /from"\.\/three\.core\.min\.js"/);
  assert.equal((await fetch(`${base}/${vendorPath.replace('three.module.min.js', 'three.core.min.js')}`)).status, 200);
  const settle = async (projectId, ms = 15000) => {
    const start = Date.now();
    await wait(100);
    while (Date.now() - start < ms) {
      const { jobs } = await admin(`/api/jobs?projectId=${projectId}&status=queued,running`);
      if (!jobs.length) return;
      await wait(100);
    }
    throw new Error('任务一直没跑完');
  };

  // 账号：第一个是管理员；有账号以后匿名写操作被拒；成员不能做管理员操作
  const reg = await admin('/api/auth/register', { method: 'POST', body: { username: 'alice', password: 'secret1' } });
  assert.equal(reg.first, true);
  await member('/api/auth/register', { method: 'POST', body: { username: 'bob', password: 'secret2' } });
  await assert.rejects(anon('/api/projects', { method: 'POST', body: { name: 'x' } }), (e) => e.status === 401);
  await assert.rejects(member('/api/users'), (e) => e.status === 403);

  // 步骤 1：种子品牌 + 品牌商品 + 看图打标 + 设计语言
  const seed = await admin('/api/brands/seed', { method: 'POST' });
  assert.equal(seed.added, 24);
  const brandCsv = toCsv(['brand_id', 'brand', '商品名', '原价', '现价', '主图URL', '商品URL'], Array.from({ length: 12 }, (_, i) => ['BR-09', 'Buddy Love', `Lace Puff Sleeve Mini Dress ${i}`, '220', '188', img(`b${i}`), `https://buddylove.com/products/${i}`]));
  const fd = new FormData();
  fd.append('file', new Blob([brandCsv], { type: 'text/csv' }), 'p5.csv');
  await admin('/api/brands/import', { method: 'POST', form: fd });
  await settle('');
  const { brands } = await admin('/api/brands');
  const bl = brands.find((b) => b.name === 'Buddy Love');
  assert.equal(bl.stats.products, 12);
  // 主机没 git lfs pull 时仓库数据文件只是指针：要报清楚怎么办，不能“导入 0 款”算完成
  const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${'0'.repeat(64)}\nsize 8528283\n`;
  const fdPtr = new FormData();
  fdPtr.append('file', new Blob([pointer], { type: 'text/csv' }), 'p5_brand_products.csv');
  await assert.rejects(admin('/api/brands/import', { method: 'POST', form: fdPtr }), (e) => e.status === 400 && /Git LFS 指针/.test(e.message) && /git lfs pull/.test(e.message));
  const fdBad = new FormData();
  fdBad.append('file', new Blob(['a,b\n1,2\n'], { type: 'text/csv' }), 'bad.csv');
  const badImport = await admin('/api/brands/import', { method: 'POST', form: fdBad });
  await settle('');
  const badJob = (await admin(`/api/jobs/${badImport.job.id}`)).job;
  assert.equal(badJob.status, 'failed');
  assert.match(badJob.error, /没读到品牌商品行/);
  // 打完标自动算设计语言（不用再点「算语言」）
  const tagJob = await admin('/api/jobs', { method: 'POST', body: { type: 'brand.tag', params: { brandIds: [bl.id], limit: 20 } } });
  await settle('');
  assert.match((await admin(`/api/jobs/${tagJob.job.id}`)).job.message || '', /设计语言已更新 1 个品牌/);
  const brand = (await admin(`/api/brands/${bl.id}`)).brand;
  assert.equal(brand.language.sampleCount, 12);
  assert.ok(brand.language.signatureWords.includes('lace'));

  // 项目 + 步骤 2–4：采集后自动推进
  const { project } = await admin('/api/projects', { method: 'POST', body: { name: '2027 春夏连衣裙', category: '连衣裙', brandIds: [bl.id], params: { filter: { window: 90, topN: 8, minSales: 1, minSales30d: 1 }, matrix: MINI_MATRIX } } });
  await admin('/api/jobs', { method: 'POST', body: { type: 'echotik.collect', projectId: project.id, chain: true, params: { dateRange: 90, maxPages: 5, chunk: 2, categoryId: '842504' } } });
  await settle(project.id);
  const { jobs } = await admin(`/api/jobs?projectId=${project.id}`);
  const types = jobs.map((j) => `${j.type}:${j.status}`);
  for (const type of ['echotik.collect', 'products.filter', 'products.tag', 'matrix.build']) assert.ok(types.includes(`${type}:done`), `${type} 没跑完：${types.join(', ')}`);
  assert.equal(egoCalls.filter((c) => c.action === 'echotik-ranking')[0].payload.query.categoryId, '842504');
  const products = await admin(`/api/projects/${project.id}/products?limit=50`);
  assert.equal(products.total, 8, 'top N 生效');
  assert.equal(products.counts.dropped, 2);
  assert.ok(products.products.every((p) => p.grid && p.tags.length));

  // 步骤 3：矩阵（规则 v1.2）——清洁去掉翻页重复的同款，硬门砍掉 bodycon，Buddy Love（$188）计 lang_k
  const { matrix } = await admin(`/api/projects/${project.id}/grid`);
  assert.ok(matrix.version);
  assert.equal(matrix.summary.total, 8);
  assert.equal(matrix.ledger.dup, 3, '同标题同价同图的重复铺货只留一条');
  assert.deepEqual(matrix.layers.lang.map((b) => b.name), ['Buddy Love']);
  assert.equal(matrix.summary.pool + matrix.summary.gateCut, matrix.summary.cleaned);
  assert.equal(matrix.summary.doorCut.fit, 1, 'bodycon 在硬门（落格之前）就砍掉');
  assert.ok(matrix.cells.length >= 1 && matrix.proj.length >= 1);
  assert.ok(matrix.gates.G0.length && matrix.gates.G2.length);
  const opp = matrix.cells.find((c) => c.opportunity);
  assert.ok(opp, '项目设置里放低的阈值生效：两款同格同语言 → 机会格');
  const cellRows = await admin(`/api/projects/${project.id}/matrix/rows?cell3=${encodeURIComponent(opp.cell)}`);
  assert.equal(cellRows.total, opp.G + opp.gateCut);

  // 步骤 4：名单 + 验证前筛选（默认就是矩阵页签）
  const funnel = await admin(`/api/projects/${project.id}/funnel`);
  assert.equal(funnel.brandId, 'matrix');
  assert.equal(funnel.summary.total, 8);
  assert.ok(funnel.rows.some((r) => r.destination === '出局' && /bodycon|贴身/.test(r.reason)), 'Bodycon 款在硬门槛被切');
  assert.ok(funnel.rows.some((r) => /重复铺货/.test(r.reason)));
  const candidates = funnel.rows.filter((r) => ['稳妥款', '可做款', '待供应链审查'].includes(r.destination));
  assert.ok(candidates.length >= 1, JSON.stringify(funnel.summary.destinations));
  assert.equal(candidates[0].matrix.quota, '探索', '没有上架时间 → 按新品对待，只进探索位');
  assert.equal(candidates[0].matrix.lane, 'unknown');
  assert.equal(candidates[0].matrix.langK, 1);
  assert.equal(candidates[0].matrix.lang.name, 'Buddy Love');
  assert.equal(candidates[0].rounds[0].name, '矩阵名单');
  const detail = await admin(`/api/projects/${project.id}`);
  assert.equal(detail.steps.find((s) => s.key === 'grid').state, 'done');

  // 人工：把一款被硬门砍掉的放行，它就往下走验证前筛选；撤销后回到矩阵结论
  const cut = funnel.rows.find((r) => r.matrix?.status === 'cut' && /bodycon/.test(r.reason));
  const released = await member(`/api/projects/${project.id}/funnel/matrix/${cut.productId}`, { method: 'PUT', body: { round: 'candidate', result: 'pass', note: '图上看是宽松款，标题写错了' } });
  assert.ok(released.funnel.rounds.length > 1 && /人工放行/.test(released.funnel.rounds[0].reason));
  const undone = await member(`/api/projects/${project.id}/funnel/matrix/${cut.productId}`, { method: 'PUT', body: { round: 'candidate', clear: true } });
  assert.equal(undone.funnel.destination, '出局');

  // 人工改判 + 加入打样名单（成员也能操作：数据团队共享）；从矩阵加入时参照品牌取矩阵里的命中品牌
  const pid = candidates[0].productId;
  const manual = await member(`/api/projects/${project.id}/funnel/matrix/${pid}`, { method: 'PUT', body: { round: 'supply', checks: { 成本: '通过', 工艺难度: '通过', 特殊面料: '通过', 上身效果: '通过' } } });
  assert.equal(manual.funnel.destination, '保留');
  const { selections } = await member(`/api/projects/${project.id}/selections`, { method: 'POST', body: { productId: pid, brandId: 'matrix' } });
  const sel = selections[0];
  assert.equal(sel.styleCode, 'QYFTK01');
  assert.equal(sel.brandId, bl.id);
  // 重建矩阵不丢人工结论
  await admin('/api/jobs', { method: 'POST', body: { type: 'matrix.build', projectId: project.id } });
  await settle(project.id);
  assert.equal((await admin(`/api/projects/${project.id}/funnel?destination=${encodeURIComponent('保留')}`)).rows[0].productId, pid);
  // 设计语言重算后，当前项目的矩阵自动重建（人工结论照样保留）
  const builds = async () => (await admin(`/api/jobs?projectId=${project.id}&type=matrix.build`)).jobs.filter((j) => j.status === 'done').length;
  const before = await builds();
  await admin('/api/jobs', { method: 'POST', body: { type: 'brand.language', projectId: project.id, params: { brandIds: [bl.id] } } });
  await settle(project.id);
  assert.equal(await builds(), before + 1);
  assert.equal((await admin(`/api/projects/${project.id}`)).steps.find((x) => x.key === 'grid').state, 'done');
  // 语言变了名单可能变，但已经加进打样名单的款不受影响
  assert.ok((await admin(`/api/projects/${project.id}/selections`)).selections.some((x) => x.productId === pid));
  // 只算语言、不重建：第 3 步提示过期
  await admin('/api/jobs', { method: 'POST', body: { type: 'brand.language', projectId: project.id, params: { brandIds: [bl.id], rebuild: false } } });
  await settle(project.id);
  const stale = (await admin(`/api/projects/${project.id}`)).steps.find((x) => x.key === 'grid');
  assert.equal(stale.state, 'partial');
  assert.ok(stale.hints.some((t) => /Buddy Love.*设计语言在建矩阵之后更新过/.test(t)), stale.hints.join(' | '));
  await admin('/api/jobs', { method: 'POST', body: { type: 'matrix.build', projectId: project.id } });
  await settle(project.id);

  // 旧算法（每个品牌 8 轮漏斗）留作对照
  await admin('/api/jobs', { method: 'POST', body: { type: 'funnel.run', projectId: project.id } });
  await settle(project.id);
  const old = await admin(`/api/projects/${project.id}/funnel?brandId=${bl.id}`);
  assert.equal(old.summary.total, 8);
  assert.ok(old.rows.some((r) => r.destination === '出局' && /贴身|bodycon/.test(r.reason)), 'Bodycon 款被否决');

  // 步骤 5、6、8：以图搜款 → 素材 → 文案（一键推进）
  await admin('/api/jobs', { method: 'POST', body: { type: 'competitors.collect', projectId: project.id, chain: true } });
  await settle(project.id);
  let ctx = await admin(`/api/selections/${sel.id}`);
  assert.equal(ctx.selection.competitors.stats.n, 2);
  assert.equal(ctx.selection.pricing.suggestedPrice, 24.99);
  assert.ok(ctx.assets.some((a) => a.kind === 'tk_image' && a.localPath));
  assert.ok(ctx.assets.some((a) => a.kind === 'video' && /tiktok\.com\/@creator1\/video\//.test(a.url)));
  assert.equal(ctx.product.monthly['2026-04'], 500);
  assert.equal(ctx.dossier.sellingPoints.positioning.en, 'The sweet floral mini for every spring date.');
  const priced = await admin(`/api/selections/${sel.id}/pricing`, { method: 'POST', body: { price: 33, qualityCostCny: 80, formula: 'P001' } });
  assert.equal(priced.selection.pricing.decision.limitCny, 87.32);
  assert.equal(priced.selection.pricing.decision.go, true);

  // 步骤 7：Seedream 溶图（模拟上游）+ 大牌参考链接 + 对照图
  const tkAsset = ctx.assets.find((a) => a.kind === 'tk_image' && a.localPath);
  const brandForm = new FormData();
  brandForm.append('kind', 'brand_image');
  brandForm.append('file', new Blob([makePng(40, 50)], { type: 'image/png' }), 'brand.png');
  const { assets: [brandAsset] } = await admin(`/api/selections/${sel.id}/assets`, { method: 'POST', form: brandForm });
  await admin(`/api/selections/${sel.id}`, { method: 'PUT', body: { brandRefs: [{ url: 'https://buddylove.com/products/1', title: 'Reference' }] } });
  const gen = await admin('/api/generations', { method: 'POST', body: { selectionId: sel.id, prompt: '图1是版型参考，图2是设计语言参考……', quality: '1K', ratio: '3:4', count: 2, refs: [{ assetId: tkAsset.id, label: '版型' }, { assetId: brandAsset.id, label: '语言' }] } });
  assert.equal(gen.generations.length, 2);
  assert.equal(gen.size.size, '880x1168');
  await settle(project.id);
  let { generations } = await admin(`/api/generations?selectionId=${sel.id}`);
  assert.ok(generations.every((g) => g.status === 'done' && g.requestId && g.width === 880));
  const imageRes = await admin(`/files/generations/${generations[0].id}`, { raw: true });
  assert.equal(imageRes.headers.get('content-type'), 'image/png');
  const seedreamCall = mock.calls.find((c) => c.path.endsWith('/images/generations'));
  assert.equal(seedreamCall.body.image.length, 2, '两张参考图按顺序传数组');
  assert.equal(seedreamCall.body.watermark, false);
  await admin(`/api/generations/${generations[0].id}`, { method: 'PUT', body: { isFinal: true } });
  const cmp = new FormData();
  cmp.append('selectionId', sel.id);
  cmp.append('sources', JSON.stringify([`a:${tkAsset.id}`, `a:${brandAsset.id}`, `g:${generations[0].id}`]));
  cmp.append('file', new Blob([makePng(300, 120)], { type: 'image/png' }), 'compare.png');
  await admin('/api/generations/compare', { method: 'POST', form: cmp });
  ctx = await admin(`/api/selections/${sel.id}`);
  assert.equal(ctx.readiness.ready, true);
  assert.equal((await admin(`/api/projects/${project.id}`)).steps.find((s) => s.key === 'fusion').state, 'done');

  // 没配 Key 的报错是中文说明；不确定的请求不能直接重提
  await assert.rejects(admin('/api/generations', { method: 'POST', body: { prompt: 'x', width: 100, height: 100 } }), /总像素/);

  // 资料包：TK 图、大牌图、定稿溶图、对照图、档案、链接清单
  const zipRes = await admin(`/api/selections/${sel.id}/package.zip`, { raw: true });
  const files = Object.keys(unzip(Buffer.from(await zipRes.arrayBuffer())));
  assert.ok(files.some((f) => f.startsWith('1_TK参考图/QYFTK01_')));
  assert.ok(files.some((f) => f.startsWith('2_大牌参考图/')));
  assert.ok(files.some((f) => /^3_溶图\/QYFTK01_fusion_compare/.test(f)));
  assert.ok(files.includes('QYFTK01_产品档案.xlsx'));
  assert.ok(files.includes('链接清单.csv'));

  // 主机状态和诊断包（打码）
  const host = await admin('/api/host/status');
  assert.equal(host.seedream.configured, true);
  const diag = await (await admin('/api/diag/export?hours=1', { raw: true })).text();
  assert.ok(!diag.includes('test-key-1'));
});

test('入选款补图：缺地址/过期地址、缓存复用、登录续跑、20款上限及错误商品图拒收', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tkf-selection-covers-'));
  const config = loadConfig({ DATA_DIR: dir, LOG_DIR: join(dir, 'logs'), PORT: '0', TRUST_LOOPBACK: '1' });
  let failId = '', mismatch = false;
  const calls = [];
  const png = makePng(300, 400);
  const ego = createEgoAdapter({ execute: async (action, payload) => {
    calls.push({ action, id: payload.productId });
    if (action === 'status') return { ok: true };
    if (action === 'echotik-cover') {
      if (payload.productId === failId) throw new Error('ECHOTIK_LOGIN_REQUIRED');
      return { productId: mismatch ? '1732000000099999999' : payload.productId, coverUrl: `https://cdn.echotik.live/test/product-cover/1/${payload.productId}_0.webp`, base64: png.toString('base64') };
    }
    if (action === 'echotik-image-search') return { pages: [] };
    throw new Error(`unexpected ${action}`);
  } });
  const app = createApp(config, { ego, notify: () => {}, downloadImage: async () => { throw new Error('HTTP 403'); } });
  t.after(async () => { app.stop(); await new Promise((resolve) => setImmediate(resolve)); app.store.close(); });
  app.jobs.start();
  const project = app.repo.createProject({ name: '补图隔离测试', category: '连衣裙', brandIds: [] });
  const add = (n, cover_url = '') => {
    const id = `17320000000000${String(n).padStart(5, '0')}`;
    app.repo.upsertProduct({ id, title: `Dress ${n}`, price: 33, sales_30d: 99, cover_url });
    app.repo.setProductTags(id, { axes: { length: { value: '及膝' } } }, 'imported');
    return app.repo.createSelection({ projectId: project.id, productId: id });
  };
  const a = add(1), b = add(2, 'https://expired.example/cover.webp');
  const before = app.repo.getProduct(a.productId);
  const run = async (type, ids) => {
    const job = app.jobs.enqueue(type, { projectId: project.id, params: { selectionIds: ids } });
    for (let i = 0; i < 300; i += 1) {
      const current = app.store.getJob(job.id);
      if (['done', 'blocked', 'failed'].includes(current.status)) return current;
      await wait(10);
    }
    throw new Error('test job timeout');
  };
  let result = await run('selections.covers', [a.id, a.id, b.id]);
  assert.equal(result.status, 'done', result.error);
  assert.equal(result.result.saved, 2);
  const after = app.repo.getProduct(a.productId);
  assert.ok(existsSync(join(dir, after.cover_file)));
  assert.deepEqual(after.tags, before.tags);
  assert.equal(after.sales_30d, before.sales_30d);
  assert.equal(after.taggedAt, before.taggedAt);
  result = await run('selections.covers', [a.id, b.id]);
  assert.equal(result.result.saved, 0);
  assert.equal(result.result.reused, 2);
  assert.equal(calls.filter(c => c.action === 'echotik-cover').length, 2);
  const c = add(3), e = add(4);
  failId = e.productId;
  result = await run('selections.covers', [c.id, e.id]);
  assert.equal(result.status, 'blocked');
  assert.ok(app.repo.getProduct(c.productId).cover_file);
  assert.equal(app.repo.getProduct(e.productId).cover_file, '');
  failId = '';
  app.jobs.resume(result.id);
  for (let i = 0; i < 300 && app.store.getJob(result.id).status !== 'done'; i += 1) await wait(10);
  assert.equal(app.store.getJob(result.id).status, 'done');
  assert.equal(calls.filter(x => x.id === c.productId).length, 1, '续跑复用已经完成的图');
  const wrong = add(5); mismatch = true;
  result = await run('competitors.collect', [wrong.id]);
  assert.equal(result.status, 'blocked');
  assert.equal(app.repo.getProduct(wrong.productId).cover_url, '');
  assert.ok(!calls.some(c => c.action === 'echotik-image-search'), '补图失败不能进入以图搜索');
  mismatch = false;
  const many = Array.from({ length: 21 }, (_, i) => add(10 + i));
  const count = calls.length;
  result = await run('selections.covers', many.map(s => s.id));
  assert.equal(result.status, 'blocked');
  assert.match(result.message, /最多 20/);
  assert.equal(calls.length, count, '超过上限时不能启动部分采集');
  result = await run('competitors.collect', [wrong.id]);
  assert.equal(result.status, 'done', result.error);
  assert.ok(calls.some(c => c.action === 'echotik-image-search'), '主图准备完成后才搜索竞品');
});
