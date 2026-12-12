import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createStore } from '../src/store.mjs';
import { createJobRunner, JobBlocked } from '../src/pipeline/jobs.mjs';
import { buildActionScript, parseEgoResult, friendlyEgoError, egoErrorCode, createEgoAdapter, createKeyedLock, RESULT_MARKER } from '../src/providers/ego-adapter.mjs';
import { echotikGate, compactEchotikProduct, echotikApiState, monthlyFromDaily } from '../src/providers/echotik-page.mjs';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 3000) {
  const start = Date.now();
  while (Date.now() - start < ms) { const v = fn(); if (v) return v; await wait(20); }
  throw new Error('等待超时');
}

test('任务：运行、进度、停下等人、继续、取消、重启后标记被中断', async () => {
  const store = createStore(':memory:');
  const runner = createJobRunner({ store, lanes: { local: 1 } });
  let attempts = 0;
  runner.register('demo', {
    lane: 'local',
    async run(ctx) {
      attempts += 1;
      ctx.progress(1, 2, '一半');
      if (attempts === 1) { ctx.setResult({ cursor: 1 }); throw new JobBlocked('出现滑块', 'ECHOTIK_CAPTCHA'); }
      assert.equal(ctx.result.cursor, 1, '继续时带着上次的游标');
      return { summary: '完成' };
    },
  });
  runner.register('slow', { lane: 'local', async run(ctx) { await ctx.sleep(5000); } });
  runner.start();
  const job = runner.enqueue('demo', { params: { a: 1 } });
  await until(() => store.getJob(job.id).status === 'blocked');
  assert.match(store.getJob(job.id).message, /滑块/);
  runner.resume(job.id);
  await until(() => store.getJob(job.id).status === 'done');
  assert.equal(store.getJob(job.id).message, '完成');
  const slow = runner.enqueue('slow');
  await until(() => store.getJob(slow.id).status === 'running');
  runner.cancel(slow.id);
  await until(() => store.getJob(slow.id).status === 'canceled');
  // 模拟重启：还在 running 的标记为 interrupted
  const ghost = store.createJob({ type: 'demo' });
  store.updateJob(ghost.id, { status: 'running' });
  const runner2 = createJobRunner({ store });
  runner2.register('demo', { run: async () => ({}) });
  runner2.start();
  assert.equal(store.getJob(ghost.id).status, 'interrupted');
  runner.stop(); runner2.stop();
  assert.ok(store.listJobLogs(job.id).some((l) => /滑块/.test(l.message)));
});

test('任务：同一车道限并发，dedupe 不重复排队', async () => {
  const store = createStore(':memory:');
  const runner = createJobRunner({ store, lanes: { browser: 1 } });
  let concurrent = 0;
  let max = 0;
  runner.register('b', { lane: 'browser', async run() { concurrent += 1; max = Math.max(max, concurrent); await wait(50); concurrent -= 1; } });
  runner.start();
  const a = runner.enqueue('b', { params: { x: 1 } });
  const again = runner.enqueue('b', { params: { x: 1 }, dedupe: true });
  assert.equal(again.id, a.id);
  runner.enqueue('b', { params: { x: 2 } });
  runner.enqueue('b', { params: { x: 3 } });
  await until(() => store.listJobs({ status: 'done' }).length === 3);
  assert.equal(max, 1);
  runner.stop();
});

// 把动作脚本当 async 函数体执行，Ego 的全局函数换成假的（1688 项目第 9 节第二层的做法）
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
async function runScript(script, api) {
  let output = '';
  const globals = { ...api, cliLog: (line) => { output += `${line}\n`; } };
  await new AsyncFunction(...Object.keys(globals), script)(...Object.values(globals));
  return parseEgoResult(output);
}
const fakeEgo = (extra = {}) => ({
  useOrCreateTaskSpace: async (name) => ({ id: 1, name }), listTaskSpaces: async () => [{ id: 1, name: 't', ownership: 'agent', profileId: 'Default' }],
  claimTaskSpace: async () => {}, takeOverTaskSpace: async () => {}, taskSpace: async () => {}, profiles: async () => [{ id: 'Default' }],
  listTabs: async () => [], switchTab: async () => {}, openOrReuseTab: async () => {}, gotoAndWait: async () => {}, pageInfo: async () => ({ url: 'about:blank', title: '' }),
  js: async () => null, wait: async () => {}, scrollBy: async () => {}, uploadFile: async () => {}, closeTab: async () => {}, ...extra,
});

test('Ego 脚本：status 回传；窗口在别的配置里拒绝；人在用的窗口后台任务不抢', async () => {
  const ok = await runScript(buildActionScript('status', { taskSpace: 't' }), fakeEgo());
  assert.equal(ok.ok, true);
  assert.equal(ok.functions.js, true);
  await assert.rejects(runScript(buildActionScript('status', { taskSpace: 't', profileId: 'Profile 2' }), fakeEgo()), /EGO_PROFILE_MISMATCH/);
  await assert.rejects(runScript(buildActionScript('status', { taskSpace: 't', background: true }), fakeEgo({ listTaskSpaces: async () => [{ id: 1, name: 't', ownership: 'user' }] })), /USER_CONTROL/);
  let claimed = false;
  await runScript(buildActionScript('status', { taskSpace: 't' }), fakeEgo({ listTaskSpaces: async () => [{ id: 1, name: 't', ownership: 'user' }], claimTaskSpace: async () => { claimed = true; } }));
  assert.equal(claimed, true, '人点的按钮可以收回窗口');
  assert.throws(() => buildActionScript('nope'), /unsupported/);
});

test('Ego 适配层：同一窗口排队、错误码中文、注入假浏览器', async () => {
  assert.throws(() => parseEgoResult('noise only'), /未返回结构化结果/);
  assert.deepEqual(parseEgoResult(`log\n${RESULT_MARKER}{"a":1}\n${RESULT_MARKER}{"a":2}`), { a: 2 });
  assert.match(friendlyEgoError('Error: ECHOTIK_CAPTCHA（https://echotik.live）'), /手动处理/);
  assert.equal(egoErrorCode(friendlyEgoError('ECHOTIK_RATE_LIMITED')), 'ECHOTIK_RATE_LIMITED');
  const order = [];
  const withLock = createKeyedLock();
  await Promise.all([withLock('w', async () => { await wait(30); order.push(1); }), withLock('w', async () => { order.push(2); })]);
  assert.deepEqual(order, [1, 2]);
  const ego = createEgoAdapter({ execute: async (action, payload) => ({ action, payload }), profileForSpace: (s) => (s === 'tkfu-alice-echotik' ? 'Profile 3' : '') });
  const r = await ego.run('status', { taskSpace: 'tkfu-alice-echotik' });
  assert.equal(r.payload.profileId, 'Profile 3');
  await assert.rejects(createEgoAdapter({ disabled: true }).status(), /EGO_DISABLED/);
});

test('Echotik 页面函数：接口返回归类、商品行精简、日销汇总成月', () => {
  assert.equal(echotikApiState({ status: 200, code: 0, data: [] }), 'ok');
  assert.equal(echotikApiState({ status: 200, code: 10008, msg: '访问频次异常' }), 'rate');
  assert.equal(echotikApiState({ status: 401, code: 401, msg: 'unauthorized' }), 'login');
  const row = compactEchotikProduct({ product_id: '173', product_name: 'Dress', avg_price: '$47.13', total_sale_nd_cnt: '1.99万', cover_url: 'https://c/1.webp', seller: { seller_name: 'Chicovar', seller_id: 9 }, sale_props: [{ sale_prop_values: [{ image: 'https://c/2.webp' }] }], region: { id: 'US' } });
  assert.equal(row.pid, '173');
  assert.equal(row.shop, 'Chicovar');
  assert.deepEqual(row.images, ['https://c/1.webp', 'https://c/2.webp']);
  assert.deepEqual(monthlyFromDaily([{ date: '2026-03-01', value: 3 }, ['2026-03-02', 4], { dt: '2026-04-01', cnt: 1 }]), { '2026-03': 7, '2026-04': 1 });
  assert.equal(typeof echotikGate, 'function');
});

// 动作脚本在真的 Chromium 里跑：假 Echotik 页面（页面自己用 XHR 带 authorization 调接口），验证“记下请求头 → 带头翻页”的整条路
let chromium = null;
try { ({ chromium } = createRequire(import.meta.url)('playwright')); } catch { chromium = null; }
test('Echotik 商品榜动作：在假页面里拿到请求头并逐页读接口', { skip: !chromium && '没装 Playwright' }, async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const calls = [];
    await page.route('https://echotik.live/**', async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === '/api/v1/data/products') {
        const auth = route.request().headers().authorization || '';
        calls.push({ page: url.searchParams.get('page'), auth, dateRange: url.searchParams.get('dateRange'), cat: url.searchParams.get('product_categories') });
        if (auth !== 'Bearer page-token-123') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ code: 401, msg: '请登录', data: null }) });
        const p = Number(url.searchParams.get('page'));
        const rows = p > 2 ? [] : Array.from({ length: 3 }, (_, i) => ({ product_id: `17${p}00000000000${i}`, product_name: `Dress ${p}-${i}`, avg_price: '$30', total_sale_nd_cnt: `${1000 - p * 10 - i}`, cover_url: `https://cdn.echotik.live/${p}${i}.webp`, seller: { seller_name: 'Shop' } }));
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ code: 0, msg: 'ok', data: rows, meta: { current_page: p, last_page: 2, total: 6, per_page: 3 } }) });
      }
      return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: `<html><head><title>EchoTik 商品</title></head><body><img alt="avatar"><div>Hi, tester</div>
        <table><thead><tr><th>商品</th></tr></thead><tbody><tr class="et-data-table-row"><td><a href="/products/1700000000000001">Dress</a></td></tr></tbody></table>
        <div class="et-pagination-bar"><button class="et-pagination-page">1</button><button class="et-pagination-page">2</button></div>
        <script>document.querySelector('.et-pagination-bar').addEventListener('click', () => { const x = new XMLHttpRequest(); x.open('GET', '/api/v1/data/products?page=2&per_page=3'); x.setRequestHeader('authorization', 'Bearer page-token-123'); x.setRequestHeader('x-region', 'US'); x.send(); });</script>
        </body></html>` });
    });
    const api = fakeEgo({
      listTabs: async () => (page.url().startsWith('http') ? [{ id: 1, url: page.url() }] : []),
      openOrReuseTab: async (url) => { await page.goto(url); },
      gotoAndWait: async (url) => { await page.goto(url); },
      pageInfo: async () => ({ url: page.url(), title: await page.title() }),
      js: async (source) => page.evaluate(source),
      wait: (s) => wait(s * 1000),
    });
    const script = buildActionScript('echotik-ranking', { taskSpace: 't', startPage: 1, pages: 3, paceMs: 10, echotikBase: 'https://echotik.live', query: { dateRange: 90, perPage: 3, categoryId: '842504' } });
    const out = await runScript(script, api);
    assert.equal(out.headers.has, true);
    assert.equal(out.headers.source, 'xhr');
    const replays = calls.filter((c) => c.dateRange === '90');
    assert.equal(replays[0].auth, 'Bearer page-token-123');
    assert.equal(replays[0].cat, '842504');
    assert.equal(out.pages.length, 2, '第 2 页是最后一页，停');
    assert.equal(out.pages[0].rows.length, 3);
    assert.equal(out.pages[0].rows[0].sales_nd, '990');
    // 滑块页：停下并报 ECHOTIK_CAPTCHA
    await page.route('https://echotik.live/products', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: '<html><body>请完成安全验证，拖动滑块</body></html>' }));
    await assert.rejects(runScript(buildActionScript('echotik-ranking', { taskSpace: 't', startPage: 1, pages: 1, forceReload: true, echotikBase: 'https://echotik.live', query: {} }), api), /ECHOTIK_CAPTCHA/);
  } finally {
    await browser.close();
  }
});
