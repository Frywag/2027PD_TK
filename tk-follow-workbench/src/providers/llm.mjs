// OpenAI 兼容的对话接口（默认火山方舟 /chat/completions，也可换千问 DashScope 兼容模式等）。
// 用在：图片打标（视觉模型）、卖点文案、评论归纳。模型名以各自控制台为准，写在 .env 的 LLM_MODEL / VLM_MODEL。

export function parseJsonLoose(text) {
  const raw = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = raw.search(/[[{]/);
  if (start < 0) throw new Error('LLM_JSON_MISSING');
  const open = raw[start];
  const end = raw.lastIndexOf(open === '{' ? '}' : ']');
  if (end < start) throw new Error('LLM_JSON_MISSING');
  return JSON.parse(raw.slice(start, end + 1));
}

export function createLlm({ baseUrl, apiKey, model, visionModel, timeoutMs = 90_000, fetchImpl = fetch, priceIn = 0.8, priceOut = 8 } = {}) {
  const totals = { calls: 0, inputTokens: 0, outputTokens: 0, failures: 0, lastError: '', lastOkAt: '' };

  async function chat(messages, { vision = false, json = true, temperature = 0.2, maxTokens = 2000, signal, modelOverride } = {}) {
    const useModel = modelOverride || (vision ? visionModel : model);
    if (!apiKey || !useModel) throw new Error(vision ? 'VLM_NOT_CONFIGURED：没有配置视觉模型（.env 里 VLM_MODEL 和 Key）' : 'LLM_NOT_CONFIGURED：没有配置文字模型（.env 里 LLM_MODEL 和 Key）');
    const body = { model: useModel, messages, temperature, max_tokens: maxTokens };
    if (json) body.response_format = { type: 'json_object' };
    const timeout = AbortSignal.timeout(timeoutMs);
    let response;
    try {
      response = await fetchImpl(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: signal && AbortSignal.any ? AbortSignal.any([timeout, signal]) : timeout,
      });
    } catch (error) {
      totals.failures += 1; totals.lastError = error.message;
      throw new Error(`大模型请求失败：${error.name === 'TimeoutError' ? '超时' : error.message}`);
    }
    const text = await response.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { parsed = null; }
    if (!response.ok) {
      totals.failures += 1;
      const msg = parsed?.error?.message || text.slice(0, 300);
      totals.lastError = `HTTP ${response.status} ${msg}`;
      // 有的接口不认 response_format：去掉再试一次（不收费重复问题不大，但只试一次）
      if (json && response.status === 400 && /response_format/i.test(msg)) return chat(messages, { vision, json: false, temperature, maxTokens, signal, modelOverride });
      throw new Error(`大模型返回 HTTP ${response.status}：${msg}`);
    }
    totals.calls += 1;
    totals.inputTokens += Number(parsed?.usage?.prompt_tokens) || 0;
    totals.outputTokens += Number(parsed?.usage?.completion_tokens) || 0;
    totals.lastOkAt = new Date().toISOString();
    const content = parsed?.choices?.[0]?.message?.content ?? '';
    const contentText = Array.isArray(content) ? content.map((p) => p.text || '').join('') : String(content);
    return { text: contentText, usage: parsed?.usage || {}, model: parsed?.model || useModel, json: json ? safeJson(contentText) : null };
  }

  const safeJson = (text) => { try { return parseJsonLoose(text); } catch { return null; } };

  return {
    chat,
    get configured() { return Boolean(apiKey && model); },
    get visionConfigured() { return Boolean(apiKey && visionModel); },
    /** 按 token 估花费（元）。 */
    estimateCost: (inputTokens, outputTokens) => Math.round(((inputTokens * priceIn + outputTokens * priceOut) / 1e6) * 100) / 100,
    status: () => ({ configured: Boolean(apiKey && model), visionConfigured: Boolean(apiKey && visionModel), model, visionModel, ...totals }),
  };
}
