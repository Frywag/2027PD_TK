#!/usr/bin/env node
// 大模型探针：在主机上跑，核对 .env 里配的模型能不能用、怎么关思考、能不能看图、图床能不能用、并发开几路最快。
//
//   cd tk-follow-workbench
//   node --env-file=.env scripts/llm-probe.mjs                      # 全部检查（约 2–5 分钟）
//   node --env-file=.env scripts/llm-probe.mjs --image 商品图.jpg     # 再用一张真实商品图跑一次完整打标
//   node --env-file=.env scripts/llm-probe.mjs --concurrency 1,2,4  # 并发测试的档位（默认 1,2,3）
//   node --env-file=.env scripts/llm-probe.mjs --quick              # 只测连通、关思考、看图，不测并发
//
// 只发很短的请求；结果（不含任何 Key）写到 logs/llm-probe-时间.json，把终端最后的“建议”一段和这个文件发回来即可。
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, crc32 } from 'node:zlib';
import { loadConfig, APP_DIR } from '../src/config.mjs';
import { createLlm, lmstudioOrigin } from '../src/providers/llm.mjs';
import { createImageHost } from '../src/providers/image-host.mjs';
import { downloadImage, toJpeg } from '../src/providers/fetch-image.mjs';
import { planFields, visionSystemPrompt, visionUserText, visionSchema, parseVisionTags, tagFromText, mergeTags } from '../src/domain/tagging.mjs';
import { imageInfo } from '../src/lib/image-info.mjs';

const args = process.argv.slice(2);
const opt = { image: '', levels: [1, 2, 3], quick: false, title: '' };
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--image') opt.image = args[++i] || '';
  else if (args[i] === '--title') opt.title = args[++i] || '';
  else if (args[i] === '--concurrency') opt.levels = String(args[++i] || '').split(',').map(Number).filter((n) => n > 0);
  else if (args[i] === '--quick') opt.quick = true;
  else if (args[i] === '-h' || args[i] === '--help') { console.log(readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(1, 10).join('\n')); process.exit(0); }
}

const config = loadConfig(process.env);
const L = config.llm;
const result = { at: new Date().toISOString(), config: {}, steps: {}, advice: [] };
const ok = (m) => console.log(`  ✓ ${m}`);
const bad = (m) => console.log(`  ✗ ${m}`);
const info = (m) => console.log(`  · ${m}`);
const head = (m) => console.log(`\n${m}`);
const hostOf = (u) => { try { return new URL(u).host; } catch { return u; } };
const auth = (key) => (key ? { Authorization: `Bearer ${key}` } : {});
const short = (s, n = 60) => String(s ?? '').replace(/\s+/g, ' ').slice(0, n);

async function getJson(url, key, timeoutMs = 15_000) {
  const t = Date.now();
  const res = await fetch(url, { headers: auth(key), signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, json, text: text.slice(0, 300), ms: Date.now() - t };
}

async function postJson(url, key, body, timeoutMs = 180_000) {
  const t = Date.now();
  const res = await fetch(url, { method: 'POST', headers: { ...auth(key), 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, json, text: text.slice(0, 400), seconds: (Date.now() - t) / 1000 };
}

/** 测试图：上半红、下半蓝（看模型是不是真的看到了图）。 */
function makeTestPng(w = 256, h = 256) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    const [r, g, b] = y < h / 2 ? [220, 30, 40] : [30, 70, 210];
    for (let x = 0; x < w; x++) raw.set([r, g, b], y * (w * 3 + 1) + 1 + x * 3);
  }
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td) >>> 0); return Buffer.concat([len, td, crc]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const textOf = (j) => {
  if (Array.isArray(j?.output)) return j.output.filter((o) => o.type === 'message').map((o) => (typeof o.content === 'string' ? o.content : '')).join('');
  const c = j?.choices?.[0]?.message?.content;
  return Array.isArray(c) ? c.map((p) => p.text || '').join('') : String(c ?? '');
};
const reasoningOf = (j) => {
  if (j?.stats) return Number(j.stats.reasoning_output_tokens) || 0;
  const m = j?.choices?.[0]?.message || {};
  return Number(j?.usage?.completion_tokens_details?.reasoning_tokens) || ((m.reasoning_content || m.reasoning) ? Math.round(String(m.reasoning_content || m.reasoning).length / 2) : 0);
};
const outTokensOf = (j) => Number(j?.stats?.total_output_tokens) || Number(j?.usage?.completion_tokens) || 0;

// ---------------------------------------------------------------- 0 配置
head('0. .env 里的大模型配置');
const vEp = { api: L.vision.api || L.api, baseUrl: L.vision.baseUrl || L.baseUrl, apiKey: L.vision.apiKey || L.apiKey };
result.config = { api: L.api, host: hostOf(L.baseUrl), model: L.model, visionModel: L.visionModel, visionApi: vEp.api, visionHost: hostOf(vEp.baseUrl), reasoning: L.reasoning, extraBody: L.extraBody, concurrency: L.concurrency, timeoutMs: L.timeoutMs, imageTransport: config.vlm.imageTransport, imageHost: Boolean(config.imageHost.apiKey), keyFilled: Boolean(L.apiKey) };
info(`接口 ${L.api}（${L.api === 'lmstudio' ? 'LM Studio 原生 /api/v1/chat' : 'OpenAI 兼容 /chat/completions'}），地址 ${L.baseUrl}，Key ${L.apiKey ? '已填' : '没填'}`);
info(`文字模型 ${L.model || '（没填）'}；视觉模型 ${L.visionModel || '（没填）'}${vEp.baseUrl !== L.baseUrl ? `，走 ${hostOf(vEp.baseUrl)}` : ''}`);
info(`思考 ${L.reasoning || '模型默认'}；附加字段 ${L.extraBody ? JSON.stringify(L.extraBody) : '无'}；并发 ${L.concurrency}；超时 ${Math.round(L.timeoutMs / 1000)} 秒；图片 ${config.vlm.imageTransport}；图床 ${config.imageHost.apiKey ? '已配置' : '没配置'}`);
if (!L.model) { bad('LLM_MODEL 没填，先在 .env 里填模型名'); process.exit(1); }
if (/^http:\/\//.test(L.baseUrl) && !/^http:\/\/(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|localhost)/.test(L.baseUrl)) info('提示：这是公网 IP 上的明文 http，Key 和图片不加密传输；两台机器在同一个局域网时建议改用内网 IP');

// ---------------------------------------------------------------- 1 连通
head('1. 连通和模型列表');
const origin = lmstudioOrigin(L.baseUrl);
let nativeModel = null;
let modelIds = [];
try {
  const r = await getJson(`${L.baseUrl}/models`, L.apiKey);
  result.steps.models = { status: r.status, ms: r.ms };
  if (r.status === 200) {
    modelIds = (r.json?.data || []).map((m) => m.id);
    ok(`${hostOf(L.baseUrl)} 连通（${r.ms} 毫秒），共 ${modelIds.length} 个模型`);
    if (modelIds.includes(L.model)) ok(`列表里有 ${L.model}`); else bad(`列表里没有 ${L.model}，有：${modelIds.slice(0, 8).join('、')}`);
  } else if (r.status === 401) bad(`HTTP 401：到了服务，但 Key 不对（LLM_API_KEY）。${short(r.text, 120)}`);
  else bad(`HTTP ${r.status}：${short(r.text, 160)}`);
} catch (error) {
  bad(`连不上 ${L.baseUrl}：${error.cause?.code || error.message}。检查 IP、端口、对方防火墙，或两台机器是否在同一网络`);
  result.steps.models = { error: error.cause?.code || error.message };
}
try {
  const r = await getJson(`${origin}/api/v1/models`, L.apiKey);
  if (r.status === 200 && Array.isArray(r.json?.models)) {
    const all = r.json.models;
    const m = all.find((x) => x.key === L.model || x.selected_variant === L.model || (x.variants || []).includes(L.model) || (x.loaded_instances || []).some((i) => i.id === L.model))
      || all.find((x) => L.model.startsWith(`${x.key}@`));
    nativeModel = m || null;
    result.steps.native = { found: Boolean(m), key: m?.key, loaded: (m?.loaded_instances || []).map((i) => ({ id: i.id, parallel: i.config?.parallel, context: i.config?.context_length })), capabilities: m?.capabilities || null };
    if (m) {
      const inst = m.loaded_instances?.[0];
      ok(`LM Studio 原生接口可用：${m.display_name || m.key}${inst ? `，已加载（实例 ${inst.id}，上下文 ${inst.config?.context_length}，并行 ${inst.config?.parallel ?? '未知'}）` : '，但没加载！先在 LM Studio 里加载模型'}`);
      if (m.capabilities?.vision) ok('模型能看图（capabilities.vision = true）'); else bad('模型不能看图（capabilities.vision = false）：看图打标要换带视觉的模型，或让视觉走别的服务（VLM_BASE_URL）');
      const ro = m.capabilities?.reasoning;
      info(`思考选项：${ro ? `${(ro.allowed_options || []).join(' / ')}（默认 ${ro.default}）` : '模型不支持思考设置'}`);
    } else bad(`原生接口里没找到 ${L.model}。已有：${all.map((x) => x.key).slice(0, 8).join('、')}`);
  } else info(`没有 LM Studio 原生接口（${origin}/api/v1/models → HTTP ${r.status}），只能用 OpenAI 兼容接口`);
} catch (error) {
  info(`没有 LM Studio 原生接口（${error.cause?.code || error.message}）`);
}

// ---------------------------------------------------------------- 2 关思考
head('2. 关掉思考（本地模型每吐一个字都要时间，打标必须关）');
const prompt = '用一句中文说明你是谁，不超过 20 个字。';
const variants = [];
if (nativeModel) {
  variants.push({ name: '原生接口 reasoning:"off"', kind: 'native', body: { reasoning: 'off' } });
  variants.push({ name: '原生接口 不传 reasoning（模型默认）', kind: 'native', body: {} });
}
variants.push({ name: 'OpenAI 接口 不加参数', kind: 'openai', body: {} });
variants.push({ name: 'OpenAI 接口 chat_template_kwargs.enable_thinking=false', kind: 'openai', body: { chat_template_kwargs: { enable_thinking: false } }, extra: { chat_template_kwargs: { enable_thinking: false } } });
variants.push({ name: 'OpenAI 接口 提示词末尾 /no_think', kind: 'openai', body: {}, suffix: ' /no_think' });
variants.push({ name: 'OpenAI 接口 reasoning_effort=none', kind: 'openai', body: { reasoning_effort: 'none' }, extra: { reasoning_effort: 'none' } });
result.steps.thinking = [];
for (const v of variants) {
  try {
    const r = v.kind === 'native'
      ? await postJson(`${origin}/api/v1/chat`, L.apiKey, { model: L.model, input: prompt, max_output_tokens: 400, temperature: 0.2, store: false, ...v.body })
      : await postJson(`${L.baseUrl}/chat/completions`, L.apiKey, { model: L.model, messages: [{ role: 'user', content: prompt + (v.suffix || '') }], max_tokens: 400, temperature: 0.2, ...v.body });
    if (r.status !== 200) { bad(`${v.name}：HTTP ${r.status} ${short(r.json?.error?.message || r.json?.error || r.text, 100)}`); result.steps.thinking.push({ ...v, status: r.status }); continue; }
    const reasoning = reasoningOf(r.json);
    const out = outTokensOf(r.json);
    const tps = r.json?.stats?.tokens_per_second || r.json?.timings?.predicted_per_second;
    const content = textOf(r.json);
    // 有的接口把思考吃掉不返回：输出 token 远多于正文的长度，也算在思考
    const hidden = !reasoning && out > Math.max(40, content.length * 2.5) ? out - content.length : 0;
    const row = { name: v.name, kind: v.kind, extra: v.extra || null, suffix: v.suffix || '', body: v.body, seconds: r.seconds, outputTokens: out, reasoningTokens: reasoning || hidden, hiddenReasoning: Boolean(hidden), tokensPerSecond: tps || null, content: short(content, 40) };
    result.steps.thinking.push(row);
    (!row.reasoningTokens && content.trim() ? ok : bad)(`${v.name}：${r.seconds.toFixed(1)} 秒，输出 ${out} token${reasoning ? `（其中思考 ${reasoning}）` : hidden ? `（正文只有 ${content.length} 字，其余约 ${hidden} token 是没返回的思考）` : '，没有思考'}${tps ? `，${tps.toFixed(1)} token/秒` : ''} → “${short(content, 30)}”`);
  } catch (error) {
    bad(`${v.name}：${error.name === 'TimeoutError' ? '超时' : error.message}`);
  }
}
const noThink = result.steps.thinking.filter((r) => r.outputTokens && !r.reasoningTokens && r.content);
const bestNative = noThink.find((r) => r.kind === 'native' && r.body.reasoning === 'off');
// 都能关思考时优先 reasoning_effort=none（第 1 个请求可能带着冷启动，比秒数不准）
const bestOpenai = noThink.find((r) => r.kind === 'openai' && r.body.reasoning_effort === 'none') || noThink.filter((r) => r.kind === 'openai').sort((a, b) => a.seconds - b.seconds)[0];
const genSpeed = result.steps.thinking.find((r) => r.tokensPerSecond)?.tokensPerSecond || null;
if (genSpeed) info(`实测生成速度约 ${genSpeed.toFixed(1)} token/秒`);

// 选定后面测试用的调用方式
let chosen = null;
if (bestNative) chosen = { api: 'lmstudio', reasoning: 'off', extra: null };
// reasoning_effort=none 最好用：工作台用 LLM_REASONING=off 直接传它，不用 LLM_EXTRA_BODY
else if (bestOpenai) chosen = bestOpenai.body.reasoning_effort === 'none' ? { api: 'openai', reasoning: 'off', extra: null } : { api: 'openai', reasoning: '', extra: bestOpenai.extra, suffix: bestOpenai.suffix };
else chosen = { api: nativeModel ? 'lmstudio' : 'openai', reasoning: nativeModel ? 'off' : '', extra: null };
result.chosen = chosen;
const mkLlm = (over = {}) => createLlm({ ...L, api: chosen.api, reasoning: chosen.reasoning, extraBody: chosen.extra, concurrency: 8, timeoutMs: 300_000, vision: { api: L.vision.api || '', baseUrl: L.vision.baseUrl, apiKey: L.vision.apiKey }, ...over });

// ---------------------------------------------------------------- 3 看图
head('3. 看图（测试图：上半红、下半蓝）');
const png = makeTestPng();
const dataUrl = `data:image/png;base64,${png.toString('base64')}`;
const colorQ = '这张图上半部分和下半部分分别是什么颜色？只输出 JSON：{"top":"颜色","bottom":"颜色"}';
const sawColors = (t) => /红/.test(t) && /蓝/.test(t);
result.steps.vision = {};
async function visionTry(name, fn) {
  try {
    const t = Date.now();
    const r = await fn();
    const s = (Date.now() - t) / 1000;
    result.steps.vision[name] = { ok: sawColors(r.text), seconds: s, text: short(r.text, 80) };
    (sawColors(r.text) ? ok : bad)(`${name}：${s.toFixed(1)} 秒 → ${short(r.text, 60)}`);
    return sawColors(r.text);
  } catch (error) {
    result.steps.vision[name] = { ok: false, error: short(error.message, 200) };
    bad(`${name}：${short(error.message, 160)}`);
    return false;
  }
}
const llmChosen = mkLlm();
const visionMsg = (url) => [{ role: 'user', content: [{ type: 'image_url', image_url: { url } }, { type: 'text', text: colorQ + (chosen.suffix || '') }] }];
const inlineOk = await visionTry(`${chosen.api === 'lmstudio' ? '原生接口' : 'OpenAI 接口'} + base64 图片`, () => llmChosen.chat(visionMsg(dataUrl), { vision: true, json: true, maxTokens: 120 }));
let inlineOpenai = inlineOk;
if (chosen.api === 'lmstudio') inlineOpenai = await visionTry('OpenAI 接口 + base64 图片（备用）', () => mkLlm({ api: 'openai', extraBody: bestOpenai?.extra || null }).chat(visionMsg(dataUrl), { vision: true, json: true, maxTokens: 120 }));

// 图床
let hostUrl = '';
let remoteOk = false;
if (config.imageHost.apiKey) {
  head('4. 图床（GEEKAI）');
  try {
    const host = createImageHost(config.imageHost);
    const up = await host.upload(png, { filename: 'probe.png', mime: 'image/png' });
    hostUrl = up.url;
    ok(`上传成功：${hostOf(up.url)}，uuid ${up.uuid || '无'}`);
    const g = await fetch(up.url, { signal: AbortSignal.timeout(20_000) });
    const buf = Buffer.from(await g.arrayBuffer());
    const same = buf.equals(png) || Boolean(imageInfo(buf));
    result.steps.imageHost = { uploaded: true, host: hostOf(up.url), publicStatus: g.status, contentType: g.headers.get('content-type'), isImage: same };
    (g.status === 200 && same ? ok : bad)(`不带 Key 直接打开链接：HTTP ${g.status}，${g.headers.get('content-type') || '无类型'}${same ? '，是图片' : '，不是图片（可能要登录或已过期）'}`);
    if (g.status === 200 && same) remoteOk = await visionTry('OpenAI 接口 + 图床链接（模型自己去取图）', () => mkLlm({ api: 'openai', extraBody: bestOpenai?.extra || null }).chat(visionMsg(hostUrl), { vision: true, json: true, maxTokens: 120 }));
  } catch (error) {
    bad(`图床：${short(error.message, 200)}`);
    result.steps.imageHost = { uploaded: false, error: short(error.message, 200) };
  }
} else head('4. 图床：没配置 GEEKAI_API_KEY，跳过');

// ---------------------------------------------------------------- 5 打标
head('5. 打标（v2 提示词：图 + 标题 + 文字已判断的轴，只输出短键 JSON）');
let tagImage = dataUrl;
let tagTitle = opt.title || 'Women Floral Puff Sleeve Mini Dress V Neck A-Line';
if (opt.image) {
  try {
    const buffer = /^https?:/.test(opt.image) ? (await downloadImage(opt.image)).buffer : readFileSync(opt.image);
    const jpg = await toJpeg(buffer, { maxSide: config.vlm.imageSide });
    tagImage = `data:${jpg.mime};base64,${jpg.buffer.toString('base64')}`;
    info(`商品图 ${Math.round(buffer.length / 1024)}KB → ${jpg.converted ? `JPEG 长边 ${config.vlm.imageSide}，` : ''}${Math.round(jpg.buffer.length / 1024)}KB`);
    if (!jpg.converted && imageInfo(buffer)?.format === 'webp') bad('这是 webp，本机没转成 JPEG：本地模型可能读不了 webp');
  } catch (error) { bad(`读商品图失败：${error.message}，改用测试图`); }
} else info('没给 --image，用测试图跑（结果只看格式和耗时，不看准不准）');
const text = tagFromText(tagTitle);
const fields = planFields(text);
const tagOnce = async (llm) => {
  const t = Date.now();
  const reply = await llm.chat([{ role: 'system', content: visionSystemPrompt() }, { role: 'user', content: [{ type: 'image_url', image_url: { url: tagImage, detail: 'low' } }, { type: 'text', text: visionUserText({ title: tagTitle, text, fields }) + (chosen.suffix || '') }] }], { vision: true, json: true, schema: visionSchema(fields, { text }), maxTokens: config.vlm.maxTokens, temperature: 0.1 });
  return { reply, parsed: parseVisionTags(reply.json, undefined, fields), seconds: (Date.now() - t) / 1000 };
};
let perItem = null;
try {
  const r = await tagOnce(llmChosen);
  const merged = mergeTags(text, r.parsed);
  perItem = r.seconds;
  result.steps.tag = { seconds: r.seconds, outputTokens: r.reply.outputTokens, reasoningTokens: r.reply.reasoningTokens, keys: r.parsed.keys.length, asked: fields.length - 3, jsonMode: r.reply.jsonMode, sample: short(r.reply.text, 300) };
  (r.parsed.keys.length >= fields.length - 6 ? ok : bad)(`${r.seconds.toFixed(1)} 秒，输出 ${r.reply.outputTokens} token，问了 ${fields.length - 3} 个键、拿到 ${r.parsed.keys.length} 个（JSON 方式：${r.reply.jsonMode}）`);
  info(`模型原文：${short(r.reply.text, 200)}`);
  info(`合并结果：${Object.entries(merged.axes).map(([k, v]) => `${k}=${v.value}`).join(' ')}；尺子 ${Object.values(merged.rulers).join('')}；待复核 ${merged.review.join('、') || '无'}`);
  // 标题只给了线索（弱命中 / 候选）的轴：模型看图后答了什么
  const hinted = Object.keys(r.parsed.axes).filter((a) => text.axes[a]?.weak);
  if (hinted.length) {
    const same = hinted.filter((a) => text.axes[a].value === r.parsed.axes[a].value || (text.axes[a].candidates || []).includes(r.parsed.axes[a].value));
    info(`标题只给了线索的 ${hinted.length} 个轴：模型答在线索里 ${same.length} 个，另外判了 ${hinted.length - same.length} 个（${hinted.filter((a) => !same.includes(a)).map((a) => `${a} 图判 ${r.parsed.axes[a].value} / 标题线索 ${(text.axes[a].candidates || [text.axes[a].value]).join('/')}`).join('、') || '无'}）`);
    result.steps.tag.titleHints = { axes: hinted.length, same: same.length };
  }
} catch (error) {
  bad(`打标失败：${short(error.message, 240)}`);
  result.steps.tag = { error: short(error.message, 240) };
}

// ---------------------------------------------------------------- 6 并发
let bestLevel = 1;
if (!opt.quick && perItem) {
  head('6. 并发：同时发几路最快（上限是模型服务的并行槽数：Strata 看启动预设，LM Studio 看加载时的“并行”）');
  result.steps.concurrency = [];
  let base = null;
  for (const n of opt.levels) {
    try {
      const t = Date.now();
      const llmN = mkLlm({ concurrency: n });
      await Promise.all(Array.from({ length: n * 2 }, () => tagOnce(llmN)));
      const s = (Date.now() - t) / 1000;
      const perMin = Math.round(((n * 2) / s) * 60 * 10) / 10;
      result.steps.concurrency.push({ n, seconds: s, itemsPerMinute: perMin });
      base ??= perMin;
      ok(`${n} 路：${n * 2} 款用 ${s.toFixed(1)} 秒，约 ${perMin} 款/分钟${base && n > 1 ? `（是 1 路的 ${(perMin / base).toFixed(2)} 倍）` : ''}`);
      if (perMin >= (result.steps.concurrency.find((c) => c.n === bestLevel)?.itemsPerMinute || 0) * 1.15) bestLevel = n;
    } catch (error) { bad(`${n} 路：${short(error.message, 160)}`); break; }
  }
  const best = result.steps.concurrency.find((c) => c.n === bestLevel);
  if (best) info(`按 ${bestLevel} 路算：1000 款大约 ${Math.round(1000 / best.itemsPerMinute)} 分钟（不含复核和缓存命中）`);
}

// ---------------------------------------------------------------- 建议
head('建议写进 .env 的设置（在 .env 末尾追加或修改这些行，然后重新双击 deploy/windows/安装并启动.bat）：');
const lines = [];
lines.push(`LLM_API=${chosen.api}`);
if (chosen.reasoning === 'off') lines.push('LLM_REASONING=off');
if (chosen.extra) lines.push(`LLM_EXTRA_BODY=${JSON.stringify(chosen.extra)}`);
if (chosen.suffix) result.advice.push('只有提示词加 /no_think 能关思考：工作台目前没有这个开关，把结果发回来再改');
if (nativeModel && nativeModel.key !== L.model && !(nativeModel.variants || []).includes(L.model) && nativeModel.selected_variant !== L.model) lines.push(`LLM_MODEL=${nativeModel.key}`);
const visionCap = nativeModel ? nativeModel.capabilities?.vision !== false : true;
if (!inlineOk && !remoteOk) {
  result.advice.push(visionCap ? '看图没通：把第 3 步的报错发回来' : '这个模型不能看图：看图打标改走方舟（VLM_API=openai、VLM_BASE_URL=https://ark.cn-beijing.volces.com/api/v3、VLM_MODEL=方舟里开通的视觉模型），文案仍用本地模型');
} else if (inlineOk) lines.push('VLM_IMAGE_TRANSPORT=inline');
else if (remoteOk) { lines.push('LLM_API=openai', 'VLM_IMAGE_TRANSPORT=host'); result.advice.push('base64 图片不通、图床链接能通：看图走图床'); }
if (inlineOk && result.steps.imageHost?.uploaded && !remoteOk) result.advice.push('这个模型服务只收 base64 图片，不能用图床链接：保持 VLM_IMAGE_TRANSPORT=inline（图床留给以后换云端模型时用）');
if (!inlineOpenai && chosen.api === 'lmstudio') result.advice.push('OpenAI 接口传 base64 图片不通，保持 LLM_API=lmstudio');
lines.push(`LLM_CONCURRENCY=${bestLevel}`);
lines.push('LLM_TIMEOUT_MS=300000');
if (L.priceIn !== 0 || L.priceOut !== 0) lines.push('LLM_PRICE_IN=0', 'LLM_PRICE_OUT=0');
for (const l of [...new Set(lines)]) console.log(`  ${l}`);
for (const a of result.advice) console.log(`  ! ${a}`);
result.recommend = [...new Set(lines)];

const dir = join(APP_DIR, 'logs');
if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
const file = join(dir, `llm-probe-${result.at.replace(/[:.]/g, '-')}.json`);
writeFileSync(file, JSON.stringify(result, null, 2));
console.log(`\n结果已存到 ${file}（不含 Key）`);
