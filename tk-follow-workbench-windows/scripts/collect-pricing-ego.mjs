// 第一阶段桥接：Ego取90天原始候选 → 原Python rows/columns/_raw格式。
// 不执行run_all、不补366天、不写数据库、不做定价。
import { readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { createEgoAdapter } from '../src/providers/ego-adapter.mjs';
import { imageInfo } from '../src/lib/image-info.mjs';
import { parseNumber } from '../src/domain/products.mjs';

export function pricingRow(row) {
  if (!row || typeof row.product_id !== 'string' || !/^\d{10,25}$/.test(row.product_id)) throw new Error('原始商品ID缺失或非字符串，拒绝精度损失');
  let basis = 'unknown', raw = '';
  for (const key of ['avg_price', 'real_price', 'min_price']) {
    if (row[key] != null && !['', '0'].includes(String(row[key]))) { basis = key; raw = row[key]; break; }
  }
  const priceMatch = String(raw).replace(/,/g, '').match(/[\d.]+/);
  const price = priceMatch && Number.isFinite(Number(priceMatch[0])) ? Number(priceMatch[0]) : null;
  const q90 = parseNumber(row.total_sale_nd_cnt), gmv90 = parseNumber(row.total_sale_gmv_nd_amt);
  const id = row.product_id;
  return {
    id, echotik_url: `https://echotik.live/products/${id}`, tiktok_url: `https://www.tiktok.com/shop/dp/${id}`,
    name: row.product_name || row.product_title || '', cat: row.category || '', price, price_basis: basis,
    q90, gmv90, q: q90, gmv: gmv90,
    total_sale_cnt: parseNumber(row.total_sale_cnt), total_sale_gmv_amt: parseNumber(row.total_sale_gmv_amt),
    // 兼容键但不把列表标志当详情已核实证据；未知运费保持null。
    is_free_shipping: null, shipping_price: null, shipping_verified: false,
    commission: row.commission || '', cover_url: row.cover_url || '',
    product_rating: row.product_rating || '', review_count: row.review_count ?? '',
    seller: row.seller?.seller_name || '', _raw: row,
  };
}

export function buildPricingDiscovery(out, { image, imageHash, maxPages, baseDate, capturedAt }) {
  if (out.ok === false || !out.upload?.url || !Array.isArray(out.pages) || !out.pages.length) throw new Error('没有有效上传结果或候选页，不保存成功文件');
  const rows = new Map();
  for (const [index, page] of out.pages.entries()) {
    if (page.page !== index + 1 || page.state !== 'ok' || page.status !== 200 || page.code !== 0 || page.error || !Array.isArray(page.rows)) throw new Error('候选页面错误/缺页，不保存成功文件');
    for (const raw of page.rows) {
      const row = pricingRow(raw);
      if (row.q90 == null || row.gmv90 == null || row.price == null || !row.name) throw new Error(`候选${row.id}缺少价格、标题或90天字段，需核对接口格式`);
      rows.set(row.id, row);
    }
  }
  const list = [...rows.values()];
  if (!list.length) throw new Error('有效候选0款，不保存成功文件');
  const last = out.pages.at(-1);
  const lastPage = Number(last.meta?.last_page);
  const complete = last.rows.length === 0 || (Number.isInteger(lastPage) && lastPage >= 1 && last.page >= lastPage);
  return {
    source: 'EchoTik 以图搜款（Ego页面授权，90天发现轨）', base_date: baseDate, captured_at: capturedAt,
    date_range90: '近90天动销', image, uploaded_image_path: image, uploaded_image_url: out.upload.url,
    image_sha256: imageHash, original_image_unchanged: true, date_range_days: 90,
    discovery_only: true, long_window_collected: false, complete, max_pages: maxPages,
    columns: Object.keys(list[0]), rows: list, n: list.length,
    pages: out.pages.map(p => ({ page: p.page, count: p.rows.length, meta: p.meta || null })),
    warnings: [...(!complete ? ['仅采到本次页数上限或缺少分页终点证据，不代表候选全量'] : []),
      'q/gmv为兼容原Python的90天发现字段，不是366天数据；不得直接用于长周期定价',
      '运费未核验，列表包邮标志仅保留在_raw；本文件不是有效竞品或定价结果'],
  };
}

export async function main(argv = process.argv.slice(2), { ego = null, now = new Date(), exportLimit = undefined } = {}) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!['--image', '--out', '--space', '--command', '--max-pages'].includes(argv[i]) || !argv[i + 1] || args[argv[i]]) throw new Error('参数错误：--image <原图> --out <新JSON> --space <已授权空间> [--command <Ego程序>] [--max-pages 1到8]');
    args[argv[i]] = argv[i + 1];
  }
  if (!args['--image'] || !args['--out'] || !args['--space']) throw new Error('必须指定原图、输出文件和已授权任务空间');
  const image = resolve(args['--image']), output = resolve(args['--out']);
  if (existsSync(output) || image.toLowerCase() === output.toLowerCase()) throw new Error('拒绝覆盖已有输出或原图');
  if (!existsSync(dirname(output)) || !statSync(dirname(output)).isDirectory()) throw new Error('输出父目录不存在');
  const maxPages = args['--max-pages'] == null ? 1 : Number(args['--max-pages']);
  if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > 8) throw new Error('max-pages必须为1到8整数');
  const buffer = readFileSync(image), info = imageInfo(buffer);
  if (!info || !['jpeg', 'png', 'webp'].includes(info.format)) throw new Error('仅支持真实JPG/PNG/WEBP原图');
  if (buffer.length > 1900 * 1024) throw new Error('原图超过1.9MB；本阶段禁止静默转码，请提供较小的原图');
  const adapter = ego || createEgoAdapter({ ...(args['--command'] ? { command: args['--command'] } : {}) });
  const start = () => adapter.echotikImageSearch({ taskSpace: args['--space'], background: true,
    imageBase64: buffer.toString('base64'), mime: info.mime, filename: basename(image),
    dateRange: 90, perPage: 30, pages: maxPages, rawRows: true, exportLimit });
  const out = exportLimit ? await (await import('./echo-export.mjs')).collectExport(start) : await start();
  const report = buildPricingDiscovery(out, { image, imageHash: createHash('sha256').update(buffer).digest('hex'),
    maxPages, baseDate: new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now), capturedAt: now.toISOString() });
  writeFileSync(output, JSON.stringify(report, null, 2), { flag: 'wx' });
  console.log(JSON.stringify({ output, n: report.n, complete: report.complete, discoveryOnly: true }));
  return report;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
