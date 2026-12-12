// 步骤 1：品牌库。种子数据来自 P5 采集脚本的 brands.csv（24 个品牌）和
// brand-grid-mapping.md §3.4 的官网连衣裙正价中位数（P5 报告）。思维导图的门槛是中位价 ≥ $180，
// 之前的文档用的是 $150（多一个 Meshki $159），门槛做成可调。
import { csvObjects } from '../lib/csv.mjs';
import { parseNumber } from './products.mjs';

export const SEED_BRANDS = [
  ['BR-01', 'Free People', 'www.freepeople.com', 'boho × 演唱会音乐节', 198, '波西米亚飘逸'],
  ['BR-02', 'Baltic Born', 'balticborn.com', '端庄妈妈 × 家庭照教会', 86, ''],
  ['BR-03', 'Ivy City Co', 'ivycityco.com', '端庄妈妈 × 家庭照教会', 148, ''],
  ['BR-05', 'Hill House Home', 'www.hillhousehome.com', '端庄妈妈 × 家庭照教会', 248, '缩褶棉质田园'],
  ['BR-06', "Altar'd State", 'www.altardstate.com', 'midsize × 家庭照教会', 94, ''],
  ['BR-07', 'Pink Lily', 'pinklily.com', 'midsize × 派对节日', 58, ''],
  ['BR-08', 'Vici', 'www.vicicollection.com', 'midsize × 派对节日', 78, ''],
  ['BR-09', 'Buddy Love', 'buddylove.com', 'midsize × 派对节日', 188, '浪漫甜美荷叶'],
  ['BR-10', 'Lulus', 'www.lulus.com', '年轻派对 × 婚礼宾客', 79, ''],
  ['BR-11', 'Petal & Pup', 'petalandpup.com', '年轻派对 × 婚礼宾客', 99, ''],
  ['BR-12', 'Hello Molly', 'www.hellomolly.com', '年轻派对 × 派对节日', 110, ''],
  ['BR-13', 'Abercrombie', 'www.abercrombie.com', '年轻派对 × 日常约会', 98, ''],
  ['BR-14', 'Show Me Your Mumu', 'www.showmeyourmumu.com', '度假新娘 × 婚礼宾客', 198, '缎面宾客伴娘'],
  ['BR-15', 'Meshki', 'www.meshki.us', '年轻派对 × 日常约会', 159, '修身性感晚装'],
  ['BR-16', 'Loft', 'www.loft.com', '职场 × 通勤', 36, ''],
  ['BR-17', 'J.Crew', 'www.jcrew.com', '职场 × 通勤', 198, '经典通勤学院'],
  ['BR-18', 'Anthropologie', 'www.anthropologie.com', 'boho × 日常约会', 248, '波西米亚飘逸'],
  ['BR-19', 'Farm Rio', 'farmrio.com', '度假 × 度假旅行', 280, '鲜艳印花度假'],
  ['BR-20', 'Zimmermann', 'www.zimmermann.com/us', '度假 × 度假旅行', 1325, '精致浪漫女性化'],
  ['BR-21', 'Faithfull the Brand', 'faithfullthebrand.com', '度假 × 度假旅行', 280, '鲜艳印花度假'],
  ['BR-22', 'LoveShackFancy', 'www.loveshackfancy.com', '浪漫甜美 × 派对节日', 495, '浪漫甜美荷叶'],
  ['BR-23', 'Selkie', 'selkiecollection.com', '浪漫甜美 × 派对节日', 359, '浪漫甜美荷叶'],
  ['BR-24', 'Doen', 'www.shopdoen.com', '浪漫甜美 × 日常约会', 528, '缩褶棉质田园'],
  ['BR-25', 'Reformation', 'www.thereformation.com', '浪漫甜美 × 派对节日', 278, '精致浪漫女性化'],
].map(([code, name, domain, cell, median, family]) => ({ code, name, url: `https://${domain}`, audience: cell, medianPrice: median, family }));

export const DEFAULT_MEDIAN_THRESHOLD = 180;

export function median(values = []) {
  const list = values.map(Number).filter((n) => Number.isFinite(n) && n > 0).sort((a, b) => a - b);
  if (!list.length) return null;
  const mid = Math.floor(list.length / 2);
  return list.length % 2 ? list[mid] : Math.round(((list[mid - 1] + list[mid]) / 2) * 100) / 100;
}

/** 目标品牌：中位价 ≥ 门槛，且没有被手动排除。 */
export function isTarget(brand, threshold = DEFAULT_MEDIAN_THRESHOLD) {
  if (brand.status === 'excluded') return false;
  if (brand.status === 'target') return true;
  return Number(brand.medianPrice) >= threshold;
}

/**
 * P5 采集结果 p5_brand_products.csv（21 列）→ 品牌商品。
 * 也认 WorkBuddy 采集器的 30 字段（product_name / images_json / price）。
 */
export function parseBrandProducts(text = '') {
  const rows = csvObjects(text);
  const out = [];
  for (const row of rows) {
    const brand = String(row.brand || row.site || '').trim();
    const title = String(row['商品名'] || row.product_name || row.title || '').trim();
    if (!brand || !title || title === 'NA') continue;
    const url = String(row['商品URL'] || row.product_url || row.url || '').trim();
    let images = [];
    try { images = JSON.parse(row.images_json || '[]').map((i) => (typeof i === 'string' ? i : i.url || i.src)).filter(Boolean); } catch { images = []; }
    const image = String(row['主图URL'] || images[0] || row.image || '').trim();
    out.push({
      brand,
      brandCode: String(row.brand_id || '').trim(),
      externalId: String(row.style_code || url || title).slice(0, 300),
      title,
      url: url === 'NA' ? '' : url,
      price: parseNumber(row['现价'] ?? row.price) ?? parseNumber(row['原价'] ?? row.original_price),
      originalPrice: parseNumber(row['原价'] ?? row.original_price),
      currency: String(row['币种'] || row.currency || 'USD').trim() || 'USD',
      category: String(row['所属场合入口(如有)'] || row.brand_line || '').trim(),
      imageUrl: image === 'NA' ? '' : image,
      images: images.length ? images : (image && image !== 'NA' ? [image] : []),
      description: [row['面料成分原文'], row['版型与尺码描述原文'], row.item_details, row.styling_note].filter((v) => v && v !== 'NA').join(' · ').slice(0, 1500),
      raw: { rank: row['名次'], sizes: row['可选尺码范围原文(是否含plus/petite/maternity)'], method: row['抓取方式'] || row.source, reviews: row['评价数(如有)'] || row.review_count },
    });
  }
  return out;
}
