import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildActionScript, collectRankingPage } from '../src/providers/ego-adapter.mjs';

function makeMockRankingPage({ initialStatus = 200, initialCode = 0, perPageSwitch = true } = {}) {
  const queue = [];
  const bodies = new Map();
  let reqSeq = 1;
  let disabled = false;
  let curSize = 10;
  let curPage = 1;

  const pushProducts = (pageNum, perPage, status = 200, code = 0, msg = '') => {
    const id = `r_${reqSeq++}`;
    const rows = status === 200 && code === 0
      ? Array.from({ length: Math.min(2, perPage) }, (_, i) => ({
          product_id: `17320000000000${pageNum}${i}`,
          product_name: `Floral Midi Dress P${pageNum}-${i}`,
          avg_price: 29.99,
          total_sale_nd_cnt: 500 - pageNum * 10 - i,
          total_sale_30d_cnt: 200 - pageNum * 5 - i,
          seller: { seller_name: `Shop ${pageNum}` },
          cover_url: `https://cdn.echotik.live/${pageNum}_${i}.webp`,
        }))
      : [];
    const payload = { code, msg, data: rows, meta: { current_page: pageNum, per_page: perPage, last_page: 3 } };
    bodies.set(id, { body: JSON.stringify(payload), base64Encoded: false });
    queue.push({ method: 'Network.responseReceived', params: { requestId: id, response: { url: `https://echotik.live/api/v1/data/products?page=${pageNum}&per_page=${perPage}`, status } } });
    queue.push({ method: 'Network.loadingFinished', params: { requestId: id } });
  };

  let lastGoto = '';
  return {
    get disabled() { return disabled; },
    get lastGoto() { return lastGoto; },
    async cdp(method, params) {
      if (method === 'Network.enable') return {};
      if (method === 'Network.disable') { disabled = true; return {}; }
      if (method === 'Network.getResponseBody') return bodies.get(params.requestId);
      return {};
    },
    async goto(url) {
      lastGoto = String(url || '');
      pushProducts(1, curSize, initialStatus, initialCode, initialCode === 10008 ? '访问频次异常' : '');
    },
    async waitForFunction() { return true; },
    async events() {
      const out = queue.splice(0, queue.length);
      return out;
    },
    async evaluate(fn, arg) {
      const src = String(fn);
      // 1) gate check
      if (src.includes('loggedIn')) return { captcha: false, quota: false, rate: false, login: false, loggedIn: true };
      // 2) size switcher
      if (src.includes('et-pagination-size-trigger')) {
        if (!perPageSwitch) return { ok: false, reason: 'no-trigger' };
        curSize = Number(arg) || 50;
        curPage = 1;
        pushProducts(1, curSize, 200, 0);
        return { ok: true, clicked: String(curSize) };
      }
      // 3) pagination click
      if (src.includes('et-pagination-page')) {
        const tp = Number(arg) || 1;
        curPage = tp;
        pushProducts(tp, curSize, 200, 0);
        return { kind: 'exact', curPage };
      }
      return null;
    },
  };
}

test('buildActionScript(echotik-ranking) uses UI+CDP listener without hardcoded x-7f3a9c header', () => {
  const script = buildActionScript('echotik-ranking', { taskSpace: 'tkf-echotik', startPage: 1, pages: 4, paceMs: 3000, query: { perPage: 50 } });
  assert.match(script, /collectRankingPage/);
  assert.ok(!script.includes('x-7f3a9c'), 'should not depend on x-7f3a9c header');
  assert.ok(!script.includes('ensureHeaders'), 'should not depend on header hook');
});

test('collectRankingPage switches to 50/page, reads CDP responses without header hooks, and disables Network on exit', async () => {
  const page = makeMockRankingPage();
  const out = await collectRankingPage(page, { startPage: 1, pages: 2, paceMs: 500, query: { perPage: 50, categoryIds: ['601152', '842504'], keyword: '连衣裙' } });
  assert.match(page.lastGoto, /product_categories=601152/);
  assert.match(page.lastGoto, /product_categories=842504/);
  assert.match(page.lastGoto, /keyword=%E8%BF%9E%E8%A1%A3%E8%A3%99/);
  assert.equal(out.ok, true);
  assert.equal(out.mode, 'ui-cdp');
  assert.equal(out.headers.has, true);
  assert.equal(out.sizeSwitched.ok, true);
  assert.equal(out.pages.length, 2);
  assert.equal(out.pages[0].page, 1);
  assert.equal(out.pages[1].page, 2);
  assert.equal(out.pages[0].rows[0].pid, '1732000000000010');
  assert.equal(page.disabled, true);
});

test('collectRankingPage surfaces rate-limit (10008) and login-required (401) cleanly', async () => {
  await assert.rejects(
    () => collectRankingPage(makeMockRankingPage({ initialStatus: 200, initialCode: 10008 }), { startPage: 1, pages: 1, paceMs: 500 }),
    /ECHOTIK_RATE_LIMITED/,
  );
  await assert.rejects(
    () => collectRankingPage(makeMockRankingPage({ initialStatus: 401, initialCode: 401 }), { startPage: 1, pages: 1, paceMs: 500 }),
    /ECHOTIK_LOGIN_REQUIRED/,
  );
});
