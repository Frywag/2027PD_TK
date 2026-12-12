#!/usr/bin/env node
// Seedream 5.5 命令行示例（对应接入说明第 5 节的 seedream_example.py，零依赖 Node 版）。
//
//   # 只校验参数，不发请求，不读 Key
//   node scripts/seedream-example.mjs --prompt "一双红色袜子的白底产品图" --size 1.5K --dry-run
//   # 以下命令会发起真实收费请求（每次只发一次，不自动重试）
//   ARK_API_KEY=… node scripts/seedream-example.mjs --prompt "一双红色袜子的白底产品图" --size 1.5K --output result.png
//   node scripts/seedream-example.mjs --prompt "保留图1商品，换成浅灰背景" --image product.png --size 1536x2048 --output edited.png
//   node scripts/seedream-example.mjs --prompt "让图2人物穿图1服装" --image clothing.png --image model.jpg --size 1.5K --ratio 3:4 --output merged.png
//
// 不自动加载 .env：Key 放进进程环境的 ARK_API_KEY 或 ARK_API_KEYS（同时存在时优先单数；逗号列表只取第一条）。
// 先写 *.metadata.json（请求 ID、usage），再解码保存 PNG；输出文件已存在会提前拒绝。
// 示例支持官方最新总像素上限（8294400）；工作台本身按 .env 的 SEEDREAM_MAX_PIXELS（默认 4624220）。
import { readFileSync, existsSync } from 'node:fs';
import { dirname, basename, resolve, extname } from 'node:path';
import { computeSize, prepareReference, buildRequestBody, createSeedream, QUALITY_SIDE } from '../src/providers/seedream.mjs';

const args = process.argv.slice(2);
const opt = { images: [], size: '1.5K', ratio: '3:4', output: '', dryRun: false, prompt: '' };
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--prompt') opt.prompt = args[++i] || '';
  else if (a === '--image') opt.images.push(args[++i]);
  else if (a === '--size') opt.size = args[++i];
  else if (a === '--ratio') opt.ratio = args[++i];
  else if (a === '--output') opt.output = args[++i];
  else if (a === '--model') opt.model = args[++i];
  else if (a === '--dry-run') opt.dryRun = true;
  else if (a === '-h' || a === '--help') { console.log(readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(1, 16).join('\n')); process.exit(0); }
  else { console.error(`不认识的参数：${a}`); process.exit(2); }
}
const fail = (m) => { console.error(`✗ ${m}`); process.exit(1); };
if (!opt.prompt.trim()) fail('缺少 --prompt');
if (opt.images.length > 10) fail('参考图最多 10 张');

const limits = { minPixels: 921_600, maxPixels: 8_294_400 };
let sized;
try {
  sized = QUALITY_SIDE[opt.size]
    ? computeSize({ quality: opt.size, ratio: opt.ratio, ...limits })
    : computeSize({ width: Number(opt.size.split(/x|×/i)[0]), height: Number(opt.size.split(/x|×/i)[1]), ...limits });
} catch (error) { fail(error.message); }

const refs = opt.images.map((file, i) => {
  if (!existsSync(file)) fail(`找不到图片：${file}`);
  try { return prepareReference(readFileSync(file), { label: `图${i + 1}（${basename(file)}）` }); } catch (error) { return fail(error.message); }
});
const model = opt.model || process.env.SEEDREAM_MODEL || 'doubao-seedream-5-5-261028';
const body = buildRequestBody({ model, prompt: opt.prompt, size: sized.size, images: refs.map((r) => r.dataUrl) });
console.log(`模型 ${model}；上游尺寸 ${sized.size}（${(sized.pixels / 1e6).toFixed(2)} MP）；参考图 ${refs.length} 张${refs.length ? `（${refs.map((r) => `${r.mime} ${(r.bytes / 1024).toFixed(0)}KB`).join('，')}）` : ''}`);
if (opt.dryRun) {
  console.log('dry-run：参数校验通过，没有发送请求。请求体（参考图已省略）：');
  console.log(JSON.stringify({ ...body, image: body.image ? '[已省略]' : undefined }, null, 2));
  process.exit(0);
}
const key = (process.env.ARK_API_KEY || process.env.ARK_API_KEYS || '').split(',')[0].trim();
if (!key) fail('没有 ARK_API_KEY / ARK_API_KEYS 环境变量');
if (!opt.output) fail('缺少 --output（例如 result.png）');
const out = resolve(opt.output);
if (existsSync(out)) fail(`输出文件已存在，不覆盖：${out}`);
const sd = createSeedream({ keys: [key], baseUrl: (process.env.ARK_BASE_URL || 'https://ark.cn-beijing.volces.com/api/v3').replace(/\/$/, ''), model, ...limits });
try {
  const r = await sd.generate({
    prompt: opt.prompt,
    ...(QUALITY_SIDE[opt.size] ? { quality: opt.size, ratio: opt.ratio } : { width: sized.width, height: sized.height }),
    references: opt.images.map((file) => ({ buffer: readFileSync(file), label: basename(file) })),
    outDir: dirname(out),
    baseName: basename(out, extname(out)),
  });
  console.log(`✓ 已保存 ${r.outputPath}（${r.width}×${r.height}）`);
  console.log(`  请求 ID：${r.requestId || '（无）'}  usage：${JSON.stringify(r.usage)}`);
  console.log(`  元数据：${r.metadataPath}`);
  for (const w of r.warnings) console.log(`  ! ${w}`);
} catch (error) {
  fail(`${error.code || ''} ${error.message}${error.metadataPath ? `（证据：${error.metadataPath}）` : ''}`);
}
