import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { computeSize, prepareReference, buildRequestBody, classifyUpstreamError, createSeedream, SeedreamError } from '../src/providers/seedream.mjs';
import { startMockUpstream, makePng } from './helpers/mock-upstream.mjs';

test('尺寸换算与接入说明第 7 节的表一致', () => {
  const cases = [
    ['1K', '1:1', '1024x1024'], ['1K', '3:4', '880x1168'], ['1K', '16:9', '1360x768'], ['1K', '970x300', '1840x560'],
    ['1.5K', '1:1', '1536x1536'], ['1.5K', '3:4', '1328x1760'], ['1.5K', '16:9', '2048x1152'], ['1.5K', '970x300', '2752x848'],
    ['2K', '1:1', '2048x2048'], ['2K', '3:4', '1760x2352'], ['2K', '16:9', '2720x1536'], ['2K', '970x300', '3680x1136'],
  ];
  for (const [quality, ratio, expected] of cases) assert.equal(computeSize({ quality, ratio }).size, expected, `${quality} ${ratio}`);
});

test('尺寸校验：总像素、宽高比、档位', () => {
  assert.throws(() => computeSize({ width: 500, height: 500 }), /总像素/);
  assert.throws(() => computeSize({ width: 4096, height: 4096 }), /总像素/);
  assert.throws(() => computeSize({ width: 20000, height: 1000, maxPixels: 1e9 }), /宽高比/);
  assert.throws(() => computeSize({ quality: '4K', ratio: '1:1' }), /档位/);
  assert.equal(computeSize({ width: 1536, height: 2048 }).size, '1536x2048');
  // 官方 5.5 的上限更高：可配置
  assert.equal(computeSize({ width: 2880, height: 2880, maxPixels: 8_294_400 }).size, '2880x2880');
});

test('参考图：按文件头识别，只收 JPG/PNG/WebP，限制大小，小写 MIME 的 Data URL', () => {
  const png = makePng(16, 16);
  const ref = prepareReference(png);
  assert.equal(ref.mime, 'image/png');
  assert.ok(ref.dataUrl.startsWith('data:image/png;base64,'));
  assert.equal(ref.width, 16);
  assert.throws(() => prepareReference(Buffer.from('not an image')), /不是图片/);
  assert.throws(() => prepareReference(Buffer.from('GIF89a................')), /只支持/);
  assert.throws(() => prepareReference(png, { maxBytes: 10 }), /超过/);
});

test('请求体：没有参考图省略 image；一张传字符串；多张传数组保持顺序；不带旧字段', () => {
  const base = { model: 'doubao-seedream-5-5-261028', prompt: '白底产品图', size: '1328x1760' };
  const none = buildRequestBody(base);
  assert.equal('image' in none, false);
  assert.equal(none.response_format, 'b64_json');
  assert.equal(none.output_format, 'png');
  assert.equal(none.watermark, false);
  assert.equal('stream' in none, false);
  assert.equal('sequential_image_generation' in none, false);
  assert.equal(typeof buildRequestBody({ ...base, images: ['data:a'] }).image, 'string');
  assert.deepEqual(buildRequestBody({ ...base, images: ['data:1', 'data:2'] }).image, ['data:1', 'data:2']);
  assert.throws(() => buildRequestBody({ ...base, prompt: ' ' }), /提示词/);
});

test('错误归类：429 区分限流和余额不足；5xx 和超时是“结果不确定”', () => {
  assert.equal(classifyUpstreamError({ status: 429, body: { error: { code: 'RateLimitExceeded.EndpointIPMExceeded', message: 'IPM' } } }).code, 'RATE_LIMIT');
  assert.equal(classifyUpstreamError({ status: 429, body: { error: { code: 'QuotaExceeded', message: 'insufficient balance' } } }).code, 'QUOTA');
  assert.equal(classifyUpstreamError({ status: 401, body: {} }).code, 'AUTH');
  assert.equal(classifyUpstreamError({ status: 404, body: {} }).code, 'MODEL_NOT_FOUND');
  assert.equal(classifyUpstreamError({ status: 400, body: {} }).code, 'BAD_REQUEST');
  assert.equal(classifyUpstreamError({ status: 502, body: {} }).code, 'UNCERTAIN');
  assert.equal(classifyUpstreamError({ cause: 'timeout' }).code, 'UNCERTAIN');
});

test('生成：先写 metadata 再存 PNG，记下请求 ID 和 usage；已有文件拒绝覆盖；Key 轮询', async (t) => {
  const mock = await startMockUpstream();
  t.after(() => mock.close());
  const dir = mkdtempSync(join(tmpdir(), 'tkf-sd-'));
  const sd = createSeedream({ keys: ['key-a', 'key-b'], baseUrl: mock.url });
  const out = await sd.generate({ prompt: '图1是版型参考', quality: '1K', ratio: '3:4', references: [{ buffer: makePng(64, 64), label: '版型' }, { buffer: makePng(32, 32) }], outDir: dir, baseName: 'QY01' });
  assert.equal(out.size, '880x1168');
  assert.equal(out.width, 880);
  assert.equal(out.requestId, 'req-1');
  assert.ok(existsSync(out.outputPath));
  const meta = JSON.parse(readFileSync(out.metadataPath, 'utf8'));
  assert.equal(meta.status, 'saved');
  assert.equal(meta.requestId, 'req-1');
  assert.equal(meta.request.references.length, 2);
  assert.ok(!JSON.stringify(meta).includes('key-a'), 'metadata 里不能有完整 Key');
  assert.deepEqual(mock.calls[0].body.image.length, 2);
  assert.equal(mock.calls[0].body.size, '880x1168');
  await assert.rejects(sd.generate({ prompt: 'x', quality: '1K', ratio: '1:1', outDir: dir, baseName: 'QY01' }), (e) => e.code === 'EXISTS');
  await sd.generate({ prompt: 'x', quality: '1K', ratio: '1:1', outDir: dir, baseName: 'QY02' });
  assert.equal(mock.calls[0].auth, 'Bearer key-a');
  assert.equal(mock.calls[1].auth, 'Bearer key-b');
});

test('生成失败分支：没有 Key、HTTP 200 无图、5xx、超时', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tkf-sd-'));
  await assert.rejects(createSeedream({ keys: [] }).generate({ prompt: 'x' }), (e) => e.code === 'NOT_CONFIGURED');

  const noImage = await startMockUpstream({ mode: { noImage: true } });
  t.after(() => noImage.close());
  await assert.rejects(createSeedream({ keys: ['k'], baseUrl: noImage.url }).generate({ prompt: 'x', quality: '1K', ratio: '1:1', outDir: dir, baseName: 'n1' }), (e) => e.code === 'NO_IMAGE' && existsSync(e.metadataPath));

  const bad = await startMockUpstream({ mode: { imageStatus: 503 } });
  t.after(() => bad.close());
  await assert.rejects(createSeedream({ keys: ['k'], baseUrl: bad.url }).generate({ prompt: 'x', quality: '1K', ratio: '1:1', outDir: dir, baseName: 'n2' }), (e) => e.code === 'UNCERTAIN');
  assert.equal(JSON.parse(readFileSync(join(dir, 'n2.metadata.json'), 'utf8')).status, 'failed');

  const hang = await startMockUpstream({ mode: { hang: true } });
  t.after(() => { hang.server.closeAllConnections?.(); return hang.close(); });
  await assert.rejects(createSeedream({ keys: ['k'], baseUrl: hang.url, timeoutMs: 300 }).generate({ prompt: 'x', quality: '1K', ratio: '1:1', outDir: dir, baseName: 'n3' }), (e) => e.code === 'UNCERTAIN' && /结果可能已经产生/.test(e.message));
  // 只发一次，不自动重试
  assert.equal(hang.calls.length, 1);
});

test('并发上限：超过 SEEDREAM_CONCURRENCY 的请求排队', async (t) => {
  const mock = await startMockUpstream();
  t.after(() => mock.close());
  const dir = mkdtempSync(join(tmpdir(), 'tkf-sd-'));
  const sd = createSeedream({ keys: ['k'], baseUrl: mock.url, concurrency: 1 });
  const a = sd.generate({ prompt: 'a', quality: '1K', ratio: '1:1', outDir: dir, baseName: 'c1' });
  const b = sd.generate({ prompt: 'b', quality: '1K', ratio: '1:1', outDir: dir, baseName: 'c2' });
  assert.equal(sd.status().waiting, 1);
  await Promise.all([a, b]);
  assert.equal(sd.status().active, 0);
  writeFileSync(join(dir, 'done'), '1');
});

test('SeedreamError 带错误码', () => {
  const e = new SeedreamError('X', 'msg', { requestId: 'r' });
  assert.equal(e.code, 'X');
  assert.equal(e.requestId, 'r');
});
