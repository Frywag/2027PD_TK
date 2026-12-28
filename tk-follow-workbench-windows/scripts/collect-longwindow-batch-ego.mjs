// 原流程阶段④ Ego桥接：按候选顺序批量补366天汇总/趋势/详情运费，逐款断点落盘。
// 原Python日期、趋势解析及下游字段保留；不改商业门槛或定价规则。
import { readFileSync, writeFileSync, existsSync, statSync, renameSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createEgoAdapter } from '../src/providers/ego-adapter.mjs';
import { parseNumber } from '../src/domain/products.mjs';
import { legacyParse, buildLongwindow } from './collect-longwindow-ego.mjs';
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export function parseFreight(page) {
  if (!page || page.status !== 200) return { ship_amount: null, is_free_shipping: null, display: '', source: '详情页失败' };
  const raw = String(page.shipping || '').trim();
  if (/包邮|免运费|免费/i.test(raw)) return { ship_amount: 0, is_free_shipping: 1, display: '包邮', source: '详情页SSR' };
  const m = raw.match(/([0-9]+(?:\.[0-9]+)?)/);
  if (m) return { ship_amount: Number(m[1]), is_free_shipping: 0, display: '$' + Number(m[1]).toFixed(2), source: '详情页SSR' };
  return { ship_amount: null, is_free_shipping: null, display: '', source: '详情页SSR未识别' };
}
export function mergeBatchRow(candidate, item, window, trend, capturedAt) {
  const response = { ok: true, productId: item.productId, window: item.window, overview: item.overview, trend: item.trend };
  const report = buildLongwindow(candidate, response, window, trend, capturedAt);
  const row = report.rows[0];
  let freight = parseFreight(item.freight?.page || item.freight);
  // 与原流程一致：详情页抓不到时，才回退列表行自带的真实运费字段；绝不将未知置零。
  if (freight.ship_amount == null) {
    const raw = candidate._raw || {};
    const sourceValue = raw.shipping_price ?? candidate.shipping_price ?? '';
    const sourceFlag = raw.is_free_shipping ?? candidate.is_free_shipping;
    if (sourceFlag === 1 || sourceFlag === '1' || sourceFlag === true || sourceFlag === '包邮') freight = { ship_amount: 0, is_free_shipping: 1, display: '包邮', source: '列表API原始字段（详情页未识别）' };
    else if (sourceValue !== '') freight = { ...parseFreight({ status: 200, shipping: sourceValue }), source: '列表API原始字段（详情页未识别）' };
  }
  Object.assign(row, { ...freight, shipping_verified: freight.ship_amount != null && freight.source === '详情页SSR', ship_display: freight.display, ship_source_detail: freight.source });
  row._raw_freight = item.freight?.page || item.freight || null;
  row.overview_window_verified = false;
  row.request_window_matches_official_pattern = true;
  row.overview_window_note = '日期请求参数与官方日历窗口一致；该商品汇总值未逐款人工核对，平台趋势差异按原始值保留';
  row.trend_note = row.trend_complete ? '' : '平台原始趋势日期边界或汇总校验存在差异，按原值保留并标注';
  return row;
}
export async function collectBatch({ input, out, space, command, python, baseDate, limit = 0, resume = true, ego, now = new Date(), parse = legacyParse }) {
  if (resolve(input).toLowerCase() === resolve(out).toLowerCase()) throw new Error('输出不能覆盖候选输入');
  if (!existsSync(dirname(resolve(out))) || !statSync(dirname(resolve(out))).isDirectory()) throw new Error('输出父目录不存在');
  if (!Number.isInteger(limit) || limit < 0) throw new Error('limit必须为非负整数');
  const inputBuffer = readFileSync(resolve(input));
  const inputHash = createHash('sha256').update(inputBuffer).digest('hex');
  const doc = JSON.parse(inputBuffer.toString('utf8'));
  const rows = doc.rows || [];
  if (!rows.length || rows.some(r => typeof r.id !== 'string' || !/^\d{10,25}$/.test(r.id)) || new Set(rows.map(r => r.id)).size !== rows.length) throw new Error('候选为空、ID无效或重复');
  const bin = python || resolve(root, '.venv/Scripts/python.exe');
  const window = parse(bin, { action: 'window', base_date: baseDate });
  const selected = rows.slice(0, limit > 0 ? limit : rows.length);
  const selectedIds = new Set(selected.map(r => r.id));
  if (existsSync(resolve(out)) && !resume) throw new Error('拒绝覆盖已有结果，请使用续跑');
  const existing = resume && existsSync(resolve(out)) ? JSON.parse(readFileSync(resolve(out), 'utf8')) : { rows: [] };
  if (existing.rows.length && (!existing.window_366d || JSON.stringify(existing.window_366d) !== JSON.stringify(window))) throw new Error('断点日期窗口不一致，拒绝混用');
  if (existing.input_sha256 && existing.input_sha256 !== inputHash) throw new Error('断点输入文件不一致');
  if (existing.rows.some(r => !selectedIds.has(r.id)) || new Set(existing.rows.map(r => r.id)).size !== existing.rows.length) throw new Error('断点商品不属于本轮名单或重复');
  const done = new Map((existing.rows || []).map(r => [String(r.id), r]));
  const adapter = ego || createEgoAdapter({ ...(command ? { command } : {}) });
  const warnings = [...(existing.warnings || [])];
  const failures = [...(existing.failures || [])];
  const startedAt = now.toISOString();
  const save = () => {
    const report = { source: 'EchoTik详情分析接口（Ego页面授权；原Python批量补数）', base_date: window.end_date, window_366d: window, window_note: '原流程自定义366天参数；官方页面同参显示365天，逐日趋势保留服务端实际边界', candidates_source: resolve(input), input_sha256: inputHash, candidate_ids: selected.map(r => r.id), candidate_ids_sha256: createHash('sha256').update(selected.map(r => r.id).join('\\n')).digest('hex'), columns: done.size ? Object.keys([...done.values()][0]) : [], rows: [...done.values()], n: done.size, requested: selected.length, failures, complete: done.size >= selected.length, warnings };
    const target = resolve(out), tmp = target + '.tmp';
    writeFileSync(tmp, JSON.stringify(report, null, 2)); renameSync(tmp, target);
  };
  save();
  for (const candidate of selected) {
    if (done.has(String(candidate.id))) continue;
    let raw;
    try {
      raw = await adapter.echotikLongwindow({ taskSpace: space, background: true, productIds: [String(candidate.id)], startTime: window.start_time, endTime: window.end_time, freight: true });
      const item = raw.items?.[0] || raw;
      const trend = legacyParse(bin, { action: 'trend', raw: item.trend.data });
      const row = mergeBatchRow(candidate, item, window, trend, startedAt);
      done.set(String(candidate.id), row); save();
      console.log(JSON.stringify({ id: candidate.id, q366: row.q366, gmv366: row.gmv366, freight: row.ship_amount, freightSource: row.ship_source_detail, trendComplete: row.trend_complete, done: done.size, total: selected.length }));
      if (done.size < selected.length) await wait(1000);
    } catch (e) {
      failures.push({ id: candidate.id, error: e.message });
      warnings.push(`${candidate.id}: ${e.message}`); save();
      console.error(`停止于 ${candidate.id}: ${e.message}`);
      if (/ECHOTIK_(RATE_LIMITED|QUOTA|LOGIN_REQUIRED|CAPTCHA)/.test(e.message)) break;
      // 普通单款异常也暂停，依赖断点续跑，不跳过关键数据。
      break;
    }
  }
  save();
  return { n: done.size, requested: selected.length, complete: done.size >= selected.length, warnings, out: resolve(out) };
}
export async function main(argv = process.argv.slice(2)) {
  const a = {};
  for (let i = 0; i < argv.length; i += 2) { if (!['--input','--out','--space','--command','--python','--base-date','--limit','--resume'].includes(argv[i]) || !argv[i+1] || a[argv[i]]) throw new Error('参数无效'); a[argv[i]] = argv[i+1]; }
  if (!a['--input'] || !a['--out'] || !a['--space']) throw new Error('缺少input/out/space');
  const r = await collectBatch({ input: a['--input'], out: a['--out'], space: a['--space'], command: a['--command'], python: a['--python'], baseDate: a['--base-date'] || new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai'}).format(new Date()), limit: Number(a['--limit'] || 0), resume: a['--resume'] !== 'false' });
  console.log(JSON.stringify(r));
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main().catch(e => { console.error(e.message); process.exitCode = 1; });
