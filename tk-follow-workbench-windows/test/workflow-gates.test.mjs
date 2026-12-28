import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadConfig } from '../src/config.mjs';
import { createApp } from '../src/app.mjs';
import { createEgoAdapter } from '../src/providers/ego-adapter.mjs';
import { createBrandSites } from '../src/providers/brand-sites.mjs';
import {
  generateStep3Analysis,
  generateStep4Analysis,
  generateStep5Analysis,
  renderAiAnalysisHtml,
} from '../src/pipeline/report-analysis.mjs';
import { buildStep3GridReport, buildStep4FunnelReport } from '../src/pipeline/stage-reports.mjs';
import { buildCombinedPricingReport, buildStep5Model } from '../src/pipeline/pricing-report.mjs';

const sampleProject = { id: 'p_gate', name: '闸门测试连衣裙' };
const sampleBrands = [
  {
    id: 'b_ref',
    name: 'Reformation',
    medianPrice: 278,
    status: 'target',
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
    title: 'Linen Halter Flare Mini Dress',
    cn_name: '亚麻挂脖伞形短裙',
    shop: 'Summer Studio',
    price: 34.5,
    gmv_30d: 28000,
    sales_30d: 810,
    creators: 42,
    cover_url: 'https://example.com/tk2.jpg',
    url: 'https://echotik.live/products/1732260406043775460',
    grid: { crowd: '标准码', scene: '度假·出游', style: 'S2', styleName: '浪漫度假' },
    tags: { motif: '纯色', length: '短款' },
    monthly: { '2026-02': 180, '2026-03': 260 },
    reviewStats: { total: 80, bad: 10 },
  },
];
const sampleMatrix = {
  data: {
    version: 'v1.2',
    builtAt: '2026-12-24T00:00:00.000Z',
    summary: {
      total: 2, cleaned: 2, dropped: 0, pool: 2, gateCut: 0, placed: 2, unjudged: 0,
      lang: 2, langKMax: 3, occupied: 2, opportunities: 1, watch: 1, picked: 2, reserve: 0,
      candidates: 2, formal: 1, explore: 1, fallbackCandidates: 0, sizeUnverified: 0, gmvBasis: ['30d'],
      doorCut: { price: 0, category: 0, fit: 0, size: 0 },
    },
    cells: [
      {
        cell: '标准码|约会·社交|S1', crowd: '标准码', scene: '约会·社交', style: 'S1',
        G: 12, H: 4, I: 120000, L: 10000, M: 0.35, N: 3, lift: 1.8, liftNoTop: 1.6,
        opportunity: true, watch: false, failed: [], candidates: 1,
      },
      {
        cell: '标准码|度假·出游|S2', crowd: '标准码', scene: '度假·出游', style: 'S2',
        G: 8, H: 3, I: 64000, L: 8000, M: 0.42, N: 1, lift: 1.5, liftNoTop: 1.3,
        opportunity: false, watch: true, failed: ['C1'], candidates: 1,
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
      id: '1732260406043775460', status: 'candidate', quota: '探索', lane: 'sprint',
      potential: true, langK: 2, cell3: '标准码|度假·出游|S2', element: '挂脖亚麻',
      listedDays: 45, refBrandId: 'b_ref', refBrand: 'Reformation', gmv: 28000,
      lang: { best: { brandId: 'b_ref', name: 'Reformation', score: 0.72, elements: ['挂脖', '亚麻'] } },
      reason: '观察格探索位',
    },
  ],
};

test('AI 报告分析：离线规则降级 + 本地大模型 JSON 输出 + 嵌入第 3/4/5 步 HTML 报告', async () => {
  // 1) 离线降级
  const s3Fallback = await generateStep3Analysis({
    llm: { configured: false },
    project: sampleProject,
    matrix: sampleMatrix,
    products: sampleProducts,
    brands: sampleBrands,
  });
  assert.equal(s3Fallback.source, 'fallback');
  assert.ok(s3Fallback.summary.includes('机会格'));

  // 2) 模拟本地 Qwen 返回结构化 JSON
  const mockLlm = {
    configured: true,
    chat: async () => ({
      model: 'qwen3.8-flash-mock',
      json: {
        summary: '本批共 1 个机会格与 1 个观察格，优雅知性约会赛道供给健康。',
        highlights: ['S1 约会·社交机会格达到 1.8x 语言抬升', '2 款均具备明显平替价差'],
        risks: ['探索位款上架仅 45 天，持久性待首测验证'],
        nextActions: ['优先放行正式位款进入第 4 步', '探索位款进观察对照'],
        itemNotes: [{ id: '1732260406043775459', note: '语言契合度最高，建议优先打样核价' }],
      },
    }),
  };
  const s3Llm = await generateStep3Analysis({
    llm: mockLlm,
    project: sampleProject,
    matrix: sampleMatrix,
    products: sampleProducts,
    brands: sampleBrands,
  });
  assert.equal(s3Llm.source, 'llm');
  assert.equal(s3Llm.model, 'qwen3.8-flash-mock');
  assert.match(renderAiAnalysisHtml(s3Llm), /ai-box/);

  const { html: html3 } = buildStep3GridReport({
    project: sampleProject,
    matrix: sampleMatrix,
    products: sampleProducts,
    brands: sampleBrands,
    aiAnalysis: s3Llm,
  });
  assert.match(html3, /class="ai-box"/);
  assert.match(html3, /优雅知性约会赛道供给健康/);

  const funnelRows = [
    {
      productId: '1732260406043775459',
      destination: '稳妥款',
      reason: '三项全强',
      product: sampleProducts[0],
      matrix: sampleMatrix.rows[0],
      rounds: [{ no: 1, key: 'candidate', name: '候选', result: 'pass' }],
    },
    {
      productId: '1732260406043775460',
      destination: '可做款',
      reason: '上架天数偏短',
      product: sampleProducts[1],
      matrix: sampleMatrix.rows[1],
      rounds: [{ no: 1, key: 'candidate', name: '候选', result: 'pass' }],
    },
  ];
  const s4 = await generateStep4Analysis({
    llm: mockLlm,
    project: sampleProject,
    funnelRows,
    summary: { total: 2, destinations: { 稳妥款: 1, 可做款: 1 } },
  });
  assert.equal(s4.source, 'llm');
  const { html: html4 } = buildStep4FunnelReport({
    project: sampleProject,
    funnelRows,
    summary: { total: 2, destinations: { 稳妥款: 1, 可做款: 1 } },
    aiAnalysis: s4,
  });
  assert.match(html4, /class="ai-box"/);
  assert.match(html4, /语言契合度最高/);

  // 3) 第 5 步定价分析 + 嵌入 HTML
  const step5Input = {
    styleCode: 'QYFTK001',
    productTitle: '碎花方领收腰中长裙',
    targetId: '1732260406043775459',
    baseDate: '2026-12-24',
    product: sampleProducts[0],
    pool: { rows: [{ id: '1732260406043775459', q90: 500 }] },
    candidates: { rows: [{ id: '1732260406043775459', q90: 500, gmv90: 15000 }], excluded: [] },
    longwindow: {
      base_date: '2026-12-24',
      window_366d: { start_date: '2025-12-24', end_date: '2026-12-24', label_days: 366 },
      rows: [{
        id: '1732260406043775459', name: 'Floral Square Neck A-Line Midi Dress',
        shop: { seller_name: 'Style Boutique' }, price: 29.99, ship_amount: 4.99, ship_display: '$4.99',
        q: 1500, gmv: 45200, listed: '1 年前',
      }],
    },
    step1: {
      counts: { in: 1, after_L0: 1, after_L1: 1, after_L3: 1, after_L4: 1, pricing_n: 1, degraded_n: 0 },
      fence: { low: 10, high: 90 },
      anchor: [{ id: '1732260406043775459', name: 'Floral Square Neck A-Line Midi Dress', shop: 'Style Boutique', price: 29.99, q: 1500, gmv: 45200, grade: 'L1' }],
      degraded_pool: [],
      observe_pool: [],
    },
  };
  const step5Model = buildStep5Model(step5Input);
  const s5 = await generateStep5Analysis({
    llm: { configured: false },
    model: step5Model,
  });
  assert.equal(s5.source, 'fallback');
  assert.ok(s5.summary.includes('34.98'), s5.summary);
  const { html: html5 } = buildCombinedPricingReport({ ...step5Input, aiAnalysis: s5 });
  assert.match(html5, /class="ai-box"/);
  assert.match(html5, /C_max/);
});

test('阶段闸门 API：从第 1 步传 brandIds 启动、切换闸门模式、第 3/4/5 步逐级人工放行与 AI 分析报告接口', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tkf-gates-'));
  const config = loadConfig({ DATA_DIR: dir, LOG_DIR: join(dir, 'logs'), PORT: '0', TRUST_LOOPBACK: '1' });
  const ego = createEgoAdapter({ execute: async () => ({ ok: true }) });
  const app = createApp(config, {
    ego,
    notify: () => {},
    brandSites: createBrandSites({ fetchImpl: async () => new Response('ok', { status: 200 }), paceMs: 0, retries: 0 }),
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  t.after(async () => {
    for (const j of app.store.listJobs({ status: 'queued,running', limit: 50 })) app.jobs.cancel(j.id);
    app.stop();
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && app.store.listJobs({ status: 'running', limit: 50 }).length) {
      await new Promise((r) => setTimeout(r, 50));
    }
    await new Promise((r) => setTimeout(r, 100));
    await new Promise((r) => app.server.close(r));
    app.store.close();
  });

  const call = async (path, { method = 'GET', body } = {}) => {
    const headers = body !== undefined ? { 'content-type': 'application/json' } : {};
    const res = await fetch(base + path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let data = text;
    try { data = JSON.parse(text); } catch { /* html */ }
    if (!res.ok) { const e = new Error(`${path} → ${res.status} ${data?.error || text}`); e.status = res.status; throw e; }
    return data;
  };

  // 1) 建品牌 + 建项目（初始 brandIds 为空，测试从步骤 1 传 brandIds 绑定）
  const { brand } = await call('/api/brands', { method: 'POST', body: { name: 'Reformation', url: 'https://www.thereformation.com', medianPrice: 278, status: 'target' } });
  const { project } = await call('/api/projects', { method: 'POST', body: { name: '闸门联调项目', category: '连衣裙', brandIds: [], params: { taxonomy: 'dress' } } });

  // 写入商品与矩阵结果，模拟第 3 步已跑完停在闸门 ①
  for (const p of sampleProducts) app.repo.upsertProduct(p);
  app.repo.addProjectCandidates(project.id, sampleProducts.map((p) => p.id));
  app.repo.saveMatrix(project.id, { rows: sampleMatrix.rows, data: sampleMatrix.data, version: 'v1.2' });
  app.repo.setStepState(project.id, 'matrix', { ...sampleMatrix.data, builtAt: new Date().toISOString() });
  app.repo.setStepState(project.id, 'workflow12', {
    toStep: 6,
    gates: { step3: 'manual', step4: 'manual', step5: 'manual' },
    runId: 'wf_test_gate',
    status: 'waiting_approval',
    stage: 'gate.step3',
    gate: 'step3',
    candidateProductIds: sampleProducts.map((p) => p.id),
    message: '第 3 步报告已就绪',
    startedAt: new Date().toISOString(),
  });

  // 2) 切换闸门开关：支持单独切换和 mode: 'auto'
  const g1 = await call(`/api/projects/${project.id}/workflow/gates`, { method: 'PUT', body: { gates: { step3: 'manual', step4: 'manual', step5: 'auto' } } });
  assert.deepEqual(g1.gates, { step3: 'manual', step4: 'manual', step5: 'auto' });
  const g2 = await call(`/api/projects/${project.id}/workflow/gates`, { method: 'PUT', body: { mode: 'gated' } });
  assert.deepEqual(g2.gates, { step3: 'manual', step4: 'manual', step5: 'manual' });

  // 3) 第 3 步生成 AI 分析 + 读取报告含 ai-box
  const a3 = await call(`/api/projects/${project.id}/step3/analyze`, { method: 'POST', body: { force: true } });
  assert.ok(a3.analysis?.summary);
  const html3 = await call(`/api/projects/${project.id}/step3/report`);
  assert.match(html3, /class="ai-box"/);

  // 4) 查询闸门 ① 款项列表
  const gi3 = await call(`/api/projects/${project.id}/workflow/gate-items`);
  assert.equal(gi3.gate, 'step3');
  assert.equal(gi3.items.length, 2);
  assert.ok(gi3.aiAnalysis?.summary);

  // 5) 人工放行第 3 步（2 款都进第 4 步）→ 因 step4=manual，停在闸门 ②
  const ap3 = await call(`/api/projects/${project.id}/workflow/approve`, {
    method: 'POST',
    body: { gate: 'step3', approvedIds: sampleProducts.map((p) => p.id) },
  });
  assert.equal(ap3.flow.status, 'waiting_approval');
  assert.equal(ap3.flow.gate, 'step4');

  // 6) 第 4 步生成 AI 分析 + 报告含 ai-box
  const a4 = await call(`/api/projects/${project.id}/step4/analyze?brandId=matrix`, { method: 'POST', body: { force: true } });
  assert.ok(a4.analysis?.summary);
  const html4 = await call(`/api/projects/${project.id}/step4/report?brandId=matrix`);
  assert.match(html4, /class="ai-box"/);

  // 7) 人工只勾选第 1 款放行第 4 步 → 仅为其建打样单并排队第 5 步
  const ap4 = await call(`/api/projects/${project.id}/workflow/approve`, {
    method: 'POST',
    body: { gate: 'step4', approvedIds: [sampleProducts[0].id] },
  });
  assert.equal(ap4.flow.status, 'running');
  assert.equal(ap4.flow.selectionIds.length, 1);
  const sels = (await call(`/api/projects/${project.id}/selections`)).selections;
  assert.equal(sels.length, 1);
  assert.equal(String(sels[0].productId), sampleProducts[0].id);

  // 8) 模拟第 5 步跑完停在闸门 ③，人工选 0 款 Go → 干净结束，不进第 6 步
  app.repo.setStepState(project.id, 'workflow12', {
    ...ap4.flow,
    status: 'waiting_approval',
    stage: 'gate.step5',
    gate: 'step5',
  });
  const gi5 = await call(`/api/projects/${project.id}/workflow/gate-items`);
  assert.equal(gi5.gate, 'step5');
  assert.equal(gi5.items.length, 1);
  const ap5 = await call(`/api/projects/${project.id}/workflow/approve`, {
    method: 'POST',
    body: { gate: 'step5', approvedIds: [] },
  });
  assert.equal(ap5.flow.status, 'done');
  assert.equal(ap5.flow.stage, 'complete');
  assert.match(ap5.flow.message, /0 款 Go/);

  // 9) 验证从步骤 1 传 brandIds 绑定空项目并启动（不会因初始 brandIds 为空报错）
  const { project: pFromBrand } = await call('/api/projects', { method: 'POST', body: { name: '步骤1直启项目', category: '连衣裙', brandIds: [], params: { taxonomy: 'dress' } } });
  const rStart = await call(`/api/projects/${pFromBrand.id}/run-steps16`, {
    method: 'POST',
    body: { brandIds: [brand.id], mode: 'auto' },
  });
  assert.deepEqual(rStart.flow.gates, { step3: 'auto', step4: 'auto', step5: 'auto' });
  const pAfter = (await call(`/api/projects/${pFromBrand.id}`)).project;
  assert.deepEqual(pAfter.brandIds, [brand.id]);
});
