// 步骤 2 推荐做法的接口链路：导入官方导出表 → 详情页采集（假 Ego，逐款回传）→ 覆盖 → 导出 xlsx → 自动重建矩阵（含验证前筛选）；
// 遇到验证码停下等人，人点继续后接着采。不碰真实网站。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadConfig } from '../src/config.mjs';
import { createApp } from '../src/app.mjs';
import { createEgoAdapter } from '../src/providers/ego-adapter.mjs';
import { rangeDays, rangeLabel } from '../src/providers/echotik-detail.mjs';
import { computeLanguage } from '../src/domain/matching.mjs';
import { readWorkbookSheets } from '../src/lib/xlsx.mjs';
import { toCsv } from '../src/lib/csv.mjs';
import { imageInfo } from '../src/lib/image-info.mjs';
import { makePng } from './helpers/mock-upstream.mjs';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const IDS = ['1729000000000000101', '1729000000000000102', '1729000000000000103', '1729000000000000104', '1729000000000000105'];

test('详情页采集：导入官方导出 → 分批采集逐款落库 → 覆盖与导出 → 自动重建矩阵 → 验证码停下、继续', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tkf-detail-'));
  const config = loadConfig({ DATA_DIR: dir, LOG_DIR: join(dir, 'logs'), PORT: '0', ECHOTIK_DETAIL_REST_MS: '0' });
  const calls = [];
  let mode = 'ok';
  const itemFor = (target, payload) => {
    const days = rangeDays(payload.start, payload.end);
    const short = target.id === IDS[1];
    const daily = days.slice(short ? 1 : 0).map((date) => ({ date, units: date < '2026-04-01' ? 3 : 5 }));
    const total = days.reduce((a, d) => a + (d < '2026-04-01' ? 3 : 5), 0);
    return {
      id: target.id, rank: target.rank, url: target.url, issues: {}, ms: {}, elapsedMs: 1000,
      overview: { date: rangeLabel(payload.start, payload.end), sales: total.toLocaleString('en-US'), gmv: '$1.2万；+3%', creators: '8', videos: '20', lives: '1', price: '$29.99 - 35.99', commission: '12%', promotion: '视频', age: '2025/11/20', reviewCount: '240' },
      daily,
      reviews: { pageNo: 1, pageSize: 50, last: true, sort: 'ascending', sortEvidence: 'header_ascending', rows: [
        { position: 1, rating: 1, text: 'Runs small, way too tight', sku: 'Black / S', time: '2026-07-02', media: [] },
        { position: 2, rating: 2, text: 'Thin fabric, see through', sku: 'Black / M', time: '2026-07-03', media: ['https://img.example/1.jpg'] },
        { position: 3, rating: 5, text: 'Love it', sku: 'Red / M', time: '2026-07-04', media: [] },
      ] },
    };
  };
  const ego = createEgoAdapter({
    execute: async (action, payload, options) => {
      if (action === 'status') return { ok: true, legacy: false, v2: { taskSpace: true, listTaskSpaces: true, claimTaskSpace: true, takeOverTaskSpace: true, task: { tabs: true, page: true, adopt: true, pages: true, newPage: true, finish: true, handOff: true, waitForControl: true } } };
      if (action !== 'echotik-detail') throw new Error(`unexpected ${action}`);
      calls.push(payload);
      if (mode === 'slow') {
        // 取消任务时服务端写停止标记，脚本在两款之间看到就停
        for (let i = 0; i < 100 && !existsSync(payload.stopPath); i++) await wait(20);
        return { ok: true, attempted: 0, stopped: existsSync(payload.stopPath), consecutiveFailures: 0, processed: [] };
      }
      if (mode === 'captcha') {
        options.onItem({ id: payload.targets[0].id, rank: payload.targets[0].rank, overview: null, daily: null, reviews: null, issues: {}, blocked: 'ECHOTIK_CAPTCHA' });
        throw new Error('ECHOTIK_CAPTCHA: Login or verification required in EgoLite');
      }
      for (const target of payload.targets) options.onItem(itemFor(target, payload));
      return { ok: true, attempted: payload.targets.length, stopped: false, consecutiveFailures: 0, processed: payload.targets.map((x) => x.id) };
    },
  });
  // 封面图下载换成假的：测试不连外网
  const covers = [];
  const downloadImage = async (url) => { covers.push(url); const buffer = makePng(30, 40); return { buffer, info: imageInfo(buffer) }; };
  const app = createApp(config, { ego, notify: () => {}, downloadImage });
  app.start();
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  t.after(async () => { app.stop(); await new Promise((r) => app.server.close(r)); app.store.close(); });
  const call = async (path, { method = 'GET', body, form, raw = false } = {}) => {
    const res = await fetch(base + path, { method, headers: body !== undefined ? { 'content-type': 'application/json' } : {}, body: form || (body !== undefined ? JSON.stringify(body) : undefined) });
    if (raw) return res;
    const data = await res.json();
    if (!res.ok) { const e = new Error(`${path} → ${res.status} ${data.error}`); e.status = res.status; e.body = data; throw e; }
    return data;
  };
  const settle = async (projectId, ms = 15000) => {
    const start = Date.now();
    await wait(80);
    while (Date.now() - start < ms) {
      const { jobs } = await call(`/api/jobs?projectId=${projectId}&status=queued,running`);
      if (!jobs.length) return;
      await wait(60);
    }
    throw new Error('任务一直没跑完');
  };

  // 目标品牌（带设计语言，好让漏斗能跑）+ 项目：默认带详情采集参数
  const brand = app.repo.upsertBrand({ name: 'Test Brand', medianPrice: 188 });
  const mk = (motif) => ({ axes: { motif: { value: motif }, texture: { value: '镂空花型' }, length: { value: '大腿中' }, sleeve_length: { value: '短袖' }, sleeve_shape: { value: '蓬起袖' } }, signatureWords: ['lace'] });
  app.repo.setBrandLanguage(brand.id, computeLanguage(Array(12).fill(mk('小碎花')), { brand: 'Test Brand', baselineTags: Array(12).fill(mk('纯色')) }));
  const { project } = await call('/api/projects', { method: 'POST', body: { name: '泳衣 2027', brandIds: [brand.id] } });
  const detail = await call(`/api/projects/${project.id}`);
  assert.deepEqual(detail.project.params.echotikDetail, { start: '2026-03-01', end: '2026-08-30', batch: 10 });
  await call(`/api/projects/${project.id}`, { method: 'PUT', body: { params: { echotikDetail: { start: '2026-03-01', end: '2026-05-31', batch: 2 } } } });

  // 导入官方导出 CSV：说明行、商品Id、一行被 Excel 存成科学计数
  const csv = `EchoTik 商品库导出\r\n${toCsv(['商品Id', '商品名称', '店铺名称', '封面图片', '分类'], [
    ...IDS.map((id, i) => [id, `One Piece Swimsuit ${i + 1}`, `Shop${i}`, `https://cdn.example/${i}.jpg`, '一片式泳衣']),
    ['1.72938E+18', 'Broken', 'ShopX', '', '一片式泳衣'],
  ]).replace(/^﻿/, '')}`;
  const form = new FormData();
  form.append('file', new Blob([csv], { type: 'text/csv' }), '商品列表.csv');
  const imported = await call(`/api/projects/${project.id}/products/import`, { method: 'POST', form });
  assert.equal(imported.kind, 'echotik-export');
  assert.equal(imported.ordered, true);
  assert.equal(imported.imported, 5);
  assert.ok(imported.coversJob, '导入后排队把封面存到主机');
  assert.equal(imported.rejected.count, 1);
  assert.equal(imported.rejected.roundedIds, 1);
  assert.match(imported.rejected.hint, /商品 ID 被 Excel 存成了数字/);
  assert.equal(imported.rejected.examples[0].value, '1.72938E+18');
  await settle(project.id);
  const products = await call(`/api/projects/${project.id}/products?limit=10`);
  assert.equal(covers.length, 5);
  assert.equal(products.counts.covers, 5);
  assert.deepEqual(products.products.map((p) => p.id), IDS, '筛选按导出顺序，导出表没有销量列也不筛掉');
  assert.deepEqual(products.products.map((p) => p.listRank), [1, 2, 3, 4, 5]);

  // 漏斗还没人走到需求证据：target=funnel 给出说明
  await assert.rejects(call(`/api/projects/${project.id}/echotik/detail`, { method: 'POST', body: { target: 'funnel' } }), (e) => e.status === 400 && /需求证据/.test(e.message));
  await assert.rejects(call(`/api/projects/${project.id}/echotik/detail`, { method: 'POST', body: { target: 'top', top: 3, start: '2026-01-01', end: '2026-12-31' } }), (e) => e.status === 400 && /超过 183 天/.test(e.message));

  // 前 3 款，每批 2 款 → 两个 Ego 进程；第一批可以收回窗口，最后一批才 finish
  const enq = await call(`/api/projects/${project.id}/echotik/detail`, { method: 'POST', body: { target: 'top', top: 3 } });
  assert.equal(enq.queued, 3);
  assert.deepEqual(enq.range, { start: '2026-03-01', end: '2026-05-31', days: 92 });
  await settle(project.id);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((c) => c.targets.map((x) => x.id)), [[IDS[0], IDS[1]], [IDS[2]]]);
  assert.deepEqual(calls.map((c) => [c.allowClaim, c.finalBatch]), [[true, false], [false, true]]);
  assert.match(calls[0].taskSpace, /echotik$/);
  assert.equal(calls[0].targets[0].url, `https://echotik.live/products/${IDS[0]}`);
  assert.match(calls[0].stopPath, /echotik-detail/);
  const job = (await call(`/api/jobs/${enq.job.id}`)).job;
  assert.equal(job.status, 'done');
  assert.match(job.message, /2 款三项齐全，1 款待补/);
  assert.ok(!existsSync(join(dir, 'echotik-detail')) || !readdirSync(join(dir, 'echotik-detail')).length, '停止标记文件用完就删');
  // 采完自动重建矩阵（含验证前筛选：2–5 月销量、差评要重算）
  const { jobs } = await call(`/api/jobs?projectId=${project.id}`);
  const rebuilt = jobs.find((j) => j.type === 'matrix.build');
  assert.ok(rebuilt && rebuilt.status === 'done' && rebuilt.createdAt > job.createdAt, '详情采完自动重建矩阵');

  // 覆盖
  const cov = await call(`/api/projects/${project.id}/echotik/coverage`);
  assert.deepEqual(cov.range, { start: '2026-03-01', end: '2026-05-31', days: 92, label: '2026/03/01 - 2026/05/31' });
  assert.deepEqual(cov.counts.daily_sales, { complete: 2, partial: 1, not_collected: 2, blocked_auth: 0 });
  assert.deepEqual(cov.summary, { products: 5, full: 2, partial: 1, notCollected: 2 });
  const second = cov.rows.find((r) => r.id === IDS[1]);
  assert.equal(second.statuses.daily_sales, 'partial');
  assert.equal(second.collected.daily_sales, 91);
  assert.match(second.errors.daily_sales, /^图表记录 91\/92 天，合计 \d+；概览销量 /);
  assert.equal(second.sortEvidence, 'header_ascending');
  assert.equal(cov.job.status, 'done');
  assert.equal((await call(`/api/projects/${project.id}/echotik/coverage?filter=touched`)).total, 3);

  // 单款详情：概览、逐日、评论、月销、评论统计
  const one = await call(`/api/products/${IDS[0]}/detail`);
  assert.equal(one.daily.length, 92);
  assert.equal(one.dailyTotal, 31 * 3 + 61 * 5);
  assert.equal(one.overview.reviewCount, '240');
  assert.deepEqual(one.monthly, { '2026-03': 93, '2026-04': 150, '2026-05': 155 });
  assert.equal(one.reviews.length, 3);
  assert.equal(one.reviewStats.bad, 2);
  assert.equal(one.reviewStats.badExact, true);
  assert.equal(one.reviewStats.total, 240);
  assert.deepEqual(one.reviewStats.painTags.sort(), ['尺码偏小', '面料薄/透'].sort());
  assert.equal(one.coverage.reviews.status, 'complete');
  assert.equal(one.product.detail.periodSales, 398);
  assert.equal(one.product.listed_at.slice(0, 10), '2025-11-20');
  assert.deepEqual(one.ranges.map((r) => [r.start, r.end]), [['2026-03-01', '2026-05-31']]);

  // 导出：工具包的 4 个工作表和列名
  const res = await call(`/api/projects/${project.id}/echotik/detail.xlsx`, { raw: true });
  assert.equal(res.status, 200);
  const sheets = readWorkbookSheets(Buffer.from(await res.arrayBuffer()), { types: true });
  assert.deepEqual(sheets.map((s) => s.name), ['商品与覆盖', '区间概览', '每日销量', '评论首页']);
  assert.deepEqual(sheets[0].rows[0], ['导入顺序', '商品ID', '标题', '小店', '类目', '详情链接', '主图链接', '概览状态', '每日销量状态', '每日销量已采天数', '评论首页状态', '评论条数', '概览备注', '每日销量备注', '评论备注']);
  assert.deepEqual(sheets[0].rows[2].slice(0, 2), ['2', IDS[1]]);
  assert.equal(sheets[0].types[2][1], 's', '商品 ID 写成文本');
  assert.equal(sheets[0].rows[2][8], 'partial');
  assert.deepEqual(sheets[1].rows[0], ['导入顺序', '商品ID', '开始日期', '结束日期', '区间销量', '预估销售额', '新增达人数', '新增视频数', '新增直播数', '页面评论总数', '采集时间 UTC']);
  assert.equal(sheets[2].rows.length, 1 + 92 + 91 + 92);
  assert.deepEqual(sheets[3].rows[0], ['导入顺序', '商品ID', '页内顺序', '星级', '规格', '评论日期', '正文', '媒体链接', '排序证据', '采集时间 UTC']);
  assert.equal(sheets[3].rows[2][7], '["https://img.example/1.jpg"]');

  // 步骤 2 的指标
  const step2 = (await call(`/api/projects/${project.id}`)).steps.find((s) => s.key === 'echotik');
  assert.equal(step2.metrics.已采详情, '2 款');
  assert.equal(step2.metrics.详情待补, 1);

  // 验证码：停下等人（不算失败），没采到的数据集记 blocked_auth；人处理完点继续，这一批重新可以收回窗口
  mode = 'captcha';
  const blocked = await call(`/api/projects/${project.id}/echotik/detail`, { method: 'POST', body: { target: 'ids', ids: [IDS[3], IDS[1]], spaceId: 7 } });
  assert.equal(blocked.queued, 2);
  await settle(project.id);
  let bj = (await call(`/api/jobs/${blocked.job.id}`)).job;
  assert.equal(bj.status, 'blocked');
  assert.match(bj.message, /^ECHOTIK_CAPTCHA/);
  assert.equal(calls.at(-1).spaceId, 7);
  assert.equal(calls.at(-1).taskSpace, undefined);
  const blockedRow = (await call(`/api/projects/${project.id}/echotik/coverage`)).rows.find((r) => r.id === IDS[3]);
  assert.deepEqual(Object.values(blockedRow.statuses), ['blocked_auth', 'blocked_auth', 'blocked_auth']);
  const step2b = (await call(`/api/projects/${project.id}`)).steps.find((s) => s.key === 'echotik');
  assert.equal(step2b.state, 'blocked');
  mode = 'ok';
  await call(`/api/jobs/${blocked.job.id}/resume`, { method: 'POST' });
  await settle(project.id);
  bj = (await call(`/api/jobs/${blocked.job.id}`)).job;
  assert.equal(bj.status, 'done');
  assert.equal(calls.at(-1).allowClaim, true, '人点了继续：第一批可以收回窗口');
  assert.deepEqual(calls.at(-1).targets.map((x) => x.id), [IDS[3], IDS[1]]);
  assert.deepEqual(calls.at(-1).targets[1].complete.sort(), ['detail_overview', 'reviews'], '已经齐的数据集告诉脚本');
  const finalRow = (await call(`/api/projects/${project.id}/echotik/coverage`)).rows.find((r) => r.id === IDS[3]);
  assert.deepEqual(Object.values(finalRow.statuses), ['complete', 'complete', 'complete']);

  // 都采齐了再提交：400 说明
  await assert.rejects(call(`/api/projects/${project.id}/echotik/detail`, { method: 'POST', body: { target: 'ids', ids: [IDS[0]] } }), (e) => e.status === 400 && /都已经采齐/.test(e.message));
  await assert.rejects(call(`/api/projects/${project.id}/echotik/detail`, { method: 'POST', body: { target: 'ids', ids: ['1729999999999999999'] } }), (e) => e.status === 400 && /不在库里/.test(e.message));

  // 取消：写停止标记 → 脚本停在两款之间 → 任务记为已取消
  mode = 'slow';
  const slow = await call(`/api/projects/${project.id}/echotik/detail`, { method: 'POST', body: { target: 'ids', ids: [IDS[4]] } });
  for (let i = 0; i < 100 && (await call(`/api/jobs/${slow.job.id}`)).job.status !== 'running'; i++) await wait(20);
  await call(`/api/jobs/${slow.job.id}/cancel`, { method: 'POST' });
  await settle(project.id);
  assert.equal((await call(`/api/jobs/${slow.job.id}`)).job.status, 'canceled');
  assert.ok(!existsSync(calls.at(-1).stopPath), '停止标记用完删掉');

  // 主机状态报 Ego 2.0 接口
  const host = await call('/api/host/status?check=1');
  assert.equal(host.ego.api.detailReady, true);
});
