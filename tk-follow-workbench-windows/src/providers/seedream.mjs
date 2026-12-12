// 火山方舟 Seedream 5.5 生图/编辑客户端。约定全部来自《Seedream 5.5 接入说明》（2026-12-02）：
// - POST {ARK_BASE_URL}/images/generations，Authorization: Bearer <Key>
// - 文生图 / 单图编辑 / 多图融合同一个接口：没有参考图省略 image；一张传字符串；多张传数组并保持顺序
// - size 用像素“宽x高”：档位 1K/1.5K/2K × 比例按 16 的倍数换算；总像素、宽高比有上下限
// - response_format=b64_json、output_format=png、watermark=false；不加旧版 stream / sequential_image_generation
// - 只发一次请求，不自动重试；先写 metadata（请求 ID、usage），再解码保存图片；已有文件不覆盖
// - 5xx / 超时 / 断线：结果可能已经产生，标“待核对”，不自动重发收费请求
import { createHash, randomUUID } from 'node:crypto';
import { writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { imageInfo, dataUrl } from '../lib/image-info.mjs';

export const RATIOS = {
  '1:1': [1, 1], '3:4': [3, 4], '4:3': [4, 3], '2:3': [2, 3], '3:2': [3, 2], '4:5': [4, 5], '5:4': [5, 4],
  '9:16': [9, 16], '16:9': [16, 9], '21:9': [21, 9], '9:21': [9, 21],
};
export const QUALITY_SIDE = { '1K': 1024, '1.5K': 1536, '2K': 2048 };
const ALLOWED_REF_FORMATS = new Set(['jpeg', 'png', 'webp']);

export class SeedreamError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    Object.assign(this, extra);
  }
}

const floor16 = (n) => Math.max(16, Math.floor(n / 16) * 16);
const ceil16 = (n) => Math.ceil(n / 16) * 16;

/** "3:4" / "970x300" / "970×300" → 宽高比（宽/高）。 */
export function parseRatio(value) {
  const text = String(value || '').trim();
  if (RATIOS[text]) return RATIOS[text][0] / RATIOS[text][1];
  const m = text.match(/^(\d+(?:\.\d+)?)\s*[:x×*]\s*(\d+(?:\.\d+)?)$/i);
  if (m && Number(m[1]) > 0 && Number(m[2]) > 0) return Number(m[1]) / Number(m[2]);
  return null;
}

/**
 * 上游请求像素尺寸。和 8099 项目的尺寸函数一致：
 * 1K·1:1→1024×1024，1K·3:4→880×1168，1.5K·3:4→1328×1760，2K·16:9→2720×1536，1K·970×300→1840×560。
 * 显式 width/height 直接校验后使用。
 */
export function computeSize({ quality = '1.5K', ratio = '3:4', width, height, minPixels = 921_600, maxPixels = 4_624_220 } = {}) {
  let w;
  let h;
  if (width && height) {
    w = Math.round(Number(width));
    h = Math.round(Number(height));
  } else {
    const side = QUALITY_SIDE[quality];
    if (!side) throw new SeedreamError('BAD_SIZE', `不支持的档位 ${quality}，只能是 ${Object.keys(QUALITY_SIDE).join('/')}`);
    const r = parseRatio(ratio);
    if (!r) throw new SeedreamError('BAD_SIZE', `看不懂的比例 ${ratio}，写成 3:4 或 970x300`);
    const base = side * side;
    w = floor16(Math.sqrt(base * r));
    h = floor16(Math.sqrt(base / r));
    // 太小放大、太大缩小，仍保持 16 的倍数
    if (w * h < minPixels) { const k = Math.sqrt(minPixels / (w * h)); w = ceil16(w * k); h = ceil16(h * k); }
    if (w * h > maxPixels) { const k = Math.sqrt(maxPixels / (w * h)); w = floor16(w * k); h = floor16(h * k); }
  }
  if (!(w > 0 && h > 0)) throw new SeedreamError('BAD_SIZE', '尺寸必须是正整数');
  const ratioValue = w / h;
  if (ratioValue < 1 / 16 || ratioValue > 16) throw new SeedreamError('BAD_SIZE', `宽高比 ${w}:${h} 超出 1/16–16`);
  if (w * h < minPixels || w * h > maxPixels) throw new SeedreamError('BAD_SIZE', `总像素 ${w * h} 不在 ${minPixels}–${maxPixels} 之间（总像素是宽乘高，不是单边长度）`);
  return { width: w, height: h, size: `${w}x${h}`, pixels: w * h };
}

/** 参考图校验：按真实格式识别（不看扩展名），JPG/PNG/WebP，单张不超过上限。返回小写 MIME 的 Data URL。 */
export function prepareReference(buffer, { maxBytes = 25 * 1024 * 1024, label = '参考图', formats = ALLOWED_REF_FORMATS } = {}) {
  const buf = Buffer.from(buffer || []);
  if (!buf.length) throw new SeedreamError('BAD_REF', `${label} 是空文件`);
  if (buf.length > maxBytes) throw new SeedreamError('BAD_REF', `${label} 有 ${(buf.length / 1024 / 1024).toFixed(1)}MB，超过 ${Math.round(maxBytes / 1024 / 1024)}MB`);
  const info = imageInfo(buf);
  if (!info) throw new SeedreamError('BAD_REF', `${label} 不是图片（按文件头识别）`);
  if (!formats.has(info.format)) throw new SeedreamError('BAD_REF', `${label} 是 ${info.format}，只支持 JPG / PNG / WebP`);
  return { mime: info.mime, width: info.width, height: info.height, bytes: buf.length, sha256: createHash('sha256').update(buf).digest('hex'), dataUrl: dataUrl(buf, info.mime) };
}

export function buildRequestBody({ model, prompt, size, images = [], outputFormat = 'png', watermark = false, responseFormat = 'b64_json', legacyFields = false }) {
  if (!String(prompt || '').trim()) throw new SeedreamError('BAD_REQUEST', '提示词不能为空');
  const body = { model, prompt: String(prompt), size, response_format: responseFormat, output_format: outputFormat, watermark: Boolean(watermark) };
  if (images.length === 1) body.image = images[0];
  else if (images.length > 1) body.image = images;
  // 只有明确打开时才加旧字段（某些 ep- 接入点的兼容分支需要；5.5 官方示例不带）
  if (legacyFields) { body.stream = false; body.sequential_image_generation = 'disabled'; }
  return body;
}

/** 上游错误 → 错误码 + 中文处理建议（接入说明第 8 节）。 */
export function classifyUpstreamError({ status, body, cause }) {
  const err = (body && (body.error || body)) || {};
  const upstreamCode = String(err.code || err.type || '');
  const upstreamMessage = String(err.message || err.msg || '').slice(0, 500);
  const detail = [upstreamCode, upstreamMessage].filter(Boolean).join('：');
  if (cause) return { code: 'UNCERTAIN', retryable: false, message: `请求没有正常结束（${cause}）。结果可能已经产生，请先在方舟控制台按时间核对，不要马上重复提交。` };
  if (status === 401 || status === 403) return { code: 'AUTH', retryable: false, message: `鉴权失败（HTTP ${status}）。检查 Key、模型权限和账户/项目可访问范围。${detail}` };
  if (status === 404) return { code: 'MODEL_NOT_FOUND', retryable: false, message: `模型或接入点不存在（HTTP 404）。用该账号实际开通的模型 ID 或 ep- 接入点。${detail}` };
  if (status === 429) {
    const quota = /quota|balance|insufficient|arrear|overdue|余额|欠费/i.test(`${upstreamCode} ${upstreamMessage}`);
    return quota
      ? { code: 'QUOTA', retryable: false, message: `账户余额或额度不足（HTTP 429）。${detail}` }
      : { code: 'RATE_LIMIT', retryable: true, message: `触发限流（HTTP 429，IPM/请求速率）。稍后再试，或降低并发。${detail}` };
  }
  if (status === 400) return { code: 'BAD_REQUEST', retryable: false, message: `参数被拒绝（HTTP 400）。核对像素范围、参考图格式/数量和字段。${detail}` };
  if (status >= 500) return { code: 'UNCERTAIN', retryable: false, message: `上游出错（HTTP ${status}）。结果可能已经产生，先核对，不自动重发。${detail}` };
  return { code: 'UPSTREAM', retryable: false, message: `上游返回 HTTP ${status}。${detail}` };
}

const maskKey = (key) => (key ? `${key.slice(0, 4)}…${key.slice(-4)}` : '');

export function createSeedream({
  keys = [], baseUrl = 'https://ark.cn-beijing.volces.com/api/v3', model = 'doubao-seedream-5-5-261028',
  outputFormat = 'png', watermark = false, timeoutMs = 600_000, concurrency = 6, minPixels = 921_600, maxPixels = 4_624_220,
  maxRefs = 10, maxRefBytes = 25 * 1024 * 1024, legacyFields = false, fetchImpl = fetch, now = () => new Date(),
} = {}) {
  let cursor = 0;
  let active = 0;
  const waiters = [];
  const acquire = () => new Promise((resolve) => {
    if (active < concurrency) { active += 1; resolve(); } else waiters.push(resolve);
  });
  const release = () => { const next = waiters.shift(); if (next) next(); else active -= 1; };
  // 按请求轮询 Key（同账户的 Key 共享额度和限流，多 Key 不等于多额度）
  const nextKey = () => { if (!keys.length) return ''; const key = keys[cursor % keys.length]; cursor += 1; return key; };

  /**
   * 生成一张图并保存。
   * input: { prompt, quality, ratio, width, height, references: [{buffer, label}] | [{dataUrl}], outDir, baseName }
   * 返回 { id, width, height, size, requestId, usage, outputPath, metadataPath, warnings }
   */
  async function generate(input = {}) {
    if (!keys.length) throw new SeedreamError('NOT_CONFIGURED', '还没有配置 ARK_API_KEYS（火山方舟 API Key）。在主机 .env 里填好后重启服务。');
    const sized = computeSize({ quality: input.quality, ratio: input.ratio, width: input.width, height: input.height, minPixels, maxPixels });
    const refs = (input.references || []).map((ref, i) => {
      if (ref.dataUrl && !ref.buffer) {
        const m = String(ref.dataUrl).match(/^data:([^;]+);base64,(.*)$/s);
        if (!m) throw new SeedreamError('BAD_REF', `图${i + 1} 不是 Data URL`);
        return prepareReference(Buffer.from(m[2], 'base64'), { maxBytes: maxRefBytes, label: `图${i + 1}` });
      }
      return prepareReference(ref.buffer, { maxBytes: maxRefBytes, label: `图${i + 1}${ref.label ? `（${ref.label}）` : ''}` });
    });
    if (refs.length > maxRefs) throw new SeedreamError('BAD_REF', `参考图最多 ${maxRefs} 张，现在 ${refs.length} 张`);
    const body = buildRequestBody({ model, prompt: input.prompt, size: sized.size, images: refs.map((r) => r.dataUrl), outputFormat, watermark, legacyFields });
    const id = input.id || randomUUID().replace(/-/g, '').slice(0, 16);
    const outDir = input.outDir || join(tmpdir(), 'tkf-seedream');
    mkdirSync(outDir, { recursive: true });
    const baseName = input.baseName || id;
    const outputPath = join(outDir, `${baseName}.${outputFormat === 'jpeg' ? 'jpg' : 'png'}`);
    const metadataPath = join(outDir, `${baseName}.metadata.json`);
    // 已有输出文件提前拒绝，避免覆盖
    if (existsSync(outputPath) || existsSync(metadataPath)) throw new SeedreamError('EXISTS', `输出文件已存在：${outputPath}`);

    const key = nextKey();
    const startedAt = now().toISOString();
    const requestSummary = {
      model, prompt: body.prompt, size: body.size, quality: input.quality || '', ratio: input.ratio || '', response_format: body.response_format,
      output_format: body.output_format, watermark: body.watermark,
      references: refs.map((r, i) => ({ index: i + 1, mime: r.mime, bytes: r.bytes, width: r.width, height: r.height, sha256: r.sha256, label: input.references[i]?.label || '' })),
    };
    await acquire();
    let response;
    let text = '';
    let parsed = null;
    try {
      try {
        response = await fetchImpl(`${baseUrl}/images/generations`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.any ? AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(input.signal ? [input.signal] : [])]) : AbortSignal.timeout(timeoutMs),
        });
        text = await response.text();
      } catch (error) {
        const cause = error?.name === 'TimeoutError' ? `超过 ${Math.round(timeoutMs / 1000)} 秒没有返回` : (error?.message || String(error));
        const c = classifyUpstreamError({ cause });
        const meta = { id, status: 'uncertain', startedAt, finishedAt: now().toISOString(), key: maskKey(key), request: requestSummary, error: c };
        writeFileSync(metadataPath, JSON.stringify(meta, null, 2), { flag: 'wx' });
        throw new SeedreamError(c.code, c.message, { metadataPath });
      }
    } finally {
      release();
    }
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
    const requestId = response.headers.get('x-request-id') || response.headers.get('x-tt-logid') || '';
    if (!response.ok) {
      const c = classifyUpstreamError({ status: response.status, body: parsed });
      const meta = { id, status: 'failed', httpStatus: response.status, requestId, startedAt, finishedAt: now().toISOString(), key: maskKey(key), request: requestSummary, error: c, upstream: parsed?.error || text.slice(0, 1000) };
      writeFileSync(metadataPath, JSON.stringify(meta, null, 2), { flag: 'wx' });
      throw new SeedreamError(c.code, c.message, { httpStatus: response.status, requestId, metadataPath, retryable: c.retryable });
    }
    const item = Array.isArray(parsed?.data) ? parsed.data.find((d) => d && (d.b64_json || d.url)) : null;
    const usage = parsed?.usage || {};
    // 先写 metadata：请求 ID 和 usage 不会因为后面解码或写盘失败而丢失
    const meta = { id, status: item ? 'received' : 'no_image', httpStatus: response.status, requestId, model: parsed?.model || model, created: parsed?.created, usage, startedAt, finishedAt: now().toISOString(), key: maskKey(key), request: requestSummary };
    writeFileSync(metadataPath, JSON.stringify(meta, null, 2), { flag: 'wx' });
    if (!item) {
      const evidence = JSON.stringify(parsed || text).slice(0, 2000);
      writeFileSync(metadataPath, JSON.stringify({ ...meta, evidence }, null, 2));
      throw new SeedreamError('NO_IMAGE', 'HTTP 200 但响应里没有图片（可能被内容审核拦下）。已保留响应证据，不要直接重试。', { requestId, metadataPath });
    }
    let bytes;
    if (item.b64_json) bytes = Buffer.from(item.b64_json, 'base64');
    else {
      // 链接只保留 24 小时：立即下载
      const r = await fetchImpl(item.url, { signal: AbortSignal.timeout(120_000) });
      if (!r.ok) throw new SeedreamError('DOWNLOAD_FAILED', `生成成功但下载图片失败（HTTP ${r.status}）。链接 24 小时内有效：${item.url}`, { requestId, metadataPath, url: item.url });
      bytes = Buffer.from(await r.arrayBuffer());
    }
    const info = imageInfo(bytes);
    if (!info) throw new SeedreamError('BAD_IMAGE', '返回的内容解码后不是图片', { requestId, metadataPath });
    const warnings = [];
    if (info.width && info.height && (info.width !== sized.width || info.height !== sized.height)) warnings.push(`实际尺寸 ${info.width}×${info.height}，请求 ${sized.size}`);
    try {
      writeFileSync(outputPath, bytes, { flag: 'wx' });
    } catch (error) {
      // 写盘失败：先把原图放到临时目录，避免重新生成
      const rescue = join(tmpdir(), `tkf-rescue-${id}.${info.format === 'jpeg' ? 'jpg' : info.format}`);
      try { writeFileSync(rescue, bytes); } catch { /* ignore */ }
      throw new SeedreamError('SAVE_FAILED', `图片已生成但保存失败（${error.message}）。原图暂存在 ${rescue}`, { requestId, metadataPath, rescue });
    }
    writeFileSync(metadataPath, JSON.stringify({ ...meta, status: 'saved', output: { path: outputPath, format: info.format, width: info.width, height: info.height, bytes: bytes.length }, warnings }, null, 2));
    return { id, requestId, usage, width: info.width, height: info.height, size: sized.size, outputPath, metadataPath, warnings, format: info.format };
  }

  return {
    generate,
    computeSize: (o) => computeSize({ minPixels, maxPixels, ...o }),
    get configured() { return keys.length > 0; },
    status: () => ({ configured: keys.length > 0, keyCount: keys.length, model, active, waiting: waiters.length, concurrency }),
  };
}
