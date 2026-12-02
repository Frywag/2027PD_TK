#!/usr/bin/env node
// Echotik 只读探针（在 Mac 主机上跑，Ego Lite 要开着、echotik.live 已登录）：
//   node scripts/echotik-probe.mjs > echotik-probe.json
//   node scripts/echotik-probe.mjs --category 842504 --range 90 > echotik-probe.json
// 做什么：在一个名字带 probe 的任务空间里打开 echotik.live/products，看 Ego 有哪些全局函数、
// 页面是不是登录状态、有没有滑块；装上记录请求头的任务包，点一下第 2 页让页面自己发请求，
// 记下请求头的“名字”（不记值）；然后带头调一次 /api/v1/data/products?per_page=5，回报状态码、
// 返回码、字段名和第一行的样子。只读：不输入、不发消息；用完可以手动关掉 tkf-probe 窗口。
// 输出发给维护的人，用来核对 docs/真机核对清单.md 里“未验证”的几条。
import { spawn } from 'node:child_process';
import { echotikKitFactory, echotikGate, triggerPageRequest, readEchotikTable } from '../src/providers/echotik-page.mjs';
import { RESULT_MARKER, parseEgoResult } from '../src/providers/ego-adapter.mjs';

const args = process.argv.slice(2);
const get = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback; };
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

const child = spawn(process.env.EGO_COMMAND || 'ego-browser', ['nodejs'], { stdio: ['pipe', 'pipe', 'pipe'] });
let text = '';
child.stdout.on('data', (c) => { text += c; });
child.stderr.on('data', (c) => { text += c; });
child.on('error', (e) => { console.error(`启动 ego-browser 失败：${e.message}`); process.exit(1); });
child.on('close', () => {
  try { console.log(JSON.stringify(parseEgoResult(text), null, 2)); } catch { console.log(text.slice(-3000)); process.exitCode = 1; }
});
child.stdin.end(script);
