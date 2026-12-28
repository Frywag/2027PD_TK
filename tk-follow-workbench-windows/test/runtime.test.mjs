import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createStore } from '../src/store.mjs';
import { createJobRunner, JobBlocked } from '../src/pipeline/jobs.mjs';
import { buildActionScript, parseEgoResult, friendlyEgoError, egoErrorCode, createEgoAdapter, createKeyedLock, readSubmittedYearTrend, readProductVideos, searchByImagePage, RESULT_MARKER } from '../src/providers/ego-adapter.mjs';
import { echotikGate, compactEchotikProduct, echotikApiState, monthlyFromDaily, echotikCoverFromPage, echotikKitFactory, triggerPageRequest } from '../src/providers/echotik-page.mjs';

test('图搜：折叠日期菜单、延迟加载、跨页核验90天',async()=>{
  const events=[], bodies=[];
  function emit(path,data){
    const requestId=bodies.push({body:JSON.stringify({code:0,data,meta:{last_page:2}})})-1;
    events.push({method:'Network.responseReceived',params:{requestId,response:{status:200,url:'https://echotik.live/api/v1/'+path}}},{method:'Network.loadingFinished',params:{requestId}});
  }
  const rows=(n,r)=>emit(`data/products?image=pic&page=${n}&dateRange=${r}`,[{product_id:`${n}-${r}`}]);
  let open=false;
  const btn=(innerText,click)=>({innerText,click,offsetWidth:1,matches:()=>true,closest:()=>null,getAttribute:()=>null,dataset:{}});
  const menu=btn('时间',()=>{open=true;});
  const page={goto:async()=>{},events:async()=>events.splice(0),cdp:async(m,p)=>p&&bodies[p.requestId],evaluate:async()=>emit('tools/image/upload','pic'),click:async s=>{if(s.includes('搜索')) rows(1,'');},async waitForFunction(fn,n,opts){
    if(!opts||opts.timeout===15000)return;
    const document={querySelector:()=>null,querySelectorAll:()=>n?[btn('2',()=>{rows(2,30);rows(2,90);})]:open?[btn('近 90 天',()=>rows(1,90))]:[menu]};
    const run=Function('document','n',`return (${fn})(n)`);
    if(!n)assert.equal(run(document,n),false);
    assert.equal(run(document,n),true);
  }};
  const result=await searchByImagePage(page,{pages:2});
  assert.deepEqual(result.pages.map(p=>p.rows[0].product_id),['1-90','2-90']);
});

test('视频列表：捕获预加载，超时只重试一次，拒绝访问不重试', async () => {
  for (const mode of ['early','retry','timeout','403']) {
    let opened=0, closed=0;
    const task={async newPage(){
      opened++;
      let enabled=false, events=[];
      return {
        async cdp(method){if(method==='Network.enable') enabled=true; else return {body:JSON.stringify({code:0,data:[{id:'7'}]})};},
        async goto(){assert.ok(enabled); events=[{method:'Network.responseReceived',params:{requestId:'a',response:{url:'https://echotik.live/api/v1/data/products/123/videos',status:mode==='403'?403:200}}},{method:'Network.loadingFinished',params:{requestId:'a'}}];},
        async waitForFunction(){}, async click(){}, async close(){closed++;},
        async events(){return events.splice(0);}
      };
    }};
    let ticks=0;
    const result=readProductVideos(task,'123',{},()=>mode==='timeout'||(mode==='retry'&&opened===1)?++ticks*15000:0);
    if(mode==='403'||mode==='timeout') await assert.rejects(result,mode==='403'?/403/:/两次/);
    else assert.equal((await result).data[0].id,'7');
    assert.equal(opened,['retry','timeout'].includes(mode)?2:1);
    assert.equal(closed,opened);
  }
});

test('详情主图提取：校验页面和商品ID，拒绝logo/推荐商品/缩略图', () => {
  const id = '1732399158053016565';
  const read = new Function('document', 'location', `return (${echotikCoverFromPage})('${id}')`);
  const good = { src: `https://cdn.echotik.live/a/product-cover/25/${id}_0.webp`, naturalWidth: 1000, naturalHeight: 1000 };
  const document = { images: [
    { ...good, src: 'https://static.echotik.live/logo.png' },
    { ...good, src: 'https://cdn.echotik.live/a/product-cover/25/1732000000000000000_0.webp' },
    { ...good, naturalWidth: 25 }, good,
  ] };
  assert.equal(read(document, { pathname: `/products/${id}` }).coverUrl, good.src);
  assert.equal(read(document, { pathname: '/products' }), null);
  assert.equal(read({ images: document.images.slice(0, 3) }, { pathname: `/products/${id}` }), null);
  assert.doesNotThrow(() => new (Object.getPrototypeOf(async () => {}).constructor)(buildActionScript('echotik-cover', { productId: id, taskSpace: 't' })));
});

test('近一年概览动作：拒绝非法日期和用户控制中的空间', async () => {
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  const payload = { taskSpace: 't', productId: '1729643785076445718', start: '2025/12/17', end: '2026/12/17' };
  const run = (o, list) => new AsyncFunction('listTaskSpaces', buildActionScript('echotik-year-overview', { ...payload, ...o }))(list);
  await assert.rejects(run({ start: '2025/12/16' }, () => assert.fail('日期无效时不打开浏览器')), /相隔一周年/);
  await assert.rejects(run({}, async () => [{ name: 't', ownership: 'agentDelegatedToUser' }]), /USER_CONTROL/);
});

test('年度趋势仅接受日期提交后的同商品同窗口响应，仅保留趋势字段', async () => {
  const origin = 'https://echotik.live', id = '1729643785076445718';
  const start = '2025/12/17', end = '2026/12/17';
  const event = (requestId, productId, date, host = origin) => ({ method: 'Network.responseReceived', params: {
    requestId, response: { status: 200, url: `${host}/api/v1/data/products/${productId}/analysis?tag=basic.sales.trending&indicator=total_sale_cnt&start_time=${Date.parse(date) / 1000}&end_time=${Date.parse('2026-12-17T00:00:00+08:00') / 1000}` },
  } });
  const validDate = '2025-12-17T00:00:00+08:00';
  const stale = event('previous', id, validDate);
  const events = [[stale], [event('other', '1731101092538978473', validDate), event('wrong-window', id, '2025-12-16T00:00:00+08:00'), event('wrong-origin', id, validDate, 'https://example.com'), event('match', id, validDate), ...['other', 'wrong-window', 'wrong-origin', 'match'].map(requestId => ({ method: 'Network.loadingFinished', params: { requestId } }))]];
  const calls = [];
  const page = { events: async () => events.shift(), cdp: async (method, params) => {
    calls.push(method);
    if (method === 'Network.getResponseBody') {
      assert.equal(params.requestId, 'match');
      return { body: JSON.stringify({ code: 0, data: [{ legend: '日销量', axis_x: '2025-12-17', axis_y: 0, unused: 'discard' }] }) };
    }
  } };
  const result = await readSubmittedYearTrend(page, { origin, id, start, end, submit: async (before) => { await before(); return { start, end }; } });
  assert.deepEqual(result, { start, end, trend: [{ legend: '日销量', axis_x: '2025-12-17', axis_y: 0 }] });
  assert.deepEqual(calls, ['Network.enable', 'Network.getResponseBody', 'Network.disable']);
});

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

test('图片搜索：详情页必须导航到商品库，捕获授权失败时不上传', async () => {
  let current = 'https://echotik.live/products/1731290454172012813';
  const navigations = [], uploads = [];
  const api = fakeEgo({
    listTabs: async () => [{ id: 7, url: current }],
    pageInfo: async () => ({ url: current }),
    gotoAndWait: async (url) => { navigations.push(url); current = url; },
    js: async (source) => {
      if (source.includes('signed: Boolean')) return { has: false, signed: false, storage: true };
      if (source.includes('gateSource') || source.includes('const captcha =')) return { blocked: false };
      if (source.includes('tasks[')) return { state: 'done', value: { status: 401, code: 10001, url: '' } };
      if (source.includes('start("upload"')) uploads.push(source);
      return null;
    },
  });
  await assert.rejects(runScript(buildActionScript('echotik-image-search', { taskSpace: 't', imageBase64: 'eA==' }), api), /ECHOTIK_HEADERS_NOT_CAPTURED/);
  assert.deepEqual(navigations, ['https://echotik.live/products']);
  assert.equal(uploads.length, 0);
});

test('授权触发器：当前第2页时不能再次点击第2页，改点未活动页触发请求', () => {
  const clicked = [];
  const button = (text, { active = false, disabled = false, ariaCurrent = null, aria = '' } = {}) => ({
    innerText: text, disabled, getAttribute: (k) => k === 'aria-current' ? ariaCurrent : k === 'aria-label' ? aria : null,
    classList: { contains: (name) => name === 'et-pagination-page-active' && active }, click: () => clicked.push(text || aria),
  });
  const buttons = [button('1'), button('2', { active: true, ariaCurrent: 'page' }), button('3')];
  globalThis.document = { querySelectorAll: () => buttons, querySelector: () => null };
  try {
    assert.equal(triggerPageRequest(), 'page-1');
    assert.deepEqual(clicked, ['1']);
    clicked.length = 0;
    const onlyCurrent = [button('2', { active: true, ariaCurrent: 'page' }), button('', { aria: 'Next page' })];
    globalThis.document.querySelectorAll = () => onlyCurrent;
    assert.equal(triggerPageRequest(), 'page-Next page');
    assert.deepEqual(clicked, ['Next page']);
  } finally { delete globalThis.document; }
});

test('页面任务包：无页面授权不能猜存储令牌；重新安装后仍能捕获真实请求', async () => {
  let sent = 0;
  function XHR() {}
  XHR.prototype.open = function () {};
  XHR.prototype.setRequestHeader = function () {};
  XHR.prototype.send = function () {};
  const window = { fetch: async () => { sent += 1; return { status: 200, json: async () => ({ code: 0, data: [] }) }; } };
  const store = { length: 1, key: () => 'auth-not-a-token', getItem: () => 'not-the-page-authorization-value' };
  const factory = new Function('window', 'XMLHttpRequest', 'localStorage', 'sessionStorage', `return (${echotikKitFactory})();`);
  const first = factory(window, XHR, store, store);
  await assert.rejects(first.api('/api/v1/tools/image/upload', { paceMs: 0 }), /ECHOTIK_HEADERS_NOT_CAPTURED/);
  assert.equal(sent, 0);
  window.__tkfKit = first;
  const second = factory(window, XHR, store, store);
  window.__tkfKit = second;
  const x = new XHR(); x.open('GET', '/api/v1/data/products'); x.setRequestHeader('authorization', 'actual-page-auth'); x.send();
  assert.equal(second.headers?.authorization, 'actual-page-auth', '热更新后hook必须写入新任务包');
  assert.equal(second.headerSource, 'xhr');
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
  assert.equal(echotikApiState({ status: 403, code: 10016, msg: '无法验证会话' }), 'error');
  assert.equal(echotikApiState({ status: 403, code: 403, msg: 'Forbidden' }), 'error');
  assert.equal(echotikApiState({ status: 403, code: 403, msg: 'Please login' }), 'login');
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
        const reqHeaders = route.request().headers();
        const auth = reqHeaders.authorization || '';
        const signed = reqHeaders['x-7f3a9c'] || '';
        calls.push({ page: url.searchParams.get('page'), auth, signed, ct: reqHeaders['content-type'] || '', dateRange: url.searchParams.get('dateRange'), cat: url.searchParams.get('product_categories') });
        if (auth !== 'Bearer page-token-123') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ code: 401, msg: '请登录', data: null }) });
        if (signed !== 'sig-123') return route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ code: 10016, msg: 'Unable to verify your session. Please sign in again.', data: null }) });
        if (!/application\/json/.test(reqHeaders['content-type'] || '')) return route.fulfill({ status: 200, contentType: 'text/html', body: '<!DOCTYPE html><title>可能遇到了一点问题</title>' });
        const p = Number(url.searchParams.get('page'));
        const rows = p > 2 ? [] : Array.from({ length: 3 }, (_, i) => ({ product_id: `17${p}00000000000${i}`, product_name: `Dress ${p}-${i}`, avg_price: '$30', total_sale_nd_cnt: `${1000 - p * 10 - i}`, cover_url: `https://cdn.echotik.live/${p}${i}.webp`, seller: { seller_name: 'Shop' } }));
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ code: 0, msg: 'ok', data: rows, meta: { current_page: p, last_page: 2, total: 6, per_page: 3 } }) });
      }
      return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: `<html><head><title>EchoTik 商品</title></head><body><img alt="avatar"><div>Hi, tester</div>
        <table><thead><tr><th>商品</th></tr></thead><tbody><tr class="et-data-table-row"><td><a href="/products/1700000000000001">Dress</a></td></tr></tbody></table>
        <div class="et-pagination-bar"><button class="et-pagination-page">1</button><button class="et-pagination-page">2</button></div>
        <script>document.querySelector('.et-pagination-bar').addEventListener('click', () => { const x = new XMLHttpRequest(); x.open('GET', '/api/v1/data/products?page=2&per_page=3'); x.setRequestHeader('authorization', 'Bearer page-token-123'); x.setRequestHeader('x-region', 'US'); x.setRequestHeader('x-secondary-currency', 'CNY'); x.setRequestHeader('x-7f3a9c', 'sig-123'); x.setRequestHeader('Content-Type', 'application/json'); x.send(); });</script>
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
    assert.equal(replays[0].signed, 'sig-123', '采集请求要带页面自己的签名头 x-7f3a9c');
    assert.match(replays[0].ct, /application\/json/, '采集请求要带页面自己的 Content-Type');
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
