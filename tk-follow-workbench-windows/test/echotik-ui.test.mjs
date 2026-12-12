// Echotik 详情页 UI 采集（工具包 echotik_ui_collect.mjs 接进工作台）：纯函数、Ego 脚本、逐行回传、官方导出导入、覆盖规则、评论统计。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  rangeDays, rangeLabel, validateRange, matchesSales, metricInteger, isReviewHomepage, lowStarEvidence,
  detailErrorCode, buildDetailScript, itemCoverage, ITEM_MARKER, RESULT_LINE,
} from '../src/providers/echotik-detail.mjs';
import { createEgoAdapter, friendlyEgoError, egoErrorCode, egoApiSupport } from '../src/providers/ego-adapter.mjs';
import { parseProductFile, rankAndFilter, checkProductId, EXCEL_ID_REASON } from '../src/domain/products.mjs';
import { reviewStats, painTagsFor } from '../src/domain/reviews.mjs';
import { springSales, evaluateProduct } from '../src/domain/funnel.mjs';
import { buildDossier } from '../src/domain/copywriting.mjs';
import { buildXlsx } from '../src/lib/xlsx.mjs';
import { toCsv } from '../src/lib/csv.mjs';
import { createStore } from '../src/store.mjs';
import { createRepo } from '../src/repo.mjs';

// ---------- 工具包 echotik_review_order.test.mjs 的三组用例，原样对着移植后的函数跑 ----------
const page = (ratings, extra = {}) => ({
  pageNo: 1, pageSize: 50, last: true, sort: null, loading: false,
  rows: ratings.map((rating, i) => ({ rating, time: '2026-07-01', text: `Review ${i}` })),
  ...extra,
});

test('评论排序（工具包用例）：表头确认升序、实际不满一页的首页', () => {
  assert.equal(lowStarEvidence(page([5, 2]), page([2, 5], { sort: 'ascending' })), 'header_ascending');
  assert.equal(lowStarEvidence(page([5, 5]), page([5, 5], { sort: 'ascending' })), 'header_ascending');
});

test('评论排序（工具包用例）：表头没给方向时要求星级有高有低且确实变了', () => {
  assert.equal(lowStarEvidence(page([5, 2]), page([2, 5])), 'visible_rows_changed');
  assert.equal(lowStarEvidence(page([2, 5]), page([2, 5])), null);
  assert.equal(lowStarEvidence(page([5, 5]), page([1, 1])), null);
});

test('评论排序（工具包用例）：方向反了、旧数据、加载中、星级不对、不是首页都拒绝', () => {
  const before = page([5, 2]);
  for (const invalid of [
    page([5, 2], { sort: 'ascending' }), page([2, 5], { sort: 'descending' }),
    page([2, 5], { pageNo: 2 }), page([2, 5], { pageNo: null }), page([2, 5], { pageSize: 10 }),
    page([2, 5], { last: false }), page([2, 5], { loading: true }),
    page([0, 5]), page([2, 6]), page([]),
  ]) assert.equal(lowStarEvidence(before, invalid), null);
  assert.equal(isReviewHomepage(page(Array(50).fill(3), { last: false })), true, '满 50 条不要求是最后一页');
  assert.equal(isReviewHomepage(page([3], { rows: [{ rating: 3, time: '07/01/2026' }] })), false, '评论日期要是 YYYY-MM-DD');
});

test('概览销量对账：整数精确比较，「万／亿」按显示精度', () => {
  assert.equal(matchesSales('1,830', 1830), true);
  assert.equal(matchesSales('1,830', 1831), false);
  assert.equal(matchesSales('1.2万', 12_000), true);
  assert.equal(matchesSales('1.2万', 12_499), true);
  assert.equal(matchesSales('1.2万', 12_500), true, '1.2万 的显示精度是 ±500');
  assert.equal(matchesSales('1.2万', 12_501), false);
  assert.equal(matchesSales('3万', 34_999), true);
  assert.equal(matchesSales('3万', 35_001), false);
  assert.equal(matchesSales('1.05亿', 105_400_000), true);
  assert.equal(matchesSales('1.05亿', 105_600_000), false);
  assert.equal(matchesSales(null, 0), false);
  assert.equal(matchesSales('--', 0), false);
  assert.equal(metricInteger('1,234'), 1234);
  assert.equal(metricInteger('1.2万'), null);
  assert.equal(metricInteger(null), null);
});

test('日期区间：183 天、选择器上的文字、超过上限和写错格式给中文说明', () => {
  const days = rangeDays('2026-03-01', '2026-08-30');
  assert.equal(days.length, 183);
  assert.equal(days[0], '2026-03-01');
  assert.equal(days.at(-1), '2026-08-30');
  assert.equal(rangeLabel('2026-03-01', '2026-08-30'), '2026/03/01 - 2026/08/30');
  assert.deepEqual(rangeDays('2026-08-30', '2026-03-01'), []);
  assert.deepEqual(rangeDays('x', '2026-03-01'), []);
  assert.deepEqual(validateRange('2026-03-01', '2026-08-30'), { start: '2026-03-01', end: '2026-08-30', days: 183, label: '2026/03/01 - 2026/08/30' });
  assert.throws(() => validateRange('2026-03-01', '2026-08-31'), /184 天，超过 183 天/);
  assert.equal(validateRange('2026-01-01', '2026-12-31', { maxDays: 400 }).days, 365);
  assert.throws(() => validateRange('2026-02-30', '2026-03-01'), /YYYY-MM-DD/);
  assert.throws(() => validateRange('2026/03/01', '2026-03-02'), /YYYY-MM-DD/);
  assert.throws(() => validateRange('2026-05-01', '2026-03-01'), /晚于/);
});

test('错误码：带码的原样认，其余按工具包 browserStopped 关键词归类，剩下算页面改版；中文说明保留原始报错', () => {
  assert.equal(detailErrorCode('Error: ECHOTIK_CAPTCHA: Login or verification required in EgoLite'), 'ECHOTIK_CAPTCHA');
  assert.equal(detailErrorCode('EgoLite browser control is not available'), 'USER_CONTROL');
  assert.equal(detailErrorCode('Login or verification required in EgoLite'), 'ECHOTIK_CAPTCHA');
  assert.equal(detailErrorCode('please login first'), 'ECHOTIK_LOGIN_REQUIRED');
  assert.equal(detailErrorCode('今日查看次数已达限额'), 'ECHOTIK_QUOTA');
  assert.equal(detailErrorCode('TypeError: task.tabs is not a function'), 'EGO_API_UNSUPPORTED');
  assert.equal(detailErrorCode('Not confirmed on page: chart refreshed for selected range'), 'ECHOTIK_PAGE_CHANGED');
  const friendly = friendlyEgoError('ECHOTIK_PAGE_CHANGED: Three consecutive products had no complete dataset; inspect the browser before resuming');
  assert.match(friendly, /^ECHOTIK_PAGE_CHANGED：/);
  assert.match(friendly, /原始信息：Three consecutive products/);
  assert.equal(egoErrorCode(friendly), 'ECHOTIK_PAGE_CHANGED');
  assert.match(friendlyEgoError('EGO_API_UNSUPPORTED: taskSpace() / listTaskSpaces() are not available'), /没有 2\.0 接口（taskSpace \/ task\.page），请升级 Ego Lite/);
  assert.equal(egoErrorCode(friendlyEgoError('EGO_SPACE_NOT_FOUND: EgoLite task space 5 is not open')), 'EGO_SPACE_NOT_FOUND');
  assert.match(friendlyEgoError('USER_CONTROL: the user has control'), /不会去抢窗口/);
});

test('Ego 接口探测：2.0 的 taskSpace 和任务对象方法都在才能采详情', () => {
  const full = egoApiSupport({ legacy: true, v2: { taskSpace: true, listTaskSpaces: true, claimTaskSpace: true, takeOverTaskSpace: true, task: { tabs: true, page: true, adopt: true, finish: true, handOff: true, waitForControl: true } } });
  assert.equal(full.detailReady, true);
  assert.deepEqual(full.missing, []);
  const old = egoApiSupport({ functions: { js: true } });
  assert.equal(old.detailReady, false);
  assert.equal(old.legacy, true);
  assert.ok(old.missing.includes('taskSpace') && old.missing.includes('task.page'));
});

// ---------- Ego 脚本：拼出来能编译；空间归属、停止标记、找页面 ----------
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
async function runDetail(payload, api) {
  const lines = [];
  const globals = { listTaskSpaces: async () => [], taskSpace: async () => ({}), claimTaskSpace: async () => ({}), takeOverTaskSpace: async () => ({}), ...api, console: { log: (l) => lines.push(String(l)) } };
  let error = null;
  try { await new AsyncFunction(...Object.keys(globals), buildDetailScript(payload))(...Object.values(globals)); } catch (e) { error = e; }
  const result = lines.filter((l) => l.startsWith(RESULT_LINE)).map((l) => JSON.parse(l.slice(RESULT_LINE.length))).at(-1);
  const items = lines.filter((l) => l.startsWith(ITEM_MARKER)).map((l) => JSON.parse(l.slice(ITEM_MARKER.length)));
  return { error, result, items, lines };
}
const basePayload = { start: '2026-03-01', end: '2026-08-30', targets: [{ id: '1729000000000000001', rank: 1 }] };

test('详情脚本：拼出来能编译，配置、标记和函数都在里面', () => {
  const script = buildDetailScript({ ...basePayload, taskSpace: 'tkfu-alice-echotik', profileId: 'Profile 2', allowClaim: true, finalBatch: true, stopPath: '/tmp/x.stop' });
  assert.doesNotThrow(() => new AsyncFunction('listTaskSpaces', 'taskSpace', 'claimTaskSpace', 'takeOverTaskSpace', script));
  const config = JSON.parse(script.split('\n')[0].replace(/^const ECHOTIK_DETAIL_CONFIG = /, '').replace(/;$/, ''));
  assert.equal(config.label, '2026/03/01 - 2026/08/30');
  assert.equal(config.days.length, 183);
  assert.equal(config.targets[0].url, 'https://echotik.live/products/1729000000000000001');
  assert.equal(config.spaceId, null);
  assert.equal(config.profileId, 'Profile 2');
  for (const piece of ['[class*="DateSelect_content__"] button[aria-haspopup=dialog]', '[class*="comment-records_table__"]', '日销量趋势', 'w-[268px]', '未能确认评论从低星排到高星', 'function lowStarEvidence']) assert.ok(script.includes(piece), piece);
  assert.equal(JSON.parse(buildDetailScript({ ...basePayload, spaceId: '5' }).split('\n')[0].slice(29, -1)).spaceId, 5);
  assert.throws(() => buildDetailScript({ ...basePayload, targets: [] }), /没有要采的商品/);
  assert.throws(() => buildDetailScript({ ...basePayload, spaceId: 'abc' }), /整数/);
  assert.throws(() => buildDetailScript({ start: '2026-03-01', end: '2026-08-30', targets: basePayload.targets }), /任务空间/);
  assert.throws(() => buildDetailScript({ ...basePayload, spaceId: 5, end: '2026-12-31' }), /超过 183 天/);
});

test('详情脚本：人在用的空间只有人点开始/继续才收回；空间不在、没有 2.0 接口都带错误码回报', async () => {
  const userSpace = { listTaskSpaces: async () => [{ id: 5, name: 'x', ownership: 'user' }] };
  const refused = await runDetail({ ...basePayload, spaceId: 5, allowClaim: false }, userSpace);
  assert.match(refused.error.message, /^USER_CONTROL/);
  assert.equal(refused.result.code, 'USER_CONTROL');
  let claimed = 0;
  const handed = [];
  const claimedRun = await runDetail({ ...basePayload, spaceId: 5, allowClaim: true }, {
    ...userSpace,
    claimTaskSpace: async (id) => { claimed = id; return { id, tabs: async () => [], page: async () => null, handOff: async () => handed.push(id) }; },
  });
  assert.equal(claimed, 5, '人点了开始：收回空间');
  assert.equal(claimedRun.result.code, 'EGO_API_UNSUPPORTED', '空间里没有可用页面也没有 newPage');
  assert.equal((await runDetail({ ...basePayload, spaceId: 9 }, { listTaskSpaces: async () => [] })).result.code, 'EGO_SPACE_NOT_FOUND');
  assert.equal((await runDetail({ ...basePayload, spaceId: 5 }, { taskSpace: undefined })).result.code, 'EGO_API_UNSUPPORTED');
  const mismatch = await runDetail({ ...basePayload, taskSpace: 'tkfu-a-echotik', profileId: 'Profile 2' }, { listTaskSpaces: async () => [{ id: 1, name: 'tkfu-a-echotik', ownership: 'agent', profileId: 'Default' }] });
  assert.equal(mismatch.result.code, 'EGO_PROFILE_MISMATCH');
});

test('详情脚本：没有 EchoTik 标签时用 p1 打开商品库；看到停止标记就停在两款之间并 finish', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tkf-stop-'));
  const stopPath = join(dir, 'job.stop');
  writeFileSync(stopPath, 'stop');
  const visited = [];
  const fakePage = { label: 'p1', goto: async (url) => { visited.push(url); }, evaluate: async () => null };
  let finished = null;
  let handedOff = false;
  const task = { id: 3, pages: async () => [{ label: 'p1', url: () => 'about:blank' }], page: async (label) => (label === 'p1' ? fakePage : null), finish: async (o) => { finished = o; }, handOff: async () => { handedOff = true; } };
  const out = await runDetail({ ...basePayload, taskSpace: 'tkf-echotik', stopPath, allowClaim: true }, {
    listTaskSpaces: async () => [{ id: 3, name: 'tkf-echotik', ownership: 'agent' }],
    taskSpace: async () => task,
  });
  assert.equal(out.error, null);
  assert.deepEqual(visited, ['https://echotik.live/products']);
  assert.equal(out.result.ok, true);
  assert.equal(out.result.stopped, true);
  assert.equal(out.result.attempted, 0);
  assert.deepEqual(finished, { keep: ['p1'] }, '停下也算这次运行结束：finish 并保留标签');
  assert.equal(handedOff, false);
  // 不是最后一批、也没停：不 finish（下一批接着用）
  const again = await runDetail({ ...basePayload, targets: [{ id: '1729000000000000001', complete: ['detail_overview', 'daily_sales', 'reviews'] }], taskSpace: 'tkf-echotik', finalBatch: false }, {
    listTaskSpaces: async () => [{ id: 3, name: 'tkf-echotik', ownership: 'agent' }],
    taskSpace: async () => ({ ...task, finish: async () => { throw new Error('不该 finish'); } }),
  });
  assert.equal(again.result.ok, true);
  // 登录页：交还窗口，报 ECHOTIK_LOGIN_REQUIRED
  let handed = false;
  const login = await runDetail({ ...basePayload, taskSpace: 'tkf-echotik' }, {
    listTaskSpaces: async () => [{ id: 3, name: 'tkf-echotik', ownership: 'agent' }],
    taskSpace: async () => ({ id: 3, tabs: async () => [{ label: 't1', url: 'https://echotik.live/products', active: true }], page: async () => ({ evaluate: async () => 'login' }), finish: async () => {}, handOff: async () => { handed = true; } }),
  });
  assert.equal(login.result.code, 'ECHOTIK_LOGIN_REQUIRED');
  assert.equal(handed, true, '出错交还窗口');
});

test('Ego 适配层：逐行回传每款结果；脚本报错时按结果行里的错误码给中文说明', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tkf-fake-ego-'));
  const fake = join(dir, 'ego-browser');
  const item = (id) => JSON.stringify({ id, rank: 1, overview: { sales: '10' }, daily: null, reviews: null, issues: {} });
  writeFileSync(fake, `#!${process.execPath}
let input = '';
process.stdin.on('data', (c) => { input += c; });
process.stdin.on('end', () => {
  const bad = input.includes('"1729000000000000009"');
  console.log('noise line');
  console.log(${JSON.stringify(ITEM_MARKER)} + ${JSON.stringify(item('1729000000000000001'))});
  setTimeout(() => {
    console.log(${JSON.stringify(ITEM_MARKER)} + ${JSON.stringify(item('1729000000000000002'))});
    if (bad) { console.log(${JSON.stringify(RESULT_LINE)} + JSON.stringify({ ok: false, code: 'ECHOTIK_PAGE_CHANGED', error: 'ECHOTIK_PAGE_CHANGED: Three consecutive detail pages did not load; inspect the browser before resuming' })); process.exit(1); }
    console.log(${JSON.stringify(RESULT_LINE)} + JSON.stringify({ ok: true, attempted: 2, processed: ['1729000000000000001', '1729000000000000002'] }));
  }, 30);
});
`);
  chmodSync(fake, 0o755);
  // Windows 不认 #!：另写一个 .cmd 包装，和真机上 ego-browser.cmd 一样经 cmd.exe 起
  let command = fake;
  if (process.platform === 'win32') { command = `${fake}.cmd`; writeFileSync(command, `@"${process.execPath}" "%~dp0ego-browser" %*\r\n`); }
  const ego = createEgoAdapter({ command });
  const seen = [];
  const out = await ego.echotikDetail({ ...basePayload, taskSpace: 'tkf-x' }, { onItem: (i) => { seen.push(i.id); } });
  assert.deepEqual(seen, ['1729000000000000001', '1729000000000000002']);
  assert.equal(out.attempted, 2);
  const seen2 = [];
  await assert.rejects(ego.echotikDetail({ ...basePayload, targets: [{ id: '1729000000000000009' }], spaceId: 5 }, { onItem: (i) => { seen2.push(i.id); } }), (e) => egoErrorCode(e.message) === 'ECHOTIK_PAGE_CHANGED' && /原始信息：Three consecutive detail pages/.test(e.message));
  assert.equal(seen2.length, 2, '出错前采到的款已经回传');
  await assert.rejects(ego.echotikDetail({ ...basePayload, taskSpace: 'tkf-x' }, { onItem: () => { throw new Error('写库失败'); } }), /写库失败/);
});

// ---------- 官方导出表导入 ----------
const EXPORT_HEADERS = ['商品Id', '商品名称', '店铺名称', '封面图片', '分类', '近7天销量'];

test('官方导出 xlsx：说明行在表头上面、商品Id 表头、被 Excel 存成数字的 ID 拒收、保持文件顺序', () => {
  const xlsx = buildXlsx([{ name: 'Sheet1', headers: ['数据来源：EchoTik 商品库导出（近 7 天销量降序）'], rows: [
    ['导出时间 2026-12-01，共 1000 条'],
    [],
    EXPORT_HEADERS,
    ['1729381234567890123', 'Floral Swim One Piece', 'ShopA', 'https://cdn/a.jpg', '一片式泳衣', '1200'],
    [1729381234567890000, 'Rounded ID', 'ShopB', '', '一片式泳衣', '900'],
    ['1.72938E+18', 'Scientific ID', 'ShopC', '', '一片式泳衣', '800'],
    ['1729000000000000002', 'Ruffle Swimsuit', 'ShopD', 'https://cdn/d.jpg', '一片式泳衣', '700'],
    ['1729381234567890123', 'Duplicate', 'ShopA', '', '一片式泳衣', '1'],
    ['1729000000000000003', 'Low Sales Swimsuit', 'ShopE', '', '一片式泳衣', '20'],
  ] }]);
  const parsed = parseProductFile(xlsx, '商品列表.xlsx');
  assert.equal(parsed.kind, 'echotik-export');
  assert.deepEqual(parsed.items.map((i) => i.product.id), ['1729381234567890123', '1729000000000000002', '1729000000000000003'], '保持文件顺序');
  assert.deepEqual(parsed.items.map((i) => i.listRank), [1, 2, 3]);
  const first = parsed.items[0].product;
  assert.equal(first.shop, 'ShopA');
  assert.equal(first.cover_url, 'https://cdn/a.jpg');
  assert.equal(first.category, '一片式泳衣');
  assert.equal(first.sales_7d, 1200);
  assert.equal(parsed.rejectedCount, 3);
  assert.equal(parsed.roundedIds, 2);
  assert.deepEqual(parsed.rejected.filter((r) => r.reason === EXCEL_ID_REASON).map((r) => r.line), [6, 7], '报 Excel 里的行号');
  assert.ok(parsed.rejected.some((r) => /重复/.test(r.reason)));
  // 按导出顺序筛选：导出表没有近 90 天销量也不筛掉
  const { kept, order } = rankAndFilter(parsed.items.map((i) => ({ ...i.product, listRank: i.listRank })), { window: 90, topN: 1000, minSales: 1, minSales30d: 1 });
  assert.equal(order, 'list');
  assert.deepEqual(kept.map((k) => k.product.id), ['1729381234567890123', '1729000000000000002', '1729000000000000003']);
});

test('官方导出 CSV（工具包模板）：表头前面有说明行、列名大小写不同、科学计数 ID 拒收', () => {
  const csv = `说明：Excel 里商品 ID 要存成文本\r\n${toCsv(['商品ID', '商品名称', '小店', '封面图片', '分类'], [
    ['1729381234567890123', 'A', 'S1', 'https://cdn/a.jpg', '泳衣'],
    ['1.72938E+18', 'B', 'S2', '', '泳衣'],
    ['12345', 'Too short', 'S3', '', '泳衣'],
  ]).replace(/^﻿/, '')}`;
  const parsed = parseProductFile(Buffer.from(csv), '商品输入模板.csv');
  assert.equal(parsed.kind, 'echotik-export');
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0].product.shop, 'S1');
  assert.equal(parsed.rejectedCount, 2);
  assert.equal(parsed.roundedIds, 1);
  assert.equal(checkProductId('172938123456789', { cellType: 'n', minDigits: 15 }).id, '172938123456789', '15 位以内的数字单元格是准的');
  assert.equal(checkProductId('1729381234567890', { cellType: 'n' }).error, EXCEL_ID_REASON);
  assert.equal(checkProductId('1729381234567890123.5').error, EXCEL_ID_REASON);
  // 普通 CSV 不受影响
  assert.equal(parseProductFile(Buffer.from(toCsv(['商品ID', '商品名称'], [['1234567', 'x']])), 'a.csv').kind, 'csv');
});

// ---------- 覆盖规则、派生字段 ----------
function makeRepo() {
  const store = createStore(':memory:');
  const repo = createRepo(store);
  repo.upsertProduct({ id: '1729000000000000001', title: 'Floral One Piece', price: 32, reviews: 80 });
  return { store, repo };
}
const RANGE = { start: '2026-03-01', end: '2026-05-31' };
const DAYS = rangeDays(RANGE.start, RANGE.end);
const dailyFor = (days, units = (d) => (d < '2026-04-01' ? 2 : d < '2026-05-01' ? 4 : 6)) => days.map((date) => ({ date, units: units(date) }));
const sumOf = (rows) => rows.reduce((a, r) => a + r.units, 0);

test('覆盖规则：每日销量少一天或对不上概览记 partial 并写明差多少；complete 不会被改回 partial；评论整页替换', () => {
  const { repo } = makeRepo();
  const id = '1729000000000000001';
  const short = dailyFor(DAYS.slice(1));
  let r = repo.saveDetailItem({ id, overview: { date: '2026/03/01 - 2026/05/31', sales: String(sumOf(dailyFor(DAYS))), reviewCount: '1,234', age: '2025/12/01', price: '$29.99 - 35.99', creators: '12', gmv: '$1.2万；增长' }, daily: short, issues: {} }, { ...RANGE, days: DAYS });
  assert.equal(r.statuses.detail_overview, 'complete');
  assert.equal(r.statuses.daily_sales, 'partial');
  let cov = repo.detailCoverage([id], RANGE).get(id);
  assert.equal(cov.daily_sales.lastError, `图表记录 91/92 天，合计 ${sumOf(short)}；概览销量 ${sumOf(dailyFor(DAYS))}`);
  assert.equal(cov.reviews, null);
  assert.deepEqual(itemCoverage({ daily: short, overview: null }, { days: DAYS }).daily_sales.error, `图表记录 91/92 天，合计 ${sumOf(short)}；概览销量 未确认`);
  // 补齐
  const full = dailyFor(DAYS);
  r = repo.saveDetailItem({ id, overview: { date: '2026/03/01 - 2026/05/31', sales: String(sumOf(full)), reviewCount: '1,234' }, daily: full, reviews: { rows: [{ position: 1, rating: 1, text: 'Runs small and the fabric is see through', sku: 'Black/S', time: '2026-07-01', media: ['https://img/1.jpg'] }, { position: 2, rating: 4, text: 'Cute', time: '2026-07-02' }], sortEvidence: 'header_ascending' }, issues: {} }, { ...RANGE, days: DAYS });
  assert.deepEqual(r.statuses, { detail_overview: 'complete', daily_sales: 'complete', reviews: 'complete' });
  const overview = repo.getDetailOverview(id, RANGE);
  assert.equal(overview.price, '$29.99 - 35.99', '静态字段没读到时保留上次的');
  assert.equal(overview.creators, null, '区间指标每次覆盖');
  // 之后再采失败：complete 保持
  repo.saveDetailItem({ id, daily: null, issues: { daily: 'Error: Not confirmed on page: chart refreshed for selected range', reviews: 'Error: 未能确认评论从低星排到高星' } }, { ...RANGE, days: DAYS });
  cov = repo.detailCoverage([id], RANGE).get(id);
  assert.equal(cov.daily_sales.status, 'complete');
  assert.equal(cov.reviews.status, 'complete');
  assert.equal(cov.reviews.sortEvidence, 'header_ascending');
  assert.equal(repo.listDailySales(id, RANGE).length, 92);
  // 评论再次完整采到：整页替换
  repo.saveDetailItem({ id, reviews: { rows: [{ position: 1, rating: 2, text: 'Itchy', time: '2026-08-01' }], last: true, sortEvidence: 'visible_rows_changed' }, issues: {} }, { ...RANGE, days: DAYS });
  assert.deepEqual(repo.listReviews(id).map((x) => x.text), ['Itchy']);
  // 登录挡住：没采过的数据集记 blocked_auth，已有记录不动
  repo.upsertProduct({ id: '1729000000000000002', title: 'B' });
  repo.saveDetailItem({ id: '1729000000000000002', blocked: 'ECHOTIK_CAPTCHA', issues: {} }, { ...RANGE, days: DAYS });
  assert.deepEqual(Object.values(repo.detailCoverage(['1729000000000000002'], RANGE).get('1729000000000000002')).map((c) => c.status), ['blocked_auth', 'blocked_auth', 'blocked_auth']);
  repo.saveDetailItem({ id, blocked: 'ECHOTIK_CAPTCHA', issues: {} }, { ...RANGE, days: DAYS });
  assert.equal(repo.detailCoverage([id], RANGE).get(id).daily_sales.status, 'complete');
  const state = repo.detailState([id, '1729000000000000002'], RANGE).get(id);
  assert.deepEqual(state.complete.sort(), ['daily_sales', 'detail_overview', 'reviews']);
  assert.equal(state.touched, true);
  assert.equal(state.reviewCount, '1,234');
});

test('派生字段：逐日合计成月销喂给 2–5 月判断；评论统计、痛点、差评下限；预估上架时间；档案 TK 评论', () => {
  const { repo } = makeRepo();
  const id = '1729000000000000001';
  const full = dailyFor(DAYS);
  const rows = Array.from({ length: 50 }, (_, i) => ({ position: i + 1, rating: i < 30 ? 1 : 2, text: i % 2 ? 'Runs small, too tight in the bust' : 'Fabric is thin and see-through', time: '2026-07-01' }));
  repo.saveDetailItem({ id, overview: { date: '2026/03/01 - 2026/05/31', sales: String(sumOf(full)), reviewCount: '1,234', age: '2025/12/01', creators: '1.2万', promotion: '视频', commission: '15%' }, daily: full, reviews: { rows, sortEvidence: 'header_ascending' }, issues: {} }, { ...RANGE, days: DAYS });
  const p = repo.getProduct(id);
  assert.deepEqual(p.monthly, { '2026-03': 62, '2026-04': 120, '2026-05': 186 });
  const spring = springSales(p.monthly);
  assert.equal(spring.total, 368);
  assert.deepEqual(spring.missing, [2]);
  assert.equal(spring.rising, true, '缺 2 月时拿 3 月和后面比');
  assert.equal(p.reviewStats.total, 1234);
  assert.equal(p.reviewStats.bad, 50);
  assert.equal(p.reviewStats.badExact, false, '首页 50 条全是 1–2 星：只是下限');
  assert.deepEqual(p.reviewStats.painTags.sort(), ['尺码偏小', '胸部/胸围', '面料薄/透'].sort());
  assert.equal(p.reviewStats.painCounts['面料薄/透'], 25);
  assert.equal(p.reviewStats.lowStarSamples.length, 5);
  assert.equal(p.reviewStats.avgRating, 1.4);
  assert.equal(p.listed_at.slice(0, 10), '2025-12-01');
  assert.equal(p.detail.newCreators, 12000);
  assert.equal(p.detail.periodSales, 368);
  assert.equal(p.detail.dailyComplete, true);
  assert.equal(repo.hasDailySales(id), true);
  // 漏斗：第 4 轮写明差评占比是下限，第 5 轮写明缺 2 月
  const tags = { axes: { length: { value: '大腿中' }, dress_shape: { value: '收腰扩摆' }, texture: { value: '镂空花型' }, motif: { value: '小碎花' }, sleeve_length: { value: '短袖' } }, sellingPoint3s: true };
  const res = evaluateProduct({ product: { ...p, cover_url: 'x', creators: 20, sales_30d: 400 }, tags, grid: { scene: '休闲·城市', attrs: {}, outOfScope: [], timeTags: [] }, match: { score: 0.8, tier: 'A 同语言', signature: { yes: true, words: ['lace'] }, sub: { motif: 1 }, hits: ['a', 'b', 'c'] }, brand: { name: 'B', medianPrice: 188 }, monthly: p.monthly, reviews: { ...p.reviewStats, total: 500 } }, {}, { now: Date.parse('2026-12-01') });
  const dupe = res.rounds.find((r) => r.key === 'dupe');
  assert.match(dupe.checks.能改更好.detail, /差评占比 ≥10%（评论首页 50 条全是 1–2 星，实际只会更多，这是下限）/);
  const demand = res.rounds.find((r) => r.key === 'demand');
  assert.match(demand.checks.季节.detail, /2026 年 2–5 月 368 件（0\/62\/120\/186），3 月之后走高；缺 2 月数据（按 0 计）/);
  // 准确数：首页有 ≥3 星或不满一页
  const exact = reviewStats([{ rating: 1, text: 'smells weird' }, { rating: 5, text: 'love it' }], { total: 10 });
  assert.equal(exact.bad, 1);
  assert.equal(exact.badExact, true);
  assert.deepEqual(exact.painTags, ['异味']);
  assert.deepEqual(painTagsFor('Color is different from the picture, 做工差有线头'), ['做工/线头/破洞', '色差/与图不符']);
  assert.deepEqual(painTagsFor('Breathable and comfy, 很透气'), [], '透气不算面料透');
  // 档案：TK 评论空白项自动填，人工写过的不动
  const dossier = buildDossier({ product: p, existing: { reviews: { 评论口径: '', 好评共性: '人工写的', 小毛病: '', complaints: [] } } });
  assert.match(dossier.reviews.评论口径, /低星优先，每页 50 条）实采 50 条；详情页评论总数 1234；其中 1–2 星 50\+ 条/);
  assert.equal(dossier.reviews.好评共性, '人工写的');
  assert.ok(dossier.reviews.complaints.some((c) => c.差评问题 === '尺码偏小' && c.条数 === 25));
  assert.equal(dossier.reviews.低星原文.length, 5);
  assert.deepEqual(buildDossier({ product: { id: '1' } }).reviews, { 评论口径: '', 好评共性: '', 小毛病: '', complaints: [] }, '没采到评论时和原来一样');
});
