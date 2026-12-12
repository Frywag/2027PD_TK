// HTTP 小工具：JSON 响应、读请求体（带上限）、multipart 解析、下载头、静态文件。
import { existsSync, statSync, createReadStream } from 'node:fs';
import { join, extname, resolve, sep } from 'node:path';

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const notFound = (what = '不存在') => new HttpError(404, what);
export const badRequest = (message) => new HttpError(400, message);

export function json(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

export async function rawBody(req, limit = 60 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, `上传内容太大（上限 ${Math.round(limit / 1024 / 1024)}MB）`);
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

export async function jsonBody(req, limit = 60 * 1024 * 1024) {
  const raw = await rawBody(req, limit);
  if (!raw.length) return {};
  try { return JSON.parse(raw.toString('utf8')); } catch { throw badRequest('请求内容不是合法的 JSON'); }
}

/**
 * multipart/form-data → { fields: {name: value}, files: [{ field, filename, contentType, buffer }] }。
 * 同名字段多次出现时 fields[name] 是数组。
 */
export function parseMultipart(buffer, contentType = '') {
  const m = String(contentType).match(/boundary=(?:"([^"]+)"|([^;]+))/i);
  if (!m) throw badRequest('缺少 multipart 分隔符');
  const boundary = Buffer.from(`--${m[1] || m[2]}`);
  const fields = {};
  const files = [];
  let pos = buffer.indexOf(boundary);
  while (pos >= 0) {
    const start = pos + boundary.length;
    if (buffer.subarray(start, start + 2).toString() === '--') break;
    const headerEnd = buffer.indexOf('\r\n\r\n', start);
    if (headerEnd < 0) break;
    const head = buffer.subarray(start + 2, headerEnd).toString('utf8');
    const next = buffer.indexOf(boundary, headerEnd + 4);
    if (next < 0) break;
    const body = buffer.subarray(headerEnd + 4, next - 2);
    const disposition = (head.match(/content-disposition:([^\r\n]*)/i) || [])[1] || '';
    const name = (disposition.match(/\bname="([^"]*)"/i) || [])[1] || '';
    const filenameStar = (disposition.match(/filename\*=UTF-8''([^;\r\n]+)/i) || [])[1];
    const filename = filenameStar ? decodeURIComponent(filenameStar) : (disposition.match(/\bfilename="([^"]*)"/i) || [])[1];
    const type = ((head.match(/content-type:([^\r\n]*)/i) || [])[1] || '').trim();
    if (filename !== undefined) files.push({ field: name, filename, contentType: type, buffer: Buffer.from(body) });
    else {
      const value = body.toString('utf8');
      if (name in fields) fields[name] = [].concat(fields[name], value);
      else fields[name] = value;
    }
    pos = next;
  }
  return { fields, files };
}

export function contentDisposition(filename, fallback = 'download.bin') {
  const ascii = String(fallback || 'download.bin').replace(/[^\w.-]+/g, '_') || 'download.bin';
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

export function sendFile(res, status, buffer, { type = 'application/octet-stream', filename = '', fallback = 'download.bin' } = {}) {
  const headers = { 'content-type': type, 'cache-control': 'no-store' };
  if (filename) headers['content-disposition'] = contentDisposition(filename, fallback);
  res.writeHead(status, headers);
  res.end(buffer);
}

export const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.csv': 'text/csv; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8', '.zip': 'application/zip', '.pdf': 'application/pdf',
};

/** 安全地把 base 下的 relative 解析成绝对路径；越界返回 ''。 */
export function safeJoin(base, relative) {
  const root = resolve(base);
  const target = resolve(join(root, String(relative || '')));
  return target === root || target.startsWith(root + sep) ? target : '';
}

/** 静态文件（支持 Range，视频可拖动）。返回 true 表示已处理。 */
export function serveStatic(req, res, base, relative, { cache = 'no-cache' } = {}) {
  const file = safeJoin(base, relative);
  if (!file || !existsSync(file)) return false;
  const stat = statSync(file);
  if (!stat.isFile()) return false;
  const type = MIME[extname(file).toLowerCase()] || 'application/octet-stream';
  const range = String(req.headers.range || '').match(/^bytes=(\d*)-(\d*)$/);
  if (range && stat.size > 0) {
    const start = range[1] ? Number(range[1]) : Math.max(0, stat.size - Number(range[2] || 0));
    const end = range[1] && range[2] ? Math.min(Number(range[2]), stat.size - 1) : stat.size - 1;
    if (start > end || start >= stat.size) { res.writeHead(416, { 'content-range': `bytes */${stat.size}` }); res.end(); return true; }
    res.writeHead(206, { 'content-type': type, 'content-range': `bytes ${start}-${end}/${stat.size}`, 'accept-ranges': 'bytes', 'content-length': end - start + 1, 'cache-control': cache });
    createReadStream(file, { start, end }).pipe(res);
    return true;
  }
  res.writeHead(200, { 'content-type': type, 'content-length': stat.size, 'accept-ranges': 'bytes', 'cache-control': cache });
  if (req.method === 'HEAD') { res.end(); return true; }
  createReadStream(file).pipe(res);
  return true;
}
