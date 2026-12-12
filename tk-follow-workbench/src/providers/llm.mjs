// 对话大模型：图片打标（视觉模型）、卖点文案。两种接口：
//  - openai：OpenAI 兼容 /chat/completions（局域网 Strata、火山方舟、千问 DashScope 兼容模式、LM Studio 的 /v1 都是这种）；
//    LLM_REASONING=off 时带 reasoning_effort:"none" 关思考（Strata / llama.cpp 认），返回里的 timings 算 token/秒；
//  - lmstudio：LM Studio 原生 /api/v1/chat。能用 reasoning:"off" 关掉思考（本地模型 20–30 token/秒，思考一次就要几十秒），
//    返回里有 tokens_per_second 等统计；图片只收 base64 Data URL。
// 文字模型和视觉模型可以走不同的服务（例如本地模型不能看图时，视觉改走方舟）。同一个服务同时在途的请求数受 concurrency 限制，
// 几个任务一起跑也不会把本地模型压垮。

export function parseJsonLoose(text) {
  const raw = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = raw.search(/[[{]/);
  if (start < 0) throw new Error('LLM_JSON_MISSING');
  const open = raw[start];
  const end = raw.lastIndexOf(open === '{' ? '}' : ']');
  if (end < start) throw new Error('LLM_JSON_MISSING');
  return JSON.parse(raw.slice(start, end + 1));
}

const safeJson = (text) => { try { return parseJsonLoose(text); } catch { return null; } };

function createSemaphore(limit) {
  let active = 0;
  const waiting = [];
  return {
    async acquire(signal) {
      if (active < limit) { active += 1; return; }
      await new Promise((resolve, reject) => {
        const entry = { resolve, reject };
        waiting.push(entry);
        signal?.addEventListener?.('abort', () => { const i = waiting.indexOf(entry); if (i >= 0) { waiting.splice(i, 1); reject(signal.reason || new Error('aborted')); } }, { once: true });
      });
    },
    release() {
      const next = waiting.shift();
      if (next) next.resolve(); else active = Math.max(0, active - 1);
    },
    get active() { return active; },
    get waiting() { return waiting.length; },
  };
}

/** 局域网 / 本机地址（本地模型）：图片要 base64、默认关思考、超时放长。 */
export function isLanUrl(url) {
  let host = '';
  try { host = new URL(String(url || '')).hostname.toLowerCase().replace(/^\[|\]$/g, ''); } catch { return false; }
  return host === 'localhost' || host === '::1' || /\.local$/.test(host)
    || /^(127|10)\./.test(host) || /^192\.168\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host);
}

/** LLM_REASONING → OpenAI 兼容接口的 reasoning_effort：off → none；on / 空 = 不传（模型默认）。 */
export const reasoningEffort = (r) => ({ off: 'none', none: 'none', minimal: 'minimal', low: 'low', medium: 'medium', high: 'high' })[String(r || '').toLowerCase()] || '';

/** LM Studio 原生接口的地址：.../v1 → .../api/v1/chat。 */
export const lmstudioOrigin = (baseUrl) => String(baseUrl || '').replace(/\/+$/, '').replace(/\/v1$/, '').replace(/\/api\/v1$/, '');

/** OpenAI 格式的 messages → LM Studio 原生 input：系统消息合成 system_prompt，其余按顺序变成 text / image 项。 */
export function toLmstudioInput(messages = []) {
  const system = [];
  const input = [];
  const multi = messages.filter((m) => m.role !== 'system').length > 1;
  for (const m of messages) {
    const parts = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : (m.content || []);
    if (m.role === 'system') { system.push(parts.map((p) => p.text || '').join('\n')); continue; }
    for (const p of parts) {
      if (p.type === 'image_url') {
        const url = p.image_url?.url || '';
        if (!url.startsWith('data:')) throw new Error('LMSTUDIO_IMAGE_URL：LM Studio 原生接口只收 base64 图片（VLM_IMAGE_TRANSPORT 设 inline）');
        input.push({ type: 'image', data_url: url });
      } else if (p.text != null) input.push({ type: 'text', content: multi && m.role !== 'user' ? `（${m.role}）${p.text}` : p.text });
    }
  }
  return { system_prompt: system.filter(Boolean).join('\n\n'), input };
}

export function createLlm({
  baseUrl, apiKey, model, visionModel, api = 'openai',
  vision = {}, reasoning = '', extraBody = null, jsonMode = 'auto',
  timeoutMs = 90_000, concurrency = 4, fetchImpl = fetch, priceIn = 0.8, priceOut = 8,
} = {}) {
  const totals = { calls: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, genSeconds: 0, failures: 0, lastError: '', lastOkAt: '', lastTokensPerSecond: null };
  const endpoints = {
    text: { baseUrl: String(baseUrl || '').replace(/\/$/, ''), apiKey, api: api || 'openai', model },
    vision: { baseUrl: String(vision.baseUrl || baseUrl || '').replace(/\/$/, ''), apiKey: vision.apiKey || apiKey, api: vision.api || api || 'openai', model: visionModel },
  };
  const sems = new Map();
  const semFor = (ep) => { const k = `${ep.api}|${ep.baseUrl}`; if (!sems.has(k)) sems.set(k, createSemaphore(Math.max(1, concurrency))); return sems.get(k); };
  // 接口能力在第一次碰壁后记住，后面的请求不再重复失败
  const learned = new Map();
  const memo = (ep) => { const k = `${ep.api}|${ep.baseUrl}`; if (!learned.has(k)) learned.set(k, { jsonMode: jsonMode || 'auto', reasoning: reasoning || '' }); return learned.get(k); };

  async function post(url, ep, body, signal) {
    const timeout = AbortSignal.timeout(timeoutMs);
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: { ...(ep.apiKey ? { Authorization: `Bearer ${ep.apiKey}` } : {}), 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: signal && AbortSignal.any ? AbortSignal.any([timeout, signal]) : timeout,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new Error(`大模型请求失败：${error.name === 'TimeoutError' ? `超时（${Math.round(timeoutMs / 1000)} 秒，LLM_TIMEOUT_MS）` : (error.cause?.code || error.message)}`);
    }
    const text = await response.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { parsed = null; }
    if (!response.ok) {
      const msg = (typeof parsed?.error === 'string' ? parsed.error : parsed?.error?.message) || parsed?.message || text.slice(0, 300);
      const error = new Error(`大模型返回 HTTP ${response.status}：${msg}`);
      error.status = response.status; error.detail = msg;
      throw error;
    }
    return parsed || {};
  }

  async function callOpenai(ep, messages, { json, schema, temperature, maxTokens, signal, modelName }) {
    const state = memo(ep);
    const effort = reasoningEffort(state.reasoning);
    const body = { model: modelName, messages, temperature, max_tokens: maxTokens, ...(effort ? { reasoning_effort: effort } : {}), ...(extraBody || {}) };
    let mode = 'none';
    if (json) {
      mode = state.jsonMode === 'auto' ? (schema ? 'json_schema' : 'json_object') : state.jsonMode;
      if (mode === 'json_schema' && !schema) mode = 'json_object';
      if (mode === 'json_schema') body.response_format = { type: 'json_schema', json_schema: { name: 'result', schema, strict: true } };
      else if (mode === 'json_object') body.response_format = { type: 'json_object' };
    }
    let data;
    try { data = await post(`${ep.baseUrl}/chat/completions`, ep, body, signal); } catch (error) {
      // 不认 response_format：json_schema → json_object → 不带，记住后重试
      if (json && error.status === 400 && /response_format|json_schema|json_object|schema/i.test(error.detail || '') && mode !== 'none') {
        state.jsonMode = mode === 'json_schema' ? 'json_object' : 'none';
        return callOpenai(ep, messages, { json, schema, temperature, maxTokens, signal, modelName });
      }
      // 不认 reasoning_effort（有的云端模型）：去掉再试，记住
      if (effort && error.status === 400 && /reasoning/i.test(error.detail || '')) {
        state.reasoning = '';
        state.reasoningRejected = error.detail;
        return callOpenai(ep, messages, { json, schema, temperature, maxTokens, signal, modelName });
      }
      throw error;
    }
    const choice = data?.choices?.[0] || {};
    const content = choice.message?.content ?? '';
    const text = Array.isArray(content) ? content.map((p) => p.text || '').join('') : String(content || '');
    const reasoningText = choice.message?.reasoning_content || choice.message?.reasoning || '';
    const usage = data?.usage || {};
    // llama.cpp 系（Strata）另外回 timings：读入 / 生成 token 数和生成速度
    const timings = data?.timings || {};
    return {
      text, model: data?.model || modelName, finishReason: choice.finish_reason || '',
      inputTokens: Number(usage.prompt_tokens) || Number(timings.prompt_n) || 0, outputTokens: Number(usage.completion_tokens) || Number(timings.predicted_n) || 0,
      reasoningTokens: Number(usage.completion_tokens_details?.reasoning_tokens) || (reasoningText ? Math.round(reasoningText.length / 2) : 0),
      tokensPerSecond: Number(timings.predicted_per_second) ? Math.round(Number(timings.predicted_per_second) * 10) / 10 : null, jsonMode: mode,
    };
  }

  async function callLmstudio(ep, messages, { temperature, maxTokens, signal, modelName }) {
    const state = memo(ep);
    const { system_prompt, input } = toLmstudioInput(messages);
    const body = { model: modelName, input, temperature: Math.max(0, Math.min(1, temperature)), max_output_tokens: maxTokens, store: false };
    if (system_prompt) body.system_prompt = system_prompt;
    if (state.reasoning) body.reasoning = state.reasoning;
    let data;
    try { data = await post(`${lmstudioOrigin(ep.baseUrl)}/api/v1/chat`, ep, body, signal); } catch (error) {
      // 模型不支持这个思考设置：去掉再试，记住
      if (error.status === 400 && state.reasoning && /reasoning/i.test(error.detail || '')) {
        state.reasoning = '';
        state.reasoningRejected = error.detail;
        return callLmstudio(ep, messages, { temperature, maxTokens, signal, modelName });
      }
      throw error;
    }
    const output = Array.isArray(data?.output) ? data.output : [];
    const text = output.filter((o) => o.type === 'message').map((o) => (typeof o.content === 'string' ? o.content : (o.content || []).map((c) => c.text || '').join(''))).join('');
    const stats = data?.stats || {};
    return {
      text, model: data?.model_instance_id || modelName, finishReason: stats.stop_reason || '',
      inputTokens: Number(stats.input_tokens) || 0, outputTokens: Number(stats.total_output_tokens) || 0,
      reasoningTokens: Number(stats.reasoning_output_tokens) || 0,
      tokensPerSecond: Number(stats.tokens_per_second) || null, timeToFirstToken: Number(stats.time_to_first_token_seconds) || null, jsonMode: 'prompt',
    };
  }

  /**
   * 发一次对话。返回 { text, json, usage, model, seconds, outputTokens, reasoningTokens, tokensPerSecond }。
   * schema：要 JSON 时的 JSON Schema（openai 接口且服务支持时用 json_schema 约束输出；LM Studio 原生接口靠提示词）。
   */
  async function chat(messages, { vision: isVision = false, json = true, schema = null, temperature = 0.2, maxTokens = 2000, signal, modelOverride } = {}) {
    const ep = isVision ? endpoints.vision : endpoints.text;
    const modelName = modelOverride || ep.model;
    if (!ep.baseUrl || !modelName || (!ep.apiKey && ep.api !== 'lmstudio')) throw new Error(isVision ? 'VLM_NOT_CONFIGURED：没有配置视觉模型（.env 里 VLM_MODEL 和 Key）' : 'LLM_NOT_CONFIGURED：没有配置文字模型（.env 里 LLM_MODEL 和 Key）');
    const sem = semFor(ep);
    await sem.acquire(signal);
    const started = Date.now();
    let r;
    try {
      r = ep.api === 'lmstudio'
        ? await callLmstudio(ep, messages, { temperature, maxTokens, signal, modelName })
        : await callOpenai(ep, messages, { json, schema, temperature, maxTokens, signal, modelName });
    } catch (error) {
      if (!signal?.aborted) { totals.failures += 1; totals.lastError = error.message.slice(0, 300); }
      throw error;
    } finally {
      sem.release();
    }
    const seconds = (Date.now() - started) / 1000;
    totals.calls += 1;
    totals.inputTokens += r.inputTokens;
    totals.outputTokens += r.outputTokens;
    totals.reasoningTokens += r.reasoningTokens;
    totals.genSeconds += r.tokensPerSecond ? r.outputTokens / r.tokensPerSecond : seconds;
    totals.lastTokensPerSecond = r.tokensPerSecond || (seconds > 0 ? Math.round((r.outputTokens / seconds) * 10) / 10 : null);
    totals.lastOkAt = new Date().toISOString();
    if (!r.text.trim() && (r.reasoningTokens > 0 || /length|max/i.test(r.finishReason))) {
      const error = new Error(`LLM_REASONING_OVERFLOW：模型没有输出正文（思考用了 ${r.reasoningTokens} token，输出上限 ${maxTokens}）。把思考关掉：.env 里设 LLM_REASONING=off（Strata、LM Studio 都认），或按 scripts/llm-probe.mjs 的建议设 LLM_EXTRA_BODY`);
      totals.lastError = error.message;
      throw error;
    }
    return {
      text: r.text, json: json ? safeJson(r.text) : null, model: r.model, seconds,
      usage: { prompt_tokens: r.inputTokens, completion_tokens: r.outputTokens },
      outputTokens: r.outputTokens, reasoningTokens: r.reasoningTokens, tokensPerSecond: r.tokensPerSecond, finishReason: r.finishReason, jsonMode: r.jsonMode,
    };
  }

  const ready = (ep) => Boolean(ep.baseUrl && ep.model && (ep.apiKey || ep.api === 'lmstudio'));
  const hostOf = (u) => { try { return new URL(u).host; } catch { return ''; } };
  return {
    chat,
    get configured() { return ready(endpoints.text); },
    get visionConfigured() { return ready(endpoints.vision); },
    /** 图片该怎么给模型：LM Studio 原生接口只能 base64。 */
    visionApi: () => endpoints.vision.api,
    visionBaseUrl: () => endpoints.vision.baseUrl,
    /** 按 token 估花费（元）。 */
    estimateCost: (inputTokens, outputTokens) => Math.round(((inputTokens * priceIn + outputTokens * priceOut) / 1e6) * 100) / 100,
    status: () => {
      const v = memo(endpoints.vision);
      return {
        configured: ready(endpoints.text), visionConfigured: ready(endpoints.vision),
        model: endpoints.text.model, visionModel: endpoints.vision.model,
        api: endpoints.text.api, visionApi: endpoints.vision.api,
        host: hostOf(endpoints.text.baseUrl), visionHost: hostOf(endpoints.vision.baseUrl),
        reasoning: v.reasoning || '', reasoningRejected: v.reasoningRejected || '', jsonMode: v.jsonMode,
        concurrency, active: [...sems.values()].reduce((s, x) => s + x.active, 0), waiting: [...sems.values()].reduce((s, x) => s + x.waiting, 0),
        tokensPerSecond: totals.genSeconds > 0 ? Math.round((totals.outputTokens / totals.genSeconds) * 10) / 10 : null,
        ...totals,
      };
    },
  };
}
