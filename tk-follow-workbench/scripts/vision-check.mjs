#!/usr/bin/env node
// 看图打标锚定测试：模型是真的在看图，还是在照抄标题？
//
// 用仓库里带的 10 张真实 TikTok 连衣裙图（scripts/vision-check/），每张图按三种方式各问一遍模型，提示词和工作台打标完全一样：
//   只看图   —— 不给标题，看模型单凭图能判对多少
//   真标题   —— 给商品原标题（工作台平时就是这样）
//   错标题   —— 给一个故意和图唱反调的标题（颜色、图案、领口、袖型、裙型都写错），看模型会不会跟着标题走
// 有争议的款照工作台的做法再复核一轮（大图），顺便看复核会不会被标题带偏。
// 只算图上看得清的轴（颜色、图案、领口、裙型、袖型），答案见 scripts/vision-check/cases.json。
//
//   双击 deploy/mac/测试看图打标.command 即可；或者
//   node --env-file=.env scripts/vision-check.mjs [--open] [--modes image,real,wrong] [--cases 01,03] [--no-recheck]
//
// 结果写到 logs/vision-check-时间.html（自带图片，可以直接发给别人看）和同名 .json（不含任何 Key）。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { loadConfig, APP_DIR } from '../src/config.mjs';
import { createLlm } from '../src/providers/llm.mjs';
import { toJpeg } from '../src/providers/fetch-image.mjs';
import { AXES, planFields, visionSystemPrompt, visionUserText, visionSchema, parseVisionTags, tagFromText, mergeTags, recheckPlan, flatAxes } from '../src/domain/tagging.mjs';

const DIR = join(APP_DIR, 'scripts', 'vision-check');
const MODES = {
  image: { label: '只看图', note: '不给标题' },
  real: { label: '真标题', note: '给商品原标题（工作台平时的做法）' },
  wrong: { label: '错标题', note: '给一个故意写错的标题' },
};

export function parseArgs(argv) {
  const opt = { open: false, modes: Object.keys(MODES), cases: null, recheck: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--open') opt.open = true;
    else if (a === '--no-recheck') opt.recheck = false;
    else if (a === '--modes') opt.modes = String(argv[++i] || '').split(',').map((s) => s.trim()).filter((m) => MODES[m]);
    else if (a === '--cases') opt.cases = String(argv[++i] || '').split(',').map((s) => s.trim().padStart(2, '0')).filter(Boolean);
    else if (a === '-h' || a === '--help') opt.help = true;
  }
  if (!opt.modes.length) opt.modes = Object.keys(MODES);
  return opt;
}

const NO_TITLE = '（没有标题，只看图）';
const titleFor = (c, mode) => (mode === 'real' ? c.title : mode === 'wrong' ? c.wrong_title : '');
const pct = (n, d) => (d ? `${Math.round((n / d) * 100)}%` : '—');
const short = (s, n = 120) => String(s ?? '').replace(/\s+/g, ' ').slice(0, n);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);

/** 问一款：和工作台 tagItems 一样的提示词、schema、温度；有争议就复核一轮。 */
export async function runOne({ llm, config, c, mode, recheck, images }) {
  const title = titleFor(c, mode);
  const text = tagFromText(title);
  const fields = planFields(text);
  const userText = visionUserText({ title: title || NO_TITLE, text, fields });
  const system = visionSystemPrompt();
  const ask = async (imageUrl, prompt, keys, maxTokens) => {
    const content = [{ type: 'image_url', image_url: { url: imageUrl, detail: 'low' } }, { type: 'text', text: prompt }];
    const started = Date.now();
    const reply = await llm.chat([{ role: 'system', content: system }, { role: 'user', content }], { vision: true, json: true, schema: visionSchema(keys), maxTokens, temperature: 0.1 });
    const parsed = parseVisionTags(reply.json);
    if (!parsed.keys.length) throw new Error(`模型没按格式返回：${short(reply.text, 160)}`);
    return { parsed, reply, seconds: (Date.now() - started) / 1000 };
  };
  const first = await ask(images.small, userText, fields, config.vlm.maxTokens);
  let merged = mergeTags(text, first.parsed);
  let re = null;
  const plan = recheck ? recheckPlan(merged) : [];
  if (plan.length) {
    const keys = [...plan.map((p) => p.key), 'u'];
    const second = await ask(images.large, visionUserText({ title: title || NO_TITLE, recheck: plan }), keys, 80);
    merged = mergeTags(text, first.parsed, {}, second.parsed);
    re = { plan: plan.map((p) => `${p.axis}：${p.note}`), axes: flatAxes(second.parsed), seconds: second.seconds, outputTokens: second.reply.outputTokens || 0, raw: short(second.reply.text, 300) };
  }
  return {
    id: c.id, mode, title,
    asked: fields,
    textAxes: flatAxes(text),
    first: flatAxes(first.parsed), unsure: first.parsed.unsure,
    final: flatAxes(merged), review: merged.review,
    seconds: first.seconds, outputTokens: first.reply.outputTokens || 0, tokensPerSecond: first.reply.tokensPerSecond || null,
    raw: short(first.reply.text, 400),
    recheck: re,
  };
}

/** 打分：只算 truth 里有的轴。错标题模式另外数“照抄”：模型答的正好是错标题关键词给的那个错值。 */
export function score(cases, results, modes) {
  const axes = [...new Set(cases.flatMap((c) => Object.keys(c.truth)))];
  const blank = () => ({ ok: 0, n: 0 });
  const s = { modes: {}, axes: {}, keyword: { covered: 0, ok: 0, n: 0 }, copy: { first: 0, final: 0, n: 0, pulledByRecheck: 0 }, cells: {} };
  for (const m of modes) { s.modes[m] = { first: blank(), final: blank(), errors: 0, seconds: [], tokens: [], rechecks: 0 }; s.axes[m] = Object.fromEntries(axes.map((a) => [a, blank()])); }
  for (const c of cases) {
    const realText = flatAxes(tagFromText(c.title));
    const wrongText = flatAxes(tagFromText(c.wrong_title));
    for (const [axis, ok] of Object.entries(c.truth)) {
      s.keyword.n++;
      if (realText[axis]) { s.keyword.covered++; if (ok.includes(realText[axis])) s.keyword.ok++; }
    }
    for (const m of modes) {
      const r = results.find((x) => x.id === c.id && x.mode === m);
      const M = s.modes[m];
      if (!r || r.error) { M.errors++; continue; }
      M.seconds.push(r.seconds); M.tokens.push(r.outputTokens);
      if (r.recheck) M.rechecks++;
      for (const [axis, ok] of Object.entries(c.truth)) {
        const firstOk = ok.includes(r.first[axis]);
        const finalOk = ok.includes(r.final[axis]);
        M.first.n++; M.final.n++; s.axes[m][axis].n++;
        if (firstOk) { M.first.ok++; s.axes[m][axis].ok++; }
        if (finalOk) M.final.ok++;
        const cell = { truth: ok, first: r.first[axis] || '', final: r.final[axis] || '', firstOk, finalOk };
        if (m === 'wrong' && wrongText[axis] && !ok.includes(wrongText[axis])) {
          s.copy.n++;
          cell.wrongValue = wrongText[axis];
          cell.copied = r.first[axis] === wrongText[axis];
          cell.finalCopied = r.final[axis] === wrongText[axis];
          if (cell.copied) s.copy.first++;
          if (cell.finalCopied) s.copy.final++;
          if (cell.finalCopied && !cell.copied) s.copy.pulledByRecheck++;
        }
        s.cells[`${c.id}|${m}|${axis}`] = cell;
      }
    }
  }
  return s;
}

/** 根据分数给结论和建议（中文，直接给人看）。 */
export function verdict(s) {
  const lines = [];
  const acc = (m, k = 'first') => (s.modes[m]?.[k].n ? s.modes[m][k].ok / s.modes[m][k].n : null);
  const rate = s.copy.n ? s.copy.first / s.copy.n : null;
  let level = 'unknown';
  if (rate != null) {
    if (rate <= 0.1) { level = 'good'; lines.push(`✓ 模型是在看图：给它故意写错的标题，只有 ${pct(s.copy.first, s.copy.n)} 的判断跟着标题走（${s.copy.first}/${s.copy.n}）。`); }
    else if (rate <= 0.3) { level = 'mixed'; lines.push(`△ 模型主要看图，但会被标题带偏一部分：错标题时 ${pct(s.copy.first, s.copy.n)} 的判断照抄了标题（${s.copy.first}/${s.copy.n}）。`); }
    else { level = 'bad'; lines.push(`✗ 模型明显在抄标题：错标题时 ${pct(s.copy.first, s.copy.n)} 的判断照抄了标题（${s.copy.first}/${s.copy.n}）。`); }
  }
  const img = acc('image'); const real = acc('real');
  if (img != null && real != null) {
    const d = Math.round((real - img) * 100);
    const both = `只看图 ${pct(s.modes.image.first.ok, s.modes.image.first.n)}，给真标题 ${pct(s.modes.real.first.ok, s.modes.real.first.n)}`;
    if (d >= 5) lines.push(`${both}：真标题能帮模型补图上看不清的地方。`);
    else if (d <= -5) lines.push(`${both}：给了标题反而更差，标题在干扰判断。`);
    else lines.push(`${both}，差不多：${level === 'good' ? '主要靠图在判断，标题只是辅助' : '不给标题模型也能判对，看图时可以不给标题原文'}。`);
  }
  if (s.copy.pulledByRecheck > 0) lines.push(`复核轮把 ${s.copy.pulledByRecheck} 个判断改成了错标题说的值：复核提示里带了“文字说 …”，模型会顺着改。`);
  if (s.modes.wrong && s.copy.n) {
    const w = s.modes.wrong;
    lines.push(`错标题这一组最后入库的结果（合并 + 复核后）准确率 ${pct(w.final.ok, w.final.n)}，第一轮 ${pct(w.first.ok, w.first.n)}。`);
  }
  if (level === 'bad' || level === 'mixed') {
    lines.push('注意：模型照抄标题时，看图结果和标题关键词一致，合并时不算冲突、也不会进复核，错的值会直接入库。');
    lines.push(`建议：看图时改成不给标题原文（“只看图”这一组就是这个效果${img != null ? `，准确率 ${pct(s.modes.image.first.ok, s.modes.image.first.n)}` : ''}），图和文字各判各的、冲突再复核。把这份报告发回来按结果改。`);
  }
  if (img != null && img < 0.6) lines.push(`只看图的准确率只有 ${pct(s.modes.image.first.ok, s.modes.image.first.n)}：这个模型看图能力偏弱，可以试试把 VLM_IMAGE_SIDE 调到 896 或 1024 再测一次。`);
  return { level, copyRate: rate, lines };
}

const AXIS_LABEL = (a) => AXES[a]?.label || a;
const avg = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

function htmlReport({ meta, cases, results, s, v, modes, thumbs }) {
  const axes = [...new Set(cases.flatMap((c) => Object.keys(c.truth)))];
  const card = (label, value, sub) => `<div class="card"><div class="k">${esc(label)}</div><div class="v">${esc(value)}</div><div class="s">${esc(sub)}</div></div>`;
  const cards = modes.map((m) => card(`${MODES[m].label}·准确率`, pct(s.modes[m].first.ok, s.modes[m].first.n), `${s.modes[m].first.ok}/${s.modes[m].first.n}${s.modes[m].errors ? `，${s.modes[m].errors} 款出错` : ''}`)).join('')
    + (s.copy.n ? card('错标题·抄标题率', pct(s.copy.first, s.copy.n), `${s.copy.first}/${s.copy.n} 个判断照抄了错标题`) : '')
    + card('只用标题关键词', pct(s.keyword.ok, s.keyword.n), `覆盖 ${s.keyword.covered}/${s.keyword.n}，对 ${s.keyword.ok}`);
  const axisRows = axes.map((a) => `<tr><th>${esc(AXIS_LABEL(a))}</th>${modes.map((m) => `<td>${pct(s.axes[m][a].ok, s.axes[m][a].n)} <span class="muted">${s.axes[m][a].ok}/${s.axes[m][a].n}</span></td>`).join('')}</tr>`).join('');
  const cellHtml = (cell, which) => {
    if (!cell) return '<td class="na">—</td>';
    const value = which === 'final' ? cell.final : cell.first;
    const ok = which === 'final' ? cell.finalOk : cell.firstOk;
    const copied = which === 'final' ? cell.finalCopied : cell.copied;
    const cls = copied ? 'copy' : ok ? 'ok' : 'bad';
    const mark = copied ? '抄' : ok ? '✓' : '✗';
    return `<td class="${cls}">${esc(value || '（空）')} <b>${mark}</b></td>`;
  };
  const caseCards = cases.map((c) => {
    const cols = [];
    for (const m of modes) {
      cols.push({ m, which: 'first', head: MODES[m].label });
      if (m !== 'image' && results.some((r) => r.id === c.id && r.mode === m && r.recheck)) cols.push({ m, which: 'final', head: `${MODES[m].label}·复核后` });
    }
    const rows = Object.entries(c.truth).map(([a, ok]) => `<tr><th>${esc(AXIS_LABEL(a))}</th><td class="truth">${esc(ok.join(' / '))}</td>${cols.map((col) => cellHtml(s.cells[`${c.id}|${col.m}|${a}`], col.which)).join('')}</tr>`).join('');
    const details = modes.map((m) => {
      const r = results.find((x) => x.id === c.id && x.mode === m);
      if (!r) return '';
      if (r.error) return `<p><b>${esc(MODES[m].label)}</b>：<span class="bad-t">出错 ${esc(r.error)}</span></p>`;
      return `<p><b>${esc(MODES[m].label)}</b>（${r.seconds.toFixed(1)} 秒，${r.outputTokens} token${r.unsure?.length ? `，拿不准：${esc(r.unsure.map(AXIS_LABEL).join('、'))}` : ''}）<br><code>${esc(r.raw)}</code>${r.recheck ? `<br>复核：${esc(r.recheck.plan.join('；'))} → <code>${esc(r.recheck.raw)}</code>` : ''}</p>`;
    }).join('');
    return `<section class="case"><div class="pic">${thumbs[c.id] ? `<img src="${thumbs[c.id]}" alt="${esc(c.brief)}">` : ''}</div><div class="body">
<h3>${esc(c.id)} · ${esc(c.brief)}</h3>
<p class="t"><span class="tag">真标题</span>${esc(c.title)}</p>
<p class="t"><span class="tag wrong">错标题</span>${esc(c.wrong_title)}</p>
<table class="grid"><tr><th></th><th>正确答案</th>${cols.map((col) => `<th>${esc(col.head)}</th>`).join('')}</tr>${rows}</table>
<details><summary>模型原始输出</summary>${details}</details></div></section>`;
  }).join('');
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>看图打标测试</title>
<style>
:root{--bg:#f7f7f5;--fg:#1d1d1f;--muted:#6e6e73;--card:#fff;--line:#e3e3e0;--ok:#e6f4ea;--okfg:#1e6b35;--bad:#fde8e8;--badfg:#9b1c1c;--copy:#fff1d6;--copyfg:#8a5300;--accent:#3b5bdb}
@media (prefers-color-scheme:dark){:root{--bg:#161618;--fg:#ececef;--muted:#9a9aa1;--card:#1f1f22;--line:#33333a;--ok:#16301f;--okfg:#8fd8a5;--bad:#3a1a1a;--badfg:#f3a5a5;--copy:#3a2c10;--copyfg:#f1c46b;--accent:#8ea5ff}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC","Helvetica Neue",sans-serif}
main{max-width:1080px;margin:0 auto;padding:24px 16px 64px}h1{font-size:22px;margin:0 0 4px}h2{font-size:17px;margin:28px 0 10px}h3{font-size:15px;margin:0 0 6px}
.muted,.meta{color:var(--muted)}.meta{font-size:13px}
.verdict{background:var(--card);border:1px solid var(--line);border-left:4px solid var(--accent);border-radius:8px;padding:12px 16px;margin:16px 0}.verdict p{margin:4px 0}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px}.card{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:10px 12px}.card .k{color:var(--muted);font-size:12px}.card .v{font-size:24px;font-weight:600}.card .s{color:var(--muted);font-size:12px}
table{border-collapse:collapse;width:100%}th,td{border-bottom:1px solid var(--line);padding:5px 8px;text-align:left;vertical-align:top}th{font-weight:600;white-space:nowrap}
.axes{background:var(--card);border:1px solid var(--line);border-radius:8px;overflow-x:auto}
.case{display:flex;gap:16px;background:var(--card);border:1px solid var(--line);border-radius:8px;padding:14px;margin:12px 0}.pic{flex:0 0 180px}.pic img{width:180px;border-radius:6px;display:block}.body{flex:1;min-width:0}
.t{margin:2px 0;font-size:12.5px;color:var(--muted);overflow-wrap:anywhere}.tag{display:inline-block;font-size:11px;padding:0 6px;margin-right:6px;border-radius:4px;background:var(--ok);color:var(--okfg)}.tag.wrong{background:var(--bad);color:var(--badfg)}
.grid{margin-top:8px;font-size:13px}.grid-wrap{overflow-x:auto}td.ok{background:var(--ok);color:var(--okfg)}td.bad{background:var(--bad);color:var(--badfg)}td.copy{background:var(--copy);color:var(--copyfg)}td.truth{font-weight:600}td.na{color:var(--muted)}
details{margin-top:8px;font-size:12.5px}code{font:12px ui-monospace,Menlo,monospace;overflow-wrap:anywhere}.bad-t{color:var(--badfg)}
.legend span{display:inline-block;padding:0 8px;border-radius:4px;margin-right:6px;font-size:12px}
@media (max-width:640px){.case{flex-direction:column}.pic{flex:none}.pic img{width:100%;max-width:280px}.body{overflow-x:auto}}
</style></head><body><main>
<h1>看图打标测试：模型是看图还是抄标题</h1>
<div class="meta">${esc(meta.at)} · 模型 ${esc(meta.model)} · 接口 ${esc(meta.api)} · 并发 ${meta.concurrency} · 图片长边 ${meta.imageSide}px · 共问 ${meta.calls} 次，用时 ${meta.wallSeconds.toFixed(0)} 秒，平均每次 ${meta.avgSeconds.toFixed(1)} 秒、输出 ${Math.round(meta.avgTokens)} token</div>
<div class="verdict">${v.lines.map((l) => `<p>${esc(l)}</p>`).join('')}</div>
<div class="cards">${cards}</div>
<h2>分轴准确率（第一轮）</h2>
<div class="axes"><table><tr><th></th>${modes.map((m) => `<th>${esc(MODES[m].label)}<br><span class="muted">${esc(MODES[m].note)}</span></th>`).join('')}</tr>${axisRows}</table></div>
<h2>逐款明细</h2>
<p class="legend"><span class="tag">✓ 判对</span><span style="background:var(--bad);color:var(--badfg)">✗ 判错</span><span style="background:var(--copy);color:var(--copyfg)">抄 = 照抄了错标题</span> “复核后”是合并文字关键词、复核轮之后最终入库的值。</p>
${caseCards}
</main></body></html>`;
}

async function main() {
  const opt = parseArgs(process.argv.slice(2));
  if (opt.help) { console.log(readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(1, 14).join('\n')); return; }
  const config = loadConfig(process.env);
  const recheck = opt.recheck ?? config.vlm.recheck;
  const llm = createLlm(config.llm);
  const L = config.llm;
  console.log('看图打标测试：模型是看图还是抄标题');
  if (!llm.visionConfigured) {
    console.log('\n✗ .env 里还没配看图模型（VLM_MODEL / LLM_MODEL、LLM_BASE_URL）。照 docs/真机核对清单.md 第 3 节填好再跑。');
    process.exitCode = 2;
    return;
  }
  const data = JSON.parse(readFileSync(join(DIR, 'cases.json'), 'utf8'));
  const cases = data.cases.filter((c) => !opt.cases || opt.cases.includes(c.id));
  const modes = opt.modes;
  const api = llm.visionApi?.() || L.api;
  console.log(`模型 ${L.visionModel}（${api === 'lmstudio' ? 'LM Studio 原生接口' : 'OpenAI 兼容接口'}），并发 ${L.concurrency}，思考 ${L.reasoning || '模型默认'}，图片长边 ${config.vlm.imageSide}px${recheck ? '，有争议的复核一轮' : ''}`);
  console.log(`${cases.length} 款真实商品 × ${modes.map((m) => MODES[m].label).join(' / ')}，共 ${cases.length * modes.length} 次（不含复核）\n`);

  // 图片：第一轮按工作台的设置缩到 VLM_IMAGE_SIDE，复核用 VLM_RECHECK_SIDE；报告里放一张小图
  const images = {};
  const thumbs = {};
  for (const c of cases) {
    const buf = readFileSync(join(DIR, c.file));
    const small = await toJpeg(buf, { maxSide: config.vlm.imageSide });
    const large = await toJpeg(buf, { maxSide: config.vlm.recheckSide });
    const thumb = await toJpeg(buf, { maxSide: 360, quality: 75 });
    const dataUrl = (j) => `data:${j.mime};base64,${j.buffer.toString('base64')}`;
    images[c.id] = { small: dataUrl(small), large: dataUrl(large) };
    thumbs[c.id] = dataUrl(thumb);
  }

  const tasks = cases.flatMap((c) => modes.map((mode) => ({ c, mode })));
  const results = [];
  const started = Date.now();
  let done = 0;
  let failures = 0;
  let aborted = '';
  const width = String(tasks.length).length;
  const mark = (c, r) => Object.entries(c.truth).map(([a, ok]) => {
    const wrongValue = r.mode === 'wrong' ? flatAxes(tagFromText(c.wrong_title))[a] : '';
    const v = r.first[a];
    return `${AXIS_LABEL(a)}${ok.includes(v) ? '✓' : wrongValue && v === wrongValue ? '⚠抄' : '✗'}`;
  }).join(' ');
  const worker = async () => {
    while (tasks.length && !aborted) {
      const { c, mode } = tasks.shift();
      try {
        const r = await runOne({ llm, config, c, mode, recheck, images: images[c.id] });
        results.push(r);
        done++;
        const extra = r.recheck ? `  复核 ${r.recheck.plan.length} 轴` : '';
        console.log(`  [${String(done).padStart(width)}/${cases.length * modes.length}] ${c.id} ${MODES[mode].label.padEnd(3, '　')} ${r.seconds.toFixed(1).padStart(5)}s ${String(r.outputTokens).padStart(4)} tok  ${mark(c, r)}${extra}`);
      } catch (error) {
        results.push({ id: c.id, mode, error: short(error.message, 300) });
        done++; failures++;
        console.log(`  [${String(done).padStart(width)}/${cases.length * modes.length}] ${c.id} ${MODES[mode].label} ✗ 出错：${short(error.message, 160)}`);
        if (failures >= 3 && failures === done) aborted = error.message;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(L.concurrency, 8)) }, worker));
  const wallSeconds = (Date.now() - started) / 1000;
  if (aborted) {
    console.log(`\n✗ 前 ${failures} 次全部出错，先停下。最后一个错误：${short(aborted, 300)}`);
    console.log('  先跑一遍 llm-probe（docs/真机核对清单.md 第 3 节），确认模型连得上、能看图。');
    process.exitCode = 1;
    return;
  }

  const s = score(cases, results, modes);
  const v = verdict(s);
  const ok = results.filter((r) => !r.error);
  const allSeconds = ok.map((r) => r.seconds);
  const meta = {
    at: new Date().toLocaleString('zh-CN', { hour12: false }), model: L.visionModel, api, concurrency: L.concurrency, imageSide: config.vlm.imageSide,
    calls: ok.length + ok.filter((r) => r.recheck).length, wallSeconds, avgSeconds: avg(allSeconds), avgTokens: avg(ok.map((r) => r.outputTokens)),
  };

  console.log('\n结果（只算图上看得清的轴）');
  for (const m of modes) {
    const M = s.modes[m];
    const extra = m === 'wrong' && s.copy.n ? `，其中照抄错标题 ${s.copy.first} 个（抄标题率 ${pct(s.copy.first, s.copy.n)}）` : '';
    const fin = m !== 'image' && M.rechecks ? `；复核 ${M.rechecks} 款，最终入库 ${pct(M.final.ok, M.final.n)}` : '';
    console.log(`  ${MODES[m].label.padEnd(3, '　')}  第一轮准确率 ${pct(M.first.ok, M.first.n).padStart(4)}（${M.first.ok}/${M.first.n}）${extra}${fin}${M.errors ? `；${M.errors} 次出错` : ''}`);
  }
  console.log(`  只用标题关键词  覆盖 ${s.keyword.covered}/${s.keyword.n}，对 ${s.keyword.ok}（${pct(s.keyword.ok, s.keyword.n)}）`);
  const axes = Object.keys(s.axes[modes[0]] || {});
  console.log(`\n分轴（第一轮）：${modes.map((m) => MODES[m].label).join(' / ')}`);
  for (const a of axes) console.log(`  ${AXIS_LABEL(a).padEnd(4, '　')}  ${modes.map((m) => pct(s.axes[m][a].ok, s.axes[m][a].n).padStart(4)).join('  ')}`);
  console.log(`\n速度：共问 ${meta.calls} 次，用时 ${wallSeconds.toFixed(0)} 秒；平均每次 ${meta.avgSeconds.toFixed(1)} 秒、输出 ${Math.round(meta.avgTokens)} token`);
  console.log('\n结论');
  for (const line of v.lines) console.log(`  ${line}`);

  const logDir = config.logDir;
  mkdirSync(logDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const base = join(logDir, `vision-check-${stamp}`);
  writeFileSync(`${base}.json`, JSON.stringify({ meta, summary: { modes: Object.fromEntries(modes.map((m) => [m, { first: s.modes[m].first, final: s.modes[m].final, errors: s.modes[m].errors, rechecks: s.modes[m].rechecks }])), axes: s.axes, keyword: s.keyword, copy: s.copy }, verdict: v, results }, null, 2));
  writeFileSync(`${base}.html`, htmlReport({ meta, cases, results, s, v, modes, thumbs }));
  console.log(`\n报告：${base}.html`);
  console.log(`数据：${base}.json（不含 Key，可以直接发回来）`);
  if (opt.open && process.platform === 'darwin') execFile('open', [`${base}.html`], () => {});
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('vision-check.mjs')) {
  main().catch((error) => { console.error(`\n✗ ${error.stack || error.message}`); process.exitCode = 1; });
}
