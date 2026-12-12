// 局域网 Strata（Qwen3.8-Flash-Next，OpenAI 兼容接口）：关思考用 reasoning_effort:"none"、图片 base64、读 timings。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createLlm, isLanUrl, reasoningEffort } from '../src/providers/llm.mjs';
import { loadConfig } from '../src/config.mjs';
import { createApp } from '../src/app.mjs';
import { toCsv } from '../src/lib/csv.mjs';
import { makePng } from './helpers/mock-upstream.mjs';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const jsonRes = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('局域网地址、思考档位、默认配置：局域网 OpenAI 接口默认关思考、超时 300 秒；方舟 Key 不给大模型兜底', () => {
  for (const u of ['http://192.168.1.218:8080/v1', 'http://10.0.0.5:1236/v1', 'http://172.20.1.2:8080', 'http://127.0.0.1:8080/v1', 'http://localhost:8080', 'http://gpu-box.local:8080/v1']) assert.ok(isLanUrl(u), u);
  for (const u of ['https://ark.cn-beijing.volces.com/api/v3', 'http://111.10.161.1:1236/v1', 'http://172.32.0.1', '', 'not a url']) assert.ok(!isLanUrl(u), u);
  assert.equal(reasoningEffort('off'), 'none');
  assert.equal(reasoningEffort('HIGH'), 'high');
  assert.equal(reasoningEffort('on'), '');
  assert.equal(reasoningEffort(''), '');

  const strata = loadConfig({ LLM_API: 'openai', LLM_BASE_URL: 'http://192.168.1.218:8080/v1', LLM_API_KEY: 'k', LLM_MODEL: 'qwen3.8-flash-next-unsloth-ud-q4_k_xl' });
  assert.equal(strata.llm.reasoning, 'off');
  assert.equal(strata.llm.timeoutMs, 300_000);
  assert.equal(loadConfig({ LLM_BASE_URL: 'http://192.168.1.218:8080/v1', LLM_REASONING: 'default' }).llm.reasoning, '', 'default = 用模型自己的设置');
  const cloud = loadConfig({ LLM_BASE_URL: 'https://api.example.com/v1', LLM_API_KEY: 'k', LLM_MODEL: 'm' });
  assert.equal(cloud.llm.reasoning, '', '公网地址不传思考设置');
  assert.equal(cloud.llm.timeoutMs, 90_000);
  // 火山方舟只给溶图的 Seedream 用：只填了 ARK Key、没填 LLM_BASE_URL，大模型就是没配，不会拿方舟地址和 Key 去调
  const arkOnly = loadConfig({ ARK_API_KEYS: 'ark-key', LLM_MODEL: 'qwen' });
  assert.equal(arkOnly.llm.baseUrl, '');
  assert.equal(arkOnly.llm.apiKey, '');
  assert.equal(arkOnly.seedream.keys[0], 'ark-key');
  assert.equal(arkOnly.llm.priceIn, 0);
  assert.equal(createLlm(arkOnly.llm).configured, false);
  const vlmArk = loadConfig({ ARK_API_KEYS: 'ark-key', LLM_BASE_URL: 'http://192.168.1.218:8080/v1', LLM_API_KEY: 'k', LLM_MODEL: 'q', VLM_BASE_URL: 'https://ark.cn-beijing.volces.com/api/v3' });
  assert.equal(vlmArk.llm.vision.apiKey, '', '看图也不会自动拿方舟 Key');
});

test('OpenAI 兼容接口关思考：带 reasoning_effort:"none"；读 timings 的 token/秒；不认就去掉重试并记住', async () => {
  const calls = [];
  const llm = createLlm({
    baseUrl: 'http://192.168.1.218:8080/v1', apiKey: 'sk-strata-test', model: 'qwen3.8', visionModel: 'qwen3.8', reasoning: 'off', concurrency: 2,
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ url, body, auth: init.headers.Authorization });
      return jsonRes(200, { model: 'qwen3.8', choices: [{ message: { content: '{"n":"V领","u":[]}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 731, completion_tokens: 117 }, timings: { prompt_n: 731, predicted_n: 117, predicted_per_second: 69.73 } });
    },
  });
  const r = await llm.chat([{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAA' } }, { type: 'text', text: '打标' }] }], { vision: true, maxTokens: 320 });
  assert.deepEqual(r.json, { n: 'V领', u: [] });
  assert.equal(calls[0].url, 'http://192.168.1.218:8080/v1/chat/completions');
  assert.equal(calls[0].auth, 'Bearer sk-strata-test');
  assert.equal(calls[0].body.reasoning_effort, 'none');
  assert.equal(calls[0].body.response_format.type, 'json_object');
  assert.equal(r.tokensPerSecond, 69.7);
  assert.equal(llm.status().reasoning, 'off');
  assert.equal(llm.status().lastTokensPerSecond, 69.7);
  // LLM_EXTRA_BODY 里自己写了 reasoning_effort：以它为准
  const own = [];
  await createLlm({ baseUrl: 'http://10.0.0.2:8080/v1', apiKey: 'k', model: 'm', reasoning: 'off', extraBody: { reasoning_effort: 'low' }, fetchImpl: async (u, init) => { own.push(JSON.parse(init.body)); return jsonRes(200, { choices: [{ message: { content: '{}' } }] }); } }).chat([{ role: 'user', content: 'hi' }]);
  assert.equal(own[0].reasoning_effort, 'low');

  // 不认 reasoning_effort 的服务（有的云端模型）：去掉重试，之后不再带
  const seen = [];
  const strict = createLlm({
    baseUrl: 'https://api.example/v1', apiKey: 'k', model: 'm', reasoning: 'off',
    fetchImpl: async (u, init) => {
      const body = JSON.parse(init.body);
      seen.push(body);
      if (body.reasoning_effort) return jsonRes(400, { error: { message: 'Unrecognized request argument supplied: reasoning_effort' } });
      return jsonRes(200, { choices: [{ message: { content: '{"ok":1}' } }], usage: { prompt_tokens: 5, completion_tokens: 3 } });
    },
  });
  assert.deepEqual((await strict.chat([{ role: 'user', content: 'a' }])).json, { ok: 1 });
  await strict.chat([{ role: 'user', content: 'b' }]);
  assert.deepEqual(seen.map((b) => b.reasoning_effort), ['none', undefined, undefined]);
  assert.match(strict.status().reasoningRejected, /reasoning_effort/);
});

async function startMockStrata() {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    if (req.method === 'GET' && req.url.startsWith('/img/')) {
      res.writeHead(200, { 'content-type': 'image/png' });
      return res.end(makePng(40, 50, [200, 120, 140]));
    }
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      requests.push({ body, auth: req.headers.authorization });
      const reply = { s: '收腰扩摆', t: '光泽垂坠', m: '小碎花', c: '粉', cs: '中饱和', cv: '浅', sl: '短袖', ln: '柔', dc: '繁', er: '经典', fit: '合身', skin: '中', ss: '春夏', d: [], sp: true, u: [] };
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ model: body.model, choices: [{ message: { role: 'assistant', content: JSON.stringify(reply) }, finish_reason: 'stop' }], usage: { prompt_tokens: 731, completion_tokens: 60 }, timings: { prompt_n: 731, predicted_n: 60, predicted_per_second: 62.5 } }));
    }
    res.writeHead(404); res.end('{}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, requests, close: () => new Promise((r) => server.close(r)) };
}

test('整条打标走局域网 Strata：图片下载后 base64 放进请求（不给外链）、关思考、带 Key，主机页有 token/秒', async (t) => {
  const strata = await startMockStrata();
  const dir = mkdtempSync(join(tmpdir(), 'tkf-strata-'));
  const config = loadConfig({
    DATA_DIR: dir, LOG_DIR: join(dir, 'logs'), PORT: '0', TRUST_LOOPBACK: '0',
    LLM_API: 'openai', LLM_BASE_URL: `${strata.url}/v1`, LLM_API_KEY: 'sk-strata-test', LLM_MODEL: 'qwen3.8-flash-next-unsloth-ud-q4_k_xl', LLM_CONCURRENCY: '2', LLM_PRICE_IN: '0', LLM_PRICE_OUT: '0', VLM_RECHECK: '0',
  });
  assert.equal(config.vlm.imageTransport, 'auto');
  const app = createApp(config);
  app.start();
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  t.after(async () => { app.stop(); await new Promise((r) => app.server.close(r)); app.store.close(); await strata.close(); });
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
  const csv = toCsv(['brand_id', 'brand', '商品名', '原价', '现价', '主图URL', '商品URL'], ['a1', 'a2'].map((id) => ['BR-01', 'Strata Test', `Lace Mini Dress V Neck ${id}`, '220', '188', `${strata.url}/img/${id}.png`, `https://brand.example/${id}`]));
  const fd = new FormData();
  fd.append('file', new Blob([csv], { type: 'text/csv' }), 'p5.csv');
  await call('/api/brands/import', { method: 'POST', form: fd });
  await settle();
  const brand = (await call('/api/brands')).brands.find((b) => b.name === 'Strata Test');
  const { job } = await call('/api/jobs', { method: 'POST', body: { type: 'brand.tag', params: { brandIds: [brand.id], limit: 10 } } });
  await settle();
  const done = await call(`/api/jobs/${job.id}`);
  assert.equal(done.job.status, 'done', JSON.stringify(done.logs.slice(-5)));

  assert.ok(strata.requests.length >= 1);
  const req = strata.requests[0];
  assert.equal(req.auth, 'Bearer sk-strata-test');
  assert.equal(req.body.reasoning_effort, 'none', '局域网模型默认关思考');
  const image = req.body.messages[1].content.find((p) => p.type === 'image_url');
  assert.match(image.image_url.url, /^data:image\/(png|jpeg);base64,/, '局域网模型：图片下载后放进请求，不给外链');
  assert.ok(req.body.response_format, '要求 JSON 输出');

  const status = await call('/api/host/status');
  assert.equal(status.llm.api, 'openai');
  assert.equal(status.llm.reasoning, 'off');
  assert.equal(status.llm.lastTokensPerSecond, 62.5);
  assert.ok(!JSON.stringify(status).includes('sk-strata-test'), '主机状态里不出现 Key');
});
