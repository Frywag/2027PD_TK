// 按文件头识别图片格式并读出宽高（不解码像素）。
// Seedream 参考图只接受真正的图片：不看扩展名，看字节。

export function sniffImage(buffer) {
  const b = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  if (b.length >= 8 && b.readUInt32BE(0) === 0x89504e47 && b.readUInt32BE(4) === 0x0d0a1a0a) return { format: 'png', mime: 'image/png' };
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { format: 'jpeg', mime: 'image/jpeg' };
  if (b.length >= 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return { format: 'webp', mime: 'image/webp' };
  if (b.length >= 6 && /^GIF8[79]a$/.test(b.toString('ascii', 0, 6))) return { format: 'gif', mime: 'image/gif' };
  if (b.length >= 2 && b.toString('ascii', 0, 2) === 'BM') return { format: 'bmp', mime: 'image/bmp' };
  if (b.length >= 12 && b.toString('ascii', 4, 8) === 'ftyp' && /^(heic|heix|hevc|mif1|msf1|heim|heis)$/.test(b.toString('ascii', 8, 12))) return { format: 'heic', mime: 'image/heic' };
  if (b.length >= 4 && (b.readUInt32BE(0) === 0x49492a00 || b.readUInt32BE(0) === 0x4d4d002a)) return { format: 'tiff', mime: 'image/tiff' };
  return null;
}

function jpegSize(b) {
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) { i += 1; continue; }
    const marker = b[i + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
    const len = b.readUInt16BE(i + 2);
    // SOF0..SOF15，除了 DHT(C4)、JPG(C8)、DAC(CC)
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
    }
    i += 2 + len;
  }
  return null;
}

function webpSize(b) {
  const chunk = b.toString('ascii', 12, 16);
  if (chunk === 'VP8 ' && b.length >= 30) return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
  if (chunk === 'VP8L' && b.length >= 25) {
    const bits = b.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (chunk === 'VP8X' && b.length >= 30) return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
  return null;
}

/** { format, mime, width, height, bytes } 或 null（不是图片）。宽高读不到时为 0。 */
export function imageInfo(buffer) {
  const b = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  const kind = sniffImage(b);
  if (!kind) return null;
  let size = null;
  try {
    if (kind.format === 'png') size = { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
    else if (kind.format === 'jpeg') size = jpegSize(b);
    else if (kind.format === 'webp') size = webpSize(b);
    else if (kind.format === 'gif') size = { width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
    else if (kind.format === 'bmp') size = { width: b.readInt32LE(18), height: Math.abs(b.readInt32LE(22)) };
  } catch { size = null; }
  return { ...kind, width: size?.width || 0, height: size?.height || 0, bytes: b.length };
}

export function dataUrl(buffer, mime) {
  return `data:${String(mime).toLowerCase()};base64,${Buffer.from(buffer).toString('base64')}`;
}

/** data:image/png;base64,... → { mime, buffer }；不是 data URL 返回 null。 */
export function parseDataUrl(value = '') {
  const m = String(value).match(/^data:([a-z0-9.+/-]+);base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!m) return null;
  return { mime: m[1].toLowerCase(), buffer: Buffer.from(m[2].replace(/\s+/g, ''), 'base64') };
}
