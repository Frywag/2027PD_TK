// 第二阶段单款桥接：Ego获取原始响应，日期窗口和趋势聚合复用原Python函数。
// 不执行原采集函数、不连接9222、不补运费、不运行筛选/定价、不写数据库。
import { readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createEgoAdapter } from '../src/providers/ego-adapter.mjs';
import { parseNumber } from '../src/domain/products.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const legacyDir = resolve(root, 'data/skills/echotik-pricing-workflow_20261127_fixed(Echotik的采集skill）/echotik-pricing-workflow/scripts');
// 仅导入纯日期/解析函数；_an_analysis被替换成本地已有响应，不会调用collect或网络。
const helper = `import sys,json,io,contextlib
sys.path.insert(0,sys.argv[1])
import auto_longwindow as old
x=json.load(sys.stdin)
with contextlib.redirect_stdout(io.StringIO()):
    if x['action']=='window':
        s,e,st,et=old.date_window(x['base_date'],366,mode='inclusive')
        out={'start_date':s,'end_date':e,'start_time':st,'end_time':et,'label_days':366}
    else:
        old._an_analysis=lambda *a:(x['raw'], '')
        daily,monthly,raw,err=old.fetch_sales_trend(None,None,'',0,0)
        out={'daily':daily,'monthly':monthly}
print(json.dumps(out,ensure_ascii=False))`;

export function legacyParse(bin, input) {
  const r = spawnSync(bin, ['-c', helper, legacyDir], { input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, PYTHONIOENCODING: 'utf-8' }, timeout: 15000, maxBuffer: 8 * 1024 * 1024, windowsHide: true });
  if (r.error || r.status !== 0) {
    const detail = [r.error?.message, r.stderr, r.stdout, `status=${r.status}`, `signal=${r.signal}`, `bin=${bin}`].filter(Boolean).join(' | ').slice(-800);
    throw new Error('原Python日期/趋势解析失败：' + detail);
  }
  return JSON.parse(r.stdout);
}

export function buildLongwindow(candidate, response, window, trend, capturedAt) {
  if (response.ok === false || response.productId !== candidate.id || response.window?.startTime !== window.start_time || response.window?.endTime !== window.end_time) throw new Error('商品ID或日期窗口不一致');
  for (const key of ['overview', 'trend']) {
    const r = response[key];
    if (!r || r.state !== 'ok' || r.status !== 200 || r.code !== 0 || !Array.isArray(r.data)) throw new Error('长周期响应失败/格式错误：' + key);
  }
  const metrics = {};
  for (const r of response.overview.data) {
    if (r && typeof r.key === 'string') {
      if (Object.hasOwn(metrics, r.key)) throw new Error('汇总指标重复');
      metrics[r.key] = r.value;
    }
  }
  const q = parseNumber(metrics.sales_increment), gmv = parseNumber(metrics.gmv_increment);
  if (q == null || gmv == null || q < 0 || gmv < 0) throw new Error('缺少有效366天销量或销售额，拒绝回退90天/累计值');
  if (!Array.isArray(trend.daily) || !Array.isArray(trend.monthly)) throw new Error('原Python趋势解析格式错误');
  // 必须逐日有明确增量；缺失不能默认为0，13个自然月不代表覆盖超过366天。
  const expected = [];
  for (let day = new Date(window.start_date + 'T00:00:00Z'); day.toISOString().slice(0, 10) <= window.end_date; day.setUTCDate(day.getUTCDate() + 1)) expected.push(day.toISOString().slice(0, 10));
  if (expected.length !== 366 || window.label_days !== 366) throw new Error('非366天窗口');
  const expectedSet = new Set(expected), seen = new Set(), duplicates = [], outside = [];
  for (const r of response.trend.data) {
    if (!r || !String(r.legend || '').includes('日销量')) continue;
    const date = String(r.axis_x || '');
    if (seen.has(date)) duplicates.push(date);
    seen.add(date);
    if (!expectedSet.has(date)) outside.push(date);
  }
  const byDate = new Map(trend.daily.map(r => [r.date, r]));
  const missing = expected.filter(date => !seen.has(date) || parseNumber(byDate.get(date)?.daily_sale_cnt) == null || parseNumber(byDate.get(date)?.daily_sale_cnt) < 0);
  const complete = missing.length === 0 && !duplicates.length && !outside.length;
  const monthlyTotal = trend.monthly.reduce((sum, r) => sum + (parseNumber(r.sale_cnt) ?? 0), 0);
  const sumMatches = complete && Math.abs(monthlyTotal - q) < 0.001;
  const trendComplete = complete && sumMatches;
  const row = {
    ...candidate, q366: q, gmv366: gmv, q, gmv, q90: candidate.q90, gmv90: candidate.gmv90,
    window: '366d-custom-range', window_note: '366天',
    is_free_shipping: null, shipping_price: null, ship_amount: null, shipping_verified: false,
    ship_display: '', ship_source_detail: '本阶段未采集，待详情核验',
    sales_trend_daily: trend.daily, sales_trend_monthly: trend.monthly,
    _raw_overview: response.overview.data, _raw_sales_trend: response.trend.data, _raw_90d: candidate._raw,
    trend_complete: trendComplete, trend_note: trendComplete ? '' : '趋势覆盖或汇总一致性不足，不可当完整年度趋势',
    trend_validation: { expected_days: 366, observed_days: seen.size, missing_dates: missing, duplicate_dates: duplicates, outside_dates: outside, monthly_sum: monthlyTotal, overview_sales: q, sum_matches: sumMatches },
  };
  return {
    source: 'EchoTik详情分析接口（Ego页面授权；原Python日期与趋势解析）', captured_at: capturedAt,
    base_date: window.end_date, window_366d: window, window_note: '北京时间含首尾366个自然日；q/gmv为长周期，q90/gmv90保留发现轨',
    n: 1, requested_ids: [candidate.id], rows: [row], columns: Object.keys(row),
    long_window_collected: true, trend_complete: trendComplete, complete: trendComplete, overview_window_verified: false, pricing_ready: false,
    warnings: ['汇总值按请求的366天参数记录，尚未与官方页面同窗口对账，不等于已核实年度成交数据', '本文件仅为1款候选补数，不是有效竞品或定价结果；未采其余候选', '未核实运费、规格、同款分级或定价锚点；不得直接计算可靠到手价', ...(!trendComplete ? [row.trend_note] : [])],
  };
}

export async function main(argv = process.argv.slice(2), { ego, parse = legacyParse, now = new Date() } = {}) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!['--input', '--id', '--out', '--space', '--command', '--python', '--base-date'].includes(argv[i]) || !argv[i + 1] || args[argv[i]]) throw new Error('参数错误：--input <90天JSON> --id <单款候选ID> --out <新JSON> --space <授权空间> [--python <解释器>] [--base-date YYYY-MM-DD]');
    args[argv[i]] = argv[i + 1];
  }
  if (!args['--input'] || !args['--out'] || !args['--space'] || !/^\d{10,25}$/.test(args['--id'] || '')) throw new Error('必须指定输入、单款ID、输出及已授权空间');
  const input = resolve(args['--input']), output = resolve(args['--out']);
  if (existsSync(output) || input.toLowerCase() === output.toLowerCase()) throw new Error('拒绝覆盖已有文件');
  if (!existsSync(dirname(output)) || !statSync(dirname(output)).isDirectory()) throw new Error('输出父目录不存在');
  const doc = JSON.parse(readFileSync(input, 'utf8'));
  if (doc.date_range_days !== 90 || doc.long_window_collected !== false || !Array.isArray(doc.rows)) throw new Error('输入必须是已确认90天口径候选JSON');
  const candidates = doc.rows.filter(r => r.id === args['--id']);
  if (candidates.length !== 1 || candidates[0].q90 == null || candidates[0].gmv90 == null) throw new Error('候选ID不存在、重复或缺少90天口径');
  const bin = args['--python'] || resolve(root, '.venv/Scripts/python.exe');
  const base = args['--base-date'] || doc.base_date;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(base || '')) throw new Error('基准日缺失或格式无效');
  const window = parse(bin, { action: 'window', base_date: base });
  const adapter = ego || createEgoAdapter({ ...(args['--command'] ? { command: args['--command'] } : {}) });
  const response = await adapter.echotikLongwindow({ taskSpace: args['--space'], background: true, productId: candidates[0].id, startTime: window.start_time, endTime: window.end_time });
  // 接口失败不能通过本地解析伪装成成功。
  if (!response.trend || !Array.isArray(response.trend.data)) throw new Error('缺少原始趋势响应');
  const trend = parse(bin, { action: 'trend', raw: response.trend.data });
  const report = buildLongwindow(candidates[0], response, window, trend, now.toISOString());
  writeFileSync(output, JSON.stringify(report, null, 2), { flag: 'wx' });
  console.log(JSON.stringify({ output, id: candidates[0].id, q366: report.rows[0].q366, gmv366: report.rows[0].gmv366, days: report.rows[0].sales_trend_daily.length, months: report.rows[0].sales_trend_monthly.length, trendComplete: report.trend_complete, pricingReady: false }));
  return report;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main().catch(e => { console.error(e.message); process.exitCode = 1; });
