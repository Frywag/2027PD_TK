// 录制用的假上游：大模型（OpenAI 兼容 /chat/completions）和 Seedream（/images/generations）。
// 通过真的 createLlm / createSeedream 的 fetchImpl 注入，所以请求体、解析、落盘、报错都走真代码，只是不出网。
import { deflateSync } from 'node:zlib';
import { visionFor, copyReplyFor, TK_PRODUCTS } from './dataset.mjs';

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener?.('abort', () => { clearTimeout(t); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); }, { once: true });
});

// ---------- PNG ----------
const CRC = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
function crc32(buf) { let c = -1; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; }
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
/** 纯色 PNG（上半部分一个颜色、下半部分另一个，压缩后很小）。 */
export function makePng(width, height, top = [232, 120, 104], bottom = top) {
  const rowLen = 1 + width * 3;
  const rowTop = Buffer.alloc(rowLen);
  const rowBottom = Buffer.alloc(rowLen);
  for (let x = 0; x < width; x++) { rowTop.set(top, 1 + x * 3); rowBottom.set(bottom, 1 + x * 3); }
  const raw = Buffer.alloc(rowLen * height);
  for (let y = 0; y < height; y++) (y < height * 0.62 ? rowTop : rowBottom).copy(raw, y * rowLen);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

// ---------- 大模型 ----------
export function createFakeLlmFetch({ log = () => {} } = {}) {
  let n = 0;
  return async function fakeLlmFetch(url, init = {}) {
    const body = JSON.parse(init.body || '{}');
    const text = JSON.stringify(body.messages || []);
    n += 1;
    if (/image_url/.test(text)) {
      const img = (text.match(/"url":"([^"]+)"/) || [])[1] || '';
      await sleep(140 + (n % 5) * 35, init.signal);
      const reply = visionFor(img);
      log('vision', img);
      return json(200, { id: `chatcmpl-demo-${n}`, model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(reply) }, finish_reason: 'stop' }], usage: { prompt_tokens: 1760 + (n % 7) * 13, completion_tokens: 286 + (n % 9) * 7, total_tokens: 2046 + (n % 7) * 13 + (n % 9) * 7 } });
    }
    // 卖点文案：从提示词里的商品 ID 找到款
    const pid = (text.match(/商品ID\\":\\"(\d{15,22})/) || text.match(/"商品ID":"(\d{15,22})"/) || [])[1] || TK_PRODUCTS[0].id;
    await sleep(2600, init.signal);
    log('copy', pid);
    return json(200, { id: `chatcmpl-demo-${n}`, model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(copyReplyFor(pid)) }, finish_reason: 'stop' }], usage: { prompt_tokens: 2684, completion_tokens: 1912, total_tokens: 4596 } });
  };
}

// ---------- Seedream ----------
const PALETTE = [[[236, 132, 116], [244, 225, 206]], [[96, 150, 196], [238, 229, 214]], [[214, 98, 120], [246, 232, 220]], [[78, 140, 126], [236, 230, 212]]];
export function createFakeSeedreamFetch({ delayMs = 2000 } = {}) {
  let n = 0;
  return async function fakeSeedreamFetch(url, init = {}) {
    const body = JSON.parse(init.body || '{}');
    n += 1;
    const k = n;
    const [w, h] = String(body.size || '1024x1024').split('x').map(Number);
    await sleep(delayMs + (k % 2) * 450, init.signal);
    const [top, bottom] = PALETTE[k % PALETTE.length];
    const png = makePng(w, h, top, bottom);
    const requestId = `0217${(1733000000000 + k * 1379).toString()}${String(k).padStart(6, '0')}demo`;
    return json(200, { model: body.model, created: Math.floor(Date.now() / 1000), data: [{ b64_json: png.toString('base64'), size: body.size }], usage: { generated_images: 1, output_tokens: Math.round((w * h) / 256), total_tokens: Math.round((w * h) / 256) } }, { 'x-request-id': requestId });
  };
}
