// 第五步后半段：召回候选池 → 原 Python 家族聚合/形态硬筛 → EchoTik 年度补数 → 原 Python 清洗/到手价/归因。
// 规则沿用原 echotik-pricing-workflow：不因召回噪音提前收紧筛选；年度数据缺日或汇总不一致直接停止，不用 90 天冒充 366 天。
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, rmSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { legacyParse } from '../../scripts/collect-longwindow-ego.mjs';
import { runPython } from '../providers/python-runner.mjs';
import { parseNumber } from '../domain/products.mjs';
import { competitorStats } from '../domain/pricing.mjs';
import { toCsv } from '../lib/csv.mjs';
import { buildCombinedPricingReport } from './pricing-report.mjs';
import { egoErrorCode } from '../providers/ego-adapter.mjs';
import { JobBlocked } from './jobs.mjs';

const BLOCKING = new Set(['ECHOTIK_LOGIN_REQUIRED', 'ECHOTIK_CAPTCHA', 'ECHOTIK_QUOTA', 'ECHOTIK_RATE_LIMITED', 'TK_CAPTCHA', 'TK_REGION_MISMATCH', 'EGO_PROFILE_MISMATCH', 'EGO_PROFILE_UNSUPPORTED', 'USER_CONTROL', 'EGO_MISSING', 'EGO_TIMEOUT', 'EGO_API_UNSUPPORTED', 'EGO_SPACE_NOT_FOUND']);

const toSlash = (date) => String(date || '').replaceAll('-', '/');

/** 年度窗口取最近一个已经结束的美国自然日（EchoTik 日粒度数据按美国市场日结）。 */
export function latestCompleteBaseDate(now = new Date()) {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Los_Angeles' }).format(new Date(now.getTime() - 86400000));
}

/** 详情页 SSR 运费字段 → 原 Python 到手价使用的统一结构；取不到时留空，由原脚本按既有规则兜底。 */
export function normalizeYearShipping(shipping) {
  const empty = { is_free_shipping: null, ship_amount: null, ship_display: '', ship_source_detail: '详情页未取到运费' };
  if (!shipping || typeof shipping !== 'object' || shipping.error) return empty;
  const rawFree = String(shipping.is_free_shipping ?? '').trim().toLowerCase();
  const rawShip = String(shipping.shipping_price ?? '').trim();
  const freeFlag = ['1', 'true', '包邮'].includes(rawFree) || /包邮|免运费|free/i.test(rawShip);
  const amt = parseNumber(rawShip);
  if (freeFlag || (amt != null && amt === 0)) {
    return { is_free_shipping: 1, ship_amount: 0, ship_display: rawShip || '包邮', ship_source_detail: '详情页SSR' };
  }
  if (amt != null && amt > 0) {
    return { is_free_shipping: 0, ship_amount: amt, ship_display: rawShip || `$${amt.toFixed(2)}`, ship_source_detail: '详情页SSR' };
  }
  return { ...empty, ship_source_detail: '详情页未标注运费' };
}

/**
 * 按 echotik-pricing-workflow 规范对齐 366 天销量与页面概览：
 * - 页面概览为精确整数（不含 万/亿/K/M/B）时，直接以 overviewQ 为准（与 overviewGmv 同源）；
 * - 页面概览为缩写四舍五入值（如 2.65万）时，若逐日合计落在舍入误差带内（≤2% 且 ≤max(100, 2%)），取更精确的 dailySum；
 * - 若逐日合计明显偏离概览（EchoTik 老款历史累计补录跳变脏点），回退以 overviewQ 为准并标记 spikeDetected。
 */
export function resolveYearQuantity(dailySum, overviewQ, salesDisplay = '') {
  const roundedDisplay = /(?:万|亿|[KMB])\s*$/i.test(String(salesDisplay || '').trim());
  const d = Number(dailySum);
  const o = Number(overviewQ);
  if (!Number.isFinite(o) || o < 0) return { q: Number.isFinite(d) ? d : 0, source: 'daily-sum', spikeDetected: false };
  if (!roundedDisplay) {
    const spikeDetected = Number.isFinite(d) && Math.abs(d - o) > Math.max(20, o * 0.1);
    return { q: o, source: spikeDetected ? 'overview-spike-guard' : 'overview-exact', spikeDetected };
  }
  const tol = Math.max(100, o * 0.02);
  if (Number.isFinite(d) && Math.abs(d - o) <= tol) {
    return { q: d, source: 'daily-sum-verified', spikeDetected: false };
  }
  return { q: o, source: 'overview-spike-guard', spikeDetected: true };
}

/** 导出供 merge_long_window.py 使用的 14 列宽表 CSV（仅作内部中间表，含精准包邮/运费）。 */
export function exportLongWindowTables(workDir, yearRows) {
  const wideHeaders = [
    '商品Id', '商品名称', 'q', 'gmv', 'price',
    'is_free_shipping', 'ship_amount', 'ship_display', 'ship_source',
    'creator_rate', 'price_range', 'listed', 'note', 'q_note',
  ];
  const wideRows = yearRows.map((r) => {
    // merge_long_window.py 的 to_free_shipping() 仅认 '包邮'/'免运费'/'free' 为 1，数字 '1' 会被误判为 0
    const freeVal = r.is_free_shipping === 1 || r.is_free_shipping === '1' || r.is_free_shipping === true
      ? '包邮'
      : (r.is_free_shipping === 0 || r.is_free_shipping === '0' || r.is_free_shipping === false ? '0' : '');
    const qNoteParts = [];
    if (r.trend_validation?.spike_detected) qNoteParts.push(`日趋势含跳变(${r.trend_validation.daily_sum})，已按概览(${r.q})对齐`);
    if (r.trend_note && !qNoteParts.length) qNoteParts.push(r.trend_note);
    return [
      String(r.id || ''),
      r.name || '',
      r.q ?? r.q366 ?? 0,
      r.gmv ?? r.gmv366 ?? 0,
      r.price ?? '',
      freeVal,
      r.ship_amount != null ? r.ship_amount : '',
      r.ship_display || '',
      r.ship_source_detail || '',
      r.creator_rate ?? r.commission ?? '',
      r.price_range || '',
      r.listed || r.estimated_listed || '',
      '',
      qNoteParts.join('；'),
    ];
  });
  const csvPath = join(workDir, 'long_window_wide.csv');
  writeFileSync(csvPath, toCsv(wideHeaders, wideRows));
  return { csvPath };
}

/** 定位某个 selection 最近一次含 longwindow.json 的 pricing 工作目录（即使 competitors_json 曾被其他任务覆盖也能找回）。 */
export function findLatestPricingWorkdir(dataDir, sel) {
  const direct = sel?.competitors?.workdir;
  if (direct && existsSync(join(direct, 'longwindow.json'))) return direct;
  const selDir = join(dataDir, 'pricing-runs', String(sel?.id || ''));
  if (!existsSync(selDir)) return '';
  let best = '';
  let bestMtime = 0;
  const walk = (dir, depth = 0) => {
    if (depth > 3) return;
    let entries;
    try { entries = readdirSync(dir); } catch { return; }
    for (const name of entries) {
      if (name === 'images' || name === 'longwindow') continue;
      const full = join(dir, name);
      let st;
      try { st = statSync(full); } catch { continue; }
      if (!st.isDirectory()) continue;
      const lw = join(full, 'longwindow.json');
      if (existsSync(lw)) {
        try {
          const mt = statSync(lw).mtimeMs;
          if (mt > bestMtime) { bestMtime = mt; best = full; }
        } catch {}
      } else {
        walk(full, depth + 1);
      }
    }
  };
  walk(selDir);
  return best;
}

/** 定位某个 selection 最近一次完整完成的召回目录（含 complete=true 的 expanded_pool.json），供第 1～6 步一键复用不重爬。 */
export function findLatestRecallDir(dataDir, selectionId) {
  const selDir = join(dataDir, 'pricing-runs', String(selectionId || ''));
  if (!existsSync(selDir)) return '';
  let best = '';
  let bestMtime = 0;
  const walk = (dir, depth = 0) => {
    if (depth > 3) return;
    let entries;
    try { entries = readdirSync(dir); } catch { return; }
    for (const name of entries) {
      if (name === 'images' || name === 'longwindow' || name === 'pricing') continue;
      const full = join(dir, name);
      let st;
      try { st = statSync(full); } catch { continue; }
      if (!st.isDirectory()) continue;
      const ep = join(full, 'expanded_pool.json');
      if (existsSync(ep)) {
        try {
          const mt = statSync(ep).mtimeMs;
          if (mt > bestMtime) {
            const doc = JSON.parse(readFileSync(ep, 'utf8'));
            if (doc.complete !== false && !doc.stopped && Array.isArray(doc.rows) && doc.rows.length > 0) {
              bestMtime = mt;
              best = full;
            }
          }
        } catch {}
      } else {
        walk(full, depth + 1);
      }
    }
  };
  walk(selDir);
  return best;
}

/** 单款年度原始数据 → 合并宽表所需行。默认支持纯概览极速模式（只取366天总销量与总销售额），传入 trend 时做逐日366天严校验。 */
export function buildYearRow(candidate, { captured, trend = null, startDate, endDate, days, collectedAt = new Date().toISOString() }) {
  const id = String(candidate.id);
  if (!captured || String(captured.productId) !== id) throw new Error('年度采集商品 ID 不匹配：' + id);
  if (toSlash(captured.start) !== toSlash(startDate) || toSlash(captured.end) !== toSlash(endDate)) throw new Error('年度采集日期不匹配：' + id);
  const overviewQ = parseNumber(captured.salesDisplay);
  const overviewGmv = parseNumber(captured.gmvUsdDisplay);
  if (overviewQ == null || overviewGmv == null || overviewQ < 0 || overviewGmv < 0) throw new Error('年度概览缺少有效销量或销售额：' + id);
  const shipping = normalizeYearShipping(captured.shipping);
  const brief = {};
  for (const [key, value] of Object.entries(candidate)) if (key !== '_raw') brief[key] = value;

  // 纯概览极速模式：只采 366 天总销量与总销售额（直接判断 ≥$4,000 门槛，不采逐日趋势）
  if (!trend && !captured.trend) {
    return {
      ...brief,
      id,
      echotik_url: candidate.echotik_url || `https://echotik.live/products/${id}`,
      q366: overviewQ,
      gmv366: overviewGmv,
      q: overviewQ,
      gmv: overviewGmv,
      q90: candidate.q90,
      gmv90: candidate.gmv90,
      window: '366d-overview',
      window_note: '366天总销售额概览',
      ...shipping,
      shipping_verified: shipping.ship_amount != null,
      shipping_price: shipping.ship_amount,
      sales_trend_daily: [],
      sales_trend_monthly: [],
      trend_complete: false,
      trend_note: '仅采366天总销量与总销售额',
      trend_validation: {
        expected_days: days, observed_days: 0, daily_sum: null, monthly_sum: null,
        overview_display: captured.salesDisplay, overview_q: overviewQ, gmv_display: captured.gmvUsdDisplay,
        q_source: 'overview-only', spike_detected: false,
      },
      year_overview: { salesDisplay: captured.salesDisplay, gmvUsdDisplay: captured.gmvUsdDisplay, source: captured.source || 'echotik-detail-ui', precision: captured.precision || 'page-display' },
      year_window: { start_date: startDate, end_date: endDate, days },
      collected_at: collectedAt,
    };
  }

  const expected = [];
  for (let d = new Date(startDate + 'T00:00:00Z'); d.toISOString().slice(0, 10) <= endDate; d.setUTCDate(d.getUTCDate() + 1)) expected.push(d.toISOString().slice(0, 10));
  if (expected.length !== days) throw new Error('年度窗口天数异常：' + id);
  const daily = (captured.trend || []).filter((r) => String(r.legend || '').includes('日销量'));
  const dates = new Map(daily.map((r) => [String(r.axis_x), parseNumber(r.axis_y)]));
  if (daily.length !== days || dates.size !== days) throw new Error(`年度日销量缺日或重复：${id}（${dates.size}/${days}）`);
  let sum = 0;
  for (const date of expected) {
    const v = dates.get(date);
    if (!Number.isFinite(v) || v < 0) throw new Error(`年度日销量日期或数值无效：${id} ${date}`);
    sum += v;
  }
  if (!Array.isArray(trend?.daily) || trend.daily.length !== days) throw new Error('原 Python 趋势解析天数不符：' + id);
  const monthSum = (trend.monthly || []).reduce((a, b) => a + (parseNumber(b.sale_cnt) ?? 0), 0);
  if (Math.abs(monthSum - sum) > 1e-6) throw new Error(`原 Python 月聚合与逐日销量不一致：${id}`);
  const resolvedQ = resolveYearQuantity(sum, overviewQ, captured.salesDisplay);
  return {
    ...brief,
    id,
    echotik_url: candidate.echotik_url || `https://echotik.live/products/${id}`,
    q366: resolvedQ.q,
    gmv366: overviewGmv,
    q: resolvedQ.q,
    gmv: overviewGmv,
    q90: candidate.q90,
    gmv90: candidate.gmv90,
    window: '366d-custom-range',
    window_note: '366天',
    ...shipping,
    shipping_verified: shipping.ship_amount != null,
    shipping_price: shipping.ship_amount,
    sales_trend_daily: trend.daily,
    sales_trend_monthly: trend.monthly,
    trend_complete: true,
    trend_note: resolvedQ.spikeDetected ? `日趋势累计 ${sum} 含跳变，已按概览 ${resolvedQ.q} 对齐` : '',
    trend_validation: {
      expected_days: days, observed_days: dates.size, daily_sum: sum, monthly_sum: monthSum,
      overview_display: captured.salesDisplay, overview_q: overviewQ, gmv_display: captured.gmvUsdDisplay,
      q_source: resolvedQ.source, spike_detected: resolvedQ.spikeDetected,
    },
    year_overview: { salesDisplay: captured.salesDisplay, gmvUsdDisplay: captured.gmvUsdDisplay, source: captured.source || 'echotik-detail-ui', precision: captured.precision || 'page-display' },
    year_window: { start_date: startDate, end_date: endDate, days },
    collected_at: collectedAt,
  };
}

/**
 * 366天补数前置门控（对齐 5tk-similar-pricing 铁律：不可能达标 $4,000 的款与明显 L3 仅品类不开详情页）：
 * - 目标款与已出收款锚永远保留；
 * - 累计预估销售额 (total_sale_cnt × price) < minCumGmv 且 90天 GMV < minGmv90 → 数学上不可能过 $4,000，跳过并记录理由；
 * - 标题四维骨架预判为 L3_仅品类 → 跳过（若保留数不足 12 款则按 GMV 补足至多 15 款作降级参考）；
 * - 按分级优先级 (L1 > L1s > L2 > 其他) + 成交额降序，最多取 maxCandidates 款查 366 天。
 */
export function preFilterYearCandidates(candidates, {
  targetId = '', paidIds = [], skeletonGrades = new Map(), minCumGmv = 4000, minGmv90 = 2000, maxCandidates = 4,
} = {}) {
  const mustKeep = new Set([String(targetId), ...(paidIds || []).map(String)].filter(Boolean));
  const rankGrade = (g) => (g === 'L1_同款' ? 0 : String(g || '').startsWith('L1s') ? 1 : String(g || '').startsWith('L2') ? 2 : 3);
  const scoreOf = (c) => {
    const price = parseNumber(c.price) ?? 0;
    const cumQ = parseNumber(c.total_sale_cnt ?? c._raw?.total_sale_cnt);
    const cumGmv = cumQ != null && price > 0 ? cumQ * price : null;
    const gmv90 = parseNumber(c.gmv90) ?? 0;
    const q90 = parseNumber(c.q90) ?? 0;
    const est90 = gmv90 > 0 ? gmv90 : (q90 > 0 && price > 0 ? q90 * price : 0);
    return { cumGmv, est90, sortVal: Math.max(cumGmv ?? 0, est90) };
  };

  const kept = [];
  const l3Backups = [];
  const preSkipped = [];
  let dropLow = 0, dropL3 = 0, dropCap = 0;

  for (const c of candidates) {
    const id = String(c.id);
    const grade = skeletonGrades.get(id) || '';
    const sc = scoreOf(c);
    if (mustKeep.has(id)) {
      kept.push({ c, grade, sortVal: sc.sortVal, pinned: true });
      continue;
    }
    // 有明确累计销量且累计预估 GMV < $2000，同时近 90 天也 < $1000 → 绝对不可能过 $4,000 门槛
    const clearlyLow = (sc.cumGmv != null && sc.cumGmv < minCumGmv && sc.est90 < minGmv90)
      || (sc.cumGmv == null && sc.est90 === 0 && (parseNumber(c.q90) ?? 0) === 0);
    if (clearlyLow) {
      dropLow += 1;
      preSkipped.push({ id, name: c.name || '', reason: `前置淘汰：累计预估GMV(${sc.cumGmv != null ? '$' + Math.round(sc.cumGmv) : '0'})<$${minCumGmv}，不可能过$4000门槛` });
      continue;
    }
    if (grade === 'L3_仅品类') {
      l3Backups.push({ c, grade, sortVal: sc.sortVal, pinned: false });
      continue;
    }
    kept.push({ c, grade, sortVal: sc.sortVal, pinned: false });
  }

  kept.sort((a, b) => (a.pinned !== b.pinned ? (a.pinned ? -1 : 1) : rankGrade(a.grade) - rankGrade(b.grade) || b.sortVal - a.sortVal));
  l3Backups.sort((a, b) => b.sortVal - a.sortVal);

  // 若 L1/L1s/L2 候选不足 6 款，从高 GMV 的 L3 补足到最多 8 款作降级参考，其余 L3 跳过
  const minFloor = 6;
  const maxWithBackup = 8;
  for (const item of l3Backups) {
    if (kept.length < maxWithBackup && kept.filter((x) => !x.pinned).length < minFloor) {
      kept.push(item);
    } else {
      dropL3 += 1;
      preSkipped.push({ id: String(item.c.id), name: item.c.name || '', reason: '前置淘汰：标题四维骨架判 L3_仅品类，不查366天' });
    }
  }

  const finalList = [];
  for (const item of kept) {
    if (item.pinned || finalList.length < maxCandidates) {
      finalList.push(item.c);
    } else {
      dropCap += 1;
      preSkipped.push({ id: String(item.c.id), name: item.c.name || '', reason: `前置裁剪：超出单款366天采集上限(${maxCandidates}款)` });
    }
  }
  return { selected: finalList, preSkipped, stats: { input: candidates.length, kept: finalList.length, dropLow, dropL3, dropCap } };
}

/** 召回池字段标准化：保留原字段，补 shop/数值/链接，校验商品 ID 唯一。 */
export function normalizePoolRows(expanded) {
  const rows = (expanded?.rows || []).map((r) => {
    const rawId = r.id ?? r.product_id ?? '';
    if (typeof rawId === 'number' && !Number.isSafeInteger(rawId)) throw new Error('召回池商品 ID 以数值保存已丢失精度，需按字符串保存');
    const id = String(rawId).trim();
    if (!/^\d{10,25}$/.test(id)) throw new Error('召回池存在无效商品 ID：' + String(rawId).slice(0, 40));
    const raw = r._raw && typeof r._raw === 'object' ? r._raw : {};
    return {
      ...r,
      id,
      name: r.name || raw.product_name || '',
      cat: r.cat || raw.category || '',
      shop: r.shop || r.seller || raw.seller || '',
      price: parseNumber(r.price ?? raw.real_price),
      q90: parseNumber(r.q90 ?? raw.total_sale_nd_cnt),
      gmv90: parseNumber(r.gmv90 ?? raw.total_sale_gmv_nd_amt),
      cover_url: r.cover_url || raw.cover_url || '',
      echotik_url: r.echotik_url || `https://echotik.live/products/${id}`,
    };
  });
  if (!rows.length) throw new Error('召回候选池为空');
  if (new Set(rows.map((r) => r.id)).size !== rows.length) throw new Error('召回候选池存在重复商品 ID');
  if (expanded?.n != null && Number(expanded.n) !== rows.length) throw new Error('召回候选池数量与明细不一致');
  return rows;
}

export function loadPricingReportInput(workDir, {
  styleCode = '', productTitle = '', targetId = '', targetImage = '', stylePath = '', product = null, baseDate = '',
} = {}) {
  const readJsonSafe = (p, fb = null) => (p && existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : fb);
  const longwindow = readJsonSafe(join(workDir, 'longwindow.json'), {}) || {};
  const step1 = readJsonSafe(join(workDir, 'step1_clean.json'), {}) || {};
  const step2 = readJsonSafe(join(workDir, 'step2_landed.json'), {}) || {};
  const pool = readJsonSafe(join(workDir, 'pool.json'), null);
  const candidates = readJsonSafe(join(workDir, 'candidates.json'), null);
  const autoStylePath = stylePath && existsSync(stylePath)
    ? stylePath
    : (existsSync(join(workDir, '..', 'style_tags.json')) ? join(workDir, '..', 'style_tags.json') : '');
  const styleTags = readJsonSafe(autoStylePath, {}) || {};
  const imgDir = join(workDir, 'images');
  const hdDir = join(workDir, 'img_hd');
  const resolvedTargetImg = targetImage && existsSync(targetImage)
    ? targetImage
    : (existsSync(join(imgDir, `${targetId}.webp`)) ? join(imgDir, `${targetId}.webp`) : '');
  return {
    styleCode,
    productTitle,
    targetId: String(targetId || ''),
    targetImagePath: resolvedTargetImg,
    imgDir,
    hdDir,
    styleTags,
    product,
    pool,
    candidates,
    longwindow,
    step1,
    step2,
    baseDate: baseDate || longwindow.base_date || '',
  };
}

/**
 * 阶段⑩ 定价决策报告与全漏斗可视化生成（纯本地文件，0 网络请求，支持任意时刻本地回放重出报告）：
 * 1) pricing_report.html：纯 EchoTik 口径对齐模板的定价决策报告（四维骨架 ✓/✗、点图放大、人工复核、卖不动同款、13 个月趋势柱图、C_max+P001）
 * 2) funnel_visual.html：原版 build_funnel_visual.py 全漏斗透明可视化
 */
export async function generatePricingReports({
  workDir, skillDir, pythonBin, styleCode, productTitle, targetId, targetImage, stylePath, product = null, baseDate,
  ctx = null, runPythonFn = runPython,
}) {
  const reportInput = loadPricingReportInput(workDir, {
    styleCode, productTitle, targetId, targetImage, stylePath, product, baseDate,
  });
  const combined = buildCombinedPricingReport(reportInput);
  const reportHtmlPath = join(workDir, 'pricing_report.html');
  writeFileSync(reportHtmlPath, combined.html, 'utf8');

  let funnelHtmlPath = '';
  const cleanLogPath = join(workDir, 'step1_clean_log.csv');
  const funnelScript = skillDir ? join(skillDir, 'scripts', 'build_funnel_visual.py') : '';
  if (pythonBin && funnelScript && existsSync(funnelScript) && existsSync(cleanLogPath) && existsSync(join(workDir, 'step1_clean.json'))) {
    const outPath = join(workDir, 'funnel_visual.html');
    const compatLogPath = join(workDir, '.funnel_log_compat.csv');
    try {
      // build_funnel_visual.py 旧版硬编码列名「近90天销量/近90天GMV」，而 step1_clean.py 366天口径写「近366天销量/近366天GMV」
      const rawCsv = readFileSync(cleanLogPath, 'utf8');
      const nl = rawCsv.indexOf('\n');
      const head = nl >= 0 ? rawCsv.slice(0, nl) : rawCsv;
      const body = nl >= 0 ? rawCsv.slice(nl) : '';
      const compatHead = head.replace('近366天销量', '近90天销量').replace('近366天GMV', '近90天GMV');
      writeFileSync(compatLogPath, compatHead + body, 'utf8');
      await runPythonFn({
        bin: pythonBin,
        script: funnelScript,
        cwd: skillDir,
        args: [
          '--log', compatLogPath,
          '--step1', join(workDir, 'step1_clean.json'),
          '--images', imgDir,
          ...(targetImage && existsSync(targetImage) ? ['--target-img', targetImage] : []),
          '--out', outPath,
          '--product', styleCode || productTitle || targetId,
          '--base-date', baseDate || longwindow.base_date || '',
        ],
        timeoutMs: 180_000,
        signal: ctx?.signal,
        onLine: (line, level) => ctx?.log?.(`[build_funnel_visual.py] ${line}`, level),
      });
      if (existsSync(outPath)) funnelHtmlPath = outPath;
    } catch (error) {
      ctx?.log?.(`全漏斗可视化生成跳过：${error.message}`, 'WARN');
    } finally {
      rmSync(compatLogPath, { force: true });
    }
  }
  return { reportHtmlPath, funnelHtmlPath, reportMeta: combined.meta };
}

/**
 * 流程 B 核心环节：对清洗后入围核心/参考样本的少数款（按 5tk-similar-pricing 规则低频逐页打开 TK 详情页），
 * 采集第一手现价、划线价、运费、累计已售、评论数与高清主图，结果断点落盘 tk_pdp.json（已核验款自动复用不重抓）。
 */
export async function runTkPdpVerification({
  ctx, ego, workDir, targetId, ids = [], space, allowClaim = false, paceMs = 25_000, maxItems = 20,
}) {
  const pdpPath = join(workDir, 'tk_pdp.json');
  const hdDir = join(workDir, 'img_hd');
  mkdirSync(hdDir, { recursive: true });
  const cache = existsSync(pdpPath) ? JSON.parse(readFileSync(pdpPath, 'utf8')) : {};
  const queue = [...new Set([String(targetId), ...ids.map(String)].filter((x) => /^\d{15,22}$/.test(x)))].slice(0, maxItems);
  let fetched = 0, reused = 0, failed = 0;
  for (let i = 0; i < queue.length; i++) {
    ctx.checkCancel();
    const pid = queue[i];
    if (cache[pid] && cache[pid].verifiedAt && !cache[pid].unavailable) {
      reused += 1;
      continue;
    }
    try {
      const out = await ego.tkPdpVerify({ taskSpace: space, allowClaim: Boolean(allowClaim), productId: pid, signal: ctx.signal });
      ctx.checkCancel();
      const { cover, ...rest } = out;
      if (cover?.base64) {
        const buf = Buffer.from(cover.base64, 'base64');
        if (buf.length > 1000) writeFileSync(join(hdDir, `${pid}.jpg`), buf);
      }
      cache[pid] = { ...rest, verifiedAt: new Date().toISOString() };
      writeFileSync(pdpPath, JSON.stringify(cache, null, 2));
      fetched += 1;
      ctx.progress(i + 1, queue.length, `TK 详情页一手核验 ${i + 1}/${queue.length}（新抓 ${fetched}，复用 ${reused}）`);
      ctx.log(`TK 详情页 ${pid}：现价 $${rest.price ?? '-'}，运费 ${rest.shippingDisplay || (rest.shipping ?? '-')}，累计已售 ${rest.sold ?? '-'}`);
      if (i + 1 < queue.length && paceMs > 0) await ctx.sleep(paceMs);
    } catch (error) {
      const code = egoErrorCode(error.message);
      if (BLOCKING.has(code)) throw new JobBlocked(error.message, code);
      failed += 1;
      ctx.log(`TK 详情页核验失败 ${pid}：${error.message}`, 'WARN');
    }
  }
  return { pdpMap: cache, fetched, reused, failed, total: queue.length };
}

/**
 * 共用后半段（供完整流程与本地0网络回放共用）：
 * 宽表合并 → step1 清洗（366天总销售额 ≥$4000 / 有月趋势时动态门槛）→ step2 到手价 → step3 归因 → 可选 TK 核验 → 双 HTML 报告。
 */
/** 自动为缺少 style_signature 的 style_tags.json 补齐四维骨架签名，避免 skeleton_grade.py / step1_clean.py 报 KeyError。 */
export function ensureStyleSignature(stylePath, product = null) {
  if (!stylePath || !existsSync(stylePath)) return false;
  let tags;
  try { tags = JSON.parse(readFileSync(stylePath, 'utf8')); } catch { return false; }
  if (tags.style_signature && typeof tags.style_signature === 'object' && Object.keys(tags.style_signature).length) return false;
  const axes = product?.tags?.axes || {};
  const keywords = Array.isArray(tags.keywords_en) ? tags.keywords_en.join(' ') : String(tags.keywords_en || '');
  tags.style_signature = {
    title: String(product?.title || ''),
    keywords,
    neckline: axes.neckline?.value || '',
    sleeve: axes.sleeve?.value || '',
    silhouette: axes.silhouette?.value || '',
    length: axes.length?.value || '',
    motif: axes.motif?.value || '',
  };
  writeFileSync(stylePath, JSON.stringify(tags, null, 2), 'utf8');
  return true;
}

export async function runPricingCleanAndReport({
  ctx, workDir, skillDir, pythonBin, formPath, stylePath, styleCode, productTitle, targetId, targetFile, product = null,
  baseDate, rangeArg, paidIds = [], yearRows = [], verifyTkFn = null, runPythonFn = runPython,
}) {
  const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
  if (ensureStyleSignature(stylePath, product)) ctx.log?.('已自动为 style_tags.json 补齐 style_signature 四维骨架字段');
  const py = (script, args, timeoutMs = 180_000) => runPythonFn({
    bin: pythonBin, script: join(skillDir, 'scripts', script), cwd: skillDir, args, timeoutMs, signal: ctx.signal,
    onLine: (line, level) => ctx.log(`[${script}] ${line}`, level),
  });
  const longwindowPath = join(workDir, 'longwindow.json');
  const { csvPath } = exportLongWindowTables(workDir, yearRows);
  const cleanPaidIds = [...new Set((paidIds || []).map((x) => String(x || '').match(/(\d{15,22})/)?.[1]).filter(Boolean))];
  const paidPath = join(workDir, 'paid_ids.json');
  if (cleanPaidIds.length) writeFileSync(paidPath, JSON.stringify(cleanPaidIds, null, 2));

  const mergedPath = join(workDir, 'merged_long.json');
  await py('merge_long_window.py', [join(workDir, 'candidates-year.json'), csvPath, mergedPath, '--base-date', baseDate || '', ...(rangeArg ? ['--range', rangeArg] : []), '--longwindow-json', longwindowPath], 120_000);
  ctx.checkCancel();
  const merged = readJson(mergedPath);
  const missing = (merged.missing_ids || []).map((x) => String(x.id || x));
  if (missing.length) throw new Error(`年度合并缺失 ${missing.length} 款：${missing.slice(0, 5).join(', ')}`);

  const hasMonthlyTrend = yearRows.some((r) => (r.sales_trend_monthly || []).length > 0);
  const gateArgs = hasMonthlyTrend
    ? ['--gate-mode', 'dynamic', '--min-q', '120', '--min-gmv', '4000', '--low-q', '40', '--low-gmv', '800']
    : ['--gate-mode', 'fixed', '--min-q', '0', '--min-gmv', '4000', '--low-q', '0', '--low-gmv', '800'];
  ctx.log(`开始原 Python 正式清洗（${hasMonthlyTrend ? '动态月度门槛' : '366天总销售额 ≥$4,000 固定门槛'} + L5 四维骨架分级）`);
  const cleanPath = join(workDir, 'step1_clean.json');
  await py('step1_clean.py', [mergedPath, cleanPath, '--config', formPath, ...gateArgs, ...(cleanPaidIds.length ? ['--paid-ids', paidPath] : []), '--target-img', targetFile, '--skeleton', stylePath, '--target-id', targetId, '--imgdir', join(workDir, 'images'), '--observe', join(workDir, 'candidates.json')], 900_000);
  ctx.checkCancel();
  const landedPath = join(workDir, 'step2_landed.json');
  await py('step2_landed.py', [cleanPath, landedPath, '--target-id', targetId, ...(cleanPaidIds.length ? ['--paid-ids', paidPath] : [])], 180_000);
  ctx.checkCancel();
  const attribPath = join(workDir, 'step3_attrib.json');
  await py('step3_attrib.py', [cleanPath, landedPath, attribPath], 120_000);

  const clean = readJson(cleanPath);
  const landed = readJson(landedPath);
  const tkVerifySummary = verifyTkFn ? await verifyTkFn(clean) : { fetched: 0, reused: 0, failed: 0, total: 0 };

  const reports = await generatePricingReports({
    workDir, skillDir, pythonBin, styleCode, productTitle, targetId, targetImage: targetFile, stylePath, product, baseDate: baseDate || '', ctx, runPythonFn,
  });
  ctx.log(`融合报告已生成：pricing_report.html${reports.funnelHtmlPath ? ' + funnel_visual.html' : ''}`);

  const lwById = new Map((yearRows || []).map((r) => [String(r.id), r]));
  const shopText = (s) => (s && typeof s === 'object' ? String(s.seller_name || s.name || '') : String(s || ''));
  const rowFromPool = (r, track = 'core') => {
    const id = String(r.id);
    const lw = lwById.get(id) || {};
    const price = parseNumber(r.price ?? lw.price);
    const shipping = parseNumber(r.shipping ?? lw.ship_amount ?? (lw.is_free_shipping ? 0 : null)) ?? 0;
    const landedVal = parseNumber(r.landed) ?? (price != null ? Number((price + shipping).toFixed(2)) : null);
    return {
      id,
      title: r.name || lw.name || '',
      shop: shopText(r.shop || lw.shop),
      cover: lw.cover_url || r.cover_url || '',
      url: `https://echotik.live/products/${id}`,
      price,
      shipping,
      landed: landedVal,
      sales: parseNumber(r.q ?? lw.q) ?? 0,
      gmv: parseNumber(r.g ?? lw.gmv) ?? 0,
      grade: r.grade || (track === 'reference' ? 'L2_参考轨' : ''),
      track,
      isTarget: id === targetId,
    };
  };

  let suggested = landed.suggest_price == null ? null : Number(landed.suggest_price);
  let competitorRows = (landed.rows || []).map((r) => rowFromPool(r, 'core'));
  let referenceOnly = false;
  if (!competitorRows.length && ((clean.degraded_pool || []).length || (clean.observe_pool || []).length)) {
    const seen = new Set();
    for (const r of [...(clean.observe_pool || []), ...(clean.degraded_pool || [])]) {
      const id = String(r?.id || '');
      if (!id || seen.has(id)) continue;
      seen.add(id);
      competitorRows.push(rowFromPool(r, id === targetId ? 'target' : 'reference'));
    }
    referenceOnly = true;
  }
  const nonTargetRows = competitorRows.filter((r) => !r.isTarget);
  const competitorN = nonTargetRows.length;
  const stats = competitorStats(nonTargetRows);
  if (suggested == null && referenceOnly && stats.landedP50 != null) {
    suggested = Number(stats.landedP50.toFixed(2));
  }
  const complete = !referenceOnly && suggested != null && Number.isFinite(suggested) && Number(landed.n || 0) > 0 && competitorN > 0;
  return { clean, landed, reports, suggested, competitorRows, competitorN, complete, stats, referenceOnly, tkVerifySummary, cleanPaidIds };
}

export async function runCompetitorPricing({
  ctx, ego, sel, product, recallDir, workDir, skillDir, formPath, stylePath, targetImage, baseDate, space, pythonBin, allowClaim = false,
  paidIds = [], verifyTkPdp = false, includeTkSearch = false, includeTrend = false,
  yearPaceMs = 25000, yearJitterMs = 5000, yearRestEvery = 10, yearRestMs = 45000, maxCandidates = 4,
  now = new Date(), runPythonFn = runPython, parse = legacyParse,
}) {
  const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
  const expanded = readJson(join(recallDir, 'expanded_pool.json'));
  const poolRows = normalizePoolRows(expanded);
  if (expanded.complete === false || expanded.stopped) throw new Error('召回池未完整完成，不能进入定价');
  const base = baseDate || latestCompleteBaseDate(now);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(base)) throw new Error('基准日期格式无效：' + base);
  const win = parse(pythonBin, { action: 'window', base_date: base });
  const startDate = win.start_date, endDate = win.end_date;
  const [sy, sm, sd] = startDate.split('-'), [ey, em, ed] = endDate.split('-');
  if (Number(ey) !== Number(sy) + 1 || sm !== em || sd !== ed) throw new Error(`年度窗口不是相隔一周年：${startDate} – ${endDate}`);
  const days = Math.round((Date.parse(endDate + 'T00:00:00Z') - Date.parse(startDate + 'T00:00:00Z')) / 86400000) + 1;
  if (days !== 366) throw new Error(`年度窗口不是 366 天：${startDate} – ${endDate}（${days} 天）`);

  const targetId = String(product.id);
  const imgdir = join(workDir, 'images');
  const longDir = join(workDir, 'longwindow');
  mkdirSync(imgdir, { recursive: true });
  mkdirSync(longDir, { recursive: true });

  const py = (script, args, timeoutMs) => runPythonFn({
    bin: pythonBin, script: join(skillDir, 'scripts', script), cwd: skillDir, args, timeoutMs, signal: ctx.signal,
    onLine: (line, level) => ctx.log(`[${script}] ${line}`, level),
  });

  // 1）本地召回池（+ 可选 TK 搜索补盲） → Python 输入
  const mergedPoolRows = [...poolRows];
  if (includeTkSearch && ego?.tkSearch) {
    const stDoc = existsSync(stylePath) ? readJson(stylePath) : {};
    const kws = (stDoc.keywords_en || []).slice(0, 6);
    const existingIds = new Set(mergedPoolRows.map((r) => r.id));
    let added = 0, totalCards = 0, lowSold = 0, consecLimit = 0;
    for (let k = 0; k < kws.length; k++) {
      ctx.checkCancel();
      try {
        const sr = await ego.tkSearch({ taskSpace: space, allowClaim: Boolean(allowClaim), keyword: kws[k], signal: ctx.signal });
        if (sr.rateLimited) {
          consecLimit += 1;
          ctx.log(`TK 搜款限流（${kws[k]}），本词丢弃推荐区`, 'WARN');
          if (consecLimit >= 2) { ctx.log('TK 连续两次限流，停止本轮 TK 补盲搜索', 'WARN'); break; }
        } else consecLimit = 0;
        for (const it of sr.items || []) {
          totalCards += 1;
          if ((it.sold || 0) < 50) lowSold += 1;
          const estGmv = (Number(it.sold) || 0) * (Number(it.price) || 0);
          if (!existingIds.has(it.id) && estGmv >= 2000) {
            existingIds.add(it.id);
            mergedPoolRows.push({
              id: it.id, name: it.title || '', cat: '', shop: '', price: it.price,
              q90: it.sold || 0, gmv90: Math.round(estGmv), cover_url: it.coverUrl || '',
              echotik_url: `https://echotik.live/products/${it.id}`,
              recall_sources: [`tk_search:${kws[k]}`],
            });
            added += 1;
          }
        }
        if (k + 1 < kws.length) await ctx.sleep(65_000);
      } catch (error) {
        const code = egoErrorCode(error.message);
        if (BLOCKING.has(code)) throw new JobBlocked(error.message, code);
        ctx.log(`TK 搜款跳过（${kws[k]}）：${error.message}`, 'WARN');
      }
    }
    writeFileSync(join(workDir, 'tk_search_stats.json'), JSON.stringify({
      keywords: kws.length, totalCards, added, lowSold, lowSoldPct: totalCards ? Math.round((lowSold / totalCards) * 100) : 0,
    }, null, 2));
    ctx.log(`TK 搜款补盲：${kws.length} 组词，卡片 ${totalCards} 款，粗筛新增 ${added} 款进候选池`);
  }

  const cleanPaidIds = [...new Set((paidIds || []).map((x) => String(x || '').match(/(\d{15,22})/)?.[1]).filter(Boolean))];
  const paidPath = join(workDir, 'paid_ids.json');
  if (cleanPaidIds.length) writeFileSync(paidPath, JSON.stringify(cleanPaidIds, null, 2));

  const poolPath = join(workDir, 'pool.json');
  writeFileSync(poolPath, JSON.stringify({
    source: includeTkSearch ? 'EchoTik + TK multi-route discovery' : 'EchoTik multi-route discovery', base_date: base, captured_at: now.toISOString(),
    date_range_days: 90, discovery_only: true, long_window_collected: false, n: mergedPoolRows.length, rows: mergedPoolRows,
  }));
  ctx.log(`读取本地召回池 ${mergedPoolRows.length} 款（含已出收款锚 ${cleanPaidIds.length} 款）`);

  // 2）目标主图就绪；候选封面在年度采集打开详情页时从页面获取（历史导出的 CDN 签名已过期，直连会 403）
  const targetFile = join(imgdir, `${targetId}.webp`);
  if (!existsSync(targetFile)) copyFileSync(targetImage, targetFile);
  ctx.log(`主图目录就绪：${imgdir}（候选封面随年度采集从详情页补取）`);

  // 3）原 Python：家族聚合 + 时间窗无关硬筛（与已验证的 379→候选口径一致；封面视觉去重交给第⑥步 L4/L5）
  const familyPath = join(workDir, 'family_pool.json');
  await py('family_cluster.py', ['--pools', poolPath, poolPath, '--style-tags', stylePath, ...(cleanPaidIds.length ? ['--paid-ids', paidPath] : []), '--out', familyPath, '--report', join(workDir, 'family_report.csv')], 300_000);
  ctx.checkCancel();
  const candidatesPath = join(workDir, 'candidates.json');
  await py('step1_prescreen.py', [familyPath, candidatesPath, '--config', formPath, ...(cleanPaidIds.length ? ['--paid-ids', paidPath] : []), '--target-img', targetFile, '--target-id', targetId], 300_000);
  ctx.checkCancel();
  const cand = readJson(candidatesPath);
  const allCandidates = (cand.rows || []).map((r) => ({ ...r, id: String(r.id) }));
  if (!allCandidates.length) throw new Error('形态硬筛后没有候选，无法继续年度补数');
  if (!allCandidates.some((r) => r.id === targetId)) throw new Error('目标款未进入硬筛候选，停止年度补数');

  // 3.5）前置提速门控（0 网络、耗时 <0.3s）：先用标题跑 L5 骨架预判 + 剔除累计销售额 <$2000 不可能过 $4000 门槛的死款
  if (ensureStyleSignature(stylePath, product)) ctx.log?.('已自动为 style_tags.json 补齐 style_signature 四维骨架字段');
  const skeletonGrades = new Map();
  if (existsSync(join(skillDir, 'scripts', 'skeleton_grade.py')) && existsSync(stylePath)) {
    const preSkelPath = join(workDir, 'pre_skeleton.json');
    try {
      await py('skeleton_grade.py', [candidatesPath, stylePath, preSkelPath], 60_000);
      const skelDoc = readJson(preSkelPath);
      for (const g of skelDoc.grades || []) skeletonGrades.set(String(g.id), g.grade || '');
    } catch (e) {
      ctx.log(`前置骨架预判跳过：${e.message}`, 'WARN');
    }
  }
  const preGate = preFilterYearCandidates(allCandidates, {
    targetId, paidIds: cleanPaidIds, skeletonGrades,
    minCumGmv: 4000, minGmv90: 2000, maxCandidates,
  });
  const candidates = preGate.selected;
  const total = candidates.length;
  ctx.log(`形态硬筛：${poolRows.length} 款 → ${allCandidates.length} 款；前置 $4000 可达性+骨架门控提速：跳过不可达 ${preGate.stats.dropLow} 款 + L3无关 ${preGate.stats.dropL3} 款${preGate.stats.dropCap ? ` + 裁剪 ${preGate.stats.dropCap} 款` : ''} → 仅查 ${total} 款核心/参考候选的 366 天数据（${startDate} – ${endDate}）`);

  // 4）EchoTik 详情页年度采集（Ego 实际页面交互；逐款断点落盘，可续跑）
  const yearRows = [];
  const skipped = [...preGate.preSkipped];
  let fetched = 0, reused = 0, shippingMissing = 0;
  for (let i = 0; i < candidates.length; i++) {
    ctx.checkCancel();
    const c = candidates[i];
    const cpPath = join(longDir, `${c.id}.json`);
    let row = null;
    let captured = null;
    if (existsSync(cpPath)) {
      try {
        const saved = readJson(cpPath);
        const trendOk = !includeTrend || (Array.isArray(saved.sales_trend_daily) && saved.sales_trend_daily.length === days);
        if (String(saved.id) === c.id && saved.year_window?.start_date === startDate && saved.year_window?.end_date === endDate && saved.year_window?.days === days
            && trendOk && Number.isFinite(Number(saved.q)) && Number.isFinite(Number(saved.gmv))) {
          const tv = saved.trend_validation || {};
          const resolvedQ = tv.overview_q != null && tv.daily_sum != null
            ? resolveYearQuantity(tv.daily_sum, tv.overview_q, tv.overview_display || saved.year_overview?.salesDisplay || '')
            : { q: Number(saved.q), source: tv.q_source || 'overview-only', spikeDetected: Boolean(tv.spike_detected) };
          row = {
            ...c,
            ...saved,
            id: c.id,
            q: resolvedQ.q,
            q366: resolvedQ.q,
            trend_note: resolvedQ.spikeDetected ? `日趋势累计 ${tv.daily_sum ?? saved.q} 含跳变，已按概览 ${resolvedQ.q} 对齐` : (saved.trend_note || ''),
            trend_validation: { ...tv, q_source: resolvedQ.source, spike_detected: resolvedQ.spikeDetected },
          };
          reused += 1;
        }
      } catch { row = null; }
    }
    if (!row) {
      let lastError = null;
      const mustKeepCover = c.id === targetId || cleanPaidIds.includes(c.id);
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          captured = await ego.echotikYearOverview({
            taskSpace: space, background: true, allowClaim: Boolean(allowClaim), productId: c.id,
            start: toSlash(startDate), end: toSlash(endDate), includeTrend: Boolean(includeTrend),
            minCoverGmv: mustKeepCover ? 0 : 800, signal: ctx.signal,
          });
          ctx.checkCancel();
          let trend = null;
          if (includeTrend && captured?.trend) {
            try {
              trend = parse(pythonBin, { action: 'trend', raw: captured.trend });
            } catch (trendErr) {
              ctx.log(`${c.id} 逐月趋势未解析出，自动回退按 366 天总销售额概览继续：${trendErr.message}`, 'WARN');
              trend = null;
            }
          }
          row = buildYearRow(c, { captured, trend, startDate, endDate, days, collectedAt: new Date().toISOString() });
          writeFileSync(cpPath, JSON.stringify(row, null, 1));
          fetched += 1;
          lastError = null;
          break;
        } catch (error) {
          lastError = error;
          const code = egoErrorCode(error.message);
          if (BLOCKING.has(code) || code === 'EGO_ERROR' && /EGO_DISABLED/.test(error.message)) throw new JobBlocked(error.message, code);
          if (attempt < 3) {
            ctx.log(`${c.id} 年度采集出错（第${attempt}/3次），重试：${error.message}`, 'WARN');
            await ctx.sleep(1500 * attempt);
          }
        }
      }
      if (!row) {
        const reason = String(lastError?.message || '未知错误').slice(0, 400);
        if (c.id === targetId) throw new Error(`目标款年度采集失败 ${c.id}（已完成 ${yearRows.length}/${total}，修复后可继续续跑）：${reason}`);
        skipped.push({ id: c.id, name: c.name || '', reason });
        ctx.progress(i + 1, total, `年度补数 ${i + 1}/${total}（新采 ${fetched}，复用 ${reused}，跳过 ${skipped.length}）`);
        ctx.log(`跳过候选 ${c.id}：年度数据不可用（${reason}）；不进入年度清洗/定价样本`, 'WARN');
        continue;
      }
    }
    const coverPath = join(imgdir, `${c.id}.webp`);
    const needCover = c.id === targetId || cleanPaidIds.includes(c.id) || (Number(row.gmv) || 0) >= 800;
    if (needCover && !existsSync(coverPath)) {
      const fromCapture = captured?.cover?.base64 ? Buffer.from(captured.cover.base64, 'base64') : null;
      if (fromCapture && fromCapture.length > 1000) writeFileSync(coverPath, fromCapture);
      else {
        try {
          const img = await ego.echotikCover({ taskSpace: space, productId: c.id, allowClaim: Boolean(allowClaim) });
          if (img?.base64 && Buffer.from(img.base64, 'base64').length > 1000) writeFileSync(coverPath, Buffer.from(img.base64, 'base64'));
          else ctx.log(`封面未取到 ${c.id}`, 'WARN');
        } catch (error) {
          const code = egoErrorCode(error.message);
          if (BLOCKING.has(code)) throw new JobBlocked(error.message, code);
          ctx.log(`封面补取失败 ${c.id}：${error.message}`, 'WARN');
        }
      }
    }
    if (row.ship_amount == null) shippingMissing += 1;
    yearRows.push(row);
    ctx.progress(i + 1, total, `年度补数 ${i + 1}/${total}（新采 ${fetched}，复用 ${reused}${skipped.length ? `，跳过 ${skipped.length}` : ''}）`);
    ctx.log(`${i + 1}/${total} ${c.id}：年销量 ${row.q}，年 GMV $${row.gmv}，${row.ship_display ? `运费 ${row.ship_display}` : '运费未取到'}`);
    // 低频拟人节流：仅对真实新抓取的页面生效（本地断点复用 0 等待），防止触发 EchoTik 访问频次封禁
    if (captured && i + 1 < candidates.length && (yearPaceMs > 0 || yearRestMs > 0)) {
      const isRest = yearRestEvery > 0 && yearRestMs > 0 && fetched % yearRestEvery === 0;
      const waitMs = (isRest ? yearRestMs : yearPaceMs) + Math.floor(Math.random() * Math.max(0, yearJitterMs));
      if (isRest) ctx.log(`防风控节流：已连续新采 ${fetched} 款，主动休息 ${(waitMs / 1000).toFixed(1)} 秒再继续`);
      await ctx.sleep(waitMs);
    }
  }
  if (!yearRows.some((r) => r.id === targetId)) throw new Error('目标款不在年度成功样本中，停止清洗定价');
  if (skipped.length) {
    writeFileSync(join(workDir, 'skipped_year.json'), JSON.stringify({ n: skipped.length, rows: skipped }, null, 1));
    ctx.log(`年度补数跳过 ${skipped.length} 款（数据不可用，未进入定价样本）：${skipped.slice(0, 8).map((x) => x.id).join(', ')}${skipped.length > 8 ? '…' : ''}`, 'WARN');
  } else if (existsSync(join(workDir, 'skipped_year.json'))) {
    rmSync(join(workDir, 'skipped_year.json'), { force: true });
  }
  if (shippingMissing) ctx.log(`${shippingMissing}/${total} 款详情页未取到运费，原 Python 到手价会按既有规则回退估算并标记来源`, 'WARN');

  // 5）保存 366 天宽表 JSON 与过滤后的候选清单，交由共用后半段清洗、可选 TK 核验与出双 HTML 报告
  const spikeCount = yearRows.filter((r) => r.trend_validation?.spike_detected).length;
  const longwindowPath = join(workDir, 'longwindow.json');
  writeFileSync(longwindowPath, JSON.stringify({
    source: includeTrend ? 'EchoTik 详情页年度概览（含逐日趋势）' : 'EchoTik 详情页366天总销售额概览',
    captured_at: new Date().toISOString(), base_date: endDate,
    window_366d: { start_date: startDate, end_date: endDate, start_time: win.start_time, end_time: win.end_time, label_days: win.label_days || days },
    window_note: '北京时间含首尾 366 个自然日；总销量与总销售额直读页面概览',
    n: yearRows.length, requested_ids: candidates.map((c) => c.id), rows: yearRows,
    skipped_candidates: skipped,
    long_window_collected: true, trend_complete: Boolean(includeTrend), complete: true,
    warnings: [
      'GMV 与销量直读 EchoTik 页面 366 天概览，直接用于 $4,000 销售额门槛与加权定价',
      '运费取自详情页 SSR 字段 shipping_price / is_free_shipping',
      ...(spikeCount ? [`${spikeCount} 款逐日趋势含历史累计跳变脏点，已自动按页面概览销量对齐并标注`] : []),
      ...(skipped.length ? [`跳过 ${skipped.length} 款年度数据不可用的候选（明细见 skipped_year.json）`] : []),
    ],
  }));
  const skippedIds = new Set(skipped.map((x) => String(x.id)));
  writeFileSync(join(workDir, 'candidates-year.json'), JSON.stringify({
    ...cand, n: yearRows.length, skipped, rows: (cand.rows || []).filter((r) => !skippedIds.has(String(r.id))),
  }, null, 1));

  const verifyTkFn = (verifyTkPdp && ego?.tkPdpVerify) ? async (clean) => {
    const shortlistIds = [
      ...(clean.anchor || []).map((r) => String(r.id)),
      ...(clean.degraded_pool || []).slice(0, 10).map((r) => String(r.id)),
    ];
    try {
      return await runTkPdpVerification({ ctx, ego, workDir, targetId, ids: shortlistIds, space, allowClaim: Boolean(allowClaim) });
    } catch (error) {
      if (egoErrorCode(error.message) === 'TK_REGION_MISMATCH') {
        ctx.log('当前代理非美国节点（TikTok Shop 跳转 region_not_match），本次跳过 TK 详情页核验并先按 EchoTik 366天+SSR运费出报告；切美国节点后可随时补跑「③ TK 详情页一手核验」', 'WARN');
        return { fetched: 0, reused: 0, failed: 0, total: 0 };
      }
      throw error;
    }
  } : null;

  const { clean, landed, reports, suggested, competitorRows, competitorN, complete, stats, tkVerifySummary } = await runPricingCleanAndReport({
    ctx, workDir, skillDir, pythonBin, formPath, stylePath, styleCode: sel.styleCode, productTitle: product.cn_name || product.title || sel.styleCode,
    targetId, targetFile, product, baseDate: base, rangeArg: `${toSlash(startDate)}-${toSlash(endDate)}`, paidIds: cleanPaidIds, yearRows, verifyTkFn, runPythonFn,
  });
  const counts = clean.counts || {};
  const summary = `年度补数 ${yearRows.length} 款${skipped.length ? `（跳过数据不可用 ${skipped.length} 款）` : ''}；清洗后定价样本 ${landed.n ?? 0} 款（竞品 ${competitorN}、降级参考 ${(clean.degraded_pool || []).length}、观察 ${(clean.observe_pool || []).length}）；建议价 $${suggested ?? '-'}${reports.reportMeta?.champAnnualAvg ? `（全年均价 $${reports.reportMeta.champAnnualAvg}）` : ''}`;
  ctx.log(summary);

  return {
    summary, workdir: workDir, complete, suggestPrice: suggested,
    pricing: {
      source: 'echotik-tk-combined',
      rows: competitorRows,
      stats,
      step2: {
        suggest_price: suggested, landed_p25: landed.landed_p25, landed_p50: landed.landed_p50, landed_p75: landed.landed_p75,
        n: landed.n, n_free: landed.n_free, n_paid: landed.n_paid, ship_estimate: landed.ship_estimate, ship_fallback_n: landed.ship_fallback_n,
        hero: landed.hero_including_target, hero_excluding_target: landed.hero_excluding_target,
        anchor_source: landed.anchor_source, self_validation_warning: landed.self_validation_warning,
        annual_avg_price: reports.reportMeta?.champAnnualAvg ?? null,
        season: reports.reportMeta?.season || null,
      },
      clean: {
        counts, with_target_stats: clean.with_target_stats, excl_target_stats: clean.excl_target_stats,
        degraded_n: (clean.degraded_pool || []).length, observe_n: (clean.observe_pool || []).length, fence: clean.fence || {},
      },
      recall: {
        pool: mergedPoolRows.length, candidates: total, observe: cand.n_observe ?? 0, excluded: (cand.excluded || []).length,
        baseDate: base, startDate, endDate, days, annualFetched: fetched, annualReused: reused, shippingMissing,
        yearSkipped: skipped.length, skipped: skipped.slice(0, 50),
        paidIds: cleanPaidIds,
        tkVerified: tkVerifySummary.fetched + tkVerifySummary.reused,
      },
      reports: {
        pricingHtml: Boolean(reports.reportHtmlPath),
        funnelHtml: Boolean(reports.funnelHtmlPath),
      },
      workdir: workDir, jobId: ctx.job.id, collectedAt: new Date().toISOString(),
    },
  };
}
