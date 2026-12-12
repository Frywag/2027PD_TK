// 假的 EchoTik 商品详情页 + 假的 Ego Lite 2.0 接口，给 test/echotik-detail.test.mjs 在真 Chromium 里跑 buildDetailScript 用。
// 页面只做采集脚本（工具包 echotik_ui_collect.mjs）会碰到的东西，行为照着真站点的组件写：
//  - 概览卡片：DateSelect 区间按钮（文字 'YYYY/MM/DD - YYYY/MM/DD'）、弹出的日历（两个月并排、上个月/下个月、提交），
//    指标「值在上一行、名称在下一行」，提交后过一会儿数字才换、趋势图再过一会儿才换；
//  - 「日销量趋势」图：Recharts 的结构（.recharts-wrapper / svg.recharts-surface / clipPath rect / .recharts-tooltip-wrapper），
//    柱+线组合图（X 轴 band，每天一格；可改成纯折线按最近的点），mousemove 出提示框，16ms 节流（Recharts 默认），不在事件里同步改 DOM；
//  - 评论表：comment-records_table 容器、滚到可见才加载、Radix Select 的每页条数（pointerdown 打开）、
//    星级表头点一次换一次排序（加载中 aria-busy）、分页按钮；空列表显示「暂无数据」；
//  - 可选：登录/滑块弹窗（打开页面时或第一次划过趋势图时出现）、趋势图缺几天、指标比区间文字晚到。
// Ego 这边：listTaskSpaces / taskSpace / claimTaskSpace / takeOverTaskSpace，任务对象的 tabs/page/adopt/pages/newPage/finish/handOff，
// 页面对象的 evaluate/click/mouse.click/waitForSelector/goto/url —— 底下是 Playwright（选择器里的 :text-is、css= 都是它的）。
// 也能当假的 `ego-browser` 命令跑（node fake-echotik-detail.mjs --scenario <json> nodejs，脚本从 stdin 进），测 Ego 适配层的逐行回传。
// 所有网络请求都在浏览器上下文里拦下，不会出到外网。
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ITEM_MARKER, LOG_MARKER, RESULT_LINE, rangeDays } from '../../src/providers/echotik-detail.mjs';

export const BASE = 'https://echotik.live';
export const TODAY = '2026-12-01';
// 打开详情页时概览默认显示的区间（近 30 天）
export const DEFAULT_SHOWN_RANGE = { start: '2026-11-02', end: TODAY };

export function loadChromium() {
  try { return createRequire(import.meta.url)('playwright').chromium; } catch { return null; }
}

/** 页面上「销量增长」的显示方式：≥1 万用「万」，两位小数（1.23万），≥1 亿用「亿」。 */
export function salesDisplay(n) {
  if (n >= 1e8) return `${+(n / 1e8).toFixed(2)}亿`;
  if (n >= 1e4) return `${+(n / 1e4).toFixed(2)}万`;
  return n.toLocaleString('en-US');
}

const REVIEW_TEXTS = [
  'Runs small, way too tight in the bust',
  'Fabric is thin and see-through when wet',
  'Color is different from the picture',
  'Love it, fits perfectly and very flattering',
  'Straps broke after one wear, poor stitching',
  '尺码偏小，胸部太紧',
  'Cute but the padding keeps moving',
  'Great quality for the price',
];

/** 评论（默认顺序：按时间倒序）。ratings 是每条的星级。 */
export function makeReviews(ratings, { id = '0' } = {}) {
  return ratings.map((rating, i) => ({
    rating,
    text: `${REVIEW_TEXTS[(i + rating) % REVIEW_TEXTS.length]} #${i + 1}`,
    sku: ['Black / S', 'Black / M', 'Floral / L', 'Red / XL'][i % 4],
    time: new Date(Date.UTC(2026, 10, 30) - i * 86400000 * 2).toISOString().slice(0, 10),
    nbh: i % 7 === 3, // 页面上用不换行连字符（U+2011）显示日期
    media: i % 5 === 0 ? [`https://p16-oec-va.ibyteimg.com/fake/${id}-${i}.jpeg`] : i % 11 === 0 ? [`https://v16.tiktokcdn.com/fake/${id}-${i}.mp4`] : [],
  }));
}

/**
 * 一款假商品。opts：
 *  units(date, i)   每日销量（默认 40–94 件，183 天合计约 1.2 万，显示成「1.23万」这种）
 *  nullDates        趋势图上有这一天、但没有日销量（提示框里只有总销量，工具包说的“页面缺值”）
 *  missingDates     趋势图里干脆没有的日期（X 轴少几格，后面的格子跟着挪）
 *  chartScale       'band'（默认：柱+线组合图，每天一格）或 'point'（纯折线，提示框按最近的点）
 *  initialRange     打开页面时概览显示的区间（决定日历先停在哪个月）
 *  reviews          评论数组（makeReviews），默认 80 条、低星占多数
 *  review           { ariaSort, headerButton, cycle, pageSize, page, lazy }
 *  fields           概览字段覆盖（评论数默认是评论条数）
 *  delays           { range, chart, reviewsLoad, sort, page }（毫秒）
 *  staleOverviewMs  区间文字先换、指标数字晚这么久才换
 *  block            { at: 'load' | 'chart-hover', kind: 'captcha' | 'login' }
 */
export function makeProduct(id, opts = {}) {
  const seed = Number(String(id).slice(-4)) || 1;
  const days = rangeDays('2026-01-01', TODAY);
  const unitsFn = opts.units || ((date, i) => 40 + ((i * 37 + seed * 11) % 55));
  const reviews = opts.reviews ?? makeReviews(Array.from({ length: 80 }, (_, i) => (i % 8 === 0 ? 5 : i % 8 === 1 ? 4 : i % 8 === 2 ? 3 : i % 2 ? 1 : 2)), { id });
  return {
    id: String(id),
    title: opts.title || `Fake Floral One Piece Swimsuit ${String(id).slice(-3)}`,
    today: TODAY,
    units: Object.fromEntries(days.map((d, i) => [d, unitsFn(d, i)])),
    nullDates: opts.nullDates || [],
    missingDates: opts.missingDates || [],
    chartScale: opts.chartScale || 'band',
    initialRange: opts.initialRange || DEFAULT_SHOWN_RANGE,
    fields: { 价格区间: '$29.99 - 35.99', 运费: '$0.00', 佣金率: '15%', 商品描述: '12', 主要带货方式: '视频', 预估上架时间: '2025/12/01', 规格: '8', 评论数: reviews.length.toLocaleString('en-US'), ...opts.fields },
    reviews,
    review: { ariaSort: true, headerButton: true, cycle: ['none', 'descending', 'ascending'], pageSize: 10, page: 1, lazy: true, ...opts.review },
    delays: { range: 120, chart: 350, reviewsLoad: 400, sort: 350, page: 250, ...opts.delays },
    staleOverviewMs: opts.staleOverviewMs || 0,
    block: opts.block || null,
  };
}

/** 页面在区间 [start,end] 里应该读出来的每日销量（去掉趋势图上没值、没有的日期）和合计。 */
export function expectedDaily(product, start, end) {
  const rows = rangeDays(start, end).filter((d) => !product.missingDates.includes(d) && !product.nullDates.includes(d)).map((date) => ({ date, units: product.units[date] }));
  return { rows, sum: rows.reduce((a, r) => a + r.units, 0) };
}

/** 页面上评论按星级从低到高排时的首页（50 条）。 */
export function ascendingPage(product, size = 50) {
  return product.reviews.map((r, i) => ({ ...r, i })).sort((a, b) => a.rating - b.rating || a.i - b.i).slice(0, size);
}

// ---------------- 页面里跑的部分（String(fn) 塞进 <script>） ----------------

function fakeEchotikApp(spec) {
  const MONTHS = ['一月', '二月', '三月', '四月', '五月', '六月', '七月', '八月', '九月', '十月', '十一月', '十二月'];
  const DAY = 864e5;
  const parse = (s) => Date.parse(`${s}T00:00:00Z`);
  const iso = (t) => new Date(t).toISOString().slice(0, 10);
  const daysOf = (r) => { const out = []; for (let t = parse(r.start); t <= parse(r.end); t += DAY) out.push(iso(t)); return out; };
  const labelOf = (r) => `${r.start.replaceAll('-', '/')} - ${r.end.replaceAll('-', '/')}`;
  const fmt = (n) => n.toLocaleString('en-US');
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const $ = (s) => document.querySelector(s);
  const later = (ms, fn) => setTimeout(fn, ms);
  const S = {
    range: spec.initialRange, metricsRange: spec.initialRange, chartRange: spec.initialRange,
    picker: null,
    rv: { pageSize: spec.review.pageSize, page: spec.review.page, sortIdx: 0, loaded: false, loading: true, open: false, requested: false },
  };
  window.__fake = { S, spec, hovers: 0, renders: 0 };

  const fields = Object.entries(spec.fields).map(([k, v]) => `<div class="info"><p>${esc(k)}：</p><span>${esc(v)}</span></div>`).join('');
  document.body.innerHTML = `
    <header class="product-head"><h1>${esc(spec.title)}</h1><div class="info-grid">${fields}</div></header>
    <div role="tablist" class="tabs">
      <button role="tab" type="button" aria-selected="true" data-state="active" data-tab="overview">概览</button>
      <button role="tab" type="button" aria-selected="false" data-state="inactive" data-tab="reviews">评论列表</button>
      <button role="tab" type="button" aria-selected="false" data-state="inactive" data-tab="creators">关联达人</button>
    </div>
    <div role="tabpanel" data-state="active" id="panel-overview">
      <div class="EchoCard_container__x7Yq1">
        <div class="EchoCard_header__p2Lm"><span>数据概览</span>
          <div class="DateSelect_container__Ab3c"><div class="DateSelect_content__Zz9k"><button type="button" aria-haspopup="dialog" aria-expanded="false" id="range-btn">${labelOf(S.range)}</button></div></div>
        </div>
        <div class="metrics" id="metrics"></div>
      </div>
      <div class="EchoCard_container__x7Yq1"><div class="recharts-wrapper" id="gmv-chart" style="position:relative;width:900px;height:200px">
        <svg class="recharts-surface" width="900" height="180"><text x="10" y="20">2025-01-01</text></svg>
        <div class="recharts-legend-wrapper"><ul><li><span>销售额趋势</span></li></ul></div>
      </div></div>
      <div class="EchoCard_container__x7Yq1"><div class="recharts-wrapper" id="sales-chart" style="position:relative;width:900px;height:340px"></div></div>
    </div>
    <div role="tabpanel" data-state="inactive" id="panel-reviews" hidden>
      <div class="review-filters" style="height:1100px">星级：全部 · 有图 · 有视频</div>
      <div class="comment-records_table__Qw2e" id="review-table"></div>
    </div>
    <div role="tabpanel" data-state="inactive" id="panel-creators" hidden><p>达人列表</p></div>`;

  // ---------- 登录 / 滑块 ----------
  function showBlock(kind) {
    if ($('#block-dialog')) return;
    const d = document.createElement('div');
    d.id = 'block-dialog';
    d.setAttribute('role', 'dialog');
    d.style.cssText = 'position:fixed;left:35%;top:30%;width:30%;padding:20px;background:#fff;border:1px solid #888;z-index:100';
    d.innerHTML = kind === 'login' ? '<div>请先登录</div><input type="text" placeholder="邮箱"><input type="password" placeholder="密码">'
      : '<div>安全验证</div><div>拖动下方滑块完成拼图</div><div class="slider" style="height:30px;background:#ddd"></div>';
    document.body.append(d);
  }
  if (spec.block?.at === 'load') showBlock(spec.block.kind);

  // ---------- 概览指标 ----------
  function renderMetrics() {
    const days = daysOf(S.metricsRange);
    const sales = days.reduce((a, d) => a + (spec.units[d] || 0), 0);
    const n = days.length;
    $('#metrics').innerHTML = `
      <div class="metric"><div class="v">${salesDisplay(sales)}</div><div class="k">销量增长</div></div>
      <div class="metric"><div class="v">$${salesDisplay(Math.round(sales * 31.5))}</div><div class="sub">较上期 +8.2%</div><div class="k">销售额增长（预估）</div></div>
      <div class="metric"><div class="v">${fmt(Math.round(n * 1.7))}</div><div class="k">新增达人数</div></div>
      <div class="metric"><div class="v">${fmt(n * 3)}</div><div class="k">新增视频数</div></div>
      <div class="metric"><div class="v">${fmt(Math.floor(n / 9))}</div><div class="k">新增直播数</div></div>`;
  }
  renderMetrics();

  // ---------- 日销量趋势图（Recharts 结构） ----------
  const CX = 60, CY = 10, CW = 820, CH = 250;
  let points = [];
  function renderChart() {
    const days = daysOf(S.chartRange).filter((d) => !spec.missingDates.includes(d));
    let cum = 50000 + daysOf({ start: '2026-01-01', end: S.chartRange.start }).reduce((a, d) => a + (spec.units[d] || 0), 0);
    points = days.map((date) => { const units = spec.nullDates.includes(date) ? null : spec.units[date] ?? 0; cum += units ?? 0; return { date, units, total: cum }; });
    const max = Math.max(1, ...points.map((p) => p.units ?? 0));
    // 柱+线的组合图，X 轴是 band：第 k 天占 [CX + CW*k/n, CX + CW*(k+1)/n)，提示框跟着鼠标所在的那一格（spec.chartScale='point' 时是纯折线：按最近的点）
    const px = (k) => (spec.chartScale === 'point' ? CX + (points.length === 1 ? CW / 2 : (CW * k) / (points.length - 1)) : CX + (CW * (k + 0.5)) / points.length);
    const py = (u) => CY + CH - (CH * u) / max;
    const step = Math.max(1, Math.ceil(points.length / 8));
    const ticks = points.filter((_, k) => k % step === 0).map((p) => `<g class="recharts-cartesian-axis-tick"><text x="${px(points.indexOf(p))}" y="${CY + CH + 18}" text-anchor="middle"><tspan>${p.date}</tspan></text></g>`).join('');
    const path = points.map((p, k) => `${k ? 'L' : 'M'}${px(k).toFixed(1)},${py(p.units ?? 0).toFixed(1)}`).join('');
    $('#sales-chart').innerHTML = `
      <svg class="recharts-surface" width="900" height="300" viewBox="0 0 900 300">
        <defs><clipPath id="recharts3-clip"><rect x="${CX}" y="${CY}" height="${CH}" width="${CW}"></rect></clipPath></defs>
        <g class="recharts-cartesian-axis recharts-xAxis">${ticks}</g>
        <g class="recharts-cartesian-axis recharts-yAxis"><text x="40" y="${CY + 8}">${fmt(max)}</text><text x="40" y="${CY + CH}">0</text></g>
        <g class="recharts-line"><path class="recharts-curve recharts-line-curve" fill="none" stroke="#3b82f6" d="${path}"></path></g>
      </svg>
      <div class="recharts-legend-wrapper" style="position:absolute;left:0;top:305px"><ul><li><span>日销量趋势</span></li></ul></div>
      <div class="recharts-tooltip-wrapper" style="visibility:hidden;position:absolute;top:0;left:0;pointer-events:none"></div>`;
    window.__fake.renders += 1;
  }
  renderChart();
  // lodash throttle（leading + trailing），Recharts 默认 1000/60 ms
  function throttle(fn, wait) {
    let last = -Infinity, timer = null, args = null;
    return (...a) => {
      args = a;
      const remaining = wait - (performance.now() - last);
      if (remaining <= 0) { if (timer) { clearTimeout(timer); timer = null; } last = performance.now(); fn(...args); }
      else if (!timer) timer = setTimeout(() => { last = performance.now(); timer = null; fn(...args); }, remaining);
    };
  }
  const onHover = throttle((clientX, clientY) => {
    const wrap = $('#sales-chart');
    const r = wrap.getBoundingClientRect();
    const x = clientX - r.left, y = clientY - r.top;
    const inside = x >= CX && x <= CX + CW && y >= CY && y <= CY + CH && points.length;
    const n = points.length;
    const k = !inside ? -1 : spec.chartScale === 'point' ? (n === 1 ? 0 : Math.round(((x - CX) / CW) * (n - 1))) : Math.min(n - 1, Math.floor(((x - CX) / CW) * n));
    queueMicrotask(() => { // 跟 React 一样不在事件处理里同步改 DOM（采集脚本快读靠 MutationObserver 等它）
      const tip = wrap.querySelector('.recharts-tooltip-wrapper');
      if (!tip) return;
      if (k < 0) { tip.style.visibility = 'hidden'; return; }
      const p = points[k];
      tip.style.visibility = 'visible';
      tip.style.transform = `translate(${Math.round(x + 10)}px, ${Math.round(y + 10)}px)`;
      tip.innerHTML = `<div class="EchoTooltip_card__f3"><p class="label">${p.date}</p>
        <div class="row"><span class="dot"></span><span>总销量</span> <span>${fmt(p.total)}</span></div>
        ${p.units == null ? '' : `<div class="row"><span class="dot"></span><span>日销量</span> <span>${fmt(p.units)}</span></div>`}</div>`; // Recharts 的 filterNull：空值那一行不显示
    });
  }, 1000 / 60);
  $('#sales-chart').addEventListener('mousemove', (e) => {
    window.__fake.hovers += 1;
    if (spec.block?.at === 'chart-hover') showBlock(spec.block.kind);
    onHover(e.clientX, e.clientY);
  });

  // ---------- 日期选择器 ----------
  function panel(vm) {
    const y = Math.floor(vm / 12), m = vm % 12;
    const first = Date.UTC(y, m, 1);
    const lead = (new Date(first).getUTCDay() + 6) % 7; // 周一开头
    const cells = [];
    for (let k = 0; k < 42; k++) {
      const t = first + (k - lead) * DAY, d = iso(t), inMonth = new Date(t).getUTCMonth() === m;
      const picked = S.picker.pick.includes(d);
      cells.push(`<button type="button" class="day${inMonth ? '' : ' text-subtle'}${picked ? ' bg-primary' : ''}" data-date="${d}"${d > spec.today ? ' disabled' : ''}>${new Date(t).getUTCDate()}</button>`);
    }
    return `<div class="w-[268px]"><div class="caption">${MONTHS[m]} ${y}</div><div class="weekdays"><span>一</span><span>二</span><span>三</span><span>四</span><span>五</span><span>六</span><span>日</span></div><div class="days">${cells.join('')}</div></div>`;
  }
  function renderPicker() {
    let dlg = $('#range-dialog');
    if (!S.picker) { dlg?.remove(); $('#range-btn').setAttribute('aria-expanded', 'false'); return; }
    if (!dlg) {
      dlg = document.createElement('div');
      dlg.id = 'range-dialog';
      dlg.setAttribute('role', 'dialog');
      dlg.style.cssText = 'position:fixed;left:40px;top:60px;padding:12px;background:#fff;border:1px solid #ccc;z-index:50';
      document.body.append(dlg);
    }
    dlg.innerHTML = `<div class="nav"><button type="button" aria-label="上个月" data-nav="-1">‹</button><button type="button" aria-label="下个月" data-nav="1">›</button></div>
      <div class="months" style="display:flex;gap:16px">${panel(S.picker.view)}${panel(S.picker.view + 1)}</div>
      <div class="footer"><button type="button" data-cancel="1">取消</button><button type="button" data-submit="1">提交</button></div>`;
    $('#range-btn').setAttribute('aria-expanded', 'true');
  }
  function submitRange() {
    const pick = S.picker.pick;
    S.picker = null;
    renderPicker();
    if (pick.length !== 2) return;
    const next = { start: pick[0], end: pick[1] };
    later(spec.delays.range, () => {
      S.range = next;
      $('#range-btn').textContent = labelOf(next);
      const fresh = () => { S.metricsRange = next; renderMetrics(); };
      if (spec.staleOverviewMs) later(spec.staleOverviewMs, fresh); else fresh();
      later(spec.delays.chart, () => { S.chartRange = next; renderChart(); });
    });
  }

  // ---------- 评论表 ----------
  const cycle = spec.review.cycle;
  function sorted() {
    const dir = cycle[S.rv.sortIdx];
    const list = spec.reviews.map((r, i) => ({ ...r, i }));
    if (dir === 'ascending') list.sort((a, b) => a.rating - b.rating || a.i - b.i);
    else if (dir === 'descending') list.sort((a, b) => b.rating - a.rating || a.i - b.i);
    return list;
  }
  const row = (r) => `<tr class="et-data-table-row"><td><div class="flex"><div class="commentText__Hx1q">${esc(r.text)}</div>${(r.media || []).map((m) => (m.endsWith('.mp4') ? `<video src="${m}" muted></video>` : `<img src="${m}" width="40" height="40" alt="">`)).join('')}</div></td><td>${r.rating}</td><td>${esc(r.sku || '')}</td><td>${r.nbh ? r.time.replaceAll('-', '‑') : r.time}</td></tr>`;
  function renderTable() {
    const rv = S.rv;
    const total = spec.reviews.length;
    const pages = Math.max(1, Math.ceil(total / rv.pageSize));
    const rows = rv.loaded ? sorted().slice((rv.page - 1) * rv.pageSize, rv.page * rv.pageSize) : [];
    const sort = spec.review.ariaSort ? ` aria-sort="${cycle[rv.sortIdx]}"` : '';
    const star = spec.review.headerButton ? `<th${sort}><button type="button" class="sort-btn">星级<svg width="8" height="12"></svg></button></th>` : `<th${sort} class="sortable">星级</th>`;
    const body = !rv.loaded ? '' : rows.length ? rows.map(row).join('') : '<tr><td colspan="4"><div class="et-empty">暂无数据</div></td></tr>';
    const nums = Array.from({ length: Math.min(pages, 6) }, (_, k) => k + 1);
    if (!nums.includes(rv.page)) nums.push(rv.page);
    const pager = total ? `<div class="et-data-table-pagination"><span>共 ${total} 条</span>
      <button type="button" role="combobox" aria-expanded="${rv.open}" aria-haspopup="listbox" class="page-size"><span>${rv.pageSize}</span><svg width="8" height="8"></svg></button>
      <button type="button" aria-label="Previous page"${rv.page === 1 ? ' disabled' : ''}>‹</button>
      ${nums.map((k) => `<button type="button" class="et-pagination-page"${k === rv.page ? ' aria-current="page"' : ''}>${k}</button>`).join('')}
      <button type="button" aria-label="Next page"${rv.page >= pages ? ' disabled' : ''}>›</button></div>` : '';
    $('#review-table').innerHTML = `<div class="et-data-table"${rv.loading ? ' aria-busy="true"' : ''}>${rv.loading ? '<div role="progressbar" class="spinner"></div>' : ''}
      <table><thead><tr><th>评论内容</th>${star}<th>规格</th><th>评论时间</th></tr></thead><tbody>${body}</tbody></table>${pager}</div>`;
  }
  function reload(ms) {
    S.rv.loading = true;
    renderTable();
    later(ms, () => { S.rv.loading = false; S.rv.loaded = true; renderTable(); });
  }
  function requestReviews() {
    if (S.rv.requested) return;
    S.rv.requested = true;
    reload(spec.delays.reviewsLoad);
  }
  renderTable();
  // 评论表滚进视口才去取数据（工具包要先滚到表格底部、再等 3 秒）
  const io = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting) && !$('#panel-reviews').hidden) requestReviews(); });
  io.observe($('#review-table'));
  function listbox() {
    $('#size-list')?.remove();
    if (!S.rv.open) return;
    const r = $('#review-table [role=combobox]').getBoundingClientRect();
    const box = document.createElement('div');
    box.id = 'size-list';
    box.setAttribute('role', 'listbox');
    box.style.cssText = `position:fixed;left:${r.left}px;top:${Math.min(r.bottom + 4, innerHeight - 120)}px;background:#fff;border:1px solid #ccc;z-index:60`;
    box.innerHTML = [10, 20, 50].map((n) => `<div role="option" aria-selected="${n === S.rv.pageSize}" data-size="${n}" style="padding:6px 12px">${n}</div>`).join('');
    document.body.append(box);
  }

  // ---------- 事件 ----------
  function selectTab(name) {
    for (const b of document.querySelectorAll('[role=tab]')) {
      const on = b.dataset.tab === name;
      b.setAttribute('aria-selected', String(on));
      b.dataset.state = on ? 'active' : 'inactive';
    }
    for (const p of document.querySelectorAll('[role=tabpanel]')) {
      const on = p.id === `panel-${name}`;
      p.hidden = !on;
      p.dataset.state = on ? 'active' : 'inactive';
    }
    if (name === 'reviews' && !spec.review.lazy) requestReviews();
  }
  // Radix Tabs 在 mousedown 时切换；Radix Select 在 pointerdown 时打开
  document.addEventListener('mousedown', (e) => {
    const tab = e.target.closest('[role=tab]');
    if (tab && e.button === 0) selectTab(tab.dataset.tab);
  });
  document.addEventListener('pointerdown', (e) => {
    const cb = e.target.closest('#review-table [role=combobox]');
    if (cb && e.button === 0) { S.rv.open = !S.rv.open; cb.setAttribute('aria-expanded', String(S.rv.open)); listbox(); }
  });
  document.addEventListener('click', (e) => {
    const t = e.target;
    const option = t.closest('[role=option][data-size]');
    if (option) {
      S.rv.open = false; listbox();
      S.rv.pageSize = Number(option.dataset.size); S.rv.page = 1;
      reload(spec.delays.page);
      return;
    }
    const b = t.closest('button, th.sortable');
    if (!b) return;
    if (b.id === 'range-btn') {
      const [y, m] = S.range.start.split('-').map(Number);
      S.picker = { view: y * 12 + m - 1, pick: [] };
      renderPicker();
    } else if (b.dataset.nav) { S.picker.view += Number(b.dataset.nav); renderPicker(); }
    else if (b.dataset.date) {
      const pick = S.picker.pick;
      S.picker.pick = pick.length === 1 && b.dataset.date >= pick[0] ? [pick[0], b.dataset.date] : [b.dataset.date];
      renderPicker();
    } else if (b.dataset.submit) submitRange();
    else if (b.dataset.cancel) { S.picker = null; renderPicker(); }
    else if (b.closest('#review-table thead') && (b.classList.contains('sort-btn') || b.classList.contains('sortable'))) {
      if (S.rv.loading) return;
      S.rv.sortIdx = (S.rv.sortIdx + 1) % cycle.length; S.rv.page = 1;
      reload(spec.delays.sort);
    } else if (b.classList.contains('et-pagination-page')) {
      const k = Number(b.textContent);
      if (k !== S.rv.page) { S.rv.page = k; reload(spec.delays.page); }
    } else if (b.getAttribute('aria-label') === 'Next page' || b.getAttribute('aria-label') === 'Previous page') {
      S.rv.page += b.getAttribute('aria-label') === 'Next page' ? 1 : -1;
      reload(spec.delays.page);
    }
  });
}

const PAGE_CSS = `body{margin:0;font:14px/1.5 -apple-system,"PingFang SC",sans-serif;color:#222}
.product-head{padding:16px 24px}.info-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:4px}.info p{display:inline;margin:0}
.tabs{display:flex;gap:8px;padding:0 24px}.tabs button{padding:6px 12px}
[role=tabpanel]{padding:12px 24px}[hidden]{display:none!important}
.metrics{display:flex;gap:24px}.metric{min-width:120px}
.w-\\[268px\\]{width:268px}.days{display:grid;grid-template-columns:repeat(7,36px);gap:2px}.days button{height:30px}.text-subtle{color:#aaa}.bg-primary{background:#3b82f6;color:#fff}
.weekdays{display:grid;grid-template-columns:repeat(7,36px)}
table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #eee;padding:4px 8px;text-align:left}
.et-data-table-pagination{display:flex;gap:6px;align-items:center;padding:8px 0}`;

/** 详情页 HTML（每次打开都按当前的 spec 生成，测试里改 spec 下次打开就生效）。 */
export function detailHtml(product) {
  const spec = JSON.stringify(product).replace(/</g, '\\u003c');
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${product.title} - EchoTik</title><style>${PAGE_CSS}</style></head><body>
<script>const salesDisplay = ${String(salesDisplay)};
(${String(fakeEchotikApp)})(${spec});</script></body></html>`;
}

const LIST_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>商品库 - EchoTik</title></head><body>
<h2>商品库</h2><table><tbody><tr class="et-data-table-row"><td>商品列表</td></tr></tbody></table></body></html>`;
const PNG_1x1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

async function serve(route, catalog) {
  const url = new URL(route.request().url());
  if (url.origin === BASE) {
    const m = /^\/products\/(\d+)$/.exec(url.pathname);
    if (m && catalog.has(m[1])) return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: detailHtml(catalog.get(m[1])) });
    if (url.pathname === '/products') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: LIST_HTML });
    return route.fulfill({ status: 404, contentType: 'text/html; charset=utf-8', body: '<!doctype html><title>404</title><h2>页面不存在</h2>' });
  }
  if (/\.(png|jpe?g|webp|gif)$/i.test(url.pathname)) return route.fulfill({ status: 200, contentType: 'image/png', body: PNG_1x1 });
  return route.fulfill({ status: 404, contentType: 'text/plain', body: '' }); // 其它一律不出网
}

// ---------------- 假的 Ego Lite 2.0 ----------------

const ENTRY = Symbol('tab');

/**
 * spaces: [{ id, name, ownership: 'agent'|'user'|'agentDelegatedToUser', profileId, tabs: [{ label?, url, active }] }]
 * onAction(event, ego)：每个页面/任务动作执行之前调用（可以在这里改归属、写停止标记、弹验证框）。
 * 返回 { globals（给脚本的全局函数）, events（动作记录）, space(id), setOwnership(id, o), page(id, label) → Playwright Page, close() }。
 */
export async function createFakeEgo(browser, { products = [], spaces = [], viewport = { width: 1280, height: 900 }, clickTimeoutMs = 5000, onAction = null } = {}) {
  const catalog = new Map(products.map((p) => [p.id, p]));
  const all = new Map();
  const events = [];
  let nextId = 100;
  let ego;
  const record = (e) => { events.push({ t: Date.now(), ...e }); };
  const find = (ref) => [...all.values()].find((s) => (typeof ref === 'number' ? s.id === ref : s.name === ref || s.id === Number(ref)));

  async function makeSpace({ id = nextId++, name = `space-${id}`, ownership = 'agent', profileId = '', tabs = [{ label: 'p1', url: `${BASE}/products`, active: true }] } = {}) {
    const context = await browser.newContext({ viewport });
    await context.route('**/*', (route) => serve(route, catalog));
    const space = { id, name, ownership, profileId, context, tabs: [], active: null, finished: null, handOffs: 0, claims: 0 };
    for (const t of tabs) {
      const pw = await context.newPage();
      if (t.url && t.url !== 'about:blank') await pw.goto(t.url);
      const tab = { label: t.label ?? null, pw, wrapped: null };
      space.tabs.push(tab);
      if (t.active || !space.active) space.active = tab;
    }
    all.set(id, space);
    return space;
  }

  function wrap(space, tab) {
    if (tab.wrapped) return tab.wrapped;
    const pw = tab.pw;
    const act = async (e, fn) => {
      const event = { space: space.id, tab: tab.label, ...e };
      record(event);
      if (onAction) await onAction(event, ego);
      return fn();
    };
    tab.wrapped = {
      get label() { return tab.label; },
      url: () => pw.url(),
      evaluate: (fn, arg) => act({ type: 'evaluate' }, () => pw.evaluate(fn, arg)),
      click: (selector, { label, ...options } = {}) => act({ type: 'click', selector, label }, () => pw.click(selector, { timeout: clickTimeoutMs, ...options })),
      mouse: { click: (x, y, { label, ...options } = {}) => act({ type: 'mouse.click', x, y, label }, () => pw.mouse.click(x, y, options)) },
      waitForSelector: (selector, options) => act({ type: 'waitForSelector', selector }, () => pw.waitForSelector(selector, options)),
      goto: (url, options) => act({ type: 'goto', url }, () => pw.goto(url, options)),
    };
    return tab.wrapped;
  }

  function taskFor(space) {
    const labelNext = () => `p${space.tabs.filter((t) => t.label).length + 1}`;
    return {
      id: space.id,
      name: space.name,
      async tabs() {
        record({ type: 'tabs', space: space.id });
        return space.tabs.filter((t) => !t.pw.isClosed()).map((t) => ({ label: t.label ?? undefined, url: t.pw.url(), active: t === space.active, page: t.label ? undefined : { [ENTRY]: t } }));
      },
      async page(label) {
        record({ type: 'page', space: space.id, label });
        const tab = space.tabs.find((t) => t.label === label);
        if (!tab) throw new Error(`page label not found: ${label}`);
        return wrap(space, tab);
      },
      async adopt(handle) {
        record({ type: 'adopt', space: space.id });
        const tab = handle?.[ENTRY];
        if (!tab) throw new Error('adopt() needs a page from tabs()');
        if (!tab.label) tab.label = labelNext();
        return wrap(space, tab);
      },
      async pages() { return space.tabs.filter((t) => t.label).map((t) => wrap(space, t)); },
      async newPage() {
        record({ type: 'newPage', space: space.id });
        const tab = { label: labelNext(), pw: await space.context.newPage(), wrapped: null };
        space.tabs.push(tab);
        space.active = tab;
        return wrap(space, tab);
      },
      async finish(options) { record({ type: 'finish', space: space.id, keep: options?.keep }); space.finished = options ?? {}; space.ownership = 'user'; },
      async handOff() { record({ type: 'handOff', space: space.id }); space.handOffs += 1; space.ownership = 'agentDelegatedToUser'; },
      async waitForControl() { while (space.ownership !== 'agent') await new Promise((r) => setTimeout(r, 50)); },
    };
  }

  const globals = {
    async listTaskSpaces() {
      record({ type: 'listTaskSpaces' });
      return [...all.values()].map((s) => ({ id: s.id, name: s.name, ownership: s.ownership, profileId: s.profileId, recentTabTitles: [] }));
    },
    async taskSpace(ref, options = {}) {
      record({ type: 'taskSpace', ref, options });
      let space = find(ref);
      if (!space) {
        if (typeof ref !== 'string') throw new Error(`task space ${ref} not found`);
        space = await makeSpace({ name: ref, profileId: options?.profileId || '', tabs: [{ label: 'p1', url: 'about:blank', active: true }] });
      }
      // 人在用的窗口不能直接拿（要 claim / takeOver）
      if (space.ownership !== 'agent') throw new Error(`task space ${space.id} is controlled by the user (${space.ownership})`);
      return taskFor(space);
    },
    async claimTaskSpace(id) {
      record({ type: 'claimTaskSpace', id });
      const space = find(id);
      if (!space) throw new Error(`task space ${id} not found`);
      space.claims += 1;
      space.ownership = 'agent';
      return taskFor(space);
    },
    async takeOverTaskSpace(id) {
      record({ type: 'takeOverTaskSpace', id });
      const space = find(id);
      if (!space) throw new Error(`task space ${id} not found`);
      space.claims += 1;
      space.ownership = 'agent';
      return taskFor(space);
    },
  };

  for (const s of spaces) await makeSpace(s);
  ego = {
    globals, events, catalog,
    space: (ref) => find(ref),
    setOwnership(ref, ownership) { find(ref).ownership = ownership; },
    page: (ref, label) => find(ref)?.tabs.find((t) => t.label === label)?.pw,
    /** 不算页面读数的动作（evaluate 太多），按顺序。 */
    actions: () => events.filter((e) => e.type !== 'evaluate'),
    async close() { for (const s of all.values()) await s.context.close().catch(() => {}); },
  };
  return ego;
}

// ---------------- 像 `ego-browser nodejs` 那样跑脚本 ----------------

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

export function parseLines(lines, error = null) {
  const json = (marker) => lines.filter((l) => l.startsWith(marker)).map((l) => JSON.parse(l.slice(marker.length)));
  return { error, lines, items: json(ITEM_MARKER), logs: json(LOG_MARKER), result: json(RESULT_LINE).at(-1) ?? null };
}

/** 脚本编译成 async 函数，Ego 的全局函数 + console / cliLog（逐行收下来，onLine 当场回调）。 */
export async function runEgoScript(script, globals, { onLine = null } = {}) {
  const lines = [];
  const out = (...args) => { const line = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '); lines.push(line); if (onLine) onLine(line); };
  const scope = { ...globals, console: { log: out, info: out, warn: out, error: out }, cliLog: out };
  let error = null;
  try { await new AsyncFunction(...Object.keys(scope), script)(...Object.values(scope)); } catch (e) { error = e; }
  return parseLines(lines, error);
}

// ---------------- 当假的 ego-browser 命令 ----------------
// scenario JSON：{ products: [{ id, ...makeProduct 的 opts（不能有函数） }], spaces: [...], eventsFile? }

async function cli() {
  const at = process.argv.indexOf('--scenario');
  const scenario = JSON.parse(readFileSync(process.argv[at + 1], 'utf8'));
  let script = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) script += chunk;
  if (!script.startsWith('const ECHOTIK_DETAIL_CONFIG')) {
    // 主机状态检查之类的别的动作：回一个 2.0 接口都在的状态
    const task = Object.fromEntries(['tabs', 'page', 'adopt', 'pages', 'newPage', 'finish', 'handOff', 'waitForControl'].map((n) => [n, true]));
    process.stdout.write(`${RESULT_LINE}${JSON.stringify({ ok: true, action: 'status', legacy: false, v2: { taskSpace: true, listTaskSpaces: true, claimTaskSpace: true, takeOverTaskSpace: true, task } })}\n`);
    return;
  }
  const browser = await loadChromium().launch();
  try {
    const ego = await createFakeEgo(browser, { products: (scenario.products || []).map((p) => makeProduct(p.id, p)), spaces: scenario.spaces || [] });
    const out = await runEgoScript(script, ego.globals, { onLine: (line) => process.stdout.write(`${line}\n`) });
    if (scenario.eventsFile) writeFileSync(scenario.eventsFile, JSON.stringify(ego.actions()));
    await ego.close();
    if (out.error) { process.stderr.write(`${String(out.error?.message || out.error)}\n`); process.exitCode = 1; }
  } finally {
    await browser.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await cli();
