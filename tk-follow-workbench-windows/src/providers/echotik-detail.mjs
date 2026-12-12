// Echotik 商品详情页 UI 采集（步骤 2 的第二段：区间概览、每日销量、低星优先的评论首页）。
// 页面逻辑照搬用户团队的「EchoTik 网页采集工具包」（echotik_ui_collect.mjs，2026-12-02）：只用页面上看得见的东西——
// 概览的日历区间、「日销量趋势」图逐日的提示框、评论表每页 50 条按星级从低到高——选择器、等待、核验规则和报错原文都没改。
// 跟工具包不同的地方只有这些（都是接进工作台必须改的）：
//  - 日期区间是参数（工具包写死 2026-03-01 至 2026-08-30）；趋势图“已刷新”的判断改成“图里没有区间外的日期，且跟改区间之前不一样”，
//    概览要等「销量增长」跟改区间之前不一样（或 5 秒没变）才收——区间可调以后旧图、旧数字也可能“看着对”，见 setRange 上面的说明；
//  - 目标商品和每款已经完整的数据集由服务端给，Ego 里不开数据库：每采完一款打印一行 __EGO_ITEM__ + JSON，服务端当场一个事务落库；
//  - 停止标记文件由服务端写（取消任务时）；任务空间按编号（工具包的 --space）或按名称（工作台每个人自己的采集窗口）；
//  - 只有人点了开始/继续的那一批才收回窗口（claim / takeOver），之后的批次发现人在用就停下，不抢；
//  - 出错时交还窗口（handOff），报错前面带上错误码，服务端据此停下等人。
// 纯函数（rangeDays、matchesSales、isReviewHomepage、lowStarEvidence……）在 Node 里可以直接测；
// 送进页面执行的回调都写成真函数，Chromium 假页面可以跑同一份代码。验证情况见 docs/真机核对清单.md。

export const DETAIL_DATASETS = ['detail_overview', 'daily_sales', 'reviews'];
export const ITEM_MARKER = '__EGO_ITEM__';
export const LOG_MARKER = '__EGO_LOG__';
export const RESULT_LINE = '__EGO_RESULT__';
// 工具包核验过的区间（含首尾 183 天）
export const DEFAULT_DETAIL_RANGE = { start: '2026-03-01', end: '2026-08-30' };
export const DEFAULT_MAX_DAYS = 183;
export const REVIEW_PAGE_SIZE = 50;

/** 区间内的每一天（含首尾），'YYYY-MM-DD'。格式不对返回 []。 */
export function rangeDays(start, end) {
  const iso = /^\d{4}-\d{2}-\d{2}$/;
  if (!iso.test(String(start)) || !iso.test(String(end)) || start > end) return [];
  const [y, m, d] = String(start).split('-').map(Number);
  const out = [];
  for (let i = 0; i < 4000; i++) {
    const day = new Date(Date.UTC(y, m - 1, d + i)).toISOString().slice(0, 10);
    if (day > end) break;
    out.push(day);
  }
  return out;
}

/** 概览日期选择器上显示的文字：'2026/03/01 - 2026/08/30'。 */
export function rangeLabel(start, end) {
  return `${String(start).replaceAll('-', '/')} - ${String(end).replaceAll('-', '/')}`;
}

/** 检查日期区间；不对就抛中文说明。默认最长 183 天（工具包核验过的跨度）。 */
export function validateRange(start, end, { maxDays = DEFAULT_MAX_DAYS } = {}) {
  const real = (s) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s || ''))) return false;
    const t = new Date(`${s}T00:00:00Z`);
    return Number.isFinite(t.getTime()) && t.toISOString().slice(0, 10) === s;
  };
  if (!real(start) || !real(end)) throw new Error('日期要写成 YYYY-MM-DD，例如 2026-03-01');
  if (start > end) throw new Error(`开始日期 ${start} 晚于结束日期 ${end}`);
  const days = rangeDays(start, end).length;
  if (days > maxDays) throw new Error(`区间 ${days} 天，超过 ${maxDays} 天。工具包只核验过 183 天的日历和趋势图（2026-03-01 至 2026-08-30），更长的区间请分段采`);
  return { start, end, days, label: rangeLabel(start, end) };
}

// ---------- 以下几段照抄工具包（echotik_ui_collect.mjs），不要改口径 ----------

export function metricInteger(s) {
  if (s == null) return null;
  const v = Number(s.replaceAll(',', ''));
  return Number.isSafeInteger(v) ? v : null;
}

/** 概览销量（页面显示，可能带「万／亿」）和逐日合计是否对得上：带单位时按显示精度比较。 */
export function matchesSales(display, actual) {
  const m = /^([\d,]+)(?:\.(\d+))?\s*([万亿])?$/.exec(display ?? '');
  if (!m) return false;
  const multiplier = m[3] === '亿' ? 1e8 : m[3] === '万' ? 1e4 : 1;
  const value = Number(`${m[1].replaceAll(',', '')}${m[2] ? '.' + m[2] : ''}`) * multiplier;
  return Math.abs(actual - value) <= (multiplier === 1 ? 0 : multiplier / (2 * 10 ** (m[2]?.length ?? 0))) + 1e-7;
}

export function isReviewHomepage(page) {
  return page && !page.loading && page.pageNo === 1 && page.pageSize === 50 &&
    (page.rows.length === 50 || (page.last && page.rows.length > 0 && page.rows.length < 50)) &&
    page.rows.every(r => Number.isInteger(r.rating) && r.rating >= 1 && r.rating <= 5 && /^\d{4}-\d\d-\d\d/.test(r.time));
}

export function lowStarEvidence(before, after) {
  if (!isReviewHomepage(after) || after.sort === 'descending' ||
      after.rows.some((r, i) => i && r.rating < after.rows[i - 1].rating)) return null;
  if (after.sort === 'ascending') return 'header_ascending';
  if (after.rows[0].rating === after.rows.at(-1).rating) return null;
  return after.rows.some((row, i) => row.rating < before.rows[i]?.rating) ? 'visible_rows_changed' : null;
}

/**
 * 一款的采集结果 → 三个数据集各自的覆盖记录（工具包 save() 的规则）：
 * 概览读到就 complete；每日销量要读满区间每一天、且合计与概览销量对得上（matchesSales）才 complete，否则 partial 并写明差多少；
 * 评论首页有排序证据才会返回（complete），读失败是 partial。没读到也没报错的数据集不出现（保持原状）。
 * 落库时已经 complete 的记录不会被改回 partial（repo.saveDetailItem）。
 */
export function itemCoverage(item = {}, { days } = {}) {
  const n = Array.isArray(days) ? days.length : Number(days) || 0;
  const issues = item.issues || {};
  const out = {};
  if (item.overview) out.detail_overview = { status: 'complete', expected: 1, collected: 1, error: null };
  else if (issues.overview) out.detail_overview = { status: 'partial', expected: 1, collected: 0, error: String(issues.overview) };
  if (Array.isArray(item.daily)) {
    const sum = item.daily.reduce((acc, row) => acc + row.units, 0);
    const complete = item.daily.length === n && matchesSales(item.overview?.sales, sum);
    out.daily_sales = { status: complete ? 'complete' : 'partial', expected: n, collected: item.daily.length, sum, error: complete ? null : `图表记录 ${item.daily.length}/${n} 天，合计 ${sum}；概览销量 ${item.overview?.sales ?? '未确认'}` };
  } else if (issues.daily) out.daily_sales = { status: 'partial', expected: n, collected: 0, error: String(issues.daily) };
  if (item.reviews) out.reviews = { status: 'complete', expected: REVIEW_PAGE_SIZE, collected: (item.reviews.rows || []).length, error: null, sortEvidence: item.reviews.sortEvidence || null };
  else if (issues.reviews) out.reviews = { status: 'partial', expected: REVIEW_PAGE_SIZE, collected: 0, error: String(issues.reviews) };
  return out;
}

// ---------- 错误码：决定任务是停下等人还是失败 ----------

/**
 * 详情采集脚本的报错 → 错误码。已经带码的原样返回；其余按工具包 browserStopped() 的关键词归类，
 * 剩下的（日历、趋势图、评论表、连续 3 款没采到……）都算页面结构对不上：ECHOTIK_PAGE_CHANGED。
 */
export function detailErrorCode(message) {
  const s = String(message || '');
  const known = s.match(/\b(ECHOTIK_LOGIN_REQUIRED|ECHOTIK_CAPTCHA|ECHOTIK_QUOTA|ECHOTIK_RATE_LIMITED|USER_CONTROL|EGO_API_UNSUPPORTED|EGO_SPACE_NOT_FOUND|EGO_PROFILE_MISMATCH|EGO_PROFILE_UNSUPPORTED|ECHOTIK_PAGE_CHANGED)\b/);
  if (known) return known[1];
  if (/ownership|user has control|control is not available|hand.?off|inactive|unassigned|session closed|task space/i.test(s)) return 'USER_CONTROL';
  if (/captcha|challenge|verify|verification|验证|滑块|access denied/i.test(s)) return 'ECHOTIK_CAPTCHA';
  if (/login|signin|登录/i.test(s)) return 'ECHOTIK_LOGIN_REQUIRED';
  if (/quota|次数|限额/i.test(s)) return 'ECHOTIK_QUOTA';
  if (/is not a function|is not defined/.test(s) && /\b(taskSpace|listTaskSpaces|tabs|page|adopt|pages|newPage|finish|handOff|evaluate|mouse|goto|waitForSelector)\b/.test(s)) return 'EGO_API_UNSUPPORTED';
  return 'ECHOTIK_PAGE_CHANGED';
}

// ---------- Ego 里跑的主体 ----------
// 下面这个函数整段用 String(fn) 拼进 `ego-browser nodejs` 的脚本，所以只能引用：参数 CONFIG、Ego 的全局函数
// （listTaskSpaces、taskSpace、claimTaskSpace、takeOverTaskSpace）、上面用 String(fn) 一起送进去的
// isReviewHomepage / lowStarEvidence / detailErrorCode，以及脚本开头定义的 ITEM_MARKER / LOG_MARKER / RESULT_LINE。

export async function echotikDetailMain(CONFIG) {
  const fs = await import('node:fs/promises');
  const { base, start, end, days, stopPath, targets } = CONFIG;
  const rangeLabel = CONFIG.label;
  const spaceId = CONFIG.spaceId ?? null;
  const spaceName = CONFIG.taskSpace || '';
  const profileId = CONFIG.profileId || '';
  const rangePicker = '[class*="DateSelect_content__"] button[aria-haspopup=dialog]';
  const reviewTable = '[class*="comment-records_table__"]';
  const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const echoUrl = new RegExp(`^${escaped}/`);
  const listUrl = new RegExp(`^${escaped}/products(?:[/?]|$)`);
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const log = event => console.log(LOG_MARKER + JSON.stringify({ at: new Date().toISOString(), ...event }));
  const processed = [];
  let attempted = 0, stopped = false, consecutiveFailures = Number(CONFIG.consecutiveFailures) || 0;
  const emitItem = (target, data, extra = {}) => {
    processed.push(target.id);
    console.log(ITEM_MARKER + JSON.stringify({ id: target.id, rank: target.rank, url: target.url, overview: data.overview ?? null, daily: data.daily ?? null, reviews: data.reviews ?? null, issues: data.issues, ms: data.ms, ...extra }));
  };

  // ----- 任务空间：编号（--space）或名称；只有人点了开始/继续才收回窗口 -----
  if (typeof listTaskSpaces !== 'function' || typeof taskSpace !== 'function') throw Error('EGO_API_UNSUPPORTED: taskSpace() / listTaskSpaces() are not available');
  const matches = s => (spaceId != null ? s.id === spaceId : s.name === spaceName);
  let entry = (await listTaskSpaces()).find(matches);
  if (spaceId != null && !entry) throw Error(`EGO_SPACE_NOT_FOUND: EgoLite task space ${spaceId} is not open`);
  if (spaceId == null && profileId) {
    if (!entry) { await taskSpace(spaceName, { profileId }); entry = (await listTaskSpaces()).find(matches); }
    const actual = entry ? String(entry.profileId ?? entry.profile ?? '') : '';
    if (!entry || actual !== String(profileId)) throw Error(`EGO_PROFILE_MISMATCH（窗口「${spaceName}」在配置「${actual || '未知'}」里，账号绑定的是「${profileId}」）`);
  }
  if (entry && entry.ownership !== 'agent' && !CONFIG.allowClaim) {
    throw Error(`USER_CONTROL: the user has control of task space ${entry.id} (${entry.ownership}); stopping without claiming it`);
  }
  const ref = spaceId ?? spaceName;
  let task = !entry ? await taskSpace(spaceName, profileId ? { profileId } : undefined) :
    entry.ownership === 'user' ? await claimTaskSpace(entry.id) :
    entry.ownership === 'agentDelegatedToUser' ? await takeOverTaskSpace(entry.id) : await taskSpace(ref);
  if (!task || typeof task !== 'object') task = await taskSpace(ref);
  if (!task || (typeof task.page !== 'function' && typeof task.adopt !== 'function')) throw Error('EGO_API_UNSUPPORTED: task.page() / task.adopt() are not available');
  const mine = async () => (await listTaskSpaces()).find(s => (task.id != null && s.id === task.id) || matches(s));
  let p;

  async function checkBrowser() {
    const space = await mine();
    if (space?.ownership !== 'agent') throw Error('USER_CONTROL: EgoLite browser control is not available');
    const blocked = await p.evaluate(() => {
      const shown = el => el.getClientRects().length;
      const regions = [...document.querySelectorAll('[role=dialog],dialog,[role=alert]')].filter(shown).map(el => el.innerText);
      const body = document.body?.innerText ?? '';
      if (/\/(captcha|challenge)(\/|\?|$)/i.test(location.href) ||
        regions.some(text => /拖动下方滑块|安全验证|验证码|verify you are human/i.test(text)) ||
        /拖动下方滑块|verify you are human|出现异常访问/i.test(body) ||
        [...document.querySelectorAll('iframe')].some(el => shown(el) && /captcha|challenge/i.test(el.title))) return 'captcha';
      if (/\/(login|signin)(\/|\?|$)/i.test(location.href) || regions.some(text => /请先登录/i.test(text)) ||
        [...document.querySelectorAll('input[type=password]')].some(shown)) return 'login';
      if (/访问量已经达到限制|今日访问次数已用完|次数已用完|daily limit/i.test(body)) return 'quota';
      return null;
    });
    if (blocked === 'captcha') throw Error('ECHOTIK_CAPTCHA: Login or verification required in EgoLite');
    if (blocked === 'login') throw Error('ECHOTIK_LOGIN_REQUIRED: Login or verification required in EgoLite');
    if (blocked === 'quota') throw Error('ECHOTIK_QUOTA: EchoTik usage limit reached');
  }

  async function choosePage() {
    if (typeof task.tabs === 'function') {
      const tabs = await task.tabs();
      const echo = tabs.filter(t => echoUrl.test(t.url));
      const tab = echo.find(t => t.active) ?? echo.find(t => listUrl.test(t.url)) ?? echo[0];
      if (tab) return tab.label ? task.page(tab.label) : await task.adopt(tab.page);
    } else if (typeof task.pages === 'function') {
      const pages = [];
      for (const pg of (await task.pages()) || []) pages.push({ pg, url: String((typeof pg.url === 'function' ? await pg.url() : pg.url) || '') });
      const echo = pages.filter(x => echoUrl.test(x.url));
      const hit = echo.find(x => listUrl.test(x.url)) ?? echo[0];
      if (hit) return hit.pg;
    }
    // 空间里还没有 EchoTik 标签：用空间自带的 p1（没有就新开一个）打开商品库，再要求是登录状态
    let page = null;
    try { page = await task.page('p1'); } catch { page = null; }
    if (!page && typeof task.newPage === 'function') page = await task.newPage();
    if (!page) throw Error('EGO_API_UNSUPPORTED: Open a logged-in EchoTik product list or detail page in the selected EgoLite space');
    await page.goto(`${base}/products`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    return page;
  }

  async function wait(read, accept, what, ms = 10000) {
    const until = Date.now() + ms;
    do {
      const result = await read();
      if (accept(result)) return result;
      await sleep(100);
    } while (Date.now() < until);
    throw Error(`Not confirmed on page: ${what}`);
  }

  async function activate(name) {
    const tab = `button[role=tab]:text-is("${name}")`;
    const selected = `button[role=tab][aria-selected=true]:text-is("${name}")`;
    if (!(await p.evaluate(name => [...document.querySelectorAll('button[role=tab][aria-selected=true]')].some(b => b.textContent.trim() === name), name))) {
      await p.click(tab, { label: `打开商品${name}` });
    }
    await p.waitForSelector(selected, { timeout: 6000 });
  }

  // 改区间之前「日销量趋势」图里的文字（坐标轴日期、刻度）。工具包写死区间，靠“图里不再出现 2026-11-（页面默认显示的近 30 天）”
  // 判断图已经换成所选区间；区间可调以后，所选区间可能包住页面默认的那几天，旧图同样“没有区间外的日期”，
  // 会在旧图上逐日读、缺一大段。所以改了区间时还要等图跟改之前不一样（readChart）。
  let chartBefore = null;
  const chartText = () => p.evaluate(() => [...document.querySelectorAll('.recharts-wrapper')].find(e => e.textContent.includes('日销量趋势'))?.querySelector('svg.recharts-surface')?.textContent ?? null);
  // 同理，改区间之前概览卡片上的「销量增长」。工具包看到区间文字换了、有销量就收；页面要是先换文字、数字晚到，
  // 会把默认区间的数字当成所选区间存成 complete。所以改了区间时销量要跟改之前不一样才收；一直一样（比如两个区间都是 0）等满 5 秒再收。
  let overviewBefore = null;
  const SAME_SALES_MS = 5000;
  const readCard = startLabel => {
    const card = document.querySelector('[class*="DateSelect_container__"]')?.closest('[class*="EchoCard_container"]');
    const lines = card?.innerText.split('\n').map(s => s.trim()).filter(Boolean) ?? [];
    const metric = key => { const i = lines.indexOf(key); return i > 0 ? lines[i - 1] : null; };
    const field = name => [...document.querySelectorAll('p')].find(e => !e.children.length && e.innerText.trim() === `${name}：`)?.nextElementSibling?.innerText ?? null;
    const gmv = lines.indexOf('销售额增长（预估）');
    return {
      date: lines.find(l => l.startsWith(startLabel) && /^\d{4}\/\d{2}\/\d{2}\s*-/.test(l)), sales: metric('销量增长'),
      gmv: gmv > 1 ? lines.slice(gmv - 2, gmv).join('；') : null,
      creators: metric('新增达人数'), videos: metric('新增视频数'), lives: metric('新增直播数'),
      price: field('价格区间'), shipping: field('运费'), commission: field('佣金率'), description: field('商品描述'),
      promotion: field('主要带货方式'), age: field('预估上架时间'), sku: field('规格'),
      reviewCount: field('评论数'), title: document.querySelector('h1')?.innerText,
    };
  };

  async function setRange() {
    const shown = () => p.evaluate(sel => document.querySelector(sel)?.innerText, rangePicker);
    if (await shown() === rangeLabel) return;
    chartBefore = await chartText();
    overviewBefore = await p.evaluate(readCard, rangeLabel.slice(0, 10));
    await p.click(rangePicker, { label: '打开概览日期选择器' });
    const calendars = ['一月','二月','三月','四月','五月','六月','七月','八月','九月','十月','十一月','十二月'];
    async function selectDate(year, month, date) {
      const intended = year * 12 + month;
      for (let i = 0; i < 18; i++) {
        const panels = await p.evaluate(({ label, date }) => {
          const dialog = [...document.querySelectorAll('[role=dialog]')].find(e => e.innerText.includes('提交'));
          const months = [...dialog?.querySelectorAll('div') ?? []].filter(e => e.classList.contains('w-[268px]'));
          const button = [...months.find(e => e.firstElementChild?.innerText === label)?.querySelectorAll('button') ?? []].find(b => !b.disabled && b.innerText === String(date) && !b.className.includes('text-subtle'));
          const r = button?.getBoundingClientRect();
          return { month: months[0]?.firstElementChild?.innerText, xy: r && [r.x + r.width / 2, r.y + r.height / 2] };
        }, { label: `${calendars[month]} ${year}`, date });
        if (panels.xy) {
          await p.mouse.click(...panels.xy, { label: '选择指定日历日期' });
          return;
        }
        const [m, y] = panels.month?.split(' ') ?? [];
        const index = calendars.indexOf(m);
        if (index < 0 || !Number(y)) throw Error('Could not identify calendar month');
        await p.click(`button[aria-label="${Number(y) * 12 + index > intended ? '上个月' : '下个月'}"]`, { label: '切换日历月份' });
      }
      throw Error('Required calendar day is unavailable');
    }
    const [sy, sm, sd] = start.split('-').map(Number);
    const [ey, em, ed] = end.split('-').map(Number);
    await selectDate(sy, sm - 1, sd);
    await selectDate(ey, em - 1, ed);
    await p.click('[role=dialog] button:text-is("提交")', { label: '提交概览日期范围' });
    await wait(shown, x => x === rangeLabel, 'selected date range');
  }

  async function readOverview() {
    chartBefore = null;
    overviewBefore = null;
    await activate('概览');
    await setRange();
    const since = Date.now();
    return wait(() => p.evaluate(readCard, rangeLabel.slice(0, 10)), d => d.date === rangeLabel && d.sales !== null &&
      (!overviewBefore || d.sales !== overviewBefore.sales || Date.now() - since >= SAME_SALES_MS), 'overview metric after date change');
  }

  async function readChart() {
    // 工具包判断“图已经换成所选区间”用的是图里不再出现 2026-11-；这里推广为：图里没有区间外的日期，
    // 而且这一款刚改过区间的话，图要跟改之前不一样（见 chartBefore）
    const chart = () => p.evaluate(({ start, end, before }) => {
      const c = [...document.querySelectorAll('.recharts-wrapper')].find(e => e.textContent.includes('日销量趋势'));
      const s = c?.querySelector('svg.recharts-surface');
      return !!s?.querySelector('clipPath rect') && (before == null || s.textContent !== before) &&
        (s.textContent.match(/\d{4}-\d{2}-\d{2}/g) ?? []).every(d => d >= start && d <= end);
    }, { start, end, before: chartBefore });
    await wait(chart, Boolean, 'chart refreshed for selected range');
    const readChunk = (from, to, fast) => p.evaluate(async ({ from, to, dates, fast }) => {
        const c = [...document.querySelectorAll('.recharts-wrapper')].find(e => e.textContent.includes('日销量趋势'));
        const s = c.querySelector('svg.recharts-surface'), r = s.getBoundingClientRect(), clip = s.querySelector('clipPath rect');
        const x = Number(clip.getAttribute('x')), width = Number(clip.getAttribute('width'));
        const hover = i => s.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: r.left + x + width * (i + .5) / dates.length, clientY: r.top + 120 }));
        const read = () => {
          const tip = c.querySelector('.recharts-tooltip-wrapper');
          const match = tip?.style.visibility === 'visible' && /^(\d{4}-\d{2}-\d{2})\s*总销量.*?日销量\s*([\d,]+)\s*$/s.exec(tip.textContent.trim());
          return match ? { date: match[1], units: Number(match[2].replaceAll(',', '')) } : null;
        };
        const data = [];
        for (let i = from; i < to; i++) {
          let row;
          if (fast) {
            row = await new Promise(resolve => {
              const expected = () => { const current = read(); return current?.date === dates[i] ? current : null; };
              const finish = value => { clearTimeout(timer); observer.disconnect(); resolve(value); };
              const inspect = () => { const current = expected(); if (current) finish(current); };
              const observer = new MutationObserver(inspect);
              observer.observe(c, { subtree: true, childList: true, characterData: true });
              const timer = setTimeout(() => finish(expected()), 45);
              hover(i);
              inspect();
            });
          } else {
            hover(i);
            await new Promise(resolve => setTimeout(resolve, 24));
            row = read();
          }
          if (row) data.push(row);
        }
        return data;
      }, { from, to, dates: days, fast });
    const byDate = new Map();
    const merge = rows => {
      for (const r of rows) if (r.date >= start && r.date <= end) {
        if (byDate.has(r.date) && byDate.get(r.date) !== r.units) throw Error(`Conflicting tooltip for ${r.date}`);
        byDate.set(r.date, r.units);
      }
    };
    for (let from = 0; from < days.length; from += 40) {
      const to = Math.min(from + 40, days.length);
      const seen = await readChunk(from, to, true);
      merge(seen);
      if (seen.length !== to - from) merge(await readChunk(from, to, false));
    }
    return days.flatMap(date => byDate.has(date) ? [{ date, units: byDate.get(date) }] : []);
  }

  async function readReviews(overview) {
    await activate('评论列表');
    await p.evaluate(sel => {
      const panel = document.querySelector(sel) ?? document.querySelector('[role=tabpanel][data-state=active]');
      (panel ?? document.body).scrollIntoView({ block: 'end' });
    }, reviewTable);
    await p.waitForSelector(reviewTable, { timeout: 10000 });
    await p.evaluate(sel => document.querySelector(sel)?.scrollIntoView({ block: 'end' }), reviewTable);
    await sleep(3000);
    const select = `${reviewTable} .et-data-table-pagination [role=combobox]`;
    const read = () => p.evaluate(sel => {
      const t = document.querySelector(sel);
      if (!t) return null;
      const pageSize = Number(t.querySelector('.et-data-table-pagination [role=combobox]')?.innerText);
      const current = t.querySelector('button[aria-current=page]');
      const isFirst = t.querySelector('button[aria-label="Previous page"]')?.disabled === true;
      const pageNo = current ? Number(current.innerText) : isFirst ? 1 : null;
      const last = t.querySelector('button[aria-label="Next page"]')?.disabled === true;
      const headers = [...t.querySelectorAll('thead th')];
      const starHeaders = headers.filter(h => /^(星级|rating)$/i.test(h.innerText.trim()));
      const star = starHeaders.length === 1 ? starHeaders[0] : null;
      const sort = star?.getAttribute('aria-sort') ?? star?.querySelector('[aria-sort]')?.getAttribute('aria-sort') ?? null;
      const loading = !!t.querySelector('[aria-busy=true],[role=progressbar]');
      const rows = [...t.querySelectorAll('tbody tr')].filter(r => r.cells.length === 4).map((r, i) => ({
        position: i + 1,
        text: r.cells[0].querySelector('[class*="commentText__"]')?.textContent.trim() || null,
        rating: Number(r.cells[1].innerText.trim()), sku: r.cells[2].innerText.trim() || null,
        time: r.cells[3].innerText.trim().replace(/[‑–]/g, '-'),
        media: [...r.cells[0].querySelectorAll('img,video')].map(e => e.currentSrc || e.getAttribute('src')).filter(Boolean),
      }));
      const emptyEvidence = /暂无数据|暂无评论|No (?:data|reviews)/i.test(t.innerText) ? t.innerText.match(/暂无数据|暂无评论|No (?:data|reviews)/i)[0] : null;
      return { pageSize, pageNo, last, rows, emptyEvidence, loading, sort, starColumn: star ? headers.indexOf(star) + 1 : null };
    }, reviewTable);
    const first = await wait(read, r => r && !r.loading && (r.rows.length || (r.emptyEvidence && overview?.reviewCount === '0')), 'review table loaded');
    if (!first.rows.length && first.emptyEvidence) return { ...first, sortEvidence: 'confirmed_empty' };
    if (first.pageSize !== 50) {
      await p.waitForSelector(select, { timeout: 10000 });
      const open = () => p.evaluate(sel => document.querySelector(sel)?.getAttribute('aria-expanded') === 'true', select);
      for (let i = 0; i < 3 && !(await open()); i++) {
        await p.click(select, { force: true, label: '打开评论每页条数' });
        await sleep(180);
      }
      if (!(await open())) {
        const xy = await p.evaluate(sel => { const r = document.querySelector(sel).getBoundingClientRect(); return [r.x+r.width/2,r.y+r.height/2]; }, select);
        await p.mouse.click(...xy, { label: '打开评论每页条数' });
      }
      await wait(() => p.evaluate(() => [...document.querySelectorAll('[role=listbox] [role=option]')].some(e => e.innerText.trim() === '50')), Boolean, 'comment page size menu expanded', 3000);
      await p.click('css=[role=option]:text-is("50")', { label: '选择每页五十条' });
    }
    if (first.pageNo > 1) await p.click(`${reviewTable} button.et-pagination-page:text-is("1")`, { label: '返回评论列表首页' });
    const before = await wait(read, isReviewHomepage, 'first review page at 50 per page');
    if (before.sort === 'ascending' && lowStarEvidence(before, before)) return { ...before, sortEvidence: 'header_ascending' };
    let state = before;
    for (let i = 0; i < 3; i++) {
      if (state.starColumn === null) throw Error('没有识别到唯一的评论表星级表头');
      const header = `${reviewTable} thead th:nth-child(${state.starColumn})`;
      const control = await p.evaluate(sel => {
        const th = document.querySelector(sel);
        if (!th || !/^(星级|rating)$/i.test(th.innerText.trim())) return null;
        const controls = th.querySelectorAll('button,[role=button]');
        return controls.length > 1 ? null : controls.length === 1 ? `${sel} :is(button,[role=button])` : sel;
      }, header);
      if (!control) throw Error('无法唯一定位星级排序控件');
      await p.click(control, { label: '按星级排序评论' });
      await sleep(1000);
      const until = Date.now() + 4000;
      do {
        state = await read();
        const sortEvidence = lowStarEvidence(before, state);
        if (sortEvidence) return { ...state, sortEvidence };
        if (isReviewHomepage(state) && (state.sort === 'descending' || state.rows.some((r, j) => j && r.rating < state.rows[j - 1].rating))) break;
        await sleep(200);
      } while (Date.now() < until);
      if (!isReviewHomepage(state)) throw Error('星级排序后评论首页未加载完成');
    }
    throw Error('未能确认评论从低星排到高星');
  }

  function browserStopped(e) {
    return /\b(ECHOTIK_LOGIN_REQUIRED|ECHOTIK_CAPTCHA|ECHOTIK_QUOTA|USER_CONTROL|EGO_[A-Z_]+)\b/.test(String(e)) ||
      /ownership|user has control|control is not available|hand.?off|inactive|unassigned|session closed|task space|captcha|login|登录|验证|access denied|quota|次数|限额/i.test(String(e));
  }

  async function keepLabels() {
    try {
      if (typeof task.tabs === 'function') return (await task.tabs()).map(t => t.label).filter(Boolean);
      if (typeof task.pages === 'function') return ((await task.pages()) || []).map(pg => pg.label).filter(Boolean);
    } catch { /* 拿不到标签时 finish 不带 keep */ }
    return [];
  }

  let finishedNormally = false;
  let failure = null;
  try {
    p = await choosePage();
    await checkBrowser();
    for (const target of targets) {
      const complete = new Set(target.complete || []);
      if (complete.size === 3) continue;
      if (stopPath && await fs.access(stopPath).then(() => true, () => false)) { stopped = true; log({ status: 'stop-file', before: target.id }); break; }
      attempted++;
      const began = Date.now();
      const data = { issues: {}, ms: {} };
      try {
        await checkBrowser();
        if (await p.evaluate(() => location.href) !== target.url) {
          try { await p.goto(target.url, { waitUntil: 'domcontentloaded', timeout: target.touched ? 22000 : 12000 }); }
          catch (e) {
            await checkBrowser();
            if (!String(e).includes('navigation committed at') || (await p.evaluate(() => location.href)) !== target.url) throw e;
          }
        }
        await wait(async () => {
          await checkBrowser();
          const state = await p.evaluate(() => ({ url: location.href, title: document.querySelector('h1')?.innerText, hasOverview: [...document.querySelectorAll('button[role=tab]')].some(x => x.textContent.trim() === '概览') }));
          if (/\/(captcha|challenge)(\/|\?|$)/i.test(state.url)) throw Error('ECHOTIK_CAPTCHA: Login or verification required in EgoLite');
          if (/\/(login|signin)(\/|\?|$)/i.test(state.url)) throw Error('ECHOTIK_LOGIN_REQUIRED: Login or verification required in EgoLite');
          return state;
        }, x => x.url === target.url && x.title && x.hasOverview, `detail page for rank ${target.rank}`, 8000);
        data.ms.navigation = Date.now() - began;
      } catch (e) {
        if (browserStopped(e)) { emitItem(target, data, { blocked: detailErrorCode(e) }); throw e; }
        if (!/NavigationTimeout|Timeout \d+ms exceeded|detail page for rank/i.test(String(e))) throw e;
        await checkBrowser();
        if (!complete.has('detail_overview')) data.issues.overview = '详情页未加载：打开链接超时，待重试';
        emitItem(target, data, { ms: { navigation: Date.now() - began }, elapsedMs: Date.now() - began });
        if (++consecutiveFailures >= 3) throw Error('ECHOTIK_PAGE_CHANGED: Three consecutive detail pages did not load; inspect the browser before resuming');
        continue;
      }
      try {
        for (const [key, dataset, action] of [['overview','detail_overview',readOverview],['daily','daily_sales',readChart],['reviews','reviews',readReviews]]) {
          if (complete.has(dataset) && !(key==='overview' && !complete.has('daily_sales'))) continue;
          const phase = Date.now();
          try {
            await checkBrowser();
            const overview = key === 'reviews' ? data.overview ?? (target.reviewCount != null ? { reviewCount: target.reviewCount } : undefined) : data.overview;
            data[key] = await action(overview);
            await checkBrowser();
          }
          catch (e) {
            if (browserStopped(e)) throw e;
            await checkBrowser();
            if (!complete.has(dataset)) data.issues[key] = String(e);
          } finally { data.ms[key] = Date.now() - phase; }
        }
      } catch (error) {
        emitItem(target, data, { blocked: detailErrorCode(error), elapsedMs: Date.now() - began });
        throw error;
      }
      emitItem(target, data, { elapsedMs: Date.now() - began });
      consecutiveFailures = !data.overview && !data.daily?.length && !data.reviews ? consecutiveFailures + 1 : 0;
      if (consecutiveFailures >= 3) {
        throw Error('ECHOTIK_PAGE_CHANGED: Three consecutive products had no complete dataset; inspect the browser before resuming');
      }
    }
    finishedNormally = true;
  } catch (error) {
    failure = error;
    log({ status: 'stopped', issue: String(error) });
  } finally {
    try {
      const space = await mine();
      if (space?.ownership === 'agent') {
        // 整个任务的最后一批（或人点了取消）正常结束才 finish；出错一律交还给人
        if (finishedNormally && (CONFIG.finalBatch || stopped)) await task.finish({ keep: await keepLabels() });
        else if (!finishedNormally) await task.handOff();
      }
    } catch (e) { log({ status: 'release-failed', issue: String(e) }); }
  }
  const summary = { attempted, stopped, consecutiveFailures, processed, taskSpaceId: task.id ?? null };
  if (failure) {
    const raw = String(failure?.message ?? failure);
    const code = detailErrorCode(raw);
    console.log(RESULT_LINE + JSON.stringify({ ok: false, code, error: raw.slice(0, 600), ...summary }));
    const reported = Error(raw.includes(code) ? raw : `${code}: ${raw}`);
    reported.reported = true;
    throw reported;
  }
  console.log(RESULT_LINE + JSON.stringify({ ok: true, ...summary }));
  return summary;
}

/**
 * 拼出一批详情采集的 Ego 脚本（`ego-browser nodejs` 从 stdin 读）。
 * payload: { base, start, end, targets: [{id, url?, rank, complete: [数据集], reviewCount, touched}], stopPath,
 *            spaceId? | taskSpace + profileId?, allowClaim, finalBatch, consecutiveFailures, maxDays? }
 */
export function buildDetailScript(payload = {}) {
  const base = String(payload.base || payload.echotikBase || 'https://echotik.live').replace(/\/$/, '');
  const range = validateRange(payload.start, payload.end, { maxDays: payload.maxDays || DEFAULT_MAX_DAYS });
  const targets = (payload.targets || []).map((t) => ({
    id: String(t.id), url: t.url || `${base}/products/${t.id}`, rank: t.rank ?? null,
    complete: (t.complete || []).filter((d) => DETAIL_DATASETS.includes(d)), reviewCount: t.reviewCount ?? null, touched: Boolean(t.touched),
  }));
  if (!targets.length) throw new Error('这一批没有要采的商品');
  const hasSpaceId = payload.spaceId != null && String(payload.spaceId).trim() !== '';
  if (hasSpaceId && !Number.isInteger(Number(payload.spaceId))) throw new Error(`Ego 任务空间编号要是整数：${payload.spaceId}`);
  if (!hasSpaceId && !payload.taskSpace) throw new Error('缺少 Ego 任务空间（编号或名称）');
  const config = {
    base, start: range.start, end: range.end, label: range.label, days: rangeDays(range.start, range.end),
    stopPath: payload.stopPath || '', targets,
    spaceId: hasSpaceId ? Number(payload.spaceId) : null, taskSpace: hasSpaceId ? '' : String(payload.taskSpace), profileId: hasSpaceId ? '' : String(payload.profileId || ''),
    allowClaim: Boolean(payload.allowClaim), finalBatch: Boolean(payload.finalBatch), consecutiveFailures: Number(payload.consecutiveFailures) || 0,
  };
  return [
    `const ECHOTIK_DETAIL_CONFIG = ${JSON.stringify(config)};`,
    `const ITEM_MARKER = ${JSON.stringify(ITEM_MARKER)};`,
    `const LOG_MARKER = ${JSON.stringify(LOG_MARKER)};`,
    `const RESULT_LINE = ${JSON.stringify(RESULT_LINE)};`,
    String(isReviewHomepage),
    String(lowStarEvidence),
    String(detailErrorCode),
    String(echotikDetailMain),
    // 进主循环之前就出错（空间不在、人在用、没有 2.0 接口……）也回一行带错误码的结果
    'try { await echotikDetailMain(ECHOTIK_DETAIL_CONFIG); } catch (error) {',
    '  if (!error?.reported) { const raw = String(error?.message ?? error); console.log(RESULT_LINE + JSON.stringify({ ok: false, code: detailErrorCode(raw), error: raw.slice(0, 600), attempted: 0, processed: [] })); }',
    '  throw error;',
    '}',
    '',
  ].join('\n');
}
