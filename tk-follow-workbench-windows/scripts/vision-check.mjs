#!/usr/bin/env node
// 看图打标测试：按工作台现在的做法（标题优先 + 品类标签库）打 10 款真实商品，看准不准、快不快。
//
// 用仓库里带的 10 张真实 TikTok 连衣裙图（scripts/vision-check/），每张图问两种方式，提示词和工作台打标完全一样：
//   只看图     —— 不给标题，所有看图的轴都让模型判：看模型单凭图的能力
//   标题优先   —— 工作台的做法：标题里写明的轴直接用标题，标题没写的才让模型看图补，模型拿不准的复核一轮
// 只算图上看得清的轴（颜色、图案、领口、裙型、袖型），答案见 scripts/vision-check/cases.json。
// 报告会分开算“标题直接定下的判断”和“模型补的判断”各对了多少：前者错了说明标签库的关键词要改，后者错了说明模型看图要加强。
//
//   双击 deploy/windows/测试看图打标.bat 即可；或者
//   node --env-file=.env scripts/vision-check.mjs [--open] [--modes image,real] [--cases 01,03] [--no-recheck] [--taxonomy dress]
//
// 结果写到 logs/vision-check-时间.html（自带图片，可以直接发给别人看）和同名 .json（不含任何 Key）。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { loadConfig, APP_DIR } from '../src/config.mjs';
import { createLlm } from '../src/providers/llm.mjs';
import { toJpeg } from '../src/providers/fetch-image.mjs';
import { planFields, visionSystemPrompt, visionUserText, visionSchema, parseVisionTags, tagFromText, mergeTags, recheckPlan, flatAxes, textSettled } from '../src/domain/tagging.mjs';
import { createTaxonomyRegistry } from '../src/domain/taxonomy.mjs';

const DIR = join(APP_DIR, 'scripts', 'vision-check');
const MODES = {
  image: { label: '只看图', note: '不给标题，所有轴都让模型看' },
  real: { label: '标题优先', note: '工作台的做法：标题定下的直接用，没写的模型看图补' },
};
const SOURCE = { text: '题', default: '题', both: '题', vision: '模', recheck: '复' };

export function parseArgs(argv) {
  const opt = { open: false, modes: Object.keys(MODES), cases: null, recheck: null, taxonomy: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--open') opt.open = true;
    else if (a === '--no-recheck') opt.recheck = false;
    else if (a === '--modes') opt.modes = String(argv[++i] || '').split(',').map((s) => s.trim()).filter((m) => MODES[m]);
    else if (a === '--cases') opt.cases = String(argv[++i] || '').split(',').map((s) => s.trim().padStart(2, '0')).filter(Boolean);
    else if (a === '--taxonomy') opt.taxonomy = String(argv[++i] || '').trim();
    else if (a === '-h' || a === '--help') opt.help = true;
  }
  if (!opt.modes.length) opt.modes = Object.keys(MODES);
  return opt;
}

const NO_TITLE = '（没有标题，只看图）';
const pct = (n, d) => (d ? `${Math.round((n / d) * 100)}%` : '—');
const short = (s, n = 120) => String(s ?? '').replace(/\s+/g, ' ').slice(0, n);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
const avg = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

/** 问一款：和工作台 tagItems 一样的提示词、schema、温度；模型拿不准的复核一轮。 */
export async function runOne({ llm, config, c, mode, recheck, images, tx }) {
  const title = mode === 'real' ? c.title : '';
  const text = mode === 'real' ? tagFromText(title, '', tx) : { all: {}, axes: {}, rulers: {}, extra: {}, decorations: [] };
  const fields = planFields(text, { tx, all: mode === 'image' });
  const system = visionSystemPrompt(tx);
  const ask = async (imageUrl, prompt, keys, maxTokens) => {
    const content = [{ type: 'image_url', image_url: { url: imageUrl, detail: 'low' } }, { type: 'text', text: prompt }];
    const started = Date.now();
    const reply = await llm.chat([{ role: 'system', content: system }, { role: 'user', content }], { vision: true, json: true, schema: visionSchema(keys, { tx, text }), maxTokens, temperature: 0.1 });
    const parsed = parseVisionTags(reply.json, tx, keys);
    if (!parsed.keys.length && keys.some((k) => tx.keys[k])) throw new Error(`模型没按格式返回：${short(reply.text, 160)}`);
    return { parsed, reply, seconds: (Date.now() - started) / 1000 };
  };
  const first = await ask(images.small, visionUserText({ title: title || NO_TITLE, text, fields, tx }), fields, config.vlm.maxTokens);
  let merged = mergeTags(text, first.parsed, {}, null, tx);
  let re = null;
  const plan = recheck ? recheckPlan(merged, tx) : [];
  if (plan.length) {
    const keys = [...plan.map((p) => p.key), 'u'];
    const second = await ask(images.large, visionUserText({ title: title || NO_TITLE, recheck: plan, tx }), keys, 80);
    merged = mergeTags(text, first.parsed, {}, second.parsed, tx);
    re = { plan: plan.map((p) => `${tx.axes[p.axis]?.label || p.axis}：${p.note}`), axes: flatAxes(second.parsed), seconds: second.seconds, outputTokens: second.reply.outputTokens || 0, raw: short(second.reply.text, 300) };
  }
  // 值从哪来：没问模型的轴算“标题定下”；问了模型的（含标题给了候选/弱线索的）算“模型”；复核轮改过的算“复核”
  const sources = Object.fromEntries(Object.entries(merged.axes).map(([a, e]) => [a, e.source === 'recheck' ? 'recheck' : fields.includes(tx.keyOf[a]) ? 'vision' : 'text']));
  return {
    id: c.id, mode, title,
    asked: fields.filter((k) => tx.keys[k]),
    textAxes: Object.fromEntries(Object.entries(text.all || {}).filter(([, e]) => textSettled(e)).map(([a, e]) => [a, e.value])),
    candidates: Object.fromEntries(Object.entries(text.all || {}).filter(([, e]) => e.candidates).map(([a, e]) => [a, e.candidates])),
    first: flatAxes(first.parsed), unsure: first.parsed.unsure,
    final: flatAxes(merged), sources, review: merged.review,
    seconds: first.seconds, outputTokens: first.reply.outputTokens || 0, tokensPerSecond: first.reply.tokensPerSecond || null,
    raw: short(first.reply.text, 400),
    recheck: re,
  };
}

/** 打分：只算 truth 里有的轴。标题优先这一组按来源分开算：标题定下的、模型补的。 */
export function score(cases, results, modes, tx) {
  const axes = [...new Set(cases.flatMap((c) => Object.keys(c.truth)))];
  const blank = () => ({ ok: 0, n: 0 });
  const s = { modes: {}, axes: {}, keyword: { covered: 0, ok: 0, n: 0, wrong: [] }, bySource: { title: blank(), model: blank() }, cells: {}, asked: [] };
  for (const m of modes) { s.modes[m] = { final: blank(), errors: 0, seconds: [], tokens: [], rechecks: 0 }; s.axes[m] = Object.fromEntries(axes.map((a) => [a, blank()])); }
  for (const c of cases) {
    const text = tagFromText(c.title, '', tx);
    for (const [axis, ok] of Object.entries(c.truth)) {
      s.keyword.n++;
      const e = text.all[axis];
      if (textSettled(e)) { s.keyword.covered++; if (ok.includes(e.value)) s.keyword.ok++; else s.keyword.wrong.push({ id: c.id, axis, value: e.value, hit: e.hit || '', truth: ok }); }
    }
    for (const m of modes) {
      const r = results.find((x) => x.id === c.id && x.mode === m);
      const M = s.modes[m];
      if (!r || r.error) { M.errors++; continue; }
      M.seconds.push(r.seconds); M.tokens.push(r.outputTokens);
      if (r.recheck) M.rechecks++;
      if (m === 'real') s.asked.push(r.asked.length);
      for (const [axis, ok] of Object.entries(c.truth)) {
        const value = r.final[axis] || '';
        const good = ok.includes(value);
        M.final.n++; s.axes[m][axis].n++;
        if (good) { M.final.ok++; s.axes[m][axis].ok++; }
        const src = SOURCE[r.sources?.[axis]] || '';
        if (m === 'real' && src) { const b = src === '题' ? s.bySource.title : s.bySource.model; b.n++; if (good) b.ok++; }
        s.cells[`${c.id}|${m}|${axis}`] = { truth: ok, value, ok: good, src, candidates: r.candidates?.[axis] || null };
      }
    }
  }
  return s;
}

/** 根据分数给结论和建议（中文，直接给人看）。 */
export function verdict(s, { allAxes = 18 } = {}) {
  const lines = [];
  const acc = (m) => (s.modes[m]?.final.n ? s.modes[m].final.ok / s.modes[m].final.n : null);
  const real = acc('real');
  const img = acc('image');
  let level = 'unknown';
  if (real != null) {
    level = real >= 0.85 ? 'good' : real >= 0.7 ? 'mixed' : 'bad';
    lines.push(`${level === 'good' ? '✓' : level === 'mixed' ? '△' : '✗'} 标题优先（工作台的做法）最后入库的准确率 ${pct(s.modes.real.final.ok, s.modes.real.final.n)}${img != null ? `；只看图 ${pct(s.modes.image.final.ok, s.modes.image.final.n)}` : ''}。`);
    const t = s.bySource.title;
    const v = s.bySource.model;
    lines.push(`标题直接定下的判断 ${t.n} 个，对 ${t.ok} 个（${pct(t.ok, t.n)}）；模型看图补的 ${v.n} 个，对 ${v.ok} 个（${pct(v.ok, v.n)}）。`);
    if (s.asked.length) lines.push(`每款平均只让模型看 ${avg(s.asked).toFixed(1)} 个轴（全问是 ${allAxes} 个），输出越短越快。`);
    if (s.keyword.wrong.length) lines.push(`标题关键词取错 ${s.keyword.wrong.length} 处：${s.keyword.wrong.map((w) => `${w.id} ${w.axis} 取成了 ${w.value}（${w.hit}），应为 ${w.truth.join('/')}`).join('；')}。可以在「标签库」页改关键词。`);
    if (v.n && v.ok / v.n < 0.7) lines.push(`模型看图补的判断只对了 ${pct(v.ok, v.n)}：可以把 VLM_IMAGE_SIDE 调到 896 或 1024 再测一次，或换看图更强的模型。`);
  } else if (img != null) {
    level = img >= 0.8 ? 'good' : img >= 0.6 ? 'mixed' : 'bad';
    lines.push(`只看图准确率 ${pct(s.modes.image.final.ok, s.modes.image.final.n)}。`);
  }
  if (img != null && img < 0.6) lines.push(`只看图的准确率只有 ${pct(s.modes.image.final.ok, s.modes.image.final.n)}：这个模型看图能力偏弱，标题没写的轴容易判错。`);
  return { level, lines };
}

function htmlReport({ meta, cases, results, s, v, modes, thumbs, label }) {
  const axes = [...new Set(cases.flatMap((c) => Object.keys(c.truth)))];
  const card = (k, value, sub) => `<div class="card"><div class="k">${esc(k)}</div><div class="v">${esc(value)}</div><div class="s">${esc(sub)}</div></div>`;
  const cards = modes.map((m) => card(`${MODES[m].label}·准确率`, pct(s.modes[m].final.ok, s.modes[m].final.n), `${s.modes[m].final.ok}/${s.modes[m].final.n}${s.modes[m].errors ? `，${s.modes[m].errors} 款出错` : ''}`)).join('')
    + (s.bySource.title.n ? card('标题定下的判断', pct(s.bySource.title.ok, s.bySource.title.n), `${s.bySource.title.ok}/${s.bySource.title.n}`) : '')
    + (s.bySource.model.n ? card('模型补的判断', pct(s.bySource.model.ok, s.bySource.model.n), `${s.bySource.model.ok}/${s.bySource.model.n}`) : '')
    + (s.asked.length ? card('每款问模型几个轴', avg(s.asked).toFixed(1), `全问是 ${meta.allAxes} 个`) : '');
  const axisRows = axes.map((a) => `<tr><th>${esc(label(a))}</th>${modes.map((m) => `<td>${pct(s.axes[m][a].ok, s.axes[m][a].n)} <span class="muted">${s.axes[m][a].ok}/${s.axes[m][a].n}</span></td>`).join('')}</tr>`).join('');
  const cellHtml = (cell) => {
    if (!cell) return '<td class="na">—</td>';
    return `<td class="${cell.ok ? 'ok' : 'bad'}">${esc(cell.value || '（空）')} <b>${cell.ok ? '✓' : '✗'}</b>${cell.src ? ` <span class="src">${esc(cell.src)}</span>` : ''}${cell.candidates ? `<div class="muted small">候选 ${esc(cell.candidates.join('/'))}</div>` : ''}</td>`;
  };
  const caseCards = cases.map((c) => {
    const rows = Object.entries(c.truth).map(([a, ok]) => `<tr><th>${esc(label(a))}</th><td class="truth">${esc(ok.join(' / '))}</td>${modes.map((m) => cellHtml(s.cells[`${c.id}|${m}|${a}`])).join('')}</tr>`).join('');
    const details = modes.map((m) => {
      const r = results.find((x) => x.id === c.id && x.mode === m);
      if (!r) return '';
      if (r.error) return `<p><b>${esc(MODES[m].label)}</b>：<span class="bad-t">出错 ${esc(r.error)}</span></p>`;
      return `<p><b>${esc(MODES[m].label)}</b>（${r.seconds.toFixed(1)} 秒，${r.outputTokens} token，问了 ${r.asked.length} 个轴${r.unsure?.length ? `，拿不准：${esc(r.unsure.map(label).join('、'))}` : ''}）<br><code>${esc(r.raw)}</code>${r.recheck ? `<br>复核：${esc(r.recheck.plan.join('；'))} → <code>${esc(r.recheck.raw)}</code>` : ''}</p>`;
    }).join('');
    return `<section class="case"><div class="pic">${thumbs[c.id] ? `<img src="${thumbs[c.id]}" alt="${esc(c.brief)}">` : ''}</div><div class="body">
<h3>${esc(c.id)} · ${esc(c.brief)}</h3>
<p class="t"><span class="tag">标题</span>${esc(c.title)}</p>
<div class="grid-wrap"><table class="grid"><tr><th></th><th>正确答案</th>${modes.map((m) => `<th>${esc(MODES[m].label)}</th>`).join('')}</tr>${rows}</table></div>
<details><summary>模型原始输出</summary>${details}</details></div></section>`;
  }).join('');
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>看图打标测试</title>
<style>
:root{--bg:#f7f7f5;--fg:#1d1d1f;--muted:#6e6e73;--card:#fff;--line:#e3e3e0;--ok:#e6f4ea;--okfg:#1e6b35;--bad:#fde8e8;--badfg:#9b1c1c;--accent:#3b5bdb}
@media (prefers-color-scheme:dark){:root{--bg:#161618;--fg:#ececef;--muted:#9a9aa1;--card:#1f1f22;--line:#33333a;--ok:#16301f;--okfg:#8fd8a5;--bad:#3a1a1a;--badfg:#f3a5a5;--accent:#8ea5ff}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC","Helvetica Neue",sans-serif}
main{max-width:1080px;margin:0 auto;padding:24px 16px 64px}h1{font-size:22px;margin:0 0 4px}h2{font-size:17px;margin:28px 0 10px}h3{font-size:15px;margin:0 0 6px}
.muted,.meta{color:var(--muted)}.meta{font-size:13px}.small{font-size:11.5px}
.verdict{background:var(--card);border:1px solid var(--line);border-left:4px solid var(--accent);border-radius:8px;padding:12px 16px;margin:16px 0}.verdict p{margin:4px 0}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px}.card{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:10px 12px}.card .k{color:var(--muted);font-size:12px}.card .v{font-size:24px;font-weight:600}.card .s{color:var(--muted);font-size:12px}
table{border-collapse:collapse;width:100%}th,td{border-bottom:1px solid var(--line);padding:5px 8px;text-align:left;vertical-align:top}th{font-weight:600;white-space:nowrap}
.axes{background:var(--card);border:1px solid var(--line);border-radius:8px;overflow-x:auto}
.case{display:flex;gap:16px;background:var(--card);border:1px solid var(--line);border-radius:8px;padding:14px;margin:12px 0}.pic{flex:0 0 180px}.pic img{width:180px;border-radius:6px;display:block}.body{flex:1;min-width:0}
.t{margin:2px 0;font-size:12.5px;color:var(--muted);overflow-wrap:anywhere}.tag{display:inline-block;font-size:11px;padding:0 6px;margin-right:6px;border-radius:4px;background:var(--ok);color:var(--okfg)}
.grid{margin-top:8px;font-size:13px}.grid-wrap{overflow-x:auto}td.ok{background:var(--ok);color:var(--okfg)}td.bad{background:var(--bad);color:var(--badfg)}td.truth{font-weight:600}td.na{color:var(--muted)}
.src{display:inline-block;font-size:11px;padding:0 4px;border-radius:3px;border:1px solid currentColor;opacity:.8}
details{margin-top:8px;font-size:12.5px}code{font:12px ui-monospace,Menlo,monospace;overflow-wrap:anywhere}.bad-t{color:var(--badfg)}
@media (max-width:640px){.case{flex-direction:column}.pic{flex:none}.pic img{width:100%;max-width:280px}.body{overflow-x:auto}}
</style></head><body><main>
<h1>看图打标测试：标题优先 + 模型看图补</h1>
<div class="meta">${esc(meta.at)} · 标签库「${esc(meta.taxonomy)}」· 模型 ${esc(meta.model)} · 接口 ${esc(meta.api)} · 并发 ${meta.concurrency} · 图片长边 ${meta.imageSide}px · 共问 ${meta.calls} 次，用时 ${meta.wallSeconds.toFixed(0)} 秒，平均每次 ${meta.avgSeconds.toFixed(1)} 秒、输出 ${Math.round(meta.avgTokens)} token</div>
<div class="verdict">${v.lines.map((l) => `<p>${esc(l)}</p>`).join('')}</div>
<div class="cards">${cards}</div>
<h2>分轴准确率（最后入库的值）</h2>
<div class="axes"><table><tr><th></th>${modes.map((m) => `<th>${esc(MODES[m].label)}<br><span class="muted">${esc(MODES[m].note)}</span></th>`).join('')}</tr>${axisRows}</table></div>
<h2>逐款明细</h2>
<p class="muted">每格右边的小字是这个值从哪来：题 = 标题直接定下，模 = 模型看图，复 = 复核轮。</p>
${caseCards}
</main></body></html>`;
}

async function main() {
  const opt = parseArgs(process.argv.slice(2));
  if (opt.help) { console.log(readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(1, 15).join('\n')); return; }
  const config = loadConfig(process.env);
  const recheck = opt.recheck ?? config.vlm.recheck;
  const llm = createLlm(config.llm);
  const L = config.llm;
  const tx = createTaxonomyRegistry({ userDir: join(config.dataDir, 'taxonomies') }).resolve({ id: opt.taxonomy || 'dress' });
  const label = (a) => tx.axes[a]?.label || a;
  console.log(`看图打标测试：标题优先 + 模型看图补（标签库「${tx.name}」）`);
  if (!llm.visionConfigured) {
    console.log('\n✗ .env 里还没配看图模型（VLM_MODEL / LLM_MODEL、LLM_BASE_URL）。照 docs/真机核对清单.md 第 3 节填好再跑。');
    process.exitCode = 2;
    return;
  }
  const data = JSON.parse(readFileSync(join(DIR, 'cases.json'), 'utf8'));
  const cases = data.cases.filter((c) => !opt.cases || opt.cases.includes(c.id));
  const modes = opt.modes;
  const api = llm.visionApi?.() || L.api;
  const allAxes = planFields({}, { tx, all: true }).filter((k) => tx.keys[k]).length;
  console.log(`模型 ${L.visionModel}（${api === 'lmstudio' ? 'LM Studio 原生接口' : 'OpenAI 兼容接口'}），并发 ${L.concurrency}，思考 ${L.reasoning || '模型默认'}，图片长边 ${config.vlm.imageSide}px${recheck ? '，拿不准的复核一轮' : ''}`);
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
  const total = tasks.length;
  const results = [];
  const started = Date.now();
  let done = 0;
  let failures = 0;
  let aborted = '';
  const width = String(total).length;
  const mark = (c, r) => Object.entries(c.truth).map(([a, ok]) => `${label(a)}${ok.includes(r.final[a]) ? '✓' : '✗'}${r.mode === 'real' ? SOURCE[r.sources?.[a]] || '' : ''}`).join(' ');
  const worker = async () => {
    while (tasks.length && !aborted) {
      const { c, mode } = tasks.shift();
      try {
        const r = await runOne({ llm, config, c, mode, recheck, images: images[c.id], tx });
        results.push(r);
        done++;
        const extra = r.recheck ? `  复核 ${r.recheck.plan.length} 轴` : '';
        console.log(`  [${String(done).padStart(width)}/${total}] ${c.id} ${MODES[mode].label.padEnd(4, '　')} ${r.seconds.toFixed(1).padStart(5)}s ${String(r.outputTokens).padStart(4)} tok  问 ${String(r.asked.length).padStart(2)} 轴  ${mark(c, r)}${extra}`);
      } catch (error) {
        results.push({ id: c.id, mode, error: short(error.message, 300) });
        done++; failures++;
        console.log(`  [${String(done).padStart(width)}/${total}] ${c.id} ${MODES[mode].label} ✗ 出错：${short(error.message, 160)}`);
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

  const s = score(cases, results, modes, tx);
  const v = verdict(s, { allAxes });
  const ok = results.filter((r) => !r.error);
  const meta = {
    at: new Date().toLocaleString('zh-CN', { hour12: false }), taxonomy: tx.name, model: L.visionModel, api, concurrency: L.concurrency, imageSide: config.vlm.imageSide, allAxes,
    calls: ok.length + ok.filter((r) => r.recheck).length, wallSeconds, avgSeconds: avg(ok.map((r) => r.seconds)), avgTokens: avg(ok.map((r) => r.outputTokens)),
  };
  const speed = (m) => { const rs = ok.filter((r) => r.mode === m); return rs.length ? `平均 ${avg(rs.map((r) => r.seconds)).toFixed(1)} 秒、${Math.round(avg(rs.map((r) => r.outputTokens)))} token` : ''; };

  console.log('\n结果（只算图上看得清的轴，最后入库的值）');
  for (const m of modes) {
    const M = s.modes[m];
    console.log(`  ${MODES[m].label.padEnd(4, '　')}  准确率 ${pct(M.final.ok, M.final.n).padStart(4)}（${M.final.ok}/${M.final.n}）  ${speed(m)}${M.rechecks ? `；复核 ${M.rechecks} 款` : ''}${M.errors ? `；${M.errors} 次出错` : ''}`);
  }
  if (s.bySource.title.n || s.bySource.model.n) console.log(`  其中 标题定下 ${s.bySource.title.ok}/${s.bySource.title.n}（${pct(s.bySource.title.ok, s.bySource.title.n)}），模型补 ${s.bySource.model.ok}/${s.bySource.model.n}（${pct(s.bySource.model.ok, s.bySource.model.n)}）`);
  const axes = Object.keys(s.axes[modes[0]] || {});
  console.log(`\n分轴：${modes.map((m) => MODES[m].label).join(' / ')}`);
  for (const a of axes) console.log(`  ${label(a).padEnd(4, '　')}  ${modes.map((m) => pct(s.axes[m][a].ok, s.axes[m][a].n).padStart(5)).join('  ')}`);
  console.log(`\n速度：共问 ${meta.calls} 次，用时 ${wallSeconds.toFixed(0)} 秒`);
  console.log('\n结论');
  for (const line of v.lines) console.log(`  ${line}`);

  const logDir = config.logDir;
  mkdirSync(logDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const base = join(logDir, `vision-check-${stamp}`);
  writeFileSync(`${base}.json`, JSON.stringify({ meta, summary: { modes: Object.fromEntries(modes.map((m) => [m, { final: s.modes[m].final, errors: s.modes[m].errors, rechecks: s.modes[m].rechecks }])), axes: s.axes, bySource: s.bySource, keyword: s.keyword }, verdict: v, results }, null, 2));
  writeFileSync(`${base}.html`, htmlReport({ meta, cases, results, s, v, modes, thumbs, label }));
  console.log(`\n报告：${base}.html`);
  console.log(`数据：${base}.json（不含 Key，可以直接发回来）`);
  if (opt.open && process.platform === 'darwin') execFile('open', [`${base}.html`], () => {});
  if (opt.open && process.platform === 'win32') execFile('explorer.exe', [`${base}.html`], () => {});
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('vision-check.mjs')) {
  main().catch((error) => { console.error(`\n✗ ${error.stack || error.message}`); process.exitCode = 1; });
}
