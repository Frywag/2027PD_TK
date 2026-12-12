// 打标 v3：标题优先 + 品类标签库、短键输出、候选、复核、自适应抽样、LM Studio 原生接口、图床、按图片内容缓存。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  tagFromText, planFields, parseVisionTags, mergeTags, recheckPlan, needsVision, visionSchema, visionUserText, visionSystemPrompt,
  createConvergence, interleave, estimateVisionMinutes, estimateVisionCost, KEYS,
} from '../src/domain/tagging.mjs';
import { createLlm, toLmstudioInput, lmstudioOrigin } from '../src/providers/llm.mjs';
import { createImageHost } from '../src/providers/image-host.mjs';
import { loadConfig } from '../src/config.mjs';
import { createApp } from '../src/app.mjs';
import { toCsv } from '../src/lib/csv.mjs';
import { makePng } from './helpers/mock-upstream.mjs';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const jsonRes = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('打标 v3：标题定下的轴不问；只说到大类的给候选；含糊的弱命中照问、模型答了听模型', () => {
  const text = tagFromText('Women Floral Lace Puff Sleeve Mini Dress V Neck A-Line');
  assert.equal(text.taxonomy, 'dress');
  assert.equal(text.axes.length.value, '大腿中');
  assert.equal(text.axes.length.hit, 'mini', '记下命中的关键词');
  assert.equal(text.axes.collar.value, 'V领');
  assert.equal(text.axes.sleeve_shape.value, '蓬起袖');
  assert.equal(text.axes.dress_shape.value, '收腰扩摆');
  assert.deepEqual(text.axes.motif.candidates, ['大花卉', '小碎花', '暗纹提花', '纯色'], '只说 floral 没说印花：印花、同色立体花/蕾丝花、纯色点缀都有可能');
  assert.equal(text.axes.texture.weak, true, '单独一个 lace 可能只是花边：弱命中');
  assert.equal(text.axes.sleeve_length.weak, true, 'puff sleeve 多半是短袖，但不一定');
  const fields = planFields(text);
  for (const k of ['l', 'n', 'sh', 's', 'g', 'bd']) assert.ok(!fields.includes(k), `${k} 标题已定（或有默认值），不问`);
  for (const k of ['m', 't', 'sl', 'c', 'ln', 'dc', 'er', 'skin', 'd', 'sp', 'u']) assert.ok(fields.includes(k), `${k} 要问`);
  assert.ok(!fields.includes('w') && !fields.includes('mt'), '只从文字取的轴（腰线、材质）从不问模型');
  assert.equal(planFields(text, { all: true }).filter((k) => KEYS[k]).length, 18);
  const user = visionUserText({ title: 'x', text, fields });
  assert.match(user, /标题已确定（不用输出）：[^\n]*裙长=大腿中（mini）/);
  assert.match(user, /候选：m 只在 大花卉\/小碎花\/暗纹提花\/纯色 里选（标题只说 floral/);
  assert.match(user, new RegExp(`要输出的键：${fields.join(',')}`));
  assert.deepEqual(visionSchema(fields, { text }).properties.m.enum, ['大花卉', '小碎花', '暗纹提花', '纯色'], '候选写进 json_schema，模型只能在里面选');
  assert.ok(visionSchema(fields).properties.m.enum.length > 10);
  assert.ok(visionSystemPrompt().includes('n 领口：V领/圆领'));
  assert.match(visionSystemPrompt(), /标题是卖家写的卖点/);

  const v = parseVisionTags({ m: '小碎花', t: '镂空花型', sl: '五分袖', n: '方领', c: '粉', ln: '柔', ss: '秋冬', d: ['lace', 'ruffle', 'nonsense'], sp: false, u: ['c'], s: '火星裙' }, undefined, fields);
  assert.equal(v.axes.collar, undefined, '没问的键模型多答了也不要');
  assert.equal(v.axes.dress_shape, undefined, '没问的键不要');
  assert.equal(v.rulers.line, '柔');
  assert.deepEqual(v.decorations, ['lace', 'ruffle'], '词表外的装饰丢掉');
  assert.deepEqual(v.unsure, ['color_family']);
  const merged = mergeTags(text, v);
  assert.equal(merged.taxonomy, 'dress');
  assert.equal(merged.axes.collar.value, 'V领', '标题定下的不动');
  assert.equal(merged.axes.length.value, '大腿中');
  assert.equal(merged.axes.motif.value, '小碎花', '候选里的答案听模型');
  assert.equal(merged.axes.motif.source, 'vision');
  assert.equal(merged.axes.texture.source, 'both', '弱命中和模型一致');
  assert.equal(merged.axes.sleeve_length.value, '五分袖', '弱命中被模型推翻');
  assert.equal(merged.extra.body, '标准', '模特身材默认标准');
  assert.equal(merged.extra.season, '秋冬');
  assert.deepEqual(merged.review, []);
  assert.equal(needsVision(merged), false);
  // 候选外的答案：标题说 floral，模型说条纹 → 仍按标题的候选，记待复核
  const off = mergeTags(text, parseVisionTags({ m: '条纹', u: [] }));
  assert.equal(off.axes.motif.value, '大花卉');
  assert.equal(off.axes.motif.alt, '条纹');
  assert.deepEqual(off.review, ['motif']);
  // 人工改过的不动
  const manual = mergeTags(text, v, { axes: { motif: { value: '条纹', source: 'manual' } } });
  assert.equal(manual.axes.motif.value, '条纹');
  // 旧版长格式照样认
  const legacy = parseVisionTags({ axes: { collar: { value: 'V领', conf: 0.9 } }, rulers: { era: '潮流' }, fit: '宽松', decorations: ['bow'], selling_point_3s: true });
  assert.equal(legacy.axes.collar.value, 'V领');
  assert.equal(legacy.rulers.era, '潮流');
  assert.equal(legacy.extra.fit, '宽松');
  assert.deepEqual(legacy.decorations, ['bow']);
});

test('连衣裙库的关键词：推导、忽略词、包含关系、描述只算弱', () => {
  const val = (t, d = '') => Object.fromEntries(Object.entries(tagFromText(t, d).all).map(([a, x]) => [a, x.value]));
  const black = tagFromText('Sleeveless Black Satin Maxi Dress');
  assert.equal(black.all.sleeve_shape.value, '无', '无袖 → 袖型 无');
  assert.equal(black.all.color_value.value, '深', '黑 → 深');
  assert.equal(black.all.color_saturation.value, '低饱和');
  assert.ok(!planFields(black).some((k) => ['sh', 'cv', 'cs', 'c', 'sl', 'l', 't'].includes(k)));
  assert.equal(val('【Black Friday】Women\'s Red Halter Dress').color_family, '红', 'Black Friday 不是黑色');
  assert.equal(val('Deep V Neck Chiffon Dress').color_value, undefined, 'Deep V 不是深色');
  const lace = tagFromText('Lace-Up Backless Satin Mini Dress');
  assert.equal(lace.all.texture.value, '光泽垂坠', 'lace-up 是绑带不是蕾丝');
  assert.ok(lace.decorations.includes('lace-up') && lace.decorations.includes('backless') && !lace.decorations.includes('lace'));
  assert.equal(val('Ditsy Floral Print Dress').motif, '小碎花');
  assert.equal(tagFromText('Ditsy Floral Print Dress').all.motif.candidates, undefined, 'ditsy floral 已经说清楚了');
  assert.equal(val('Solid/Print Swing Dress, Check Size Chart').motif, undefined, '“Solid/Print” 是有两种款，不算纯色');
  assert.equal(val('Hibiscus Floral Leaf Print Maxi Dress').motif, '大花卉', '写明了 hibiscus：不再给候选');
  assert.equal(val('Women Mini Floral Maxi Dress').length, '及踝', 'mini floral 是小碎花，不是短裙');
  assert.equal(val('Long Sleeve Dress').length, undefined, 'long sleeve 不是长裙');
  assert.equal(val('Long Summer Dress').length, '及踝');
  assert.equal(val('Short Sleeve Shirt Dress').garment_type, '衬衫裙', 'shirt dress 包住 dress');
  assert.equal(val('3/4 Puff Sleeves Boho Dress').sleeve_length, '七分袖');
  assert.equal(val('Flounce Sleeve Dress').sleeve_shape, '飞飞袖');
  assert.equal(val('Cotton-Elastane Stripe Polo Dress').color_family, undefined, 'Elastane 里的 tan 不是棕色');
  assert.equal(val('Plus Size Floral Dress').body, '大码');
  const desc = tagFromText('The Fiona Dress', 'A flowy midi dress with puff sleeves. Available in black, white and pink.');
  assert.equal(desc.all.length.weak, true, '只在描述里出现：弱命中，照样问模型');
  assert.equal(desc.all.color_family, undefined, '主色不看描述（描述常把所有颜色都列一遍）');
});

test('复核：模型拿不准的核心轴 ≥2 个才复核；复核结果覆盖并清掉待复核', () => {
  const text = tagFromText('Floral Dress');
  const once = mergeTags(text, parseVisionTags({ n: '方领', s: '收腰扩摆', m: '大花卉', u: ['n'] }));
  assert.deepEqual(recheckPlan(once), [], '只有一个拿不准：不复核');
  const merged = mergeTags(text, parseVisionTags({ n: '方领', s: '收腰扩摆', m: '大花卉', u: ['n', 's'] }));
  const plan = recheckPlan(merged);
  assert.deepEqual(plan.map((p) => p.key).sort(), ['n', 's']);
  assert.match(plan[0].note, /初判 .*，拿不准/);
  assert.match(visionUserText({ title: 'x', recheck: plan }), /要输出的键：(n,s|s,n),u/);
  const after = mergeTags(text, null, merged, parseVisionTags({ n: 'V领', s: '直落不扩', u: [] }));
  assert.equal(after.axes.collar.value, 'V领');
  assert.equal(after.axes.collar.source, 'recheck');
  assert.equal(after.axes.collar.alt, '方领');
  assert.equal(after.rechecked, true);
  assert.deepEqual(recheckPlan(after), [], '复核过的不再复核');
  // 候选外的答案进待复核，复核时同样只在候选里选
  const off = mergeTags(text, parseVisionTags({ m: '条纹', u: [] }));
  assert.equal(recheckPlan(off)[0].key, 'm');
  assert.match(recheckPlan(off)[0].note, /标题说 大花卉，图上看着像 条纹/);
});

test('json_schema：只含要输出的键，取值限定在词表', () => {
  const schema = visionSchema(['n', 'd', 'sp', 'u']);
  assert.deepEqual(Object.keys(schema.properties), ['n', 'd', 'sp', 'u']);
  assert.ok(schema.properties.n.enum.includes('V领'));
  assert.ok(schema.properties.d.items.enum.includes('backless'));
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, ['n', 'd', 'sp', 'u']);
});

test('自适应抽样：分布稳定就停，还在变就继续；按组轮流排队；时间预估', () => {
  const tags = (shape) => ({ axes: { dress_shape: { value: shape }, motif: { value: '纯色' } } });
  const conv = createConvergence({ axes: ['dress_shape', 'motif'], min: 16, every: 8, threshold: 0.08 });
  let stopAt = 0;
  for (let i = 1; i <= 64 && !stopAt; i++) if (conv.add('A', tags(i % 4 === 0 ? '直落不扩' : '收腰扩摆'))) stopAt = i;
  assert.equal(stopAt, 16, '稳定的品牌看到下限就停');
  const drift = createConvergence({ axes: ['dress_shape'], min: 16, every: 8, threshold: 0.08 });
  let stopped = false;
  for (let i = 1; i <= 24; i++) stopped = drift.add('B', tags(i <= 12 ? '收腰扩摆' : '贴身包住')) || stopped;
  assert.equal(stopped, false, '分布还在变就不停');
  assert.deepEqual(interleave(['a1', 'a2', 'a3', 'b1', 'c1', 'c2'], (x) => x[0]), ['a1', 'b1', 'c1', 'a2', 'c2', 'a3']);
  assert.equal(estimateVisionMinutes(600, { secondsPerItem: 6, concurrency: 1 }), 60);
  assert.ok(estimateVisionMinutes(600, { secondsPerItem: 6, concurrency: 4 }) < 30);
  assert.ok(estimateVisionCost(100, { priceIn: 0, priceOut: 0 }).yuan === 0);
});

test('LM Studio 原生接口：关思考、图片转 data_url 项、系统提示词单独传、读 stats', async () => {
  assert.equal(lmstudioOrigin('http://10.0.0.5:1236/v1'), 'http://10.0.0.5:1236');
  const mapped = toLmstudioInput([{ role: 'system', content: 'SYS' }, { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAA' } }, { type: 'text', text: '标题' }] }]);
  assert.deepEqual(mapped, { system_prompt: 'SYS', input: [{ type: 'image', data_url: 'data:image/jpeg;base64,AAA' }, { type: 'text', content: '标题' }] });
  assert.throws(() => toLmstudioInput([{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://x/a.jpg' } }] }]), /只收 base64/);

  const calls = [];
  let reject = true;
  const llm = createLlm({
    api: 'lmstudio', baseUrl: 'http://lm.local:1236/v1', apiKey: 'tok', model: 'qwen', visionModel: 'qwen', reasoning: 'off', concurrency: 1,
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ url, body, auth: init.headers.Authorization });
      if (body.reasoning && reject) { reject = false; return jsonRes(400, { error: { message: 'reasoning setting not supported' } }); }
      return jsonRes(200, { model_instance_id: 'qwen', output: [{ type: 'reasoning', content: '...' }, { type: 'message', content: '{"n":"V领","u":[]}' }], stats: { input_tokens: 700, total_output_tokens: 12, reasoning_output_tokens: 0, tokens_per_second: 25.5 } });
    },
  });
  const r = await llm.chat([{ role: 'system', content: 'S' }, { role: 'user', content: 'hi' }], { vision: true, maxTokens: 300, temperature: 1.4 });
  assert.deepEqual(r.json, { n: 'V领', u: [] });
  assert.equal(r.tokensPerSecond, 25.5);
  assert.equal(calls[0].url, 'http://lm.local:1236/api/v1/chat');
  assert.equal(calls[0].auth, 'Bearer tok');
  assert.equal(calls[0].body.reasoning, 'off');
  assert.equal(calls[0].body.store, false);
  assert.equal(calls[0].body.max_output_tokens, 300);
  assert.equal(calls[0].body.temperature, 1, 'temperature 限制在 0–1');
  assert.equal(calls[1].body.reasoning, undefined, '模型不认 reasoning：去掉重试');
  await llm.chat([{ role: 'user', content: 'again' }]);
  assert.equal(calls[2].body.reasoning, undefined, '记住了，不再带');
  const st = llm.status();
  assert.equal(st.api, 'lmstudio');
  assert.equal(st.host, 'lm.local:1236');
  assert.ok(st.reasoningRejected);
  assert.ok(!JSON.stringify(st).includes('tok"'), '状态里不出现 Key');
});

test('OpenAI 兼容接口：json_schema 不认就降级；思考占满输出时报清楚；同一服务限并发', async () => {
  const seen = [];
  let active = 0;
  let peak = 0;
  const llm = createLlm({
    baseUrl: 'https://api.example/v1', apiKey: 'k', model: 'm', visionModel: 'm', concurrency: 2, extraBody: { chat_template_kwargs: { enable_thinking: false } },
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      seen.push(body);
      active += 1; peak = Math.max(peak, active);
      await wait(20);
      active -= 1;
      if (body.response_format?.type === 'json_schema') return jsonRes(400, { error: { message: 'response_format json_schema is not supported' } });
      if (body.messages[0].content === 'think') return jsonRes(200, { choices: [{ message: { content: '', reasoning_content: 'long thoughts' }, finish_reason: 'length' }], usage: { prompt_tokens: 10, completion_tokens: 300, completion_tokens_details: { reasoning_tokens: 300 } } });
      return jsonRes(200, { choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
    },
  });
  const r = await llm.chat([{ role: 'user', content: 'x' }], { schema: { type: 'object' } });
  assert.deepEqual(r.json, { ok: true });
  assert.equal(seen[0].response_format.type, 'json_schema');
  assert.equal(seen[1].response_format.type, 'json_object', '降级到 json_object');
  assert.deepEqual(seen[1].chat_template_kwargs, { enable_thinking: false }, 'LLM_EXTRA_BODY 带上');
  await llm.chat([{ role: 'user', content: 'y' }], { schema: { type: 'object' } });
  assert.equal(seen[2].response_format.type, 'json_object', '记住降级结果');
  await assert.rejects(llm.chat([{ role: 'user', content: 'think' }]), /LLM_REASONING_OVERFLOW/);
  await Promise.all(Array.from({ length: 6 }, () => llm.chat([{ role: 'user', content: 'p' }])));
  assert.equal(peak, 2, '同时在途不超过 concurrency');
});

test('图床：multipart 传 file + purpose=file-url，读 url；同一张图只传一次', async () => {
  const settings = new Map();
  const store = { getSetting: (k, d) => (settings.has(k) ? settings.get(k) : d), setSetting: (k, v) => settings.set(k, v) };
  const calls = [];
  const host = createImageHost({
    apiKey: 'gk', store,
    fetchImpl: async (url, init) => {
      calls.push({ url, auth: init.headers.Authorization, purpose: init.body.get('purpose'), file: init.body.get('file') });
      return jsonRes(200, { uuid: 'f-1', status: 'done', name: 'a.jpg', url: 'https://cdn.geekai.example/f-1.jpg' });
    },
  });
  const png = makePng(10, 10);
  const a = await host.upload(png, { filename: 'a.png', mime: 'image/png' });
  const b = await host.upload(png, { filename: 'a.png', mime: 'image/png' });
  assert.equal(a.url, 'https://cdn.geekai.example/f-1.jpg');
  assert.equal(b.cached, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://geekai.co/api/v1/files');
  assert.equal(calls[0].auth, 'Bearer gk');
  assert.equal(calls[0].purpose, 'file-url');
  assert.equal(calls[0].file.name, 'a.png');
  const bad = createImageHost({ apiKey: 'gk', fetchImpl: async () => jsonRes(413, { code: 'file_too_large', message: '文件大小超过50MB限制' }) });
  await assert.rejects(bad.upload(png), /HTTP 413/);
  await assert.rejects(createImageHost({}).upload(png), /IMAGE_HOST_NOT_CONFIGURED/);
});

// 模拟 LM Studio：/api/v1/chat + 商品图片（每张图颜色不同；dupA / dupB 内容相同，用来测按内容缓存）
async function startMockLmStudio() {
  const requests = [];
  const state = { expired: false, imageGets: 0 };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    if (req.method === 'GET' && req.url.startsWith('/img/')) {
      state.imageGets += 1;
      // 模拟 Echotik 封面链接过期：带签名的链接到期后返回 403
      if (state.expired) { res.writeHead(403); return res.end('expired'); }
      const id = req.url.slice(5).replace('.png', '');
      const seed = id.startsWith('dup') ? 7 : [...id].reduce((s, ch) => s + ch.charCodeAt(0), 0);
      res.writeHead(200, { 'content-type': 'image/png' });
      return res.end(makePng(40, 50, [seed % 255, (seed * 3) % 255, (seed * 7) % 255]));
    }
    if (req.method === 'POST' && req.url === '/api/v1/chat') {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      requests.push(body);
      const text = body.input.filter((i) => i.type === 'text').map((i) => i.content).join('\n');
      // 第一轮故意说“裙型、面料拿不准”，触发复核；n（领口）标题已定、没问，多答了也不该被采用
      const reply = /复核/.test(text) ? { s: '直落不扩', t: '镂空花型', u: [] } : { s: '收腰扩摆', t: '光泽垂坠', m: '小碎花', c: '粉', cs: '中饱和', cv: '浅', n: '方领', sl: '短袖', ln: '柔', dc: '繁', er: '经典', fit: '合身', skin: '中', ss: '春夏', d: ['lace'], sp: true, u: ['s', 't'] };
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ model_instance_id: body.model, output: [{ type: 'message', content: JSON.stringify(reply) }], stats: { input_tokens: 900, total_output_tokens: 60, reasoning_output_tokens: 0, tokens_per_second: 24 } }));
    }
    res.writeHead(404); res.end('{}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, requests, state, close: () => new Promise((r) => server.close(r)) };
}

test('整条打标：LM Studio 原生接口 + 图片放进请求 + 复核 + 按内容缓存', async (t) => {
  const lm = await startMockLmStudio();
  const dir = mkdtempSync(join(tmpdir(), 'tkf-tag-'));
  const config = loadConfig({
    DATA_DIR: dir, LOG_DIR: join(dir, 'logs'), PORT: '0', TRUST_LOOPBACK: '0',
    LLM_API: 'lmstudio', LLM_BASE_URL: `${lm.url}/v1`, LLM_API_KEY: 'lm-token', LLM_MODEL: 'qwen-local', LLM_CONCURRENCY: '2', LLM_PRICE_IN: '0', LLM_PRICE_OUT: '0',
  });
  const app = createApp(config);
  app.start();
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  t.after(async () => { app.stop(); await new Promise((r) => app.server.close(r)); app.store.close(); await lm.close(); });
  let cookie = '';
  const call = async (path, { method = 'GET', body, form } = {}) => {
    const headers = { cookie };
    let payload = form;
    if (body !== undefined) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
    const res = await fetch(base + path, { method, headers, body: payload });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const data = await res.json();
    if (!res.ok) throw new Error(`${path} → ${res.status} ${data.error}`);
    return data;
  };
  const settle = async () => {
    await wait(100);
    for (let i = 0; i < 200; i++) { const { jobs } = await call('/api/jobs?status=queued,running'); if (!jobs.length) return; await wait(100); }
    throw new Error('任务一直没跑完');
  };
  await call('/api/auth/register', { method: 'POST', body: { username: 'alice', password: 'secret1' } });
  const ids = ['p0', 'p1', 'p2', 'p3', 'dupA', 'dupB'];
  const csv = toCsv(['brand_id', 'brand', '商品名', '原价', '现价', '主图URL', '商品URL'], ids.map((id) => ['BR-09', 'Buddy Love', `Lace Puff Sleeve Mini Dress V Neck ${id}`, '220', '188', `${lm.url}/img/${id}.png`, `https://buddylove.example/${id}`]));
  const fd = new FormData();
  fd.append('file', new Blob([csv], { type: 'text/csv' }), 'p5.csv');
  await call('/api/brands/import', { method: 'POST', form: fd });
  await settle();
  const bl = (await call('/api/brands')).brands.find((b) => b.name === 'Buddy Love');
  const { job } = await call('/api/jobs', { method: 'POST', body: { type: 'brand.tag', params: { brandIds: [bl.id], limit: 20 } } });
  await settle();
  const done = await call(`/api/jobs/${job.id}`);
  assert.equal(done.job.status, 'done', JSON.stringify(done.logs.slice(-5)));

  const first = lm.requests.filter((r) => !r.input.some((i) => i.type === 'text' && /复核/.test(i.content)));
  const rechecks = lm.requests.filter((r) => r.input.some((i) => i.type === 'text' && /复核/.test(i.content)));
  assert.equal(first.length, 5, '6 款里 dupA / dupB 图片内容相同，只看 5 次');
  assert.equal(rechecks.length, 6, '裙型、面料两个核心轴拿不准：每款复核一次（缓存命中的款也复核）');
  const req = first[0];
  assert.equal(req.reasoning, 'off', 'LM Studio 原生接口默认关思考');
  assert.equal(req.store, false);
  assert.match(req.system_prompt, /视觉打标员/);
  assert.match(req.input[0].data_url, /^data:image\/(png|jpeg);base64,/, '图片直接放进请求');
  assert.match(req.system_prompt, /「连衣裙」/);
  assert.match(req.input[1].content, /要输出的键：s,t,m,c,cs,cv,sl,ln,/);
  assert.ok(!/要输出的键：[^\n]*\b(l|n|sh)\b/.test(req.input[1].content), '裙长（mini）、领口（V neck）、袖型（puff sleeve）标题已定，不问');
  assert.match(req.input[1].content, /标题已确定（不用输出）：[^\n]*领口=V领/);

  const { products } = await call(`/api/brands/${bl.id}?limit=10`);
  const p = products.find((x) => x.title.endsWith('p0'));
  assert.equal(p.tagSource, 'vision');
  assert.equal(p.tags.taxonomy, 'dress');
  assert.equal(p.tags.axes.collar.value, 'V领', '标题写了 V Neck：模型多答的方领不采用');
  assert.equal(p.tags.axes.collar.source, 'text');
  assert.equal(p.tags.axes.dress_shape.value, '直落不扩', '复核结果覆盖');
  assert.equal(p.tags.axes.dress_shape.source, 'recheck');
  assert.equal(p.tags.axes.length.value, '大腿中');
  assert.equal(p.tags.axes.motif.value, '小碎花', '图案标题没写，听图');
  assert.ok(p.tags.decorations.includes('lace'));
  assert.equal(p.tags.rulers.line, '柔');
  assert.equal(p.tags.extra.season, '春夏');
  assert.deepEqual(p.tags.review, []);
  assert.ok(done.logs.some((l) => /预计 .* 分钟/.test(l.message)), '开跑前估时间');
  assert.ok(done.logs.some((l) => /按「连衣裙」标签库打标；标题平均直接定下 \d/.test(l.message)), '日志里说用的哪个库、标题定下几个轴');
  assert.ok(done.logs.some((l) => /复核 6 款，其中 6 款改了结果/.test(l.message)));

  // 再跑一次：看过的不重看
  const before = lm.requests.length;
  await call('/api/jobs', { method: 'POST', body: { type: 'brand.tag', params: { brandIds: [bl.id], limit: 20 } } });
  await settle();
  assert.equal(lm.requests.length, before, '看过图的款不再请求模型');
  const status = await call('/api/host/status');
  assert.equal(status.llm.api, 'lmstudio');
  assert.equal(status.llm.reasoning, 'off');
  assert.ok(status.llm.tokensPerSecond > 0);
  assert.ok(!JSON.stringify(status).includes('lm-token'), '主机状态里不出现 Key');
});

test('封面图导入时存到主机：链接过期后打标、页面照样用存下来的图；没存下的提示重新导出', async (t) => {
  const lm = await startMockLmStudio();
  const dir = mkdtempSync(join(tmpdir(), 'tkf-cover-'));
  const config = loadConfig({
    DATA_DIR: dir, LOG_DIR: join(dir, 'logs'), PORT: '0', TRUST_LOOPBACK: '0',
    LLM_API: 'lmstudio', LLM_BASE_URL: `${lm.url}/v1`, LLM_API_KEY: 'lm-token', LLM_MODEL: 'qwen-local', LLM_CONCURRENCY: '2', LLM_PRICE_IN: '0', LLM_PRICE_OUT: '0',
  });
  const app = createApp(config);
  app.start();
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  t.after(async () => { app.stop(); await new Promise((r) => app.server.close(r)); app.store.close(); await lm.close(); });
  let cookie = '';
  const call = async (path, { method = 'GET', body, form } = {}) => {
    const headers = { cookie };
    let payload = form;
    if (body !== undefined) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
    const res = await fetch(base + path, { method, headers, body: payload });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const data = await res.json();
    if (!res.ok) throw new Error(`${path} → ${res.status} ${data.error}`);
    return data;
  };
  const settle = async () => {
    await wait(100);
    for (let i = 0; i < 200; i++) { const { jobs } = await call('/api/jobs?status=queued,running'); if (!jobs.length) return; await wait(100); }
    throw new Error('任务一直没跑完');
  };
  await call('/api/auth/register', { method: 'POST', body: { username: 'alice', password: 'secret1' } });
  const { project } = await call('/api/projects', { method: 'POST', body: { name: '连衣裙测试', brandIds: [] } });
  const ids = ['1732000000000000001', '1732000000000000002', '1732000000000000003'];
  const exportCsv = (third) => `导出自EchoTik.live\r\n${toCsv(['商品Id', '商品名称', '店铺名称', '封面图片', '分类'], ids.map((id, i) => [id, `Women Lace Puff Sleeve Mini Dress V Neck ${i}`, `Shop${i}`, i === 2 ? third : `${lm.url}/img/tk${i}.png`, '女装与女士内衣/女士连衣裙/女士休闲连衣裙']))}`;
  const upload = async (csv) => { const fd = new FormData(); fd.append('file', new Blob([csv], { type: 'text/csv' }), '商品列表.csv'); return call(`/api/projects/${project.id}/products/import`, { method: 'POST', form: fd }); };

  // 导入：第三款的封面链接已经打不开（404）
  const imported = await upload(exportCsv(`${lm.url}/gone/tk2.png`));
  assert.equal(imported.imported, 3);
  assert.ok(imported.coversJob, '导入后马上排队存封面');
  await settle();
  const coversJob = await call(`/api/jobs/${imported.coversJob.id}`);
  assert.equal(coversJob.job.status, 'done');
  assert.match(coversJob.job.result.summary, /存好 2 张.*1 张没存下来/);
  assert.ok(coversJob.logs.some((l) => /24 小时.*重新导出/.test(l.message)), '没存下来时提示链接过期、重新导出');
  let list = await call(`/api/projects/${project.id}/products?included=all`);
  assert.equal(list.counts.covers, 2);
  assert.equal(list.counts.withCover, 3);
  const p0 = list.products.find((p) => p.id === ids[0]);
  assert.equal(p0.cover_file, `covers/${ids[0]}.png`);
  assert.match(p0.cover_url, /^http/, '原链接保留');
  const file = await fetch(`${base}/files/${p0.cover_file}`, { headers: { cookie } });
  assert.equal(file.status, 200);
  assert.equal(file.headers.get('content-type'), 'image/png');
  assert.equal((await fetch(`${base}/files/${p0.cover_file}`)).status, 401, '存下来的图要登录才能看');

  // 链接全部过期：打标用存下来的图，不再去下载
  lm.state.expired = true;
  const gets = lm.state.imageGets;
  const { job } = await call('/api/jobs', { method: 'POST', body: { type: 'products.tag', projectId: project.id, params: { limit: 10 } } });
  await settle();
  const tagged = await call(`/api/jobs/${job.id}`);
  assert.equal(tagged.job.status, 'done', JSON.stringify(tagged.logs.slice(-5)));
  assert.equal(lm.state.imageGets, gets, '存过封面的款（含复核）不下载原链接');
  assert.equal(tagged.logs.filter((l) => /看图失败/.test(l.message)).length, 1, '只有没存下封面的那款看图失败');
  list = await call(`/api/projects/${project.id}/products?included=all`);
  assert.equal(list.products.find((p) => p.id === ids[0]).tagSource, 'vision');
  assert.ok(lm.requests.some((r) => /^data:image\/(png|jpeg);base64,/.test(r.input[0].data_url || '')), '本地图放进请求');

  // 手动补存：链接还是打不开 → 任务失败并说明怎么办
  const retry = (await call('/api/jobs', { method: 'POST', body: { type: 'products.covers', projectId: project.id } })).job;
  await settle();
  const failed = await call(`/api/jobs/${retry.id}`);
  assert.equal(failed.job.status, 'failed');
  assert.match(failed.job.error, /重新导出/);

  // 重新导出（新链接）再导入：只补存缺的那张，已打的标签不丢
  lm.state.expired = false;
  const again = await upload(exportCsv(`${lm.url}/img/tk2.png`));
  assert.ok(again.coversJob);
  await settle();
  const fill = await call(`/api/jobs/${again.coversJob.id}`);
  assert.match(fill.job.result.summary, /存好 1 张.*之前已存 2 张/);
  list = await call(`/api/projects/${project.id}/products?included=all`);
  assert.equal(list.counts.covers, 3);
  assert.equal(list.products.find((p) => p.id === ids[0]).tagSource, 'vision');
});

test('floral 有好几种意思：写明印花只在大小花里选；只说 floral 也可能是立体花、蕾丝花、纯色点缀', () => {
  const cands = (title) => tagFromText(title).all.motif?.candidates;
  // 06 那种：满身同色立体花的挂脖裙，标题只写 Floral
  const t06 = "HYZ Women's Summer Wedding Guest Formal Dresses Floral Halter Swing Dress Cute A Line Mini Homecoming Dress";
  const text = tagFromText(t06);
  assert.deepEqual(text.all.motif.candidates, ['大花卉', '小碎花', '暗纹提花', '纯色']);
  assert.match(text.all.motif.note, /立体花/);
  const fields = planFields(text);
  assert.match(visionUserText({ title: t06, text, fields }), /m 只在 大花卉\/小碎花\/暗纹提花\/纯色 里选（标题只说 floral，没说是印花：.*立体花.*）/);
  assert.deepEqual(visionSchema(fields, { text }).properties.m.enum, ['大花卉', '小碎花', '暗纹提花', '纯色']);
  // 模型看图说暗纹提花，在候选里：听模型
  assert.equal(mergeTags(text, parseVisionTags({ m: '暗纹提花', d: ['3d-flower'], u: [] })).axes.motif.value, '暗纹提花');
  // 写明是印花：只在大小花里选，说明换成“写明是印花”那句
  for (const t of ['Women Floral Print V Neck Dress', 'Printed Floral Midi Dress', 'Floral-Print Mini Dress', 'Floral Graphic Print Vneck Dress', 'Boho Garden Floral Print Maxi Dress']) {
    assert.deepEqual(cands(t), ['大花卉', '小碎花'], t);
    assert.match(tagFromText(t).all.motif.note, /写明是印花/, t);
  }
  // 同一标题既有 Floral Print 又有单独的 Floral：取两处共有的候选
  const both = tagFromText('Women Floral Print Backless Dress, Boho Floral Summer Dress');
  assert.deepEqual(both.all.motif.candidates, ['大花卉', '小碎花']);
  assert.match(both.all.motif.note, /写明是印花/);
  // 两处大类没有共同候选时不收窄
  assert.deepEqual(cands('Floral Print Dress with Polka Dot'), ['大花卉', '小碎花', '波点']);
  // 立体花、缝上去的花饰：进装饰工艺，不当印花
  const d3 = tagFromText('Striped Halter Dress, Floral Embellished Long Dress');
  assert.equal(d3.all.motif.value, '条纹');
  assert.equal(d3.all.motif.candidates, undefined);
  assert.ok(d3.decorations.includes('3d-flower'));
  assert.ok(tagFromText('Sequin 3D Flower Satin Dress').decorations.includes('3d-flower'));
});
