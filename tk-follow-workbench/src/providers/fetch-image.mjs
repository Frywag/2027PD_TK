// 服务端下载图片：带浏览器一样的请求头，Referer 用图片所在的网站；检查下回来的真是图片。
// macOS 上可选用系统自带的 sips 把大图缩到最长边 1600、转 JPEG（和 8099 项目参考图压缩策略一致）。
import { execFile } from 'node:child_process';
import { writeFileSync, readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { imageInfo } from '../lib/image-info.mjs';

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
// 不照抄 Chrome 的 Accept（image/avif,image/webp,…）：Shopify 等图床按 Accept 挑格式，写了 avif 就回 AVIF，
// 而本地视觉模型、Seedream、图片识别都不认 AVIF。只要 JPEG/PNG，图床就回原格式。
export const IMAGE_ACCEPT = 'image/jpeg,image/png,image/gif;q=0.9,*/*;q=0.5';
const isAvif = (b) => b.length >= 12 && b.toString('ascii', 4, 8) === 'ftyp' && /^(avif|avis)$/.test(b.toString('ascii', 8, 12));

/** AVIF → JPEG：macOS 13 以上自带的 sips 能读 AVIF；别的系统、或者转不了时返回 null。 */
export async function avifToJpeg(buffer, { platform = process.platform, run = execFile } = {}) {
  if (platform !== 'darwin') return null;
  const dir = mkdtempSync(join(tmpdir(), 'tkf-avif-'));
  try {
    const src = join(dir, 'in.avif');
    const out = join(dir, 'out.jpg');
    writeFileSync(src, buffer);
    await new Promise((resolve, reject) => run('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '90', src, '--out', out], { timeout: 30_000 }, (e) => (e ? reject(e) : resolve())));
    const next = readFileSync(out);
    return imageInfo(next) ? next : null;
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function refererFor(url) {
  try {
    const u = new URL(url);
    if (/echotik/.test(u.hostname)) return 'https://echotik.live/';
    if (/tiktok|ibyteimg|byteimg|tiktokcdn/.test(u.hostname)) return 'https://www.tiktok.com/';
    return `${u.protocol}//${u.hostname}/`;
  } catch { return ''; }
}

export async function downloadImage(url, { maxBytes = 30 * 1024 * 1024, timeoutMs = 30_000, fetchImpl = fetch, platform = process.platform, run = execFile } = {}) {
  if (!/^https?:\/\//i.test(String(url || ''))) throw new Error(`不是图片链接：${String(url).slice(0, 80)}`);
  const response = await fetchImpl(url, {
    headers: { 'user-agent': UA, accept: IMAGE_ACCEPT, referer: refererFor(url) },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`下载图片失败 HTTP ${response.status}`);
  const length = Number(response.headers.get('content-length') || 0);
  if (length > maxBytes) throw new Error(`图片太大（${Math.round(length / 1024 / 1024)}MB）`);
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length > maxBytes) throw new Error('图片太大');
  const info = imageInfo(buffer);
  if (!info && isAvif(buffer)) {
    // 链接本身指定了 AVIF（不看 Accept）：在 Mac 上转成 JPEG 再用
    const jpg = await avifToJpeg(buffer, { platform, run });
    if (jpg) return { buffer: jpg, info: imageInfo(jpg), convertedFrom: 'avif' };
    throw new Error('图片是 AVIF 格式，本机转不成 JPEG（要 macOS 13 以上自带的 sips）');
  }
  if (!info) {
    const type = response.headers.get('content-type') || '';
    // 链接是商品页：取 og:image 再下一次
    if (/text\/html/.test(type)) {
      const og = buffer.toString('utf8').match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)/i);
      if (og) return downloadImage(new URL(og[1], url).toString(), { maxBytes, timeoutMs, fetchImpl, platform, run });
    }
    throw new Error(`下载回来的不是图片（${type || '未知类型'}）`);
  }
  return { buffer, info };
}

/**
 * 看图打标用的图：统一转成 JPEG、长边缩到 maxSide（macOS 自带 sips）。
 * 本地模型（llama.cpp）不认 webp，TikTok 图片又多是 webp，所以不管大小都转。没有 sips 的系统原样返回。
 */
export async function toJpeg(buffer, { maxSide = 640, quality = 82, platform = process.platform } = {}) {
  const info = imageInfo(buffer);
  if (!info) return { buffer, mime: 'application/octet-stream', converted: false };
  const long = Math.max(info.width || 0, info.height || 0);
  if (info.format === 'jpeg' && long && long <= maxSide) return { buffer, mime: 'image/jpeg', converted: false };
  if (platform !== 'darwin') return { buffer, mime: info.mime, converted: false };
  const dir = mkdtempSync(join(tmpdir(), 'tkf-vlm-'));
  try {
    const src = join(dir, `in.${info.format === 'jpeg' ? 'jpg' : info.format}`);
    const out = join(dir, 'out.jpg');
    writeFileSync(src, buffer);
    // 只缩不放：长边本来就小于 maxSide 时不加 -Z
    const args = [...(!long || long > maxSide ? ['-Z', String(maxSide)] : []), '-s', 'format', 'jpeg', '-s', 'formatOptions', String(quality), src, '--out', out];
    await new Promise((resolve, reject) => execFile('sips', args, { timeout: 30_000 }, (e) => (e ? reject(e) : resolve())));
    const next = readFileSync(out);
    return imageInfo(next) ? { buffer: next, mime: 'image/jpeg', converted: true } : { buffer, mime: info.mime, converted: false };
  } catch {
    return { buffer, mime: info.mime, converted: false };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 参考图压缩：<1MB 原样；≥1MB 且长边 >1600，或 ≥2MB → 最长边 1600、JPEG 85（只在 macOS 有 sips 时做）。 */
export async function shrinkForReference(buffer, { platform = process.platform } = {}) {
  const info = imageInfo(buffer);
  if (!info) return { buffer, shrunk: false };
  const long = Math.max(info.width, info.height);
  const need = buffer.length >= 2 * 1024 * 1024 || (buffer.length >= 1024 * 1024 && long > 1600);
  if (!need || platform !== 'darwin') return { buffer, shrunk: false };
  const dir = mkdtempSync(join(tmpdir(), 'tkf-sips-'));
  try {
    const src = join(dir, `in.${info.format === 'jpeg' ? 'jpg' : info.format}`);
    const out = join(dir, 'out.jpg');
    writeFileSync(src, buffer);
    await new Promise((resolve, reject) => execFile('sips', ['-Z', '1600', '-s', 'format', 'jpeg', '-s', 'formatOptions', '85', src, '--out', out], { timeout: 30_000 }, (e) => (e ? reject(e) : resolve())));
    const next = readFileSync(out);
    return imageInfo(next) ? { buffer: next, shrunk: true } : { buffer, shrunk: false };
  } catch {
    return { buffer, shrunk: false };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
