#!/usr/bin/env node
// Echotik 只读探针（在主机上跑，Ego Lite 要开着、echotik.live 已登录）：
//   node scripts/echotik-probe.mjs > echotik-probe.json
//   node scripts/echotik-probe.mjs --category 842504 --range 90 > echotik-probe.json
// 做什么：在一个名字带 probe 的任务空间里打开 echotik.live/products，看 Ego 有哪些全局函数、
// 页面是不是登录状态、有没有滑块；装上记录请求头的任务包，点一下第 2 页让页面自己发请求，
// 记下请求头的“名字”（不记值）；然后带头调一次 /api/v1/data/products?per_page=5，回报状态码、
// 返回码、字段名和第一行的样子。只读：不输入、不发消息；用完可以手动关掉 tkf-probe 窗口。
// 输出发给维护的人，用来核对 docs/真机核对清单.md 里“未验证”的几条。
//
// 详情页单商品试采（相当于工具包的 `collect --limit 1`，只读、不写数据库）：
//   node scripts/echotik-probe.mjs --detail 1729381234567890123 > detail-trial.json
//   node scripts/echotik-probe.mjs --detail 1729381234567890123 --start 2026-03-01 --end 2026-08-30 --space 5
// 用和后台任务完全相同的脚本（buildDetailScript）读这一款的区间概览、逐日销量和低星优先的评论首页，
// 打印采到的原始数据和按工具包规则会记成的状态（complete / partial）。--space 是 Ego 任务空间编号
// （listTaskSpaces 看到的 id），不填就用名为 tkf-probe 的空间；人在用的空间会被收回（这是人手动跑的）。
import { spawnCli } from '../src/lib/spawn-cli.mjs';
import { echotikKitFactory, echotikGate, triggerPageRequest, readEchotikTable } from '../src/providers/echotik-page.mjs';
import { RESULT_MARKER, parseEgoResult, createEgoAdapter } from '../src/providers/ego-adapter.mjs';
import { DEFAULT_DETAIL_RANGE, validateRange, itemCoverage, rangeDays } from '../src/providers/echotik-detail.mjs';

const args = process.argv.slice(2);
const get = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback; };

if (args.includes('--detail')) {
  const id = String(get('--detail', '')).trim();
  if (!/^\d{15,22}$/.test(id)) { console.error('用法：node scripts/echotik-probe.mjs --detail <15–22 位商品 ID> [--start YYYY-MM-DD --end YYYY-MM-DD --space <空间编号>]'); process.exit(2); }
  const base = get('--base', process.env.ECHOTIK_BASE || 'https://echotik.live').replace(/\/$/, '');
  let range;
  try { range = validateRange(get('--start', DEFAULT_DETAIL_RANGE.start), get('--end', DEFAULT_DETAIL_RANGE.end), { maxDays: Number(process.env.ECHOTIK_DETAIL_MAX_DAYS) || 183 }); } catch (error) { console.error(error.message); process.exit(2); }
  const space = get('--space', '');
  const ego = createEgoAdapter({ command: process.env.EGO_COMMAND || 'ego-browser', echotikBase: base });
  const items = [];
  const logs = [];
  const started = Date.now();
  const out = { at: new Date().toISOString(), productId: id, range: { start: range.start, end: range.end, days: range.days, label: range.label }, space: space || 'tkf-probe' };
  try {
    out.result = await ego.echotikDetail({
      ...(space ? { spaceId: Number(space) } : { taskSpace: 'tkf-probe' }),
      start: range.start, end: range.end, allowClaim: true, finalBatch: true,
      targets: [{ id, url: `${base}/products/${id}`, rank: 1, complete: [], reviewCount: null, touched: false }],
    }, { onItem: (item) => { items.push(item); }, onLog: (event) => { logs.push(event); } });
  } catch (error) {
    out.error = error.message;
  }
  out.elapsedSeconds = Math.round((Date.now() - started) / 1000);
  out.logs = logs;
  out.items = items.map((item) => ({
    ...item,
    // 按工具包规则会记成的状态（真的采集任务里，已经 complete 的不会被改回 partial）
    coverage: itemCoverage(item, { days: rangeDays(range.start, range.end) }),
    dailyDays: item.daily ? item.daily.length : null,
    reviewRows: item.reviews ? (item.reviews.rows || []).length : null,
  }));
  console.log(JSON.stringify(out, null, 2));
  process.exit(out.error ? 1 : 0);
}
const payload = { base: get('--base', 'https://echotik.live'), category: get('--category', ''), categoryParam: get('--category-param', 'product_categories'), range: get('--range', '90'), space: get('--space', 'tkf-probe') };

const script = `
const payload = ${JSON.stringify(payload)};
const out = { at: new Date().toISOString(), payload, functions: {}, steps: [] };
for (const n of ['useOrCreateTaskSpace','listTaskSpaces','profiles','taskSpace','listTabs','switchTab','closeTab','openOrReuseTab','gotoAndWait','pageInfo','js','wait','takeOverTaskSpace','claimTaskSpace']) out.functions[n] = typeof globalThis[n] === 'function' || (() => { try { return typeof eval(n) === 'function'; } catch (_) { return false; } })();
try {
  const task = await useOrCreateTaskSpace(payload.space);
  await takeOverTaskSpace(task.id);
  await openOrReuseTab(payload.base + '/products', { wait: true, timeout: 40 });
  await wait(4);
  out.page = await pageInfo();
  out.gate = await js('(' + ${JSON.stringify(String(echotikGate))} + ')()');
  out.steps.push('opened');
  out.storageKeys = await js('(() => { const keys = []; for (const s of [localStorage, sessionStorage]) for (let i = 0; i < s.length; i++) keys.push(s.key(i)); return keys.slice(0, 60); })()');
  await js('(() => { if (!window.__tkfKit) { window.__tkfKit = (' + ${JSON.stringify(String(echotikKitFactory))} + ')(); } return true; })()');
  out.trigger = await js('(' + ${JSON.stringify(String(triggerPageRequest))} + ')()');
  await wait(3);
  out.headerNames = await js('Object.keys(window.__tkfKit.headers || {})');
  out.headerSource = await js('window.__tkfKit.headerSource');
  out.hasStorageToken = await js('Boolean(window.__tkfKit.storageToken())');
  out.table = await js('(() => { const t = (' + ${JSON.stringify(String(readEchotikTable))} + ')(); return { headers: t.headers, rows: t.rows.slice(0, 2) }; })()');
  out.pagination = await js('[...document.querySelectorAll("[class*=pagination] button, [class*=pagination] li")].slice(0, 12).map((b) => (b.className || "").slice(0, 60) + " | " + (b.innerText || "").trim().slice(0, 10))');
  const params = new URLSearchParams({ page: '1', per_page: '5', order: 'total_sale_nd_cnt', sort: 'desc', dateRange: payload.range });
  if (payload.category) params.set(payload.categoryParam, payload.category);
  const path = '/api/v1/data/products?' + params.toString();
  await js('window.__tkfProbe = null; window.__tkfKit.api(' + JSON.stringify(path) + ', { paceMs: 800 }).then((r) => { window.__tkfProbe = { status: r.status, code: r.code, msg: r.msg, meta: r.meta, n: Array.isArray(r.data) ? r.data.length : null, keys: Array.isArray(r.data) && r.data[0] ? Object.keys(r.data[0]) : [], first: Array.isArray(r.data) && r.data[0] ? JSON.stringify(r.data[0]).slice(0, 1500) : null }; }, (e) => { window.__tkfProbe = { error: String(e && e.message || e) }; })');
  for (let i = 0; i < 30; i++) { const v = await js('window.__tkfProbe'); if (v) { out.api = v; break; } await wait(0.5); }
  out.steps.push('api');
} catch (error) {
  out.error = String(error && error.message || error);
}
cliLog('${RESULT_MARKER}' + JSON.stringify(out));
`;

const child = spawnCli(process.env.EGO_COMMAND || 'ego-browser', ['nodejs'], { stdio: ['pipe', 'pipe', 'pipe'] });
let text = '';
child.stdout.on('data', (c) => { text += c; });
child.stderr.on('data', (c) => { text += c; });
child.on('error', (e) => { console.error(`启动 ego-browser 失败：${e.message}`); process.exit(1); });
child.on('close', () => {
  try { console.log(JSON.stringify(parseEgoResult(text), null, 2)); } catch { console.log(text.slice(-3000)); process.exitCode = 1; }
});
child.stdin.end(script);
