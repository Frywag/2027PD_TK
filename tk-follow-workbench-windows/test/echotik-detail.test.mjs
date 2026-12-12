// Echotik 详情页采集脚本（buildDetailScript，页面逻辑来自工具包 echotik_ui_collect.mjs）在真 Chromium 里端到端跑：
// 假详情页 + 假 Ego Lite 2.0 接口见 test/helpers/fake-echotik-detail.mjs。脚本像 `ego-browser nodejs` 那样编译成 async 函数执行，
// 最后一条还经过 Ego 适配层（假的 ego-browser 命令）和 echotik.detail 任务落库。不碰真实网站；没装 Playwright 时整组跳过。
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { buildDetailScript, rangeDays, matchesSales, itemCoverage, ITEM_MARKER } from '../src/providers/echotik-detail.mjs';
import { createStore } from '../src/store.mjs';
import { createRepo } from '../src/repo.mjs';
import { loadConfig } from '../src/config.mjs';
import { createApp } from '../src/app.mjs';
import { loadChromium, createFakeEgo, makeProduct, makeReviews, runEgoScript, expectedDaily, ascendingPage, salesDisplay, BASE } from './helpers/fake-echotik-detail.mjs';

const chromium = loadChromium();
const HELPER = fileURLToPath(new URL('./helpers/fake-echotik-detail.mjs', import.meta.url));
const RANGE = { start: '2026-03-01', end: '2026-08-30' };
const DAYS = rangeDays(RANGE.start, RANGE.end);
const id = (n) => `1729000000000${String(n).padStart(6, '0')}`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const statusesOf = (item, days = DAYS) => Object.fromEntries(Object.entries(itemCoverage(item, { days })).map(([k, v]) => [k, v.status]));
const control = (actions) => actions.filter((a) => ['claimTaskSpace', 'takeOverTaskSpace', 'finish', 'handOff'].includes(a.type)).map((a) => (a.type === 'finish' ? [a.type, a.keep] : [a.type]));
const visited = (actions, productId) => actions.some((a) => a.type === 'goto' && a.url === `${BASE}/products/${productId}`);
const onlyReviewsDone = (products) => products.map((p, i) => ({ id: p.id, rank: i + 1, complete: ['reviews'] }));
function memRepo(products) {
  const store = createStore(':memory:');
  const repo = createRepo(store);
  for (const p of products) repo.upsertProduct({ id: p.id, title: p.title });
  return { store, repo };
}

let browser;
/** 起一个假 Ego（默认空间 5，Agent 在用，开着商品库标签 p1），跑一批详情采集脚本，收下每一行。 */
async function collect({ products, spaces = [{ id: 5, name: 'tkf-echotik', ownership: 'agent' }], range = RANGE, targets, onAction, onLine, ...payload }) {
  const ego = await createFakeEgo(browser, { products, spaces, onAction });
  try {
    const script = buildDetailScript({ start: range.start, end: range.end, spaceId: 5, finalBatch: true, ...payload, targets: targets ?? products.map((p, i) => ({ id: p.id, rank: i + 1 })) });
    const out = await runEgoScript(script, ego.globals, {
      onLine: (line) => {
        if (line.startsWith(ITEM_MARKER)) ego.events.push({ type: 'item', id: JSON.parse(line.slice(ITEM_MARKER.length)).id });
        if (onLine) onLine(line, ego);
      },
    });
    return { ...out, ego, actions: ego.actions(), space: ego.space(spaces[0]?.id ?? 5) };
  } finally {
    await ego.close();
  }
}

describe('详情页采集脚本在 Chromium 里跑假 EchoTik 详情页', { skip: !chromium && '没装 Playwright', concurrency: true }, () => {
  before(async () => { browser = await chromium.launch(); });
  after(async () => { await browser?.close(); });

  test('1 两款完整采集：区间概览、183 天逐日（合计对上「1.2x万」）、低星优先 50 条评论；逐款回传，最后一批 finish', async () => {
    const products = [makeProduct(id(1)), makeProduct(id(2))];
    const out = await collect({
      products, spaceId: null, taskSpace: 'tkfu-alice-echotik', profileId: 'Profile 2',
      spaces: [{ id: 5, name: 'tkfu-alice-echotik', ownership: 'agent', profileId: 'Profile 2' }],
    });
    assert.equal(out.error, null);
    assert.deepEqual(out.result, { ok: true, attempted: 2, stopped: false, consecutiveFailures: 0, processed: [id(1), id(2)], taskSpaceId: 5 });
    assert.deepEqual(out.items.map((i) => i.id), [id(1), id(2)]);
    const ev = out.ego.events;
    assert.ok(ev.findIndex((e) => e.type === 'item' && e.id === id(1)) < ev.findIndex((e) => e.type === 'goto' && e.url.endsWith(id(2))), '第一款采完当场回传，再去开第二款');
    for (const [k, item] of out.items.entries()) {
      const product = products[k];
      const exp = expectedDaily(product, RANGE.start, RANGE.end);
      assert.deepEqual(item.issues, {});
      assert.equal(item.overview.date, '2026/03/01 - 2026/08/30');
      assert.match(item.overview.sales, /^1\.2\d万$/);
      assert.equal(item.overview.sales, salesDisplay(exp.sum));
      assert.ok(matchesSales(item.overview.sales, exp.sum));
      assert.match(item.overview.gmv, /^\$[\d.]+万；较上期 /);
      assert.deepEqual([item.overview.creators, item.overview.videos, item.overview.lives], ['311', '549', '20']);
      assert.deepEqual([item.overview.price, item.overview.commission, item.overview.promotion, item.overview.age, item.overview.reviewCount, item.overview.title],
        ['$29.99 - 35.99', '15%', '视频', '2025/12/01', '80', product.title]);
      assert.equal(item.daily.length, 183);
      assert.deepEqual(item.daily, exp.rows, '每一天都是页面提示框里的那个数');
      const want = ascendingPage(product);
      assert.equal(item.reviews.sortEvidence, 'header_ascending');
      assert.deepEqual([item.reviews.pageNo, item.reviews.pageSize, item.reviews.sort, item.reviews.rows.length], [1, 50, 'ascending', 50]);
      assert.deepEqual(item.reviews.rows.map((r) => [r.position, r.rating, r.text, r.sku, r.time, r.media]), want.map((r, i) => [i + 1, r.rating, r.text, r.sku, r.time, r.media]), '低星在前；日期里的不换行连字符换成 -；图片和视频链接都在');
      assert.ok(item.reviews.rows.some((r) => r.media.some((m) => m.endsWith('.mp4'))) && item.reviews.rows.some((r) => r.media.some((m) => m.endsWith('.jpeg'))));
      assert.deepEqual(statusesOf(item), { detail_overview: 'complete', daily_sales: 'complete', reviews: 'complete' });
    }
    const nav = out.actions.filter((a) => a.label === '切换日历月份').map((a) => a.selector);
    assert.ok(nav.some((s) => s.includes('上个月')) && nav.some((s) => s.includes('下个月')), '从 11 月翻回 3 月，再往后翻到 8 月');
    assert.equal(out.actions.filter((a) => a.label === '选择指定日历日期').length, 4);
    assert.deepEqual(control(out.actions), [['finish', ['p1']]], '最后一批正常结束：finish 并保留标签；不收回、不交还');
  });

  test('11 经过 Ego 适配层和 echotik.detail 任务：假 ego-browser 命令跑同一份脚本，逐行回传、每款当场落库', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'tkf-detail-e2e-'));
    const ids = [id(20), id(21)];
    const scenario = join(dir, 'scenario.json');
    const eventsFile = join(dir, 'events.json');
    writeFileSync(scenario, JSON.stringify({ eventsFile, products: [{ id: ids[0] }, { id: ids[1], nullDates: ['2026-05-05'], reviews: [], fields: { 评论数: '0' } }] }));
    const command = join(dir, process.platform === 'win32' ? 'ego-browser.cmd' : 'ego-browser');
    if (process.platform === 'win32') writeFileSync(command, `@"${process.execPath}" "${HELPER}" --scenario "${scenario}" %*\r\n`);
    else writeFileSync(command, `#!/bin/sh\nexec "${process.execPath}" "${HELPER}" --scenario "${scenario}" "$@"\n`);
    chmodSync(command, 0o755);
    const config = loadConfig({ DATA_DIR: join(dir, 'data'), LOG_DIR: join(dir, 'logs'), PORT: '0', EGO_COMMAND: command, ECHOTIK_DETAIL_REST_MS: '0' });
    const app = createApp(config, { notify: () => {} });
    app.start();
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    t.after(async () => { app.stop(); await new Promise((r) => app.server.close(r)); app.store.close(); });
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const call = async (path, { method = 'GET', body } = {}) => {
      const res = await fetch(base + path, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
      const data = await res.json();
      if (!res.ok) throw new Error(`${path} → ${res.status} ${data.error}`);
      return data;
    };
    for (const [k, pid] of ids.entries()) app.repo.upsertProduct({ id: pid, title: `Swimsuit ${k + 1}` });
    const { project } = await call('/api/projects', { method: 'POST', body: { name: '详情端到端', brandIds: [] } });
    const enq = await call(`/api/projects/${project.id}/echotik/detail`, { method: 'POST', body: { target: 'ids', ids, chain: false } });
    assert.deepEqual(enq.range, { start: RANGE.start, end: RANGE.end, days: 183 });
    let job;
    for (let i = 0; i < 900; i++) {
      job = (await call(`/api/jobs/${enq.job.id}`)).job;
      if (!['queued', 'running'].includes(job.status)) break;
      await wait(100);
    }
    assert.equal(job.status, 'done', `${job.status} ${job.message} ${job.error || ''}`);
    assert.match(job.message, /1 款三项齐全，1 款待补/);
    const [a, b] = [await call(`/api/products/${ids[0]}/detail`), await call(`/api/products/${ids[1]}/detail`)];
    assert.deepEqual(Object.values(a.coverage).map((c) => c.status), ['complete', 'complete', 'complete']);
    assert.equal(a.daily.length, 183);
    assert.equal(a.reviews.length, 50);
    assert.equal(a.coverage.reviews.sortEvidence, 'header_ascending');
    assert.equal(a.overview.sales, salesDisplay(a.dailyTotal));
    assert.equal(b.coverage.detail_overview.status, 'complete');
    assert.equal(b.coverage.daily_sales.status, 'partial');
    assert.equal(b.coverage.daily_sales.collected, 182);
    assert.match(b.coverage.daily_sales.lastError, /^图表记录 182\/183 天，合计 \d+；概览销量 /);
    assert.deepEqual([b.coverage.reviews.status, b.coverage.reviews.collected, b.coverage.reviews.sortEvidence], ['complete', 0, 'confirmed_empty']);
    assert.ok(Date.parse(b.coverage.detail_overview.checkedAt) - Date.parse(a.coverage.detail_overview.checkedAt) > 2000, '第一款在第二款采完之前就落库了（逐行回传）');
    // Ego 那边：新建的采集窗口里用 p1 先开商品库，再逐款打开详情页；只有一批，正常结束 finish
    const events = JSON.parse(readFileSync(eventsFile, 'utf8'));
    assert.deepEqual(events.filter((e) => e.type === 'goto').map((e) => e.url), [`${BASE}/products`, ...ids.map((pid) => `${BASE}/products/${pid}`)]);
    assert.deepEqual(events.filter((e) => e.type === 'taskSpace').map((e) => e.ref), ['tkf-echotik']);
    assert.deepEqual(control(events), [['finish', ['p1']]]);
  });

  test('2 续采：概览和逐日已经齐的款只读评论；交还过的窗口在人点了开始/继续（allowClaim）时收回', async () => {
    const product = makeProduct(id(3), { review: { pageSize: 50, page: 2 } });
    const out = await collect({
      products: [product], spaces: [{ id: 5, name: 'tkf-echotik', ownership: 'agentDelegatedToUser' }], allowClaim: true, finalBatch: false,
      targets: [{ id: product.id, rank: 7, complete: ['detail_overview', 'daily_sales'], reviewCount: '80', touched: true }],
    });
    assert.equal(out.error, null);
    const [item] = out.items;
    assert.equal(item.overview, null);
    assert.equal(item.daily, null);
    assert.equal(item.reviews.sortEvidence, 'header_ascending');
    assert.deepEqual(item.reviews.rows.map((r) => r.text), ascendingPage(product).map((r) => r.text));
    assert.deepEqual(statusesOf(item), { reviews: 'complete' });
    const labels = out.actions.map((a) => a.label).filter(Boolean);
    assert.ok(!labels.includes('打开概览日期选择器'), '不再碰概览和趋势图');
    assert.ok(labels.includes('返回评论列表首页'), '评论表停在第 2 页时先回第 1 页');
    assert.ok(!labels.includes('打开评论每页条数'), '已经是每页 50 条');
    assert.deepEqual(control(out.actions), [['takeOverTaskSpace']], '收回窗口；不是最后一批，不 finish');
  });

  test('3 短区间 2026-05-01 至 05-31：日历往前翻、往后翻都选得到；31 天逐日对上整数显示的概览销量；没标签名的标签用 adopt 接过来', async () => {
    const back = makeProduct(id(4)); // 页面默认停在近 30 天（11 月）：往前翻
    const forward = makeProduct(id(5), { initialRange: { start: '2026-01-01', end: '2026-01-31' } }); // 停在 1 月：往后翻
    const range = { start: '2026-05-01', end: '2026-05-31' };
    const out = await collect({
      products: [back, forward], range, targets: onlyReviewsDone([back, forward]),
      spaces: [{ id: 5, name: 'tkf-echotik', ownership: 'agent', tabs: [{ url: `${BASE}/products`, active: true }] }],
    });
    assert.equal(out.error, null);
    assert.ok(out.actions.some((a) => a.type === 'adopt'));
    for (const [k, product] of [back, forward].entries()) {
      const item = out.items[k];
      const exp = expectedDaily(product, range.start, range.end);
      assert.equal(item.overview.date, '2026/05/01 - 2026/05/31');
      assert.ok(exp.sum < 1e4);
      assert.equal(item.overview.sales, exp.sum.toLocaleString('en-US'));
      assert.deepEqual(item.daily, exp.rows);
      assert.deepEqual(statusesOf(item, rangeDays(range.start, range.end)), { detail_overview: 'complete', daily_sales: 'complete' });
    }
    const second = out.actions.findIndex((a) => a.type === 'goto' && a.url.endsWith(forward.id));
    const nav = (from, to) => out.actions.slice(from, to).filter((a) => a.label === '切换日历月份').map((a) => (a.selector.includes('上个月') ? '上' : '下')).join('');
    assert.equal(nav(0, second), '上'.repeat(6), '11 月 → 5 月');
    assert.equal(nav(second), '下'.repeat(3), '1 月 → 4、5 月');
    assert.deepEqual(control(out.actions), [['finish', ['p1']]]);
  });

  test('4a 采到一半弹出滑块验证：报 ECHOTIK_CAPTCHA、交还窗口；前面采完的款已经回传，后面的款不碰；没采到的数据集记 blocked_auth', async () => {
    const products = [makeProduct(id(6)), makeProduct(id(7), { block: { at: 'chart-hover', kind: 'captcha' } }), makeProduct(id(8))];
    const out = await collect({ products, targets: onlyReviewsDone(products) });
    assert.match(out.error.message, /^ECHOTIK_CAPTCHA/);
    assert.deepEqual([out.result.ok, out.result.code, out.result.processed], [false, 'ECHOTIK_CAPTCHA', [id(6), id(7)]]);
    assert.deepEqual(out.items.map((i) => [i.id, i.blocked ?? null]), [[id(6), null], [id(7), 'ECHOTIK_CAPTCHA']]);
    assert.ok(!visited(out.actions, id(8)));
    assert.deepEqual(control(out.actions), [['handOff']]);
    assert.equal(out.space.ownership, 'agentDelegatedToUser');
    const { store, repo } = memRepo(products);
    for (const item of out.items) repo.saveDetailItem(item, { ...RANGE, days: DAYS });
    assert.deepEqual(Object.values(repo.detailCoverage([id(6)], RANGE).get(id(6))).map((c) => c?.status ?? null), ['complete', 'complete', null]);
    const blocked = repo.detailCoverage([id(7)], RANGE).get(id(7));
    assert.equal(blocked.detail_overview.status, 'complete', '弹窗之前读到的概览照样存');
    assert.equal(blocked.reviews.status, 'blocked_auth');
    store.close();
  });

  test('4b 打开下一款时要求登录：报 ECHOTIK_LOGIN_REQUIRED、交还窗口；这一款三项都记 blocked_auth', async () => {
    const products = [makeProduct(id(9)), makeProduct(id(10), { block: { at: 'load', kind: 'login' } })];
    const out = await collect({ products, targets: onlyReviewsDone(products) });
    assert.match(out.error.message, /^ECHOTIK_LOGIN_REQUIRED/);
    assert.equal(out.result.code, 'ECHOTIK_LOGIN_REQUIRED');
    assert.deepEqual(out.items.map((i) => [i.id, i.blocked ?? null, Boolean(i.overview), Boolean(i.daily)]), [[id(9), null, true, true], [id(10), 'ECHOTIK_LOGIN_REQUIRED', false, false]]);
    assert.deepEqual(control(out.actions), [['handOff']]);
    const { store, repo } = memRepo(products);
    for (const item of out.items) repo.saveDetailItem(item, { ...RANGE, days: DAYS });
    assert.deepEqual(Object.values(repo.detailCoverage([id(10)], RANGE).get(id(10))).map((c) => c.status), ['blocked_auth', 'blocked_auth', 'blocked_auth']);
    store.close();
  });

  test('5 采到一半人接手窗口：报 USER_CONTROL，不抢、不交还、不 finish；人在用、没点继续时一开始就停，不收回', async () => {
    const products = [makeProduct(id(11)), makeProduct(id(12))];
    const out = await collect({
      products, allowClaim: false, targets: onlyReviewsDone(products),
      onAction: (e, ego) => { if (e.label === '提交概览日期范围') ego.setOwnership(5, 'user'); },
    });
    assert.match(out.error.message, /^USER_CONTROL/);
    assert.equal(out.result.code, 'USER_CONTROL');
    assert.deepEqual(out.items.map((i) => [i.id, i.blocked]), [[id(11), 'USER_CONTROL']]);
    assert.equal(out.items[0].overview.date, '2026/03/01 - 2026/08/30', '接手前读到的概览跟着回传');
    assert.ok(!visited(out.actions, id(12)));
    assert.deepEqual(control(out.actions), []);
    assert.equal(out.space.ownership, 'user');
    const refused = await collect({ products, spaces: [{ id: 5, name: 'tkf-echotik', ownership: 'user' }], allowClaim: false });
    assert.match(refused.error.message, /^USER_CONTROL/);
    assert.deepEqual(refused.items, []);
    assert.deepEqual(refused.actions.filter((a) => a.type !== 'listTaskSpaces'), [], '不碰窗口：不收回、不读标签、不开页面');
  });

  test('6 评论：表头不给排序方向但低星确实排到了前面 → visible_rows_changed；评论数 0 且表格显示暂无数据 → confirmed_empty', async () => {
    const ratings = [5, 4, 1, 3, 5, 2, 4, 1, 5, 3, 2, 5, 4, 1, 5, 5, 3, 4, 2, 5, 1, 4, 5, 3, 5, 4, 2, 5, 1, 4];
    const unsorted = makeProduct(id(13), { reviews: makeReviews(ratings, { id: id(13) }), review: { ariaSort: false, headerButton: false } });
    const empty = makeProduct(id(14), { reviews: [], fields: { 评论数: '0' } });
    const out = await collect({
      products: [unsorted, empty],
      targets: [{ id: id(13), rank: 1, complete: ['detail_overview', 'daily_sales'], reviewCount: '30' }, { id: id(14), rank: 2, complete: ['detail_overview', 'daily_sales'], reviewCount: '0' }],
    });
    assert.equal(out.error, null);
    const [a, b] = out.items;
    assert.equal(a.reviews.sortEvidence, 'visible_rows_changed');
    assert.equal(a.reviews.sort, null);
    assert.deepEqual(a.reviews.rows.map((r) => r.rating), [...ratings].sort((x, y) => x - y));
    assert.deepEqual(a.reviews.rows.map((r) => r.text), ascendingPage(unsorted).map((r) => r.text));
    const second = out.actions.findIndex((x) => x.type === 'goto' && x.url.endsWith(id(14)));
    assert.equal(out.actions.slice(0, second).filter((x) => x.label === '按星级排序评论').length, 2, '第一下是高星在前，再点一下');
    assert.equal(b.reviews.sortEvidence, 'confirmed_empty');
    assert.deepEqual(b.reviews.rows, []);
    assert.equal(out.actions.slice(second).filter((x) => x.label === '按星级排序评论' || x.label === '打开评论每页条数').length, 0);
    assert.deepEqual(itemCoverage(b, { days: DAYS }).reviews, { status: 'complete', expected: 50, collected: 0, error: null, sortEvidence: 'confirmed_empty' });
  });

  test('7 趋势图缺几天的值：逐日记 partial 并写明差多少，概览照样 complete；服务端落库也这么记', async () => {
    const product = makeProduct(id(15), { nullDates: ['2026-04-10', '2026-06-01', '2026-08-15'] });
    const out = await collect({ products: [product], targets: onlyReviewsDone([product]) });
    assert.equal(out.error, null);
    const [item] = out.items;
    const exp = expectedDaily(product, RANGE.start, RANGE.end);
    assert.equal(exp.rows.length, 180);
    assert.deepEqual(item.daily, exp.rows, '缺的就缺着，读到的每天都对');
    const all = DAYS.reduce((a, d) => a + product.units[d], 0);
    assert.equal(item.overview.sales, salesDisplay(all));
    const cov = itemCoverage(item, { days: DAYS });
    assert.equal(cov.detail_overview.status, 'complete');
    assert.deepEqual(cov.daily_sales, { status: 'partial', expected: 183, collected: 180, sum: exp.sum, error: `图表记录 180/183 天，合计 ${exp.sum}；概览销量 ${item.overview.sales}` });
    const { store, repo } = memRepo([product]);
    const saved = repo.saveDetailItem(item, { ...RANGE, days: DAYS });
    assert.deepEqual(saved.statuses, { detail_overview: 'complete', daily_sales: 'partial', reviews: 'not_collected' });
    const c = repo.detailCoverage([product.id], RANGE).get(product.id);
    assert.deepEqual([c.daily_sales.collected, c.daily_sales.expected, c.daily_sales.lastError], [180, 183, cov.daily_sales.error]);
    assert.equal(repo.listDailySales(product.id, RANGE).length, 180);
    assert.equal(repo.getProduct(product.id).detail.dailyComplete, false);
    store.close();
  });

  test('8 有停止标记：停在两款之间，已采的已回传，正常收尾 finish（不是最后一批也 finish）', async () => {
    const stopPath = join(mkdtempSync(join(tmpdir(), 'tkf-detail-stop-')), 'job.stop');
    const products = [makeProduct(id(16)), makeProduct(id(17))];
    const out = await collect({
      products, stopPath, finalBatch: false, targets: onlyReviewsDone(products),
      onLine: (line) => { if (line.startsWith(ITEM_MARKER)) writeFileSync(stopPath, 'stop'); },
    });
    assert.equal(out.error, null);
    assert.deepEqual([out.result.ok, out.result.stopped, out.result.attempted, out.result.processed], [true, true, 1, [id(16)]]);
    assert.deepEqual(out.items.map((i) => i.id), [id(16)]);
    assert.ok(out.logs.some((l) => l.status === 'stop-file' && l.before === id(17)));
    assert.ok(!visited(out.actions, id(17)));
    assert.deepEqual(control(out.actions), [['finish', ['p1']]]);
  });

  test('9 所选区间包住页面默认的近 30 天，页面先换区间文字、数字和趋势图晚到：等图和数字都换了才读（修过的两处）', async () => {
    const product = makeProduct(id(18), { staleOverviewMs: 800, delays: { chart: 2500 } });
    const range = { start: '2026-06-05', end: '2026-12-01' };
    const out = await collect({ products: [product], range, targets: onlyReviewsDone([product]) });
    assert.equal(out.error, null);
    const [item] = out.items;
    const exp = expectedDaily(product, range.start, range.end);
    assert.equal(exp.rows.length, 180);
    assert.equal(item.overview.sales, salesDisplay(exp.sum));
    assert.notEqual(item.overview.sales, salesDisplay(expectedDaily(product, '2026-11-02', '2026-12-01').sum), '不是页面默认近 30 天的数字');
    assert.deepEqual(item.daily, exp.rows, '不在旧图上读');
    assert.deepEqual(statusesOf(item, rangeDays(range.start, range.end)), { detail_overview: 'complete', daily_sales: 'complete' });
  });

  test('10 （风险记录）趋势图的格子跟天数对不上（纯折线按最近的点出提示框；或图里干脆少几天）：会多缺几天，但读到的每天都对，逐日记 partial', async () => {
    const line = makeProduct(id(19), { chartScale: 'point' });
    const absent = makeProduct(id(22), { missingDates: ['2026-04-10', '2026-06-01'] });
    const out = await collect({ products: [line, absent], targets: onlyReviewsDone([line, absent]) });
    assert.equal(out.error, null);
    for (const [k, product] of [line, absent].entries()) {
      const item = out.items[k];
      const present = expectedDaily(product, RANGE.start, RANGE.end).rows.length;
      assert.ok(item.daily.length > 120 && item.daily.length <= present, `${item.daily.length}/${present}`);
      assert.ok(item.daily.every((r) => product.units[r.date] === r.units && !product.missingDates.includes(r.date)), '读到的每天都是那一天的数');
      assert.equal(new Set(item.daily.map((r) => r.date)).size, item.daily.length);
      assert.equal(statusesOf(item).daily_sales, item.daily.length === 183 ? 'complete' : 'partial');
    }
  });
});
