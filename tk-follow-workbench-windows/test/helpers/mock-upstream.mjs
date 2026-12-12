// 模拟火山方舟上游：/images/generations（Seedream）和 /chat/completions（文字/视觉模型）。
// 接入说明第 9 节：新接入优先用模拟上游验证文生图、单图、多图、返回解析和失败分支。
// 单独运行：node test/helpers/mock-upstream.mjs 4500   然后 .env 里 ARK_BASE_URL=http://127.0.0.1:4500/api/v3
import http from 'node:http';
import { deflateSync } from 'node:zlib';

function crc32(buf) {
  let c = -1;
  for (const byte of buf) { c ^= byte; for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); }
  return (c ^ -1) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
/** 纯色 PNG（带一条对角色带，看得出是生成的）。 */
export function makePng(width, height, [r, g, b] = [200, 120, 140]) {
  const row = Buffer.alloc(1 + width * 3);
  const raw = Buffer.alloc((1 + width * 3) * height);
  for (let y = 0; y < height; y++) {
    row[0] = 0;
    for (let x = 0; x < width; x++) {
      const band = Math.abs(x / width - y / height) < 0.04;
      row[1 + x * 3] = band ? 255 : r; row[2 + x * 3] = band ? 255 : g; row[3 + x * 3] = band ? 255 : b;
    }
    row.copy(raw, y * row.length);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const VISION_REPLY = {
  axes: { length: { value: '大腿中', conf: 0.9 }, dress_shape: { value: '收腰扩摆', conf: 0.85 }, texture: { value: '镂空花型', conf: 0.8 }, motif: { value: '小碎花', conf: 0.8 }, collar: { value: 'V领', conf: 0.9 }, sleeve_length: { value: '短袖', conf: 0.9 }, sleeve_shape: { value: '蓬起袖', conf: 0.8 }, color_family: { value: '粉', conf: 0.9 }, color_saturation: { value: '中饱和', conf: 0.7 }, color_value: { value: '浅', conf: 0.7 }, garment_type: { value: '连衣裙', conf: 0.95 } },
  rulers: { line: '柔', decoration: '繁', era: '经典' }, fit: '合身', skin: '中', season: '春夏', body: '标准', decorations: ['lace', 'puff'], selling_point_3s: true,
};
const COPY_REPLY = {
  positioning: { cn: '春日约会的甜美碎花迷你裙', en: 'The sweet floral mini for every spring date.' },
  evidence: [{ 卖点: '蕾丝镂空', TK标题: 'lace trim', 好评: '质感好', 差评: '', 品牌怎么说: 'romantic lace', 我们怎么用: '主图特写' }],
  priorities: [{ 优先级: 1, 卖点中文: '蕾丝镂空', 英文短句: 'Delicate lace details', 证据: 'TK 标题+好评', 能不能直接用: '可以直接用' }],
  mainImages: Array.from({ length: 9 }, (_, i) => ({ 图: `主图${i + 1}`, 画面: i === 0 ? '白底正面' : '场景', 图上文字EN: '', 中文: '', 解决什么: '' })),
  detailModules: [{ 顺序: 1, 模块: '版型', 内容: '收腰扩摆', 对应买家问题: '显不显瘦' }],
};

export function startMockUpstream({ port = 0, mode = {} } = {}) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    let body = {};
    try { body = JSON.parse(raw || '{}'); } catch { body = {}; }
    calls.push({ path: req.url, auth: req.headers.authorization, body: { ...body, image: Array.isArray(body.image) ? body.image.map((s) => s.slice(0, 40)) : typeof body.image === 'string' ? body.image.slice(0, 40) : undefined } });
    const send = (status, obj, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', 'x-request-id': `req-${calls.length}`, ...headers }); res.end(JSON.stringify(obj)); };
    // 假图片（商品主图、TK 图），给下载和以图搜款用
    if (req.method === 'GET' && req.url.startsWith('/img/')) { res.writeHead(200, { 'content-type': 'image/png' }); return res.end(makePng(60, 80, [180, 140, 160])); }
    if (req.url.endsWith('/images/generations')) {
      if (mode.imageStatus) return send(mode.imageStatus, { error: { code: mode.imageCode || 'Mock', message: mode.imageMessage || 'mock error' } });
      if (mode.noImage) return send(200, { model: body.model, data: [], usage: { generated_images: 0 } });
      if (mode.hang) return; // 不返回：测超时
      const [w, h] = String(body.size || '1024x1024').split('x').map(Number);
      const png = makePng(Math.min(w, 2048), Math.min(h, 2048));
      return send(200, { model: body.model, created: Math.floor(Date.now() / 1000), data: [{ b64_json: png.toString('base64'), size: body.size }], usage: { generated_images: 1, output_tokens: 4096, total_tokens: 4096 } });
    }
    if (req.url.endsWith('/chat/completions')) {
      const vision = JSON.stringify(body.messages || []).includes('image_url');
      return send(200, { model: body.model, choices: [{ message: { role: 'assistant', content: JSON.stringify(vision ? VISION_REPLY : COPY_REPLY) } }], usage: { prompt_tokens: 1200, completion_tokens: 300 } });
    }
    send(404, { error: { message: 'not found' } });
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve({ server, calls, url: `http://127.0.0.1:${server.address().port}/api/v3`, close: () => new Promise((r) => server.close(r)) })));
}

if (process.argv[1] && process.argv[1].endsWith('mock-upstream.mjs')) {
  const port = Number(process.argv[2]) || 4500;
  startMockUpstream({ port }).then(({ url }) => console.log(`模拟方舟上游：${url}`));
}
