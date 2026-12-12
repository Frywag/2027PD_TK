// 图床：极客智坊文件上传（POST {GEEKAI_UPLOAD_URL}，multipart 字段 file，purpose=file-url），返回里的 url 给模型用。
// 文档没写链接保存多久、是否不带 Key 也能访问：第一次用先跑 scripts/llm-probe.mjs 核对。
// 同一张图（按内容 sha1）只传一次，链接记在 store 里。
import { createHash } from 'node:crypto';

export function createImageHost({ uploadUrl = 'https://geekai.co/api/v1/files', apiKey = '', fetchImpl = fetch, store = null, timeoutMs = 60_000 } = {}) {
  const stats = { uploads: 0, cached: 0, failures: 0, lastError: '' };
  const keyOf = (hash) => `ihost:${hash}`;

  /** 上传一张图，返回 { url, uuid, cached }。 */
  async function upload(buffer, { filename = 'image.jpg', mime = 'image/jpeg', signal } = {}) {
    if (!apiKey) throw new Error('IMAGE_HOST_NOT_CONFIGURED：.env 里没有 GEEKAI_API_KEY');
    const hash = createHash('sha1').update(buffer).digest('hex');
    const hit = store?.getSetting(keyOf(hash), null);
    if (hit?.url) { stats.cached += 1; return { ...hit, cached: true }; }
    const form = new FormData();
    form.append('file', new Blob([buffer], { type: mime }), filename);
    form.append('purpose', 'file-url');
    const timeout = AbortSignal.timeout(timeoutMs);
    let response;
    try {
      response = await fetchImpl(uploadUrl, { method: 'POST', headers: { Authorization: `Bearer ${apiKey}` }, body: form, signal: signal && AbortSignal.any ? AbortSignal.any([timeout, signal]) : timeout });
    } catch (error) {
      stats.failures += 1; stats.lastError = error.message;
      throw new Error(`图床上传失败：${error.name === 'TimeoutError' ? '超时' : error.message}`);
    }
    const text = await response.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = null; }
    const body = data?.data && typeof data.data === 'object' ? data.data : data;
    if (!response.ok || !body?.url || body.status === 'failed') {
      stats.failures += 1;
      stats.lastError = `HTTP ${response.status} ${data?.message || body?.status || text.slice(0, 200)}`;
      throw new Error(`图床上传失败：${stats.lastError}`);
    }
    const entry = { url: body.url, uuid: body.uuid || '', at: new Date().toISOString() };
    store?.setSetting(keyOf(hash), entry);
    stats.uploads += 1;
    return { ...entry, cached: false };
  }

  return {
    upload,
    get configured() { return Boolean(apiKey); },
    status: () => ({ configured: Boolean(apiKey), host: (() => { try { return new URL(uploadUrl).host; } catch { return ''; } })(), ...stats }),
  };
}
