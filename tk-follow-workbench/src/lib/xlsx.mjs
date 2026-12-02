// 无依赖的 xlsx 读写。读取部分改编自 Frywag/1688-inquiry-agent 的 src/xlsx-export.mjs
// （中央目录优先解压、共享字符串、自闭合单元格），写入部分支持多个工作表。
import { deflateRawSync, inflateRawSync } from 'node:zlib';

const escapeXml = (value) => String(value ?? '')
  // XML 1.0 不允许的控制字符会让 Excel 报“文件损坏”
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export const columnName = (n) => {
  let out = '';
  for (n += 1; n; n = Math.floor((n - 1) / 26)) out = String.fromCharCode(65 + ((n - 1) % 26)) + out;
  return out;
};

function crc32(buf) {
  let c = -1;
  for (const byte of buf) {
    c ^= byte;
    for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ -1) >>> 0;
}

/** 把 { 路径: 内容 } 打成 zip（deflate）。 */
export function zipFiles(parts) {
  let offset = 0;
  const local = [];
  const central = [];
  for (const [name, value] of Object.entries(parts)) {
    const file = Buffer.from(value);
    const data = deflateRawSync(file);
    const nameBuf = Buffer.from(name);
    const check = crc32(file);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0); header.writeUInt16LE(20, 4); header.writeUInt16LE(0x0800, 6); header.writeUInt16LE(8, 8);
    header.writeUInt32LE(check, 14); header.writeUInt32LE(data.length, 18); header.writeUInt32LE(file.length, 22); header.writeUInt16LE(nameBuf.length, 26);
    local.push(header, nameBuf, data);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(8, 10);
    c.writeUInt32LE(check, 16); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(file.length, 24); c.writeUInt16LE(nameBuf.length, 28); c.writeUInt32LE(offset, 42);
    central.push(c, nameBuf);
    offset += header.length + nameBuf.length + data.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  const count = Object.keys(parts).length;
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(count, 8); end.writeUInt16LE(count, 10);
  end.writeUInt32LE(centralBuf.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, centralBuf, end]);
}

export function unzip(buffer) {
  const buf = Buffer.from(buffer);
  const files = {};
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd >= 0) {
    const count = buf.readUInt16LE(eocd + 10);
    let entry = buf.readUInt32LE(eocd + 16);
    for (let n = 0; n < count && entry + 46 <= buf.length && buf.readUInt32LE(entry) === 0x02014b50; n += 1) {
      const method = buf.readUInt16LE(entry + 10);
      const compSize = buf.readUInt32LE(entry + 20);
      const nameLen = buf.readUInt16LE(entry + 28);
      const extraLen = buf.readUInt16LE(entry + 30);
      const commentLen = buf.readUInt16LE(entry + 32);
      const localOffset = buf.readUInt32LE(entry + 42);
      const name = buf.subarray(entry + 46, entry + 46 + nameLen).toString();
      const start = localOffset + 30 + buf.readUInt16LE(localOffset + 26) + buf.readUInt16LE(localOffset + 28);
      const data = buf.subarray(start, start + compSize);
      files[name] = method === 8 ? inflateRawSync(data) : data;
      entry += 46 + nameLen + extraLen + commentLen;
    }
    if (Object.keys(files).length) return files;
  }
  let offset = 0;
  while (offset + 30 <= buf.length && buf.readUInt32LE(offset) === 0x04034b50) {
    const method = buf.readUInt16LE(offset + 8);
    const compSize = buf.readUInt32LE(offset + 18);
    const nameLen = buf.readUInt16LE(offset + 26);
    const extraLen = buf.readUInt16LE(offset + 28);
    const name = buf.subarray(offset + 30, offset + 30 + nameLen).toString();
    const start = offset + 30 + nameLen + extraLen;
    const data = buf.subarray(start, start + compSize);
    files[name] = method === 8 ? inflateRawSync(data) : data;
    offset = start + compSize;
  }
  return files;
}

function colIndex(letters) {
  let n = 0;
  for (const ch of String(letters || '')) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

const NAMED = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };
function unescapeXml(value) {
  return String(value || '').replace(/&(?:#(\d+)|#x([0-9a-f]+)|(lt|gt|quot|apos|amp));/gi, (whole, dec, hex, name) => {
    if (name) return NAMED[name.toLowerCase()] ?? whole;
    try { return String.fromCodePoint(dec ? Number(dec) : parseInt(hex, 16)); } catch { return whole; }
  });
}

function textRuns(xml = '') {
  const body = String(xml || '').replace(/<rPh\b[\s\S]*?<\/rPh>/g, '');
  return [...body.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((m) => unescapeXml(m[1])).join('');
}

function parseSharedStrings(xml = '') {
  return [...String(xml || '').matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)].map((m) => textRuns(m[1]));
}

function parseSheetRows(xml = '', shared = [], { maxRows = Infinity, types = null, lines = null } = {}) {
  const rows = [];
  for (const rowMatch of String(xml || '').matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    if (rows.length >= maxRows) break;
    const cells = [];
    const kinds = [];
    let nextCol = 0;
    for (const match of String(rowMatch[2] || '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = match[1] || '';
      const inner = match[2] || '';
      const ref = (attrs.match(/\br="([A-Z]+)\d+"/) || [])[1];
      const index = ref ? colIndex(ref) : nextCol;
      nextCol = index + 1;
      const type = (attrs.match(/\bt="([^"]+)"/) || [])[1] || '';
      let value = '';
      if (type === 's') value = shared[Number((inner.match(/<v>([\s\S]*?)<\/v>/) || [])[1])] || '';
      else if (type === 'inlineStr') value = textRuns(inner);
      else value = unescapeXml((inner.match(/<v>([\s\S]*?)<\/v>/) || [])[1] || '');
      cells[index] = value;
      // 单元格类型：'s' 文本（共享/内联/公式文本），'n' 数字（没写 t 或 t="n"），其余照原样（b 布尔、e 错误）
      kinds[index] = ['s', 'inlineStr', 'str'].includes(type) ? 's' : (!type || type === 'n') ? 'n' : type;
    }
    if (cells.length) {
      rows.push(Array.from(cells, (cell) => String(cell ?? '').trim()));
      if (types) types.push(Array.from(cells, (_, i) => (String(cells[i] ?? '').trim() === '' ? '' : kinds[i] || '')));
      if (lines) lines.push(Number((String(rowMatch[1] || '').match(/\br="(\d+)"/) || [])[1]) || null);
    }
  }
  return rows;
}

function sheetPaths(files) {
  const workbook = (files['xl/workbook.xml'] || Buffer.from('')).toString();
  const rels = (files['xl/_rels/workbook.xml.rels'] || Buffer.from('')).toString();
  const targets = new Map();
  for (const rel of rels.matchAll(/<Relationship\b[^>]*>/g)) {
    const id = (rel[0].match(/\bId="([^"]+)"/) || [])[1];
    const target = (rel[0].match(/\bTarget="([^"]+)"/) || [])[1];
    if (id && target) targets.set(id, target.replace(/^\/?xl\//, '').replace(/^\//, ''));
  }
  const named = [];
  for (const sheet of workbook.matchAll(/<sheet\b[^>]*>/g)) {
    const name = unescapeXml((sheet[0].match(/\bname="([^"]*)"/) || [])[1] || '');
    const rid = (sheet[0].match(/\br:id="([^"]+)"/) || [])[1];
    const path = targets.has(rid) ? `xl/${targets.get(rid)}` : '';
    if (path && files[path]) named.push({ name, path });
  }
  if (named.length) return named;
  return Object.keys(files)
    .filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(name))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
    .map((path) => ({ name: path.split('/').pop().replace(/\.xml$/i, ''), path }));
}

/**
 * 读出每个工作表：[{ name, rows: string[][] }]。options.types=true 时每个表多两个和 rows 对齐的数组：
 * types（'s' 文本、'n' 数字、'' 空，用来分辨“商品 ID 被 Excel 存成了数字”）和 lines（Excel 里的行号；空行不在 rows 里）。
 */
export function readWorkbookSheets(buffer, options = {}) {
  const files = unzip(buffer);
  const shared = parseSharedStrings((files['xl/sharedStrings.xml'] || Buffer.from('')).toString());
  return sheetPaths(files).map(({ name, path }) => {
    const types = options.types ? [] : null;
    const lines = options.types ? [] : null;
    const rows = parseSheetRows(files[path].toString(), shared, { maxRows: options.maxRows, types, lines });
    return types ? { name, rows, types, lines } : { name, rows };
  });
}

/** 第一行当表头，返回对象数组。headerRow 可以指定表头在第几行（从 0 开始）。 */
export function sheetObjects(rows = [], { headerRow = 0 } = {}) {
  const headers = (rows[headerRow] || []).map((h, i) => String(h || '').trim() || `col${i + 1}`);
  return rows.slice(headerRow + 1)
    .filter((row) => row.some((cell) => String(cell ?? '').trim()))
    .map((row) => Object.fromEntries(headers.map((h, i) => [h, row[i] ?? ''])));
}

function sheetXml(headers, data, widths = []) {
  const all = [headers, ...data];
  const cols = widths.length
    ? `<cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${Number(w) || 14}" customWidth="1"/>`).join('')}</cols>`
    : '';
  const rowXml = all.map((row, r) => `<row r="${r + 1}">${row.map((v, c) => {
    const ref = `${columnName(c)}${r + 1}`;
    if (typeof v === 'number' && Number.isFinite(v)) return `<c r="${ref}"${r === 0 ? ' s="1"' : ''}><v>${v}</v></c>`;
    return `<c r="${ref}" t="inlineStr"${r === 0 ? ' s="1"' : ''}><is><t xml:space="preserve">${escapeXml(v)}</t></is></c>`;
  }).join('')}</row>`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>${cols}<sheetData>${rowXml}</sheetData></worksheet>`;
}

/**
 * 多工作表的 xlsx。sheets: [{ name, headers, rows, widths? }]。
 * 数字单元格写成数字，其他写成文本；表头加粗并冻结首行。
 */
export function buildXlsx(sheets) {
  const list = sheets.length ? sheets : [{ name: 'Sheet1', headers: [], rows: [] }];
  const safeName = (name, i) => String(name || `Sheet${i + 1}`).replace(/[\\/?*[\]:]/g, ' ').slice(0, 31) || `Sheet${i + 1}`;
  const parts = {
    '[Content_Types].xml': `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${list.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>`,
    '_rels/.rels': '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    'xl/workbook.xml': `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${list.map((s, i) => `<sheet name="${escapeXml(safeName(s.name, i))}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${list.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${list.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
    'xl/styles.xml': '<?xml version="1.0" encoding="UTF-8"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="2"><xf/><xf fontId="1" applyFont="1"/></cellXfs></styleSheet>',
  };
  list.forEach((s, i) => { parts[`xl/worksheets/sheet${i + 1}.xml`] = sheetXml(s.headers || [], s.rows || [], s.widths || []); });
  return zipFiles(parts);
}
